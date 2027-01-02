import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import type { TerminalSessionManager } from "../apps/desktop/src/ProjectTerminalManager.js";
import type { IpcTrustScope } from "../apps/desktop/src/SecureIpc.js";
import type {
  DisplayWorkArea,
  WorkbenchDragGhostController,
} from "../apps/desktop/src/WorkbenchDragCoordinator.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { StreamEvent } from "../packages/shared/src/Types.js";
import {
  type DetachedWorkbenchWindowId,
  WORKBENCH_WINDOW_ARG_FLAG,
  type WorkbenchBounds,
  type WorkbenchSerializedTab,
  type WorkbenchWindowId,
} from "../packages/shared/src/WorkbenchWindowTypes.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const rej = assert.rejects;
const noop = () => undefined;
let nextWcId = 100;

const rect = (x: number, y: number, width: number, height: number): WorkbenchBounds => ({
  x,
  y,
  width,
  height,
});

class FakeWebContents extends EventEmitter {
  readonly id = ++nextWcId;
  readonly mainFrame: { url: string };
  readonly sent: Array<{ channel: string; payload: unknown }> = [];
  readonly session = {
    webRequest: { onHeadersReceived: noop, onBeforeRequest: noop },
    setPermissionRequestHandler: noop,
    setPermissionCheckHandler: noop,
    on: noop,
  };
  destroyed = false;
  loading = false;
  constructor(url: string) {
    super();
    this.mainFrame = { url };
  }
  isDestroyed = () => this.destroyed;
  isLoading = () => this.loading;
  send = (channel: string, payload: unknown) => this.sent.push({ channel, payload });
  setWindowOpenHandler = noop;
  reload = noop;
}

class FakeBrowserWindow extends EventEmitter {
  readonly webContents: FakeWebContents;
  readonly options: Record<string, unknown>;
  bounds: WorkbenchBounds;
  visible: boolean;
  focused = false;
  minimized = false;
  destroyed = false;
  destroyCount = 0;
  constructor(o: Record<string, unknown> = {}) {
    super();
    const n = (k: string, d: number) => (typeof o[k] === "number" ? (o[k] as number) : d);
    this.options = o;
    this.bounds = rect(n("x", 100), n("y", 100), n("width", 720), n("height", 760));
    this.visible = o.show !== false;
    this.webContents = new FakeWebContents(
      typeof o.initialUrl === "string" ? o.initialUrl : "file:///app/dist/ui/index.html"
    );
  }
  isDestroyed = () => this.destroyed;
  getBounds = () => ({ ...this.bounds });
  getContentBounds = () => ({ ...this.bounds });
  setBounds = (next: WorkbenchBounds) => (this.bounds = { ...next });
  isVisible = () => this.visible;
  isFocused = () => this.focused;
  isMinimized = () => this.minimized;
  setTitle = noop;
  show = () => (this.visible = true);
  restore = () => (this.minimized = false);
  focus() {
    this.focused = true;
    this.emit("focus");
  }
  loadURL = async (url: string) => (this.webContents.mainFrame.url = url);
  loadFile = async (p: string, o?: { hash?: string }) =>
    (this.webContents.mainFrame.url = o?.hash ? `${pathToFileURL(p).href}#${o.hash}` : pathToFileURL(p).href);
  simulateUserClose() {
    let defaultPrevented = false;
    this.emit("close", { preventDefault: () => (defaultPrevented = true) });
    if (!defaultPrevented && !this.destroyed) this.destroy();
    return { defaultPrevented };
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.destroyCount += 1;
    this.webContents.destroyed = true;
    this.emit("closed");
  }
}

type IpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
const bridge = {
  BrowserWindowCtor: FakeBrowserWindow,
  createdWindows: [] as FakeBrowserWindow[],
  ipcHandlers: new Map<string, IpcHandler>(),
  exposedMainWorld: new Map<string, unknown>(),
  rendererInvokeCalls: [] as unknown[][],
};
(globalThis as Record<string, unknown>).__wbRegressionElectron = bridge;

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "const b=globalThis.__wbRegressionElectron,n=()=>{},wa={workArea:{x:0,y:0,width:1440,height:900}}," +
      "s=()=>({webRequest:{onHeadersReceived:n,onBeforeRequest:n},setPermissionRequestHandler:n,setPermissionCheckHandler:n,on:n});" +
      "export class BrowserWindow extends b.BrowserWindowCtor{constructor(o){super(o);b.createdWindows.push(this);}}" +
      "export const app={isPackaged:false,getLocale:()=>'zh-CN',getPath:()=>'/tmp',getVersion:()=>'0.1.0',on:n,quit:n,isReady:()=>true}," +
      "ipcMain={handle:(c,f)=>{b.ipcHandlers.set(c,f)},removeHandler:(c)=>{b.ipcHandlers.delete(c)},on:n,once:n}," +
      "session={defaultSession:s(),fromPartition:s},contextBridge={exposeInMainWorld:(k,v)=>{b.exposedMainWorld.set(k,v)}}," +
      "ipcRenderer={invoke:async(...a)=>{b.rendererInvokeCalls.push(a);return{ok:true}},on:n,off:n,removeListener:n}," +
      "webUtils={getPathForFile:()=>''},dialog={showMessageBox:async()=>({response:0})},shell={trashItem:async()=>{},openExternal:async()=>{}}," +
      "nativeTheme={themeSource:'system',shouldUseDarkColors:false},nativeImage={createFromPath:()=>({isEmpty:()=>true})}," +
      "screen={getCursorScreenPoint:()=>({x:500,y:400}),getPrimaryDisplay:()=>wa,getAllDisplays:()=>[wa],getDisplayMatching:()=>wa,getDisplayNearestPoint:()=>wa}," +
      "protocol={handle:n},Menu={},Tray={},globalShortcut={},safeStorage={isEncryptionAvailable:()=>false},net={};"
  );

const electronHook = registerHooks({
  resolve: (name, ctx, next) =>
    name === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(name, ctx),
});

const { WorkbenchWindowHub } = await import("../apps/desktop/src/WorkbenchWindowHub.js");
const { registerWorkbenchWindowIpc } = await import("../apps/desktop/src/WorkbenchWindowIpc.js");
const { isTrustedIpcEvent, resolveIpcSenderWindowId } = await import("../apps/desktop/src/SecureIpc.js");
const { registerSurfaceIpc } = await import("../apps/desktop/src/SurfaceIpc.js");
const { broadcastWorkbenchEvent, sendEvent, stopActiveFileWatcher, watchProjectFile } = await import(
  "../apps/desktop/src/MainRuntimeWorkspace.js"
);

type Hub = InstanceType<typeof WorkbenchWindowHub>;
const APP_ROOT = "/veloom-test-app";
const ENTRY_URL = pathToFileURL(join(APP_ROOT, "dist", "ui", "index.html")).href;
const prevTab = (id: string, name = `${id}.md`): WorkbenchSerializedTab => ({
  id,
  kind: "preview",
  title: name,
  initialMode: "preview",
  entry: { name, path: `/proj/${name}`, relativePath: name, isDirectory: false, size: 64, ext: ".md" },
});
const syncReq = (
  tabs: WorkbenchSerializedTab[],
  activeTabId: string,
  projectName = "Proj",
  root = "/proj"
) => {
  return { projectId: "proj-1", projectRoot: root, projectName, activeSessionId: "s1", tabs, activeTabId };
};
const _tabIds = (hub: Hub, id: WorkbenchWindowId) => hub.getState(id).group.tabs.map((x) => x.id);
const detachId = (hub: Hub, src: WorkbenchWindowId, ids: string[]) =>
  hub.detachTabs({ sourceWindowId: src, tabIds: ids }).windowId as DetachedWorkbenchWindowId;
const makeEv = (win: FakeBrowserWindow, f?: { url?: string }) =>
  ({ sender: win.webContents, senderFrame: f ?? win.webContents.mainFrame }) as unknown as IpcMainInvokeEvent;

type FixtureOpts = {
  workArea?: DisplayWorkArea;
  now?: () => number;
  isHeadless?: boolean;
  ghost?: WorkbenchDragGhostController;
  focusSpy?: (w: FakeBrowserWindow) => void;
  initialPtys?: Array<[string, string]>;
  realFactory?: boolean;
};

function createFixture(t: TestContext, opts?: FixtureOpts) {
  const mainWin = new FakeBrowserWindow({ ...rect(40, 40, 1200, 820), initialUrl: ENTRY_URL });
  const loomiWin = new FakeBrowserWindow({ ...rect(900, 80, 420, 540), initialUrl: `${ENTRY_URL}#loomi` });
  const ptyOwners = new Map<string, string>(opts?.initialPtys);
  const termLog: string[] = [];
  const terminalManager = {
    setOwner(id: string, owner: string) {
      ptyOwners.set(id, owner);
      termLog.push(`setOwner:${id}:${owner}`);
      return true;
    },
    getOwner: (id: string) => ptyOwners.get(id) ?? null,
    disposeByOwner(owner: string) {
      const owned = [...ptyOwners.entries()].filter(([, cur]) => cur === owner);
      for (const [id] of owned) ptyOwners.delete(id);
      termLog.push(`disposeByOwner:${owner}:${owned.length}`);
      return owned.length;
    },
    disposeAll: () => ptyOwners.clear(),
  } as unknown as TerminalSessionManager;
  const rt = {
    appRoot: APP_ROOT,
    mainWindow: mainWin as unknown as BrowserWindow,
    loomiPopup: loomiWin as unknown as BrowserWindow,
    isQuitting: false,
    shutdown: false,
    activeFileWatcher: null,
    fileWatchers: new Map(),
    terminalManager,
    cachedPreferences: { theme: "light" },
    workbenchHub: null,
    db: {
      surface: () => ({ revision: 1, changes: {}, canShare: true }),
      getSession: (id: string) => ({ id, projectId: "proj-1" }),
    },
    loomCore: {
      surface: () => ({ revision: 1, changes: {}, canShare: false }),
      lite: async () => ({ workId: "w1" }),
    },
  } as unknown as MainRuntime;
  const created = new Map<DetachedWorkbenchWindowId, FakeBrowserWindow>();
  const area = opts?.workArea ?? rect(0, 25, 1440, 875);
  const resolver = {
    getDisplayMatching: () => area,
    getDisplayNearestPoint: () => area,
    getPrimaryWorkArea: () => area,
    getAllWorkAreas: () => [area],
  };
  let createCount = 0;
  const hubOpts: Partial<import("../apps/desktop/src/WorkbenchWindowHub.js").WorkbenchWindowHostAdapter> = {
    getDisplayResolver: () => resolver,
    isHeadless: () => opts?.isHeadless ?? true,
    isDarkTheme: () => false,
    now: opts?.now,
    focusMainWindow: opts?.focusSpy ? () => opts.focusSpy!(mainWin) : undefined,
    createGhostOverlay: opts?.ghost ? () => opts.ghost! : undefined,
  };
  if (!opts?.realFactory) {
    hubOpts.createDetachedWindow = ({ windowId, bounds, title, onUserCloseAttempt, onClosed, onFocused }) => {
      createCount += 1;
      const url = `${ENTRY_URL}#workbench?windowId=${windowId}`;
      const win = new FakeBrowserWindow({ ...bounds, title, initialUrl: url });
      win.on("focus", onFocused);
      win.on("close", (ev: { preventDefault: () => void }) => {
        if (!rt.isQuitting && !rt.shutdown) {
          ev.preventDefault();
          onUserCloseAttempt();
        }
      });
      win.on("closed", onClosed);
      created.set(windowId, win);
      return win as unknown as BrowserWindow;
    };
  }
  const hub = new WorkbenchWindowHub(rt, hubOpts);
  rt.workbenchHub = hub;
  t.after(() => hub.disposeAll());
  return { rt, mainWin, loomiWin, hub, created, ptyOwners, termLog, getCreateCount: () => createCount };
}

// 1. WorkbenchWindowHub state machine

test("SecureIpc: isTrustedIpcEvent enforces all 6 scopes, fail-closed checks, and resolveIpcSenderWindowId", (t) => {
  const { rt, mainWin, loomiWin, hub, created } = createFixture(t);
  hub.syncMainGroup(syncReq([prevTab("p1")], "p1"));
  const detId = detachId(hub, "main", ["p1"]);
  const detWin = created.get(detId)!;
  const [mainEv, loomiEv, wbEv] = [mainWin, loomiWin, detWin].map((w) => makeEv(w));
  const matrix: Array<[IpcTrustScope, boolean, boolean, boolean]> = [
    ["main-only", true, false, false],
    ["loomi-only", false, true, false],
    ["main-or-loomi", true, true, false],
    ["workbench-only", false, false, true],
    ["main-or-workbench", true, false, true],
    ["all-windows", true, true, true],
  ];
  const check = (ev: IpcMainInvokeEvent, s: IpcTrustScope) => isTrustedIpcEvent(rt, ev, s);
  for (const [s, m, l, w] of matrix)
    deq([check(mainEv!, s), check(loomiEv!, s), check(wbEv!, s)], [m, l, w], s);
  const resIds = [mainEv!, wbEv!, loomiEv!].map((ev) => resolveIpcSenderWindowId(rt, ev));
  deq(resIds, ["main", detId, null]);
  const assertBlocked = (ev: IpcMainInvokeEvent, tag: string) => {
    for (const [s] of matrix) eq(check(ev, s), false, `${tag}:${s}`);
    eq(resolveIpcSenderWindowId(rt, ev), null, tag);
  };
  assertBlocked(makeEv(detWin, { url: detWin.webContents.mainFrame.url }), "subframe");
  const badUrls = "https://evil.example/|file:///etc/passwd|about:blank|devtools://devtools/x|".split("|");
  const origUrl = detWin.webContents.mainFrame.url;
  for (const bad of badUrls) {
    detWin.webContents.mainFrame.url = bad;
    assertBlocked(wbEv!, bad);
  }
  detWin.webContents.mainFrame.url = origUrl;
  detWin.destroyed = true;
  detWin.webContents.destroyed = true;
  assertBlocked(wbEv!, "destroyed");
});

test("SurfaceIpc & WorkbenchWindowIpc: detached workbench allows chat surface, rejects loomi surface, and enforces channel scopes", async (t) => {
  bridge.ipcHandlers.clear();
  const { rt, mainWin, loomiWin, hub, created } = createFixture(t);
  let [chatCalls, loomiCalls] = [0, 0];
  (rt.db as unknown as { surface: () => unknown }).surface = () => {
    chatCalls += 1;
    return { revision: 2, changes: {}, canShare: true };
  };
  (rt.loomCore as unknown as { surface: () => unknown; surfacePolicy: () => unknown }).surface = () => {
    loomiCalls += 1;
    return { revision: 3, changes: {}, canShare: false };
  };
  (rt.loomCore as unknown as { surfacePolicy: () => unknown }).surfacePolicy = () => ({
    outboundBlocked: false,
    chatLocalOnly: false,
    rules: "",
  });
  const bindPopupReply = registerSurfaceIpc(rt);
  registerWorkbenchWindowIpc(rt);
  hub.syncMainGroup(syncReq([prevTab("p1"), prevTab("p2")], "p1"));
  const [det1, det2] = [detachId(hub, "main", ["p1"]), detachId(hub, "main", ["p2"])];
  const [det1Ev, mainEv, loomiEv] = [created.get(det1)!, mainWin, loomiWin].map((w) => makeEv(w));
  const call = (ch: string, ev: IpcMainInvokeEvent, ...args: unknown[]) =>
    Promise.resolve(bridge.ipcHandlers.get(ch)!(ev, ...args));
  const digest = "a".repeat(64);
  const req = { owner: { kind: "chat", sessionId: "s1", messageId: "m1", blockId: "b1" }, slot: 0, digest };
  const loomiReq = { owner: { kind: "loomi", turnId: "turn-1", domain: "work" }, slot: 0, digest };
  const promoReq = { ...req, title: "T", domain: "work" };
  eq(((await call("veloom:surface:state", det1Ev!, req)) as { revision: number }).revision, 2);
  eq(chatCalls, 1);
  // Detached window without a bound Loomi artifact tab cannot read unbound Loomi turns (P2-R1-C-P0-1).
  await rej(() => call("veloom:surface:state", det1Ev!, loomiReq), /无权跨边界访问|未授权窗口|无权访问/);
  eq(loomiCalls, 0);
  bindPopupReply(loomiWin.webContents as unknown as Electron.WebContents, "turn-1");
  eq(((await call("veloom:surface:state", loomiEv!, loomiReq)) as { revision: number }).revision, 3);
  await rej(() => call("veloom:surface:state", loomiEv!, req), /仅可访问本窗口当前回复/);
  await rej(() => call("veloom:surface:promote", loomiEv!, promoReq), /未授权窗口/);
  eq(await call("veloom:surface:promote", det1Ev!, promoReq), true);

  await rej(() => call("veloom:workbench:restoreLayout", det1Ev!, { version: 1, windows: [] }), /未授权窗口/);
  await rej(() => call("veloom:workbench:dockWindow", mainEv!, { windowId: det1 }), /未授权窗口/);
  await rej(() => call("veloom:workbench:getState", det1Ev!, det2), /仅可读取自身状态/);
  eq(((await call("veloom:workbench:dockWindow", det1Ev!, { windowId: det2 })) as { ok: boolean }).ok, false);
  const spoofMerge = (await call("veloom:workbench:mergeTabs", det1Ev!, {
    sourceWindowId: det2,
    targetWindowId: det1,
    tabIds: ["p2"],
  })) as { ok: boolean };
  eq(spoofMerge.ok, false);
  await call("veloom:workbench:syncMainGroup", det1Ev!, syncReq([prevTab("p1", "r.md")], "p1", "DetProj"));
  deq([hub.getState("main").group.projectName, hub.getState(det1).group.projectName], ["Proj", "DetProj"]);
  await call("veloom:workbench:forwardToMainChat", det1Ev!, {
    sourceWindowId: det2,
    projectId: "p1",
    projectName: "DetProj",
    action: { type: "open_session", sessionId: "s9" },
  });
  const lastFwd = mainWin.webContents.sent.at(-1)?.payload as { sourceWindowId?: string } | undefined;
  eq(lastFwd?.sourceWindowId, det1);
});

test("Preload: --veloom-workbench-window enforces minimal-privilege allowlist and omits privileged namespaces & methods", async () => {
  const savedArgv = [...process.argv];
  bridge.exposedMainWorld.clear();
  bridge.rendererInvokeCalls.length = 0;
  const cleaned = process.argv.filter((a) => a !== "--veloom-loomi-popup" && a !== WORKBENCH_WINDOW_ARG_FLAG);
  process.argv = [...cleaned, WORKBENCH_WINDOW_ARG_FLAG];
  try {
    await import("../apps/desktop/src/Preload.js");
  } finally {
    process.argv = savedArgv;
  }

  const exposed = bridge.exposedMainWorld.get("veloom") as Record<string, Record<string, unknown>>;
  ok(exposed, "Preload must expose window.veloom");
  const forbidden =
    "providers,projects,sessions,schedules,extensions,usage,search,loomiPopup,portableRuntime,computerUse,webSearch";
  for (const ns of forbidden.split(",")) eq(exposed[ns], undefined, `Privileged '${ns}' must be undefined`);
  const allowedNs =
    "agent,browserBridge,chat,diagnostics,files,git,loom2,quickInbox,settings,speech,surface,terminal,workbench";
  deq(Object.keys(exposed).sort(), allowedNs.split(","));
  const pruned: Array<[string, string]> = [
    ["settings", "setPreferences,setTheme,getPermissionPolicy,setPermissionPolicy"],
    ["chat", "send,retryFromMessage,cancel,respondPermission,respondElicitation"],
    ["files", "pickExternalPaths,inspectLocalPaths,resolveDroppedFiles,generateOffice"],
    ["speech", "install,cancelInstall,uninstall"],
    ["agent", "steer,queueFollowup,listJobs,killJob"],
    ["workbench", "restoreLayout,onForwardedToMainChat"],
    ["quickInbox", "pickFiles,listDays,readDay,deleteEntry"],
    ["loom2", "listAttachableFiles"],
  ];
  for (const [ns, csv] of pruned)
    for (const m of csv.split(",")) eq(exposed[ns]?.[m], undefined, `${ns}.${m}`);
  const loom2Core = exposed.loom2?.core as Record<string, unknown> | undefined;
  for (const m of "lite,setEnabled,configure,clearSource,inspectConnector,retry,saveQuote,previewBriefExport,exportBrief".split(
    ","
  )) {
    eq(loom2Core?.[m], undefined, `loom2.core.${m}`);
  }
  for (const fn of [
    exposed.settings.getPreferences,
    exposed.chat.onEvent,
    exposed.files.readText,
    exposed.agent.createSidechat,
    exposed.agent.resolvePlanReview,
    exposed.speech.onInstallProgress,
    exposed.quickInbox.submit,
    exposed.loom2.createManualTodo,
    loom2Core?.overview,
  ])
    eq(typeof fn, "function");
  await (exposed.terminal.attach as (id: string, owner?: string) => Promise<unknown>)("term-9", "det-1");
  await (exposed.workbench.dockWindow as (req: unknown) => Promise<unknown>)({ windowId: "det-1" });
  deq(bridge.rendererInvokeCalls, [
    ["veloom:terminal:attach", "term-9", "det-1"],
    ["veloom:workbench:dockWindow", { windowId: "det-1" }],
  ]);
});
test("Broadcast: broadcastWorkbenchEvent targets selectively and sendEvent filters workbench allowlist (blocks browser_open_url)", (t) => {
  const { rt, mainWin, hub, created } = createFixture(t);
  hub.syncMainGroup(syncReq([prevTab("p1"), prevTab("p2")], "p1"));
  const [det1, det2] = [detachId(hub, "main", ["p1"]), detachId(hub, "main", ["p2"])];
  const [win1, win2] = [created.get(det1)!, created.get(det2)!];
  const counts = () => [mainWin, win1, win2].map((w) => w.webContents.sent.length);
  for (const w of [mainWin, win1, win2]) w.webContents.sent.length = 0;
  broadcastWorkbenchEvent(rt, "veloom:terminal:event", { type: "data", id: "t1", data: "all" });
  deq(counts(), [1, 1, 1]);
  broadcastWorkbenchEvent(rt, "veloom:terminal:event", { type: "data", id: "t1", data: "one" }, undefined, [
    det1,
  ]);
  deq(counts(), [1, 2, 1]);
  const ts = "2026-01-01T00:00:00Z";
  const draft = {
    draftId: "d1",
    filePath: "/proj/a.md",
    kind: "text" as const,
    status: "pending" as const,
    targetId: "t1",
    rationale: "r",
    originalText: "a",
    replacement: "b",
    createdAt: ts,
  };
  const msg = {
    id: "m1",
    sessionId: "s1",
    role: "assistant" as const,
    content: "ok",
    thought: "",
    toolCalls: [],
    providerId: null,
    createdAt: ts,
  };
  const allowed: StreamEvent[] = [
    { type: "file_changed", filePath: "/proj/a.md" },
    { type: "theme_changed", resolvedTheme: "dark" },
    { type: "draft_proposed", draft },
    { type: "turn_completed", sessionId: "s1", stopReason: "end_turn", message: msg },
  ];
  for (const ev of allowed) sendEvent(rt, ev);
  const w1Types = win1.webContents.sent
    .filter((r) => r.channel === "veloom:event")
    .map((r) => (r.payload as StreamEvent).type);
  deq(w1Types, ["file_changed", "theme_changed", "draft_proposed", "turn_completed"]);
  eq(win2.webContents.sent.filter((r) => r.channel === "veloom:event").length, 4);
  const before = counts();
  sendEvent(rt, { type: "browser_open_url", url: "https://example.com" });
  sendEvent(rt, { type: "file_changed", filePath: "/other-proj/secret.md" });
  deq(counts(), [before[0]! + 2, before[1]!, before[2]!]);
});

test("FileWatchers: stopActiveFileWatcher preserves detached windows' watchers unless rt.isQuitting or { force: true }", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-wb-watch-")));
  const [fMain, fDet, fShared] = [join(dir, "main.md"), join(dir, "det.md"), join(dir, "shared.md")];
  await Promise.all([writeFile(fMain, "m"), writeFile(fDet, "d"), writeFile(fShared, "s")]);
  const { rt, hub } = createFixture(t);
  t.after(async () => {
    stopActiveFileWatcher(rt, { force: true });
    await moveToSystemTrash(dir).catch(noop);
  });
  hub.syncMainGroup(syncReq([prevTab("p1"), prevTab("p2")], "p1", "Proj", dir));
  const det1 = detachId(hub, "main", ["p1"]);
  const watch = (f: string, owner: WorkbenchWindowId) => watchProjectFile(rt, f, owner);
  watch(fMain, "main");
  watch(fDet, det1);
  watch(fShared, "main");
  watch(fShared, det1);
  deq([rt.fileWatchers?.size, rt.fileWatchers?.get(fShared)?.refCount], [3, 2]);
  stopActiveFileWatcher(rt);
  deq(
    [rt.fileWatchers?.has(fMain), rt.fileWatchers?.has(fDet), rt.fileWatchers?.get(fShared)?.refCount],
    [false, true, 1]
  );
  hub.dockWindowToMain(det1);
  eq(rt.fileWatchers?.size, 0);
  const det2 = detachId(hub, "main", ["p2"]);
  watch(fMain, "main");
  watch(fDet, det2);
  stopActiveFileWatcher(rt, { force: true });
  deq([rt.fileWatchers?.size, rt.activeFileWatcher], [0, null]);
  watch(fMain, "main");
  watch(fDet, det2);
  rt.isQuitting = true;
  stopActiveFileWatcher(rt);
  deq([rt.fileWatchers?.size, rt.activeFileWatcher], [0, null]);
});

test.after(() => electronHook.deregister());
