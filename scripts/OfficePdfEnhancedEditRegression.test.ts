import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PdfWorkbenchEditInput, PdfWorkbenchEditResult } from "@veloom/shared";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { degrees, PDFDocument, PDFName, StandardFonts } from "pdf-lib";
import { stageOfficeEditDraft } from "../apps/desktop/src/OfficeDraftStaging.js";
import { appendStandardPdfAnnotation, extractPdfAnnotations } from "../apps/desktop/src/PdfLibHelpers.js";
import {
  applyPdfFreeTextItems,
  applyPdfRedactedPages,
  applyPdfStampItems,
} from "../apps/desktop/src/PdfOverlayDrawHelpers.js";
import { registerPdfWorkbenchIpc } from "../apps/desktop/src/PdfWorkbenchIpc.js";
import { editDelimitedBuffer, editDelimitedInPlace } from "../packages/shared/src/DelimitedInPlaceEditor.js";
import { editDocxInPlace, editXlsxInPlace } from "../packages/shared/src/OfficeInPlaceEditor.js";
import { editPptxInPlace } from "../packages/shared/src/PptxInPlaceEditor.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

const TINY_PNG_RED_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TINY_PNG_BLUE_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function makeTempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function createMinimalDocx(documentXml: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`
  );
  zip.file("word/document.xml", documentXml);
  return zip.generateAsync({ type: "nodebuffer" });
}

test("Word enhanced ops: insert_table_row, delete_table_row (incl. vMerge/last-row guards), and move_paragraph (incl. sectPr guard)", async () => {
  const dir = await makeTempDir("veloom-docx-enh-");
  try {
    const file = join(dir, "sample.docx");
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Para One</w:t></w:r></w:p>
    <w:p><w:r><w:t>Para Two</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>H1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>H2</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>A2</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
    <w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>Section Anchor</w:t></w:r></w:p>
  </w:body>
</w:document>`;
    await writeFile(file, await createMinimalDocx(xml));

    const res = await editDocxInPlace(file, [
      { op: "move_paragraph", matchText: "Para One", direction: "down" },
      { op: "insert_table_row", tableIndex: 0, afterRowIndex: 1, cells: ["B1", "B2"] },
      { op: "delete_table_row", tableIndex: 0, rowIndex: 1 },
    ]);
    assert.equal(res.appliedOps, 3);
    assert.equal((res.warnings ?? []).length, 0);

    const outZip = await JSZip.loadAsync(await readFile(file));
    const outXml = await outZip.file("word/document.xml")!.async("string");
    assert.ok(outXml.indexOf("Para Two") < outXml.indexOf("Para One"));
    assert.ok(outXml.includes("B1") && outXml.includes("B2"));
    assert.ok(!outXml.includes("A1"));

    // Guard: sectPr paragraph refuses to move
    const sectRes = await editDocxInPlace(file, [
      { op: "move_paragraph", matchText: "Section Anchor", direction: "up" },
    ]);
    assert.equal(sectRes.appliedOps, 0);
    assert.ok((sectRes.warnings ?? []).length > 0);

    // Guard: cannot delete last remaining row
    await editDocxInPlace(file, [{ op: "delete_table_row", tableIndex: 0, rowIndex: 1 }]);
    const lastRowRes = await editDocxInPlace(file, [{ op: "delete_table_row", tableIndex: 0, rowIndex: 0 }]);
    assert.equal(lastRowRes.appliedOps, 0);
    assert.ok((lastRowRes.warnings ?? []).length > 0);

    // Guard: vMerge row refuses delete
    const vMergeFile = join(dir, "vmerge.docx");
    await writeFile(
      vMergeFile,
      await createMinimalDocx(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:tbl>
      <w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>M</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t></w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`)
    );
    const vMergeRes = await editDocxInPlace(vMergeFile, [
      { op: "delete_table_row", tableIndex: 0, rowIndex: 0 },
    ]);
    assert.equal(vMergeRes.appliedOps, 0);
    assert.ok((vMergeRes.warnings ?? []).length > 0);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("Excel enhanced ops: insert_cols, delete_cols (formulas/merges/<cols>/filter), and delete_sheet (incl. cross-sheet fail-closed & last-sheet guard)", async () => {
  const dir = await makeTempDir("veloom-xlsx-enh-");
  try {
    const file = join(dir, "book.xlsx");
    const wb = new ExcelJS.Workbook();
    const s1 = wb.addWorksheet("Data");
    s1.getColumn(1).width = 18;
    s1.getColumn(2).width = 12;
    s1.getColumn(3).width = 20;
    s1.getCell("A1").value = "Item";
    s1.getCell("B1").value = "Price";
    s1.getCell("C1").value = "Qty";
    s1.getCell("A2").value = "Widget";
    s1.getCell("B2").value = 10;
    s1.getCell("C2").value = 3;
    s1.getCell("D2").value = { formula: "B2*C2" };
    s1.autoFilter = "A1:D2";
    s1.mergeCells("A3:C3");

    const s2 = wb.addWorksheet("Ref");
    s2.getCell("A1").value = { formula: "Data!B2" };
    const s3 = wb.addWorksheet("Scratch");
    s3.getCell("A1").value = "temp";
    await wb.xlsx.writeFile(file);

    // Fail-closed: deleting Data while Ref references Data!B2 must fail
    await assert.rejects(() => editXlsxInPlace(file, [{ op: "delete_sheet", sheet: "Data" }]), /Ref!A1/);

    // Deleting unreferenced Scratch succeeds
    const okDel = await editXlsxInPlace(file, [{ op: "delete_sheet", sheet: "Scratch" }]);
    assert.equal(okDel.ok, true);
    assert.equal(okDel.appliedOps, 1);

    // Insert column before B (shifts Price -> C, Qty -> D, formula -> E2 = C2*D2, merge A3:D3)
    const insCol = await editXlsxInPlace(file, [
      { op: "insert_cols", sheet: "Data", beforeCol: 2, count: 1 },
    ]);
    assert.equal(insCol.ok, true);
    assert.equal(insCol.appliedOps, 1);

    let outZip = await JSZip.loadAsync(await readFile(file));
    let sheet1Xml = await outZip.file("xl/worksheets/sheet1.xml")!.async("string");
    assert.ok(sheet1Xml.includes('ref="A3:D3"'), `mergeCell should expand to A3:D3, got: ${sheet1Xml}`);
    assert.ok(sheet1Xml.includes("C2*D2"), `formula should shift to C2*D2, got: ${sheet1Xml}`);

    // Delete newly inserted column B (shifts back C -> B, D -> C, E2 -> D2)
    const delCol = await editXlsxInPlace(file, [{ op: "delete_cols", sheet: "Data", startCol: 2, count: 1 }]);
    assert.equal(delCol.ok, true);
    outZip = await JSZip.loadAsync(await readFile(file));
    sheet1Xml = await outZip.file("xl/worksheets/sheet1.xml")!.async("string");
    assert.ok(sheet1Xml.includes("B2*C2"), `formula should shift back to B2*C2, got: ${sheet1Xml}`);
    assert.ok(sheet1Xml.includes('ref="A3:C3"'), "mergeCell should shrink back to A3:C3");

    // Structured table fail-closed guard
    const tblFile = join(dir, "table.xlsx");
    const twb = new ExcelJS.Workbook();
    const ts = twb.addWorksheet("T");
    ts.addTable({
      name: "Sales",
      ref: "A1",
      headerRow: true,
      columns: [{ name: "A" }, { name: "B" }],
      rows: [[1, 2]],
    });
    await twb.xlsx.writeFile(tblFile);
    await assert.rejects(() =>
      editXlsxInPlace(tblFile, [{ op: "delete_cols", sheet: "T", startCol: 1, count: 1 }])
    );

    // Last-sheet guard
    await assert.rejects(() => editXlsxInPlace(tblFile, [{ op: "delete_sheet", sheet: "T" }]));
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("CSV/TSV DelimitedInPlaceEditor edits >250 rows losslessly preserving BOM and CRLF", async () => {
  const dir = await makeTempDir("veloom-csv-enh-");
  try {
    const csvPath = join(dir, "big.csv");
    const lines = ["id,name,score"];
    for (let i = 1; i <= 260; i += 1) {
      lines.push(`${i},Row${i},${i * 10}`);
    }
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const original = Buffer.concat([bom, Buffer.from(lines.join("\r\n") + "\r\n", "utf8")]);
    await writeFile(csvPath, original);

    const res = await editDelimitedInPlace(csvPath, [
      { op: "set_cell", cell: "B241", value: "UpdatedRow240" },
      { op: "insert_cols", beforeCol: 2, count: 1 },
      { op: "set_cell", cell: "B1", value: "tag" },
      { op: "delete_rows", startRow: 2, count: 1 },
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.appliedOps, 4);

    const out = await readFile(csvPath);
    assert.deepEqual([...out.subarray(0, 3)], [0xef, 0xbb, 0xbf], "BOM should be preserved");
    const text = out.subarray(3).toString("utf8");
    assert.ok(text.includes("\r\n"), "CRLF should be preserved");
    assert.ok(text.includes("240,,UpdatedRow240,2400"), "Row 240 must be edited without preview truncation");
    assert.ok(text.includes("260,,Row260,2600"), "Row 260 must remain intact");

    // Buffer helper for saveAsCopy leaves original unchanged
    const copyRes = await editDelimitedBuffer(original, ".csv", [
      { op: "delete_cols", startCol: 3, count: 1 },
    ]);
    assert.equal(copyRes.ok, true);
    assert.ok(copyRes.buffer.subarray(3).toString("utf8").startsWith("id,name\r\n"));
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

async function createMinimalPptxTwoSlidesSharingImage(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`
  );
  zip.file(
    "ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId2"/>
  </p:sldIdLst>
</p:presentation>`
  );
  zip.file(
    "ppt/_rels/presentation.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>`
  );
  const slideRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>`;
  zip.file("ppt/slides/_rels/slide1.xml.rels", slideRels);
  zip.file("ppt/slides/_rels/slide2.xml.rels", slideRels);
  zip.file("ppt/media/image1.png", Buffer.from(TINY_PNG_RED_B64, "base64"));

  zip.file(
    "ppt/slides/slide1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:pic><p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill></p:pic>
    <p:graphicFrame><a:graphic><a:graphicData><a:tbl>
      <a:tr>
        <a:tc gridSpan="2"><a:txBody><a:p><a:r><a:t>MergedHeader</a:t></a:r></a:p></a:txBody></a:tc>
        <a:tc hMerge="1"><a:txBody><a:p><a:r><a:t></a:t></a:r></a:p></a:txBody></a:tc>
      </a:tr>
      <a:tr>
        <a:tc><a:txBody><a:p><a:r><a:t>Cell0</a:t></a:r></a:p></a:txBody></a:tc>
        <a:tc><a:txBody><a:p><a:r><a:t>Cell1</a:t></a:r></a:p></a:txBody></a:tc>
      </a:tr>
    </a:tbl></a:graphicData></a:graphic></p:graphicFrame>
  </p:spTree></p:cSld>
</p:sld>`
  );
  zip.file(
    "ppt/slides/slide2.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:pic><p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill></p:pic>
  </p:spTree></p:cSld>
</p:sld>`
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

test("PowerPoint enhanced ops: update_table_cell (incl. hMerge guard) and replace_image (fresh media part keeping sibling untouched)", async () => {
  const dir = await makeTempDir("veloom-pptx-enh-");
  try {
    const file = join(dir, "deck.pptx");
    await writeFile(file, await createMinimalPptxTwoSlidesSharingImage());

    const res = await editPptxInPlace(file, [
      {
        op: "update_table_cell",
        slideNumber: 1,
        tableIndex: 0,
        rowIndex: 1,
        colIndex: 1,
        text: "UpdatedCell1",
      },
      {
        op: "replace_image",
        slideNumber: 1,
        imageIndex: 0,
        dataBase64: TINY_PNG_BLUE_B64,
        mimeType: "image/png",
      },
    ]);
    assert.equal(res.appliedOps, 2);
    assert.equal((res.warnings ?? []).length, 0);

    const outZip = await JSZip.loadAsync(await readFile(file));
    const slide1Xml = await outZip.file("ppt/slides/slide1.xml")!.async("string");
    assert.ok(slide1Xml.includes("UpdatedCell1"));
    const slide1Rels = await outZip.file("ppt/slides/_rels/slide1.xml.rels")!.async("string");
    const slide2Rels = await outZip.file("ppt/slides/_rels/slide2.xml.rels")!.async("string");
    assert.ok(
      slide1Rels.includes("image2.png"),
      `slide1 should point to fresh image2.png, got ${slide1Rels}`
    );
    assert.ok(slide2Rels.includes("image1.png"), "sibling slide2 must keep referencing image1.png");
    const img1 = await outZip.file("ppt/media/image1.png")!.async("nodebuffer");
    const img2 = await outZip.file("ppt/media/image2.png")!.async("nodebuffer");
    assert.deepEqual(img1, Buffer.from(TINY_PNG_RED_B64, "base64"));
    assert.deepEqual(img2, Buffer.from(TINY_PNG_BLUE_B64, "base64"));

    // Guard: hMerge continuation cell rejected
    const guardMerge = await editPptxInPlace(file, [
      { op: "update_table_cell", slideNumber: 1, tableIndex: 0, rowIndex: 0, colIndex: 1, text: "Bad" },
    ]);
    assert.equal(guardMerge.appliedOps, 0);
    assert.ok((guardMerge.warnings ?? []).length > 0);

    // Guard: invalid magic bytes rejected
    await assert.rejects(() =>
      editPptxInPlace(file, [
        {
          op: "replace_image",
          slideNumber: 1,
          imageIndex: 0,
          dataBase64: Buffer.from("not-a-png").toString("base64"),
          mimeType: "image/png",
        },
      ])
    );
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("PDF enhanced ops: multi-color QuadPoints round-trip, free text on rotated page, PNG stamp, true redaction, and undo_last snapshot restore", async () => {
  const dir = await makeTempDir("veloom-pdf-enh-");
  const dataDir = await makeTempDir("veloom-pdf-data-");
  try {
    // 1. Multi-color highlight/underline/strikeout with multi-line QuadPoints
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const p1 = doc.addPage([600, 800]);
    p1.drawText("Secret line on page 1", { x: 40, y: 700, size: 12, font });
    const p2 = doc.addPage([600, 800]);
    p2.setRotation(degrees(90));
    p2.drawText("Vector text on untouched page 2", { x: 60, y: 400, size: 12, font });

    appendStandardPdfAnnotation(doc, p1, {
      kind: "underline",
      color: "green",
      rect: [40, 690, 220, 710],
      quadRects: [
        [40, 700, 180, 715],
        [40, 680, 160, 695],
      ],
      contents: "check line",
      author: "Tester",
    });
    appendStandardPdfAnnotation(doc, p1, {
      kind: "strikeout",
      color: "red",
      rect: [40, 650, 140, 665],
      contents: "remove this",
      author: "Tester",
    });
    const drawnText = await applyPdfFreeTextItems(doc, [
      { page: 2, x: 0.2, y: 0.3, text: "Hello Rotated", fontSizePt: 14, color: "blue" },
    ]);
    assert.equal(drawnText, 1);

    const drawnStamp = await applyPdfStampItems(doc, [
      {
        page: 1,
        rect: { x: 0.5, y: 0.7, w: 0.2, h: 0.08 },
        dataBase64: TINY_PNG_RED_B64,
        mimeType: "image/png",
      },
    ]);
    assert.equal(drawnStamp, 1);

    await assert.rejects(
      () =>
        applyPdfStampItems(doc, [
          {
            page: 1,
            rect: { x: 0.1, y: 0.1, w: 0.1, h: 0.1 },
            dataBase64: Buffer.from("bad").toString("base64"),
            mimeType: "image/png",
          },
        ]),
      /PNG/
    );

    const roundTrip = await PDFDocument.load(await doc.save());
    const extracted = extractPdfAnnotations(roundTrip);
    assert.equal(extracted.length, 2);
    assert.equal(extracted[0]?.kind, "underline");
    assert.equal(extracted[0]?.color, "green");
    assert.equal(extracted[0]?.rects?.length, 2);
    assert.equal(extracted[1]?.kind, "strikeout");
    assert.equal(extracted[1]?.color, "red");

    // 2. Redaction destroys content stream on page 1 while preserving vector page 2
    const redactedDoc = await applyPdfRedactedPages(roundTrip, [{ page: 1, pngBase64: TINY_PNG_BLUE_B64 }]);
    assert.equal(redactedDoc.getPageCount(), 2);
    assert.equal(redactedDoc.getPage(0).node.Annots()?.size() ?? 0, 0);
    const p1StreamRef = redactedDoc.getPage(0).node.lookup(PDFName.of("Contents"));
    assert.ok(p1StreamRef);
    const p1Raw = Buffer.from(await redactedDoc.save()).toString("latin1");
    assert.ok(!p1Raw.includes("Secret line on page 1"), "Redacted page text must not remain in PDF");
    assert.ok(redactedDoc.getPage(1).getRotation().angle === 90, "Untouched page 2 retains vector state");

    // 3. undo_last snapshot restore + stale revision rejection via registerPdfWorkbenchIpc
    const pdfPath = join(dir, "undo.pdf");
    const origBytes = await doc.save();
    await writeFile(pdfPath, origBytes);
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const mockHandle = ((channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, fn);
    }) as unknown as Parameters<typeof registerPdfWorkbenchIpc>[1];
    registerPdfWorkbenchIpc(
      {
        dataDir,
        configStore: { getPermissionPolicy: async () => null },
        authorizedChatLocalPaths: new Set(),
        selectedExternalPaths: new Set(),
      } as unknown as Parameters<typeof registerPdfWorkbenchIpc>[0],
      mockHandle,
      async (target) => target
    );

    const inspectFn = handlers.get("veloom:files:inspectPdf")!;
    const editFn = handlers.get("veloom:files:editPdf")!;
    const before = (await inspectFn(null, pdfPath, dir)) as {
      revision: string;
      canUndo: boolean;
      annotations: unknown[];
    };
    assert.equal(before.canUndo, false);

    const addInput: PdfWorkbenchEditInput = {
      action: "annotate",
      filePath: pdfPath,
      projectRoot: dir,
      expectedRevision: before.revision,
      annotation: {
        page: 1,
        kind: "highlight",
        color: "blue",
        rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.05 },
        note: "added note",
      },
    };
    const afterEdit = (await editFn(null, addInput)) as PdfWorkbenchEditResult;
    assert.equal(afterEdit.ok, true);
    assert.equal(afterEdit.canUndo, true);

    // Stale revision rejected
    const staleUndo = (await editFn(null, {
      action: "undo_last",
      filePath: pdfPath,
      projectRoot: dir,
      expectedRevision: before.revision,
    })) as PdfWorkbenchEditResult;
    assert.equal(staleUndo.ok, false);
    assert.equal(staleUndo.conflict, true);

    // Matching revision restores original bytes cleanly
    const okUndo = (await editFn(null, {
      action: "undo_last",
      filePath: pdfPath,
      projectRoot: dir,
      expectedRevision: afterEdit.revision,
    })) as PdfWorkbenchEditResult;
    assert.equal(okUndo.ok, true);
    assert.equal(okUndo.canUndo, false);
    assert.deepEqual(await readFile(pdfPath), Buffer.from(origBytes));
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
    await moveToSystemTrash(dataDir).catch(() => {});
  }
});

test("PowerPoint review includes a removed image-only slide and an image replacement alongside table edits", async (t) => {
  const projectRoot = await makeTempDir("ReviewPptx");
  t.after(() => moveToSystemTrash(projectRoot).catch(() => {}));
  const data = await createMinimalPptxTwoSlidesSharingImage();
  const rawPath = "deck.pptx";
  await writeFile(join(projectRoot, rawPath), data);
  const rows: string[] = [];
  const result = await stageOfficeEditDraft({
    tool: "veloom_edit_pptx",
    projectRoot,
    draftsDir: join(projectRoot, "Drafts"),
    rawPath,
    ops: [
      {
        op: "update_table_cell",
        slideNumber: 1,
        tableIndex: 0,
        rowIndex: 1,
        colIndex: 1,
        text: "UpdatedCell1",
      },
      {
        op: "replace_image",
        slideNumber: 1,
        imageIndex: 0,
        dataBase64: TINY_PNG_BLUE_B64,
        mimeType: "image/png",
      },
      { op: "delete_slide", slideNumber: 2 },
    ],
    onDraftProposed: (d) => {
      for (const r of d.officeMeta!.diffRows) rows.push([r.anchor, r.kind, r.before, r.after].join(" "));
    },
  });
  assert.ok(!result.isError, result.outputText);
  assert.ok(rows.some((r) => r.includes("Slide 2 removed")));
  assert.ok(rows.some((r) => r.includes("Slide 1") && r.includes("图片")));
  assert.ok(rows.some((r) => r.includes("UpdatedCell1")));
  assert.deepEqual(await readFile(join(projectRoot, rawPath)), data);
});
