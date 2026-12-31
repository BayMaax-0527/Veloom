import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  OfficePreviewData,
  OfficeWorkbenchEditInput,
  OfficeWorkbenchEditResult,
  SpreadsheetPreviewData,
} from "../../../shared/src/Types.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import {
  createSpreadsheetEditHistory,
  pushXlsxEditOp,
  validateExcelSheetName,
} from "./SpreadsheetEditHelpers.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";
import { buildInitialWordDraft, compileWordDraftOps, nextWordDraftUid } from "./WordEditHelpers.js";

function installMockVeloomEditOffice(
  impl?: (input: OfficeWorkbenchEditInput) => Promise<OfficeWorkbenchEditResult>
) {
  const editOffice = vi.fn(
    impl ??
      (async (input: OfficeWorkbenchEditInput): Promise<OfficeWorkbenchEditResult> => ({
        ok: true,
        appliedOps: input.ops.length,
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

describe("Batch 2 Office Lightweight Editor UI Regressions (8 P1s)", () => {
  const emptyCellSheet: SpreadsheetPreviewData = {
    truncated: false,
    sheets: [
      {
        name: "Sheet1",
        rows: [
          ["", "", "已有值"],
          ["行2A", "100", "行2C"],
        ],
        totalRows: 2,
        totalCols: 3,
      },
    ],
  };

  function renderSheet(
    overrides: Partial<React.ComponentProps<typeof SpreadsheetPreview>> = {},
    withConfirmHost = false
  ) {
    const ui = (
      <SpreadsheetPreview
        relativePath="budget/test.xlsx"
        fileName="test.xlsx"
        data={emptyCellSheet}
        filePath="/proj/budget/test.xlsx"
        projectRoot="/proj"
        onRangeSelected={vi.fn()}
        onAskAiForRange={vi.fn()}
        {...overrides}
      />
    );
    return render(
      withConfirmHost ? (
        <>
          <ConfirmDialogHost />
          {ui}
        </>
      ) : (
        ui
      )
    );
  }

  function renderOffice(
    data: OfficePreviewData,
    overrides: Partial<React.ComponentProps<typeof OfficeDocPreview>> = {},
    opts: { strict?: boolean; withConfirmHost?: boolean } = {}
  ) {
    const ext = data.kind === "ppt" ? "pptx" : "docx";
    const el = (
      <OfficeDocPreview
        relativePath={`docs/test.${ext}`}
        fileName={`test.${ext}`}
        filePath={`/proj/docs/test.${ext}`}
        projectRoot="/proj"
        data={data}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
        {...overrides}
      />
    );
    const wrapped = opts.withConfirmHost ? (
      <>
        <ConfirmDialogHost />
        {el}
      </>
    ) : (
      el
    );
    return render(opts.strict ? <React.StrictMode>{wrapped}</React.StrictMode> : wrapped);
  }

  it("keeps display formatting out of drafts and round-trips numbers through sort, edit and paste", async () => {
    const editOffice = installMockVeloomEditOffice();
    const { container } = renderSheet({
      data: {
        truncated: false,
        sheets: [
          {
            name: "Amounts",
            rows: [
              ["Amount", "Rate", "Code"],
              ["1,234.50", "15%", "15%"],
              ["99.00", "10%", "Ref"],
            ],
            numericRows: [
              [null, null, null],
              [1234.501, 0.15, null],
              [99, 0.1, null],
            ],
            totalRows: 3,
            totalCols: 3,
          },
        ],
      },
    });
    fireEvent.click(container.querySelector(".sheet-col-sort-btn")!);
    const cell = (r: number, c: number) =>
      container.querySelector(`td[data-disp-row="${r}"][data-col="${c}"]`)!;
    expect(cell(1, 0).textContent).toBe("99.00");
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    expect(cell(1, 0).textContent).toBe("1,234.50");
    fireEvent.mouseDown(cell(1, 0), { button: 0 });
    fireEvent.doubleClick(cell(1, 0));
    const input = cell(1, 0).querySelector("input")!;
    expect(input.value).toBe("1234.501");
    fireEvent.change(input, { target: { value: "2,234.50" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.mouseDown(cell(1, 1), { button: 0 });
    const bar = screen.getByRole("textbox", { name: /单元格编辑栏|Formula bar/i }) as HTMLInputElement;
    expect(bar.value).toBe("0.15");
    fireEvent.change(bar, { target: { value: "25%" } });
    fireEvent.keyDown(bar, { key: "Enter" });
    fireEvent.mouseDown(cell(2, 0), { button: 0 });
    fireEvent.paste(container.querySelector(".sheet-wrap")!, {
      clipboardData: { getData: () => "7,500.00\t30%\t30%" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/i }));
    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    expect(editOffice.mock.calls[0]![0].ops).toEqual([
      expect.objectContaining({ cell: "A2", value: 2234.5 }),
      expect.objectContaining({ cell: "B2", value: 0.25 }),
      expect.objectContaining({ cell: "A3", value: 7500 }),
      expect.objectContaining({ cell: "B3", value: 0.3 }),
      expect.objectContaining({ cell: "C3", value: "30%" }),
    ]);
  });

  it("keeps raw numbers aligned during row and column edits without changing the original view", () => {
    const view = {
      name: "Amounts",
      rows: [["12%", "1,200"]],
      numericRows: [[0.12, 1200]],
      totalRows: 1,
      totalCols: 2,
      rowOffset: 10,
      columnOffset: 2,
    };
    let h = createSpreadsheetEditHistory({ truncated: true, sheets: [view] });
    h = pushXlsxEditOp(h, { op: "insert_rows", sheet: "Amounts", beforeRow: 11 });
    h = pushXlsxEditOp(h, { op: "insert_cols", sheet: "Amounts", beforeCol: 3 });
    expect(h.current.data.sheets[0]?.numericRows?.[1]).toEqual([null, 0.12, 1200]);
    h = pushXlsxEditOp(h, { op: "set_cell", sheet: "Amounts", cell: "D12", value: "Ref" });
    h = pushXlsxEditOp(h, { op: "delete_rows", sheet: "Amounts", startRow: 11 });
    h = pushXlsxEditOp(h, { op: "delete_cols", sheet: "Amounts", startCol: 3 });
    expect(h.current.data.sheets[0]?.numericRows).toEqual([[null, 1200]]);
    h = pushXlsxEditOp(h, { op: "set_cell", sheet: "Amounts", cell: "D14", value: 25 });
    h = pushXlsxEditOp(h, { op: "insert_cols", sheet: "Amounts", beforeCol: 3 });
    expect(h.current.data.sheets[0]?.numericRows?.[3]).toEqual([null, null, 25]);
    expect(view.numericRows).toEqual([[0.12, 1200]]);
  });

  it("R1-P1-10: undoing back to clean state preserves Redo stack in Excel editor", async () => {
    const editOffice = installMockVeloomEditOffice();
    renderSheet();
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    const b2 = screen.getByText("100");
    fireEvent.mouseDown(b2, { button: 0 });
    fireEvent.doubleClick(b2);
    const input = b2.querySelector("input")!;
    fireEvent.change(input, { target: { value: "999" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("999")).toBeTruthy();

    // Undo back to clean state (ops.length === 0) must keep Redo enabled
    const undoBtn = screen.getByRole("button", { name: /撤销|Undo/i });
    const redoBtn = screen.getByRole("button", { name: /重做|Redo/i });
    fireEvent.click(undoBtn);
    expect(screen.getByText("100")).toBeTruthy();
    expect(redoBtn.hasAttribute("disabled")).toBe(false);

    fireEvent.click(redoBtn);
    expect(screen.getByText("999")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/i }));
    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    expect(editOffice.mock.calls[0]![0].ops).toEqual([
      expect.objectContaining({ op: "set_cell", sheet: "Sheet1", cell: "B2", value: 999 }),
    ]);
  });

  it("R1-P1-11: commits formula bar draft to original cell on cell/header click without leaking to next empty cell", async () => {
    const editOffice = installMockVeloomEditOffice();
    const { container } = renderSheet();
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    const formulaInput = screen.getByRole("textbox", { name: /单元格编辑栏|Formula bar/i });

    // A1 is empty -> type "Alpha" in formula bar, then mouseDown empty B1
    fireEvent.focus(formulaInput);
    fireEvent.change(formulaInput, { target: { value: "Alpha" } });
    const b1Cell = container.querySelector('td[data-disp-row="0"][data-col="1"]')!;
    fireEvent.mouseDown(b1Cell, { button: 0 });

    const a1Cell = container.querySelector('td[data-disp-row="0"][data-col="0"]')!;
    expect(a1Cell.textContent).toBe("Alpha");
    expect(b1Cell.textContent).toBe("");
    expect((formulaInput as HTMLInputElement).value).toBe("");

    // Pressing Enter on untouched B1 must NOT leak "Alpha" into B1
    fireEvent.keyDown(formulaInput, { key: "Enter" });
    expect(b1Cell.textContent).toBe("");

    // Select B1, type "Beta" in formula bar, then mouseDown row header 2
    fireEvent.mouseDown(b1Cell, { button: 0 });
    fireEvent.change(formulaInput, { target: { value: "Beta" } });
    fireEvent.mouseDown(container.querySelector('td[data-row-head="1"]')!, { button: 0 });
    expect(b1Cell.textContent).toBe("Beta");
    expect((formulaInput as HTMLInputElement).value).toBe("行2A");

    fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/i }));
    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    expect(editOffice.mock.calls[0]![0].ops).toEqual([
      expect.objectContaining({ op: "set_cell", sheet: "Sheet1", cell: "A1", value: "Alpha" }),
      expect.objectContaining({ op: "set_cell", sheet: "Sheet1", cell: "B1", value: "Beta" }),
    ]);
  });

  it("R1-P1-12: preserves undo stack and coalescing under React.StrictMode for Word and PPT editors", () => {
    installMockVeloomEditOffice();
    const { unmount } = renderOffice(
      {
        kind: "word",
        wordBlocks: [
          { id: "w1", index: 1, type: "paragraph", text: "初始段落" },
          { id: "w2", index: 2, type: "table", text: "A | B", rows: [["A", "B"]] },
        ],
      },
      {},
      { strict: true }
    );
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    fireEvent.change(screen.getByDisplayValue("初始段落"), { target: { value: "严格模式一" } });
    fireEvent.change(screen.getByDisplayValue("严格模式一"), { target: { value: "严格模式二" } });
    const undoBtn = screen.getByRole("button", { name: /撤销|Undo/i });
    expect(undoBtn.hasAttribute("disabled")).toBe(false);
    fireEvent.click(undoBtn);
    expect(screen.getByDisplayValue("初始段落")).toBeTruthy();
    fireEvent.change(screen.getByDisplayValue("B"), { target: { value: "B2" } });
    fireEvent.click(screen.getByRole("button", { name: /撤销|Undo/i }));
    expect(screen.getByDisplayValue("B")).toBeTruthy();
    unmount();

    renderOffice(
      {
        kind: "ppt",
        aspectRatio: 16 / 9,
        pptSlides: [
          {
            slideNumber: 1,
            title: "原标题",
            notes: "原备注",
            blocks: [{ id: "b1", kind: "title", text: "原标题" }],
          },
        ],
      },
      {},
      { strict: true }
    );
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    fireEvent.change(screen.getByDisplayValue("原标题"), { target: { value: "改标题1" } });
    fireEvent.change(screen.getByDisplayValue("改标题1"), { target: { value: "改标题2" } });
    fireEvent.change(screen.getByDisplayValue("原备注"), { target: { value: "改备注" } });
    const pptUndo = screen.getByRole("button", { name: /撤销|Undo/i });
    expect(pptUndo.hasAttribute("disabled")).toBe(false);
    fireEvent.click(pptUndo);
    expect(screen.getByDisplayValue("原备注")).toBeTruthy();
    expect(screen.getByDisplayValue("改标题2")).toBeTruthy();
    fireEvent.click(pptUndo);
    expect(screen.getByDisplayValue("原标题")).toBeTruthy();
  });

  it("R1-P1-13: propagates onDirtyChange across Office editors and prevents external refresh from wiping active drafts", async () => {
    installMockVeloomEditOffice();
    const sheetDirty = vi.fn();
    const { unmount: unmountSheet } = renderSheet({ onDirtyChange: sheetDirty });
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    const formulaInput = screen.getByRole("textbox", { name: /单元格编辑栏|Formula bar/i });
    fireEvent.change(formulaInput, { target: { value: "DirtyVal" } });
    expect(sheetDirty).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/i }));
    await waitFor(() => expect(sheetDirty).toHaveBeenLastCalledWith(false));
    fireEvent.change(formulaInput, { target: { value: "DirtyAgain" } });
    expect(sheetDirty).toHaveBeenLastCalledWith(true);
    unmountSheet();
    expect(sheetDirty).toHaveBeenLastCalledWith(false);

    const wordDirty = vi.fn();
    const { rerender: rerenderWord, unmount: unmountWord } = renderOffice(
      { kind: "word", wordBlocks: [{ id: "wb-1", index: 1, type: "paragraph", text: "原文" }] },
      { onDirtyChange: wordDirty }
    );
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    fireEvent.change(screen.getByDisplayValue("原文"), { target: { value: "未保存草稿" } });
    expect(wordDirty).toHaveBeenLastCalledWith(true);
    rerenderWord(
      <OfficeDocPreview
        relativePath="docs/test.docx"
        fileName="test.docx"
        filePath="/proj/docs/test.docx"
        projectRoot="/proj"
        data={{
          kind: "word",
          pdfBase64: "JVBERi0xLjQK",
          wordBlocks: [{ id: "wb-1", index: 1, type: "paragraph", text: "磁盘刷新文本" }],
        }}
        onDirtyChange={wordDirty}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );
    expect(screen.getByDisplayValue("未保存草稿")).toBeTruthy();
    unmountWord();
    expect(wordDirty).toHaveBeenLastCalledWith(false);

    const pptDirty = vi.fn();
    const { rerender: rerenderPpt, unmount: unmountPpt } = renderOffice(
      {
        kind: "ppt",
        aspectRatio: 16 / 9,
        pptSlides: [
          { slideNumber: 1, title: "旧页", notes: "", blocks: [{ id: "p1", kind: "title", text: "旧页" }] },
        ],
      },
      { onDirtyChange: pptDirty }
    );
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    fireEvent.change(screen.getByDisplayValue("旧页"), { target: { value: "PPT未保存标题" } });
    expect(pptDirty).toHaveBeenLastCalledWith(true);
    rerenderPpt(
      <OfficeDocPreview
        relativePath="docs/test.pptx"
        fileName="test.pptx"
        filePath="/proj/docs/test.pptx"
        projectRoot="/proj"
        data={{
          kind: "ppt",
          aspectRatio: 16 / 9,
          pptSlides: [
            {
              slideNumber: 1,
              title: "外部刷新页",
              notes: "",
              blocks: [{ id: "p1", kind: "title", text: "外部刷新页" }],
            },
          ],
        }}
        onDirtyChange={pptDirty}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );
    expect(screen.getByDisplayValue("PPT未保存标题")).toBeTruthy();
    unmountPpt();
    expect(pptDirty).toHaveBeenLastCalledWith(false);
  });

  it("R1-P1-14: WordEditHelpers anchors inserts after/between tables, handles atStart after first-para deletion, and keeps occurrences safe", () => {
    const h1 = buildInitialWordDraft([
      { id: "p0", index: 1, type: "paragraph", text: "Dup" },
      { id: "t0", index: 2, type: "table", text: "A", rows: [["A"]] },
      { id: "p1", index: 3, type: "paragraph", text: "Dup" },
    ]);
    h1.current.blocks[0]!.text = "Top";
    h1.current.blocks[2]!.text = "Bottom";
    h1.current.blocks.splice(2, 0, {
      uid: nextWordDraftUid(),
      type: "paragraph",
      level: 0,
      text: "Dup",
      origin: { kind: "inserted" },
    });
    expect(compileWordDraftOps(h1.current)).toEqual([
      { op: "replace_block_text", matchText: "Dup", occurrence: 1, newText: "Bottom" },
      { op: "insert_paragraph_after", afterTableIndex: 0, text: "Dup" },
      { op: "replace_block_text", matchText: "Dup", occurrence: 0, newText: "Top" },
    ]);

    const h2 = buildInitialWordDraft([
      { id: "t0", index: 1, type: "table", text: "T0", rows: [["T0"]] },
      { id: "t1", index: 2, type: "table", text: "T1", rows: [["T1"]] },
    ]);
    h2.current.blocks.splice(
      1,
      0,
      {
        uid: nextWordDraftUid(),
        type: "paragraph",
        level: 0,
        text: "Between 1",
        origin: { kind: "inserted" },
      },
      { uid: nextWordDraftUid(), type: "heading", level: 2, text: "Between 2", origin: { kind: "inserted" } }
    );
    expect(compileWordDraftOps(h2.current)).toEqual([
      { op: "insert_paragraph_after", afterTableIndex: 0, text: "Between 2", headingLevel: 2 },
      { op: "insert_paragraph_after", afterTableIndex: 0, text: "Between 1" },
    ]);

    const h3 = buildInitialWordDraft([
      { id: "p0", index: 1, type: "paragraph", text: "First" },
      { id: "p1", index: 2, type: "paragraph", text: "Second" },
    ]);
    const removed = h3.current.blocks.shift()!;
    if (removed.origin.kind === "para") {
      h3.current.deletedOrigins.push({
        origText: removed.origin.origText,
        origOccurrence: removed.origin.origOccurrence,
        orderIndex: removed.origin.orderIndex,
      });
    }
    h3.current.blocks.unshift({
      uid: nextWordDraftUid(),
      type: "paragraph",
      level: 1,
      text: "New Top",
      origin: { kind: "inserted" },
    });
    expect(compileWordDraftOps(h3.current)).toEqual([
      { op: "delete_paragraph", matchText: "First", occurrence: 0 },
      { op: "insert_paragraph_after", atStart: true, text: "New Top", headingLevel: 1 },
    ]);

    const h4 = buildInitialWordDraft([{ id: "t0", index: 1, type: "table", text: "T0", rows: [["T0"]] }]);
    h4.current.blocks.push({
      uid: nextWordDraftUid(),
      type: "paragraph",
      level: 0,
      text: "Trailing",
      origin: { kind: "inserted" },
    });
    expect(compileWordDraftOps(h4.current)).toEqual([{ op: "append_paragraph", text: "Trailing" }]);
  });

  it("R1-P1-15: validates Excel sheet names strictly and remaps dirtyCells on rename/insert/delete rows", () => {
    installMockVeloomEditOffice();
    for (const bad of ["Q1/Q2", "a:b", "a\\b", "a?b", "a*b", "a[1]", "a]b"]) {
      expect(validateExcelSheetName(bad, ["Sheet1"]).error).toBe("invalid_chars");
    }
    expect(validateExcelSheetName("'Quote", ["Sheet1"]).error).toBe("edge_quote");
    expect(validateExcelSheetName("Quote'", ["Sheet1"]).error).toBe("edge_quote");
    expect(validateExcelSheetName("History", ["Sheet1"]).error).toBe("reserved_history");
    expect(validateExcelSheetName("sheet1", ["Sheet1"]).error).toBe("exists");
    expect(validateExcelSheetName("A".repeat(32), ["Sheet1"]).error).toBe("too_long");
    expect(validateExcelSheetName("sheet1", ["Sheet1"], "Sheet1").ok).toBe(true);
    expect(validateExcelSheetName("Q1!Sales", ["Sheet1"]).ok).toBe(true);

    let hist = createSpreadsheetEditHistory({
      truncated: false,
      sheets: [
        {
          name: "Q1!Sales",
          rows: [
            ["A1", "B1"],
            ["A2", "B2"],
            ["A3", "B3"],
            ["A4", "B4"],
          ],
          totalRows: 4,
          totalCols: 2,
        },
      ],
    });
    hist = pushXlsxEditOp(hist, { op: "set_cell", sheet: "Q1!Sales", cell: "B3", value: 42 });
    expect(hist.current.dirtyCells).toEqual(["Q1!Sales!B3"]);
    hist = pushXlsxEditOp(hist, { op: "insert_rows", sheet: "Q1!Sales", beforeRow: 2, count: 2 });
    expect(hist.current.dirtyCells).toEqual(["Q1!Sales!B5"]);
    hist = pushXlsxEditOp(hist, { op: "delete_rows", sheet: "Q1!Sales", startRow: 2, count: 1 });
    expect(hist.current.dirtyCells).toEqual(["Q1!Sales!B4"]);
    hist = pushXlsxEditOp(hist, { op: "rename_sheet", from: "Q1!Sales", to: "Revenue" });
    expect(hist.current.dirtyCells).toEqual(["Revenue!B4"]);
    hist = pushXlsxEditOp(hist, { op: "delete_rows", sheet: "Revenue", startRow: 4, count: 1 });
    expect(hist.current.dirtyCells).toEqual([]);

    renderSheet();
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    fireEvent.click(screen.getByRole("button", { name: /新建表|Add Sheet/i }));
    const sheetInput = screen.getByPlaceholderText(/输入工作表名称|Enter sheet name/i);
    for (const invalid of ["Q1/Q2", "sheet1", "History"]) {
      fireEvent.change(sheetInput, { target: { value: invalid } });
      fireEvent.submit(sheetInput.closest("form")!);
      expect(screen.getByRole("alert")).toBeTruthy();
    }
  });

  it("R1-P1-25: sets data-editing/data-dirty attributes and module editing/dirty classes on active Excel cells", () => {
    installMockVeloomEditOffice();
    const { container } = renderSheet();
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    const b2 = screen.getByText("100");
    fireEvent.mouseDown(b2, { button: 0 });
    fireEvent.doubleClick(b2);
    const editingTd = container.querySelector('td[data-editing="true"]')!;
    expect(editingTd).toBeTruthy();
    expect(editingTd.className).toContain(editStyles.cellEditing);
    // Avoid double blue border when inline editing an active selection cell
    expect(editingTd.className).not.toContain("sel-top");
    expect(editingTd.className).not.toContain("sel-bottom");
    expect(editingTd.className).not.toContain("sel-left");
    expect(editingTd.className).not.toContain("sel-right");
    const input = editingTd.querySelector("input")!;
    expect(input.className).toContain(editStyles.inlineCellEditor);
    fireEvent.change(input, { target: { value: "555" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const dirtyTd = container.querySelector('td[data-dirty="true"]')!;
    expect(dirtyTd.textContent).toBe("555");
    expect(dirtyTd.className).toContain(editStyles.cellDirty);
  });

  it("R4-P1-09: confirms before discarding unsaved edits on Cancel/Back and shows real statusbar state across Excel/Word/PPT", async () => {
    let resolvePendingSave!: (value: OfficeWorkbenchEditResult) => void;
    installMockVeloomEditOffice(
      () =>
        new Promise<OfficeWorkbenchEditResult>((resolve) => {
          resolvePendingSave = resolve;
        })
    );

    const onWordBack = vi.fn();
    const { unmount: unmountWord } = renderOffice(
      { kind: "word", wordBlocks: [{ id: "w1", index: 1, type: "paragraph", text: "原始文案" }] },
      { onBack: onWordBack },
      { withConfirmHost: true }
    );
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    fireEvent.change(screen.getByDisplayValue("原始文案"), { target: { value: "未保存修改" } });
    expect(document.querySelector(".vl-viewer-statusbar-right")?.textContent).toMatch(
      /1 项未保存|1 unsaved/i
    );

    fireEvent.click(screen.getByTitle(/放弃修改|Discard/i));
    fireEvent.click(await screen.findByRole("button", { name: /继续编辑|Keep Editing/i }));
    expect(screen.getByDisplayValue("未保存修改")).toBeTruthy();

    const backWord = screen.getByRole("button", { name: /返回文件列表|Back to files/i });
    fireEvent.click(backWord);
    fireEvent.click(await screen.findByRole("button", { name: /继续编辑|Keep Editing/i }));
    expect(onWordBack).not.toHaveBeenCalled();

    // Statusbar displays Saving... while IPC save is in flight
    fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/i }));
    expect(document.querySelector(".vl-viewer-statusbar-right")?.textContent).toMatch(/保存中|Saving/i);
    resolvePendingSave({ ok: true, appliedOps: 1 });
    await waitFor(() => expect(screen.queryByDisplayValue("未保存修改")).toBeNull());
    unmountWord();

    installMockVeloomEditOffice();
    const onPptBack = vi.fn();
    const { unmount: unmountPpt } = renderOffice(
      {
        kind: "ppt",
        aspectRatio: 16 / 9,
        pptSlides: [
          {
            slideNumber: 1,
            title: "幻灯片1",
            notes: "",
            blocks: [{ id: "s1", kind: "title", text: "幻灯片1" }],
          },
        ],
      },
      { onBack: onPptBack },
      { withConfirmHost: true }
    );
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    fireEvent.change(screen.getByDisplayValue("幻灯片1"), { target: { value: "未保存幻灯片" } });
    expect(document.querySelector(".vl-viewer-statusbar-right")?.textContent).toMatch(
      /1 项未保存|1 unsaved/i
    );

    fireEvent.click(screen.getByTitle(/放弃修改|Discard/i));
    fireEvent.click(await screen.findByRole("button", { name: /继续编辑|Keep Editing/i }));
    expect(screen.getByDisplayValue("未保存幻灯片")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /返回文件列表|Back to files/i }));
    const pptConfirm = await screen.findAllByRole("button", { name: /放弃修改|Discard/i });
    fireEvent.click(pptConfirm[pptConfirm.length - 1]!);
    await waitFor(() => expect(onPptBack).toHaveBeenCalledTimes(1));
    unmountPpt();

    const onXlsxBack = vi.fn();
    renderSheet({ onBack: onXlsxBack }, true);
    fireEvent.click(screen.getByRole("button", { name: /^编辑$|^Edit$/i }));
    fireEvent.change(screen.getByRole("textbox", { name: /单元格编辑栏|Formula bar/i }), {
      target: { value: "UnsavedCell" },
    });
    fireEvent.click(screen.getByTitle(/放弃修改|Discard/i));
    fireEvent.click(await screen.findByRole("button", { name: /继续编辑|Keep Editing/i }));
    expect(screen.getByRole("textbox", { name: /单元格编辑栏|Formula bar/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /返回文件列表|Back to files/i }));
    const xlsxConfirm = await screen.findAllByRole("button", { name: /放弃修改|Discard/i });
    fireEvent.click(xlsxConfirm[xlsxConfirm.length - 1]!);
    await waitFor(() => expect(onXlsxBack).toHaveBeenCalledTimes(1));
  });
});
