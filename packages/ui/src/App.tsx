import React, { useEffect, useRef, useState } from "react";
import {
  Blocks,
  Clock,
  Folder,
  Layers,
  ListTodo,
  MessageSquare,
  Moon,
  Settings,
  Sun,
} from "lucide-react";
import type { LoomActionItem, ProviderId } from "../../shared/src/Types.js";
import { AuthAlertPill } from "./components/AuthAlertPill.js";
import { flushAllAutoSaves } from "./components/AutoSaveRegistry.js";
import { Composer } from "./components/Composer.js";
import { ComposerFollowUpQueue } from "./components/ComposerFollowUpQueue.js";
import { FloatingToastViewport } from "./components/FloatingToast.js";
import { LoomSidebarV2, LoomWorkbenchV2View } from "./components/LoomWorkbenchV2View.js";
import { PluginsSidebar } from "./components/PluginsSidebar.js";
import { collectDirectorySkills } from "./components/PluginsSkillsDirectory.js";
import { SchedulesSidebar } from "./components/SchedulesSidebar.js";
import { SchedulesView } from "./components/SchedulesView.js";
import { SpaceSidebar } from "./components/SpaceSidebar.js";
import { SpaceView } from "./components/SpaceView.js";
import { buildTodoQuickContext, isOpenStatus } from "./components/TodoReviewHubHelpers.js";
import { TodoReviewHubView, TodoSidebar } from "./components/TodoReviewHubView.js";
import { AppChatSidebar } from "./app/AppChatSidebar.js";
import { AppChatTimeline } from "./app/AppChatTimeline.js";
import { AppModalsHost } from "./app/AppModalsHost.js";
import { AppPluginsPage } from "./app/AppPluginsPage.js";
import { AppQuickChat } from "./app/AppQuickChat.js";
import { AppRightPaneHost } from "./app/AppRightPaneHost.js";
import { AppTitlebar } from "./app/AppTitlebar.js";
import { LOOM_OVERVIEW_PATH, buildProjectReference } from "./app/AppTypes.js";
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
    scroll,
    actions,
    chatMemory,
    providers,
    projects,
    setProjects,
    activeProject,
    activeProjectId,
    setActiveProjectId,
    pendingJumpSessionIdRef,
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
    sessionToast,
    errorText,
    setErrorText,
    messageTarget,
    setMessageTarget,
    drafts,
    refreshDrafts,
    inlineAiStatusByFile,
    hasAnyInlineAiRunning,
    currentProviderId,
    currentModelId,
    currentThoughtLevel,
    currentModeId,
    currentProviderConfig,
    draftLoomRef,
    loadingConfig,
    activeEngineLabel,
    activeLiveTurn,
    isStreaming,
    streamingSessionId,
    pendingPermission,
    activeUsage,
    input,
    setInput,
    attachments,
    setAttachments,
    quickInput,
    setQuickInput,
    quickAttachments,
    setQuickAttachments,
    quickSources,
    setQuickSources,
    setQuickOpen,
    setQuickShowTranscript,
    setQuickPinned,
    setPreviewMessageImage,
    scheduleView,
    setScheduleView,
    scheduleTasks,
    setScheduleTasks,
    selectedScheduleTaskId,
    setSelectedScheduleTaskId,
    scheduleCreateSignal,
    setScheduleCreateSignal,
    showRightPane,
    setShowRightPane,
    setPaletteOpen,
    settingsOpen,
    setSettingsOpen,
    setSettingsSection,
    handleOpenLocalFile,
    handleOpenWebUrl,
    handlePreviewArtifact,
    handleOpenArtifactInSpace,
    getProviderLabel,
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
    return window.veloom.loom2.onTrayNavigate((payload) => {
      if (payload.projectId && payload.projectId !== activeProjectId) {
        if (payload.sessionId) pendingJumpSessionIdRef.current = payload.sessionId;
        setActiveProjectId(payload.projectId);
      } else if (payload.sessionId) {
        setActiveSessionId(payload.sessionId);
      }
      if (payload.tab === "todo") {
        if (payload.actionId) {
          loom.setTodoCategory("open");
          loom.setSelectedTodoActionId(payload.actionId);
        }
        nav.setNavTab("todo");
      } else if (payload.tab === "loom") {
        nav.setNavTab("loom");
        if (payload.runCycle) void loom.handleRunLoom2FastCycle();
      } else if (payload.tab === "schedules") {
        if (payload.scheduleTaskId) {
          setScheduleView("all");
          setSelectedScheduleTaskId(payload.scheduleTaskId);
        }
        nav.setNavTab("schedules");
      } else if (payload.tab === "space") {
        nav.setNavTab("space");
      } else if (payload.tab === "plugins") {
        nav.setNavTab("plugins");
      } else {
        nav.setNavTab("chat");
      }
    });
  }, [
    activeProjectId,
    loom.handleRunLoom2FastCycle,
    loom.setSelectedTodoActionId,
    loom.setTodoCategory,
    nav.setNavTab,
    pendingJumpSessionIdRef,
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

  function renderComposer(
    inline: boolean,
    hero = false,
    quickMode?: "bar" | "panel",
    quickSlots?: { sources?: React.ReactNode; options?: React.ReactNode; collapse?: React.ReactNode }
  ) {
    return (
      <Composer
        variant={hero ? "hero" : "docked"}
        quickMode={quickMode}
        quickSourcesSlot={quickSlots?.sources}
        quickOptionsSlot={quickSlots?.options}
        quickCollapseSlot={quickSlots?.collapse}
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
            ? quickSources.some((s) => s.reference?.promptIntent === "create")
              ? "告诉 AI 想基于此素材生成什么，例如：生成 8 页汇报 PPT…"
              : quickSources.some((s) => s.kind === "todo")
              ? "输入给 AI 的执行要求或补充内容，例如：帮我整理思路、起草邮件或生成方案…"
              : "继续提问，或描述你想完成的任务…"
            : undefined
        }
        showContextBar={!inline && !activeProject}
        acceptDocumentDrop={inline ? nav.quickVisible && !settingsOpen : navTab === "chat" && !settingsOpen}
        value={inline ? quickInput : input}
        onChange={inline ? setQuickInput : setInput}
        attachments={inline ? quickAttachments : attachments}
        onChangeAttachments={inline ? setQuickAttachments : setAttachments}
        projectRoot={activeProject?.path ?? null}
        projectName={activeProject?.name ?? null}
        onPickProject={() => void actions.handlePickProject()}
        loomEnabled={loom.loomEnabled}
        loomOverview={loom.loomOverview}
        loomSpaceDir={loom.loom2Snapshot?.spaceDir ?? null}
        loomDocs={loom.loom2Snapshot?.docs ?? []}
        loomReferenceEnabled={activeSession ? Boolean(activeSession.loomReferenceEnabled) : draftLoomRef}
        onToggleLoomReference={() => void actions.handleToggleLoomReference()}
        availableCommands={
          activeSessionId && stream.commandsBySession[activeSessionId]?.providerId === currentProviderId
            ? stream.commandsBySession[activeSessionId]!.commands
            : currentProviderConfig?.commands ?? []
        }
        skills={ext.skills}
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
        hasContext={inline && quickSources.length > 0}
        sending={actions.sendingKey === (activeSessionId ?? "new:" + (activeProjectId ?? "personal"))}
        enterKeyMode={prefs.preferences.enterKeyMode}
        onSelectProvider={(id) => void actions.handleSelectProvider(id)}
        onSelectModel={(modelId) => void actions.handleSelectModel(modelId)}
        onSelectThoughtLevel={(level) => void actions.handleSelectThoughtLevel(level)}
        onSelectMode={(modeId) => void actions.handleSelectMode(modeId)}
        onOpenEngineSettings={() => {
          setSettingsSection("engines");
          setSettingsOpen(true);
        }}
        onSend={() => void actions.handleSend(inline)}
        onQueueSend={!inline ? chatMemory.enqueueFollowUp : undefined}
        onCancel={() => activeSessionId && void window.veloom.chat.cancel(activeSessionId)}
      />
    );
  }

  function renderTimeline(inline = false) {
    return (
      <AppChatTimeline
        inline={inline}
        messages={messages}
        activeLiveTurn={activeLiveTurn}
        activeUsage={activeUsage}
        activeProject={activeProject}
        activeSession={activeSession}
        pendingPermission={pendingPermission}
        isStreaming={isStreaming}
        loomEnabled={loom.loomEnabled}
        sessionToast={sessionToast}
        errorText={errorText}
        showJumpBottom={scroll.showJumpBottom}
        messageTargetId={messageTarget?.id ?? null}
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
        onRegenerate={(id) => void actions.handleRegenerate(id)}
        onEditResend={actions.handleEditResend}
        onForkFromMessage={(id) => void actions.handleForkFromMessage(id)}
        onExportMessageToSpace={(id) => void actions.handleExportConversation(id)}
        onDistillToLoom={loom.handleDistillContentToLoom}
        onOpenLoomDoc={(docId) => { loom.setLoomSubView("docs"); loom.setLoomSelectedDocId(docId); nav.setNavTab("loom"); }}
        onCreateTodoFromMessage={(content, title, domain) =>
          void loom.handleCreateTodoFromMessage(content, title, domain)
        }
        onPermissionDecision={(optionId) => void actions.handlePermissionDecision(optionId)}
      />
    );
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
        isStreaming={isStreaming}
        compactingSession={actions.compactingSession}
        spaceCategory={nav.spaceCategory}
        spaceLocation={nav.spaceLocation}
        scheduleView={scheduleView}
        pluginsNavView={nav.pluginsNavView}
        providers={providers}
        installedPluginEntries={ext.installedPluginEntries}
        marketplaceCatalog={ext.marketplace.catalog}
        loomSubView={loom.loomSubView}
        loomDocRoleFilter={loom.loomDocRoleFilter}
        loom2Snapshot={loom.loom2Snapshot}
        loomSelectedDocId={loom.loomSelectedDocId}
        todoCategory={loom.todoCategory}
        todoSelectedTitle={loom.selectedTodoAction?.title ?? null}
        todoCreating={todoCreating}
        onReturnTodoList={() => {
          loom.setSelectedTodoActionId(null);
          setTodoCreating(false);
        }}
        onToggleSidebar={() => nav.setSidebarCollapsed((v) => !v)}
        onNewSession={() => void actions.handleNewSession()}
        onTravel={(back) => void nav.travel(back)}
        onBrowseSpaceBreadcrumb={(path, category) => {
          nav.recordVisit();
          nav.browseDirectory(path, category);
        }}
        onOpenPluginHome={nav.openPluginHome}
        onCompactSession={() => void actions.handleCompactSession()}
        onExportConversation={() => void actions.handleExportConversation()}
        onExportConversationDocx={() => void actions.handleExportConversationDocx()}
        onOpenQuickCapture={() => void window.veloom.quickInbox.openWindow(activeProjectId)}
        onOpenPalette={() => setPaletteOpen(true)}
        onExpandRightPane={() => {
          nav.setRightFullscreen(false);
          setShowRightPane(true);
        }}
      />

      {/* Far-left 52px Icon Rail — Permanent Entries */}
      <nav className="vl-rail" aria-label="主导航">
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "chat" ? "page" : undefined}
          title="主页与对话"
          onClick={() => nav.setNavTab("chat")}
        >
          <MessageSquare size={18} />
        </button>
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "todo" ? "page" : undefined}
          title="待办（决策拍板 · 预制草稿授权 · 人工待办）"
          onClick={() => nav.setNavTab("todo")}
        >
          <ListTodo size={18} />
          {loom.pendingTodoCount > 0 && (
            <span className="vl-rail-badge" aria-label={`${loom.pendingTodoCount} 条待处理待办`}>
              {loom.pendingTodoCount > 99 ? "99+" : loom.pendingTodoCount}
            </span>
          )}
        </button>
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "space" ? "page" : undefined}
          title="空间（Markdown · 思维导图 · 文件管理）"
          onClick={() => nav.setNavTab("space")}
        >
          <Folder size={18} />
        </button>
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "loom" ? "page" : undefined}
          title="脉络（脉络星图 · 规则与文档）"
          onClick={() => nav.setNavTab("loom")}
        >
          <Layers size={18} />
        </button>
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "schedules" ? "page" : undefined}
          title="定时任务"
          onClick={() => nav.setNavTab("schedules")}
        >
          <Clock size={18} />
        </button>
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "plugins" ? "page" : undefined}
          title="插件与技能市场（开放 MCP · 官方引擎 · 本地 CLI）"
          onClick={() => nav.setNavTab("plugins")}
        >
          <Blocks size={18} />
        </button>

        <div className="vl-rail-spacer" />

        <button
          type="button"
          className="vl-rail-button"
          title={prefs.theme === "light" ? "切换深色主题" : "切换浅色主题"}
          aria-label={prefs.theme === "light" ? "切换深色主题" : "切换浅色主题"}
          onClick={() => prefs.handleChangeThemePreference(prefs.theme === "light" ? "dark" : "light")}
        >
          {prefs.theme === "light" ? <Moon size={18} /> : <Sun size={18} />}
        </button>
        <button
          type="button"
          className="vl-rail-button"
          aria-expanded={settingsOpen}
          title="设置（外观 · 模型引擎 · 后台权限 · 用量统计 · ⌘,）"
          onClick={() => setSettingsOpen(true)}
        >
          <Settings size={18} />
        </button>
      </nav>

      {/* Left Context Sidebar — Dedicated Sidebar per Permanent Entry */}
      <div className="vl-context-track" aria-hidden={nav.sidebarCollapsed}>
        {navTab === "todo" ? (
          <TodoSidebar
            project={activeProject}
            actions={loom.loom2Actions}
            activeCategory={loom.todoCategory}
            isCreating={todoCreating}
            nowMs={loom.todoNowMs}
            onSelectCategory={async (category) => {
              if (!(await flushAllAutoSaves("todo"))) return;
              loom.setTodoCategory(category);
              loom.setSelectedTodoActionId(null);
              setTodoCreating(false);
            }}
          />
        ) : navTab === "space" ? (
          <SpaceSidebar
            activeProject={activeProject}
            category={nav.spaceCategory}
            counts={nav.spaceCategoryCounts}
            onSelectCategory={(category) => {
              if (category !== nav.spaceCategory || nav.spaceLocation.path) nav.recordVisit();
              nav.browseDirectory("", category);
            }}
          />
        ) : navTab === "loom" ? (
          <LoomSidebarV2
            project={activeProject}
            snapshot={loom.loom2Snapshot}
            subView={loom.loomSubView}
            activeRoleFilter={loom.loomDocRoleFilter}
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
          />
        ) : navTab === "schedules" ? (
          <SchedulesSidebar
            project={activeProject}
            tasks={scheduleTasks}
            activeView={scheduleView}
            selectedTaskId={selectedScheduleTaskId}
            onSelectView={(view) => {
              if (view !== scheduleView || selectedScheduleTaskId) nav.recordVisit();
              setScheduleView(view);
              setSelectedScheduleTaskId(null);
            }}
            onSelectTask={(taskId) => {
              if (taskId !== selectedScheduleTaskId || scheduleView === "history") nav.recordVisit();
              if (scheduleView === "history") setScheduleView("all");
              setSelectedScheduleTaskId(taskId);
            }}
          />
        ) : navTab === "plugins" ? (
          <PluginsSidebar
            activeView={nav.pluginsNavView}
            onSelectView={(view) =>
              view.kind === "marketplace" && !view.category ? nav.openPluginHome() : nav.openPluginView(view)
            }
            installedEntries={ext.installedPluginEntries}
            providers={providers}
            skillsCount={collectDirectorySkills(ext.skills, ext.installedPluginEntries).all.length}
          />
        ) : (
          <AppChatSidebar
            projects={projects}
            activeProject={activeProject}
            activeProjectId={activeProjectId}
            sessions={sessions}
            activeSessionId={activeSessionId}
            streamingSessionId={streamingSessionId}
            organization={organization}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            onSelectProject={(id) => {
              setActiveProjectId(id);
              setSearchQuery("");
            }}
            onPickProject={() => void actions.handlePickProject()}
            onRemoveProject={(id) => void actions.handleRemoveProject(id)}
            onNewSession={() => void actions.handleNewSession()}
            onSelectSession={(id) => {
              if (id !== activeSessionId && navTab === "chat") nav.recordVisit();
              setMessageTarget(null);
              setActiveSessionId(id);
              nav.setNavTab("chat");
            }}
            setSessions={setSessions}
            setActiveSessionId={setActiveSessionId}
            setOrganization={setOrganization}
            refreshSessions={actions.refreshSessions}
          />
        )}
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

      {/* Rounded White Workbench Card (1:1 evercalc-next style) */}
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
                onSelectProject={(id) => {
                  setActiveProjectId(id);
                  setSearchQuery("");
                }}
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
              selectedTaskId={selectedScheduleTaskId}
              createSignal={scheduleCreateSignal}
              latestRunUpdate={stream.latestScheduleRun}
              loomEnabled={loom.loomEnabled}
              onTasksChange={setScheduleTasks}
              onClearSelection={() => setSelectedScheduleTaskId(null)}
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
              onInspectStarMap={(actionId) => {
                loom.setLoomSubView("graph");
                loom.setLoomStarMapMode("focus");
                loom.setLoomFocusedCoreId(actionId);
                nav.setNavTab("loom");
              }}
              onOpenLoomDoc={(docId, anchorId) => {
                loom.setLoomDocReturnTarget("list");
                loom.setLoomSelectedDocId(docId);
                loom.setLoomHighlightedAnchorId(anchorId ?? null);
                loom.setLoomSubView("docs");
                nav.setNavTab("loom");
              }}
              onOpenLoomPanorama={() => {
                loom.setLoomSubView("graph");
                loom.setLoomStarMapMode("panorama");
                loom.setLoomFocusedCoreId(null);
                nav.setNavTab("loom");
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
                const target = loom.loom2Actions.find((a) => a.actionId === actionId);
                if (
                  target &&
                  target.status !== "pending" &&
                  target.status !== "draft_saved" &&
                  target.status !== "plan_saved" &&
                  target.status !== "executing" &&
                  target.status !== "awaiting_review" &&
                  target.status !== "unknown" &&
                  target.status !== "issued"
                ) {
                  loom.setTodoFilter("all");
                }
                loom.setSelectedTodoActionId(actionId);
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
          {navTab === "chat" &&
            (messages.length === 0 && !isStreaming ? (
              <div className="chat-hero-stage">
                <div className="chat-hero-stack">
                  <div className="empty-state hero">
                    <h2>今天想推进什么？</h2>
                  </div>
                  {errorText && <div className="error-banner">{errorText}</div>}
                  <AuthAlertPill
                    refreshSignal={loom.loom2RefreshSignal}
                    pluginAuthProbes={ext.pluginAuthProbes}
                    onOpenTarget={(target) => {
                      if (target.kind === "plugins") {
                        nav.openPluginView({ kind: "detail", itemKey: target.pluginKey });
                      } else {
                        loom.setLoomSubView("situation");
                        nav.setNavTab("loom");
                      }
                    }}
                  />
                  {renderComposer(false, true)}
                </div>
              </div>
            ) : (
              <>
                {renderTimeline(false)}
                <AuthAlertPill
                  refreshSignal={loom.loom2RefreshSignal}
                  pluginAuthProbes={ext.pluginAuthProbes}
                  onOpenTarget={(target) => {
                    if (target.kind === "plugins") {
                      nav.openPluginView({ kind: "detail", itemKey: target.pluginKey });
                    } else {
                      loom.setLoomSubView("situation");
                      nav.setNavTab("loom");
                    }
                  }}
                />
                {renderComposer(false)}
              </>
            ))}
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
            renderComposer={renderComposer}
            renderTimeline={renderTimeline}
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

        {nav.projectReady && <AppRightPaneHost app={app} />}
      </section>

      <AppModalsHost app={app} />
      <FloatingToastViewport scope="app" />
    </div>
  );
}
