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

describe("Excel (.xlsx) lightweight editing UI", () => {
  const sampleSheet: SpreadsheetPreviewData = {
    truncated: false,
    sheets: [
      {
        name: "预算表",
        rows: [
          ["项目", "金额", "备注"],
          ["许可费", "100", "首年"],
          ["合计", "=SUM(B2:B2)", "汇总"],
        ],
        totalRows: 3,
        totalCols: 3,
      },
    ],
  };

  it("supports inline cell edit, formula bar, row insert, sheet add/rename, undo/redo, and in-place save", async () => {
    const editOffice = installMockVeloomEditOffice();
    const onReloadFromDisk = vi.fn().mockResolvedValue(true);

    render(
      <SpreadsheetPreview
        relativePath="budget/plan.xlsx"
        fileName="plan.xlsx"
        data={sampleSheet}
        filePath="/proj/budget/plan.xlsx"
        projectRoot="/proj"
        onReloadFromDisk={onReloadFromDisk}
        onRangeSelected={vi.fn()}
        onAskAiForRange={vi.fn()}
      />
    );

    // Enter edit mode
    fireEvent.click(screen.getByRole("button", { name: /编辑|Edit/i }));

    // Edit cell B2 via double click inline input
    const b2Cell = screen.getByText("100");
    fireEvent.mouseDown(b2Cell, { button: 0 });
    fireEvent.doubleClick(b2Cell);
    const inlineInput = b2Cell.querySelector("input");
    expect(inlineInput).toBeTruthy();
    fireEvent.change(inlineInput!, { target: { value: "250" } });
    fireEvent.keyDown(inlineInput!, { key: "Enter" });

    // Local preview immediately shows 250
    expect(screen.getByText("250")).toBeTruthy();

    // Insert row
    fireEvent.click(screen.getByRole("button", { name: /插入行|Insert Row/i }));

    // Undo then redo
    fireEvent.click(screen.getByRole("button", { name: /撤销|Undo/i }));
    fireEvent.click(screen.getByRole("button", { name: /重做|Redo/i }));

    // Add sheet via bottom sheet tab bar inline input (submit with Enter)
    fireEvent.click(screen.getByRole("button", { name: /新建表|Add Sheet/i }));
    const sheetInput = screen.getByPlaceholderText(/输入工作表名称|Enter sheet name/i);
    fireEvent.change(sheetInput, { target: { value: "明细" } });
    fireEvent.submit(sheetInput.closest("form")!);

    // Rename newly added sheet via double-click on bottom sheet tab
    fireEvent.doubleClick(screen.getByRole("tab", { name: "明细" }));
    const renameInput = screen.getByPlaceholderText(/输入工作表名称|Enter sheet name/i);
    fireEvent.change(renameInput, { target: { value: "费用明细" } });
    fireEvent.submit(renameInput.closest("form")!);

    // Save
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/i }));

    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    const payload = editOffice.mock.calls[0]![0];
    expect(payload.kind).toBe("xlsx");
    expect(payload.filePath).toBe("/proj/budget/plan.xlsx");
    expect(payload.ops).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ op: "set_cell", sheet: "预算表", cell: "B2", value: 250 }),
        expect.objectContaining({ op: "insert_rows", sheet: "预算表", count: 1 }),
        expect.objectContaining({ op: "add_sheet", name: "明细" }),
        expect.objectContaining({ op: "rename_sheet", from: "明细", to: "费用明细" }),
      ])
    );
    expect(onReloadFromDisk).toHaveBeenCalledTimes(1);
  });

  it("enables edit mode for .csv while keeping .xls read-only", () => {
    installMockVeloomEditOffice();
    const base = {
      data: sampleSheet,
      projectRoot: "/proj",
      onRangeSelected: vi.fn(),
      onAskAiForRange: vi.fn(),
    };
    render(
      <SpreadsheetPreview relativePath="data.csv" fileName="data.csv" filePath="/proj/data.csv" {...base} />
    );
    expect(screen.getByRole("button", { name: /^编辑$|^Edit$/i })).toBeTruthy();
    cleanup();
    render(
      <SpreadsheetPreview relativePath="old.xls" fileName="old.xls" filePath="/proj/old.xls" {...base} />
    );
    expect(screen.queryByRole("button", { name: /^编辑$|^Edit$/i })).toBeNull();
  });
});

describe("Word (.docx) lightweight editing UI", () => {
  const sampleWord: OfficePreviewData = {
    kind: "word",
    wordBlocks: [
      { id: "wb-1", index: 1, type: "heading", level: 1, text: "项目方案" },
      { id: "wb-2", index: 2, type: "paragraph", text: "第一段内容" },
      {
        id: "wb-3",
        index: 3,
        type: "table",
        text: "模块 | 负责人\n权限 | 张三",
        rows: [
          ["模块", "负责人"],
          ["权限", "张三"],
        ],
      },
    ],
  };

  it("edits paragraph text, promotes heading level, updates table cell, inserts paragraph, and saves", async () => {
    const editOffice = installMockVeloomEditOffice();
    const onReloadFromDisk = vi.fn().mockResolvedValue(true);

    render(
      <OfficeDocPreview
        relativePath="docs/spec.docx"
        fileName="spec.docx"
        filePath="/proj/docs/spec.docx"
        projectRoot="/proj"
        onReloadFromDisk={onReloadFromDisk}
        data={sampleWord}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /编辑|Edit/i }));

    // Modify paragraph text
    const paraArea = screen.getByDisplayValue("第一段内容");
    fireEvent.change(paraArea, { target: { value: "更新后的第一段" } });

    // Promote paragraph to H2 via Markdown-aligned top style menu
    fireEvent.focus(paraArea);
    fireEvent.click(screen.getByRole("button", { name: /段落样式|Paragraph style/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /标题 2|H2/i }));

    // Edit table cell
    const cellInput = screen.getByDisplayValue("张三");
    fireEvent.change(cellInput, { target: { value: "李四" } });

    // Add trailing paragraph
    fireEvent.click(screen.getByRole("button", { name: /添加段落|Add Paragraph/i }));
    const emptyAreas = screen.getAllByPlaceholderText(/输入段落内容|Enter paragraph text/i);
    fireEvent.change(emptyAreas[emptyAreas.length - 1]!, { target: { value: "新增尾段" } });

    // Save
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/i }));

    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    const payload = editOffice.mock.calls[0]![0];
    expect(payload.kind).toBe("docx");
    expect(payload.ops).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          op: "replace_block_text",
          matchText: "第一段内容",
          newText: "更新后的第一段",
          headingLevel: 2,
        }),
        expect.objectContaining({
          op: "append_paragraph",
          text: "新增尾段",
        }),
        expect.objectContaining({
          op: "update_table_cell",
          tableIndex: 0,
          rowIndex: 1,
          colIndex: 1,
          text: "李四",
        }),
      ])
    );
    expect(onReloadFromDisk).toHaveBeenCalledTimes(1);
  });

  it("R1-P0-04: stays in edit mode, displays warning, and preserves draft on partial save or warnings", async () => {
    const editOffice = installMockVeloomEditOffice(async () => ({
      ok: true,
      appliedOps: 1,
      warnings: ["Anchor not matched for paragraph 2"],
    }));
    const onReloadFromDisk = vi.fn().mockResolvedValue(true);

    render(
      <OfficeDocPreview
        relativePath="docs/spec.docx"
        fileName="spec.docx"
        filePath="/proj/docs/spec.docx"
        projectRoot="/proj"
        onReloadFromDisk={onReloadFromDisk}
        data={sampleWord}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /编辑|Edit/i }));
    fireEvent.change(screen.getByDisplayValue("第一段内容"), { target: { value: "保留的未落盘草稿" } });
    fireEvent.change(screen.getByDisplayValue("张三"), { target: { value: "王五" } });
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/i }));

    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Anchor not matched for paragraph 2");
    expect(onReloadFromDisk).not.toHaveBeenCalled();
    // Draft text and edit mode remain intact
    expect(screen.getByDisplayValue("保留的未落盘草稿")).toBeTruthy();
    expect(screen.getByDisplayValue("王五")).toBeTruthy();
  });
});

describe("PowerPoint (.pptx) lightweight editing UI", () => {
  const samplePpt: OfficePreviewData = {
    kind: "ppt",
    aspectRatio: 16 / 9,
    pptSlides: [
      {
        slideNumber: 1,
        title: "封面标题",
        notes: "第一页备注",
        blocks: [
          { id: "s1-b1", kind: "title", text: "封面标题" },
          { id: "s1-b2", kind: "text", text: "副标题说明" },
        ],
      },
      {
        slideNumber: 2,
        title: "第二页",
        notes: "",
        blocks: [{ id: "s2-b1", kind: "title", text: "第二页" }],
      },
    ],
  };

  it("edits slide text and notes, duplicates and reorders slides, adds slide, and saves exact ops", async () => {
    const editOffice = installMockVeloomEditOffice();
    const onReloadFromDisk = vi.fn().mockResolvedValue(true);

    render(
      <OfficeDocPreview
        relativePath="decks/pitch.pptx"
        fileName="pitch.pptx"
        filePath="/proj/decks/pitch.pptx"
        projectRoot="/proj"
        onReloadFromDisk={onReloadFromDisk}
        data={samplePpt}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /编辑|Edit/i }));

    // Edit title text and notes on slide 1
    fireEvent.change(screen.getByDisplayValue("封面标题"), { target: { value: "新封面标题" } });
    fireEvent.change(screen.getByDisplayValue("第一页备注"), { target: { value: "更新后的备注" } });

    // Duplicate slide 1 -> now on slide 2; move it later -> slide 3 via left rail hover op
    fireEvent.click(screen.getByRole("button", { name: /^(复制页|Duplicate)$/i }));
    fireEvent.click(screen.getByRole("button", { name: /后移 #2|Move Later #2/i }));

    // Add a new slide after slide 3 via top EditorToolStrip
    fireEvent.click(screen.getAllByRole("button", { name: /新增页|Add Slide/i })[0]!);

    // Save
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/i }));

    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    const payload = editOffice.mock.calls[0]![0];
    expect(payload.kind).toBe("pptx");
    expect(payload.ops).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          op: "update_shape_text",
          slideNumber: 1,
          matchText: "封面标题",
          newText: "新封面标题",
        }),
        expect.objectContaining({
          op: "update_notes",
          slideNumber: 1,
          notes: "更新后的备注",
        }),
        expect.objectContaining({ op: "duplicate_slide", slideNumber: 1 }),
        expect.objectContaining({ op: "move_slide", fromSlide: 2, toSlide: 3 }),
        expect.objectContaining({ op: "add_slide", afterSlide: 3 }),
      ])
    );
    expect(onReloadFromDisk).toHaveBeenCalledTimes(1);
  });

  it("R1-P0-03: merges edited title, multi-line bullets, and speaker notes directly into add_slide op", async () => {
    const editOffice = installMockVeloomEditOffice();
    const onReloadFromDisk = vi.fn().mockResolvedValue(true);

    render(
      <OfficeDocPreview
        relativePath="decks/pitch.pptx"
        fileName="pitch.pptx"
        filePath="/proj/decks/pitch.pptx"
        projectRoot="/proj"
        onReloadFromDisk={onReloadFromDisk}
        data={samplePpt}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /编辑|Edit/i }));
    fireEvent.click(screen.getAllByRole("button", { name: /新增页|Add Slide/i })[0]!);

    // Edit newly added slide's title, body (multi-line), and speaker notes
    const textareas = screen.getAllByRole("textbox");
    fireEvent.change(textareas[0]!, { target: { value: "新增汇报页" } });
    fireEvent.change(textareas[1]!, { target: { value: "第一条核心结论\n第二条行动计划" } });
    fireEvent.change(textareas[2]!, { target: { value: "新增页演讲备注" } });

    fireEvent.click(screen.getByRole("button", { name: /保存|Save/i }));

    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    const payload = editOffice.mock.calls[0]![0];
    expect(payload.kind).toBe("pptx");
    expect(payload.ops).toEqual([
      {
        op: "add_slide",
        afterSlide: 1,
        title: "新增汇报页",
        bullets: ["第一条核心结论", "第二条行动计划"],
        notes: "新增页演讲备注",
      },
    ]);
    expect(onReloadFromDisk).toHaveBeenCalledTimes(1);
  });

  it("R1-P0-04: preserves PPT edit mode and draft when backend returns appliedOps=0 or warnings", async () => {
    const editOffice = installMockVeloomEditOffice(async () => ({
      ok: false,
      appliedOps: 0,
      warnings: ["Slide shape anchor not found"],
      error: "Slide shape anchor not found",
    }));
    const onReloadFromDisk = vi.fn().mockResolvedValue(true);

    render(
      <OfficeDocPreview
        relativePath="decks/pitch.pptx"
        fileName="pitch.pptx"
        filePath="/proj/decks/pitch.pptx"
        projectRoot="/proj"
        onReloadFromDisk={onReloadFromDisk}
        data={samplePpt}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /编辑|Edit/i }));
    fireEvent.change(screen.getByDisplayValue("封面标题"), { target: { value: "重要草稿标题" } });
    fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/i }));

    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Slide shape anchor not found");
    expect(onReloadFromDisk).not.toHaveBeenCalled();
    // Editor stays mounted and user's edited draft is intact
    expect(screen.getByDisplayValue("重要草稿标题")).toBeTruthy();
  });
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
