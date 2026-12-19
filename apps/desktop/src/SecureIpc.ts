import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import type { z } from "zod";
import type {
  IpcInvokeArgs,
  IpcInvokeResult,
  VeloomTypedInvokeChannel,
} from "../../../packages/shared/src/IpcContract.js";
import { isAllowedMainWindowUrl } from "./CrashGuardPolicy.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "./IpcSchemas.js";
import type { MainRuntime } from "./MainRuntime.js";
import {
  containsDangerousOwnKey,
  flushCoalescedRendererEvents,
  type SendRendererEventOptions,
  sendTypedRendererEvent,
} from "./SecureIpcPush.js";
import { createTraceId, veloomLogger } from "./VeloomLogger.js";

export {
  containsDangerousOwnKey,
  flushCoalescedRendererEvents,
  type SendRendererEventOptions,
  sendTypedRendererEvent,
};

export type IpcTrustScope = "main-only" | "loomi-only" | "main-or-loomi";

export interface SecureIpcOptions {
  scope?: IpcTrustScope;
  denyMessage?: string;
  onDeny?: () => unknown;
  argsSchema?: z.ZodType;
}

function isWindowMainFrame(
  rt: MainRuntime,
  win: BrowserWindow | null | undefined,
  event: IpcMainInvokeEvent
): boolean {
  if (!win || win.isDestroyed()) return false;
  const wc = win.webContents;
  if (!wc) return false;
  if (!(event.sender === wc && event.senderFrame === wc.mainFrame)) return false;
  const frameUrl = typeof event.senderFrame?.url === "string" ? event.senderFrame.url : "";
  if (frameUrl) {
    const allowedEntryFileUrl = rt.appRoot
      ? pathToFileURL(join(rt.appRoot, "dist", "ui", "index.html")).href
      : null;
    if (!isAllowedMainWindowUrl(frameUrl, process.env.VELOOM_DEV_URL, allowedEntryFileUrl)) return false;
  }
  return true;
}

export function isTrustedIpcEvent(
  rt: MainRuntime,
  event: IpcMainInvokeEvent,
  scope: IpcTrustScope = "main-only"
): boolean {
  return (
    ((scope === "main-only" || scope === "main-or-loomi") && isWindowMainFrame(rt, rt.mainWindow, event)) ||
    ((scope === "loomi-only" || scope === "main-or-loomi") && isWindowMainFrame(rt, rt.loomiPopup, event))
  );
}

/**
 * Registers an Electron IPC invoke handler behind Veloom's default-secure gateway:
 * 1. Verifies senderFrame belongs to an authorized Veloom BrowserWindow mainFrame (fail-closed).
 * 2. Rejects prototype-pollution keys (__proto__/constructor/prototype) in incoming arguments.
 * 3. Runs Zod runtime argument validation (inline argsSchema or DEFAULT_IPC_ARGS_SCHEMAS).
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

/**
 * Compile-time SSOT wrapper around `registerSecureIpc` enforcing exact parameter tuple
 * and return type alignment with `VeloomInvokeContractMap` (`BridgeTypes.ts`).
 */
export function registerTypedIpc<C extends VeloomTypedInvokeChannel>(
  rt: MainRuntime,
  channel: C,
  handler: (
    event: IpcMainInvokeEvent,
    ...args: IpcInvokeArgs<C>
  ) => IpcInvokeResult<C> | Promise<IpcInvokeResult<C>>,
  options: SecureIpcOptions = {}
): void {
  registerSecureIpc<IpcInvokeArgs<C>, IpcInvokeResult<C>>(rt, channel, handler, options);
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
