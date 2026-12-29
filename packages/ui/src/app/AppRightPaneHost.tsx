import { getLoomiDisplayName } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import type {
  WorkbenchDockSpaceFileTarget,
  WorkbenchDropTargetState,
  WorkbenchForwardToChatPayload,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { basenameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { PanelRightOpen } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { confirmAction } from "../components/ConfirmDialog.js";
import detachedStyles from "../components/DetachedWorkbenchWindow.module.css";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { RightWorkbenchPane } from "../components/RightWorkbenchPane.js";
import {
  isSinglePreviewDragState,
  mapAppNavTabToWorkbenchMainNavTab,
  mergeIncomingWorkbenchTabs,
  type WorkbenchDockTargetSessionParams,
} from "../components/WorkbenchDockRoutingHelpers.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { addReference } from "./AppTypes.js";
import { RightAgentWorkTab } from "./LazyAppViews.js";
import type { AppState } from "./UseAppState.js";
import { resolveChatRightPaneScopeKey } from "./UseRightPaneState.js";

const TOP_HEADER_DOCK_WIDTH_PX = 220;
const TOP_HEADER_DOCK_MIN_LEFT_PX = 240;
const TITLEBAR_OFFSET_PX = 40;
const CROSS_PROJECT_NEW_CHAT_GUARD_MS = 2500;

interface PendingForwardEntry {
  payload: WorkbenchForwardToChatPayload;
  expectedProjectId: string | null;
  expectedSessionId: string | null | undefined;
}

interface PendingCrossProjectDock {
  projectId: string;
  targetSessionId: string | null;
}

function resolveExpectedForwardSessionId(payload: WorkbenchForwardToChatPayload): string | null | undefined {
  if (payload.action.type === "open_session") return undefined;
  if (payload.targetSessionMode === "new_chat") return null;
  if (payload.targetSessionMode === "session" && payload.sessionId) return payload.sessionId;
  return undefined;
}

function WorkbenchMainHostBridge({
  app,
  onArmCrossProjectNewChatGuard,
}: {
  app: AppState;
  onArmCrossProjectNewChatGuard: (projectId: string | null) => void;
}) {
  const { activeProjectId, activeSessionId, nav } = app;
  const [edgeDockState, setEdgeDockState] = useState<WorkbenchDropTargetState | null>(null);
  const appRef = useRef(app);
  appRef.current = app;
  const armNewChatGuardRef = useRef(onArmCrossProjectNewChatGuard);
  armNewChatGuardRef.current = onArmCrossProjectNewChatGuard;
  const pendingForwardRef = useRef<PendingForwardEntry | null>(null);

  // Track right-edge dock target state when dragging detached tabs/windows over collapsed main right edge
  useEffect(() => {
    const onDropTargetUpdated = window.veloom?.workbench?.onDropTargetUpdated;
    if (typeof onDropTargetUpdated !== "function") return;
    return onDropTargetUpdated((state) => {
      const isMainEdge = Boolean(state?.active && state.mode === "edge" && state.targetWindowId === "main");
      setEdgeDockState(isMainEdge ? state : null);
    });
  }, []);

  // Explicitly clear main's rightEdgeDockRect in useLayoutEffect BEFORE child tab strip useEffect reports tabStripRect
  useLayoutEffect(() => {
    const reportDropZones = window.veloom?.workbench?.reportDropZones;
    if (typeof reportDropZones !== "function" || !nav.rightbarVisible) return;
    setEdgeDockState(null);
    void reportDropZones({
      windowId: "main",
      tabStripRect: null,
      tabRects: [],
      rightEdgeDockRect: null,
    }).catch(() => {});
  }, [nav.rightbarVisible]);

  // Decision 3A: Report top-right titlebar dock zone (aligned with expanded tab strip) when right pane is collapsed.
  // Avoids full-height right-edge blind swallowing when positioning windows side-by-side.
  useEffect(() => {
    const reportDropZones = window.veloom?.workbench?.reportDropZones;
    if (typeof reportDropZones !== "function" || nav.rightbarVisible) return;
    const reportHeaderDock = () => {
      const width = window.innerWidth;
      const dockWidth = Math.min(
        TOP_HEADER_DOCK_WIDTH_PX,
        Math.max(120, width - TOP_HEADER_DOCK_MIN_LEFT_PX)
      );
      const dockX = Math.max(0, width - dockWidth);
      void reportDropZones({
        windowId: "main",
        tabStripRect: null,
        tabRects: [],
        rightEdgeDockRect: {
          x: dockX,
          y: 0,
          width: dockWidth,
          height: TITLEBAR_OFFSET_PX,
        },
      }).catch(() => {});
    };
    reportHeaderDock();
    window.addEventListener("resize", reportHeaderDock);
    return () => {
      window.removeEventListener("resize", reportHeaderDock);
    };
  }, [nav.rightbarVisible]);

  const applyForwardedToMainChatNow = useCallback(async (payload: WorkbenchForwardToChatPayload) => {
    const cur = appRef.current;
    const { action } = payload;
    const focusComposer = () => {
      requestAnimationFrame(() => {
        document.querySelector<HTMLTextAreaElement>(".vl-main .composer-textarea")?.focus();
      });
    };

    if (!(await cur.nav.setNavTab("chat"))) return;
    const live = appRef.current;
    if (live.nav.rightFullscreen) live.nav.setRightFullscreen(false);

    if (action.type === "send_selection") {
      const clean = action.text.trim();
      if (clean) {
        live.setInput((prev) => (prev.trim() ? `${prev}\n\n${clean}` : clean));
      }
      if (action.filePath) {
        const name = action.sourceLabel || basenameWorkspacePath(action.filePath);
        live.setAttachments((prev) =>
          addReference(prev, {
            id: `file:${action.filePath}`,
            kind: "file",
            name,
            path: action.filePath!,
            relativePath: action.relativePath,
          })
        );
      }
      focusComposer();
      return;
    }

    if (action.type === "attach_file") {
      const att = action.attachment ?? {
        id: `file:${action.filePath}`,
        kind: "file" as const,
        name: action.name || basenameWorkspacePath(action.filePath),
        path: action.filePath,
        relativePath: action.relativePath,
      };
      live.setAttachments((prev) => addReference(prev, att));
      if (action.prefillText?.trim()) {
        const prefill = action.prefillText.trim();
        live.setInput((prev) => (prev.trim() ? `${prev}\n\n${prefill}` : prefill));
      }
      focusComposer();
      return;
    }

    if (action.type === "insert_sidechat_reply") {
      const clean = action.text.trim();
      if (!clean) return;
      live.setInput((prev) => (prev.trim() ? `${prev}\n\n${clean}` : clean));
      focusComposer();
      return;
    }

    if (action.type === "open_session") {
      if (action.sessionId) {
        live.setActiveSessionId(action.sessionId);
      }
      if (action.focusComposer) focusComposer();
    }
  }, []);

  const dispatchSameProjectForward = useCallback(
    async (payload: WorkbenchForwardToChatPayload) => {
      const cur = appRef.current;
      if (!(await cur.nav.setNavTab("chat"))) return;
      const live = appRef.current;
      if (live.nav.rightFullscreen) live.nav.setRightFullscreen(false);

      const expectedSessionId = resolveExpectedForwardSessionId(payload);
      if (expectedSessionId !== undefined && live.activeSessionId !== expectedSessionId) {
        // Defer writing composer text/attachments until React commits the new activeSessionId so
        // scoped draft hooks (useChatText / useMatterDrafts) bind to the target session cleanly.
        pendingForwardRef.current = {
          payload,
          expectedProjectId: live.activeProjectId,
          expectedSessionId,
        };
        if (expectedSessionId === null) {
          live.setErrorText?.(null);
          live.setMessageTarget?.(null);
        }
        live.setActiveSessionId(expectedSessionId);
        return;
      }

      await applyForwardedToMainChatNow(payload);
    },
    [applyForwardedToMainChatNow]
  );

  // Apply deferred cross-project / cross-session forward only AFTER target project & session commit
  useEffect(() => {
    const pending = pendingForwardRef.current;
    if (!pending) return;
    if (pending.expectedProjectId && pending.expectedProjectId !== activeProjectId) return;
    if (pending.expectedSessionId !== undefined && pending.expectedSessionId !== activeSessionId) {
      const cur = appRef.current;
      if (pending.expectedSessionId === null) {
        cur.setErrorText?.(null);
        cur.setMessageTarget?.(null);
      }
      cur.setActiveSessionId(pending.expectedSessionId);
      return;
    }
    pendingForwardRef.current = null;
    void applyForwardedToMainChatNow(pending.payload);
  }, [activeProjectId, activeSessionId, applyForwardedToMainChatNow]);

  // Receive forwarded actions from detached workbench windows with strict cross-project confirmation
  useEffect(() => {
    const onForwarded = window.veloom?.workbench?.onForwardedToMainChat;
    if (typeof onForwarded !== "function") return;
    return onForwarded((payload) => {
      void (async () => {
        const cur = appRef.current;
        const sourceProjectId = payload.projectId;
        const currentProjectId = cur.activeProjectId;
        const isCrossProject = Boolean(sourceProjectId && sourceProjectId !== currentProjectId);

        if (isCrossProject && sourceProjectId) {
          const sourceProjectRecord = cur.projects.find((p) => p.id === sourceProjectId) ?? null;
          const sourceProject = payload.projectName || sourceProjectRecord?.name || sourceProjectId;
          const targetProject = cur.activeProject?.name || t("dr.wb.noProjectBadge");
          const baseDesc = t("dr.wb.crossProjectDesc", { sourceProject, targetProject });
          const targetChatLabel =
            payload.targetSessionMode === "new_chat"
              ? t("dr.wb.newChatLabel")
              : payload.targetSessionTitle?.trim() || null;
          const description = targetChatLabel
            ? `${baseDesc} (${t("dr.wb.sendToTarget", { target: targetChatLabel })})`
            : baseDesc;
          const confirmed = await confirmAction({
            title: t("dr.wb.crossProjectTitle"),
            description,
            confirmLabel: t("dr.wb.crossProjectSwitchAndSend"),
          });
          if (!confirmed) return;
          if (!sourceProjectRecord) {
            pushFloatingToast(t("dr.wb.forwardFailed"), { tone: "error" });
            return;
          }
          const expectedSessionId = resolveExpectedForwardSessionId(payload);
          if (payload.action.type === "open_session" && payload.action.sessionId) {
            cur.pendingJumpSessionIdRef.current = payload.action.sessionId;
          } else if (typeof expectedSessionId === "string") {
            cur.pendingJumpSessionIdRef.current = expectedSessionId;
          } else if (expectedSessionId === null) {
            cur.pendingJumpSessionIdRef.current = null;
            armNewChatGuardRef.current(sourceProjectId);
          }
          pendingForwardRef.current = {
            payload,
            expectedProjectId: sourceProjectId,
            expectedSessionId,
          };
          const switched = await cur.nav.selectProject(sourceProjectId);
          if (!switched) {
            pendingForwardRef.current = null;
            if (expectedSessionId === null) armNewChatGuardRef.current(null);
          }
          return;
        }

        await dispatchSameProjectForward(payload);
      })();
    });
  }, [dispatchSameProjectForward]);

  if (nav.rightbarVisible || !edgeDockState) return null;
  const edgeDockLabel =
    app.navTab === "space"
      ? isSinglePreviewDragState(edgeDockState)
        ? t("dr.wb.dragGhostDockSpace")
        : t("dr.wb.dragGhostDockChat")
      : t("dr.wb.dragGhostDockTargetChat", {
          target: app.activeSession?.title?.trim() || t("dr.wb.newChatLabel"),
        });
  return (
    <div
      className={detachedStyles.edgeDockPreview}
      data-testid="workbench-edge-dock-preview"
      role="status"
      aria-live="polite"
    >
      <PanelRightOpen size={16} aria-hidden="true" />
      <span className={detachedStyles.edgeDockLabel}>{edgeDockLabel}</span>
    </div>
  );
}

export function AppRightPaneHost({ app }: { app: AppState }) {
  const {
    activeProjectId,
    activeProject,
    rightTabsByProject,
    saveRightTabs,
    nav,
    loom,
    stream,
    actions,
    requestedFilePath,
    setRequestedFilePath,
    requestedFileLine,
    setRequestedFileLine,
    requestedFileLocation,
    setRequestedFileLocation,
    requestedWebUrl,
    consumeRequestedWebUrl,
    requestedArtifact,
    setRequestedArtifact,
    requestedPlanReview,
    setRequestedPlanReview,
    requestedSidechat,
    setRequestedSidechat,
    requestedSubagent,
    setRequestedSubagent,
    setShowRightPane,
    thisProjectDrafts,
    refreshDrafts,
    inlineAiStatusByFile,
    setAttachments,
    insertChatPrompt,
  } = app;

  const appRef = useRef(app);
  appRef.current = app;
  const pendingCrossProjectDockRef = useRef<PendingCrossProjectDock | null>(null);
  const pendingNewChatProjectRef = useRef<{
    projectId: string;
    entered: boolean;
    expiresAt: number;
  } | null>(null);

  const armCrossProjectNewChatGuard = useCallback((projectId: string | null) => {
    pendingNewChatProjectRef.current = projectId
      ? { projectId, entered: false, expiresAt: Date.now() + CROSS_PROJECT_NEW_CHAT_GUARD_MS }
      : null;
  }, []);

  // Keep cross-project New Chat draft active if UseWorkspaceBootstrap auto-selects an existing session on load
  useEffect(() => {
    const guard = pendingNewChatProjectRef.current;
    if (!guard) return;
    if (Date.now() > guard.expiresAt) {
      pendingNewChatProjectRef.current = null;
      return;
    }
    if (activeProjectId === guard.projectId) {
      if (!guard.entered) guard.entered = true;
      if (app.activeSessionId !== null) {
        pendingNewChatProjectRef.current = null;
        appRef.current.setActiveSessionId(null);
      }
      return;
    }
    if (guard.entered) {
      pendingNewChatProjectRef.current = null;
    }
  }, [activeProjectId, app.activeSessionId]);

  // Complete cross-project dock session selection once target project commits
  useEffect(() => {
    const pending = pendingCrossProjectDockRef.current;
    if (!pending || pending.projectId !== activeProjectId) return;
    pendingCrossProjectDockRef.current = null;
    const cur = appRef.current;
    void cur.nav.setNavTab("chat");
    cur.setActiveSessionId(pending.targetSessionId);
  }, [activeProjectId]);

  const handleDockSpaceFile = useCallback(
    (target: WorkbenchDockSpaceFileTarget, dockToProjectId?: string | null) => {
      const cur = appRef.current;
      cur.nav.setRightFullscreen(false);
      const targetProjectId = dockToProjectId ?? target.projectId ?? null;
      if (
        targetProjectId &&
        targetProjectId !== cur.activeProjectId &&
        typeof cur.nav.openSpaceFileInProject === "function"
      ) {
        void cur.nav.openSpaceFileInProject(target.filePath, targetProjectId, target.location);
      } else {
        void cur.nav.openSpaceFile(target.filePath, target.location);
      }
    },
    []
  );

  const handleDockTargetSession = useCallback(
    async (params: WorkbenchDockTargetSessionParams) => {
      const cur = appRef.current;
      cur.nav.setRightFullscreen(false);
      const { targetSessionId, dockToProjectId, incomingTabs, activeTabId, insertIndex } = params;

      if (dockToProjectId && dockToProjectId !== cur.activeProjectId) {
        const resolvedTargetSession = targetSessionId !== undefined ? targetSessionId : null;
        if (incomingTabs && incomingTabs.length > 0) {
          if (typeof cur.mergeDockedTabsIntoProject === "function") {
            cur.mergeDockedTabsIntoProject(dockToProjectId, incomingTabs, activeTabId, insertIndex);
          } else {
            const existing = cur.rightTabsByProject.current.get(dockToProjectId);
            cur.rightTabsByProject.current.set(
              dockToProjectId,
              mergeIncomingWorkbenchTabs(existing, incomingTabs, activeTabId, insertIndex)
            );
          }
        }
        const scopeKey = resolveChatRightPaneScopeKey(dockToProjectId, resolvedTargetSession);
        if (typeof cur.setRightPaneOpenForScope === "function") {
          cur.setRightPaneOpenForScope(scopeKey, true);
        } else if (typeof cur.setChatRightPaneOpen === "function") {
          cur.setChatRightPaneOpen(true, resolvedTargetSession);
        } else {
          cur.setShowRightPane(true);
        }
        if (typeof resolvedTargetSession === "string") {
          cur.pendingJumpSessionIdRef.current = resolvedTargetSession;
        } else {
          cur.pendingJumpSessionIdRef.current = null;
          armCrossProjectNewChatGuard(dockToProjectId);
        }
        pendingCrossProjectDockRef.current = {
          projectId: dockToProjectId,
          targetSessionId: resolvedTargetSession,
        };
        const switched = await cur.nav.selectProject(dockToProjectId);
        if (!switched) {
          pendingCrossProjectDockRef.current = null;
          if (resolvedTargetSession === null) armCrossProjectNewChatGuard(null);
          return;
        }
        void cur.nav.setNavTab("chat");
        return;
      }

      if (targetSessionId === null) {
        cur.setErrorText?.(null);
        cur.setMessageTarget?.(null);
        cur.setActiveSessionId(null);
        if (typeof cur.setChatRightPaneOpen === "function") cur.setChatRightPaneOpen(true, null);
        else cur.setShowRightPane(true);
        void cur.nav.setNavTab("chat");
        return;
      }
      if (typeof targetSessionId === "string") {
        cur.setActiveSessionId(targetSessionId);
        if (typeof cur.setChatRightPaneOpen === "function") cur.setChatRightPaneOpen(true, targetSessionId);
        else cur.setShowRightPane(true);
        void cur.nav.setNavTab("chat");
        return;
      }
      if (cur.navTab === "chat" || cur.navTab === "loom" || cur.navTab === "todo") {
        cur.setShowRightPane(true);
      } else {
        if (typeof cur.setChatRightPaneOpen === "function") cur.setChatRightPaneOpen(true);
        else cur.setShowRightPane(true);
        void cur.nav.setNavTab("chat");
      }
    },
    [armCrossProjectNewChatGuard]
  );

  const agentPage = app.navTab === "loom" || app.navTab === "todo";
  const { agent, agentWorkflow, agentPowerTools, agentCollab } = app;
  const loomiName = getLoomiDisplayName(app.prefs.preferences.loomiAppearance);
  const pendingPlanReview = agentWorkflow.workflow?.pendingPlanReview ?? null;
  const activePlanReview = pendingPlanReview
    ? {
        reviewId: pendingPlanReview.id,
        sessionId: pendingPlanReview.sessionId,
        summary: pendingPlanReview.summary,
        planMarkdown: pendingPlanReview.planMarkdown,
        status: pendingPlanReview.status,
        seq: pendingPlanReview.createdAt,
      }
    : null;

  return (
    <>
      <WorkbenchMainHostBridge app={app} onArmCrossProjectNewChatGuard={armCrossProjectNewChatGuard} />
      <RightWorkbenchPane
        key={activeProjectId || "no-project"}
        windowId="main"
        initialState={activeProjectId ? rightTabsByProject.current.get(activeProjectId) : undefined}
        onTabsChange={saveRightTabs}
        onExpandFromHub={() => {
          nav.setRightFullscreen(false);
          if (app.navTab === "chat" || app.navTab === "loom" || app.navTab === "todo") {
            setShowRightPane(true);
          } else {
            if (typeof app.setChatRightPaneOpen === "function") app.setChatRightPaneOpen(true);
            else setShowRightPane(true);
            void nav.setNavTab("chat");
          }
        }}
        onDockSpaceFile={handleDockSpaceFile}
        onDockTargetSession={(params) => void handleDockTargetSession(params)}
        onRemoteGroupApplied={app.applyRemoteMainGroup}
        visible={nav.rightbarVisible}
        projectId={activeProjectId}
        activeSessionId={app.activeSessionId}
        activeSessionTitle={app.activeSession?.title ?? null}
        mainNavTab={mapAppNavTabToWorkbenchMainNavTab(app.navTab)}
        projectRoot={activeProject?.path ?? null}
        projectName={activeProject?.name ?? null}
        loomiAgent={agentPage ? { agent, refreshSignal: loom.loom2RefreshSignal, loomiName } : undefined}
        agentTab={
          agentPage && agent.selection && !agent.selection.inWorkbench
            ? {
                body: (
                  <RightAgentWorkTab
                    agent={agent}
                    refreshSignal={loom.loom2RefreshSignal}
                    fullscreen={nav.rightbarFullscreen}
                    onToggle={() => nav.setRightFullscreen((v) => !v)}
                    onShowWorkbench={() => {
                      agent.focus();
                      setShowRightPane(true);
                    }}
                    project={activeProject}
                    loomiName={loomiName}
                    onOpenFile={(filePath) => {
                      const normFile = filePath.replaceAll("\\", "/");
                      const rootPrefix = activeProject?.path
                        ? `${activeProject.path.replaceAll("\\", "/").replace(/\/+$/, "")}/`
                        : null;
                      if (rootPrefix && normFile.startsWith(rootPrefix)) {
                        agent.focus(
                          agent.selection?.productId ? { ...agent.selection, inWorkbench: true } : undefined
                        );
                        setShowRightPane(true);
                        setRequestedFilePath(filePath);
                        setRequestedFileLine(null);
                      } else {
                        agent.setError(t("ah.rightPane.fileOutsideProject"));
                      }
                    }}
                    onRevealFile={
                      activeProject?.path
                        ? (filePath) => {
                            void tryGetVeloomClient()
                              ?.files.revealInFinder(filePath, activeProject.path)
                              .catch(() => {});
                          }
                        : undefined
                    }
                    onClose={() => {
                      nav.setRightFullscreen(false);
                      agent.focus();
                      setShowRightPane(false);
                    }}
                  />
                ),
              }
            : undefined
        }
        requestedFilePath={requestedFilePath}
        requestedFileLine={requestedFileLine}
        requestedFileLocation={requestedFileLocation}
        onConsumeRequestedFile={() => {
          setRequestedFilePath(null);
          setRequestedFileLine(null);
          setRequestedFileLocation(null);
        }}
        requestedWebUrl={requestedWebUrl}
        onConsumeRequestedWebUrl={(seq) => consumeRequestedWebUrl(seq)}
        requestedArtifact={requestedArtifact}
        onConsumeRequestedArtifact={() => setRequestedArtifact(null)}
        requestedPlanReview={requestedPlanReview}
        onConsumeRequestedPlanReview={() => setRequestedPlanReview(null)}
        activePlanReview={activePlanReview}
        resolvedPlanReview={agentWorkflow.lastResolvedPlanReview}
        onApprovePlanReview={async (sessionId, reviewId) => {
          await agentWorkflow.resolvePlanReview(sessionId, { reviewId, action: "approve" });
        }}
        requestedSidechat={requestedSidechat}
        onConsumeRequestedSidechat={() => setRequestedSidechat(null)}
        onOpenSidechat={(replaceGuideId) =>
          void app.handleStartSidechat({ replaceGuideId, reuseEmpty: true, toastScope: "right" })
        }
        sidechats={agentPowerTools.sidechats}
        onSendSidechatMessage={agentPowerTools.sendSidechatMessage}
        onStopSidechat={agentPowerTools.stopSidechat}
        onCloseSidechat={agentPowerTools.closeSidechat}
        onInsertSidechatReply={(replyText) => {
          const clean = replyText.trim();
          if (!clean) return;
          app.setInput((prev) => (prev.trim() ? `${prev}\n\n${clean}` : clean));
          if (nav.rightFullscreen) nav.setRightFullscreen(false);
          requestAnimationFrame(() => {
            document.querySelector<HTMLTextAreaElement>(".vl-main .composer-textarea")?.focus();
          });
        }}
        subagentCollab={{
          requestedSubagent,
          onConsumeRequestedSubagent: () => setRequestedSubagent(null),
          subagents: agentCollab.subagents,
          parentSessionTitle: app.activeSession?.title,
          onInterruptSubagent: agentCollab.interruptSubagent,
          onSendSubagentMessage: agentCollab.sendSubagentMessage,
        }}
        fileChangedSignal={stream.fileChangedSignal}
        fullscreen={nav.rightbarFullscreen}
        onToggleFullscreen={() => nav.setRightFullscreen((v) => !v)}
        onCollapse={() => {
          nav.setRightFullscreen(false);
          if (agentPage) agent.focus();
          setShowRightPane(false);
        }}
        drafts={thisProjectDrafts}
        onRefreshDrafts={refreshDrafts}
        inlineAiStatusByFile={inlineAiStatusByFile}
        onInlineAiRewrite={actions.handleRunInlineAiRewrite}
        onOpenInlineAiReply={actions.handleOpenInlineAiReply}
        allowChatTodo={loom.loomEnabled}
        onAskAiForSelection={async (prompt, reference) => {
          if (reference?.kind === "loom_note") {
            const current = () =>
              nav.displayedProjectId.current === activeProjectId &&
              app.activeSessionRef.current === app.activeSessionId;
            if (!current() || !(await nav.setNavTab("chat")) || !current()) return false;
            insertChatPrompt(prompt, reference);
          } else {
            if (!(await nav.moveToChat(prompt))) return false;
            setAttachments((previous) => addReference(previous, reference));
          }
          if (nav.rightFullscreen) nav.setRightFullscreen(false);
          return true;
        }}
        onAttachFileToChat={(att) => {
          setAttachments((prev) => addReference(prev, att));
          if (nav.rightFullscreen) nav.setRightFullscreen(false);
          requestAnimationFrame(() => {
            document.querySelector<HTMLTextAreaElement>(".vl-main .composer-textarea")?.focus();
          });
        }}
        onAttachImageToChat={(att) => {
          setAttachments((prev) => [...prev, att]);
          if (nav.rightFullscreen) nav.setRightFullscreen(false);
        }}
        onOpenInSpace={nav.openSpaceFile}
        onOpenGlobalSearch={(query) => app.openPaletteWith({ mode: "content", query: query ?? "" })}
      />
    </>
  );
}
