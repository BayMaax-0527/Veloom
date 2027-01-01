import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { DOMParser } from "@xmldom/xmldom";
import type { WebContents } from "electron";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { BrowserBridge } from "../apps/desktop/src/BrowserBridge.js";
import { ALLOWED_BROWSER_BRIDGE_PARTITION } from "../apps/desktop/src/BrowserBridgePolicy.js";
import {
  parseSmtpAuthMechanisms,
  submitReply,
  submitStandaloneMail,
} from "../apps/desktop/src/CoreDeliveryMail.js";
import { mailBinding } from "../apps/desktop/src/CoreMail.js";
import { officeDigest } from "../apps/desktop/src/LiteFileOffice.js";
import {
  closeLocalHtmlPreviewServer,
  serveLocalHtmlPreview,
} from "../apps/desktop/src/LocalHtmlPreviewServer.js";
import { editOfficeArgsSchema } from "../apps/desktop/src/OfficeEditSchema.js";
import {
  assessOfficePdfCjkFidelity,
  parseMammothHtmlToBlocks,
  readPdfPages,
  readWordBlocks,
  resolveOfficePdfJsAssetOptions,
} from "../apps/desktop/src/OfficePreview.js";
import { PortableRuntimeInstaller } from "../apps/desktop/src/PortableRuntimeInstaller.js";
import { resolvePortableRuntimePaths } from "../apps/desktop/src/PortableRuntimeManifest.js";
import { PortableRuntimeService } from "../apps/desktop/src/PortableRuntimeService.js";
import { hash } from "../packages/context-loom/src/core/Contracts.js";
import { mailOutput } from "../packages/context-loom/src/core/DeliveryPrimitives.js";
import {
  deleteDocxParagraph,
  insertDocxParagraphAfter,
  replaceDocxBlockText,
} from "../packages/shared/src/DocxBlockOps.js";
import type { MailAccountConfig } from "../packages/shared/src/OfficeConnectorTypes.js";
import {
  editDocxBuffer,
  editXlsxBuffer,
  validateExcelSheetName,
} from "../packages/shared/src/OfficeInPlaceEditor.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES,
  readBoundedZipBuffer,
} from "../packages/shared/src/SafeOfficeZip.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

const execFileAsync = promisify(execFile);
const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

function assertWellFormedXml(xml: string, context: string): void {
  const errs: string[] = [];
  new DOMParser({
    errorHandler: {
      warning: (m) => errs.push(String(m)),
      error: (m) => errs.push(String(m)),
      fatalError: (m) => errs.push(String(m)),
    },
  }).parseFromString(xml, "application/xml");
  assert.equal(errs.length, 0, `${context} produced malformed XML: ${errs.join("; ")}`);
}

async function buildMinimalDocxBuffer(documentBodyInnerXml: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body>${documentBodyInnerXml}<w:sectPr/></w:body></w:document>`
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function patchWorksheetXml(baseBuf: Buffer, mutate: (xml: string) => string): Promise<Buffer> {
  const zip = await JSZip.loadAsync(baseBuf);
  const xml = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
  zip.file("xl/worksheets/sheet1.xml", mutate(xml));
  return zip.generateAsync({ type: "nodebuffer" });
}

async function startTcpServer(t: TestContext, onConn: (socket: Socket) => void): Promise<number> {
  const sockets: Socket[] = [];
  const srv = createTcpServer((socket) => {
    sockets.push(socket);
    onConn(socket);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => {
    for (const s of sockets) s.destroy();
    srv.close();
  });
  return (srv.address() as AddressInfo).port;
}

// R1-P1-07: DocxBlockOps XML/run preservation & vertical table merge alignment
test("R1-P1-07: DocxBlockOps preserves drawings/bookmarks/comments/footnotes/hyperlinks/sectPr, avoids pPr/rPr cross-capture, and handles non-self-closing pStyle", () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body>
  <w:p>
    <w:pPr><w:pStyle w:val="Normal"></w:pStyle><w:rPr><w:ins w:id="99" w:author="Rev"/><w:i/></w:rPr></w:pPr>
    <w:bookmarkStart w:id="1" w:name="bm1"/><w:commentRangeStart w:id="2"/>
    <w:r><w:rPr><w:b/></w:rPr><w:t>Rich para</w:t></w:r>
    <w:r><w:drawing><w:txbxContent><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>BoxText</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r>
    <w:r><w:footnoteReference w:id="3"/></w:r>
    <w:commentRangeEnd w:id="2"/><w:r><w:commentReference w:id="2"/></w:r><w:bookmarkEnd w:id="1"/>
  </w:p>
  <w:p>
    <w:r><w:drawing><w:txbxContent><w:p><w:pPr><w:pStyle w:val="InnerStyle"/></w:pPr><w:r><w:t>Nested</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r>
    <w:r><w:t>NoOuterPPr</w:t></w:r>
  </w:p>
  <w:p><w:r><w:t>Visit </w:t></w:r><w:hyperlink r:id="rId5"><w:r><w:t>Veloom</w:t></w:r></w:hyperlink><w:r><w:t> today</w:t></w:r></w:p>
  <w:p><w:pPr><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:pPr><w:r><w:t>Section break para</w:t></w:r></w:p>
  <w:p><w:r><w:t>After section</w:t></w:r></w:p>
</w:body></w:document>`;

  const r1 = replaceDocxBlockText(docXml, "Rich para", "Updated rich", 0, 2);
  assert.equal(r1.changed, true);
  assertWellFormedXml(r1.xml, "rich para update");
  assert.ok(!r1.xml.includes("</w:pStyle>"));
  assert.ok(r1.xml.includes('w:val="Heading2"'));
  for (const token of [
    "<w:drawing>",
    "BoxText",
    "<w:bookmarkStart",
    "<w:bookmarkEnd",
    "<w:commentRangeStart",
    "<w:commentReference",
    "<w:footnoteReference",
  ]) {
    assert.ok(r1.xml.includes(token), `Missing preserved node: ${token}`);
  }
  assert.ok(
    !/<w:r><w:rPr>[\s\S]*?<w:ins\b[\s\S]*?<\/w:rPr><w:t[^>]*>Updated rich<\/w:t><\/w:r>/.test(r1.xml)
  );
  assert.ok(/<w:r><w:rPr><w:b\/><\/w:rPr><w:t[^>]*>Updated rich<\/w:t><\/w:r>/.test(r1.xml));

  const r2 = replaceDocxBlockText(r1.xml, "NoOuterPPr", "Clean outer", 0);
  assert.equal(r2.changed, true);
  assertWellFormedXml(r2.xml, "no outer pPr");
  assert.equal((r2.xml.match(/InnerStyle/g) ?? []).length, 1);

  const r3 = replaceDocxBlockText(r2.xml, "Visit Veloom today", "Try Veloom tomorrow", 0);
  assert.equal(r3.changed, true);
  assert.ok(r3.xml.includes('<w:hyperlink r:id="rId5">'));
  const r3Refused = replaceDocxBlockText(r3.xml, "Try Veloom tomorrow", "Completely unrelated text", 0);
  assert.equal(r3Refused.changed, false);
  assert.match(r3Refused.warning ?? "", /超链接/);

  const r4 = deleteDocxParagraph(r3.xml, "Section break para", 0);
  assert.equal(r4.deleted, true);
  assertWellFormedXml(r4.xml, "delete sectPr para");
  assert.ok(!r4.xml.includes("Section break para") && r4.xml.includes("<w:sectPr><w:pgSz"));

  const firstSectDoc = `<w:document xmlns:w="${W_NS}"><w:body><w:p><w:pPr><w:sectPr><w:pgSz w:w="12240"/></w:sectPr></w:pPr><w:r><w:t>FirstBreak</w:t></w:r></w:p></w:body></w:document>`;
  const r5 = deleteDocxParagraph(firstSectDoc, "FirstBreak", 0);
  assert.equal(r5.deleted, true);
  assertWellFormedXml(r5.xml, "delete first sectPr para");
  assert.ok(!r5.xml.includes("FirstBreak") && r5.xml.includes("<w:sectPr><w:pgSz"));
});

test("R1-P1-07: Word vertical/horizontal table merges align between OfficePreview and DocxBlockOps, preserving multi-paragraph cells and protecting nested tables", async (t) => {
  const dir = await makeTempDir(t, "veloom-r1-p1-07-tbl-");
  const tableBodyXml = `<w:tbl>
    <w:tr>
      <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>DeptA</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>Alice</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>Line1</w:t></w:r></w:p><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>Line2</w:t></w:r></w:p></w:tc>
    </w:tr>
    <w:tr>
      <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
      <w:tc><w:p><w:r><w:t>Bob</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>HasNested</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>InnerCell</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p/></w:tc>
    </w:tr>
  </w:tbl>`;

  const htmlBlocks = parseMammothHtmlToBlocks(
    `<table><tr><td rowspan="2"><p>DeptA</p></td><td><p>Alice</p></td></tr><tr><td><p>Bob</p></td></tr></table>`
  );
  assert.deepEqual(htmlBlocks[0]?.rows, [
    ["DeptA", "Alice"],
    ["", "Bob"],
  ]);

  const docxBuf = await buildMinimalDocxBuffer(tableBodyXml);
  const docxPath = join(dir, "merged.docx");
  await writeFile(docxPath, docxBuf);

  const tblBefore = (await readWordBlocks(docxPath)).blocks.find((b) => b.type === "table");
  assert.equal(tblBefore?.rows?.[1]?.[0], "");
  assert.equal(tblBefore?.rows?.[1]?.[1], "Bob");

  const edited = await editDocxBuffer(docxBuf, [
    { op: "update_table_cell", tableIndex: 0, rowIndex: 1, colIndex: 1, text: "BobUpdated" },
    { op: "update_table_cell", tableIndex: 0, rowIndex: 0, colIndex: 2, text: "NewLine1\nNewLine2" },
    { op: "update_table_cell", tableIndex: 0, rowIndex: 1, colIndex: 0, text: "ShouldRefuse" },
    { op: "update_table_cell", tableIndex: 0, rowIndex: 1, colIndex: 2, text: "ShouldNotWipeNested" },
  ]);
  assert.equal(edited.appliedOps, 2);
  assert.equal(edited.warnings.length, 2);
  assert.ok(edited.warnings.some((w) => w.includes("纵向合并")));
  assert.ok(edited.warnings.some((w) => w.includes("嵌套表格")));

  const afterXml = await (await JSZip.loadAsync(edited.buffer)).file("word/document.xml")!.async("string");
  assertWellFormedXml(afterXml, "merged table edit");
  assert.ok(afterXml.includes("BobUpdated") && !afterXml.includes("ShouldRefuse"));
  assert.ok(afterXml.includes("InnerCell") && afterXml.includes('<w:jc w:val="right"/>'));
  assert.ok(afterXml.includes("NewLine1") && afterXml.includes("NewLine2"));
});

// R1-P1-14: Word insert_paragraph_after afterTableIndex & atStart backend
test("R1-P1-14: Docx insert_paragraph_after supports afterTableIndex ([Table0,New,P1], [Table0,New,Table1]) and atStart", async (t) => {
  const dir = await makeTempDir(t, "veloom-r1-p1-14-");
  const parseOp = (op: Record<string, unknown>) =>
    editOfficeArgsSchema.safeParse([
      { kind: "docx", filePath: "/tmp/a.docx", projectRoot: "/tmp", ops: [op] },
    ]).success;
  assert.equal(parseOp({ op: "insert_paragraph_after", afterTableIndex: 0, text: "After table" }), true);
  assert.equal(parseOp({ op: "insert_paragraph_after", atStart: true, text: "Top", headingLevel: 1 }), true);
  assert.equal(parseOp({ op: "insert_paragraph_after", afterTableIndex: -1, text: "Bad" }), false);

  const tblXml = (label: string) =>
    `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>${label}</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;
  const doc1 = await buildMinimalDocxBuffer(`${tblXml("T0")}<w:p><w:r><w:t>P1</w:t></w:r></w:p>`);
  const res1 = await editDocxBuffer(doc1, [
    { op: "insert_paragraph_after", afterTableIndex: 0, text: "NewAfterT0" },
  ]);
  assert.equal(res1.appliedOps, 1);
  assert.deepEqual(res1.warnings, []);
  await writeFile(join(dir, "c1.docx"), res1.buffer);
  assert.deepEqual(
    (await readWordBlocks(join(dir, "c1.docx"))).blocks.map((b) => (b.type === "table" ? "TABLE" : b.text)),
    ["TABLE", "NewAfterT0", "P1"]
  );

  const doc2 = await buildMinimalDocxBuffer(`${tblXml("T0")}${tblXml("T1")}`);
  const res2 = await editDocxBuffer(doc2, [
    { op: "insert_paragraph_after", afterTableIndex: 0, text: "BetweenTables", headingLevel: 2 },
  ]);
  assert.equal(res2.appliedOps, 1);
  await writeFile(join(dir, "c2.docx"), res2.buffer);
  assert.deepEqual(
    (await readWordBlocks(join(dir, "c2.docx"))).blocks.map((b) => (b.type === "table" ? "TABLE" : b.text)),
    ["TABLE", "BetweenTables", "TABLE"]
  );

  const doc3 = await buildMinimalDocxBuffer(
    `<w:p><w:r><w:t>OldFirst</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p>`
  );
  const res3 = await editDocxBuffer(doc3, [
    { op: "delete_paragraph", matchText: "OldFirst", occurrence: 0 },
    { op: "insert_paragraph_after", atStart: true, text: "NewTopTitle", headingLevel: 1 },
  ]);
  assert.equal(res3.appliedOps, 2);
  await writeFile(join(dir, "c3.docx"), res3.buffer);
  assert.deepEqual(
    (await readWordBlocks(join(dir, "c3.docx"))).blocks.map((b) => b.text),
    ["NewTopTitle", "Second"]
  );

  const miss = insertDocxParagraphAfter(
    `<w:document xmlns:w="${W_NS}"><w:body><w:p><w:r><w:t>Only</w:t></w:r></w:p></w:body></w:document>`,
    "Tail",
    { afterTableIndex: 5 }
  );
  assert.equal(miss.matchedAnchor, false);
});

// R1-P1-15: Backend strict Excel sheet name validation in OfficeInPlaceEditor
test("R1-P1-15: OfficeInPlaceEditor strictly validates Excel sheet names without silent mutation", async () => {
  for (const invalid of [
    "Q1/Q2",
    "A\\B",
    "A?B",
    "A*B",
    "A[B]",
    "A:B",
    "A\nB",
    "   ",
    "'Leading",
    "Trailing'",
    "History",
    "history",
    "A".repeat(32),
  ]) {
    assert.equal(validateExcelSheetName(invalid).ok, false, `Should reject ${JSON.stringify(invalid)}`);
  }
  assert.equal(validateExcelSheetName("sheet1", ["Sheet1"]).ok, false);
  assert.deepEqual(validateExcelSheetName("Jon's Data", ["Sheet1"]), { ok: true, name: "Jon's Data" });

  const wb = new ExcelJS.Workbook();
  wb.addWorksheet("Sheet1").addRow(["A"]);
  wb.addWorksheet("Sheet2").addRow(["B"]);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());

  for (const badName of ["Q1/Q2", "sheet1", "History", "'Quote", "Quote'", "A".repeat(32), "   "]) {
    await assert.rejects(
      () =>
        editXlsxBuffer(buf, [
          { op: "add_sheet", name: badName },
          { op: "set_cell", sheet: badName, cell: "A1", value: 1 },
        ]),
      /工作表/
    );
    await assert.rejects(
      () => editXlsxBuffer(buf, [{ op: "rename_sheet", from: "Sheet2", to: badName }]),
      /工作表/
    );
  }
});

// R2-P1-09: OfficeWorksheetStructure row/col limits & full-column rule bounds
test("R2-P1-09: OfficeWorksheetStructure clamps full-column rules at row 1,048,576 and rejects finite/column overflows", async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet("Data").addRows([["Header"], ["Row2"]]);
  const baseBuf = Buffer.from(await wb.xlsx.writeBuffer());

  const fullColBuf = await patchWorksheetXml(baseBuf, (xml) =>
    xml
      .replace(/<dimension\b[^>]*\/>/, '<dimension ref="A1:C1048576"/>')
      .replace(
        "</worksheet>",
        '<autoFilter ref="A1:C1048576"/>' +
          '<dataValidations count="1"><dataValidation type="whole" sqref="A2:A1048576"><formula1>0</formula1></dataValidation></dataValidations>' +
          '<conditionalFormatting sqref="B2:B1048576"><cfRule type="cellIs" priority="1" operator="greaterThan"><formula>0</formula></cfRule></conditionalFormatting></worksheet>'
      )
  );
  const shifted = await editXlsxBuffer(fullColBuf, [
    { op: "insert_rows", sheet: "Data", beforeRow: 2, count: 3 },
  ]);
  assert.equal(shifted.ok, true);
  const afterSheetXml = await (await JSZip.loadAsync(shifted.buffer))
    .file("xl/worksheets/sheet1.xml")!
    .async("string");
  assertWellFormedXml(afterSheetXml, "full-column insert_rows");
  assert.ok(!afterSheetXml.includes("1048577") && !afterSheetXml.includes("1048579"));
  assert.ok(afterSheetXml.includes('sqref="A5:A1048576"'));
  assert.ok(afterSheetXml.includes('sqref="B5:B1048576"'));
  assert.ok(afterSheetXml.includes('ref="A1:C1048576"'));

  const mergeOverflowBuf = await patchWorksheetXml(baseBuf, (xml) =>
    xml.replace(
      "</worksheet>",
      '<mergeCells count="1"><mergeCell ref="A1048575:B1048576"/></mergeCells></worksheet>'
    )
  );
  await assert.rejects(
    () => editXlsxBuffer(mergeOverflowBuf, [{ op: "insert_rows", sheet: "Data", beforeRow: 1, count: 1 }]),
    /工作表范围|1048576/
  );

  const topOverflowBuf = await patchWorksheetXml(baseBuf, (xml) =>
    xml.replace(
      "</worksheet>",
      '<dataValidations count="1"><dataValidation type="whole" sqref="A1048576:A1048576"><formula1>0</formula1></dataValidation></dataValidations></worksheet>'
    )
  );
  await assert.rejects(
    () => editXlsxBuffer(topOverflowBuf, [{ op: "insert_rows", sheet: "Data", beforeRow: 1, count: 1 }]),
    /工作表范围|1048576/
  );

  const colOverflowBuf = await patchWorksheetXml(baseBuf, (xml) =>
    xml.replace(
      "</worksheet>",
      '<dataValidations count="1"><dataValidation type="whole" sqref="XFE1:XFE5"><formula1>0</formula1></dataValidation></dataValidations></worksheet>'
    )
  );
  await assert.rejects(
    () => editXlsxBuffer(colOverflowBuf, [{ op: "insert_rows", sheet: "Data", beforeRow: 1, count: 1 }]),
    /列上限|XFD/
  );
});

// R2-P1-10: LocalHtmlPreviewServer start/stop race & error handling
test("R2-P1-10: LocalHtmlPreviewServer handles missing file without ERR_HTTP_HEADERS_SENT and closes cleanly on mid-startup stop race", async (t) => {
  const dir = await makeTempDir(t, "veloom-r2-p1-10-");
  t.after(() => closeLocalHtmlPreviewServer());
  const htmlPath = join(dir, "demo.html");
  await writeFile(htmlPath, "<!doctype html><html><body>OK</body></html>", "utf8");

  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  closeLocalHtmlPreviewServer();
  const racePromise = serveLocalHtmlPreview(htmlPath, dir);
  await new Promise((r) => setImmediate(r));
  closeLocalHtmlPreviewServer();
  await racePromise.catch(() => {});

  const { url } = await serveLocalHtmlPreview(htmlPath, dir);
  const okRes = await fetch(url);
  assert.equal(okRes.status, 200);
  assert.match(await okRes.text(), /OK/);

  await moveToSystemTrash(htmlPath);
  const missingRes = await fetch(url);
  assert.equal(missingRes.status, 404);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(unhandled.length, 0);
});

// R2-P1-11: SafeOfficeZip & LiteFileOffice truly halt Zip Bomb decompression
test("R2-P1-11: SafeOfficeZip and LiteFileOffice halt Zip Bomb decompression immediately with zero stream.push() after EOF errors", async (t) => {
  const uncaught: Error[] = [];
  const onUncaught = (err: Error) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);
  t.after(() => process.off("uncaughtException", onUncaught));

  const bombZip = new JSZip();
  bombZip.file("word/document.xml", "A".repeat(10 * 1024 * 1024));
  const bombBuf = await bombZip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  assert.ok(bombBuf.byteLength < 64 * 1024);

  const loaded = await loadBoundedOfficeZip(bombBuf);
  await assert.rejects(
    () => readBoundedZipBuffer(loaded.files["word/document.xml"]!, undefined, 256 * 1024),
    /安全上限/
  );

  const bigBombZip = new JSZip();
  bigBombZip.file("xl/sheet1.xml", "B".repeat(40 * 1024 * 1024));
  bigBombZip.file("xl/sheet2.xml", "C".repeat(40 * 1024 * 1024));
  const bigBombBuf = await bigBombZip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  assert.ok(40 * 1024 * 1024 * 2 > MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES);
  await assert.rejects(() => officeDigest(bigBombBuf), /文件展开大小超出核验范围/);

  const memZip = new JSZip();
  memZip.file("mem.xml", "D".repeat(2 * 1024 * 1024));
  await assert.rejects(
    () => readBoundedZipBuffer(memZip.files["mem.xml"]!, undefined, 64 * 1024),
    /安全上限/
  );

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(
    uncaught.length,
    0,
    `Unexpected background errors: ${uncaught.map((e) => e.message).join("; ")}`
  );
});

// R2-P1-12: BrowserBridge pause respect, close-tab hang prevention, waitForText timeout
test("R2-P1-12: BrowserBridge respects pause during navigate, unblocks immediately on tab destroy, and fails waitForText on timeout", async () => {
  class StubGuest extends EventEmitter {
    url = "https://example.com/start";
    title = "Start";
    destroyed = false;
    loading = false;
    pageText = "Initial page";
    loadUrlHook?: (nextUrl: string) => Promise<void>;
    debugger = Object.assign(new EventEmitter(), {
      isAttached: () => false,
      attach: () => {},
      detach: () => {},
      sendCommand: async (method: string, params?: { expression?: string }) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
        if (method === "Runtime.evaluate") {
          return { result: { value: await this.executeJavaScript(params?.expression ?? "") } };
        }
        return {};
      },
    });
    constructor(readonly id: number) {
      super();
    }
    isDestroyed = () => this.destroyed;
    isLoadingMainFrame = () => this.loading;
    getURL = () => this.url;
    getTitle = () => this.title;
    loadURL = async (nextUrl: string) => {
      this.url = nextUrl;
      if (this.loadUrlHook) await this.loadUrlHook(nextUrl);
    };
    executeJavaScript = async (code: string) => {
      const m = /\.includes\((.+)\)$/.exec(code);
      return m ? this.pageText.includes(JSON.parse(m[1]!) as string) : undefined;
    };
    destroyTab() {
      this.destroyed = true;
      this.emit("destroyed");
    }
  }

  let nextGuest: StubGuest | null = null;
  const bridge = new BrowserBridge({
    openBrowserTab: () => {
      const g = nextGuest;
      setTimeout(
        () => g && bridge.registerGuest(g as unknown as WebContents, ALLOWED_BROWSER_BRIDGE_PARTITION),
        10
      );
    },
    emitState: () => {},
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  // (a) Pause during loadURL must NOT be overwritten back to "controlling"
  const guest1 = new StubGuest(101);
  nextGuest = guest1;
  assert.equal((await bridge.navigate("s1", "/tmp/proj", "https://example.com/1")).ok, true);
  let releaseLoadUrl!: () => void;
  guest1.loadUrlHook = () => new Promise<void>((r) => (releaseLoadUrl = r));

  const nav2Promise = bridge.navigate("s1", "/tmp/proj", "https://example.com/2");
  await new Promise((r) => setTimeout(r, 15));
  bridge.pauseByUser("用户手动接管");
  releaseLoadUrl();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bridge.getState().phase, "paused_by_user");
  bridge.cancelControl();
  const nav2Res = await nav2Promise;
  assert.equal(nav2Res.ok, false);
  assert.equal(nav2Res.paused, true);

  // (b) Closing the tab mid-load unblocks waitForLoadSettle immediately (<1s, NOT 15s) and returns ok:false
  const guest2 = new StubGuest(102);
  guest2.loading = true;
  guest2.url = "about:blank";
  nextGuest = guest2;
  const t0 = Date.now();
  const navDestroyPromise = bridge.navigate("s2", "/tmp/proj", "https://example.com/slow");
  setTimeout(() => guest2.destroyTab(), 40);
  const navDestroyRes = await navDestroyPromise;
  assert.equal(navDestroyRes.ok, false);
  assert.ok(Date.now() - t0 < 1000);

  // (c) scrollOrWait waitForText fails on timeout AND respects pauseByUser inside loop
  const guest3 = new StubGuest(103);
  guest3.pageText = "Loading...";
  nextGuest = guest3;
  assert.equal((await bridge.navigate("s3", "/tmp/proj", "https://example.com/wait")).ok, true);

  const timeoutRes = await bridge.scrollOrWait("s3", "/tmp/proj", {
    waitForText: "NEVER_APPEARS",
    waitMs: 1000,
  });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error ?? "", /超时/);

  const pausedWaitPromise = bridge.scrollOrWait("s3", "/tmp/proj", {
    waitForText: "READY_NOW",
    waitMs: 1500,
  });
  setTimeout(() => bridge.pauseByUser("paused during wait"), 40);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(bridge.getState().phase, "paused_by_user");
  guest3.pageText = "READY_NOW";
  bridge.resumeByUser();
  assert.equal((await pausedWaitPromise).ok, true);
  bridge.dispose();
});

// R2-P1-14: PortableRuntime corrupt/half-installed detection & dispose cleanup
test("R2-P1-14: PortableRuntime invalidates manifest before venv clear, rejects corrupt manifests, isolates scripts-tmp, and kills foreground Python on dispose", {
  skip: process.platform === "win32",
}, async (t) => {
  const workDir = await makeTempDir(t, "veloom-r2-p1-14-");
  const dataDir = join(workDir, "data");
  const projDir = join(workDir, "proj");
  const pkgWork = join(workDir, "pkg");
  await mkdir(join(pkgWork, "uv-mock"), { recursive: true });
  await mkdir(projDir, { recursive: true });

  const uvScript = join(pkgWork, "uv-mock", "uv");
  await writeFile(uvScript, "#!/bin/sh\necho uv\n", "utf8");
  await chmod(uvScript, 0o755);
  const tgzPath = join(workDir, "uv-mock.tar.gz");
  await execFileAsync("tar", ["-czf", tgzPath, "-C", pkgWork, "uv-mock"]);
  const tgzBytes = await readFile(tgzPath);
  const tgzSha256 = createHash("sha256").update(tgzBytes).digest("hex");

  const httpServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url?.endsWith("/uv-mock.tar.gz")) {
      res.writeHead(200);
      res.end(tgzBytes);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  t.after(() => httpServer.close());
  const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

  let failPipInstall = false;
  const installer = new PortableRuntimeInstaller(dataDir, {
    platform: "darwin",
    arch: "arm64",
    officialBaseUrl: baseUrl,
    mirrorBaseUrl: baseUrl,
    artifactOverride: {
      archiveName: "uv-mock.tar.gz",
      archiveKind: "tar.gz",
      sha256: tgzSha256,
      approxBytes: tgzBytes.byteLength,
      binaryName: "uv",
    },
    runUv: async (_uvBin, args) => {
      if (args[0] === "venv") {
        const paths = resolvePortableRuntimePaths(dataDir, "darwin");
        await mkdir(paths.venvBinDir, { recursive: true });
        await writeFile(
          paths.venvPythonPath,
          `#!/bin/sh\nexec "${process.execPath}" -e 'const fs=require("fs");const f=process.argv[1];const code=fs.readFileSync(f,"utf8");if(code.includes("SLEEP")){setTimeout(()=>{},30000);}else{console.log("SCRIPT_PATH:"+f);}' "$2"\n`,
          "utf8"
        );
        await chmod(paths.venvPythonPath, 0o755);
      }
      if (args[0] === "pip" && failPipInstall) throw new Error("Simulated pip failure");
      return { stdout: "ok", stderr: "" };
    },
    runPython: async () => ({ stdout: "VELOOM_PY_OK\n", stderr: "" }),
  });

  assert.equal((await installer.install("official")).ok, true);
  assert.equal(await installer.isReady(), true);

  failPipInstall = true;
  assert.equal((await installer.install("official")).ok, false);
  assert.equal(await installer.isReady(), false);

  const paths = installer.getPaths();
  await writeFile(paths.manifestPath, "{broken-json", "utf8");
  assert.equal(await installer.isReady(), false);
  await writeFile(
    paths.manifestPath,
    JSON.stringify({ version: 1, packages: ["duckdb"], status: "ready" }),
    "utf8"
  );
  assert.equal(await installer.isReady(), false);

  failPipInstall = false;
  assert.equal((await installer.install("official")).ok, true);

  const service = new PortableRuntimeService({ dataDir, fetchImpl: fetch, emitInstallProgress: () => {} });
  const pathCheck = await service.runPython({ projectRoot: projDir, code: "print('check')" });
  assert.equal(pathCheck.ok, true, pathCheck.error);
  assert.ok(pathCheck.stdout?.includes("scripts-tmp") && !pathCheck.stdout?.includes(paths.tmpDir));

  const longRunPromise = service.runPython({ projectRoot: projDir, code: "SLEEP", timeoutMs: 30_000 });
  await new Promise((r) => setTimeout(r, 150));
  const scriptsTmpDir = join(paths.rootDir, "scripts-tmp");
  assert.ok((await readdir(scriptsTmpDir).catch(() => [])).some((f) => f.startsWith("run-")));

  service.dispose();
  const disposedRes = await longRunPromise;
  assert.equal(disposedRes.ok, false);
  assert.match(disposedRes.error ?? "", /disposed/i);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await readdir(scriptsTmpDir).catch(() => [])).filter((f) => f.startsWith("run-")).length, 0);
});

// R4-P1-04 (OfficePreview.ts): valid filesystem cMapUrl/standardFontDataUrl
test("R4-P1-04: OfficePreview resolves filesystem cMapUrl/standardFontDataUrl (never file://) and extracts PDF pages cleanly", async (t) => {
  const assets = resolveOfficePdfJsAssetOptions();
  assert.equal(assets.cMapPacked, true);
  assert.ok(assets.cMapUrl && !assets.cMapUrl.startsWith("file://") && assets.cMapUrl.endsWith("/"));
  assert.ok(
    assets.standardFontDataUrl &&
      !assets.standardFontDataUrl.startsWith("file://") &&
      assets.standardFontDataUrl.endsWith("/")
  );
  assert.equal(existsSync(assets.cMapUrl), true);
  assert.equal(existsSync(assets.standardFontDataUrl), true);

  const dir = await makeTempDir(t, "veloom-r4-p1-04-");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([400, 300]).drawText("Veloom PDF Asset Check", { x: 24, y: 240, size: 12, font });
  const pdfBytes = Buffer.from(await doc.save());
  const pdfPath = join(dir, "sample.pdf");
  await writeFile(pdfPath, pdfBytes);

  const pages: string[] = [];
  for await (const page of readPdfPages(pdfPath, 5)) pages.push(page.text);
  assert.equal(pages.length, 1);
  assert.match(pages[0]!, /Veloom PDF Asset Check/);
  assert.equal((await assessOfficePdfCjkFidelity("short", pdfBytes.toString("base64"))).degraded, false);
});

// R5-P1-10: CoreDeliveryMail 250-AUTH= syntax & socket connect/inactivity timeouts
test("R5-P1-10: CoreDeliveryMail parses 250-AUTH= syntax across lines and enforces SMTP connect/step timeouts", async (t) => {
  assert.deepEqual(parseSmtpAuthMechanisms("250-mail.corp.local\n250-AUTH=PLAIN LOGIN\n250 SIZE 52428800"), [
    "PLAIN",
    "LOGIN",
  ]);
  assert.deepEqual(
    parseSmtpAuthMechanisms("250-AUTH LOGIN\n250-AUTH=XOAUTH2 PLAIN\n250-AUTHORITY FOO\n250 OK"),
    ["LOGIN", "XOAUTH2", "PLAIN"]
  );
  assert.deepEqual(parseSmtpAuthMechanisms("250 AUTH=LOGIN"), ["LOGIN"]);

  const receivedCommands: string[] = [];
  const smtpPort = await startTcpServer(t, (socket) => {
    socket.setEncoding("utf8");
    let buf = "";
    let inData = false;
    socket.write("220 corp.local ESMTP\r\n");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      while (buf.includes("\r\n")) {
        if (inData) {
          const endIdx = buf.indexOf("\r\n.\r\n");
          if (endIdx < 0) break;
          buf = buf.slice(endIdx + 5);
          inData = false;
          socket.write("250 2.0.0 OK queued\r\n");
          continue;
        }
        const idx = buf.indexOf("\r\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        receivedCommands.push(line);
        if (/^EHLO\b/i.test(line)) socket.write("250-corp.local\r\n250-AUTH=PLAIN LOGIN\r\n250 OK\r\n");
        else if (/^AUTH PLAIN\b/i.test(line)) socket.write("235 OK\r\n");
        else if (/^DATA$/i.test(line)) {
          inData = true;
          socket.write("354 Go ahead\r\n");
        } else socket.write("250 OK\r\n");
      }
    });
  });

  const account: MailAccountConfig = {
    id: "acc-corp",
    name: "Corp",
    preset: "custom",
    email: "me@corp.test",
    username: "me@corp.test",
    password: "secret",
    hasPassword: true,
    imapHost: "127.0.0.1",
    imapPort: 1993,
    imapTls: false,
    smtpHost: "127.0.0.1",
    smtpPort,
    smtpTls: false,
    enabled: true,
    capabilities: { inbox: true, sent: true, smtp: true },
  };

  const standaloneOut = await submitStandaloneMail(
    account,
    { from: "me@corp.test", to: ["peer@corp.test"], subject: "Hello", body: "Body text" },
    "tkt-auth-eq-1",
    async () => {},
    new AbortController().signal
  );
  assert.equal(standaloneOut.status, "accepted");
  assert.ok(receivedCommands.some((c) => c.startsWith("AUTH PLAIN ")));

  const binding = mailBinding(account, "mail");
  const threadMsgId = "<orig-1@corp.test>";
  const replyOut = await submitReply(
    account,
    binding,
    {
      item: { id: "c1", revision: 1, proposal: "p1" },
      kind: "draft",
      title: "Reply",
      risk: "",
      origin: "o1",
      grant: 1,
      action: hash("reply"),
      seal: hash("seal"),
      destination: hash("dest"),
      source: binding.source,
      from: "me@corp.test",
      target: "peer@corp.test",
      subject: "Re: Status",
      thread: threadMsgId,
      body: "Confirmed.",
      output: mailOutput("me@corp.test", "peer@corp.test", "Re: Status", threadMsgId, "Confirmed."),
      refs: [],
      mail: { message: threadMsgId, sentSource: mailBinding(account, "sent").source, knownReplies: [] },
    },
    "tkt-auth-eq-2",
    async () => {},
    new AbortController().signal
  );
  assert.equal(replyOut.status, "accepted");

  // Hung banner timeout -> rejected quickly
  const hungPort = await startTcpServer(t, () => {});
  const tStart = Date.now();
  const hungRes = await submitStandaloneMail(
    { ...account, smtpPort: hungPort },
    { from: "me@corp.test", to: ["peer@corp.test"], subject: "Timeout Test", body: "Hello" },
    "tkt-timeout-1",
    async () => {},
    new AbortController().signal,
    [],
    undefined,
    { connectTimeoutMs: 150, stepTimeoutMs: 150 }
  );
  assert.equal(hungRes.status, "rejected");
  assert.ok(Date.now() - tStart < 1500);

  // Hung after DATA -> unknown quickly (never hangs in attempting!)
  const hungDataPort = await startTcpServer(t, (socket) => {
    socket.setEncoding("utf8");
    let buf = "";
    let inData = false;
    socket.write("220 corp.local ESMTP\r\n");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      while (buf.includes("\r\n")) {
        if (inData) return;
        const idx = buf.indexOf("\r\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (/^EHLO\b/i.test(line)) socket.write("250-corp.local\r\n250 AUTH=PLAIN\r\n");
        else if (/^AUTH PLAIN\b/i.test(line)) socket.write("235 OK\r\n");
        else if (/^DATA$/i.test(line)) {
          inData = true;
          socket.write("354 Go ahead\r\n");
        } else socket.write("250 OK\r\n");
      }
    });
  });
  const tDataStart = Date.now();
  const hungDataRes = await submitStandaloneMail(
    { ...account, smtpPort: hungDataPort },
    { from: "me@corp.test", to: ["peer@corp.test"], subject: "Data Timeout", body: "Payload" },
    "tkt-timeout-2",
    async () => {},
    new AbortController().signal,
    [],
    undefined,
    { connectTimeoutMs: 150, stepTimeoutMs: 150 }
  );
  assert.equal(hungDataRes.status, "unknown");
  assert.ok(Date.now() - tDataStart < 1500);
});
