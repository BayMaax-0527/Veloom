import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { DEFAULT_APP_PREFERENCES, sanitizePreferences } from "../packages/config-store/src/StoreHelpers.js";
import { emptySelection, hash } from "../packages/context-loom/src/core/Contracts.js";
import type { ApiProviderProfile, AppPreferences, ProviderInfo } from "../packages/shared/src/Types.js";
import { buildApiProviderInfo } from "../packages/acp-gateway/src/ApiClient.js";
const cssHooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier.endsWith(".css")
      ? { url: "data:text/javascript,export default {};", shortCircuit: true }
      : next(specifier, context);
  },
});
const { CoreSettingsModels } = await import("../packages/ui/src/components/CoreSettingsModels.js").finally(
  () => cssHooks.deregister()
);

// The real IPC handlers and access checks run against in-memory preferences and a fake Electron transport.
async function desktop() {
  const api =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={isReady:()=>false},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const hook = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: api } : next(name, context);
    },
  });
  try {
    const { registerCoreIpc } = await import("../apps/desktop/src/MainIpcCore.js");
    const { findAccess, ReadSession } = await import("../apps/desktop/src/CoreAccess.js");
    const { net, ipcMain } = (await import(api)) as {
      net: { fetch: typeof fetch };
      ipcMain: Record<string, unknown>;
    };
    return { findAccess, ReadSession, registerCoreIpc, net, ipcMain };
  } finally {
    hook.deregister();
  }
}
const { findAccess, ReadSession, registerCoreIpc, net, ipcMain } = await desktop();
const primary: ApiProviderProfile = {
  id: "chosen",
  name: "接口甲",
  enabled: true,
  protocol: "openai-compatible",
  baseUrl: "https://example.invalid",
  defaultModel: "flash",
  models: ["flash", "plus"],
  thoughtLevels: ["medium", "high"],
  apiKey: "fake",
};
const secondary = { ...primary, id: "other", name: "接口乙" };
const preferred = {
  ...DEFAULT_APP_PREFERENCES,
  defaultProviderId: "api:chosen",
  defaultModelId: null,
  defaultThoughtLevel: "high",
};
const explicit = { loomBackgroundProviderId: "api:chosen", loomBackgroundModelId: "flash" };
function fake(prefs: Partial<AppPreferences> = {}, initial = [primary, secondary]) {
  let profiles = initial;
  let resets = 0;
  const mainFrame = {};
  const webContents = { id: 1, mainFrame, send: () => {} };
  const trustedEvent = { sender: webContents, senderFrame: mainFrame };
  const rt = {
    mainWindow: { isDestroyed: () => false, webContents },
    cachedPreferences: { ...preferred, ...prefs },
    db: {
      listProjects: () => [],
      getUsageStats: () => ({ totals: { costsByCurrency: {} } }),
      recordUsageEvent() {},
    },
    providerConfigCache: new Map(),
    liveSessions: new Map(),
    liveSessionRevision: 0,
    apiSessionApprovedPermissions: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    loomCore: {
      async settingsChanged() {
        resets++;
      },
    },
    configStore: {
      listApiProfiles: async () => profiles,
      listMailAccounts: async () => [],
      loomSwitches: async () => ({ enabled: true, mailEnabled: true, excludedRoot: "" }),
      setAppPreferences: async (patch: Partial<AppPreferences>) => ({ ...rt.cachedPreferences, ...patch }),
      upsertApiProfile: async (p: ApiProviderProfile) =>
        (profiles = [...profiles.filter((x) => x.id !== p.id), p]),
      toggleApiProfile: async (id: string, enabled: boolean) =>
        (profiles = profiles.map((p) => (p.id === id ? { ...p, enabled } : p))),
      deleteApiProfile: async (id: string) => (profiles = profiles.filter((p) => p.id !== id)),
    },
  } as unknown as MainRuntime;
  const handlers = new Map<string, (e: object, ...args: unknown[]) => Promise<unknown>>();
  ipcMain.handle = handlers.set.bind(handlers);
  registerCoreIpc(rt);
  return {
    rt,
    handlers,
    resets: () => resets,
    access: () => findAccess(rt, emptySelection, 0, true),
    set: (patch: Partial<AppPreferences>) =>
      handlers.get("veloom:settings:setPreferences")!(trustedEvent, patch),
    profile: (action: "upsert" | "toggle" | "delete", ...args: unknown[]) =>
      handlers.get("veloom:providers:" + action + "ApiProfile")!(trustedEvent, ...args),
  };
}

test("Deferring Loomi routing survives IPC and reload, suppresses fallback and leaves chat defaults intact", async () => {
  const h = fake({ loomLightProviderId: "api:other" });
  assert.equal((await h.access()).provider, "api:chosen");
  await h.set({ loomBackgroundDeferred: true });
  assert.equal(h.resets(), 1);
  const saved = sanitizePreferences(JSON.parse(JSON.stringify(h.rt.cachedPreferences)));
  assert.equal(saved.defaultProviderId, "api:chosen");
  const reopened = fake(saved);
  const paused = await reopened.access();
  assert.equal(paused.provider, null);
  assert.equal(paused.options.defaultReader, undefined);
  assert.match(paused.options.unavailable ?? "", /暂停模型整理/);
  await reopened.set({ defaultProviderId: "api:other" });
  assert.equal((await reopened.access()).provider, null);
  await reopened.set({
    loomBackgroundDeferred: false,
    loomBackgroundProviderId: "api:chosen",
    loomBackgroundModelId: "plus",
  });
  assert.equal((await reopened.access()).options.model, "plus");
  await reopened.set({ loomBackgroundProviderId: null, loomBackgroundModelId: null });
  assert.equal((await reopened.access()).provider, "api:other");
});

test("T7 following the engine default and explicitly choosing that same model both send the selected effort", async () => {
  for (const prefs of [{}, explicit, { ...explicit, loomBackgroundModelId: null }]) {
    const h = fake(prefs);
    const selected = await h.access();
    assert.equal(selected.options.model, "flash");
    const session = new ReadSession(h.rt, selected);
    const payloads: Array<{ model: string; reasoning_effort?: string }> = [];
    net.fetch = async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      return Response.json({
        model: "flash",
        choices: [{ finish_reason: "stop", message: { content: "{}" } }],
      });
    };
    const request = { stage: "S1", system: "s", input: "test", hash: hash("S1", "s", "test") } as const;
    try {
      await session.handle(
        { token: session.token, id: 1, type: "request", query: { kind: "infer", request } },
        new AbortController().signal
      );
      assert.equal(payloads[0].model, "flash");
      assert.equal(payloads[0].reasoning_effort, "high");
      await h.set({ defaultThoughtLevel: "medium" });
      assert.notEqual((await h.access()).auth.engine, selected.auth.engine);
      await assert.rejects(
        session.handle(
          { token: session.token, id: 2, type: "request", query: { kind: "check" } },
          new AbortController().signal
        ),
        /授权/
      );
    } finally {
      session.close();
    }
  }
});

test("T7 resolution isolates the chosen instance and custom models, including an older list-only API profile", async () => {
  for (const config of [
    { ...explicit, loomBackgroundProviderId: "api:other" },
    { ...explicit, loomBackgroundModelId: "plus" },
    { ...explicit, loomBackgroundModelId: "custom" },
  ]) {
    const a = await fake(config).access();
    assert.equal(a.options.model, config.loomBackgroundModelId);
    assert.equal(a.thoughtLevel, null);
    assert.equal(a.options.unavailable, undefined);
  }
  const missing = await fake({ ...explicit, loomBackgroundProviderId: "api:removed" }).access();
  assert.ok(missing.options.unavailable);
  assert.equal(missing.profile, undefined);
  const legacy = await fake({}, [{ ...primary, defaultModel: "" }]).access();
  assert.equal(legacy.options.model, "flash");
  assert.equal(legacy.thoughtLevel, "high");
});

test("T7 IPC cancels the current generation for an inherited effort change, even with an unchanged model", async () => {
  const h = fake(explicit);
  await h.set({ defaultThoughtLevel: "medium" });
  assert.equal(h.resets(), 1);
  await h.set({ defaultThoughtLevel: "medium", defaultModelId: "flash" });
  assert.equal(h.resets(), 1);
  await h.set({ defaultModelId: "plus" });
  assert.equal(h.resets(), 2);
  await h.set({ defaultThoughtLevel: "high" });
  assert.equal(h.resets(), 2);
});

test("T7 other instances and unused model lists do not interrupt an active run. Endpoint and credential changes do", async () => {
  const h = fake({ ...explicit, defaultProviderId: "api:other" });
  await h.set({ defaultModelId: "plus" });
  await h.set({ defaultThoughtLevel: "medium" });
  await h.profile("upsert", { ...secondary, apiKey: "unrelated" });
  await h.profile("toggle", secondary.id, false);
  await h.profile("delete", secondary.id);
  await h.profile("upsert", { ...primary, models: ["plus"], defaultModel: "plus" });
  assert.equal(h.resets(), 0);
  await h.profile("upsert", { ...primary, apiKey: "rotated" });
  await h.profile("upsert", { ...primary, apiKey: "rotated", headers: { "X-Test": "new" } });
  await h.profile("upsert", {
    ...primary,
    apiKey: "rotated",
    headers: { "X-Test": "new" },
    baseUrl: "https://new.invalid",
  });
  assert.equal(h.resets(), 3);
  await h.profile("toggle", primary.id, false);
  assert.equal(h.resets(), 4);
  await h.profile("toggle", primary.id, true);
  await h.profile("delete", primary.id);
  assert.equal(h.resets(), 6);
});

function controls(providers: ProviderInfo[]) {
  const html = renderToStaticMarkup(
    createElement(CoreSettingsModels, {
      preferences: { ...preferred, ...explicit, loomBackgroundModelId: "custom" },
      providers,
      onNotice() {},
      async onUpdatePreferences() {},
    })
  );
  return [...html.matchAll(/<select[^>]+aria-label="后台 Loomi 整理(?:引擎|模型)"[^>]*>.*?<\/select>/g)].map(
    (m) => m[0]
  );
}

test("T7 settings retain the selected instance and unlisted model when no providers are available", () => {
  const [engine, model] = controls([]);
  assert.match(engine, /<option[^>]*selected[^>]*>api:chosen.*不可用/);
  assert.match(model, /<option[^>]*selected[^>]*>custom.*未在列表/);
});

test("T7 settings never pretend to use the engine default while the selected model list is loading", () => {
  const [, model] = controls([buildApiProviderInfo(primary)]);
  assert.match(model, /<option[^>]*selected[^>]*>custom.*读取中/);
});
test("T7 destination rotates on connection changes without replacing background, and no credential enters the projection", async () => {
  const h = fake(explicit);
  const read = async () => (await h.access()).options.chatInstances;
  const first = await read();
  assert.ok(first?.["api:other"]);
  assert.ok(!JSON.stringify(first).includes(secondary.apiKey));
  await h.profile("upsert", { ...secondary, name: "已改名" });
  assert.deepEqual(await read(), first);
  for (const change of [
    { apiKey: "new-key" },
    { headers: { "X-Account": "different" } },
    { baseUrl: "https://other.invalid" },
  ]) {
    const prior = await read();
    await h.profile("upsert", { ...secondary, ...change });
    const next = await read();
    assert.equal(next?.["api:chosen"], first["api:chosen"]);
    assert.notEqual(next?.["api:other"], prior?.["api:other"]);
  }
  const previous = await read();
  await h.profile("toggle", secondary.id, false);
  await h.profile("toggle", secondary.id, true);
  assert.notEqual((await read())?.["api:other"], previous?.["api:other"]);
  assert.equal(h.resets(), 0);
});

test("T7 chat IPC cannot forward an unbound selection or one from a secondary window", async () => {
  const h = fake(explicit);
  const sender = { mainFrame: {} };
  Object.assign(h.rt, { mainWindow: { webContents: sender, isDestroyed: () => false } });
  const send = h.handlers.get("veloom:chat:send")!;
  const args = ["s", "核对", [{ id: "loom2:one", kind: "loom_note" }]];
  const expected = { projectId: "p", providerId: "api:chosen", modelId: "flash", scopeRevision: 3 };
  for (const [event, extra] of [
    [{ sender, senderFrame: sender.mainFrame }, undefined],
    [{ sender, senderFrame: {} }, expected],
    [{ sender: {}, senderFrame: sender.mainFrame }, expected],
  ] as const) {
    const result = (await send(event, ...args, extra)) as { ok: boolean; error?: string };
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /脉络/);
  }
});
