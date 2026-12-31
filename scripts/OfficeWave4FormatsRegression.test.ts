import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import JSZip from "jszip";

const execFileAsync = promisify(execFile);

// Register minimal Electron mock for desktop modules loaded directly under Node --test.
const ELECTRON_MOCK_SOURCE = `
export const app = {
  getPath: () => ${JSON.stringify(tmpdir())},
  isPackaged: false,
  getVersion: () => "0.0.0-test",
  getName: () => "VeloomTest",
};
export const shell = { trashItem: async () => {}, openExternal: async () => {}, showItemInFolder: () => {} };
export const dialog = { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };
export const ipcMain = { handle: () => {}, removeHandler: () => {}, on: () => {}, off: () => {} };
export const ipcRenderer = { invoke: async () => null, on: () => {}, off: () => {}, removeListener: () => {} };
export const contextBridge = { exposeInMainWorld: () => {} };
export const webUtils = { getPathForFile: () => "" };
export const protocol = { registerSchemesAsPrivileged: () => {}, handle: () => {} };
export const nativeImage = { createFromPath: () => ({ isEmpty: () => true, toJPEG: () => Buffer.alloc(0) }) };
export const BrowserWindow = { getAllWindows: () => [] };
export const net = { fetch: globalThis.fetch };
export const screen = { getPrimaryDisplay: () => ({ workAreaSize: { width: 1440, height: 900 } }) };
export const Menu = { buildFromTemplate: () => ({}), setApplicationMenu: () => {} };
export const Tray = class {};
export const clipboard = { readText: () => "", writeText: () => {} };
export const powerMonitor = { on: () => {}, off: () => {} };
export const nativeTheme = { shouldUseDarkColors: false, on: () => {}, off: () => {} };
export const safeStorage = { isEncryptionAvailable: () => false };
export const session = { defaultSession: {} };
export const Notification = class {};
export const globalShortcut = { register: () => false, unregisterAll: () => {} };
export default { app, shell, dialog, ipcMain, ipcRenderer, contextBridge, webUtils, protocol, nativeImage, BrowserWindow, net, screen, Menu, Tray, clipboard, powerMonitor, nativeTheme, safeStorage, session, Notification, globalShortcut };
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return { url: "veloom-test://electron-mock", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "veloom-test://electron-mock") {
      return { format: "module", source: ELECTRON_MOCK_SOURCE, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const {
  isArchiveExt,
  isEmailFileExt,
  isHeicImageExt,
  isOfficeDocExt,
  isPreviewableAttachment,
  isSpreadsheetExt,
} = await import("@veloom/shared/AttachmentTypes.js");
const { isImageMediaExt } = await import("@veloom/shared/MediaPortals.js");
const { readStructuredDocument } = await import("@veloom/shared/DocumentReader.js");
const { parseEmlBuffer, sanitizeEmailHtmlOffline } = await import("@veloom/shared/EmlDocumentReader.js");
const { parseLegacyXlsBuffer } = await import("@veloom/shared/LegacyXlsReader.js");
const { moveToSystemTrash } = await import("@veloom/shared/SafeTrash.js");
const { inspectZipBuffer } = await import("@veloom/shared/ZipArchiveInspect.js");

const { inspectHostPathsForChat } = await import("../apps/desktop/src/ChatAttachments.js");
const { isHeicBuffer, transcodeHeicFileToJpegBuffer } = await import(
  "../apps/desktop/src/HeicImageIntake.js"
);
const { OFFICE_FOUNDATIONS_IPC_SCHEMAS } = await import("../apps/desktop/src/IpcOfficeFoundationsSchemas.js");
const { readWorkspaceEmlPreview, saveWorkspaceEmlAttachment } = await import(
  "../apps/desktop/src/OfficeFormatsIpc.js"
);
const { readOfficePreviewData } = await import("../apps/desktop/src/OfficePreview.js");
const { readSpreadsheetCells, readSpreadsheetPreview } = await import("../apps/desktop/src/Spreadsheet.js");
const { extractWorkspaceZipToSubfolder, inspectWorkspaceZip } = await import(
  "../apps/desktop/src/WorkspaceZipPreview.js"
);

// Minimal 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);
// Minimal JPEG header + EOI (valid for detectImageMime)
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);

async function makeTempWorkspace(prefix: string): Promise<string> {
  const base = await realpath(tmpdir()).catch(() => tmpdir());
  return mkdtemp(join(base, prefix));
}

function biffRec(type: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt16LE(type, 0);
  head.writeUInt16LE(payload.length, 2);
  return Buffer.concat([head, payload]);
}

/**
 * Builds a spec-compliant OLE2 Compound Binary (CFBF) + BIFF8 `.xls` file in memory
 * containing a `Workbook` stream with BOUNDSHEET, SST+CONTINUE UTF-16LE Chinese string,
 * LABELSST, NUMBER, RK, MULRK, BOOLERR, and FORMULA+STRING records.
 */
function buildSyntheticBiff8XlsBuffer(options?: { encrypted?: boolean }): Buffer {
  // 1) Build BIFF8 Workbook stream
  const bofGlobal = Buffer.alloc(16);
  bofGlobal.writeUInt16LE(0x0600, 0); // BIFF8
  bofGlobal.writeUInt16LE(0x0005, 2); // Workbook globals

  const filepassRec = options?.encrypted ? biffRec(0x002f, Buffer.alloc(6)) : Buffer.alloc(0);

  // Sheet name: "预算表" (UTF-16LE)
  const sheetNameUtf16 = Buffer.from("预算表", "utf16le");
  const bsPayload = Buffer.alloc(8 + sheetNameUtf16.length);
  bsPayload.writeUInt32LE(0, 0); // patched once offset is known
  bsPayload[4] = 0; // visible
  bsPayload[5] = 0; // worksheet
  bsPayload[6] = "预算表".length;
  bsPayload[7] = 0x01; // UTF-16LE flag
  sheetNameUtf16.copy(bsPayload, 8);

  // SST with 2 strings:
  // [0]: "科目" (compressed / UTF-16LE)
  // [1]: "研发算力费用" split across SST + CONTINUE to test continuation decoding!
  const s0 = Buffer.from("科目", "utf16le");
  const s1PartA = Buffer.from("研发算力", "utf16le");
  const s1PartB = Buffer.from("费用", "utf16le");

  const sstHeader = Buffer.alloc(8);
  sstHeader.writeUInt32LE(2, 0); // total refs
  sstHeader.writeUInt32LE(2, 4); // unique count

  const s0Head = Buffer.alloc(3);
  s0Head.writeUInt16LE("科目".length, 0);
  s0Head[2] = 0x01;

  const s1Head = Buffer.alloc(3);
  s1Head.writeUInt16LE("研发算力费用".length, 0);
  s1Head[2] = 0x01;

  const sstRec = biffRec(0x00fc, Buffer.concat([sstHeader, s0Head, s0, s1Head, s1PartA]));
  const contRec = biffRec(0x003c, Buffer.concat([Buffer.from([0x01]), s1PartB]));

  const eofRec = biffRec(0x000a, Buffer.alloc(0));

  // Build worksheet substream
  const bofSheet = Buffer.alloc(16);
  bofSheet.writeUInt16LE(0x0600, 0);
  bofSheet.writeUInt16LE(0x0010, 2); // Worksheet

  // Row 0 Col 0: LABELSST -> sst[0] ("科目")
  const lbl0 = Buffer.alloc(10);
  lbl0.writeUInt16LE(0, 0);
  lbl0.writeUInt16LE(0, 2);
  lbl0.writeUInt32LE(0, 6);

  // Row 0 Col 1: LABEL -> "金额" (UTF-16LE inline)
  const amtUtf16 = Buffer.from("金额", "utf16le");
  const lbl1 = Buffer.alloc(9 + amtUtf16.length);
  lbl1.writeUInt16LE(0, 0);
  lbl1.writeUInt16LE(1, 2);
  lbl1.writeUInt16LE("金额".length, 6);
  lbl1[8] = 0x01;
  amtUtf16.copy(lbl1, 9);

  // Row 1 Col 0: LABELSST -> sst[1] ("研发算力费用")
  const lbl2 = Buffer.alloc(10);
  lbl2.writeUInt16LE(1, 0);
  lbl2.writeUInt16LE(0, 2);
  lbl2.writeUInt32LE(1, 6);

  // Row 1 Col 1: NUMBER -> 12500.5
  const num1 = Buffer.alloc(14);
  num1.writeUInt16LE(1, 0);
  num1.writeUInt16LE(1, 2);
  num1.writeDoubleLE(12500.5, 6);

  // Row 2 Col 0: RK -> int 4200 (encoded as (4200 << 2) | 0x02)
  const rk1 = Buffer.alloc(10);
  rk1.writeUInt16LE(2, 0);
  rk1.writeUInt16LE(0, 2);
  rk1.writeUInt32LE(((4200 << 2) | 0x02) >>> 0, 6);

  // Row 2 Col 1: MULRK (col 1..2: 100 and 2.50 = 250/100)
  const mulrk = Buffer.alloc(4 + 6 * 2 + 2);
  mulrk.writeUInt16LE(2, 0);
  mulrk.writeUInt16LE(1, 2);
  mulrk.writeUInt32LE(((100 << 2) | 0x02) >>> 0, 6);
  mulrk.writeUInt32LE(((250 << 2) | 0x03) >>> 0, 12);
  mulrk.writeUInt16LE(2, 16);

  // Row 3 Col 0: FORMULA (string cached) + STRING ("审批通过")
  const formulaStr = Buffer.alloc(20);
  formulaStr.writeUInt16LE(3, 0);
  formulaStr.writeUInt16LE(0, 2);
  formulaStr[6] = 0x00; // string result marker
  formulaStr[12] = 0xff;
  formulaStr[13] = 0xff;
  const cachedUtf16 = Buffer.from("审批通过", "utf16le");
  const strRecPayload = Buffer.alloc(3 + cachedUtf16.length);
  strRecPayload.writeUInt16LE("审批通过".length, 0);
  strRecPayload[2] = 0x01;
  cachedUtf16.copy(strRecPayload, 3);

  // Row 3 Col 1: BOOLERR (TRUE)
  const boolRec = Buffer.alloc(8);
  boolRec.writeUInt16LE(3, 0);
  boolRec.writeUInt16LE(1, 2);
  boolRec[6] = 1;
  boolRec[7] = 0;

  const globalsPrefix = Buffer.concat([biffRec(0x0809, bofGlobal), filepassRec]);
  const bsRec = biffRec(0x0085, bsPayload);
  const globalsTail = Buffer.concat([sstRec, contRec, eofRec]);
  const sheetOffset = globalsPrefix.length + bsRec.length + globalsTail.length;
  // Patch BOUNDSHEET offset inside bsRec (payload starts at byte 4)
  bsRec.writeUInt32LE(sheetOffset, 4);

  const sheetStream = Buffer.concat([
    biffRec(0x0809, bofSheet),
    biffRec(0x00fd, lbl0),
    biffRec(0x0204, lbl1),
    biffRec(0x00fd, lbl2),
    biffRec(0x0203, num1),
    biffRec(0x027e, rk1),
    biffRec(0x00bd, mulrk),
    biffRec(0x0006, formulaStr),
    biffRec(0x0207, strRecPayload),
    biffRec(0x0205, boolRec),
    eofRec,
  ]);

  const workbookStream = Buffer.concat([globalsPrefix, bsRec, globalsTail, sheetStream]);

  // Pad Workbook stream to >= 4096 bytes so it uses regular FAT sectors (simpler CFBF layout).
  const paddedWorkbook = Buffer.alloc(Math.max(4096, Math.ceil(workbookStream.length / 512) * 512));
  workbookStream.copy(paddedWorkbook, 0);
  const wbSectors = paddedWorkbook.length / 512;

  // Layout:
  // Header (512B)
  // Sector 0: FAT
  // Sector 1: Directory (Root Entry + Workbook)
  // Sectors 2..(2 + wbSectors - 1): Workbook stream
  const header = Buffer.alloc(512, 0);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x003e, 24);
  header.writeUInt16LE(0x0003, 26);
  header.writeUInt16LE(0xfffe, 28);
  header.writeUInt16LE(9, 30); // sectorShift = 512
  header.writeUInt16LE(6, 32); // miniSectorShift = 64
  header.writeUInt32LE(1, 44); // numFatSectors
  header.writeUInt32LE(1, 48); // firstDirSector = 1
  header.writeUInt32LE(4096, 56); // miniStreamCutoff
  header.writeUInt32LE(0xfffffffe, 60); // firstMiniFatSector = ENDOFCHAIN
  header.writeUInt32LE(0, 64);
  header.writeUInt32LE(0xfffffffe, 68); // firstDifatSector = ENDOFCHAIN
  header.writeUInt32LE(0, 72);
  header.writeUInt32LE(0, 76); // DIFAT[0] = sector 0 (FAT)
  for (let i = 1; i < 109; i++) header.writeUInt32LE(0xffffffff, 76 + i * 4);

  const fat = Buffer.alloc(512, 0xff);
  fat.writeUInt32LE(0xfffffffd, 0); // sector 0 = FATSECT
  fat.writeUInt32LE(0xfffffffe, 4); // sector 1 = ENDOFCHAIN (Directory)
  for (let s = 0; s < wbSectors; s++) {
    const sectorId = 2 + s;
    const next = s + 1 < wbSectors ? sectorId + 1 : 0xfffffffe;
    fat.writeUInt32LE(next, sectorId * 4);
  }

  const dir = Buffer.alloc(512, 0);
  // Entry 0: Root Entry
  const rootName = Buffer.from("Root Entry\0", "utf16le");
  rootName.copy(dir, 0);
  dir.writeUInt16LE(rootName.length, 64);
  dir[66] = 5; // Root Storage
  dir.writeUInt32LE(0xfffffffe, 116);

  // Entry 1: Workbook
  const wbName = Buffer.from("Workbook\0", "utf16le");
  wbName.copy(dir, 128);
  dir.writeUInt16LE(wbName.length, 128 + 64);
  dir[128 + 66] = 2; // Stream
  dir.writeUInt32LE(2, 128 + 116); // startSector = 2
  dir.writeUInt32LE(workbookStream.length, 128 + 120);

  return Buffer.concat([header, fat, dir, paddedWorkbook]);
}

/**
 * Builds a raw ZIP buffer with exact custom entry filenames, sizes, and Unix modes
 * (allowing tests to inject `../`, `/etc/passwd`, `C:\evil`, symlinks, and fake bomb sizes).
 */
function buildRawZipBuffer(
  entries: Array<{
    name: string;
    content?: Buffer;
    unixMode?: number;
    declaredUncompressedSize?: number;
    encrypted?: boolean;
  }>
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const content = e.content ?? Buffer.alloc(0);
    const uncompressedSize = e.declaredUncompressedSize ?? content.length;
    const gpbf = 0x0800 | (e.encrypted ? 0x0001 : 0);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(gpbf, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    localParts.push(local, nameBuf, content);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x031e, 4); // Unix made-by
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(gpbf, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(content.length, 20);
    cd.writeUInt32LE(uncompressedSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(((e.unixMode ?? 0o100644) << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.length + nameBuf.length + content.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("Wave 4 shared extension helpers and strict Zod IPC schemas cover all new formats", () => {
  assert.equal(isSpreadsheetExt(".xls"), true);
  assert.equal(isOfficeDocExt(".ppt"), true);
  assert.equal(isArchiveExt(".zip"), true);
  assert.equal(isArchiveExt(".ZIP"), true);
  assert.equal(isArchiveExt(".tar"), false);
  assert.equal(isEmailFileExt(".eml"), true);
  assert.equal(isEmailFileExt(".txt"), false);
  assert.equal(isHeicImageExt(".heic"), true);
  assert.equal(isHeicImageExt(".HEIF"), true);
  assert.equal(isImageMediaExt(".heic"), true);
  assert.equal(isImageMediaExt(".heif"), true);

  for (const name of ["legacy.xls", "deck.ppt", "photo.heic", "shot.heif", "bundle.zip", "notice.eml"]) {
    assert.equal(isPreviewableAttachment(name), true, `${name} should be previewable`);
  }

  // Strict Zod schemas for all 4 new channels
  for (const ch of [
    "veloom:files:inspectZipEntries",
    "veloom:files:extractZipToSubfolder",
    "veloom:files:readEmlPreview",
    "veloom:files:saveEmlAttachment",
  ]) {
    assert.ok(OFFICE_FOUNDATIONS_IPC_SCHEMAS[ch], `Missing Zod schema for ${ch}`);
  }

  assert.equal(
    OFFICE_FOUNDATIONS_IPC_SCHEMAS["veloom:files:inspectZipEntries"]!.safeParse(["/a.zip", "/root"]).success,
    true
  );
  assert.equal(
    OFFICE_FOUNDATIONS_IPC_SCHEMAS["veloom:files:inspectZipEntries"]!.safeParse(["", "/root"]).success,
    false
  );
  assert.equal(
    OFFICE_FOUNDATIONS_IPC_SCHEMAS["veloom:files:saveEmlAttachment"]!.safeParse(["/a.eml", "/root", 0])
      .success,
    true
  );
  assert.equal(
    OFFICE_FOUNDATIONS_IPC_SCHEMAS["veloom:files:saveEmlAttachment"]!.safeParse(["/a.eml", "/root", -1])
      .success,
    false
  );
  assert.equal(
    OFFICE_FOUNDATIONS_IPC_SCHEMAS["veloom:files:saveEmlAttachment"]!.safeParse(["/a.eml", "/root", 1.5])
      .success,
    false
  );
  assert.equal(
    OFFICE_FOUNDATIONS_IPC_SCHEMAS["veloom:files:saveEmlAttachment"]!.safeParse(["/a.eml", "/root", 999])
      .success,
    false
  );
});

test("Legacy .xls reader handles fake HTML, SpreadsheetML 2003 XML (with XXE block), delimited, and real binary OLE2 BIFF8", async () => {
  const root = await makeTempWorkspace("veloom-wave4-xls-");
  try {
    // 1) Fake HTML table .xls
    const htmlXlsPath = join(root, "erp-export.xls");
    await writeFile(
      htmlXlsPath,
      `<!DOCTYPE html><html><body><table>
        <tr><th>部门</th><th>Q1支出</th></tr>
        <tr><td>研发部</td><td>45000</td></tr>
        <tr><td>市场部</td><td>15000</td></tr>
      </table></body></html>`,
      "utf8"
    );
    const htmlPreview = await readSpreadsheetPreview(htmlXlsPath);
    assert.equal(htmlPreview.readOnly, true);
    assert.equal(htmlPreview.sheets[0]?.rows[0]?.[0], "部门");
    assert.equal(htmlPreview.sheets[0]?.rows[1]?.[1], "45000");

    const htmlAgg = await readStructuredDocument({
      filePath: htmlXlsPath,
      mode: "aggregate",
      range: "B2:B3",
    });
    assert.equal(JSON.parse(htmlAgg.text).sum, 60000);

    // 2) SpreadsheetML 2003 XML .xls + XXE defense
    const xmlXlsPath = join(root, "erp-2003.xls");
    await writeFile(
      xmlXlsPath,
      `<?xml version="1.0"?>
      <?mso-application progid="Excel.Sheet"?>
      <Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
        <Worksheet ss:Name="财务汇总">
          <Table>
            <Row><Cell><Data ss:Type="String">项目</Data></Cell><Cell ss:Index="3"><Data ss:Type="Number">320.5</Data></Cell></Row>
          </Table>
        </Worksheet>
      </Workbook>`,
      "utf8"
    );
    const xmlParsed = parseLegacyXlsBuffer(await readFile(xmlXlsPath));
    assert.equal(xmlParsed.format, "xml2003");
    assert.equal(xmlParsed.sheets[0]?.name, "财务汇总");
    assert.equal(xmlParsed.sheets[0]?.rows.get(1)?.[1]?.col, 3);
    assert.equal(xmlParsed.sheets[0]?.rows.get(1)?.[1]?.numeric, 320.5);

    assert.throws(
      () =>
        parseLegacyXlsBuffer(
          Buffer.from(
            `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Workbook><Worksheet ss:Name="S1"><Table/></Worksheet></Workbook>`
          )
        ),
      /DOCTYPE|ENTITY/
    );

    // 3) Real binary OLE2 CFBF + BIFF8 .xls (with SST+CONTINUE, NUMBER, RK, MULRK, FORMULA+STRING, BOOLERR)
    const biff8Path = join(root, "real-biff8.xls");
    await writeFile(biff8Path, buildSyntheticBiff8XlsBuffer());
    const biffPreview = await readSpreadsheetPreview(biff8Path);
    assert.equal(biffPreview.readOnly, true);
    assert.equal(biffPreview.sheets[0]?.name, "预算表");
    assert.deepEqual(biffPreview.sheets[0]?.rows[0]?.slice(0, 2), ["科目", "金额"]);
    assert.deepEqual(biffPreview.sheets[0]?.rows[1]?.slice(0, 2), ["研发算力费用", "12500.5"]);
    assert.deepEqual(biffPreview.sheets[0]?.rows[2]?.slice(0, 3), ["4200", "100", "2.5"]);
    assert.deepEqual(biffPreview.sheets[0]?.rows[3]?.slice(0, 2), ["审批通过", "TRUE"]);

    const cells = await readSpreadsheetCells(biff8Path);
    assert.ok(cells.some((c) => c.text === "研发算力费用" && c.location.sheet === "预算表"));

    const biffAgg = await readStructuredDocument({
      filePath: biff8Path,
      mode: "aggregate",
      sheet: "预算表",
      range: "B2:B3",
    });
    assert.equal(JSON.parse(biffAgg.text).sum, 12600.5);

    // 4) Encrypted BIFF8 .xls rejected cleanly
    assert.throws(() => parseLegacyXlsBuffer(buildSyntheticBiff8XlsBuffer({ encrypted: true })), /加密|密码/);

    // 5) Misnamed .ppt (OOXML slide deck saved with .ppt) and binary .ppt readOnly flag
    const misnamedPpt = join(root, "misnamed.ppt");
    const pptZip = new JSZip();
    pptZip.file(
      "ppt/slides/slide1.xml",
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>季度规划旧版PPT</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    );
    await writeFile(misnamedPpt, await pptZip.generateAsync({ type: "nodebuffer" }));
    const pptPreview = await readOfficePreviewData(misnamedPpt, join(root, ".cache"));
    assert.equal(pptPreview.kind, "ppt");
    assert.equal(pptPreview.readOnly, true);
    assert.equal(pptPreview.pptSlides?.length, 1);

    const pptDoc = await readStructuredDocument({ filePath: misnamedPpt, startPage: 1, endPage: 1 });
    assert.ok(pptDoc.text.includes("季度规划旧版PPT"));
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("HEIC/HEIF validates ISO BMFF ftyp magic bytes, transcodes to JPEG cleanly, and reports clear errors on non-macOS", async () => {
  const root = await makeTempWorkspace("veloom-wave4-heic-");
  try {
    // 1) ISO BMFF ftyp validation
    const validHeicFtyp = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from("ftypheic", "ascii"),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from("mif1heic", "ascii"),
    ]);
    const validMif1Ftyp = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x14]),
      Buffer.from("ftypmif1", "ascii"),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from("msf1", "ascii"),
    ]);
    assert.equal(isHeicBuffer(validHeicFtyp), true);
    assert.equal(isHeicBuffer(validMif1Ftyp), true);
    assert.equal(isHeicBuffer(TINY_PNG), false);
    assert.equal(isHeicBuffer(Buffer.from("not-a-heic-file")), false);

    // 2) Mocked macOS sips transcoding pipeline + temp dir cleanup verification
    const syntheticHeicPath = join(root, "photo.heic");
    await writeFile(syntheticHeicPath, validHeicFtyp);
    let capturedTempOutPath = "";
    const mocked = await transcodeHeicFileToJpegBuffer(syntheticHeicPath, {
      platform: "darwin",
      execFileImpl: async (cmd, args) => {
        assert.equal(cmd, "/usr/bin/sips");
        const outIdx = args.indexOf("--out");
        assert.ok(outIdx > 0 && args[outIdx + 1]);
        capturedTempOutPath = args[outIdx + 1]!;
        await writeFile(capturedTempOutPath, TINY_JPEG);
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(mocked.mimeType, "image/jpeg");
    assert.equal(mocked.transcoded, true);
    assert.equal(existsSync(capturedTempOutPath), false, "Transcode temp file must be trashed in finally");

    // 3) Non-macOS fallback error message
    await assert.rejects(
      () =>
        transcodeHeicFileToJpegBuffer(syntheticHeicPath, {
          platform: "linux",
          tryNativeImageJpeg: async () => null,
        }),
      /当前操作系统暂不支持直接解码 \.heic/
    );

    // 4) Invalid fake HEIC rejected cleanly
    const corruptHeicPath = join(root, "corrupt.heic");
    await writeFile(corruptHeicPath, Buffer.from("THIS_IS_CORRUPT_NOT_HEIC"));
    await assert.rejects(() => transcodeHeicFileToJpegBuffer(corruptHeicPath), /不是有效的 HEIC/);

    // 5) Real macOS /usr/bin/sips end-to-end HEIC generation + ChatAttachments intake (on darwin only)
    if (process.platform === "darwin" && existsSync("/usr/bin/sips")) {
      const srcPng = join(root, "seed.png");
      const realHeic = join(root, "real-iphone.heic");
      await writeFile(srcPng, TINY_PNG);
      let sipsCreated = false;
      try {
        await execFileAsync("/usr/bin/sips", ["-s", "format", "heic", srcPng, "--out", realHeic], {
          timeout: 10_000,
        });
        sipsCreated = existsSync(realHeic);
      } catch {
        sipsCreated = false;
      }
      if (sipsCreated) {
        const authorized = new Set<string>();
        const intake = await inspectHostPathsForChat({
          rawPaths: [realHeic],
          projectRoot: root,
          authorizedLocalPaths: authorized,
        });
        assert.equal(intake.warnings.length, 0);
        assert.equal(intake.attachments.length, 1);
        assert.equal(intake.attachments[0]?.kind, "image");
        assert.equal(intake.attachments[0]?.mimeType, "image/jpeg");
        assert.ok(intake.attachments[0]?.dataBase64 && intake.attachments[0].dataBase64.length > 20);
      }
    }
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("ZIP preview inspects safely without extraction, blocks traversal/symlinks/Zip-Bombs, and extracts without overwriting", async () => {
  const root = await makeTempWorkspace("veloom-wave4-zip-");
  try {
    // 1) Normal multi-file ZIP with Chinese filename
    const normalZip = new JSZip();
    normalZip.file("说明文档.md", "# 压缩包说明\n正文内容");
    normalZip.file("data/预算.csv", "项目,金额\nA,100");
    const normalZipPath = join(root, "project-pack.zip");
    await writeFile(normalZipPath, await normalZip.generateAsync({ type: "nodebuffer" }));

    const inspected = await inspectWorkspaceZip(normalZipPath);
    assert.equal(inspected.fileName, "project-pack.zip");
    assert.equal(inspected.skippedUnsafeCount, 0);
    assert.equal(inspected.totalEntries, 3); // data/ dir + 2 files
    assert.equal(existsSync(join(root, "project-pack")), false, "Inspect must NOT extract to disk");

    // DocumentReader returns manifest without extracting
    const zipDoc = await readStructuredDocument({ filePath: normalZipPath });
    assert.ok(zipDoc.text.includes("说明文档.md"));
    assert.ok(zipDoc.text.includes("data/预算.csv"));

    // Non-overwriting extraction twice
    const extract1 = await extractWorkspaceZipToSubfolder(normalZipPath, root);
    assert.equal(extract1.ok, true);
    assert.equal(extract1.relativeTargetDir, "project-pack");
    assert.equal(extract1.extractedCount, 2);
    assert.ok((await readFile(join(root, "project-pack", "说明文档.md"), "utf8")).includes("压缩包说明"));

    // Modify file inside first extracted dir to verify second extraction does NOT overwrite it
    await writeFile(join(root, "project-pack", "说明文档.md"), "USER_EDITED_MARKER", "utf8");
    const extract2 = await extractWorkspaceZipToSubfolder(normalZipPath, root);
    assert.equal(extract2.ok, true);
    assert.equal(extract2.relativeTargetDir, "project-pack (2)");
    assert.equal(await readFile(join(root, "project-pack", "说明文档.md"), "utf8"), "USER_EDITED_MARKER");

    // 2) Malicious ZIP with traversal, absolute paths, and Unix symlink
    const evilZipBuf = buildRawZipBuffer([
      { name: "safe.txt", content: Buffer.from("ok") },
      { name: "../escape.txt", content: Buffer.from("evil") },
      { name: "/etc/passwd", content: Buffer.from("evil") },
      { name: "C:\\Windows\\evil.dll", content: Buffer.from("evil") },
      { name: "link-out", content: Buffer.from("/etc/hosts"), unixMode: 0o120777 },
    ]);
    const evilPreview = inspectZipBuffer(evilZipBuf, "evil.zip");
    assert.equal(evilPreview.totalEntries, 1);
    assert.equal(evilPreview.skippedUnsafeCount, 4);
    assert.equal(evilPreview.entries[0]?.path, "safe.txt");

    const evilZipPath = join(root, "evil.zip");
    await writeFile(evilZipPath, evilZipBuf);
    const evilExtract = await extractWorkspaceZipToSubfolder(evilZipPath, root);
    assert.equal(evilExtract.ok, false);
    assert.match(evilExtract.error ?? "", /安全拦截|不安全路径|符号链接/);
    assert.equal(existsSync(join(root, "evil")), false);

    // 3) Zip Bomb (declared uncompressed > 512 MB / extreme ratio)
    const bombZipBuf = buildRawZipBuffer([
      { name: "bomb.bin", content: Buffer.alloc(64, 0), declaredUncompressedSize: 600 * 1024 * 1024 },
    ]);
    const bombZipPath = join(root, "bomb.zip");
    await writeFile(bombZipPath, bombZipBuf);
    const bombExtract = await extractWorkspaceZipToSubfolder(bombZipPath, root);
    assert.equal(bombExtract.ok, false);
    assert.match(bombExtract.error ?? "", /安全拦截|解压炸弹|压缩比|上限/);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("EML reader decodes RFC 2047/2231 Chinese headers & multipart bodies, blocks 100% of remote tracking pixels, and saves attachments safely", async () => {
  const root = await makeTempWorkspace("veloom-wave4-eml-");
  try {
    const subjectB64 = Buffer.from("季度复盘会议纪要", "utf8").toString("base64");
    const fromB64 = Buffer.from("张经理", "utf8").toString("base64");
    const boundary = "----=_VeloomPart_001";
    const altBoundary = "----=_VeloomAlt_002";
    const txtPayloadB64 = Buffer.from("会议结论：下周上线 Wave 4 全格式支持。", "utf8").toString("base64");
    const attachBytes = Buffer.from("Q4 财务核对清单内容", "utf8");

    const rawEml = [
      `Subject: =?UTF-8?B?${subjectB64}?=`,
      `From: =?UTF-8?B?${fromB64}?= <zhang@example.com>`,
      `To: team@example.com`,
      `Cc: audit@example.com`,
      `Date: Thu, 31 Dec 2026 09:30:00 +0800`,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      ``,
      `--${boundary}`,
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      ``,
      `--${altBoundary}`,
      `Content-Type: text/plain; charset="utf-8"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      txtPayloadB64,
      `--${altBoundary}`,
      `Content-Type: text/html; charset="utf-8"`,
      `Content-Transfer-Encoding: 8bit`,
      ``,
      `<html><head><style>@import url("https://track.test/style.css"); .hero { background: url(https://track.test/bg.png); }</style></head><body>` +
        `<script>alert("xss")</script>` +
        `<iframe src="https://track.test/frame"></iframe>` +
        `<p onclick="evil()">正文内容</p>` +
        `<img src="https://track.test/pixel.gif" width="1" height="1" />` +
        `<img src="//track.test/proto-rel.png" />` +
        `<img src="&#104;ttps://track.test/entity.png" />` +
        `<img srcset="https://track.test/1x.png 1x, https://track.test/2x.png 2x" />` +
        `<div style="background-image: url('http://track.test/inline.jpg')">区块</div>` +
        `<a href="javascript:alert(1)">危险链接</a>` +
        `<a href="https://docs.example.com/report">正常外链</a>` +
        `<img src="cid:logo@veloom.local" alt="Logo" />` +
        `</body></html>`,
      `--${altBoundary}--`,
      `--${boundary}`,
      `Content-Type: image/png; name="logo.png"`,
      `Content-Disposition: inline; filename="logo.png"`,
      `Content-ID: <logo@veloom.local>`,
      `Content-Transfer-Encoding: base64`,
      ``,
      TINY_PNG.toString("base64"),
      `--${boundary}`,
      `Content-Type: text/plain; charset="utf-8"`,
      `Content-Disposition: attachment; filename*=UTF-8''%E8%B4%A2%E5%8A%A1%E6%B8%85%E5%8D%95.txt`,
      `Content-Transfer-Encoding: base64`,
      ``,
      attachBytes.toString("base64"),
      `--${boundary}`,
      `Content-Type: application/octet-stream`,
      `Content-Disposition: attachment; filename="credentials.json"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      Buffer.from('{"secret":"nope"}').toString("base64"),
      `--${boundary}--`,
    ].join("\r\n");

    const emlPath = join(root, "review.eml");
    await writeFile(emlPath, rawEml, "utf8");

    const preview = await readWorkspaceEmlPreview(emlPath);
    assert.equal(preview.subject, "季度复盘会议纪要");
    assert.equal(preview.from, "张经理 <zhang@example.com>");
    assert.equal(preview.cc, "audit@example.com");
    assert.ok(preview.textBody.includes("Wave 4"));
    assert.equal(preview.attachments.length, 3);
    assert.equal(preview.attachments[1]?.fileName, "财务清单.txt");

    // Strict offline privacy sanitization assertions
    const html = preview.sanitizedHtmlBody ?? "";
    assert.ok(html.length > 0);
    assert.equal(
      html.includes("track.test"),
      false,
      "Zero remote tracking URLs may remain in sanitized HTML"
    );
    assert.equal(/<script/i.test(html), false, "Scripts must be stripped");
    assert.equal(/<iframe/i.test(html), false, "Iframes must be stripped");
    assert.equal(/onclick=/i.test(html), false, "Event handlers must be stripped");
    assert.equal(/javascript:/i.test(html), false, "javascript: URLs must be stripped");
    assert.ok(
      preview.blockedRemoteImagesCount >= 8,
      `Expected >=8 blocked remote resources, got ${preview.blockedRemoteImagesCount}`
    );
    assert.ok(html.includes("data:image/png;base64,"), "Verified inline CID PNG should resolve offline");
    assert.ok(
      html.includes('href="https://docs.example.com/report"'),
      "Safe anchor href should be preserved"
    );

    // DocumentReader reads .eml cleanly
    const emlDoc = await readStructuredDocument({ filePath: emlPath });
    assert.ok(emlDoc.text.includes("Subject: 季度复盘会议纪要"));
    assert.ok(emlDoc.text.includes("财务清单.txt"));

    // Exclusive non-overwriting attachment save + sensitive-file blocking
    const saved1 = await saveWorkspaceEmlAttachment(emlPath, root, 1);
    assert.equal(saved1.ok, true);
    assert.equal(saved1.relativePath, "财务清单.txt");
    assert.equal(await readFile(saved1.savedPath!, "utf8"), "Q4 财务核对清单内容");

    const saved2 = await saveWorkspaceEmlAttachment(emlPath, root, 1);
    assert.equal(saved2.ok, true);
    assert.equal(saved2.relativePath, "财务清单 (2).txt");

    const blockedSensitive = await saveWorkspaceEmlAttachment(emlPath, root, 2);
    assert.equal(blockedSensitive.ok, false);
    assert.match(blockedSensitive.error ?? "", /安全拦截|受保护敏感/);

    const outOfRange = await saveWorkspaceEmlAttachment(emlPath, root, 99);
    assert.equal(outOfRange.ok, false);

    // Direct sanitizer check for CSS expression & obfuscated uppercase scheme
    const directSan = sanitizeEmailHtmlOffline(
      `<IMG SRC="HTTPS://evil.tracker/a.png" ONERROR="alert(1)"><div style="width:expression(alert(1));background:url(//evil.tracker/b.png)">Hi</div>`
    );
    assert.equal(directSan.sanitizedHtml.includes("evil.tracker"), false);
    assert.equal(/onerror|expression/i.test(directSan.sanitizedHtml), false);
    assert.equal(directSan.blockedRemoteImagesCount, 2);

    // Quick parseEmlBuffer smoke on malformed empty body
    const minimal = parseEmlBuffer(Buffer.from("Subject: Simple\r\nFrom: a@b.com\r\n\r\nHello world"));
    assert.equal(minimal.preview.subject, "Simple");
    assert.equal(minimal.preview.textBody, "Hello world");
    assert.equal(minimal.preview.blockedRemoteImagesCount, 0);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});
