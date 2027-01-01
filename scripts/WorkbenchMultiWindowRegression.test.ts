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
import {
  TERMINAL_OUTPUT_BUFFER_MAX_BYTES,
  TerminalSessionManager,
  Utf8RingBuffer,
} from "../apps/desktop/src/ProjectTerminalManager.js";
import type { IpcTrustScope } from "../apps/desktop/src/SecureIpc.js";
import type {
  DisplayWorkArea,
  DropZoneCandidate,
  WorkbenchDragGhostController,
} from "../apps/desktop/src/WorkbenchDragCoordinator.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { StreamEvent, TerminalEvent } from "../packages/shared/src/Types.js";
import {
  type DetachedWorkbenchWindowId,
  MAX_DETACHED_WORKBENCH_WINDOWS,
  WORKBENCH_TRANSFER_TTL_MS,
  WORKBENCH_WINDOW_ARG_FLAG,
  type WorkbenchBounds,
  type WorkbenchDropTargetState,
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
const {
  clampBoundsToWorkArea,
  computeTabInsertIndex,
  hitTestWorkbenchDropTarget,
  orderWindowIdsFrontToBack,
  resolveWorkbenchDragEndPlan,
} = await import("../apps/desktop/src/WorkbenchDragCoordinator.js");
const { registerWorkbenchWindowIpc } = await import("../apps/desktop/src/WorkbenchWindowIpc.js");
const { isTrustedIpcEvent, resolveIpcSenderWindowId } = await import("../apps/desktop/src/SecureIpc.js");
const { registerSurfaceIpc } = await import("../apps/desktop/src/SurfaceIpc.js");
const { broadcastWorkbenchEvent, sendEvent, stopActiveFileWatcher, watchProjectFile } = await import(
  "../apps/desktop/src/MainRuntimeWorkspace.js"
);

type Hub = InstanceType<typeof WorkbenchWindowHub>;
const APP_ROOT = "/veloom-test-app";
const ENTRY_URL = pathToFileURL(join(APP_ROOT, "dist", "ui", "index.html")).href;
const guideTab: WorkbenchSerializedTab = { id: "guide", kind: "guide", title: "Guide" };
const prevTab = (id: string, name = `${id}.md`): WorkbenchSerializedTab => ({
  id,
  kind: "preview",
  title: name,
  initialMode: "preview",
  entry: { name, path: `/proj/${name}`, relativePath: name, isDirectory: false, size: 64, ext: ".md" },
});
const termTab = (id: string, ptySessionId?: string): WorkbenchSerializedTab => ({
  id,
  kind: "terminal",
  title: `Term ${id}`,
  ...(ptySessionId ? { ptySessionId } : {}),
});
const inArea = (b: WorkbenchBounds, a: DisplayWorkArea) =>
  b.x >= a.x && b.x + b.width <= a.x + a.width && b.y >= a.y && b.y + b.height <= a.y + a.height;
const syncReq = (
  tabs: WorkbenchSerializedTab[],
  activeTabId: string,
  projectName = "Proj",
  root = "/proj"
) => {
  return { projectId: "proj-1", projectRoot: root, projectName, activeSessionId: "s1", tabs, activeTabId };
};
const tabIds = (hub: Hub, id: WorkbenchWindowId) => hub.getState(id).group.tabs.map((x) => x.id);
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

async function waitFor(check: () => boolean, timeoutMs = 4000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !check()) await new Promise((r) => setTimeout(r, stepMs));
}

// 1. WorkbenchWindowHub state machine

test("Hub: syncMainGroup, detachTabs (skips guide, order, activeTabId, clamps bounds, PTY owner) and 4-window cap", (t) => {
  eq(MAX_DETACHED_WORKBENCH_WINDOWS, 4);
  const area = rect(0, 25, 1440, 875);
  const { mainWin, hub, created, termLog } = createFixture(t, { workArea: area });
  const rest = "p2,p3,p4,p5".split(",").map((id) => prevTab(id));
  const synced = hub.syncMainGroup(
    syncReq([guideTab, prevTab("p1"), termTab("t1", "pty-1"), ...rest], "t1", "Alpha")
  );
  deq([synced.group.tabs.length, synced.group.activeTabId], [7, "t1"]);
  eq(hub.detachTabs({ sourceWindowId: "main", tabIds: ["guide"] }).errorCode, "no_detachable_tabs");

  const det1 = hub.detachTabs({
    sourceWindowId: "main",
    tabIds: ["guide", "t1", "p1"],
    bounds: rect(5000, -400, 2400, 1800),
  });
  const det1Id = det1.windowId as DetachedWorkbenchWindowId;
  deq([det1.ok, det1.state?.group.activeTabId], [true, "t1"]);
  deq(
    det1.state?.group.tabs.map((x) => x.id),
    ["p1", "t1"]
  );
  deq(termLog, [`setOwner:pty-1:${det1Id}`]);
  const win1 = created.get(det1Id)!;
  ok(inArea(win1.bounds, area));
  deq(tabIds(hub, "main"), ["guide", "p2", "p3", "p4", "p5"]);
  const [m0, d0] = [mainWin.webContents.sent.length, win1.webContents.sent.length];
  hub.syncMainGroup(syncReq(hub.getState("main").group.tabs, "p2", "Alpha Renamed"));
  deq([mainWin.webContents.sent.length, win1.webContents.sent.length], [m0, d0 + 1]);
  eq(win1.webContents.sent.at(-1)?.channel, "veloom:workbench:stateUpdated");
  for (const id of ["p2", "p3", "p4"]) eq(hub.detachTabs({ sourceWindowId: "main", tabIds: [id] }).ok, true);
  const det5 = hub.detachTabs({ sourceWindowId: "main", tabIds: ["p5"] });
  deq([det5.ok, det5.errorCode, hub.getDetachedWindowIds().length], [false, "max_windows_reached", 4]);
  ok(det5.error?.includes("4") && tabIds(hub, "main").includes("p5"));
});

test("Hub: mergeTabs inserts at exact insertIndex, deduplicates tab IDs, updates PTY owner, and destroys empty source", (t) => {
  const { hub, created, termLog } = createFixture(t);
  const init = [guideTab, prevTab("a"), prevTab("b"), termTab("term1", "pty-m"), prevTab("c"), prevTab("d")];
  hub.syncMainGroup(syncReq(init, "a"));
  const [det1, det2] = [detachId(hub, "main", ["term1"]), detachId(hub, "main", ["c", "d"])];
  const same = hub.mergeTabs({ sourceWindowId: det1, targetWindowId: det1, tabIds: ["term1"] });
  eq(same.errorCode, "same_window");
  const m1 = hub.mergeTabs({ sourceWindowId: det2, targetWindowId: "main", tabIds: ["c"], insertIndex: 1 });
  deq([m1.ok, m1.closedSourceWindow, tabIds(hub, "main")], [true, false, ["guide", "c", "a", "b"]]);
  hub.syncDetachedGroup(det2, syncReq([prevTab("a", "a2.md"), prevTab("d")], "d"));
  eq(hub.mergeTabs({ sourceWindowId: det2, targetWindowId: "main", tabIds: ["a"], insertIndex: 4 }).ok, true);
  deq(tabIds(hub, "main"), ["guide", "c", "b", "a"]);
  const mEmpty = hub.mergeTabs({
    sourceWindowId: det1,
    targetWindowId: det2,
    tabIds: ["term1"],
    insertIndex: 0,
  });
  deq([mEmpty.ok, mEmpty.closedSourceWindow, created.get(det1)!.destroyCount], [true, true, 1]);
  deq([hub.getDetachedWindowIds().includes(det1), tabIds(hub, det2)], [false, ["term1", "d"]]);
  ok(termLog.includes(`setOwner:pty-m:${det2}`));
  deq(hub.closeEmptyWindow({ windowId: det2 }), { ok: true, closed: false });
});

test("Hub: dockWindowToMain transfers PTY BEFORE destroy & isQuitting closes directly", (t) => {
  bridge.createdWindows.length = 0;
  const { rt, hub, ptyOwners, termLog } = createFixture(t, {
    initialPtys: [["pty-live", "main"]],
    realFactory: true,
  });
  hub.syncMainGroup(syncReq([guideTab, termTab("termA", "pty-live"), prevTab("docA")], "termA"));
  const detA = detachId(hub, "main", ["termA", "docA"]);
  const winA = bridge.createdWindows.at(-1)!;
  const wp = winA.options.webPreferences as Record<string, unknown>;
  deq(
    [wp.additionalArguments, wp.sandbox, wp.contextIsolation, wp.nodeIntegration, wp.webviewTag],
    [[WORKBENCH_WINDOW_ARG_FLAG], true, true, false, true]
  );
  const origDestroy = winA.destroy.bind(winA);
  winA.destroy = () => {
    termLog.push("win.destroy");
    origDestroy();
  };
  termLog.length = 0;
  const dockRes = hub.dockWindowToMain(detA);
  deq([dockRes.ok, winA.isDestroyed(), hub.getDetachedWindowIds().length], [true, true, 0]);
  deq([tabIds(hub, "main"), ptyOwners.get("pty-live")], [["guide", "termA", "docA"], "main"]);
  const [iO, iD, iC] = [
    termLog.indexOf("setOwner:pty-live:main"),
    termLog.indexOf("win.destroy"),
    termLog.indexOf(`disposeByOwner:${detA}:0`),
  ];
  ok(iO >= 0 && iD > iO && iC > iD, termLog.join(" -> "));

  hub.detachTabs({ sourceWindowId: "main", tabIds: ["docA"] });
  const winB = bridge.createdWindows.at(-1)!;
  rt.isQuitting = true;
  deq(
    [winB.simulateUserClose().defaultPrevented, winB.isDestroyed(), tabIds(hub, "main").includes("docA")],
    [false, true, false]
  );
});

test("Hub: forwardToMainChat wakes/focuses main window, emits forwardedToMainChat, and defers while loading", (t) => {
  let focusCalls = 0;
  const { mainWin, hub } = createFixture(t, {
    isHeadless: false,
    focusSpy: (w) => {
      focusCalls += 1;
      w.restore();
      w.show();
      w.focus();
    },
  });
  mainWin.minimized = true;
  const payload = {
    sourceWindowId: "det-fwd" as DetachedWorkbenchWindowId,
    projectId: "proj-1",
    projectName: "Alpha",
    action: { type: "attach_file" as const, filePath: "/proj/README.md" },
  };
  eq(hub.forwardToMainChat(payload).ok, true);
  deq([focusCalls, mainWin.minimized], [1, false]);
  deq(mainWin.webContents.sent.at(-1), { channel: "veloom:workbench:forwardedToMainChat", payload });
  eq(hub.forwardToMainChat({ ...payload, focusMainWindow: false }).ok, true);
  eq(focusCalls, 1);
  mainWin.webContents.loading = true;
  const before = mainWin.webContents.sent.length;
  hub.forwardToMainChat({ ...payload, action: { type: "send_selection", text: "snippet" } });
  eq(mainWin.webContents.sent.length, before);
  mainWin.webContents.loading = false;
  mainWin.webContents.emit("did-finish-load");
  eq(mainWin.webContents.sent.length, before + 1);
});

test("Hub: restoreLayout clamps disconnected-monitor bounds, strips dead ptySessionIds, and caps at 4 windows", (t) => {
  const area = rect(0, 0, 1440, 900);
  const { hub, created } = createFixture(t, { workArea: area, initialPtys: [["pty-alive", "det-old"]] });
  const entry = (
    windowId: DetachedWorkbenchWindowId,
    tabs: WorkbenchSerializedTab[],
    bounds: WorkbenchBounds,
    activeTabId: string
  ) => ({
    ...syncReq(tabs, activeTabId, "P1", "/p1"),
    windowId,
    bounds,
  });
  const r1Tabs = [guideTab, termTab("t-dead", "pty-dead"), termTab("t-alive", "pty-alive"), prevTab("doc1")];
  const more = ["w2", "w3", "w4", "w5"].map((id) =>
    entry(`det-${id}`, [prevTab(id)], rect(80, 80, 600, 600), id)
  );
  const res = hub.restoreLayout({
    version: 1,
    updatedAt: "2026-01-01T00:00:00Z",
    windows: [
      entry("det-r1", r1Tabs, rect(4200, 1500, 800, 700), "t-dead"),
      entry("det-guide", [guideTab], rect(100, 100, 600, 600), "guide"),
      ...more,
    ],
  });
  deq([res.ok, res.restoredWindowIds.length, res.skippedCount], [true, MAX_DETACHED_WORKBENCH_WINDOWS, 2]);
  ok(inArea(created.get("det-r1")!.bounds, area));
  const tabs = hub.getState("det-r1").group.tabs;
  deq(
    tabs.map((x) => x.id),
    ["t-dead", "t-alive", "doc1"]
  );
  eq(tabs[0]?.kind === "terminal" ? tabs[0].ptySessionId : "bad", undefined);
  eq(tabs[1]?.kind === "terminal" ? tabs[1].ptySessionId : "bad", "pty-alive");
});

test("Hub: transferSnapshots supports one-time consume and 60s TTL eviction (WORKBENCH_TRANSFER_TTL_MS)", (t) => {
  eq(WORKBENCH_TRANSFER_TTL_MS, 60_000);
  let fakeNow = 1_000_000;
  const { hub } = createFixture(t, { now: () => fakeNow });
  const s1 = { kind: "text" as const, filePath: "/p/a.md", scrollTop: 240, cursorPos: 12 };
  const s2 = { kind: "mindmap" as const, viewport: { x: 5, y: 9, zoom: 1.25 } };
  const s3 = { kind: "browser" as const, currentUrl: "https://example.com" };
  hub.storeTransferSnapshots({ "tab-1": s1, "tab-2": s2, "tab-3": s3 });
  deq(hub.consumeTransferSnapshot("tab-1"), { ok: true, snapshot: s1 });
  deq(hub.consumeTransferSnapshot("tab-1"), { ok: true, snapshot: null });
  fakeNow += WORKBENCH_TRANSFER_TTL_MS - 1;
  eq(hub.pruneExpiredTransferSnapshots(), 0);
  deq(hub.consumeTransferSnapshot("tab-2"), { ok: true, snapshot: s2 });
  fakeNow += 1;
  eq(hub.pruneExpiredTransferSnapshots(), 1);
  deq(hub.consumeTransferSnapshot("tab-3"), { ok: true, snapshot: null });
});

// 2. WorkbenchDragCoordinator geometry & drag end plans

test("DragCoordinator: DIP hit-testing covers tabstrip insertIndex, collapsed main edge dock, desktop fallback, and Z-order occlusion", () => {
  const tabRects = [0, 1, 2].map((i) => ({ tabId: `t${i}`, ...rect(i * 100, 0, 100, 36), index: i }));
  deq(
    [20, 60, 180, 270].map((x) => computeTabInsertIndex(x, tabRects)),
    [0, 1, 2, 3]
  );
  const cand = (
    id: WorkbenchWindowId,
    b: WorkbenchBounds,
    strip: boolean,
    edge?: WorkbenchBounds
  ): DropZoneCandidate => ({
    windowId: id,
    contentBounds: b,
    zones: {
      windowId: id,
      tabStripRect: strip ? rect(0, 0, b.width, 36) : null,
      tabRects: strip ? tabRects : [],
      rightEdgeDockRect: edge ?? null,
    },
    visible: true,
  });
  const mainCol = cand("main", rect(0, 0, 1200, 800), false, rect(1144, 0, 56, 800));
  const detF = cand("det-front", rect(200, 100, 600, 500), true);
  const detR = cand("det-rear", rect(150, 200, 700, 500), true);
  const hit = (
    x: number,
    y: number,
    candidatesFrontToBack: DropZoneCandidate[],
    src: WorkbenchWindowId = "main"
  ) =>
    hitTestWorkbenchDropTarget({
      cursor: { x, y },
      dragId: "d",
      sourceWindowId: src,
      mode: "tab",
      tabIds: ["x"],
      candidatesFrontToBack,
    });

  const sHit = hit(360, 118, [detF, detR, mainCol]);
  deq([sHit.mode, sHit.targetWindowId, sHit.insertIndex], ["tabstrip", "det-front", 2]);
  const eHit = hit(1170, 300, [detF, mainCol], "det-front");
  deq([eHit.mode, eHit.targetWindowId], ["edge", "main"]);
  eq(hit(1170, 300, [mainCol], "main").mode, "desktop");
  // Front-to-back Z-order occlusion: detF body covers detR tabstrip at (300, 215)
  eq(hit(300, 215, [detF, detR]).mode, "desktop");
  const rHit = hit(300, 215, [detR, detF]);
  deq([rHit.mode, rHit.targetWindowId, rHit.insertIndex], ["tabstrip", "det-rear", 2]);
  eq(hit(300, 215, [{ ...detF, minimized: true }, detR]).targetWindowId, "det-rear");
  eq(hit(1400, 850, [detF, mainCol]).mode, "desktop");
  const zOrder = orderWindowIdsFrontToBack({
    focusedIds: ["det-b"],
    focusOrder: ["det-a", "main"],
    detachedIds: ["det-a", "det-b", "det-c"],
  });
  deq(zOrder, ["det-b", "det-a", "main", "det-c"]);
  deq(clampBoundsToWorkArea(rect(-200, -100, 200, 100), rect(0, 25, 1000, 700)), rect(0, 25, 420, 360));
});

test("DragCoordinator: resolveWorkbenchDragEndPlan & Hub drag lifecycle (reposition, split, merge, edge dock, cancel ghost)", (t) => {
  const sWin: WorkbenchWindowId = "det-1";
  const base = { dragId: "d1", sourceWindowId: sWin, tabIds: ["t1"], label: "t1", startedAt: 1 };
  const plan = (mode: "tab" | "window", dropTarget: WorkbenchDropTargetState, movingWholeDetached: boolean) =>
    resolveWorkbenchDragEndPlan({
      session: { ...base, mode },
      dropTarget,
      movingWholeDetached,
      isSourceDetached: true,
    });
  const desk: WorkbenchDropTargetState = { targetWindowId: null, mode: "desktop", active: true };
  deq(plan("tab", desk, true), { kind: "move_existing", sourceWindowId: sWin, repositionToCursor: true });
  const winPlan = plan("window", desk, true);
  deq(winPlan, { kind: "move_existing", sourceWindowId: sWin, repositionToCursor: false });
  deq(plan("tab", desk, false), { kind: "detach_new", sourceWindowId: sWin, tabIds: ["t1"] });
  const stripT: WorkbenchDropTargetState = {
    targetWindowId: "det-2",
    mode: "tabstrip",
    insertIndex: 1,
    active: true,
  };
  const mergePlan = plan("tab", stripT, false);
  deq(mergePlan, {
    kind: "merge",
    sourceWindowId: sWin,
    targetWindowId: "det-2",
    tabIds: ["t1"],
    insertIndex: 1,
  });
  const edgeT: WorkbenchDropTargetState = { targetWindowId: "main", mode: "edge", active: true };
  deq(plan("tab", edgeT, true), { kind: "dock_main", sourceWindowId: sWin });

  const ghostLog: string[] = [];
  const ghost: WorkbenchDragGhostController = {
    show: (_c, st) => ghostLog.push(`show:${st.tone}`),
    update: (_c, st) => ghostLog.push(`update:${st.tone}`),
    hide: () => ghostLog.push("hide"),
    dispose: () => ghostLog.push("dispose"),
  };
  const { mainWin, hub, created, getCreateCount } = createFixture(t, { isHeadless: false, ghost });
  hub.syncMainGroup(syncReq([guideTab, prevTab("t1"), prevTab("t2"), prevTab("t3")], "t1"));
  const [det1, det2] = [detachId(hub, "main", ["t1"]), detachId(hub, "main", ["t2", "t3"])];
  const [det1Win, det2Win] = [created.get(det1)!, created.get(det2)!];
  det1Win.setBounds(rect(80, 80, 520, 520));
  det2Win.setBounds(rect(700, 120, 600, 500));
  hub.reportDropZones({
    windowId: "main",
    tabStripRect: null,
    tabRects: [],
    rightEdgeDockRect: rect(1144, 0, 56, 820),
  });
  // Omitting rightEdgeDockRect preserves main's collapsed edge dock rect
  hub.reportDropZones({ windowId: "main", tabStripRect: null, tabRects: [] });
  const det2Tabs = [
    { tabId: "t2", ...rect(0, 0, 120, 36), index: 0 },
    { tabId: "t3", ...rect(120, 0, 120, 36), index: 1 },
  ];
  hub.reportDropZones({ windowId: det2, tabStripRect: rect(0, 0, 600, 36), tabRects: det2Tabs });
  const startDrag = (src: WorkbenchWindowId, ids: string[], x: number, y: number) =>
    hub.dragStart({
      sourceWindowId: src,
      mode: "tab",
      tabIds: ids,
      label: ids[0]!,
      cursorScreenPoint: { x, y },
    });
  const dragTo = (src: WorkbenchWindowId, ids: string[], x: number, y: number) => {
    startDrag(src, ids, x, y);
    return hub.dragEnd({ sourceWindowId: src, cursorScreenPoint: { x, y } });
  };

  // Sole tab dropped on desktop -> repositions existing window instead of destroy+recreate
  const createsBefore = getCreateCount();
  startDrag(det1, ["t1"], 1350, 820);
  eq(hub.dragMove({ sourceWindowId: det1, cursorScreenPoint: { x: 1360, y: 830 } }).ok, true);
  ok(ghostLog.some((e) => e.startsWith("update:")));
  const moved = hub.dragEnd({ sourceWindowId: det1, cursorScreenPoint: { x: 1360, y: 830 } });
  deq([moved.ok, moved.action, moved.targetWindowId], [true, "moved", det1]);
  deq([getCreateCount(), det1Win.destroyCount], [createsBefore, 0]);
  assert.notEqual(det1Win.bounds.x, 80);
  // cancelled: true -> zero state changes and unconditionally disposes ghost overlay
  ghostLog.length = 0;
  const det2Before = tabIds(hub, det2);
  startDrag(det2, ["t2"], 1350, 820);
  ok(ghostLog.some((e) => e.startsWith("show:")));
  deq(hub.dragEnd({ sourceWindowId: det2, cancelled: true }), { ok: true, action: "cancelled" });
  deq([ghostLog.at(-1), tabIds(hub, det2)], ["dispose", det2Before]);
  // Drag 1 of 2 tabs -> detaches det3; merge onto det2 tabstrip -> index 0; drag onto main edge -> docks
  const splitEnd = dragTo(det2, ["t2"], 1350, 820);
  eq(splitEnd.action, "detached");
  const det3 = splitEnd.targetWindowId as DetachedWorkbenchWindowId;
  deq([tabIds(hub, det2), tabIds(hub, det3)], [["t3"], ["t2"]]);
  hub.markWindowFocused(det2);
  deq(dragTo(det3, ["t2"], 710, 136), { ok: true, action: "merged", targetWindowId: det2 });
  deq(tabIds(hub, det2), ["t2", "t3"]);
  det2Win.focused = false;
  mainWin.focus();
  deq(dragTo(det1, ["t1"], 1210, 340), { ok: true, action: "docked", targetWindowId: "main" });
  ok(tabIds(hub, "main").includes("t1"));
});

// 3. ProjectTerminalManager

test("ProjectTerminalManager: Utf8RingBuffer (128KB) truncates cleanly on multi-byte UTF-8 without U+FFFD", () => {
  eq(TERMINAL_OUTPUT_BUFFER_MAX_BYTES, 128 * 1024);
  const [cjk, emoji] = ["中文脉络工作台测试", "🚀🎉🧪🔥✨"];
  for (let cap = 7; cap <= 24; cap += 1) {
    const single = new Utf8RingBuffer(cap);
    single.append(`A${cjk}${emoji}`);
    const multi = new Utf8RingBuffer(cap);
    for (const part of ["x", cjk, emoji, "yz", cjk]) multi.append(part);
    for (const buf of [single, multi]) {
      const out = buf.readAll();
      eq(out.includes("\uFFFD"), false, `cap=${cap} produced U+FFFD`);
      eq(Buffer.byteLength(out, "utf8"), buf.byteLength());
      ok(buf.byteLength() <= cap);
    }
  }
  const ring = new Utf8RingBuffer();
  for (let i = 0; i < 4500; i += 1) ring.append("前缀-中文输出-🚀🔥-0123456789\n");
  const sentinel = "__UTF8_RING_TAIL_终点_🏁__";
  ring.append(sentinel);
  const full = ring.readAll();
  const len = ring.byteLength();
  ok(len <= TERMINAL_OUTPUT_BUFFER_MAX_BYTES && len > TERMINAL_OUTPUT_BUFFER_MAX_BYTES - 128);
  deq(
    [Buffer.byteLength(full, "utf8"), full.includes("\uFFFD"), full.endsWith(sentinel)],
    [len, false, true]
  );
  ring.clear();
  eq(ring.byteLength(), 0);
});

test("ProjectTerminalManager: create(ownerWindowId), attach replays buffer & updates owner, disposeByOwner isolates detached PTYs, disposeAll cleans all", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "veloom-wb-pty-")));
  const events: TerminalEvent[] = [];
  const mgr = new TerminalSessionManager((ev) => events.push(ev));
  t.after(async () => {
    mgr.disposeAll();
    await moveToSystemTrash(workDir).catch(noop);
  });
  const hasData = (id: string, text: string) =>
    events.reduce((s, e) => (e.type === "data" && e.id === id ? s + e.data : s), "").includes(text);
  const termMain = mgr.create(workDir, 80, 24, { ownerWindowId: "main" });
  const termDet = mgr.create(workDir, 80, 24, { ownerWindowId: "det-alpha" });
  deq([mgr.getOwner(termMain.id), mgr.getOwner(termDet.id), mgr.activeCount()], ["main", "det-alpha", 2]);
  const isWin = process.platform === "win32";
  const waitMs = isWin ? 20_000 : 4000;
  const cmd = isWin && /^cmd(?:\.exe)?$/i.test(termDet.shell);
  const say = (a: string, b: string) =>
    !isWin ? `printf "${a}${b}\\n"\n` : cmd ? `echo ${a}^${b}\r\n` : `Write-Output ("${a}"+"${b}")\r\n`;
  const [m1, m2] = ["__WB_PTY_ATTACH_OK_1__", "__WB_PTY_STILL_ALIVE_2__"];
  eq(mgr.write(termDet.id, say("__WB_PTY_ATTACH_", "OK_1__")), true);
  await waitFor(() => hasData(termDet.id, m1), waitMs);
  const att = mgr.attach(termDet.id, "det-beta");
  deq([att.ok, att.alive, mgr.getOwner(termDet.id), mgr.activeCount()], [true, true, "det-beta", 2]);
  ok(att.bufferedOutput.includes(m1));
  eq(
    events.some((ev) => ev.type === "exit" && ev.id === termDet.id),
    false
  );
  deq([mgr.disposeByOwner("main"), mgr.activeCount(), mgr.getOwner(termMain.id)], [1, 1, null]);
  deq([mgr.attach(termMain.id).ok, mgr.getOwner(termDet.id)], [false, "det-beta"]);
  eq(mgr.write(termDet.id, say("__WB_PTY_STILL_", "ALIVE_2__")), true);
  await waitFor(() => hasData(termDet.id, m2), waitMs);
  ok(mgr.attach(termDet.id).bufferedOutput.includes(m2));
  mgr.disposeAll();
  deq([mgr.activeCount(), mgr.attach(termDet.id).ok], [0, false]);
});

// 4. SecureIpc, WorkbenchWindowIpc, SurfaceIpc & Preload minimal-privilege boundaries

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
    "providers,projects,sessions,schedules,extensions,usage,search,loom2,loomiPopup,quickInbox,portableRuntime,computerUse,webSearch";
  for (const ns of forbidden.split(",")) eq(exposed[ns], undefined, `Privileged '${ns}' must be undefined`);
  const allowedNs =
    "agent,browserBridge,chat,diagnostics,files,git,settings,speech,surface,terminal,workbench";
  deq(Object.keys(exposed).sort(), allowedNs.split(","));
  const pruned: Array<[string, string]> = [
    ["settings", "setPreferences,setTheme,getPermissionPolicy,setPermissionPolicy"],
    ["chat", "send,retryFromMessage,cancel,respondPermission,respondElicitation"],
    ["files", "pickExternalPaths,inspectLocalPaths,resolveDroppedFiles,generateOffice"],
    ["speech", "install,cancelInstall,uninstall,onInstallProgress"],
    ["agent", "steer,queueFollowup,resolvePlanReview,listJobs,killJob"],
    ["workbench", "restoreLayout,onForwardedToMainChat"],
  ];
  for (const [ns, csv] of pruned)
    for (const m of csv.split(",")) eq(exposed[ns]?.[m], undefined, `${ns}.${m}`);
  for (const fn of [
    exposed.settings.getPreferences,
    exposed.chat.onEvent,
    exposed.files.readText,
    exposed.agent.createSidechat,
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
