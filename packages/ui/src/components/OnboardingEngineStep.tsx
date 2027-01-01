import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import type {
  ApiProviderProfile,
  AppPreferences,
  AppPreferencesPatch,
  ProviderId,
  ProviderInfo,
} from "@veloom/shared";
import { ArrowRight, ArrowUpRight, Loader2, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { API_VENDOR_CATALOG, sanitizeDraftBaseUrl } from "./ApiProviderCatalog.js";
import { DEFER_ORGANIZING, modelChoice, useProviderOptions } from "./CoreSettingsModels.js";
import { allocateUniqueApiProfileId } from "./SettingsApiProfileForm.js";
import { VeloomBrandMark } from "./VeloomBrandMark.js";

const QUICK_VENDOR_IDS = ["deepseek", "openai", "gemini", "ollama"] as const;
const CLI_PROBE_TARGETS = [
  { id: "codex", label: "Codex" },
  { id: "antigravity", label: "Antigravity" },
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
    (organizer?.kind === "api" && organizer.cliVersion) ||
    config?.currentModelId ||
    t("onboarding.engineDefaultModel");
  const summary = organizer?.ready
    ? organizer.label + " · " + (model || defaultModel)
    : dedicated || (selectedProviderId && shareEngineWithLoomi)
      ? t("onboarding.organizerUnavailable")
      : t("onboarding.organizerDeferred");

  async function choose(patch: AppPreferencesPatch) {
    setChoiceError("");
    setSavingChoice(true);
    onSavingChange?.(true);
    try {
      await onUpdatePreferences?.(patch);
    } catch (error) {
      setChoiceError(formatIpcError(error, t("onboarding.saveModelChoiceErr")));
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
      setInlineApiNotice({ ok: false, text: t("onboarding.pasteApiKeyErr") });
      return;
    }
    setConnectingApi(true);
    onSavingChange?.(true);
    setInlineApiNotice(null);
    try {
      let baseUrl = activeVendor.baseUrl;
      if (isOllama && rawValue) {
        const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawValue) ? rawValue : `http://${rawValue}`;
        let parsed: URL;
        try {
          parsed = new URL(candidate);
        } catch {
          setInlineApiNotice({ ok: false, text: t("error.networkOrKey") });
          return;
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          setInlineApiNotice({ ok: false, text: t("error.networkOrKey") });
          return;
        }
        const sanitized = sanitizeDraftBaseUrl(parsed.href, activeVendor.protocol).url || parsed.href;
        const normalized = new URL(sanitized);
        if (normalized.pathname === "/" && !normalized.search && !normalized.hash) {
          normalized.pathname = "/v1";
        }
        baseUrl = normalized.href.replace(/\/+$/, "");
      }
      const listedProfiles =
        typeof veloom.providers?.listApiProfiles === "function"
          ? await veloom.providers.listApiProfiles().catch(() => [])
          : [];
      const existingIds = new Set<string>(listedProfiles.map((p) => p.id));
      for (const p of providers) {
        if (p.kind === "api") {
          existingIds.add(p.apiProfileId || p.id.replace(/^api:/, ""));
        }
      }
      const uniqueId = allocateUniqueApiProfileId(activeVendor.id, existingIds);
      const suffixMatch = uniqueId !== activeVendor.id ? uniqueId.match(/-(\d+)$/) : null;
      const profileName = suffixMatch ? `${activeVendor.name} (${suffixMatch[1]})` : activeVendor.name;
      let resolvedModels = [...activeVendor.models];
      let resolvedDefaultModel = activeVendor.models[0] ?? "";
      if (isOllama && typeof veloom.providers?.fetchApiModels === "function") {
        const fetched = await veloom.providers
          .fetchApiModels({
            protocol: activeVendor.protocol,
            baseUrl,
            apiKey: "",
          })
          .catch(() => null);
        if (fetched?.ok && Array.isArray(fetched.models) && fetched.models.length > 0) {
          resolvedModels = fetched.models;
          resolvedDefaultModel = fetched.models[0]!;
        }
      }
      const profile: ApiProviderProfile = {
        id: uniqueId,
        name: profileName,
        protocol: activeVendor.protocol,
        baseUrl,
        apiKey: isOllama ? "" : rawValue,
        defaultModel: resolvedDefaultModel,
        models: resolvedModels,
        thoughtLevels: activeVendor.thoughtLevels,
        enabled: true,
      };
      if (typeof veloom.providers?.testApiProfile === "function") {
        const tested = await veloom.providers.testApiProfile(profile);
        if (!tested.ok) {
          setInlineApiNotice({ ok: false, text: tested.error || t("error.networkOrKey") });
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
      setInlineApiNotice({ ok: true, text: t("onboarding.connectedDefault", { name: profile.name }) });
    } catch (err) {
      setInlineApiNotice({ ok: false, text: formatIpcError(err, t("onboarding.connectApiErr")) });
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
    } catch (err) {
      setInlineApiNotice({ ok: false, text: formatIpcError(err, t("error.actionFailed")) });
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
                  disabled={connectingApi || savingChoice}
                  onClick={() => {
                    if (connectingApi || savingChoice) return;
                    onClose();
                    onOpenSettingsProviders();
                  }}
                >
                  <span>{t("onboarding.allChannels")}</span>
                  <ArrowUpRight size={12} />
                </button>
              </div>
            </div>
            <div
              role="radiogroup"
              aria-label={t("onboarding.readyEnginesCount", { count: readyProviders.length })}
            >
              {step1Providers
                .filter((p) => p.ready)
                .map((p) => {
                  const isSelected = p.id === selectedProviderId;
                  return (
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
                  );
                })}
            </div>
            {step1Providers
              .filter((p) => !p.ready)
              .map((p) => (
                <div key={p.id} className="vl-onboarding-row is-compact is-disabled">
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title vl-onboarding-title-inline">
                      <span>{p.label}</span>
                      <span className="vl-onboarding-badge-muted">{t("onboarding.needsLogin")}</span>
                    </div>
                    <p className="vl-onboarding-row-sub">{t("onboarding.cliNeedsLoginHint")}</p>
                  </div>
                </div>
              ))}
            {supplementalClis.map((cli) => (
              <div key={cli.id} className="vl-onboarding-row is-compact is-disabled">
                <div className="vl-onboarding-row-copy">
                  <div className="vl-onboarding-row-title vl-onboarding-title-inline">
                    <span>{cli.label}</span>
                    <span className="vl-onboarding-badge-muted">{t("onboarding.notDetected")}</span>
                  </div>
                  <p className="vl-onboarding-row-sub">{t("onboarding.cliInstallHint")}</p>
                </div>
              </div>
            ))}
            {inlineApiNotice && (
              <p
                role="status"
                className={`vl-onboarding-inline-msg${inlineApiNotice.ok ? " is-ok" : " is-err"}`}
              >
                {inlineApiNotice.text}
              </p>
            )}
          </div>

          <div className="vl-onboarding-group">
            <div className="vl-onboarding-row is-compact">
              <div className="vl-onboarding-row-copy">
                <div className="vl-onboarding-row-title">{t("onboarding.shareWithLoomi")}</div>
                <p className="vl-onboarding-row-sub">{summary}</p>
              </div>
              <Switch.Root
                className="vl-switch"
                aria-label={t("onboarding.shareWithLoomi")}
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
                  aria-label={t("onboarding.organizeEngineAria")}
                  value={dedicated || DEFER_ORGANIZING}
                  disabled={savingChoice}
                  onChange={(e) => void choose(modelChoice("organize", "provider", e.target.value))}
                >
                  <option value={DEFER_ORGANIZING}>{t("onboarding.deferOrganize")}</option>
                  {dedicated && !organizer?.ready && (
                    <option disabled value={dedicated}>
                      {t("onboarding.unavailableSuffix", { name: organizer?.label || dedicated })}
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
                    aria-label={t("onboarding.organizeModelAria")}
                    value={model || ""}
                    disabled={savingChoice || !config?.models.length}
                    onChange={(e) => void choose(modelChoice("organize", "model", e.target.value))}
                  >
                    <option value="">{t("onboarding.defaultModelPrefix", { model: defaultModel })}</option>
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
              <span className="vl-onboarding-api-title">{t("onboarding.inlineApiTitle")}</span>
              <div className="vl-onboarding-subhead-actions">
                {readyProviders.length > 0 ? (
                  <button type="button" className="vl-modal-text-btn" onClick={() => setShowInlineApi(false)}>
                    {t("onboarding.backToReady")}
                  </button>
                ) : (
                  <span className="vl-onboarding-caption">{t("onboarding.keychainCaption")}</span>
                )}
              </div>
            </div>

            <div
              className="vl-onboarding-vendor-chips"
              role="tablist"
              aria-label={t("onboarding.vendorAria")}
            >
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
                  {vendor.id === "ollama" ? t("onboarding.ollamaLocal") : vendor.label}
                </button>
              ))}
            </div>

            <div className="vl-onboarding-api-input-row">
              <input
                type={activeVendor?.id === "ollama" ? "text" : "password"}
                className="vl-onboarding-input"
                aria-label={activeVendor?.id === "ollama" ? t("onboarding.ollamaUrlAria") : "API Key"}
                placeholder={
                  activeVendor?.id === "ollama"
                    ? t("onboarding.ollamaPlaceholder")
                    : activeVendor?.apiKeyHint || t("onboarding.pasteApiKey")
                }
                value={apiKeyDraft}
                disabled={connectingApi}
                onChange={(e) => setApiKeyDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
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
                <span>{connectingApi ? t("onboarding.verifying") : t("onboarding.verifyAndConnect")}</span>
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
                    ? t("onboarding.defaultModelHint", {
                        model: activeVendor.models[0] ?? "",
                        desc: activeVendor.description,
                      })
                    : t("onboarding.moreVendorsHint")}
                </span>
              )}
              <button
                type="button"
                className="vl-modal-text-btn"
                disabled={connectingApi || savingChoice}
                onClick={() => {
                  if (connectingApi || savingChoice) return;
                  onClose();
                  onOpenSettingsProviders();
                }}
              >
                <span>{t("onboarding.moreVendors")}</span>
                <ArrowUpRight size={12} />
              </button>
            </div>
          </div>

          <div className="vl-onboarding-group">
            <div className="vl-onboarding-row is-compact">
              <div className="vl-onboarding-row-copy">
                <div className="vl-onboarding-row-title">{t("onboarding.orUseLocalCli")}</div>
                <p className="vl-onboarding-row-sub">{t("onboarding.cliLoginFreeDesc")}</p>
              </div>
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={probingCli || !onRefreshProviders}
                onClick={() => void handleProbeCli()}
              >
                <RefreshCw size={12} className={probingCli ? "spin" : ""} />
                <span>{t("onboarding.reprobe")}</span>
              </button>
            </div>
            <div className="vl-onboarding-cli-grid">
              {CLI_PROBE_TARGETS.map((target) => {
                const match = visibleProviders.find((p) => p.id === target.id);
                const stateText = match?.ready
                  ? t("common.ready")
                  : match?.authStatus === "needs_login"
                    ? t("onboarding.needsLogin")
                    : t("onboarding.notDetected");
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
