import type {
  WorkbenchDropTargetState,
  WorkbenchScreenPoint,
  WorkbenchTabStripRect,
  WorkbenchTransferSnapshotMap,
  WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import type React from "react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import {
  attachWindowDragListeners,
  buildDropZonesPayload,
  cancelScheduledFrame,
  computeLocalInsertIndex,
  type DragDropPreparationResult,
  dispatchIpcDragEnd,
  extractDropScreenPoint,
  type FrameHandle,
  isCloseButtonTarget,
  isInteractiveStripChild,
  isPointerInsideStripReentryBand,
  isPointerOutsideStripVertically,
  isTabDetachable,
  resolveReorderTargetIndex,
  scheduleAnimationFrame,
  type TearOffTabItem,
  tryReleasePointerCapture,
  trySetPointerCapture,
} from "./TabStripTearOffHelpers.js";

export {
  buildDropZonesPayload,
  computeLocalInsertIndex,
  type DragDropPreparationResult,
  isTabDetachable,
  resolveReorderTargetIndex,
  type TearOffTabItem,
} from "./TabStripTearOffHelpers.js";
export {
  type UseDetachedWindowDragHandleOptions,
  useDetachedWindowDragHandle,
  WINDOW_DRAG_START_THRESHOLD_PX,
} from "./UseDetachedWindowDragHandle.js";

export const TAB_DRAG_START_THRESHOLD_PX = 6;
export const TAB_TEAR_OFF_VERTICAL_THRESHOLD_PX = 28;
export const TAB_TEAR_OFF_STRIP_SLOP_PX = 16;
export const PANE_TEAR_OFF_THRESHOLD_PX = 36;

export type TabStripDragPhase = "idle" | "reorder" | "tearoff" | "pane";

export interface UseTabStripTearOffOptions<T extends TearOffTabItem = TearOffTabItem> {
  windowId: WorkbenchWindowId;
  tabs: readonly T[];
  stripRef: RefObject<HTMLElement | null>;
  enabled?: boolean;
  instantTearOffSingleTab?: boolean;
  getTabLabel?: (tab: T) => string;
  getTabIconKind?: (tab: T) => string;
  getPreviewRect?: () => WorkbenchTabStripRect | null;
  getPaneLabel?: (tabCount: number) => string;
  onReorderTab?: (fromIndex: number, toIndex: number) => void;
  onRequestTearOffStart?: (mode: "tab" | "pane", tabIds: string[]) => Promise<boolean>;
  onPrepareTearOffDrop?: (
    mode: "tab" | "pane",
    tabIds: string[],
    dropTarget: WorkbenchDropTargetState | null
  ) => Promise<DragDropPreparationResult> | DragDropPreparationResult;
  getTransferSnapshots?: (
    tabIds: string[]
  ) => Promise<WorkbenchTransferSnapshotMap | undefined> | WorkbenchTransferSnapshotMap | undefined;
  onDragActiveChange?: (active: boolean) => void;
}

export interface TabPointerHandlers {
  onPointerDown: React.PointerEventHandler<HTMLElement>;
  onPointerMove: React.PointerEventHandler<HTMLElement>;
  onPointerUp: React.PointerEventHandler<HTMLElement>;
  onPointerCancel: React.PointerEventHandler<HTMLElement>;
  onClickCapture: React.MouseEventHandler<HTMLElement>;
}

export interface BlankStripPointerHandlers {
  onPointerDown: React.PointerEventHandler<HTMLElement>;
  onPointerMove: React.PointerEventHandler<HTMLElement>;
  onPointerUp: React.PointerEventHandler<HTMLElement>;
  onPointerCancel: React.PointerEventHandler<HTMLElement>;
}

export interface UseTabStripTearOffResult {
  draggingTabId: string | null;
  draggingFromIndex: number | null;
  draggingTabWidth: number;
  dragOffsetX: number;
  dragPhase: TabStripDragPhase;
  localInsertIndex: number | null;
  tabSlotRef: (tabId: string) => (el: HTMLElement | null) => void;
  getTabPointerProps: (tab: TearOffTabItem, index: number) => TabPointerHandlers;
  getBlankStripPointerProps: () => BlankStripPointerHandlers;
  reportDropZonesNow: (force?: boolean) => void;
  scheduleReportDropZones: () => void;
}

interface ActiveStripDragSession {
  kind: "tab" | "pane";
  pointerId: number;
  captureEl: HTMLElement | null;
  startX: number;
  startY: number;
  started: boolean;
  captured: boolean;
  phase: "pending" | "reorder" | "awaiting_guard" | "tearoff" | "pane";
  cancelled: boolean;
  ipcDragStarted: boolean;
  dragStartPromise: Promise<unknown> | null;
  lastMovePromise: Promise<unknown> | null;
  pendingCancelPromise: Promise<unknown> | null;
  lastDropTarget: WorkbenchDropTargetState | null;
  tabId: string | null;
  tabIds: string[];
  tabKind: string | null;
  tabLabel: string;
  fromIndex: number;
  measuredRects: Array<{ left: number; width: number }>;
  localInsertIndex: number | null;
}

function createStripDragSession(
  partial: Pick<
    ActiveStripDragSession,
    | "kind"
    | "pointerId"
    | "captureEl"
    | "startX"
    | "startY"
    | "tabId"
    | "tabIds"
    | "tabKind"
    | "tabLabel"
    | "fromIndex"
  >
): ActiveStripDragSession {
  return {
    ...partial,
    started: false,
    captured: false,
    phase: "pending",
    cancelled: false,
    ipcDragStarted: false,
    dragStartPromise: null,
    lastMovePromise: null,
    pendingCancelPromise: null,
    lastDropTarget: null,
    measuredRects: [],
    localInsertIndex: null,
  };
}

export function useTabStripTearOff<T extends TearOffTabItem = TearOffTabItem>(
  options: UseTabStripTearOffOptions<T>
): UseTabStripTearOffResult {
  const { windowId, tabs, stripRef, enabled = true } = options;

  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [draggingFromIndex, setDraggingFromIndex] = useState<number | null>(null);
  const [draggingTabWidth, setDraggingTabWidth] = useState(0);
  const [dragOffsetX, setDragOffsetX] = useState(0);
  const [dragPhase, setDragPhase] = useState<TabStripDragPhase>("idle");
  const [localInsertIndex, setLocalInsertIndex] = useState<number | null>(null);

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const slotElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const slotRefCallbacksRef = useRef<Map<string, (el: HTMLElement | null) => void>>(new Map());
  const sessionRef = useRef<ActiveStripDragSession | null>(null);
  const handledEventsRef = useRef<WeakSet<Event>>(new WeakSet());
  const rafHandleRef = useRef<FrameHandle | null>(null);
  const dropZoneRafRef = useRef<FrameHandle | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastDropSignatureRef = useRef<string | null>(null);
  const reportedActiveZoneRef = useRef(false);
  const detachGlobalListenersRef = useRef<(() => void) | null>(null);

  const tabSlotRef = useCallback((tabId: string) => {
    let cb = slotRefCallbacksRef.current.get(tabId);
    if (!cb) {
      cb = (el: HTMLElement | null) => {
        if (el) slotElsRef.current.set(tabId, el);
        else slotElsRef.current.delete(tabId);
      };
      slotRefCallbacksRef.current.set(tabId, cb);
    }
    return cb;
  }, []);

  const reportDropZonesNow = useCallback((force = false) => {
    const opts = optionsRef.current;
    const wb = tryGetVeloomClient()?.workbench;
    if (!wb?.reportDropZones) return;
    const payload =
      opts.enabled === false
        ? { windowId: opts.windowId, tabStripRect: null, tabRects: [] }
        : buildDropZonesPayload(opts.windowId, opts.stripRef.current, opts.tabs, slotElsRef.current);
    const sig = JSON.stringify(payload);
    if (!force && sig === lastDropSignatureRef.current) return;
    lastDropSignatureRef.current = sig;
    reportedActiveZoneRef.current = payload.tabStripRect !== null;
    void wb.reportDropZones(payload).catch(() => {});
  }, []);

  const scheduleReportDropZones = useCallback(() => {
    if (dropZoneRafRef.current !== null) return;
    dropZoneRafRef.current = scheduleAnimationFrame(() => {
      dropZoneRafRef.current = null;
      reportDropZonesNow(false);
    });
  }, [reportDropZonesNow]);

  const finalizeSession = useCallback(
    (session: ActiveStripDragSession, cancelled: boolean, dropCursorScreenPoint?: WorkbenchScreenPoint) => {
      if (sessionRef.current !== session) return;
      session.cancelled = cancelled;
      sessionRef.current = null;
      const hadPendingMove = rafHandleRef.current !== null;
      cancelScheduledFrame(rafHandleRef.current);
      rafHandleRef.current = null;
      detachGlobalListenersRef.current?.();
      detachGlobalListenersRef.current = null;
      if (session.captured) {
        tryReleasePointerCapture(session.captureEl, session.pointerId);
        session.captured = false;
      }

      const opts = optionsRef.current;
      const wasActive = session.started || session.phase !== "pending";
      setDraggingTabId(null);
      setDraggingFromIndex(null);
      setDraggingTabWidth(0);
      setDragOffsetX(0);
      setDragPhase("idle");
      setLocalInsertIndex(null);
      if (wasActive) opts.onDragActiveChange?.(false);

      if (!cancelled && session.phase === "reorder" && session.localInsertIndex !== null) {
        const toIndex = resolveReorderTargetIndex(
          session.fromIndex,
          session.localInsertIndex,
          opts.tabs.length
        );
        if (toIndex !== null) opts.onReorderTab?.(session.fromIndex, toIndex);
        return;
      }

      if (session.ipcDragStarted) {
        const mode = session.kind === "pane" ? "pane" : "tab";
        dispatchIpcDragEnd({
          sourceWindowId: opts.windowId,
          mode,
          cancelled,
          startPromise: session.dragStartPromise,
          lastMovePromise: session.lastMovePromise,
          flushFinalMove: hadPendingMove,
          getDropTarget: () => session.lastDropTarget,
          dropCursorScreenPoint,
          prepareDrop: opts.onPrepareTearOffDrop
            ? (dropTarget) => opts.onPrepareTearOffDrop!(mode, session.tabIds, dropTarget)
            : undefined,
          resolveSnapshots:
            !opts.onPrepareTearOffDrop && opts.getTransferSnapshots
              ? async () => opts.getTransferSnapshots?.(session.tabIds)
              : undefined,
        });
      }
    },
    []
  );

  const scheduleDragMove = useCallback(() => {
    if (rafHandleRef.current !== null) return;
    rafHandleRef.current = scheduleAnimationFrame(() => {
      rafHandleRef.current = null;
      const active = sessionRef.current;
      if (!active || active.cancelled || !active.ipcDragStarted) return;
      const movePromise = tryGetVeloomClient()
        ?.workbench?.dragMove?.({ sourceWindowId: optionsRef.current.windowId })
        .then((res) => {
          if (res && res.dropTarget !== undefined) {
            active.lastDropTarget = res.dropTarget;
          }
          return res;
        })
        .catch(() => undefined);
      if (movePromise) active.lastMovePromise = movePromise;
    });
  }, []);

  const cancelIpcTearOffToLocalReorder = useCallback((session: ActiveStripDragSession, clientX: number) => {
    const opts = optionsRef.current;
    cancelScheduledFrame(rafHandleRef.current);
    rafHandleRef.current = null;
    if (session.ipcDragStarted) {
      const startPromise = session.dragStartPromise;
      const lastMovePromise = session.lastMovePromise;
      session.ipcDragStarted = false;
      session.dragStartPromise = null;
      session.lastMovePromise = null;
      session.lastDropTarget = null;
      const prevCancel = session.pendingCancelPromise;
      const wb = tryGetVeloomClient()?.workbench;
      if (wb?.dragEnd) {
        const cancelChain = (async () => {
          try {
            if (prevCancel) await prevCancel;
          } catch {
            // ignore
          }
          try {
            if (startPromise) await startPromise;
          } catch {
            // ignore
          }
          try {
            if (lastMovePromise) await lastMovePromise;
          } catch {
            // ignore
          }
          await wb.dragEnd({ sourceWindowId: opts.windowId, cancelled: true }).catch(() => {});
        })();
        session.pendingCancelPromise = cancelChain;
        void cancelChain.finally(() => {
          if (session.pendingCancelPromise === cancelChain) {
            session.pendingCancelPromise = null;
          }
        });
      }
    }
    session.phase = "reorder";
    session.measuredRects = opts.tabs.map((tab) => {
      const rect = slotElsRef.current.get(tab.id)?.getBoundingClientRect();
      return rect ? { left: rect.left, width: rect.width } : { left: 0, width: 0 };
    });
    const nextInsert = computeLocalInsertIndex(clientX, session.measuredRects);
    session.localInsertIndex = nextInsert;
    setDragPhase("reorder");
    setLocalInsertIndex(nextInsert);
    setDragOffsetX(clientX - session.startX);
  }, []);

  const beginIpcTearOff = useCallback(
    (session: ActiveStripDragSession, mode: "tab" | "pane") => {
      if (
        session.phase === "awaiting_guard" ||
        session.phase === "tearoff" ||
        session.phase === "pane" ||
        session.tabIds.length === 0
      ) {
        return;
      }
      session.phase = "awaiting_guard";
      session.localInsertIndex = null;
      setLocalInsertIndex(null);
      setDragOffsetX(0);

      const opts = optionsRef.current;
      const runStart = async () => {
        if (opts.onRequestTearOffStart) {
          let allowed = false;
          try {
            allowed = await opts.onRequestTearOffStart(mode, session.tabIds);
          } catch {
            allowed = false;
          }
          if (
            !allowed ||
            session.cancelled ||
            sessionRef.current !== session ||
            session.phase !== "awaiting_guard"
          ) {
            if (!allowed && sessionRef.current === session) finalizeSession(session, true);
            return;
          }
        }
        if (session.pendingCancelPromise) {
          await session.pendingCancelPromise.catch(() => {});
        }
        if (session.cancelled || sessionRef.current !== session || session.phase !== "awaiting_guard") return;

        reportDropZonesNow(true);
        const wb = tryGetVeloomClient()?.workbench;
        if (!wb?.dragStart) {
          finalizeSession(session, true);
          return;
        }

        const nextPhase: TabStripDragPhase = mode === "pane" ? "pane" : "tearoff";
        session.phase = nextPhase;
        session.ipcDragStarted = true;
        setDragPhase(nextPhase);
        if (mode === "tab" && session.tabId) setDraggingTabId(session.tabId);

        const rawLabel =
          mode === "pane"
            ? (opts.getPaneLabel?.(session.tabIds.length) ?? session.tabLabel)
            : session.tabLabel;
        const label = rawLabel.slice(0, 256);
        const previewRect = mode === "tab" ? (opts.getPreviewRect?.() ?? null) : null;

        session.dragStartPromise = wb
          .dragStart({
            sourceWindowId: opts.windowId,
            mode,
            tabIds: session.tabIds,
            label,
            ...(mode === "tab" && session.tabKind ? { iconKind: session.tabKind } : {}),
            ...(previewRect ? { previewRect } : {}),
          })
          .then((res) => {
            if (res && res.dropTarget !== undefined) {
              session.lastDropTarget = res.dropTarget;
            }
            if (res && res.ok === false && sessionRef.current === session && session.phase === nextPhase) {
              session.ipcDragStarted = false;
              finalizeSession(session, true);
            }
            return res;
          })
          .catch(() => {
            if (sessionRef.current === session && session.phase === nextPhase) {
              session.ipcDragStarted = false;
              finalizeSession(session, true);
            }
          });
      };
      void runStart();
    },
    [finalizeSession, reportDropZonesNow]
  );

  const handlePointerMoveEvent = useCallback(
    (ev: PointerEvent) => {
      if (handledEventsRef.current.has(ev)) return;
      handledEventsRef.current.add(ev);
      const session = sessionRef.current;
      if (!session || session.cancelled || ev.pointerId !== session.pointerId) return;

      const dx = ev.clientX - session.startX;
      const dy = ev.clientY - session.startY;
      const dist = Math.hypot(dx, dy);

      if (session.kind === "pane") {
        if (!session.started && dist > TAB_DRAG_START_THRESHOLD_PX) {
          session.started = true;
          session.captured = trySetPointerCapture(session.captureEl, session.pointerId);
          optionsRef.current.onDragActiveChange?.(true);
        }
        if (session.phase === "pending" && dist > PANE_TEAR_OFF_THRESHOLD_PX) {
          beginIpcTearOff(session, "pane");
        } else if (session.phase === "pane" && session.ipcDragStarted) {
          scheduleDragMove();
        }
        return;
      }

      if (!session.started) {
        if (dist <= TAB_DRAG_START_THRESHOLD_PX) return;
        session.started = true;
        session.captured = trySetPointerCapture(session.captureEl, session.pointerId);
        suppressNextClickRef.current = true;
        if (suppressClickTimerRef.current !== null) globalThis.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = globalThis.setTimeout(() => {
          suppressNextClickRef.current = false;
          suppressClickTimerRef.current = null;
        }, 300);
        optionsRef.current.onDragActiveChange?.(true);
        session.measuredRects = optionsRef.current.tabs.map((tab) => {
          const rect = slotElsRef.current.get(tab.id)?.getBoundingClientRect();
          return rect ? { left: rect.left, width: rect.width } : { left: 0, width: 0 };
        });
        if (session.tabId) {
          setDraggingTabId(session.tabId);
          setDraggingFromIndex(session.fromIndex);
          setDraggingTabWidth(session.measuredRects[session.fromIndex]?.width ?? 0);
        }
      }

      const instantSingleTab = Boolean(
        optionsRef.current.instantTearOffSingleTab && optionsRef.current.tabs.length === 1
      );
      const stripRect = optionsRef.current.stripRef.current?.getBoundingClientRect() ?? null;
      const backInsideStrip =
        !instantSingleTab &&
        isPointerInsideStripReentryBand(ev.clientX, ev.clientY, session.startY, stripRect, 10);

      if (session.phase === "awaiting_guard") {
        if (backInsideStrip) {
          cancelIpcTearOffToLocalReorder(session, ev.clientX);
        }
        return;
      }

      if (session.phase === "tearoff") {
        if (backInsideStrip) {
          cancelIpcTearOffToLocalReorder(session, ev.clientX);
          return;
        }
        if (session.ipcDragStarted) scheduleDragMove();
        return;
      }

      const canTearOff = session.tabIds.length > 0 && Boolean(tryGetVeloomClient()?.workbench?.dragStart);
      if (instantSingleTab && canTearOff) {
        beginIpcTearOff(session, "tab");
        return;
      }
      const outsideVertically = isPointerOutsideStripVertically(
        ev.clientY,
        session.startY,
        stripRect,
        TAB_TEAR_OFF_STRIP_SLOP_PX,
        TAB_TEAR_OFF_VERTICAL_THRESHOLD_PX
      );
      if (outsideVertically && canTearOff) {
        beginIpcTearOff(session, "tab");
        return;
      }

      // Local horizontal reorder inside strip band: ZERO IPC calls, Chrome-style live offset + slot preview
      if (session.phase !== "reorder") {
        session.phase = "reorder";
        setDragPhase("reorder");
      }
      setDragOffsetX(dx);
      const nextInsert = computeLocalInsertIndex(ev.clientX, session.measuredRects);
      if (nextInsert !== session.localInsertIndex) {
        session.localInsertIndex = nextInsert;
        setLocalInsertIndex(nextInsert);
      }
    },
    [beginIpcTearOff, cancelIpcTearOffToLocalReorder, scheduleDragMove]
  );

  const handlePointerEndEvent = useCallback(
    (ev: PointerEvent, cancelled: boolean) => {
      if (handledEventsRef.current.has(ev)) return;
      handledEventsRef.current.add(ev);
      const session = sessionRef.current;
      if (session && ev.pointerId === session.pointerId) {
        finalizeSession(session, cancelled, cancelled ? undefined : extractDropScreenPoint(ev));
      }
    },
    [finalizeSession]
  );

  const startListening = useCallback(() => {
    detachGlobalListenersRef.current?.();
    detachGlobalListenersRef.current = attachWindowDragListeners({
      onMove: handlePointerMoveEvent,
      onUp: (ev) => handlePointerEndEvent(ev, false),
      onCancel: (ev) => handlePointerEndEvent(ev, true),
      onEscape: (ev) => {
        const session = sessionRef.current;
        if (!session) return;
        ev.preventDefault();
        finalizeSession(session, true);
      },
    });
  }, [finalizeSession, handlePointerEndEvent, handlePointerMoveEvent]);

  const getTabPointerProps = useCallback(
    (tab: TearOffTabItem, index: number): TabPointerHandlers => ({
      onPointerDown: (e) => {
        const opts = optionsRef.current;
        if (opts.enabled === false || e.button !== 0 || e.isPrimary === false) return;
        if (isCloseButtonTarget(e.target) || (opts.tabs.length === 1 && tab.kind === "guide")) return;

        suppressNextClickRef.current = false;
        e.stopPropagation();
        if (sessionRef.current) finalizeSession(sessionRef.current, true);

        const matched = opts.tabs[index] as T | undefined;
        const label = matched && opts.getTabLabel ? opts.getTabLabel(matched) : tab.title;
        const iconKind = matched && opts.getTabIconKind ? opts.getTabIconKind(matched) : tab.kind;
        sessionRef.current = createStripDragSession({
          kind: "tab",
          pointerId: e.pointerId,
          captureEl: e.currentTarget,
          startX: e.clientX,
          startY: e.clientY,
          tabId: tab.id,
          tabIds: isTabDetachable(tab) ? [tab.id] : [],
          tabKind: iconKind,
          tabLabel: label,
          fromIndex: index,
        });
        startListening();
      },
      onPointerMove: (e) => handlePointerMoveEvent(e.nativeEvent),
      onPointerUp: (e) => handlePointerEndEvent(e.nativeEvent, false),
      onPointerCancel: (e) => handlePointerEndEvent(e.nativeEvent, true),
      onClickCapture: (e) => {
        if (!suppressNextClickRef.current) return;
        suppressNextClickRef.current = false;
        if (suppressClickTimerRef.current !== null) {
          globalThis.clearTimeout(suppressClickTimerRef.current);
          suppressClickTimerRef.current = null;
        }
        e.preventDefault();
        e.stopPropagation();
      },
    }),
    [finalizeSession, handlePointerEndEvent, handlePointerMoveEvent, startListening]
  );

  const getBlankStripPointerProps = useCallback(
    (): BlankStripPointerHandlers => ({
      onPointerDown: (e) => {
        const opts = optionsRef.current;
        if (opts.enabled === false || e.button !== 0 || e.isPrimary === false) return;
        if (isInteractiveStripChild(e.target)) return;

        const detachableTabIds = opts.tabs.filter(isTabDetachable).map((item) => item.id);
        if (detachableTabIds.length === 0) return;

        if (sessionRef.current) finalizeSession(sessionRef.current, true);
        sessionRef.current = createStripDragSession({
          kind: "pane",
          pointerId: e.pointerId,
          captureEl: e.currentTarget,
          startX: e.clientX,
          startY: e.clientY,
          tabId: null,
          tabIds: detachableTabIds,
          tabKind: null,
          tabLabel: opts.getPaneLabel?.(detachableTabIds.length) ?? `${detachableTabIds.length}`,
          fromIndex: -1,
        });
        startListening();
      },
      onPointerMove: (e) => handlePointerMoveEvent(e.nativeEvent),
      onPointerUp: (e) => handlePointerEndEvent(e.nativeEvent, false),
      onPointerCancel: (e) => handlePointerEndEvent(e.nativeEvent, true),
    }),
    [finalizeSession, handlePointerEndEvent, handlePointerMoveEvent, startListening]
  );

  const tabKey = `${windowId}\0${tabs.map((item) => item.id).join("\0")}`;
  useEffect(() => {
    void tabKey;
    reportDropZonesNow(false);
    const stripEl = stripRef.current;
    const onResize = () => reportDropZonesNow(false);
    if (typeof window !== "undefined") window.addEventListener("resize", onResize);
    let ro: ResizeObserver | null = null;
    if (enabled && stripEl && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => reportDropZonesNow(false));
      ro.observe(stripEl);
    }
    return () => {
      ro?.disconnect();
      if (typeof window !== "undefined") window.removeEventListener("resize", onResize);
    };
  }, [enabled, tabKey, stripRef, reportDropZonesNow]);

  useEffect(() => {
    return () => {
      if (suppressClickTimerRef.current !== null) {
        globalThis.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = null;
      }
      cancelScheduledFrame(dropZoneRafRef.current);
      dropZoneRafRef.current = null;
      const active = sessionRef.current;
      if (active) {
        finalizeSession(active, true);
      } else {
        cancelScheduledFrame(rafHandleRef.current);
        rafHandleRef.current = null;
        detachGlobalListenersRef.current?.();
        detachGlobalListenersRef.current = null;
      }
      if (reportedActiveZoneRef.current) {
        reportedActiveZoneRef.current = false;
        void tryGetVeloomClient()
          ?.workbench?.reportDropZones?.({
            windowId: optionsRef.current.windowId,
            tabStripRect: null,
            tabRects: [],
          })
          .catch(() => {});
      }
    };
  }, [finalizeSession]);

  return {
    draggingTabId,
    draggingFromIndex,
    draggingTabWidth,
    dragOffsetX,
    dragPhase,
    localInsertIndex,
    tabSlotRef,
    getTabPointerProps,
    getBlankStripPointerProps,
    reportDropZonesNow,
    scheduleReportDropZones,
  };
}
