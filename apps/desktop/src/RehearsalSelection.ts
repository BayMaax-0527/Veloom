import { readFile, writeFile } from "node:fs/promises";
import ExcelJS from "exceljs";
import { selection } from "@veloom/shared/DocumentSpreadsheet.js";
import { loadBoundedOfficeZip } from "@veloom/shared/SafeOfficeZip.js";
import type { PromptAttachmentDocScope } from "@veloom/shared/Types.js";
import type { ReplicationFile } from "./ReplicationFiles.js";
import { readScopedStructuredDocument } from "./ScopedDocumentRead.js";

// Never carry the answer, orphaned shared strings or hidden chart caches into the trial.
// A fresh workbook keeps the original source coordinates and typed scalar values.
export async function writeRehearsalSelection(
  path: string,
  destination: string,
  items: ReplicationFile[],
  spreadsheet: boolean,
  signal: AbortSignal
) {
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
  await loadBoundedOfficeZip(bytes);
  const source = new ExcelJS.Workbook();
  await source.xlsx.load(bytes as unknown as ExcelJS.Buffer);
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
    if (!areas.some((area) => area.role !== "target")) continue;
    const sheet = out.addWorksheet(tab.name);
    tab.eachRow((row, r) => {
      signal.throwIfAborted();
      row.eachCell((cell, c) => {
        const picks = areas.filter((area) => area.contains(r, c));
        if (!picks.length || picks.some((area) => area.role === "target")) return;
        const copy = sheet.getCell(r, c);
        if (cell.type === ExcelJS.ValueType.Formula && cell.result === undefined)
          throw new Error("彩排来源公式缺少结果 " + tab.name + "!" + cell.address);
        copy.value = cell.type === ExcelJS.ValueType.Formula ? cell.result : cell.value;
        copy.numFmt = cell.numFmt;
      });
    });
  }
  await writeFile(destination, Buffer.from(await out.xlsx.writeBuffer()), { flag: "wx", signal });
}
