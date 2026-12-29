import type { MarketplacePluginItem, PluginAuthProbeResult } from "@veloom/shared";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import type { InstalledPluginEntry, PluginsNavView } from "./PluginsSidebar.js";
import {
  type ActivePluginDetail,
  errorMessage,
  manualReason,
  probeInstalledPluginAuth,
} from "./PluginsWorkbenchHelpers.js";

export interface UsePluginsWorkbenchActionsOptions {
  activeView: PluginsNavView;
  activeDetail: ActivePluginDetail | null;
  installedEntries: InstalledPluginEntry[];
  authProbes: Record<string, PluginAuthProbeResult>;
  getAuthProbeTarget?: (key: string) => string | undefined;
  onUpdateAuthProbe: (probe: PluginAuthProbeResult, expected?: PluginAuthProbeResult | null) => void;
  onReloadExtensions: () => Promise<void>;
  onRefreshCatalog: (forceRefresh?: boolean, query?: string) => Promise<void>;
  onSelectView: (view: PluginsNavView) => void;
  confirmDisableLoom?: () => boolean | Promise<boolean>;
  mountedRef: React.RefObject<boolean>;
  latestViewRef: React.RefObject<PluginsNavView>;
  returnViewRef: React.MutableRefObject<PluginsNavView>;
  returnFocusRef: React.MutableRefObject<string | null>;
  positionsRef: React.MutableRefObject<Map<string, number>>;
  workbenchRef: React.RefObject<HTMLDivElement | null>;
  desiredConfigKeyRef: React.MutableRefObject<string | null>;
  pageKey: string;
  setConfigOpen: React.Dispatch<React.SetStateAction<boolean>>;
  openDetail: (key: string, item: MarketplacePluginItem) => void;
  handleInstallSpeech: (itemId: string) => Promise<void>;
  runAction: (key: string, action: () => Promise<void>) => Promise<void>;
  showNotice: (text: string, kind?: "info" | "error") => void;
}

export function usePluginsWorkbenchActions({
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
  mountedRef,
  latestViewRef,
  returnViewRef,
  returnFocusRef,
  positionsRef,
  workbenchRef,
  desiredConfigKeyRef,
  pageKey,
  setConfigOpen,
  openDetail,
  handleInstallSpeech,
  runAction,
  showNotice,
}: UsePluginsWorkbenchActionsOptions) {
  const { t } = useT();
  const authRequests = useRef(new Map<string, symbol>());
  const currentAuthProbes = useRef(authProbes);
  currentAuthProbes.current = authProbes;
  const getAuthProbeTargetRef = useRef(getAuthProbeTarget);
  getAuthProbeTargetRef.current = getAuthProbeTarget;
  const onUpdateAuthProbeRef = useRef(onUpdateAuthProbe);
  onUpdateAuthProbeRef.current = onUpdateAuthProbe;
  const [checkingAuth, setCheckingAuth] = useState<ReadonlyMap<string, PluginAuthProbeResult | null>>(
    new Map()
  );
  const [repeatProbes, setRepeatProbes] = useState<readonly string[]>([]);
  const pendingLogins = useRef(new Set<string>());
  const [loggingInKeys, setLoggingInKeys] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    const requests = authRequests.current;
    return () => {
      requests.clear();
    };
  }, []);

  const invalidateAuth = useCallback(
    (key: string) => {
      authRequests.current.delete(key);
      if (!mountedRef.current) return;
      setCheckingAuth((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
    },
    [mountedRef]
  );

  const startAuthRequest = useCallback(
    (key: string, checking = false, ignoreIntermediateProbes = false) => {
      const ticket = Symbol(key);
      const expected = currentAuthProbes.current[key] ?? null;
      const target = getAuthProbeTargetRef.current?.(key);
      if (checking) setCheckingAuth((prev) => new Map(prev).set(key, expected));
      else invalidateAuth(key);
      authRequests.current.set(key, ticket);
      const ownsRequest = () => mountedRef.current && authRequests.current.get(key) === ticket;
      const current = () =>
        ownsRequest() &&
        getAuthProbeTargetRef.current?.(key) === target &&
        (ignoreIntermediateProbes || (currentAuthProbes.current[key] ?? null) === expected);
      return {
        current,
        publish(result: PluginAuthProbeResult) {
          if (current())
            onUpdateAuthProbeRef.current(result, ignoreIntermediateProbes ? undefined : expected);
        },
        finish() {
          if (ownsRequest()) invalidateAuth(key);
        },
      };
    },
    [invalidateAuth, mountedRef]
  );

  const runAuthProbe = useCallback(
    async (entry: InstalledPluginEntry) => {
      if (!mountedRef.current || !entry.enabled) return;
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
    },
    [mountedRef, startAuthRequest]
  );

  useEffect(() => {
    if (!repeatProbes.length) return;
    setRepeatProbes([]);
    for (const entry of installedEntries) {
      if (repeatProbes.includes(entry.key)) void runAuthProbe(entry);
    }
  }, [repeatProbes, installedEntries, runAuthProbe]);

  const recheckWithSavedConfig = useCallback(
    (key: string) => {
      if (mountedRef.current) {
        setRepeatProbes((pending) => (pending.includes(key) ? pending : [...pending, key]));
      }
    },
    [mountedRef]
  );

  const activeInstalledEntry = activeDetail?.kind === "installed" ? activeDetail.entry : null;
  const activeInstalledEntryRef = useRef<InstalledPluginEntry | null>(activeInstalledEntry);
  activeInstalledEntryRef.current = activeInstalledEntry;
  const activeInstalledKey = activeInstalledEntry?.key ?? null;
  const activeInstalledEnabled = Boolean(activeInstalledEntry?.enabled);

  useEffect(() => {
    const entry = activeInstalledEntryRef.current;
    if (!activeInstalledKey || !activeInstalledEnabled || !entry) return;
    if (currentAuthProbes.current[entry.key] || authRequests.current.has(entry.key)) return;
    if (
      entry.mcpServer ||
      entry.manifest?.cli ||
      (entry.sourceKind === "codex" && entry.authState === "needs_login")
    ) {
      void runAuthProbe(entry);
    }
  }, [activeInstalledKey, activeInstalledEnabled, runAuthProbe]);

  async function handleInstallMarketItem(item: MarketplacePluginItem, openDetailAfter = false) {
    if (manualReason(item.installSpec)) return;
    if (item.installSpec.kind === "speech_runtime") {
      if (openDetailAfter && latestViewRef.current.kind === "marketplace") {
        openDetail(item.id, item);
      }
      await handleInstallSpeech(item.id);
      return;
    }
    const from = latestViewRef.current;
    await runAction("install:" + item.id, async () => {
      const res = await getVeloomClient().extensions.installMarketplaceItem(item);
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
      if (res.authProbe && mountedRef.current) {
        onUpdateAuthProbe({ ...res.authProbe, pluginKey: nextKey }, null);
      }
      await onReloadExtensions();
      await onRefreshCatalog(item.sourceKind === "codex" || item.sourceKind === "antigravity");
      if (
        mountedRef.current &&
        latestViewRef.current === from &&
        (openDetailAfter || activeView.kind === "detail")
      ) {
        if (from.kind === "marketplace") {
          returnViewRef.current = from;
          returnFocusRef.current = item.id;
          positionsRef.current.set(pageKey, workbenchRef.current?.scrollTop ?? 0);
        }
        if (res.authProbe?.state === "needs_config") desiredConfigKeyRef.current = nextKey;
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
    const origin = latestViewRef.current;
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

      const res = await getVeloomClient().extensions.openPluginAuthWindow({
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
        if (latestViewRef.current === origin && entry.mcpServer) setConfigOpen(true);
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
      if (mountedRef.current) setLoggingInKeys(new Set(pendingLogins.current));
    }
  }

  async function handleUninstall(entry: InstalledPluginEntry) {
    const origin = latestViewRef.current;
    if (entry.manifest?.bundled) {
      showNotice(t("pc.workbench.bundledNoUninstall"), "error");
      return;
    }
    invalidateAuth(entry.key);
    const extensions = getVeloomClient().extensions;
    if (entry.mcpServer) {
      await extensions.deleteMcpServer(entry.mcpServer.id);
    } else if (entry.manifest) {
      const res = await extensions.deletePlugin(entry.manifest.id);
      if (!res.ok) {
        showNotice(res.error || t("pc.workbench.uninstallFailed"), "error");
        return;
      }
    } else if (entry.marketplaceItem) {
      const pluginId =
        entry.marketplaceItem.installSpec.kind === "codex_plugin"
          ? entry.marketplaceItem.installSpec.pluginId
          : entry.marketplaceItem.name;
      const res = await extensions.uninstallExternalPlugin({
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
    if (mountedRef.current && latestViewRef.current === origin) onSelectView(returnViewRef.current);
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
    const extensions = getVeloomClient().extensions;
    if (entry.manifest) {
      await extensions.togglePlugin(entry.manifest.id, nextEnabled);
    } else if (entry.mcpServer) {
      await extensions.toggleMcpServer(entry.mcpServer.id, nextEnabled);
    } else if (entry.sourceKind === "antigravity" && entry.marketplaceItem) {
      const res = await extensions.toggleExternalPlugin({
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
      const res = await getVeloomClient().extensions.importSmartPluginFolder();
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

  return {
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
  };
}
