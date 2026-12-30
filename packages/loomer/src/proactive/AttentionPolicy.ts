import { isVisible } from "../memory/Index.js";
import {
  type FactRow,
  type Namespace,
  normalizeNamespace,
  type OriginalRow,
  PRINCIPAL_BASIS_KIND,
  PRINCIPAL_ORIGIN_CLASS,
  type Principal,
} from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import type { ProactiveAttribution } from "./ProactiveSignatures.js";
import type { SettlingWindow, WorkItemKind, WorkItemRow } from "./WorkSchemaExtension.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const GENERIC_PRINCIPAL_LABELS = new Set([
  "owner",
  "self",
  "user",
  "principal",
  "本人对话",
  "本人决定",
  "本人更新工作",
  "本人添加",
  "用户",
]);

const CJK_ORDINAL_CHARS = new Set([
  "零",
  "一",
  "二",
  "两",
  "三",
  "四",
  "五",
  "六",
  "七",
  "八",
  "九",
  "十",
  "百",
  "千",
  "甲",
  "乙",
  "丙",
  "丁",
  "戊",
  "首",
]);

const NON_GROUP_MESSAGE_CATEGORIES = new Set(["workspace", "calendar", "temporary", "agent_decision"]);
const DEFAULT_DIGEST_ANCHORS: ReadonlyArray<readonly [number, number]> = [
  [9, 0],
  [14, 0],
  [17, 30],
];

const wordSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

export interface QuietHoursConfig {
  /** Local wall-clock start time in `"HH:MM"` format (e.g. `"22:00"`). */
  start: string;
  /** Local wall-clock end time in `"HH:MM"` format (e.g. `"08:00"`). */
  end: string;
}

export interface FileMtimeQuery {
  projectScopeId: string | null;
  locator: string;
  sourceId: string;
}

function normalizePrincipalIdentity(principal?: Principal | string): string[] {
  if (!principal) return [];
  if (typeof principal === "string") return principal.trim() ? [principal.trim()] : [];
  return [principal.id, principal.displayName, ...(principal.aliases ?? [])].filter((s): s is string =>
    Boolean(s && s.trim())
  );
}

function parseHhMm(value?: string): { h: number; min: number } | undefined {
  if (!value) return undefined;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return undefined;
  return { h, min };
}

export function dayStartMs(at: number): number {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function isInQuietHours(now: number, quietHours?: QuietHoursConfig): boolean {
  if (!quietHours) return false;
  const start = parseHhMm(quietHours.start);
  const end = parseHhMm(quietHours.end);
  if (!start || !end) return false;
  const d = new Date(now);
  const mins = d.getHours() * 60 + d.getMinutes();
  const sMins = start.h * 60 + start.min;
  const eMins = end.h * 60 + end.min;
  if (sMins === eMins) return false;
  if (sMins < eMins) {
    return mins >= sMins && mins < eMins;
  }
  return mins >= sMins || mins < eMins;
}

export function nextQuietEndMs(now: number, quietEnd?: string): number | undefined {
  const parsed = parseHhMm(quietEnd);
  if (!parsed) return undefined;
  const d = new Date(now);
  d.setHours(parsed.h, parsed.min, 0, 0);
  if (d.getTime() <= now) {
    d.setDate(d.getDate() + 1);
    d.setHours(parsed.h, parsed.min, 0, 0);
  }
  return d.getTime();
}

export function nextMorningReleaseMs(now: number, quietEnd?: string): number {
  const next = new Date(dayStartMs(now));
  next.setDate(next.getDate() + 1);
  const parsed = parseHhMm(quietEnd);
  if (parsed && (parsed.h > 0 || parsed.min > 0)) {
    next.setHours(parsed.h, parsed.min, 0, 0);
  } else {
    next.setHours(9, 0, 0, 0);
  }
  return next.getTime();
}

export function nextDigestAnchorMs(now: number): number {
  const minLeadMs = 30 * MINUTE_MS;
  for (let dayOffset = 0; dayOffset <= 1; dayOffset += 1) {
    for (const [h, min] of DEFAULT_DIGEST_ANCHORS) {
      const candidate = new Date(now);
      candidate.setDate(candidate.getDate() + dayOffset);
      candidate.setHours(h, min, 0, 0);
      if (candidate.getTime() - now >= minLeadMs) {
        return candidate.getTime();
      }
    }
  }
  const fallback = new Date(dayStartMs(now));
  fallback.setDate(fallback.getDate() + 1);
  fallback.setHours(9, 0, 0, 0);
  return fallback.getTime();
}

function extractQualifierTokens(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  const asciiMatches = lower.match(/[a-z]*\d+(?:\.\d+)*/g);
  for (const tok of asciiMatches ?? []) {
    out.add(tok);
    const digitsOnly = tok.replace(/^[a-z]+/, "");
    if (digitsOnly) out.add(digitsOnly);
  }
  for (const ch of lower) {
    if (CJK_ORDINAL_CHARS.has(ch)) out.add(`cjk:${ch}`);
  }
  return out;
}

function extractSemanticWords(text: string): Set<string> {
  const words = new Set<string>();
  const lower = text.toLowerCase();
  if (wordSegmenter) {
    for (const seg of wordSegmenter.segment(lower)) {
      if (!seg.isWordLike) continue;
      const token = seg.segment.trim();
      if (token.length >= 2) words.add(token);
    }
  } else {
    for (const tok of lower.split(/[^a-z0-9]+/)) {
      if (tok.length >= 2) words.add(tok);
    }
  }
  return words;
}

function sameTokenSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const item of a) {
    if (b.has(item)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

function collectPrincipalIdentityTokens(
  driver: SyncSqliteDriver,
  namespace: Namespace,
  principal?: Principal | string
): string[] {
  const tokens = new Set<string>();
  const addCandidate = (raw?: string | null) => {
    const cleaned = (raw ?? "").trim();
    if (!cleaned || GENERIC_PRINCIPAL_LABELS.has(cleaned.toLowerCase())) return;
    const angle = /^([^<]+)<([^>]+)>$/.exec(cleaned);
    if (angle) {
      addCandidate(angle[1]);
      addCandidate(angle[2]);
      return;
    }
    const lower = cleaned.toLowerCase();
    if (lower.length >= 2 && !GENERIC_PRINCIPAL_LABELS.has(lower)) {
      tokens.add(lower);
      const atIdx = lower.indexOf("@");
      if (atIdx >= 2) tokens.add(lower.slice(0, atIdx));
    }
  };

  for (const label of normalizePrincipalIdentity(principal)) {
    addCandidate(label);
  }

  const ownerRows = driver
    .prepare(
      "SELECT actor_name, actor_id FROM originals WHERE domain=? AND origin_class=? AND (actor_name<>'' OR actor_id<>'') ORDER BY observed_at DESC LIMIT 24"
    )
    .all<{ actor_name?: string; actor_id?: string }>(namespace, PRINCIPAL_ORIGIN_CLASS);
  for (const row of ownerRows) {
    addCandidate(row.actor_name);
    addCandidate(row.actor_id);
  }
  return [...tokens];
}

/**
 * Deterministic consistency gate for structured work attribution.
 */
export function verifyWorkAttribution(input: {
  driver: SyncSqliteDriver;
  namespace: Namespace;
  attribution?: ProactiveAttribution | null;
  itemKind: WorkItemKind;
  isExistingWork: boolean;
  isForegroundPrincipalTurn: boolean;
  principal?: Principal | string;
  citedOriginals: readonly (OriginalRow & { category?: string })[];
  citedFacts: readonly FactRow[];
}): { allow: boolean; reason?: string } {
  if (
    input.attribution == null ||
    input.isExistingWork ||
    input.isForegroundPrincipalTurn ||
    input.itemKind !== "owner_todo"
  ) {
    return { allow: true };
  }

  if (input.attribution === "info_only") {
    return { allow: false, reason: "info_only_downgraded" };
  }

  if (input.attribution === "owner_commitment") {
    const hasPrincipalOrig = input.citedOriginals.some((o) => o.origin_class === PRINCIPAL_ORIGIN_CLASS);
    const hasPrincipalFact = input.citedFacts.some((f) => f.basis_kind === PRINCIPAL_BASIS_KIND);
    if (!hasPrincipalOrig && !hasPrincipalFact) {
      return { allow: false, reason: "owner_commitment_missing_principal_evidence" };
    }
    return { allow: true };
  }

  if (input.attribution === "direct_request") {
    const nonSystem = input.citedOriginals.filter((o) => o.category !== "agent_decision");
    if (nonSystem.length > 0 && nonSystem.every((o) => o.origin_class === "group_or_cc")) {
      const principalTokens = collectPrincipalIdentityTokens(input.driver, input.namespace, input.principal);
      const mentioned =
        principalTokens.length > 0 &&
        nonSystem.some((o) => {
          const hay = `${o.title}\n${o.raw_text}\n${o.recipient_scope}`.toLowerCase();
          return principalTokens.some((tok) => hay.includes(tok));
        });
      if (!mentioned) {
        return { allow: false, reason: "direct_request_unmentioned_in_group" };
      }
    }
    return { allow: true };
  }

  return { allow: true };
}

/**
 * Phase- and number-safe twin active work deduplication.
 * Prevents duplicate nudges across channels while strictly refusing to merge
 * distinct phase/edition/number markers (e.g. "Phase 1" vs "Phase 2" or "v1" vs "v2").
 */
export function findTwinActiveWork(
  driver: SyncSqliteDriver,
  namespace: Namespace,
  candidate: {
    itemKind: WorkItemKind;
    title: string;
    topicKey?: string | null;
    counterpartyId?: string | null;
    threadKey?: string | null;
  },
  excludeWorkIds?: ReadonlySet<string>
): WorkItemRow | undefined {
  const ns = normalizeNamespace(namespace);
  const candTitle = candidate.title.trim().toLowerCase();
  const candTopic = (candidate.topicKey ?? "").trim().toLowerCase();
  const candCounterparty = (candidate.counterpartyId ?? "").trim().toLowerCase();
  const candThread = (candidate.threadKey ?? "").trim();
  if (candTitle.length < 3) return undefined;

  const candQualifiers = extractQualifierTokens(`${candidate.title} ${candidate.topicKey ?? ""}`);
  const candWords = extractSemanticWords(candidate.title);

  const openRows = driver
    .prepare(
      `SELECT * FROM work_items
       WHERE domain=? AND origin!='manual' AND item_kind=?
         AND progress_state NOT IN ('done','cancelled')
       ORDER BY updated_at DESC LIMIT 64`
    )
    .all<WorkItemRow>(ns, candidate.itemKind);

  for (const row of openRows) {
    if (excludeWorkIds?.has(row.work_id)) continue;
    if (!isVisible(driver, row.citations_json, { domain: ns, external: false })) continue;
    const rowQualifiers = extractQualifierTokens(`${row.title} ${row.topic_key}`);
    if (!sameTokenSet(candQualifiers, rowQualifiers)) continue;

    const rowTitle = row.title.trim().toLowerCase();
    const rowTopic = row.topic_key.trim().toLowerCase();
    const rowCounterparty = row.counterparty_id.trim().toLowerCase();
    const rowThread = row.thread_key.trim();

    if (candTopic && rowTopic && candTopic !== rowTopic) continue;
    if (candCounterparty && rowCounterparty && candCounterparty !== rowCounterparty) continue;

    const sameTopic = Boolean(candTopic && rowTopic && candTopic === rowTopic);
    const sameThread = Boolean(candThread && rowThread && candThread === rowThread);
    const sameCounterparty = Boolean(
      candCounterparty && rowCounterparty && candCounterparty === rowCounterparty
    );
    const noMetaOnEither = !candTopic && !rowTopic && !candCounterparty && !rowCounterparty;

    if (
      candTitle === rowTitle &&
      (sameTopic || sameThread || sameCounterparty || (noMetaOnEither && candTitle.length >= 4))
    ) {
      return row;
    }
    if (sameTopic || sameThread) {
      const rowWords = extractSemanticWords(row.title);
      const sim = jaccardSimilarity(candWords, rowWords);
      if (
        sim >= 0.6 ||
        (candTitle.length >= 4 &&
          rowTitle.length >= 4 &&
          (candTitle.includes(rowTitle) || rowTitle.includes(candTitle)))
      ) {
        return row;
      }
    }
  }
  return undefined;
}

/**
 * Defer non-urgent notifications during active local calendar busy meetings
 * (non-cancelled, non-allDay, non-free, non-tentative, remaining <= 90m) to `end + 5m`.
 */
export function activeBusyMeetingDeferUntil(driver: SyncSqliteDriver, now: number): number | undefined {
  const rows = driver
    .prepare(
      `SELECT o.metadata_json FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.active=1 AND o.domain=s.domain
         AND s.category='calendar' AND s.collection_state='active'`
    )
    .all<{ metadata_json: string }>();

  let deferUntil = 0;
  for (const row of rows) {
    let cal:
      | {
          start?: string;
          end?: string;
          cancelled?: boolean;
          allDay?: boolean;
          free?: boolean;
          tentative?: boolean;
        }
      | undefined;
    try {
      cal = JSON.parse(row.metadata_json || "{}")?.calendar;
    } catch {
      cal = undefined;
    }
    if (!cal || cal.cancelled || cal.allDay || cal.free || cal.tentative || !cal.start || !cal.end) {
      continue;
    }
    const startMs = Date.parse(cal.start);
    const endMs = Date.parse(cal.end);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    if (startMs <= now && endMs > now && endMs - now <= 90 * MINUTE_MS) {
      deferUntil = Math.max(deferUntil, endMs + 5 * MINUTE_MS);
    }
  }
  return deferUntil > now ? deferUntil : undefined;
}

function hasLinkedMeetingStartingSoon(
  driver: SyncSqliteDriver,
  namespace: Namespace,
  now: number,
  title: string,
  topicKey: string,
  citedOriginals: readonly (OriginalRow & { category?: string })[]
): boolean {
  for (const o of citedOriginals) {
    if (o.category === "calendar") return true;
  }
  const calRows = driver
    .prepare(
      `SELECT o.title, o.metadata_json FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.domain=? AND o.domain=s.domain AND o.active=1
         AND s.category='calendar' AND s.collection_state='active'`
    )
    .all<{ title: string; metadata_json: string }>(namespace);
  if (!calRows.length) return false;

  const targetWords = extractSemanticWords(`${title} ${topicKey}`);
  for (const row of calRows) {
    let cal:
      | { start?: string; end?: string; cancelled?: boolean; allDay?: boolean; free?: boolean }
      | undefined;
    try {
      cal = JSON.parse(row.metadata_json || "{}")?.calendar;
    } catch {
      cal = undefined;
    }
    if (!cal || cal.cancelled || cal.allDay || cal.free || !cal.start) continue;
    const startMs = Date.parse(cal.start);
    if (!Number.isFinite(startMs)) continue;
    if (startMs < now - 15 * MINUTE_MS || startMs > now + 60 * MINUTE_MS) continue;
    const calWords = extractSemanticWords(row.title);
    if (!targetWords.size || jaccardSimilarity(targetWords, calWords) > 0) return true;
    const lowCal = row.title.trim().toLowerCase();
    const lowTopic = topicKey.trim().toLowerCase();
    if (lowTopic.length >= 2 && lowCal.includes(lowTopic)) return true;
  }
  return false;
}

/**
 * Compute the 20-30 minute adaptive settling window for newly inferred non-urgent
 * `owner_todo` items backed purely by `group_or_cc` human traffic.
 */
export function computeAdaptiveSettlingWindow(input: {
  driver: SyncSqliteDriver;
  namespace: Namespace;
  now: number;
  itemKind: WorkItemKind;
  isUrgent: boolean;
  dueAt: number | null;
  title: string;
  topicKey: string;
  citedOriginals: readonly (OriginalRow & { category?: string })[];
  activeThreadMinutes?: number;
  singlePostMinutes?: number;
}): SettlingWindow | undefined {
  if (input.itemKind !== "owner_todo" || input.isUrgent || input.citedOriginals.length === 0) {
    return undefined;
  }
  if (input.dueAt != null && input.dueAt - input.now <= 3 * HOUR_MS) {
    return undefined;
  }
  const allGroupHuman = input.citedOriginals.every(
    (o) =>
      o.origin_class === "group_or_cc" &&
      o.channel_kind === "human" &&
      !NON_GROUP_MESSAGE_CATEGORIES.has(o.category ?? "")
  );
  if (!allGroupHuman) return undefined;

  if (
    hasLinkedMeetingStartingSoon(
      input.driver,
      input.namespace,
      input.now,
      input.title,
      input.topicKey,
      input.citedOriginals
    )
  ) {
    return undefined;
  }

  const primary = input.citedOriginals[0]!;
  const source = primary.source_id;
  const thread = primary.thread_key || undefined;
  const lookback = input.now - 30 * MINUTE_MS;

  const recentRows = thread
    ? input.driver
        .prepare(
          `SELECT actor_id, actor_name FROM originals
           WHERE domain=? AND source_id=? AND thread_key=? AND active=1
             AND channel_kind='human' AND occurred_at>=? AND occurred_at<=?
           LIMIT 32`
        )
        .all<{ actor_id: string; actor_name: string }>(input.namespace, source, thread, lookback, input.now)
    : input.driver
        .prepare(
          `SELECT actor_id, actor_name FROM originals
           WHERE domain=? AND source_id=? AND active=1
             AND channel_kind='human' AND occurred_at>=? AND occurred_at<=?
           LIMIT 32`
        )
        .all<{ actor_id: string; actor_name: string }>(input.namespace, source, lookback, input.now);

  const speakers = new Set<string>();
  let postCount = recentRows.length;
  for (const r of recentRows) {
    const who = (r.actor_id || r.actor_name || "").trim().toLowerCase();
    if (who) speakers.add(who);
  }
  for (const o of input.citedOriginals) {
    if (o.source_id !== source || (thread && o.thread_key !== thread)) continue;
    if (o.occurred_at < lookback || o.occurred_at > input.now) continue;
    const who = (o.actor_id || o.actor_name || "").trim().toLowerCase();
    if (who) speakers.add(who);
    postCount = Math.max(postCount, speakers.size);
  }

  const activeMin = Math.max(1, input.activeThreadMinutes ?? 20);
  const singleMin = Math.max(activeMin, input.singlePostMinutes ?? 30);
  const baseMs = speakers.size >= 2 && postCount >= 2 ? activeMin * MINUTE_MS : singleMin * MINUTE_MS;
  const clampedMs =
    input.dueAt != null && input.dueAt - input.now <= 6 * HOUR_MS
      ? Math.min(baseMs, Math.floor((input.dueAt - input.now) / 4))
      : baseMs;
  const finalMs = Math.max(MINUTE_MS, clampedMs);
  return {
    source,
    ...(thread ? { thread } : {}),
    until: input.now + finalMs,
  };
}
