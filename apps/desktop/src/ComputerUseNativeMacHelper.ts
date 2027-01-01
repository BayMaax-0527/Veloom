import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ComputerUsePermissionLight, ComputerUseWindowBounds } from "@veloom/shared/ComputerUseTypes.js";

const execFileAsync = promisify(execFile);
const NATIVE_GUIDE_IDLE_MS = 10 * 60 * 1000;

export interface NativeMacPermissionProbeResult {
  accessibility: ComputerUsePermissionLight;
  screenRecording: ComputerUsePermissionLight;
  launchAppPath: string | null;
}

interface ActiveGuideConnection {
  socket: Socket;
  timer: ReturnType<typeof setTimeout>;
}

let activeGuideConnection: ActiveGuideConnection | null = null;

export function closeDshNativeMacPermissionGuide(): void {
  if (!activeGuideConnection) return;
  const current = activeGuideConnection;
  activeGuideConnection = null;
  clearTimeout(current.timer);
  try {
    current.socket.end();
    current.socket.destroy();
  } catch {
    // ignore cleanup errors
  }
}

export function buildNativePermissionRequestParams(kind: "accessibility" | "screen"): {
  permission: "accessibility" | "screenRecording";
  settingsMessage: string;
  instruction: string;
  backLabel: string;
  finderLabel: string;
  unavailableMessage: string;
  pollIntervalMs: number;
} {
  const permission = kind === "screen" ? "screenRecording" : "accessibility";
  const permLabel = kind === "screen" ? "屏幕录制" : "辅助功能";
  return {
    permission,
    settingsMessage: `请手动打开系统设置 > 隐私与安全性 > ${permLabel}`,
    instruction: `将 {application} 拖入上方列表以允许${permLabel}`,
    backLabel: "返回",
    finderLabel: "在 Finder 中显示",
    unavailableMessage: "找不到此应用。请重新检测 Computer Use 后端后重试",
    pollIntervalMs: 1000,
  };
}

export async function resolveNativeMacHelperBinary(helperAppPath: string | null): Promise<string | null> {
  if (process.platform !== "darwin" || !helperAppPath) return null;
  const candidate = helperAppPath.endsWith(".app")
    ? join(helperAppPath, "Contents", "MacOS", "dsh-cua-native")
    : helperAppPath;
  try {
    await access(candidate, constants.X_OK);
    return await realpath(candidate);
  } catch {
    return null;
  }
}

async function openSharedNativeSocket(nativeBinaryPath: string): Promise<Socket> {
  // Security note: the signed upstream `dsh-cua-native` helper wire protocol requires
  // `runtimeKey = sha256(nativeBinaryPath)` in both the socket name and `hello` frame.
  // Because we cannot alter the signed binary's handshake, defense-in-depth combines strict
  // 0o700 dir + 0o600 socket + UID/non-symlink verification here with unconditional macOS
  // Seatbelt file/AF_UNIX denies on `/tmp/dsh-cua-*` and `/private/tmp/dsh-cua-*` in
  // `OsSandboxRunner.ts`. Veloom's own bridge sockets use random per-session 256-bit tokens.
  const runtimeKey = createHash("sha256")
    .update(await readFile(nativeBinaryPath))
    .digest("hex");
  const uid = userInfo().uid;
  const runtimeDir = `/tmp/dsh-cua-${uid}`;
  try {
    await mkdir(runtimeDir, { mode: 0o700 });
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
  }
  const st = await lstat(runtimeDir);
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== uid || (st.mode & 0o777) !== 0o700) {
    throw new Error("Native CUA runtime directory has unexpected permissions");
  }

  await execFileAsync(
    nativeBinaryPath,
    [
      "--ensure-shared",
      "--runtime-key",
      runtimeKey,
      "--runtime-directory",
      runtimeDir,
      "--startup-timeout-ms",
      "8000",
    ],
    { timeout: 10_000, maxBuffer: 64 * 1024 }
  );

  const socketPath = join(runtimeDir, `${runtimeKey}.sock`);
  const sockStat = await lstat(socketPath);
  if (sockStat.isSymbolicLink() || !sockStat.isSocket() || sockStat.uid !== uid) {
    throw new Error("Native CUA helper socket failed ownership or type verification");
  }
  if ((sockStat.mode & 0o777) !== 0o600) {
    await chmod(socketPath, 0o600);
  }
  return await new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("Native CUA helper handshake timeout"));
    }, 6000);

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        resolve(socket);
      }
    };

    const onError = (err: Error) => finish(err);
    const onClose = () => finish(new Error("Native CUA helper closed before handshake"));
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      try {
        const msg = JSON.parse(line) as { type?: string; runtimeKey?: string; message?: string };
        if (msg.type === "ready" && msg.runtimeKey === runtimeKey) {
          finish();
        } else {
          finish(new Error(msg.message || "Native CUA helper refused handshake"));
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Error("Invalid native handshake response"));
      }
    };

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.once("connect", () => {
      socket.write(
        `${JSON.stringify({
          type: "hello",
          protocol: 1,
          runtimeKey,
          config: {
            maxRequestBytes: 1_048_576,
            maxResponseBytes: 16_777_216,
            axTimeoutMs: 5000,
            textEventIntervalMs: 10,
            maxClickHoldMs: 5000,
            screenshotTimeoutMs: 10_000,
            timeoutMs: 10_000,
            graceMs: 2000,
            recentActivityWindowMs: "off",
          },
        })}\n`
      );
    });
  });
}

function sendNativeRpc<T>(
  socket: Socket,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 8000
): Promise<T> {
  const id = randomUUID();
  return new Promise<T>((resolve, reject) => {
    let buffer = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      reject(new Error(`Native CUA RPC ${method} timed out`));
    }, timeoutMs);

    const done = (err?: Error, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (err) reject(err);
      else resolve(value as T);
    };

    const onError = (err: Error) => done(err);
    const onClose = () => done(new Error(`Native CUA socket closed during ${method}`));
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: string; result?: T; error?: { message?: string } };
          if (msg.id !== id) continue;
          if (msg.error) {
            done(new Error(msg.error.message || `Native CUA RPC ${method} failed`));
          } else {
            done(undefined, msg.result);
          }
          return;
        } catch {
          // ignore malformed partial line
        }
      }
    };

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.write(`${JSON.stringify({ id, method, params })}\n`);
  });
}

export async function probeDshNativeMacPermissions(
  helperAppPath: string | null
): Promise<NativeMacPermissionProbeResult | null> {
  const nativeBinary = await resolveNativeMacHelperBinary(helperAppPath);
  if (!nativeBinary) return null;
  let socket: Socket | null = null;
  try {
    socket = await openSharedNativeSocket(nativeBinary);
    const res = await sendNativeRpc<{
      accessibility?: boolean;
      screenRecording?: boolean;
      launchApplication?: { path?: string };
    }>(socket, "permissionStatus", {}, 5000);
    return {
      accessibility:
        typeof res?.accessibility === "boolean" ? (res.accessibility ? "granted" : "denied") : "unknown",
      screenRecording:
        typeof res?.screenRecording === "boolean" ? (res.screenRecording ? "granted" : "denied") : "unknown",
      launchAppPath:
        typeof res?.launchApplication?.path === "string" && res.launchApplication.path.trim()
          ? res.launchApplication.path.trim()
          : null,
    };
  } catch {
    return null;
  } finally {
    if (socket) {
      try {
        socket.end();
        socket.destroy();
      } catch {
        // ignore
      }
    }
  }
}

export interface NativeMacWindowRecord {
  windowId: string;
  appName: string;
  title: string;
  bounds: ComputerUseWindowBounds;
  isOnScreen: boolean;
  onCurrentSpace: boolean | null;
}

export interface NativeMacWindowPreviewResult {
  windowId: string;
  appName: string;
  title: string;
  bounds: ComputerUseWindowBounds;
  pngBase64: string;
  pixelWidth: number;
  pixelHeight: number;
}

interface MonitorConnectionState {
  binaryPath: string;
  socket: Socket;
  appHandles: Map<string, string>;
  idleTimer: ReturnType<typeof setTimeout>;
}

const MONITOR_IDLE_MS = 2 * 60 * 1000;
let monitorConn: MonitorConnectionState | null = null;
let monitorConnecting: Promise<MonitorConnectionState | null> | null = null;

export function closeDshNativeMacMonitorClient(): void {
  if (!monitorConn) return;
  const current = monitorConn;
  monitorConn = null;
  clearTimeout(current.idleTimer);
  try {
    current.socket.end();
    current.socket.destroy();
  } catch {
    // ignore cleanup errors
  }
}

function bumpMonitorIdleTimer(state: MonitorConnectionState): void {
  clearTimeout(state.idleTimer);
  state.idleTimer = setTimeout(() => {
    if (monitorConn === state) closeDshNativeMacMonitorClient();
  }, MONITOR_IDLE_MS);
  state.idleTimer.unref?.();
}

async function ensureNativeMacMonitorConn(
  helperAppPath: string | null
): Promise<MonitorConnectionState | null> {
  const nativeBinary = await resolveNativeMacHelperBinary(helperAppPath);
  if (!nativeBinary) return null;
  if (monitorConn && !monitorConn.socket.destroyed && monitorConn.binaryPath === nativeBinary) {
    bumpMonitorIdleTimer(monitorConn);
    return monitorConn;
  }
  if (monitorConn) closeDshNativeMacMonitorClient();
  if (monitorConnecting) return monitorConnecting;
  monitorConnecting = (async () => {
    try {
      const socket = await openSharedNativeSocket(nativeBinary);
      const state: MonitorConnectionState = {
        binaryPath: nativeBinary,
        socket,
        appHandles: new Map(),
        idleTimer: setTimeout(() => {
          if (monitorConn === state) closeDshNativeMacMonitorClient();
        }, MONITOR_IDLE_MS),
      };
      state.idleTimer.unref?.();
      socket.once("close", () => {
        if (monitorConn === state) {
          clearTimeout(state.idleTimer);
          monitorConn = null;
        }
      });
      socket.on("error", () => {
        if (monitorConn === state) closeDshNativeMacMonitorClient();
      });
      monitorConn = state;
      return state;
    } catch {
      return null;
    } finally {
      monitorConnecting = null;
    }
  })();
  return monitorConnecting;
}

async function resolveMonitorAppHandle(
  state: MonitorConnectionState,
  selectors: readonly string[]
): Promise<string | null> {
  const unique = Array.from(new Set(selectors.map((s) => s.trim()).filter(Boolean)));
  for (const sel of unique) {
    const cached = state.appHandles.get(sel);
    if (cached) return cached;
  }
  for (const sel of unique) {
    try {
      const res = await sendNativeRpc<{ appHandle?: string }>(
        state.socket,
        "getApp",
        { selector: sel },
        4000
      );
      if (typeof res?.appHandle === "string" && res.appHandle) {
        for (const s of unique) state.appHandles.set(s, res.appHandle);
        return res.appHandle;
      }
    } catch {
      // try next selector
    }
  }
  return null;
}

function evictMonitorAppHandles(state: MonitorConnectionState, selectors: readonly string[]): void {
  for (const sel of selectors) {
    const trimmed = sel.trim();
    if (trimmed) state.appHandles.delete(trimmed);
  }
}

export async function getDshNativeMacWindowInfo(
  helperAppPath: string | null,
  selectors: readonly string[],
  preferredWindowId?: string
): Promise<NativeMacWindowRecord | null> {
  const state = await ensureNativeMacMonitorConn(helperAppPath);
  if (!state) return null;
  const appHandle = await resolveMonitorAppHandle(state, selectors);
  if (!appHandle) return null;
  try {
    const windows = await sendNativeRpc<NativeMacWindowRecord[]>(
      state.socket,
      "listWindows",
      { appHandle },
      4000
    );
    if (!Array.isArray(windows) || windows.length === 0) return null;
    if (preferredWindowId) {
      const exact = windows.find((w) => w.windowId === preferredWindowId);
      if (exact) return exact;
    }
    return (
      windows.find((w) => w.isOnScreen && w.bounds.width >= 80 && w.bounds.height >= 80) ??
      windows.find((w) => w.bounds.width >= 80 && w.bounds.height >= 80) ??
      windows[0] ??
      null
    );
  } catch {
    for (const sel of selectors) state.appHandles.delete(sel.trim());
    return null;
  }
}

export async function captureDshNativeMacWindowPreview(
  helperAppPath: string | null,
  selectors: readonly string[],
  preferredWindowId?: string
): Promise<{ status: "ok"; data: NativeMacWindowPreviewResult } | { status: "busy" | "unavailable" }> {
  const state = await ensureNativeMacMonitorConn(helperAppPath);
  if (!state) return { status: "unavailable" };
  const appHandle = await resolveMonitorAppHandle(state, selectors);
  if (!appHandle) return { status: "unavailable" };
  let winInfo: NativeMacWindowRecord | null = null;
  try {
    const windows = await sendNativeRpc<NativeMacWindowRecord[]>(
      state.socket,
      "listWindows",
      { appHandle },
      3500
    );
    if (Array.isArray(windows) && windows.length > 0) {
      winInfo =
        (preferredWindowId ? windows.find((w) => w.windowId === preferredWindowId) : undefined) ??
        windows.find((w) => w.isOnScreen && w.bounds.width >= 80 && w.bounds.height >= 80) ??
        windows.find((w) => w.bounds.width >= 80 && w.bounds.height >= 80) ??
        windows[0] ??
        null;
    } else {
      evictMonitorAppHandles(state, selectors);
    }
  } catch {
    evictMonitorAppHandles(state, selectors);
    return { status: "unavailable" };
  }
  const targetWinId = preferredWindowId || winInfo?.windowId;
  if (!targetWinId) return { status: "unavailable" };
  try {
    const shot = await sendNativeRpc<{
      data?: string;
      pixelWidth?: number;
      pixelHeight?: number;
      windowId?: string;
      bounds?: ComputerUseWindowBounds;
    }>(state.socket, "screenshot", { appHandle, windowId: targetWinId }, 4500);
    if (typeof shot?.data !== "string" || !shot.data) return { status: "unavailable" };
    const bounds = shot.bounds ?? winInfo?.bounds ?? { x: 0, y: 0, width: 1280, height: 800 };
    return {
      status: "ok",
      data: {
        windowId: shot.windowId || targetWinId,
        appName: winInfo?.appName || selectors[0] || "桌面应用",
        title: winInfo?.title || "",
        bounds,
        pngBase64: shot.data,
        pixelWidth: typeof shot.pixelWidth === "number" ? shot.pixelWidth : Math.round(bounds.width),
        pixelHeight: typeof shot.pixelHeight === "number" ? shot.pixelHeight : Math.round(bounds.height),
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/busy|capture/i.test(msg)) return { status: "busy" };
    evictMonitorAppHandles(state, selectors);
    return { status: "unavailable" };
  }
}

export async function bringDshNativeMacWindowToFront(
  helperAppPath: string | null,
  selectors: readonly string[],
  windowId?: string
): Promise<{
  ok: boolean;
  windowId?: string;
  title?: string;
  bounds?: ComputerUseWindowBounds;
  error?: string;
}> {
  const state = await ensureNativeMacMonitorConn(helperAppPath);
  if (!state) return { ok: false, error: "未检测到原生 DSH Computer Use Helper" };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const appHandle = await resolveMonitorAppHandle(state, selectors);
    if (!appHandle) return { ok: false, error: "未能定位目标应用进程" };
    try {
      if (windowId) {
        await sendNativeRpc(state.socket, "show", { appHandle, windowId }, 4000).catch(() => {});
      }
      await sendNativeRpc(state.socket, "activate", { appHandle }, 4000);
      const info = await getDshNativeMacWindowInfo(helperAppPath, selectors, windowId);
      return {
        ok: true,
        windowId: info?.windowId ?? windowId,
        title: info?.title,
        bounds: info?.bounds,
      };
    } catch (err) {
      evictMonitorAppHandles(state, selectors);
      if (attempt === 1) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }
  return { ok: false, error: "唤出目标窗口失败" };
}

export async function launchDshNativeMacPermissionGuide(
  helperAppPath: string | null,
  kind: "accessibility" | "screen"
): Promise<{ ok: boolean; error?: string }> {
  const nativeBinary = await resolveNativeMacHelperBinary(helperAppPath);
  if (!nativeBinary) {
    return { ok: false, error: "未找到原生 DSH Computer Use Helper 可执行文件" };
  }
  closeDshNativeMacPermissionGuide();
  let socket: Socket | null = null;
  try {
    socket = await openSharedNativeSocket(nativeBinary);
    await sendNativeRpc(socket, "requestPermission", buildNativePermissionRequestParams(kind), 10_000);
    // Keep the socket alive so the native draggable guide panel remains visible while the user drags
    // DSH Computer Use.app into macOS System Settings; auto-close after idle window or on app quit.
    const keptSocket = socket;
    const timer = setTimeout(() => {
      if (activeGuideConnection?.socket === keptSocket) {
        closeDshNativeMacPermissionGuide();
      }
    }, NATIVE_GUIDE_IDLE_MS);
    timer.unref?.();
    activeGuideConnection = { socket: keptSocket, timer };
    keptSocket.once("close", () => {
      if (activeGuideConnection?.socket === keptSocket) {
        clearTimeout(activeGuideConnection.timer);
        activeGuideConnection = null;
      }
    });
    keptSocket.on("error", () => {
      if (activeGuideConnection?.socket === keptSocket) {
        closeDshNativeMacPermissionGuide();
      }
    });
    return { ok: true };
  } catch (err) {
    if (socket) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
