import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  ArrowLeft,
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  FolderOpen,
  Loader2,
  RefreshCw,
  Search,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import type {
  CliCatalogItem,
  CliCatalogResponse,
  CliInstallEvent,
  ProviderInfo,
} from "../../../shared/src/Types.js";
import { SettingsCliAuthPanel } from "./SettingsCliAuthPanel.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";

type CatalogTab = "curated" | "acp_registry" | "hidden";

interface SettingsCliAddDialogProps {
  open: boolean;
  initialTab?: CatalogTab;
  onOpenChange: (open: boolean) => void;
  onProvidersChanged: () => Promise<void>;
  onNotice: (message: string | null) => void;
}

export function SettingsCliAddDialog({
  open,
  initialTab = "curated",
  onOpenChange,
  onProvidersChanged,
  onNotice,
}: SettingsCliAddDialogProps) {
  const [catalog, setCatalog] = useState<CliCatalogResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<CatalogTab>(initialTab);
  const [query, setQuery] = useState("");
  const [selectedItem, setSelectedItem] = useState<CliCatalogItem | null>(null);
  const [selectedOptionId, setSelectedOptionId] = useState<string>("");
  const [installScope, setInstallScope] = useState<"global" | "custom">("global");
  const [customDir, setCustomDir] = useState("");
  const [installing, setInstalling] = useState(false);
  const [installPhaseText, setInstallPhaseText] = useState<string | null>(null);
  const [installLogs, setInstallLogs] = useState("");
  const [installError, setInstallError] = useState<string | null>(null);
  const [installedProvider, setInstalledProvider] = useState<ProviderInfo | null>(null);
  const logRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setSelectedItem(null);
    setInstalledProvider(null);
    setInstallError(null);
    setInstallLogs("");
    setInstallPhaseText(null);
    void loadCatalog(false);
  }, [open, initialTab]);

  useEffect(() => {
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [installLogs]);

  useEffect(() => {
    if (!open) return;
    return window.veloom.providers.onCliInstallEvent((ev: CliInstallEvent) => {
      if (!selectedItem || ev.providerId !== selectedItem.id) return;
      if (ev.message) setInstallPhaseText(ev.message);
      if (ev.logChunk) {
        setInstallLogs((prev) => `${prev}${ev.logChunk}`.slice(-8000));
      }
      if (ev.phase === "done") {
        setInstalling(false);
        setInstallError(null);
        if (ev.provider) setInstalledProvider(ev.provider);
      } else if (ev.phase === "error") {
        setInstalling(false);
        setInstallError(ev.error || "安装失败");
      } else if (ev.phase === "canceled") {
        setInstalling(false);
        setInstallPhaseText("已取消安装");
      }
    });
  }, [open, selectedItem]);

  async function loadCatalog(forceRefresh: boolean) {
    setLoading(true);
    try {
      const res = await window.veloom.providers.getCliCatalog(forceRefresh);
      setCatalog(res);
      setCustomDir((prev) => prev || res.currentInstallDir || res.defaultCustomInstallDir);
      if (res.currentInstallDir) {
        setInstallScope("custom");
      }
    } catch (err) {
      onNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  function openItemSetup(item: CliCatalogItem) {
    setSelectedItem(item);
    const defaultOpt = item.installOptions.find((o) => o.defaultSelected) ?? item.installOptions[0];
    setSelectedOptionId(defaultOpt?.id ?? "");
    setInstallError(null);
    setInstallLogs("");
    setInstallPhaseText(null);
    setInstalledProvider(
      item.installed && item.ready
        ? {
            id: item.id,
            label: item.label,
            vendor: item.vendor,
            protocol: item.protocol,
            kind: "acp",
            cliInstalled: true,
            cliPath: item.cliPath,
            cliVersion: item.version ?? null,
            adapterAvailable: item.adapterAvailable,
            launchCommand: item.cliPath,
            launchArgs: item.launchArgs ?? [],
            ready: item.ready,
            authStatus: item.authStatus,
            authDetail: item.authDetail ?? null,
          }
        : null
    );
  }

  async function handleStartInstall() {
    if (!selectedItem) return;
    setInstalling(true);
    setInstallError(null);
    setInstallLogs("");
    setInstallPhaseText(`正在准备安装 ${selectedItem.label}…`);
    try {
      const res = await window.veloom.providers.installCli({
        providerId: selectedItem.id,
        installOptionId: selectedOptionId || undefined,
        scope: installScope,
        customDir: installScope === "custom" ? customDir.trim() || catalog?.defaultCustomInstallDir : null,
      });
      if (!res.ok) {
        setInstallError(res.error || "安装未完成");
        return;
      }
      if (res.provider) {
        setInstalledProvider(res.provider);
      }
      await onProvidersChanged();
      await loadCatalog(false);
      onNotice(`${selectedItem.label} 已安装完成，可立即点击“登录授权”完成浏览器登录。`);
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstalling(false);
    }
  }

  async function handleInstallAdapter(item: CliCatalogItem) {
    openItemSetup(item);
    setInstalling(true);
    setInstallError(null);
    setInstallLogs("");
    setInstallPhaseText(`正在为 ${item.label} 补齐官方 ACP 适配器…`);
    try {
      const res = await window.veloom.providers.installCliAdapter(item.id);
      if (!res.ok) {
        setInstallError(res.error || "适配器安装失败");
        return;
      }
      if (res.provider) setInstalledProvider(res.provider);
      await onProvidersChanged();
      await loadCatalog(false);
    } finally {
      setInstalling(false);
    }
  }

  async function handleRestoreHidden(item: CliCatalogItem) {
    await window.veloom.providers.setCliHidden(item.id, false);
    await onProvidersChanged();
    await loadCatalog(false);
    onNotice(`已恢复显示 ${item.label}。`);
  }

  const hiddenItems = useMemo(() => (catalog?.items ?? []).filter((item) => item.hidden), [catalog]);

  const filteredItems = useMemo(() => {
    const items = catalog?.items ?? [];
    const q = query.trim().toLowerCase();
    return items
      .filter((item) => {
        if (tab === "hidden") return item.hidden;
        if (item.source !== tab) return false;
        return true;
      })
      .filter((item) => {
        if (!q) return true;
        return (
          item.label.toLowerCase().includes(q) ||
          item.id.toLowerCase().includes(q) ||
          item.vendor.toLowerCase().includes(q) ||
          item.description.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        // Show uninstalled items first so user can install quickly
        if (a.installed !== b.installed) return a.installed ? 1 : -1;
        return 0;
      });
  }, [catalog, tab, query]);

  const activeOption = useMemo(() => {
    if (!selectedItem) return null;
    return (
      selectedItem.installOptions.find((o) => o.id === selectedOptionId) ??
      selectedItem.installOptions[0] ??
      null
    );
  }, [selectedItem, selectedOptionId]);

  const effectiveCommandPreview = useMemo(() => {
    if (!activeOption) return "";
    if (
      (activeOption.kind === "npm_global" || activeOption.kind === "npm_dir") &&
      installScope === "custom"
    ) {
      const target = customDir.trim() || catalog?.defaultCustomInstallDir || "<自定义目录>";
      const pkgs = [activeOption.packageName, activeOption.adapterPackage].filter(Boolean).join(" ");
      return `npm install --prefix "${target}" ${pkgs}`;
    }
    if (activeOption.kind === "binary_archive" && installScope === "custom") {
      const target = customDir.trim() || catalog?.defaultCustomInstallDir || "<自定义目录>";
      return `${activeOption.commandPreview} → ${target}/${selectedItem?.id ?? ""}`;
    }
    return activeOption.commandPreview;
  }, [activeOption, installScope, customDir, catalog, selectedItem]);

  const registryStatusLabel = catalog
    ? catalog.registryStatus === "live"
      ? `ACP 官方目录已实时同步（共 ${catalog.registryAgentCount} 个代理）`
      : catalog.registryStatus === "cache"
        ? `使用本地目录缓存（共 ${catalog.registryAgentCount} 个代理）`
        : "离线模式（显示内置主流 AI 运营商清单）"
    : "正在拉取最新官方 CLI 目录…";

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && installing && selectedItem) {
          void window.veloom.providers.cancelCliInstall(selectedItem.id);
        }
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="vl-cli-dialog-mask" />
        <Dialog.Content className="vl-cli-dialog-panel" aria-describedby={undefined}>
          <div className="vl-cli-dialog-head">
            <div>
              <Dialog.Title className="vl-cli-dialog-title">添加 CLI Agent (ACP)</Dialog.Title>
              <p className="vl-cli-dialog-sub">{registryStatusLabel}</p>
            </div>
            <div className="vl-cli-dialog-head-right">
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={loading || installing}
                data-tooltip="从官方 ACP Registry 刷新最新 CLI 清单"
                onClick={() => void loadCatalog(true)}
              >
                <RefreshCw size={12} className={loading ? "spin" : ""} />
                <span>刷新清单</span>
              </button>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  aria-label="关闭添加 CLI 对话框"
                  data-tooltip="关闭 (Esc)"
                >
                  <X size={15} />
                </button>
              </Dialog.Close>
            </div>
          </div>

          {!selectedItem ? (
            <>
              <div className="vl-cli-dialog-toolbar">
                <div className="vl-cli-search-wrap">
                  <Search size={13} />
                  <input
                    className="text-input"
                    placeholder="搜索运营商或 CLI，如 Codex、Gemini、Qwen、Kimi…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </div>
                <div className="vl-segmented" role="tablist" aria-label="CLI 目录来源">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "curated"}
                    className="vl-segmented-tab"
                    onClick={() => setTab("curated")}
                  >
                    <span>主流官方</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "acp_registry"}
                    className="vl-segmented-tab"
                    onClick={() => setTab("acp_registry")}
                  >
                    <span>ACP 生态目录</span>
                  </button>
                  {hiddenItems.length > 0 && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tab === "hidden"}
                      className="vl-segmented-tab"
                      onClick={() => setTab("hidden")}
                    >
                      <span>已隐藏 ({hiddenItems.length})</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="vl-cli-dialog-body">
                {loading && !catalog ? (
                  <div
                    className="vl-cli-empty-channels"
                    style={{ display: "flex", alignItems: "center", gap: 8 }}
                  >
                    <Loader2 size={14} className="spin" />
                    <span>正在加载主流运营商与 ACP 官方生态目录…</span>
                  </div>
                ) : filteredItems.length === 0 ? (
                  <div className="vl-cli-empty-channels">
                    {tab === "acp_registry" && catalog?.registryStatus === "offline"
                      ? catalog.error ||
                        "当前处于离线状态，无法拉取 ACP 官方目录，请点击右上角“刷新清单”重试。"
                      : "未找到匹配的 CLI Agent，请尝试其他关键词。"}
                  </div>
                ) : (
                  <div className="vl-cli-catalog-list">
                    {filteredItems.map((item) => (
                      <div className="vl-cli-catalog-item" key={item.id}>
                        <div className="vl-cli-catalog-meta">
                          <div className="vl-cli-catalog-name-row">
                            <ProviderBrandIcon
                              provider={{
                                id: item.id,
                                label: item.label,
                                vendor: item.vendor,
                                website: item.website,
                                kind: "acp",
                              }}
                              iconUrl={item.iconUrl}
                              size={15}
                              className="vl-engine-brand"
                            />
                            <strong>{item.label}</strong>
                            <span className="vl-cli-catalog-vendor">{item.vendor}</span>
                            <span className="vl-cli-state-pill">
                              {item.protocol === "acp-native" ? "原生 ACP" : "ACP 适配器"}
                            </span>
                            {item.installed && !item.hidden && (
                              <span className={`vl-cli-state-pill ${item.ready ? "is-ready" : "is-warn"}`}>
                                {item.ready
                                  ? item.authStatus === "authenticated"
                                    ? "已就绪 · 已登录"
                                    : "本机已就绪"
                                  : "待补齐适配器"}
                              </span>
                            )}
                          </div>
                          <p className="vl-cli-catalog-desc">{item.description}</p>
                        </div>

                        <div className="vl-cli-card-actions">
                          {item.hidden ? (
                            <button
                              type="button"
                              className="vl-modal-pill-btn is-primary"
                              onClick={() => void handleRestoreHidden(item)}
                            >
                              <Eye size={12} />
                              <span>恢复显示</span>
                            </button>
                          ) : item.installed && !item.ready && item.adapterPackage ? (
                            <button
                              type="button"
                              className="vl-modal-pill-btn is-primary"
                              onClick={() => void handleInstallAdapter(item)}
                            >
                              <Wrench size={12} />
                              <span>补齐适配器</span>
                            </button>
                          ) : item.installed ? (
                            <button
                              type="button"
                              className="vl-modal-pill-btn"
                              onClick={() => openItemSetup(item)}
                            >
                              <span>{item.authStatus === "authenticated" ? "管理授权" : "登录授权"}</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="vl-modal-pill-btn is-primary"
                              onClick={() => openItemSetup(item)}
                            >
                              <Download size={12} />
                              <span>选择安装</span>
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="vl-cli-dialog-body">
              <div className="vl-cli-install-view">
                <div className="vl-cli-install-top">
                  <button
                    type="button"
                    className="vl-modal-pill-btn"
                    disabled={installing}
                    onClick={() => {
                      setSelectedItem(null);
                      setInstalledProvider(null);
                      setInstallError(null);
                    }}
                  >
                    <ArrowLeft size={13} />
                    <span>返回列表</span>
                  </button>
                  {selectedItem.website && (
                    <button
                      type="button"
                      className="vl-modal-text-btn"
                      onClick={() => void window.veloom.files.openExternalUrl(selectedItem.website!)}
                    >
                      <ExternalLink size={12} />
                      <span>官方主页</span>
                    </button>
                  )}
                </div>

                <div>
                  <div className="vl-cli-catalog-name-row">
                    <strong style={{ fontSize: "var(--vl-text-md)" }}>{selectedItem.label}</strong>
                    <span className="vl-cli-catalog-vendor">{selectedItem.vendor}</span>
                    {selectedItem.version && (
                      <span className="vl-cli-state-pill">{selectedItem.version}</span>
                    )}
                  </div>
                  <p className="vl-cli-catalog-desc">{selectedItem.description}</p>
                </div>

                {!installedProvider ? (
                  <div className="vl-cli-install-card">
                    {selectedItem.installOptions.length > 1 && (
                      <div>
                        <div className="vl-field-label" style={{ marginBottom: 6 }}>
                          安装方式
                        </div>
                        <div className="vl-cli-method-pills">
                          {selectedItem.installOptions.map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              disabled={installing}
                              className={`vl-cli-method-pill ${activeOption?.id === opt.id ? "active" : ""}`}
                              onClick={() => setSelectedOptionId(opt.id)}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {activeOption?.supportsCustomDir && (
                      <div className="vl-cli-scope-box">
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          <span className="vl-field-label">安装位置</span>
                          <div className="vl-segmented" role="tablist" aria-label="安装位置">
                            <button
                              type="button"
                              role="tab"
                              disabled={installing}
                              aria-selected={installScope === "global"}
                              className="vl-segmented-tab"
                              onClick={() => setInstallScope("global")}
                            >
                              <span>全局安装（默认）</span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              disabled={installing}
                              aria-selected={installScope === "custom"}
                              className="vl-segmented-tab"
                              onClick={() => setInstallScope("custom")}
                            >
                              <span>自定义目录</span>
                            </button>
                          </div>
                        </div>

                        {installScope === "custom" && (
                          <div className="vl-cli-dir-row">
                            <input
                              className="text-input"
                              disabled={installing}
                              value={customDir}
                              placeholder={catalog?.defaultCustomInstallDir || "选择或输入安装目录"}
                              onChange={(e) => setCustomDir(e.target.value)}
                            />
                            <button
                              type="button"
                              className="vl-modal-pill-btn is-concentric"
                              disabled={installing}
                              onClick={async () => {
                                const picked = await window.veloom.providers.pickCliInstallDir();
                                if (picked) setCustomDir(picked);
                              }}
                            >
                              <FolderOpen size={13} />
                              <span>浏览…</span>
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    <div>
                      <div className="vl-field-label" style={{ marginBottom: 4 }}>
                        将执行的官方安装命令
                      </div>
                      <div className="vl-cli-cmd-preview">{effectiveCommandPreview}</div>
                    </div>

                    {installPhaseText && (
                      <div className="vl-cli-auth-status is-info">
                        {installing && <Loader2 size={14} className="spin" />}
                        <span>{installPhaseText}</span>
                      </div>
                    )}

                    {installError && (
                      <div className="vl-cli-auth-status is-error">
                        <XCircle size={14} />
                        <span>{installError}</span>
                      </div>
                    )}

                    {installLogs && (
                      <pre ref={logRef} className="vl-cli-log-box">
                        {installLogs}
                      </pre>
                    )}

                    <div className="vl-cli-auth-actions" style={{ justifyContent: "flex-end" }}>
                      {installing ? (
                        <button
                          type="button"
                          className="vl-modal-pill-btn is-concentric"
                          onClick={() => void window.veloom.providers.cancelCliInstall(selectedItem.id)}
                        >
                          <X size={13} />
                          <span>取消安装</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="vl-modal-pill-btn is-primary is-concentric"
                          onClick={() => void handleStartInstall()}
                        >
                          <Download size={13} />
                          <span>
                            {activeOption?.kind === "manual"
                              ? "打开官方安装指引"
                              : `一键安装 ${selectedItem.label}`}
                          </span>
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="vl-cli-done-banner">
                      <CheckCircle2 size={16} />
                      <span>
                        {installedProvider.label} 已就绪
                        {installedProvider.cliVersion ? `（${installedProvider.cliVersion}）` : ""}
                        {installedProvider.authStatus === "authenticated"
                          ? `，${installedProvider.authDetail || "已复用本机登录态，可直接调用"}`
                          : "，请完成下方登录授权即可直接调用"}
                      </span>
                    </div>

                    {installedProvider.cliPath && (
                      <div className="vl-cli-cmd-preview">{installedProvider.cliPath}</div>
                    )}

                    <SettingsCliAuthPanel
                      providerId={installedProvider.id}
                      providerLabel={installedProvider.label}
                      authStatus={installedProvider.authStatus}
                      authDetail={installedProvider.authDetail}
                      loginHint={selectedItem.loginHint}
                      interactiveLogin={selectedItem.interactiveLogin}
                      onAuthCompleted={async () => {
                        await onProvidersChanged();
                      }}
                    />

                    <div style={{ display: "flex", justifyContent: "flex-end" }}>
                      <button
                        type="button"
                        className="vl-modal-pill-btn is-concentric"
                        onClick={() => onOpenChange(false)}
                      >
                        <span>完成并返回设置</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
