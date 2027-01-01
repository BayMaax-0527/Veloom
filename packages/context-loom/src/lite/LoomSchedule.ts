import type { DatabaseSync } from "node:sqlite";
import type { LiteCitation, LiteDomain } from "@veloom/shared/LoomLite.js";
import { key } from "../core/Contracts.js";
import { activeEvidence, nextVisibleFactReview, reviewable } from "./LoomFactReview.js";
import {
  activeBusyMeetingDeferUntil,
  isTodayPriorityWork,
  nextMorningReleaseMs,
  nextQuietEndMs,
} from "./LoomInterruptibility.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { surfaceOverdueFollowUpDrafts } from "./LoomOutboundFollowUp.js";
import { buildPreMeetingBrief } from "./LoomPreMeetingBrief.js";
import { hasBriefableSignal } from "./LoomPreMeetingSurface.js";
import { prepareWork, saveCard } from "./LoomPrepare.js";
import {
  type Card,
  currentCard,
  dayStart,
  getWork,
  insertTurn,
  type LiteIO,
  permitted,
  refreshUnread,
  refsOf,
  saveSteps,
  steps,
  type Work,
} from "./LoomWork.js";
import { consumeBlockedWorkSchedule, isWaitingBlocked } from "./LoomWorkWaiting.js";

const minute = 60000,
  day = 1440 * minute;
// User alarms have their own clock. Other notifications belong to the report
// clock when a digest is enabled, and cannot wake collection or inference.
const pending =
  " FROM work_items WHERE progress_state IN ('open','acknowledged','in_progress') AND next_check_at IS NOT NULL";
const checkAt = "json_extract(next_steps_json,'$.checkAt')";
const prepareAt = "json_extract(next_steps_json,'$.prepareAt')";
const workTime =
  "min(coalesce(" + checkAt + "," + prepareAt + "),coalesce(" + prepareAt + "," + checkAt + "))";
function alarmTime(w: Work, s = steps(w)) {
  if (s.invalidated || s.condition) return;
  if (s.notifyAt != null) {
    if (
      s.notifyAt === s.deferred ||
      s.notifyAt === s.alarmAt ||
      (w.origin === "manual" && w.due_at === s.notifyAt)
    )
      return s.notifyAt;
  } else if (w.origin === "manual" && !s.userSchedule && w.due_at != null && s.checkAt === w.due_at) {
    // Older databases recorded a manual alarm as a check.
    return w.due_at;
  }
}

function* alarms(db: DatabaseSync, cutoff = Infinity) {
  const rows = db
    .prepare(
      "SELECT *" +
        pending +
        ` AND muted=0 AND next_check_at<=?
    AND (origin='manual' OR json_extract(next_steps_json,'$.alarmAt') IS NOT NULL
      OR json_extract(next_steps_json,'$.deferred') IS NOT NULL)
    ORDER BY next_check_at`
    )
    .iterate(cutoff) as unknown as Iterable<Work>;
  for (const w of rows) {
    const at = alarmTime(w);
    if (at === undefined || at > cutoff || !activeEvidence(db, w)) continue;
    const card = currentCard(db, w.work_id);
    if (!card || activeEvidence(db, card)) yield { w, at };
  }
}

export function nextAlarm(db: DatabaseSync) {
  let when = Infinity;
  for (const { w, at } of alarms(db)) {
    when = Math.min(when, at);
    if (w.next_check_at != null && w.next_check_at >= when) break;
  }
  return when;
}

function* scheduled(db: DatabaseSync, digestTime?: string, cutoff = Infinity) {
  const time = digestTime ? workTime : "next_check_at";
  const rows = db
    .prepare("SELECT *," + time + " AS wake" + pending + " AND " + time + "<=? ORDER BY wake")
    .iterate(cutoff);
  for (const row of rows) {
    const w = row as unknown as Work;
    if (!permitted(db, w, false)) continue;
    const s = steps(w);
    const alarm = alarmTime(w, s);
    if (alarm != null) {
      const at = Math.min(s.prepareAt ?? Infinity, s.checkAt === alarm ? Infinity : (s.checkAt ?? Infinity));
      if (Number.isFinite(at) && at <= cutoff && reviewable(db, w)) yield { w, at };
    } else if (reviewable(db, w)) yield { w, at: Number(row.wake) };
    else if (
      !digestTime &&
      !s.invalidated &&
      s.notifyAt != null &&
      s.notifyAt <= cutoff &&
      s.notifyAt < (s.checkAt ?? Infinity)
    )
      yield { w, at: s.notifyAt };
  }
}
export function dueWork(db: DatabaseSync, now: number, digestTime?: string) {
  const result: Work[] = [];
  for (const { w } of scheduled(db, digestTime, now)) {
    result.push(w);
    if (result.length === 100) break;
  }
  return result;
}
export function nextWake(
  db: DatabaseSync,
  digestTime?: string,
  localAlarmClock = false,
  preMeetingExternal = false
) {
  let when = localAlarmClock ? Infinity : nextAlarm(db);
  for (const { w, at } of scheduled(db, digestTime)) {
    when = Math.min(when, at);
    if (w.next_check_at != null && w.next_check_at >= when) break;
  }
  if (!digestTime) {
    for (const row of db
      .prepare(
        "SELECT * FROM work_cards WHERE work_id IS NULL AND card_state='prepared' AND updated_at<? ORDER BY updated_at"
      )
      .iterate(when)) {
      if (!permitted(db, row as unknown as Card, false) || stoppedAlert(db, row as unknown as Card)) continue;
      when = Number(row.updated_at);
      break;
    }
  }
  // Surface overdue outbound follow-ups on their expectedBy clock even when next_check_at is populated.
  const awaitingRow = db
    .prepare(
      `SELECT MIN(CAST(json_extract(next_steps_json,'$.outboundFollowUp.expectedBy') AS INTEGER)) AS due
       FROM work_items
       WHERE progress_state IN ('open','acknowledged','in_progress')
         AND muted=0
         AND item_kind='awaiting_other'
         AND json_extract(next_steps_json,'$.outboundFollowUp.expectedBy') IS NOT NULL
         AND json_extract(next_steps_json,'$.outboundFollowUp.resolvedOriginalId') IS NULL
         AND json_extract(next_steps_json,'$.outboundFollowUp.overdueCardId') IS NULL`
    )
    .get() as { due?: number | null } | undefined;
  if (typeof awaitingRow?.due === "number" && Number.isFinite(awaitingRow.due)) {
    when = Math.min(when, awaitingRow.due);
  }
  const legacyAwaitingRow = db
    .prepare(
      "SELECT MIN(CAST(json_extract(next_steps_json,'$.checkAt') AS INTEGER)) AS due FROM work_items WHERE progress_state IN ('open','acknowledged','in_progress') AND muted=0 AND item_kind='awaiting_other' AND next_check_at IS NULL AND json_extract(next_steps_json,'$.checkAt') IS NOT NULL"
    )
    .get() as { due?: number | null } | undefined;
  if (typeof legacyAwaitingRow?.due === "number" && Number.isFinite(legacyAwaitingRow.due)) {
    when = Math.min(when, legacyAwaitingRow.due);
  }
  const now = Date.now();
  // Match listUpcomingMeetings eligibility filters & $.calendar.start timestamp so real calendars
  // wake 30m before meetings and non-briefable / cancelled / all-day / private meetings never spin at 30s.
  const startExpr =
    "coalesce(CASE WHEN json_valid(o.metadata_json) THEN unixepoch(json_extract(o.metadata_json,'$.calendar.start'),'subsec') * 1000 END, o.occurred_at)";
  const upcomingEvents = db
    .prepare(
      `SELECT o.original_id, o.domain, ${startExpr} AS start_at
       FROM originals o JOIN sources_cursor s USING(source_id)
       WHERE o.domain=s.domain AND o.active=1
         AND s.category='calendar' AND s.collection_state='active'
         AND (?=0 OR s.access_tier='full')
         AND o.title<>'忙碌'
         AND coalesce(CASE WHEN json_valid(o.metadata_json) THEN json_extract(o.metadata_json,'$.calendar.cancelled') END, 0)=0
         AND coalesce(CASE WHEN json_valid(o.metadata_json) THEN json_extract(o.metadata_json,'$.calendar.allDay') END, 0)=0
         AND ${startExpr} > ? AND ${startExpr} <= ?
       ORDER BY start_at ASC
       LIMIT 32`
    )
    .all(preMeetingExternal ? 1 : 0, now - 5 * minute, now + 24 * 60 * minute) as Array<{
    original_id: string;
    domain: LiteDomain;
    start_at: number;
  }>;
  for (const ev of upcomingEvents) {
    if (!Number.isFinite(ev.start_at)) continue;
    const dedupeKey = key("pre_meeting_brief", ev.domain, ev.original_id);
    const alreadyBriefed = db
      .prepare("SELECT 1 FROM work_cards WHERE dedupe_key=? AND domain=? AND turn_id IS NOT NULL LIMIT 1")
      .get(dedupeKey, ev.domain);
    if (alreadyBriefed) continue;
    if (
      !hasBriefableSignal(
        buildPreMeetingBrief(
          { db },
          { domain: ev.domain, meetingOriginalId: ev.original_id, external: preMeetingExternal, now }
        )
      )
    ) {
      continue;
    }
    when = Math.min(when, Math.max(now, ev.start_at - 30 * minute));
    break;
  }
  const review = nextVisibleFactReview(db);
  const buf = db
    .prepare(
      "SELECT min(max(coalesce(json_extract(o.metadata_json,'$.deferredUntil'),0),coalesce(json_extract(o.metadata_json,'$.queuedAt'),o.observed_at)+CASE WHEN fast_wake=1 THEN 90000 ELSE 300000 END)) t FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.domain=s.domain AND o.external_object<>'' AND s.collection_state='active' AND s.access_tier='full' AND (o.active=1 OR json_extract(o.metadata_json,'$.retiredAt') IS NOT NULL) AND o.ingest_status='pending'"
    )
    .get()?.t;
  return Math.min(Number(review ?? Infinity), when, Number(buf ?? Infinity));
}

// Limit the OS banner, never the underlying reports or the user's own alarms.
export function reserveBanner(
  store: LoomLiteDb,
  created: number,
  now: number,
  urgent = false,
  turnIds?: string[]
) {
  const { db } = store;
  const id = store.tx(() => {
    const turn = db
      .prepare(
        `SELECT turn_id FROM agent_turns WHERE role='assistant_proactive' AND created_at=?
          AND (? IS NULL OR turn_id IN (SELECT value FROM json_each(?)))
          ORDER BY (turn_id GLOB 'alarm:*') DESC, rowid DESC LIMIT 1`
      )
      .get(created, turnIds ? JSON.stringify(turnIds) : null, turnIds ? JSON.stringify(turnIds) : null);
    if (!turn) return;
    if (!String(turn.turn_id).startsWith("alarm:") && !String(turn.turn_id).startsWith("pre_meeting:")) {
      const usage = db
        .prepare(
          "SELECT count(*) n,max(desktop_at) last FROM agent_turns WHERE desktop_at>? AND turn_id NOT GLOB 'alarm:*' AND turn_id NOT GLOB 'pre_meeting:*'"
        )
        .get(now - day);
      if (
        Number(usage?.n) >= (urgent ? 4 : 2) ||
        (usage?.last != null && now - Number(usage.last) < (urgent ? 5 : 180) * minute)
      )
        return;
    }
    const claimed = db
      .prepare("UPDATE agent_turns SET desktop_at=? WHERE turn_id=? AND desktop_at IS NULL")
      .run(now, turn.turn_id);
    return claimed.changes ? turn.turn_id : undefined;
  });
  if (id)
    return () => {
      if (db.isOpen)
        db.prepare("UPDATE agent_turns SET desktop_at=NULL WHERE turn_id=? AND desktop_at=?").run(id, now);
    };
}

function slot(db: DatabaseSync, now: number, isTodayPriority = false, quietEnd?: string) {
  const start = dayStart(now);
  const sent = db
    .prepare(
      "SELECT count(*) n FROM agent_turns WHERE role='assistant_proactive' AND created_at>=? AND turn_id NOT GLOB 'alarm:*' AND turn_id NOT GLOB 'digest:*' AND turn_id NOT GLOB 'pre_meeting:*'"
    )
    .get(start);
  const limit = isTodayPriority ? 4 : 2;
  if (Number(sent?.n) < limit) return now;
  return nextMorningReleaseMs(now, quietEnd);
}
function notify(
  db: DatabaseSync,
  io: Pick<LiteIO, "now" | "quiet" | "quietEnd" | "allowQuietOverride" | "onUrgentPublished">,
  w: Work,
  digestAt?: number
) {
  const s = steps(w);
  const cutoff = digestAt ?? io.now;
  if ((s.notifyAt ?? Infinity) > cutoff || s.invalidated || (s.checkAt ?? Infinity) <= cutoff) return false;
  if (isWaitingBlocked(db, w, false)) {
    // Allow a single approaching-deadline risk alert while blocked; suppress ordinary repeated nudges.
    const approachingDue = w.due_at != null && w.due_at > cutoff && w.due_at - cutoff <= day;
    if (!approachingDue || w.notify_count > 0 || w.muted) {
      consumeBlockedWorkSchedule(db, w, cutoff);
      return false;
    }
    if (!s.reason) {
      s.reason = `仍在等待前置事项完成，「${w.title}」临近截止`;
      saveSteps(db, w, s);
    }
  }
  if (w.muted || w.notify_count >= (s.urgent ? 4 : 3)) {
    s.notifyAt = undefined;
  } else if (digestAt !== undefined) {
    if (w.last_notified_at == null || dayStart(w.last_notified_at) < dayStart(digestAt)) return true;
    s.notifyAt = nextMorningReleaseMs(digestAt, io.quietEnd);
  } else {
    const quietDefer =
      io.quiet && !(s.urgent && s.quietOverride && io.allowQuietOverride)
        ? (nextQuietEndMs(io.now, io.quietEnd) ?? io.now + 15 * minute)
        : 0;
    const meetingDefer = s.urgent ? 0 : (activeBusyMeetingDeferUntil(db, io.now) ?? 0);
    const todayPriority = !s.urgent && isTodayPriorityWork(db, w, io.now);
    const allowed = Math.max(
      quietDefer,
      meetingDefer,
      (w.last_notified_at ?? -day) + (s.urgent ? 5 * minute : day),
      s.urgent ? 0 : slot(db, io.now, todayPriority, io.quietEnd)
    );
    if (allowed <= io.now) return true;
    s.notifyAt = allowed;
  }
  saveSteps(db, w, s);
  return false;
}
function observations(db: DatabaseSync, domain: LiteDomain, at: number, digest = false) {
  const limit = digest ? 100 : 8;
  const rows = db
    .prepare(
      "SELECT * FROM work_cards WHERE domain=? AND card_state='prepared' AND work_id IS NULL AND updated_at<=? ORDER BY created_at,rowid"
    )
    .iterate(domain, at) as unknown as Iterable<Card>;
  const selected: Card[] = [];
  for (const row of rows) {
    if (stoppedAlert(db, row)) continue;
    const hasCitations = refsOf(row).length > 0;
    if (digest ? activeEvidence(db, row) : permitted(db, row, hasCitations)) selected.push(row);
    if (selected.length === limit) break;
  }
  return selected;
}

// Consume work and observation cards in the same transaction as their unread
// turn. A worker crash between this commit and its clock acknowledgement is safe.
function publishTurns(
  store: LoomLiteDb,
  io: Pick<LiteIO, "now" | "quiet" | "quietEnd" | "allowQuietOverride" | "onUrgentPublished">,
  digestAt?: number,
  alarmBatch?: Work[],
  turnIds?: string[]
) {
  const { db } = store;
  const at = digestAt ?? io.now;
  let published = 0;
  store.tx(() => {
    const all = alarmBatch ?? dueWork(db, at);
    for (const domain of ["work", "personal"] as const) {
      const digestId = digestAt === undefined ? undefined : key("digest", domain, at);
      if (digestId && db.prepare("SELECT 1 FROM agent_turns WHERE turn_id=?").get(digestId)) continue;
      const list = all.filter((w) => {
        if (w.domain !== domain) return false;
        if (alarmBatch) return true;
        if (alarmTime(w) != null || (steps(w).notifyAt ?? Infinity) > at) return false;
        if (digestId) {
          const card = currentCard(db, w.work_id);
          if (!activeEvidence(db, w) || (card && !activeEvidence(db, card))) return false;
        }
        return notify(db, io, w, digestAt);
      });
      const alerts = digestId ? observations(db, domain, at, true).slice(0, 128 - list.length) : [];
      if (!list.length && !alerts.length) continue;
      const id =
        digestId ??
        (alarmBatch ? "alarm:" : "") +
          key(
            "brief",
            domain,
            list.map((w) => [w.work_id, w.revision, w.notify_count])
          );
      const entries = list.map((w) => {
        const s = steps(w);
        const present = currentCard(db, w.work_id);
        const cardId =
          present?.card_id ??
          saveCard(store, w, io.now, { sensitive: s.sensitive }, refsOf(w), w.progress_note || "待处理");
        return { w, s, cardId, refs: present ? refsOf(present) : refsOf(w) };
      });
      const labels = new Map<string, string>();
      for (const { w, s, cardId } of entries)
        labels.set(cardId, (s.reason || w.title) + (s.sensitive ? "（含敏感信息）" : ""));
      for (const card of alerts) labels.set(card.card_id, card.prepared_summary);
      // The conversation and numbered replies both use creation order.
      const ordered = digestId
        ? db
            .prepare(
              "SELECT card_id FROM work_cards WHERE card_id IN (SELECT value FROM json_each(?)) ORDER BY created_at,rowid"
            )
            .all(JSON.stringify([...labels.keys()]))
            .map((c) => labels.get(String(c.card_id))!)
        : [...labels.values()];
      const message = ordered.map((line, i) => (ordered.length === 1 ? "" : i + 1 + ". ") + line).join("\n");
      insertTurn(db, id, domain, "assistant_proactive", digestId ? "每日汇总\n" + message : message, io.now, [
        ...entries.flatMap((row) => row.refs),
        ...alerts.flatMap(refsOf),
      ]);
      db.prepare(
        "UPDATE work_cards SET turn_id=?,card_state='open',updated_at=? WHERE card_id IN (SELECT value FROM json_each(?))"
      ).run(id, io.now, JSON.stringify([...labels.keys()]));
      for (const { w, s } of entries) {
        if (alarmBatch) {
          if (s.checkAt === alarmTime(w)) {
            s.checkAt = undefined;
            s.userSchedule = true;
          }
          s.alarmAt = undefined;
        } else if (s.urgent) io.onUrgentPublished?.(!!s.quietOverride && !!io.allowQuietOverride);
        s.notifyAt = undefined;
        db.prepare(
          "UPDATE work_items SET last_notified_at=?,notify_count=notify_count+1 WHERE work_id=?"
        ).run(io.now, w.work_id);
        saveSteps(db, w, s);
      }
      turnIds?.push(id);
      published++;
    }
  });
  return published;
}
// No source reads, inference or queue acknowledgements. Consume the alarm and
// create its receipt in one transaction, even after sleep or a worker restart.
export function publishAlarms(store: LoomLiteDb, now: number, turnIds?: string[]) {
  return store.tx(() => {
    const batch: Work[] = [];
    for (const { w } of alarms(store.db, now)) {
      batch.push(w);
      if (batch.length === 100) break;
    }
    return batch.length ? publishTurns(store, { now }, undefined, batch, turnIds) : 0;
  });
}

export function publish(store: LoomLiteDb, io: LiteIO) {
  const local = io.localAlarmClock || io.quiet ? 0 : publishAlarms(store, io.now);
  const published = local + (io.digestTime ? 0 : publishTurns(store, io));
  if (published) io.onChange?.();
  return published;
}
// Keep the original dedupe key for the first alert and all pre-upgrade cards.
// An escalation reuses the same evidence, never an invented work item. Only
// four distinct stages can be published, independent of title and phrasing.
function alertKeys(group: string) {
  return [group, ...[1, 2, 3].map((n) => key("escalation", group, n))];
}

function stoppedAlert(db: DatabaseSync, card: Pick<Card, "domain" | "facets_json" | "citations_json">) {
  const { alertGroup } = JSON.parse(card.facets_json);
  if (!alertGroup) return false;
  if (!activeEvidence(db, card)) return true;
  if (
    db
      .prepare(`SELECT 1 FROM work_cards WHERE dedupe_key IN (SELECT value FROM json_each(?))
      AND card_state IN ('dismissed','handled','superseded')`)
      .get(JSON.stringify(alertKeys(alertGroup)))
  )
    return true;
  // Also honour an explicit response on work supported by the same originals,
  // including a decision recorded while an escalation was waiting for delivery.
  return !!db
    .prepare(`SELECT 1 FROM work_items w WHERE w.domain=? AND
      (muted=1 OR progress_state IN ('done','cancelled','acknowledged'))
      AND NOT EXISTS (SELECT 1 FROM json_each(?) a WHERE NOT EXISTS (
        SELECT 1 FROM json_each(w.citations_json) b
        WHERE json_extract(b.value,'$.originalId')=json_extract(a.value,'$.originalId')))`)
    .get(card.domain, card.citations_json);
}

export function publishObservation(
  store: LoomLiteDb,
  io: LiteIO,
  domain: LiteDomain,
  text: string,
  refs: LiteCitation[],
  quietOverride = false,
  eventId?: string,
  alertWindow?: number
) {
  if (!refs.length) return 0;
  const { db } = store;
  const group = eventId
    ? key("observation", domain, eventId)
    : key("observation", domain, [...new Set(refs.map((r) => r.originalId))].sort());
  const keys = alertKeys(group);
  const history = db
    .prepare(`SELECT c.*, t.unread, t.created_at AS sent
    FROM work_cards c LEFT JOIN agent_turns t USING(turn_id)
    WHERE c.dedupe_key IN (SELECT value FROM json_each(?)) ORDER BY c.created_at,c.rowid`)
    .all(JSON.stringify(keys)) as unknown as (Card & { unread: number | null; sent: number | null })[];
  const previous = history.at(-1);
  const window =
    alertWindow != null && Number.isFinite(alertWindow) && alertWindow <= io.now ? alertWindow : undefined;
  const facets = {
    advice: { summary: text },
    quietOverride: quietOverride || undefined,
    alertWindow: window,
    alertGroup: group,
  };
  const card = {
    domain,
    title: text.slice(0, 64),
    prepared_summary: text,
    status_badge: "值得关注",
    citations_json: JSON.stringify(refs),
    facets_json: JSON.stringify(facets),
  };
  let at = io.now;
  if (previous) {
    if (eventId || io.now <= previous.created_at || stoppedAlert(db, card)) return 0;
    // The model identifies the new intervention window. An older model may
    // instead promote an ordinary alert to a quiet-hours emergency once.
    const last = JSON.parse(previous.facets_json);
    if (window != null) {
      if (window <= Math.max(previous.sent ?? previous.created_at, last.alertWindow ?? 0)) return 0;
    } else if (alertWindow != null || !quietOverride || last.quietOverride || last.alertWindow != null)
      return 0;
    const sent = history.filter((row) => row.sent != null).at(-1)?.sent;
    if (sent != null) at = Math.max(at, sent + 5 * minute);
    if (previous.card_state === "prepared" || previous.unread) {
      // Replace a pending copy instead of delivering two versions together.
      db.prepare(
        `UPDATE work_cards SET title=?,prepared_summary=?,facets_json=?,updated_at=? WHERE card_id=?`
      ).run(card.title, text, JSON.stringify({ ...last, ...facets }), at, previous.card_id);
      if (previous.turn_id) refreshUnread(db, previous.turn_id);
      return 0;
    }
    if (history.length >= keys.length) return 0;
  }
  store.card({ ...card, dedupe_key: keys[history.length], updated_at: at }, io.now);
  return 1;
}
export function publishObservations(store: LoomLiteDb, io: LiteIO) {
  if (io.digestTime) return 0;
  const { db } = store;
  let n = 0;
  for (const domain of ["work", "personal"] as const) {
    const quietDefer = io.quiet ? (nextQuietEndMs(io.now, io.quietEnd) ?? io.now + 15 * minute) : 0;
    const meetingDefer = activeBusyMeetingDeferUntil(db, io.now) ?? 0;
    const at = io.quiet ? quietDefer : Math.max(slot(db, io.now, false, io.quietEnd), meetingDefer);
    if (at > io.now) {
      const exception = io.quiet
        ? "(?=1 AND json_extract(facets_json,'$.quietOverride') IS 1)"
        : "(?=1 AND (json_extract(facets_json,'$.quietOverride') IS 1 OR json_extract(facets_json,'$.alertWindow') IS NOT NULL))";
      db.prepare(`UPDATE work_cards SET updated_at=? WHERE work_id IS NULL AND domain=?
        AND card_state='prepared' AND updated_at<=? AND NOT ${exception}`).run(
        at,
        domain,
        io.now,
        Number(!io.quiet || !!io.allowQuietOverride)
      );
    }
    const visible = observations(db, domain, io.now);
    if (!visible.length) continue;
    store.tx(() => {
      const turn = key(
        "alert",
        visible.map((r) => r.card_id)
      );
      insertTurn(
        db,
        turn,
        domain,
        "assistant_proactive",
        visible.map((r) => r.prepared_summary).join("\n"),
        io.now,
        visible.flatMap((r) => JSON.parse(String(r.citations_json)))
      );
      for (const r of visible)
        db.prepare("UPDATE work_cards SET card_state='open',turn_id=? WHERE card_id=?").run(
          turn,
          String(r.card_id)
        );
    });
    for (const card of visible) {
      const facets = JSON.parse(card.facets_json);
      if (facets.quietOverride || facets.alertWindow != null)
        io.onUrgentPublished?.(!!facets.quietOverride && !!io.allowQuietOverride);
    }
    n++;
  }
  return n;
}
export function publishDigest(
  store: LoomLiteDb,
  at: number,
  now: number,
  digestTime: string,
  turnIds?: string[]
) {
  if (at > now) return 0;
  return store.tx(
    () => publishAlarms(store, now, turnIds) + publishTurns(store, { now }, at, undefined, turnIds)
  );
}
export async function runSchedule(store: LoomLiteDb, io: LiteIO, issues: string[]) {
  const { db } = store;
  const muted = db
    .prepare("SELECT *" + pending + " AND muted=1 AND next_check_at<=?")
    .all(io.now) as unknown as Work[];
  for (const w of muted) {
    const s = steps(w);
    if (s.checkAt == null && s.notifyAt == null) continue;
    s.checkAt = s.notifyAt = s.alarmAt = undefined;
    saveSteps(db, w, s);
  }
  // Deliver time-critical personal alarms immediately before model preparation, then prepare
  // due work so newly published turns carry their prepared card instead of an empty placeholder.
  let published = io.localAlarmClock || io.quiet ? 0 : publishAlarms(store, io.now);
  if (published) io.onChange?.();
  for (const w of dueWork(db, io.now, io.digestTime)) {
    const s = steps(w);
    if (isWaitingBlocked(db, w, false) && alarmTime(w, s) == null) {
      consumeBlockedWorkSchedule(db, w, io.now);
      continue;
    }
    if (
      (s.prepareAt ?? Infinity) > io.now ||
      s.invalidated ||
      (s.checkAt ?? Infinity) <= io.now ||
      !permitted(db, w)
    )
      continue;
    if (!s.facets?.length && !s.requested) {
      s.prepareAt = undefined;
      saveSteps(db, w, s);
      continue;
    }
    try {
      issues.push(...(await prepareWork(store, io, w)));
      io.onChange?.();
    } catch (e) {
      io.signal?.throwIfAborted();
      issues.push(e instanceof Error ? e.message : "准备未完成");
      const live = getWork(db, w.work_id);
      if (live?.revision !== w.revision) continue;
      // A local alarm can complete during preparation without changing the
      // work revision. Never copy its old notifyAt into a preparation retry.
      const current = steps(live);
      current.prepareAt = (current.retry ?? 0) < 1 ? io.now + 30 * minute : undefined;
      current.retry = (current.retry ?? 0) + 1;
      saveSteps(db, live, current);
    }
  }
  const surfacedFollowUps = surfaceOverdueFollowUpDrafts(store, io.now);
  if (surfacedFollowUps.length > 0) {
    published += surfacedFollowUps.length;
    io.onChange?.();
  }
  published += publish(store, io) + publishObservations(store, io);
  return published;
}
