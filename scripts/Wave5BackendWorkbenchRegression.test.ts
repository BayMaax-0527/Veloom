import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeCanvasDraft } from "@veloom/shared/CanvasState.js";
import { generateDocxBuffer } from "@veloom/shared/OfficeDeliverables.js";
import { renameProjectItem } from "@veloom/shared/ProjectFiles.js";
import { isInsideOsTmpdir, moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isPathInsideDir, SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import type { CanvasDraftRecord } from "@veloom/shared/Types.js";
import type { WorkbenchGroupSnapshot } from "@veloom/shared/WorkbenchWindowTypes.js";
import type { BrowserWindow } from "electron";
import { resolveLocalCliEndpoint } from "../apps/desktop/src/DeepLinkAndLocalCli.js";
import {
  type FileWatcherHost,
  stopAllPooledFileWatchers,
  suspendWatchersUnderPath,
  watchPooledProjectFile,
} from "../apps/desktop/src/FileWatcherPool.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { resolveCanvasDraft, sendEvent } from "../apps/desktop/src/MainRuntimeWorkspace.js";
import { computeFileSha256, rebaseStagedOfficeDraft } from "../apps/desktop/src/OfficeDraftStaging.js";
import {
  getWindowPickedLocalPaths,
  recordWindowPickedLocalPaths,
} from "../apps/desktop/src/PdfWorkbenchIpc.js";
import { moveProjectItems } from "../apps/desktop/src/ProjectMoves.js";
import type { DetachedWindowRecord } from "../apps/desktop/src/WorkbenchWindowFactory.js";

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "const n=()=>{},s=()=>({webRequest:{onHeadersReceived:n,onBeforeRequest:n},setPermissionRequestHandler:n,setPermissionCheckHandler:n,on:n});" +
      "export class BrowserWindow{}" +
      "export const app={isPackaged:false,getLocale:()=>'zh-CN',getPath:()=>'/tmp',getVersion:()=>'0.1.0',on:n,quit:n,isReady:()=>true}," +
      "ipcMain={handle:n,removeHandler:n,on:n,once:n}," +
      "session={defaultSession:s(),fromPartition:s}," +
      "protocol={handle:n},Menu={},Tray={},globalShortcut={},safeStorage={isEncryptionAvailable:()=>false},net={},Notification=class{},clipboard={}," +
      "dialog={showMessageBox:async()=>({response:0})}," +
      "shell={trashItem:async()=>{},openExternal:async()=>{}}," +
      "nativeTheme={themeSource:'system',shouldUseDarkColors:false}," +
      "screen={getCursorScreenPoint:()=>({x:0,y:0}),getPrimaryDisplay:()=>({workArea:{x:0,y:0,width:1440,height:900}}),getAllDisplays:()=>[],getDisplayMatching:()=>({workArea:{x:0,y:0,width:1440,height:900}}),getDisplayNearestPoint:()=>({workArea:{x:0,y:0,width:1440,height:900}})};"
  );

registerHooks({
  resolve: (name, ctx, next) =>
    name === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(name, ctx),
});

const { executeFindDetachedFile } = await import("../apps/desktop/src/WorkbenchDetachedFileOps.js");
const { reconcileHubGroupsPathChanges, removeDeletedPathFromHubGroups } = await import(
  "../apps/desktop/src/WorkbenchPathSync.js"
);

function makeFakeWin() {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const win = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      },
    },
  } as unknown as BrowserWindow;
  return { win, sent };
}

test("P2-R1-D-P0-2: workbench_focus (view=file) routes exclusively to owning detached window or main", () => {
  const main = makeFakeWin();
  const det1 = makeFakeWin();
  const det2 = makeFakeWin();
  const findCalls: Array<{ filePath: string; focusIfFound?: boolean }> = [];
  const rt = {
    mainWindow: main.win,
    workbenchHub: {
      listWindows: () => [
        { windowId: "main", projectId: "p1", projectRoot: "/repo" },
        { windowId: "det-1", projectId: "p1", projectRoot: "/repo" },
        { windowId: "det-2", projectId: "p1", projectRoot: "/repo" },
      ],
      findDetachedFile: (req: { filePath: string; focusIfFound?: boolean }) => {
        findCalls.push({ filePath: req.filePath, focusIfFound: req.focusIfFound });
        if (req.filePath === "/repo/a.md") {
          return { found: true, windowId: "det-1" as const, tabId: "preview:/repo/a.md" };
        }
        return { found: false };
      },
      getDetachedBrowserWindows: (ids?: readonly string[]) => {
        const all: Array<[string, BrowserWindow]> = [
          ["det-1", det1.win],
          ["det-2", det2.win],
        ];
        return all.filter(([id]) => !ids || ids.includes(id)).map(([, w]) => w);
      },
    },
  } as unknown as MainRuntime;

  sendEvent(rt, {
    type: "workbench_focus",
    sessionId: "s1",
    projectRoot: "/repo",
    view: "file",
    path: "/repo/a.md",
  });
  assert.equal(findCalls[0]?.focusIfFound, true);
  assert.equal(main.sent.length, 0);
  assert.equal(det1.sent.length, 1);
  assert.equal(det2.sent.length, 0);

  sendEvent(rt, {
    type: "workbench_focus",
    sessionId: "s1",
    projectRoot: "/repo",
    view: "file",
    path: "/repo/b.md",
  });
  assert.equal(main.sent.length, 1);
  assert.equal(det1.sent.length, 1);
  assert.equal(det2.sent.length, 0);
});

test("P2-R1-D-P0-3: reconcileHubGroupsPathChanges & removeDeletedPathFromHubGroups update tabs", () => {
  let rev = 0;
  const bump = () => ++rev;
  const mainGroup: WorkbenchGroupSnapshot = {
    windowId: "main",
    projectId: "p1",
    projectRoot: "/repo",
    projectName: "repo",
    activeSessionId: "s1",
    activeTabId: "preview:/repo/docs/spec.md",
    revision: 1,
    tabs: [
      {
        id: "preview:/repo/docs/spec.md",
        kind: "preview",
        title: "spec.md",
        initialMode: "preview",
        entry: {
          name: "spec.md",
          path: "/repo/docs/spec.md",
          relativePath: "docs/spec.md",
          isDirectory: false,
          size: 10,
          ext: ".md",
          mtimeMs: 1,
        },
      },
    ],
  };
  const detGroup: WorkbenchGroupSnapshot = {
    windowId: "det-1",
    projectId: "p1",
    projectRoot: "/repo",
    projectName: "repo",
    activeSessionId: "s1",
    activeTabId: "preview:/repo/docs/sub/note.md",
    revision: 1,
    tabs: [
      {
        id: "preview:/repo/docs/sub/note.md",
        kind: "preview",
        title: "note.md",
        initialMode: "preview",
        entry: {
          name: "note.md",
          path: "/repo/docs/sub/note.md",
          relativePath: "docs/sub/note.md",
          isDirectory: false,
          size: 20,
          ext: ".md",
          mtimeMs: 1,
        },
      },
    ],
  };

  const changed = reconcileHubGroupsPathChanges(
    mainGroup,
    [{ group: detGroup }],
    "/repo",
    [{ from: "/repo/docs", to: "/repo/archive" }],
    bump
  );
  assert.equal(changed, true);
  assert.equal(mainGroup.activeTabId, "preview:/repo/archive/spec.md");
  const mainTab = mainGroup.tabs[0] as Extract<(typeof mainGroup.tabs)[number], { kind: "preview" }>;
  assert.equal(mainTab.entry.relativePath, "archive/spec.md");
  assert.equal(detGroup.activeTabId, "preview:/repo/archive/sub/note.md");
  const detTab = detGroup.tabs[0] as Extract<(typeof detGroup.tabs)[number], { kind: "preview" }>;
  assert.equal(detTab.entry.path, "/repo/archive/sub/note.md");

  const deleted = removeDeletedPathFromHubGroups(
    mainGroup,
    [{ group: detGroup }],
    "/repo",
    "/repo/archive/sub",
    bump
  );
  assert.equal(deleted, true);
  assert.equal(detGroup.tabs.length, 0);
  assert.equal(mainGroup.tabs.length, 1);
});

test("P2-R1-D-P1-5: renameProjectItem and moveProjectItems reject canonical Space inbox root", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-w5-inbox-")));
  try {
    const inboxDir = join(root, SPACE_INBOX_DIR_NAME);
    const otherDir = join(root, "other");
    mkdirSync(inboxDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    await assert.rejects(() => renameProjectItem(root, inboxDir, "renamed"), /待整理文件/);
    await assert.rejects(() => moveProjectItems(root, [inboxDir], otherDir), /待整理文件/);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("P2-R1-D-P1-7: executeFindDetachedFile updates targetLine, location, and lineSeq on matched tab", () => {
  const pushed: Array<{ windowId: string; reason: string }> = [];
  const focused: string[] = [];
  let rev = 1;
  const detRecord = {
    windowId: "det-1",
    group: {
      windowId: "det-1",
      projectId: "p1",
      projectRoot: "/repo",
      projectName: "repo",
      activeSessionId: "s1",
      activeTabId: "preview:/repo/plan.md",
      revision: 1,
      tabs: [
        {
          id: "preview:/repo/plan.md",
          kind: "preview",
          title: "plan.md",
          initialMode: "preview",
          entry: {
            name: "plan.md",
            path: "/repo/plan.md",
            relativePath: "plan.md",
            isDirectory: false,
            size: 100,
            ext: ".md",
            mtimeMs: 1,
          },
        },
      ],
    },
  } as unknown as DetachedWindowRecord;
  const res = executeFindDetachedFile(
    {
      rt: {} as MainRuntime,
      mainGroup: {
        windowId: "main",
        projectId: "p1",
        projectRoot: "/repo",
        projectName: "repo",
        activeSessionId: "s1",
        activeTabId: "",
        revision: 1,
        tabs: [],
      },
      detached: new Map([["det-1", detRecord]]),
      focusOrder: ["det-1"],
      maxDetachedWindows: 4,
      bumpRevision: () => ++rev,
      storeTransferSnapshots: () => {},
      getDisplayResolver: () => ({}) as never,
      spawnDetachedWindow: () => detRecord,
      focusWindow: (id) => focused.push(id),
      buildStatePayload: () => ({}) as never,
      pushStateToWindow: (windowId, reason) => pushed.push({ windowId, reason }),
    },
    {
      projectId: "p1",
      projectRoot: "/repo",
      filePath: "/repo/plan.md",
      focusIfFound: true,
      targetLine: 42,
      location: { kind: "line", line: 42, column: 1 },
    },
    9000
  );
  assert.equal(res.found, true);
  assert.deepEqual(focused, ["det-1"]);
  const tab = detRecord.group.tabs[0] as Extract<(typeof detRecord.group.tabs)[number], { kind: "preview" }>;
  assert.equal(tab.targetLine, 42);
  assert.deepEqual(tab.location, { kind: "line", line: 42, column: 1 });
  assert.equal(tab.lineSeq, 9000);
  assert.ok(pushed.some((p) => p.windowId === "det-1" && p.reason === "open_file"));
});

test("P2-R1-D-P1-9: per-sender picked local paths stay isolated and clear on destroyed", () => {
  let onDestroyed: (() => void) | undefined;
  const senderA = {
    id: 90101,
    once: (event: "destroyed", listener: () => void) => {
      if (event === "destroyed") onDestroyed = listener;
    },
  };
  const senderB = { id: 90102 };
  recordWindowPickedLocalPaths(senderA, ["/ext/a.pdf"]);
  recordWindowPickedLocalPaths(senderB, ["/ext/b.pdf"]);
  assert.deepEqual([...getWindowPickedLocalPaths(90101)], ["/ext/a.pdf"]);
  assert.deepEqual([...getWindowPickedLocalPaths(90102)], ["/ext/b.pdf"]);
  onDestroyed?.();
  assert.deepEqual([...getWindowPickedLocalPaths(90101)], []);
  assert.deepEqual([...getWindowPickedLocalPaths(90102)], ["/ext/b.pdf"]);
});

test("P2-R1-D-P1-1: resolveCanvasDraft serializes concurrent text accepts & rebases siblings", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-w5-drafts-")));
  try {
    const draftsDir = join(root, "drafts");
    mkdirSync(draftsDir, { recursive: true });
    const file = join(root, "note.md");
    writeFileSync(file, "alpha\nbeta\n", "utf8");
    const { readEditableText } = await import("@veloom/shared/ProjectFiles.js");
    const initial = await readEditableText(file);
    const d1: CanvasDraftRecord = {
      draftId: "d1",
      projectRoot: root,
      filePath: file,
      targetId: "note.md",
      rationale: "test",
      kind: "text",
      originalText: "alpha",
      replacement: "ALPHA",
      baseRevision: initial.revision,
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    const d2: CanvasDraftRecord = {
      draftId: "d2",
      projectRoot: root,
      filePath: file,
      targetId: "note.md",
      rationale: "test",
      kind: "text",
      originalText: "beta",
      replacement: "BETA",
      baseRevision: initial.revision,
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    await writeCanvasDraft(draftsDir, d1);
    await writeCanvasDraft(draftsDir, d2);
    const rt = {
      dataDir: root,
      draftsDir,
      legacyDraftsFile: join(root, "legacy.json"),
      resolvingDrafts: new Set<string>(),
      knownDraftIds: new Set<string>(),
      db: { listProjects: () => [{ id: "p1", path: root, name: "test" }] },
      mainWindow: makeFakeWin().win,
    } as unknown as MainRuntime;

    const [r1, r2] = await Promise.all([
      resolveCanvasDraft(rt, { draftId: "d1", projectRoot: root, status: "applied" }),
      resolveCanvasDraft(rt, { draftId: "d2", projectRoot: root, status: "applied" }),
    ]);
    assert.equal(r1.ok, true, r1.ok ? "" : r1.error);
    assert.equal(r2.ok, true, r2.ok ? "" : r2.error);
    const after = await readEditableText(file);
    assert.equal(after.content, "ALPHA\nBETA\n");
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("P2-R1-D-P1-1: rebaseStagedOfficeDraft fails closed when any op cannot replay", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-w5-office-")));
  try {
    const draftsDir = join(root, "drafts");
    mkdirSync(join(draftsDir, "office"), { recursive: true });
    const docxPath = join(root, "doc.docx");
    const docBuf = await generateDocxBuffer({ title: "Title", markdown: "Hello world" });
    writeFileSync(docxPath, docBuf);
    const rev = await computeFileSha256(docxPath);
    const stagedPath = join(draftsDir, "office", "d-off.docx");
    writeFileSync(stagedPath, docBuf);
    const draft: CanvasDraftRecord = {
      draftId: "d-off",
      projectRoot: root,
      filePath: docxPath,
      targetId: "doc.docx",
      rationale: "test",
      kind: "office",
      originalText: "",
      replacement: "",
      baseRevision: rev,
      status: "pending",
      createdAt: new Date().toISOString(),
      officeMeta: {
        format: "docx",
        stagedPath,
        baseRevision: rev,
        opsSummary: "2 ops",
        diffRows: [],
        addedCount: 0,
        removedCount: 0,
        modifiedCount: 1,
        totalChanges: 1,
        truncated: false,
        tool: "veloom_edit_docx",
        ops: [
          { op: "replace_text", find: "Hello", replace: "Hi" },
          { op: "replace_text", find: "MISSING_TOKEN_XYZ", replace: "Never" },
        ],
      },
    };
    const rebased = await rebaseStagedOfficeDraft({
      draft,
      targetPath: docxPath,
      draftsDir,
      dataDir: root,
    });
    assert.equal(rebased, null);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("P2-R3-D-P1-6: suspendWatchersUnderPath releases and rebases watchers cleanly", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-w5-watch-")));
  const sub = join(root, "docs");
  const renamed = join(root, "archive");
  const f = join(sub, "a.md");
  mkdirSync(sub, { recursive: true });
  writeFileSync(f, "hi", "utf8");
  const host: FileWatcherHost = { activeFileWatcher: null };
  try {
    watchPooledProjectFile(host, f, () => {});
    assert.equal(host.fileWatchers?.size, 1);
    const handle = suspendWatchersUnderPath(host, sub);
    assert.equal(host.fileWatchers?.size, 0);
    assert.equal(host.activeFileWatcher, null);
    mkdirSync(renamed, { recursive: true });
    writeFileSync(join(renamed, "a.md"), "hi", "utf8");
    handle.rebase([{ from: sub, to: renamed }]);
    assert.equal(host.fileWatchers?.size, 1);
    assert.equal((host.activeFileWatcher as { filePath?: string } | null)?.filePath, join(renamed, "a.md"));
    const delHandle = suspendWatchersUnderPath(host, renamed);
    delHandle.discard();
    assert.equal(host.fileWatchers?.size, 0);
  } finally {
    stopAllPooledFileWatchers(host);
    void moveToSystemTrash(root).catch(() => {});
  }
});

test("P2-R3-D-P2-8: case-insensitive Windows path guards and pipe endpoint", () => {
  assert.equal(isPathInsideDir("c:\\Users\\Alice\\Docs\\a.md", "C:\\users\\alice\\docs"), true);
  assert.equal(isPathInsideDir("/tmp/Docs/a.md", "/tmp/docs"), false);
  assert.equal(isInsideOsTmpdir(join(tmpdir(), "veloom-sample", "a.txt")), true);
  const pipeA = resolveLocalCliEndpoint("C:\\Users\\Alice\\AppData\\Roaming\\Veloom", "win32");
  const pipeB = resolveLocalCliEndpoint("c:\\users\\alice\\appdata\\roaming\\veloom", "win32");
  assert.equal(pipeA, pipeB);
});
