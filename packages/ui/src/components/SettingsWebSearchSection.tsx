import * as Switch from "@radix-ui/react-switch";
import type { I18nKey } from "@veloom/shared/I18n.js";
import type {
  WebSearchChannelPreference,
  WebSearchConfigPatch,
  WebSearchProviderId,
  WebSearchPublicConfig,
  WebSearchTestResult,
} from "@veloom/shared/Types.js";
import { WEB_SEARCH_PROVIDER_ORDER, WEB_SEARCH_TEST_QUERY } from "@veloom/shared/WebSearchTypes.js";
import { Activity, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import styles from "./SettingsWebSearchSection.module.css";

interface ProviderSpec {
  id: WebSearchProviderId;
  labelKey: I18nKey;
  badgeKey: I18nKey;
  descKey: I18nKey;
  needsApiKey: boolean;
  needsBaseUrl?: boolean;
  needsSearchEngineId?: boolean;
  sunsetWarningKey?: I18nKey;
}

const PROVIDER_SPECS: Record<WebSearchProviderId, ProviderSpec> = {
  brave: {
    id: "brave",
    labelKey: "sc.ws.brave.label",
    badgeKey: "sc.ws.brave.badge",
    descKey: "sc.ws.brave.desc",
    needsApiKey: true,
  },
  tavily: {
    id: "tavily",
    labelKey: "sc.ws.tavily.label",
    badgeKey: "sc.ws.tavily.badge",
    descKey: "sc.ws.tavily.desc",
    needsApiKey: true,
  },
  exa: {
    id: "exa",
    labelKey: "sc.ws.exa.label",
    badgeKey: "sc.ws.exa.badge",
    descKey: "sc.ws.exa.desc",
    needsApiKey: true,
  },
  searxng: {
    id: "searxng",
    labelKey: "sc.ws.searxng.label",
    badgeKey: "sc.ws.searxng.badge",
    descKey: "sc.ws.searxng.desc",
    needsApiKey: false,
    needsBaseUrl: true,
  },
  duckduckgo: {
    id: "duckduckgo",
    labelKey: "sc.ws.ddg.label",
    badgeKey: "sc.ws.ddg.badge",
    descKey: "sc.ws.ddg.desc",
    needsApiKey: false,
  },
  google_cse: {
    id: "google_cse",
    labelKey: "sc.ws.gcse.label",
    badgeKey: "sc.ws.gcse.badge",
    descKey: "sc.ws.gcse.desc",
    needsApiKey: true,
    needsSearchEngineId: true,
    sunsetWarningKey: "sc.ws.gcse.sunset",
  },
};

export interface SettingsWebSearchSectionProps {
  onNotice?: (message: string | null) => void;
}

export function SettingsWebSearchSection({ onNotice }: SettingsWebSearchSectionProps) {
  const { t } = useT();
  const [config, setConfig] = useState<WebSearchPublicConfig | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [apiKeyDrafts, setApiKeyDrafts] = useState<Partial<Record<WebSearchProviderId, string>>>({});
  const [baseUrlDrafts, setBaseUrlDrafts] = useState<Partial<Record<WebSearchProviderId, string>>>({});
  const [engineIdDrafts, setEngineIdDrafts] = useState<Partial<Record<WebSearchProviderId, string>>>({});
  const [testingId, setTestingId] = useState<WebSearchProviderId | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<WebSearchProviderId, WebSearchTestResult>>>(
    {}
  );
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadConfig = useCallback(async () => {
    const client = tryGetVeloomClient();
    if (!client?.webSearch?.getConfig) {
      if (mountedRef.current) setLoadingConfig(false);
      return;
    }
    const seq = ++loadSeqRef.current;
    setLoadingConfig(true);
    setLoadError(null);
    try {
      const next = await client.webSearch.getConfig();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setConfig(next);
      setBaseUrlDrafts({ searxng: next.providers.searxng.baseUrl ?? "" });
      setEngineIdDrafts({ google_cse: next.providers.google_cse.searchEngineId ?? "" });
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(formatIpcError(err, tRef.current("error.loadSettingsFailed")));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoadingConfig(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  async function applyPatch(patch: WebSearchConfigPatch, successMessage?: string): Promise<boolean> {
    const client = tryGetVeloomClient();
    if (!client?.webSearch?.setConfig) return false;
    try {
      const updated = await client.webSearch.setConfig(patch);
      if (mountedRef.current) setConfig(updated);
      if (successMessage) onNotice?.(successMessage);
      return true;
    } catch (err) {
      onNotice?.(formatIpcError(err, t("sc.ws.saveFailed")));
      return false;
    }
  }

  async function handleTestProvider(providerId: WebSearchProviderId) {
    const client = tryGetVeloomClient();
    if (!client?.webSearch?.testProvider) return;
    setTestingId(providerId);
    const spec = PROVIDER_SPECS[providerId];
    const providerLabel = t(spec.labelKey);
    try {
      const res = await client.webSearch.testProvider({
        providerId,
        ...(apiKeyDrafts[providerId]?.trim() ? { apiKey: apiKeyDrafts[providerId]?.trim() } : {}),
        ...(spec.needsBaseUrl && baseUrlDrafts[providerId] !== undefined
          ? { baseUrl: baseUrlDrafts[providerId]!.trim() }
          : {}),
        ...(spec.needsSearchEngineId && engineIdDrafts[providerId] !== undefined
          ? { searchEngineId: engineIdDrafts[providerId]!.trim() }
          : {}),
      });
      if (!mountedRef.current) return;
      setTestResults((prev) => ({ ...prev, [providerId]: res }));
    } catch (err) {
      if (!mountedRef.current) return;
      setTestResults((prev) => ({
        ...prev,
        [providerId]: {
          ok: false,
          provider: providerId,
          query: WEB_SEARCH_TEST_QUERY,
          endpointLabel: providerLabel,
          latencyMs: 0,
          resultCount: 0,
          sampleTitles: [],
          timeRangeSupported: false,
          error: formatIpcError(err, t("sc.ws.testFailed")),
        },
      }));
    } finally {
      if (mountedRef.current) {
        setTestingId((cur) => (cur === providerId ? null : cur));
      }
    }
  }

  if (!config) {
    if (!loadingConfig && !loadError) return null;
    return (
      <section
        className="vl-settings-section"
        data-setting-id="data-web-search"
        aria-label={t("sc.ws.title")}
      >
        <header>
          <h3>{t("sc.ws.title")}</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            {loadError ? (
              <>
                <p role="alert">{loadError}</p>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={loadingConfig}
                  onClick={() => void loadConfig()}
                >
                  <RefreshCw size={12} className={loadingConfig ? "spin" : ""} />
                  <span>{t("sc.common.refresh")}</span>
                </button>
              </>
            ) : (
              <p role="status">
                <Loader2 size={13} className="spin" /> {t("sc.ws.title")}
              </p>
            )}
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="vl-settings-section" data-setting-id="data-web-search" aria-label={t("sc.ws.title")}>
      <header>
        <h3>{t("sc.ws.title")}</h3>
      </header>
      <div className="vl-settings-list">
        <div className="vl-settings-row">
          <div>
            <div className="vl-setting-label">{t("sc.ws.channelLabel")}</div>
            <p>{t("sc.ws.channelDesc")}</p>
          </div>
          <select
            className="text-input vl-settings-select"
            aria-label={t("sc.ws.channelLabel")}
            value={config.preferredChannel}
            onChange={(e) =>
              void applyPatch(
                { preferredChannel: e.target.value as WebSearchChannelPreference },
                t("sc.ws.channelUpdated")
              )
            }
          >
            <option value="auto">{t("sc.ws.channelAuto")}</option>
            <option value="native">{t("sc.ws.channelNative")}</option>
            <option value="mcp">{t("sc.ws.channelMcp")}</option>
            <option value="host">{t("sc.ws.channelHost")}</option>
          </select>
        </div>

        <div className="vl-settings-row">
          <div>
            <div className="vl-setting-label">{t("sc.ws.hostProviderLabel")}</div>
            <p>{t("sc.ws.hostProviderDesc")}</p>
          </div>
          <select
            className="text-input vl-settings-select"
            aria-label={t("sc.ws.hostProviderLabel")}
            value={config.preferredHostProvider}
            onChange={(e) =>
              void applyPatch(
                { preferredHostProvider: e.target.value as WebSearchProviderId },
                t("sc.ws.hostProviderUpdated")
              )
            }
          >
            {WEB_SEARCH_PROVIDER_ORDER.map((id) => (
              <option key={id} value={id}>
                {t(PROVIDER_SPECS[id].labelKey)}
              </option>
            ))}
          </select>
        </div>

        <div className="vl-settings-row">
          <div>
            <div className="vl-setting-label">{t("sc.ws.fallbackLabel")}</div>
            <p>{t("sc.ws.fallbackDesc")}</p>
          </div>
          <Switch.Root
            className="switch-root"
            aria-label={t("sc.ws.fallbackLabel")}
            checked={config.allowControlledFallback}
            onCheckedChange={(checked) =>
              void applyPatch(
                { allowControlledFallback: checked },
                checked ? t("sc.ws.fallbackEnabled") : t("sc.ws.fallbackDisabled")
              )
            }
          >
            <Switch.Thumb className="switch-thumb" />
          </Switch.Root>
        </div>

        <div className={styles.providerGrid}>
          {WEB_SEARCH_PROVIDER_ORDER.map((id) => {
            const spec = PROVIDER_SPECS[id];
            const label = t(spec.labelKey);
            const badge = t(spec.badgeKey);
            const desc = t(spec.sunsetWarningKey ?? spec.descKey);
            const entry = config.providers[id];
            const result = testResults[id];
            const isTesting = testingId === id;
            return (
              <div className={styles.card} key={id}>
                <div className={styles.cardHead}>
                  <div className={styles.cardTitleRow}>
                    <span className={styles.cardTitle}>{label}</span>
                    <span className={spec.sunsetWarningKey ? styles.badgeWarn : styles.badge}>{badge}</span>
                    {spec.needsApiKey && entry.hasApiKey && !entry.credentialsUnavailable && (
                      <span className={styles.badgeOk}>{t("sc.ws.keySavedBadge")}</span>
                    )}
                    {entry.credentialsUnavailable && (
                      <span className={styles.badgeDanger}>{t("sc.ws.credUnavailable")}</span>
                    )}
                  </div>
                  <Switch.Root
                    className="switch-root"
                    aria-label={t("sc.ws.enableProviderAria", { label })}
                    checked={entry.enabled}
                    onCheckedChange={(checked) =>
                      void applyPatch(
                        { providers: { [id]: { enabled: checked } } },
                        checked
                          ? t("sc.ws.providerEnabled", { label })
                          : t("sc.ws.providerDisabled", { label })
                      )
                    }
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>

                <p className={styles.desc}>{desc}</p>

                <div className={styles.fields}>
                  {spec.needsApiKey && (
                    <div className={styles.inputRow}>
                      <input
                        type="password"
                        className={`text-input ${styles.inputGrow}`}
                        aria-label={t("sc.ws.keyEnterPlaceholder", { label })}
                        placeholder={
                          entry.hasApiKey
                            ? t("sc.ws.keyOverwritePlaceholder")
                            : t("sc.ws.keyEnterPlaceholder", { label })
                        }
                        value={apiKeyDrafts[id] ?? ""}
                        onChange={(e) => setApiKeyDrafts((prev) => ({ ...prev, [id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="vl-modal-pill-btn"
                        disabled={!apiKeyDrafts[id]?.trim()}
                        onClick={() => {
                          const key = apiKeyDrafts[id]?.trim();
                          if (!key) return;
                          void applyPatch(
                            { providers: { [id]: { apiKey: key, enabled: true } } },
                            t("sc.ws.keySavedNotice", { label })
                          ).then((ok) => {
                            if (ok && mountedRef.current) {
                              setApiKeyDrafts((prev) => ({ ...prev, [id]: "" }));
                            }
                          });
                        }}
                      >
                        {t("sc.ws.saveKey")}
                      </button>
                      {entry.hasApiKey && (
                        <button
                          type="button"
                          className="vl-modal-pill-btn is-icon"
                          aria-label={t("sc.ws.clearKeyAria", { label })}
                          title={t("sc.ws.clearKeyTitle")}
                          onClick={() => {
                            void confirmAction({
                              title: t("sc.ws.clearKeyConfirmTitle", { label }),
                              description: t("sc.ws.clearKeyConfirmDesc"),
                              confirmLabel: t("sc.ws.clearKeyTitle"),
                              tone: "danger",
                            }).then((ok) => {
                              if (!ok) return;
                              void applyPatch(
                                { providers: { [id]: { clearApiKey: true } } },
                                t("sc.ws.keyClearedNotice", { label })
                              );
                            });
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  )}

                  {spec.needsBaseUrl && (
                    <div className={styles.inputRow}>
                      <input
                        type="url"
                        className={`text-input ${styles.inputGrow}`}
                        aria-label={t("sc.ws.searxngUrlAria")}
                        placeholder="https://search.example.com"
                        value={baseUrlDrafts[id] ?? ""}
                        onChange={(e) => setBaseUrlDrafts((prev) => ({ ...prev, [id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="vl-modal-pill-btn"
                        onClick={() => {
                          const nextUrl = (baseUrlDrafts[id] ?? "").trim();
                          void applyPatch(
                            {
                              providers: {
                                [id]: { baseUrl: nextUrl, ...(nextUrl ? { enabled: true } : {}) },
                              },
                            },
                            nextUrl ? t("sc.ws.searxngSaved") : t("sc.ws.searxngCleared")
                          );
                        }}
                      >
                        {t("sc.ws.saveUrl")}
                      </button>
                    </div>
                  )}

                  {spec.needsSearchEngineId && (
                    <div className={styles.inputRow}>
                      <input
                        type="text"
                        className={`text-input ${styles.inputGrow}`}
                        aria-label={t("sc.ws.gcseIdPlaceholder")}
                        placeholder={t("sc.ws.gcseIdPlaceholder")}
                        value={engineIdDrafts[id] ?? ""}
                        onChange={(e) => setEngineIdDrafts((prev) => ({ ...prev, [id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="vl-modal-pill-btn"
                        onClick={() => {
                          const nextEngineId = (engineIdDrafts[id] ?? "").trim();
                          void applyPatch(
                            {
                              providers: {
                                [id]: {
                                  searchEngineId: nextEngineId,
                                  ...(nextEngineId && entry.hasApiKey ? { enabled: true } : {}),
                                },
                              },
                            },
                            t("sc.ws.gcseIdSaved")
                          );
                        }}
                      >
                        {t("sc.ws.saveId")}
                      </button>
                    </div>
                  )}

                  <div className={styles.inputRow}>
                    <button
                      type="button"
                      className="vl-modal-pill-btn"
                      disabled={isTesting}
                      onClick={() => void handleTestProvider(id)}
                    >
                      {isTesting ? <Loader2 size={13} className="spin" /> : <Activity size={13} />}
                      <span>{t("sc.ws.testBtn")}</span>
                    </button>
                    <span className={styles.desc}>
                      {t("sc.ws.fixedQuery", { query: WEB_SEARCH_TEST_QUERY })}
                    </span>
                  </div>

                  {result && (
                    <div
                      role="status"
                      className={`${styles.testResult} ${result.ok ? styles.testResultOk : styles.testResultErr}`}
                    >
                      {result.ok
                        ? result.sampleTitles[0]
                          ? t("sc.ws.testPassSample", {
                              ms: result.latencyMs,
                              count: result.resultCount,
                              sample: result.sampleTitles[0],
                            })
                          : t("sc.ws.testPass", { ms: result.latencyMs, count: result.resultCount })
                        : result.error || t("sc.ws.testFail")}
                      {result.note ? ` · ${result.note}` : ""}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
