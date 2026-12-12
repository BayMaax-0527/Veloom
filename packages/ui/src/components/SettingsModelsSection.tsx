import React, { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import {
  Activity,
  CheckCircle2,
  ChevronRight,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Loader2,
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
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
} from "../../../shared/src/Types.js";
import { thoughtLevelsForModel } from "../../../shared/src/CoreTypes.js";
import { SettingsApiProfileForm } from "./SettingsApiProfileForm.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";
import { SettingsCliAddDialog } from "./SettingsCliAddDialog.js";
import { SettingsCliAuthPanel } from "./SettingsCliAuthPanel.js";

interface SettingsModelsSectionProps {
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  providers: ProviderInfo[];
  onRefreshProviders: () => Promise<void>;
  onNotice: (message: string | null) => void;
}

export function SettingsModelsSection({
  preferences,
  onUpdatePreferences,
  providers,
  onRefreshProviders,
  onNotice,
}: SettingsModelsSectionProps) {
  const [refreshingEngines, setRefreshingEngines] = useState(false);

  // Default Engine & Model Config state
  const visibleProviders = providers.filter((p) => !p.hidden);
  const visibleAcpProviders = visibleProviders.filter((p) => p.kind !== "api");
  const hiddenAcpProviders = providers.filter((p) => p.kind !== "api" && p.hidden);
  const [defaultProviderCfg, setDefaultProviderCfg] = useState<ProviderConfigState | null>(null);
  const defaultThoughtLevels = thoughtLevelsForModel(defaultProviderCfg, preferences.defaultModelId);
  const [loadingDefaultCfg, setLoadingDefaultCfg] = useState(false);
  const targetProviderId = preferences.defaultProviderId ?? visibleProviders.find((p) => p.ready)?.id ?? null;
  const [loomOptions, setLoomOptions] = useState<{ source: ProviderInfo; config: ProviderConfigState | null }>();
  const loomBgProviderId = preferences.loomBackgroundProviderId ?? null;
  const loomProvider = visibleProviders.find(p => p.id === loomBgProviderId);
  // A previous instance's options must not be selectable during a switch or provider refresh.
  const loadingLoomBgCfg = !!loomProvider?.ready && loomOptions?.source !== loomProvider;
  const loomModels = loomProvider?.ready && loomOptions?.source === loomProvider ? loomOptions.config?.models ?? [] : [];
  const loomModel = preferences.loomBackgroundModelId ?? "";

  // CLI Add / Inline Auth / Adapter Install state
  const [cliAddOpen, setCliAddOpen] = useState(false);
  const [cliAddInitialTab, setCliAddInitialTab] = useState<"curated" | "acp_registry" | "hidden">("curated");
  const [expandedCliIds, setExpandedCliIds] = useState<Record<string, boolean>>({});
  const [activeAuthCliId, setActiveAuthCliId] = useState<string | null>(null);
  const [installingAdapterId, setInstallingAdapterId] = useState<string | null>(null);

  // ACP CLI custom path & test state
  const [cliPathDrafts, setCliPathDrafts] = useState<Record<string, string>>({});
  const [testingAcpCliId, setTestingAcpCliId] = useState<string | null>(null);
  const [acpCliTestResults, setAcpCliTestResults] = useState<Record<string, CliTestResult>>({});

  // Direct API Provider state
  const [apiProfiles, setApiProfiles] = useState<ApiProviderProfile[]>([]);
  const [apiFormOpen, setApiFormOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState<ApiProviderProfile | null>(null);
  const [formSessionKey, setFormSessionKey] = useState(0);
  const [testingApiId, setTestingApiId] = useState<string | null>(null);
  const [apiTestResults, setApiTestResults] = useState<Record<string, ApiTestResult>>({});
  const [keychainEncrypted, setKeychainEncrypted] = useState<boolean>(false);

  useEffect(() => {
    if (!targetProviderId) {
      setDefaultProviderCfg(null);
      setLoadingDefaultCfg(false);
      return;
    }
    let cancelled = false;
    setDefaultProviderCfg(null);
    setLoadingDefaultCfg(true);
    void window.veloom.providers
      .getConfig(targetProviderId, null)
      .then((cfg) => {
        if (!cancelled) setDefaultProviderCfg(cfg);
      })
      .catch(() => {
        if (!cancelled) setDefaultProviderCfg(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDefaultCfg(false);
      });
    return () => {
      cancelled = true;
    };
  }, [targetProviderId, providers]);

  useEffect(() => {
    setLoomOptions(undefined);
    if (!loomProvider?.ready) return;
    let cancelled = false;
    void window.veloom.providers
      .getConfig(loomProvider.id, null)
      .then((cfg) => {
        if (!cancelled) setLoomOptions({ source: loomProvider, config: cfg?.providerId === loomProvider.id ? cfg : null });
      })
      .catch(() => {
        if (!cancelled) setLoomOptions({ source: loomProvider, config: null });
      });
    return () => {
      cancelled = true;
    };
  }, [loomProvider]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      window.veloom.providers.listApiProfiles(),
      window.veloom.providers.getSecurityStatus(),
    ])
      .then(([profiles, security]) => {
        if (active) {
          setApiProfiles(profiles);
          setKeychainEncrypted(Boolean(security?.keychainEncrypted));
        }
      })
      .catch((error) => {
        if (active) onNotice(error instanceof Error ? error.message : String(error));
      });
    return () => {
      active = false;
    };
  }, [onNotice]);

  function openNewApiForm() {
    setEditingProfile(null);
    setFormSessionKey((n) => n + 1);
    setApiFormOpen(true);
  }

  function startEditApiProfile(p: ApiProviderProfile) {
    setEditingProfile(p);
    setFormSessionKey((n) => n + 1);
    setApiFormOpen(true);
  }

  function closeApiForm() {
    setApiFormOpen(false);
    setEditingProfile(null);
  }

  async function handleTestSavedApi(profile: ApiProviderProfile) {
    setTestingApiId(profile.id);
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
          : preferences.cliOverrides[providerId]?.cliPath ?? null;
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
      trimmed
        ? `已更新 ${providerId} 可执行路径并重新探测。`
        : `已恢复 ${providerId} 自动探测 PATH。`
    );
  }

  async function handleHideCliProvider(p: ProviderInfo) {
    await window.veloom.providers.setCliHidden(p.id, true);
    if (activeAuthCliId === p.id) setActiveAuthCliId(null);
    await onRefreshProviders();
    onNotice(`已隐藏「${p.label}」（未卸载本机 CLI，可随时通过“添加 CLI Agent”恢复）。`);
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

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>模型与引擎</h2>
      </header>

      {/* 默认对话与定时任务引擎 */}
      <section className="vl-settings-section">
        <header>
          <h3>默认策略</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">默认引擎</div>
            </div>
            <select
              className="text-input vl-settings-select"
              aria-label="默认引擎"
              value={preferences.defaultProviderId ?? ""}
              onChange={(e) => {
                const nextId = (e.target.value || null) as ProviderId | null;
                void onUpdatePreferences({
                  defaultProviderId: nextId,
                  defaultModelId: null,
                  defaultThoughtLevel: null,
                });
              }}
            >
              <option value="">自动选择首个就绪引擎</option>
              {preferences.defaultProviderId &&
                !visibleProviders.some((p) => p.id === preferences.defaultProviderId) && (
                  <option value={preferences.defaultProviderId} disabled>
                    {preferences.defaultProviderId} · 不可用
                  </option>
                )}
              {visibleProviders.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.ready}>
                  {p.label}（{p.kind === "api" ? "直连 API" : p.vendor}）{p.ready ? "" : " · 未就绪"}
                </option>
              ))}
            </select>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">默认模型</div>
              <p>
                {loadingDefaultCfg
                  ? "正在读取该引擎可用模型列表…"
                  : defaultProviderCfg?.models.length
                    ? `当前引擎已发现 ${defaultProviderCfg.models.length} 个可用模型。`
                    : "将跟随目标引擎的默认模型。"}
              </p>
            </div>
            <select
              className="text-input vl-settings-select"
              aria-label="默认模型"
              disabled={loadingDefaultCfg || !(defaultProviderCfg?.models.length)}
              value={preferences.defaultModelId ?? ""}
              onChange={(e) =>
                void onUpdatePreferences({ defaultModelId: e.target.value || null })
              }
            >
              <option value="">
                {defaultProviderCfg?.currentModelId
                  ? `跟随引擎 · ${defaultProviderCfg.currentModelId}`
                  : "使用引擎默认模型"}
              </option>
              {preferences.defaultModelId &&
                !defaultProviderCfg?.models.some((m) => m.value === preferences.defaultModelId) && (
                  <option value={preferences.defaultModelId} disabled>
                    {preferences.defaultModelId} · {loadingDefaultCfg ? "读取中" : "未在列表中"}
                  </option>
                )}
              {(defaultProviderCfg?.models ?? []).map((m) => (
                <option key={m.value} value={m.value}>
                  {m.name}
                </option>
              ))}
            </select>
          </div>

          {defaultThoughtLevels.length > 0 && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">默认思考强度</div>
              </div>
              <select
                className="text-input vl-settings-select"
                aria-label="默认思考强度"
                value={preferences.defaultThoughtLevel ?? ""}
                onChange={(e) =>
                  void onUpdatePreferences({ defaultThoughtLevel: e.target.value || null })
                }
              >
                <option value="">使用引擎默认档位</option>
                {defaultThoughtLevels.map((lvl) => (
                  <option key={lvl.value} value={lvl.value}>
                    {lvl.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {targetProviderId && (defaultProviderCfg?.modes?.length ?? 0) > 0 && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">默认官方授权模式 (ACP)</div>
                <p>新建会话启动该 CLI 时自动带入此官方授权模式。</p>
              </div>
              <select
                className="text-input vl-settings-select"
                aria-label="默认官方授权模式"
                value={preferences.defaultModesByProvider?.[targetProviderId] ?? ""}
                onChange={(e) =>
                  void onUpdatePreferences({
                    defaultModesByProvider: {
                      [targetProviderId]: e.target.value || null,
                    },
                  })
                }
              >
                <option value="">
                  {defaultProviderCfg?.currentModeId
                    ? `跟随 CLI 默认 · ${defaultProviderCfg.modes?.find((m) => m.value === defaultProviderCfg.currentModeId)?.name ?? defaultProviderCfg.currentModeId}`
                    : "跟随 CLI 默认授权模式"}
                </option>
                {(defaultProviderCfg?.modes ?? []).map((mode) => (
                  <option key={mode.value} value={mode.value}>
                    {mode.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">脉络整理模型</div>
              <p>建议选择能准确引用原文、区分责任人并稳定输出结构化结果的模型。当前手动更新支持 OpenAI 兼容接口，其他选择会保留，无法运行时会提示。</p>
            </div>
            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6, flexShrink: 0 }}>
              <select
                className="text-input vl-settings-select"
                aria-label="后台脉络整理引擎"
                value={preferences.loomBackgroundProviderId ?? ""}
                onChange={(e) =>
                  void onUpdatePreferences({
                    loomBackgroundProviderId: (e.target.value || null) as ProviderId | null,
                    loomBackgroundModelId: null,
                  })
                }
              >
                <option value="">跟随主对话默认引擎</option>
                {loomBgProviderId && !loomProvider && (
                  <option value={loomBgProviderId} disabled>{loomBgProviderId} · 不可用</option>
                )}
                {visibleProviders.map((p) => (
                  <option key={p.id} value={p.id} disabled={!p.ready}>
                    {p.label}（{p.kind === "api" ? "直连 API" : p.vendor}）{p.ready ? "" : " · 未就绪"}
                  </option>
                ))}
              </select>
              {loomBgProviderId && (loadingLoomBgCfg || loomModels.length > 0 || !!loomModel) && (
                <select
                  className="text-input vl-settings-select"
                  aria-label="后台脉络整理模型"
                  disabled={loadingLoomBgCfg || !loomProvider?.ready}
                  value={loomModel}
                  onChange={(e) =>
                    void onUpdatePreferences({ loomBackgroundModelId: e.target.value || null })
                  }
                >
                  <option value="">{loadingLoomBgCfg ? "读取模型中…" : "使用该引擎默认模型"}</option>
                  {loomModel && !loomModels.some(m => m.value === loomModel) && (
                    <option value={loomModel}>{loomModel} · {loadingLoomBgCfg ? "读取中" : "未在列表中"}</option>
                  )}
                  {loomModels.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">对话摘要与上下文压缩专用模型</div>
              <p>长对话自动压缩与手动浓缩时优先使用的轻量直连 API 模型，兼顾速度与成本。</p>
            </div>
            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6, flexShrink: 0 }}>
              <select
                className="text-input vl-settings-select"
                aria-label="对话摘要与压缩引擎"
                value={preferences.summaryProviderId ?? ""}
                onChange={(e) =>
                  void onUpdatePreferences({
                    summaryProviderId: (e.target.value || null) as ProviderId | null,
                    summaryModelId: null,
                  })
                }
              >
                <option value="">跟随当前会话或首个可用 API</option>
                {apiProfiles
                  .filter((p) => p.enabled)
                  .map((p) => (
                    <option key={p.id} value={`api:${p.id}`}>
                      {p.name}（直连 API）
                    </option>
                  ))}
              </select>
              {(() => {
                const sid = preferences.summaryProviderId;
                const matchedProfile = sid?.startsWith("api:")
                  ? apiProfiles.find((p) => `api:${p.id}` === sid && p.enabled)
                  : null;
                if (!matchedProfile || matchedProfile.models.length === 0) return null;
                return (
                  <select
                    className="text-input vl-settings-select"
                    aria-label="对话摘要与压缩模型"
                    value={preferences.summaryModelId ?? ""}
                    onChange={(e) =>
                      void onUpdatePreferences({ summaryModelId: e.target.value || null })
                    }
                  >
                    <option value="">使用该通道默认模型（{matchedProfile.defaultModel}）</option>
                    {matchedProfile.models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                );
              })()}
            </div>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>本机 CLI 与直连 API 通道</h3>
          <div className="vl-settings-section-actions">
            <button
              type="button"
              className="vl-modal-text-btn"
              disabled={refreshingEngines}
              onClick={async () => {
                setRefreshingEngines(true);
                try {
                  await onRefreshProviders();
                  setApiProfiles(await window.veloom.providers.listApiProfiles());
                } finally {
                  setRefreshingEngines(false);
                }
              }}
            >
              <RefreshCw size={12} className={refreshingEngines ? "spin" : ""} />
              <span>重新探测</span>
            </button>
            {!apiFormOpen && (
              <>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  onClick={() => {
                    setCliAddInitialTab("curated");
                    setCliAddOpen(true);
                  }}
                >
                  <Plus size={12} />
                  <span>添加 CLI</span>
                </button>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  onClick={openNewApiForm}
                >
                  <Plus size={12} />
                  <span>添加 API</span>
                </button>
              </>
            )}
          </div>
        </header>
        <div className="vl-provider-cards">
          {visibleAcpProviders.length === 0 && apiProfiles.length === 0 && (
            <div className="vl-cli-empty-channels">
              本机暂未检测到已安装的 AI 运营商 CLI Agent。点击下方“添加 CLI Agent (ACP)”即可从主流官方及 ACP 生态目录中一键安装并完成浏览器登录授权，或添加直连 API。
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
            const dotClass = !p.ready ? "missing" : needsLogin ? "warn" : "ready";
            const stateLabel = needsAdapter
              ? "缺少适配器"
              : !p.ready
                ? "未就绪"
                : needsLogin
                  ? "待登录授权"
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
                    onClick={() =>
                      setExpandedCliIds((prev) => ({ ...prev, [p.id]: !prev[p.id] }))
                    }
                  >
                    <span className={`vl-cred-dot ${dotClass}`} />
                    <ProviderBrandIcon provider={p} size={15} className="vl-engine-brand" />
                    <strong>{p.label}</strong>
                    <small>{p.catalogSource === "acp_registry" ? "ACP 生态" : "官方 CLI"}</small>
                    {p.id === targetProviderId && <span className="pill-tag">默认</span>}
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
                    onAuthCompleted={async () => {
                      await onRefreshProviders();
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
                    {p.installDir && (
                      <p className="vl-engine-path">安装目录：{p.installDir}</p>
                    )}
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
                        onChange={(e) =>
                          setCliPathDrafts((prev) => ({ ...prev, [p.id]: e.target.value }))
                        }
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

          {/* 已配置的直连模型 API */}
          {apiProfiles.map((prof) => {
            const testRes = apiTestResults[prof.id];
            const isTesting = testingApiId === prof.id;
            const provider = providers.find((item) => item.apiProfileId === prof.id);
            return (
              <details className="vl-settings-disclosure vl-engine-entry" key={prof.id}>
                <summary>
                  <span className={`vl-cred-dot ${provider?.ready ? "ready" : "missing"}`} />
                  <ProviderBrandIcon
                    provider={
                      provider ?? {
                        id: `api:${prof.id}`,
                        kind: "api",
                        label: prof.name,
                        protocol: prof.protocol,
                        baseUrl: prof.baseUrl,
                        modelId: prof.defaultModel || prof.models[0] || null,
                      }
                    }
                    modelId={prof.defaultModel || prof.models[0] || null}
                    size={15}
                    className="vl-engine-brand"
                  />
                  <strong>{prof.name}</strong>
                  <small>直连 API</small>
                  {targetProviderId === `api:${prof.id}` && <span className="pill-tag">默认</span>}
                  <span className="vl-engine-state">
                    {!prof.enabled ? "已停用" : provider?.ready ? "已配置" : "待配置"}
                  </span>
                  <ChevronRight size={14} />
                </summary>
                <div className="vl-engine-details">
                  <div className="vl-engine-details-bar">
                    <div className="vl-engine-details-group">
                      <button
                        type="button"
                        className="vl-modal-pill-btn"
                        disabled={isTesting}
                        onClick={() => void handleTestSavedApi(prof)}
                      >
                        {isTesting ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                        <span>{isTesting ? "测试中…" : "测试连通"}</span>
                      </button>
                      <button
                        type="button"
                        className="vl-modal-pill-btn"
                        onClick={() => startEditApiProfile(prof)}
                      >
                        <span>编辑配置</span>
                      </button>
                    </div>
                    <div className="vl-engine-details-group">
                      <Switch.Root
                        className="switch-root"
                        data-tooltip={prof.enabled ? `停用 ${prof.name}` : `启用 ${prof.name}`}
                        aria-label={`启用 ${prof.name}`}
                        checked={prof.enabled}
                        onCheckedChange={async (checked) => {
                          setApiProfiles(await window.veloom.providers.toggleApiProfile(prof.id, checked));
                          await onRefreshProviders();
                        }}
                      >
                        <Switch.Thumb className="switch-thumb" />
                      </Switch.Root>
                      <button
                        type="button"
                        className="vl-modal-text-btn is-danger"
                        data-tooltip={`删除 ${prof.name}`}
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
                  <p className="vl-engine-path">
                    {prof.protocol} · {prof.baseUrl}
                  </p>
                  <p>
                    {prof.credentialsUnavailable ? "凭据不可用，请核对密钥和请求头" : prof.apiKey ? "已保存 API 密钥" : "未设置 API 密钥"} · {prof.models.length} 个模型
                  </p>
                  <div className="mcp-test-tools">
                    {prof.models.slice(0, 8).map((m) => (
                      <span className="mcp-tool-pill" key={m}>
                        {m}
                      </span>
                    ))}
                    {prof.models.length > 8 && (
                      <span className="mcp-tool-pill">+{prof.models.length - 8}</span>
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
                </div>
              </details>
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

        {apiFormOpen && (
          <SettingsApiProfileForm
            key={formSessionKey}
            initialProfile={editingProfile}
            keychainEncrypted={keychainEncrypted}
            onCancel={closeApiForm}
            onNotice={onNotice}
            onSaved={async (updated, savedName) => {
              setApiProfiles(updated);
              await onRefreshProviders();
              onNotice(`已保存直连 API 配置「${savedName}」，现在可在对话框右下角和定时任务中切换使用。`);
              closeApiForm();
            }}
          />
        )}

        <SettingsCliAddDialog
          open={cliAddOpen}
          initialTab={cliAddInitialTab}
          onOpenChange={setCliAddOpen}
          onProvidersChanged={async () => {
            await onRefreshProviders();
          }}
          onNotice={onNotice}
        />
      </section>
    </div>
  );
}
