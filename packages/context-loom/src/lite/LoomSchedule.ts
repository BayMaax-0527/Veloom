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
  type LiteIO,
  type Work,
} from "./LoomWork.js";
import { saveCard, prepareWork } from "./LoomPrepare.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";

const minute = 60000,
  day = 1440 * minute;
const pending =
  " FROM work_items WHERE next_check_at<=? AND progress_state IN ('open','acknowledged','in_progress')";
export function dueWork(db: DatabaseSync, now: number) {
  return (
    db.prepare("SELECT *" + pending + " ORDER BY next_check_at LIMIT 100").all(now) as unknown as Work[]
  ).filter((w) => permitted(db, w, false));
}
export function nextWake(db: DatabaseSync) {
  const when = db
    .prepare(
      "SELECT min(next_check_at) t FROM work_items WHERE progress_state IN ('open','acknowledged','in_progress') AND next_check_at IS NOT NULL"
    )
    .get()?.t;
  const waiting = db
    .prepare("SELECT min(updated_at) t FROM work_cards WHERE work_id IS NULL AND card_state='prepared'")
    .get()?.t;
  const buf = db
    .prepare(
      "SELECT min(o.observed_at+CASE WHEN fast_wake=1 THEN 90000 ELSE 1500000 END) t FROM originals o JOIN sources_cursor s USING(source_id) WHERE s.collection_state='active' AND s.access_tier='full' AND o.active=1 AND o.ingest_status='pending'"
    )
    .get()?.t;
  return Math.min(Number(when ?? Infinity), Number(buf ?? Infinity), Number(waiting ?? Infinity));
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
function notify(db: DatabaseSync, io: LiteIO, w: Work) {
  const s = steps(w);
  if ((s.notifyAt ?? Infinity) > io.now) return false;
  if (w.muted || w.notify_count >= 3) {
    s.notifyAt = undefined;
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
export function publish(store: LoomLiteDb, io: LiteIO) {
  const { db } = store;
  let published = 0;
  store.tx(() => {
    const all = dueWork(db, io.now);
    for (const domain of ["work", "personal"] as const) {
      const list = all.filter((w) => w.domain === domain && notify(db, io, w));
      if (!list.length) continue;
      const id = key(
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
      const message = entries
        .map(
          ({ s, w }, i) =>
            (entries.length === 1 ? "" : i + 1 + ". ") +
            (s.reason || w.title) +
            (s.sensitive ? "（含敏感信息）" : "")
        )
        .join("\n");
      insertTurn(
        db,
        id,
        domain,
        "assistant_proactive",
        message,
        io.now,
        entries.flatMap((row) => row.refs)
      );
      for (const { w, s, cardId } of entries) {
        db.prepare("UPDATE work_cards SET turn_id=?,card_state='open',updated_at=? WHERE card_id=?").run(
          id,
          io.now,
          cardId
        );
        s.notifyAt = undefined;
        db.prepare(
          "UPDATE work_items SET last_notified_at=?,notify_count=notify_count+1 WHERE work_id=?"
        ).run(io.now, w.work_id);
        saveSteps(db, w, s);
      }
      published++;
    }
  });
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
    const rows = db
      .prepare(
        "SELECT * FROM work_cards WHERE domain=? AND card_state='prepared' AND work_id IS NULL AND updated_at<=? ORDER BY created_at LIMIT 8"
      )
      .all(domain, io.now);
    if (!rows.length || slot(db, io.now) > io.now) continue;
    const visible = rows.filter((r) =>
      permitted(db, { domain, citations_json: String(r.citations_json) }, false)
    );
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
export async function runSchedule(store: LoomLiteDb, io: LiteIO, issues: string[]) {
  const { db } = store;
  for (const w of dueWork(db, io.now)) {
    const s = steps(w);
    if ((s.checkAt ?? Infinity) > io.now) continue;
    const coverage = db.prepare(
      "SELECT s.category,s.source_id,s.last_gap_note,s.collection_state,o.thread_key FROM sources_cursor s JOIN originals o USING(source_id) WHERE o.original_id=?"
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
            !io.checkedSources?.includes(String(src.source_id))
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
    s.checkAt = uncertain ? io.now + 3600000 : scheduleDue(w.due_at, io.now);
    if (w.item_kind === "standing_watch" && !s.condition && !w.due_at) {
      s.notifyAt = undefined;
    } else s.notifyAt = io.now;
    saveSteps(db, w, s);
  }
  const published = publish(store, io) + publishObservations(store, io);
  for (const w of dueWork(db, io.now)) {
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
