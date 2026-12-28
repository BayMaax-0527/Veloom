import { guardSurfaceNavigation, installSurfaceSandbox } from "./SurfaceSandbox.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { join } from "node:path";
import { getLoomiDisplayName } from "@veloom/shared";
import { t } from "@veloom/shared/I18nRuntime.js";
import { app, BrowserWindow, Menu, nativeImage, nativeTheme, session, Tray } from "electron";
import { buildHostWindowCsp } from "@veloom/shared/HtmlPreviewCsp.js";
import {
  loadNativeAppIcon,
  loadNativeTrayIcon,
  resolveSystemAppearance,
  syncDesktopSystemIcons,
} from "./AppIcons.js";
import {
  ALLOWED_BROWSER_BRIDGE_PARTITION,
  GuestPopupGuard,
  sanitizeBrowserDownloadFilename,
} from "./BrowserBridgePolicy.js";
import { isBlockedBrowserSubresourceUrl } from "./BrowserDownloadGuard.js";
import { attachWindowResilience } from "./CrashGuard.js";
import { resolveTrustedDevUrl } from "./CrashGuardPolicy.js";
import {
  buildLocalHtmlPreviewPartition,
  extractActiveLocalHtmlPreviewToken,
  extractLocalHtmlPreviewToken,
  LOCAL_HTML_PREVIEW_PARTITION_PREFIX,
} from "./LocalHtmlPreviewServer.js";
import { isAllowedGuestUrl, registerVeloomMediaProtocol } from "./MediaSession.js";
import {
  assertInsideProject,
  type MainRuntime,
  registeredRoot,
  sendEvent,
  stopActiveFileWatcher,
} from "./MainRuntime.js";
import { platformAdapter } from "./PlatformAdapter.js";
import { buildTrayCopy, formatTrayScanTime } from "./TrayMenuLabels.js";
import { attachWindowStatePersistence, loadWindowState } from "./WindowState.js";

const ALLOWED_WEBVIEW_PARTITIONS = new Set(["persist:veloom-browser"]);
const LOCAL_HTML_PREVIEW_PARTITION_RE = /^veloom-html-preview-[a-f0-9]{32}$/;
const GUEST_POPUP_GESTURE_INPUT_TYPES = new Set([
  "mouseDown",
  "pointerDown",
  "touchStart",
  "keyDown",
  "rawKeyDown",
]);
const hardenedWebviewPartitions = new Set<string>();
const localPreviewSessionPartitions = new WeakMap<Electron.Session, string>();
let hostSessionCspInstalled = false;

export function installHostSessionCsp(): void {
  if (hostSessionCspInstalled) return;
  hostSessionCspInstalled = true;
  const devUrl = resolveTrustedDevUrl(app.isPackaged);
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
  const isLocalPreviewPartition = LOCAL_HTML_PREVIEW_PARTITION_RE.test(partitionName);
  const guestSession = isLocalPreviewPartition
    ? session.fromPartition(partitionName, { cache: false })
    : session.fromPartition(partitionName);
  guestSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  guestSession.setPermissionCheckHandler(() => false);
  if (isLocalPreviewPartition) {
    localPreviewSessionPartitions.set(guestSession, partitionName);
    const allowedToken = partitionName.slice(LOCAL_HTML_PREVIEW_PARTITION_PREFIX.length);
    guestSession.on("will-download", (event) => {
      event.preventDefault();
    });
    guestSession.webRequest.onBeforeRequest((details, callback) => {
      const reqUrl = details.url;
      if (
        reqUrl === "about:blank" ||
        reqUrl.startsWith("data:") ||
        reqUrl.startsWith("blob:") ||
        extractActiveLocalHtmlPreviewToken(reqUrl) === allowedToken
      ) {
        callback({ cancel: false });
        return;
      }
      callback({ cancel: true });
    });
    return;
  }
  guestSession.webRequest.onBeforeRequest((details, callback) => {
    const guestId =
      typeof details.webContentsId === "number" && details.webContentsId > 0 ? details.webContentsId : null;
    const approvedHosts =
      guestId !== null && rt.browserBridge
        ? rt.browserBridge.getApprovedPrivateHostsForGuest(guestId)
        : undefined;
    if (isBlockedBrowserSubresourceUrl(details.url, approvedHosts)) {
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  });
  guestSession.on("will-download", (_event, item, webContents) => {
    const id = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const rawFileName = item.getFilename() || t("rt.download.fallbackName");
    const safeFileName = sanitizeBrowserDownloadFilename(rawFileName);
    const guestId = webContents && !webContents.isDestroyed() ? webContents.id : null;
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
    const managedRes =
      guestId !== null && rt.browserBridge
        ? rt.browserBridge.handleManagedDownload(guestId, item)
        : { managed: false, blocked: false };
    if (managedRes.blocked) {
      emit("cancelled");
      return;
    }
    if (!managedRes.managed && typeof item.setSaveDialogOptions === "function") {
      try {
        item.setSaveDialogOptions({ defaultPath: safeFileName });
      } catch {
        // ignore if save path is already configured
      }
    }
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

export function headlessSmoke() {
  return (
    process.env.VELOOM_SMOKE_TEST === "1" &&
    (process.env.VELOOM_INTERACTIVE_SMOKE !== "1" || process.env.VELOOM_HEADLESS === "1")
  );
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

  const totalTodos = workCount + personalCount;
  try {
    if (process.platform === "darwin" && process.env.VELOOM_SMOKE_TEST !== "1" && app.dock) {
      app.dock.setBadge(totalTodos > 0 ? (totalTodos > 99 ? "99+" : String(totalTodos)) : "");
    }
  } catch {
    // ignore dock badge error
  }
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
          accelerator: rt.cachedPreferences?.globalShortcut || "Alt+Space",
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
            if (rt.mainWindow && !rt.mainWindow.isDestroyed()) rt.mainWindow.hide();
          },
        },
        { type: "separator" },
        {
          label: copy.quitLabel,
          click: () => {
            rt.isQuitting = true;
            app.quit();
          },
        },
      ];
  const menu = Menu.buildFromTemplate(template);
  rt.tray.setToolTip(copy.tooltip);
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
  const hidden = headlessSmoke();
  const themePref = rt.cachedPreferences?.theme ?? "system";
  const useDarkBg =
    themePref === "dark" ? true : themePref === "light" ? false : nativeTheme.shouldUseDarkColors;
  const initialBackgroundColor = useDarkBg ? "#151517" : "#ffffff";
  rt.mainWindow = new BrowserWindow({
    show: false,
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

  // Harden embedded <webview> guests (right-pane browser + isolated offline local HTML previews)
  const guestPopupGuard = new GuestPopupGuard();
  const activeBrowserGuests = new Set<number>();

  rt.mainWindow.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    const src = typeof params.src === "string" ? params.src : "about:blank";
    if (src && !isAllowedGuestUrl(src)) {
      event.preventDefault();
      return;
    }
    const requestedPartition = typeof params.partition === "string" ? params.partition : "";
    const previewToken = src ? extractActiveLocalHtmlPreviewToken(src) : null;
    const resolvedPartition = previewToken
      ? buildLocalHtmlPreviewPartition(previewToken)
      : ALLOWED_WEBVIEW_PARTITIONS.has(requestedPartition)
        ? requestedPartition
        : ALLOWED_BROWSER_BRIDGE_PARTITION;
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
    const browserSession = session.fromPartition(ALLOWED_BROWSER_BRIDGE_PARTITION);
    const isBrowserPartition = guest.session === browserSession;
    const guestId = guest.id;
    let previewToken: string | null = null;
    if (isBrowserPartition) {
      activeBrowserGuests.add(guestId);
      rt.browserBridge?.registerGuest(guest, ALLOWED_BROWSER_BRIDGE_PARTITION);
      const recordPhysicalGesture = (inputType?: string) => {
        if (!inputType || !GUEST_POPUP_GESTURE_INPUT_TYPES.has(inputType)) return;
        if (rt.browserBridge?.isGuestDispatchingCdpInput(guestId)) return;
        guestPopupGuard.recordUserGesture(guestId);
      };
      guest.on("input-event", (_e, inputEvent) => {
        recordPhysicalGesture((inputEvent as { type?: string } | undefined)?.type);
      });
      guest.on("before-input-event", (_e, input) => {
        recordPhysicalGesture(input?.type);
      });
      guest.once("destroyed", () => {
        activeBrowserGuests.delete(guestId);
        guestPopupGuard.clearGuest(guestId);
      });
    } else {
      const guestSession = guest.session;
      const partitionName = localPreviewSessionPartitions.get(guestSession);
      previewToken = extractActiveLocalHtmlPreviewToken(guest.getURL());
      guest.once("destroyed", () => {
        void guestSession.clearStorageData().catch(() => {});
        if (partitionName) hardenedWebviewPartitions.delete(partitionName);
      });
    }

    guest.on("will-attach-webview", (e) => e.preventDefault());
    if (isBrowserPartition) {
      guest.on("render-process-gone", () => {
        try {
          if (guest.debugger.isAttached()) guest.debugger.detach();
        } catch {
          // ignore
        }
        rt.browserBridge?.cancelControl?.();
      });
    }
    const guardGuestNav = (e: { preventDefault: () => void }, url: string) => {
      if (!isAllowedGuestUrl(url)) {
        e.preventDefault();
        return;
      }
      if (!isBrowserPartition) {
        if (url === "about:blank") return;
        const nextToken = extractActiveLocalHtmlPreviewToken(url);
        if (!previewToken && nextToken) {
          previewToken = nextToken;
          return;
        }
        if (!nextToken || nextToken !== previewToken) {
          e.preventDefault();
        }
        return;
      }
      if (extractLocalHtmlPreviewToken(url) !== null) {
        e.preventDefault();
        return;
      }
      if (rt.browserBridge) {
        const navPolicy = rt.browserBridge.checkGuestNavigationAllowed(guestId, url);
        if (!navPolicy.allowed) {
          e.preventDefault();
        }
      }
    };
    guest.on("will-navigate", guardGuestNav);
    guest.on("will-redirect", guardGuestNav);
    guest.on("will-frame-navigate", (e) => {
      if (typeof e.url === "string") guardGuestNav(e, e.url);
    });
    guest.setWindowOpenHandler(({ url }) => {
      if (!isBrowserPartition) return { action: "deny" };
      const decision = guestPopupGuard.evaluatePopup({
        guestId,
        targetUrl: url,
        sourceUrl: guest.getURL(),
        activeBrowserTabCount: activeBrowserGuests.size,
        mainWindowActive: Boolean(
          rt.mainWindow &&
            !rt.mainWindow.isDestroyed() &&
            rt.mainWindow.isVisible() &&
            rt.mainWindow.isFocused()
        ),
        guestFocused: guest.isFocused(),
        isPreviewPartition: false,
      });
      if (decision.allowed) {
        sendEvent(rt, { type: "browser_open_url", url: decision.safeUrl });
      }
      return { action: "deny" };
    });
  });

  const createdWin = rt.mainWindow;
  guardSurfaceNavigation(createdWin.webContents);
  createdWin.on("closed", () => {
    if (revealFallbackTimer) {
      clearTimeout(revealFallbackTimer);
      revealFallbackTimer = null;
    }
    stopActiveFileWatcher(rt);
    rt.terminalManager?.disposeAll();
    if (rt.mainWindow === createdWin) rt.mainWindow = null;
  });
  rt.mainWindow.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      stopActiveFileWatcher(rt);
      rt.terminalManager?.disposeAll();
      for (const [reqId, pending] of Array.from(rt.pendingPermissions?.entries() ?? [])) {
        if (pending.sessionId.startsWith("loomi:") || pending.sessionId.startsWith("loomi-scope:")) continue;
        rt.pendingPermissions.delete(reqId);
        pending.resolve(null);
      }
      for (const [reqId, pending] of Array.from(rt.pendingElicitations?.entries() ?? [])) {
        if (pending.sessionId.startsWith("loomi:") || pending.sessionId.startsWith("loomi-scope:")) continue;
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
    if (rt.cachedPreferences.closeBehavior === "tray") {
      rt.mainWindow?.hide();
    } else {
      rt.isQuitting = true;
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
