import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  deduplicateProvidersByRealpath,
  findAllCandidateExecutables,
  normalizeCanonicalExecutableKey,
} from "../packages/acp-gateway/src/CliExecutableDiscovery.js";
import { TurnInbox } from "../packages/acp-gateway/src/TurnInbox.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import {
  DEFAULT_APP_PREFERENCES,
  DEFAULT_PERMISSION_POLICY,
} from "../packages/config-store/src/StoreHelpers.js";
import { canonicalizeApiProfileId } from "../packages/config-store/src/StoreProfiles.js";
import { getActiveLocale, setActiveLocale } from "../packages/shared/src/I18nRuntime.js";
import {
  CircuitOpenError,
  EndpointCircuitBreaker,
  fetchWithResilience,
} from "../packages/shared/src/LlmResilience.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { evaluateShellCommandPolicy } from "../packages/shared/src/SecurityRules.js";
import type { ApiProviderProfile, ProviderInfo, StreamEvent } from "../packages/shared/src/Types.js";
import {
  BackupDatabaseTransaction,
  exportDatabase,
  readBackupDatabases,
} from "../apps/desktop/src/BackupDatabase.js";
import { BackupFileTransaction } from "../apps/desktop/src/BackupFiles.js";
import {
  isAllowedIpcSenderUrl,
  isAllowedMainWindowUrl,
  sanitizeExternalHttpUrl,
} from "../apps/desktop/src/CrashGuardPolicy.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { replaceTurnFromRows } from "../apps/desktop/src/DatabaseMessages.js";
import { migrateDatabase } from "../apps/desktop/src/DatabaseMigrations.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import { JobRegistry } from "../apps/desktop/src/JobRegistry.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { resolveRipgrepCandidates } from "../apps/desktop/src/ProjectDevtools.js";
import { ProviderConfigCache } from "../apps/desktop/src/ProviderConfigCache.js";

const electronStub =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={getLocale:()=>'zh-CN',getPath:()=>'/tmp',getVersion:()=>'0.2.0',on:()=>{},isReady:()=>false,quit:()=>{globalThis.__b5QuitCount=(globalThis.__b5QuitCount||0)+1;}}," +
      "BrowserWindow={},Menu={},Tray={},ipcMain={handle:(ch,fn)=>{globalThis.__b5IpcHandlers?.set(ch,fn);},removeHandler:()=>{}}," +
      "shell={trashItem:async()=>{},openExternal:async(u)=>{globalThis.__b5OpenedUrls?.push(u);}}," +
      "dialog={showMessageBox:async()=>({response:1})},globalShortcut={},nativeTheme={themeSource:'system',shouldUseDarkColors:false}," +
      "session={defaultSession:{resolveProxy:async()=>'DIRECT',setProxy:async()=>{}},fromPartition:()=>({setProxy:async()=>{}})}," +
      "safeStorage={isEncryptionAvailable:()=>false},screen={},nativeImage={},protocol={};" +
      "export class Notification { static isSupported() { return false; } }"
  );

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
const openedExternalUrls: string[] = [];
const g = globalThis as Record<string, unknown>;
g.__b5IpcHandlers = ipcHandlers;
g.__b5OpenedUrls = openedExternalUrls;
g.__b5QuitCount = 0;

const hook = registerHooks({
  resolve(name, context, next) {
    if (name === "./ComputerUseMonitorHub.js") {
      return {
        shortCircuit: true,
        url:
          "data:text/javascript," +
          encodeURIComponent(
            "export class ComputerUseMonitorHub {onPendingAuth(){} onAuthResolved(){} dispose(){}}"
          ),
      };
    }
    return name === "electron" ? { shortCircuit: true, url: electronStub } : next(name, context);
  },
});

const { testNetworkProxy } = await import("../apps/desktop/src/MainRuntimeSystem.js");
const { registerCoreSettingsIpc } = await import("../apps/desktop/src/MainIpcSettings.js");
const { registerSettingsSystemIpc } = await import("../apps/desktop/src/SettingsSystemIpc.js");
const { registerApiProfiles } = await import("../apps/desktop/src/MainIpcApiProfiles.js");
const { registerCoreIpc } = await import("../apps/desktop/src/MainIpcCore.js");
const { registerWorkspaceIpc } = await import("../apps/desktop/src/MainIpcWorkspace.js");
const { executeModelSwitchRetry } = await import("../apps/desktop/src/ChatBranchRetry.js");
const { handleAcpPermissionRequest } = await import("../apps/desktop/src/MainAcpPrompts.js");
const { sendTypedRendererEvent, flushCoalescedRendererEvents } = await import(
  "../apps/desktop/src/SecureIpcPush.js"
);
const { attachWindowResilience } = await import("../apps/desktop/src/CrashGuard.js");
const { isTrustedIpcEvent } = await import("../apps/desktop/src/SecureIpc.js");
const { scheduleQueuedFollowupTurn } = await import("../apps/desktop/src/MainTurnHelpers.js");
const { CliAgentAuthManager } = await import("../apps/desktop/src/CliAgentAuth.js");
const { DesktopLoom } = await import("../apps/desktop/src/DesktopLoom.js");
const { stopActiveFileWatcher, watchProjectFile } = await import(
  "../apps/desktop/src/MainRuntimeWorkspace.js"
);
hook.deregister();

const TEST_CODEC = {
  isAvailable: () => true,
  encrypt: (v: string) => Buffer.from(v).toString("base64"),
  decrypt: (v: string) => Buffer.from(v, "base64").toString("utf8"),
};

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

function makeMockWindow(appRoot: string, id = 1) {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  let openHandler: ((details: { url: string }) => { action: string }) | null = null;
  let hidden = false;
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const mainFrame = { url: pathToFileURL(join(appRoot, "dist", "ui", "index.html")).href };
  const webContents = {
    id,
    mainFrame,
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
    reload: () => {},
    on: (ev: string, fn: (...args: unknown[]) => unknown) =>
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn]),
    setWindowOpenHandler: (fn: (details: { url: string }) => { action: string }) => {
      openHandler = fn;
    },
  };
  const win = {
    webContents,
    isDestroyed: () => false,
    isFocused: () => true,
    hide: () => {
      hidden = true;
    },
    on: () => {},
  };
  return {
    win: win as unknown as Electron.BrowserWindow,
    event: { sender: webContents, senderFrame: mainFrame } as unknown as Electron.IpcMainInvokeEvent,
    sent,
    emitWc: (ev: string, ...args: unknown[]) => {
      for (const fn of listeners.get(ev) ?? []) fn(...args);
    },
    callOpenHandler: (url: string) => openHandler?.({ url }),
    isHidden: () => hidden,
  };
}

function makeBaseRt(
  dir: string,
  mainWin: Electron.BrowserWindow,
  extra: Record<string, unknown> = {}
): MainRuntime {
  return {
    appRoot: dir,
    dataDir: dir,
    dbPath: join(dir, "veloom.sqlite"),
    draftsDir: join(dir, "drafts"),
    mainWindow: mainWin,
    loomiPopup: null,
    cachedPreferences: structuredClone(DEFAULT_APP_PREFERENCES),
    liveSessions: new Map(),
    liveSessionRevision: 1,
    activeTurns: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    apiSessionApprovedPermissions: new Map(),
    providerConfigCache: new ProviderConfigCache(),
    ...extra,
  } as unknown as MainRuntime;
}

function makeCli(id: string, cliPath: string, curated = true): ProviderInfo {
  return {
    id,
    cliInstalled: true,
    cliPath,
    catalogSource: curated ? "curated" : "acp_registry",
    ready: curated,
  } as ProviderInfo;
}

test("R1-P2-01 & R1-P3-08: testProxy IPC removed, testNetworkProxy fails closed without TCP socket, proxySummary localized", async (t) => {
  const dir = await makeTempDir(t, "veloom-b5-r1p201-");
  let incomingConnections = 0;
  const server = createServer((sock) => {
    incomingConnections += 1;
    sock.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const probe = await testNetworkProxy(`http://127.0.0.1:${addr.port}`);
  assert.equal(probe.ok, false);
  assert.equal(probe.latencyMs, 0);
  assert.equal(incomingConnections, 0);

  const main = makeMockWindow(dir, 10);
  let loomChanged = 0;
  const rt = makeBaseRt(dir, main.win, {
    configStore: new ConfigStore(dir, dir, TEST_CODEC),
    loomCore: {
      settingsChanged: async () => {
        loomChanged += 1;
      },
    },
  });
  ipcHandlers.clear();
  registerCoreSettingsIpc(rt);
  assert.equal(ipcHandlers.has("veloom:settings:testProxy"), false);

  const prevRev = rt.liveSessionRevision;
  await ipcHandlers.get("veloom:settings:setPreferences")!(main.event, {
    networkProxy: { enabled: true, url: "http://127.0.0.1:7890" },
  });
  assert.equal(rt.liveSessionRevision, prevRev);
  assert.equal(loomChanged, 0);

  const [preloadSrc, bridgeSrc] = await Promise.all([
    readFile(join(process.cwd(), "apps/desktop/src/Preload.ts"), "utf8"),
    readFile(join(process.cwd(), "packages/shared/src/BridgeTypes.ts"), "utf8"),
  ]);
  assert.equal(preloadSrc.includes("veloom:settings:testProxy"), false);
  assert.equal(bridgeSrc.includes("testProxy:"), false);

  registerSettingsSystemIpc(rt);
  const getEnv = ipcHandlers.get("veloom:settings:getRuntimeEnvCheck")!;
  const origLocale = getActiveLocale();
  t.after(() => setActiveLocale(origLocale));
  setActiveLocale("en-US");
  assert.equal(((await getEnv(main.event)) as { proxySummary: string }).proxySummary, "System network proxy");
  setActiveLocale("zh-CN");
  assert.equal(((await getEnv(main.event)) as { proxySummary: string }).proxySummary, "跟随系统网络");
});

test("R1-P2-02: GoalDriver rolls back roundCount & replays subagent notices on cancel race, and updateGoal('active') re-arms", async () => {
  const persisted = new Map<string, Record<string, unknown> | null>();
  const inbox = new TurnInbox();
  let releaseTree!: () => void;
  const treeWait = new Promise<void>((r) => {
    releaseTree = r;
  });
  const driver = new GoalDriver({
    getPersistedGoal: (sid) => persisted.get(sid) ?? null,
    setPersistedGoal: (sid, goal) => persisted.set(sid, goal),
    sessionExists: () => true,
    getInbox: () => inbox,
    isTurnActive: () => false,
    waitForTreeWork: () => treeWait,
    launchFullTurn: () => {},
  });

  driver.createGoal("s1", "Finish audit", 4, { initialRoundCount: 1 });
  driver.onTurnSettled("s1", "completed");
  inbox.followup('<subagent_completed id="a1">done</subagent_completed>', "subagent-completed");
  releaseTree();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(driver.getGoal("s1")?.roundCount, 2);

  driver.cancelPendingRound("s1");
  assert.equal(driver.getGoal("s1")?.roundCount, 1);
  const replayed = inbox.snapshot().nextTurn;
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0]?.source, "subagent-completed");
  assert.match(replayed[0]!.text, /subagent_completed id="a1"/);

  const restarted = new GoalDriver({
    getPersistedGoal: (sid) => persisted.get(sid) ?? null,
    setPersistedGoal: (sid, goal) => persisted.set(sid, goal),
    sessionExists: () => true,
  });
  assert.equal(restarted.getGoal("s1")?.activation, "disarmed");
  const reactivated = restarted.updateGoal("s1", { status: "active" });
  assert.equal(reactivated.ok, true);
  assert.equal(reactivated.goal?.activation, "armed");
  assert.equal(restarted.hasArmedGoal("s1"), true);
});

test("R1-P2-03 & R1-P2-29: MainAcpSession uses targetEventSessionId for media; MainAcpPrompts preserves reject_once/reject_always", async (t) => {
  const acpSrc = await readFile(join(process.cwd(), "apps/desktop/src/MainAcpSession.ts"), "utf8");
  assert.match(
    acpSrc,
    /const targetEventSessionId = eventSessionId;[\s\S]*?materializeConversationImageToProject\(\{[\s\S]*?sessionId: targetEventSessionId/
  );
  assert.match(
    acpSrc,
    /const materializedEvent = \{[\s\S]*?type: "image_block" as const,[\s\S]*?sessionId: targetEventSessionId/
  );
  assert.match(
    acpSrc,
    /const targetEventSessionId = eventSessionId;[\s\S]*?materializeToolImagesToCliDir\(\{[\s\S]*?sessionId: targetEventSessionId/
  );
  assert.match(
    acpSrc,
    /const mediaEvent = \{[\s\S]*?type: "tool_call_update" as const,[\s\S]*?sessionId: targetEventSessionId/
  );

  const dir = await makeTempDir(t, "veloom-b5-r1p229-");
  const stages: string[] = [];
  const pendingPermissions = new Map<string, { sessionId: string; resolve: (v: string | null) => void }>();
  let nextDecision: string | null = "deny_once";
  const main = makeMockWindow(dir, 20);
  main.win.webContents.send = ((ch: string, payload: StreamEvent) => {
    if (ch === "veloom:event" && payload.type === "turn_stage") stages.push(payload.stage);
    if (ch === "veloom:event" && payload.type === "permission_request") {
      const r = pendingPermissions.get(payload.request.requestId);
      pendingPermissions.delete(payload.request.requestId);
      r?.resolve(nextDecision);
    }
  }) as typeof main.win.webContents.send;

  const rt = makeBaseRt(dir, main.win, {
    pendingPermissions,
    configStore: { getPermissionPolicy: async () => structuredClone(DEFAULT_PERMISSION_POLICY) },
    db: { getSession: () => null },
  });
  const ctx = {
    rt,
    sessionId: "s-cua",
    providerId: "codex",
    projectPath: dir,
    foreground: true,
    getClientSessionId: () => "native-1",
    entry: { inTurn: true, approvedPermissionKeys: new Set<string>() },
    officeGuard: { permission: () => undefined },
    mcpTracker: { resolveMcpApproval: () => null },
  } as unknown as Parameters<typeof handleAcpPermissionRequest>[0];
  const options = [
    { optionId: "allow_1", name: "Allow", kind: "allow_once" as const },
    { optionId: "deny_once", name: "Reject once", kind: "reject_once" as const },
    { optionId: "deny_always", name: "Reject always", kind: "reject_always" as const },
  ];
  for (const choice of ["deny_once", "deny_always"] as const) {
    nextDecision = choice;
    const res = await handleAcpPermissionRequest(ctx, {
      sessionId: "native-1",
      toolCall: {
        toolCallId: `tc-${choice}`,
        kind: "execute",
        title: "click",
        rawInput: { command: "echo hi" },
      },
      options,
    });
    assert.deepEqual(res.outcome, { outcome: "selected", optionId: choice });
    assert.equal(stages.at(-1), "waiting_response");
  }
});

test("R2-P2-01: SecureIpcPush coalesces per coalesceKey across sessions", async (t) => {
  const dir = await makeTempDir(t, "veloom-b5-r2p201-");
  const main = makeMockWindow(dir, 30);
  t.after(() => flushCoalescedRendererEvents());

  sendTypedRendererEvent(
    main.win,
    "veloom:agent:jobsUpdated",
    { sessionId: "sess-A", jobs: [] },
    { coalesceMs: 60, coalesceKey: "sess-A" }
  );
  sendTypedRendererEvent(
    main.win,
    "veloom:agent:jobsUpdated",
    { sessionId: "sess-B", jobs: [] },
    { coalesceMs: 60, coalesceKey: "sess-B" }
  );
  main.sent.length = 0;

  sendTypedRendererEvent(
    main.win,
    "veloom:agent:jobsUpdated",
    { sessionId: "sess-A", jobs: [] },
    { coalesceMs: 60, coalesceKey: "sess-A" }
  );
  sendTypedRendererEvent(
    main.win,
    "veloom:agent:jobsUpdated",
    { sessionId: "sess-B", jobs: [] },
    { coalesceKey: "sess-B" }
  );
  assert.equal(main.sent.length, 1);
  assert.equal((main.sent[0]!.payload as { sessionId: string }).sessionId, "sess-B");
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(main.sent.length, 2);
  assert.equal((main.sent[1]!.payload as { sessionId: string }).sessionId, "sess-A");
});

test("R2-P2-02 & R3-P2-02: LoomiPopup crash preserves main watcher & never quits; external URLs block userinfo/Bidi", async (t) => {
  const dir = await makeTempDir(t, "veloom-b5-r2p202-");
  const watchedFile = join(dir, "watched.txt");
  await writeFile(watchedFile, "hello", "utf8");
  const main = makeMockWindow(dir, 40);
  const popup = makeMockWindow(dir, 41);
  let terminalDisposed = 0;
  const rt = makeBaseRt(dir, main.win, {
    loomiPopup: popup.win,
    loomiPopupRecording: true,
    isQuitting: false,
    activeFileWatcher: null,
    fileWatchers: new Map(),
    appWrittenTimers: new Map(),
    appWrittenPaths: new Set(),
    terminalManager: {
      disposeAll: () => {
        terminalDisposed += 1;
      },
    },
  });
  t.after(() => stopActiveFileWatcher(rt));
  watchProjectFile(rt, watchedFile);
  assert.equal(rt.fileWatchers?.size, 1);

  g.__b5QuitCount = 0;
  openedExternalUrls.length = 0;
  attachWindowResilience(rt, main.win, { label: "MainWindow", allowAutoReload: true });
  attachWindowResilience(rt, popup.win, { label: "LoomiPopup", allowAutoReload: true });

  popup.emitWc("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
  assert.equal(rt.fileWatchers?.size, 1);
  assert.equal(terminalDisposed, 0);
  assert.equal(rt.loomiPopupRecording, false);
  popup.emitWc("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
  popup.emitWc("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
  assert.equal(g.__b5QuitCount, 0);
  assert.equal(rt.isQuitting, false);
  assert.equal(popup.isHidden(), true);

  main.emitWc("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
  assert.equal(rt.fileWatchers?.size, 0);
  assert.equal(terminalDisposed, 1);

  for (const bad of [
    "https://trusted.com@evil.com/login",
    "https://user:pass@evil.com/",
    "https://@evil.com/",
    "https://example.com/\u202eevil",
    "https://example.com/\nfoo",
    "javascript:alert(1)",
  ]) {
    assert.equal(sanitizeExternalHttpUrl(bad), null);
  }
  assert.equal(sanitizeExternalHttpUrl("https://example.com/docs?q=1"), "https://example.com/docs?q=1");

  main.emitWc("will-navigate", { preventDefault: () => {} }, "https://trusted.com@evil.com/phish");
  main.callOpenHandler("https://example.com/\u202espoof");
  assert.equal(openedExternalUrls.length, 0);
  main.callOpenHandler("https://example.com/safe");
  assert.deepEqual(openedExternalUrls, ["https://example.com/safe"]);

  ipcHandlers.clear();
  registerWorkspaceIpc(rt);
  const openExt = ipcHandlers.get("veloom:files:openExternalUrl")!;
  assert.deepEqual(await openExt(main.event, "https://example.com/\u202eevil"), { ok: false });
  assert.deepEqual(await openExt(main.event, "https://trusted.com@evil.com"), { ok: false });
  assert.deepEqual(await openExt(main.event, "https://example.com/ok"), { ok: true });
});

test("R2-P2-03: TurnInbox preserves pendingClaims, clearGeneration aborts cleared microtasks, busy returns to queue", async () => {
  const inbox = new TurnInbox();
  const s1 = inbox.steer("steer-1");
  const f1 = inbox.followup("follow-1");
  assert.equal(inbox.claimStep().length, 1);
  assert.equal(inbox.claimTurn()?.id, f1.id);
  inbox.settleClaims([f1.id]);
  assert.deepEqual(
    inbox.returnClaims().map((i) => i.id),
    [s1.id]
  );
  inbox.clear();

  const genBefore = inbox.clearGeneration;
  inbox.followup("should-not-run");
  const rt = {
    isQuitting: false,
    activeTurns: new Map<string, AbortController>(),
    turnInboxes: new Map([["sess-1", inbox]]),
    db: { getSession: () => ({ id: "sess-1" }) },
  } as unknown as MainRuntime;

  const ran: string[] = [];
  scheduleQueuedFollowupTurn(rt, "sess-1", async (text) => {
    ran.push(text);
    return { ok: true };
  });
  inbox.clear();
  assert.equal(inbox.clearGeneration, genBefore + 1);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(ran, []);

  inbox.followup("retry-me-when-free");
  scheduleQueuedFollowupTurn(rt, "sess-1", async () => ({ ok: false, error: "busy" }));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(
    inbox.snapshot().nextTurn.map((i) => i.text),
    ["retry-me-when-free"]
  );
});

test("R2-P2-04 & R2-P2-05: JobRegistry ignores late output after dispose; CircuitBreaker half-open abort keeps bucket", async (t) => {
  const spillDir = await makeTempDir(t, "veloom-b5-r2p204-");
  const updates: string[] = [];
  const registry = new JobRegistry({
    spillDir,
    liveRingCapBytes: 24,
    settledTailCapBytes: 16,
    onJobsUpdated: (sid) => updates.push(sid),
  });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 999999,
    exitCode: 0,
    stdout,
    stderr,
    kill: () => true,
  });

  assert.equal(
    registry.attachProcessJob({
      sessionId: "sess-job",
      command: "noisy",
      cwd: spillDir,
      child: fakeChild as never,
    }).status,
    "running"
  );
  await registry.disposeSession("sess-job");
  const countAfterDispose = updates.length;
  stdout.write("A".repeat(200));
  stderr.write("B".repeat(200));
  stdout.end();
  stderr.end();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await readdir(spillDir)).filter((f) => f.endsWith(".log")).length, 0);
  assert.equal(updates.length, countAfterDispose);

  let now = 10_000;
  const breaker = new EndpointCircuitBreaker({ failureThreshold: 2, cooldownMs: 5_000, now: () => now });
  const url = "https://api.faulty.test/v1/chat";
  breaker.recordFailure(url);
  breaker.recordFailure(url);
  now += 5_000;
  assert.equal(breaker.getState(url).status, "half_open");

  const ac = new AbortController();
  ac.abort(new Error("user cancelled"));
  await assert.rejects(() =>
    fetchWithResilience({
      fetchImpl: async () => new Response("ok"),
      url,
      init: {},
      providerName: "t",
      signal: ac.signal,
      breaker,
    })
  );
  assert.equal(breaker.getState(url).status, "half_open");
  assert.equal(breaker.getState(url).consecutiveFailures, 2);

  await assert.rejects(() =>
    fetchWithResilience({
      fetchImpl: async () => {
        throw new TypeError("bad");
      },
      url,
      init: {},
      providerName: "t",
      breaker,
    })
  );
  assert.equal(breaker.getState(url).status, "half_open");
  assert.equal(breaker.getState(url).consecutiveFailures, 2);
  breaker.beforeRequest(url);
  assert.throws(() => breaker.beforeRequest(url), CircuitOpenError);
});

test("R2-P2-06: CliAgentAuthManager.startAuth reserves session synchronously before awaiting cancelAuth", async () => {
  let detectCalls = 0;
  let releaseCancel!: () => void;
  const cancelGate = new Promise<void>((r) => {
    releaseCancel = r;
  });
  const mgr = new CliAgentAuthManager(
    { appRoot: "/tmp", db: { listProjects: () => [] }, cachedPreferences: DEFAULT_APP_PREFERENCES } as never,
    () => {},
    async () => {
      detectCalls += 1;
      return [{ id: "codex", label: "Codex", cliInstalled: false, cliPath: null } as unknown as ProviderInfo];
    }
  );
  const internal = mgr as unknown as {
    activeBySession: Map<string, Record<string, unknown>>;
    activeSessionByProvider: Map<string, string>;
  };
  internal.activeBySession.set("old-sess", {
    sessionId: "old-sess",
    providerId: "codex",
    ptyMode: false,
    openedUrls: new Set(),
    cliLaunchedBrowser: false,
    tailOutput: "",
    lastAuthUrl: null,
    lastDeviceCode: null,
    canceled: false,
    acpClient: { close: () => cancelGate },
  });
  internal.activeSessionByProvider.set("codex", "old-sess");

  const [r1, r2] = await Promise.all([
    mgr.startAuth("codex"),
    mgr.startAuth("codex"),
    Promise.resolve().then(() => releaseCancel()),
  ]);
  assert.equal(r1.ok, false);
  assert.match(r1.error ?? "", /取消/);
  assert.equal(r2.ok, false);
  assert.equal(detectCalls, 1);
});

test("R2-P2-07: canonical API profile ID invalidates cache/reader, and retry fails fast on stale snapshot", async (t) => {
  const dir = await makeTempDir(t, "veloom-b5-r2p207-");
  const store = new ConfigStore(dir, dir, TEST_CODEC);
  const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
  t.after(() => db.close());
  assert.equal(canonicalizeApiProfileId("API:My_Custom Key"), "my_custom-key");

  const main = makeMockWindow(dir, 50);
  let loomChanged = 0;
  const cache = new ProviderConfigCache();
  cache.scope("api:my-key", dir).state = {
    providerId: "api:my-key",
    models: [],
    modes: [],
    thoughtLevels: [],
    commands: [],
  } as never;

  const rt = makeBaseRt(dir, main.win, {
    configStore: store,
    db,
    providerConfigCache: cache,
    loomCore: {
      usesReader: (pid: string) => pid === "api:my-key",
      settingsChanged: async () => {
        loomChanged += 1;
      },
      overview: async () => {
        db.addMessage({
          sessionId: sess.id,
          role: "user",
          content: "concurrent turn",
          providerId: "api:my-key",
        });
        return {
          options: { revision: 1, chatInstances: {}, sources: [] },
          documents: [],
          actions: [],
          coverage: [],
        };
      },
    },
  });

  ipcHandlers.clear();
  registerApiProfiles(rt);
  const profile: ApiProviderProfile = {
    id: "API:My Key",
    name: "My Key",
    protocol: "openai-compatible",
    baseUrl: "https://api.example.test/v1",
    apiKey: "sk-1",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1"],
    enabled: true,
  };
  await ipcHandlers.get("veloom:providers:upsertApiProfile")!(main.event, profile);
  assert.equal(cache.anyState("api:my-key"), null);
  assert.ok(loomChanged >= 1);

  const proj = db.upsertProject("RetryProj", dir);
  const sess = db.createSession(proj.id, "api:my-key", "Retry");
  const u1 = db.addMessage({
    sessionId: sess.id,
    role: "user",
    content: "first q",
    providerId: "api:my-key",
    attachments: [{ kind: "loom_note", id: "n1", name: "Note 1", domain: "work" } as never],
  });
  db.addMessage({ sessionId: sess.id, role: "assistant", content: "first a", providerId: "api:my-key" });

  ipcHandlers.clear();
  registerCoreIpc(rt);
  const retryRes = (await ipcHandlers.get("veloom:chat:retryFromMessage")!(main.event, sess.id, u1.id)) as {
    ok: boolean;
    error?: string;
  };
  assert.equal(retryRes.ok, false);
  assert.match(retryRes.error ?? "", /对话已更新/);

  const switchRes = await executeModelSwitchRetry(rt, main.event, {
    sessionId: sess.id,
    messageId: u1.id,
    mode: "in_place",
    target: { providerId: "api:my-key", modelId: "gpt-4.1" },
  });
  assert.equal(switchRes.ok, false);
  assert.match(switchRes.error ?? "", /对话已更新/);
});

test("R3-P2-01: evaluateShellCommandPolicy blocks flag-reordered destructive commands and single '<' input redirects", () => {
  for (const cmd of [
    "rm -fr /",
    "rm -r -f /",
    "rm --force --recursive /etc",
    "rm -fr -- /",
    "rm -Rf ~",
    "rm -f -r ~/Documents",
    "env -i rm -fr /",
    "dd of=/dev/disk0 if=/dev/zero",
    "dd bs=4M of=/dev/sda",
    "git push origin main --force",
    "git push origin main -f",
    "git push origin +main",
    "git -C repo push origin +HEAD:main",
    "git push --force-with-lease origin main",
  ]) {
    assert.equal(
      evaluateShellCommandPolicy(cmd, DEFAULT_PERMISSION_POLICY).decision,
      "deny",
      `Expected deny: ${cmd}`
    );
  }
  assert.equal(evaluateShellCommandPolicy("rm -rf ./dist", DEFAULT_PERMISSION_POLICY).decision, "ask");
  assert.equal(evaluateShellCommandPolicy("git push origin main", DEFAULT_PERMISSION_POLICY).decision, "ask");
  const allowCat = { ...DEFAULT_PERMISSION_POLICY, shellAllowPatterns: ["cat *", "ls *"] };
  assert.equal(evaluateShellCommandPolicy("cat < ~/.ssh/id_rsa", allowCat).decision, "ask");
  assert.equal(evaluateShellCommandPolicy("ls < README.md", allowCat).decision, "ask");
});

test("R1-P3-01 & R1-P3-02: createOrReuseEmptySession resets provider/flags; replaceTurnFromRows defers backup callback until commit", async (t) => {
  const dir = await makeTempDir(t, "veloom-b5-r1p301-");
  const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
  t.after(() => db.close());

  const proj = db.upsertProject("P", dir);
  const s1 = db.createOrReuseEmptySession(proj.id, "antigravity");
  db.updateSessionConfig(s1.id, {
    modelId: "old-model",
    thoughtLevel: "high",
    modeId: "yolo",
    loomReferenceEnabled: true,
  });
  db.setSessionPlanMode(s1.id, true);
  db.setSessionActiveGoal(s1.id, { id: "g1", objective: "old" });

  const reused = db.createOrReuseEmptySession(proj.id, "codex");
  assert.equal(reused.id, s1.id);
  assert.equal(reused.providerId, "codex");
  assert.equal(reused.modelId, null);
  assert.equal(reused.thoughtLevel, null);
  assert.equal(reused.modeId, null);
  assert.equal(reused.planMode, false);
  assert.equal(reused.loomReferenceEnabled, false);
  assert.equal(db.getSessionActiveGoal(reused.id), null);

  const rawDb = new DatabaseSync(":memory:");
  t.after(() => rawDb.close());
  migrateDatabase(rawDb);
  const now = new Date().toISOString();
  rawDb
    .prepare("INSERT INTO projects (id, name, path, created_at, last_opened_at) VALUES (?, ?, ?, ?, ?)")
    .run("p1", "P1", "/tmp/p1", now, now);
  rawDb
    .prepare(
      "INSERT INTO sessions (id, project_id, provider_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run("s1", "p1", "codex", "Chat", now, now);
  const ins = rawDb.prepare(
    "INSERT INTO messages (id, session_id, role, content, provider_id, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  );
  ins.run("m1", "s1", "user", "q1", "codex", now);
  ins.run("m2", "s1", "assistant", "a1", "codex", now);
  ins.run("m3", "s1", "user", "q2", "codex", now);

  let backupCalls = 0;
  assert.throws(() =>
    replaceTurnFromRows(
      rawDb,
      { available: false, usesTrigram: false },
      {
        getSession: () => ({ id: "s1", projectId: "p1", providerId: "codex", title: "Chat" }) as never,
        updateSessionAcpId: () => {},
        updateSessionConfig: () => {
          throw new Error("fail after clone");
        },
        cloneBackupSession: () => {
          rawDb
            .prepare(
              "INSERT INTO sessions (id, project_id, provider_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
            )
            .run("s1-bak", "p1", "codex", "Chat（重发前备份）", now, now);
          return { id: "s1-bak", projectId: "p1", providerId: "codex", title: "Chat（重发前备份）" } as never;
        },
      },
      {
        expectedIds: ["m1", "m2", "m3"],
        fromIndex: 0,
        nextSessionConfig: { providerId: "codex", modelId: "m" },
        user: { sessionId: "s1", role: "user", content: "q1-edit", providerId: "codex" },
        assistant: { sessionId: "s1", role: "assistant", content: "a1-new", providerId: "codex" },
        onBackupSessionCreated: () => {
          backupCalls += 1;
        },
      }
    )
  );
  assert.equal(backupCalls, 0);
  assert.equal(rawDb.prepare("SELECT id FROM sessions WHERE id = 's1-bak'").get(), undefined);
});

test("R2-P3-01 & R3-P3-01: FTS5 restore fills project_id, DesktopLoom reports faults, SecureIpc rejects loose origins", async (t) => {
  const dir = await makeTempDir(t, "veloom-b5-r2p301-");
  const srcRoot = join(dir, "src");
  await mkdir(srcRoot, { recursive: true });
  const db = new VeloomDatabase(join(srcRoot, "veloom.sqlite"));
  const proj = db.upsertProject("FtsProj", dir);
  const sess = db.createSession(proj.id, "codex", "FTS");
  db.addMessage({ sessionId: sess.id, role: "user", content: "alpha bravo", providerId: "codex" });
  db.close();

  const exported = exportDatabase(srcRoot, { conversationScope: "all" });
  assert.ok(exported);
  const parsed = readBackupDatabases(
    new Map([["state/workspace.json", Buffer.from(JSON.stringify(exported), "utf8")]])
  );
  const restoreDir = join(dir, "restored");
  const dbTx = new BackupDatabaseTransaction(new BackupFileTransaction());
  dbTx.prepare(restoreDir, parsed);
  dbTx.commit();
  await dbTx.close(false);
  const restoredDb = new DatabaseSync(join(restoreDir, "veloom.sqlite"));
  t.after(() => restoredDb.close());
  const ftsRow = restoredDb.prepare("SELECT session_id, project_id FROM messages_fts").get() as {
    project_id?: string;
    session_id?: string;
  };
  assert.equal(ftsRow.session_id, sess.id);
  assert.equal(ftsRow.project_id, proj.id);

  const faultDir = join(dir, "fault-loom");
  await mkdir(join(faultDir, "loom-core"), { recursive: true });
  await writeFile(join(faultDir, "loom-core", "state.sqlite"), "not-a-valid-sqlite-file", "utf8");
  const loom = new DesktopLoom({
    dataDir: faultDir,
    isQuitting: false,
    mainWindow: null,
  } as unknown as MainRuntime);
  t.after(() => loom.close().catch(() => {}));
  await assert.rejects(() => loom.start(true));
  assert.equal(loom.workerHealth.state, "faulted");
  assert.equal(loom.workerHealth.circuitOpen, true);

  const entryUrl = pathToFileURL(join(dir, "dist", "ui", "index.html")).href;
  assert.equal(isAllowedMainWindowUrl("about:blank", undefined, entryUrl), true);
  const devtoolsUrl = "devtools://devtools/bundled/inspector.html";
  assert.equal(isAllowedIpcSenderUrl("about:blank", undefined, entryUrl), false);
  assert.equal(isAllowedIpcSenderUrl(devtoolsUrl, undefined, entryUrl), false);
  assert.equal(isAllowedIpcSenderUrl("file:///tmp/evil/index.html", undefined, null), false);
  assert.equal(isAllowedIpcSenderUrl(`${entryUrl}#loomi`, undefined, entryUrl), true);
  assert.equal(isAllowedIpcSenderUrl("http://127.0.0.1:5173/#chat", "http://127.0.0.1:5173", entryUrl), true);

  const main = makeMockWindow(dir, 60);
  const frame = main.win.webContents.mainFrame as { url: string };
  const rtWithRoot = makeBaseRt(dir, main.win);
  assert.equal(isTrustedIpcEvent(rtWithRoot, main.event, "main-only"), true);
  frame.url = "about:blank";
  assert.equal(isTrustedIpcEvent(rtWithRoot, main.event, "main-only"), false);
  frame.url = devtoolsUrl;
  assert.equal(isTrustedIpcEvent(rtWithRoot, main.event, "main-only"), false);
  frame.url = entryUrl;
  const rtNoRoot = makeBaseRt("", main.win);
  assert.equal(isTrustedIpcEvent(rtNoRoot, main.event, "main-only"), false);
});

test("R4-P3-01 & R4-P3-02: cross-platform ripgrep candidates + killProcessTree, and case-insensitive CLI dedup", async () => {
  const winCandidates = resolveRipgrepCandidates("win32", {
    USERPROFILE: "C:\\Users\\Alice",
    LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
    ProgramFiles: "C:\\Program Files",
    ChocolateyInstall: "C:\\ProgramData\\chocolatey",
  });
  assert.ok(winCandidates.some((p) => p.includes("scoop\\shims\\rg.exe")));
  assert.ok(winCandidates.some((p) => p.includes(".cargo\\bin\\rg.exe")));
  assert.ok(winCandidates.some((p) => p.includes("WinGet\\Links\\rg.exe")));
  const devtoolsSrc = await readFile(join(process.cwd(), "apps/desktop/src/ProjectDevtools.ts"), "utf8");
  assert.match(devtoolsSrc, /killProcessTree\(child,\s*500\)/);

  assert.equal(normalizeCanonicalExecutableKey("C:/Tools/Codex.EXE", "win32"), "c:\\tools\\codex.exe");
  assert.equal(normalizeCanonicalExecutableKey("/Opt/Bin/Codex", "darwin"), "/opt/bin/codex");
  assert.equal(normalizeCanonicalExecutableKey("/Opt/Bin/Codex", "linux"), "/Opt/Bin/Codex");

  const foundMac = await findAllCandidateExecutables({
    command: "codex",
    env: { PATH: "" },
    extraDirs: [],
    defaultBinDirs: [],
    appBundleBinPaths: { darwin: ["/Opt/Bin/Codex", "/opt/bin/codex"] },
    checkExecutable: async (p) => p,
    platform: "darwin",
  });
  assert.equal(foundMac.length, 1);
  const winPair = [
    makeCli("codex", "C:\\Tools\\Codex.exe"),
    makeCli("codex-dup", "c:\\tools\\codex.exe", false),
  ];
  const unixPair = [makeCli("codex", "/Opt/Bin/Codex"), makeCli("codex-dup", "/opt/bin/codex", false)];
  assert.deepEqual(
    (await deduplicateProvidersByRealpath(winPair, undefined, "win32")).map((p) => p.id),
    ["codex"]
  );
  assert.deepEqual(
    (await deduplicateProvidersByRealpath(unixPair, undefined, "darwin")).map((p) => p.id),
    ["codex"]
  );
  assert.equal((await deduplicateProvidersByRealpath(unixPair, undefined, "linux")).length, 2);
});
