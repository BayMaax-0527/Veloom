import { t } from "@veloom/shared/I18nRuntime.js";
import type { MessageRecord, PromptAttachment, StreamEvent, TurnInboxItem } from "@veloom/shared/Types.js";
import type { ApiChatTurnMessage } from "@veloom/acp-gateway";
import { buildApiChatHistory } from "./ChatImageHistory.js";
import { scopedHistory } from "./ConversationHistory.js";
import type { MainRuntime } from "./MainRuntime.js";
import { sendEvent } from "./MainRuntime.js";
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

export function clearSessionTurnState(rt: MainRuntime, sessionId: string): void {
  rt.turnInboxes?.get(sessionId)?.clear();
  rt.turnInboxes?.delete(sessionId);
  rt.sessionRecovery?.dismiss(sessionId);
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
