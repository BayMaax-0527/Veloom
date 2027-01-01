import { t } from "@veloom/shared/I18n.js";
import { MIND_MAP_BRANCH_ERROR } from "@veloom/shared/Mindmap.js";
import { isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { parseReplicationCommand, replaySelection } from "@veloom/shared/Replication.js";
import {
  inferDefaultSteerMode,
  isPluginCompatibleWithEngine,
  type TurnSteerMode,
} from "@veloom/shared/Types.js";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionCardTail } from "../components/ActionCardTail.js";
import { AuthAlertPill } from "../components/AuthAlertPill.js";
import { ChatWelcomeHero } from "../components/ChatWelcomeHero.js";
import { Composer } from "../components/Composer.js";
import { ComposerDockStrip } from "../components/ComposerDockStrip.js";
import { ComposerFollowUpQueue } from "../components/ComposerFollowUpQueue.js";
import { parseControlSlashCommand, parsePlanPromptSlashCommand } from "../components/ComposerHelpers.js";
import {
  ComposerInteractionTakeover,
  RecoveryBannerCard,
  resolveComposerTakeoverKind,
} from "../components/ComposerInteractionTakeover.js";
import { ErrorBoundary } from "../components/ErrorBoundary.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { GoalBar } from "../components/GoalBar.js";
import { disposeImageAnnotateDrafts } from "../components/ImageAnnotateTypes.js";
import { invalidMindMapBranch } from "../components/mindmap/MindMapBranchSelection.js";
import { SessionActivityPanel } from "../components/SessionActivityPanel.js";
import { normalizeSettingsTarget } from "../components/SettingsSectionMeta.js";
import { SubagentActivitySection } from "../components/SubagentActivitySection.js";
import { SurfaceReferenceBar } from "../components/surface/SurfaceReferenceBar.js";
import { chatScope } from "../components/surface/SurfaceReferences.js";
import { TaskMenuContext } from "../components/TaskAccessMenu.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { AppChatTimeline } from "./AppChatTimeline.js";
import { TrajectoryView } from "./LazyAppViews.js";
import type { AppState } from "./UseAppState.js";
import { useT } from "./UseLocale.js";
import { loadSessionDraft, saveSessionDraft } from "./WorkspaceSessionStorage.js";

export interface QuickComposerSlots {
  sources?: React.ReactNode;
  options?: React.ReactNode;
  collapse?: React.ReactNode;
}

function AppChatComposerSeat({
  app,
  inline,
  hero = false,
  quickMode,
  quickSlots,
}: {
  app: AppState;
  inline: boolean;
  hero?: boolean;
  quickMode?: "bar" | "panel";
  quickSlots?: QuickComposerSlots;
}) {
  const { t: tr } = useT();
  const {
    prefs,
    ext,
    loom,
    stream,
    nav,
    actions,
    chatMemory,
    agentWorkflow,
    agentCollab,
    providers,
    activeProject,
    activeProjectId,
    sessions,
    activeSession,
    activeSessionId,
    currentProviderId,
    currentModelId,
    currentThoughtLevel,
    currentModeId,
    currentProviderConfig,
    draftLoomRef,
    loadingConfig,
    isStreaming,
    input,
    setInput,
    attachments,
    setAttachments,
    quickInput,
    setQuickInput,
    quickAttachments,
    setQuickAttachments,
    quickSources,
    settingsOpen,
    navTab,
  } = app;

  const skills = ext.skills.filter((skill) =>
    isPluginCompatibleWithEngine(skill.engineScope, currentProviderId)
  );
  const replay = replaySelection(inline ? quickInput : input, inline ? app.quickReplay : app.replay, skills);
  const workflow = agentWorkflow?.workflow;
  const goal = agentCollab?.goal?.sessionId === activeSessionId ? agentCollab?.goal : null;
  const waiting = goal?.status === "waiting_user" ? goal : null;
  const pendingQuestion =
    goal?.replication && goal.status === "paused"
      ? null
      : (workflow?.pendingQuestion ?? waiting?.question ?? null);
  const pendingPlanReview = workflow?.pendingPlanReview ?? null;
  const planMode = Boolean(workflow?.planMode);
  const teamMode = Boolean(agentCollab?.teamBoard?.enabled);
  const privacyModeEnabled = isPrivacyModeEnabled(prefs.preferences);
  const [turnPrivacyOverride, setTurnPrivacyOverride] = useState<boolean | undefined>(undefined);
  const [lockedPrivacySessions, setLockedPrivacySessions] = useState<Set<string>>(() => new Set());
  const persistedPrivacyLocked = Boolean(
    activeSessionId &&
      (app.messages ?? []).some((m) =>
        m.blocks?.some((b) => b.type === "notice" && typeof b.id === "string" && b.id.startsWith("privacy-"))
      )
  );
  const sessionPrivacyLocked = Boolean(
    activeSessionId && (persistedPrivacyLocked || lockedPrivacySessions.has(activeSessionId))
  );
  const turnPrivacyProtected = sessionPrivacyLocked || turnPrivacyOverride === true;

  useEffect(() => {
    if (!privacyModeEnabled && turnPrivacyOverride !== undefined) {
      setTurnPrivacyOverride(undefined);
    }
  }, [privacyModeEnabled, turnPrivacyOverride]);

  const prevPrivacyScopeRef = useRef<string>(`${activeProjectId ?? ""}::${activeSessionId ?? ""}`);
  useEffect(() => {
    const nextScope = `${activeProjectId ?? ""}::${activeSessionId ?? ""}`;
    if (prevPrivacyScopeRef.current === nextScope) return;
    prevPrivacyScopeRef.current = nextScope;
    setTurnPrivacyOverride(undefined);
  }, [activeSessionId, activeProjectId]);

  const handleTogglePrivacyProtected = useCallback(() => {
    if (sessionPrivacyLocked) {
      pushFloatingToast(tr("composer.privacyLockedToast"));
      return;
    }
    const next = !turnPrivacyProtected;
    setTurnPrivacyOverride(next);
    pushFloatingToast(next ? tr("composer.privacyToastOn") : tr("composer.privacyToastOff"));
  }, [sessionPrivacyLocked, turnPrivacyProtected, tr]);

  const canToggleTeam = !inline && activeSessionId && agentCollab && currentProviderId.startsWith("api:");
  const handleToggleTeamMode = useCallback(() => {
    if (!activeSessionId || !agentCollab) return;
    const nextEnabled = !teamMode;
    void agentCollab.setTeamMode(activeSessionId, nextEnabled).then((res) => {
      if (!res.ok)
        return void pushFloatingToast(res.error || tr("ac.team.toggleFailedToast"), { tone: "error" });
      pushFloatingToast(tr(nextEnabled ? "ac.team.enabledToast" : "ac.team.disabledToast"));
    });
  }, [activeSessionId, agentCollab, teamMode, tr]);

  const effectiveBusyMode: "steer" | "queue" =
    !waiting?.replication && prefs.preferences.agentRuntime?.busyEnterBehavior === "queue"
      ? "queue"
      : "steer";
  const effectiveSteerMode: TurnSteerMode =
    agentWorkflow?.queue?.steerMode ?? inferDefaultSteerMode(currentProviderId);

  const [minimizedQuestionId, setMinimizedQuestionId] = useState<string | null>(null);
  useEffect(() => {
    if (!pendingQuestion) {
      setMinimizedQuestionId(null);
    } else if (minimizedQuestionId && minimizedQuestionId !== pendingQuestion.id) {
      setMinimizedQuestionId(null);
    }
  }, [pendingQuestion, minimizedQuestionId]);

  const autoOpenedPlanReviewIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (inline || navTab !== "chat" || !pendingPlanReview || pendingPlanReview.status !== "pending") return;
    if (autoOpenedPlanReviewIdsRef.current.has(pendingPlanReview.id)) return;
    autoOpenedPlanReviewIdsRef.current.add(pendingPlanReview.id);
    app.handlePreviewPlanReview(pendingPlanReview);
  }, [inline, navTab, pendingPlanReview, app.handlePreviewPlanReview]);

  const handleTogglePlanMode = useCallback(() => {
    if (activeSessionId && agentWorkflow) {
      void agentWorkflow.setPlanMode(activeSessionId, !planMode).then((res) => {
        if (!res.ok && res.error) pushFloatingToast(res.error, { tone: "error" });
      });
      return;
    }
    setInput((prev) => {
      const trimmed = prev.trimStart();
      if (/^\/plan\b/i.test(trimmed)) return prev;
      return trimmed ? `/plan ${trimmed}` : "/plan ";
    });
  }, [activeSessionId, agentWorkflow, planMode, setInput]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const busySubmittingSessionsRef = useRef<Set<string>>(new Set());

  const clearSubmittedDraft = useCallback(
    (targetProjectId: string | null, targetSessionId: string, rawInput: string) => {
      const submittedTrimmed = rawInput.trim();
      if (
        mountedRef.current &&
        activeProjectIdRef.current === targetProjectId &&
        activeSessionIdRef.current === targetSessionId
      ) {
        setInput((prev) => (prev === rawInput || prev.trim() === submittedTrimmed ? "" : prev));
      }
      if (loadSessionDraft(targetProjectId, targetSessionId).trim() === submittedTrimmed) {
        saveSessionDraft(targetProjectId, targetSessionId, "");
      }
    },
    [setInput]
  );

  const handleBusySubmit = useCallback(
    (modeOverride?: "steer" | "queue") => {
      if (inline) return;
      const rawInput = input;
      const trimmed = rawInput.trim();
      const sideMatch = attachments.length === 0 ? /^\/side(?:\s+([\s\S]*))?$/i.exec(trimmed) : null;
      if (sideMatch && app.handleStartSidechat) {
        if (!activeSessionId) {
          pushFloatingToast(tr("apt.sidechat.noSessionToast"));
          return;
        }
        if (busySubmittingSessionsRef.current.has(activeSessionId)) return;
        const targetProjectId = activeProjectId;
        const targetSessionId = activeSessionId;
        busySubmittingSessionsRef.current.add(targetSessionId);
        void Promise.resolve(app.handleStartSidechat({ initialPrompt: sideMatch[1]?.trim() || undefined }))
          .then((res) => {
            if (res && typeof res === "object" && "ok" in res && !res.ok) {
              const errMsg = typeof res.error === "string" && res.error ? res.error : tr("ah.sendFailed");
              pushFloatingToast(errMsg, { tone: "error" });
              return;
            }
            clearSubmittedDraft(targetProjectId, targetSessionId, rawInput);
          })
          .catch((err) => {
            pushFloatingToast(err instanceof Error ? err.message : tr("ah.sendFailed"), { tone: "error" });
          })
          .finally(() => {
            busySubmittingSessionsRef.current.delete(targetSessionId);
          });
        return;
      }
      if (attachments.length === 0 && /^\/compact$/i.test(trimmed))
        return pushFloatingToast(tr("ah.chat.nothingToCompact"));
      if (attachments.length === 0 && parseControlSlashCommand(trimmed) && app.handleControlSlashCommand) {
        if (!activeSessionId) {
          void Promise.resolve(app.handleControlSlashCommand(trimmed)).catch((err) => {
            pushFloatingToast(err instanceof Error ? err.message : tr("ah.sendFailed"), { tone: "error" });
          });
          return;
        }
        if (busySubmittingSessionsRef.current.has(activeSessionId)) return;
        const targetProjectId = activeProjectId;
        const targetSessionId = activeSessionId;
        busySubmittingSessionsRef.current.add(targetSessionId);
        void Promise.resolve(app.handleControlSlashCommand(trimmed))
          .then((handled) => {
            if (handled) {
              clearSubmittedDraft(targetProjectId, targetSessionId, rawInput);
            }
          })
          .catch((err) => {
            pushFloatingToast(err instanceof Error ? err.message : tr("ah.sendFailed"), { tone: "error" });
          })
          .finally(() => {
            busySubmittingSessionsRef.current.delete(targetSessionId);
          });
        return;
      }
      if (attachments.some((a) => a.fileIdentity === "pending")) {
        pushFloatingToast(tr("ah.chat.verifyingAttachments"));
        return;
      }
      const missingAttachment = attachments.find((a) => a.fileIdentity === "missing");
      if (missingAttachment) {
        pushFloatingToast(tr("ah.chat.attachmentMissing", { name: missingAttachment.name }), {
          tone: "error",
        });
        return;
      }
      if (attachments.some(invalidMindMapBranch)) {
        pushFloatingToast(MIND_MAP_BRANCH_ERROR, { tone: "error" });
        return;
      }
      const hasLoomNoteAttachments = attachments.some((a) => a.kind === "loom_note");
      // Privacy-marked follow-ups must wait for a fresh privacy-routed turn rather than steering into an active turn.
      const privacyProtectedBusy = Boolean(privacyModeEnabled && turnPrivacyProtected);
      const canRouteNativeInbox = Boolean(
        activeSessionId &&
          agentWorkflow &&
          !hasLoomNoteAttachments &&
          !privacyProtectedBusy &&
          (trimmed.length > 0 || attachments.length > 0)
      );
      if (!canRouteNativeInbox || !agentWorkflow) {
        chatMemory.enqueueFollowUp(replay);
        return;
      }
      const targetProjectId = activeProjectId;
      const sid = activeSessionId!;
      if (busySubmittingSessionsRef.current.has(sid)) return;
      // A new replication command needs its own skill context, never a mid-turn injection.
      const mode = parseReplicationCommand(trimmed) ? "queue" : (modeOverride ?? effectiveBusyMode);
      const planPromptCmd = parsePlanPromptSlashCommand(trimmed);
      const outgoingText = planPromptCmd ? planPromptCmd.prompt : trimmed;
      const outgoingAttachments = attachments.length > 0 ? [...attachments] : undefined;
      busySubmittingSessionsRef.current.add(sid);
      const promise = (async () => {
        if (planPromptCmd) {
          const planRes = await agentWorkflow.setPlanMode(sid, true);
          if (!planRes.ok) return planRes;
        }
        if (replay) return agentWorkflow.queueFollowup(sid, outgoingText, outgoingAttachments, replay);
        const submit = mode === "queue" ? agentWorkflow.queueFollowup : agentWorkflow.steer;
        return outgoingAttachments
          ? submit(sid, outgoingText, outgoingAttachments)
          : submit(sid, outgoingText);
      })();
      void promise
        .then((res) => {
          if (!res.ok) {
            pushFloatingToast(res.error || tr("ah.sendFailed"), { tone: "error" });
            return;
          }
          clearSubmittedDraft(targetProjectId, sid, rawInput);
          if (outgoingAttachments) {
            disposeImageAnnotateDrafts(
              outgoingAttachments.flatMap((att) => (att.kind === "image" ? [att.id] : []))
            );
          }
          if (
            outgoingAttachments &&
            mountedRef.current &&
            activeProjectIdRef.current === targetProjectId &&
            activeSessionIdRef.current === sid
          ) {
            setAttachments([]);
          }
          const toastKey =
            mode === "queue"
              ? "aw.busy.queuedToast"
              : effectiveSteerMode === "interrupt_restart"
                ? "aw.busy.interruptedToast"
                : "aw.busy.steeredToast";
          pushFloatingToast(tr(toastKey));
        })
        .catch((err) => {
          pushFloatingToast(err instanceof Error ? err.message : tr("ah.sendFailed"), { tone: "error" });
        })
        .finally(() => {
          busySubmittingSessionsRef.current.delete(sid);
        });
    },
    [
      inline,
      input,
      activeSessionId,
      attachments,
      setAttachments,
      chatMemory,
      replay,
      effectiveBusyMode,
      effectiveSteerMode,
      clearSubmittedDraft,
      activeProjectId,
      agentWorkflow,
      app.handleStartSidechat,
      app.handleControlSlashCommand,
      tr,
      privacyModeEnabled,
      turnPrivacyProtected,
    ]
  );

  const canReference = activeSessionId
    ? activeSession?.id === activeSessionId &&
      activeSession.projectId === activeProjectId &&
      !!activeSession.loomReferenceEnabled
    : !activeSession && draftLoomRef;
  const state = loom.loom2Snapshot;

  const hasActivePermission = Boolean(app.pendingPermission || app.pendingElicitation);
  const isQuestionMinimized = Boolean(pendingQuestion && minimizedQuestionId === pendingQuestion.id);
  const takeoverKind = inline
    ? "none"
    : resolveComposerTakeoverKind({
        hasActivePermission,
        pendingQuestion,
        questionMinimized: isQuestionMinimized,
        pendingPlanReview,
      });

  const goalSlot =
    !inline && activeSessionId && agentCollab?.goal ? (
      <GoalBar
        goal={agentCollab.goal}
        onUpdate={agentCollab.updateGoal}
        onPause={agentCollab.pauseGoal}
        onResume={agentCollab.resumeGoal}
        onClear={agentCollab.clearGoal}
      />
    ) : undefined;

  const dockSlot =
    !inline && activeSessionId && agentWorkflow ? (
      <ComposerDockStrip
        goalSlot={goalSlot}
        todos={workflow?.todos ?? []}
        queue={agentWorkflow.queue}
        isStreaming={isStreaming}
        steerMode={effectiveSteerMode}
        onEditQueued={(itemId, nextText) =>
          void agentWorkflow.editQueued(activeSessionId, itemId, nextText).then((res) => {
            if (!res.ok && res.error) pushFloatingToast(res.error, { tone: "error" });
          })
        }
        onPromoteQueued={(itemId) =>
          void agentWorkflow.promoteQueued(activeSessionId, itemId).then((res) => {
            if (!res.ok && res.error) pushFloatingToast(res.error, { tone: "error" });
          })
        }
        onRemoveQueued={(itemId) => void agentWorkflow.removeQueued(activeSessionId, itemId)}
        onClearQueue={() => void agentWorkflow.clearQueue(activeSessionId)}
      />
    ) : undefined;

  const recoveryBanner =
    !inline && !isStreaming && agentWorkflow?.activeInterrupted ? (
      <RecoveryBannerCard
        record={agentWorkflow.activeInterrupted}
        secondaryCta={takeoverKind !== "none"}
        onResume={async (sid) => {
          const res = await agentWorkflow.resumeInterrupted(sid);
          if (!res.ok && res.error) pushFloatingToast(res.error, { tone: "error" });
          return res;
        }}
        onDismiss={(sid) => agentWorkflow.dismissInterrupted(sid)}
      />
    ) : null;

  const isPlanPreviewTabActive = Boolean(
    nav.rightbarVisible &&
      pendingPlanReview &&
      app.activeRightTabId === `plan_preview:${pendingPlanReview.id}`
  );

  if (takeoverKind !== "none" && activeSessionId && agentWorkflow) {
    return (
      <ErrorBoundary variant="inline" resetKey={activeSessionId} title={tr("ah.err.composer")}>
        {recoveryBanner}
        <ComposerInteractionTakeover
          hasActivePermission={hasActivePermission}
          pendingQuestion={pendingQuestion}
          questionMinimized={isQuestionMinimized}
          pendingPlanReview={pendingPlanReview}
          planPreviewActive={isPlanPreviewTabActive}
          dockSlot={dockSlot}
          onAnswerQuestion={(answer) => agentWorkflow.answerQuestion(activeSessionId, answer)}
          onMinimizeQuestion={() => {
            if (pendingQuestion) setMinimizedQuestionId(pendingQuestion.id);
          }}
          onResolvePlanReview={(decision) => agentWorkflow.resolvePlanReview(activeSessionId, decision)}
          onPreviewPlanReview={(review) => app.handlePreviewPlanReview(review)}
        />
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary variant="inline" resetKey={activeSessionId ?? "composer"} title={tr("ah.err.composer")}>
      <TaskMenuContext.Provider value={app.taskMenu}>
        {recoveryBanner}
        <Composer
          variant={hero ? "hero" : "docked"}
          quickMode={quickMode}
          quickSourcesSlot={
            <>
              {quickSlots?.sources}
              {activeSessionId && <SurfaceReferenceBar scope={chatScope(activeSessionId, inline)} />}
            </>
          }
          quickOptionsSlot={quickSlots?.options}
          quickCollapseSlot={quickSlots?.collapse}
          dockSlot={dockSlot}
          followUpQueueSlot={
            !inline ? (
              <ComposerFollowUpQueue
                items={chatMemory.activeQueuedItems}
                onEdit={chatMemory.editQueuedFollowUp}
                onRemove={chatMemory.removeQueuedFollowUp}
              />
            ) : undefined
          }
          autoFocus={quickMode === "bar"}
          placeholder={
            quickMode === "bar"
              ? quickSources.some((s) => s.kind === "todo")
                ? tr("ah.composer.quickPlaceholderTodo")
                : quickSources.length > 0
                  ? tr("ah.composer.quickPlaceholderWithContext")
                  : tr("ah.composer.quickPlaceholderDefault")
              : undefined
          }
          showContextBar={!inline && !activeProject}
          acceptDocumentDrop={inline ? nav.quickVisible && !settingsOpen : navTab === "chat" && !settingsOpen}
          value={inline ? quickInput : input}
          onChange={(value, selection) => {
            (inline ? setQuickInput : setInput)(value);
            if (selection) (inline ? app.selectQuickReplay : app.selectReplay)(value, selection);
          }}
          draftScopeKey={inline ? app.quickDraftScopeKey : app.draftScopeKey}
          readScopedDraft={inline ? app.readQuickScopedDraft : app.readScopedDraft}
          onChangeScopedDraft={inline ? app.writeQuickScopedDraft : app.writeScopedDraft}
          attachments={inline ? quickAttachments : attachments}
          supplement={inline ? undefined : waiting?.replication?.mode}
          onChangeAttachments={inline ? setQuickAttachments : setAttachments}
          projectRoot={activeProject?.path ?? null}
          projectName={activeProject?.name ?? null}
          onPickProject={() => void actions.handlePickProject()}
          loomEnabled={loom.loomEnabled}
          loomSpaceDir={loom.loom2Snapshot?.spaceDir ?? null}
          loomDocs={loom.loom2Snapshot?.docs ?? []}
          libraryState={state}
          loomReferenceEnabled={canReference}
          onToggleLoomReference={() => void actions.handleToggleLoomReference()}
          availableCommands={
            activeSessionId && stream.commandsBySession[activeSessionId]?.providerId === currentProviderId
              ? stream.commandsBySession[activeSessionId]!.commands
              : (currentProviderConfig?.commands ?? [])
          }
          skills={skills}
          promptTemplates={prefs.preferences.promptTemplates ?? []}
          sessions={sessions}
          activeSessionId={activeSessionId}
          providers={providers}
          providerId={currentProviderId}
          config={currentProviderConfig}
          selectedModelId={currentModelId}
          selectedThoughtLevel={currentThoughtLevel}
          selectedModeId={currentModeId}
          loadingConfig={loadingConfig}
          isStreaming={isStreaming}
          contextSources={inline ? quickSources : undefined}
          sending={actions.sendingKey === (activeSessionId ?? "new:" + (activeProjectId ?? "personal"))}
          enterKeyMode={prefs.preferences.enterKeyMode}
          onSelectProvider={(id) => void actions.handleSelectProvider(id)}
          onSelectModel={(modelId) => void actions.handleSelectModel(modelId)}
          onSelectThoughtLevel={(level) => void actions.handleSelectThoughtLevel(level)}
          onSelectMode={(modeId) => void actions.handleSelectMode(modeId)}
          onOpenEngineSettings={() => {
            app.openSettings("providers", { providersTab: "acp" });
          }}
          onOpenSpeechSettings={() => {
            app.openSettings("speech");
          }}
          onSend={() => {
            const flags =
              privacyModeEnabled && (sessionPrivacyLocked || turnPrivacyOverride !== undefined)
                ? { privacyProtected: sessionPrivacyLocked ? true : turnPrivacyOverride }
                : undefined;
            if (activeSessionId && turnPrivacyOverride === true) {
              setLockedPrivacySessions((prev) => new Set(prev).add(activeSessionId));
            }
            if (turnPrivacyOverride !== undefined) setTurnPrivacyOverride(undefined);
            void actions.handleSend(inline, replay ? { ...flags, replay } : flags);
          }}
          onQueueSend={!inline ? handleBusySubmit : undefined}
          onCancel={() => activeSessionId && void getVeloomClient().chat.cancel(activeSessionId)}
          planMode={!inline && planMode}
          onTogglePlanMode={!inline ? handleTogglePlanMode : undefined}
          onExitPlanMode={
            !inline && activeSessionId && agentWorkflow
              ? () =>
                  void agentWorkflow.setPlanMode(activeSessionId, false).then((res) => {
                    if (!res.ok) pushFloatingToast(res.error || tr("ah.sendFailed"), { tone: "error" });
                  })
              : undefined
          }
          teamMode={!inline && teamMode}
          onToggleTeamMode={canToggleTeam ? handleToggleTeamMode : undefined}
          privacyProtected={privacyModeEnabled && turnPrivacyProtected}
          onTogglePrivacyProtected={privacyModeEnabled ? handleTogglePrivacyProtected : undefined}
          minimizedQuestion={!inline && isQuestionMinimized}
          onReopenQuestion={!inline && pendingQuestion ? () => setMinimizedQuestionId(null) : undefined}
          busySubmitMode={!inline ? effectiveBusyMode : undefined}
          steerMode={!inline ? effectiveSteerMode : undefined}
        />
      </TaskMenuContext.Provider>
    </ErrorBoundary>
  );
}

export function renderAppComposer(
  app: AppState,
  inline: boolean,
  hero = false,
  quickMode?: "bar" | "panel",
  quickSlots?: QuickComposerSlots
): React.ReactNode {
  const props = { app, inline, hero, quickMode, quickSlots };
  return <AppChatComposerSeat {...props} />;
}

export function renderAppTimeline(app: AppState, inline = false): React.ReactNode {
  const {
    loom,
    nav,
    scroll,
    actions,
    activeProject,
    activeSession,
    messages,
    errorText,
    messageTarget,
    activeLiveTurn,
    isStreaming,
    pendingPermission,
    pendingElicitation,
    pendingElicitationCount,
    handleElicitationDecision,
    activeUsage,
    setPreviewMessageImage,
    handleOpenLocalFile,
    handleOpenWebUrl,
    handlePreviewArtifact,
    getProviderLabel,
  } = app;
  const pendingPermissionCount = activeSession?.id
    ? (app.stream.pendingPermissionsBySession[activeSession.id]?.length ?? (pendingPermission ? 1 : 0))
    : pendingPermission
      ? 1
      : 0;
  const noNetwork = Boolean(app.taskMenu?.value?.noNetwork);

  return (
    <ErrorBoundary
      variant="panel"
      resetKey={activeSession?.id ?? "chat-timeline"}
      title={t("ah.err.timeline")}
    >
      <AppChatTimeline
        inline={inline}
        messages={messages}
        activeLiveTurn={activeLiveTurn}
        activeUsage={activeUsage}
        activeProject={activeProject}
        activeSession={activeSession}
        pendingPermission={pendingPermission}
        pendingPermissionCount={pendingPermissionCount}
        pendingElicitation={pendingElicitation}
        pendingElicitationCount={pendingElicitationCount}
        noNetwork={noNetwork}
        cuaMonitor={app.cuaMonitor}
        isStreaming={isStreaming}
        loomEnabled={loom.loomEnabled}
        errorText={errorText}
        showJumpBottom={scroll.showJumpBottom}
        messageTargetId={messageTarget?.id ?? null}
        messageTargetToken={messageTarget ?? null}
        chatScrollRef={scroll.chatScrollRef}
        chatEndRef={scroll.chatEndRef}
        stickToBottomRef={scroll.stickToBottomRef}
        getProviderLabel={getProviderLabel}
        onScroll={scroll.handleChatScroll}
        onScrollToBottom={scroll.scrollToBottomNow}
        onPreviewMessageImage={setPreviewMessageImage}
        onOpenLocalFile={handleOpenLocalFile}
        onOpenWebUrl={handleOpenWebUrl}
        onOpenInSpace={nav.openSpaceFile}
        onPreviewArtifact={handlePreviewArtifact}
        surface={{
          quick: inline,
          draftKey: inline ? app.quickDraftScopeKey : app.draftScopeKey,
          prefill: (text) => {
            if (app.activeSessionRef.current !== activeSession?.id) return false;
            (inline ? app.setQuickInput : app.setInput)((prev) => (prev ? prev + "\n" + text : text));
            requestAnimationFrame(() =>
              document
                .querySelector<HTMLTextAreaElement>(
                  inline ? "#vl-quick-conversation .composer-textarea" : ".vl-main .composer-textarea"
                )
                ?.focus()
            );
          },
          allowChatTodo: loom.loomEnabled,
        }}
        onRegenerate={(id) => void actions.handleRegenerate(id)}
        onRetryWithModel={actions.handleRetryWithModel}
        onJumpToSessionMessage={actions.handleJumpToSessionMessage}
        sessionsCount={app.sessions.length}
        onEditResend={actions.handleEditResend}
        onForkFromMessage={(id) => void actions.handleForkFromMessage(id)}
        onExportMessageToSpace={(id) => void actions.handleExportConversation(id)}
        onDistillToLoom={loom.handleDistillContentToLoom}
        onOpenLoomDoc={(docId) => {
          void nav.setNavTab("loom").then((ok) => {
            if (!ok) return;
            if (docId.startsWith("card:")) {
              app.agent.focus({ cardId: docId.slice("card:".length) });
            } else if (docId && !docId.startsWith("fact:") && !docId.startsWith("turn:")) {
              app.agent.focusWork(docId);
            } else {
              app.agent.focus(undefined);
            }
            app.setRightPaneOpenForScope("loomi", true);
          });
        }}
        onCreateTodoFromMessage={(content, title, domain) =>
          void loom.handleCreateTodoFromMessage(content, title, domain)
        }
        defaultQuoteDomain={app.prefs.preferences.agent?.defaultTodoDomain ?? "work"}
        onSidechatQuote={
          !inline && activeSession ? (payload) => void app.handleStartSidechat(payload) : undefined
        }
        onQuoteFollowUp={(quotes) => {
          const setter = inline ? app.setQuickAttachments : app.setAttachments;
          setter((prev) => {
            const existing = new Set(
              prev.flatMap((item) =>
                item.kind === "quote" && item.quote
                  ? [
                      `${item.quote.sourceKind}:${item.quote.sourceId}:${item.quote.startOffset}:${item.quote.endOffset}:${item.quote.versionDigest}`,
                    ]
                  : []
              )
            );
            const additions = quotes
              .filter(
                (q) =>
                  !existing.has(
                    `${q.sourceKind}:${q.sourceId}:${q.startOffset}:${q.endOffset}:${q.versionDigest}`
                  )
              )
              .map((q) => ({
                id: `quote-${crypto.randomUUID()}`,
                kind: "quote" as const,
                name: q.text.split("\n")[0]?.slice(0, 36) || q.sourceTitle || t("ah.quote.defaultName"),
                quote: q,
              }));
            return additions.length ? [...prev, ...additions] : prev;
          });
          requestAnimationFrame(() =>
            document
              .querySelector<HTMLTextAreaElement>(
                inline ? "#vl-quick-conversation .composer-textarea" : ".vl-main .composer-textarea"
              )
              ?.focus()
          );
        }}
        onSaveQuote={async (quote, target, domain) => {
          const client = getVeloomClient();
          const res = await client.loom2.core.saveQuote({
            requestId: crypto.randomUUID(),
            target,
            domain,
            projectId: activeProject?.id,
            quote,
          });
          if (!res.ok) {
            pushFloatingToast(res.error || t("ah.quote.saveFailed"));
            return;
          }
          void loom.refreshLoom2State();
          void app.agent.refresh();
          pushFloatingToast(
            target === "todo"
              ? t(domain === "personal" ? "ah.quote.savedPersonalTodo" : "ah.quote.savedWorkTodo")
              : t(domain === "personal" ? "ah.quote.savedPersonalLoomi" : "ah.quote.savedWorkLoomi")
          );
        }}
        onPermissionDecision={(optionId, requestId) => actions.handlePermissionDecision(optionId, requestId)}
        onElicitationDecision={handleElicitationDecision}
        onOpenExternalUrl={async (url) => {
          const res = await getVeloomClient().files.openExternalUrl(url);
          return Boolean(res?.ok);
        }}
        pendingSteers={!inline ? app.agentWorkflow?.queue?.nextStep : undefined}
        steerMode={app.agentWorkflow?.queue?.steerMode ?? inferDefaultSteerMode(app.currentProviderId)}
        onWithdrawSteer={
          !inline && activeSession && app.agentWorkflow
            ? (itemId) => void app.agentWorkflow.removeQueued(activeSession.id, itemId)
            : undefined
        }
        actionCardsSlot={
          !inline && activeSession && (app.agentWorkflow.workflow?.actionCards.length ?? 0) > 0 ? (
            <ActionCardTail
              cards={app.agentWorkflow.workflow!.actionCards}
              projectRoot={activeProject?.path ?? null}
              onOpenFile={(filePath, line) => void handleOpenLocalFile(filePath, line)}
              onSendPrompt={(promptText) => {
                // Never auto-send untrusted ActionCard prompts as a user turn; prefill composer for review.
                const sid = activeSession.id;
                if (app.activeSessionRef.current !== sid) return;
                app.setInput((prev) => {
                  const next = prev.trim() ? `${prev}\n${promptText}` : promptText;
                  saveSessionDraft(activeProject?.id ?? null, sid, next);
                  return next;
                });
                pushFloatingToast(t("chat.actionCard.promptPrefilledToast"));
                requestAnimationFrame(() =>
                  document.querySelector<HTMLTextAreaElement>(".vl-main .composer-textarea")?.focus()
                );
              }}
              onOpenSettings={(section) => {
                const target = normalizeSettingsTarget(section ?? "chat");
                app.openSettings(target.section, {
                  providersTab: target.modelsTab === "usage" ? "usage" : undefined,
                  dataTab: target.dataTab,
                });
              }}
              onResolveCard={(cardId, resolution) =>
                app.agentWorkflow.resolveActionCard(activeSession.id, cardId, resolution)
              }
            />
          ) : undefined
        }
      />
    </ErrorBoundary>
  );
}

export function AppChatMainStage({ app }: { app: AppState }) {
  useT();
  const { messages, isStreaming, loom, ext, nav, activeSessionId, agentPowerTools, agentCollab, scroll } =
    app;
  const openAuthTarget = (target: { kind: "plugins"; pluginKey: string } | { kind: "loom_connectors" }) => {
    if (target.kind === "plugins") {
      nav.openPluginView({ kind: "detail", itemKey: target.pluginKey });
    } else {
      void nav.setNavTab("loom").then((ok) => {
        if (!ok) return;
        app.requestScope((v) => v + 1);
      });
    }
  };

  const hasCollabActivity =
    agentCollab.subagents.length > 0 ||
    agentCollab.teamBoard.enabled ||
    agentCollab.teamBoard.tasks.length > 0;

  const dockedActivityPanel = (
    <SessionActivityPanel
      open={agentPowerTools.activityPanelOpen}
      jobs={agentPowerTools.jobs}
      sidechats={agentPowerTools.sidechats}
      runningSubagentsCount={agentCollab.runningSubagentsCount}
      onGetJobOutput={agentPowerTools.getJobOutput}
      onKillJob={agentPowerTools.killJob}
      onOpenSidechat={(sidechatId) => {
        const match = agentPowerTools.sidechats.find((s) => s.id === sidechatId);
        app.handleOpenSidechatTab(sidechatId, match?.title, activeSessionId ?? undefined);
      }}
      onCreateSidechat={activeSessionId ? () => void app.handleStartSidechat() : undefined}
      onCloseSidechat={agentPowerTools.closeSidechat}
      onClose={() => agentPowerTools.setActivityPanelOpen(false)}
      extraSections={
        hasCollabActivity ? (
          <SubagentActivitySection
            subagents={agentCollab.subagents}
            teamBoard={agentCollab.teamBoard}
            onOpenSubagent={(subagentId) => {
              const match = agentCollab.subagents.find((s) => s.id === subagentId);
              app.handleOpenSubagentTab(subagentId, match?.name, activeSessionId ?? undefined);
            }}
            onInterruptSubagent={agentCollab.interruptSubagent}
          />
        ) : undefined
      }
    />
  );

  if (activeSessionId && agentPowerTools.chatViewMode === "trajectory") {
    return (
      <>
        {dockedActivityPanel}
        <TrajectoryView
          summary={agentPowerTools.trajectory}
          loading={agentPowerTools.trajectoryLoading}
          error={agentPowerTools.trajectoryError}
          onRefresh={() => void agentPowerTools.refreshTrajectory()}
          onBackToChat={() => agentPowerTools.setChatViewMode("chat")}
          onSelectTurn={(turn) => {
            agentPowerTools.setChatViewMode("chat");
            scroll.stickToBottomRef.current = false;
            app.setMessageTarget({
              sessionId: activeSessionId,
              id: turn.userMessageId,
              query: "",
            });
          }}
        />
      </>
    );
  }

  if (messages.length === 0 && !isStreaming) {
    return (
      <>
        {dockedActivityPanel}
        <ChatWelcomeHero
          app={app}
          composerSlot={renderAppComposer(app, false, true)}
          onOpenAuthTarget={openAuthTarget}
        />
      </>
    );
  }

  return (
    <>
      {dockedActivityPanel}
      {renderAppTimeline(app, false)}
      <AuthAlertPill
        refreshSignal={loom.loom2RefreshSignal}
        pluginAuthProbes={ext.pluginAuthProbes}
        onOpenTarget={openAuthTarget}
      />
      {renderAppComposer(app, false)}
    </>
  );
}
