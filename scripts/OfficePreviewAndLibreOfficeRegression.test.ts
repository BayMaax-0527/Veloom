import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import {
  getCliPluginSearchDirs,
  LIBREOFFICE_PLUGIN_ID,
  parseLatestLibreOfficeVersion,
  parseLibreOfficeSha256File,
  resolveLatestLibreOfficeMacRelease,
  syncLibreOfficePluginPreference,
} from "../apps/desktop/src/LibreOfficeRuntime.js";
import { readPptxSlides, resetSofficeBinaryCache } from "../apps/desktop/src/OfficePreview.js";
import {
  ALL_CURATED_MARKETPLACE_CATALOG,
  computePluginPopularityScore,
  decorateInstalledStatus,
} from "../apps/desktop/src/PluginMarketplaceCatalog.js";
import { readSpreadsheetCells, readSpreadsheetPreview } from "../apps/desktop/src/Spreadsheet.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { readStructuredDocument } from "../packages/shared/src/DocumentReader.js";
import { mockPublicHost } from "./fixtures/PublicHost.js";

// Valid 1x1 PNG pixel for embedded Office media fixtures
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64"
);

async function buildAnchorsCrashXlsx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  <Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>
</Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`
  );
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="销售汇总" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`
  );
  zip.file(
    "xl/styles.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
    <xf numFmtId="14" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>`
  );
  zip.file(
    "xl/sharedStrings.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">
  <si><t>项目</t></si>
  <si><t>金额</t></si>
  <si><r><t>华东大区</t></r><rPh sb="0" eb="2"><t>huadong</t></rPh></si>
</sst>`
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="inlineStr"><is><t>日期</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2"><f>SUM(100,250)</f><v>350</v></c>
      <c r="C2" s="1"><v>46000</v></c>
    </row>
    <row r="3">
      <c r="A3" t="s"/>
      <c r="B3"><f t="shared" si="0">B2*2</f><v>700</v></c>
    </row>
  </sheetData>
  <mergeCells count="1"><mergeCell ref="A2:A2"/></mergeCells>
  <drawing r:id="rId1"/>
</worksheet>`
  );
  zip.file(
    "xl/worksheets/_rels/sheet1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>
</Relationships>`
  );
  // Namespace-less <wsDr xmlns="..."> — exact trigger for ExcelJS@4.4.0 "Cannot read properties of undefined (reading 'anchors')"
  zip.file(
    "xl/drawings/drawing1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<wsDr xmlns="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <twoCellAnchor>
    <from><col>3</col><colOff>0</colOff><row>1</row><rowOff>0</rowOff></from>
    <to><col>5</col><colOff>0</colOff><row>4</row><rowOff>0</rowOff></to>
    <pic>
      <blipFill><a:blip r:embed="rId1"/></blipFill>
    </pic>
  </twoCellAnchor>
</wsDr>`
  );
  zip.file(
    "xl/drawings/_rels/drawing1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>`
  );
  zip.file("xl/media/image1.png", TINY_PNG);
  return zip.generateAsync({ type: "nodebuffer" });
}

async function buildStyledPptx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
</Types>`
  );
  zip.file(
    "ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>`
  );
  zip.file(
    "ppt/_rels/presentation.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`
  );
  zip.file(
    "ppt/theme/theme1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="VeloomTheme">
  <a:themeElements>
    <a:clrScheme name="Veloom">
      <a:dk1><a:srgbClr val="111827"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="1E293B"/></a:dk2>
      <a:lt2><a:srgbClr val="F1F5F9"/></a:lt2>
      <a:accent1><a:srgbClr val="2563EB"/></a:accent1>
      <a:accent2><a:srgbClr val="F97316"/></a:accent2>
    </a:clrScheme>
    <a:fontScheme name="VeloomFont">
      <a:majorFont><a:latin typeface="Inter"/><a:ea typeface="PingFang SC"/></a:majorFont>
      <a:minorFont><a:latin typeface="Inter"/><a:ea typeface="PingFang SC"/></a:minorFont>
    </a:fontScheme>
  </a:themeElements>
</a:theme>`
  );
  zip.file(
    "ppt/slideMasters/slideMaster1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:bg>
      <p:bgPr>
        <a:gradFill>
          <a:gsLst>
            <a:gs pos="0"><a:srgbClr val="0F172A"/></a:gs>
            <a:gs pos="100000"><a:schemeClr val="accent1"><a:shade val="55000"/></a:schemeClr></a:gs>
          </a:gsLst>
          <a:lin ang="2700000"/>
        </a:gradFill>
      </p:bgPr>
    </p:bg>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="10" name="TopAccentBar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="180000"/></a:xfrm>
          <a:prstGeom prst="rect"/>
          <a:solidFill><a:schemeClr val="accent2"/></a:solidFill>
        </p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2"/>
  <p:txStyles>
    <p:titleStyle>
      <a:lvl1pPr algn="l"><a:defRPr sz="3600" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:defRPr></a:lvl1pPr>
    </p:titleStyle>
  </p:txStyles>
</p:sldMaster>`
  );
  zip.file(
    "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`
  );
  zip.file(
    "ppt/slideLayouts/slideLayout1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="TitlePh"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="609600" y="457200"/><a:ext cx="10972800" cy="914400"/></a:xfrm></p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sldLayout>`
  );
  zip.file(
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`
  );
  zip.file(
    "ppt/slides/slide1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:p><a:r><a:t>季度经营复盘</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:grpSp>
        <p:grpSpPr>
          <a:xfrm>
            <a:off x="609600" y="1600000"/><a:ext cx="5400000" cy="2400000"/>
            <a:chOff x="0" y="0"/><a:chExt cx="5400000" cy="2400000"/>
          </a:xfrm>
        </p:grpSpPr>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="3" name="CalloutCard"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
          <p:spPr>
            <a:xfrm><a:off x="0" y="0"/><a:ext cx="5400000" cy="2400000"/></a:xfrm>
            <a:prstGeom prst="roundRect"/>
            <a:solidFill><a:srgbClr val="1E293B"/></a:solidFill>
            <a:ln w="19050"><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></a:ln>
          </p:spPr>
          <p:txBody>
            <a:bodyPr anchor="ctr"/>
            <a:p>
              <a:pPr algn="l"><a:buChar char="•"/></a:pPr>
              <a:r><a:rPr sz="1800" b="1"><a:solidFill><a:srgbClr val="F8FAFC"/></a:solidFill></a:rPr><a:t>营收同比增长 32%</a:t></a:r>
            </a:p>
          </p:txBody>
        </p:sp>
      </p:grpSp>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="4" name="Logo" descr="品牌图标"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rId2"/></p:blipFill>
        <p:spPr><a:xfrm><a:off x="6500000" y="1600000"/><a:ext cx="1800000" cy="1800000"/></a:xfrm></p:spPr>
      </p:pic>
      <p:graphicFrame>
        <p:xfrm><a:off x="609600" y="4300000"/><a:ext cx="10972800" cy="2000000"/></p:xfrm>
        <a:graphic><a:graphicData><a:tbl>
          <a:tblPr firstRow="1" bandRow="1"/>
          <a:tblGrid><a:gridCol w="5486400"/><a:gridCol w="5486400"/></a:tblGrid>
          <a:tr h="500000">
            <a:tc><a:txBody><a:p><a:r><a:t>指标</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>完成率</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
          </a:tr>
          <a:tr h="500000">
            <a:tc><a:txBody><a:p><a:r><a:t>华东大区</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>118%</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
          </a:tr>
        </a:tbl></a:graphicData></a:graphic>
      </p:graphicFrame>
    </p:spTree>
  </p:cSld>
</p:sld>`
  );
  zip.file(
    "ppt/slides/_rels/slide1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>`
  );
  zip.file("ppt/media/image1.png", TINY_PNG);
  zip.file(
    "ppt/notesSlides/notesSlide1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>开场强调华东增长亮点</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:notes>`
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

test("Excel fallback recovers from ExcelJS namespace-less <wsDr> anchors crash and supports .xlsm", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-xlsx-fallback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const xlsxBuf = await buildAnchorsCrashXlsx();
  // Prove the fixture reproduces the exact ExcelJS@4.4.0 bug
  await assert.rejects(async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as unknown as ExcelJS.Buffer);
  }, /anchors/);

  const xlsxPath = join(dir, "anchors-bug.xlsx");
  const xlsmPath = join(dir, "macros-report.xlsm");
  await writeFile(xlsxPath, xlsxBuf);
  await writeFile(xlsmPath, xlsxBuf);

  const preview = await readSpreadsheetPreview(xlsxPath);
  assert.equal(preview.sheets.length, 1);
  assert.equal(preview.sheets[0]?.name, "销售汇总");
  assert.equal(preview.sheets[0]?.rows[0]?.[0], "项目");
  assert.equal(preview.sheets[0]?.rows[1]?.[0], "华东大区");
  assert.equal(preview.sheets[0]?.rows[1]?.[1], "350");
  assert.match(preview.sheets[0]?.rows[1]?.[2] ?? "", /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(preview.sheets[0]?.rows[2]?.[1], "700");

  const indexed = await readSpreadsheetCells(xlsmPath);
  assert.ok(indexed.some((c) => c.text === "华东大区" && c.location.sheet === "销售汇总"));

  const doc = await readStructuredDocument({ filePath: xlsmPath, mode: "read" });
  assert.equal(doc.kind, "spreadsheet");
  assert.deepEqual(doc.sheets, ["销售汇总"]);
  assert.match(doc.text, /华东大区/);
  assert.match(doc.text, /SUM\(100,250\)/);
  assert.ok(doc.modalities.includes("image"));

  const catalog = await readStructuredDocument({ filePath: xlsxPath, mode: "catalog" });
  assert.match(catalog.text, /image:1 销售汇总!D2/);
});

test("CoreOfficeWorker tolerates uppercase worksheet names, chartsheets, and empty shared-string cells", async () => {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`
  );
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="图表页" sheetId="1" r:id="rIdChart"/><sheet name="数据表" sheetId="2" r:id="rId1"/></sheets></workbook>`
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/sheet1.xml"/><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/SheetOne.xml"/></Relationships>`
  );
  zip.file(
    "xl/sharedStrings.xml",
    `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>预算项</t></si></sst>`
  );
  zip.file(
    "xl/worksheets/SheetOne.xml",
    `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"/></row></sheetData></worksheet>`
  );
  const bytes = await zip.generateAsync({ type: "nodebuffer" });
  const workerPath = resolve("apps/desktop/src/CoreOfficeWorker.ts");
  const result = await new Promise<{ text: string; partial: boolean } | null>((resolvePromise, reject) => {
    const worker = new Worker(workerPath, {
      execArgv: ["--import", "tsx"],
      workerData: { type: ".xlsm", bytes },
    });
    worker.once("message", (msg) => resolvePromise(msg));
    worker.once("error", reject);
  });
  assert.ok(result);
  assert.equal(result.partial, true);
  assert.match(result.text, /A1=预算项/);
});

test("PPTX styled parser preserves master gradient, layout placeholder geometry, groups, images, and tables", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-pptx-styled-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pptxPath = join(dir, "styled-deck.pptx");
  await writeFile(pptxPath, await buildStyledPptx());

  const parsed = await readPptxSlides(pptxPath);
  assert.equal(parsed.slides.length, 1);
  const slide = parsed.slides[0]!;
  assert.equal(slide.title, "季度经营复盘");
  assert.equal(slide.notes, "开场强调华东增长亮点");
  assert.match(slide.background ?? "", /^linear-gradient\(/);
  assert.equal(slide.slideWidthPx, 1280);
  assert.equal(slide.slideHeightPx, 720);

  const decoBar = slide.blocks.find((b) => b.decorative && b.kind === "shape");
  assert.ok(decoBar, "master decorative bar should be extracted");
  assert.equal(decoBar.fill, "#F97316");

  const titleBlock = slide.blocks.find((b) => b.kind === "title");
  assert.ok(titleBlock?.box, "title placeholder should inherit layout box geometry");
  assert.equal(titleBlock.paragraphs?.[0]?.runs[0]?.color, "#FFFFFF");
  assert.equal(titleBlock.paragraphs?.[0]?.runs[0]?.bold, true);

  const cardBlock = slide.blocks.find((b) => b.text.includes("营收同比增长 32%"));
  assert.ok(cardBlock?.box, "grouped card should preserve transformed bounding box");
  assert.equal(cardBlock.shapeKind, "roundRect");
  assert.equal(cardBlock.fill, "#1E293B");
  assert.equal(cardBlock.borderColor, "#F97316");
  assert.equal(cardBlock.paragraphs?.[0]?.bullet, "•");
  assert.equal(cardBlock.paragraphs?.[0]?.runs[0]?.color, "#F8FAFC");

  const imageBlock = slide.blocks.find((b) => b.kind === "image");
  assert.ok(imageBlock?.imageDataUrl?.startsWith("data:image/png;base64,"));

  const tableBlock = slide.blocks.find((b) => b.kind === "table");
  assert.deepEqual(tableBlock?.rows, [
    ["指标", "完成率"],
    ["华东大区", "118%"],
  ]);
  assert.equal(tableBlock?.styledRows?.[0]?.[0]?.fill, "#2563EB");
  assert.equal(tableBlock?.styledRows?.[0]?.[0]?.bold, true);
  assert.deepEqual(tableBlock?.colWidths, [50, 50]);
});

test("LibreOffice Marketplace plugin installs cleanly from official template with MPL-2.0 metadata", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-libreoffice-plugin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const seed = ALL_CURATED_MARKETPLACE_CATALOG.find((item) => item.id === "cli:libreoffice");
  assert.ok(seed, "LibreOffice curated marketplace entry should exist");
  assert.equal(seed.category, "知识与文档");
  assert.match(seed.developer ?? "", /MPL-2\.0/);
  assert.equal(seed.installSpec.kind, "cli_connector");
  const loScore = computePluginPopularityScore({
    name: seed.name,
    displayName: seed.displayName,
    shortDescription: seed.shortDescription,
    category: seed.category,
    featured: seed.featured,
    logoUrl: seed.logoUrl,
    hasExplicitIcon: true,
    homepageUrl: seed.homepageUrl,
    isRemoteMcp: false,
    developer: seed.developer,
    benchmarkAligned: seed.benchmarkAligned,
    curatedScoreFloor: seed.curatedScoreFloor,
  });
  assert.ok(
    loScore > 343 && loScore < 407,
    `expected LibreOffice rank #4 score in (343, 407), got ${loScore}`
  );
  if (seed.installSpec.kind === "cli_connector") {
    assert.equal(seed.installSpec.pluginId, LIBREOFFICE_PLUGIN_ID);
    assert.equal(seed.installSpec.templateName, "libreoffice");
    assert.equal(seed.installSpec.command, "soffice");
  }

  const store = new ConfigStore(dir, resolve("plugins"));
  const installed = await store.installConnectorTemplate("libreoffice", LIBREOFFICE_PLUGIN_ID);
  assert.equal(installed.created, true);
  assert.equal(installed.installedPluginId, LIBREOFFICE_PLUGIN_ID);
  const manifest = installed.plugins.find((p) => p.id === LIBREOFFICE_PLUGIN_ID);
  assert.ok(manifest);
  assert.equal(manifest.cli?.command, "soffice");
  assert.equal(manifest.removable, true);
  assert.equal((manifest.skills ?? []).length, 1);

  const idempotent = await store.installConnectorTemplate("libreoffice", LIBREOFFICE_PLUGIN_ID);
  assert.equal(idempotent.created, false);

  const decorated = decorateInstalledStatus(
    [
      {
        ...seed,
        sourceId: "official",
        sourceName: "Veloom 插件目录",
        sourceKind: "mcp_registry",
        installed: false,
      },
    ],
    installed.plugins,
    []
  );
  assert.equal(decorated[0]?.installed, true);
  assert.equal(decorated[0]?.installedPluginId, LIBREOFFICE_PLUGIN_ID);

  const searchDirs = getCliPluginSearchDirs("soffice", ["/custom/bin"]);
  assert.ok(searchDirs.length > 1);
  syncLibreOfficePluginPreference(manifest);
  resetSofficeBinaryCache();

  // Official Document Foundation stable version + SHA-256 resolver
  assert.equal(
    parseLatestLibreOfficeVersion(
      '<a href="25.8.7/">25.8.7/</a><a href="26.2.7/">26.2.7/</a><a href="26.8.3/">26.8.3/</a>'
    ),
    "26.8.3"
  );
  assert.equal(
    parseLibreOfficeSha256File(
      "66524a2350123ab7dfd48c76be86f3e8e371fb2e2acb606cd0e734e9aa455454  LibreOffice_26.8.3_MacOS_aarch64.dmg\n"
    ),
    "66524a2350123ab7dfd48c76be86f3e8e371fb2e2acb606cd0e734e9aa455454"
  );
  const mockFetch = (async () =>
    new Response('<a href="26.2.7/">26.2.7/</a><a href="26.8.3/">26.8.3/</a>', {
      status: 200,
    })) as unknown as typeof fetch;
  mockPublicHost(t, "download.documentfoundation.org");
  const resolved = await resolveLatestLibreOfficeMacRelease(mockFetch, "arm64");
  assert.equal(resolved.version, "26.8.3");
  assert.equal(
    resolved.dmgUrl,
    "https://download.documentfoundation.org/libreoffice/stable/26.8.3/mac/aarch64/LibreOffice_26.8.3_MacOS_aarch64.dmg"
  );
  assert.equal(resolved.sha256Url, `${resolved.dmgUrl}.sha256`);
});
