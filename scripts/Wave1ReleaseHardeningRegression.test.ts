import { strict as assert } from "node:assert";
import { mkdirSync, symlinkSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import JSZip from "jszip";
import { inspectBackupBuffer } from "../apps/desktop/src/BackupInspect.js";
import { MAX_BACKUP_ENTRIES } from "../apps/desktop/src/BackupZipIo.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { TerminalSessionManager } from "../apps/desktop/src/ProjectTerminalManager.js";
import { isInsideAppDataDir } from "../apps/desktop/src/UserDataIsolation.js";
import {
  matchPluginCategoryKey,
  matchProviderBrandByKeywords,
} from "@veloom/shared/DisplayKeywordMatchers.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const electronStub =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={getLocale:()=>'zh-CN',getPath:()=>'/tmp',getVersion:()=>'0.2.0',on:()=>{},isReady:()=>false}," +
      "BrowserWindow={},Menu={},Tray={},ipcMain={handle:()=>{},removeHandler:()=>{}},shell={trashItem:async()=>{},openExternal:async()=>{}}," +
      "dialog={},globalShortcut={},nativeTheme={},session={defaultSession:{resolveProxy:async()=>'DIRECT'}}," +
      "safeStorage={},screen={getAllDisplays:()=>[],getPrimaryDisplay:()=>({workArea:{x:0,y:0,width:1440,height:900}}),getCursorScreenPoint:()=>({x:100,y:100})}," +
      "nativeImage={},protocol={};export class Notification { static isSupported() { return false; } }"
  );

const hook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronStub } : next(name, context);
  },
});

const { quiesceRuntimeForBackupRestore } = await import("../apps/desktop/src/BackupIpc.js");
const { isRuntimeQuiescing, setRuntimeQuiescing } = await import(
  "../apps/desktop/src/RuntimeQuiesceState.js"
);
const { assertDetachedWindowProjectRoot, assertDetachedWindowSessionScope } = await import(
  "../apps/desktop/src/SecureIpc.js"
);
const { WorkbenchWindowHub } = await import("../apps/desktop/src/WorkbenchWindowHub.js");
const { stripUnownedTerminalTabs, transferTerminalTabsOwnership } = await import(
  "../apps/desktop/src/WorkbenchWindowFactory.js"
);
hook.deregister();

test("P1-1: isInsideAppDataDir detects symlinks and non-existent nested subpaths under symlinks", (t) => {
  const root = isolatedRoot(t);

  const userDataDir = join(root, "app-data");
  const dataDir = join(userDataDir, "veloom-data");
  const externalDir = join(root, "external");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(externalDir, { recursive: true });

  const linkToAppData = join(externalDir, "SneakyLink");
  symlinkSync(userDataDir, linkToAppData, process.platform === "win32" ? "junction" : "dir");

  assert.equal(isInsideAppDataDir(dataDir, userDataDir), true);
  assert.equal(isInsideAppDataDir(dataDir, join(userDataDir, "future", "auto-backups")), true);
  assert.equal(isInsideAppDataDir(dataDir, linkToAppData), true);
  assert.equal(
    isInsideAppDataDir(dataDir, join(linkToAppData, "nonexistent-sub", "backups")),
    true,
    "Non-existent subpath inside a symlink pointing to userDataDir must be blocked"
  );
  assert.equal(
    isInsideAppDataDir(dataDir, join(externalDir, "new-user-folder", "backups")),
    false,
    "Legitimate non-existent external folder must be allowed"
  );
  assert.equal(
    isInsideAppDataDir(dataDir, join(userDataDir, "..hidden")),
    true,
    "Dot-dot prefixed child name inside userDataDir must still be detected as inside"
  );
  const danglingLink = join(externalDir, "DanglingToAppData");
  symlinkSync(join(userDataDir, "nonexistent-sub"), danglingLink);
  assert.equal(
    isInsideAppDataDir(dataDir, danglingLink),
    true,
    "Dangling symlink pointing into userDataDir must be detected as inside"
  );
});

test("P0-2: detached window project pinning and session scope checks fail closed", () => {
  const mainFrameObj = { url: pathToFileURL("/app/dist/ui/index.html").href };
  const mainWebContents = { id: 1, mainFrame: mainFrameObj };
  const fakeDetachedEvent = {
    sender: { id: 42 },
    senderFrame: { url: `${pathToFileURL("/app/dist/ui/index.html").href}#workbench` },
  } as unknown as Electron.IpcMainInvokeEvent;
  const fakeMainEvent = {
    sender: mainWebContents,
    senderFrame: mainFrameObj,
  } as unknown as Electron.IpcMainInvokeEvent;

  let detachedGroup: { projectId: string | null; projectRoot: string | null } = {
    projectId: null,
    projectRoot: null,
  };

  const fakeRt = {
    appRoot: "/app",
    mainWindow: {
      isDestroyed: () => false,
      webContents: mainWebContents,
    },
    workbenchHub: {
      resolveWindowIdForEvent: (ev: Electron.IpcMainInvokeEvent) =>
        ev === fakeDetachedEvent ? "det-test-1" : null,
      getState: () => ({ group: detachedGroup }),
    },
    db: {
      getSession: (sid: string) => {
        if (sid === "sess-proj-a") return { id: "sess-proj-a", projectId: "proj-a" };
        if (sid === "sess-proj-b") return { id: "sess-proj-b", projectId: "proj-b" };
        return null;
      },
    },
  } as unknown as MainRuntime;

  // Unbound detached window must fail closed on both projectRoot and session checks
  assert.throws(
    () => assertDetachedWindowProjectRoot(fakeRt, fakeDetachedEvent, "/tmp/proj-a"),
    /未绑定项目/
  );
  assert.throws(
    () => assertDetachedWindowSessionScope(fakeRt, fakeDetachedEvent, "sess-proj-a"),
    /未绑定项目/
  );

  // Bound to proj-a: allow proj-a, reject proj-b
  detachedGroup = { projectId: "proj-a", projectRoot: "/tmp/proj-a" };
  assert.doesNotThrow(() => assertDetachedWindowProjectRoot(fakeRt, fakeDetachedEvent, "/tmp/proj-a"));
  assert.throws(
    () => assertDetachedWindowProjectRoot(fakeRt, fakeDetachedEvent, "/tmp/proj-b"),
    /无权跨项目/
  );
  assert.doesNotThrow(() => assertDetachedWindowSessionScope(fakeRt, fakeDetachedEvent, "sess-proj-a"));
  assert.throws(
    () => assertDetachedWindowSessionScope(fakeRt, fakeDetachedEvent, "sess-proj-b"),
    /无权跨项目/
  );

  // Main window is not restricted by detached pinning
  assert.doesNotThrow(() => assertDetachedWindowProjectRoot(fakeRt, fakeMainEvent, "/tmp/proj-b"));
  assert.doesNotThrow(() => assertDetachedWindowSessionScope(fakeRt, fakeMainEvent, "sess-proj-b"));
});

test("P0-1: quiesceRuntimeForBackupRestore closes detached windows, disposes PTYs, and force-stops watchers", async () => {
  let closedDetached = 0;
  let disposedPtys = 0;
  let watcherClosed = 0;
  const rt = {
    isQuitting: false,
    db: { listProjects: () => [], listSessions: () => [] },
    activeTurns: new Map(),
    turnInboxes: new Map(),
    liveSessions: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    fileWatchers: new Map([
      [
        "/tmp/watched.md",
        {
          filePath: "/tmp/watched.md",
          refCount: 3,
          timer: null,
          watcher: {
            close: () => {
              watcherClosed += 1;
            },
          },
        },
      ],
    ]),
    workbenchHub: {
      closeAllDetachedWindows: () => {
        closedDetached += 1;
        return 1;
      },
    },
    terminalManager: {
      disposeAll: () => {
        disposedPtys += 1;
      },
    },
    goalDriver: { disposeAll: () => {} },
    sessionWorkflows: { listStatuses: () => ({}), disposeAll: () => {} },
    teamBoard: { disposeSession: () => {} },
    crossSessionGuard: { disposeSession: () => {} },
    browserBridge: { clearSession: () => {} },
  } as unknown as MainRuntime;

  setRuntimeQuiescing(rt, true);
  assert.equal(isRuntimeQuiescing(rt), true);
  await quiesceRuntimeForBackupRestore(rt);
  assert.equal(closedDetached, 1);
  assert.equal(disposedPtys, 1);
  assert.equal(watcherClosed, 1, "Multi-refcount watcher must be force-closed during backup quiesce");
  assert.equal(rt.fileWatchers.size, 0);
  setRuntimeQuiescing(rt, false);
  assert.equal(isRuntimeQuiescing(rt), false);
});

test("P1-2 & P2-2: WorkbenchWindowHub closeAllDetachedWindows keeps hub reusable and closeWindowsForProject is scoped", () => {
  const hub = new WorkbenchWindowHub({} as MainRuntime, { isHeadless: () => true });
  const entryA = {
    name: "readme.md",
    path: "/tmp/proj-a/readme.md",
    relativePath: "readme.md",
    ext: ".md",
    isDirectory: false,
    size: 120,
    mtimeMs: Date.now(),
  };
  const entryB = {
    name: "notes.md",
    path: "/tmp/proj-b/notes.md",
    relativePath: "notes.md",
    ext: ".md",
    isDirectory: false,
    size: 80,
    mtimeMs: Date.now(),
  };

  const winA = hub.openFileInDetachedWindow({
    entry: entryA,
    projectId: "proj-a",
    projectRoot: "/tmp/proj-a",
    projectName: "Project A",
  });
  const winB = hub.openFileInDetachedWindow({
    entry: entryB,
    projectId: "proj-b",
    projectRoot: "/tmp/proj-b",
    projectName: "Project B",
  });
  assert.equal(winA.ok, true);
  assert.equal(winB.ok, true);
  assert.equal(hub.listWindows().length, 3);

  assert.equal(hub.closeWindowsForProject("proj-a"), 1);
  assert.equal(hub.listWindows().length, 2);

  assert.equal(hub.closeAllDetachedWindows(), 1);
  assert.equal(hub.listWindows().length, 1);

  // Hub must remain reusable (not permanently disposed) after closeAllDetachedWindows
  const reopened = hub.openFileInDetachedWindow({
    entry: entryA,
    projectId: "proj-a",
    projectRoot: "/tmp/proj-a",
    projectName: "Project A",
  });
  assert.equal(reopened.ok, true);
  assert.equal(hub.listWindows().length, 2);
  hub.disposeAll();
});

test("P1-3: TerminalSessionManager carries ownerWindowId on data and kill-triggered exit events", async (t) => {
  const root = isolatedRoot(t);

  const seen: Array<{ type: string; id: string; ownerWindowId?: string }> = [];
  const manager = new TerminalSessionManager((event, ownerWindowId) => {
    seen.push({ type: event.type, id: event.id, ownerWindowId });
  });
  t.after(() => manager.disposeAll());

  const created = manager.create(root, 80, 24, { ownerWindowId: "det-term-owner" });
  assert.equal(manager.getOwner(created.id), "det-term-owner");
  manager.kill(created.id);

  await new Promise<void>((resolve) => {
    const deadline = Date.now() + 3000;
    const poll = () => {
      if (seen.some((e) => e.id === created.id && e.type === "exit") || Date.now() > deadline) {
        resolve();
        return;
      }
      setTimeout(poll, 25);
    };
    poll();
  });

  const exitEvent = seen.find((e) => e.id === created.id && e.type === "exit");
  assert.ok(exitEvent, "Expected terminal exit event after kill");
  assert.equal(exitEvent.ownerWindowId, "det-term-owner");
});

test("P2-1: BackupInspect rejects directory manifest.json and excessive zip entry counts", async () => {
  const dirManifestZip = new JSZip();
  dirManifestZip.folder("manifest.json");
  const dirManifestBuf = await dirManifestZip.generateAsync({ type: "nodebuffer" });
  await assert.rejects(() => inspectBackupBuffer(dirManifestBuf), /缺少有效的 manifest\.json/);

  const manyEntriesZip = new JSZip();
  manyEntriesZip.file("manifest.json", JSON.stringify({ format: "veloom-backup", formatVersion: 1 }));
  for (let i = 0; i <= MAX_BACKUP_ENTRIES; i += 1) {
    manyEntriesZip.file(`f/${i}.txt`, "");
  }
  const manyEntriesBuf = await manyEntriesZip.generateAsync({ type: "nodebuffer", compression: "STORE" });
  await assert.rejects(() => inspectBackupBuffer(manyEntriesBuf), /条目数超过安全上限/);
});

test("DisplayKeywordMatchers preserves provider brand and plugin category matching without CJK regexes", () => {
  assert.equal(matchProviderBrandByKeywords("通义千问代理"), "qwen");
  assert.equal(matchProviderBrandByKeywords("火山方舟 Ark"), "doubao");
  assert.equal(matchProviderBrandByKeywords("DeepSeek 中转"), "deepseek");
  assert.equal(matchProviderBrandByKeywords("讯飞星火"), "spark");
  assert.equal(matchPluginCategoryKey("云服务与运维"), "pc.cat.cloud");
  assert.equal(matchPluginCategoryKey("影音设计工具"), "pc.cat.design");
  assert.equal(matchPluginCategoryKey("知识库与笔记"), "pc.cat.knowledge");
  assert.equal(matchPluginCategoryKey("未知分类"), "pc.cat.other");
});

test("W5-Pass1: detached window guards fail closed on null sender and block cross-window PTY ownership takeover", () => {
  const rt = {
    mainWindow: null,
    workbenchHub: { resolveWindowIdForEvent: () => null },
  } as unknown as MainRuntime;
  const fakeEvent = { sender: {}, senderFrame: {} } as unknown as Parameters<
    typeof assertDetachedWindowProjectRoot
  >[1];
  assert.throws(() => assertDetachedWindowProjectRoot(rt, fakeEvent, "/tmp/proj"), /未授权窗口/);
  assert.throws(() => assertDetachedWindowSessionScope(rt, fakeEvent, "sess-1"), /未授权窗口/);

  const owners = new Map<string, string>([
    ["pty-main", "main"],
    ["pty-det-a", "det-a"],
  ]);
  const ptyRt = {
    terminalManager: {
      getOwner: (id: string) => owners.get(id),
      setOwner: (id: string, win: string) => owners.set(id, win),
    },
  } as unknown as MainRuntime;

  const forgedTabs = [
    { id: "term:1", kind: "terminal" as const, title: "Terminal", ptySessionId: "pty-main" },
  ];
  stripUnownedTerminalTabs(ptyRt, forgedTabs, "det-a");
  assert.equal(forgedTabs[0]!.ptySessionId, undefined, "syncDetachedGroup must strip foreign PTY ids");

  const hijackTabs = [{ id: "term:2", kind: "terminal" as const, title: "Terminal" }];
  transferTerminalTabsOwnership(ptyRt, hijackTabs, "det-a", "det-b", {
    "term:2": { kind: "terminal", ptySessionId: "pty-main" },
  });
  assert.equal(owners.get("pty-main"), "main", "det-a must not reassign main-owned PTY");

  const legitTabs = [
    { id: "term:3", kind: "terminal" as const, title: "Terminal", ptySessionId: "pty-det-a" },
  ];
  transferTerminalTabsOwnership(ptyRt, legitTabs, "det-a", "det-b");
  assert.equal(owners.get("pty-det-a"), "det-b", "det-a may transfer its own PTY");
});
