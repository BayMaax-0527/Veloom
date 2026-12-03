import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import {
  AlertCircle,
  ArrowLeft,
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
  LoomProfile,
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

import { categorySortIndex, findDwsSchedule, normalizeUnifiedCategory, readArgs } from "./pluginPresentation.js";
export { buildInstalledPluginEntries } from "./pluginPresentation.js";
import { BundleService, LoomPluginTools } from "./PluginBundleTools.js";
import { MarketplaceResults } from "./MarketplaceResults.js";
import "./plugin-workbench.css";

function manualReason(spec: MarketplacePluginItem["installSpec"]) {
  return spec.kind === "manual" ? spec.reason : null;
}

function errorMessage(error: unknown) { return error instanceof Error ? error.message : String(error); }

function parseKeyValueLines(raw: string, separator: "=" | ":"): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) throw new Error(`请按 key${separator}value 格式填写每行配置。`);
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

function ActionMenu({ trigger, children }: {
  trigger: React.ReactElement<React.ButtonHTMLAttributes<HTMLButtonElement>>;
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menuId = React.useId();
  function close() { setOpen(false); root.current?.querySelector("button")?.focus(); }
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
    const outside = (e: PointerEvent) => { if (e.target instanceof Node && !root.current?.contains(e.target)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return <div ref={root} className="vl-action-menu-wrap" onBlur={(e) => {
    if (e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  }} onKeyDown={(e) => {
    if (e.key === "Escape" && open) { e.preventDefault(); e.stopPropagation(); close(); }
    if (!["ArrowDown","ArrowUp","Home","End"].includes(e.key)) return;
    e.preventDefault();
    if (!open) { setOpen(true); return; }
    const items = Array.from(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? []);
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  }}>
    {React.cloneElement(trigger, {"aria-haspopup":"menu", "aria-expanded":open, "aria-controls": open ? menuId : undefined, onClick:() => setOpen(!open)})}
    {open && <div id={menuId} className="vl-dropdown-menu vl-dropdown-anchored" role="menu">{children(close)}</div>}
  </div>;
}

interface PluginsWorkbenchViewProps {
  activeView: PluginsNavView;
  onSelectView: (view: PluginsNavView) => void;
  catalog: MarketplaceCatalogResponse | null;
  loadingCatalog: boolean;
  resolvedCatalogQuery?: string;
  catalogError?: string | null;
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
  getAuthProbeTarget?: (key: string) => string | undefined;
  onUpdateAuthProbe: (probe: PluginAuthProbeResult, expected?: PluginAuthProbeResult | null) => void;
  onReloadExtensions: () => Promise<void>;
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  activeProviderId: ProviderId;
  activeEngineLabel: string;
  engineFilterOnlyCurrent: boolean;
  onToggleEngineFilter: (onlyCurrent: boolean) => void;
  onOpenLoom: () => void;
  activeLoom?: LoomProfile | null;
  onPickLoomDir?: () => Promise<boolean>;
  onRebuildLoomIndex?: () => Promise<boolean>;
  confirmDisableLoom?: () => boolean | Promise<boolean>;
  onJumpToSchedules: () => void;
  onRunPromptInChat: (prompt: string) => void;
}

const HOME_SECTION_TOP_LIMIT = 6;
const HOT_CATEGORY_TITLE = "热门";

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
  resolvedCatalogQuery,
  catalogError,
  onRefreshCatalog,
  onLoadMoreCatalog,
  plugins,
  mcpServers,
  skills,
  installedEntries,
  authProbes,
  getAuthProbeTarget,
  onUpdateAuthProbe,
  onReloadExtensions,
  project,
  providers,
  activeProviderId,
  activeEngineLabel,
  engineFilterOnlyCurrent,
  onToggleEngineFilter,
  onOpenLoom,
  activeLoom,
  onPickLoomDir,
  onRebuildLoomIndex,
  confirmDisableLoom,
  onJumpToSchedules,
  onRunPromptInChat,
}: PluginsWorkbenchViewProps) {
  const [selectedSourceId, setSelectedSourceId] = useState<string>("all");
  const [marketSearch, setMarketSearch] = useState(resolvedCatalogQuery ?? "");
  const [skillSearch, setSkillSearch] = useState("");
  const [agyInstallTarget, setAgyInstallTarget] = useState("");
  const [installingAgyTarget, setInstallingAgyTarget] = useState(false);
  const authRequests = useRef(new Map<string, symbol>());
  const currentAuthProbes = useRef(authProbes);
  currentAuthProbes.current = authProbes;
  const [checkingAuth, setCheckingAuth] = useState<ReadonlyMap<string, PluginAuthProbeResult | null>>(new Map());
  const [repeatProbes, setRepeatProbes] = useState<readonly string[]>([]);
  const [loggingInKey, setLoggingInKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);

  const workbenchRef = useRef<HTMLDivElement | null>(null);
  const mounted = useRef(true);
  const latestView = useRef(activeView);
  latestView.current = activeView;
  const pendingActions = useRef(new Set<string>());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const returnView = useRef<PluginsNavView>({kind: "marketplace"});
  const returnFocus = useRef<string | null>(null);
  const categoryFocus = useRef<string | null>(null);
  const previousCategory = useRef<string | null>(null);
  const positions = useRef(new Map<string, number>());
  const slices = useRef(new Map<string, number>());
  const [openedMarketItem, setOpenedMarketItem] = useState<MarketplacePluginItem | null>(null);

  // Detail-page ephemeral UI state
  const [showAllSkills, setShowAllSkills] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const desiredConfigKey = useRef<string | null>(null);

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
  const dwsProbeSequence = useRef(0);
  const [checkingDws, setCheckingDws] = useState(false);
  const [savingDingtalk, setSavingDingtalk] = useState(false);

  // Local CLI probe/edit state
  const [cliProbe, setCliProbe] = useState<CliProbeResult | null>(null);
  const [cliEditCommand, setCliEditCommand] = useState("");
  const [cliEditVersionArgs, setCliEditVersionArgs] = useState('["--version"]');
  const [cliEditDesc, setCliEditDesc] = useState("");
  const [cliEditInstructions, setCliEditInstructions] = useState("");

  const dialogOrigin = useRef<HTMLElement | null>(null);
  function openDialog(show: () => void) {
    dialogOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    show();
  }
  function restoreDialogFocus(event: Event) {
    if (!dialogOrigin.current?.isConnected) return;
    event.preventDefault();
    dialogOrigin.current.focus({preventScroll:true});
  }

  // Dialog states
  const [uninstallTarget, setUninstallTarget] = useState<InstalledPluginEntry | null>(null);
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
  const [newCliVersionArgs, setNewCliVersionArgs] = useState('["--version"]');
  const [newCliDesc, setNewCliDesc] = useState("");
  const [newCliInstructions, setNewCliInstructions] = useState("");
  const newCliGeneration = useRef(0);
  const [newCliProbe, setNewCliProbe] = useState<CliProbeResult | null>(null);

  const searchTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      authRequests.current.clear();
      if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    };
  }, []);

  const showNotice = useCallback((text: string, kind: "info" | "error" = "info") => {
    if (mounted.current) setNotice({ kind, text });
  }, []);

  async function runAction(key: string, action: () => Promise<void>) {
    if (pendingActions.current.has(key)) return;
    pendingActions.current.add(key);
    setBusyKeys(new Set(pendingActions.current));
    try { await action(); }
    catch (err) { if (mounted.current) showNotice(errorMessage(err), "error"); }
    finally { pendingActions.current.delete(key); if (mounted.current) setBusyKeys(new Set(pendingActions.current)); }
  }

  function invalidateAuth(key: string) {
    authRequests.current.delete(key);
    if (!mounted.current) return;
    setCheckingAuth((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  }

  function startAuthRequest(key: string, checking = false) {
    const ticket = Symbol(key);
    const expected = currentAuthProbes.current[key] ?? null;
    const target = getAuthProbeTarget?.(key);
    if (checking) setCheckingAuth((prev) => new Map(prev).set(key, expected));
    else invalidateAuth(key);
    authRequests.current.set(key, ticket);
    const ownsRequest = () => mounted.current && authRequests.current.get(key) === ticket;
    const current = () => ownsRequest() && getAuthProbeTarget?.(key) === target && (currentAuthProbes.current[key] ?? null) === expected;
    return {
      current,
      publish(result: PluginAuthProbeResult) {
        if (current()) onUpdateAuthProbe(result, expected);
      },
      finish() {
        if (ownsRequest()) invalidateAuth(key);
      },
    };
  }

  // Reset detail sub-state when switching items
  const detailKey = activeView.kind === "detail" ? activeView.itemKey : null;
  useEffect(() => {
    setShowAllSkills(false);
    setConfigOpen(detailKey !== null && desiredConfigKey.current === detailKey);
    desiredConfigKey.current = null;
    setMcpTestResult(null);
    setCliProbe(null);
  }, [detailKey]);

  // Resolve detail target: either an installed entry or a marketplace item
  const activeDetail = useMemo(() => {
    if (activeView.kind !== "detail") return null;
    const key = activeView.itemKey;
    const installed = installedEntries.find((entry) => entry.key === key || entry.marketplaceItem?.id === key);
    if (installed) {
      return { kind: "installed" as const, entry: installed, market: installed.marketplaceItem ?? null };
    }
    const market = (catalog?.items ?? []).find((item) => item.id === key || `ext:${item.id}` === key)
      ?? (openedMarketItem && (openedMarketItem.id === key || `ext:${openedMarketItem.id}` === key) ? openedMarketItem : null);
    if (market) {
      return { kind: "market" as const, entry: null, market };
    }
    return null;
  }, [activeView, installedEntries, catalog, openedMarketItem]);

  // Sync inline config drafts whenever active detail opens
  useEffect(() => {
    if (!activeDetail || activeDetail.kind !== "installed") return;
    const entry = activeDetail.entry;
    if (entry.mcpServer) {
      setInlineMcpUrl(entry.mcpServer.url ?? "");
      setInlineMcpCommand(entry.mcpServer.command ?? "");
      setInlineMcpArgs(JSON.stringify(entry.mcpServer.args ?? []));
      setInlineMcpEnv(formatKeyValueLines(entry.mcpServer.env, "="));
      setInlineMcpHeaders(formatKeyValueLines(entry.mcpServer.headers, ":"));
    }
    if (entry.manifest?.id === "veloom.connector.dingtalk") {
      setDingtalkCliDraft(entry.manifest.settings?.cliCommand ?? "dws");
      const from = latestView.current;
      void window.veloom.loom.listProfiles().then((reg) => {
        if (latestView.current !== from) return;
        setDingtalkRegistry(reg);
        setDingtalkLoomId((cur) => reg.looms.some((l) => l.id === cur) ? cur : reg.activeLoomId || "");
      }).catch((err) => showNotice(errorMessage(err), "error"));
      if (entry.enabled) void probeDws(undefined, true);
      else setDingtalkStatus(null);
    }
    if (entry.manifest?.cli && entry.manifest.id !== "veloom.connector.dingtalk") {
      setCliEditCommand(entry.manifest.cli.command);
      setCliEditVersionArgs(JSON.stringify(entry.manifest.cli.versionArgs ?? ["--version"]));
      setCliEditDesc(entry.manifest.description);
      setCliEditInstructions("");
    }
  }, [activeDetail?.entry?.key, activeDetail?.entry?.enabled]);

  useEffect(() => {
    if (!repeatProbes.length) return;
    setRepeatProbes([]);
    for (const entry of installedEntries) {
      if (repeatProbes.includes(entry.key)) void runAuthProbe(entry);
    }
  }, [repeatProbes, installedEntries]);

  function recheckWithSavedConfig(key: string) {
    if (mounted.current) setRepeatProbes((pending) => pending.includes(key) ? pending : [...pending, key]);
  }

  // Auto-trigger lightweight auth probe when opening an installed item that hasn't been probed yet
  useEffect(() => {
    if (!activeDetail || activeDetail.kind !== "installed") return;
    const entry = activeDetail.entry;
    if (!entry.enabled) return;
    if (authProbes[entry.key] || authRequests.current.has(entry.key)) return;
    if (entry.mcpServer || (entry.manifest?.cli && entry.manifest.id !== "veloom.connector.dingtalk") ||
        (entry.sourceKind === "codex" && entry.authState === "needs_login")) {
      void runAuthProbe(entry);
    }
  }, [activeDetail?.entry?.key, activeDetail?.entry?.enabled]);

  async function runAuthProbe(entry: InstalledPluginEntry) {
    if (!mounted.current || !entry.enabled) return;
    if (entry.manifest?.id === "veloom.connector.dingtalk") {
      return probeDws(dingtalkStatus?.profile ?? undefined);
    }
    const request = startAuthRequest(entry.key, true);
    try {
      let res: PluginAuthProbeResult;
      if (entry.mcpServer) {
        res = await window.veloom.extensions.probePluginAuth({
          pluginKey: entry.key,
          targetKind: "mcp_oauth",
          mcpServerId: entry.mcpServer.id,
          mcpUrl: entry.mcpServer.url,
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
      request.publish(res);
    } catch (err) {
      const failed: PluginAuthProbeResult = {
        pluginKey: entry.key,
        state: "error",
        detail: err instanceof Error ? err.message : String(err),
      };
      request.publish(failed);
    } finally {
      request.finish();
    }
  }

  async function handleInstallMarketItem(item: MarketplacePluginItem, openDetailAfter = false) {
    if (manualReason(item.installSpec)) return;
    const from = latestView.current;
    await runAction("install:" + item.id, async () => {
      setNotice(null);
      const res = await window.veloom.extensions.installMarketplaceItem(item);
      if (!res.ok) {
        showNotice(`安装「${item.displayName}」失败：${res.error || "未知错误"}`, "error");
        return;
      }
      await onReloadExtensions();
      await onRefreshCatalog(item.sourceKind === "codex" || item.sourceKind === "antigravity");

      const nextKey = res.installedMcpId
        ? `mcp:${res.installedMcpId}`
        : res.installedPluginId
          ? `veloom:${res.installedPluginId}`
          : item.sourceKind === "codex" || item.sourceKind === "antigravity"
            ? `ext:${item.id}`
            : item.id;

      if (res.authProbe && mounted.current && !currentAuthProbes.current[nextKey] && !authRequests.current.has(nextKey)) {
        onUpdateAuthProbe({ ...res.authProbe, pluginKey: nextKey }, null);
      }
      if (mounted.current && latestView.current === from && (openDetailAfter || activeView.kind === "detail")) {
        if (from.kind === "marketplace") { returnView.current = from; returnFocus.current = item.id; positions.current.set(pageKey, workbenchRef.current?.scrollTop ?? 0); }
        if (res.authProbe?.state === "needs_config") desiredConfigKey.current = nextKey;
        onSelectView({ kind: "detail", itemKey: nextKey });
      }
      const nextHint =
        res.authProbe?.state === "needs_login"
          ? `已安装「${item.displayName}」，请点击顶部「登录」完成授权。`
          : res.authProbe?.state === "needs_config"
            ? `已安装「${item.displayName}」，请点击「配置」填写必要参数。`
            : `已安装并启用「${item.displayName}」。`;
      showNotice(nextHint);
    });
  }

  async function handleOpenLogin(entry: InstalledPluginEntry, openExternal = false) {
    const request = startAuthRequest(entry.key);
    setLoggingInKey(entry.key);
    const origin = latestView.current;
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
        cliProfile: entry.sourceKind === "dingtalk" ? dingtalkStatus?.profile ?? undefined : undefined,
        openExternal,
      });
      if (!request.current()) return;
      if (!res.ok) {
        showNotice(res.error || "无法打开登录授权流程，请尝试点击「配置」手动设置", "error");
        if (latestView.current === origin && entry.mcpServer) setConfigOpen(true);
      } else if (res.result) {
        request.publish(res.result);
        if (res.result.state === "ready") {
          await onReloadExtensions();
          showNotice(`「${entry.displayName}」已完成授权并自动接续就绪。`);
        } else {
          showNotice(`已打开「${entry.displayName}」登录窗口，Veloom 正在监测登录状态并将自动接续。`);
        }
      }
    } catch (err) { if (request.current()) showNotice(errorMessage(err), "error"); } finally {
      request.finish();
      setLoggingInKey((cur) => (cur === entry.key ? null : cur));
    }
  }

  async function handleUninstall(entry: InstalledPluginEntry) {
    const origin = latestView.current;
    if (entry.manifest?.bundled) {
      showNotice("内置核心插件不支持卸载，可在菜单中停用。", "error");
      return;
    }
    invalidateAuth(entry.key);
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
    if (mounted.current && latestView.current === origin) onSelectView(returnView.current);
    showNotice(`已卸载「${entry.displayName}」。`);
  }

  async function handleToggleEnabled(entry: InstalledPluginEntry, nextEnabled: boolean) {
    if (entry.manifest?.id === "veloom.context-loom" && !nextEnabled && confirmDisableLoom && !(await confirmDisableLoom())) return;
    invalidateAuth(entry.key);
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
    const args = srv.transport === "stdio" ? readArgs(inlineMcpArgs) : undefined;
    invalidateAuth(entry.key);
    await window.veloom.extensions.upsertMcpServer({
      id: srv.id,
      name: srv.name,
      transport: srv.transport,
      url: srv.transport === "http" ? inlineMcpUrl.trim() : undefined,
      headers: srv.transport === "http" ? (parseKeyValueLines(inlineMcpHeaders, ":") ?? {}) : undefined,
      command: srv.transport === "stdio" ? inlineMcpCommand.trim() : undefined,
      args: srv.transport === "stdio" ? args : undefined,
      env: srv.transport === "stdio" ? (parseKeyValueLines(inlineMcpEnv, "=") ?? {}) : undefined,
      enabled: srv.enabled,
    });
    await onReloadExtensions();
    showNotice(`已保存 MCP「${entry.displayName}」配置，正在复检连接…`);
    recheckWithSavedConfig(entry.key);
  }

  async function handleTestInlineMcp(mcpId: string) {
    const from = latestView.current;
    setTestingMcpId(mcpId);
    setMcpTestResult(null);
    try {
      const res = await window.veloom.extensions.testMcpServer(mcpId);
      if (latestView.current === from) setMcpTestResult(res);
    } catch (err) { if (latestView.current === from) showNotice(errorMessage(err), "error"); } finally {
      setTestingMcpId((current) => current === mcpId ? null : current);
    }
  }

  async function probeDws(profile?: string, auto = false) {
    if (!mounted.current) return;
    const sequence = ++dwsProbeSequence.current;
    const key = "veloom:veloom.connector.dingtalk";
    const request = startAuthRequest(key, true);
    const from = latestView.current;
    setCheckingDws(true);
    setDingtalkStatus((prev) => prev ? {...prev, ready: false} : null);
    try {
      const result = await window.veloom.extensions.probeDingtalk(profile, auto);
      if (!request.current() || latestView.current !== from) return;
      setDingtalkStatus(result);
      request.publish({pluginKey: key, state: result.ready ? "ready" : result.installed ? "needs_login" : "needs_config", detail: result.error || undefined});
    } catch (err) {
      if (request.current()) {
        const detail = errorMessage(err);
        request.publish({pluginKey: key, state: "error", detail});
        showNotice(detail, "error");
      }
    }
    finally { request.finish(); if (sequence === dwsProbeSequence.current && mounted.current) setCheckingDws(false); }
  }

  async function handleSaveDingtalkConfig() {
    invalidateAuth("veloom:veloom.connector.dingtalk");
    setDingtalkStatus((prev) => prev ? {...prev, ready: false} : null);
    setSavingDingtalk(true);
    try {
      await window.veloom.extensions.updatePluginSetting(
        "veloom.connector.dingtalk",
        "cliCommand",
        dingtalkCliDraft.trim() || "dws"
      );
      await onReloadExtensions();
      recheckWithSavedConfig("veloom:veloom.connector.dingtalk");
    } catch (err) { showNotice(errorMessage(err), "error"); } finally {
      setSavingDingtalk(false);
    }
  }

  const readyProviders = providers.filter((p) => p.kind === "api" && p.ready);
  const dwsModel = readyProviders.find((p) => p.id === dingtalkProvider) ?? readyProviders[0];
  const dwsLoom = plugins.some((p) => p.id === "veloom.context-loom" && p.enabled)
    && dingtalkRegistry?.looms.some((l) => l.id === dingtalkLoomId);
  const dwsConnector = plugins.some((p) => p.id === "veloom.connector.dingtalk" && p.enabled);
  const dwsGroup = dingtalkGroupId.trim();
  const dwsGroupValid = !dwsGroup || /^cid[\w+/=-]{1,250}$/.test(dwsGroup);
  const dwsReady = project && dwsConnector && dwsModel && dwsLoom && dingtalkStatus?.ready && dingtalkStatus.profile && dwsGroupValid;

  async function handleCreateDingtalkSchedule() {
    if (!dwsReady || !project || !dingtalkStatus?.profile || !dwsModel) return;
    await runAction("dws-schedule", async () => {
      const profile = dingtalkStatus.profile!;
      const groupId = dwsGroup || null;
      const existing = await window.veloom.schedules.list(project.id);
      const prior = findDwsSchedule(existing, project.id, profile, groupId, dingtalkLoomId);
      await window.veloom.schedules.upsert({
        id: prior?.id, projectId: project.id, name: prior?.name ?? `钉钉动态巡检（${profile}）`,
        cron: prior?.cron ?? "0 9,18 * * 1-5", providerId: dwsModel.id, loomId: dingtalkLoomId, enabled: true,
        dingtalk: {profile, groupId}, prompt: "整理本区间内的钉钉待办、听记与授权群动态，列出需要跟进的事项和来源。",
        permissions: {projectWrites: false, commands: false, externalMcp: false, loomWrites: false, nativeAgent: false},
      });
      showNotice(prior ? "已更新现有钉钉定时整理任务。" : "已创建钉钉定时整理任务。");
    });
  }

  async function handleOpenSourceManager() {
    openDialog(() => setSourceManagerOpen(true));
    await runAction("sources", async () => setSourcesList(await window.veloom.extensions.listMarketplaceSources()));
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
    const id = crypto.randomUUID();
    await window.veloom.extensions.upsertMcpServer({
      id,
      name: cleanName,
      transport: newMcpTransport,
      url: newMcpTransport === "http" ? newMcpUrl.trim() : undefined,
      headers: newMcpTransport === "http" ? parseKeyValueLines(newMcpHeaders, ":") : undefined,
      command: newMcpTransport === "stdio" ? newMcpCommand.trim() : undefined,
      args: newMcpTransport === "stdio" ? readArgs(newMcpArgs) : undefined,
      env: newMcpTransport === "stdio" ? parseKeyValueLines(newMcpEnv, "=") : undefined,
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
      versionArgs: readArgs(newCliVersionArgs),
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
    setNewCliVersionArgs('["--version"]');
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
  function handleMarketSearchChange(value: string) {
    setMarketSearch(value);
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    if (value.trim()) {
      searchTimerRef.current = window.setTimeout(() => void onRefreshCatalog(false, value.trim()), 300);
    } else {
      void onRefreshCatalog(false, "");
    }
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
      if (item.sourceKind === "dingtalk") return false;
      if (selectedSourceId !== "all" && item.sourceId !== selectedSourceId) return false;
      if (engineFilterOnlyCurrent && !matchesEngineScope(item.engineScope, activeProviderId)) return false;
      return true;
    });

    if (selectedSourceId !== "all") {
      return [...list].sort(compareByPopularity);
    }

    // Only group entries when the catalog identifies the same installation.
    const dedup = new Map<string, MarketplacePluginItem>();
    for (const item of list) {
      const canonical = item.installedMcpId ? "mcp:" + item.installedMcpId
        : item.installedPluginId ? "plugin:" + item.installedPluginId : "item:" + item.id;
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
      const sectionId = activeView.kind === "marketplace" ? activeView.categoryId : undefined;
      const sec = allMarketSections.find((s) => sectionId ? s.id === sectionId : s.title === expandedCategory);
      const sourceItems = sec?.items ?? [];
      return q ? sourceItems.filter((item) => matchesMarketQuery(item, q)) : sourceItems;
    }
    if (q) {
      return baseMarketItems.filter((item) => matchesMarketQuery(item, q));
    }
    return [];
  }, [activeView, expandedCategory, allMarketSections, baseMarketItems, marketSearch, matchesMarketQuery]);

  const query = marketSearch.trim();
  const catalogReady = !loadingCatalog && (resolvedCatalogQuery === undefined || resolvedCatalogQuery === query);
  const pageKey = JSON.stringify([selectedSourceId, expandedCategory, query, engineFilterOnlyCurrent && activeProviderId]);

  function openDetail(key: string, item: MarketplacePluginItem) {
    setOpenedMarketItem(item);
    slices.current.set(pageKey, (Math.floor(activeFlatItems.findIndex((candidate) => candidate.id === item.id) / 30) + 1) * 30);
    returnView.current = activeView;
    returnFocus.current = item.id;
    positions.current.set(pageKey, workbenchRef.current?.scrollTop ?? 0);
    onSelectView({kind: "detail", itemKey: key});
  }

  useEffect(() => {
    if (activeView.kind === "detail") {
      workbenchRef.current?.scrollTo({top: 0});
      workbenchRef.current?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
    } else if (activeView.kind === "marketplace") {
      const id = returnFocus.current;
      const changingCategory = previousCategory.current !== expandedCategory;
      previousCategory.current = expandedCategory;
      requestAnimationFrame(() => {
        if (latestView.current.kind !== "marketplace") return;
        workbenchRef.current?.scrollTo({top: positions.current.get(pageKey) ?? 0});
        if (id) workbenchRef.current?.querySelector<HTMLElement>(`[data-market-open="${CSS.escape(id)}"]`)?.focus({preventScroll:true});
        else if (changingCategory && expandedCategory) workbenchRef.current?.querySelector<HTMLElement>("h1")?.focus({preventScroll:true});
        else if (changingCategory && categoryFocus.current) workbenchRef.current?.querySelector<HTMLElement>(`[data-market-category="${CSS.escape(categoryFocus.current)}"]`)?.focus({preventScroll:true});
      });
      returnFocus.current = null;
    }
  }, [activeView.kind, pageKey]);

  useEffect(() => {
    if (selectedSourceId !== "all" && catalog && !catalog.sources.some((s) => s.id === selectedSourceId && s.enabled && s.available)) {
      setSelectedSourceId("all");
    }
  }, [catalog, selectedSourceId]);

  function renderResults() {
    return <MarketplaceResults key={pageKey} items={activeFlatItems} query={query} category={expandedCategory}
      ready={catalogReady} failed={!!catalogError} initialCount={slices.current.get(pageKey) ?? 0}
      matches={(item) => {
        if (engineFilterOnlyCurrent && !matchesEngineScope(item.engineScope, activeProviderId)) return false;
        const category = selectedSourceId === "all" ? normalizeUnifiedCategory(item.category) : item.category.trim() || "其他工具";
        return (!expandedCategory || (activeView.kind === "marketplace" && activeView.categoryId === "__hot__") || category === expandedCategory)
          && matchesMarketQuery(item, query.toLowerCase());
      }} sources={availableSources.filter((s) => selectedSourceId === "all" || s.id === selectedSourceId)}
      onLoad={onLoadMoreCatalog} card={renderPluginCard} />;
  }

  const activeSourceError = useMemo(() => {
    const errors = (catalog?.sources ?? []).filter((s) => s.enabled && s.error && (selectedSourceId === "all" || selectedSourceId === s.id));
    return errors.map((s) => s.name + " · " + s.error).join(" ");
  }, [catalog?.sources, selectedSourceId]);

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

  // Shared top-right toolbar (used on both Market Home & Expanded Category View)
  function renderMarketplaceToolbar() {
    return (
      <div className="vl-catalog-actions">
        <div className="vl-capsule-search">
          <Search size={15} className="vl-capsule-search-icon" />
          <input
            type="text"
            value={marketSearch}
            onChange={(e) => handleMarketSearchChange(e.target.value)}
            placeholder={expandedCategory ? `搜索「${expandedCategory}」` : "搜索插件"}
            aria-label="搜索插件"
          />
          {marketSearch && (
            <button type="button" className="vl-capsule-search-clear" aria-label="清除插件搜索" onClick={() => handleMarketSearchChange("")}>
              <X size={13} />
            </button>
          )}
        </div>

        <button
          type="button"
          className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
          title="刷新全部市场目录"
          aria-label="刷新插件市场"
          disabled={loadingCatalog}
          onClick={() => void onRefreshCatalog(true, marketSearch.trim())}
        >
          <RefreshCw size={15} className={loadingCatalog ? "spin" : undefined} />
        </button>

        <button
          type="button"
          className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
          title="管理市场源与刷新状态"
          aria-label="管理市场源"
          onClick={() => void handleOpenSourceManager()}
        >
          <Settings2 size={15} />
        </button>

        <ActionMenu
          trigger={
            <button type="button" className="vl-capsule-pill vl-capsule-primary">
              <span>添加</span>
              <ChevronDown size={14} />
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
                  void runAction("import", handleImportLocalPlugin);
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
                  openDialog(() => setMcpModalOpen(true));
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
                  openDialog(() => setCliModalOpen(true));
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
    const installing = busyKeys.has("install:" + item.id);
    const reason = manualReason(item.installSpec);
    const installedMatch = installedEntries.find(
      (e) =>
        e.marketplaceItem?.id === item.id ||
        (item.installedMcpId && e.mcpServer?.id === item.installedMcpId) ||
        (item.installedPluginId && e.manifest?.id === item.installedPluginId)
    );
    const isInstalled = Boolean(item.installed || installedMatch);
    const detailTargetKey = installedMatch ? installedMatch.key : item.id;

    return (
      <article key={item.id} className="vl-mp-card" aria-label={item.displayName}>
        <PluginAvatar
          name={item.displayName}
          brandColor={item.brandColor}
          logoUrl={item.logoUrl}
          logoFallbacks={item.logoFallbacks}
          size={38}
        />

        <div className="vl-mp-card-body">
          <div className="vl-mp-card-title-row">
            <button type="button" className="vl-mp-card-title vl-market-card-open" data-market-open={item.id}
              title={item.displayName} onClick={() => openDetail(detailTargetKey, item)}>{item.displayName}</button>
            {item.engineScope !== "all" && (
              <span className="vl-mp-scope-tag">{engineScopeLabel(item.engineScope)}</span>
            )}
          </div>
          <p className="vl-mp-card-desc">{item.shortDescription}</p>
        </div>

        <div className="vl-mp-card-action">
          {isInstalled ? (
            <button
              type="button"
              className="vl-mp-card-icon-btn installed"
              title="已安装，点击查看详情与配置"
              aria-label={`查看 ${item.displayName} 详情`}
              onClick={() => openDetail(detailTargetKey, item)}
            >
              <MoreHorizontal size={16} />
            </button>
          ) : reason ? (
            <button type="button" className="vl-mp-card-icon-btn" title={reason} aria-label={`查看 ${item.displayName} 手动配置说明`}
              onClick={() => openDetail(detailTargetKey, item)}><SlidersHorizontal size={15}/></button>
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
      </article>
    );
  }

  // Helper to resolve primary button state on Detail page
  function renderDetailPrimaryAction() {
    if (!activeDetail) return null;
    if (activeDetail.kind === "market") {
      const item = activeDetail.market;
      const busy = busyKeys.has("install:" + item.id);
      if (manualReason(item.installSpec)) {
        if (item.sourceKind === "codex") {
          return (
            <div className="vl-mp-action-cluster">
              <button
                type="button"
                className="vl-mp-secondary-btn"
                onClick={() => {
                  setSelectedSourceId("mcp-registry");
                  onSelectView({ kind: "marketplace", category: null });
                  setMarketSearch(item.displayName);
                  void onRefreshCatalog(false, item.displayName);
                }}
              >
                <Search size={14} />
                <span>在开放市场查找通用版</span>
              </button>
              {item.homepageUrl && (
                <button
                  type="button"
                  className="vl-mp-secondary-btn"
                  onClick={() => void window.veloom.files.openExternalUrl(item.homepageUrl!)}
                >
                  <ExternalLink size={13} />
                  <span>查看主页</span>
                </button>
              )}
            </div>
          );
        }
        return (
          <button
            type="button"
            className="vl-mp-secondary-btn"
            onClick={() => {
              setNewMcpName(item.displayName);
              openDialog(() => setMcpModalOpen(true));
            }}
          >
            <SlidersHorizontal size={14} />
            <span>手动配置 MCP</span>
          </button>
        );
      }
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
    const isChecking = checkingAuth.has(entry.key) && checkingAuth.get(entry.key) === (probe ?? null);
    const isLogging = loggingInKey === entry.key;

    if (!entry.enabled) {
      if (!entry.manifest && !entry.mcpServer && entry.sourceKind !== "antigravity") return <span className="vl-mp-scope-tag">已停用</span>;
      return (
        <button
          type="button"
          className="vl-mp-primary-btn"
          disabled={busyKeys.has(entry.key)} onClick={() => void runAction(entry.key, () => handleToggleEnabled(entry, true))}
        >
          <span>重新启用</span>
        </button>
      );
    }

    if (isChecking || effectiveState === "checking") {
      return <button type="button" className="vl-mp-secondary-btn" disabled={isChecking || busyKeys.has(entry.key)} onClick={() => void runAuthProbe(entry)}>
        <RefreshCw size={14} className={isChecking ? "spin" : undefined}/>{isChecking ? "检测中…" : "检测状态"}</button>;
    }
    if (effectiveState === "needs_login") {
      return (
        <div className="vl-mp-action-cluster">
          <button
            type="button"
            className="vl-mp-primary-btn"
            disabled={busyKeys.has(entry.key)}
            onClick={() => void runAction(entry.key, () => handleOpenLogin(entry, false))}
          >
            {isLogging ? <Loader2 size={14} className="spin" /> : <LogIn size={14} />}
            <span>{isLogging ? "等待登录…" : "登录"}</span>
          </button>
          <button
            type="button"
            className="vl-mp-secondary-btn"
            title="如内置窗口被账号服务商限制，可改用系统默认浏览器完成登录，Veloom 仍会自动监测接续"
            disabled={busyKeys.has(entry.key)} onClick={() => void runAction(entry.key, () => handleOpenLogin(entry, true))}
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
        disabled={isChecking || busyKeys.has(entry.key)}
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
    >
      {catalogError && activeView.kind === "marketplace" && <div className="vl-plugins-toast is-error" role="alert">
        <span>{catalogError}</span><button type="button" className="vl-inline-link" onClick={() => void onRefreshCatalog(true, query)}>重试</button>
      </div>}
      {notice && (
        <div className={`vl-plugins-toast ${notice.kind === "error" ? "is-error" : ""}`} role="status">
          <span>{notice.text}</span>
          <button type="button" aria-label="关闭提示" className="vl-input-clear" onClick={() => setNotice(null)}>
            <X size={13} />
          </button>
        </div>
      )}

      {/* =========================================================
          MODE 1: MARKETPLACE (Home Top-6 per Category -> Expanded Category Infinite Scroll)
          ========================================================= */}
      {activeView.kind === "marketplace" && (
        <>
          <div className="vl-catalog-toolbar" role="toolbar" aria-label={expandedCategory ?? "插件市场"}>
            <div className="vl-catalog-start">
              {expandedCategory && (
                <button
                  type="button"
                  className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
                  title="返回插件市场"
                  aria-label="返回插件市场"
                  onClick={() => {
                    if (query) handleMarketSearchChange("");
                    onSelectView({ kind: "marketplace", category: null });
                  }}
                >
                  <ArrowLeft size={15} />
                </button>
              )}
              <h1 tabIndex={-1} className="vl-capsule-pill vl-capsule-identity">
                <Blocks size={15} />
                <span className="vl-capsule-title">{expandedCategory ?? "插件市场"}</span>
              </h1>
            </div>
            {renderMarketplaceToolbar()}
          </div>

          <div className="vl-plugins-container">
            {expandedCategory ? (
              renderResults()
            ) : (
              <>

              {/* Market Switcher Capsule Row: only render when multiple sources or host-scoped filters exist */}
              {(availableSources.length > 1 || (catalog?.items ?? []).some((item) => item.engineScope !== "all")) && (
                <div className="vl-mp-pill-bar">
                  {availableSources.length > 1 && (
                    <div className="vl-mp-source-pills" role="group" aria-label="市场来源切换">
                      <button
                        type="button"
                        aria-pressed={selectedSourceId === "all"}
                        className={`vl-mp-pill ${selectedSourceId === "all" ? "active" : ""}`}
                        onClick={() => setSelectedSourceId("all")}
                      >
                        全部
                      </button>
                      {availableSources.map((src) => (
                        <button
                          key={src.id}
                          type="button"
                          aria-pressed={selectedSourceId === src.id}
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
                  )}

                  {(catalog?.items ?? []).some((item) => item.engineScope !== "all") && (
                    <button
                      type="button"
                      aria-pressed={engineFilterOnlyCurrent}
                      className={`vl-mp-engine-toggle ${engineFilterOnlyCurrent ? "active" : ""}`}
                      title="按当前所选引擎过滤不兼容的厂商专属插件"
                      onClick={() => onToggleEngineFilter(!engineFilterOnlyCurrent)}
                    >
                      {engineFilterOnlyCurrent ? `仅看 ${activeEngineLabel} 可用` : "全部引擎"}
                    </button>
                  )}
                </div>
              )}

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
                        const res = await window.veloom.extensions.installAntigravityPlugin(target);
                        if (!res.ok) {
                          showNotice(`安装 Antigravity 插件失败：${res.error || "未知错误"}`, "error");
                          return;
                        }
                        setAgyInstallTarget("");
                        await onReloadExtensions();
                        await onRefreshCatalog(true);
                        showNotice(`已通过 agy CLI 安装「${target}」。`);
                      } catch (err) { showNotice(errorMessage(err), "error"); } finally {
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

              {loadingCatalog && !query && baseMarketItems.length === 0 ? (
                <div className="vl-mp-skeleton-stage" role="status" aria-label="正在加载插件目录">
                  <div className="vl-mp-skeleton-caption">正在同步开放注册中心与已装官方 CLI 插件目录…</div>
                  <div className="vl-mp-skeleton-grid" aria-hidden="true">
                    {Array.from({ length: 6 }).map((_, idx) => (
                      <div key={idx} className="vl-mp-skeleton-card">
                        <div className="vl-mp-skeleton-avatar" />
                        <div className="vl-mp-skeleton-lines">
                          <div className="vl-mp-skeleton-line is-title" />
                          <div className="vl-mp-skeleton-line is-body" />
                          <div className="vl-mp-skeleton-line is-short" />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : marketSearch.trim() ? (
                renderResults()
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
                            data-market-category={sec.id} aria-label={`展开分类 ${sec.title}`}
                            onClick={() => {
                              positions.current.set(pageKey, workbenchRef.current?.scrollTop ?? 0);
                              categoryFocus.current = sec.id;
                              if (query) handleMarketSearchChange("");
                              onSelectView({ kind: "marketplace", category: sec.title, categoryId: sec.id });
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
        </>
      )}

      {/* =========================================================
          MODE 2: SKILLS DIRECTORY
          ========================================================= */}
      {activeView.kind === "skills" && (
        <>
          <div className="vl-catalog-toolbar" role="toolbar" aria-label="技能目录">
            <div className="vl-catalog-start">
              <h1 tabIndex={-1} className="vl-capsule-pill vl-capsule-identity">
                <Sparkles size={15} />
                <span className="vl-capsule-title">技能</span>
                <span className="vl-capsule-count">{skills.length} 项</span>
              </h1>
            </div>
            <div className="vl-catalog-actions">
              <div className="vl-capsule-search">
                <Search size={15} className="vl-capsule-search-icon" />
                <input
                  type="text"
                  value={skillSearch}
                  onChange={(e) => setSkillSearch(e.target.value)}
                  aria-label="搜索技能"
                  placeholder="搜索技能"
                />
                {skillSearch && (
                  <button
                    type="button"
                    className="vl-capsule-search-clear"
                    aria-label="清除技能搜索"
                    onClick={() => setSkillSearch("")}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-primary"
                disabled={busyKeys.has("import-skill")}
                onClick={() => void runAction("import-skill", async () => {
                  const res = await window.veloom.extensions.importSkillFolder();
                  if (res.ok) {
                    await onReloadExtensions();
                    showNotice("已导入本地技能目录。");
                  } else if (res.error) {
                    showNotice(res.error, "error");
                  }
                })}
              >
                <FolderPlus size={15} />
                <span>导入技能</span>
              </button>
            </div>
          </div>

          <div className="vl-plugins-container">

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
        </>
      )}

      {/* =========================================================
          MODE 3: PLUGIN DETAIL VIEW
          ========================================================= */}
      {activeView.kind === "detail" && activeDetail && (
        <>
          <div className="vl-catalog-toolbar" role="toolbar" aria-label="插件详情">
            <div className="vl-catalog-start">
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                onClick={() => onSelectView(returnView.current)}
              >
                <ArrowLeft size={15} />
                <span>
                  {returnView.current.kind === "marketplace" && returnView.current.category
                    ? returnView.current.category
                    : "返回插件市场"}
                </span>
              </button>
            </div>
          </div>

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
            const logoFallbacks = entry?.logoFallbacks ?? market?.logoFallbacks;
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
            const activeProbe = entry?.enabled ? authProbes[entry.key] : undefined;
            const endpointLabel =
              entry?.mcpServer?.url ??
              (market?.installSpec.kind === "mcp_http" ? market.installSpec.url : undefined) ??
              entry?.mcpServer?.command ??
              entry?.manifest?.cli?.command ??
              installPath;

            return (
              <>

                {/* Hero Row with In-Place Primary Action State Machine */}
                <header className="vl-detail-hero">
                  <div className="vl-detail-hero-left">
                    <PluginAvatar name={displayName} brandColor={brandColor} logoUrl={logoUrl} logoFallbacks={logoFallbacks} size={52} />
                    <div className="vl-detail-hero-meta">
                      <div className="vl-detail-title-row">
                        <h1 tabIndex={-1}>{displayName}</h1>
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
                                disabled={busyKeys.has(entry.key)}
                                onClick={() => {
                                  close();
                                  void runAction(entry.key, () => handleToggleEnabled(entry, !entry.enabled));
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
                              disabled={!entry.enabled || busyKeys.has(entry.key)}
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
                            {entry.mcpServer?.hasOAuthToken && (
                              <button
                                type="button"
                                className="vl-dropdown-item"
                                role="menuitem"
                                disabled={busyKeys.has(entry.key)} onClick={() => void runAction(entry.key, async () => {
                                  close();
                                  invalidateAuth(entry.key);
                                  const result = await window.veloom.extensions.clearMcpAuthToken(entry.mcpServer!.id);
                                  if (!result.ok) throw new Error("清除授权令牌失败。");
                                  await onReloadExtensions();
                                  recheckWithSavedConfig(entry.key);
                                  showNotice(`已清除「${entry.displayName}」的授权令牌。`);
                                })}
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
                                    openDialog(() => setUninstallTarget(entry));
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

                {market && manualReason(market.installSpec) && <p className="vl-detail-status-strip">{manualReason(market.installSpec)}</p>}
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

                {entry?.manifest?.id === "veloom.context-loom" && <LoomPluginTools enabled={entry.enabled} active={activeLoom ?? null} open={onOpenLoom} pick={onPickLoomDir} rebuild={onRebuildLoomIndex} />}
                {!!entry?.manifest?.mcpServers?.length && <section className="vl-detail-config-card"><h3>MCP 服务</h3>
                  {entry.manifest.mcpServers.map((server) => <BundleService key={server.id} server={server} enabled={entry.enabled} />)}
                </section>}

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
                              <span>请求头（每行 Header: Value；保留掩码、填写新值或删除整行）</span>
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
                              <span>参数（JSON 字符串数组）</span>
                              <input
                                type="text"
                                value={inlineMcpArgs}
                                onChange={(e) => setInlineMcpArgs(e.target.value)}
                                placeholder={'["-y", "@modelcontextprotocol/server-filesystem"]'}
                              />
                            </label>
                            <label className="vl-field">
                              <span>环境变量（每行 KEY=VALUE；保留掩码、填写新值或删除整行）</span>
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
                            disabled={busyKeys.has(entry.key)} onClick={() => void runAction(entry.key, () => handleSaveInlineMcp(entry))}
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
                        <label className="vl-field"><span>授权账号</span>
                          <select value={dingtalkStatus?.profile ?? ""} disabled={checkingDws || !dwsConnector}
                            onChange={(e) => void probeDws(e.target.value)}>
                            <option value="">选择已登录的账号</option>{dingtalkStatus?.profiles.map((p) => <option key={p.id} value={p.id}>{p.label || p.id}</option>)}
                          </select></label>
                        <button type="button" className="vl-mp-secondary-btn" disabled={!dwsConnector || checkingDws} onClick={() => void probeDws(dingtalkStatus?.profile ?? undefined)}>
                          {checkingDws ? "检测中…" : "重新检测账号"}</button>
                        {dingtalkStatus?.error && <p role="status">{dingtalkStatus.error}</p>}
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
                              value={dwsModel?.id ?? ""}
                              onChange={(e) => setDingtalkProvider(e.target.value as ProviderId | "")}
                            >
                              <option value="">选择已启用的 API 模型</option>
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
                          <span>授权群 openConversationId（可选，单个 cid…）</span>
                          <input
                            type="text"
                            value={dingtalkGroupId}
                            onChange={(e) => setDingtalkGroupId(e.target.value)}
                            placeholder="留空则仅采集待办、听记与个人动态"
                          />
                        </label>
                        <div className="vl-detail-config-actions">
                          {!dwsReady && <span role="status">{!project ? "请先打开项目" : !dwsConnector || !dingtalkStatus?.ready || !dingtalkStatus.profile ? "请先启用并确认钉钉账号" : !dwsLoom ? "请选择已启用的目标脉络" : !dwsModel ? "请先启用直连 API 模型" : "请填写有效的群 openConversationId"}</span>}
                          <button type="button" className="vl-mp-primary-btn"
                            disabled={!dwsReady || savingDingtalk || checkingDws || busyKeys.has("dws-schedule")}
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
                            <span>版本检测参数（JSON 数组）</span>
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
                            disabled={busyKeys.has(entry.key)} onClick={() => void runAction(entry.key, async () => {
                              invalidateAuth(entry.key);
                              const res = await window.veloom.extensions.createCliPlugin({
                                id: entry.manifest!.id,
                                name: entry.manifest!.name,
                                command: cliEditCommand.trim(),
                                versionArgs: readArgs(cliEditVersionArgs),
                                description: cliEditDesc.trim() || entry.manifest!.description,
                                instructions: cliEditInstructions.trim() || undefined,
                              });
                              if (!res.ok) {
                                showNotice(res.error || "保存失败", "error");
                                return;
                              }
                              await onReloadExtensions();
                              recheckWithSavedConfig(entry.key);
                              showNotice("已保存本机 CLI 插件配置。");
                            })}
                          >
                            保存修改
                          </button>
                          <button
                            type="button"
                            className="vl-mp-secondary-btn"
                            disabled={busyKeys.has("probe-cli")} onClick={() => void runAction("probe-cli", async () => {
                              const started = latestView.current;
                              const res = await window.veloom.extensions.probeCli(
                                cliEditCommand.trim(),
                                readArgs(cliEditVersionArgs)
                              );
                              if (latestView.current === started) setCliProbe(res);
                            })}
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
                {longDesc.trim() !== shortDesc.trim() && <p className="vl-detail-long-desc">{longDesc}</p>}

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
        </>
      )}

      {activeView.kind === "detail" && !activeDetail && (
        <div className="vl-plugins-container">
          <div className="vl-mp-empty">
            <Blocks size={22} />
            <span>未找到该插件，可能已被卸载或移除</span>
            <button
              type="button"
              className="vl-mp-secondary-btn"
              onClick={() => onSelectView(returnView.current)}
            >
              返回插件市场
            </button>
          </div>
        </div>
      )}

      {/* =========================================================
          DIALOG 1: MARKETPLACE SOURCE MANAGER (⚙)
          ========================================================= */}
      <Dialog.Root open={!!uninstallTarget} onOpenChange={(open) => { if (!open) setUninstallTarget(null); }}>
        <Dialog.Portal><Dialog.Overlay className="vl-dialog-overlay"/><Dialog.Content onCloseAutoFocus={restoreDialogFocus} className="vl-dialog-content vl-mp-dialog vl-plugin-confirm">
          <Dialog.Title>卸载{uninstallTarget?.displayName}</Dialog.Title>
          <Dialog.Description>将从本机移除此插件的安装配置。</Dialog.Description>
          <div className="vl-dialog-footer"><Dialog.Close asChild><button className="vl-mp-secondary-btn" type="button" autoFocus>取消</button></Dialog.Close>
            <button type="button" className="vl-mp-primary-btn" onClick={() => { if (!uninstallTarget) return; const entry = uninstallTarget;
              setUninstallTarget(null); void runAction(entry.key, () => handleUninstall(entry)); }}>确认卸载</button></div>
        </Dialog.Content></Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={sourceManagerOpen} onOpenChange={setSourceManagerOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content onCloseAutoFocus={restoreDialogFocus} className="vl-dialog-content vl-mp-dialog">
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

            {notice?.kind === "error" && <p role="alert" className="vl-detail-test-out err">{notice.text}</p>}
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
                      <Switch.Root aria-label={`启用 ${src.name}`} disabled={busyKeys.has("sources") || addingSource}
                        className="vl-switch"
                        checked={src.enabled}
                        onCheckedChange={(checked) => void runAction("sources", async () => {
                          const next = await window.veloom.extensions.toggleMarketplaceSource(src.id, checked);
                          setSourcesList(next);
                          await onRefreshCatalog(false);
                        })}
                      >
                        <Switch.Thumb className="vl-switch-thumb" />
                      </Switch.Root>
                      {!src.builtin && (
                        <button
                          type="button"
                          className="vl-icon-button vl-icon-btn-xs"
                          title="删除自定义市场源"
                          disabled={busyKeys.has("sources") || addingSource}
                          onClick={() => void runAction("sources", async () => {
                            const next = await window.veloom.extensions.removeMarketplaceSource(src.id);
                            setSourcesList(next);
                            await onRefreshCatalog(false);
                          })}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <form className="vl-mp-add-source-form" onSubmit={(e) => { e.preventDefault(); void runAction("sources", () => handleAddCustomSource(e)); }}>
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
                <button type="submit" className="vl-mp-primary-btn" disabled={addingSource || busyKeys.has("sources") || !newSourceUrl.trim()}>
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
          <Dialog.Content onCloseAutoFocus={restoreDialogFocus} className="vl-dialog-content vl-mp-dialog">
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
            {notice?.kind === "error" && <p role="alert" className="vl-detail-test-out err">{notice.text}</p>}
            <form className="vl-detail-config-form" onSubmit={(e) => { e.preventDefault(); void runAction("create-mcp", () => handleCreateMcpModal(e)); }}>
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
                    <span>参数（JSON 字符串数组）</span>
                    <input
                      type="text"
                      value={newMcpArgs}
                      onChange={(e) => setNewMcpArgs(e.target.value)}
                      placeholder={'["-y", "@modelcontextprotocol/server-memory"]'}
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
          <Dialog.Content onCloseAutoFocus={restoreDialogFocus} className="vl-dialog-content vl-mp-dialog">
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
            {notice?.kind === "error" && <p role="alert" className="vl-detail-test-out err">{notice.text}</p>}
            <form className="vl-detail-config-form" onSubmit={(e) => { e.preventDefault(); void runAction("create-cli", () => handleCreateCliModal(e)); }}>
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
                      onChange={(e) => { newCliGeneration.current++; setNewCliProbe(null); setNewCliCommand(e.target.value); }}
                      placeholder="gh"
                      required
                    />
                    <button
                      type="button"
                      className="vl-mp-secondary-btn"
                      disabled={busyKeys.has("probe-new-cli")} onClick={() => void runAction("probe-new-cli", async () => {
                        if (!newCliCommand.trim()) return;
                        const generation = newCliGeneration.current;
                        const res = await window.veloom.extensions.probeCli(
                          newCliCommand.trim(),
                          readArgs(newCliVersionArgs)
                        );
                        if (newCliGeneration.current === generation) setNewCliProbe(res);
                      })}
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
