import React, { useState } from "react";
import {
  Activity,
  CheckCircle2,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  Loader2,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import type {
  ApiProtocol,
  ApiProviderProfile,
  ApiTestResult,
} from "../../../shared/src/Types.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";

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

interface SettingsApiProfileFormProps {
  initialProfile: ApiProviderProfile | null;
  keychainEncrypted: boolean;
  onCancel: () => void;
  onSaved: (updated: ApiProviderProfile[], savedName: string) => Promise<void>;
  onNotice: (message: string | null) => void;
}

export function SettingsApiProfileForm({
  initialProfile,
  keychainEncrypted,
  onCancel,
  onSaved,
  onNotice,
}: SettingsApiProfileFormProps) {
  const [editingApiId, setEditingApiId] = useState<string | null>(initialProfile?.id ?? null);
  const [apiName, setApiName] = useState(initialProfile?.name ?? "");
  const [apiProtocol, setApiProtocol] = useState<ApiProtocol>(
    initialProfile?.protocol ?? "openai-compatible"
  );
  const [apiBaseUrl, setApiBaseUrl] = useState(
    initialProfile?.baseUrl ?? "https://api.openai.com/v1"
  );
  const [apiKey, setApiKey] = useState(initialProfile?.apiKey ?? "");
  const [showApiKey, setShowApiKey] = useState(false);
  const [apiModelsText, setApiModelsText] = useState(
    initialProfile ? initialProfile.models.join(", ") : ""
  );
  const [apiThoughtText, setApiThoughtText] = useState(
    initialProfile ? (initialProfile.thoughtLevels ?? []).join(", ") : ""
  );
  const [apiHeadersText, setApiHeadersText] = useState(
    initialProfile ? formatKeyValueLines(initialProfile.headers, ":") : ""
  );
  const [fetchingApiModels, setFetchingApiModels] = useState(false);
  const [testingDraft, setTestingDraft] = useState(false);
  const [draftApiTestResult, setDraftApiTestResult] = useState<ApiTestResult | null>(null);

  function applyApiPreset(preset: (typeof API_PRESETS)[number]) {
    setEditingApiId(null);
    setApiName(preset.name);
    setApiProtocol(preset.protocol);
    setApiBaseUrl(preset.baseUrl);
    setApiModelsText(preset.models.join(", "));
    setApiThoughtText((preset.thoughtLevels ?? []).join(", "));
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
      onNotice("请填写 API Base URL 并至少配置一个模型 ID。");
      return;
    }
    const updated = await window.veloom.providers.upsertApiProfile(draft);
    await onSaved(updated, draft.name);
  }

  async function handleFetchDraftModels() {
    if (!apiBaseUrl.trim()) {
      onNotice("请先填写 API Base URL。");
      return;
    }
    setFetchingApiModels(true);
    onNotice(null);
    try {
      const res = await window.veloom.providers.fetchApiModels({
        protocol: apiProtocol,
        baseUrl: apiBaseUrl.trim(),
        apiKey: apiKey.trim(),
        headers: parseKeyValueLines(apiHeadersText, ":"),
      });
      if (res.ok && res.models.length > 0) {
        const models = apiProtocol === "openai-compatible" ? res.models.slice(0, 30) : res.models;
        setApiModelsText(models.join(", "));
        onNotice(models.length < res.models.length
          ? `已拉取 ${res.models.length} 个模型，已填入前 ${models.length} 个，可按需删减。`
          : `已填入全部 ${models.length} 个模型，可按需删减。`);
      } else {
        onNotice(`拉取模型列表失败：${res.error || "服务未返回模型列表，可手动填写模型 ID。"}`);
      }
    } finally {
      setFetchingApiModels(false);
    }
  }

  async function handleTestDraftApi() {
    const draft = buildDraftApiProfile();
    setTestingDraft(true);
    setDraftApiTestResult(null);
    try {
      const res = await window.veloom.providers.testApiProfile(draft);
      setDraftApiTestResult(res);
    } finally {
      setTestingDraft(false);
    }
  }

  return (
    <form className="vl-settings-module" onSubmit={handleSaveApiProfile}>
      <div className="ext-card-top">
        <div className="ext-card-title">
          <ProviderBrandIcon
            provider={{
              kind: "api",
              id: editingApiId ? `api:${editingApiId}` : undefined,
              label: apiName,
              protocol: apiProtocol,
              baseUrl: apiBaseUrl,
              modelId: apiModelsText.split(/[\n,]+/)[0]?.trim() || null,
            }}
            size={16}
            className="vl-engine-brand"
          />
          <span>{editingApiId ? `编辑 API 配置：${apiName}` : "添加直连模型 API"}</span>
          {keychainEncrypted && (
            <span className="pill-tag" title="API Key 与自定义请求头已由系统安全存储（macOS 钥匙串）加密落盘">
              <ShieldCheck size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
              钥匙串加密
            </span>
          )}
        </div>
        <button
          type="button"
          className="vl-settings-close"
          data-tooltip="收起"
          aria-label="收起 API 配置表单"
          onClick={onCancel}
        >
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
            <ProviderBrandIcon
              provider={{
                kind: "api",
                id: `api:${preset.id}`,
                label: preset.name,
                protocol: preset.protocol,
                baseUrl: preset.baseUrl,
              }}
              size={13}
              className="vl-engine-brand"
            />
            <span>{preset.label}</span>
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
            className="vl-modal-pill-btn is-icon"
            data-tooltip={showApiKey ? "隐藏密钥" : "显示密钥"}
            aria-label={showApiKey ? "隐藏密钥" : "显示密钥"}
            onClick={() => setShowApiKey((v) => !v)}
          >
            {showApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
          </button>
          <button
            type="button"
            className="vl-modal-pill-btn"
            disabled={fetchingApiModels || !apiBaseUrl.trim()}
            onClick={() => void handleFetchDraftModels()}
          >
            {fetchingApiModels ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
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
          <summary>
            <span>自定义 HTTP 请求头</span>
            {apiHeadersText.trim() && <small>已配置</small>}
            <ChevronRight size={14} />
          </summary>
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

      <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8, marginTop: 4 }}>
        <button type="button" className="vl-modal-text-btn" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="vl-modal-pill-btn is-concentric"
          disabled={testingDraft || !apiBaseUrl.trim() || !apiModelsText.trim()}
          onClick={() => void handleTestDraftApi()}
        >
          {testingDraft ? <Loader2 size={13} className="spin" /> : <Activity size={13} />}
          <span>测试连通性</span>
        </button>
        <button
          className="vl-modal-pill-btn is-primary is-concentric"
          type="submit"
          disabled={!apiBaseUrl.trim() || !apiModelsText.trim()}
        >
          {editingApiId ? "保存" : "保存并启用"}
        </button>
      </div>
    </form>
  );
}
