import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { FileEntry, ProjectRecord, PromptAttachment } from "@veloom/shared";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addReference, buildProjectReference } from "../app/AppTypes.js";
import { attachmentMetaText, ComposerAttachmentRail } from "./ChatAttachments.js";
import { PdfPageThumbRail } from "./PdfPageThumbRail.js";
import { PdfAnchorSelectionBar } from "./PdfPreviewBars.js";
import { PptSlideThumbRail } from "./PptSlideThumbRail.js";
import { RightWorkbenchSendToAiPill } from "./RightWorkbenchSendToAiPill.js";
import type { RightTabItem } from "./RightWorkbenchTypes.js";
import {
  buildMindMapBranchAttachment,
  buildPdfAnchorDocScope,
  buildPdfPagesDocScope,
  buildPptAnchorDocScope,
  buildPptSlidesDocScope,
  buildScopedFileAttachment,
  buildSpreadsheetDocScope,
  buildWordDocScope,
  formatDocPagesLabel,
  getAttachmentDocScope,
  normalizeSelectedPages,
  type PromptAttachmentDocScope,
  updateThumbnailPageSelection,
} from "./ScopedPreviewSelection.js";
import { computeSpreadsheetSelection } from "./SpreadsheetEditHelpers.js";
import { WordDocPreview } from "./WordDocPreview.js";
import { SpreadsheetFloatingSelection } from "./SpreadsheetFooter.js";

function makeDomRect(top: number, left: number, width: number, height: number): DOMRect {
  return {
    top,
    left,
    width,
    height,
    bottom: top + height,
    right: left + width,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("OfficeWave3ScopedRefUi", () => {
  beforeEach(() => {
    setActiveLocale("zh-CN");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe("ScopedPreviewSelection helpers & deduplication", () => {
    it("normalizes contiguous and non-contiguous pages and formats bilingual labels", () => {
      expect(normalizeSelectedPages([5, 2, 3, 4, 2])).toEqual({
        sorted: [2, 3, 4, 5],
        startPage: 2,
        endPage: 5,
      });
      expect(normalizeSelectedPages([8, 2, 5, 2])).toEqual({
        sorted: [2, 5, 8],
        pages: [2, 5, 8],
      });
      expect(normalizeSelectedPages([])).toBeNull();

      expect(formatDocPagesLabel("pdf", [14])).toBe("第 14 页");
      expect(formatDocPagesLabel("pdf", [2, 3, 4, 5])).toBe("第 2–5 页");
      expect(formatDocPagesLabel("pdf", [2, 5, 8])).toBe("第 2, 5, 8 页");
      expect(formatDocPagesLabel("pdf", [1, 3, 5, 7, 9, 11])).toBe("第 1, 3, 5 等 6 页");
      expect(formatDocPagesLabel("ppt", [2, 3, 4])).toBe("第 2–4 页");
    });

    it("keeps all 65 selected pages after a hole in a 66-page range", () => {
      const pages = Array.from({ length: 66 }, (_, i) => i + 1).filter((p) => p !== 40);
      for (const build of [buildPdfPagesDocScope, buildPptSlidesDocScope]) {
        const scope = build(pages);
        expect(scope?.pageRanges).toEqual([
          [1, 39],
          [41, 66],
        ]);
        expect(scope?.label).toContain("65");
      }
    });
    it("maps rows and columns to A1 ranges and retains filtered or sorted source rows", () => {
      const rows = [
        ["key", "value"],
        ["yes1", "10"],
        ["hidden", "30"],
        ["yes2", "20"],
      ];
      const sheet = { name: "Sheet", totalRows: 4, totalCols: 2, rows };
      const select = (source: number[], mode: "rows" | "cols" | "cells", c = 0) => {
        const visible = source.map((origRow) => ({ origRow, cells: rows[origRow]! }));
        const chosen = computeSpreadsheetSelection(
          sheet,
          { r: 0, c },
          { r: source.length - 1, c: 1 },
          mode,
          visible,
          2,
          0,
          0
        )!;
        return buildSpreadsheetDocScope(
          chosen.sourceRange ?? chosen.range,
          chosen.previewText,
          chosen.selectedRows
        );
      };
      expect(select([3], "rows")).toMatchObject({ range: "A4:B4" });
      expect(select([0, 1, 2, 3], "cols", 1)).toMatchObject({ range: "B1:B4" });
      expect(select([1, 3], "cells")).toMatchObject({ range: "A2:B4", selectedRows: [2, 4] });
      expect(select([3, 2], "cells")).toMatchObject({ range: "A3:B4", selectedRows: [4, 3] });
    });
    it("supports plain click, Cmd/Ctrl toggle, and Shift range selection in thumbnail rails", () => {
      const orderedPages = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      const first = updateThumbnailPageSelection({
        prev: [],
        anchorPage: 1,
        currentPage: 1,
        clickedPage: 2,
        orderedPages,
      });
      expect(first).toEqual({ nextPages: [], nextAnchor: 2, multiActive: false });

      const range = updateThumbnailPageSelection({
        prev: [],
        anchorPage: 2,
        currentPage: 2,
        clickedPage: 5,
        orderedPages,
        shiftKey: true,
      });
      expect(range).toEqual({ nextPages: [2, 3, 4, 5], nextAnchor: 2, multiActive: true });

      const toggledOn = updateThumbnailPageSelection({
        prev: range.nextPages,
        anchorPage: range.nextAnchor,
        currentPage: 2,
        clickedPage: 8,
        orderedPages,
        ctrlKey: true,
      });
      expect(toggledOn.nextPages).toEqual([2, 3, 4, 5, 8]);

      const toggledOff = updateThumbnailPageSelection({
        prev: toggledOn.nextPages,
        anchorPage: toggledOn.nextAnchor,
        currentPage: 2,
        clickedPage: 4,
        orderedPages,
        metaKey: true,
      });
      expect(toggledOff.nextPages).toEqual([2, 3, 5, 8]);
    });

    it("builds docScope payloads and deduplicates attachments by path + scope without clobbering sibling scopes", () => {
      const project: ProjectRecord = {
        id: "proj-1",
        name: "Demo",
        path: "/workspace/demo",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastOpenedAt: "2026-01-01T00:00:00.000Z",
      };
      const pdfPath = "/workspace/demo/reports/q4.pdf";
      const scopeP2 = buildPdfPagesDocScope([2]);
      const scopeP5To8 = buildPdfPagesDocScope([5, 6, 7, 8]);
      expect(scopeP2).toEqual({ kind: "pdf", startPage: 2, endPage: 2, label: "第 2 页" });
      expect(scopeP5To8).toEqual({ kind: "pdf", startPage: 5, endPage: 8, label: "第 5–8 页" });

      const word = (selectedText: string) =>
        buildProjectReference(project, "/workspace/demo/test.docx", {
          docScope: buildWordDocScope({ blockIndex: 7, selectedText }),
        });
      expect(
        [word("first"), word("second"), word("first")].reduce<PromptAttachment[]>(addReference, [])
      ).toHaveLength(2);
      expect(buildWordDocScope({ blockIndex: 7, endParagraph: 8 })).toMatchObject({
        startParagraph: 7,
        endParagraph: 8,
      });
      const refWhole = buildProjectReference(project, pdfPath);
      const refP2 = buildProjectReference(project, pdfPath, { docScope: scopeP2 ?? undefined });
      const refP5To8 = buildProjectReference(project, pdfPath, { docScope: scopeP5To8 ?? undefined });
      const refP2Dup = buildProjectReference(project, pdfPath, { docScope: scopeP2 ?? undefined });

      let list: PromptAttachment[] = [];
      list = addReference(list, refWhole);
      list = addReference(list, refP2);
      list = addReference(list, refP5To8);
      list = addReference(list, refP2Dup);

      expect(list).toHaveLength(3);
      expect(list.map((a) => getAttachmentDocScope(a)?.label)).toEqual([undefined, "第 2 页", "第 5–8 页"]);
    });

    it("carries native Word paragraphs across blocks and from single table cells", () => {
      const onAnchorChange = vi.fn();
      render(
        <WordDocPreview
          relativePath="doc.docx"
          displayName="doc.docx"
          backLabel="back"
          blocks={[
            {
              type: "table",
              index: 2,
              id: "table",
              text: "H1 | H2",
              rows: [["H1", "H2"]],
              startParagraph: 2,
              endParagraph: 3,
              cellParagraphs: [
                [
                  [2, 2],
                  [3, 3],
                ],
              ],
            },
            {
              type: "paragraph",
              index: 3,
              id: "later",
              text: "AFTER_TABLE",
              startParagraph: 7,
              endParagraph: 7,
            },
            {
              type: "paragraph",
              index: 4,
              id: "end",
              text: "AFTER_SECOND",
              startParagraph: 8,
              endParagraph: 8,
            },
          ]}
          hasPdfLayer={false}
          locatedBlockId={null}
          onSwitchToPdf={vi.fn()}
          onAnchorChange={onAnchorChange}
          onAskAi={vi.fn()}
        />
      );
      const select = (first: string, last: string) => {
        const start = screen.getByText(first).firstChild!,
          end = screen.getByText(last).firstChild!;
        const range = document.createRange();
        range.setStart(start, 0);
        range.setEnd(end, last.length);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        fireEvent(document, new Event("selectionchange"));
      };
      select("AFTER_TABLE", "AFTER_SECOND");
      expect(onAnchorChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ paragraphIndex: 7, endParagraph: 8 })
      );
      select("H2", "H2");
      expect(onAnchorChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ paragraphIndex: 3, endParagraph: 3 })
      );
      window.getSelection()?.removeAllRanges();
    });
    it("builds spreadsheet, word, pdf-region, ppt, and mindmap scoped attachments accurately", () => {
      const sheetScope = buildSpreadsheetDocScope("Sheet1!B4:F18", "100\t200");
      expect(sheetScope).toMatchObject({
        kind: "spreadsheet",
        sheet: "Sheet1",
        range: "B4:F18",
        excerpt: "100\t200",
        label: "Sheet1!B4:F18",
      });

      const wordScope = buildWordDocScope({ blockIndex: 8, blockType: "paragraph", selectedText: "条款八" });
      expect(wordScope).toMatchObject({
        kind: "word",
        startParagraph: 8,
        endParagraph: 8,
        label: "第 8 段",
      });

      const pdfRegion = buildPdfAnchorDocScope({
        pageNumber: 14,
        regionRect: { x: 0.1, y: 0.2, w: 0.5, h: 0.3 },
      });
      expect(pdfRegion).toMatchObject({
        kind: "pdf",
        startPage: 14,
        endPage: 14,
        label: "第 14 页框选区域",
      });

      const pptBlock = buildPptAnchorDocScope({ slideNumber: 3, isBlock: true });
      expect(pptBlock).toMatchObject({ kind: "ppt", startPage: 3, endPage: 3, label: "第 3 页文本块" });
      expect(buildPptSlidesDocScope([2, 4, 5])).toEqual({
        kind: "ppt",
        pages: [2, 4, 5],
        label: "第 2, 4, 5 页",
      });

      const mapEntry: FileEntry = {
        name: "arch.amind",
        path: "/workspace/demo/arch.amind",
        relativePath: "arch.amind",
        isDirectory: false,
        size: 1024,
        ext: ".amind",
      };
      const mapAtt = buildMindMapBranchAttachment(mapEntry, ["n-2", "n-1", "n-2"]);
      expect(mapAtt.nodeIds).toEqual(["n-2", "n-1"]);
      expect(mapAtt.id).toContain("#nodes:n-2,n-1");
    });
  });

  describe("ComposerAttachmentRail scoped chip badge", () => {
    it("displays docScope.label next to file extension in composer attachment chips", () => {
      const pdfAtt = buildScopedFileAttachment(
        { name: "Q4报告.pdf", path: "/p/Q4报告.pdf", relativePath: "Q4报告.pdf" },
        { kind: "pdf", startPage: 14, endPage: 14, label: "第 14 页" }
      );
      const sheetAtt = buildScopedFileAttachment(
        { name: "预算表.xlsx", path: "/p/预算表.xlsx", relativePath: "预算表.xlsx" },
        { kind: "spreadsheet", sheet: "Sheet1", range: "B4:F18", label: "Sheet1!B4:F18" }
      );

      expect(attachmentMetaText(pdfAtt)).toBe("PDF · 第 14 页");
      expect(attachmentMetaText(sheetAtt)).toBe("XLSX · Sheet1!B4:F18");

      render(<ComposerAttachmentRail attachments={[pdfAtt, sheetAtt]} onRemove={vi.fn()} />);
      expect(screen.getByText("PDF · 第 14 页")).toBeTruthy();
      expect(screen.getByText("XLSX · Sheet1!B4:F18")).toBeTruthy();
    });
  });

  describe("PDF & PPT thumbnail rails multi-page selection", () => {
    it("selects contiguous range with Shift+Click and non-contiguous pages with Ctrl+Click in PdfPageThumbRail", () => {
      const onJumpPage = vi.fn();
      const onReferencePages = vi.fn();
      const onSelectedPagesChange = vi.fn();

      const { container } = render(
        <PdfPageThumbRail
          numPages={6}
          currentPage={2}
          editable={false}
          onJumpPage={onJumpPage}
          onApply={vi.fn(async () => true)}
          onExtract={vi.fn(async () => true)}
          onMerge={vi.fn(async () => true)}
          onReferencePages={onReferencePages}
          onSelectedPagesChange={onSelectedPagesChange}
          onClose={vi.fn()}
        />
      );

      // Even Shift+Click on the inner page label button must bubble to multi-select
      fireEvent.click(screen.getByRole("button", { name: "第 4 页" }), { shiftKey: true });
      expect(onSelectedPagesChange).toHaveBeenLastCalledWith([2, 3, 4]);
      expect(screen.getByRole("button", { name: /引用所选 3 页追问/ })).toBeTruthy();

      const page6Card = container.querySelector<HTMLElement>('[data-pdf-thumb-page="6"]');
      expect(page6Card).toBeTruthy();
      fireEvent.click(page6Card!, { ctrlKey: true });
      expect(onSelectedPagesChange).toHaveBeenLastCalledWith([2, 3, 4, 6]);

      fireEvent.click(screen.getByRole("button", { name: /引用所选 4 页追问/ }));
      expect(onReferencePages).toHaveBeenCalledWith([2, 3, 4, 6]);

      fireEvent.click(screen.getByRole("button", { name: "清除多页选择" }));
      expect(onSelectedPagesChange).toHaveBeenLastCalledWith([]);
    });

    it("selects slides with Shift+Click and Cmd/Ctrl+Click in PptSlideThumbRail and emits slide numbers", () => {
      const onSelect = vi.fn();
      const onReferenceSlides = vi.fn();
      const onSelectedSlidesChange = vi.fn();
      const slides = [1, 2, 3, 4, 5].map((n) => ({
        key: `slide-${n}`,
        slideNumber: n,
        title: `议题 ${n}`,
      }));

      const { container } = render(
        <PptSlideThumbRail
          slides={slides}
          activeIndex={0}
          editable={false}
          onSelect={onSelect}
          onClose={vi.fn()}
          onReferenceSlides={onReferenceSlides}
          onSelectedSlidesChange={onSelectedSlidesChange}
        />
      );

      const slide3 = container.querySelector<HTMLElement>('[data-slide-thumb-number="3"]');
      const slide5 = container.querySelector<HTMLElement>('[data-slide-thumb-number="5"]');
      expect(slide3).toBeTruthy();
      expect(slide5).toBeTruthy();

      fireEvent.click(slide3!, { shiftKey: true });
      expect(onSelectedSlidesChange).toHaveBeenLastCalledWith([1, 2, 3]);

      fireEvent.click(slide5!, { metaKey: true });
      expect(onSelectedSlidesChange).toHaveBeenLastCalledWith([1, 2, 3, 5]);

      fireEvent.click(screen.getByRole("button", { name: /引用所选 4 页追问/ }));
      expect(onReferenceSlides).toHaveBeenCalledWith([1, 2, 3, 5]);
    });
  });

  describe("Floating bars emit structured docScope without polluting prompt text", () => {
    it("SpreadsheetFloatingSelection calls onAskAiScoped instead of legacy template text when provided", () => {
      const onAskAiForRange = vi.fn();
      const onAskAiScoped = vi.fn();
      const boundary = document.createElement("div");
      boundary.getBoundingClientRect = () => makeDomRect(0, 0, 800, 600);
      const sheetScrollRef = { current: boundary };

      const table = document.createElement("table");
      const cell = document.createElement("td");
      cell.dataset.dispRow = "0";
      cell.dataset.col = "1";
      cell.getBoundingClientRect = () => makeDomRect(80, 120, 90, 24);
      table.appendChild(cell);
      const gridRef = { current: table };

      render(
        <SpreadsheetFloatingSelection
          sheetScrollRef={sheetScrollRef}
          gridRef={gridRef}
          sheetIdx={0}
          relativePath="finance/q4.xlsx"
          resolvedAskLabel="追问此处"
          selection={{
            r1: 0,
            r2: 0,
            c1: 1,
            c2: 1,
            range: "利润表!B4:F18",
            previewText: "Q4营收\t1200",
          }}
          onAskAiForRange={onAskAiForRange}
          onAskAiScoped={onAskAiScoped}
          onClearSelection={vi.fn()}
        />
      );

      fireEvent.click(screen.getByRole("button", { name: "追问此处", hidden: true }));
      expect(onAskAiScoped).toHaveBeenCalledTimes(1);
      expect(onAskAiScoped).toHaveBeenCalledWith({
        kind: "spreadsheet",
        sheet: "利润表",
        range: "B4:F18",
        excerpt: "Q4营收\t1200",
        label: "利润表!B4:F18",
      });
      expect(onAskAiForRange).not.toHaveBeenCalled();
    });

    it("PdfAnchorSelectionBar calls onAskAiScoped with page + regionRect instead of template text", () => {
      const onAskAi = vi.fn();
      const onAskAiScoped = vi.fn();
      const boundary = document.createElement("div");
      boundary.getBoundingClientRect = () => makeDomRect(0, 0, 800, 600);
      const boundaryRef = { current: boundary };

      render(
        <PdfAnchorSelectionBar
          relativePath="contracts/msa.pdf"
          anchor={{
            pageNumber: 7,
            regionRect: { x: 0.12, y: 0.25, w: 0.4, h: 0.18 },
            extractedText: "违约金不超过合同总额的 20%",
          }}
          zoom={1}
          getAnchor={() => ({ top: 100, bottom: 140, left: 60, right: 260 })}
          boundaryRef={boundaryRef}
          onAskAi={onAskAi}
          onAskAiScoped={onAskAiScoped}
          onClear={vi.fn()}
        />
      );

      fireEvent.click(screen.getByRole("button", { name: "发给 AI", hidden: true }));
      expect(onAskAiScoped).toHaveBeenCalledTimes(1);
      expect(onAskAiScoped).toHaveBeenCalledWith({
        kind: "pdf",
        startPage: 7,
        endPage: 7,
        regionRect: { x: 0.12, y: 0.25, w: 0.4, h: 0.18 },
        excerpt: "违约金不超过合同总额的 20%",
        label: "第 7 页框选区域",
      } satisfies PromptAttachmentDocScope);
      expect(onAskAi).not.toHaveBeenCalled();
    });
  });

  describe("Selection-aware RightWorkbenchSendToAiPill", () => {
    const fileEntry: FileEntry = {
      name: "report.pdf",
      path: "/workspace/demo/report.pdf",
      relativePath: "report.pdf",
      isDirectory: false,
      size: 4096,
      ext: ".pdf",
    };

    const previewTab: RightTabItem = {
      id: "preview:/workspace/demo/report.pdf",
      kind: "preview",
      title: "report.pdf",
      entry: fileEntry,
      initialMode: "preview",
    };

    const scopedAttachment = buildScopedFileAttachment(fileEntry, {
      kind: "pdf",
      startPage: 2,
      endPage: 4,
      label: "第 2–4 页",
    });

    it("defaults primary click to current selection and offers Send current selection vs Send entire file in docked dropdown", async () => {
      const onAttachFileToChat = vi.fn(() => true);
      const onAskAiForSelection = vi.fn();
      const wholeFileSend = vi.fn(() => true);
      const tabSendActionRef: React.MutableRefObject<(() => Promise<boolean> | boolean) | null> = {
        current: wholeFileSend,
      };

      render(
        <RightWorkbenchSendToAiPill
          activeTab={previewTab}
          activeTabId={previewTab.id}
          tabSendActionRef={tabSendActionRef}
          hasRegisteredSendAction
          activePreviewSelection={{
            label: "第 2–4 页",
            buildAttachment: () => scopedAttachment,
          }}
          onAskAiForSelection={onAskAiForSelection}
          onAttachFileToChat={onAttachFileToChat}
        />
      );

      const primaryBtn = screen.getByTestId("scoped-send-ai-btn");
      expect(primaryBtn.getAttribute("aria-label")).toBe("发送所选区域给 AI（第 2–4 页）");
      fireEvent.click(primaryBtn);
      await waitFor(() => expect(onAttachFileToChat).toHaveBeenCalledWith(scopedAttachment));
      expect(wholeFileSend).not.toHaveBeenCalled();

      const scopeTrigger = screen.getByTestId("scoped-send-ai-trigger");
      await waitFor(() => expect((scopeTrigger as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(scopeTrigger);

      expect(screen.getByRole("menuitem", { name: /发送当前选区/ })).toBeTruthy();
      const wholeMenuItem = screen.getByRole("menuitem", { name: /发送整份文件/ });
      fireEvent.click(wholeMenuItem);
      await waitFor(() =>
        expect(onAttachFileToChat).toHaveBeenLastCalledWith({
          id: "file:/workspace/demo/report.pdf",
          kind: "file",
          name: "report.pdf",
          path: "/workspace/demo/report.pdf",
          relativePath: "report.pdf",
        })
      );
      expect(wholeFileSend).not.toHaveBeenCalled();
    });

    it("passes scoped attachment override on primary click in detached mode and allows choosing whole file from menu", async () => {
      const onSendWithTarget = vi.fn(() => true);
      const onSelectTarget = vi.fn();
      const tabSendActionRef: React.MutableRefObject<(() => Promise<boolean> | boolean) | null> = {
        current: null,
      };

      render(
        <RightWorkbenchSendToAiPill
          activeTab={previewTab}
          activeTabId={previewTab.id}
          tabSendActionRef={tabSendActionRef}
          activePreviewSelection={{
            label: "第 2–4 页",
            buildAttachment: () => scopedAttachment,
          }}
          onAskAiForSelection={vi.fn()}
          detachedSendTarget={{
            targetMode: "current",
            targetSessionId: "sess-1",
            targetLabel: "主窗口当前会话",
            mainActiveSessionId: "sess-1",
            mainSameProject: true,
            recentSessions: [],
            onSelectTarget,
            onSendWithTarget,
          }}
        />
      );

      const primaryBtn = screen.getByTestId("detached-send-ai-btn");
      expect(primaryBtn.getAttribute("aria-label")).toBe("发送所选区域至「主窗口当前会话」（第 2–4 页）");
      fireEvent.click(primaryBtn);
      await waitFor(() =>
        expect(onSendWithTarget).toHaveBeenCalledWith(
          { mode: "current", sessionId: "sess-1", label: "主窗口当前会话" },
          scopedAttachment
        )
      );

      const trigger = screen.getByTestId("detached-send-ai-target-trigger");
      await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("menuitem", { name: /发送整份文件/ }));
      await waitFor(() =>
        expect(onSendWithTarget).toHaveBeenLastCalledWith(
          {
            mode: "current",
            sessionId: "sess-1",
            label: "主窗口当前会话",
          },
          {
            id: "file:/workspace/demo/report.pdf",
            kind: "file",
            name: "report.pdf",
            path: "/workspace/demo/report.pdf",
            relativePath: "report.pdf",
          }
        )
      );
    });
  });
});
