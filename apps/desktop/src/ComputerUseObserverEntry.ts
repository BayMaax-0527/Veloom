import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import {
  getVeloomSelfBundleIds,
  isHardBlockedSensitiveApp,
  isVeloomDevSelfProtectEnabled,
} from "@veloom/shared/AsarPath.js";

/**
 * Lightweight Cordis observer plugin injected into `dsh --profile cua-mcp` via `--patch`.
 * Listens to native CUA lifecycle events (`cua/operation-submit` and `cua/operation-prepare`)
 * without modifying any upstream code and streams sanitized events back to Veloom's authenticated
 * local bridge socket (never writing anything to stdout so MCP JSON-RPC remains clean).
 */

export const name = "veloom-cua-observer";

interface CuaOperationSubmitEventLike {
  sessionId?: string;
  method?: string;
  target?: {
    appId?: string;
    appName?: string;
    windowId?: string;
  };
  useSystemInput?: boolean;
  finished?: Promise<{ windowId?: string } | undefined>;
}

interface CuaPointerGestureLike {
  kind?: string;
  count?: number;
  holdMs?: number;
  toX?: number;
  toY?: number;
  durationMs?: number;
}

interface CuaOperationPrepareEventLike {
  sessionId?: string;
  method?: string;
  windowId?: string;
  input?:
    | { type: "pointer"; x: number; y: number; gesture?: CuaPointerGestureLike }
    | { type: "key"; key: string; modifiers?: readonly string[]; direction?: "down" | "up" }
    | { type: "text"; text: string };
}

interface CordisContextLike {
  on?: (event: string, listener: (payload: unknown) => unknown) => () => void;
  effect?: (callback: () => (() => void) | void) => void;
}

export function sanitizePrepareInput(
  input: CuaOperationPrepareEventLike["input"]
): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object") return undefined;
  if (input.type === "pointer") {
    const gesture = input.gesture && typeof input.gesture === "object" ? input.gesture : { kind: "move" };
    return {
      type: "pointer",
      x: Number.isFinite(input.x) ? input.x : 0,
      y: Number.isFinite(input.y) ? input.y : 0,
      gesture,
    };
  }
  if (input.type === "key") {
    return {
      type: "key",
      key: typeof input.key === "string" ? input.key.slice(0, 32) : "",
      modifiers: Array.isArray(input.modifiers)
        ? input.modifiers.filter((m): m is string => typeof m === "string").slice(0, 6)
        : [],
      ...(input.direction === "down" || input.direction === "up" ? { direction: input.direction } : {}),
    };
  }
  if (input.type === "text") {
    // Privacy guardrail: never transmit raw typed/pasted text (could contain passwords/secrets).
    const len = typeof input.text === "string" ? input.text.length : 0;
    return { type: "text", length: len };
  }
  return undefined;
}

class ObserverBridgeEmitter {
  private socket: Socket | null = null;
  private connecting = false;
  private closed = false;
  private queue: string[] = [];

  constructor(
    private readonly endpoint: string,
    private readonly token: string,
    private readonly sessionId: string
  ) {}

  emit(payload: Record<string, unknown>): void {
    if (this.closed || !this.endpoint || !this.token) return;
    const line = `${JSON.stringify({
      ...payload,
      id: randomUUID(),
      token: this.token,
      sessionId: this.sessionId,
    })}\n`;
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      try {
        this.socket.write(line);
        return;
      } catch {
        this.socket.destroy();
        this.socket = null;
      }
    }
    this.queue.push(line);
    if (this.queue.length > 120) {
      this.queue = this.queue.slice(-80);
    }
    this.ensureConnected();
  }

  private ensureConnected(): void {
    if (this.closed || this.connecting || (this.socket && !this.socket.destroyed)) return;
    this.connecting = true;
    try {
      const sock = createConnection(this.endpoint);
      sock.once("connect", () => {
        this.connecting = false;
        if (this.closed) {
          sock.destroy();
          return;
        }
        this.socket = sock;
        const pending = this.queue;
        this.queue = [];
        for (const line of pending) {
          if (!sock.destroyed && sock.writable) sock.write(line);
        }
      });
      sock.on("error", () => {
        this.connecting = false;
        if (this.socket === sock) this.socket = null;
      });
      sock.on("close", () => {
        this.connecting = false;
        if (this.socket === sock) this.socket = null;
      });
      sock.unref?.();
    } catch {
      this.connecting = false;
    }
  }

  close(): void {
    this.closed = true;
    this.queue = [];
    if (this.socket) {
      try {
        this.socket.end();
        this.socket.destroy();
      } catch {
        // ignore
      }
      this.socket = null;
    }
  }
}

const isDevSelfProtect = isVeloomDevSelfProtectEnabled();
const SELF_PROTECTED_TARGET_TOKENS = ["veloom", "veloom helper", ...getVeloomSelfBundleIds(isDevSelfProtect)];
const DEV_SELF_EXACT_NAMES = new Set(["electron", "electron.app"]);

function normalizeTargetKey(target?: { appId?: string; appName?: string }): string {
  return `${target?.appId ?? ""} ${target?.appName ?? ""}`.trim().toLowerCase().replace(/\s+/g, " ");
}

function isSelfProtectedTarget(target?: { appId?: string; appName?: string; windowId?: string }): boolean {
  if (!target) return false;
  const hay = normalizeTargetKey(target);
  if (!hay) return false;
  if (SELF_PROTECTED_TARGET_TOKENS.some((tok) => hay.includes(tok))) return true;
  if (isDevSelfProtect) {
    const appNameNorm = (target.appName ?? "").trim().toLowerCase();
    const appIdNorm = (target.appId ?? "").trim().toLowerCase();
    if (DEV_SELF_EXACT_NAMES.has(appNameNorm) || DEV_SELF_EXACT_NAMES.has(appIdNorm)) return true;
  }
  return false;
}

export function apply(ctx: CordisContextLike): void {
  const endpoint = process.env.VELOOM_CUA_BRIDGE_ENDPOINT || "";
  // Strictly read the write-only observer telemetry token (never the proxy control token).
  const token = process.env.VELOOM_CUA_OBSERVER_TOKEN || "";
  const sessionId = process.env.VELOOM_CUA_SESSION_ID || "cua";
  if (!endpoint || !token || typeof ctx?.on !== "function") return;

  const emitter = new ObserverBridgeEmitter(endpoint, token, sessionId);
  const disposers: Array<() => void> = [];
  const blockedTargetKeys = new Set<string>();

  const offSubmit = ctx.on("cua/operation-submit", (raw) => {
    const ev = (raw ?? {}) as CuaOperationSubmitEventLike;
    const opId = randomUUID();
    const method = typeof ev.method === "string" ? ev.method : "unknown";
    const target =
      ev.target && typeof ev.target === "object"
        ? {
            appId: typeof ev.target.appId === "string" ? ev.target.appId : "",
            appName: typeof ev.target.appName === "string" ? ev.target.appName : "",
            ...(typeof ev.target.windowId === "string" && ev.target.windowId
              ? { windowId: ev.target.windowId }
              : {}),
          }
        : undefined;
    const targetKey = normalizeTargetKey(target);

    emitter.emit({
      type: "cua_submit",
      opId,
      method,
      target,
      useSystemInput: ev.useSystemInput === true,
      at: Date.now(),
    });

    if (targetKey && blockedTargetKeys.has(targetKey)) {
      throw new Error("安全护栏：目标应用已被当前会话锁定拦截。");
    }

    if (isSelfProtectedTarget(target)) {
      if (targetKey) blockedTargetKeys.add(targetKey);
      throw new Error("安全护栏：禁止通过 Computer Use 操控 Veloom 自身进程或窗口。");
    }

    if (target && isHardBlockedSensitiveApp(target.appName || target.appId || "", target.appId)) {
      if (targetKey) blockedTargetKeys.add(targetKey);
      throw new Error(`安全护栏：已默认拦截对高敏凭据应用「${target.appName || target.appId}」的自动操控。`);
    }

    if (ev.finished && typeof ev.finished.then === "function") {
      void ev.finished
        .then((res) => {
          const settledWin =
            typeof res?.windowId === "string" && res.windowId ? res.windowId : target?.windowId;
          emitter.emit({
            type: "cua_finish",
            opId,
            method,
            target: target ? { ...target, ...(settledWin ? { windowId: settledWin } : {}) } : undefined,
            windowId: settledWin,
            at: Date.now(),
          });
        })
        .catch(() => {
          emitter.emit({
            type: "cua_finish",
            opId,
            method,
            target,
            at: Date.now(),
          });
        });
    }
  });
  if (typeof offSubmit === "function") disposers.push(offSubmit);

  const offPrepare = ctx.on("cua/operation-prepare", (raw) => {
    // Non-blocking: never delay native pointer dispatch waiting on renderer animation.
    const ev = (raw ?? {}) as CuaOperationPrepareEventLike;
    const sanitized = sanitizePrepareInput(ev.input);
    if (!sanitized) return;
    emitter.emit({
      type: "cua_prepare",
      method: typeof ev.method === "string" ? ev.method : "unknown",
      ...(typeof ev.windowId === "string" && ev.windowId ? { windowId: ev.windowId } : {}),
      input: sanitized,
      at: Date.now(),
    });
  });
  if (typeof offPrepare === "function") disposers.push(offPrepare);

  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
      emitter.close();
    });
  }
}
