import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  OfficePreviewData,
  OfficeWorkbenchEditResult,
  SpreadsheetPreviewData,
} from "../../../shared/src/Types.js";
import { CanvasPageDock } from "./CanvasPageDock.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";
import { OfficeFindReplaceBar } from "./OfficeFindReplaceBar.js";
import { PdfAnnotationsPanel } from "./PdfAnnotationsPanel.js";
import { PdfAnnotationLayer, PdfWatermarkOverlay, PdfWatermarkPanel } from "./PdfEditOverlays.js";
import { PdfPageThumbRail } from "./PdfPageThumbRail.js";
import { PdfTopEditTools } from "./PdfPreviewBars.js";
import { PdfRedactPanel } from "./PdfRedactPanel.js";
import { PdfTextInspector } from "./PdfTextInspector.js";
import { PptLightweightEditor } from "./PptLightweightEditor.js";
import { PptSlideCanvas } from "./PptSlideCanvas.js";
import { RightWorkbenchTabStrip } from "./RightWorkbenchTabStrip.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";
import { WordDocPreview } from "./WordDocPreview.js";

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

  it("PDF v3: supports annotations review list jump, inline annotation editing, cursor mode toggle, and watermark opacity slider", async () => {
    const onJumpSelect = vi.fn();
    const onUpdate = vi.fn().mockResolvedValue(true);
    const onDelete = vi.fn();
    const sampleAnnot = {
      id: "ann-1",
      page: 2,
      indexOnPage: 0,
      kind: "note" as const,
      contents: "旧批注内容",
      author: "Reviewer",
      rect: { x: 0.1, y: 0.2, w: 0.2, h: 0.08 },
    };

    render(
      <PdfAnnotationsPanel
        annotations={[sampleAnnot]}
        selectedId={null}
        saving={false}
        onJumpSelect={onJumpSelect}
        onDelete={onDelete}
        onClose={vi.fn()}
      />
    );
    fireEvent.click(screen.getByText("旧批注内容"));
    expect(onJumpSelect).toHaveBeenCalledWith(sampleAnnot);
    cleanup();

    // Inline editing inside PdfAnnotationLayer popover
    render(
      <PdfAnnotationLayer
        annotations={[sampleAnnot]}
        pageNumber={2}
        editMode
        saving={false}
        selectedId="ann-1"
        onSelect={vi.fn()}
        onUpdate={onUpdate}
        onDelete={onDelete}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    const noteBox = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(noteBox, { target: { value: "修订后的批注" } });
    fireEvent.click(screen.getByRole("button", { name: /保存批注|Save Note/i }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(sampleAnnot, "修订后的批注"));
    cleanup();

    // Cursor mode switch (TextLayer / Region box) in PdfTopEditTools
    const onSelectModeChange = vi.fn();
    render(
      <PdfTopEditTools
        railOpen={false}
        activePanel="none"
        formFieldCount={0}
        annotationCount={2}
        editMode={false}
        selectMode="text"
        onSelectModeChange={onSelectModeChange}
        onTogglePagesRail={vi.fn()}
        onSelectAnnotate={vi.fn()}
        onTogglePanel={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /^框选$|^Box$/i }));
    expect(onSelectModeChange).toHaveBeenCalledWith("region");
    cleanup();

    // Watermark opacity slider emits updated opacity in live preview & apply
    const onPreviewChange = vi.fn();
    const onApply = vi.fn().mockResolvedValue(true);
    render(
      <PdfWatermarkPanel
        saving={false}
        onPreviewChange={onPreviewChange}
        onApply={onApply}
        onClose={vi.fn()}
      />
    );
    const slider = screen.getByRole("slider") as HTMLInputElement;
    fireEvent.change(slider, { target: { value: "36" } });
    expect(onPreviewChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ opacity: 0.36, pageNumbers: true })
    );
  });

  it("PPT v3: renders real 16:9 miniature thumbnails, edits in-canvas preserving dark slide theme, switches to outline, and supports keyboard navigation & focus mode", () => {
    installMockEditOffice();
    const styledSlides = [
      {
        slideNumber: 1,
        title: "深色封面",
        notes: "开场备注内容",
        background: "#131826",
        blocks: [
          {
            id: "s1-t",
            kind: "title" as const,
            text: "深色封面",
            box: { x: 0.08, y: 0.2, w: 0.84, h: 0.18 },
          },
        ],
      },
      {
        slideNumber: 2,
        title: "第二页指标",
        notes: "",
        background: "#ffffff",
        blocks: [
          {
            id: "s2-t",
            kind: "title" as const,
            text: "第二页指标",
            box: { x: 0.08, y: 0.12, w: 0.84, h: 0.16 },
          },
        ],
      },
    ];

    // 1. Edit mode: in-canvas WYSIWYG preserves dark surface + renders miniature canvas thumbnails + switches to outline
    const { container } = render(
      <PptLightweightEditor
        relativePath="decks/v3.pptx"
        displayName="v3.pptx"
        filePath="/proj/decks/v3.pptx"
        projectRoot="/proj"
        slides={styledSlides}
        initialSlideIndex={0}
        backLabel="Back"
        onExitEditMode={vi.fn()}
        onSaved={vi.fn()}
      />
    );

    const mainCanvas = container.querySelector('[data-ppt-canvas="true"]');
    expect(mainCanvas).toBeTruthy();
    expect(mainCanvas?.querySelector('[data-slide-surface="dark"]')).toBeTruthy();
    // Real miniature thumbnails rendered inside left rail
    expect(container.querySelectorAll('[data-ppt-canvas="thumb"]').length).toBe(2);

    // Keyboard ArrowRight advances from slide 1 to slide 2
    fireEvent.keyDown(container.firstElementChild!, { key: "ArrowRight" });
    expect(screen.getByText("2 / 2")).toBeTruthy();

    // Toggle to Outline surface and back
    fireEvent.click(screen.getByRole("button", { name: /切换原位|Toggle in-canvas/i }));
    expect(container.querySelector('[data-ppt-canvas="true"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /切换原位|Toggle in-canvas/i }));
    expect(container.querySelector('[data-ppt-canvas="true"]')).toBeTruthy();
    cleanup();

    // 2. Preview mode: docked speaker notes + Focus presentation mode (Esc exits)
    const previewData: OfficePreviewData = {
      kind: "ppt",
      pptSlides: styledSlides,
    };
    const { container: prevContainer } = render(
      <OfficeDocPreview
        relativePath="decks/v3.pptx"
        fileName="v3.pptx"
        data={previewData}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );
    expect(prevContainer.querySelectorAll('[data-ppt-canvas="thumb"]').length).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: /聚焦演示|Focus presentation/i }));
    expect(screen.getByRole("button", { name: /退出聚焦|Exit Focus/i })).toBeTruthy();
    fireEvent.keyDown(prevContainer.firstElementChild!, { key: "Escape" });
    expect(screen.queryByRole("button", { name: /退出聚焦|Exit Focus/i })).toBeNull();
  });

  it("auto-sizes Word block textareas via scrollHeight and sets size=1 on Word table inputs", () => {
    const scrollHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return this.tagName === "TEXTAREA" ? 96 : 0;
      },
    });
    try {
      const { container } = render(
        <WordDocPreview
          relativePath="docs/long.docx"
          displayName="long.docx"
          filePath="/proj/docs/long.docx"
          projectRoot="/proj"
          blocks={[
            {
              id: "p1",
              index: 1,
              type: "paragraph",
              text: "这是一段会自动换行的长段落，测试 Word 轻量编辑模式下 textarea 不会因为没有手动换行符而被截断为单行高度。",
            },
            {
              id: "t1",
              index: 2,
              type: "table",
              text: "",
              rows: [
                ["季度", "营收", "毛利率", "客户数", "实施均耗"],
                ["2026 Q4", "1,680", "73.4%", "112", "9.5"],
              ],
            },
          ]}
          hasPdfLayer={false}
          locatedBlockId={null}
          backLabel="返回"
          onSwitchToPdf={vi.fn()}
          onAnchorChange={vi.fn()}
          onAskAi={vi.fn()}
        />
      );
      fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
      const ta = container.querySelector("textarea") as HTMLTextAreaElement | null;
      expect(ta).toBeTruthy();
      expect(ta?.style.height).toBe("96px");
      const tableInputs = Array.from(
        container.querySelectorAll<HTMLInputElement>("table input[type='text']")
      );
      expect(tableInputs.length).toBe(10);
      for (const inp of tableInputs) {
        expect(inp.getAttribute("size")).toBe("1");
      }
    } finally {
      if (scrollHeightDesc) {
        Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeightDesc);
      } else {
        delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      }
    }
  });

  it("PptSlideCanvas editable mode preserves rich multi-paragraph typography when blurred and switches cleanly on focus", () => {
    const onChange = vi.fn();
    const { container } = render(
      <PptSlideCanvas
        editable
        displayWidth={800}
        onBlockTextChange={onChange}
        slide={{
          slideNumber: 1,
          title: "本次汇报议程",
          notes: "",
          slideWidthPx: 1280,
          slideHeightPx: 720,
          blocks: [
            {
              id: "hero-title",
              kind: "title",
              text: "本次汇报议程\n复盘 2026 关键成绩，锁定 2027 增长节奏",
              box: { x: 0.06, y: 0.05, w: 0.88, h: 0.14 },
              paragraphs: [
                { runs: [{ text: "本次汇报议程", fontSizePt: 26, bold: true }] },
                { runs: [{ text: "复盘 2026 关键成绩，锁定 2027 增长节奏", fontSizePt: 14, bold: false }] },
              ],
            },
          ],
        }}
      />
    );

    // Rich preview renders both paragraphs at their exact respective font sizes while unfocused
    const spans = Array.from(container.querySelectorAll<HTMLSpanElement>("[aria-hidden='true'] p span"));
    expect(spans).toHaveLength(2);
    expect(spans[0]!.style.fontSize).toBe("34.7px");
    expect(spans[1]!.style.fontSize).toBe("18.7px");

    // Textarea is immediately mounted for 1-click editing & screen readers
    const ta = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(ta.value).toContain("复盘 2026 关键成绩");
    fireEvent.focus(ta);
    expect(container.querySelectorAll("[aria-hidden='true'] p span")).toHaveLength(0);
    // Mixed-size edit font scales smoothly down below raw 34.7px so multi-line text stays visible while typing
    expect(Number.parseFloat(ta.style.fontSize)).toBeLessThan(34.7);

    fireEvent.blur(ta);
    expect(container.querySelectorAll("[aria-hidden='true'] p span")).toHaveLength(2);
  });

  it("RightWorkbenchTabStrip localizes default Sidechat tab title and tooltip in zh-CN", () => {
    render(
      <RightWorkbenchTabStrip
        visible
        fullscreen={false}
        tabs={[
          {
            id: "side-1",
            kind: "sidechat",
            sidechatId: "sc-1",
            title: "Sidechat",
          },
        ]}
        activeTabId="side-1"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onToggleFullscreen={vi.fn()}
        onCollapse={vi.fn()}
      />
    );
    const tab = screen.getByRole("tab");
    expect(tab.textContent).toContain("侧边聊天");
    expect(tab.textContent).not.toContain("Sidechat");
    expect(tab.getAttribute("title")).toBe("侧边聊天");
  });

  it("OfficeFindReplaceBar collapses replace row by default and expands on toggle or shortcut", () => {
    const { rerender } = render(
      <OfficeFindReplaceBar
        query="营收"
        onQueryChange={vi.fn()}
        matchCount={3}
        activeMatchIdx={0}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onClose={vi.fn()}
        showReplace
        replaceValue=""
        onReplaceValueChange={vi.fn()}
        onReplaceCurrent={vi.fn()}
        onReplaceAll={vi.fn()}
      />
    );
    expect(screen.queryByPlaceholderText(/替换为|Replace with/i)).toBeNull();
    const toggleBtn = screen.getByRole("button", { name: /替换为|Replace with/i });
    fireEvent.click(toggleBtn);
    expect(screen.getByPlaceholderText(/替换为|Replace with/i)).toBeTruthy();

    rerender(
      <OfficeFindReplaceBar
        query="营收"
        onQueryChange={vi.fn()}
        matchCount={3}
        activeMatchIdx={0}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onClose={vi.fn()}
        showReplace
        defaultExpandReplace
        replaceValue=""
        onReplaceValueChange={vi.fn()}
        onReplaceCurrent={vi.fn()}
        onReplaceAll={vi.fn()}
      />
    );
    expect(screen.getByPlaceholderText(/替换为|Replace with/i)).toBeTruthy();
  });

  it("PdfTextInspector and PdfRedactPanel render compact floating bars instead of docked right sidebars", () => {
    const textView = render(
      <PdfTextInspector
        saving={false}
        draftText="批复"
        fontSizePt={14}
        color="black"
        items={[]}
        onDraftTextChange={vi.fn()}
        onFontSizeChange={vi.fn()}
        onColorChange={vi.fn()}
        onRemoveItem={vi.fn()}
        onClearItems={vi.fn()}
        onApply={vi.fn(async () => true)}
        onClose={vi.fn()}
      />
    );
    expect(textView.container.querySelector(".vl-pdf-floating-bar")).toBeTruthy();
    expect(textView.container.querySelector("aside.vl-pdf-inspector")).toBeNull();
    textView.unmount();

    const redactView = render(
      <PdfRedactPanel
        saving={false}
        items={[]}
        onRemoveItem={vi.fn()}
        onClearItems={vi.fn()}
        onApply={vi.fn(async () => true)}
        onClose={vi.fn()}
      />
    );
    expect(redactView.container.querySelector(".vl-pdf-floating-bar")).toBeTruthy();
    expect(redactView.container.querySelector("aside.vl-pdf-inspector")).toBeNull();
  });
});
