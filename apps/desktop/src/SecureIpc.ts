import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as electron from "electron";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import type { z } from "zod";
import type { IpcInvokeArgs, IpcInvokeResult, VeloomTypedInvokeChannel } from "@veloom/shared/IpcContract.js";
import { canonicalPathsEqualSync } from "@veloom/shared/WinFsHelpers.js";
import { isDetachedWorkbenchWindowId, type WorkbenchWindowId } from "@veloom/shared/WorkbenchWindowTypes.js";
import { isAllowedIpcSenderUrl, resolveTrustedDevUrl } from "./CrashGuardPolicy.js";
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

export type IpcTrustScope =
  "main-only" | "loomi-only" | "main-or-loomi" | "workbench-only" | "main-or-workbench" | "all-windows";

export interface SecureIpcOptions {
  scope?: IpcTrustScope;
  denyMessage?: string;
  onDeny?: () => unknown;
  argsSchema?: z.ZodType;
}

export function isWindowMainFrame(
  rt: MainRuntime,
  win: BrowserWindow | null | undefined,
  event: IpcMainInvokeEvent
): boolean {
  if (!win || win.isDestroyed()) return false;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed?.() || !event.senderFrame) return false;
  if (!(event.sender === wc && event.senderFrame === wc.mainFrame)) return false;
  const rawFrameUrl = event.senderFrame.url;
  if (typeof rawFrameUrl !== "string") {
    return !process.versions.electron;
  }
  const allowedEntryFileUrl = rt.appRoot
    ? pathToFileURL(join(rt.appRoot, "dist", "ui", "index.html")).href
    : null;
  const isPackaged = Boolean((electron as { app?: { isPackaged?: boolean } }).app?.isPackaged);
  const devUrl = resolveTrustedDevUrl(isPackaged);
  if (!isAllowedIpcSenderUrl(rawFrameUrl, devUrl, allowedEntryFileUrl)) return false;
  return true;
}

const MAX_IPC_PAYLOAD_BYTES = 32 * 1024 * 1024;

function estimateIpcPayloadBytes(value: unknown, seen: WeakSet<object>, limit: number): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return value.length * 2;
  if (typeof value === "number" || typeof value === "boolean") return 8;
  if (typeof value === "bigint") return 16;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (typeof value !== "object") return 0;
  if (seen.has(value)) return 0;
  seen.add(value);
  let total = 0;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      total += estimateIpcPayloadBytes(value[i], seen, limit - total);
      if (total > limit) return total;
    }
    return total;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    total += key.length * 2;
    total += estimateIpcPayloadBytes((value as Record<string, unknown>)[key], seen, limit - total);
    if (total > limit) return total;
  }
  return total;
}

export function isTrustedIpcEvent(
  rt: MainRuntime,
  event: IpcMainInvokeEvent,
  scope: IpcTrustScope = "main-only"
): boolean {
  const isMain = isWindowMainFrame(rt, rt.mainWindow, event);
  const isLoomi = isWindowMainFrame(rt, rt.loomiPopup, event);
  const isWb = Boolean(rt.workbenchHub?.isWindowMainFrame(event));
  switch (scope) {
    case "main-only":
      return isMain;
    case "loomi-only":
      return isLoomi;
    case "main-or-loomi":
      return isMain || isLoomi;
    case "workbench-only":
      return isWb;
    case "main-or-workbench":
      return isMain || isWb;
    case "all-windows":
      return isMain || isLoomi || isWb;
  }
}

export function resolveIpcSenderWindowId(
  rt: MainRuntime,
  event: IpcMainInvokeEvent
): WorkbenchWindowId | null {
  if (isWindowMainFrame(rt, rt.mainWindow, event)) return "main";
  return rt.workbenchHub?.resolveWindowIdForEvent(event) ?? null;
}

/**
 * Enforces that a detached workbench window (`det-*`) can ONLY access project paths
 * belonging to its server-pinned `projectRoot` (fail-closed when unbound).
 */
export function assertDetachedWindowProjectRoot(
  rt: MainRuntime,
  event: IpcMainInvokeEvent,
  targetProjectRoot: string
): void {
  const senderWindowId = resolveIpcSenderWindowId(rt, event);
  if (senderWindowId === "main") return;
  if (!senderWindowId) {
    throw new Error("未授权窗口无权访问项目文件");
  }
  if (!isDetachedWorkbenchWindowId(senderWindowId)) return;
  const senderRoot = rt.workbenchHub?.getState(senderWindowId).group.projectRoot;
  if (!senderRoot) {
    throw new Error("当前独立工作台窗口未绑定项目，无权访问项目文件");
  }
  if (!canonicalPathsEqualSync(senderRoot, targetProjectRoot)) {
    throw new Error("独立工作台窗口无权跨项目访问其他项目资源");
  }
}

/**
 * Enforces that a detached workbench window (`det-*`) can ONLY access sessions,
 * sidechats, subagents, or surfaces belonging to its server-pinned `projectId`.
 */
export function assertDetachedWindowSessionScope(
  rt: MainRuntime,
  event: IpcMainInvokeEvent,
  sessionId: string | null | undefined
): void {
  const senderWindowId = resolveIpcSenderWindowId(rt, event);
  if (senderWindowId === "main") return;
  if (!senderWindowId) {
    throw new Error("未授权窗口无权访问会话资源");
  }
  if (!isDetachedWorkbenchWindowId(senderWindowId)) return;
  const senderProjectId = rt.workbenchHub?.getState(senderWindowId).group.projectId;
  if (!senderProjectId || !sessionId) {
    throw new Error("当前独立工作台窗口未绑定项目，无权访问会话资源");
  }
  const sess = rt.db?.getSession?.(sessionId);
  if (!sess || sess.projectId !== senderProjectId) {
    throw new Error("独立工作台窗口无权跨项目访问其他项目的会话或子代理");
  }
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

  electron.ipcMain.handle(channel, async (event, ...rawArgs: unknown[]) => {
    const traceId = createTraceId();
    if (!isTrustedIpcEvent(rt, event, scope)) {
      veloomLogger.warn("ipc-security", "拒绝未授权窗口的 IPC 调用", { channel, scope }, traceId);
      if (options.onDeny) return options.onDeny();
      throw new Error(denyMessage);
    }
    if (estimateIpcPayloadBytes(rawArgs, new WeakSet(), MAX_IPC_PAYLOAD_BYTES) > MAX_IPC_PAYLOAD_BYTES) {
      veloomLogger.warn("ipc-security", "拦截超限载荷的 IPC 调用", { channel }, traceId);
      throw new Error("请求载荷超过安全上限");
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
