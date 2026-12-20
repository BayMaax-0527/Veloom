import type React from "react";
import { useEffect, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Blocks,
  Check,
  Copy,
  CheckCircle2,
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
import {
  BUILTIN_CALENDAR_PLUGIN_ID,
  BUILTIN_MAIL_PLUGIN_ID,
  type LoomProfile,
  type MarketplacePluginItem,
  type PluginAuthProbeResult,
  type PluginAuthState,
  type PluginManifest,
  type ProjectRecord,
  type ProviderInfo,
  type SpeechInstallProgress,
  type SpeechRuntimeStatus,
} from "@veloom/shared";
import {
  engineScopeLabel,
  PluginAvatar,
  type InstalledPluginEntry,
  type PluginsNavView,
} from "./PluginsSidebar.js";
import { BundleService } from "./PluginBundleTools.js";
import { ActionMenu, manualReason, type ActivePluginDetail } from "./PluginsWorkbenchHelpers.js";
import { PluginsWorkbenchDetailConfig } from "./PluginsWorkbenchDetailConfig.js";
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
  loggingInKey: string | null;
  busyKeys: ReadonlySet<string>;
  plugins: PluginManifest[];
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  latestViewRef: React.RefObject<PluginsNavView>;
  activeLoom?: LoomProfile | null;
  onOpenLoom: () => void;
  onPickLoomDir?: () => Promise<boolean>;
  onRebuildLoomIndex?: () => Promise<boolean>;
  onJumpToSchedules: () => void;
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
  loggingInKey,
  busyKeys,
  plugins: _plugins,
  project: _project,
  providers: _providers,
  latestViewRef,
  activeLoom: _activeLoom,
  onOpenLoom: _onOpenLoom,
  onPickLoomDir: _onPickLoomDir,
  onRebuildLoomIndex: _onRebuildLoomIndex,
  onJumpToSchedules: _onJumpToSchedules,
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
  const [showAllSkills, setShowAllSkills] = useState(false);

  useEffect(() => {
    setShowAllSkills(false);
  }, [detailKey]);

  if (!activeDetail) {
    return (
      <div className="vl-plugins-container">
        <div className="vl-mp-empty">
          <Blocks size={22} />
          <span>未找到该插件，可能已被卸载或移除</span>
          <button type="button" className="vl-mp-secondary-btn" onClick={onBack}>
            返回插件市场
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
              <span>前往语音设置</span>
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
              <span>下载中 {pct}% · 取消</span>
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
            <span>{busy ? "安装中…" : "安装离线语音包"}</span>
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
                <span>在 Veloom 插件库查找通用版</span>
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
            onClick={() => onOpenManualMcp(item.displayName)}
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
          onClick={() => void onInstallMarketItem(item, true)}
        >
          {busy ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}
          <span>{busy ? "安装中…" : "安装"}</span>
        </button>
      );
    }

    const entry = activeDetail.entry;
    const probe = authProbes[entry.key];
    const effectiveState: PluginAuthState = !entry.enabled ? "disabled" : (probe?.state ?? entry.authState);
    const isChecking = checkingAuth.has(entry.key) && checkingAuth.get(entry.key) === (probe ?? null);
    const isLogging = loggingInKey === entry.key;

    if (!entry.enabled) {
      if (!entry.manifest && !entry.mcpServer && entry.sourceKind !== "antigravity") {
        return <span className="vl-mp-scope-tag">已停用</span>;
      }
      return (
        <button
          type="button"
          className="vl-mp-primary-btn"
          disabled={busyKeys.has(entry.key)}
          onClick={() => void runAction(entry.key, () => onToggleEnabled(entry, true))}
        >
          <span>重新启用</span>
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
          {isChecking ? "检测中…" : "检测状态"}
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
          <button type="button" className="vl-mp-primary-btn" onClick={onToggleConfigOpen}>
            <SlidersHorizontal size={14} />
            <span>配置授权</span>
          </button>
        );
      }
      return (
        <button
          type="button"
          className="vl-mp-primary-btn"
          title="直接拉起系统默认浏览器完成登录与授权（支持复用已有登录态、快捷登录与 Passkey），完成后自动接续就绪"
          disabled={busyKeys.has(entry.key) || isLogging}
          onClick={() => void runAction(entry.key, () => onOpenLogin(entry, true))}
        >
          {isLogging ? <Loader2 size={14} className="spin" /> : <LogIn size={14} />}
          <span>{isLogging ? "等待浏览器授权…" : "浏览器登录"}</span>
        </button>
      );
    }

    if (effectiveState === "needs_config" || effectiveState === "error") {
      const needsOAuthSetup = Boolean(probe?.requiresOAuthClientConfig);
      return (
        <button type="button" className="vl-mp-primary-btn" onClick={onToggleConfigOpen}>
          {needsOAuthSetup ? <LogIn size={14} /> : <SlidersHorizontal size={14} />}
          <span>{needsOAuthSetup ? "配置登录" : "配置"}</span>
        </button>
      );
    }

    const hostManaged = entry.key.startsWith("ext:");
    const readyLabel = hostManaged ? "已启用" : entry.mcpServer ? "已连接" : "已就绪";
    return (
      <button
        type="button"
        className="vl-mp-ready-btn"
        disabled={isChecking || busyKeys.has(entry.key)}
        title={hostManaged ? "检测宿主状态。具体账号与操作权限由引擎管理。" : "点击重新探测连接与授权状态"}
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
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="插件详情">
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
                          void runAction(entry.key, () => onToggleEnabled(entry, !entry.enabled));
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
                        void onRunAuthProbe(entry);
                      }}
                    >
                      <RefreshCw size={14} />
                      <span>重新检测状态</span>
                    </button>
                    {(entry.mcpServer ||
                      entry.manifest?.id === BUILTIN_MAIL_PLUGIN_ID ||
                      entry.manifest?.id === BUILTIN_CALENDAR_PLUGIN_ID ||
                      entry.manifest?.cli) && (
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
                        <span>{configOpen ? "收起配置面板" : "编辑配置"}</span>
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
                            {entry.mcpServer?.hasOAuthToken ? "在默认浏览器重新登录" : "在默认浏览器登录"}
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
                            const result = await window.veloom.extensions.clearMcpAuthToken(
                              entry.mcpServer!.id
                            );
                            if (!result.ok) throw new Error("清除授权令牌失败。");
                            await onReloadExtensions();
                            recheckWithSavedConfig(entry.key);
                            showNotice(`已清除「${entry.displayName}」的授权令牌。`);
                          })
                        }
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
                            onRequestUninstall(entry);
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
                    .then(() => showNotice(`已复制授权校验码：${code}`))
                    .catch(() => showNotice("复制失败，请手动输入校验码", "error"));
                }}
              >
                <Copy size={12} />
                <span>复制校验码 {activeProbe.deviceCode}</span>
              </button>
            )}
          </div>
        )}

        {!!entry?.manifest?.mcpServers?.length && (
          <section className="vl-detail-config-card">
            <h3>MCP 服务</h3>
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
          <PluginsWorkbenchDetailConfig
            open={
              configOpen ||
              Boolean(activeProbe?.requiresOAuthClientConfig) ||
              Boolean(activeProbe?.missingConfigKeys?.length) ||
              entry.manifest?.id === BUILTIN_MAIL_PLUGIN_ID ||
              entry.manifest?.id === BUILTIN_CALENDAR_PLUGIN_ID
            }
            entry={entry}
            authProbe={activeProbe}
            checkingAuth={checkingAuth.has(entry.key)}
            loggingIn={loggingInKey === entry.key}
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
            {entry?.manifest && detailSkills.length > 0 && (
              <>
                <dt>停用范围</dt>
                <dd>仅停用此插件。单独安装的同名技能仍可使用。</dd>
              </>
            )}
            {entry?.key.startsWith("ext:") ? (
              <>
                <dt>操作确认</dt>
                <dd>引擎自带工具由对应引擎管理权限。</dd>
              </>
            ) : null}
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
      </div>
    </>
  );
}
