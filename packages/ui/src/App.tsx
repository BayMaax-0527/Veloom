import React, { useEffect, useRef, useState } from "react";
import type { LoomActionItem, ProviderId } from "../../shared/src/Types.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { FloatingToastViewport } from "./components/FloatingToast.js";
import { buildTodoQuickContext, isOpenStatus } from "./components/TodoReviewHubHelpers.js";
import { AppUnifiedSidebar } from "./app/AppUnifiedSidebar.js";
import { AppChatMainStage, renderAppComposer, renderAppTimeline } from "./app/AppComposerAndChat.js";
import { AppModalsHost } from "./app/AppModalsHost.js";
import { AppQuickChat } from "./app/AppQuickChat.js";
import { AppRightPaneHost } from "./app/AppRightPaneHost.js";
import { AppTitlebar } from "./app/AppTitlebar.js";
import { LOOM_OVERVIEW_PATH, buildProjectReference } from "./app/AppTypes.js";
import {
  AppPluginsPage,
  LoomWorkbenchV2View,
  SchedulesView,
  SpaceView,
  TodoReviewHubView,
} from "./app/LazyAppViews.js";
import { useAppState } from "./app/UseAppState.js";

type NavTab = "chat" | "todo" | "space" | "loom" | "schedules" | "plugins";

export function App() {
  const app = useAppState();
  const [todoCreating, setTodoCreating] = useState(false);

  const navTab: NavTab = app.navTab;
  const {
    prefs,
    ext,
    loom,
    stream,
    nav,
    actions,
    providers,
    projects,
    setProjects,
    activeProject,
    activeProjectId,
    setActiveProjectId,
    pendingJumpSessionIdRef,
    pendingJumpScheduleTaskIdRef,
    sessions,
    setSessions,
    organization,
    setOrganization,
    searchQuery,
    setSearchQuery,
    activeSession,
    activeSessionId,
    setActiveSessionId,
    activeSessionRef,
    messages,
    setMessages,
    setErrorText,
    setMessageTarget,
    drafts,
    refreshDrafts,
    inlineAiStatusByFile,
    hasAnyInlineAiRunning,
    currentProviderId,
    currentModelId,
    currentThoughtLevel,
    currentProviderConfig,
    draftLoomRef,
    isStreaming,
    streamingSessionId,
    quickSources,
    setQuickSources,
    setQuickOpen,
    setQuickShowTranscript,
    setQuickPinned,
    scheduleView,
    setScheduleView,
    setScheduleTasks,
    selectedScheduleTaskId,
    setSelectedScheduleTaskId,
    selectedScheduleRunId,
    setSelectedScheduleRunId,
    scheduleCreateSignal,
    showRightPane,
    setShowRightPane,
    settingsOpen,
    setSettingsOpen,
    handleOpenLocalFile,
    handleOpenArtifactInSpace,
    shellStyle,
  } = app;

  // Flush previous session to Loom on session switch (contract verified by LoomGapClosureRegression)
  const prevActiveSessionRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevActiveSessionRef.current;
    if (prev && prev !== activeSessionId) {
      void window.veloom.sessions.flushLoom(prev).catch(() => {});
    }
    prevActiveSessionRef.current = activeSessionId;
  }, [activeSessionId]);

  // Subscribe to Loom V2 live updates (global personal Loom)
  useEffect(() => {
    if (!window.veloom?.loom2?.onUpdated) return;
    return window.veloom.loom2.onUpdated(() => {
      void loom.refreshLoom2State();
      loom.setLoom2RefreshSignal((n) => n + 1);
    });
  }, [loom.refreshLoom2State, loom.setLoom2RefreshSignal]);

  // Subscribe to macOS Menu Bar Tray & Desktop Notification deep-link navigation
  useEffect(() => {
    if (!window.veloom?.loom2?.onTrayNavigate) return;
    return window.veloom.loom2.onTrayNavigate(async (payload) => {
      if (payload.settingsSection) {
        app.setSettingsSection(payload.settingsSection as Parameters<typeof app.setSettingsSection>[0]);
        app.setSettingsOpen(true);
        if (!payload.tab) return;
      }
      if (!payload.tab) return;
      if (!(await nav.setNavTab(payload.tab))) return;
      if (payload.projectId && payload.projectId !== activeProjectId) {
        if (payload.sessionId) pendingJumpSessionIdRef.current = payload.sessionId;
        if (payload.tab === "schedules" && payload.scheduleTaskId) {
          pendingJumpScheduleTaskIdRef.current = payload.scheduleTaskId;
        }
        setActiveProjectId(payload.projectId);
      } else if (payload.sessionId) {
        setActiveSessionId(payload.sessionId);
      }
      if (payload.tab === "todo" && payload.actionId) {
        loom.focusTodoAction(payload.actionId);
      } else if (payload.tab === "loom" && payload.runCycle) {
        void loom.handleRunLoom2FastCycle();
      } else if (payload.tab === "schedules" && payload.scheduleTaskId) {
        setScheduleView("all");
        if (!payload.projectId || payload.projectId === activeProjectId) {
          setSelectedScheduleTaskId(payload.scheduleTaskId);
        }
      }
    });
  }, [
    activeProjectId,
    app.setSettingsOpen,
    app.setSettingsSection,
    loom.handleRunLoom2FastCycle,
    loom.focusTodoAction,
    nav.setNavTab,
    pendingJumpSessionIdRef,
    pendingJumpScheduleTaskIdRef,
    setActiveProjectId,
    setActiveSessionId,
    setScheduleView,
    setSelectedScheduleTaskId,
  ]);

  function openTodoInQuickAi(action: LoomActionItem) {
    const ctx = buildTodoQuickContext(action);
    nav.askHere(ctx.text, undefined, ctx.label, { kind: "todo", actionId: ctx.actionId });
  }

  // Plan execution contract verified by LoomPlanExecutionRegression.test.ts:
  // opens vl-quick-panel (setQuickOpen(true)) without switching navTab to "chat"
  async function handleApproveAndRunPlan(actionId: string, providerId?: ProviderId) {
    let targetProjectId = activeProjectId;
    let ensuredProject = null as Awaited<ReturnType<typeof window.veloom.projects.ensureDefault>> | null;
    if (!targetProjectId) {
      ensuredProject = await window.veloom.projects.ensureDefault();
      targetProjectId = ensuredProject.id;
      nav.displayedProjectId.current = ensuredProject.id;
    }
    const res = await window.veloom.loom2.approveAndStartPlan(targetProjectId, {
      actionId,
      providerId,
    });
    if (ensuredProject) {
      pendingJumpSessionIdRef.current = res.session.id;
      setProjects((prev) =>
        prev.some((p) => p.id === ensuredProject!.id) ? prev : [ensuredProject!, ...prev]
      );
      setActiveProjectId(ensuredProject.id);
    }
    setSessions((prev) => [res.session, ...prev.filter((s) => s.id !== res.session.id)]);
    activeSessionRef.current = res.session.id;
    setActiveSessionId(res.session.id);
    setQuickOpen(true);
    setQuickShowTranscript(true);
    void loom.refreshLoom2State(targetProjectId);
    loom.setLoom2RefreshSignal((n) => n + 1);

    // Fire the background turn inside the bound quick-panel session without jumping away from Todo
    void window.veloom.chat.send(res.session.id, res.promptText).then((sendRes) => {
      if (!sendRes.ok && sendRes.error) {
        setErrorText(sendRes.error);
        loom.setLoom2Feedback({ tone: "error", text: `方案后台执行中断：${sendRes.error}` });
      }
      void loom.refreshLoom2State(targetProjectId);
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorText(msg);
      loom.setLoom2Feedback({ tone: "error", text: `方案后台执行出错：${msg}` });
      void loom.refreshLoom2State(targetProjectId);
    });
  }

  return (
    <div
      className={`vl-shell ${nav.draggingSide ? "vl-resizing" : ""}`}
      data-sidebar-collapsed={nav.sidebarCollapsed ? "true" : undefined}
      data-rightbar-docked={nav.rightbarDocked ? "true" : undefined}
      data-rightbar-fullscreen={nav.rightbarFullscreen ? "true" : undefined}
      style={shellStyle}
    >
      <AppTitlebar
        navTab={navTab}
        sidebarCollapsed={nav.sidebarCollapsed}
        rightbarFullscreen={nav.rightbarFullscreen}
        showRightPane={showRightPane}
        canGoBack={nav.visits.before.length > 0}
        canGoForward={nav.visits.after.length > 0}
        activeProject={activeProject}
        activeSession={activeSession}
        activeSessionId={activeSessionId}
        messageCount={messages.length}
        quickChatReturnTab={nav.quickChatReturnOrigin?.tab ?? null}
        spaceCategory={nav.spaceCategory}
        spaceLocation={nav.spaceLocation}
        pluginsNavView={nav.pluginsNavView}
        installedPluginEntries={ext.installedPluginEntries}
        marketplaceCatalog={ext.marketplace.catalog}
        loomSubView={loom.loomSubView}
        loom2Snapshot={loom.loom2Snapshot}
        loomSelectedDocId={loom.loomSelectedDocId}
        todoSelectedTitle={loom.selectedTodoAction?.title ?? null}
        todoCreating={todoCreating}
        pendingTodoCount={loom.pendingTodoCount}
        onOpenTodo={() => nav.setNavTab("todo")}
        onReturnTodoList={async () => {
          if (!(await nav.saveTodoBeforeLeaving())) return;
          nav.recordVisit();
          loom.setSelectedTodoActionId(null);
          setTodoCreating(false);
        }}
        onReturnLoomHome={() => {
          nav.recordVisit();
          loom.setLoomSelectedDocId(null);
          loom.setLoomHighlightedAnchorId(null);
          loom.setLoomSubView(loom.loomDocReturnTarget === "graph" ? "graph" : "docs");
        }}
        onToggleSidebar={() => nav.setSidebarCollapsed((v) => !v)}
        onTravel={(back) => void nav.travel(back)}
        onBrowseSpaceBreadcrumb={(path, category) => {
          nav.recordVisit();
          nav.browseDirectory(path, category);
        }}
        onOpenPluginHome={nav.openPluginHome}
        onCollapseToQuickChat={() => void nav.collapseBackToQuickChat()}
        onRenameSession={async (id, title) => {
          const updated = await window.veloom.sessions.rename(id, title);
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        }}
        onExportConversation={() => void actions.handleExportConversation()}
        onExportConversationDocx={() => void actions.handleExportConversationDocx()}
        onOpenQuickCapture={() => void window.veloom.quickInbox.openWindow(activeProjectId)}
        onOpenPalette={() => app.openPaletteWith({ mode: "all" })}
        onExpandRightPane={() => {
          nav.setRightFullscreen(false);
          setShowRightPane(true);
        }}
      />

      {/* Unified Single Left Sidebar — Permanent Global Navigation + Inline Project Tree + Footer */}
      <div className="vl-context-track" aria-hidden={nav.sidebarCollapsed}>
        <ErrorBoundary variant="inline" resetKey="unified-sidebar" title="侧边栏渲染异常">
          <AppUnifiedSidebar
            navTab={navTab}
            pendingTodoCount={loom.pendingTodoCount}
            loomRunningCycle={loom.loom2RunningCycle}
            theme={prefs.theme}
            settingsOpen={settingsOpen}
            projects={projects}
            activeProject={activeProject}
            activeProjectId={activeProjectId}
            sessions={sessions}
            activeSessionId={activeSessionId}
            streamingSessionId={streamingSessionId}
            organization={organization}
            searchQuery={searchQuery}
            onSelectNavTab={nav.setNavTab}
            onSearchQueryChange={setSearchQuery}
            onSelectProject={nav.selectProject}
            onPickProject={() => void actions.handlePickProject()}
            onRemoveProject={(id) => void actions.handleRemoveProject(id)}
            onNewSession={() => void actions.handleNewSession()}
            onSelectSession={async (id) => {
              if (!(await nav.setNavTab("chat"))) return;
              if (id !== activeSessionId && navTab === "chat") nav.recordVisit();
              setMessageTarget(null);
              setActiveSessionId(id);
            }}
            onOpenQuickCapture={() => void window.veloom.quickInbox.openWindow(activeProjectId)}
            onToggleTheme={() => prefs.handleChangeThemePreference(prefs.theme === "light" ? "dark" : "light")}
            onOpenUsage={() => {
              app.setSettingsSection("usage");
              setSettingsOpen(true);
            }}
            onOpenSettings={() => setSettingsOpen(true)}
            setSessions={setSessions}
            setActiveSessionId={setActiveSessionId}
            setOrganization={setOrganization}
            refreshSessions={actions.refreshSessions}
          />
        </ErrorBoundary>
      </div>

      {/* Left Sidebar Resize Handle */}
      {!nav.sidebarCollapsed && (
        <div
          className="vl-sidebar-divider"
          data-side="left"
          data-dragging={nav.draggingSide === "left" ? "true" : undefined}
          onMouseDown={(e) => nav.startResize("left", e.clientX)}
        />
      )}

      {/* Rounded White Workbench Card */}
      <section className="vl-workbench">
        <main className="vl-main">
          {nav.visitedSpace && nav.projectReady && (
            <div className="vl-preserved-page" hidden={navTab !== "space"}>
              <SpaceView
                key={activeProjectId}
                active={navTab === "space"}
                onLocationChange={nav.handleSpaceLocation}
                onNavigationCancelled={nav.cancelSpaceNavigation}
                directoryRequest={nav.directoryRequest}
                project={activeProject}
                projects={projects}
                category={nav.spaceCategory}
                categoryCounts={nav.spaceCategoryCounts}
                onSelectCategory={(category) => {
                  if (category !== nav.spaceCategory || nav.spaceLocation.path) nav.recordVisit();
                  nav.browseDirectory("", category);
                }}
                requestedFilePath={nav.requestedSpaceFilePath}
                searchTarget={nav.spaceSearchTarget}
                onConsumeRequestedFile={() => nav.setRequestedSpaceFilePath(null)}
                fileChangedSignal={stream.fileChangedSignal}
                drafts={drafts}
                onRefreshDrafts={refreshDrafts}
                loomEnabled={Boolean(activeProject)}
                onDistillFileToLoom={loom.handleDistillFileToLoom}
                onAttachEntryToChat={(entry) => void actions.handleAttachMediaAssetToChat(entry)}
                onCategoryCountsChange={nav.setSpaceCategoryCounts}
                onSelectProject={nav.selectProject}
                onPickProject={() => void actions.handlePickProject()}
                onAskAiInChat={(prompt, filePath, opts) =>
                  nav.askHere(prompt, buildProjectReference(activeProject, filePath, opts), opts?.sourceLabel)
                }
                inlineAiStatusByFile={inlineAiStatusByFile}
                onInlineAiRewrite={actions.handleRunInlineAiRewrite}
                onOpenInlineAiReply={actions.handleOpenInlineAiReply}
                onOpenFullChat={nav.moveToChat}
              />
            </div>
          )}
          {navTab === "schedules" && (
            <SchedulesView
              backgroundProviderId={prefs.preferences.loomBackgroundProviderId}
              backgroundModelId={prefs.preferences.loomBackgroundModelId}
              project={activeProject}
              providers={providers}
              defaultProviderId={prefs.preferences.defaultProviderId}
              defaultModelId={prefs.preferences.defaultModelId}
              defaultThoughtLevel={prefs.preferences.defaultThoughtLevel}
              activeView={scheduleView}
              onSelectView={(view) => {
                if (view !== scheduleView || selectedScheduleTaskId || selectedScheduleRunId) nav.recordVisit();
                setScheduleView(view);
                setSelectedScheduleTaskId(null);
                setSelectedScheduleRunId(null);
              }}
              selectedTaskId={selectedScheduleTaskId}
              selectedRunId={selectedScheduleRunId}
              createSignal={scheduleCreateSignal}
              latestRunUpdate={stream.latestScheduleRun}
              loomEnabled={loom.loomEnabled}
              onTasksChange={setScheduleTasks}
              onClearSelection={() => {
                setSelectedScheduleTaskId(null);
                setSelectedScheduleRunId(null);
              }}
              onOpenLocalFile={handleOpenLocalFile}
              onOpenLoom={(id) => {
                nav.setNavTab("loom");
                if (id && id !== loom.activeLoomProfile?.id) {
                  void loom.handleSelectLoom(id);
                } else if (loom.loomEnabled) {
                  void loom.handleSelectLoomFile(LOOM_OVERVIEW_PATH);
                }
              }}
              onDistillRunToLoom={(taskName, output) =>
                loom.handleDistillContentToLoom(output, `定时任务「${taskName}」运行产出`)
              }
            />
          )}
          {navTab === "todo" && (
            <TodoReviewHubView
              key={loom.selectedTodoAction?.actionId ?? "catalog"}
              nowMs={loom.todoNowMs}
              creatingTodo={todoCreating}
              project={activeProject}
              actions={loom.loom2Actions}
              action={loom.selectedTodoAction}
              activeCategory={loom.todoCategory}
              searchQuery={loom.todoSearchQuery}
              createSignal={loom.todoCreateSignal}
              loading={loom.loom2Loading}
              providers={providers}
              defaultProviderId={prefs.preferences.defaultProviderId}
              runningCycle={loom.loom2RunningCycle}
              cycleFeedback={loom.loom2Feedback}
              onClearCycleFeedback={() => loom.setLoom2Feedback(null)}
              onSearchQueryChange={(q) => loom.setTodoSearchQuery(q)}
              onBackToList={() => loom.setSelectedTodoActionId(null)}
              onCreatingChange={setTodoCreating}
              onPickProject={() => void actions.handlePickProject()}
              onRefresh={async () => {
                await loom.refreshLoom2State(activeProjectId);
                loom.setLoom2RefreshSignal((n) => n + 1);
              }}
              onRunFastCycle={loom.handleRunLoom2FastCycle}
              onSelectCategory={async (category) => {
                if (!(await nav.saveTodoBeforeLeaving())) return;
                loom.setTodoCategory(category);
                loom.setSelectedTodoActionId(null);
                setTodoCreating(false);
              }}
              onSelectAction={(actionId) => {
                loom.setSelectedTodoActionId(actionId);
              }}
              onTodoCreated={(created) => {
                if (
                  loom.todoCategory !== "open" &&
                  loom.todoCategory !== created.domainScope
                ) {
                  loom.setTodoCategory("open");
                }
                loom.setSelectedTodoActionId(null);
              }}
              onInspectStarMap={async (actionId) => {
                if (!(await nav.setNavTab("loom"))) return;
                loom.setLoomSubView("graph");
                loom.setLoomStarMapMode("focus");
                loom.setLoomFocusedCoreId(actionId);
              }}
              onOpenLoomDoc={async (docId, anchorId) => {
                if (!(await nav.setNavTab("loom"))) return;
                loom.setLoomDocReturnTarget("list");
                loom.setLoomSelectedDocId(docId);
                loom.setLoomHighlightedAnchorId(anchorId ?? null);
                loom.setLoomSubView("docs");
              }}
              onOpenLoomPanorama={async () => {
                if (!(await nav.setNavTab("loom"))) return;
                loom.setLoomSubView("graph");
                loom.setLoomStarMapMode("panorama");
                loom.setLoomFocusedCoreId(null);
              }}
              onOpenSpaceFile={handleOpenArtifactInSpace}
              onApproveAndRunPlan={handleApproveAndRunPlan}
              onOpenPlanQuickPanel={actions.handleOpenPlanQuickPanel}
              onStageDraftToRevision={actions.handleStageDraftToRevision}
              onOpenQuickChatPrompt={(prompt) => {
                nav.askHere(prompt, undefined, "草稿改写");
              }}
              onDelegateTodoToQuickAi={openTodoInQuickAi}
            />
          )}
          {navTab === "loom" && (
            <LoomWorkbenchV2View
              inboxRequest={app.inboxRequest}
              onInboxRequestHandled={() => app.setInboxRequest(null)}
              project={activeProject}
              snapshot={loom.loom2Snapshot}
              subView={loom.loomSubView}
              activeRoleFilter={loom.loomDocRoleFilter}
              searchQuery={loom.loomDocSearchQuery}
              docReturnTarget={loom.loomDocReturnTarget}
              starMapMode={loom.loomStarMapMode}
              focusedCoreId={loom.loomFocusedCoreId}
              selectedDocId={loom.loomSelectedDocId}
              highlightedAnchorId={loom.loomHighlightedAnchorId}
              refreshSignal={loom.loom2RefreshSignal}
              loading={loom.loom2Loading}
              runningCycle={loom.loom2RunningCycle}
              cycleFeedback={loom.loom2Feedback}
              onClearCycleFeedback={() => loom.setLoom2Feedback(null)}
              onSearchQueryChange={(q) => loom.setLoomDocSearchQuery(q)}
              onPickProject={() => void actions.handlePickProject()}
              onOpenPlugins={() => nav.openPluginHome()}
              onSubViewChange={(view) => loom.setLoomSubView(view)}
              onOpenStarMap={() => {
                loom.setLoomSelectedDocId(null);
                loom.setLoomHighlightedAnchorId(null);
                loom.setLoomSubView("graph");
              }}
              onSelectRoleFilter={(role) => {
                loom.setLoomDocRoleFilter(role);
                loom.setLoomSelectedDocId(null);
                loom.setLoomHighlightedAnchorId(null);
                loom.setLoomSubView("docs");
              }}
              onStarMapModeChange={(mode, coreId) => {
                loom.setLoomStarMapMode(mode);
                loom.setLoomFocusedCoreId(coreId ?? null);
              }}
              onSelectDoc={(docId, anchorId, returnTarget) => {
                if (returnTarget) loom.setLoomDocReturnTarget(returnTarget);
                loom.setLoomSelectedDocId(docId);
                loom.setLoomHighlightedAnchorId(anchorId ?? null);
              }}
              onOpenTodoAction={(actionId) => {
                loom.focusTodoAction(actionId);
                nav.setNavTab("todo");
              }}
              onRefreshAll={async () => {
                await loom.refreshLoom2State(activeProjectId);
                loom.setLoom2RefreshSignal((n) => n + 1);
              }}
              onRunFastCycle={loom.handleRunLoom2FastCycle}
              onRunSlowGardener={loom.handleRunLoom2SlowGardener}
              onAskHere={(prompt, label) => nav.askHere(prompt, undefined, label, { kind: "loom" })}
            />
          )}
          {navTab === "plugins" && <AppPluginsPage app={app} />}
          {navTab === "chat" && <AppChatMainStage app={app} />}
        </main>

        {nav.quickAvailable && (
          <AppQuickChat
            quickRootRef={nav.quickRootRef}
            quickLauncherRef={nav.quickLauncherRef}
            quickVisible={nav.quickVisible}
            quickTranscriptActive={nav.quickTranscriptActive}
            quickDocked={nav.quickDocked}
            canDock={nav.columns.canDock}
            isStreaming={isStreaming}
            hasAnyInlineAiRunning={hasAnyInlineAiRunning}
            hasTranscript={messages.length > 0 || isStreaming}
            quickSources={quickSources}
            sessions={sessions}
            activeSession={activeSession}
            activeSessionId={activeSessionId}
            providers={providers}
            currentProviderId={currentProviderId}
            currentProviderConfig={currentProviderConfig}
            currentModelId={currentModelId}
            currentThoughtLevel={currentThoughtLevel}
            loomReferenceEnabled={activeSession ? Boolean(activeSession.loomReferenceEnabled) : draftLoomRef}
            onRememberQuickFocus={nav.rememberQuickFocus}
            onOpenQuick={() => {
              if (
                navTab === "todo" &&
                loom.selectedTodoAction &&
                isOpenStatus(loom.selectedTodoAction.status)
              ) {
                openTodoInQuickAi(loom.selectedTodoAction);
              } else {
                setQuickOpen(true);
              }
            }}
            onCollapseQuick={nav.collapseQuickChat}
            onDropFilesToQuick={(files, extraPaths) => void app.handleDropFilesToQuick(files, extraPaths)}
            onShowTranscript={setQuickShowTranscript}
            onTogglePinned={() => setQuickPinned((v) => !v)}
            onExpandFullChat={nav.expandQuickChat}
            onRemoveQuickSource={(source) =>
              setQuickSources((previous) => previous.filter((s) => s !== source))
            }
            onSelectSession={(id) => {
              activeSessionRef.current = id;
              setActiveSessionId(id);
              setQuickShowTranscript(true);
            }}
            onCreateNewSession={() => {
              activeSessionRef.current = null;
              setActiveSessionId(null);
              setMessages([]);
              setQuickShowTranscript(false);
            }}
            onSelectProvider={(id) => void actions.handleSelectProvider(id)}
            onSelectModel={(modelId) => void actions.handleSelectModel(modelId)}
            onSelectThoughtLevel={(level) => void actions.handleSelectThoughtLevel(level)}
            onToggleLoomReference={() => void actions.handleToggleLoomReference()}
            renderComposer={(inline, hero, quickMode, quickSlots) =>
              renderAppComposer(app, inline, hero, quickMode, quickSlots)
            }
            renderTimeline={(inline) => renderAppTimeline(app, inline)}
          />
        )}

        {(nav.rightbarDocked || nav.quickDocked) && (
          <div
            className="vl-sidebar-divider"
            data-side="right"
            data-dragging={nav.draggingSide === "right" ? "true" : undefined}
            onMouseDown={(e) => nav.startResize("right", e.clientX)}
          />
        )}

        {nav.projectReady && (
          <ErrorBoundary variant="panel" resetKey={activeProjectId ?? "right-pane"} title="右侧工作台异常">
            <AppRightPaneHost app={app} />
          </ErrorBoundary>
        )}
      </section>

      <AppModalsHost app={app} />
      <FloatingToastViewport scope="app" />
    </div>
  );
}
