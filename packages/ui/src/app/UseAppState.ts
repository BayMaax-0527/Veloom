import type {
  ConversationOrganization,
  MessageRecord,
  ProjectRecord,
  ProviderId,
  ProviderInfo,
  SessionRecord,
} from "@veloom/shared";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pushFloatingToast } from "../components/FloatingToast.js";
import {
  type AppNavTab,
  DEFAULT_ORG,
  FALLBACK_PROVIDER_LABELS,
  resolveProviderDisplayLabel,
} from "./AppTypes.js";
import {
  formatDraftPreviewTitle,
  isPureEmptyDefaultSession,
  makeChatDraftScopeKey,
  sessionHasDraft,
} from "./EmptySessionGuard.js";
import { movedPrompt } from "./ProjectPathChanges.js";
import { useAppKeyboardShortcuts } from "./UseAppKeyboardShortcuts.js";
import { useAppNavigation } from "./UseAppNavigation.js";
import { useAppPreferences } from "./UseAppPreferences.js";
import {
  syncAppStateAfterRestore,
  useDraftProviderDefaults,
  useInlineAiStatusSummary,
  useProjectDraftState,
  useWorkspaceSessionSync,
} from "./UseAppRestoreSync.js";
import { useChatActions } from "./UseChatActions.js";
import { useChatScroll } from "./UseChatScroll.js";
import { useChatSessionMemory, useChatText } from "./UseChatSessionMemory.js";
import { useChatStreamEvents } from "./UseChatStreamEvents.js";
import { useComputerUseMonitor } from "./UseComputerUseMonitor.js";
import { useExtensionsState } from "./UseExtensionsState.js";
import { useLoomState } from "./UseLoomState.js";
import { useChatInputBindings, useMatterDrafts } from "./UseMatterDrafts.js";
import { useOverlayModals, useQuickChatDropHandler } from "./UseOverlayModals.js";
import { useProactiveAgent } from "./UseProactiveAgent.js";
import { useRightPaneHandlers, useRightPaneState } from "./UseRightPaneState.js";
import { useComposerAccess } from "../components/TaskAccessMenu.js";
import { useWorkspaceBootstrap } from "./UseWorkspaceBootstrap.js";
import { loadPersistedWorkspace } from "./WorkspaceSessionStorage.js";

export function useAppState() {
  const [navTab, selectTab] = useState<AppNavTab>(() => {
    const saved = loadPersistedWorkspace().navTab;
    return saved === "todo" ? "loom" : (saved ?? "chat");
  });
  const overlays = useOverlayModals();
  const prefs = useAppPreferences({
    onTogglePalette: overlays.togglePalette,
    onToggleSettings: overlays.toggleSettings,
  });

  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [organization, setOrganization] = useState<ConversationOrganization>(DEFAULT_ORG);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const setSessionToast = useCallback<React.Dispatch<React.SetStateAction<string | null>>>((next) => {
    const resolved = typeof next === "function" ? next(null) : next;
    if (resolved) pushFloatingToast(resolved);
  }, []);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [messageTarget, setMessageTarget] = useState<{ sessionId: string; id: string; query: string } | null>(
    null
  );

  const {
    draftProviderId,
    setDraftProviderId,
    draftModelId,
    setDraftModelId,
    draftThoughtLevel,
    setDraftThoughtLevel,
    draftModeId,
    setDraftModeId,
    draftLoomRef,
    setDraftLoomRef,
    providerConfigs,
    setProviderConfigs,
    loadingConfig,
    setLoadingConfig,
  } = useDraftProviderDefaults(prefs.preferences);

  const {
    input,
    edit: setInput,
    restore: restoreText,
    scopeKey: draftScopeKey,
    readByScope: readScopedDraft,
    writeByScope: writeScopedDraft,
  } = useChatText(activeProjectId, activeSessionId);
  const {
    input: actualQuickInput,
    edit: updateQuickInput,
    restore: restoreQuickText,
    scopeKey: quickDraftScopeKey,
    readByScope: readQuickScopedDraft,
    writeByScope: writeQuickScopedDraft,
  } = useChatText(activeProjectId, activeSessionId, true);
  const rightPane = useRightPaneState(activeProjectId);

  const pendingJumpSessionIdRef = useRef<string | null>(null);
  const pendingJumpScheduleTaskIdRef = useRef<string | null>(null);
  const activeSessionRef = useRef<string | null>(null);
  activeSessionRef.current = activeSessionId;
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId]
  );
  const activeProjectPath = activeProject?.path;
  const activeProjectPathRef = useRef(activeProjectPath);
  activeProjectPathRef.current = activeProjectPath;

  const activeSession = useWorkspaceSessionSync(navTab, activeProjectId, activeSessionId, sessions);
  const currentProviderId: ProviderId = activeSession?.providerId ?? draftProviderId;
  const currentModelId: string | null = activeSession ? activeSession.modelId : draftModelId;
  const currentThoughtLevel: string | null = activeSession ? activeSession.thoughtLevel : draftThoughtLevel;
  const currentModeId: string | null = activeSession ? (activeSession.modeId ?? null) : draftModeId;
  const currentProviderConfig = providerConfigs[currentProviderId] ?? null;
  // Match EnginePicker even when the session follows its provider's default.
  const visibleModelId = currentModelId ?? currentProviderConfig?.currentModelId ?? null;

  const { drafts, setDrafts, inlineAiTasksByFile, setInlineAiTasksByFile, refreshDrafts, thisProjectDrafts } =
    useProjectDraftState(activeProjectPath, activeProjectPathRef);

  const ext = useExtensionsState({ activeProjectPath, activeProjectPathRef, navTab });

  const recordVisitRef = useRef<() => void>(() => {});
  const navigateRef = useRef<(tab: AppNavTab) => void>(() => {});

  const handleSelectChatWithPrompt = useCallback(
    (promptText: string) => {
      setInput(promptText);
      navigateRef.current("chat");
    },
    [setInput]
  );

  const loom = useLoomState({
    activeProjectId,
    navTab,
    loomEnabledPreference: prefs.preferences.loomEnabled,
    recordVisitRef,
    onSelectChatWithPrompt: handleSelectChatWithPrompt,
    setSessionToast,
  });

  const {
    access,
    forgetProjectDrafts,
    hasDraftAttachments,
    clearDraftAttachments,
    attachments,
    setAttachments,
    suggestion,
    dismiss,
    quickAttachments,
    setQuickAttachments,
    quickSuggestion,
    dismissQuick,
    quickSources,
    setQuickSources,
  } = useMatterDrafts(
    activeProjectId,
    activeSessionId,
    loom.loom2Snapshot,
    activeProjectPath,
    (scope, change) => {
      const previous = readScopedDraft(scope);
      const text = movedPrompt(previous, change);
      if (text !== previous) writeScopedDraft(scope, text);
    }
  );
  // The editable suggestion belongs to the live selection, never to the persisted text draft.
  const matterSuggestion = input ? undefined : suggestion;
  const quickInput = actualQuickInput || quickSuggestion || "";
  const setQuickInput = useCallback<typeof updateQuickInput>(
    (change) => {
      if (quickSuggestion) dismissQuick();
      updateQuickInput((prev) =>
        typeof change === "function" ? change(prev || quickSuggestion || "") : change
      );
    },
    [updateQuickInput, quickSuggestion, dismissQuick]
  );

  const handleAppStateRestoredRef = useRef<() => void>(() => {});

  const stream = useChatStreamEvents({
    activeProjectId,
    activeSessionId,
    currentProviderId,
    currentProviderConfig,
    activeProjectPathRef,
    activeSessionRef,
    searchQueryRef,
    navigateRef,
    refreshDrafts,
    refreshLoomOverview: loom.refreshLoomOverview,
    reloadExtensions: ext.reloadExtensions,
    onAppStateRestored: () => handleAppStateRestoredRef.current(),
    setDrafts,
    setShowRightPane: rightPane.setShowRightPane,
    setSystemTheme: prefs.setSystemTheme,
    setProviderConfigs,
    setSessions,
    setMessages,
    setRequestedWebUrl: rightPane.setRequestedWebUrl,
    setPluginAuthProbes: ext.setPluginAuthProbes,
    setInlineAiTasksByFile,
    setErrorText,
  });

  const agent = useProactiveAgent(
    navTab === "loom" || navTab === "todo",
    loom.loom2RefreshSignal,
    activeProjectId
  );
  const cuaMonitor = useComputerUseMonitor();
  const nav = useAppNavigation({
    agent,
    navTab,
    selectTab,
    projects,
    activeProject,
    activeProjectId,
    setActiveProjectId,
    setSearchQuery,
    activeSessionId,
    setActiveSessionId,
    setMessages,
    setErrorText,
    setSessionToast,
    setMessageTarget,
    activeLoomProfileId: loom.activeLoomProfile?.id ?? null,
    loomSelectedFile: loom.loomSelectedFile,
    loomSubView: loom.loomSubView,
    setLoomSubView: loom.setLoomSubView,
    loomSelectedDocId: loom.loomSelectedDocId,
    setLoomSelectedDocId: loom.setLoomSelectedDocId,
    loomHighlightedAnchorId: loom.loomHighlightedAnchorId,
    setLoomHighlightedAnchorId: loom.setLoomHighlightedAnchorId,
    loomDocReturnTarget: loom.loomDocReturnTarget,
    loomFocusedCoreId: loom.loomStarMapMode === "focus" ? loom.loomFocusedCoreId : null,
    restoreLoomFocus: (id) => {
      loom.setLoomStarMapMode(id ? "focus" : "panorama");
      loom.setLoomFocusedCoreId(id);
    },
    setLoomDocReturnTarget: loom.setLoomDocReturnTarget,
    loomDocRoleFilter: loom.loomDocRoleFilter,
    setLoomDocRoleFilter: loom.setLoomDocRoleFilter,
    todoCategory: loom.todoCategory,
    setTodoCategory: loom.setTodoCategory,
    todoProposalId: loom.todoProposalId,
    setTodoProposalId: loom.setTodoProposalId,
    selectedTodoActionId: loom.selectedTodoActionId,
    setSelectedTodoActionId: loom.setSelectedTodoActionId,
    confirmDiscardLoomDirty: loom.confirmDiscardLoomDirty,
    handleSelectLoom: loom.handleSelectLoom,
    openLoomFile: loom.openLoomFile,
    scheduleView: rightPane.scheduleView,
    setScheduleView: rightPane.setScheduleView,
    selectedScheduleTaskId: rightPane.selectedScheduleTaskId,
    setSelectedScheduleTaskId: rightPane.setSelectedScheduleTaskId,
    pendingJumpScheduleTaskIdRef,
    catalog: ext.catalog,
    marketplaceQuery: ext.marketplace.query,
    showRightPane: rightPane.showRightPane,
    setShowRightPane: rightPane.setShowRightPane,
    setRequestedFilePath: rightPane.setRequestedFilePath,
    setRequestedWebUrl: rightPane.setRequestedWebUrl,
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
    quickOpen: overlays.quickOpen,
    setQuickOpen: overlays.setQuickOpen,
    quickShowTranscript: overlays.quickShowTranscript,
    setQuickShowTranscript: overlays.setQuickShowTranscript,
    quickPinned: overlays.quickPinned,
    setQuickPinned: overlays.setQuickPinned,
    setInlineAiTasksByFile,
    flashSessionToast: pushFloatingToast,
  });

  recordVisitRef.current = nav.recordVisit;
  navigateRef.current = nav.setNavTab;

  const { editInput, insertChatPrompt } = useChatInputBindings({
    input,
    setInput,
    setAttachments,
    activeSessionId,
    activeSessionRef,
    activeProjectId,
    displayedProjectId: nav.displayedProjectId,
    suggestion,
    dismiss,
    matterSuggestion,
  });

  const scroll = useChatScroll({
    navTab,
    activeSessionId,
    messages,
    activeLiveTurn: stream.activeLiveTurn,
    pendingPermission: stream.pendingPermission,
    pendingElicitation: stream.pendingElicitation,
    isStreaming: stream.isStreaming,
    messageTarget,
    setMessageTarget,
  });

  useWorkspaceBootstrap({
    setOnboardingOpen: overlays.setOnboardingOpen,
    activeProjectId,
    activeProjectPath,
    searchQuery,
    activeSessionId,
    activeSessionRef,
    pendingJumpSessionIdRef,
    stickToBottomRef: scroll.stickToBottomRef,
    providers,
    currentProviderId,
    refreshDrafts,
    setPreferences: prefs.setPreferences,
    setProviders,
    setDraftProviderId,
    setDraftModelId,
    setDraftThoughtLevel,
    setProjects,
    setLoomRegistry: loom.setLoomRegistry,
    setActiveProjectId,
    setScheduleTasks: rightPane.setScheduleTasks,
    setSelectedScheduleTaskId: rightPane.setSelectedScheduleTaskId,
    setDrafts,
    setErrorText,
    setProviderConfigs,
    setLoadingConfig,
    setSessions,
    setOrganization,
    setActiveSessionId,
    setMessages,
    hydrateEphemeralGrounding: stream.hydrateEphemeralGrounding,
    setShowJumpBottom: scroll.setShowJumpBottom,
    streamingSessionIds: stream.streamingSessionIds,
    hasDraftAttachments,
  });

  const route = { session: activeSessionId ?? "draft", provider: currentProviderId, model: visibleModelId };
  const taskMenu = useComposerAccess(route, activeProject, access.instances?.[route.provider], prefs);
  const chatMemory = useChatSessionMemory({
    task: taskMenu.value,
    choiceFor: taskMenu.choiceFor,
    visibleModelId,
    activeProjectId,
    activeSessionId,
    activeSession,
    sessions,
    access,
    input,
    matterSuggestion,
    attachments,
    setInput,
    setAttachments,
  });

  const clearScopedDraft = useCallback(
    (projectId: string | null, sessionId: string | null) => {
      writeScopedDraft(makeChatDraftScopeKey(projectId, sessionId), "");
      clearDraftAttachments(projectId, sessionId);
    },
    [writeScopedDraft, clearDraftAttachments]
  );

  const actions = useChatActions({
    taskMenu,
    refreshMatterAccess: loom.refreshLoom2State,
    visibleModelId,
    access,
    activeSession,
    restoreText,
    restoreQuickText,
    retainUnsent: chatMemory.retainUnsent,
    navTab,
    preferences: prefs.preferences,
    providers,
    setProviders,
    activeProject,
    activeProjectId,
    activeProjectPathRef,
    displayedProjectId: nav.displayedProjectId,
    setProjects,
    setActiveProjectId,
    sessions,
    setSessions,
    activeSessionId,
    setActiveSessionId,
    activeSessionRef,
    searchQuery,
    setSearchQuery,
    pendingJumpSessionIdRef,
    messages,
    setMessages,
    currentProviderId,
    currentModelId,
    currentThoughtLevel,
    currentModeId,
    draftProviderId,
    setDraftProviderId,
    draftModelId,
    setDraftModelId,
    draftThoughtLevel,
    setDraftThoughtLevel,
    draftModeId,
    setDraftModeId,
    draftLoomRef,
    setDraftLoomRef,
    setProviderConfigs,
    setLoadingConfig,
    hasNativeCompactCommand: stream.hasNativeCompactCommand,
    isStreaming: stream.isStreaming,
    input,
    matterSuggestion,
    setInput,
    attachments,
    setAttachments,
    quickInput,
    setQuickInput,
    quickAttachments,
    setQuickAttachments,
    quickSources,
    setQuickSources,
    quickPrompt: nav.quickPrompt,
    setQuickOpen: overlays.setQuickOpen,
    setQuickShowTranscript: overlays.setQuickShowTranscript,
    setQuickPinned: overlays.setQuickPinned,
    inlineAiTasksByFile,
    setInlineAiTasksByFile,
    pendingPermission: stream.pendingPermission,
    setPendingPermissionsBySession: stream.setPendingPermissionsBySession,
    setDrafts,
    setErrorText,
    setSessionToast,
    setMessageTarget,
    setShowJumpBottom: scroll.setShowJumpBottom,
    stickToBottomRef: scroll.stickToBottomRef,
    setShowRightPane: rightPane.setShowRightPane,
    setRequestedFilePath: rightPane.setRequestedFilePath,
    setNavTab: nav.setNavTab,
    saveBeforeProjectChange: nav.saveBeforeProjectChange,
    recordVisit: nav.recordVisit,
    openSpaceFile: nav.openSpaceFileInProject,
    handleSelectLoomFile: loom.handleSelectLoomFile,
    setLoomSelectedDocId: loom.setLoomSelectedDocId,
    setLoomHighlightedAnchorId: loom.setLoomHighlightedAnchorId,
    setLoomDocReturnTarget: loom.setLoomDocReturnTarget,
    openInboxDate: (date) => overlays.openSettings("data", { loomDate: date }),
    setLoomSubView: loom.setLoomSubView,
    setSelectedTodoActionId: loom.setSelectedTodoActionId,
    focusTodoAction: agent.focusWork,
    focusLoomSelection: agent.focus,
    focusLoomTurn: agent.jumpToTurn,
    setTodoFilter: loom.setTodoFilter,
    rightTabsByProject: rightPane.rightTabsByProject,
    spacesByProject: nav.spacesByProject,
    forgetProjectDrafts,
    clearScopedDraft,
  });

  // Clean up any purely empty DB session when the user leaves it without draft or messages.
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const prevOwnerRef = useRef<{ projectId: string | null; sessionId: string | null; navTab: AppNavTab }>({
    projectId: activeProjectId,
    sessionId: activeSessionId,
    navTab,
  });
  useEffect(() => {
    const prev = prevOwnerRef.current;
    prevOwnerRef.current = { projectId: activeProjectId, sessionId: activeSessionId, navTab };
    const leftSession =
      prev.sessionId &&
      (prev.sessionId !== activeSessionId ||
        prev.projectId !== activeProjectId ||
        (prev.navTab === "chat" && navTab !== "chat"));
    if (!leftSession || !prev.projectId || !prev.sessionId) return;
    const candidate = sessionsRef.current.find(
      (s) => s.id === prev.sessionId && s.projectId === prev.projectId
    );
    if (!candidate) return;
    const hasDraft = sessionHasDraft(prev.projectId, prev.sessionId, readScopedDraft, hasDraftAttachments);
    const isActiveTurn = stream.streamingSessionIds.has(prev.sessionId);
    if (!isPureEmptyDefaultSession(candidate, { hasDraft, isActiveTurn })) return;
    setSessions((list) => list.filter((s) => s.id !== prev.sessionId));
    void window.veloom.sessions.delete(prev.sessionId).catch(() => {});
  }, [
    activeProjectId,
    activeSessionId,
    navTab,
    readScopedDraft,
    hasDraftAttachments,
    stream.streamingSessionIds,
  ]);

  const unsentDraftTitle = useMemo<string | null>(() => {
    if (!activeProjectId) return null;
    const text =
      activeSessionId === null ? input : readScopedDraft(makeChatDraftScopeKey(activeProjectId, null));
    const hasFiles =
      activeSessionId === null ? attachments.length > 0 : hasDraftAttachments(activeProjectId, null);
    if (!text.trim() && !hasFiles) return null;
    return formatDraftPreviewTitle(text);
  }, [activeProjectId, activeSessionId, input, attachments, readScopedDraft, hasDraftAttachments]);

  const discardUnsentDraft = useCallback(() => {
    if (!activeProjectId) return;
    clearScopedDraft(activeProjectId, null);
  }, [activeProjectId, clearScopedDraft]);

  handleAppStateRestoredRef.current = () => {
    void syncAppStateAfterRestore({
      activeProjectId,
      activeSessionRef,
      searchQueryRef,
      setPreferences: prefs.setPreferences,
      setProjects,
      setActiveProjectId,
      setSessions,
      setOrganization,
      setScheduleTasks: rightPane.setScheduleTasks,
      setActiveSessionId,
      setMessages,
      refreshProviders: actions.refreshProviders,
      refreshLoom2State: loom.refreshLoom2State,
      refreshLoomOverview: loom.refreshLoomOverview,
      reloadExtensions: ext.reloadExtensions,
      refreshDrafts,
    });
  };

  const rightPaneHandlers = useRightPaneHandlers({
    activeProject,
    setNavTab: nav.setNavTab,
    openSpaceFile: nav.openSpaceFile,
    setShowRightPane: rightPane.setShowRightPane,
    setRequestedFilePath: rightPane.setRequestedFilePath,
    setRequestedFileLine: rightPane.setRequestedFileLine,
    setRequestedWebUrl: rightPane.setRequestedWebUrl,
    setRequestedArtifact: rightPane.setRequestedArtifact,
  });

  const { inlineAiStatusByFile, hasAnyInlineAiRunning } = useInlineAiStatusSummary(
    thisProjectDrafts,
    inlineAiTasksByFile,
    stream.liveTurns
  );

  const handleDropFilesToQuick = useQuickChatDropHandler({
    activeProjectPath,
    quickAttachments,
    setQuickAttachments,
    setQuickOpen: overlays.setQuickOpen,
  });

  const activeEngineLabel = useMemo(() => {
    const matched = providers.find((p) => p.id === currentProviderId);
    return matched?.label ?? FALLBACK_PROVIDER_LABELS[currentProviderId] ?? currentProviderId;
  }, [providers, currentProviderId]);

  const getProviderLabel = useCallback(
    (providerId: ProviderId | null | undefined) => resolveProviderDisplayLabel(providers, providerId),
    [providers]
  );

  const shellStyle = {
    "--vl-sidebar-width": `${nav.columns.left}px`,
    "--vl-right-width": nav.rightbarDocked || nav.quickDocked ? `${nav.columns.right}px` : "0px",
  } as React.CSSProperties;

  useAppKeyboardShortcuts({
    navTab,
    activeProject,
    activeProjectId,
    setNavTab: nav.setNavTab,
    setShowRightPane: rightPane.setShowRightPane,
    onToggleLoomiRightPane: () => {
      nav.setRightFullscreen(false);
      if (nav.rightbarVisible) {
        agent.focus();
        rightPane.setShowRightPane(false);
      } else {
        rightPane.setShowRightPane(true);
      }
    },
    handleNewSession: actions.handleNewSession,
    openPaletteWith: overlays.openPaletteWith,
  });

  const {
    togglePalette: _togglePalette,
    toggleSettings: _toggleSettings,
    quickOpen: _quickOpen,
    quickShowTranscript: _quickShowTranscript,
    quickPinned: _quickPinned,
    ...publicOverlays
  } = overlays;

  return {
    agent,
    navTab,
    ...publicOverlays,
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
    unsentDraftTitle,
    discardUnsentDraft,
    messages,
    setMessages,
    errorText,
    setErrorText,
    messageTarget,
    setMessageTarget,
    drafts,
    thisProjectDrafts,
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
    activeLiveTurn: stream.activeLiveTurn,
    isStreaming: stream.isStreaming,
    streamingSessionId: stream.streamingSessionId,
    streamingSessionIds: stream.streamingSessionIds,
    pendingPermission: stream.pendingPermission,
    pendingElicitation: stream.pendingElicitation,
    pendingElicitationCount: stream.pendingElicitationCount,
    handleElicitationDecision: stream.handleElicitationDecision,
    activeUsage: stream.activeUsage,
    input: input || matterSuggestion || "",
    setInput: editInput,
    draftScopeKey,
    readScopedDraft,
    writeScopedDraft,
    insertChatPrompt,
    attachments,
    setAttachments,
    quickInput,
    setQuickInput,
    quickDraftScopeKey,
    readQuickScopedDraft,
    writeQuickScopedDraft,
    quickAttachments,
    setQuickAttachments,
    quickSources,
    setQuickSources,
    ...rightPane,
    ...rightPaneHandlers,
    handleDropFilesToQuick,
    getProviderLabel,
    shellStyle,
    cuaMonitor,
    taskMenu,
  };
}

export type AppState = ReturnType<typeof useAppState>;
