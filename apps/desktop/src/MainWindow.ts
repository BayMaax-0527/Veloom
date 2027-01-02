import { join } from "node:path";
import { getLoomiDisplayName } from "@veloom/shared";
import { canonicalPathsEqualSync } from "@veloom/shared/WinFsHelpers.js";
import * as electronNs from "electron";
import { app, BrowserWindow, type IpcMainInvokeEvent, Menu, nativeImage, nativeTheme, Tray } from "electron";
import {
  loadNativeAppIcon,
  loadNativeTrayIcon,
  resolveSystemAppearance,
  syncDesktopSystemIcons,
} from "./AppIcons.js";
import { attachWindowResilience } from "./CrashGuard.js";
import { resolveTrustedDevUrl } from "./CrashGuardPolicy.js";
import {
  assertInsideProject,
  type MainRuntime,
  registeredRoot,
  resolvePoolEventSession,
  stopActiveFileWatcher,
} from "./MainRuntime.js";
import { syncAppAttentionBadge } from "./MainRuntimeSystem.js";
import { registerVeloomMediaProtocol } from "./MediaSession.js";
import { platformAdapter } from "./PlatformAdapter.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import {
  guardSurfaceNavigation,
  installSurfaceSandbox,
  setVeloomMediaRequestGuard,
} from "./SurfaceSandbox.js";
import { buildTrayCopy, formatTrayScanTime } from "./TrayMenuLabels.js";
import { attachHardenedWebviewHost, installHostSessionCsp } from "./WebviewHostGuard.js";
import { attachWindowStatePersistence, loadWindowState } from "./WindowState.js";

export { installHostSessionCsp };

export function createTrayIcon(appRoot: string): Electron.NativeImage {
  const loaded = loadNativeTrayIcon(nativeImage, appRoot, resolveSystemAppearance(nativeTheme));
  if (loaded) return loaded;
  // Fallback 36x36 @2x (18pt) crisp monochrome geometric V-mark template icon
  const size = 36;
  const buf = Buffer.alloc(size * size * 4, 0);
  const plot = (x: number, y: number, alpha = 255): void => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= size || iy < 0 || iy >= size) return;
    const idx = (iy * size + ix) * 4;
    buf[idx] = 0;
    buf[idx + 1] = 0;
    buf[idx + 2] = 0;
    buf[idx + 3] = Math.max(buf[idx + 3], alpha);
  };
  const drawThickLine = (x0: number, y0: number, x1: number, y1: number, radius: number): void => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2;
    for (let i = 0; i <= steps; i += 1) {
      const t = steps === 0 ? 0 : i / steps;
      const cx = x0 + (x1 - x0) * t;
      const cy = y0 + (y1 - y0) * t;
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          if (dx * dx + dy * dy <= radius * radius) {
            plot(cx + dx, cy + dy, 255);
          }
        }
      }
    }
  };
  // Outer rounded frame corners + crisp V loom strokes
  drawThickLine(7, 8, 17.5, 28, 2.2);
  drawThickLine(29, 8, 18.5, 28, 2.2);
  drawThickLine(13, 8, 18, 18, 1.3);
  drawThickLine(23, 8, 18, 18, 1.3);
  const img = nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 });
  img.setTemplateImage(true);
  return img;
}

export function syncSystemIconsForCurrentAppearance(rt: MainRuntime): void {
  syncDesktopSystemIcons({
    appRoot: rt.appRoot,
    appearance: resolveSystemAppearance(nativeTheme),
    appApi: app,
    nativeImageApi: nativeImage,
    mainWindow: rt.mainWindow,
    tray: rt.tray,
  });
}

export function headlessSmoke() {
  return (
    process.env.VELOOM_HEADLESS === "1" ||
    (process.env.VELOOM_SMOKE_TEST === "1" && process.env.VELOOM_INTERACTIVE_SMOKE !== "1")
  );
}

const hiddenForTrayWindows = new WeakMap<MainRuntime, Set<BrowserWindow>>();

function hideMainAndDetachedToTray(rt: MainRuntime): void {
  const hiddenSet = new Set<BrowserWindow>();
  for (const detachedWin of rt.workbenchHub?.getDetachedBrowserWindows?.() ?? []) {
    if (!detachedWin.isDestroyed() && detachedWin.isVisible()) {
      detachedWin.hide();
      hiddenSet.add(detachedWin);
    }
  }
  hiddenForTrayWindows.set(rt, hiddenSet);
  if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
    rt.mainWindow.hide();
  }
}

function restoreDetachedFromTray(rt: MainRuntime): void {
  const hiddenSet = hiddenForTrayWindows.get(rt);
  if (!hiddenSet) return;
  hiddenForTrayWindows.delete(rt);
  for (const win of hiddenSet) {
    if (!win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.showInactive();
    }
  }
}

export function installApplicationMenu(): void {
  if (process.env.VELOOM_SMOKE_TEST === "1") return;
  try {
    if (process.platform === "darwin") {
      // Keep standard macOS App/Edit/Window roles without binding Cmd+W so detached
      // workbench windows and integrated terminals handle tab close cleanly.
      const template: Electron.MenuItemConstructorOptions[] = [
        { role: "appMenu" },
        { role: "editMenu" },
        {
          role: "windowMenu",
          submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }],
        },
      ];
      Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    } else {
      // On Windows & Linux, removing the default Chromium menu hides the unlocalized
      // English bar and prevents Ctrl+W / Ctrl+R / Ctrl+Shift+I from hijacking tabs/terminals.
      Menu.setApplicationMenu(null);
    }
  } catch {
    // ignore in restricted/headless test harnesses
  }
}

export function showMainWindow(rt: MainRuntime, options?: { force?: boolean }): void {
  if (headlessSmoke() || (rt.isQuitting && !options?.force)) return;
  if (rt.openInteractive) {
    void rt
      .openInteractive()
      .then(() => {
        if (!rt.isQuitting || options?.force) showMainWindow(rt, options);
      })
      .catch(() => {});
    return;
  }
  if (!rt.mainWindow || rt.mainWindow.isDestroyed()) {
    if (options?.force) return;
    createWindow(rt);
    return;
  }
  if (rt.mainWindow.isMinimized()) rt.mainWindow.restore();
  rt.mainWindow.show();
  rt.mainWindow.focus();
  restoreDetachedFromTray(rt);
}

export interface AppNavigatePayload {
  tab?: "todo" | "loom" | "chat" | "schedules" | "space" | "plugins";
  settingsSection?: string;
  actionId?: string;
  cardId?: string;
  workId?: string;
  productId?: string;
  openScope?: boolean;
  projectId?: string;
  sessionId?: string;
  scheduleTaskId?: string;
  runCycle?: boolean;
  openBrief?: boolean;
  prefillPrompt?: string;
  filePath?: string;
}

export function sendAppNavigate(rt: MainRuntime, payload: AppNavigatePayload): void {
  if (rt.openInteractive) {
    void rt
      .openInteractive()
      .then(() => {
        if (!rt.isQuitting) sendAppNavigate(rt, payload);
      })
      .catch(() => {});
    return;
  }
  showMainWindow(rt);
  if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
    const dispatch = () => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:tray:navigate", payload);
    };
    if (rt.mainWindow.webContents.isLoading()) {
      rt.mainWindow.webContents.once("did-finish-load", dispatch);
    } else {
      dispatch();
    }
  }
}

function sendTrayNavigate(rt: MainRuntime, payload: AppNavigatePayload): void {
  sendAppNavigate(rt, payload);
}

export function refreshTrayMenu(rt: MainRuntime): void {
  if (!rt.tray || rt.tray.isDestroyed()) return;
  let enabledCount = 0;
  try {
    enabledCount = rt.db?.listAllEnabledScheduledTasks().length ?? 0;
  } catch {
    enabledCount = 0;
  }

  let workCount = 0;
  let personalCount = 0;
  let topTodos: Array<{ actionId: string; title: string; domainScope: "work" | "personal" }> = [];
  const bg = rt.loomCore?.background;
  const scanNote = formatTrayScanTime(bg?.lastScan);
  const loomiName = getLoomiDisplayName(rt.cachedPreferences?.loomiAppearance);
  const initialCopy = buildTrayCopy({
    loomiName,
    workCount: 0,
    personalCount: 0,
    enabledSchedulesCount: enabledCount,
    scanNote,
    independent: Boolean(bg?.independent),
    running: Boolean(bg?.running),
    issue: bg?.issue,
    openInteractive: Boolean(rt.openInteractive),
  });
  try {
    if (rt.loomCore) {
      const nowMs = Date.now();
      const openStatuses = new Set([
        "pending",
        "draft_saved",
        "plan_saved",
        "executing",
        "awaiting_review",
        "issued",
        "unknown",
      ]);
      const open = rt.loomCore.cachedActions.filter((a) => {
        if (!openStatuses.has(a.status)) return false;
        if (a.snoozedUntil && Date.parse(a.snoozedUntil) > nowMs) return false;
        return true;
      });
      for (const item of open) {
        if (item.domainScope === "personal") personalCount += 1;
        else workCount += 1;
      }
      topTodos = open.slice(0, 3).map((item) => ({
        actionId: item.actionId,
        title:
          item.domainScope === "personal"
            ? initialCopy.personalItem
            : item.reasoningView.risks.length
              ? initialCopy.sensitiveItem
              : item.title,
        domainScope: item.domainScope === "personal" ? "personal" : "work",
      }));
    }
  } catch {
    // The rest of the tray remains available.
  }

  syncAppAttentionBadge(rt);
  const copy = buildTrayCopy({
    loomiName,
    workCount,
    personalCount,
    enabledSchedulesCount: enabledCount,
    scanNote,
    independent: Boolean(bg?.independent),
    running: Boolean(bg?.running),
    issue: bg?.issue,
    openInteractive: Boolean(rt.openInteractive),
  });

  const control = (op: "pause" | "resume" | "stop") => {
    void rt.loomCore
      .controlBackground(op)
      .then(() => {
        if (op === "stop" && rt.openInteractive) app.quit();
      })
      .catch(() => showMainWindow(rt));
  };
  const tools: Electron.MenuItemConstructorOptions[] =
    bg && (bg.independent || bg.running || bg.issue || scanNote)
      ? [
          { label: copy.statusLabel, enabled: false },
          {
            label: copy.pauseOrResume,
            enabled: bg.running || !!bg.pausedUntil,
            click: () => control(bg.running ? "pause" : "resume"),
          },
          { label: copy.stopBackground, click: () => control("stop") },
          { type: "separator" },
        ]
      : [];
  const popupItem: Electron.MenuItemConstructorOptions[] = rt.toggleLoomiPopup
    ? [
        {
          label: copy.openPopup,
          accelerator:
            rt.cachedPreferences?.globalShortcut ||
            (process.platform === "darwin" ? "Alt+Space" : "CommandOrControl+Shift+Space"),
          click: () => rt.toggleLoomiPopup?.(),
        },
        { type: "separator" },
      ]
    : [];
  const template: Electron.MenuItemConstructorOptions[] = rt.openInteractive
    ? [
        { label: copy.openVeloom, click: () => showMainWindow(rt) },
        {
          label: copy.viewActivity,
          click: () => sendAppNavigate(rt, { tab: "loom", openBrief: true }),
        },
        { type: "separator" },
        ...tools,
        { label: copy.quitService, click: () => app.quit() },
      ]
    : [
        ...popupItem,
        ...tools,
        { label: copy.todoHeader, click: () => sendTrayNavigate(rt, { tab: "loom" }) },
        ...topTodos.map((item) => ({
          label: `  [${item.domainScope === "personal" ? copy.personalBadge : copy.workBadge}] ${item.title.length > 26 ? `${item.title.slice(0, 25)}…` : item.title}`,
          click: () => sendTrayNavigate(rt, { tab: "loom", actionId: item.actionId }),
        })),
        { type: "separator" },
        {
          label: copy.runNow,
          click: () => sendTrayNavigate(rt, { tab: "loom", runCycle: true }),
        },
        { label: copy.schedulesEnabled, enabled: false },
        { type: "separator" },
        { label: copy.openMainWindow, click: () => showMainWindow(rt) },
        {
          label: copy.hideToTray,
          click: () => {
            hideMainAndDetachedToTray(rt);
          },
        },
        { type: "separator" },
        {
          label: copy.quitLabel,
          click: () => {
            app.quit();
          },
        },
      ];
  const menu = Menu.buildFromTemplate(template);
  rt.tray.setToolTip(copy.tooltip);
  rt.tray.setContextMenu(menu);
}

export function ensureTray(rt: MainRuntime): void {
  if (process.env.VELOOM_SMOKE_TEST === "1" || headlessSmoke()) return;
  rt.refreshTray = () => refreshTrayMenu(rt);
  if (rt.tray && !rt.tray.isDestroyed()) {
    refreshTrayMenu(rt);
    return;
  }
  try {
    rt.tray = new Tray(createTrayIcon(rt.appRoot));
    rt.tray.on("double-click", () => showMainWindow(rt));
    refreshTrayMenu(rt);
  } catch {
    rt.tray = null;
  }
}

export function registerMediaProtocol(rt: MainRuntime): void {
  setVeloomMediaRequestGuard((rawUrl, webContentsId) => {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return false;
    }
    const mainWc = rt.mainWindow && !rt.mainWindow.isDestroyed() ? rt.mainWindow.webContents : null;
    const isMain = Boolean(mainWc && !mainWc.isDestroyed() && mainWc.id === webContentsId);
    if (url.hostname === "plugin-icon") {
      return isMain;
    }
    if (url.hostname !== "asset") {
      return false;
    }
    if (isMain) return true;
    const rawRoot = url.searchParams.get("root") ?? "";
    if (!rawRoot) return false;
    const wc = (
      electronNs as {
        webContents?: { fromId?: (id: number) => import("electron").WebContents | undefined };
      }
    ).webContents?.fromId?.(webContentsId);
    if (!wc || wc.isDestroyed()) return false;
    const winId = rt.workbenchHub?.resolveWindowIdForEvent({
      sender: wc,
      senderFrame: wc.mainFrame,
    } as IpcMainInvokeEvent);
    if (!winId) return false;
    const pinnedRoot = rt.workbenchHub?.getState(winId).group.projectRoot;
    return Boolean(pinnedRoot && canonicalPathsEqualSync(pinnedRoot, rawRoot));
  });
  installSurfaceSandbox();
  registerVeloomMediaProtocol({
    registeredRoot: (projectRoot) => registeredRoot(rt, projectRoot),
    assertInsideProject: (targetPath, projectRoot, allowMissing) =>
      assertInsideProject(rt, targetPath, projectRoot, allowMissing),
    handlePluginIcon: (request) => rt.pluginIconCache.handleProtocolRequest(request),
  });
}

export function createWindow(rt: MainRuntime): void {
  installHostSessionCsp();
  const windowIcon = platformAdapter.needsWindowIcon
    ? (loadNativeAppIcon(nativeImage, rt.appRoot, resolveSystemAppearance(nativeTheme)) ?? undefined)
    : undefined;
  const savedBounds = rt.dataDir ? loadWindowState(rt.dataDir) : { width: 1360, height: 860 };
  const hidden = headlessSmoke();
  const themePref = rt.cachedPreferences?.theme ?? "system";
  const useDarkBg =
    themePref === "dark" ? true : themePref === "light" ? false : nativeTheme.shouldUseDarkColors;
  const initialBackgroundColor = useDarkBg ? "#151517" : "#ffffff";
  rt.mainWindow = new BrowserWindow({
    show: false,
    paintWhenInitiallyHidden: true,
    focusable: !hidden,
    skipTaskbar: hidden,
    x: savedBounds.x,
    y: savedBounds.y,
    width: savedBounds.width,
    height: savedBounds.height,
    minWidth: 980,
    minHeight: 640,
    title: "Veloom",
    icon: windowIcon,
    titleBarStyle: platformAdapter.titleBarStyle,
    trafficLightPosition: platformAdapter.trafficLightPosition,
    backgroundColor: initialBackgroundColor,
    webPreferences: {
      preload: join(rt.appRoot, "dist", "desktop", "preload.cjs"),
      backgroundThrottling: !hidden,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      navigateOnDragDrop: false,
    },
  });
  let revealFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  if (!hidden) {
    let revealed = false;
    const revealWindow = () => {
      if (revealed) return;
      revealed = true;
      if (revealFallbackTimer) {
        clearTimeout(revealFallbackTimer);
        revealFallbackTimer = null;
      }
      if (!rt.mainWindow || rt.mainWindow.isDestroyed()) return;
      if (savedBounds.maximized) {
        rt.mainWindow.maximize();
      }
      rt.mainWindow.show();
    };
    rt.mainWindow.once("ready-to-show", revealWindow);
    revealFallbackTimer = setTimeout(revealWindow, 1200);
    revealFallbackTimer.unref?.();
  }
  if (rt.dataDir) {
    attachWindowStatePersistence(rt.dataDir, rt.mainWindow);
  }

  const createdWin = rt.mainWindow;
  attachHardenedWebviewHost(rt, createdWin);
  guardSurfaceNavigation(createdWin.webContents);
  createdWin.on("closed", () => {
    if (revealFallbackTimer) {
      clearTimeout(revealFallbackTimer);
      revealFallbackTimer = null;
    }
    stopActiveFileWatcher(rt);
    if (rt.isQuitting) {
      rt.terminalManager?.disposeAll();
    } else {
      rt.terminalManager?.disposeByOwner("main");
    }
    if (rt.mainWindow === createdWin) rt.mainWindow = null;
  });
  const isPopupOwnedSession = (rawSessionId: string): boolean => {
    if (typeof rt.loomCore?.isPopupLoomiSession !== "function") return false;
    const resolvedId = resolvePoolEventSession(rt, rawSessionId);
    return rt.loomCore.isPopupLoomiSession(resolvedId) || rt.loomCore.isPopupLoomiSession(rawSessionId);
  };
  rt.mainWindow.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      stopActiveFileWatcher(rt);
      if (rt.isQuitting) {
        rt.terminalManager?.disposeAll();
      } else {
        rt.terminalManager?.disposeByOwner("main");
      }
      for (const [reqId, pending] of Array.from(rt.pendingPermissions?.entries() ?? [])) {
        if (isPopupOwnedSession(pending.sessionId)) continue;
        rt.pendingPermissions.delete(reqId);
        pending.resolve(null);
      }
      for (const [reqId, pending] of Array.from(rt.pendingElicitations?.entries() ?? [])) {
        if (isPopupOwnedSession(pending.sessionId)) continue;
        rt.pendingElicitations.delete(reqId);
        pending.resolve({ action: "cancel" });
      }
    }
  });

  rt.mainWindow.on("close", (event) => {
    if (rt.shutdown && !rt.shutdownComplete) {
      event.preventDefault();
      return;
    }
    if (rt.isQuitting || process.env.VELOOM_SMOKE_TEST === "1") return;
    event.preventDefault();
    if (rt.cachedPreferences.closeBehavior === "tray" && rt.tray && !rt.tray.isDestroyed()) {
      hideMainAndDetachedToTray(rt);
    } else {
      app.quit();
    }
  });

  const devUrl = resolveTrustedDevUrl(app.isPackaged);
  const loadMainUi = () => {
    if (!rt.mainWindow || rt.mainWindow.isDestroyed()) return;
    if (devUrl) {
      void rt.mainWindow.loadURL(devUrl);
    } else {
      void rt.mainWindow.loadFile(join(rt.appRoot, "dist", "ui", "index.html"));
    }
  };
  attachWindowResilience(rt, rt.mainWindow, {
    label: "MainWindow",
    devUrl,
    allowAutoReload: true,
    reloadTarget: loadMainUi,
  });
  loadMainUi();
}
