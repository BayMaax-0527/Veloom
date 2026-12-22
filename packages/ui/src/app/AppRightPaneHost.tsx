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
    requestedWebUrl,
    setRequestedWebUrl,
    requestedArtifact,
    setRequestedArtifact,
    setShowRightPane,
    thisProjectDrafts,
    refreshDrafts,
    inlineAiStatusByFile,
    setAttachments,
    insertChatPrompt,
  } = app;

  const agentPage = app.navTab === "loom" || app.navTab === "todo";
  const { agent } = app;
  const loomiName = getLoomiDisplayName(app.prefs.preferences.loomiAppearance);
  return (
    <RightWorkbenchPane
      key={activeProjectId || "no-project"}
      initialState={activeProjectId ? rightTabsByProject.current.get(activeProjectId) : undefined}
      onTabsChange={saveRightTabs}
      visible={nav.rightbarVisible}
      projectId={activeProjectId}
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
      onConsumeRequestedFile={() => {
        setRequestedFilePath(null);
        setRequestedFileLine(null);
      }}
      requestedWebUrl={requestedWebUrl}
      onConsumeRequestedWebUrl={() => setRequestedWebUrl(null)}
      requestedArtifact={requestedArtifact}
      onConsumeRequestedArtifact={() => setRequestedArtifact(null)}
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
