import type { VeloomApi } from "@veloom/shared";
import { useEffect, useMemo, useRef } from "react";
import { AppChatMainStage, renderAppComposer, renderAppTimeline } from "./app/AppComposerAndChat.js";
import { AppModalsHost } from "./app/AppModalsHost.js";
import { AppQuickChat } from "./app/AppQuickChat.js";
import { AppRightPaneHost } from "./app/AppRightPaneHost.js";
import { AppTitlebar } from "./app/AppTitlebar.js";
import { buildProjectReference, WorkbenchComposerContext } from "./app/AppTypes.js";
import { AppUnifiedSidebar } from "./app/AppUnifiedSidebar.js";
import { AppPluginsPage, ProactiveAgentView, SchedulesView, SpaceView } from "./app/LazyAppViews.js";
import { registerEmptySessionRightPaneCleaner } from "./app/UseAppRestoreSync.js";
import { useAppState } from "./app/UseAppState.js";
import { useT } from "./app/UseLocale.js";
import { ComputerUseLiveOverlay } from "./components/ComputerUseLiveOverlay.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { FloatingToastViewport } from "./components/FloatingToast.js";
import { HistoryPreview } from "./components/HistoryPreview.js";
import { normalizeSettingsTarget } from "./components/SettingsSectionMeta.js";
import { getVeloomClient, tryGetVeloomClient } from "./services/VeloomClient.js";

type NavTab = "chat" | "todo" | "space" | "loom" | "schedules" | "plugins";

export function App() {
  const { t } = useT();
  const app = useAppState();
  const { agent } = app;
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
    handleOpenLocalFile,
    shellStyle,
  } = app;

  // Subscribe to Loom V2 live updates (global personal Loom)
  useEffect(() => {
    const onUpdated = tryGetVeloomClient()?.loom2?.onUpdated;
    if (!onUpdated) return;
    return onUpdated(({ reason }) => {
      if (reason === "settings") {
        void getVeloomClient()
          .settings.getPreferences()
          .then(prefs.setPreferences)
          .catch(() => {});
      }
      void loom.refreshLoom2State();
      loom.setLoom2RefreshSignal((n) => n + 1);
    });
  }, [loom.refreshLoom2State, loom.setLoom2RefreshSignal, prefs.setPreferences]);

  // Subscribe to macOS Menu Bar Tray & Desktop Notification deep-link navigation
  const pendingPrefillRef = useRef<{
    projectId: string | null;
    sessionId: string | null;
    prompt: string;
  } | null>(null);
  const trayNavigateRef = useRef<
    (payload: Parameters<Parameters<VeloomApi["loom2"]["onTrayNavigate"]>[0]>[0]) => Promise<void>
  >(async () => {});
  trayNavigateRef.current = async (payload) => {
    if (payload.settingsSection) {
      const target = normalizeSettingsTarget(payload.settingsSection);
      app.openSettings(target.section, {
        providersTab: target.modelsTab === "usage" ? "usage" : undefined,
        dataTab: target.dataTab,
      });
      if (!payload.tab) return;
    }
    if (!payload.tab) return;
    const hasLoomiTarget = Boolean(
      (payload.tab === "todo" || payload.tab === "loom") &&
        (payload.cardId || payload.workId || payload.productId || payload.actionId)
    );
    const targetTab = hasLoomiTarget && payload.tab === "todo" ? "loom" : payload.tab;
    if (!(await nav.setNavTab(targetTab, payload.projectId))) return;
    const switchingProject = Boolean(payload.projectId && payload.projectId !== activeProjectId);
    const switchingSession = Boolean(payload.sessionId && payload.sessionId !== activeSessionId);
    if (switchingProject && payload.projectId) {
      if (payload.sessionId) pendingJumpSessionIdRef.current = payload.sessionId;
      if (payload.tab === "schedules" && payload.scheduleTaskId) {
        pendingJumpScheduleTaskIdRef.current = payload.scheduleTaskId;
      }
      setActiveProjectId(payload.projectId);
    } else if (payload.sessionId) {
      setActiveSessionId(payload.sessionId);
    }
    if (payload.openBrief) agent.setFilter("all");
    if (payload.openScope) app.requestScope((v) => v + 1);
    if (payload.prefillPrompt) {
      if (switchingProject || switchingSession) {
        pendingPrefillRef.current = {
          projectId: payload.projectId ?? activeProjectId ?? null,
          sessionId: payload.sessionId ?? null,
          prompt: payload.prefillPrompt,
        };
      } else {
        app.setInput(payload.prefillPrompt);
      }
    }
    if (payload.filePath) {
      if (targetTab === "space") {
        await nav.openSpaceFileInProject(payload.filePath, payload.projectId);
      } else {
        void handleOpenLocalFile(payload.filePath);
      }
    }
    if (
      (payload.tab === "todo" || payload.tab === "loom") &&
      (payload.cardId || payload.workId || payload.productId || payload.actionId)
    ) {
      const workId = payload.workId ?? payload.actionId;
      if (payload.cardId || payload.productId) {
        agent.focus({ cardId: payload.cardId, workId, productId: payload.productId });
      } else if (workId) {
        agent.focusWork(workId);
      }
      app.setRightPaneOpenForScope("loomi", true);
    } else if (payload.tab === "loom" && payload.runCycle) {
      void loom.handleRunLoom2FastCycle();
    } else if (payload.tab === "schedules" && payload.scheduleTaskId) {
      setScheduleView("all");
      if (!payload.projectId || payload.projectId === activeProjectId) {
        setSelectedScheduleTaskId(payload.scheduleTaskId);
      }
    }
  };
  useEffect(() => {
    const pending = pendingPrefillRef.current;
    if (!pending) return;
    if (pending.projectId && activeProjectId !== pending.projectId) return;
    if (pending.sessionId && activeSessionId !== pending.sessionId) return;
    pendingPrefillRef.current = null;
    app.setInput(pending.prompt);
  }, [activeProjectId, activeSessionId, app.setInput]);

  useEffect(() => {
    const onTrayNavigate = tryGetVeloomClient()?.loom2?.onTrayNavigate;
    if (!onTrayNavigate) return;
    return onTrayNavigate((payload) => {
      void trayNavigateRef.current(payload);
    });
  }, []);

  useEffect(() => {
    if (navTab !== "loom" && navTab !== "todo") app.requestScope(0);
  }, [navTab, app.requestScope]);

  useEffect(
    () => registerEmptySessionRightPaneCleaner(app.clearSessionRightPane),
    [app.clearSessionRightPane]
  );

  const workbenchComposerCtx = useMemo(
    () => ({
      enterKeyMode: prefs.preferences.enterKeyMode,
      getProviderLabel: app.getProviderLabel,
    }),
    [prefs.preferences.enterKeyMode, app.getProviderLabel]
  );

  return (
    <>
      <HistoryPreview />
      <div
        className={`vl-shell ${nav.draggingSide ? "vl-resizing" : ""}`}
        data-platform={
          typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent)
            ? "darwin"
            : "other"
        }
        data-loomi={navTab === "loom" || navTab === "todo" || undefined}
        data-sidebar-collapsed={nav.sidebarCollapsed ? "true" : undefined}
        data-rightbar-docked={nav.rightbarDocked ? "true" : undefined}
        data-rightbar-fullscreen={nav.rightbarFullscreen ? "true" : undefined}
        style={shellStyle}
      >
        {/* Unified Single Left Sidebar — Permanent Global Navigation + Inline Project Tree + Footer */}
        <div className="vl-context-track" aria-hidden={nav.sidebarCollapsed}>
          <ErrorBoundary variant="inline" resetKey="unified-sidebar" title={t("ah.err.sidebar")}>
            <AppUnifiedSidebar
              navTab={navTab}
              pendingTodoCount={loom.pendingTodoCount}
              loomRunningCycle={loom.loom2RunningCycle}
              loomiAppearance={prefs.preferences.loomiAppearance}
              theme={prefs.theme}
              settingsOpen={settingsOpen}
              projects={projects}
              activeProject={activeProject}
              activeProjectId={activeProjectId}
              sessions={sessions}
              activeSessionId={activeSessionId}
              streamingSessionId={streamingSessionId}
              streamingSessionIds={app.streamingSessionIds}
              organization={organization}
              searchQuery={searchQuery}
              onSelectNavTab={(tab) => void nav.setNavTab(tab)}
              onSearchQueryChange={setSearchQuery}
              onSelectProject={nav.selectProject}
              onPickProject={() => void actions.handlePickProject()}
              onCreateShowcase={() => void actions.handleCreateShowcase()}
              onRebindProject={(id, opts) => void actions.handleRebindProject(id, opts)}
              onRemoveProject={(id) => void actions.handleRemoveProject(id)}
              onNewSession={() => void actions.handleNewSession()}
              unsentDraftTitle={app.unsentDraftTitle}
              onSelectDraftSession={() => void actions.handleNewSession()}
              onDiscardDraftSession={app.discardUnsentDraft}
              onSelectSession={async (id) => {
                if (!(await nav.setNavTab("chat"))) return;
                if (id !== activeSessionId && navTab === "chat") nav.recordVisit();
                setMessageTarget(null);
                setActiveSessionId(id);
              }}
              onToggleTheme={() =>
                prefs.handleChangeThemePreference(prefs.theme === "light" ? "dark" : "light")
              }
              providers={providers}
              onOpenUsage={() => app.openSettings("providers", { providersTab: "usage" })}
              onOpenSettings={() => app.openSettings(app.settingsSection)}
              setSessions={setSessions}
              setActiveSessionId={setActiveSessionId}
              onClearSessionRightPane={app.clearSessionRightPane}
              setOrganization={setOrganization}
              refreshSessions={actions.refreshSessions}
            />
          </ErrorBoundary>
        </div>

        {/* Left Sidebar Resize Handle */}
        {!nav.sidebarCollapsed && (
          <div
            className="vl-sidebar-divider"
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t("ah.resizeLeftSidebar")}
            aria-valuemin={240}
            aria-valuemax={Math.round(nav.columns.leftMax)}
            aria-valuenow={Math.round(nav.columns.left)}
            data-side="left"
            data-dragging={nav.draggingSide === "left" ? "true" : undefined}
            onMouseDown={(e) => nav.startResize("left", e.clientX)}
            onKeyDown={(e) => {
              const step = e.shiftKey ? 48 : 16;
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                nav.resizeByKeyboard("left", nav.columns.left - step);
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                nav.resizeByKeyboard("left", nav.columns.left + step);
              } else if (e.key === "Home") {
                e.preventDefault();
                nav.resizeByKeyboard("left", 240);
              } else if (e.key === "End") {
                e.preventDefault();
                nav.resizeByKeyboard("left", nav.columns.leftMax);
              }
            }}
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
                  onAttachEntryToChat={(entry) => void actions.handleAttachMediaAssetToChat(entry)}
                  onCategoryCountsChange={nav.setSpaceCategoryCounts}
                  onSelectProject={nav.selectProject}
                  onPickProject={() => void actions.handlePickProject()}
                  onAskAiInChat={(prompt, filePath, opts) =>
                    nav.askHere(
                      prompt,
                      buildProjectReference(activeProject, filePath, opts),
                      opts?.sourceLabel
                    )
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
                onOpenSettings={() => app.openSettings("providers", { providersTab: "api" })}
                onRepairCredentials={(profileId) =>
                  app.openSettings("providers", { providersTab: "api", repairProfileId: profileId })
                }
                backgroundProviderId={prefs.preferences.loomBackgroundProviderId}
                backgroundModelId={prefs.preferences.loomBackgroundModelId}
                project={activeProject}
                providers={providers}
                defaultProviderId={prefs.preferences.defaultProviderId}
                defaultModelId={prefs.preferences.defaultModelId}
                defaultThoughtLevel={prefs.preferences.defaultThoughtLevel}
                activeView={scheduleView}
                onSelectView={(view) => {
                  if (view !== scheduleView || selectedScheduleTaskId || selectedScheduleRunId)
                    nav.recordVisit();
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
                  void nav.setNavTab("loom").then((ok) => {
                    if (!ok) return;
                    agent.setFilter("all");
                    if (id && id !== "SUMMARY.md") {
                      agent.focusWork(id);
                      app.setRightPaneOpenForScope("loomi", true);
                    } else {
                      agent.focus(undefined);
                    }
                  });
                }}
                onDistillRunToLoom={(taskName, output) =>
                  loom.handleDistillContentToLoom(output, t("ah.app.scheduleRunOutput", { name: taskName }))
                }
              />
            )}
            {(navTab === "loom" || navTab === "todo") && (
              <ProactiveAgentView
                requests={stream.loomiElicitations}
                respond={stream.respondToLoomi}
                permissions={stream.loomiPermissions}
                respondPermission={stream.respondPermissionToLoomi}
                cuaMonitor={app.cuaMonitor}
                defaultProviderId={prefs.preferences.defaultProviderId}
                defaultModelId={prefs.preferences.defaultModelId}
                agent={agent}
                snapshot={loom.loom2Snapshot}
                loadError={loom.loom2Error}
                defaultDomain={prefs.preferences.agent?.defaultTodoDomain ?? "work"}
                enterKeyMode={prefs.preferences.enterKeyMode}
                promptTemplates={prefs.preferences.promptTemplates ?? []}
                running={loom.loom2RunningCycle}
                loomiAppearance={prefs.preferences.loomiAppearance}
                onUpdateLoomiAppearance={(patch) =>
                  void prefs.handleUpdatePreferences({ loomiAppearance: patch })
                }
                rightPaneOpen={nav.rightbarVisible}
                onToggleRightPane={() => {
                  nav.setRightFullscreen(false);
                  if (nav.rightbarVisible) {
                    agent.focus();
                    setShowRightPane(false);
                  } else {
                    setShowRightPane(true);
                  }
                }}
                onPreviewArtifact={(lang, code, title, location) => {
                  nav.setRightFullscreen(false);
                  agent.focus();
                  setShowRightPane(true);
                  const normalizedLocation = location
                    ? { owner: location.owner, slot: location.slot }
                    : undefined;
                  app.setRequestedArtifact({
                    lang,
                    code,
                    title,
                    location: normalizedLocation,
                    seq: Date.now(),
                  });
                }}
                onRefresh={loom.refreshLoom2State}
                onRun={loom.handleRunLoom2FastCycle}
                scopeRequest={app.scopeRequest}
                installedPlugins={ext.installedPluginEntries}
                onOpenPluginDetail={(itemKey) => void nav.openPluginView({ kind: "detail", itemKey })}
                onSettings={(tab) => {
                  if (tab === "plugins") void nav.openPluginHome();
                  else if (tab === "models") app.openSettings("loomi_models");
                  else if (tab === "sources") app.openSettings("loomi_sources");
                  else if (tab === "manage") app.openSettings("loomi");
                  else if (tab === "records") app.openSettings("data");
                  else if (tab === "webSearch") app.openSettings("websearch");
                  else app.requestScope((value) => value + 1);
                }}
                project={activeProject ?? projects[0] ?? null}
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
              loomReferenceEnabled={
                activeSession
                  ? activeSession.projectId === activeProjectId && Boolean(activeSession.loomReferenceEnabled)
                  : draftLoomRef
              }
              loomEnabled={loom.loomEnabled}
              onRememberQuickFocus={nav.rememberQuickFocus}
              onOpenQuick={() => setQuickOpen(true)}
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
                actions.resetDraftSession();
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
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label={t("ah.resizeRightPane")}
              aria-valuemin={240}
              aria-valuemax={Math.round(nav.columns.rightMax)}
              aria-valuenow={Math.round(nav.columns.right)}
              data-side="right"
              data-dragging={nav.draggingSide === "right" ? "true" : undefined}
              onMouseDown={(e) => nav.startResize("right", e.clientX)}
              onKeyDown={(e) => {
                const step = e.shiftKey ? 48 : 16;
                if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  nav.resizeByKeyboard("right", nav.columns.right + step);
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  nav.resizeByKeyboard("right", nav.columns.right - step);
                } else if (e.key === "Home") {
                  e.preventDefault();
                  nav.resizeByKeyboard("right", 240);
                } else if (e.key === "End") {
                  e.preventDefault();
                  nav.resizeByKeyboard("right", nav.columns.rightMax);
                }
              }}
            />
          )}

          {nav.projectReady && (
            <ErrorBoundary
              variant="panel"
              resetKey={activeProjectId ?? "right-pane"}
              title={t("ah.err.rightPane")}
            >
              <WorkbenchComposerContext.Provider value={workbenchComposerCtx}>
                <AppRightPaneHost app={app} />
              </WorkbenchComposerContext.Provider>
            </ErrorBoundary>
          )}
        </section>

        {/* Rendered after .vl-workbench in DOM order so Electron/Blink -webkit-app-region: drag
            headers inside the workbench (LoomiHeader, rightbar tabstrip, fullscreen work topbar)
            never overwrite the collapsed top-left no-drag buttons on macOS. */}
        <ErrorBoundary variant="inline" resetKey={navTab} title={t("ah.err.titlebar")}>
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
            onToggleSidebar={() => nav.setSidebarCollapsed((v) => !v)}
            onTravel={(back) => void nav.travel(back)}
            onBrowseSpaceBreadcrumb={(path, category) => {
              nav.recordVisit();
              nav.browseDirectory(path, category);
            }}
            onOpenPluginHome={nav.openPluginHome}
            onCollapseToQuickChat={() => void nav.collapseBackToQuickChat()}
            onRenameSession={async (id, title) => {
              const updated = await getVeloomClient().sessions.rename(id, title);
              setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
            }}
            onExportConversation={() => void actions.handleExportConversation()}
            onExportConversationDocx={() => void actions.handleExportConversationDocx()}
            onOpenPalette={() => app.openPaletteWith({ mode: "all" })}
            onExpandRightPane={() => {
              nav.setRightFullscreen(false);
              setShowRightPane(true);
            }}
          />
        </ErrorBoundary>

        <ErrorBoundary variant="inline" resetKey="cua-live-overlay" title={t("ah.err.cuaOverlay")}>
          <ComputerUseLiveOverlay
            snapshot={app.cuaMonitor}
            rightOffset={nav.rightbarDocked || nav.quickDocked ? nav.columns.right + 28 : 20}
          />
        </ErrorBoundary>
        <ErrorBoundary variant="inline" resetKey="modals-host" title={t("ah.err.modalsHost")}>
          <AppModalsHost app={app} />
        </ErrorBoundary>
        <FloatingToastViewport scope="app" />
      </div>
    </>
  );
}
