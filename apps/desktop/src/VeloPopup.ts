import { join } from "node:path";
import { BrowserWindow, nativeTheme, screen } from "electron";
import { attachWindowResilience } from "./CrashGuard.js";
import type { MainRuntime } from "./MainRuntime.js";
import { registerTypedIpc } from "./SecureIpc.js";

export function registerVeloPopup(rt: MainRuntime) {
  registerTypedIpc(rt, "veloom:velo:hide", () => rt.veloPopup?.hide(), { scope: "velo-only" });
  registerTypedIpc(
    rt,
    "veloom:velo:context",
    () => {
      const prefs = rt.cachedPreferences;
      const project = rt.activeProjectId ? rt.db.getProject(rt.activeProjectId) : null;
      return {
        enabled: rt.loomCore.veloEnabled,
        enterKeyMode: prefs.enterKeyMode,
        domain: prefs.agent?.defaultTodoDomain ?? "work",
        appearance: prefs.veloAppearance,
        theme: nativeTheme.shouldUseDarkColors ? "dark" : "light",
        project: project ? { id: project.id, name: project.name, path: project.path } : null,
      };
    },
    { scope: "velo-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:velo:chat",
    async (_event, text, domain) => {
      const result = await rt.loomCore.lite({ op: "chat", text, domain }, true);
      // Concurrent main-window replies are never suitable fallbacks for this request.
      const id = "replyId" in result ? result.replyId : undefined;
      const reply = result.turns.find(
        (t) => t.id === id && t.role === "assistant_reply" && t.domain === domain
      );
      if (!reply) throw new Error("回复暂不可见，请在 Velo 中核对。");
      const risk = result.cards.find((c) => c.turnId === id && c.facets.sensitive)?.facets.sensitive;
      return { text: reply.text, risk };
    },
    { scope: "velo-only" }
  );
}

function createPopup(rt: MainRuntime) {
  const win = new BrowserWindow({
    // A macOS panel can accept text without activating Veloom's document windows.
    type: process.platform === "darwin" ? "panel" : undefined,
    width: 620,
    height: 320,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      preload: join(rt.appRoot, "dist", "desktop", "preload.cjs"),
      additionalArguments: ["--veloom-velo-popup"],
    },
  });
  rt.veloPopup = win;
  if (process.platform === "darwin") {
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  win.on("blur", () => {
    if (!rt.pickingVeloFile && !win.isDestroyed()) win.hide();
  });
  win.on("close", (event) => {
    if (rt.isQuitting || rt.shutdown) return;
    event.preventDefault();
    win.hide();
  });
  win.on("closed", () => {
    if (rt.veloPopup === win) rt.veloPopup = null;
  });
  const devUrl = process.env.VELOOM_DEV_URL;
  const load = () => {
    if (win.isDestroyed()) return;
    if (devUrl) void win.loadURL(devUrl.split("#")[0] + "#velo");
    else void win.loadFile(join(rt.appRoot, "dist", "ui", "index.html"), { hash: "velo" });
  };
  attachWindowResilience(rt, win, { label: "VeloPopup", devUrl, allowAutoReload: true, reloadTarget: load });
  load();
  return win;
}

export function toggleVeloPopup(rt: MainRuntime) {
  if (rt.isQuitting || rt.pickingVeloFile) return;
  const win = rt.veloPopup ?? createPopup(rt);
  if (win.isVisible()) {
    win.hide();
    return;
  }
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { x, y, width, height } = workArea;
  const bounds = win.getBounds();
  win.setPosition(
    Math.round(x + Math.max(0, width - bounds.width) / 2),
    Math.round(y + Math.max(0, height - bounds.height) / 2),
    false
  );
  win.show();
  win.focus();
}
