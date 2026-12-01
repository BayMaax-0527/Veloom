import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  Blocks,
  Check,
  Clock,
  Copy,
  Cpu,
  FileDown,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderKanban,
  FolderOpen,
  GitBranch,
  Layers,
  Loader2,
  MessageSquare,
  Minimize2,
  Moon,
  PanelLeft,
  PanelRight,
  Pencil,
  Plug,
  Presentation,
  Search,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  Sun,
} from "lucide-react";
import { applyStreamEventToBlocks, getRenderableBlocks } from "../../shared/src/timeline.js";
import type {
  AvailableCommandItem,
  CanvasDraftRecord,
  ConversationOrganization,
  GlobalSearchItem,
  LoomOverview,
  LoomRegistryState,
  MessageRecord,
  PermissionRequestPayload,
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
  TimelineBlock,
  TurnStage,
  UsageInfo,
} from "../../shared/src/types.js";
import { CommandPalette, type PaletteAction } from "./components/CommandPalette.js";
import { Composer } from "./components/Composer.js";
import { ContextLoomView } from "./components/ContextLoomView.js";
import { ConversationSidebar } from "./components/ConversationSidebar.js";
import { LoomSidebar } from "./components/LoomSidebar.js";
import type { MarkdownEditorMode } from "./components/MarkdownEditor.js";
import { MessageTimeline } from "./components/MessageTimeline.js";
import { RightWorkbenchPane } from "./components/RightWorkbenchPane.js";
import { SchedulesSidebar, type ScheduleSidebarView } from "./components/SchedulesSidebar.js";
import { SchedulesView } from "./components/SchedulesView.js";
import { SettingsView, type SettingsSection } from "./components/SettingsView.js";
import { SpaceView, type SpaceCategory } from "./components/SpaceView.js";

type NavTab = "chat" | "space" | "loom" | "schedules" | "settings";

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

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try {
      const saved = window.localStorage.getItem("veloom:theme");
      if (saved === "dark" || saved === "light") return saved;
    } catch {
      // ignore storage errors
    }
    return "light";
  });
  const [navTab, setNavTab] = useState<NavTab>("chat");
  const [spaceCategory, setSpaceCategory] = useState<SpaceCategory>("all");
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [scheduleView, setScheduleView] = useState<ScheduleSidebarView>("all");
  const [scheduleTasks, setScheduleTasks] = useState<ScheduledTaskRecord[]>([]);
  const [selectedScheduleTaskId, setSelectedScheduleTaskId] = useState<string | null>(null);
  const [scheduleCreateSignal, setScheduleCreateSignal] = useState(0);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(240);
  const [showRightPane, setShowRightPane] = useState(true);
  const [rightWidth, setRightWidth] = useState(420);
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
  const [providerConfigs, setProviderConfigs] = useState<Partial<Record<ProviderId, ProviderConfigState>>>({});
  const [loadingConfig, setLoadingConfig] = useState(false);

  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [commandsBySession, setCommandsBySession] = useState<Record<string, AvailableCommandItem[]>>({});
  const [fileChangedSignal, setFileChangedSignal] = useState<{ filePath: string; seq: number } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [editingUserMsgId, setEditingUserMsgId] = useState<string | null>(null);
  const [editingUserMsgText, setEditingUserMsgText] = useState("");
  const [copiedUserMsgId, setCopiedUserMsgId] = useState<string | null>(null);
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
  const [loomSelectedFile, setLoomSelectedFile] = useState<string>("SUMMARY.md");
  const [loomFileContent, setLoomFileContent] = useState<string>("");
  const [loomEditorMode, setLoomEditorMode] = useState<MarkdownEditorMode>("preview");
  const [requestedFilePath, setRequestedFilePath] = useState<string | null>(null);
  const [requestedWebUrl, setRequestedWebUrl] = useState<string | null>(null);
  const [requestedSpaceFilePath, setRequestedSpaceFilePath] = useState<string | null>(null);
  const [latestScheduleRun, setLatestScheduleRun] = useState<{
    taskId: string;
    run: ScheduledTaskRunRecord;
  } | null>(null);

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
  const streamingSessionId = useMemo(() => Object.keys(liveTurns)[0] ?? null, [liveTurns]);
  const pendingPermission = activeSessionId ? pendingPermissionsBySession[activeSessionId] ?? null : null;
  const activeUsage = activeSessionId ? sessionUsages[activeSessionId] ?? null : null;

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      window.localStorage.setItem("veloom:theme", theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    void (async () => {
      const [provs, projs, pendingDrafts, pluginList, registry] = await Promise.all([
        window.veloom.providers.list(),
        window.veloom.projects.list(),
        window.veloom.files.listDrafts(),
        window.veloom.extensions.listPlugins(),
        window.veloom.loom.listProfiles(),
      ]);
      setProviders(provs);
      const firstReady = provs.find((p) => p.ready)?.id ?? "antigravity";
      setDraftProviderId(firstReady);
      setProjects(projs);
      setDrafts(pendingDrafts);
      setPlugins(pluginList);
      setLoomRegistry(registry);
      if (projs.length > 0) {
        setActiveProjectId(projs[0].id);
      }
    })();
  }, []);

  const loadLoomData = async (loomId?: string, fileToOpen?: string, mode: MarkdownEditorMode = "preview") => {
    const ov = await window.veloom.loom.init(loomId);
    setLoomOverview(ov);
    const targetFile = fileToOpen ?? "SUMMARY.md";
    setLoomSelectedFile(targetFile);
    setLoomEditorMode(mode);
    try {
      const res = await window.veloom.loom.readFile(targetFile, loomId);
      setLoomFileContent(res.content);
    } catch {
      const fallback = await window.veloom.loom.readFile("SUMMARY.md", loomId);
      setLoomSelectedFile("SUMMARY.md");
      setLoomFileContent(fallback.content);
    }
  };

  useEffect(() => {
    if (!loomEnabled) return;
    void loadLoomData(loomRegistry.activeLoomId ?? undefined, "SUMMARY.md");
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

  useEffect(() => {
    void window.veloom.extensions.listSkills(activeProject?.path).then(setSkills);
  }, [activeProject?.path, plugins]);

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
    void window.veloom.sessions.getMessages(activeSessionId).then(setMessages);
    setErrorText(null);
  }, [activeSessionId]);

  useEffect(() => {
    const unsub = window.veloom.chat.onEvent((ev) => {
      if (ev.type === "draft_proposed") {
        setDrafts((prev) => [ev.draft, ...prev.filter((d) => d.draftId !== ev.draft.draftId)]);
        setShowRightPane(true);
        return;
      }

      if (ev.type === "draft_updated") {
        setDrafts((prev) => prev.map((d) => (d.draftId === ev.draft.draftId ? ev.draft : d)));
        return;
      }

      if (ev.type === "schedule_run_updated") {
        setLatestScheduleRun({ taskId: ev.taskId, run: ev.run });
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
        setNavTab("chat");
        setShowRightPane(true);
        setRequestedWebUrl(ev.url);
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
        if (ev.sessionId === activeSessionRef.current) {
          setMessages((prev) => [...prev, ev.message]);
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
        if (ev.sessionId === activeSessionRef.current) {
          setErrorText(ev.error);
        }
      }
    });
    return unsub;
  }, [activeProjectId]);

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    chatEndRef.current?.scrollIntoView({ behavior: isStreaming ? "auto" : "smooth" });
  }, [messages, activeLiveTurn, pendingPermission, isStreaming]);

  function handleChatScroll() {
    const el = chatScrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 88;
    stickToBottomRef.current = nearBottom;
    setShowJumpBottom(!nearBottom && isStreaming);
  }

  function scrollToBottomNow() {
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }

  function startResize(side: "left" | "right", startX: number) {
    setDraggingSide(side);
    const initial = side === "left" ? sidebarWidth : rightWidth;
    const onMove = (ev: MouseEvent) => {
      if (side === "left") {
        const next = initial + (ev.clientX - startX);
        if (next < 170) {
          setSidebarCollapsed(true);
        } else {
          setSidebarCollapsed(false);
          setSidebarWidth(Math.min(380, Math.max(220, next)));
        }
      } else {
        const next = initial - (ev.clientX - startX);
        if (next < 200) {
          setRightFullscreen(false);
          setShowRightPane(false);
        } else {
          const maxRight = Math.max(
            320,
            window.innerWidth - 52 - (sidebarCollapsed ? 0 : sidebarWidth) - 340
          );
          setShowRightPane(true);
          setRightFullscreen(false);
          setRightWidth(Math.min(maxRight, Math.max(280, next)));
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
    const list = await window.veloom.projects.list();
    setProjects(list);
    if (activeProjectId === projectId) {
      setActiveProjectId(list[0]?.id ?? null);
    }
  }

  async function handleNewSession() {
    if (!activeProjectId) return;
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

  async function handleSend() {
    const text = input.trim();
    const sentAttachments = [...attachments];
    if ((!text && sentAttachments.length === 0) || isStreaming) return;

    let sessionId = activeSessionId;
    if (!sessionId) {
      if (!activeProjectId) {
        setErrorText("请先在左侧打开一个本地项目文件夹。");
        return;
      }
      const created = await window.veloom.sessions.create(activeProjectId, draftProviderId);
      let finalSession = created;
      if (draftModelId || draftThoughtLevel) {
        const res = await window.veloom.sessions.updateConfig(created.id, {
          modelId: draftModelId,
          thoughtLevel: draftThoughtLevel,
        });
        finalSession = res.session;
      }
      setSessions((prev) => [finalSession, ...prev]);
      setActiveSessionId(finalSession.id);
      activeSessionRef.current = finalSession.id;
      sessionId = finalSession.id;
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
    setMessages((prev) => [...prev, optimisticUser]);
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    setInput("");
    setAttachments([]);
    setErrorText(null);
    await window.veloom.chat.send(
      sessionId,
      text,
      sentAttachments.length > 0 ? sentAttachments : undefined
    );
  }

  async function handleRegenerate(messageId: string) {
    if (!activeSessionId || isStreaming) return;
    setErrorText(null);
    stickToBottomRef.current = true;
    const res = await window.veloom.chat.retryFromMessage(activeSessionId, messageId);
    if (!res.ok && res.error) {
      setErrorText(res.error);
    }
  }

  async function handleEditResend(messageId: string) {
    if (!activeSessionId || isStreaming) return;
    const trimmed = editingUserMsgText.trim();
    if (!trimmed) return;
    setEditingUserMsgId(null);
    setEditingUserMsgText("");
    setErrorText(null);
    stickToBottomRef.current = true;
    const res = await window.veloom.chat.retryFromMessage(activeSessionId, messageId, trimmed);
    if (!res.ok && res.error) {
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
    if (res.savedPath && activeProject && res.savedPath.startsWith(activeProject.path)) {
      setShowRightPane(true);
      setRequestedFilePath(res.savedPath);
      flashSessionToast(messageId ? "已将该条回复存为空间文档" : "已将完整对话归档到空间");
    } else if (res.savedPath) {
      flashSessionToast("已导出 Markdown 文件");
    }
  }

  async function handleOpenSearchItem(item: GlobalSearchItem) {
    if (item.kind === "session" || item.kind === "message") {
      const targetSessionId = item.sessionId || item.targetId;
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
      setRequestedSpaceFilePath(item.path);
      setNavTab("space");
      return;
    }
    if (item.kind === "loom_note") {
      setNavTab("loom");
      setLoomSelectedFile(item.targetId);
      setLoomEditorMode("preview");
      try {
        const res = await window.veloom.loom.readFile(item.targetId, activeLoomProfile?.id);
        setLoomFileContent(res.content);
      } catch {
        // ignore read error
      }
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

  function handleOpenLocalFile(filePath: string) {
    setNavTab("chat");
    setShowRightPane(true);
    setRequestedFilePath(filePath);
  }

  function handleOpenWebUrl(url: string) {
    setNavTab("chat");
    setShowRightPane(true);
    setRequestedWebUrl(url);
  }

  function getProviderLabel(providerId: ProviderId | null | undefined): string {
    if (!providerId) return "Agent";
    const found = providers.find((p) => p.id === providerId);
    if (found) return found.label;
    return FALLBACK_PROVIDER_LABELS[providerId] ?? providerId.replace(/^api:/, "");
  }

  async function refreshDrafts() {
    const list = await window.veloom.files.listDrafts();
    setDrafts(list);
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
    const reg = await window.veloom.loom.listProfiles();
    setLoomRegistry(reg);
    await loadLoomData(reg.activeLoomId ?? undefined, "SUMMARY.md");
  }

  async function handleSelectLoom(loomId: string) {
    const res = await window.veloom.loom.selectActiveProfile(loomId);
    setLoomRegistry(res.registry);
    setLoomOverview(res.overview);
    setLoomSelectedFile("SUMMARY.md");
    setLoomEditorMode("preview");
    const fileRes = await window.veloom.loom.readFile("SUMMARY.md", loomId);
    setLoomFileContent(fileRes.content);
  }

  async function handleCreateLoom(input: { name: string; description?: string; dir?: string }) {
    const res = await window.veloom.loom.createProfile(input);
    setLoomRegistry(res.registry);
    setLoomOverview(res.overview);
    if (!loomEnabled) {
      const updated = await window.veloom.extensions.togglePlugin("veloom.context-loom", true);
      setPlugins(updated);
    }
    setLoomSelectedFile("SUMMARY.md");
    setLoomEditorMode("split");
    const fileRes = await window.veloom.loom.readFile("SUMMARY.md", res.profile.id);
    setLoomFileContent(fileRes.content);
  }

  async function handleRenameLoom(loomId: string, name: string, description?: string) {
    const nextReg = await window.veloom.loom.renameProfile(loomId, name, description);
    setLoomRegistry(nextReg);
  }

  async function handleRemoveLoom(loomId: string) {
    const nextReg = await window.veloom.loom.removeProfile(loomId);
    setLoomRegistry(nextReg);
    if (loomEnabled && nextReg.activeLoomId) {
      await loadLoomData(nextReg.activeLoomId, "SUMMARY.md");
    }
  }

  async function handlePickLoomDir() {
    const res = await window.veloom.loom.pickDir(activeLoomProfile?.id);
    if (res.ok) {
      if (res.registry) setLoomRegistry(res.registry);
      if (res.overview) setLoomOverview(res.overview);
      const fileRes = await window.veloom.loom.readFile("SUMMARY.md", activeLoomProfile?.id);
      setLoomSelectedFile("SUMMARY.md");
      setLoomFileContent(fileRes.content);
    }
  }

  const rightbarVisible = navTab === "chat" && showRightPane;
  const rightbarDocked = rightbarVisible && !rightFullscreen;
  const rightbarFullscreen = rightbarVisible && rightFullscreen;

  const shellStyle = {
    "--vl-sidebar-width": sidebarCollapsed ? "0px" : `${sidebarWidth}px`,
    "--vl-right-width": rightbarDocked ? `${rightWidth}px` : "0px",
  } as React.CSSProperties;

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
          {sidebarCollapsed && !rightbarFullscreen && navTab === "chat" && activeProject && (
            <button
              type="button"
              className="vl-icon-button"
              title="新建对话"
              onClick={() => void handleNewSession()}
            >
              <SquarePen size={16} />
            </button>
          )}
          <button
            type="button"
            className="vl-icon-button"
            title={sidebarCollapsed ? "展开左侧栏" : "收起左侧栏"}
            onClick={() => setSidebarCollapsed((v) => !v)}
          >
            <PanelLeft size={16} />
          </button>
          {sidebarCollapsed && <span className="vl-window-divider" />}
        </div>

        <div className="vl-window-location">
          <span className="vl-window-title">
            {navTab === "settings"
              ? "设置"
              : navTab === "space"
                ? `空间 · ${activeProject?.name ?? "未选择项目"}`
                : navTab === "schedules"
                  ? `定时任务 · ${activeProject?.name ?? "未选择项目"}`
                  : navTab === "loom"
                    ? `脉络 · ${activeLoomProfile?.name ?? "默认脉络"}`
                    : activeSession?.title || activeProject?.name || "Veloom"}
          </span>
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
            className="vl-cmdk-trigger"
            title="全局搜索与命令面板 (⌘K)"
            onClick={() => setPaletteOpen(true)}
          >
            <Search size={13} />
            <span>搜索</span>
            <kbd>⌘K</kbd>
          </button>
          <button
            type="button"
            className="vl-icon-button"
            title={theme === "light" ? "切换深色主题" : "切换浅色主题"}
            onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
          >
            {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
          </button>
          {navTab === "chat" && !showRightPane && (
            <button
              type="button"
              className="vl-icon-button"
              title="展开右侧工作台"
              onClick={() => {
                setRightFullscreen(false);
                setShowRightPane(true);
              }}
            >
              <PanelRight size={16} />
            </button>
          )}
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
          title="脉络（个人三层记忆）"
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

        <div className="vl-rail-spacer" />

        <button
          type="button"
          className="vl-rail-button"
          aria-current={navTab === "settings" ? "page" : undefined}
          title="设置（引擎 · 插件 · MCP · 技能）"
          onClick={() => setNavTab("settings")}
        >
          <Settings size={18} />
        </button>
      </nav>

      {/* Left Context Sidebar — Dedicated Sidebar per Permanent Entry */}
      <div className="vl-context-track" aria-hidden={sidebarCollapsed}>
        {navTab === "space" ? (
          <aside className="vl-context" aria-label="空间导航">
            <div className="vl-context-heading">空间</div>
            <div className="vl-sidebar-group">资产分类</div>
            <nav className="vl-context-nav">
              {(
                [
                  ["all", "全部文件", Folder],
                  ["markdown", "Markdown 文档", FileText],
                  ["mindmap", "思维导图", GitBranch],
                  ["office", "PDF / Word / PPT", Presentation],
                  ["spreadsheet", "表格与数据", FileSpreadsheet],
                  ["other", "其他文件", FolderOpen],
                ] as const
              ).map(([id, label, IconComp]) => (
                <button
                  key={id}
                  type="button"
                  className="vl-nav-row"
                  aria-current={spaceCategory === id ? "page" : undefined}
                  onClick={() => setSpaceCategory(id)}
                >
                  <IconComp size={16} />
                  <span>{label}</span>
                </button>
              ))}
            </nav>
            <p className="vl-sidebar-note">
              {activeProject
                ? `当前项目：${activeProject.name}。所有文档与脑图直接存放在你的本地文件夹中。`
                : "先打开一个本地项目文件夹，即可在这里新建、预览与管理文件。"}
            </p>
          </aside>
        ) : navTab === "loom" ? (
          <LoomSidebar
            enabled={loomEnabled}
            registry={loomRegistry}
            overview={loomOverview}
            selectedRelPath={loomSelectedFile}
            onSelectLoom={handleSelectLoom}
            onCreateLoom={handleCreateLoom}
            onRenameLoom={handleRenameLoom}
            onRemoveLoom={handleRemoveLoom}
            onSelectFile={async (relPath) => {
              setLoomSelectedFile(relPath);
              setLoomEditorMode("preview");
              try {
                const res = await window.veloom.loom.readFile(relPath, activeLoomProfile?.id);
                setLoomFileContent(res.content);
              } catch {
                setLoomFileContent("");
              }
            }}
            onCreateNote={async ({ title, tags }) => {
              const { note, overview: nextOv } = await window.veloom.loom.upsertNote(
                {
                  title,
                  tags,
                  content: `# ${title}\n\n- （在此记录关键背景、结论与长期口径，或直接让 AI 帮你沉淀更新。）\n`,
                },
                activeLoomProfile?.id
              );
              setLoomOverview(nextOv);
              setLoomSelectedFile(note.relativePath);
              setLoomEditorMode("split");
              const res = await window.veloom.loom.readFile(note.relativePath, activeLoomProfile?.id);
              setLoomFileContent(res.content);
            }}
            onDeleteNote={async (slug, relPath) => {
              const nextOv = await window.veloom.loom.deleteNote(slug, activeLoomProfile?.id);
              setLoomOverview(nextOv);
              if (loomSelectedFile === relPath) {
                setLoomSelectedFile("SUMMARY.md");
                const res = await window.veloom.loom.readFile("SUMMARY.md", activeLoomProfile?.id);
                setLoomFileContent(res.content);
              }
            }}
          />
        ) : navTab === "schedules" ? (
          <SchedulesSidebar
            project={activeProject}
            tasks={scheduleTasks}
            activeView={scheduleView}
            selectedTaskId={selectedScheduleTaskId}
            onSelectView={(view) => {
              setScheduleView(view);
              setSelectedScheduleTaskId(null);
            }}
            onSelectTask={(taskId) => {
              if (scheduleView === "history") setScheduleView("all");
              setSelectedScheduleTaskId(taskId);
            }}
            onNewTask={() => {
              setScheduleView("all");
              setSelectedScheduleTaskId(null);
              setScheduleCreateSignal((n) => n + 1);
            }}
          />
        ) : navTab === "settings" ? (
          <aside className="vl-context" aria-label="设置导航">
            <div className="vl-context-heading">设置</div>
            <div className="vl-sidebar-group">工作台配置</div>
            <nav className="vl-context-nav">
              {(
                [
                  ["general", "通用与外观", SlidersHorizontal],
                  ["engines", "模型与引擎", Cpu],
                  ["plugins", "内置可选插件", Blocks],
                  ["mcp", "标准 MCP", Plug],
                  ["skills", "Agent Skills", Sparkles],
                ] as const
              ).map(([id, label, IconComp]) => (
                <button
                  key={id}
                  type="button"
                  className="vl-nav-row"
                  aria-current={settingsSection === id ? "page" : undefined}
                  onClick={() => setSettingsSection(id)}
                >
                  <IconComp size={16} />
                  <span>{label}</span>
                </button>
              ))}
            </nav>
            <p className="vl-sidebar-note">所有配置均保存在本地，无账号绑定、无云端强依赖。</p>
          </aside>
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
          {navTab === "settings" ? (
            <SettingsView
              section={settingsSection}
              theme={theme}
              onChangeTheme={setTheme}
              project={activeProject}
              providers={providers}
              onRefreshProviders={refreshProviders}
              onPluginsChanged={setPlugins}
              onOpenLoom={() => setNavTab("loom")}
              onJumpToSchedules={() => setNavTab("schedules")}
            />
          ) : navTab === "space" ? (
            <SpaceView
              project={activeProject}
              category={spaceCategory}
              requestedFilePath={requestedSpaceFilePath}
              onConsumeRequestedFile={() => setRequestedSpaceFilePath(null)}
              fileChangedSignal={fileChangedSignal}
              drafts={drafts}
              onRefreshDrafts={refreshDrafts}
              onPickProject={() => void handlePickProject()}
              onAskAiInChat={(prompt, filePath) => {
                setInput(prompt);
                setNavTab("chat");
                if (filePath) {
                  setShowRightPane(true);
                  setRequestedFilePath(filePath);
                }
              }}
            />
          ) : navTab === "schedules" ? (
            <SchedulesView
              project={activeProject}
              providers={providers}
              activeView={scheduleView}
              selectedTaskId={selectedScheduleTaskId}
              createSignal={scheduleCreateSignal}
              latestRunUpdate={latestScheduleRun}
              onTasksChange={setScheduleTasks}
              onClearSelection={() => setSelectedScheduleTaskId(null)}
              onOpenLocalFile={handleOpenLocalFile}
            />
          ) : navTab === "loom" ? (
            <ContextLoomView
              enabled={loomEnabled}
              activeProfile={activeLoomProfile}
              overview={loomOverview}
              selectedRelPath={loomSelectedFile}
              fileContent={loomFileContent}
              editorMode={loomEditorMode}
              onEnableLoom={handleEnableLoom}
              onPickDir={handlePickLoomDir}
              onRefresh={() => loadLoomData(activeLoomProfile?.id, loomSelectedFile, loomEditorMode)}
              onSaveFile={async (nextContent) => {
                const updatedOv = await window.veloom.loom.saveFile(
                  loomSelectedFile,
                  nextContent,
                  activeLoomProfile?.id
                );
                setLoomOverview(updatedOv);
                setLoomFileContent(nextContent);
              }}
              onAskAiToTidyLoom={(prompt) => {
                setInput(prompt);
                setNavTab("chat");
              }}
            />
          ) : (
            <>
              <div className="chat-scroll" ref={chatScrollRef} onScroll={handleChatScroll}>
                <div className="chat-container">
                  {messages.length === 0 && !isStreaming ? (
                    <div className="empty-state">
                      <span className="empty-badge">ACP · MCP · Agent Skills</span>
                      <h2>借各家之风，织你自己的工作台</h2>
                      <p>
                        {activeProject
                          ? `当前项目：${activeProject.name}。右下角可随时切换供应商、模型与思考强度。`
                          : "先在左侧打开任意本地文件夹，即可在 Antigravity / Codex / Claude / Gemini 之间自由切换协作。"}
                      </p>
                      {!activeProject && (
                        <button className="btn-primary" onClick={() => void handlePickProject()}>
                          <FolderOpen size={14} />
                          选择本地项目文件夹
                        </button>
                      )}
                    </div>
                  ) : (
                    messages.map((m) =>
                      m.role === "user" ? (
                        <div className="msg-row user" key={m.id}>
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
                                  {m.attachments.map((att) => (
                                    <div className="msg-user-att-chip" key={att.id}>
                                      {att.kind === "image" && att.dataBase64 ? (
                                        <img
                                          className="msg-user-att-img"
                                          src={`data:${att.mimeType || "image/png"};base64,${att.dataBase64}`}
                                          alt={att.name}
                                        />
                                      ) : att.kind === "loom_note" ? (
                                        <Layers size={12} />
                                      ) : (
                                        <FileText size={12} />
                                      )}
                                      <span>{att.name}</span>
                                    </div>
                                  ))}
                                </div>
                              )}
                              {m.content && <div className="msg-bubble-user">{m.content}</div>}
                              <div className="msg-actions-bar user-side">
                                {m.content && (
                                  <button
                                    type="button"
                                    className="msg-action-btn"
                                    onClick={() => {
                                      void navigator.clipboard?.writeText(m.content).then(() => {
                                        setCopiedUserMsgId(m.id);
                                        setTimeout(() => setCopiedUserMsgId(null), 1400);
                                      });
                                    }}
                                  >
                                    {copiedUserMsgId === m.id ? <Check size={12} /> : <Copy size={12} />}
                                    <span>{copiedUserMsgId === m.id ? "已复制" : "复制"}</span>
                                  </button>
                                )}
                                {!isStreaming && (
                                  <button
                                    type="button"
                                    className="msg-action-btn"
                                    onClick={() => {
                                      setEditingUserMsgId(m.id);
                                      setEditingUserMsgText(m.content);
                                    }}
                                  >
                                    <Pencil size={12} />
                                    <span>编辑重发</span>
                                  </button>
                                )}
                              </div>
                            </>
                          )}
                        </div>
                      ) : (
                        <div className="msg-row" key={m.id}>
                          <MessageTimeline
                            blocks={getRenderableBlocks(m)}
                            providerLabel={m.role === "system" ? "上下文摘要" : getProviderLabel(m.providerId)}
                            projectRoot={activeProject?.path ?? null}
                            onOpenLocalFile={handleOpenLocalFile}
                            onOpenWebUrl={handleOpenWebUrl}
                            onOpenInSpace={(filePath) => {
                              setRequestedSpaceFilePath(filePath);
                              setNavTab("space");
                            }}
                            onRegenerate={
                              !isStreaming && m.role === "assistant" ? () => void handleRegenerate(m.id) : undefined
                            }
                            onExportToSpace={
                              !isStreaming && m.role === "assistant"
                                ? () => void handleExportConversation(m.id)
                                : undefined
                            }
                          />
                        </div>
                      )
                    )
                  )}

                  {activeLiveTurn && (
                    <div className="msg-row">
                      <MessageTimeline
                        blocks={activeLiveTurn.blocks}
                        providerLabel={getProviderLabel(activeLiveTurn.providerId)}
                        isStreaming
                        stage={activeLiveTurn.stage}
                        stageLabel={activeLiveTurn.stageLabel}
                        startedAt={activeLiveTurn.startedAt}
                        usage={activeUsage}
                        projectRoot={activeProject?.path ?? null}
                        onOpenLocalFile={handleOpenLocalFile}
                        onOpenWebUrl={handleOpenWebUrl}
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

              {showJumpBottom && (
                <div className="jump-bottom-wrap">
                  <button type="button" className="jump-bottom-btn" onClick={scrollToBottomNow}>
                    <ArrowDown size={13} />
                    <span>实时流式输出中 · 回到底部</span>
                  </button>
                </div>
              )}

              <Composer
                value={input}
                onChange={setInput}
                attachments={attachments}
                onChangeAttachments={setAttachments}
                projectRoot={activeProject?.path ?? null}
                projectName={activeProject?.name ?? null}
                loomEnabled={loomEnabled}
                loomOverview={loomOverview}
                availableCommands={activeSessionId ? commandsBySession[activeSessionId] ?? [] : []}
                skills={skills}
                providers={providers}
                providerId={currentProviderId}
                config={currentProviderConfig}
                selectedModelId={currentModelId}
                selectedThoughtLevel={currentThoughtLevel}
                loadingConfig={loadingConfig}
                isStreaming={isStreaming}
                onSelectProvider={(id) => void handleSelectProvider(id)}
                onSelectModel={(modelId) => void handleSelectModel(modelId)}
                onSelectThoughtLevel={(level) => void handleSelectThoughtLevel(level)}
                onSend={() => void handleSend()}
                onCancel={() => activeSessionId && void window.veloom.chat.cancel(activeSessionId)}
              />
            </>
          )}
        </main>

        {navTab === "chat" && (
          <>
            {rightbarDocked && (
              <div
                className="vl-sidebar-divider"
                data-side="right"
                data-dragging={draggingSide === "right" ? "true" : undefined}
                onMouseDown={(e) => startResize("right", e.clientX)}
              />
            )}
            <RightWorkbenchPane
              visible={rightbarVisible}
              projectRoot={activeProject?.path ?? null}
              projectName={activeProject?.name ?? null}
              loomEnabled={loomEnabled}
              loomProfileId={activeLoomProfile?.id ?? null}
              loomOverview={loomOverview}
              onRefreshLoom={() =>
                loadLoomData(activeLoomProfile?.id, loomSelectedFile, loomEditorMode)
              }
              onOpenLoomView={(relPath) => {
                setNavTab("loom");
                if (relPath) {
                  void loadLoomData(activeLoomProfile?.id, relPath, "preview");
                }
              }}
              requestedFilePath={requestedFilePath}
              onConsumeRequestedFile={() => setRequestedFilePath(null)}
              requestedWebUrl={requestedWebUrl}
              onConsumeRequestedWebUrl={() => setRequestedWebUrl(null)}
              fileChangedSignal={fileChangedSignal}
              fullscreen={rightFullscreen}
              onToggleFullscreen={() => setRightFullscreen((v) => !v)}
              onCollapse={() => {
                setRightFullscreen(false);
                setShowRightPane(false);
              }}
              drafts={drafts}
              onRefreshDrafts={refreshDrafts}
              onAskAiForSelection={(prompt) => {
                setInput(prompt);
                if (rightFullscreen) setRightFullscreen(false);
              }}
              onAttachFileToChat={(att) => {
                setAttachments((prev) =>
                  prev.some((a) => a.kind === "file" && a.path === att.path) ? prev : [...prev, att]
                );
                if (rightFullscreen) setRightFullscreen(false);
              }}
              onAttachImageToChat={(att) => {
                setAttachments((prev) => [...prev, att]);
                if (rightFullscreen) setRightFullscreen(false);
              }}
              onOpenInSpace={(filePath) => {
                setRequestedSpaceFilePath(filePath);
                setNavTab("space");
              }}
            />
          </>
        )}
      </section>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        projectId={activeProjectId}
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
              subtitle: "查看与维护个人三层长期记忆（L3 / L2 / L1）",
              keywords: "loom memory summary 脉络 记忆",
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
              id: "open-settings",
              label: "打开设置",
              subtitle: "管理 ACP 引擎、权限策略、插件、MCP 与技能",
              keywords: "settings config mcp plugin skill 设置 权限",
              icon: "settings",
              onRun: () => setNavTab("settings"),
            },
            {
              id: "toggle-theme",
              label: theme === "light" ? "切换到深色炭黑主题" : "切换到浅色极简白主题",
              subtitle: "即时切换工作台配色模式",
              keywords: "theme dark light 主题 深色 浅色",
              icon: "theme",
              onRun: () => setTheme((t) => (t === "light" ? "dark" : "light")),
            },
          ] satisfies PaletteAction[]
        }
        onOpenSearchItem={(item) => void handleOpenSearchItem(item)}
      />
    </div>
  );
}
