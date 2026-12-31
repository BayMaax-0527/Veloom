import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Document, Packer, Paragraph, TextRun } from "docx";
import { app, BrowserWindow, nativeImage } from "electron";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { executeOfficeDocumentTool } from "../apps/desktop/src/OfficeDocumentTools.js";

const root = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(root, "Project");
const scratchDir = join(root, "Scratch");
const presentation = join(root, "External.pptx");
app.on("window-all-closed", () => {});

async function slides() {
  const zip = new JSZip();
  const ids = [1, 2, 3, 4, 5];
  const rels = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const ns =
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="' +
    rels +
    '"';
  zip.file(
    "ppt/presentation.xml",
    `<p:presentation ${ns}><p:sldIdLst>${ids.map((i) => `<p:sldId id="${255 + i}" r:id="id${i}"/>`).join("")}</p:sldIdLst><p:sldSz cx="9525000" cy="5715000"/></p:presentation>`
  );
  zip.file(
    "ppt/_rels/presentation.xml.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${ids.map((i) => `<Relationship Id="id${i}" Type="${rels}/slide" Target="slides/slide${i}.xml"/>`).join("")}</Relationships>`
  );
  for (const i of ids)
    zip.file(
      "ppt/slides/slide" + i + ".xml",
      `<p:sld ${ns}><p:cSld><p:spTree>
  <p:sp><p:spPr><a:xfrm><a:off x="952500" y="${i * 650000}"/><a:ext cx="6600000" cy="800000"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="B7DCF6"/></a:solidFill></p:spPr>
  <p:txBody><a:bodyPr anchor="ctr"/><a:p><a:r><a:rPr sz="2400"/><a:t>销售趋势 Sales ${i}</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld></p:sld>`
    );
  await writeFile(presentation, await zip.generateAsync({ type: "nodebuffer" }));
}

async function fixtures() {
  await mkdir(projectRoot);
  await mkdir(scratchDir);
  const doc = new Document({
    sections: [
      {
        children: Array.from(
          { length: 6 },
          (_, i) =>
            new Paragraph({
              pageBreakBefore: i > 0,
              children: [
                new TextRun({
                  text: "Section " + (i + 1) + " 月度分析 " + "M".repeat(i + 1),
                  size: i ? 52 : 20,
                  bold: true,
                }),
              ],
            })
        ),
      },
    ],
  });
  await writeFile(join(scratchDir, "draft.docx"), await Packer.toBuffer(doc));
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("分部");
  sheet.addRows([
    ["Department", "Amount"],
    ["North", 123456.78],
    ["South", 8765.43],
  ]);
  sheet.getColumn(1).width = 22;
  sheet.getColumn(2).numFmt = "#,##0.00";
  sheet.getColumn(2).width = 18;
  sheet.getCell("B2").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF22509F" } };
  await book.xlsx.writeFile(join(projectRoot, "data.xlsx"));
}

async function probe() {
  await app.whenReady();
  app.dock?.hide();
  await fixtures();
  await slides();
  const source = join(scratchDir, "draft.docx");
  const original = await readFile(source);
  const ctx = {
    projectRoot,
    scratchDir,
    replication: true,
    authorizedLocalPaths: new Set([presentation]),
    permit: async () => true,
    denied: () => ({ isError: true, outputText: "denied" }),
    onWrite: () => assert.fail("Snapshot wrote to disk"),
    deps: { findSoffice: async () => assert.fail("Office application used for a native snapshot") },
  };
  const count = BrowserWindow.getAllWindows().length;
  const times: number[] = [];
  const request = async (path: string, args: Record<string, unknown>, wanted: number[]) => {
    const start = performance.now();
    const result = await executeOfficeDocumentTool("veloom_document_render", { path, ...args }, ctx);
    times.push(Math.round(performance.now() - start));
    assert.ok(!result.isError, result.outputText);
    assert.deepEqual(
      result.images?.map((image) => image.page),
      wanted
    );
    assert.equal(BrowserWindow.getAllWindows().length, count);
    return result.images!.map((image) => {
      const png = Buffer.from(image.dataBase64, "base64");
      assert.equal(png.subarray(1, 4).toString(), "PNG");
      const img = nativeImage.createFromBuffer(png);
      const bytes = img.toBitmap();
      assert.ok(img.getSize().width > 0 && bytes.some((v) => v < 180), "Blank Office page");
      return png;
    });
  };
  const first = await request("draft.docx", {}, [1, 2, 3]);
  const all = await request(source, { pages: "1-6" }, [1, 2, 3, 4, 5, 6]);
  assert.notDeepEqual(first[0], first[1]);
  assert.deepEqual(first[1], all[1]);
  const [part] = await request("data.xlsx", { sheet: "分部", range: "A1:B3" }, [1]);
  const [cell] = await request("data.xlsx", { sheet: "分部", range: "B2" }, [1]);
  assert.notDeepEqual(part, cell);
  const [intro, end] = await request(presentation, { pages: [1, 5], dpi: 96 }, [1, 5]);
  assert.notDeepEqual(intro, end);
  assert.equal(intro.readUInt32BE(16), 1000);
  assert.equal(intro.readUInt32BE(20), 600);
  const canceled = new AbortController();
  const stop = () => canceled.abort();
  app.once("browser-window-created", stop);
  try {
    await assert.rejects(
      executeOfficeDocumentTool(
        "veloom_document_render",
        { path: source, pages: [1] },
        { ...ctx, signal: canceled.signal }
      ),
      { name: "AbortError" }
    );
  } finally {
    app.off("browser-window-created", stop);
  }
  const missing = await executeOfficeDocumentTool("veloom_document_render", { path: "absent.xlsx" }, ctx);
  assert.ok(missing.isError);
  assert.equal(BrowserWindow.getAllWindows().length, count);
  assert.deepEqual(original, await readFile(source));
  console.log(
    "OFFICE_SNAPSHOT_OK",
    JSON.stringify({ times, requestedPages: [3, 6, 1, 1, 2], windows: count })
  );
}
probe().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  }
);
