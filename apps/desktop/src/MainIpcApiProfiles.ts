import { z } from "zod";
import { fetchApiModels, testApiProfile } from "@veloom/acp-gateway";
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
export function registerApiProfiles(rt: MainRuntime) {
  const handle = createScopedIpcRegistrar(rt, "main-only");
  const idArg = z.tuple([z.string().min(1)]);
  const idAndBoolArgs = z.tuple([z.string().min(1), z.boolean()]);
  handle("veloom:providers:listApiProfiles", () => rt.configStore.listApiProfiles());
  async function changeApiProfile(id: string, save: () => Promise<ApiProviderProfile[]>) {
    const previous = await rt.configStore.listApiProfiles().catch(() => null);
    const updated = await save();
    rt.providerConfigCache.delete(`api:${id}`);
    invalidateTaskApprovals(rt);
    const before = previous && coreProvider(rt.cachedPreferences, previous);
    const after = coreProvider(rt.cachedPreferences, updated);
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
    )
      sendEvent(rt, { type: "approvals_cleared", providerId: "api:" + id });
    const { changed } = observeChatInstances(rt, updated);
    if (
      !before ||
      before.engine !== after.engine ||
      !sameCorePlanCredentials(before, after) ||
      rt.loomCore.usesReader?.("api:" + id)
    ) {
      await rt.loomCore.settingsChanged();
    } else if (changed) notifyLoom2Updated(rt, GLOBAL_LOOM_ID, "chat-instance");
    return updated;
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
  handle("veloom:providers:testApiProfile", (_e, profile: ApiProviderProfile) =>
    testApiProfile(profile, electronFetch)
  );
  handle(
    "veloom:providers:fetchApiModels",
    (_e, profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "headers">) =>
      fetchApiModels(profile, electronFetch)
  );
  handle("veloom:providers:securityStatus", () => ({
    keychainEncrypted: rt.configStore.isKeychainEncryptionActive(),
  }));
}
