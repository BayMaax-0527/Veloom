import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { restoreConfig, sanitizeConfig } from "../apps/desktop/src/BackupConfig.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { readProject } from "../apps/desktop/src/CoreSources.js";
import { readChat } from "../apps/desktop/src/CoreChatSource.js";
import {
  exportSanitizedBackupBuffer,
  restoreSanitizedBackupBuffer,
} from "../apps/desktop/src/BackupDiagnostics.js";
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

test("project selection and refresh use the same root exclusions without indexing nested outputs", async (t) => {
  const root = isolatedRoot(t),
    dataDir = join(root, "App", "Data");
  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  t.after(() => db.close());
  const rt = Object.assign(runtime([profile]), { db, dataDir });
  const accepted = ["Monthly", "Vendor", "Release", "Build", "Dist", "Target", "Coverage"];
  for (const name of [...accepted, "Backups", ".hidden", "secrets", "credentials", "veloom-data", "Loom"]) {
    const path = join(root, "Work", name, "Report");
    await mkdir(join(path, "Build"), { recursive: true });
    await writeFile(join(path, "Review.md"), "approved");
    await writeFile(join(path, "Build", "generated.md"), "not approved");
    db.upsertProject(name, path);
  }
  const { options } = await findAccess(rt, owner, 0, true);
  assert.deepEqual(options.projects.map((p) => p.name).sort(), accepted.sort());
  const selection = { ...owner, projectIds: options.projects.map((p) => p.id) };
  const initial = await findAccess(rt, selection, 1, true);
  const next = await findAccess(rt, selection, 2, false, initial.auth);
  for (const project of options.projects) {
    const b = next.auth.bindings.find((b) => b.account === project.id);
    assert.ok(b, project.name);
    const names: string[] = [];
    for await (const page of readProject(
      b,
      project,
      new Date(Date.now() + 1000).toISOString(),
      new AbortController().signal
    )) {
      names.push(...page.items.map((x) => x.title));
    }
    assert.deepEqual(names, ["Review.md"]);
  }
});

test("repeated restores and reopen cannot reauthorize opted-out or archived chats via explicit or automatic selection", async (t) => {
  const root = isolatedRoot(t),
    dataDir = join(root, "App", "Data"),
    path = join(root, "Work");
  await mkdir(path);
  const file = join(dataDir, "veloom.sqlite");
  let db = new VeloomDatabase(file);
  t.after(() => db.close());
  const rt = Object.assign(runtime([profile]), { db, dataDir });
  const project = db.upsertProject("Work", path);
  const chats = ["closed", "archived"].map((name) => db.createSession(project.id, "api:fixture", name));
  for (const chat of chats) db.updateSessionConfig(chat.id, { loomReferenceEnabled: true });
  const explicit = { ...owner, chatIds: chats.map((c) => c.id) };
  const automatic = { ...owner, projectIds: [project.id], autoProjectChats: true };
  const previous = await Promise.all([explicit, automatic].map((scope) => findAccess(rt, scope, 1, true)));
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir, conversationScope: "loom_only" });
  db.updateSessionConfig(chats[0]!.id, { loomReferenceEnabled: false });
  db.setSessionArchived(chats[1]!.id, true);
  for (const chat of chats) db.addMessage({ sessionId: chat.id, role: "user", content: "private ABC-93" });
  for (let i = 0; i < 2; i++)
    assert.ok((await restoreSanitizedBackupBuffer({ dataDir, zipBuffer: buffer })).ok);
  db.close();
  db = new VeloomDatabase(file);
  rt.db = db;
  assert.equal(db.getSession(chats[0]!.id)?.loomReferenceEnabled, false);
  assert.equal(db.getSession(chats[1]!.id)?.archived, true);
  for (const [index, scope] of [explicit, automatic].entries()) {
    const before = previous[index]!.auth;
    const stale = before.bindings.filter((b) => b.category === "chat");
    assert.equal(stale.length, 2);
    const after = await findAccess(rt, scope, 2, false, before);
    assert.equal(
      after.auth.bindings.some((b) => b.category === "chat"),
      false
    );
    for (const b of stale)
      await assert.rejects(
        readChat(db, b, new Date().toISOString(), new AbortController().signal, []).next(),
        /未开启脉络或已归档/
      );
  }
});
