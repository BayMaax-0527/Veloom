import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  OfficePreviewData,
  OfficeWorkbenchEditInput,
  OfficeWorkbenchEditResult,
  SpreadsheetPreviewData,
} from "../../../shared/src/Types.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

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
