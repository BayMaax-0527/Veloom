import React, { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import {
  Activity,
  CheckCircle2,
  ChevronRight,
  FolderOpen,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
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
  ProxyMode,
} from "../../../shared/src/Types.js";
import { SettingsApiProfileForm } from "./SettingsApiProfileForm.js";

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
  const [defaultProviderCfg, setDefaultProviderCfg] = useState<ProviderConfigState | null>(null);
  const [loadingDefaultCfg, setLoadingDefaultCfg] = useState(false);
  const targetProviderId = preferences.defaultProviderId ?? providers.find((p) => p.ready)?.id ?? null;

  // Network Proxy form drafts
  const [proxyUrlDraft, setProxyUrlDraft] = useState(preferences.proxy.url);
  const [proxyBypassDraft, setProxyBypassDraft] = useState(preferences.proxy.bypass);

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
    setProxyUrlDraft(preferences.proxy.url);
    setProxyBypassDraft(preferences.proxy.bypass);
  }, [preferences.proxy.url, preferences.proxy.bypass]);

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
    await onUpdatePreferences({
      cliOverrides: {
        [providerId]: trimmed ? { cliPath: trimmed } : null,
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

  async function handleSaveProxy(modeOverride?: ProxyMode) {
    const mode = modeOverride ?? preferences.proxy.mode;
    await onUpdatePreferences({
      proxy: {
        mode,
        url: proxyUrlDraft.trim(),
        bypass: proxyBypassDraft.trim() || "localhost,127.0.0.1,::1",
      },
    });
    onNotice(
      mode === "manual"
        ? `已应用手动代理：${proxyUrlDraft.trim() || "（未填写地址，将按系统代理回退）"}`
        : mode === "direct"
          ? "已切换为直连模式（忽略系统代理与环境变量代理）。"
          : "已切换为跟随系统网络代理。"
    );
  }

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head vl-settings-head-row">
        <div>
          <h2>模型与引擎</h2>
        </div>
        <button
          type="button"
          className="btn-ghost btn-sm"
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
      </header>

      {/* 默认对话与定时任务引擎 */}
      <section className="vl-settings-section">
        <header>
          <h3>新对话与定时任务的默认设置</h3>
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
              {preferences.defaultProviderId && !providers.some((p) => p.id === preferences.defaultProviderId) && (
                <option value={preferences.defaultProviderId} disabled>
                  {preferences.defaultProviderId} · 不可用
                </option>
              )}
              {providers.map((p) => (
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

          {(defaultProviderCfg?.thoughtLevels.length ?? 0) > 0 && (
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
                {(defaultProviderCfg?.thoughtLevels ?? []).map((lvl) => (
                  <option key={lvl.value} value={lvl.value}>
                    {lvl.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>模型通道</h3>
        </header>
        <div className="vl-provider-cards">
          {providers
            .filter((p) => p.kind !== "api")
            .map((p) => {
              const acpId = p.id as AcpProviderId;
              const savedOverride = preferences.cliOverrides[acpId]?.cliPath ?? "";
              const draftPath = cliPathDrafts[p.id] ?? savedOverride;
              const cliTest = acpCliTestResults[p.id];
              const isTestingCli = testingAcpCliId === p.id;
              return (
                <details className="vl-settings-disclosure vl-engine-entry" key={p.id}>
                  <summary>
                    <span className={`vl-cred-dot ${p.ready ? "ready" : "missing"}`} />
                    <strong>{p.label}</strong>
                    <small>官方 CLI</small>
                    {p.id === targetProviderId && <span className="pill-tag">默认</span>}
                    <span className="vl-engine-state">
                      {p.ready ? "已就绪" : p.cliInstalled ? "适配器未就绪" : "未安装"}
                    </span>
                    <ChevronRight size={14} />
                  </summary>
                  <div className="vl-engine-details">
                    <p>
                      {p.protocol === "acp-native" ? "原生 ACP" : "官方 ACP 适配器"} · {p.vendor}
                    </p>
                    <p className="vl-engine-path">
                      {p.cliPath || "未找到可执行文件"}
                      {p.cliVersion && ` · ${p.cliVersion}`}
                    </p>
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
                      />
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={async () => {
                          const picked = await window.veloom.settings.pickCliExecutable();
                          if (picked) {
                            setCliPathDrafts((prev) => ({ ...prev, [p.id]: picked }));
                          }
                        }}
                      >
                        <FolderOpen size={12} />
                        <span>浏览…</span>
                      </button>
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 8 }}>
                      {savedOverride && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => void handleSaveCliPathOverride(acpId, null)}
                        >
                          <RotateCcw size={12} />
                          <span>恢复自动探测</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={isTestingCli}
                        onClick={() => void handleTestAcpCli(acpId, draftPath)}
                      >
                        {isTestingCli ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                        <span>{isTestingCli ? "检测中…" : "测试启动"}</span>
                      </button>
                      <button
                        type="button"
                        className="btn-primary btn-sm"
                        onClick={() => void handleSaveCliPathOverride(acpId, draftPath)}
                      >
                        <span>保存路径</span>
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
                </details>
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
                  <strong>{prof.name}</strong>
                  <small>直连 API</small>
                  {targetProviderId === `api:${prof.id}` && <span className="pill-tag">默认</span>}
                  <span className="vl-engine-state">
                    {!prof.enabled ? "已停用" : provider?.ready ? "已配置" : "待配置"}
                  </span>
                  <ChevronRight size={14} />
                </summary>
                <div className="vl-engine-details">
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      disabled={isTesting}
                      onClick={() => void handleTestSavedApi(prof)}
                    >
                      {isTesting ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                      <span>{isTesting ? "测试中…" : "测试"}</span>
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => startEditApiProfile(prof)}
                    >
                      <span>配置</span>
                    </button>
                    <Switch.Root
                      className="switch-root"
                      title={prof.enabled ? `停用 ${prof.name}` : `启用 ${prof.name}`}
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
                      className="icon-btn-sm"
                      title="删除"
                      onClick={async () => {
                        setApiProfiles(await window.veloom.providers.deleteApiProfile(prof.id));
                        await onRefreshProviders();
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                  <p className="vl-engine-path">
                    {prof.protocol} · {prof.baseUrl}
                  </p>
                  <p>
                    {prof.apiKey ? "已保存 API 密钥" : "未设置 API 密钥"} · {prof.models.length} 个模型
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

        {!apiFormOpen ? (
          <button
            type="button"
            className="vl-settings-add-dashed"
            onClick={openNewApiForm}
          >
            <Plus size={15} />
            <span>添加直连模型 API 提供方</span>
          </button>
        ) : (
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
      </section>

      <details className="vl-settings-disclosure vl-proxy-details">
        <summary>
          <span>网络与代理</span>
          <small>{{ system: "跟随系统", manual: "手动代理", direct: "直连" }[preferences.proxy.mode]}</small>
          <ChevronRight size={14} />
        </summary>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">代理模式</div>
              <p>用于模型 API、内置网页和 CLI。</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="网络代理模式">
              {(
                [
                  { id: "system", label: "跟随系统" },
                  { id: "manual", label: "手动代理" },
                  { id: "direct", label: "直连" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={preferences.proxy.mode === opt.id}
                  className="vl-segmented-tab"
                  onClick={() => void handleSaveProxy(opt.id)}
                >
                  <span>{opt.label}</span>
                </button>
              ))}
            </div>
          </div>

          {preferences.proxy.mode === "manual" && (
            <div className="vl-settings-proxy-box">
              <div className="form-grid">
                <label className="vl-field-block">
                  <span className="vl-field-label">代理地址（HTTP / HTTPS / SOCKS5）</span>
                  <input
                    className="text-input"
                    style={{ fontFamily: "var(--mono)" }}
                    placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:7891"
                    value={proxyUrlDraft}
                    onChange={(e) => setProxyUrlDraft(e.target.value)}
                  />
                </label>
                <label className="vl-field-block">
                  <span className="vl-field-label">绕过列表（NO_PROXY）</span>
                  <input
                    className="text-input"
                    style={{ fontFamily: "var(--mono)" }}
                    placeholder="localhost,127.0.0.1,::1"
                    value={proxyBypassDraft}
                    onChange={(e) => setProxyBypassDraft(e.target.value)}
                  />
                </label>
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 10 }}>
                <button
                  type="button"
                  className="btn-primary btn-sm"
                  onClick={() => void handleSaveProxy("manual")}
                >
                  <Globe size={12} />
                  <span>保存并应用代理</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
