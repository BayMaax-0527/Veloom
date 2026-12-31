import type {
  MarketplaceCatalogResponse,
  MarketplacePluginItem,
  PluginAuthProbeResult,
  PluginManifest,
  ProjectRecord,
  ProviderId,
  ProviderInfo,
  SkillInfo,
} from "@veloom/shared";
import { Compass, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { useFloatingToast } from "./FloatingToast.js";
import { buildInstalledPluginGroups, getInstalledGroupLabel } from "./PluginPresentation.js";
import { PluginsInstalledGroupView } from "./PluginsInstalledGroupView.js";
import type { InstalledPluginEntry, PluginsNavView } from "./PluginsSidebar.js";
import {
  collectDirectorySkills,
  PluginsSkillsDirectory,
  useManagedPersonalSkills,
} from "./PluginsSkillsDirectory.js";
import { PluginsWorkbenchCatalog } from "./PluginsWorkbenchCatalog.js";
import { PluginsWorkbenchDetail } from "./PluginsWorkbenchDetail.js";
import { PluginsWorkbenchDialogs } from "./PluginsWorkbenchDialogs.js";
import {
  type ActivePluginDetail,
  computeActiveFlatItems,
  computeBaseMarketItems,
  computeMarketSections,
  errorMessage,
  matchesMarketQuery,
} from "./PluginsWorkbenchHelpers.js";
import { usePluginsSpeechRuntime } from "./UsePluginsSpeechRuntime.js";
import { usePluginsWorkbenchActions } from "./UsePluginsWorkbenchActions.js";
import { type ViewFilterItem, ViewFilterStrip } from "./ViewFilterStrip.js";

export { buildInstalledPluginEntries } from "./PluginPresentation.js";

interface PluginsWorkbenchViewProps {
  activeView: PluginsNavView;
  onSelectView: (view: PluginsNavView) => void;
  catalog: MarketplaceCatalogResponse | null;
  fallbackCatalog?: MarketplaceCatalogResponse | null;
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
  confirmDisableLoom?: () => boolean | Promise<boolean>;
  onRunPromptInChat: (prompt: string) => void;
}

export function PluginsWorkbenchView({
  activeView,
  onSelectView,
  catalog,
  fallbackCatalog = null,
  loadingCatalog,
  resolvedCatalogQuery,
  catalogError,
  onRefreshCatalog,
  onLoadMoreCatalog,
  plugins: _plugins,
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
  confirmDisableLoom,
  onRunPromptInChat,
}: PluginsWorkbenchViewProps) {
  const { t, locale } = useT();
  const [selectedSourceId, setSelectedSourceId] = useState<string>("all");
  const [marketSearch, setMarketSearch] = useState(resolvedCatalogQuery ?? "");
  const [skillSearch, setSkillSearch] = useState("");
  const [agyInstallTarget, setAgyInstallTarget] = useState("");
  const [installingAgyTarget, setInstallingAgyTarget] = useState(false);
  const toast = useFloatingToast();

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

  const dialogOrigin = useRef<HTMLElement | null>(null);
  function openDialog(show: () => void) {
    dialogOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDialogNotice(null);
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
  const [dialogNotice, setDialogNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const anyDialogOpenRef = useRef(false);
  anyDialogOpenRef.current = sourceManagerOpen || mcpModalOpen || cliModalOpen;
  const searchTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    };
  }, []);

  const showNotice = useCallback(
    (text: string, kind: "info" | "error" = "info") => {
      if (!mounted.current) return;
      toast.show(text, { tone: kind === "error" ? "error" : "info" });
      if (anyDialogOpenRef.current) setDialogNotice({ kind, text });
    },
    [toast]
  );

  const runAction = useCallback(
    async (key: string, action: () => Promise<void>) => {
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
    },
    [showNotice]
  );

  const {
    speechStatus,
    speechProgress,
    speechInstalling,
    handleInstallSpeech,
    handleCancelSpeechInstall,
    handleUninstallSpeech,
    handleOpenSpeechSettings,
  } = usePluginsSpeechRuntime({
    mountedRef: mounted,
    runAction,
    showNotice,
  });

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

  function handleMarketSearchChange(value: string) {
    setMarketSearch(value);
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    if (value.trim()) {
      searchTimerRef.current = window.setTimeout(() => void onRefreshCatalog(false, value.trim()), 300);
    } else {
      void onRefreshCatalog(false, "");
    }
  }

  const effectiveCatalog =
    catalog ?? (loadingCatalog && marketSearch.trim() ? (fallbackCatalog ?? null) : null);

  const availableSources = useMemo(
    () => (effectiveCatalog?.sources ?? []).filter((s) => s.available && s.enabled),
    [effectiveCatalog]
  );
  const expandedCategory = activeView.kind === "marketplace" ? (activeView.category ?? null) : null;

  const baseMarketItems = useMemo(() => {
    const items = computeBaseMarketItems(
      effectiveCatalog,
      selectedSourceId,
      engineFilterOnlyCurrent,
      activeProviderId
    );
    if (!speechStatus) return items;
    const ready = speechStatus.state === "ready";
    return items.map((item) =>
      item.installSpec.kind === "speech_runtime" ? { ...item, installed: ready } : item
    );
  }, [effectiveCatalog, selectedSourceId, engineFilterOnlyCurrent, activeProviderId, speechStatus]);

  const allMarketSections = useMemo(() => {
    void locale;
    return computeMarketSections(baseMarketItems, selectedSourceId, availableSources);
  }, [baseMarketItems, selectedSourceId, availableSources, locale]);

  const activeFlatItems = useMemo(
    () =>
      computeActiveFlatItems(activeView, expandedCategory, allMarketSections, baseMarketItems, marketSearch),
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
    positions.current.set(
      `installed:${activeView.kind === "installed" ? activeView.groupId : ""}`,
      workbenchRef.current?.scrollTop ?? 0
    );
    onSelectView({ kind: "detail", itemKey: entry.key });
  }

  const {
    checkingAuth,
    loggingInKeys,
    invalidateAuth,
    runAuthProbe,
    recheckWithSavedConfig,
    handleInstallMarketItem,
    handleOpenLogin,
    handleUninstall,
    handleToggleEnabled,
    handleImportLocalPlugin,
  } = usePluginsWorkbenchActions({
    activeView,
    activeDetail,
    installedEntries,
    authProbes,
    getAuthProbeTarget,
    onUpdateAuthProbe,
    onReloadExtensions,
    onRefreshCatalog,
    onSelectView,
    confirmDisableLoom,
    mountedRef: mounted,
    latestViewRef: latestView,
    returnViewRef: returnView,
    returnFocusRef: returnFocus,
    positionsRef: positions,
    workbenchRef,
    desiredConfigKeyRef: desiredConfigKey,
    pageKey,
    setConfigOpen,
    openDetail,
    handleInstallSpeech,
    runAction,
    showNotice,
  });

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
            ?.querySelector<HTMLElement>(`[data-market-category="${CSS.escape(categoryFocus.current)}"]`)
            ?.focus({ preventScroll: true });
        }
      });
      returnFocus.current = null;
    }
  }, [activeView.kind, pageKey, expandedCategory]);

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
      ? t("pc.workbench.returnTo", {
          label: getInstalledGroupLabel(returnView.current.groupId, providers),
        })
      : returnView.current.kind === "marketplace" && returnView.current.category
        ? returnView.current.category
        : t("pc.common.backToMarketplace");

  const managed = useManagedPersonalSkills(skills);
  const pluginSubNavItems = useMemo<ViewFilterItem[]>(() => {
    void locale;
    const installedGroups = buildInstalledPluginGroups(installedEntries, providers);
    const directory = collectDirectorySkills(skills, installedEntries, managed.records);
    return [
      {
        id: "marketplace",
        label: t("pc.nav.marketplace"),
        icon: Compass,
        active: activeView.kind === "marketplace",
        onSelect: () => onSelectView({ kind: "marketplace", category: null }),
      },
      {
        id: "skills",
        label: t(directory.reference.length ? "pc.references.title" : "pc.nav.skills"),
        icon: Sparkles,
        count: directory.all.length || undefined,
        active: activeView.kind === "skills",
        onSelect: () => onSelectView({ kind: "skills" }),
      },
      ...installedGroups.map<ViewFilterItem>((group, index) => ({
        id: `installed:${group.id}`,
        label:
          group.kind === "common"
            ? t("pc.nav.commonShort")
            : group.label.replace(/\s*(?:插件|Plugins?)$/i, ""),
        title: group.label,
        count: group.entries.length,
        active: activeView.kind === "installed" && activeView.groupId === group.id,
        warnDot: group.needsActionCount > 0,
        warnTitle: t("pc.workbench.groupNeedsAction", {
          label: group.label,
          count: group.needsActionCount,
        }),
        separatorBefore: index === 0,
        onSelect: () => onSelectView({ kind: "installed", groupId: group.id }),
      })),
    ];
  }, [activeView, installedEntries, onSelectView, providers, skills, managed.records, locale, t]);

  const pluginNavCapsule = <ViewFilterStrip ariaLabel={t("pc.sidebar.navAria")} items={pluginSubNavItems} />;

  return (
    <div className="vl-plugins-workbench" ref={workbenchRef}>
      {activeView.kind === "marketplace" && (
        <PluginsWorkbenchCatalog
          navCapsule={pluginNavCapsule}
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
          speechInstalling={speechInstalling}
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
          managed={managed}
          navCapsule={pluginNavCapsule}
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
          navCapsule={pluginNavCapsule}
          groupId={activeView.groupId}
          installedEntries={installedEntries}
          providers={providers}
          loadingCatalog={loadingCatalog}
          onRefresh={async () => {
            await runAction("refresh-installed", async () => {
              await onReloadExtensions();
              await onRefreshCatalog(true);
            });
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
          loggingInKeys={loggingInKeys}
          busyKeys={busyKeys}
          latestViewRef={latestView}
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
          speechStatus={speechStatus}
          speechProgress={speechProgress}
          onCancelSpeechInstall={handleCancelSpeechInstall}
          onUninstallSpeech={handleUninstallSpeech}
          onOpenSpeechSettings={handleOpenSpeechSettings}
        />
      )}

      <PluginsWorkbenchDialogs
        catalog={catalog}
        notice={dialogNotice}
        busyKeys={busyKeys}
        uninstallTarget={uninstallTarget}
        onCloseUninstall={() => setUninstallTarget(null)}
        onConfirmUninstall={handleUninstall}
        sourceManagerOpen={sourceManagerOpen}
        onSourceManagerOpenChange={(open) => {
          setDialogNotice(null);
          setSourceManagerOpen(open);
        }}
        mcpModalOpen={mcpModalOpen}
        onMcpModalOpenChange={(open) => {
          setDialogNotice(null);
          setMcpModalOpen(open);
        }}
        mcpPrefill={mcpPrefill}
        cliModalOpen={cliModalOpen}
        onCliModalOpenChange={(open) => {
          setDialogNotice(null);
          setCliModalOpen(open);
        }}
        restoreDialogFocus={restoreDialogFocus}
        runAction={runAction}
        showNotice={showNotice}
        onReloadExtensions={onReloadExtensions}
        onRefreshCatalog={onRefreshCatalog}
      />
    </div>
  );
}
