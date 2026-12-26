import { check, key } from "@veloom/context-loom/core/Contracts";
import { isVisible, searchLoomDetailed } from "@veloom/context-loom/lite/LoomSearch";
import { createManual } from "@veloom/context-loom/lite/LoomConversation";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { visibleWork } from "@veloom/context-loom/lite/LoomView";
import { inputWork, steps } from "@veloom/context-loom/lite/LoomWork";
import { loomTools } from "@veloom/shared/LoomTools";
import type { Access } from "./CoreAccess.js";
import type { MainRuntime } from "./MainRuntime.js";
import { syncLiteSources } from "./LiteSources.js";

export function scopedTools(rt: MainRuntime, projectId: string, sessionId?: string, signal?: AbortSignal) {
  return async (name: string, query: string) => {
    signal?.throwIfAborted();
    const client = rt.loomCore;
    check(client && typeof client.loomTool === "function", "智能体尚未启动");
    return client.loomTool(projectId, sessionId, name, query, signal);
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
  query: string,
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
  check(
    a.enabled && loomTools.some((t) => t.name === name) && typeof query === "string" && query.length <= 500,
    "当前工具不可用"
  );
  syncLiteSources(store, a);
  const approved = a.auth.bindings.find((b) => b.category === "workspace" && b.account === projectId);
  check(approved && !approved.localOnly, "该项目未授权读取脉络");
  const scope = { domain: approved.domain, external: true, projectId, limit: 12 };
  const db = store.db;
  if (name === "veloom_loom_search") {
    const result = searchLoomDetailed(db, query, scope);
    if (result.error) return JSON.stringify({ error: result.error });
    if (result.overview) return JSON.stringify(result.overview);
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
    const qLower = query.trim().toLowerCase();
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
    const workRefMap = new Map(rows.map((w, i) => [w.work_id, "W" + (i + 1)]));
    return JSON.stringify(
      rows.map((w, i) => ({ ...inputWork(w, "W" + (i + 1), workRefMap), sensitive: steps(w).sensitive }))
    );
  }
  const win = rt.mainWindow;
  check(sessionId && win && win.isVisible() && query.trim(), "只能在前台对话明确登记关注");
  const result = await dialog.showMessageBox(win, {
    type: "question",
    buttons: ["取消", "登记关注"],
    cancelId: 0,
    defaultId: 0,
    message: "是否让智能体持续关注？",
    detail: query,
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
    { op: "create", requestId: key(projectId, "watch", query), title: query, domain: approved.domain },
    Date.now(),
    { watch: true, projectId }
  );
  return "已登记关注";
}
