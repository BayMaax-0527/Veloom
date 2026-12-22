import { getVeloomClient } from "../services/VeloomClient.js";
import { useEffect, useRef, useState } from "react";
import type {
  AppPreferences,
  AppPreferencesPatch,
  ProviderConfigState,
  ProviderInfo,
} from "../../../shared/src/CoreTypes.js";
import { thoughtLevelsForModel } from "../../../shared/src/CoreTypes.js";
import type { CoreOptions } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";

type Route = "organize" | "screen";
interface Props {
  providers: ProviderInfo[];
  preferences: AppPreferences;
  effective?: CoreOptions;
  disabled?: boolean;
  onUpdatePreferences(patch: AppPreferencesPatch): Promise<AppPreferences | void>;
  onNotice(message: string | null): void;
}

type Snapshot = { source: ProviderInfo; config: ProviderConfigState | null };
export function useProviderOptions(provider?: ProviderInfo) {
  const [options, setOptions] = useState<Snapshot>();
  useEffect(() => {
    if (!provider?.ready) {
      setOptions(undefined);
      return;
    }
    let active = true;
    void getVeloomClient()
      .providers.getConfig(provider.id, null)
      .then((config) => {
        if (active)
          setOptions({ source: provider, config: config?.providerId === provider.id ? config : null });
      })
      .catch(() => {
        if (active) setOptions({ source: provider, config: null });
      });
    return () => {
      active = false;
    };
  }, [provider]);
  // A refresh can keep the ID while changing the account or endpoint.
  return provider?.ready && options?.source === provider ? options : undefined;
}

export const DEFER_ORGANIZING = ":defer:";

export function modelChoice(
  route: Route,
  field: "provider" | "model" | "thought",
  choice: string
): AppPreferencesPatch {
  const value = choice || null;
  if (route === "organize") {
    if (field === "provider")
      return {
        loomBackgroundDeferred: value === DEFER_ORGANIZING,
        loomBackgroundProviderId: value === DEFER_ORGANIZING ? null : value,
        loomBackgroundModelId: null,
        loomBackgroundThoughtLevel: null,
      };
    if (field === "model") return { loomBackgroundModelId: value, loomBackgroundThoughtLevel: null };
    return { loomBackgroundThoughtLevel: value };
  }
  if (field === "provider")
    return { loomLightProviderId: value, loomLightModelId: null, loomLightThoughtLevel: null };
  if (field === "model") return { loomLightModelId: value, loomLightThoughtLevel: null };
  return { loomLightThoughtLevel: value };
}

function RoutePicker({
  route,
  preferences,
  providers,
  current,
  options,
  effective,
  saving,
  update,
}: Props & {
  route: Route;
  saving: boolean;
  update(patch: AppPreferencesPatch): Promise<void>;
  current?: ProviderInfo;
  options?: Snapshot;
}) {
  const { t } = useT();
  const light = route === "screen";
  const provider = (light ? preferences.loomLightProviderId : preferences.loomBackgroundProviderId) || "";
  const deferred = !light && !provider && preferences.loomBackgroundDeferred;
  const model = (light ? preferences.loomLightModelId : preferences.loomBackgroundModelId) || "";
  const thought = (light ? preferences.loomLightThoughtLevel : preferences.loomBackgroundThoughtLevel) || "";
  const prefix = light ? t("lt.models.prefixScreen") : t("lt.models.prefixOrganize");
  const cfg = options?.config ?? null;
  const loading = !!current?.ready && !options;
  const models = cfg?.models ?? [];
  const levels = thoughtLevelsForModel(cfg, provider ? model : preferences.defaultModelId);
  const change = (field: "provider" | "model" | "thought", value: string) =>
    update(modelChoice(route, field, value));
  const inheritedOptionLabel = light ? t("lt.models.followOrganize") : t("lt.models.followDefaultChat");
  const independent = light && !!provider;
  const id = independent ? effective?.lightProvider : effective?.provider;
  const actualModel = independent ? effective?.lightModel : effective?.model;
  const actualThought = independent ? effective?.lightThoughtLevel : effective?.thoughtLevel;
  const engineLabel = providers.find((p) => p.id === id)?.label ?? id;
  const unavailable = !!provider && !current?.ready;
  const summary = [
    engineLabel,
    actualModel === "default" ? t("lt.common.engineDefaultModel") : actualModel,
    actualThought
      ? t("lt.models.thoughtLevelValue", { level: actualThought })
      : t("lt.models.defaultThoughtLevel"),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="vl-settings-row">
      <div>
        <div className="vl-setting-label">
          {light ? t("lt.models.screenTitle") : t("lt.models.organizeTitle")}
        </div>
        <p>{light ? t("lt.models.screenDesc") : t("lt.models.organizeDesc")}</p>
        {!deferred && effective?.enabled && id && !unavailable && (
          <p>
            {effective.unavailable ? t("lt.models.currentConfig") : t("lt.models.currentUsing")} · {summary}
          </p>
        )}
        {unavailable && (
          <p role="status" className="vl-loomi-warning">
            {t("lt.models.engineUnavailable")}
          </p>
        )}
        {deferred && <p role="status">{t("lt.models.deferredNotice")}</p>}
        {!deferred && !light && !provider && !preferences.defaultProviderId && !id && (
          <p role="status">{t("lt.models.noDefaultEngine")}</p>
        )}
        {independent && effective?.enabled && !id && !unavailable && (
          <p>{t("lt.models.noSourcesUsingScreen")}</p>
        )}
        {options && !cfg && <p role="status">{t("lt.models.loadModelsFailed")}</p>}
      </div>
      <div className="vl-loomi-route-controls">
        <select
          className="text-input vl-settings-select"
          aria-label={t("lt.models.engineAria", { prefix })}
          disabled={saving}
          value={deferred ? DEFER_ORGANIZING : provider}
          onChange={(e) => void change("provider", e.target.value)}
        >
          <option value="">{inheritedOptionLabel}</option>
          {!light && <option value={DEFER_ORGANIZING}>{t("lt.models.deferOption")}</option>}
          {provider && !current && (
            <option value={provider} disabled>
              {t("lt.models.providerUnavailable", { provider })}
            </option>
          )}
          {providers.map((p) => (
            <option key={p.id} value={p.id} disabled={p.credentialsUnavailable}>
              {t("lt.models.providerOption", {
                label: p.label,
                vendor: p.kind === "api" ? t("lt.models.directApi") : p.vendor,
              })}
              {p.credentialsUnavailable
                ? ` · ${t("lt.models.needsKey")}`
                : p.authStatus === "needs_login"
                  ? ` · ${t("lt.models.needsLogin")}`
                  : !p.ready
                    ? ` · ${t("lt.models.notReady")}`
                    : ""}
            </option>
          ))}
        </select>
        {provider && (
          <select
            className="text-input vl-settings-select"
            aria-label={t("lt.models.modelAria", { prefix })}
            value={model}
            disabled={saving || loading || !current?.ready || (!models.length && !model)}
            onChange={(e) => void change("model", e.target.value)}
          >
            <option value="">
              {loading ? t("lt.models.loadingModels") : t("lt.models.useEngineDefault")}
            </option>
            {model && !models.some((m) => m.value === model) && (
              <option value={model}>
                {model === "default"
                  ? t("lt.common.engineDefaultModel")
                  : `${model} · ${loading ? t("lt.common.loading") : t("lt.models.notInList")}`}
              </option>
            )}
            {models.map((m) => (
              <option key={m.value} value={m.value}>
                {m.value === "default" && m.name === "default" ? t("lt.common.engineDefaultModel") : m.name}
              </option>
            ))}
          </select>
        )}
        {(!!provider || !light) && (levels.length > 0 || thought) && (
          <select
            className="text-input vl-settings-select"
            aria-label={t("lt.models.thoughtAria", { prefix })}
            value={thought}
            disabled={saving || loading}
            onChange={(e) => void change("thought", e.target.value)}
          >
            <option value="">{t("lt.models.thoughtDefault")}</option>
            {thought && !levels.some((l) => l.value === thought) && (
              <option value={thought}>
                {thought} · {loading ? t("lt.common.loading") : t("lt.models.notInList")}
              </option>
            )}
            {levels.map((l) => (
              <option key={l.value} value={l.value}>
                {t("lt.models.thoughtOption", { name: l.name })}
              </option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}

export function CoreSettingsModels(props: Props) {
  const { t } = useT();
  const { providers, preferences } = props;
  const organize = preferences.loomBackgroundDeferred
    ? undefined
    : providers.find((p) => p.id === (preferences.loomBackgroundProviderId || preferences.defaultProviderId));
  const screen = providers.find((p) => p.id === preferences.loomLightProviderId);
  const primary = useProviderOptions(organize);
  const secondary = useProviderOptions(screen === organize ? undefined : screen);
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const update = async (patch: AppPreferencesPatch) => {
    if (pending.current || props.disabled) return;
    pending.current = true;
    setSaving(true);
    try {
      await props.onUpdatePreferences(patch);
    } catch (error) {
      props.onNotice(formatIpcError(error, t("lt.models.saveFailed")));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };
  const common = { ...props, update, saving: saving || !!props.disabled };
  return (
    <>
      <RoutePicker
        {...common}
        route="screen"
        current={screen}
        options={screen === organize ? primary : secondary}
      />
      <RoutePicker {...common} route="organize" current={organize} options={primary} />
    </>
  );
}
