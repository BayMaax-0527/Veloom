import { getVeloomClient } from "../services/VeloomClient.js";
import { useEffect, useState } from "react";
import type {
  AppPreferences,
  AppPreferencesPatch,
  ProviderConfigState,
  ProviderInfo,
} from "../../../shared/src/CoreTypes.js";
import { thoughtLevelsForModel } from "../../../shared/src/CoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";

type Route = "organize" | "screen";
interface Props {
  providers: ProviderInfo[];
  preferences: AppPreferences;
  defaultConfig: ProviderConfigState | null;
  onUpdatePreferences(patch: AppPreferencesPatch): Promise<AppPreferences | void>;
  onNotice(message: string | null): void;
}

type Snapshot = { source: ProviderInfo; config: ProviderConfigState | null };
function useProviderOptions(provider?: ProviderInfo) {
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

export function modelChoice(
  route: Route,
  field: "provider" | "model" | "thought",
  choice: string
): AppPreferencesPatch {
  const value = choice || null;
  if (route === "organize") {
    if (field === "provider")
      return {
        loomBackgroundProviderId: value,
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
  defaultConfig,
  onUpdatePreferences,
  onNotice,
}: Props & {
  route: Route;
  current?: ProviderInfo;
  options?: Snapshot;
}) {
  const light = route === "screen";
  const provider = (light ? preferences.loomLightProviderId : preferences.loomBackgroundProviderId) || "";
  const model = (light ? preferences.loomLightModelId : preferences.loomBackgroundModelId) || "";
  const thought = (light ? preferences.loomLightThoughtLevel : preferences.loomBackgroundThoughtLevel) || "";
  const prefix = light ? "脉络初筛" : "后台脉络整理";
  const inherited =
    !light && !provider && defaultConfig?.providerId === preferences.defaultProviderId ? defaultConfig : null;
  const cfg = options?.config ?? inherited;
  const loading = !!current?.ready && !options;
  const models = cfg?.models ?? [];
  const levels = thoughtLevelsForModel(cfg, provider ? model : preferences.defaultModelId);
  const [saving, setSaving] = useState(false);
  const change = async (field: "provider" | "model" | "thought", value: string) => {
    setSaving(true);
    try {
      await onUpdatePreferences(modelChoice(route, field, value));
    } catch (error) {
      onNotice(formatIpcError(error, "未能保存脉络的模型选择"));
    } finally {
      setSaving(false);
    }
  };
  const defaultInheritedProvider = preferences.defaultProviderId
    ? providers.find((p) => p.id === preferences.defaultProviderId)
    : undefined;
  const effectiveProvider = current ?? (!light && !provider ? defaultInheritedProvider : undefined);
  const restricted = Boolean(effectiveProvider && !effectiveProvider.ready);
  const unboundInherited = !light && !provider && !preferences.defaultProviderId;
  const inheritedOptionLabel = light
    ? "跟随脉络整理模型"
    : defaultInheritedProvider
      ? `跟随主对话默认引擎（${defaultInheritedProvider.label}${
          preferences.defaultModelId ? ` · ${preferences.defaultModelId}` : ""
        }）`
      : preferences.defaultProviderId
        ? `跟随主对话默认引擎（${preferences.defaultProviderId} · 不可用）`
        : "跟随主对话默认引擎（尚未指定全局默认引擎）";
  return (
    <div className="vl-settings-row lc-model-row" style={{ flexWrap: "wrap" }}>
      <div style={{ flexBasis: 180 }}>
        <div className="vl-setting-label">{light ? "脉络初筛模型（可选）" : "脉络整理模型"}</div>
        {light ? (
          <p>可用更经济的模型或独立 CLI 引擎并行提取事实。跨来源关联、推演和草稿仍由整理模型统一完成。</p>
        ) : (
          <p>
            支持已就绪的直连 API（OpenAI 兼容 / Anthropic / Gemini）以及原生 CLI 引擎（Antigravity / Codex /
            Claude 等）。建议选能稳定返回结构化结果的模型。
          </p>
        )}
        {restricted && <p role="status">此引擎尚未就绪，不会自动换用其他模型。</p>}
        {unboundInherited && (
          <p role="status">
            尚未指定主对话全局默认引擎；请在右侧直接选择脉络整理模型，或在「模型服务」中将某个引擎设为默认。
          </p>
        )}
      </div>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 6,
          maxWidth: "100%",
          minWidth: 0,
          marginLeft: "auto",
        }}
      >
        <select
          className="text-input vl-settings-select"
          style={{ minWidth: 0, maxWidth: "100%" }}
          aria-label={prefix + "引擎"}
          disabled={saving}
          value={provider}
          onChange={(e) => void change("provider", e.target.value)}
        >
          <option value="">{inheritedOptionLabel}</option>
          {provider && !current && (
            <option value={provider} disabled>
              {provider} · 不可用
            </option>
          )}
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}（{p.kind === "api" ? "直连 API" : p.vendor}）
              {p.authStatus === "needs_login" ? " · 待登录" : !p.ready ? " · 未就绪" : ""}
            </option>
          ))}
        </select>
        {provider && (loading || models.length > 0 || model) && (
          <select
            className="text-input vl-settings-select"
            style={{ minWidth: 0, maxWidth: "100%" }}
            aria-label={prefix + "模型"}
            value={model}
            disabled={saving || loading || !current?.ready}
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
            style={{ minWidth: 0, maxWidth: "100%" }}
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
                {l.name}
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
  const organize = providers.find((p) => p.id === preferences.loomBackgroundProviderId);
  const screen = providers.find((p) => p.id === preferences.loomLightProviderId);
  const primary = useProviderOptions(organize);
  const secondary = useProviderOptions(screen === organize ? undefined : screen);
  return (
    <>
      <RoutePicker {...props} route="organize" current={organize} options={primary} />
      <RoutePicker
        {...props}
        route="screen"
        current={screen}
        options={screen === organize ? primary : secondary}
      />
    </>
  );
}
