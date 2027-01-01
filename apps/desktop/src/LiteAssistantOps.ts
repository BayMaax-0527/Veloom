import type { DatabaseSync } from "node:sqlite";
import { iso } from "@veloom/context-loom/core/Contracts";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import {
  buildMemoryDrawerView,
  rebindEntityAlias,
  unbindEntityAlias,
  withdrawMemoryFact,
} from "@veloom/context-loom/lite/LoomMemoryDrawer";
import { createManualStylePreference } from "@veloom/context-loom/lite/LoomOutboundFollowUp";
import { buildPreMeetingBrief, listUpcomingMeetings } from "@veloom/context-loom/lite/LoomPreMeetingBrief";
import { stopPreference } from "@veloom/context-loom/lite/LoomConversation";
import { steps, type Work } from "@veloom/context-loom/lite/LoomWork";
import { base } from "@veloom/context-loom/core/TaskContract";
import type { LiteRequest } from "@veloom/shared/LoomLite.js";
import type { LoomActionItem } from "@veloom/shared/LoomTypes.js";
import type { AppliedProduct } from "./ActionDelivery.js";

export function mapWorkToAction(w: Work): LoomActionItem {
  const v = base(w.work_id, w.title, w.domain, iso(w.created_at), iso(w.updated_at));
  const s = steps(w);
  v.origin = w.origin === "manual" ? "user" : "ai";
  v.reasoningView.origin = v.origin === "user" ? "本人添加" : "智能体";
  v.reasoningView.goal = w.progress_note;
  v.dueAt = w.due_at ? iso(w.due_at) : null;
  v.draftText = w.progress_note;
  v.snoozedUntil = s.deferred ? iso(s.deferred) : null;
  v.status =
    w.progress_state === "done"
      ? "completed_manually"
      : w.progress_state === "cancelled"
        ? "dismissed"
        : "pending";
  if (s.sensitive) v.reasoningView.risks = [s.sensitive];
  return v;
}

export function hasOverdueOutboundFollowUp(db: DatabaseSync, now: number): boolean {
  if (!db.isOpen) return false;
  const row = db
    .prepare(
      `SELECT 1 AS due FROM work_items
       WHERE item_kind='awaiting_other'
         AND progress_state IN ('open','acknowledged','in_progress')
         AND muted=0
         AND json_extract(next_steps_json,'$.outboundFollowUp.expectedBy') IS NOT NULL
         AND json_extract(next_steps_json,'$.outboundFollowUp.expectedBy')<=?
         AND json_extract(next_steps_json,'$.outboundFollowUp.resolvedOriginalId') IS NULL
         AND json_extract(next_steps_json,'$.outboundFollowUp.overdueCardId') IS NULL
       LIMIT 1`
    )
    .get(now) as { due?: number } | undefined;
  return Boolean(row?.due);
}

export function hasDuePreMeetingBrief(db: DatabaseSync, now: number): boolean {
  if (!db.isOpen) return false;
  const windowEnd = now + 30 * 60_000;
  const rows = db
    .prepare(
      `SELECT o.original_id, o.domain
       FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.active=1 AND o.domain=s.domain
         AND s.category='calendar' AND s.collection_state='active'
         AND o.title<>'忙碌'
         AND coalesce(json_extract(o.metadata_json,'$.calendar.cancelled'), 0)=0
         AND coalesce(json_extract(o.metadata_json,'$.calendar.allDay'), 0)=0
         AND unixepoch(json_extract(o.metadata_json,'$.calendar.start'),'subsec') * 1000 > ?
         AND unixepoch(json_extract(o.metadata_json,'$.calendar.start'),'subsec') * 1000 <= ?
       LIMIT 8`
    )
    .all(now, windowEnd) as Array<{ original_id: string; domain: "work" | "personal" }>;
  for (const row of rows) {
    const exists = db
      .prepare("SELECT 1 FROM work_cards WHERE dedupe_key=? AND domain=? LIMIT 1")
      .get(`pre_meeting_brief:${row.domain}:${row.original_id}`, row.domain);
    if (!exists) return true;
  }
  return false;
}

export type MemoryOrBriefRequest = Extract<
  LiteRequest,
  {
    op:
      | "read"
      | "memoryDrawer"
      | "upcomingMeetings"
      | "preMeetingBrief"
      | "withdrawFact"
      | "unbindAlias"
      | "rebindAlias"
      | "addStyleRule"
      | "recordDraftAdopted"
      | "stopPreference";
  }
>;

export function isMemoryOrBriefRequest(r: LiteRequest): r is MemoryOrBriefRequest {
  return (
    r.op === "read" ||
    r.op === "memoryDrawer" ||
    r.op === "upcomingMeetings" ||
    r.op === "preMeetingBrief" ||
    r.op === "withdrawFact" ||
    r.op === "unbindAlias" ||
    r.op === "rebindAlias" ||
    r.op === "addStyleRule" ||
    r.op === "recordDraftAdopted" ||
    r.op === "stopPreference"
  );
}

export function handleMemoryAndBriefCommand(params: {
  store: LoomLiteDb;
  r: MemoryOrBriefRequest;
  notify: (reason: string) => void;
  recordAdopted: (applied: AppliedProduct) => void;
}): Record<string, unknown> | undefined {
  const { store, r, notify, recordAdopted } = params;
  if (r.op === "read") {
    store.db
      .prepare("UPDATE agent_turns SET unread=0 WHERE turn_id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(r.turnIds));
    return undefined;
  }
  if (r.op === "memoryDrawer") {
    return { memoryDrawer: buildMemoryDrawerView(store, r.domain ?? "work") };
  }
  if (r.op === "upcomingMeetings") {
    const nowMs = Date.now();
    const meetings = r.domain
      ? listUpcomingMeetings(store.db, r.domain, nowMs)
      : [
          ...listUpcomingMeetings(store.db, "work", nowMs),
          ...listUpcomingMeetings(store.db, "personal", nowMs),
        ].sort((a, b) => a.startAt - b.startAt);
    return { upcomingMeetings: meetings };
  }
  if (r.op === "preMeetingBrief") {
    return {
      preMeetingBrief: buildPreMeetingBrief(store, {
        domain: r.domain ?? "work",
        meetingOriginalId: r.meetingOriginalId,
        personQuery: r.personQuery,
      }),
    };
  }
  if (r.op === "withdrawFact") {
    withdrawMemoryFact(store, r.factId, Date.now(), r.domain);
    notify("correction");
    return undefined;
  }
  if (r.op === "unbindAlias") {
    unbindEntityAlias(store, r.domain ?? "work", r.left, r.right, Date.now());
    notify("correction");
    return undefined;
  }
  if (r.op === "rebindAlias") {
    rebindEntityAlias(store, r.factId, Date.now(), r.domain);
    notify("correction");
    return undefined;
  }
  if (r.op === "addStyleRule") {
    createManualStylePreference(store, {
      domain: r.domain ?? "work",
      scopeTarget: r.scopeTarget,
      styleCategory: r.styleCategory,
      text: r.text,
    });
    notify("correction");
    return undefined;
  }
  if (r.op === "recordDraftAdopted") {
    recordAdopted({ cardId: r.cardId, productId: r.productId, revision: r.revision });
    return undefined;
  }
  if (r.op === "stopPreference") {
    stopPreference(store, r.factId, Date.now());
    notify("correction");
    return undefined;
  }
  return undefined;
}
