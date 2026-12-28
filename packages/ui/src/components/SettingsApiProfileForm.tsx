import { isChatCandidate } from "@veloom/shared/ApiChatModels.js";
import {
  assertAllowedApiProfile,
  getBlockedClaudePolicyReason,
  isBlockedApiBaseUrl,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import { apiCredentialIssue } from "@veloom/shared/CoreTypes.js";
import type { I18nKey } from "@veloom/shared/I18n.js";
import type { ApiProtocol, ApiProviderProfile, ApiTestResult } from "@veloom/shared/Types.js";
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
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import {
  API_VENDOR_CATALOG,
  API_VENDOR_GROUPS,
  type ApiVendorPreset,
  detectProtocolFromUrl,
  findVendorPresetByBaseUrl,
  sanitizeDraftBaseUrl,
} from "./ApiProviderCatalog.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";

const MASKED_SECRET = "••••••••";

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

function uniqueNonEmpty(items: string[]): string[] {
  return Array.from(new Set(items.map((s) => s.trim()).filter(Boolean)));
}

function protocolLabel(protocol: ApiProtocol, t: (key: I18nKey) => string): string {
  if (protocol === "gemini") return "Google Gemini";
  return t("sp.api.protocolOpenAiCompat");
}

export function allocateUniqueApiProfileId(baseId: string, existingIds: Iterable<string>): string {
  const used = new Set<string>();
  for (const raw of existingIds) {
    const normalized = raw.trim().toLowerCase().replace(/^api:/, "");
    if (normalized) used.add(normalized);
  }
  const base =
    baseId
      .trim()
      .toLowerCase()
      .replace(/^api:/, "")
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || `custom-${Date.now().toString(36).slice(-4)}`;
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

export interface SettingsApiProfileFormProps {
  initialProfile: ApiProviderProfile | null;
  initialPreset?: ApiVendorPreset | null;
  existingProfileIds?: readonly string[];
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
  existingProfileIds,
  keychainEncrypted,
  suggestSetAsDefault = false,
  onCancel,
  onSaved,
  onNotice,
}: SettingsApiProfileFormProps) {
  const { t } = useT();
  const matchedPreset = initialProfile
    ? (findVendorPresetByBaseUrl(initialProfile.baseUrl) ?? null)
    : initialPreset;

  const [step, setStep] = useState<"pick" | "configure">(
    initialProfile || initialPreset ? "configure" : "pick"
  );
  const [vendorSearch, setVendorSearch] = useState("");
  const [activePreset, setActivePreset] = useState<ApiVendorPreset | null>(matchedPreset);

  const [editingApiId] = useState<string | null>(initialProfile?.id ?? null);
  const [loadedExistingIds, setLoadedExistingIds] = useState<string[]>([]);
  useEffect(() => {
    if (editingApiId || typeof window.veloom?.providers?.listApiProfiles !== "function") return;
    let active = true;
    void window.veloom.providers
      .listApiProfiles()
      .then((list) => {
        if (active && Array.isArray(list)) setLoadedExistingIds(list.map((p) => p.id));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [editingApiId]);
  const [apiName, setApiName] = useState(initialProfile?.name ?? initialPreset?.name ?? "");
  const [apiProtocol, setApiProtocol] = useState<ApiProtocol>(
    initialProfile?.protocol ?? initialPreset?.protocol ?? "openai-compatible"
  );
  const [apiBaseUrl, setApiBaseUrl] = useState(initialProfile?.baseUrl ?? initialPreset?.baseUrl ?? "");
  const [urlHint, setUrlHint] = useState<string | null>(null);
  const initialStoredApiKey = initialProfile?.apiKey?.trim() ?? "";
  const hasStoredApiKey = Boolean(initialStoredApiKey && !initialProfile?.credentialsUnavailable);
  const [apiKeyTouched, setApiKeyTouched] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const effectiveApiKey = apiKeyTouched ? apiKey.trim() : initialStoredApiKey;

  const initialModels = uniqueNonEmpty(
    initialProfile
      ? [...initialProfile.models, ...(initialProfile.defaultModel ? [initialProfile.defaultModel] : [])]
      : (initialPreset?.models ?? [])
  );
  const [selectedModels, setSelectedModels] = useState<string[]>(initialModels);
  const [chosenModel, setDefaultModel] = useState<string>(
    initialProfile?.defaultModel || initialModels[0] || ""
  );
  const preferred = (models: string[], base = apiBaseUrl) =>
    models.find((id) => isChatCandidate(base, id)) ?? "";
  const defaultModel =
    chosenModel && selectedModels.includes(chosenModel) && isChatCandidate(apiBaseUrl, chosenModel)
      ? chosenModel
      : preferred(selectedModels);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [modelSearch, setModelSearch] = useState("");
  const [manualModelInput, setManualModelInput] = useState("");

  const [apiThoughtText, setApiThoughtText] = useState(
    initialProfile
      ? (initialProfile.thoughtLevels ?? []).join(", ")
      : (initialPreset?.thoughtLevels ?? []).join(", ")
  );
  const [storedHeaders, setStoredHeaders] = useState<Record<string, string>>(() => {
    if (!initialProfile?.headers) return {};
    return Object.fromEntries(Object.entries(initialProfile.headers).filter(([, value]) => Boolean(value)));
  });
  const [apiHeadersText, setApiHeadersText] = useState("");
  const mergedHeaders = useMemo(() => {
    const parsed = parseKeyValueLines(apiHeadersText, ":");
    const combined: Record<string, string> = { ...storedHeaders, ...(parsed ?? {}) };
    return Object.keys(combined).length > 0 ? combined : undefined;
  }, [storedHeaders, apiHeadersText]);
  const credentialIssue = apiCredentialIssue(initialProfile, {
    apiKey: effectiveApiKey,
    headers: mergedHeaders,
  });
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(
    Boolean(
      initialPreset?.isCustom ||
        (initialProfile && !matchedPreset) ||
        (initialProfile?.credentialsUnavailable && initialProfile?.requiredHeaders?.length)
    )
  );

  const [fetchingApiModels, setFetchingApiModels] = useState(false);
  const [testingDraft, setTestingDraft] = useState(false);
  const [saving, setSaving] = useState(false);
  const [setAsDefaultChat, setSetAsDefaultChat] = useState<boolean>(() =>
    Boolean(!initialProfile && suggestSetAsDefault)
  );
  const [draftApiTestResult, setDraftApiTestResult] = useState<ApiTestResult | null>(null);
  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const testSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function invalidateAsyncDraftChecks() {
    fetchSeqRef.current += 1;
    testSeqRef.current += 1;
    setFetchingApiModels(false);
    setTestingDraft(false);
  }

  const vendorQuery = vendorSearch.trim().toLowerCase();
  const filteredGroups = API_VENDOR_GROUPS.map((group) => ({
    ...group,
    items: API_VENDOR_CATALOG.filter((item) => {
      if (item.group !== group.id) return false;
      if (!vendorQuery) return true;
      return [item.label, item.name, item.description, item.baseUrl, item.keywords ?? "", ...item.models]
        .join(" ")
        .toLowerCase()
        .includes(vendorQuery);
    }),
  })).filter((g) => g.items.length > 0);

  const filteredFetchedModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    return fetchedModels.filter((m) => isChatCandidate(apiBaseUrl, m) && m.toLowerCase().includes(q));
  }, [apiBaseUrl, fetchedModels, modelSearch]);

  function selectVendorPreset(preset: ApiVendorPreset) {
    invalidateAsyncDraftChecks();
    setActivePreset(preset);
    setApiName(preset.name);
    setApiProtocol(preset.protocol);
    setApiBaseUrl(preset.baseUrl);
    setUrlHint(null);
    setApiKey("");
    setApiKeyTouched(false);
    setShowApiKey(false);
    setApiHeadersText("");
    setStoredHeaders({});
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
    invalidateAsyncDraftChecks();
    setApiBaseUrl(nextRaw);
    setUrlHint(null);
    if (isBlockedApiBaseUrl(nextRaw)) {
      setUrlHint(getBlockedClaudePolicyReason());
      return;
    }
    const detected = detectProtocolFromUrl(nextRaw);
    if (detected && activePreset?.isCustom && detected !== apiProtocol) {
      setApiProtocol(detected);
      setUrlHint(t("sp.api.autoDetectedProtocol", { protocol: protocolLabel(detected, t) }));
    }
  }

  function handleBaseUrlBlur() {
    const res = sanitizeDraftBaseUrl(apiBaseUrl, apiProtocol);
    if (res.stripped && res.url && res.url !== apiBaseUrl.trim()) {
      setApiBaseUrl(res.url);
      setUrlHint(t("sp.api.strippedUrlSuffix", { suffix: res.stripped }));
    }
  }

  function toggleModelSelection(modelId: string) {
    if (selectedModels.includes(modelId)) {
      const next = selectedModels.filter((m) => m !== modelId);
      setSelectedModels(next);
      if (chosenModel === modelId || defaultModel === modelId) {
        setDefaultModel(preferred(next));
      }
      return;
    }
    const next = [...selectedModels, modelId];
    setSelectedModels(next);
    if (!defaultModel && isChatCandidate(apiBaseUrl, modelId)) {
      setDefaultModel(modelId);
    }
  }

  function handleAddManualModels() {
    const incoming = uniqueNonEmpty(manualModelInput.split(/[\n,]+/));
    if (incoming.length === 0) return;
    const blocked = incoming.filter((id) => isBlockedModelId(id));
    const allowed = incoming.filter((id) => !isBlockedModelId(id) && isChatCandidate(apiBaseUrl, id));
    if (allowed.length + blocked.length < incoming.length) onNotice(t("sp.api.notChat"));
    if (blocked.length > 0) {
      onNotice(getBlockedClaudePolicyReason());
    }
    if (allowed.length === 0) return;
    const next = uniqueNonEmpty([...selectedModels, ...allowed]);
    setSelectedModels(next);
    if (!defaultModel) setDefaultModel(preferred(next));
    setManualModelInput("");
  }

  function buildDraftApiProfile(overrideExistingIds?: readonly string[]): ApiProviderProfile {
    const cleanUrl = sanitizeDraftBaseUrl(apiBaseUrl, apiProtocol).url;
    const orderedModels = uniqueNonEmpty([...(defaultModel ? [defaultModel] : []), ...selectedModels]);
    const effectiveDefault =
      defaultModel && orderedModels.includes(defaultModel) ? defaultModel : (orderedModels[0] ?? "");
    const thoughtLevels = uniqueNonEmpty(apiThoughtText.split(/[\n,]+/));
    const displayName = apiName.trim() || activePreset?.label || t("sp.api.customApiFallback");
    const knownExistingIds = overrideExistingIds ?? [...(existingProfileIds ?? []), ...loadedExistingIds];
    const slug = editingApiId || allocateUniqueApiProfileId(displayName, knownExistingIds);
    return {
      id: slug,
      name: displayName,
      protocol: apiProtocol,
      baseUrl: cleanUrl,
      apiKey: effectiveApiKey,
      defaultModel: effectiveDefault,
      models: orderedModels,
      thoughtLevels: thoughtLevels.length > 0 ? thoughtLevels : undefined,
      headers: mergedHeaders,
      enabled: initialProfile ? initialProfile.enabled : true,
    };
  }

  async function handleFetchDraftModels() {
    const sanitized = sanitizeDraftBaseUrl(apiBaseUrl, apiProtocol);
    const targetUrl = sanitized.url;
    if (!targetUrl) {
      setAdvancedOpen(true);
      onNotice(t("sp.api.fillBaseUrlAdvanced"));
      return;
    }
    if (isBlockedApiBaseUrl(targetUrl)) {
      setAdvancedOpen(true);
      onNotice(getBlockedClaudePolicyReason());
      return;
    }
    if (sanitized.stripped && targetUrl !== apiBaseUrl.trim()) {
      setApiBaseUrl(targetUrl);
      setUrlHint(t("sp.api.strippedUrlSuffix", { suffix: sanitized.stripped }));
    }
    const seq = ++fetchSeqRef.current;
    setFetchingApiModels(true);
    onNotice(null);
    try {
      const res = await window.veloom.providers.fetchApiModels({
        protocol: apiProtocol,
        baseUrl: targetUrl,
        apiKey: effectiveApiKey,
        headers: mergedHeaders,
      });
      if (!mountedRef.current || seq !== fetchSeqRef.current) return;
      if (res.ok && res.models.length > 0) {
        const effectiveUrl = res.normalizedBaseUrl || targetUrl;
        if (res.normalizedBaseUrl && res.normalizedBaseUrl !== targetUrl) {
          setApiBaseUrl(res.normalizedBaseUrl);
          setUrlHint(t("sp.api.normalizedBaseUrl", { url: res.normalizedBaseUrl }));
        }
        setFetchedModels(res.models);
        setModelSearch("");
        if (selectedModels.length === 0) {
          const chatEligible = res.models.filter((m) => isChatCandidate(effectiveUrl, m));
          const starter = chatEligible.slice(0, Math.min(6, chatEligible.length));
          if (starter.length > 0) {
            setSelectedModels(starter);
            if (!defaultModel) setDefaultModel(starter[0]);
          }
        }
        onNotice(t("sp.api.fetchedModelsNotice", { count: res.models.length }));
      } else {
        onNotice(
          t("sp.api.fetchModelsFailed", {
            error: res.error || t("sp.api.fetchModelsEmptyFallback"),
          })
        );
      }
    } catch (err) {
      if (mountedRef.current && seq === fetchSeqRef.current) {
        onNotice(t("sp.api.fetchModelsFailed", { error: formatIpcError(err, t("error.networkOrKey")) }));
      }
    } finally {
      if (mountedRef.current && seq === fetchSeqRef.current) setFetchingApiModels(false);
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
    const seq = ++testSeqRef.current;
    setTestingDraft(true);
    setDraftApiTestResult(null);
    try {
      const res = await window.veloom.providers.testApiProfile(draft);
      if (mountedRef.current && seq === testSeqRef.current) setDraftApiTestResult(res);
    } catch (err) {
      if (mountedRef.current && seq === testSeqRef.current) {
        setDraftApiTestResult({
          ok: false,
          latencyMs: 0,
          error: formatIpcError(err, t("error.networkOrKey")),
        });
      }
    } finally {
      if (mountedRef.current && seq === testSeqRef.current) setTestingDraft(false);
    }
  }

  async function handleSaveApiProfile(e: React.FormEvent) {
    e.preventDefault();
    if (saving || credentialIssue) return;
    const initialDraft = buildDraftApiProfile();
    if (!initialDraft.baseUrl) {
      setAdvancedOpen(true);
      onNotice(t("sp.api.fillBaseUrl"));
      return;
    }
    if (initialDraft.models.length === 0 || !defaultModel) {
      onNotice(initialDraft.models.length > 0 ? t("sp.api.notChat") : t("sp.api.requireOneModel"));
      return;
    }
    try {
      assertAllowedApiProfile(initialDraft);
    } catch (error) {
      setAdvancedOpen(true);
      onNotice(error instanceof Error ? error.message : String(error));
      return;
    }
    setSaving(true);
    try {
      let draft = initialDraft;
      if (!editingApiId && typeof window.veloom?.providers?.listApiProfiles === "function") {
        const latest = await window.veloom.providers.listApiProfiles().catch(() => null);
        if (Array.isArray(latest)) {
          const mergedIds = [...(existingProfileIds ?? []), ...latest.map((p) => p.id)];
          draft = buildDraftApiProfile(mergedIds);
        }
      }
      const updated = await window.veloom.providers.upsertApiProfile(draft);
      const persisted = updated.find((p) => p.id === draft.id) ?? draft;
      await onSaved(updated, persisted.name, persisted, setAsDefaultChat);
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
            <span>{t("sp.common.backToList")}</span>
          </button>
          <span className="vl-api-inline-title">{t("sp.api.pickVendorTitle")}</span>
          <div className="vl-api-search-pill">
            <Search size={13} />
            <input
              type="search"
              aria-label={t("sp.api.searchVendorAria")}
              placeholder={t("sp.api.searchVendorPlaceholder")}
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
            <div className="vl-cli-empty-channels">{t("sp.api.noMatchingVendor")}</div>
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
          <span>{editingApiId ? t("sp.common.backToList") : t("sp.api.changeVendor")}</span>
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
            {editingApiId
              ? t("sp.api.editTitle", { name: apiName || editingApiId })
              : activePreset?.label || t("sp.api.customServiceTitle")}
          </strong>
          <span className="vl-api-proto-pill">{protocolLabel(apiProtocol, t)}</span>
        </div>
        {keychainEncrypted && (
          <span className="pill-tag" title={t("sp.api.keychainTooltip")}>
            <ShieldCheck size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
            {t("sp.api.keychainBadge")}
          </span>
        )}
      </div>

      <div className="vl-settings-list">
        {/* Core Row 1: API Key + Fetch Models */}
        <div className="vl-settings-row vl-api-form-col">
          <div className="vl-api-field-head">
            <label className="vl-setting-label" htmlFor="vl-api-key-input">
              API Key{!requiresKey && <small className="vl-api-opt-tag">{t("sp.api.localNoKey")}</small>}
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
              autoComplete="off"
              spellCheck={false}
              type={showApiKey && apiKeyTouched ? "text" : "password"}
              placeholder={
                hasStoredApiKey && !apiKeyTouched
                  ? t("settings.secret.configuredKeepHint")
                  : activePreset?.apiKeyHint ||
                    (requiresKey ? t("sp.api.keyPlaceholderRequired") : t("sp.api.keyPlaceholderOptional"))
              }
              value={apiKey}
              onChange={(e) => {
                setApiKeyTouched(true);
                setApiKey(e.target.value);
              }}
            />
            {(!hasStoredApiKey || apiKeyTouched) && (
              <button
                type="button"
                className="vl-modal-pill-btn is-icon"
                data-tooltip={showApiKey ? t("sp.api.hideKey") : t("sp.api.showKey")}
                aria-label={showApiKey ? t("sp.api.hideKey") : t("sp.api.showKey")}
                onClick={() => setShowApiKey((v) => !v)}
              >
                {showApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
            )}
            <button
              type="button"
              className="vl-modal-pill-btn"
              disabled={!!credentialIssue || fetchingApiModels || !apiBaseUrl.trim()}
              onClick={() => void handleFetchDraftModels()}
            >
              {fetchingApiModels ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
              <span>{fetchingApiModels ? t("sp.api.fetchingModels") : t("sp.api.fetchModels")}</span>
            </button>
          </div>
          {credentialIssue && <p role="status">{credentialIssue}</p>}
          {urlHint && <p className="vl-api-url-hint">{urlHint}</p>}
        </div>

        {/* Core Row 2: Selected Models + ★ Default + Searchable Checklist + Manual Add */}
        <div className="vl-settings-row vl-api-form-col">
          <div className="vl-api-field-head">
            <div className="vl-setting-label">
              {t("sp.api.enabledModelsLabel", { count: selectedModels.length })}
            </div>
            <span className="vl-api-field-tip">{t("sp.api.starToSetDefaultHint")}</span>
          </div>

          {selectedModels.length > 0 && !defaultModel && <p role="status">{t("sp.api.notChat")}</p>}
          <div className="vl-api-selected-chips" aria-label={t("sp.api.enabledModelsAria")}>
            {selectedModels.length === 0 ? (
              <span className="vl-rule-empty">{t("sp.api.noModelsSelected")}</span>
            ) : (
              selectedModels.map((modelId) => {
                const isDefault = defaultModel === modelId;
                return (
                  <span key={modelId} className={`vl-api-model-chip${isDefault ? " is-default" : ""}`}>
                    <button
                      type="button"
                      className={`vl-api-model-star${isDefault ? " is-active" : ""}`}
                      data-tooltip={
                        isDefault
                          ? t("sp.api.currentDefaultModel")
                          : t("sp.api.setDefaultModel", { model: modelId })
                      }
                      aria-label={
                        isDefault
                          ? t("sp.api.isDefaultModelAria", { model: modelId })
                          : t("sp.api.setDefaultModel", { model: modelId })
                      }
                      disabled={!isChatCandidate(apiBaseUrl, modelId)}
                      onClick={() => setDefaultModel(modelId)}
                    >
                      <Star size={11} fill={isDefault ? "currentColor" : "none"} />
                    </button>
                    <code>{modelId}</code>
                    <button
                      type="button"
                      className="vl-rule-chip-rm"
                      data-tooltip={t("sp.api.removeModel", { model: modelId })}
                      aria-label={t("sp.api.removeModel", { model: modelId })}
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
                    aria-label={t("sp.api.filterFetchedModelsAria")}
                    placeholder={t("sp.api.searchAvailableModelsPlaceholder", {
                      count: fetchedModels.length,
                    })}
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                  />
                </div>
                <button
                  type="button"
                  className="vl-modal-text-btn"
                  onClick={() => {
                    const toAdd = filteredFetchedModels.slice(0, 30);
                    const next = uniqueNonEmpty([...selectedModels, ...toAdd]);
                    setSelectedModels(next);
                    if (!defaultModel) setDefaultModel(preferred(next));
                  }}
                >
                  {filteredFetchedModels.length > 30 ? t("sp.api.selectFirst30") : t("sp.api.selectAllShown")}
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
                    {t("sp.api.clearSelected")}
                  </button>
                )}
              </div>
              <div
                className="vl-api-fetched-list"
                role="listbox"
                aria-label={t("sp.api.fetchedModelsListAria")}
              >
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
                  <div className="vl-api-fetched-empty">
                    {t("sp.api.noMatchingModel", { query: modelSearch })}
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="vl-rule-input-row">
            <input
              type="text"
              className="text-input"
              style={{ fontFamily: "var(--mono)" }}
              aria-label={t("sp.api.manualModelAria")}
              placeholder={t("sp.api.manualModelPlaceholder")}
              value={manualModelInput}
              onChange={(e) => setManualModelInput(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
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
              <span>{t("sp.api.add")}</span>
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
            <span>{t("sp.api.advancedSummary")}</span>
            <small>{t("sp.api.advancedSub")}</small>
            <ChevronRight size={14} />
          </summary>
          <div className="vl-api-advanced-grid">
            <label className="vl-api-adv-field">
              <span>{t("sp.api.displayName")}</span>
              <input
                className="text-input"
                aria-label={t("sp.api.displayNameAria")}
                placeholder={t("sp.api.displayNamePlaceholder")}
                value={apiName}
                onChange={(e) => setApiName(e.target.value)}
              />
            </label>
            <label className="vl-api-adv-field">
              <span>{t("sp.api.protocolLabel")}</span>
              <select
                className="text-input"
                aria-label={t("sp.api.protocolAria")}
                value={apiProtocol}
                onChange={(e) => {
                  invalidateAsyncDraftChecks();
                  setApiProtocol(e.target.value as ApiProtocol);
                }}
              >
                <option value="openai-compatible">{t("sp.api.protocolOpenAiOption")}</option>
                <option value="gemini">Google Gemini API</option>
              </select>
            </label>
            <label className="vl-api-adv-field is-full">
              <span>API Base URL</span>
              <input
                className="text-input"
                style={{ fontFamily: "var(--mono)" }}
                aria-label="API Base URL"
                placeholder={t("sp.api.baseUrlPlaceholder")}
                value={apiBaseUrl}
                onChange={(e) => handleBaseUrlChange(e.target.value)}
                onBlur={handleBaseUrlBlur}
              />
            </label>
            <label className="vl-api-adv-field is-full">
              <span>{t("sp.api.thoughtLevelsLabel")}</span>
              <input
                className="text-input"
                aria-label={t("sp.api.thoughtLevelsAria")}
                placeholder={t("sp.api.thoughtLevelsPlaceholder")}
                value={apiThoughtText}
                onChange={(e) => setApiThoughtText(e.target.value)}
              />
            </label>
            <label className="vl-api-adv-field is-full">
              <span>{t("sp.api.customHeadersLabel")}</span>
              {Object.keys(storedHeaders).length > 0 && (
                <div className="vl-rule-tags" aria-label={t("settings.secret.configuredHeadersLabel")}>
                  {Object.keys(storedHeaders).map((headerKey) => (
                    <span key={headerKey} className="vl-rule-chip">
                      <code>
                        {headerKey}: {MASKED_SECRET}
                      </code>
                      <button
                        type="button"
                        className="vl-rule-chip-rm"
                        data-tooltip={t("settings.secret.removeHeaderAria", { name: headerKey })}
                        aria-label={t("settings.secret.removeHeaderAria", { name: headerKey })}
                        onClick={() => {
                          setStoredHeaders((prev) => {
                            const next = { ...prev };
                            delete next[headerKey];
                            return next;
                          });
                        }}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <textarea
                className="sched-textarea"
                rows={2}
                autoComplete="off"
                spellCheck={false}
                aria-label={t("sp.api.customHeadersAria")}
                placeholder={
                  Object.keys(storedHeaders).length > 0
                    ? t("settings.secret.addOrReplaceHeadersPlaceholder")
                    : t("sp.api.customHeadersPlaceholder")
                }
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
                ? t("sp.api.testSuccess", {
                    ms: draftApiTestResult.latencyMs,
                    preview: draftApiTestResult.replyPreview ?? "",
                  })
                : t("sp.common.connFailed", {
                    ms: draftApiTestResult.latencyMs,
                    error: draftApiTestResult.error ?? "",
                  })}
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
          <span>{t("sp.api.setAsDefaultEngine")}</span>
        </label>
        <button type="button" className="vl-modal-text-btn" onClick={onCancel}>
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="vl-modal-pill-btn is-concentric"
          disabled={!!credentialIssue || testingDraft || !apiBaseUrl.trim() || !defaultModel}
          onClick={() => void handleTestDraftApi()}
        >
          {testingDraft ? <Loader2 size={13} className="spin" /> : <Activity size={13} />}
          <span>{testingDraft ? t("sp.api.testing") : t("sp.common.testConnection")}</span>
        </button>
        <button
          className="vl-modal-pill-btn is-primary is-concentric"
          type="submit"
          disabled={!!credentialIssue || saving || !apiBaseUrl.trim() || !defaultModel}
        >
          {saving ? t("sp.api.saving") : editingApiId ? t("sp.api.saveChanges") : t("sp.api.saveAndEnable")}
        </button>
      </div>
    </form>
  );
}
