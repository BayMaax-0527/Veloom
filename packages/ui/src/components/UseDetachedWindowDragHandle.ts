import type {
  DetachedWorkbenchWindowId,
  WorkbenchDropTargetState,
  WorkbenchScreenPoint,
  WorkbenchTransferSnapshotMap,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import {
  attachWindowDragListeners,
  cancelScheduledFrame,
  type DragDropPreparationResult,
  dispatchIpcDragEnd,
  extractDropScreenPoint,
  type FrameHandle,
  isCloseButtonTarget,
  scheduleAnimationFrame,
  tryReleasePointerCapture,
  trySetPointerCapture,
} from "./TabStripTearOffHelpers.js";

export const WINDOW_DRAG_START_THRESHOLD_PX = 4;

export interface UseDetachedWindowDragHandleOptions {
  windowId: DetachedWorkbenchWindowId;
  tabIds: string[];
  label: string;
  iconKind?: string;
  onRequestDockStart?: () => Promise<boolean>;
  onPrepareDockDrop?: (
    tabIds: string[],
    dropTarget: WorkbenchDropTargetState | null
  ) => Promise<DragDropPreparationResult> | DragDropPreparationResult;
  getTransferSnapshots?: (
    tabIds: string[]
  ) => Promise<WorkbenchTransferSnapshotMap | undefined> | WorkbenchTransferSnapshotMap | undefined;
}

interface ActiveWindowDragSession {
  pointerId: number;
  captureEl: HTMLElement | null;
  captured: boolean;
  fromSoleTab: boolean;
  startScreenX: number;
  startScreenY: number;
  startClientX: number;
  startClientY: number;
  phase: "pending" | "awaiting_guard" | "dragging";
  cancelled: boolean;
  ipcDragStarted: boolean;
  dragStartPromise: Promise<unknown> | null;
  lastMovePromise: Promise<unknown> | null;
  lastDropTarget: WorkbenchDropTargetState | null;
  pendingCursor: WorkbenchScreenPoint | null;
}

export function useDetachedWindowDragHandle(options: UseDetachedWindowDragHandleOptions): {
  dragging: boolean;
  handlePointerDown: React.PointerEventHandler<HTMLElement>;
  handleSoleTabPointerDown: React.PointerEventHandler<HTMLElement>;
  handleDoubleClick: React.MouseEventHandler<HTMLElement>;
} {
  const [dragging, setDragging] = useState(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const sessionRef = useRef<ActiveWindowDragSession | null>(null);
  const rafHandleRef = useRef<FrameHandle | null>(null);
  const detachListenersRef = useRef<(() => void) | null>(null);

  const finishWindowDrag = useCallback(
    (session: ActiveWindowDragSession, cancelled: boolean, dropCursorScreenPoint?: WorkbenchScreenPoint) => {
      if (sessionRef.current !== session) return;
      session.cancelled = cancelled;
      sessionRef.current = null;
      const hadPendingMove = rafHandleRef.current !== null;
      cancelScheduledFrame(rafHandleRef.current);
      rafHandleRef.current = null;
      detachListenersRef.current?.();
      detachListenersRef.current = null;
      if (session.captured) {
        tryReleasePointerCapture(session.captureEl, session.pointerId);
        session.captured = false;
      }
      setDragging(false);
      const opts = optionsRef.current;
      if (session.ipcDragStarted) {
        dispatchIpcDragEnd({
          sourceWindowId: opts.windowId,
          mode: "window",
          cancelled,
          startPromise: session.dragStartPromise,
          lastMovePromise: session.lastMovePromise,
          flushFinalMove: hadPendingMove,
          getDropTarget: () => session.lastDropTarget,
          dropCursorScreenPoint: dropCursorScreenPoint ?? session.pendingCursor ?? undefined,
          prepareDrop: opts.onPrepareDockDrop
            ? (dropTarget) => opts.onPrepareDockDrop!(opts.tabIds, dropTarget)
            : undefined,
          resolveSnapshots:
            !opts.onPrepareDockDrop && opts.getTransferSnapshots
              ? async () => opts.getTransferSnapshots?.(opts.tabIds)
              : undefined,
        });
      }
    },
    []
  );

  const flushPendingWindowMove = useCallback(() => {
    if (rafHandleRef.current !== null) return;
    rafHandleRef.current = scheduleAnimationFrame(() => {
      rafHandleRef.current = null;
      const active = sessionRef.current;
      if (!active || active.cancelled || active.phase !== "dragging") return;
      const wb = tryGetVeloomClient()?.workbench;
      const windowId = optionsRef.current.windowId;
      if (active.ipcDragStarted && wb?.dragMove) {
        active.lastMovePromise = wb
          .dragMove({ sourceWindowId: windowId })
          .then((res) => {
            if (res && res.dropTarget !== undefined) {
              active.lastDropTarget = res.dropTarget;
            }
            return res;
          })
          .catch(() => undefined);
      }
    });
  }, []);

  const beginWindowPointerSession = useCallback(
    (e: React.PointerEvent<HTMLElement>, fromSoleTab: boolean) => {
      if (e.button !== 0 || e.isPrimary === false) return;
      if (isCloseButtonTarget(e.target)) return;
      if (
        !fromSoleTab &&
        e.target instanceof Element &&
        e.target !== e.currentTarget &&
        e.target.closest('button, a, input, select, textarea, [role="tab"], [role="menu"], .rp-tab')
      ) {
        return;
      }

      if (fromSoleTab) e.stopPropagation();
      if (sessionRef.current) finishWindowDrag(sessionRef.current, true);

      const session: ActiveWindowDragSession = {
        pointerId: e.pointerId,
        captureEl: e.currentTarget,
        captured: false,
        fromSoleTab,
        startScreenX: e.screenX,
        startScreenY: e.screenY,
        startClientX: e.clientX,
        startClientY: e.clientY,
        phase: "pending",
        cancelled: false,
        ipcDragStarted: false,
        dragStartPromise: null,
        lastMovePromise: null,
        lastDropTarget: null,
        pendingCursor: extractDropScreenPoint(e.nativeEvent) ?? null,
      };
      sessionRef.current = session;
      session.captured = trySetPointerCapture(e.currentTarget, e.pointerId);

      const activateWindowDrag = (initialCursor: WorkbenchScreenPoint | null) => {
        const opts = optionsRef.current;
        if (session.cancelled || sessionRef.current !== session) return;
        session.phase = "dragging";
        session.pendingCursor = initialCursor;
        setDragging(true);

        const wb = tryGetVeloomClient()?.workbench;
        if (wb?.dragStart && opts.tabIds.length > 0) {
          session.ipcDragStarted = true;
          session.dragStartPromise = wb
            .dragStart({
              sourceWindowId: opts.windowId,
              mode: "window",
              tabIds: opts.tabIds,
              label: opts.label.slice(0, 256),
              ...(opts.iconKind ? { iconKind: opts.iconKind } : {}),
              windowOffset: { x: Math.round(session.startClientX), y: Math.round(session.startClientY) },
            })
            .then((res) => {
              if (res && res.dropTarget !== undefined) {
                session.lastDropTarget = res.dropTarget;
              }
              if (res && res.ok === false && sessionRef.current === session) {
                session.ipcDragStarted = false;
              }
              return res;
            })
            .catch(() => {
              if (sessionRef.current === session) session.ipcDragStarted = false;
            });
        }
        flushPendingWindowMove();
      };

      const startDragging = (initialCursor: WorkbenchScreenPoint | null) => {
        if (session.phase !== "pending") return;
        const opts = optionsRef.current;
        if (!opts.onRequestDockStart) {
          activateWindowDrag(initialCursor);
          return;
        }
        session.phase = "awaiting_guard";
        session.pendingCursor = initialCursor;
        void (async () => {
          let allowed = false;
          try {
            allowed = await opts.onRequestDockStart!();
          } catch {
            allowed = false;
          }
          if (!allowed || session.cancelled || sessionRef.current !== session) {
            if (sessionRef.current === session) finishWindowDrag(session, true);
            return;
          }
          activateWindowDrag(session.pendingCursor);
        })();
      };

      detachListenersRef.current = attachWindowDragListeners({
        onMove: (ev) => {
          if (sessionRef.current !== session || session.cancelled || ev.pointerId !== session.pointerId) {
            return;
          }
          const hasScreenDelta =
            Number.isFinite(ev.screenX) &&
            Number.isFinite(ev.screenY) &&
            (ev.screenX !== session.startScreenX || ev.screenY !== session.startScreenY);
          const dx = hasScreenDelta ? ev.screenX - session.startScreenX : ev.clientX - session.startClientX;
          const dy = hasScreenDelta ? ev.screenY - session.startScreenY : ev.clientY - session.startClientY;
          const nextCursor = extractDropScreenPoint(ev) ?? null;

          if (session.phase === "pending") {
            if (Math.hypot(dx, dy) > WINDOW_DRAG_START_THRESHOLD_PX) startDragging(nextCursor);
            return;
          }
          session.pendingCursor = nextCursor;
          if (session.phase === "dragging") flushPendingWindowMove();
        },
        onUp: (ev) => {
          if (sessionRef.current === session && ev.pointerId === session.pointerId) {
            finishWindowDrag(session, false, extractDropScreenPoint(ev));
          }
        },
        onCancel: (ev) => {
          if (sessionRef.current === session && ev.pointerId === session.pointerId) {
            finishWindowDrag(session, true);
          }
        },
        onEscape: (ev) => {
          if (sessionRef.current !== session) return;
          ev.preventDefault();
          finishWindowDrag(session, true);
        },
      });
    },
    [finishWindowDrag, flushPendingWindowMove]
  );

  const handlePointerDown: React.PointerEventHandler<HTMLElement> = useCallback(
    (e) => beginWindowPointerSession(e, false),
    [beginWindowPointerSession]
  );

  const handleSoleTabPointerDown: React.PointerEventHandler<HTMLElement> = useCallback(
    (e) => beginWindowPointerSession(e, true),
    [beginWindowPointerSession]
  );

  const handleDoubleClick: React.MouseEventHandler<HTMLElement> = useCallback((e) => {
    if (
      e.target instanceof Element &&
      e.target !== e.currentTarget &&
      e.target.closest('button, a, input, select, textarea, [role="tab"], [role="menu"], .rp-tab')
    ) {
      return;
    }
    void tryGetVeloomClient()
      ?.workbench?.toggleMaximizeWindow?.({ windowId: optionsRef.current.windowId })
      .catch(() => {});
  }, []);

  useEffect(() => {
    return () => {
      const active = sessionRef.current;
      if (active) {
        finishWindowDrag(active, true);
      } else {
        cancelScheduledFrame(rafHandleRef.current);
        rafHandleRef.current = null;
        detachListenersRef.current?.();
        detachListenersRef.current = null;
      }
    };
  }, [finishWindowDrag]);

  return { dragging, handlePointerDown, handleSoleTabPointerDown, handleDoubleClick };
}
