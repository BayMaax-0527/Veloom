import { randomUUID } from "node:crypto";
import { extractApiProfileId, isApiProviderId } from "@veloom/acp-gateway";
import type { PromptAttachment, StreamEvent } from "@veloom/shared";
import type { ChatTurnFlags } from "@veloom/shared/CoreTypes.js";
import {
  briefTurnIssue,
  hasBrief,
  type MatterTurnTarget,
  matterAttachmentHandle,
  matterSelectionKey,
} from "@veloom/shared/MatterAttachment.js";
import { isLocalOnlyModelEndpoint, isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { parseReplicationCommand, replaySelection } from "@veloom/shared/Replication.js";
import { checkTaskAccess, type TaskAccess } from "@veloom/shared/TaskAccess.js";
import { MutableTimelineAccumulator } from "@veloom/shared/Timeline.js";
import type { WebSearchTurnRequest } from "@veloom/shared/WebSearchTypes.js";
import { runAcpTurnBranch } from "./AcpTurnExecution.js";
import { prepareHandoff } from "./ChatHandoff.js";
import { bindDocumentScopes, restoreChatImageAttachments } from "./ChatImageHistory.js";
import { bindMatterDestination, type MatterDestination, prepareChatMatters } from "./ChatMatterReferences.js";
import { createChatMentionResolver } from "./ChatMentionReferences.js";
import {
  briefForcedSearchError,
  isLikelyNativeSlashCommand,
  markUserTurnMessageFailed,
  saveTurnAssistant,
} from "./ChatTurnPersistence.js";
import type { MessageInput } from "./Database.js";
import { type RetryTurn, runDirectTurnBranch } from "./DirectTurnExecution.js";
import { buildUserSteerMarkerBlocks } from "./DirectTurnSteer.js";
import { assertMindMapBranches } from "./DocumentPromptCompiler.js";
import {
  assertInsideProject,
  clearTurnPermissions,
  closeLiveSession,
  type MainRuntime,
  sendEvent,
} from "./MainRuntime.js";
import {
  collectSessionAuthorizedPaths,
  emitTurnErrorIfSessionPresent,
  handleTurnSettledAutomation,
  handleTurnSlashCommands,
  isRuntimeQuiescing,
  isSessionTearingDown,
  type QueuedFollowupRunner,
  rehydratePersistedSessionLocalPaths,
  scheduleQueuedFollowupTurn,
  trackActiveTurn,
  validateDirectProfileForTurn,
} from "./MainTurnHelpers.js";
import { assertProjectFileIdentities } from "./ProjectFileIdentity.js";
import { assertVerifiedQuoteAttachments } from "./SelectionQuoteHost.js";
import { recordSessionTaskAccess, resolveQueuedTurnAccess } from "./SessionAccessSnapshot.js";
import { compactSessionHistory } from "./SettingsSystemIpc.js";
import {
  createTurnPrivacyNoticeBlock,
  markSessionPrivacyTainted,
  resolveChatTurnPrivacyDecision,
} from "./TurnPrivacyRouter.js";
import { hasLocalOnlyTurnMaterial, prepareTurnWebSearch } from "./WebSearchTurnRuntime.js";

/** The queue can also be drained by a job, a question or a goal waking an idle session. */
export function queuedFollowupRunner(rt: MainRuntime, sessionId: string): QueuedFollowupRunner {
  return (text, attachments, options) => {
    const resolvedAccess = resolveQueuedTurnAccess(rt, sessionId, options?.access);
    return executeChatTurn(
      rt,
      sessionId,
      text,
      attachments,
      undefined,
      undefined,
      undefined,
      resolvedAccess,
      options
    );
  };
}

export type { RetryTurn } from "./DirectTurnExecution.js";
export { drainAllActiveTurns, waitForActiveTurn } from "./MainTurnHelpers.js";

export async function executeChatTurn(
  rt: MainRuntime,
  sessionId: string,
  text: string,
  attachments?: PromptAttachment[],
  retry?: RetryTurn,
  expected?: MatterTurnTarget,
  webSearchRequest?: WebSearchTurnRequest,
  access?: TaskAccess,
  turnOptions?: ChatTurnFlags & { isSteer?: boolean }
): Promise<{ ok: boolean; error?: string }> {
  if (rt.isQuitting || isRuntimeQuiescing(rt)) {
    return { ok: false, error: "当前正在恢复备份或退出，请稍候再试" };
  }
  if (isSessionTearingDown(rt, sessionId)) {
    return { ok: false, error: "当前对话正在关闭或删除" };
  }
  if (rt.activeTurns.has(sessionId)) return { ok: false, error: "当前对话正在生成" };
  if (access !== undefined) {
    recordSessionTaskAccess(rt, sessionId, access);
  }
  rt.goalDriver?.cancelPendingRound(sessionId);
  const slash = handleTurnSlashCommands(
    rt,
    sessionId,
    text,
    Boolean(Array.isArray(attachments) && attachments.length > 0),
    Boolean(retry)
  );
  const controller = new AbortController();
  rt.activeTurns.set(sessionId, controller);
  const releaseTrackedTurn = trackActiveTurn(rt, sessionId, controller);
  if (slash.handled) {
    try {
      if (slash.planSyncPromise) await slash.planSyncPromise;
    } finally {
      if (rt.activeTurns.get(sessionId) === controller) rt.activeTurns.delete(sessionId);
      releaseTrackedTurn();
    }
    if (!controller.signal.aborted) {
      scheduleQueuedFollowupTurn(rt, sessionId, queuedFollowupRunner(rt, sessionId));
    }
    return { ok: true };
  }
  const effectiveText = slash.text;
  rt.crossSessionGuard?.beginTurn(sessionId, effectiveText);
  let succeeded = false;
  let turnOutcome: "completed" | "cancelled" | "error" = "error";
  let turnErrorMessage: string | undefined;
  let turnEnteredRunning = false;
  let forceCloseLiveSession = false;
  let shouldAutoCompact = false;
  try {
    if (slash.planSyncPromise) {
      await slash.planSyncPromise;
      controller.signal.throwIfAborted();
    }
    const priorScope = rt.db.historyScope?.(sessionId);
    const model = rt.db.getSession(sessionId)?.modelId;
    if (priorScope && model && priorScope.model !== model && rt.liveSessions.has(sessionId))
      await closeLiveSession(rt, sessionId);
    const supplied = retry
      ? rt.db.getMessageAttachmentsForPrompt(retry.messages[retry.fromIndex])
      : Array.isArray(attachments)
        ? attachments
        : [];
    const handles = supplied.map(matterAttachmentHandle);
    if (retry && !expected && handles.some((a) => a.kind === "loom_note" && a.library)) {
      throw new Error("历史消息没有保留原文档的接收授权，请在输入框中重新选择脉络资料。");
    }
    if (hasBrief(handles)) {
      const effectiveProviderId =
        retry?.targetOverride?.providerId ?? rt.db.getSession(sessionId)?.providerId ?? "";
      const issue = briefTurnIssue(handles, effectiveProviderId);
      if (issue) throw new Error(issue);
    }
    const destination = handles.some((item) => item.kind === "loom_note")
      ? await bindMatterDestination(rt, sessionId, Boolean(retry), expected, retry?.targetOverride)
      : undefined;
    if (!destination) await rt.sessionConfigUpdates.get(sessionId);
    if (retry) {
      rt.apiSessionApprovedPermissions?.delete(sessionId);
      rt.webSearchGrants?.revokeSession(sessionId);
      await closeLiveSession(rt, sessionId);
    }
    controller.signal.throwIfAborted();
    const result = await executeReservedChatTurn(
      rt,
      sessionId,
      effectiveText,
      handles,
      controller.signal,
      retry,
      destination,
      webSearchRequest,
      access,
      () => {
        turnEnteredRunning = true;
      },
      turnOptions
    );
    succeeded = result.ok;
    turnOutcome =
      result.outcome ?? (controller.signal.aborted ? "cancelled" : result.ok ? "completed" : "error");
    turnErrorMessage = result.error;
    forceCloseLiveSession = Boolean(result.forceCloseLiveSession);
    shouldAutoCompact = Boolean(result.shouldAutoCompact);
    return { ok: result.ok, ...(result.error ? { error: result.error } : {}) };
  } catch (error) {
    turnOutcome = controller.signal.aborted ? "cancelled" : "error";
    const message = error instanceof Error ? error.message : String(error);
    turnErrorMessage = message;
    emitTurnErrorIfSessionPresent(rt, sessionId, message);
    return { ok: false, error: message };
  } finally {
    const isSteerInterrupt = Boolean(rt.steerInterruptSessions?.delete(sessionId));
    try {
      try {
        clearTurnPermissions(rt, sessionId);
        rt.turnInboxes?.get(sessionId)?.drainWhere?.((item) => item.source === "todo-reminder");
        if ((turnOutcome === "cancelled" && !isSteerInterrupt) || turnOutcome === "error") {
          rt.turnInboxes?.get(sessionId)?.demoteUnconsumedSteers?.();
        }
        rt.sessionRecovery?.clearTurnRunning(sessionId);
        if (!succeeded || forceCloseLiveSession || (turnOutcome === "cancelled" && !isSteerInterrupt))
          await closeLiveSession(rt, sessionId);
      } finally {
        if (rt.activeTurns.get(sessionId) === controller) rt.activeTurns.delete(sessionId);
        rt.crossSessionGuard?.endTurn(sessionId);
        rt.onComputerUseTurnEnded?.(sessionId);
        rt.browserBridge?.endSessionControl(sessionId);
        if (turnOutcome === "cancelled" && !isSteerInterrupt) {
          const waitingGoal = rt.goalDriver?.getGoal?.(sessionId);
          if (waitingGoal && (waitingGoal.status === "waiting_user" || Boolean(waitingGoal.question))) {
            rt.goalDriver?.pauseGoal(sessionId);
          }
        }
        if (turnEnteredRunning) {
          rt.sessionWorkflows?.onTurnFinished(sessionId, turnOutcome, turnErrorMessage);
        }
        sendEvent(rt, { type: "turn_released", sessionId, outcome: turnOutcome });
      }
      if (!rt.isQuitting && !isRuntimeQuiescing(rt) && !isSessionTearingDown(rt, sessionId)) {
        const drainedFollowup = handleTurnSettledAutomation(
          rt,
          sessionId,
          turnOutcome,
          controller.signal.aborted,
          queuedFollowupRunner(rt, sessionId),
          { isSteerInterrupt }
        );
        if (
          !drainedFollowup &&
          shouldAutoCompact &&
          turnOutcome === "completed" &&
          !controller.signal.aborted
        ) {
          void compactSessionHistory(rt, sessionId, { automatic: true })
            .then((compRes) => {
              if (compRes.ok) sendEvent(rt, { type: "session_compacted", sessionId });
            })
            .catch(() => {});
        }
      }
    } finally {
      releaseTrackedTurn();
    }
  }
}

async function executeReservedChatTurn(
  rt: MainRuntime,
  sessionId: string,
  text: string,
  handles: PromptAttachment[],
  signal: AbortSignal,
  retry?: RetryTurn,
  destination?: MatterDestination,
  webSearchRequest?: WebSearchTurnRequest,
  access?: TaskAccess,
  onMarkStarted?: () => void,
  turnOptions?: ChatTurnFlags & { isSteer?: boolean }
): Promise<{
  ok: boolean;
  error?: string;
  outcome?: "completed" | "cancelled" | "error";
  forceCloseLiveSession?: boolean;
  shouldAutoCompact?: boolean;
}> {
  const trimmed = text.trim();
  if (!trimmed && !handles.length) {
    return { ok: false, error: "消息不能为空" };
  }
  const dbSess = rt.db.getSession(sessionId);
  const baseSess = destination?.session() ?? dbSess;
  if (!baseSess) return { ok: false, error: "会话不存在" };
  const originalProviderId = dbSess?.providerId ?? baseSess.providerId;
  const sess = retry?.targetOverride
    ? {
        ...baseSess,
        providerId: retry.targetOverride.providerId,
        modelId: retry.targetOverride.modelId,
        thoughtLevel: retry.targetOverride.thoughtLevel ?? null,
        modeId: retry.targetOverride.modeId ?? null,
      }
    : baseSess;
  checkTaskAccess(access, sess.providerId, sess.modelId);
  const project = rt.db.getProject(sess.projectId);
  if (!project) return { ok: false, error: "关联项目不存在" };
  if (retry && !retry.appendToExistingAnchor) {
    const liveMsgs = rt.db.listMessages(sessionId);
    if (
      liveMsgs.length !== retry.messages.length ||
      liveMsgs.some((m, i) => m.id !== retry.messages[i]?.id) ||
      liveMsgs[retry.fromIndex]?.role !== "user"
    ) {
      return { ok: false, error: "对话已更新，请重新选择要重试的消息" };
    }
  }

  const brief = hasBrief(handles);
  const raw = retry ? retry.messages.slice(0, retry.fromIndex) : rt.db.listMessages(sessionId);
  if (!brief && (raw.length || access || retry) && !destination) {
    destination = await bindMatterDestination(
      rt,
      sessionId,
      Boolean(retry),
      undefined,
      retry?.targetOverride
    );
    const pinned = destination.session();
    if (
      pinned.providerId !== sess.providerId ||
      pinned.modelId !== sess.modelId ||
      pinned.projectId !== sess.projectId
    )
      throw new Error("对话接收方已变更，请重新发送。");
  }
  const profileId = isApiProviderId(sess.providerId) ? extractApiProfileId(sess.providerId) : null;
  const profile =
    profileId === null
      ? null
      : (destination?.profile ??
        (await rt.configStore.listApiProfiles()).find((item) => item.id === profileId && item.enabled));
  if (profile)
    checkTaskAccess(access, sess.providerId, sess.modelId || profile.defaultModel || profile.models[0]);
  const isLikelyNativeCommand =
    !profile && !retry && isLikelyNativeSlashCommand(rt, sessionId, sess.providerId, trimmed);
  const handoff = await prepareHandoff(
    rt,
    sess,
    profile,
    raw,
    handles,
    trimmed,
    signal,
    brief,
    retry?.messages[retry.fromIndex],
    isLikelyNativeCommand
  );
  const prior = handoff.prior;
  if (handoff.notice) await destination?.assertCurrent();
  const hasPriorAttachments = prior.some((m) => m.attachments?.length);
  const protectedFilePatterns =
    (handles.length || hasPriorAttachments) && rt.configStore.getPermissionPolicy
      ? (await rt.configStore.getPermissionPolicy()).protectedFilePatterns
      : undefined;
  const rehydratedLocalPaths = rehydratePersistedSessionLocalPaths({
    rt,
    prior,
    getAttachments: (msg) => handoff.attachments(msg),
    retryAnchorAttachments: retry?.messages[retry.fromIndex]?.attachments,
    projectRoot: project.path,
    protectedFilePatterns,
  });
  const turnAuthorizedLocalPaths =
    rehydratedLocalPaths.size > 0
      ? new Set<string>([...rt.authorizedChatLocalPaths, ...rehydratedLocalPaths])
      : rt.authorizedChatLocalPaths;
  const imageAccess = {
    projectRoot: project.path,
    signal,
    dataDir: rt.dataDir,
    protectedFilePatterns,
    authorizedLocalPaths: turnAuthorizedLocalPaths,
    assertInsideProject: (path: string, root: string) => assertInsideProject(rt, path, root),
  };
  await assertProjectFileIdentities(handles, imageAccess);
  await assertMindMapBranches(handles, imageAccess);
  assertVerifiedQuoteAttachments(
    {
      chatDb: rt.db,
      loomDb: rt.loomCore?.loomDb,
      activeSessionId: sessionId,
      externalModel: false,
    },
    handles
  );
  const resolveMentions = createChatMentionResolver(rt.db, sess.providerId, project.path, project.id);
  const safeAttachments = brief
    ? handles
    : await resolveMentions(await restoreChatImageAttachments(handles, imageAccess), Boolean(retry), true);
  const matters = await prepareChatMatters(rt, safeAttachments, destination, trimmed);
  if (matters) signal.throwIfAborted();
  if (!brief && !retry && sess.title === "新对话") {
    rt.autoTitleEligibleSessions.add(sessionId);
  }
  const fallbackTitle =
    trimmed || safeAttachments.map((a) => (a.kind === "image" ? `[图片] ${a.name}` : a.name)).join(" ");

  const allTurnAttachments = [...safeAttachments, ...prior.flatMap((m) => m.attachments ?? [])];
  let cachedLocalOnlyPromise: Promise<boolean> | null = null;
  const resolveTurnLocalOnly = () => {
    if (!cachedLocalOnlyPromise) {
      cachedLocalOnlyPromise = hasLocalOnlyTurnMaterial(rt, project.id, allTurnAttachments);
    }
    return cachedLocalOnlyPromise;
  };
  const documentScopes = await bindDocumentScopes(
    safeAttachments,
    imageAccess,
    prior.flatMap((m) => handoff.attachments(m) ?? [])
  );
  const sessionAuthorizedPaths = collectSessionAuthorizedPaths(
    rt,
    safeAttachments,
    prior,
    (msg) => handoff.attachments(msg),
    documentScopes,
    rehydratedLocalPaths
  );
  // Display the verified disclosure warning after reopening, even if the model omits it.
  // The renderer cannot clear it. Keep the original text, scope and titles out of history.
  const recorded = safeAttachments.map((a) => {
    if (a.kind === "schedule_run") return { ...a, resolvedReferenceText: undefined };
    if (a.kind !== "loom_note") return a;
    const label = matters?.briefLabel(matterSelectionKey(a));
    return label || brief ? { ...a, sourceLabel: label ?? "可能含敏感信息" } : a;
  });
  const original = retry?.messages[retry.fromIndex]?.blocks?.find(
    (block) => block.id === "user-replay-marker"
  );
  const selected = original?.type === "notice" ? original.replay : turnOptions?.replay;
  let replay = replaySelection(trimmed, selected);
  if (!replay && parseReplicationCommand(trimmed)?.mode === "replay") {
    replay = replaySelection(
      trimmed,
      undefined,
      await rt.configStore.listSkills(project.path, sess.providerId)
    );
  }
  const markers = turnOptions?.isSteer ? buildUserSteerMarkerBlocks() : [];
  if (replay)
    markers.push({ id: "user-replay-marker", type: "notice", title: replay.name, severity: "info", replay });
  const user: MessageInput = {
    sessionId,
    role: "user",
    content: trimmed,
    attachments: recorded.length > 0 ? recorded : undefined,
    ...(markers.length ? { blocks: markers } : {}),
    providerId: sess.providerId,
  };
  let savedUserMessageId: string | null = null;
  const markSavedUserTurnFailed = (errorMessage: string) =>
    markUserTurnMessageFailed(
      rt,
      sessionId,
      savedUserMessageId,
      errorMessage,
      !brief && Boolean(sess.loomReferenceEnabled),
      markers
    );
  const blockAccumulator = new MutableTimelineAccumulator();
  let accToolSearchCount = 0;
  let accNativeSearchCount = 0;
  let roundNativeGroundingCount = 0;
  const totalTurnSearchCount = () => accToolSearchCount + accNativeSearchCount + roundNativeGroundingCount;
  const emitTurnEvent = (event: StreamEvent) => {
    blockAccumulator.apply(event);
    sendEvent(rt, event);
  };
  const detectedAcpProviders = await import("./MainIpcCliAgents.js")
    .then((m) => m.detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true }))
    .catch(() => []);
  const privacyDecision = await resolveChatTurnPrivacyDecision({
    rt,
    sessionId,
    projectId: project.id,
    currentProviderId: sess.providerId,
    currentModelId: sess.modelId || profile?.defaultModel || profile?.models[0] || null,
    currentProfile: profile ?? null,
    acpProviders: detectedAcpProviders,
    text: trimmed,
    attachments: allTurnAttachments,
    attachedPaths: [...sessionAuthorizedPaths],
    protectedFilePatterns: imageAccess.protectedFilePatterns,
    turnFlags:
      turnOptions?.privacyProtected !== undefined
        ? { privacyProtected: turnOptions.privacyProtected }
        : undefined,
    priorMessages: prior,
    resolveLocalOnlyMaterial: resolveTurnLocalOnly,
  });
  if (privacyDecision.unavailableError) {
    return { ok: false, error: privacyDecision.unavailableError, outcome: "error" };
  }
  if (privacyDecision.triggered) {
    markSessionPrivacyTainted(rt, sessionId);
  }
  const effectiveSess =
    privacyDecision.routedToPrivacyModel && privacyDecision.targetOverride
      ? {
          ...sess,
          providerId: privacyDecision.targetOverride.providerId,
          modelId: privacyDecision.targetOverride.modelId,
          thoughtLevel: privacyDecision.targetOverride.thoughtLevel,
        }
      : sess;
  const effectiveProfileId = isApiProviderId(effectiveSess.providerId)
    ? extractApiProfileId(effectiveSess.providerId)
    : null;
  const effectiveProfile =
    privacyDecision.routedToPrivacyModel && privacyDecision.targetOverride
      ? privacyDecision.targetOverride.profile
      : profile;
  user.providerId = effectiveSess.providerId;
  const isExternalTargetModel =
    isPrivacyModeEnabled(rt.cachedPreferences) &&
    (effectiveProfile ? !isLocalOnlyModelEndpoint(effectiveProfile.baseUrl) : true);
  if (isExternalTargetModel) {
    assertVerifiedQuoteAttachments(
      {
        chatDb: rt.db,
        loomDb: rt.loomCore?.loomDb,
        activeSessionId: sessionId,
        externalModel: true,
      },
      handles
    );
  }
  // Never silently carry elevated TaskAccess (full/assist) to a different routed Privacy Model,
  // and always preserve restrictive TaskAccess flags (readOnly/noCommands/noExtensions/noDesktop).
  const effectiveAccess: TaskAccess | undefined =
    privacyDecision.routedToPrivacyModel && access
      ? {
          ...access,
          providerId: effectiveSess.providerId,
          modelId: effectiveSess.modelId,
          preset: access.preset === "full" || access.preset === "assist" ? "ask" : access.preset,
        }
      : access;
  const privacyNoticePending = createTurnPrivacyNoticeBlock(privacyDecision);

  const preparedWebSearch =
    !brief && effectiveProfile
      ? await prepareTurnWebSearch({
          rt,
          sessionId,
          projectId: project.id,
          providerId: effectiveSess.providerId,
          modelId: effectiveSess.modelId,
          profile: effectiveProfile,
          foreground: true,
          access,
          request: privacyDecision.triggered ? { enabled: false } : webSearchRequest,
          ...(privacyDecision.triggered
            ? { localOnlyMaterial: true }
            : { resolveLocalOnlyMaterial: resolveTurnLocalOnly }),
          displayCompliant: true,
          onGrounding: (grounding) => {
            if (grounding.channelKind === "native") {
              roundNativeGroundingCount = Math.max(
                roundNativeGroundingCount,
                Math.max(0, grounding.searchCount)
              );
            } else {
              accToolSearchCount += Math.max(0, grounding.searchCount);
            }
            emitTurnEvent({ type: "web_grounding", sessionId, grounding });
          },
        })
      : null;
  if (destination?.profile) await destination.assertCurrent();
  const briefSearchErr =
    brief && effectiveProfile ? briefForcedSearchError(effectiveProfile, effectiveSess.modelId) : null;
  if (briefSearchErr) return { ok: false, error: briefSearchErr, outcome: "error" };
  if (preparedWebSearch?.plan.forcedSearchModelWarning && !preparedWebSearch.nativeSearchOptions().enabled) {
    return { ok: false, error: preparedWebSearch.plan.forcedSearchModelWarning, outcome: "error" };
  }

  if (!retry) {
    const savedInput = rt.db.addMessage(user);
    savedUserMessageId = savedInput.id;
    if (!brief && sess.loomReferenceEnabled) rt.loomCore?.conversationSaved?.(sessionId, savedInput.id);
    const updatedSession = rt.db.updateSessionTitleIfDefault(sessionId, fallbackTitle);
    if (updatedSession) {
      sendEvent(rt, { type: "session_updated", sessionId, session: updatedSession });
    }
  } else if (retry.appendToExistingAnchor) {
    savedUserMessageId = retry.messages[retry.fromIndex]?.id ?? null;
  }
  const retryMessages: MessageInput[] | undefined = retry ? [] : undefined;
  let handoffNoticePending = handoff.notice;
  let retryCommitted = false;
  function saveAssistant(assistant: MessageInput, stopReason: string, acpSessionId?: string) {
    const leadingNotices = [privacyNoticePending, handoffNoticePending].filter(
      (b): b is NonNullable<typeof b> => Boolean(b)
    );
    if (leadingNotices.length > 0) assistant.blocks = [...leadingNotices, ...(assistant.blocks ?? [])];
    const saved = saveTurnAssistant(
      rt,
      sessionId,
      signal,
      user,
      retry,
      originalProviderId,
      assistant,
      stopReason,
      acpSessionId,
      retryMessages
    );
    retryCommitted = true;
    return saved;
  }
  const turnStartedAt = Date.now();
  const turnId = randomUUID();
  rt.sessionRecovery?.markTurnRunning(sessionId, {
    turnId,
    startedAt: turnStartedAt,
    providerId: effectiveSess.providerId,
    modelId: effectiveSess.modelId,
    phase: effectiveProfile ? "llm" : "acp",
  });
  retry?.onTurnStarted?.();
  onMarkStarted?.();
  rt.sessionWorkflows?.onTurnStarted(sessionId, { clearCompletedTodos: !retry });
  sendEvent(rt, {
    type: "turn_started",
    sessionId,
    providerId: effectiveSess.providerId,
    startedAt: turnStartedAt,
  });

  const profileErr = validateDirectProfileForTurn(effectiveProfileId, effectiveProfile);
  if (profileErr) {
    markSavedUserTurnFailed(profileErr);
    sendEvent(rt, { type: "turn_error", sessionId, error: profileErr });
    return { ok: false, error: profileErr, outcome: "error" };
  }
  await retry?.beforeTurnExecution?.();
  signal.throwIfAborted();

  const retryGoalRollback =
    retry && !retry.appendToExistingAnchor
      ? rt.goalDriver?.rollbackGoalsForRetry?.(
          sessionId,
          retry.messages.slice(retry.fromIndex),
          retry.fromIndex
        )
      : undefined;
  if (retryGoalRollback) {
    rt.sessionWorkflows?.syncReplicationQuestion?.(sessionId);
  }

  try {
    if (effectiveProfile) {
      return await runDirectTurnBranch({
        rt,
        sessionId,
        project,
        sess: effectiveSess,
        profile: effectiveProfile,
        trimmed,
        selectedSkillId: replay?.selectedSkillId,
        brief,
        isLikelyNativeCommand,
        signal,
        retry,
        retryMessages,
        handoff,
        getHandoffNotice: () => handoffNoticePending,
        consumeHandoffNotice: () => {
          handoffNoticePending = undefined;
        },
        destination,
        safeAttachments,
        matters,
        prior,
        sessionAuthorizedPaths,
        documentScopes,
        imageAccess,
        resolveMentions,
        preparedWebSearch,
        access: effectiveAccess,
        enablePiiShield: privacyDecision.enablePiiShield,
        blockRawCloudImages: Boolean(
          privacyDecision.enablePiiShield &&
            (privacyDecision.hasLocalOnlyMaterial ||
              privacyDecision.reasons.includes("explicit_marked") ||
              privacyDecision.reasons.includes("prior_privacy_turn") ||
              turnOptions?.privacyProtected === true)
        ),
        turnStartedAt,
        turnId,
        getSavedUserMessageId: () => savedUserMessageId,
        setSavedUserMessageId: (id) => {
          savedUserMessageId = id;
        },
        blockAccumulator,
        emitTurnEvent,
        onNativeGroundingCount: (cnt) => {
          roundNativeGroundingCount = Math.max(roundNativeGroundingCount, cnt);
        },
        onUsageCommitted: (searchCnt) => {
          accNativeSearchCount += Math.max(searchCnt, roundNativeGroundingCount);
          roundNativeGroundingCount = 0;
        },
        getTotalTurnSearchCount: totalTurnSearchCount,
        saveAssistant,
        markSavedUserTurnFailed,
      });
    }

    return await runAcpTurnBranch({
      rt,
      sessionId,
      project,
      sess: effectiveSess,
      trimmed,
      selectedSkillId: replay?.selectedSkillId,
      signal,
      retry,
      handoff,
      getHandoffNotice: () => handoffNoticePending,
      consumeHandoffNotice: () => {
        handoffNoticePending = undefined;
      },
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
      anchorMessageId: savedUserMessageId ?? retry?.messages[retry.fromIndex]?.id ?? null,
      enablePiiShield: privacyDecision.enablePiiShield,
      blockRawCloudImages: Boolean(
        privacyDecision.enablePiiShield &&
          (privacyDecision.hasLocalOnlyMaterial ||
            privacyDecision.reasons.includes("explicit_marked") ||
            privacyDecision.reasons.includes("prior_privacy_turn") ||
            turnOptions?.privacyProtected === true)
      ),
      access: effectiveAccess,
      privacyTargetOverride:
        privacyDecision.routedToPrivacyModel && privacyDecision.targetOverride
          ? {
              providerId: privacyDecision.targetOverride.providerId,
              modelId: privacyDecision.targetOverride.modelId,
              thoughtLevel: privacyDecision.targetOverride.thoughtLevel,
              modeId: null,
            }
          : undefined,
      onUserMessageSaved: (id) => {
        savedUserMessageId = id;
      },
      saveAssistant,
      markSavedUserTurnFailed,
    });
  } finally {
    if (retryGoalRollback) {
      if (retryCommitted) {
        retryGoalRollback.commit();
      } else {
        retryGoalRollback.restore();
        rt.sessionWorkflows?.syncReplicationQuestion?.(sessionId);
      }
    }
  }
}
