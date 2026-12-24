import { t } from "@veloom/shared/I18nRuntime.js";
import type { MessageRecord, PromptAttachment, StreamEvent, TurnInboxItem } from "@veloom/shared/Types.js";
import type { ApiChatTurnMessage } from "@veloom/acp-gateway";
import { buildApiChatHistory } from "./ChatImageHistory.js";
import { scopedHistory } from "./ConversationHistory.js";
import type { MainRuntime } from "./MainRuntime.js";
import { getOrCreateTurnInbox, sendEvent } from "./MainRuntime.js";
import { TODO_WRITE_TOOL_NAME, parsePlanSlashCommand } from "./AgentWorkflowSchemas.js";
export { parsePlanSlashCommand, type PlanSlashParseResult } from "./AgentWorkflowSchemas.js";
import { assertApiProfileCredentialsAvailable } from "./PluginRuntimePrerequisites.js";
import { compactSessionHistory } from "./SettingsSystemIpc.js";
import { veloomLogger } from "./VeloomLogger.js";

/**
 * Schedules draining the next queued `nextTurn` follow-up after an active turn settles cleanly.
 * Runs asynchronously on the next microtask so the completed turn fully releases `activeTurns`
 * before the queued follow-up enters `executeChatTurn`.
 */
export function scheduleQueuedFollowupTurn(
  rt: MainRuntime,
  sessionId: string,
  runFollowup: (text: string) => Promise<{ ok: boolean; error?: string }>
): boolean {
  if (rt.isQuitting) return false;
  const inbox = rt.turnInboxes?.get(sessionId);
  if (!inbox || !inbox.hasNextTurn) return false;
  const nextItem: TurnInboxItem | null = inbox.claimTurn();
  if (!nextItem) return false;
  queueMicrotask(() => {
    if (rt.isQuitting || !rt.db.getSession(sessionId)) {
      inbox.returnClaims([nextItem], "nextTurn");
      return;
    }
    if (rt.activeTurns.has(sessionId)) {
      inbox.returnClaims([nextItem], "nextTurn");
      return;
    }
    inbox.settleClaims();
    void runFollowup(nextItem.text).catch((error) => {
      veloomLogger.warn("turn-inbox", "自动执行排队追问失败", { sessionId, itemId: nextItem.id, error });
    });
  });
  return true;
}

export function handlePlanSlashCommand(
  rt: MainRuntime,
  sessionId: string,
  text: string,
  hasAttachments: boolean,
  isRetry: boolean
): { handled: boolean; text: string } {
  if (isRetry) return { handled: false, text };
  const parsed = parsePlanSlashCommand(text);
  if (!parsed.matched) return { handled: false, text };
  if (!rt.db.getSession(sessionId)) return { handled: false, text };
  if (rt.sessionWorkflows) {
    rt.sessionWorkflows.setPlanMode(sessionId, parsed.enabled);
  } else {
    rt.db.setSessionPlanMode(sessionId, parsed.enabled);
  }
  const updatedSession = rt.db.getSession(sessionId);
  if (updatedSession) {
    sendEvent(rt, { type: "session_updated", sessionId, session: updatedSession });
  }
  if (!parsed.prompt && !hasAttachments) {
    return { handled: true, text: "" };
  }
  return { handled: false, text: parsed.prompt };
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
