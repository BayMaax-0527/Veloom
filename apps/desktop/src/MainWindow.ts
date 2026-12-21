import { guardSurfaceNavigation, installSurfaceSandbox } from "./SurfaceSandbox.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { basename, join } from "node:path";
import { getLoomiDisplayName } from "@veloom/shared";
import { app, BrowserWindow, Menu, nativeImage, nativeTheme, session, Tray } from "electron";
import { buildHostWindowCsp } from "@veloom/shared/HtmlPreviewCsp.js";
import {
  loadNativeAppIcon,
  loadNativeTrayIcon,
  resolveSystemAppearance,
  syncDesktopSystemIcons,
} from "./AppIcons.js";
import { attachWindowResilience } from "./CrashGuard.js";
import { isAllowedGuestUrl, registerVeloomMediaProtocol } from "./MediaSession.js";
import {
  assertInsideProject,
  type MainRuntime,
  registeredRoot,
  sendEvent,
  stopActiveFileWatcher,
} from "./MainRuntime.js";
import { platformAdapter } from "./PlatformAdapter.js";
import { attachWindowStatePersistence, loadWindowState } from "./WindowState.js";

const ALLOWED_WEBVIEW_PARTITIONS = new Set(["persist:veloom-browser"]);
const hardenedWebviewPartitions = new Set<string>();
let hostSessionCspInstalled = false;

export function installHostSessionCsp(): void {
  if (hostSessionCspInstalled) return;
  hostSessionCspInstalled = true;
  const devUrl = process.env.VELOOM_DEV_URL;
  const cspHeader = buildHostWindowCsp({ devUrl });
  let devOrigin: string | null = null;
  if (devUrl) {
    try {
      devOrigin = new URL(devUrl).origin;
    } catch {
      devOrigin = null;
    }
  }
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    let matchesDevOrigin = false;
    if (devOrigin !== null) {
      try {
        matchesDevOrigin = new URL(details.url).origin === devOrigin;
      } catch {
        matchesDevOrigin = false;
      }
    }
    const isHostAsset = details.url.startsWith("file://") || matchesDevOrigin;
    if (!isHostAsset) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    const headers: Record<string, string | string[]> = { ...(details.responseHeaders ?? {}) };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "content-security-policy") delete headers[key];
    }
    headers["Content-Security-Policy"] = [cspHeader];
    callback({ responseHeaders: headers });
  });
}

function ensureHardenedGuestPartition(partitionName: string, rt: MainRuntime): void {
  if (hardenedWebviewPartitions.has(partitionName)) return;
  hardenedWebviewPartitions.add(partitionName);
  const guestSession = session.fromPartition(partitionName);
  guestSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  guestSession.setPermissionCheckHandler(() => false);
  guestSession.on("will-download", (_event, item) => {
    const id = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const rawFileName = item.getFilename() || "下载文件";
    const safeFileName =
      basename(rawFileName)
        .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_")
        .trim() || "download";
    if (typeof item.setSaveDialogOptions === "function") {
      try {
        item.setSaveDialogOptions({ defaultPath: safeFileName });
      } catch {
        // ignore if save path is already configured
      }
    }
    const emit = (state: "progressing" | "completed" | "cancelled" | "interrupted") => {
      const savePath = item.getSavePath() || undefined;
      sendEvent(rt, {
        type: "browser_download_updated",
        id,
        fileName: safeFileName,
        savePath,
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
        state,
      });
    };
    emit("progressing");
    item.on("updated", (_e, state) => {
      emit(state === "interrupted" ? "interrupted" : "progressing");
    });
    item.once("done", (_e, state) => {
      emit(state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "interrupted");
    });
  });
}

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

export function showMainWindow(rt: MainRuntime, options?: { force?: boolean }): void {
  if (rt.isQuitting && !options?.force) return;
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

function formatTrayScanTime(lastScan?: string): string | null {
  if (!lastScan) return null;
  const ms = Date.parse(lastScan);
  if (!Number.isFinite(ms)) return null;
  const mins = Math.floor(Math.max(0, Date.now() - ms) / 60_000);
  if (mins < 2) return "刚刚已整理";
  if (mins < 60) return `${mins} 分钟前已整理`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前已整理`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} 已整理`;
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
            ? "个人事项"
            : item.reasoningView.risks.length
              ? "含敏感信息的事项"
              : item.title,
        domainScope: item.domainScope === "personal" ? "personal" : "work",
      }));
    }
  } catch {
    // The rest of the tray remains available.
  }

  const totalTodos = workCount + personalCount;
  try {
    if (process.platform === "darwin" && process.env.VELOOM_SMOKE_TEST !== "1" && app.dock) {
      app.dock.setBadge(totalTodos > 0 ? (totalTodos > 99 ? "99+" : String(totalTodos)) : "");
    }
  } catch {
    // ignore dock badge error
  }
  const todoHeader =
    totalTodos > 0 ? `待跟进事项：工作 ${workCount} · 个人 ${personalCount}` : "待跟进事项：暂无待处理工作";

  const bg = rt.loomCore?.background;
  const scanNote = formatTrayScanTime(bg?.lastScan);
  const control = (op: "pause" | "resume" | "stop") => {
    void rt.loomCore
      .controlBackground(op)
      .then(() => {
        if (op === "stop" && rt.openInteractive) app.quit();
      })
      .catch(() => showMainWindow(rt));
  };
  const loomiName = getLoomiDisplayName(rt.cachedPreferences?.loomiAppearance);
  const statusLabel =
    bg?.issue ||
    [bg?.independent ? `${loomiName} 独立运行中` : `${loomiName} 随应用运行`, scanNote]
      .filter(Boolean)
      .join(" · ");
  const tools: Electron.MenuItemConstructorOptions[] =
    bg && (bg.independent || bg.running || bg.issue || scanNote)
      ? [
          { label: statusLabel, enabled: false },
          {
            label: bg.running ? "暂停自动整理一小时" : "恢复自动整理",
            enabled: bg.running || !!bg.pausedUntil,
            click: () => control(bg.running ? "pause" : "resume"),
          },
          { label: `停止 ${loomiName} 后台运行`, click: () => control("stop") },
          { type: "separator" },
        ]
      : [];
  const popupItem: Electron.MenuItemConstructorOptions[] = rt.toggleLoomiPopup
    ? [
        {
          label: `唤起 ${loomiName} 快捷小窗`,
          accelerator: rt.cachedPreferences?.globalShortcut || "Alt+Space",
          click: () => rt.toggleLoomiPopup?.(),
        },
        { type: "separator" },
      ]
    : [];
  const template: Electron.MenuItemConstructorOptions[] = rt.openInteractive
    ? [
        { label: "打开 Veloom", click: () => showMainWindow(rt) },
        {
          label: `查看 ${loomiName} 动态`,
          click: () => sendAppNavigate(rt, { tab: "loom", openBrief: true }),
        },
        { type: "separator" },
        ...tools,
        { label: "退出后台进程", click: () => app.quit() },
      ]
    : [
        ...popupItem,
        ...tools,
        { label: todoHeader, click: () => sendTrayNavigate(rt, { tab: "loom" }) },
        ...topTodos.map((t) => ({
          label: `  [${t.domainScope === "personal" ? "个人" : "工作"}] ${t.title.length > 26 ? `${t.title.slice(0, 25)}…` : t.title}`,
          click: () => sendTrayNavigate(rt, { tab: "loom", actionId: t.actionId }),
        })),
        { type: "separator" },
        {
          label: `让 ${loomiName} 立即整理`,
          click: () => sendTrayNavigate(rt, { tab: "loom", runCycle: true }),
        },
        { label: `后台定时任务（${enabledCount} 个已启用）`, enabled: false },
        { type: "separator" },
        { label: "打开 Veloom 主窗口", click: () => showMainWindow(rt) },
        {
          label: "隐藏窗口到菜单栏",
          click: () => {
            if (rt.mainWindow && !rt.mainWindow.isDestroyed()) rt.mainWindow.hide();
          },
        },
        { type: "separator" },
        {
          label: bg?.independent ? `退出 Veloom，保留 ${loomiName} 后台运行` : "退出 Veloom",
          click: () => {
            rt.isQuitting = true;
            app.quit();
          },
        },
      ];
  const menu = Menu.buildFromTemplate(template);
  rt.tray.setToolTip(
    rt.openInteractive
      ? `Veloom · ${loomiName} 后台服务${scanNote ? `（${scanNote}）` : ""}`
      : totalTodos > 0
        ? `Veloom · ${loomiName} 待跟进 ${totalTodos} 项（工作 ${workCount} / 个人 ${personalCount}）`
        : `Veloom${scanNote ? ` · ${loomiName} ${scanNote}` : `（${enabledCount} 个定时任务已启用）`}`
  );
  rt.tray.setContextMenu(menu);
}

export function ensureTray(rt: MainRuntime): void {
  if (process.env.VELOOM_SMOKE_TEST === "1") return;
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
  rt.mainWindow = new BrowserWindow({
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
    backgroundColor: "#f7f7f7",
    webPreferences: {
      preload: join(rt.appRoot, "dist", "desktop", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      navigateOnDragDrop: false,
    },
  });
  if (savedBounds.maximized) {
    rt.mainWindow.maximize();
  }
  if (rt.dataDir) {
    attachWindowStatePersistence(rt.dataDir, rt.mainWindow);
  }

  // Harden embedded <webview> guests (right-pane browser + Media Studio official portals)
  rt.mainWindow.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    const src = typeof params.src === "string" ? params.src : "about:blank";
    if (src && !isAllowedGuestUrl(src)) {
      event.preventDefault();
      return;
    }
    const requestedPartition = typeof params.partition === "string" ? params.partition : "";
    const resolvedPartition = ALLOWED_WEBVIEW_PARTITIONS.has(requestedPartition)
      ? requestedPartition
      : "persist:veloom-browser";
    ensureHardenedGuestPartition(resolvedPartition, rt);
    delete webPreferences.preload;
    Object.assign(webPreferences, {
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      plugins: false,
      navigateOnDragDrop: false,
      partition: resolvedPartition,
    });
  });

  rt.mainWindow.webContents.on("did-attach-webview", (_event, guest) => {
    guest.on("will-attach-webview", (e) => e.preventDefault());
    guest.on("will-navigate", (e, url) => {
      if (!isAllowedGuestUrl(url)) e.preventDefault();
    });
    guest.on("will-redirect", (e, url) => {
      if (!isAllowedGuestUrl(url)) e.preventDefault();
    });
    guest.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          sendEvent(rt, { type: "browser_open_url", url: parsed.href });
        }
      } catch {
        // ignore malformed popup URL
      }
      return { action: "deny" };
    });
  });

  const createdWin = rt.mainWindow;
  guardSurfaceNavigation(createdWin.webContents);
  createdWin.on("closed", () => {
    stopActiveFileWatcher(rt);
    if (rt.mainWindow === createdWin) rt.mainWindow = null;
  });
  rt.mainWindow.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      stopActiveFileWatcher(rt);
    }
  });

  rt.mainWindow.on("close", (event) => {
    if (rt.shutdown && !rt.shutdownComplete) {
      event.preventDefault();
      return;
    }
    if (rt.isQuitting || process.env.VELOOM_SMOKE_TEST === "1") return;
    event.preventDefault();
    if (rt.cachedPreferences.closeBehavior === "tray") {
      rt.mainWindow?.hide();
    } else {
      rt.isQuitting = true;
      app.quit();
    }
  });

  const devUrl = process.env.VELOOM_DEV_URL;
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
