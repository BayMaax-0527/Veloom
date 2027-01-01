import {
  BUILTIN_CALENDAR_PLUGIN_ID,
  BUILTIN_MAIL_PLUGIN_ID,
  type MarketplacePluginItem,
  type PluginAuthProbeResult,
  type PluginAuthState,
  type SpeechInstallProgress,
  type SpeechRuntimeStatus,
} from "@veloom/shared";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Blocks,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FolderOpen,
  KeyRound,
  Loader2,
  LogIn,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type React from "react";
import { useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { BundleService } from "./PluginBundleTools.js";
import {
  engineScopeLabel,
  type InstalledPluginEntry,
  PluginAvatar,
  type PluginsNavView,
} from "./PluginsSidebar.js";
import { PluginsWorkbenchDetailConfig } from "./PluginsWorkbenchDetailConfig.js";
import { ActionMenu, type ActivePluginDetail, manualReason } from "./PluginsWorkbenchHelpers.js";
import { SpeechMarketplacePanel } from "./SpeechMarketplacePanel.js";

export interface PluginsWorkbenchDetailProps {
  detailKey: string;
  activeDetail: ActivePluginDetail | null;
  returnLabel: string;
  onBack: () => void;
  configOpen: boolean;
  onToggleConfigOpen: () => void;
  authProbes: Record<string, PluginAuthProbeResult>;
  checkingAuth: ReadonlyMap<string, PluginAuthProbeResult | null>;
  loggingInKey?: string | null;
  loggingInKeys?: ReadonlySet<string>;
  busyKeys: ReadonlySet<string>;
  latestViewRef: React.RefObject<PluginsNavView>;
  onRunPromptInChat: (prompt: string) => void;
  onSearchOpenMarket: (displayName: string) => void;
  onOpenManualMcp: (displayName: string) => void;
  onInstallMarketItem: (item: MarketplacePluginItem, openDetailAfter?: boolean) => Promise<void>;
  onToggleEnabled: (entry: InstalledPluginEntry, nextEnabled: boolean) => Promise<void>;
  onRunAuthProbe: (entry: InstalledPluginEntry) => Promise<void>;
  onOpenLogin: (entry: InstalledPluginEntry, openExternal?: boolean) => Promise<void>;
  onRequestUninstall: (entry: InstalledPluginEntry) => void;
  invalidateAuth: (key: string) => void;
  recheckWithSavedConfig: (key: string) => void;
  runAction: (key: string, action: () => Promise<void>) => Promise<void>;
  showNotice: (text: string, kind?: "info" | "error") => void;
  onReloadExtensions: () => Promise<void>;
  speechStatus?: SpeechRuntimeStatus | null;
  speechProgress?: SpeechInstallProgress | null;
  onCancelSpeechInstall?: () => Promise<void>;
  onUninstallSpeech?: () => Promise<void>;
  onOpenSpeechSettings?: () => void;
}

export function PluginsWorkbenchDetail({
  detailKey,
  activeDetail,
  returnLabel,
  onBack,
  configOpen,
  onToggleConfigOpen,
  authProbes,
  checkingAuth,
  loggingInKey = null,
  loggingInKeys,
  busyKeys,
  latestViewRef,
  onRunPromptInChat,
  onSearchOpenMarket,
  onOpenManualMcp,
  onInstallMarketItem,
  onToggleEnabled,
  onRunAuthProbe,
  onOpenLogin,
  onRequestUninstall,
  invalidateAuth,
  recheckWithSavedConfig,
  runAction,
  showNotice,
  onReloadExtensions,
  speechStatus = null,
  speechProgress = null,
  onCancelSpeechInstall,
  onUninstallSpeech,
  onOpenSpeechSettings,
}: PluginsWorkbenchDetailProps) {
  const { t } = useT();
  const [expandedSkillsKey, setExpandedSkillsKey] = useState<string | null>(null);
  const configSectionRef = useRef<HTMLDivElement | null>(null);
  const showAllSkills = expandedSkillsKey === detailKey;

  if (!activeDetail) {
    return (
      <div className="vl-plugins-container">
        <div className="vl-mp-empty">
          <Blocks size={22} />
          <span>{t("pc.detail.notFound")}</span>
          <button type="button" className="vl-mp-secondary-btn" onClick={onBack}>
            {t("pc.common.backToMarketplace")}
          </button>
        </div>
      </div>
    );
  }

  function renderDetailPrimaryAction() {
    if (!activeDetail) return null;
    if (activeDetail.kind === "market") {
      const item = activeDetail.market;
      const busy = busyKeys.has("install:" + item.id);
      if (item.installSpec.kind === "speech_runtime") {
        const isReady = speechStatus?.state === "ready";
        const isDownloading =
          speechStatus?.state === "downloading" ||
          speechStatus?.state === "extracting" ||
          speechStatus?.state === "verifying";
        const pct = Math.max(
          0,
          Math.min(100, Math.round(speechProgress?.percent ?? speechStatus?.progress?.percent ?? 0))
        );
        if (isReady) {
          return (
            <button type="button" className="vl-mp-primary-btn" onClick={() => onOpenSpeechSettings?.()}>
              <Settings2 size={14} />
              <span>{t("pc.detail.openSpeechSettings")}</span>
            </button>
          );
        }
        if (isDownloading) {
          return (
            <button
              type="button"
              className="vl-mp-secondary-btn"
              onClick={() => void onCancelSpeechInstall?.()}
            >
              <X size={14} />
              <span>{t("pc.detail.speechDownloadingCancel", { percent: pct })}</span>
            </button>
          );
        }
        return (
          <button
            type="button"
            className="vl-mp-primary-btn"
            disabled={busy}
            onClick={() => void onInstallMarketItem(item, true)}
          >
            {busy ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}
            <span>{busy ? t("pc.common.installing") : t("pc.detail.installSpeech")}</span>
          </button>
        );
      }
      if (manualReason(item.installSpec)) {
        if (item.sourceKind === "codex") {
          return (
            <div className="vl-mp-action-cluster">
              <button
                type="button"
                className="vl-mp-secondary-btn"
                onClick={() => onSearchOpenMarket(item.displayName)}
              >
                <Search size={14} />
                <span>{t("pc.detail.searchUniversal")}</span>
              </button>
              {item.homepageUrl && (
                <button
                  type="button"
                  className="vl-mp-secondary-btn"
                  onClick={() => void getVeloomClient().files.openExternalUrl(item.homepageUrl!)}
                >
                  <ExternalLink size={13} />
                  <span>{t("pc.detail.viewHomepage")}</span>
                </button>
              )}
            </div>
          );
        }
        return (
          <button
            type="button"
            className="vl-mp-secondary-btn"
            onClick={() => onOpenManualMcp(item.displayName)}
          >
            <SlidersHorizontal size={14} />
            <span>{t("pc.detail.manualConfigMcp")}</span>
          </button>
        );
      }
      return (
        <button
          type="button"
          className="vl-mp-primary-btn"
          disabled={busy}
          onClick={() => void onInstallMarketItem(item, true)}
        >
          {busy ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}
          <span>{busy ? t("pc.common.installing") : t("pc.common.install")}</span>
        </button>
      );
    }

    const entry = activeDetail.entry;
    const probe = authProbes[entry.key];
    const effectiveState: PluginAuthState = !entry.enabled ? "disabled" : (probe?.state ?? entry.authState);
    const isChecking = checkingAuth.has(entry.key) && checkingAuth.get(entry.key) === (probe ?? null);
    const isLogging = Boolean(loggingInKeys?.has(entry.key) || loggingInKey === entry.key);
    const entryHasConfigCard = Boolean(
      entry.mcpServer ||
        entry.manifest?.id === BUILTIN_MAIL_PLUGIN_ID ||
        entry.manifest?.id === BUILTIN_CALENDAR_PLUGIN_ID ||
        entry.manifest?.cli
    );
    const entryConfigForcedOpen = Boolean(
      probe?.requiresOAuthClientConfig ||
        probe?.missingConfigKeys?.length ||
        entry.manifest?.id === BUILTIN_MAIL_PLUGIN_ID ||
        entry.manifest?.id === BUILTIN_CALENDAR_PLUGIN_ID
    );
    const scrollToConfigCard = () => {
      requestAnimationFrame(() => {
        const container = configSectionRef.current;
        if (!container) return;
        container.scrollIntoView({ behavior: "smooth", block: "nearest" });
        const focusable = container.querySelector<HTMLElement>(
          "input:not([disabled]):not([readonly]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])"
        );
        focusable?.focus({ preventScroll: true });
      });
    };
    const handleConfigurePrimaryClick = () => {
      if (!entryHasConfigCard) {
        void onRunAuthProbe(entry);
        return;
      }
      if (!configOpen && !entryConfigForcedOpen) {
        onToggleConfigOpen();
      }
      scrollToConfigCard();
    };

    if (!entry.enabled) {
      if (!entry.manifest && !entry.mcpServer && entry.sourceKind !== "antigravity") {
        return <span className="vl-mp-scope-tag">{t("common.disabled")}</span>;
      }
      return (
        <button
          type="button"
          className="vl-mp-primary-btn"
          disabled={busyKeys.has(entry.key)}
          onClick={() => void runAction(entry.key, () => onToggleEnabled(entry, true))}
        >
          <span>{t("pc.detail.reEnable")}</span>
        </button>
      );
    }

    if (isChecking || effectiveState === "checking") {
      return (
        <button
          type="button"
          className="vl-mp-secondary-btn"
          disabled={isChecking || busyKeys.has(entry.key)}
          onClick={() => void onRunAuthProbe(entry)}
        >
          <RefreshCw size={14} className={isChecking ? "spin" : undefined} />
          {isChecking ? t("pc.common.checking") : t("pc.detail.checkStatus")}
        </button>
      );
    }

    if (effectiveState === "needs_login") {
      const supportsBrowserLogin =
        Boolean(entry.mcpServer) ||
        Boolean(entry.manifest?.cli?.loginArgs?.length) ||
        Boolean(probe?.canOpenLoginWindow) ||
        entry.sourceKind === "codex" ||
        entry.sourceKind === "antigravity";
      if (!supportsBrowserLogin) {
        return (
          <button type="button" className="vl-mp-primary-btn" onClick={handleConfigurePrimaryClick}>
            <SlidersHorizontal size={14} />
            <span>{entryHasConfigCard ? t("pc.detail.configureAuth") : t("pc.detail.checkStatus")}</span>
          </button>
        );
      }
      return (
        <button
          type="button"
          className="vl-mp-primary-btn"
          title={t("pc.detail.browserLoginTitle")}
          aria-label={t("pc.detail.browserLoginTitle")}
          disabled={busyKeys.has(entry.key) || isLogging}
          onClick={() => void runAction(entry.key, () => onOpenLogin(entry, true))}
        >
          {isLogging ? <Loader2 size={14} className="spin" /> : <LogIn size={14} />}
          <span>{isLogging ? t("pc.auth.waitingBrowser") : t("pc.detail.browserLogin")}</span>
        </button>
      );
    }

    if (effectiveState === "needs_config" || effectiveState === "error") {
      const needsOAuthSetup = Boolean(probe?.requiresOAuthClientConfig);
      return (
        <button type="button" className="vl-mp-primary-btn" onClick={handleConfigurePrimaryClick}>
          {!entryHasConfigCard ? (
            <RefreshCw size={14} />
          ) : needsOAuthSetup ? (
            <LogIn size={14} />
          ) : (
            <SlidersHorizontal size={14} />
          )}
          <span>
            {!entryHasConfigCard
              ? t("pc.detail.checkStatus")
              : needsOAuthSetup
                ? t("pc.detail.configureLogin")
                : t("pc.detail.configure")}
          </span>
        </button>
      );
    }

    const hostManaged = entry.key.startsWith("ext:");
    const readyLabel = hostManaged
      ? t("common.enabled")
      : entry.mcpServer
        ? t("pc.detail.connected")
        : t("common.ready");
    return (
      <button
        type="button"
        className="vl-mp-ready-btn"
        disabled={isChecking || busyKeys.has(entry.key)}
        title={hostManaged ? t("pc.detail.hostManagedTip") : t("pc.detail.reprobeTip")}
        aria-label={hostManaged ? t("pc.detail.hostManagedTip") : t("pc.detail.reprobeTip")}
        onClick={() => void onRunAuthProbe(entry)}
      >
        {isChecking ? <Loader2 size={14} className="spin" /> : <CheckCircle2 size={14} />}
        <span>{readyLabel}</span>
      </button>
    );
  }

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
  const developer = entry?.developer ?? market?.developer ?? t("pc.detail.defaultDeveloper");
  const category = entry?.category ?? market?.category ?? t("pc.detail.defaultCategory");
  const version = entry?.version ?? market?.version;
  const capabilityLabels = entry?.capabilityLabels ?? market?.capabilityLabels;
  const defaultPrompts = entry?.defaultPrompts ?? market?.defaultPrompts ?? [];
  const detailSkills = entry?.skills ?? market?.skills ?? [];
  const visibleSkills = showAllSkills ? detailSkills : detailSkills.slice(0, 5);
  const remainingSkills = Math.max(0, detailSkills.length - visibleSkills.length);
  const installPath = entry?.installPath ?? market?.installPath;
  const homepageUrl = entry?.homepageUrl ?? market?.homepageUrl;
  const activeProbe = entry?.enabled ? authProbes[entry.key] : undefined;
  const configForcedOpen = Boolean(
    isInstalled &&
      entry &&
      (activeProbe?.requiresOAuthClientConfig ||
        activeProbe?.missingConfigKeys?.length ||
        entry.manifest?.id === BUILTIN_MAIL_PLUGIN_ID ||
        entry.manifest?.id === BUILTIN_CALENDAR_PLUGIN_ID)
  );
  const canToggleConfig = Boolean(
    isInstalled && entry && !configForcedOpen && (entry.mcpServer || entry.manifest?.cli)
  );
  const endpointLabel =
    entry?.mcpServer?.url ??
    (market?.installSpec.kind === "mcp_http" ? market.installSpec.url : undefined) ??
    (market?.installSpec.kind === "repo_plugin"
      ? `${market.installSpec.repoUrl}/tree/${market.installSpec.repoBranch}/${market.installSpec.repoSubdir}`
      : undefined) ??
    entry?.mcpServer?.command ??
    entry?.manifest?.cli?.command ??
    (market?.installSpec.kind === "cli_connector"
      ? market.installSpec.npmPackage
        ? `${market.installSpec.command} (${market.installSpec.npmPackage})`
        : market.installSpec.command
      : undefined) ??
    (market?.installSpec.kind === "mcp_stdio"
      ? `${market.installSpec.command} ${market.installSpec.args.join(" ")}`
      : undefined) ??
    installPath;

  return (
    <>
      <div className="vl-catalog-toolbar" role="toolbar" aria-label={t("titlebar.bcPluginDetail")}>
        <div className="vl-catalog-start">
          <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={onBack}>
            <ArrowLeft size={15} />
            <span>{returnLabel}</span>
          </button>
        </div>
      </div>

      <div className="vl-plugins-container vl-plugin-detail-container">
        {/* Hero Row with In-Place Primary Action State Machine */}
        <header className="vl-detail-hero">
          <div className="vl-detail-hero-left">
            <PluginAvatar
              name={displayName}
              brandColor={brandColor}
              logoUrl={logoUrl}
              logoFallbacks={logoFallbacks}
              size={52}
            />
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
                  <button
                    type="button"
                    className="vl-icon-button"
                    aria-label={t("sidebar.moreActions")}
                    title={t("sidebar.moreActions")}
                  >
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
                          void runAction(entry.key, () => onToggleEnabled(entry, !entry.enabled));
                        }}
                      >
                        <Check size={14} />
                        <span>
                          {entry.enabled ? t("pc.detail.disablePlugin") : t("pc.detail.enablePlugin")}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="vl-dropdown-item"
                      role="menuitem"
                      disabled={!entry.enabled || busyKeys.has(entry.key)}
                      onClick={() => {
                        close();
                        void onRunAuthProbe(entry);
                      }}
                    >
                      <RefreshCw size={14} />
                      <span>{t("pc.detail.recheckStatus")}</span>
                    </button>
                    {canToggleConfig && (
                      <button
                        type="button"
                        className="vl-dropdown-item"
                        role="menuitem"
                        onClick={() => {
                          close();
                          onToggleConfigOpen();
                        }}
                      >
                        <SlidersHorizontal size={14} />
                        <span>{configOpen ? t("pc.detail.collapseConfig") : t("pc.detail.editConfig")}</span>
                      </button>
                    )}
                    {entry.enabled &&
                      ((entry.mcpServer?.transport === "http" &&
                        (activeProbe?.canOpenLoginWindow ||
                          entry.mcpServer.hasOAuthToken ||
                          Boolean(entry.mcpServer.oauthClientId))) ||
                        Boolean(entry.manifest?.cli?.loginArgs?.length)) && (
                        <button
                          type="button"
                          className="vl-dropdown-item"
                          role="menuitem"
                          disabled={busyKeys.has(entry.key)}
                          onClick={() => {
                            close();
                            void runAction(entry.key, () => onOpenLogin(entry, true));
                          }}
                        >
                          <LogIn size={14} />
                          <span>
                            {entry.mcpServer?.hasOAuthToken
                              ? t("pc.detail.reloginInBrowser")
                              : t("pc.auth.loginInBrowser")}
                          </span>
                        </button>
                      )}
                    {entry.mcpServer?.hasOAuthToken && (
                      <button
                        type="button"
                        className="vl-dropdown-item"
                        role="menuitem"
                        disabled={busyKeys.has(entry.key)}
                        onClick={() =>
                          void runAction(entry.key, async () => {
                            close();
                            invalidateAuth(entry.key);
                            const result = await getVeloomClient().extensions.clearMcpAuthToken(
                              entry.mcpServer!.id
                            );
                            if (!result.ok) throw new Error(t("pc.detail.clearTokenFailed"));
                            await onReloadExtensions();
                            recheckWithSavedConfig(entry.key);
                            showNotice(t("pc.detail.clearTokenSuccess", { name: entry.displayName }));
                          })
                        }
                      >
                        <KeyRound size={14} />
                        <span>{t("pc.detail.clearSavedToken")}</span>
                      </button>
                    )}
                    {installPath && (
                      <button
                        type="button"
                        className="vl-dropdown-item"
                        role="menuitem"
                        onClick={() => {
                          close();
                          void getVeloomClient().extensions.revealExtensionPath(installPath);
                        }}
                      >
                        <FolderOpen size={14} />
                        <span>{t("pc.detail.revealInFinder")}</span>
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
                            onRequestUninstall(entry);
                          }}
                        >
                          <Trash2 size={14} />
                          <span>{t("pc.detail.uninstallPlugin")}</span>
                        </button>
                      </>
                    )}
                  </>
                )}
              </ActionMenu>
            )}
          </div>
        </header>

        {market && manualReason(market.installSpec) && (
          <p className="vl-detail-status-strip">{manualReason(market.installSpec)}</p>
        )}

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
            <span className="vl-detail-status-text">
              {activeProbe.accountLabel ? `${activeProbe.accountLabel} · ` : ""}
              {activeProbe.detail}
            </span>
            {activeProbe.deviceCode && (
              <button
                type="button"
                className="vl-mp-secondary-btn"
                onClick={() => {
                  const code = activeProbe.deviceCode!;
                  void navigator.clipboard
                    .writeText(code)
                    .then(() => showNotice(t("pc.detail.deviceCodeCopied", { code })))
                    .catch(() => showNotice(t("pc.detail.deviceCodeCopyFailed"), "error"));
                }}
              >
                <Copy size={12} />
                <span>{t("pc.detail.copyDeviceCode", { code: activeProbe.deviceCode })}</span>
              </button>
            )}
          </div>
        )}

        {!!entry?.manifest?.mcpServers?.length && (
          <section className="vl-detail-config-card">
            <h3>{t("pc.detail.mcpServices")}</h3>
            {entry.manifest.mcpServers.map((server) => (
              <BundleService key={server.id} server={server} enabled={entry.enabled} />
            ))}
          </section>
        )}

        {market?.installSpec.kind === "speech_runtime" && (
          <SpeechMarketplacePanel
            status={speechStatus}
            progress={speechProgress}
            busy={busyKeys.has("install:" + market.id)}
            onInstall={() => void onInstallMarketItem(market, true)}
            onCancelInstall={() => void onCancelSpeechInstall?.()}
            onUninstall={() => void onUninstallSpeech?.()}
            onOpenSettings={() => onOpenSpeechSettings?.()}
          />
        )}

        {/* Inline Configuration Panel (MCP / Mail / Calendar / Generic CLI) */}
        {isInstalled && entry && (
          <div ref={configSectionRef}>
            <PluginsWorkbenchDetailConfig
              open={configOpen || configForcedOpen}
              entry={entry}
              authProbe={activeProbe}
              checkingAuth={checkingAuth.has(entry.key)}
              loggingIn={Boolean(loggingInKeys?.has(entry.key) || loggingInKey === entry.key)}
              busyKeys={busyKeys}
              latestViewRef={latestViewRef}
              onRunAuthProbe={() => void onRunAuthProbe(entry)}
              onOpenLogin={(openExternal) => onOpenLogin(entry, openExternal)}
              invalidateAuth={invalidateAuth}
              recheckWithSavedConfig={recheckWithSavedConfig}
              runAction={runAction}
              showNotice={showNotice}
              onReloadExtensions={onReloadExtensions}
            />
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
              <span>{t("pc.nav.skills")}</span>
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
                      title={t("pc.detail.revealInFinder")}
                      aria-label={t("pc.detail.revealInFinder")}
                      onClick={() => void getVeloomClient().extensions.revealExtensionPath(sk.path!)}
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
                  onClick={() => setExpandedSkillsKey(detailKey)}
                >
                  <Sparkles size={13} />
                  <span>
                    {t("pc.detail.moreSkills", {
                      name: detailSkills[5]?.name ?? "",
                      count: remainingSkills,
                    })}
                  </span>
                </button>
              )}
            </div>
          </section>
        )}

        {/* Metadata Information Table (1:1 Screenshot 1!) */}
        <section className="vl-detail-section">
          <h2 className="vl-detail-section-title">{t("pc.detail.infoHeading")}</h2>
          <dl className="vl-detail-info-grid">
            <dt>{t("pc.detail.infoEngine")}</dt>
            <dd>{engineScopeLabel(engineScope)}</dd>
            {capabilityLabels && capabilityLabels.length > 0 && (
              <>
                <dt>{t("pc.detail.infoCapabilities")}</dt>
                <dd>{capabilityLabels.join(", ")}</dd>
              </>
            )}
            <dt>{t("pc.detail.infoDeveloper")}</dt>
            <dd>{developer}</dd>
            <dt>{t("pc.detail.infoCategory")}</dt>
            <dd>{category}</dd>
            <dt>{t("pc.detail.infoSource")}</dt>
            <dd>{sourceName}</dd>
            {entry?.manifest && detailSkills.length > 0 && (
              <>
                <dt>{t("pc.detail.infoDisableScope")}</dt>
                <dd>{t("pc.detail.infoDisableScopeDesc")}</dd>
              </>
            )}
            {entry?.key.startsWith("ext:") ? (
              <>
                <dt>{t("pc.detail.infoConfirm")}</dt>
                <dd>{t("pc.detail.infoConfirmDesc")}</dd>
              </>
            ) : null}
            {version && (
              <>
                <dt>{t("pc.detail.infoVersion")}</dt>
                <dd className="mono">{version}</dd>
              </>
            )}
            {endpointLabel && (
              <>
                <dt>
                  {entry?.mcpServer?.transport === "http"
                    ? t("pc.detail.infoEndpoint")
                    : t("pc.detail.infoPathOrCmd")}
                </dt>
                <dd className="mono">{endpointLabel}</dd>
              </>
            )}
            {homepageUrl && (
              <>
                <dt>{t("pc.detail.infoHomepage")}</dt>
                <dd>
                  <button
                    type="button"
                    className="vl-inline-link"
                    onClick={() => void getVeloomClient().files.openExternalUrl(homepageUrl)}
                  >
                    {homepageUrl}
                    <ExternalLink size={12} />
                  </button>
                </dd>
              </>
            )}
          </dl>
        </section>
      </div>
    </>
  );
}
