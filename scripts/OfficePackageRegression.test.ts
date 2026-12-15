import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DOMParser } from "@xmldom/xmldom";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { editXlsxInPlace, replaceTextInWordXml } from "../apps/desktop/src/OfficeInPlaceEditor.js";

async function workbookPath(t: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-office-parts-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "book.xlsx");
}

test("编辑单元格保留其他工作表的图表、绘图关系及原始部件", async (t) => {
  const path = await workbookPath(t);
  const template = new ExcelJS.Workbook();
  template.addWorksheet("数据").addRows([["金额"], [210]]);
  template.addWorksheet("看板").getCell("A1").value = "业务看板";
  const source = await JSZip.loadAsync(await template.xlsx.writeBuffer());
  const ns = "http://schemas.openxmlformats.org";
  const rel = ns + "/officeDocument/2006/relationships";
  async function insert(file: string, endTag: string, value: string) {
    const original = await source.file(file)!.async("string");
    source.file(file, original.replace(endTag, value + endTag));
  }
  function relationships(id: string, type: string, target: string) {
    return `<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="${id}" Type="${rel}/${type}" Target="${target}"/></Relationships>`;
  }
  await insert("xl/worksheets/sheet2.xml", "</worksheet>", '<drawing r:id="rId7"/>');
  source.file(
    "xl/worksheets/_rels/sheet2.xml.rels",
    relationships("rId7", "drawing", "../drawings/drawing3.xml")
  );
  source.file("xl/drawings/_rels/drawing3.xml.rels", relationships("rId2", "chart", "../charts/chart4.xml"));
  source.file(
    "xl/drawings/drawing3.xml",
    `<xdr:wsDr xmlns:xdr="${ns}/drawingml/2006/spreadsheetDrawing" xmlns:c="${ns}/drawingml/2006/chart" xmlns:r="${rel}"><xdr:absoluteAnchor><xdr:graphicFrame><c:chart r:id="rId2"/></xdr:graphicFrame></xdr:absoluteAnchor></xdr:wsDr>`
  );
  source.file(
    "xl/charts/chart4.xml",
    `<c:chartSpace xmlns:c="${ns}/drawingml/2006/chart"><c:chart><c:plotArea><c:barChart><c:ser><c:val><c:numRef><c:f>'数据'!$A$2</c:f></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`
  );
  await insert(
    "[Content_Types].xml",
    "</Types>",
    '<Override PartName="/xl/drawings/drawing3.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/><Override PartName="/xl/charts/chart4.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>'
  );
  await writeFile(path, await source.generateAsync({ type: "nodebuffer" }));

  await editXlsxInPlace(path, [{ op: "set_cell", sheet: "数据", cell: "D1", value: "已核对" }]);
  const after = await JSZip.loadAsync(await readFile(path));
  for (const part of Object.values(source.files)) {
    if (part.dir || part.name === "xl/worksheets/sheet1.xml") continue;
    assert.deepEqual(
      await after.file(part.name)?.async("nodebuffer"),
      await part.async("nodebuffer"),
      part.name
    );
  }
  assert.match(await after.file("xl/worksheets/sheet1.xml")!.async("string"), /已核对/);

  await editXlsxInPlace(path, [{ op: "rename_sheet", sheet: "数据", newName: "销售" }]);
  const renamed = await JSZip.loadAsync(await readFile(path));
  assert.match(await renamed.file("xl/charts/chart4.xml")!.async("string"), /'销售'!\$A\$2/);
});

test("删行平移合并单元格、表和筛选范围，保留表头及客户数据", async (t) => {
  const path = await workbookPath(t);
  const original = new ExcelJS.Workbook();
  const sheet = original.addWorksheet("销售");
  sheet.pageSetup.printArea = "A1:B5";
  sheet.pageSetup.printTitlesRow = "2:3";
  sheet.getCell("A1").value = "删除此行";
  sheet.getCell("A2").value = "销售明细";
  sheet.mergeCells("A2:B2");
  sheet.addTable({
    name: "Sales",
    ref: "A3",
    headerRow: true,
    columns: [{ name: "客户" }, { name: "金额" }],
    rows: [
      ["甲", 210],
      ["乙", 300],
    ],
  });
  await original.xlsx.writeFile(path);
  await editXlsxInPlace(path, [{ op: "delete_rows", sheet: "销售", startRow: 1 }]);
  const updated = new ExcelJS.Workbook();
  await updated.xlsx.readFile(path);
  const final = updated.getWorksheet("销售")!;
  assert.equal(final.pageSetup.printArea, "A1:B4");
  assert.equal(final.pageSetup.printTitlesRow, "1:2");
  assert.equal(final.getCell("B1").master.address, "A1");
  assert.equal(final.getCell("A1").value, "销售明细");
  assert.equal(final.getCell("A2").value, "客户");
  assert.equal(final.getCell("A3").value, "甲");
  assert.equal(final.getCell("B4").value, 300);
  const zip = await JSZip.loadAsync(await readFile(path));
  const table = new DOMParser().parseFromString(
    await zip.file("xl/tables/table1.xml")!.async("string"),
    "application/xml"
  );
  assert.equal(table.documentElement.getAttribute("ref"), "A2:B4");
  assert.equal(table.getElementsByTagName("autoFilter")[0].getAttribute("ref"), "A2:B4");
});

test("Word 连续短语可跨格式运行，保留制表符、换行和手动换行前后的文字", () => {
  const paragraph = (separator: string) =>
    `<w:p><w:r><w:t>周五</w:t></w:r>${separator}<w:r><w:rPr><w:b/></w:rPr><w:t>交付</w:t></w:r></w:p>`;
  const controls = ["tab", "br", "cr"].map((tag) => paragraph(`<w:r><w:${tag}/></w:r>`)).join("");
  const phrase = paragraph("");
  for (const replaceAll of [true, false]) {
    const result = replaceTextInWordXml(controls + phrase + phrase, "周五交付", "下周交付", replaceAll);
    assert.equal(result.count, replaceAll ? 2 : 1);
    assert.ok(result.xml.startsWith(controls));
    assert.ok(result.xml.includes("<w:b/>"));
    assert.equal(result.xml.endsWith(phrase), !replaceAll);
  }
});
