import type { RetryTurn } from "./MainTurnExecution.js";
import type { MessageInput } from "./Database.js";
import type {
  ApiProviderProfile,
  PromptAttachment,
  ProviderId,
  TimelineBlock,
} from "@veloom/shared/Types.js";
import { inspectNativeSearchCapability } from "../../../packages/acp-gateway/src/ApiNativeSearch.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import { extractLegacySummaryFromBlocks, sanitizeBlocksForPersistence } from "@veloom/shared/Timeline.js";
import { appendCancelledNoticeBlock } from "./ConversationHistory.js";
import { electronFetch, sendEvent, type MainRuntime } from "./MainRuntime.js";
import { runApiAutoSessionTitleTask } from "./SessionAutoTitle.js";

export function isLikelyNativeSlashCommand(
  rt: MainRuntime,
  sessionId: string,
  providerId: ProviderId,
  trimmed: string
): boolean {
  const slashCmd = /^\/([^\s/]+)/u.exec(trimmed)?.[1]?.toLowerCase();
  if (!slashCmd) return false;
  if (rt.liveSessions.get(sessionId)?.nativeCommands.has(slashCmd)) return true;
  const cachedCmds = rt.providerConfigCache?.anyState?.(providerId)?.commands;
  return Boolean(cachedCmds?.some((c) => c.name.trim().replace(/^\/+/, "").toLowerCase() === slashCmd));
}

export function briefForcedSearchError(profile: ApiProviderProfile, modelId: string | null): string | null {
  const effectiveModelId = modelId || profile.defaultModel || profile.models[0] || "";
  if (!effectiveModelId) return null;
  const cap = inspectNativeSearchCapability({ profile, modelId: effectiveModelId });
  return cap.forcedByModel && !cap.canDisableSearch
    ? `当前模型「${effectiveModelId}」在服务端强制联网且无法关闭搜索，已阻止发送私有简报。`
    : null;
}

export function saveCancelledAssistant(params: {
  rt: MainRuntime;
  sessionId: string;
  providerId: ProviderId;
  rawBlocks: TimelineBlock[];
  handoffNotice?: TimelineBlock;
  commitCancelled: () => void;
}) {
  const { rt, sessionId, providerId, rawBlocks, handoffNotice, commitCancelled } = params;
  const sanitized = sanitizeBlocksForPersistence(rawBlocks);
  const persistedBlocks = appendCancelledNoticeBlock(
    handoffNotice ? [handoffNotice, ...sanitized] : sanitized
  );
  const summary = extractLegacySummaryFromBlocks(persistedBlocks);
  commitCancelled();
  const saved = rt.db.addMessage({
    sessionId,
    role: "assistant",
    content: summary.content || t("rt.turn.cancelledBody"),
    thought: summary.thought,
    toolCalls: summary.toolCalls,
    blocks: persistedBlocks,
    providerId,
  });
  sendEvent(rt, { type: "turn_completed", sessionId, stopReason: "cancelled", message: saved });
  return saved;
}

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

export interface DirectUsageTotals {
  tokensReported: boolean;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedTokens: number;
  totalTokens: number;
  maxContextUsed: number;
  maxContextSize: number;
  costAmount: number;
  costCurrency: string | null;
  searchCount: number;
}

export function recordDirectTurnUsage(
  rt: MainRuntime,
  params: {
    sessionId: string;
    projectId: string;
    providerId: ProviderId;
    modelId: string | null;
    startedAt: number;
    totals: DirectUsageTotals;
  }
): void {
  const { totals } = params;
  if (
    !totals.tokensReported &&
    totals.inputTokens === 0 &&
    totals.outputTokens === 0 &&
    totals.totalTokens === 0
  ) {
    return;
  }
  try {
    rt.db.recordUsageEvent({
      sessionId: params.sessionId,
      projectId: params.projectId,
      source: "chat",
      providerId: params.providerId,
      modelId: params.modelId,
      tokensReported: totals.tokensReported,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      thoughtTokens: totals.thoughtTokens,
      cachedTokens: totals.cachedTokens,
      totalTokens: totals.totalTokens,
      contextUsed: totals.maxContextUsed,
      contextSize: totals.maxContextSize,
      costAmount: totals.costAmount > 0 ? totals.costAmount : null,
      costCurrency: totals.costCurrency,
      searchCount: totals.searchCount,
      durationMs: Date.now() - params.startedAt,
    });
  } catch {
    // ignore ledger write failure
  }
}

export function scheduleApiAutoTitleTask(
  rt: MainRuntime,
  params: {
    sessionId: string;
    projectId: string;
    providerId: ProviderId;
    modelId: string | null;
    profile: ApiProviderProfile;
    userText: string;
    assistantText: string;
    attachments: PromptAttachment[];
  }
): void {
  const { sessionId, projectId, providerId, modelId, profile, userText, assistantText, attachments } = params;
  void runApiAutoSessionTitleTask(
    {
      autoTitleEligibleSessions: rt.autoTitleEligibleSessions,
      getSession: (id) => rt.db.getSession(id),
      renameSession: (id, nextTitle) => rt.db.renameSession(id, nextTitle),
      emitSessionUpdated: (id, updated) =>
        sendEvent(rt, { type: "session_updated", sessionId: id, session: updated }),
      recordUsage: (usage, durationMs) => {
        const total = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
        if (total <= 0) return;
        rt.db.recordUsageEvent({
          sessionId,
          projectId,
          source: "chat",
          providerId,
          modelId,
          tokensReported: true,
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
          thoughtTokens: usage.thoughtTokens ?? 0,
          cachedTokens: usage.cachedTokens ?? 0,
          totalTokens: total,
          contextUsed: usage.used ?? total,
          contextSize: usage.size ?? 0,
          costAmount: usage.cost?.amount ?? null,
          costCurrency: usage.cost?.currency ?? null,
          durationMs,
        });
      },
      parentSignal: rt.extensionConnections.signal,
      fetchImpl: electronFetch,
    },
    {
      sessionId,
      profile,
      modelId,
      providerId,
      userText,
      assistantText,
      attachments,
      customInstructions: rt.cachedPreferences.agent?.customInstructions ?? null,
    }
  );
}
