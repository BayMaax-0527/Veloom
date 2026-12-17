import type { DatabaseSync } from "node:sqlite";
import { key } from "../core/Contracts.js";
import type { LiteCitation, LiteDomain } from "@veloom/shared/LoomLite.js";
import {
  currentCard,
  dayStart,
  getWork,
  insertTurn,
  permitted,
  refsOf,
  saveSteps,
  scheduleDue,
  steps,
  type Card,
  type LiteIO,
  type Work,
} from "./LoomWork.js";
import { saveCard, prepareWork } from "./LoomPrepare.js";
import { citedSources } from "./LoomSearch.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";

const minute = 60000,
  day = 1440 * minute;
// With a digest, notifyAt and standalone observations belong exclusively to
// the local report clock. They must never wake collection or inference.
const pending =
  " FROM work_items WHERE progress_state IN ('open','acknowledged','in_progress') AND next_check_at IS NOT NULL";
const checkAt = "json_extract(next_steps_json,'$.checkAt')";
const prepareAt = "json_extract(next_steps_json,'$.prepareAt')";
const workTime =
  "min(coalesce(" + checkAt + "," + prepareAt + "),coalesce(" + prepareAt + "," + checkAt + "))";
export function dueWork(db: DatabaseSync, now: number, digestTime?: string) {
  const time = digestTime ? workTime : "next_check_at";
  return (
    db
      .prepare("SELECT *" + pending + " AND " + time + "<=? ORDER BY " + time + " LIMIT 100")
      .all(now) as unknown as Work[]
  ).filter((w) => permitted(db, w, false));
}
export function nextWake(db: DatabaseSync, digestTime?: string) {
  const when = db
    .prepare("SELECT min(" + (digestTime ? workTime : "next_check_at") + ") t" + pending)
    .get()?.t;
  const waiting = digestTime
    ? undefined
    : db
        .prepare("SELECT min(updated_at) t FROM work_cards WHERE work_id IS NULL AND card_state='prepared'")
        .get()?.t;
  const buf = db
    .prepare(
      "SELECT min(o.observed_at+CASE WHEN fast_wake=1 THEN 90000 ELSE 1500000 END) t FROM originals o JOIN sources_cursor s USING(source_id) WHERE s.collection_state='active' AND s.access_tier='full' AND o.active=1 AND o.ingest_status='pending'"
    )
    .get()?.t;
  return Math.min(Number(when ?? Infinity), Number(buf ?? Infinity), Number(waiting ?? Infinity));
}

// Limit the OS banner, never the underlying reports or the user's own alarms.
export function reserveBanner(store: LoomLiteDb, created: number, now: number) {
  const { db } = store;
  const id = store.tx(() => {
    const usage = db
      .prepare("SELECT count(*) n,max(desktop_at) last FROM agent_turns WHERE desktop_at>?")
      .get(now - day);
    if (Number(usage?.n) >= 2 || (usage?.last != null && now - Number(usage.last) < 180 * minute)) return;
    const turn = db
      .prepare(
        "SELECT turn_id FROM agent_turns WHERE role='assistant_proactive' AND created_at=? ORDER BY rowid DESC LIMIT 1"
      )
      .get(created);
    if (!turn) return;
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

function slot(db: DatabaseSync, now: number) {
  const start = dayStart(now);
  const sent = db
    .prepare("SELECT count(*) n FROM agent_turns WHERE role='assistant_proactive' AND created_at>=?")
    .get(start);
  if (Number(sent?.n) < 4) return now;
  const next = new Date(start);
  next.setDate(next.getDate() + 1);
  return next.getTime();
}
function notify(db: DatabaseSync, io: Pick<LiteIO, "now" | "quiet">, w: Work, digestAt?: number) {
  const s = steps(w);
  const cutoff = digestAt ?? io.now;
  if ((s.notifyAt ?? Infinity) > cutoff) return false;
  if (w.muted || w.notify_count >= 3) {
    s.notifyAt = undefined;
  } else if (digestAt !== undefined) {
    if (w.last_notified_at == null || dayStart(w.last_notified_at) < dayStart(digestAt)) return true;
    const nextDay = new Date(dayStart(digestAt));
    nextDay.setDate(nextDay.getDate() + 1);
    s.notifyAt = nextDay.getTime();
  } else {
    const allowed = Math.max(
      io.quiet ? io.now + 15 * minute : 0,
      (w.last_notified_at ?? -day) + day,
      s.urgent ? 0 : slot(db, io.now)
    );
    if (allowed <= io.now) return true;
    s.notifyAt = allowed;
  }
  saveSteps(db, w, s);
  return false;
}
function activeEvidence(db: DatabaseSync, row: Work | Card) {
  return citedSources(db, row.citations_json, { domain: row.domain })?.every(
    (s) => s.collection_state === "active"
  );
}
function observations(db: DatabaseSync, domain: LiteDomain, at: number, digest = false) {
  const rows = db
    .prepare(
      "SELECT * FROM work_cards WHERE domain=? AND card_state='prepared' AND work_id IS NULL AND updated_at<=? ORDER BY created_at,rowid LIMIT ?"
    )
    .all(domain, at, digest ? 100 : 8) as unknown as Card[];
  return rows.filter((row) => (digest ? activeEvidence(db, row) : permitted(db, row, false)));
}

// Consume work and observation cards in the same transaction as their unread
// turn. A worker crash between this commit and its clock acknowledgement is safe.
function publishTurns(store: LoomLiteDb, io: Pick<LiteIO, "now" | "quiet">, digestAt?: number) {
  const { db } = store;
  const at = digestAt ?? io.now;
  let published = 0;
  store.tx(() => {
    const all = dueWork(db, at);
    for (const domain of ["work", "personal"] as const) {
      const digestId = digestAt === undefined ? undefined : key("digest", domain, at);
      if (digestId && db.prepare("SELECT 1 FROM agent_turns WHERE turn_id=?").get(digestId)) continue;
      const list = all.filter((w) => {
        if (w.domain !== domain || (steps(w).notifyAt ?? Infinity) > at) return false;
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
        s.notifyAt = undefined;
        db.prepare(
          "UPDATE work_items SET last_notified_at=?,notify_count=notify_count+1 WHERE work_id=?"
        ).run(io.now, w.work_id);
        saveSteps(db, w, s);
      }
      published++;
    }
  });
  return published;
}
export function publish(store: LoomLiteDb, io: LiteIO) {
  if (io.digestTime) return 0;
  const published = publishTurns(store, io);
  if (published) io.onChange?.();
  return published;
}
export function publishObservation(
  store: LoomLiteDb,
  io: LiteIO,
  domain: LiteDomain,
  text: string,
  refs: LiteCitation[]
) {
  if (!refs.length) return 0;
  const { db } = store;
  const dedupe = key("observation", domain, refs.map((r) => r.originalId).sort());
  if (db.prepare("SELECT 1 FROM work_cards WHERE dedupe_key=?").get(dedupe)) return 0;
  store.card(
    {
      domain,
      dedupe_key: dedupe,
      title: text.slice(0, 64),
      prepared_summary: text,
      status_badge: "值得关注",
      citations_json: JSON.stringify(refs),
      facets_json: JSON.stringify({ advice: { summary: text } }),
    },
    io.now
  );
  return 1;
}
export function publishObservations(store: LoomLiteDb, io: LiteIO) {
  if (io.digestTime) return 0;
  const { db } = store;
  const at = io.quiet ? io.now + 15 * minute : slot(db, io.now);
  if (at > io.now) {
    db.prepare(
      "UPDATE work_cards SET updated_at=? WHERE work_id IS NULL AND card_state='prepared' AND updated_at<=?"
    ).run(at, io.now);
    return 0;
  }
  let n = 0;
  for (const domain of ["work", "personal"] as const) {
    if (slot(db, io.now) > io.now) continue;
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
    n++;
  }
  return n;
}
function checkDue(db: DatabaseSync, io: Pick<LiteIO, "now" | "checkedSources" | "digestTime">) {
  for (const w of dueWork(db, io.now, io.digestTime)) {
    const s = steps(w);
    if ((s.checkAt ?? Infinity) > io.now) continue;
    if (w.muted || w.notify_count >= 3) {
      s.checkAt = undefined;
      s.notifyAt = undefined;
      saveSteps(db, w, s);
      continue;
    }
    const coverage = db.prepare(
      "SELECT s.category,s.source_id,s.last_gap_note,s.collection_state,s.last_synced_at,o.thread_key FROM sources_cursor s JOIN originals o USING(source_id) WHERE o.original_id=?"
    );
    const required = refsOf(w)
      .map((ref) => coverage.get(ref.originalId))
      .filter((src) => src?.category !== "agent_decision");
    const uncertain =
      s.condition &&
      (!required.length ||
        required.some((src) => {
          if (
            !src ||
            src.last_gap_note ||
            src.collection_state !== "active" ||
            (io.checkedSources
              ? !io.checkedSources.includes(String(src.source_id))
              : Number(src.last_synced_at ?? 0) <= 0)
          )
            return true;
          return !!db
            .prepare(
              "SELECT 1 FROM originals WHERE source_id=? AND active=1 AND ingest_status='pending' AND (thread_key=? OR ?='') LIMIT 1"
            )
            .get(String(src.source_id), w.thread_key, w.thread_key);
        }));
    s.reason = uncertain
      ? "暂时无法核实进展，请留意「" + w.title + "」"
      : s.condition
        ? w.title + "，目前未见满足条件的回复"
        : w.title + (w.due_at && w.due_at <= io.now ? "已到期" : "即将到期");
    const scheduled = s.checkAt;
    s.checkAt = uncertain ? io.now + 3600000 : scheduleDue(w.due_at, io.now);
    if (w.item_kind === "standing_watch" && !s.condition && !w.due_at) {
      s.notifyAt = undefined;
    } else s.notifyAt = io.digestTime ? scheduled : io.now;
    saveSteps(db, w, s);
  }
}

export function publishDigest(store: LoomLiteDb, at: number, now: number, digestTime: string) {
  if (at > now) return 0;
  return store.tx(() => {
    checkDue(store.db, { now: at, digestTime });
    return publishTurns(store, { now }, at);
  });
}
export async function runSchedule(store: LoomLiteDb, io: LiteIO, issues: string[]) {
  const { db } = store;
  checkDue(db, io);
  const published = publish(store, io) + publishObservations(store, io);
  for (const w of dueWork(db, io.now, io.digestTime)) {
    const s = steps(w);
    if ((s.prepareAt ?? Infinity) > io.now) continue;
    try {
      issues.push(...(await prepareWork(store, io, w)));
      io.onChange?.();
    } catch (e) {
      io.signal?.throwIfAborted();
      issues.push(e instanceof Error ? e.message : "准备未完成");
      const live = getWork(db, w.work_id);
      if (live?.revision !== w.revision) continue;
      s.prepareAt = (s.retry ?? 0) < 1 ? io.now + 30 * minute : undefined;
      s.retry = (s.retry ?? 0) + 1;
      saveSteps(db, w, s);
    }
  }
  return published;
}
