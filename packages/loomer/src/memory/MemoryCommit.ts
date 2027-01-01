import { randomUUID } from "node:crypto";
import { DEFAULT_LOCALE } from "../ldce/LocalePolicies.js";
import { check, key } from "../ldce/Primitives.js";
import {
  type CitationRef,
  type FactRow,
  PRINCIPAL_BASIS_KIND,
  PRINCIPAL_ORIGIN_CLASS,
} from "../storage/MemoryPrimitives.js";
import { isExternalClipOriginal, isVisible } from "./EvidenceScope.js";
import { nextFactReview } from "./FactReview.js";
import type { MemoryDb } from "./MemoryDb.js";
import {
  canonicalizeMemoryOp,
  hasHighNarrativeSubjectOverlap,
  isCurrentPrincipalUtterance,
  type MemoryExtractContext,
  type MemoryOpWire,
  resolveShownFact,
  resolveShownOriginal,
  validateMemoryOpEvidence,
} from "./MemoryExtractSignature.js";

export interface MemoryCommitResult {
  committedFactIds: string[];
  withdrawnFactIds: string[];
  skippedCount: number;
  notices: Array<{ text: string; citations: CitationRef[] }>;
  evidenceIssue?: string;
}

function parseOptionalTime(raw?: string | null): number | undefined {
  if (raw == null) return undefined;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : undefined;
}

function parseFactCitations(fact: Pick<FactRow, "citations_json">): CitationRef[] {
  try {
    const parsed = JSON.parse(fact.citations_json);
    return Array.isArray(parsed) ? (parsed as CitationRef[]) : [];
  } catch {
    return [];
  }
}

function resolveOpCitations(ctx: MemoryExtractContext, op: MemoryOpWire): CitationRef[] {
  const out: CitationRef[] = [];
  const seen = new Set<string>();
  for (const r of op.citations) {
    const orig = resolveShownOriginal(ctx, r.originalId);
    if (!orig) continue;
    const dedup = `${orig.original_id}|${r.quote ?? ""}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    out.push({
      originalId: orig.original_id,
      ...(r.quote?.trim() ? { quote: r.quote.trim() } : {}),
    });
  }
  return out;
}

/**
 * Commit verified bi-temporal `memoryOps` (`assert` / `supersede` / `retract` / `correct`)
 * into a standalone `MemoryDb`, enforcing:
 * - Verbatim citation & shown-evidence checks via `EvidenceScope`
 * - Generalized Principal correction lock (100% SQL backward-compatible with `basis_kind = 'owner'`)
 * - `external_clip` downgrade (clipped content never inherits principal authority)
 * - Conflict-drift flagging when sibling facts under the same topic drift supersession keys
 */
export function commitMemoryOps(
  store: MemoryDb,
  ctx: MemoryExtractContext,
  ops: readonly MemoryOpWire[]
): MemoryCommitResult {
  const { driver } = store;
  const { now, namespace: domain } = ctx;
  const external = ctx.evidenceScope?.external ?? true;
  const zh = (ctx.locale ?? DEFAULT_LOCALE) === "zh-CN";

  const committedFactIds: string[] = [];
  const withdrawnFactIds: string[] = [];
  const notices: Array<{ text: string; citations: CitationRef[] }> = [];
  let skippedCount = 0;
  let evidenceIssue: string | undefined;

  for (const f of ops) {
    const err = validateMemoryOpEvidence(ctx, f);
    if (err) {
      evidenceIssue = zh
        ? "部分记忆的引文或适用范围未通过核对，已保留原件和原记录"
        : "Some memory ops failed verbatim citation or scope verification and were skipped";
      skippedCount += 1;
      continue;
    }

    const citations = resolveOpCitations(ctx, f);
    check(citations.length > 0, zh ? "缺少记忆原件" : "Memory op requires at least one citation");

    const prev = f.previousFactId ? resolveShownFact(ctx, f.previousFactId) : undefined;
    if (
      prev &&
      (!isVisible(driver, prev.citations_json, { domain, external }) ||
        !driver
          .prepare("SELECT 1 FROM narrative_facts WHERE fact_id=? AND domain=? AND recorded_until IS NULL")
          .get(prev.fact_id, domain))
    ) {
      skippedCount += 1;
      continue;
    }

    const basis = ctx.originals.filter((o) => citations.some((r) => r.originalId === o.original_id));
    const hasExternalClip = basis.some((o) => isExternalClipOriginal(o));
    const principalEvidence =
      !hasExternalClip && basis.some((o) => o.active === 1 && o.origin_class === PRINCIPAL_ORIGIN_CLASS);
    const directPrincipalTurn = !hasExternalClip && basis.some((o) => isCurrentPrincipalUtterance(ctx, o));

    const since = parseOptionalTime(f.validFrom) ?? Math.max(...basis.map((o) => o.occurred_at));
    const rawUntil = parseOptionalTime(f.invalidAt);
    const until = rawUntil !== undefined && rawUntil > since ? rawUntil : undefined;
    const scope = prev?.scope_target || f.scopeTarget || "*";
    const dimension =
      prev?.supersession_key || f.supersessionKey || (prev ? key("replaces", prev.fact_id) : null);
    const inferred =
      f.factKind === "hypothesis" ||
      f.basisKind === "inferred" ||
      (f.factKind === "preference" && !principalEvidence);
    const effectiveBasisKind: FactRow["basis_kind"] = inferred
      ? "inferred"
      : principalEvidence && f.basisKind === PRINCIPAL_BASIS_KIND
        ? PRINCIPAL_BASIS_KIND
        : "evidence";

    const serialized = JSON.stringify(citations);
    const factId = key(domain, f.factKind, f.topicKey, scope, dimension, f.narrative, since, citations);
    const canonicalOp = canonicalizeMemoryOp(f.op);

    // Non-retract ops citing only retired originals can only record historical events as already closed
    if (canonicalOp !== "retract" && !basis.some((o) => o.active === 1)) {
      if (
        f.factKind === "event" &&
        !driver.prepare("SELECT 1 FROM narrative_facts WHERE fact_id=?").get(factId)
      ) {
        store.fact(
          {
            fact_id: factId,
            domain,
            fact_kind: f.factKind,
            basis_kind: inferred ? "inferred" : "evidence",
            topic_key: f.topicKey,
            scope_target: scope,
            narrative: f.narrative,
            valid_from: since,
            invalid_at: until,
            citations_json: serialized,
          },
          now
        );
        driver
          .prepare(
            "UPDATE narrative_facts SET recorded_until=max(created_at,?),review_at=NULL WHERE fact_id=?"
          )
          .run(now, factId);
      }
      skippedCount += 1;
      continue;
    }

    // Principal correction protection lock (100% SQL backward-compatible with `basis_kind = 'owner'`)
    const protectedRows = dimension
      ? driver
          .prepare(
            "SELECT * FROM narrative_facts WHERE domain=? AND supersession_key=? AND scope_target=? AND recorded_until IS NULL AND basis_kind=? AND (invalid_at IS NULL OR invalid_at>?)"
          )
          .all<FactRow>(domain, dimension, scope, PRINCIPAL_BASIS_KIND, since)
      : [];
    if (prev?.basis_kind === PRINCIPAL_BASIS_KIND) protectedRows.push(prev);

    const requiresChangeNotice = !directPrincipalTurn && protectedRows.length > 0;
    if (
      requiresChangeNotice &&
      (inferred ||
        hasExternalClip ||
        !f.changeNotice ||
        !prev ||
        protectedRows.some(
          (row) =>
            row.fact_id !== prev.fact_id ||
            row.fact_kind === "preference" ||
            row.fact_kind === "decision" ||
            !isVisible(driver, row.citations_json, { domain, external })
        ))
    ) {
      skippedCount += 1;
      continue;
    }

    const recordNotice = () => {
      if (!requiresChangeNotice || !f.changeNotice) return;
      notices.push({ text: f.changeNotice, citations });
    };

    if (canonicalOp === "retract") {
      if (!prev || prev.recorded_until != null) {
        evidenceIssue = zh
          ? "待撤回的记忆版本无效或缺失 previousFactId"
          : "Retract op skipped because previousFactId is missing or inactive";
        skippedCount += 1;
        continue;
      }
      store.withdrawFact(prev.fact_id, now);
      withdrawnFactIds.push(prev.fact_id);
      recordNotice();
      continue;
    }

    if (canonicalOp === "correct" && prev && directPrincipalTurn) {
      const correctedId = store.correct(prev.fact_id, f.narrative, since, now);
      committedFactIds.push(correctedId);
      continue;
    }

    const reused =
      prev &&
      inferred &&
      !directPrincipalTurn &&
      basis.every((o) => parseFactCitations(prev).some((r) => r.originalId === o.original_id));

    const prior =
      prev &&
      prev.narrative === f.narrative &&
      prev.fact_kind === f.factKind &&
      prev.valid_from === since &&
      prev.citations_json === serialized &&
      prev.topic_key === f.topicKey
        ? prev
        : driver
            .prepare(
              `SELECT * FROM narrative_facts WHERE domain=? AND fact_kind=? AND topic_key=?
               AND scope_target=? AND supersession_key IS ? AND valid_from=? AND narrative=? AND citations_json=?
               AND recorded_until IS NULL LIMIT 1`
            )
            .get<FactRow>(domain, f.factKind, f.topicKey, scope, dimension, since, f.narrative, serialized);

    const review = JSON.parse(prior?.review_json ?? "{}") as Record<string, unknown>;
    if (f.verifyAt !== undefined) review.verifyAt = parseOptionalTime(f.verifyAt);
    if (f.outcome !== undefined) review.outcome = f.outcome ?? undefined;
    if (reused) {
      const prevRev = JSON.parse(prev.review_json ?? "{}") as { since?: unknown };
      review.since = prevRev.since ?? prev.created_at;
    }
    const reviewJson = Object.keys(review).length ? JSON.stringify(review) : null;

    const reinstated =
      prior &&
      prior.invalid_at != null &&
      prior.invalid_at <= now &&
      dimension &&
      f.invalidAt === undefined &&
      Boolean(
        driver
          .prepare(
            `SELECT 1 FROM narrative_facts old
             JOIN narrative_facts replacement ON replacement.fact_id=old.superseded_by
             WHERE old.domain=? AND old.supersession_key=? AND old.scope_target=? AND old.narrative=?
               AND old.citations_json=? AND old.valid_from=? AND (old.invalid_at IS NULL OR old.invalid_at>?)
               AND replacement.valid_from=? AND replacement.recorded_until IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM narrative_facts cur WHERE cur.domain=old.domain
                 AND cur.supersession_key=old.supersession_key AND cur.scope_target=old.scope_target
                 AND cur.recorded_until IS NULL AND cur.valid_from<=? AND (cur.invalid_at IS NULL OR cur.invalid_at>?))
             LIMIT 1`
          )
          .get(domain, dimension, scope, f.narrative, serialized, since, now, prior.invalid_at, now, now)
      );

    const changingEnd =
      prior &&
      (f.invalidAt !== undefined || reinstated) &&
      (until != null || f.invalidAt === null || reinstated) &&
      (until ?? null) !== prior.invalid_at;

    if (prior && !changingEnd) {
      if ((f.verifyAt !== undefined || f.outcome !== undefined) && reviewJson !== prior.review_json) {
        driver
          .prepare(
            "UPDATE narrative_facts SET review_json=?,review_at=? WHERE fact_id=? AND recorded_until IS NULL"
          )
          .run(reviewJson, nextFactReview(since, prior.invalid_at, now, reviewJson), prior.fact_id);
      }
      continue;
    }

    const existing = driver
      .prepare("SELECT recorded_until FROM narrative_facts WHERE fact_id=?")
      .get<{ recorded_until: number | null }>(factId);
    if (existing?.recorded_until === null && !changingEnd) continue;

    const id = changingEnd || existing ? randomUUID() : factId;
    if (
      prev &&
      !prev.supersession_key &&
      dimension &&
      (!inferred || prev.basis_kind === "inferred") &&
      prev.fact_kind === f.factKind
    ) {
      driver
        .prepare("UPDATE narrative_facts SET supersession_key=? WHERE fact_id=? AND recorded_until IS NULL")
        .run(dimension, prev.fact_id);
    }

    if (changingEnd && prior) {
      store.withdrawFact(prior.fact_id, now);
      if (inferred && !directPrincipalTurn) review.since ??= prior.created_at;
    }

    const saved = store.fact(
      {
        fact_id: id,
        domain,
        fact_kind: f.factKind,
        basis_kind: effectiveBasisKind,
        topic_key: f.topicKey,
        scope_target: scope,
        supersession_key: dimension,
        narrative: f.narrative,
        tags_text: [f.tagsText, scope === "*" ? undefined : scope].filter(Boolean).join(" "),
        valid_from: since,
        invalid_at: until,
        review_json: Object.keys(review).length ? JSON.stringify(review) : null,
        ...(f.factKind === "preference" && effectiveBasisKind === PRINCIPAL_BASIS_KIND
          ? {
              preference_json: JSON.stringify({
                v: 1,
                applicability: scope === "*" ? "global" : "target",
                status: "active",
                evidenceKeys: [],
              }),
            }
          : {}),
        citations_json: serialized,
      },
      now
    );

    if (changingEnd && prior) {
      driver.prepare("UPDATE narrative_facts SET superseded_by=? WHERE fact_id=?").run(saved, prior.fact_id);
    }

    if (saved === id) {
      committedFactIds.push(saved);
      recordNotice();

      if (f.factKind !== "event") {
        const siblings = driver
          .prepare(
            `SELECT fact_id, supersession_key, narrative, citations_json
             FROM narrative_facts
             WHERE domain=? AND topic_key=? AND fact_kind=? AND scope_target=?
               AND fact_id<>? AND recorded_until IS NULL
               AND created_at<=? AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)`
          )
          .all<{
            fact_id: string;
            supersession_key: string | null;
            narrative: string;
            citations_json: string;
          }>(domain, f.topicKey, f.factKind, scope, saved, now, now, now);

        const hasConflictingDrift = siblings.some((sib) => {
          if ((sib.supersession_key ?? null) === (dimension ?? null)) return false;
          if (!sib.supersession_key && !dimension) return false;
          if (!isVisible(driver, sib.citations_json, { domain, external })) return false;
          return hasHighNarrativeSubjectOverlap(sib.narrative, f.narrative);
        });

        if (hasConflictingDrift) {
          const driftReview = { ...review, conflictDrift: true };
          driver
            .prepare(
              "UPDATE narrative_facts SET review_json=?, review_at=coalesce(review_at,?) WHERE fact_id=? AND recorded_until IS NULL"
            )
            .run(JSON.stringify(driftReview), now, saved);
        }
      }
    }
  }

  return {
    committedFactIds,
    withdrawnFactIds,
    skippedCount,
    notices,
    ...(evidenceIssue ? { evidenceIssue } : {}),
  };
}
