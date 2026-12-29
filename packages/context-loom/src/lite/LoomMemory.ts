import { randomUUID } from "node:crypto";
import { check, key } from "../core/Contracts.js";
import type { Context, collectRefs, Outcome } from "./LoomDecisions.js";
import { type LoomLiteDb, nextFactReview } from "./LoomLiteDb.js";
import { type Fact, type Original, original, permitted, refsOf } from "./LoomWork.js";

type Memory = Outcome["memoryOps"][number];
const time = (s?: string | null) => (s == null ? undefined : Date.parse(s));
const overlapSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const DIGIT_RUN_RE = /\d+(?:[.,]\d+)*/g;

function shown<T>(rows: T[], count: number | undefined, prefix: string, ref: string) {
  const n = Number(ref.slice(1));
  return prefix + n === ref && Number.isInteger(n) && n <= (count ?? rows.length) ? rows[n - 1] : undefined;
}

function isExternalClipOriginal(o: Pick<Original, "metadata_json">): boolean {
  if (!o.metadata_json || o.metadata_json === "{}") return false;
  try {
    return (JSON.parse(o.metadata_json) as { captureRole?: unknown })?.captureRole === "external_clip";
  } catch {
    return false;
  }
}

function currentOwner(ctx: Context, o: Original) {
  return (
    !!ctx.user &&
    ctx.os[0] === o &&
    o.active &&
    o.origin_class === "owner" &&
    !isExternalClipOriginal(o) &&
    o.raw_text === ctx.user
  );
}

function shownQuote(ctx: Context, o: Original, quote: string, ref?: string) {
  if (ctx.evidenceScope && ref) {
    return ctx.evidenceScope.isQuoteInShownOriginal(ref, o, quote);
  }
  const shownTexts = ctx.shownText?.[ctx.os.indexOf(o)];
  if (shownTexts?.some((text) => text.includes(quote))) return true;
  return o.title.includes(quote) || (o.raw_text.includes(quote) && !shownTexts);
}

// A lone symbol or an ambiguous substring cannot locate the passage that
// changes a user correction. The model must judge the passage's significance.
function locatable(ctx: Context, o: Original, quote: string) {
  if ([...quote].length < 2) return false;
  const candidates = [o.title, o.raw_text, ...(ctx.shownText?.[ctx.os.indexOf(o)] ?? [])];
  return candidates.some((text) => text.includes(quote) && text.indexOf(quote) === text.lastIndexOf(quote));
}

function extractSubjectTokens(narrative: string): Set<string> {
  const stripped = narrative.replace(DIGIT_RUN_RE, " ").toLowerCase();
  const tokens = new Set<string>();
  for (const { segment, isWordLike } of overlapSegmenter.segment(stripped)) {
    if (!isWordLike) continue;
    const clean = segment.trim();
    const chars = [...clean];
    if (chars.length >= 2) tokens.add(clean);
  }
  let prevCjk = "";
  for (const ch of stripped) {
    const cp = ch.codePointAt(0) ?? 0;
    const isCjk = cp >= 0x3400 && cp <= 0x9fff;
    if (isCjk) {
      if (prevCjk) tokens.add(prevCjk + ch);
      prevCjk = ch;
    } else {
      prevCjk = "";
    }
  }
  return tokens;
}

export function hasHighNarrativeSubjectOverlap(left: string, right: string): boolean {
  if (left.trim() === right.trim()) return true;
  const a = extractSubjectTokens(left);
  const b = extractSubjectTokens(right);
  const minSize = Math.min(a.size, b.size);
  if (minSize < 2) return false;
  let shared = 0;
  for (const tok of a) {
    if (b.has(tok)) shared += 1;
  }
  return shared >= 2 && shared / minSize >= 0.4;
}

// Verify identity, chronology and literal provenance. Authority and the meaning of
// a change are judgments for the model, never inferred from the wording here.
function evidenceError(ctx: Context, f: Memory) {
  const prev = f.previousFactId
    ? !ctx.evidenceScope || ctx.evidenceScope.hasFact(f.previousFactId)
      ? shown(ctx.facts, ctx.shownFacts, "F", f.previousFactId)
      : undefined
    : undefined;
  if (f.previousFactId && !prev) return "未展示该记忆";
  if (
    prev &&
    ((f.scopeTarget && f.scopeTarget !== prev.scope_target) ||
      (prev.supersession_key && f.supersessionKey && f.supersessionKey !== prev.supersession_key))
  )
    return "变更的适用对象或维度与原记录不同";
  let owner = false,
    newEvidence = false;
  for (const r of f.citations) {
    const o =
      !ctx.evidenceScope || ctx.evidenceScope.hasOriginal(r.originalId)
        ? shown(ctx.os, ctx.shownOriginals, "O", r.originalId)
        : undefined;
    if (!o) return "未展示该原件";
    const quote = r.quote?.trim();
    if (r.quote != null && (!quote || !shownQuote(ctx, o, quote, r.originalId))) return "引文与原件不符";
    if (currentOwner(ctx, o)) owner = true;
    if (
      prev &&
      o.active &&
      o.observed_at > prev.created_at &&
      o.observed_at <= ctx.now &&
      !refsOf(prev).some((item) => item.originalId === o.original_id) &&
      quote &&
      locatable(ctx, o, quote)
    )
      newEvidence = true;
  }
  if (
    !owner &&
    prev?.basis_kind === "owner" &&
    !newEvidence &&
    f.changeNotice &&
    f.basisKind !== "inferred" &&
    f.factKind !== "hypothesis" &&
    prev.fact_kind !== "preference" &&
    prev.fact_kind !== "decision"
  )
    return "变更本人记录需要本次展示的有效新原件和逐字引文";
}

// A bounded, memory-only retry. The model may retract the change by returning
// no replacement. Never replay unrelated work, alerts or commands on retry.
export async function repairMemoryEvidence(
  store: LoomLiteDb,
  ctx: Context,
  out: Outcome,
  request: (extra: unknown) => Promise<Outcome>,
  signal?: AbortSignal
) {
  const failures = out.memoryOps.flatMap((item) => {
    const reason = evidenceError(ctx, item);
    return reason ? [{ item, reason }] : [];
  });
  if (!failures.length) return;
  out.memoryOps = out.memoryOps.filter((item) => !failures.some((f) => f.item === item));
  const valid =
    ctx.os.every((o) => {
      const live = original(store.db, o.original_id, ctx.domain);
      return live && live.active === o.active && live.version_stamp === o.version_stamp;
    }) && [...ctx.facts, ...ctx.works].every((row) => permitted(store.db, row));
  check(valid, "核对引文时材料或授权已变化");
  const remaining = [...failures];
  try {
    const retry = await request({
      instruction:
        "只核对以下未通过的记忆，按原件逐字引用。适用对象、维度和原记录编号须一致。变更本人纠正时引用可唯一定位的完整新依据，逐项核对权威性、生效时间和反证。证据不足则放弃该项。仅返回 memoryOps，不重复工作和提醒。",
      failures,
    });
    for (const item of retry.memoryOps) {
      const index = remaining.findIndex(
        ({ item: old }) =>
          old.previousFactId === item.previousFactId &&
          old.factKind === item.factKind &&
          old.topicKey === item.topicKey &&
          old.op === item.op &&
          old.scopeTarget === item.scopeTarget &&
          old.supersessionKey === item.supersessionKey
      );
      if (
        index >= 0 &&
        item.citations.length &&
        item.citations.some((r) => r.quote?.trim()) &&
        !evidenceError(ctx, item)
      ) {
        out.memoryOps.push(item);
        const failed = remaining[index].item;
        if (out.alert && failed.narrative === item.narrative) {
          const refersToFailure = (r: Outcome["citations"][number]) =>
            failed.citations.some(
              (bad) => r.originalId === bad.originalId && (!r.quote || r.quote === bad.quote)
            );
          if (out.citations.some(refersToFailure))
            out.citations = [...out.citations.filter((r) => !refersToFailure(r)), ...item.citations];
        }
        remaining.splice(index, 1);
      }
    }
  } catch {
    signal?.throwIfAborted();
  }
  if (remaining.length) {
    const dependent = remaining.some(
      ({ item }) =>
        (item.changeNotice && out.alert?.includes(item.changeNotice)) ||
        out.citations.some((r) =>
          item.citations.some(
            (bad) =>
              r.originalId === bad.originalId &&
              (!r.quote ||
                r.quote === bad.quote ||
                !ctx.os.some(
                  (o, i) => r.originalId === "O" + (i + 1) && shownQuote(ctx, o, r.quote!, r.originalId)
                ))
          )
        )
    );
    if (out.alert && dependent) {
      out.alert = undefined;
      out.citations = [];
      out.factRefs = [];
      out.quietOverride = false;
    }
    ctx.evidenceIssue = "部分记忆的引文或适用范围未通过核对，已保留原件和原记录";
    if (ctx.user) out.answer = ctx.evidenceIssue;
  }
}

export function commitMemory(store: LoomLiteDb, ctx: Context, out: Outcome, collect: typeof collectRefs) {
  const { db } = store;
  const { now, domain } = ctx;
  for (const f of out.memoryOps) {
    if (evidenceError(ctx, f)) {
      ctx.evidenceIssue = "部分记忆的引文或适用范围未通过核对，已保留原件和原记录";
      continue;
    }
    const citations = collect(ctx, f.citations);
    check(citations.length, "缺少记忆原件");
    const prev = f.previousFactId ? shown(ctx.facts, ctx.shownFacts, "F", f.previousFactId) : undefined;
    if (
      prev &&
      (!permitted(db, prev) ||
        !db
          .prepare("SELECT 1 FROM narrative_facts WHERE fact_id=? AND domain=? AND recorded_until IS NULL")
          .get(prev.fact_id, domain))
    )
      continue;
    const basis = ctx.os.filter((o) => citations.some((r) => r.originalId === o.original_id));
    const hasExternalClip = basis.some((o) => isExternalClipOriginal(o));
    const owner = !hasExternalClip && basis.some((o) => o.active && o.origin_class === "owner");
    const user = !hasExternalClip && basis.some((o) => currentOwner(ctx, o));
    const since = time(f.validFrom) ?? Math.max(...basis.map((o) => o.occurred_at));
    const rawUntil = time(f.invalidAt);
    const until = rawUntil !== undefined && rawUntil > since ? rawUntil : undefined;
    const scope = prev?.scope_target || f.scopeTarget || "*";
    const dimension =
      prev?.supersession_key || f.supersessionKey || (prev ? key("replaces", prev.fact_id) : null);
    const inferred =
      f.factKind === "hypothesis" || f.basisKind === "inferred" || (f.factKind === "preference" && !owner);
    const effectiveBasisKind: Fact["basis_kind"] = inferred
      ? "inferred"
      : owner && f.basisKind === "owner"
        ? "owner"
        : "evidence";
    const serialized = JSON.stringify(citations);
    const factId = key(domain, f.factKind, f.topicKey, scope, dimension, f.narrative, since, citations);
    if (f.op !== "withdraw" && !basis.some((o) => o.active)) {
      if (
        f.factKind === "event" &&
        !db.prepare("SELECT 1 FROM narrative_facts WHERE fact_id=?").get(factId)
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
        db.prepare(
          "UPDATE narrative_facts SET recorded_until=max(created_at,?),review_at=NULL WHERE fact_id=?"
        ).run(now, factId);
      }
      continue;
    }
    const protectedRows = dimension
      ? (db
          .prepare(
            "SELECT * FROM narrative_facts WHERE domain=? AND supersession_key=? AND scope_target=? AND recorded_until IS NULL AND basis_kind='owner' AND (invalid_at IS NULL OR invalid_at>?)"
          )
          .all(domain, dimension, scope, since) as unknown as Fact[])
      : [];
    if (prev?.basis_kind === "owner") protectedRows.push(prev);
    const notice = !user && protectedRows.length > 0;
    if (
      notice &&
      (inferred ||
        hasExternalClip ||
        !f.changeNotice ||
        !prev ||
        protectedRows.some(
          (row) =>
            row.fact_id !== prev.fact_id ||
            row.fact_kind === "preference" ||
            row.fact_kind === "decision" ||
            !permitted(db, row)
        ))
    )
      continue;
    const announce = () => {
      if (!notice || !f.changeNotice) return;
      if (!out.alert?.includes(f.changeNotice))
        out.alert = [out.alert, f.changeNotice].filter(Boolean).join("\n");
      out.citations.push(...f.citations);
    };
    if (f.op === "withdraw") {
      check(prev && prev.recorded_until == null, "待撤回的记忆版本无效");
      store.withdrawFact(prev.fact_id, now);
      announce();
      continue;
    }
    if (f.op === "correct" && prev && user) {
      store.correct(prev.fact_id, f.narrative, since, now);
      continue;
    }
    const reused =
      prev &&
      inferred &&
      !user &&
      basis.every((o) => refsOf(prev).some((r) => r.originalId === o.original_id));
    const prior =
      prev &&
      prev.narrative === f.narrative &&
      prev.fact_kind === f.factKind &&
      prev.valid_from === since &&
      prev.citations_json === serialized &&
      prev.topic_key === f.topicKey
        ? prev
        : (db
            .prepare(`SELECT * FROM narrative_facts WHERE domain=? AND fact_kind=? AND topic_key=?
      AND scope_target=? AND supersession_key IS ? AND valid_from=? AND narrative=? AND citations_json=?
      AND recorded_until IS NULL LIMIT 1`)
            .get(
              domain,
              f.factKind,
              f.topicKey,
              scope,
              dimension,
              since,
              f.narrative,
              serialized
            ) as unknown as Fact | undefined);
    const review = JSON.parse(prior?.review_json ?? "{}");
    if (f.verifyAt !== undefined) review.verifyAt = time(f.verifyAt);
    if (f.outcome !== undefined) review.outcome = f.outcome ?? undefined;
    if (reused) review.since = JSON.parse(prev.review_json ?? "{}").since ?? prev.created_at;
    const json = Object.keys(review).length ? JSON.stringify(review) : null;
    const reinstated =
      prior &&
      prior.invalid_at != null &&
      prior.invalid_at <= now &&
      dimension &&
      f.invalidAt === undefined &&
      db
        .prepare(`SELECT 1 FROM narrative_facts old
      JOIN narrative_facts replacement ON replacement.fact_id=old.superseded_by
      WHERE old.domain=? AND old.supersession_key=? AND old.scope_target=? AND old.narrative=?
        AND old.citations_json=? AND old.valid_from=? AND (old.invalid_at IS NULL OR old.invalid_at>?)
        AND replacement.valid_from=? AND replacement.recorded_until IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM narrative_facts cur WHERE cur.domain=old.domain
          AND cur.supersession_key=old.supersession_key AND cur.scope_target=old.scope_target
          AND cur.recorded_until IS NULL AND cur.valid_from<=? AND (cur.invalid_at IS NULL OR cur.invalid_at>?))
        LIMIT 1`)
        .get(domain, dimension, scope, f.narrative, serialized, since, now, prior.invalid_at, now, now);
    const changingEnd =
      prior &&
      (f.invalidAt !== undefined || reinstated) &&
      (until != null || f.invalidAt === null || reinstated) &&
      (until ?? null) !== prior.invalid_at;
    if (prior && !changingEnd) {
      if ((f.verifyAt !== undefined || f.outcome !== undefined) && json !== prior.review_json)
        db.prepare(
          "UPDATE narrative_facts SET review_json=?,review_at=? WHERE fact_id=? AND recorded_until IS NULL"
        ).run(json, nextFactReview(since, prior.invalid_at, now, json), prior.fact_id);
      continue;
    }
    const existing = db.prepare("SELECT recorded_until FROM narrative_facts WHERE fact_id=?").get(factId);
    if (existing?.recorded_until === null && !changingEnd) continue;
    const id = changingEnd || existing ? randomUUID() : factId;
    if (
      prev &&
      !prev.supersession_key &&
      dimension &&
      (!inferred || prev.basis_kind === "inferred") &&
      prev.fact_kind === f.factKind
    )
      db.prepare(
        "UPDATE narrative_facts SET supersession_key=? WHERE fact_id=? AND recorded_until IS NULL"
      ).run(dimension, prev.fact_id);
    if (changingEnd) {
      store.withdrawFact(prior.fact_id, now);
      if (inferred && !user) review.since ??= prior.created_at;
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
        ...(f.factKind === "preference" && effectiveBasisKind === "owner"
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
    if (changingEnd)
      db.prepare("UPDATE narrative_facts SET superseded_by=? WHERE fact_id=?").run(saved, prior.fact_id);
    if (saved === id) {
      announce();
      // Flag high-overlap conflicting sibling under same (domain, topic_key, fact_kind, scope_target) with a drifting supersession_key
      if (f.factKind !== "event") {
        const siblings = db
          .prepare(
            `SELECT fact_id, supersession_key, narrative, citations_json
             FROM narrative_facts
             WHERE domain=? AND topic_key=? AND fact_kind=? AND scope_target=?
               AND fact_id<>? AND recorded_until IS NULL
               AND created_at<=? AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)`
          )
          .all(domain, f.topicKey, f.factKind, scope, saved, now, now, now) as Array<{
          fact_id: string;
          supersession_key: string | null;
          narrative: string;
          citations_json: string;
        }>;
        const hasConflictingDrift = siblings.some((sib) => {
          if ((sib.supersession_key ?? null) === (dimension ?? null)) return false;
          if (!sib.supersession_key && !dimension) return false;
          if (!permitted(db, { domain, citations_json: sib.citations_json })) return false;
          return hasHighNarrativeSubjectOverlap(sib.narrative, f.narrative);
        });
        if (hasConflictingDrift) {
          const driftReview = { ...review, conflictDrift: true };
          db.prepare(
            "UPDATE narrative_facts SET review_json=?, review_at=coalesce(review_at,?) WHERE fact_id=? AND recorded_until IS NULL"
          ).run(JSON.stringify(driftReview), now, saved);
        }
      }
    }
  }
}
