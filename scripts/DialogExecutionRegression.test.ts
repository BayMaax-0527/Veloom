import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { registerHooks } from "node:module";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PermissionOption } from "@agentclientprotocol/sdk";
import { buildApiChatHistory } from "../apps/desktop/src/ChatImageHistory.js";
import { createChatMentionResolver } from "../apps/desktop/src/ChatMentionReferences.js";
import { captureApiRecipient } from "../apps/desktop/src/ChatRecipient.js";
import { buildConversationHandoff } from "../apps/desktop/src/ConversationHistory.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import type { AcpPromptContext } from "../apps/desktop/src/MainAcpPrompts.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type {
  ApiProviderProfile,
  PermissionRequestPayload,
  PromptAttachment,
} from "../packages/shared/src/Types.js";

const stub =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={};" +
      "export class Notification { static isSupported() { return false; } }"
  );
const hook = registerHooks({
  resolve(name, context, next) {
    if (name === "./ComputerUseMonitorHub.js")
      return {
        shortCircuit: true,
        url:
          "data:text/javascript," +
          encodeURIComponent(
            "export class ComputerUseMonitorHub {onPendingAuth(){} onAuthResolved(){} dispose(){}}"
          ),
      };
    return name === "electron" ? { shortCircuit: true, url: stub } : next(name, context);
  },
});
const { net } = (await import(stub)) as { net: { fetch: typeof fetch } };
const { compactSessionHistory } = await import("../apps/desktop/src/SettingsSystemIpc.js");
const { handleAcpPermissionRequest, pickAllowOption } = await import("../apps/desktop/src/MainAcpPrompts.js");
const { requestDirectPermission } = await import("../apps/desktop/src/DirectPermission.js");
const { executeWorkspaceRunCommand } = await import("../apps/desktop/src/WorkspaceToolsCommand.js");
const { hasNativeFileSandbox } = await import("../apps/desktop/src/OsSandboxRunner.js");
const { invalidateSessionApprovals, invalidateTaskApprovals } = await import(
  "../apps/desktop/src/MainRuntime.js"
);
const { ensureComputerUseApprovalBridge, closeComputerUseApprovalBridge } = await import(
  "../apps/desktop/src/ComputerUseApprovalBridge.js"
);
const { readComputerUsePolicy } = await import("../apps/desktop/src/ComputerUseRuntime.js");
const { applyAcpMode } = await import("../apps/desktop/src/MainAcpConfig.js");
const { registerCoreIpc } = await import("../apps/desktop/src/MainIpcCore.js");
const { ProviderConfigCache } = await import("../apps/desktop/src/ProviderConfigCache.js");
const { emptyProviderConfig } = await import("../apps/desktop/src/MainRuntime.js");
const { WebSearchSessionGrantRegistry } = await import("../apps/desktop/src/WebSearchPolicy.js");
const { isolateCodex } = await import("../apps/desktop/src/MainIpcCliAgents.js");
const { BackupDatabaseTransaction, exportDatabase, readBackupDatabases } = await import(
  "../apps/desktop/src/BackupDatabase.js"
);
const { BackupFileTransaction } = await import("../apps/desktop/src/BackupFiles.js");
hook.deregister();

function fixture(t: TestContext) {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("fixture", process.cwd());
  const session = db.createSession(project.id, "api:p", "source");
  const id = session.id;
  const profile: ApiProviderProfile = {
    id: "p",
    name: "fixture",
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid/v1",
    apiKey: "test-only",
    enabled: true,
    defaultModel: "m",
    models: ["m"],
  };
  const profiles = [profile, { ...profile, id: "other", baseUrl: "https://other.invalid/v1" }];
  const cards: PermissionRequestPayload[] = [];
  const requests: string[] = [];
  const policy = {
    ...DEFAULT_PERMISSION_POLICY,
    rememberSessionApprovals: true,
    requireConfirmForShell: true,
    shellAllowPatterns: [],
  };
  const decision = { choose: "allow_once", after: () => {}, notices: [] as string[] };
  const rt = {
    db,
    configStore: { listApiProfiles: async () => profiles, getPermissionPolicy: async () => policy },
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
      agent: { autoCompactKeepRecentMessages: 2, autoCompactEnabled: true },
      notifications: {},
    },
    mainWindow: {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (_channel: string, event: { type: string; request: PermissionRequestPayload }) => {
          if (event.type === "notice") decision.notices.push(JSON.stringify(event));
          if (event.type !== "permission_request") return;
          const card = event.request;
          cards.push(card);
          const item = rt.pendingPermissions.get(card.requestId);
          assert.ok(item, "even synchronous responses must see a pending request");
          rt.pendingPermissions.delete(card.requestId);
          item.resolve(decision.choose);
          decision.after();
        },
      },
    },
  } as unknown as MainRuntime;
  net.fetch = async (url, init) => {
    requests.push(String(url) + " " + String(init?.body));
    assert.equal(init?.redirect, "error");
    return new Response('data: {"choices":[{"delta":{"content":"SUMMARY"}}]}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  };
  function pair(count: number, length = 0) {
    for (let n = 0; n < count; n++)
      for (const role of ["user", "assistant"] as const) {
        db.addMessage({
          sessionId: id,
          role,
          content: role + n + "_" + "x".repeat(length) + "TAIL" + n,
          providerId: session.providerId,
        });
      }
  }
  return { db, project, session, id, profile, profiles, cards, requests, policy, decision, rt, pair };
}

test("C01 retains the newest complete pair including its tail or refuses to send", (t) => {
  const { db, id, pair } = fixture(t);
  pair(5, 820);
  const all = db.listMessages(id);
  const full = buildConversationHandoff(all)!;
  for (const m of all) assert.ok(full.includes(m.content));
  const size = buildConversationHandoff(all.slice(-2))!.length;
  const one = buildConversationHandoff(all, size)!;
  assert.equal(one.length, size);
  assert.ok(one.indexOf(all[8].content) > 0 && one.indexOf(all[9].content) > one.indexOf(all[8].content));
  assert.doesNotMatch(one, /TAIL3/);
  assert.throws(() => buildConversationHandoff(all, size - 1), /最近一轮/);
});

test("C02 filters failed turns before sizing, marks cancellations and rechecks historical references", async (t) => {
  const { db, id, project, pair } = fixture(t);
  pair(1);
  const resolve = createChatMentionResolver(db, "api:p", project.path, project.id);
  const item: PromptAttachment = {
    id: "conversation:" + id,
    kind: "conversation",
    name: "source",
    sessionId: id,
  };
  const [original] = await resolve([item], false);
  const failed = db.addMessage({ sessionId: id, role: "user", content: "FAILED_MARK" });
  const [stale] = await resolve([item], false);
  db.markMessageBlocks(failed.id, [
    { id: "turn-failed", type: "notice", title: "failed", severity: "error", description: "failed" },
  ]);
  const [safe, old, legacy] = await resolve(
    [original, stale, { ...item, resolvedReferenceText: "UNVERIFIED" }],
    true
  );
  assert.equal(safe.resolvedReferenceText, original.resolvedReferenceText);
  assert.match(old.resolvedReferenceText!, /省略/);
  assert.doesNotMatch(JSON.stringify([safe, old, legacy]), /FAILED_MARK|UNVERIFIED/);
  await assert.rejects(resolve([stale], true, true), /重新选择/);
  const all = db.listMessages(id);
  all[1].blocks = [
    { id: "notice-cancelled", type: "notice", title: "生成已中止", severity: "info", description: "stop" },
  ];
  const history = await buildApiChatHistory(
    all,
    () => [],
    { projectRoot: project.path, authorizedLocalPaths: new Set(), assertInsideProject: async (path) => path },
    undefined,
    { maxMessages: 2 }
  );
  assert.equal(history.length, 2);
  for (const value of [buildConversationHandoff(all)!, JSON.stringify(history)]) {
    assert.match(value, /中止/);
    assert.doesNotMatch(value, /FAILED_MARK/);
  }
});

test("C03 absent, changed, revoked and alternate summary recipients never get a request", async (t) => {
  const { db, rt, id, session, profile, profiles, pair, requests } = fixture(t);
  pair(5);
  const original = db.listMessages(id);
  const blocked = async () => {
    for (const options of [{}, { automatic: true }, { allowActiveTurn: true }]) {
      assert.equal((await compactSessionHistory(rt, id, options)).ok, false);
      assert.equal(requests.length, 0);
      assert.deepEqual(db.listMessages(id), original);
    }
  };
  await blocked();
  captureApiRecipient(rt, session, profile)();
  profiles.shift();
  await blocked();
  profiles.push(profile);
  rt.cachedPreferences.summaryProviderId = "api:missing";
  await blocked();
  rt.cachedPreferences.summaryProviderId = null;
  profile.apiKey = "changed";
  await blocked();
  profile.apiKey = "test-only";
  profile.baseUrl = "https://changed.invalid/v1";
  await blocked();
  profile.baseUrl = "https://example.invalid/v1";
  invalidateSessionApprovals(rt, id);
  await blocked();
  db.updateSessionConfig(id, { providerId: "opencode" });
  await blocked();
});

test("C03 verified API receives only the older range, no failed text, and cancellation preserves originals", async (t) => {
  const { db, rt, id, session, profile, pair, requests } = fixture(t);
  pair(5);
  db.markMessageBlocks(db.listMessages(id)[2].id, [
    { id: "turn-failed", type: "notice", title: "failed", severity: "error", description: "failed" },
  ]);
  captureApiRecipient(rt, session, profile)();
  assert.equal((await compactSessionHistory(rt, id, { signal: AbortSignal.abort() })).ok, false);
  assert.equal(requests.length, 0);
  assert.equal(db.listMessages(id).length, 10);
  const result = await compactSessionHistory(rt, id);
  assert.equal(result.ok, true, result.error);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /example\.invalid.*user0_/);
  assert.doesNotMatch(requests[0], /user1_|TAIL4|other\.invalid/);
  assert.match(result.summary!, /SUMMARY/);
});

test("T04 commands bind remembered approval to the actual cwd and environment without exposing values", async (t) => {
  const { rt, id, decision, cards, project } = fixture(t);
  const native = hasNativeFileSandbox();
  decision.choose = "allow_always";
  const keys: string[] = [];
  const cases = ["apps|private-a", "apps|private-a", "packages|private-a", "packages|private-b"];
  for (const [cwd, tenant] of cases.map((s) => s.split("|"))) {
    let approved = false;
    await executeWorkspaceRunCommand({
      projectRoot: project.path,
      args: { command: "node --version", cwd },
      runtimeEnv: { extraPathDirs: [], customVars: { TENANT: tenant } },
      resolveProjectTarget: async (path) => path,
      permit: async (req) => {
        assert.doesNotMatch(req.rememberKey!, /private/);
        keys.push(req.rememberKey!);
        if (!native) assert.deepEqual([req.requireLiveConfirm, req.onceOnly], [true, true]);
        approved = await requestDirectPermission(rt, id, req);
        return false;
      },
      denied: () => ({ outputText: "dry run" }),
    });
    assert.equal(approved, native);
  }
  assert.deepEqual([keys[0], cards.length], [keys[1], native ? 3 : 4]);
  assert.ok(keys[1] !== keys[2] && keys[2] !== keys[3]);
});

test("T05 T06 immediate responses, two conversations, A → B → A and revocation before cache writeback", async (t) => {
  const { rt, id, cards, decision } = fixture(t);
  const req = { kind: "other", title: "sample", summary: "sample", permKey: "sample" };
  decision.choose = "allow_always";
  const ask = (sid: string) => requestDirectPermission(rt, sid, req);
  assert.ok(await ask(id));
  assert.ok(await ask(id));
  assert.ok(await ask("separate"));
  assert.equal(cards.length, 2);
  invalidateSessionApprovals(rt, id);
  invalidateSessionApprovals(rt, id);
  assert.ok(await ask(id));
  assert.ok(await ask("separate"));
  assert.equal(cards.length, 3);
  invalidateTaskApprovals(rt);
  decision.after = () => invalidateTaskApprovals(rt);
  assert.equal(await ask(id), false);
  assert.equal(rt.apiSessionApprovedPermissions.size, 0);
});

test("T09 T11 ACP prompts require explicit approval and never upgrade a one-time answer", async (t) => {
  const { rt, id, policy, cards, decision, project } = fixture(t);
  const once: PermissionOption = { optionId: "now", name: "once", kind: "allow_once" };
  const always: PermissionOption = { optionId: "forever", name: "always", kind: "allow_always" };
  const deny: PermissionOption = { optionId: "deny", name: "deny", kind: "reject_once" };
  assert.equal(pickAllowOption([always, deny]), undefined);
  const ctx = {
    rt,
    sessionId: id,
    providerId: "codex",
    projectPath: project.path,
    foreground: false,
    getClientSessionId: () => "native",
    entry: { inTurn: true, approvedPermissionKeys: new Set() },
    mcpTracker: { resolveMcpApproval: () => null },
  } as unknown as AcpPromptContext;
  const ask = async (options: PermissionOption[], sessionId = "native") =>
    (
      await handleAcpPermissionRequest(ctx, {
        sessionId,
        toolCall: { toolCallId: "read", kind: "read", title: "read", locations: [{ path: "package.json" }] },
        options,
      })
    ).outcome;
  policy.rememberSessionApprovals = false;
  for (const options of [[always], [always, deny], [deny], [once, { ...always, optionId: "now" }]]) {
    assert.deepEqual(await ask(options), { outcome: "cancelled" });
  }
  assert.equal(decision.notices.filter((message) => message.includes("未提供单次授权")).length, 2);
  assert.deepEqual(await ask([once], "other"), { outcome: "cancelled" });
  assert.equal(cards.length, 0);
  policy.autoApproveProjectReads = true;
  assert.deepEqual(await ask([always, once, deny]), { outcome: "selected", optionId: "now" });
  assert.equal(cards.length, 0);
  policy.autoApproveProjectReads = false;
  decision.choose = "now";
  assert.deepEqual(await ask([always, once, deny]), { outcome: "selected", optionId: "now" });
  assert.equal(cards.length, 1);
  assert.ok(!cards[0].options.some((o) => o.kind === "allow_always"));
  policy.rememberSessionApprovals = true;
  decision.choose = "forever";
  assert.deepEqual(await ask([always, deny]), { outcome: "selected", optionId: "forever" });
  assert.match(cards[1].options[0].name, /长期/);
  assert.equal(ctx.entry.approvedPermissionKeys.size, 0);
  decision.after = () => invalidateTaskApprovals(rt);
  assert.deepEqual(await ask([once, always]), { outcome: "cancelled" });
  assert.equal(ctx.entry.approvedPermissionKeys.size, 0);
});

test("T09 desktop approvals keep once and session decisions out of the permanent application rules", async (t) => {
  const { rt, id, decision, cards } = fixture(t);
  const dataDir = await mkdtemp(join(tmpdir(), "DialogPermissions"));
  Object.assign(rt, { dataDir });
  t.after(async () => {
    await closeComputerUseApprovalBridge(rt);
    await moveToSystemTrash(dataDir);
  });
  const host = await ensureComputerUseApprovalBridge(rt);
  const tokens = host.issueSessionTokens(id);
  const ask = (type = "elicit") =>
    new Promise<{ ok: boolean; onceOnly: boolean }>((resolve, reject) => {
      const socket = createConnection(host.endpoint);
      socket.setTimeout(3000, () => socket.destroy(new Error("bridge timeout")));
      socket.on("error", reject);
      socket.once("connect", () =>
        socket.write(
          JSON.stringify({
            token: tokens.controlToken,
            sessionId: id,
            id: "probe",
            type,
            message: "Allow computer use to launch if needed, read, capture, and control Finder?",
          }) + "\n"
        )
      );
      let lines = "";
      socket.on("data", (chunk) => {
        lines += chunk.toString();
        if (lines.includes("\n")) {
          socket.destroy();
          resolve(JSON.parse(lines.split("\n")[0]));
        }
      });
    });
  assert.equal((await ask("session_fallback_confirm")).onceOnly, true);
  assert.equal((await ask()).onceOnly, true);
  decision.choose = "allow_always";
  const approved = await ask();
  assert.equal(approved.ok, true);
  assert.equal(approved.onceOnly, false);
  assert.equal((await ask()).onceOnly, false);
  assert.equal(cards.length, 3);
  invalidateSessionApprovals(rt, id);
  assert.equal((await ask()).ok, true);
  assert.equal(cards.length, 4);
  assert.deepEqual((await readComputerUsePolicy(dataDir)).appRules, []);
});

test("T11 a missing or mismatched native mode acknowledgement is rejected", async () => {
  const entry = {
    configState: { providerId: "test", modeSource: null, currentModeId: "ask" },
    client: { setConfigOption: async () => ({ configOptions: [] }) },
  } as unknown as AcpPromptContext["entry"];
  await assert.rejects(applyAcpMode(entry, "full"), /未确认/);
  entry.configState.modeSource = "config_option";
  entry.configState.modeConfigId = "mode";
  await assert.rejects(applyAcpMode(entry, "full"), /未确认/);
  assert.equal(entry.configState.currentModeId, "ask");
});

test("C01 API overflow retains whole exchanges before spending space on older summaries", async (t) => {
  const { id, project, db, pair } = fixture(t);
  db.addMessage({ sessionId: id, role: "system", content: "SUMMARY".repeat(700) });
  pair(4, 830);
  const read = (maxTotalChars: number) =>
    buildApiChatHistory(
      db.listMessages(id),
      () => [],
      {
        projectRoot: project.path,
        authorizedLocalPaths: new Set(),
        assertInsideProject: async (path) => path,
      },
      undefined,
      { maxTotalChars }
    );
  const one = await read(2600);
  assert.deepEqual(
    one.map((m) => m.content),
    db
      .listMessages(id)
      .slice(-2)
      .map((m) => m.content)
  );
  await assert.rejects(read(1500), /最近一轮/);
});

test("C03 an account change while the response is in flight preserves the entire transcript", async (t) => {
  const { id, db, session, rt, profile, requests, pair } = fixture(t);
  pair(4);
  const original = db.listMessages(id);
  captureApiRecipient(rt, session, profile)();
  const fetch = net.fetch;
  net.fetch = async (...args) => {
    const response = await fetch(...args);
    profile.headers = { "x-tenant": "another" };
    return response;
  };
  const result = await compactSessionHistory(rt, id);
  assert.equal(requests.length, 1);
  assert.equal(result.ok, false);
  assert.deepEqual(db.listMessages(id), original);
});

test("T05 T14 actual updateConfig IPC clears only the changing conversation across API → ACP → API", async (t) => {
  const { db, project, rt, id, decision, cards, pair, requests } = fixture(t);
  const { ipcMain } = await import(stub);
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  ipcMain.handle = handlers.set.bind(handlers);
  const frame = {};
  const sender = Object.assign(rt.mainWindow!.webContents, { id: 1, mainFrame: frame });
  const event = { sender, senderFrame: frame };
  const cache = new ProviderConfigCache();
  cache.scope("opencode", project.path).state = {
    ...emptyProviderConfig("opencode"),
    currentModelId: "x",
    models: [{ value: "x", name: "Model X" }],
    currentModeId: "review",
    modes: [{ value: "review", name: "Review" }],
  };
  Object.assign(rt, { providerConfigCache: cache, webSearchGrants: new WebSearchSessionGrantRegistry() });
  registerCoreIpc(rt);
  const change = (patch: object) => handlers.get("veloom:sessions:updateConfig")!(event, id, patch);
  const other = db.createSession(project.id, "api:other", "second");
  pair(2);
  const history = db.listMessages(id);
  decision.choose = "allow_always";
  const ask = (sid: string) =>
    requestDirectPermission(rt, sid, { kind: "other", title: "fixture", summary: "fixture", permKey: "key" });
  assert.ok(await ask(id));
  assert.ok(await ask(other.id));
  const scope = {
    accountFingerprint: "sample",
    projectId: project.id,
    sessionId: id,
    modelInstanceKey: "p:m",
    permissionRevision: 0,
  };
  rt.webSearchGrants.grant({
    scope,
    service: { id: "mock", kind: "host", label: "mock" },
    approvalMode: "session",
  });
  assert.ok(rt.webSearchGrants.getValidGrant(scope));
  await change({ providerId: "opencode" });
  assert.equal(db.getSession(id)?.modeId, "review");
  assert.equal(rt.webSearchGrants.getValidGrant(scope), null);
  await change({ providerId: "api:p" });
  assert.equal(db.getSession(id)?.modeId, null);
  assert.deepEqual(db.listMessages(id), history);
  assert.equal(requests.length, 0);
  assert.ok(await ask(other.id));
  assert.equal(cards.length, 2);
  assert.ok(await ask(id));
  assert.equal(cards.length, 3);
  await change({ modelId: "m2" });
  assert.ok(await ask(id));
  assert.equal(cards.length, 4);
  assert.equal(db.getSession(other.id)?.providerId, "api:other");
});

test("T06 concurrent identical Direct approvals share a single card without multiplying one-time consent", async (t) => {
  const { rt, id, decision, cards } = fixture(t);
  const ask = () =>
    requestDirectPermission(rt, id, { kind: "other", title: "duplicate", summary: "same", permKey: "key" });
  for (const [answer, expected] of [
    ["allow_once", [true, false]],
    ["reject", [false, false]],
    ["allow_always", [true, true]],
  ] as const) {
    decision.choose = answer;
    const before = cards.length;
    assert.deepEqual(await Promise.all([ask(), ask()]), expected);
    assert.equal(cards.length, before + 1);
  }
  assert.equal(rt.pendingPermissions.size, 0);
  assert.equal(await ask(), true);
  assert.equal(cards.length, 3);
});

import { link, readFile, realpath, writeFile } from "node:fs/promises";
import { askSingleEdit, taskAuthorization } from "../apps/desktop/src/TaskAuthorization.js";
import { prepareTurnWebSearch } from "../apps/desktop/src/WebSearchTurnRuntime.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import { executeWorkspaceWebSearchTool } from "../apps/desktop/src/WorkspaceWebSearch.js";
import { createDefaultWebSearchStoredConfig } from "../packages/shared/src/WebSearchTypes.js";

for (const preset of ["ask", "assist", "full"] as const) {
  test("T12 T16 foreground public search without a switch: " + preset, async (t) => {
    const { rt, id, session, profile, project, policy, cards, decision } = fixture(t);
    const config = createDefaultWebSearchStoredConfig();
    config.providers.brave = { enabled: true, apiKey: "fake-secret" };
    config.preferredHostProvider = "brave";
    config.preferredChannel = "host";
    Object.assign(rt.configStore, {
      getWebSearchConfigWithSecrets: async () => config,
      listMcpServersWithAuth: async () => [],
    });
    const access = { preset, providerId: session.providerId, modelId: "m" };
    const params = {
      foreground: true,
      access,
      rt,
      sessionId: id,
      projectId: project.id,
      providerId: session.providerId,
      modelId: "m",
      profile,
    };
    const { plan, workspaceBinding } = await prepareTurnWebSearch(params);
    assert.equal(plan.hostProvider, "brave");
    assert.equal(plan.approvalMode, "per_call");
    assert.equal(plan.nativeSearchOptions.enabled, false);
    assert.equal((await prepareTurnWebSearch({ ...params, localOnlyMaterial: true })).plan.allowed, false);
    assert.equal(
      (await prepareTurnWebSearch({ ...params, request: { enabled: false } })).plan.allowed,
      false
    );
    const stale = await prepareTurnWebSearch({
      ...params,
      request: { enabled: true, approvalMode: "session" },
    });
    assert.equal(stale.plan.approvalMode, "per_call");
    let calls = 0;
    const dispatch = async (query: string) => {
      const { authorize } = taskAuthorization({
        root: project.path,
        access,
        policy,
        current: () => true,
        ask: (p) => requestDirectPermission(rt, id, p),
      });
      return executeWorkspaceWebSearchTool({
        args: { query },
        config,
        provider: "brave",
        proxyActive: false,
        requirePerCallApproval: true,
        permit: (request) =>
          authorize(
            request,
            undefined,
            preset === "assist" && ["RFC 9110", "HTTP Semantics"].includes(query)
          ),
        denied: () => ({ outputText: "denied", isError: true }),
        isGrantStillValid: workspaceBinding.isGrantStillValid,
        lookupImpl: async () => [{ address: "1.1.1.1" }],
        fetchImpl: async () => {
          calls++;
          return Response.json({
            web: { results: [{ url: "https://example.org/", title: "RFC", description: "example" }] },
          });
        },
      });
    };
    assert.equal(cards.length, 0);
    assert.equal(calls, 0);
    await dispatch("RFC 9110");
    assert.equal(calls, 1);
    assert.equal(cards.length, preset === "ask" ? 1 : 0);
    const beforeDerived = cards.length;
    await dispatch("HTTP Semantics");
    assert.equal(calls, 2);
    assert.equal(cards.length, beforeDerived + (preset === "ask" ? 1 : 0));
    if (preset === "full") {
      invalidateTaskApprovals(rt);
      assert.equal((await dispatch("customer private ID 12345678")).isError, true);
      assert.equal((await dispatch("other private data")).isError, true);
      assert.equal(cards.length, 0);
      assert.equal(calls, 2);
      return;
    }
    decision.choose = "reject";
    assert.equal((await dispatch("customer private ID 12345678")).isError, true);
    assert.equal(calls, 2);
    assert.equal(
      cards.at(-1)!.options.some((o) => o.optionId === "allow_always"),
      false
    );
    decision.choose = "allow_once";
    decision.after = () => invalidateTaskApprovals(rt);
    assert.equal((await dispatch("other private data")).isError, true);
    assert.equal(calls, 2);
  });
}

for (const variant of ["ask", "assist", "managed", "full", "readonly"] as const) {
  test(
    "T01 T02 T03 scoped deliverables, unchanged originals and read-only dispatch: " + variant,
    async (t) => {
      const { rt, id, cards, decision, policy } = fixture(t);
      const root = await realpath(await mkdtemp(join(tmpdir(), "VeloomApproval")));
      t.after(async () => {
        await moveToSystemTrash(root);
      });
      const access = {
        providerId: "api:p",
        modelId: "m",
        preset: variant === "full" || variant === "assist" ? variant : ("ask" as const),
        readOnly: variant === "readonly",
      };
      let current = true;
      const auth = taskAuthorization({
        root,
        access,
        policy,
        managed: variant === "managed",
        current: () => current,
        ask: (p, s) => requestDirectPermission(rt, id, p, s),
      });
      decision.choose = "allow_task";
      let discoveries = 0;
      const tools = await buildApiWorkspaceToolset({
        projectRoot: root,
        projectName: "demo",
        draftsDir: root,
        access,
        permissionPolicy: policy,
        review: async () => true,
        authorize: auth.authorize,
        onWrite: auth.record,
        onDraft: async () => {},
        listMcpServers: async () => {
          discoveries++;
          return [];
        },
        loom: async () => "watched",
      });
      t.after(() => tools.dispose());
      const run = tools.executeTool;
      if (variant === "readonly") {
        assert.equal(discoveries, 0);
        for (const name of [
          "write_project_file",
          "veloom_loom_watch",
          "veloom_propose_edit",
          "veloom_run_command",
          "veloom_generate_docx",
          "cua_run_code",
          "veloom_edit_xlsx",
        ]) {
          assert.ok(!tools.tools.some((tool) => tool.name === name));
          assert.equal((await run(name, { path: "blocked.txt", content: "no" })).isError, true);
        }
        assert.equal(cards.length, 0);
        return;
      }
      for (let i = 0; i < 5; i++) {
        const path = "report" + i + ".md";
        const initial = await run("write_project_file", { path, content: "before" });
        assert.ok(!initial.isError, initial.outputText);
        const changed = await run("edit_project_file", { path, oldText: "before", newText: "after" });
        assert.ok(!changed.isError, changed.outputText);
        assert.equal(await readFile(join(root, path), "utf8"), "after");
      }
      assert.equal(cards.length, variant === "ask" ? 1 : 0);
      const office = await run("veloom_generate_docx", { path: "result", markdown: "## Output" });
      assert.ok(!office.isError, office.outputText);
      assert.ok((await readFile(join(root, "result.docx"))).length > 100);
      assert.equal(cards.length, variant === "ask" ? 1 : 0);
      const nested = await run("write_project_file", { path: "new/folder/report.md", content: "first" });
      assert.ok(!nested.isError, nested.outputText);
      const nestedCards = cards.length;
      assert.ok(
        !(await run("edit_project_file", { path: "new/folder/report.md", oldText: "first", newText: "next" }))
          .isError
      );
      assert.equal(cards.length, nestedCards);
      assert.equal(await readFile(join(root, "new/folder/report.md"), "utf8"), "next");
      await writeFile(join(root, "report0.md"), "outside");
      await link(join(root, "report1.md"), join(root, "alias.md"));
      for (const path of ["report0.md", "report1.md", "alias.md"]) {
        assert.equal((await run("write_project_file", { path, content: "bad" })).isError, true);
      }
      assert.equal(await readFile(join(root, "report0.md"), "utf8"), "outside");
      const original = join(root, "original.md");
      await writeFile(original, "untouched");
      if (variant === "assist" || variant === "full") {
        assert.ok(!(await run("write_project_file", { path: "original.md", content: "updated" })).isError);
        assert.equal(await readFile(original, "utf8"), "updated");
        const runCmd = (command = "node --version") => run("veloom_run_command", { command });
        const native = hasNativeFileSandbox();
        assert.equal(Boolean((await runCmd()).isError), !native);
        if (!native) {
          decision.choose = "allow_once";
          assert.ok(!(await runCmd("node -v")).isError);
        }
        assert.equal(cards.length, native ? 0 : 2);
        current = false;
        assert.equal(
          (await run("write_project_file", { path: "original.md", content: "bad" })).isError,
          true
        );
        assert.equal(await readFile(original, "utf8"), "updated");
        return;
      }
      decision.choose = "reject";
      assert.equal((await run("write_project_file", { path: "original.md", content: "bad" })).isError, true);
      const beforeCommand = cards.length;
      assert.equal((await run("veloom_run_command", { command: "node --version" })).isError, true);
      assert.equal(cards.length, beforeCommand + 1);
      assert.equal(cards.at(-1)?.kind, "execute");
      assert.ok(!cards.at(-1)?.options.some((o) => o.optionId === "allow_always"));
      const count = cards.length;
      assert.equal(
        (await run("edit_project_file", { path: "original.md", oldText: "untouched", newText: "bad" }))
          .isError,
        true
      );
      assert.equal(cards.length, count);
      assert.equal(await readFile(original, "utf8"), "untouched");
      current = false;
      assert.equal((await run("write_project_file", { path: "report2.md", content: "bad" })).isError, true);
    }
  );
}
test("T13 single edits never inherit application or session access", async () => {
  const p = { kind: "edit", title: "check target", summary: "single file", permKey: "one" };
  assert.equal(await askSingleEdit(p, undefined), false);
  assert.equal(await askSingleEdit(p, async () => true, AbortSignal.abort()), false);
  let count = 0;
  const controller = new AbortController();
  assert.equal(
    await askSingleEdit(
      p,
      async (req) => {
        count++;
        assert.ok(req.onceOnly);
        controller.abort();
        return true;
      },
      controller.signal
    ),
    false
  );
  assert.equal(
    await askSingleEdit(p, async () => {
      count++;
      return true;
    }),
    true
  );
  assert.equal(count, 2);
});

import { readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { scopedHistory } from "../apps/desktop/src/ConversationHistory.js";
import {
  DESKTOP_MIGRATIONS,
  getMigrationBackupDir,
  runDesktopMigrations,
} from "../apps/desktop/src/DatabaseMigrations.js";

test("C09 only a verified Codex CLI can use the temporary adapter, with no silent fallback", () => {
  const provider = {
    id: "codex",
    cliVersion: "codex-cli 0.172.0",
    cliPath: "/fixture/codex",
    launchCommand: "official",
    label: "Codex",
    ready: true,
  } as Parameters<typeof isolateCodex>[0];
  const isolated = isolateCodex(provider, "/fixture");
  assert.ok(isolated.launchArgs?.[0]?.endsWith("CodexEphemeral.mjs"));
  assert.equal(isolated.launchCommand, process.execPath);
  assert.equal(isolateCodex(provider, "/fixture", false), provider);
  for (const cliVersion of ["", "0.172.1", "0.172.0-dev"]) {
    const blocked = isolateCodex({ ...provider, cliVersion }, "/fixture");
    assert.equal(blocked.ready, false);
    assert.equal(blocked.launchCommand, null);
  }
});

test("C06 C10 migrate a populated v4 workspace, reopen it, then merge an older backup without widening history", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "VeloomHistory")));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const path = join(root, "veloom.sqlite");
  const raw = new DatabaseSync(path);
  try {
    runDesktopMigrations(raw, { steps: DESKTOP_MIGRATIONS.filter((s) => s.version <= 4) });
    assert.ok(
      !raw
        .prepare("PRAGMA table_info(sessions)")
        .all()
        .some((c) => c.name === "history_scope_json")
    );
    raw.exec(`
    INSERT INTO projects (id,name,path,created_at,last_opened_at) VALUES ('p','fixture','/fixture','1','1');
    INSERT INTO sessions (id,project_id,provider_id,title,created_at,updated_at,acp_session_id) VALUES ('s','p','api:p','fixture','1','1','shared');
    INSERT INTO messages (id,session_id,role,content,created_at) VALUES ('m','s','user','EXCLUDED','1');
  `);
  } finally {
    raw.close();
  }
  const old = exportDatabase(root, { conversationScope: "all" })!;
  const db = new VeloomDatabase(path);
  try {
    assert.equal(db.historyScope("s")?.recipient, "unverified");
    assert.ok((await readdir(getMigrationBackupDir(path))).some((file) => file.startsWith("veloom-pre-v5-")));
    db.saveHistoryScope("s", {
      provider: "api:p",
      model: "m",
      recipient: "local-only-binding",
      stream: "old-stream",
      exclude: ["m"],
      materials: {},
    });
    db.addMessage({ sessionId: "s", role: "user", content: "CURRENT" });
  } finally {
    db.close();
  }
  const snapshot = exportDatabase(root, { conversationScope: "all" })!;
  assert.doesNotMatch(JSON.stringify(snapshot), /local-only-binding|old-stream/);
  for (const backup of [old, snapshot]) {
    const tx = new BackupDatabaseTransaction(new BackupFileTransaction());
    const input = readBackupDatabases(
      new Map([["state/workspace.json", Buffer.from(JSON.stringify(backup))]])
    );
    try {
      tx.prepare(root, input);
      tx.commit();
    } finally {
      await tx.close(false);
    }
    const reopened = new VeloomDatabase(path);
    try {
      const scope = reopened.historyScope("s");
      assert.equal(scope?.recipient, "unverified");
      assert.notEqual(scope?.stream, "old-stream");
      assert.equal(reopened.listMessages("s").length, 2);
      assert.deepEqual(
        scopedHistory(reopened.listMessages("s"), scope).map((m) => m.content),
        ["CURRENT"]
      );
    } finally {
      reopened.close();
    }
  }
});

test("C03 C10 a restored CLI scope needs a confirmed destination before compression", async (t) => {
  const { db, rt, id, pair } = fixture(t);
  pair(5);
  db.updateSessionConfig(id, { providerId: "codex", modelId: "gpt-6-luna" });
  db.saveHistoryScope(id, {
    provider: "codex",
    model: "gpt-6-luna",
    recipient: "unverified",
    stream: "restored",
    materials: {},
    exclude: [],
  });
  let calls = 0;
  Object.assign(rt, {
    cliAgentInstaller: {
      loadCachedDynamicRecipes: async () => {
        calls++;
        throw new Error("unexpected launch");
      },
    },
  });
  const result = await compactSessionHistory(rt, id);
  assert.equal(result.ok, false);
  assert.equal(calls, 0);
  assert.equal(db.listMessages(id).length, 10);
});

test("T02 T05 retries retain restrictions without transferring full access or an API preset to ACP", async () => {
  const { retryAccess } = await import("../packages/shared/src/TaskAccess.js");
  const { DEFAULT_IPC_ARGS_SCHEMAS: schemas } = await import("../apps/desktop/src/IpcSchemas.js");
  const chosen = {
    providerId: "api:a",
    modelId: "m",
    preset: "full" as const,
    readOnly: true,
    noDesktop: true,
  };
  const retry = schemas["veloom:chat:retryFromMessage"];
  const args = ["s", "msg", undefined, undefined];
  const restricted = { ...chosen, preset: "ask" };
  assert.deepEqual(retry.parse([...args, retryAccess(chosen)]), [...args, restricted]);
  assert.equal(retry.safeParse([...args, chosen]).success, false);
  const next = { providerId: "api:b", modelId: "n" };
  assert.equal(retryAccess(chosen, { providerId: "codex", modelId: "luna" }), undefined);
  const request = { sessionId: "s", messageId: "msg", mode: "new_branch", target: next };
  const switched = schemas["veloom:chat:retryWithModel"];
  assert.deepEqual(switched.parse([{ ...request, access: retryAccess(chosen, next) }]), [
    { ...request, access: { ...restricted, ...next } },
  ]);
  for (const preset of ["full", "assist"]) {
    assert.equal(switched.safeParse([{ ...request, access: { ...chosen, ...next, preset } }]).success, false);
  }
});
