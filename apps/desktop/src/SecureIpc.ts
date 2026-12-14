import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import type { z } from "zod";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "./IpcSchemas.js";
import type { MainRuntime } from "./MainRuntime.js";
import { createTraceId, veloomLogger } from "./VeloomLogger.js";

export type IpcTrustScope = "main-only" | "main-or-quick-capture";

export interface SecureIpcOptions {
  scope?: IpcTrustScope;
  denyMessage?: string;
  onDeny?: () => unknown;
  argsSchema?: z.ZodType;
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function containsDangerousOwnKey(value: unknown, depth = 0, seen?: Set<object>): boolean {
  if (depth > 16 || value === null || typeof value !== "object") return false;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer) return false;
  const tracker = seen ?? new Set<object>();
  if (tracker.has(value)) return false;
  tracker.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsDangerousOwnKey(item, depth + 1, tracker)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) return true;
    if (containsDangerousOwnKey((value as Record<string, unknown>)[key], depth + 1, tracker)) return true;
  }
  return false;
}

function isWindowMainFrame(win: BrowserWindow | null | undefined, event: IpcMainInvokeEvent): boolean {
  if (!win || win.isDestroyed()) return false;
  const wc = win.webContents;
  if (!wc) return false;
  return event.sender === wc && event.senderFrame === wc.mainFrame;
}

export function isTrustedIpcEvent(
  rt: MainRuntime,
  event: IpcMainInvokeEvent,
  scope: IpcTrustScope = "main-only"
): boolean {
  if (isWindowMainFrame(rt.mainWindow, event)) return true;
  if (scope === "main-or-quick-capture" && isWindowMainFrame(rt.quickCaptureWindow, event)) return true;
  return false;
}

/**
 * Registers an Electron IPC invoke handler behind Veloom's default-secure gateway:
 * 1. Verifies senderFrame belongs to an authorized Veloom BrowserWindow mainFrame (fail-closed).
 * 2. Rejects prototype-pollution keys (__proto__/constructor/prototype) in incoming arguments.
 * 3. Runs optional Zod runtime argument validation when provided.
 * 4. Emits redacted structured audit/error logs with a per-call traceId on rejection or failure.
 */
export function registerSecureIpc<TArgs extends unknown[], TResult>(
  rt: MainRuntime,
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult | Promise<TResult>,
  options: SecureIpcOptions = {}
): void {
  const scope = options.scope ?? "main-only";
  const denyMessage = options.denyMessage ?? `未授权窗口禁止调用通道 ${channel}`;

  ipcMain.handle(channel, async (event, ...rawArgs: unknown[]) => {
    const traceId = createTraceId();
    if (!isTrustedIpcEvent(rt, event, scope)) {
      veloomLogger.warn("ipc-security", "拒绝未授权窗口的 IPC 调用", { channel, scope }, traceId);
      if (options.onDeny) return options.onDeny();
      throw new Error(denyMessage);
    }
    if (containsDangerousOwnKey(rawArgs)) {
      veloomLogger.warn("ipc-security", "拦截含危险原型键的 IPC 入参", { channel }, traceId);
      throw new Error("请求参数包含非法键名");
    }
    let validatedArgs = rawArgs;
    const effectiveSchema = options.argsSchema ?? DEFAULT_IPC_ARGS_SCHEMAS[channel];
    if (effectiveSchema) {
      const parsed = effectiveSchema.safeParse(rawArgs);
      if (!parsed.success) {
        veloomLogger.warn(
          "ipc-validation",
          "IPC 入参未通过结构校验",
          { channel, issues: parsed.error.issues.slice(0, 4).map((i) => i.message) },
          traceId
        );
        throw new Error(`参数格式无效（${channel}）`);
      }
      validatedArgs = Array.isArray(parsed.data) ? parsed.data : [parsed.data];
    }

    const startedAt = Date.now();
    try {
      return await handler(event, ...(validatedArgs as TArgs));
    } catch (error) {
      veloomLogger.error(
        "ipc",
        `IPC 调用异常: ${channel}`,
        { channel, durationMs: Date.now() - startedAt, error },
        traceId
      );
      throw error;
    }
  });
}

export function createScopedIpcRegistrar(rt: MainRuntime, defaultScope: IpcTrustScope = "main-only") {
  return function handle<TArgs extends unknown[], TResult>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult | Promise<TResult>,
    options?: SecureIpcOptions
  ): void {
    registerSecureIpc(rt, channel, handler, { scope: defaultScope, ...options });
  };
}
