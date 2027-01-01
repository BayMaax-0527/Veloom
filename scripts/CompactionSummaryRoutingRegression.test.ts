import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import { captureApiRecipient } from "../apps/desktop/src/ChatRecipient.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import type { ApiProviderProfile } from "../packages/shared/src/Types.js";

const stub =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={};" +
      "export class Notification { static isSupported() { return false; } }"
  );
const hook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: stub } : next(name, context);
  },
});
const { net } = (await import(stub)) as { net: { fetch: typeof fetch } };
const { compactSessionHistory } = await import("../apps/desktop/src/SettingsSystemIpc.js");
const { invalidateSessionApprovals } = await import("../apps/desktop/src/MainRuntime.js");
hook.deregister();

function makeFixture(t: TestContext) {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("summary-routing", process.cwd());
  const session = db.createSession(project.id, "api:p", "source");
  const id = session.id;
  const profile: ApiProviderProfile = {
    id: "p",
    name: "Primary",
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid/v1",
    apiKey: "primary-key",
    enabled: true,
    defaultModel: "m",
    models: ["m"],
  };
  const other: ApiProviderProfile = {
    id: "other",
    name: "Summary",
    protocol: "openai-compatible",
    baseUrl: "https://other.invalid/v1",
    apiKey: "other-key",
    enabled: true,
    defaultModel: "s",
    models: ["s"],
  };
  const profiles = [profile, other];
  const requests: Array<{ url: string; body: string }> = [];
  const rt = {
    db,
    configStore: {
      listApiProfiles: async () => profiles,
      getPermissionPolicy: async () => ({ ...DEFAULT_PERMISSION_POLICY }),
    },
    activeTurns: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    apiSessionApprovedPermissions: new Map(),
    liveSessions: new Map(),
    liveSessionRevision: 0,
    sessionRevisions: new Map(),
    sessionConfigUpdates: new Map(),
    deferredSessionReloads: new Set(),
    cachedPreferences: {
      summaryProviderId: "api:other",
      summaryModelId: "s",
      privacyModeEnabled: true,
      agent: { autoCompactKeepRecentMessages: 2, autoCompactEnabled: true },
      notifications: {},
    },
    mainWindow: {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: () => {} },
    },
  } as unknown as MainRuntime;
  net.fetch = async (url, init) => {
    const body = String(init?.body ?? "");
    requests.push({ url: String(url), body });
    const phoneMatch = body.match(/\[\[VPII_[0-9a-f]{8}_PHONE_\d+\]\]/);
    const reply = phoneMatch ? `摘要：请联系 ${phoneMatch[0]}` : "摘要：已完成核对";
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  };
  const pair = (n: number, firstUser = "user0_normal") => {
    for (let i = 0; i < n; i++) {
      db.addMessage({
        sessionId: id,
        role: "user",
        content: i === 0 ? firstUser : `user${i}_topic`,
        providerId: session.providerId,
      });
      db.addMessage({
        sessionId: id,
        role: "assistant",
        content: `assistant${i}_reply`,
        providerId: session.providerId,
      });
    }
  };
  return { db, rt, id, session, profile, other, profiles, requests, pair };
}

test("verified API session routes compaction to explicit enabled summaryProviderId", async (t) => {
  const { rt, id, session, profile, requests, pair } = makeFixture(t);
  pair(5);
  captureApiRecipient(rt, session, profile)();
  const res = await compactSessionHistory(rt, id);
  assert.equal(res.ok, true, res.error);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^https:\/\/other\.invalid\/v1\//);
  assert.match(requests[0].body, /"model":"s"/);
});

test("unverified, mutated or revoked current session blocks compaction even with summaryProviderId", async (t) => {
  const { db, rt, id, session, profile, requests, pair } = makeFixture(t);
  pair(5);
  const original = db.listMessages(id);
  const expectBlocked = async () => {
    const res = await compactSessionHistory(rt, id);
    assert.equal(res.ok, false);
    assert.equal(requests.length, 0);
    assert.deepEqual(db.listMessages(id), original);
  };
  await expectBlocked();
  captureApiRecipient(rt, session, profile)();
  profile.apiKey = "changed-key";
  await expectBlocked();
  profile.apiKey = "primary-key";
  profile.baseUrl = "https://changed.invalid/v1";
  await expectBlocked();
  profile.baseUrl = "https://example.invalid/v1";
  invalidateSessionApprovals(rt, id);
  await expectBlocked();
});

test("local_only material with cloud summaryProviderId degrades to local extractive summary", async (t) => {
  const { db, rt, id, session, profile, requests, pair } = makeFixture(t);
  pair(5, "包含仅本机薪资方案的讨论");
  db.markMessageBlocks(db.listMessages(id)[0].id, [
    { id: "n-local", type: "notice", title: "仅本机处理", severity: "info", description: "local_only" },
  ]);
  captureApiRecipient(rt, session, profile)();
  const res = await compactSessionHistory(rt, id);
  assert.equal(res.ok, true, res.error);
  assert.equal(requests.length, 0);
});

test("private transcript sent to cloud summaryProviderId masks PII on wire and restores locally", async (t) => {
  const { db, rt, id, session, profile, requests, pair } = makeFixture(t);
  pair(5, "请记录客户手机号 13812345678 以便回访");
  captureApiRecipient(rt, session, profile)();
  const res = await compactSessionHistory(rt, id);
  assert.equal(res.ok, true, res.error);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^https:\/\/other\.invalid\/v1\//);
  assert.doesNotMatch(requests[0].body, /13812345678/);
  assert.match(requests[0].body, /\[\[VPII_[0-9a-f]{8}_PHONE_\d+\]\]/);
  const latest = db
    .listMessages(id)
    .map((m) => m.content)
    .join("\n");
  assert.match(latest, /13812345678/);
});
