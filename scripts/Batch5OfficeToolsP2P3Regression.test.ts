import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { PDFDocument, PDFName, PDFString } from "pdf-lib";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import * as DirectoryWriteLockMod from "../packages/shared/src/DirectoryWriteLock.js";
import {
  MAX_DELIMITED_DOCUMENT_BYTES,
  MAX_PDF_DOCUMENT_BYTES,
  readStructuredDocument,
} from "../packages/shared/src/DocumentReader.js";
import * as LoomExportMod from "../packages/shared/src/LoomExport.js";
import * as OfficeDeliverablesMod from "../packages/shared/src/OfficeDeliverables.js";
import { officeEditPreview } from "../packages/shared/src/OfficeEditPreview.js";
import { rewriteFormulaReferences } from "../packages/shared/src/OfficeFormulaReferences.js";
import { editXlsxBuffer } from "../packages/shared/src/OfficeInPlaceEditor.js";
import {
  decodeHtmlEntities,
  decodeXmlEntities,
  normalizeOfficePartPath,
  safeSliceUtf16,
  snapUtf16StartOffset,
} from "../packages/shared/src/OfficeXmlHelpers.js";
import { editPptxBuffer } from "../packages/shared/src/PptxInPlaceEditor.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import * as WelcomeGreetingMod from "../packages/shared/src/WelcomeGreetingHelpers.js";

const mockElectron = {
  resolveProxy: async (_url: string) => "DIRECT",
  loadUrlShouldReject: false,
  destroyCount: 0,
};
(globalThis as Record<string, unknown>).__VELOOM_B5_OFFICE_MOCK__ = mockElectron;

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    'import { EventEmitter } from "node:events";' +
      "const st = globalThis.__VELOOM_B5_OFFICE_MOCK__;" +
      'export const app = { isReady: () => true, getPath: () => "/tmp" };' +
      "export const session = { defaultSession: { resolveProxy: (u) => st.resolveProxy(u) }, fromPartition: () => ({ setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {}, webRequest: { onBeforeRequest: () => {} }, protocol: { handle: () => {} }, clearStorageData: async () => {} }) };" +
      'export class BrowserWindow { constructor() { this._destroyed = false; this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: () => {}, printToPDF: async () => Buffer.from("%PDF-1.4") }); } isDestroyed() { return this._destroyed; } destroy() { this._destroyed = true; st.destroyCount += 1; } async loadURL() { if (st.loadUrlShouldReject) throw new Error("ERR_LOAD_URL_ABORTED"); queueMicrotask(() => this.webContents.emit("did-finish-load")); } }' +
      'export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }, net = { fetch: async () => new Response("ok") }, shell = { trashItem: async () => {} }, ipcMain = { handle: () => {}, removeHandler: () => {}, on: () => {}, once: () => {} }, Menu = {}, Tray = {}, globalShortcut = {}, nativeTheme = {}, safeStorage = {}, screen = {}, nativeImage = {}, protocol = {};'
  );

const hook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(name, context);
  },
});

const { printHtmlToPdfBuffer } = await import("../apps/desktop/src/IsolatedPdfPrint.js");
const { previewLoomiBriefExport } = await import("../apps/desktop/src/LoomiBriefExport.js");
const { scanXlsxCachedFormulaErrors } = await import("../apps/desktop/src/OfficeDocumentPaths.js");
const { DOCUMENT_RECALCULATE_TOOL_NAME, executeOfficeDocumentTool } = await import(
  "../apps/desktop/src/OfficeDocumentTools.js"
);
const OfficePreviewMod = await import("../apps/desktop/src/OfficePreview.js");
const { applyPdfFormFields, CJK_FONT_EMBED_UNAVAILABLE_ERROR } = await import(
  "../apps/desktop/src/PdfLibHelpers.js"
);
const { editPdfFromUi } = await import("../apps/desktop/src/PdfWorkbenchOps.js");
const { parseStyledPptxSlides } = await import("../apps/desktop/src/PptxPreviewParser.js");
const { normalizePptxPartPath } = await import("../apps/desktop/src/PptxXmlColor.js");
const { assessPdfTextLayer } = await import("../apps/desktop/src/ScannedPdfFallback.js");
const { readExternalReference } = await import("../apps/desktop/src/ScheduledContext.js");
const { decodeDelimitedBuffer, readSpreadsheetPreview } = await import("../apps/desktop/src/Spreadsheet.js");
const { BASE_WORKSPACE_TOOLS } = await import("../apps/desktop/src/WorkspaceToolSchemas.js");
const { buildApiWorkspaceToolset } = await import("../apps/desktop/src/WorkspaceTools.js");
const { executeWorkspaceOfficeGenerate } = await import("../apps/desktop/src/WorkspaceToolsCommand.js");
const { EXTRA_WORKSPACE_TOOLS, resolveEffectiveProxyActive } = await import(
  "../apps/desktop/src/WorkspaceToolsExtra.js"
);
const { OFFICE_EXTRA_WORKSPACE_TOOLS } = await import("../apps/desktop/src/WorkspaceToolsOfficeExtra.js");
after(() => {
  hook.deregister();
});

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test("R1-P2-04: duplicate_slide clones single-owner chart/embeddings, strips SmartArt with warning, and preserves multi-line notes without slide numbers", async () => {
  const baseBuf = await OfficeDeliverablesMod.generatePptxBuffer({
    title: "Deck",
    slides: [{ title: "Slide One", bullets: ["Item 1"], notes: "First line\nSecond line" }],
  });
  const zip = await JSZip.loadAsync(baseBuf);
  const slide2Path = "ppt/slides/slide2.xml";
  const slide2RelsPath = "ppt/slides/_rels/slide2.xml.rels";
  const notes2Path = "ppt/notesSlides/notesSlide2.xml";

  // Inject slide number field into notesSlide2.xml + chart + SmartArt into slide2
  zip.file(
    notes2Path,
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>' +
      "<p:txBody><a:bodyPr/><a:lstStyle/>" +
      "<a:p><a:r><a:t>Alpha line</a:t></a:r></a:p>" +
      '<a:p><a:r><a:t>Beta line</a:t></a:r><a:fld id="{1}" type="slidenum"><a:t>2</a:t></a:fld></a:p>' +
      "</p:txBody></p:sp>" +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="SlideNumber"/><p:cNvSpPr/><p:nvPr><p:ph type="sldNum" idx="10"/></p:nvPr></p:nvSpPr><p:spPr/>' +
      '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:fld id="{2}" type="slidenum"><a:t>2</a:t></a:fld></a:p></p:txBody></p:sp>' +
      "</p:spTree></p:cSld></p:notes>"
  );
  zip.file(
    "ppt/charts/chart1.xml",
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>'
  );
  zip.file(
    "ppt/charts/_rels/chart1.xml.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/package" Target="../embeddings/Microsoft_Excel_Worksheet1.xlsx"/>' +
      "</Relationships>"
  );
  zip.file("ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx", Buffer.from("PK\x03\x04dummy"));
  zip.file("ppt/diagrams/data1.xml", "<dgm:dataModel/>");

  const origSlide2Xml = await zip.file(slide2Path)!.async("string");
  zip.file(
    slide2Path,
    origSlide2Xml.replace(
      "</p:spTree>",
      '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="40" name="Chart 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
        '<p:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></p:xfrm>' +
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rIdChart"/></a:graphicData></a:graphic></p:graphicFrame>' +
        '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="41" name="SmartArt 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
        '<p:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></p:xfrm>' +
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram"><dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" r:dm="rIdDgm"/></a:graphicData></a:graphic></p:graphicFrame></p:spTree>'
    )
  );
  const origSlide2Rels = await zip.file(slide2RelsPath)!.async("string");
  zip.file(
    slide2RelsPath,
    origSlide2Rels.replace(
      "</Relationships>",
      '<Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
        '<Relationship Id="rIdDgm" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/data1.xml"/></Relationships>'
    )
  );
  const origCt = await zip.file("[Content_Types].xml")!.async("string");
  zip.file(
    "[Content_Types].xml",
    origCt.replace(
      "</Types>",
      '<Override PartName="/ppt/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>'
    )
  );

  const mutatedBuf = await zip.generateAsync({ type: "nodebuffer" });
  const edited = await editPptxBuffer(mutatedBuf, [
    { op: "duplicate_slide", slideNumber: 2 },
    { op: "update_notes", slideNumber: 1, notes: "Cover A\nCover B" },
  ]);
  assert.equal(edited.slideCount, 3);
  assert.ok(edited.warnings.some((w) => w.includes("diagramdata")));

  const outZip = await JSZip.loadAsync(edited.buffer);
  const dupRels = await outZip.file("ppt/slides/_rels/slide3.xml.rels")!.async("string");
  assert.ok(dupRels.includes("../charts/chart2.xml"), "chart must be cloned to chart2.xml");
  assert.ok(!dupRels.includes("../charts/chart1.xml"), "chart1.xml must not be shared");
  assert.ok(!dupRels.includes("diagramData"), "uncloneable SmartArt rel must be stripped");
  assert.ok(outZip.file("ppt/charts/chart2.xml"), "cloned chart2.xml must exist");
  const chart2Rels = await outZip.file("ppt/charts/_rels/chart2.xml.rels")!.async("string");
  assert.ok(chart2Rels.includes("Microsoft_Excel_Worksheet2.xlsx"), "embedded workbook must be cloned");
  assert.ok(outZip.file("ppt/embeddings/Microsoft_Excel_Worksheet2.xlsx"));

  const dupSlideXml = await outZip.file("ppt/slides/slide3.xml")!.async("string");
  assert.ok(!dupSlideXml.includes("rIdDgm"), "dangling SmartArt graphicFrame must be stripped");

  const dupNoteXml = await outZip.file("ppt/notesSlides/notesSlide3.xml")!.async("string");
  const noteParas = Array.from(dupNoteXml.matchAll(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/g), (m) => m[0]);
  assert.equal(noteParas.length, 2, "multi-line cloned notes must preserve separate <a:p> paragraphs");
  assert.ok(noteParas[0]!.includes("Alpha line") && noteParas[1]!.includes("Beta line"));
  assert.ok(!dupNoteXml.includes(">2<"), "slide number field must not leak into cloned notes");

  const slide1NoteXml = await outZip.file("ppt/notesSlides/notesSlide4.xml")!.async("string");
  const slide1Paras = Array.from(slide1NoteXml.matchAll(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/g));
  assert.equal(slide1Paras.length, 2, "update_notes must emit one <a:p> per line");
});

test("R1-P2-05: Excel formula whole-col/row refs, row overflow, R/C quoting, empty dimension deleteRows, and merged-slave writeRowsAt guard", async () => {
  // Whole-column & whole-row formula rewrites
  assert.equal(
    rewriteFormulaReferences("SUM(A:A)+VLOOKUP(B2,Sheet2!A:D,3,FALSE)", "Sheet1", "Sheet2", {
      newName: "R",
    }),
    "SUM(A:A)+VLOOKUP(B2,'R'!A:D,3,FALSE)"
  );
  assert.equal(
    rewriteFormulaReferences("SUM(Sheet2!$A:$D)+SUM(2:5)", "Sheet2", "Sheet2", {
      insertBeforeRow: 3,
      count: 2,
    }),
    "SUM(Sheet2!$A:$D)+SUM(2:7)"
  );
  assert.equal(
    rewriteFormulaReferences("SUM(Sheet2!2:5)", "Sheet1", "Sheet2", { newName: "C" }),
    "SUM('C'!2:5)"
  );
  assert.throws(
    () =>
      rewriteFormulaReferences("A1048576", "Sheet1", "Sheet1", {
        insertBeforeRow: 1,
        count: 1,
      }),
    /1048576/
  );
  assert.throws(
    () =>
      rewriteFormulaReferences("SUM(A1:A1048576)", "Sheet1", "Sheet1", {
        insertBeforeRow: 2,
        count: 1,
      }),
    /1048576/
  );

  // deleteRows with missing dimension ref attribute + insert_rows across merged range
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Data");
  ws.addRow(["Group", "Item", "Amount"]);
  ws.addRow(["G1", "First", 10]);
  ws.addRow(["", "Second", 20]);
  ws.addRow(["", "Third", 30]);
  ws.mergeCells("A2:A4");
  const rawBuf = Buffer.from(await wb.xlsx.writeBuffer());

  // Strip ref from <dimension/> to verify deleteRows handles missing ref cleanly
  const zipNoDim = await JSZip.loadAsync(rawBuf);
  const sh1 = await zipNoDim.file("xl/worksheets/sheet1.xml")!.async("string");
  zipNoDim.file("xl/worksheets/sheet1.xml", sh1.replace(/<dimension\b[^>]*\/>/, "<dimension/>"));
  const noDimBuf = await zipNoDim.generateAsync({ type: "nodebuffer" });
  const delRes = await editXlsxBuffer(noDimBuf, [
    { op: "delete_rows", sheet: "Data", startRow: 4, count: 1 },
  ]);
  assert.equal(delRes.ok, true);

  // insert_rows crossing A2:A4 with empty slave cell succeeds and keeps master A2 intact
  const okMergeInsert = await editXlsxBuffer(rawBuf, [
    { op: "insert_rows", sheet: "Data", beforeRow: 3, rows: [["", "Inserted", 15]] },
  ]);
  assert.equal(okMergeInsert.ok, true);
  const checkWb = new ExcelJS.Workbook();
  await checkWb.xlsx.load(okMergeInsert.buffer as unknown as ExcelJS.Buffer);
  const checkWs = checkWb.getWorksheet("Data")!;
  assert.equal(checkWs.getCell("A2").value, "G1");
  assert.equal(checkWs.getCell("B3").value, "Inserted");
  assert.equal(checkWs.getCell("C3").value, 15);

  // insert_rows crossing A2:A4 with NON-EMPTY value in slave cell A3 must reject
  await assert.rejects(
    () =>
      editXlsxBuffer(rawBuf, [
        { op: "insert_rows", sheet: "Data", beforeRow: 3, rows: [["IllegalSlave", "Inserted", 15]] },
      ]),
    /从属格|合并区域/
  );
});

test("R1-P2-06: scanXlsxCachedFormulaErrors skips self-closing <c/> tags and recalculate serializes under write lock", async (t) => {
  const dir = await tempDir(t, "vl-b5-r1p206-");
  const xlsxPath = join(dir, "errors.xlsx");
  const zip = new JSZip();
  zip.file(
    "xl/worksheets/sheet1.xml",
    '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData><row r="1">' +
      '<c r="A1" s="2"/><c r="B1" t="e"><v>#REF!</v></c><c r="C1" s="1"/><c r="D1" t="e"><v>#DIV/0!</v></c>' +
      "</row></sheetData></worksheet>"
  );
  await writeFile(xlsxPath, await zip.generateAsync({ type: "nodebuffer" }));

  const errs = await scanXlsxCachedFormulaErrors(xlsxPath);
  assert.deepEqual(errs, [
    { sheet: "sheet1", cell: "B1", value: "#REF!" },
    { sheet: "sheet1", cell: "D1", value: "#DIV/0!" },
  ]);

  // Verify concurrent veloom_document_recalculate calls are serialized under withPathWriteLock
  let activeConverts = 0;
  let maxConcurrentConverts = 0;
  const runRecalc = () =>
    executeOfficeDocumentTool(
      DOCUMENT_RECALCULATE_TOOL_NAME,
      { path: "errors.xlsx" },
      {
        projectRoot: dir,
        permit: async () => true,
        denied: () => ({ isError: true, outputText: "denied" }),
        onWrite: () => {},
        deps: {
          findSoffice: async () => "/fake/soffice",
          convert: async ({ inputPath, outDir }) => {
            activeConverts += 1;
            maxConcurrentConverts = Math.max(maxConcurrentConverts, activeConverts);
            await new Promise((r) => setTimeout(r, 80));
            const outPath = join(outDir, "errors.xlsx");
            await writeFile(outPath, await readFile(inputPath));
            activeConverts -= 1;
            return { outputPath: outPath, stdout: "", stderr: "" };
          },
        },
      }
    );

  const [r1, r2] = await Promise.all([runRecalc(), runRecalc()]);
  assert.equal(r1.isError, undefined, r1.outputText);
  assert.equal(r2.isError, undefined, r2.outputText);
  assert.equal(maxConcurrentConverts, 1, "recalculate conversions on same file must be serialized");

  // Verify post-approval symlink swap is rejected (TOCTOU)
  const outsideFile = join(await tempDir(t, "vl-b5-out-"), "secret.xlsx");
  await writeFile(outsideFile, await readFile(xlsxPath));
  const swapPath = join(dir, "swap.xlsx");
  await writeFile(swapPath, await readFile(xlsxPath));
  let symlinkSwapCreated = false;
  const toctouRes = await executeOfficeDocumentTool(
    DOCUMENT_RECALCULATE_TOOL_NAME,
    { path: "swap.xlsx" },
    {
      projectRoot: dir,
      permit: async () => {
        await moveToSystemTrash(swapPath);
        try {
          await symlink(outsideFile, swapPath);
          symlinkSwapCreated = true;
          return true;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
            return false;
          }
          throw err;
        }
      },
      denied: () => ({ isError: true, outputText: "denied" }),
      onWrite: () => {},
      deps: { findSoffice: async () => "/fake/soffice" },
    }
  );
  if (symlinkSwapCreated) {
    assert.equal(toctouRes.isError, true);
    assert.match(toctouRes.outputText, /symlink|escapes/i);
  }
});

test("R1-P2-07: OfficeEditPreview covers all 8 new DOCX/PPTX ops, AI schemas stay in sync, and generate_xlsx forwards creator", async (t) => {
  const docxPreview = await officeEditPreview("demo.docx", [
    { op: "replace_block_text", matchText: "Old", newText: "New", headingLevel: 2 },
    { op: "insert_paragraph_after", afterTableIndex: 0, text: "After table", headingLevel: 3 },
    { op: "insert_paragraph_after", atStart: true, text: "Top intro" },
    { op: "delete_paragraph", matchText: "Remove me", occurrence: 1 },
    { op: "update_table_cell", tableIndex: 0, rowIndex: 1, colIndex: 2, text: "CellVal" },
  ]);
  assert.match(docxPreview, /替换段落.*Old.*New.*H2/);
  assert.match(docxPreview, /表格 #1 后.*\[H3\] After table/);
  assert.match(docxPreview, /文首.*Top intro/);
  assert.match(docxPreview, /删除段落（第 2 处）.*Remove me/);
  assert.match(docxPreview, /修改表格 #1（第 2 行第 3 列）.*CellVal/);

  const pptxPreview = await officeEditPreview("deck.pptx", [
    { op: "update_shape_text", slideNumber: 2, matchText: "Q1", newText: "Q2" },
    { op: "update_notes", slideNumber: 2, notes: "Speaker note" },
    { op: "move_slide", fromSlide: 3, toSlide: 1 },
    { op: "duplicate_slide", slideNumber: 1 },
  ]);
  assert.match(pptxPreview, /修改第 2 页文本框.*Q1.*Q2/);
  assert.match(pptxPreview, /修改第 2 页演讲备注.*Speaker note/);
  assert.match(pptxPreview, /移动幻灯片.*第 3 页 → 第 1 页/);
  assert.match(pptxPreview, /复制第 1 页幻灯片/);

  const editDocxSchema = EXTRA_WORKSPACE_TOOLS.find((tool) => tool.name === "veloom_edit_docx")!;
  const docxOpEnum = (
    editDocxSchema.inputSchema as {
      properties: { ops: { items: { properties: { op: { enum: string[] } } } } };
    }
  ).properties.ops.items.properties.op.enum;
  for (const op of [
    "replace_block_text",
    "insert_paragraph_after",
    "delete_paragraph",
    "update_table_cell",
  ]) {
    assert.ok(docxOpEnum.includes(op), `veloom_edit_docx schema missing ${op}`);
  }

  const editPptxSchema = OFFICE_EXTRA_WORKSPACE_TOOLS.find((tool) => tool.name === "veloom_edit_pptx")!;
  const pptxOpEnum = (
    editPptxSchema.inputSchema as {
      properties: { ops: { items: { properties: { op: { enum: string[] } } } } };
    }
  ).properties.ops.items.properties.op.enum;
  for (const op of ["update_shape_text", "update_notes", "move_slide", "duplicate_slide"]) {
    assert.ok(pptxOpEnum.includes(op), `veloom_edit_pptx schema missing ${op}`);
  }

  const genXlsxSchema = BASE_WORKSPACE_TOOLS.find((tool) => tool.name === "veloom_generate_xlsx")!;
  const genProps = (genXlsxSchema.inputSchema as { properties: Record<string, unknown> }).properties;
  assert.ok("creator" in genProps && "title" in genProps);

  const dir = await tempDir(t, "vl-b5-r1p207-");
  const genRes = await executeWorkspaceOfficeGenerate({
    name: "veloom_generate_xlsx",
    args: {
      path: "budget.xlsx",
      creator: "Finance Alice",
      title: "Q4 Budget",
      sheets: [{ name: "Summary", headers: ["Item", "Val"], rows: [["Cloud", 100]] }],
    },
    projectRoot: dir,
    resolveProjectTarget: async (raw) => join(dir, raw),
    permit: async () => true,
    denied: () => ({ isError: true, outputText: "denied" }),
    onWrite: () => {},
  });
  assert.equal(genRes.isError, undefined, genRes.outputText);
  const parsed = JSON.parse(genRes.outputText) as { path: string };
  const loadedWb = new ExcelJS.Workbook();
  await loadedWb.xlsx.readFile(parsed.path);
  assert.equal(loadedWb.creator, "Finance Alice");
  assert.equal(loadedWb.title, "Q4 Budget");
});

test("R1-P2-12: PDF form CJK missing-font errors cleanly and delete_annotation blocks Widget/Link subtypes", async (t) => {
  const dir = await tempDir(t, "vl-b5-r1p212-");
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const form = doc.getForm();
  const field = form.createTextField("applicant");
  field.addToPage(page, { x: 40, y: 320, width: 180, height: 24 });

  // Missing CJK font must fail with clear CJK_FONT_EMBED_UNAVAILABLE_ERROR instead of WinAnsi crash
  await assert.rejects(
    () => applyPdfFormFields(doc, { applicant: "张三" }, false, { fontCandidates: [] }),
    (err: unknown) => err instanceof Error && err.message === CJK_FONT_EMBED_UNAVAILABLE_ERROR
  );

  // Add a Link annotation (protected) and a Highlight annotation (deletable)
  const annots = page.node.Annots()!;
  const linkRef = doc.context.register(
    doc.context.obj({
      Type: PDFName.of("Annot"),
      Subtype: PDFName.of("Link"),
      Rect: [40, 260, 140, 280],
    })
  );
  const highlightRef = doc.context.register(
    doc.context.obj({
      Type: PDFName.of("Annot"),
      Subtype: PDFName.of("Highlight"),
      Rect: [40, 200, 180, 220],
      Contents: PDFString.of("Review note"),
    })
  );
  annots.push(linkRef);
  annots.push(highlightRef);
  const pdfPath = join(dir, "form.pdf");
  await writeFile(pdfPath, await doc.save());

  const ctx = {
    safeSourcePath: pdfPath,
    safeProjectRoot: dir,
    resolveOutputPath: async (rel: string) => join(dir, rel),
    resolveMergeSourcePath: async (raw: string) => join(dir, raw),
  };

  // Index 0 is the Widget created by field.addToPage
  const delWidget = await editPdfFromUi(
    {
      action: "delete_annotation",
      filePath: pdfPath,
      projectRoot: dir,
      deleteAnnotation: { page: 1, indexOnPage: 0 },
    },
    ctx
  );
  assert.equal(delWidget.ok, false);
  assert.match(delWidget.error ?? "", /Widget/);

  // Index 1 is the Link annotation
  const delLink = await editPdfFromUi(
    {
      action: "delete_annotation",
      filePath: pdfPath,
      projectRoot: dir,
      deleteAnnotation: { page: 1, indexOnPage: 1 },
    },
    ctx
  );
  assert.equal(delLink.ok, false);
  assert.match(delLink.error ?? "", /Link/);

  // Index 2 is the user Highlight annotation -> allowed
  const delHighlight = await editPdfFromUi(
    {
      action: "delete_annotation",
      filePath: pdfPath,
      projectRoot: dir,
      deleteAnnotation: { page: 1, indexOnPage: 2 },
    },
    ctx
  );
  assert.equal(delHighlight.ok, true, delHighlight.error);
});

test("R1-P2-14 & R4-P2-08: PptxPreviewParser marks chart placeholders decorative shape and slices surrogate titles safely", async (t) => {
  const dir = await tempDir(t, "vl-b5-r1p214-");
  const emojiTitle = `${"A".repeat(47)}📊Tail`;
  const baseBuf = await OfficeDeliverablesMod.generatePptxBuffer({
    title: "Cover",
    slides: [{ title: "Slide Title", bullets: [emojiTitle] }],
  });
  const zip = await JSZip.loadAsync(baseBuf);
  zip.file(
    "ppt/charts/chart1.xml",
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>Revenue Q4</a:t></a:r></a:p></c:rich></c:tx></c:title></c:chart></c:chartSpace>'
  );
  const s2 = await zip.file("ppt/slides/slide2.xml")!.async("string");
  // Remove title shape so fallback title exercises safeSliceUtf16 at char 48 (right inside 📊)
  const s2Modified = s2
    .replace(/<p:sp><p:nvSpPr><p:cNvPr id="3" name="SlideTitle"[\s\S]*?<\/p:sp>/, "")
    .replace(
      "</p:spTree>",
      '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="55" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
        '<p:xfrm><a:off x="640000" y="1500000"/><a:ext cx="4000000" cy="3000000"/></p:xfrm>' +
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rIdChart"/></a:graphicData></a:graphic></p:graphicFrame></p:spTree>'
    );
  zip.file("ppt/slides/slide2.xml", s2Modified);
  const r2 = await zip.file("ppt/slides/_rels/slide2.xml.rels")!.async("string");
  zip.file(
    "ppt/slides/_rels/slide2.xml.rels",
    r2.replace(
      "</Relationships>",
      '<Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/></Relationships>'
    )
  );

  const pptxPath = join(dir, "chart-emoji.pptx");
  await writeFile(pptxPath, await zip.generateAsync({ type: "nodebuffer" }));
  const parsed = await parseStyledPptxSlides(pptxPath);
  const slide2 = parsed.slides[1]!;
  const chartBlock = slide2.blocks.find((b) => b.text.includes("Revenue Q4"));
  assert.ok(chartBlock, "chart placeholder block should exist");
  assert.equal(chartBlock.decorative, true);
  assert.equal(chartBlock.kind, "shape");
  assert.equal(
    hasLoneSurrogate(slide2.title),
    false,
    "truncated fallback title must have no lone surrogates"
  );
});

test("R2-P2-08: OfficePreview deduplicates concurrent conversions, kills timed-out process groups, and protects active cache keys during prune", async (t) => {
  const dir = await tempDir(t, "vl-b5-r2p208-");
  const cacheDir = join(dir, "cache");
  const docPath = join(dir, "sample.docx");
  await writeFile(docPath, "dummy docx content");

  // 1. Singleflight deduplication + read-before-rename
  let convertCalls = 0;
  const runConvert: NonNullable<
    Parameters<typeof OfficePreviewMod.tryConvertOfficeToPdfBase64>[2]
  >["runConvert"] = async ({ workDir }) => {
    convertCalls += 1;
    await new Promise((r) => setTimeout(r, 60));
    await writeFile(join(workDir, "sample.pdf"), Buffer.from("%PDF-1.4\nhello"));
  };
  const [b1, b2] = await Promise.all([
    OfficePreviewMod.tryConvertOfficeToPdfBase64(docPath, cacheDir, {
      sofficeOverride: "/fake/soffice",
      runConvert,
    }),
    OfficePreviewMod.tryConvertOfficeToPdfBase64(docPath, cacheDir, {
      sofficeOverride: "/fake/soffice",
      runConvert,
    }),
  ]);
  assert.equal(convertCalls, 1, "concurrent conversions for the same file must coalesce");
  assert.equal(b1, Buffer.from("%PDF-1.4\nhello").toString("base64"));
  assert.equal(b2, b1);

  // 2. Process-group timeout termination (no orphan grandchild process)
  if (process.platform !== "win32") {
    const sleeperScript = join(dir, "hang-soffice.sh");
    const childPidFile = join(dir, "grandchild.pid");
    await writeFile(sleeperScript, `#!/bin/sh\nsleep 30 &\necho $! > "${childPidFile}"\nwait\n`, {
      mode: 0o755,
    });
    const timeoutDoc = join(dir, "hang.docx");
    await writeFile(timeoutDoc, "hang");
    const timedOut = await OfficePreviewMod.tryConvertOfficeToPdfBase64(timeoutDoc, cacheDir, {
      sofficeOverride: sleeperScript,
      timeoutMs: 250,
    });
    assert.equal(timedOut, null);
    await new Promise((r) => setTimeout(r, 200));
    const rawPid = await readFile(childPidFile, "utf8").catch(() => "");
    const gpid = Number(rawPid.trim());
    if (Number.isInteger(gpid) && gpid > 0) {
      let alive = true;
      try {
        process.kill(gpid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `grandchild pid ${gpid} must be terminated on timeout`);
    }
  }

  // 3. prunePreviewCache respects protectedFileNames
  const pruneDir = join(dir, "prune-cache");
  await mkdir(pruneDir, { recursive: true });
  for (let i = 0; i < 65; i += 1) {
    await writeFile(join(pruneDir, `f-${String(i).padStart(3, "0")}.pdf`), "pdf");
  }
  await OfficePreviewMod.prunePreviewCache(pruneDir, new Set(["f-000.pdf"]));
  const stillThere = await readFile(join(pruneDir, "f-000.pdf"), "utf8");
  assert.equal(stillThere, "pdf", "active protected cache file must not be pruned");
});

test("R2-P2-09: IsolatedPdfPrint cleans up timer and emits zero unhandledRejection when loadURL fails", async (t) => {
  let unhandledCount = 0;
  const onUnhandled = () => {
    unhandledCount += 1;
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    mockElectron.loadUrlShouldReject = false;
  });

  mockElectron.loadUrlShouldReject = true;
  const prevDestroys = mockElectron.destroyCount;
  await assert.rejects(() => printHtmlToPdfBuffer("<html><body>hi</body></html>"), /ERR_LOAD_URL_ABORTED/);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mockElectron.destroyCount, prevDestroys + 1);
  assert.equal(unhandledCount, 0, "loadURL rejection must not leak unhandledRejection");
});

test("R3-P2-03: ScheduledContext.readExternalReference blocks sensitive files and dataDir paths inside approved dirs", async (t) => {
  const dir = await tempDir(t, "vl-b5-r3p203-");
  const dataDir = join(dir, "veloom-data");
  await mkdir(dataDir, { recursive: true });
  const envFile = join(dir, ".env");
  const keyFile = join(dir, "prod.key");
  const safeFile = join(dir, "notes.md");
  const dbFile = join(dataDir, "veloom.sqlite");
  await writeFile(envFile, "API_KEY=secret");
  await writeFile(keyFile, "PRIVATE KEY");
  await writeFile(safeFile, "# Safe notes");
  await writeFile(dbFile, "sqlite-data");

  assert.equal(await readExternalReference([dir], safeFile, { dataDir }), "# Safe notes");
  await assert.rejects(() => readExternalReference([dir], envFile, { dataDir }), /受保护敏感文件/);
  await assert.rejects(() => readExternalReference([dir], keyFile, { dataDir }), /受保护敏感文件/);
  await assert.rejects(() => readExternalReference([dir], dbFile, { dataDir }), /受保护路径/);
  await assert.rejects(
    () => readExternalReference([dir], safeFile, { dataDir, protectedFilePatterns: ["notes.md"] }),
    /受保护敏感文件/
  );
});

test("R3-P2-04: HTTP_PROXY env vars never override Electron DIRECT routing or disable web_fetch SSRF protection", async (t) => {
  const savedHttp = process.env.HTTP_PROXY;
  const savedHttps = process.env.HTTPS_PROXY;
  t.after(() => {
    if (savedHttp === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = savedHttp;
    if (savedHttps === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = savedHttps;
    mockElectron.resolveProxy = async () => "DIRECT";
  });

  process.env.HTTP_PROXY = "http://127.0.0.1:7890";
  process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
  mockElectron.resolveProxy = async () => "DIRECT";

  // Even when a host resolver would return true due to env vars, Electron DIRECT wins
  assert.equal(
    await resolveEffectiveProxyActive({
      targetUrl: "https://example.com/page",
      resolveProxyActive: async () => true,
    }),
    false
  );

  // When Electron actually routes through a proxy, resolveEffectiveProxyActive returns true
  mockElectron.resolveProxy = async () => "PROXY 127.0.0.1:7890";
  assert.equal(await resolveEffectiveProxyActive({ targetUrl: "https://example.com/page" }), true);

  // In WorkspaceTools web_fetch under Electron DIRECT + HTTP_PROXY env var, unresolvable host fails closed
  mockElectron.resolveProxy = async () => "DIRECT";
  const dir = await tempDir(t, "vl-b5-r3p204-");
  let fetchCalled = false;
  const toolset = await buildApiWorkspaceToolset({
    projectRoot: dir,
    projectName: "SSRFCheck",
    draftsDir: join(dir, "drafts"),
    listMcpServers: async () => [],
    authorize: async () => true,
    mcpFetch: async () => {
      fetchCalled = true;
      return new Response("should not bypass DNS", { status: 200 });
    },
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(() => toolset.dispose());
  const res = await toolset.executeTool("web_fetch", { url: "https://nonexistent.invalid/secret" });
  assert.equal(res.isError, true);
  assert.equal(fetchCalled, false, "must fail closed on DNS failure instead of falling back to proxy fetch");
});

test("R4-P2-06: DocumentReader/Spreadsheet/DocumentText handle UTF-16 CSV, bounded aggregate, UTF-8 BOM Markdown, GB18030 text, and size constants", async (t) => {
  assert.equal(MAX_DELIMITED_DOCUMENT_BYTES, 100 * 1024 * 1024);
  assert.equal(MAX_PDF_DOCUMENT_BYTES, 120 * 1024 * 1024);

  const dir = await tempDir(t, "vl-b5-r4p206-");

  // 1. UTF-16LE CSV with BOM (Excel Unicode Text)
  const utf16Csv = join(dir, "excel-utf16.csv");
  const csvContent = "Item,Amount\r\n咖啡,12\r\n绿茶,8\r\n";
  const utf16LeBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csvContent, "utf16le")]);
  await writeFile(utf16Csv, utf16LeBuf);

  assert.equal(decodeDelimitedBuffer(utf16LeBuf).startsWith("Item,Amount"), true);
  const preview = await readSpreadsheetPreview(utf16Csv);
  assert.deepEqual(preview.sheets[0]?.rows, [
    ["Item", "Amount"],
    ["咖啡", "12"],
    ["绿茶", "8"],
  ]);
  const agg = await readStructuredDocument({ filePath: utf16Csv, mode: "aggregate", range: "B2:B3" });
  assert.equal(JSON.parse(agg.text).sum, 20);

  // 2. Bounded aggregate excluded[] array with accurate excludedTotal
  const bigCsv = join(dir, "many-strings.csv");
  const rows = Array.from({ length: 350 }, (_, i) => `label-${i},${i + 1}`);
  await writeFile(bigCsv, rows.join("\n"), "utf8");
  const bigAgg = await readStructuredDocument({ filePath: bigCsv, mode: "aggregate" });
  const parsedAgg = JSON.parse(bigAgg.text) as {
    sum: number;
    excluded: string[];
    excludedTotal: number;
    excludedTruncated?: boolean;
  };
  assert.equal(parsedAgg.sum, (350 * 351) / 2);
  assert.equal(parsedAgg.excluded.length, 200);
  assert.equal(parsedAgg.excludedTotal, 350);
  assert.equal(parsedAgg.excludedTruncated, true);

  // 3. UTF-8 BOM Markdown heading recognition
  const bomMd = join(dir, "bom.md");
  await writeFile(
    bomMd,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# 首行标题\n正文内容\n", "utf8")])
  );
  const mdCatalog = await readStructuredDocument({ filePath: bomMd, mode: "catalog" });
  assert.ok(mdCatalog.text.includes("line:1 # 首行标题"), `BOM broke markdown heading: ${mdCatalog.text}`);

  // 4. GB18030 plain text support ("你好" in GB18030 = C4 E3 BA C3)
  const gbkTxt = join(dir, "gbk.txt");
  await writeFile(gbkTxt, Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
  const gbkRead = await readStructuredDocument({ filePath: gbkTxt });
  assert.equal(gbkRead.text, "你好\n");
});

test("R4-P2-07 & R1-P3-04: OfficeDeliverables handles large row counts without stack overflow, preserves '==' text, and LoomiBriefExport uses local date", async (t) => {
  // 150,000 rows would throw RangeError: Maximum call stack size exceeded with Math.max(...rows.map(...))
  const hugeRows = Array.from({ length: 150_000 }, (_, i) => (i === 149_999 ? [1, 2, 3, 4] : [1]));
  assert.equal(OfficeDeliverablesMod.maxColumnCount(2, hugeRows), 4);

  // Verify '==' / '===title' stay literal text while '=SUM(A1:A2)' becomes a formula
  const xlsxBuf = await OfficeDeliverablesMod.generateXlsxBuffer({
    sheets: [
      {
        name: "Check",
        headers: ["Col"],
        rows: [["=="], ["===title"], ["=   "], ["=SUM(B1:B2)"]],
      },
    ],
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxBuf as unknown as ExcelJS.Buffer);
  const ws = wb.getWorksheet("Check")!;
  assert.equal(ws.getCell("A2").value, "==");
  assert.equal(ws.getCell("A3").value, "===title");
  assert.equal(ws.getCell("A4").value, "=   ");
  assert.deepEqual(ws.getCell("A5").value, { formula: "SUM(B1:B2)" });

  // Verify LoomiBriefExport brief mode uses local date (not UTC toISOString())
  const dir = await tempDir(t, "vl-b5-r1p304-");
  const lite = new LoomLiteDb(join(dir, "lite.sqlite"));
  t.after(() => lite.close());
  const localMorning = new Date(2026, 4, 15, 0, 30, 0, 0);
  const expectedLocalYmd = `${localMorning.getFullYear()}-${String(localMorning.getMonth() + 1).padStart(2, "0")}-${String(localMorning.getDate()).padStart(2, "0")}`;
  lite.db
    .prepare(
      "INSERT INTO agent_turns (turn_id, domain, role, content_md, citations_json, created_at) VALUES (?, 'work', 'assistant_proactive', ?, '[]', ?)"
    )
    .run("brief:work:local-date", "早间简报正文", localMorning.getTime());
  const preview = previewLoomiBriefExport(lite.db, {
    scope: { mode: "brief", turnId: "brief:work:local-date" },
  });
  assert.equal(preview.ok, true);
  if (preview.ok) {
    assert.equal(preview.title, `${expectedLocalYmd} 每日简报`);
  }
});

test("R4-P2-08 & R4-P2-09: UTF-16 surrogate-safe slicing across tools and unified XML/HTML/part-path decoders", async (t) => {
  // Surrogate-safe slicing (😀 is U+1F600 surrogate pair, 📊 is U+1F4CA, 𠮷 is U+20BB7)
  const sample = "a📊b𠮷c😀";
  assert.equal(safeSliceUtf16(sample, 0, 2), "a");
  assert.equal(safeSliceUtf16("😀b", 0, 1), "😀");
  assert.equal(safeSliceUtf16(sample, 2, 5), "b");
  assert.equal(safeSliceUtf16(sample, 2, 6), "b𠮷");
  assert.equal(safeSliceUtf16(sample, -1), "");
  assert.equal(safeSliceUtf16(sample, -2), "😀");
  assert.equal(snapUtf16StartOffset(sample, 2), 3);

  // ScannedPdfFallback assessPdfTextLayer truncation does not split surrogates
  const assessed = assessPdfTextLayer([{ number: 1, totalPages: 1, text: `${"x".repeat(60)}📊tail` }], 70);
  assert.ok(assessed.extractedText && !hasLoneSurrogate(assessed.extractedText));

  // WorkspaceTools read_project_file pagination never produces lone surrogates
  const dir = await tempDir(t, "vl-b5-r4p208-");
  const emojiFile = join(dir, "emoji.txt");
  await writeFile(emojiFile, sample, "utf8");
  const toolset = await buildApiWorkspaceToolset({
    projectRoot: dir,
    projectName: "Emoji",
    draftsDir: join(dir, "drafts"),
    listMcpServers: async () => [],
    authorize: async () => true,
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(() => toolset.dispose());

  let offset = 0;
  let rebuilt = "";
  for (let i = 0; i < 10; i += 1) {
    const res = await toolset.executeTool("read_project_file", {
      path: "emoji.txt",
      offset,
      maxChars: 2,
    });
    assert.equal(res.isError, undefined);
    const body = res.outputText.split("\n…（已返回字符")[0]!;
    assert.equal(hasLoneSurrogate(body), false, `page ${i} contained lone surrogate`);
    rebuilt += body;
    const nextMatch = /offset:\s*(\d+)/.exec(res.outputText);
    if (!nextMatch) break;
    offset = Number(nextMatch[1]);
  }
  assert.equal(rebuilt, sample);

  // R4-P2-09: unified single-pass XML/HTML decoders & stack-based path normalizer
  assert.equal(decodeXmlEntities("&#38;lt;"), "&lt;");
  assert.equal(OfficePreviewMod.decodeXmlEntities("&#38;lt;"), "&lt;");
  assert.equal(decodeHtmlEntities("&#38;lt;&nbsp;&quot;&#20013;&apos;"), "&lt; \"中'");
  assert.equal(normalizeOfficePartPath("../../docProps/core.xml", "ppt/slides"), "docProps/core.xml");
  assert.equal(
    OfficePreviewMod.normalizePptxTargetPath("../../docProps/core.xml", "ppt/slides"),
    "docProps/core.xml"
  );
  assert.equal(normalizePptxPartPath("../../docProps/core.xml", "ppt/slides"), "docProps/core.xml");
});

test("R2-P3-02 & R4-P3-03: Write lock path key normalization (NFC + platform case-folding) and dead export removal", () => {
  // NFC vs NFD and platform case-folding
  const nfc = "/tmp/Café/Report.xlsx";
  const nfd = "/tmp/Cafe\u0301/REPORT.XLSX";
  assert.equal(
    DirectoryWriteLockMod.normalizeWriteLockPathKey(nfc, "darwin"),
    DirectoryWriteLockMod.normalizeWriteLockPathKey(nfd, "darwin")
  );
  assert.equal(
    DirectoryWriteLockMod.normalizeWriteLockPathKey("C:\\Users\\Alice\\Book.XLSX", "win32"),
    DirectoryWriteLockMod.normalizeWriteLockPathKey("c:/users/alice/book.xlsx", "win32")
  );
  assert.notEqual(
    DirectoryWriteLockMod.normalizeWriteLockPathKey("/tmp/Foo.xlsx", "linux"),
    DirectoryWriteLockMod.normalizeWriteLockPathKey("/tmp/foo.xlsx", "linux")
  );
  assert.equal(
    DirectoryWriteLockMod.normalizeWriteLockPathKey("/tmp/Café.xlsx", "linux"),
    DirectoryWriteLockMod.normalizeWriteLockPathKey("/tmp/Cafe\u0301.xlsx", "linux")
  );

  // R4-P3-03: verify dead exports are gone while live exports remain
  for (const key of ["withDirectoryWriteLock", "directoryWriteLockFilename"])
    assert.equal(key in DirectoryWriteLockMod, false);
  for (const key of ["exportableDocuments", "exportableProposal", "proposalMarkdown"])
    assert.equal(key in LoomExportMod, false);
  assert.equal(typeof LoomExportMod.isLoomExport, "function");
  assert.equal("extractOfficePlainText" in OfficePreviewMod, false);
  assert.equal("OFFICE_DELIVERABLE_ALIGNMENT" in OfficeDeliverablesMod, false);
  for (const key of [
    "WELCOME_GREETING_CURSOR_KEY",
    "WELCOME_PIGGYBACK_MARKER",
    "shouldRefreshWelcomeGreeting",
    "parseWelcomeGreetingCandidates",
    "extractPiggybackWelcomeGreetings",
  ]) {
    assert.equal(key in WelcomeGreetingMod, false);
  }
  assert.equal(typeof WelcomeGreetingMod.buildWelcomeContextSnapshot, "function");
});
