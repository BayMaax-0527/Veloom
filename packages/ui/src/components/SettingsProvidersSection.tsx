import { useCallback, useEffect, useRef, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import {
  Activity,
  CheckCircle2,
  ChevronRight,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Wrench,
  XCircle,
} from "lucide-react";
import type {
  AcpProviderId,
  ApiProviderProfile,
  ApiTestResult,
  AppPreferences,
  AppPreferencesPatch,
  CliTestResult,
  ProjectRecord,
  ProviderInfo,
} from "../../../shared/src/Types.js";
import { API_VENDOR_CATALOG, type ApiVendorPreset } from "./ApiProviderCatalog.js";
import { confirmAction } from "./ConfirmDialog.js";
import { LightUsageSection } from "./LightUsageSection.js";
import type { LoomiSettings } from "./SettingsLoomiControls.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";
import { SettingsApiProfileForm } from "./SettingsApiProfileForm.js";
import { SettingsCliAddDialog } from "./SettingsCliAddDialog.js";
import { SettingsCliAuthPanel } from "./SettingsCliAuthPanel.js";

export type ProvidersSubTab = "acp" | "api" | "usage";

const QUICK_START_VENDOR_IDS = ["deepseek", "qwen", "zhipu", "openai", "gemini", "openrouter", "ollama"];

function mutateIdSet(prev: Set<string>, id: string, add: boolean): Set<string> {
  const next = new Set(prev);
  if (add) next.add(id);
  else next.delete(id);
  return next;
}

function ProviderTestBox({ ok, text }: { ok: boolean; text: string }) {
  return (
    <div className={`mcp-test-box ${ok ? "ok" : "fail"}`}>
      <div className="mcp-test-head">
        {ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
        <span>{text}</span>
      </div>
    </div>
  );
}

interface SettingsProvidersSectionProps {
  initialTab?: ProvidersSubTab;
  navSeq?: number;
  repairProfileId?: string;
  onCredentialsSaved?: () => void;
  loomi?: LoomiSettings;
  project?: ProjectRecord | null;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  providers: ProviderInfo[];
  onRefreshProviders: () => Promise<void>;
  onNotice: (message: string | null) => void;
}

export function SettingsProvidersSection({
  initialTab = "acp",
  navSeq,
  repairProfileId,
  onCredentialsSaved,
  project = null,
  preferences,
  onUpdatePreferences: updatePreferences,
  loomi,
  providers,
  onRefreshProviders: refreshProviders,
  onNotice,
}: SettingsProvidersSectionProps) {
  const { t } = useT();
  const onRefreshProviders = async () => {
    await refreshProviders();
    await loomi?.refresh?.();
  };
  const onUpdatePreferences = async (patch: AppPreferencesPatch) => {
    const result = await updatePreferences(patch);
    await loomi?.refresh?.();
    return result;
  };
  const runSafe = async (fn: () => Promise<void>, fallback?: string) => {
    try {
      await fn();
    } catch (err) {
      if (mountedRef.current) onNotice(formatIpcError(err, fallback ?? t("error.actionFailed")));
    }
  };
  const [subTab, setSubTab] = useState<ProvidersSubTab>(initialTab);
  const [refreshingEngines, setRefreshingEngines] = useState(false);

  useEffect(() => {
    setSubTab(initialTab);
  }, [initialTab, navSeq]);

  const visibleProviders = providers.filter((p) => !p.hidden);
  const visibleAcpProviders = visibleProviders.filter((p) => p.kind !== "api");
  const hiddenAcpProviders = providers.filter((p) => p.kind !== "api" && p.hidden);
  const targetProviderId = preferences.defaultProviderId ?? null;
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;

  // ACP CLI state
  const [cliAddOpen, setCliAddOpen] = useState(false);
  const [cliAddInitialTab, setCliAddInitialTab] = useState<"curated" | "acp_registry" | "hidden">("curated");
  const [expandedCliIds, setExpandedCliIds] = useState<Record<string, boolean>>({});
  const [activeAuthCliId, setActiveAuthCliId] = useState<string | null>(null);
  const [installingAdapterId, setInstallingAdapterId] = useState<string | null>(null);
  const [cliPathDrafts, setCliPathDrafts] = useState<Record<string, string>>({});
  const [testingAcpCliIds, setTestingAcpCliIds] = useState<Set<string>>(() => new Set());
  const [acpCliTestResults, setAcpCliTestResults] = useState<Record<string, CliTestResult>>({});

  // Direct API state (inline view — zero nested modal)
  const [apiProfiles, setApiProfiles] = useState<ApiProviderProfile[]>([]);
  const [apiFormOpen, setApiFormOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState<ApiProviderProfile | null>(null);
  const [selectedQuickPreset, setSelectedQuickPreset] = useState<ApiVendorPreset | null>(null);
  const [formSessionKey, setFormSessionKey] = useState(0);
  const [testingApiIds, setTestingApiIds] = useState<Set<string>>(() => new Set());
  const [apiTestResults, setApiTestResults] = useState<Record<string, ApiTestResult>>({});
  const [expandedApiIds, setExpandedApiIds] = useState<Record<string, boolean>>({});
  const [keychainEncrypted, setKeychainEncrypted] = useState<boolean>(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const startEditApiProfile = useCallback((p: ApiProviderProfile) => {
    setEditingProfile(p);
    setSelectedQuickPreset(null);
    setFormSessionKey((n) => n + 1);
    setApiFormOpen(true);
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([window.veloom.providers.listApiProfiles(), window.veloom.providers.getSecurityStatus()])
      .then(([profiles, security]) => {
        if (active) {
          setApiProfiles(profiles);
          const target = profiles.find((p) => p.id === repairProfileId && p.credentialsUnavailable);
          if (target) startEditApiProfile(target);
          setKeychainEncrypted(Boolean(security?.keychainEncrypted));
        }
      })
      .catch((error) => {
        if (active) onNotice(error instanceof Error ? error.message : String(error));
      });
    return () => {
      active = false;
    };
  }, [onNotice, repairProfileId, startEditApiProfile]);

  function openNewApiForm(preset: ApiVendorPreset | null = null) {
    setEditingProfile(null);
    setSelectedQuickPreset(preset);
    setFormSessionKey((n) => n + 1);
    setApiFormOpen(true);
  }

  function closeApiForm() {
    setApiFormOpen(false);
    setEditingProfile(null);
    setSelectedQuickPreset(null);
  }

  async function handleRefreshAll() {
    setRefreshingEngines(true);
    await runSafe(async () => {
      await onRefreshProviders();
      const next = await window.veloom.providers.listApiProfiles();
      if (mountedRef.current) setApiProfiles(next);
    });
    if (mountedRef.current) setRefreshingEngines(false);
  }

  async function handleTestSavedApi(profile: ApiProviderProfile) {
    setTestingApiIds((prev) => mutateIdSet(prev, profile.id, true));
    setExpandedApiIds((prev) => ({ ...prev, [profile.id]: true }));
    try {
      const res = await window.veloom.providers.testApiProfile(profile);
      if (mountedRef.current) setApiTestResults((prev) => ({ ...prev, [profile.id]: res }));
    } catch (err) {
      if (mountedRef.current) {
        const error = formatIpcError(err, t("error.networkOrKey"));
        setApiTestResults((prev) => ({ ...prev, [profile.id]: { ok: false, latencyMs: 0, error } }));
        onNotice(error);
      }
    } finally {
      if (mountedRef.current) setTestingApiIds((prev) => mutateIdSet(prev, profile.id, false));
    }
  }

  async function handleTestAcpCli(providerId: AcpProviderId, overridePath?: string) {
    setTestingAcpCliIds((prev) => mutateIdSet(prev, providerId, true));
    try {
      const pathArg =
        overridePath !== undefined
          ? overridePath.trim() || null
          : (preferences.cliOverrides[providerId]?.cliPath ?? null);
      const res = await window.veloom.providers.testCli(providerId, pathArg);
      if (mountedRef.current) setAcpCliTestResults((prev) => ({ ...prev, [providerId]: res }));
    } catch (err) {
      if (mountedRef.current) {
        const error = formatIpcError(err, t("error.actionFailed"));
        const failed: CliTestResult = {
          ok: false,
          providerId,
          cliPath: null,
          launchCommand: null,
          version: null,
          latencyMs: 0,
          error,
        };
        setAcpCliTestResults((prev) => ({ ...prev, [providerId]: failed }));
        onNotice(error);
      }
    } finally {
      if (mountedRef.current) setTestingAcpCliIds((prev) => mutateIdSet(prev, providerId, false));
    }
  }

  function handleSaveCliPathOverride(providerId: AcpProviderId, rawPath: string | null) {
    const trimmed = rawPath?.trim() || "";
    const existing = preferences.cliOverrides[providerId];
    const nextEntry = trimmed
      ? { ...(existing ?? {}), cliPath: trimmed }
      : existing
        ? { ...existing, cliPath: "" }
        : null;
    return runSafe(async () => {
      await onUpdatePreferences({ cliOverrides: { [providerId]: nextEntry } });
      await onRefreshProviders();
      if (!mountedRef.current) return;
      setCliPathDrafts((prev) => ({ ...prev, [providerId]: trimmed }));
      onNotice(t(trimmed ? "sp.providers.cliPathUpdated" : "sp.providers.cliPathReset", { id: providerId }));
    }, t("error.saveFailed"));
  }

  function handleHideCliProvider(p: ProviderInfo) {
    return runSafe(async () => {
      await window.veloom.providers.setCliHidden(p.id, true);
      if (mountedRef.current && activeAuthCliId === p.id) setActiveAuthCliId(null);
      await onRefreshProviders();
      if (mountedRef.current) onNotice(t("sp.providers.cliHiddenNotice", { label: p.label }));
    });
  }

  async function handleInstallCliAdapter(p: ProviderInfo) {
    setInstallingAdapterId(p.id);
    await runSafe(
      async () => {
        const res = await window.veloom.providers.installCliAdapter(p.id);
        if (!mountedRef.current) return;
        if (!res.ok) return onNotice(res.error || t("sp.providers.adapterInstallFailed", { label: p.label }));
        await onRefreshProviders();
        if (mountedRef.current) onNotice(t("sp.providers.adapterInstallDone", { label: p.label }));
      },
      t("sp.providers.adapterInstallFailed", { label: p.label })
    );
    if (mountedRef.current) setInstallingAdapterId(null);
  }

  function handleSetDefaultProvider(providerId: ProviderInfo["id"], modelId: string | null, label: string) {
    return runSafe(async () => {
      await onUpdatePreferences({
        defaultProviderId: providerId,
        defaultModelId: modelId,
        defaultThoughtLevel: null,
      });
      if (mountedRef.current) onNotice(t("sp.providers.setDefaultNotice", { label }));
    }, t("error.saveFailed"));
  }

  function handleToggleApiProfile(prof: ApiProviderProfile, checked: boolean) {
    return runSafe(async () => {
      const updated = await window.veloom.providers.toggleApiProfile(prof.id, checked);
      if (mountedRef.current) setApiProfiles(updated);
      await onRefreshProviders();
    }, t("error.saveFailed"));
  }

  async function handleDeleteApiProfile(prof: ApiProviderProfile) {
    const confirmed = await confirmAction({
      title: t("sp.providers.deleteConfirmTitle", { name: prof.name }),
      description: t("sp.providers.deleteConfirmDesc"),
      confirmLabel: t("sp.common.delete"),
      tone: "danger",
    });
    if (!confirmed) return;
    await runSafe(async () => {
      const updated = await window.veloom.providers.deleteApiProfile(prof.id);
      if (mountedRef.current) setApiProfiles(updated);
      await onRefreshProviders();
    }, t("sp.providers.deleteProfileFailed"));
  }

  const quickStartVendors = QUICK_START_VENDOR_IDS.map((id) =>
    API_VENDOR_CATALOG.find((v) => v.id === id)
  ).filter((v): v is ApiVendorPreset => Boolean(v));

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{t("settings.section.providers")}</h2>
      </header>

      <div className="vl-settings-subtab-bar">
        <div className="vl-loom-cfg-tabs" role="tablist" aria-label={t("sp.providers.subTabsAria")}>
          {(
            [
              { id: "acp", label: t("settings.providers.tabAcp"), count: visibleAcpProviders.length },
              { id: "api", label: t("settings.providers.tabApi"), count: apiProfiles.length },
              { id: "usage", label: t("settings.providers.tabUsage"), count: 0 },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={subTab === item.id}
              className={`vl-loom-cfg-tab${subTab === item.id ? " active" : ""}`}
              onClick={() => {
                setSubTab(item.id);
                if (item.id !== "api") closeApiForm();
              }}
            >
              {item.label}
              {item.count > 0 && <span className="vl-subtab-count">{item.count}</span>}
            </button>
          ))}
        </div>

        <div className="vl-settings-section-actions">
          {subTab === "acp" ? (
            <>
              <button
                type="button"
                className="vl-modal-text-btn"
                disabled={refreshingEngines}
                onClick={() => void handleRefreshAll()}
              >
                <RefreshCw size={12} className={refreshingEngines ? "spin" : ""} />
                <span>{t("onboarding.reprobe")}</span>
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                onClick={() => {
                  setCliAddInitialTab("curated");
                  setCliAddOpen(true);
                }}
              >
                <Plus size={12} />
                <span>{t("settings.providers.addCli")}</span>
              </button>
            </>
          ) : subTab === "api" ? (
            !apiFormOpen && (
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                onClick={() => openNewApiForm(null)}
              >
                <Plus size={12} />
                <span>{t("settings.providers.addApi")}</span>
              </button>
            )
          ) : null}
        </div>
      </div>

      {subTab === "usage" && (
        <LightUsageSection
          project={project}
          providers={providers}
          preferences={preferences}
          onUpdatePreferences={onUpdatePreferences}
        />
      )}

      {subTab === "acp" && (
        <section className="vl-settings-section">
          <header>
            <h3>{t("settings.providers.acpGroup")}</h3>
            <p>{t("sp.providers.acpDesc")}</p>
          </header>

          <div className="vl-provider-cards">
            {visibleAcpProviders.length === 0 && (
              <div className="vl-cli-empty-channels">{t("sp.providers.acpEmpty")}</div>
            )}

            {visibleAcpProviders.map((p) => {
              const acpId = p.id as AcpProviderId;
              const savedOverride = preferences.cliOverrides[acpId]?.cliPath ?? "";
              const draftPath = cliPathDrafts[p.id] ?? savedOverride;
              const cliTest = acpCliTestResults[p.id];
              const isTestingCli = testingAcpCliIds.has(p.id);
              const isExpanded = Boolean(expandedCliIds[p.id]);
              const isAuthOpen = activeAuthCliId === p.id;
              const isInstallingAdapter = installingAdapterId === p.id;
              const needsAdapter = p.cliInstalled && !p.adapterAvailable && Boolean(p.canAutoInstallAdapter);
              const needsLogin = p.authStatus === "needs_login";
              const dotClass = needsLogin ? "warn" : !p.ready ? "missing" : "ready";
              const stateLabel = needsAdapter
                ? t("sp.providers.stateMissingAdapter")
                : needsLogin
                  ? t("sp.providers.stateNeedsLogin")
                  : !p.ready
                    ? t("sp.providers.stateNotReady")
                    : p.authStatus === "authenticated"
                      ? t("sp.providers.stateAuthedReady")
                      : t("common.ready");
              const pillClass = !p.ready || needsLogin ? "is-warn" : "is-ready";

              return (
                <div className="vl-cli-card" key={p.id}>
                  <div className="vl-cli-card-head">
                    <button
                      type="button"
                      className="vl-cli-card-toggle"
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedCliIds((prev) => ({ ...prev, [p.id]: !prev[p.id] }))}
                    >
                      <span className={`vl-cred-dot ${dotClass}`} />
                      <ProviderBrandIcon provider={p} size={15} className="vl-engine-brand" />
                      <strong>{p.label}</strong>
                      <small>
                        {p.catalogSource === "acp_registry"
                          ? t("sp.providers.acpEcosystem")
                          : t("sp.common.officialCli")}
                      </small>
                      {p.id === targetProviderId && (
                        <span className="pill-tag is-accent">{t("sp.common.defaultChat")}</span>
                      )}
                      <span className={`vl-cli-state-pill ${pillClass}`}>{stateLabel}</span>
                      <ChevronRight size={14} className={`vl-cli-chevron ${isExpanded ? "open" : ""}`} />
                    </button>

                    <div className="vl-cli-card-actions">
                      {needsAdapter && (
                        <button
                          type="button"
                          className="vl-modal-pill-btn is-primary"
                          disabled={isInstallingAdapter}
                          data-tooltip={t("sp.providers.installAdapterTip", {
                            pkg: p.adapterPackage ?? "",
                          })}
                          onClick={() => void handleInstallCliAdapter(p)}
                        >
                          {isInstallingAdapter ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <Wrench size={12} />
                          )}
                          <span>
                            {isInstallingAdapter
                              ? t("sp.providers.installingAdapter")
                              : t("sp.common.installAdapter")}
                          </span>
                        </button>
                      )}

                      {p.ready && !needsLogin && p.id !== targetProviderId && (
                        <button
                          type="button"
                          className="vl-modal-text-btn"
                          onClick={() => void handleSetDefaultProvider(p.id, null, p.label)}
                        >
                          <span>{t("sp.common.setDefault")}</span>
                        </button>
                      )}

                      {p.cliInstalled && (
                        <button
                          type="button"
                          className={needsLogin ? "vl-modal-pill-btn is-primary" : "vl-modal-pill-btn"}
                          data-tooltip={t("sp.providers.openBrowserAuthTip", { label: p.label })}
                          onClick={() => setActiveAuthCliId(isAuthOpen ? null : p.id)}
                        >
                          <KeyRound size={12} />
                          <span>
                            {p.authStatus === "authenticated"
                              ? t("sp.providers.reAuth")
                              : t("sp.common.signInAuth")}
                          </span>
                        </button>
                      )}

                      <button
                        type="button"
                        className="icon-btn-sm"
                        data-tooltip={t("sp.providers.hideCliTip", { label: p.label })}
                        aria-label={t("sp.providers.hideCliAria", { label: p.label })}
                        onClick={() => void handleHideCliProvider(p)}
                      >
                        <EyeOff size={13} />
                      </button>
                    </div>
                  </div>

                  {isAuthOpen && (
                    <SettingsCliAuthPanel
                      providerId={p.id}
                      providerLabel={p.label}
                      authStatus={p.authStatus}
                      authDetail={p.authDetail}
                      interactiveLogin={p.interactiveLogin}
                      onAuthCompleted={(authenticated) =>
                        runSafe(async () => {
                          await onRefreshProviders();
                          if (!authenticated) return;
                          const freshList = await window.veloom.providers.list().catch(() => null);
                          const verified = freshList?.find((item) => item.id === p.id);
                          const isReadyNow = verified
                            ? verified.ready && verified.authStatus !== "needs_login"
                            : authenticated;
                          if (isReadyNow && !preferencesRef.current.defaultProviderId) {
                            await onUpdatePreferences({
                              defaultProviderId: p.id,
                              defaultModelId: null,
                              defaultThoughtLevel: null,
                            });
                          }
                        })
                      }
                      onClose={() => setActiveAuthCliId(null)}
                    />
                  )}

                  {isExpanded && (
                    <div className="vl-engine-details">
                      <p>
                        {p.protocol === "acp-native"
                          ? t("sp.common.nativeAcp")
                          : t("sp.providers.officialAcpAdapter")}{" "}
                        · {p.vendor}
                        {p.authDetail ? ` · ${p.authDetail}` : ""}
                      </p>
                      <p className="vl-engine-path">
                        {p.cliPath || t("sp.providers.executableNotFound")}
                        {p.cliVersion && ` · ${p.cliVersion}`}
                      </p>
                      {p.installDir && (
                        <p className="vl-engine-path">
                          {t("sp.providers.installDir", { dir: p.installDir })}
                        </p>
                      )}
                      <label className="vl-field-label" htmlFor={`cli-path-${acpId}`}>
                        {t("sp.providers.executablePath")}
                      </label>
                      <div className="api-key-field">
                        <input
                          className="text-input"
                          style={{ flex: 1, fontFamily: "var(--mono)" }}
                          id={`cli-path-${acpId}`}
                          placeholder={t("sp.providers.executablePlaceholder", {
                            bin: acpId === "antigravity" ? "agy" : acpId,
                          })}
                          value={draftPath}
                          onChange={(e) => setCliPathDrafts((prev) => ({ ...prev, [p.id]: e.target.value }))}
                          onBlur={() => {
                            if (draftPath.trim() !== savedOverride.trim()) {
                              void handleSaveCliPathOverride(acpId, draftPath);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (isImeComposing(e)) return;
                            if (e.key === "Enter" && draftPath.trim() !== savedOverride.trim()) {
                              e.preventDefault();
                              void handleSaveCliPathOverride(acpId, draftPath);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="vl-modal-pill-btn"
                          onClick={() =>
                            void runSafe(async () => {
                              const picked = await window.veloom.settings.pickCliExecutable();
                              if (picked) {
                                setCliPathDrafts((prev) => ({ ...prev, [p.id]: picked }));
                                void handleSaveCliPathOverride(acpId, picked);
                              }
                            })
                          }
                        >
                          <FolderOpen size={13} />
                          <span>{t("sp.common.browse")}</span>
                        </button>
                      </div>
                      <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 8 }}>
                        {savedOverride && (
                          <button
                            type="button"
                            className="vl-modal-text-btn"
                            onClick={() => void handleSaveCliPathOverride(acpId, null)}
                          >
                            <RotateCcw size={12} />
                            <span>{t("sp.providers.resetAutoDetect")}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="vl-modal-pill-btn"
                          disabled={isTestingCli}
                          onClick={() => void handleTestAcpCli(acpId, draftPath)}
                        >
                          {isTestingCli ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                          <span>
                            {isTestingCli ? t("sp.providers.checking") : t("sp.providers.testLaunch")}
                          </span>
                        </button>
                      </div>
                      {cliTest && (
                        <ProviderTestBox
                          ok={cliTest.ok}
                          text={
                            cliTest.ok
                              ? t("sp.providers.cliLaunchOk", {
                                  ms: cliTest.latencyMs,
                                  target: cliTest.version || cliTest.cliPath || "",
                                })
                              : t("sp.providers.cliCheckFailed", {
                                  ms: cliTest.latencyMs,
                                  error: cliTest.error ?? "",
                                })
                          }
                        />
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {hiddenAcpProviders.length > 0 && (
            <div className="vl-cli-hidden-bar">
              <span>{t("sp.providers.hiddenCountBar", { count: hiddenAcpProviders.length })}</span>
              <button
                type="button"
                className="vl-modal-pill-btn"
                onClick={() => {
                  setCliAddInitialTab("hidden");
                  setCliAddOpen(true);
                }}
              >
                <Eye size={12} />
                <span>{t("sp.providers.manageRestore")}</span>
              </button>
            </div>
          )}
        </section>
      )}

      {subTab === "api" &&
        (apiFormOpen ? (
          <SettingsApiProfileForm
            key={formSessionKey}
            initialProfile={editingProfile}
            initialPreset={selectedQuickPreset}
            keychainEncrypted={keychainEncrypted}
            suggestSetAsDefault={!targetProviderId}
            onCancel={closeApiForm}
            onNotice={onNotice}
            onSaved={async (updated, savedName, savedProfile, setAsDefault) => {
              setApiProfiles(updated);
              if (setAsDefault && savedProfile.enabled) {
                await onUpdatePreferences({
                  defaultProviderId: `api:${savedProfile.id}`,
                  defaultModelId: savedProfile.defaultModel || savedProfile.models[0] || null,
                  defaultThoughtLevel: null,
                });
              }
              await onRefreshProviders();
              if (
                savedProfile.id === repairProfileId &&
                updated.some((p) => p.id === repairProfileId && !p.credentialsUnavailable)
              ) {
                onCredentialsSaved?.();
                return;
              }
              onNotice(
                setAsDefault && savedProfile.enabled
                  ? t("sp.providers.savedAndDefaultNotice", { name: savedName })
                  : t("sp.providers.savedApiNotice", { name: savedName })
              );
              closeApiForm();
            }}
          />
        ) : (
          <section className="vl-settings-section">
            <header>
              <h3>{t("settings.providers.apiGroup")}</h3>
              <p>{t("sp.providers.apiDesc")}</p>
            </header>

            {apiProfiles.length === 0 ? (
              <div className="vl-api-empty-launch">
                <p className="vl-api-empty-lead">{t("sp.providers.apiEmptyLead")}</p>
                <div className="vl-api-vendor-grid">
                  {quickStartVendors.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className="vl-api-vendor-card"
                      onClick={() => openNewApiForm(preset)}
                    >
                      <ProviderBrandIcon
                        brandId={preset.brandId ?? null}
                        provider={{
                          kind: "api",
                          id: `api:${preset.id}`,
                          label: preset.name,
                          protocol: preset.protocol,
                          baseUrl: preset.baseUrl,
                        }}
                        size={18}
                        className="vl-engine-brand"
                      />
                      <div className="vl-api-vendor-card-body">
                        <strong>{preset.label}</strong>
                        <small>{preset.description}</small>
                      </div>
                    </button>
                  ))}
                </div>
                <div className="vl-api-empty-more">
                  <button type="button" className="vl-modal-text-btn" onClick={() => openNewApiForm(null)}>
                    <Plus size={12} />
                    <span>{t("sp.providers.viewAllVendors")}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="vl-provider-cards">
                {apiProfiles.map((prof) => {
                  const testRes = apiTestResults[prof.id];
                  const isTesting = testingApiIds.has(prof.id);
                  const isExpanded = Boolean(expandedApiIds[prof.id]);
                  const provider = providers.find((item) => item.apiProfileId === prof.id);
                  const dotClass = !prof.enabled
                    ? "missing"
                    : provider?.ready && !prof.credentialsUnavailable
                      ? "ready"
                      : "warn";
                  const primaryModel = prof.defaultModel || prof.models[0] || "";
                  return (
                    <div className="vl-cli-card" key={prof.id}>
                      <div className="vl-cli-card-head">
                        <button
                          type="button"
                          className="vl-cli-card-toggle"
                          aria-expanded={isExpanded}
                          onClick={() =>
                            setExpandedApiIds((prev) => ({ ...prev, [prof.id]: !prev[prof.id] }))
                          }
                        >
                          <span className={`vl-cred-dot ${dotClass}`} />
                          <ProviderBrandIcon
                            provider={
                              provider ?? {
                                id: `api:${prof.id}`,
                                kind: "api",
                                label: prof.name,
                                protocol: prof.protocol,
                                baseUrl: prof.baseUrl,
                                modelId: primaryModel || null,
                              }
                            }
                            modelId={primaryModel || null}
                            size={15}
                            className="vl-engine-brand"
                          />
                          <strong>{prof.name}</strong>
                          {prof.credentialsUnavailable && (
                            <span className="pill-tag is-warn">{t("sp.providers.missingKeyBadge")}</span>
                          )}
                          {primaryModel && <small className="vl-api-card-model">{primaryModel}</small>}
                          {prof.models.length > 1 && (
                            <small>{t("sp.providers.modelsTotal", { count: prof.models.length })}</small>
                          )}
                          {targetProviderId === `api:${prof.id}` && (
                            <span className="pill-tag is-accent">{t("sp.common.defaultChat")}</span>
                          )}
                          <ChevronRight size={14} className={`vl-cli-chevron ${isExpanded ? "open" : ""}`} />
                        </button>

                        <div className="vl-cli-card-actions">
                          {prof.enabled &&
                            !prof.credentialsUnavailable &&
                            targetProviderId !== `api:${prof.id}` && (
                              <button
                                type="button"
                                className="vl-modal-text-btn"
                                onClick={() =>
                                  void handleSetDefaultProvider(
                                    `api:${prof.id}`,
                                    primaryModel || null,
                                    prof.name
                                  )
                                }
                              >
                                <span>{t("sp.common.setDefault")}</span>
                              </button>
                            )}
                          <button
                            type="button"
                            className="icon-btn-sm"
                            disabled={isTesting || prof.credentialsUnavailable}
                            data-tooltip={t("sp.common.testConnection")}
                            aria-label={t("sp.providers.testProfileAria", { name: prof.name })}
                            onClick={() => void handleTestSavedApi(prof)}
                          >
                            {isTesting ? <Loader2 size={13} className="spin" /> : <Activity size={13} />}
                          </button>
                          <button
                            type="button"
                            className="icon-btn-sm"
                            data-tooltip={t("sp.providers.editProfile", { name: prof.name })}
                            aria-label={t("sp.providers.editProfile", { name: prof.name })}
                            onClick={() => startEditApiProfile(prof)}
                          >
                            <Pencil size={13} />
                          </button>
                          <Switch.Root
                            className="switch-root"
                            data-tooltip={
                              prof.enabled
                                ? t("sp.providers.disableProfile", { name: prof.name })
                                : t("sp.providers.enableProfile", { name: prof.name })
                            }
                            aria-label={t("sp.providers.enableProfile", { name: prof.name })}
                            checked={prof.enabled}
                            onCheckedChange={(checked) => void handleToggleApiProfile(prof, checked)}
                          >
                            <Switch.Thumb className="switch-thumb" />
                          </Switch.Root>
                        </div>
                      </div>

                      {isExpanded && (
                        <div className="vl-engine-details">
                          <p className="vl-engine-path">
                            {prof.protocol} · {prof.baseUrl}
                          </p>
                          <p>
                            {prof.credentialsUnavailable
                              ? t("sp.providers.credUnavailable")
                              : prof.apiKey
                                ? t("sp.providers.apiKeyEncrypted")
                                : t("sp.providers.apiKeyNotSet")}
                            {" · "}
                            {t("sp.providers.enabledModelsCount", { count: prof.models.length })}
                          </p>
                          <div className="mcp-test-tools">
                            {prof.models.slice(0, 12).map((m) => (
                              <span
                                className={`mcp-tool-pill${m === primaryModel ? " is-default" : ""}`}
                                key={m}
                              >
                                {m === primaryModel ? `★ ${m}` : m}
                              </span>
                            ))}
                            {prof.models.length > 12 && (
                              <span className="mcp-tool-pill">+{prof.models.length - 12}</span>
                            )}
                          </div>
                          {testRes && (
                            <ProviderTestBox
                              ok={testRes.ok}
                              text={
                                testRes.ok
                                  ? t("sp.providers.apiConnected", {
                                      ms: testRes.latencyMs,
                                      preview: testRes.replyPreview ?? "",
                                    })
                                  : t("sp.common.connFailed", {
                                      ms: testRes.latencyMs,
                                      error: testRes.error ?? "",
                                    })
                              }
                            />
                          )}
                          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                            <button
                              type="button"
                              className="vl-modal-pill-btn"
                              onClick={() => startEditApiProfile(prof)}
                            >
                              <span>{t("sp.providers.editModelsConfig")}</span>
                            </button>
                            <button
                              type="button"
                              className="vl-modal-text-btn is-danger"
                              aria-label={t("sp.providers.deleteProfileAria", { name: prof.name })}
                              onClick={() => void handleDeleteApiProfile(prof)}
                            >
                              <Trash2 size={13} />
                              <span>{t("sp.common.delete")}</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        ))}

      <SettingsCliAddDialog
        open={cliAddOpen}
        initialTab={cliAddInitialTab}
        onOpenChange={setCliAddOpen}
        onProvidersChanged={onRefreshProviders}
        onNotice={onNotice}
      />
    </div>
  );
}
