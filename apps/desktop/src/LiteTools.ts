import { check, key } from "@veloom/context-loom/core/Contracts";
import { createManual } from "@veloom/context-loom/lite/LoomConversation";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { buildPreMeetingBrief, listUpcomingMeetings } from "@veloom/context-loom/lite/LoomPreMeetingBrief";
import {
  buildPreMeetingSurfaceSpec,
  synthesizePreMeetingBriefFallback,
} from "@veloom/context-loom/lite/LoomPreMeetingPush";
import { isVisible, searchLoomDetailed, sourceVisible } from "@veloom/context-loom/lite/LoomSearch";
import { visibleWork } from "@veloom/context-loom/lite/LoomView";
import { type Card, inputWork, original, parse, steps } from "@veloom/context-loom/lite/LoomWork";
import type { LiteFacets } from "@veloom/shared/LoomLite.js";
import {
  type LoomSearchInput,
  loomSearchInputSchema,
  loomTools,
  serializeLoomSearchInputToCanonicalQuery,
} from "@veloom/shared/LoomTools.js";
import type { Access } from "./CoreAccess.js";
import { syncLiteSources } from "./LiteSources.js";
import { productContext } from "./LoomiToolHandlers.js";
import type { MainRuntime } from "./MainRuntime.js";
import {
  getActiveTaintGuard,
  isExternalLoomOriginal,
  LOOM_SEARCH_EXTERNAL_TAINT_SOURCE,
} from "./TurnTaintGuard.js";

export function normalizeLoomToolQuery(name: string, query: string | LoomSearchInput): string {
  if (typeof query === "string") {
    check(query.length <= 500, "当前工具不可用");
    return query;
  }
  if (name === "veloom_loom_search" && query && typeof query === "object" && !Array.isArray(query)) {
    const parsed = loomSearchInputSchema.safeParse(query);
    check(parsed.success, "查询参数无效");
    const canonical = serializeLoomSearchInputToCanonicalQuery(parsed.data);
    check(canonical.length <= 500, "查询长度超出 500 字符上限");
    return canonical;
  }
  check(false, "当前工具不可用");
}

export function scopedTools(rt: MainRuntime, projectId: string, sessionId?: string, signal?: AbortSignal) {
  return async (name: string, query: string | LoomSearchInput) => {
    signal?.throwIfAborted();
    const normalizedQuery = normalizeLoomToolQuery(name, query);
    const client = rt.loomCore;
    check(client && typeof client.loomTool === "function", "智能体尚未启动");
    return client.loomTool(projectId, sessionId, name, normalizedQuery, signal);
  };
}

export async function loomQuery(
  store: LoomLiteDb,
  access: () => Promise<Access>,
  rt: MainRuntime,
  dialog: Pick<typeof import("electron").dialog, "showMessageBox">,
  projectId: string,
  sessionId: string | undefined,
  name: string,
  query: string | LoomSearchInput,
  signal?: AbortSignal
) {
  const a = await access();
  const current = () => {
    signal?.throwIfAborted();
    if (sessionId) {
      const session = rt.db.getSession(sessionId);
      check(
        session?.projectId === projectId && session.loomReferenceEnabled && !session.archived,
        "当前对话未授权"
      );
    }
  };
  current();
  check(a.enabled && loomTools.some((t) => t.name === name), "当前工具不可用");
  const normalizedQuery = normalizeLoomToolQuery(name, query);
  syncLiteSources(store, a);
  const approved = a.auth.bindings.find((b) => b.category === "workspace" && b.account === projectId);
  check(approved && !approved.localOnly, "该项目未授权读取脉络");
  const scope = { domain: approved.domain, external: true, projectId, limit: 12 };
  const db = store.db;
  const markLoomTaint = () => {
    if (!scope.external) return;
    getActiveTaintGuard()?.markTainted(LOOM_SEARCH_EXTERNAL_TAINT_SOURCE);
    if (sessionId)
      rt.liveSessions?.get(sessionId)?.turnTaintGuard?.markTainted(LOOM_SEARCH_EXTERNAL_TAINT_SOURCE);
  };
  if (name === "veloom_loom_search") {
    let lookup: {
      mode?: string;
      meetingBriefQuery?: string;
      text?: string;
      calendarFrom?: string;
      calendarUntil?: string;
      productSearch?: string;
      card?: string;
      original?: string;
    } = {};
    try {
      const data = JSON.parse(normalizedQuery);
      if (data && typeof data === "object" && !Array.isArray(data)) lookup = data;
    } catch {
      /* Free text query. */
    }

    if (lookup.mode === "meeting_brief" || typeof lookup.meetingBriefQuery === "string") {
      const now = Date.now();
      const queryText = (lookup.meetingBriefQuery || lookup.text || "").trim();
      const nextMeeting = queryText
        ? undefined
        : listUpcomingMeetings(db, scope.domain, now, {
            leadMs: 24 * 60 * 60_000,
            graceMs: 15 * 60_000,
            external: scope.external,
          })[0];
      const brief = buildPreMeetingBrief(
        { db },
        {
          domain: scope.domain,
          meetingOriginalId: nextMeeting?.originalId,
          personQuery: queryText || undefined,
          external: scope.external,
          now,
        }
      );
      if (
        (brief.meeting &&
          original(db, brief.meeting.originalId, scope.domain, scope.external) &&
          isExternalLoomOriginal(original(db, brief.meeting.originalId, scope.domain, scope.external)!)) ||
        brief.recentOriginals.some((o) => {
          const item = original(db, o.originalId, scope.domain, scope.external);
          return Boolean(item && isExternalLoomOriginal(item));
        })
      ) {
        markLoomTaint();
      }
      const fallbackSynthesis = synthesizePreMeetingBriefFallback(brief, now);
      const suggestedSurface = buildPreMeetingSurfaceSpec(brief, fallbackSynthesis, now);
      return JSON.stringify({
        mode: "meeting_brief",
        domain: brief.domain,
        query: brief.query,
        ...(brief.meeting
          ? {
              meeting: {
                title: brief.meeting.title,
                startAt: new Date(brief.meeting.startAt).toISOString(),
                endAt: new Date(brief.meeting.endAt).toISOString(),
                ...(brief.meeting.location ? { location: brief.meeting.location } : {}),
                ...(brief.meeting.organizer ? { organizer: brief.meeting.organizer } : {}),
                attendees: brief.meeting.attendees,
              },
            }
          : {}),
        openTodos: brief.openTodos.map((w) => ({
          title: w.title,
          progress: w.progress,
          ...(w.dueLabel ? { dueLabel: w.dueLabel } : {}),
          ...(w.note ? { note: w.note } : {}),
          ...(w.waitingLabel ? { waitingLabel: w.waitingLabel } : {}),
        })),
        awaitingOthers: brief.awaitingOthers.map((w) => ({
          title: w.title,
          progress: w.progress,
          ...(w.dueLabel ? { dueLabel: w.dueLabel } : {}),
          ...(w.note ? { note: w.note } : {}),
          ...(w.waitingLabel ? { waitingLabel: w.waitingLabel } : {}),
        })),
        ownCommitments: brief.ownCommitments.map((f) => ({
          text: f.text,
          ownerCorrection: Boolean(f.ownerCorrection),
        })),
        applicableConstraints: brief.applicableConstraints.map((f) => ({
          factKind: f.factKind,
          text: f.text,
          ...(f.scopeTarget ? { scopeTarget: f.scopeTarget } : {}),
        })),
        recentOriginals: brief.recentOriginals.map((o) => ({
          id: o.originalId,
          title: o.title,
          locator: o.locator,
          ...(o.at ? { at: new Date(o.at).toISOString() } : {}),
          text: o.text,
        })),
        ...(brief.ambiguousAliases.length ? { ambiguousAliases: brief.ambiguousAliases } : {}),
        ...(brief.coverageNote ? { coverageNote: brief.coverageNote } : {}),
        suggestedSurface,
      });
    }

    if (typeof lookup.calendarFrom === "string" && typeof lookup.calendarUntil === "string") {
      const hasOffset = (value: string) => /(?:Z|[+-]\d{2}:\d{2})$/i.test(value.trim());
      const start = Date.parse(lookup.calendarFrom);
      const end = Date.parse(lookup.calendarUntil);
      if (!hasOffset(lookup.calendarFrom) || !hasOffset(lookup.calendarUntil) || !(start < end)) {
        return JSON.stringify({ error: "请提供有效的日程查询起止时间和时区" });
      }
      const entries = db
        .prepare(`SELECT o.original_id, o.source_id, json_extract(o.metadata_json,'$.calendar') AS event
        FROM originals o JOIN sources_cursor s USING(source_id)
        WHERE o.domain=? AND s.domain=o.domain AND o.active=1 AND s.collection_state='active'
        AND s.category='calendar' AND (?=0 OR s.access_tier='full') AND json_type(o.metadata_json,'$.calendar')='object'
        ORDER BY json_extract(o.metadata_json,'$.calendar.start')`)
        .all(scope.domain, Number(scope.external)) as Array<{
        original_id: string;
        source_id: string;
        event: string;
      }>;
      const sourceStmt = db.prepare("SELECT * FROM sources_cursor WHERE source_id=?");
      const calendarScope = { domain: scope.domain, external: scope.external };
      const events: Array<Record<string, unknown>> = [];
      let truncated = false;
      for (const row of entries) {
        const srcRow = sourceStmt.get(row.source_id) as Parameters<typeof sourceVisible>[0] | undefined;
        if (!srcRow || srcRow.collection_state !== "active" || !sourceVisible(srcRow, calendarScope)) {
          continue;
        }
        const c = JSON.parse(String(row.event));
        const at = Date.parse(c.start);
        const until = Date.parse(c.end);
        if (c.cancelled || !(at < end && (until > start || at >= start))) continue;
        const item = original(db, String(row.original_id), scope.domain, scope.external);
        if (!item?.active) continue;
        if (events.length >= 40) {
          truncated = true;
          break;
        }
        if (isExternalLoomOriginal(item)) markLoomTaint();
        const rawText = item.raw_text ?? "";
        events.push({
          id: item.original_id,
          text: rawText.length > 1200 ? `${rawText.slice(0, 1200)}…` : rawText,
          start: c.start,
          endExclusive: c.end,
          allDay: c.allDay,
        });
      }
      return JSON.stringify({
        scope: "当前范围已导入且获授权的日历",
        from: lookup.calendarFrom,
        until: lookup.calendarUntil,
        ...(truncated ? { truncated: true } : {}),
        events,
      });
    }

    if (typeof lookup.productSearch === "string") {
      const term = lookup.productSearch;
      const out: Array<{ card: string; title: string; at: string }> = [];
      for (const item of db
        .prepare(
          "SELECT * FROM work_cards WHERE domain=? AND work_id IS NULL AND card_state='open' AND instr(lower(title),lower(?))>0 ORDER BY updated_at DESC"
        )
        .iterate(scope.domain, term)) {
        const card = item as unknown as Card;
        if (!isVisible(db, card.citations_json, scope)) continue;
        const facets = parse<LiteFacets>(card.facets_json);
        if (facets.execution?.projectId && facets.execution.projectId !== projectId) continue;
        out.push({
          card: key(card.card_id, card.updated_at),
          title: card.title,
          at: new Date(card.updated_at).toISOString(),
        });
        if (!term && out.length === 6) break;
      }
      return JSON.stringify(out);
    }

    if (lookup.card) {
      const rows = db
        .prepare("SELECT * FROM work_cards WHERE domain=? AND card_state='open' ORDER BY updated_at DESC")
        .all(scope.domain) as unknown as Card[];
      const matched = rows.find(
        (c) =>
          (c.card_id === lookup.card || key(c.card_id, c.updated_at) === lookup.card) &&
          isVisible(db, c.citations_json, scope)
      );
      check(matched, "该成果不可用");
      const facets = parse<LiteFacets>(matched.facets_json);
      check(!facets.execution?.projectId || facets.execution.projectId === projectId, "请从原项目成果继续");
      return JSON.stringify(productContext(facets));
    }

    if (lookup.original) {
      const item = original(db, lookup.original, scope.domain, scope.external);
      const itemSource = item
        ? (db.prepare("SELECT * FROM sources_cursor WHERE source_id=?").get(item.source_id) as
            | Parameters<typeof sourceVisible>[0]
            | undefined)
        : undefined;
      const calendarVisible =
        itemSource?.category === "calendar" &&
        itemSource.collection_state === "active" &&
        sourceVisible(itemSource, { domain: scope.domain, external: scope.external });
      check(
        item?.active &&
          (isVisible(db, JSON.stringify([{ originalId: item.original_id }]), scope) || calendarVisible),
        "当前原件不可用"
      );
      if (isExternalLoomOriginal(item)) markLoomTaint();
      return JSON.stringify({ id: item.original_id, title: item.title, text: item.raw_text });
    }

    const result = searchLoomDetailed(db, normalizedQuery, scope);
    if (result.error) return JSON.stringify({ error: result.error });
    if (result.overview) return JSON.stringify(result.overview);
    if (result.hits.length > 0) {
      markLoomTaint();
    }
    const items = result.hits.map((h) => ({
      id: h.id,
      kind: h.kind,
      title: h.title,
      text: h.text,
      at: new Date(h.at).toISOString(),
      basis: h.basisKind,
      ...(h.associationReason ? { association: h.associationReason } : {}),
    }));
    if (result.structured) {
      return JSON.stringify({
        items,
        coverage: result.coverage,
        truncated: result.truncated,
      });
    }
    return JSON.stringify(items);
  }
  if (name === "veloom_loom_work") {
    const qLower = normalizedQuery.trim().toLowerCase();
    const matched = visibleWork(db, true).filter(
      (w) =>
        w.domain === scope.domain &&
        isVisible(db, w.citations_json, scope) &&
        (!qLower ||
          w.title.toLowerCase().includes(qLower) ||
          w.progress_note.toLowerCase().includes(qLower) ||
          w.topic_key.toLowerCase().includes(qLower) ||
          w.counterparty_name.toLowerCase().includes(qLower))
    );
    const rows = matched.slice(0, 30);
    if (scope.external && rows.length > 0) {
      getActiveTaintGuard()?.markTainted(LOOM_SEARCH_EXTERNAL_TAINT_SOURCE);
      if (sessionId)
        rt.liveSessions?.get(sessionId)?.turnTaintGuard?.markTainted(LOOM_SEARCH_EXTERNAL_TAINT_SOURCE);
    }
    const workRefMap = new Map(rows.map((w, i) => [w.work_id, "W" + (i + 1)]));
    return JSON.stringify(
      rows.map((w, i) => ({ ...inputWork(w, "W" + (i + 1), workRefMap), sensitive: steps(w).sensitive }))
    );
  }
  const win = rt.mainWindow;
  check(sessionId && win && win.isVisible() && normalizedQuery.trim(), "只能在前台对话明确登记关注");
  const result = await dialog.showMessageBox(win, {
    type: "question",
    buttons: ["取消", "登记关注"],
    cancelId: 0,
    defaultId: 0,
    message: "是否让智能体持续关注？",
    detail: normalizedQuery,
    signal,
  });
  check(result.response === 1, "未登记关注");
  const fresh = await access();
  current();
  check(
    fresh.enabled &&
      a.auth.revision === fresh.auth.revision &&
      fresh.auth.bindings.some(
        (b) =>
          b.source === approved.source &&
          b.category === "workspace" &&
          b.account === projectId &&
          b.domain === approved.domain &&
          b.fingerprint === approved.fingerprint &&
          !b.localOnly
      ),
    "权限已更新"
  );
  createManual(
    store,
    {
      op: "create",
      requestId: key(projectId, "watch", normalizedQuery),
      title: normalizedQuery,
      domain: approved.domain,
    },
    Date.now(),
    { watch: true, projectId }
  );
  return "已登记关注";
}
