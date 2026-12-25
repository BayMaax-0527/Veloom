import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OfficePreviewData, SpreadsheetPreviewData } from "../../../shared/src/Types.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

function installMockVeloomEditOffice() {
  const editOffice = vi.fn().mockResolvedValue({ ok: true, appliedOps: 1 });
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

    // Add sheet via inline sheet-name bar
    fireEvent.click(screen.getByRole("button", { name: /新建表|Add Sheet/i }));
    const sheetInput = screen.getByPlaceholderText(/输入工作表名称|Enter sheet name/i);
    fireEvent.change(sheetInput, { target: { value: "明细" } });
    fireEvent.click(screen.getByRole("button", { name: /确定|Confirm/i }));

    // Rename newly added sheet
    fireEvent.click(screen.getByRole("button", { name: /重命名表|Rename Sheet/i }));
    const renameInput = screen.getByPlaceholderText(/输入工作表名称|Enter sheet name/i);
    fireEvent.change(renameInput, { target: { value: "费用明细" } });
    fireEvent.click(screen.getByRole("button", { name: /确定|Confirm/i }));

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

  it("hides xlsx edit mode button for .csv files", () => {
    installMockVeloomEditOffice();
    render(
      <SpreadsheetPreview
        relativePath="data.csv"
        fileName="data.csv"
        data={sampleSheet}
        filePath="/proj/data.csv"
        projectRoot="/proj"
        onRangeSelected={vi.fn()}
        onAskAiForRange={vi.fn()}
      />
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

    // Promote paragraph to H2
    const h2Buttons = screen.getAllByRole("button", { name: /标题 2|H2/i });
    fireEvent.click(h2Buttons[1]!);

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

    // Duplicate slide 1 -> now on slide 2; move it later -> slide 3
    fireEvent.click(screen.getByRole("button", { name: /复制页|Duplicate/i }));
    fireEvent.click(screen.getByRole("button", { name: /后移|Move Later/i }));

    // Add a new slide after slide 3
    fireEvent.click(screen.getByRole("button", { name: /新增页|Add Slide/i }));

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
});
