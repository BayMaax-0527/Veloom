import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { insertWelcomePrompt } from "../components/ChatWelcomeLaunchpadModel.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import type {
  CanvasDraftRecord,
  ConversationOrganization,
  MessageRecord,
  ProjectRecord,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  SessionRecord,
} from "@veloom/shared";
import {
  DEFAULT_ORG,
  FALLBACK_PROVIDER_LABELS,
  addReference,
  buildInlineAiStatusMap,
  resolveProviderDisplayLabel,
  type AppNavTab,
  type InlineAiTaskState,
} from "./AppTypes.js";
import { useAppKeyboardShortcuts } from "./UseAppKeyboardShortcuts.js";
import { useAppNavigation } from "./UseAppNavigation.js";
import { useAppPreferences } from "./UseAppPreferences.js";
import { useChatActions } from "./UseChatActions.js";
import { useChatSessionMemory, useChatText } from "./UseChatSessionMemory.js";
import { useChatScroll } from "./UseChatScroll.js";
import { useChatStreamEvents } from "./UseChatStreamEvents.js";
import { useExtensionsState } from "./UseExtensionsState.js";
import { useLoomState } from "./UseLoomState.js";
import { useMatterDrafts } from "./UseMatterDrafts.js";
import { useOverlayModals, useQuickChatDropHandler } from "./UseOverlayModals.js";
import { useRightPaneHandlers, useRightPaneState } from "./UseRightPaneState.js";
import { useWorkspaceBootstrap } from "./UseWorkspaceBootstrap.js";
import { loadPersistedWorkspace, patchPersistedWorkspace } from "./WorkspaceSessionStorage.js";

export function useAppState() {
  const [navTab, selectTab] = useState<AppNavTab>(() => loadPersistedWorkspace().navTab ?? "chat");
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
  const sessionToast: string | null = null;
  const setSessionToast = useCallback<React.Dispatch<React.SetStateAction<string | null>>>((next) => {
    const resolved = typeof next === "function" ? next(null) : next;
    if (resolved) pushFloatingToast(resolved);
  }, []);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [messageTarget, setMessageTarget] = useState<{ sessionId: string; id: string; query: string } | null>(
    null
  );
  const [drafts, setDrafts] = useState<CanvasDraftRecord[]>([]);
  const [inlineAiTasksByFile, setInlineAiTasksByFile] = useState<Record<string, InlineAiTaskState>>({});

  const [draftProviderId, setDraftProviderId] = useState<ProviderId>("antigravity");
  const [draftModelId, setDraftModelId] = useState<string | null>(null);
  const [draftThoughtLevel, setDraftThoughtLevel] = useState<string | null>(null);
  const [draftModeId, setDraftModeId] = useState<string | null>(null);
  const [draftLoomRef, setDraftLoomRef] = useState<boolean>(false);
  const [providerConfigs, setProviderConfigs] = useState<Partial<Record<ProviderId, ProviderConfigState>>>(
    {}
  );
  const [loadingConfig, setLoadingConfig] = useState(false);

  // Sync draft defaults when preferences load or change (only affects unsent draft before session creation)
  useEffect(() => {
    setDraftLoomRef(Boolean(prefs.preferences.defaultLoomReferenceEnabled));
  }, [prefs.preferences.defaultLoomReferenceEnabled]);

  useEffect(() => {
    setDraftModeId(prefs.preferences.defaultModesByProvider?.[draftProviderId] ?? null);
  }, [draftProviderId, prefs.preferences.defaultModesByProvider]);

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

  useEffect(() => {
    patchPersistedWorkspace({ navTab });
  }, [navTab]);

  useEffect(() => {
    if (activeProjectId) patchPersistedWorkspace({ lastProjectId: activeProjectId });
  }, [activeProjectId]);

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

  const lastActiveSessionRef = useRef<SessionRecord | null>(null);
  const activeSession = useMemo(() => {
    const matched = sessions.find((s) => s.id === activeSessionId) ?? null;
    if (matched) {
      lastActiveSessionRef.current = matched;
      return matched;
    }
    if (activeSessionId && lastActiveSessionRef.current?.id === activeSessionId) {
      return lastActiveSessionRef.current;
    }
    if (!activeSessionId) lastActiveSessionRef.current = null;
    return null;
  }, [sessions, activeSessionId]);
  useEffect(() => {
    if (activeProjectId && activeSessionId && activeSession?.projectId === activeProjectId) {
      patchPersistedWorkspace({ projectSession: { projectId: activeProjectId, sessionId: activeSessionId } });
    }
  }, [activeProjectId, activeSessionId, activeSession?.projectId]);
  const currentProviderId: ProviderId = activeSession?.providerId ?? draftProviderId;
  const currentModelId: string | null = activeSession ? activeSession.modelId : draftModelId;
  const currentThoughtLevel: string | null = activeSession ? activeSession.thoughtLevel : draftThoughtLevel;
  const currentModeId: string | null = activeSession ? (activeSession.modeId ?? null) : draftModeId;
  const currentProviderConfig = providerConfigs[currentProviderId] ?? null;
  // Match EnginePicker even when the session follows its provider's default.
  const visibleModelId = currentModelId ?? currentProviderConfig?.currentModelId ?? null;

  const flashSessionToast = useCallback((msg: string) => {
    pushFloatingToast(msg);
  }, []);

  const refreshDrafts = useCallback(async () => {
    const root = activeProjectPathRef.current;
    if (!root) return;
    const list = await window.veloom.files.listDrafts(root);
    if (activeProjectPathRef.current === root) setDrafts(list);
  }, []);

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
  } = useMatterDrafts(activeProjectId, activeSessionId, loom.loom2Snapshot);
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
    setRequestedFilePath: rightPane.setRequestedFilePath,
    setSystemTheme: prefs.setSystemTheme,
    setProviderConfigs,
    setSessions,
    setMessages,
    setRequestedWebUrl: rightPane.setRequestedWebUrl,
    setPluginAuthProbes: ext.setPluginAuthProbes,
    setInlineAiTasksByFile,
    setErrorText,
  });

  useEffect(() => {
    void window.veloom.quickInbox?.setActiveProject(activeProjectId).catch(() => {});
  }, [activeProjectId]);

  const {
    activeLiveTurn,
    isStreaming,
    streamingSessionId,
    pendingPermission,
    pendingElicitation,
    pendingElicitationCount,
    activeUsage,
    handleElicitationDecision,
    hasNativeCompactCommand,
  } = stream;

  const nav = useAppNavigation({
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
    flashSessionToast,
  });

  recordVisitRef.current = nav.recordVisit;
  navigateRef.current = nav.setNavTab;

  const editInput = useCallback<typeof setInput>(
    (change) => {
      if (activeSessionRef.current !== activeSessionId || nav.displayedProjectId.current !== activeProjectId)
        return;
      if (suggestion) dismiss();
      setInput((prev) => (typeof change === "function" ? change(prev || matterSuggestion || "") : change));
    },
    [
      activeSessionId,
      activeProjectId,
      nav.displayedProjectId,
      matterSuggestion,
      suggestion,
      dismiss,
      setInput,
    ]
  );
  const insertChatPrompt = useCallback(
    (prompt: string, note?: PromptAttachment) => {
      if (note) setAttachments((prev) => addReference(prev, note), input ? undefined : prompt);
      else editInput(insertWelcomePrompt(input, prompt));
    },
    [input, editInput, setAttachments]
  );

  const scroll = useChatScroll({
    navTab,
    activeSessionId,
    messages,
    activeLiveTurn,
    pendingPermission,
    pendingElicitation,
    isStreaming,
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
    setShowJumpBottom: scroll.setShowJumpBottom,
  });

  const chatMemory = useChatSessionMemory({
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

  const actions = useChatActions({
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
    hasNativeCompactCommand,
    isStreaming,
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
    pendingPermission,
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
    setInboxRequest: overlays.setInboxRequest,
    setLoomSubView: loom.setLoomSubView,
    setSelectedTodoActionId: loom.setSelectedTodoActionId,
    focusTodoAction: loom.focusTodoAction,
    setTodoFilter: loom.setTodoFilter,
    rightTabsByProject: rightPane.rightTabsByProject,
    spacesByProject: nav.spacesByProject,
    composerByProject: nav.composerByProject,
  });

  handleAppStateRestoredRef.current = () => {
    void (async () => {
      try {
        const [freshPrefs, freshProjects] = await Promise.all([
          window.veloom.settings.getPreferences(),
          window.veloom.projects.list(),
        ]);
        prefs.setPreferences(freshPrefs);
        setProjects(freshProjects);
        await actions.refreshProviders();
        const targetProjectId =
          (activeProjectId && freshProjects.some((p) => p.id === activeProjectId)
            ? activeProjectId
            : freshProjects[0]?.id) ?? null;
        if (targetProjectId !== activeProjectId) {
          setActiveProjectId(targetProjectId);
        }
        if (targetProjectId) {
          const [freshSessions, freshOrg, freshSchedules] = await Promise.all([
            window.veloom.sessions.list(targetProjectId, searchQueryRef.current),
            window.veloom.sessions.getOrganization(targetProjectId),
            window.veloom.schedules.list(targetProjectId),
          ]);
          setSessions(freshSessions);
          setOrganization(freshOrg);
          rightPane.setScheduleTasks(freshSchedules);
          const targetSessionId =
            (activeSessionRef.current && freshSessions.some((s) => s.id === activeSessionRef.current)
              ? activeSessionRef.current
              : freshSessions[0]?.id) ?? null;
          if (targetSessionId !== activeSessionRef.current) {
            activeSessionRef.current = targetSessionId;
            setActiveSessionId(targetSessionId);
          }
          if (targetSessionId) {
            const freshMsgs = await window.veloom.sessions.getMessages(targetSessionId);
            if (activeSessionRef.current === targetSessionId) setMessages(freshMsgs);
          } else {
            setMessages([]);
          }
        } else {
          setSessions([]);
          setActiveSessionId(null);
          setMessages([]);
          rightPane.setScheduleTasks([]);
        }
        await Promise.all([
          loom.refreshLoom2State(targetProjectId),
          loom.refreshLoomOverview(),
          ext.reloadExtensions(),
          refreshDrafts(),
        ]);
      } catch {
        // ignore transient refresh failure during restore
      }
    })();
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

  const thisProjectDrafts = useMemo(
    () =>
      drafts.filter(
        (draft) =>
          draft.status === "pending" &&
          activeProjectPath &&
          (draft.projectRoot
            ? draft.projectRoot === activeProjectPath
            : draft.filePath?.startsWith(activeProjectPath.replace(/\/$/, "") + "/"))
      ),
    [drafts, activeProjectPath]
  );

  const inlineAiStatusByFile = useMemo(
    () => buildInlineAiStatusMap(thisProjectDrafts, inlineAiTasksByFile, stream.liveTurns),
    [thisProjectDrafts, inlineAiTasksByFile, stream.liveTurns]
  );

  const hasAnyInlineAiRunning = useMemo(
    () => Object.values(inlineAiStatusByFile).some((s) => s.phase === "running"),
    [inlineAiStatusByFile]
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
    messages,
    setMessages,
    sessionToast,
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
    activeLiveTurn,
    isStreaming,
    streamingSessionId,
    pendingPermission,
    pendingElicitation,
    pendingElicitationCount,
    handleElicitationDecision,
    activeUsage,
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
  };
}

export type AppState = ReturnType<typeof useAppState>;
