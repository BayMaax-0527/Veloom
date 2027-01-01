import type { TurnTaintGuard } from "./TurnTaintGuard.js";

const guardsByRuntime = new WeakMap<object, Map<string, TurnTaintGuard>>();

function getRuntimeMap(rt: object): Map<string, TurnTaintGuard> {
  let map = guardsByRuntime.get(rt);
  if (!map) {
    map = new Map<string, TurnTaintGuard>();
    guardsByRuntime.set(rt, map);
  }
  return map;
}

function normalizeKeys(keys: string | readonly string[]): string[] {
  const raw = typeof keys === "string" ? [keys] : keys;
  const out: string[] = [];
  for (const key of raw) {
    const clean = key.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/**
 * Registers the active `TurnTaintGuard` for one or more session/pool keys on a runtime
 * so protocol-level bridges (e.g. `ComputerUseApprovalBridge`) can enforce Lethal-Trifecta
 * taint gating uniformly across Direct API, Loomi, Subagent, and ACP turns without
 * depending solely on `rt.liveSessions` (which only tracks ACP sessions).
 *
 * Returns an idempotent unregister callback that safely removes only this guard instance.
 */
export function registerActiveTurnTaintGuard(
  rt: object,
  keys: string | readonly string[],
  guard: TurnTaintGuard
): () => void {
  const normalized = normalizeKeys(keys);
  if (normalized.length === 0) return () => {};
  const map = getRuntimeMap(rt);
  for (const key of normalized) {
    map.set(key, guard);
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    clearActiveTurnTaintGuard(rt, normalized, guard);
  };
}

/**
 * Looks up the first registered active `TurnTaintGuard` matching the supplied keys.
 */
export function getActiveTurnTaintGuard(
  rt: object,
  ...keys: Array<string | undefined | null>
): TurnTaintGuard | undefined {
  const map = guardsByRuntime.get(rt);
  if (!map) return undefined;
  for (const raw of keys) {
    const key = raw?.trim();
    if (!key) continue;
    const guard = map.get(key);
    if (guard) return guard;
  }
  return undefined;
}

/**
 * Clears active `TurnTaintGuard` registrations for `keys`. When `expectedGuard` is provided,
 * a key is deleted only if it still points to that exact instance (preventing stale cleanup
 * from clobbering a newer overlapping turn).
 */
export function clearActiveTurnTaintGuard(
  rt: object,
  keys: string | readonly string[],
  expectedGuard?: TurnTaintGuard
): void {
  const map = guardsByRuntime.get(rt);
  if (!map) return;
  for (const key of normalizeKeys(keys)) {
    if (!expectedGuard || map.get(key) === expectedGuard) {
      map.delete(key);
    }
  }
}

/**
 * Returns true if any registered guard for the supplied keys is currently tainted.
 */
export function isAnyActiveTurnTainted(rt: object, ...keys: Array<string | undefined | null>): boolean {
  const map = guardsByRuntime.get(rt);
  if (!map) return false;
  for (const raw of keys) {
    const key = raw?.trim();
    if (!key) continue;
    if (map.get(key)?.isTainted()) return true;
  }
  return false;
}
