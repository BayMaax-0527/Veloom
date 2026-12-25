import { z } from "zod";
import { fetchApiModels, testApiProfile } from "@veloom/acp-gateway";
import { MASKED_SECRET, maskApiProfileForIpc } from "@veloom/config-store";
import { canonicalizeApiProfileId } from "@veloom/config-store/StoreProfiles.js";
import type { ApiProviderProfile } from "@veloom/shared/Types.js";
import { GLOBAL_LOOM_ID } from "@veloom/shared/LoomTypes.js";
import {
  coreProvider,
  observeChatInstances,
  sameCoreCredentials,
  sameCorePlanCredentials,
} from "./CoreProvider.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import {
  type MainRuntime,
  electronFetch,
  invalidateTaskApprovals,
  sendEvent,
  notifyLoom2Updated,
} from "./MainRuntime.js";

function normalizeProfileUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

async function resolveMaskedApiCredentials<
  T extends Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "headers"> & { id?: string },
>(rt: MainRuntime, draft: T): Promise<T> {
  const needsKey = draft.apiKey.trim() === MASKED_SECRET;
  const maskedHeaderKeys = Object.entries(draft.headers ?? {})
    .filter(([, value]) => value === MASKED_SECRET)
    .map(([key]) => key);
  if (!needsKey && maskedHeaderKeys.length === 0) return draft;

  const saved = await rt.configStore.listApiProfiles();
  const targetUrl = normalizeProfileUrl(draft.baseUrl);
  const canonicalDraftId = canonicalizeApiProfileId(draft.id);
  const candidate = draft.id
    ? saved.find(
        (p) =>
          (p.id === draft.id || (canonicalDraftId && p.id === canonicalDraftId)) &&
          p.protocol === draft.protocol &&
          normalizeProfileUrl(p.baseUrl) === targetUrl
      )
    : saved.find((p) => p.protocol === draft.protocol && normalizeProfileUrl(p.baseUrl) === targetUrl);
  if (!candidate) {
    throw new Error("服务地址或协议已变更，请重新填写密钥后再继续");
  }
  const resolvedApiKey = needsKey ? candidate.apiKey : draft.apiKey;
  let resolvedHeaders = draft.headers;
  if (maskedHeaderKeys.length > 0 && draft.headers) {
    const nextHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(draft.headers)) {
      if (v === MASKED_SECRET) {
        if (!candidate.headers || !Object.hasOwn(candidate.headers, k)) {
          throw new Error(`服务地址或协议已变更，请重新填写请求头 ${k}`);
        }
        nextHeaders[k] = candidate.headers[k]!;
      } else {
        nextHeaders[k] = v;
      }
    }
    resolvedHeaders = nextHeaders;
  }
  return { ...draft, apiKey: resolvedApiKey, headers: resolvedHeaders };
}

export function registerApiProfiles(rt: MainRuntime) {
  const handle = createScopedIpcRegistrar(rt, "main-only");
  const idArg = z.tuple([z.string().min(1)]);
  const idAndBoolArgs = z.tuple([z.string().min(1), z.boolean()]);
  handle("veloom:providers:listApiProfiles", () => rt.configStore.listApiProfilesPublic());
  async function changeApiProfile(rawId: string | undefined, save: () => Promise<ApiProviderProfile[]>) {
    const previous = await rt.configStore.listApiProfiles().catch(() => null);
    const updated = await save();
    const affectedIds = new Set<string>();
    const canonical = canonicalizeApiProfileId(rawId);
    if (canonical) affectedIds.add(canonical);
    if (typeof rawId === "string" && rawId.trim() && rawId.trim() !== canonical) {
      affectedIds.add(rawId.trim());
    }
    if (previous) {
      const prevById = new Map(previous.map((p) => [p.id, p]));
      const nextById = new Map(updated.map((p) => [p.id, p]));
      for (const p of updated) {
        const prev = prevById.get(p.id);
        if (!prev || JSON.stringify(prev) !== JSON.stringify(p)) affectedIds.add(p.id);
      }
      for (const p of previous) {
        if (!nextById.has(p.id)) affectedIds.add(p.id);
      }
    }
    for (const id of affectedIds) {
      rt.providerConfigCache.delete(`api:${id}`);
    }
    invalidateTaskApprovals(rt);
    const before = previous && coreProvider(rt.cachedPreferences, previous);
    const after = coreProvider(rt.cachedPreferences, updated);
    let usesAffectedReader = false;
    for (const id of affectedIds) {
      const prior = previous?.find((p) => p.id === id);
      const next = updated.find((p) => p.id === id);
      if (
        !previous ||
        (prior &&
          (!next ||
            prior.enabled !== next.enabled ||
            prior.baseUrl !== next.baseUrl ||
            prior.protocol !== next.protocol ||
            !sameCoreCredentials(prior, next)))
      ) {
        sendEvent(rt, { type: "approvals_cleared", providerId: "api:" + id });
      }
      if (rt.loomCore.usesReader?.("api:" + id)) {
        usesAffectedReader = true;
      }
    }
    const { changed } = observeChatInstances(rt, updated);
    if (
      !before ||
      before.engine !== after.engine ||
      !sameCorePlanCredentials(before, after) ||
      usesAffectedReader
    ) {
      await rt.loomCore.settingsChanged();
    } else if (changed) notifyLoom2Updated(rt, GLOBAL_LOOM_ID, "chat-instance");
    return updated.map(maskApiProfileForIpc);
  }
  handle("veloom:providers:upsertApiProfile", (_e, profile: ApiProviderProfile) =>
    changeApiProfile(profile.id, () => rt.configStore.upsertApiProfile(profile))
  );
  handle(
    "veloom:providers:deleteApiProfile",
    (_e, id: string) => changeApiProfile(id, () => rt.configStore.deleteApiProfile(id)),
    { argsSchema: idArg }
  );
  handle(
    "veloom:providers:toggleApiProfile",
    (_e, id: string, enabled: boolean) =>
      changeApiProfile(id, () => rt.configStore.toggleApiProfile(id, enabled)),
    { argsSchema: idAndBoolArgs }
  );
  handle("veloom:providers:testApiProfile", async (_e, profile: ApiProviderProfile) => {
    try {
      const resolved = await resolveMaskedApiCredentials(rt, profile);
      return await testApiProfile(resolved, electronFetch);
    } catch (err) {
      return { ok: false, latencyMs: 0, error: err instanceof Error ? err.message : String(err) };
    }
  });
  handle(
    "veloom:providers:fetchApiModels",
    async (_e, profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "headers">) => {
      try {
        const resolved = await resolveMaskedApiCredentials(rt, profile);
        return await fetchApiModels(resolved, electronFetch);
      } catch (err) {
        return { ok: false, models: [], error: err instanceof Error ? err.message : String(err) };
      }
    }
  );
  handle("veloom:providers:securityStatus", () => ({
    keychainEncrypted: rt.configStore.isKeychainEncryptionActive(),
  }));
}
