import { useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import { ArrowRight, ArrowUpRight, Loader2, RefreshCw } from "lucide-react";
import type {
  ApiProviderProfile,
  AppPreferences,
  AppPreferencesPatch,
  ProviderId,
  ProviderInfo,
} from "@veloom/shared";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { API_VENDOR_CATALOG } from "./ApiProviderCatalog.js";
import { DEFER_ORGANIZING, modelChoice, useProviderOptions } from "./CoreSettingsModels.js";
import { VeloomBrandMark } from "./VeloomBrandMark.js";

const QUICK_VENDOR_IDS = ["deepseek", "openai", "gemini", "ollama"] as const;
const CLI_PROBE_TARGETS = [
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
] as const;

interface OnboardingEngineStepProps {
  active: boolean;
  providers: ProviderInfo[];
  preferences?: AppPreferences;
  onUpdatePreferences?: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onRefreshProviders?: () => Promise<void>;
  onOpenSettingsProviders: () => void;
  onSavingChange?: (saving: boolean) => void;
  onClose: () => void;
}

export function OnboardingEngineStep({
  active,
  providers,
  preferences,
  onUpdatePreferences,
  onRefreshProviders,
  onOpenSettingsProviders,
  onSavingChange,
  onClose,
}: OnboardingEngineStepProps) {
  const { t } = useT();
  const veloom = useVeloomClient();
  const [showInlineApi, setShowInlineApi] = useState(false);
  const [selectedVendorId, setSelectedVendorId] = useState<string>("deepseek");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [connectingApi, setConnectingApi] = useState(false);
  const [probingCli, setProbingCli] = useState(false);
  const [inlineApiNotice, setInlineApiNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [savingChoice, setSavingChoice] = useState(false);
  const [choiceError, setChoiceError] = useState("");
  const dedicated = preferences?.loomBackgroundProviderId;
  const shareEngineWithLoomi = !dedicated && !preferences?.loomBackgroundDeferred;

  const visibleProviders = useMemo(() => providers.filter((p) => !p.hidden), [providers]);
  const readyProviders = useMemo(() => visibleProviders.filter((p) => p.ready), [visibleProviders]);
  const selectedProviderId = preferences?.defaultProviderId;
  const organizer = visibleProviders.find(
    (p) => p.id === (shareEngineWithLoomi ? selectedProviderId : dedicated)
  );
  const config = useProviderOptions(active ? organizer : undefined)?.config;
  const model = shareEngineWithLoomi ? preferences?.defaultModelId : preferences?.loomBackgroundModelId;
  const defaultModel =
    (organizer?.kind === "api" && organizer.cliVersion) || config?.currentModelId || "引擎默认模型";
  const summary = organizer?.ready
    ? organizer.label + " · " + (model || defaultModel)
    : dedicated || (selectedProviderId && shareEngineWithLoomi)
      ? "所选引擎不可用，整理已暂停"
      : "选择整理模型前，依赖模型的整理将暂停";

  async function choose(patch: AppPreferencesPatch) {
    setChoiceError("");
    setSavingChoice(true);
    onSavingChange?.(true);
    try {
      await onUpdatePreferences?.(patch);
    } catch (error) {
      setChoiceError(formatIpcError(error, "保存模型选择失败"));
    } finally {
      setSavingChoice(false);
      onSavingChange?.(false);
    }
  }

  const quickVendors = useMemo(
    () =>
      QUICK_VENDOR_IDS.map((id) => API_VENDOR_CATALOG.find((v) => v.id === id)).filter(
        (v): v is NonNullable<typeof v> => Boolean(v)
      ),
    []
  );
  const activeVendor = quickVendors.find((v) => v.id === selectedVendorId) ?? quickVendors[0];

  const step1Providers = useMemo(() => {
    const selected = readyProviders.find((p) => p.id === selectedProviderId);
    const ready = readyProviders.slice(0, 3);
    if (selected && !ready.includes(selected)) ready[2] = selected;
    if (ready.length >= 3) return ready;
    const pendingCli = visibleProviders
      .filter((p) => p.kind !== "api" && !p.ready && p.cliInstalled)
      .slice(0, 3 - ready.length);
    return [...ready, ...pendingCli];
  }, [readyProviders, visibleProviders, selectedProviderId]);

  const supplementalClis = useMemo(() => {
    if (step1Providers.length >= 3) return [];
    const shownIds = new Set(step1Providers.map((p) => p.id));
    return CLI_PROBE_TARGETS.filter((t) => !shownIds.has(t.id)).slice(0, 3 - step1Providers.length);
  }, [step1Providers]);

  const showingReadyEngines = readyProviders.length > 0 && !showInlineApi;

  async function handleConnectInlineApi() {
    if (!activeVendor || connectingApi) return;
    const isOllama = activeVendor.id === "ollama";
    const rawValue = apiKeyDraft.trim();
    if (!isOllama && !rawValue) {
      setInlineApiNotice({ ok: false, text: "请先粘贴你的 API Key" });
      return;
    }
    setConnectingApi(true);
    onSavingChange?.(true);
    setInlineApiNotice(null);
    try {
      const profile: ApiProviderProfile = {
        id: activeVendor.id,
        name: activeVendor.name,
        protocol: activeVendor.protocol,
        baseUrl: isOllama && rawValue ? rawValue : activeVendor.baseUrl,
        apiKey: isOllama ? "" : rawValue,
        defaultModel: activeVendor.models[0] ?? "",
        models: [...activeVendor.models],
        thoughtLevels: activeVendor.thoughtLevels,
        enabled: true,
      };
      if (typeof veloom.providers?.testApiProfile === "function") {
        const tested = await veloom.providers.testApiProfile(profile);
        if (!tested.ok) {
          setInlineApiNotice({ ok: false, text: tested.error || "连接校验失败，请检查密钥或网络" });
          return;
        }
      }
      await veloom.providers.upsertApiProfile(profile);
      await onRefreshProviders?.();
      await onUpdatePreferences?.({
        defaultProviderId: `api:${profile.id}` as ProviderId,
        defaultModelId: profile.defaultModel || null,
        defaultThoughtLevel: null,
      });
      setApiKeyDraft("");
      setShowInlineApi(false);
      setInlineApiNotice({ ok: true, text: `已连通 ${profile.name} 并设为默认引擎` });
    } catch (err) {
      setInlineApiNotice({ ok: false, text: formatIpcError(err, "连接模型服务失败") });
    } finally {
      setConnectingApi(false);
      onSavingChange?.(false);
    }
  }

  async function handleProbeCli() {
    if (probingCli || !onRefreshProviders) return;
    setProbingCli(true);
    setInlineApiNotice(null);
    try {
      await onRefreshProviders();
    } finally {
      setProbingCli(false);
    }
  }

  return (
    <>
      <div className="vl-onboarding-hero">
        <div className="vl-onboarding-brand-badge" aria-hidden="true">
          <VeloomBrandMark size={24} />
        </div>
        <div className="vl-onboarding-head">
          {active ? (
            <>
              <Dialog.Title className="vl-onboarding-title">{t("onboarding.welcomeTitle")}</Dialog.Title>
              <Dialog.Description className="vl-onboarding-desc">
                {t("onboarding.welcomeDesc")}
              </Dialog.Description>
            </>
          ) : (
            <>
              <h2 className="vl-onboarding-title">{t("onboarding.welcomeTitle")}</h2>
              <p className="vl-onboarding-desc">{t("onboarding.welcomeDesc")}</p>
            </>
          )}
        </div>
      </div>

      {showingReadyEngines ? (
        <>
          <div className="vl-onboarding-group">
            <div className="vl-onboarding-subhead">
              <span>{t("onboarding.readyEnginesCount", { count: readyProviders.length })}</span>
              <div className="vl-onboarding-subhead-actions">
                <button
                  type="button"
                  className="vl-modal-text-btn"
                  onClick={() => {
                    setInlineApiNotice(null);
                    setShowInlineApi(true);
                  }}
                >
                  <span>{t("onboarding.addDirectApi")}</span>
                  <ArrowRight size={12} />
                </button>
                <button
                  type="button"
                  className="vl-modal-text-btn"
                  onClick={() => {
                    onClose();
                    onOpenSettingsProviders();
                  }}
                >
                  <span>{t("onboarding.allChannels")}</span>
                  <ArrowUpRight size={12} />
                </button>
              </div>
            </div>
            {step1Providers.map((p) => {
              const isSelected = p.ready && p.id === selectedProviderId;
              return p.ready ? (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  className={`vl-onboarding-row is-compact is-selectable${isSelected ? " is-selected" : ""}`}
                  disabled={savingChoice}
                  onClick={() =>
                    void choose({
                      defaultProviderId: p.id,
                      defaultModelId: isSelected ? preferences?.defaultModelId : null,
                      defaultThoughtLevel: isSelected ? preferences?.defaultThoughtLevel : null,
                    })
                  }
                >
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title vl-onboarding-title-inline">
                      <span>{p.label}</span>
                      <span className="vl-onboarding-badge-ok">{t("common.ready")}</span>
                    </div>
                    <p className="vl-onboarding-row-sub">
                      {p.kind === "api"
                        ? t("onboarding.apiStoredInKeychain")
                        : t("onboarding.cliReady", { vendor: p.vendor })}
                    </p>
                  </div>
                  <span className={`vl-onboarding-radio${isSelected ? " is-checked" : ""}`} />
                </button>
              ) : (
                <div key={p.id} className="vl-onboarding-row is-compact is-disabled">
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title vl-onboarding-title-inline">
                      <span>{p.label}</span>
                      <span className="vl-onboarding-badge-muted">待登录</span>
                    </div>
                    <p className="vl-onboarding-row-sub">检测到本机二进制，稍后在设置中登录授权即可启用</p>
                  </div>
                </div>
              );
            })}
            {supplementalClis.map((cli) => (
              <div key={cli.id} className="vl-onboarding-row is-compact is-disabled">
                <div className="vl-onboarding-row-copy">
                  <div className="vl-onboarding-row-title vl-onboarding-title-inline">
                    <span>{cli.label}</span>
                    <span className="vl-onboarding-badge-muted">未检测到</span>
                  </div>
                  <p className="vl-onboarding-row-sub">本机安装并登录后即可自动接入，免填 API Key</p>
                </div>
              </div>
            ))}
          </div>

          <div className="vl-onboarding-group">
            <div className="vl-onboarding-row is-compact">
              <div className="vl-onboarding-row-copy">
                <div className="vl-onboarding-row-title">同时用于 Loomi 主动整理</div>
                <p className="vl-onboarding-row-sub">{summary}</p>
              </div>
              <Switch.Root
                className="vl-switch"
                aria-label="同时用于 Loomi 主动整理"
                checked={shareEngineWithLoomi}
                disabled={savingChoice}
                onCheckedChange={(checked) =>
                  void choose(modelChoice("organize", "provider", checked ? "" : DEFER_ORGANIZING))
                }
              >
                <Switch.Thumb className="vl-switch-thumb" />
              </Switch.Root>
            </div>
            {!shareEngineWithLoomi && (
              <div className="vl-onboarding-row is-compact">
                <select
                  className="vl-onboarding-input"
                  aria-label="Loomi 整理引擎"
                  value={dedicated || DEFER_ORGANIZING}
                  disabled={savingChoice}
                  onChange={(e) => void choose(modelChoice("organize", "provider", e.target.value))}
                >
                  <option value={DEFER_ORGANIZING}>稍后配置 · 暂停整理</option>
                  {dedicated && !organizer?.ready && (
                    <option disabled value={dedicated}>
                      {organizer?.label || dedicated} · 不可用
                    </option>
                  )}
                  {readyProviders.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
                {dedicated && (
                  <select
                    className="vl-onboarding-input"
                    aria-label="Loomi 整理模型"
                    value={model || ""}
                    disabled={savingChoice || !config?.models.length}
                    onChange={(e) => void choose(modelChoice("organize", "model", e.target.value))}
                  >
                    <option value="">默认 · {defaultModel}</option>
                    {model && !config?.models.some((m) => m.value === model) && (
                      <option value={model}>{model}</option>
                    )}
                    {config?.models.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
            {choiceError && (
              <p role="alert" className="vl-onboarding-inline-msg is-err">
                {choiceError}
              </p>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="vl-onboarding-group vl-onboarding-api-card">
            <div className="vl-onboarding-api-head">
              <span className="vl-onboarding-api-title">直连你的 API Key（页内直接完成）</span>
              <div className="vl-onboarding-subhead-actions">
                {readyProviders.length > 0 ? (
                  <button type="button" className="vl-modal-text-btn" onClick={() => setShowInlineApi(false)}>
                    返回已就绪引擎
                  </button>
                ) : (
                  <span className="vl-onboarding-caption">密钥仅加密存本机钥匙串</span>
                )}
              </div>
            </div>

            <div className="vl-onboarding-vendor-chips" role="tablist" aria-label="选择 API 厂商">
              {quickVendors.map((vendor) => (
                <button
                  key={vendor.id}
                  type="button"
                  role="tab"
                  aria-selected={selectedVendorId === vendor.id}
                  className={`vl-onboarding-chip${selectedVendorId === vendor.id ? " is-active" : ""}`}
                  onClick={() => {
                    setSelectedVendorId(vendor.id);
                    setApiKeyDraft("");
                    setInlineApiNotice(null);
                  }}
                >
                  {vendor.id === "ollama" ? "Ollama 本地" : vendor.label}
                </button>
              ))}
            </div>

            <div className="vl-onboarding-api-input-row">
              <input
                type={activeVendor?.id === "ollama" ? "text" : "password"}
                className="vl-onboarding-input"
                aria-label={activeVendor?.id === "ollama" ? "Ollama 服务地址" : "API Key"}
                placeholder={
                  activeVendor?.id === "ollama"
                    ? "http://127.0.0.1:11434（免密钥）"
                    : activeVendor?.apiKeyHint || "粘贴你的 API Key"
                }
                value={apiKeyDraft}
                disabled={connectingApi}
                onChange={(e) => setApiKeyDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleConnectInlineApi();
                  }
                }}
              />
              <button
                type="button"
                className="vl-modal-pill-btn is-primary vl-onboarding-connect-btn"
                disabled={connectingApi}
                onClick={() => void handleConnectInlineApi()}
              >
                {connectingApi && <Loader2 size={13} className="spin" />}
                <span>{connectingApi ? "验证中…" : "验证并连接"}</span>
              </button>
            </div>

            <div className="vl-onboarding-api-foot">
              {inlineApiNotice ? (
                <span
                  role="status"
                  className={`vl-onboarding-inline-msg${inlineApiNotice.ok ? " is-ok" : " is-err"}`}
                >
                  {inlineApiNotice.text}
                </span>
              ) : (
                <span className="vl-onboarding-caption">
                  {activeVendor
                    ? `默认模型 ${activeVendor.models[0]} · ${activeVendor.description}`
                    : "支持 20+ 主流模型服务商与自定义兼容网关"}
                </span>
              )}
              <button
                type="button"
                className="vl-modal-text-btn"
                onClick={() => {
                  onClose();
                  onOpenSettingsProviders();
                }}
              >
                <span>更多厂商</span>
                <ArrowUpRight size={12} />
              </button>
            </div>
          </div>

          <div className="vl-onboarding-group">
            <div className="vl-onboarding-row is-compact">
              <div className="vl-onboarding-row-copy">
                <div className="vl-onboarding-row-title">或使用本机官方 CLI (ACP)</div>
                <p className="vl-onboarding-row-sub">已登录终端工具可免填 API Key 直接接入</p>
              </div>
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={probingCli || !onRefreshProviders}
                onClick={() => void handleProbeCli()}
              >
                <RefreshCw size={12} className={probingCli ? "spin" : ""} />
                <span>重新探测</span>
              </button>
            </div>
            <div className="vl-onboarding-cli-grid">
              {CLI_PROBE_TARGETS.map((target) => {
                const match = visibleProviders.find((p) => p.id === target.id);
                const stateText = match?.ready
                  ? "已就绪"
                  : match?.authStatus === "needs_login"
                    ? "待登录"
                    : "未检测到";
                return (
                  <div className="vl-onboarding-cli-cell" key={target.id}>
                    <div className="vl-onboarding-cli-head">
                      <span>{target.label}</span>
                      <span
                        className={`vl-onboarding-cli-dot${match?.ready ? " is-ok" : ""}`}
                        aria-hidden="true"
                      />
                    </div>
                    <span className="vl-onboarding-cli-sub">{stateText}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </>
  );
}
