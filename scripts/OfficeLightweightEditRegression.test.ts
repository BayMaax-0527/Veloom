import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { editOfficeArgsSchema } from "../apps/desktop/src/OfficeEditSchema.js";
import { readOfficePreviewData } from "../apps/desktop/src/OfficePreview.js";
import { writeOfficeDeliverableToProject } from "../apps/desktop/src/OfficeWorkspaceOps.js";
import { readSpreadsheetPreview } from "../apps/desktop/src/Spreadsheet.js";
import { editDocxInPlace, editXlsxInPlace } from "../packages/shared/src/OfficeInPlaceEditor.js";
import { editPptxInPlace } from "../packages/shared/src/PptxInPlaceEditor.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

test("Excel lightweight in-place editing updates cells, formulas, rows, and sheets without losing formulas", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-office-xlsx-edit-")));
  try {
    const saved = await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "xlsx",
      relativePath: "budget/plan.xlsx",
      xlsx: {
        title: "Budget",
        sheets: [
          {
            name: "预算表",
            headers: ["项目", "金额", "备注"],
            rows: [
              ["许可费", 100, "首年"],
              ["实施费", 50, "一次性"],
              ["合计", "=SUM(B2:B3)", "自动汇总"],
            ],
          },
        ],
      },
    });

    const editRes = await editXlsxInPlace(saved.path, [
      { op: "set_cell", sheet: "预算表", cell: "B2", value: 120 },
      { op: "insert_rows", sheet: "预算表", beforeRow: 3, count: 1 },
      { op: "set_cell", sheet: "预算表", cell: "A3", value: "培训费" },
      { op: "set_cell", sheet: "预算表", cell: "B3", value: 30 },
      { op: "set_cell", sheet: "预算表", cell: "B5", formula: "=SUM(B2:B4)" },
      { op: "add_sheet", name: "明细页" },
      { op: "rename_sheet", from: "明细页", to: "费用明细" },
    ]);
    assert.equal(editRes.ok, true);
    assert.equal(editRes.appliedOps, 7);

    const preview = await readSpreadsheetPreview(saved.path);
    assert.deepEqual(
      preview.sheets.map((s) => s.name),
      ["预算表", "费用明细"]
    );
    const mainRows = preview.sheets[0]!.rows;
    assert.equal(mainRows[1]?.[1], "120");
    assert.equal(mainRows[2]?.[0], "培训费");
    assert.equal(mainRows[2]?.[1], "30");
    assert.equal(mainRows[4]?.[1], "=SUM(B2:B4)");

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(saved.path);
    const ws = wb.getWorksheet("预算表");
    assert.ok(ws);
    const formulaVal = ws.getCell("B5").value as { formula?: string };
    assert.equal(formulaVal.formula, "SUM(B2:B4)");
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("Word lightweight in-place editing handles duplicate occurrences, headings, inserts, deletes, and table cells preserving XML styles", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-office-docx-edit-")));
  try {
    const saved = await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "docx",
      relativePath: "docs/spec.docx",
      title: "产品评审方案",
      markdown: [
        "# 一、背景说明",
        "",
        "待确认事项",
        "",
        "待确认事项",
        "",
        "| 模块 | 负责人 |",
        "| --- | --- |",
        "| 权限中心 | 张三 |",
        "| 报表导出 | 李四 |",
      ].join("\n"),
    });

    // Capture original XML to confirm table cell <w:tcPr> survives
    const beforeZip = await JSZip.loadAsync(await readFile(saved.path));
    const beforeXml = await beforeZip.file("word/document.xml")!.async("string");
    const hadTcPr = beforeXml.includes("<w:tcPr");

    const res = await editDocxInPlace(saved.path, [
      {
        op: "replace_block_text",
        matchText: "待确认事项",
        occurrence: 1,
        newText: "二、补充决策结论",
        headingLevel: 2,
      },
      {
        op: "insert_paragraph_after",
        afterMatchText: "待确认事项",
        occurrence: 0,
        text: "已在评审会上达成一致。",
      },
      {
        op: "delete_paragraph",
        matchText: "待确认事项",
        occurrence: 0,
      },
      {
        op: "update_table_cell",
        tableIndex: 0,
        rowIndex: 1,
        colIndex: 1,
        text: "王五",
      },
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.appliedOps, 4);

    const afterZip = await JSZip.loadAsync(await readFile(saved.path));
    const afterXml = await afterZip.file("word/document.xml")!.async("string");
    assert.ok(afterXml.includes("Heading2"), "Expected Heading2 style applied to promoted block");
    if (hadTcPr) {
      assert.ok(afterXml.includes("<w:tcPr"), "Expected table cell <w:tcPr> styling preserved");
    }

    const preview = await readOfficePreviewData(saved.path, join(dir, ".cache"));
    assert.equal(preview.kind, "word");
    const blocks = preview.wordBlocks ?? [];
    assert.ok(blocks.some((b) => b.text.includes("已在评审会上达成一致")));
    assert.ok(
      blocks.some((b) => b.type === "heading" && b.level === 2 && b.text.includes("二、补充决策结论"))
    );
    assert.ok(!blocks.some((b) => b.text.trim() === "待确认事项"));
    const tbl = blocks.find((b) => b.type === "table");
    assert.ok(tbl?.rows);
    assert.equal(tbl.rows[1]?.[1], "王五");
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("PPT lightweight in-place editing updates shape text, notes, duplicate/move/add/delete slides with isolated notes", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-office-pptx-edit-")));
  try {
    const saved = await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "pptx",
      relativePath: "decks/review.pptx",
      pptx: {
        title: "季度汇报",
        slides: [
          { title: "封面概览", bullets: ["核心目标达成率 96%"], notes: "原始备注一" },
          { title: "下季规划", bullets: ["上线工作台轻编辑"], notes: "原始备注二" },
        ],
      },
    });

    const res = await editPptxInPlace(saved.path, [
      {
        op: "update_shape_text",
        slideNumber: 2,
        matchText: "封面概览",
        occurrence: 0,
        newText: "Q4 复盘总览",
      },
      { op: "duplicate_slide", slideNumber: 2 },
      { op: "update_notes", slideNumber: 3, notes: "复制页独立备注" },
      { op: "move_slide", fromSlide: 4, toSlide: 3 },
      { op: "add_slide", title: "致谢与问答", bullets: ["欢迎提问"], afterSlide: 4 },
      { op: "delete_slide", slideNumber: 4 },
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.slideCount, 4);

    const preview = await readOfficePreviewData(saved.path, join(dir, ".cache"));
    assert.equal(preview.kind, "ppt");
    const slides = preview.pptSlides ?? [];
    assert.equal(slides.length, 4);
    assert.match(slides[0]!.title, /季度汇报/);
    assert.match(slides[1]!.title, /Q4 复盘总览/);
    assert.match(slides[1]!.notes ?? "", /原始备注一/);
    assert.match(slides[2]!.title, /下季规划/);
    assert.match(slides[3]!.title, /致谢与问答/);

    // Ensure geometry <p:spPr> survived in slide2.xml
    const zip = await JSZip.loadAsync(await readFile(saved.path));
    const slide2Xml = await zip.file("ppt/slides/slide2.xml")!.async("string");
    assert.ok(slide2Xml.includes("<p:spPr"), "Expected slide shape geometry <p:spPr> preserved");
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("editOfficeArgsSchema validates valid ops and rejects malformed payloads", () => {
  const okXlsx = editOfficeArgsSchema.safeParse([
    {
      kind: "xlsx",
      filePath: "/tmp/a.xlsx",
      projectRoot: "/tmp",
      ops: [{ op: "set_cell", sheet: "Sheet1", cell: "A1", value: 42 }],
    },
  ]);
  assert.equal(okXlsx.success, true);

  const emptyOps = editOfficeArgsSchema.safeParse([
    {
      kind: "docx",
      filePath: "/tmp/a.docx",
      projectRoot: "/tmp",
      ops: [],
    },
  ]);
  assert.equal(emptyOps.success, false);

  const badHeading = editOfficeArgsSchema.safeParse([
    {
      kind: "docx",
      filePath: "/tmp/a.docx",
      projectRoot: "/tmp",
      ops: [{ op: "replace_block_text", matchText: "x", newText: "y", headingLevel: 9 }],
    },
  ]);
  assert.equal(badHeading.success, false);

  const badTableIdx = editOfficeArgsSchema.safeParse([
    {
      kind: "docx",
      filePath: "/tmp/a.docx",
      projectRoot: "/tmp",
      ops: [{ op: "update_table_cell", tableIndex: -1, rowIndex: 0, colIndex: 0, text: "x" }],
    },
  ]);
  assert.equal(badTableIdx.success, false);
});
