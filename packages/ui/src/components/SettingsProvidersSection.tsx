import type {
  AcpProviderId,
  ApiProviderProfile,
  ApiTestResult,
  AppPreferences,
  AppPreferencesPatch,
  CliTestResult,
  ProjectRecord,
  ProviderInfo,
} from "@veloom/shared";
import { Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import type { ApiVendorPreset } from "./ApiProviderCatalog.js";
import { confirmAction } from "./ConfirmDialog.js";
import { LightUsageSection } from "./LightUsageSection.js";
import { SettingsAcpProvidersList } from "./SettingsAcpProvidersList.js";
import { SettingsApiProfileForm } from "./SettingsApiProfileForm.js";
import { SettingsApiProfilesList } from "./SettingsApiProfilesList.js";
import { SettingsCliAddDialog } from "./SettingsCliAddDialog.js";
import type { LoomiSettings } from "./SettingsLoomiControls.js";

export type ProvidersSubTab = "acp" | "api" | "usage";

function mutateIdSet(prev: Set<string>, id: string, add: boolean): Set<string> {
  const next = new Set(prev);
  if (add) next.add(id);
  else next.delete(id);
  return next;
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
    void navSeq;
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
    const providersApi = getVeloomClient().providers;
    void Promise.all([providersApi.listApiProfiles(), providersApi.getSecurityStatus()])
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
      const next = await getVeloomClient().providers.listApiProfiles();
      if (mountedRef.current) setApiProfiles(next);
    });
    if (mountedRef.current) setRefreshingEngines(false);
  }

  async function handleTestSavedApi(profile: ApiProviderProfile) {
    setTestingApiIds((prev) => mutateIdSet(prev, profile.id, true));
    setExpandedApiIds((prev) => ({ ...prev, [profile.id]: true }));
    try {
      const res = await getVeloomClient().providers.testApiProfile(profile);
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
      const res = await getVeloomClient().providers.testCli(providerId, pathArg);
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
      await getVeloomClient().providers.setCliHidden(p.id, true);
      if (mountedRef.current && activeAuthCliId === p.id) setActiveAuthCliId(null);
      await onRefreshProviders();
      if (mountedRef.current) onNotice(t("sp.providers.cliHiddenNotice", { label: p.label }));
    });
  }

  async function handleInstallCliAdapter(p: ProviderInfo) {
    setInstallingAdapterId(p.id);
    await runSafe(
      async () => {
        const res = await getVeloomClient().providers.installCliAdapter(p.id);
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
      const updated = await getVeloomClient().providers.toggleApiProfile(prof.id, checked);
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
      const updated = await getVeloomClient().providers.deleteApiProfile(prof.id);
      if (mountedRef.current) setApiProfiles(updated);
      await onRefreshProviders();
    }, t("sp.providers.deleteProfileFailed"));
  }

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
        <div data-setting-id="providers-usage">
          <LightUsageSection
            project={project}
            providers={providers}
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
          />
        </div>
      )}

      {subTab === "acp" && (
        <div data-setting-id="providers-acp">
          <SettingsAcpProvidersList
            visibleAcpProviders={visibleAcpProviders}
            hiddenAcpProviders={hiddenAcpProviders}
            targetProviderId={targetProviderId}
            preferences={preferences}
            preferencesRef={preferencesRef}
            expandedCliIds={expandedCliIds}
            activeAuthCliId={activeAuthCliId}
            installingAdapterId={installingAdapterId}
            cliPathDrafts={cliPathDrafts}
            testingAcpCliIds={testingAcpCliIds}
            acpCliTestResults={acpCliTestResults}
            onToggleExpanded={(id) => setExpandedCliIds((prev) => ({ ...prev, [id]: !prev[id] }))}
            onSetActiveAuthCliId={setActiveAuthCliId}
            onCliPathDraftChange={(id, value) => setCliPathDrafts((prev) => ({ ...prev, [id]: value }))}
            onSaveCliPathOverride={handleSaveCliPathOverride}
            onTestAcpCli={handleTestAcpCli}
            onHideCliProvider={handleHideCliProvider}
            onInstallCliAdapter={handleInstallCliAdapter}
            onSetDefaultProvider={handleSetDefaultProvider}
            onOpenHiddenDialog={() => {
              setCliAddInitialTab("hidden");
              setCliAddOpen(true);
            }}
            onRefreshProviders={onRefreshProviders}
            onUpdatePreferences={onUpdatePreferences}
            runSafe={runSafe}
          />
        </div>
      )}

      {subTab === "api" && (
        <div data-setting-id="providers-api">
          {apiFormOpen ? (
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
            <SettingsApiProfilesList
              apiProfiles={apiProfiles}
              providers={providers}
              targetProviderId={targetProviderId}
              expandedApiIds={expandedApiIds}
              testingApiIds={testingApiIds}
              apiTestResults={apiTestResults}
              onOpenNewApiForm={openNewApiForm}
              onEditApiProfile={startEditApiProfile}
              onToggleExpanded={(id) => setExpandedApiIds((prev) => ({ ...prev, [id]: !prev[id] }))}
              onSetDefaultProvider={handleSetDefaultProvider}
              onTestSavedApi={handleTestSavedApi}
              onToggleApiProfile={handleToggleApiProfile}
              onDeleteApiProfile={handleDeleteApiProfile}
            />
          )}
        </div>
      )}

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
