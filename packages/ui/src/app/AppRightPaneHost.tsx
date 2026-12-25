import { getLoomiDisplayName } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { RightWorkbenchPane } from "../components/RightWorkbenchPane.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { addReference } from "./AppTypes.js";
import { RightAgentWorkTab } from "./LazyAppViews.js";
import type { AppState } from "./UseAppState.js";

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
      initialState={activeProjectId ? rightTabsByProject.current.get(activeProjectId) : undefined}
      onTabsChange={saveRightTabs}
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
