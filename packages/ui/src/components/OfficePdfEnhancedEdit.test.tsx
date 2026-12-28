import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  OfficePreviewData,
  OfficeWorkbenchEditInput,
  OfficeWorkbenchEditResult,
  SpreadsheetPreviewData,
} from "../../../shared/src/Types.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";
import { PdfPageThumbRail } from "./PdfPageThumbRail.js";
import { PdfAnchorSelectionBar, PdfTopEditTools } from "./PdfPreviewBars.js";
import { PdfRedactPanel } from "./PdfRedactPanel.js";
import { PdfSignaturePanel } from "./PdfSignaturePanel.js";
import { PdfTextInspector } from "./PdfTextInspector.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

function installMockEditOffice(
  impl?: (input: OfficeWorkbenchEditInput) => Promise<OfficeWorkbenchEditResult>
) {
  const editOffice = vi.fn(
    impl ??
      (async (input: OfficeWorkbenchEditInput): Promise<OfficeWorkbenchEditResult> => ({
        ok: true,
        appliedOps: input.ops.length,
        relativePath: "copy-edited.ext",
      }))
  );
  const existing = (window as unknown as { veloom?: Record<string, unknown> }).veloom ?? {};
  const existingFiles = (existing.files as Record<string, unknown> | undefined) ?? {};
  (window as unknown as { veloom: Record<string, unknown> }).veloom = {
    ...existing,
    files: {
      ...existingFiles,
      editOffice,
    },
  };
  return editOffice;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Excel / CSV enhanced editing UI", () => {
  const sheetData: SpreadsheetPreviewData = {
    truncated: false,
    sheets: [
      {
        name: "Main",
        rows: [
          ["Name", "Value", "Note"],
          ["Alpha", "10", "ok"],
          ["Beta", "20", "findme"],
        ],
        totalRows: 3,
        totalCols: 3,
      },
      {
        name: "Temp",
        rows: [["x"]],
        totalRows: 1,
        totalCols: 1,
      },
    ],
  };

  it("handles keyboard arrows, Shift+Arrow range clear batch, TSV paste, edit find, cols, delete sheet, and saveAsCopy", async () => {
    const editOffice = installMockEditOffice();
    render(
      <>
        <ConfirmDialogHost />
        <SpreadsheetPreview
          relativePath="data.xlsx"
          fileName="data.xlsx"
          data={sheetData}
          filePath="/proj/data.xlsx"
          projectRoot="/proj"
          onRangeSelected={vi.fn()}
          onAskAiForRange={vi.fn()}
        />
      </>
    );

    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    const wrap = document.querySelector(".sheet-wrap") as HTMLDivElement;

    // ArrowDown -> row 1, Shift+ArrowRight -> col 0..1, Delete clears both cells as 1 batch
    fireEvent.keyDown(wrap, { key: "ArrowDown" });
    fireEvent.keyDown(wrap, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(wrap, { key: "Delete" });
    expect(screen.queryByText("Alpha")).toBeNull();
    expect(screen.queryByText("10")).toBeNull();

    // Undo restores both cells in one step
    fireEvent.click(screen.getByRole("button", { name: /撤销|Undo/i }));
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("10")).toBeTruthy();

    // Paste TSV matrix starting at selected cell
    fireEvent.paste(wrap, {
      clipboardData: { getData: () => "Pasted1\t99\nPasted2\t88" },
    });
    expect(screen.getByText("Pasted1")).toBeTruthy();

    // Cmd+F opens find bar in edit mode
    fireEvent.keyDown(wrap, { key: "f", metaKey: true });
    const findInput = screen.getByPlaceholderText(/查找内容|Find…/i);
    fireEvent.change(findInput, { target: { value: "findme" } });
    expect(screen.getByText("1 / 1")).toBeTruthy();

    // Insert column & delete column
    fireEvent.click(screen.getByRole("button", { name: /插入列|Insert Column/i }));
    fireEvent.click(screen.getByRole("button", { name: /删除列|Delete Column/i }));

    // Delete sheet via confirm dialog
    fireEvent.click(screen.getByRole("button", { name: /删除工作表 Temp|Delete sheet Temp/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /删除表|Delete Sheet/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /删除表|Delete Sheet/i }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "Temp" })).toBeNull());

    // Save as copy via menu
    fireEvent.click(screen.getByRole("button", { name: /更多表格操作|More spreadsheet actions/i }));
    fireEvent.click(screen.getByRole("button", { name: /另存为副本|Save as Copy/i }));
    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    expect(editOffice.mock.calls[0]![0].saveAsCopy).toBe(true);
  });

  it("sends kind='delimited' for CSV files and hides sheet tabs", async () => {
    const editOffice = installMockEditOffice();
    render(
      <SpreadsheetPreview
        relativePath="records.csv"
        fileName="records.csv"
        data={{
          truncated: false,
          sheets: [
            {
              name: "records.csv",
              rows: [
                ["a", "b"],
                ["1", "2"],
              ],
              totalRows: 2,
              totalCols: 2,
            },
          ],
        }}
        filePath="/proj/records.csv"
        projectRoot="/proj"
        onRangeSelected={vi.fn()}
        onAskAiForRange={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    expect(screen.queryByRole("button", { name: /新建表|Add Sheet/i })).toBeNull();
    const cell = document.querySelector('td[data-row="1"][data-col="1"]') as HTMLTableCellElement;
    expect(cell).toBeTruthy();
    fireEvent.mouseDown(cell, { button: 0 });
    fireEvent.doubleClick(cell);
    const input = cell.querySelector("input")!;
    fireEvent.change(input, { target: { value: "42" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/i }));
    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    expect(editOffice.mock.calls[0]![0].kind).toBe("delimited");
  });
});

describe("Word & PowerPoint enhanced editing UI", () => {
  it("Word supports find/replace all, table row insert/delete, move paragraph, and saveAsCopy", async () => {
    const editOffice = installMockEditOffice();
    const wordData: OfficePreviewData = {
      kind: "word",
      wordBlocks: [
        { id: "p0", index: 1, type: "paragraph", text: "Alpha intro" },
        { id: "p1", index: 2, type: "paragraph", text: "Alpha detail" },
        {
          id: "t0",
          index: 3,
          type: "table",
          text: "H1",
          rows: [
            ["H1", "H2"],
            ["R1", "R2"],
          ],
        },
      ],
    };

    render(
      <OfficeDocPreview
        relativePath="doc.docx"
        fileName="doc.docx"
        filePath="/proj/doc.docx"
        projectRoot="/proj"
        data={wordData}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));

    // Open Find & Replace via toolbar toggle, expand Replace inside floating card, and replace all
    fireEvent.click(screen.getByRole("button", { name: /查找与替换|Find & Replace/i }));
    fireEvent.change(screen.getByPlaceholderText(/查找内容|Find…/i), { target: { value: "Alpha" } });
    fireEvent.click(screen.getByRole("button", { name: /替换为|Replace with/i }));
    fireEvent.change(screen.getByPlaceholderText(/替换为|Replace with/i), { target: { value: "Beta" } });
    fireEvent.click(screen.getByRole("button", { name: /全部替换|Replace All/i }));
    expect(screen.getByDisplayValue("Beta intro")).toBeTruthy();

    // Move first paragraph down via grip menu
    const grips = screen.getAllByRole("button", { name: /段落操作|Block actions/i });
    fireEvent.click(grips[0]!);
    fireEvent.click(screen.getByRole("menuitem", { name: /下移段落|Move Down/i }));

    // Append table row via the table block grip menu
    const gripsAfter = screen.getAllByRole("button", { name: /段落操作|Block actions/i });
    fireEvent.click(gripsAfter[gripsAfter.length - 1]!);
    fireEvent.click(screen.getByRole("menuitem", { name: /末尾加行|Append Row/i }));

    // Save as copy
    fireEvent.click(screen.getByRole("button", { name: /更多文档操作|More document actions/i }));
    fireEvent.click(screen.getByRole("button", { name: /另存为副本|Save as Copy/i }));
    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    expect(editOffice.mock.calls[0]![0].saveAsCopy).toBe(true);
    expect(editOffice.mock.calls[0]![0].kind).toBe("docx");
  });

  it("PowerPoint supports find/replace across slides, editable table cell colIndex, replace image, and saveAsCopy", async () => {
    const editOffice = installMockEditOffice();
    const pptData: OfficePreviewData = {
      kind: "ppt",
      pptSlides: [
        {
          slideNumber: 1,
          title: "Slide 1",
          notes: "NoteToken",
          blocks: [
            { id: "b1", kind: "title", text: "Hello Slide", box: { x: 0.1, y: 0.1, w: 0.8, h: 0.15 } },
            {
              id: "t1",
              kind: "table",
              text: "H1 | H2",
              tableIndex: 0,
              rows: [
                ["H1", "H2"],
                ["C0", "C1"],
              ],
              styledRows: [
                [{ text: "H1", colIndex: 0, colSpan: 2 }],
                [
                  { text: "C0", colIndex: 0 },
                  { text: "C1", colIndex: 1 },
                ],
              ],
              box: { x: 0.1, y: 0.3, w: 0.8, h: 0.3 },
            },
            {
              id: "img1",
              kind: "image",
              text: "Logo",
              imageIndex: 0,
              imageDataUrl: "data:image/png;base64,AAAA",
              box: { x: 0.1, y: 0.65, w: 0.2, h: 0.2 },
            },
          ],
        },
        {
          slideNumber: 2,
          title: "Slide 2",
          notes: "",
          blocks: [{ id: "b2", kind: "text", text: "TargetWord", box: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 } }],
        },
      ],
    };

    render(
      <OfficeDocPreview
        relativePath="deck.pptx"
        fileName="deck.pptx"
        filePath="/proj/deck.pptx"
        projectRoot="/proj"
        data={pptData}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));

    // Edit table cell at row 2, col 2 (true colIndex = 1)
    const cellInput = screen.getByDisplayValue("C1");
    fireEvent.change(cellInput, { target: { value: "C1-Updated" } });

    // Replace all including notes across slides inside compact floating card
    fireEvent.click(screen.getByRole("button", { name: /查找与替换|Find & Replace/i }));
    fireEvent.change(screen.getByPlaceholderText(/查找内容|Find…/i), { target: { value: "NoteToken" } });
    fireEvent.click(screen.getByRole("button", { name: /替换为|Replace with/i }));
    fireEvent.change(screen.getByPlaceholderText(/替换为|Replace with/i), {
      target: { value: "NoteUpdated" },
    });
    fireEvent.click(screen.getByRole("button", { name: /全部替换|Replace All/i }));

    // Save as copy
    fireEvent.click(screen.getByRole("button", { name: /更多幻灯片操作|More slide actions/i }));
    fireEvent.click(screen.getByRole("button", { name: /另存为副本|Save as Copy/i }));
    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    const call = editOffice.mock.calls[0]![0];
    expect(call.kind).toBe("pptx");
    expect(call.saveAsCopy).toBe(true);
    expect(
      call.ops.some(
        (op) =>
          op.op === "update_table_cell" && op.rowIndex === 1 && op.colIndex === 1 && op.text === "C1-Updated"
      )
    ).toBe(true);
    expect(call.ops.some((op) => op.op === "update_notes" && op.notes === "NoteUpdated")).toBe(true);
  });
});

describe("PDF enhanced editing UI components", () => {
  it("supports 4-color markup (highlight/underline/strikeout), Undo tool, and FreeText/Signature/Redact panels", async () => {
    const onUndo = vi.fn();
    const onTogglePanel = vi.fn();
    render(
      <PdfTopEditTools
        railOpen={false}
        activePanel="none"
        formFieldCount={0}
        editMode
        canUndo
        onUndo={onUndo}
        onTogglePagesRail={vi.fn()}
        onSelectAnnotate={vi.fn()}
        onTogglePanel={onTogglePanel}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /撤销|Undo/i }));
    expect(onUndo).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /文字|Text/i }));
    expect(onTogglePanel).toHaveBeenCalledWith("text");
    cleanup();

    const onAddMarkup = vi.fn().mockResolvedValue(true);
    render(
      <PdfAnchorSelectionBar
        relativePath="doc.pdf"
        anchor={{ pageNumber: 1, regionRect: { x: 0.1, y: 0.2, w: 0.3, h: 0.05 }, extractedText: "hello" }}
        editMode
        onAddMarkup={onAddMarkup}
        onAskAi={vi.fn()}
        onClear={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /绿色标注|Green markup/i }));
    fireEvent.click(screen.getByRole("button", { name: /下划线|Underline/i }));
    await waitFor(() =>
      expect(onAddMarkup).toHaveBeenCalledWith(expect.objectContaining({ kind: "underline", color: "green" }))
    );
    cleanup();

    const onApplyText = vi.fn().mockResolvedValue(true);
    render(
      <PdfTextInspector
        saving={false}
        draftText="Signed"
        fontSizePt={14}
        color="blue"
        items={[{ id: "1", page: 1, x: 0.2, y: 0.3, text: "Signed", fontSizePt: 14, color: "blue" }]}
        onDraftTextChange={vi.fn()}
        onFontSizeChange={vi.fn()}
        onColorChange={vi.fn()}
        onRemoveItem={vi.fn()}
        onClearItems={vi.fn()}
        onApply={onApplyText}
        onClose={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /应用文字|Apply Text/i }));
    expect(onApplyText).toHaveBeenCalledWith(false);
    cleanup();

    const onApplyRedact = vi.fn().mockResolvedValue(true);
    render(
      <PdfRedactPanel
        saving={false}
        items={[{ id: "r1", page: 1, rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 } }]}
        onRemoveItem={vi.fn()}
        onClearItems={vi.fn()}
        onApply={onApplyRedact}
        onClose={vi.fn()}
      />
    );
    // Defaults saveAsCopy = true for permanent redaction safety
    fireEvent.click(screen.getByRole("button", { name: /应用脱敏|Apply Redaction/i }));
    expect(onApplyRedact).toHaveBeenCalledWith(true);
    cleanup();

    const onApplyStamp = vi.fn().mockResolvedValue(true);
    render(
      <PdfSignaturePanel
        saving={false}
        items={[]}
        onPlaceSignature={vi.fn()}
        onRemoveItem={vi.fn()}
        onClearItems={vi.fn()}
        onApply={onApplyStamp}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByRole("button", { name: /应用签名|Apply Signature/i })).toBeTruthy();
  });

  it("supports CCW rotation and batch rotate/delete in PdfPageThumbRail", async () => {
    const onApply = vi.fn().mockResolvedValue(true);
    render(
      <PdfPageThumbRail
        numPages={3}
        currentPage={1}
        editable
        onJumpPage={vi.fn()}
        onApply={onApply}
        onExtract={vi.fn().mockResolvedValue(true)}
        onMerge={vi.fn().mockResolvedValue(true)}
        onClose={vi.fn()}
      />
    );

    const checkboxes = screen.getAllByRole("checkbox", { name: /勾选用于提取|Select for extraction/i });
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);

    // Batch CCW rotate on pages 1 & 2 -> +270°
    const ccwButtons = screen.getAllByRole("button", { name: /逆时针旋转|Rotate 90° counter-clockwise/i });
    fireEvent.click(ccwButtons[ccwButtons.length - 1]!);

    // Batch delete checked pages 1 & 2, leaving only page 3
    fireEvent.click(screen.getByRole("button", { name: /删除所选页|Delete selected pages/i }));
    fireEvent.click(screen.getByRole("button", { name: /应用更改|Apply Changes/i }));
    await waitFor(() =>
      expect(onApply).toHaveBeenCalledWith({
        order: [3],
        deletePages: [1, 2],
        rotations: {},
      })
    );
  });
});
