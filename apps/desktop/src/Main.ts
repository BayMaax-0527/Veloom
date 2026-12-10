import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { app, dialog, nativeTheme } from "electron";
import { ConfigStore } from "../../../packages/config-store/src/Store.js";
import { scheduleStartupProviderLaunchScan } from "./AcpProviderLaunchSync.js";
import { pruneExpiredCliScreenshots } from "./CliToolMediaStore.js";
import { installMainProcessCrashGuards } from "./CrashGuard.js";
import { VeloomDatabase } from "./Database.js";
import { startLoomAutoCadenceLoop } from "./LoomAutoCadence.js";
import { recoverLoomAtStartup } from "./LoomStartup.js";
import { registerCliAgentIpc } from "./MainIpcCliAgents.js";
import { registerCoreIpc } from "./MainIpcCore.js";
import { registerLoomSchedulesIpc } from "./MainIpcLoomSchedules.js";
import { registerPluginsIpc } from "./MainIpcPlugins.js";
import { registerWorkspaceIpc } from "./MainIpcWorkspace.js";
import { registerSettingsSystemIpc, startSettingsMaintenanceLoop } from "./SettingsSystemIpc.js";
import { createPostChatDistiller } from "./MainPromptBuilder.js";
import {
  applyPreferencesSideEffects,
  clearTurnPermissions,
  closeAllLiveSessions,
  createElectronSecretCodec,
  createMainRuntime,
  electronFetch,
  readDraftsFromDisk,
  sendEvent,
  setQuickCaptureShortcutHandler,
  showDesktopNotification,
  stopActiveFileWatcher,
  unregisterGlobalShortcuts,
} from "./MainRuntime.js";
import { runScheduledTask } from "./MainScheduledRuns.js";
import {
  createWindow,
  ensureTray,
  registerMediaProtocol,
  sendAppNavigate,
  showMainWindow,
  syncSystemIconsForCurrentAppearance,
} from "./MainWindow.js";
import { registerVeloomMediaSchemePrivileges } from "./MediaSession.js";
import { refreshRemoteMcpGrant } from "./PluginAuthWindow.js";
import {
  destroyQuickCaptureWindow,
  ensureQuickCaptureWindow,
  syncQuickCaptureWindowTheme,
  toggleQuickCaptureWindow,
} from "./QuickCaptureWindow.js";
import { QuickInboxDistiller } from "./QuickInboxDistiller.js";
import { TaskScheduler } from "./Scheduler.js";
import { createSpeechService, registerSpeechIpc } from "./SpeechIpc.js";

registerVeloomMediaSchemePrivileges();

const currentDir = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(currentDir, "../..");
const rt = createMainRuntime(appRoot);
let stopBackgroundLoops: (() => void) | undefined;
installMainProcessCrashGuards(rt);
rt.postChatDistiller = createPostChatDistiller(rt);
rt.quickInboxDistiller = new QuickInboxDistiller(rt);
rt.speechService = createSpeechService(rt);

function registerIpcHandlers(): void {
  registerCoreIpc(rt);
  registerCliAgentIpc(rt);
  registerWorkspaceIpc(rt);
  registerPluginsIpc(rt);
  registerLoomSchedulesIpc(rt);
  registerSettingsSystemIpc(rt);
  registerSpeechIpc(rt);
}

const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
else {
  app.on("second-instance", () => showMainWindow(rt));
  void app.whenReady().then(start).catch((error) => {
    console.error("Veloom 启动失败", error);
    app.exit(1);
  });
}

async function start() {
  await mkdir(rt.dataDir, { recursive: true });
  rt.db = new VeloomDatabase(rt.dbPath);
  recoverLoomAtStartup(rt.dataDir, rt.db);
  rt.configStore = new ConfigStore(
    join(rt.dataDir, "config"),
    rt.bundledPluginsDir,
    createElectronSecretCodec(),
    (grant) => refreshRemoteMcpGrant(grant, electronFetch)
  );
  rt.cachedPreferences = await rt.configStore.getAppPreferences();
  await rt.quickInboxDistiller.resume();
  setQuickCaptureShortcutHandler(() => {
    toggleQuickCaptureWindow(rt);
  });
  await applyPreferencesSideEffects(rt.cachedPreferences);
  nativeTheme.on("updated", () => {
    syncSystemIconsForCurrentAppearance(rt);
    syncQuickCaptureWindowTheme(rt);
    sendEvent(rt, {
      type: "theme_changed",
      resolvedTheme: nativeTheme.shouldUseDarkColors ? "dark" : "light",
    });
  });
  for (const d of await readDraftsFromDisk(rt)) rt.knownDraftIds.add(d.draftId);
  rt.scheduler = new TaskScheduler({
    db: rt.db,
    execute: (context) => runScheduledTask(rt, context),
    onRunUpdated: (taskId, run) => {
      sendEvent(rt, { type: "schedule_run_updated", taskId, run });
      if (
        rt.cachedPreferences.notifications.scheduleCompleted &&
        (run.status === "succeeded" || run.status === "failed")
      ) {
        const task = rt.db.getScheduledTask(taskId);
        if (task) {
          showDesktopNotification(
            run.status === "succeeded"
              ? `Veloom 定时任务完成：${task.name}`
              : `Veloom 定时任务失败：${task.name}`,
            run.status === "succeeded" ? run.summary : run.error || run.summary,
            () => sendAppNavigate(rt, { tab: "schedules", projectId: task.projectId, scheduleTaskId: task.id })
          );
        }
      }
    },
  });
  registerMediaProtocol(rt);
  registerIpcHandlers();
  createWindow(rt);
  if (process.env.VELOOM_SMOKE_TEST !== "1") {
    ensureQuickCaptureWindow(rt);
  }
  ensureTray(rt);
  syncSystemIconsForCurrentAppearance(rt);
  rt.scheduler.start();
  const stopMaintenance = startSettingsMaintenanceLoop(rt);
  const stopLoomCadence = startLoomAutoCadenceLoop(rt);
  const stopStartupProviderScan =
    process.env.VELOOM_SMOKE_TEST === "1" ? () => {} : scheduleStartupProviderLaunchScan(rt);
  if (process.env.VELOOM_SMOKE_TEST !== "1") {
    void pruneExpiredCliScreenshots({
      dataDir: rt.dataDir,
      codexHome: rt.cachedPreferences?.runtimeEnv?.customVars?.CODEX_HOME,
    }).catch(() => {});
  }
  stopBackgroundLoops = () => {
    stopStartupProviderScan();
    stopMaintenance();
    stopLoomCadence();
  };

  if (process.env.VELOOM_SMOKE_TEST === "1") {
    rt.mainWindow?.webContents.once("did-finish-load", () => {
      console.log("VELOOM_SMOKE_READY");
      setTimeout(() => {
        rt.isQuitting = true;
        app.quit();
      }, 400);
    });
  }

  app.on("activate", () => {
    showMainWindow(rt);
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", (event) => {
  if (!primaryInstance || rt.shutdownComplete) return;
  event.preventDefault();
  if (rt.shutdown) return;
  rt.isQuitting = true;
  rt.shutdown = saveBeforeQuit().then((saved) => {
    if (saved) return shutDown();
    rt.isQuitting = false;
    rt.shutdown = null;
  });
});

async function withQuitTimeout<T>(work: Promise<T>, label: string, ms = 4000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超时`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function saveBeforeQuit(): Promise<boolean> {
  const win = rt.mainWindow;
  if (!win || win.isDestroyed()) return true;
  let disabledHere = false;
  let errorMessage: string | undefined;
  try {
    const renderer = win.webContents;
    if (renderer.isDestroyed() || renderer.isCrashed() || !renderer.getURL()) return true;
    if (win.isEnabled()) {
      win.setEnabled(false);
      disabledHere = true;
    }
    const saved = await withQuitTimeout(renderer.executeJavaScript("window.veloomFlushEditorDrafts?.()"), "退出前保存更改");
    if (saved !== false) return true;
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
    console.error("退出前保存更改失败", error);
  }
  if (!win.isDestroyed()) {
    if (disabledHere) win.setEnabled(true);
    showMainWindow(rt);
    const { response } = await dialog.showMessageBox(win, {
      type: "warning",
      message: "更改尚未确认保存，是否仍要退出？",
      detail: errorMessage ?? "部分内容尚未完成保存，选择「仍要退出」可能会丢弃未确认的更改。",
      buttons: ["返回编辑", "仍要退出"],
      defaultId: 0,
      cancelId: 0,
    }).catch((error) => {
      console.error("无法显示保存提示", error);
      return { response: 0 };
    });
    if (response === 1) return true;
  }
  return false;
}

async function shutDown(): Promise<void> {
  const settle = (work: Promise<unknown>, label: string, ms?: number) =>
    withQuitTimeout(work, label, ms).catch((error) => console.error(`${label}失败`, error));
  try {
    stopBackgroundLoops?.();
    unregisterGlobalShortcuts();
    destroyQuickCaptureWindow(rt);
    rt.speechService?.dispose();
    rt.pluginAuthManager?.dispose();
    rt.cliAgentInstaller.disposeAll();
    rt.terminalManager.disposeAll();
    stopActiveFileWatcher(rt);
    if (rt.tray && !rt.tray.isDestroyed()) {
      rt.tray.destroy();
      rt.tray = null;
    }
    rt.extensionConnections.abort(new Error("应用正在退出"));
    for (const [id, controller] of rt.activeTurns) {
      controller.abort(new Error("应用正在退出"));
      clearTurnPermissions(rt, id);
    }
    for (const [reqId, pending] of Array.from(rt.pendingPermissions.entries())) {
      rt.pendingPermissions.delete(reqId);
      pending.resolve(null);
    }
    for (const [reqId, pending] of Array.from(rt.pendingElicitations.entries())) {
      rt.pendingElicitations.delete(reqId);
      pending.resolve({ action: "cancel" });
    }
    const flushLoomBeforeQuit = settle(
      Promise.all([
        rt.postChatDistiller.flushAll().catch((error) => console.error("退出前沉淀脉络失败", error)),
        rt.quickInboxDistiller.flushAll().catch((error) => console.error("退出前沉淀收集箱失败", error)),
      ]),
      "退出前沉淀脉络"
    ).finally(() => {
      rt.postChatDistiller.dispose();
      rt.quickInboxDistiller.dispose();
    });
    const stopScheduler = rt.scheduler ? settle(rt.scheduler.stop(), "停止定时任务调度器") : Promise.resolve();
    const closeSessions = settle(closeAllLiveSessions(rt), "关闭活跃引擎会话");
    const disposeAuth = settle(rt.cliAgentAuth.disposeAll(), "清理 CLI 认证子进程");
    await Promise.all([flushLoomBeforeQuit, stopScheduler, closeSessions, disposeAuth]);
  } catch (error) {
    console.error("关闭 Veloom 时发生错误", error);
  }
  await settle(rt.canvasUpdates, "等待画布更新完成", 2000);
  await rm(rt.canvasRuntimeDir, { force: true, recursive: true }).catch(() => {});
  try {
    rt.db?.close();
  } catch (error) {
    console.error("关闭数据库失败", error);
  }
  rt.shutdownComplete = true;
  app.quit();
}
