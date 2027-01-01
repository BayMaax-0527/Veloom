import { check, key } from "@veloom/context-loom/core/Contracts";
import { createManual } from "@veloom/context-loom/lite/LoomConversation";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { isVisible, searchLoomDetailed } from "@veloom/context-loom/lite/LoomSearch";
import { visibleWork } from "@veloom/context-loom/lite/LoomView";
import { inputWork, steps } from "@veloom/context-loom/lite/LoomWork";
import {
  type LoomSearchInput,
  loomSearchInputSchema,
  loomTools,
  serializeLoomSearchInputToCanonicalQuery,
} from "@veloom/shared/LoomTools.js";
import type { Access } from "./CoreAccess.js";
import { syncLiteSources } from "./LiteSources.js";
import type { MainRuntime } from "./MainRuntime.js";
import { getActiveTaintGuard, LOOM_SEARCH_EXTERNAL_TAINT_SOURCE } from "./TurnTaintGuard.js";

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
  if (name === "veloom_loom_search") {
    const result = searchLoomDetailed(db, normalizedQuery, scope);
    if (result.error) return JSON.stringify({ error: result.error });
    if (result.overview) return JSON.stringify(result.overview);
    if (scope.external && result.hits.length > 0) {
      getActiveTaintGuard()?.markTainted(LOOM_SEARCH_EXTERNAL_TAINT_SOURCE);
      if (sessionId)
        rt.liveSessions?.get(sessionId)?.turnTaintGuard?.markTainted(LOOM_SEARCH_EXTERNAL_TAINT_SOURCE);
    }
    const items = result.hits.map((h) => ({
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
