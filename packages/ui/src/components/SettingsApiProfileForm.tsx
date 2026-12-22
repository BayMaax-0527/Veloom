import type React from "react";
import { useMemo, useState } from "react";
import {
  Activity,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  Loader2,
  Plus,
  Search,
  ShieldCheck,
  Star,
  X,
  XCircle,
} from "lucide-react";
import {
  assertAllowedApiProfile,
  BLOCKED_CLAUDE_POLICY_REASON,
  isBlockedApiBaseUrl,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import { apiCredentialIssue } from "@veloom/shared/CoreTypes.js";
import type { ApiProtocol, ApiProviderProfile, ApiTestResult } from "@veloom/shared/Types.js";
import {
  API_VENDOR_CATALOG,
  API_VENDOR_GROUPS,
  detectProtocolFromUrl,
  findVendorPresetByBaseUrl,
  sanitizeDraftBaseUrl,
  type ApiVendorPreset,
} from "./ApiProviderCatalog.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";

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

function uniqueNonEmpty(items: string[]): string[] {
  return Array.from(new Set(items.map((s) => s.trim()).filter(Boolean)));
}

function protocolLabel(protocol: ApiProtocol): string {
  if (protocol === "gemini") return "Google Gemini";
  return "OpenAI 兼容";
}

export interface SettingsApiProfileFormProps {
  initialProfile: ApiProviderProfile | null;
  initialPreset?: ApiVendorPreset | null;
  keychainEncrypted: boolean;
  suggestSetAsDefault?: boolean;
  onCancel: () => void;
  onSaved: (
    updated: ApiProviderProfile[],
    savedName: string,
    savedProfile: ApiProviderProfile,
    setAsDefault: boolean
  ) => Promise<void>;
  onNotice: (message: string | null) => void;
}

export function SettingsApiProfileForm({
  initialProfile,
  initialPreset = null,
  keychainEncrypted,
  suggestSetAsDefault = false,
  onCancel,
  onSaved,
  onNotice,
}: SettingsApiProfileFormProps) {
  const matchedPreset = initialProfile
    ? (findVendorPresetByBaseUrl(initialProfile.baseUrl) ?? null)
    : initialPreset;

  const [step, setStep] = useState<"pick" | "configure">(
    initialProfile || initialPreset ? "configure" : "pick"
  );
  const [vendorSearch, setVendorSearch] = useState("");
  const [activePreset, setActivePreset] = useState<ApiVendorPreset | null>(matchedPreset);

  const [editingApiId] = useState<string | null>(initialProfile?.id ?? null);
  const [apiName, setApiName] = useState(initialProfile?.name ?? initialPreset?.name ?? "");
  const [apiProtocol, setApiProtocol] = useState<ApiProtocol>(
    initialProfile?.protocol ?? initialPreset?.protocol ?? "openai-compatible"
  );
  const [apiBaseUrl, setApiBaseUrl] = useState(initialProfile?.baseUrl ?? initialPreset?.baseUrl ?? "");
  const [urlHint, setUrlHint] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState(initialProfile?.apiKey ?? "");
  const [showApiKey, setShowApiKey] = useState(false);

  const initialModels = uniqueNonEmpty(
    initialProfile
      ? [...initialProfile.models, ...(initialProfile.defaultModel ? [initialProfile.defaultModel] : [])]
      : (initialPreset?.models ?? [])
  );
  const [selectedModels, setSelectedModels] = useState<string[]>(initialModels);
  const [defaultModel, setDefaultModel] = useState<string>(
    initialProfile?.defaultModel || initialModels[0] || ""
  );
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [modelSearch, setModelSearch] = useState("");
  const [manualModelInput, setManualModelInput] = useState("");

  const [apiThoughtText, setApiThoughtText] = useState(
    initialProfile
      ? (initialProfile.thoughtLevels ?? []).join(", ")
      : (initialPreset?.thoughtLevels ?? []).join(", ")
  );
  const [apiHeadersText, setApiHeadersText] = useState(
    initialProfile ? formatKeyValueLines(initialProfile.headers, ":") : ""
  );
  const credentialIssue = apiCredentialIssue(initialProfile, {
    apiKey,
    headers: parseKeyValueLines(apiHeadersText, ":"),
  });
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(
    Boolean(
      initialPreset?.isCustom ||
        (initialProfile && !matchedPreset) ||
        (initialProfile?.headers && Object.keys(initialProfile.headers).length > 0)
    )
  );

  const [fetchingApiModels, setFetchingApiModels] = useState(false);
  const [testingDraft, setTestingDraft] = useState(false);
  const [saving, setSaving] = useState(false);
  const [setAsDefaultChat, setSetAsDefaultChat] = useState<boolean>(() =>
    Boolean(!initialProfile && suggestSetAsDefault)
  );
  const [draftApiTestResult, setDraftApiTestResult] = useState<ApiTestResult | null>(null);

  const filteredGroups = useMemo(() => {
    const q = vendorSearch.trim().toLowerCase();
    return API_VENDOR_GROUPS.map((group) => ({
      ...group,
      items: API_VENDOR_CATALOG.filter((item) => {
        if (item.group !== group.id) return false;
        if (!q) return true;
        return [item.label, item.name, item.description, item.baseUrl, item.keywords ?? ""]
          .join(" ")
          .toLowerCase()
          .includes(q);
      }),
    })).filter((g) => g.items.length > 0);
  }, [vendorSearch]);

  const filteredFetchedModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return fetchedModels;
    return fetchedModels.filter((m) => m.toLowerCase().includes(q));
  }, [fetchedModels, modelSearch]);

  function selectVendorPreset(preset: ApiVendorPreset) {
    setActivePreset(preset);
    setApiName(preset.name);
    setApiProtocol(preset.protocol);
    setApiBaseUrl(preset.baseUrl);
    setUrlHint(null);
    setSelectedModels([...preset.models]);
    setDefaultModel(preset.models[0] ?? "");
    setFetchedModels([]);
    setModelSearch("");
    setApiThoughtText((preset.thoughtLevels ?? []).join(", "));
    setAdvancedOpen(Boolean(preset.isCustom));
    setDraftApiTestResult(null);
    setStep("configure");
  }

  function handleBaseUrlChange(nextRaw: string) {
    setApiBaseUrl(nextRaw);
    setUrlHint(null);
    if (isBlockedApiBaseUrl(nextRaw)) {
      setUrlHint(BLOCKED_CLAUDE_POLICY_REASON);
      return;
    }
    const detected = detectProtocolFromUrl(nextRaw);
    if (detected && activePreset?.isCustom && detected !== apiProtocol) {
      setApiProtocol(detected);
      setUrlHint(`已按接口地址自动识别为 ${protocolLabel(detected)} 协议`);
    }
  }

  function handleBaseUrlBlur() {
    const res = sanitizeDraftBaseUrl(apiBaseUrl, apiProtocol);
    if (res.stripped && res.url && res.url !== apiBaseUrl.trim()) {
      setApiBaseUrl(res.url);
      setUrlHint(`已自动移除多余接口后缀「${res.stripped}」`);
    }
  }

  function toggleModelSelection(modelId: string) {
    setSelectedModels((prev) => {
      if (prev.includes(modelId)) {
        const next = prev.filter((m) => m !== modelId);
        if (defaultModel === modelId) {
          setDefaultModel(next[0] ?? "");
        }
        return next;
      }
      const next = [...prev, modelId];
      if (!defaultModel) setDefaultModel(modelId);
      return next;
    });
  }

  function handleAddManualModels() {
    const incoming = uniqueNonEmpty(manualModelInput.split(/[\n,]+/));
    if (incoming.length === 0) return;
    const blocked = incoming.filter((id) => isBlockedModelId(id));
    const allowed = incoming.filter((id) => !isBlockedModelId(id));
    if (blocked.length > 0) {
      onNotice(BLOCKED_CLAUDE_POLICY_REASON);
    }
    if (allowed.length === 0) return;
    setSelectedModels((prev) => {
      const next = uniqueNonEmpty([...prev, ...allowed]);
      if (!defaultModel && next[0]) setDefaultModel(next[0]);
      return next;
    });
    setManualModelInput("");
  }

  function buildDraftApiProfile(): ApiProviderProfile {
    const cleanUrl = sanitizeDraftBaseUrl(apiBaseUrl, apiProtocol).url;
    const orderedModels = uniqueNonEmpty([...(defaultModel ? [defaultModel] : []), ...selectedModels]);
    const effectiveDefault =
      defaultModel && orderedModels.includes(defaultModel) ? defaultModel : (orderedModels[0] ?? "");
    const thoughtLevels = uniqueNonEmpty(apiThoughtText.split(/[\n,]+/));
    const displayName = apiName.trim() || activePreset?.label || "自定义 API";
    const slug =
      editingApiId ||
      displayName
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") ||
      `custom-${Date.now().toString(36).slice(-4)}`;
    return {
      id: slug,
      name: displayName,
      protocol: apiProtocol,
      baseUrl: cleanUrl,
      apiKey: apiKey.trim(),
      defaultModel: effectiveDefault,
      models: orderedModels,
      thoughtLevels: thoughtLevels.length > 0 ? thoughtLevels : undefined,
      headers: parseKeyValueLines(apiHeadersText, ":"),
      enabled: initialProfile ? initialProfile.enabled : true,
    };
  }

  async function handleFetchDraftModels() {
    const sanitized = sanitizeDraftBaseUrl(apiBaseUrl, apiProtocol);
    const targetUrl = sanitized.url;
    if (!targetUrl) {
      setAdvancedOpen(true);
      onNotice("请先在高级连接设置中填写 API Base URL。");
      return;
    }
    if (isBlockedApiBaseUrl(targetUrl)) {
      setAdvancedOpen(true);
      onNotice(BLOCKED_CLAUDE_POLICY_REASON);
      return;
    }
    if (sanitized.stripped && targetUrl !== apiBaseUrl.trim()) {
      setApiBaseUrl(targetUrl);
      setUrlHint(`已自动移除多余接口后缀「${sanitized.stripped}」`);
    }
    setFetchingApiModels(true);
    onNotice(null);
    try {
      const res = await window.veloom.providers.fetchApiModels({
        protocol: apiProtocol,
        baseUrl: targetUrl,
        apiKey: apiKey.trim(),
        headers: parseKeyValueLines(apiHeadersText, ":"),
      });
      if (res.ok && res.models.length > 0) {
        if (res.normalizedBaseUrl && res.normalizedBaseUrl !== targetUrl) {
          setApiBaseUrl(res.normalizedBaseUrl);
          setUrlHint(`已自动补全并修正接口地址为 ${res.normalizedBaseUrl}`);
        }
        setFetchedModels(res.models);
        setModelSearch("");
        // If user hasn't picked any models yet, auto-select a sensible starter subset (up to 6)
        setSelectedModels((prev) => {
          if (prev.length > 0) return prev;
          const starter = res.models.slice(0, Math.min(6, res.models.length));
          if (!defaultModel && starter[0]) setDefaultModel(starter[0]);
          return starter;
        });
        onNotice(`已发现 ${res.models.length} 个可用模型，请在下方搜索并勾选需要启用的模型。`);
      } else {
        onNotice(`拉取模型列表失败：${res.error || "服务未返回模型列表，可直接在下方手动添加模型 ID。"}`);
      }
    } finally {
      setFetchingApiModels(false);
    }
  }

  async function handleTestDraftApi() {
    const draft = buildDraftApiProfile();
    try {
      assertAllowedApiProfile(draft);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
      return;
    }
    setTestingDraft(true);
    setDraftApiTestResult(null);
    try {
      const res = await window.veloom.providers.testApiProfile(draft);
      setDraftApiTestResult(res);
    } finally {
      setTestingDraft(false);
    }
  }

  async function handleSaveApiProfile(e: React.FormEvent) {
    e.preventDefault();
    if (saving || credentialIssue) return;
    const draft = buildDraftApiProfile();
    if (!draft.baseUrl) {
      setAdvancedOpen(true);
      onNotice("请填写 API Base URL。");
      return;
    }
    if (draft.models.length === 0) {
      onNotice("请至少勾选或添加一个模型 ID。");
      return;
    }
    try {
      assertAllowedApiProfile(draft);
    } catch (error) {
      setAdvancedOpen(true);
      onNotice(error instanceof Error ? error.message : String(error));
      return;
    }
    setSaving(true);
    try {
      const updated = await window.veloom.providers.upsertApiProfile(draft);
      await onSaved(updated, draft.name, draft, setAsDefaultChat);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  if (step === "pick") {
    return (
      <div className="vl-api-inline-panel">
        <div className="vl-api-inline-head">
          <button type="button" className="vl-modal-text-btn" onClick={onCancel}>
            <ArrowLeft size={13} />
            <span>返回列表</span>
          </button>
          <span className="vl-api-inline-title">选择模型服务厂商</span>
          <div className="vl-api-search-pill">
            <Search size={13} />
            <input
              type="search"
              aria-label="搜索模型服务厂商"
              placeholder="搜索厂商（如 DeepSeek、智谱、OpenRouter）"
              value={vendorSearch}
              onChange={(e) => setVendorSearch(e.target.value)}
            />
          </div>
        </div>

        <div className="vl-api-vendor-groups">
          {filteredGroups.map((group) => (
            <div className="vl-api-vendor-group" key={group.id}>
              <div className="vl-api-vendor-group-title">{group.label}</div>
              <div className="vl-api-vendor-grid">
                {group.items.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="vl-api-vendor-card"
                    onClick={() => selectVendorPreset(preset)}
                  >
                    <ProviderBrandIcon
                      brandId={preset.brandId ?? null}
                      provider={{
                        kind: "api",
                        id: `api:${preset.id}`,
                        label: preset.name || preset.label,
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
            </div>
          ))}
          {filteredGroups.length === 0 && (
            <div className="vl-cli-empty-channels">
              没有匹配的内置厂商，可直接点击「自定义 OpenAI 兼容」接入任意网关。
            </div>
          )}
        </div>
      </div>
    );
  }

  const requiresKey = activePreset?.requiresApiKey !== false;

  return (
    <form className="vl-api-inline-panel" onSubmit={handleSaveApiProfile}>
      <div className="vl-api-inline-head">
        <button
          type="button"
          className="vl-modal-text-btn"
          onClick={() => (editingApiId ? onCancel() : setStep("pick"))}
        >
          <ArrowLeft size={13} />
          <span>{editingApiId ? "返回列表" : "更换厂商"}</span>
        </button>
        <div className="vl-api-inline-brand">
          <ProviderBrandIcon
            brandId={activePreset?.brandId ?? null}
            provider={{
              kind: "api",
              id: editingApiId ? `api:${editingApiId}` : undefined,
              label: apiName || activePreset?.label,
              protocol: apiProtocol,
              baseUrl: apiBaseUrl,
              modelId: defaultModel || selectedModels[0] || null,
            }}
            size={16}
            className="vl-engine-brand"
          />
          <strong>
            {editingApiId ? `编辑：${apiName || editingApiId}` : activePreset?.label || "自定义模型服务"}
          </strong>
          <span className="vl-api-proto-pill">{protocolLabel(apiProtocol)}</span>
        </div>
        {keychainEncrypted && (
          <span className="pill-tag" title="API Key 与自定义请求头已由系统安全存储加密落盘">
            <ShieldCheck size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
            钥匙串加密
          </span>
        )}
      </div>

      <div className="vl-settings-list vl-api-form-surface">
        {/* Core Row 1: API Key + Fetch Models */}
        <div className="vl-settings-row vl-api-form-col">
          <div className="vl-api-field-head">
            <label className="vl-setting-label" htmlFor="vl-api-key-input">
              API Key{!requiresKey && <small className="vl-api-opt-tag">本地免密钥</small>}
            </label>
            {apiBaseUrl && !advancedOpen && (
              <span className="vl-api-url-preview" title={apiBaseUrl}>
                {apiBaseUrl}
              </span>
            )}
          </div>
          <div className="api-key-field">
            <input
              id="vl-api-key-input"
              className="text-input"
              style={{ flex: 1, fontFamily: "var(--mono)" }}
              autoFocus={!editingApiId && !activePreset?.isCustom}
              type={showApiKey ? "text" : "password"}
              placeholder={
                activePreset?.apiKeyHint ||
                (requiresKey ? "粘贴 API Key（仅存于本机钥匙串）" : "本地运行通常可留空")
              }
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
              disabled={!!credentialIssue || fetchingApiModels || !apiBaseUrl.trim()}
              onClick={() => void handleFetchDraftModels()}
            >
              {fetchingApiModels ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
              <span>{fetchingApiModels ? "拉取中…" : "拉取可用模型"}</span>
            </button>
          </div>
          {credentialIssue && <p role="status">{credentialIssue}</p>}
          {urlHint && <p className="vl-api-url-hint">{urlHint}</p>}
        </div>

        {/* Core Row 2: Selected Models + ★ Default + Searchable Checklist + Manual Add */}
        <div className="vl-settings-row vl-api-form-col">
          <div className="vl-api-field-head">
            <div className="vl-setting-label">已启用模型（{selectedModels.length}）</div>
            <span className="vl-api-field-tip">点击星标设为默认模型</span>
          </div>

          <div className="vl-api-selected-chips" aria-label="已启用模型列表">
            {selectedModels.length === 0 ? (
              <span className="vl-rule-empty">暂未选择模型，可点上方「拉取可用模型」或在下方手动添加</span>
            ) : (
              selectedModels.map((modelId) => {
                const isDefault = (defaultModel || selectedModels[0]) === modelId;
                return (
                  <span key={modelId} className={`vl-api-model-chip${isDefault ? " is-default" : ""}`}>
                    <button
                      type="button"
                      className={`vl-api-model-star${isDefault ? " is-active" : ""}`}
                      data-tooltip={isDefault ? "当前默认模型" : `将 ${modelId} 设为默认模型`}
                      aria-label={isDefault ? `${modelId} 是默认模型` : `将 ${modelId} 设为默认模型`}
                      onClick={() => setDefaultModel(modelId)}
                    >
                      <Star size={11} fill={isDefault ? "currentColor" : "none"} />
                    </button>
                    <code>{modelId}</code>
                    <button
                      type="button"
                      className="vl-rule-chip-rm"
                      data-tooltip={`移除 ${modelId}`}
                      aria-label={`移除 ${modelId}`}
                      onClick={() => toggleModelSelection(modelId)}
                    >
                      <X size={11} />
                    </button>
                  </span>
                );
              })
            )}
          </div>

          {fetchedModels.length > 0 && (
            <div className="vl-api-fetched-box">
              <div className="vl-api-fetched-bar">
                <div className="vl-api-search-pill is-compact">
                  <Search size={12} />
                  <input
                    type="search"
                    aria-label="筛选已拉取的模型"
                    placeholder={`搜索可用模型（共 ${fetchedModels.length} 个）…`}
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                  />
                </div>
                <button
                  type="button"
                  className="vl-modal-text-btn"
                  onClick={() => {
                    const toAdd = filteredFetchedModels.slice(0, 30);
                    setSelectedModels((prev) => {
                      const next = uniqueNonEmpty([...prev, ...toAdd]);
                      if (!defaultModel && next[0]) setDefaultModel(next[0]);
                      return next;
                    });
                  }}
                >
                  全选当前{filteredFetchedModels.length > 30 ? "前 30 项" : ""}
                </button>
                {selectedModels.length > 0 && (
                  <button
                    type="button"
                    className="vl-modal-text-btn"
                    onClick={() => {
                      setSelectedModels([]);
                      setDefaultModel("");
                    }}
                  >
                    清空已选
                  </button>
                )}
              </div>
              <div className="vl-api-fetched-list" role="listbox" aria-label="拉取到的模型清单">
                {filteredFetchedModels.map((modelId) => {
                  const checked = selectedModels.includes(modelId);
                  return (
                    <button
                      key={modelId}
                      type="button"
                      role="option"
                      aria-selected={checked}
                      className={`vl-api-fetched-item${checked ? " is-checked" : ""}`}
                      onClick={() => toggleModelSelection(modelId)}
                    >
                      <span className="vl-api-fetched-check">{checked && <Check size={11} />}</span>
                      <code>{modelId}</code>
                    </button>
                  );
                })}
                {filteredFetchedModels.length === 0 && (
                  <div className="vl-api-fetched-empty">没有匹配「{modelSearch}」的模型</div>
                )}
              </div>
            </div>
          )}

          <div className="vl-rule-input-row">
            <input
              type="text"
              className="text-input"
              style={{ fontFamily: "var(--mono)" }}
              aria-label="手动添加模型 ID"
              placeholder="手动添加模型 ID（支持逗号分隔批量添加）"
              value={manualModelInput}
              onChange={(e) => setManualModelInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleAddManualModels();
                }
              }}
            />
            <button
              type="button"
              className="vl-modal-pill-btn"
              disabled={!manualModelInput.trim()}
              onClick={handleAddManualModels}
            >
              <Plus size={13} />
              <span>添加</span>
            </button>
          </div>
        </div>

        {/* Progressive Disclosure: Advanced Connection Settings */}
        <details
          className="vl-settings-disclosure vl-api-advanced"
          open={advancedOpen}
          onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
        >
          <summary>
            <span>高级连接设置</span>
            <small>名称、接口地址、协议、思考强度与请求头</small>
            <ChevronRight size={14} />
          </summary>
          <div className="vl-api-advanced-grid">
            <label className="vl-api-adv-field">
              <span>显示名称</span>
              <input
                className="text-input"
                aria-label="API 显示名称"
                placeholder="例如：DeepSeek / 公司中转"
                value={apiName}
                onChange={(e) => setApiName(e.target.value)}
              />
            </label>
            <label className="vl-api-adv-field">
              <span>接口协议</span>
              <select
                className="text-input"
                aria-label="API 协议"
                value={apiProtocol}
                onChange={(e) => setApiProtocol(e.target.value as ApiProtocol)}
              >
                <option value="openai-compatible">
                  OpenAI 兼容（DeepSeek / Qwen / OpenRouter / Ollama）
                </option>
                <option value="gemini">Google Gemini API</option>
              </select>
            </label>
            <label className="vl-api-adv-field is-full">
              <span>API Base URL</span>
              <input
                className="text-input"
                style={{ fontFamily: "var(--mono)" }}
                aria-label="API Base URL"
                placeholder="例如：https://api.deepseek.com/v1（误贴完整路径会自动修正）"
                value={apiBaseUrl}
                onChange={(e) => handleBaseUrlChange(e.target.value)}
                onBlur={handleBaseUrlBlur}
              />
            </label>
            <label className="vl-api-adv-field is-full">
              <span>思考强度预设（可选）</span>
              <input
                className="text-input"
                aria-label="可选思考强度预设"
                placeholder="逗号分隔，例如 low, medium, high；不支持可留空"
                value={apiThoughtText}
                onChange={(e) => setApiThoughtText(e.target.value)}
              />
            </label>
            <label className="vl-api-adv-field is-full">
              <span>自定义 HTTP 请求头（可选）</span>
              <textarea
                className="sched-textarea"
                rows={2}
                aria-label="自定义 HTTP 请求头"
                placeholder="每行一项，例如 HTTP-Referer: https://veloom.local"
                value={apiHeadersText}
                onChange={(e) => setApiHeadersText(e.target.value)}
              />
            </label>
          </div>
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

      <div className="vl-api-inline-footer">
        <label
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            marginRight: "auto",
            fontSize: "var(--vl-text-xs)",
            color: "var(--vl-ink-2)",
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            checked={setAsDefaultChat}
            onChange={(e) => setSetAsDefaultChat(e.target.checked)}
          />
          <span>设为默认主对话引擎</span>
        </label>
        <button type="button" className="vl-modal-text-btn" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="vl-modal-pill-btn is-concentric"
          disabled={!!credentialIssue || testingDraft || !apiBaseUrl.trim() || selectedModels.length === 0}
          onClick={() => void handleTestDraftApi()}
        >
          {testingDraft ? <Loader2 size={13} className="spin" /> : <Activity size={13} />}
          <span>{testingDraft ? "测试中…" : "测试连通性"}</span>
        </button>
        <button
          className="vl-modal-pill-btn is-primary is-concentric"
          type="submit"
          disabled={!!credentialIssue || saving || !apiBaseUrl.trim() || selectedModels.length === 0}
        >
          {saving ? "保存中…" : editingApiId ? "保存修改" : "保存并启用"}
        </button>
      </div>
    </form>
  );
}
