import type { BrowserWindow } from "electron";
import type { VeloomPushChannel, VeloomPushEventMap } from "../../../packages/shared/src/IpcContract.js";
import { veloomLogger } from "./VeloomLogger.js";

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function containsDangerousOwnKey(value: unknown, depth = 0, seen?: Set<object>): boolean {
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

export interface SendRendererEventOptions {
  /**
   * Optional trailing-edge coalescing window (in ms) for high-frequency progress streams.
   * Ensures rapid-fire progress updates do not saturate the Electron IPC pipe while
   * guaranteeing the latest state is always flushed at the end of the window.
   */
  coalesceMs?: number;
  /**
   * Optional sub-key within `(webContentsId, channel)` so distinct entities
   * (e.g. different `sessionId`s sharing `veloom:agent:jobsUpdated`) coalesce
   * and flush independently without overwriting or cancelling each other.
   */
  coalesceKey?: string;
}

interface CoalescedBucket {
  win: BrowserWindow;
  channel: string;
  latestPayload: unknown;
  lastSentAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const coalescedBuckets = new Map<string, CoalescedBucket>();

function deliverNow(win: BrowserWindow, channel: string, payload: unknown): boolean {
  if (!win || win.isDestroyed()) return false;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed?.()) return false;
  try {
    wc.send(channel, payload);
    return true;
  } catch (error) {
    veloomLogger.warn("ipc-push", `向渲染进程推送事件失败: ${channel}`, { channel, error });
    return false;
  }
}

/**
 * Type-safe Main -> Renderer push gateway bound to `VeloomPushEventMap` (SSOT):
 * 1. Guards against null or destroyed BrowserWindow / WebContents.
 * 2. Blocks prototype-pollution keys (__proto__/constructor/prototype) in outgoing payloads.
 * 3. Supports optional trailing-edge backpressure coalescing for bursty progress channels.
 */
export function sendTypedRendererEvent<C extends VeloomPushChannel>(
  win: BrowserWindow | null | undefined,
  channel: C,
  payload: VeloomPushEventMap[C],
  options?: SendRendererEventOptions
): boolean {
  if (!win || win.isDestroyed()) return false;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed?.()) return false;

  if (containsDangerousOwnKey(payload)) {
    veloomLogger.warn("ipc-security", "拦截含危险原型键的主推事件载荷", { channel });
    return false;
  }

  const wcId = typeof wc.id === "number" ? wc.id : 0;
  const subKey = options?.coalesceKey ? `:${options.coalesceKey}` : "";
  const key = `${wcId}:${channel}${subKey}`;
  const coalesceMs = options?.coalesceMs ?? 0;
  if (coalesceMs <= 0) {
    const existing = coalescedBuckets.get(key);
    if (existing) {
      if (existing.timer) {
        clearTimeout(existing.timer);
        existing.timer = null;
      }
      existing.latestPayload = undefined;
      coalescedBuckets.delete(key);
    }
    return deliverNow(win, channel, payload);
  }

  const now = Date.now();
  if (coalescedBuckets.size > 64) {
    for (const [k, entry] of coalescedBuckets) {
      if (!entry.timer && (entry.win.isDestroyed() || now - entry.lastSentAt > 60_000)) {
        coalescedBuckets.delete(k);
      }
    }
  }
  let bucket = coalescedBuckets.get(key);
  if (!bucket) {
    bucket = {
      win,
      channel,
      latestPayload: payload,
      lastSentAt: 0,
      timer: null,
    };
    coalescedBuckets.set(key, bucket);
  } else {
    bucket.win = win;
    bucket.latestPayload = payload;
  }

  const elapsed = now - bucket.lastSentAt;
  if (elapsed >= coalesceMs && !bucket.timer) {
    bucket.lastSentAt = now;
    bucket.latestPayload = undefined;
    return deliverNow(win, channel, payload);
  }

  if (!bucket.timer) {
    const remaining = Math.max(1, coalesceMs - elapsed);
    const activeBucket = bucket;
    activeBucket.timer = setTimeout(() => {
      activeBucket.timer = null;
      activeBucket.lastSentAt = Date.now();
      const pendingPayload = activeBucket.latestPayload;
      activeBucket.latestPayload = undefined;
      deliverNow(activeBucket.win, activeBucket.channel, pendingPayload);
      if (coalescedBuckets.get(key) === activeBucket) {
        coalescedBuckets.delete(key);
      }
    }, remaining);
    activeBucket.timer.unref?.();
  }
  return true;
}

export function flushCoalescedRendererEvents(): void {
  for (const [key, bucket] of coalescedBuckets.entries()) {
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
      deliverNow(bucket.win, bucket.channel, bucket.latestPayload);
    }
    coalescedBuckets.delete(key);
  }
}
