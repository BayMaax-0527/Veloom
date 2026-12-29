import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import type { TerminalSessionManager } from "../apps/desktop/src/ProjectTerminalManager.js";
import type {
  DisplayWorkArea,
  WorkbenchDragGhostController,
} from "../apps/desktop/src/WorkbenchDragCoordinator.js";
import {
  type DetachedWorkbenchWindowId,
  WORKBENCH_WINDOW_ARG_FLAG,
  type WorkbenchBounds,
  type WorkbenchSerializedTab,
  type WorkbenchStateUpdatePayload,
} from "../packages/shared/src/WorkbenchWindowTypes.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const noop = () => undefined;
let nextWcId = 800;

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
  flushResult = true;
  constructor(url: string) {
    super();
    this.mainFrame = { url };
  }
  isDestroyed = () => this.destroyed;
  isCrashed = () => false;
  isLoading = () => this.loading;
  getURL = () => this.mainFrame.url;
  executeJavaScript = async () => this.flushResult;
  send = (channel: string, payload: unknown) => this.sent.push({ channel, payload });
  setWindowOpenHandler = noop;
  reload = noop;
}

class FakeBrowserWindow extends EventEmitter {
  readonly webContents: FakeWebContents;
  bounds: WorkbenchBounds;
  visible: boolean;
  focused = false;
  minimized = false;
  maximized = false;
  opacity = 1;
  destroyed = false;
  constructor(o: Record<string, unknown> = {}) {
    super();
    const n = (k: string, d: number) => (typeof o[k] === "number" ? (o[k] as number) : d);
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
  setOpacity = (value: number) => (this.opacity = value);
  isVisible = () => this.visible;
  isFocused = () => this.focused;
  isMinimized = () => this.minimized;
  isMaximized = () => this.maximized;
  maximize = () => (this.maximized = true);
  unmaximize = () => (this.maximized = false);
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
(globalThis as Record<string, unknown>).__wbChromeElectron = bridge;

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "const b=globalThis.__wbChromeElectron,n=()=>{},wa={workArea:{x:0,y:0,width:1440,height:900}}," +
      "s=()=>({webRequest:{onHeadersReceived:n,onBeforeRequest:n},setPermissionRequestHandler:n,setPermissionCheckHandler:n,on:n});" +
      "export class BrowserWindow extends b.BrowserWindowCtor{constructor(o){super(o);b.createdWindows.push(this);}}" +
      "export const app={isPackaged:false,getLocale:()=>'zh-CN',getPath:()=>'/tmp',getVersion:()=>'0.1.0',on:n,quit:n,isReady:()=>true}," +
      "ipcMain={handle:(c,f)=>{b.ipcHandlers.set(c,f)},removeHandler:(c)=>{b.ipcHandlers.delete(c)},on:n,once:n}," +
      "session={defaultSession:s(),fromPartition:s},contextBridge={exposeInMainWorld:(k,v)=>{b.exposedMainWorld.set(k,v)}}," +
      "ipcRenderer={invoke:async(...a)=>{b.rendererInvokeCalls.push(a);return{ok:true}},on:n,off:n,removeListener:n}," +
      "webUtils={getPathForFile:()=>''},dialog={showMessageBox:async()=>({response:0})},shell={trashItem:async()=>{},openExternal:async()=>{}}," +
      "nativeTheme={themeSource:'system',shouldUseDarkColors:false},nativeImage={createFromPath:()=>({isEmpty:()=>true})}," +
      "screen={getCursorScreenPoint:()=>({x:500,y:400}),getPrimaryDisplay:()=>wa,getAllDisplays:()=>[wa],getDisplayMatching:()=>wa,getDisplayNearestPoint:()=>wa}," +
      "protocol={handle:n},Menu={},Tray={},globalShortcut={},safeStorage={isEncryptionAvailable:()=>false},net={},Notification=class{},clipboard={};"
  );

const electronHook = registerHooks({
  resolve: (name, ctx, next) =>
    name === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(name, ctx),
});

const { WorkbenchWindowHub } = await import("../apps/desktop/src/WorkbenchWindowHub.js");
const { clampDraggedWindowBounds } = await import("../apps/desktop/src/WorkbenchDragCoordinator.js");
const { registerWorkbenchWindowIpc } = await import("../apps/desktop/src/WorkbenchWindowIpc.js");

const APP_ROOT = "/veloom-test-app";
const ENTRY_URL = pathToFileURL(join(APP_ROOT, "dist", "ui", "index.html")).href;

const makeTab = (id: string, name = `${id}.md`): Extract<WorkbenchSerializedTab, { kind: "preview" }> => ({
  id,
  kind: "preview",
  title: name,
  initialMode: "preview",
  entry: { name, path: `/proj/${name}`, relativePath: name, isDirectory: false, size: 64, ext: ".md" },
});
const makeEv = (win: FakeBrowserWindow) =>
  ({ sender: win.webContents, senderFrame: win.webContents.mainFrame }) as unknown as IpcMainInvokeEvent;

function createFixture(
  t: TestContext,
  opts?: {
    realFactory?: boolean;
    ghost?: WorkbenchDragGhostController;
    confirmDirtyClose?: (title: string) => Promise<boolean>;
  }
) {
  const mainWin = new FakeBrowserWindow({ ...rect(0, 0, 1200, 820), initialUrl: ENTRY_URL });
  const ptyOwners = new Map<string, string>();
  const rt = {
    appRoot: APP_ROOT,
    mainWindow: mainWin as unknown as BrowserWindow,
    loomiPopup: null,
    isQuitting: false,
    shutdown: false,
    activeFileWatcher: null,
    fileWatchers: new Map(),
    terminalManager: {
      setOwner: (id: string, owner: string) => {
        ptyOwners.set(id, owner);
        return true;
      },
      getOwner: (id: string) => ptyOwners.get(id) ?? null,
      disposeByOwner: (owner: string) => {
        let count = 0;
        for (const [id, cur] of [...ptyOwners.entries()]) {
          if (cur === owner) {
            ptyOwners.delete(id);
            count += 1;
          }
        }
        return count;
      },
      disposeAll: () => ptyOwners.clear(),
    } as unknown as TerminalSessionManager,
    cachedPreferences: { theme: "light" },
    workbenchHub: null,
    db: {},
  } as unknown as MainRuntime;

  const created = new Map<DetachedWorkbenchWindowId, FakeBrowserWindow>();
  const leftArea: DisplayWorkArea = rect(0, 25, 1440, 875);
  const rightArea: DisplayWorkArea = rect(1440, 25, 1440, 875);
  const resolver = {
    getDisplayMatching: (b: WorkbenchBounds) => (b.x >= 1440 ? rightArea : leftArea),
    getDisplayNearestPoint: (pt: { x: number; y: number }) => (pt.x >= 1440 ? rightArea : leftArea),
    getPrimaryWorkArea: () => leftArea,
    getAllWorkAreas: () => [leftArea, rightArea],
  };

  const hubOpts: Partial<import("../apps/desktop/src/WorkbenchWindowHub.js").WorkbenchWindowHostAdapter> = {
    getDisplayResolver: () => resolver,
    isHeadless: () => false,
    isDarkTheme: () => false,
    createGhostOverlay: opts?.ghost ? () => opts.ghost! : undefined,
    confirmDirtyClose: opts?.confirmDirtyClose ? async (p) => opts.confirmDirtyClose!(p.title) : undefined,
  };
  if (!opts?.realFactory) {
    hubOpts.createDetachedWindow = ({ windowId, bounds, title, onUserCloseAttempt, onClosed, onFocused }) => {
      const win = new FakeBrowserWindow({
        ...bounds,
        title,
        initialUrl: `${ENTRY_URL}#workbench?windowId=${windowId}`,
      });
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
  return { rt, mainWin, hub, created, ptyOwners };
}

test("Chrome window drag: main-process grabOffset moves smoothly across monitors, drops opacity to 0.72 + shows ghost over drop target, and Esc restores initialBounds", (t) => {
  const ghostLog: string[] = [];
  const ghost: WorkbenchDragGhostController = {
    show: (_c, st) => ghostLog.push(`show:${st.variant ?? st.tone}`),
    update: (_c, st) => ghostLog.push(`update:${st.variant ?? st.tone}`),
    hide: () => ghostLog.push("hide"),
    dispose: () => ghostLog.push("dispose"),
  };
  const { mainWin, hub, created } = createFixture(t, { ghost });
  hub.syncMainGroup({
    projectId: "proj-1",
    projectRoot: "/proj",
    projectName: "Alpha",
    activeSessionId: "s1",
    tabs: [makeTab("a")],
    activeTabId: "a",
  });
  // Detaching the last tab from main broadcasts collapseMainPane: true
  const detId = hub.detachTabs({ sourceWindowId: "main", tabIds: ["a"] })
    .windowId as DetachedWorkbenchWindowId;
  const lastMainState = mainWin.webContents.sent.at(-1)?.payload as WorkbenchStateUpdatePayload | undefined;
  eq(lastMainState?.collapseMainPane, true);

  const detWin = created.get(detId)!;
  detWin.setBounds(rect(200, 140, 600, 500));
  // Report Main collapsed top-right header dock zone (Decision 3A)
  hub.reportDropZones({
    windowId: "main",
    tabStripRect: null,
    tabRects: [],
    rightEdgeDockRect: rect(980, 0, 220, 40),
  });

  // 1. Start window drag at cursor (350, 160) -> grabOffset = (150, 20)
  const startRes = hub.dragStart({
    sourceWindowId: detId,
    mode: "window",
    tabIds: ["a"],
    label: "Alpha",
    cursorScreenPoint: { x: 350, y: 160 },
  });
  eq(startRes.ok, true);
  eq(detWin.opacity, 1);

  // 2. Move across monitor seam into right display -> glides freely without snapping back inside display 1
  hub.dragMove({ sourceWindowId: detId, cursorScreenPoint: { x: 1500, y: 200 } });
  deq([detWin.bounds.x, detWin.bounds.y, detWin.opacity], [1350, 180, 1]);

  // 3. Move over Main's top-right header dock zone (1050, 20) -> opacity drops to 0.72 + ghost shows "dock"
  hub.dragMove({ sourceWindowId: detId, cursorScreenPoint: { x: 1050, y: 20 } });
  eq(detWin.opacity, 0.72);
  ok(ghostLog.some((entry) => entry.endsWith(":dock")));

  // 4. Move away to desktop -> opacity restores to 1 & ghost hides
  hub.dragMove({ sourceWindowId: detId, cursorScreenPoint: { x: 600, y: 500 } });
  eq(detWin.opacity, 1);
  eq(ghostLog.at(-1), "hide");

  // 5. Esc cancel -> restores pre-drag initialBounds (200, 140) and disposes ghost
  const endCancel = hub.dragEnd({ sourceWindowId: detId, cancelled: true });
  deq([endCancel.ok, endCancel.action], [true, "cancelled"]);
  deq([detWin.bounds.x, detWin.bounds.y, detWin.opacity], [200, 140, 1]);
  eq(ghostLog.at(-1), "dispose");

  // Cross-display permissive clamp helper keeps titlebar reachable while allowing screen-edge overhang
  const clamped = clampDraggedWindowBounds(rect(1300, -30, 600, 500), rect(0, 25, 1440, 875));
  deq([clamped.x, clamped.y], [1300, 25]);
});

test("Chrome shortcuts & IPC: before-input-event intercepts Cmd/Ctrl+W/T/Shift+W, toggleMaximizeWindow toggles, and dirty close prompts via confirmDirtyClose", async (t) => {
  bridge.ipcHandlers.clear();
  bridge.createdWindows.length = 0;
  let dirtyPromptAnswer = false;
  let dirtyPromptCalls = 0;
  const dirtyTitles: string[] = [];
  const { rt, mainWin, hub, ptyOwners } = createFixture(t, {
    realFactory: true,
    confirmDirtyClose: async (title) => {
      dirtyPromptCalls += 1;
      dirtyTitles.push(title);
      return dirtyPromptAnswer;
    },
  });
  registerWorkbenchWindowIpc(rt);
  const call = (ch: string, ev: IpcMainInvokeEvent, ...args: unknown[]) =>
    Promise.resolve(bridge.ipcHandlers.get(ch)!(ev, ...args));

  hub.syncMainGroup({
    projectId: "proj-1",
    projectRoot: "/proj",
    projectName: "Alpha",
    activeSessionId: null,
    tabs: [
      { ...makeTab("a", "dirty-report.docx"), dirty: true },
      { id: "term-c", kind: "terminal", title: "zsh", ptySessionId: "pty-close" },
    ],
    activeTabId: "term-c",
  });
  ptyOwners.set("pty-close", "main");
  const detId = hub.detachTabs({ sourceWindowId: "main", tabIds: ["a", "term-c"] })
    .windowId as DetachedWorkbenchWindowId;
  eq(ptyOwners.get("pty-close"), detId);
  const detWin = bridge.createdWindows.at(-1)!;
  const detEv = makeEv(detWin);
  const mainEv = makeEv(mainWin);

  // Opening a file in an independent window FROM detId's own Files tab must NOT merge into detId itself
  const fromDet = hub.openFileInDetachedWindow(
    {
      projectId: "proj-1",
      projectRoot: "/proj",
      projectName: "Alpha",
      entry: {
        name: "sibling.md",
        path: "/proj/sibling.md",
        relativePath: "sibling.md",
        isDirectory: false,
        size: 32,
        ext: ".md",
      },
    },
    detId
  );
  ok(fromDet.ok && fromDet.windowId && fromDet.windowId !== detId);
  const det2Id = fromDet.windowId!;
  const det2Win = bridge.createdWindows.at(-1)!;

  // Drag takeover + navigation reset both restore opacity from 0.72 back to 1
  hub.reportDropZones({
    windowId: "main",
    tabStripRect: null,
    tabRects: [],
    rightEdgeDockRect: rect(980, 0, 220, 40),
  });
  hub.dragStart({
    sourceWindowId: detId,
    mode: "window",
    tabIds: ["a", "term-c"],
    label: "Alpha",
    cursorScreenPoint: { x: 1050, y: 20 },
  });
  eq(detWin.opacity, 0.72);
  // Another window starts a drag -> evicted detWin immediately restores opacity=1
  hub.dragStart({
    sourceWindowId: det2Id,
    mode: "window",
    tabIds: [`preview:/proj/sibling.md`],
    label: "Alpha",
    cursorScreenPoint: { x: 1050, y: 20 },
  });
  deq([detWin.opacity, det2Win.opacity], [1, 0.72]);
  // Navigation reset (crash auto-reload) restores opacity=1 and clears active drag
  det2Win.webContents.emit("did-start-navigation", {}, det2Win.webContents.mainFrame.url, false, true);
  eq(det2Win.opacity, 1);
  eq(hub.dragMove({ sourceWindowId: det2Id, cursorScreenPoint: { x: 400, y: 400 } }).ok, false);
  // Clean up det2 before testing close lifecycle on detId
  det2Win.simulateUserClose();
  await new Promise((r) => setTimeout(r, 20));
  eq(hub.getDetachedWindowIds().length, 1);

  // toggleMaximizeWindow toggles maximize/unmaximize and rejects main window
  const max1 = (await call("veloom:workbench:toggleMaximizeWindow", detEv, { windowId: detId })) as {
    ok: boolean;
    maximized: boolean;
  };
  const max2 = (await call("veloom:workbench:toggleMaximizeWindow", detEv, { windowId: detId })) as {
    ok: boolean;
    maximized: boolean;
  };
  deq(
    [max1, max2],
    [
      { ok: true, maximized: true },
      { ok: true, maximized: false },
    ]
  );
  await assert.rejects(
    () => call("veloom:workbench:toggleMaximizeWindow", mainEv, { windowId: detId }),
    /未授权窗口/
  );

  // before-input-event on macOS intercepts Cmd+W/T/Shift+W (forwarding to renderer) and ignores auto-repeat
  if (process.platform === "darwin") {
    let preventedW = false;
    detWin.webContents.emit(
      "before-input-event",
      { preventDefault: () => (preventedW = true) },
      { type: "keyDown", key: "w", shift: false, alt: false, meta: true, control: false, isAutoRepeat: false }
    );
    eq(preventedW, true);
    eq(detWin.isDestroyed(), false);
    deq(detWin.webContents.sent.at(-1), {
      channel: "veloom:workbench:windowCommand",
      payload: { windowId: detId, command: "close_active_tab" },
    });

    // Auto-repeat Cmd+W must be ignored so holding Cmd+W never nukes multiple tabs
    let preventedRepeat = false;
    detWin.webContents.emit(
      "before-input-event",
      { preventDefault: () => (preventedRepeat = true) },
      { type: "keyDown", key: "w", shift: false, alt: false, meta: true, control: false, isAutoRepeat: true }
    );
    eq(preventedRepeat, false);

    let preventedT = false;
    detWin.webContents.emit(
      "before-input-event",
      { preventDefault: () => (preventedT = true) },
      { type: "keyDown", key: "t", shift: false, alt: false, meta: true, control: false, isAutoRepeat: false }
    );
    eq(preventedT, true);
    deq(detWin.webContents.sent.at(-1), {
      channel: "veloom:workbench:windowCommand",
      payload: { windowId: detId, command: "new_tab" },
    });

    // Cmd+Shift+W routes via windowCommand ("close_window") so renderer alertdialog guard applies
    let preventedShiftW = false;
    detWin.webContents.emit(
      "before-input-event",
      { preventDefault: () => (preventedShiftW = true) },
      { type: "keyDown", key: "W", shift: true, alt: false, meta: true, control: false, isAutoRepeat: false }
    );
    eq(preventedShiftW, true);
    deq(detWin.webContents.sent.at(-1), {
      channel: "veloom:workbench:windowCommand",
      payload: { windowId: detId, command: "close_window" },
    });
  }

  // Dirty close guard (Decision 1A): names the background dirty preview tab (not active zsh), stays open on cancel, closes on confirm
  detWin.webContents.flushResult = false;
  await call("veloom:workbench:requestCloseWindow", detEv, { windowId: detId });
  await new Promise((r) => setTimeout(r, 20));
  deq(
    [dirtyPromptCalls, dirtyTitles[0], detWin.isDestroyed(), hub.getDetachedWindowIds().length],
    [1, "dirty-report.docx", false, 1]
  );

  dirtyPromptAnswer = true;
  await call("veloom:workbench:requestCloseWindow", detEv, { windowId: detId });
  await new Promise((r) => setTimeout(r, 20));
  deq(
    [
      dirtyPromptCalls,
      detWin.isDestroyed(),
      hub.getDetachedWindowIds().length,
      hub.getState("main").group.tabs.length,
      ptyOwners.get("pty-close"),
    ],
    [2, true, 0, 0, undefined]
  );

  // Preload detached allowlist exposes toggleMaximizeWindow, requestCloseWindow, onWindowCommand
  const savedArgv = [...process.argv];
  bridge.exposedMainWorld.clear();
  process.argv = [
    ...process.argv.filter((a) => a !== "--veloom-loomi-popup" && a !== WORKBENCH_WINDOW_ARG_FLAG),
    WORKBENCH_WINDOW_ARG_FLAG,
  ];
  try {
    await import(`../apps/desktop/src/Preload.js?chromeCheck=${Date.now()}`);
  } finally {
    process.argv = savedArgv;
  }
  const exposed = bridge.exposedMainWorld.get("veloom") as Record<string, Record<string, unknown>>;
  eq(typeof exposed.workbench.toggleMaximizeWindow, "function");
  eq(typeof exposed.workbench.requestCloseWindow, "function");
  eq(typeof exposed.workbench.onWindowCommand, "function");
});

test.after(() => electronHook.deregister());
