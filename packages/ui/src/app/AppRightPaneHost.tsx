import { getLoomiDisplayName } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { basenameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import type { WorkbenchForwardToChatPayload } from "@veloom/shared/WorkbenchWindowTypes.js";
import { PanelRightOpen } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { confirmAction } from "../components/ConfirmDialog.js";
import detachedStyles from "../components/DetachedWorkbenchWindow.module.css";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { RightWorkbenchPane } from "../components/RightWorkbenchPane.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { addReference } from "./AppTypes.js";
import { RightAgentWorkTab } from "./LazyAppViews.js";
import type { AppState } from "./UseAppState.js";

const TOP_HEADER_DOCK_WIDTH_PX = 220;
const TOP_HEADER_DOCK_MIN_LEFT_PX = 240;
const TITLEBAR_OFFSET_PX = 40;

function WorkbenchMainHostBridge({ app }: { app: AppState }) {
  const { activeProjectId, nav } = app;
  const [edgeDockActive, setEdgeDockActive] = useState(false);
  const appRef = useRef(app);
  appRef.current = app;
  const pendingCrossProjectForwardRef = useRef<WorkbenchForwardToChatPayload | null>(null);

  // Track right-edge dock target state when dragging detached tabs/windows over collapsed main right edge
  useEffect(() => {
    const onDropTargetUpdated = window.veloom?.workbench?.onDropTargetUpdated;
    if (typeof onDropTargetUpdated !== "function") return;
    return onDropTargetUpdated((state) => {
      setEdgeDockActive(Boolean(state?.active && state.mode === "edge" && state.targetWindowId === "main"));
    });
  }, []);

  // Explicitly clear main's rightEdgeDockRect in useLayoutEffect BEFORE child tab strip useEffect reports tabStripRect
  useLayoutEffect(() => {
    const reportDropZones = window.veloom?.workbench?.reportDropZones;
    if (typeof reportDropZones !== "function" || !nav.rightbarVisible) return;
    setEdgeDockActive(false);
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

  const applyForwardedToMainChat = useCallback(async (payload: WorkbenchForwardToChatPayload) => {
    const cur = appRef.current;
    const { action } = payload;
    const focusComposer = () => {
      requestAnimationFrame(() => {
        document.querySelector<HTMLTextAreaElement>(".vl-main .composer-textarea")?.focus();
      });
    };

    if (!(await cur.nav.setNavTab("chat"))) return;
    if (cur.nav.rightFullscreen) cur.nav.setRightFullscreen(false);

    if (action.type === "send_selection") {
      const clean = action.text.trim();
      if (clean) {
        cur.setInput((prev) => (prev.trim() ? `${prev}\n\n${clean}` : clean));
      }
      if (action.filePath) {
        const name = action.sourceLabel || basenameWorkspacePath(action.filePath);
        cur.setAttachments((prev) =>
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
      cur.setAttachments((prev) => addReference(prev, att));
      if (action.prefillText?.trim()) {
        const prefill = action.prefillText.trim();
        cur.setInput((prev) => (prev.trim() ? `${prev}\n\n${prefill}` : prefill));
      }
      focusComposer();
      return;
    }

    if (action.type === "insert_sidechat_reply") {
      const clean = action.text.trim();
      if (!clean) return;
      cur.setInput((prev) => (prev.trim() ? `${prev}\n\n${clean}` : clean));
      focusComposer();
      return;
    }

    if (action.type === "open_session") {
      if (action.sessionId) {
        cur.setActiveSessionId(action.sessionId);
      }
      if (action.focusComposer) focusComposer();
    }
  }, []);

  // Apply deferred cross-project forward only AFTER activeProjectId has switched cleanly
  useEffect(() => {
    const pending = pendingCrossProjectForwardRef.current;
    if (!pending) return;
    if (pending.projectId && pending.projectId !== activeProjectId) return;
    pendingCrossProjectForwardRef.current = null;
    void applyForwardedToMainChat(pending);
  }, [activeProjectId, applyForwardedToMainChat]);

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
          const confirmed = await confirmAction({
            title: t("dr.wb.crossProjectTitle"),
            description: t("dr.wb.crossProjectDesc", { sourceProject, targetProject }),
            confirmLabel: t("dr.wb.crossProjectSwitchAndSend"),
          });
          if (!confirmed) return;
          if (!sourceProjectRecord) {
            pushFloatingToast(t("dr.wb.forwardFailed"), { tone: "error" });
            return;
          }
          if (payload.action.type === "open_session" && payload.action.sessionId) {
            cur.pendingJumpSessionIdRef.current = payload.action.sessionId;
          }
          pendingCrossProjectForwardRef.current = payload;
          const switched = await cur.nav.selectProject(sourceProjectId);
          if (!switched) {
            pendingCrossProjectForwardRef.current = null;
          }
          return;
        }

        await applyForwardedToMainChat(payload);
      })();
    });
  }, [applyForwardedToMainChat]);

  if (nav.rightbarVisible || !edgeDockActive) return null;
  return (
    <div
      className={detachedStyles.edgeDockPreview}
      data-testid="workbench-edge-dock-preview"
      role="status"
      aria-live="polite"
    >
      <PanelRightOpen size={16} aria-hidden="true" />
      <span className={detachedStyles.edgeDockLabel}>{t("dr.wb.edgeDockHint")}</span>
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
    <RightWorkbenchPane
      key={activeProjectId || "no-project"}
      windowId="main"
      hostOverlay={<WorkbenchMainHostBridge app={app} />}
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
      onRemoteGroupApplied={app.applyRemoteMainGroup}
      visible={nav.rightbarVisible}
      projectId={activeProjectId}
      activeSessionId={app.activeSessionId}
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
  );
}
