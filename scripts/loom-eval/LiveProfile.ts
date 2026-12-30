import { join } from "node:path";
import { detectProviders } from "@veloom/acp-gateway";
import { ConfigStore, DEFAULT_APP_PREFERENCES, type SecretCodec } from "@veloom/config-store";
import { decodeApiProfile, readApiProfilesOp } from "@veloom/config-store/StoreProfiles.js";
import { hash, matchesReportedModel } from "@veloom/context-loom/core/Contracts";
import { isBlockedCliProviderId, isBlockedModelId } from "@veloom/shared/BlockedProviders.js";
import type { ApiProviderProfile, AppPreferences, ProviderInfo } from "@veloom/shared/CoreTypes.js";
import { type CoreRoute, coreProvider } from "../../apps/desktop/src/CoreProvider.js";

export const EVAL_PROVIDERS = ["opencode", "api:opencode"] as const;
export type EvalProviderId = (typeof EVAL_PROVIDERS)[number];

export const EVAL_THOUGHT_LEVELS = ["off", "none", "minimal", "low", "medium", "high", "max"] as const;
export type EvalThoughtLevel = (typeof EVAL_THOUGHT_LEVELS)[number];

export const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

const SAFE_VARIANT_SUFFIX_RE =
  /^(?:-(?:free|preview|latest|beta|rc\d*|exp|\d{4,8}|v\d+(?:-\d+)*)|[:@][a-z0-9._-]{1,48})+$/i;

export interface SelectedLiveProfile {
  kind: "api" | "acp";
  provider: EvalProviderId;
  /**
   * Decoded API profile when `kind === "api"`.
   * For `kind === "acp"`, a disabled non-secret stub is returned so legacy API-only callers
   * (`LiveCore.ts`, `LiveMemory.ts`) remain type-safe and fail closed if invoked in ACP mode.
   */
  profile: ApiProviderProfile;
  acpProvider?: ProviderInfo;
  model: string;
  thoughtLevel: string | null;
  route: CoreRoute;
  preferences: AppPreferences;
}

export interface SelectedProfileResolutionInput {
  env: NodeJS.ProcessEnv;
  prefs: AppPreferences;
  apiProfiles: readonly ApiProviderProfile[];
  acpProviders?: readonly ProviderInfo[];
  decodeProfile?: (profile: ApiProviderProfile) => ApiProviderProfile;
}

export interface SelectedProfileRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  codec?: SecretCodec;
  detectAcpProviders?: (prefs: AppPreferences) => Promise<ProviderInfo[]>;
}

export function normalizeEvalProvider(raw?: string | null): EvalProviderId | null {
  const trimmed = (raw ?? "").trim().toLowerCase();
  if (!trimmed) return null;
  if (isBlockedCliProviderId(trimmed)) {
    throw new Error(`测试引擎受策略禁止：${trimmed}`);
  }
  if ((EVAL_PROVIDERS as readonly string[]).includes(trimmed)) {
    return trimmed as EvalProviderId;
  }
  throw new Error(`VELOOM_EVAL_PROVIDER 仅支持 ${EVAL_PROVIDERS.join(" | ")}（收到：${trimmed}）`);
}

export function normalizeEvalThoughtLevel(raw?: string | null): EvalThoughtLevel | null {
  const trimmed = (raw ?? "").trim().toLowerCase();
  if (!trimmed) return null;
  if ((EVAL_THOUGHT_LEVELS as readonly string[]).includes(trimmed)) {
    return trimmed as EvalThoughtLevel;
  }
  throw new Error(`VELOOM_EVAL_THOUGHT_LEVEL 仅支持 ${EVAL_THOUGHT_LEVELS.join(" | ")}（收到：${trimmed}）`);
}

export function validateEvalModelId(raw?: string | null): string {
  const model = (raw ?? "").trim();
  if (!model || !SAFE_MODEL_ID_RE.test(model)) {
    throw new Error("VELOOM_EVAL_MODEL 必须为合法的模型标识");
  }
  if (isBlockedModelId(model)) {
    throw new Error(`测试模型受策略禁止：${model}`);
  }
  return model;
}

function stripProviderSlug(modelId: string): string {
  return modelId
    .trim()
    .toLowerCase()
    .replace(/^(?:[a-z0-9._-]+\/)+/i, "")
    .replace(/(\d)\.(\d)/g, "$1-$2");
}

/**
 * Flexible evaluation model matcher allowing provider prefixes (`opencode/`),
 * release tags (`-1214`, `-free`), and canonical aliases while blocking policy-prohibited
 * models and silent tier downgrades (e.g. `gpt-4o` -> `gpt-4o-mini`).
 */
export function matchesEvalModelId(requested: string, candidate: string): boolean {
  const reqRaw = requested.trim();
  const candRaw = candidate.trim();
  if (!reqRaw || !candRaw) return false;
  if (isBlockedModelId(reqRaw) || isBlockedModelId(candRaw)) return false;
  if (reqRaw.toLowerCase() === candRaw.toLowerCase()) return true;
  if (matchesReportedModel(reqRaw, candRaw) || matchesReportedModel(candRaw, reqRaw)) return true;
  const reqSlug = stripProviderSlug(reqRaw);
  const candSlug = stripProviderSlug(candRaw);
  if (!reqSlug || !candSlug) return false;
  if (reqSlug === candSlug) return true;
  if (candSlug.startsWith(reqSlug)) {
    return SAFE_VARIANT_SUFFIX_RE.test(candSlug.slice(reqSlug.length));
  }
  if (reqSlug.startsWith(candSlug)) {
    return SAFE_VARIANT_SUFFIX_RE.test(reqSlug.slice(candSlug.length));
  }
  return false;
}

function createDisabledAcpCompatProfile(providerId: EvalProviderId, model: string): ApiProviderProfile {
  return {
    id: providerId,
    name: "OpenCode CLI (ACP)",
    protocol: "openai-compatible",
    baseUrl: "",
    apiKey: "",
    credentialsUnavailable: true,
    defaultModel: model,
    models: [model],
    enabled: false,
  };
}

export function resolveLiveProfileSelection(input: SelectedProfileResolutionInput): SelectedLiveProfile {
  const { env, prefs, apiProfiles, acpProviders, decodeProfile } = input;
  const explicitProvider = normalizeEvalProvider(env.VELOOM_EVAL_PROVIDER);
  const prefProviderRaw = prefs.loomBackgroundProviderId || prefs.defaultProviderId || null;
  const providerId = explicitProvider ?? normalizeEvalProvider(prefProviderRaw);
  if (!providerId) {
    throw new Error("配置与锁定的测试服务不一致（仅支持 opencode 或 api:opencode）");
  }

  const explicitThoughtLevel = normalizeEvalThoughtLevel(env.VELOOM_EVAL_THOUGHT_LEVEL);
  const requestedModelRaw = (env.VELOOM_EVAL_MODEL ?? "").trim();

  if (providerId === "opencode") {
    const configuredModel =
      (prefs.loomBackgroundProviderId === "opencode"
        ? prefs.loomBackgroundModelId
        : prefs.defaultProviderId === "opencode"
          ? prefs.defaultModelId
          : prefs.loomBackgroundModelId) ?? "";
    const model = validateEvalModelId(requestedModelRaw || configuredModel);
    const evalPrefs: AppPreferences = {
      ...prefs,
      loomBackgroundDeferred: false,
      loomBackgroundProviderId: "opencode",
      loomBackgroundModelId: model,
      loomLightProviderId: null,
      loomLightModelId: null,
      loomLightThoughtLevel: null,
      ...(explicitThoughtLevel ? { loomBackgroundThoughtLevel: explicitThoughtLevel } : {}),
    };
    const plan = coreProvider(evalPrefs, apiProfiles, acpProviders);
    if (plan.kind !== "acp" || !plan.acpProvider || plan.acpProvider.id !== "opencode" || plan.unavailable) {
      throw new Error(plan.unavailable ?? "OpenCode CLI 引擎不可用");
    }
    const thoughtLevel = explicitThoughtLevel ?? plan.thoughtLevel ?? null;
    const acpProvider = plan.acpProvider;
    const route: CoreRoute = {
      provider: "opencode",
      kind: "acp",
      acpProvider,
      model,
      thoughtLevel,
      engine: hash(
        "acp",
        "opencode",
        model,
        thoughtLevel,
        acpProvider.ready,
        acpProvider.cliPath ?? null,
        acpProvider.launchCommand ?? null,
        acpProvider.launchArgs ?? []
      ),
    };
    return {
      kind: "acp",
      provider: "opencode",
      profile: createDisabledAcpCompatProfile("opencode", model),
      acpProvider,
      model,
      thoughtLevel,
      route,
      preferences: evalPrefs,
    };
  }

  const configuredModel =
    (prefs.loomBackgroundProviderId === "api:opencode"
      ? prefs.loomBackgroundModelId
      : prefs.defaultProviderId === "api:opencode"
        ? prefs.defaultModelId
        : ""
    )?.trim() ?? "";
  if (!explicitProvider && prefProviderRaw !== "api:opencode") {
    throw new Error("配置与锁定的测试服务不一致");
  }
  const model = validateEvalModelId(requestedModelRaw || configuredModel);
  if (!explicitProvider && configuredModel && !matchesEvalModelId(model, configuredModel)) {
    throw new Error("配置与锁定的测试模型不一致");
  }

  const evalPrefs: AppPreferences = {
    ...prefs,
    loomBackgroundDeferred: false,
    loomBackgroundProviderId: "api:opencode",
    loomBackgroundModelId: model,
    loomLightProviderId: null,
    loomLightModelId: null,
    loomLightThoughtLevel: null,
    ...(explicitThoughtLevel ? { loomBackgroundThoughtLevel: explicitThoughtLevel } : {}),
  };
  const plan = coreProvider(evalPrefs, apiProfiles, acpProviders);
  if (!plan.profile) throw new Error("所选的模型服务不可用");
  const profile = decodeProfile ? decodeProfile(plan.profile) : plan.profile;
  if (!profile.apiKey || profile.credentialsUnavailable) throw new Error("加密配置暂时不可用");
  const thoughtLevel = explicitThoughtLevel ?? plan.thoughtLevel ?? null;
  const route: CoreRoute = {
    provider: "api:opencode",
    kind: "api",
    profile,
    model,
    thoughtLevel,
    engine: hash("api:opencode", model, thoughtLevel, profile.enabled, profile.baseUrl, profile.protocol),
  };
  return {
    kind: "api",
    provider: "api:opencode",
    profile,
    model,
    thoughtLevel,
    route,
    preferences: evalPrefs,
  };
}

/** Opt-in diagnostics only. Read encrypted configuration without triggering a profile migration. */
export async function selectedProfile(
  options: SelectedProfileRuntimeOptions = {}
): Promise<SelectedLiveProfile> {
  const env = options.env ?? process.env;
  const explicitProvider = normalizeEvalProvider(env.VELOOM_EVAL_PROVIDER);
  const configDir = (env.VELOOM_EVAL_CONFIG ?? "").trim();
  if (!configDir && explicitProvider !== "opencode") {
    throw new Error("未提供本轮测试获准使用的配置目录");
  }

  let codec: SecretCodec | undefined = options.codec;
  let prefs: AppPreferences = { ...DEFAULT_APP_PREFERENCES };
  let apiProfiles: ApiProviderProfile[] = [];

  if (configDir) {
    if (!codec) {
      const mod = await import("../../apps/desktop/src/MainRuntimeSystem.js");
      codec = mod.createElectronSecretCodec();
    }
    const store = new ConfigStore(configDir, join(process.cwd(), "plugins"), codec);
    prefs = await store.getAppPreferences();
    const effective =
      explicitProvider ??
      normalizeEvalProvider(prefs.loomBackgroundProviderId || prefs.defaultProviderId || null);
    if (effective === "api:opencode") {
      apiProfiles = await readApiProfilesOp(join(configDir, "api-providers.json"), codec, true);
    }
  }

  const effectiveProvider =
    explicitProvider ??
    normalizeEvalProvider(prefs.loomBackgroundProviderId || prefs.defaultProviderId || null);
  let acpProviders: ProviderInfo[] | undefined;
  if (effectiveProvider === "opencode") {
    acpProviders = options.detectAcpProviders
      ? await options.detectAcpProviders(prefs)
      : await detectProviders(process.cwd(), prefs.cliOverrides, {
          extraSearchDirs: prefs.runtimeEnv?.extraPathDirs,
          extraEnv: prefs.runtimeEnv?.customVars,
        });
  }

  return resolveLiveProfileSelection({
    env,
    prefs,
    apiProfiles,
    acpProviders,
    decodeProfile: codec ? (item) => decodeApiProfile(item, codec!) : undefined,
  });
}
