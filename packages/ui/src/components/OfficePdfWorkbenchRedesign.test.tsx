import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  OfficePreviewData,
  OfficeWorkbenchEditResult,
  SpreadsheetPreviewData,
} from "../../../shared/src/Types.js";
import { CanvasPageDock } from "./CanvasPageDock.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";
import { PdfWatermarkOverlay, PdfWatermarkPanel } from "./PdfEditOverlays.js";
import { PdfPageThumbRail } from "./PdfPageThumbRail.js";
import { PdfTopEditTools } from "./PdfPreviewBars.js";
import { PptLightweightEditor } from "./PptLightweightEditor.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

function installMockEditOffice(
  impl?: (input: unknown) => Promise<OfficeWorkbenchEditResult>
): ReturnType<typeof vi.fn> {
  const editOffice = vi.fn(impl ?? (async () => ({ ok: true, appliedOps: 1 })));
  Object.defineProperty(window, "veloom", {
    configurable: true,
    value: {
      ...(window as unknown as { veloom?: Record<string, unknown> }).veloom,
      files: {
        ...((window as unknown as { veloom?: { files?: Record<string, unknown> } }).veloom?.files ?? {}),
        editOffice,
      },
    },
  });
  return editOffice;
}

function createDataTransfer(): DataTransfer {
  const store = new Map<string, string>();
  return {
    effectAllowed: "all",
    dropEffect: "move",
    setData: (type: string, val: string) => store.set(type, val),
    getData: (type: string) => store.get(type) ?? "",
  } as unknown as DataTransfer;
}

function dispatchDragEvent(target: Element, type: string, dt: DataTransfer, clientY?: number): void {
  const evt = new MouseEvent(type, { bubbles: true, cancelable: true, clientY: clientY ?? 0 });
  Object.defineProperty(evt, "dataTransfer", { configurable: true, value: dt });
  fireEvent(target, evt);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Office & PDF Workbench Redesign", () => {
  const sampleSheet: SpreadsheetPreviewData = {
    truncated: false,
    sheets: [
      {
        name: "预算表",
        rows: [
          ["项目", "金额"],
          ["差旅", "100"],
        ],
        totalRows: 2,
        totalCols: 2,
      },
    ],
  };

  it("Excel: requires explicit Edit button (double-click in Preview does not enter edit mode) and exposes bottom sheet bar + nearby actions in edit mode", () => {
    installMockEditOffice();
    const { container } = render(
      <SpreadsheetPreview
        relativePath="budget/plan.xlsx"
        fileName="plan.xlsx"
        data={sampleSheet}
        filePath="/proj/budget/plan.xlsx"
        projectRoot="/proj"
        onRangeSelected={vi.fn()}
        onAskAiForRange={vi.fn()}
      />
    );

    // Preview mode: double-clicking cell must NOT enter edit mode
    const cell = screen.getByText("100");
    fireEvent.doubleClick(cell);
    expect(container.querySelector('td[data-editing="true"]')).toBeNull();
    expect(screen.queryByPlaceholderText(/公式或单元格内容|cell value or formula/i)).toBeNull();

    // Clicking Edit opens centered EditorToolStrip + pure 34px fx strip + bottom sheet add button
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    expect(screen.getByRole("button", { name: /新建表|Add Sheet/i })).toBeTruthy();

    // Selecting a cell in edit mode reveals nearby quick edit/insert buttons alongside Ask AI
    fireEvent.mouseDown(cell, { button: 0 });
    fireEvent.mouseUp(window);
    expect(screen.getByRole("button", { name: /编辑单元格|Edit cell/i })).toBeTruthy();
  });

  it("Word: edits seamlessly via Markdown-aligned left grip menu and top EditorToolStrip style menu", async () => {
    const editOffice = installMockEditOffice();
    const sampleWord: OfficePreviewData = {
      kind: "word",
      wordBlocks: [
        { id: "wb-1", index: 1, type: "heading", level: 1, text: "章节标题" },
        { id: "wb-2", index: 2, type: "paragraph", text: "正文段落" },
      ],
    };

    render(
      <OfficeDocPreview
        relativePath="docs/design.docx"
        fileName="design.docx"
        filePath="/proj/docs/design.docx"
        projectRoot="/proj"
        data={sampleWord}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));

    // Open block grip menu on paragraph 2 and convert to H3 + insert below
    const gripBtns = screen.getAllByRole("button", { name: /段落操作|Block actions/i });
    expect(gripBtns).toHaveLength(2);
    fireEvent.click(gripBtns[1]!);
    fireEvent.click(screen.getByRole("menuitem", { name: /标题 3|H3/i }));

    fireEvent.click(gripBtns[1]!);
    fireEvent.click(screen.getByRole("menuitem", { name: /下方插段|Insert Below/i }));

    const areas = screen.getAllByRole("textbox");
    fireEvent.change(areas[2]!, { target: { value: "通过拖拽柄插入的段落" } });
    fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/i }));

    await waitFor(() => expect(editOffice).toHaveBeenCalledOnce());
    const ops = (editOffice.mock.calls[0]![0] as { ops: Array<Record<string, unknown>> }).ops;
    expect(ops).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          op: "replace_block_text",
          matchText: "正文段落",
          headingLevel: 3,
        }),
        expect.objectContaining({
          op: "insert_paragraph_after",
          text: "通过拖拽柄插入的段落",
        }),
      ])
    );
  });

  it("PPT: renders bottom CanvasPageDock (no top filmstrip/nav), toggles compact thumb rail, and supports drag-and-drop slide reordering", async () => {
    const editOffice = installMockEditOffice();
    const slides = [
      {
        slideNumber: 1,
        title: "封面",
        notes: "备注1",
        blocks: [{ id: "s1-b1", kind: "title" as const, text: "封面" }],
      },
      {
        slideNumber: 2,
        title: "架构",
        notes: "",
        blocks: [{ id: "s2-b1", kind: "title" as const, text: "架构" }],
      },
      {
        slideNumber: 3,
        title: "总结",
        notes: "",
        blocks: [{ id: "s3-b1", kind: "title" as const, text: "总结" }],
      },
    ];

    const { container } = render(
      <PptLightweightEditor
        relativePath="decks/road.pptx"
        displayName="road.pptx"
        filePath="/proj/decks/road.pptx"
        projectRoot="/proj"
        slides={slides}
        initialSlideIndex={0}
        backLabel="Back"
        onExitEditMode={vi.fn()}
        onSaved={vi.fn()}
      />
    );

    // Top filmstrip and old top pagination capsule are gone
    expect(container.querySelector(".ppt-filmstrip")).toBeNull();
    expect(container.querySelector(".pdf-page-capsule")).toBeNull();

    // Drag slide 0 onto bottom half of slide 2 -> reorders slide 1 to position 3
    const thumb0 = container.querySelector<HTMLElement>('[data-slide-thumb-index="0"]')!;
    const thumb2 = container.querySelector<HTMLElement>('[data-slide-thumb-index="2"]')!;
    expect(thumb0.getAttribute("draggable")).toBe("true");
    vi.spyOn(thumb2, "getBoundingClientRect").mockReturnValue({
      top: 200,
      bottom: 300,
      left: 0,
      right: 180,
      width: 180,
      height: 100,
      x: 0,
      y: 200,
      toJSON: () => ({}),
    });

    const dt = createDataTransfer();
    dispatchDragEvent(thumb0, "dragstart", dt);
    dispatchDragEvent(thumb2, "dragover", dt, 285);
    dispatchDragEvent(thumb2, "drop", dt, 285);
    dispatchDragEvent(thumb0, "dragend", dt);

    fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/i }));
    await waitFor(() => expect(editOffice).toHaveBeenCalledOnce());
    const ops = (editOffice.mock.calls[0]![0] as { ops: Array<Record<string, unknown>> }).ops;
    expect(ops).toEqual([{ op: "move_slide", fromSlide: 1, toSlide: 3 }]);
  });

  it("CanvasPageDock: jumps to typed page number and merges zoom controls inline when compact", () => {
    const onGoPage = vi.fn();
    const onZoomIn = vi.fn();
    render(
      <CanvasPageDock
        currentPage={2}
        totalPages={12}
        compact
        navAriaLabel="Slide navigation"
        prevLabel="Prev"
        nextLabel="Next"
        railOpen={false}
        onToggleRail={vi.fn()}
        onGoPage={onGoPage}
        zoom={{
          zoom: 1,
          onZoomIn,
          onZoomOut: vi.fn(),
          onReset: vi.fn(),
          onFit: vi.fn(),
        }}
      />
    );

    // Click page readout to open inline jump input and jump to page 7
    fireEvent.click(screen.getByRole("button", { name: /跳转|Jump/i }));
    const jumpInput = screen.getByRole("textbox");
    fireEvent.change(jumpInput, { target: { value: "7" } });
    fireEvent.keyDown(jumpInput, { key: "Enter" });
    expect(onGoPage).toHaveBeenCalledWith(7);

    // Compact mode merges zoom buttons directly inside the bottom dock
    fireEvent.click(screen.getByRole("button", { name: /放大|Zoom in/i }));
    expect(onZoomIn).toHaveBeenCalledOnce();
  });

  it("PDF: supports drag-and-drop page reordering in PdfPageThumbRail, unified PdfTopEditTools, and live watermark preview overlay", async () => {
    const onApply = vi.fn().mockResolvedValue(true);
    const { container } = render(
      <PdfPageThumbRail
        numPages={3}
        currentPage={1}
        editable
        saving={false}
        onJumpPage={vi.fn()}
        onApply={onApply}
        onExtract={vi.fn().mockResolvedValue(true)}
        onMerge={vi.fn().mockResolvedValue(true)}
        onClose={vi.fn()}
      />
    );

    // Drag page 3 (index 2) before page 1 (index 0) -> order [3, 1, 2]
    const page2 = container.querySelector<HTMLElement>('[data-pdf-thumb-index="2"]')!;
    const page0 = container.querySelector<HTMLElement>('[data-pdf-thumb-index="0"]')!;
    vi.spyOn(page0, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 100,
      left: 0,
      right: 180,
      width: 180,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const dt = createDataTransfer();
    dispatchDragEvent(page2, "dragstart", dt);
    dispatchDragEvent(page0, "dragover", dt, 12);
    dispatchDragEvent(page0, "drop", dt, 12);
    dispatchDragEvent(page2, "dragend", dt);

    fireEvent.click(screen.getByRole("button", { name: /应用更改|Apply Changes/i }));
    await waitFor(() =>
      expect(onApply).toHaveBeenCalledWith({
        order: [3, 1, 2],
        deletePages: [],
        rotations: {},
      })
    );
    cleanup();

    // PdfTopEditTools renders Markdown-aligned EditorToolStrip with Pages/Annotate/Forms/Watermark
    const onTogglePanel = vi.fn();
    render(
      <PdfTopEditTools
        railOpen
        activePanel="none"
        formFieldCount={4}
        onTogglePagesRail={vi.fn()}
        onSelectAnnotate={vi.fn()}
        onTogglePanel={onTogglePanel}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /水印|Watermark/i }));
    expect(onTogglePanel).toHaveBeenCalledWith("watermark");
    cleanup();

    // Watermark right inspector emits live preview state for PdfWatermarkOverlay
    const onPreviewChange = vi.fn();
    render(
      <PdfWatermarkPanel
        saving={false}
        onPreviewChange={onPreviewChange}
        onApply={vi.fn().mockResolvedValue(true)}
        onClose={vi.fn()}
      />
    );
    const wmInput = screen.getByPlaceholderText(/机密|CONFIDENTIAL/i);
    fireEvent.change(wmInput, { target: { value: "内部绝密" } });
    expect(onPreviewChange).toHaveBeenLastCalledWith({
      watermark: "内部绝密",
      header: "",
      footer: "",
      pageNumbers: true,
    });
    cleanup();

    // Overlay renders live diagonal watermark and page number
    const { container: overlayContainer } = render(
      <PdfWatermarkOverlay
        preview={{ watermark: "内部绝密", header: "年度报告", footer: "Veloom", pageNumbers: true }}
        pageNumber={2}
        totalPages={10}
      />
    );
    expect(overlayContainer.textContent).toContain("内部绝密");
    expect(overlayContainer.textContent).toContain("年度报告");
    expect(overlayContainer.textContent).toContain("2 / 10");
  });
});
