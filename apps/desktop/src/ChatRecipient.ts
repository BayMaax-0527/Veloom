import { createHash } from "node:crypto";
import { extractApiProfileId, isApiProviderId } from "@veloom/acp-gateway";
import {
  evaluatePrivacySignals,
  isLocalOnlyModelEndpoint,
  isPrivacyModeEnabled,
} from "@veloom/shared/PrivacyRouting.js";
import type { ApiProviderProfile, ProviderId, ProviderInfo, SessionRecord } from "@veloom/shared/Types.js";
import type { MainRuntime } from "./MainRuntime.js";
import { hasSessionPrivacyTainted, resolveConfiguredPrivacyTarget } from "./TurnPrivacyRouter.js";

type Recipient = Pick<SessionRecord, "id" | "projectId" | "providerId" | "modelId">;

// A successful ordinary turn is evidence of its destination only for this process.
// Never persist credentials or put the fingerprint in renderer payloads, exports or logs.
const recipients = new WeakMap<MainRuntime, Map<string, string>>();

function binding(rt: MainRuntime, session: Recipient, profile: ApiProviderProfile) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        session.projectId,
        session.id,
        session.providerId,
        session.modelId || profile.defaultModel || profile.models[0],
        profile.id,
        profile.protocol,
        profile.baseUrl,
        profile.apiKey,
        Object.entries(profile.headers ?? {}).sort(),
        rt.liveSessionRevision,
        rt.sessionRevisions?.get(session.id),
      ])
    )
    .digest("hex");
}

export function captureApiRecipient(rt: MainRuntime, session: Recipient, profile: ApiProviderProfile) {
  const key = binding(rt, session, profile);
  return () => {
    const known = recipients.get(rt) ?? new Map<string, string>();
    known.set(session.id, key);
    recipients.set(rt, known);
  };
}

export function confirmedSummaryModel(rt: MainRuntime, session: Recipient, profile: ApiProviderProfile) {
  const prefs = rt.cachedPreferences;
  const model = session.modelId || profile.defaultModel || profile.models[0];
  if (
    !model ||
    !profile.enabled ||
    profile.credentialsUnavailable ||
    !profile.baseUrl.trim() ||
    session.providerId !== "api:" + profile.id ||
    (prefs.summaryProviderId &&
      (prefs.summaryProviderId !== session.providerId ||
        (prefs.summaryModelId || profile.defaultModel) !== model)) ||
    recipients.get(rt)?.get(session.id) !== binding(rt, session, profile)
  )
    return null;
  return model;
}

export type ResolvedCompactionTarget =
  | {
      kind: "api";
      providerId: ProviderId;
      profile: ApiProviderProfile;
      modelId: string;
      explicitConfigured: boolean;
      maskPii: boolean;
    }
  | {
      kind: "acp";
      providerId: ProviderId;
      modelId: string;
      explicitConfigured: boolean;
      maskPii: boolean;
    }
  | {
      kind: "extractive_only";
      reason?: string;
    };

export function resolveExplicitSummaryApiTarget(
  rt: MainRuntime,
  profiles: readonly ApiProviderProfile[]
): { providerId: ProviderId; profile: ApiProviderProfile; modelId: string } | null {
  const sid = rt.cachedPreferences.summaryProviderId;
  if (!sid || !isApiProviderId(sid)) return null;
  const profileId = extractApiProfileId(sid);
  const profile = profiles.find(
    (p) => p.id === profileId && p.enabled && !p.credentialsUnavailable && p.baseUrl.trim().length > 0
  );
  if (!profile) return null;
  const modelId = rt.cachedPreferences.summaryModelId || profile.defaultModel || profile.models[0];
  if (!modelId) return null;
  return { providerId: sid, profile, modelId };
}

export function resolveCompactionTarget(params: {
  rt: MainRuntime;
  session: Recipient;
  profiles: readonly ApiProviderProfile[];
  acpProviders: readonly ProviderInfo[];
  transcript: string;
  hasLocalOnlyMaterial: boolean;
  allowedCli: () => boolean;
}): ResolvedCompactionTarget | null {
  const { rt, session, profiles, acpProviders, transcript, hasLocalOnlyMaterial, allowedCli } = params;
  const prefs = rt.cachedPreferences;
  const privacyEnabled = isPrivacyModeEnabled(prefs);
  const privacyEval = privacyEnabled
    ? evaluatePrivacySignals({
        texts: [transcript],
        hasLocalOnlyMaterial,
        priorTurnPrivacyMarked: hasSessionPrivacyTainted(rt, session.id),
      })
    : { isPrivate: false };

  if (privacyEnabled && privacyEval.isPrivate) {
    const privacy = resolveConfiguredPrivacyTarget({
      prefs,
      scope: "chat",
      profiles,
      acpProviders,
    });
    if (privacy.configured) {
      if (!privacy.target) {
        return { kind: "extractive_only", reason: privacy.unavailableError };
      }
      if (privacy.target.profile) {
        const modelId =
          privacy.target.modelId || privacy.target.profile.defaultModel || privacy.target.profile.models[0];
        if (!modelId) return { kind: "extractive_only" };
        const isLocal = isLocalOnlyModelEndpoint(privacy.target.profile.baseUrl);
        return {
          kind: "api",
          providerId: privacy.target.providerId,
          profile: privacy.target.profile,
          modelId,
          explicitConfigured: true,
          maskPii: !isLocal,
        };
      }
      return {
        kind: "acp",
        providerId: privacy.target.providerId,
        modelId: privacy.target.modelId || "",
        explicitConfigured: true,
        maskPii: true,
      };
    }
    if (hasLocalOnlyMaterial) {
      return { kind: "extractive_only" };
    }
  }

  // User explicitly chose a dedicated Summary Model in Settings -> honor it for BOTH ACP & cross-model API sessions.
  if (prefs.summaryProviderId) {
    const explicit = resolveExplicitSummaryApiTarget(rt, profiles);
    if (!explicit) return null;
    const isLocal = isLocalOnlyModelEndpoint(explicit.profile.baseUrl);
    return {
      kind: "api",
      providerId: explicit.providerId,
      profile: explicit.profile,
      modelId: explicit.modelId,
      explicitConfigured: true,
      maskPii: Boolean(privacyEnabled && privacyEval.isPrivate && !isLocal),
    };
  }

  // Default "Follow Chat Model": keep strict same-recipient verification.
  const cli = !isApiProviderId(session.providerId);
  if (cli) {
    if (!allowedCli() || !session.modelId) return null;
    return {
      kind: "acp",
      providerId: session.providerId,
      modelId: session.modelId,
      explicitConfigured: false,
      maskPii: Boolean(privacyEnabled && privacyEval.isPrivate),
    };
  }
  const profileId = extractApiProfileId(session.providerId);
  const profile = profiles.find((p) => p.id === profileId);
  const modelId = profile ? confirmedSummaryModel(rt, session, profile) : null;
  if (!profile || !modelId) return null;
  const isLocal = isLocalOnlyModelEndpoint(profile.baseUrl);
  return {
    kind: "api",
    providerId: session.providerId,
    profile,
    modelId,
    explicitConfigured: false,
    maskPii: Boolean(privacyEnabled && privacyEval.isPrivate && !isLocal),
  };
}
