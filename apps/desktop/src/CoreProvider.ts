import { randomUUID } from "node:crypto";
import { hash } from "../../../packages/context-loom/src/core/Contracts.js";
import type { ApiProviderProfile, AppPreferences } from "../../../packages/shared/src/CoreTypes.js";

type Preferences = Pick<AppPreferences, "defaultProviderId" | "defaultModelId" | "defaultThoughtLevel" |
  "loomBackgroundProviderId" | "loomBackgroundModelId">;

/** Resolve only the selected instance. A model list is a picker, not a whitelist. */
export function coreProvider(prefs: Preferences, profiles: readonly ApiProviderProfile[]) {
  const provider = prefs.loomBackgroundProviderId || prefs.defaultProviderId;
  const profile = profiles.find(p => p.enabled && "api:" + p.id === provider);
  // Match the gateway's default for older profiles that have a list but no explicit default.
  const fallback = profile?.defaultModel || profile?.models[0] || "";
  const model = (prefs.loomBackgroundProviderId ? prefs.loomBackgroundModelId : prefs.defaultModelId) || fallback;
  const thoughtLevel = provider && model && provider === prefs.defaultProviderId && model === (prefs.defaultModelId || fallback)
    ? prefs.defaultThoughtLevel : null;
  const engine = hash(provider ?? "", model, thoughtLevel, profile?.enabled, profile?.baseUrl, profile?.protocol);
  return { provider, profile, model, thoughtLevel, engine };
}

// Credentials are compared in the host only. They must never be part of the stored engine key.
export function sameCoreCredentials(a?: ApiProviderProfile, b?: ApiProviderProfile) {
  return hash(a?.apiKey, a?.headers, a?.credentialsUnavailable) === hash(b?.apiKey, b?.headers, b?.credentialsUnavailable);
}

// A saved provider ID can outlive a change of server or account. Only opaque, per-process
// IDs go to the composer. No credentials, digests, or chat instances belong in the Loom DB.
type Connection = { signature: string; id: string };
const connections = new WeakMap<object,Map<string,Connection>>();
export function observeChatInstances(host: object, profiles: readonly ApiProviderProfile[]) {
  const prior = connections.get(host);
  const active = new Map<string,Connection>();
  for (const profile of profiles) {
    if (!profile.enabled || profile.credentialsUnavailable) continue;
    const provider = "api:" + profile.id;
    const signature = hash(profile.protocol,profile.baseUrl,profile.apiKey,profile.headers);
    const previous = prior?.get(provider);
    active.set(provider, previous?.signature === signature ? previous : { signature, id:randomUUID() });
  }
  const changed = prior && (prior.size !== active.size || [...active].some(([k,v]) => prior.get(k) !== v));
  connections.set(host,active);
  const ids = Object.fromEntries([...active].map(([k,v]) => [k,v.id]));
  return { ids, changed };
}
