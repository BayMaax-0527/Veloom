import type {
  PlanReviewDecisionInput,
  TurnInboxSnapshot,
  UserQuestionSubmitInput,
} from "@veloom/shared/Types.js";
import { getOrCreateTurnInbox, sendEvent, type MainRuntime } from "./MainRuntime.js";
import { syncLiveAcpSessionForPlanMode } from "./MainAcpConfig.js";
import { registerAgentCollabIpc } from "./MainIpcAgentCollab.js";
import { registerAgentPowerIpc } from "./MainIpcAgentPower.js";
import { executeChatTurn } from "./MainTurnExecution.js";
import { scheduleQueuedFollowupTurn } from "./MainTurnHelpers.js";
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
    rt.jobRegistry?.resetWakeCounter(sessionId);
    rt.crossSessionGuard?.onHumanTurn(sessionId);
    const item = inbox.steer(trimmed, "user");
    if (!rt.activeTurns.has(sessionId)) {
      scheduleQueuedFollowupTurn(rt, sessionId, (followupText) =>
        executeChatTurn(rt, sessionId, followupText)
      );
    }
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
    rt.jobRegistry?.resetWakeCounter(sessionId);
    rt.crossSessionGuard?.onHumanTurn(sessionId);
    const item = inbox.followup(trimmed, "user");
    if (!rt.activeTurns.has(sessionId)) {
      scheduleQueuedFollowupTurn(rt, sessionId, (followupText) =>
        executeChatTurn(rt, sessionId, followupText)
      );
    }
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

  handle("veloom:agent:getWorkflowState", (_event, sessionId: string) => {
    return rt.sessionWorkflows.getSnapshot(sessionId);
  });

  handle("veloom:agent:listSessionStatuses", () => {
    return rt.sessionWorkflows.listStatuses();
  });

  handle("veloom:agent:markSessionSeen", (_event, sessionId: string) => {
    const status = rt.sessionWorkflows.markSessionSeen(sessionId);
    return { ok: true, status };
  });

  handle("veloom:agent:answerQuestion", (_event, sessionId: string, answer: UserQuestionSubmitInput) => {
    const res = rt.sessionWorkflows.answerQuestion(sessionId, answer);
    if (res.ok && res.deliveredMode === "followup" && !rt.activeTurns.has(sessionId)) {
      scheduleQueuedFollowupTurn(rt, sessionId, (followupText) =>
        executeChatTurn(rt, sessionId, followupText)
      );
    }
    return res;
  });

  handle("veloom:agent:setPlanMode", async (_event, sessionId: string, enabled: boolean) => {
    if (!rt.db.getSession(sessionId)) {
      return {
        ok: false,
        planMode: false,
        snapshot: rt.sessionWorkflows.getSnapshot(sessionId),
        error: "会话不存在",
      };
    }
    const snapshot = rt.sessionWorkflows.setPlanMode(sessionId, enabled);
    await syncLiveAcpSessionForPlanMode(rt, sessionId, snapshot.planMode);
    const updatedSession = rt.db.getSession(sessionId);
    if (updatedSession) {
      sendEvent(rt, { type: "session_updated", sessionId, session: updatedSession });
    }
    return { ok: true, planMode: snapshot.planMode, snapshot };
  });

  handle(
    "veloom:agent:resolvePlanReview",
    async (_event, sessionId: string, decision: PlanReviewDecisionInput) => {
      const res = rt.sessionWorkflows.resolvePlanReview(sessionId, decision);
      if (res.ok && decision.action === "approve") {
        await syncLiveAcpSessionForPlanMode(rt, sessionId, false);
        const updatedSession = rt.db.getSession(sessionId);
        if (updatedSession) {
          sendEvent(rt, { type: "session_updated", sessionId, session: updatedSession });
        }
      }
      return res;
    }
  );

  handle(
    "veloom:agent:resolveActionCard",
    (
      _event,
      sessionId: string,
      cardId: string,
      resolution: { status: "applied" | "dismissed"; actionId?: string }
    ) => {
      return rt.sessionWorkflows.resolveActionCard(sessionId, cardId, resolution);
    }
  );

  registerAgentPowerIpc(rt);
  registerAgentCollabIpc(rt);
}
