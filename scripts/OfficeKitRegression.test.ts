import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { readSpreadsheet } from "@veloom/shared/DocumentSpreadsheet.js";
import { editXlsxBuffer, editXlsxInPlace } from "@veloom/shared/OfficeInPlaceEditor.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  EmptyFormulaCaches,
  extractExcelJsCell,
  type ParsedSpreadsheetCell,
  parseXlsxOoxmlFallback,
} from "@veloom/shared/SpreadsheetOoxml.js";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { syncPortableOfficeKit } from "../apps/desktop/src/PortableOfficeKit.js";
import {
  PORTABLE_PYTHON_VERSION,
  resolvePortableRuntimePaths,
} from "../apps/desktop/src/PortableRuntimeManifest.js";
import { previewSpreadsheetBytes } from "../apps/desktop/src/Spreadsheet.js";
import { parseExcelInputToOp } from "../packages/ui/src/components/SpreadsheetEditHelpers.js";

const python = spawnSync(
  "python3",
  ["-B", "-c", "import sys,openpyxl,docx,pptx,xlsxwriter,lxml;print(sys.executable)"],
  { encoding: "utf8" }
);
test("Office kit installs in a fresh environment and runs on native files", {
  skip: python.status === 0 ? false : "Python Office dependencies unavailable",
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "VeloomOffice"));
  t.after(async () => {
    await moveToSystemTrash(home);
  });
  const paths = resolvePortableRuntimePaths(home);
  const lib = process.platform === "win32" ? "Lib" : join("lib", "python" + PORTABLE_PYTHON_VERSION);
  const site = join(paths.venvDir, lib, "site-packages");
  await syncPortableOfficeKit(paths);
  const fixtures = resolve("scripts/fixtures");
  const run = (cwd: string, ...args: string[]) => {
    const result = spawnSync(python.stdout.trim(), ["-B", ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, PYTHONPATH: site },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  };
  run(
    home,
    "-c",
    "from veloom_office_kit import inspect_xlsx_anatomy, write_dual_formula, finalize_xlsx_dual_cache, expand_dynamic_band, audit_xlsx_completeness, swap_pivot_or_dashboard_source, inspect_pptx_reference, apply_pptx_timing_preset, inspect_docx_reference, set_docx_pagination"
  );
  for (const script of (await readdir(fixtures)).filter((s) => /^Office[A-Za-z]+Test\.py$/.test(s))) {
    await t.test(script, async () => {
      const cwd = join(home, script);
      await mkdir(cwd);
      run(cwd, join(fixtures, script));
      if (script === "OfficeFormulaTest.py") await verifyReaders(join(cwd, "Dual.xlsx"));
    });
  }
});

async function verifyReaders(filePath: string) {
  const bytes = await readFile(filePath);
  const zip = await JSZip.loadAsync(bytes);
  const empty = new EmptyFormulaCaches();
  for (const entry of Object.values(zip.files)) {
    if (!entry.dir) empty.inspect(entry.name, await entry.async("string"));
  }
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(bytes as unknown as ExcelJS.Buffer);
  empty.apply(book);
  const parsed = await parseXlsxOoxmlFallback(zip);
  const ws = book.worksheets[0]!;
  const matrix = (r: number, c: number) => parsed[0]!.rows.get(r)?.find((x) => x.col === c);
  for (const read of [(r: number, c: number) => extractExcelJsCell(ws.getCell(r, c), c), matrix]) {
    function check(address: string, expect: string | number, formula?: string) {
      const cell = ws.getCell(address);
      const item: ParsedSpreadsheetCell | undefined = read(Number(cell.row), Number(cell.col));
      assert.ok(item, address);
      assert.equal(item.issue, undefined, address);
      assert.equal(item.text, String(expect), address);
      assert.equal(item.numeric, typeof expect === "number" ? expect : undefined, address);
      if (formula) assert.equal(item.formula, formula, address);
      else assert.equal(item.formula, undefined, address);
    }
    check("B1", 102, "SUM(A1:A3)");
    check("B2", 102, "SUM(A1:A2)");
    check("B3", "完成", 'IF(A3>0,"完成","")');
    check("B4", "false", "AND(A1>0,A2<0)");
    check("B5", "2026-02-01T00:00:00.000Z", "DATE(2026,2,1)");
    check("B6", "", 'IF(A1<0,"X","")');
    check("B7", 0, "A1-A1");
    check("B8", 0.3, "1/10+2/10");
    check("C1", 10, "_xlfn.XLOOKUP(A1,A1:A3,A1:A3)");
    check("C2", 1, "_xlfn.IFS(A1>5,1,TRUE,0)");
    check("C3", 50, '_xlfn.MAXIFS(A1:A3,A1:A3,">0")');
    check("C4", 10, '_xlfn.MINIFS(A1:A3,A1:A3,">0")');
    check("C5", "FILTER(", '_xlfn.SWITCH(A1,10,"FILTER(","")');
    check("D1", 10, "_xlfn.UNIQUE(A1:A3)");
    check("D2", 50);
    check("D3", 42);
    for (const col of ["E", "F"]) {
      check(col + "1", 50, "_xlfn._xlws.FILTER(A1:A3,A1:A3>10)");
      check(col + "2", 42);
    }
    check("G1", 1, "_xlfn.SEQUENCE(2,2)");
    check("H1", 2);
    check("G2", 3);
    check("H2", 4);
    check("I1", 42, "A3");
    assert.equal(read(2, 9)?.issue, "公式无缓存值");
  }
  for (const cell of [
    extractExcelJsCell(book.worksheets[1]!.getCell("C2"), 3),
    parsed[1]!.rows.get(2)?.[0],
  ]) {
    assert.equal(cell?.formula, "'原始数据'!B1");
    assert.equal(cell.numeric, 102);
    assert.equal(cell.issue, undefined);
  }
  const doc = await readSpreadsheet({ filePath, mode: "read" }, ".xlsx");
  assert.deepEqual(doc.unavailable, ["原始数据!I2: 公式无缓存值"]);
  const preview = await previewSpreadsheetBytes(bytes, ".xlsx");
  assert.deepEqual(
    preview.sheets[0]!.rows.map((r) => r[1]),
    ["102.00", "102", "完成", "false", "2026-02-01", "", "0", "0.30"]
  );
}

test("in-place edits keep the original macro workbook package, contents and relationships", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "VeloomMacro"));
  t.after(async () => {
    await moveToSystemTrash(home);
  });
  const filePath = join(home, "预算.xlsm");
  const book = new ExcelJS.Workbook();
  book.addWorksheet("部门").getCell("A1").value = 52;
  const zip = await JSZip.loadAsync(await book.xlsx.writeBuffer());
  const types = "[Content_Types].xml",
    rels = "xl/_rels/workbook.xml.rels";
  zip.file(
    types,
    (await zip.file(types)!.async("string"))
      .replace(
        "openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
        "ms-excel.sheet.macroEnabled.main+xml"
      )
      .replace(
        "</Types>",
        '<Override PartName="/xl/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/></Types>'
      )
  );
  zip.file(
    rels,
    (await zip.file(rels)!.async("string")).replace(
      "</Relationships>",
      '<Relationship Id="vba" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/></Relationships>'
    )
  );
  const part = "xl/vbaProject.bin";
  zip.file(part, Buffer.from("opaque binary fixture"));
  await writeFile(filePath, await zip.generateAsync({ type: "nodebuffer" }));
  await editXlsxInPlace(filePath, [{ op: "set_cell", sheet: "部门", cell: "A1", value: 112 }]);
  const bytes = await readFile(filePath);
  const actual = await JSZip.loadAsync(bytes);
  for (const name of [types, rels, part])
    assert.deepEqual(await actual.file(name)!.async("nodebuffer"), await zip.file(name)!.async("nodebuffer"));
  assert.equal((await previewSpreadsheetBytes(bytes, ".xlsm")).sheets[0]!.rows[0]![0], "112");
  assert.match((await readSpreadsheet({ filePath }, ".xlsm")).text, /112/);
});

test("sidebar honors workbook precision without rescaling numeric data used for calculation", async () => {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Amounts");
  sheet.getCell("A1").value = 0.12;
  sheet.getCell("A1").numFmt = "0%";
  sheet.getCell("B1").value = { formula: "91/200", result: 0.455 };
  sheet.getCell("B1").numFmt = "0.00%";
  sheet.getCell("C1").value = 1200;
  sheet.getCell("C1").numFmt = "#,##0.00";
  const data = Buffer.from(await book.xlsx.writeBuffer());
  const zip = await JSZip.loadAsync(data);
  const display = ["12%", "45.50%", "1,200.00"];
  const preview = (await previewSpreadsheetBytes(data, ".xlsx")).sheets[0]!;
  assert.deepEqual(preview.rows[0], display);
  assert.deepEqual(preview.numericRows?.[0], [0.12, 0.455, 1200]);
  const fallback = await parseXlsxOoxmlFallback(zip, { preview: true });
  assert.deepEqual(
    fallback[0]?.rows.get(1)?.map((c) => c.numeric),
    [0.12, 0.455, 1200]
  );
  assert.deepEqual(
    fallback[0]?.rows.get(1)?.map((c) => c.text),
    display
  );
  const raw = await parseXlsxOoxmlFallback(zip);
  assert.deepEqual(
    raw[0]?.rows.get(1)?.map((c) => [c.text, c.numeric]),
    [
      ["0.12", 0.12],
      ["0.455", 0.455],
      ["1200", 1200],
    ]
  );
  const { buffer } = await editXlsxBuffer(data, [
    parseExcelInputToOp("Amounts", "A1", "25%", preview.numericRows?.[0]?.[0]),
    parseExcelInputToOp("Amounts", "C1", "2,234.50", preview.numericRows?.[0]?.[2]),
  ]);
  const edited = new ExcelJS.Workbook();
  await edited.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  const actual = edited.worksheets[0]!;
  assert.equal(actual.getCell("A1").value, 0.25);
  assert.equal(actual.getCell("C1").value, 2234.5);
  assert.equal(actual.getCell("B1").formula, "91/200");
  assert.deepEqual((await previewSpreadsheetBytes(buffer, ".xlsx")).sheets[0]?.rows[0], [
    "25%",
    "45.50%",
    "2,234.50",
  ]);
});

test("sidebar retains the value and sign when a format needs conditions or more than one numeric mask", async () => {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Formats");
  sheet.addRow([-10, 10, 1.5, 1234567, 5000]);
  const formats = ["[Red][<0](0);0", "[Red][<0](0);0", "# ?/?", "000-0000", '#,##0" [?]"'];
  formats.forEach((code, i) => {
    sheet.getCell(1, i + 1).numFmt = code;
  });
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  const expected = ["-10", "10", "1.5", "1234567", "5,000 [?]"];
  assert.deepEqual((await previewSpreadsheetBytes(bytes, ".xlsx")).sheets[0]?.rows[0], expected);
  const fallback = await parseXlsxOoxmlFallback(await JSZip.loadAsync(bytes), { preview: true });
  assert.deepEqual(
    fallback[0]?.rows.get(1)?.map((c) => c.text),
    expected
  );
});
