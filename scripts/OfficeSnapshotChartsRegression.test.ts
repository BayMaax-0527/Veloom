import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { snapshotChart } from "../apps/desktop/src/OfficeSnapshotChart.js";
import { snapshotSheet } from "../apps/desktop/src/OfficeSnapshotSheet.js";

const ns = "http://schemas.openxmlformats.org";
const chartNs = ns + "/drawingml/2006/chart";
const rel = ns + "/officeDocument/2006/relationships";
const title =
  "<c:title><c:tx><c:rich><a:p><a:r><a:t>Output &amp; hours</a:t></a:r></a:p></c:rich></c:tx></c:title>";
const axes = '<c:axId val="3"/><c:axId val="7"/>';
const axis = (id: number, side: string, max: number) =>
  `<c:valAx><c:axId val="${id}"/><c:axPos val="${side}"/><c:scaling><c:min val="0"/><c:max val="${max}"/></c:scaling></c:valAx>`;
function chart(body: string, extra = "") {
  return `<c:chartSpace xmlns:c="${chartNs}" xmlns:a="${ns}/drawingml/2006/main"><c:chart>${title}<c:plotArea>${body}<c:catAx><c:axId val="3"/><c:axPos val="b"/></c:catAx>${axis(7, "l", 120)}${extra}</c:plotArea></c:chart></c:chartSpace>`;
}
const points = (data: number[]) => data.map((n, i) => `<c:pt idx="${i}"><c:v>${n}</c:v></c:pt>`).join("");
function line(data: number[], formula = "", axisIds = axes) {
  const cache = `<c:numCache>${points(data)}</c:numCache>`;
  const values = formula
    ? `<c:numRef><c:f>${formula}</c:f>${cache}</c:numRef>`
    : `<c:numLit>${points(data)}</c:numLit>`;
  return `<c:lineChart><c:ser><c:spPr><a:ln w="28575"><a:solidFill><a:schemeClr val="accent3"/></a:solidFill></a:ln></c:spPr><c:marker><c:symbol val="circle"/><c:size val="9"/></c:marker><c:val>${values}</c:val></c:ser><c:dLbls><c:txPr><a:p><a:pPr><a:defRPr sz="1500"/></a:pPr></a:p></c:txPr><c:showVal val="1"/></c:dLbls>${axisIds}</c:lineChart>`;
}
function positions(html: string) {
  const found = /<polyline points="([^"]+)"/.exec(html);
  assert.ok(found, "native chart must draw its data");
  return found[1].split(" ").map((p) => p.split(",").map(Number));
}
test("identically titled native charts preserve opposite slopes, workbook theme and point labels", () => {
  const render = (values: number[]) =>
    snapshotChart(chart(line(values)), 620, 360, { theme: { accent3: "#4E7923" } });
  const up = render([4, 31, 87]),
    down = render([87, 31, 4]);
  const [a, b, c] = positions(up.html).map((p) => p[1]);
  const [x, y, z] = positions(down.html).map((p) => p[1]);
  assert.ok(a > b && b > c && x < y && y < z);
  assert.match(up.html, /stroke="#4e7923" stroke-width="3"/i);
  assert.match(up.html, /font-size="20"[^>]*>87<\/text>/);
  assert.match(up.html, /Output &amp; hours/);
  assert.deepEqual(down.warnings, []);
});
test("combo plot has independent vertical scales and same horizontal bins", () => {
  const bars = `<c:barChart><c:barDir val="col"/><c:ser><c:val><c:numLit>${points([30, 60])}</c:numLit></c:val></c:ser>${axes}</c:barChart>`;
  const data = bars + line([300, 600], "", '<c:axId val="3"/><c:axId val="9"/>');
  const out = snapshotChart(chart(data, axis(9, "r", 1200)), 620, 360);
  const [p, q] = positions(out.html);
  const rects = [
    ...out.html.matchAll(
      /<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)" fill="#4472c4"/gi
    ),
  ];
  assert.equal(rects.length, 2);
  for (const [i, point] of [p, q].entries()) {
    assert.ok(Math.abs(Number(rects[i][1]) + Number(rects[i][3]) / 2 - point[0]) < 0.02);
    assert.ok(Math.abs(Number(rects[i][2]) - point[1]) < 0.02);
  }
});
test("scatter uses native numeric x values, unsupported effects and external data are identified", () => {
  const scatter = `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:ser><c:xVal><c:numLit>${points([0, 1, 10])}</c:numLit></c:xVal><c:yVal><c:numLit>${points([4, 7, 10])}</c:numLit></c:yVal></c:ser>${axes}</c:scatterChart>`;
  const [a, b, c] = positions(snapshotChart(chart(scatter), 600, 300).html).map((p) => p[0]);
  assert.ok(Math.abs((b - a) / (c - a) - 0.1) < 0.001);
  const out = snapshotChart(
    chart(line([1, 2], "'[other.xlsx]Output'!$B$2:$B$3") + "<c:surface3DChart/>"),
    600,
    300,
    { ranges: new Map() }
  );
  assert.equal(positions(out.html).length, 2);
  assert.match(out.warnings.join(" "), /缓存/);
  assert.match(out.warnings.join(" "), /surface3DChart/);
});

async function fixture(root: string, formula: string, cache: number[]) {
  const file = join(root, "daily.xlsx");
  const book = new ExcelJS.Workbook();
  const data = book.addWorksheet("Source Data");
  const sheet = book.addWorksheet("Q'4");
  data.addRows([
    ["Date", "Count"],
    ["Mon", 7],
    ["Tue", 108],
    ["Wed", 12],
    ["Thu", 83],
  ]);
  if (formula.startsWith("Actuals[")) {
    data.addTable({
      name: "Actuals",
      ref: "A1",
      columns: [{ name: "Date" }, { name: "Count", totalsRowFunction: "sum" }],
      totalsRow: true,
      rows: [
        ["Mon", 7],
        ["Tue", 108],
        ["Wed", 12],
        ["Thu", 83],
      ],
    });
  }
  sheet.getColumn(1).width = 20;
  sheet.getColumn(2).width = 3;
  sheet.getColumn(3).width = 22;
  sheet.getColumn(4).hidden = true;
  sheet.getColumn(5).width = 24;
  sheet.getRow(1).height = 30;
  sheet.getRow(2).height = 18;
  sheet.getRow(3).hidden = true;
  sheet.getCell("A1").value = "Work report";
  sheet.mergeCells("A1:C1");
  sheet.getCell("A2").value = 1234567.89;
  sheet.getCell("B2").value = 1234567.89;
  sheet.getCell("A2").numFmt = sheet.getCell("B2").numFmt = "#,##0.00";
  sheet.getCell("A2").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF123456" } };
  sheet.getCell("C2").value = { formula: "3/8", result: 0.375 };
  sheet.getCell("C2").numFmt = "0.0%";
  sheet.getCell("C3").value = "Hidden row";
  sheet.getCell("D2").value = "Hidden column";
  sheet.getCell("E2").value = new Date("2026-11-23T00:00:00.000Z");
  sheet.getCell("E2").numFmt = "yyyy-mm-dd";
  sheet.getCell("E4").value = "<script>alert(1)</script>";
  const zip = await JSZip.loadAsync(await book.xlsx.writeBuffer());
  const xml = async (name: string) => zip.file(name)!.async("string");
  const links = (kind: string, path: string) =>
    `<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/${kind}" Target="${path}"/></Relationships>`;
  const page = "xl/worksheets/sheet2.xml";
  const workbook = "xl/workbook.xml";
  zip.file(
    workbook,
    (await xml(workbook)).replace(
      "</sheets>",
      `</sheets><definedNames><definedName name="Weekly">'Source Data'!$B$2:$B$5</definedName>
       <definedName name="Revenue">'Source Data'!$B$2:$B$4</definedName>
       <definedName name="Revenue" localSheetId="1">'Source Data'!$B$3:$B$5</definedName></definedNames>`
    )
  );
  const pageXml = (await xml(page)).replace(/<c r="B1"[^>]*\/>/, '<c r="B1" t="str"><v>Work report</v></c>');
  assert.match(pageXml, /<c r="B1" t="str"><v>Work report/);
  zip.file(page, pageXml.replace("</worksheet>", '<drawing r:id="rId1"/></worksheet>'));
  zip.file("xl/worksheets/_rels/sheet2.xml.rels", links("drawing", "../drawings/drawing1.xml"));
  zip.file(
    "xl/drawings/drawing1.xml",
    `<xdr:wsDr xmlns:xdr="${ns}/drawingml/2006/spreadsheetDrawing" xmlns:c="${chartNs}" xmlns:r="${rel}"><xdr:oneCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:row>5</xdr:row></xdr:from><xdr:ext cx="4572000" cy="2286000"/><xdr:graphicFrame><xdr:nvGraphicFramePr><xdr:cNvPr name="Quarterly" id="1"/></xdr:nvGraphicFramePr><c:chart r:id="rId1"/></xdr:graphicFrame></xdr:oneCellAnchor></xdr:wsDr>`
  );
  zip.file("xl/drawings/_rels/drawing1.xml.rels", links("chart", "../charts/chart1.xml"));
  zip.file("xl/charts/chart1.xml", chart(line(cache, formula)));
  const buffer = await zip.generateAsync({ type: "nodebuffer" });
  await writeFile(file, buffer);
  return { file, buffer };
}

test("native Excel display uses physical geometry, cached formulas, hidden rows and true range crop", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "WorkbookSnapshot"));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const { file, buffer } = await fixture(root, "Weekly", []);
  const out = await snapshotSheet(file, { dpi: 144, range: "'Q''4'!A1:E3" });
  const page = out.pages[0];
  assert.equal(page.page, 2);
  assert.equal(out.pageCount, 2);
  assert.equal(page.width, (20 + 3 + 22 + 24) * 7);
  assert.equal(page.height, 64);
  assert.equal(page.html.match(/Work report/g)?.length, 1);
  assert.match(page.html, /1,234,567\.89/);
  assert.match(page.html, />#+</);
  assert.match(page.html, /37\.5%/);
  assert.match(page.html, /2026-11-23/);
  assert.match(page.html, /#123456/);
  assert.doesNotMatch(page.html, /Hidden row|Hidden column|<svg|<script/);
  const full = await snapshotSheet(file, { dpi: 96, pages: [2, 1] });
  assert.deepEqual(
    full.pages.map((p) => p.page),
    [2, 1]
  );
  assert.match(full.pages[0].html, /&lt;script&gt;/);
  assert.equal(positions(full.pages[0].html).length, 4);
  assert.equal((await snapshotSheet(file, { dpi: 96 })).pages[0].page, 1);
  await assert.rejects(snapshotSheet(file, { dpi: 96, sheet: "missing" }));
  await assert.rejects(snapshotSheet(file, { dpi: 96, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(await readFile(file), buffer);
});
test("chart selection resolves source cells including defined names but never extends an old reference", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "WorkbookChart"));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const formula = "'Source Data'!$B$2:$B$4";
  const { file, buffer } = await fixture(root, formula, [99, 80, 60, 107]);
  for (const selector of ["1", "Quarterly", "Output & hours"]) {
    const out = await snapshotSheet(file, { dpi: 96, chart: selector });
    const page = out.pages[0];
    assert.equal(page.page, 2);
    assert.equal(page.width, 480);
    assert.equal(page.height, 240);
    assert.doesNotMatch(page.html, /Work report/);
    const [a, b, c, ...others] = positions(page.html);
    assert.equal(others.length, 0);
    assert.ok(b[1] < a[1] && b[1] < c[1], "current cited cells rise then fall, stale cache does not");
    assert.match(page.warnings!.join(" "), /缓存/);
    assert.ok(JSON.stringify(page.facts).includes(formula));
  }
  await assert.rejects(snapshotSheet(file, { dpi: 96, sheet: "Source Data", chart: "1" }));
  assert.deepEqual(await readFile(file), buffer);
});
test("structured table references follow data rows on the source sheet, excluding the total", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "WorkbookTable"));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const { file } = await fixture(root, "Actuals[Count]", [20]);
  const { pages } = await snapshotSheet(file, { dpi: 96, sheet: "2", chart: "1" });
  const projected = positions(pages[0].html);
  assert.equal(projected.length, 4);
  assert.ok(projected[0][1] > projected[1][1] && projected[2][1] > projected[3][1]);
});

test("Excel scaling commas after decimals apply to chart labels, excluding escaped and quoted commas", () => {
  const render = (code: string) => {
    const data = line([1234567.89, 12345.67]).replace(
      "<c:dLbls>",
      '<c:dLbls><c:numFmt formatCode="' + code + '"/>'
    );
    const xml = chart(data).replace('max val="120"', 'max val="2000000"');
    return snapshotChart(xml, 620, 360).html;
  };
  assert.match(render("#,##0.00,,&quot; M&quot;"), />1\.23 M<\/text>/);
  assert.match(render("0.0,&quot;k&quot;"), />12\.3k<\/text>/);
  assert.match(render("0.0\\,"), />12345\.7,<\/text>/);
  assert.match(render("0.0&quot;,&quot;"), />12345\.7,<\/text>/);
});

test("Excel cells honor scaled units and text sections including hidden and quoted text", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "WorkbookFormats"));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const file = join(root, "units.xlsx");
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Units");
  sheet.getColumn(1).width = 26;
  const cells: [ExcelJS.CellValue, string, string][] = [
    [1234567.89, '#,##0.00,," M"', "1.23 M"],
    [-12345.67, '0.0,"k";(0.0,"k")', "(12.3k)"],
    ["hidden", ";;;", ""],
    [123, ";;;", ""],
    ["Q4", '0;[Red]-0;"–";"SKU-"@', "SKU-Q4"],
    [{ formula: '"FY"', result: "FY" }, '0;0;0;"@;"@', "@;FY"],
    ["A", '0;0;0;"fixed"', "fixed"],
    ["B", '0;0;"zero;@"', "B"],
    ["C", '"ID-"@', "ID-C"],
    ["D", "@", "D"],
  ];
  for (const [i, [value, format]] of cells.entries()) {
    const cell = sheet.getCell(i + 1, 1);
    cell.value = value;
    cell.numFmt = format;
  }
  await writeFile(file, Buffer.from(await book.xlsx.writeBuffer()));
  const { pages } = await snapshotSheet(file, { dpi: 96 });
  const labels = [...pages[0].html.matchAll(/<span [^>]*>([^<]*)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(
    labels,
    cells.map((entry) => entry[2])
  );
});

test("Excel chart names prefer the owner or explicitly quoted sheet scope over a workbook name", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "WorkbookScope"));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  for (const formula of ["Revenue", "'Q''4'!revenue", "'Source Data'!Revenue"]) {
    const { file } = await fixture(root, formula, [30, 40, 50]);
    const { pages } = await snapshotSheet(file, { dpi: 96, chart: "1" });
    const [a, b, c] = positions(pages[0].html).map((p) => p[1]);
    if (formula === "'Source Data'!Revenue") assert.ok(a > b && b < c, "workbook series is 7, 108, 12");
    else assert.ok(a < b && b > c, "sheet series is 108, 12, 83 for " + formula);
  }
});
