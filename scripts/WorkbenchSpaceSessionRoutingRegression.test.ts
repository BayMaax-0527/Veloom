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
  WorkbenchDragGhostState,
} from "../apps/desktop/src/WorkbenchDragCoordinator.js";
import { EN_DELIVERY_RIGHT } from "../packages/shared/src/i18n/en/DeliveryRight.js";
import { ZH_DELIVERY_RIGHT } from "../packages/shared/src/i18n/zh/DeliveryRight.js";
import {
  type DetachedWorkbenchWindowId,
  WORKBENCH_WINDOW_I18N_KEYS,
  type WorkbenchBounds,
  type WorkbenchForwardToChatPayload,
  type WorkbenchSerializedTab,
  type WorkbenchStateUpdatePayload,
  type WorkbenchSyncMainGroupRequest,
} from "../packages/shared/src/WorkbenchWindowTypes.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const noop = () => undefined;
let nextWcId = 1400;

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
  destroyed = false;
  loading = false;
  constructor(url: string) {
    super();
    this.mainFrame = { url };
  }
  isDestroyed = () => this.destroyed;
  isCrashed = () => false;
  isLoading = () => this.loading;
  getURL = () => this.mainFrame.url;
  send = (channel: string, payload: unknown) => this.sent.push({ channel, payload });
}

class FakeBrowserWindow extends EventEmitter {
  readonly webContents: FakeWebContents;
  bounds: WorkbenchBounds;
  visible = true;
  focused = false;
  minimized = false;
  destroyed = false;
  constructor(o: Record<string, unknown> = {}) {
    super();
    const n = (k: string, d: number) => (typeof o[k] === "number" ? (o[k] as number) : d);
    this.bounds = rect(n("x", 100), n("y", 100), n("width", 720), n("height", 760));
    this.webContents = new FakeWebContents(
      typeof o.initialUrl === "string" ? o.initialUrl : "file:///app/dist/ui/index.html"
    );
  }
  isDestroyed = () => this.destroyed;
  getBounds = () => ({ ...this.bounds });
  getContentBounds = () => ({ ...this.bounds });
  setBounds = (next: WorkbenchBounds) => (this.bounds = { ...next });
  setOpacity = noop;
  isVisible = () => this.visible;
  isFocused = () => this.focused;
  isMinimized = () => this.minimized;
  isMaximized = () => false;
  setTitle = noop;
  show = () => (this.visible = true);
  restore = () => (this.minimized = false);
  focus() {
    this.focused = true;
    this.emit("focus");
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.webContents.destroyed = true;
    this.emit("closed");
  }
}

type IpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
const bridge = { ipcHandlers: new Map<string, IpcHandler>() };
(globalThis as Record<string, unknown>).__wbRoutingElectron = bridge;

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "const b=globalThis.__wbRoutingElectron,n=()=>{},wa={workArea:{x:0,y:0,width:1440,height:900}}," +
      "s=()=>({webRequest:{onHeadersReceived:n,onBeforeRequest:n},setPermissionRequestHandler:n,setPermissionCheckHandler:n,on:n});" +
      "export class BrowserWindow{}" +
      "export const app={isPackaged:false,getLocale:()=>'zh-CN',getPath:()=>'/tmp',getVersion:()=>'0.1.0',on:n,quit:n,isReady:()=>true}," +
      "ipcMain={handle:(c,f)=>{b.ipcHandlers.set(c,f)},removeHandler:(c)=>{b.ipcHandlers.delete(c)},on:n,once:n}," +
      "session={defaultSession:s(),fromPartition:s},contextBridge={exposeInMainWorld:n}," +
      "ipcRenderer={invoke:async()=>({ok:true}),on:n,off:n,removeListener:n},webUtils={getPathForFile:()=>''}," +
      "dialog={showMessageBox:async()=>({response:0})},shell={trashItem:async()=>{},openExternal:async()=>{}}," +
      "nativeTheme={themeSource:'system',shouldUseDarkColors:false},nativeImage={createFromPath:()=>({isEmpty:()=>true})}," +
      "screen={getCursorScreenPoint:()=>({x:500,y:400}),getPrimaryDisplay:()=>wa,getAllDisplays:()=>[wa],getDisplayMatching:()=>wa,getDisplayNearestPoint:()=>wa}," +
      "protocol={handle:n},Menu={},Tray={},globalShortcut={},safeStorage={isEncryptionAvailable:()=>false},net={},Notification=class{},clipboard={};"
  );

const electronHook = registerHooks({
  resolve: (name, ctx, next) =>
    name === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(name, ctx),
});

const { WorkbenchWindowHub } = await import("../apps/desktop/src/WorkbenchWindowHub.js");
const { dropTargetsEqual } = await import("../apps/desktop/src/WorkbenchDragCoordinator.js");
const { registerWorkbenchWindowIpc } = await import("../apps/desktop/src/WorkbenchWindowIpc.js");
const {
  workbenchDockRequestSchema,
  workbenchForwardToChatPayloadSchema,
  workbenchOpenFileInDetachedWindowRequestSchema,
  workbenchPersistedDetachedWindowSchema,
  workbenchSyncMainGroupRequestSchema,
} = await import("../apps/desktop/src/IpcWorkbenchSchemas.js");

const APP_ROOT = "/veloom-routing-test";
const ENTRY_URL = pathToFileURL(join(APP_ROOT, "dist", "ui", "index.html")).href;
const ROOT_A = "/proj-alpha";
const ROOT_B = "/proj-beta";

interface MockSession {
  id: string;
  projectId: string;
  title: string;
  archived?: boolean;
  updatedAt?: string | number;
}

const makeEntry = (root: string, rel: string) => ({
  name: rel.split("/").pop() || rel,
  path: `${root}/${rel}`,
  relativePath: rel,
  isDirectory: false,
  size: 128,
  ext: ".md",
});

const makePreviewTab = (
  root: string,
  rel: string,
  extra?: Partial<Extract<WorkbenchSerializedTab, { kind: "preview" }>>
): Extract<WorkbenchSerializedTab, { kind: "preview" }> => {
  const entry = makeEntry(root, rel);
  return {
    id: `preview:${entry.path}`,
    kind: "preview",
    title: entry.name,
    entry,
    initialMode: "preview",
    ...extra,
  };
};

const makeEv = (win: FakeBrowserWindow) =>
  ({ sender: win.webContents, senderFrame: win.webContents.mainFrame }) as unknown as IpcMainInvokeEvent;

const makeSync = (overrides: Partial<WorkbenchSyncMainGroupRequest> = {}): WorkbenchSyncMainGroupRequest => ({
  projectId: "proj-a",
  projectRoot: ROOT_A,
  projectName: "Alpha",
  activeSessionId: "sess-1",
  tabs: [],
  activeTabId: "",
  ...overrides,
});

function createFixture(
  t: TestContext,
  opts?: {
    sessionsByProject?: Record<string, MockSession[]>;
    throwOnListSessions?: boolean;
    omitDbSessionMethods?: boolean;
    ghost?: WorkbenchDragGhostController;
  }
) {
  const mainWin = new FakeBrowserWindow({ ...rect(0, 0, 1280, 820), initialUrl: ENTRY_URL });
  const ptyOwners = new Map<string, string>();
  const sessionsMap = new Map<string, MockSession[]>(Object.entries(opts?.sessionsByProject ?? {}));
  const db = opts?.omitDbSessionMethods
    ? {}
    : {
        listSessions: (projectId: string) => {
          if (opts?.throwOnListSessions) throw new Error("db unavailable");
          return [...(sessionsMap.get(projectId) ?? [])];
        },
        getSession: (sessionId: string) => {
          for (const list of sessionsMap.values()) {
            const hit = list.find((s) => s.id === sessionId);
            if (hit) return hit;
          }
          return null;
        },
      };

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
    db,
  } as unknown as MainRuntime;

  const created = new Map<DetachedWorkbenchWindowId, FakeBrowserWindow>();
  const area: DisplayWorkArea = rect(0, 25, 1440, 875);
  const resolver = {
    getDisplayMatching: () => area,
    getDisplayNearestPoint: () => area,
    getPrimaryWorkArea: () => area,
    getAllWorkAreas: () => [area],
  };

  const hub = new WorkbenchWindowHub(rt, {
    getDisplayResolver: () => resolver,
    isHeadless: () => false,
    isDarkTheme: () => false,
    createGhostOverlay: opts?.ghost ? () => opts.ghost! : undefined,
    createDetachedWindow: ({ windowId, bounds, title, onClosed, onFocused }) => {
      const win = new FakeBrowserWindow({
        ...bounds,
        title,
        initialUrl: `${ENTRY_URL}#workbench?windowId=${windowId}`,
      });
      win.on("focus", onFocused);
      win.on("closed", onClosed);
      created.set(windowId, win);
      return win as unknown as BrowserWindow;
    },
  });
  rt.workbenchHub = hub;
  t.after(() => {
    hub.disposeAll();
    bridge.ipcHandlers.clear();
  });

  const lastState = (win: FakeBrowserWindow | undefined): WorkbenchStateUpdatePayload | undefined => {
    if (!win) return undefined;
    for (let i = win.webContents.sent.length - 1; i >= 0; i -= 1) {
      if (win.webContents.sent[i]!.channel === "veloom:workbench:stateUpdated") {
        return win.webContents.sent[i]!.payload as WorkbenchStateUpdatePayload;
      }
    }
    return undefined;
  };

  const openSpaceFile = (
    rel: string,
    extra?: Partial<
      import("../packages/shared/src/WorkbenchWindowTypes.js").WorkbenchOpenFileInDetachedWindowRequest
    >
  ) =>
    hub.openFileInDetachedWindow({
      projectId: "proj-a",
      projectRoot: ROOT_A,
      projectName: "Alpha",
      entry: makeEntry(ROOT_A, rel),
      originKind: "space",
      ...extra,
    });

  return {
    rt,
    hub,
    mainWin,
    created,
    ptyOwners,
    sessionsMap,
    openSpaceFile,
    lastMainState: () => lastState(mainWin),
    lastDetState: (detId: DetachedWorkbenchWindowId) => lastState(created.get(detId)),
  };
}

test("Origin tracking: Space open keeps originKind='space' & originSessionId=null; detachTabs & restore preserve origin", (t) => {
  const { hub, openSpaceFile } = createFixture(t);
  const specTab = makePreviewTab(ROOT_A, "docs/Spec.md");

  hub.syncMainGroup(
    makeSync({
      activeSessionId: "sess-old",
      activeSessionTitle: "旧对话",
      mainNavTab: "space",
      tabs: [specTab],
      activeTabId: specTab.id,
    })
  );

  // Space open must NOT silently bind mainGroup.activeSessionId to originSessionId
  const spaceOpen = openSpaceFile("docs/Plan.md", { originSessionId: null });
  ok(spaceOpen.ok && spaceOpen.windowId);
  const spaceGroup = hub.getState(spaceOpen.windowId).group;
  deq([spaceGroup.originKind, spaceGroup.originSessionId, spaceGroup.activeSessionId], ["space", null, null]);

  const spaceSummary = hub.listWindows().find((w) => w.windowId === spaceOpen.windowId);
  deq([spaceSummary?.originKind, spaceSummary?.originSessionId], ["space", null]);

  // syncDetachedGroup cannot clear or tamper with Hub's pinned origin metadata
  hub.syncDetachedGroup(
    spaceOpen.windowId,
    makeSync({ activeSessionId: "sess-tamper", tabs: spaceGroup.tabs, activeTabId: spaceGroup.activeTabId })
  );
  const pinnedGroup = hub.getState(spaceOpen.windowId).group;
  deq([pinnedGroup.originKind, pinnedGroup.originSessionId], ["space", null]);

  // Detaching from main chat right pane captures originKind='chat' and originSessionId='sess-chat'
  hub.syncMainGroup(
    makeSync({
      activeSessionId: "sess-chat",
      activeSessionTitle: "架构评审",
      mainNavTab: "chat",
      tabs: [specTab, makePreviewTab(ROOT_A, "docs/Notes.md")],
      activeTabId: specTab.id,
    })
  );
  const detachRes = hub.detachTabs({ sourceWindowId: "main", tabIds: [specTab.id] });
  ok(detachRes.ok && detachRes.windowId);
  const detachedChatGroup = hub.getState(detachRes.windowId).group;
  deq([detachedChatGroup.originKind, detachedChatGroup.originSessionId], ["chat", "sess-chat"]);

  // Restore layout preserves persisted originKind & originSessionId
  const restored = hub.restoreLayout({
    version: 1,
    updatedAt: new Date().toISOString(),
    windows: [
      {
        windowId: "det-restored1",
        projectId: "proj-a",
        projectRoot: ROOT_A,
        projectName: "Alpha",
        activeSessionId: "sess-chat",
        originKind: "chat",
        originSessionId: "sess-chat",
        bounds: rect(120, 120, 720, 700),
        tabs: [makePreviewTab(ROOT_A, "docs/Restored.md")],
        activeTabId: `preview:${ROOT_A}/docs/Restored.md`,
      },
    ],
  });
  deq(restored.restoredWindowIds, ["det-restored1"]);
  const restoredGroup = hub.getState("det-restored1").group;
  deq([restoredGroup.originKind, restoredGroup.originSessionId], ["chat", "sess-chat"]);
});

test("Hub payloads: main live context refreshes detached windows & embeds top-8 non-archived recentSessions", (t) => {
  const baseTs = Date.UTC(2026, 11, 1, 10, 0, 0);
  const sessions: MockSession[] = [
    ...Array.from({ length: 10 }, (_, idx) => ({
      id: `sess-${idx + 1}`,
      projectId: "proj-a",
      title: `Session ${idx + 1}`,
      archived: false,
      updatedAt: new Date(baseTs + (idx + 1) * 60_000).toISOString(),
    })),
    {
      id: "sess-archived-newest",
      projectId: "proj-a",
      title: "Archived Newest",
      archived: true,
      updatedAt: new Date(baseTs + 99 * 60_000).toISOString(),
    },
  ];
  const { hub, created, sessionsMap, openSpaceFile, lastDetState } = createFixture(t, {
    sessionsByProject: { "proj-a": sessions },
  });
  const aTab = makePreviewTab(ROOT_A, "a.md");
  const syncA = (overrides: Partial<WorkbenchSyncMainGroupRequest>) =>
    hub.syncMainGroup(
      makeSync({
        activeSessionId: "sess-10",
        activeSessionTitle: "Session 10",
        mainNavTab: "chat",
        tabs: [aTab],
        activeTabId: aTab.id,
        ...overrides,
      })
    );
  syncA({});

  const det = openSpaceFile("b.md");
  ok(det.ok && det.windowId);
  const detId = det.windowId;

  // Detached payload embeds up to 8 newest non-archived sessions; main omits recentSessions
  const detState = hub.getState(detId);
  eq(hub.getState("main").recentSessions, undefined);
  deq(
    detState.recentSessions?.map((s) => s.id),
    ["sess-10", "sess-9", "sess-8", "sess-7", "sess-6", "sess-5", "sess-4", "sess-3"]
  );
  const mainSum = detState.windows.find((w) => w.windowId === "main");
  deq(
    [mainSum?.mainNavTab, mainSum?.activeSessionId, mainSum?.activeSessionTitle],
    ["chat", "sess-10", "Session 10"]
  );

  // Updating only mainNavTab or activeSessionTitle broadcasts sync update to detached windows
  const detWin = created.get(detId)!;
  const beforeNav = detWin.webContents.sent.length;
  syncA({ mainNavTab: "space" });
  ok(detWin.webContents.sent.length > beforeNav);
  eq(lastDetState(detId)?.windows.find((w) => w.windowId === "main")?.mainNavTab, "space");

  const beforeTitle = detWin.webContents.sent.length;
  syncA({ mainNavTab: "space", activeSessionTitle: "Renamed Chat" });
  ok(detWin.webContents.sent.length > beforeTitle);
  eq(lastDetState(detId)?.windows.find((w) => w.windowId === "main")?.activeSessionTitle, "Renamed Chat");

  // Focusing detached window refreshes recentSessions
  sessionsMap.set("proj-a", [
    {
      id: "sess-brand-new",
      projectId: "proj-a",
      title: "Brand New",
      archived: false,
      updatedAt: baseTs + 500 * 60_000,
    },
    ...sessions,
  ]);
  detWin.focus();
  deq(
    [lastDetState(detId)?.reason, lastDetState(detId)?.recentSessions?.[0]?.id],
    ["focus", "sess-brand-new"]
  );
});

test("Hub payloads: recentSessions safely falls back to [] when db stub lacks listSessions or throws", (t) => {
  const f1 = createFixture(t, { omitDbSessionMethods: true });
  const r1 = f1.openSpaceFile("a.md");
  ok(r1.ok && r1.windowId);
  deq(f1.hub.getState(r1.windowId).recentSessions, []);

  const f2 = createFixture(t, { throwOnListSessions: true });
  const r2 = f2.openSpaceFile("a.md");
  ok(r2.ok && r2.windowId);
  deq(f2.hub.getState(r2.windowId).recentSessions, []);
});

test("Dock routing: single-file dock back to Space (auto & drag-end) emits dockSpaceFile without expanding chat pane", (t) => {
  const ghostUpdates: WorkbenchDragGhostState[] = [];
  const ghost: WorkbenchDragGhostController = {
    show: (_c, s) => ghostUpdates.push(s),
    update: (_c, s) => ghostUpdates.push(s),
    hide: noop,
    dispose: noop,
  };
  const { hub, mainWin, openSpaceFile, lastMainState } = createFixture(t, { ghost });
  const existingMainTab = makePreviewTab(ROOT_A, "existing.md");
  hub.syncMainGroup(
    makeSync({ mainNavTab: "space", tabs: [existingMainTab], activeTabId: existingMainTab.id })
  );

  // 1. Auto-detected single-file dock back to Space
  const open1 = openSpaceFile("docs/Spec.md", {
    initialMode: "edit",
    targetLine: 42,
    location: { kind: "line", line: 42, column: 5 },
  });
  ok(open1.ok && open1.windowId);

  const dockRes = hub.dockWindowToMain(open1.windowId);
  deq([dockRes.ok, dockRes.dockedMode, hub.getDetachedWindowIds().length], [true, "space_file", 0]);
  deq(
    hub.getState("main").group.tabs.map((tab) => tab.id),
    [existingMainTab.id]
  );
  eq(lastMainState()?.expandMainPane, false);
  deq(lastMainState()?.dockSpaceFile, {
    filePath: `${ROOT_A}/docs/Spec.md`,
    projectId: "proj-a",
    projectRoot: ROOT_A,
    initialMode: "edit",
    targetLine: 42,
    location: { kind: "line", line: 42, column: 5 },
  });

  // 2. Dragging single-file detached window over Main edge while Main is on Space
  const open2 = openSpaceFile("docs/Guide.md");
  ok(open2.ok && open2.windowId);
  hub.reportDropZones({
    windowId: "main",
    tabStripRect: null,
    tabRects: [],
    rightEdgeDockRect: rect(1200, 0, 80, 820),
  });
  mainWin.focus();
  const dragStart = hub.dragStart({
    sourceWindowId: open2.windowId,
    mode: "window",
    tabIds: [`preview:${ROOT_A}/docs/Guide.md`],
    label: "Guide.md",
    cursorScreenPoint: { x: 1240, y: 200 },
  });
  deq(
    [
      dragStart.ok,
      dragStart.dropTarget?.mode,
      dragStart.dropTarget?.targetWindowId,
      dragStart.dropTarget?.dockToSpaceHint,
    ],
    [true, "edge", "main", true]
  );
  const lastGhost = ghostUpdates.at(-1);
  deq(
    [lastGhost?.presentation, lastGhost?.variant, lastGhost?.tone, lastGhost?.hint],
    ["tabpill", "dock", "accent", ZH_DELIVERY_RIGHT[WORKBENCH_WINDOW_I18N_KEYS.dragGhostDockSpace]]
  );

  const dragEnd = hub.dragEnd({ sourceWindowId: open2.windowId, cursorScreenPoint: { x: 1240, y: 200 } });
  deq([dragEnd.ok, dragEnd.action, hub.getDetachedWindowIds().length], [true, "docked", 0]);
  deq(
    [lastMainState()?.expandMainPane, lastMainState()?.dockSpaceFile?.filePath],
    [false, `${ROOT_A}/docs/Guide.md`]
  );
  deq(
    hub.getState("main").group.tabs.map((tab) => tab.id),
    [existingMainTab.id]
  );

  // 3. Dragging 1 preview tab out of a multi-tab detached window onto Main edge while Main is on Space
  // must set dockToSpaceHint=false (Hub drops via mergeTabs into Chat, not space_file)
  const openMulti = openSpaceFile("docs/PartA.md");
  ok(openMulti.ok && openMulti.windowId);
  openSpaceFile("docs/PartB.md");
  const partATabId = `preview:${ROOT_A}/docs/PartA.md`;
  const multiDragStart = hub.dragStart({
    sourceWindowId: openMulti.windowId,
    mode: "tab",
    tabIds: [partATabId],
    label: "PartA.md",
    cursorScreenPoint: { x: 1240, y: 200 },
  });
  deq(
    [
      multiDragStart.ok,
      multiDragStart.dropTarget?.mode,
      multiDragStart.dropTarget?.targetWindowId,
      multiDragStart.dropTarget?.dockToSpaceHint,
    ],
    [true, "edge", "main", false]
  );
  eq(ghostUpdates.at(-1)?.hint, ZH_DELIVERY_RIGHT[WORKBENCH_WINDOW_I18N_KEYS.dragGhostDockMain]);
  const multiDragMove = hub.dragMove({
    sourceWindowId: openMulti.windowId,
    cursorScreenPoint: { x: 1245, y: 210 },
  });
  deq([multiDragMove.ok, multiDragMove.dropTarget?.dockToSpaceHint], [true, false]);
  eq(
    dropTargetsEqual(
      { targetWindowId: "main", mode: "edge", active: true, dockToSpaceHint: false },
      { targetWindowId: "main", mode: "edge", active: true, dockToSpaceHint: true }
    ),
    false
  );
  const multiDragEnd = hub.dragEnd({
    sourceWindowId: openMulti.windowId,
    cursorScreenPoint: { x: 1240, y: 200 },
  });
  deq([multiDragEnd.ok, multiDragEnd.action], [true, "merged"]);
  eq(lastMainState()?.dockSpaceFile, undefined);
  ok(hub.getState("main").group.tabs.some((tab) => tab.id === partATabId));
});

test("Dock routing: multi-tab Space-origin dock -> New Chat draft; explicit space_file keeps remaining tabs alive", (t) => {
  const { hub, openSpaceFile, lastMainState } = createFixture(t, {
    sessionsByProject: {
      "proj-a": [{ id: "sess-old", projectId: "proj-a", title: "Old Chat", updatedAt: 1000 }],
    },
  });
  hub.syncMainGroup(makeSync({ activeSessionId: "sess-old", mainNavTab: "space" }));

  const open1 = openSpaceFile("one.md");
  ok(open1.ok && open1.windowId);
  const detId = open1.windowId;
  openSpaceFile("two.md");
  openSpaceFile("three.md");

  // Rejects arbitrary spaceFilePath not open in window
  const badPath = hub.dockWindowToMain(detId, {
    dockMode: "space_file",
    spaceFilePath: `${ROOT_A}/not-open.md`,
  });
  deq([badPath.ok, badPath.errorCode], [false, "invalid_request"]);

  // Explicit space_file removes only requested tab and keeps remaining 2 tabs alive
  const oneToSpace = hub.dockWindowToMain(detId, {
    dockMode: "space_file",
    spaceFilePath: `${ROOT_A}/two.md`,
  });
  deq(
    [
      oneToSpace.ok,
      oneToSpace.dockedMode,
      lastMainState()?.expandMainPane,
      lastMainState()?.dockSpaceFile?.filePath,
    ],
    [true, "space_file", false, `${ROOT_A}/two.md`]
  );
  deq(
    hub.getState(detId).group.tabs.map((tab) => tab.title),
    ["one.md", "three.md"]
  );

  // Remaining 2-tab Space-origin dock -> chat_pane with dockTargetSessionId=null (New Chat draft)
  const dockMulti = hub.dockWindowToMain(detId);
  deq(
    [
      dockMulti.ok,
      dockMulti.dockedMode,
      lastMainState()?.expandMainPane,
      lastMainState()?.dockTargetSessionId,
    ],
    [true, "chat_pane", true, null]
  );
  deq(
    hub.getState("main").group.tabs.map((tab) => tab.title),
    ["one.md", "three.md"]
  );
});

test("Dock routing: chat-origin restores valid originSessionId, falls back to null if archived, stays current on Chat", (t) => {
  const { hub, lastMainState } = createFixture(t, {
    sessionsByProject: {
      "proj-a": [
        { id: "sess-origin", projectId: "proj-a", title: "Origin Chat", archived: false, updatedAt: 2000 },
        { id: "sess-other", projectId: "proj-a", title: "Other Chat", archived: false, updatedAt: 3000 },
        { id: "sess-archived", projectId: "proj-a", title: "Archived", archived: true, updatedAt: 1000 },
      ],
    },
  });
  const t1 = makePreviewTab(ROOT_A, "a.md");
  const t2 = makePreviewTab(ROOT_A, "b.md");
  const t3 = makePreviewTab(ROOT_A, "c.md");

  // 1. Detach from sess-origin, Main navigates to Space, dock -> targets sess-origin
  hub.syncMainGroup(
    makeSync({ activeSessionId: "sess-origin", mainNavTab: "chat", tabs: [t1, t2, t3], activeTabId: t1.id })
  );
  const det1 = hub.detachTabs({ sourceWindowId: "main", tabIds: [t1.id] }).windowId!;
  hub.syncMainGroup(
    makeSync({ activeSessionId: "sess-other", mainNavTab: "space", tabs: [t2, t3], activeTabId: t2.id })
  );
  eq(hub.dockWindowToMain(det1, { dockMode: "chat_pane" }).ok, true);
  eq(lastMainState()?.dockTargetSessionId, "sess-origin");

  // 2. Detach from archived session, Main on Space -> falls back to null
  hub.syncMainGroup(
    makeSync({ activeSessionId: "sess-archived", mainNavTab: "chat", tabs: [t2, t3], activeTabId: t2.id })
  );
  const det2 = hub.detachTabs({ sourceWindowId: "main", tabIds: [t2.id] }).windowId!;
  hub.syncMainGroup(
    makeSync({ activeSessionId: "sess-other", mainNavTab: "space", tabs: [t3], activeTabId: t3.id })
  );
  eq(hub.dockWindowToMain(det2, { dockMode: "chat_pane" }).ok, true);
  eq(lastMainState()?.dockTargetSessionId, null);

  // 3. Same-project Main on Chat -> dockTargetSessionId omitted (stay on current chat)
  hub.syncMainGroup(
    makeSync({ activeSessionId: "sess-other", mainNavTab: "chat", tabs: [t3], activeTabId: t3.id })
  );
  const det3 = hub.detachTabs({ sourceWindowId: "main", tabIds: [t3.id] }).windowId!;
  eq(hub.dockWindowToMain(det3).ok, true);
  eq(lastMainState()?.dockTargetSessionId, undefined);
  eq("dockTargetSessionId" in (lastMainState() ?? {}), false);

  // 4. Explicit targetSessionId=null overrides even on Chat
  const det4 = hub.detachTabs({ sourceWindowId: "main", tabIds: [t3.id] }).windowId!;
  eq(hub.dockWindowToMain(det4, { targetSessionId: null }).ok, true);
  eq(lastMainState()?.dockTargetSessionId, null);
});

test("Dock routing: cross-project returns errorCode='cross_project'; allowProjectSwitch=true switches cleanly without corrupting mainGroup", (t) => {
  const { hub, ptyOwners, openSpaceFile, lastMainState } = createFixture(t, {
    sessionsByProject: {
      "proj-a": [{ id: "sess-a1", projectId: "proj-a", title: "Alpha Chat", updatedAt: 5000 }],
      "proj-b": [{ id: "sess-b1", projectId: "proj-b", title: "Beta Chat", updatedAt: 6000 }],
    },
  });
  const aTab = makePreviewTab(ROOT_A, "alpha.md");
  const aTerm: WorkbenchSerializedTab = {
    id: "term-a",
    kind: "terminal",
    title: "zsh",
    ptySessionId: "pty-a1",
  };
  const bTab = makePreviewTab(ROOT_B, "beta.md");

  hub.syncMainGroup(
    makeSync({ activeSessionId: "sess-a1", mainNavTab: "chat", tabs: [aTab, aTerm], activeTabId: aTab.id })
  );
  ptyOwners.set("pty-a1", "main");
  const detA = hub.detachTabs({ sourceWindowId: "main", tabIds: [aTab.id, aTerm.id] }).windowId!;
  eq(ptyOwners.get("pty-a1"), detA);

  // Switch Main to Project B
  hub.syncMainGroup(
    makeSync({
      projectId: "proj-b",
      projectRoot: ROOT_B,
      projectName: "Beta",
      activeSessionId: "sess-b1",
      mainNavTab: "chat",
      tabs: [bTab],
      activeTabId: bTab.id,
    })
  );

  // 1. Without allowProjectSwitch -> structured cross_project rejection
  const blocked = hub.dockWindowToMain(detA);
  deq(
    [
      blocked.ok,
      blocked.errorCode,
      blocked.sourceProjectId,
      blocked.sourceProjectName,
      blocked.targetProjectName,
    ],
    [false, "cross_project", "proj-a", "Alpha", "Beta"]
  );
  deq(
    hub.getState("main").group.tabs.map((tab) => tab.id),
    [bTab.id]
  );

  // 2. With allowProjectSwitch=true -> transfers PTY, keeps Project B mainGroup clean, emits dockToProjectId + dockIncomingTabs
  const switched = hub.dockWindowToMain(detA, { allowProjectSwitch: true, insertIndex: 0 });
  deq(
    [switched.ok, switched.dockedMode, hub.getDetachedWindowIds().length, ptyOwners.get("pty-a1")],
    [true, "chat_pane", 0, "main"]
  );
  deq(
    hub.getState("main").group.tabs.map((tab) => tab.id),
    [bTab.id]
  );
  const payload = lastMainState();
  deq(
    [
      payload?.dockToProjectId,
      payload?.dockTargetSessionId,
      payload?.dockActiveTabId,
      payload?.dockInsertIndex,
      payload?.expandMainPane,
    ],
    ["proj-a", "sess-a1", aTab.id, 0, true]
  );
  deq(
    payload?.dockIncomingTabs?.map((tab) => tab.id),
    [aTab.id, aTerm.id]
  );

  // 3. Cross-project dockMode='space_file' with allowProjectSwitch=true
  const openSpaceA = openSpaceFile("readme.md");
  ok(openSpaceA.ok && openSpaceA.windowId);
  eq(hub.dockWindowToMain(openSpaceA.windowId, { dockMode: "space_file" }).errorCode, "cross_project");

  const switchedSpace = hub.dockWindowToMain(openSpaceA.windowId, {
    dockMode: "space_file",
    allowProjectSwitch: true,
  });
  deq(
    [
      switchedSpace.ok,
      switchedSpace.dockedMode,
      lastMainState()?.dockToProjectId,
      lastMainState()?.dockSpaceFile?.filePath,
      lastMainState()?.expandMainPane,
    ],
    [true, "space_file", "proj-a", `${ROOT_A}/readme.md`, false]
  );
  deq(
    hub.getState("main").group.tabs.map((tab) => tab.id),
    [bTab.id]
  );
});

test("Schemas & IPC: strict targetSessionMode validation, dock options forwarding, and zh/en i18n parity", async (t) => {
  const parseFwd = (extra: Record<string, unknown>) =>
    workbenchForwardToChatPayloadSchema.safeParse({
      sourceWindowId: "det-abc123",
      projectId: "proj-a",
      projectName: "Alpha",
      action: { type: "send_selection", text: "Inspect this snippet" },
      ...extra,
    }).success;

  ok(parseFwd({ targetSessionMode: "current" }));
  ok(parseFwd({ targetSessionMode: "new_chat", sessionId: null }));
  ok(parseFwd({ targetSessionMode: "session", sessionId: "sess-1", targetSessionTitle: "API Design" }));
  eq(parseFwd({ targetSessionMode: "session", sessionId: null }), false);
  eq(parseFwd({ targetSessionMode: "session" }), false);
  eq(parseFwd({ targetSessionMode: "new_chat", sessionId: "sess-1" }), false);
  eq(parseFwd({ targetSessionMode: "invalid" }), false);

  ok(
    workbenchDockRequestSchema.safeParse({
      windowId: "det-abc123",
      dockMode: "space_file",
      targetSessionId: null,
      allowProjectSwitch: true,
      spaceFilePath: "/proj/Spec.md",
    }).success
  );
  eq(workbenchDockRequestSchema.safeParse({ windowId: "det-abc123", dockMode: "unknown" }).success, false);
  eq(workbenchDockRequestSchema.safeParse({ windowId: "det-abc123", targetSessionId: "" }).success, false);
  ok(
    workbenchSyncMainGroupRequestSchema.safeParse(
      makeSync({ activeSessionTitle: "Title", mainNavTab: "space" })
    ).success
  );
  eq(workbenchSyncMainGroupRequestSchema.safeParse({ ...makeSync(), mainNavTab: "bogus" }).success, false);
  ok(
    workbenchOpenFileInDetachedWindowRequestSchema.safeParse({
      projectRoot: ROOT_A,
      entry: makeEntry(ROOT_A, "a.md"),
      originKind: "space",
      originSessionId: null,
    }).success
  );
  ok(
    workbenchPersistedDetachedWindowSchema.safeParse({
      windowId: "det-abc123",
      projectId: "proj-a",
      projectRoot: ROOT_A,
      projectName: "Alpha",
      activeSessionId: null,
      originKind: "space",
      originSessionId: null,
      bounds: rect(100, 100, 720, 700),
      tabs: [],
      activeTabId: "",
    }).success
  );

  // IPC end-to-end forwarding for forwardToMainChat & dockWindow
  const { rt, hub, mainWin, created, openSpaceFile, lastMainState } = createFixture(t);
  registerWorkbenchWindowIpc(rt);
  hub.syncMainGroup(makeSync({ mainNavTab: "chat" }));
  const openRes = openSpaceFile("doc.md");
  ok(openRes.ok && openRes.windowId);
  const detWin = created.get(openRes.windowId)!;

  const forwardHandler = bridge.ipcHandlers.get("veloom:workbench:forwardToMainChat")!;
  const fwdRes = (await forwardHandler(makeEv(detWin), {
    sourceWindowId: openRes.windowId,
    projectId: "proj-a",
    projectName: "Alpha",
    sessionId: null,
    targetSessionMode: "new_chat",
    targetSessionTitle: "New Chat",
    action: { type: "send_selection", text: "Hello" },
  })) as { ok: boolean };
  eq(fwdRes.ok, true);
  const forwarded = mainWin.webContents.sent.find((i) => i.channel === "veloom:workbench:forwardedToMainChat")
    ?.payload as WorkbenchForwardToChatPayload | undefined;
  deq(
    [forwarded?.targetSessionMode, forwarded?.targetSessionTitle, forwarded?.sessionId],
    ["new_chat", "New Chat", null]
  );

  const dockHandler = bridge.ipcHandlers.get("veloom:workbench:dockWindow")!;
  const dockIpcRes = (await dockHandler(makeEv(detWin), {
    windowId: openRes.windowId,
    dockMode: "space_file",
    spaceFilePath: `${ROOT_A}/doc.md`,
  })) as { ok: boolean; dockedMode?: string };
  deq(
    [dockIpcRes.ok, dockIpcRes.dockedMode, lastMainState()?.dockSpaceFile?.filePath],
    [true, "space_file", `${ROOT_A}/doc.md`]
  );

  // Every canonical workbench i18n key exists & is non-empty in both zh & en catalogs
  for (const key of Object.values(WORKBENCH_WINDOW_I18N_KEYS)) {
    ok(typeof ZH_DELIVERY_RIGHT[key] === "string" && ZH_DELIVERY_RIGHT[key].length > 0, `Missing zh ${key}`);
    ok(typeof EN_DELIVERY_RIGHT[key] === "string" && EN_DELIVERY_RIGHT[key].length > 0, `Missing en ${key}`);
  }
});

test.after(() => {
  electronHook.deregister();
});
