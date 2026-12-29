import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type { WorkbenchWindowApi } from "@veloom/shared/WorkbenchWindowTypes.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockVeloomClient, resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import { registerAutoSaveFlush } from "./AutoSaveRegistry.js";
import { RightWorkbenchTabStrip, type StripTab } from "./RightWorkbenchTabStrip.js";
import type { RightTabItem } from "./RightWorkbenchTypes.js";
import { resolveTabDragIconKind } from "./TabStripTearOffHelpers.js";
import { useWorkbenchDockSync } from "./UseWorkbenchDockSync.js";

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

function makeMockWorkbenchApi() {
  const reportDropZones = vi.fn(async () => ({ ok: true }));
  const dragStart = vi.fn(async () => ({ ok: true, dragId: "drag-thumb", dropTarget: null }));
  const dragMove = vi.fn(async () => ({ ok: true, dropTarget: null }));
  const dragEnd = vi.fn(async () => ({ ok: true, action: "moved" as const }));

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
    moveWindow: vi.fn(async () => ({ ok: true })),
    toggleMaximizeWindow: vi.fn(async () => ({ ok: true, maximized: true })),
    restoreLayout: vi.fn(),
    listWindows: vi.fn(async () => []),
    onStateUpdated: vi.fn(() => () => {}),
    onDropTargetUpdated: vi.fn(() => () => {}),
    onForwardedToMainChat: vi.fn(() => () => {}),
  } satisfies WorkbenchWindowApi;

  return { workbench, reportDropZones, dragStart, dragMove, dragEnd };
}

function makePreviewTab(name: string, ext: string): Extract<RightTabItem, { kind: "preview" }> {
  return {
    id: `preview:/proj/${name}`,
    kind: "preview",
    title: name,
    initialMode: "preview",
    entry: {
      name,
      path: `/proj/${name}`,
      relativePath: name,
      isDirectory: false,
      size: 128,
      ext,
    },
  };
}

describe("Dual-mode drag thumbnail & minimalist tab pill UI", () => {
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
  });

  it("maps file extensions and workbench tab kinds to rich drag iconKind identifiers", () => {
    expect(resolveTabDragIconKind(makePreviewTab("报价单.xlsx", ".xlsx"))).toBe("spreadsheet");
    expect(resolveTabDragIconKind(makePreviewTab("plan.csv", ".csv"))).toBe("spreadsheet");
    expect(resolveTabDragIconKind(makePreviewTab("spec.docx", ".docx"))).toBe("word");
    expect(resolveTabDragIconKind(makePreviewTab("deck.pptx", ".pptx"))).toBe("ppt");
    expect(resolveTabDragIconKind(makePreviewTab("report.pdf", ".pdf"))).toBe("pdf");
    expect(resolveTabDragIconKind(makePreviewTab("strategy.vmap", ".vmap"))).toBe("mindmap");
    expect(resolveTabDragIconKind(makePreviewTab("metrics.vchart", ".vchart"))).toBe("chart");
    expect(resolveTabDragIconKind(makePreviewTab("diagram.png", ".png"))).toBe("image");
    expect(resolveTabDragIconKind(makePreviewTab("notes.md", ".md"))).toBe("file");
    expect(resolveTabDragIconKind({ kind: "artifact", lang: "veloom-chart" })).toBe("chart");
    expect(resolveTabDragIconKind({ kind: "artifact", lang: "html" })).toBe("artifact");
    expect(resolveTabDragIconKind({ kind: "terminal" })).toBe("terminal");
    expect(resolveTabDragIconKind({ kind: "browser" })).toBe("browser");
  });

  it("immediately enters tab thumbnail tear-off when dragging the sole detachable tab in a detached window in any direction and sends previewRect + rich iconKind", async () => {
    const onSoleTabWindowDragPointerDown = vi.fn();
    const xlsxTab: StripTab = makePreviewTab("报价单.xlsx", ".xlsx");
    const view = render(
      <aside className="right-pane">
        <RightWorkbenchTabStrip
          windowId="det-sheet"
          detached
          tabs={[xlsxTab]}
          activeTabId={xlsxTab.id}
          visible
          fullscreen={false}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onToggleFullscreen={vi.fn()}
          onCollapse={vi.fn()}
          onSoleTabWindowDragPointerDown={onSoleTabWindowDragPointerDown}
        />
        <div className="rp-content-shell" data-testid="mock-preview-body" />
      </aside>
    );

    const strip = view.container.querySelector<HTMLElement>('[data-testid="workbench-tab-strip"]')!;
    const slot = view.container.querySelector<HTMLElement>(".rp-tab-slot")!;
    const body = view.getByTestId("mock-preview-body");
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(makeRect(0, 0, 720, 40));
    vi.spyOn(slot, "getBoundingClientRect").mockReturnValue(makeRect(76, 4, 160, 32));
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue(makeRect(0, 40, 720, 680));

    // Horizontal drag > 6px on the sole detachable tab immediately starts mode="tab" tear-off (not giant window drag)
    fireEvent.pointerDown(slot, { button: 0, isPrimary: true, pointerId: 51, clientX: 110, clientY: 20 });
    await act(async () => {
      fireEvent.pointerMove(slot, { pointerId: 51, clientX: 135, clientY: 21 });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSoleTabWindowDragPointerDown).not.toHaveBeenCalled();
    expect(mockWb.dragStart).toHaveBeenCalledTimes(1);
    expect(mockWb.dragStart).toHaveBeenCalledWith({
      sourceWindowId: "det-sheet",
      mode: "tab",
      tabIds: [xlsxTab.id],
      label: "报价单.xlsx",
      iconKind: "spreadsheet",
      previewRect: { x: 0, y: 40, width: 720, height: 680 },
    });

    // Continuing horizontal movement inside the strip height must NOT cancel back to local reorder
    await act(async () => {
      fireEvent.pointerMove(slot, { pointerId: 51, clientX: 180, clientY: 20 });
      await Promise.resolve();
    });
    expect(mockWb.dragEnd).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.pointerUp(slot, { pointerId: 51, clientX: 180, clientY: 20 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWb.dragEnd).toHaveBeenCalledWith({ sourceWindowId: "det-sheet", cancelled: false });
  });

  it("skips destructive dirty-editor prompts when a sole detached tab drops onto empty desktop (lossless move_existing)", async () => {
    const xlsxTab = makePreviewTab("报价单.xlsx", ".xlsx");
    const flushSpy = vi.fn(async () => false);
    const unregister = registerAutoSaveFlush(flushSpy, `workbench:${xlsxTab.entry.path}`);
    try {
      const { result } = renderHook(() =>
        useWorkbenchDockSync({
          windowId: "det-sheet",
          detached: true,
          projectId: "proj-1",
          projectRoot: "/proj",
          projectName: "Alpha",
          activeSessionId: null,
          tabs: [xlsxTab],
          activeTabId: xlsxTab.id,
          enabled: false,
          onApplyRemoteGroup: vi.fn(),
          onReorderTab: vi.fn(),
        })
      );

      const desktopPrep = await result.current.prepareTearOffDrop("tab", [xlsxTab.id], {
        targetWindowId: null,
        mode: "desktop",
        active: true,
      });
      expect(desktopPrep.ok).toBe(true);
      expect(flushSpy).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });
});
