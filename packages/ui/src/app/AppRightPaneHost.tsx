import React from "react";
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
      loomEnabled={loom.loomEnabled}
      loomProfileId={loom.activeLoomProfile?.id ?? null}
      loomOverview={loom.loomOverview}
      loom2Docs={loom.loom2Snapshot?.docs ?? []}
      loom2Actions={loom.loom2Actions}
      onRefreshLoom={loom.refreshLoomOverview}
      onRefreshLoom2={async () => {
        await loom.refreshLoom2State(activeProjectId);
        loom.setLoom2RefreshSignal((n) => n + 1);
      }}
      onOpenLoomView={(relPath, loomId) => {
        nav.setNavTab("loom");
        if (loomId && loomId !== loom.activeLoomProfile?.id) void loom.handleSelectLoom(loomId, relPath);
        else if (relPath) void loom.handleSelectLoomFile(relPath);
      }}
      onOpenLoom2DocInMain={(docId) => {
        loom.setLoomSelectedDocId(docId);
        loom.setLoomSubView("docs");
        nav.setNavTab("loom");
      }}
      onOpenTodoActionInMain={(actionId) => {
        loom.focusTodoAction(actionId);
        nav.setNavTab("todo");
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
      onAskAiForSelection={(prompt, reference) => {
        nav.moveToChat(prompt);
        setAttachments((previous) => addReference(previous, reference));
        if (nav.rightFullscreen) nav.setRightFullscreen(false);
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
