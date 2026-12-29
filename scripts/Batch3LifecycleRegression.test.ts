import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AgentTeamBoard } from "../apps/desktop/src/AgentTeamBoard.js";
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
import { TurnInbox } from "../packages/acp-gateway/src/TurnInbox.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { DEFAULT_APP_PREFERENCES } from "../packages/config-store/src/StoreHelpers.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { ApiProviderProfile, StreamEvent } from "../packages/shared/src/Types.js";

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

const { ipcMain } = (await import(electronStub)) as {
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => void };
};
const { executeChatTurn } = await import("../apps/desktop/src/MainTurnExecution.js");
const { isRuntimeQuiescing, trackActiveTurn } = await import("../apps/desktop/src/MainTurnHelpers.js");
const { registerCoreIpc } = await import("../apps/desktop/src/MainIpcCore.js");
const { emptyProviderConfig, watchProjectFile } = await import("../apps/desktop/src/MainRuntime.js");
const { exportSanitizedBackupBuffer } = await import("../apps/desktop/src/BackupDiagnostics.js");
const { restoreBackupBufferWithQuiesce } = await import("../apps/desktop/src/BackupIpc.js");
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

function _makeApiProfile(id = "p", overrides: Partial<ApiProviderProfile> = {}): ApiProviderProfile {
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

function _makeOpenAiSseResponse(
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
    goalDriver: {
      disposeAll: () => {
        counts.goal += 1;
        order.push("goal");
      },
    },
    subagents: {
      disposeAll: async () => {
        counts.sub += 1;
        order.push("sub");
      },
    },
    sidechatService: {
      disposeAll: async () => {
        counts.side += 1;
        order.push("side");
      },
    },
    jobRegistry: {
      disposeAll: async () => {
        counts.jobs += 1;
        order.push("jobs");
      },
    },
    scheduler: {
      stop: async () => {
        counts.stop += 1;
        order.push("stop");
      },
      start: () => {
        counts.start += 1;
        order.push("start");
      },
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
