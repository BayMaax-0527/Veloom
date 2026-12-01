import React, { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import {
  Activity,
  Blocks,
  CalendarPlus,
  CheckCircle2,
  Cpu,
  Download,
  Eye,
  EyeOff,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  KeyRound,
  Layers,
  Loader2,
  Moon,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
  XCircle,
} from "lucide-react";
import type {
  ApiProtocol,
  ApiProviderProfile,
  ApiTestResult,
  DingTalkConnectorStatus,
  McpServerConfig,
  McpTestResult,
  PermissionPolicy,
  PluginManifest,
  ProjectRecord,
  ProviderInfo,
  SkillInfo,
} from "../../../shared/src/types.js";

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

export type SettingsSection = "general" | "engines" | "plugins" | "mcp" | "skills";

interface Props {
  section: SettingsSection;
  theme: "light" | "dark";
  onChangeTheme: (theme: "light" | "dark") => void;
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  onRefreshProviders: () => Promise<void>;
  onPluginsChanged?: (plugins: PluginManifest[]) => void;
  onOpenLoom?: () => void;
  onJumpToSchedules?: () => void;
}

export function SettingsView({
  section,
  theme,
  onChangeTheme,
  project,
  providers,
  onRefreshProviders,
  onPluginsChanged,
  onOpenLoom,
  onJumpToSchedules,
}: Props) {
  const [plugins, setPlugins] = useState<PluginManifest[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [dingtalkStatus, setDingtalkStatus] = useState<DingTalkConnectorStatus | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshingEngines, setRefreshingEngines] = useState(false);
  const [permissionPolicy, setPermissionPolicy] = useState<PermissionPolicy>({
    autoApproveProjectReads: true,
    rememberSessionApprovals: true,
  });
  const [testingMcpId, setTestingMcpId] = useState<string | null>(null);
  const [mcpTestResults, setMcpTestResults] = useState<Record<string, McpTestResult>>({});

  // Direct API Provider state
  const [apiProfiles, setApiProfiles] = useState<ApiProviderProfile[]>([]);
  const [editingApiId, setEditingApiId] = useState<string | null>(null);
  const [apiName, setApiName] = useState("");
  const [apiProtocol, setApiProtocol] = useState<ApiProtocol>("openai-compatible");
  const [apiBaseUrl, setApiBaseUrl] = useState("https://api.openai.com/v1");
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [apiModelsText, setApiModelsText] = useState("");
  const [apiThoughtText, setApiThoughtText] = useState("");
  const [fetchingApiModels, setFetchingApiModels] = useState(false);
  const [testingApiId, setTestingApiId] = useState<string | null>(null);
  const [apiTestResults, setApiTestResults] = useState<Record<string, ApiTestResult>>({});
  const [draftApiTestResult, setDraftApiTestResult] = useState<ApiTestResult | null>(null);
  const [keychainEncrypted, setKeychainEncrypted] = useState<boolean>(false);

  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [url, setUrl] = useState("");

  async function refreshExtensions() {
    const [p, m, s, dt, policy, apis, sec] = await Promise.all([
      window.veloom.extensions.listPlugins(),
      window.veloom.extensions.listMcpServers(),
      window.veloom.extensions.listSkills(project?.path),
      window.veloom.extensions.probeDingtalk(),
      window.veloom.settings.getPermissionPolicy(),
      window.veloom.providers.listApiProfiles(),
      window.veloom.providers.getSecurityStatus(),
    ]);
    setPlugins(p);
    setMcpServers(m);
    setSkills(s);
    setDingtalkStatus(dt);
    setPermissionPolicy(policy);
    setApiProfiles(apis);
    setKeychainEncrypted(Boolean(sec?.keychainEncrypted));
    onPluginsChanged?.(p);
  }

  function resetApiForm() {
    setEditingApiId(null);
    setApiName("");
    setApiProtocol("openai-compatible");
    setApiBaseUrl("https://api.openai.com/v1");
    setApiKey("");
    setShowApiKey(false);
    setApiModelsText("");
    setApiThoughtText("");
    setDraftApiTestResult(null);
  }

  function applyApiPreset(preset: (typeof API_PRESETS)[number]) {
    setEditingApiId(null);
    setApiName(preset.name);
    setApiProtocol(preset.protocol);
    setApiBaseUrl(preset.baseUrl);
    setApiModelsText(preset.models.join(", "));
    setApiThoughtText((preset.thoughtLevels ?? []).join(", "));
    setDraftApiTestResult(null);
  }

  function startEditApiProfile(p: ApiProviderProfile) {
    setEditingApiId(p.id);
    setApiName(p.name);
    setApiProtocol(p.protocol);
    setApiBaseUrl(p.baseUrl);
    setApiKey(p.apiKey);
    setShowApiKey(false);
    setApiModelsText(p.models.join(", "));
    setApiThoughtText((p.thoughtLevels ?? []).join(", "));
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
    setNotice(`已保存直连 API 配置「${draft.name}」，现在可在对话框右下角直接切换使用。`);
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
      });
      if (res.ok && res.models.length > 0) {
        setApiModelsText(res.models.slice(0, 30).join(", "));
        setNotice(`已自动拉取 ${res.models.length} 个模型（已填入前 ${Math.min(30, res.models.length)} 个，可按需删减）。`);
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
    const next = { ...permissionPolicy, ...patch };
    setPermissionPolicy(next);
    const saved = await window.veloom.settings.setPermissionPolicy(next);
    setPermissionPolicy(saved);
  }

  async function handleTestMcp(id: string) {
    setTestingMcpId(id);
    try {
      const result = await window.veloom.extensions.testMcpServer(id);
      setMcpTestResults((prev) => ({ ...prev, [id]: result }));
    } finally {
      setTestingMcpId(null);
    }
  }

  async function handleImportPlugin() {
    setNotice(null);
    const res = await window.veloom.extensions.importPluginFolder();
    if (res.ok && res.plugins) {
      setPlugins(res.plugins);
      onPluginsChanged?.(res.plugins);
      setSkills(await window.veloom.extensions.listSkills(project?.path));
      setNotice("已成功导入本地插件（plugin.json）。");
    } else if (res.error) {
      setNotice(`导入插件失败：${res.error}`);
    }
  }

  async function handleImportSkill() {
    setNotice(null);
    const res = await window.veloom.extensions.importSkillFolder();
    if (res.ok) {
      setSkills(await window.veloom.extensions.listSkills(project?.path));
      setNotice("已成功导入本地技能（SKILL.md）到全局目录。");
    } else if (res.error) {
      setNotice(`导入技能失败：${res.error}`);
    }
  }

  useEffect(() => {
    void refreshExtensions();
  }, [project?.path]);

  async function handleTogglePlugin(pluginId: string, checked: boolean) {
    const updated = await window.veloom.extensions.togglePlugin(pluginId, checked);
    setPlugins(updated);
    onPluginsChanged?.(updated);
    setSkills(await window.veloom.extensions.listSkills(project?.path));
  }

  async function handleCreateDingtalkDistillSchedule() {
    if (!project) {
      setNotice("请先打开一个本地项目文件夹，再创建定时整理任务。");
      return;
    }
    const readyProvider = providers.find((p) => p.ready)?.id ?? "antigravity";
    await window.veloom.schedules.upsert({
      projectId: project.id,
      name: "每日钉钉动态整理到脉络",
      cron: "30 18 * * 1-5",
      enabled: true,
      providerId: readyProvider,
      prompt:
        "使用本机 dws CLI（结合 dingtalk-* 技能）汇总我今天的重点待办、AI 听记摘要与关键群聊结论；忽略寒暄噪音，只保留重要决策、进展与承诺，并通过 veloom_loom_upsert_note 按主题归并更新到我的「脉络」记忆库中，最后输出一份简明中文整理报告。",
    });
    setNotice("已创建定时任务「每日钉钉动态整理到脉络」（工作日 18:30）。");
    onJumpToSchedules?.();
  }

  async function handleAddMcp(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    const updated = await window.veloom.extensions.upsertMcpServer({
      id: name.trim(),
      name: name.trim(),
      transport,
      command: transport === "stdio" ? command.trim() : undefined,
      args: transport === "stdio" ? argsText.split(/\s+/).filter(Boolean) : undefined,
      url: transport === "http" ? url.trim() : undefined,
      enabled: true,
    });
    setMcpServers(updated);
    setName("");
    setCommand("");
    setArgsText("");
    setUrl("");
  }

  return (
    <div className="ext-page">
      <div className="ext-container">
        {notice && (
          <div className="draft-feedback" style={{ borderRadius: 8 }}>
            {notice}
          </div>
        )}

        {section === "general" && (
          <div className="card-list">
            <div>
              <h2 className="sched-title">通用与外观</h2>
              <p className="sched-subtitle">纯本地运行，零账号绑定；保留克制清晰的极简黑白视觉风格。</p>
            </div>

            <div className="ext-card">
              <div className="ext-card-top">
                <div>
                  <div className="ext-card-title">界面外观</div>
                  <div style={{ fontSize: 12.5, color: "var(--vl-muted)", marginTop: 2 }}>
                    在浅色极简白与深色炭黑主题间切换。
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className={theme === "light" ? "btn-primary mm-tool-btn" : "btn-ghost mm-tool-btn"}
                    onClick={() => onChangeTheme("light")}
                  >
                    <Sun size={12} />
                    <span>浅色</span>
                  </button>
                  <button
                    type="button"
                    className={theme === "dark" ? "btn-primary mm-tool-btn" : "btn-ghost mm-tool-btn"}
                    onClick={() => onChangeTheme("dark")}
                  >
                    <Moon size={12} />
                    <span>深色</span>
                  </button>
                </div>
              </div>
            </div>

            <div className="ext-card">
              <div className="ext-card-title" style={{ marginBottom: 6 }}>
                <ShieldCheck size={15} color="var(--icon-active)" />
                <span>工具权限与放行策略</span>
              </div>
              <div className="policy-list">
                <div className="policy-row">
                  <div>
                    <div className="policy-row-title">自动放行只读工具与项目读取</div>
                    <div className="policy-row-desc">
                      AI 读取项目文件、搜索代码、读取画布选区或检索脉络摘要时自动放行，减少重复弹窗。
                    </div>
                  </div>
                  <Switch.Root
                    className="switch-root"
                    checked={permissionPolicy.autoApproveProjectReads}
                    onCheckedChange={(checked) => void handleUpdatePolicy({ autoApproveProjectReads: checked })}
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>

                <div className="policy-row">
                  <div>
                    <div className="policy-row-title">当前会话记住已批准操作</div>
                    <div className="policy-row-desc">
                      你在某次对话中同意过某类工具后，本会话后续同类调用将直接放行（重启或切引擎后自动重置）。
                    </div>
                  </div>
                  <Switch.Root
                    className="switch-root"
                    checked={permissionPolicy.rememberSessionApprovals}
                    onCheckedChange={(checked) => void handleUpdatePolicy({ rememberSessionApprovals: checked })}
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>
              </div>
            </div>

            <div className="ext-card">
              <div className="ext-card-title">当前本地项目</div>
              <div style={{ fontSize: 13, color: "var(--vl-ink-2)" }}>
                {project ? (
                  <>
                    <div>名称：{project.name}</div>
                    <div style={{ fontFamily: "var(--mono)", fontSize: 12, color: "var(--vl-muted)", marginTop: 3 }}>
                      路径：{project.path}
                    </div>
                  </>
                ) : (
                  "尚未选择项目文件夹。"
                )}
              </div>
            </div>

            <div className="ext-card">
              <div className="ext-card-title">技术栈与开放标准</div>
              <div style={{ fontSize: 12.5, color: "var(--vl-ink-2)", lineHeight: 1.65 }}>
                Veloom 采用纯 TypeScript（ESM）全栈与本地 SQLite 持久化，全面遵循开放协议：
                <strong> ACP</strong>（驱动官方 CLI 引擎）、<strong>MCP</strong>（工具与画布双向联动）、
                <strong>Agent Skills（SKILL.md）</strong> 与 <strong>plugin.json</strong>。
              </div>
            </div>
          </div>
        )}

        {section === "engines" && (
          <div className="card-list">
            <div className="sched-header">
              <div>
                <h2 className="sched-title">模型与引擎（ACP + 直连 API）</h2>
                <p className="sched-subtitle">
                  支持本机官方 CLI（标准 ACP 协议）与直连模型 API（OpenAI 兼容 / Anthropic / Gemini）双通道，均可在对话框右下角与定时任务中随时切换。
                </p>
              </div>
              <button
                type="button"
                className="btn-ghost"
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
                <RefreshCw size={13} className={refreshingEngines ? "spin" : ""} />
                <span>重新探测</span>
              </button>
            </div>

            {/* Direct LLM API Provider Config Form */}
            <form className="ext-card" onSubmit={handleSaveApiProfile}>
              <div className="ext-card-top">
                <div className="ext-card-title">
                  <KeyRound size={15} color="var(--icon-active)" />
                  <span>{editingApiId ? `编辑 API 配置：${apiName}` : "添加直连模型 API"}</span>
                  {keychainEncrypted && (
                    <span className="pill-tag" title="API Key 与自定义请求头已由系统安全存储（macOS 钥匙串）加密落盘">
                      <ShieldCheck size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
                      系统钥匙串加密
                    </span>
                  )}
                </div>
                {editingApiId && (
                  <button type="button" className="btn-ghost mm-tool-btn" onClick={resetApiForm}>
                    取消编辑
                  </button>
                )}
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
                    placeholder="API Key（仅保存在本机 0600 权限文件中；本地 Ollama 可留空）"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn-ghost"
                    title={showApiKey ? "隐藏密钥" : "显示密钥"}
                    onClick={() => setShowApiKey((v) => !v)}
                  >
                    {showApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={fetchingApiModels || !apiBaseUrl.trim()}
                    onClick={() => void handleFetchDraftModels()}
                  >
                    {fetchingApiModels ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
                    <span>拉取模型列表</span>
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
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={testingApiId === "__draft__" || !apiBaseUrl.trim() || !apiModelsText.trim()}
                  onClick={() => void handleTestDraftApi()}
                >
                  {testingApiId === "__draft__" ? <Loader2 size={13} className="spin" /> : <Activity size={13} />}
                  <span>测试连通性</span>
                </button>
                <button
                  className="btn-primary"
                  type="submit"
                  disabled={!apiBaseUrl.trim() || !apiModelsText.trim()}
                >
                  {editingApiId ? "保存修改" : "保存并启用"}
                </button>
              </div>
            </form>

            {/* Saved Direct API Profiles */}
            {apiProfiles.length > 0 && (
              <>
                <div className="settings-sub-heading">已配置的直连模型 API（{apiProfiles.length}）</div>
                {apiProfiles.map((prof) => {
                  const testRes = apiTestResults[prof.id];
                  const isTesting = testingApiId === prof.id;
                  return (
                    <div className="ext-card" key={prof.id}>
                      <div className="ext-card-top">
                        <div className="ext-card-title">
                          <KeyRound size={15} color="var(--icon-active)" />
                          <span>{prof.name}</span>
                          <span className="pill-tag">{prof.protocol}</span>
                          <span className="pill-tag">{prof.models.length} 个模型</span>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <button
                            type="button"
                            className="btn-ghost mm-tool-btn"
                            disabled={isTesting}
                            onClick={() => void handleTestSavedApi(prof)}
                          >
                            {isTesting ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                            <span>{isTesting ? "测试中…" : "测试"}</span>
                          </button>
                          <button
                            type="button"
                            className="icon-btn-sm"
                            title="编辑"
                            onClick={() => startEditApiProfile(prof)}
                          >
                            <Pencil size={13} />
                          </button>
                          <Switch.Root
                            className="switch-root"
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
                      </div>
                      <div style={{ fontSize: 12, fontFamily: "var(--mono)", color: "var(--vl-muted)" }}>
                        {prof.baseUrl} · Key: {prof.apiKey ? `${prof.apiKey.slice(0, 6)}••••` : "未填（免鉴权）"}
                      </div>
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
                  );
                })}
              </>
            )}

            <div className="settings-sub-heading">本机 ACP CLI 引擎</div>
            {providers
              .filter((p) => p.kind !== "api")
              .map((p) => (
                <div className="ext-card" key={p.id}>
                  <div className="ext-card-top">
                    <div className="ext-card-title">
                      <Cpu size={15} color="var(--icon-active)" />
                      <span>{p.label}</span>
                      <span className="pill-tag">{p.vendor}</span>
                      <span className="pill-tag">{p.protocol === "acp-native" ? "原生 ACP" : "官方 ACP 适配器"}</span>
                    </div>
                    <span className="sched-run-status" data-status={p.ready ? "succeeded" : "failed"}>
                      {p.ready ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                      <span>{p.ready ? "已就绪" : "未安装 CLI"}</span>
                    </span>
                  </div>
                  <div style={{ fontSize: 12, fontFamily: "var(--mono)", color: "var(--vl-muted)" }}>
                    {p.cliPath ? `${p.cliPath}${p.cliVersion ? ` · ${p.cliVersion}` : ""}` : "本机 PATH 中未检测到该 CLI"}
                  </div>
                </div>
              ))}
          </div>
        )}

        {section === "plugins" && (
          <div className="card-list">
            <div className="sched-header">
              <div>
                <h2 className="sched-title">内置与本地插件</h2>
                <p className="sched-subtitle">随包内置插件按需启停；也支持直接导入本地包含 plugin.json 的标准插件目录。</p>
              </div>
              <button type="button" className="btn-ghost" onClick={() => void handleImportPlugin()}>
                <FolderPlus size={13} />
                <span>导入本地插件</span>
              </button>
            </div>

            {plugins.map((plugin) => {
              const isLoom = plugin.id === "veloom.context-loom";
              const isDingtalk = plugin.id === "veloom.connector.dingtalk";

              return (
                <div className="ext-card" key={plugin.id}>
                  <div className="ext-card-top">
                    <div className="ext-card-title">
                      {isLoom ? (
                        <Layers size={16} color="var(--icon-active)" />
                      ) : (
                        <Blocks size={16} color="var(--icon-active)" />
                      )}
                      <span>{plugin.name}</span>
                      <span className="pill-tag">{plugin.bundled ? "随包内置" : "外部插件"}</span>
                      <span className="pill-tag">v{plugin.version}</span>
                      {isDingtalk && dingtalkStatus && (
                        <span className="pill-tag">
                          {dingtalkStatus.ready ? `已就绪 · ${dingtalkStatus.skillsCount} 项技能` : "未检测到 dws"}
                        </span>
                      )}
                    </div>
                    <Switch.Root
                      className="switch-root"
                      checked={plugin.enabled}
                      onCheckedChange={(checked) => void handleTogglePlugin(plugin.id, checked)}
                    >
                      <Switch.Thumb className="switch-thumb" />
                    </Switch.Root>
                  </div>

                  <div style={{ fontSize: 13, color: "var(--ink-2)" }}>{plugin.description}</div>

                  {isLoom && (
                    <div className="plugin-action-bar">
                      <span className="plugin-path-pill" title={plugin.settings?.loomDir ?? ""}>
                        目录：{plugin.settings?.loomDir ?? "~/Documents/VeloomLoom"}
                      </span>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          className="btn-ghost mm-tool-btn"
                          onClick={async () => {
                            const res = await window.veloom.loom.pickDir();
                            if (res.ok) await refreshExtensions();
                          }}
                        >
                          <FolderOpen size={12} />
                          <span>选择目录</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost mm-tool-btn"
                          onClick={() => void window.veloom.loom.openInFinder()}
                        >
                          <ExternalLink size={12} />
                          <span>访达打开</span>
                        </button>
                        {plugin.enabled && onOpenLoom && (
                          <button type="button" className="btn-primary mm-tool-btn" onClick={onOpenLoom}>
                            <Layers size={12} />
                            <span>进入脉络</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {isDingtalk && (
                    <div className="plugin-action-bar">
                      <span className="plugin-path-pill">
                        {dingtalkStatus?.installed
                          ? `${dingtalkStatus.cliPath}${dingtalkStatus.version ? ` (${dingtalkStatus.version})` : ""}`
                          : "本机未找到 dws 命令，请先安装并登录钉钉 CLI"}
                      </span>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          className="btn-ghost mm-tool-btn"
                          onClick={async () => {
                            setDingtalkStatus(await window.veloom.extensions.probeDingtalk());
                          }}
                        >
                          <RefreshCw size={12} />
                          <span>重新检测</span>
                        </button>
                        {plugin.enabled && dingtalkStatus?.ready && (
                          <button
                            type="button"
                            className="btn-primary mm-tool-btn"
                            onClick={() => void handleCreateDingtalkDistillSchedule()}
                          >
                            <CalendarPlus size={12} />
                            <span>一键建「每日钉钉→脉络」定时任务</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {section === "mcp" && (
          <div className="card-list">
            <div>
              <h2 className="sched-title">标准 MCP 服务</h2>
              <p className="sched-subtitle">配置自动写入标准 mcp.json，并在会话启动时挂载给当前所选的 ACP 引擎。</p>
            </div>

            <form className="ext-card" onSubmit={handleAddMcp}>
              <div className="ext-card-title" style={{ marginBottom: 4 }}>
                <Plus size={15} color="var(--icon-active)" />
                <span>添加标准 MCP Server</span>
              </div>
              <div className="form-grid">
                <input
                  className="text-input"
                  placeholder="服务名称（如 filesystem / notion）"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <select
                  className="text-input"
                  value={transport}
                  onChange={(e) => setTransport(e.target.value as "stdio" | "http")}
                >
                  <option value="stdio">stdio（本地命令）</option>
                  <option value="http">HTTP（远程 URL）</option>
                </select>
                {transport === "stdio" ? (
                  <>
                    <input
                      className="text-input"
                      placeholder="可执行命令（如 npx / node）"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                    />
                    <input
                      className="text-input"
                      placeholder="参数（空格分隔）"
                      value={argsText}
                      onChange={(e) => setArgsText(e.target.value)}
                    />
                  </>
                ) : (
                  <input
                    className="text-input"
                    style={{ gridColumn: "1 / -1" }}
                    placeholder="MCP HTTP Endpoint URL"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                  />
                )}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 4 }}>
                <button className="btn-primary" type="submit" disabled={!name.trim()}>
                  保存并启用
                </button>
              </div>
            </form>

            {mcpServers.length === 0 ? (
              <div className="ext-card" style={{ color: "var(--ink-3)", fontSize: 13 }}>
                暂无自定义外部 MCP Server。Veloom 内置画布与插件桥接 MCP（
                <code style={{ fontFamily: "var(--mono)" }}>veloom-workspace</code>
                ）已在后台自动挂载给 ACP 引擎与直连 API 模式。
                {keychainEncrypted ? " 外部 MCP 敏感环境变量同样受系统钥匙串加密保护。" : ""}
              </div>
            ) : (
              mcpServers.map((srv) => {
                const testRes = mcpTestResults[srv.id];
                const isTesting = testingMcpId === srv.id;
                return (
                  <div className="ext-card" key={srv.id}>
                    <div className="ext-card-top">
                      <div className="ext-card-title">
                        <Plug size={15} color="var(--icon-active)" />
                        <span>{srv.name}</span>
                        <span className="pill-tag">{srv.transport}</span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <button
                          type="button"
                          className="btn-ghost mm-tool-btn"
                          disabled={isTesting}
                          onClick={() => void handleTestMcp(srv.id)}
                        >
                          {isTesting ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                          <span>{isTesting ? "探测中…" : "测试连通性"}</span>
                        </button>
                        <Switch.Root
                          className="switch-root"
                          checked={srv.enabled}
                          onCheckedChange={async (checked) => {
                            setMcpServers(await window.veloom.extensions.toggleMcpServer(srv.id, checked));
                          }}
                        >
                          <Switch.Thumb className="switch-thumb" />
                        </Switch.Root>
                        <button
                          className="icon-btn-sm"
                          title="删除"
                          onClick={async () => {
                            setMcpServers(await window.veloom.extensions.deleteMcpServer(srv.id));
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                    <div style={{ fontSize: 12, fontFamily: "var(--mono)", color: "var(--ink-3)" }}>
                      {srv.transport === "stdio" ? `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}` : srv.url}
                    </div>
                    {testRes && (
                      <div className={`mcp-test-box ${testRes.ok ? "ok" : "fail"}`}>
                        <div className="mcp-test-head">
                          {testRes.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                          <span>
                            {testRes.ok
                              ? `已连通（${testRes.latencyMs} ms）· 发现 ${testRes.tools.length} 个标准工具`
                              : `连接失败（${testRes.latencyMs} ms）：${testRes.error || "未知错误"}`}
                          </span>
                        </div>
                        {testRes.ok && testRes.tools.length > 0 && (
                          <div className="mcp-test-tools">
                            {testRes.tools.slice(0, 12).map((t) => (
                              <span className="mcp-tool-pill" key={t.name} title={t.description}>
                                {t.name}
                              </span>
                            ))}
                            {testRes.tools.length > 12 && (
                              <span className="mcp-tool-pill">+{testRes.tools.length - 12}</span>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}

        {section === "skills" && (
          <div className="card-list">
            <div className="sched-header">
              <div>
                <h2 className="sched-title">Agent Skills ({skills.length})</h2>
                <p className="sched-subtitle">
                  自动扫描全局 <code>~/.agents/skills</code>、当前项目 <code>.agents/skills</code> 与已启用内置插件中的标准{" "}
                  <code>SKILL.md</code>。
                </p>
              </div>
              <button type="button" className="btn-ghost" onClick={() => void handleImportSkill()}>
                <FolderPlus size={13} />
                <span>导入本地技能</span>
              </button>
            </div>

            {skills.length === 0 ? (
              <div className="ext-card" style={{ color: "var(--ink-3)", fontSize: 13 }}>
                暂未发现标准 <code>SKILL.md</code> 技能。
              </div>
            ) : (
              skills.map((skill) => (
                <div className="ext-card" key={`${skill.scope}:${skill.name}`}>
                  <div className="ext-card-top">
                    <div className="ext-card-title">
                      <Sparkles size={15} color="var(--icon-active)" />
                      <span>{skill.name}</span>
                      <span className="pill-tag">{skill.scope}</span>
                    </div>
                  </div>
                  {skill.description && (
                    <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>{skill.description}</div>
                  )}
                  <div style={{ fontSize: 11, fontFamily: "var(--mono)", color: "var(--ink-3)" }}>{skill.path}</div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
