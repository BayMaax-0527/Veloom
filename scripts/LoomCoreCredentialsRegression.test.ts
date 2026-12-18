import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { restoreConfig, sanitizeConfig } from "../apps/desktop/src/BackupConfig.js";
import { coreCompletion } from "../apps/desktop/src/CoreModel.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { buildApiProviderInfo, testApiProfile } from "../packages/acp-gateway/src/ApiClient.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import type { ApiProviderProfile, MailAccountConfig } from "../packages/shared/src/Types.js";
import { isolatedRoot, owner } from "./fixtures/CoreSamples.js";

async function access() {
  const api =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const imports = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: api } : next(name, context);
    },
  });
  try {
    return (await import("../apps/desktop/src/CoreAccess.js")).findAccess;
  } finally {
    imports.deregister();
  }
}
const findAccess = await access();
const file = "api-providers.json";
const profile: ApiProviderProfile = {
  id: "fixture",
  name: "fixture",
  protocol: "openai-compatible",
  baseUrl: "http://localhost:8100/v1",
  apiKey: "",
  defaultModel: "sample",
  models: ["sample"],
  enabled: true,
};
const mail: MailAccountConfig = {
  id: "inbox",
  name: "复核",
  email: "me@example.test",
  username: "me@example.test",
  enabled: true,
  preset: "custom",
  imapHost: "imap.example.test",
  imapTls: true,
  imapPort: 993,
  smtpHost: "smtp.example.test",
  smtpTls: true,
  smtpPort: 465,
  hasPassword: false,
  password: "",
};
function runtime(profiles: ApiProviderProfile[], accounts: MailAccountConfig[] = []) {
  return {
    cachedPreferences: { loomBackgroundProviderId: "api:fixture", loomBackgroundModelId: "sample" },
    configStore: {
      listApiProfiles: async () => profiles,
      listMailAccounts: async () => accounts,
      loomSwitches: async () => ({ enabled: true, mailEnabled: true }),
    },
    db: { listProjects: () => [] },
  } as unknown as MainRuntime;
}
const codec = {
  isAvailable: () => true,
  encrypt: (s: string) => Buffer.from(s).toString("base64"),
  decrypt: (s: string) => Buffer.from(s, "base64").toString("utf8"),
};
async function checkRequest(item: ApiProviderProfile, blocked: boolean) {
  let sent = 0;
  const run = () =>
    coreCompletion(
      item,
      "sample",
      { stage: "S1", system: "a", input: "b", hash: "test" },
      new AbortController().signal,
      async () => {
        sent++;
        return Response.json({
          model: "sample",
          choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
        });
      }
    );
  const access = await findAccess(runtime([item]), owner, 0, true);
  if (blocked) {
    await assert.rejects(run(), /凭据|密钥/);
    assert.match(access.options.unavailable ?? "", /凭据|密钥/);
  } else {
    assert.equal(access.options.unavailable, undefined);
    assert.equal((await run()).reported, "sample");
  }
  assert.equal(sent, blocked ? 0 : 1);
}

for (const [label, secret] of [
  ["key", { apiKey: "sample-only" }],
  ["header", { headers: { "X-Billing": "sample-only" } }],
] as const)
  test(
    "T7 unreadable " + label + " blocks material before transport without rewriting the source",
    async (t) => {
      const dir = isolatedRoot(t);
      const store = new ConfigStore(dir, dir, codec);
      await store.upsertApiProfile({ ...profile, ...secret });
      const original = await readFile(join(dir, file));
      for (const failed of [
        { ...codec, isAvailable: () => false },
        {
          ...codec,
          decrypt: () => {
            throw new Error("codec offline");
          },
        },
      ]) {
        const [p] = await new ConfigStore(dir, dir, failed).listApiProfiles();
        await checkRequest(p, true);
        assert.deepEqual(await readFile(join(dir, file)), original);
      }
      await checkRequest((await store.listApiProfiles())[0], false);
    }
  );

test("T7 scrubbed profiles require the missing fields, local matching secrets and intentionally keyless models still work", async (t) => {
  const dir = isolatedRoot(t);
  const profiles = [
    { ...profile, apiKey: "temporary-only", headers: { "X-Org": "fixture-org" } },
    { ...profile, id: "key", apiKey: "temporary-only" },
    { ...profile, id: "header", headers: { "X-Org": "fixture-org" } },
    { ...profile, id: "open", headers: { "X-Debug": "" } },
  ];
  const scrubbed = JSON.stringify(sanitizeConfig(file, { profiles }));
  assert.doesNotMatch(scrubbed, /temporary-only|fixture-org/);
  const store = new ConfigStore(dir, dir, codec);
  await writeFile(join(dir, file), restoreConfig(file, Buffer.from(scrubbed)).contents);
  await store.toggleApiProfile("key", true);
  const restored = await store.listApiProfiles();
  for (const p of restored) {
    assert.equal(p.apiKey, "");
    const info = buildApiProviderInfo(p);
    assert.equal(info.ready, p.id === "open");
    assert.equal(Boolean(info.credentialsUnavailable), p.id !== "open");
    if (p.id !== "open") {
      let calls = 0;
      const result = await testApiProfile(p, async () => {
        calls++;
        throw new Error("unexpected network");
      });
      assert.match(result.error || "", /凭据不可用/);
      assert.equal(calls, 0);
    }
    await checkRequest({ ...p, id: profile.id }, p.id !== "open");
  }
  await assert.rejects(store.upsertApiProfile({ ...restored[0], apiKey: "only-key" }), /X-Org/);
  await assert.rejects(store.upsertApiProfile({ ...restored[0], headers: profiles[0].headers }), /API Key/);
  assert.equal((await store.listApiProfiles())[0].credentialsUnavailable, true);
  await store.upsertApiProfile(profiles[0]);
  assert.equal(buildApiProviderInfo((await store.listApiProfiles())[0]).ready, true);
  await checkRequest((await store.listApiProfiles())[0], false);
  const target = isolatedRoot(t);
  const local = { profiles: [profiles[0], { ...profiles[2], apiKey: "local", headers: {} }] };
  const merged = restoreConfig(file, Buffer.from(scrubbed), Buffer.from(JSON.stringify(local)));
  await writeFile(join(target, file), merged.contents);
  const next = await new ConfigStore(target, target).listApiProfiles();
  await checkRequest(next[0], false);
  await checkRequest({ ...next.find((p) => p.id === "header")!, id: profile.id }, true);
});

test("T7 missing mailbox password cannot grant access or unlock restored matter history", async () => {
  const scope = { ...owner, mailIds: [mail.id] };
  const locked = runtime([profile], [mail]);
  const normal = runtime([profile], [{ ...mail, hasPassword: true }]);
  const previous = await findAccess(normal, scope, 0, true);
  assert.equal(previous.auth.bindings.length, 2);
  await assert.rejects(findAccess(locked, scope, 0, true), /邮箱.*(授权|凭据|密码)/);
  const next = await findAccess(locked, scope, 1, false, previous.auth);
  assert.equal(next.auth.bindings.length, 0);
  assert.equal(next.options.selection.mailIds.length, 0);
  assert.match(next.options.scopeIssue ?? "", /来源/);
  assert.match(next.options.mail[0].unavailable ?? "", /授权|凭据|密码/);
  assert.equal((await findAccess(normal, scope, 1, false, next.auth)).auth.bindings.length, 0);
});
