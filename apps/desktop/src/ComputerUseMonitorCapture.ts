import { COMPUTER_USE_PLUGIN_ID, type ComputerUseMonitorWindow } from "@veloom/shared/ComputerUseTypes.js";
import { compressBase64FrameToJpegDataUrl } from "./ComputerUseMonitorHelpers.js";
import { captureDshNativeMacWindowPreview, getDshNativeMacWindowInfo } from "./ComputerUseNativeMacHelper.js";
import { getComputerUseBackendAdapter } from "./ComputerUseRuntime.js";
import type { MainRuntime } from "./MainRuntime.js";

export function upsertMonitorWindowRecord(params: {
  windows: Map<string, ComputerUseMonitorWindow>;
  maxWindows: number;
  windowId: string;
  appId: string;
  appName: string;
  now: number;
  makeTarget: boolean;
}): string | null {
  const { windows, maxWindows, windowId, appId, appName, now, makeTarget } = params;
  // Drop synthetic placeholder once a real provider windowId arrives.
  if (windowId !== "__cua_latest__" && windows.has("__cua_latest__")) {
    const placeholder = windows.get("__cua_latest__");
    windows.delete("__cua_latest__");
    if (placeholder && !windows.has(windowId)) {
      windows.set(windowId, {
        ...placeholder,
        windowId,
        appId: appId || placeholder.appId,
        appName: appName || placeholder.appName,
        lastActiveAt: now,
        isTarget: makeTarget,
      });
    }
  }
  const existing = windows.get(windowId);
  if (existing) {
    if (appId) existing.appId = appId;
    if (appName) existing.appName = appName;
    existing.lastActiveAt = now;
  } else {
    if (windows.size >= maxWindows) {
      const oldest = [...windows.values()].sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0];
      if (oldest) windows.delete(oldest.windowId);
    }
    windows.set(windowId, {
      windowId,
      appId,
      appName: appName || "桌面应用",
      title: "",
      bounds: null,
      frameDataUrl: null,
      frameWidth: 0,
      frameHeight: 0,
      frameUpdatedAt: 0,
      lastActiveAt: now,
      isTarget: makeTarget,
    });
  }
  if (makeTarget) {
    for (const w of windows.values()) {
      w.isTarget = w.windowId === windowId;
    }
    return windowId;
  }
  return null;
}

export async function resolveCuaHelperAppPath(rt: MainRuntime): Promise<string | null> {
  try {
    const plugins = await rt.configStore.listPlugins().catch(() => []);
    const plugin = plugins.find((p) => p.id === COMPUTER_USE_PLUGIN_ID);
    const customPath =
      typeof plugin?.settings?.cliCommand === "string" ? plugin.settings.cliCommand : undefined;
    const detected = await getComputerUseBackendAdapter().detect(customPath, rt.dataDir);
    return detected.helperAppPath;
  } catch {
    return null;
  }
}

export async function captureMonitorWindowFrame(params: {
  helperPath: string;
  win: ComputerUseMonitorWindow;
  windows: Map<string, ComputerUseMonitorWindow>;
  isForegroundWindow: boolean;
  onBroadcast: () => void;
  onSyncOverlay: () => void;
}): Promise<void> {
  const { helperPath, win, windows, isForegroundWindow, onBroadcast, onSyncOverlay } = params;
  const selectors = [win.appId, win.appName].filter(Boolean);
  const res = await captureDshNativeMacWindowPreview(helperPath, selectors, win.windowId);
  if (res.status === "ok") {
    const compressed = await compressBase64FrameToJpegDataUrl(res.data.pngBase64, "image/png");
    const target = windows.get(win.windowId);
    if (target && compressed) {
      target.title = res.data.title || target.title;
      target.bounds = res.data.bounds;
      target.frameDataUrl = compressed.dataUrl;
      target.frameWidth = res.data.pixelWidth || compressed.sourceWidth || compressed.width;
      target.frameHeight = res.data.pixelHeight || compressed.sourceHeight || compressed.height;
      target.frameUpdatedAt = Date.now();
      onBroadcast();
    }
  } else if (isForegroundWindow) {
    const info = await getDshNativeMacWindowInfo(helperPath, selectors, win.windowId);
    const target = windows.get(win.windowId);
    if (target && info) {
      target.bounds = info.bounds;
      target.title = info.title || target.title;
      onSyncOverlay();
    }
  }
}
