import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { LiteCitation, LiteFacets } from "@veloom/shared/LoomLite.js";
import { check, hash, key } from "../core/Contracts.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { ask, original, parse, permitted, type Card, type Fact, type LiteIO } from "./LoomWork.js";

export interface PreferenceMeta {
  v: 1;
  applicability: "target" | "global" | "unknown";
  status: "active" | "stopped";
  /** Irreversible SHA-256 hashes of independent adoption events (never raw addresses/permits/text). */
  evidenceKeys: string[];
  counterexampleKeys?: string[];
  counterexampleAt?: number;
  stoppedAt?: number;
}

const preferenceMetaSchema = z.object({
  v: z.literal(1),
  applicability: z.enum(["target", "global", "unknown"]).default("unknown"),
  status: z.enum(["active", "stopped"]).default("active"),
  evidenceKeys: z.array(z.string().min(8).max(128)).max(64).default([]),
  counterexampleKeys: z.array(z.string().min(8).max(128)).max(32).optional(),
  counterexampleAt: z.number().int().nonnegative().optional(),
  stoppedAt: z.number().int().nonnegative().optional(),
});

const prefDecisionSchema = z.object({
  action: z.enum(["new", "support", "counterexample", "uncertain", "ignore"]).optional(),
  targetId: z.string().trim().max(16).nullish(),
  preference: z.string().trim().max(240).nullish(),
});

export function parsePreferenceMeta(raw: string | null | undefined): PreferenceMeta | undefined {
  if (!raw) return undefined;
  try {
    const parsed = preferenceMetaSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function sanitizePreferenceMetaForBackup(raw: string | null | undefined): string | null {
  const meta = parsePreferenceMeta(raw);
  if (!meta) return null;
  const clean: PreferenceMeta = {
    v: 1,
    applicability: meta.applicability,
    status: meta.status,
    evidenceKeys: meta.evidenceKeys.filter((k) => /^[a-f0-9]{16,128}$/i.test(k)).slice(0, 64),
    ...(meta.counterexampleKeys?.length
      ? {
          counterexampleKeys: meta.counterexampleKeys
            .filter((k) => /^[a-f0-9]{16,128}$/i.test(k))
            .slice(0, 32),
        }
      : {}),
    ...(meta.stoppedAt != null && Number.isSafeInteger(meta.stoppedAt) ? { stoppedAt: meta.stoppedAt } : {}),
  };
  return JSON.stringify(clean);
}

export function isPreferenceStopped(fact: Pick<Fact, "preference_json">): boolean {
  return parsePreferenceMeta(fact.preference_json)?.status === "stopped";
}

export function preferenceEvidenceCount(fact: Pick<Fact, "preference_json" | "confidence">): number {
  const meta = parsePreferenceMeta(fact.preference_json);
  if (meta) return meta.evidenceKeys.length;
  return Number(fact.confidence ?? 0) >= 0.55 ? 2 : 1;
}

/**
 * Extract a diff-centered window around the actual user edit so changes deep inside
 * long documents/drafts are never truncated away by a fixed leading slice.
 */
export function extractDiffWindow(
  before: string,
  after: string,
  contextPadding = 1200,
  maxWindow = 6000
): { beforeExcerpt: string; afterExcerpt: string; diffChars: number } {
  let first = 0;
  let tail = 0;
  const minLen = Math.min(before.length, after.length);
  while (first < minLen && before[first] === after[first]) first += 1;
  while (tail < minLen - first && before.at(-tail - 1) === after.at(-tail - 1)) tail += 1;
  const diffChars = Math.max(before.length, after.length) - first - tail;

  const sliceAround = (text: string): string => {
    if (text.length <= maxWindow) return text;
    const changeEnd = Math.max(first, text.length - tail);
    const start = Math.max(0, first - contextPadding);
    const end = Math.min(text.length, Math.max(changeEnd + contextPadding, start + maxWindow));
    const boundedEnd = Math.min(end, start + maxWindow);
    return (start > 0 ? "…" : "") + text.slice(start, boundedEnd) + (boundedEnd < text.length ? "…" : "");
  };

  return {
    beforeExcerpt: sliceAround(before),
    afterExcerpt: sliceAround(after),
    diffChars,
  };
}

function mergeCitationsJson(leftJson: string, rightJson: string): string {
  const all = [
    ...(JSON.parse(leftJson || "[]") as LiteCitation[]),
    ...(JSON.parse(rightJson || "[]") as LiteCitation[]),
  ];
  const unique = new Map<string, LiteCitation>();
  for (const c of all) {
    if (!c?.originalId) continue;
    unique.set(key(c.originalId, c.factId), c);
  }
  return JSON.stringify([...unique.values()]);
}

function eventAlreadyConsumed(store: LoomLiteDb, domain: string, subject: string, dedupKey: string): boolean {
  const rows = store.db
    .prepare(
      "SELECT preference_json FROM narrative_facts WHERE domain=? AND fact_kind='preference' AND scope_target=? AND preference_json IS NOT NULL"
    )
    .all(domain, subject) as Array<{ preference_json: string | null }>;
  for (const row of rows) {
    const meta = parsePreferenceMeta(row.preference_json);
    if (!meta) continue;
    if (meta.evidenceKeys.includes(dedupKey) || meta.counterexampleKeys?.includes(dedupKey)) {
      return true;
    }
  }
  return false;
}

export interface AppliedPreferenceInput {
  cardId: string;
  productId: string;
  revision: number;
  /** Optional delivery/receipt event key; hashed irreversibly before persistence. */
  eventKey?: string;
}

export async function learnPreference(
  store: LoomLiteDb,
  io: LiteIO,
  applied: AppliedPreferenceInput
): Promise<void> {
  const loadCard = () =>
    store.db.prepare("SELECT * FROM work_cards WHERE card_id=?").get(applied.cardId) as unknown as
      | Card
      | undefined;
  const card = loadCard();
  if (!card || !permitted(store.db, card)) return;

  const extractPair = (c: Card) => {
    const [initial, current] = [c.initial_snap_json, c.facets_json].map((json) => {
      const f = parse<LiteFacets>(json);
      return (
        f.replyDrafts?.find((x) => x.id === applied.productId) ??
        f.filePlans?.find((x) => x.id === applied.productId)
      );
    });
    return { before: initial, after: current };
  };

  const { before, after } = extractPair(card);
  if (!before || !after?.edited || after.revision !== applied.revision) return;

  const bodyOf = (p: typeof after) =>
    "bodyText" in p ? p.bodyText : p.intent.op === "replace_text" ? p.intent.after : "";
  const a = bodyOf(before);
  const b = bodyOf(after);
  const { beforeExcerpt, afterExcerpt, diffChars } = extractDiffWindow(a, b);
  if (diffChars <= 12) return;

  const subject =
    "bodyText" in after
      ? original(store.db, after.sourceRef, card.domain)?.actor_id || after.recipient
      : after.title;
  if (!subject) return;

  const dedupKey = hash(
    "pref-adoption-v1",
    card.domain,
    subject,
    applied.eventKey
      ? applied.eventKey
      : `${applied.cardId}:${applied.productId}:${applied.revision}:${hash(a)}:${hash(b)}`
  );
  if (eventAlreadyConsumed(store, card.domain, subject, dedupKey)) return;

  const candidates = (
    store.db
      .prepare(
        "SELECT * FROM narrative_facts WHERE domain=? AND fact_kind='preference' AND basis_kind='inferred' AND scope_target=? AND recorded_until IS NULL ORDER BY created_at DESC LIMIT 12"
      )
      .all(card.domain, subject) as unknown as Fact[]
  ).filter((row) => permitted(store.db, row) && !isPreferenceStopped(row));

  const candidatePrompt = candidates.map((row, index) => ({
    id: `P${index + 1}`,
    text: row.narrative,
  }));

  const raw = await ask(
    io,
    "S2",
    "对照用户实际应用的修改，仅提炼可复用的沟通语气或格式偏好。修改数字、事实、姓名、价格或临时让步必须忽略。若已有候选偏好列表 existingPreferences 中存在语义相同（表述可不同）的项，返回 {action:'support',targetId:'P1',preference:'合并后的简短表述'}；若为明显反例返回 {action:'counterexample',targetId:'P1'}；若为新偏好返回 {action:'new',preference:'简短偏好'}；否则返回 {action:'ignore'}。targetId 只能使用本次提供的 P 编号。",
    {
      before: beforeExcerpt,
      after: afterExcerpt,
      subject,
      ...(candidatePrompt.length ? { existingPreferences: candidatePrompt } : {}),
    }
  );
  const parsed = prefDecisionSchema.safeParse(raw);
  if (!parsed.success) return;

  let action = parsed.data.action;
  let targetId = parsed.data.targetId ?? undefined;
  const preference = parsed.data.preference?.trim() || undefined;

  // Backward-compatible fallback for responses returning only { preference }
  if (!action) {
    if (!preference) return;
    const exactMatchIdx = candidates.findIndex((c) => c.narrative === preference);
    if (exactMatchIdx >= 0) {
      action = "support";
      targetId = `P${exactMatchIdx + 1}`;
    } else {
      action = "new";
    }
  }
  if (action === "ignore" || action === "uncertain") return;

  let matchedCandidate: Fact | undefined;
  if (action === "support" || action === "counterexample") {
    if (!targetId || !/^P[1-9]\d*$/.test(targetId)) return;
    const idx = Number(targetId.slice(1)) - 1;
    matchedCandidate = candidates[idx];
    if (!matchedCandidate) return;
  }
  if ((action === "new" || action === "support") && !preference) return;

  store.tx(() => {
    const liveCard = loadCard();
    if (!liveCard || !permitted(store.db, liveCard)) return;
    const livePair = extractPair(liveCard);
    if (!livePair.after?.edited || livePair.after.revision !== applied.revision) return;
    if (eventAlreadyConsumed(store, liveCard.domain, subject, dedupKey)) return;

    if (action === "new" && preference) {
      const meta: PreferenceMeta = {
        v: 1,
        applicability: "target",
        status: "active",
        evidenceKeys: [dedupKey],
      };
      store.fact(
        {
          fact_id: key("pref", liveCard.domain, subject, dedupKey),
          domain: liveCard.domain,
          basis_kind: "inferred",
          fact_kind: "preference",
          scope_target: subject,
          topic_key: liveCard.title,
          narrative: preference,
          confidence: 0.25,
          valid_from: io.now,
          citations_json: liveCard.citations_json,
          supersession_key: key("style", subject, preference),
          preference_json: JSON.stringify(meta),
        },
        io.now,
        { invalidate: false }
      );
      return;
    }

    if (!matchedCandidate) return;
    const livePrior = store.db
      .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
      .get(matchedCandidate.fact_id) as unknown as Fact | undefined;
    if (!livePrior || !permitted(store.db, livePrior) || isPreferenceStopped(livePrior)) return;

    const priorMeta = parsePreferenceMeta(livePrior.preference_json) ?? {
      v: 1 as const,
      applicability: livePrior.scope_target === "*" ? ("unknown" as const) : ("target" as const),
      status: "active" as const,
      evidenceKeys: [hash("legacy-pref-seed", livePrior.fact_id)],
    };
    if (priorMeta.evidenceKeys.includes(dedupKey) || priorMeta.counterexampleKeys?.includes(dedupKey)) {
      return;
    }

    if (action === "counterexample") {
      const nextMeta: PreferenceMeta = {
        ...priorMeta,
        counterexampleKeys: [...(priorMeta.counterexampleKeys ?? []), dedupKey].slice(-32),
        counterexampleAt: io.now,
      };
      store.db
        .prepare(
          "UPDATE narrative_facts SET confidence=0.25, preference_json=? WHERE fact_id=? AND recorded_until IS NULL"
        )
        .run(JSON.stringify(nextMeta), livePrior.fact_id);
      return;
    }

    // action === "support"
    const nextEvidenceKeys = [...priorMeta.evidenceKeys, dedupKey].slice(-64);
    const hasCounterexamples = (priorMeta.counterexampleKeys?.length ?? 0) > 0;
    const nextConfidence = nextEvidenceKeys.length >= 2 && !hasCounterexamples ? 0.55 : 0.25;
    const nextMeta: PreferenceMeta = {
      ...priorMeta,
      applicability: livePrior.scope_target === "*" ? priorMeta.applicability : "target",
      evidenceKeys: nextEvidenceKeys,
    };
    const nextNarrative = preference || livePrior.narrative;
    const mergedCitations = mergeCitationsJson(livePrior.citations_json, liveCard.citations_json);

    if (nextNarrative === livePrior.narrative) {
      store.db
        .prepare(
          "UPDATE narrative_facts SET confidence=?, citations_json=?, preference_json=? WHERE fact_id=? AND recorded_until IS NULL"
        )
        .run(nextConfidence, mergedCitations, JSON.stringify(nextMeta), livePrior.fact_id);
    } else {
      const nextId = randomUUID();
      const supersessionKey = livePrior.supersession_key || key("style", subject, livePrior.fact_id);
      store.db
        .prepare("UPDATE narrative_facts SET recorded_until=max(created_at,?) WHERE fact_id=?")
        .run(io.now, livePrior.fact_id);
      store.fact(
        {
          fact_id: nextId,
          domain: livePrior.domain,
          basis_kind: "inferred",
          fact_kind: "preference",
          scope_target: livePrior.scope_target,
          topic_key: livePrior.topic_key,
          supersession_key: supersessionKey,
          narrative: nextNarrative,
          tags_text: livePrior.tags_text,
          confidence: nextConfidence,
          valid_from: Math.max(livePrior.valid_from, io.now),
          citations_json: mergedCitations,
          preference_json: JSON.stringify(nextMeta),
        },
        io.now,
        { invalidate: false }
      );
      store.db
        .prepare("UPDATE narrative_facts SET superseded_by=? WHERE fact_id=?")
        .run(nextId, livePrior.fact_id);
    }
  });
}

/**
 * Explicitly stop adopting an inferred (or active) preference fact.
 * Marks preference_json.status = 'stopped' and closes its active recording interval
 * without mutating historical delivery receipts.
 */
export function stopPreference(store: LoomLiteDb, factId: string, now = Date.now()): void {
  store.tx(() => {
    const row = store.db
      .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
      .get(factId) as unknown as Fact | undefined;
    check(row && row.fact_kind === "preference", "该偏好记录不存在或已停用");
    const existing = parsePreferenceMeta(row.preference_json) ?? {
      v: 1 as const,
      applicability: row.scope_target === "*" ? ("unknown" as const) : ("target" as const),
      status: "active" as const,
      evidenceKeys: [],
    };
    const nextMeta: PreferenceMeta = {
      ...existing,
      status: "stopped",
      stoppedAt: now,
    };
    store.db
      .prepare(
        "UPDATE narrative_facts SET preference_json=?, recorded_until=max(created_at,?), review_at=NULL WHERE fact_id=? AND recorded_until IS NULL"
      )
      .run(JSON.stringify(nextMeta), now, factId);
  });
}
