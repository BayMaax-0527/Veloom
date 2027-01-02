import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { VeloomApi } from "../packages/shared/src/BridgeTypes.js";
import { readStructuredDocument } from "../packages/shared/src/DocumentReader.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { decorateVisibleWorkbenchTabs } from "../packages/ui/src/components/RightWorkbenchTabActions.js";
import type { RightTabItem } from "../packages/ui/src/components/RightWorkbenchTypes.js";
import { exportHtmlDocument } from "../packages/ui/src/components/CodeFileHtmlActions.js";
import { setVeloomClient } from "../packages/ui/src/services/VeloomClient.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";

const electronMockUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={isReady:()=>false,getPath:()=>'/tmp',getLocale:()=>'zh-CN'},BrowserWindow={fromWebContents:()=>null},Menu={},Tray={},ipcMain={},shell={},dialog={}," +
      "globalShortcut={},nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
  );
const electronHook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronMockUrl } : next(name, context);
  },
});

const [
  { BrowserBridge },
  { ALLOWED_BROWSER_BRIDGE_PARTITION },
  { buildDetachedWorkbenchApi },
  { buildLoomiPopupApi },
  { filterAttestedNativeDropPaths, recordAttestedNativeDrop, revokeAttestedNativeDropPaths },
  { withLoomiPopupModalGuard },
  { bindPoolEventSession, resolvePoolEventSession, sendEvent },
  { executeHubMergeTabs },
  { executeSavePersonalSkillTool },
] = await Promise.all([
  import("../apps/desktop/src/BrowserBridge.js"),
  import("../apps/desktop/src/BrowserBridgePolicy.js"),
  import("../apps/desktop/src/PreloadDetachedWorkbench.js"),
  import("../apps/desktop/src/PreloadLoomiPopup.js"),
  import("../apps/desktop/src/NativeDropGuard.js"),
  import("../apps/desktop/src/SurfaceGovernance.js"),
  import("../apps/desktop/src/MainRuntimeWorkspace.js"),
  import("../apps/desktop/src/WorkbenchWindowDragOps.js"),
  import("../apps/desktop/src/PersonalSkillTool.js"),
]);
electronHook.deregister();

const MINIMAL_JPEG_1X1 = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64"
);

function createStubFullApi(): VeloomApi {
  const fn = () => {};
  return {
    workbench: {
      getState: fn,
      syncMainGroup: fn,
      detachTabs: fn,
      mergeTabs: fn,
      dockWindow: fn,
      closeEmptyWindow: fn,
      openFileInDetachedWindow: fn,
      findDetachedFile: fn,
      consumeTransfer: fn,
      forwardToMainChat: fn,
      reportDropZones: fn,
      dragStart: fn,
      dragMove: fn,
      dragEnd: fn,
      moveWindow: fn,
      toggleMaximizeWindow: fn,
      requestCloseWindow: fn,
      restoreLayout: fn,
      listWindows: fn,
      onStateUpdated: fn,
      onDropTargetUpdated: fn,
      onForwardedToMainChat: fn,
      onWindowCommand: fn,
    },
    files: {
      list: fn,
      inspectProjectFile: fn,
      listProjectFiles: fn,
      readText: fn,
      readImageDataUrl: fn,
      fetchRemoteImageDataUrl: fn,
      saveImageAsset: fn,
      promoteToolScreenshotToProject: fn,
      writeText: fn,
      createText: fn,
      createDir: fn,
      renameItem: fn,
      moveItems: fn,
      duplicateItem: fn,
      deleteItem: fn,
      importFiles: fn,
      pickLocalAttachments: fn,
      resolveDroppedFiles: fn,
      revealInFinder: fn,
      openExternalUrl: fn,
      saveExportFile: fn,
      exportMarkdownTableXlsx: fn,
      exportHtmlToPdf: fn,
      exportHtmlToPng: fn,
      serveHtmlPreview: fn,
      readSpreadsheet: fn,
      readOfficePreview: fn,
      inspectZipEntries: fn,
      extractZipToSubfolder: fn,
      mergeFilesToPdf: fn,
      packCleanZip: fn,
      inspectPdf: fn,
      editPdf: fn,
      editOffice: fn,
      watchFile: fn,
      unwatchFile: fn,
      setActiveCanvas: fn,
      listDrafts: fn,
      applyDraft: fn,
      resolveDraft: fn,
      rejectDraft: fn,
      searchContent: fn,
    },
    git: {} as VeloomApi["git"],
    terminal: {} as VeloomApi["terminal"],
    surface: {
      app: fn,
      promote: fn,
      state: fn,
      sendMail: fn,
      createCalendarEvent: fn,
      exportCalendarIcs: fn,
    } as unknown as VeloomApi["surface"],
    speech: {
      getStatus: fn,
      checkMicPermission: fn,
      startSession: fn,
      pushAudioChunk: fn,
      stopSession: fn,
      cancelSession: fn,
      openSettings: fn,
      transcribeWorkspaceMedia: fn,
      cancelFileTranscribe: fn,
      ingestDocToLoomi: fn,
      onInstallProgress: fn,
      onSessionEvent: fn,
      onFileTranscribeProgress: fn,
    } as unknown as VeloomApi["speech"],
    browserBridge: {} as VeloomApi["browserBridge"],
    agent: {
      getWorkflowState: fn,
      resolvePlanReview: fn,
      onWorkflowUpdated: fn,
      createSidechat: fn,
      sendSidechatMessage: fn,
      stopSidechat: fn,
      listSidechats: fn,
      closeSidechat: fn,
      onSidechatEvent: fn,
      listSubagents: fn,
      interruptSubagent: fn,
      sendSubagentMessage: fn,
      onSubagentsUpdated: fn,
    } as unknown as VeloomApi["agent"],
    quickInbox: {
      pickFiles: fn,
      submit: fn,
      getDroppedFilePaths: fn,
    } as unknown as VeloomApi["quickInbox"],
    loom2: {
      core: { overview: fn },
      createManualTodo: fn,
    } as unknown as VeloomApi["loom2"],
    loomiPopup: {} as VeloomApi["loomiPopup"],
    extensions: { resolvePersonalSkillReview: fn } as unknown as VeloomApi["extensions"],
    webSearch: { getStatus: fn } as unknown as VeloomApi["webSearch"],
    chat: { onEvent: fn, revokeTempAttachmentPaths: fn } as unknown as VeloomApi["chat"],
    settings: { getPreferences: fn, onLocaleChanged: fn } as unknown as VeloomApi["settings"],
    diagnostics: { reportRendererError: fn } as unknown as VeloomApi["diagnostics"],
  } as unknown as VeloomApi;
}

test("AUD-02, AUD-24, AUD-30, AUD-32: detached workbench and #loomi popup preload profiles expose required bridges", () => {
  const full = createStubFullApi();
  const detached = buildDetachedWorkbenchApi(full);
  assert.equal(typeof detached.speech?.onInstallProgress, "function");
  assert.equal(typeof detached.agent.getWorkflowState, "function");
  assert.equal(typeof detached.agent.resolvePlanReview, "function");
  assert.equal(typeof detached.agent.onWorkflowUpdated, "function");
  assert.equal(typeof detached.quickInbox?.submit, "function");
  assert.equal(typeof detached.loom2?.createManualTodo, "function");
  assert.equal(typeof detached.loom2?.core.overview, "function");

  const popup = buildLoomiPopupApi(full);
  assert.equal(typeof popup.files.openExternalUrl, "function");
  assert.equal(typeof popup.files.readImageDataUrl, "function");
  assert.equal(typeof popup.files.resolveDroppedFiles, "function");
  assert.equal(typeof popup.files.exportHtmlToPdf, "function");
  assert.equal(typeof popup.files.exportHtmlToPng, "function");
});

test("AUD-24 & AUD-32: DocumentReader handles .heic/.heif as image, NativeDropGuard revokes drop paths, and exportHtmlDocument guards missing methods", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vl-aud-b4-heic-"));
  try {
    const heicPath = join(dir, "sample.heic");
    // Misnamed JPEG with .heic extension exercises DocumentReader -> loadImageFile -> transcodeHeicFileToJpegBufferShared
    await writeFile(heicPath, MINIMAL_JPEG_1X1);
    const readRes = await readStructuredDocument({
      filePath: heicPath,
      mode: "read",
      layer: "image",
    });
    assert.equal(readRes.kind, "image");
    assert.equal(readRes.images.length, 1);
    assert.equal(readRes.images[0]?.mimeType, "image/jpeg");

    const sender = {};
    recordAttestedNativeDrop(sender, [heicPath]);
    assert.deepEqual(filterAttestedNativeDropPaths(sender, [heicPath]), [heicPath]);
    revokeAttestedNativeDropPaths(sender, [heicPath]);
    assert.deepEqual(filterAttestedNativeDropPaths(sender, [heicPath]), []);

    const notices: Array<{ msg: string; tone?: string }> = [];
    setVeloomClient({ files: { openExternalUrl: async () => {} } } as unknown as VeloomApi);
    await exportHtmlDocument("<p>Hello</p>", "report.html", "pdf", (msg, tone) =>
      notices.push({ msg, tone })
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.tone, "error");
  } finally {
    await moveToSystemTrash(dir);
  }
});

test("AUD-28: executeHubMergeTabs adopts sessionId on space-detached window and detached tabs are not hidden across sessions", () => {
  const mainGroup = {
    windowId: "main" as const,
    projectId: "proj-1",
    projectRoot: "/tmp/proj-1",
    projectName: "Proj",
    activeSessionId: "sess-B",
    activeSessionTitle: "Session B",
    mainNavTab: "chat" as const,
    originKind: "chat" as const,
    originSessionId: "sess-B",
    tabs: [
      {
        id: "sidechat:sc-1",
        kind: "sidechat" as const,
        sidechatId: "sc-1",
        sessionId: "sess-B",
        title: "Sidechat 1",
      },
    ],
    activeTabId: "sidechat:sc-1",
    revision: 1,
  };
  const spaceDetachedGroup = {
    windowId: "det-1" as const,
    projectId: "proj-1",
    projectRoot: "/tmp/proj-1",
    projectName: "Proj",
    activeSessionId: null as string | null,
    activeSessionTitle: null,
    mainNavTab: "space" as const,
    originKind: "space" as const,
    originSessionId: null,
    tabs: [
      {
        id: "preview:/tmp/proj-1/README.md",
        kind: "preview" as const,
        title: "README.md",
        initialMode: "preview" as const,
        entry: {
          name: "README.md",
          path: "/tmp/proj-1/README.md",
          relativePath: "README.md",
          isDirectory: false,
          size: 10,
          mtimeMs: 1,
          ext: ".md",
        },
      },
    ],
    activeTabId: "preview:/tmp/proj-1/README.md",
    revision: 1,
  };

  const res = executeHubMergeTabs(
    {
      rt: { terminalManager: null } as unknown as MainRuntime,
      mainGroup,
      getGroup: (wid) => (wid === "main" ? mainGroup : wid === "det-1" ? spaceDetachedGroup : null),
      storeTransferSnapshots: () => {},
      bumpRevision: () => 2,
      destroyDetachedWindow: () => false,
      focusWindow: () => {},
      broadcastStateUpdate: () => {},
      buildStatePayload: (wid) =>
        ({
          windowId: wid,
          group: spaceDetachedGroup,
          reason: "merge",
        }) as never,
    },
    {
      sourceWindowId: "main",
      targetWindowId: "det-1",
      tabIds: ["sidechat:sc-1"],
    }
  );
  assert.equal(res.ok, true);
  assert.equal(spaceDetachedGroup.activeSessionId, "sess-B");

  const crossSessionTabs: RightTabItem[] = [
    ...(spaceDetachedGroup.tabs as unknown as RightTabItem[]),
    {
      id: "subagent:sub-2",
      kind: "subagent",
      subagentId: "sub-2",
      sessionId: "sess-C",
      title: "Subagent C",
    },
  ];
  const decoratedDetached = decorateVisibleWorkbenchTabs(crossSessionTabs, undefined, {});
  assert.equal(decoratedDetached.length, 3);
});

test("AUD-29 & AUD-70: BrowserBridge preserves previousSessionId on resetToIdle, cancels on controlled tab close, and sendEvent single-routes browser_open_url while broadcasting preferences", async () => {
  const emittedStates: Array<{
    phase: string;
    sessionId: string | null;
    previousSessionId?: string | null;
  }> = [];
  const bridge = new BrowserBridge({
    openBrowserTab: () => {},
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    emitState: (state, meta) => {
      emittedStates.push({
        phase: state.phase,
        sessionId: state.sessionId,
        previousSessionId: meta?.previousSessionId,
      });
    },
  });

  const makeMockGuest = (id: number, hostId: number, url: string) => {
    const emitter = new EventEmitter();
    let destroyed = false;
    const guest = Object.assign(emitter, {
      id,
      hostWebContents: { id: hostId, isDestroyed: () => false },
      isDestroyed: () => destroyed,
      isLoadingMainFrame: () => false,
      getURL: () => url,
      getTitle: () => "Example",
      executeJavaScript: async () => ({
        title: "Example",
        url,
        scrollY: 0,
        scrollHeight: 800,
        viewportHeight: 600,
        text: "Hello",
      }),
      debugger: {
        isAttached: () => false,
        attach: () => {},
        detach: () => {},
        once: () => {},
        sendCommand: async (method: string, params?: { returnByValue?: boolean }) => {
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1" } } };
          if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
          if (method === "Runtime.evaluate") {
            return params?.returnByValue
              ? { result: { value: { scrollY: 0, scrollHeight: 800, viewportHeight: 600 } } }
              : { result: { value: null } };
          }
          if (method === "Accessibility.getFullAXTree") return { nodes: [] };
          return {};
        },
      },
      destroyNow() {
        destroyed = true;
        emitter.emit("destroyed");
      },
    });
    return guest;
  };

  const guest1 = makeMockGuest(101, 5001, "https://93.184.216.34/page1");
  const guest2 = makeMockGuest(102, 5002, "https://93.184.216.34/page2");
  assert.equal(bridge.registerGuest(guest1 as never, ALLOWED_BROWSER_BRIDGE_PARTITION), true);
  assert.equal(bridge.getGuestHostWebContentsId(101), 5001);

  const snap1 = await bridge.snapshot("sess-1", "/tmp/proj-1");
  assert.equal(snap1.ok, true);
  assert.equal(bridge.getState().phase, "controlling");
  assert.equal(bridge.getState().tabWebContentsId, 101);

  assert.equal(bridge.registerGuest(guest2 as never, ALLOWED_BROWSER_BRIDGE_PARTITION), true);

  // Closing controlled guest1 must emit idle with previousSessionId="sess-1" AND block hijacking guest2
  guest1.destroyNow();
  assert.equal(bridge.getState().phase, "idle");
  const lastEmit = emittedStates.at(-1);
  assert.equal(lastEmit?.phase, "idle");
  assert.equal(lastEmit?.previousSessionId, "sess-1");

  const hijackAttempt = await bridge.snapshot("sess-1", "/tmp/proj-1");
  assert.equal(hijackAttempt.ok, false);
  assert.match(String(hijackAttempt.error ?? ""), /停止本轮浏览器操控/);

  // Single-host browser_open_url routing & global workbench_preferences_changed broadcast
  const receivedByMain: unknown[] = [];
  const receivedByDetBrowser: unknown[] = [];
  const receivedByDetDocs: unknown[] = [];
  const makeMockWin = (wcId: number, sink: unknown[]) => ({
    isDestroyed: () => false,
    webContents: {
      id: wcId,
      isDestroyed: () => false,
      send: (_channel: string, payload: unknown) => sink.push(payload),
    },
  });
  const mainWin = makeMockWin(5000, receivedByMain);
  const detBrowserWin = makeMockWin(5001, receivedByDetBrowser);
  const detDocsWin = makeMockWin(5002, receivedByDetDocs);

  const rt = {
    mainWindow: mainWin,
    loomiPopup: null,
    browserBridge: { getSessionGuestHostWebContentsId: () => null },
    db: { getSession: () => ({ projectId: "proj-1" }) },
    workbenchHub: {
      listWindows: () => [
        { windowId: "det-browser", projectId: "proj-1", projectRoot: "/tmp/proj-1" },
        { windowId: "det-docs", projectId: "proj-1", projectRoot: "/tmp/proj-1" },
      ],
      getState: (wid: string) => {
        if (wid === "main") {
          return { group: { activeSessionId: "sess-1", tabs: [{ id: "g", kind: "guide" }] } };
        }
        if (wid === "det-browser") {
          return {
            group: {
              activeSessionId: "sess-1",
              tabs: [{ id: "browser:1", kind: "browser", title: "Web", initialUrl: "", currentUrl: "" }],
            },
          };
        }
        return {
          group: {
            activeSessionId: "sess-1",
            tabs: [{ id: "preview:1", kind: "preview", title: "Doc" }],
          },
        };
      },
      getDetachedBrowserWindows: (ids?: readonly string[]) => {
        const all = [
          { id: "det-browser", win: detBrowserWin },
          { id: "det-docs", win: detDocsWin },
        ];
        if (!ids) return all.map((x) => x.win);
        return all.filter((x) => ids.includes(x.id)).map((x) => x.win);
      },
    },
  } as unknown as MainRuntime;

  sendEvent(rt, {
    type: "browser_open_url",
    url: "https://veloom.example/test",
    sessionId: "sess-1",
    projectId: "proj-1",
    source: "bridge",
  });
  assert.equal(receivedByDetBrowser.length, 1);
  assert.equal(receivedByMain.length, 0);
  assert.equal(receivedByDetDocs.length, 0);

  sendEvent(rt, {
    type: "workbench_preferences_changed",
    theme: "dark",
    contentFontSize: 16,
    codeFontSize: 14,
    enterKeyMode: "cmd_enter",
    loomEnabled: true,
  });
  assert.equal(receivedByMain.length, 1);
  assert.equal(receivedByDetBrowser.length, 2);
  assert.equal(receivedByDetDocs.length, 1);
});

test("AUD-32 & AUD-77: reference-counted #loomi modal guard, pooled popup session resolution, and PersonalSkillTool reload self-heal", async () => {
  const popupWc = {};
  const popupWin = { isDestroyed: () => false, webContents: popupWc };
  const rt = {
    loomiPopup: popupWin,
    pickingLoomiFile: false,
    liveSessions: new Map(),
  } as unknown as MainRuntime;

  let outerObserved = false;
  let innerObserved = false;
  let afterInnerObserved = false;
  await withLoomiPopupModalGuard(rt, popupWc as never, async () => {
    outerObserved = rt.pickingLoomiFile;
    await withLoomiPopupModalGuard(rt, popupWc as never, async () => {
      innerObserved = rt.pickingLoomiFile;
    });
    afterInnerObserved = rt.pickingLoomiFile;
  });
  assert.equal(outerObserved, true);
  assert.equal(innerObserved, true);
  assert.equal(afterInnerObserved, true);
  assert.equal(rt.pickingLoomiFile, false);

  const unbindPool = bindPoolEventSession(rt, "loomi-scope:work:acp", "loomi:popup:req-99");
  assert.equal(resolvePoolEventSession(rt, "loomi-scope:work:acp"), "loomi:popup:req-99");
  unbindPool();

  // PersonalSkillTool settles cleanly when main window reloads mid-review
  const wcEmitter = new EventEmitter();
  const winEmitter = new EventEmitter();
  const mockMainWin = Object.assign(winEmitter, {
    isDestroyed: () => false,
    isVisible: () => true,
    webContents: Object.assign(wcEmitter, {
      isDestroyed: () => false,
      send: () => {},
    }),
  });
  const skillRt = {
    mainWindow: mockMainWin,
    loomiPopup: null,
    configStore: {
      listManagedPersonalSkills: async () => [],
    },
  } as unknown as MainRuntime;

  const reviewPromise = executeSavePersonalSkillTool(skillRt, {
    name: "Test Skill",
    description: "Automatic reusable skill summary",
    stepsMarkdown: "# Test\n1. Run check\n2. Report output",
  });
  await new Promise((r) => setTimeout(r, 25));
  wcEmitter.emit("did-start-navigation", {}, "file:///index.html", false, true);
  const settled = await reviewPromise;
  assert.match(settled.outputText, /刷新或重载/);
});
