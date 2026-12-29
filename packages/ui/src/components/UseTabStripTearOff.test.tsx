import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type {
  WorkbenchDropTargetState,
  WorkbenchWindowApi,
  WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockVeloomClient, resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import {
  RightWorkbenchTabStrip,
  type RightWorkbenchTabStripProps,
  type StripTab,
} from "./RightWorkbenchTabStrip.js";
import {
  computeLocalInsertIndex,
  isTabDetachable,
  resolveReorderTargetIndex,
  useDetachedWindowDragHandle,
} from "./UseTabStripTearOff.js";

function makeMockWorkbenchApi() {
  const reportDropZones = vi.fn(async () => ({ ok: true }));
  const dragStart = vi.fn(async () => ({ ok: true, dragId: "drag-1", dropTarget: null }));
  const dragMove = vi.fn(async () => ({ ok: true, dropTarget: null }));
  const dragEnd = vi.fn(async () => ({ ok: true, action: "detached" as const }));
  const moveWindow = vi.fn(async () => ({ ok: true }));
  const toggleMaximizeWindow = vi.fn(async () => ({ ok: true, maximized: true }));

  const workbench = {
    getState: vi.fn(),
    syncMainGroup: vi.fn(),
    detachTabs: vi.fn(),
    mergeTabs: vi.fn(),
    dockWindow: vi.fn(),
    closeEmptyWindow: vi.fn(),
    consumeTransfer: vi.fn(),
    forwardToMainChat: vi.fn(),
    reportDropZones,
    dragStart,
    dragMove,
    dragEnd,
    moveWindow,
    toggleMaximizeWindow,
    restoreLayout: vi.fn(),
    listWindows: vi.fn(async () => []),
    onStateUpdated: vi.fn(() => () => {}),
    onDropTargetUpdated: vi.fn(() => () => {}),
    onForwardedToMainChat: vi.fn(() => () => {}),
  } satisfies WorkbenchWindowApi;

  return { workbench, reportDropZones, dragStart, dragMove, dragEnd, moveWindow, toggleMaximizeWindow };
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

const SAMPLE_TABS: StripTab[] = [
  { id: "files", kind: "files", title: "Files" },
  { id: "term-1", kind: "terminal", title: "Terminal" },
  {
    id: "browser-1",
    kind: "browser",
    title: "Docs",
    initialUrl: "https://example.com",
    currentUrl: "https://example.com",
  },
];

function mockStripAndTabRects(container: HTMLElement) {
  const strip = container.querySelector<HTMLElement>('[data-testid="workbench-tab-strip"]');
  if (strip) {
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(makeRect(0, 0, 500, 40));
  }
  const slots = Array.from(container.querySelectorAll<HTMLElement>(".rp-tab-slot"));
  slots.forEach((slot, idx) => {
    vi.spyOn(slot, "getBoundingClientRect").mockReturnValue(makeRect(idx * 120, 4, 120, 32));
  });
  return { strip: strip!, slots };
}

function buildStripProps(overrides: Partial<RightWorkbenchTabStripProps> = {}): RightWorkbenchTabStripProps {
  return {
    windowId: "main",
    tabs: SAMPLE_TABS,
    activeTabId: "files",
    visible: true,
    fullscreen: false,
    onSelectTab: vi.fn(),
    onCloseTab: vi.fn(),
    onToggleFullscreen: vi.fn(),
    onCollapse: vi.fn(),
    ...overrides,
  };
}

function renderStrip(overrides: Partial<RightWorkbenchTabStripProps> = {}) {
  const props = buildStripProps(overrides);
  const view = render(<RightWorkbenchTabStrip {...props} />);
  const rects = mockStripAndTabRects(view.container);
  return { ...view, ...rects, props };
}

function makePointerDownEvent(
  handleEl: HTMLElement,
  pointerId: number,
  clientX: number,
  clientY: number,
  screenX: number,
  screenY: number
): React.PointerEvent<HTMLElement> {
  return {
    button: 0,
    isPrimary: true,
    pointerId,
    clientX,
    clientY,
    screenX,
    screenY,
    target: handleEl,
    currentTarget: handleEl,
  } as unknown as React.PointerEvent<HTMLElement>;
}

describe("UseTabStripTearOff & RightWorkbenchTabStrip", () => {
  let mockWb: ReturnType<typeof makeMockWorkbenchApi>;

  beforeEach(() => {
    setActiveLocale("en-US");
    mockWb = makeMockWorkbenchApi();
    const client = createMockVeloomClient();
    client.workbench = mockWb.workbench;
    setVeloomClient(client);
  });

  afterEach(() => {
    cleanup();
    resetVeloomClient();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe("pure geometry helpers", () => {
    it("computes local insertion slots from tab midpoints", () => {
      const rects = [
        { left: 0, width: 100 },
        { left: 100, width: 100 },
        { left: 200, width: 100 },
      ];
      expect(computeLocalInsertIndex(10, rects)).toBe(0);
      expect(computeLocalInsertIndex(49, rects)).toBe(0);
      expect(computeLocalInsertIndex(50, rects)).toBe(1);
      expect(computeLocalInsertIndex(149, rects)).toBe(1);
      expect(computeLocalInsertIndex(150, rects)).toBe(2);
      expect(computeLocalInsertIndex(260, rects)).toBe(3);
    });

    it("resolves reorder target index and skips no-op positions", () => {
      expect(resolveReorderTargetIndex(0, 0, 3)).toBeNull();
      expect(resolveReorderTargetIndex(0, 1, 3)).toBeNull();
      expect(resolveReorderTargetIndex(0, 2, 3)).toBe(1);
      expect(resolveReorderTargetIndex(0, 3, 3)).toBe(2);
      expect(resolveReorderTargetIndex(2, 2, 3)).toBeNull();
      expect(resolveReorderTargetIndex(2, 3, 3)).toBeNull();
      expect(resolveReorderTargetIndex(2, 1, 3)).toBe(1);
      expect(resolveReorderTargetIndex(2, 0, 3)).toBe(0);
      expect(resolveReorderTargetIndex(0, 1, 1)).toBeNull();
    });

    it("identifies guide and agent tabs as non-detachable", () => {
      expect(isTabDetachable({ id: "g1", kind: "guide", title: "New Tab" })).toBe(false);
      expect(isTabDetachable({ id: "agent", kind: "agent", title: "Agent" })).toBe(false);
      expect(isTabDetachable({ id: "files", kind: "files", title: "Files" })).toBe(true);
      expect(isTabDetachable({ id: "term-1", kind: "terminal", title: "Terminal" })).toBe(true);
    });
  });

  describe("local reorder (|dy| <= 28px) & pointer guards", () => {
    it("ignores non-primary button, close-button clicks, and movement <= 6px", () => {
      const onReorderTab = vi.fn();
      const { slots } = renderStrip({ onReorderTab });
      const firstSlot = slots[0]!;
      const closeBtn = firstSlot.querySelector<HTMLButtonElement>(".rp-tab-close")!;

      fireEvent.pointerDown(firstSlot, {
        button: 2,
        isPrimary: true,
        pointerId: 1,
        clientX: 20,
        clientY: 20,
      });
      fireEvent.pointerMove(firstSlot, { pointerId: 1, clientX: 280, clientY: 20 });
      fireEvent.pointerUp(firstSlot, { pointerId: 1, clientX: 280, clientY: 20 });
      expect(onReorderTab).not.toHaveBeenCalled();

      fireEvent.pointerDown(closeBtn, { button: 0, isPrimary: true, pointerId: 2, clientX: 90, clientY: 20 });
      fireEvent.pointerMove(closeBtn, { pointerId: 2, clientX: 280, clientY: 20 });
      fireEvent.pointerUp(closeBtn, { pointerId: 2, clientX: 280, clientY: 20 });
      expect(onReorderTab).not.toHaveBeenCalled();

      fireEvent.pointerDown(firstSlot, {
        button: 0,
        isPrimary: true,
        pointerId: 3,
        clientX: 20,
        clientY: 20,
      });
      fireEvent.pointerMove(firstSlot, { pointerId: 3, clientX: 24, clientY: 22 });
      expect(screen.queryByTestId("workbench-drop-indicator")).toBeNull();
      fireEvent.pointerUp(firstSlot, { pointerId: 3, clientX: 24, clientY: 22 });
      expect(onReorderTab).not.toHaveBeenCalled();
      expect(mockWb.dragStart).not.toHaveBeenCalled();
    });

    it("reorders tabs locally when |dy| <= 28px with ZERO IPC drag calls", () => {
      const onReorderTab = vi.fn();
      const { slots } = renderStrip({ onReorderTab });
      const firstSlot = slots[0]!;
      const setPointerCapture = vi.fn();
      const releasePointerCapture = vi.fn();
      firstSlot.setPointerCapture = setPointerCapture;
      firstSlot.releasePointerCapture = releasePointerCapture;

      mockWb.reportDropZones.mockClear();

      fireEvent.pointerDown(firstSlot, {
        button: 0,
        isPrimary: true,
        pointerId: 7,
        clientX: 40,
        clientY: 20,
      });
      fireEvent.pointerMove(firstSlot, { pointerId: 7, clientX: 320, clientY: 44 });

      expect(setPointerCapture).toHaveBeenCalledWith(7);
      const indicator = screen.getByTestId("workbench-drop-indicator");
      expect(indicator.getAttribute("data-insert-index")).toBe("3");
      expect(mockWb.dragStart).not.toHaveBeenCalled();
      expect(mockWb.dragMove).not.toHaveBeenCalled();
      expect(mockWb.dragEnd).not.toHaveBeenCalled();

      fireEvent.pointerUp(firstSlot, { pointerId: 7, clientX: 320, clientY: 44 });
      expect(onReorderTab).toHaveBeenCalledWith(0, 2);
      expect(screen.queryByTestId("workbench-drop-indicator")).toBeNull();
      expect(releasePointerCapture).toHaveBeenCalledWith(7);
      expect(mockWb.dragStart).not.toHaveBeenCalled();
      expect(mockWb.dragEnd).not.toHaveBeenCalled();
    });

    it("cancels local reorder cleanly on Escape without calling onReorderTab", () => {
      const onReorderTab = vi.fn();
      const { slots } = renderStrip({ onReorderTab });
      const firstSlot = slots[0]!;

      fireEvent.pointerDown(firstSlot, {
        button: 0,
        isPrimary: true,
        pointerId: 8,
        clientX: 40,
        clientY: 20,
      });
      fireEvent.pointerMove(firstSlot, { pointerId: 8, clientX: 310, clientY: 24 });
      expect(screen.getByTestId("workbench-drop-indicator")).toBeTruthy();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByTestId("workbench-drop-indicator")).toBeNull();
      fireEvent.pointerUp(firstSlot, { pointerId: 8, clientX: 310, clientY: 24 });
      expect(onReorderTab).not.toHaveBeenCalled();
    });
  });

  describe("vertical tab tear-off (|dy| > 28px)", () => {
    it("awaits onRequestTearOffStart, reports drop zones, starts drag, throttles dragMove, and ends on pointerup", async () => {
      vi.useFakeTimers();
      const callOrder: string[] = [];
      const onRequestTearOffStart = vi.fn(async () => {
        callOrder.push("guard");
        return true;
      });
      mockWb.reportDropZones.mockImplementation(async () => {
        callOrder.push("reportDropZones");
        return { ok: true };
      });
      mockWb.dragStart.mockImplementation(async () => {
        callOrder.push("dragStart");
        return { ok: true, dragId: "drag-tab", dropTarget: null };
      });

      const { slots } = renderStrip({ activeTabId: "term-1", onRequestTearOffStart });
      const termSlot = slots[1]!;

      callOrder.length = 0;
      mockWb.reportDropZones.mockClear();

      fireEvent.pointerDown(termSlot, {
        button: 0,
        isPrimary: true,
        pointerId: 11,
        clientX: 150,
        clientY: 20,
      });
      await act(async () => {
        fireEvent.pointerMove(termSlot, { pointerId: 11, clientX: 160, clientY: 60 });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(onRequestTearOffStart).toHaveBeenCalledWith("tab", ["term-1"]);
      expect(callOrder).toEqual(["guard", "reportDropZones", "dragStart"]);
      expect(mockWb.dragStart).toHaveBeenCalledWith({
        sourceWindowId: "main",
        mode: "tab",
        tabIds: ["term-1"],
        label: "Terminal",
        iconKind: "terminal",
      });

      fireEvent.pointerMove(termSlot, { pointerId: 11, clientX: 180, clientY: 90 });
      fireEvent.pointerMove(termSlot, { pointerId: 11, clientX: 200, clientY: 110 });
      fireEvent.pointerMove(termSlot, { pointerId: 11, clientX: 220, clientY: 130 });
      await act(async () => {
        vi.advanceTimersByTime(20);
      });
      expect(mockWb.dragMove).toHaveBeenCalledTimes(1);
      expect(mockWb.dragMove).toHaveBeenCalledWith({ sourceWindowId: "main" });

      await act(async () => {
        fireEvent.pointerUp(termSlot, { pointerId: 11, clientX: 220, clientY: 130 });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockWb.dragEnd).toHaveBeenCalledWith({ sourceWindowId: "main", cancelled: false });
    });

    it("aborts tear-off when onRequestTearOffStart returns false", async () => {
      const onRequestTearOffStart = vi.fn(async () => false);
      const { slots } = renderStrip({ activeTabId: "term-1", onRequestTearOffStart });
      const termSlot = slots[1]!;

      fireEvent.pointerDown(termSlot, {
        button: 0,
        isPrimary: true,
        pointerId: 12,
        clientX: 150,
        clientY: 20,
      });
      await act(async () => {
        fireEvent.pointerMove(termSlot, { pointerId: 12, clientX: 150, clientY: 70 });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(onRequestTearOffStart).toHaveBeenCalledWith("tab", ["term-1"]);
      expect(mockWb.dragStart).not.toHaveBeenCalled();
      expect(termSlot.getAttribute("data-dragging")).toBeNull();
    });

    it("cancels active tear-off on Escape and calls dragEnd({ cancelled: true })", async () => {
      const { slots } = renderStrip();
      const firstSlot = slots[0]!;

      fireEvent.pointerDown(firstSlot, {
        button: 0,
        isPrimary: true,
        pointerId: 13,
        clientX: 40,
        clientY: 20,
      });
      fireEvent.pointerMove(firstSlot, { pointerId: 13, clientX: 40, clientY: 60 });
      expect(mockWb.dragStart).toHaveBeenCalledTimes(1);

      await act(async () => {
        fireEvent.keyDown(window, { key: "Escape" });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockWb.dragEnd).toHaveBeenCalledWith({ sourceWindowId: "main", cancelled: true });
      expect(firstSlot.getAttribute("data-dragging")).toBeNull();
    });

    it("does not tear off guide tabs vertically", () => {
      const tabsWithGuide: StripTab[] = [
        { id: "guide-1", kind: "guide", title: "New Tab" },
        { id: "files", kind: "files", title: "Files" },
      ];
      const { slots } = renderStrip({ tabs: tabsWithGuide, activeTabId: "guide-1" });
      const guideSlot = slots[0]!;

      fireEvent.pointerDown(guideSlot, {
        button: 0,
        isPrimary: true,
        pointerId: 14,
        clientX: 40,
        clientY: 20,
      });
      fireEvent.pointerMove(guideSlot, { pointerId: 14, clientX: 40, clientY: 80 });
      expect(mockWb.dragStart).not.toHaveBeenCalled();
    });

    it("transitions from local reorder into vertical tear-off and handles pointercancel", async () => {
      const onReorderTab = vi.fn();
      const { slots } = renderStrip({ onReorderTab });
      const firstSlot = slots[0]!;

      fireEvent.pointerDown(firstSlot, {
        button: 0,
        isPrimary: true,
        pointerId: 15,
        clientX: 40,
        clientY: 20,
      });
      fireEvent.pointerMove(firstSlot, { pointerId: 15, clientX: 300, clientY: 25 });
      expect(screen.getByTestId("workbench-drop-indicator")).toBeTruthy();
      expect(mockWb.dragStart).not.toHaveBeenCalled();

      fireEvent.pointerMove(firstSlot, { pointerId: 15, clientX: 300, clientY: 70 });
      expect(screen.queryByTestId("workbench-drop-indicator")).toBeNull();
      expect(mockWb.dragStart).toHaveBeenCalledWith({
        sourceWindowId: "main",
        mode: "tab",
        tabIds: ["files"],
        label: "Files",
        iconKind: "files",
      });

      await act(async () => {
        fireEvent.pointerCancel(firstSlot, { pointerId: 15 });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockWb.dragEnd).toHaveBeenCalledWith({ sourceWindowId: "main", cancelled: true });
      expect(onReorderTab).not.toHaveBeenCalled();
    });

    it("reports measured drop zones on ResizeObserver changes and cancels active drag on unmount", async () => {
      const resizeCbs: ResizeObserverCallback[] = [];
      const disconnect = vi.fn();
      vi.stubGlobal(
        "ResizeObserver",
        class MockResizeObserver {
          constructor(cb: ResizeObserverCallback) {
            resizeCbs.push(cb);
          }
          observe = vi.fn();
          unobserve = vi.fn();
          disconnect = disconnect;
        }
      );

      const { slots, unmount } = renderStrip();
      mockWb.reportDropZones.mockClear();

      act(() => {
        for (const cb of resizeCbs) {
          cb([], {} as ResizeObserver);
        }
      });
      expect(mockWb.reportDropZones).toHaveBeenCalledWith({
        windowId: "main",
        tabStripRect: { x: 0, y: 0, width: 500, height: 40 },
        tabRects: [
          { tabId: "files", index: 0, x: 0, y: 4, width: 120, height: 32 },
          { tabId: "term-1", index: 1, x: 120, y: 4, width: 120, height: 32 },
          { tabId: "browser-1", index: 2, x: 240, y: 4, width: 120, height: 32 },
        ],
      });

      fireEvent.pointerDown(slots[0]!, {
        button: 0,
        isPrimary: true,
        pointerId: 16,
        clientX: 40,
        clientY: 20,
      });
      fireEvent.pointerMove(slots[0]!, { pointerId: 16, clientX: 40, clientY: 80 });
      expect(mockWb.dragStart).toHaveBeenCalledTimes(1);

      await act(async () => {
        unmount();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockWb.dragEnd).toHaveBeenCalledWith({ sourceWindowId: "main", cancelled: true });
      expect(disconnect).toHaveBeenCalled();
    });
  });

  describe("Decision 2A & Chrome tab-strip behaviors", () => {
    it("leaves docked blank strip for native window drag (zero pane tear-off IPC) and activates inactive tab immediately on pointerdown", () => {
      const onSelectTab = vi.fn();
      const onRequestTearOffStart = vi.fn(async () => true);

      const { slots } = renderStrip({ activeTabId: "files", onSelectTab, onRequestTearOffStart });
      const blankStrip = screen.getByTestId("workbench-blank-strip");
      expect(blankStrip.getAttribute("data-draggable")).toBeNull();

      fireEvent.pointerDown(blankStrip, {
        button: 0,
        isPrimary: true,
        pointerId: 21,
        clientX: 400,
        clientY: 20,
      });
      fireEvent.pointerMove(blankStrip, { pointerId: 21, clientX: 400, clientY: 120 });
      fireEvent.pointerUp(blankStrip, { pointerId: 21, clientX: 400, clientY: 120 });
      expect(onRequestTearOffStart).not.toHaveBeenCalled();
      expect(mockWb.dragStart).not.toHaveBeenCalled();

      // Immediate pointerdown activation on inactive tab, but NOT on close button
      fireEvent.pointerDown(slots[1]!, {
        button: 0,
        isPrimary: true,
        pointerId: 22,
        clientX: 150,
        clientY: 20,
      });
      expect(onSelectTab).toHaveBeenCalledWith("term-1");
      onSelectTab.mockClear();
      fireEvent.pointerDown(slots[2]!.querySelector(".rp-tab-close")!, {
        button: 0,
        isPrimary: true,
        pointerId: 23,
        clientX: 350,
        clientY: 20,
      });
      expect(onSelectTab).not.toHaveBeenCalled();
    });

    it("reverses tear-off smoothly back into local horizontal reorder when pointer re-enters source strip, and delegates single-tab detached drag", async () => {
      const onReorderTab = vi.fn();
      const { slots, rerender } = renderStrip({ onReorderTab });
      const firstSlot = slots[0]!;

      fireEvent.pointerDown(firstSlot, {
        button: 0,
        isPrimary: true,
        pointerId: 24,
        clientX: 40,
        clientY: 20,
      });
      // Pull out past strip bottom (40 + 16 = 56) -> enters IPC tear-off
      fireEvent.pointerMove(firstSlot, { pointerId: 24, clientX: 40, clientY: 70 });
      expect(mockWb.dragStart).toHaveBeenCalledTimes(1);

      // Pull back inside source strip -> cancels IPC drag and restores live horizontal reorder
      await act(async () => {
        fireEvent.pointerMove(firstSlot, { pointerId: 24, clientX: 320, clientY: 20 });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockWb.dragEnd).toHaveBeenCalledWith({ sourceWindowId: "main", cancelled: true });
      expect(screen.getByTestId("workbench-drop-indicator").getAttribute("data-insert-index")).toBe("3");

      fireEvent.pointerUp(firstSlot, { pointerId: 24, clientX: 320, clientY: 20 });
      expect(onReorderTab).toHaveBeenCalledWith(0, 2);

      // Single-tab detached window: sole tab delegates drag to window handle, and sole guide tab stays closable
      const onSoleTabWindowDragPointerDown = vi.fn();
      const onWindowDragDoubleClick = vi.fn();
      rerender(
        <RightWorkbenchTabStrip
          {...buildStripProps({
            windowId: "det-solo",
            detached: true,
            tabs: [{ id: "guide-solo", kind: "guide", title: "New Tab" }],
            activeTabId: "guide-solo",
            onSoleTabWindowDragPointerDown,
            onWindowDragDoubleClick,
          })}
        />
      );
      const soleSlot = screen.getByTestId("workbench-tab-strip").querySelector(".rp-tab-slot")!;
      expect(soleSlot.querySelector(".rp-tab-close")).toBeTruthy();
      fireEvent.contextMenu(soleSlot, { clientX: 60, clientY: 20 });
      expect(screen.getByTestId("workbench-tab-menu-close")).toBeTruthy();
      fireEvent.keyDown(screen.getByTestId("workbench-tab-context-menu"), { key: "Escape" });
      fireEvent.pointerDown(soleSlot, {
        button: 0,
        isPrimary: true,
        pointerId: 25,
        clientX: 60,
        clientY: 20,
      });
      expect(onSoleTabWindowDragPointerDown).toHaveBeenCalledTimes(1);
      fireEvent.doubleClick(screen.getByTestId("detached-window-drag-handle"));
      expect(onWindowDragDoubleClick).toHaveBeenCalledTimes(1);
    });
  });

  describe("useDetachedWindowDragHandle", () => {
    it("captures pointer, starts window drag, drives movement via dragMove on rAF, supports double-click maximize, and finishes cleanly", async () => {
      vi.useFakeTimers();
      const onRequestDockStart = vi.fn(async () => true);

      const { result } = renderHook(() =>
        useDetachedWindowDragHandle({
          windowId: "det-win1",
          tabIds: ["files", "term-1"],
          label: "Workbench (2 tabs)",
          onRequestDockStart,
        })
      );

      const handleEl = document.createElement("div");
      const setPointerCapture = vi.fn();
      const releasePointerCapture = vi.fn();
      handleEl.setPointerCapture = setPointerCapture;
      handleEl.releasePointerCapture = releasePointerCapture;

      act(() => {
        result.current.handleDoubleClick({
          target: handleEl,
          currentTarget: handleEl,
        } as unknown as React.MouseEvent<HTMLElement>);
      });
      expect(mockWb.toggleMaximizeWindow).toHaveBeenCalledWith({ windowId: "det-win1" });

      act(() => {
        result.current.handlePointerDown(makePointerDownEvent(handleEl, 31, 40, 12, 240, 112));
      });
      expect(setPointerCapture).toHaveBeenCalledWith(31);
      expect(result.current.dragging).toBe(false);

      await act(async () => {
        fireEvent.pointerMove(window, {
          pointerId: 31,
          clientX: 80,
          clientY: 42,
          screenX: 280,
          screenY: 142,
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(onRequestDockStart).toHaveBeenCalledTimes(1);
      expect(result.current.dragging).toBe(true);
      expect(mockWb.dragStart).toHaveBeenCalledWith({
        sourceWindowId: "det-win1",
        mode: "window",
        tabIds: ["files", "term-1"],
        label: "Workbench (2 tabs)",
        windowOffset: { x: 40, y: 12 },
      });

      await act(async () => {
        vi.advanceTimersByTime(20);
      });
      expect(mockWb.dragMove).toHaveBeenCalledWith({ sourceWindowId: "det-win1" });

      await act(async () => {
        fireEvent.pointerUp(window, { pointerId: 31, screenX: 280, screenY: 142 });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(result.current.dragging).toBe(false);
      expect(releasePointerCapture).toHaveBeenCalledWith(31);
      expect(mockWb.dragEnd).toHaveBeenCalledWith({ sourceWindowId: "det-win1", cancelled: false });
    });

    it("cancels window drag on Escape and aborts when onRequestDockStart returns false", async () => {
      const { result } = renderHook(() =>
        useDetachedWindowDragHandle({ windowId: "det-win2", tabIds: ["files"], label: "Files" })
      );
      const handleEl = document.createElement("div");

      act(() => {
        result.current.handlePointerDown(makePointerDownEvent(handleEl, 32, 20, 10, 120, 110));
      });
      await act(async () => {
        fireEvent.pointerMove(window, {
          pointerId: 32,
          clientX: 50,
          clientY: 30,
          screenX: 150,
          screenY: 130,
        });
        await Promise.resolve();
      });
      expect(result.current.dragging).toBe(true);

      await act(async () => {
        fireEvent.keyDown(window, { key: "Escape" });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.dragging).toBe(false);
      expect(mockWb.dragEnd).toHaveBeenCalledWith({ sourceWindowId: "det-win2", cancelled: true });

      mockWb.dragStart.mockClear();
      const { result: blocked } = renderHook(() =>
        useDetachedWindowDragHandle({
          windowId: "det-win3",
          tabIds: ["files"],
          label: "Files",
          onRequestDockStart: async () => false,
        })
      );
      act(() => {
        blocked.current.handlePointerDown(makePointerDownEvent(handleEl, 33, 20, 10, 120, 110));
      });
      await act(async () => {
        fireEvent.pointerMove(window, {
          pointerId: 33,
          clientX: 60,
          clientY: 50,
          screenX: 160,
          screenY: 150,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(blocked.current.dragging).toBe(false);
      expect(mockWb.dragStart).not.toHaveBeenCalled();
    });
  });

  describe("top-bar actions, remote drop indicator, and tab context menu", () => {
    it("renders remote drop indicator only for matching windowId and tabstrip mode", () => {
      const matchingDrop: WorkbenchDropTargetState = {
        targetWindowId: "det-2",
        mode: "tabstrip",
        insertIndex: 1,
        active: true,
      };
      const { rerender } = renderStrip({
        windowId: "det-2",
        detached: true,
        dropTarget: matchingDrop,
      });
      const indicator = screen.getByTestId("workbench-drop-indicator");
      expect(indicator.getAttribute("data-insert-index")).toBe("1");
      expect(screen.getByTestId("workbench-tab-strip").getAttribute("data-drop-active")).toBe("true");

      rerender(
        <RightWorkbenchTabStrip
          {...buildStripProps({
            windowId: "det-2",
            detached: true,
            dropTarget: { ...matchingDrop, targetWindowId: "main" },
          })}
        />
      );
      expect(screen.queryByTestId("workbench-drop-indicator")).toBeNull();
    });

    it("renders pop-out button in docked mode and unified single-row detached header controls in detached mode", () => {
      const onDetachAll = vi.fn();
      const onDockToMain = vi.fn();
      const onWindowDragPointerDown = vi.fn();

      const { rerender } = renderStrip({ detached: false, onDetachAll });
      const dockedStrip = screen.getByTestId("workbench-tab-strip");
      expect(dockedStrip.getAttribute("data-detached")).toBeNull();
      expect(dockedStrip.getAttribute("data-platform")).toBeNull();
      expect(screen.getByTestId("workbench-blank-strip")).toBeTruthy();
      expect(screen.queryByTestId("detached-window-drag-handle")).toBeNull();
      expect(screen.queryByTestId("detached-dock-to-main-btn")).toBeNull();
      const popoutBtn = screen.getByTestId("workbench-popout-pane-btn") as HTMLButtonElement;
      expect(popoutBtn.disabled).toBe(false);
      fireEvent.click(popoutBtn);
      expect(onDetachAll).toHaveBeenCalledTimes(1);

      rerender(
        <RightWorkbenchTabStrip
          {...buildStripProps({
            detached: false,
            tabs: [{ id: "guide-1", kind: "guide", title: "New Tab" }],
            activeTabId: "guide-1",
            onDetachAll,
          })}
        />
      );
      expect((screen.getByTestId("workbench-popout-pane-btn") as HTMLButtonElement).disabled).toBe(true);

      rerender(
        <RightWorkbenchTabStrip
          {...buildStripProps({
            windowId: "det-1",
            detached: true,
            detachedPlatform: "darwin",
            detachedProjectName: "Alpha",
            detachedProjectRoot: "/proj/alpha",
            onDockToMain,
            onWindowDragPointerDown,
          })}
        />
      );
      const detachedStrip = screen.getByTestId("workbench-tab-strip");
      expect(detachedStrip.getAttribute("data-detached")).toBe("true");
      expect(detachedStrip.getAttribute("data-platform")).toBe("darwin");
      expect(screen.queryByTestId("workbench-blank-strip")).toBeNull();
      expect(screen.queryByTestId("workbench-popout-pane-btn")).toBeNull();
      expect(screen.queryByTestId("workbench-dock-main-btn")).toBeNull();

      const dragHandle = screen.getByTestId("detached-window-drag-handle");
      const badge = screen.getByTestId("detached-project-badge");
      const dockBtn = screen.getByTestId("detached-dock-to-main-btn");
      expect(detachedStrip.contains(dragHandle)).toBe(true);
      expect(detachedStrip.contains(badge)).toBe(true);
      expect(detachedStrip.contains(dockBtn)).toBe(true);
      expect(badge.textContent).toContain("Alpha");

      fireEvent.pointerDown(dragHandle, {
        button: 0,
        isPrimary: true,
        pointerId: 41,
        clientX: 200,
        clientY: 16,
      });
      expect(onWindowDragPointerDown).toHaveBeenCalledTimes(1);
      expect(mockWb.dragStart).not.toHaveBeenCalled();

      fireEvent.click(dockBtn);
      expect(onDockToMain).toHaveBeenCalledTimes(1);

      rerender(
        <RightWorkbenchTabStrip
          {...buildStripProps({
            windowId: "det-1",
            detached: true,
            detachedPlatform: "other",
            onDockToMain,
          })}
        />
      );
      expect(screen.getByTestId("workbench-tab-strip").getAttribute("data-platform")).toBe("other");
      expect(screen.queryByTestId("detached-project-badge")).toBeNull();
    });

    it("opens tab context menu on right-click with docked & detached actions, keyboard nav, and dismissal", async () => {
      const onDetachTab = vi.fn();
      const onMoveTabToWindow = vi.fn();
      const onCloseTab = vi.fn();
      const otherWindows: Array<{ windowId: WorkbenchWindowId; label: string; tabCount: number }> = [
        { windowId: "det-alpha", label: "Alpha", tabCount: 2 },
      ];

      const { rerender } = renderStrip({
        detached: false,
        otherWindows,
        onCloseTab,
        onDetachTab,
        onMoveTabToWindow,
      });

      const termTabBtn = screen.getByRole("tab", { name: "Terminal" });
      fireEvent.contextMenu(termTabBtn, { clientX: 160, clientY: 28 });

      const menu = screen.getByTestId("workbench-tab-context-menu");
      const popoutItem = screen.getByTestId("workbench-tab-menu-popout");
      const moveItem = screen.getByTestId("workbench-tab-menu-move-det-alpha");
      const closeItem = screen.getByTestId("workbench-tab-menu-close");
      expect(document.activeElement).toBe(popoutItem);

      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(document.activeElement).toBe(moveItem);
      fireEvent.keyDown(menu, { key: "End" });
      expect(document.activeElement).toBe(closeItem);
      fireEvent.keyDown(menu, { key: "Home" });
      expect(document.activeElement).toBe(popoutItem);

      fireEvent.keyDown(menu, { key: "Escape" });
      expect(screen.queryByTestId("workbench-tab-context-menu")).toBeNull();

      fireEvent.contextMenu(termTabBtn, { clientX: 160, clientY: 28 });
      fireEvent.click(screen.getByTestId("workbench-tab-menu-popout"));
      expect(onDetachTab).toHaveBeenCalledWith("term-1");

      fireEvent.contextMenu(termTabBtn, { clientX: 160, clientY: 28 });
      fireEvent.click(screen.getByTestId("workbench-tab-menu-move-det-alpha"));
      expect(onMoveTabToWindow).toHaveBeenCalledWith("term-1", "det-alpha");

      fireEvent.contextMenu(termTabBtn, { clientX: 160, clientY: 28 });
      fireEvent.pointerDown(document.body);
      await waitFor(() => {
        expect(screen.queryByTestId("workbench-tab-context-menu")).toBeNull();
      });

      // Detached mode with 1 tab: hides pop-out, shows Merge Back to Main & other detached window
      rerender(
        <RightWorkbenchTabStrip
          {...buildStripProps({
            windowId: "det-beta",
            detached: true,
            tabs: [SAMPLE_TABS[1]!],
            activeTabId: "term-1",
            otherWindows: [
              { windowId: "main", label: "Main", tabCount: 3 },
              { windowId: "det-alpha", label: "Alpha", tabCount: 2 },
            ],
            onCloseTab,
            onDetachTab,
            onMoveTabToWindow,
          })}
        />
      );
      fireEvent.contextMenu(screen.getByRole("tab", { name: "Terminal" }), { clientX: 80, clientY: 20 });
      expect(screen.queryByTestId("workbench-tab-menu-popout")).toBeNull();
      expect(screen.queryByTestId("workbench-tab-menu-move-main")).toBeNull();
      expect(screen.getByTestId("workbench-tab-menu-move-det-alpha")).toBeTruthy();

      fireEvent.click(screen.getByTestId("workbench-tab-menu-dock-main"));
      expect(onMoveTabToWindow).toHaveBeenCalledWith("term-1", "main");

      fireEvent.contextMenu(screen.getByRole("tab", { name: "Terminal" }), { clientX: 80, clientY: 20 });
      fireEvent.click(screen.getByTestId("workbench-tab-menu-close"));
      expect(onCloseTab).toHaveBeenCalledWith("term-1");

      // Detached mode with 2+ tabs shows both Pop Out and Merge Back to Main Window
      rerender(
        <RightWorkbenchTabStrip
          {...buildStripProps({
            windowId: "det-beta",
            detached: true,
            tabs: SAMPLE_TABS,
            activeTabId: "term-1",
            otherWindows: [{ windowId: "main", label: "Main", tabCount: 1 }],
            onCloseTab,
            onDetachTab,
            onMoveTabToWindow,
          })}
        />
      );
      fireEvent.contextMenu(screen.getByRole("tab", { name: "Terminal" }), { clientX: 80, clientY: 20 });
      expect(screen.getByTestId("workbench-tab-menu-popout")).toBeTruthy();
      expect(screen.getByTestId("workbench-tab-menu-dock-main")).toBeTruthy();
    });
  });
});
