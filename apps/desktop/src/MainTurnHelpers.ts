import { t } from "@veloom/shared/I18nRuntime.js";
import type { MessageRecord, PromptAttachment, StreamEvent, TurnInboxItem } from "@veloom/shared/Types.js";
import type { ApiChatTurnMessage } from "@veloom/acp-gateway";
import { buildApiChatHistory } from "./ChatImageHistory.js";
import { scopedHistory } from "./ConversationHistory.js";
import { syncLiveAcpSessionForPlanMode } from "./MainAcpConfig.js";
import type { MainRuntime } from "./MainRuntime.js";
import { getOrCreateTurnInbox, sendEvent } from "./MainRuntime.js";
import { TODO_WRITE_TOOL_NAME, parsePlanSlashCommand } from "./AgentWorkflowSchemas.js";
export { parsePlanSlashCommand, type PlanSlashParseResult } from "./AgentWorkflowSchemas.js";
import { applyGoalSlashCommand } from "./GoalDriverHelpers.js";
export { parseGoalSlashCommand, type GoalSlashParseResult } from "./GoalDriver.js";
import { assertApiProfileCredentialsAvailable } from "./PluginRuntimePrerequisites.js";
import { enrichPromptWithSessionReferences } from "./SessionReferenceService.js";
import { compactSessionHistory } from "./SettingsSystemIpc.js";
import { veloomLogger } from "./VeloomLogger.js";

export function formatTurnInboxItemsForStandaloneTurn(items: readonly TurnInboxItem[]): string {
  return items
    .map((item) =>
      item.text
        .replace(/^<system_reminder>\s*/i, "")
        .replace(/\s*<\/system_reminder>$/i, "")
        .trim()
    )
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Schedules draining any leftover `nextStep` steer/inject items (e.g. from ACP turns that
 * cannot consume mid-turn steers) or the next queued `nextTurn` follow-up after an active
 * turn settles cleanly. Runs asynchronously on the next microtask so the completed turn
 * fully releases `activeTurns` before the follow-up enters `executeChatTurn`.
 */
export function scheduleQueuedFollowupTurn(
  rt: MainRuntime,
  sessionId: string,
  runFollowup: (text: string) => Promise<{ ok: boolean; error?: string }>
): boolean {
  if (rt.isQuitting) return false;
  const inbox = rt.turnInboxes?.get(sessionId);
  if (!inbox) return false;
  if (inbox.hasNextStep) {
    const stepItems = inbox.claimStep();
    const combinedText = formatTurnInboxItemsForStandaloneTurn(stepItems).trim();
    if (stepItems.length > 0 && combinedText) {
      queueMicrotask(() => {
        if (rt.isQuitting || !rt.db.getSession(sessionId) || rt.activeTurns.has(sessionId)) {
          inbox.returnClaims(stepItems, "nextStep");
          return;
        }
        inbox.settleClaims();
        void runFollowup(combinedText).catch((error) => {
          veloomLogger.warn("turn-inbox", "自动执行未消费插话失败", { sessionId, error });
        });
      });
      return true;
    }
    if (stepItems.length > 0) inbox.settleClaims();
  }
  while (inbox.hasNextTurn) {
    const nextItem: TurnInboxItem | null = inbox.claimTurn();
    if (!nextItem) return false;
    if (nextItem.source === "goal-round" && rt.goalDriver && !rt.goalDriver.hasArmedGoal(sessionId)) {
      inbox.settleClaims();
      continue;
    }
    queueMicrotask(() => {
      if (rt.isQuitting || !rt.db.getSession(sessionId)) {
        inbox.returnClaims([nextItem], "nextTurn");
        return;
      }
      if (rt.activeTurns.has(sessionId)) {
        inbox.returnClaims([nextItem], "nextTurn");
        return;
      }
      if (nextItem.source === "goal-round" && rt.goalDriver && !rt.goalDriver.hasArmedGoal(sessionId)) {
        inbox.settleClaims();
        return;
      }
      inbox.settleClaims();
      void runFollowup(nextItem.text).catch((error) => {
        veloomLogger.warn("turn-inbox", "自动执行排队追问失败", { sessionId, itemId: nextItem.id, error });
      });
    });
    return true;
  }
  return false;
}

export function handlePlanSlashCommand(
  rt: MainRuntime,
  sessionId: string,
  text: string,
  hasAttachments: boolean,
  isRetry: boolean
): { handled: boolean; text: string; planSyncPromise?: Promise<void> } {
  if (isRetry) return { handled: false, text };
  const parsed = parsePlanSlashCommand(text);
  if (!parsed.matched) return { handled: false, text };
  if (!rt.db.getSession(sessionId)) return { handled: false, text };
  if (rt.sessionWorkflows) {
    rt.sessionWorkflows.setPlanMode(sessionId, parsed.enabled);
  } else {
    rt.db.setSessionPlanMode(sessionId, parsed.enabled);
  }
  const planSyncPromise = parsed.enabled
    ? syncLiveAcpSessionForPlanMode(rt, sessionId, true).catch(() => {})
    : undefined;
  const updatedSession = rt.db.getSession(sessionId);
  if (updatedSession) {
    sendEvent(rt, { type: "session_updated", sessionId, session: updatedSession });
  }
  if (!parsed.prompt && !hasAttachments) {
    return { handled: true, text: "", ...(planSyncPromise ? { planSyncPromise } : {}) };
  }
  return { handled: false, text: parsed.prompt, ...(planSyncPromise ? { planSyncPromise } : {}) };
}

export function handleGoalSlashCommand(
  rt: MainRuntime,
  sessionId: string,
  text: string,
  isRetry: boolean
): { handled: boolean; text: string } {
  if (!rt.goalDriver) return { handled: false, text };
  return applyGoalSlashCommand(
    {
      sessionExists: (sid) => Boolean(rt.db.getSession(sid)),
      getGoal: (sid) => rt.goalDriver.getGoal(sid),
      createGoal: (sid, obj, opts) => rt.goalDriver.createGoal(sid, obj, undefined, opts),
      pauseGoal: (sid) => rt.goalDriver.pauseGoal(sid),
      resumeGoal: (sid, opts) => rt.goalDriver.resumeGoal(sid, opts),
      clearGoal: (sid) => rt.goalDriver.clearGoal(sid),
      emitNotice: (severity, title, description) => {
        sendEvent(rt, { type: "notice", sessionId, severity, title, description });
      },
    },
    sessionId,
    text,
    isRetry
  );
}

export function handleTurnSlashCommands(
  rt: MainRuntime,
  sessionId: string,
  text: string,
  hasAttachments: boolean,
  isRetry: boolean
): { handled: boolean; text: string; planSyncPromise?: Promise<void> } {
  const plan = handlePlanSlashCommand(rt, sessionId, text, hasAttachments, isRetry);
  if (plan.handled || plan.text !== text || plan.planSyncPromise) return plan;
  return handleGoalSlashCommand(rt, sessionId, text, isRetry);
}

export function buildSessionReferenceContext(rt: MainRuntime, sessionId: string, text: string): string {
  if (!rt.db || !text.includes("veloom-session:")) return "";
  const enriched = enrichPromptWithSessionReferences(rt.db, text, sessionId, {
    isSubagentSession: (sid) => rt.subagents?.isSubagentSessionId(sid) ?? false,
  });
  return enriched.snapshots.join("\n\n");
}

export function handleTurnSettledAutomation(
  rt: MainRuntime,
  sessionId: string,
  outcome: "completed" | "cancelled" | "error",
  aborted: boolean,
  runFollowup: (text: string) => Promise<{ ok: boolean; error?: string }>
): boolean {
  if (outcome === "cancelled" || aborted) {
    rt.goalDriver?.onTurnSettled(sessionId, "cancelled");
    return false;
  }
  if (outcome !== "completed") {
    rt.goalDriver?.onTurnSettled(sessionId, outcome);
    return false;
  }
  const drainedFollowup = scheduleQueuedFollowupTurn(rt, sessionId, runFollowup);
  if (drainedFollowup) return true;
  return rt.goalDriver?.onTurnSettled(sessionId, "completed") ?? false;
}

export function recordTurnToolBatchStep(
  rt: MainRuntime,
  sessionId: string,
  calls: ReadonlyArray<{ id: string; name: string }>
): void {
  rt.sessionRecovery?.checkpointTurn(sessionId, {
    phase: "tool",
    activeToolCallIds: calls.map((call) => call.id),
    activeToolNames: calls.map((call) => call.name),
  });
  if (!calls.some((call) => call.name === TODO_WRITE_TOOL_NAME)) {
    const reminder = rt.sessionWorkflows?.recordWorkflowStep(sessionId);
    if (reminder) {
      getOrCreateTurnInbox(rt, sessionId).inject(reminder, "todo-reminder");
    }
  }
}

export function validateDirectProfileForTurn(
  profileId: string | null,
  profile: import("@veloom/shared/Types.js").ApiProviderProfile | null | undefined
): string | null {
  if (profileId !== null && !profile) {
    return `未找到已启用的 API 模型配置「${profileId}」，请到设置 → 模型与用量 → 直连 API中检查。`;
  }
  if (profile?.credentialsUnavailable) {
    try {
      assertApiProfileCredentialsAvailable(profile, "chat");
    } catch (credErr) {
      return credErr instanceof Error ? credErr.message : String(credErr);
    }
  }
  return null;
}

export function clearSessionTurnState(rt: MainRuntime, sessionId: string): void {
  rt.turnInboxes?.get(sessionId)?.clear();
  rt.turnInboxes?.delete(sessionId);
  rt.sessionRecovery?.dismiss(sessionId);
  rt.sessionWorkflows?.disposeSession(sessionId);
  rt.jobRegistry?.disposeSession(sessionId);
  rt.sidechatService?.disposeSession(sessionId);
  rt.subagents?.disposeSession(sessionId);
  rt.teamBoard?.disposeSession(sessionId);
  rt.goalDriver?.disposeSession(sessionId);
  rt.crossSessionGuard?.disposeSession(sessionId);
  rt.mcpLoadedTools?.delete(sessionId);
}

export async function recoverContextOverflowHistory(params: {
  rt: MainRuntime;
  sessionId: string;
  retry: boolean;
  prior: MessageRecord[];
  current: ApiChatTurnMessage;
  signal: AbortSignal;
  getAttachments: (msg: MessageRecord) => PromptAttachment[];
  imageAccess: Parameters<typeof buildApiChatHistory>[2];
  resolveMentions: Parameters<typeof buildApiChatHistory>[3];
  emitTurnEvent: (event: StreamEvent) => void;
}): Promise<ApiChatTurnMessage[]> {
  const {
    rt,
    sessionId,
    retry,
    prior,
    current,
    signal,
    getAttachments,
    imageAccess,
    resolveMentions,
    emitTurnEvent,
  } = params;
  sendEvent(rt, {
    type: "turn_stage",
    sessionId,
    stage: "waiting_response",
    label: t("rt.stage.autoCompactingOverflow"),
  });
  let compactedPrior = prior;
  let compactDetail = t("rt.turn.autoCompactTrimmed");
  if (!retry && prior.length >= 6) {
    const compacted = await compactSessionHistory(rt, sessionId, {
      allowActiveTurn: true,
      signal,
    }).catch(() => ({
      ok: false,
      compactedCount: 0,
    }));
    if (compacted.ok) {
      sendEvent(rt, { type: "session_compacted", sessionId });
      const latestList = rt.db.listMessages(sessionId);
      compactedPrior = scopedHistory(latestList.slice(0, -1), rt.db.historyScope?.(sessionId));
      compactDetail = t("rt.turn.autoCompactCount", { count: compacted.compactedCount });
    }
  }
  emitTurnEvent({
    type: "notice",
    sessionId,
    severity: "info",
    title: t("rt.turn.autoCompactTitle"),
    description: compactDetail,
  });
  const reducedHistory = await buildApiChatHistory(
    compactedPrior,
    getAttachments,
    imageAccess,
    resolveMentions,
    {
      maxMessages: 10,
      maxTotalChars: 20_000,
      maxOlderRefChars: 1_200,
    }
  );
  reducedHistory.push(current);
  return reducedHistory;
}
