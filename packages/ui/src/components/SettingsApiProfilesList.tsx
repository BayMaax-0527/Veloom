import * as Switch from "@radix-ui/react-switch";
import type { ApiProviderProfile, ApiTestResult, ProviderInfo } from "@veloom/shared";
import { Activity, CheckCircle2, ChevronRight, Loader2, Pencil, Plus, Trash2, XCircle } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import { API_VENDOR_CATALOG, type ApiVendorPreset } from "./ApiProviderCatalog.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";

const QUICK_START_VENDOR_IDS = ["deepseek", "qwen", "zhipu", "openai", "gemini", "openrouter", "ollama"];

export interface SettingsApiProfilesListProps {
  apiProfiles: ApiProviderProfile[];
  providers: ProviderInfo[];
  targetProviderId: string | null;
  expandedApiIds: Record<string, boolean>;
  testingApiIds: ReadonlySet<string>;
  apiTestResults: Record<string, ApiTestResult>;
  onOpenNewApiForm: (preset: ApiVendorPreset | null) => void;
  onEditApiProfile: (profile: ApiProviderProfile) => void;
  onToggleExpanded: (profileId: string) => void;
  onSetDefaultProvider: (
    providerId: ProviderInfo["id"],
    modelId: string | null,
    label: string
  ) => Promise<void>;
  onTestSavedApi: (profile: ApiProviderProfile) => Promise<void>;
  onToggleApiProfile: (profile: ApiProviderProfile, checked: boolean) => Promise<void>;
  onDeleteApiProfile: (profile: ApiProviderProfile) => Promise<void>;
}

export function SettingsApiProfilesList({
  apiProfiles,
  providers,
  targetProviderId,
  expandedApiIds,
  testingApiIds,
  apiTestResults,
  onOpenNewApiForm,
  onEditApiProfile,
  onToggleExpanded,
  onSetDefaultProvider,
  onTestSavedApi,
  onToggleApiProfile,
  onDeleteApiProfile,
}: SettingsApiProfilesListProps) {
  const { t } = useT();
  const quickStartVendors = QUICK_START_VENDOR_IDS.map((id) =>
    API_VENDOR_CATALOG.find((v) => v.id === id)
  ).filter((v): v is ApiVendorPreset => Boolean(v));

  return (
    <section className="vl-settings-section">
      <header>
        <h3>{t("settings.providers.apiGroup")}</h3>
        <p>{t("sp.providers.apiDesc")}</p>
      </header>

      {apiProfiles.length === 0 ? (
        <div className="vl-api-empty-launch">
          <p className="vl-api-empty-lead">{t("sp.providers.apiEmptyLead")}</p>
          <div className="vl-api-vendor-grid">
            {quickStartVendors.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="vl-api-vendor-card"
                onClick={() => onOpenNewApiForm(preset)}
              >
                <ProviderBrandIcon
                  brandId={preset.brandId ?? null}
                  provider={{
                    kind: "api",
                    id: `api:${preset.id}`,
                    label: preset.name,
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
          <div className="vl-api-empty-more">
            <button type="button" className="vl-modal-text-btn" onClick={() => onOpenNewApiForm(null)}>
              <Plus size={12} />
              <span>{t("sp.providers.viewAllVendors")}</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="vl-provider-cards">
          {apiProfiles.map((prof) => {
            const testRes = apiTestResults[prof.id];
            const isTesting = testingApiIds.has(prof.id);
            const isExpanded = Boolean(expandedApiIds[prof.id]);
            const provider = providers.find((item) => item.apiProfileId === prof.id);
            const dotClass = !prof.enabled
              ? "missing"
              : provider?.ready && !prof.credentialsUnavailable
                ? "ready"
                : "warn";
            const primaryModel = prof.defaultModel || prof.models[0] || "";
            return (
              <div className="vl-cli-card" key={prof.id}>
                <div className="vl-cli-card-head">
                  <button
                    type="button"
                    className="vl-cli-card-toggle"
                    aria-expanded={isExpanded}
                    onClick={() => onToggleExpanded(prof.id)}
                  >
                    <span className={`vl-cred-dot ${dotClass}`} />
                    <ProviderBrandIcon
                      provider={
                        provider ?? {
                          id: `api:${prof.id}`,
                          kind: "api",
                          label: prof.name,
                          protocol: prof.protocol,
                          baseUrl: prof.baseUrl,
                          modelId: primaryModel || null,
                        }
                      }
                      modelId={primaryModel || null}
                      size={15}
                      className="vl-engine-brand"
                    />
                    <strong>{prof.name}</strong>
                    {prof.credentialsUnavailable && (
                      <span className="pill-tag is-warn">{t("sp.providers.missingKeyBadge")}</span>
                    )}
                    {primaryModel && <small className="vl-api-card-model">{primaryModel}</small>}
                    {prof.models.length > 1 && (
                      <small>{t("sp.providers.modelsTotal", { count: prof.models.length })}</small>
                    )}
                    {targetProviderId === `api:${prof.id}` && (
                      <span className="pill-tag is-accent">{t("sp.common.defaultChat")}</span>
                    )}
                    <ChevronRight size={14} className={`vl-cli-chevron ${isExpanded ? "open" : ""}`} />
                  </button>

                  <div className="vl-cli-card-actions">
                    {prof.enabled &&
                      !prof.credentialsUnavailable &&
                      targetProviderId !== `api:${prof.id}` && (
                        <button
                          type="button"
                          className="vl-modal-text-btn"
                          onClick={() =>
                            void onSetDefaultProvider(`api:${prof.id}`, primaryModel || null, prof.name)
                          }
                        >
                          <span>{t("sp.common.setDefault")}</span>
                        </button>
                      )}
                    <button
                      type="button"
                      className="icon-btn-sm"
                      disabled={isTesting || prof.credentialsUnavailable}
                      data-tooltip={t("sp.common.testConnection")}
                      aria-label={t("sp.providers.testProfileAria", { name: prof.name })}
                      onClick={() => void onTestSavedApi(prof)}
                    >
                      {isTesting ? <Loader2 size={13} className="spin" /> : <Activity size={13} />}
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      data-tooltip={t("sp.providers.editProfile", { name: prof.name })}
                      aria-label={t("sp.providers.editProfile", { name: prof.name })}
                      onClick={() => onEditApiProfile(prof)}
                    >
                      <Pencil size={13} />
                    </button>
                    <Switch.Root
                      className="switch-root"
                      data-tooltip={
                        prof.enabled
                          ? t("sp.providers.disableProfile", { name: prof.name })
                          : t("sp.providers.enableProfile", { name: prof.name })
                      }
                      aria-label={t("sp.providers.enableProfile", { name: prof.name })}
                      checked={prof.enabled}
                      onCheckedChange={(checked) => void onToggleApiProfile(prof, checked)}
                    >
                      <Switch.Thumb className="switch-thumb" />
                    </Switch.Root>
                  </div>
                </div>

                {isExpanded && (
                  <div className="vl-engine-details">
                    <p className="vl-engine-path">
                      {prof.protocol} · {prof.baseUrl}
                    </p>
                    <p>
                      {prof.credentialsUnavailable
                        ? t("sp.providers.credUnavailable")
                        : prof.apiKey
                          ? t("sp.providers.apiKeyEncrypted")
                          : t("sp.providers.apiKeyNotSet")}
                      {" · "}
                      {t("sp.providers.enabledModelsCount", { count: prof.models.length })}
                    </p>
                    <div className="mcp-test-tools">
                      {prof.models.slice(0, 12).map((m) => (
                        <span className={`mcp-tool-pill${m === primaryModel ? " is-default" : ""}`} key={m}>
                          {m === primaryModel ? `★ ${m}` : m}
                        </span>
                      ))}
                      {prof.models.length > 12 && (
                        <span className="mcp-tool-pill">+{prof.models.length - 12}</span>
                      )}
                    </div>
                    {testRes && (
                      <div className={`mcp-test-box ${testRes.ok ? "ok" : "fail"}`}>
                        <div className="mcp-test-head">
                          {testRes.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                          <span>
                            {testRes.ok
                              ? t("sp.providers.apiConnected", {
                                  ms: testRes.latencyMs,
                                  preview: testRes.replyPreview ?? "",
                                })
                              : t("sp.common.connFailed", {
                                  ms: testRes.latencyMs,
                                  error: testRes.error ?? "",
                                })}
                          </span>
                        </div>
                      </div>
                    )}
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                      <button
                        type="button"
                        className="vl-modal-pill-btn"
                        onClick={() => onEditApiProfile(prof)}
                      >
                        <span>{t("sp.providers.editModelsConfig")}</span>
                      </button>
                      <button
                        type="button"
                        className="vl-modal-text-btn is-danger"
                        aria-label={t("sp.providers.deleteProfileAria", { name: prof.name })}
                        onClick={() => void onDeleteApiProfile(prof)}
                      >
                        <Trash2 size={13} />
                        <span>{t("sp.common.delete")}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
