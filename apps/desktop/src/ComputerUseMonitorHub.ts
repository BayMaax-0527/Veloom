import { randomUUID } from "node:crypto";
import {
  COMPUTER_USE_PLUGIN_ID,
  type ComputerUseActionCategory,
  type ComputerUseKeyCue,
  type ComputerUseMonitorPhase,
  type ComputerUseMonitorSnapshot,
  type ComputerUseMonitorStep,
  type ComputerUseMonitorWindow,
  type ComputerUsePendingAuthSummary,
  type ComputerUsePointerCue,
  type ComputerUsePointerGesture,
  type ComputerUseSessionGrant,
  EMPTY_COMPUTER_USE_MONITOR_SNAPSHOT,
} from "@veloom/shared/ComputerUseTypes.js";
import { ComputerUseDesktopOverlay } from "./ComputerUseDesktopOverlay.js";
import type { ComputerUseKillSwitch } from "./ComputerUseKillSwitch.js";
import {
  bringDshNativeMacWindowToFront,
  captureDshNativeMacWindowPreview,
  getDshNativeMacWindowInfo,
} from "./ComputerUseNativeMacHelper.js";
import { getComputerUseBackendAdapter, normalizeAppKey } from "./ComputerUseRuntime.js";
import type { MainRuntime } from "./MainRuntime.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";

const MAX_WINDOWS = 6;
const MAX_STEPS = 24;
const PREVIEW_MAX_LONG_EDGE = 960;
const POLL_INTERVAL_MS = 650;
const AUTO_CLEAR_DONE_MS = 16_000;
const AUTO_CLEAR_STOPPED_MS = 7_000;
const FOREGROUND_DONE_HIDE_MS = 2_500;

export interface ObserverSubmitPayload {
  opId?: string;
  method: string;
  target?: { appId?: string; appName?: string; windowId?: string };
  useSystemInput?: boolean;
  at?: number;
}

export interface ObserverFinishPayload {
  opId?: string;
  method: string;
  target?: { appId?: string; appName?: string; windowId?: string };
  windowId?: string;
  at?: number;
}

export interface ObserverPreparePayload {
  method: string;
  windowId?: string;
  input?:
    | { type: "pointer"; x: number; y: number; gesture?: Record<string, unknown> }
    | { type: "key"; key: string; modifiers?: string[]; direction?: "down" | "up" }
    | { type: "text"; length: number };
  at?: number;
}

export function classifyCuaActionCategory(method: string): ComputerUseActionCategory {
  const m = method.trim();
  if (
    m === "click" ||
    m === "mouseMove" ||
    m === "drag" ||
    m === "scroll" ||
    m === "toggleMouse" ||
    m === "invoke" ||
    m === "performAction" ||
    m === "selectText"
  ) {
    return "pointer";
  }
  if (m === "typeText" || m === "paste" || m === "pressKey" || m === "sendKeyEvent" || m === "setValue") {
    return "keyboard";
  }
  if (m === "screenshot") return "screenshot";
  return "window";
}

export function formatCuaMethodLabel(method: string, appName?: string): string {
  const app = appName?.trim() || "";
  switch (method) {
    case "getApp":
      return app ? `连接应用 · ${app}` : "连接目标应用";
    case "launchApp":
      return app ? `启动应用 · ${app}` : "启动目标应用";
    case "activate":
      return app ? `激活窗口 · ${app}` : "激活目标窗口";
    case "show":
      return app ? `恢复窗口 · ${app}` : "恢复目标窗口";
    case "listWindows":
      return app ? `获取窗口列表 · ${app}` : "获取窗口列表";
    case "getState":
      return app ? `读取界面结构 · ${app}` : "读取界面结构";
    case "screenshot":
      return app ? `截取窗口画面 · ${app}` : "截取窗口画面";
    case "click":
      return "点击目标位置";
    case "mouseMove":
      return "移动光标";
    case "drag":
      return "拖拽目标元素";
    case "scroll":
      return "滚动窗口内容";
    case "invoke":
    case "performAction":
      return "触发控件操作";
    case "setValue":
      return "写入控件内容";
    case "typeText":
      return "输入文本";
    case "paste":
      return "粘贴内容";
    case "pressKey":
    case "sendKeyEvent":
      return "发送快捷键";
    case "selectText":
      return "选中文本范围";
    default:
      return app ? `${method} · ${app}` : method;
  }
}

export function formatKeyChordDisplay(key: string, modifiers?: readonly string[]): string {
  const isMac = process.platform === "darwin";
  const modMap: Record<string, string> = isMac
    ? {
        command: "⌘",
        cmd: "⌘",
        meta: "⌘",
        control: "⌃",
        ctrl: "⌃",
        option: "⌥",
        alt: "⌥",
        shift: "⇧",
        fn: "fn",
      }
    : {
        command: "Win",
        cmd: "Win",
        meta: "Win",
        control: "Ctrl",
        ctrl: "Ctrl",
        option: "Alt",
        alt: "Alt",
        shift: "Shift",
        fn: "Fn",
      };
  const parts: string[] = [];
  for (const mod of modifiers ?? []) {
    const mapped = modMap[mod.toLowerCase()] ?? mod;
    if (!parts.includes(mapped)) parts.push(mapped);
  }
  const cleanKey = key.trim();
  if (cleanKey) {
    parts.push(cleanKey.length === 1 ? cleanKey.toUpperCase() : cleanKey);
  }
  return parts.join(" + ") || "按键";
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1, Math.max(0, n));
}

async function compressBase64FrameToJpegDataUrl(
  base64Data: string,
  fallbackMime: string
): Promise<{
  dataUrl: string;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
} | null> {
  try {
    const buf = Buffer.from(base64Data, "base64");
    if (buf.length < 32) return null;
    const { nativeImage } = await import("electron");
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) return null;
    const size = img.getSize();
    const longEdge = Math.max(size.width, size.height);
    const resized =
      longEdge > PREVIEW_MAX_LONG_EDGE
        ? size.width >= size.height
          ? img.resize({ width: PREVIEW_MAX_LONG_EDGE })
          : img.resize({ height: PREVIEW_MAX_LONG_EDGE })
        : img;
    const outSize = resized.getSize();
    const jpeg = resized.toJPEG(78);
    if (jpeg.length > 0) {
      return {
        dataUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
        width: outSize.width,
        height: outSize.height,
        sourceWidth: size.width,
        sourceHeight: size.height,
      };
    }
    return {
      dataUrl: `data:${fallbackMime};base64,${base64Data}`,
      width: size.width,
      height: size.height,
      sourceWidth: size.width,
      sourceHeight: size.height,
    };
  } catch {
    return {
      dataUrl: `data:${fallbackMime};base64,${base64Data}`,
      width: 0,
      height: 0,
      sourceWidth: 0,
      sourceHeight: 0,
    };
  }
}

export class ComputerUseMonitorHub {
  private runId = 0;
  private sessionId: string | null = null;
  private phase: ComputerUseMonitorPhase = "idle";
  private activeWindowId: string | null = null;
  private activeAppName: string | null = null;
  private activeLabel = "";
  private readonly windows = new Map<string, ComputerUseMonitorWindow>();
  private steps: ComputerUseMonitorStep[] = [];
  private pointerCue: ComputerUsePointerCue | null = null;
  private keyCue: ComputerUseKeyCue | null = null;
  private readonly sessionGrants = new Map<string, ComputerUseSessionGrant>();
  private pendingAuth: ComputerUsePendingAuthSummary | null = null;
  private foregroundWindowId: string | null = null;
  private activeRunCount = 0;
  private inFlightScreenshots = 0;
  private capturingPreview = false;
  private cachedHelperAppPath: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private postActionTimer: ReturnType<typeof setTimeout> | null = null;
  private autoClearTimer: ReturnType<typeof setTimeout> | null = null;
  private foregroundDoneTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly desktopOverlay = new ComputerUseDesktopOverlay();
  private mainFocusListenersBound = false;

  constructor(
    private readonly rt: MainRuntime,
    private readonly killSwitch: ComputerUseKillSwitch,
    private readonly onRevokeGrantCallback: (appKey: string) => Promise<void>
  ) {
    this.killSwitch.setCallbacks({
      onFocusVeloom: () => this.returnToVeloom(),
      onRevokeGrant: (appKey) => this.revokeSessionGrant(appKey),
      isMainWindowFocused: () => {
        const win = this.rt.mainWindow;
        return Boolean(win && !win.isDestroyed() && win.isFocused());
      },
    });
    this.bindMainWindowFocusSync();
  }

  getSnapshot(): ComputerUseMonitorSnapshot {
    if (this.phase === "idle" && this.windows.size === 0 && this.steps.length === 0 && !this.pendingAuth) {
      return { ...EMPTY_COMPUTER_USE_MONITOR_SNAPSHOT, runId: this.runId };
    }
    return {
      runId: this.runId,
      sessionId: this.sessionId,
      phase: this.phase,
      activeWindowId: this.activeWindowId,
      activeAppName: this.activeAppName,
      activeLabel: this.activeLabel,
      windows: [...this.windows.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt),
      steps: [...this.steps],
      pointerCue: this.pointerCue,
      keyCue: this.keyCue,
      sessionGrants: [...this.sessionGrants.values()].sort((a, b) => b.grantedAt - a.grantedAt),
      pendingAuth: this.pendingAuth,
      foregroundWindowId: this.foregroundWindowId,
      updatedAt: Date.now(),
    };
  }

  setInAppOverlayVisible(visible: boolean): void {
    this.killSwitch.setInAppOverlayVisible(visible);
  }

  dismissMonitor(): void {
    this.killSwitch.setInAppOverlayVisible(false);
    if (this.activeRunCount > 0 || this.pendingAuth) return;
    this.clearToIdle();
  }

  onRunActivity(sessionId: string, state: "start" | "end", label?: string): void {
    this.bindMainWindowFocusSync();
    if (state === "start") {
      this.cancelAutoClearTimers();
      const startingFresh = this.phase === "idle" || this.phase === "stopped";
      if (startingFresh || (this.sessionId && this.sessionId !== sessionId && this.activeRunCount === 0)) {
        this.resetSessionState(sessionId);
        this.runId += 1;
      } else {
        this.sessionId = sessionId;
        if (this.phase === "done") this.runId += 1;
      }
      this.activeRunCount += 1;
      if (!this.pendingAuth) this.phase = "running";
      if (label?.trim()) this.activeLabel = label.trim();
      this.ensurePolling();
    } else {
      this.activeRunCount = Math.max(0, this.activeRunCount - 1);
      if (this.activeRunCount === 0 && this.phase === "running") {
        this.phase = "done";
        this.pointerCue = null;
        this.stopPolling();
        if (this.foregroundWindowId) {
          this.syncDesktopOverlay();
          this.scheduleForegroundDoneHide();
        }
        this.scheduleAutoClear(AUTO_CLEAR_DONE_MS);
      }
    }
    this.broadcast();
  }

  onPendingAuth(sessionId: string, pending: ComputerUsePendingAuthSummary): void {
    this.cancelAutoClearTimers();
    if (this.phase === "idle" || this.phase === "stopped") {
      this.resetSessionState(sessionId);
      this.runId += 1;
    } else {
      this.sessionId = sessionId;
    }
    this.pendingAuth = pending;
    this.phase = "pending_auth";
    this.activeAppName = pending.appName;
    this.activeLabel = pending.highRiskOnceOnly
      ? `高危确认：操控「${pending.appName}」`
      : `等待授权操控「${pending.appName}」`;
    this.pushStep({
      id: `auth-${pending.requestedAt}`,
      sessionId,
      at: pending.requestedAt,
      category: "auth",
      method: "elicit",
      appName: pending.appName,
      label: this.activeLabel,
      status: "pending_auth",
    });
    this.broadcast();
  }

  onAuthResolved(
    sessionId: string,
    appKey: string,
    appName: string,
    granted: boolean,
    scope: "once" | "session" | "always" = "session"
  ): void {
    if (this.pendingAuth?.appKey === appKey) {
      this.pendingAuth = null;
    }
    for (const s of this.steps) {
      if (s.category === "auth" && s.status === "pending_auth" && s.appName === appName) {
        s.status = granted ? "done" : "error";
        s.label = granted ? `已授权操控「${appName}」` : `已拒绝操控「${appName}」`;
      }
    }
    if (granted) {
      this.sessionGrants.set(appKey, {
        appKey,
        appName,
        scope,
        grantedAt: Date.now(),
      });
    }
    if (this.phase === "pending_auth") {
      this.phase = this.activeRunCount > 0 ? "running" : granted ? "done" : "idle";
      if (this.phase === "done") this.scheduleAutoClear(AUTO_CLEAR_DONE_MS);
    }
    if (sessionId) this.sessionId = sessionId;
    this.broadcast();
  }

  async revokeSessionGrant(appKey: string): Promise<void> {
    const normalized = normalizeAppKey(appKey);
    this.sessionGrants.delete(normalized);
    await this.onRevokeGrantCallback(normalized).catch(() => {});
    this.broadcast();
  }

  dropSessionGrantLocal(appKey: string): void {
    const normalized = normalizeAppKey(appKey);
    if (this.sessionGrants.delete(normalized)) {
      this.broadcast();
    }
  }

  invalidateHelperCache(): void {
    this.cachedHelperAppPath = null;
  }

  onObserverSubmit(sessionId: string, payload: ObserverSubmitPayload): void {
    this.cancelAutoClearTimers();
    if (
      this.phase === "idle" ||
      this.phase === "stopped" ||
      (this.sessionId && this.sessionId !== sessionId && this.activeRunCount === 0)
    ) {
      this.resetSessionState(sessionId);
      this.runId += 1;
    } else {
      this.sessionId = sessionId;
    }
    const now = payload.at ?? Date.now();
    const method = payload.method || "unknown";
    if (method === "getCapabilities") return;
    if (method === "screenshot") this.inFlightScreenshots += 1;

    const appName = payload.target?.appName?.trim() || this.activeAppName || "桌面应用";
    const appId = payload.target?.appId?.trim() || "";
    const windowId = payload.target?.windowId?.trim() || undefined;

    if (appName) this.activeAppName = appName;
    if (windowId) {
      this.upsertWindow(windowId, appId, appName, now, true);
    }

    const label = formatCuaMethodLabel(method, appName);
    this.activeLabel = label;
    if (!this.pendingAuth) this.phase = "running";
    this.pushStep({
      id: payload.opId || randomUUID(),
      sessionId,
      at: now,
      category: classifyCuaActionCategory(method),
      method,
      appName,
      windowId,
      label,
      status: "running",
    });
    this.ensurePolling();
    this.broadcast();

    // If this window has never had a frame yet, request an initial preview shortly after submit.
    if (windowId && !this.windows.get(windowId)?.frameDataUrl && method !== "screenshot") {
      this.schedulePostActionCapture(120);
    }
  }

  onObserverFinish(sessionId: string, payload: ObserverFinishPayload): void {
    const method = payload.method || "unknown";
    if (method === "screenshot") {
      this.inFlightScreenshots = Math.max(0, this.inFlightScreenshots - 1);
    }
    const now = payload.at ?? Date.now();
    const settledWindowId = payload.windowId?.trim() || payload.target?.windowId?.trim();
    const appName = payload.target?.appName?.trim() || this.activeAppName || "桌面应用";
    const appId = payload.target?.appId?.trim() || "";
    if (settledWindowId) {
      this.upsertWindow(settledWindowId, appId, appName, now, true);
    }
    if (payload.opId) {
      const found = this.steps.find((s) => s.id === payload.opId);
      if (found) {
        found.status = "done";
        if (settledWindowId && !found.windowId) found.windowId = settledWindowId;
      }
    }
    if (method === "activate" && settledWindowId) {
      this.foregroundWindowId = settledWindowId;
      this.schedulePostActionCapture(60);
    }
    if (sessionId) this.sessionId = sessionId;
    this.broadcast();

    // Immediately grab an updated preview frame after any mutating desktop action settles.
    if (settledWindowId && method !== "screenshot" && method !== "listWindows") {
      this.schedulePostActionCapture(90);
    }
  }

  onObserverPrepare(sessionId: string, payload: ObserverPreparePayload): void {
    const now = payload.at ?? Date.now();
    const input = payload.input;
    if (!input) return;
    if (sessionId) this.sessionId = sessionId;
    const winId = payload.windowId?.trim() || this.activeWindowId || undefined;
    const win = winId ? this.windows.get(winId) : undefined;

    if (input.type === "pointer" && winId) {
      const width = win?.bounds?.width || win?.frameWidth || 1280;
      const height = win?.bounds?.height || win?.frameHeight || 800;
      const rawGesture = input.gesture ?? { kind: "move" };
      const kind = typeof rawGesture.kind === "string" ? rawGesture.kind : "move";
      let gesture: ComputerUsePointerGesture = { kind: "move" };
      let normToX: number | undefined;
      let normToY: number | undefined;
      let pointToX: number | undefined;
      let pointToY: number | undefined;
      if (kind === "click") {
        gesture = {
          kind: "click",
          count: typeof rawGesture.count === "number" ? rawGesture.count : 1,
          holdMs: typeof rawGesture.holdMs === "number" ? rawGesture.holdMs : 0,
        };
      } else if (kind === "drag") {
        pointToX = typeof rawGesture.toX === "number" ? rawGesture.toX : input.x;
        pointToY = typeof rawGesture.toY === "number" ? rawGesture.toY : input.y;
        normToX = clamp01(pointToX / Math.max(1, width));
        normToY = clamp01(pointToY / Math.max(1, height));
        gesture = {
          kind: "drag",
          toX: pointToX,
          toY: pointToY,
          durationMs: typeof rawGesture.durationMs === "number" ? rawGesture.durationMs : 350,
        };
      }
      this.pointerCue = {
        id: randomUUID(),
        windowId: winId,
        normX: clamp01(input.x / Math.max(1, width)),
        normY: clamp01(input.y / Math.max(1, height)),
        normToX,
        normToY,
        pointX: input.x,
        pointY: input.y,
        pointToX,
        pointToY,
        gesture,
        at: now,
      };
      const coord = `(${Math.round(input.x)}, ${Math.round(input.y)})`;
      if (gesture.kind === "click") {
        this.activeLabel = `${gesture.count > 1 ? "双击" : "点击"} ${coord}`;
      } else if (gesture.kind === "drag") {
        this.activeLabel = `拖拽 ${coord} → (${Math.round(pointToX ?? input.x)}, ${Math.round(pointToY ?? input.y)})`;
      } else {
        this.activeLabel = `移动光标 ${coord}`;
      }
      const runningStep = [...this.steps].reverse().find((s) => s.status === "running");
      if (runningStep) runningStep.label = this.activeLabel;
      this.broadcast();
      return;
    }

    if (input.type === "key") {
      const chord = formatKeyChordDisplay(input.key, input.modifiers);
      this.keyCue = {
        id: randomUUID(),
        windowId: winId,
        label: "快捷键",
        badge: chord,
        at: now,
      };
      this.activeLabel = `按键 ${chord}`;
      const runningStep = [...this.steps].reverse().find((s) => s.status === "running");
      if (runningStep) runningStep.label = this.activeLabel;
      this.broadcast();
      return;
    }

    if (input.type === "text") {
      const len = Math.max(0, Math.round(input.length));
      this.keyCue = {
        id: randomUUID(),
        windowId: winId,
        label: payload.method === "paste" ? "粘贴内容" : "输入文本",
        badge: `${len} 字 · 已脱敏`,
        at: now,
      };
      this.activeLabel = `${payload.method === "paste" ? "粘贴内容" : "输入文本"}（${len} 字符）`;
      const runningStep = [...this.steps].reverse().find((s) => s.status === "running");
      if (runningStep) runningStep.label = this.activeLabel;
      this.broadcast();
    }
  }

  async onFreeProxyFrame(sessionId: string, mimeType: string, base64Data: string): Promise<void> {
    if (sessionId) this.sessionId = sessionId;
    const compressed = await compressBase64FrameToJpegDataUrl(base64Data, mimeType || "image/png");
    if (!compressed) return;
    const targetId = this.activeWindowId || "__cua_latest__";
    const existing = this.windows.get(targetId);
    const now = Date.now();
    if (existing) {
      existing.frameDataUrl = compressed.dataUrl;
      existing.frameWidth = compressed.sourceWidth || compressed.width || existing.frameWidth;
      existing.frameHeight = compressed.sourceHeight || compressed.height || existing.frameHeight;
      existing.frameUpdatedAt = now;
      existing.lastActiveAt = now;
    } else {
      this.upsertWindow(targetId, "", this.activeAppName || "桌面应用", now, true);
      const created = this.windows.get(targetId);
      if (created) {
        created.frameDataUrl = compressed.dataUrl;
        created.frameWidth = compressed.sourceWidth || compressed.width;
        created.frameHeight = compressed.sourceHeight || compressed.height;
        created.frameUpdatedAt = now;
      }
    }
    this.broadcast();
  }

  onEmergencyStop(): void {
    this.activeRunCount = 0;
    this.inFlightScreenshots = 0;
    this.pendingAuth = null;
    this.phase = "stopped";
    this.pointerCue = null;
    this.activeLabel = "已紧急停止并释放修饰键";
    for (const s of this.steps) {
      if (s.status === "running" || s.status === "pending_auth") s.status = "error";
    }
    this.stopPolling();
    if (this.foregroundWindowId) {
      this.syncDesktopOverlay();
      this.desktopOverlay.hideSoon(1600);
      this.foregroundWindowId = null;
    } else {
      this.desktopOverlay.hideSoon(0);
    }
    this.scheduleAutoClear(AUTO_CLEAR_STOPPED_MS);
    this.broadcast();
  }

  async bringWindowToFront(input: {
    appId?: string;
    appName: string;
    windowId?: string;
  }): Promise<{ ok: boolean; error?: string }> {
    const helperPath = await this.resolveHelperAppPath();
    if (!helperPath || process.platform !== "darwin") {
      return { ok: false, error: "当前平台暂不支持自动唤出后台应用窗口" };
    }
    const selectors = [input.appId || "", input.appName].filter(Boolean);
    const res = await bringDshNativeMacWindowToFront(helperPath, selectors, input.windowId);
    if (!res.ok) return { ok: false, error: res.error || "唤出目标窗口失败" };

    const winId = res.windowId || input.windowId || this.activeWindowId || "";
    if (winId) {
      const now = Date.now();
      this.upsertWindow(winId, input.appId || "", input.appName, now, true);
      const entry = this.windows.get(winId);
      if (entry) {
        if (res.title) entry.title = res.title;
        if (res.bounds) entry.bounds = res.bounds;
      }
      this.foregroundWindowId = winId;
    }
    this.broadcast();
    return { ok: true };
  }

  returnToVeloom(): void {
    this.foregroundWindowId = null;
    this.desktopOverlay.hideSoon(0);
    const win = this.rt.mainWindow;
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    this.broadcast();
  }

  dispose(): void {
    this.cancelAutoClearTimers();
    this.stopPolling();
    this.desktopOverlay.dispose();
  }

  private cancelAutoClearTimers(): void {
    if (this.autoClearTimer) {
      clearTimeout(this.autoClearTimer);
      this.autoClearTimer = null;
    }
    if (this.foregroundDoneTimer) {
      clearTimeout(this.foregroundDoneTimer);
      this.foregroundDoneTimer = null;
    }
  }

  private scheduleForegroundDoneHide(): void {
    if (this.foregroundDoneTimer) clearTimeout(this.foregroundDoneTimer);
    this.foregroundDoneTimer = setTimeout(() => {
      this.foregroundDoneTimer = null;
      if (this.activeRunCount > 0 || this.pendingAuth) return;
      this.foregroundWindowId = null;
      this.desktopOverlay.hideSoon(0);
      this.broadcast();
    }, FOREGROUND_DONE_HIDE_MS);
    this.foregroundDoneTimer.unref?.();
  }

  private scheduleAutoClear(delayMs: number): void {
    if (this.autoClearTimer) clearTimeout(this.autoClearTimer);
    this.autoClearTimer = setTimeout(() => {
      this.autoClearTimer = null;
      if (this.activeRunCount > 0 || this.pendingAuth) return;
      this.clearToIdle();
    }, delayMs);
    this.autoClearTimer.unref?.();
  }

  private clearToIdle(): void {
    this.cancelAutoClearTimers();
    this.stopPolling();
    this.phase = "idle";
    this.windows.clear();
    this.steps = [];
    this.pointerCue = null;
    this.keyCue = null;
    this.activeWindowId = null;
    this.activeAppName = null;
    this.activeLabel = "";
    this.foregroundWindowId = null;
    this.desktopOverlay.hideSoon(0);
    this.broadcast();
  }

  private resetSessionState(nextSessionId: string): void {
    this.sessionId = nextSessionId;
    this.windows.clear();
    this.steps = [];
    this.pointerCue = null;
    this.keyCue = null;
    this.activeWindowId = null;
    this.activeAppName = null;
    this.foregroundWindowId = null;
    this.desktopOverlay.hideSoon(0);
  }

  private upsertWindow(
    windowId: string,
    appId: string,
    appName: string,
    now: number,
    makeTarget: boolean
  ): void {
    // Drop synthetic placeholder once a real provider windowId arrives.
    if (windowId !== "__cua_latest__" && this.windows.has("__cua_latest__")) {
      const placeholder = this.windows.get("__cua_latest__");
      this.windows.delete("__cua_latest__");
      if (placeholder && !this.windows.has(windowId)) {
        this.windows.set(windowId, {
          ...placeholder,
          windowId,
          appId: appId || placeholder.appId,
          appName: appName || placeholder.appName,
          lastActiveAt: now,
          isTarget: makeTarget,
        });
      }
    }
    const existing = this.windows.get(windowId);
    if (existing) {
      if (appId) existing.appId = appId;
      if (appName) existing.appName = appName;
      existing.lastActiveAt = now;
    } else {
      if (this.windows.size >= MAX_WINDOWS) {
        const oldest = [...this.windows.values()].sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0];
        if (oldest) this.windows.delete(oldest.windowId);
      }
      this.windows.set(windowId, {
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
      this.activeWindowId = windowId;
      for (const w of this.windows.values()) {
        w.isTarget = w.windowId === windowId;
      }
    }
  }

  private pushStep(step: ComputerUseMonitorStep): void {
    this.steps.push(step);
    if (this.steps.length > MAX_STEPS) {
      this.steps = this.steps.slice(-MAX_STEPS);
    }
  }

  private ensurePolling(): void {
    if (this.pollTimer || process.platform !== "darwin") return;
    this.pollTimer = setInterval(() => {
      void this.captureActiveWindowTick();
    }, POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.postActionTimer) {
      clearTimeout(this.postActionTimer);
      this.postActionTimer = null;
    }
  }

  private schedulePostActionCapture(delayMs: number): void {
    if (process.platform !== "darwin") return;
    if (this.postActionTimer) clearTimeout(this.postActionTimer);
    this.postActionTimer = setTimeout(() => {
      this.postActionTimer = null;
      void this.captureActiveWindowTick();
    }, delayMs);
    this.postActionTimer.unref?.();
  }

  private async resolveHelperAppPath(): Promise<string | null> {
    if (this.cachedHelperAppPath) return this.cachedHelperAppPath;
    try {
      const plugins = await this.rt.configStore.listPlugins().catch(() => []);
      const plugin = plugins.find((p) => p.id === COMPUTER_USE_PLUGIN_ID);
      const customPath =
        typeof plugin?.settings?.cliCommand === "string" ? plugin.settings.cliCommand : undefined;
      const detected = await getComputerUseBackendAdapter().detect(customPath, this.rt.dataDir);
      this.cachedHelperAppPath = detected.helperAppPath;
      return detected.helperAppPath;
    } catch {
      return null;
    }
  }

  private async captureActiveWindowTick(): Promise<void> {
    if (this.capturingPreview || this.inFlightScreenshots > 0) return;
    if (!this.activeWindowId || this.activeWindowId === "__cua_latest__") return;
    const win = this.windows.get(this.activeWindowId);
    if (!win) return;
    const helperPath = await this.resolveHelperAppPath();
    if (!helperPath) return;

    this.capturingPreview = true;
    try {
      const selectors = [win.appId, win.appName].filter(Boolean);
      const res = await captureDshNativeMacWindowPreview(helperPath, selectors, win.windowId);
      if (res.status === "ok") {
        const compressed = await compressBase64FrameToJpegDataUrl(res.data.pngBase64, "image/png");
        const target = this.windows.get(win.windowId);
        if (target && compressed) {
          target.title = res.data.title || target.title;
          target.bounds = res.data.bounds;
          target.frameDataUrl = compressed.dataUrl;
          target.frameWidth = res.data.pixelWidth || compressed.sourceWidth || compressed.width;
          target.frameHeight = res.data.pixelHeight || compressed.sourceHeight || compressed.height;
          target.frameUpdatedAt = Date.now();
          this.broadcast();
        }
      } else if (this.foregroundWindowId === win.windowId) {
        const info = await getDshNativeMacWindowInfo(helperPath, selectors, win.windowId);
        const target = this.windows.get(win.windowId);
        if (target && info) {
          target.bounds = info.bounds;
          target.title = info.title || target.title;
          this.syncDesktopOverlay();
        }
      }
    } finally {
      this.capturingPreview = false;
    }
  }

  private syncDesktopOverlay(): void {
    if (!this.foregroundWindowId) {
      this.desktopOverlay.hideSoon(0);
      return;
    }
    const win = this.windows.get(this.foregroundWindowId);
    if (!win?.bounds) {
      this.desktopOverlay.hideSoon(0);
      return;
    }
    const pointerForWin =
      this.pointerCue && this.pointerCue.windowId === win.windowId ? this.pointerCue : null;
    const keyForWin =
      this.keyCue && (!this.keyCue.windowId || this.keyCue.windowId === win.windowId) ? this.keyCue : null;
    this.desktopOverlay.show(win.bounds, {
      phase: this.phase,
      appName: win.appName || this.activeAppName || "桌面应用",
      pointerCue: pointerForWin,
      keyCue: keyForWin,
    });
  }

  private bindMainWindowFocusSync(): void {
    if (this.mainFocusListenersBound) return;
    const win = this.rt.mainWindow;
    if (!win || win.isDestroyed()) return;
    this.mainFocusListenersBound = true;
    win.on("focus", () => {
      if (this.foregroundWindowId) {
        this.foregroundWindowId = null;
        this.desktopOverlay.hideSoon(0);
      }
      this.killSwitch.updateBarState({ foregroundActive: false });
      this.broadcast();
    });
    win.on("blur", () => {
      this.killSwitch.updateBarState({});
    });
  }

  private broadcast(): void {
    const snap = this.getSnapshot();
    this.killSwitch.updateBarState({
      phase: snap.phase,
      label: snap.activeLabel || "正在操控桌面",
      sessionGrants: snap.sessionGrants,
      pendingAuth: snap.pendingAuth,
      foregroundActive: Boolean(snap.foregroundWindowId),
    });
    this.syncDesktopOverlay();
    if (this.rt.mainWindow && !this.rt.mainWindow.isDestroyed()) {
      sendTypedRendererEvent(this.rt.mainWindow, "veloom:cua:monitor", snap);
    }
  }
}
