import type { MainRuntime } from "./MainRuntime.js";
import { veloomLogger } from "./VeloomLogger.js";

export const DEFAULT_MAX_IDLE_ACP_SESSIONS = 4;
export const DEFAULT_ACP_IDLE_TTL_MS = 15 * 60 * 1000;

const lastActivityBySession = new Map<string, number>();

export function touchAcpSessionActivity(sessionId: string, nowMs = Date.now()): void {
  lastActivityBySession.set(sessionId, nowMs);
}

export function forgetAcpSessionActivity(sessionId: string): void {
  lastActivityBySession.delete(sessionId);
}

function isLoomiManagedSessionId(sessionId: string): boolean {
  return sessionId.startsWith("loomi:") || sessionId.startsWith("loomi-scope:");
}

/**
 * Evicts idle ACP sessions past TTL or over the idle pool cap.
 * Strictly preserves any session with `entry.inTurn === true`, an entry in `rt.activeTurns`,
 * or Loomi-managed sessions (coordinated exclusively by `LoomiSessionPool`).
 */
export async function evictIdleAcpSessions(
  rt: MainRuntime,
  options?: {
    maxIdle?: number;
    ttlMs?: number;
    nowMs?: number;
    closeSession?: (sessionId: string) => Promise<void>;
  }
): Promise<string[]> {
  const maxIdle = Math.max(0, options?.maxIdle ?? DEFAULT_MAX_IDLE_ACP_SESSIONS);
  const ttlMs = Math.max(0, options?.ttlMs ?? DEFAULT_ACP_IDLE_TTL_MS);
  const nowMs = options?.nowMs ?? Date.now();

  const idleEntries: Array<{ sessionId: string; lastActive: number }> = [];
  for (const [sessionId, entry] of rt.liveSessions.entries()) {
    if (isLoomiManagedSessionId(sessionId)) continue;
    if (entry.inTurn || rt.activeTurns?.has(sessionId)) {
      touchAcpSessionActivity(sessionId, nowMs);
      continue;
    }
    const lastActive = lastActivityBySession.get(sessionId) ?? 0;
    if (lastActive === 0) {
      touchAcpSessionActivity(sessionId, nowMs);
      idleEntries.push({ sessionId, lastActive: nowMs });
    } else {
      idleEntries.push({ sessionId, lastActive });
    }
  }

  idleEntries.sort((a, b) => a.lastActive - b.lastActive);
  const toEvict = new Set<string>();
  for (const item of idleEntries) {
    if (nowMs - item.lastActive >= ttlMs) {
      toEvict.add(item.sessionId);
    }
  }
  const remainingIdle = idleEntries.filter((item) => !toEvict.has(item.sessionId));
  while (remainingIdle.length > maxIdle) {
    const oldest = remainingIdle.shift();
    if (oldest) toEvict.add(oldest.sessionId);
  }

  const closeFn =
    options?.closeSession ??
    (async (sid: string) => {
      const { disposeSessionMcpPool } = await import("./SessionMcpPool.js");
      for (const [id, pending] of rt.pendingPermissions ?? []) {
        if (pending.sessionId !== sid || pending.lifecycleOwned) continue;
        rt.pendingPermissions.delete(id);
        rt.sessionWorkflows?.clearApprovalPending(sid, id);
        pending.resolve(null);
      }
      for (const [id, pending] of rt.pendingElicitations ?? []) {
        if (pending.sessionId !== sid) continue;
        rt.pendingElicitations.delete(id);
        rt.sessionWorkflows?.clearApprovalPending(sid, id);
        pending.resolve({ action: "cancel" });
      }
      rt.deferredSessionReloads?.delete(sid);
      forgetAcpSessionActivity(sid);
      const target = rt.liveSessions.get(sid);
      if (target) {
        rt.liveSessions.delete(sid);
        await Promise.all([
          target.client.close(),
          target.closeSessionBridges?.(),
          target.authorizationFile
            ? import("@veloom/shared/SafeTrash.js")
                .then((m) => m.moveToSystemTrash(target.authorizationFile!).catch(() => {}))
                .catch(() => {})
            : Promise.resolve(),
        ]);
      }
      await disposeSessionMcpPool(sid).catch(() => {});
    });
  const evicted: string[] = [];
  for (const sid of toEvict) {
    const entry = rt.liveSessions.get(sid);
    if (!entry || entry.inTurn || rt.activeTurns?.has(sid)) continue;
    forgetAcpSessionActivity(sid);
    evicted.push(sid);
    await closeFn(sid).catch(() => {});
  }
  return evicted;
}

export function startAcpIdlePoolTimer(rt: MainRuntime, intervalMs = 5 * 60 * 1000): () => void {
  const timer = setInterval(
    () => {
      if (rt.isQuitting) return;
      void evictIdleAcpSessions(rt).catch(() => {});
    },
    Math.max(10_000, intervalMs)
  );
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Resets transient network/session state after OS sleep/wake or network changes so stale circuits,
 * Chromium HTTP pools, and dead ACP sockets never stall the user's next message.
 */
export async function resetAfterSystemResume(rt: MainRuntime): Promise<void> {
  try {
    (rt as { llmCircuitBreaker?: { reset?: () => void } }).llmCircuitBreaker?.reset?.();
    (rt as { backgroundLlmCircuitBreaker?: { reset?: () => void } }).backgroundLlmCircuitBreaker?.reset?.();
    if (process.versions.electron) {
      try {
        const { session } = await import("electron");
        const browserSession =
          typeof session?.fromPartition === "function"
            ? session.fromPartition("persist:veloom-browser")
            : null;
        await Promise.all([
          session?.defaultSession?.closeAllConnections?.().catch(() => {}),
          session?.defaultSession?.clearHostResolverCache?.().catch(() => {}),
          browserSession?.closeAllConnections?.().catch(() => {}),
          browserSession?.clearHostResolverCache?.().catch(() => {}),
        ]);
      } catch {
        // ignore in non-Electron test environments
      }
    }
    const evicted = await evictIdleAcpSessions(rt, { maxIdle: 0, ttlMs: 0 });
    veloomLogger.info("lifecycle", "系统唤醒后已完成连接池与熔断器校准", {
      evictedAcpSessions: evicted.length,
    });
  } catch (err) {
    veloomLogger.warn("lifecycle", "系统唤醒恢复检查异常", { error: err });
  }
}
