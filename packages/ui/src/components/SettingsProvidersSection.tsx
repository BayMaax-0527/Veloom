import { useCallback, useEffect, useRef, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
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
import { LightUsageSection } from "./LightUsageSection.js";
import type { LoomiSettings } from "./SettingsLoomiControls.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";
import { SettingsApiProfileForm } from "./SettingsApiProfileForm.js";
import { SettingsCliAddDialog } from "./SettingsCliAddDialog.js";
import { SettingsCliAuthPanel } from "./SettingsCliAuthPanel.js";

export type ProvidersSubTab = "acp" | "api" | "usage";

const QUICK_START_VENDOR_IDS = ["deepseek", "qwen", "zhipu", "openai", "gemini", "openrouter", "ollama"];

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
  const [testingAcpCliId, setTestingAcpCliId] = useState<string | null>(null);
  const [acpCliTestResults, setAcpCliTestResults] = useState<Record<string, CliTestResult>>({});

  // Direct API state (inline view — zero nested modal)
  const [apiProfiles, setApiProfiles] = useState<ApiProviderProfile[]>([]);
  const [apiFormOpen, setApiFormOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState<ApiProviderProfile | null>(null);
  const [selectedQuickPreset, setSelectedQuickPreset] = useState<ApiVendorPreset | null>(null);
  const [formSessionKey, setFormSessionKey] = useState(0);
  const [testingApiId, setTestingApiId] = useState<string | null>(null);
  const [apiTestResults, setApiTestResults] = useState<Record<string, ApiTestResult>>({});
  const [expandedApiIds, setExpandedApiIds] = useState<Record<string, boolean>>({});
  const [keychainEncrypted, setKeychainEncrypted] = useState<boolean>(false);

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
    try {
      await onRefreshProviders();
      setApiProfiles(await window.veloom.providers.listApiProfiles());
    } finally {
      setRefreshingEngines(false);
    }
  }

  async function handleTestSavedApi(profile: ApiProviderProfile) {
    setTestingApiId(profile.id);
    setExpandedApiIds((prev) => ({ ...prev, [profile.id]: true }));
    try {
      const res = await window.veloom.providers.testApiProfile(profile);
      setApiTestResults((prev) => ({ ...prev, [profile.id]: res }));
    } finally {
      setTestingApiId(null);
    }
  }

  async function handleTestAcpCli(providerId: AcpProviderId, overridePath?: string) {
    setTestingAcpCliId(providerId);
    try {
      const pathArg =
        overridePath !== undefined
          ? overridePath.trim() || null
          : (preferences.cliOverrides[providerId]?.cliPath ?? null);
      const res = await window.veloom.providers.testCli(providerId, pathArg);
      setAcpCliTestResults((prev) => ({ ...prev, [providerId]: res }));
    } finally {
      setTestingAcpCliId(null);
    }
  }

  async function handleSaveCliPathOverride(providerId: AcpProviderId, rawPath: string | null) {
    const trimmed = rawPath?.trim() || "";
    const existing = preferences.cliOverrides[providerId];
    const nextEntry = trimmed
      ? { ...(existing ?? {}), cliPath: trimmed }
      : existing
        ? { ...existing, cliPath: "" }
        : null;
    await onUpdatePreferences({
      cliOverrides: {
        [providerId]: nextEntry,
      },
    });
    await onRefreshProviders();
    setCliPathDrafts((prev) => ({ ...prev, [providerId]: trimmed }));
    onNotice(
      trimmed ? `已更新 ${providerId} 可执行路径并重新探测。` : `已恢复 ${providerId} 自动探测 PATH。`
    );
  }

  async function handleHideCliProvider(p: ProviderInfo) {
    await window.veloom.providers.setCliHidden(p.id, true);
    if (activeAuthCliId === p.id) setActiveAuthCliId(null);
    await onRefreshProviders();
    onNotice(`已隐藏「${p.label}」（未卸载本机 CLI，可随时通过“添加 CLI”恢复）。`);
  }

  async function handleInstallCliAdapter(p: ProviderInfo) {
    setInstallingAdapterId(p.id);
    try {
      const res = await window.veloom.providers.installCliAdapter(p.id);
      if (!res.ok) {
        onNotice(res.error || `为 ${p.label} 安装 ACP 适配器失败`);
        return;
      }
      await onRefreshProviders();
      onNotice(`已为 ${p.label} 补齐官方 ACP 适配器，现可直接调用。`);
    } finally {
      setInstallingAdapterId(null);
    }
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
        <div className="vl-loom-cfg-tabs" role="tablist" aria-label="模型与用量视图">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "acp"}
            className={`vl-loom-cfg-tab${subTab === "acp" ? " active" : ""}`}
            onClick={() => {
              setSubTab("acp");
              closeApiForm();
            }}
          >
            {t("settings.providers.tabAcp")}
            {visibleAcpProviders.length > 0 && (
              <span className="vl-subtab-count">{visibleAcpProviders.length}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "api"}
            className={`vl-loom-cfg-tab${subTab === "api" ? " active" : ""}`}
            onClick={() => setSubTab("api")}
          >
            {t("settings.providers.tabApi")}
            {apiProfiles.length > 0 && <span className="vl-subtab-count">{apiProfiles.length}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "usage"}
            className={`vl-loom-cfg-tab${subTab === "usage" ? " active" : ""}`}
            onClick={() => {
              setSubTab("usage");
              closeApiForm();
            }}
          >
            {t("settings.providers.tabUsage")}
          </button>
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
            <p>支持主流官方 CLI 与 ACP 生态代理，接入后可在「对话与输入」与「Loomi」中分别选用。</p>
          </header>

          <div className="vl-provider-cards">
            {visibleAcpProviders.length === 0 && (
              <div className="vl-cli-empty-channels">
                本机暂未检测到已安装的 CLI Agent。点击右上角「添加 CLI」即可从官方与 ACP
                生态目录一键安装并完成浏览器登录授权，或切换到「直连 API」接入云端大模型。
              </div>
            )}

            {visibleAcpProviders.map((p) => {
              const acpId = p.id as AcpProviderId;
              const savedOverride = preferences.cliOverrides[acpId]?.cliPath ?? "";
              const draftPath = cliPathDrafts[p.id] ?? savedOverride;
              const cliTest = acpCliTestResults[p.id];
              const isTestingCli = testingAcpCliId === p.id;
              const isExpanded = Boolean(expandedCliIds[p.id]);
              const isAuthOpen = activeAuthCliId === p.id;
              const isInstallingAdapter = installingAdapterId === p.id;
              const needsAdapter = p.cliInstalled && !p.adapterAvailable && Boolean(p.canAutoInstallAdapter);
              const needsLogin = p.authStatus === "needs_login";
              const dotClass = needsLogin ? "warn" : !p.ready ? "missing" : "ready";
              const stateLabel = needsAdapter
                ? "缺少适配器"
                : needsLogin
                  ? "待登录授权"
                  : !p.ready
                    ? "未就绪"
                    : p.authStatus === "authenticated"
                      ? "已授权就绪"
                      : "已就绪";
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
                      <small>{p.catalogSource === "acp_registry" ? "ACP 生态" : "官方 CLI"}</small>
                      {p.id === targetProviderId && <span className="pill-tag">默认对话</span>}
                      <span className={`vl-cli-state-pill ${pillClass}`}>{stateLabel}</span>
                      <ChevronRight size={14} className={`vl-cli-chevron ${isExpanded ? "open" : ""}`} />
                    </button>

                    <div className="vl-cli-card-actions">
                      {needsAdapter && (
                        <button
                          type="button"
                          className="vl-modal-pill-btn is-primary"
                          disabled={isInstallingAdapter}
                          data-tooltip={`一键安装官方适配器 ${p.adapterPackage ?? ""}`}
                          onClick={() => void handleInstallCliAdapter(p)}
                        >
                          {isInstallingAdapter ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <Wrench size={12} />
                          )}
                          <span>{isInstallingAdapter ? "补齐中…" : "补齐适配器"}</span>
                        </button>
                      )}

                      {p.ready && !needsLogin && p.id !== targetProviderId && (
                        <button
                          type="button"
                          className="vl-modal-text-btn"
                          onClick={async () => {
                            await onUpdatePreferences({
                              defaultProviderId: p.id,
                              defaultModelId: null,
                              defaultThoughtLevel: null,
                            });
                            onNotice(`已将「${p.label}」设为全局默认对话引擎。`);
                          }}
                        >
                          <span>设为默认</span>
                        </button>
                      )}

                      {p.cliInstalled && (
                        <button
                          type="button"
                          className={needsLogin ? "vl-modal-pill-btn is-primary" : "vl-modal-pill-btn"}
                          data-tooltip={`打开 ${p.label} 官方浏览器登录授权`}
                          onClick={() => setActiveAuthCliId(isAuthOpen ? null : p.id)}
                        >
                          <KeyRound size={12} />
                          <span>{p.authStatus === "authenticated" ? "重新授权" : "登录授权"}</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className="icon-btn-sm"
                        data-tooltip={`隐藏 ${p.label}（不卸载本机 CLI，可随时恢复）`}
                        aria-label={`隐藏 ${p.label}`}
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
                      onAuthCompleted={async (authenticated) => {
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
                      }}
                      onClose={() => setActiveAuthCliId(null)}
                    />
                  )}

                  {isExpanded && (
                    <div className="vl-engine-details">
                      <p>
                        {p.protocol === "acp-native" ? "原生 ACP" : "官方 ACP 适配器"} · {p.vendor}
                        {p.authDetail ? ` · ${p.authDetail}` : ""}
                      </p>
                      <p className="vl-engine-path">
                        {p.cliPath || "未找到可执行文件"}
                        {p.cliVersion && ` · ${p.cliVersion}`}
                      </p>
                      {p.installDir && <p className="vl-engine-path">安装目录：{p.installDir}</p>}
                      <label className="vl-field-label" htmlFor={`cli-path-${acpId}`}>
                        可执行文件路径
                      </label>
                      <div className="api-key-field">
                        <input
                          className="text-input"
                          style={{ flex: 1, fontFamily: "var(--mono)" }}
                          id={`cli-path-${acpId}`}
                          placeholder={`留空则自动探测系统 PATH（如 /opt/homebrew/bin/${acpId === "antigravity" ? "agy" : acpId}）`}
                          value={draftPath}
                          onChange={(e) => setCliPathDrafts((prev) => ({ ...prev, [p.id]: e.target.value }))}
                          onBlur={() => {
                            if (draftPath.trim() !== savedOverride.trim()) {
                              void handleSaveCliPathOverride(acpId, draftPath);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && draftPath.trim() !== savedOverride.trim()) {
                              e.preventDefault();
                              void handleSaveCliPathOverride(acpId, draftPath);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="vl-modal-pill-btn"
                          onClick={async () => {
                            const picked = await window.veloom.settings.pickCliExecutable();
                            if (picked) {
                              setCliPathDrafts((prev) => ({ ...prev, [p.id]: picked }));
                              void handleSaveCliPathOverride(acpId, picked);
                            }
                          }}
                        >
                          <FolderOpen size={13} />
                          <span>浏览…</span>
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
                            <span>恢复自动探测</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="vl-modal-pill-btn"
                          disabled={isTestingCli}
                          onClick={() => void handleTestAcpCli(acpId, draftPath)}
                        >
                          {isTestingCli ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                          <span>{isTestingCli ? "检测中…" : "测试启动"}</span>
                        </button>
                      </div>
                      {cliTest && (
                        <div className={`mcp-test-box ${cliTest.ok ? "ok" : "fail"}`}>
                          <div className="mcp-test-head">
                            {cliTest.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                            <span>
                              {cliTest.ok
                                ? `CLI 可正常启动（${cliTest.latencyMs} ms）· ${cliTest.version || cliTest.cliPath}`
                                : `检测失败（${cliTest.latencyMs} ms）：${cliTest.error}`}
                            </span>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {hiddenAcpProviders.length > 0 && (
            <div className="vl-cli-hidden-bar">
              <span>已隐藏 {hiddenAcpProviders.length} 个本机已安装的 CLI Agent</span>
              <button
                type="button"
                className="vl-modal-pill-btn"
                onClick={() => {
                  setCliAddInitialTab("hidden");
                  setCliAddOpen(true);
                }}
              >
                <Eye size={12} />
                <span>管理 / 恢复</span>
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
                  ? `已保存「${savedName}」并设为默认主对话引擎，对话、Loomi 和定时任务现可直接使用。`
                  : `已保存模型服务「${savedName}」，现在可在对话、Loomi 和定时任务中选择使用。`
              );
              closeApiForm();
            }}
          />
        ) : (
          <section className="vl-settings-section">
            <header>
              <h3>{t("settings.providers.apiGroup")}</h3>
              <p>只需选择厂商并粘贴 API Key 即可自动拉取可用模型；密钥仅加密保存在本机钥匙串中。</p>
            </header>

            {apiProfiles.length === 0 ? (
              <div className="vl-api-empty-launch">
                <p className="vl-api-empty-lead">尚未添加直连 API，选择一个常用厂商快速接入：</p>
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
                    <span>查看全部 20+ 厂商或接入自定义兼容网关</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="vl-provider-cards">
                {apiProfiles.map((prof) => {
                  const testRes = apiTestResults[prof.id];
                  const isTesting = testingApiId === prof.id;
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
                          {prof.credentialsUnavailable && <span className="pill-tag">待补密钥</span>}
                          {primaryModel && <small className="vl-api-card-model">{primaryModel}</small>}
                          {prof.models.length > 1 && <small>共 {prof.models.length} 个</small>}
                          {targetProviderId === `api:${prof.id}` && (
                            <span className="pill-tag">默认对话</span>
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
                                onClick={async () => {
                                  await onUpdatePreferences({
                                    defaultProviderId: `api:${prof.id}`,
                                    defaultModelId: primaryModel || null,
                                    defaultThoughtLevel: null,
                                  });
                                  onNotice(`已将「${prof.name}」设为全局默认对话引擎。`);
                                }}
                              >
                                <span>设为默认</span>
                              </button>
                            )}
                          <button
                            type="button"
                            className="icon-btn-sm"
                            disabled={isTesting || prof.credentialsUnavailable}
                            data-tooltip="测试连通性"
                            aria-label={`测试 ${prof.name} 连通性`}
                            onClick={() => void handleTestSavedApi(prof)}
                          >
                            {isTesting ? <Loader2 size={13} className="spin" /> : <Activity size={13} />}
                          </button>
                          <button
                            type="button"
                            className="icon-btn-sm"
                            data-tooltip={`编辑 ${prof.name}`}
                            aria-label={`编辑 ${prof.name}`}
                            onClick={() => startEditApiProfile(prof)}
                          >
                            <Pencil size={13} />
                          </button>
                          <Switch.Root
                            className="switch-root"
                            data-tooltip={prof.enabled ? `停用 ${prof.name}` : `启用 ${prof.name}`}
                            aria-label={`启用 ${prof.name}`}
                            checked={prof.enabled}
                            onCheckedChange={async (checked) => {
                              setApiProfiles(
                                await window.veloom.providers.toggleApiProfile(prof.id, checked)
                              );
                              await onRefreshProviders();
                            }}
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
                              ? "凭据不可用，请核对密钥和请求头"
                              : prof.apiKey
                                ? "已加密保存 API 密钥"
                                : "未设置 API 密钥"}
                            {` · ${prof.models.length} 个启用模型`}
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
                            <div className={`mcp-test-box ${testRes.ok ? "ok" : "fail"}`}>
                              <div className="mcp-test-head">
                                {testRes.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                                <span>
                                  {testRes.ok
                                    ? `已连通（${testRes.latencyMs} ms）· 返回：「${testRes.replyPreview}」`
                                    : `连接失败（${testRes.latencyMs} ms）：${testRes.error}`}
                                </span>
                              </div>
                            </div>
                          )}
                          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                            <button
                              type="button"
                              className="vl-modal-pill-btn"
                              onClick={() => startEditApiProfile(prof)}
                            >
                              <span>编辑模型与配置</span>
                            </button>
                            <button
                              type="button"
                              className="vl-modal-text-btn is-danger"
                              aria-label={`删除 ${prof.name}`}
                              onClick={async () => {
                                setApiProfiles(await window.veloom.providers.deleteApiProfile(prof.id));
                                await onRefreshProviders();
                              }}
                            >
                              <Trash2 size={13} />
                              <span>删除</span>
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
        onProvidersChanged={async () => {
          await onRefreshProviders();
        }}
        onNotice={onNotice}
      />
    </div>
  );
}
