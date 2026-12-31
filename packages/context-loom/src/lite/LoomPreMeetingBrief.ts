import type { DatabaseSync } from "node:sqlite";
import type {
  LiteCitation,
  LiteDomain,
  LiteFactView,
  LitePreMeetingBriefView,
  LiteUpcomingMeetingSummary,
  LiteWorkView,
} from "@veloom/shared/LoomLite.js";
import { normalizeEntityKey, resolveEntityAliases } from "./LoomEntityAliases.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { isNotificationPreference, isPreferenceStopped } from "./LoomPreference.js";
import { dueLabel, type Fact, type Original, permitted, refsOf, steps, type Work } from "./LoomWork.js";
import { evaluateWorkWaiting } from "./LoomWorkWaiting.js";

const UPCOMING_LOOKAHEAD_MS = 60 * 60_000;
const STARTED_GRACE_MS = 15 * 60_000;

interface CalendarMetaPayload {
  calendar?: {
    start?: string;
    end?: string;
    cancelled?: boolean;
    allDay?: boolean;
    free?: boolean;
    organizer?: string;
    location?: string;
    attendees?: string[];
  };
}

function parseCalendarMeta(rawMeta: string): CalendarMetaPayload["calendar"] | null {
  if (!rawMeta || rawMeta === "{}") return null;
  try {
    const parsed = JSON.parse(rawMeta) as CalendarMetaPayload;
    return parsed?.calendar ?? null;
  } catch {
    return null;
  }
}

function extractLineAfterPrefix(lines: readonly string[], prefixes: readonly string[]): string | undefined {
  for (const line of lines) {
    const trimmed = line.trim();
    for (const prefix of prefixes) {
      if (trimmed.startsWith(prefix)) {
        const val = trimmed.slice(prefix.length).trim();
        if (val) return val;
      }
    }
  }
  return undefined;
}

function splitAttendeeNames(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[、,;]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 32);
}

function parseMeetingRow(row: Original): LiteUpcomingMeetingSummary | null {
  const cal = parseCalendarMeta(row.metadata_json);
  if (!cal?.start || !cal.end || cal.cancelled) return null;
  const startAt = Date.parse(cal.start);
  const endAt = Date.parse(cal.end);
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt)) return null;
  const lines = row.raw_text.split(/\r?\n/);
  const organizer = cal.organizer || extractLineAfterPrefix(lines, ["组织者 ", "Organizer "]);
  const location = cal.location || extractLineAfterPrefix(lines, ["地点 ", "Location "]);
  const attendees =
    Array.isArray(cal.attendees) && cal.attendees.length > 0
      ? cal.attendees.map((a) => String(a).trim()).filter(Boolean)
      : splitAttendeeNames(extractLineAfterPrefix(lines, ["受邀者 ", "Attendees "]));
  return {
    originalId: row.original_id,
    domain: row.domain,
    title: row.title || "未命名日程",
    startAt,
    endAt,
    ...(cal.allDay ? { allDay: true } : {}),
    ...(location ? { location } : {}),
    ...(organizer ? { organizer } : {}),
    attendees,
  };
}

export interface ListUpcomingMeetingsOptions {
  leadMs?: number;
  graceMs?: number;
  external?: boolean;
}

export function listUpcomingMeetings(
  db: DatabaseSync,
  domain: LiteDomain = "work",
  now = Date.now(),
  options?: ListUpcomingMeetingsOptions
): LiteUpcomingMeetingSummary[] {
  const leadMs = options?.leadMs ?? UPCOMING_LOOKAHEAD_MS;
  const graceMs = options?.graceMs ?? STARTED_GRACE_MS;
  const external = options?.external ?? false;
  const strictGraceWindow = options?.graceMs !== undefined;
  // Originals store DTSTAMP / last-modified / sync time in `occurred_at`, not `calendar.start`.
  // Filter and sort directly on `$.calendar.start` / `$.calendar.end` so meetings created >24h ago
  // are never dropped and >160 future recurring instances cannot starve imminent meetings.
  const rows = db
    .prepare(
      `SELECT o.*
       FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.domain=? AND o.domain=s.domain AND o.active=1
         AND s.category='calendar' AND s.collection_state='active'
         AND (?=0 OR s.access_tier='full')
         AND o.title<>'忙碌'
         AND coalesce(CASE WHEN json_valid(o.metadata_json) THEN json_extract(o.metadata_json,'$.calendar.cancelled') END, 0)=0
         AND coalesce(CASE WHEN json_valid(o.metadata_json) THEN json_extract(o.metadata_json,'$.calendar.allDay') END, 0)=0
         AND coalesce(CASE WHEN json_valid(o.metadata_json) THEN unixepoch(json_extract(o.metadata_json,'$.calendar.start'),'subsec') * 1000 END, o.occurred_at)<=?
         AND (
           coalesce(CASE WHEN json_valid(o.metadata_json) THEN unixepoch(json_extract(o.metadata_json,'$.calendar.start'),'subsec') * 1000 END, o.occurred_at)>=?
           OR coalesce(CASE WHEN json_valid(o.metadata_json) THEN unixepoch(json_extract(o.metadata_json,'$.calendar.end'),'subsec') * 1000 END, o.occurred_at)>?
         )
       ORDER BY coalesce(CASE WHEN json_valid(o.metadata_json) THEN unixepoch(json_extract(o.metadata_json,'$.calendar.start'),'subsec') * 1000 END, o.occurred_at) ASC
       LIMIT 160`
    )
    .all(domain, external ? 1 : 0, now + leadMs, now - graceMs, now) as unknown as Original[];

  const upcoming: LiteUpcomingMeetingSummary[] = [];
  for (const row of rows) {
    if (row.title === "忙碌") continue;
    const summary = parseMeetingRow(row);
    if (!summary || summary.allDay) continue;
    const startsSoon = summary.startAt >= now - graceMs && summary.startAt <= now + leadMs;
    const inProgress = strictGraceWindow
      ? summary.startAt >= now - graceMs && summary.startAt <= now && summary.endAt > now
      : summary.startAt <= now && summary.endAt > now;
    if (!startsSoon && !inProgress) continue;
    upcoming.push(summary);
  }
  return upcoming.sort((a, b) => a.startAt - b.startAt).slice(0, 6);
}

function workToView(db: DatabaseSync, w: Work, external = false): LiteWorkView {
  const wait = evaluateWorkWaiting(db, w, { external });
  return {
    id: w.work_id,
    domain: w.domain,
    kind: w.item_kind,
    revision: w.revision,
    title: w.title,
    progress: w.progress_state,
    note: w.progress_note,
    muted: !!w.muted,
    dueAt: w.due_at ?? undefined,
    dueLabel: dueLabel(w),
    updatedAt: w.updated_at,
    paths: steps(w).paths ?? [],
    sensitive: steps(w).sensitive,
    ...(wait.state !== "none"
      ? {
          waitingOnWorkId: wait.upstreamWorkId,
          waitingLabel: wait.label,
          waitingCondition: wait.condition,
        }
      : {}),
    citations: refsOf(w),
  };
}

function factToBriefView(row: Fact): LiteFactView {
  return {
    id: row.fact_id,
    text: row.narrative,
    validFrom: row.valid_from,
    invalidAt: row.invalid_at ?? undefined,
    createdAt: row.created_at,
    ownerCorrection: row.basis_kind === "owner" || !!row.correction_note,
    basisKind: row.basis_kind,
    factKind: row.fact_kind,
    scopeTarget: row.scope_target || undefined,
    citations: refsOf(row),
  };
}

function textMatchesAnyToken(text: string | null | undefined, tokens: readonly string[]): boolean {
  if (!text || tokens.length === 0) return false;
  const low = text.toLowerCase();
  return tokens.some((tok) => tok.length >= 2 && low.includes(tok));
}

export function findMatchingUpcomingMeeting(
  db: DatabaseSync,
  params: { domain?: LiteDomain; query: string; external?: boolean; now?: number }
): LiteUpcomingMeetingSummary | undefined {
  const norm = normalizeEntityKey(params.query);
  if (norm.length < 2) return undefined;
  const domain: LiteDomain = params.domain ?? "work";
  const now = params.now ?? Date.now();
  const candidates = listUpcomingMeetings(db, domain, now, {
    leadMs: 7 * 24 * 60 * 60_000,
    graceMs: 24 * 60 * 60_000,
    external: params.external ?? false,
  });
  for (const item of candidates) {
    if (
      normalizeEntityKey(item.title).includes(norm) ||
      (item.organizer && normalizeEntityKey(item.organizer).includes(norm)) ||
      item.attendees.some((a) => normalizeEntityKey(a).includes(norm))
    ) {
      return item;
    }
  }
  return undefined;
}

export function buildPreMeetingBrief(
  store: Pick<LoomLiteDb, "db">,
  params: {
    domain?: LiteDomain;
    meetingOriginalId?: string;
    personQuery?: string;
    external?: boolean;
    now?: number;
  }
): LitePreMeetingBriefView {
  const db = store.db;
  const domain: LiteDomain = params.domain ?? "work";
  const external = params.external ?? false;
  const now = params.now ?? Date.now();

  let meeting: LiteUpcomingMeetingSummary | undefined;
  const seedPeople: string[] = [];

  if (params.meetingOriginalId) {
    const row = db
      .prepare(
        `SELECT o.*
         FROM originals o
         JOIN sources_cursor s USING(source_id)
         WHERE o.original_id=? AND o.domain=? AND o.domain=s.domain
           AND o.active=1 AND s.category='calendar'
           AND s.collection_state='active'
           AND o.title<>'忙碌'
           AND (?=0 OR s.access_tier='full')`
      )
      .get(params.meetingOriginalId, domain, external ? 1 : 0) as unknown as Original | undefined;
    if (row) {
      meeting = parseMeetingRow(row) ?? undefined;
      if (meeting?.organizer) seedPeople.push(meeting.organizer);
      if (meeting?.attendees.length) seedPeople.push(...meeting.attendees);
    }
  }
  const cleanQuery = (params.personQuery ?? "").trim();
  if (cleanQuery) {
    seedPeople.push(cleanQuery);
    if (!meeting) {
      const matchedMeeting = findMatchingUpcomingMeeting(db, { domain, query: cleanQuery, external, now });
      if (matchedMeeting) {
        meeting = matchedMeeting;
        if (meeting.organizer) seedPeople.push(meeting.organizer);
        if (meeting.attendees.length) seedPeople.push(...meeting.attendees);
      }
    }
  }

  const aliasIndex = resolveEntityAliases(db, {
    domain,
    external,
    activeSourcesOnly: true,
    now,
  });

  const expanded = aliasIndex.expandVerifiedTargets(seedPeople);
  const ambiguousSet = new Set<string>();
  for (const seed of seedPeople) {
    const norm = normalizeEntityKey(seed);
    if (!norm) continue;
    expanded.add(norm);
    if (aliasIndex.isAmbiguousAlias(norm)) ambiguousSet.add(seed);
  }

  const matchTokens = [...expanded].filter((t) => t.length >= 2);
  const titleHint = meeting?.title ? normalizeEntityKey(meeting.title) : "";

  const activeWorks = (
    db
      .prepare(
        `SELECT * FROM work_items
         WHERE domain=? AND muted=0 AND progress_state NOT IN ('done','cancelled')
         ORDER BY COALESCE(due_at, 9999999999999) ASC, updated_at DESC
         LIMIT 120`
      )
      .all(domain) as unknown as Work[]
  ).filter((w) => permitted(db, w, external));

  const openTodos: LiteWorkView[] = [];
  const awaitingOthers: LiteWorkView[] = [];
  for (const w of activeWorks) {
    const matched =
      (w.counterparty_id && expanded.has(normalizeEntityKey(w.counterparty_id))) ||
      (w.counterparty_name && expanded.has(normalizeEntityKey(w.counterparty_name))) ||
      textMatchesAnyToken(w.title, matchTokens) ||
      textMatchesAnyToken(w.progress_note, matchTokens) ||
      (titleHint.length >= 3 && normalizeEntityKey(w.title).includes(titleHint));
    if (!matched) continue;
    if (w.item_kind === "awaiting_other") {
      if (awaitingOthers.length < 10) awaitingOthers.push(workToView(db, w, external));
    } else if (w.item_kind === "owner_todo") {
      if (openTodos.length < 10) openTodos.push(workToView(db, w, external));
    }
  }

  const facts = (
    db
      .prepare(
        `SELECT * FROM narrative_facts
         WHERE domain=? AND recorded_until IS NULL AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)
         ORDER BY CASE WHEN basis_kind='owner' THEN 0 ELSE 1 END, valid_from DESC, created_at DESC
         LIMIT 200`
      )
      .all(domain, now, now) as unknown as Fact[]
  ).filter((f) => permitted(db, f, external) && !f.supersession_key?.startsWith("alias_unbind:"));

  const ownCommitments: LiteFactView[] = [];
  const applicableConstraints: LiteFactView[] = [];

  for (const f of facts) {
    if (f.fact_kind === "preference" && (isPreferenceStopped(f) || isNotificationPreference(f))) continue;
    const scopeNorm = normalizeEntityKey(f.scope_target);
    const isGlobalConstraint =
      (f.fact_kind === "constraint" || f.fact_kind === "preference") &&
      (scopeNorm === "*" || scopeNorm === "");
    const entityMatched =
      (scopeNorm !== "" && scopeNorm !== "*" && expanded.has(scopeNorm)) ||
      textMatchesAnyToken(f.narrative, matchTokens) ||
      textMatchesAnyToken(f.tags_text, matchTokens);

    if (f.fact_kind === "constraint" || f.fact_kind === "preference") {
      if ((entityMatched || isGlobalConstraint) && applicableConstraints.length < 12) {
        applicableConstraints.push(factToBriefView(f));
      }
      continue;
    }
    if (entityMatched && (f.fact_kind === "decision" || f.basis_kind === "owner")) {
      if (ownCommitments.length < 10) ownCommitments.push(factToBriefView(f));
    }
  }

  const recentOrigRows = db
    .prepare(
      `SELECT o.*, s.category AS src_cat, s.project_scope_id AS src_proj
       FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.domain=? AND o.domain=s.domain AND o.active=1 AND s.collection_state='active'
         AND s.category<>'calendar' AND (?=0 OR s.access_tier='full')
       ORDER BY o.occurred_at DESC
       LIMIT 160`
    )
    .all(domain, external ? 1 : 0) as unknown as Array<
    Original & { src_cat?: string; src_proj?: string | null }
  >;

  const recentOriginals: LiteCitation[] = [];
  for (const o of recentOrigRows) {
    const matched =
      expanded.has(normalizeEntityKey(o.actor_id)) ||
      expanded.has(normalizeEntityKey(o.actor_name)) ||
      textMatchesAnyToken(o.recipient_scope, matchTokens) ||
      textMatchesAnyToken(o.title, matchTokens) ||
      textMatchesAnyToken(o.raw_text.slice(0, 1200), matchTokens);
    if (!matched) continue;
    recentOriginals.push({
      originalId: o.original_id,
      title: o.title,
      locator: o.locator,
      text: o.raw_text.slice(0, 360),
      at: o.occurred_at,
      ...(o.src_proj ? { projectId: o.src_proj } : {}),
      ...(o.src_cat ? { sourceCategory: o.src_cat } : {}),
    });
    if (recentOriginals.length >= 8) break;
  }

  const notes: string[] = [];
  const localOnlyCount = Number(
    (
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM sources_cursor WHERE domain=? AND collection_state='active' AND access_tier='local_only'"
        )
        .get(domain) as { cnt?: number } | undefined
    )?.cnt ?? 0
  );
  if (ambiguousSet.size > 0) {
    notes.push(`存在重名或未验证别名（${[...ambiguousSet].join("、")}），未自动跨人合并。`);
  }
  if (localOnlyCount > 0) {
    notes.push(`含 ${localOnlyCount} 个仅本机来源，按需实时投影（无持久缓存）。`);
  }

  return {
    domain,
    generatedAt: now,
    query: cleanQuery || meeting?.title || "",
    ...(meeting ? { meeting } : {}),
    matchedEntities: [...expanded].slice(0, 24),
    ambiguousAliases: [...ambiguousSet],
    openTodos,
    awaitingOthers,
    ownCommitments,
    recentOriginals,
    applicableConstraints,
    ...(notes.length > 0 ? { coverageNote: notes.join(" ") } : {}),
  };
}
