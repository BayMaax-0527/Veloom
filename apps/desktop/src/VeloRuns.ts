import { randomUUID } from "node:crypto";
import { dialog } from "electron";
import { check, key } from "@veloom/context-loom/core/Contracts";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { insertTurn } from "@veloom/context-loom/lite/LoomWork";
import type { ApiMaterialProgress } from "@veloom/acp-gateway";
import type { LiteDomain, LiteExecution, LiteRequest, LiteArtifactView } from "@veloom/shared/LoomLite.js";
import type { StreamEvent } from "@veloom/shared/Types.js";
import type { MainRuntime } from "./MainRuntime.js";
import { clearTurnPermissions, closeLiveSession } from "./MainRuntime.js";
export type ChatInput = Extract<LiteRequest, { op: "chat" }>;
export interface ForegroundRun {
  id: string;
  userId: string;
  replyId: string;
  sessionId: string;
  signal: AbortSignal;
  connect: () => void;
  update: (label: string, waiting?: boolean) => void;
  receipt: (label: string) => void;
  saved: (files: LiteArtifactView[]) => void;
  bind: (scope: string, workspace: string) => void;
  checkpoint: (progress: ApiMaterialProgress) => void;
  finish: (replyId: string) => void;
}
type Active = {
  state: LiteExecution;
  controller: AbortController;
  fingerprint: string;
  result: Promise<string>;
};
// Interrupted results are local, read-only receipts. They carry neither a
// reusable model grant nor a delivery authorization. Opening rechecks the digest.
function recoverFiles(
  store: LoomLiteDb,
  replyId: string,
  domain: LiteDomain,
  record: { workspace?: string; saved?: LiteArtifactView[] }
) {
  if (!record.workspace?.startsWith("velo:") || !record.saved?.length) return;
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
      execution: { workspace: record.workspace.slice(5) },
    }),
  });
}
export class VeloRuns {
  private readonly active = new Map<string, Active>();
  private dialogQueue: Promise<void> = Promise.resolve();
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
  cancel(id?: string, popup = false) {
    for (const job of this.active.values())
      if ((!id || id === job.state.requestId) && (!popup || job.state.origin === "popup"))
        job.controller.abort();
  }
  run(input: ChatInput, popup: boolean, execute: (run: ForegroundRun) => Promise<string>) {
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
      sessionId = "velo:" + id,
      replyId = randomUUID();
    const done = db.prepare("SELECT execution_json FROM agent_turns WHERE turn_id=?").get(userId);
    if (done) {
      const record = JSON.parse(String(done.execution_json));
      check(record.fingerprint === fingerprint, "请求标识已用于另一项操作");
      check(record.replyId, "上一次执行中断，请先核对已完成的操作。");
      return Promise.resolve(String(record.replyId));
    }
    const state: LiteExecution = {
      requestId: id,
      origin,
      startedAt: Date.now(),
      label: "正在准备",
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
      db.prepare("UPDATE agent_turns SET execution_json=? WHERE turn_id=?").run(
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
    const run: ForegroundRun = {
      connect: () => {
        signal.throwIfAborted();
        rt.activeTurns.set(sessionId, controller);
        rt.veloStreams?.set(sessionId, auth);
        signal.addEventListener("abort", abort, { once: true });
        connected = true;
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
    const auth = (ev: StreamEvent) => {
      if (ev.type === "turn_stage") {
        const labels: Record<string, string> = {
          waiting_permission: "等待确认",
          connecting: "正在连接",
          tooling: "正在处理",
          thinking: "正在思考",
          responding: "正在整理结果",
          waiting_response: "正在核对",
          compacting: "正在整理上下文",
        };
        update(labels[ev.stage] ?? "正在处理");
      } else if (ev.type === "elicitation_request") update("等待在主窗填写", true);
      else if (ev.type === "elicitation_resolved") update("正在继续");
      else if (ev.type === "permission_request") {
        update("等待你的确认");
        const p = ev.request;
        this.dialogQueue = this.dialogQueue
          .then(async () => {
            const pending = rt.pendingPermissions.get(p.requestId);
            if (!pending || pending.sessionId !== sessionId) return;
            const usingPopup = Boolean(
              popup && rt.veloPopup && !rt.veloPopup.isDestroyed() && rt.veloPopup.isVisible()
            );
            const owner = usingPopup ? rt.veloPopup : rt.mainWindow;
            const allowed = p.options.find((o) => o.kind === "allow_once");
            let choice: string | null = null;
            const prevPicking = rt.pickingVeloFile;
            if (usingPopup) rt.pickingVeloFile = true;
            try {
              if (allowed && owner && !owner.isDestroyed() && owner.isVisible() && !signal.aborted) {
                const answer = await dialog.showMessageBox(owner, {
                  message: p.title,
                  detail: p.summary,
                  buttons: ["拒绝", "仅允许本次"],
                  cancelId: 0,
                  defaultId: 0,
                  noLink: true,
                  type: "question",
                  signal,
                });
                if (answer.response === 1 && !signal.aborted && !owner.isDestroyed())
                  choice = allowed.optionId;
              }
            } catch {
              /* Window closed before the decision. */
            } finally {
              if (usingPopup) rt.pickingVeloFile = prevPicking;
            }
            if (rt.pendingPermissions.get(p.requestId) === pending) {
              rt.pendingPermissions.delete(p.requestId);
              pending.resolve(choice);
            }
          })
          .catch(() => {});
      }
    };
    const abort = () => {
      clearTurnPermissions(rt, sessionId);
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
        if (connected) {
          signal.removeEventListener("abort", abort);
          clearTurnPermissions(rt, sessionId);
          await closeLiveSession(rt, sessionId).catch(() => {});
          rt.apiSessionApprovedPermissions.delete(sessionId);
          rt.activeTurns.delete(sessionId);
          rt.veloStreams?.delete(sessionId);
        }
        this.active.delete(id);
        this.notify();
      }
    });
    this.active.set(id, { state, controller, fingerprint, result });

    this.notify();
    return result;
  }
}
