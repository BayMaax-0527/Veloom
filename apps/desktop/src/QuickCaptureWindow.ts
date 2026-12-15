import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { join } from "node:path";
import { BrowserWindow, nativeTheme, screen } from "electron";
import type { QuickInboxWindowContext } from "../../../packages/shared/src/Types.js";
import { attachWindowResilience } from "./CrashGuard.js";
import type { MainRuntime } from "./MainRuntime.js";
import { QUICK_CAPTURE_SHADOW_PADDING, computeQuickCaptureWindowPosition } from "./QuickCapturePosition.js";

const SHADOW_PAD_X = QUICK_CAPTURE_SHADOW_PADDING.left;
const SHADOW_PAD_Y = QUICK_CAPTURE_SHADOW_PADDING.top + QUICK_CAPTURE_SHADOW_PADDING.bottom;
const FLOAT_WIDTH = 620 + SHADOW_PAD_X + QUICK_CAPTURE_SHADOW_PADDING.right;
const FLOAT_DEFAULT_HEIGHT = 204 + SHADOW_PAD_Y;
const FLOAT_MIN_HEIGHT = 152 + SHADOW_PAD_Y;
const FLOAT_MAX_HEIGHT = 480 + SHADOW_PAD_Y;

function resolveEffectiveTheme(rt: MainRuntime): "light" | "dark" {
  const pref = rt.cachedPreferences.theme;
  if (pref === "light" || pref === "dark") return pref;
  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

export async function buildQuickInboxWindowContext(
  rt: MainRuntime,
  preferredProjectId?: string | null
): Promise<QuickInboxWindowContext> {
  const projects = (rt.db?.listProjects() ?? []).map((p) => ({ id: p.id, name: p.name, path: p.path }));
  const validPreferred =
    preferredProjectId && projects.some((p) => p.id === preferredProjectId) ? preferredProjectId : null;
  const activeProjectId =
    validPreferred ??
    (rt.activeProjectId && projects.some((p) => p.id === rt.activeProjectId) ? rt.activeProjectId : null) ??
    projects[0]?.id ??
    null;
  const activeWorkspace = projects.find((p) => p.id === activeProjectId) ?? null;
  return {
    projects,
    activeProjectId,
    activeWorkspaceName: activeWorkspace?.name ?? null,
    activeWorkspacePath: activeWorkspace?.path ?? null,
    activeEngineLabel: rt.cachedPreferences.loomBackgroundProviderId
      ? (rt.cachedPreferences.loomBackgroundModelId ?? null)
      : (rt.cachedPreferences.defaultModelId ?? null),
    theme: resolveEffectiveTheme(rt),
  };
}

function positionQuickCaptureWindow(rt: MainRuntime, win: BrowserWindow): void {
  const mainWin = rt.mainWindow;
  const hasVisibleMain = Boolean(
    mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized()
  );
  const mainWindowBounds = hasVisibleMain && mainWin ? mainWin.getBounds() : null;
  const display = mainWindowBounds
    ? screen.getDisplayMatching(mainWindowBounds)
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const bounds = win.getBounds();
  const { x, y } = computeQuickCaptureWindowPosition({
    mainWindowBounds,
    floatSize: { width: bounds.width, height: bounds.height },
    workArea: display.workArea,
  });
  win.setPosition(x, y, false);
}

function pushContextToWindow(rt: MainRuntime, win: BrowserWindow, preferredProjectId?: string | null): void {
  void buildQuickInboxWindowContext(rt, preferredProjectId).then((ctx) => {
    sendTypedRendererEvent(win, "veloom:quickInbox:context", ctx);
  });
}

export function ensureQuickCaptureWindow(rt: MainRuntime): BrowserWindow {
  if (rt.quickCaptureWindow && !rt.quickCaptureWindow.isDestroyed()) {
    return rt.quickCaptureWindow;
  }

  const win = new BrowserWindow({
    width: FLOAT_WIDTH,
    height: FLOAT_DEFAULT_HEIGHT,
    minWidth: FLOAT_WIDTH,
    maxWidth: FLOAT_WIDTH,
    minHeight: FLOAT_MIN_HEIGHT,
    maxHeight: FLOAT_MAX_HEIGHT,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: join(rt.appRoot, "dist", "desktop", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      navigateOnDragDrop: false,
    },
  });

  if (process.platform === "darwin") {
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }

  win.on("blur", () => {
    if (rt.quickCaptureKeepOpen) return;
    if (!win.isDestroyed() && win.isVisible()) {
      win.hide();
    }
  });

  win.on("close", (event) => {
    if (rt.isQuitting || rt.shutdown) return;
    event.preventDefault();
    win.hide();
  });

  win.webContents.on("did-finish-load", () => {
    pushContextToWindow(rt, win);
  });

  const devUrl = process.env.VELOOM_DEV_URL;
  const loadQuickCaptureUi = () => {
    if (win.isDestroyed()) return;
    if (devUrl) {
      const cleanBase = devUrl.replace(/#.*$/, "");
      void win.loadURL(`${cleanBase}#quick-capture`);
    } else {
      void win.loadFile(join(rt.appRoot, "dist", "ui", "index.html"), { hash: "quick-capture" });
    }
  };
  attachWindowResilience(rt, win, {
    label: "QuickCaptureWindow",
    devUrl,
    allowAutoReload: true,
    reloadTarget: loadQuickCaptureUi,
  });
  loadQuickCaptureUi();

  rt.quickCaptureWindow = win;
  return win;
}

export function showQuickCaptureWindow(rt: MainRuntime, preferredProjectId?: string | null): void {
  const win = ensureQuickCaptureWindow(rt);
  positionQuickCaptureWindow(rt, win);
  pushContextToWindow(rt, win, preferredProjectId);
  if (win.webContents.isLoading()) {
    win.webContents.once("did-finish-load", () => {
      if (!win.isDestroyed()) {
        positionQuickCaptureWindow(rt, win);
        win.show();
        if (process.platform === "darwin") win.invalidateShadow();
        win.focus();
      }
    });
    return;
  }
  win.show();
  if (process.platform === "darwin") win.invalidateShadow();
  win.focus();
}

export function hideQuickCaptureWindow(rt: MainRuntime): void {
  const win = rt.quickCaptureWindow;
  if (win && !win.isDestroyed() && win.isVisible()) {
    win.hide();
  }
}

export function toggleQuickCaptureWindow(rt: MainRuntime, preferredProjectId?: string | null): void {
  const win = rt.quickCaptureWindow;
  if (win && !win.isDestroyed() && win.isVisible()) {
    win.hide();
    return;
  }
  showQuickCaptureWindow(rt, preferredProjectId);
}

export function resizeQuickCaptureWindow(rt: MainRuntime, height: number): void {
  const win = rt.quickCaptureWindow;
  if (!win || win.isDestroyed()) return;
  const clamped = Math.max(FLOAT_MIN_HEIGHT, Math.min(FLOAT_MAX_HEIGHT, Math.round(height)));
  const [w, h] = win.getSize();
  if (h !== clamped) {
    win.setSize(w, clamped, false);
    if (process.platform === "darwin") win.invalidateShadow();
  }
}

export function syncQuickCaptureWindowTheme(rt: MainRuntime): void {
  const win = rt.quickCaptureWindow;
  if (!win || win.isDestroyed()) return;
  pushContextToWindow(rt, win);
}

export function destroyQuickCaptureWindow(rt: MainRuntime): void {
  const win = rt.quickCaptureWindow;
  rt.quickCaptureWindow = null;
  if (win && !win.isDestroyed()) {
    win.destroy();
  }
}
