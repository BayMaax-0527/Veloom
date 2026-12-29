import { randomUUID } from "node:crypto";
import {
  type DetachedWorkbenchWindowId,
  isDetachedWorkbenchWindowId,
  type WorkbenchBounds,
  type WorkbenchDetachRequest,
  type WorkbenchDetachResult,
  type WorkbenchDockRequest,
  type WorkbenchDockResult,
  type WorkbenchDragEndRequest,
  type WorkbenchDragEndResult,
  type WorkbenchDropTargetState,
  type WorkbenchGroupSnapshot,
  type WorkbenchMergeRequest,
  type WorkbenchMergeResult,
  type WorkbenchMoveWindowRequest,
  type WorkbenchPersistedWindowLayout,
  type WorkbenchRestoreLayoutResult,
  type WorkbenchScreenPoint,
  type WorkbenchStateUpdateReason,
  type WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import type { MainRuntime } from "./MainRuntime.js";
import {
  clampBoundsToWorkArea,
  type DisplayWorkAreaResolver,
  type DropZoneCandidate,
  MIN_DETACHED_HEIGHT,
  MIN_DETACHED_WIDTH,
  resolveSafeWindowBounds,
  resolveWorkbenchDragEndPlan,
  type WorkbenchDragCoordinator,
} from "./WorkbenchDragCoordinator.js";
import {
  boundsEqual,
  buildRestoredDetachedGroup,
  type DetachedWindowRecord,
  isWholeDetachedWindowTabSet,
  safeGetWindowBounds,
  sanitizeRestoredWindowTabs,
  transferTerminalTabsOwnership,
} from "./WorkbenchWindowFactory.js";

export interface WorkbenchHubDragLayoutHost {
  rt: MainRuntime;
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
  dragCoordinator: WorkbenchDragCoordinator;
  maxDetachedWindows: number;
  bumpRevision: () => number;
  readCursorScreenPoint: (override?: WorkbenchScreenPoint) => WorkbenchScreenPoint;
  getCandidatesFrontToBack: (dragContext?: {
    sourceWindowId: WorkbenchWindowId;
    tabIds: readonly string[];
  }) => DropZoneCandidate[];
  getDisplayResolver: () => DisplayWorkAreaResolver;
  broadcastDropTarget: (state: WorkbenchDropTargetState) => void;
  broadcastStateUpdate: (
    reason: WorkbenchStateUpdateReason,
    options?: { excludeWindowId?: WorkbenchWindowId; expandMainPane?: boolean }
  ) => void;
  clearBoundsBroadcastTimer: (windowId: DetachedWorkbenchWindowId) => void;
  scheduleMoveBoundsBroadcast: (windowId: DetachedWorkbenchWindowId) => void;
  dockWindowToMain: (
    windowId: WorkbenchWindowId,
    options?: Pick<WorkbenchDockRequest, "insertIndex" | "transferSnapshots">
  ) => WorkbenchDockResult;
  mergeTabs: (request: WorkbenchMergeRequest) => WorkbenchMergeResult;
  detachTabs: (request: WorkbenchDetachRequest) => WorkbenchDetachResult;
  moveWindow: (request: WorkbenchMoveWindowRequest) => { ok: boolean; bounds?: WorkbenchBounds };
  spawnDetachedWindow: (params: {
    windowId: DetachedWorkbenchWindowId;
    group: WorkbenchGroupSnapshot;
    bounds: WorkbenchBounds;
  }) => DetachedWindowRecord;
}

export function executeWorkbenchDragEnd(
  host: WorkbenchHubDragLayoutHost,
  request: WorkbenchDragEndRequest
): WorkbenchDragEndResult {
  const active = host.dragCoordinator.getActiveDrag();
  if (!active || active.sourceWindowId !== request.sourceWindowId) {
    return { ok: false, action: "noop", errorCode: "no_active_drag", error: "No active drag session" };
  }
  const clearTarget = () => {
    host.broadcastDropTarget({
      targetWindowId: null,
      mode: "desktop",
      active: false,
      dragId: active.dragId,
      sourceWindowId: active.sourceWindowId,
    });
  };
  if (request.cancelled) {
    host.dragCoordinator.cancelDrag(request.sourceWindowId);
    clearTarget();
    return { ok: true, action: "cancelled" };
  }

  const cursor = host.readCursorScreenPoint(request.cursorScreenPoint);
  const { session, dropTarget } = host.dragCoordinator.finishDrag({
    sourceWindowId: request.sourceWindowId,
    cursor,
    candidatesFrontToBack: host.getCandidatesFrontToBack({
      sourceWindowId: active.sourceWindowId,
      tabIds: active.tabIds,
    }),
  });
  clearTarget();
  if (!session || !dropTarget) return { ok: false, action: "noop", errorCode: "no_active_drag" };

  const plan = resolveWorkbenchDragEndPlan({
    session,
    dropTarget,
    movingWholeDetached:
      session.mode === "window" ||
      isWholeDetachedWindowTabSet(host.detached, session.sourceWindowId, session.tabIds),
    isSourceDetached: isDetachedWorkbenchWindowId(session.sourceWindowId),
  });

  if (plan.kind === "noop") return { ok: true, action: "noop", targetWindowId: plan.targetWindowId };
  if (plan.kind === "dock_main") {
    const res = host.dockWindowToMain(plan.sourceWindowId, {
      insertIndex: plan.insertIndex,
      transferSnapshots: request.transferSnapshots,
    });
    return res.ok
      ? { ok: true, action: "docked", targetWindowId: "main" }
      : { ok: false, action: "noop", error: res.error };
  }
  if (plan.kind === "merge") {
    const res = host.mergeTabs({
      sourceWindowId: plan.sourceWindowId,
      targetWindowId: plan.targetWindowId,
      tabIds: plan.tabIds,
      insertIndex: plan.insertIndex,
      transferSnapshots: request.transferSnapshots,
    });
    return res.ok
      ? { ok: true, action: "merged", targetWindowId: plan.targetWindowId }
      : { ok: false, action: "noop", error: res.error };
  }
  if (plan.kind === "move_existing") {
    const record = isDetachedWorkbenchWindowId(plan.sourceWindowId)
      ? host.detached.get(plan.sourceWindowId)
      : undefined;
    if (plan.repositionToCursor && record) {
      const nextBounds = resolveSafeWindowBounds({
        requestedBounds: { width: record.bounds.width, height: record.bounds.height },
        cursorScreenPoint: cursor,
        displayResolver: host.getDisplayResolver(),
      });
      host.moveWindow({ windowId: plan.sourceWindowId, ...nextBounds });
    }
    if (isDetachedWorkbenchWindowId(plan.sourceWindowId) && host.detached.has(plan.sourceWindowId)) {
      host.clearBoundsBroadcastTimer(plan.sourceWindowId);
      host.broadcastStateUpdate("sync", { excludeWindowId: plan.sourceWindowId });
    }
    return { ok: true, action: "moved", targetWindowId: plan.sourceWindowId };
  }

  const detachRes = host.detachTabs({
    sourceWindowId: plan.sourceWindowId,
    tabIds: plan.tabIds,
    cursorScreenPoint: cursor,
    transferSnapshots: request.transferSnapshots,
  });
  return detachRes.ok
    ? { ok: true, action: "detached", targetWindowId: detachRes.windowId }
    : {
        ok: false,
        action: "noop",
        errorCode: detachRes.errorCode === "max_windows_reached" ? "max_windows_reached" : "invalid_request",
        error: detachRes.error,
      };
}

export function executeWorkbenchMoveWindow(
  host: WorkbenchHubDragLayoutHost,
  request: WorkbenchMoveWindowRequest
): { ok: boolean; bounds?: WorkbenchBounds } {
  if (!isDetachedWorkbenchWindowId(request.windowId)) return { ok: false };
  const record = host.detached.get(request.windowId);
  if (!record) return { ok: false };

  const current = safeGetWindowBounds(record.win, record.bounds);
  const width = Math.max(MIN_DETACHED_WIDTH, Math.round(request.width ?? current.width));
  const height = Math.max(MIN_DETACHED_HEIGHT, Math.round(request.height ?? current.height));
  const rawBounds: WorkbenchBounds = { x: Math.round(request.x), y: Math.round(request.y), width, height };
  const resolver = host.getDisplayResolver();
  const targetArea =
    resolver.getDisplayNearestPoint({ x: rawBounds.x + Math.round(width / 2), y: rawBounds.y + 20 }) ??
    resolver.getPrimaryWorkArea();
  const safeBounds = targetArea ? clampBoundsToWorkArea(rawBounds, targetArea) : rawBounds;
  const changed = !boundsEqual(record.bounds, safeBounds);
  record.bounds = safeBounds;

  if (record.win && !record.win.isDestroyed?.()) {
    try {
      record.win.setBounds(safeBounds, false);
    } catch {
      // ignore transient bounds error
    }
  }
  if (changed) host.scheduleMoveBoundsBroadcast(request.windowId);
  return { ok: true, bounds: safeBounds };
}

export function executeWorkbenchRestoreLayout(
  host: WorkbenchHubDragLayoutHost,
  layout?: WorkbenchPersistedWindowLayout
): WorkbenchRestoreLayoutResult {
  if (!layout || !Array.isArray(layout.windows) || layout.windows.length === 0) {
    return { ok: true, restoredWindowIds: [], skippedCount: 0 };
  }
  const restoredWindowIds: WorkbenchWindowId[] = [];
  let skippedCount = 0;
  const resolver = host.getDisplayResolver();

  for (const entry of layout.windows) {
    if (host.detached.size >= host.maxDetachedWindows) {
      skippedCount += 1;
      continue;
    }
    const tabs = sanitizeRestoredWindowTabs(host.rt, entry);
    if (tabs.length === 0) {
      skippedCount += 1;
      continue;
    }

    const candidateId: DetachedWorkbenchWindowId =
      isDetachedWorkbenchWindowId(entry.windowId) && !host.detached.has(entry.windowId)
        ? entry.windowId
        : `det-${randomUUID().slice(0, 10)}`;
    const safeBounds = resolveSafeWindowBounds({
      requestedBounds: entry.bounds,
      cascadeIndex: host.detached.size,
      displayResolver: resolver,
    });
    const group = buildRestoredDetachedGroup({
      windowId: candidateId,
      entry,
      tabs,
      revision: host.bumpRevision(),
    });
    transferTerminalTabsOwnership(host.rt, tabs, candidateId);
    host.spawnDetachedWindow({ windowId: candidateId, group, bounds: safeBounds });
    restoredWindowIds.push(candidateId);
  }

  if (restoredWindowIds.length > 0) host.broadcastStateUpdate("restore");
  return { ok: true, restoredWindowIds, skippedCount };
}
