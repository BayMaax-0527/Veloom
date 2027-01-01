import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { TerminalSessionManager } from "../apps/desktop/src/ProjectTerminalManager.js";
import type { DisplayWorkArea } from "../apps/desktop/src/WorkbenchDragCoordinator.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { FileEntry, TerminalEvent } from "../packages/shared/src/Types.js";
import {
  type DetachedWorkbenchWindowId,
  MAX_DETACHED_WORKBENCH_WINDOWS,
  WORKBENCH_WINDOW_ARG_FLAG,
  type WorkbenchBounds,
  type WorkbenchSerializedTab,
  type WorkbenchStateUpdatePayload,
} from "../packages/shared/src/WorkbenchWindowTypes.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const rej = assert.rejects;
const noop = () => undefined;
let nextWcId = 500;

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
  bounds: WorkbenchBounds;
  title: string;
  visible: boolean;
  focused = false;
  minimized = false;
  destroyed = false;
  focusCount = 0;
  destroyCount = 0;
  constructor(o: Record<string, unknown> = {}) {
    super();
    const n = (k: string, d: number) => (typeof o[k] === "number" ? (o[k] as number) : d);
    this.bounds = rect(n("x", 100), n("y", 100), n("width", 720), n("height", 760));
    this.title = typeof o.title === "string" ? o.title : "";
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
  setTitle = (next: string) => {
    this.title = next;
  };
  show = () => (this.visible = true);
  restore = () => (this.minimized = false);
  focus() {
    this.focused = true;
    this.focusCount += 1;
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
(globalThis as Record<string, unknown>).__wbDetachedFileElectron = bridge;

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "const b=globalThis.__wbDetachedFileElectron,n=()=>{},wa={workArea:{x:0,y:0,width:1440,height:900}}," +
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
const { registerWorkbenchWindowIpc } = await import("../apps/desktop/src/WorkbenchWindowIpc.js");
const { registerWorkspaceIpc } = await import("../apps/desktop/src/MainIpcWorkspace.js");
const { stopActiveFileWatcher, unwatchProjectFile, watchProjectFile } = await import(
  "../apps/desktop/src/MainRuntimeWorkspace.js"
);

const APP_ROOT = "/veloom-test-app";
const ENTRY_URL = pathToFileURL(join(APP_ROOT, "dist", "ui", "index.html")).href;

const makeEntry = (root: string, rel: string, overrides?: Partial<FileEntry>): FileEntry => {
  const cleanRel = rel.replace(/^\/+/, "");
  const name = cleanRel.split("/").at(-1) ?? cleanRel;
  const dot = name.lastIndexOf(".");
  return {
    name,
    path: join(root, cleanRel),
    relativePath: cleanRel,
    isDirectory: false,
    size: 128,
    ext: dot >= 0 ? name.slice(dot).toLowerCase() : "",
    ...overrides,
  };
};

const makeEv = (win: FakeBrowserWindow) =>
  ({ sender: win.webContents, senderFrame: win.webContents.mainFrame }) as unknown as IpcMainInvokeEvent;

function createFixture(
  t: TestContext,
  opts?: {
    projects?: Array<{ id: string; path: string; name: string }>;
    isHeadless?: boolean;
    confirmCrossProjectClose?: () => Promise<boolean>;
    realFactory?: boolean;
    terminalManager?: TerminalSessionManager;
  }
) {
  const mainWin = new FakeBrowserWindow({ ...rect(40, 40, 1200, 820), initialUrl: ENTRY_URL });
  const loomiWin = new FakeBrowserWindow({ ...rect(900, 80, 420, 540), initialUrl: `${ENTRY_URL}#loomi` });
  const rt = {
    appRoot: APP_ROOT,
    mainWindow: mainWin as unknown as BrowserWindow,
    loomiPopup: loomiWin as unknown as BrowserWindow,
    isQuitting: false,
    shutdown: false,
    activeFileWatcher: null,
    fileWatchers: new Map(),
    terminalManager: opts?.terminalManager ?? {
      setOwner: () => true,
      getOwner: () => null,
      disposeByOwner: () => 0,
      disposeAll: noop,
    },
    cachedPreferences: { theme: "light" },
    workbenchHub: null,
    db: opts?.projects ? { listProjects: () => opts.projects } : {},
  } as unknown as MainRuntime;

  const created = new Map<DetachedWorkbenchWindowId, FakeBrowserWindow>();
  const area: DisplayWorkArea = rect(0, 25, 1440, 875);
  const resolver = {
    getDisplayMatching: () => area,
    getDisplayNearestPoint: () => area,
    getPrimaryWorkArea: () => area,
    getAllWorkAreas: () => [area],
  };

  const hubOpts: Partial<import("../apps/desktop/src/WorkbenchWindowHub.js").WorkbenchWindowHostAdapter> = {
    getDisplayResolver: () => resolver,
    isHeadless: () => opts?.isHeadless ?? true,
    isDarkTheme: () => false,
    confirmCrossProjectClose: opts?.confirmCrossProjectClose
      ? async () => opts.confirmCrossProjectClose!()
      : undefined,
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
  return { rt, mainWin, loomiWin, hub, created };
}

test("Hub.openFileInDetachedWindow: creates new detached window, focuses existing canonical duplicate, and falls back to most-recently-active window at 4-window cap", (t) => {
  const { mainWin, hub, created } = createFixture(t, { isHeadless: false });
  const root = "/proj-alpha";
  const f1 = makeEntry(root, "docs/Spec.md");
  const f2 = makeEntry(root, "sheet/Budget.xlsx");
  const f3 = makeEntry(root, "slides/Deck.pptx");
  const f4 = makeEntry(root, "maps/Roadmap.vmap");
  const f5 = makeEntry(root, "code/App.ts");

  hub.syncMainGroup({
    projectId: "proj-a",
    projectRoot: root,
    projectName: "Alpha",
    activeSessionId: "sess-a",
    tabs: [
      { id: "files", kind: "files", title: "Files" },
      { id: `preview:${f1.path}`, kind: "preview", title: f1.name, entry: f1, initialMode: "preview" },
    ],
    activeTabId: `preview:${f1.path}`,
  });

  // 1. Open f1 -> creates new detached window, removes duplicate preview tab from main, exposes openFilePaths
  const r1 = hub.openFileInDetachedWindow({
    projectRoot: root,
    entry: f1,
    initialMode: "edit",
    targetLine: 18,
  });
  deq([r1.ok, r1.reusedExisting, r1.mergedIntoActiveWindow, r1.removedFromMain], [true, false, false, true]);
  ok(r1.windowId && r1.tabId === `preview:${f1.path}`);
  eq(hub.getState(r1.windowId).group.projectId, "proj-a");
  eq(hub.getState(r1.windowId).group.activeSessionId, "sess-a");
  deq(
    hub.getState("main").group.tabs.map((tab) => tab.id),
    ["files"]
  );
  const mainLast = mainWin.webContents.sent.at(-1)?.payload as WorkbenchStateUpdatePayload | undefined;
  eq(mainLast?.reason, "open_file");
  const detSummary1 = hub.listWindows().find((w) => w.windowId === r1.windowId);
  deq(detSummary1?.openFilePaths, [f1.path]);
  eq(detSummary1?.projectRoot, root);

  // 2. Re-open same file (canonical path variant with `./` + darwin case variant) -> focuses existing window
  const win1 = created.get(r1.windowId!)!;
  const focusBefore = win1.focusCount;
  const dupPath = process.platform === "darwin" ? "/proj-alpha/docs/./spec.md" : "/proj-alpha/docs/./Spec.md";
  const r1Dup = hub.openFileInDetachedWindow({
    projectRoot: root,
    entry: { ...f1, path: dupPath },
    targetLine: 42,
    location: { kind: "line", line: 42, column: 3 },
  });
  deq(
    [r1Dup.ok, r1Dup.windowId, r1Dup.reusedExisting, r1Dup.mergedIntoActiveWindow, r1Dup.removedFromMain],
    [true, r1.windowId, true, false, false]
  );
  eq(hub.getDetachedWindowIds().length, 1);
  ok(win1.focusCount > focusBefore);
  const updatedTab = hub.getState(r1.windowId!).group.tabs[0];
  eq(updatedTab?.kind === "preview" ? updatedTab.targetLine : null, 42);
  const lastWin1Push = win1.webContents.sent.at(-1)?.payload as WorkbenchStateUpdatePayload | undefined;
  eq(lastWin1Push?.reason, "open_file");
  // Main was NOT mutated on duplicate focus -> receives "sync" (not overwriting main tabs)
  const mainAfterDup = mainWin.webContents.sent.at(-1)?.payload as WorkbenchStateUpdatePayload | undefined;
  eq(mainAfterDup?.reason, "sync");

  // 3. Decision 4A: Opening f2 in the same project reuses existing det window r1 as a new active tab!
  const r2Merged = hub.openFileInDetachedWindow({ projectId: "proj-a", projectRoot: root, entry: f2 });
  deq(
    [
      r2Merged.ok,
      r2Merged.windowId,
      r2Merged.reusedExisting,
      r2Merged.mergedIntoActiveWindow,
      hub.getDetachedWindowIds().length,
    ],
    [true, r1.windowId, false, true, 1]
  );
  deq(
    hub.getState(r1.windowId!).group.tabs.map((tab) => tab.id),
    [`preview:${f1.path}`, `preview:${f2.path}`]
  );

  // 4. forceNewWindow: true spawns distinct windows up to MAX_DETACHED_WORKBENCH_WINDOWS (4)
  const r2 = hub.openFileInDetachedWindow({
    projectId: "proj-a",
    projectRoot: root,
    entry: f3,
    forceNewWindow: true,
  });
  const r3 = hub.openFileInDetachedWindow({
    projectId: "proj-a",
    projectRoot: root,
    entry: f4,
    forceNewWindow: true,
  });
  const fExtra = makeEntry(root, "docs/Extra.md");
  const r4 = hub.openFileInDetachedWindow({
    projectId: "proj-a",
    projectRoot: root,
    entry: fExtra,
    forceNewWindow: true,
  });
  deq(
    [r2.ok, r3.ok, r4.ok, hub.getDetachedWindowIds().length],
    [true, true, true, MAX_DETACHED_WORKBENCH_WINDOWS]
  );

  // 5. Focus window #2 so it is the MOST RECENTLY ACTIVE detached window, then open f5 at 4-window cap
  created.get(r2.windowId!)!.focus();
  const r5 = hub.openFileInDetachedWindow({ projectId: "proj-a", projectRoot: root, entry: f5 });
  deq(
    [r5.ok, r5.windowId, r5.reusedExisting, r5.mergedIntoActiveWindow, hub.getDetachedWindowIds().length],
    [true, r2.windowId, false, true, MAX_DETACHED_WORKBENCH_WINDOWS]
  );
  const w2Group = hub.getState(r2.windowId!).group;
  deq(
    w2Group.tabs.map((tab) => tab.id),
    [`preview:${f3.path}`, `preview:${f5.path}`]
  );
  eq(w2Group.activeTabId, `preview:${f5.path}`);

  // 6. findDetachedFile finds f3 in r2, activates its tab & focuses r2 when focusIfFound: true
  const lookupReadOnly = hub.findDetachedFile({ projectRoot: root, filePath: f3.path });
  deq(lookupReadOnly, {
    found: true,
    windowId: r2.windowId,
    tabId: `preview:${f3.path}`,
    projectId: "proj-a",
    projectRoot: root,
  });
  eq(hub.getState(r2.windowId!).group.activeTabId, `preview:${f5.path}`);
  const lookupAndFocus = hub.findDetachedFile({
    projectRoot: root,
    filePath: f3.path,
    focusIfFound: true,
  });
  eq(lookupAndFocus.found, true);
  eq(hub.getState(r2.windowId!).group.activeTabId, `preview:${f3.path}`);
  eq(hub.findDetachedFile({ projectRoot: root, filePath: join(root, "missing.md") }).found, false);
});

test("Hub.openFileInDetachedWindow: guards directories, out-of-root paths, cross-project 4-window cap, and adopts unbound browser window at cap", (t) => {
  const { hub, created } = createFixture(t);
  const rootA = "/proj-a";
  const rootB = "/proj-b";

  // Directory rejected
  const dirRes = hub.openFileInDetachedWindow({
    projectId: "a",
    projectRoot: rootA,
    entry: makeEntry(rootA, "subdir", { isDirectory: true, ext: "" }),
  });
  deq([dirRes.ok, dirRes.errorCode], [false, "directory_not_supported"]);

  // Traversal outside projectRoot rejected
  const escapeRes = hub.openFileInDetachedWindow({
    projectId: "a",
    projectRoot: rootA,
    entry: {
      name: "secret.txt",
      path: "/etc/passwd",
      relativePath: "../../etc/passwd",
      isDirectory: false,
      size: 10,
      ext: ".txt",
    },
  });
  deq([escapeRes.ok, escapeRes.errorCode], [false, "invalid_request"]);

  // Fill all 4 detached windows with Project A (forceNewWindow: true)
  for (const name of ["1.md", "2.md", "3.md", "4.md"]) {
    eq(
      hub.openFileInDetachedWindow({
        projectId: "a",
        projectRoot: rootA,
        projectName: "ProjA",
        entry: makeEntry(rootA, name),
        forceNewWindow: true,
      }).ok,
      true
    );
  }
  // Opening a Project B file when all 4 detached windows belong to Project A must NOT corrupt Project A
  const crossCap = hub.openFileInDetachedWindow({
    projectId: "b",
    projectRoot: rootB,
    projectName: "ProjB",
    entry: makeEntry(rootB, "other.md"),
  });
  deq([crossCap.ok, crossCap.errorCode], [false, "cross_project_cap"]);

  // Dock one Project A window back, spawn an unbound browser-only detached window to reach cap=4
  const firstDet = hub.getDetachedWindowIds()[0]!;
  hub.syncMainGroup({
    projectId: null,
    projectRoot: null,
    projectName: null,
    activeSessionId: null,
    tabs: [
      {
        id: "browser:1",
        kind: "browser",
        title: "Docs",
        initialUrl: "https://example.com",
        currentUrl: "https://example.com",
      },
    ],
    activeTabId: "browser:1",
  });
  hub.dockWindowToMain(firstDet);
  const browserWin = hub.detachTabs({ sourceWindowId: "main", tabIds: ["browser:1"] })
    .windowId as DetachedWorkbenchWindowId;
  eq(hub.getDetachedWindowIds().length, 4);

  // Project B file can adopt the unbound browser window cleanly at cap=4
  const adopted = hub.openFileInDetachedWindow({
    projectId: "b",
    projectRoot: rootB,
    projectName: "ProjB",
    entry: makeEntry(rootB, "plan.md"),
  });
  deq([adopted.ok, adopted.windowId, adopted.mergedIntoActiveWindow], [true, browserWin, true]);
  eq(hub.getState(browserWin).group.projectId, "b");
  eq(hub.getState(browserWin).group.projectRoot, rootB);
  ok(created.get(browserWin)!.title.includes("ProjB"));
});

test("IPC security: openFileInDetachedWindow & findDetachedFile enforce registered root, real disk file check, symlink rejection, cross-project isolation, and scope", async (t) => {
  const baseDir = await realpath(await mkdtemp(join(tmpdir(), "veloom-wb-open-file-")));
  const [projA, projB, outsideFile] = [
    join(baseDir, "proj-a"),
    join(baseDir, "proj-b"),
    join(baseDir, "outside.txt"),
  ];
  const [subDir, realFileA, realFileB, symEscape] = [
    join(projA, "folder"),
    join(projA, "notes.md"),
    join(projB, "secret.md"),
    join(projA, "link.md"),
  ];
  await Promise.all([mkdir(subDir, { recursive: true }), mkdir(projB, { recursive: true })]);
  await Promise.all([
    writeFile(outsideFile, "secret"),
    writeFile(realFileA, "# Hello"),
    writeFile(realFileB, "# B"),
  ]);
  let symlinkCreated = false;
  try {
    await symlink(outsideFile, symEscape);
    symlinkCreated = true;
  } catch (err) {
    if (process.platform !== "win32" || !/^(EPERM|EACCES)$/.test(`${(err as { code?: string }).code}`))
      throw err;
  }

  bridge.ipcHandlers.clear();
  const { rt, mainWin, loomiWin, hub, created } = createFixture(t, {
    projects: [
      { id: "proj-a", path: projA, name: "Alpha" },
      { id: "proj-b", path: projB, name: "Beta" },
    ],
  });
  t.after(() => moveToSystemTrash(baseDir).catch(noop));
  registerWorkbenchWindowIpc(rt);
  const call = (ch: string, ev: IpcMainInvokeEvent, ...args: unknown[]) =>
    Promise.resolve(bridge.ipcHandlers.get(ch)!(ev, ...args));
  const open = (ev: IpcMainInvokeEvent, projectRoot: string, rel: string, extra?: object) =>
    call("veloom:workbench:openFileInDetachedWindow", ev, {
      projectRoot,
      entry: makeEntry(projectRoot, rel, extra),
    });
  const [mainEv, loomiEv] = [makeEv(mainWin), makeEv(loomiWin)];
  // 1. Loomi popup is denied by main-or-workbench scope
  await rej(() => open(loomiEv, projA, "notes.md"), /未授权窗口/);
  await rej(
    () => call("veloom:workbench:findDetachedFile", loomiEv, { projectRoot: projA, filePath: realFileA }),
    /未授权窗口/
  );
  // 2. Unregistered directory rejected
  const unreg = (await open(mainEv, baseDir, "outside.txt")) as { ok: boolean; errorCode?: string };
  deq([unreg.ok, unreg.errorCode], [false, "project_not_found"]);
  // 3. Spoofed isDirectory: false on a real directory on disk is rejected
  const spoofDir = (await open(mainEv, projA, "folder", { isDirectory: false })) as {
    ok: boolean;
    errorCode?: string;
  };
  deq([spoofDir.ok, spoofDir.errorCode], [false, "directory_not_supported"]);
  // 4. Symlink escaping outside projectRoot is rejected
  if (symlinkCreated) {
    const symRes = (await open(mainEv, projA, "link.md")) as { ok: boolean; errorCode?: string };
    deq([symRes.ok, symRes.errorCode], [false, "invalid_request"]);
  }

  // 5. Real file in registered project succeeds and binds authoritative DB projectId/name
  const okRes = (await call("veloom:workbench:openFileInDetachedWindow", mainEv, {
    projectId: "spoofed-id",
    projectRoot: projA,
    entry: makeEntry(projA, "notes.md"),
  })) as { ok: boolean; windowId?: DetachedWorkbenchWindowId; tabId?: string };
  eq(okRes.ok, true);
  ok(okRes.windowId);
  eq(hub.getState(okRes.windowId!).group.projectId, "proj-a");

  // 6. Detached window bound to Project A cannot open or probe Project B files
  const detEv = makeEv(created.get(okRes.windowId!)!);
  const crossOpen = (await call("veloom:workbench:openFileInDetachedWindow", detEv, {
    projectRoot: projB,
    entry: makeEntry(projB, "secret.md"),
  })) as { ok: boolean; errorCode?: string };
  deq([crossOpen.ok, crossOpen.errorCode], [false, "invalid_request"]);

  await call("veloom:workbench:openFileInDetachedWindow", mainEv, {
    projectRoot: projB,
    entry: makeEntry(projB, "secret.md"),
  });
  const crossFind = (await call("veloom:workbench:findDetachedFile", detEv, {
    projectRoot: projB,
    filePath: realFileB,
  })) as { found: boolean };
  eq(crossFind.found, false);
});

test("Lifecycle (Decision 1A): closing cross-project detached window closes directly without docking or cross-project merge prompt", async (t) => {
  let promptCalls = 0;
  const { hub, created } = createFixture(t, {
    confirmCrossProjectClose: async () => {
      promptCalls += 1;
      return true;
    },
  });
  const rootA = "/proj-a";
  const rootB = "/proj-b";
  hub.syncMainGroup({
    projectId: "proj-a",
    projectRoot: rootA,
    projectName: "Alpha",
    activeSessionId: null,
    tabs: [],
    activeTabId: "",
  });
  const openRes = hub.openFileInDetachedWindow({
    projectId: "proj-b",
    projectRoot: rootB,
    projectName: "Beta",
    entry: makeEntry(rootB, "spec.md"),
  });
  ok(openRes.ok && openRes.windowId);
  const detWin = created.get(openRes.windowId!)!;
  const closeRes = detWin.simulateUserClose();
  eq(closeRes.defaultPrevented, true);
  await new Promise((r) => setTimeout(r, 20));
  deq(
    [
      promptCalls,
      detWin.isDestroyed(),
      hub.getDetachedWindowIds().length,
      hub.getState("main").group.tabs.length,
    ],
    [0, true, 0, 0]
  );
});

test("Preload: detached workbench window exposes openFileInDetachedWindow and findDetachedFile while preserving allowlist", async () => {
  const savedArgv = [...process.argv];
  bridge.exposedMainWorld.clear();
  bridge.rendererInvokeCalls.length = 0;
  const cleaned = process.argv.filter((a) => a !== "--veloom-loomi-popup" && a !== WORKBENCH_WINDOW_ARG_FLAG);
  process.argv = [...cleaned, WORKBENCH_WINDOW_ARG_FLAG];
  try {
    await import(`../apps/desktop/src/Preload.js?detachedFileCheck=${Date.now()}`);
  } finally {
    process.argv = savedArgv;
  }
  const exposed = bridge.exposedMainWorld.get("veloom") as Record<string, Record<string, unknown>>;
  eq(typeof exposed.workbench.openFileInDetachedWindow, "function");
  eq(typeof exposed.workbench.findDetachedFile, "function");
  eq(exposed.workbench.restoreLayout, undefined);
  eq(exposed.workbench.onForwardedToMainChat, undefined);
  const sampleReq = { projectRoot: "/proj", entry: makeEntry("/proj", "a.md") };
  await (exposed.workbench.openFileInDetachedWindow as (r: unknown) => Promise<unknown>)(sampleReq);
  await (exposed.workbench.findDetachedFile as (r: unknown) => Promise<unknown>)({ filePath: "/proj/a.md" });
  deq(bridge.rendererInvokeCalls, [
    ["veloom:workbench:openFileInDetachedWindow", sampleReq],
    ["veloom:workbench:findDetachedFile", { filePath: "/proj/a.md" }],
  ]);
});

test("Audit #2 & #5: syncDetachedGroup pins project binding, forwardToMainChat overrides project fields, and transferCache isolates per targetWindowId", async (t) => {
  bridge.ipcHandlers.clear();
  const { rt, mainWin, hub, created } = createFixture(t);
  registerWorkbenchWindowIpc(rt);
  const call = (ch: string, ev: IpcMainInvokeEvent, ...args: unknown[]) =>
    Promise.resolve(bridge.ipcHandlers.get(ch)!(ev, ...args));
  const rootA = "/proj-a";
  const fileA = makeEntry(rootA, "plan.md");
  const tabId = `preview:${fileA.path}`;

  const open1 = hub.openFileInDetachedWindow({
    projectId: "proj-a",
    projectRoot: rootA,
    projectName: "Alpha",
    entry: fileA,
    transferSnapshots: {
      [tabId]: { kind: "text", filePath: fileA.path, scrollTop: 320, mode: "edit" },
    },
  });
  const open2 = hub.openFileInDetachedWindow({
    projectId: "proj-b",
    projectRoot: "/proj-b",
    projectName: "Beta",
    entry: makeEntry("/proj-b", "other.md"),
  });
  ok(open1.ok && open1.windowId && open2.ok && open2.windowId);
  const [det1Ev, det2Ev, mainEv] = [
    makeEv(created.get(open1.windowId!)!),
    makeEv(created.get(open2.windowId!)!),
    makeEv(mainWin),
  ];

  // Audit #2a: detached window cannot clear or rewrite projectId/projectRoot via syncMainGroup
  await call("veloom:workbench:syncMainGroup", det1Ev, {
    projectId: null,
    projectRoot: null,
    projectName: "Forged",
    activeSessionId: null,
    tabs: hub.getState(open1.windowId!).group.tabs,
    activeTabId: tabId,
  });
  deq(
    [hub.getState(open1.windowId!).group.projectId, hub.getState(open1.windowId!).group.projectRoot],
    ["proj-a", rootA]
  );

  // Audit #2b: forwardToMainChat overwrites spoofed projectId/projectRoot with Hub's authoritative binding
  await call("veloom:workbench:forwardToMainChat", det1Ev, {
    sourceWindowId: open2.windowId,
    projectId: null,
    projectRoot: null,
    projectName: null,
    action: { type: "send_selection", text: "snippet" },
  });
  const fwd = mainWin.webContents.sent.at(-1)?.payload as {
    sourceWindowId?: string;
    projectId?: string | null;
    projectRoot?: string | null;
  };
  deq([fwd.sourceWindowId, fwd.projectId, fwd.projectRoot], [open1.windowId, "proj-a", rootA]);

  // Audit #5: det2 or main calling consumeTransfer cannot steal det1's target-scoped transfer snapshot
  const stolenByDet2 = (await call("veloom:workbench:consumeTransfer", det2Ev, tabId)) as {
    snapshot: unknown;
  };
  const stolenByMain = (await call("veloom:workbench:consumeTransfer", mainEv, tabId)) as {
    snapshot: unknown;
  };
  deq([stolenByDet2.snapshot, stolenByMain.snapshot], [null, null]);
  const consumedByDet1 = (await call("veloom:workbench:consumeTransfer", det1Ev, tabId)) as {
    ok: boolean;
    snapshot: { kind?: string; scrollTop?: number } | null;
  };
  deq([consumedByDet1.ok, consumedByDet1.snapshot?.scrollTop], [true, 320]);
  const secondConsume = (await call("veloom:workbench:consumeTransfer", det1Ev, tabId)) as {
    snapshot: unknown;
  };
  eq(secondConsume.snapshot, null);
});

test("Audit #3 & #6: terminal IPC enforces PTY ownership per detached window, restoreLayout transfers ownership, and attach returns shell", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "veloom-wb-pty-sec-")));
  const events: TerminalEvent[] = [];
  const mgr = new TerminalSessionManager((ev) => events.push(ev));
  bridge.ipcHandlers.clear();
  const { rt, mainWin, hub, created } = createFixture(t, { terminalManager: mgr });
  t.after(async () => {
    mgr.disposeAll();
    await moveToSystemTrash(workDir).catch(noop);
  });
  registerWorkspaceIpc(rt);
  const call = (ch: string, ev: IpcMainInvokeEvent, ...args: unknown[]) =>
    Promise.resolve(bridge.ipcHandlers.get(ch)!(ev, ...args));

  const mainPty = mgr.create(workDir, 80, 24, { ownerWindowId: "main" });
  const det1Res = hub.openFileInDetachedWindow({
    projectId: "proj-a",
    projectRoot: workDir,
    entry: makeEntry(workDir, "a.md"),
  });
  const det2Res = hub.openFileInDetachedWindow({
    projectId: "proj-b",
    projectRoot: workDir,
    entry: makeEntry(workDir, "b.md"),
  });
  const [det1Id, det2Id] = [det1Res.windowId!, det2Res.windowId!];
  const det1Pty = mgr.create(workDir, 80, 24, { ownerWindowId: det1Id });
  const [mainEv, det1Ev, det2Ev] = [
    makeEv(mainWin),
    makeEv(created.get(det1Id)!),
    makeEv(created.get(det2Id)!),
  ];

  // Audit #3: det2 cannot attach, write, resize, or kill det1's or main's PTY
  for (const targetId of [mainPty.id, det1Pty.id]) {
    const att = (await call("veloom:terminal:attach", det2Ev, targetId)) as { ok: boolean };
    const wr = (await call("veloom:terminal:write", det2Ev, targetId, "echo pwn\n")) as { ok: boolean };
    const rs = (await call("veloom:terminal:resize", det2Ev, targetId, 90, 30)) as { ok: boolean };
    const kl = (await call("veloom:terminal:kill", det2Ev, targetId)) as { ok: boolean };
    deq([att.ok, wr.ok, rs.ok, kl.ok], [false, false, false, false]);
  }
  deq([mgr.getOwner(mainPty.id), mgr.getOwner(det1Pty.id), mgr.activeCount()], ["main", det1Id, 2]);

  // Audit #6: live attach returns shell, and exited snapshot attach also preserves shell
  const liveAtt = (await call("veloom:terminal:attach", det1Ev, det1Pty.id)) as {
    ok: boolean;
    alive: boolean;
    shell?: string;
  };
  deq([liveAtt.ok, liveAtt.alive, liveAtt.shell], [true, true, det1Pty.shell]);
  const exitCmd = process.platform === "win32" ? "exit 0\r\n" : "exit 0\n";
  eq(((await call("veloom:terminal:write", det1Ev, det1Pty.id, exitCmd)) as { ok: boolean }).ok, true);
  const deadline = Date.now() + (process.platform === "win32" ? 12_000 : 4000);
  while (Date.now() < deadline && !events.some((e) => e.type === "exit" && e.id === det1Pty.id)) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const exitedAtt = (await call("veloom:terminal:attach", det1Ev, det1Pty.id)) as {
    ok: boolean;
    alive: boolean;
    shell?: string;
  };
  deq([exitedAtt.ok, exitedAtt.alive, exitedAtt.shell], [true, false, det1Pty.shell]);

  // Main retains full attach control & restoreLayout transfers PTY owner to restored windowId
  const mainAtt = (await call("veloom:terminal:attach", mainEv, mainPty.id)) as {
    ok: boolean;
    shell?: string;
  };
  deq([mainAtt.ok, mainAtt.shell], [true, mainPty.shell]);
  hub.restoreLayout({
    version: 1,
    updatedAt: "2026-01-01T00:00:00Z",
    windows: [
      {
        windowId: "det-restored",
        projectId: "proj-a",
        projectRoot: workDir,
        projectName: "Alpha",
        activeSessionId: null,
        bounds: rect(100, 100, 640, 600),
        tabs: [{ id: "term-r", kind: "terminal", title: "T", ptySessionId: mainPty.id }],
        activeTabId: "term-r",
      },
    ],
  });
  eq(mgr.getOwner(mainPty.id), "det-restored");
});

test("Audit #4: unwatchProjectFile refuses refcount steal across windows, normalizes case on darwin/win32, and detached did-start-navigation releases watchers", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-wb-watch-sec-")));
  const doc = join(dir, "Notes.md");
  await writeFile(doc, "hello");
  bridge.createdWindows.length = 0;
  const { rt, hub } = createFixture(t, { realFactory: true });
  t.after(async () => {
    stopActiveFileWatcher(rt, { force: true });
    await moveToSystemTrash(dir).catch(noop);
  });

  const detRes = hub.openFileInDetachedWindow({
    projectId: "proj-a",
    projectRoot: dir,
    entry: makeEntry(dir, "Notes.md"),
  });
  const detId = detRes.windowId!;
  const detWin = bridge.createdWindows.at(-1)!;

  watchProjectFile(rt, doc, "main");
  eq(rt.fileWatchers?.get(doc)?.refCount, 1);

  // Detached window holds 0 refs -> calling unwatchProjectFile must NOT steal main's refcount
  unwatchProjectFile(rt, doc, detId);
  eq(rt.fileWatchers?.get(doc)?.refCount, 1);

  // Detached window watches + unwatches twice -> second unwatch must NOT steal main's refcount
  watchProjectFile(rt, doc, detId);
  eq(rt.fileWatchers?.get(doc)?.refCount, 2);
  const caseVariant =
    process.platform === "darwin" || process.platform === "win32" ? join(dir, "notes.md") : doc;
  unwatchProjectFile(rt, caseVariant, detId);
  unwatchProjectFile(rt, doc, detId);
  eq(rt.fileWatchers?.get(doc)?.refCount, 1);

  // Detached crash auto-reload (did-start-navigation mainFrame non-inPlace) releases detached watchers only
  watchProjectFile(rt, doc, detId);
  eq(rt.fileWatchers?.get(doc)?.refCount, 2);
  detWin.webContents.emit("did-start-navigation", {}, detWin.webContents.mainFrame.url, false, true);
  eq(rt.fileWatchers?.get(doc)?.refCount, 1);
});

test("Audit #7: cross-project drag suppresses tabstrip/edge drop highlight while preserving Z-order occlusion and browser tab cross-project merge", (t) => {
  const { hub, created } = createFixture(t);
  const [rootA, rootB] = ["/proj-a", "/proj-b"];
  const tabA: WorkbenchSerializedTab = {
    id: "preview:/proj-a/a.md",
    kind: "preview",
    title: "a.md",
    entry: makeEntry(rootA, "a.md"),
    initialMode: "preview",
  };
  const browserTab: WorkbenchSerializedTab = {
    id: "browser:1",
    kind: "browser",
    title: "Docs",
    initialUrl: "https://example.com",
    currentUrl: "https://example.com",
  };
  hub.syncMainGroup({
    projectId: "proj-a",
    projectRoot: rootA,
    projectName: "Alpha",
    activeSessionId: null,
    tabs: [tabA, browserTab],
    activeTabId: tabA.id,
  });
  const detA = hub.openFileInDetachedWindow({
    projectId: "proj-a",
    projectRoot: rootA,
    projectName: "Alpha",
    entry: makeEntry(rootA, "rear.md"),
  }).windowId!;
  const detB = hub.openFileInDetachedWindow({
    projectId: "proj-b",
    projectRoot: rootB,
    projectName: "Beta",
    entry: makeEntry(rootB, "b.md"),
  }).windowId!;
  // detB is focused in front of detA, overlapping detA's tabstrip at (300, 120)
  created.get(detA)!.setBounds(rect(200, 100, 600, 500));
  created.get(detB)!.setBounds(rect(200, 100, 600, 500));
  created.get(detB)!.focus();
  hub.reportDropZones({
    windowId: detA,
    tabStripRect: rect(0, 0, 600, 40),
    tabRects: [{ tabId: "preview:/proj-a/rear.md", ...rect(0, 0, 120, 40), index: 0 }],
  });
  hub.reportDropZones({
    windowId: detB,
    tabStripRect: rect(0, 0, 600, 40),
    tabRects: [{ tabId: "preview:/proj-b/b.md", ...rect(0, 0, 120, 40), index: 0 }],
  });

  // Re-add tabA to main so we can drag it over detB
  hub.syncMainGroup({
    projectId: "proj-a",
    projectRoot: rootA,
    projectName: "Alpha",
    activeSessionId: null,
    tabs: [tabA, browserTab],
    activeTabId: tabA.id,
  });

  // 1. Project A file dragged over Project B tabstrip (occluding detA) -> blockedReason="cross_project", active=false (zero blue highlight, zero see-through, noop on drop)
  const startProj = hub.dragStart({
    sourceWindowId: "main",
    mode: "tab",
    tabIds: [tabA.id],
    label: "a.md",
    cursorScreenPoint: { x: 300, y: 120 },
  });
  deq(
    [
      startProj.ok,
      startProj.dropTarget?.mode,
      startProj.dropTarget?.targetWindowId,
      startProj.dropTarget?.active,
      startProj.dropTarget?.blockedReason,
    ],
    [true, "tabstrip", detB, false, "cross_project"]
  );
  const endBlocked = hub.dragEnd({ sourceWindowId: "main", cursorScreenPoint: { x: 300, y: 120 } });
  deq([endBlocked.ok, endBlocked.action], [true, "noop"]);

  // 2. Browser tab dragged over Project B tabstrip -> still droppable ("tabstrip" on detB)
  const startBrowser = hub.dragStart({
    sourceWindowId: "main",
    mode: "tab",
    tabIds: [browserTab.id],
    label: "Docs",
    cursorScreenPoint: { x: 300, y: 120 },
  });
  deq(
    [startBrowser.ok, startBrowser.dropTarget?.mode, startBrowser.dropTarget?.targetWindowId],
    [true, "tabstrip", detB]
  );
  hub.dragEnd({ sourceWindowId: "main", cancelled: true });
});

test.after(() => electronHook.deregister());
