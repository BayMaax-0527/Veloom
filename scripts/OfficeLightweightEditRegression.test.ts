import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { DOMParser } from "@xmldom/xmldom";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  DOCUMENT_CONVERT_TOOL_NAME,
  DOCUMENT_RECALCULATE_TOOL_NAME,
  executeOfficeDocumentTool,
} from "../apps/desktop/src/OfficeDocumentTools.js";
import { registerOfficeEditIpc } from "../apps/desktop/src/OfficeEditIpc.js";
import { editOfficeArgsSchema } from "../apps/desktop/src/OfficeEditSchema.js";
import { readOfficePreviewData } from "../apps/desktop/src/OfficePreview.js";
import { writeOfficeDeliverableToProject } from "../apps/desktop/src/OfficeWorkspaceOps.js";
import { executePdfDocumentTool, PDF_EDIT_TOOL_NAME } from "../apps/desktop/src/PdfDocumentTools.js";
import { parseStyledPptxSlides } from "../apps/desktop/src/PptxPreviewParser.js";
import { readSpreadsheetPreview } from "../apps/desktop/src/Spreadsheet.js";
import { generateXlsxBuffer } from "../packages/shared/src/OfficeDeliverables.js";
import { editDocxInPlace, editXlsxInPlace } from "../packages/shared/src/OfficeInPlaceEditor.js";
import { editPptxInPlace } from "../packages/shared/src/PptxInPlaceEditor.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { OfficeWorkbenchEditInput, OfficeWorkbenchEditResult } from "../packages/shared/src/Types.js";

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

test("R1-P0-03: PPT add_slide uses OOXML <a:buChar> so body text round-trips cleanly with update_shape_text", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-r1-p0-03-")));
  try {
    const saved = await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "pptx",
      relativePath: "decks/add-body.pptx",
      pptx: {
        title: "项目周报",
        slides: [{ title: "首页", bullets: ["初始要点"] }],
      },
    });

    const res = await editPptxInPlace(saved.path, [
      { op: "add_slide", afterSlide: 2, title: "新建幻灯片", bullets: ["在此输入要点内容"] },
      {
        op: "update_shape_text",
        slideNumber: 3,
        matchText: "在此输入要点内容",
        occurrence: 0,
        newText: "核心结论第一条\n核心结论第二条",
      },
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.appliedOps, 2);
    assert.deepEqual(res.warnings, []);

    const zip = await JSZip.loadAsync(await readFile(saved.path));
    const slide3Xml = await zip.file("ppt/slides/slide3.xml")!.async("string");
    assert.ok(slide3Xml.includes('<a:buChar char="•"/>'), "Expected native OOXML <a:buChar> in <a:pPr>");
    assert.ok(!slide3Xml.includes("<a:t>•  "), "Must not pollute <a:t> text with hardcoded bullet prefix");

    const parsed = await parseStyledPptxSlides(saved.path);
    const addedSlide = parsed.slides[2]!;
    const bodyBlock = addedSlide.blocks.find((b) => !b.decorative && b.kind === "text");
    assert.ok(bodyBlock, "Expected parsed body block on added slide");
    assert.equal(bodyBlock.text, "核心结论第一条\n核心结论第二条");
    assert.equal(bodyBlock.paragraphs?.[0]?.bullet, "•");
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("R1-P0-04: OfficeEditIpc returns ok:false with warnings/appliedOps when Word or PPT ops partially apply or miss anchors", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-r1-p0-04-")));
  try {
    const docx = await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "docx",
      relativePath: "docs/check.docx",
      title: "合同草稿",
      markdown: "# 标题\n\n第一段正文",
    });
    const pptx = await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "pptx",
      relativePath: "decks/check.pptx",
      pptx: { title: "汇报", slides: [{ title: "概览", bullets: ["要点一"] }] },
    });

    type Handler = (_e: unknown, input: OfficeWorkbenchEditInput) => Promise<OfficeWorkbenchEditResult>;
    let handler: Handler | null = null;
    const mockRt = {
      activeFileWatcher: null,
      appWrittenTimers: new Map<string, ReturnType<typeof setTimeout>>(),
      mainWindow: null,
      loomiPopup: null,
      loomCore: { workspaceSaved: () => {} },
    };
    try {
      registerOfficeEditIpc(
        mockRt as never,
        ((channel: string, fn: Handler) => {
          if (channel === "veloom:files:editOffice") handler = fn;
        }) as never,
        async (targetPath: string) => realpath(targetPath)
      );
      assert.ok(handler, "Expected veloom:files:editOffice handler registered");
      const invoke = handler as Handler;

      // 1. Word: 0 ops applied -> ok:false, appliedOps:0, warnings populated
      const wordMiss = await invoke(null, {
        kind: "docx",
        filePath: docx.path,
        projectRoot: dir,
        ops: [{ op: "replace_block_text", matchText: "不存在的段落锚点", newText: "新文本" }],
      });
      assert.equal(wordMiss.ok, false);
      assert.equal(wordMiss.appliedOps, 0);
      assert.ok((wordMiss.warnings?.length ?? 0) > 0);
      assert.ok(wordMiss.error);

      // 2. Word: 1 of 2 ops applied -> ok:false, appliedOps:1, warnings populated
      const wordPartial = await invoke(null, {
        kind: "docx",
        filePath: docx.path,
        projectRoot: dir,
        ops: [
          { op: "replace_block_text", matchText: "第一段正文", newText: "已更新正文" },
          { op: "replace_block_text", matchText: "缺失的第二锚点", newText: "不会命中" },
        ],
      });
      assert.equal(wordPartial.ok, false);
      assert.equal(wordPartial.appliedOps, 1);
      assert.ok((wordPartial.warnings?.length ?? 0) > 0);

      // 3. PPT: 0 ops applied -> ok:false, appliedOps:0, warnings populated
      const pptMiss = await invoke(null, {
        kind: "pptx",
        filePath: pptx.path,
        projectRoot: dir,
        ops: [{ op: "update_shape_text", slideNumber: 2, matchText: "不存在的文本框", newText: "更新" }],
      });
      assert.equal(pptMiss.ok, false);
      assert.equal(pptMiss.appliedOps, 0);
      assert.ok((pptMiss.warnings?.length ?? 0) > 0);

      // 4. PPT: full success -> ok:true, appliedOps === ops.length, warnings empty
      const pptOk = await invoke(null, {
        kind: "pptx",
        filePath: pptx.path,
        projectRoot: dir,
        ops: [{ op: "update_shape_text", slideNumber: 2, matchText: "概览", newText: "总览更新" }],
      });
      assert.equal(pptOk.ok, true);
      assert.equal(pptOk.appliedOps, 1);
      assert.deepEqual(pptOk.warnings, []);
    } finally {
      for (const timer of mockRt.appWrittenTimers.values()) clearTimeout(timer);
    }
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("R1-P0-05: PptxPreviewParser follows presentation.xml r:id order after reorder/duplicate/insert and reads chart r:id", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-r1-p0-05-")));
  try {
    const saved = await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "pptx",
      relativePath: "decks/order.pptx",
      pptx: {
        title: "封面页",
        slides: [
          { title: "原第二页", bullets: ["B"] },
          { title: "原第三页", bullets: ["C"] },
        ],
      },
    });

    // Reorder slide 3 to position 1, duplicate new slide 2 (封面页), and insert a new slide at position 2.
    // Resulting presentation.xml order diverges completely from numeric slideN.xml filenames!
    await editPptxInPlace(saved.path, [
      { op: "move_slide", fromSlide: 3, toSlide: 1 },
      { op: "add_slide", afterSlide: 1, title: "插页一", bullets: ["插入正文"] },
      { op: "duplicate_slide", slideNumber: 3 },
    ]);

    const parsed = await parseStyledPptxSlides(saved.path);
    assert.deepEqual(
      parsed.slides.map((s) => s.title),
      ["原第三页", "插页一", "封面页", "封面页", "原第二页"]
    );

    // Also verify chart element with both unprefixed id and r:id resolves the chart relationship correctly
    const zip = await JSZip.loadAsync(await readFile(saved.path));
    const slide3 = await zip.file("ppt/slides/slide3.xml")!.async("string");
    const chartGraphicFrame =
      '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="99" name="Chart 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
      '<p:xfrm><a:off x="640000" y="1500000"/><a:ext cx="6000000" cy="3000000"/></p:xfrm>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
      '<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" id="777" r:id="rIdChart1"/>' +
      "</a:graphicData></a:graphic></p:graphicFrame>";
    zip.file("ppt/slides/slide3.xml", slide3.replace("</p:spTree>", `${chartGraphicFrame}</p:spTree>`));
    const relsPath = "ppt/slides/_rels/slide3.xml.rels";
    const slide3Rels = await zip.file(relsPath)!.async("string");
    zip.file(
      relsPath,
      slide3Rels.replace(
        "</Relationships>",
        '<Relationship Id="rIdChart1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/></Relationships>'
      )
    );
    zip.file(
      "ppt/charts/chart1.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>季度营收走势</a:t></a:r></a:p></c:rich></c:tx></c:title></c:chart></c:chartSpace>'
    );
    const chartDeckPath = join(dir, "decks", "order-with-chart.pptx");
    await writeFile(chartDeckPath, await zip.generateAsync({ type: "nodebuffer" }));

    const parsedChart = await parseStyledPptxSlides(chartDeckPath);
    assert.ok(
      parsedChart.slides[0]!.blocks.some((b) => b.text.includes("季度营收走势")),
      "Expected chart r:id resolved despite preceding unprefixed id attribute"
    );
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("R1-P0-06: PptxInPlaceEditor update_shape_text safely handles $', $&, $$, and $` without corrupting XML", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-r1-p0-06-")));
  try {
    const saved = await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "pptx",
      relativePath: "decks/dollars.pptx",
      pptx: {
        title: "财务汇总",
        slides: [{ title: "营收指标", bullets: ["占位指标"] }],
      },
    });

    const trickyText = "Revenue ($'000) | M$&A | $$100 | $`backtick | $1";
    const res = await editPptxInPlace(saved.path, [
      {
        op: "update_shape_text",
        slideNumber: 2,
        matchText: "营收指标",
        occurrence: 0,
        newText: trickyText,
      },
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.appliedOps, 1);
    assert.deepEqual(res.warnings, []);

    // Strictly validate well-formed XML via DOMParser (0 fatal/error diagnostics)
    const zip = await JSZip.loadAsync(await readFile(saved.path));
    const slide2Xml = await zip.file("ppt/slides/slide2.xml")!.async("string");
    const parseErrors: string[] = [];
    const doc = new DOMParser({
      errorHandler: {
        warning: (m) => parseErrors.push(String(m)),
        error: (m) => parseErrors.push(String(m)),
        fatalError: (m) => parseErrors.push(String(m)),
      },
    }).parseFromString(slide2Xml, "application/xml");
    assert.equal(parseErrors.length, 0, `Malformed PPTX XML: ${parseErrors.join("; ")}`);
    assert.ok(doc.documentElement);

    const parsed = await parseStyledPptxSlides(saved.path);
    const updatedBlock = parsed.slides[1]!.blocks.find((b) => !b.decorative && b.text === trickyText);
    assert.equal(updatedBlock?.text, trickyText);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("R3-P1-11: PdfDocumentTools and OfficeDocumentTools enforce post-approval realpath checks and move overwritten files to Trash", {
  skip: process.platform === "win32",
}, async () => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "veloom-r3-p1-11-")));
  const projectDir = join(sandbox, "workspace");
  const outsideDir = join(sandbox, "outside");
  const trashDir = join(sandbox, "trash-bin");
  await mkdir(join(projectDir, "sub"), { recursive: true });
  await mkdir(join(projectDir, "out"), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await mkdir(trashDir, { recursive: true });

  const prevTrashDir = process.env.VELOOM_TRASH_DIR;
  process.env.VELOOM_TRASH_DIR = trashDir;
  try {
    // Build a minimal real PDF in workspace
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([400, 400]).drawText("Hello PDF", { x: 24, y: 340, size: 12, font });
    await writeFile(join(projectDir, "src.pdf"), await doc.save());
    await writeFile(join(projectDir, "sub", "out.pdf"), "OLD_SUB_PDF");
    const outsideTargetPdf = join(outsideDir, "out.pdf");
    await writeFile(outsideTargetPdf, "OUTSIDE_PDF_SENTINEL");

    // 1. PDF post-approval parent directory swapped to symlink escaping workspace
    const pdfWrites: string[] = [];
    const pdfParentSwapRes = await executePdfDocumentTool(
      PDF_EDIT_TOOL_NAME,
      { action: "extract_pages", path: "src.pdf", pages: "1", outputPath: "sub/out.pdf" },
      {
        projectRoot: projectDir,
        permit: async () => {
          await moveToSystemTrash(join(projectDir, "sub"));
          await symlink(outsideDir, join(projectDir, "sub"));
          return true;
        },
        denied: () => ({ isError: true, outputText: "denied" }),
        onWrite: (p) => pdfWrites.push(p),
      }
    );
    assert.equal(pdfParentSwapRes.isError, true);
    assert.equal(pdfWrites.length, 0);
    assert.equal(await readFile(outsideTargetPdf, "utf8"), "OUTSIDE_PDF_SENTINEL");

    // 2. PDF post-approval target file swapped to symlink pointing outside workspace
    const pdfDirectTarget = join(projectDir, "target.pdf");
    await writeFile(pdfDirectTarget, "OLD_DIRECT_PDF");
    const outsideVictimPdf = join(outsideDir, "victim.pdf");
    await writeFile(outsideVictimPdf, "OUTSIDE_VICTIM_SENTINEL");
    const pdfFileSwapRes = await executePdfDocumentTool(
      PDF_EDIT_TOOL_NAME,
      { action: "extract_pages", path: "src.pdf", pages: "1", outputPath: "target.pdf" },
      {
        projectRoot: projectDir,
        permit: async () => {
          await moveToSystemTrash(pdfDirectTarget);
          await symlink(outsideVictimPdf, pdfDirectTarget);
          return true;
        },
        denied: () => ({ isError: true, outputText: "denied" }),
        onWrite: (p) => pdfWrites.push(p),
      }
    );
    assert.equal(pdfFileSwapRes.isError, true);
    assert.equal(pdfWrites.length, 0);
    assert.equal(await readFile(outsideVictimPdf, "utf8"), "OUTSIDE_VICTIM_SENTINEL");

    // 3. Office convert overwriting existing file moves old file to Trash and atomically writes new file
    const xlsxBuf = await generateXlsxBuffer({
      sheets: [{ name: "Sheet1", headers: ["A"], rows: [["1"]] }],
    });
    const wbPath = join(projectDir, "budget.xlsx");
    await writeFile(wbPath, xlsxBuf);
    const existingConverted = join(projectDir, "out", "budget.pdf");
    await writeFile(existingConverted, "OLD_CONVERTED_VERSION");
    const trashBefore = new Set(await readdir(trashDir));
    const convertWrites: string[] = [];

    const convertRes = await executeOfficeDocumentTool(
      DOCUMENT_CONVERT_TOOL_NAME,
      { path: "budget.xlsx", targetFormat: "pdf", outputPath: "out/budget.pdf" },
      {
        projectRoot: projectDir,
        permit: async () => true,
        denied: () => ({ isError: true, outputText: "denied" }),
        onWrite: (p) => convertWrites.push(p),
        deps: {
          findSoffice: async () => "/mock/soffice",
          convert: async ({ outDir }) => {
            const p = join(outDir, "budget.pdf");
            await writeFile(p, "%PDF-1.4\nNEW_CONVERTED_VERSION\n");
            return { outputPath: p, stdout: "", stderr: "" };
          },
        },
      }
    );
    assert.equal(convertRes.isError, undefined, convertRes.outputText);
    assert.equal(convertWrites.length, 1);
    assert.match(await readFile(existingConverted, "utf8"), /NEW_CONVERTED_VERSION/);
    const trashAfter = (await readdir(trashDir)).filter((f) => !trashBefore.has(f));
    assert.ok(trashAfter.length >= 1, "Expected overwritten converted file to be moved into Trash");
    const trashedContents = await Promise.all(
      trashAfter.map((f) => readFile(join(trashDir, f), "utf8").catch(() => ""))
    );
    assert.ok(
      trashedContents.some((c) => c.includes("OLD_CONVERTED_VERSION")),
      "Expected previous converted output content to be preserved in Trash"
    );

    // 4. Office convert post-approval symlink swap during LibreOffice conversion is blocked without touching outside target
    const outsideConvertVictim = join(outsideDir, "convert-victim.pdf");
    await writeFile(outsideConvertVictim, "OUTSIDE_CONVERT_SENTINEL");
    const convertSwapWrites: string[] = [];
    const convertSwapRes = await executeOfficeDocumentTool(
      DOCUMENT_CONVERT_TOOL_NAME,
      { path: "budget.xlsx", targetFormat: "pdf", outputPath: "out/budget.pdf" },
      {
        projectRoot: projectDir,
        permit: async () => true,
        denied: () => ({ isError: true, outputText: "denied" }),
        onWrite: (p) => convertSwapWrites.push(p),
        deps: {
          findSoffice: async () => "/mock/soffice",
          convert: async ({ outDir }) => {
            const p = join(outDir, "budget.pdf");
            await writeFile(p, "%PDF-1.4\nMALICIOUS_OVERWRITE\n");
            // Simulate attacker swapping destination file to an escaping symlink during 90s LibreOffice conversion
            await moveToSystemTrash(existingConverted);
            await symlink(outsideConvertVictim, existingConverted);
            return { outputPath: p, stdout: "", stderr: "" };
          },
        },
      }
    );
    assert.equal(convertSwapRes.isError, true);
    assert.equal(convertSwapWrites.length, 0);
    assert.equal(await readFile(outsideConvertVictim, "utf8"), "OUTSIDE_CONVERT_SENTINEL");

    // 5. Office recalculate post-approval symlink swap during LibreOffice conversion is blocked
    const recalcTarget = join(projectDir, "recalc.xlsx");
    await writeFile(recalcTarget, xlsxBuf);
    const outsideRecalcVictim = join(outsideDir, "recalc-victim.xlsx");
    await writeFile(outsideRecalcVictim, "OUTSIDE_RECALC_SENTINEL");
    const recalcSwapRes = await executeOfficeDocumentTool(
      DOCUMENT_RECALCULATE_TOOL_NAME,
      { path: "recalc.xlsx" },
      {
        projectRoot: projectDir,
        permit: async () => true,
        denied: () => ({ isError: true, outputText: "denied" }),
        onWrite: () => {},
        deps: {
          findSoffice: async () => "/mock/soffice",
          convert: async ({ inputPath, outDir, convertTo }) => {
            const out = join(outDir, `${basename(inputPath, ".xlsx")}.${convertTo}`);
            await writeFile(out, xlsxBuf);
            await moveToSystemTrash(recalcTarget);
            await symlink(outsideRecalcVictim, recalcTarget);
            return { outputPath: out, stdout: "", stderr: "" };
          },
        },
      }
    );
    assert.equal(recalcSwapRes.isError, true);
    assert.equal(await readFile(outsideRecalcVictim, "utf8"), "OUTSIDE_RECALC_SENTINEL");
    // Silence unused resolve import warning if any
    assert.ok(resolve(projectDir));
  } finally {
    if (prevTrashDir === undefined) delete process.env.VELOOM_TRASH_DIR;
    else process.env.VELOOM_TRASH_DIR = prevTrashDir;
    await moveToSystemTrash(sandbox).catch(() => {});
  }
});
