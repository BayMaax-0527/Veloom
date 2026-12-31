import { hash } from "@veloom/context-loom/core/Contracts";
import type { LiteView } from "@veloom/shared/LoomLite.js";
import { isLocalOnlyModelEndpoint } from "@veloom/shared/PrivacyRouting.js";
import type { ProjectRecord } from "@veloom/shared/Types.js";
import type { Access } from "./CoreAccess.js";
import type { MainRuntime } from "./MainRuntime.js";
import { closeLiveSession } from "./MainRuntimeEnv.js";
import { disposeSessionMcpPool } from "./SessionMcpPool.js";
import { resolveDefaultPersonalProject } from "./UserDataIsolation.js";

export function computeLoomiExecutionScopes(params: {
  providerId: string;
  modelId: string | null | undefined;
  thoughtLevel: string | null | undefined;
  modeId?: string | null;
  credentialFingerprint: string | null;
  projectScope: [string, string] | null;
  domain: LiteView["turns"][number]["domain"];
  ownerName: string;
  bindings: Access["auth"]["bindings"];
  paused?: readonly string[];
}): { poolSessionKey: string; historyGrantScope: string; legacyScope: string } {
  const poolScope = hash(
    "conversation-pool-scope",
    params.providerId,
    params.modelId ?? null,
    params.thoughtLevel ?? null,
    params.modeId ?? null,
    params.credentialFingerprint,
    params.projectScope,
    params.domain,
    params.ownerName,
    params.bindings,
    params.paused
  );
  const historyGrantScope = hash(
    "conversation-grant-scope",
    params.providerId,
    params.credentialFingerprint,
    params.projectScope,
    params.domain,
    params.ownerName,
    params.bindings
  );
  const legacyScope = hash(
    "conversation-scope",
    params.providerId,
    params.modelId ?? null,
    params.thoughtLevel ?? null,
    params.credentialFingerprint,
    params.projectScope,
    params.domain,
    params.ownerName,
    params.bindings,
    params.paused
  );
  return {
    poolSessionKey: loomiScopeSessionKey(poolScope),
    historyGrantScope,
    legacyScope,
  };
}

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_HOT_LOOMI_SESSIONS = 4;

interface ScopeQueueEntry {
  tail: Promise<void>;
  activeCount: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastUsedAt: number;
}

interface PoolState {
  scopes: Map<string, ScopeQueueEntry>;
  idleTimeoutMs: number;
  maxSessions: number;
}

const pools = new WeakMap<MainRuntime, PoolState>();

function getPool(rt: MainRuntime): PoolState {
  let state = pools.get(rt);
  if (!state) {
    state = {
      scopes: new Map(),
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      maxSessions: MAX_HOT_LOOMI_SESSIONS,
    };
    pools.set(rt, state);
  }
  return state;
}

export function loomiScopeSessionKey(scope: string): string {
  return `loomi-scope:${scope}`;
}

export function isLoomiSessionId(sessionId?: string | null): boolean {
  return Boolean(sessionId && (sessionId.startsWith("loomi:") || sessionId.startsWith("loomi-scope:")));
}

export function configureLoomiSessionPoolForTest(
  rt: MainRuntime,
  opts: { idleTimeoutMs?: number; maxSessions?: number }
): void {
  const pool = getPool(rt);
  if (typeof opts.idleTimeoutMs === "number") pool.idleTimeoutMs = opts.idleTimeoutMs;
  if (typeof opts.maxSessions === "number") pool.maxSessions = opts.maxSessions;
}

function clearIdleTimer(entry: ScopeQueueEntry): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

async function evictIdleEntry(
  rt: MainRuntime,
  pool: PoolState,
  key: string,
  entry: ScopeQueueEntry
): Promise<void> {
  if (pool.scopes.get(key) !== entry || entry.activeCount > 0) return;
  clearIdleTimer(entry);
  let releaseEvict!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseEvict = resolve;
  });
  const previous = entry.tail;
  entry.tail = previous.then(() => gate);
  try {
    await previous;
    if (pool.scopes.get(key) !== entry || entry.activeCount > 0) return;
    rt.apiSessionApprovedPermissions.delete(key);
    await disposeSessionMcpPool(key).catch(() => {});
    await closeLiveSession(rt, key).catch(() => {});
    if (pool.scopes.get(key) === entry && entry.activeCount === 0) {
      pool.scopes.delete(key);
    }
  } finally {
    releaseEvict();
  }
}

async function evictOverflowSessions(rt: MainRuntime, keepSessionKey: string): Promise<void> {
  const pool = getPool(rt);
  const idleKeys: Array<{ key: string; lastUsedAt: number; entry: ScopeQueueEntry }> = [];
  for (const [key, entry] of pool.scopes) {
    if (key === keepSessionKey || entry.activeCount > 0) continue;
    if (rt.liveSessions.has(key)) {
      idleKeys.push({ key, lastUsedAt: entry.lastUsedAt, entry });
    }
  }
  const activeOrKept = Array.from(rt.liveSessions.keys()).filter(
    (k) =>
      k.startsWith("loomi-scope:") && (k === keepSessionKey || (pool.scopes.get(k)?.activeCount ?? 0) > 0)
  ).length;
  const maxIdleAllowed = Math.max(0, pool.maxSessions - activeOrKept);
  if (idleKeys.length <= maxIdleAllowed) return;
  idleKeys.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  const toEvict = idleKeys.slice(0, idleKeys.length - maxIdleAllowed);
  for (const item of toEvict) {
    await evictIdleEntry(rt, pool, item.key, item.entry);
  }
}

/**
 * Serializes turns targeting the same `loomi-scope:<scope>` hot ACP session while
 * allowing turns on distinct scopes to run concurrently. Cancelling `signal`
 * while queued immediately aborts waiting without corrupting the active turn.
 */
export async function runInLoomiScopePool<T>(
  rt: MainRuntime,
  loomSessionKey: string,
  signal: AbortSignal,
  task: () => Promise<T>
): Promise<T> {
  signal.throwIfAborted();
  const pool = getPool(rt);
  let entry = pool.scopes.get(loomSessionKey);
  if (!entry) {
    entry = {
      tail: Promise.resolve(),
      activeCount: 0,
      idleTimer: null,
      lastUsedAt: Date.now(),
    };
    pool.scopes.set(loomSessionKey, entry);
  }
  clearIdleTimer(entry);
  entry.activeCount++;
  entry.lastUsedAt = Date.now();

  const previous = entry.tail;
  let releaseTurn!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  entry.tail = previous.then(() => gate);

  try {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new Error("已停止"));
        return;
      }
      const onAbort = () => reject(signal.reason ?? new Error("已停止"));
      signal.addEventListener("abort", onAbort, { once: true });
      void previous.then(() => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(signal.reason ?? new Error("已停止"));
        else resolve();
      });
    });

    signal.throwIfAborted();
    await evictOverflowSessions(rt, loomSessionKey);
    return await task();
  } finally {
    entry.activeCount = Math.max(0, entry.activeCount - 1);
    entry.lastUsedAt = Date.now();
    releaseTurn();
    if (entry.activeCount === 0) {
      const hasSessionState =
        rt.liveSessions.has(loomSessionKey) || rt.apiSessionApprovedPermissions.has(loomSessionKey);
      if (hasSessionState) {
        const currentEntry = entry;
        currentEntry.idleTimer = setTimeout(() => {
          currentEntry.idleTimer = null;
          void evictIdleEntry(rt, pool, loomSessionKey, currentEntry);
        }, pool.idleTimeoutMs);
        currentEntry.idleTimer.unref?.();
      } else if (pool.scopes.get(loomSessionKey) === entry) {
        pool.scopes.delete(loomSessionKey);
      }
    }
  }
}

/** Schedules idle cleanup for Direct-API scope approval caches without blocking concurrent turns. */
export function touchLoomiApiScope(rt: MainRuntime, loomSessionKey: string): void {
  const pool = getPool(rt);
  let entry = pool.scopes.get(loomSessionKey);
  if (!entry) {
    if (!rt.apiSessionApprovedPermissions.has(loomSessionKey)) return;
    entry = {
      tail: Promise.resolve(),
      activeCount: 0,
      idleTimer: null,
      lastUsedAt: Date.now(),
    };
    pool.scopes.set(loomSessionKey, entry);
  }
  entry.lastUsedAt = Date.now();
  if (entry.activeCount > 0) return;
  clearIdleTimer(entry);
  if (rt.liveSessions.has(loomSessionKey) || rt.apiSessionApprovedPermissions.has(loomSessionKey)) {
    const currentEntry = entry;
    currentEntry.idleTimer = setTimeout(() => {
      currentEntry.idleTimer = null;
      void evictIdleEntry(rt, pool, loomSessionKey, currentEntry);
    }, pool.idleTimeoutMs);
    currentEntry.idleTimer.unref?.();
  } else if (pool.scopes.get(loomSessionKey) === entry) {
    pool.scopes.delete(loomSessionKey);
  }
}

export async function disposeLoomiSessionPool(rt: MainRuntime): Promise<void> {
  const pool = pools.get(rt);
  if (!pool) return;
  const keys = [...pool.scopes.keys()];
  for (const entry of pool.scopes.values()) clearIdleTimer(entry);
  pool.scopes.clear();
  for (const key of keys) {
    rt.apiSessionApprovedPermissions.delete(key);
    await disposeSessionMcpPool(key).catch(() => {});
    await closeLiveSession(rt, key).catch(() => {});
  }
}

export { isLocalOnlyModelEndpoint };

export async function ensureDefaultPersonalProject(rt: MainRuntime): Promise<ProjectRecord | null> {
  return resolveDefaultPersonalProject(rt.db);
}
