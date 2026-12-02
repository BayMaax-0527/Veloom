import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import {
  AlertCircle,
  ArrowRight,
  Blocks,
  CalendarPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  Globe,
  KeyRound,
  Layers,
  Loader2,
  LogIn,
  MoreHorizontal,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type {
  CliProbeResult,
  DingTalkConnectorStatus,
  LoomRegistryState,
  MarketplaceCatalogResponse,
  MarketplacePluginItem,
  MarketplaceSourceConfig,
  McpServerConfig,
  McpTestResult,
  PluginAuthProbeResult,
  PluginAuthState,
  PluginManifest,
  ProjectRecord,
  ProviderId,
  ProviderInfo,
  SkillInfo,
} from "../../../shared/src/types.js";
import {
  engineScopeLabel,
  matchesEngineScope,
  PluginAvatar,
  type InstalledPluginEntry,
  type PluginsNavView,
} from "./PluginsSidebar.js";

function parseKeyValueLines(raw: string, separator: "=" | ":"): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (key) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatKeyValueLines(rec?: Record<string, string>, separator: "=" | ":" = "="): string {
  if (!rec) return "";
  return Object.entries(rec)
    .map(([k, v]) => `${k}${separator === ":" ? ": " : "="}${v}`)
    .join("\n");
}

function normalizeUrlKey(url?: string): string {
  return (url ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

function ActionMenu({
  trigger,
  children,
}: {
  trigger: React.ReactNode;
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="vl-action-menu-wrap" ref={rootRef}>
      <span onClick={() => setOpen((v) => !v)}>{trigger}</span>
      {open && (
        <div className="vl-dropdown-menu vl-dropdown-anchored" role="menu">
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

export function buildInstalledPluginEntries(params: {
  plugins: PluginManifest[];
  mcpServers: McpServerConfig[];
  catalog: MarketplaceCatalogResponse | null;
  authProbes: Record<string, PluginAuthProbeResult>;
}): InstalledPluginEntry[] {
  const { plugins, mcpServers, catalog, authProbes } = params;
  const entries: InstalledPluginEntry[] = [];
  const coveredMcpIds = new Set<string>();
  const catalogByMcpUrl = new Map<string, MarketplacePluginItem>();
  const catalogByName = new Map<string, MarketplacePluginItem>();

  for (const item of catalog?.items ?? []) {
    if (item.installSpec.kind === "mcp_http") {
      catalogByMcpUrl.set(normalizeUrlKey(item.installSpec.url), item);
    }
    catalogByName.set(item.name.toLowerCase(), item);
  }

  // 1) Veloom bundled + imported local/CLI plugins
  for (const p of plugins) {
    const key = `veloom:${p.id}`;
    const probe = authProbes[key];
    const isDingtalk = p.id === "veloom.connector.dingtalk";
    const defaultAuthState: PluginAuthState = !p.enabled
      ? "disabled"
      : probe?.state ?? (isDingtalk ? "checking" : "ready");
    entries.push({
      key,
      name: p.id,
      displayName: p.name,
      shortDescription: p.description,
      longDescription: p.description,
      version: p.version,
      developer: p.bundled ? "Veloom" : "本地导入",
      category: p.category === "memory" ? "脉络记忆" : p.category === "connector" ? "连接器" : "扩展插件",
      sourceName: p.bundled ? "Veloom 内置" : "本地插件",
      sourceKind: isDingtalk ? "dingtalk" : "veloom",
      engineScope: p.engineScope ?? "all",
      capabilities: p.capabilities?.length ? p.capabilities : ["skill"],
      capabilityLabels: [
        ...(p.skillsCount > 0 ? ["Skill"] : []),
        ...(p.mcpServersCount > 0 ? ["MCP"] : []),
        ...(p.cli ? ["本机 CLI"] : []),
      ],
      enabled: p.enabled,
      authState: defaultAuthState,
      authHint: probe?.detail,
      brandColor: isDingtalk ? "#007FFF" : p.id === "veloom.context-loom" ? "#4F46E5" : undefined,
      installPath: p.path,
      skills: (p.skills ?? []).map((s) => ({ name: s.name, description: s.description, path: s.path })),
      manifest: p,
    });
  }

  // 2) User MCP servers (installed from Open MCP Registry or added manually)
  for (const srv of mcpServers) {
    if (srv.source !== "user") continue;
    coveredMcpIds.add(srv.id);
    const key = `mcp:${srv.id}`;
    const matchedMeta =
      (srv.url ? catalogByMcpUrl.get(normalizeUrlKey(srv.url)) : undefined) ??
      catalogByName.get(srv.name.toLowerCase());
    const probe = authProbes[key] ?? (matchedMeta ? authProbes[matchedMeta.id] : undefined);
    const defaultAuthState: PluginAuthState = !srv.enabled
      ? "disabled"
      : probe?.state ??
        (srv.transport === "http" && matchedMeta?.installSpec.kind === "mcp_http" && matchedMeta.installSpec.authRequired && !srv.hasAuthToken
          ? "needs_login"
          : srv.transport === "stdio" && srv.env && Object.values(srv.env).some((v) => !v)
            ? "needs_config"
            : "ready");

    entries.push({
      key,
      name: srv.name,
      displayName: matchedMeta?.displayName ?? srv.name,
      shortDescription:
        matchedMeta?.shortDescription ??
        (srv.transport === "http" ? `Remote MCP · ${srv.url}` : `本地 MCP · ${srv.command}`),
      longDescription: matchedMeta?.longDescription,
      version: matchedMeta?.version,
      developer: matchedMeta?.developer ?? "MCP Server",
      category: matchedMeta?.category ?? (srv.transport === "http" ? "开放 Remote MCP" : "开放本地 MCP"),
      sourceName: matchedMeta?.sourceName ?? "开放市场 · MCP",
      sourceKind: "mcp",
      engineScope: "all",
      capabilities: ["mcp"],
      capabilityLabels: matchedMeta?.capabilityLabels ?? [srv.transport === "http" ? "Remote MCP" : "Local MCP"],
      enabled: srv.enabled,
      authState: defaultAuthState,
      authHint: probe?.detail,
      brandColor: matchedMeta?.brandColor,
      logoUrl: matchedMeta?.logoUrl,
      homepageUrl: matchedMeta?.homepageUrl,
      defaultPrompts: matchedMeta?.defaultPrompts,
      skills: matchedMeta?.skills ?? [],
      mcpServer: srv,
      marketplaceItem: matchedMeta,
    });
  }

  // 3) Discovered official CLI plugins (Codex + Antigravity)
  for (const item of catalog?.discoveredInstalled ?? []) {
    if (item.installedMcpId && coveredMcpIds.has(item.installedMcpId)) continue;
    const key = `ext:${item.id}`;
    const probe = authProbes[key] ?? authProbes[item.id];
    entries.push({
      key,
      name: item.name,
      displayName: item.displayName,
      shortDescription: item.shortDescription,
      longDescription: item.longDescription,
      version: item.version,
      developer: item.developer,
      category: item.category,
      sourceName: item.sourceName,
      sourceKind: item.sourceKind === "codex" ? "codex" : "antigravity",
      engineScope: item.engineScope,
      capabilities: item.capabilities,
      capabilityLabels: item.capabilityLabels,
      enabled: item.enabled !== false,
      authState: probe?.state ?? item.authState ?? "ready",
      authHint: probe?.detail ?? item.authHint,
      brandColor: item.brandColor,
      logoUrl: item.logoUrl,
      homepageUrl: item.homepageUrl,
      installPath: item.installPath,
      defaultPrompts: item.defaultPrompts,
      skills: item.skills ?? [],
      marketplaceItem: item,
    });
  }

  return entries;
}

interface PluginsWorkbenchViewProps {
  activeView: PluginsNavView;
  onSelectView: (view: PluginsNavView) => void;
  catalog: MarketplaceCatalogResponse | null;
  loadingCatalog: boolean;
  onRefreshCatalog: (forceRefresh?: boolean, query?: string) => Promise<void>;
  onLoadMoreCatalog?: (
    sourceId: string,
    cursor: string,
    query?: string
  ) => Promise<{ ok: boolean; items: MarketplacePluginItem[]; nextCursor: string | null; hasMore: boolean; error?: string }>;
  plugins: PluginManifest[];
  mcpServers: McpServerConfig[];
  skills: SkillInfo[];
  installedEntries: InstalledPluginEntry[];
  authProbes: Record<string, PluginAuthProbeResult>;
  onUpdateAuthProbe: (probe: PluginAuthProbeResult) => void;
  onReloadExtensions: () => Promise<void>;
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  activeProviderId: ProviderId;
  activeEngineLabel: string;
  engineFilterOnlyCurrent: boolean;
  onToggleEngineFilter: (onlyCurrent: boolean) => void;
  onOpenLoom: () => void;
  onJumpToSchedules: () => void;
  onRunPromptInChat: (prompt: string) => void;
}

const HOME_SECTION_TOP_LIMIT = 6;
const EXPANDED_PAGE_SIZE = 30;
const HOT_CATEGORY_TITLE = "热门";

const OPEN_CATEGORY_ORDER = [
  "知识与文档",
  "开发与代码",
  "协作与办公",
  "数据与数据库",
  "搜索与联网",
  "云服务与运维",
  "设计与媒体",
  "其他工具",
];

const CATEGORY_SUBTITLES: Record<string, string> = {
  热门: "精选实用且值得关注的插件，按热度与品质综合排序。",
  知识与文档: "连接文档库、知识图谱、笔记与检索增强工具。",
  开发与代码: "代码仓库、调试测试、浏览器自动化与工程开发扩展。",
  协作与办公: "邮件、日历、即时通讯、项目管理与日常办公协同。",
  数据与数据库: "数据库查询、BI 分析、电子表格与金融数据接入。",
  搜索与联网: "联网检索、网页抓取、实时资讯与地理信息工具。",
  云服务与运维: "云基础设施、容器编排、监控告警与安全运维。",
  设计与媒体: "界面设计、图像视频、音视频处理与创意工具。",
  其他工具: "更多社区贡献与细分场景插件。",
  "Developer Tools": "开发、代码仓库、自动化测试与工程效率插件。",
  Productivity: "任务管理、日程文档与个人效率提升插件。",
  Coding: "面向编码、重构与工程交付的官方插件。",
  Engineering: "研发流程、问题追踪与工程协作工具。",
  Design: "产品设计、原型与可视化创作插件。",
  Communication: "消息沟通、邮件与团队协作插件。",
  "Data & Analytics": "数据分析、指标洞察与数据库查询插件。",
  Security: "安全审计、漏洞排查与权限治理插件。",
};

function categorySubtitle(title: string): string {
  return CATEGORY_SUBTITLES[title] ?? `探索「${title}」分类下的全部插件，向下滚动自动加载更多。`;
}

function categorySortIndex(cat: string): number {
  const idx = OPEN_CATEGORY_ORDER.indexOf(cat);
  return idx >= 0 ? idx : OPEN_CATEGORY_ORDER.length;
}

function normalizeUnifiedCategory(rawCat: string): string {
  const cat = (rawCat || "").trim();
  if (OPEN_CATEGORY_ORDER.includes(cat)) return cat;
  const low = cat.toLowerCase();
  if (/doc|wiki|knowledge|note|research|education|writing/.test(low)) return "知识与文档";
  if (/dev|code|coding|engineer|git|ide|terminal|build|test/.test(low)) return "开发与代码";
  if (/productiv|comm|collab|office|mail|calendar|crm|sales|support|hr|legal|operat|business|market/.test(low)) {
    return "协作与办公";
  }
  if (/data|analytic|database|sql|finance|payment|bi/.test(low)) return "数据与数据库";
  if (/search|web|news|travel|map/.test(low)) return "搜索与联网";
  if (/cloud|infra|devops|security|ops|monitor/.test(low)) return "云服务与运维";
  if (/design|creative|media|image|video|audio|ui|ux|visual/.test(low)) return "设计与媒体";
  return "其他工具";
}

function compareByPopularity(a: MarketplacePluginItem, b: MarketplacePluginItem): number {
  const scoreDiff = (b.popularityScore ?? 0) - (a.popularityScore ?? 0);
  if (scoreDiff !== 0) return scoreDiff;
  const featDiff = (b.featured ? 1 : 0) - (a.featured ? 1 : 0);
  if (featDiff !== 0) return featDiff;
  const instDiff = (b.installed ? 1 : 0) - (a.installed ? 1 : 0);
  if (instDiff !== 0) return instDiff;
  return a.displayName.localeCompare(b.displayName);
}

export function PluginsWorkbenchView({
  activeView,
  onSelectView,
  catalog,
  loadingCatalog,
  onRefreshCatalog,
  onLoadMoreCatalog,
  plugins,
  mcpServers,
  skills,
  installedEntries,
  authProbes,
  onUpdateAuthProbe,
  onReloadExtensions,
  project,
  providers,
  activeProviderId,
  activeEngineLabel,
  engineFilterOnlyCurrent,
  onToggleEngineFilter,
  onOpenLoom,
  onJumpToSchedules,
  onRunPromptInChat,
}: PluginsWorkbenchViewProps) {
  const [selectedSourceId, setSelectedSourceId] = useState<string>("all");
  const [marketSearch, setMarketSearch] = useState("");
  const [skillSearch, setSkillSearch] = useState("");
  const [visibleCount, setVisibleCount] = useState(EXPANDED_PAGE_SIZE);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [remotePaused, setRemotePaused] = useState(false);
  const [agyInstallTarget, setAgyInstallTarget] = useState("");
  const [installingAgyTarget, setInstallingAgyTarget] = useState(false);
  const [installingIds, setInstallingIds] = useState<Record<string, boolean>>({});
  const [checkingAuthKey, setCheckingAuthKey] = useState<string | null>(null);
  const [loggingInKey, setLoggingInKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);

  const workbenchRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const loadingMoreRef = useRef(false);
  const emptyRemoteStreakRef = useRef(0);
  const lastCursorRequestedRef = useRef<string | null>(null);
  const prevActiveCountRef = useRef(0);
  const lastLocalAdvanceTsRef = useRef(0);
  const loadNextChunkRef = useRef<(forceManual?: boolean) => Promise<void>>(async () => {});

  // Detail-page ephemeral UI state
  const [showAllSkills, setShowAllSkills] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);

  // MCP live test & inline edit
  const [testingMcpId, setTestingMcpId] = useState<string | null>(null);
  const [mcpTestResult, setMcpTestResult] = useState<McpTestResult | null>(null);
  const [inlineMcpUrl, setInlineMcpUrl] = useState("");
  const [inlineMcpCommand, setInlineMcpCommand] = useState("");
  const [inlineMcpArgs, setInlineMcpArgs] = useState("");
  const [inlineMcpEnv, setInlineMcpEnv] = useState("");
  const [inlineMcpHeaders, setInlineMcpHeaders] = useState("");

  // DingTalk inline config state
  const [dingtalkStatus, setDingtalkStatus] = useState<DingTalkConnectorStatus | null>(null);
  const [dingtalkRegistry, setDingtalkRegistry] = useState<LoomRegistryState | null>(null);
  const [dingtalkLoomId, setDingtalkLoomId] = useState("");
  const [dingtalkGroupId, setDingtalkGroupId] = useState("");
  const [dingtalkProvider, setDingtalkProvider] = useState<ProviderId | "">("");
  const [dingtalkCliDraft, setDingtalkCliDraft] = useState("");
  const [savingDingtalk, setSavingDingtalk] = useState(false);

  // Local CLI probe/edit state
  const [cliProbe, setCliProbe] = useState<CliProbeResult | null>(null);
  const [cliEditCommand, setCliEditCommand] = useState("");
  const [cliEditVersionArgs, setCliEditVersionArgs] = useState("--version");
  const [cliEditDesc, setCliEditDesc] = useState("");
  const [cliEditInstructions, setCliEditInstructions] = useState("");

  // Dialog states
  const [sourceManagerOpen, setSourceManagerOpen] = useState(false);
  const [sourcesList, setSourcesList] = useState<MarketplaceSourceConfig[]>([]);
  const [newSourceName, setNewSourceName] = useState("");
  const [newSourceUrl, setNewSourceUrl] = useState("");
  const [addingSource, setAddingSource] = useState(false);

  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [newMcpName, setNewMcpName] = useState("");
  const [newMcpTransport, setNewMcpTransport] = useState<"http" | "stdio">("http");
  const [newMcpUrl, setNewMcpUrl] = useState("");
  const [newMcpHeaders, setNewMcpHeaders] = useState("");
  const [newMcpCommand, setNewMcpCommand] = useState("");
  const [newMcpArgs, setNewMcpArgs] = useState("");
  const [newMcpEnv, setNewMcpEnv] = useState("");

  const [cliModalOpen, setCliModalOpen] = useState(false);
  const [newCliName, setNewCliName] = useState("");
  const [newCliCommand, setNewCliCommand] = useState("");
  const [newCliVersionArgs, setNewCliVersionArgs] = useState("--version");
  const [newCliDesc, setNewCliDesc] = useState("");
  const [newCliInstructions, setNewCliInstructions] = useState("");
  const [newCliProbe, setNewCliProbe] = useState<CliProbeResult | null>(null);

  const searchTimerRef = useRef<number | null>(null);

  const showNotice = useCallback((text: string, kind: "info" | "error" = "info") => {
    setNotice({ kind, text });
  }, []);

  // Reset detail sub-state when switching items
  const detailKey = activeView.kind === "detail" ? activeView.itemKey : null;
  useEffect(() => {
    setShowAllSkills(false);
    setConfigOpen(false);
    setMcpTestResult(null);
    setCliProbe(null);
  }, [detailKey]);

  // Resolve detail target: either an installed entry or a marketplace item
  const activeDetail = useMemo(() => {
    if (activeView.kind !== "detail") return null;
    const key = activeView.itemKey;
    const installed = installedEntries.find(
      (e) => e.key === key || e.marketplaceItem?.id === key || `mcp:${e.mcpServer?.id}` === key
    );
    if (installed) {
      return { kind: "installed" as const, entry: installed, market: installed.marketplaceItem ?? null };
    }
    const market = (catalog?.items ?? []).find((item) => item.id === key || `ext:${item.id}` === key);
    if (market) {
      return { kind: "market" as const, entry: null, market };
    }
    return null;
  }, [activeView, installedEntries, catalog]);

  // Sync inline config drafts whenever active detail opens
  useEffect(() => {
    if (!activeDetail || activeDetail.kind !== "installed") return;
    const entry = activeDetail.entry;
    if (entry.mcpServer) {
      setInlineMcpUrl(entry.mcpServer.url ?? "");
      setInlineMcpCommand(entry.mcpServer.command ?? "");
      setInlineMcpArgs((entry.mcpServer.args ?? []).join(" "));
      setInlineMcpEnv(formatKeyValueLines(entry.mcpServer.env, "="));
      setInlineMcpHeaders(formatKeyValueLines(entry.mcpServer.headers, ":"));
    }
    if (entry.manifest?.id === "veloom.connector.dingtalk") {
      setDingtalkCliDraft(entry.manifest.settings?.cliCommand ?? "dws");
      void window.veloom.loom.listProfiles().then((reg) => {
        setDingtalkRegistry(reg);
        setDingtalkLoomId((cur) => cur || reg.activeLoomId || "");
      });
      if (entry.enabled) {
        void window.veloom.extensions.probeDingtalk(undefined, true).then(setDingtalkStatus).catch(() => {});
      }
    }
    if (entry.manifest?.cli && entry.manifest.id !== "veloom.connector.dingtalk") {
      setCliEditCommand(entry.manifest.cli.command);
      setCliEditVersionArgs((entry.manifest.cli.versionArgs ?? ["--version"]).join(" "));
      setCliEditDesc(entry.manifest.description);
      setCliEditInstructions("");
    }
  }, [activeDetail]);

  // Auto-trigger lightweight auth probe when opening an installed item that hasn't been probed yet
  useEffect(() => {
    if (!activeDetail || activeDetail.kind !== "installed") return;
    const entry = activeDetail.entry;
    if (!entry.enabled) return;
    if (authProbes[entry.key]) return;
    if (entry.manifest?.id === "veloom.connector.dingtalk") {
      void runAuthProbe(entry);
    } else if (entry.mcpServer) {
      void runAuthProbe(entry);
    } else if (entry.sourceKind === "codex" && entry.authState === "needs_login") {
      void runAuthProbe(entry);
    }
  }, [activeDetail?.entry?.key]);

  async function runAuthProbe(entry: InstalledPluginEntry): Promise<PluginAuthProbeResult | null> {
    setCheckingAuthKey(entry.key);
    try {
      let res: PluginAuthProbeResult;
      if (entry.mcpServer) {
        res = await window.veloom.extensions.probePluginAuth({
          pluginKey: entry.key,
          targetKind: "mcp_oauth",
          mcpServerId: entry.mcpServer.id,
          mcpUrl: entry.mcpServer.url,
        });
      } else if (entry.manifest?.id === "veloom.connector.dingtalk") {
        res = await window.veloom.extensions.probePluginAuth({
          pluginKey: entry.key,
          targetKind: "dingtalk",
        });
      } else if (entry.sourceKind === "codex") {
        res = await window.veloom.extensions.probePluginAuth({
          pluginKey: entry.key,
          targetKind: "codex_plugin",
        });
      } else if (entry.sourceKind === "antigravity") {
        res = await window.veloom.extensions.probePluginAuth({
          pluginKey: entry.key,
          targetKind: "agy_plugin",
        });
      } else if (entry.manifest?.cli) {
        res = await window.veloom.extensions.probePluginAuth({
          pluginKey: entry.key,
          targetKind: "cli",
          cliCommand: entry.manifest.cli.command,
          cliVersionArgs: entry.manifest.cli.versionArgs,
        });
      } else {
        res = { pluginKey: entry.key, state: "ready", detail: "已就绪" };
      }
      onUpdateAuthProbe(res);
      return res;
    } catch (err) {
      const failed: PluginAuthProbeResult = {
        pluginKey: entry.key,
        state: "error",
        detail: err instanceof Error ? err.message : String(err),
      };
      onUpdateAuthProbe(failed);
      return failed;
    } finally {
      setCheckingAuthKey((cur) => (cur === entry.key ? null : cur));
    }
  }

  async function handleInstallMarketItem(item: MarketplacePluginItem, openDetailAfter = false) {
    if (installingIds[item.id]) return;
    setInstallingIds((prev) => ({ ...prev, [item.id]: true }));
    setNotice(null);
    try {
      const res = await window.veloom.extensions.installMarketplaceItem(item);
      if (!res.ok) {
        showNotice(`安装「${item.displayName}」失败：${res.error || "未知错误"}`, "error");
        return;
      }
      await onReloadExtensions();
      void onRefreshCatalog(item.sourceKind === "codex" || item.sourceKind === "antigravity");

      const nextKey = res.installedMcpId
        ? `mcp:${res.installedMcpId}`
        : res.installedPluginId
          ? `veloom:${res.installedPluginId}`
          : item.sourceKind === "codex" || item.sourceKind === "antigravity"
            ? `ext:${item.id}`
            : item.id;

      if (res.authProbe) {
        onUpdateAuthProbe({ ...res.authProbe, pluginKey: nextKey });
      }
      if (openDetailAfter || activeView.kind === "detail") {
        onSelectView({ kind: "detail", itemKey: nextKey });
        if (res.authProbe?.state === "needs_config") {
          setConfigOpen(true);
        }
      }
      const nextHint =
        res.authProbe?.state === "needs_login"
          ? `已安装「${item.displayName}」，请点击顶部「登录」完成授权。`
          : res.authProbe?.state === "needs_config"
            ? `已安装「${item.displayName}」，请点击「配置」填写必要参数。`
            : `已安装并启用「${item.displayName}」。`;
      showNotice(nextHint);
    } finally {
      setInstallingIds((prev) => ({ ...prev, [item.id]: false }));
    }
  }

  async function handleOpenLogin(entry: InstalledPluginEntry, openExternal = false) {
    setLoggingInKey(entry.key);
    setNotice(null);
    try {
      const targetKind = entry.mcpServer
        ? "mcp_oauth"
        : entry.manifest?.id === "veloom.connector.dingtalk"
          ? "dingtalk"
          : entry.sourceKind === "codex"
            ? "codex_plugin"
            : entry.sourceKind === "antigravity"
              ? "agy_plugin"
              : "web_url";

      const res = await window.veloom.extensions.openPluginAuthWindow({
        pluginKey: entry.key,
        title: entry.displayName,
        targetKind,
        mcpServerId: entry.mcpServer?.id,
        mcpUrl: entry.mcpServer?.url,
        authUrl: authProbes[entry.key]?.authUrl || entry.homepageUrl,
        cliCommand: entry.manifest?.cli?.command,
        openExternal,
      });
      if (!res.ok) {
        showNotice(res.error || "无法打开登录授权流程，请尝试点击「配置」手动设置", "error");
        if (entry.mcpServer) setConfigOpen(true);
      } else if (res.result) {
        onUpdateAuthProbe(res.result);
        if (res.result.state === "ready") {
          await onReloadExtensions();
          showNotice(`「${entry.displayName}」已完成授权并自动接续就绪。`);
        } else {
          showNotice(`已打开「${entry.displayName}」登录窗口，Veloom 正在监测登录状态并将自动接续。`);
        }
      }
    } finally {
      setLoggingInKey((cur) => (cur === entry.key ? null : cur));
    }
  }

  async function handleUninstall(entry: InstalledPluginEntry) {
    if (entry.manifest?.bundled) {
      showNotice("内置核心插件不支持卸载，可在菜单中停用。", "error");
      return;
    }
    const ok = window.confirm(`确定卸载插件「${entry.displayName}」吗？`);
    if (!ok) return;
    if (entry.mcpServer) {
      await window.veloom.extensions.deleteMcpServer(entry.mcpServer.id);
    } else if (entry.manifest) {
      const res = await window.veloom.extensions.deletePlugin(entry.manifest.id);
      if (!res.ok) {
        showNotice(res.error || "卸载失败", "error");
        return;
      }
    } else if (entry.marketplaceItem) {
      const pluginId =
        entry.marketplaceItem.installSpec.kind === "codex_plugin"
          ? entry.marketplaceItem.installSpec.pluginId
          : entry.marketplaceItem.name;
      const res = await window.veloom.extensions.uninstallExternalPlugin({
        sourceKind: entry.marketplaceItem.sourceKind,
        pluginId,
      });
      if (!res.ok) {
        showNotice(res.error || "卸载失败", "error");
        return;
      }
    }
    await onReloadExtensions();
    await onRefreshCatalog(false);
    onSelectView({ kind: "marketplace" });
    showNotice(`已卸载「${entry.displayName}」。`);
  }

  async function handleToggleEnabled(entry: InstalledPluginEntry, nextEnabled: boolean) {
    if (entry.manifest) {
      await window.veloom.extensions.togglePlugin(entry.manifest.id, nextEnabled);
    } else if (entry.mcpServer) {
      await window.veloom.extensions.toggleMcpServer(entry.mcpServer.id, nextEnabled);
    } else if (entry.sourceKind === "antigravity" && entry.marketplaceItem) {
      const res = await window.veloom.extensions.toggleExternalPlugin({
        sourceKind: "antigravity",
        pluginId: entry.marketplaceItem.name,
        enabled: nextEnabled,
      });
      if (!res.ok) {
        showNotice(res.error || "切换启停失败", "error");
        return;
      }
    }
    await onReloadExtensions();
    await onRefreshCatalog(false);
    showNotice(nextEnabled ? `已启用「${entry.displayName}」。` : `已停用「${entry.displayName}」。`);
  }

  async function handleSaveInlineMcp(entry: InstalledPluginEntry) {
    if (!entry.mcpServer) return;
    const srv = entry.mcpServer;
    const args = inlineMcpArgs
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    await window.veloom.extensions.upsertMcpServer({
      id: srv.id,
      name: srv.name,
      transport: srv.transport,
      url: srv.transport === "http" ? inlineMcpUrl.trim() : undefined,
      headers: srv.transport === "http" ? parseKeyValueLines(inlineMcpHeaders, ":") : undefined,
      command: srv.transport === "stdio" ? inlineMcpCommand.trim() : undefined,
      args: srv.transport === "stdio" ? args : undefined,
      env: parseKeyValueLines(inlineMcpEnv, "="),
      enabled: srv.enabled,
    });
    await onReloadExtensions();
    showNotice(`已保存 MCP「${entry.displayName}」配置，正在复检连接…`);
    await runAuthProbe({
      ...entry,
      mcpServer: {
        ...srv,
        url: srv.transport === "http" ? inlineMcpUrl.trim() : undefined,
      },
    });
  }

  async function handleTestInlineMcp(mcpId: string) {
    setTestingMcpId(mcpId);
    setMcpTestResult(null);
    try {
      const res = await window.veloom.extensions.testMcpServer(mcpId);
      setMcpTestResult(res);
    } finally {
      setTestingMcpId(null);
    }
  }

  async function handleSaveDingtalkConfig() {
    setSavingDingtalk(true);
    try {
      await window.veloom.extensions.updatePluginSetting(
        "veloom.connector.dingtalk",
        "cliCommand",
        dingtalkCliDraft.trim() || "dws"
      );
      await onReloadExtensions();
      const status = await window.veloom.extensions.probeDingtalk(undefined, false);
      setDingtalkStatus(status);
      onUpdateAuthProbe({
        pluginKey: "veloom:veloom.connector.dingtalk",
        state: !status.installed ? "needs_config" : status.ready ? "ready" : "needs_login",
        accountLabel: status.profile ?? undefined,
        detail: status.ready
          ? `已登录钉钉 CLI${status.version ? ` (${status.version})` : ""}`
          : status.error || "请先执行 dws 登录",
      });
      showNotice("已更新钉钉 CLI 配置并完成检测。");
    } finally {
      setSavingDingtalk(false);
    }
  }

  async function handleCreateDingtalkSchedule() {
    if (!project) {
      showNotice("请先在主页或空间中打开一个项目，再创建钉钉定时巡检任务。", "error");
      return;
    }
    const readyApis = providers.filter((p) => p.kind === "api" && p.ready);
    const chosenProvider = (dingtalkProvider || readyApis[0]?.id) as ProviderId | undefined;
    if (!chosenProvider) {
      showNotice("钉钉定时巡检需要先在「设置 → 模型与引擎」启用至少一个直连 API 模型。", "error");
      return;
    }
    if (!dingtalkLoomId) {
      showNotice("请先选择沉淀目标「脉络」。", "error");
      return;
    }
    setSavingDingtalk(true);
    try {
      const profile = dingtalkStatus?.profile || "default";
      await window.veloom.schedules.upsert({
        projectId: project.id,
        name: `钉钉动态巡检（${profile}）`,
        cron: "0 9,18 * * 1-5",
        providerId: chosenProvider,
        loomId: dingtalkLoomId,
        prompt:
          "整理本区间内的钉钉待办、听记与授权群动态，清晰列出需要我本人拍板或跟进的事项、核心结论与可追溯原件 ID。",
        enabled: true,
        dingtalk: {
          profile,
          groupId: dingtalkGroupId.trim() || null,
        },
        permissions: {
          projectWrites: false,
          commands: false,
          externalMcp: false,
          loomWrites: true,
          nativeAgent: false,
        },
      });
      showNotice("已创建钉钉定时巡检任务（工作日 09:00 / 18:00），可前往「定时任务」查看。");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSavingDingtalk(false);
    }
  }

  async function handleOpenSourceManager() {
    const list = await window.veloom.extensions.listMarketplaceSources();
    setSourcesList(list);
    setSourceManagerOpen(true);
  }

  async function handleAddCustomSource(e: React.FormEvent) {
    e.preventDefault();
    if (!newSourceUrl.trim()) return;
    setAddingSource(true);
    try {
      const res = await window.veloom.extensions.addMarketplaceSource({
        name: newSourceName.trim() || undefined,
        url: newSourceUrl.trim(),
      });
      if (!res.ok) {
        showNotice(res.error || "添加市场源失败", "error");
        return;
      }
      setSourcesList(res.sources ?? []);
      setNewSourceName("");
      setNewSourceUrl("");
      showNotice("已添加自定义市场源，正在拉取目录…");
      await onRefreshCatalog(true);
    } finally {
      setAddingSource(false);
    }
  }

  async function handleCreateMcpModal(e: React.FormEvent) {
    e.preventDefault();
    const cleanName = newMcpName.trim();
    if (!cleanName) return;
    await window.veloom.extensions.upsertMcpServer({
      id: cleanName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") || cleanName,
      name: cleanName,
      transport: newMcpTransport,
      url: newMcpTransport === "http" ? newMcpUrl.trim() : undefined,
      headers: newMcpTransport === "http" ? parseKeyValueLines(newMcpHeaders, ":") : undefined,
      command: newMcpTransport === "stdio" ? newMcpCommand.trim() : undefined,
      args: newMcpTransport === "stdio" ? newMcpArgs.trim().split(/\s+/).filter(Boolean) : undefined,
      env: parseKeyValueLines(newMcpEnv, "="),
      enabled: true,
    });
    setMcpModalOpen(false);
    setNewMcpName("");
    setNewMcpUrl("");
    setNewMcpHeaders("");
    setNewMcpCommand("");
    setNewMcpArgs("");
    setNewMcpEnv("");
    await onReloadExtensions();
    showNotice(`已新增 MCP 服务「${cleanName}」。`);
  }

  async function handleCreateCliModal(e: React.FormEvent) {
    e.preventDefault();
    if (!newCliName.trim() || !newCliCommand.trim()) return;
    const res = await window.veloom.extensions.createCliPlugin({
      name: newCliName.trim(),
      command: newCliCommand.trim(),
      versionArgs: newCliVersionArgs.trim().split(/\s+/).filter(Boolean),
      description: newCliDesc.trim() || `本机 CLI 工具（${newCliCommand.trim()}）`,
      instructions: newCliInstructions.trim() || undefined,
    });
    if (!res.ok) {
      showNotice(res.error || "登记本机 CLI 失败", "error");
      return;
    }
    setCliModalOpen(false);
    setNewCliName("");
    setNewCliCommand("");
    setNewCliVersionArgs("--version");
    setNewCliDesc("");
    setNewCliInstructions("");
    setNewCliProbe(null);
    await onReloadExtensions();
    showNotice(`已登记本机 CLI 插件「${newCliName.trim()}」。`);
  }

  async function handleImportLocalPlugin() {
    const res = await window.veloom.extensions.importSmartPluginFolder();
    if (!res.ok) {
      if (res.error) showNotice(res.error, "error");
      return;
    }
    await onReloadExtensions();
    showNotice(res.kind === "skill-pack" ? "已自动封装并导入技能集群插件。" : "已导入本地插件。");
  }

  // Trigger debounced remote search when user types into marketplace search
  function handleMarketSearchChange(val: string) {
    setMarketSearch(val);
    if (searchTimerRef.current) window.clearTimeout(searchTimerRef.current);
    searchTimerRef.current = window.setTimeout(() => {
      if (val.trim().length >= 2) {
        void onRefreshCatalog(false, val.trim());
      }
    }, 450);
  }

  // Dynamic market switcher pills: ONLY show available & enabled sources
  const availableSources = useMemo(
    () => (catalog?.sources ?? []).filter((s) => s.available && s.enabled),
    [catalog]
  );

  // Active expanded category (when user clicked a category section heading on Market Home)
  const expandedCategory = activeView.kind === "marketplace" ? (activeView.category ?? null) : null;

  // Source-filtered, engine-filtered, deduplicated & popularity-ranked marketplace items
  const baseMarketItems = useMemo(() => {
    const raw = catalog?.items ?? [];
    const list = raw.filter((item) => {
      if (selectedSourceId !== "all" && item.sourceId !== selectedSourceId) return false;
      if (engineFilterOnlyCurrent && !matchesEngineScope(item.engineScope, activeProviderId)) return false;
      return true;
    });

    if (selectedSourceId !== "all") {
      return [...list].sort(compareByPopularity);
    }

    // Smart dedup in "全部" tab: prefer open cross-engine ("all") or higher popularity over duplicate names
    const dedup = new Map<string, MarketplacePluginItem>();
    for (const item of list) {
      const canonical = item.name.trim().toLowerCase();
      const prev = dedup.get(canonical);
      if (!prev) {
        dedup.set(canonical, item);
      } else if (
        (prev.engineScope !== "all" && item.engineScope === "all") ||
        (prev.engineScope === item.engineScope && (item.popularityScore ?? 0) > (prev.popularityScore ?? 0))
      ) {
        dedup.set(canonical, item);
      }
    }
    return [...dedup.values()].sort(compareByPopularity);
  }, [catalog, selectedSourceId, engineFilterOnlyCurrent, activeProviderId]);

  // Unified category sections for ALL markets (全部 / 开放市场 · MCP / Codex / Antigravity / custom / future):
  // - Home displays ONLY the Top 6 items (by popularityScore) per category.
  // - Clicking any category heading opens the Expanded Category View with full items + scroll auto-loading.
  const allMarketSections = useMemo(() => {
    const byCat = new Map<string, MarketplacePluginItem[]>();
    for (const item of baseMarketItems) {
      const cat =
        selectedSourceId === "all"
          ? normalizeUnifiedCategory(item.category)
          : (item.category || "其他工具").trim();
      const arr = byCat.get(cat) ?? [];
      arr.push(item);
      byCat.set(cat, arr);
    }

    const grouped = [...byCat.entries()]
      .map(([title, items]) => {
        const sorted = [...items].sort(compareByPopularity);
        const topScore = sorted[0]?.popularityScore ?? 0;
        return { id: title, title, items: sorted, topScore };
      })
      .sort((a, b) => {
        const aIdx = categorySortIndex(a.title);
        const bIdx = categorySortIndex(b.title);
        if (aIdx !== bIdx) return aIdx - bIdx;
        const aIsMisc = a.title === "其他工具" || a.title === "其他";
        const bIsMisc = b.title === "其他工具" || b.title === "其他";
        if (aIsMisc !== bIsMisc) return aIsMisc ? 1 : -1;
        if (b.items.length !== a.items.length) return b.items.length - a.items.length;
        if (b.topScore !== a.topScore) return b.topScore - a.topScore;
        return a.title.localeCompare(b.title);
      });

    const hasPaginatedSource = availableSources.some(
      (s) => (selectedSourceId === "all" || s.id === selectedSourceId) && Boolean(s.hasMore)
    );
    const shouldPrependHot =
      baseMarketItems.length > HOME_SECTION_TOP_LIMIT && (grouped.length >= 2 || hasPaginatedSource);

    if (shouldPrependHot) {
      return [
        { id: "__hot__", title: HOT_CATEGORY_TITLE, items: baseMarketItems },
        ...grouped.map(({ id, title, items }) => ({ id, title, items })),
      ];
    }
    return grouped.map(({ id, title, items }) => ({ id, title, items }));
  }, [baseMarketItems, selectedSourceId, availableSources]);

  const matchesMarketQuery = useCallback((item: MarketplacePluginItem, q: string) => {
    if (!q) return true;
    return (
      item.displayName.toLowerCase().includes(q) ||
      item.name.toLowerCase().includes(q) ||
      item.shortDescription.toLowerCase().includes(q) ||
      item.category.toLowerCase().includes(q) ||
      (item.developer?.toLowerCase().includes(q) ?? false)
    );
  }, []);

  // Flat list of items when browsing an Expanded Category OR Search Results (both use infinite scroll)
  const activeFlatItems = useMemo(() => {
    const q = marketSearch.trim().toLowerCase();
    if (expandedCategory) {
      const sec = allMarketSections.find((s) => s.title === expandedCategory);
      const sourceItems = sec?.items ?? [];
      return q ? sourceItems.filter((item) => matchesMarketQuery(item, q)) : sourceItems;
    }
    if (q) {
      return baseMarketItems.filter((item) => matchesMarketQuery(item, q));
    }
    return [];
  }, [expandedCategory, allMarketSections, baseMarketItems, marketSearch, matchesMarketQuery]);

  // Any remote paginated source matching current market tab (works for MCP Registry and any future remote market!)
  const paginatedSource = useMemo(() => {
    if (!onLoadMoreCatalog) return null;
    return (
      availableSources.find(
        (s) =>
          (selectedSourceId === "all" || s.id === selectedSourceId) &&
          Boolean(s.hasMore) &&
          Boolean(s.nextCursor)
      ) ?? null
    );
  }, [availableSources, selectedSourceId, onLoadMoreCatalog]);

  const isInfiniteListMode =
    activeView.kind === "marketplace" && (Boolean(expandedCategory) || Boolean(marketSearch.trim()));

  // Reset progressive slice, scroll position & remote auto-load guards when switching category / market / search
  useEffect(() => {
    setVisibleCount(EXPANDED_PAGE_SIZE);
    setLoadMoreError(null);
    setRemotePaused(false);
    emptyRemoteStreakRef.current = 0;
    lastCursorRequestedRef.current = null;
    prevActiveCountRef.current = 0;
    lastLocalAdvanceTsRef.current = 0;
    workbenchRef.current?.scrollTo({ top: 0 });
  }, [expandedCategory, selectedSourceId]);

  useEffect(() => {
    if (!marketSearch.trim()) return;
    setVisibleCount(EXPANDED_PAGE_SIZE);
    setLoadMoreError(null);
    setRemotePaused(false);
    emptyRemoteStreakRef.current = 0;
    lastCursorRequestedRef.current = null;
    prevActiveCountRef.current = 0;
  }, [marketSearch]);

  // Reset empty-remote streak whenever new items appear in the active list
  useEffect(() => {
    if (activeFlatItems.length > prevActiveCountRef.current) {
      emptyRemoteStreakRef.current = 0;
      setRemotePaused(false);
    }
    prevActiveCountRef.current = activeFlatItems.length;
  }, [activeFlatItems.length]);

  const visibleFlatItems = useMemo(
    () => activeFlatItems.slice(0, visibleCount),
    [activeFlatItems, visibleCount]
  );

  const hasMoreLocalItems = visibleCount < activeFlatItems.length;
  const hasMoreRemoteItems = Boolean(paginatedSource?.hasMore && paginatedSource?.nextCursor);

  const loadNextChunk = useCallback(
    async (forceManual = false) => {
      if (!isInfiniteListMode) return;
      if (visibleCount < activeFlatItems.length) {
        const now = Date.now();
        if (!forceManual && now - lastLocalAdvanceTsRef.current < 80) return;
        lastLocalAdvanceTsRef.current = now;
        setVisibleCount((prev) => prev + EXPANDED_PAGE_SIZE);
        return;
      }
      if (!paginatedSource || !paginatedSource.nextCursor || !onLoadMoreCatalog) return;
      if (!forceManual && (remotePaused || loadMoreError)) return;
      if (loadingMoreRef.current) return;

      const queryStr = marketSearch.trim();
      const cursorKey = `${paginatedSource.id}:${paginatedSource.nextCursor}:${queryStr}`;
      if (!forceManual && lastCursorRequestedRef.current === cursorKey) return;

      loadingMoreRef.current = true;
      lastCursorRequestedRef.current = cursorKey;
      setLoadingMore(true);
      setLoadMoreError(null);

      try {
        const res = await onLoadMoreCatalog(paginatedSource.id, paginatedSource.nextCursor, queryStr || undefined);
        if (!res.ok) {
          setLoadMoreError(res.error || "加载更多插件失败");
          return;
        }
        const q = queryStr.toLowerCase();
        const newlyMatched = res.items.filter((item) => {
          if (engineFilterOnlyCurrent && !matchesEngineScope(item.engineScope, activeProviderId)) return false;
          if (expandedCategory && expandedCategory !== HOT_CATEGORY_TITLE) {
            const cat =
              selectedSourceId === "all"
                ? normalizeUnifiedCategory(item.category)
                : (item.category || "其他工具").trim();
            if (cat !== expandedCategory) return false;
          }
          return matchesMarketQuery(item, q);
        }).length;

        if (newlyMatched > 0) {
          emptyRemoteStreakRef.current = 0;
          setRemotePaused(false);
          setVisibleCount((prev) => Math.max(prev + EXPANDED_PAGE_SIZE, activeFlatItems.length + newlyMatched));
        } else if (expandedCategory && expandedCategory !== HOT_CATEGORY_TITLE && res.hasMore) {
          emptyRemoteStreakRef.current += 1;
          if (emptyRemoteStreakRef.current >= 2) {
            setRemotePaused(true);
          }
        }
      } catch (err) {
        setLoadMoreError(err instanceof Error ? err.message : String(err));
      } finally {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    },
    [
      isInfiniteListMode,
      visibleCount,
      activeFlatItems.length,
      paginatedSource,
      onLoadMoreCatalog,
      remotePaused,
      loadMoreError,
      marketSearch,
      engineFilterOnlyCurrent,
      activeProviderId,
      expandedCategory,
      selectedSourceId,
      matchesMarketQuery,
    ]
  );

  loadNextChunkRef.current = loadNextChunk;

  // Automatic scroll-triggered infinite loading via stable IntersectionObserver (created once per view)
  useEffect(() => {
    if (!isInfiniteListMode) return;
    const root = workbenchRef.current;
    const sentinel = sentinelRef.current;
    if (!root || !sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadNextChunkRef.current(false);
        }
      },
      { root, rootMargin: "140px 0px", threshold: 0 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [isInfiniteListMode, expandedCategory, selectedSourceId]);

  const activeSourceError = useMemo(() => {
    if (selectedSourceId === "all") return null;
    return availableSources.find((s) => s.id === selectedSourceId)?.error ?? null;
  }, [availableSources, selectedSourceId]);

  // Filtered skills for Mode 2 (`技能`)
  const groupedSkills = useMemo(() => {
    const q = skillSearch.trim().toLowerCase();
    const list = skills.filter(
      (s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
    );
    return [
      { title: "插件内置技能", items: list.filter((s) => s.scope === "plugin") },
      { title: "本机全局技能（~/.agents/skills）", items: list.filter((s) => s.scope === "global") },
      { title: "当前项目技能（.agents/skills）", items: list.filter((s) => s.scope === "project") },
    ].filter((g) => g.items.length > 0);
  }, [skills, skillSearch]);

  // Shared top-right toolbar (used on both Market Home & Expanded Category View, 1:1 to Codex)
  function renderMarketplaceToolbar() {
    return (
      <div className="vl-mp-header-actions">
        <div className="vl-mp-search">
          <Search size={14} />
          <input
            type="text"
            value={marketSearch}
            onChange={(e) => handleMarketSearchChange(e.target.value)}
            placeholder={expandedCategory ? `搜索「${expandedCategory}」` : "搜索插件"}
            aria-label="搜索插件"
          />
          {marketSearch && (
            <button type="button" className="vl-input-clear" onClick={() => setMarketSearch("")}>
              <X size={12} />
            </button>
          )}
        </div>

        <button
          type="button"
          className="vl-icon-button"
          title="刷新全部市场目录"
          aria-label="刷新插件市场"
          disabled={loadingCatalog}
          onClick={() => void onRefreshCatalog(true, marketSearch.trim() || undefined)}
        >
          <RefreshCw size={15} className={loadingCatalog ? "spin" : undefined} />
        </button>

        <button
          type="button"
          className="vl-icon-button"
          title="管理市场源与刷新状态"
          aria-label="管理市场源"
          onClick={() => void handleOpenSourceManager()}
        >
          <Settings2 size={15} />
        </button>

        <ActionMenu
          trigger={
            <button type="button" className="vl-mp-add-btn">
              <span>添加</span>
              <ChevronDown size={13} />
            </button>
          }
        >
          {(close) => (
            <>
              <button
                type="button"
                className="vl-dropdown-item"
                role="menuitem"
                onClick={() => {
                  close();
                  void handleImportLocalPlugin();
                }}
              >
                <FolderPlus size={14} />
                <span>导入本地插件 / 技能文件夹</span>
              </button>
              <button
                type="button"
                className="vl-dropdown-item"
                role="menuitem"
                onClick={() => {
                  close();
                  void handleOpenSourceManager();
                }}
              >
                <Globe size={14} />
                <span>添加自定义市场源 (marketplace.json)</span>
              </button>
              <div className="vl-dropdown-sep" />
              <button
                type="button"
                className="vl-dropdown-item"
                role="menuitem"
                onClick={() => {
                  close();
                  setMcpModalOpen(true);
                }}
              >
                <Plug size={14} />
                <span>新增 MCP 服务 (Remote / Stdio)</span>
              </button>
              <button
                type="button"
                className="vl-dropdown-item"
                role="menuitem"
                onClick={() => {
                  close();
                  setCliModalOpen(true);
                }}
              >
                <Terminal size={14} />
                <span>登记本机 CLI 工具</span>
              </button>
            </>
          )}
        </ActionMenu>
      </div>
    );
  }

  // Shared 2-column plugin card renderer
  function renderPluginCard(item: MarketplacePluginItem) {
    const installing = Boolean(installingIds[item.id]);
    const installedMatch = installedEntries.find(
      (e) =>
        e.marketplaceItem?.id === item.id ||
        (item.installedMcpId && e.mcpServer?.id === item.installedMcpId) ||
        (item.installedPluginId && e.manifest?.id === item.installedPluginId)
    );
    const isInstalled = Boolean(item.installed || installedMatch);
    const detailTargetKey = installedMatch ? installedMatch.key : item.id;

    return (
      <div
        key={item.id}
        className="vl-mp-card"
        role="button"
        tabIndex={0}
        onClick={() => onSelectView({ kind: "detail", itemKey: detailTargetKey })}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectView({ kind: "detail", itemKey: detailTargetKey });
          }
        }}
      >
        <PluginAvatar
          name={item.displayName}
          brandColor={item.brandColor}
          logoUrl={item.logoUrl}
          size={38}
        />

        <div className="vl-mp-card-body">
          <div className="vl-mp-card-title-row">
            <span className="vl-mp-card-title">{item.displayName}</span>
            {item.engineScope !== "all" && (
              <span className="vl-mp-scope-tag">{engineScopeLabel(item.engineScope)}</span>
            )}
          </div>
          <p className="vl-mp-card-desc">{item.shortDescription}</p>
        </div>

        <div className="vl-mp-card-action" onClick={(e) => e.stopPropagation()}>
          {isInstalled ? (
            <button
              type="button"
              className="vl-mp-card-icon-btn installed"
              title="已安装，点击查看详情与配置"
              aria-label={`查看 ${item.displayName} 详情`}
              onClick={() => onSelectView({ kind: "detail", itemKey: detailTargetKey })}
            >
              <MoreHorizontal size={16} />
            </button>
          ) : (
            <button
              type="button"
              className="vl-mp-card-icon-btn"
              title={`一键安装 ${item.displayName}`}
              aria-label={`安装 ${item.displayName}`}
              disabled={installing}
              onClick={() => void handleInstallMarketItem(item, true)}
            >
              {installing ? <Loader2 size={15} className="spin" /> : <Plus size={16} />}
            </button>
          )}
        </div>
      </div>
    );
  }

  // Helper to resolve primary button state on Detail page
  function renderDetailPrimaryAction() {
    if (!activeDetail) return null;
    if (activeDetail.kind === "market") {
      const item = activeDetail.market;
      const busy = Boolean(installingIds[item.id]);
      return (
        <button
          type="button"
          className="vl-mp-primary-btn"
          disabled={busy}
          onClick={() => void handleInstallMarketItem(item, true)}
        >
          {busy ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}
          <span>{busy ? "安装中…" : "安装"}</span>
        </button>
      );
    }

    const entry = activeDetail.entry;
    const probe = authProbes[entry.key];
    const effectiveState: PluginAuthState = !entry.enabled ? "disabled" : probe?.state ?? entry.authState;
    const isChecking = checkingAuthKey === entry.key;
    const isLogging = loggingInKey === entry.key;

    if (!entry.enabled) {
      return (
        <button
          type="button"
          className="vl-mp-primary-btn"
          onClick={() => void handleToggleEnabled(entry, true)}
        >
          <span>重新启用</span>
        </button>
      );
    }

    if (effectiveState === "needs_login") {
      return (
        <div className="vl-mp-action-cluster">
          <button
            type="button"
            className="vl-mp-primary-btn"
            disabled={isLogging}
            onClick={() => void handleOpenLogin(entry, false)}
          >
            {isLogging ? <Loader2 size={14} className="spin" /> : <LogIn size={14} />}
            <span>{isLogging ? "等待登录…" : "登录"}</span>
          </button>
          <button
            type="button"
            className="vl-mp-secondary-btn"
            title="如内置窗口被账号服务商限制，可改用系统默认浏览器完成登录，Veloom 仍会自动监测接续"
            onClick={() => void handleOpenLogin(entry, true)}
          >
            <ExternalLink size={13} />
            <span>浏览器打开</span>
          </button>
        </div>
      );
    }

    if (effectiveState === "needs_config" || effectiveState === "error") {
      return (
        <button
          type="button"
          className="vl-mp-primary-btn"
          onClick={() => setConfigOpen((v) => !v)}
        >
          <SlidersHorizontal size={14} />
          <span>配置</span>
        </button>
      );
    }

    return (
      <button
        type="button"
        className="vl-mp-ready-btn"
        disabled={isChecking}
        title="点击重新探测连接与授权状态"
        onClick={() => void runAuthProbe(entry)}
      >
        {isChecking ? <Loader2 size={14} className="spin" /> : <CheckCircle2 size={14} />}
        <span>{isChecking ? "检测中…" : "已就绪"}</span>
      </button>
    );
  }

  return (
    <div
      className="vl-plugins-workbench"
      ref={workbenchRef}
      onScroll={(e) => {
        if (!isInfiniteListMode) return;
        const el = e.currentTarget;
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 180) {
          void loadNextChunkRef.current(false);
        }
      }}
    >
      {notice && (
        <div className={`vl-plugins-toast ${notice.kind === "error" ? "is-error" : ""}`} role="status">
          <span>{notice.text}</span>
          <button type="button" className="vl-input-clear" onClick={() => setNotice(null)}>
            <X size={13} />
          </button>
        </div>
      )}

      {/* =========================================================
          MODE 1: MARKETPLACE (Home Top-6 per Category -> Expanded Category Infinite Scroll)
          ========================================================= */}
      {activeView.kind === "marketplace" && (
        <div className="vl-plugins-container">
          {expandedCategory ? (
            <>
              {/* Expanded Category View (1:1 Codex Screenshot: 插件 > 热门) */}
              <nav className="vl-detail-breadcrumb" aria-label="返回插件市场">
                <button
                  type="button"
                  className="vl-breadcrumb-link"
                  onClick={() => {
                    setMarketSearch("");
                    onSelectView({ kind: "marketplace", category: null });
                  }}
                >
                  ← 返回插件市场
                </button>
              </nav>

              <header className="vl-mp-header vl-mp-category-header">
                <div className="vl-mp-header-left">
                  <h1>{expandedCategory}</h1>
                  <p>{categorySubtitle(expandedCategory)}</p>
                </div>
                {renderMarketplaceToolbar()}
              </header>

              {visibleFlatItems.length === 0 && !loadingMore ? (
                <div className="vl-mp-empty">
                  <Blocks size={22} />
                  <span>
                    {marketSearch.trim()
                      ? `在「${expandedCategory}」中未找到匹配「${marketSearch.trim()}」的插件`
                      : "当前分类下暂无可展示的插件"}
                  </span>
                  {marketSearch.trim() && (
                    <button
                      type="button"
                      className="vl-mp-secondary-btn"
                      onClick={() => onSelectView({ kind: "marketplace", category: null })}
                    >
                      在全部市场中搜索
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <div className="vl-mp-grid">{visibleFlatItems.map((item) => renderPluginCard(item))}</div>

                  <div ref={sentinelRef} className="vl-mp-scroll-sentinel" aria-live="polite">
                    {loadingMore ? (
                      <span className="vl-mp-scroll-status">
                        <Loader2 size={14} className="spin" />
                        <span>正在自动加载更多插件…</span>
                      </span>
                    ) : loadMoreError ? (
                      <span className="vl-mp-scroll-status is-error">
                        <AlertCircle size={14} />
                        <span>{loadMoreError}</span>
                        <button
                          type="button"
                          className="vl-inline-link"
                          onClick={() => void loadNextChunk(true)}
                        >
                          重试
                        </button>
                      </span>
                    ) : remotePaused && hasMoreRemoteItems ? (
                      <span className="vl-mp-scroll-status">
                        <span>
                          已展示 {activeFlatItems.length} 个插件（已扫描 {paginatedSource?.count ?? 0} 项远程目录）
                        </span>
                        <button
                          type="button"
                          className="vl-inline-link"
                          onClick={() => {
                            emptyRemoteStreakRef.current = 0;
                            setRemotePaused(false);
                            void loadNextChunk(true);
                          }}
                        >
                          继续向后扫描
                        </button>
                      </span>
                    ) : hasMoreLocalItems || hasMoreRemoteItems ? (
                      <span className="vl-mp-scroll-hint">向下滚动自动加载更多…</span>
                    ) : (
                      <span className="vl-mp-scroll-end">已展示全部 {activeFlatItems.length} 个插件</span>
                    )}
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              {/* Marketplace Home View: Clean Category Sections with Top-6 by Popularity */}
              <header className="vl-mp-header">
                <div className="vl-mp-header-left">
                  <h1>插件</h1>
                  <p>连接开放标准与官方引擎插件，为脉络巡检与草稿回发扩展能力</p>
                </div>
                {renderMarketplaceToolbar()}
              </header>

              {/* Market Switcher Capsule Row (exact Codex "公开" pill slot!) */}
              <div className="vl-mp-pill-bar">
                <div className="vl-mp-source-pills" role="tablist" aria-label="市场来源切换">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selectedSourceId === "all"}
                    className={`vl-mp-pill ${selectedSourceId === "all" ? "active" : ""}`}
                    onClick={() => setSelectedSourceId("all")}
                  >
                    全部
                  </button>
                  {availableSources.map((src) => (
                    <button
                      key={src.id}
                      type="button"
                      role="tab"
                      aria-selected={selectedSourceId === src.id}
                      className={`vl-mp-pill ${selectedSourceId === src.id ? "active" : ""}`}
                      onClick={() => setSelectedSourceId(src.id)}
                    >
                      <span>{src.kind === "antigravity" ? `${src.name}（已装）` : src.name}</span>
                      {src.count > 0 && (
                        <span className="vl-mp-pill-count">
                          {src.count}
                          {src.hasMore ? "+" : ""}
                        </span>
                      )}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  className={`vl-mp-engine-toggle ${engineFilterOnlyCurrent ? "active" : ""}`}
                  title="按当前所选引擎过滤不兼容的厂商专属插件"
                  onClick={() => onToggleEngineFilter(!engineFilterOnlyCurrent)}
                >
                  {engineFilterOnlyCurrent ? `仅看 ${activeEngineLabel} 可用` : "全部引擎"}
                </button>
              </div>

              {activeSourceError && (
                <div className="vl-mp-source-hint">
                  <AlertCircle size={14} />
                  <span>{activeSourceError}</span>
                </div>
              )}

              {selectedSourceId === "antigravity" && (
                <div className="vl-mp-agy-banner">
                  <div className="vl-mp-agy-banner-text">
                    <strong>Antigravity CLI（`agy`）目前仅开放已装插件列表与按标识安装</strong>
                    <span>
                      官方 CLI 暂未暴露全量远程目录查询接口；可在此直接输入官方标识、Git 仓库或本地目录调用 `agy
                      plugin install` 安装。
                    </span>
                  </div>
                  <form
                    className="vl-mp-agy-install-form"
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const target = agyInstallTarget.trim();
                      if (!target || installingAgyTarget) return;
                      setInstallingAgyTarget(true);
                      try {
                        const res = await window.veloom.extensions.installMarketplaceItem({
                          id: `agy:manual:${target}`,
                          name: target,
                          displayName: target,
                          shortDescription: "Antigravity 插件",
                          category: "Antigravity 插件",
                          sourceId: "antigravity",
                          sourceName: "Antigravity",
                          sourceKind: "antigravity",
                          engineScope: "antigravity",
                          capabilities: ["skill"],
                          installed: false,
                          installSpec: { kind: "agy_plugin", target },
                        });
                        if (!res.ok) {
                          showNotice(`安装 Antigravity 插件失败：${res.error || "未知错误"}`, "error");
                          return;
                        }
                        setAgyInstallTarget("");
                        await onReloadExtensions();
                        await onRefreshCatalog(true);
                        showNotice(`已通过 agy CLI 安装「${target}」。`);
                      } finally {
                        setInstallingAgyTarget(false);
                      }
                    }}
                  >
                    <input
                      type="text"
                      value={agyInstallTarget}
                      onChange={(e) => setAgyInstallTarget(e.target.value)}
                      placeholder="如 plugin@marketplace 或本地/Git 路径"
                    />
                    <button
                      type="submit"
                      className="vl-mp-primary-btn"
                      disabled={installingAgyTarget || !agyInstallTarget.trim()}
                    >
                      {installingAgyTarget ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
                      <span>安装</span>
                    </button>
                  </form>
                </div>
              )}

              {loadingCatalog && baseMarketItems.length === 0 ? (
                <div className="vl-mp-empty">
                  <Loader2 size={20} className="spin" />
                  <span>正在拉取开放注册中心与已装官方 CLI 插件目录…</span>
                </div>
              ) : marketSearch.trim() ? (
                visibleFlatItems.length === 0 ? (
                  <div className="vl-mp-empty">
                    <Blocks size={22} />
                    <span>未找到匹配「{marketSearch.trim()}」的插件</span>
                  </div>
                ) : (
                  <section className="vl-mp-section">
                    <h2 className="vl-mp-section-title">
                      <span>搜索结果</span>
                      <span className="vl-mp-section-count">{activeFlatItems.length}</span>
                    </h2>
                    <div className="vl-mp-grid">{visibleFlatItems.map((item) => renderPluginCard(item))}</div>
                    <div ref={sentinelRef} className="vl-mp-scroll-sentinel" aria-live="polite">
                      {loadingMore ? (
                        <span className="vl-mp-scroll-status">
                          <Loader2 size={14} className="spin" />
                          <span>正在加载更多匹配插件…</span>
                        </span>
                      ) : hasMoreLocalItems || hasMoreRemoteItems ? (
                        <span className="vl-mp-scroll-hint">向下滚动自动加载更多…</span>
                      ) : (
                        <span className="vl-mp-scroll-end">已展示全部 {activeFlatItems.length} 个匹配插件</span>
                      )}
                    </div>
                  </section>
                )
              ) : allMarketSections.length === 0 ? (
                <div className="vl-mp-empty">
                  <Blocks size={22} />
                  <span>当前筛选条件下没有匹配的插件</span>
                </div>
              ) : (
                <div className="vl-mp-sections">
                  {allMarketSections.map((sec) => {
                    const topSix = sec.items.slice(0, HOME_SECTION_TOP_LIMIT);
                    return (
                      <section className="vl-mp-section" key={sec.id}>
                        <h2 className="vl-mp-section-heading">
                          <button
                            type="button"
                            className="vl-mp-section-btn"
                            aria-label={`展开分类 ${sec.title}`}
                            onClick={() => {
                              setMarketSearch("");
                              onSelectView({ kind: "marketplace", category: sec.title });
                            }}
                          >
                            <span>{sec.title}</span>
                            <ChevronRight size={15} className="vl-mp-section-chevron" />
                          </button>
                        </h2>

                        <div className="vl-mp-grid">{topSix.map((item) => renderPluginCard(item))}</div>
                      </section>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* =========================================================
          MODE 2: SKILLS DIRECTORY
          ========================================================= */}
      {activeView.kind === "skills" && (
        <div className="vl-plugins-container">
          <header className="vl-mp-header">
            <div className="vl-mp-header-left">
              <h1>技能</h1>
              <p>已激活的开放标准 SKILL.md 技能目录，跨引擎自动按需装载到当前会话</p>
            </div>
            <div className="vl-mp-header-actions">
              <div className="vl-mp-search">
                <Search size={14} />
                <input
                  type="text"
                  value={skillSearch}
                  onChange={(e) => setSkillSearch(e.target.value)}
                  placeholder="搜索技能"
                />
              </div>
              <button
                type="button"
                className="vl-mp-add-btn"
                onClick={async () => {
                  const res = await window.veloom.extensions.importSkillFolder();
                  if (res.ok) {
                    await onReloadExtensions();
                    showNotice("已导入本地技能目录。");
                  } else if (res.error) {
                    showNotice(res.error, "error");
                  }
                }}
              >
                <FolderPlus size={14} />
                <span>导入技能</span>
              </button>
            </div>
          </header>

          {groupedSkills.length === 0 ? (
            <div className="vl-mp-empty">
              <Sparkles size={22} />
              <span>{skillSearch ? "未匹配到相关技能" : "尚未发现任何本地或插件技能"}</span>
            </div>
          ) : (
            <div className="vl-mp-sections">
              {groupedSkills.map((group) => (
                <section className="vl-mp-section" key={group.title}>
                  <h2 className="vl-mp-section-title">
                    <span>{group.title}</span>
                    <span className="vl-mp-section-count">{group.items.length}</span>
                  </h2>
                  <div className="vl-detail-skills-list">
                    {group.items.map((skill) => (
                      <div className="vl-detail-skill-row" key={skill.path}>
                        <span className="vl-skill-cube-badge">
                          <Sparkles size={13} />
                        </span>
                        <div className="vl-detail-skill-body">
                          <div className="vl-detail-skill-name">{skill.name}</div>
                          <div className="vl-detail-skill-desc">{skill.description || "标准 SKILL.md 能力规范"}</div>
                        </div>
                        <button
                          type="button"
                          className="vl-mp-card-icon-btn"
                          title="在 Finder 中显示 SKILL.md"
                          onClick={() => void window.veloom.extensions.revealExtensionPath(skill.path)}
                        >
                          <FolderOpen size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      )}

      {/* =========================================================
          MODE 3: PLUGIN DETAIL VIEW (1:1 Codex Screenshot 1!)
          ========================================================= */}
      {activeView.kind === "detail" && activeDetail && (
        <div className="vl-plugins-container vl-plugin-detail-container">
          {(() => {
            const isInstalled = activeDetail.kind === "installed";
            const entry = activeDetail.entry;
            const market = activeDetail.market;
            const displayName = entry?.displayName ?? market?.displayName ?? "";
            const shortDesc = entry?.shortDescription ?? market?.shortDescription ?? "";
            const longDesc = entry?.longDescription ?? market?.longDescription ?? shortDesc;
            const brandColor = entry?.brandColor ?? market?.brandColor;
            const logoUrl = entry?.logoUrl ?? market?.logoUrl;
            const engineScope = entry?.engineScope ?? market?.engineScope ?? "all";
            const sourceName = entry?.sourceName ?? market?.sourceName ?? "";
            const developer = entry?.developer ?? market?.developer ?? "社区 / 官方";
            const category = entry?.category ?? market?.category ?? "插件";
            const version = entry?.version ?? market?.version;
            const capabilityLabels = entry?.capabilityLabels ?? market?.capabilityLabels;
            const defaultPrompts = entry?.defaultPrompts ?? market?.defaultPrompts ?? [];
            const detailSkills = entry?.skills ?? market?.skills ?? [];
            const visibleSkills = showAllSkills ? detailSkills : detailSkills.slice(0, 5);
            const remainingSkills = Math.max(0, detailSkills.length - visibleSkills.length);
            const installPath = entry?.installPath ?? market?.installPath;
            const homepageUrl = entry?.homepageUrl ?? market?.homepageUrl;
            const activeProbe = entry ? authProbes[entry.key] : undefined;
            const endpointLabel =
              entry?.mcpServer?.url ??
              (market?.installSpec.kind === "mcp_http" ? market.installSpec.url : undefined) ??
              entry?.mcpServer?.command ??
              entry?.manifest?.cli?.command ??
              installPath;

            return (
              <>
                {/* Back Bar (avoiding duplicate breadcrumb with window chrome) */}
                <nav className="vl-detail-breadcrumb" aria-label="返回插件市场">
                  <button
                    type="button"
                    className="vl-breadcrumb-link"
                    onClick={() => onSelectView({ kind: "marketplace" })}
                  >
                    ← 返回插件市场
                  </button>
                </nav>

                {/* Hero Row with In-Place Primary Action State Machine */}
                <header className="vl-detail-hero">
                  <div className="vl-detail-hero-left">
                    <PluginAvatar name={displayName} brandColor={brandColor} logoUrl={logoUrl} size={52} />
                    <div className="vl-detail-hero-meta">
                      <div className="vl-detail-title-row">
                        <h1>{displayName}</h1>
                        <span className={`vl-detail-scope-pill ${engineScope === "all" ? "universal" : "scoped"}`}>
                          {engineScopeLabel(engineScope)}
                        </span>
                      </div>
                      <p>{shortDesc}</p>
                    </div>
                  </div>

                  <div className="vl-detail-hero-actions">
                    {renderDetailPrimaryAction()}

                    {isInstalled && entry && (
                      <ActionMenu
                        trigger={
                          <button type="button" className="vl-icon-button" aria-label="更多操作" title="更多操作">
                            <MoreHorizontal size={16} />
                          </button>
                        }
                      >
                        {(close) => (
                          <>
                            {(entry.manifest || entry.mcpServer || entry.sourceKind === "antigravity") && (
                              <button
                                type="button"
                                className="vl-dropdown-item"
                                role="menuitem"
                                onClick={() => {
                                  close();
                                  void handleToggleEnabled(entry, !entry.enabled);
                                }}
                              >
                                <Check size={14} />
                                <span>{entry.enabled ? "停用插件" : "启用插件"}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="vl-dropdown-item"
                              role="menuitem"
                              onClick={() => {
                                close();
                                void runAuthProbe(entry);
                              }}
                            >
                              <RefreshCw size={14} />
                              <span>重新检测状态</span>
                            </button>
                            {(entry.mcpServer ||
                              entry.manifest?.id === "veloom.connector.dingtalk" ||
                              entry.manifest?.cli) && (
                              <button
                                type="button"
                                className="vl-dropdown-item"
                                role="menuitem"
                                onClick={() => {
                                  close();
                                  setConfigOpen((v) => !v);
                                }}
                              >
                                <SlidersHorizontal size={14} />
                                <span>{configOpen ? "收起配置面板" : "编辑配置"}</span>
                              </button>
                            )}
                            {entry.mcpServer?.hasAuthToken && (
                              <button
                                type="button"
                                className="vl-dropdown-item"
                                role="menuitem"
                                onClick={async () => {
                                  close();
                                  await window.veloom.extensions.clearMcpAuthToken(entry.mcpServer!.id);
                                  await onReloadExtensions();
                                  await runAuthProbe(entry);
                                  showNotice(`已清除「${entry.displayName}」的授权令牌。`);
                                }}
                              >
                                <KeyRound size={14} />
                                <span>清除已保存登录令牌</span>
                              </button>
                            )}
                            {installPath && (
                              <button
                                type="button"
                                className="vl-dropdown-item"
                                role="menuitem"
                                onClick={() => {
                                  close();
                                  void window.veloom.extensions.revealExtensionPath(installPath);
                                }}
                              >
                                <FolderOpen size={14} />
                                <span>在 Finder 中显示</span>
                              </button>
                            )}
                            {!entry.manifest?.bundled && (
                              <>
                                <div className="vl-dropdown-sep" />
                                <button
                                  type="button"
                                  className="vl-dropdown-item danger"
                                  role="menuitem"
                                  onClick={() => {
                                    close();
                                    void handleUninstall(entry);
                                  }}
                                >
                                  <Trash2 size={14} />
                                  <span>卸载插件</span>
                                </button>
                              </>
                            )}
                          </>
                        )}
                      </ActionMenu>
                    )}
                  </div>
                </header>

                {/* Live Auth/Continuation Status Banner */}
                {activeProbe?.detail && (
                  <div
                    className={`vl-detail-status-strip ${
                      activeProbe.state === "ready"
                        ? "is-ready"
                        : activeProbe.state === "error"
                          ? "is-error"
                          : "is-warn"
                    }`}
                  >
                    {activeProbe.state === "ready" ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
                    <span>
                      {activeProbe.accountLabel ? `${activeProbe.accountLabel} · ` : ""}
                      {activeProbe.detail}
                    </span>
                  </div>
                )}

                {/* Built-in Context Loom quick entry */}
                {entry?.manifest?.id === "veloom.context-loom" && (
                  <div className="vl-detail-config-card">
                    <div className="vl-detail-config-row">
                      <div>
                        <strong>脉络神经记忆库</strong>
                        <p>当前作为 Veloom 核心大脑持续运行，支持 L3/L2/L1 多套记忆与 AI 驱动整理。</p>
                      </div>
                      <button type="button" className="vl-mp-secondary-btn" onClick={onOpenLoom}>
                        <Layers size={14} />
                        <span>打开脉络</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Inline Configuration Panel (MCP / DingTalk / Local CLI) */}
                {isInstalled && entry && configOpen && (
                  <div className="vl-detail-config-card">
                    {entry.mcpServer && (
                      <div className="vl-detail-config-form">
                        <h3>MCP 连接配置</h3>
                        {entry.mcpServer.transport === "http" ? (
                          <>
                            <label className="vl-field">
                              <span>Remote MCP URL</span>
                              <input
                                type="url"
                                value={inlineMcpUrl}
                                onChange={(e) => setInlineMcpUrl(e.target.value)}
                                placeholder="https://mcp.example.com/mcp"
                              />
                            </label>
                            <label className="vl-field">
                              <span>自定义请求头（可选，每行 Header: Value，钥匙串加密保存）</span>
                              <textarea
                                rows={2}
                                value={inlineMcpHeaders}
                                onChange={(e) => setInlineMcpHeaders(e.target.value)}
                                placeholder="Authorization: Bearer your-token"
                              />
                            </label>
                          </>
                        ) : (
                          <>
                            <label className="vl-field">
                              <span>启动命令</span>
                              <input
                                type="text"
                                value={inlineMcpCommand}
                                onChange={(e) => setInlineMcpCommand(e.target.value)}
                                placeholder="npx"
                              />
                            </label>
                            <label className="vl-field">
                              <span>参数（空格分隔）</span>
                              <input
                                type="text"
                                value={inlineMcpArgs}
                                onChange={(e) => setInlineMcpArgs(e.target.value)}
                                placeholder="-y @modelcontextprotocol/server-filesystem"
                              />
                            </label>
                            <label className="vl-field">
                              <span>环境变量（每行 KEY=VALUE，钥匙串加密保存）</span>
                              <textarea
                                rows={3}
                                value={inlineMcpEnv}
                                onChange={(e) => setInlineMcpEnv(e.target.value)}
                                placeholder="API_KEY=..."
                              />
                            </label>
                          </>
                        )}
                        <div className="vl-detail-config-actions">
                          <button
                            type="button"
                            className="vl-mp-primary-btn"
                            onClick={() => void handleSaveInlineMcp(entry)}
                          >
                            保存配置
                          </button>
                          <button
                            type="button"
                            className="vl-mp-secondary-btn"
                            disabled={testingMcpId === entry.mcpServer.id}
                            onClick={() => void handleTestInlineMcp(entry.mcpServer!.id)}
                          >
                            {testingMcpId === entry.mcpServer.id ? (
                              <Loader2 size={13} className="spin" />
                            ) : (
                              <RefreshCw size={13} />
                            )}
                            <span>测试连接</span>
                          </button>
                        </div>
                        {mcpTestResult && (
                          <div className={`vl-detail-test-out ${mcpTestResult.ok ? "ok" : "err"}`}>
                            {mcpTestResult.ok
                              ? `连接成功（${mcpTestResult.latencyMs}ms），发现 ${mcpTestResult.tools.length} 个工具：${mcpTestResult.tools
                                  .slice(0, 6)
                                  .map((t) => t.name)
                                  .join("、")}`
                              : `连接失败：${mcpTestResult.error || "未知错误"}`}
                          </div>
                        )}
                      </div>
                    )}

                    {entry.manifest?.id === "veloom.connector.dingtalk" && (
                      <div className="vl-detail-config-form">
                        <h3>钉钉官方 CLI（dws）配置与定时巡检</h3>
                        <label className="vl-field">
                          <span>dws 可执行路径 / 命令</span>
                          <div className="vl-field-inline">
                            <input
                              type="text"
                              value={dingtalkCliDraft}
                              onChange={(e) => setDingtalkCliDraft(e.target.value)}
                              placeholder="dws"
                            />
                            <button
                              type="button"
                              className="vl-mp-secondary-btn"
                              disabled={savingDingtalk}
                              onClick={() => void handleSaveDingtalkConfig()}
                            >
                              保存并探测
                            </button>
                          </div>
                        </label>
                        <div className="vl-detail-config-divider" />
                        <div className="vl-detail-config-grid">
                          <label className="vl-field">
                            <span>沉淀目标脉络</span>
                            <select value={dingtalkLoomId} onChange={(e) => setDingtalkLoomId(e.target.value)}>
                              <option value="">请选择脉络</option>
                              {(dingtalkRegistry?.looms ?? []).map((l) => (
                                <option key={l.id} value={l.id}>
                                  {l.name}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="vl-field">
                            <span>整理模型（直连 API）</span>
                            <select
                              value={dingtalkProvider}
                              onChange={(e) => setDingtalkProvider(e.target.value as ProviderId | "")}
                            >
                              <option value="">自动选择首个已启用 API</option>
                              {providers
                                .filter((p) => p.kind === "api" && p.ready)
                                .map((p) => (
                                  <option key={p.id} value={p.id}>
                                    {p.label}
                                  </option>
                                ))}
                            </select>
                          </label>
                        </div>
                        <label className="vl-field">
                          <span>授权巡检的群 ID（可选，逗号分隔）</span>
                          <input
                            type="text"
                            value={dingtalkGroupId}
                            onChange={(e) => setDingtalkGroupId(e.target.value)}
                            placeholder="留空则仅采集待办、听记与个人动态"
                          />
                        </label>
                        <div className="vl-detail-config-actions">
                          <button
                            type="button"
                            className="vl-mp-primary-btn"
                            disabled={savingDingtalk}
                            onClick={() => void handleCreateDingtalkSchedule()}
                          >
                            <CalendarPlus size={14} />
                            <span>一键创建钉钉定时巡检任务</span>
                          </button>
                          <button type="button" className="vl-mp-secondary-btn" onClick={onJumpToSchedules}>
                            前往定时任务
                          </button>
                        </div>
                      </div>
                    )}

                    {entry.manifest?.cli && entry.manifest.id !== "veloom.connector.dingtalk" && (
                      <div className="vl-detail-config-form">
                        <h3>本机 CLI 插件配置</h3>
                        <div className="vl-detail-config-grid">
                          <label className="vl-field">
                            <span>CLI 命令</span>
                            <input
                              type="text"
                              value={cliEditCommand}
                              onChange={(e) => setCliEditCommand(e.target.value)}
                            />
                          </label>
                          <label className="vl-field">
                            <span>版本检测参数</span>
                            <input
                              type="text"
                              value={cliEditVersionArgs}
                              onChange={(e) => setCliEditVersionArgs(e.target.value)}
                            />
                          </label>
                        </div>
                        <label className="vl-field">
                          <span>简介</span>
                          <input
                            type="text"
                            value={cliEditDesc}
                            onChange={(e) => setCliEditDesc(e.target.value)}
                          />
                        </label>
                        <label className="vl-field">
                          <span>AI 调用规范说明（可选，留空保持原 SKILL.md）</span>
                          <textarea
                            rows={3}
                            value={cliEditInstructions}
                            onChange={(e) => setCliEditInstructions(e.target.value)}
                            placeholder="填写常用命令示例与安全注意事项…"
                          />
                        </label>
                        <div className="vl-detail-config-actions">
                          <button
                            type="button"
                            className="vl-mp-primary-btn"
                            onClick={async () => {
                              const res = await window.veloom.extensions.createCliPlugin({
                                id: entry.manifest!.id,
                                name: entry.manifest!.name,
                                command: cliEditCommand.trim(),
                                versionArgs: cliEditVersionArgs.trim().split(/\s+/).filter(Boolean),
                                description: cliEditDesc.trim() || entry.manifest!.description,
                                instructions: cliEditInstructions.trim() || undefined,
                              });
                              if (!res.ok) {
                                showNotice(res.error || "保存失败", "error");
                                return;
                              }
                              await onReloadExtensions();
                              showNotice("已保存本机 CLI 插件配置。");
                            }}
                          >
                            保存修改
                          </button>
                          <button
                            type="button"
                            className="vl-mp-secondary-btn"
                            onClick={async () => {
                              const res = await window.veloom.extensions.probeCli(
                                cliEditCommand.trim(),
                                cliEditVersionArgs.trim().split(/\s+/).filter(Boolean)
                              );
                              setCliProbe(res);
                            }}
                          >
                            <Terminal size={13} />
                            <span>探测命令</span>
                          </button>
                        </div>
                        {cliProbe && (
                          <div className={`vl-detail-test-out ${cliProbe.installed ? "ok" : "err"}`}>
                            {cliProbe.installed
                              ? `已找到：${cliProbe.cliPath}${cliProbe.version ? ` (${cliProbe.version})` : ""}`
                              : cliProbe.error || "本机未找到该命令"}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Suggested Prompt Preview Card (exact Screenshot 1 subtle gradient pill!) */}
                {defaultPrompts.length > 0 && (
                  <div className="vl-detail-prompt-banner">
                    <button
                      type="button"
                      className="vl-detail-prompt-pill"
                      onClick={() => onRunPromptInChat(defaultPrompts[0])}
                    >
                      <span className="vl-detail-prompt-tag">{displayName}</span>
                      <span className="vl-detail-prompt-text">{defaultPrompts[0]}</span>
                      <span className="vl-detail-prompt-go">
                        <ArrowRight size={14} />
                      </span>
                    </button>
                  </div>
                )}

                {/* Description Paragraph */}
                <p className="vl-detail-long-desc">{longDesc}</p>

                {/* Skills List Section (1:1 Screenshot 1!) */}
                {detailSkills.length > 0 && (
                  <section className="vl-detail-section">
                    <h2 className="vl-detail-section-title">
                      <span>技能</span>
                      <span className="vl-detail-section-count">{detailSkills.length}</span>
                    </h2>
                    <div className="vl-detail-skills-list">
                      {visibleSkills.map((sk) => (
                        <div className="vl-detail-skill-row" key={`${sk.name}:${sk.path ?? ""}`}>
                          <span className="vl-skill-cube-badge">
                            <Sparkles size={13} />
                          </span>
                          <div className="vl-detail-skill-body">
                            <div className="vl-detail-skill-name">{sk.name}</div>
                            {sk.description && <div className="vl-detail-skill-desc">{sk.description}</div>}
                          </div>
                          {sk.path && (
                            <button
                              type="button"
                              className="vl-mp-card-icon-btn"
                              title="在 Finder 中显示"
                              onClick={() => void window.veloom.extensions.revealExtensionPath(sk.path!)}
                            >
                              <FolderOpen size={14} />
                            </button>
                          )}
                        </div>
                      ))}
                      {remainingSkills > 0 && (
                        <button
                          type="button"
                          className="vl-detail-more-skills"
                          onClick={() => setShowAllSkills(true)}
                        >
                          <Sparkles size={13} />
                          <span>
                            查看 {detailSkills[5]?.name} 等其余 {remainingSkills} 项
                          </span>
                        </button>
                      )}
                    </div>
                  </section>
                )}

                {/* Metadata Information Table (1:1 Screenshot 1!) */}
                <section className="vl-detail-section">
                  <h2 className="vl-detail-section-title">信息</h2>
                  <dl className="vl-detail-info-grid">
                    <dt>适用引擎</dt>
                    <dd>{engineScopeLabel(engineScope)}</dd>
                    {capabilityLabels && capabilityLabels.length > 0 && (
                      <>
                        <dt>功能</dt>
                        <dd>{capabilityLabels.join(", ")}</dd>
                      </>
                    )}
                    <dt>开发者</dt>
                    <dd>{developer}</dd>
                    <dt>类别</dt>
                    <dd>{category}</dd>
                    <dt>来源</dt>
                    <dd>{sourceName}</dd>
                    {version && (
                      <>
                        <dt>版本</dt>
                        <dd className="mono">{version}</dd>
                      </>
                    )}
                    {endpointLabel && (
                      <>
                        <dt>{entry?.mcpServer?.transport === "http" ? "服务端点" : "路径 / 命令"}</dt>
                        <dd className="mono">{endpointLabel}</dd>
                      </>
                    )}
                    {homepageUrl && (
                      <>
                        <dt>主页</dt>
                        <dd>
                          <button
                            type="button"
                            className="vl-inline-link"
                            onClick={() => void window.veloom.files.openExternalUrl(homepageUrl)}
                          >
                            {homepageUrl}
                            <ExternalLink size={12} />
                          </button>
                        </dd>
                      </>
                    )}
                  </dl>
                </section>
              </>
            );
          })()}
        </div>
      )}

      {activeView.kind === "detail" && !activeDetail && (
        <div className="vl-plugins-container">
          <div className="vl-mp-empty">
            <Blocks size={22} />
            <span>未找到该插件，可能已被卸载或移除</span>
            <button
              type="button"
              className="vl-mp-secondary-btn"
              onClick={() => onSelectView({ kind: "marketplace" })}
            >
              返回插件市场
            </button>
          </div>
        </div>
      )}

      {/* =========================================================
          DIALOG 1: MARKETPLACE SOURCE MANAGER (⚙)
          ========================================================= */}
      <Dialog.Root open={sourceManagerOpen} onOpenChange={setSourceManagerOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content vl-mp-dialog">
            <div className="vl-mp-dialog-head">
              <Dialog.Title>管理插件市场源</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="vl-icon-button vl-icon-btn-xs" aria-label="关闭">
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="vl-mp-dialog-desc">
              控制自动聚合的市场目录，并支持添加符合 OpenAI / Anthropic 标准的自定义 marketplace.json 源。
            </Dialog.Description>

            <div className="vl-mp-source-list">
              {sourcesList.map((src) => {
                const st = catalog?.sources.find((s) => s.id === src.id);
                return (
                  <div className="vl-mp-source-row" key={src.id}>
                    <div className="vl-mp-source-meta">
                      <div className="vl-mp-source-name">
                        <span>{src.name}</span>
                        {src.builtin && <span className="vl-mp-scope-tag">内置</span>}
                        {st && !st.available && <span className="vl-mp-scope-tag">本机未安装</span>}
                      </div>
                      <div className="vl-mp-source-sub">
                        {src.url ? src.url : st ? `已发现 ${st.count} 项` : "通过官方 CLI 自动发现"}
                      </div>
                    </div>
                    <div className="vl-mp-source-ops">
                      <Switch.Root
                        className="vl-switch"
                        checked={src.enabled}
                        onCheckedChange={async (checked) => {
                          const next = await window.veloom.extensions.toggleMarketplaceSource(src.id, checked);
                          setSourcesList(next);
                          await onRefreshCatalog(false);
                        }}
                      >
                        <Switch.Thumb className="vl-switch-thumb" />
                      </Switch.Root>
                      {!src.builtin && (
                        <button
                          type="button"
                          className="vl-icon-button vl-icon-btn-xs"
                          title="删除自定义市场源"
                          onClick={async () => {
                            const next = await window.veloom.extensions.removeMarketplaceSource(src.id);
                            setSourcesList(next);
                            await onRefreshCatalog(false);
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <form className="vl-mp-add-source-form" onSubmit={(e) => void handleAddCustomSource(e)}>
              <h4>添加自定义市场源（marketplace.json）</h4>
              <div className="vl-detail-config-grid">
                <input
                  type="text"
                  value={newSourceName}
                  onChange={(e) => setNewSourceName(e.target.value)}
                  placeholder="显示名称（可选，如团队插件库）"
                />
                <input
                  type="text"
                  value={newSourceUrl}
                  onChange={(e) => setNewSourceUrl(e.target.value)}
                  placeholder="https://.../marketplace.json 或本地路径"
                  required
                />
              </div>
              <div className="vl-dialog-footer">
                <button type="submit" className="vl-mp-primary-btn" disabled={addingSource || !newSourceUrl.trim()}>
                  {addingSource ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
                  <span>添加并拉取</span>
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* =========================================================
          DIALOG 2: ADD CUSTOM MCP SERVER
          ========================================================= */}
      <Dialog.Root open={mcpModalOpen} onOpenChange={setMcpModalOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content vl-mp-dialog">
            <div className="vl-mp-dialog-head">
              <Dialog.Title>新增 MCP 服务</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="vl-icon-button vl-icon-btn-xs" aria-label="关闭">
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="vl-mp-dialog-desc">
              支持标准 Remote MCP (Streamable HTTP) 与本机 Stdio 命令，一次配置全引擎共享。
            </Dialog.Description>
            <form className="vl-detail-config-form" onSubmit={(e) => void handleCreateMcpModal(e)}>
              <div className="vl-detail-config-grid">
                <label className="vl-field">
                  <span>服务名称</span>
                  <input
                    type="text"
                    value={newMcpName}
                    onChange={(e) => setNewMcpName(e.target.value)}
                    placeholder="如 github / internal-docs"
                    required
                  />
                </label>
                <label className="vl-field">
                  <span>传输协议</span>
                  <select
                    value={newMcpTransport}
                    onChange={(e) => setNewMcpTransport(e.target.value as "http" | "stdio")}
                  >
                    <option value="http">Remote MCP (HTTP / HTTPS)</option>
                    <option value="stdio">本机进程 (Stdio)</option>
                  </select>
                </label>
              </div>
              {newMcpTransport === "http" ? (
                <>
                  <label className="vl-field">
                    <span>Remote MCP URL</span>
                    <input
                      type="url"
                      value={newMcpUrl}
                      onChange={(e) => setNewMcpUrl(e.target.value)}
                      placeholder="https://mcp.example.com/mcp"
                      required
                    />
                  </label>
                  <label className="vl-field">
                    <span>自定义 Header（可选，每行 Header: Value）</span>
                    <textarea
                      rows={2}
                      value={newMcpHeaders}
                      onChange={(e) => setNewMcpHeaders(e.target.value)}
                      placeholder="Authorization: Bearer ..."
                    />
                  </label>
                </>
              ) : (
                <>
                  <label className="vl-field">
                    <span>命令</span>
                    <input
                      type="text"
                      value={newMcpCommand}
                      onChange={(e) => setNewMcpCommand(e.target.value)}
                      placeholder="npx"
                      required
                    />
                  </label>
                  <label className="vl-field">
                    <span>参数（空格分隔）</span>
                    <input
                      type="text"
                      value={newMcpArgs}
                      onChange={(e) => setNewMcpArgs(e.target.value)}
                      placeholder="-y @modelcontextprotocol/server-memory"
                    />
                  </label>
                  <label className="vl-field">
                    <span>环境变量（可选，每行 KEY=VALUE）</span>
                    <textarea
                      rows={2}
                      value={newMcpEnv}
                      onChange={(e) => setNewMcpEnv(e.target.value)}
                      placeholder="TOKEN=..."
                    />
                  </label>
                </>
              )}
              <div className="vl-dialog-footer">
                <button type="button" className="vl-mp-secondary-btn" onClick={() => setMcpModalOpen(false)}>
                  取消
                </button>
                <button type="submit" className="vl-mp-primary-btn">
                  保存并启用
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* =========================================================
          DIALOG 3: REGISTER LOCAL CLI PLUGIN
          ========================================================= */}
      <Dialog.Root open={cliModalOpen} onOpenChange={setCliModalOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content vl-mp-dialog">
            <div className="vl-mp-dialog-head">
              <Dialog.Title>登记本机 CLI 工具插件</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="vl-icon-button vl-icon-btn-xs" aria-label="关闭">
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="vl-mp-dialog-desc">
              把本机已安装的命令行工具（如 gh、gcloud、ffmpeg）封装为标准 Skill 插件，全引擎可用。
            </Dialog.Description>
            <form className="vl-detail-config-form" onSubmit={(e) => void handleCreateCliModal(e)}>
              <div className="vl-detail-config-grid">
                <label className="vl-field">
                  <span>插件名称</span>
                  <input
                    type="text"
                    value={newCliName}
                    onChange={(e) => setNewCliName(e.target.value)}
                    placeholder="如 GitHub CLI"
                    required
                  />
                </label>
                <label className="vl-field">
                  <span>命令名 / 路径</span>
                  <div className="vl-field-inline">
                    <input
                      type="text"
                      value={newCliCommand}
                      onChange={(e) => setNewCliCommand(e.target.value)}
                      placeholder="gh"
                      required
                    />
                    <button
                      type="button"
                      className="vl-mp-secondary-btn"
                      onClick={async () => {
                        if (!newCliCommand.trim()) return;
                        const res = await window.veloom.extensions.probeCli(
                          newCliCommand.trim(),
                          newCliVersionArgs.trim().split(/\s+/).filter(Boolean)
                        );
                        setNewCliProbe(res);
                      }}
                    >
                      探测
                    </button>
                  </div>
                </label>
              </div>
              {newCliProbe && (
                <div className={`vl-detail-test-out ${newCliProbe.installed ? "ok" : "err"}`}>
                  {newCliProbe.installed
                    ? `已找到：${newCliProbe.cliPath}${newCliProbe.version ? ` (${newCliProbe.version})` : ""}`
                    : newCliProbe.error || "未找到该命令"}
                </div>
              )}
              <label className="vl-field">
                <span>简介</span>
                <input
                  type="text"
                  value={newCliDesc}
                  onChange={(e) => setNewCliDesc(e.target.value)}
                  placeholder="一句话说明这个工具的用途"
                />
              </label>
              <label className="vl-field">
                <span>AI 使用指引（自动生成 SKILL.md）</span>
                <textarea
                  rows={3}
                  value={newCliInstructions}
                  onChange={(e) => setNewCliInstructions(e.target.value)}
                  placeholder="列出推荐子命令、输出格式与只读/写入边界…"
                />
              </label>
              <div className="vl-dialog-footer">
                <button type="button" className="vl-mp-secondary-btn" onClick={() => setCliModalOpen(false)}>
                  取消
                </button>
                <button type="submit" className="vl-mp-primary-btn">
                  创建插件
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
