import type { DatabaseSync } from "node:sqlite";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import {
  dayStart,
  original,
  permitted,
  refsOf,
  steps,
  type Card,
  type Fact,
  type Original,
  type Steps,
  type Work,
} from "./LoomWork.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export type WorkAttribution =
  "direct_request" | "owner_commitment" | "role_or_project_mandate" | "deadline_or_impact_risk" | "info_only";

export interface SettlingWindow {
  source: string;
  thread?: string;
  until: number;
}

export type SettlingSteps = Steps & { settling?: SettlingWindow };

export function getSettling(target: Work | Steps): SettlingWindow | undefined {
  const s = ("next_steps_json" in target ? steps(target) : target) as SettlingSteps;
  const settling = s.settling;
  if (
    !settling ||
    typeof settling.source !== "string" ||
    !settling.source ||
    typeof settling.until !== "number" ||
    !Number.isFinite(settling.until)
  ) {
    return undefined;
  }
  return settling;
}

export function isWorkSettling(w: Work, now: number): boolean {
  if (w.origin === "manual" || w.progress_state === "done" || w.progress_state === "cancelled") {
    return false;
  }
  const settling = getSettling(w);
  return Boolean(settling && settling.until > now);
}

const GENERIC_OWNER_LABELS = new Set([
  "本人对话",
  "本人决定",
  "本人更新工作",
  "本人添加",
  "用户",
  "owner",
  "self",
]);

function collectOwnerIdentityTokens(db: DatabaseSync, domain: LiteDomain, ownerName?: string): string[] {
  const tokens = new Set<string>();
  const addCandidate = (raw?: string | null) => {
    const cleaned = (raw ?? "").trim();
    if (!cleaned || GENERIC_OWNER_LABELS.has(cleaned.toLowerCase())) return;
    const angle = /^([^<]+)<([^>]+)>$/.exec(cleaned);
    if (angle) {
      addCandidate(angle[1]);
      addCandidate(angle[2]);
      return;
    }
    const lower = cleaned.toLowerCase();
    if (lower.length >= 2 && !GENERIC_OWNER_LABELS.has(lower)) {
      tokens.add(lower);
      const atIdx = lower.indexOf("@");
      if (atIdx >= 2) tokens.add(lower.slice(0, atIdx));
    }
  };

  addCandidate(ownerName);
  const ownerRows = db
    .prepare(
      "SELECT actor_name, actor_id FROM originals WHERE domain=? AND origin_class='owner' AND (actor_name<>'' OR actor_id<>'') ORDER BY observed_at DESC LIMIT 24"
    )
    .all(domain) as Array<{ actor_name?: string; actor_id?: string }>;
  for (const row of ownerRows) {
    addCandidate(row.actor_name);
    addCandidate(row.actor_id);
  }
  return [...tokens];
}

/**
 * Deterministic consistency gate for optional structured `workOps.attribution`.
 * Preserves 100% backward compatibility when `attribution` is omitted/null.
 */
export function verifyWorkAttribution(input: {
  db: DatabaseSync;
  domain: LiteDomain;
  attribution?: WorkAttribution | null;
  itemKind: Work["item_kind"];
  isExistingWork: boolean;
  isForegroundUserTurn: boolean;
  ownerName?: string;
  citedOriginals: readonly Original[];
  citedFacts: readonly Fact[];
}): { allow: boolean; reason?: string } {
  if (
    input.attribution == null ||
    input.isExistingWork ||
    input.isForegroundUserTurn ||
    input.itemKind !== "owner_todo"
  ) {
    return { allow: true };
  }

  if (input.attribution === "info_only") {
    return { allow: false, reason: "info_only_downgraded" };
  }

  if (input.attribution === "owner_commitment") {
    const hasOwnerOriginal = input.citedOriginals.some((o) => o.origin_class === "owner");
    const hasOwnerFact = input.citedFacts.some((f) => f.basis_kind === "owner");
    if (!hasOwnerOriginal && !hasOwnerFact) {
      return { allow: false, reason: "owner_commitment_missing_owner_evidence" };
    }
    return { allow: true };
  }

  if (input.attribution === "direct_request") {
    const nonSystem = input.citedOriginals.filter((o) => o.category !== "agent_decision");
    if (nonSystem.length > 0 && nonSystem.every((o) => o.origin_class === "group_or_cc")) {
      const ownerTokens = collectOwnerIdentityTokens(input.db, input.domain, input.ownerName);
      const mentioned =
        ownerTokens.length > 0 &&
        nonSystem.some((o) => {
          const hay = `${o.title}\n${o.raw_text}\n${o.recipient_scope}`.toLowerCase();
          return ownerTokens.some((tok) => hay.includes(tok));
        });
      if (!mentioned) {
        return { allow: false, reason: "direct_request_unmentioned_in_group" };
      }
    }
    return { allow: true };
  }

  // "role_or_project_mandate" and "deadline_or_impact_risk" are permitted.
  return { allow: true };
}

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

const wordSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });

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
  for (const seg of wordSegmenter.segment(text.toLowerCase())) {
    if (!seg.isWordLike) continue;
    const token = seg.segment.trim();
    if (token.length >= 2) words.add(token);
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

/**
 * Phase- and number-safe twin active work deduplication.
 * Prevents duplicate cards when cross-channel nudges omit `existingWorkId`,
 * while strictly refusing to merge items with differing phase/edition/number markers (e.g. "一期" vs "二期").
 */
export function findTwinActiveWork(
  db: DatabaseSync,
  domain: LiteDomain,
  candidate: {
    itemKind: Work["item_kind"];
    title: string;
    topicKey?: string | null;
    counterpartyId?: string | null;
    threadKey?: string | null;
  },
  excludeWorkIds?: ReadonlySet<string>
): Work | undefined {
  const candTitle = candidate.title.trim().toLowerCase();
  const candTopic = (candidate.topicKey ?? "").trim().toLowerCase();
  const candCounterparty = (candidate.counterpartyId ?? "").trim().toLowerCase();
  const candThread = (candidate.threadKey ?? "").trim();
  if (candTitle.length < 3) return undefined;

  const candQualifiers = extractQualifierTokens(`${candidate.title} ${candidate.topicKey ?? ""}`);
  const candWords = extractSemanticWords(candidate.title);

  const openRows = db
    .prepare(
      `SELECT * FROM work_items
       WHERE domain=? AND origin!='manual' AND item_kind=?
         AND progress_state NOT IN ('done','cancelled')
       ORDER BY updated_at DESC LIMIT 64`
    )
    .all(domain, candidate.itemKind) as unknown as Work[];

  for (const row of openRows) {
    if (excludeWorkIds?.has(row.work_id)) continue;
    if (!permitted(db, row)) continue;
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

const NON_GROUP_MESSAGE_CATEGORIES = new Set(["workspace", "calendar", "temporary", "agent_decision"]);

function hasLinkedMeetingStartingSoon(
  db: DatabaseSync,
  domain: LiteDomain,
  now: number,
  title: string,
  topicKey: string,
  citedOriginals: readonly Original[]
): boolean {
  for (const o of citedOriginals) {
    if (o.category === "calendar") return true;
  }
  const calRows = db
    .prepare(
      `SELECT o.title, o.metadata_json FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.domain=? AND o.domain=s.domain AND o.active=1
         AND s.category='calendar' AND s.collection_state='active'`
    )
    .all(domain) as Array<{ title: string; metadata_json: string }>;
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
    // Starting within 60m (or just started within the last 15m)
    if (startMs < now - 15 * MINUTE_MS || startMs > now + 60 * MINUTE_MS) continue;
    const calWords = extractSemanticWords(row.title);
    if (!targetWords.size || jaccardSimilarity(targetWords, calWords) > 0) {
      return true;
    }
    const lowCal = row.title.trim().toLowerCase();
    const lowTopic = topicKey.trim().toLowerCase();
    if (lowTopic.length >= 2 && lowCal.includes(lowTopic)) return true;
  }
  return false;
}

/**
 * Compute the 20–30 minute adaptive group settling window for newly inferred
 * non-urgent `owner_todo` items backed purely by `group_or_cc` human group messages.
 */
export function computeGroupSettlingWindow(input: {
  db: DatabaseSync;
  domain: LiteDomain;
  now: number;
  itemKind: Work["item_kind"];
  isUrgent: boolean;
  dueAt: number | null;
  title: string;
  topicKey: string;
  citedOriginals: readonly Original[];
  contextOriginals?: readonly Original[];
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
      !NON_GROUP_MESSAGE_CATEGORIES.has(o.category)
  );
  if (!allGroupHuman) return undefined;

  if (
    hasLinkedMeetingStartingSoon(
      input.db,
      input.domain,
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
  const windowLookback = input.now - 30 * MINUTE_MS;

  const recentRows = thread
    ? (input.db
        .prepare(
          `SELECT actor_id, actor_name FROM originals
           WHERE domain=? AND source_id=? AND thread_key=? AND active=1
             AND channel_kind='human' AND occurred_at>=? AND occurred_at<=?
           LIMIT 32`
        )
        .all(input.domain, source, thread, windowLookback, input.now) as Array<{
        actor_id: string;
        actor_name: string;
      }>)
    : (input.db
        .prepare(
          `SELECT actor_id, actor_name FROM originals
           WHERE domain=? AND source_id=? AND active=1
             AND channel_kind='human' AND occurred_at>=? AND occurred_at<=?
           LIMIT 32`
        )
        .all(input.domain, source, windowLookback, input.now) as Array<{
        actor_id: string;
        actor_name: string;
      }>);

  const speakers = new Set<string>();
  let postCount = recentRows.length;
  for (const r of recentRows) {
    const who = (r.actor_id || r.actor_name || "").trim().toLowerCase();
    if (who) speakers.add(who);
  }
  for (const o of [...input.citedOriginals, ...(input.contextOriginals ?? [])]) {
    if (o.source_id !== source || (thread && o.thread_key !== thread)) continue;
    if (o.occurred_at < windowLookback || o.occurred_at > input.now) continue;
    const who = (o.actor_id || o.actor_name || "").trim().toLowerCase();
    if (who) speakers.add(who);
    postCount = Math.max(postCount, speakers.size);
  }

  // 20 minutes when multiple people are actively conversing in the thread; 30 minutes for a single unassigned post.
  const baseMs = speakers.size >= 2 && postCount >= 2 ? 20 * MINUTE_MS : 30 * MINUTE_MS;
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

function parseHhMm(value?: string): { h: number; min: number } | undefined {
  if (!value) return undefined;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return undefined;
  return { h, min };
}

/**
 * Compute the next wall-clock timestamp matching `quietEnd` ("HH:MM") strictly after `now`.
 */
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

/**
 * Next-day non-urgent release timestamp: rolls over to tomorrow's `quietEnd` (if configured
 * and non-midnight) or tomorrow's local `09:00` — NEVER `00:00` midnight.
 */
export function nextMorningReleaseMs(now: number, quietEnd?: string): number {
  const next = new Date(dayStart(now));
  next.setDate(next.getDate() + 1);
  const parsed = parseHhMm(quietEnd);
  if (parsed && (parsed.h > 0 || parsed.min > 0)) {
    next.setHours(parsed.h, parsed.min, 0, 0);
  } else {
    next.setHours(9, 0, 0, 0);
  }
  return next.getTime();
}

const DEFAULT_DIGEST_ANCHORS: ReadonlyArray<readonly [number, number]> = [
  [9, 0],
  [14, 0],
  [17, 30],
];

/**
 * Snap `next_digest` to local `09:00 / 14:00 / 17:30` when `digestTime` is unset.
 * If the nearest anchor is `< 30m` away, roll to the next anchor (e.g. `08:00` -> `09:00`).
 */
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
  const fallback = new Date(dayStart(now));
  fallback.setDate(fallback.getDate() + 1);
  fallback.setHours(9, 0, 0, 0);
  return fallback.getTime();
}

export function isTodayPriorityWork(db: DatabaseSync, w: Work, now: number): boolean {
  const endOfToday = new Date(dayStart(now));
  endOfToday.setHours(23, 59, 59, 999);
  if (w.due_at != null && w.due_at <= endOfToday.getTime()) {
    return true;
  }
  const blockingDownstream = db
    .prepare(
      `SELECT 1 FROM work_items
       WHERE domain=? AND progress_state NOT IN ('done','cancelled')
         AND json_extract(next_steps_json,'$.waitingOnWorkId')=?
       LIMIT 1`
    )
    .get(w.domain, w.work_id);
  return Boolean(blockingDownstream);
}

/**
 * Defer non-urgent notifications during active local `calendar` busy meetings
 * (`!c.cancelled && !c.allDay && !c.free && !c.tentative`, remaining <= 90m) to `meeting.end + 5min`.
 */
export function activeBusyMeetingDeferUntil(db: DatabaseSync, now: number): number | undefined {
  const rows = db
    .prepare(
      `SELECT o.metadata_json FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.active=1 AND o.domain=s.domain
         AND s.category='calendar' AND s.collection_state='active'`
    )
    .all() as Array<{ metadata_json: string }>;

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

export interface WorkspaceFileMtimeQuery {
  projectScopeId: string | null;
  locator: string;
  sourceId: string;
}

function isCardSelfDiscoveredViaFileEdit(
  db: DatabaseSync,
  card: Card,
  getWorkspaceFileMtimeMs: (info: WorkspaceFileMtimeQuery) => number | undefined
): boolean {
  const w = card.work_id
    ? (db
        .prepare("SELECT *, evidence_orig_id FROM work_items WHERE work_id=?")
        .get(card.work_id) as unknown as (Work & { evidence_orig_id?: string | null }) | undefined)
    : undefined;
  const allRefs = [...refsOf(card), ...(w ? refsOf(w) : [])];
  const seenOrig = new Set<string>();
  const cited: Array<Original & { project_scope_id?: string | null }> = [];
  for (const ref of allRefs) {
    if (!ref.originalId || seenOrig.has(ref.originalId)) continue;
    seenOrig.add(ref.originalId);
    const row = db
      .prepare(
        `SELECT o.*, s.category, s.project_scope_id
         FROM originals o JOIN sources_cursor s USING(source_id)
         WHERE o.original_id=? AND o.domain=? AND s.domain=o.domain`
      )
      .get(ref.originalId, card.domain) as unknown as
      | (Original & { project_scope_id?: string | null })
      | undefined;
    if (row) cited.push(row);
  }

  // Never suppress conflict alerts triggered by the user saving a workspace file!
  if (w?.evidence_orig_id) {
    const triggerRow =
      cited.find((o) => o.original_id === w.evidence_orig_id) ??
      original(db, w.evidence_orig_id, card.domain, false);
    if (triggerRow?.category === "workspace") return false;
  }
  const newestObserved = [...cited].sort((a, b) => b.observed_at - a.observed_at)[0];
  if (!w && newestObserved?.category === "workspace") return false;

  const externalTriggers = cited.filter(
    (o) =>
      (o.category === "mail" || o.category === "cli" || o.category === "mcp") && o.origin_class !== "owner"
  );
  if (!externalTriggers.length) return false;
  const maxTriggerOccurredAt = Math.max(...externalTriggers.map((o) => o.occurred_at));

  const workspaceCandidates: WorkspaceFileMtimeQuery[] = cited
    .filter((o) => o.category === "workspace" && Boolean(o.active))
    .map((o) => ({
      projectScopeId: o.project_scope_id ?? null,
      locator: o.locator,
      sourceId: o.source_id,
    }));

  if (w?.target_file_path) {
    const targetRow = db
      .prepare(
        `SELECT o.locator, o.source_id, s.project_scope_id
         FROM originals o JOIN sources_cursor s USING(source_id)
         WHERE o.domain=? AND o.domain=s.domain AND s.category='workspace' AND o.locator=? AND o.active=1
         LIMIT 1`
      )
      .get(card.domain, w.target_file_path) as
      | { locator: string; source_id: string; project_scope_id: string | null }
      | undefined;
    if (targetRow) {
      workspaceCandidates.push({
        projectScopeId: targetRow.project_scope_id,
        locator: targetRow.locator,
        sourceId: targetRow.source_id,
      });
    } else {
      workspaceCandidates.push({
        projectScopeId: null,
        locator: w.target_file_path,
        sourceId: "",
      });
    }
  }
  if (!workspaceCandidates.length) return false;

  // If any cited workspace snapshot itself was already newer than the external trigger when ingested
  // and served as the trigger, do not suppress.
  for (const wsOrig of cited.filter((o) => o.category === "workspace")) {
    if (
      wsOrig.observed_at > Math.max(...externalTriggers.map((o) => o.observed_at)) &&
      wsOrig.occurred_at > maxTriggerOccurredAt
    ) {
      return false;
    }
  }

  for (const fileInfo of workspaceCandidates) {
    const mtimeMs = getWorkspaceFileMtimeMs(fileInfo);
    if (mtimeMs != null && Number.isFinite(mtimeMs) && mtimeMs > maxTriggerOccurredAt) {
      return true;
    }
  }
  return false;
}

/**
 * Determine whether an OS banner for newly published proactive turn(s) should be suppressed
 * due to an active busy calendar meeting (non-urgent) or post-trigger workspace file edit self-discovery.
 */
export function shouldSuppressProactiveBanner(
  db: DatabaseSync,
  options: {
    now: number;
    quietOverride?: boolean;
    urgent?: boolean;
    turnIds?: readonly string[];
    getWorkspaceFileMtimeMs?: (info: WorkspaceFileMtimeQuery) => number | undefined;
  }
): { suppress: boolean; reason?: "active_meeting" | "workspace_file_edited" } {
  if (options.quietOverride) return { suppress: false };

  const turns = options.turnIds?.length
    ? (db
        .prepare(
          `SELECT turn_id FROM agent_turns
           WHERE role='assistant_proactive' AND turn_id IN (SELECT value FROM json_each(?))`
        )
        .all(JSON.stringify(options.turnIds)) as Array<{ turn_id: string }>)
    : (db
        .prepare(
          `SELECT turn_id FROM agent_turns
           WHERE role='assistant_proactive' AND desktop_at IS NOT NULL AND desktop_at>=?
           ORDER BY desktop_at DESC, rowid DESC LIMIT 4`
        )
        .all(options.now - 30_000) as Array<{ turn_id: string }>);

  const nonAlarmTurns = turns.filter(
    (t) => !t.turn_id.startsWith("alarm:") && !t.turn_id.startsWith("digest:")
  );
  if (!options.urgent && activeBusyMeetingDeferUntil(db, options.now) !== undefined) {
    if (!turns.length || nonAlarmTurns.length === turns.length) {
      return { suppress: true, reason: "active_meeting" };
    }
  }

  if (!options.getWorkspaceFileMtimeMs || !nonAlarmTurns.length || nonAlarmTurns.length !== turns.length) {
    return { suppress: false };
  }

  const cards = db
    .prepare(
      `SELECT * FROM work_cards
       WHERE turn_id IN (SELECT value FROM json_each(?)) AND card_state='open'`
    )
    .all(JSON.stringify(nonAlarmTurns.map((t) => t.turn_id))) as unknown as Card[];

  if (!cards.length) return { suppress: false };
  const allSelfDiscovered = cards.every((card) =>
    isCardSelfDiscoveredViaFileEdit(db, card, options.getWorkspaceFileMtimeMs!)
  );
  return allSelfDiscovered ? { suppress: true, reason: "workspace_file_edited" } : { suppress: false };
}
