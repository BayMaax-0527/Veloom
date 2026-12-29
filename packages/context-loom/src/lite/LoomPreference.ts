import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { LiteCitation, LiteDomain, LiteFacets } from "@veloom/shared/LoomLite.js";
import { check, hash, key } from "../core/Contracts.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { citedSources } from "./LoomSearch.js";
import {
  ask,
  getWork,
  original,
  parse,
  permitted,
  refsOf,
  type Card,
  type Fact,
  type LiteIO,
  type Original,
  type Work,
} from "./LoomWork.js";

export interface PreferenceMeta {
  v: 1;
  kind?: "style" | "notification";
  applicability: "target" | "global" | "unknown";
  status: "active" | "stopped";
  /** Irreversible SHA-256 hashes of independent adoption/dismiss events (never raw addresses/permits/text). */
  evidenceKeys: string[];
  counterexampleKeys?: string[];
  counterexampleAt?: number;
  stoppedAt?: number;
}

const preferenceMetaSchema = z.object({
  v: z.literal(1),
  kind: z.enum(["style", "notification"]).optional(),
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
    ...(meta.kind ? { kind: meta.kind } : {}),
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
    ...(meta.counterexampleAt != null && Number.isSafeInteger(meta.counterexampleAt)
      ? { counterexampleAt: meta.counterexampleAt }
      : {}),
    ...(meta.stoppedAt != null && Number.isSafeInteger(meta.stoppedAt) ? { stoppedAt: meta.stoppedAt } : {}),
  };
  return JSON.stringify(clean);
}

export function isPreferenceStopped(fact: Pick<Fact, "preference_json">): boolean {
  return parsePreferenceMeta(fact.preference_json)?.status === "stopped";
}

export function isNotificationPreference(fact: Pick<Fact, "preference_json">): boolean {
  return parsePreferenceMeta(fact.preference_json)?.kind === "notification";
}

/**
 * Normalize a workspace file path, locator, or artifact title into `file:<ext>:<basename>`
 * (lowercase extension without leading dot, lowercase filename stem without trailing `.ext`)
 * so file-editing preferences match `extractTargetHints` deterministically.
 */
export function normalizeFilePreferenceTarget(
  rawPathOrTitle: string | undefined | null,
  fallbackExt = "txt"
): string | undefined {
  const cleaned = (rawPathOrTitle ?? "").trim().replaceAll("\\", "/");
  if (!cleaned) return undefined;
  const leaf = cleaned.split("/").filter(Boolean).pop()?.trim().toLowerCase();
  if (!leaf) return undefined;
  const extMatch = /\.([a-z0-9]{1,12})$/.exec(leaf);
  const cleanFallback = fallbackExt.trim().replace(/^\.+/, "").toLowerCase() || "txt";
  const ext = extMatch ? extMatch[1]! : cleanFallback;
  const stem = (extMatch ? leaf.slice(0, -extMatch[0].length) : leaf).trim();
  if (!stem) return undefined;
  return `file:${ext}:${stem}`;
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
        f.filePlans?.find((x) => x.id === applied.productId) ??
        f.artifacts?.find((x) => x.id === applied.productId)
      );
    });
    return { before: initial, after: current };
  };

  const { before, after } = extractPair(card);
  if (!before || !after?.edited || after.revision !== applied.revision) return;

  recordNotificationAdoption(store, card, io.now);

  const bodyOf = (p: NonNullable<typeof after>): string => {
    if ("bodyText" in p) return p.bodyText;
    if ("intent" in p) {
      if (p.intent.op === "replace_text") return p.intent.after;
      const maybeHunks = (p.intent as { hunks?: Array<{ after?: string }> }).hunks;
      if (Array.isArray(maybeHunks)) {
        return maybeHunks.map((h) => h.after ?? "").join("\n");
      }
      return "";
    }
    return p.content ?? "";
  };
  const a = bodyOf(before);
  const b = bodyOf(after);
  const { beforeExcerpt, afterExcerpt, diffChars } = extractDiffWindow(a, b);
  if (diffChars <= 12) return;

  const subject =
    "bodyText" in after
      ? original(store.db, after.sourceRef, card.domain, false)?.actor_id || after.recipient
      : "intent" in after
        ? (() => {
            const fileOrig = original(store.db, after.fileRef, card.domain, false);
            return normalizeFilePreferenceTarget(fileOrig?.locator || fileOrig?.title || after.title, "txt");
          })()
        : normalizeFilePreferenceTarget(
            after.filePath || after.title,
            after.kind === "mindmap" ? "vmap" : after.kind === "html" ? "html" : "md"
          );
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
  ).filter((row) => permitted(store.db, row) && !isPreferenceStopped(row) && !isNotificationPreference(row));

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
        kind: "style",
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
      kind: priorMeta.kind ?? "style",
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
    const closeStmt = store.db.prepare(
      "UPDATE narrative_facts SET preference_json=?, recorded_until=max(created_at,?), review_at=NULL WHERE fact_id=? AND recorded_until IS NULL"
    );
    closeStmt.run(JSON.stringify(nextMeta), now, factId);
    if (existing.kind === "notification" || row.scope_target.startsWith("notify:")) {
      const siblings = store.db
        .prepare(
          "SELECT * FROM narrative_facts WHERE domain=? AND fact_kind='preference' AND scope_target=? AND recorded_until IS NULL AND fact_id<>?"
        )
        .all(row.domain, row.scope_target, factId) as unknown as Fact[];
      for (const sibling of siblings) {
        if (!isNotificationPreference(sibling) && !sibling.scope_target.startsWith("notify:")) continue;
        const sibMeta = parsePreferenceMeta(sibling.preference_json) ?? {
          v: 1 as const,
          kind: "notification" as const,
          applicability: "target" as const,
          status: "active" as const,
          evidenceKeys: [],
        };
        const stoppedSibMeta: PreferenceMeta = {
          ...sibMeta,
          kind: "notification",
          status: "stopped",
          stoppedAt: now,
        };
        closeStmt.run(JSON.stringify(stoppedSibMeta), now, sibling.fact_id);
      }
    }
  });
}

export interface NotificationPreferenceTuple {
  domain: LiteDomain;
  sourceId: string;
  threadOrCounterparty: string;
  topicKey: string;
}

export const NOTIFICATION_DISMISS_STRIKE_THRESHOLD = 3;

export function notificationScopeTarget(tuple: NotificationPreferenceTuple): string {
  const digest = hash(
    "notify-scope-v1",
    tuple.domain,
    tuple.sourceId.trim().toLowerCase(),
    tuple.threadOrCounterparty.trim().toLowerCase(),
    tuple.topicKey.trim().toLowerCase()
  ).slice(0, 32);
  return `notify:${digest}`;
}

export function resolveNotificationTupleFromWorkInput(
  domain: LiteDomain,
  input: {
    topicKey?: string | null;
    title?: string | null;
    counterpartyId?: string | null;
    threadKey?: string | null;
    citedOriginals: ReadonlyArray<
      Pick<
        Original,
        "source_id" | "origin_class" | "category" | "thread_key" | "recipient_scope" | "actor_id"
      >
    >;
  }
): { tuple: NotificationPreferenceTuple; displayTopic: string } | undefined {
  const primary =
    input.citedOriginals.find((o) => o.origin_class !== "owner" && o.category !== "agent_decision") ??
    input.citedOriginals[0];
  const sourceId = (primary?.source_id ?? "").trim().toLowerCase();
  const threadOrCounterparty = (
    primary?.origin_class === "group_or_cc"
      ? input.threadKey ||
        primary.thread_key ||
        primary.recipient_scope ||
        input.counterpartyId ||
        primary.actor_id ||
        ""
      : input.counterpartyId ||
        primary?.actor_id ||
        input.threadKey ||
        primary?.thread_key ||
        primary?.recipient_scope ||
        ""
  )
    .trim()
    .toLowerCase();
  const rawTopic = (input.topicKey || input.title || "").trim();
  const topicKey = rawTopic.toLowerCase();
  if (!sourceId && !threadOrCounterparty && !topicKey) return undefined;
  return {
    tuple: { domain, sourceId, threadOrCounterparty, topicKey },
    displayTopic: rawTopic || "相关动态",
  };
}

export function resolveNotificationTupleFromCard(
  db: DatabaseSync,
  card: Pick<Card, "card_id" | "work_id" | "domain" | "title" | "citations_json">
): { tuple: NotificationPreferenceTuple; displayTopic: string; citationsJson: string } | undefined {
  const w = card.work_id ? getWork(db, card.work_id) : undefined;
  const cardRefs = refsOf(card);
  const effectiveRefs = cardRefs.length > 0 ? cardRefs : w ? refsOf(w) : [];
  const citedOriginals: Original[] = [];
  for (const r of effectiveRefs) {
    if (!r.originalId) continue;
    const o = original(db, r.originalId, card.domain, false);
    if (o) citedOriginals.push(o);
  }
  const resolved = resolveNotificationTupleFromWorkInput(card.domain, {
    topicKey: w?.topic_key || card.title,
    title: card.title,
    counterpartyId: w?.counterparty_id,
    threadKey: w?.thread_key,
    citedOriginals,
  });
  if (!resolved) return undefined;
  const citationsJson = JSON.stringify(
    effectiveRefs.filter((r) => typeof r.originalId === "string" && r.originalId.length > 0)
  );
  if (citationsJson === "[]" || !citedSources(db, citationsJson, { domain: card.domain })) {
    return undefined;
  }
  return { ...resolved, citationsJson };
}

function hasRecentAdoptionForTuple(
  db: DatabaseSync,
  tuple: NotificationPreferenceTuple,
  sinceMs: number,
  excludeCardId?: string
): boolean {
  const handledCards = db
    .prepare(
      `SELECT c.card_id, c.work_id, c.title, c.citations_json
       FROM work_cards c
       WHERE c.domain=? AND c.updated_at>=?
         AND (
           c.card_state='handled'
           OR json_extract(c.facets_json,'$.chosenOptionId') IS NOT NULL
           OR EXISTS (SELECT 1 FROM json_each(c.facets_json,'$.replyDrafts') WHERE json_extract(value,'$.edited')=1)
           OR EXISTS (SELECT 1 FROM json_each(c.facets_json,'$.filePlans') WHERE json_extract(value,'$.edited')=1)
         )
       ORDER BY c.updated_at DESC LIMIT 40`
    )
    .all(tuple.domain, sinceMs) as unknown as Array<
    Pick<Card, "card_id" | "work_id" | "domain" | "title" | "citations_json"> & { domain: LiteDomain }
  >;
  const targetKey = notificationScopeTarget(tuple);
  for (const row of handledCards) {
    if (excludeCardId && row.card_id === excludeCardId) continue;
    const candidate = resolveNotificationTupleFromCard(db, { ...row, domain: tuple.domain });
    if (candidate && notificationScopeTarget(candidate.tuple) === targetKey) return true;
  }
  return false;
}

/**
 * Reset any unconfirmed (< 3 strikes) consecutive notification-dismiss counter when
 * the user adopts, edits, chooses an option on, or completes an item of the same tuple.
 */
export function recordNotificationAdoption(
  store: LoomLiteDb,
  targetCardOrWork: Pick<Card, "card_id" | "work_id" | "domain" | "title" | "citations_json"> | Work,
  now = Date.now()
): void {
  const { db } = store;
  let tuple: NotificationPreferenceTuple | undefined;
  let eventSeed: string;
  if ("card_id" in targetCardOrWork) {
    tuple = resolveNotificationTupleFromCard(db, targetCardOrWork)?.tuple;
    eventSeed = targetCardOrWork.card_id;
  } else {
    const citedOriginals = refsOf(targetCardOrWork)
      .map((r) => (r.originalId ? original(db, r.originalId, targetCardOrWork.domain, false) : undefined))
      .filter((o): o is Original => Boolean(o));
    tuple = resolveNotificationTupleFromWorkInput(targetCardOrWork.domain, {
      topicKey: targetCardOrWork.topic_key,
      title: targetCardOrWork.title,
      counterpartyId: targetCardOrWork.counterparty_id,
      threadKey: targetCardOrWork.thread_key,
      citedOriginals,
    })?.tuple;
    eventSeed = `${targetCardOrWork.work_id}:${targetCardOrWork.revision}`;
  }
  if (!tuple) return;
  const scopeTarget = notificationScopeTarget(tuple);
  const activeRow = db
    .prepare(
      "SELECT * FROM narrative_facts WHERE domain=? AND fact_kind='preference' AND scope_target=? AND recorded_until IS NULL AND (invalid_at IS NULL OR invalid_at>?) ORDER BY created_at DESC, rowid DESC LIMIT 1"
    )
    .get(tuple.domain, scopeTarget, now) as unknown as Fact | undefined;
  if (!activeRow || !isNotificationPreference(activeRow) || isPreferenceStopped(activeRow)) return;
  // Only reset unconfirmed (< 3 strikes) streaks; once activated (>= 0.55), only explicit stopPreference revokes it.
  if (Number(activeRow.confidence ?? 0) >= 0.55) return;
  const meta = parsePreferenceMeta(activeRow.preference_json);
  if (!meta) return;
  const adoptionKey = hash("notif-adoption-v1", tuple.domain, scopeTarget, eventSeed);
  const nextMeta: PreferenceMeta = {
    ...meta,
    kind: "notification",
    evidenceKeys: [],
    counterexampleKeys: [...(meta.counterexampleKeys ?? []), adoptionKey].slice(-32),
    counterexampleAt: now,
  };
  db.prepare(
    "UPDATE narrative_facts SET preference_json=?, recorded_until=max(created_at,?), review_at=NULL WHERE fact_id=? AND recorded_until IS NULL"
  ).run(JSON.stringify(nextMeta), now, activeRow.fact_id);
}

/**
 * Record a card `dismiss` signal under `kind: "notification"`.
 * Activates digest downgrade (`confidence = 0.75 >= 0.55`) after 3 consecutive ignores
 * of the same `(domain, sourceId, threadOrCounterparty, topicKey)` with 0 adoptions,
 * OR immediately when `opts.muteTopic === true`.
 */
export function recordNotificationDismiss(
  store: LoomLiteDb,
  card: Pick<Card, "card_id" | "work_id" | "domain" | "title" | "citations_json">,
  now = Date.now(),
  opts?: { muteTopic?: boolean }
): { factId?: string; downgraded: boolean; dismissCount: number } {
  return store.tx(() => {
    const { db } = store;
    const resolved = resolveNotificationTupleFromCard(db, card);
    if (!resolved) return { downgraded: false, dismissCount: 0 };
    const { tuple, displayTopic, citationsJson } = resolved;
    const scopeTarget = notificationScopeTarget(tuple);
    const supersessionKey = key("notify-digest", scopeTarget);
    const dedupKey = hash("notif-dismiss-v1", tuple.domain, scopeTarget, card.card_id);

    const existing = db
      .prepare(
        "SELECT * FROM narrative_facts WHERE domain=? AND fact_kind='preference' AND scope_target=? AND recorded_until IS NULL AND (invalid_at IS NULL OR invalid_at>?) ORDER BY created_at DESC, rowid DESC LIMIT 1"
      )
      .get(tuple.domain, scopeTarget, now) as unknown as Fact | undefined;

    const existingMeta = existing ? parsePreferenceMeta(existing.preference_json) : undefined;
    let priorKeys =
      existing && existingMeta?.kind === "notification" && !isPreferenceStopped(existing)
        ? [...existingMeta.evidenceKeys]
        : [];
    const priorCounterexamples =
      existing && existingMeta?.kind === "notification" ? [...(existingMeta.counterexampleKeys ?? [])] : [];
    const wasAlreadyActive = Boolean(
      existing && !isPreferenceStopped(existing) && Number(existing.confidence ?? 0) >= 0.55
    );

    let streakReset = false;
    if (!opts?.muteTopic && !wasAlreadyActive && existing) {
      if (
        priorCounterexamples.length > 0 ||
        hasRecentAdoptionForTuple(db, tuple, existing.created_at, card.card_id)
      ) {
        priorKeys = [];
        streakReset = true;
      }
    }

    const nextKeys = priorKeys.includes(dedupKey) ? priorKeys : [...priorKeys, dedupKey].slice(-64);
    const downgraded =
      wasAlreadyActive ||
      opts?.muteTopic === true ||
      nextKeys.length >= NOTIFICATION_DISMISS_STRIKE_THRESHOLD;
    const nextConfidence = downgraded ? 0.75 : nextKeys.length === 2 ? 0.4 : 0.2;
    const nextNarrative = downgraded
      ? `对「${displayTopic}」相关常规动态改为汇总提醒（紧急事项除外）`
      : `已记录忽略「${displayTopic}」相关动态（${nextKeys.length}/${NOTIFICATION_DISMISS_STRIKE_THRESHOLD}）`;
    const mergedCitations = existing
      ? mergeCitationsJson(existing.citations_json, citationsJson)
      : citationsJson;
    const nextMeta: PreferenceMeta = {
      v: 1,
      kind: "notification",
      applicability: "target",
      status: "active",
      evidenceKeys: nextKeys,
    };

    if (
      !streakReset &&
      existing &&
      existing.narrative === nextNarrative &&
      Number(existing.confidence ?? 0) === nextConfidence
    ) {
      db.prepare(
        "UPDATE narrative_facts SET citations_json=?, preference_json=? WHERE fact_id=? AND recorded_until IS NULL"
      ).run(mergedCitations, JSON.stringify(nextMeta), existing.fact_id);
      return { factId: existing.fact_id, downgraded, dismissCount: nextKeys.length };
    }

    db.prepare(
      "UPDATE narrative_facts SET recorded_until=max(created_at,?), review_at=NULL WHERE domain=? AND fact_kind='preference' AND scope_target=? AND recorded_until IS NULL"
    ).run(now, tuple.domain, scopeTarget);
    const nextId = randomUUID();
    const factId = store.fact(
      {
        fact_id: nextId,
        domain: tuple.domain,
        basis_kind: "inferred",
        fact_kind: "preference",
        scope_target: scopeTarget,
        topic_key: displayTopic,
        supersession_key: supersessionKey,
        narrative: nextNarrative,
        confidence: nextConfidence,
        valid_from: existing ? Math.max(existing.valid_from, now) : now,
        citations_json: mergedCitations,
        preference_json: JSON.stringify(nextMeta),
      },
      now,
      { invalidate: false }
    );
    if (existing && factId !== existing.fact_id) {
      db.prepare("UPDATE narrative_facts SET superseded_by=? WHERE fact_id=?").run(factId, existing.fact_id);
    }
    return { factId, downgraded, dismissCount: nextKeys.length };
  });
}

/**
 * Check whether an active, non-stopped notification-downgrade preference applies
 * to the given `(domain, sourceId, threadOrCounterparty, topicKey)` tuple.
 */
export function shouldDowngradeToDigest(
  db: DatabaseSync,
  tuple: NotificationPreferenceTuple | undefined,
  now = Date.now()
): { downgrade: boolean; factId?: string } {
  if (!tuple) return { downgrade: false };
  const scopeTarget = notificationScopeTarget(tuple);
  const row = db
    .prepare(
      "SELECT * FROM narrative_facts WHERE domain=? AND fact_kind='preference' AND scope_target=? AND recorded_until IS NULL AND (invalid_at IS NULL OR invalid_at>?) AND confidence>=0.55 ORDER BY created_at DESC, rowid DESC LIMIT 1"
    )
    .get(tuple.domain, scopeTarget, now) as unknown as Fact | undefined;
  if (!row || !isNotificationPreference(row) || isPreferenceStopped(row) || !permitted(db, row, false)) {
    return { downgrade: false };
  }
  return { downgrade: true, factId: row.fact_id };
}
