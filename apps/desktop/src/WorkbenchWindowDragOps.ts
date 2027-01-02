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
  type WorkbenchDragMoveRequest,
  type WorkbenchDragMoveResult,
  type WorkbenchDragStartRequest,
  type WorkbenchDragStartResult,
  type WorkbenchDropTargetState,
  type WorkbenchGroupSnapshot,
  type WorkbenchMergeRequest,
  type WorkbenchMergeResult,
  type WorkbenchMoveWindowRequest,
  type WorkbenchPersistedWindowLayout,
  type WorkbenchRestoreLayoutResult,
  type WorkbenchScreenPoint,
  type WorkbenchStateUpdateReason,
  type WorkbenchTabStripRect,
  type WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import type { BrowserWindow } from "electron";
import type { MainRuntime } from "./MainRuntime.js";
import {
  type ActiveWorkbenchDragSession,
  clampBoundsToWorkArea,
  clampDraggedWindowBounds,
  type DisplayWorkAreaResolver,
  type DropZoneCandidate,
  MIN_DETACHED_HEIGHT,
  MIN_DETACHED_WIDTH,
  resolveSafeWindowBounds,
  resolveWorkbenchDragEndPlan,
  type WorkbenchDragCoordinator,
} from "./WorkbenchDragCoordinator.js";
import { hasCrossProjectTabConflict } from "./WorkbenchCloseGuard.js";
import {
  boundsEqual,
  buildRestoredDetachedGroup,
  buildWorkbenchDropZoneCandidates,
  type DetachedWindowRecord,
  extractMovableTabs,
  isDetachableWorkbenchTab,
  isWholeDetachedWindowTabSet,
  mergeTabsDeduplicated,
  pickNextActiveTabId,
  pickPreferredTabId,
  safeGetContentBounds,
  safeGetWindowBounds,
  sanitizeRestoredWindowTabs,
  transferTerminalTabsOwnership,
} from "./WorkbenchWindowFactory.js";

export interface WorkbenchHubDragLayoutHost {
  rt: MainRuntime;
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
  dragCoordinator: WorkbenchDragCoordinator;
  maxDetachedWindows: number;
  hasGroup: (windowId: WorkbenchWindowId) => boolean;
  isDarkTheme: () => boolean;
  isHeadless: () => boolean;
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
  willDockToSpace?: (sourceWindowId: WorkbenchWindowId, tabIds: readonly string[]) => boolean;
  dockWindowToMain: (
    windowId: WorkbenchWindowId,
    options?: Pick<
      WorkbenchDockRequest,
      | "insertIndex"
      | "transferSnapshots"
      | "dockMode"
      | "targetSessionId"
      | "allowProjectSwitch"
      | "spaceFilePath"
    >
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

export const DRAGGED_HIDDEN_OPACITY = 0.01;
const THUMBNAIL_CAPTURE_MAX_WIDTH = 464;
const THUMBNAIL_JPEG_QUALITY = 82;
const THUMBNAIL_HIDE_FALLBACK_MS = 120;

export function safeSetDetachedWindowOpacity(
  record: DetachedWindowRecord | undefined,
  opacity: number
): void {
  const win = record?.win;
  if (!win || win.isDestroyed?.() || typeof win.setOpacity !== "function") return;
  try {
    win.setOpacity(opacity);
  } catch {
    // ignore platform opacity errors
  }
}

function resolveCaptureRect(
  win: BrowserWindow,
  previewRect: WorkbenchTabStripRect | undefined,
  fallbackBounds: WorkbenchBounds
): WorkbenchTabStripRect | null {
  const contentBounds = safeGetContentBounds(win, fallbackBounds);
  const contentW = Math.max(0, Math.round(contentBounds.width));
  const contentH = Math.max(0, Math.round(contentBounds.height));
  if (contentW < 40 || contentH < 40) return null;

  if (previewRect && previewRect.width >= 40 && previewRect.height >= 40) {
    const x = Math.max(0, Math.min(Math.round(previewRect.x), contentW - 1));
    const y = Math.max(0, Math.min(Math.round(previewRect.y), contentH - 1));
    const width = Math.max(1, Math.min(Math.round(previewRect.width), contentW - x));
    const height = Math.max(1, Math.min(Math.round(previewRect.height), contentH - y));
    if (width >= 40 && height >= 40) {
      return { x, y, width, height };
    }
  }
  const topInset = Math.min(40, Math.max(0, contentH - 40));
  return {
    x: 0,
    y: topInset,
    width: contentW,
    height: Math.max(1, contentH - topInset),
  };
}

async function captureSourceTabThumbnail(
  win: BrowserWindow | null | undefined,
  previewRect: WorkbenchTabStripRect | undefined,
  fallbackBounds: WorkbenchBounds
): Promise<string | null> {
  if (!win || win.isDestroyed?.()) return null;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed?.() || typeof wc.capturePage !== "function") return null;
  const captureRect = resolveCaptureRect(win, previewRect, fallbackBounds);
  if (!captureRect) return null;
  try {
    const image = await wc.capturePage(captureRect);
    if (!image || typeof image.isEmpty !== "function" || image.isEmpty()) return null;
    const size = typeof image.getSize === "function" ? image.getSize() : { width: 0, height: 0 };
    const resized =
      size.width > THUMBNAIL_CAPTURE_MAX_WIDTH && typeof image.resize === "function"
        ? image.resize({ width: THUMBNAIL_CAPTURE_MAX_WIDTH, quality: "good" })
        : image;
    if (typeof resized.toJPEG !== "function") return null;
    const buf = resized.toJPEG(THUMBNAIL_JPEG_QUALITY);
    if (!buf || buf.length === 0) return null;
    return `data:image/jpeg;base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

export function syncDraggedWindowVisualOpacity(
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>,
  session: Pick<
    ActiveWorkbenchDragSession,
    "sourceWindowId" | "mode" | "excludeSourceFromHitTest" | "awaitingThumbnailHide"
  >,
  dropTarget: WorkbenchDropTargetState | null
): void {
  if (!isDetachedWorkbenchWindowId(session.sourceWindowId)) return;
  const record = detached.get(session.sourceWindowId);
  if (!record) return;

  if (session.mode === "window") {
    const hoveringTargetStrip = Boolean(
      dropTarget &&
        (dropTarget.blockedReason === "cross_project" ||
          (dropTarget.active &&
            (dropTarget.mode === "tabstrip" || dropTarget.mode === "edge") &&
            dropTarget.targetWindowId !== session.sourceWindowId))
    );
    safeSetDetachedWindowOpacity(record, hoveringTargetStrip ? DRAGGED_HIDDEN_OPACITY : 1);
    return;
  }

  if (session.mode === "tab" && session.excludeSourceFromHitTest) {
    if (session.awaitingThumbnailHide) return;
    safeSetDetachedWindowOpacity(record, DRAGGED_HIDDEN_OPACITY);
  }
}

export function executeWorkbenchDragStart(
  host: WorkbenchHubDragLayoutHost,
  request: WorkbenchDragStartRequest
): WorkbenchDragStartResult {
  if (!host.hasGroup(request.sourceWindowId)) {
    return { ok: false, error: "Source workbench window not found" };
  }
  const prevActive = host.dragCoordinator.getActiveDrag();
  if (prevActive && isDetachedWorkbenchWindowId(prevActive.sourceWindowId)) {
    safeSetDetachedWindowOpacity(host.detached.get(prevActive.sourceWindowId), 1);
  }
  const cursor = host.readCursorScreenPoint(request.cursorScreenPoint);
  const sourceDetachedRecord = isDetachedWorkbenchWindowId(request.sourceWindowId)
    ? host.detached.get(request.sourceWindowId)
    : undefined;
  const movingWholeDetached =
    request.mode === "window" ||
    isWholeDetachedWindowTabSet(host.detached, request.sourceWindowId, request.tabIds);
  const isSoleDetachedTabDrag = Boolean(
    request.mode === "tab" &&
      sourceDetachedRecord &&
      sourceDetachedRecord.group.tabs.length <= 1 &&
      movingWholeDetached
  );

  let initialBounds: WorkbenchBounds | undefined;
  let grabOffset: WorkbenchScreenPoint | undefined;
  if (request.mode === "window" && sourceDetachedRecord) {
    initialBounds = safeGetWindowBounds(sourceDetachedRecord.win, sourceDetachedRecord.bounds);
    const contentBounds = safeGetContentBounds(sourceDetachedRecord.win, initialBounds);
    sourceDetachedRecord.bounds = { ...initialBounds };
    const frameOffsetX = contentBounds.x - initialBounds.x;
    const frameOffsetY = contentBounds.y - initialBounds.y;
    if (
      request.windowOffset &&
      Number.isFinite(request.windowOffset.x) &&
      Number.isFinite(request.windowOffset.y)
    ) {
      grabOffset = {
        x: Math.min(Math.max(0, Math.round(request.windowOffset.x + frameOffsetX)), initialBounds.width),
        y: Math.min(Math.max(0, Math.round(request.windowOffset.y + frameOffsetY)), initialBounds.height),
      };
    } else {
      grabOffset = {
        x: Math.min(Math.max(0, Math.round(cursor.x - initialBounds.x)), initialBounds.width),
        y: Math.min(Math.max(0, Math.round(cursor.y - initialBounds.y)), initialBounds.height),
      };
    }
  } else if (isSoleDetachedTabDrag && sourceDetachedRecord) {
    initialBounds = safeGetWindowBounds(sourceDetachedRecord.win, sourceDetachedRecord.bounds);
    sourceDetachedRecord.bounds = { ...initialBounds };
  }

  const { session, dropTarget } = host.dragCoordinator.startDrag({
    sourceWindowId: request.sourceWindowId,
    mode: request.mode,
    tabIds: request.tabIds,
    label: request.label,
    iconKind: request.iconKind,
    windowOffset: request.windowOffset,
    initialBounds,
    grabOffset,
    excludeSourceFromHitTest: isSoleDetachedTabDrag,
    cursor,
    candidatesFrontToBack: host.getCandidatesFrontToBack({
      sourceWindowId: request.sourceWindowId,
      tabIds: request.tabIds,
    }),
    dark: host.isDarkTheme(),
    canCreateNewWindow: host.detached.size < host.maxDetachedWindows,
    maxWindows: host.maxDetachedWindows,
    willMoveExistingWindow: movingWholeDetached,
    dockToSpaceHint:
      movingWholeDetached && Boolean(host.willDockToSpace?.(request.sourceWindowId, request.tabIds)),
    showGhost: !host.isHeadless(),
  });

  const sourceWin =
    request.sourceWindowId === "main" ? host.rt.mainWindow : (sourceDetachedRecord?.win ?? null);
  const canCaptureThumbnail = Boolean(
    !host.isHeadless() &&
      request.mode === "tab" &&
      sourceWin &&
      !sourceWin.isDestroyed?.() &&
      typeof sourceWin.webContents?.capturePage === "function"
  );

  if (canCaptureThumbnail && sourceWin) {
    const fallbackBounds = sourceDetachedRecord?.bounds ?? { x: 0, y: 0, width: 1360, height: 860 };
    let hideTimer: ReturnType<typeof setTimeout> | null = null;
    const finishHideAfterCapture = () => {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
      if (!isSoleDetachedTabDrag) return;
      const current = host.dragCoordinator.getActiveDrag();
      if (!current || current.dragId !== session.dragId) return;
      if (!current.awaitingThumbnailHide) return;
      current.awaitingThumbnailHide = false;
      syncDraggedWindowVisualOpacity(host.detached, current, host.dragCoordinator.getLastDropTarget());
    };
    if (isSoleDetachedTabDrag) {
      session.awaitingThumbnailHide = true;
      hideTimer = setTimeout(finishHideAfterCapture, THUMBNAIL_HIDE_FALLBACK_MS);
      hideTimer.unref?.();
    }
    void captureSourceTabThumbnail(sourceWin, request.previewRect, fallbackBounds)
      .then((dataUrl) => {
        if (dataUrl) host.dragCoordinator.setActiveThumbnail(session.dragId, dataUrl);
      })
      .finally(finishHideAfterCapture);
  }

  syncDraggedWindowVisualOpacity(host.detached, session, dropTarget);
  host.broadcastDropTarget(dropTarget);
  return { ok: true, dragId: session.dragId, dropTarget };
}

export function executeWorkbenchDragMove(
  host: WorkbenchHubDragLayoutHost,
  request: WorkbenchDragMoveRequest
): WorkbenchDragMoveResult {
  const active = host.dragCoordinator.getActiveDrag();
  if (!active || active.sourceWindowId !== request.sourceWindowId) {
    return { ok: false, dropTarget: null };
  }
  const cursor = host.readCursorScreenPoint(request.cursorScreenPoint);
  if (active.mode === "window" && active.grabOffset && isDetachedWorkbenchWindowId(active.sourceWindowId)) {
    const record = host.detached.get(active.sourceWindowId);
    const win = record?.win;
    if (win && !win.isDestroyed?.() && win.isMaximized?.()) {
      const prevWidth = Math.max(1, safeGetWindowBounds(win, record.bounds).width);
      const ratioX = Math.min(Math.max(0, active.grabOffset.x / prevWidth), 1);
      try {
        win.unmaximize?.();
      } catch {
        // ignore
      }
      const restored = safeGetWindowBounds(win, record.bounds);
      record.bounds = restored;
      active.grabOffset = {
        x: Math.round(restored.width * ratioX),
        y: Math.min(active.grabOffset.y, 24),
      };
    }
    executeWorkbenchMoveWindow(
      host,
      {
        windowId: active.sourceWindowId,
        x: cursor.x - active.grabOffset.x,
        y: cursor.y - active.grabOffset.y,
      },
      { allowCrossDisplay: true, referencePoint: cursor }
    );
  }
  const movingWholeDetached =
    active.mode === "window" ||
    isWholeDetachedWindowTabSet(host.detached, active.sourceWindowId, active.tabIds);
  const { dropTarget, changed } = host.dragCoordinator.updateDrag({
    sourceWindowId: request.sourceWindowId,
    cursor,
    candidatesFrontToBack: host.getCandidatesFrontToBack({
      sourceWindowId: active.sourceWindowId,
      tabIds: active.tabIds,
    }),
    dark: host.isDarkTheme(),
    canCreateNewWindow: host.detached.size < host.maxDetachedWindows,
    maxWindows: host.maxDetachedWindows,
    willMoveExistingWindow: movingWholeDetached,
    dockToSpaceHint:
      movingWholeDetached && Boolean(host.willDockToSpace?.(active.sourceWindowId, active.tabIds)),
    showGhost: !host.isHeadless(),
  });
  syncDraggedWindowVisualOpacity(host.detached, active, dropTarget);
  if (dropTarget && changed) host.broadcastDropTarget(dropTarget);
  return { ok: true, dropTarget };
}

export function executeWorkbenchToggleMaximize(
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>,
  windowId: WorkbenchWindowId
): { ok: boolean; maximized: boolean } {
  if (!isDetachedWorkbenchWindowId(windowId)) return { ok: false, maximized: false };
  const win = detached.get(windowId)?.win;
  if (!win || win.isDestroyed?.()) return { ok: false, maximized: false };
  try {
    if (win.isMaximized?.()) {
      win.unmaximize?.();
      return { ok: true, maximized: false };
    }
    win.maximize?.();
    return { ok: true, maximized: true };
  } catch {
    return { ok: false, maximized: false };
  }
}

export function executeWorkbenchDragEnd(
  host: WorkbenchHubDragLayoutHost,
  request: WorkbenchDragEndRequest
): WorkbenchDragEndResult {
  const active = host.dragCoordinator.getActiveDrag();
  if (!active || active.sourceWindowId !== request.sourceWindowId) {
    return { ok: false, action: "noop", errorCode: "no_active_drag", error: "No active drag session" };
  }
  const restoreSourceOpacity = () => {
    if (isDetachedWorkbenchWindowId(active.sourceWindowId)) {
      safeSetDetachedWindowOpacity(host.detached.get(active.sourceWindowId), 1);
    }
  };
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
    const cancelledSession = host.dragCoordinator.cancelDrag(request.sourceWindowId);
    restoreSourceOpacity();
    if (
      cancelledSession?.mode === "window" &&
      cancelledSession.initialBounds &&
      isDetachedWorkbenchWindowId(cancelledSession.sourceWindowId)
    ) {
      host.moveWindow({
        windowId: cancelledSession.sourceWindowId,
        ...cancelledSession.initialBounds,
      });
      host.clearBoundsBroadcastTimer(cancelledSession.sourceWindowId);
      host.broadcastStateUpdate("sync", { excludeWindowId: cancelledSession.sourceWindowId });
    }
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
  try {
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
          errorCode:
            detachRes.errorCode === "max_windows_reached" ? "max_windows_reached" : "invalid_request",
          error: detachRes.error,
        };
  } finally {
    restoreSourceOpacity();
  }
}

export function executeWorkbenchMoveWindow(
  host: WorkbenchHubDragLayoutHost,
  request: WorkbenchMoveWindowRequest,
  options?: { allowCrossDisplay?: boolean; referencePoint?: WorkbenchScreenPoint }
): { ok: boolean; bounds?: WorkbenchBounds } {
  if (!isDetachedWorkbenchWindowId(request.windowId)) return { ok: false };
  const record = host.detached.get(request.windowId);
  if (!record) return { ok: false };

  const current = safeGetWindowBounds(record.win, record.bounds);
  const width = Math.max(MIN_DETACHED_WIDTH, Math.round(request.width ?? current.width));
  const height = Math.max(MIN_DETACHED_HEIGHT, Math.round(request.height ?? current.height));
  const rawBounds: WorkbenchBounds = { x: Math.round(request.x), y: Math.round(request.y), width, height };
  const resolver = host.getDisplayResolver();
  const probePoint = options?.referencePoint ?? {
    x: rawBounds.x + Math.round(width / 2),
    y: rawBounds.y + 20,
  };
  const targetArea = resolver.getDisplayNearestPoint(probePoint) ?? resolver.getPrimaryWorkArea();
  const safeBounds = targetArea
    ? options?.allowCrossDisplay
      ? clampDraggedWindowBounds(rawBounds, targetArea)
      : clampBoundsToWorkArea(rawBounds, targetArea)
    : rawBounds;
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

  const knownProjectIds = host.rt.db?.listProjects
    ? new Set(host.rt.db.listProjects().map((project) => project.id))
    : null;

  for (const entry of layout.windows) {
    if (isDetachedWorkbenchWindowId(entry.windowId) && host.detached.has(entry.windowId)) {
      skippedCount += 1;
      continue;
    }
    if (entry.projectId && knownProjectIds && !knownProjectIds.has(entry.projectId)) {
      skippedCount += 1;
      continue;
    }
    if (host.detached.size >= host.maxDetachedWindows) {
      skippedCount += 1;
      continue;
    }
    const tabs = sanitizeRestoredWindowTabs(host.rt, entry);
    if (tabs.length === 0) {
      skippedCount += 1;
      continue;
    }

    const candidateId: DetachedWorkbenchWindowId = isDetachedWorkbenchWindowId(entry.windowId)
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
    transferTerminalTabsOwnership(host.rt, tabs, "main", candidateId);
    host.spawnDetachedWindow({ windowId: candidateId, group, bounds: safeBounds });
    restoredWindowIds.push(candidateId);
  }

  if (restoredWindowIds.length > 0) host.broadcastStateUpdate("restore");
  return { ok: true, restoredWindowIds, skippedCount };
}

export function buildHubDropZoneCandidates(params: {
  mainWindow: BrowserWindow | null | undefined;
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
  focusOrder: readonly WorkbenchWindowId[];
  dragCoordinator: WorkbenchDragCoordinator;
  getGroup: (windowId: WorkbenchWindowId) => WorkbenchGroupSnapshot | null;
  dragContext?: { sourceWindowId: WorkbenchWindowId; tabIds: readonly string[] };
}): DropZoneCandidate[] {
  const candidates = buildWorkbenchDropZoneCandidates({
    mainWindow: params.mainWindow,
    detached: params.detached,
    focusOrder: params.focusOrder,
    getDropZones: (id) => params.dragCoordinator.getDropZones(id),
  });
  if (!params.dragContext) return candidates;
  const sourceGroup = params.getGroup(params.dragContext.sourceWindowId);
  if (!sourceGroup) return candidates;
  const draggedIdSet = new Set(params.dragContext.tabIds);
  const draggedTabs = sourceGroup.tabs.filter((tab) => draggedIdSet.has(tab.id));
  if (draggedTabs.length === 0) return candidates;
  return candidates.map((candidate) => {
    if (candidate.windowId === params.dragContext!.sourceWindowId) return candidate;
    const targetGroup = params.getGroup(candidate.windowId);
    if (targetGroup && hasCrossProjectTabConflict(sourceGroup, targetGroup, draggedTabs)) {
      return { ...candidate, droppable: false };
    }
    return candidate;
  });
}

export function executeHubMergeTabs(
  params: {
    rt: MainRuntime;
    mainGroup: WorkbenchGroupSnapshot;
    getGroup: (windowId: WorkbenchWindowId) => WorkbenchGroupSnapshot | null;
    storeTransferSnapshots: (
      map: WorkbenchMergeRequest["transferSnapshots"],
      targetWindowId: WorkbenchWindowId
    ) => void;
    bumpRevision: () => number;
    destroyDetachedWindow: (windowId: DetachedWorkbenchWindowId) => boolean;
    focusWindow: (windowId: WorkbenchWindowId) => void;
    broadcastStateUpdate: (
      reason: WorkbenchStateUpdateReason,
      options?: { expandMainPane?: boolean; collapseMainPane?: boolean }
    ) => void;
    buildStatePayload: (
      windowId: WorkbenchWindowId,
      reason: WorkbenchStateUpdateReason,
      options?: { expandMainPane?: boolean; collapseMainPane?: boolean }
    ) => import("@veloom/shared/WorkbenchWindowTypes.js").WorkbenchStateUpdatePayload;
  },
  request: WorkbenchMergeRequest
): WorkbenchMergeResult {
  if (request.sourceWindowId === request.targetWindowId) {
    return { ok: false, errorCode: "same_window", error: "Source and target windows must differ" };
  }
  const sourceGroup = params.getGroup(request.sourceWindowId);
  if (!sourceGroup) {
    return { ok: false, errorCode: "source_not_found", error: "Source workbench window not found" };
  }
  const targetGroup = params.getGroup(request.targetWindowId);
  if (!targetGroup) {
    return { ok: false, errorCode: "target_not_found", error: "Target workbench window not found" };
  }
  const { movedTabs, remainingTabs, firstRemovedIdx } = extractMovableTabs(
    sourceGroup.tabs,
    new Set(request.tabIds)
  );
  if (movedTabs.length === 0) {
    return { ok: false, errorCode: "no_tabs", error: "No movable tabs found" };
  }
  if (hasCrossProjectTabConflict(sourceGroup, targetGroup, movedTabs)) {
    return {
      ok: false,
      errorCode: "invalid_request",
      error: "Cannot merge project tabs into a window bound to a different project",
    };
  }
  params.storeTransferSnapshots(request.transferSnapshots, request.targetWindowId);
  const rev = params.bumpRevision();
  const prevActive = sourceGroup.activeTabId;
  sourceGroup.tabs = remainingTabs;
  sourceGroup.activeTabId = pickNextActiveTabId(remainingTabs, prevActive, firstRemovedIdx);
  sourceGroup.revision = rev;
  targetGroup.tabs = mergeTabsDeduplicated(targetGroup.tabs, movedTabs, request.insertIndex);
  if (!targetGroup.activeSessionId && isDetachedWorkbenchWindowId(request.targetWindowId)) {
    const movedSessionTab = movedTabs.find(
      (tab): tab is Extract<(typeof movedTabs)[number], { sessionId: string }> =>
        "sessionId" in tab && typeof tab.sessionId === "string" && tab.sessionId.length > 0
    );
    if (movedSessionTab) {
      targetGroup.activeSessionId = movedSessionTab.sessionId;
    }
  }
  targetGroup.activeTabId = pickPreferredTabId(
    targetGroup.tabs,
    request.activateTabId,
    movedTabs.some((tab) => tab.id === prevActive) ? prevActive : undefined,
    movedTabs[movedTabs.length - 1]?.id
  );
  targetGroup.revision = rev;
  transferTerminalTabsOwnership(
    params.rt,
    movedTabs,
    request.sourceWindowId,
    request.targetWindowId,
    request.transferSnapshots
  );
  let closedSourceWindow = false;
  if (
    isDetachedWorkbenchWindowId(request.sourceWindowId) &&
    sourceGroup.tabs.filter(isDetachableWorkbenchTab).length === 0
  ) {
    closedSourceWindow = params.destroyDetachedWindow(request.sourceWindowId);
  }
  params.focusWindow(request.targetWindowId);
  const collapseMainPane =
    request.sourceWindowId === "main" && params.mainGroup.tabs.filter(isDetachableWorkbenchTab).length === 0;
  params.broadcastStateUpdate("merge", {
    expandMainPane: request.targetWindowId === "main",
    collapseMainPane: collapseMainPane || undefined,
  });
  return {
    ok: true,
    targetWindowId: request.targetWindowId,
    closedSourceWindow,
    state: params.buildStatePayload(request.targetWindowId, "merge", {
      expandMainPane: request.targetWindowId === "main",
      collapseMainPane: collapseMainPane || undefined,
    }),
  };
}
