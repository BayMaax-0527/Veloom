import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ChevronLeft,
  Expand,
  Pin,
  PinOff,
  Blocks,
  Check,
  CheckSquare,
  ChevronRight,
  Clock,
  Copy,
  FileDown,
  FileText,
  FolderKanban,
  Layers,
  Loader2,
  MessageSquare,
  Minimize2,
  Moon,
  PanelLeft,
  PanelRight,
  PanelRightOpen,
  Pencil,
  Search,
  Settings,
  ShieldAlert,
  SquarePen,
  Sun,
  Wand2,
  X,
} from "lucide-react";
import { isImageMediaExt } from "../../shared/src/media-portals.js";
import { applyStreamEventToBlocks, getRenderableBlocks } from "../../shared/src/timeline.js";
import type {
  AppPreferences,
  AppPreferencesPatch,
  AvailableCommandItem,
  CanvasDraftRecord,
  ConversationOrganization,
  FileEntry,
  GlobalSearchItem,
  LoomActionItem,
  LoomOverview,
  LoomNoteMetadataUpdate,
  LoomRegistryState,
  McpServerConfig,
  MessageRecord,
  PermissionRequestPayload,
  PluginAuthProbeResult,
  PluginManifest,
  ProjectRecord,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  SessionRecord,
  SkillInfo,
  ThemePreference,
  TimelineBlock,
  TurnStage,
  UsageInfo,
} from "../../shared/src/types.js";
import { CommandPalette, type PaletteAction } from "./components/CommandPalette.js";
import {
  AttachmentImageLightbox,
  AttachmentTypeGlyph,
  attachmentCategory,
  attachmentMetaText,
} from "./components/ChatAttachments.js";
import { Composer } from "./components/Composer.js";
import { ConfirmDialogHost, confirmAction } from "./components/ConfirmDialog.js";
import { ConversationSidebar } from "./components/ConversationSidebar.js";
import type { DocumentAiStatus } from "./components/DocumentAiStatusCapsule.js";
import { QuickConversationOptions } from "./components/QuickConversationOptions.js";
import { VeloomBrandMark } from "./components/VeloomBrandMark.js";
import {
  LoomSidebarV2,
  LoomWorkbenchV2View,
  type LoomSubView,
  type LoomWorkspaceSnapshot,
} from "./components/LoomWorkbenchV2View.js";
import {
  TodoReviewHubView,
  TodoSidebar,
  type TodoFilterTab,
} from "./components/TodoReviewHubView.js";
import type { MarkdownEditorMode } from "./components/MarkdownEditor.js";
import { MessageTimeline } from "./components/MessageTimeline.js";
import { ChatTurnNavigator, type ChatTurnRailItem } from "./components/ChatTurnNavigator.js";
import { COLLAPSE_WIDTH, workspaceColumns } from "./workspace-layout.js";
import { RightWorkbenchPane, type ArtifactPreviewRequest, type WorkbenchTabs } from "./components/RightWorkbenchPane.js";
import { PluginsSidebar, type PluginsNavView } from "./components/PluginsSidebar.js";
import {
  buildInstalledPluginEntries,
  PluginsWorkbenchView,
} from "./components/PluginsWorkbenchView.js";
import { MarketplaceCatalog } from "./marketplace-catalog.js";
import { SchedulesSidebar, type ScheduleSidebarView } from "./components/SchedulesSidebar.js";
import { SchedulesView } from "./components/SchedulesView.js";
import { SettingsModal } from "./components/SettingsModal.js";
import type { SettingsSection } from "./components/SettingsView.js";
import { SpaceSidebar } from "./components/SpaceSidebar.js";
import { SpaceView, type SpaceCategory } from "./components/SpaceView.js";

const LOOM_OVERVIEW_PATH = "SUMMARY.md";

type NavTab = "chat" | "todo" | "space" | "loom" | "schedules" | "plugins";

interface SpaceLocation {
  path: string;
  directory: boolean;
}

interface PageVisit {
  tab: NavTab;
  sessionId: string | null;
  space: SpaceLocation;
  category: SpaceCategory;
  loomId: string | null;
  loomFile: string;
  scheduleView: ScheduleSidebarView;
  taskId: string | null;
  pluginView: PluginsNavView;
  catalogQuery: string;
}

const NAV_LABEL: Record<NavTab, string> = {
  chat: "对话", todo: "待办", space: "项目空间", loom: "脉络", schedules: "定时任务", plugins: "插件",
};

const SPACE_LABEL: Record<SpaceCategory, string> = {
  all: "全部文件", markdown: "Markdown 文档", mindmap: "思维导图", office: "PDF / Word / PPT",
  spreadsheet: "表格与数据", media: "图片与视频", other: "其他文件",
};

interface LiveTurnState {
  providerId: ProviderId;
  startedAt: number;
  stage: TurnStage;
  stageLabel: string;
  blocks: TimelineBlock[];
}

const FALLBACK_PROVIDER_LABELS: Record<string, string> = {
  antigravity: "Antigravity",
  codex: "Codex",
  claude: "Claude Code",
  gemini: "Gemini CLI",
};

const DEFAULT_ORG: ConversationOrganization = {
  grouped: true,
  order: "updated",
  archive: "hide",
  groups: [],
};

const DEFAULT_PREFERENCES: AppPreferences = {
  theme: "system",
  contentFontSize: 14,
  codeFontSize: 12,
  enterKeyMode: "enter",
  defaultProviderId: null,
  defaultModelId: null,
  defaultThoughtLevel: null,
  proxy: {
    mode: "system",
    url: "",
    bypass: "localhost,127.0.0.1,::1",
  },
  closeBehavior: "tray",
  openAtLogin: false,
  notifications: {
    chatCompletedInBackground: true,
    scheduleCompleted: true,
    permissionNeededInBackground: true,
  },
  cliOverrides: {},
};

export function App() {
  const [preferences, setPreferences] = useState<AppPreferences>(() => {
    try {
      const saved = window.localStorage.getItem("veloom:theme");
      if (saved === "dark" || saved === "light" || saved === "system") {
        return { ...DEFAULT_PREFERENCES, theme: saved };
      }
    } catch {
      // ignore storage errors
    }
    return DEFAULT_PREFERENCES;
  });
  const [systemTheme, setSystemTheme] = useState<"light" | "dark">(() =>
    typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light"
  );
  const themePreference: ThemePreference = preferences.theme;
  const theme: "light" | "dark" = themePreference === "system" ? systemTheme : themePreference;

  const [navTab, selectTab] = useState<NavTab>("chat");
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickShowTranscript, setQuickShowTranscript] = useState(false);
  const [quickPinned, setQuickPinned] = useState(false);
  const quickRootRef = useRef<HTMLDivElement | null>(null);
  const quickLauncherRef = useRef<HTMLButtonElement | null>(null);
  const quickReturnFocusRef = useRef<HTMLElement | null>(null);
  const [inlineAiTasksByFile, setInlineAiTasksByFile] = useState<
    Record<
      string,
      {
        requestId: string;
        filePath: string;
        sessionId: string;
        label: string;
        phase: "running" | "reply";
        dismissed?: boolean;
      }
    >
  >({});
  const [visitedSpace, setVisitedSpace] = useState(false);
  const [visitedLoom, setVisitedLoom] = useState(false);
  const [spaceLocation, setSpaceLocation] = useState<SpaceLocation>({ path: "", directory: true });
  const [directoryRequest, setDirectoryRequest] = useState<{ relativePath: string; seq: number } | null>(null);
  const [visits, setVisits] = useState<{ before: PageVisit[]; after: PageVisit[] }>({ before: [], after: [] });
  const navigationSequence = useRef(0);
  const spacesByProject = useRef(new Map<string, { space: SpaceLocation; category: SpaceCategory }>());
  const pendingSpaceVisit = useRef<{ page: PageVisit; history: typeof visits } | null>(null);
  const replaySpace = useRef<SpaceLocation | null>(null);
  const rightTabsByProject = useRef(new Map<string, WorkbenchTabs>());
  const [messageTarget, setMessageTarget] = useState<{ sessionId: string; id: string; query: string } | null>(null);
  const [catalog] = useState(() => new MarketplaceCatalog(window.veloom.extensions));
  const marketplace = React.useSyncExternalStore(catalog.subscribe, catalog.getSnapshot);
  const [pluginNavigation, setPluginNavigation] = useState(0);
  const [pluginsNavView, setPluginsNavView] = useState<PluginsNavView>({ kind: "marketplace" });
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [pluginAuthProbes, setPluginAuthProbes] = useState<Record<string, PluginAuthProbeResult>>({});
  const [engineFilterOnlyCurrent, setEngineFilterOnlyCurrent] = useState(true);
  const [spaceCategory, setSpaceCategory] = useState<SpaceCategory>("all");
  const [spaceCategoryCounts, setSpaceCategoryCounts] = useState<Record<SpaceCategory, number>>({
    all: 0,
    markdown: 0,
    mindmap: 0,
    office: 0,
    spreadsheet: 0,
    media: 0,
    other: 0,
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [scheduleView, setScheduleView] = useState<ScheduleSidebarView>("all");
  const [scheduleTasks, setScheduleTasks] = useState<ScheduledTaskRecord[]>([]);
  const [selectedScheduleTaskId, setSelectedScheduleTaskId] = useState<string | null>(null);
  const [scheduleCreateSignal, setScheduleCreateSignal] = useState(0);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(240);
  const [showRightPane, setShowRightPane] = useState(false);
  const [rightPreference, setRightPreference] = useState<number | null>(null);
  const [viewport, setViewport] = useState(() => window.innerWidth);
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const [rightFullscreen, setRightFullscreen] = useState(false);
  const [draggingSide, setDraggingSide] = useState<"left" | "right" | null>(null);

  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [organization, setOrganization] = useState<ConversationOrganization>(DEFAULT_ORG);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [compactingSession, setCompactingSession] = useState(false);
  const [sessionToast, setSessionToast] = useState<string | null>(null);
  const pendingJumpSessionIdRef = useRef<string | null>(null);

  const [draftProviderId, setDraftProviderId] = useState<ProviderId>("antigravity");
  const [draftModelId, setDraftModelId] = useState<string | null>(null);
  const [draftThoughtLevel, setDraftThoughtLevel] = useState<string | null>(null);
  const [draftLoomRef, setDraftLoomRef] = useState<boolean>(false);
  const [providerConfigs, setProviderConfigs] = useState<Partial<Record<ProviderId, ProviderConfigState>>>({});
  const [loadingConfig, setLoadingConfig] = useState(false);

  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  const [quickInput, setQuickInput] = useState("");
  const [previewMessageImage, setPreviewMessageImage] = useState<{ src: string; alt: string } | null>(null);
  const [quickAttachments, setQuickAttachments] = useState<PromptAttachment[]>([]);
  const [quickSources, setQuickSources] = useState<Array<{ label: string; text: string; reference?: PromptAttachment }>>([]);
  const composerByProject = useRef(new Map<string, { input: string; attachments: PromptAttachment[]; quickInput: string; quickAttachments: PromptAttachment[]; quickSources: typeof quickSources }>());
  const sending = useRef(new Set<string>());
  const [sendingKey, setSendingKey] = useState<string | null>(null);
  const [skillList, setSkillList] = useState<{ root?: string; entries: SkillInfo[] }>({ entries: [] });
  const [extensionError, setExtensionError] = useState<string | null>(null);
  const extensionRequest = useRef(0);
  const probeTargets = useRef(new Map<string, string>());
  const [commandsBySession, setCommandsBySession] = useState<Record<string, AvailableCommandItem[]>>({});
  const [fileChangedSignal, setFileChangedSignal] = useState<{ filePath: string; seq: number } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [editingUserMsgId, setEditingUserMsgId] = useState<string | null>(null);
  const [editingUserMsgText, setEditingUserMsgText] = useState("");
  const [copiedUserMsgId, setCopiedUserMsgId] = useState<string | null>(null);
  const [flashedTurnMsgId, setFlashedTurnMsgId] = useState<string | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const [liveTurns, setLiveTurns] = useState<Record<string, LiveTurnState>>({});
  const [sessionUsages, setSessionUsages] = useState<Record<string, UsageInfo>>({});
  const [pendingPermissionsBySession, setPendingPermissionsBySession] = useState<
    Record<string, PermissionRequestPayload | undefined>
  >({});
  const [errorText, setErrorText] = useState<string | null>(null);
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [drafts, setDrafts] = useState<CanvasDraftRecord[]>([]);
  const [plugins, setPlugins] = useState<PluginManifest[]>([]);
  const [loomRegistry, setLoomRegistry] = useState<LoomRegistryState>({ activeLoomId: null, looms: [] });
  const [loomOverview, setLoomOverview] = useState<LoomOverview | null>(null);
  const [loomSelectedFile, setLoomSelectedFile] = useState<string>(LOOM_OVERVIEW_PATH);
  const [loomDocument, setLoomDocument] = useState<{ path: string; content: string; revision: string } | null>(null);
  const [loomReadError, setLoomReadError] = useState<string | null>(null);
  const loomSelection = useRef<{ loomId: string; file: string } | null>(null);
  const loomProfileRequest = useRef(0);
  const [loomEditorMode, setLoomEditorMode] = useState<MarkdownEditorMode>("preview");
  const loomDirtyRef = useRef(false);
  const displayedLoomSelection = loomSelection.current;
  const [requestedFilePath, setRequestedFilePath] = useState<string | null>(null);
  const [requestedFileLine, setRequestedFileLine] = useState<number | null>(null);
  const [requestedWebUrl, setRequestedWebUrl] = useState<string | null>(null);
  const [requestedArtifact, setRequestedArtifact] = useState<ArtifactPreviewRequest | null>(null);
  const [requestedSpaceFilePath, setRequestedSpaceFilePath] = useState<string | null>(null);
  const [latestScheduleRun, setLatestScheduleRun] = useState<{
    taskId: string;
    run: ScheduledTaskRunRecord;
  } | null>(null);

  // M7 Single-Space Loom & Foreground Todo Review Hub State
  const [loom2Snapshot, setLoom2Snapshot] = useState<LoomWorkspaceSnapshot | null>(null);
  const [loom2Actions, setLoom2Actions] = useState<LoomActionItem[]>([]);
  const [loom2Loading, setLoom2Loading] = useState(false);
  const [loom2RunningCycle, setLoom2RunningCycle] = useState(false);
  const [loom2Feedback, setLoom2Feedback] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const [loom2RefreshSignal, setLoom2RefreshSignal] = useState(0);
  const [todoFilter, setTodoFilter] = useState<TodoFilterTab>("open");
  const [selectedTodoActionId, setSelectedTodoActionId] = useState<string | null>(null);
  const [loomSubView, setLoomSubView] = useState<LoomSubView>("graph");
  const [loomStarMapMode, setLoomStarMapMode] = useState<"panorama" | "focus">("panorama");
  const [loomFocusedCoreId, setLoomFocusedCoreId] = useState<string | null>(null);
  const [loomSelectedDocId, setLoomSelectedDocId] = useState<string | null>(null);
  const [loomHighlightedAnchorId, setLoomHighlightedAnchorId] = useState<string | null>(null);

  const refreshLoom2State = useCallback(async (projectIdOverride?: string | null) => {
    const pid = projectIdOverride !== undefined ? projectIdOverride : activeProjectId;
    if (!pid || !window.veloom?.loom2) {
      setLoom2Snapshot(null);
      setLoom2Actions([]);
      setSelectedTodoActionId(null);
      return;
    }
    setLoom2Loading(true);
    try {
      const [snap, actions] = await Promise.all([
        window.veloom.loom2.getWorkspaceState(pid),
        window.veloom.loom2.listActions(pid),
      ]);
      setLoom2Snapshot(snap);
      const nonDeleted = actions.filter((a) => a.status !== "deleted");
      setLoom2Actions(nonDeleted);
      setSelectedTodoActionId((prev) => {
        if (prev && nonDeleted.some((a) => a.actionId === prev)) return prev;
        const firstOpen = nonDeleted.find(
          (a) =>
            a.status === "pending" ||
            a.status === "draft_saved" ||
            a.status === "plan_saved" ||
            a.status === "executing" ||
            a.status === "awaiting_review" ||
            a.status === "unknown" ||
            a.status === "issued"
        );
        return firstOpen?.actionId ?? nonDeleted[0]?.actionId ?? null;
      });
    } catch {
      // Keep previous snapshot silently on transient refresh failure
    } finally {
      setLoom2Loading(false);
    }
  }, [activeProjectId]);

  useEffect(() => {
    setLoomSelectedDocId(null);
    setLoomHighlightedAnchorId(null);
    setLoomFocusedCoreId(null);
    setLoomStarMapMode("panorama");
    setLoom2Feedback(null);
    void refreshLoom2State(activeProjectId);
  }, [activeProjectId, refreshLoom2State]);

  useEffect(() => {
    if (navTab === "todo" || navTab === "loom") {
      void refreshLoom2State(activeProjectId);
    }
  }, [navTab, activeProjectId, refreshLoom2State]);

  useEffect(() => {
    if (!window.veloom?.loom2?.onUpdated) return;
    return window.veloom.loom2.onUpdated(({ projectId }) => {
      if (projectId && projectId === activeProjectId) {
        void refreshLoom2State(projectId);
        setLoom2RefreshSignal((n) => n + 1);
      }
    });
  }, [activeProjectId, refreshLoom2State]);

  const handleRunLoom2FastCycle = useCallback(async () => {
    if (!activeProjectId || loom2RunningCycle) return;
    setLoom2RunningCycle(true);
    setLoom2Feedback(null);
    try {
      const report = (await window.veloom.loom2.runFastCycleNow(activeProjectId)) as {
        skippedZeroToken?: boolean;
        stage0DeltaCount?: number;
        touchedDocIds?: string[];
        submittedActionIds?: string[];
      } | null;
      await refreshLoom2State(activeProjectId);
      setLoom2RefreshSignal((n) => n + 1);
      if (report?.skippedZeroToken) {
        setLoom2Feedback({
          tone: "info",
          text: "已是最新：未检测到新的对话、文件或外部变更，已跳过更新。",
        });
      } else {
        const deltas = report?.stage0DeltaCount ?? 0;
        const docs = report?.touchedDocIds?.length ?? 0;
        const actions = report?.submittedActionIds?.length ?? 0;
        setLoom2Feedback({
          tone: "info",
          text: `更新完成：处理 ${deltas} 条新内容，更新 ${docs} 篇文档，新增 ${actions} 条待办。`,
        });
      }
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setLoom2Feedback({ tone: "error", text: `更新失败：${msg}` });
    } finally {
      setLoom2RunningCycle(false);
    }
  }, [activeProjectId, loom2RunningCycle, refreshLoom2State]);

  const handleRunLoom2SlowGardener = useCallback(async () => {
    if (!activeProjectId || loom2RunningCycle) return;
    setLoom2RunningCycle(true);
    setLoom2Feedback(null);
    try {
      const report = (await window.veloom.loom2.runSlowGardenerNow(activeProjectId)) as {
        llmConsolidationRan?: boolean;
        deterministicReport?: {
          dormantCooledDocIds?: string[];
          mergedDocIds?: string[];
          evictedDocIds?: string[];
        };
      } | null;
      await refreshLoom2State(activeProjectId);
      setLoom2RefreshSignal((n) => n + 1);
      const det = report?.deterministicReport;
      const cooled = det?.dormantCooledDocIds?.length ?? 0;
      const merged = det?.mergedDocIds?.length ?? 0;
      const evicted = det?.evictedDocIds?.length ?? 0;
      if (cooled === 0 && merged === 0 && evicted === 0 && !report?.llmConsolidationRan) {
        setLoom2Feedback({
          tone: "info",
          text: "整理完成：当前脉络状态良好，没有需要归并或归档的内容。",
        });
      } else {
        const parts: string[] = [];
        if (cooled > 0) parts.push(`归档休眠 ${cooled} 篇`);
        if (merged > 0) parts.push(`合并 ${merged} 篇`);
        if (evicted > 0) parts.push(`清理过期 ${evicted} 篇`);
        if (report?.llmConsolidationRan) parts.push("已完成偏好归纳与语义刷新");
        setLoom2Feedback({
          tone: "info",
          text: `整理归档完成：${parts.join("，")}。`,
        });
      }
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setLoom2Feedback({ tone: "error", text: `整理归档失败：${msg}` });
    } finally {
      setLoom2RunningCycle(false);
    }
  }, [activeProjectId, loom2RunningCycle, refreshLoom2State]);

  const selectedTodoAction = useMemo(
    () => loom2Actions.find((a) => a.actionId === selectedTodoActionId) ?? null,
    [loom2Actions, selectedTodoActionId]
  );

  const prevActiveSessionRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevActiveSessionRef.current;
    if (prev && prev !== activeSessionId) {
      void window.veloom.sessions.flushLoom(prev).catch(() => {});
    }
    prevActiveSessionRef.current = activeSessionId;
  }, [activeSessionId]);

  const pendingTodoCount = useMemo(
    () =>
      loom2Snapshot?.pendingActionCount ??
      loom2Actions.filter(
        (a) =>
          a.status === "pending" ||
          a.status === "draft_saved" ||
          a.status === "plan_saved" ||
          a.status === "executing" ||
          a.status === "awaiting_review" ||
          a.status === "unknown"
      ).length,
    [loom2Snapshot?.pendingActionCount, loom2Actions]
  );

  const loomPlugin = useMemo(
    () => plugins.find((p) => p.id === "veloom.context-loom") ?? null,
    [plugins]
  );
  const loomEnabled = Boolean(loomPlugin?.enabled);
  const activeLoomProfile = useMemo(
    () =>
      loomRegistry.looms.find((l) => l.id === loomRegistry.activeLoomId) ??
      loomRegistry.looms[0] ??
      null,
    [loomRegistry]
  );

  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const activeSessionRef = useRef<string | null>(null);
  activeSessionRef.current = activeSessionId;
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;

  const activeLiveTurn = activeSessionId ? liveTurns[activeSessionId] ?? null : null;
  const isStreaming = activeLiveTurn !== null;

  const handleToggleLoomReference = useCallback(async () => {
    if (isStreaming) return;
    if (!activeSessionId) {
      setDraftLoomRef((v) => !v);
      return;
    }
    const current = sessions.find((s) => s.id === activeSessionId);
    const next = !Boolean(current?.loomReferenceEnabled);
    try {
      const res = await window.veloom.sessions.updateConfig(activeSessionId, {
        loomReferenceEnabled: next,
      });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      setSessionToast(
        next
          ? "已为本会话开启「脉络引用」：将按需只读查脉络，并在对话结束后自动沉淀新增内容与衍生品摘要。"
          : "已关闭本会话「脉络引用」：恢复为临时对话。"
      );
    } catch (reason) {
      setErrorText(reason instanceof Error ? reason.message : String(reason));
    }
  }, [activeSessionId, isStreaming, sessions]);
  const streamingSessionId = useMemo(() => Object.keys(liveTurns)[0] ?? null, [liveTurns]);
  const pendingPermission = activeSessionId ? pendingPermissionsBySession[activeSessionId] ?? null : null;
  const activeUsage = activeSessionId ? sessionUsages[activeSessionId] ?? null : null;

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => setSystemTheme(e.matches ? "dark" : "light");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    void window.veloom.settings.setThemeSource(themePreference).then((res) => {
      if (themePreference === "system" && res?.resolvedTheme) {
        setSystemTheme(res.resolvedTheme);
      }
    }).catch(() => {});
    try {
      window.localStorage.setItem("veloom:theme", themePreference);
    } catch {
      // ignore storage errors
    }
  }, [theme, themePreference]);

  useEffect(() => {
    document.documentElement.style.setProperty("--vl-content-font-size", `${preferences.contentFontSize}px`);
    document.documentElement.style.setProperty("--vl-code-font-size", `${preferences.codeFontSize}px`);
  }, [preferences.contentFontSize, preferences.codeFontSize]);

  const handleUpdatePreferences = useCallback(async (patch: AppPreferencesPatch) => {
    const saved = await window.veloom.settings.setPreferences(patch);
    setPreferences(saved);
    return saved;
  }, []);

  const handleChangeThemePreference = useCallback(
    (next: ThemePreference) => {
      setPreferences((prev) => ({ ...prev, theme: next }));
      void window.veloom.settings
        .setPreferences({ theme: next })
        .then(setPreferences)
        .catch(() => {});
    },
    []
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      } else if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setSettingsOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    void (async () => {
      const [provs, projs, registry, savedPrefs] = await Promise.all([
        window.veloom.providers.list(),
        window.veloom.projects.list(),
        window.veloom.loom.listProfiles(),
        window.veloom.settings.getPreferences().catch(() => DEFAULT_PREFERENCES),
      ]);
      setPreferences(savedPrefs);
      setProviders(provs);
      const preferredReady =
        savedPrefs.defaultProviderId && provs.some((p) => p.id === savedPrefs.defaultProviderId && p.ready)
          ? savedPrefs.defaultProviderId
          : null;
      const firstReady = preferredReady ?? provs.find((p) => p.ready)?.id ?? "antigravity";
      setDraftProviderId(firstReady);
      if (preferredReady) {
        setDraftModelId(savedPrefs.defaultModelId);
        setDraftThoughtLevel(savedPrefs.defaultThoughtLevel);
      }
      setProjects(projs);
      setLoomRegistry(registry);
      if (projs.length > 0) {
        setActiveProjectId(projs[0].id);
      }
    })();
  }, []);

  function beginLoomSelection(loomId: string, file: string, mode: MarkdownEditorMode) {
    const selection = { loomId, file };
    if (loomSelection.current?.loomId !== loomId) setLoomOverview(null);
    loomSelection.current = selection;
    loomDirtyRef.current = false;
    setLoomSelectedFile(file);
    setLoomEditorMode(mode);
    setLoomDocument(null);
    setLoomReadError(null);
    return selection;
  }

  async function openLoomFile(loomId: string | undefined, file: string, mode: MarkdownEditorMode, overview?: Promise<LoomOverview> | LoomOverview) {
    if (!loomId) return;
    const selection = beginLoomSelection(loomId, file, mode);
    try {
      const [nextOverview, snapshot] = await Promise.all([
        overview ?? (file === LOOM_OVERVIEW_PATH ? window.veloom.loom.getOverview(loomId) : null),
        file === LOOM_OVERVIEW_PATH ? null : window.veloom.loom.readFile(file, loomId),
      ]);
      if (loomSelection.current !== selection) return;
      if (nextOverview) setLoomOverview(nextOverview);
      setLoomDocument(snapshot);
    } catch (error) {
      if (loomSelection.current === selection) setLoomReadError(error instanceof Error ? error.message : String(error));
    }
  }

  async function loadLoomData(loomId?: string, file = LOOM_OVERVIEW_PATH, mode: MarkdownEditorMode = "preview") {
    if (loomId) await openLoomFile(loomId, file, mode, window.veloom.loom.init(loomId));
  }

  async function refreshLoomOverview() {
    const selection = loomSelection.current;
    if (!selection) return;
    const overview = await window.veloom.loom.getOverview(selection.loomId);
    if (loomSelection.current === selection) setLoomOverview(overview);
  }

  useEffect(() => {
    if (!loomEnabled) {
      loomSelection.current = null;
      loomDirtyRef.current = false;
      setLoomOverview(null);
      setLoomDocument(null);
    } else if (loomRegistry.activeLoomId && loomRegistry.activeLoomId !== loomSelection.current?.loomId) {
      void loadLoomData(loomRegistry.activeLoomId);
    }
  }, [loomEnabled, loomRegistry.activeLoomId]);

  useEffect(() => {
    if (!activeProjectId) {
      setScheduleTasks([]);
      setSelectedScheduleTaskId(null);
      return;
    }
    void window.veloom.schedules.list(activeProjectId).then(setScheduleTasks);
  }, [activeProjectId]);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId]
  );

  const activeProjectPath = activeProject?.path;
  const skills = skillList.root === activeProjectPath ? skillList.entries : [];
  const displayedProjectId = useRef(activeProjectId);
  React.useLayoutEffect(() => {
    if (displayedProjectId.current === activeProjectId) return;
    const previous = displayedProjectId.current;
    if (previous && projects.some(project => project.id === previous)) composerByProject.current.set(previous, { input, attachments, quickInput, quickAttachments, quickSources });
    const saved = activeProjectId ? composerByProject.current.get(activeProjectId) : undefined;
    displayedProjectId.current = activeProjectId;
    pendingSpaceVisit.current = null;
    setVisits({ before: [], after: [] });
    replaySpace.current = null;
    setSpaceLocation({ path: "", directory: true });
    setDirectoryRequest(null);
    const savedSpace = activeProjectId ? spacesByProject.current.get(activeProjectId) : null;
    if (savedSpace && activeProject?.path) {
      setSpaceCategory(savedSpace.category);
      setSpaceLocation(savedSpace.space);
      replaySpace.current = savedSpace.space;
      if (savedSpace.space.directory) setDirectoryRequest({ relativePath: savedSpace.space.path, seq: ++navigationSequence.current });
      setRequestedSpaceFilePath(savedSpace.space.directory ? null : activeProject.path + "/" + savedSpace.space.path);
    } else {
      setSpaceCategory("all");
      setRequestedSpaceFilePath(null);
    }
    setRequestedFilePath(null);
    setRequestedWebUrl(null);
    setQuickOpen(false);
    setQuickShowTranscript(false);
    setQuickPinned(false);
    setInlineAiTasksByFile({});
    setQuickInput(saved?.quickInput ?? "");
    setQuickAttachments(saved?.quickAttachments ?? []);
    setQuickSources(saved?.quickSources ?? []);
    setActiveSessionId(null);
    setMessages([]);
    setErrorText(null);
    setSessionToast(null);
    setSelectedScheduleTaskId(null);
    setInput(saved?.input ?? "");
    setAttachments(saved?.attachments ?? []);
  }, [activeProjectId]);
  const activeProjectPathRef = useRef(activeProjectPath);
  activeProjectPathRef.current = activeProjectPath;
  useEffect(() => {
    setDrafts([]);
    if (activeProjectPath) void refreshDrafts().catch((error) => setErrorText(String(error)));
  }, [activeProjectPath]);

  const reloadExtensions = useCallback(async () => {
    const root = activeProjectPathRef.current;
    const request = ++extensionRequest.current;
    try {
      const [nextPlugins, servers, entries] = await Promise.all([
        window.veloom.extensions.listPlugins(),
        window.veloom.extensions.listMcpServers(),
        window.veloom.extensions.listSkills(root),
      ]);
      if (request !== extensionRequest.current || root !== activeProjectPathRef.current) return;
      const previous = probeTargets.current;
      const targets = new Map<string, string>();
      for (const server of servers) {
        targets.set(`mcp:${server.id}`, JSON.stringify([server.enabled, server.url, server.command, server.args, server.env, server.headers]));
      }
      for (const plugin of nextPlugins) {
        targets.set(`veloom:${plugin.id}`, JSON.stringify([plugin.enabled, plugin.path, plugin.cli, plugin.settings?.cliCommand]));
      }
      probeTargets.current = targets;
      setPluginAuthProbes(probes => {
        const obsolete = Object.keys(probes).filter(key => previous.has(key) && previous.get(key) !== targets.get(key));
        if (!obsolete.length) return probes;
        const next = { ...probes };
        for (const key of obsolete) delete next[key];
        return next;
      });
      setPlugins(nextPlugins);
      setMcpServers(servers);
      setSkillList({ root, entries });
      setExtensionError(null);
    } catch (error) {
      if (request === extensionRequest.current && root === activeProjectPathRef.current) {
        setExtensionError(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  }, []);

  useEffect(() => {
    void reloadExtensions().catch(() => {});
    return () => { extensionRequest.current += 1; };
  }, [activeProjectPath, reloadExtensions]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const currentProviderId: ProviderId = activeSession?.providerId ?? draftProviderId;
  const currentModelId: string | null = activeSession ? activeSession.modelId : draftModelId;
  const currentThoughtLevel: string | null = activeSession ? activeSession.thoughtLevel : draftThoughtLevel;
  const currentProviderConfig = providerConfigs[currentProviderId] ?? null;

  useEffect(() => {
    const prov = providers.find((p) => p.id === currentProviderId);
    if (!prov?.ready) return;
    let cancelled = false;
    setLoadingConfig(true);
    window.veloom.providers
      .getConfig(currentProviderId, activeSessionId)
      .then((cfg) => {
        if (cancelled) return;
        setProviderConfigs((prev) => ({ ...prev, [currentProviderId]: cfg }));
        if (!activeSessionId) {
          setDraftModelId((m) => m ?? cfg.currentModelId);
          setDraftThoughtLevel((t) => t ?? cfg.currentThoughtLevel);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingConfig(false);
      });
    return () => {
      cancelled = true;
    };
  }, [currentProviderId, activeSessionId, providers]);

  useEffect(() => {
    if (!activeProjectId) {
      setSessions([]);
      setOrganization(DEFAULT_ORG);
      setActiveSessionId(null);
      setMessages([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const [list, org] = await Promise.all([
        window.veloom.sessions.list(activeProjectId, searchQuery),
        window.veloom.sessions.getOrganization(activeProjectId),
      ]);
      if (cancelled) return;
      setSessions(list);
      setOrganization(org);
      const jumpTarget = pendingJumpSessionIdRef.current;
      if (jumpTarget && list.some((s) => s.id === jumpTarget)) {
        pendingJumpSessionIdRef.current = null;
        setActiveSessionId(jumpTarget);
      } else {
        setActiveSessionId((cur) => (cur && list.some((s) => s.id === cur) ? cur : list[0]?.id ?? null));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, searchQuery]);

  useEffect(() => {
    if (!activeSessionId) {
      setMessages([]);
      return;
    }
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    let live = true;
    setMessages(previous => previous.filter(m => m.sessionId === activeSessionId));
    void window.veloom.sessions.getMessages(activeSessionId).then(result => {
      if (live && activeSessionRef.current === activeSessionId) setMessages(prev => result.length || !prev.some(m => m.id.startsWith("local-") && m.sessionId === activeSessionId) ? result : prev);
    });
    setErrorText(null);
    return () => { live = false; };
  }, [activeSessionId]);

  useEffect(() => {
    const unsub = window.veloom.chat.onEvent((ev) => {
      if (ev.type === "draft_proposed") {
        if (ev.draft.projectRoot !== activeProjectPathRef.current) return;
        setDrafts((prev) => [ev.draft, ...prev.filter((d) => d.draftId !== ev.draft.draftId)]);
        setShowRightPane(true);
        return;
      }

      if (ev.type === "theme_changed") {
        setSystemTheme(ev.resolvedTheme);
        return;
      }

      if (ev.type === "draft_updated") {
        setDrafts((prev) => prev.map((d) => (d.draftId === ev.draft.draftId ? ev.draft : d)));
        return;
      }

      if (ev.type === "schedule_run_updated") {
        setLatestScheduleRun({ taskId: ev.taskId, run: ev.run });
        if (ev.run.status === "succeeded") {
          void refreshLoomOverview().catch(() => {});
        }
        return;
      }

      if (ev.type === "config_updated") {
        setProviderConfigs((prev) => ({ ...prev, [ev.config.providerId]: ev.config }));
        return;
      }

      if (ev.type === "usage_update") {
        setSessionUsages((prev) => ({ ...prev, [ev.sessionId]: ev.usage }));
        return;
      }

      if (ev.type === "session_updated") {
        setSessions((prev) => prev.map((s) => (s.id === ev.session.id ? ev.session : s)));
        return;
      }

      if (ev.type === "commands_updated") {
        setCommandsBySession((prev) => ({ ...prev, [ev.sessionId]: ev.commands }));
        return;
      }

      if (ev.type === "file_changed") {
        setFileChangedSignal((prev) => ({ filePath: ev.filePath, seq: (prev?.seq ?? 0) + 1 }));
        return;
      }

      if (ev.type === "browser_open_url") {
        navigateRef.current("chat");
        setShowRightPane(true);
        setRequestedWebUrl(ev.url);
        return;
      }

      if (ev.type === "plugin_auth_changed") {
        setPluginAuthProbes((prev) => ({ ...prev, [ev.result.pluginKey]: ev.result }));
        void reloadExtensions().catch(() => {});
        return;
      }

      if (ev.type === "turn_started") {
        setLiveTurns((prev) => ({
          ...prev,
          [ev.sessionId]: {
            providerId: ev.providerId,
            startedAt: ev.startedAt,
            stage: "connecting",
            stageLabel: "正在连接引擎…",
            blocks: [],
          },
        }));
        if (ev.sessionId === activeSessionRef.current) {
          setErrorText(null);
          void window.veloom.sessions.getMessages(ev.sessionId).then((msgs) => {
            if (activeSessionRef.current === ev.sessionId) {
              setMessages(msgs);
            }
          });
        }
        return;
      }

      if (ev.type === "turn_stage") {
        setLiveTurns((prev) => {
          const cur = prev[ev.sessionId];
          if (!cur) return prev;
          return {
            ...prev,
            [ev.sessionId]: { ...cur, stage: ev.stage, stageLabel: ev.label },
          };
        });
        return;
      }

      if (
        ev.type === "text_delta" ||
        ev.type === "thought_delta" ||
        ev.type === "tool_call" ||
        ev.type === "tool_call_update" ||
        ev.type === "plan_update" ||
        ev.type === "plan_removed" ||
        ev.type === "notice" ||
        ev.type === "compaction_update"
      ) {
        setLiveTurns((prev) => {
          const cur = prev[ev.sessionId];
          if (!cur) return prev;
          return {
            ...prev,
            [ev.sessionId]: {
              ...cur,
              blocks: applyStreamEventToBlocks(cur.blocks, ev),
            },
          };
        });
        return;
      }

      if (ev.type === "permission_request") {
        setPendingPermissionsBySession((prev) => ({ ...prev, [ev.sessionId]: ev.request }));
        return;
      }

      if (ev.type === "turn_completed") {
        setLiveTurns((prev) => {
          if (!(ev.sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.sessionId];
          return next;
        });
        setPendingPermissionsBySession((prev) => {
          if (!(ev.sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.sessionId];
          return next;
        });
        setInlineAiTasksByFile((prev) => {
          let changed = false;
          const next: typeof prev = {};
          for (const [fp, task] of Object.entries(prev)) {
            if (task.sessionId === ev.sessionId && task.phase === "running") {
              next[fp] = { ...task, phase: "reply" };
              changed = true;
            } else {
              next[fp] = task;
            }
          }
          if (changed) void refreshDrafts();
          return changed ? next : prev;
        });
        if (ev.sessionId === activeSessionRef.current) {
          void window.veloom.sessions.getMessages(ev.sessionId).then((messages) => {
            if (activeSessionRef.current === ev.sessionId) setMessages(messages);
          });
        }
        if (activeProjectId) {
          void window.veloom.sessions.list(activeProjectId, searchQueryRef.current).then(setSessions);
        }
        return;
      }

      if (ev.type === "turn_error") {
        setLiveTurns((prev) => {
          if (!(ev.sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.sessionId];
          return next;
        });
        setPendingPermissionsBySession((prev) => {
          if (!(ev.sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.sessionId];
          return next;
        });
        setInlineAiTasksByFile((prev) => {
          let changed = false;
          const next: typeof prev = {};
          for (const [fp, task] of Object.entries(prev)) {
            if (task.sessionId === ev.sessionId && task.phase === "running") {
              next[fp] = { ...task, phase: "reply" };
              changed = true;
            } else {
              next[fp] = task;
            }
          }
          return changed ? next : prev;
        });
        if (ev.sessionId === activeSessionRef.current) {
          setErrorText(ev.error);
        }
      }
    });
    return unsub;
  }, [activeProjectId]);

  useEffect(() => {
    if (!stickToBottomRef.current || messageTarget?.sessionId === activeSessionId) return;
    chatEndRef.current?.scrollIntoView({ behavior: isStreaming ? "auto" : "smooth" });
  }, [messages, activeLiveTurn, pendingPermission, isStreaming]);

  function handleChatScroll() {
    const el = chatScrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 88;
    stickToBottomRef.current = nearBottom;
    setShowJumpBottom(!nearBottom && (isStreaming || distance > 180));
  }

  function scrollToBottomNow() {
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    setMessageTarget(null);
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }

  useEffect(() => {
    if (!messageTarget || navTab !== "chat" || messageTarget.sessionId !== activeSessionId) return;
    const row = chatScrollRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageTarget.id)}"]`);
    if (!row) return;
    stickToBottomRef.current = false;
    let target = row;
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    const needle = messageTarget.query.toLowerCase();
    let textNode = walker.nextNode();
    while (needle && textNode) {
      const index = textNode.textContent?.toLowerCase().indexOf(needle) ?? -1;
      if (index >= 0 && textNode.parentElement) {
        const range = document.createRange();
        range.setStart(textNode, index);
        range.setEnd(textNode, index + messageTarget.query.length);
        CSS.highlights.set("message-hit", new Highlight(range));
        target = textNode.parentElement;
        break;
      }
      textNode = walker.nextNode();
    }
    target.scrollIntoView({ block: "center" });
    row.focus({ preventScroll: true });
    return () => { CSS.highlights.delete("message-hit"); };
  }, [messageTarget, messages, activeSessionId, navTab]);

  function startResize(side: "left" | "right", startX: number) {
    setDraggingSide(side);
    const initial = side === "left" ? columns.left : columns.right;
    const onMove = (ev: MouseEvent) => {
      if (side === "left") {
        const next = initial + (ev.clientX - startX);
        if (next <= COLLAPSE_WIDTH) {
          setSidebarCollapsed(true);
        } else {
          setSidebarCollapsed(false);
          setSidebarWidth(Math.min(columns.leftMax, Math.max(240, next)));
        }
      } else {
        const next = initial - (ev.clientX - startX);
        if (next <= COLLAPSE_WIDTH) {
          setRightFullscreen(false);
          if (quickDocked) setQuickOpen(false);
          else setShowRightPane(false);
        } else {
          if (!quickDocked) setShowRightPane(true);
          setRightFullscreen(false);
          setRightPreference(Math.min(columns.rightMax, Math.max(240, next)));
        }
      }
    };
    const onUp = () => {
      setDraggingSide(null);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  async function refreshSessions() {
    if (!activeProjectId) return;
    const list = await window.veloom.sessions.list(activeProjectId, searchQuery);
    setSessions(list);
  }

  async function handlePickProject() {
    const proj = await window.veloom.projects.pickAndOpen();
    if (!proj) return;
    const list = await window.veloom.projects.list();
    setProjects(list);
    setActiveProjectId(proj.id);
    setSearchQuery("");
    setNavTab("chat");
  }

  async function handleRemoveProject(projectId: string) {
    await window.veloom.projects.remove(projectId);
    rightTabsByProject.current.delete(projectId);
    spacesByProject.current.delete(projectId);
    composerByProject.current.delete(projectId);
    const list = await window.veloom.projects.list();
    setProjects(list);
    if (activeProjectId === projectId) {
      setActiveProjectId(list[0]?.id ?? null);
    }
  }

  async function handleNewSession() {
    if (!activeProjectId) return;
    const preferredProvider =
      preferences.defaultProviderId && providers.some((p) => p.id === preferences.defaultProviderId && p.ready)
        ? preferences.defaultProviderId
        : currentProviderId;
    const preferredModel =
      preferredProvider === preferences.defaultProviderId
        ? preferences.defaultModelId
        : currentModelId;
    const preferredThought =
      preferredProvider === preferences.defaultProviderId
        ? preferences.defaultThoughtLevel
        : currentThoughtLevel;
    const created = await window.veloom.sessions.create(activeProjectId, preferredProvider);
    let finalSession = created;
    if (preferredModel || preferredThought) {
      const updated = await window.veloom.sessions.updateConfig(created.id, {
        modelId: preferredModel,
        thoughtLevel: preferredThought,
      });
      finalSession = updated.session;
    }
    if (navTab === "chat" && activeSessionId) recordVisit();
    setMessageTarget(null);
    setSessions((prev) => [finalSession, ...prev]);
    setActiveSessionId(finalSession.id);
    setNavTab("chat");
  }

  async function handleSelectProvider(providerId: ProviderId) {
    if (isStreaming) return;
    if (!activeSessionId) {
      setDraftProviderId(providerId);
      setDraftModelId(null);
      setDraftThoughtLevel(null);
      return;
    }
    setLoadingConfig(true);
    try {
      const res = await window.veloom.sessions.updateConfig(activeSessionId, { providerId });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      if (res.config) {
        setProviderConfigs((prev) => ({ ...prev, [providerId]: res.config! }));
      }
    } finally {
      setLoadingConfig(false);
    }
  }

  async function handleSelectModel(modelId: string) {
    if (isStreaming) return;
    if (!activeSessionId) {
      setDraftModelId(modelId);
      return;
    }
    const res = await window.veloom.sessions.updateConfig(activeSessionId, { modelId });
    setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
    if (res.config) {
      setProviderConfigs((prev) => ({ ...prev, [res.session.providerId]: res.config! }));
    }
  }

  async function handleSelectThoughtLevel(thoughtLevel: string) {
    if (isStreaming) return;
    if (!activeSessionId) {
      setDraftThoughtLevel(thoughtLevel);
      return;
    }
    const res = await window.veloom.sessions.updateConfig(activeSessionId, { thoughtLevel });
    setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
    if (res.config) {
      setProviderConfigs((prev) => ({ ...prev, [res.session.providerId]: res.config! }));
    }
  }

  async function handleSend(inline = false) {
    const text = (inline ? quickPrompt() : input).trim();
    const sentAttachments = inline ? quickSources.reduce((list, source) => addReference(list, source.reference), quickAttachments) : attachments;
    const changeInput = inline ? setQuickInput : setInput;
    const changeAttachments = inline ? setQuickAttachments : setAttachments;
    const key = activeSessionId ?? "new:" + activeProjectId;
    const projectId = activeProjectId;
    if (!projectId || (!text && !sentAttachments.length) || isStreaming || sending.current.has(key)) return;
    sending.current.add(key);
    setSendingKey(key);
    let sessionId = activeSessionId;
    let optimisticId: string | undefined;
    try {
      if (!sessionId) {
        const created = await window.veloom.sessions.create(projectId, draftProviderId);
        let finalSession = created;
        if (draftModelId || draftThoughtLevel || draftLoomRef) {
          const res = await window.veloom.sessions.updateConfig(created.id, {
            modelId: draftModelId,
            thoughtLevel: draftThoughtLevel,
            loomReferenceEnabled: draftLoomRef,
          });
          finalSession = res.session;
        }
        if (displayedProjectId.current !== projectId || activeSessionRef.current !== null) return;
        setSessions((prev) => [finalSession, ...prev]);
        setActiveSessionId(finalSession.id);
        activeSessionRef.current = finalSession.id;
        sessionId = finalSession.id;
        sending.current.add(sessionId);
        setSendingKey(sessionId);
      }

      const optimisticUser: MessageRecord = {
        id: `local-${Date.now()}`,
        sessionId,
        role: "user",
        content: text,
        thought: "",
        toolCalls: [],
        attachments: sentAttachments.length > 0 ? sentAttachments : undefined,
        providerId: currentProviderId,
        createdAt: new Date().toISOString(),
      };
      optimisticId = optimisticUser.id;
      setMessages((prev) => [...prev, optimisticUser]);
      setMessageTarget(null);
      stickToBottomRef.current = true;
      setShowJumpBottom(false);
      changeInput("");
      changeAttachments([]);
      if (inline) {
        setQuickSources([]);
        setQuickShowTranscript(true);
      }
      setErrorText(null);
      const result = await window.veloom.chat.send(sessionId, text, sentAttachments.length ? sentAttachments : undefined);
      if (!result.ok) throw new Error(result.error || "发送失败");
    } catch (error) {
      if (displayedProjectId.current === projectId && activeSessionRef.current === sessionId) {
        setErrorText(error instanceof Error ? error.message : String(error));
        if (optimisticId) {
          setMessages(previous => previous.filter(m => m.id !== optimisticId));
          changeInput(previous => previous || (inline ? quickInput : text));
          changeAttachments(previous => (inline ? quickAttachments : sentAttachments).reduce(addReference, previous));
          if (inline) setQuickSources(previous => [...quickSources, ...previous.filter(item => !quickSources.some(source => source.text === item.text))]);
        }
      }
    } finally {
      sending.current.delete(key);
      if (sessionId) sending.current.delete(sessionId);
      setSendingKey(previous => previous === key || previous === sessionId ? null : previous);
    }
  }

  async function handleRegenerate(messageId: string) {
    if (!activeSessionId || isStreaming) return;
    setErrorText(null);
    stickToBottomRef.current = true;
    const res = await window.veloom.chat.retryFromMessage(activeSessionId, messageId);
    if (!res.ok && res.error && activeSessionRef.current === activeSessionId) {
      setErrorText(res.error);
    }
  }

  async function handleEditResend(messageId: string) {
    if (!activeSessionId || isStreaming) return;
    const trimmed = editingUserMsgText.trim();
    if (!trimmed) return;
    setErrorText(null);
    stickToBottomRef.current = true;
    const res = await window.veloom.chat.retryFromMessage(activeSessionId, messageId, trimmed);
    if (activeSessionRef.current !== activeSessionId) return;
    if (res.ok) {
      setEditingUserMsgId(null);
      setEditingUserMsgText("");
    } else if (res.error) {
      setErrorText(res.error);
    }
  }

  function flashSessionToast(msg: string) {
    setSessionToast(msg);
    window.setTimeout(() => {
      setSessionToast((cur) => (cur === msg ? null : cur));
    }, 3000);
  }

  const estimatedContextTokens = useMemo(() => {
    if (activeUsage && activeUsage.used > 0) return activeUsage.used;
    let total = 0;
    for (const m of messages) {
      const text = `${m.content || ""}${m.thought || ""}`;
      if (!text) continue;
      const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
      const other = text.length - cjk;
      total += Math.round(cjk * 1.45 + other / 3.8);
    }
    return total;
  }, [activeUsage, messages]);

  async function handleCompactSession() {
    if (!activeSessionId || isStreaming || compactingSession) return;
    setCompactingSession(true);
    setErrorText(null);
    try {
      const res = await window.veloom.sessions.compact(activeSessionId);
      if (!res.ok) {
        setErrorText(res.error || "压缩上下文失败");
        return;
      }
      const nextMsgs = await window.veloom.sessions.getMessages(activeSessionId);
      setMessages(nextMsgs);
      flashSessionToast(`已将 ${res.compactedCount} 条历史消息压缩为精简摘要`);
    } finally {
      setCompactingSession(false);
    }
  }

  async function handleExportConversation(messageId?: string) {
    if (!activeSessionId) return;
    const res = await window.veloom.sessions.exportMarkdown({
      sessionId: activeSessionId,
      messageId,
      saveToSpace: Boolean(activeProject),
    });
    if (res.canceled) return;
    if (!res.ok) {
      setErrorText(res.error || "导出 Markdown 失败");
      return;
    }
    if (res.savedPath && activeProject && res.savedPath.startsWith(activeProject.path.replace(/\/$/, "") + "/")) {
      setNavTab("chat");
      setShowRightPane(true);
      setRequestedFilePath(res.savedPath);
      flashSessionToast(messageId ? "已将该条回复存为空间文档" : "已将完整对话归档到空间");
    } else if (res.savedPath) {
      flashSessionToast("已导出 Markdown 文件");
    }
  }

  async function handleOpenSearchItem(item: GlobalSearchItem, query: string) {
    if (item.kind === "session" || item.kind === "message") {
      const targetSessionId = item.sessionId || item.targetId;
      if (navTab === "chat" && targetSessionId !== activeSessionId) recordVisit();
      setSearchQuery("");
      setMessageTarget(item.kind === "message" && item.id.startsWith("message:")
        ? { sessionId: targetSessionId, id: item.id.slice("message:".length), query } : null);
      if (item.projectId && item.projectId !== activeProjectId) {
        pendingJumpSessionIdRef.current = targetSessionId;
        setActiveProjectId(item.projectId);
      } else {
        setActiveSessionId(targetSessionId);
      }
      setNavTab("chat");
      return;
    }
    if (item.kind === "file" && item.path) {
      openSpaceFile(item.path);
      return;
    }
    if (item.kind === "loom_note") {
      if (item.id.startsWith("loom2:")) {
        setLoomSelectedDocId(item.targetId);
        setLoomHighlightedAnchorId(null);
        setLoomSubView("docs");
        setNavTab("loom");
        return;
      }
      setNavTab("loom");
      await handleSelectLoomFile(item.targetId);
    }
  }

  async function handlePermissionDecision(optionId: string | null) {
    if (!pendingPermission) return;
    const { requestId, sessionId } = pendingPermission;
    setPendingPermissionsBySession((prev) => {
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
    await window.veloom.chat.respondPermission(requestId, optionId);
  }

  function handleOpenLocalFile(filePath: string, line?: number) {
    setNavTab("chat");
    setShowRightPane(true);
    setRequestedFilePath(filePath);
    setRequestedFileLine(line ?? null);
  }

  function handleOpenWebUrl(url: string) {
    setNavTab("chat");
    setShowRightPane(true);
    setRequestedWebUrl(url);
  }

  function handlePreviewArtifact(lang: "html" | "svg", code: string) {
    setNavTab("chat");
    setShowRightPane(true);
    setRequestedArtifact({ lang, code, seq: Date.now() });
  }

  function getProviderLabel(providerId: ProviderId | null | undefined): string {
    if (!providerId) return "Agent";
    const found = providers.find((p) => p.id === providerId);
    if (found) return found.label;
    return FALLBACK_PROVIDER_LABELS[providerId] ?? providerId.replace(/^api:/, "");
  }

  async function refreshDrafts() {
    const root = activeProjectPathRef.current;
    if (!root) return;
    const list = await window.veloom.files.listDrafts(root);
    if (activeProjectPathRef.current === root) setDrafts(list);
  }

  async function refreshProviders() {
    const provs = await window.veloom.providers.list();
    setProviders(provs);
    const activeProv = provs.find((p) => p.id === currentProviderId);
    if (activeProv?.ready) {
      const cfg = await window.veloom.providers.getConfig(currentProviderId, activeSessionId);
      setProviderConfigs((prev) => ({ ...prev, [currentProviderId]: cfg }));
    }
  }

  async function handleEnableLoom() {
    const updated = await window.veloom.extensions.togglePlugin("veloom.context-loom", true);
    setPlugins(updated);
    void reloadExtensions().catch(() => {});
    const reg = await window.veloom.loom.listProfiles();
    setLoomRegistry(reg);
    await loadLoomData(reg.activeLoomId ?? undefined, LOOM_OVERVIEW_PATH);
  }

  async function confirmDiscardLoomDirty(): Promise<boolean> {
    if (!loomDirtyRef.current) return true;
    const ok = await confirmAction({
      title: "放弃未保存的修改？",
      description: "当前脉络文档有尚未保存的更改，切换后会丢失这些改动。",
      confirmLabel: "放弃并切换",
      tone: "danger",
    });
    if (ok) loomDirtyRef.current = false;
    return ok;
  }

  async function handleSelectLoomFile(relPath: string, mode: MarkdownEditorMode = "preview") {
    if (loomSelection.current?.loomId !== activeLoomProfile?.id || !(await confirmDiscardLoomDirty())) return;
    if (navTab === "loom" && relPath !== loomSelectedFile) recordVisit();
    await openLoomFile(activeLoomProfile?.id, relPath, mode);
  }

  async function handleSelectLoom(loomId: string, file = LOOM_OVERVIEW_PATH, remember = true) {
    if (!(await confirmDiscardLoomDirty())) return;
    if (remember && navTab === "loom" && (loomId !== activeLoomProfile?.id || file !== loomSelectedFile)) recordVisit();
    const request = ++loomProfileRequest.current;
    const selection = beginLoomSelection(loomId, file, "preview");
    try {
      const res = await window.veloom.loom.selectActiveProfile(loomId);
      if (request !== loomProfileRequest.current) return;
      setLoomRegistry(res.registry);
      if (loomSelection.current === selection) await openLoomFile(loomId, file, "preview", res.overview);
    } catch (error) {
      if (loomSelection.current === selection) setLoomReadError(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleRebuildLoomIndex() {
    const selection = loomSelection.current;
    if (!selection) return false;
    if (
      selection.file === "INDEX.md" &&
      loomDirtyRef.current &&
      !(await confirmAction({
        title: "重建脉络索引？",
        description: "索引文档当前有未保存的修改，重建会覆盖这些更改。",
        confirmLabel: "仍要重建",
        tone: "danger",
      }))
    ) {
      return false;
    }
    const overview = await window.veloom.loom.rebuildIndex(selection.loomId);
    if (loomSelection.current !== selection) return false;
    if (selection.file === "INDEX.md") await openLoomFile(selection.loomId, selection.file, loomEditorMode, overview);
    else setLoomOverview(overview);
    return true;
  }

  async function handleUpdateLoomNoteMeta(input: LoomNoteMetadataUpdate) {
    const selection = loomSelection.current;
    if (!selection || selection.file !== `notes/${input.slug}.md` || !loomDocument || loomDirtyRef.current) {
      throw new Error("请先保存当前正文，再编辑专题元信息");
    }
    const { overview, file } = await window.veloom.loom.updateNoteMetadata(input, selection.loomId).catch(async (error) => {
      if (loomSelection.current === selection) await refreshLoomOverview().catch(() => {});
      throw error;
    });
    if (loomSelection.current !== selection) return;
    setLoomOverview(overview);
    if (!loomDirtyRef.current) setLoomDocument(file);
  }

  async function handleSaveLoomFile(content: string) {
    const selection = loomSelection.current;
    if (!selection || selection.file !== loomSelectedFile || selection.loomId !== activeLoomProfile?.id || !loomDocument) {
      throw new Error("请先重新读取要保存的脉络文档");
    }
    const saved = await window.veloom.loom.saveFile(loomDocument.path, content, selection.loomId, loomDocument.revision);
    if (loomSelection.current !== selection) return;
    setLoomOverview(saved);
    setLoomDocument({ path: loomDocument.path, content, revision: saved.revision });
  }

  async function handleLoomDrivePrompt(promptText: string, autoSend = false) {
    setNavTab("chat");
    if (!autoSend || !activeProjectId || isStreaming) {
      setInput(promptText);
      return;
    }
    let targetSessionId = activeSessionId;
    if (!targetSessionId) {
      const created = await window.veloom.sessions.create(activeProjectId, currentProviderId);
      let finalSession = created;
      if (currentModelId || currentThoughtLevel) {
        const updated = await window.veloom.sessions.updateConfig(created.id, {
          modelId: currentModelId,
          thoughtLevel: currentThoughtLevel,
        });
        finalSession = updated.session;
      }
      setSessions((prev) => [finalSession, ...prev]);
      setActiveSessionId(finalSession.id);
      targetSessionId = finalSession.id;
    }
    setInput("");
    setErrorText(null);
    const res = await window.veloom.chat.send(targetSessionId, promptText, []);
    if (!res.ok && res.error) setErrorText(res.error);
  }

  function handleDistillContentToLoom(snippet: string, sourceLabel: string) {
    const loomLabel = activeLoomProfile?.name ?? "当前脉络";
    const promptText = [
      `请将以下来自「${sourceLabel}」的关键结论、决策或可复用经验，归并沉淀到脉络「${loomLabel}」中：`,
      "1. 先调用 veloom_loom_read_summary 与 veloom_loom_search 检查是否已有相关 L1 专题，避免重复建篇；",
      "2. 用 veloom_loom_upsert_note 增量更新或新建对应 L1 专题（标注日期与来源）；",
      "3. 如有影响长期工作口径的要点，再同步精简更新 L3 总纲（veloom_loom_update_summary）。",
      "",
      "---",
      snippet.slice(0, 6000),
    ].join("\n");
    setInput(promptText);
    setNavTab("chat");
  }

  function handleDistillFileToLoom(entry: FileEntry) {
    setSessionToast(`正在扫描并整理「${entry.name}」进脉络（原文件保留在项目空间，不复制搬运）…`);
    void handleRunLoom2FastCycle();
  }

  async function handleCreateLoom(input: { name: string; description?: string; dir?: string }) {
    if (!(await confirmDiscardLoomDirty())) return;
    const request = ++loomProfileRequest.current;
    const res = await window.veloom.loom.createProfile(input);
    if (request !== loomProfileRequest.current) return;
    if (!loomEnabled) {
      const updated = await window.veloom.extensions.togglePlugin("veloom.context-loom", true);
      if (request !== loomProfileRequest.current) return;
      setPlugins(updated);
      void reloadExtensions().catch(() => {});
    }
    setLoomRegistry(res.registry);
    await openLoomFile(res.profile.id, "SUMMARY.md", "split", res.overview);
  }

  async function handleRenameLoom(loomId: string, name: string, description?: string) {
    const request = loomProfileRequest.current;
    const nextReg = await window.veloom.loom.renameProfile(loomId, name, description);
    if (request === loomProfileRequest.current) setLoomRegistry(nextReg);
  }

  async function handleRemoveLoom(loomId: string) {
    if (!(await confirmDiscardLoomDirty())) return;
    const request = ++loomProfileRequest.current;
    const nextReg = await window.veloom.loom.removeProfile(loomId);
    if (request !== loomProfileRequest.current) return;
    setLoomRegistry(nextReg);
    if (loomEnabled && nextReg.activeLoomId) await loadLoomData(nextReg.activeLoomId, "SUMMARY.md");
  }

  async function handlePickLoomDir() {
    if (
      loomDirtyRef.current &&
      !(await confirmAction({
        title: "改用其他脉络目录？",
        description: "当前脉络文档有未保存的修改，切换目录后会放弃这些更改。",
        confirmLabel: "继续切换",
        tone: "danger",
      }))
    ) {
      return false;
    }
    const request = ++loomProfileRequest.current;
    const loomId = activeLoomProfile?.id;
    const res = await window.veloom.loom.pickDir(loomId);
    if (!res.ok || request !== loomProfileRequest.current) return false;
    if (res.registry) setLoomRegistry(res.registry);
    if (loomEnabled) await openLoomFile(loomId, "SUMMARY.md", "preview", res.overview);
    return true;
  }

  async function handleAttachMediaAssetToChat(entry: FileEntry) {
    if (activeProject && isImageMediaExt(entry.ext) && entry.ext !== ".svg") {
      try {
        const img = await window.veloom.files.readImageDataUrl(entry.path, activeProject.path);
        if (activeProjectPathRef.current !== activeProject.path) return;
        const commaIdx = img.dataUrl.indexOf(",");
        const dataBase64 = commaIdx >= 0 ? img.dataUrl.slice(commaIdx + 1) : "";
        if (dataBase64) {
          setAttachments((prev) => [
            ...prev,
            {
              id: `media-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              kind: "image",
              name: entry.name,
              path: entry.path,
              relativePath: entry.relativePath,
              mimeType: img.mimeType,
              dataBase64,
            },
          ]);
          setNavTab("chat");
          return;
        }
      } catch {
        // Image exceeds 15 MB or failed dataUrl read; fall back to file reference attachment
      }
    }

    if (activeProjectPathRef.current !== activeProject?.path) return;
    setAttachments((prev) =>
      prev.some((a) => a.kind === "file" && a.path === entry.path)
        ? prev
        : [
            ...prev,
            {
              id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              kind: "file",
              name: entry.name,
              path: entry.path,
              relativePath: entry.relativePath,
            },
          ]
    );
    setNavTab("chat");
    setShowRightPane(true);
    setRequestedFilePath(entry.path);
  }

  const currentPage: PageVisit = {
    tab: navTab, sessionId: activeSessionId, space: spaceLocation, category: spaceCategory,
    loomId: activeLoomProfile?.id ?? null, loomFile: loomSelectedFile, scheduleView,
    taskId: selectedScheduleTaskId, pluginView: pluginsNavView, catalogQuery: marketplace.query,
  };
  function recordVisit() {
    setVisits(previous => ({ before: [...previous.before.slice(-63), currentPage], after: [] }));
  }

  function setNavTab(tab: NavTab) {
    if (tab === navTab) return;
    recordVisit();
    if (tab === "space") setVisitedSpace(true);
    if (tab === "loom") setVisitedLoom(true);
    if (tab !== "chat") setMessageTarget(null);
    setQuickOpen(false);
    selectTab(tab);
  }
  const navigateRef = useRef(setNavTab);
  navigateRef.current = setNavTab;

  function openPluginView(view: PluginsNavView) {
    const changed = view.kind !== pluginsNavView.kind ||
      (view.kind === "detail" && pluginsNavView.kind === "detail" && view.itemKey !== pluginsNavView.itemKey) ||
      (view.kind === "marketplace" && pluginsNavView.kind === "marketplace" &&
        (view.categoryId ?? view.category ?? "") !== (pluginsNavView.categoryId ?? pluginsNavView.category ?? ""));
    if (navTab !== "plugins") setNavTab("plugins");
    else if (changed) recordVisit();
    setPluginsNavView(view);
  }

  function openPluginHome() {
    if (navTab === "plugins" && pluginsNavView.kind === "marketplace" && !pluginsNavView.category && marketplace.query) recordVisit();
    openPluginView({ kind: "marketplace" });
    setPluginNavigation(version => version + 1);
    void catalog.refresh(false, "");
  }

  function cancelSpaceNavigation() {
    const pending = pendingSpaceVisit.current;
    if (!pending) return;
    pendingSpaceVisit.current = null;
    replaySpace.current = pending.page.space;
    setSpaceLocation(pending.page.space);
    setSpaceCategory(pending.page.category);
    setVisits(pending.history);
    selectTab(pending.page.tab);
  }

  function openSpaceFile(filePath: string) {
    const ref = projectReference(filePath);
    if (!ref?.relativePath) return;
    if (spaceLocation.directory || ref.relativePath !== spaceLocation.path) {
      pendingSpaceVisit.current = { page: currentPage, history: visits };
      replaySpace.current = { path: ref.relativePath, directory: false };
      if (navTab === "space") recordVisit();
      setRequestedSpaceFilePath(filePath);
    }
    setNavTab("space");
  }

  function browseDirectory(path: string, category: SpaceCategory = "all") {
    pendingSpaceVisit.current = { page: currentPage, history: visits };
    const location = { path, directory: true };
    replaySpace.current = location;
    setSpaceLocation(location);
    setSpaceCategory(category);
    setRequestedSpaceFilePath(null);
    setDirectoryRequest({ relativePath: path, seq: ++navigationSequence.current });
  }

  function handleSpaceLocation(relativePath: string | null, isDirectory = false) {
    if (!activeProjectId || navTab !== "space" || displayedProjectId.current !== activeProjectId) return;
    const location = { path: relativePath ?? "", directory: isDirectory || !relativePath };
    const expected = replaySpace.current;
    if (expected && (expected.path !== location.path || expected.directory !== location.directory)) return;
    replaySpace.current = null;
    pendingSpaceVisit.current = null;
    spacesByProject.current.set(activeProjectId, { space: location, category: spaceCategory });
    if (location.path === spaceLocation.path && location.directory === spaceLocation.directory) return;
    if (!expected) recordVisit();
    setSpaceLocation(location);
  }

  async function travel(back: boolean) {
    const stack = back ? visits.before : visits.after;
    const destination = stack.at(-1);
    if (!destination) return;
    if (destination.tab === "loom" && (destination.loomId !== activeLoomProfile?.id || destination.loomFile !== loomSelectedFile) && !(await confirmDiscardLoomDirty())) return;
    setVisits(back
      ? { before: visits.before.slice(0, -1), after: [...visits.after, currentPage] }
      : { before: [...visits.before, currentPage], after: visits.after.slice(0, -1) });
    setQuickOpen(false);
    setMessageTarget(null);
    selectTab(destination.tab);
    if (destination.tab === "loom") setVisitedLoom(true);
    if (destination.tab === "chat") {
      setActiveSessionId(destination.sessionId);
    } else if (destination.tab === "space") {
      setVisitedSpace(true);
      if (destination.category !== spaceCategory || destination.space.path !== spaceLocation.path || destination.space.directory !== spaceLocation.directory) {
        if (destination.space.directory) browseDirectory(destination.space.path, destination.category);
        else if (activeProject) {
          pendingSpaceVisit.current = { page: currentPage, history: visits };
          replaySpace.current = destination.space;
          setSpaceCategory(destination.category);
          setSpaceLocation(destination.space);
          setRequestedSpaceFilePath(activeProject.path + "/" + destination.space.path);
        }
      }
    } else if (destination.tab === "loom" && destination.loomId) {
      if (destination.loomId !== activeLoomProfile?.id) void handleSelectLoom(destination.loomId, destination.loomFile, false);
      else if (destination.loomFile !== loomSelectedFile) void openLoomFile(destination.loomId, destination.loomFile, "preview");
    } else if (destination.tab === "schedules") {
      setScheduleView(destination.scheduleView);
      setSelectedScheduleTaskId(destination.taskId);
    } else if (destination.tab === "plugins") {
      setPluginsNavView(destination.pluginView);
      if (marketplace.query !== destination.catalogQuery) {
        setPluginNavigation(version => version + 1);
        void catalog.refresh(false, destination.catalogQuery);
      }
    }
  }

  function projectReference(
    filePath?: string,
    opts?: { nodeIds?: string[]; promptIntent?: "create" | "edit" }
  ): PromptAttachment | undefined {
    if (!activeProject || !filePath) return;
    const prefix = activeProject.path.replace(/\/$/, "") + "/";
    if (!filePath.startsWith(prefix)) return;
    const relativePath = filePath.slice(prefix.length);
    if (!relativePath || relativePath.split("/").includes("..")) return;
    return {
      id: "file:" + filePath,
      kind: "file",
      name: relativePath.split("/").pop()!,
      path: filePath,
      relativePath,
      ...(opts?.nodeIds?.length ? { nodeIds: opts.nodeIds } : {}),
      ...(opts?.promptIntent ? { promptIntent: opts.promptIntent } : {}),
    };
  }

  function addReference(list: PromptAttachment[], reference?: PromptAttachment) {
    if (!reference) return list;
    const existingIdx = list.findIndex((a) => a.kind === reference.kind && a.path === reference.path);
    if (existingIdx === -1) return [...list, reference];
    const next = [...list];
    next[existingIdx] = reference;
    return next;
  }

  function quickPrompt() {
    return [quickInput.trim(), ...quickSources.map(source => source.text)].filter(Boolean).join("\n\n");
  }

  function rememberQuickFocus() {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || quickRootRef.current?.contains(active)) return;
    if (active.closest("main")) {
      quickReturnFocusRef.current = active;
    }
  }

  function collapseQuickChat() {
    setQuickOpen(false);
    setQuickPinned(false);
    const saved = quickReturnFocusRef.current;
    quickReturnFocusRef.current = null;
    window.requestAnimationFrame(() => {
      if (saved && saved.isConnected) saved.focus({ preventScroll: true });
      else quickLauncherRef.current?.focus({ preventScroll: true });
    });
  }

  useEffect(() => {
    if (navTab === "chat") {
      setQuickOpen(false);
      setQuickPinned(false);
    }
  }, [navTab]);

  function askHere(prompt: string, reference?: PromptAttachment, label?: string) {
    if (!activeProject) { flashSessionToast("请先选择一个项目"); return; }
    rememberQuickFocus();
    const sourceLabel = label || reference?.relativePath || "当前页面";
    const matchPath = reference?.path;
    setQuickSources((previous) => [
      ...previous.filter((s) =>
        matchPath ? s.reference?.path !== matchPath : s.label !== sourceLabel
      ),
      { label: sourceLabel, text: prompt, reference },
    ]);
    if (!quickPinned) setQuickShowTranscript(false);
    setQuickOpen(true);
  }

  async function handleRunInlineAiRewrite(inputPayload: {
    filePath: string;
    label: string;
    prompt: string;
  }): Promise<{ requestId: string; sessionId: string } | null> {
    const projectId = activeProjectId;
    if (!projectId || !activeProject) {
      flashSessionToast("请先选择一个项目");
      return null;
    }
    const key = activeSessionId ?? `new:${projectId}`;
    if (isStreaming || sending.current.has(key)) {
      flashSessionToast("当前对话正在运行中，请稍候再发起改写");
      return null;
    }

    const requestId = `rewrite-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    sending.current.add(key);
    setSendingKey(key);
    let sessionId = activeSessionId;
    const ref = projectReference(inputPayload.filePath);
    const sentAttachments = ref ? [ref] : [];
    try {
      if (!sessionId) {
        const created = await window.veloom.sessions.create(projectId, draftProviderId);
        let finalSession = created;
        if (draftModelId || draftThoughtLevel || draftLoomRef) {
          const res = await window.veloom.sessions.updateConfig(created.id, {
            modelId: draftModelId,
            thoughtLevel: draftThoughtLevel,
            loomReferenceEnabled: draftLoomRef,
          });
          finalSession = res.session;
        }
        if (displayedProjectId.current !== projectId || activeSessionRef.current !== null) return null;
        setSessions((prev) => [finalSession, ...prev]);
        setActiveSessionId(finalSession.id);
        activeSessionRef.current = finalSession.id;
        sessionId = finalSession.id;
        sending.current.add(sessionId);
        setSendingKey(sessionId);
      }

      const optimisticUser: MessageRecord = {
        id: `local-${Date.now()}`,
        sessionId,
        role: "user",
        content: inputPayload.prompt,
        thought: "",
        toolCalls: [],
        attachments: sentAttachments.length > 0 ? sentAttachments : undefined,
        providerId: currentProviderId,
        createdAt: new Date().toISOString(),
      };
      if (activeSessionRef.current === sessionId) {
        setMessages((prev) => [...prev, optimisticUser]);
      }

      setInlineAiTasksByFile((prev) => ({
        ...prev,
        [inputPayload.filePath]: {
          requestId,
          filePath: inputPayload.filePath,
          sessionId: sessionId!,
          label: inputPayload.label,
          phase: "running",
          dismissed: false,
        },
      }));

      const result = await window.veloom.chat.send(
        sessionId,
        inputPayload.prompt,
        sentAttachments.length ? sentAttachments : undefined
      );
      if (!result.ok) {
        setInlineAiTasksByFile((prev) => {
          const cur = prev[inputPayload.filePath];
          if (!cur || cur.requestId !== requestId) return prev;
          const next = { ...prev };
          delete next[inputPayload.filePath];
          return next;
        });
        throw new Error(result.error || "发送改写指令失败");
      }
      return { requestId, sessionId };
    } catch (error) {
      flashSessionToast(error instanceof Error ? error.message : String(error));
      return null;
    } finally {
      sending.current.delete(key);
      if (sessionId) sending.current.delete(sessionId);
      setSendingKey((previous) => (previous === key || previous === sessionId ? null : previous));
    }
  }

  function handleOpenInlineAiReply(filePath: string) {
    const task = inlineAiTasksByFile[filePath];
    if (task?.sessionId) {
      activeSessionRef.current = task.sessionId;
      setActiveSessionId(task.sessionId);
      if (task.phase === "reply") {
        setInlineAiTasksByFile((prev) => {
          const cur = prev[filePath];
          if (!cur) return prev;
          return { ...prev, [filePath]: { ...cur, dismissed: true } };
        });
      }
    }
    if (navTab !== "chat") {
      setQuickOpen(true);
      setQuickShowTranscript(true);
    }
  }

  function handleOpenArtifactInSpace(relOrAbsPath: string) {
    if (!activeProject || !relOrAbsPath.trim()) return;
    const trimmed = relOrAbsPath.trim();
    const absPath = trimmed.startsWith("/")
      ? trimmed
      : `${activeProject.path.replace(/\/$/, "")}/${trimmed.replace(/^\/+/, "")}`;
    openSpaceFile(absPath);
  }

  function handleOpenPlanQuickPanel(sessionId: string, pinned = false) {
    if (!activeProject) return;
    if (!sessions.some((s) => s.id === sessionId)) {
      void refreshSessions();
    }
    activeSessionRef.current = sessionId;
    setActiveSessionId(sessionId);
    setQuickOpen(true);
    setQuickShowTranscript(true);
    if (pinned) setQuickPinned(true);
  }

  async function handleApproveAndRunPlan(actionId: string, providerId?: ProviderId) {
    if (!activeProjectId) throw new Error("请先打开一个项目空间");
    const res = await window.veloom.loom2.approveAndStartPlan(activeProjectId, {
      actionId,
      providerId,
    });
    setSessions((prev) => [res.session, ...prev.filter((s) => s.id !== res.session.id)]);
    activeSessionRef.current = res.session.id;
    setActiveSessionId(res.session.id);
    setQuickOpen(true);
    setQuickShowTranscript(true);
    void refreshLoom2State(activeProjectId);
    setLoom2RefreshSignal((n) => n + 1);

    // Fire the background turn inside the bound quick-panel session without jumping away from Todo
    void window.veloom.chat.send(res.session.id, res.promptText).then((sendRes) => {
      if (!sendRes.ok && sendRes.error) {
        setErrorText(sendRes.error);
        setLoom2Feedback({ tone: "error", text: `方案后台执行中断：${sendRes.error}` });
      }
      void refreshLoom2State(activeProjectId);
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorText(msg);
      setLoom2Feedback({ tone: "error", text: `方案后台执行出错：${msg}` });
      void refreshLoom2State(activeProjectId);
    });
  }

  async function handleStageDraftToRevision(actionId: string) {
    if (!activeProjectId) throw new Error("请先打开一个项目空间");
    const res = await window.veloom.loom2.stageDraftToWorkspaceRevision(activeProjectId, actionId);
    if (!res.ok || !res.filePath) {
      throw new Error(res.error || "无法将草稿推送至空间修订视图");
    }
    await refreshDrafts();
    openSpaceFile(res.filePath);
  }

  function moveToChat(prompt: string, filePath?: string) {
    setInput(previous => [previous.trimEnd(), prompt].filter(Boolean).join("\n\n"));
    setAttachments(previous => addReference(previous, projectReference(filePath)));
    setNavTab("chat");
    if (filePath) {
      setShowRightPane(true);
      setRequestedFilePath(filePath);
    }
  }

  function expandQuickChat() {
    moveToChat(quickPrompt());
    setAttachments(previous => quickSources.reduce((list, source) => addReference(list, source.reference), quickAttachments.reduce(addReference, previous)));
    setQuickInput("");
    setQuickAttachments([]);
    setQuickSources([]);
  }

  const saveRightTabs = useCallback((state: WorkbenchTabs) => {
    if (activeProjectId) rightTabsByProject.current.set(activeProjectId, state);
  }, [activeProjectId]);
  const thisProjectDrafts = useMemo(() => drafts.filter(draft => draft.status === "pending" && activeProjectPath &&
    (draft.projectRoot ? draft.projectRoot === activeProjectPath : draft.filePath?.startsWith(activeProjectPath.replace(/\/$/, "") + "/"))), [drafts, activeProjectPath]);

  const inlineAiStatusByFile = useMemo<Record<string, DocumentAiStatus>>(() => {
    const out: Record<string, DocumentAiStatus> = {};
    const draftCounts = new Map<string, number>();
    for (const d of thisProjectDrafts) {
      if (!d.filePath) continue;
      draftCounts.set(d.filePath, (draftCounts.get(d.filePath) ?? 0) + 1);
    }
    const allPaths = new Set<string>([
      ...draftCounts.keys(),
      ...Object.keys(inlineAiTasksByFile),
    ]);
    for (const fp of allPaths) {
      const count = draftCounts.get(fp) ?? 0;
      const task = inlineAiTasksByFile[fp];
      if (count > 0) {
        out[fp] = {
          phase: "ready",
          count,
          sessionId: task?.sessionId,
          label: task?.label,
          requestId: task?.requestId,
        };
      } else if (task && !task.dismissed) {
        const running = task.phase === "running" || Boolean(liveTurns[task.sessionId]);
        out[fp] = {
          phase: running ? "running" : "reply",
          count: 0,
          sessionId: task.sessionId,
          label: task.label,
          requestId: task.requestId,
        };
      }
    }
    return out;
  }, [thisProjectDrafts, inlineAiTasksByFile, liveTurns]);

  const projectReady = displayedProjectId.current === activeProjectId;
  useEffect(() => {
    if (navTab === "plugins") {
      void catalog.ensureLoaded();
      void reloadExtensions().catch(() => {});
    }
  }, [navTab, catalog, reloadExtensions]);

  const installedPluginEntries = useMemo(
    () =>
      buildInstalledPluginEntries({
        plugins,
        mcpServers,
        catalog: marketplace.installedCatalog,
        authProbes: pluginAuthProbes,
      }),
    [plugins, mcpServers, marketplace.installedCatalog, pluginAuthProbes]
  );

  const activeEngineLabel = useMemo(() => {
    const matched = providers.find((p) => p.id === currentProviderId);
    return matched?.label ?? FALLBACK_PROVIDER_LABELS[currentProviderId] ?? currentProviderId;
  }, [providers, currentProviderId]);

  const rightbarVisible = navTab === "chat" && showRightPane;
  const quickAvailable = navTab !== "chat" && Boolean(activeProject);
  const quickVisible = quickAvailable && quickOpen;
  const quickTranscriptActive = quickVisible && (quickShowTranscript || quickPinned);
  const columns = workspaceColumns(
    viewport,
    sidebarCollapsed,
    sidebarWidth,
    rightPreference,
    rightbarVisible || (quickTranscriptActive && quickPinned)
  );
  const rightbarFullscreen = rightbarVisible && (rightFullscreen || !columns.canDock);
  const rightbarDocked = rightbarVisible && !rightbarFullscreen;
  const quickDocked = quickTranscriptActive && quickPinned && columns.canDock;
  const hasAnyInlineAiRunning = useMemo(
    () => Object.values(inlineAiStatusByFile).some((s) => s.phase === "running"),
    [inlineAiStatusByFile]
  );

  const shellStyle = {
    "--vl-sidebar-width": `${columns.left}px`,
    "--vl-right-width": rightbarDocked || quickDocked ? `${columns.right}px` : "0px",
  } as React.CSSProperties;

  function renderQuickSources(compactBar = false) {
    if (!quickSources.length) return null;
    return (
      <div className={`vl-quick-sources${compactBar ? " is-bar" : ""}`} aria-label="本次询问的来源">
        {quickSources.map((source) => {
          const isCreate = source.reference?.promptIntent === "create" && !source.text;
          return (
            <div
              className={`vl-quick-source${isCreate ? " is-create" : ""}`}
              key={source.reference?.path || source.label}
            >
              {isCreate ? (
                <div className="vl-quick-create-body">
                  <div className="vl-quick-create-head" title={source.label}>
                    <Wand2 size={13} />
                    <span className="vl-quick-create-title">{source.label}</span>
                    <span className="vl-quick-create-tag">创作素材</span>
                  </div>
                  <div className="vl-quick-create-hint">
                    自动编译正文、文内图片与挂载附件；直接输入想生成的目标产物即可
                  </div>
                </div>
              ) : (
                <details>
                  <summary title={source.label}>
                    <FileText size={13} />
                    <span>{source.label}</span>
                  </summary>
                  <p>{source.text}</p>
                </details>
              )}
              <button
                type="button"
                className="vl-quick-source-remove"
                title={"移除引用 " + source.label}
                aria-label={"移除引用 " + source.label}
                onClick={() => setQuickSources((previous) => previous.filter((s) => s !== source))}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
      </div>
    );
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
        autoFocus={quickMode === "bar"}
        placeholder={
          quickMode === "bar"
            ? quickSources.some((s) => s.reference?.promptIntent === "create")
              ? "告诉 AI 想基于此素材生成什么，例如：生成 8 页汇报 PPT…"
              : "继续提问，或描述你想完成的任务…"
            : undefined
        }
        showContextBar={!inline}
        acceptDocumentDrop={inline ? quickVisible && !settingsOpen : navTab === "chat" && !settingsOpen}
        value={inline ? quickInput : input}
        onChange={inline ? setQuickInput : setInput}
        attachments={inline ? quickAttachments : attachments}
        onChangeAttachments={inline ? setQuickAttachments : setAttachments}
        projectRoot={activeProject?.path ?? null}
        projectName={activeProject?.name ?? null}
        onPickProject={() => void handlePickProject()}
        loomEnabled={loomEnabled}
        loomOverview={loomOverview}
        loomSpaceDir={loom2Snapshot?.spaceDir ?? null}
        loomDocs={loom2Snapshot?.docs ?? []}
        loomReferenceEnabled={activeSession ? Boolean(activeSession.loomReferenceEnabled) : draftLoomRef}
        onToggleLoomReference={() => void handleToggleLoomReference()}
        availableCommands={activeSessionId ? commandsBySession[activeSessionId] ?? [] : []}
        skills={skills}
        providers={providers}
        providerId={currentProviderId}
        config={currentProviderConfig}
        selectedModelId={currentModelId}
        selectedThoughtLevel={currentThoughtLevel}
        loadingConfig={loadingConfig}
        isStreaming={isStreaming}
        hasContext={inline && quickSources.length > 0}
        sending={sendingKey === (activeSessionId ?? "new:" + activeProjectId)}
        enterKeyMode={preferences.enterKeyMode}
        onSelectProvider={(id) => void handleSelectProvider(id)}
        onSelectModel={(modelId) => void handleSelectModel(modelId)}
        onSelectThoughtLevel={(level) => void handleSelectThoughtLevel(level)}
        onSend={() => void handleSend(inline)}
        onCancel={() => activeSessionId && void window.veloom.chat.cancel(activeSessionId)}
      />
    );
  }

  const turnRailItems = useMemo<ChatTurnRailItem[]>(() => {
    const cleanPreview = (raw: string, maxLen: number): string =>
      raw
        .replace(/```[\s\S]*?```/g, " [代码] ")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[`*_#>~|]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLen);

    const turns: ChatTurnRailItem[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i];
      if (m.role !== "user") continue;
      const promptText =
        cleanPreview(m.content || "", 120) ||
        (m.attachments && m.attachments.length > 0
          ? `[附件] ${m.attachments.map((a) => a.name).join("、")}`.slice(0, 120)
          : "");
      const responseParts: string[] = [];
      let j = i + 1;
      while (j < messages.length && messages[j].role !== "user") {
        if (messages[j].role === "assistant" && messages[j].content) {
          responseParts.push(messages[j].content);
        }
        j += 1;
      }
      const isTrailingTurn = j >= messages.length;
      if (isTrailingTurn && activeLiveTurn) {
        const liveText = activeLiveTurn.blocks
          .filter((b): b is Extract<TimelineBlock, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join(" ");
        if (liveText) responseParts.push(liveText);
      }
      turns.push({
        turn: turns.length + 1,
        messageId: m.id,
        prompt: promptText,
        response: cleanPreview(responseParts.join(" "), 200),
        streaming: Boolean(isTrailingTurn && activeLiveTurn),
      });
    }
    return turns;
  }, [messages, activeLiveTurn]);

  const handleJumpToTurn = useCallback((item: ChatTurnRailItem) => {
    stickToBottomRef.current = false;
    setFlashedTurnMsgId(item.messageId);
    if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => {
      setFlashedTurnMsgId((cur) => (cur === item.messageId ? null : cur));
    }, 900);
  }, []);

  function renderTimeline(inline = false) {
    let lastUserIdx = -1;
    let lastAssistantIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (lastUserIdx < 0 && messages[i].role === "user") lastUserIdx = i;
      if (lastAssistantIdx < 0 && messages[i].role !== "user") lastAssistantIdx = i;
      if (lastUserIdx >= 0 && lastAssistantIdx >= 0) break;
    }

    return (
      <div className="chat-transcript-frame">
        <div className="chat-scroll" ref={chatScrollRef} onScroll={handleChatScroll}>
          <div className="chat-container">
            {inline && messages.length === 0 && !activeLiveTurn && (
              <div className="vl-quick-empty">
                <VeloomBrandMark size={22} className="vl-quick-empty-mark" />
                <div className="vl-quick-empty-title">随时发起快捷对话</div>
                <div className="vl-quick-empty-sub">支持当前页面上下文、@ 引用空间文件或 / 调用技能</div>
              </div>
            )}
            {messages.map((m, idx) =>
              m.role === "user" ? (
                  <div
                    className="msg-row user"
                    key={m.id}
                    data-message-id={m.id}
                    data-turn-anchor={m.id}
                    data-turn-flash={flashedTurnMsgId === m.id ? "true" : undefined}
                    data-actions-reveal={idx === lastUserIdx ? "always" : "hover"}
                    data-search-target={messageTarget?.id === m.id || undefined}
                    tabIndex={0}
                  >
                    {editingUserMsgId === m.id ? (
                      <div className="msg-user-edit-box">
                        <textarea
                          className="msg-user-edit-textarea"
                          value={editingUserMsgText}
                          onChange={(e) => setEditingUserMsgText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === "Enter" && !e.shiftKey) {
                              e.preventDefault();
                              void handleEditResend(m.id);
                            } else if (e.key === "Escape") {
                              setEditingUserMsgId(null);
                            }
                          }}
                          autoFocus
                        />
                        <div className="msg-user-edit-actions">
                          <button
                            type="button"
                            className="btn-ghost mm-tool-btn"
                            onClick={() => setEditingUserMsgId(null)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="btn-primary mm-tool-btn"
                            disabled={!editingUserMsgText.trim() || isStreaming}
                            onClick={() => void handleEditResend(m.id)}
                          >
                            保存并重发
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        {m.attachments && m.attachments.length > 0 && (
                          <div className="msg-user-attachments">
                            {m.attachments.map((att) => {
                              if (att.kind === "image" && att.dataBase64) {
                                const src = `data:${att.mimeType || "image/png"};base64,${att.dataBase64}`;
                                return (
                                  <button
                                    type="button"
                                    className="msg-user-att-thumb"
                                    key={att.id}
                                    title={`${att.name} · 点击查看原图`}
                                    aria-label={`${att.name}，点击查看原图`}
                                    onClick={() => setPreviewMessageImage({ src, alt: att.name })}
                                  >
                                    <img src={src} alt={att.name} />
                                  </button>
                                );
                              }
                              const cat = attachmentCategory(att);
                              const displayTitle = att.isDirectory ? `${att.name}/` : att.name;
                              const meta = attachmentMetaText(att);
                              const canOpen = Boolean(att.path && activeProject);
                              const handleOpenAtt = () => {
                                if (!att.path || !activeProject) return;
                                if (att.isExternal || att.isDirectory) {
                                  void window.veloom.files.revealInFinder(att.path, activeProject.path).catch(() => {});
                                } else {
                                  handleOpenLocalFile(att.path);
                                }
                              };
                              return canOpen ? (
                                <button
                                  type="button"
                                  className="msg-user-att-card is-clickable"
                                  key={att.id}
                                  title={att.path || att.relativePath || att.name}
                                  onClick={handleOpenAtt}
                                >
                                  <span className={`vl-att-file-icon is-${cat}`} aria-hidden="true">
                                    <AttachmentTypeGlyph attachment={att} size={15} />
                                  </span>
                                  <span className="msg-user-att-body">
                                    <span className="msg-user-att-name">{displayTitle}</span>
                                    <span className="msg-user-att-meta">{meta}</span>
                                  </span>
                                </button>
                              ) : (
                                <div
                                  className="msg-user-att-card"
                                  key={att.id}
                                  title={att.path || att.relativePath || att.name}
                                >
                                  <span className={`vl-att-file-icon is-${cat}`} aria-hidden="true">
                                    <AttachmentTypeGlyph attachment={att} size={15} />
                                  </span>
                                  <span className="msg-user-att-body">
                                    <span className="msg-user-att-name">{displayTitle}</span>
                                    <span className="msg-user-att-meta">{meta}</span>
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                        {m.content && <div className="msg-bubble-user">{m.content}</div>}
                        <div className="msg-actions-bar user-side">
                          {m.content && (
                            <button
                              type="button"
                              className="msg-icon-action"
                              title={copiedUserMsgId === m.id ? "已复制" : "复制"}
                              aria-label={copiedUserMsgId === m.id ? "已复制" : "复制"}
                              onClick={() => {
                                void navigator.clipboard?.writeText(m.content).then(() => {
                                  setCopiedUserMsgId(m.id);
                                  setTimeout(() => setCopiedUserMsgId(null), 1400);
                                });
                              }}
                            >
                              {copiedUserMsgId === m.id ? <Check size={14} /> : <Copy size={14} />}
                            </button>
                          )}
                          {!isStreaming && (
                            <button
                              type="button"
                              className="msg-icon-action"
                              title="编辑并重发"
                              aria-label="编辑重发"
                              onClick={() => {
                                setEditingUserMsgId(m.id);
                                setEditingUserMsgText(m.content);
                              }}
                            >
                              <Pencil size={14} />
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="msg-row" key={m.id} data-message-id={m.id} data-search-target={messageTarget?.id === m.id || undefined} tabIndex={0}>
                    <MessageTimeline
                      blocks={getRenderableBlocks(m)}
                      providerLabel={m.role === "system" ? "上下文摘要" : getProviderLabel(m.providerId)}
                      isLatest={idx === lastAssistantIdx && !activeLiveTurn}
                      projectRoot={activeProject?.path ?? null}
                      onOpenLocalFile={handleOpenLocalFile}
                      onOpenWebUrl={handleOpenWebUrl}
                      onOpenInSpace={openSpaceFile}
                      onPreviewArtifact={handlePreviewArtifact}
                      onRegenerate={
                        !isStreaming && m.role === "assistant" ? () => void handleRegenerate(m.id) : undefined
                      }
                      onExportToSpace={
                        !isStreaming && m.role === "assistant"
                          ? () => void handleExportConversation(m.id)
                          : undefined
                      }
                      onDistillToLoom={
                        loomEnabled && !isStreaming && m.role === "assistant"
                          ? () => handleDistillContentToLoom(m.content, activeSession?.title || "对话回复")
                          : undefined
                      }
                    />
                  </div>
                )
              )}

            {activeLiveTurn && (
              <div className="msg-row">
                <MessageTimeline
                  blocks={activeLiveTurn.blocks}
                  providerLabel={getProviderLabel(activeLiveTurn.providerId)}
                  isStreaming
                  isLatest
                  stage={activeLiveTurn.stage}
                  stageLabel={activeLiveTurn.stageLabel}
                  startedAt={activeLiveTurn.startedAt}
                  usage={activeUsage}
                  projectRoot={activeProject?.path ?? null}
                  onOpenLocalFile={handleOpenLocalFile}
                  onOpenWebUrl={handleOpenWebUrl}
                  onPreviewArtifact={handlePreviewArtifact}
                />
              </div>
            )}

            {pendingPermission && (
              <div className="perm-card">
                <div className="perm-title">
                  <ShieldAlert size={16} />
                  <span>需要你的确认：{pendingPermission.title}</span>
                </div>
                <div className="perm-summary">{pendingPermission.summary}</div>
                <div className="perm-actions">
                  {pendingPermission.options.map((opt) => (
                    <button
                      key={opt.optionId}
                      className={opt.kind.startsWith("allow") ? "btn-primary" : "btn-ghost"}
                      onClick={() => void handlePermissionDecision(opt.optionId)}
                    >
                      {opt.name}
                    </button>
                  ))}
                  <button className="btn-ghost" onClick={() => void handlePermissionDecision(null)}>
                    取消本次
                  </button>
                </div>
              </div>
            )}

            {sessionToast && <div className="draft-feedback">{sessionToast}</div>}
            {errorText && <div className="error-banner">{errorText}</div>}
            <div ref={chatEndRef} />
          </div>
        </div>

        {!inline && (
          <ChatTurnNavigator
            items={turnRailItems}
            scrollContainerRef={chatScrollRef}
            onJumpToTurn={handleJumpToTurn}
          />
        )}

        {showJumpBottom && (
          <div className="jump-bottom-wrap">
            <button
              type="button"
              className={`jump-bottom-btn${isStreaming ? " is-streaming-pill" : ""}`}
              title="回到底部"
              aria-label="回到底部"
              onClick={scrollToBottomNow}
            >
              <ArrowDown size={15} />
              {isStreaming && <span>回到底部</span>}
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={`vl-shell ${draggingSide ? "vl-resizing" : ""}`}
      data-sidebar-collapsed={sidebarCollapsed ? "true" : undefined}
      data-rightbar-docked={rightbarDocked ? "true" : undefined}
      data-rightbar-fullscreen={rightbarFullscreen ? "true" : undefined}
      style={shellStyle}
    >
      {/* Unified 48px Frameless Titlebar */}
      <header className="vl-window-chrome">
        <div className="vl-window-leading">
          <button
            type="button"
            className="vl-icon-button"
            title={sidebarCollapsed ? "展开左侧栏" : "收起左侧栏"}
            aria-label={sidebarCollapsed ? "展开左侧栏" : "收起左侧栏"}
            aria-expanded={!sidebarCollapsed}
            onClick={() => setSidebarCollapsed((v) => !v)}
          >
            <PanelLeft size={16} />
          </button>
          {sidebarCollapsed && !rightbarFullscreen && navTab === "chat" && activeProject && (
            <button
              type="button"
              className="vl-icon-button"
              title="新建对话"
              aria-label="新建对话"
              onClick={() => void handleNewSession()}
            >
              <SquarePen size={16} />
            </button>
          )}
          <button type="button" className="vl-icon-button" title="返回上一页" disabled={!visits.before.length} onClick={() => travel(true)}><ChevronLeft size={16} /></button>
          <button type="button" className="vl-icon-button" title="前进一页" disabled={!visits.after.length} onClick={() => travel(false)}><ChevronRight size={16} /></button>
        </div>

        <div className="vl-window-location">
          {navTab === "chat" ? (
            <span className="vl-window-title">
              {activeSession?.title || "新对话"}
            </span>
          ) : navTab === "space" ? (
            <nav className="vl-window-breadcrumbs" aria-label="文件位置">
              <ol>
                <li><button title={activeProject?.path} onClick={() => { recordVisit(); browseDirectory(""); }}>{activeProject?.name ?? "项目空间"}</button></li>
                <li><ChevronRight size={13} /><button onClick={() => { recordVisit(); browseDirectory("", spaceCategory); }}>{SPACE_LABEL[spaceCategory]}</button></li>
                {spaceLocation.path.split("/").filter(Boolean).map((part, index, parts) => (
                  <li key={index}><ChevronRight size={13} />{index === parts.length - 1
                    ? <span className="vl-bc-current" title={spaceLocation.path}>{part}</span>
                    : <button onClick={() => { recordVisit(); browseDirectory(parts.slice(0, index + 1).join("/")); }}>{part}</button>}
                  </li>
                ))}
              </ol>
            </nav>
          ) : (
            <nav className="vl-window-breadcrumbs" aria-label="当前位置">
              <ol>
                <li>
                  {navTab === "plugins" && (pluginsNavView.kind !== "marketplace" || pluginsNavView.category) ? (
                    <button type="button" onClick={openPluginHome}>插件</button>
                  ) : <span>{NAV_LABEL[navTab]}</span>}
                </li>
                <li>
                  <ChevronRight size={13} className="vl-bc-sep" />
                  <span className="vl-bc-current">
                    {navTab === "schedules"
                      ? scheduleView === "history"
                        ? "运行记录"
                        : activeProject?.name ?? "全部任务"
                      : navTab === "todo"
                        ? activeProject?.name ?? "决策与执行待办"
                      : navTab === "plugins"
                        ? pluginsNavView.kind === "skills"
                          ? "技能"
                          : pluginsNavView.kind === "detail"
                            ? installedPluginEntries.find((e) => e.key === pluginsNavView.itemKey)?.displayName ??
                              marketplace.catalog?.items.find((i) => i.id === pluginsNavView.itemKey)?.displayName ??
                              "插件详情"
                            : pluginsNavView.category || "插件市场"
                        : `${activeProject?.name ?? "当前空间"} · ${
                            loomSubView === "graph"
                              ? "脉络星图"
                              : loomSubView === "situation"
                                ? "规则与来源"
                                : loom2Snapshot?.docs.find((d) => d.docId === loomSelectedDocId)?.title ?? "文档"
                          }`}
                  </span>
                </li>
              </ol>
            </nav>
          )}
        </div>

        <div className="vl-window-actions">
          {navTab === "chat" && activeSessionId && messages.length > 0 && (
            <div className="vl-chat-ctx-group">
              <span
                className="vl-ctx-token-pill"
                title={
                  activeUsage?.size
                    ? `上下文用量：${estimatedContextTokens.toLocaleString()} / ${activeUsage.size.toLocaleString()} tokens`
                    : `当前会话估算上下文：约 ${estimatedContextTokens.toLocaleString()} tokens`
                }
              >
                {estimatedContextTokens >= 1000
                  ? `~${(estimatedContextTokens / 1000).toFixed(1)}k`
                  : `~${estimatedContextTokens}`}
                {" tok"}
              </span>
              {messages.length >= 5 && (
                <button
                  type="button"
                  className="vl-icon-button"
                  disabled={isStreaming || compactingSession}
                  title="压缩较早历史消息为精简摘要，释放上下文窗口"
                  onClick={() => void handleCompactSession()}
                >
                  {compactingSession ? <Loader2 size={15} className="spin" /> : <Minimize2 size={15} />}
                </button>
              )}
              <button
                type="button"
                className="vl-icon-button"
                title={activeProject ? "将当前对话导出归档到空间 Markdown" : "导出当前对话为 Markdown"}
                onClick={() => void handleExportConversation()}
              >
                <FileDown size={15} />
              </button>
            </div>
          )}
          <button
            type="button"
            className="vl-icon-button"
            title="全局搜索与命令面板 (⌘K)"
            aria-label="全局搜索与命令面板"
            onClick={() => setPaletteOpen(true)}
          >
            <Search size={16} />
          </button>
          <button
            type="button"
            className="vl-icon-button"
            title={theme === "light" ? "切换深色主题" : "切换浅色主题"}
            onClick={() => handleChangeThemePreference(theme === "light" ? "dark" : "light")}
          >
            {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
          </button>
          <button
            type="button"
            className="vl-icon-button"
            title={
              navTab === "chat"
                ? showRightPane
                  ? "收起右侧栏"
                  : "展开右侧栏"
                : "返回对话后使用右侧栏"
            }
            aria-label={showRightPane ? "收起右侧栏" : "展开右侧栏"}
            aria-expanded={navTab === "chat" && showRightPane}
            disabled={navTab !== "chat"}
            onClick={() => {
              setRightFullscreen(false);
              setShowRightPane((v) => !v);
            }}
          >
            <PanelRight size={16} />
          </button>
        </div>
      </header>

      {/* Far-left 52px Icon Rail — Permanent Entries */}
      <nav className="vl-rail" aria-label="主导航">
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "chat" ? "page" : undefined}
          title="主页与对话"
          onClick={() => setNavTab("chat")}
        >
          <MessageSquare size={18} />
        </button>
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "todo" ? "page" : undefined}
          title="待办（决策拍板 · 预制草稿授权 · 人工待办）"
          onClick={() => setNavTab("todo")}
        >
          <CheckSquare size={18} />
          {pendingTodoCount > 0 && (
            <span className="vl-rail-badge" aria-label={`${pendingTodoCount} 条待处理待办`}>
              {pendingTodoCount > 99 ? "99+" : pendingTodoCount}
            </span>
          )}
        </button>
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "space" ? "page" : undefined}
          title="空间（Markdown · 思维导图 · 文件管理）"
          onClick={() => setNavTab("space")}
        >
          <FolderKanban size={18} />
        </button>
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "loom" ? "page" : undefined}
          title="脉络（脉络星图 · 规则与文档）"
          onClick={() => setNavTab("loom")}
        >
          <Layers size={18} />
        </button>
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "schedules" ? "page" : undefined}
          title="定时任务"
          onClick={() => setNavTab("schedules")}
        >
          <Clock size={18} />
        </button>
        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "plugins" ? "page" : undefined}
          title="插件与技能市场（开放 MCP · 官方引擎 · 本地 CLI）"
          onClick={() => setNavTab("plugins")}
        >
          <Blocks size={18} />
        </button>

        <div className="vl-rail-spacer" />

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
      <div className="vl-context-track" aria-hidden={sidebarCollapsed}>
        {navTab === "todo" ? (
          <TodoSidebar
            project={activeProject}
            actions={loom2Actions}
            selectedActionId={selectedTodoActionId}
            filter={todoFilter}
            loading={loom2Loading}
            runningCycle={loom2RunningCycle}
            onFilterChange={setTodoFilter}
            onSelectAction={setSelectedTodoActionId}
            onRefresh={() => void refreshLoom2State(activeProjectId)}
            onRunFastCycle={() => void handleRunLoom2FastCycle()}
          />
        ) : navTab === "space" ? (
          <SpaceSidebar
            projects={projects}
            activeProject={activeProject}
            category={spaceCategory}
            counts={spaceCategoryCounts}
            onSelectProject={(id) => {
              setActiveProjectId(id);
              setSearchQuery("");
            }}
            onPickProject={() => void handlePickProject()}
            onSelectCategory={category => {
              if (category !== spaceCategory || spaceLocation.path) recordVisit();
              browseDirectory("", category);
            }}
          />
        ) : navTab === "loom" ? (
          <LoomSidebarV2
            project={activeProject}
            snapshot={loom2Snapshot}
            subView={loomSubView}
            selectedDocId={loomSelectedDocId}
            loading={loom2Loading}
            onSelectDoc={(docId) => {
              setLoomSelectedDocId(docId);
              setLoomHighlightedAnchorId(null);
              setLoomSubView("docs");
            }}
            onRefresh={() => {
              void refreshLoom2State(activeProjectId);
              setLoom2RefreshSignal((n) => n + 1);
            }}
          />
        ) : navTab === "schedules" ? (
          <SchedulesSidebar
            project={activeProject}
            tasks={scheduleTasks}
            activeView={scheduleView}
            selectedTaskId={selectedScheduleTaskId}
            onSelectView={(view) => {
              if (view !== scheduleView || selectedScheduleTaskId) recordVisit();
              setScheduleView(view);
              setSelectedScheduleTaskId(null);
            }}
            onSelectTask={(taskId) => {
              if (taskId !== selectedScheduleTaskId || scheduleView === "history") recordVisit();
              if (scheduleView === "history") setScheduleView("all");
              setSelectedScheduleTaskId(taskId);
            }}
            onNewTask={() => {
              setScheduleView("all");
              setSelectedScheduleTaskId(null);
              setScheduleCreateSignal((n) => n + 1);
            }}
          />
        ) : navTab === "plugins" ? (
          <PluginsSidebar
            activeView={pluginsNavView}
            onSelectView={view => view.kind === "marketplace" && !view.category ? openPluginHome() : openPluginView(view)}
            installedEntries={installedPluginEntries}
            skillsCount={skills.length}
            activeProviderId={currentProviderId}
            activeEngineLabel={activeEngineLabel}
            engineFilterOnlyCurrent={engineFilterOnlyCurrent}
            onToggleEngineFilter={setEngineFilterOnlyCurrent}
          />
        ) : (
          <ConversationSidebar
            projects={projects}
            activeProject={activeProject}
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
            onPickProject={() => void handlePickProject()}
            onRemoveProject={(id) => void handleRemoveProject(id)}
            onNewSession={() => void handleNewSession()}
            onSelectSession={(id) => {
              if (id !== activeSessionId && navTab === "chat") recordVisit();
              setMessageTarget(null);
              setActiveSessionId(id);
              setNavTab("chat");
            }}
            onRenameSession={async (id, title) => {
              const updated = await window.veloom.sessions.rename(id, title);
              setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
            }}
            onTogglePin={async (id, pinned) => {
              const updated = await window.veloom.sessions.setPinned(id, pinned);
              setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
            }}
            onToggleArchive={async (id, archived) => {
              const updated = await window.veloom.sessions.setArchived(id, archived);
              setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
            }}
            onMoveToGroup={async (id, groupId) => {
              const updated = await window.veloom.sessions.moveToGroup(id, groupId);
              setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
            }}
            onDeleteSession={async (id) => {
              await window.veloom.sessions.delete(id);
              const next = sessions.filter((s) => s.id !== id);
              setSessions(next);
              if (activeSessionId === id) setActiveSessionId(next[0]?.id ?? null);
            }}
            onReorderSession={async (sourceId, targetId) => {
              if (!activeProjectId) return;
              const list = await window.veloom.sessions.reorder(activeProjectId, sourceId, targetId);
              setSessions(list);
            }}
            onUpdateOrganization={async (patch) => {
              if (!activeProjectId) return;
              const next = await window.veloom.sessions.updateOrganization(activeProjectId, patch);
              setOrganization(next);
            }}
            onCreateGroup={async (name) => {
              if (!activeProjectId) return;
              const next = await window.veloom.sessions.createGroup(activeProjectId, name);
              setOrganization(next);
            }}
            onRenameGroup={async (groupId, name) => {
              if (!activeProjectId) return;
              const next = await window.veloom.sessions.renameGroup(activeProjectId, groupId, name);
              setOrganization(next);
            }}
            onRemoveGroup={async (groupId) => {
              if (!activeProjectId) return;
              const next = await window.veloom.sessions.removeGroup(activeProjectId, groupId);
              setOrganization(next);
              await refreshSessions();
            }}
          />
        )}
      </div>

      {/* Left Sidebar Resize Handle */}
      {!sidebarCollapsed && (
        <div
          className="vl-sidebar-divider"
          data-side="left"
          data-dragging={draggingSide === "left" ? "true" : undefined}
          onMouseDown={(e) => startResize("left", e.clientX)}
        />
      )}

      {/* Rounded White Workbench Card (1:1 evercalc-next style) */}
      <section className="vl-workbench">
        <main className="vl-main">
          {visitedSpace && projectReady && (
            <div className="vl-preserved-page" hidden={navTab !== "space"}>
            <SpaceView
              key={activeProjectId}
              active={navTab === "space"}
              onLocationChange={handleSpaceLocation}
              onNavigationCancelled={cancelSpaceNavigation}
              directoryRequest={directoryRequest}
              project={activeProject}
              category={spaceCategory}
              requestedFilePath={requestedSpaceFilePath}
              onConsumeRequestedFile={() => setRequestedSpaceFilePath(null)}
              fileChangedSignal={fileChangedSignal}
              drafts={drafts}
              onRefreshDrafts={refreshDrafts}
              loomEnabled={Boolean(activeProject)}
              onDistillFileToLoom={handleDistillFileToLoom}
              onAttachEntryToChat={(entry) => void handleAttachMediaAssetToChat(entry)}
              onCategoryCountsChange={setSpaceCategoryCounts}
              onPickProject={() => void handlePickProject()}
              onAskAiInChat={(prompt, filePath, opts) =>
                askHere(prompt, projectReference(filePath, opts), opts?.sourceLabel)
              }
              inlineAiStatusByFile={inlineAiStatusByFile}
              onInlineAiRewrite={handleRunInlineAiRewrite}
              onOpenInlineAiReply={handleOpenInlineAiReply}
              onOpenFullChat={moveToChat}
            />
            </div>
          )}
          {navTab === "schedules" && (
            <SchedulesView
              project={activeProject}
              providers={providers}
              defaultProviderId={preferences.defaultProviderId}
              defaultModelId={preferences.defaultModelId}
              defaultThoughtLevel={preferences.defaultThoughtLevel}
              activeView={scheduleView}
              selectedTaskId={selectedScheduleTaskId}
              createSignal={scheduleCreateSignal}
              latestRunUpdate={latestScheduleRun}
              loomEnabled={loomEnabled}
              onTasksChange={setScheduleTasks}
              onClearSelection={() => setSelectedScheduleTaskId(null)}
              onOpenLocalFile={handleOpenLocalFile}
              onOpenLoom={(id) => {
                setNavTab("loom");
                if (id && id !== activeLoomProfile?.id) {
                  void handleSelectLoom(id);
                } else if (loomEnabled) {
                  void handleSelectLoomFile(LOOM_OVERVIEW_PATH);
                }
              }}
              onDistillRunToLoom={(taskName, output) =>
                handleDistillContentToLoom(output, `定时任务「${taskName}」运行产出`)
              }
            />
          )}
          {navTab === "todo" && (
            <TodoReviewHubView
              project={activeProject}
              action={selectedTodoAction}
              providers={providers}
              defaultProviderId={preferences.defaultProviderId}
              runningCycle={loom2RunningCycle}
              cycleFeedback={loom2Feedback}
              onClearCycleFeedback={() => setLoom2Feedback(null)}
              onPickProject={() => void handlePickProject()}
              onRefresh={async () => {
                await refreshLoom2State(activeProjectId);
                setLoom2RefreshSignal((n) => n + 1);
              }}
              onRunFastCycle={handleRunLoom2FastCycle}
              onSelectAction={(actionId) => {
                setTodoFilter("open");
                setSelectedTodoActionId(actionId);
              }}
              onInspectStarMap={(actionId) => {
                setLoomSubView("graph");
                setLoomStarMapMode("focus");
                setLoomFocusedCoreId(actionId);
                setNavTab("loom");
              }}
              onOpenLoomDoc={(docId, anchorId) => {
                setLoomSelectedDocId(docId);
                setLoomHighlightedAnchorId(anchorId ?? null);
                setLoomSubView("docs");
                setNavTab("loom");
              }}
              onOpenLoomPanorama={() => {
                setLoomSubView("graph");
                setLoomStarMapMode("panorama");
                setLoomFocusedCoreId(null);
                setNavTab("loom");
              }}
              onOpenSpaceFile={handleOpenArtifactInSpace}
              onApproveAndRunPlan={handleApproveAndRunPlan}
              onOpenPlanQuickPanel={handleOpenPlanQuickPanel}
              onStageDraftToRevision={handleStageDraftToRevision}
              onOpenQuickChatPrompt={(prompt) => {
                askHere(prompt, undefined, "草稿改写");
              }}
            />
          )}
          {navTab === "loom" && (
            <LoomWorkbenchV2View
              project={activeProject}
              snapshot={loom2Snapshot}
              subView={loomSubView}
              starMapMode={loomStarMapMode}
              focusedCoreId={loomFocusedCoreId}
              selectedDocId={loomSelectedDocId}
              highlightedAnchorId={loomHighlightedAnchorId}
              refreshSignal={loom2RefreshSignal}
              runningCycle={loom2RunningCycle}
              cycleFeedback={loom2Feedback}
              onClearCycleFeedback={() => setLoom2Feedback(null)}
              onPickProject={() => void handlePickProject()}
              onSubViewChange={(view) => setLoomSubView(view)}
              onStarMapModeChange={(mode, coreId) => {
                setLoomStarMapMode(mode);
                setLoomFocusedCoreId(coreId ?? null);
              }}
              onSelectDoc={(docId, anchorId) => {
                setLoomSelectedDocId(docId);
                setLoomHighlightedAnchorId(anchorId ?? null);
              }}
              onOpenTodoAction={(actionId) => {
                const target = loom2Actions.find((a) => a.actionId === actionId);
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
                  setTodoFilter("all");
                }
                setSelectedTodoActionId(actionId);
                setNavTab("todo");
              }}
              onRefreshAll={async () => {
                await refreshLoom2State(activeProjectId);
                setLoom2RefreshSignal((n) => n + 1);
              }}
              onRunFastCycle={handleRunLoom2FastCycle}
              onRunSlowGardener={handleRunLoom2SlowGardener}
              onAskHere={(prompt, label) => askHere(prompt, undefined, label)}
            />
          )}
          {navTab === "plugins" && extensionError && (
            <div role="alert" className="error-banner">
              本地扩展读取失败：{extensionError} <button onClick={() => void reloadExtensions().catch(() => {})}>重试</button>
            </div>
          )}
          {navTab === "plugins" && (
            <PluginsWorkbenchView
              key={pluginNavigation}
              activeLoom={activeLoomProfile}
              onPickLoomDir={handlePickLoomDir}
              onRebuildLoomIndex={handleRebuildLoomIndex}
              confirmDisableLoom={async () =>
                !loomDirtyRef.current ||
                confirmAction({
                  title: "停用脉络插件？",
                  description: "当前脉络文档有未保存的修改，停用后会放弃这些更改。",
                  confirmLabel: "停用",
                  tone: "danger",
                })
              }
              activeView={pluginsNavView}
              onSelectView={openPluginView}
              catalog={marketplace.catalog}
              resolvedCatalogQuery={marketplace.query}
              loadingCatalog={marketplace.loading}
              catalogError={marketplace.error}
              onRefreshCatalog={catalog.refresh}
              onLoadMoreCatalog={catalog.loadMore}
              plugins={plugins}
              mcpServers={mcpServers}
              skills={skills}
              installedEntries={installedPluginEntries}
              authProbes={pluginAuthProbes}
              getAuthProbeTarget={key => probeTargets.current.get(key)}
              onUpdateAuthProbe={(probe, expected) => setPluginAuthProbes(previous => {
                if (expected !== undefined && (previous[probe.pluginKey] ?? null) !== expected) return previous;
                return { ...previous, [probe.pluginKey]: probe };
              })}
              onReloadExtensions={reloadExtensions}
              project={activeProject}
              providers={providers}
              activeProviderId={currentProviderId}
              activeEngineLabel={activeEngineLabel}
              engineFilterOnlyCurrent={engineFilterOnlyCurrent}
              onToggleEngineFilter={setEngineFilterOnlyCurrent}
              onOpenLoom={() => setNavTab("loom")}
              onJumpToSchedules={() => setNavTab("schedules")}
              onRunPromptInChat={(prompt) => {
                moveToChat(prompt);
              }}
            />
          )}
          {navTab === "chat" && (messages.length === 0 && !isStreaming ? (
            <div className="chat-hero-stage">
              <div className="chat-hero-stack">
                <div className="empty-state hero">
                  <h2>今天想推进什么？</h2>
                </div>

                {sessionToast && <div className="draft-feedback">{sessionToast}</div>}
                {errorText && <div className="error-banner">{errorText}</div>}

                {renderComposer(false, true)}
              </div>
            </div>
          ) : (
            <>
              {renderTimeline(false)}
              {renderComposer(false)}
            </>
          ))}
        </main>

        {quickAvailable && (
          <div
            ref={quickRootRef}
            className="vl-quick-chat"
            data-expanded={quickVisible || undefined}
            data-transcript={quickTranscriptActive || undefined}
            data-pinned={quickDocked || undefined}
            onPointerDownCapture={rememberQuickFocus}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || e.defaultPrevented || !quickVisible) return;
              e.stopPropagation();
              collapseQuickChat();
            }}
          >
            {!quickVisible ? (
              <button
                ref={quickLauncherRef}
                type="button"
                className={`vl-quick-launcher${isStreaming || hasAnyInlineAiRunning ? " is-busy" : ""}`}
                aria-label="展开快捷对话"
                aria-controls="vl-quick-conversation"
                aria-expanded={false}
                title="快捷对话"
                onClick={() => {
                  rememberQuickFocus();
                  setQuickOpen(true);
                }}
              >
                <VeloomBrandMark size={24} className="vl-quick-launcher-mark" />
              </button>
            ) : !quickTranscriptActive ? (
              <section
                id="vl-quick-conversation"
                className="vl-quick-bar-shell"
                aria-label="快捷对话"
              >
                {renderComposer(true, false, "bar", {
                  sources: renderQuickSources(true),
                  options: (
                    <>
                      {(messages.length > 0 || isStreaming) && (
                        <button
                          type="button"
                          className="vl-quick-bar-icon-btn"
                          title="展开对话记录"
                          aria-label="展开对话记录"
                          onClick={() => setQuickShowTranscript(true)}
                        >
                          <PanelRightOpen size={15} />
                        </button>
                      )}
                      <QuickConversationOptions
                        sessions={sessions}
                        activeSessionId={activeSessionId}
                        providers={providers}
                        providerId={currentProviderId}
                        config={currentProviderConfig}
                        selectedModelId={currentModelId}
                        selectedThoughtLevel={currentThoughtLevel}
                        loomReferenceEnabled={activeSession ? Boolean(activeSession.loomReferenceEnabled) : draftLoomRef}
                        hasTranscript={messages.length > 0 || isStreaming}
                        disabled={isStreaming}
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
                        onSelectProvider={(id) => void handleSelectProvider(id)}
                        onSelectModel={(modelId) => void handleSelectModel(modelId)}
                        onSelectThoughtLevel={(level) => void handleSelectThoughtLevel(level)}
                        onToggleLoomReference={() => void handleToggleLoomReference()}
                        onOpenTranscript={() => setQuickShowTranscript(true)}
                        onOpenFullChat={expandQuickChat}
                      />
                    </>
                  ),
                  collapse: (
                    <button
                      type="button"
                      className="vl-quick-bar-icon-btn vl-quick-bar-collapse"
                      title="收起快捷对话 (Esc)"
                      aria-label="收起快捷对话"
                      onClick={collapseQuickChat}
                    >
                      <ChevronRight size={15} />
                    </button>
                  ),
                })}
              </section>
            ) : (
              <aside
                id="vl-quick-conversation"
                className={quickDocked ? "vl-quick-panel is-pinned" : "vl-quick-panel"}
                aria-label="快捷对话"
              >
                <header className="vl-quick-header">
                  <span className="vl-quick-title">
                    <VeloomBrandMark size={15} />
                    <strong>快捷对话</strong>
                  </span>
                  <span
                    className="vl-quick-source-name"
                    title={quickSources[0]?.label || activeSession?.title || "新对话"}
                  >
                    {quickSources[0]?.label || activeSession?.title || "新对话"}
                  </span>
                  <div className="vl-quick-header-actions">
                    {!quickDocked && (
                      <button
                        type="button"
                        className="vl-icon-button"
                        title="切回紧凑输入条"
                        aria-label="切回紧凑输入条"
                        onClick={() => setQuickShowTranscript(false)}
                      >
                        <Minimize2 size={14} />
                      </button>
                    )}
                    {columns.canDock && (
                      <button
                        type="button"
                        className={`vl-icon-button${quickDocked ? " is-active" : ""}`}
                        title={quickDocked ? "取消固定" : "固定到右侧"}
                        aria-label={quickDocked ? "取消固定" : "固定到右侧"}
                        aria-pressed={quickDocked}
                        onClick={() => setQuickPinned((v) => !v)}
                      >
                        {quickDocked ? <PinOff size={14} /> : <Pin size={14} />}
                      </button>
                    )}
                    <button
                      type="button"
                      className="vl-icon-button"
                      title="在完整对话中打开"
                      aria-label="在完整对话中打开"
                      onClick={expandQuickChat}
                    >
                      <Expand size={14} />
                    </button>
                    <button
                      type="button"
                      className="vl-icon-button"
                      title="收起快捷对话 (Esc)"
                      aria-label="收起快捷对话"
                      onClick={collapseQuickChat}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </header>
                {renderTimeline(true)}
                {renderQuickSources(false)}
                <div className="vl-quick-composer-seat">
                  {renderComposer(true, false, "panel")}
                </div>
              </aside>
            )}
          </div>
        )}
            {(rightbarDocked || quickDocked) && (
              <div
                className="vl-sidebar-divider"
                data-side="right"
                data-dragging={draggingSide === "right" ? "true" : undefined}
                onMouseDown={(e) => startResize("right", e.clientX)}
              />
            )}
            {projectReady && <RightWorkbenchPane
              key={activeProjectId || "no-project"}
              initialState={activeProjectId ? rightTabsByProject.current.get(activeProjectId) : undefined}
              onTabsChange={saveRightTabs}
              visible={rightbarVisible}
              projectId={activeProjectId}
              projectRoot={activeProject?.path ?? null}
              projectName={activeProject?.name ?? null}
              loomEnabled={loomEnabled}
              loomProfileId={activeLoomProfile?.id ?? null}
              loomOverview={loomOverview}
              loom2Docs={loom2Snapshot?.docs ?? []}
              loom2Actions={loom2Actions}
              onRefreshLoom={refreshLoomOverview}
              onRefreshLoom2={async () => {
                await refreshLoom2State(activeProjectId);
                setLoom2RefreshSignal((n) => n + 1);
              }}
              onOpenLoomView={(relPath, loomId) => {
                setNavTab("loom");
                if (loomId && loomId !== activeLoomProfile?.id) void handleSelectLoom(loomId, relPath);
                else if (relPath) void handleSelectLoomFile(relPath);
              }}
              onOpenLoom2DocInMain={(docId) => {
                setLoomSelectedDocId(docId);
                setLoomSubView("docs");
                setNavTab("loom");
              }}
              onOpenTodoActionInMain={(actionId) => {
                setSelectedTodoActionId(actionId);
                setNavTab("todo");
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
              fileChangedSignal={fileChangedSignal}
              fullscreen={rightbarFullscreen}
              onToggleFullscreen={() => setRightFullscreen((v) => !v)}
              onCollapse={() => {
                setRightFullscreen(false);
                setShowRightPane(false);
              }}
              drafts={thisProjectDrafts}
              onRefreshDrafts={refreshDrafts}
              inlineAiStatusByFile={inlineAiStatusByFile}
              onInlineAiRewrite={handleRunInlineAiRewrite}
              onOpenInlineAiReply={handleOpenInlineAiReply}
              onAskAiForSelection={(prompt, reference) => {
                moveToChat(prompt);
                setAttachments(previous => addReference(previous, reference));
                if (rightFullscreen) setRightFullscreen(false);
              }}
              onAttachFileToChat={(att) => {
                setAttachments((prev) => addReference(prev, att));
                if (rightFullscreen) setRightFullscreen(false);
                requestAnimationFrame(() => {
                  document.querySelector<HTMLTextAreaElement>(".vl-main .composer-textarea")?.focus();
                });
              }}
              onAttachImageToChat={(att) => {
                setAttachments((prev) => [...prev, att]);
                if (rightFullscreen) setRightFullscreen(false);
              }}
              onOpenInSpace={openSpaceFile}
            />}
      </section>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        projectId={activeProjectId}
        projectName={activeProject?.name}
        loomName={loomEnabled ? activeLoomProfile?.name : undefined}
        theme={theme}
        actions={
          [
            {
              id: "new-chat",
              label: "新建对话",
              subtitle: "在当前项目中发起新的 AI 会话",
              keywords: "new chat session 对话 新建",
              icon: "new-chat",
              onRun: () => void handleNewSession(),
            },
            {
              id: "open-todo",
              label: "打开待办",
              subtitle: "审阅当前空间的决策建议、预制草稿与人工待办",
              keywords: "todo action decision draft 待办 决策 草稿 审批",
              icon: "loom",
              onRun: () => setNavTab("todo"),
            },
            {
              id: "open-space",
              label: "打开空间",
              subtitle: "管理与全屏编辑 Markdown、思维导图、PDF/Word/PPT",
              keywords: "space files markdown mindmap 空间 文件",
              icon: "space",
              onRun: () => setNavTab("space"),
            },
            {
              id: "open-loom",
              label: "打开脉络",
              subtitle: "浏览脉络星图、管理自我定位与亲定规则、修订脉络文档",
              keywords: "loom memory starmap rules 脉络 星图 规则 文档",
              icon: "loom",
              onRun: () => setNavTab("loom"),
            },
            {
              id: "open-schedules",
              label: "打开定时任务",
              subtitle: "配置后台 Cron 自动执行任务与运行历史",
              keywords: "schedule cron task 定时 任务",
              icon: "schedules",
              onRun: () => setNavTab("schedules"),
            },
            {
              id: "open-plugins",
              label: "打开插件市场",
              subtitle: "浏览 MCP 和官方引擎插件，管理本地插件与技能",
              keywords: "plugin marketplace mcp skill connector 插件 市场 技能",
              icon: "plugins",
              onRun: openPluginHome,
            },
            {
              id: "open-usage",
              label: "查看用量与统计",
              subtitle: "查看所选范围的本地用量账本、模型明细和 CLI 状态",
              keywords: "usage stats tokens cli cost 用量 统计 账本",
              icon: "usage",
              onRun: () => {
                setSettingsSection("usage");
                setSettingsOpen(true);
              },
            },
            {
              id: "open-settings",
              label: "打开设置",
              subtitle: "管理外观、模型引擎、后台权限与用量统计 (⌘,)",
              keywords: "settings config proxy theme 设置 权限 代理",
              icon: "settings",
              onRun: () => setSettingsOpen(true),
            },
            {
              id: "toggle-theme",
              label: theme === "light" ? "切换到深色炭黑主题" : "切换到浅色极简白主题",
              subtitle: "即时切换工作台配色模式",
              keywords: "theme dark light 主题 深色 浅色",
              icon: "theme",
              onRun: () => handleChangeThemePreference(theme === "light" ? "dark" : "light"),
            },
          ] satisfies PaletteAction[]
        }
        onOpenSearchItem={(item, query) => void handleOpenSearchItem(item, query)}
      />

      <SettingsModal
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        section={settingsSection}
        onChangeSection={setSettingsSection}
        themePreference={themePreference}
        onChangeThemePreference={handleChangeThemePreference}
        preferences={preferences}
        onUpdatePreferences={handleUpdatePreferences}
        project={activeProject}
        providers={providers}
        onRefreshProviders={refreshProviders}
        onPickProject={handlePickProject}
        onOpenPlugins={openPluginHome}
      />

      <ConfirmDialogHost />

      {previewMessageImage && (
        <AttachmentImageLightbox
          src={previewMessageImage.src}
          alt={previewMessageImage.alt}
          onClose={() => setPreviewMessageImage(null)}
        />
      )}
    </div>
  );
}
