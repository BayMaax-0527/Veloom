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
  profiles: readonly ApiProviderProfile[],
  primaryProfile?: ApiProviderProfile | null
): { providerId: ProviderId; profile: ApiProviderProfile; modelId: string } | null {
  const sid = rt.cachedPreferences.summaryProviderId;
  if (sid && isApiProviderId(sid)) {
    const profileId = extractApiProfileId(sid);
    const profile = profiles.find(
      (p) => p.id === profileId && p.enabled && !p.credentialsUnavailable && p.baseUrl.trim().length > 0
    );
    if (!profile) return null;
    const modelId = rt.cachedPreferences.summaryModelId || profile.defaultModel || profile.models[0];
    if (!modelId) return null;
    return { providerId: sid, profile, modelId };
  }
  const lightProfileId = rt.cachedPreferences.modelRouting?.lightProfileId?.trim();
  if (!lightProfileId) return null;
  const lightProfile = profiles.find(
    (p) => p.id === lightProfileId && p.enabled && !p.credentialsUnavailable && p.baseUrl.trim().length > 0
  );
  if (!lightProfile) return null;
  if (
    primaryProfile &&
    isLocalOnlyModelEndpoint(primaryProfile.baseUrl) &&
    !isLocalOnlyModelEndpoint(lightProfile.baseUrl)
  ) {
    return null;
  }
  const lightModelId =
    rt.cachedPreferences.modelRouting?.lightModelId?.trim() ||
    lightProfile.defaultModel ||
    lightProfile.models[0];
  if (!lightModelId) return null;
  return { providerId: `api:${lightProfile.id}`, profile: lightProfile, modelId: lightModelId };
}

export function confirmedRecipientProfile(
  rt: MainRuntime,
  session: Recipient,
  profile: ApiProviderProfile
): boolean {
  const model = session.modelId || profile.defaultModel || profile.models[0];
  return Boolean(
    model &&
      profile.enabled &&
      !profile.credentialsUnavailable &&
      profile.baseUrl.trim() &&
      session.providerId === "api:" + profile.id &&
      recipients.get(rt)?.get(session.id) === binding(rt, session, profile)
  );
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
  const cli = !isApiProviderId(session.providerId);
  const currentProfileId = cli ? null : extractApiProfileId(session.providerId);
  const currentProfile = currentProfileId ? profiles.find((p) => p.id === currentProfileId) : undefined;
  const currentSessionVerified = cli
    ? Boolean(allowedCli() && session.modelId)
    : Boolean(currentProfile && confirmedRecipientProfile(rt, session, currentProfile));

  const privacyEnabled = isPrivacyModeEnabled(prefs);
  const privacyEval = privacyEnabled
    ? evaluatePrivacySignals({
        texts: [transcript],
        hasLocalOnlyMaterial,
        priorTurnPrivacyMarked: hasSessionPrivacyTainted(rt, session.id),
      })
    : { isPrivate: false };

  // Never send compaction transcripts to any unverified/revoked session destination.
  if (!currentSessionVerified) {
    return null;
  }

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

  // Dedicated Summary Model or Light Model Routing in Settings:
  // - For verified API sessions, honor a lighter summaryModelId/lightModelId on the same provider OR an explicit,
  //   enabled, credential-available alternate API summary/light provider configured by the user (never
  //   sending local_only material to a cloud alternate provider).
  // - For verified ACP sessions, honor an explicit configured API summary/light provider if set.
  if (prefs.summaryProviderId || prefs.modelRouting?.lightProfileId?.trim()) {
    if (!cli && prefs.summaryProviderId === session.providerId && currentProfile) {
      const summaryModelId =
        prefs.summaryModelId || session.modelId || currentProfile.defaultModel || currentProfile.models[0];
      if (!summaryModelId) return null;
      const isLocal = isLocalOnlyModelEndpoint(currentProfile.baseUrl);
      return {
        kind: "api",
        providerId: session.providerId,
        profile: currentProfile,
        modelId: summaryModelId,
        explicitConfigured: true,
        maskPii: Boolean(privacyEnabled && privacyEval.isPrivate && !isLocal),
      };
    }
    const explicit = resolveExplicitSummaryApiTarget(rt, profiles, currentProfile);
    if (explicit) {
      const isLocal = isLocalOnlyModelEndpoint(explicit.profile.baseUrl);
      if (hasLocalOnlyMaterial && !isLocal) {
        return { kind: "extractive_only" };
      }
      return {
        kind: "api",
        providerId: explicit.providerId,
        profile: explicit.profile,
        modelId: explicit.modelId,
        explicitConfigured: true,
        maskPii: Boolean(privacyEnabled && privacyEval.isPrivate && !isLocal),
      };
    }
    if (prefs.summaryProviderId) return null;
  }

  // Default "Follow Chat Model": keep strict same-recipient verification.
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
  const modelId = currentProfile ? confirmedSummaryModel(rt, session, currentProfile) : null;
  if (!currentProfile || !modelId) return null;
  const isLocal = isLocalOnlyModelEndpoint(currentProfile.baseUrl);
  return {
    kind: "api",
    providerId: session.providerId,
    profile: currentProfile,
    modelId,
    explicitConfigured: false,
    maskPii: Boolean(privacyEnabled && privacyEval.isPrivate && !isLocal),
  };
}
