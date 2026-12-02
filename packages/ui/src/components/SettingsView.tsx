import React, { useEffect, useMemo, useRef, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import "./settings-panels.css";
import {
  Activity,
  BarChart3,
  Blocks,
  CalendarPlus,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  FolderPlus,
  Globe,
  KeyRound,
  Layers,
  Loader2,
  Monitor,
  Moon,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Sun,
  Terminal,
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
  CliProbeResult,
  CliTestResult,
  DingTalkConnectorStatus,
  LoomRegistryState,
  McpServerConfig,
  McpTestResult,
  PermissionPolicy,
  PluginCapability,
  PluginManifest,
  ProjectRecord,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ProxyMode,
  SkillInfo,
  ThemePreference,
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

export type SettingsSection = "general" | "engines" | "plugins" | "background";
type PluginFilter = "all" | "enabled" | "skill" | "mcp" | "cli" | "bundled";
type CreatePluginMode = "mcp" | "cli";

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
  onPluginsChanged?: (plugins: PluginManifest[]) => void;
  onOpenLoom?: () => void;
  onJumpToSchedules?: () => void;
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

function capabilityLabel(plugin: PluginManifest, cap: PluginCapability): string {
  if (cap === "skill") return plugin.skillsCount ? `${plugin.skillsCount} 项技能` : "Skill";
  if (cap === "mcp") return plugin.mcpServersCount ? `${plugin.mcpServersCount} 个 MCP 服务` : "MCP";
  return plugin.cli?.command || "本机 CLI";
}

interface SkillPackCardData {
  id: string;
  name: string;
  description: string;
  scopeLabel: string;
  skills: SkillInfo[];
}

function buildDiscoveredSkillPacks(skills: SkillInfo[]): SkillPackCardData[] {
  const external = skills.filter((s) => s.scope !== "plugin");
  if (external.length === 0) return [];

  const projectSkills = external.filter((s) => s.scope === "project");
  const globalSkills = external.filter((s) => s.scope === "global");
  const packs: SkillPackCardData[] = [];

  if (projectSkills.length > 0) {
    packs.push({
      id: "discovered:project-skills",
      name: "项目级技能集群",
      description: "自动发现于当前项目 .agents/skills/ 目录，仅在当前项目会话生效。",
      scopeLabel: "项目发现",
      skills: projectSkills,
    });
  }

  // Group global skills that share a common prefix (>=3 items, e.g. dingtalk-*) cleanly
  const prefixCounts = new Map<string, SkillInfo[]>();
  for (const s of globalSkills) {
    const dash = s.name.indexOf("-");
    const prefix = dash > 1 ? s.name.slice(0, dash) : "__misc__";
    const list = prefixCounts.get(prefix) ?? [];
    list.push(s);
    prefixCounts.set(prefix, list);
  }

  const remainingGlobal: SkillInfo[] = [];
  for (const [prefix, list] of prefixCounts.entries()) {
    if (prefix !== "__misc__" && list.length >= 3) {
      const label = prefix === "dingtalk" ? "钉钉技能集群（全局）" : `${prefix} 技能集群（全局）`;
      packs.push({
        id: `discovered:global:${prefix}`,
        name: label,
        description: `自动发现于本机 ~/.agents/skills/，共包含 ${list.length} 项 ${prefix}-* 标准 Skill。`,
        scopeLabel: "本机发现",
        skills: list,
      });
    } else {
      remainingGlobal.push(...list);
    }
  }

  if (remainingGlobal.length > 0) {
    packs.push({
      id: "discovered:global-misc",
      name: "本机通用技能集群",
      description: "自动发现于本机 ~/.agents/skills/ 与 Veloom 全局技能目录的标准 SKILL.md。",
      scopeLabel: "本机发现",
      skills: remainingGlobal.sort((a, b) => a.name.localeCompare(b.name)),
    });
  }

  return packs;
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
  onPluginsChanged,
  onOpenLoom,
  onJumpToSchedules,
  onOpenUsage,
}: Props) {
  const [plugins, setPlugins] = useState<PluginManifest[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [dingtalkRegistry, setDingtalkRegistry] = useState<LoomRegistryState | null>(null);
  const [dingtalkLoomId, setDingtalkLoomId] = useState("");
  const [dingtalkGroupId, setDingtalkGroupId] = useState("");
  const [dingtalkProvider, setDingtalkProvider] = useState<ProviderId | "">("");
  const [checkingDingtalk, setCheckingDingtalk] = useState(false);
  const [savingDingtalk, setSavingDingtalk] = useState(false);
  const [dingtalkStatus, setDingtalkStatus] = useState<DingTalkConnectorStatus | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshingEngines, setRefreshingEngines] = useState(false);
  const [permissionPolicy, setPermissionPolicy] = useState<PermissionPolicy>({
    autoApproveProjectReads: true,
    autoApproveProjectWrites: false,
    requireConfirmForShell: true,
    rememberSessionApprovals: true,
  });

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

  // Unified Plugin UI state
  const [pluginFilter, setPluginFilter] = useState<PluginFilter>("all");
  const [pluginSearch, setPluginSearch] = useState("");
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [createPanelOpen, setCreatePanelOpen] = useState(false);
  const [createMode, setCreateMode] = useState<CreatePluginMode>("mcp");
  const [cliProbes, setCliProbes] = useState<Record<string, CliProbeResult>>({});
  const [probingCliId, setProbingCliId] = useState<string | null>(null);

  // MCP Plugin create/edit state
  const [editingMcpId, setEditingMcpId] = useState<string | null>(null);
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http">("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgsText, setMcpArgsText] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpEnvText, setMcpEnvText] = useState("");
  const [testingMcpId, setTestingMcpId] = useState<string | null>(null);
  const [mcpTestResults, setMcpTestResults] = useState<Record<string, McpTestResult>>({});

  // Local CLI Plugin create state
  const [cliName, setCliName] = useState("");
  const [cliCommand, setCliCommand] = useState("");
  const [cliVersionArgs, setCliVersionArgs] = useState("--version");
  const [cliDesc, setCliDesc] = useState("");
  const [cliInstructions, setCliInstructions] = useState("");
  const [draftCliProbe, setDraftCliProbe] = useState<CliProbeResult | null>(null);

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

  const pluginListVersion = useRef(0);
  const probeConfigurations = useRef(new Map<string, string>());
  const probeRequests = useRef(new Map<string, symbol>());

  function publishPlugins(next: PluginManifest[]) {
    pluginListVersion.current += 1;
    setPlugins(next);
    onPluginsChanged?.(next);
  }

  async function refreshExtensions() {
    const version = ++pluginListVersion.current;
    const [p, m, s, policy, apis, sec, registry] = await Promise.all([
      window.veloom.extensions.listPlugins(),
      window.veloom.extensions.listMcpServers(),
      window.veloom.extensions.listSkills(project?.path),
      window.veloom.settings.getPermissionPolicy(),
      window.veloom.providers.listApiProfiles(),
      window.veloom.providers.getSecurityStatus(),
      window.veloom.loom.listProfiles(),
    ]);
    if (version === pluginListVersion.current) publishPlugins(p);
    setMcpServers(m);
    setSkills(s);
    setDingtalkRegistry(registry);
    setDingtalkLoomId((current) => current || registry.activeLoomId || "");
    setPermissionPolicy(policy);
    setApiProfiles(apis);
    setKeychainEncrypted(Boolean(sec?.keychainEncrypted));
  }

  useEffect(() => {
    void refreshExtensions().catch((error) =>
      setNotice(error instanceof Error ? error.message : String(error))
    );
  }, [project?.path]);

  useEffect(() => {
    const next = new Map<string, string>();
    const changed = new Set(probeConfigurations.current.keys());
    for (const plugin of plugins) {
      if (!plugin.cli?.command && plugin.id !== "veloom.connector.dingtalk") continue;
      const signature = JSON.stringify([plugin.enabled, plugin.cli, plugin.settings?.cliCommand]);
      next.set(plugin.id, signature);
      if (signature === probeConfigurations.current.get(plugin.id)) changed.delete(plugin.id);
      else changed.add(plugin.id);
    }
    probeConfigurations.current = next;
    if (!changed.size) return;
    for (const id of changed) probeRequests.current.delete(id);
    setCliProbes((prior) => Object.fromEntries(Object.entries(prior).filter(([id]) => !changed.has(id))));
    setProbingCliId((id) => id && changed.has(id) ? null : id);
    if (changed.has("veloom.connector.dingtalk")) {
      setDingtalkStatus(null);
      setCheckingDingtalk(false);
    }
    for (const plugin of plugins) {
      if (!plugin.enabled || !changed.has(plugin.id)) continue;
      if (plugin.id === "veloom.connector.dingtalk") void checkDingtalk(undefined, true);
      else if (plugin.cli?.command) void handleProbeCliPlugin(plugin, true);
    }
  }, [plugins]);

  useEffect(() => () => {
    probeRequests.current.clear();
    probeConfigurations.current.clear();
    pluginListVersion.current += 1;
  }, []);

  function toggleCardExpanded(id: string) {
    setExpandedCards((prev) => ({ ...prev, [id]: !prev[id] }));
  }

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
    const next = { ...permissionPolicy, ...patch };
    setPermissionPolicy(next);
    const saved = await window.veloom.settings.setPermissionPolicy(next);
    setPermissionPolicy(saved);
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

  function resetMcpForm() {
    setEditingMcpId(null);
    setMcpName("");
    setMcpTransport("stdio");
    setMcpCommand("");
    setMcpArgsText("");
    setMcpUrl("");
    setMcpEnvText("");
  }

  function startEditMcpPlugin(srv: McpServerConfig) {
    setCreateMode("mcp");
    setCreatePanelOpen(true);
    setEditingMcpId(srv.id);
    setMcpName(srv.name);
    setMcpTransport(srv.transport);
    setMcpCommand(srv.command ?? "");
    setMcpArgsText((srv.args ?? []).join(" "));
    setMcpUrl(srv.url ?? "");
    setMcpEnvText(formatKeyValueLines(srv.env, "="));
  }

  async function handleSaveMcpPlugin(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = mcpName.trim();
    if (!trimmedName) {
      setNotice("请填写 MCP 插件名称。");
      return;
    }
    if (mcpTransport === "stdio" && !mcpCommand.trim()) {
      setNotice("stdio 模式必须填写可执行命令（如 npx / node / uvx）。");
      return;
    }
    if (mcpTransport === "http" && !/^https?:\/\//i.test(mcpUrl.trim())) {
      setNotice("HTTP 模式必须填写以 http:// 或 https:// 开头的完整地址。");
      return;
    }
    const updated = await window.veloom.extensions.upsertMcpServer({
      id: editingMcpId ?? trimmedName,
      name: trimmedName,
      transport: mcpTransport,
      command: mcpTransport === "stdio" ? mcpCommand.trim() : undefined,
      args: mcpTransport === "stdio" ? mcpArgsText.split(/\s+/).filter(Boolean) : undefined,
      url: mcpTransport === "http" ? mcpUrl.trim() : undefined,
      env: parseKeyValueLines(mcpEnvText, "="),
      enabled: true,
    });
    setMcpServers(updated);
    setNotice(editingMcpId ? `已更新 MCP 插件「${trimmedName}」。` : `已添加并启用 MCP 插件「${trimmedName}」。`);
    resetMcpForm();
    setCreatePanelOpen(false);
  }

  async function handleCreateCliPlugin(e: React.FormEvent) {
    e.preventDefault();
    if (!cliName.trim() || !cliCommand.trim()) {
      setNotice("请填写 CLI 插件名称与本机命令名。");
      return;
    }
    const res = await window.veloom.extensions.createCliPlugin({
      name: cliName.trim(),
      description: cliDesc.trim(),
      command: cliCommand.trim(),
      versionArgs: cliVersionArgs.split(/\s+/).filter(Boolean),
      instructions: cliInstructions.trim(),
    });
    if (res.ok && res.plugins) {
      publishPlugins(res.plugins);
      setSkills(await window.veloom.extensions.listSkills(project?.path));
      setNotice(`已创建本机 CLI 插件「${cliName.trim()}」。`);
      setCliName("");
      setCliCommand("");
      setCliVersionArgs("--version");
      setCliDesc("");
      setCliInstructions("");
      setDraftCliProbe(null);
      setCreatePanelOpen(false);
      await refreshExtensions();
    } else if (res.error) {
      setNotice(`创建 CLI 插件失败：${res.error}`);
    }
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

  async function handleProbeCliPlugin(plugin: PluginManifest, automatic = false) {
    if (!plugin.cli?.command) return;
    const request = Symbol();
    probeRequests.current.set(plugin.id, request);
    if (!automatic) setProbingCliId(plugin.id);
    try {
      const result = await window.veloom.extensions.probeCli(
        plugin.cli.command, plugin.cli.versionArgs, automatic ? plugin.id : undefined
      );
      if (result && probeRequests.current.get(plugin.id) === request) {
        setCliProbes((prev) => ({ ...prev, [plugin.id]: result }));
      }
    } catch (error) {
      if (!automatic && probeRequests.current.get(plugin.id) === request) {
        setNotice(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (!automatic && probeRequests.current.get(plugin.id) === request) {
        setProbingCliId((id) => id === plugin.id ? null : id);
      }
    }
  }

  async function handleImportSmartPlugin() {
    setNotice(null);
    const res = await window.veloom.extensions.importSmartPluginFolder();
    if (res.ok && res.plugins) {
      publishPlugins(res.plugins);
      setSkills(await window.veloom.extensions.listSkills(project?.path));
      setMcpServers(await window.veloom.extensions.listMcpServers());
      setNotice(
        res.kind === "skill-pack"
          ? "已自动封装并导入为本地 Skill 集群插件。"
          : "已成功导入标准插件目录（plugin.json）。"
      );
    } else if (res.error) {
      setNotice(`导入失败：${res.error}`);
    }
  }

  async function handleTogglePlugin(pluginId: string, checked: boolean) {
    const updated = await window.veloom.extensions.togglePlugin(pluginId, checked);
    publishPlugins(updated);
    const [nextSkills, nextServers] = await Promise.all([
      window.veloom.extensions.listSkills(project?.path),
      window.veloom.extensions.listMcpServers(),
    ]);
    setSkills(nextSkills);
    setMcpServers(nextServers);
  }

  async function handleDeleteUserPlugin(plugin: PluginManifest) {
    if (!window.confirm(`确定卸载本地插件「${plugin.name}」吗？这将移除其已导入的配置副本。`)) {
      return;
    }
    const res = await window.veloom.extensions.deletePlugin(plugin.id);
    if (res.ok && res.plugins) {
      publishPlugins(res.plugins);
      const [nextSkills, nextServers] = await Promise.all([
        window.veloom.extensions.listSkills(project?.path),
        window.veloom.extensions.listMcpServers(),
      ]);
      setSkills(nextSkills);
      setMcpServers(nextServers);
      setNotice(`已卸载插件「${plugin.name}」。`);
    } else if (res.error) {
      setNotice(`卸载失败：${res.error}`);
    }
  }

  const dingtalkModels = providers.filter((provider) => provider.kind === "api" && provider.ready);
  const dingtalkModelId = dingtalkModels.some((provider) => provider.id === dingtalkProvider)
    ? dingtalkProvider
    : dingtalkModels[0]?.id;
  const loomEnabled = plugins.some((plugin) => plugin.id === "veloom.context-loom" && plugin.enabled);

  async function checkDingtalk(profile?: string, automatic = false) {
    const id = "veloom.connector.dingtalk";
    const request = Symbol();
    probeRequests.current.set(id, request);
    setCheckingDingtalk(true);
    try {
      const result = await window.veloom.extensions.probeDingtalk(profile, automatic);
      if (probeRequests.current.get(id) === request) setDingtalkStatus(result);
    } catch (error) {
      if (!automatic && probeRequests.current.get(id) === request) {
        setNotice(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (probeRequests.current.get(id) === request) setCheckingDingtalk(false);
    }
  }

  async function handleCreateDingtalkDistillSchedule() {
    if (!project || !dingtalkStatus?.profile || !dingtalkLoomId || !dingtalkModelId || savingDingtalk) return;
    setSavingDingtalk(true);
    try {
      const schedules = await window.veloom.schedules.list(project.id);
      const legacy = schedules.find(
        (task) =>
          !task.dingtalk &&
          task.prompt.startsWith("使用本机 dws CLI（结合 dingtalk-* 技能）汇总我今天的重点待办")
      );
      await window.veloom.schedules.upsert({
        id: legacy?.id,
        projectId: project.id,
        name: legacy?.name ?? "每日钉钉动态整理到脉络",
        cron: legacy?.cron ?? "30 18 * * 1-5",
        enabled: true,
        providerId: dingtalkModelId,
        loomId: dingtalkLoomId,
        dingtalk: { profile: dingtalkStatus.profile, groupId: dingtalkGroupId.trim() || null },
        prompt: "汇总待办、AI 听记摘要和所选群聊中的重要决策、进展与承诺。保留来源与需要跟进的事项。",
      });
      setNotice("已授权并启用钉钉定时整理任务。");
      onJumpToSchedules?.();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingDingtalk(false);
    }
  }

  // Standalone user MCP servers (from mcp.json) surfaced as unified MCP plugins
  const userMcpPlugins = useMemo(
    () => mcpServers.filter((srv) => srv.source === "user"),
    [mcpServers]
  );

  // External discovered skills (~/.agents/skills & <project>/.agents/skills) grouped into skill-pack plugins
  const discoveredSkillPacks = useMemo(() => buildDiscoveredSkillPacks(skills), [skills]);

  const lowerPluginQuery = pluginSearch.trim().toLowerCase();

  const visibleManifestPlugins = useMemo(() => {
    return plugins.filter((plugin) => {
      const caps = plugin.capabilities ?? [];
      if (pluginFilter === "enabled" && !plugin.enabled) return false;
      if (pluginFilter === "bundled" && !plugin.bundled) return false;
      if (pluginFilter === "skill" && !caps.includes("skill")) return false;
      if (pluginFilter === "mcp" && !caps.includes("mcp")) return false;
      if (pluginFilter === "cli" && !caps.includes("cli")) return false;
      if (!lowerPluginQuery) return true;
      return (
        plugin.name.toLowerCase().includes(lowerPluginQuery) ||
        plugin.description.toLowerCase().includes(lowerPluginQuery) ||
        (plugin.cli?.command.toLowerCase().includes(lowerPluginQuery) ?? false) ||
        (plugin.skills?.some((s) => s.name.toLowerCase().includes(lowerPluginQuery)) ?? false)
      );
    });
  }, [plugins, pluginFilter, lowerPluginQuery]);

  const visibleUserMcpPlugins = useMemo(() => {
    if (pluginFilter === "bundled" || pluginFilter === "skill" || pluginFilter === "cli") return [];
    return userMcpPlugins.filter((srv) => {
      if (pluginFilter === "enabled" && !srv.enabled) return false;
      if (!lowerPluginQuery) return true;
      return (
        srv.name.toLowerCase().includes(lowerPluginQuery) ||
        (srv.command?.toLowerCase().includes(lowerPluginQuery) ?? false) ||
        (srv.url?.toLowerCase().includes(lowerPluginQuery) ?? false)
      );
    });
  }, [userMcpPlugins, pluginFilter, lowerPluginQuery]);

  const visibleSkillPacks = useMemo(() => {
    if (pluginFilter === "bundled" || pluginFilter === "mcp" || pluginFilter === "cli") return [];
    return discoveredSkillPacks.filter((pack) => {
      if (!lowerPluginQuery) return true;
      return (
        pack.name.toLowerCase().includes(lowerPluginQuery) ||
        pack.description.toLowerCase().includes(lowerPluginQuery) ||
        pack.skills.some(
          (s) =>
            s.name.toLowerCase().includes(lowerPluginQuery) ||
            s.description.toLowerCase().includes(lowerPluginQuery)
        )
      );
    });
  }, [discoveredSkillPacks, pluginFilter, lowerPluginQuery]);

  const totalPluginCount = plugins.length + userMcpPlugins.length + discoveredSkillPacks.length;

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
                      <span>打开统计页</span>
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

        {section === "plugins" && (
          <div className="vl-settings-stack">
            <header className="vl-settings-page-head vl-settings-head-row">
              <div>
                <h2>插件（{totalPluginCount}）</h2>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => void handleImportSmartPlugin()}
                >
                  <FolderPlus size={13} />
                  <span>导入目录</span>
                </button>
                <button
                  type="button"
                  className="btn-primary btn-sm"
                  onClick={() => {
                    if (createPanelOpen) {
                      setCreatePanelOpen(false);
                      resetMcpForm();
                    } else {
                      resetMcpForm();
                      setCreatePanelOpen(true);
                    }
                  }}
                >
                  <Plus size={13} />
                  <span>新建插件</span>
                </button>
              </div>
            </header>

            {/* Unified Create / Edit Plugin Drawer */}
            {createPanelOpen && (
              <div className="vl-settings-module plugin-builder-card">
                <div className="ext-card-top">
                  <div className="ext-card-title">
                    <Blocks size={15} color="var(--icon-active)" />
                    <span>{editingMcpId ? `编辑 MCP 插件：${mcpName}` : "新建本地插件"}</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {!editingMcpId && (
                      <div className="vl-media-presets" role="group" aria-label="插件形态">
                        <button
                          type="button"
                          className="vl-media-preset-btn"
                          aria-pressed={createMode === "mcp"}
                          onClick={() => setCreateMode("mcp")}
                        >
                          MCP 服务插件
                        </button>
                        <button
                          type="button"
                          className="vl-media-preset-btn"
                          aria-pressed={createMode === "cli"}
                          onClick={() => setCreateMode("cli")}
                        >
                          本机 CLI 插件
                        </button>
                      </div>
                    )}
                    <button
                      type="button"
                      className="icon-btn-sm"
                      onClick={() => {
                        setCreatePanelOpen(false);
                        resetMcpForm();
                      }}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>

                {createMode === "mcp" ? (
                  <form onSubmit={handleSaveMcpPlugin} className="plugin-builder-form">
                    <div className="form-grid">
                      <input
                        className="text-input"
                        placeholder="插件名称（如 filesystem / notion / github）"
                        value={mcpName}
                        disabled={Boolean(editingMcpId)}
                        onChange={(e) => setMcpName(e.target.value)}
                      />
                      <select
                        className="text-input"
                        value={mcpTransport}
                        onChange={(e) => setMcpTransport(e.target.value as "stdio" | "http")}
                      >
                        <option value="stdio">stdio（本地命令）</option>
                        <option value="http">HTTP（远程 URL）</option>
                      </select>
                      {mcpTransport === "stdio" ? (
                        <>
                          <input
                            className="text-input"
                            style={{ fontFamily: "var(--mono)" }}
                            placeholder="可执行命令（如 npx / uvx / node）"
                            value={mcpCommand}
                            onChange={(e) => setMcpCommand(e.target.value)}
                          />
                          <input
                            className="text-input"
                            style={{ fontFamily: "var(--mono)" }}
                            placeholder="命令参数（空格分隔，如 -y @modelcontextprotocol/server-github）"
                            value={mcpArgsText}
                            onChange={(e) => setMcpArgsText(e.target.value)}
                          />
                        </>
                      ) : (
                        <input
                          className="text-input"
                          style={{ gridColumn: "1 / -1", fontFamily: "var(--mono)" }}
                          placeholder="MCP HTTP Endpoint URL（https://...）"
                          value={mcpUrl}
                          onChange={(e) => setMcpUrl(e.target.value)}
                        />
                      )}
                      <textarea
                        className="sched-textarea"
                        style={{ gridColumn: "1 / -1", fontFamily: "var(--mono)", fontSize: 12 }}
                        rows={3}
                        placeholder="可选环境变量（每行一项 KEY=VALUE，如 GITHUB_TOKEN=ghp_xxx；保存时自动钥匙串加密）"
                        value={mcpEnvText}
                        onChange={(e) => setMcpEnvText(e.target.value)}
                      />
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => {
                          setCreatePanelOpen(false);
                          resetMcpForm();
                        }}
                      >
                        取消
                      </button>
                      <button className="btn-primary" type="submit" disabled={!mcpName.trim()}>
                        {editingMcpId ? "保存修改" : "创建并启用"}
                      </button>
                    </div>
                  </form>
                ) : (
                  <form onSubmit={handleCreateCliPlugin} className="plugin-builder-form">
                    <div className="form-grid">
                      <input
                        className="text-input"
                        placeholder="插件名称（如 GitHub CLI / Pandoc / FFmpeg）"
                        value={cliName}
                        onChange={(e) => setCliName(e.target.value)}
                      />
                      <div className="api-key-field">
                        <input
                          className="text-input"
                          style={{ flex: 1, fontFamily: "var(--mono)" }}
                          placeholder="本机命令名或绝对路径（如 gh / pandoc）"
                          value={cliCommand}
                          onChange={(e) => setCliCommand(e.target.value)}
                        />
                        <button
                          type="button"
                          className="btn-ghost"
                          disabled={!cliCommand.trim()}
                          onClick={async () => {
                            setDraftCliProbe(
                              await window.veloom.extensions.probeCli(
                                cliCommand.trim(),
                                cliVersionArgs.split(/\s+/).filter(Boolean)
                              )
                            );
                          }}
                        >
                          <Activity size={13} />
                          <span>探测</span>
                        </button>
                      </div>
                      <input
                        className="text-input"
                        placeholder="简要说明（该 CLI 用来做什么）"
                        value={cliDesc}
                        onChange={(e) => setCliDesc(e.target.value)}
                      />
                      <input
                        className="text-input"
                        style={{ fontFamily: "var(--mono)" }}
                        placeholder="版本检测参数（默认 --version）"
                        value={cliVersionArgs}
                        onChange={(e) => setCliVersionArgs(e.target.value)}
                      />
                      <textarea
                        className="sched-textarea"
                        style={{ gridColumn: "1 / -1" }}
                        rows={3}
                        placeholder="可选：写几条给 AI 的调用规范或常用命令示例（自动封装为标准 SKILL.md，启用后自动注入）"
                        value={cliInstructions}
                        onChange={(e) => setCliInstructions(e.target.value)}
                      />
                    </div>
                    {draftCliProbe && (
                      <div className={`mcp-test-box ${draftCliProbe.installed ? "ok" : "fail"}`}>
                        <div className="mcp-test-head">
                          {draftCliProbe.installed ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                          <span>
                            {draftCliProbe.installed
                              ? `已就绪：${draftCliProbe.cliPath}${draftCliProbe.version ? ` · ${draftCliProbe.version}` : ""}`
                              : draftCliProbe.error || "本机未找到该命令"}
                          </span>
                        </div>
                      </div>
                    )}
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => setCreatePanelOpen(false)}
                      >
                        取消
                      </button>
                      <button
                        className="btn-primary"
                        type="submit"
                        disabled={!cliName.trim() || !cliCommand.trim()}
                      >
                        创建并启用
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}

            {/* Unified Filter + Search Bar */}
            <div className="plugin-filter-bar">
              <div className="plugin-filter-pills">
                {(
                  [
                    ["all", "全部"],
                    ["enabled", "已启用"],
                    ["skill", "Skill 集群"],
                    ["mcp", "MCP 服务"],
                    ["cli", "本机 CLI"],
                    ["bundled", "随包内置"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`sched-preset-btn ${pluginFilter === key ? "active" : ""}`}
                    aria-pressed={pluginFilter === key}
                    onClick={() => setPluginFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="space-search-box">
                <Search size={13} className="vl-search-icon" />
                <input
                  className="vl-search-input"
                  style={{ height: 28, width: 190, fontSize: 12 }}
                  aria-label="搜索插件、技能或命令"
                  placeholder="搜索插件、技能或命令…"
                  value={pluginSearch}
                  onChange={(e) => setPluginSearch(e.target.value)}
                />
              </div>
            </div>

            {/* 1. Manifest Plugins (Bundled + Imported + Local CLI + Skill-Pack Bundles) */}
            {visibleManifestPlugins.map((plugin) => {
              const isLoom = plugin.id === "veloom.context-loom";
              const isDingtalk = plugin.id === "veloom.connector.dingtalk";
              const caps = plugin.capabilities ?? [];
              const expanded = Boolean(expandedCards[plugin.id]);
              const cliProbe = cliProbes[plugin.id];
              const pluginMcpList = plugin.mcpServers ?? [];
              const pluginSkills = plugin.skills ?? [];

              return (
                <div className="ext-card" key={plugin.id}>
                  <div className="ext-card-top">
                    <div className="ext-card-title">
                      {isLoom ? (
                        <Layers size={16} color="var(--icon-active)" />
                      ) : caps.includes("cli") ? (
                        <Terminal size={15} color="var(--icon-active)" />
                      ) : (
                        <Blocks size={16} color="var(--icon-active)" />
                      )}
                      <span>{plugin.name}</span>
                      <span className="vl-plugin-state">{plugin.enabled ? "已启用" : "已停用"}</span>
                      {isDingtalk && (
                        <small>
                          {checkingDingtalk ? "检测中…" : !dingtalkStatus ? "尚未检测" : dingtalkStatus.ready
                            ? dingtalkStatus.profiles.find((account) => account.id === dingtalkStatus.profile)?.label || "已就绪"
                            : dingtalkStatus.installed ? "待连接" : "未安装"}
                        </small>
                      )}
                      {!isDingtalk && plugin.cli && (
                        <small>{probingCliId === plugin.id ? "检测中…" : !cliProbe ? "尚未检测" : cliProbe.installed ? "已就绪" : "未安装"}</small>
                      )}
                    </div>
                    <div className="vl-plugin-actions">
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        aria-label={`${plugin.name}配置与授权`}
                        aria-expanded={expanded}
                        onClick={() => toggleCardExpanded(plugin.id)}
                      >
                        <span>详情</span>
                        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      </button>
                      <Switch.Root
                        className="switch-root"
                        aria-label={`启用 ${plugin.name}`}
                        checked={plugin.enabled}
                        onCheckedChange={(checked) => void handleTogglePlugin(plugin.id, checked)}
                      >
                        <Switch.Thumb className="switch-thumb" />
                      </Switch.Root>
                      {plugin.removable && (
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title="卸载此本地插件"
                          onClick={() => void handleDeleteUserPlugin(plugin)}
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  </div>

                  {expanded && (
                    <div className="vl-plugin-details">
                      <p>{plugin.description}</p>
                      <small>{[plugin.bundled ? "内置插件" : "本地插件", ...caps.map((cap) => capabilityLabel(plugin, cap))].join(" · ")}</small>
                      {/* Built-in Loom Plugin Controls */}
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

                      {/* DingTalk connector controls */}
                      {isDingtalk && (
                        <div className="plugin-action-bar">
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", width: "100%" }}>
                            <span className="plugin-path-pill">
                              {dingtalkStatus?.installed
                                ? `${dingtalkStatus.cliPath}${dingtalkStatus.version ? ` (${dingtalkStatus.version})` : ""}`
                                : dingtalkStatus ? "本机未找到 dws 命令，请先安装并登录钉钉 CLI" : "尚未检测 dws"}
                            </span>
                            <button
                              type="button"
                              className="btn-ghost mm-tool-btn"
                              onClick={() => void checkDingtalk(dingtalkStatus?.profile ?? undefined)}
                              disabled={checkingDingtalk}
                            >
                              <RefreshCw size={12} className={checkingDingtalk ? "spin" : ""} />
                              <span>重新检测</span>
                            </button>
                          </div>

                          {dingtalkStatus && dingtalkStatus.profiles.length > 0 && (
                            <select
                              className="text-input"
                              aria-label="组织账号"
                              value={dingtalkStatus.profile ?? ""}
                              disabled={checkingDingtalk}
                              onChange={(event) => void checkDingtalk(event.target.value || undefined)}
                            >
                              <option value="">选择要绑定的钉钉账号</option>
                              {dingtalkStatus.profiles.map((account) => (
                                <option key={account.id} value={account.id}>
                                  {account.label}
                                </option>
                              ))}
                            </select>
                          )}
                          {dingtalkStatus?.error && <span className="sched-hint">{dingtalkStatus.error}</span>}
                          {plugin.enabled && dingtalkStatus?.ready && (
                            <div className="sched-field" style={{ width: "100%", marginTop: 4 }}>
                              <span className="sched-hint">
                                配置后将按周期读取所绑账号的待办、AI 听记与选填群聊，交给直连 API 整理并写入目标脉络。
                              </span>
                              <div className="form-grid">
                                <select
                                  className="text-input"
                                  value={dingtalkLoomId}
                                  aria-label="整理目标脉络"
                                  onChange={(event) => setDingtalkLoomId(event.target.value)}
                                  disabled={!loomEnabled}
                                >
                                  <option value="">{loomEnabled ? "选择目标脉络" : "请先启用脉络插件"}</option>
                                  {loomEnabled &&
                                    dingtalkRegistry?.looms.map((loom) => (
                                      <option key={loom.id} value={loom.id}>
                                        {loom.name}
                                      </option>
                                    ))}
                                </select>
                                <select
                                  className="text-input"
                                  value={dingtalkModelId ?? ""}
                                  aria-label="整理使用的 API 模型"
                                  onChange={(event) => setDingtalkProvider(event.target.value as ProviderId)}
                                >
                                  {!dingtalkModels.length && <option value="">请先在模型与引擎中配置直连 API</option>}
                                  {dingtalkModels.map((provider) => (
                                    <option key={provider.id} value={provider.id}>
                                      {provider.label}
                                    </option>
                                  ))}
                                </select>
                                <input
                                  className="text-input"
                                  style={{ gridColumn: "1 / -1" }}
                                  aria-label="可选的钉钉群会话 ID"
                                  placeholder="可选：指定钉钉群会话 ID（cid…），留空则仅采集待办与听记"
                                  value={dingtalkGroupId}
                                  onChange={(event) => setDingtalkGroupId(event.target.value)}
                                />
                              </div>
                              <div>
                                <button
                                  type="button"
                                  className="btn-primary mm-tool-btn"
                                  disabled={
                                    savingDingtalk ||
                                    checkingDingtalk ||
                                    !project ||
                                    !loomEnabled ||
                                    !dingtalkLoomId ||
                                    !dingtalkModelId
                                  }
                                  onClick={() => void handleCreateDingtalkDistillSchedule()}
                                >
                                  <CalendarPlus size={12} />
                                  <span>{savingDingtalk ? "正在保存…" : "授权并启用钉钉定时整理"}</span>
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Generic Local CLI Plugin Status Bar */}
                      {!isDingtalk && plugin.cli && (
                        <div className="plugin-action-bar">
                          <span className="plugin-path-pill">
                            {cliProbe?.installed
                              ? `${cliProbe.cliPath}${cliProbe.version ? ` · ${cliProbe.version}` : ""}`
                              : cliProbe
                                ? cliProbe.error || `未检测到 ${plugin.cli.command}`
                                : `命令：${plugin.cli.command}`}
                          </span>
                          <button
                            type="button"
                            className="btn-ghost mm-tool-btn"
                            disabled={probingCliId === plugin.id}
                            onClick={() => void handleProbeCliPlugin(plugin)}
                          >
                            <RefreshCw size={12} className={probingCliId === plugin.id ? "spin" : ""} />
                            <span>探测本机 CLI</span>
                          </button>
                        </div>
                      )}

                      {/* Expandable Plugin Contents (Skills + MCP Servers) */}
                      {(pluginMcpList.length > 0 || pluginSkills.length > 0) && (
                        <div className="plugin-detail-drawer">
                          {pluginMcpList.length > 0 && (
                            <div className="plugin-detail-section">
                              <div className="plugin-detail-label">包含的 MCP 服务 ({pluginMcpList.length})</div>
                              {pluginMcpList.map((srv) => {
                                const testRes = mcpTestResults[srv.id];
                                const isTesting = testingMcpId === srv.id;
                                return (
                                  <div className="plugin-sub-row" key={srv.id}>
                                    <div className="plugin-sub-row-head">
                                      <code>{srv.name}</code>
                                      <span className="pill-tag">{srv.transport}</span>
                                      <div style={{ flex: 1 }} />
                                      {plugin.enabled && (
                                        <button
                                          type="button"
                                          className="btn-ghost mm-tool-btn"
                                          disabled={isTesting}
                                          onClick={() => void handleTestMcp(srv.id)}
                                        >
                                          {isTesting ? <Loader2 size={11} className="spin" /> : <Activity size={11} />}
                                          <span>测试</span>
                                        </button>
                                      )}
                                    </div>
                                    {testRes && (
                                      <div className={`mcp-test-box ${testRes.ok ? "ok" : "fail"}`}>
                                        <div className="mcp-test-head">
                                          {testRes.ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                                          <span>
                                            {testRes.ok
                                              ? `已连通（${testRes.latencyMs} ms）· ${testRes.tools.length} 个工具`
                                              : `连接失败：${testRes.error}`}
                                          </span>
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {pluginSkills.length > 0 && (
                            <div className="plugin-detail-section">
                              <div className="plugin-detail-label">包含的技能 ({pluginSkills.length})</div>
                              <div className="plugin-skill-list">
                                {pluginSkills.map((sk) => (
                                  <div className="plugin-skill-item" key={sk.path}>
                                    <div className="plugin-skill-copy">
                                      <strong>{sk.name}</strong>
                                      {sk.description && <span>{sk.description}</span>}
                                    </div>
                                    <button
                                      type="button"
                                      className="icon-btn-sm"
                                      title="在访达中显示 SKILL.md"
                                      onClick={() => void window.veloom.extensions.revealExtensionPath(sk.path)}
                                    >
                                      <ExternalLink size={12} />
                                    </button>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {/* 2. Standalone User MCP Plugins (backed by standard mcp.json) */}
            {visibleUserMcpPlugins.map((srv) => {
              const testRes = mcpTestResults[srv.id];
              const isTesting = testingMcpId === srv.id;
              const envCount = Object.keys(srv.env ?? {}).length;
              return (
                <div className="ext-card" key={`mcp:${srv.id}`}>
                  <div className="ext-card-top">
                    <div className="ext-card-title">
                      <Plug size={15} color="var(--icon-active)" />
                      <span>{srv.name}</span>
                      <span className="pill-tag">MCP · {srv.transport}</span>
                      <span className="vl-plugin-state">{srv.enabled ? "已启用" : "已停用"}</span>
                      <small>{isTesting ? "检测中…" : testRes ? testRes.ok ? "已连通" : "连接失败" : "尚未检测"}</small>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <Switch.Root
                        className="switch-root"
                        aria-label={`启用 ${srv.name}`}
                        checked={srv.enabled}
                        onCheckedChange={async (checked) => {
                          setMcpServers(await window.veloom.extensions.toggleMcpServer(srv.id, checked));
                        }}
                      >
                        <Switch.Thumb className="switch-thumb" />
                      </Switch.Root>
                      <button
                        type="button"
                        className="icon-btn-sm"
                        title="删除此 MCP 插件"
                        onClick={async () => {
                          if (!window.confirm(`确定删除 MCP 插件「${srv.name}」吗？`)) return;
                          setMcpServers(await window.veloom.extensions.deleteMcpServer(srv.id));
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                  <details className="vl-settings-disclosure vl-mcp-details">
                    <summary><span>连接配置与诊断</span><ChevronRight size={14} /></summary>
                    <div className="vl-engine-details">
                      <div className="vl-plugin-actions">
                        <button
                          type="button"
                          className="btn-ghost mm-tool-btn"
                          disabled={isTesting}
                          onClick={() => void handleTestMcp(srv.id)}
                        >
                          {isTesting ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                          <span>{isTesting ? "探测中…" : "测试"}</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title="编辑配置与环境变量"
                          onClick={() => startEditMcpPlugin(srv)}
                        >
                          <Pencil size={13} />
                        </button>
                      </div>
                      {envCount > 0 && <small>{envCount} 项环境变量</small>}
                      <div style={{ fontSize: 12, fontFamily: "var(--mono)", color: "var(--ink-3)" }}>
                        {srv.transport === "stdio"
                          ? `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}`.trim()
                          : srv.url}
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
                  </details>
                </div>
              );
            })}

            {/* 3. Discovered External Skill-Pack Plugins (~/.agents/skills & <project>/.agents/skills) */}
            {visibleSkillPacks.map((pack) => {
              const expanded = expandedCards[pack.id] ?? Boolean(lowerPluginQuery);
              const matchedSkills = lowerPluginQuery
                ? pack.skills.filter(
                    (s) =>
                      s.name.toLowerCase().includes(lowerPluginQuery) ||
                      s.description.toLowerCase().includes(lowerPluginQuery)
                  )
                : pack.skills;
              const skillsToShow = matchedSkills.length > 0 ? matchedSkills : pack.skills;
              return (
                <div className="ext-card" key={pack.id}>
                  <div className="ext-card-top">
                    <div className="ext-card-title">
                      <Sparkles size={15} color="var(--icon-active)" />
                      <span>{pack.name}</span>
                      <span className="pill-tag">{pack.scopeLabel}</span>
                      <span className="pill-tag">Skill ×{pack.skills.length}</span>
                    </div>
                    <button
                      type="button"
                      className="btn-ghost mm-tool-btn"
                      aria-expanded={expanded}
                      onClick={() => setExpandedCards((prev) => ({ ...prev, [pack.id]: !expanded }))}
                    >
                      {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <span>{expanded ? "收起技能" : "查看技能"}</span>
                    </button>
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>{pack.description}</div>

                  {expanded && (
                    <div className="plugin-detail-drawer">
                      <div className="plugin-skill-list">
                        {skillsToShow.map((sk) => (
                          <div className="plugin-skill-item" key={sk.path}>
                            <div className="plugin-skill-copy">
                              <strong>{sk.name}</strong>
                              {sk.description && <span>{sk.description}</span>}
                            </div>
                            <button
                              type="button"
                              className="icon-btn-sm"
                              title="在访达中显示 SKILL.md"
                              onClick={() => void window.veloom.extensions.revealExtensionPath(sk.path)}
                            >
                              <ExternalLink size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            {visibleManifestPlugins.length === 0 &&
              visibleUserMcpPlugins.length === 0 &&
              visibleSkillPacks.length === 0 && (
                <div className="ext-card" style={{ color: "var(--vl-muted)", fontSize: 13 }}>
                  没有符合当前筛选的插件。
                </div>
              )}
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
                    checked={permissionPolicy.autoApproveProjectReads}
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
                    checked={permissionPolicy.autoApproveProjectWrites}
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
                    checked={permissionPolicy.requireConfirmForShell}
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
                    checked={permissionPolicy.rememberSessionApprovals}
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
      </div>
    </div>
  );
}
