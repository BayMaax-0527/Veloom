import React, { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import "./settings-panels.css";
import {
  Activity,
  BarChart3,
  CheckCircle2,
  ChevronRight,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  Globe,
  KeyRound,
  Loader2,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sun,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import type {
  AcpProviderId,
  ApiProtocol,
  ApiProviderProfile,
  ApiTestResult,
  AppPreferences,
  AppPreferencesPatch,
  CliTestResult,
  PermissionPolicy,
  ProjectRecord,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ProxyMode,
  ThemePreference,
} from "../../../shared/src/types.js";
import { LightUsageSection } from "./LightUsageSection.js";

const API_PRESETS: Array<{
  id: string;
  label: string;
  name: string;
  protocol: ApiProtocol;
  baseUrl: string;
  models: string[];
  thoughtLevels?: string[];
}> = [
  {
    id: "deepseek",
    label: "DeepSeek",
    name: "DeepSeek API",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "openai",
    label: "OpenAI",
    name: "OpenAI API",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    models: ["gpt-4.1", "gpt-4o", "o3-mini"],
    thoughtLevels: ["low", "medium", "high"],
  },
  {
    id: "anthropic",
    label: "Anthropic",
    name: "Anthropic Claude",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    models: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-3-7-sonnet-latest"],
    thoughtLevels: ["off", "low", "medium", "high"],
  },
  {
    id: "gemini",
    label: "Gemini",
    name: "Google Gemini API",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    name: "OpenRouter",
    protocol: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    models: ["anthropic/claude-sonnet-4", "openai/gpt-4.1", "deepseek/deepseek-r1"],
  },
  {
    id: "moonshot",
    label: "Kimi (Moonshot)",
    name: "Moonshot Kimi",
    protocol: "openai-compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    models: ["kimi-k2-0711-preview", "moonshot-v1-128k"],
  },
  {
    id: "qwen",
    label: "通义千问",
    name: "Qwen (DashScope)",
    protocol: "openai-compatible",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: ["qwen-max", "qwen-plus", "qwq-plus"],
  },
  {
    id: "ollama",
    label: "Ollama 本地",
    name: "Ollama Local",
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    models: ["qwen2.5:14b", "deepseek-r1:14b"],
  },
];

export type SettingsSection = "general" | "engines" | "background" | "usage";

interface Props {
  inModal?: boolean;
  section: SettingsSection;
  themePreference: ThemePreference;
  onChangeThemePreference: (theme: ThemePreference) => void;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  onRefreshProviders: () => Promise<void>;
  onPickProject?: () => Promise<void>;
  onOpenUsage?: () => void;
}

function parseKeyValueLines(raw: string, separator: "=" | ":"): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (key) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatKeyValueLines(rec?: Record<string, string>, separator: "=" | ":" = "="): string {
  if (!rec) return "";
  return Object.entries(rec)
    .map(([k, v]) => `${k}${separator === ":" ? ": " : "="}${v}`)
    .join("\n");
}

export function SettingsView({
  inModal = false,
  section,
  themePreference,
  onChangeThemePreference,
  preferences,
  onUpdatePreferences,
  project,
  providers,
  onRefreshProviders,
  onPickProject,
  onOpenUsage,
}: Props) {
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshingEngines, setRefreshingEngines] = useState(false);
  const [permissionPolicy, setPermissionPolicy] = useState<PermissionPolicy | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);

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

  useEffect(() => {
    setProxyUrlDraft(preferences.proxy.url);
    setProxyBypassDraft(preferences.proxy.bypass);
  }, [preferences.proxy.url, preferences.proxy.bypass]);

  useEffect(() => {
    if (!targetProviderId || section !== "engines") {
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
  }, [targetProviderId, providers, section]);

  // Direct API Provider state
  const [apiProfiles, setApiProfiles] = useState<ApiProviderProfile[]>([]);
  const [apiFormOpen, setApiFormOpen] = useState(false);
  const [editingApiId, setEditingApiId] = useState<string | null>(null);
  const [apiName, setApiName] = useState("");
  const [apiProtocol, setApiProtocol] = useState<ApiProtocol>("openai-compatible");
  const [apiBaseUrl, setApiBaseUrl] = useState("https://api.openai.com/v1");
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [apiModelsText, setApiModelsText] = useState("");
  const [apiThoughtText, setApiThoughtText] = useState("");
  const [apiHeadersText, setApiHeadersText] = useState("");
  const [fetchingApiModels, setFetchingApiModels] = useState(false);
  const [testingApiId, setTestingApiId] = useState<string | null>(null);
  const [apiTestResults, setApiTestResults] = useState<Record<string, ApiTestResult>>({});
  const [draftApiTestResult, setDraftApiTestResult] = useState<ApiTestResult | null>(null);
  const [keychainEncrypted, setKeychainEncrypted] = useState<boolean>(false);

  useEffect(() => {
    let active = true;
    async function loadSection() {
      if (section === "background") {
        setPermissionPolicy(null);
        const policy = await window.veloom.settings.getPermissionPolicy();
        if (active) setPermissionPolicy(policy);
      } else if (section === "engines") {
        const [profiles, security] = await Promise.all([
          window.veloom.providers.listApiProfiles(),
          window.veloom.providers.getSecurityStatus(),
        ]);
        if (active) {
          setApiProfiles(profiles);
          setKeychainEncrypted(Boolean(security?.keychainEncrypted));
        }
      }
    }
    void loadSection().catch(error => {
      if (active) setNotice(error instanceof Error ? error.message : String(error));
    });
    return () => { active = false; };
  }, [section]);

  function resetApiForm() {
    setApiFormOpen(false);
    setEditingApiId(null);
    setApiName("");
    setApiProtocol("openai-compatible");
    setApiBaseUrl("https://api.openai.com/v1");
    setApiKey("");
    setShowApiKey(false);
    setApiModelsText("");
    setApiThoughtText("");
    setApiHeadersText("");
    setDraftApiTestResult(null);
  }

  function applyApiPreset(preset: (typeof API_PRESETS)[number]) {
    setApiFormOpen(true);
    setEditingApiId(null);
    setApiName(preset.name);
    setApiProtocol(preset.protocol);
    setApiBaseUrl(preset.baseUrl);
    setApiModelsText(preset.models.join(", "));
    setApiThoughtText((preset.thoughtLevels ?? []).join(", "));
    setDraftApiTestResult(null);
  }

  function startEditApiProfile(p: ApiProviderProfile) {
    setApiFormOpen(true);
    setEditingApiId(p.id);
    setApiName(p.name);
    setApiProtocol(p.protocol);
    setApiBaseUrl(p.baseUrl);
    setApiKey(p.apiKey);
    setShowApiKey(false);
    setApiModelsText(p.models.join(", "));
    setApiThoughtText((p.thoughtLevels ?? []).join(", "));
    setApiHeadersText(formatKeyValueLines(p.headers, ":"));
    setDraftApiTestResult(null);
  }

  function buildDraftApiProfile(): ApiProviderProfile {
    const models = apiModelsText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const thoughtLevels = apiThoughtText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const slug =
      editingApiId ||
      apiName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") ||
      `custom-${Date.now().toString(36).slice(-4)}`;
    return {
      id: slug,
      name: apiName.trim() || slug,
      protocol: apiProtocol,
      baseUrl: apiBaseUrl.trim(),
      apiKey: apiKey.trim(),
      defaultModel: models[0] ?? "",
      models,
      thoughtLevels: thoughtLevels.length > 0 ? thoughtLevels : undefined,
      headers: parseKeyValueLines(apiHeadersText, ":"),
      enabled: true,
    };
  }

  async function handleSaveApiProfile(e: React.FormEvent) {
    e.preventDefault();
    const draft = buildDraftApiProfile();
    if (!draft.baseUrl || draft.models.length === 0) {
      setNotice("请填写 API Base URL 并至少配置一个模型 ID。");
      return;
    }
    const updated = await window.veloom.providers.upsertApiProfile(draft);
    setApiProfiles(updated);
    await onRefreshProviders();
    setNotice(`已保存直连 API 配置「${draft.name}」，现在可在对话框右下角和定时任务中切换使用。`);
    resetApiForm();
  }

  async function handleFetchDraftModels() {
    if (!apiBaseUrl.trim()) {
      setNotice("请先填写 API Base URL。");
      return;
    }
    setFetchingApiModels(true);
    setNotice(null);
    try {
      const res = await window.veloom.providers.fetchApiModels({
        protocol: apiProtocol,
        baseUrl: apiBaseUrl.trim(),
        apiKey: apiKey.trim(),
        headers: parseKeyValueLines(apiHeadersText, ":"),
      });
      if (res.ok && res.models.length > 0) {
        setApiModelsText(res.models.slice(0, 30).join(", "));
        setNotice(
          `已自动拉取 ${res.models.length} 个模型（已填入前 ${Math.min(30, res.models.length)} 个，可按需删减）。`
        );
      } else {
        setNotice(`拉取模型列表失败：${res.error || "服务未返回模型列表，可手动填写模型 ID。"}`);
      }
    } finally {
      setFetchingApiModels(false);
    }
  }

  async function handleTestDraftApi() {
    const draft = buildDraftApiProfile();
    setTestingApiId("__draft__");
    setDraftApiTestResult(null);
    try {
      const res = await window.veloom.providers.testApiProfile(draft);
      setDraftApiTestResult(res);
    } finally {
      setTestingApiId(null);
    }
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

  async function handleUpdatePolicy(patch: Partial<PermissionPolicy>) {
    if (!permissionPolicy || savingPolicy) return;
    setSavingPolicy(true);
    try {
      setPermissionPolicy(await window.veloom.settings.setPermissionPolicy({ ...permissionPolicy, ...patch }));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingPolicy(false);
    }
  }

  async function handleClearSessionApprovals() {
    const res = await window.veloom.settings.clearSessionApprovals();
    setNotice(
      res.clearedSessions > 0
        ? `已清空 ${res.clearedSessions} 个活跃会话中记住的临时工具授权。`
        : "当前没有需要清空的会话临时授权记录。"
    );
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
    setNotice(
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
    setNotice(
      mode === "manual"
        ? `已应用手动代理：${proxyUrlDraft.trim() || "（未填写地址，将按系统代理回退）"}`
        : mode === "direct"
          ? "已切换为直连模式（忽略系统代理与环境变量代理）。"
          : "已切换为跟随系统网络代理。"
    );
  }

  return (
    <div className={inModal ? "vl-settings-page" : "ext-page"}>
      <div className={inModal ? "vl-settings-inner" : "ext-container"}>
        {notice && (
          <div className="draft-feedback" style={{ borderRadius: 12, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span>{notice}</span>
            <button type="button" className="icon-btn-sm" onClick={() => setNotice(null)}>
              <X size={12} />
            </button>
          </div>
        )}

        {section === "general" && (
          <div className="vl-settings-stack">
            <header className="vl-settings-page-head">
              <h2>通用与外观</h2>
            </header>

            <section className="vl-settings-section">
              <header>
                <h3>外观</h3>
              </header>
              <div className="vl-settings-list">
                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">外观主题</div>
                  </div>
                  <div className="vl-segmented" role="tablist" aria-label="界面外观">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={themePreference === "light"}
                      className="vl-segmented-tab"
                      onClick={() => onChangeThemePreference("light")}
                    >
                      <Sun size={13} />
                      <span>浅色</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={themePreference === "dark"}
                      className="vl-segmented-tab"
                      onClick={() => onChangeThemePreference("dark")}
                    >
                      <Moon size={13} />
                      <span>深色</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={themePreference === "system"}
                      className="vl-segmented-tab"
                      onClick={() => onChangeThemePreference("system")}
                    >
                      <Monitor size={13} />
                      <span>跟随系统</span>
                    </button>
                  </div>
                </div>

                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">正文字号</div>
                    <p>用于对话、输入框和 Markdown 正文。</p>
                  </div>
                  <div className="vl-segmented" role="tablist" aria-label="正文字号">
                    {[13, 14, 15, 16].map((sz) => (
                      <button
                        key={sz}
                        type="button"
                        role="tab"
                        aria-selected={preferences.contentFontSize === sz}
                        className="vl-segmented-tab"
                        onClick={() => void onUpdatePreferences({ contentFontSize: sz })}
                      >
                        <span>{sz}px</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">代码字号</div>
                    <p>用于代码块、日志和 Markdown 源码。</p>
                  </div>
                  <div className="vl-segmented" role="tablist" aria-label="代码字号">
                    {[11, 12, 13, 14].map((sz) => (
                      <button
                        key={sz}
                        type="button"
                        role="tab"
                        aria-selected={preferences.codeFontSize === sz}
                        className="vl-segmented-tab"
                        onClick={() => void onUpdatePreferences({ codeFontSize: sz })}
                      >
                        <span>{sz}px</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </section>

            <section className="vl-settings-section">
              <header>
                <h3>输入与快捷键</h3>
              </header>
              <div className="vl-settings-list">
                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">发送消息快捷键</div>
                    <p>
                      {preferences.enterKeyMode === "cmd_enter"
                        ? "按 Enter 换行。"
                        : "按 Shift+Enter 换行。"}
                    </p>
                  </div>
                  <div className="vl-segmented" role="tablist" aria-label="发送快捷键">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={preferences.enterKeyMode === "enter"}
                      className="vl-segmented-tab"
                      onClick={() => void onUpdatePreferences({ enterKeyMode: "enter" })}
                    >
                      <span>Enter 发送</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={preferences.enterKeyMode === "cmd_enter"}
                      className="vl-segmented-tab"
                      onClick={() => void onUpdatePreferences({ enterKeyMode: "cmd_enter" })}
                    >
                      <span>⌘+Enter 发送</span>
                    </button>
                  </div>
                </div>
              </div>
            </section>

            <section className="vl-settings-section">
              <header>
                <h3>本地项目与存储</h3>
              </header>
              <div className="vl-settings-list">
                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">当前本地项目</div>
                    <p>
                      {project ? (
                        <>
                          {project.name} · <span style={{ fontFamily: "var(--mono)" }}>{project.path}</span>
                        </>
                      ) : (
                        "尚未选择项目文件夹。"
                      )}
                    </p>
                  </div>
                  {onPickProject && (
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => void onPickProject()}
                    >
                      <FolderOpen size={12} />
                      <span>{project ? "切换项目" : "选择项目"}</span>
                    </button>
                  )}
                </div>
                <div className="vl-settings-row">
                  <div className="vl-setting-label">应用数据目录</div>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() => void window.veloom.settings.openDataDir()}
                  >
                    <ExternalLink size={12} />
                    <span>打开目录</span>
                  </button>
                </div>

                {onOpenUsage && (
                  <div className="vl-settings-row">
                    <div>
                      <div className="vl-setting-label">官方 CLI 状态与用量统计</div>
                    </div>
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={onOpenUsage}
                    >
                      <BarChart3 size={12} />
                      <span>查看用量</span>
                    </button>
                  </div>
                )}
              </div>
            </section>
          </div>
        )}

        {section === "engines" && (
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
                      <option value={preferences.defaultProviderId} disabled>{preferences.defaultProviderId} · 不可用</option>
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
                    <option value="">{defaultProviderCfg?.currentModelId ? `跟随引擎 · ${defaultProviderCfg.currentModelId}` : "使用引擎默认模型"}</option>
                    {preferences.defaultModelId && !defaultProviderCfg?.models.some((m) => m.value === preferences.defaultModelId) && (
                      <option value={preferences.defaultModelId} disabled>{preferences.defaultModelId} · {loadingDefaultCfg ? "读取中" : "未在列表中"}</option>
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
                        <span className="vl-engine-state">{p.ready ? "已就绪" : p.cliInstalled ? "适配器未就绪" : "未安装"}</span>
                        <ChevronRight size={14} />
                      </summary>
                      <div className="vl-engine-details">
                        <p>{p.protocol === "acp-native" ? "原生 ACP" : "官方 ACP 适配器"} · {p.vendor}</p>
                        <p className="vl-engine-path">{p.cliPath || "未找到可执行文件"}{p.cliVersion && ` · ${p.cliVersion}`}</p>
                        <label className="vl-field-label" htmlFor={`cli-path-${acpId}`}>可执行文件路径</label>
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
                      <span className="vl-engine-state">{!prof.enabled ? "已停用" : provider?.ready ? "已配置" : "待配置"}</span>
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
                      <p className="vl-engine-path">{prof.protocol} · {prof.baseUrl}</p>
                      <p>{prof.apiKey ? "已保存 API 密钥" : "未设置 API 密钥"} · {prof.models.length} 个模型</p>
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
                onClick={() => {
                  resetApiForm();
                  setApiFormOpen(true);
                }}
              >
                <Plus size={15} />
                <span>添加直连模型 API 提供方</span>
              </button>
            ) : (
              <form className="vl-settings-module" onSubmit={handleSaveApiProfile}>
                <div className="ext-card-top">
                  <div className="ext-card-title">
                    <KeyRound size={15} color="var(--icon-active)" />
                    <span>{editingApiId ? `编辑 API 配置：${apiName}` : "添加直连模型 API"}</span>
                    {keychainEncrypted && (
                      <span className="pill-tag" title="API Key 与自定义请求头已由系统安全存储（macOS 钥匙串）加密落盘">
                        <ShieldCheck size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
                        钥匙串加密
                      </span>
                    )}
                  </div>
                  <button type="button" className="icon-btn-sm" title="收起" onClick={resetApiForm}>
                    <X size={14} />
                  </button>
                </div>

                <div className="api-preset-row">
                  <span className="api-preset-label">快速填充：</span>
                  {API_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className="api-preset-chip"
                      onClick={() => applyApiPreset(preset)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <div className="form-grid">
                  <input
                    className="text-input"
                    autoFocus
                    aria-label="API 显示名称"
                    placeholder="显示名称（如 DeepSeek API / OpenAI）"
                    value={apiName}
                    onChange={(e) => setApiName(e.target.value)}
                  />
                  <select
                    className="text-input"
                    value={apiProtocol}
                    onChange={(e) => setApiProtocol(e.target.value as ApiProtocol)}
                  >
                    <option value="openai-compatible">OpenAI 兼容（OpenAI / DeepSeek / Qwen / Ollama）</option>
                    <option value="anthropic">Anthropic Messages API（Claude）</option>
                    <option value="gemini">Google Gemini API</option>
                  </select>
                  <input
                    className="text-input"
                    style={{ gridColumn: "1 / -1", fontFamily: "var(--mono)" }}
                    placeholder="API Base URL（如 https://api.deepseek.com/v1）"
                    value={apiBaseUrl}
                    onChange={(e) => setApiBaseUrl(e.target.value)}
                  />
                  <div className="api-key-field" style={{ gridColumn: "1 / -1" }}>
                    <input
                      className="text-input"
                      style={{ flex: 1, fontFamily: "var(--mono)" }}
                      type={showApiKey ? "text" : "password"}
                      placeholder="API Key（仅保存在本机钥匙串/0600 文件中；本地 Ollama 可留空）"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-ghost"
                      title={showApiKey ? "隐藏密钥" : "显示密钥"}
                      onClick={() => setShowApiKey((v) => !v)}
                    >
                      {showApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={fetchingApiModels || !apiBaseUrl.trim()}
                      onClick={() => void handleFetchDraftModels()}
                    >
                      {fetchingApiModels ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                      <span>拉取模型</span>
                    </button>
                  </div>
                  <input
                    className="text-input"
                    style={{ gridColumn: "1 / -1", fontFamily: "var(--mono)" }}
                    placeholder="模型 ID 列表（逗号分隔，第一个为默认模型，如 deepseek-chat, deepseek-reasoner）"
                    value={apiModelsText}
                    onChange={(e) => setApiModelsText(e.target.value)}
                  />
                  <input
                    className="text-input"
                    style={{ gridColumn: "1 / -1" }}
                    placeholder="可选思考强度预设（逗号分隔，如 low, medium, high；不支持可留空）"
                    value={apiThoughtText}
                    onChange={(e) => setApiThoughtText(e.target.value)}
                  />
                  <details className="vl-settings-disclosure vl-header-details">
                    <summary><span>自定义 HTTP 请求头</span>{apiHeadersText.trim() && <small>已配置</small>}<ChevronRight size={14} /></summary>
                    <textarea
                      className="sched-textarea"
                      rows={3}
                      aria-label="自定义 HTTP 请求头"
                      placeholder="每行一项，例如 HTTP-Referer: https://veloom.local"
                      value={apiHeadersText}
                      onChange={(e) => setApiHeadersText(e.target.value)}
                    />
                  </details>
                </div>

                {draftApiTestResult && (
                  <div className={`mcp-test-box ${draftApiTestResult.ok ? "ok" : "fail"}`}>
                    <div className="mcp-test-head">
                      {draftApiTestResult.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                      <span>
                        {draftApiTestResult.ok
                          ? `连通成功（${draftApiTestResult.latencyMs} ms）· 返回：「${draftApiTestResult.replyPreview}」`
                          : `连接失败（${draftApiTestResult.latencyMs} ms）：${draftApiTestResult.error}`}
                      </span>
                    </div>
                  </div>
                )}

                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                  <button type="button" className="btn-ghost" onClick={resetApiForm}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={testingApiId === "__draft__" || !apiBaseUrl.trim() || !apiModelsText.trim()}
                    onClick={() => void handleTestDraftApi()}
                  >
                    {testingApiId === "__draft__" ? <Loader2 size={14} className="spin" /> : <Activity size={14} />}
                    <span>测试连通性</span>
                  </button>
                  <button
                    className="btn-primary"
                    type="submit"
                    disabled={!apiBaseUrl.trim() || !apiModelsText.trim()}
                  >
                    {editingApiId ? "保存" : "保存并启用"}
                  </button>
                </div>
              </form>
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
        )}

        {section === "background" && (
          <div className="vl-settings-stack">
            <header className="vl-settings-page-head">
              <h2>后台与权限</h2>
              <p>管理窗口托盘驻留、系统桌面通知以及 AI 执行工具与 Shell 命令的细粒度授权边界。</p>
            </header>

            <section className="vl-settings-section">
              <header>
                <h3>应用生命周期与开机自启</h3>
              </header>
              <div className="vl-settings-list">
                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">关闭主窗口时</div>
                    <p>
                      {preferences.closeBehavior === "tray"
                        ? "当前：最小化到菜单栏托盘常驻，保持后台定时任务与脉络同步持续运行。"
                        : "当前：点击窗口关闭按钮时直接退出 Veloom（后台定时任务将随之停止）。"}
                    </p>
                  </div>
                  <div className="vl-segmented" role="tablist" aria-label="窗口关闭行为">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={preferences.closeBehavior === "tray"}
                      className="vl-segmented-tab"
                      onClick={() => void onUpdatePreferences({ closeBehavior: "tray" })}
                    >
                      <span>最小化到托盘</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={preferences.closeBehavior === "quit"}
                      className="vl-segmented-tab"
                      onClick={() => void onUpdatePreferences({ closeBehavior: "quit" })}
                    >
                      <span>直接退出</span>
                    </button>
                  </div>
                </div>

                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">登录系统时自动启动</div>
                    <p>开机登录后自动在后台启动 Veloom（打包安装版生效，方便定时任务按期触发）。</p>
                  </div>
                  <Switch.Root
                    className="switch-root"
                    checked={preferences.openAtLogin}
                    onCheckedChange={(checked) => void onUpdatePreferences({ openAtLogin: checked })}
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>
              </div>
            </section>

            <section className="vl-settings-section">
              <header>
                <h3>系统桌面通知</h3>
                <p>按事件类型细粒度控制 macOS / 系统级通知提醒。</p>
              </header>
              <div className="vl-settings-list">
                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">后台长对话完成时通知</div>
                    <p>当 Veloom 处于后台或未聚焦窗口时，AI 完成当前轮次回复后发送桌面提醒。</p>
                  </div>
                  <Switch.Root
                    className="switch-root"
                    checked={preferences.notifications.chatCompletedInBackground}
                    onCheckedChange={(checked) =>
                      void onUpdatePreferences({
                        notifications: { chatCompletedInBackground: checked },
                      })
                    }
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>

                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">定时任务完成或失败时通知</div>
                    <p>后台 Cron 定时任务执行成功或出错时立即推送结果摘要。</p>
                  </div>
                  <Switch.Root
                    className="switch-root"
                    checked={preferences.notifications.scheduleCompleted}
                    onCheckedChange={(checked) =>
                      void onUpdatePreferences({
                        notifications: { scheduleCompleted: checked },
                      })
                    }
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>

                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">AI 请求权限确认时通知（后台）</div>
                    <p>窗口未聚焦期间若 AI 触发文件修改或 Shell 命令确认卡片，第一时间提醒你审批。</p>
                  </div>
                  <Switch.Root
                    className="switch-root"
                    checked={preferences.notifications.permissionNeededInBackground}
                    onCheckedChange={(checked) =>
                      void onUpdatePreferences({
                        notifications: { permissionNeededInBackground: checked },
                      })
                    }
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>
              </div>
            </section>

            <section className="vl-settings-section">
              <header>
                <h3>细粒度工具权限与放行策略</h3>
                <p>清晰区分项目只读、项目内写入与本机 Shell 执行的安全边界。</p>
              </header>
              <div className="vl-settings-list">
                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">自动放行项目只读与检索</div>
                    <p>AI 读取当前项目内文件、搜索代码、读取画布选区或检索脉络摘要时自动放行。</p>
                  </div>
                  <Switch.Root
                    className="switch-root"
                    disabled={!permissionPolicy || savingPolicy}
                    checked={permissionPolicy?.autoApproveProjectReads ?? false}
                    onCheckedChange={(checked) =>
                      void handleUpdatePolicy({ autoApproveProjectReads: checked })
                    }
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>

                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">自动放行项目内文件写入</div>
                    <p>
                      允许 AI 直接写入或修改当前项目根目录内的文件（仍严格禁止越界访问外部路径与符号链接）。
                    </p>
                  </div>
                  <Switch.Root
                    className="switch-root"
                    disabled={!permissionPolicy || savingPolicy}
                    checked={permissionPolicy?.autoApproveProjectWrites ?? false}
                    onCheckedChange={(checked) =>
                      void handleUpdatePolicy({ autoApproveProjectWrites: checked })
                    }
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>

                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">执行本机 Shell 命令前必须确认</div>
                    <p>强烈建议开启；每次执行新的终端命令前均弹出审批卡片供你核对完整命令。</p>
                  </div>
                  <Switch.Root
                    className="switch-root"
                    disabled={!permissionPolicy || savingPolicy}
                    checked={permissionPolicy?.requireConfirmForShell ?? false}
                    onCheckedChange={(checked) =>
                      void handleUpdatePolicy({ requireConfirmForShell: checked })
                    }
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>

                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">当前会话记住已批准操作</div>
                    <p>你在某次对话中同意过某项操作后，本会话后续相同调用将直接放行。</p>
                  </div>
                  <Switch.Root
                    className="switch-root"
                    disabled={!permissionPolicy || savingPolicy}
                    checked={permissionPolicy?.rememberSessionApprovals ?? false}
                    onCheckedChange={(checked) =>
                      void handleUpdatePolicy({ rememberSessionApprovals: checked })
                    }
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>

                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">重置会话临时授权缓存</div>
                    <p>立即清空所有活跃会话中已记住的临时工具授权，下次敏感调用将重新确认。</p>
                  </div>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() => void handleClearSessionApprovals()}
                  >
                    <RotateCcw size={12} />
                    <span>清空已记住授权</span>
                  </button>
                </div>
              </div>
            </section>
          </div>
        )}

        {section === "usage" && <LightUsageSection project={project} providers={providers} />}
      </div>
    </div>
  );
}
