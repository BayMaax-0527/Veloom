import { markCliAuthNeedsLogin } from "@veloom/acp-gateway";
import type { DocumentScope } from "@veloom/shared/DocumentReader.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import { extractLegacySummaryFromBlocks, sanitizeBlocksForPersistence } from "@veloom/shared/Timeline.js";
import { checkTurnCompletion, IncompleteTurnError } from "@veloom/shared/TurnCompletion.js";
import type {
  MessageRecord,
  ProjectRecord,
  PromptAttachment,
  SessionRecord,
  TimelineBlock,
} from "@veloom/shared/Types.js";
import { extractAcpPromptUsage } from "./AcpPromptUsage.js";
import {
  createAcpActiveSteerHandler,
  createConcurrentPromptTracker,
  dispatchPendingAcpSteers,
} from "./AcpTurnSteer.js";
import type { prepareHandoff } from "./ChatHandoff.js";
import type { restoreChatImageAttachments } from "./ChatImageHistory.js";
import type { ChatMatterReferences, MatterDestination } from "./ChatMatterReferences.js";
import {
  recordAcpTurnUsage,
  saveCancelledAssistant,
  shouldAutoCompactDirectTurn,
} from "./ChatTurnPersistence.js";
import { invalidateCoreAcpProviderCache } from "./CoreAcpCache.js";
import type { MessageInput } from "./Database.js";
const isLoomiSessionId = (id: string): boolean => id.startsWith("loomi-scope:") || id.startsWith("loomi:");
import { notifyCompletedReply } from "./LoomNotification.js";
import { ensureLiveSession } from "./MainAcpSession.js";
import { closeLiveSession, type LiveSessionEntry, type MainRuntime, sendEvent } from "./MainRuntime.js";
import type { RetryTurn } from "./MainTurnExecution.js";
import {
  buildInterruptedErrorBlocks,
  buildSessionReferenceContext,
  emitTurnErrorIfSessionPresent,
  isCliAuthFailureMessage,
} from "./MainTurnHelpers.js";
import { sendAppNavigate } from "./MainWindow.js";
import { executeNative } from "./SharedTurn.js";
import { createTurnCheckpointRecorder } from "./TurnCheckpointService.js";

export interface RunAcpTurnBranchParams {
  rt: MainRuntime;
  sessionId: string;
  project: ProjectRecord;
  sess: SessionRecord;
  trimmed: string;
  selectedSkillId?: string;
  signal: AbortSignal;
  retry?: RetryTurn;
  handoff: Awaited<ReturnType<typeof prepareHandoff>>;
  getHandoffNotice: () => TimelineBlock | undefined;
  consumeHandoffNotice: () => void;
  destination?: MatterDestination;
  safeAttachments: PromptAttachment[];
  matters?: ChatMatterReferences;
  prior: MessageRecord[];
  sessionAuthorizedPaths: Set<string>;
  documentScopes: ReadonlyMap<string, DocumentScope>;
  imageAccess: Parameters<typeof restoreChatImageAttachments>[1];
  resolveMentions: (
    attachments: PromptAttachment[],
    isRetry: boolean,
    strict?: boolean
  ) => Promise<PromptAttachment[]>;
  turnStartedAt: number;
  turnId?: string;
  anchorMessageId?: string | null;
  enablePiiShield?: boolean;
  blockRawCloudImages?: boolean;
  access?: TaskAccess;
  privacyTargetOverride?: RetryTurn["targetOverride"];
  onUserMessageSaved: (id: string) => void;
  saveAssistant: (assistant: MessageInput, stopReason: string, acpSessionId?: string) => MessageRecord;
  markSavedUserTurnFailed: (errorMessage: string) => void;
}

export async function runAcpTurnBranch(params: RunAcpTurnBranchParams): Promise<{
  ok: boolean;
  error?: string;
  outcome?: "completed" | "cancelled" | "error";
  forceCloseLiveSession?: boolean;
  shouldAutoCompact?: boolean;
}> {
  const {
    rt,
    sessionId,
    project,
    sess,
    trimmed,
    signal,
    retry,
    handoff,
    getHandoffNotice,
    consumeHandoffNotice,
    destination,
    safeAttachments,
    matters,
    prior,
    sessionAuthorizedPaths,
    documentScopes,
    imageAccess,
    resolveMentions,
    turnStartedAt,
    turnId,
    anchorMessageId,
    enablePiiShield,
    blockRawCloudImages,
    access,
    privacyTargetOverride,
    onUserMessageSaved,
    saveAssistant,
    markSavedUserTurnFailed,
  } = params;

  const prevPlanMode = rt.sessionWorkflows?.getPlanMode(sessionId) ?? false;
  const forcedReadOnlyPlan = Boolean(access?.readOnly && !prevPlanMode);
  if (forcedReadOnlyPlan) {
    rt.sessionWorkflows?.setPlanMode(sessionId, true);
  }

  let entry: LiveSessionEntry | null = null;
  try {
    const effectiveAcpOverride = privacyTargetOverride ?? retry?.targetOverride;
    if ((handoff.needFreshAcpSession || Boolean(privacyTargetOverride)) && rt.liveSessions.has(sessionId)) {
      await closeLiveSession(rt, sessionId);
    }
    entry = await ensureLiveSession(
      rt,
      sessionId,
      true,
      Boolean(retry || privacyTargetOverride),
      signal,
      undefined,
      effectiveAcpOverride
    );
    entry.activeTaskAccess = access;
    entry.activePlanMode =
      !isLoomiSessionId(sessionId) &&
      Boolean(access?.readOnly || rt.sessionWorkflows?.getPlanMode(sessionId));
    const verifyAcp = destination?.bindAcp(entry);
    signal.throwIfAborted();
    if (handoff.notice && handoff.restrictsHistory) {
      handoff.commit({ model: sess.modelId || entry.configState?.currentModelId || null });
    }
    rt.sessionRecovery?.checkpointTurn(sessionId, { phase: "acp" });
    const sessionRefCtx = buildSessionReferenceContext(rt, sessionId, trimmed);
    const concurrentPrompts = createConcurrentPromptTracker();
    entry.activeCheckpointRecorder =
      !sessionId.startsWith("loomi:") &&
      !sessionId.startsWith("loomi-scope:") &&
      rt.dataDir &&
      typeof rt.db?.getRawDatabase === "function"
        ? createTurnCheckpointRecorder({
            db: rt.db.getRawDatabase(),
            dataDir: rt.dataDir,
            sessionId,
            turnId: turnId ?? `acp-${turnStartedAt}`,
            anchorMessageId: anchorMessageId ?? null,
          })
        : undefined;
    entry.activeSteerHandler = createAcpActiveSteerHandler({
      rt,
      sessionId,
      projectId: project.id,
      projectRoot: project.path,
      entry,
      loomReferenceEnabled: Boolean(sess.loomReferenceEnabled),
      isRetry: Boolean(retry),
      signal,
      handoffNotice: getHandoffNotice(),
      consumeHandoffNotice,
      imageAccess,
      resolveMentions,
      sessionAuthorizedPaths,
      onUserMessageSaved,
      concurrentTracker: concurrentPrompts,
    });
    const result = await executeNative({
      materialHistory: handoff.materialHistory,
      rt,
      sessionId,
      project,
      trimmed,
      selectedSkillId: params.selectedSkillId,
      signal,
      sessionAuthorizedPaths,
      documentScopes,
      entry,
      safeAttachments,
      matters,
      anchorMessageId,
      prior,
      requireFullHistory: !!handoff.notice,
      verifyAcp,
      onMaterialProgress: (info) => {
        if (info && info.requested.length > 0) {
          sendEvent(rt, {
            type: "turn_stage",
            sessionId,
            stage: "connecting",
            label: `正在同步材料 (${info.delivered.length}/${info.requested.length})`,
          });
        }
      },
      concurrentPrompts,
      onPromptStarted: () => {
        if (!retry) {
          queueMicrotask(() => {
            void dispatchPendingAcpSteers(rt, sessionId);
          });
        }
      },
      ...(enablePiiShield ? { enablePiiShield: true } : {}),
      ...(blockRawCloudImages ? { blockRawCloudImages: true } : {}),
      ...(sessionRefCtx ? { instructions: sessionRefCtx } : {}),
    });
    const blocks = sanitizeBlocksForPersistence(entry.currentBlocks);
    const summary = extractLegacySummaryFromBlocks(blocks);
    const wasCancelled = signal.aborted || result.stopReason === "cancelled";
    const liveEntry = entry;
    const recordUsage = () =>
      recordAcpTurnUsage(rt, {
        sessionId,
        projectId: project.id,
        providerId: liveEntry.providerId,
        modelId: sess.modelId || liveEntry.configState?.currentModelId || null,
        result,
        lastTurnUsage: liveEntry.lastTurnUsage,
        acpSessionId: liveEntry.client.sessionId,
        startedAt: turnStartedAt,
      });
    if (!wasCancelled) {
      try {
        checkTurnCompletion(result.stopReason);
      } catch (err) {
        recordUsage();
        throw err;
      }
    }
    if (wasCancelled) {
      recordUsage();
      if (retry) throw new Error("已停止重新生成，原对话仍可继续使用");
      const isSteerInterrupt = Boolean(rt.steerInterruptSessions?.has(sessionId));
      if (isSteerInterrupt && !entry.client.cancelTimedOut) {
        entry.handoffInjected = true;
      }
      saveCancelledAssistant({
        rt,
        sessionId,
        providerId: liveEntry.providerId,
        rawBlocks: liveEntry.currentBlocks,
        handoffNotice: getHandoffNotice(),
        silentSteerInterrupt: isSteerInterrupt,
        commitCancelled: () =>
          handoff.commit({
            unverified: Boolean(handoff.notice) && !isSteerInterrupt,
            provider: liveEntry.providerId,
            model: sess.modelId || liveEntry.configState?.currentModelId || null,
            profile: null,
          }),
      });
      return {
        ok: true,
        outcome: "cancelled",
        forceCloseLiveSession: Boolean(liveEntry.client.cancelTimedOut),
      };
    }
    const confirmedAcpModel = sess.modelId || liveEntry.configState?.currentModelId || null;
    if (!privacyTargetOverride && !sess.modelId && confirmedAcpModel) {
      rt.db.updateSessionConfig(sessionId, { modelId: confirmedAcpModel });
    }
    const saved = saveAssistant(
      {
        sessionId,
        role: "assistant",
        content: summary.content || (retry || blocks.length > 0 ? "" : t("rt.turn.completedEmpty")),
        thought: summary.thought,
        toolCalls: summary.toolCalls,
        blocks,
        providerId: liveEntry.providerId,
      },
      result.stopReason,
      liveEntry.client.sessionId ?? undefined
    );
    if (liveEntry.handoffInjected || prior.length === 0) {
      handoff.commit({ provider: liveEntry.providerId, model: confirmedAcpModel, profile: null });
    }
    recordUsage();
    const acpUsage = extractAcpPromptUsage(result, liveEntry.lastTurnUsage);
    const shouldAutoCompact =
      !privacyTargetOverride &&
      shouldAutoCompactDirectTurn(rt, isLoomiSessionId(sessionId), {
        maxContextUsed: acpUsage.contextUsed,
        maxContextSize: acpUsage.contextSize,
      });
    sendEvent(rt, {
      type: "turn_completed",
      sessionId,
      stopReason: result.stopReason,
      message: saved,
    });
    notifyCompletedReply(rt, sess.title || t("rt.turn.replyDoneFallback"), () =>
      sendAppNavigate(rt, { tab: "chat", projectId: sess.projectId, sessionId })
    );
    return {
      ok: true,
      outcome: "completed",
      shouldAutoCompact,
      ...(privacyTargetOverride ? { forceCloseLiveSession: true } : {}),
    };
  } catch (error) {
    if (entry) {
      await entry.mediaWorkQueue.catch(() => {});
      entry.inTurn = false;
      if (entry.lastTurnUsage) {
        recordAcpTurnUsage(rt, {
          sessionId,
          projectId: project.id,
          providerId: entry.providerId,
          modelId: sess.modelId || entry.configState?.currentModelId || null,
          result: { stopReason: signal.aborted ? "cancelled" : "end_turn" },
          lastTurnUsage: entry.lastTurnUsage,
          acpSessionId: entry.client.sessionId ?? null,
          startedAt: turnStartedAt,
        });
      }
    }
    if (!retry && signal.aborted && entry) {
      const abortedEntry = entry;
      const isSteerInterrupt = Boolean(rt.steerInterruptSessions?.has(sessionId));
      if (isSteerInterrupt && !abortedEntry.client.cancelTimedOut) {
        abortedEntry.handoffInjected = true;
      }
      saveCancelledAssistant({
        rt,
        sessionId,
        providerId: abortedEntry.providerId,
        rawBlocks: abortedEntry.currentBlocks,
        handoffNotice: getHandoffNotice(),
        silentSteerInterrupt: isSteerInterrupt,
        commitCancelled: () =>
          handoff.commit({
            unverified: Boolean(handoff.notice) && !isSteerInterrupt,
            provider: abortedEntry.providerId,
            model: sess.modelId || abortedEntry.configState?.currentModelId || null,
            profile: null,
          }),
      });
      return {
        ok: true,
        outcome: "cancelled",
        forceCloseLiveSession: Boolean(abortedEntry.client.cancelTimedOut),
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    if (isCliAuthFailureMessage(message)) {
      markCliAuthNeedsLogin(sess.providerId, message);
      invalidateCoreAcpProviderCache(rt);
    }
    if (!retry && error instanceof IncompleteTurnError && entry?.currentBlocks.length) {
      const incompleteEntry = entry;
      saveCancelledAssistant({
        rt,
        sessionId,
        providerId: incompleteEntry.providerId,
        rawBlocks: buildInterruptedErrorBlocks(incompleteEntry.currentBlocks, message),
        handoffNotice: getHandoffNotice(),
        commitCancelled: () =>
          handoff.commit({
            unverified: Boolean(handoff.notice),
            provider: incompleteEntry.providerId,
            model: sess.modelId || incompleteEntry.configState?.currentModelId || null,
            profile: null,
          }),
      });
    } else markSavedUserTurnFailed(message);
    emitTurnErrorIfSessionPresent(rt, sessionId, message);
    return { ok: false, error: message, outcome: "error" };
  } finally {
    if (forcedReadOnlyPlan) {
      rt.sessionWorkflows?.setPlanMode(sessionId, prevPlanMode);
    }
    if (entry) {
      entry.activeSteerHandler = undefined;
      entry.activeCheckpointRecorder = undefined;
      entry.activeTaskAccess = undefined;
      entry.activePlanMode = undefined;
    }
  }
}
