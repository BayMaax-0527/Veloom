import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import type {
  DingTalkConnectorStatus,
  LoomProfile,
  MarketplaceCatalogResponse,
  MarketplacePluginItem,
  McpServerConfig,
  PluginAuthProbeResult,
  PluginManifest,
  ProjectRecord,
  ProviderId,
  ProviderInfo,
  SkillInfo,
} from "../../../shared/src/Types.js";
import type { InstalledPluginEntry, PluginsNavView } from "./PluginsSidebar.js";
export { buildInstalledPluginEntries } from "./PluginPresentation.js";
import { getInstalledGroupLabel } from "./PluginPresentation.js";
import {
  computeActiveFlatItems,
  computeBaseMarketItems,
  computeMarketSections,
  errorMessage,
  manualReason,
  matchesMarketQuery,
  probeInstalledPluginAuth,
  type ActivePluginDetail,
} from "./PluginsWorkbenchHelpers.js";
import { PluginsInstalledGroupView } from "./PluginsInstalledGroupView.js";
import { PluginsSkillsDirectory } from "./PluginsSkillsDirectory.js";
import { PluginsWorkbenchCatalog } from "./PluginsWorkbenchCatalog.js";
import { PluginsWorkbenchDetail } from "./PluginsWorkbenchDetail.js";
import { PluginsWorkbenchDialogs } from "./PluginsWorkbenchDialogs.js";
import "./PluginWorkbench.css";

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
  ) => Promise<{
    ok: boolean;
    items: MarketplacePluginItem[];
    nextCursor: string | null;
    hasMore: boolean;
    error?: string;
  }>;
  plugins: PluginManifest[];
  mcpServers: McpServerConfig[];
  skills: SkillInfo[];
  installedEntries: InstalledPluginEntry[];
  authProbes: Record<string, PluginAuthProbeResult>;
  getAuthProbeTarget?: (key: string) => string | undefined;
  onUpdateAuthProbe: (
    probe: PluginAuthProbeResult,
    expected?: PluginAuthProbeResult | null
  ) => void;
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
  mcpServers: _mcpServers,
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
  const [checkingAuth, setCheckingAuth] = useState<
    ReadonlyMap<string, PluginAuthProbeResult | null>
  >(new Map());
  const [repeatProbes, setRepeatProbes] = useState<readonly string[]>([]);
  const [loggingInKey, setLoggingInKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);

  const workbenchRef = useRef<HTMLDivElement | null>(null);
  const mounted = useRef(true);
  const latestView = useRef(activeView);
  latestView.current = activeView;
  const pendingActions = useRef(new Set<string>());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const returnView = useRef<PluginsNavView>({ kind: "marketplace" });
  const returnFocus = useRef<string | null>(null);
  const categoryFocus = useRef<string | null>(null);
  const previousCategory = useRef<string | null>(null);
  const positions = useRef(new Map<string, number>());
  const slices = useRef(new Map<string, number>());
  const [openedMarketItem, setOpenedMarketItem] = useState<MarketplacePluginItem | null>(null);

  const [configOpen, setConfigOpen] = useState(false);
  const desiredConfigKey = useRef<string | null>(null);

  const [dingtalkStatus, setDingtalkStatus] = useState<DingTalkConnectorStatus | null>(null);
  const dwsProbeSequence = useRef(0);
  const [checkingDws, setCheckingDws] = useState(false);

  const dialogOrigin = useRef<HTMLElement | null>(null);
  function openDialog(show: () => void) {
    dialogOrigin.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    show();
  }
  function restoreDialogFocus(event: Event) {
    if (!dialogOrigin.current?.isConnected) return;
    event.preventDefault();
    dialogOrigin.current.focus({ preventScroll: true });
  }

  const [uninstallTarget, setUninstallTarget] = useState<InstalledPluginEntry | null>(null);
  const [sourceManagerOpen, setSourceManagerOpen] = useState(false);
  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [mcpPrefill, setMcpPrefill] = useState<{ name: string; nonce: number } | null>(null);
  const [cliModalOpen, setCliModalOpen] = useState(false);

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
    try {
      await action();
    } catch (err) {
      if (mounted.current) showNotice(errorMessage(err), "error");
    } finally {
      pendingActions.current.delete(key);
      if (mounted.current) setBusyKeys(new Set(pendingActions.current));
    }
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
    const current = () =>
      ownsRequest() &&
      getAuthProbeTarget?.(key) === target &&
      (currentAuthProbes.current[key] ?? null) === expected;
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

  const detailKey = activeView.kind === "detail" ? activeView.itemKey : null;
  useEffect(() => {
    setConfigOpen(detailKey !== null && desiredConfigKey.current === detailKey);
    desiredConfigKey.current = null;
  }, [detailKey]);

  const activeDetail = useMemo<ActivePluginDetail | null>(() => {
    if (activeView.kind !== "detail") return null;
    const key = activeView.itemKey;
    const installed = installedEntries.find(
      (entry) => entry.key === key || entry.marketplaceItem?.id === key
    );
    if (installed) {
      return {
        kind: "installed" as const,
        entry: installed,
        market: installed.marketplaceItem ?? null,
      };
    }
    const market =
      (catalog?.items ?? []).find((item) => item.id === key || `ext:${item.id}` === key) ??
      (openedMarketItem && (openedMarketItem.id === key || `ext:${openedMarketItem.id}` === key)
        ? openedMarketItem
        : null);
    if (market) {
      return { kind: "market" as const, entry: null, market };
    }
    return null;
  }, [activeView, installedEntries, catalog, openedMarketItem]);

  useEffect(() => {
    if (!repeatProbes.length) return;
    setRepeatProbes([]);
    for (const entry of installedEntries) {
      if (repeatProbes.includes(entry.key)) void runAuthProbe(entry);
    }
  }, [repeatProbes, installedEntries]);

  function recheckWithSavedConfig(key: string) {
    if (mounted.current) {
      setRepeatProbes((pending) => (pending.includes(key) ? pending : [...pending, key]));
    }
  }

  useEffect(() => {
    if (!activeDetail || activeDetail.kind !== "installed") return;
    const entry = activeDetail.entry;
    if (!entry.enabled) return;
    if (authProbes[entry.key] || authRequests.current.has(entry.key)) return;
    if (
      entry.mcpServer ||
      (entry.manifest?.cli && entry.manifest.id !== "veloom.connector.dingtalk") ||
      (entry.sourceKind === "codex" && entry.authState === "needs_login")
    ) {
      void runAuthProbe(entry);
    }
  }, [activeDetail?.entry?.key, activeDetail?.entry?.enabled]);

  async function probeDws(profile?: string, auto = false, saveSelection = false) {
    if (!mounted.current) return;
    const sequence = ++dwsProbeSequence.current;
    const key = "veloom:veloom.connector.dingtalk";
    const request = startAuthRequest(key, true);
    const from = latestView.current;
    setCheckingDws(true);
    setDingtalkStatus((prev) => (prev ? { ...prev, ready: false } : null));
    try {
      const result = await window.veloom.extensions.probeDingtalk(profile, auto);
      if (!request.current() || latestView.current !== from) return;
      if (saveSelection && profile && result.ready && result.profile === profile) {
        await window.veloom.extensions.updatePluginSetting("veloom.connector.dingtalk", "defaultProfile", profile);
        if (!request.current() || latestView.current !== from) return;
      }
      setDingtalkStatus(result);
      request.publish({
        pluginKey: key,
        state: result.ready ? "ready" : result.installed ? "needs_login" : "needs_config",
        detail: result.error || undefined,
      });
    } catch (err) {
      if (request.current()) {
        const detail = errorMessage(err);
        request.publish({ pluginKey: key, state: "error", detail });
        showNotice(detail, "error");
      }
    } finally {
      request.finish();
      if (sequence === dwsProbeSequence.current && mounted.current) setCheckingDws(false);
    }
  }

  async function runAuthProbe(entry: InstalledPluginEntry) {
    if (!mounted.current || !entry.enabled) return;
    if (entry.manifest?.id === "veloom.connector.dingtalk") {
      return probeDws(dingtalkStatus?.profile ?? undefined);
    }
    const request = startAuthRequest(entry.key, true);
    try {
      request.publish(await probeInstalledPluginAuth(entry));
    } catch (err) {
      request.publish({
        pluginKey: entry.key,
        state: "error",
        detail: errorMessage(err),
      });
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

      if (
        res.authProbe &&
        mounted.current &&
        !currentAuthProbes.current[nextKey] &&
        !authRequests.current.has(nextKey)
      ) {
        onUpdateAuthProbe({ ...res.authProbe, pluginKey: nextKey }, null);
      }
      if (
        mounted.current &&
        latestView.current === from &&
        (openDetailAfter || activeView.kind === "detail")
      ) {
        if (from.kind === "marketplace") {
          returnView.current = from;
          returnFocus.current = item.id;
          positions.current.set(pageKey, workbenchRef.current?.scrollTop ?? 0);
        }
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
    } catch (err) {
      if (request.current()) showNotice(errorMessage(err), "error");
    } finally {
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
    if (
      entry.manifest?.id === "veloom.context-loom" &&
      !nextEnabled &&
      confirmDisableLoom &&
      !(await confirmDisableLoom())
    ) {
      return;
    }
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

  async function handleImportLocalPlugin() {
    const res = await window.veloom.extensions.importSmartPluginFolder();
    if (!res.ok) {
      if (res.error) showNotice(res.error, "error");
      return;
    }
    await onReloadExtensions();
    showNotice(res.kind === "skill-pack" ? "已自动封装并导入技能集群插件。" : "已导入本地插件。");
  }

  function handleMarketSearchChange(value: string) {
    setMarketSearch(value);
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    if (value.trim()) {
      searchTimerRef.current = window.setTimeout(
        () => void onRefreshCatalog(false, value.trim()),
        300
      );
    } else {
      void onRefreshCatalog(false, "");
    }
  }

  const availableSources = useMemo(
    () => (catalog?.sources ?? []).filter((s) => s.available && s.enabled),
    [catalog]
  );
  const expandedCategory = activeView.kind === "marketplace" ? (activeView.category ?? null) : null;

  const baseMarketItems = useMemo(
    () =>
      computeBaseMarketItems(catalog, selectedSourceId, engineFilterOnlyCurrent, activeProviderId),
    [catalog, selectedSourceId, engineFilterOnlyCurrent, activeProviderId]
  );

  const allMarketSections = useMemo(
    () => computeMarketSections(baseMarketItems, selectedSourceId, availableSources),
    [baseMarketItems, selectedSourceId, availableSources]
  );

  const activeFlatItems = useMemo(
    () =>
      computeActiveFlatItems(
        activeView,
        expandedCategory,
        allMarketSections,
        baseMarketItems,
        marketSearch
      ),
    [activeView, expandedCategory, allMarketSections, baseMarketItems, marketSearch]
  );

  const query = marketSearch.trim();
  const catalogReady =
    !loadingCatalog && (resolvedCatalogQuery === undefined || resolvedCatalogQuery === query);
  const pageKey = JSON.stringify([
    selectedSourceId,
    expandedCategory,
    query,
    engineFilterOnlyCurrent && activeProviderId,
  ]);

  function openDetail(key: string, item: MarketplacePluginItem) {
    setOpenedMarketItem(item);
    slices.current.set(
      pageKey,
      (Math.floor(activeFlatItems.findIndex((candidate) => candidate.id === item.id) / 30) + 1) * 30
    );
    returnView.current = activeView;
    returnFocus.current = item.id;
    positions.current.set(pageKey, workbenchRef.current?.scrollTop ?? 0);
    onSelectView({ kind: "detail", itemKey: key });
  }

  function openInstalledDetail(entry: InstalledPluginEntry) {
    setOpenedMarketItem(entry.marketplaceItem ?? null);
    returnView.current = activeView;
    returnFocus.current = entry.key;
    positions.current.set(`installed:${activeView.kind === "installed" ? activeView.groupId : ""}`, workbenchRef.current?.scrollTop ?? 0);
    onSelectView({ kind: "detail", itemKey: entry.key });
  }

  useEffect(() => {
    if (activeView.kind === "detail") {
      workbenchRef.current?.scrollTo({ top: 0 });
      workbenchRef.current?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
    } else if (activeView.kind === "marketplace") {
      const id = returnFocus.current;
      const changingCategory = previousCategory.current !== expandedCategory;
      previousCategory.current = expandedCategory;
      requestAnimationFrame(() => {
        if (latestView.current.kind !== "marketplace") return;
        workbenchRef.current?.scrollTo({ top: positions.current.get(pageKey) ?? 0 });
        if (id) {
          workbenchRef.current
            ?.querySelector<HTMLElement>(`[data-market-open="${CSS.escape(id)}"]`)
            ?.focus({ preventScroll: true });
        } else if (changingCategory && expandedCategory) {
          workbenchRef.current?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
        } else if (changingCategory && categoryFocus.current) {
          workbenchRef.current
            ?.querySelector<HTMLElement>(
              `[data-market-category="${CSS.escape(categoryFocus.current)}"]`
            )
            ?.focus({ preventScroll: true });
        }
      });
      returnFocus.current = null;
    }
  }, [activeView.kind, pageKey]);

  useEffect(() => {
    if (
      selectedSourceId !== "all" &&
      catalog &&
      !catalog.sources.some((s) => s.id === selectedSourceId && s.enabled && s.available)
    ) {
      setSelectedSourceId("all");
    }
  }, [catalog, selectedSourceId]);

  const activeSourceError = useMemo(() => {
    const errors = (catalog?.sources ?? []).filter(
      (s) => s.enabled && s.error && (selectedSourceId === "all" || selectedSourceId === s.id)
    );
    return errors.map((s) => s.name + " · " + s.error).join(" ");
  }, [catalog?.sources, selectedSourceId]);

  const returnLabel =
    returnView.current.kind === "installed"
      ? `返回 ${getInstalledGroupLabel(returnView.current.groupId, providers)}`
      : returnView.current.kind === "marketplace" && returnView.current.category
        ? returnView.current.category
        : "返回插件市场";

  return (
    <div className="vl-plugins-workbench" ref={workbenchRef}>
      {catalogError && activeView.kind === "marketplace" && (
        <div className="vl-plugins-toast is-error" role="alert">
          <span>{catalogError}</span>
          <button
            type="button"
            className="vl-inline-link"
            onClick={() => void onRefreshCatalog(true, query)}
          >
            重试
          </button>
        </div>
      )}
      {notice && (
        <div
          className={`vl-plugins-toast ${notice.kind === "error" ? "is-error" : ""}`}
          role="status"
        >
          <span>{notice.text}</span>
          <button
            type="button"
            title="关闭提示"
            aria-label="关闭提示"
            className="vl-input-clear"
            onClick={() => setNotice(null)}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {activeView.kind === "marketplace" && (
        <PluginsWorkbenchCatalog
          activeView={activeView}
          catalog={catalog}
          loadingCatalog={loadingCatalog}
          catalogError={catalogError}
          catalogReady={catalogReady}
          pageKey={pageKey}
          initialSliceCount={slices.current.get(pageKey) ?? 0}
          selectedSourceId={selectedSourceId}
          onSelectSourceId={setSelectedSourceId}
          availableSources={availableSources}
          activeSourceError={activeSourceError}
          marketSearch={marketSearch}
          onMarketSearchChange={handleMarketSearchChange}
          baseMarketItems={baseMarketItems}
          allMarketSections={allMarketSections}
          activeFlatItems={activeFlatItems}
          matchesMarketQuery={matchesMarketQuery}
          installedEntries={installedEntries}
          busyKeys={busyKeys}
          activeProviderId={activeProviderId}
          activeEngineLabel={activeEngineLabel}
          engineFilterOnlyCurrent={engineFilterOnlyCurrent}
          onToggleEngineFilter={onToggleEngineFilter}
          agyInstallTarget={agyInstallTarget}
          onAgyInstallTargetChange={setAgyInstallTarget}
          installingAgyTarget={installingAgyTarget}
          onSetInstallingAgyTarget={setInstallingAgyTarget}
          onRefreshCatalog={onRefreshCatalog}
          onLoadMoreCatalog={onLoadMoreCatalog}
          onReloadExtensions={onReloadExtensions}
          onBackToMarketplaceHome={() => {
            if (query) handleMarketSearchChange("");
            onSelectView({ kind: "marketplace", category: null });
          }}
          onSelectCategory={(categoryId, categoryTitle) => {
            positions.current.set(pageKey, workbenchRef.current?.scrollTop ?? 0);
            categoryFocus.current = categoryId;
            if (query) handleMarketSearchChange("");
            onSelectView({ kind: "marketplace", category: categoryTitle, categoryId });
          }}
          onOpenDetail={openDetail}
          onInstallMarketItem={handleInstallMarketItem}
          onOpenSourceManager={() => openDialog(() => setSourceManagerOpen(true))}
          onImportLocalPlugin={handleImportLocalPlugin}
          onOpenMcpModal={() => openDialog(() => setMcpModalOpen(true))}
          onOpenCliModal={() => openDialog(() => setCliModalOpen(true))}
          runAction={runAction}
          showNotice={showNotice}
        />
      )}

      {activeView.kind === "skills" && (
        <PluginsSkillsDirectory
          skills={skills}
          installedEntries={installedEntries}
          hasProject={Boolean(project)}
          skillSearch={skillSearch}
          onSkillSearchChange={setSkillSearch}
          busyKeys={busyKeys}
          runAction={runAction}
          onReloadExtensions={onReloadExtensions}
          showNotice={showNotice}
        />
      )}

      {activeView.kind === "installed" && (
        <PluginsInstalledGroupView
          key={activeView.groupId}
          groupId={activeView.groupId}
          installedEntries={installedEntries}
          providers={providers}
          loadingCatalog={loadingCatalog}
          onRefresh={async () => {
            await onReloadExtensions();
            await onRefreshCatalog(true);
          }}
          onOpenDetail={openInstalledDetail}
          onOpenMarketplace={() => onSelectView({ kind: "marketplace", category: null })}
          onOpenSourceManager={() => openDialog(() => setSourceManagerOpen(true))}
          onImportLocalPlugin={handleImportLocalPlugin}
          onOpenMcpModal={() => openDialog(() => setMcpModalOpen(true))}
          onOpenCliModal={() => openDialog(() => setCliModalOpen(true))}
          runAction={runAction}
        />
      )}

      {activeView.kind === "detail" && (
        <PluginsWorkbenchDetail
          detailKey={activeView.itemKey}
          activeDetail={activeDetail}
          returnLabel={returnLabel}
          onBack={() => onSelectView(returnView.current)}
          configOpen={configOpen}
          onToggleConfigOpen={() => setConfigOpen((v) => !v)}
          authProbes={authProbes}
          checkingAuth={checkingAuth}
          loggingInKey={loggingInKey}
          busyKeys={busyKeys}
          plugins={plugins}
          project={project}
          providers={providers}
          latestViewRef={latestView}
          dingtalkStatus={dingtalkStatus}
          setDingtalkStatus={setDingtalkStatus}
          checkingDws={checkingDws}
          probeDws={probeDws}
          activeLoom={activeLoom}
          onOpenLoom={onOpenLoom}
          onPickLoomDir={onPickLoomDir}
          onRebuildLoomIndex={onRebuildLoomIndex}
          onJumpToSchedules={onJumpToSchedules}
          onRunPromptInChat={onRunPromptInChat}
          onSearchOpenMarket={(displayName) => {
            setSelectedSourceId("mcp-registry");
            onSelectView({ kind: "marketplace", category: null });
            setMarketSearch(displayName);
            void onRefreshCatalog(false, displayName);
          }}
          onOpenManualMcp={(displayName) => {
            setMcpPrefill({ name: displayName, nonce: Date.now() });
            openDialog(() => setMcpModalOpen(true));
          }}
          onInstallMarketItem={handleInstallMarketItem}
          onToggleEnabled={handleToggleEnabled}
          onRunAuthProbe={runAuthProbe}
          onOpenLogin={handleOpenLogin}
          onRequestUninstall={(entry) => openDialog(() => setUninstallTarget(entry))}
          invalidateAuth={invalidateAuth}
          recheckWithSavedConfig={recheckWithSavedConfig}
          runAction={runAction}
          showNotice={showNotice}
          onReloadExtensions={onReloadExtensions}
        />
      )}

      <PluginsWorkbenchDialogs
        catalog={catalog}
        notice={notice}
        busyKeys={busyKeys}
        uninstallTarget={uninstallTarget}
        onCloseUninstall={() => setUninstallTarget(null)}
        onConfirmUninstall={handleUninstall}
        sourceManagerOpen={sourceManagerOpen}
        onSourceManagerOpenChange={setSourceManagerOpen}
        mcpModalOpen={mcpModalOpen}
        onMcpModalOpenChange={setMcpModalOpen}
        mcpPrefill={mcpPrefill}
        cliModalOpen={cliModalOpen}
        onCliModalOpenChange={setCliModalOpen}
        restoreDialogFocus={restoreDialogFocus}
        runAction={runAction}
        showNotice={showNotice}
        onReloadExtensions={onReloadExtensions}
        onRefreshCatalog={onRefreshCatalog}
      />
    </div>
  );
}
