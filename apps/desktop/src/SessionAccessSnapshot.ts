import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import type { MainRuntime } from "./MainRuntime.js";

const sessionAccessSnapshots = new WeakMap<MainRuntime, Map<string, TaskAccess>>();
const inboxItemAccessMap = new WeakMap<object, TaskAccess>();

function getRuntimeMap(rt: MainRuntime): Map<string, TaskAccess> {
  let map = sessionAccessSnapshots.get(rt);
  if (!map) {
    map = new Map<string, TaskAccess>();
    sessionAccessSnapshots.set(rt, map);
  }
  return map;
}

export function hasRestrictiveTaskAccess(access?: TaskAccess | null): boolean {
  if (!access) return false;
  return Boolean(
    access.readOnly || access.noNetwork || access.noCommands || access.noExtensions || access.noDesktop
  );
}

/**
 * Merges restrictive flags monotonically so queued follow-ups, promoted steers,
 * and automated wake-ups can never elevate above the stricter restriction set.
 */
export function mergeRestrictiveTaskAccess(
  itemAccess?: TaskAccess | null,
  sessionSnapshot?: TaskAccess | null
): TaskAccess | undefined {
  if (!itemAccess && !sessionSnapshot) return undefined;
  const base = itemAccess ?? sessionSnapshot!;
  const other = itemAccess && sessionSnapshot ? sessionSnapshot : undefined;
  const readOnly = Boolean(base.readOnly || other?.readOnly);
  const noNetwork = Boolean(base.noNetwork || other?.noNetwork);
  const noCommands = Boolean(base.noCommands || other?.noCommands);
  const noExtensions = Boolean(base.noExtensions || other?.noExtensions);
  const noDesktop = Boolean(base.noDesktop || other?.noDesktop);
  const preset: TaskAccess["preset"] =
    itemAccess && sessionSnapshot
      ? base.providerId === other!.providerId && base.modelId === other!.modelId
        ? base.preset === "ask" || other!.preset === "ask"
          ? "ask"
          : base.preset === "full" && other!.preset === "full"
            ? "full"
            : "assist"
        : "ask"
      : base.preset;
  if (
    !itemAccess &&
    !hasRestrictiveTaskAccess({ ...base, readOnly, noNetwork, noCommands, noExtensions, noDesktop })
  ) {
    return undefined;
  }
  return {
    ...base,
    preset,
    readOnly,
    noNetwork,
    noCommands,
    noExtensions,
    noDesktop,
  };
}

export function recordSessionTaskAccess(
  rt: MainRuntime,
  sessionId: string,
  access?: TaskAccess | null
): void {
  const map = getRuntimeMap(rt);
  if (!access) {
    // Only clear if the caller is explicitly starting an unrestricted foreground turn.
    return;
  }
  if (hasRestrictiveTaskAccess(access)) {
    map.set(sessionId, { ...access });
  } else {
    map.delete(sessionId);
  }
}

export function clearSessionTaskAccess(rt: MainRuntime, sessionId: string): void {
  sessionAccessSnapshots.get(rt)?.delete(sessionId);
}

export function getSessionTaskAccess(rt: MainRuntime, sessionId: string): TaskAccess | undefined {
  return sessionAccessSnapshots.get(rt)?.get(sessionId);
}

export function attachInboxItemAccess(item: object, access?: TaskAccess | null): void {
  if (access) inboxItemAccessMap.set(item, { ...access });
}

export function getInboxItemAccess(item: object): TaskAccess | undefined {
  return inboxItemAccessMap.get(item);
}

export function resolveQueuedTurnAccess(
  rt: MainRuntime,
  sessionId: string,
  itemAccess?: TaskAccess | null
): TaskAccess | undefined {
  const sessionSnap = getSessionTaskAccess(rt, sessionId);
  return mergeRestrictiveTaskAccess(itemAccess, sessionSnap);
}
