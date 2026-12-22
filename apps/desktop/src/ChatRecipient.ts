import { createHash } from "node:crypto";
import type { ApiProviderProfile, SessionRecord } from "@veloom/shared/Types.js";
import type { MainRuntime } from "./MainRuntime.js";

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
