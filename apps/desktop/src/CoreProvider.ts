import { randomUUID } from "node:crypto";
import { coreApiTarget } from "./CoreEngineEndpoint.js";
import { check, hash, type Request } from "@veloom/context-loom/core/Contracts.js";
import type { ApiProviderProfile, AppPreferences, ProviderInfo } from "@veloom/shared/CoreTypes.js";
import { resolveEffectivePrivacyModel } from "@veloom/shared/PrivacyRouting.js";

type Preferences = Pick<
  AppPreferences,
  | "defaultProviderId"
  | "defaultModelId"
  | "defaultThoughtLevel"
  | "loomBackgroundDeferred"
  | "loomBackgroundProviderId"
  | "loomBackgroundModelId"
  | "privacyModeEnabled"
  | "privacyProviderId"
  | "privacyModelId"
  | "privacyThoughtLevel"
  | "loomPrivacyProviderId"
  | "loomPrivacyModelId"
  | "loomPrivacyThoughtLevel"
  | "egressPiiShield"
> & {
  loomBackgroundThoughtLevel?: string | null;
  loomLightProviderId?: string | null;
  loomLightModelId?: string | null;
  loomLightThoughtLevel?: string | null;
};

/** Host only. The worker receives the selected model IDs and the engine identity, never a route. */
export interface CoreRoute {
  provider: string;
  kind?: "api" | "acp";
  profile?: ApiProviderProfile;
  acpProvider?: ProviderInfo;
  model: string;
  thoughtLevel: string | null;
  engine: string;
  unavailable?: string;
}
type CorePlan = Omit<CoreRoute, "provider"> & {
  provider: string | null;
  primaryEngine?: string;
  light?: CoreRoute;
  privacy?: CoreRoute;
  privacyModeEnabled?: boolean;
  privacyInherited?: boolean;
};

function unavailableApi(profile: ApiProviderProfile | undefined, model: string) {
  if (!profile) return "所选模型接口不可用，请在设置中核对启用状态和实例，未自动切换模型。";
  try {
    coreApiTarget(profile, model);
  } catch (error) {
    return error instanceof Error ? error.message : "请核对模型接口配置";
  }
}

function unavailableAcp(provider: string, acpProvider: ProviderInfo | undefined) {
  if (!acpProvider) {
    return `所选 CLI 引擎「${provider}」未安装或未就绪，请在模型设置中核对安装与登录状态，未自动切换模型。`;
  }
  if (acpProvider.authStatus === "needs_login") {
    return `CLI 引擎「${acpProvider.label}」尚未登录授权，请在模型设置中完成登录，未自动切换模型。`;
  }
  if (!acpProvider.ready || !acpProvider.launchCommand) {
    return `CLI 引擎「${acpProvider.label}」尚未就绪，请在模型设置中核对安装、适配器或登录状态，未自动切换模型。`;
  }
  return undefined;
}

/** A model list is a picker, not a whitelist. Effort follows the default only for that exact instance and model. */
function route(
  prefs: Preferences,
  profiles: readonly ApiProviderProfile[],
  provider: string,
  modelId?: string | null,
  effort?: string | null,
  acpProviders?: readonly ProviderInfo[]
): CoreRoute {
  if (!provider) {
    return {
      provider: "",
      model: "",
      thoughtLevel: null,
      engine: hash("", "", null),
      unavailable: "请在设置中选择脉络引擎和模型",
    };
  }
  if (!provider.startsWith("api:")) {
    const acpProvider = acpProviders?.find((p) => p.id === provider);
    const model = modelId?.trim() || "default";
    const matches = provider === prefs.defaultProviderId && (!modelId || modelId === prefs.defaultModelId);
    const thoughtLevel = effort || (matches ? prefs.defaultThoughtLevel : null);
    const engine = hash(
      "acp",
      provider,
      model,
      thoughtLevel,
      acpProvider?.ready ?? false,
      acpProvider?.cliPath ?? null,
      acpProvider?.launchCommand ?? null,
      acpProvider?.launchArgs ?? []
    );
    return {
      provider,
      kind: "acp",
      acpProvider,
      model,
      thoughtLevel,
      engine,
      unavailable: unavailableAcp(provider, acpProvider),
    };
  }
  const candidates = profiles.filter((p) => "api:" + p.id === provider);
  // Snapshot the selected credentials. An in-place edit must not also rewrite the previous grant.
  const item = candidates.length === 1 && candidates[0].enabled ? candidates[0] : undefined;
  const profile = item && { ...item, headers: item.headers && { ...item.headers } };
  const fallback = profile?.defaultModel || profile?.models[0] || "";
  const model = modelId || fallback;
  const matches =
    provider && model && provider === prefs.defaultProviderId && model === (prefs.defaultModelId || fallback);
  const thoughtLevel = effort || (matches ? prefs.defaultThoughtLevel : null);
  const engine = hash(provider, model, thoughtLevel, profile?.enabled, profile?.baseUrl, profile?.protocol);
  return {
    provider,
    kind: "api",
    profile,
    model,
    thoughtLevel,
    engine,
    unavailable: unavailableApi(profile, model),
  };
}

export function coreProvider(
  prefs: Preferences,
  profiles: readonly ApiProviderProfile[],
  acpProviders?: readonly ProviderInfo[]
): CorePlan {
  if (prefs.loomBackgroundDeferred && !prefs.loomBackgroundProviderId) {
    return {
      ...route(prefs, profiles, ""),
      provider: null,
      unavailable: "已暂停模型整理，请在「设置 → Loomi」选择整理模型。",
    };
  }
  const autoFallback =
    prefs.defaultProviderId === undefined
      ? profiles.find((p) => p.enabled && !p.credentialsUnavailable)
      : undefined;
  const provider =
    prefs.loomBackgroundProviderId ||
    prefs.defaultProviderId ||
    (autoFallback ? "api:" + autoFallback.id : null);
  const primary = route(
    prefs,
    profiles,
    provider ?? "",
    prefs.loomBackgroundProviderId ? prefs.loomBackgroundModelId : prefs.defaultModelId,
    prefs.loomBackgroundThoughtLevel,
    acpProviders
  );
  const effPrivacy = resolveEffectivePrivacyModel(prefs, "loomi");
  const privacy = effPrivacy.providerId
    ? route(prefs, profiles, effPrivacy.providerId, effPrivacy.modelId, effPrivacy.thoughtLevel, acpProviders)
    : undefined;
  const light = prefs.loomLightProviderId
    ? route(
        prefs,
        profiles,
        prefs.loomLightProviderId,
        prefs.loomLightModelId,
        prefs.loomLightThoughtLevel,
        acpProviders
      )
    : undefined;
  const unavailable = primary.unavailable ?? (light?.unavailable && "初筛模型不可用。" + light.unavailable);
  const engineParts = [primary.engine, light?.engine, privacy?.engine, effPrivacy.privacyModeEnabled];
  const combinedEngine =
    light || privacy || !effPrivacy.privacyModeEnabled ? hash(...engineParts) : primary.engine;
  return {
    ...primary,
    provider,
    ...(light ? { light } : {}),
    ...(privacy ? { privacy } : {}),
    privacyModeEnabled: effPrivacy.privacyModeEnabled,
    privacyInherited: effPrivacy.inherited,
    ...(light || privacy || !effPrivacy.privacyModeEnabled ? { primaryEngine: primary.engine } : {}),
    engine: combinedEngine,
    unavailable,
  };
}

export function coreRoute(plan: CorePlan, stage: Request["stage"]): CoreRoute {
  const {
    light,
    privacy: _privacy,
    privacyModeEnabled: _pm,
    privacyInherited: _pi,
    provider,
    primaryEngine,
    ...primary
  } = plan;
  check(provider && !plan.unavailable, plan.unavailable ?? "所选模型不可用");
  check(["S1", "S2", "S3", "S4"].includes(stage), "未知推理阶段");
  return stage === "S1" && light ? light : { ...primary, provider, engine: primaryEngine ?? primary.engine };
}

export function sameCorePlanCredentials(a: CorePlan, b: CorePlan) {
  return (
    sameCoreCredentials(a.profile, b.profile) &&
    sameCoreCredentials(a.light?.profile, b.light?.profile) &&
    sameCoreCredentials(a.privacy?.profile, b.privacy?.profile)
  );
}

// Credentials are compared in the host only. They must never be part of the stored engine key.
export function sameCoreCredentials(a?: ApiProviderProfile, b?: ApiProviderProfile) {
  return (
    hash(a?.apiKey, a?.headers, a?.credentialsUnavailable) ===
    hash(b?.apiKey, b?.headers, b?.credentialsUnavailable)
  );
}

// A saved provider ID can outlive a change of server or account. Only opaque, per-process
// IDs go to the composer. No credentials, digests, or chat instances belong in the Loom DB.
type Connection = { signature: string; id: string };
const connections = new WeakMap<object, Map<string, Connection>>();
export function observeChatInstances(host: object, profiles: readonly ApiProviderProfile[]) {
  const prior = connections.get(host);
  const active = new Map<string, Connection>();
  for (const profile of profiles) {
    if (!profile.enabled || profile.credentialsUnavailable) continue;
    const provider = "api:" + profile.id;
    const signature = hash(profile.protocol, profile.baseUrl, profile.apiKey, profile.headers);
    const previous = prior?.get(provider);
    active.set(provider, previous?.signature === signature ? previous : { signature, id: randomUUID() });
  }
  const changed = prior && (prior.size !== active.size || [...active].some(([k, v]) => prior.get(k) !== v));
  connections.set(host, active);
  const ids = Object.fromEntries([...active].map(([k, v]) => [k, v.id]));
  return { ids, changed };
}
