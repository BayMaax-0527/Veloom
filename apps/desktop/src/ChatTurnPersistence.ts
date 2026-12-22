import type { RetryTurn } from "./MainTurnExecution.js";
import type { MessageInput } from "./Database.js";
import type { ProviderId } from "@veloom/shared/Types.js";
import { sendEvent, type MainRuntime } from "./MainRuntime.js";
export function saveTurnAssistant(
  rt: MainRuntime,
  sessionId: string,
  signal: AbortSignal,
  user: MessageInput,
  savedUserMessageId: string | null,
  retry: RetryTurn | undefined,
  originalProviderId: ProviderId,
  assistant: MessageInput,
  stopReason: string,
  acpSessionId?: string
) {
  if (!retry) return rt.db.addMessage(assistant);
  if (retry.appendToExistingAnchor) {
    if (signal.aborted || stopReason === "cancelled") {
      throw new Error("已停止生成，可在当前分支直接重试");
    }
    if (!assistant.content.trim() && !assistant.toolCalls?.some((tool) => tool.status === "completed")) {
      throw new Error("此次分支重答没有有效回复");
    }
    if (savedUserMessageId) {
      rt.db.markMessageBlocks(savedUserMessageId, []);
    }
    const saved = rt.db.addMessage(assistant);
    if (acpSessionId) rt.db.updateSessionAcpId(sessionId, acpSessionId);
    return saved;
  }
  if (signal.aborted || stopReason === "cancelled") throw new Error("已停止重新生成，原对话仍可继续使用");
  if (!assistant.content.trim() && !assistant.toolCalls?.some((tool) => tool.status === "completed")) {
    throw new Error("此次重新生成没有有效回复");
  }
  const saved = rt.db.replaceTurnFrom({
    expectedIds: retry.messages.map((message) => message.id),
    fromIndex: retry.fromIndex,
    expectedProviderId: originalProviderId,
    nextSessionConfig: retry.targetOverride
      ? {
          providerId: retry.targetOverride.providerId,
          modelId: retry.targetOverride.modelId,
          thoughtLevel: retry.targetOverride.thoughtLevel ?? null,
          modeId: retry.targetOverride.modeId ?? null,
        }
      : undefined,
    user,
    assistant,
    acpSessionId,
    onBackupSessionCreated: retry.onBackupSessionCreated,
  });
  if (retry.targetOverride) {
    const updated = rt.db.getSession(sessionId);
    if (updated) sendEvent(rt, { type: "session_updated", sessionId, session: updated });
  }
  return saved;
}
