import { isBlockedApiProfile, isBlockedModelId } from "@veloom/shared/BlockedProviders.js";
import { apiCredentialIssue } from "@veloom/shared/CoreTypes.js";
import { modelSupportsVision } from "@veloom/shared/ModelRegistry.js";
import { isLocalOnlyModelEndpoint } from "@veloom/shared/PrivacyRouting.js";
import type { ApiProviderProfile, ModelRoutingConfig } from "@veloom/shared/Types.js";

export type EndpointPrivacyTier = "local" | "cloud";

export interface FailoverCandidate {
  profile: ApiProviderProfile;
  modelId: string;
  tier: EndpointPrivacyTier;
}

export interface FailoverOutcome<T> {
  value: T;
  candidate: FailoverCandidate;
  switchedFrom: { profileId: string; modelId: string } | null;
  attempts: number;
}

export function classifyProfilePrivacyTier(
  profile: Pick<ApiProviderProfile, "baseUrl">
): EndpointPrivacyTier {
  const trimmed = (profile.baseUrl || "").trim();
  if (!trimmed) return "cloud";
  if (isLocalOnlyModelEndpoint(trimmed)) return "local";
  try {
    const parsed = new URL(`https://${trimmed}`);
    return isLocalOnlyModelEndpoint(parsed.href) ? "local" : "cloud";
  } catch {
    return "cloud";
  }
}

export function isFailoverEligibleError(err: unknown): boolean {
  if (!err) return false;
  const record = err as {
    name?: unknown;
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
  };
  if (record.name === "AbortError") return false;
  const status =
    typeof record.status === "number"
      ? record.status
      : typeof record.statusCode === "number"
        ? record.statusCode
        : null;
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 422) return false;
  if (
    status === 402 ||
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 529
  )
    return true;
  if (record.name === "CircuitOpenError" || record.name === "TimeoutError") return true;
  const code = typeof record.code === "string" ? record.code.toUpperCase() : "";
  if (["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EPIPE", "UND_ERR_CONNECT_TIMEOUT"].includes(code)) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b(?:abort(?:ed)?|cancelled|canceled)\b/i.test(msg)) return false;
  if (
    /(?:(?:HTTP|status|code|返回)\s*[:(/]?\s*|\()\s*(?:400|401|403|404|422)\b|\b(?:invalid[_\s-]?api[_\s-]?key|unauthorized|forbidden)\b/i.test(
      msg
    )
  ) {
    return false;
  }
  return (
    /熔断/.test(msg) ||
    /(?:(?:HTTP|status|code|返回)\s*[:(/]?\s*|\()\s*(?:402|408|429|500|502|503|504|529)\b/i.test(msg) ||
    /\b(?:rate[\s_-]?limit|overloaded|circuit[\s_-]?(?:is\s+)?open|quota[\s_-]?exceeded|insufficient[\s_-]?(?:balance|credits?|quota)|payment[\s_-]?required|service[\s_-]?unavailable|temporarily[\s_-]?unavailable|timeout|timed[\s_-]?out|fetch failed|socket hang up)\b/i.test(
      msg
    )
  );
}

function hasUsableProfileKey(profile: ApiProviderProfile, tier: EndpointPrivacyTier): boolean {
  if (profile.credentialsUnavailable) return false;
  if (apiCredentialIssue(profile, { apiKey: profile.apiKey, headers: profile.headers })) return false;
  if (tier === "local") return true;
  if (profile.apiKey?.trim()) return true;
  if (profile.requiresKey === false) return true;
  if (
    profile.requiredHeaders?.length &&
    profile.requiredHeaders.every((req) =>
      Object.entries(profile.headers ?? {}).some(
        ([k, v]) => k.toLowerCase() === req.toLowerCase() && Boolean(v?.trim())
      )
    )
  ) {
    return true;
  }
  if (
    profile.headers &&
    Object.entries(profile.headers).some(
      ([k, v]) =>
        Boolean(v?.trim()) &&
        /^(?:authorization|x-api-key|api-key|x-goog-api-key|x-auth-token)$/i.test(k.trim())
    )
  ) {
    return true;
  }
  return false;
}

export function resolveFailoverCandidates(params: {
  primaryProfile: ApiProviderProfile;
  primaryModelId?: string | null;
  allProfiles: readonly ApiProviderProfile[];
  routing?: ModelRoutingConfig | null;
}): FailoverCandidate[] {
  const primaryTier = classifyProfilePrivacyTier(params.primaryProfile);
  const primaryModel =
    params.primaryModelId?.trim() ||
    params.primaryProfile.defaultModel?.trim() ||
    (Array.isArray(params.primaryProfile.models) ? params.primaryProfile.models[0]?.trim() : "") ||
    "";
  const result: FailoverCandidate[] = [];
  const seen = new Set<string>();

  const pushCandidate = (profile: ApiProviderProfile, modelId: string) => {
    if (!profile.enabled || !modelId) return;
    if (profile.credentialsUnavailable) return;
    if (isBlockedApiProfile(profile) || isBlockedModelId(modelId)) return;
    const tier = classifyProfilePrivacyTier(profile);
    // HARD PRIVACY INVARIANT: local endpoints NEVER silently fail over to cloud endpoints.
    if (primaryTier === "local" && tier !== "local") return;
    if (!hasUsableProfileKey(profile, tier)) return;
    const key = `${profile.id}\u0000${modelId}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({ profile, modelId, tier });
  };

  pushCandidate(params.primaryProfile, primaryModel);

  const byId = new Map(params.allProfiles.map((p) => [p.id, p]));
  for (const entry of params.routing?.fallbackChain ?? []) {
    const profile = byId.get(entry.profileId);
    if (!profile) continue;
    pushCandidate(profile, entry.modelId);
  }
  return result;
}

export async function runWithSamePrivacyFailover<T>(
  candidates: readonly FailoverCandidate[],
  fn: (candidate: FailoverCandidate, attemptIndex: number) => Promise<T>,
  opts?: {
    signal?: AbortSignal;
    canFailover?: () => boolean;
    onSwitch?: (from: FailoverCandidate, to: FailoverCandidate, error: unknown) => void;
  }
): Promise<FailoverOutcome<T>> {
  if (candidates.length === 0) {
    throw new Error("No eligible failover model candidates available.");
  }
  const primary = candidates[0]!;
  let lastError: unknown;
  for (let i = 0; i < candidates.length; i += 1) {
    opts?.signal?.throwIfAborted();
    const candidate = candidates[i]!;
    try {
      const value = await fn(candidate, i);
      return {
        value,
        candidate,
        switchedFrom: i > 0 ? { profileId: primary.profile.id, modelId: primary.modelId } : null,
        attempts: i + 1,
      };
    } catch (err) {
      lastError = err;
      if (opts?.signal?.aborted) throw err;
      if (opts?.canFailover && !opts.canFailover()) throw err;
      if (i + 1 >= candidates.length || !isFailoverEligibleError(err)) throw err;
      opts?.onSwitch?.(candidate, candidates[i + 1]!, err);
    }
  }
  throw lastError;
}

export function resolveConfiguredLightModelTarget(params: {
  primaryProfile?: ApiProviderProfile | null;
  allProfiles: readonly ApiProviderProfile[];
  routing?: ModelRoutingConfig | null;
  requireLocal?: boolean;
}): FailoverCandidate | null {
  const lightProfileId = params.routing?.lightProfileId?.trim();
  if (!lightProfileId) return null;
  const lightProfile = params.allProfiles.find((p) => p.id === lightProfileId);
  if (!lightProfile || !lightProfile.enabled || lightProfile.credentialsUnavailable) return null;
  const lightModelId =
    params.routing?.lightModelId?.trim() ||
    lightProfile.defaultModel?.trim() ||
    (Array.isArray(lightProfile.models) ? lightProfile.models[0]?.trim() : "") ||
    "";
  if (!lightModelId || isBlockedApiProfile(lightProfile) || isBlockedModelId(lightModelId)) return null;
  const tier = classifyProfilePrivacyTier(lightProfile);
  const mustBeLocal =
    Boolean(params.requireLocal) ||
    Boolean(params.primaryProfile && classifyProfilePrivacyTier(params.primaryProfile) === "local");
  if (mustBeLocal && tier !== "local") return null;
  if (!hasUsableProfileKey(lightProfile, tier)) return null;
  return { profile: lightProfile, modelId: lightModelId, tier };
}

export function resolveConfiguredVisionFallbackTarget(params: {
  primaryProfile: ApiProviderProfile;
  primaryModelId?: string | null;
  allProfiles: readonly ApiProviderProfile[];
  routing?: ModelRoutingConfig | null;
  hasImages: boolean;
}): FailoverCandidate | null {
  if (!params.hasImages) return null;
  const primaryModel =
    params.primaryModelId?.trim() ||
    params.primaryProfile.defaultModel?.trim() ||
    (Array.isArray(params.primaryProfile.models) ? params.primaryProfile.models[0]?.trim() : "") ||
    "";
  if (modelSupportsVision(primaryModel) !== false) return null;
  const visionProfileId = params.routing?.visionFallbackProfileId?.trim();
  if (!visionProfileId) return null;
  const visionProfile = params.allProfiles.find((p) => p.id === visionProfileId);
  if (!visionProfile || !visionProfile.enabled || visionProfile.credentialsUnavailable) return null;
  const visionModelId =
    params.routing?.visionFallbackModelId?.trim() ||
    visionProfile.defaultModel?.trim() ||
    (Array.isArray(visionProfile.models) ? visionProfile.models[0]?.trim() : "") ||
    "";
  if (!visionModelId || isBlockedApiProfile(visionProfile) || isBlockedModelId(visionModelId)) return null;
  if (modelSupportsVision(visionModelId) === false) return null;
  const tier = classifyProfilePrivacyTier(visionProfile);
  if (classifyProfilePrivacyTier(params.primaryProfile) === "local" && tier !== "local") return null;
  if (!hasUsableProfileKey(visionProfile, tier)) return null;
  return { profile: visionProfile, modelId: visionModelId, tier };
}
