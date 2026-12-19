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
  const light = route === "screen";
  const provider = (light ? preferences.loomLightProviderId : preferences.loomBackgroundProviderId) || "";
  const deferred = !light && !provider && preferences.loomBackgroundDeferred;
  const model = (light ? preferences.loomLightModelId : preferences.loomBackgroundModelId) || "";
  const thought = (light ? preferences.loomLightThoughtLevel : preferences.loomBackgroundThoughtLevel) || "";
  const prefix = light ? "脉络初筛" : "后台脉络整理";
  const cfg = options?.config ?? null;
  const loading = !!current?.ready && !options;
  const models = cfg?.models ?? [];
  const levels = thoughtLevelsForModel(cfg, provider ? model : preferences.defaultModelId);
  const change = (field: "provider" | "model" | "thought", value: string) =>
    update(modelChoice(route, field, value));
  const inheritedOptionLabel = light ? "跟随整理模型" : "跟随默认对话模型";
  const independent = light && !!provider;
  const id = independent ? effective?.lightProvider : effective?.provider;
  const actualModel = independent ? effective?.lightModel : effective?.model;
  const actualThought = independent ? effective?.lightThoughtLevel : effective?.thoughtLevel;
  const engineLabel = providers.find((p) => p.id === id)?.label ?? id;
  const unavailable = !!provider && !current?.ready;
  const summary = [
    engineLabel,
    actualModel === "default" ? "引擎默认模型" : actualModel,
    actualThought ? "思考强度 " + actualThought : "默认思考强度",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="vl-settings-row">
      <div>
        <div className="vl-setting-label">{light ? "初筛模型" : "整理模型"}</div>
        <p>
          {light ? "从大量材料中提取事实，建议选用成本较低的模型。" : "关联不同来源的信息，推理并起草回复。"}
        </p>
        {!deferred && effective?.enabled && id && !unavailable && (
          <p>
            {effective.unavailable ? "当前配置" : "当前使用"} · {summary}
          </p>
        )}
        {unavailable && (
          <p role="status" className="vl-loomi-warning">
            所选引擎不可用，不会自动换用其他模型。
          </p>
        )}
        {deferred && <p role="status">已暂停依赖模型的整理，请先选择引擎。</p>}
        {!deferred && !light && !provider && !preferences.defaultProviderId && !id && (
          <p role="status">请直接选择整理引擎，或先在「对话与输入」指定默认引擎。</p>
        )}
        {independent && effective?.enabled && !id && !unavailable && <p>暂无来源使用此初筛设置。</p>}
        {options && !cfg && <p role="status">无法读取模型列表，已保留原有选择。</p>}
      </div>
      <div className="vl-loomi-route-controls">
        <select
          className="text-input vl-settings-select"
          aria-label={prefix + "引擎"}
          disabled={saving}
          value={deferred ? DEFER_ORGANIZING : provider}
          onChange={(e) => void change("provider", e.target.value)}
        >
          <option value="">{inheritedOptionLabel}</option>
          {!light && <option value={DEFER_ORGANIZING}>稍后配置 · 暂停整理</option>}
          {provider && !current && (
            <option value={provider} disabled>
              {provider} · 不可用
            </option>
          )}
          {providers.map((p) => (
            <option key={p.id} value={p.id} disabled={p.credentialsUnavailable}>
              {p.label}（{p.kind === "api" ? "直连 API" : p.vendor}）
              {p.credentialsUnavailable
                ? " · 待补密钥"
                : p.authStatus === "needs_login"
                  ? " · 待登录"
                  : !p.ready
                    ? " · 未就绪"
                    : ""}
            </option>
          ))}
        </select>
        {provider && (
          <select
            className="text-input vl-settings-select"
            aria-label={prefix + "模型"}
            value={model}
            disabled={saving || loading || !current?.ready || (!models.length && !model)}
            onChange={(e) => void change("model", e.target.value)}
          >
            <option value="">{loading ? "读取模型中…" : "使用该引擎默认模型"}</option>
            {model && !models.some((m) => m.value === model) && (
              <option value={model}>
                {model === "default" ? "引擎默认模型" : `${model} · ${loading ? "读取中" : "未在列表中"}`}
              </option>
            )}
            {models.map((m) => (
              <option key={m.value} value={m.value}>
                {m.value === "default" && m.name === "default" ? "引擎默认模型" : m.name}
              </option>
            ))}
          </select>
        )}
        {(!!provider || !light) && (levels.length > 0 || thought) && (
          <select
            className="text-input vl-settings-select"
            aria-label={prefix + "思考强度"}
            value={thought}
            disabled={saving || loading}
            onChange={(e) => void change("thought", e.target.value)}
          >
            <option value="">思考强度 · 跟随默认设置</option>
            {thought && !levels.some((l) => l.value === thought) && (
              <option value={thought}>
                {thought} · {loading ? "读取中" : "未在列表中"}
              </option>
            )}
            {levels.map((l) => (
              <option key={l.value} value={l.value}>
                思考强度 · {l.name}
              </option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}

export function CoreSettingsModels(props: Props) {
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
      props.onNotice(formatIpcError(error, "未能保存 Loomi 模型选择"));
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
