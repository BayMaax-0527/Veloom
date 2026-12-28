import { Compass, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { useFloatingToast } from "./FloatingToast.js";
import type {
  MarketplaceCatalogResponse,
  MarketplacePluginItem,
  PluginAuthProbeResult,
  PluginManifest,
  ProjectRecord,
  ProviderId,
  ProviderInfo,
  SkillInfo,
  SpeechInstallProgress,
  SpeechRuntimeStatus,
} from "@veloom/shared";
import type { InstalledPluginEntry, PluginsNavView } from "./PluginsSidebar.js";
export { buildInstalledPluginEntries } from "./PluginPresentation.js";
import { buildInstalledPluginGroups, getInstalledGroupLabel } from "./PluginPresentation.js";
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
import { PluginsSkillsDirectory, collectDirectorySkills } from "./PluginsSkillsDirectory.js";
import { PluginsWorkbenchCatalog } from "./PluginsWorkbenchCatalog.js";
import { PluginsWorkbenchDetail } from "./PluginsWorkbenchDetail.js";
import { PluginsWorkbenchDialogs } from "./PluginsWorkbenchDialogs.js";
import { ViewFilterStrip, type ViewFilterItem } from "./ViewFilterStrip.js";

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
  plugins,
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
  const authRequests = useRef(new Map<string, symbol>());
  const currentAuthProbes = useRef(authProbes);
  currentAuthProbes.current = authProbes;
  const [checkingAuth, setCheckingAuth] = useState<ReadonlyMap<string, PluginAuthProbeResult | null>>(
    new Map()
  );
  const [repeatProbes, setRepeatProbes] = useState<readonly string[]>([]);
  const pendingLogins = useRef(new Set<string>());
  const [loggingInKeys, setLoggingInKeys] = useState<ReadonlySet<string>>(() => new Set());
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
  const [speechStatus, setSpeechStatus] = useState<SpeechRuntimeStatus | null>(null);
  const [speechProgress, setSpeechProgress] = useState<SpeechInstallProgress | null>(null);

  const refreshSpeechStatus = useCallback(async () => {
    if (typeof window.veloom?.speech?.getStatus !== "function") return;
    try {
      const next = await window.veloom.speech.getStatus();
      if (!mounted.current) return;
      setSpeechStatus(next);
      if (
        next.progress &&
        (next.state === "downloading" || next.state === "extracting" || next.state === "verifying")
      ) {
        setSpeechProgress(next.progress);
      } else {
        setSpeechProgress(null);
      }
    } catch {
      // Ignore if speech IPC is unavailable in isolated test hosts.
    }
  }, []);

  useEffect(() => {
    void refreshSpeechStatus();
    const onFocus = () => void refreshSpeechStatus();
    window.addEventListener("focus", onFocus);
    const unsub =
      typeof window.veloom?.speech?.onInstallProgress === "function"
        ? window.veloom.speech.onInstallProgress((evt) => {
            if (!mounted.current) return;
            setSpeechProgress(evt);
            if (evt.state === "ready" || evt.state === "error" || evt.state === "not_installed") {
              void refreshSpeechStatus();
            } else {
              setSpeechStatus((prev) =>
                prev
                  ? {
                      ...prev,
                      state: evt.state,
                      progress: evt,
                    }
                  : prev
              );
            }
          })
        : undefined;
    return () => {
      window.removeEventListener("focus", onFocus);
      unsub?.();
    };
  }, [refreshSpeechStatus]);

  const searchTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      authRequests.current.clear();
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

  function startAuthRequest(key: string, checking = false, ignoreIntermediateProbes = false) {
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
      (ignoreIntermediateProbes || (currentAuthProbes.current[key] ?? null) === expected);
    return {
      current,
      publish(result: PluginAuthProbeResult) {
        if (current()) onUpdateAuthProbe(result, ignoreIntermediateProbes ? undefined : expected);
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
    if (currentAuthProbes.current[entry.key] || authRequests.current.has(entry.key)) return;
    if (
      entry.mcpServer ||
      entry.manifest?.cli ||
      (entry.sourceKind === "codex" && entry.authState === "needs_login")
    ) {
      void runAuthProbe(entry);
    }
  }, [activeDetail?.entry?.key, activeDetail?.entry?.enabled]);

  async function runAuthProbe(entry: InstalledPluginEntry) {
    if (!mounted.current || !entry.enabled) return;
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
    if (item.installSpec.kind === "speech_runtime") {
      if (openDetailAfter && latestView.current.kind === "marketplace") {
        openDetail(item.id, item);
      }
      await runAction("install:" + item.id, async () => {
        const res = await window.veloom.speech.install();
        await refreshSpeechStatus();
        if (res.ok) {
          showNotice(t("pc.workbench.speechInstalled"));
        } else if (
          !res.canceled &&
          res.error &&
          !/cancel/i.test(res.error) &&
          // i18n-allow-cjk: match backend Chinese cancellation error string
          !res.error.includes("取消")
        ) {
          showNotice(t("pc.workbench.speechInstallFailed", { error: res.error }), "error");
        }
      });
      return;
    }
    const from = latestView.current;
    await runAction("install:" + item.id, async () => {
      const res = await window.veloom.extensions.installMarketplaceItem(item);
      if (!res.ok) {
        showNotice(
          t("pc.workbench.installFailed", {
            name: item.displayName,
            error: res.error || t("pc.common.unknownError"),
          }),
          "error"
        );
        return;
      }
      const nextKey = res.installedMcpId
        ? `mcp:${res.installedMcpId}`
        : res.installedPluginId
          ? `veloom:${res.installedPluginId}`
          : item.sourceKind === "codex" || item.sourceKind === "antigravity"
            ? `ext:${item.id}`
            : item.id;

      // Publish the installer's authoritative authProbe BEFORE reloading extensions so
      // mounting the installed detail view doesn't race and overwrite cliInstallError details.
      if (res.authProbe && mounted.current) {
        onUpdateAuthProbe({ ...res.authProbe, pluginKey: nextKey }, null);
      }
      await onReloadExtensions();
      await onRefreshCatalog(item.sourceKind === "codex" || item.sourceKind === "antigravity");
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
          ? t("pc.workbench.installedNeedsLogin", { name: item.displayName })
          : res.authProbe?.state === "needs_config"
            ? t("pc.workbench.installedNeedsConfig", { name: item.displayName })
            : t("pc.workbench.installedReady", { name: item.displayName });
      showNotice(nextHint);
    });
  }

  async function handleOpenLogin(entry: InstalledPluginEntry, openExternal = true) {
    if (pendingLogins.current.has(entry.key)) return;
    const request = startAuthRequest(entry.key, false, true);
    pendingLogins.current.add(entry.key);
    setLoggingInKeys(new Set(pendingLogins.current));
    const origin = latestView.current;
    try {
      const targetKind = entry.mcpServer
        ? "mcp_oauth"
        : entry.manifest?.cli
          ? "cli"
          : entry.sourceKind === "codex"
            ? "codex_plugin"
            : entry.sourceKind === "antigravity"
              ? "agy_plugin"
              : "web_url";

      const profileKey = entry.manifest?.cli?.authProbe?.profileSettingKey;
      const cliProfile =
        authProbes[entry.key]?.activeProfile ??
        (profileKey ? entry.manifest?.settings?.[profileKey] : undefined);

      const res = await window.veloom.extensions.openPluginAuthWindow({
        pluginKey: entry.key,
        title: entry.displayName,
        targetKind,
        mcpServerId: entry.mcpServer?.id,
        mcpUrl: entry.mcpServer?.url,
        authUrl:
          authProbes[entry.key]?.authUrl || entry.manifest?.cli?.authProbe?.loginUrl || entry.homepageUrl,
        cliCommand: entry.manifest?.cli?.command,
        cliProfile: cliProfile || undefined,
        openExternal,
      });
      if (!request.current()) return;
      if (!res.ok) {
        showNotice(res.error || t("pc.workbench.loginOpenFailed"), "error");
        if (latestView.current === origin && entry.mcpServer) setConfigOpen(true);
      } else if (res.result) {
        request.publish(res.result);
        if (res.result.state === "ready") {
          await onReloadExtensions();
          showNotice(t("pc.workbench.loginReady", { name: entry.displayName }));
        } else {
          showNotice(t("pc.workbench.loginStarted", { name: entry.displayName }));
        }
      }
    } catch (err) {
      if (request.current()) showNotice(errorMessage(err), "error");
    } finally {
      request.finish();
      pendingLogins.current.delete(entry.key);
      if (mounted.current) setLoggingInKeys(new Set(pendingLogins.current));
    }
  }

  async function handleUninstall(entry: InstalledPluginEntry) {
    const origin = latestView.current;
    if (entry.manifest?.bundled) {
      showNotice(t("pc.workbench.bundledNoUninstall"), "error");
      return;
    }
    invalidateAuth(entry.key);
    if (entry.mcpServer) {
      await window.veloom.extensions.deleteMcpServer(entry.mcpServer.id);
    } else if (entry.manifest) {
      const res = await window.veloom.extensions.deletePlugin(entry.manifest.id);
      if (!res.ok) {
        showNotice(res.error || t("pc.workbench.uninstallFailed"), "error");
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
        showNotice(res.error || t("pc.workbench.uninstallFailed"), "error");
        return;
      }
    }
    await onReloadExtensions();
    await onRefreshCatalog(false);
    if (mounted.current && latestView.current === origin) onSelectView(returnView.current);
    showNotice(t("pc.workbench.uninstalled", { name: entry.displayName }));
  }

  async function handleToggleEnabled(entry: InstalledPluginEntry, nextEnabled: boolean) {
    if (
      entry.manifest?.id === "veloom.connector.mail" &&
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
        showNotice(res.error || t("pc.workbench.toggleFailed"), "error");
        return;
      }
    }
    await onReloadExtensions();
    await onRefreshCatalog(false);
    showNotice(
      nextEnabled
        ? t("pc.workbench.enabled", { name: entry.displayName })
        : t("pc.workbench.disabled", { name: entry.displayName })
    );
  }

  async function handleImportLocalPlugin() {
    await runAction("import-local-plugin", async () => {
      const res = await window.veloom.extensions.importSmartPluginFolder();
      if (!res.ok) {
        if (res.error) showNotice(res.error, "error");
        return;
      }
      await onReloadExtensions();
      showNotice(
        res.kind === "skill-pack"
          ? t("pc.workbench.importedSkillPack")
          : t("pc.workbench.importedLocalPlugin")
      );
    });
  }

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

  const speechInstalling =
    speechStatus?.state === "downloading" ||
    speechStatus?.state === "extracting" ||
    speechStatus?.state === "verifying";

  async function handleCancelSpeechInstall() {
    if (typeof window.veloom?.speech?.cancelInstall !== "function") return;
    await runAction("cancel-speech", async () => {
      await window.veloom.speech.cancelInstall();
      await refreshSpeechStatus();
      showNotice(t("pc.workbench.speechInstallCanceled"));
    });
  }

  async function handleUninstallSpeech() {
    if (typeof window.veloom?.speech?.uninstall !== "function") return;
    await runAction("install:runtime:speech", async () => {
      const res = await window.veloom.speech.uninstall();
      await refreshSpeechStatus();
      if (res.ok) showNotice(t("pc.workbench.speechUninstalled"));
      else showNotice(res.error || t("pc.workbench.speechUninstallFailed"), "error");
    });
  }

  function handleOpenSpeechSettings() {
    if (typeof window.veloom?.speech?.openSettings === "function") {
      void window.veloom.speech.openSettings();
    }
  }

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
      ? t("pc.workbench.returnTo", {
          label: getInstalledGroupLabel(returnView.current.groupId, providers),
        })
      : returnView.current.kind === "marketplace" && returnView.current.category
        ? returnView.current.category
        : t("pc.common.backToMarketplace");

  const pluginSubNavItems = useMemo<ViewFilterItem[]>(() => {
    void locale;
    const installedGroups = buildInstalledPluginGroups(installedEntries, providers);
    const skillsCount = collectDirectorySkills(skills, installedEntries).all.length;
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
        label: t("pc.nav.skills"),
        icon: Sparkles,
        count: skillsCount > 0 ? skillsCount : undefined,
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
  }, [activeView, installedEntries, onSelectView, providers, skills, locale, t]);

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
