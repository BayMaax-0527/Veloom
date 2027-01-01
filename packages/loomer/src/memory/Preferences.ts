import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DEFAULT_LOCALE,
  getCompiledPolicyRule,
  type LocaleCode,
  type LoomSignature,
  runSignature,
  SignatureExecutionError,
  type SignatureIO,
} from "../ldce/Index.js";
import { check, hash, key } from "../ldce/Primitives.js";
import { type ShortFtsOptions, syncFactShortTokens } from "../storage/AdaptiveShortFts.js";
import {
  type CitationRef,
  type FactRow,
  type Namespace,
  normalizeNamespace,
  type OriginalRow,
  PRINCIPAL_ORIGIN_CLASS,
} from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import { isVisible } from "./EvidenceScope.js";

export type StylePreferenceCategory = "tone" | "salutation" | "structure" | "reporting";

export interface PreferenceMeta {
  v: 1;
  kind?: "style" | "notification";
  styleCategory?: StylePreferenceCategory;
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
  styleCategory: z.enum(["tone", "salutation", "structure", "reporting"]).optional(),
  applicability: z.enum(["target", "global", "unknown"]).default("unknown"),
  status: z.enum(["active", "stopped"]).default("active"),
  evidenceKeys: z.array(z.string().min(8).max(128)).max(64).default([]),
  counterexampleKeys: z.array(z.string().min(8).max(128)).max(32).optional(),
  counterexampleAt: z.number().int().nonnegative().optional(),
  stoppedAt: z.number().int().nonnegative().optional(),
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
    ...(meta.styleCategory ? { styleCategory: meta.styleCategory } : {}),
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

export function isPreferenceStopped(fact: Pick<FactRow, "preference_json">): boolean {
  return parsePreferenceMeta(fact.preference_json)?.status === "stopped";
}

export function isNotificationPreference(fact: Pick<FactRow, "preference_json">): boolean {
  return parsePreferenceMeta(fact.preference_json)?.kind === "notification";
}

/**
 * Normalize a workspace file path, locator, or artifact title into `file:<ext>:<basename>`
 * so file-editing preferences match target hints deterministically.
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

export function preferenceEvidenceCount(fact: Pick<FactRow, "preference_json" | "confidence">): number {
  const meta = parsePreferenceMeta(fact.preference_json);
  if (meta) return meta.evidenceKeys.length;
  return Number(fact.confidence ?? 0) >= 0.55 ? 2 : 1;
}

/**
 * Extract a diff-centered window around the actual edit so changes deep inside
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

export interface NotificationPreferenceTuple {
  domain: Namespace;
  sourceId: string;
  threadOrCounterparty: string;
  topicKey: string;
}

export const NOTIFICATION_DISMISS_STRIKE_THRESHOLD = 3;

export function notificationScopeTarget(tuple: NotificationPreferenceTuple): string {
  const digest = hash(
    "notify-scope-v1",
    normalizeNamespace(tuple.domain),
    tuple.sourceId.trim().toLowerCase(),
    tuple.threadOrCounterparty.trim().toLowerCase(),
    tuple.topicKey.trim().toLowerCase()
  ).slice(0, 32);
  return `notify:${digest}`;
}

export function resolveNotificationTupleFromInput(
  domain: Namespace,
  input: {
    topicKey?: string | null;
    title?: string | null;
    counterpartyId?: string | null;
    threadKey?: string | null;
    citedOriginals: ReadonlyArray<
      Pick<OriginalRow, "source_id" | "origin_class" | "thread_key" | "recipient_scope" | "actor_id"> & {
        category?: string;
      }
    >;
    locale?: LocaleCode;
  }
): { tuple: NotificationPreferenceTuple; displayTopic: string } | undefined {
  const ns = normalizeNamespace(domain);
  const primary =
    input.citedOriginals.find(
      (o) => o.origin_class !== PRINCIPAL_ORIGIN_CLASS && o.category !== "agent_decision"
    ) ?? input.citedOriginals[0];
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
  const fallbackDisplay = input.locale === "zh-CN" ? "相关动态" : "Related updates";
  return {
    tuple: { domain: ns, sourceId, threadOrCounterparty, topicKey },
    displayTopic: rawTopic || fallbackDisplay,
  };
}

/**
 * Check whether an active, non-stopped notification-downgrade preference applies
 * to the given `(domain, sourceId, threadOrCounterparty, topicKey)` tuple.
 */
export function shouldDowngradeToDigest(
  driver: SyncSqliteDriver,
  tuple: NotificationPreferenceTuple | undefined,
  now = Date.now()
): { downgrade: boolean; factId?: string } {
  if (!tuple) return { downgrade: false };
  const ns = normalizeNamespace(tuple.domain);
  const scopeTarget = notificationScopeTarget(tuple);
  const row = driver
    .prepare(
      "SELECT * FROM narrative_facts WHERE domain=? AND fact_kind='preference' AND scope_target=? AND recorded_until IS NULL AND (invalid_at IS NULL OR invalid_at>?) AND confidence>=0.55 ORDER BY created_at DESC, rowid DESC LIMIT 1"
    )
    .get<FactRow>(ns, scopeTarget, now);
  if (
    !row ||
    !isNotificationPreference(row) ||
    isPreferenceStopped(row) ||
    !isVisible(driver, row.citations_json, { domain: ns, external: false })
  ) {
    return { downgrade: false };
  }
  return { downgrade: true, factId: row.fact_id };
}

export interface PreferenceStoreHost {
  readonly driver: SyncSqliteDriver;
  readonly shortFtsOptions?: ShortFtsOptions;
  readonly locale?: LocaleCode;
  tx<T>(fn: () => T): T;
  fact(
    input: {
      fact_id?: string;
      domain?: Namespace;
      fact_kind: FactRow["fact_kind"];
      basis_kind: FactRow["basis_kind"];
      confidence?: number | null;
      topic_key: string;
      scope_target?: string;
      supersession_key?: string | null;
      narrative: string;
      tags_text?: string;
      valid_from: number;
      invalid_at?: number | null;
      citations_json?: string;
      preference_json?: string | null;
    },
    now?: number,
    opts?: { invalidate?: boolean }
  ): string;
}

/**
 * Explicitly stop adopting an inferred (or active) preference fact.
 * Marks `preference_json.status = 'stopped'` and closes its active recording interval.
 */
export function stopPreference(store: PreferenceStoreHost, factId: string, now = Date.now()): void {
  const zh = store.locale === "zh-CN";
  store.tx(() => {
    const row = store.driver
      .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
      .get<FactRow>(factId);
    check(
      row && row.fact_kind === "preference",
      zh ? "该偏好记录不存在或已停用" : "Preference fact does not exist or is already stopped"
    );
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
    const closeStmt = store.driver.prepare(
      "UPDATE narrative_facts SET preference_json=?, recorded_until=max(created_at,?), review_at=NULL WHERE fact_id=? AND recorded_until IS NULL"
    );
    closeStmt.run(JSON.stringify(nextMeta), now, factId);
    if (existing.kind === "notification" || row.scope_target.startsWith("notify:")) {
      const siblings = store.driver
        .prepare(
          "SELECT * FROM narrative_facts WHERE domain=? AND fact_kind='preference' AND scope_target=? AND recorded_until IS NULL AND fact_id<>?"
        )
        .all<FactRow>(row.domain, row.scope_target, factId);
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

// ---------------------------------------------------------------------------
// Bilingual StylePreferenceSignature & standalone diff learning
// ---------------------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

export interface StylePreferenceContext {
  hasExistingPreferences: boolean;
  existingNarratives: readonly string[];
}

export interface StylePreferenceOutcome {
  action: "new" | "support" | "counterexample" | "uncertain" | "ignore";
  targetId?: string | null;
  preference?: string | null;
}

export function buildStylePreferenceWireSchema(ctx: StylePreferenceContext) {
  if (!ctx.hasExistingPreferences) {
    return z.object({
      action: z.enum(["new", "uncertain", "ignore"]),
      preference: z.string().trim().max(240).nullish(),
    });
  }
  return z.object({
    action: z.enum(["new", "support", "counterexample", "uncertain", "ignore"]),
    targetId: z.string().trim().max(16).nullish(),
    preference: z.string().trim().max(240).nullish(),
  });
}

export const stylePreferenceSignature: LoomSignature<
  StylePreferenceContext,
  Record<string, unknown>,
  StylePreferenceOutcome
> = {
  id: "StylePreference",
  stage: "S2",
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: false,
  defaultLocale: DEFAULT_LOCALE,
  wireSchema: (ctx) => buildStylePreferenceWireSchema(ctx) as z.ZodType<Record<string, unknown>>,
  normalizeInbound: (raw, ctx) => {
    if (!isRecord(raw)) return raw;
    let action = typeof raw.action === "string" ? raw.action : undefined;
    if (action === "merge") action = "support";
    if (action === "conflict") action = "counterexample";
    let targetId = typeof raw.targetId === "string" ? raw.targetId : undefined;
    const preference = typeof raw.preference === "string" ? raw.preference : undefined;
    if (!action) {
      const trimmed = preference?.trim();
      if (!trimmed) return { action: "ignore" };
      const idx = ctx.existingNarratives.findIndex((n) => n === trimmed);
      if (ctx.hasExistingPreferences && idx >= 0) {
        action = "support";
        targetId = `P${idx + 1}`;
      } else {
        action = "new";
      }
    }
    return {
      action,
      ...(ctx.hasExistingPreferences && targetId !== undefined ? { targetId } : {}),
      ...(preference !== undefined ? { preference } : {}),
    };
  },
  parseAndVerify: (wire) => ({
    ok: true,
    value: {
      action: wire.action as StylePreferenceOutcome["action"],
      targetId: typeof wire.targetId === "string" ? wire.targetId : null,
      preference: typeof wire.preference === "string" ? wire.preference : null,
    },
  }),
  policies: [
    {
      id: "preference.style_revision",
      when: () => true,
      rule: (_ctx, locale) =>
        locale === "zh-CN"
          ? `${getCompiledPolicyRule("preference.style_revision", locale)}修改数字、事实、姓名、价格或临时让步必须选 ignore。`
          : `${getCompiledPolicyRule("preference.style_revision", locale)} Choose ignore for changes to numbers, facts, names, prices, or one-off concessions.`,
    },
    {
      id: "preference.existing_match",
      when: (c) => c.hasExistingPreferences,
      rule: (_ctx, locale) =>
        locale === "zh-CN"
          ? "对照 existingPreferences 的 P 编号：语义相同选 support 并填合并表述，明显反例选 counterexample，targetId 仅用本次提供的 P 编号。"
          : "Compare against existingPreferences P identifiers: choose support with merged wording if semantically identical, counterexample if contradicting, and use only P identifiers shown in this input for targetId.",
    },
  ],
};

function mergeCitationsJson(leftJson: string, rightJson: string): string {
  const all = [
    ...(JSON.parse(leftJson || "[]") as CitationRef[]),
    ...(JSON.parse(rightJson || "[]") as CitationRef[]),
  ];
  const unique = new Map<string, CitationRef>();
  for (const c of all) {
    if (!c?.originalId) continue;
    unique.set(key(c.originalId, c.factId), c);
  }
  return JSON.stringify([...unique.values()]);
}

function eventAlreadyConsumed(
  driver: SyncSqliteDriver,
  domain: Namespace,
  subject: string,
  dedupKey: string
): boolean {
  const rows = driver
    .prepare(
      "SELECT preference_json FROM narrative_facts WHERE domain=? AND fact_kind='preference' AND scope_target=? AND preference_json IS NOT NULL"
    )
    .all<{ preference_json: string | null }>(domain, subject);
  for (const row of rows) {
    const meta = parsePreferenceMeta(row.preference_json);
    if (!meta) continue;
    if (meta.evidenceKeys.includes(dedupKey) || meta.counterexampleKeys?.includes(dedupKey)) {
      return true;
    }
  }
  return false;
}

export interface LearnStylePreferenceInput {
  domain: Namespace;
  subject: string;
  topicKey: string;
  before: string;
  after: string;
  citationsJson: string;
  eventKey?: string;
}

/**
 * Standalone preference learning from a `(before, after)` edit pair with 2-strike promotion
 * (`0.25 -> 0.55`) and counterexample demotion.
 */
export async function learnStylePreference(
  store: PreferenceStoreHost,
  io: SignatureIO,
  input: LearnStylePreferenceInput
): Promise<StylePreferenceOutcome | undefined> {
  const domain = normalizeNamespace(input.domain);
  const subject = input.subject.trim();
  if (!subject) return undefined;
  if (!isVisible(store.driver, input.citationsJson, { domain, external: true })) return undefined;

  const { beforeExcerpt, afterExcerpt, diffChars } = extractDiffWindow(input.before, input.after);
  if (diffChars <= 12) return undefined;

  const dedupKey = hash(
    "pref-adoption-v1",
    domain,
    subject,
    input.eventKey ?? `${input.topicKey}:${hash(input.before)}:${hash(input.after)}`
  );
  if (eventAlreadyConsumed(store.driver, domain, subject, dedupKey)) return undefined;

  const candidates = store.driver
    .prepare(
      "SELECT * FROM narrative_facts WHERE domain=? AND fact_kind='preference' AND basis_kind='inferred' AND scope_target=? AND recorded_until IS NULL ORDER BY created_at DESC LIMIT 12"
    )
    .all<FactRow>(domain, subject)
    .filter(
      (row) =>
        isVisible(store.driver, row.citations_json, { domain, external: true }) &&
        !isPreferenceStopped(row) &&
        !isNotificationPreference(row)
    );

  const candidatePrompt = candidates.map((row, index) => ({
    id: `P${index + 1}`,
    text: row.narrative,
  }));

  let decision: StylePreferenceOutcome;
  try {
    decision = (
      await runSignature(
        io,
        stylePreferenceSignature,
        {
          hasExistingPreferences: candidatePrompt.length > 0,
          existingNarratives: candidates.map((c) => c.narrative),
        },
        {
          before: beforeExcerpt,
          after: afterExcerpt,
          subject,
          ...(candidatePrompt.length ? { existingPreferences: candidatePrompt } : {}),
        }
      )
    ).value;
  } catch (err) {
    if (err instanceof SignatureExecutionError) return undefined;
    throw err;
  }

  const action = decision.action;
  const targetId = decision.targetId ?? undefined;
  const preference = decision.preference?.trim() || undefined;
  if (action === "ignore" || action === "uncertain") return decision;

  let matchedCandidate: FactRow | undefined;
  if (action === "support" || action === "counterexample") {
    if (!targetId || !/^P[1-9]\d*$/.test(targetId)) return decision;
    const idx = Number(targetId.slice(1)) - 1;
    matchedCandidate = candidates[idx];
    if (!matchedCandidate) return decision;
  }
  if ((action === "new" || action === "support") && !preference) return decision;

  store.tx(() => {
    if (eventAlreadyConsumed(store.driver, domain, subject, dedupKey)) return;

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
          fact_id: key("pref", domain, subject, dedupKey),
          domain,
          basis_kind: "inferred",
          fact_kind: "preference",
          scope_target: subject,
          topic_key: input.topicKey,
          narrative: preference,
          confidence: 0.25,
          valid_from: io.now,
          citations_json: input.citationsJson,
          supersession_key: key("style", subject, preference),
          preference_json: JSON.stringify(meta),
        },
        io.now,
        { invalidate: false }
      );
      return;
    }

    if (!matchedCandidate) return;
    const livePrior = store.driver
      .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
      .get<FactRow>(matchedCandidate.fact_id);
    if (
      !livePrior ||
      !isVisible(store.driver, livePrior.citations_json, { domain, external: true }) ||
      isPreferenceStopped(livePrior)
    ) {
      return;
    }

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
      store.driver
        .prepare(
          "UPDATE narrative_facts SET confidence=0.25, preference_json=? WHERE fact_id=? AND recorded_until IS NULL"
        )
        .run(JSON.stringify(nextMeta), livePrior.fact_id);
      return;
    }

    const nextEvidenceKeys = [...priorMeta.evidenceKeys, dedupKey].slice(-64);
    const counterCount = priorMeta.counterexampleKeys?.length ?? 0;
    const netSupport = nextEvidenceKeys.length - counterCount;
    const nextConfidence =
      nextEvidenceKeys.length >= 2 && (counterCount === 0 || netSupport >= 2) ? 0.55 : 0.25;
    const nextMeta: PreferenceMeta = {
      ...priorMeta,
      kind: priorMeta.kind ?? "style",
      applicability: livePrior.scope_target === "*" ? priorMeta.applicability : "target",
      evidenceKeys: nextEvidenceKeys,
    };
    const nextNarrative = preference || livePrior.narrative;
    const mergedCitations = mergeCitationsJson(livePrior.citations_json, input.citationsJson);

    if (nextNarrative === livePrior.narrative) {
      store.driver
        .prepare(
          "UPDATE narrative_facts SET confidence=?, citations_json=?, preference_json=? WHERE fact_id=? AND recorded_until IS NULL"
        )
        .run(nextConfidence, mergedCitations, JSON.stringify(nextMeta), livePrior.fact_id);
      syncFactShortTokens(store.driver, { fact_id: livePrior.fact_id }, store.shortFtsOptions);
    } else {
      const nextId = randomUUID();
      const supersessionKey = livePrior.supersession_key || key("style", subject, livePrior.fact_id);
      store.driver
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
      store.driver
        .prepare("UPDATE narrative_facts SET superseded_by=? WHERE fact_id=?")
        .run(nextId, livePrior.fact_id);
    }
  });

  return decision;
}
