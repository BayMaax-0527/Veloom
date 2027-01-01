import { randomUUID } from "node:crypto";
import type { ApiMaterialProgress } from "@veloom/acp-gateway";
import { check, key } from "@veloom/context-loom/core/Contracts";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { insertTurn } from "@veloom/context-loom/lite/LoomWork";
import { t } from "@veloom/shared/I18nRuntime.js";
import type { LiteArtifactView, LiteDomain, LiteExecution, LiteRequest } from "@veloom/shared/LoomLite.js";
import { surfaceProgress } from "@veloom/shared/surface/SurfaceStream.js";
import type {
  ElicitationRequestPayload,
  PermissionRequestPayload,
  StreamEvent,
} from "@veloom/shared/Types.js";
import {
  isLoomiReplication,
  loomiRunSessionId,
  notifyLoomiReplication,
  replicationRoute,
} from "./LoomiReplication.js";
import type { MainRuntime } from "./MainRuntime.js";
import { clearTurnPermissions, closeLiveSession, showDesktopNotification } from "./MainRuntime.js";
import { bindPoolEventSession } from "./MainRuntimeWorkspace.js";
export type ChatInput = Extract<LiteRequest, { op: "chat" }>;
export interface ForegroundRun {
  id: string;
  userId: string;
  replyId: string;
  sessionId: string;
  signal: AbortSignal;
  connect: () => void;
  hasFollowup?: () => boolean;
  bindSession: (loomSessionKey: string) => () => void;
  update: (label: string, waiting?: boolean) => void;
  receipt: (label: string) => void;
  saved: (files: LiteArtifactView[]) => void;
  bind: (scope: string, workspace: string) => void;
  checkpoint: (progress: ApiMaterialProgress) => void;
  finish: (replyId: string) => void;
}
type Active = {
  state: LiteExecution;
  sessionId: string;
  controller: AbortController;
  fingerprint: string;
  result: Promise<string>;
  queued?: boolean;
  permissions: Map<string, PermissionRequestPayload>;
  elicitations: Map<string, ElicitationRequestPayload>;
};
// Interrupted results are local, read-only receipts. They carry neither a
// reusable model grant nor a delivery authorization. Opening rechecks the digest.
function recoverFiles(
  store: LoomLiteDb,
  replyId: string,
  domain: LiteDomain,
  record: { workspace?: string; saved?: LiteArtifactView[] }
) {
  const workspaceId = record.workspace?.startsWith("loomi:")
    ? record.workspace.slice(6)
    : record.workspace?.startsWith("velo:")
      ? record.workspace.slice(5)
      : undefined;
  if (!workspaceId || !record.saved?.length) return;
  store.card({
    turn_id: replyId,
    domain,
    title: "已生成的文件",
    status_badge: "执行中断",
    prepared_summary: "可核对已写入的文件。",
    dedupe_key: key(replyId, "interrupted-files"),
    card_state: "open",
    facets_json: JSON.stringify({
      artifacts: record.saved,
      execution: { workspace: workspaceId },
    }),
  });
}
export class LoomiRuns {
  private readonly active = new Map<string, Active>();
  private resolveDomain(input: ChatInput): LiteDomain {
    const db = this.store.db;
    if (input.focusedCardId) {
      const row = db.prepare("SELECT domain FROM work_cards WHERE card_id=?").get(input.focusedCardId) as
        | { domain?: string }
        | undefined;
      if (row?.domain === "personal" || row?.domain === "work") return row.domain;
    }
    if (input.workId) {
      const row = db.prepare("SELECT domain FROM work_items WHERE work_id=?").get(input.workId) as
        | { domain?: string }
        | undefined;
      if (row?.domain === "personal" || row?.domain === "work") return row.domain;
    }
    if (input.focusedTurnId) {
      const row = db.prepare("SELECT domain FROM agent_turns WHERE turn_id=?").get(input.focusedTurnId) as
        | { domain?: string }
        | undefined;
      if (row?.domain === "personal" || row?.domain === "work") return row.domain;
    }
    return input.domain ?? "work";
  }
  constructor(
    private rt: MainRuntime,
    private store: LoomLiteDb,
    private notify: () => void
  ) {
    const db = store.db;
    const pending = db
      .prepare(
        "SELECT turn_id,domain,execution_json FROM agent_turns WHERE role='user' AND json_extract(execution_json,'$.status')='running'"
      )
      .all();
    if (pending.length)
      store.tx(() => {
        for (const row of pending) {
          const record = JSON.parse(String(row.execution_json));
          if (record.replyId) continue;
          const replyId = randomUUID();
          insertTurn(
            db,
            replyId,
            row.domain as LiteDomain,
            "assistant_reply",
            ["上次执行中断，未自动重试。请先核对已完成的操作。", ...(record.receipts ?? [])].join("\n"),
            Date.now(),
            []
          );
          recoverFiles(store, replyId, row.domain as LiteDomain, record);
          db.prepare("UPDATE agent_turns SET execution_json=? WHERE turn_id=?").run(
            JSON.stringify({ ...record, saved: undefined, status: "interrupted", replyId }),
            row.turn_id
          );
        }
      });
  }
  list(popup = false) {
    return Array.from(this.active.values(), ({ state }) => ({ ...state })).filter(
      (s) => !popup || s.origin === "popup"
    );
  }
  pendingPrompts(popup = false): {
    permissions: PermissionRequestPayload[];
    elicitations: ElicitationRequestPayload[];
  } {
    const permissions: PermissionRequestPayload[] = [];
    const elicitations: ElicitationRequestPayload[] = [];
    for (const job of this.active.values()) {
      if (popup && job.state.origin !== "popup") continue;
      for (const req of job.permissions.values()) {
        if (this.rt.pendingPermissions.has(req.requestId)) permissions.push(req);
      }
      for (const req of job.elicitations.values()) {
        if (this.rt.pendingElicitations.has(req.requestId)) elicitations.push(req);
      }
    }
    return { permissions, elicitations };
  }
  isPopupSession(sessionId: string): boolean {
    for (const job of this.active.values()) {
      if (job.state.origin === "popup" && job.sessionId === sessionId) return true;
    }
    return false;
  }
  cancel(id?: string, popup = false) {
    for (const job of this.active.values())
      if ((!id || id === job.state.requestId) && (!popup || job.state.origin === "popup"))
        job.controller.abort();
  }
  run(input: ChatInput, popup: boolean, execute: (run: ForegroundRun) => Promise<string>): Promise<string> {
    const id = input.requestId ?? randomUUID(),
      origin = popup ? "popup" : "main",
      fingerprint = key(origin, input);
    const prior = this.active.get(id);
    if (prior) {
      check(prior.fingerprint === fingerprint, "请求标识已用于另一项操作");
      return prior.result;
    }
    const { rt, store } = this,
      db = store.db;
    const userId = "request:" + key(id),
      sessionId = loomiRunSessionId(rt, input, id),
      replyId = randomUUID();
    const done = db.prepare("SELECT execution_json FROM agent_turns WHERE turn_id=?").get(userId);
    if (done) {
      const record = JSON.parse(String(done.execution_json));
      check(record.fingerprint === fingerprint, "请求标识已用于另一项操作");
      check(record.replyId, "上一次执行中断，请先核对已完成的操作。");
      return Promise.resolve(String(record.replyId));
    }
    const replication = isLoomiReplication(sessionId);
    if (replication) {
      const active = Array.from(this.active.values()).find((item) => item.sessionId === sessionId);
      if (active) {
        active.queued = true;
        rt.sessionWorkflows.yieldQuestionForSteer(sessionId);
        const rerun = () => {
          if (rt.isQuitting) return Promise.reject(new Error("应用正在退出，已取消排队请求"));
          return this.run(input, popup, execute);
        };
        return active.result.then(rerun, rerun);
      }
    }
    const state: LiteExecution = {
      ...(replication ? { sessionId } : {}),
      requestId: id,
      origin,
      startedAt: Date.now(),
      label: t("rt.stage.preparing"),
      sequence: 0,
    };
    const controller = new AbortController(),
      signal = controller.signal;
    const update = (label: string, waiting = false) => {
      if (
        signal.aborted ||
        !this.active.has(id) ||
        (state.label === label && !!state.waitingForInput === waiting)
      )
        return;
      state.label = label;
      state.waitingForInput = waiting;
      state.sequence++;
      this.notify();
    };
    const receipts: string[] = [];
    const coverage: Record<string, ApiMaterialProgress> = Object.create(null);
    const metadata = {
      ...(replication ? { route: replicationRoute(input) } : {}),
      scope: undefined as string | undefined,
      workspace: undefined as string | undefined,
      coverage,
      saved: [] as LiteArtifactView[],
      requestId: id,
      fingerprint,
      attachments: input.attachments?.map(({ id, name }) => ({ id, name })),
      receipts,
    };
    const save = (status: string, replyId?: string) => {
      const checkpoint = replication
        ? "json_set(?,'$.activeGoal',json_extract(execution_json,'$.activeGoal'),'$.inputs',json_extract(execution_json,'$.inputs'))"
        : "?";
      db.prepare(`UPDATE agent_turns SET execution_json=${checkpoint} WHERE turn_id=?`).run(
        JSON.stringify({
          ...metadata,
          saved: status === "running" ? metadata.saved : undefined,
          status,
          replyId,
        }),
        userId
      );
    };
    let connected = false;
    let boundPoolSessionKey: string | null = null;
    const permissions = new Map<string, PermissionRequestPayload>();
    const elicitations = new Map<string, ElicitationRequestPayload>();
    const notifyWaitingIfHidden = (title: string, detail: string) => {
      if (!rt.cachedPreferences.notifications?.permissionNeededInBackground) return;
      const targetWin = popup ? rt.loomiPopup : rt.mainWindow;
      const visibleAndFocused = Boolean(
        targetWin && !targetWin.isDestroyed() && targetWin.isVisible() && targetWin.isFocused()
      );
      if (visibleAndFocused) return;
      showDesktopNotification(title, detail, () => rt.openLoomiTarget?.({}));
    };
    const run: ForegroundRun = {
      hasFollowup: () => Boolean(this.active.get(id)?.queued),
      connect: () => {
        signal.throwIfAborted();
        rt.activeTurns.set(sessionId, controller);
        rt.loomiStreams?.set(sessionId, auth);
        signal.addEventListener("abort", abort, { once: true });
        connected = true;
      },
      bindSession: (loomSessionKey: string) => {
        boundPoolSessionKey = loomSessionKey;
        rt.activeTurns.set(loomSessionKey, controller);
        rt.loomiStreams?.set(loomSessionKey, auth);
        const unbindEvent = bindPoolEventSession(rt, loomSessionKey, sessionId);
        return () => {
          unbindEvent();
          if (boundPoolSessionKey === loomSessionKey) boundPoolSessionKey = null;
          if (rt.activeTurns.get(loomSessionKey) === controller) {
            rt.activeTurns.delete(loomSessionKey);
          }
          rt.onComputerUseTurnEnded?.(loomSessionKey);
          if (rt.loomiStreams?.get(loomSessionKey) === auth) {
            rt.loomiStreams.delete(loomSessionKey);
          }
        };
      },
      id,
      userId,
      replyId,
      sessionId,
      signal,
      update,
      bind: (scope, workspace) => {
        metadata.scope = scope;
        metadata.workspace = workspace;
        save("running");
      },
      checkpoint: (p) => {
        coverage[p.toolCallId ?? p.sourceId] = p;
        if (db.isOpen && !signal.aborted) save("running");
      },
      receipt: (label) => {
        receipts.push(label);
        if (db.isOpen) save("running");
      },
      saved: (files) => {
        for (const file of files) {
          metadata.saved = metadata.saved.filter((old) => old.filePath !== file.filePath);
          metadata.saved.push(file);
        }
        if (db.isOpen) save("running");
      },
      finish: (reply) =>
        save(Object.values(coverage).some((p) => !p.complete) ? "partial" : "completed", reply),
    };
    const panel = surfaceProgress();
    const auth = (ev: StreamEvent) => {
      if (ev.type === "text_delta" && !permissions.size && !elicitations.size) {
        const label = panel(ev.text);
        if (label) update(label);
        return;
      }
      if (ev.type === "notice" && ev.severity === "warning") {
        update(ev.title, permissions.size > 0 || elicitations.size > 0);
      } else if (ev.type === "turn_stage") {
        const labels: Record<string, string> = {
          waiting_permission: "等待你的确认",
          connecting: "正在连接",
          tooling: "正在处理",
          thinking: "正在思考",
          responding: "正在整理结果",
          waiting_response: "正在核对",
          compacting: "正在整理上下文",
        };
        const waiting = ev.stage === "waiting_permission" || permissions.size > 0 || elicitations.size > 0;
        update(labels[ev.stage] ?? "正在处理", waiting);
      } else if (ev.type === "elicitation_request") {
        elicitations.set(ev.request.requestId, ev.request);
        update("等待补充信息", true);
        notifyWaitingIfHidden("Loomi 需要你补充信息", ev.request.title);
      } else if (ev.type === "elicitation_resolved") {
        elicitations.delete(ev.requestId);
        const stillWaiting = permissions.size > 0 || elicitations.size > 0;
        update(stillWaiting ? "等待你的确认" : "正在继续", stillWaiting);
      } else if (ev.type === "permission_request") {
        permissions.set(ev.request.requestId, ev.request);
        update("等待你的确认", true);
        notifyWaitingIfHidden("Loomi 需要你的确认", ev.request.title);
      } else if (ev.type === "permission_resolved") {
        permissions.delete(ev.requestId);
        const stillWaiting = permissions.size > 0 || elicitations.size > 0;
        update(stillWaiting ? "等待你的确认" : "正在继续", stillWaiting);
      }
    };
    const abort = () => {
      permissions.clear();
      elicitations.clear();
      clearTurnPermissions(rt, sessionId);
      if (boundPoolSessionKey) {
        clearTurnPermissions(rt, boundPoolSessionKey);
        void rt.liveSessions
          .get(boundPoolSessionKey)
          ?.client.cancel()
          .catch(() => {});
      }
      void rt.liveSessions
        .get(sessionId)
        ?.client.cancel()
        .catch(() => {});
    };
    const domain = this.resolveDomain(input);
    // Reserve before any side effect. Crashed or restored requests cannot replay a write.
    store.tx(() => {
      insertTurn(db, userId, domain, "user", input.text, state.startedAt, [], input.focusedCardId);
      save("running");
    });
    const result = Promise.resolve().then(async () => {
      try {
        signal.throwIfAborted();
        return await execute(run);
      } catch (error) {
        if (replication) rt.goalDriver?.onTurnSettled(sessionId, signal.aborted ? "cancelled" : "error");
        if (db.isOpen) {
          const seen = db.prepare("SELECT execution_json FROM agent_turns WHERE turn_id=?").get(userId);
          if (!seen || !JSON.parse(String(seen.execution_json)).replyId) {
            if (!connected && !receipts.length && !metadata.saved.length && !signal.aborted) {
              store.tx(() => {
                db.prepare("DELETE FROM agent_turns WHERE turn_id=?").run(userId);
              });
            } else {
              store.tx(() => {
                const interrupted = signal.aborted ? "已停止" : "执行未完成";
                insertTurn(
                  db,
                  replyId,
                  domain,
                  "assistant_reply",
                  [interrupted, ...receipts].join("\n"),
                  Date.now(),
                  []
                );
                recoverFiles(store, replyId, domain, metadata);
                save(signal.aborted ? "cancelled" : "failed", replyId);
              });
            }
          }
        }
        throw error;
      } finally {
        permissions.clear();
        elicitations.clear();
        if (connected) {
          signal.removeEventListener("abort", abort);
          clearTurnPermissions(rt, sessionId);
          await closeLiveSession(rt, sessionId).catch(() => {});
          const goal = replication ? rt.goalDriver?.getGoal(sessionId) : null;
          if (!goal?.replication || goal.status === "complete")
            rt.apiSessionApprovedPermissions.delete(sessionId);
          rt.activeTurns.delete(sessionId);
          rt.onComputerUseTurnEnded?.(sessionId);
          rt.loomiStreams?.delete(sessionId);
        }
        this.active.delete(id);
        if (replication) notifyLoomiReplication(rt, sessionId);
        this.notify();
      }
    });
    this.active.set(id, { state, sessionId, controller, fingerprint, result, permissions, elicitations });

    if (replication) notifyLoomiReplication(rt, sessionId);
    this.notify();
    return result;
  }
}
