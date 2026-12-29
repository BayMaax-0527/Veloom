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
import { useDetachedWindowDragHandle } from "./UseTabStripTearOff.js";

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

describe("RightWorkbenchTabStrip Controls, Context Menu & Detached Drag Handle", () => {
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
