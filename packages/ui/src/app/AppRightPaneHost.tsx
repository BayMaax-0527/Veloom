import { RightWorkbenchPane } from "../components/RightWorkbenchPane.js";
import { addReference } from "./AppTypes.js";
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

  return (
    <RightWorkbenchPane
      key={activeProjectId || "no-project"}
      initialState={activeProjectId ? rightTabsByProject.current.get(activeProjectId) : undefined}
      onTabsChange={saveRightTabs}
      visible={nav.rightbarVisible}
      projectId={activeProjectId}
      projectRoot={activeProject?.path ?? null}
      projectName={activeProject?.name ?? null}
      loom2Docs={
        (loom.loomCatalog?.legacy ? loom.loom2Snapshot?.docs : loom.loom2Snapshot?.libraryCards) ?? []
      }
      loomCatalog={loom.loomCatalog ?? null}
      loom2Actions={loom.loom2Actions}
      onRefreshLoom2={async () => {
        await loom.refreshLoom2State(activeProjectId);
        loom.setLoom2RefreshSignal((n) => n + 1);
      }}
      onOpenLoom2DocInMain={async (docId, anchor) => {
        if (!(await nav.setNavTab("loom"))) return;
        loom.setLoomDocReturnTarget("list");
        loom.setLoomSelectedDocId(docId);
        loom.setLoomHighlightedAnchorId(anchor ?? null);
        loom.setLoomSubView(loom.loomCatalog?.matters.has(docId) ? "matters" : "docs");
        if (nav.rightFullscreen) nav.setRightFullscreen(false);
      }}
      onOpenTodoActionInMain={async (actionId) => {
        if (await nav.setNavTab("todo")) loom.focusTodoAction(actionId);
      }}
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
        setShowRightPane(false);
      }}
      drafts={thisProjectDrafts}
      onRefreshDrafts={refreshDrafts}
      inlineAiStatusByFile={inlineAiStatusByFile}
      onInlineAiRewrite={actions.handleRunInlineAiRewrite}
      onOpenInlineAiReply={actions.handleOpenInlineAiReply}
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
