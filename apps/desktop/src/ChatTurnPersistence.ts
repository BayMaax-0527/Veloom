import { inspectNativeSearchCapability } from "@veloom/acp-gateway/ApiNativeSearch.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import { extractLegacySummaryFromBlocks, sanitizeBlocksForPersistence } from "@veloom/shared/Timeline.js";
import type {
  ApiProviderProfile,
  PromptAttachment,
  ProviderId,
  TimelineBlock,
} from "@veloom/shared/Types.js";
import { appendCancelledNoticeBlock, FAILED_USER_TURN_BLOCK_ID } from "./ConversationHistory.js";
import type { MessageInput } from "./Database.js";
import { electronFetch, extractAcpPromptUsage, type MainRuntime, sendEvent } from "./MainRuntime.js";
import type { RetryTurn } from "./MainTurnExecution.js";
import { isSessionDeleting } from "./MainTurnHelpers.js";
import {
  evaluatePrivacySignals,
  isLocalOnlyModelEndpoint,
  isPrivacyModeEnabled,
} from "@veloom/shared/PrivacyRouting.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import { runApiAutoSessionTitleTask } from "./SessionAutoTitle.js";
import { hasSessionPrivacyTainted, resolveConfiguredPrivacyTarget } from "./TurnPrivacyRouter.js";

export function isLikelyNativeSlashCommand(
  rt: MainRuntime,
  sessionId: string,
  providerId: ProviderId,
  trimmed: string
): boolean {
  const slashCmd = /^\/([^\s/]+)/u.exec(trimmed)?.[1]?.toLowerCase();
  if (!slashCmd || slashCmd === "replicate" || slashCmd === "replay") return false;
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
  silentSteerInterrupt?: boolean;
  commitCancelled: () => void;
}) {
  const { rt, sessionId, providerId, rawBlocks, handoffNotice, silentSteerInterrupt, commitCancelled } =
    params;
  const skippedRecord = {
    id: "",
    sessionId,
    role: "assistant" as const,
    content: "",
    thought: "",
    toolCalls: [],
    blocks: [],
    providerId,
    createdAt: new Date().toISOString(),
  };
  if (isSessionDeleting(rt, sessionId)) {
    return skippedRecord;
  }
  let existing: ReturnType<MainRuntime["db"]["getSession"]> = null;
  try {
    existing = rt.db?.getSession?.(sessionId) ?? null;
  } catch {
    return skippedRecord;
  }
  if (!existing || existing.archived) {
    return skippedRecord;
  }
  const sanitized = sanitizeBlocksForPersistence(rawBlocks);
  const baseBlocks = handoffNotice ? [handoffNotice, ...sanitized] : sanitized;
  if (silentSteerInterrupt) {
    commitCancelled();
    if (baseBlocks.length === 0) return skippedRecord;
    const summary = extractLegacySummaryFromBlocks(baseBlocks);
    const saved = rt.db.addMessage({
      sessionId,
      role: "assistant",
      content: summary.content || "",
      thought: summary.thought,
      toolCalls: summary.toolCalls,
      blocks: baseBlocks,
      providerId,
    });
    sendEvent(rt, { type: "turn_completed", sessionId, stopReason: "cancelled", message: saved });
    return saved;
  }
  const persistedBlocks = appendCancelledNoticeBlock(baseBlocks);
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
  retry: RetryTurn | undefined,
  originalProviderId: ProviderId,
  assistant: MessageInput,
  stopReason: string,
  acpSessionId?: string,
  intermediate?: MessageInput[]
) {
  if (!retry) return rt.db.addMessage(assistant);
  if (signal.aborted || stopReason === "cancelled") {
    throw new Error(
      retry.appendToExistingAnchor ? "已停止生成，可在当前分支直接重试" : "已停止重新生成，原对话仍可继续使用"
    );
  }
  if (!assistant.content.trim() && !assistant.toolCalls?.some((tool) => tool.status === "completed")) {
    throw new Error(retry.appendToExistingAnchor ? "此次分支重答没有有效回复" : "此次重新生成没有有效回复");
  }
  const saved = rt.db.replaceTurnFrom({
    expectedIds: retry.messages.map((message) => message.id),
    appendToExistingAnchor: retry.appendToExistingAnchor,
    intermediate,
    onIntermediateSaved: (messages) => {
      const reference = rt.db.getSession(sessionId)?.loomReferenceEnabled;
      for (const [index, message] of messages.entries()) {
        if (message.role !== "user") continue;
        const previous = messages[index - 1];
        if (reference) rt.loomCore?.conversationSaved?.(sessionId, message.id);
        sendEvent(rt, {
          type: "turn_steer_committed",
          sessionId,
          ...(previous?.role === "assistant" ? { assistantMessage: previous } : {}),
          userMessage: message,
          providerId: message.providerId ?? originalProviderId,
          startedAt: Date.now(),
        });
      }
    },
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
    onUserMessageReplaced: (oldId, newId) => {
      rt.goalDriver?.rebindReplicationMessageId?.(sessionId, oldId, newId);
    },
  });
  if (retry.targetOverride) {
    const updated = rt.db.getSession(sessionId);
    if (updated) sendEvent(rt, { type: "session_updated", sessionId, session: updated });
  }
  return saved;
}

export { type DirectUsageTotals, recordDirectTurnUsage } from "./DirectUsageCounter.js";

export function markUserTurnMessageFailed(
  rt: MainRuntime,
  sessionId: string,
  savedUserMessageId: string | null,
  errorMessage: string,
  notifyLoom: boolean,
  markers: TimelineBlock[] = []
): void {
  if (!savedUserMessageId) return;
  try {
    if (!rt.db?.getSession?.(sessionId)) return;
    rt.db.markMessageBlocks(savedUserMessageId, [
      ...markers,
      {
        id: FAILED_USER_TURN_BLOCK_ID,
        type: "notice",
        severity: "warning",
        title: t("rt.turn.failedTitle"),
        description: errorMessage.slice(0, 240),
      },
    ]);
  } catch {
    return;
  }
  if (notifyLoom) {
    void rt.loomCore?.sourceChanged?.("chat", sessionId);
  }
}

export function recordAcpTurnUsage(
  rt: MainRuntime,
  params: {
    sessionId: string;
    projectId: string;
    providerId: ProviderId;
    modelId: string | null;
    result: Parameters<typeof extractAcpPromptUsage>[0];
    lastTurnUsage: Parameters<typeof extractAcpPromptUsage>[1];
    acpSessionId: string | null;
    startedAt: number;
  }
): void {
  try {
    if (!rt.db?.getSession?.(params.sessionId)) return;
    const extracted = extractAcpPromptUsage(params.result, params.lastTurnUsage);
    rt.db.recordUsageEvent({
      sessionId: params.sessionId,
      projectId: params.projectId,
      source: "chat",
      providerId: params.providerId,
      modelId: params.modelId,
      ...extracted,
      costAmount: params.acpSessionId ? extracted.costAmount : null,
      cumulativeCostSessionId: params.acpSessionId,
      durationMs: Date.now() - params.startedAt,
    });
  } catch {
    // ignore ledger write failure
  }
}

export function shouldAutoCompactDirectTurn(
  rt: MainRuntime,
  brief: boolean,
  totals: { maxContextUsed: number; maxContextSize: number }
): boolean {
  return Boolean(
    !brief &&
      rt.cachedPreferences.agent?.autoCompactEnabled &&
      totals.maxContextSize > 0 &&
      (totals.maxContextUsed / totals.maxContextSize) * 100 >=
        (rt.cachedPreferences.agent?.autoCompactThresholdPercent ?? 80)
  );
}

export function maybeScheduleFirstReplyAutoTitle(
  rt: MainRuntime,
  params: {
    brief: boolean;
    retry: boolean;
    priorLength: number;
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
  if (
    params.brief ||
    params.retry ||
    params.priorLength !== 0 ||
    !rt.autoTitleEligibleSessions.has(params.sessionId) ||
    process.env.VELOOM_SMOKE_TEST === "1" ||
    (params.userText.length === 0 && params.assistantText.trim().length === 0)
  ) {
    return;
  }
  scheduleApiAutoTitleTask(rt, params);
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
  const { sessionId, projectId, attachments } = params;
  let { providerId, modelId, profile, userText, assistantText } = params;
  const privacyEnabled = isPrivacyModeEnabled(rt.cachedPreferences);
  const privacyTriggered =
    privacyEnabled &&
    (hasSessionPrivacyTainted(rt, sessionId) ||
      evaluatePrivacySignals({ texts: [userText, assistantText] }).isPrivate);

  const hasLightRoute = Boolean(rt.cachedPreferences.modelRouting?.lightProfileId?.trim());
  const isLocalCurrent = isLocalOnlyModelEndpoint(profile.baseUrl);
  if ((privacyTriggered && !isLocalCurrent) || hasLightRoute) {
    if (typeof rt.configStore?.listApiProfiles === "function") {
      void rt.configStore
        .listApiProfiles()
        .then(async (allProfiles) => {
          const { resolveConfiguredLightModelTarget } = await import("./ModelFailoverRouter.js");
          let targetProfile = profile;
          let targetProviderId = providerId;
          let targetModelId = modelId;
          let titleShield: ReturnType<typeof createReversiblePiiShield> | null = null;
          let pickedLocalPrivacy = false;
          if (privacyTriggered && !isLocalCurrent) {
            const resolved = resolveConfiguredPrivacyTarget({
              prefs: rt.cachedPreferences,
              scope: "chat",
              profiles: allProfiles,
            });
            if (resolved.target?.profile && isLocalOnlyModelEndpoint(resolved.target.profile.baseUrl)) {
              targetProfile = resolved.target.profile;
              targetProviderId = resolved.target.providerId;
              targetModelId = resolved.target.modelId;
              pickedLocalPrivacy = true;
            }
          }
          if (!pickedLocalPrivacy && hasLightRoute) {
            const light = resolveConfiguredLightModelTarget({
              primaryProfile: profile,
              allProfiles,
              routing: rt.cachedPreferences.modelRouting,
              requireLocal: isLocalCurrent,
            });
            if (light) {
              targetProfile = light.profile;
              targetProviderId = `api:${light.profile.id}`;
              targetModelId = light.modelId;
            }
          }
          if (privacyTriggered && !isLocalOnlyModelEndpoint(targetProfile.baseUrl)) {
            titleShield = createReversiblePiiShield();
            userText = titleShield.mask(userText).text;
            assistantText = titleShield.mask(assistantText).text;
          }
          return runApiAutoSessionTitleTask(
            {
              autoTitleEligibleSessions: rt.autoTitleEligibleSessions,
              getSession: (id) => rt.db.getSession(id),
              renameSession: (id, nextTitle) =>
                rt.db.renameSession(id, titleShield ? titleShield.unmask(nextTitle) : nextTitle),
              emitSessionUpdated: (id, updated) =>
                sendEvent(rt, { type: "session_updated", sessionId: id, session: updated }),
              recordUsage: (usage, durationMs) => {
                const total = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
                if (total <= 0) return;
                rt.db.recordUsageEvent({
                  sessionId,
                  projectId,
                  source: "chat",
                  providerId: targetProviderId,
                  modelId: targetModelId,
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
              profile: targetProfile,
              modelId: targetModelId,
              providerId: targetProviderId,
              userText,
              assistantText,
              attachments: privacyTriggered ? [] : attachments,
              customInstructions: rt.cachedPreferences.agent?.customInstructions ?? null,
            }
          );
        })
        .catch(() => {});
      return;
    }
  }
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
