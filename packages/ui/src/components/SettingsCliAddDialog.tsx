import * as Dialog from "@radix-ui/react-dialog";
import type { CliCatalogItem, CliCatalogResponse, CliInstallEvent, ProviderInfo } from "@veloom/shared";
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
import { useEffect, useMemo, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";
import { SettingsCliAuthPanel } from "./SettingsCliAuthPanel.js";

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
  const { t } = useT();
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
  const [restoringIds, setRestoringIds] = useState<Set<string>>(() => new Set());
  const logRef = useRef<HTMLPreElement | null>(null);
  const mountedRef = useRef(true);
  const installingItemIdRef = useRef<string | null>(null);
  const catalogSeqRef = useRef(0);

  const loadCatalogRef = useRef(loadCatalog);
  loadCatalogRef.current = loadCatalog;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const activeId = installingItemIdRef.current;
      if (activeId) {
        installingItemIdRef.current = null;
        void getVeloomClient()
          .providers.cancelCliInstall(activeId)
          .catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    if (!open) {
      const activeId = installingItemIdRef.current;
      if (activeId) {
        installingItemIdRef.current = null;
        setInstalling(false);
        void getVeloomClient()
          .providers.cancelCliInstall(activeId)
          .catch(() => {});
      }
      return;
    }
    setTab(initialTab);
    setSelectedItem(null);
    setInstalledProvider(null);
    setInstallError(null);
    setInstallLogs("");
    setInstallPhaseText(null);
    void loadCatalogRef.current(false);
  }, [open, initialTab]);

  useEffect(() => {
    if (installLogs && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [installLogs]);

  useEffect(() => {
    if (!open) return;
    return getVeloomClient().providers.onCliInstallEvent((ev: CliInstallEvent) => {
      if (!mountedRef.current || !selectedItem || ev.providerId !== selectedItem.id) return;
      if (ev.message) setInstallPhaseText(ev.message);
      if (ev.logChunk) {
        setInstallLogs((prev) => `${prev}${ev.logChunk}`.slice(-8000));
      }
      if (ev.phase === "done") {
        if (installingItemIdRef.current === ev.providerId) installingItemIdRef.current = null;
        setInstalling(false);
        setInstallError(null);
        if (ev.provider) setInstalledProvider(ev.provider);
      } else if (ev.phase === "error") {
        if (installingItemIdRef.current === ev.providerId) installingItemIdRef.current = null;
        setInstalling(false);
        setInstallError(ev.error || t("sp.cliAdd.installFailed"));
      } else if (ev.phase === "canceled") {
        if (installingItemIdRef.current === ev.providerId) installingItemIdRef.current = null;
        setInstalling(false);
        setInstallPhaseText(t("sp.cliAdd.installCanceled"));
      }
    });
  }, [open, selectedItem, t]);

  async function loadCatalog(forceRefresh: boolean) {
    const seq = ++catalogSeqRef.current;
    setLoading(true);
    try {
      const res = await getVeloomClient().providers.getCliCatalog(forceRefresh);
      if (!mountedRef.current || seq !== catalogSeqRef.current) return;
      setCatalog(res);
      setCustomDir((prev) => prev || res.currentInstallDir || res.defaultCustomInstallDir);
      if (res.currentInstallDir) {
        setInstallScope("custom");
      }
    } catch (err) {
      if (mountedRef.current && seq === catalogSeqRef.current) {
        onNotice(formatIpcError(err, t("error.actionFailed")));
      }
    } finally {
      if (mountedRef.current && seq === catalogSeqRef.current) setLoading(false);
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
    if (!selectedItem || installing) return;
    const itemId = selectedItem.id;
    installingItemIdRef.current = itemId;
    setInstalling(true);
    setInstallError(null);
    setInstallLogs("");
    setInstallPhaseText(t("sp.cliAdd.preparingInstall", { label: selectedItem.label }));
    try {
      const res = await getVeloomClient().providers.installCli({
        providerId: itemId,
        installOptionId: selectedOptionId || undefined,
        scope: installScope,
        customDir: installScope === "custom" ? customDir.trim() || catalog?.defaultCustomInstallDir : null,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setInstallError(res.error || t("sp.cliAdd.installIncomplete"));
        return;
      }
      if (res.provider) {
        setInstalledProvider(res.provider);
      }
      await onProvidersChanged();
      await loadCatalog(false);
      if (mountedRef.current) onNotice(t("sp.cliAdd.installDoneNotice", { label: selectedItem.label }));
    } catch (err) {
      if (mountedRef.current) setInstallError(formatIpcError(err, t("sp.cliAdd.installFailed")));
    } finally {
      if (installingItemIdRef.current === itemId) installingItemIdRef.current = null;
      if (mountedRef.current) setInstalling(false);
    }
  }

  async function handleInstallAdapter(item: CliCatalogItem) {
    if (installing) return;
    openItemSetup(item);
    installingItemIdRef.current = item.id;
    setInstalling(true);
    setInstallError(null);
    setInstallLogs("");
    setInstallPhaseText(t("sp.cliAdd.installingAdapter", { label: item.label }));
    try {
      const res = await getVeloomClient().providers.installCliAdapter(item.id);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setInstallError(res.error || t("sp.cliAdd.adapterInstallFailed"));
        return;
      }
      if (res.provider) setInstalledProvider(res.provider);
      await onProvidersChanged();
      await loadCatalog(false);
    } catch (err) {
      if (mountedRef.current) setInstallError(formatIpcError(err, t("sp.cliAdd.adapterInstallFailed")));
    } finally {
      if (installingItemIdRef.current === item.id) installingItemIdRef.current = null;
      if (mountedRef.current) setInstalling(false);
    }
  }

  async function handleRestoreHidden(item: CliCatalogItem) {
    if (restoringIds.has(item.id)) return;
    setRestoringIds((prev) => new Set(prev).add(item.id));
    try {
      await getVeloomClient().providers.setCliHidden(item.id, false);
      await onProvidersChanged();
      await loadCatalog(false);
      if (mountedRef.current) onNotice(t("sp.cliAdd.restoredNotice", { label: item.label }));
    } catch (err) {
      if (mountedRef.current) onNotice(formatIpcError(err, t("error.actionFailed")));
    } finally {
      if (mountedRef.current) {
        setRestoringIds((prev) => {
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
      }
    }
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
      const target = customDir.trim() || catalog?.defaultCustomInstallDir || t("sp.cliAdd.customDirAngle");
      const pkgs = [activeOption.packageName, activeOption.adapterPackage].filter(Boolean).join(" ");
      return `npm install --prefix "${target}" ${pkgs}`;
    }
    if (activeOption.kind === "binary_archive" && installScope === "custom") {
      const target = customDir.trim() || catalog?.defaultCustomInstallDir || t("sp.cliAdd.customDirAngle");
      return `${activeOption.commandPreview} → ${target}/${selectedItem?.id ?? ""}`;
    }
    return activeOption.commandPreview;
  }, [activeOption, installScope, customDir, catalog, selectedItem, t]);

  const registryStatusLabel = catalog
    ? catalog.registryStatus === "live"
      ? t("sp.cliAdd.registryLive", { count: catalog.registryAgentCount })
      : catalog.registryStatus === "cache"
        ? t("sp.cliAdd.registryCache", { count: catalog.registryAgentCount })
        : t("sp.cliAdd.registryOffline")
    : t("sp.cliAdd.registryLoading");

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && installingItemIdRef.current) {
          const activeId = installingItemIdRef.current;
          installingItemIdRef.current = null;
          setInstalling(false);
          void getVeloomClient()
            .providers.cancelCliInstall(activeId)
            .catch(() => {});
        }
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="vl-cli-dialog-mask" />
        <Dialog.Content
          className="vl-cli-dialog-panel"
          aria-describedby={undefined}
          onEscapeKeyDown={(e) => {
            if (isImeComposing(e)) {
              e.preventDefault();
              return;
            }
            const target = e.target as HTMLElement | null;
            const activeEl = document.activeElement as HTMLElement | null;
            if (target?.closest?.(".xterm") || activeEl?.closest?.(".xterm")) {
              e.preventDefault();
            }
          }}
        >
          <div className="vl-cli-dialog-head">
            <div>
              <Dialog.Title className="vl-cli-dialog-title">{t("sp.cliAdd.title")}</Dialog.Title>
              <p className="vl-cli-dialog-sub">{registryStatusLabel}</p>
            </div>
            <div className="vl-cli-dialog-head-right">
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={loading || installing}
                data-tooltip={t("sp.cliAdd.refreshTip")}
                onClick={() => void loadCatalog(true)}
              >
                <RefreshCw size={12} className={loading ? "spin" : ""} />
                <span>{t("sp.cliAdd.refresh")}</span>
              </button>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  aria-label={t("sp.cliAdd.closeAria")}
                  data-tooltip={t("settings.closeTooltip")}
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
                    placeholder={t("sp.cliAdd.searchPlaceholder")}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </div>
                <div className="vl-segmented" role="tablist" aria-label={t("sp.cliAdd.sourceTabsAria")}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "curated"}
                    className="vl-segmented-tab"
                    onClick={() => setTab("curated")}
                  >
                    <span>{t("sp.cliAdd.tabCurated")}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "acp_registry"}
                    className="vl-segmented-tab"
                    onClick={() => setTab("acp_registry")}
                  >
                    <span>{t("sp.cliAdd.tabAcpRegistry")}</span>
                  </button>
                  {hiddenItems.length > 0 && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tab === "hidden"}
                      className="vl-segmented-tab"
                      onClick={() => setTab("hidden")}
                    >
                      <span>{t("sp.cliAdd.tabHidden", { count: hiddenItems.length })}</span>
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
                    <span>{t("sp.cliAdd.loadingCatalog")}</span>
                  </div>
                ) : filteredItems.length === 0 ? (
                  <div className="vl-cli-empty-channels">
                    {tab === "acp_registry" && catalog?.registryStatus === "offline"
                      ? catalog.error || t("sp.cliAdd.offlineEmpty")
                      : t("sp.cliAdd.noMatch")}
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
                              {item.protocol === "acp-native"
                                ? t("sp.common.nativeAcp")
                                : t("sp.cliAdd.acpAdapter")}
                            </span>
                            {item.installed && !item.hidden && (
                              <span className={`vl-cli-state-pill ${item.ready ? "is-ready" : "is-warn"}`}>
                                {item.ready
                                  ? item.authStatus === "authenticated"
                                    ? t("sp.cliAdd.readySignedIn")
                                    : t("sp.cliAdd.readyLocal")
                                  : t("sp.cliAdd.needsAdapter")}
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
                              disabled={restoringIds.has(item.id)}
                              onClick={() => void handleRestoreHidden(item)}
                            >
                              {restoringIds.has(item.id) ? (
                                <Loader2 size={12} className="spin" />
                              ) : (
                                <Eye size={12} />
                              )}
                              <span>{t("sp.cliAdd.restoreShow")}</span>
                            </button>
                          ) : item.installed && !item.ready && item.adapterPackage ? (
                            <button
                              type="button"
                              className="vl-modal-pill-btn is-primary"
                              onClick={() => void handleInstallAdapter(item)}
                            >
                              <Wrench size={12} />
                              <span>{t("sp.common.installAdapter")}</span>
                            </button>
                          ) : item.installed ? (
                            <button
                              type="button"
                              className="vl-modal-pill-btn"
                              onClick={() => openItemSetup(item)}
                            >
                              <span>
                                {item.authStatus === "authenticated"
                                  ? t("sp.cliAdd.manageAuth")
                                  : t("sp.common.signInAuth")}
                              </span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="vl-modal-pill-btn is-primary"
                              onClick={() => openItemSetup(item)}
                            >
                              <Download size={12} />
                              <span>{t("sp.cliAdd.chooseInstall")}</span>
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
                    <span>{t("sp.common.backToList")}</span>
                  </button>
                  {selectedItem.website && (
                    <button
                      type="button"
                      className="vl-modal-text-btn"
                      onClick={() => void getVeloomClient().files.openExternalUrl(selectedItem.website!)}
                    >
                      <ExternalLink size={12} />
                      <span>{t("sp.cliAdd.officialWebsite")}</span>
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
                          {t("sp.cliAdd.installMethod")}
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
                          <span className="vl-field-label">{t("sp.cliAdd.installLocation")}</span>
                          <div
                            className="vl-segmented"
                            role="tablist"
                            aria-label={t("sp.cliAdd.installLocation")}
                          >
                            <button
                              type="button"
                              role="tab"
                              disabled={installing}
                              aria-selected={installScope === "global"}
                              className="vl-segmented-tab"
                              onClick={() => setInstallScope("global")}
                            >
                              <span>{t("sp.cliAdd.scopeGlobal")}</span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              disabled={installing}
                              aria-selected={installScope === "custom"}
                              className="vl-segmented-tab"
                              onClick={() => setInstallScope("custom")}
                            >
                              <span>{t("sp.cliAdd.scopeCustom")}</span>
                            </button>
                          </div>
                        </div>

                        {installScope === "custom" && (
                          <div className="vl-cli-dir-row">
                            <input
                              className="text-input"
                              disabled={installing}
                              value={customDir}
                              placeholder={
                                catalog?.defaultCustomInstallDir || t("sp.cliAdd.customDirPlaceholder")
                              }
                              onChange={(e) => setCustomDir(e.target.value)}
                            />
                            <button
                              type="button"
                              className="vl-modal-pill-btn is-concentric"
                              disabled={installing}
                              onClick={async () => {
                                const picked = await getVeloomClient().providers.pickCliInstallDir();
                                if (picked) setCustomDir(picked);
                              }}
                            >
                              <FolderOpen size={13} />
                              <span>{t("sp.common.browse")}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    <div>
                      <div className="vl-field-label" style={{ marginBottom: 4 }}>
                        {t("sp.cliAdd.commandPreviewLabel")}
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
                      <div className="vl-cli-auth-status is-error" role="alert">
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
                          onClick={() => void getVeloomClient().providers.cancelCliInstall(selectedItem.id)}
                        >
                          <X size={13} />
                          <span>{t("sp.cliAdd.cancelInstall")}</span>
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
                              ? t("sp.cliAdd.openManualGuide")
                              : t("sp.cliAdd.oneClickInstall", { label: selectedItem.label })}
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
                        {installedProvider.authStatus === "authenticated"
                          ? t("sp.cliAdd.readyAuthed", {
                              label: installedProvider.label,
                              version: installedProvider.cliVersion
                                ? t("sp.cliAdd.versionParen", { version: installedProvider.cliVersion })
                                : "",
                              detail: installedProvider.authDetail || t("sp.cliAdd.reusedAuthDefault"),
                            })
                          : t("sp.cliAdd.readyNeedsAuth", {
                              label: installedProvider.label,
                              version: installedProvider.cliVersion
                                ? t("sp.cliAdd.versionParen", { version: installedProvider.cliVersion })
                                : "",
                            })}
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
                        <span>{t("sp.cliAdd.doneBack")}</span>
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
