import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigStore } from "@veloom/config-store";
import { resolveLocalePreference, setActiveLocale, t } from "@veloom/shared/I18nRuntime.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { terminateAllActiveSofficeProcesses } from "@veloom/shared/SofficeRunner.js";
import { canonicalPathsEqualSync, safeRelativeInsideRoot } from "@veloom/shared/WinFsHelpers.js";
import { app, type BrowserWindow, dialog, nativeTheme, powerMonitor } from "electron";
import { scheduleStartupProviderLaunchScan } from "./AcpProviderLaunchSync.js";
import { resetAfterSystemResume, startAcpIdlePoolTimer } from "./AcpSessionPool.js";
import { createBrowserBridge, registerBrowserBridgeIpc } from "./BrowserBridgeIpc.js";
import { pruneExpiredCliScreenshots } from "./CliToolMediaStore.js";
import { installMainProcessCrashGuards } from "./CrashGuard.js";
import { quarantineCorruptedDatabase, VeloomDatabase } from "./Database.js";
import { writeStartupRecoveryNotice } from "./DatabaseSchema.js";
import {
  LocalCliSocketServer,
  parseVeloomDeepLink,
  type VeloomDeepLinkAction,
} from "./DeepLinkAndLocalCli.js";
import { DesktopLoom } from "./DesktopLoom.js";
import { LIBREOFFICE_PLUGIN_ID, syncLibreOfficePluginPreference } from "./LibreOfficeRuntime.js";
import { warmLoginShellEnvSnapshot } from "./LoginShellEnv.js";
import { registerLoomiPopup, toggleLoomiPopup } from "./LoomiPopup.js";
import { registerCliAgentIpc } from "./MainIpcCliAgents.js";
import { registerCoreIpc } from "./MainIpcCore.js";
import { registerLoomSchedulesIpc } from "./MainIpcLoomSchedules.js";
import { registerPluginsIpc } from "./MainIpcPlugins.js";
import { registerWorkspaceIpc } from "./MainIpcWorkspace.js";
import {
  applyPreferencesSideEffects,
  applyServicePreferences,
  clearTurnPermissions,
  closeAllLiveSessions,
  createElectronSecretCodec,
  createMainRuntime,
  electronFetch,
  type MainRuntime,
  readDraftsFromDisk,
  sendEvent,
  setLoomiShortcutHandler,
  showDesktopNotification,
  stopActiveFileWatcher,
  unregisterGlobalShortcuts,
} from "./MainRuntime.js";
import { runScheduledTask } from "./MainScheduledRuns.js";
import { drainAllActiveTurns, setRuntimeQuiescing } from "./MainTurnHelpers.js";
import {
  createWindow,
  ensureTray,
  headlessSmoke,
  installApplicationMenu,
  registerMediaProtocol,
  sendAppNavigate,
  showMainWindow,
  syncSystemIconsForCurrentAppearance,
} from "./MainWindow.js";
import { registerVeloomMediaSchemePrivileges } from "./MediaSession.js";
import { refreshRemoteMcpGrant } from "./PluginAuthWindow.js";
import { createPortableRuntimeService, registerPortableRuntimeIpc } from "./PortableRuntimeIpc.js";
import { TaskScheduler } from "./Scheduler.js";
import { flushCoalescedRendererEvents } from "./SecureIpcPush.js";
import {
  abortAndDrainCompactions,
  drainSettingsMaintenanceTick,
  registerSettingsSystemIpc,
  startSettingsMaintenanceLoop,
} from "./SettingsSystemIpc.js";
import { createSpeechService, registerSpeechIpc } from "./SpeechIpc.js";
import { applySqliteWalHygiene } from "./StorageHygiene.js";
import { registerSurfaceIpc } from "./SurfaceIpc.js";
import { applyDevUserDataIsolation } from "./UserDataIsolation.js";
import { flushVeloomLogger, initVeloomLogger, veloomLogger } from "./VeloomLogger.js";
import { WorkbenchWindowHub } from "./WorkbenchWindowHub.js";
import { registerWorkbenchWindowIpc } from "./WorkbenchWindowIpc.js";

registerVeloomMediaSchemePrivileges();
applyDevUserDataIsolation(app, process.argv, process.env);

const currentDir = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(currentDir, "../..");
const serviceFlag = "--veloom-loom-service";
let rt!: MainRuntime;
let stopBackgroundLoops: (() => void) | undefined;
let service = process.argv.includes(serviceFlag);
let shutdownFromOS = false;
let ready: Promise<void>;
let serviceWatch: ReturnType<typeof setInterval> | undefined;
let pendingDeepLink: VeloomDeepLinkAction | null = null;
let localCliServer: LocalCliSocketServer | null = null;
function dispatchDeepLinkAction(action: VeloomDeepLinkAction) {
  if (rt.isQuitting) return;
  if (action.type === "loomi") {
    if (action.popup && rt.toggleLoomiPopup) {
      rt.toggleLoomiPopup();
    } else {
      sendAppNavigate(rt, { tab: "loom" });
    }
    return;
  }
  if (action.type === "file") {
    const projects = rt.db?.listProjects?.() ?? [];
    const owner = projects.find(
      (p) =>
        canonicalPathsEqualSync(p.path, action.path) || safeRelativeInsideRoot(p.path, action.path) !== null
    );
    sendAppNavigate(rt, {
      tab: "space",
      filePath: action.path,
      ...(owner ? { projectId: owner.id } : {}),
    });
    return;
  }
  const projectKey = action.project;
  const projects = projectKey ? (rt.db?.listProjects?.() ?? []) : [];
  const matched = projectKey ? projects.find((p) => p.id === projectKey || p.name === projectKey) : undefined;
  sendAppNavigate(rt, {
    tab: "chat",
    ...(matched ? { projectId: matched.id } : {}),
    ...(action.type === "chat" && action.prompt ? { prefillPrompt: action.prompt } : {}),
  });
}
function handleRawDeepLink(rawUrl: string) {
  const action = parseVeloomDeepLink(rawUrl);
  if (!action) return;
  if (!ready) {
    pendingDeepLink = action;
    return;
  }
  void ready.then(() => dispatchDeepLinkAction(action)).catch(() => {});
}
function activate() {
  void ready
    .then(() => {
      if (!rt.isQuitting) showMainWindow(rt);
    })
    .catch(() => {});
}

function registerIpcHandlers(): void {
  registerCoreIpc(rt);
  registerCliAgentIpc(rt);
  registerWorkspaceIpc(rt);
  registerPluginsIpc(rt);
  registerLoomSchedulesIpc(rt);
  registerSettingsSystemIpc(rt);
  registerSpeechIpc(rt);
  registerPortableRuntimeIpc(rt);
  registerBrowserBridgeIpc(rt);
  registerWorkbenchWindowIpc(rt);
  const setPopupReply = registerSurfaceIpc(rt);
  registerLoomiPopup(rt, setPopupReply);
}

const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
else {
  if (process.platform === "win32" && typeof app.setAppUserModelId === "function") {
    app.setAppUserModelId("com.veloom.desktop");
  }
  rt = createMainRuntime(appRoot);
  installMainProcessCrashGuards(rt);
  if (app.isPackaged && process.env.VELOOM_SMOKE_TEST !== "1") {
    try {
      app.setAsDefaultProtocolClient("veloom");
    } catch {
      // ignore protocol registration errors in restricted environments
    }
  }
  app.on("open-url", (event, rawUrl) => {
    event.preventDefault();
    handleRawDeepLink(rawUrl);
  });
  app.on("second-instance", (_event, args) => {
    const deepLinkArg = args.find((arg) => typeof arg === "string" && arg.startsWith("veloom://"));
    if (deepLinkArg) {
      handleRawDeepLink(deepLinkArg);
    } else if (!args.includes(serviceFlag)) {
      activate();
    }
  });
  const coldStartDeepLink = process.argv.find(
    (arg) => typeof arg === "string" && arg.startsWith("veloom://")
  );
  if (coldStartDeepLink) {
    handleRawDeepLink(coldStartDeepLink);
  }
  ready = app.whenReady().then(start);
  void ready.catch((error) => {
    veloomLogger.error("lifecycle", "Veloom 启动失败", { error });
    app.exit(1);
  });
}

async function start() {
  if (service || headlessSmoke()) {
    app.dock?.hide();
  }
  await mkdir(rt.dataDir, { recursive: true });
  initVeloomLogger({ logsDir: join(rt.dataDir, "logs") });
  veloomLogger.info("lifecycle", "Veloom 主进程启动", { service, platform: process.platform });
  try {
    rt.db = new VeloomDatabase(rt.dbPath);
  } catch (dbErr) {
    const msg = dbErr instanceof Error ? dbErr.message : String(dbErr);
    if (/integrity|完整性|malformed|corrupt|not a database/i.test(msg)) {
      const quarantined = quarantineCorruptedDatabase(rt.dbPath);
      try {
        writeStartupRecoveryNotice(rt.dataDir, {
          kind: "db_corrupted_quarantined",
          dbPath: rt.dbPath,
          quarantinedPath: quarantined,
          backupDir: join(rt.dataDir, "backups", "migrations"),
          error: msg,
          occurredAt: new Date().toISOString(),
        });
      } catch (noticeErr) {
        veloomLogger.warn("db-integrity", "写入启动恢复提示失败", { error: noticeErr });
      }
      veloomLogger.error("db-integrity", "主库损坏，已自动隔离并重建空白库", { quarantined, error: msg });
      rt.db = new VeloomDatabase(rt.dbPath);
    } else {
      throw dbErr;
    }
  }
  rt.sessionRecovery.reconcileInterruptedSessions();
  rt.loomCore = new DesktopLoom(rt);
  rt.configStore = new ConfigStore(
    join(rt.dataDir, "config"),
    rt.bundledPluginsDir,
    createElectronSecretCodec(),
    (grant, signal) => refreshRemoteMcpGrant(grant, electronFetch, signal)
  );
  try {
    rt.cachedPreferences = await rt.configStore.getAppPreferences();
  } catch (prefErr) {
    veloomLogger.error("config", "preferences.json 损坏，已隔离并恢复默认配置", { error: prefErr });
    await rt.configStore.quarantineCorruptPreferences().catch(() => {});
    rt.cachedPreferences = await rt.configStore.getAppPreferences();
  }
  setActiveLocale(resolveLocalePreference(rt.cachedPreferences.locale, app.getLocale()));
  powerMonitor.on("shutdown", () => {
    shutdownFromOS = true;
  });
  powerMonitor.on("resume", () => {
    void resetAfterSystemResume(rt);
  });
  app.on("browser-window-created", (_event, win) => {
    win.on("session-end", () => {
      shutdownFromOS = true;
    });
  });
  if (service || headlessSmoke()) {
    app.dock?.hide();
  }
  await applyServicePreferences(rt.cachedPreferences);
  rt.openBrief = () => sendAppNavigate(rt, { tab: "todo", openBrief: true });
  rt.openLoomiTarget = (target) => sendAppNavigate(rt, { tab: "loom", ...target });
  if (service) {
    await rt.loomCore.start(true).catch((error) => veloomLogger.error("loom", "Loomi 已暂停", { error }));
    // Never bootstrap a background capability from a command line argument.
    if (!rt.loomCore.background.independent) {
      app.quit();
      return;
    }
    let entering: Promise<void> | undefined;
    rt.openInteractive = () =>
      (entering ??= (async () => {
        if (rt.isQuitting) return;
        clearInterval(serviceWatch);
        await rt.loomCore.enterForeground().catch(() => {});
        if (rt.isQuitting) return;
        await openInteractive();
        service = false;
        rt.openInteractive = undefined;
        rt.refreshTray?.();
        if (!headlessSmoke()) {
          await app.dock?.show();
        }
      })().catch((error) => {
        veloomLogger.error("lifecycle", "打开 Veloom 失败", { error });
        app.quit();
        throw error;
      }));
    ensureTray(rt);
    if (process.env.VELOOM_SMOKE_TEST === "1") console.log("VELOOM_SERVICE_READY");
    else if (!rt.tray) {
      app.quit();
      return;
    }
    serviceWatch = setInterval(() => {
      if (!rt.loomCore.background.independent && !rt.isQuitting && !entering) app.quit();
    }, 5000).unref();
  } else {
    const loomStartPromise = rt.loomCore
      .start(false)
      .catch((error) => veloomLogger.error("loom", "Loomi 已暂停", { error }));
    await openInteractive(loomStartPromise);
  }
  app.on("activate", activate);
}

async function openInteractive(loomStartPromise?: Promise<unknown>) {
  rt.speechService = createSpeechService(rt);
  rt.portableRuntimeService = createPortableRuntimeService(rt, loomStartPromise);
  rt.browserBridge = createBrowserBridge(rt);
  rt.workbenchHub = new WorkbenchWindowHub(rt, {
    focusMainWindow: () => showMainWindow(rt),
  });
  rt.toggleLoomiPopup = () => toggleLoomiPopup(rt);
  setLoomiShortcutHandler(() => {
    toggleLoomiPopup(rt);
  });
  await applyPreferencesSideEffects(rt.cachedPreferences, false);
  await rt.configStore
    .listPlugins()
    .then((plugins) => {
      syncLibreOfficePluginPreference(plugins.find((p) => p.id === LIBREOFFICE_PLUGIN_ID));
    })
    .catch(() => {});
  nativeTheme.on("updated", () => {
    syncSystemIconsForCurrentAppearance(rt);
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
        (run.status === "succeeded" || run.status === "failed" || run.status === "partial")
      ) {
        const task = rt.db.getScheduledTask(taskId);
        if (task) {
          showDesktopNotification(
            run.status === "partial"
              ? t("rt.notif.schedulePartial", { name: task.name })
              : run.status === "succeeded"
                ? t("rt.notif.scheduleSucceeded", { name: task.name })
                : t("rt.notif.scheduleFailed", { name: task.name }),
            run.status === "succeeded" ? run.summary : run.error || run.summary,
            () =>
              sendAppNavigate(rt, { tab: "schedules", projectId: task.projectId, scheduleTaskId: task.id })
          );
        }
      }
    },
  });
  registerMediaProtocol(rt);
  registerIpcHandlers();
  installApplicationMenu();
  createWindow(rt);
  let smokeCspViolations = 0;
  let smokeLoadPromise: Promise<void> | null = null;
  if (process.env.VELOOM_SMOKE_TEST === "1" && rt.mainWindow && !rt.mainWindow.isDestroyed()) {
    const wc = rt.mainWindow.webContents;
    wc.on("console-message", (event) => {
      if (
        typeof event.message === "string" &&
        event.message.includes("Refused to") &&
        event.message.includes("Content Security Policy")
      ) {
        smokeCspViolations++;
      }
    });
    smokeLoadPromise = wc.isLoading()
      ? new Promise<void>((resolve) => wc.once("did-finish-load", () => resolve()))
      : Promise.resolve();
  }
  if (loomStartPromise) await loomStartPromise;
  if (pendingDeepLink) {
    const action = pendingDeepLink;
    pendingDeepLink = null;
    dispatchDeepLinkAction(action);
  }
  if (process.env.VELOOM_ENABLE_LOCAL_CLI === "1" && process.env.VELOOM_SMOKE_TEST !== "1") {
    localCliServer = new LocalCliSocketServer({
      dataDir: rt.dataDir,
      onDeepLink: dispatchDeepLinkAction,
      getStatus: () => ({ ok: true, version: app.getVersion(), service }),
    });
    void localCliServer.start().catch((error) => {
      veloomLogger.warn("lifecycle", "启动本地 CLI 套接字失败", { error });
      localCliServer = null;
    });
  }
  await applyPreferencesSideEffects(rt.cachedPreferences, true);
  ensureTray(rt);
  syncSystemIconsForCurrentAppearance(rt);
  rt.scheduler.start();
  const stopMaintenance = startSettingsMaintenanceLoop(rt);
  const stopStartupProviderScan =
    process.env.VELOOM_SMOKE_TEST === "1" ? () => {} : scheduleStartupProviderLaunchScan(rt);
  if (process.env.VELOOM_SMOKE_TEST !== "1") {
    void warmLoginShellEnvSnapshot().catch(() => {});
    void pruneExpiredCliScreenshots({
      dataDir: rt.dataDir,
      codexHome: rt.cachedPreferences?.runtimeEnv?.customVars?.CODEX_HOME,
    }).catch(() => {});
    void rt.jobRegistry?.sweepStaleSpillFiles().catch(() => {});
  }
  const stopAcpIdlePool = process.env.VELOOM_SMOKE_TEST === "1" ? () => {} : startAcpIdlePoolTimer(rt);
  stopBackgroundLoops = () => {
    stopStartupProviderScan();
    stopMaintenance();
    stopAcpIdlePool();
  };

  if (process.env.VELOOM_SMOKE_TEST === "1") {
    void (smokeLoadPromise ?? Promise.resolve())
      .then(async () => {
        if (process.env.VELOOM_SMOKE_DEEP === "1" && rt.mainWindow && !rt.mainWindow.isDestroyed()) {
          const probe = await rt.mainWindow.webContents.executeJavaScript(
            `(async () => {
              let cspEvents = 0;
              window.addEventListener("securitypolicyviolation", () => { cspEvents++; });
              const deadline = Date.now() + 3500;
              let rootChildren = 0;
              while (Date.now() < deadline) {
                const el = document.getElementById("root");
                rootChildren = el ? el.childElementCount : 0;
                if (rootChildren > 0) break;
                await new Promise((r) => setTimeout(r, 40));
              }
              const sandboxIsolated =
                typeof window.require === "undefined" &&
                typeof window.process === "undefined" &&
                typeof window.veloom === "object" &&
                window.veloom !== null;
              const projects = await window.veloom.projects.list();
              const prefs = await window.veloom.settings.getPreferences();
              const budget = await window.veloom.settings.getBudgetStatus();
              const lite = window.veloom.loom2.core.lite;
              const created = await lite({op:"create",requestId:"smoke",title:"核对采购表"});
              const manual = created.work.find(w => w.title==="核对采购表");
              await lite({op:"update",workId:manual.id,revision:manual.revision,progress:"done"});
              const updated = await lite({op:"view"});
              const ipcAgentOk = updated.work.some(w => w.id === manual.id && w.progress==="done" && w.revision===manual.revision+1);
              const appFrame = document.createElement("iframe");
              appFrame.sandbox="allow-scripts";
              appFrame.hidden=true;
              const appReply=new Promise(resolve=>{
                const listener=event=>{
                  if(event.source!==appFrame.contentWindow || event.data?.type!=="surface_probe")return;
                  window.removeEventListener("message",listener);
                  resolve(event.origin==="null" && event.data.ok===true);
                };
                window.addEventListener("message",listener);
                setTimeout(()=>resolve(false),3500);
              });
              appFrame.src=await window.veloom.surface.app('<script>let isolated=false;try{void parent.document}catch{isolated=true}let noStorage=false;try{void localStorage}catch{noStorage=true}parent.postMessage({type:"surface_probe",ok:isolated&&noStorage&&!window.veloom&&!window.require&&!!window.veloomApp},"*")</script>');
              document.body.append(appFrame);
              const appIsolated=await appReply;
              appFrame.remove();
              const rawFrame = document.createElement("iframe");
              rawFrame.sandbox="allow-scripts allow-forms";
              rawFrame.hidden=true;
              const rawReply=new Promise(resolve=>{
                const listener=event=>{
                  if(event.source!==rawFrame.contentWindow || event.data?.type!=="raw_html_probe")return;
                  window.removeEventListener("message",listener);
                  resolve(event.origin==="null" && event.data.ok===true);
                };
                window.addEventListener("message",listener);
                setTimeout(()=>resolve(false),3500);
              });
              rawFrame.src=await window.veloom.surface.app('<!doctype html><html><body><button id="b" onclick="window.__hit=true">go</button><script>document.getElementById("b").click();parent.postMessage({type:"raw_html_probe",ok:window.__hit===true&&!window.veloomApp&&!window.veloom},"*")</script></body></html>',{mode:"raw"});
              document.body.append(rawFrame);
              const rawHtmlInteractive=await rawReply;
              rawFrame.remove();
              const segProbe = document.createElement("button");
              segProbe.className = "vl-segmented-tab";
              segProbe.textContent = "Probe";
              segProbe.style.cssText = "position:fixed;left:-9999px;visibility:hidden;pointer-events:none;";
              const tileProbe = document.createElement("button");
              tileProbe.className = "rp-guide-tile";
              tileProbe.textContent = "Tile";
              tileProbe.style.cssText = "position:fixed;left:-9999px;visibility:hidden;pointer-events:none;";
              const switchProbe = document.createElement("button");
              switchProbe.className = "vl-switch";
              switchProbe.style.cssText = "position:fixed;left:-9999px;visibility:hidden;pointer-events:none;";
              document.body.append(segProbe, tileProbe, switchProbe);
              const segStyle = window.getComputedStyle(segProbe);
              const tileStyle = window.getComputedStyle(tileProbe);
              const switchStyle = window.getComputedStyle(switchProbe);
              const segmentedTabPaddingLeft = parseFloat(segStyle.paddingLeft) || 0;
              const guideTilePaddingLeft = parseFloat(tileStyle.paddingLeft) || 0;
              const guideTileBg = tileStyle.backgroundColor;
              const switchBg = switchStyle.backgroundColor;
              segProbe.remove();
              tileProbe.remove();
              switchProbe.remove();
              let firstLayerOrder = [];
              for (const sheet of Array.from(document.styleSheets)) {
                try {
                  for (const rule of Array.from(sheet.cssRules)) {
                    if (rule instanceof CSSLayerStatementRule && rule.nameList.length > 0) {
                      firstLayerOrder = Array.from(rule.nameList);
                      break;
                    }
                  }
                } catch {}
                if (firstLayerOrder.length > 0) break;
              }
              const cssCascadeValid =
                firstLayerOrder.join(",") === "tokens,base,vendor,components,themes,overrides" &&
                segmentedTabPaddingLeft >= 8 &&
                guideTilePaddingLeft >= 12 &&
                guideTileBg !== "rgba(0, 0, 0, 0)" &&
                guideTileBg !== "transparent" &&
                switchBg !== "rgba(0, 0, 0, 0)" &&
                switchBg !== "transparent";
              return {
                rootMounted: rootChildren > 0,
                rootChildren,
                sandboxIsolated,appIsolated,rawHtmlInteractive,
                ipcProjectsOk: Array.isArray(projects),ipcAgentOk,
                ipcPreferencesOk: Boolean(prefs && typeof prefs.theme === "string"),
                ipcBudgetOk: Boolean(budget && typeof budget.dailyExceeded === "boolean"),
                cssCascadeValid,
                cssCascadeMetrics: {
                  firstLayerOrder,
                  segmentedTabPaddingLeft,
                  guideTilePaddingLeft,
                  guideTileBg,
                  switchBg,
                },
                rendererCspEvents: cspEvents,
              };
            })()`,
            true
          );
          console.log(
            `VELOOM_SMOKE_PROBE:${JSON.stringify({
              ...probe,
              cspViolations: smokeCspViolations + Number(probe?.rendererCspEvents ?? 0),
            })}`
          );
        }
        console.log("VELOOM_SMOKE_READY");
        if (
          process.env.VELOOM_INTERACTIVE_SMOKE === "1" &&
          process.argv.some((arg) => arg.startsWith("--user-data-dir="))
        ) {
          return;
        }
        setTimeout(() => {
          rt.isQuitting = true;
          app.quit();
        }, 400);
      })
      .catch((error) => {
        console.error("VELOOM_SMOKE_START_FAILED", error);
        rt.isQuitting = true;
        app.exit(1);
      });
  }
}

app.on("window-all-closed", () => {
  if (!service && process.platform !== "darwin") app.quit();
});

app.on("before-quit", (event) => {
  if (!primaryInstance || !rt || rt.shutdownComplete) return;
  event.preventDefault();
  if (rt.shutdown) return;
  rt.quittingPromptActive = true;
  rt.shutdown = saveBeforeQuit()
    .finally(() => {
      rt.quittingPromptActive = false;
    })
    .then((saved) => {
      if (saved) {
        rt.isQuitting = true;
        return shutDown();
      }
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

async function flushWindowDraftsBeforeQuit(
  win: BrowserWindow
): Promise<{ ok: boolean; errorMessage?: string }> {
  if (win.isDestroyed()) return { ok: true };
  const renderer = win.webContents;
  if (renderer.isDestroyed() || renderer.isCrashed() || !renderer.getURL()) return { ok: true };
  try {
    const saved = await withQuitTimeout(
      renderer.executeJavaScript("window.veloomFlushEditorDrafts?.()"),
      "退出前保存更改"
    );
    return { ok: saved !== false };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    veloomLogger.error("lifecycle", "退出前保存更改失败", { error });
    return { ok: false, errorMessage };
  }
}

async function saveBeforeQuit(): Promise<boolean> {
  const targetWindows: BrowserWindow[] = [];
  if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
    targetWindows.push(rt.mainWindow);
  }
  for (const detachedWin of rt.workbenchHub?.getDetachedBrowserWindows() ?? []) {
    if (!detachedWin.isDestroyed()) {
      targetWindows.push(detachedWin);
    }
  }
  if (targetWindows.length === 0) return true;

  const disabledWindows: BrowserWindow[] = [];
  for (const win of targetWindows) {
    if (!win.isDestroyed() && win.isEnabled()) {
      win.setEnabled(false);
      disabledWindows.push(win);
    }
  }

  let firstFailedWin: BrowserWindow | null = null;
  const errorMessages: string[] = [];
  for (const win of targetWindows) {
    const result = await flushWindowDraftsBeforeQuit(win);
    if (!result.ok) {
      if (!firstFailedWin) firstFailedWin = win;
      if (result.errorMessage) errorMessages.push(result.errorMessage);
    }
  }
  const activeTurnCount = rt.activeTurns?.size ?? 0;
  const pendingApprovalCount = (rt.pendingPermissions?.size ?? 0) + (rt.pendingElicitations?.size ?? 0);
  const hasActiveWork =
    !shutdownFromOS &&
    !headlessSmoke() &&
    process.env.VELOOM_SMOKE_TEST !== "1" &&
    (activeTurnCount > 0 || pendingApprovalCount > 0);
  if (!firstFailedWin && !hasActiveWork) return true;

  for (const win of disabledWindows) {
    if (!win.isDestroyed()) win.setEnabled(true);
  }

  const targetDialogWin = firstFailedWin ?? rt.mainWindow;
  if (targetDialogWin === rt.mainWindow) {
    showMainWindow(rt, { force: true });
  } else if (targetDialogWin && !headlessSmoke() && !targetDialogWin.isDestroyed()) {
    if (targetDialogWin.isMinimized()) targetDialogWin.restore();
    targetDialogWin.show();
    targetDialogWin.focus();
  }

  const dialogParent =
    targetDialogWin && !targetDialogWin.isDestroyed()
      ? targetDialogWin
      : rt.mainWindow && !rt.mainWindow.isDestroyed()
        ? rt.mainWindow
        : null;
  if (dialogParent) {
    const detailParts: string[] = [];
    if (errorMessages.length > 0) detailParts.push(errorMessages.join("\n"));
    else if (firstFailedWin) detailParts.push(t("quit.unsavedDetail"));
    if (hasActiveWork) {
      detailParts.push(
        `当前仍有 ${activeTurnCount} 个进行中的对话任务、${pendingApprovalCount} 个待处理审批，强制退出将中止它们。`
      );
    }
    const { response } = await dialog
      .showMessageBox(dialogParent, {
        type: "warning",
        message: t("quit.unsavedTitle"),
        detail: detailParts.join("\n\n") || t("quit.unsavedDetail"),
        buttons: [t("quit.backToEdit"), t("quit.quitAnyway")],
        defaultId: 0,
        cancelId: 0,
      })
      .catch((error) => {
        veloomLogger.error("lifecycle", "无法显示保存提示", { error });
        return { response: 0 };
      });
    if (response === 1) return true;
  }
  return false;
}

async function shutDown(): Promise<void> {
  clearInterval(serviceWatch);
  const continueAfterQuit = !service && !!rt.loomCore?.background.independent;
  const settle = (work: Promise<unknown>, label: string, ms?: number) =>
    withQuitTimeout(work, label, ms).catch((error) =>
      veloomLogger.error("lifecycle", `${label}失败`, { error })
    );
  try {
    stopBackgroundLoops?.();
    setRuntimeQuiescing(rt, true);
    flushCoalescedRendererEvents();
    unregisterGlobalShortcuts();
    rt.loomiPopup?.destroy();
    rt.workbenchHub?.disposeAll();
    rt.speechService?.dispose();
    rt.portableRuntimeService?.dispose();
    rt.browserBridge?.dispose();
    rt.abortAutoUpdater?.();
    rt.pluginAuthManager?.dispose();
    rt.cliAgentInstaller.disposeAll();
    rt.terminalManager.disposeAll();
    rt.sessionWorkflows?.disposeAll();
    const disposeJobs = rt.jobRegistry
      ? settle(rt.jobRegistry.disposeAll(), "清理后台任务溢出日志")
      : Promise.resolve();
    const disposeSidechats = rt.sidechatService
      ? settle(rt.sidechatService.disposeAll(), "关闭侧边问答 ACP 会话")
      : Promise.resolve();
    // Flush persisted subagent/team state BEFORE disposing subagents so clean quit
    // keeps completed/interrupted summaries instead of overwriting with an empty list.
    if (rt.flushAgentRuntimeState) {
      await settle(rt.flushAgentRuntimeState(), "刷新子代理与协作看板持久化状态", 2000);
    }
    const disposeSubagents = rt.subagents
      ? settle(rt.subagents.disposeAll(), "关闭子代理 ACP 会话")
      : Promise.resolve();
    rt.goalDriver?.disposeAll();
    stopActiveFileWatcher(rt, { force: true });
    if (rt.tray && !rt.tray.isDestroyed()) {
      rt.tray.destroy();
      rt.tray = null;
    }
    rt.extensionConnections.abort(new Error("应用正在退出"));
    for (const [id, controller] of rt.activeTurns) {
      controller.abort(new Error("应用正在退出"));
      clearTurnPermissions(rt, id, { includeLifecycleOwned: true });
      rt.sessionRecovery?.clearTurnRunning(id);
    }
    for (const [reqId, pending] of Array.from(rt.pendingPermissions.entries())) {
      rt.pendingPermissions.delete(reqId);
      pending.resolve(null);
    }
    for (const [reqId, pending] of Array.from(rt.pendingElicitations.entries())) {
      rt.pendingElicitations.delete(reqId);
      pending.resolve({ action: "cancel" });
    }
    const closeMatterStore = rt.loomCore && settle(rt.loomCore.close(), "关闭脉络数据库", 6500);
    const stopScheduler = rt.scheduler
      ? settle(rt.scheduler.stop(), "停止定时任务调度器")
      : Promise.resolve();
    const closeSessions = settle(closeAllLiveSessions(rt), "关闭活跃引擎会话");
    const drainTurns = settle(drainAllActiveTurns(rt, 4000), "等待进行中的对话轮次安全退栈", 4500);
    const drainCompactions = settle(abortAndDrainCompactions(rt, 3000), "等待上下文压缩安全停止", 3500);
    const drainMaintenance = settle(drainSettingsMaintenanceTick(rt, 2500), "等待后台维护任务安全结束", 3000);
    const disposePools = settle(
      Promise.all([
        import("./SessionMcpPool.js").then((m) => m.disposeAllSessionMcpPools()),
        import("./LocalHtmlPreviewServer.js").then((m) => m.closeLocalHtmlPreviewServer()),
        import("./WorkspaceCatalogDb.js").then((m) => m.closeAllWorkspaceCatalogDbs()),
        terminateAllActiveSofficeProcesses(),
      ]),
      "关闭会话 MCP 连接池、本地预览、工作区目录索引与 Office 转换进程"
    );
    const closeCuaBridge = settle(
      Promise.all([
        import("./ComputerUseApprovalBridge.js").then((m) => m.closeComputerUseApprovalBridge(rt)),
        import("./ComputerUseNativeMacHelper.js").then((m) => {
          m.closeDshNativeMacPermissionGuide();
          m.closeDshNativeMacMonitorClient();
        }),
      ]),
      "关闭桌面操控审批桥"
    );
    const disposeAuth = settle(rt.cliAgentAuth.disposeAll(), "清理 CLI 认证子进程");
    const activeCliServer = localCliServer;
    localCliServer = null;
    const stopLocalCli = activeCliServer
      ? settle(activeCliServer.stop(), "关闭本地 CLI 套接字")
      : Promise.resolve();
    await Promise.all([
      closeMatterStore,
      stopScheduler,
      closeSessions,
      drainTurns,
      drainCompactions,
      drainMaintenance,
      disposeJobs,
      disposeSidechats,
      disposeSubagents,
      disposePools,
      closeCuaBridge,
      disposeAuth,
      stopLocalCli,
    ]);
  } catch (error) {
    veloomLogger.error("lifecycle", "关闭 Veloom 时发生错误", { error });
  }
  await settle(rt.canvasUpdates, "等待画布更新完成", 2000);
  await moveToSystemTrash(rt.canvasRuntimeDir).catch(() => {});
  for (const id of rt.activeTurns.keys()) {
    rt.sessionRecovery?.clearTurnRunning(id);
  }
  try {
    if (rt.db) applySqliteWalHygiene(rt.db.getRawDatabase(), "TRUNCATE");
    rt.db?.close();
  } catch (error) {
    veloomLogger.error("lifecycle", "关闭数据库失败", { error });
  }
  veloomLogger.info("lifecycle", "Veloom 主进程完成清理并退出", { continueAfterQuit, shutdownFromOS });
  await settle(flushVeloomLogger(), "刷新运行日志", 1500);
  if (rt.restartRequested && !shutdownFromOS) {
    const root = app.getPath("userData");
    const dataArgs = process.argv.some((a) => a.startsWith("--user-data-dir="))
      ? ["--user-data-dir=" + root]
      : [];
    const args = [...(app.isPackaged ? [] : [appRoot]), ...dataArgs];
    try {
      app.relaunch({ args });
    } catch (err) {
      veloomLogger.error("lifecycle", "无法重启 Veloom", { error: err });
    }
  } else if (continueAfterQuit && !shutdownFromOS) {
    // Preserve the data root, never forward inspector ports, URLs, user commands or development flags.
    const root = app.getPath("userData");
    const dataArgs = process.argv.some((a) => a.startsWith("--user-data-dir="))
      ? ["--user-data-dir=" + root]
      : [];
    if (
      process.env.VELOOM_SMOKE_TEST === "1" &&
      dataArgs.length &&
      process.argv.includes("--use-mock-keychain")
    )
      dataArgs.push("--use-mock-keychain");
    const args = [...(app.isPackaged ? [] : [appRoot]), ...dataArgs, serviceFlag];
    try {
      app.relaunch({ args });
    } catch {
      veloomLogger.error("loom", "无法启动独立脉络服务，重新打开 Veloom 后可继续");
    }
  }
  rt.shutdownComplete = true;
  app.quit();
}
