import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { mergePromptAttachments } from "../components/ComposerHelpers.js";
import { insertWelcomePrompt } from "../components/ChatWelcomeLaunchpadModel.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import type {
  CanvasDraftRecord,
  ConversationOrganization,
  ElicitationDecisionPayload,
  MessageRecord,
  ProjectRecord,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ScheduledTaskRecord,
  SessionRecord,
} from "../../../shared/src/Types.js";
import type { ArtifactPreviewRequest, WorkbenchTabs } from "../components/RightWorkbenchPane.js";
import type { ScheduleSidebarView } from "../components/SchedulesSidebar.js";
import type {
  LoomSettingsSubTab,
  ProvidersSubTab,
  SettingsNavigateOptions,
  SettingsSection,
} from "../components/SettingsView.js";
import {
  DEFAULT_ORG,
  FALLBACK_PROVIDER_LABELS,
  addReference,
  buildInlineAiStatusMap,
  resolveProviderDisplayLabel,
  type AppNavTab,
  type InlineAiTaskState,
} from "./AppTypes.js";
import { useAppNavigation } from "./UseAppNavigation.js";
import { useAppPreferences } from "./UseAppPreferences.js";
import { useChatActions } from "./UseChatActions.js";
import { useChatSessionMemory, useChatText } from "./UseChatSessionMemory.js";
import { useChatScroll } from "./UseChatScroll.js";
import { useChatStreamEvents } from "./UseChatStreamEvents.js";
import { useExtensionsState } from "./UseExtensionsState.js";
import { useLoomState } from "./UseLoomState.js";
import { useMatterDrafts } from "./UseMatterDrafts.js";
import { useWorkspaceBootstrap } from "./UseWorkspaceBootstrap.js";
import { loadPersistedWorkspace, patchPersistedWorkspace } from "./WorkspaceSessionStorage.js";

export function useAppState() {
  const [navTab, selectTab] = useState<AppNavTab>(() => loadPersistedWorkspace().navTab ?? "chat");
  const [inboxRequest, setInboxRequest] = useState<{ date: string } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteInitialMode, setPaletteInitialMode] = useState<"all" | "content">("all");
  const [paletteInitialQuery, setPaletteInitialQuery] = useState("");
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [settingsProvidersTab, setSettingsProvidersTab] = useState<ProvidersSubTab>("acp");
  const [settingsLoomTab, setSettingsLoomTab] = useState<LoomSettingsSubTab>("models");
  const [settingsLoomDate, setSettingsLoomDate] = useState<string | undefined>(undefined);

  const navigateSettings = useCallback((section: SettingsSection, opts?: SettingsNavigateOptions) => {
    setSettingsSection(section);
    if (opts?.providersTab) setSettingsProvidersTab(opts.providersTab);
    if (opts?.loomTab) setSettingsLoomTab(opts.loomTab);
    setSettingsLoomDate(opts?.loomDate);
  }, []);

  const openSettings = useCallback(
    (section: SettingsSection, opts?: SettingsNavigateOptions) => {
      navigateSettings(section, opts);
      setSettingsOpen(true);
    },
    [navigateSettings]
  );

  const openPaletteWith = useCallback((opts?: { mode?: "all" | "content"; query?: string }) => {
    setPaletteInitialMode(opts?.mode ?? "all");
    setPaletteInitialQuery(opts?.query ?? "");
    setPaletteOpen(true);
  }, []);

  const togglePalette = useCallback(() => {
    setPaletteInitialMode("all");
    setPaletteInitialQuery("");
    setPaletteOpen((open) => !open);
  }, []);
  const toggleSettings = useCallback(() => setSettingsOpen((open) => !open), []);
  const prefs = useAppPreferences({ onTogglePalette: togglePalette, onToggleSettings: toggleSettings });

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
  const [messageTarget, setMessageTarget] = useState<{ sessionId: string; id: string; query: string } | null>(null);
  const [drafts, setDrafts] = useState<CanvasDraftRecord[]>([]);
  const [inlineAiTasksByFile, setInlineAiTasksByFile] = useState<Record<string, InlineAiTaskState>>({});

  const [draftProviderId, setDraftProviderId] = useState<ProviderId>("antigravity");
  const [draftModelId, setDraftModelId] = useState<string | null>(null);
  const [draftThoughtLevel, setDraftThoughtLevel] = useState<string | null>(null);
  const [draftModeId, setDraftModeId] = useState<string | null>(null);
  const [draftLoomRef, setDraftLoomRef] = useState<boolean>(false);
  const [providerConfigs, setProviderConfigs] = useState<Partial<Record<ProviderId, ProviderConfigState>>>({});
  const [loadingConfig, setLoadingConfig] = useState(false);

  // Sync draft defaults when preferences load or change (only affects unsent draft before session creation)
  useEffect(() => {
    setDraftLoomRef(Boolean(prefs.preferences.defaultLoomReferenceEnabled));
  }, [prefs.preferences.defaultLoomReferenceEnabled]);

  useEffect(() => {
    setDraftModeId(prefs.preferences.defaultModesByProvider?.[draftProviderId] ?? null);
  }, [draftProviderId, prefs.preferences.defaultModesByProvider]);

  const { input, edit: setInput, restore: restoreText } = useChatText(activeProjectId, activeSessionId);
  const { input: actualQuickInput, edit: updateQuickInput, restore: restoreQuickText } = useChatText(activeProjectId, activeSessionId, true);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickShowTranscript, setQuickShowTranscript] = useState(false);
  const [quickPinned, setQuickPinned] = useState(false);
  const [previewMessageImage, setPreviewMessageImage] = useState<{ src: string; alt: string } | null>(null);

  const [scheduleView, setScheduleView] = useState<ScheduleSidebarView>("all");
  const [scheduleTasks, setScheduleTasks] = useState<ScheduledTaskRecord[]>([]);
  const [selectedScheduleTaskId, setSelectedScheduleTaskId] = useState<string | null>(null);
  const [selectedScheduleRunId, setSelectedScheduleRunId] = useState<string | null>(null);
  const [scheduleCreateSignal, setScheduleCreateSignal] = useState(0);

  useEffect(() => {
    setSelectedScheduleRunId(null);
  }, [activeProjectId]);

  const [showRightPane, setShowRightPane] = useState(false);

  useEffect(() => {
    patchPersistedWorkspace({ navTab });
  }, [navTab]);

  useEffect(() => {
    if (activeProjectId) patchPersistedWorkspace({ lastProjectId: activeProjectId });
  }, [activeProjectId]);

  const [requestedFilePath, setRequestedFilePath] = useState<string | null>(null);
  const [requestedFileLine, setRequestedFileLine] = useState<number | null>(null);
  const [requestedWebUrl, setRequestedWebUrl] = useState<string | null>(null);
  const [requestedArtifact, setRequestedArtifact] = useState<ArtifactPreviewRequest | null>(null);

  const rightTabsByProject = useRef(new Map<string, WorkbenchTabs>());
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

  const handleSelectChatWithPrompt = useCallback((promptText: string) => {
    setInput(promptText);
    navigateRef.current("chat");
  }, [setInput]);

  const loom = useLoomState({
    activeProjectId,
    navTab,
    plugins: ext.plugins,
    recordVisitRef,
    onSelectChatWithPrompt: handleSelectChatWithPrompt,
    setSessionToast,
  });

  const { access, attachments, setAttachments, suggestion, dismiss, quickAttachments, setQuickAttachments, quickSuggestion, dismissQuick, quickSources, setQuickSources } =
    useMatterDrafts(activeProjectId, activeSessionId, loom.loom2Snapshot);
  // The editable suggestion belongs to the live selection, never to the persisted text draft.
  const matterSuggestion = input ? undefined : suggestion;
  const quickInput = actualQuickInput || quickSuggestion || "";
  const setQuickInput = useCallback<typeof updateQuickInput>(change => {
    if (quickSuggestion) dismissQuick();
    updateQuickInput(prev => typeof change==="function" ? change(prev || quickSuggestion || "") : change);
  }, [updateQuickInput,quickSuggestion,dismissQuick]);
  const quickAttachmentsRef = useRef(quickAttachments);
  quickAttachmentsRef.current = quickAttachments;

  const stream = useChatStreamEvents({
    activeProjectId,
    activeProjectPathRef,
    activeSessionRef,
    searchQueryRef,
    navigateRef,
    refreshDrafts,
    refreshLoomOverview: loom.refreshLoomOverview,
    reloadExtensions: ext.reloadExtensions,
    setDrafts,
    setShowRightPane,
    setSystemTheme: prefs.setSystemTheme,
    setProviderConfigs,
    setSessions,
    setMessages,
    setRequestedWebUrl,
    setPluginAuthProbes: ext.setPluginAuthProbes,
    setInlineAiTasksByFile,
    setErrorText,
  });

  useEffect(() => {
    void window.veloom.quickInbox?.setActiveProject(activeProjectId).catch(() => {});
  }, [activeProjectId]);

  const activeLiveTurn = activeSessionId ? stream.liveTurns[activeSessionId] ?? null : null;
  const isStreaming = activeLiveTurn !== null;
  const streamingSessionId = useMemo(() => Object.keys(stream.liveTurns)[0] ?? null, [stream.liveTurns]);
  const pendingPermission = activeSessionId ? stream.pendingPermissionsBySession[activeSessionId]?.[0] ?? null : null;
  const pendingElicitationQueue = activeSessionId ? stream.pendingElicitationsBySession[activeSessionId] ?? [] : [];
  const pendingElicitation = pendingElicitationQueue[0] ?? null;
  const pendingElicitationCount = pendingElicitationQueue.length;
  const activeUsage = activeSessionId ? stream.sessionUsages[activeSessionId] ?? null : null;

  const handleElicitationDecision = useCallback(
    async (requestId: string, decision: ElicitationDecisionPayload) => {
      const target =
        pendingElicitationQueue.find((item) => item.requestId === requestId) ?? pendingElicitation;
      if (!target || target.requestId !== requestId) return;
      const { sessionId } = target;
      const res = await window.veloom.chat.respondElicitation(requestId, decision, sessionId);
      if (!res?.ok) {
        throw new Error("提交响应失败，请重试");
      }
      stream.setPendingElicitationsBySession((prev) => {
        const queue = prev[sessionId];
        if (!queue) return prev;
        const remaining = queue.filter((item) => item.requestId !== requestId);
        const next = { ...prev };
        if (remaining.length === 0) delete next[sessionId];
        else next[sessionId] = remaining;
        return next;
      });
    },
    [pendingElicitation, pendingElicitationQueue, stream.setPendingElicitationsBySession]
  );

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
    loomFocusedCoreId: loom.loomStarMapMode==="focus" ? loom.loomFocusedCoreId : null,
    restoreLoomFocus: id => {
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
    scheduleView,
    setScheduleView,
    selectedScheduleTaskId,
    setSelectedScheduleTaskId,
    pendingJumpScheduleTaskIdRef,
    catalog: ext.catalog,
    marketplaceQuery: ext.marketplace.query,
    showRightPane,
    setShowRightPane,
    setRequestedFilePath,
    setRequestedWebUrl,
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
    quickOpen,
    setQuickOpen,
    quickShowTranscript,
    setQuickShowTranscript,
    quickPinned,
    setQuickPinned,
    setInlineAiTasksByFile,
    flashSessionToast,
  });

  recordVisitRef.current = nav.recordVisit;
  navigateRef.current = nav.setNavTab;

  const editInput = useCallback<typeof setInput>(change => {
    if (activeSessionRef.current !== activeSessionId || nav.displayedProjectId.current !== activeProjectId) return;
    if (suggestion) dismiss();
    setInput(prev => typeof change === "function" ? change(prev || matterSuggestion || "") : change);
  }, [activeSessionId, activeProjectId, nav.displayedProjectId, matterSuggestion, suggestion, dismiss, setInput]);
  const insertChatPrompt = useCallback((prompt: string, note?: PromptAttachment) => {
    if (note) setAttachments(prev => addReference(prev, note), input ? undefined : prompt);
    else editInput(insertWelcomePrompt(input, prompt));
  }, [input, editInput, setAttachments]);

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
    setOnboardingOpen,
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
    setScheduleTasks,
    setSelectedScheduleTaskId,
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

  const activeAvailableCommands =
    activeSessionId && stream.commandsBySession[activeSessionId]?.providerId === currentProviderId
      ? stream.commandsBySession[activeSessionId]!.commands
      : currentProviderConfig?.commands ?? [];
  const hasNativeCompactCommand =
    !currentProviderId.startsWith("api:") &&
    activeAvailableCommands.some((cmd) => cmd.name.trim().replace(/^\/+/, "").toLowerCase() === "compact");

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
    setQuickOpen,
    setQuickShowTranscript,
    setQuickPinned,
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
    setShowRightPane,
    setRequestedFilePath,
    setNavTab: nav.setNavTab,
    saveBeforeProjectChange: nav.saveBeforeProjectChange,
    recordVisit: nav.recordVisit,
    openSpaceFile: nav.openSpaceFileInProject,
    handleSelectLoomFile: loom.handleSelectLoomFile,
    setLoomSelectedDocId: loom.setLoomSelectedDocId,
    setLoomHighlightedAnchorId: loom.setLoomHighlightedAnchorId,
    setLoomDocReturnTarget: loom.setLoomDocReturnTarget,
    setInboxRequest,
    setLoomSubView: loom.setLoomSubView,
    setSelectedTodoActionId: loom.setSelectedTodoActionId,
    focusTodoAction: loom.focusTodoAction,
    setTodoFilter: loom.setTodoFilter,
    rightTabsByProject,
    spacesByProject: nav.spacesByProject,
    composerByProject: nav.composerByProject,
  });

  const handleOpenLocalFile = useCallback(
    async (filePath: string, line?: number) => {
      if (!(await nav.setNavTab("chat"))) return;
      setShowRightPane(true);
      setRequestedFilePath(filePath);
      setRequestedFileLine(line ?? null);
    },
    [nav.setNavTab]
  );

  const handleOpenWebUrl = useCallback(
    async (url: string) => {
      if (!(await nav.setNavTab("chat"))) return;
      setShowRightPane(true);
      setRequestedWebUrl(url);
    },
    [nav.setNavTab]
  );

  const handlePreviewArtifact = useCallback(
    async (lang: "html" | "svg", code: string) => {
      if (!(await nav.setNavTab("chat"))) return;
      setShowRightPane(true);
      setRequestedArtifact({ lang, code, seq: Date.now() });
    },
    [nav.setNavTab]
  );

  const handleOpenArtifactInSpace = useCallback(
    (relOrAbsPath: string) => {
      if (!activeProject || !relOrAbsPath.trim()) return;
      const trimmed = relOrAbsPath.trim();
      const absPath = trimmed.startsWith("/")
        ? trimmed
        : `${activeProject.path.replace(/\/$/, "")}/${trimmed.replace(/^\/+/, "")}`;
      nav.openSpaceFile(absPath);
    },
    [activeProject, nav.openSpaceFile]
  );

  const saveRightTabs = useCallback(
    (state: WorkbenchTabs) => {
      if (activeProjectId) rightTabsByProject.current.set(activeProjectId, state);
    },
    [activeProjectId]
  );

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

  const handleDropFilesToQuick = useCallback(
    async (files: FileList | File[], extraPaths: string[] = []) => {
      const arr = Array.from(files ?? []);
      if (arr.length === 0 && extraPaths.length === 0) return;
      setQuickOpen(true);
      if (typeof window.veloom?.files?.resolveDroppedFiles !== "function") return;
      try {
        const res = await window.veloom.files.resolveDroppedFiles(arr, activeProjectPath, extraPaths);
        const merged = mergePromptAttachments(quickAttachmentsRef.current, res.attachments ?? [], res.warnings ?? []);
        quickAttachmentsRef.current = merged.nextAttachments;
        setQuickAttachments(merged.nextAttachments);
        if (merged.added.length > 0) {
          pushFloatingToast(`已附带 ${merged.added.length} 份文件到快捷对话`, { tone: "success" });
        } else if (merged.warning) {
          pushFloatingToast(merged.warning, { tone: "error" });
        }
      } catch (err) {
        pushFloatingToast(err instanceof Error ? err.message : "添加文件到快捷对话失败", {
          tone: "error",
        });
      }
    },
    [activeProjectPath, setQuickAttachments]
  );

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

  // Desktop keyboard shortcuts suite (⌘N, ⌘1-⌘6, ⌘\, ⌘⇧L)
  useEffect(() => {
    const NAV_TABS: AppNavTab[] = ["chat", "todo", "space", "loom", "schedules", "plugins"];
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      if (!e.shiftKey && !e.altKey && key === "n") {
        e.preventDefault();
        void actions.handleNewSession();
      } else if (!e.shiftKey && !e.altKey && key === "\\") {
        e.preventDefault();
        if (navTab === "chat") setShowRightPane((v) => !v);
      } else if (e.shiftKey && !e.altKey && key === "f") {
        e.preventDefault();
        openPaletteWith({ mode: activeProject ? "content" : "all" });
      } else if (e.shiftKey && !e.altKey && key === "l") {
        e.preventDefault();
        void window.veloom.quickInbox?.openWindow(activeProjectId);
      } else if (!e.shiftKey && !e.altKey && key >= "1" && key <= "6") {
        const target = NAV_TABS[Number(key) - 1];
        if (target) {
          e.preventDefault();
          nav.setNavTab(target);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [nav, actions, navTab, activeProject, openPaletteWith]);

  return {
    navTab,
    paletteOpen,
    setPaletteOpen,
    paletteInitialMode,
    paletteInitialQuery,
    openPaletteWith,
    inboxRequest,
    setInboxRequest,
    onboardingOpen,
    setOnboardingOpen,
    settingsOpen,
    setSettingsOpen,
    settingsSection,
    setSettingsSection,
    settingsProvidersTab,
    settingsLoomTab,
    settingsLoomDate,
    setSettingsLoomDate,
    navigateSettings,
    openSettings,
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
    insertChatPrompt,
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
    previewMessageImage,
    setPreviewMessageImage,
    scheduleView,
    setScheduleView,
    scheduleTasks,
    setScheduleTasks,
    selectedScheduleTaskId,
    setSelectedScheduleTaskId,
    selectedScheduleRunId,
    setSelectedScheduleRunId,
    scheduleCreateSignal,
    setScheduleCreateSignal,
    showRightPane,
    setShowRightPane,
    requestedFilePath,
    setRequestedFilePath,
    requestedFileLine,
    setRequestedFileLine,
    requestedWebUrl,
    setRequestedWebUrl,
    requestedArtifact,
    setRequestedArtifact,
    rightTabsByProject,
    saveRightTabs,
    handleOpenLocalFile,
    handleOpenWebUrl,
    handlePreviewArtifact,
    handleOpenArtifactInSpace,
    handleDropFilesToQuick,
    getProviderLabel,
    shellStyle,
  };
}

export type AppState = ReturnType<typeof useAppState>;
