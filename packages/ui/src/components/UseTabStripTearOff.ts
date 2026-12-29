import type {
  DetachedWorkbenchWindowId,
  WorkbenchDropZonesPayload,
  WorkbenchTabItemRect,
  WorkbenchTabStripRect,
  WorkbenchTransferSnapshotMap,
  WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import type React from "react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { tryGetVeloomClient } from "../services/VeloomClient.js";

export const TAB_DRAG_START_THRESHOLD_PX = 6;
export const TAB_TEAR_OFF_VERTICAL_THRESHOLD_PX = 28;
export const PANE_TEAR_OFF_THRESHOLD_PX = 36;
export const WINDOW_DRAG_START_THRESHOLD_PX = 4;

export interface TearOffTabItem {
  id: string;
  kind: string;
  title: string;
}

export type TabStripDragPhase = "idle" | "reorder" | "tearoff" | "pane";

export interface UseTabStripTearOffOptions<T extends TearOffTabItem = TearOffTabItem> {
  windowId: WorkbenchWindowId;
  tabs: readonly T[];
  stripRef: RefObject<HTMLElement | null>;
  enabled?: boolean;
  getTabLabel?: (tab: T) => string;
  getPaneLabel?: (tabCount: number) => string;
  onReorderTab?: (fromIndex: number, toIndex: number) => void;
  onRequestTearOffStart?: (mode: "tab" | "pane", tabIds: string[]) => Promise<boolean>;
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
  dragPhase: TabStripDragPhase;
  localInsertIndex: number | null;
  tabSlotRef: (tabId: string) => (el: HTMLElement | null) => void;
  getTabPointerProps: (tab: TearOffTabItem, index: number) => TabPointerHandlers;
  getBlankStripPointerProps: () => BlankStripPointerHandlers;
  reportDropZonesNow: (force?: boolean) => void;
}

export interface UseDetachedWindowDragHandleOptions {
  windowId: DetachedWorkbenchWindowId;
  tabIds: string[];
  label: string;
  onRequestDockStart?: () => Promise<boolean>;
  getTransferSnapshots?: (
    tabIds: string[]
  ) => Promise<WorkbenchTransferSnapshotMap | undefined> | WorkbenchTransferSnapshotMap | undefined;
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
  tabId: string | null;
  tabIds: string[];
  tabKind: string | null;
  tabLabel: string;
  fromIndex: number;
  measuredRects: Array<{ left: number; width: number }>;
  localInsertIndex: number | null;
}

interface ActiveWindowDragSession {
  pointerId: number;
  captureEl: HTMLElement | null;
  captured: boolean;
  startScreenX: number;
  startScreenY: number;
  startClientX: number;
  startClientY: number;
  startWinX: number;
  startWinY: number;
  phase: "pending" | "awaiting_guard" | "dragging";
  cancelled: boolean;
  ipcDragStarted: boolean;
  dragStartPromise: Promise<unknown> | null;
  pendingPos: { x: number; y: number } | null;
}

type FrameHandle = { id: number; viaRaf: boolean };

export function isTabDetachable(tab: TearOffTabItem): boolean {
  return tab.kind !== "guide" && tab.kind !== "agent";
}

export function computeLocalInsertIndex(
  clientX: number,
  tabRects: readonly { left: number; width: number }[]
): number {
  for (let i = 0; i < tabRects.length; i += 1) {
    const rect = tabRects[i];
    if (rect && clientX < rect.left + rect.width / 2) return i;
  }
  return tabRects.length;
}

export function resolveReorderTargetIndex(
  fromIndex: number,
  insertIndex: number,
  tabCount: number
): number | null {
  if (tabCount <= 1 || fromIndex < 0 || fromIndex >= tabCount) return null;
  const clampedInsert = Math.max(0, Math.min(tabCount, insertIndex));
  if (clampedInsert === fromIndex || clampedInsert === fromIndex + 1) return null;
  const target = clampedInsert > fromIndex ? clampedInsert - 1 : clampedInsert;
  return Math.max(0, Math.min(tabCount - 1, target));
}

function toDropRect(rect: DOMRect | null | undefined): WorkbenchTabStripRect | null {
  if (!rect) return null;
  if (
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    return null;
  }
  const width = Math.max(0, Math.round(rect.width));
  const height = Math.max(0, Math.round(rect.height));
  if (width === 0 || height === 0) return null;
  return { x: Math.round(rect.left), y: Math.round(rect.top), width, height };
}

export function buildDropZonesPayload(
  windowId: WorkbenchWindowId,
  stripEl: HTMLElement | null,
  tabs: readonly TearOffTabItem[],
  slotEls: ReadonlyMap<string, HTMLElement>
): WorkbenchDropZonesPayload {
  const tabStripRect = toDropRect(stripEl?.getBoundingClientRect());
  if (!tabStripRect) return { windowId, tabStripRect: null, tabRects: [] };

  const tabRects: WorkbenchTabItemRect[] = [];
  const limit = Math.min(tabs.length, 200);
  for (let i = 0; i < limit; i += 1) {
    const tab = tabs[i];
    if (!tab) continue;
    const rect = toDropRect(slotEls.get(tab.id)?.getBoundingClientRect());
    if (rect) tabRects.push({ ...rect, tabId: tab.id, index: i });
  }
  return { windowId, tabStripRect, tabRects };
}

function isCloseButtonTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('.rp-tab-close, [data-tab-close="true"]'));
}

function isInteractiveStripChild(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        'button, a, input, select, textarea, [role="tab"], [role="tablist"], [role="menu"], .rp-tab, .rp-tab-slot, .rp-strip-controls, .rp-add-btn'
      )
    )
  );
}

function trySetPointerCapture(el: HTMLElement | null, pointerId: number): boolean {
  if (!el || typeof el.setPointerCapture !== "function") return false;
  try {
    el.setPointerCapture(pointerId);
    return true;
  } catch {
    return false;
  }
}

function tryReleasePointerCapture(el: HTMLElement | null, pointerId: number): void {
  if (!el || typeof el.releasePointerCapture !== "function") return;
  try {
    el.releasePointerCapture(pointerId);
  } catch {
    // Ignore when capture was already released or element unmounted.
  }
}

function scheduleAnimationFrame(cb: () => void): FrameHandle {
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    return { id: window.requestAnimationFrame(cb), viaRaf: true };
  }
  return { id: globalThis.setTimeout(cb, 16) as unknown as number, viaRaf: false };
}

function cancelScheduledFrame(handle: FrameHandle | null): void {
  if (!handle) return;
  if (handle.viaRaf && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(handle.id);
  } else {
    globalThis.clearTimeout(handle.id);
  }
}

function attachWindowDragListeners(handlers: {
  onMove: (ev: PointerEvent) => void;
  onUp: (ev: PointerEvent) => void;
  onCancel: (ev: PointerEvent) => void;
  onEscape: (ev: KeyboardEvent) => void;
}): () => void {
  if (typeof window === "undefined") return () => {};
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") handlers.onEscape(ev);
  };
  window.addEventListener("pointermove", handlers.onMove);
  window.addEventListener("pointerup", handlers.onUp);
  window.addEventListener("pointercancel", handlers.onCancel);
  window.addEventListener("keydown", onKeyDown, true);
  return () => {
    window.removeEventListener("pointermove", handlers.onMove);
    window.removeEventListener("pointerup", handlers.onUp);
    window.removeEventListener("pointercancel", handlers.onCancel);
    window.removeEventListener("keydown", onKeyDown, true);
  };
}

function dispatchIpcDragEnd(
  sourceWindowId: WorkbenchWindowId,
  cancelled: boolean,
  startPromise: Promise<unknown> | null,
  resolveSnapshots?: () => Promise<WorkbenchTransferSnapshotMap | undefined>
): void {
  const wb = tryGetVeloomClient()?.workbench;
  if (!wb?.dragEnd) return;
  const run = async () => {
    if (startPromise) {
      try {
        await startPromise;
      } catch {
        // Proceed to close drag session even if dragStart failed.
      }
    }
    let transferSnapshots: WorkbenchTransferSnapshotMap | undefined;
    if (!cancelled && resolveSnapshots) {
      try {
        transferSnapshots = await resolveSnapshots();
      } catch {
        transferSnapshots = undefined;
      }
    }
    try {
      await wb.dragEnd({
        sourceWindowId,
        cancelled,
        ...(transferSnapshots ? { transferSnapshots } : {}),
      });
    } catch {
      // Ignore teardown errors.
    }
  };
  void run();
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
    measuredRects: [],
    localInsertIndex: null,
  };
}

export function useTabStripTearOff<T extends TearOffTabItem = TearOffTabItem>(
  options: UseTabStripTearOffOptions<T>
): UseTabStripTearOffResult {
  const { windowId, tabs, stripRef, enabled = true } = options;

  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dragPhase, setDragPhase] = useState<TabStripDragPhase>("idle");
  const [localInsertIndex, setLocalInsertIndex] = useState<number | null>(null);

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const slotElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const slotRefCallbacksRef = useRef<Map<string, (el: HTMLElement | null) => void>>(new Map());
  const sessionRef = useRef<ActiveStripDragSession | null>(null);
  const handledEventsRef = useRef<WeakSet<Event>>(new WeakSet());
  const rafHandleRef = useRef<FrameHandle | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastDropSignatureRef = useRef<string | null>(null);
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
    void wb.reportDropZones(payload).catch(() => {});
  }, []);

  const finalizeSession = useCallback((session: ActiveStripDragSession, cancelled: boolean) => {
    if (sessionRef.current !== session) return;
    session.cancelled = cancelled;
    sessionRef.current = null;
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
      dispatchIpcDragEnd(
        opts.windowId,
        cancelled,
        session.dragStartPromise,
        opts.getTransferSnapshots ? async () => opts.getTransferSnapshots?.(session.tabIds) : undefined
      );
    }
  }, []);

  const scheduleDragMove = useCallback(() => {
    if (rafHandleRef.current !== null) return;
    rafHandleRef.current = scheduleAnimationFrame(() => {
      rafHandleRef.current = null;
      const active = sessionRef.current;
      if (!active || active.cancelled || !active.ipcDragStarted) return;
      void tryGetVeloomClient()
        ?.workbench?.dragMove?.({ sourceWindowId: optionsRef.current.windowId })
        .catch(() => {});
    });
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

      const opts = optionsRef.current;
      const runStart = async () => {
        if (opts.onRequestTearOffStart) {
          let allowed = false;
          try {
            allowed = await opts.onRequestTearOffStart(mode, session.tabIds);
          } catch {
            allowed = false;
          }
          if (!allowed || session.cancelled || sessionRef.current !== session) {
            if (sessionRef.current === session) finalizeSession(session, true);
            return;
          }
        }
        if (session.cancelled || sessionRef.current !== session) return;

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

        session.dragStartPromise = wb
          .dragStart({
            sourceWindowId: opts.windowId,
            mode,
            tabIds: session.tabIds,
            label,
            ...(mode === "tab" && session.tabKind ? { iconKind: session.tabKind } : {}),
          })
          .then((res) => {
            if (res && res.ok === false && sessionRef.current === session) {
              session.ipcDragStarted = false;
              finalizeSession(session, true);
            }
            return res;
          })
          .catch(() => {
            if (sessionRef.current === session) {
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
        if (session.tabId) setDraggingTabId(session.tabId);
      }

      if (session.phase === "awaiting_guard") return;
      if (session.phase === "tearoff") {
        if (session.ipcDragStarted) scheduleDragMove();
        return;
      }

      const canTearOff = session.tabIds.length > 0 && Boolean(tryGetVeloomClient()?.workbench?.dragStart);
      if (Math.abs(dy) > TAB_TEAR_OFF_VERTICAL_THRESHOLD_PX && canTearOff) {
        beginIpcTearOff(session, "tab");
        return;
      }

      // Local horizontal reorder (|dy| <= 28px): ZERO IPC calls
      if (session.phase !== "reorder") {
        session.phase = "reorder";
        setDragPhase("reorder");
      }
      const nextInsert = computeLocalInsertIndex(ev.clientX, session.measuredRects);
      if (nextInsert !== session.localInsertIndex) {
        session.localInsertIndex = nextInsert;
        setLocalInsertIndex(nextInsert);
      }
    },
    [beginIpcTearOff, scheduleDragMove]
  );

  const handlePointerEndEvent = useCallback(
    (ev: PointerEvent, cancelled: boolean) => {
      if (handledEventsRef.current.has(ev)) return;
      handledEventsRef.current.add(ev);
      const session = sessionRef.current;
      if (session && ev.pointerId === session.pointerId) {
        finalizeSession(session, cancelled);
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
        sessionRef.current = createStripDragSession({
          kind: "tab",
          pointerId: e.pointerId,
          captureEl: e.currentTarget,
          startX: e.clientX,
          startY: e.clientY,
          tabId: tab.id,
          tabIds: isTabDetachable(tab) ? [tab.id] : [],
          tabKind: tab.kind,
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
      const active = sessionRef.current;
      if (active) {
        finalizeSession(active, true);
      } else {
        cancelScheduledFrame(rafHandleRef.current);
        rafHandleRef.current = null;
        detachGlobalListenersRef.current?.();
        detachGlobalListenersRef.current = null;
      }
    };
  }, [finalizeSession]);

  return {
    draggingTabId,
    dragPhase,
    localInsertIndex,
    tabSlotRef,
    getTabPointerProps,
    getBlankStripPointerProps,
    reportDropZonesNow,
  };
}

export function useDetachedWindowDragHandle(options: UseDetachedWindowDragHandleOptions): {
  dragging: boolean;
  handlePointerDown: React.PointerEventHandler<HTMLElement>;
} {
  const [dragging, setDragging] = useState(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const sessionRef = useRef<ActiveWindowDragSession | null>(null);
  const rafHandleRef = useRef<FrameHandle | null>(null);
  const detachListenersRef = useRef<(() => void) | null>(null);

  const finishWindowDrag = useCallback((session: ActiveWindowDragSession, cancelled: boolean) => {
    if (sessionRef.current !== session) return;
    session.cancelled = cancelled;
    sessionRef.current = null;
    cancelScheduledFrame(rafHandleRef.current);
    rafHandleRef.current = null;
    detachListenersRef.current?.();
    detachListenersRef.current = null;
    if (session.captured) {
      tryReleasePointerCapture(session.captureEl, session.pointerId);
      session.captured = false;
    }
    setDragging(false);
    if (session.ipcDragStarted) {
      const opts = optionsRef.current;
      dispatchIpcDragEnd(
        opts.windowId,
        cancelled,
        session.dragStartPromise,
        opts.getTransferSnapshots ? async () => opts.getTransferSnapshots?.(opts.tabIds) : undefined
      );
    }
  }, []);

  const flushPendingWindowMove = useCallback(() => {
    if (rafHandleRef.current !== null) return;
    rafHandleRef.current = scheduleAnimationFrame(() => {
      rafHandleRef.current = null;
      const active = sessionRef.current;
      if (!active || active.cancelled || active.phase !== "dragging") return;
      const wb = tryGetVeloomClient()?.workbench;
      const windowId = optionsRef.current.windowId;
      if (active.pendingPos && wb?.moveWindow) {
        void wb.moveWindow({ windowId, x: active.pendingPos.x, y: active.pendingPos.y }).catch(() => {});
      }
      if (active.ipcDragStarted && wb?.dragMove) {
        void wb.dragMove({ sourceWindowId: windowId }).catch(() => {});
      }
    });
  }, []);

  const handlePointerDown: React.PointerEventHandler<HTMLElement> = useCallback(
    (e) => {
      if (e.button !== 0 || e.isPrimary === false) return;
      if (
        e.target instanceof Element &&
        e.target !== e.currentTarget &&
        e.target.closest('button, a, input, select, textarea, [role="tab"], [role="menu"]')
      ) {
        return;
      }

      if (sessionRef.current) finishWindowDrag(sessionRef.current, true);

      const session: ActiveWindowDragSession = {
        pointerId: e.pointerId,
        captureEl: e.currentTarget,
        captured: false,
        startScreenX: e.screenX,
        startScreenY: e.screenY,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startWinX: typeof window !== "undefined" && Number.isFinite(window.screenX) ? window.screenX : 0,
        startWinY: typeof window !== "undefined" && Number.isFinite(window.screenY) ? window.screenY : 0,
        phase: "pending",
        cancelled: false,
        ipcDragStarted: false,
        dragStartPromise: null,
        pendingPos: null,
      };
      sessionRef.current = session;
      session.captured = trySetPointerCapture(e.currentTarget, e.pointerId);

      const startDragging = (initialPos: { x: number; y: number }) => {
        if (session.phase !== "pending") return;
        session.phase = "awaiting_guard";
        session.pendingPos = initialPos;

        const runStart = async () => {
          const opts = optionsRef.current;
          if (opts.onRequestDockStart) {
            let allowed = false;
            try {
              allowed = await opts.onRequestDockStart();
            } catch {
              allowed = false;
            }
            if (!allowed || session.cancelled || sessionRef.current !== session) {
              if (sessionRef.current === session) finishWindowDrag(session, true);
              return;
            }
          }
          if (session.cancelled || sessionRef.current !== session) return;

          session.phase = "dragging";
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
                windowOffset: { x: Math.round(session.startClientX), y: Math.round(session.startClientY) },
              })
              .catch(() => {
                if (sessionRef.current === session) session.ipcDragStarted = false;
              });
          }
          flushPendingWindowMove();
        };
        void runStart();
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
          const nextPos = { x: Math.round(session.startWinX + dx), y: Math.round(session.startWinY + dy) };

          if (session.phase === "pending") {
            if (Math.hypot(dx, dy) > WINDOW_DRAG_START_THRESHOLD_PX) startDragging(nextPos);
            return;
          }
          session.pendingPos = nextPos;
          if (session.phase === "dragging") flushPendingWindowMove();
        },
        onUp: (ev) => {
          if (sessionRef.current === session && ev.pointerId === session.pointerId) {
            finishWindowDrag(session, false);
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

  return { dragging, handlePointerDown };
}
