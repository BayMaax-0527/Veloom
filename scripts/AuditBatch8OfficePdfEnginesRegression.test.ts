import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import JSZip from "jszip";
import { degrees, PDFDocument } from "pdf-lib";
import { parseBiff8WorkbookStream } from "@veloom/shared/LegacyXlsBiff8.js";
import { editDocxBuffer, editXlsxBuffer } from "@veloom/shared/OfficeInPlaceEditor.js";
import { editPptxBuffer } from "@veloom/shared/PptxInPlaceEditor.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";

const execFileAsync = promisify(execFile);

const electronMockUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={isReady:()=>false,getPath:()=>'/tmp',getLocale:()=>'zh-CN'},BrowserWindow={fromWebContents:()=>null},Menu={},Tray={},ipcMain={},shell={},dialog={}," +
      "globalShortcut={},nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
  );
registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronMockUrl } : next(name, context);
  },
});

const [
  { computeFileRevisionSha256 },
  { registerOfficeEditIpc },
  { applyPdfFormFields, applyPdfWatermarkHeaderFooter },
  { registerPdfWorkbenchIpc },
  { editPdfFromUi },
  { syncPortableOfficeKit },
  { PortableRuntimeInstaller },
  { PORTABLE_CORE_PACKAGES, PORTABLE_PYTHON_VERSION, resolvePortableRuntimePaths },
] = await Promise.all([
  import("../apps/desktop/src/FileSnapshotStore.js"),
  import("../apps/desktop/src/OfficeEditIpc.js"),
  import("../apps/desktop/src/PdfLibHelpers.js"),
  import("../apps/desktop/src/PdfWorkbenchIpc.js"),
  import("../apps/desktop/src/PdfWorkbenchOps.js"),
  import("../apps/desktop/src/PortableOfficeKit.js"),
  import("../apps/desktop/src/PortableRuntimeInstaller.js"),
  import("../apps/desktop/src/PortableRuntimeManifest.js"),
]);

async function buildMinimalDocxBuffer(paragraphs: string[]): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      "</Types>"
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      "</Relationships>"
  );
  const bodyXml = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join("");
  zip.file(
    "word/document.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body>${bodyXml}</w:body></w:document>`
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

test("AUD-27 & AUD-81: Office/PDF saveAsCopy bypasses stale expectedRevision, partial Office UI save stays atomic, PDF CJK form fields & canUndo survive, and rotated/cropped watermarks transform coordinates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-aud27-"));
  try {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const registrar = ((channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, fn);
    }) as never;
    const rt = {
      dataDir: join(dir, "data"),
      recentAppWrites: new Map(),
      configStore: { getPermissionPolicy: async () => null },
      authorizedChatLocalPaths: new Set(),
      selectedExternalPaths: new Set(),
    } as unknown as MainRuntime;

    registerOfficeEditIpc(rt, registrar, async (p) => p);
    const editOfficeHandler = handlers.get("veloom:files:editOffice")!;

    const docxPath = join(dir, "report.docx");
    const initialBuf = await buildMinimalDocxBuffer(["First line", "Second line"]);
    await writeFile(docxPath, initialBuf);
    const initialRev = await computeFileRevisionSha256(docxPath);
    assert.ok(initialRev);

    // Partial/warning batch must NOT mutate disk or advance source revision
    const partialRes = (await editOfficeHandler(
      {},
      {
        kind: "docx",
        filePath: docxPath,
        projectRoot: dir,
        expectedRevision: initialRev,
        ops: [
          { op: "replace_block_text", matchText: "First line", newText: "Updated line" },
          { op: "replace_block_text", matchText: "Nonexistent anchor", newText: "Oops" },
        ],
      }
    )) as { ok: boolean; revision?: string };
    assert.equal(partialRes.ok, false);
    assert.equal(await computeFileRevisionSha256(docxPath), initialRev);

    // Subsequent clean save with original expectedRevision succeeds without false conflict
    const cleanRes = (await editOfficeHandler(
      {},
      {
        kind: "docx",
        filePath: docxPath,
        projectRoot: dir,
        expectedRevision: initialRev,
        ops: [{ op: "replace_block_text", matchText: "First line", newText: "Updated line" }],
      }
    )) as { ok: boolean; revision?: string };
    assert.equal(cleanRes.ok, true);
    assert.notEqual(cleanRes.revision, initialRev);

    // External modification triggers conflict on in-place save, but saveAsCopy succeeds
    await writeFile(docxPath, await buildMinimalDocxBuffer(["External change"]));
    const conflictRes = (await editOfficeHandler(
      {},
      {
        kind: "docx",
        filePath: docxPath,
        projectRoot: dir,
        expectedRevision: initialRev,
        ops: [{ op: "append_paragraph", text: "Draft note" }],
      }
    )) as { ok: boolean; conflict?: boolean };
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.conflict, true);

    const copyRes = (await editOfficeHandler(
      {},
      {
        kind: "docx",
        filePath: docxPath,
        projectRoot: dir,
        saveAsCopy: true,
        expectedRevision: initialRev,
        ops: [{ op: "append_paragraph", text: "Saved in copy" }],
      }
    )) as { ok: boolean; path?: string };
    assert.equal(copyRes.ok, true);
    assert.ok(copyRes.path && existsSync(copyRes.path));

    // PDF form with existing Chinese field value + checkbox toggle + flatten
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([400, 600]);
    page.setRotation(degrees(90));
    page.setCropBox(20, 30, 360, 540);
    const form = pdfDoc.getForm();
    const nameField = form.createTextField("applicant");
    nameField.addToPage(page, { x: 50, y: 500, width: 160, height: 24 });
    nameField.setText("王小明");
    const approveBox = form.createCheckBox("approved");
    approveBox.addToPage(page, { x: 50, y: 450, width: 18, height: 18 });

    const formResult = await applyPdfFormFields(pdfDoc, { approved: true }, true);
    assert.deepEqual(formResult.filled, ["approved"]);

    const wmResult = await applyPdfWatermarkHeaderFooter(pdfDoc, {
      watermark: "INTERNAL",
      header: "CONFIDENTIAL",
      footer: "FOOTER",
      pageNumbers: true,
    });
    assert.equal(wmResult.pageCount, 1);

    const pdfPath = join(dir, "form.pdf");
    const savedPdfBytes = await pdfDoc.save();
    await writeFile(pdfPath, savedPdfBytes);

    // PDF saveAsCopy with stale expectedRevision succeeds & PdfWorkbenchIpc preserves source canUndo
    const stalePdfCopy = await editPdfFromUi(
      {
        action: "watermark_header_footer",
        filePath: pdfPath,
        projectRoot: dir,
        saveAsCopy: true,
        expectedRevision: "0000000000000000000000000000000000000000000000000000000000000000",
        header: "COPY",
      },
      {
        safeProjectRoot: dir,
        safeSourcePath: pdfPath,
        resolveOutputPath: async (rel) => join(dir, rel),
        resolveMergeSourcePath: async (rel) => join(dir, rel),
      }
    );
    assert.equal(stalePdfCopy.ok, true);

    registerPdfWorkbenchIpc(rt, registrar, async (p) => p);
    const pdfEditIpc = handlers.get("veloom:files:editPdf")!;
    const firstInPlace = (await pdfEditIpc(
      { sender: { id: 1 } },
      {
        action: "watermark_header_footer",
        filePath: pdfPath,
        projectRoot: dir,
        footer: "V1",
      }
    )) as { ok: boolean; canUndo?: boolean; revision?: string };
    assert.equal(firstInPlace.ok, true);
    assert.equal(firstInPlace.canUndo, true);

    const copyAfterUndoable = (await pdfEditIpc(
      { sender: { id: 1 } },
      {
        action: "watermark_header_footer",
        filePath: pdfPath,
        projectRoot: dir,
        saveAsCopy: true,
        expectedRevision: "stale-rev",
        footer: "COPY-V2",
      }
    )) as { ok: boolean; canUndo?: boolean };
    assert.equal(copyAfterUndoable.ok, true);
    assert.equal(copyAfterUndoable.canUndo, true);
  } finally {
    await moveToSystemTrash(dir);
  }
});

test("AUD-66, AUD-67, AUD-78, AUD-80: Excel deleteSheet/insertRow definedName localSheetId, BIFF8 SST CONTINUE boundaries, PPTX custShowLst/sectionLst cleanup, and PortableOfficeKit stale module retirement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-aud66-"));
  try {
    // 1. AUD-66: Workbook with 3 worksheets + localSheetId definedNames
    const xlsxZip = new JSZip();
    xlsxZip.file(
      "[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        "</Types>"
    );
    xlsxZip.file(
      "_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        "</Relationships>"
    );
    xlsxZip.file(
      "xl/workbook.xml",
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<bookViews><workbookView activeTab="1"/></bookViews>' +
        '<sheets><sheet name="DropMe" sheetId="1" r:id="rId1"/><sheet name="KeepMe" sheetId="2" r:id="rId2"/></sheets>' +
        "<definedNames>" +
        '<definedName name="_xlnm._FilterDatabase" localSheetId="0">\'DropMe\'!$A$1:$B$5</definedName>' +
        '<definedName name="LocalTarget" localSheetId="1">$C$5</definedName>' +
        "</definedNames></workbook>"
    );
    xlsxZip.file(
      "xl/_rels/workbook.xml.rels",
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
        "</Relationships>"
    );
    const emptySheetXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="5"><c r="C5"><v>42</v></c></row></sheetData></worksheet>';
    xlsxZip.file("xl/worksheets/sheet1.xml", emptySheetXml);
    xlsxZip.file("xl/worksheets/sheet2.xml", emptySheetXml);
    const rawXlsx = await xlsxZip.generateAsync({ type: "nodebuffer" });

    const editedXlsx = await editXlsxBuffer(rawXlsx, [
      { op: "delete_sheet", sheet: "DropMe" },
      { op: "insert_rows", sheet: "KeepMe", beforeRow: 2, count: 3 },
    ]);
    assert.equal(editedXlsx.ok, true);
    const outZip = await JSZip.loadAsync(editedXlsx.buffer);
    const wbXml = await outZip.file("xl/workbook.xml")!.async("string");
    assert.equal(wbXml.includes("_FilterDatabase"), false);
    assert.match(wbXml, /localSheetId="0">\s*\$C\$8\s*<\/definedName>/);
    assert.match(wbXml, /activeTab="0"/);

    // 2. AUD-67: BIFF8 SST crossing CONTINUE record boundaries on cbExtRst and odd-tail UTF-16LE
    const biffRec = (type: number, payload: Buffer): Buffer => {
      const hdr = Buffer.alloc(4);
      hdr.writeUInt16LE(type, 0);
      hdr.writeUInt16LE(payload.length, 2);
      return Buffer.concat([hdr, payload]);
    };
    const bofGlobals = Buffer.alloc(16);
    bofGlobals.writeUInt16LE(0x0600, 0);
    bofGlobals.writeUInt16LE(0x0005, 2);
    const bofSheet = Buffer.alloc(16);
    bofSheet.writeUInt16LE(0x0600, 0);
    bofSheet.writeUInt16LE(0x0010, 2);

    // String 0: hasExtended (0x04), 2 ASCII chars "AB", cbExtRst = 6 split 2 bytes in SST + 2 bytes in CONTINUE #1
    const sstChunk0 = Buffer.alloc(8 + 2 + 1 + 2);
    sstChunk0.writeUInt32LE(2, 0);
    sstChunk0.writeUInt32LE(2, 4);
    sstChunk0.writeUInt16LE(2, 8); // cch = 2
    sstChunk0[10] = 0x04; // compressed + hasExtended
    sstChunk0.writeUInt16LE(6, 11); // low 2 bytes of cbExtRst = 6

    // CONTINUE #1: high 2 bytes of cbExtRst (0) + "AB" + ExtRst(6 bytes) + String 1 header (cch=2, flags=0x01 UTF-16LE) + 1 trailing pad byte (forcing odd-byte charsHere=0)
    const cont1 = Buffer.concat([
      Buffer.from([0x00, 0x00]), // high 2 bytes of cbExtRst
      Buffer.from("AB", "ascii"),
      Buffer.alloc(6, 0xaa), // ExtRst payload
      Buffer.from([0x02, 0x00, 0x01]), // String 1: cch=2, fHighByte=1
      Buffer.from([0x00]), // 1 odd byte remaining -> charsHere == 0
    ]);
    // CONTINUE #2: starts with fHighByte=0x01 continuation byte + UTF-16LE "中文"
    const cont2 = Buffer.concat([Buffer.from([0x01]), Buffer.from("中文", "utf16le")]);

    const boundSheetPayload = Buffer.alloc(8);
    boundSheetPayload.writeUInt32LE(0, 0); // patched below
    boundSheetPayload[6] = 1;
    boundSheetPayload[7] = 0;
    const boundSheetData = Buffer.concat([boundSheetPayload, Buffer.from("S", "ascii")]);

    const labelSst0 = Buffer.alloc(10);
    labelSst0.writeUInt16LE(0, 0);
    labelSst0.writeUInt16LE(0, 2);
    labelSst0.writeUInt32LE(0, 6);
    const labelSst1 = Buffer.alloc(10);
    labelSst1.writeUInt16LE(0, 0);
    labelSst1.writeUInt16LE(1, 2);
    labelSst1.writeUInt32LE(1, 6);

    const globalsPrefix = Buffer.concat([
      biffRec(0x0809, bofGlobals),
      biffRec(0x0085, boundSheetData),
      biffRec(0x00fc, sstChunk0),
      biffRec(0x003c, cont1),
      biffRec(0x003c, cont2),
      biffRec(0x000a, Buffer.alloc(0)),
    ]);
    // Patch BOUNDSHEET stream offset to point right at sheet BOF
    globalsPrefix.writeUInt32LE(globalsPrefix.length, 20 + 4);
    const fullBiffStream = Buffer.concat([
      globalsPrefix,
      biffRec(0x0809, bofSheet),
      biffRec(0x00fd, labelSst0),
      biffRec(0x00fd, labelSst1),
      biffRec(0x000a, Buffer.alloc(0)),
    ]);
    const parsedXls = parseBiff8WorkbookStream(fullBiffStream);
    assert.equal(parsedXls[0]?.rows.get(1)?.[0]?.text, "AB");
    assert.equal(parsedXls[0]?.rows.get(1)?.[1]?.text, "中文");

    // 3. AUD-78: PPTX delete_slide cleans <p:custShowLst> and <p14:sectionLst>
    const pptZip = new JSZip();
    pptZip.file(
      "[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        "</Types>"
    );
    pptZip.file(
      "ppt/presentation.xml",
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main">' +
        '<p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst>' +
        '<p:custShowLst><p:custShow name="Exec" id="0"><p:sldLst><p:sld r:id="rId2"/><p:sld r:id="rId3"/></p:sldLst></p:custShow></p:custShowLst>' +
        '<p:extLst><p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst><p14:section name="Intro"><p14:sldIdLst><p14:sldId id="256"/><p14:sldId id="257"/></p14:sldIdLst></p14:section></p14:sectionLst></p:ext></p:extLst>' +
        "</p:presentation>"
    );
    pptZip.file(
      "ppt/_rels/presentation.xml.rels",
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>' +
        "</Relationships>"
    );
    const slideXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sld>';
    pptZip.file("ppt/slides/slide1.xml", slideXml);
    pptZip.file("ppt/slides/slide2.xml", slideXml);
    const editedPpt = await editPptxBuffer(await pptZip.generateAsync({ type: "nodebuffer" }), [
      { op: "delete_slide", slideNumber: 1 },
    ]);
    const outPptZip = await JSZip.loadAsync(editedPpt.buffer);
    const outPresXml = await outPptZip.file("ppt/presentation.xml")!.async("string");
    assert.equal(outPresXml.includes("rId2"), false);
    assert.equal(outPresXml.includes('id="256"'), false);
    assert.equal(outPresXml.includes("rId3"), true);
    assert.equal(outPresXml.includes('id="257"'), true);

    // 4. AUD-80: syncPortableOfficeKit retires stale .py/.pyc and isReady checks pythonVersion
    const paths = resolvePortableRuntimePaths(dir, "linux");
    const modulesDir = join(
      paths.venvDir,
      "lib",
      "python" + PORTABLE_PYTHON_VERSION,
      "site-packages",
      "VeloomOffice"
    );
    const pycacheDir = join(modulesDir, "__pycache__");
    await mkdir(pycacheDir, { recursive: true });
    const stalePy = join(modulesDir, "ObsoleteLegacyHelper.py");
    const stalePyc = join(pycacheDir, "ObsoleteLegacyHelper.cpython-312.pyc");
    await writeFile(stalePy, "# stale");
    await writeFile(stalePyc, "stale-bytecode");

    await syncPortableOfficeKit(paths, "linux");
    assert.equal(existsSync(stalePy), false);
    assert.equal(existsSync(stalePyc), false);
    assert.equal(existsSync(join(modulesDir, "Formula.py")), true);

    await mkdir(join(paths.uvBinaryPath, ".."), { recursive: true });
    await mkdir(join(paths.venvPythonPath, ".."), { recursive: true });
    await writeFile(paths.uvBinaryPath, "#!/bin/sh\n");
    await writeFile(paths.venvPythonPath, "#!/bin/sh\n");
    await chmod(paths.uvBinaryPath, 0o755);
    await chmod(paths.venvPythonPath, 0o755);
    await writeFile(
      paths.manifestPath,
      JSON.stringify({
        version: 1,
        status: "ready",
        pythonVersion: "3.10",
        packages: [...PORTABLE_CORE_PACKAGES],
      })
    );
    const installer = new PortableRuntimeInstaller(dir, { platform: "linux", arch: "x64" });
    assert.equal(await installer.isReady(), false);

    await writeFile(
      paths.manifestPath,
      JSON.stringify({
        version: 1,
        status: "ready",
        pythonVersion: PORTABLE_PYTHON_VERSION,
        packages: [...PORTABLE_CORE_PACKAGES],
      })
    );
    assert.equal(await installer.isReady(), true);
    void editDocxBuffer;
  } finally {
    await moveToSystemTrash(dir);
  }
});

function resolvePythonWithVeloomOfficeDeps(): string | null {
  const candidates = [
    process.env.VELOOM_TEST_PYTHON ?? "",
    "/home/antigravity/.cache/veloom-py-test/bin/python",
    "python3",
    "python",
  ].filter(Boolean);
  for (const bin of candidates) {
    const probe = spawnSync(bin, ["-c", "import numpy, lxml, openpyxl, docx"], {
      timeout: 5_000,
      stdio: "ignore",
    });
    if (probe.status === 0) return bin;
  }
  return null;
}

test("AUD-61..65 & AUD-79: VeloomOffice Python Formula/Bands/WorkbookObjects/Word/Pivot/ChartCaches regressions", async (t) => {
  const pyBin = resolvePythonWithVeloomOfficeDeps();
  if (!pyBin) return t.skip("Python with numpy/lxml/openpyxl/python-docx not available");
  const dir = await mkdtemp(join(tmpdir(), "veloom-aud61-py-"));
  try {
    const pyScript = `
import json
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
import numpy as np
from lxml import etree as xml
from openpyxl import Workbook, load_workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.worksheet.table import Table, TableColumn
from docx import Document
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls

from VeloomOffice.Formula import write_dual_formula, finalize_xlsx_dual_cache
from VeloomOffice.Bands import expand_dynamic_band
from VeloomOffice.Anatomy import inspect_xlsx_anatomy
from VeloomOffice.Audit import audit_xlsx_completeness
from VeloomOffice.Word import update_docx_content
from VeloomOffice.Pivot import swap_pivot_or_dashboard_source

work = Path(${JSON.stringify(dir)})

# 1. AUD-61: NumPy scalars + None in 2D spill array + Excel 2013-365 _xlfn functions
wb = Workbook()
ws = wb.active
ws.title = "Calc"
ws["A1"] = 10
ws["A2"] = 20
vals = {}
vals.update(write_dual_formula(ws, "B1", "=IFNA(TEXTJOIN(\\",\\",TRUE,A1:A2),\\"\\")", "10,20"))
vals.update(write_dual_formula(ws, "B2", "=SUM(A1:A2)", np.int64(30)))
vals.update(write_dual_formula(ws, "C1", "=VSTACK(A1:B1,A2:B2)", [[np.float64(10.5), None], [np.bool_(True), "ok"]]))
calc_path = work / "calc.xlsx"
wb.save(calc_path)
warnings = finalize_xlsx_dual_cache(calc_path, vals)
assert warnings == [], f"Unexpected warnings: {warnings}"
with ZipFile(calc_path) as zf:
    s_xml = zf.read("xl/worksheets/sheet1.xml").decode("utf-8")
    assert "_xlfn.IFNA(_xlfn.TEXTJOIN(" in s_xml, s_xml
    assert "_xlfn.VSTACK(" in s_xml, s_xml

# 2. AUD-62: Shrinking detail band must not emit degenerate 1x1 mergeCell ref="A4:A4"
wb2 = Workbook()
ws2 = wb2.active
ws2.title = "Band"
ws2.merge_cells("A4:A6")
ws2["A4"] = "Group"
for r in (4, 5, 6):
    ws2[f"B{r}"] = r * 10
expand_dynamic_band(ws2, 4, 3, 1)
band_path = work / "band.xlsx"
wb2.save(band_path)
with ZipFile(band_path) as zf:
    b_xml = zf.read("xl/worksheets/sheet1.xml").decode("utf-8")
    assert 'ref="A4:A4"' not in b_xml, b_xml

# 3. AUD-63 & AUD-79: ActiveX <control> audit without KeyError + <rPh> phonetic exclusion in ChartCaches
wb3 = Workbook()
ws3 = wb3.active
ws3.title = "Ctrl"
ws3["A1"] = "Item"
ws3["B1"] = "Qty"
ws3["A2"] = "Tokyo"
ws3["B2"] = 15
ch = BarChart()
ch.add_data(Reference(ws3, min_col=2, min_row=1, max_row=2), titles_from_data=True)
ch.set_categories(Reference(ws3, min_col=1, min_row=2, max_row=2))
ws3.add_chart(ch, "D2")
ctrl_raw = work / "ctrl_raw.xlsx"
ctrl_patched = work / "ctrl.xlsx"
wb3.save(ctrl_raw)
with ZipFile(ctrl_raw) as zin, ZipFile(ctrl_patched, "w", ZIP_DEFLATED) as zout:
    has_ss = "xl/sharedStrings.xml" in zin.namelist()
    for item in zin.infolist():
        data = zin.read(item.filename)
        if item.filename == "xl/worksheets/sheet1.xml":
            root = xml.fromstring(data)
            ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
            if not has_ss:
                a2 = root.find(f".//{{{ns}}}c[@r='A2']")
                a2.attrib.clear()
                a2.set("r", "A2")
                a2.set("t", "s")
                for child in list(a2):
                    a2.remove(child)
                v = xml.SubElement(a2, f"{{{ns}}}v")
                v.text = "0"
            ctrls = xml.SubElement(root, f"{{{ns}}}controls")
            c_el = xml.SubElement(ctrls, f"{{{ns}}}control")
            c_el.set("name", "BtnRefresh")
            data = xml.tostring(root, encoding="UTF-8", xml_declaration=True)
        elif item.filename == "xl/sharedStrings.xml":
            data = (
                b'<?xml version="1.0" encoding="UTF-8"?>'
                b'<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">'
                b'<si><t>Tokyo</t><rPh sb="0" eb="5"><t>TOKYO_PHONETIC</t></rPh></si></sst>'
            )
        elif item.filename == "xl/_rels/workbook.xml.rels" and not has_ss:
            root = xml.fromstring(data)
            rel_ns = "http://schemas.openxmlformats.org/package/2006/relationships"
            r = xml.SubElement(root, f"{{{rel_ns}}}Relationship")
            r.set("Id", "rIdShared99")
            r.set("Type", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings")
            r.set("Target", "sharedStrings.xml")
            data = xml.tostring(root, encoding="UTF-8", xml_declaration=True)
        zout.writestr(item, data)
    if not has_ss:
        zout.writestr(
            "xl/sharedStrings.xml",
            b'<?xml version="1.0" encoding="UTF-8"?>'
            b'<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">'
            b'<si><t>Tokyo</t><rPh sb="0" eb="5"><t>TOKYO_PHONETIC</t></rPh></si></sst>',
        )
finalize_xlsx_dual_cache(ctrl_patched, {})
baseline = inspect_xlsx_anatomy(ctrl_patched)
audit_rep = audit_xlsx_completeness(ctrl_patched, baseline)
assert baseline["sheets"][0]["controls"][0]["kind"] == "ActiveX"
with ZipFile(ctrl_patched) as zf:
    chart_xml = zf.read("xl/charts/chart1.xml").decode("utf-8")
    assert "TOKYO_PHONETIC" not in chart_xml, chart_xml
    assert ">Tokyo<" in chart_xml, chart_xml

# 4. AUD-64: Word update_docx_content does not double-replace nested w:txbxContent runs
doc = Document()
p = doc.add_paragraph("Year 2023 outer ")
txbx = parse_xml(
    f'<w:r {nsdecls("w")}><w:drawing><w:txbxContent>'
    f'<w:p><w:r><w:t>Year 2023 box</w:t></w:r></w:p>'
    f'</w:txbxContent></w:drawing></w:r>'
)
p._p.append(txbx)
res_word = update_docx_content(doc, {"2024": "2025", "2023": "2024"})
xml_after = doc.element.xml
assert "Year 2024 outer " in xml_after, xml_after
assert "Year 2024 box" in xml_after, xml_after
assert "Year 2025 box" not in xml_after, xml_after
assert res_word["replacements"] == {"2024": 0, "2023": 2}, res_word

# 5. AUD-65: Pivot whole-sheet matrix replacement with Table totalsRowCount=1 + footer note + omitted r attrs
wb5 = Workbook()
ws5 = wb5.active
ws5.title = "Data"
for row in [("Dept", "Amount"), ("A", 10), ("B", 20), ("Total", "=SUBTOTAL(109,Ledger[Amount])")]:
    ws5.append(row)
tbl = Table(displayName="Ledger", ref="A1:B4", totalsRowCount=1)
tbl.tableColumns = [
    TableColumn(id=1, name="Dept", totalsRowLabel="Total"),
    TableColumn(id=2, name="Amount", totalsRowFunction="sum"),
]
ws5.add_table(tbl)
ws5["A6"] = "Source: ERP"
tpl_raw = work / "pivot_tpl_raw.xlsx"
tpl_path = work / "pivot_tpl.xlsx"
out_path = work / "pivot_out.xlsx"
wb5.save(tpl_raw)
# Strip r attributes from all <c> elements and contiguous <row> 1..4 (keeping sparse r="6" after blank row 5)
with ZipFile(tpl_raw) as zin, ZipFile(tpl_path, "w", ZIP_DEFLATED) as zout:
    for item in zin.infolist():
        data = zin.read(item.filename)
        if item.filename == "xl/worksheets/sheet1.xml":
            root = xml.fromstring(data)
            for el in root.iter():
                if el.tag.endswith("}c") and "r" in el.attrib:
                    del el.attrib["r"]
                elif el.tag.endswith("}row") and el.get("r") in ("1", "2", "3", "4"):
                    del el.attrib["r"]
            data = xml.tostring(root, encoding="UTF-8", xml_declaration=True)
        zout.writestr(item, data)

rep = swap_pivot_or_dashboard_source(
    tpl_path,
    out_path,
    {"Data": [["Dept", "Amount"], ["A", 100], ["B", 200], ["C", 300], ["D", 400]]},
)
assert rep["warnings"] == [], rep
loaded_vals = load_workbook(out_path, data_only=True)["Data"]
assert loaded_vals["B5"].value == 400, loaded_vals["B5"].value
assert loaded_vals["A6"].value == "Total", loaded_vals["A6"].value
assert loaded_vals["B6"].value == 1000, loaded_vals["B6"].value
assert loaded_vals["A8"].value == "Source: ERP", loaded_vals["A8"].value
with ZipFile(out_path) as zf:
    assert xml.fromstring(zf.read("xl/tables/table1.xml")).get("ref") == "A1:B6"
print(json.dumps({"ok": True}))
`;
    const { stdout } = await execFileAsync(pyBin, ["-B", "-c", pyScript], {
      env: {
        ...process.env,
        PYTHONPATH: join(process.cwd(), "apps/desktop/src"),
      },
    });
    assert.match(stdout, /"ok":\s*true/);
  } finally {
    await moveToSystemTrash(dir);
  }
});
