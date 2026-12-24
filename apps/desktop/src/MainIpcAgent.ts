import type { TurnInboxSnapshot } from "@veloom/shared/Types.js";
import { getOrCreateTurnInbox, type MainRuntime } from "./MainRuntime.js";
import { executeChatTurn } from "./MainTurnExecution.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";

const EMPTY_SNAPSHOT: TurnInboxSnapshot = { nextStep: [], nextTurn: [] };

export function registerAgentIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");

  handle("veloom:agent:steer", (_event, sessionId: string, text: string) => {
    if (!rt.db.getSession(sessionId)) {
      return { ok: false, snapshot: EMPTY_SNAPSHOT, error: "会话不存在" };
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return {
        ok: false,
        snapshot: rt.turnInboxes.get(sessionId)?.snapshot() ?? EMPTY_SNAPSHOT,
        error: "插话内容不能为空",
      };
    }
    const inbox = getOrCreateTurnInbox(rt, sessionId);
    const item = inbox.steer(trimmed, "user");
    return { ok: true, item, snapshot: inbox.snapshot() };
  });

  handle("veloom:agent:queueFollowup", (_event, sessionId: string, text: string) => {
    if (!rt.db.getSession(sessionId)) {
      return { ok: false, snapshot: EMPTY_SNAPSHOT, error: "会话不存在" };
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return {
        ok: false,
        snapshot: rt.turnInboxes.get(sessionId)?.snapshot() ?? EMPTY_SNAPSHOT,
        error: "排队消息不能为空",
      };
    }
    const inbox = getOrCreateTurnInbox(rt, sessionId);
    const item = inbox.followup(trimmed, "user");
    return { ok: true, item, snapshot: inbox.snapshot() };
  });

  handle("veloom:agent:removeQueued", (_event, sessionId: string, itemId: string) => {
    const inbox = rt.turnInboxes.get(sessionId);
    if (!inbox) return { ok: true, removed: false, snapshot: EMPTY_SNAPSHOT };
    const removed = inbox.remove(itemId);
    return { ok: true, removed, snapshot: inbox.snapshot() };
  });

  handle("veloom:agent:clearQueue", (_event, sessionId: string) => {
    const inbox = rt.turnInboxes.get(sessionId);
    if (!inbox) return { ok: true, snapshot: EMPTY_SNAPSHOT };
    inbox.clear();
    return { ok: true, snapshot: inbox.snapshot() };
  });

  handle("veloom:agent:getQueue", (_event, sessionId: string) => {
    return rt.turnInboxes.get(sessionId)?.snapshot() ?? EMPTY_SNAPSHOT;
  });

  handle("veloom:agent:listInterrupted", () => rt.sessionRecovery.list());

  handle("veloom:agent:resumeInterrupted", async (_event, sessionId: string) => {
    return rt.sessionRecovery.resume(sessionId, (continuationPrompt) =>
      executeChatTurn(rt, sessionId, continuationPrompt)
    );
  });

  handle("veloom:agent:dismissInterrupted", (_event, sessionId: string) => {
    const dismissed = rt.sessionRecovery.dismiss(sessionId);
    return { ok: true, dismissed };
  });
}
