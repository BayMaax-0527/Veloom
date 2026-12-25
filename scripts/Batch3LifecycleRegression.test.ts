import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { apiSessionProfile } from "../packages/acp-gateway/src/ApiClientStream.js";
import { TurnInbox } from "../packages/acp-gateway/src/TurnInbox.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { DEFAULT_APP_PREFERENCES } from "../packages/config-store/src/StoreHelpers.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { ApiProviderProfile, StreamEvent } from "../packages/shared/src/Types.js";
import { AgentTeamBoard } from "../apps/desktop/src/AgentTeamBoard.js";
import { captureApiRecipient } from "../apps/desktop/src/ChatRecipient.js";
import { scopedHistory } from "../apps/desktop/src/ConversationHistory.js";
import { CrossSessionDispatchGuard } from "../apps/desktop/src/CrossSessionTools.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  closeLocalHtmlPreviewServer,
  revokeProjectHtmlPreviewGrants,
  serveLocalHtmlPreview,
} from "../apps/desktop/src/LocalHtmlPreviewServer.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { TerminalSessionManager } from "../apps/desktop/src/ProjectTerminalManager.js";
import { ProviderConfigCache } from "../apps/desktop/src/ProviderConfigCache.js";
import { TaskScheduler } from "../apps/desktop/src/Scheduler.js";
import { SessionRecoveryManager } from "../apps/desktop/src/SessionRecovery.js";
import { SessionWorkflowManager } from "../apps/desktop/src/SessionWorkflowState.js";
import { WebSearchSessionGrantRegistry } from "../apps/desktop/src/WebSearchPolicy.js";

const electronStub =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={getLocale:()=>'zh-CN',getPath:()=>'/tmp',getVersion:()=>'0.2.0',on:()=>{},isReady:()=>false}," +
      "BrowserWindow={},Menu={},Tray={},ipcMain={handle:()=>{},removeHandler:()=>{}},shell={trashItem:async()=>{},openExternal:async()=>{}}," +
      "dialog={},globalShortcut={},nativeTheme={},session={defaultSession:{resolveProxy:async()=>'DIRECT'}}," +
      "safeStorage={},screen={},nativeImage={},protocol={};" +
      "export class Notification { static isSupported() { return false; } }"
  );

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

const { net, ipcMain } = (await import(electronStub)) as {
  net: { fetch: typeof fetch };
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => void };
};
const { executeChatTurn, drainAllActiveTurns } = await import("../apps/desktop/src/MainTurnExecution.js");
const { isRuntimeQuiescing, trackActiveTurn } = await import("../apps/desktop/src/MainTurnHelpers.js");
const { saveCancelledAssistant } = await import("../apps/desktop/src/ChatTurnPersistence.js");
const { registerCoreIpc } = await import("../apps/desktop/src/MainIpcCore.js");
const { emptyProviderConfig, watchProjectFile } = await import("../apps/desktop/src/MainRuntime.js");
const { compactSessionHistory } = await import("../apps/desktop/src/SettingsSystemIpc.js");
const { exportSanitizedBackupBuffer } = await import("../apps/desktop/src/BackupDiagnostics.js");
const { restoreBackupBufferWithQuiesce } = await import("../apps/desktop/src/BackupIpc.js");
const { attachWindowResilience } = await import("../apps/desktop/src/CrashGuard.js");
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function seedMessagePairs(
  db: VeloomDatabase,
  sessionId: string,
  from: number,
  to: number,
  providerId: "api:go" | "api:p"
): void {
  for (let i = from; i < to; i += 1) {
    db.addMessage({ sessionId, role: "user", content: `user-turn-${i}`, providerId });
    db.addMessage({ sessionId, role: "assistant", content: `assistant-turn-${i}`, providerId });
  }
}

function makeApiProfile(id = "p", overrides: Partial<ApiProviderProfile> = {}): ApiProviderProfile {
  return {
    id,
    name: `Test ${id}`,
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid/v1",
    apiKey: "test-key",
    enabled: true,
    defaultModel: "m1",
    models: ["m1"],
    ...overrides,
  };
}

function makeMockResilienceWin() {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const win = {
    isDestroyed: () => false,
    on: () => {},
    webContents: {
      on: (ev: string, fn: (...args: unknown[]) => void) => listeners.set(ev, fn),
      setWindowOpenHandler: () => {},
    },
  };
  return { win, listeners };
}

function makeOpenAiSseResponse(
  text: string,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
): Response {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop" }],
      ...(usage ? { usage } : {}),
    })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(chunks, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function makeBaseRuntime(
  t: TestContext,
  opts: {
    db: VeloomDatabase;
    dataDir: string;
    profiles?: ApiProviderProfile[];
    events?: StreamEvent[];
  }
): Promise<MainRuntime> {
  const events = opts.events ?? [];
  const frame = {};
  const webContents = {
    id: 1,
    mainFrame: frame,
    send: (_ch: string, ev: StreamEvent) => events.push(ev),
  };
  const configStore = new ConfigStore(
    join(opts.dataDir, "config"),
    join(opts.dataDir, "bundled"),
    TEST_CODEC
  );
  for (const profile of opts.profiles ?? []) {
    await configStore.upsertApiProfile(profile);
  }
  const sessionWorkflows = new SessionWorkflowManager({
    getPlanMode: (sid) => opts.db.getSessionPlanMode(sid),
    setPlanMode: (sid, enabled) => opts.db.setSessionPlanMode(sid, enabled),
    isTurnActive: (sid) => Boolean(rt.activeTurns.has(sid)),
    deliverLateAnswer: () => {},
  });
  const rt = {
    appRoot: process.cwd(),
    canvasRuntimeId: "test-canvas",
    dataDir: opts.dataDir,
    canvasRuntimeDir: join(opts.dataDir, "canvas-runs", "test-canvas"),
    dbPath: join(opts.dataDir, "veloom.sqlite"),
    draftsDir: join(opts.dataDir, "drafts"),
    legacyDraftsFile: join(opts.dataDir, "pending-drafts.json"),
    workspaceMcpScript: join(process.cwd(), "dist", "workspace-mcp", "server.js"),
    bundledPluginsDir: join(process.cwd(), "plugins"),
    db: opts.db,
    configStore,
    activeTurns: new Map<string, AbortController>(),
    liveSessions: new Map(),
    turnInboxes: new Map<string, TurnInbox>(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    apiSessionApprovedPermissions: new Map(),
    webSearchGrants: new WebSearchSessionGrantRegistry(),
    autoTitleEligibleSessions: new Set<string>(),
    authorizedChatLocalPaths: new Set<string>(),
    knownDraftIds: new Set<string>(),
    resolvingDrafts: new Set<string>(),
    sessionConfigUpdates: new Map(),
    sessionRevisions: new Map(),
    deferredSessionReloads: new Set<string>(),
    mcpLoadedTools: new Map(),
    fileWatchers: new Map(),
    activeFileWatcher: null,
    liveSessionRevision: 0,
    activeProjectId: null,
    isQuitting: false,
    shutdown: null,
    shutdownComplete: false,
    extensionConnections: new AbortController(),
    providerConfigCache: new ProviderConfigCache(),
    sessionWorkflows,
    sessionRecovery: new SessionRecoveryManager({ getDb: () => opts.db }),
    teamBoard: new AgentTeamBoard(),
    crossSessionGuard: new CrossSessionDispatchGuard(),
    terminalManager: new TerminalSessionManager(() => {}),
    cachedPreferences: structuredClone(DEFAULT_APP_PREFERENCES),
    mainWindow: { isDestroyed: () => false, isFocused: () => true, webContents },
    loomCore: {
      settingsChanged: async () => {},
      sourceChanged: async () => {},
      conversationSaved: () => {},
      refresh: async () => {},
      cancel: async () => {},
      cachedActions: [],
    },
  } as unknown as MainRuntime;
  t.after(() => {
    rt.terminalManager.disposeAll();
    for (const entry of [...rt.fileWatchers.values()]) {
      try {
        entry.watcher.close();
      } catch {}
    }
    rt.fileWatchers.clear();
  });
  return rt;
}

function captureIpcHandlers(rt: MainRuntime) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  ipcMain.handle = (channel, fn) => {
    handlers.set(channel, fn as (event: unknown, ...args: unknown[]) => Promise<unknown>);
  };
  registerCoreIpc(rt);
  const wc = rt.mainWindow!.webContents as unknown as { id: number; mainFrame: object };
  const event = { sender: wc, senderFrame: wc.mainFrame };
  return {
    invoke: (channel: string, ...args: unknown[]) => {
      const fn = handlers.get(channel);
      assert.ok(fn, `handler registered for ${channel}`);
      return fn(event, ...args);
    },
  };
}

test("R1-P1-05: executeChatTurn synchronously reserves activeTurns before awaiting slash.planSyncPromise", async (t) => {
  const dir = await makeTempDir(t, "veloom-b3-r1p105-");
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("p", dir);
  const session = db.createSession(project.id, "codex", "plan-race");
  const rt = await makeBaseRuntime(t, { db, dataDir: dir });

  const gate1 = deferred();
  let closeCalls = 0;
  let setModeCalls = 0;
  rt.liveSessions.set(session.id, {
    providerId: "codex",
    providerLabel: "Codex",
    projectPath: dir,
    inTurn: false,
    client: {
      isConnected: true,
      sessionId: "acp-live-1",
      setMode: async () => {
        setModeCalls += 1;
        await gate1.promise;
      },
      close: async () => {
        closeCalls += 1;
      },
    },
    configState: {
      ...emptyProviderConfig("codex"),
      modeSource: "session_mode",
      currentModeId: "auto",
      modes: [
        { value: "plan", name: "Plan" },
        { value: "auto", name: "Auto" },
      ],
    },
  } as unknown as MainRuntime["liveSessions"] extends Map<string, infer V> ? V : never);

  const firstPromise = executeChatTurn(rt, session.id, "/plan");
  assert.equal(rt.activeTurns.has(session.id), true);
  assert.equal(setModeCalls, 1);

  const concurrent = await executeChatTurn(rt, session.id, "overlapping prompt");
  assert.equal(concurrent.ok, false);
  assert.match(concurrent.error ?? "", /正在生成/);

  gate1.resolve();
  assert.equal((await firstPromise).ok, true);
  assert.equal(rt.activeTurns.has(session.id), false);
  assert.equal(closeCalls, 0);
  assert.equal(rt.liveSessions.get(session.id)?.configState.currentModeId, "plan");

  // "/plan <prompt>" with slow planSyncPromise ALSO blocks concurrent entry before prompt starts
  rt.liveSessions.get(session.id)!.configState.currentModeId = "auto";
  const gate2 = deferred();
  rt.liveSessions.get(session.id)!.client.setMode = async () => {
    await gate2.promise;
    return {};
  };
  const promptTurn = executeChatTurn(rt, session.id, "/plan analyze workspace");
  assert.equal(rt.activeTurns.has(session.id), true);
  const blocked = await executeChatTurn(rt, session.id, "raced turn");
  assert.equal(blocked.ok, false);
  assert.match(blocked.error ?? "", /正在生成/);
  rt.activeTurns.get(session.id)?.abort(new Error("cancel test"));
  gate2.resolve();
  await promptTurn;
  assert.equal(rt.activeTurns.has(session.id), false);
});

test("R1-P1-02: veloom:sessions:updateConfig enforces Plan Mode guards on provider switches and live config updates", async (t) => {
  const dir = await makeTempDir(t, "veloom-b3-r1p102-");
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("p", dir);
  const session = db.createSession(project.id, "api:p", "plan-guard");
  const rt = await makeBaseRuntime(t, { db, dataDir: dir });
  rt.cachedPreferences.defaultModesByProvider = { codex: "full_access", opencode: "yolo" };
  rt.providerConfigCache.scope("codex", dir).state = {
    ...emptyProviderConfig("codex"),
    currentModelId: "codex-1",
    models: [{ value: "codex-1", name: "Codex 1" }],
    currentModeId: "full_access",
    modes: [
      { value: "plan", name: "Plan" },
      { value: "full_access", name: "Full Access" },
    ],
  };
  rt.providerConfigCache.scope("opencode", dir).state = {
    ...emptyProviderConfig("opencode"),
    currentModelId: "oc-1",
    models: [{ value: "oc-1", name: "OC 1" }],
    currentModeId: "yolo",
    modes: [{ value: "yolo", name: "Yolo" }],
  };

  rt.sessionWorkflows.setPlanMode(session.id, true);
  const ipc = captureIpcHandlers(rt);

  await assert.rejects(
    ipc.invoke("veloom:sessions:updateConfig", session.id, { modeId: "yolo" }),
    /计划模式下禁止/
  );

  const switchedCodex = (await ipc.invoke("veloom:sessions:updateConfig", session.id, {
    providerId: "codex",
  })) as { session: { modeId: string | null } };
  assert.equal(switchedCodex.session.modeId, "plan");
  assert.equal(db.getSession(session.id)?.modeId, "plan");

  const switchedOc = (await ipc.invoke("veloom:sessions:updateConfig", session.id, {
    providerId: "opencode",
  })) as { session: { modeId: string | null } };
  assert.equal(switchedOc.session.modeId, null);
  assert.equal(db.getSession(session.id)?.modeId, null);

  let appliedMode: string | null = null;
  rt.liveSessions.set(session.id, {
    providerId: "opencode",
    providerLabel: "OpenCode",
    projectPath: dir,
    inTurn: false,
    approvedPermissionKeys: new Set(),
    client: {
      isConnected: true,
      setConfigOption: async (id: string, value: string) => {
        if (id === "mode") appliedMode = value;
        return {
          configOptions: [
            {
              id: "model",
              type: "select",
              category: "model",
              currentValue: "oc-2",
              options: [{ value: "oc-2", name: "OC 2" }],
            },
            {
              id: "mode",
              type: "select",
              category: "mode",
              currentValue: id === "mode" ? value : "yolo",
              options: [
                { value: "plan", name: "Plan" },
                { value: "yolo", name: "Yolo" },
              ],
            },
          ],
        };
      },
      close: async () => {},
    },
    configState: {
      ...emptyProviderConfig("opencode"),
      modelConfigId: "model",
      currentModelId: "oc-1",
      models: [
        { value: "oc-1", name: "OC 1" },
        { value: "oc-2", name: "OC 2" },
      ],
      modeSource: "config_option",
      modeConfigId: "mode",
      currentModeId: "plan",
      modes: [
        { value: "plan", name: "Plan" },
        { value: "yolo", name: "Yolo" },
      ],
    },
  } as unknown as MainRuntime["liveSessions"] extends Map<string, infer V> ? V : never);

  const liveRes = (await ipc.invoke("veloom:sessions:updateConfig", session.id, {
    modelId: "oc-2",
  })) as { session: { modeId: string | null; modelId: string | null } };
  assert.equal(appliedMode, "plan");
  assert.equal(liveRes.session.modeId, "plan");
  assert.equal(db.getSession(session.id)?.modeId, "plan");
});

test("R2-P1-01: restoreBackupBufferWithQuiesce drains active Direct API turns, quiesces autonomous subsystems, and reconciles", async (t) => {
  const root = await makeTempDir(t, "veloom-b3-r2p101-");
  const srcDir = join(root, "src");
  const dstDir = join(root, "dst");
  const srcDb = new VeloomDatabase(join(srcDir, "veloom.sqlite"));
  const srcProj = srcDb.upsertProject("backup-proj", join(root, "ws-backup"));
  const interruptedSess = srcDb.createSession(srcProj.id, "api:p", "interrupted-in-backup");
  srcDb.setSessionRunningState(interruptedSess.id, {
    turnId: "turn-old",
    startedAt: Date.now() - 10_000,
    lastStepAt: Date.now() - 5_000,
    phase: "llm",
    pid: 99999,
  });
  srcDb.close();
  const srcStore = new ConfigStore(join(srcDir, "config"), join(srcDir, "bundled"), TEST_CODEC);
  await srcStore.setAppPreferences({ theme: "dark" });
  const { buffer: backupZip } = await exportSanitizedBackupBuffer({
    dataDir: srcDir,
    conversationScope: "all",
  });

  const dstDb = new VeloomDatabase(join(dstDir, "veloom.sqlite"));
  t.after(() => dstDb.close());
  const rt = await makeBaseRuntime(t, { db: dstDb, dataDir: dstDir });
  await rt.configStore.setAppPreferences({ theme: "light" });
  rt.activeProjectId = "stale-project-id";

  const order: string[] = [];
  const counts = { goal: 0, sub: 0, side: 0, jobs: 0, stop: 0, start: 0, clearLoomi: 0 };
  rt.clearLoomiExternalSelection = () => {
    counts.clearLoomi += 1;
  };
  Object.assign(rt, {
    goalDriver: { disposeAll: () => ((counts.goal += 1), order.push("goal")) },
    subagents: { disposeAll: async () => ((counts.sub += 1), order.push("sub")) },
    sidechatService: { disposeAll: async () => ((counts.side += 1), order.push("side")) },
    jobRegistry: { disposeAll: async () => ((counts.jobs += 1), order.push("jobs")) },
    scheduler: {
      stop: async () => ((counts.stop += 1), order.push("stop")),
      start: () => ((counts.start += 1), order.push("start")),
    },
  });

  const fakeSid = "active-direct-turn";
  const inbox = new TurnInbox();
  inbox.followup("queued message");
  rt.turnInboxes.set(fakeSid, inbox);
  rt.sessionWorkflows.onTurnStarted(fakeSid);
  rt.crossSessionGuard.beginTurn(fakeSid, "[veloom_cross_session_hop:1] hi");
  const controller = new AbortController();
  rt.activeTurns.set(fakeSid, controller);
  const releaseTurn = trackActiveTurn(rt, fakeSid, controller);

  let turnUnwound = false;
  let sawQuiescingDuringUnwind = false;
  controller.signal.addEventListener("abort", () => {
    sawQuiescingDuringUnwind = isRuntimeQuiescing(rt);
    setTimeout(() => {
      rt.activeTurns.delete(fakeSid);
      turnUnwound = true;
      order.push("directTurn.unwound");
      releaseTurn();
    }, 50);
  });

  const result = await restoreBackupBufferWithQuiesce(rt, backupZip);
  assert.equal(result.ok, true, result.error);
  assert.equal(turnUnwound, true);
  assert.equal(sawQuiescingDuringUnwind, true);
  assert.equal(isRuntimeQuiescing(rt), false);
  assert.equal(rt.activeProjectId, null);
  assert.equal(counts.clearLoomi, 1);
  assert.equal(rt.turnInboxes.size, 0);
  assert.ok(counts.goal >= 1 && counts.sub === 1 && counts.side === 1 && counts.jobs === 1);
  assert.equal(counts.stop, 1);
  assert.equal(counts.start, 1);
  assert.ok(order.indexOf("directTurn.unwound") < order.indexOf("start"));
  assert.equal(rt.crossSessionGuard.getActiveHopDepth(fakeSid), 0);
  assert.equal(rt.sessionRecovery.has(interruptedSess.id), true);
});

test("R2-P1-02: veloom:projects:remove pauses schedules, hides project, and cleans up browser, preview grants, PTYs, and watchers", async (t) => {
  const root = await makeTempDir(t, "veloom-b3-r2p102-");
  const projADir = join(root, "proj-a");
  const projBDir = join(root, "proj-b");
  await mkdir(projADir, { recursive: true });
  await mkdir(projBDir, { recursive: true });
  const htmlA = join(projADir, "index.html");
  const noteA = join(projADir, "note.md");
  const noteB = join(projBDir, "other.md");
  await writeFile(htmlA, "<h1>Preview A</h1>", "utf8");
  await writeFile(noteA, "watch A", "utf8");
  await writeFile(noteB, "watch B", "utf8");

  const db = new VeloomDatabase(":memory:");
  t.after(() => {
    closeLocalHtmlPreviewServer();
    db.close();
  });
  const projA = db.upsertProject("ProjA", projADir);
  const projB = db.upsertProject("ProjB", projBDir);
  const sessA = db.createSession(projA.id, "api:p", "chat-a");
  const addTask = (projectId: string, name: string) =>
    db.upsertScheduledTask({
      projectId,
      name,
      cron: "0 9 * * *",
      enabled: true,
      providerId: "api:p",
      prompt: name,
    });
  const taskA = addTask(projA.id, "Task A");
  const taskB = addTask(projB.id, "Task B");

  const rt = await makeBaseRuntime(t, { db, dataDir: root });
  rt.activeProjectId = projA.id;
  const cancelledTasks: string[] = [];
  const clearedBrowserSessions: string[] = [];
  Object.assign(rt, {
    scheduler: { cancel: async (taskId: string) => cancelledTasks.push(taskId) },
    browserBridge: { clearSession: (sid: string) => clearedBrowserSessions.push(sid) },
  });

  const { url: previewUrl } = await serveLocalHtmlPreview(htmlA, projADir);
  assert.equal((await fetch(previewUrl)).status, 200);

  watchProjectFile(rt, noteA);
  watchProjectFile(rt, noteA);
  watchProjectFile(rt, noteB);
  assert.equal(rt.fileWatchers.size, 2);

  rt.terminalManager.create(projADir);
  rt.terminalManager.create(projBDir);
  assert.equal(rt.terminalManager.activeCount(), 2);

  const ipc = captureIpcHandlers(rt);
  await ipc.invoke("veloom:projects:remove", projA.id);

  assert.equal(db.getProject(projA.id), null);
  assert.equal(db.getProject(projA.id, { includeHidden: true })?.id, projA.id);
  assert.deepEqual(cancelledTasks, [taskA.id]);
  assert.equal(db.getScheduledTask(taskA.id)?.enabled, false);
  assert.deepEqual(
    db.listAllEnabledScheduledTasks().map((item) => item.id),
    [taskB.id]
  );

  // Defense-in-depth: even if re-enabled while hidden, listAllEnabledScheduledTasks and TaskScheduler.runTask block it
  db.toggleScheduledTask(taskA.id, true);
  assert.deepEqual(
    db.listAllEnabledScheduledTasks().map((item) => item.id),
    [taskB.id]
  );
  const scheduler = new TaskScheduler({ db, execute: async () => {}, onRunUpdated: () => {} });
  assert.equal(scheduler.runTask(taskA.id, null).ok, false);
  assert.equal(db.createTaskRun(db.getScheduledTask(taskA.id)!, null, null), null);

  assert.deepEqual(clearedBrowserSessions, [sessA.id]);
  assert.equal((await fetch(previewUrl)).status, 404);
  assert.equal(rt.terminalManager.activeCount(), 1);
  assert.equal(rt.fileWatchers.size, 1);
  assert.ok([...rt.fileWatchers.values()][0]?.filePath.endsWith("other.md"));
  assert.equal(rt.activeProjectId, null);

  const { url: url2 } = await serveLocalHtmlPreview(htmlA, projADir);
  assert.equal((await fetch(url2)).status, 200);
  revokeProjectHtmlPreviewGrants(projADir);
  assert.equal((await fetch(url2)).status, 404);
});

test("R2-P1-03: mid-turn session delete and archive never hit SQLITE_CONSTRAINT_FOREIGNKEY or resurrect SessionWorkflowManager", async (t) => {
  const dir = await makeTempDir(t, "veloom-b3-r2p103-");
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("p", dir);
  const events: StreamEvent[] = [];
  const rt = await makeBaseRuntime(t, { db, dataDir: dir, profiles: [makeApiProfile()], events });

  const deletedSess = db.createSession(project.id, "api:p", "gone");
  db.deleteSession(deletedSess.id);
  const archivedSess = db.createSession(project.id, "api:p", "arch");
  db.setSessionArchived(archivedSess.id, true);
  let committed = false;
  for (const sid of [deletedSess.id, archivedSess.id]) {
    const skipped = saveCancelledAssistant({
      rt,
      sessionId: sid,
      providerId: "api:p",
      rawBlocks: [{ id: `b-${sid}`, type: "text", text: "partial" }],
      commitCancelled: () => {
        committed = true;
      },
    });
    assert.equal(skipped.id, "");
  }
  assert.equal(committed, false);
  assert.equal(events.length, 0);
  assert.equal(db.listMessages(archivedSess.id).length, 0);

  // SessionWorkflowManager.onTurnFinished never resurrects a disposed session
  const wfSid = "wf-disposed";
  rt.sessionWorkflows.onTurnStarted(wfSid);
  rt.sessionWorkflows.disposeSession(wfSid);
  rt.sessionWorkflows.onTurnFinished(wfSid, "cancelled");
  assert.equal(rt.sessionWorkflows.listStatuses()[wfSid], undefined);

  // End-to-end mid-turn veloom:sessions:delete
  const liveSess = db.createSession(project.id, "api:p", "mid-turn-delete");
  let jobDisposed = false;
  Object.assign(rt, {
    jobRegistry: {
      disposeSession: async () => {
        await new Promise((r) => setTimeout(r, 25));
        jobDisposed = true;
      },
    },
  });
  let fetchGate = deferred();
  net.fetch = (async (_url: unknown, init?: RequestInit) => {
    fetchGate.resolve();
    await new Promise<void>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => setTimeout(() => reject(new Error("aborted")), 30));
    });
    return makeOpenAiSseResponse("never");
  }) as unknown as typeof fetch;

  const ipc = captureIpcHandlers(rt);
  events.length = 0;
  const turnPromise = executeChatTurn(rt, liveSess.id, "hello streaming");
  await fetchGate.promise;
  await ipc.invoke("veloom:sessions:delete", liveSess.id);
  await turnPromise;

  assert.equal(jobDisposed, true);
  assert.equal(db.getSession(liveSess.id), null);
  assert.equal(rt.sessionWorkflows.listStatuses()[liveSess.id], undefined);
  assert.equal(
    events.some((e) => e.type === "turn_error" || e.type === "turn_completed"),
    false
  );

  // End-to-end mid-turn veloom:sessions:setArchived
  const archLive = db.createSession(project.id, "api:p", "mid-turn-archive");
  fetchGate = deferred();
  const archTurnPromise = executeChatTurn(rt, archLive.id, "hello archive");
  await fetchGate.promise;
  const archivedRecord = (await ipc.invoke("veloom:sessions:setArchived", archLive.id, true)) as {
    archived: boolean;
  };
  await archTurnPromise;
  assert.equal(archivedRecord.archived, true);
  assert.equal(rt.sessionWorkflows.listStatuses()[archLive.id], undefined);
});

test("R2-P1-06: PTY termination kills process group descendants and window crash/reload/close hooks dispose terminals", async (t) => {
  const dir = await makeTempDir(t, "veloom-b3-r2p106-");
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const rt = await makeBaseRuntime(t, { db, dataDir: dir });

  if (process.platform !== "win32") {
    const pidFile = join(dir, "child.pid");
    let output = "";
    const mgr = new TerminalSessionManager((ev) => {
      if (ev.type === "data") output += ev.data;
    });
    t.after(() => mgr.disposeAll());
    const term = mgr.create(dir, 80, 24);
    assert.equal(mgr.activeCount(), 1);
    mgr.write(term.id, `sleep 30 & echo $! > "${pidFile}"; echo READY_PID\n`);
    let childPid = 0;
    for (const deadline = Date.now() + 5000; Date.now() < deadline && !childPid; ) {
      const parsed = Number((await readFile(pidFile, "utf8").catch(() => "")).trim());
      if (Number.isInteger(parsed) && parsed > 0) childPid = parsed;
      else await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(childPid > 0, `expected spawned background pid, output=${output.slice(0, 200)}`);
    mgr.kill(term.id);
    assert.equal(mgr.activeCount(), 0);

    let alive = true;
    for (const killDeadline = Date.now() + 2500; Date.now() < killDeadline && alive; ) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 40));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, `descendant pid ${childPid} must not survive terminal kill`);
  }

  let disposeCount = 0;
  Object.assign(rt, { terminalManager: { disposeAll: () => (disposeCount += 1) } });
  const main = makeMockResilienceWin();
  rt.mainWindow = main.win as unknown as MainRuntime["mainWindow"];
  attachWindowResilience(rt, main.win as unknown as Electron.BrowserWindow, {
    label: "MainWindow",
    allowAutoReload: false,
  });
  main.listeners.get("render-process-gone")?.({}, { reason: "crashed", exitCode: 1 });
  assert.equal(disposeCount, 1);

  const popup = makeMockResilienceWin();
  attachWindowResilience(rt, popup.win as unknown as Electron.BrowserWindow, {
    label: "LoomiPopup",
    allowAutoReload: false,
  });
  popup.listeners.get("render-process-gone")?.({}, { reason: "crashed", exitCode: 1 });
  assert.equal(disposeCount, 1);

  const mainWinSource = await readFile(join(process.cwd(), "apps/desktop/src/MainWindow.ts"), "utf8");
  assert.match(mainWinSource, /createdWin\.on\("closed"[\s\S]*?terminalManager\?\.disposeAll\(\)/);
  assert.match(mainWinSource, /did-start-navigation[\s\S]*?terminalManager\?\.disposeAll\(\)/);
});

test("R2-P1-07: shutdown drains active Direct API turn before closing SQLite, preserving cancelled reply and usage", async (t) => {
  const dir = await makeTempDir(t, "veloom-b3-r2p107-");
  const dbPath = join(dir, "shutdown.sqlite");
  const db = new VeloomDatabase(dbPath);
  const project = db.upsertProject("p", dir);
  const session = db.createSession(project.id, "api:p", "shutdown-drain");
  const rt = await makeBaseRuntime(t, { db, dataDir: dir, profiles: [makeApiProfile()] });

  const delivered = deferred();
  net.fetch = (async (_url: unknown, init?: RequestInit) => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: "Partial reply before quit" }, finish_reason: null }],
              usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
            })}\n\n`
          )
        );
        delivered.resolve();
        init?.signal?.addEventListener("abort", () =>
          setTimeout(() => {
            try {
              controller.close();
            } catch {}
          }, 50)
        );
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;

  const turnPromise = executeChatTurn(rt, session.id, "write something long");
  await delivered.promise;
  await new Promise((r) => setTimeout(r, 20));

  rt.isQuitting = true;
  for (const [, controller] of rt.activeTurns) {
    controller.abort(new Error("应用正在退出"));
  }
  const drained = await drainAllActiveTurns(rt, 4000);
  assert.equal(drained, true);
  db.close();
  await turnPromise;

  const reopened = new VeloomDatabase(dbPath);
  t.after(() => reopened.close());
  const messages = reopened.listMessages(session.id);
  assert.equal(messages.length, 2);
  assert.match(messages[1]?.content ?? "", /Partial reply before quit/);
  const usageRows = reopened.listSessionUsageEvents(session.id);
  assert.equal(usageRows.length, 1);
  assert.equal(usageRows[0]?.totalTokens, 52);

  const mainSource = await readFile(join(process.cwd(), "apps/desktop/src/Main.ts"), "utf8");
  const drainIdx = mainSource.indexOf("drainAllActiveTurns(rt");
  const compactDrainIdx = mainSource.indexOf("abortAndDrainCompactions(rt");
  const dbCloseIdx = mainSource.indexOf("rt.db?.close()");
  assert.ok(drainIdx > 0 && compactDrainIdx > 0 && dbCloseIdx > drainIdx && dbCloseIdx > compactDrainIdx);
});

test("R5-P1-04 & R5-P1-05: scoped compaction persists visible summary, clears acp_session_id, rotates scope.stream, records usage, and unsticks OpenCode Go overflow", async (t) => {
  const dir = await makeTempDir(t, "veloom-b3-r5p104-05-");
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("p", dir);
  const profile = makeApiProfile("go", {
    name: "OpenCode Go",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    defaultModel: "go-model",
    models: ["go-model"],
  });
  const session = db.createSession(project.id, "api:go", "scoped-compaction");
  db.updateSessionConfig(session.id, { modelId: "go-model" });
  db.updateSessionAcpId(session.id, "stale-acp-id-123");

  seedMessagePairs(db, session.id, 0, 5, "api:go");
  const rt = await makeBaseRuntime(t, { db, dataDir: dir, profiles: [profile] });
  rt.cachedPreferences.agent = {
    ...DEFAULT_APP_PREFERENCES.agent!,
    autoCompactEnabled: true,
    autoCompactKeepRecentMessages: 4,
  };
  captureApiRecipient(rt, db.getSession(session.id)!, profile)();

  const initialStream = "stream-v1";
  const initialSalt = "salt-v1";
  const expectedRecipient = createHash("sha256")
    .update(
      JSON.stringify([
        initialSalt,
        profile.id,
        profile.baseUrl,
        profile.protocol,
        profile.apiKey,
        Object.entries(profile.headers ?? {}).sort(),
      ])
    )
    .digest("hex");
  db.saveHistoryScope(session.id, {
    provider: "api:go",
    model: "go-model",
    recipient: expectedRecipient,
    salt: initialSalt,
    stream: initialStream,
    exclude: [],
    materials: {},
  });

  net.fetch = (async () =>
    makeOpenAiSseResponse("精炼摘要：已完成前 3 轮基础调研。", {
      prompt_tokens: 900,
      completion_tokens: 120,
      total_tokens: 1020,
    })) as unknown as typeof fetch;

  const compactRes = await compactSessionHistory(rt, session.id);
  assert.equal(compactRes.ok, true, compactRes.error);
  assert.equal(compactRes.compactedCount, 6);
  assert.ok(compactRes.nextStream && compactRes.nextStream !== initialStream);

  const allMsgs = db.listMessages(session.id);
  const summaryRows = allMsgs.filter(
    (m) => m.role === "system" && m.blocks?.some((b) => b.type === "compaction")
  );
  assert.equal(summaryRows.length, 1);
  assert.match(summaryRows[0]?.content ?? "", /精炼摘要/);

  const nextScope = db.historyScope(session.id);
  assert.ok(nextScope && nextScope.stream === compactRes.nextStream && nextScope.salt === initialSalt);
  const llmHistory = scopedHistory(allMsgs, nextScope);
  assert.equal(llmHistory.filter((m) => m.role === "system").length, 1);
  assert.equal(llmHistory.length, 5);
  assert.equal(db.getSession(session.id)?.acpSessionId, null);

  const usageAfterCompact = db.listSessionUsageEvents(session.id);
  assert.deepEqual(
    usageAfterCompact.map((u) => [u.inputTokens, u.outputTokens, u.totalTokens]),
    [[900, 120, 1020]]
  );

  // OpenCode Go overflow auto-compact rotates x-opencode-session & preserves compacted scope
  seedMessagePairs(db, session.id, 5, 8, "api:go");
  const seenOpenCodeSessions: string[] = [];
  let fetchStep = 0;
  net.fetch = (async (_url: unknown, init?: RequestInit) => {
    const ocHeader = new Headers(init?.headers).get("x-opencode-session") ?? "";
    fetchStep += 1;
    if (fetchStep === 1) {
      seenOpenCodeSessions.push(ocHeader);
      return new Response(
        JSON.stringify({
          error: { code: "context_length_exceeded", message: "context_length_exceeded" },
        }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    }
    if (fetchStep === 2) {
      return makeOpenAiSseResponse("溢出后压缩摘要：保留关键结论。", {
        prompt_tokens: 700,
        completion_tokens: 80,
        total_tokens: 780,
      });
    }
    seenOpenCodeSessions.push(ocHeader);
    return makeOpenAiSseResponse("Recovered reply after stream rotation.", {
      prompt_tokens: 300,
      completion_tokens: 40,
      total_tokens: 340,
    });
  }) as unknown as typeof fetch;

  const overflowTurn = await executeChatTurn(rt, session.id, "continue after overflow");
  assert.equal(overflowTurn.ok, true, overflowTurn.error);
  assert.equal(seenOpenCodeSessions.length, 2);
  assert.ok(seenOpenCodeSessions[0] && seenOpenCodeSessions[1]);
  assert.notEqual(seenOpenCodeSessions[0], seenOpenCodeSessions[1]);

  const finalScope = db.historyScope(session.id);
  assert.ok(finalScope);
  assert.notEqual(finalScope.stream, compactRes.nextStream);
  assert.match(finalScope.summary?.text ?? "", /溢出后压缩摘要/);
  assert.equal(
    apiSessionProfile(profile, finalScope.stream).headers?.["x-opencode-session"],
    seenOpenCodeSessions[1]
  );

  const blank1 = apiSessionProfile(profile, "   ").headers?.["x-opencode-session"];
  const blank2 = apiSessionProfile(profile, "   ").headers?.["x-opencode-session"];
  assert.ok(blank1 && blank2 && blank1 !== blank2);
});
