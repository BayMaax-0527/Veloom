import { readFile, writeFile } from "node:fs/promises";
import ExcelJS from "exceljs";
import { selection } from "@veloom/shared/DocumentSpreadsheet.js";
import {
  convertLegacyOfficeViaSoffice,
  isZipMagicBuffer,
  LegacyXlsNeedsSofficeError,
  parseLegacyXlsBuffer,
} from "@veloom/shared/LegacyXlsReader.js";
import { loadBoundedOfficeZip } from "@veloom/shared/SafeOfficeZip.js";
import type { PromptAttachmentDocScope } from "@veloom/shared/Types.js";
import type { ReplicationFile } from "./ReplicationFiles.js";
import { readScopedStructuredDocument } from "./ScopedDocumentRead.js";

async function loadSpreadsheetForSelection(path: string, bytes: Buffer, signal: AbortSignal) {
  const source = new ExcelJS.Workbook();
  if (isZipMagicBuffer(bytes)) {
    await loadBoundedOfficeZip(bytes);
    await source.xlsx.load(bytes as unknown as ExcelJS.Buffer);
    return source;
  }
  try {
    const parsed = parseLegacyXlsBuffer(bytes);
    for (const sheetData of parsed.sheets) {
      const ws = source.addWorksheet(sheetData.name);
      for (const [r, cells] of sheetData.rows.entries()) {
        for (const c of cells) {
          ws.getCell(r, c.col).value = c.numeric !== undefined ? c.numeric : c.text;
        }
      }
    }
    return source;
  } catch (err) {
    if (!(err instanceof LegacyXlsNeedsSofficeError)) throw err;
    const convertedBytes = await convertLegacyOfficeViaSoffice(path, "xlsx", signal);
    await loadBoundedOfficeZip(convertedBytes);
    await source.xlsx.load(convertedBytes as unknown as ExcelJS.Buffer);
    return source;
  }
}

// Never carry the answer, orphaned shared strings or hidden chart caches into the trial.
// A fresh workbook keeps the original source coordinates and typed scalar values.
export async function writeRehearsalSelection(
  path: string,
  destination: string,
  items: ReplicationFile[],
  spreadsheet: boolean,
  signal: AbortSignal
) {
  const hasUnscopedSource = items.some((item) => item.role !== "target" && !item.docScope);
  const regions = items.filter((item): item is ReplicationFile & { docScope: PromptAttachmentDocScope } =>
    Boolean(item.docScope)
  );
  if (!spreadsheet) {
    const parts: string[] = [];
    for (const { role, docScope: scope } of regions) {
      if (role === "target") continue;
      const read = await readScopedStructuredDocument({ filePath: path, scope, signal, textOnly: true });
      if (read.remaining.length || read.unavailable.length)
        throw new Error([...read.unavailable, ...read.remaining].join("\n"));
      parts.push(scope.label, read.text);
    }
    await writeFile(destination, parts.join("\n"), { flag: "wx", signal });
    return;
  }
  const bytes = await readFile(path, { signal });
  const source = await loadSpreadsheetForSelection(path, bytes, signal);
  const ranges = regions.map(({ role, docScope }) => {
    const bounds = selection(docScope);
    const sheet = bounds.sheet ? source.getWorksheet(bounds.sheet) : source.worksheets[0];
    if (!sheet) throw new Error("未找到彩排选区工作表 " + docScope.label);
    const rows = docScope.selectedRows ? new Set(docScope.selectedRows) : undefined;
    return {
      role,
      sheet,
      contains: (r: number, c: number) =>
        r >= bounds.r1 && r <= bounds.r2 && c >= bounds.c1 && c <= bounds.c2 && (!rows || rows.has(r)),
    };
  });
  const out = new ExcelJS.Workbook();
  for (const tab of source.worksheets) {
    const areas = ranges.filter((range) => range.sheet === tab);
    if (!hasUnscopedSource && !areas.some((area) => area.role !== "target")) continue;
    const pickedCells: Array<{ r: number; c: number; value: ExcelJS.CellValue; numFmt?: string }> = [];
    tab.eachRow((row, r) => {
      signal.throwIfAborted();
      row.eachCell((cell, c) => {
        const targetHit = areas.some((area) => area.role === "target" && area.contains(r, c));
        const sourceHit =
          hasUnscopedSource || areas.some((area) => area.role !== "target" && area.contains(r, c));
        if (!sourceHit || targetHit) return;
        if (cell.type === ExcelJS.ValueType.Formula && cell.result === undefined)
          throw new Error("彩排来源公式缺少结果 " + tab.name + "!" + cell.address);
        pickedCells.push({
          r,
          c,
          value: cell.type === ExcelJS.ValueType.Formula ? cell.result : cell.value,
          numFmt: cell.numFmt,
        });
      });
    });
    if (!pickedCells.length && hasUnscopedSource && areas.some((area) => area.role === "target")) continue;
    const sheet = out.addWorksheet(tab.name);
    for (const item of pickedCells) {
      const copy = sheet.getCell(item.r, item.c);
      copy.value = item.value;
      if (item.numFmt) copy.numFmt = item.numFmt;
    }
  }
  if (out.worksheets.length === 0) {
    out.addWorksheet("Source");
  }
  await writeFile(destination, Buffer.from(await out.xlsx.writeBuffer()), { flag: "wx", signal });
}
