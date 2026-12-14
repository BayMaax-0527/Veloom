import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import ExcelJS from "exceljs";
import type {
  SpreadsheetPreviewData,
  SpreadsheetSearchLocation,
  SpreadsheetSheetPreview,
} from "../../../packages/shared/src/Types.js";
import { loadBoundedOfficeZip, readBoundedZipText, type ZipByteTracker } from "./SafeOfficeZip.js";

const MAX_ROWS = 200;
const MAX_COLS = 40;
const MAX_SPREADSHEET_BYTES = 30 * 1024 * 1024;
const MAX_INDEX_CELLS = 50_000;

export function parseDelimitedRows(rawText: string, delimiter: "," | "\t" = ","): string[][] {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else if (ch === "\n" || ch === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function formatExcelCell(cell: ExcelJS.Cell): string {
  const val = cell.value;
  if (val === null || val === undefined) return "";
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  if (val instanceof Date) {
    return val.toISOString().slice(0, 10);
  }
  if (typeof val === "object") {
    if ("result" in val && val.result !== undefined && val.result !== null) {
      if (val.result instanceof Date) return val.result.toISOString().slice(0, 10);
      if (typeof val.result === "object" && "error" in val.result && typeof val.result.error === "string") {
        return val.result.error;
      }
      return String(val.result);
    }
    if ("formula" in val && typeof val.formula === "string" && val.formula.trim()) {
      const f = val.formula.trim();
      return f.startsWith("=") ? f : `=${f}`;
    }
    if ("sharedFormula" in val && typeof val.sharedFormula === "string" && val.sharedFormula.trim()) {
      const f = val.sharedFormula.trim();
      return f.startsWith("=") ? f : `=${f}`;
    }
    if ("error" in val && typeof val.error === "string") {
      return val.error;
    }
    if ("richText" in val && Array.isArray(val.richText)) {
      return val.richText.map((part) => part.text ?? "").join("");
    }
    if ("text" in val && typeof val.text === "string") {
      return val.text;
    }
  }
  try {
    return cell.text ?? String(val);
  } catch {
    return "";
  }
}

function decodeDelimitedBuffer(buf: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: false }).decode(buf);
    } catch {
      return buf.toString("utf8");
    }
  }
}

async function readDelimitedSheet(filePath: string, ext: string) {
  const rawBuf = await readFile(filePath);
  const rows = parseDelimitedRows(decodeDelimitedBuffer(rawBuf), ext === ".tsv" ? "\t" : ",");
  return { name: ext === ".tsv" ? "TSV" : "CSV", rows };
}

async function readWorkbook(filePath: string) {
  const rawBuf = await readFile(filePath);
  const zip = await loadBoundedOfficeZip(rawBuf);
  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  for (const name of Object.keys(zip.files)) {
    if (name.endsWith(".xml") || name.endsWith(".rels")) {
      const f = zip.file(name);
      if (f) await readBoundedZipText(f, tracker);
    }
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(rawBuf as unknown as ExcelJS.Buffer);
  return workbook;
}

async function assertSpreadsheetWithinSizeLimit(filePath: string): Promise<void> {
  const info = await stat(filePath);
  if (info.size > MAX_SPREADSHEET_BYTES) {
    throw new Error(`表格文件过大（${Math.round(info.size / (1024 * 1024))} MB），超出 30 MB 预览与索引上限`);
  }
}

export async function readSpreadsheetCells(filePath: string) {
  await assertSpreadsheetWithinSizeLimit(filePath);
  const ext = extname(filePath).toLowerCase();
  const cells: { text: string; location: SpreadsheetSearchLocation }[] = [];
  const add = (sheet: string, row: number, column: number, text: string) => {
    if (text && cells.length < MAX_INDEX_CELLS) {
      cells.push({ text, location: { kind: "spreadsheet", sheet, row, column } });
    }
  };
  if (ext === ".csv" || ext === ".tsv") {
    const sheet = await readDelimitedSheet(filePath, ext);
    for (let r = 0; r < sheet.rows.length && cells.length < MAX_INDEX_CELLS; r++) {
      const row = sheet.rows[r];
      for (let c = 0; c < row.length && cells.length < MAX_INDEX_CELLS; c++) {
        add(sheet.name, r + 1, c + 1, row[c]);
      }
    }
  } else {
    const workbook = await readWorkbook(filePath);
    for (const sheet of workbook.worksheets) {
      if (cells.length >= MAX_INDEX_CELLS) break;
      sheet.eachRow((row, r) => {
        if (cells.length >= MAX_INDEX_CELLS) return;
        row.eachCell((cell, c) => {
          if (cells.length >= MAX_INDEX_CELLS) return;
          if (!cell.isMerged || cell.master === cell) add(sheet.name, r, c, formatExcelCell(cell));
        });
      });
    }
  }
  return cells;
}

export async function readSpreadsheetPreview(
  filePath: string,
  target?: SpreadsheetSearchLocation
): Promise<SpreadsheetPreviewData> {
  await assertSpreadsheetWithinSizeLimit(filePath);
  const ext = extname(filePath).toLowerCase();
  const sheets: SpreadsheetSheetPreview[] = [];
  let truncated = false;

  function preview(
    name: string,
    totalRows: number,
    totalCols: number,
    getCell: (row: number, col: number) => string
  ) {
    const focus = target?.sheet === name ? target : undefined;
    const offset = (size: number, limit: number, index = 1) =>
      Number.isSafeInteger(index) && index > limit
        ? Math.min(Math.max(0, size - limit), index - Math.ceil(limit / 2))
        : 0;
    const rowOffset = offset(totalRows, MAX_ROWS, focus?.row);
    const columnOffset = offset(totalCols, MAX_COLS, focus?.column);
    const rows: string[][] = [];
    for (let r = rowOffset; r < Math.min(totalRows, rowOffset + MAX_ROWS); r++) {
      const cells: string[] = [];
      for (let c = columnOffset; c < Math.min(totalCols, columnOffset + MAX_COLS); c++)
        cells.push(getCell(r, c));
      rows.push(cells);
    }
    sheets.push({ name, rows, totalRows, totalCols, rowOffset, columnOffset });
    if (totalRows > MAX_ROWS || totalCols > MAX_COLS) truncated = true;
  }

  if (ext === ".csv" || ext === ".tsv") {
    const sheet = await readDelimitedSheet(filePath, ext);
    const width = sheet.rows.reduce((max, row) => Math.max(max, row.length), 0);
    preview(sheet.name, sheet.rows.length, width, (r, c) => sheet.rows[r][c] ?? "");
  } else {
    const workbook = await readWorkbook(filePath);
    for (const sheet of workbook.worksheets) {
      preview(sheet.name, sheet.rowCount, sheet.columnCount, (r, c) =>
        formatExcelCell(sheet.getCell(r + 1, c + 1))
      );
    }
  }
  return { sheets, truncated };
}

/**
 * Format a compact, bounded Markdown-friendly table preview of an Excel / CSV / TSV file
 * for inclusion in prompt compilation.
 */
export async function formatSpreadsheetExcerpt(filePath: string, maxChars = 2800): Promise<string | null> {
  try {
    const data = await readSpreadsheetPreview(filePath);
    if (!data.sheets.length) return null;
    const parts: string[] = [];
    let budget = maxChars;

    for (const sheet of data.sheets.slice(0, 3)) {
      const head = `工作表「${sheet.name}」（共 ${sheet.totalRows} 行 × ${sheet.totalCols} 列）`;
      const rowLines: string[] = [head];
      const previewRows = sheet.rows.slice(0, 25);
      for (const row of previewRows) {
        const cleaned = row.slice(0, 14).map((c) =>
          String(c ?? "")
            .replace(/[\r\n|]+/g, " ")
            .trim()
        );
        if (cleaned.every((c) => !c)) continue;
        rowLines.push(`| ${cleaned.join(" | ")} |`);
      }
      if (sheet.totalRows > previewRows.length) {
        rowLines.push(`…（其余 ${sheet.totalRows - previewRows.length} 行省略）`);
      }
      const block = rowLines.join("\n");
      if (block.length <= budget) {
        parts.push(block);
        budget -= block.length + 2;
      } else if (budget > 120) {
        parts.push(`${block.slice(0, budget)}…`);
        break;
      } else {
        break;
      }
    }

    return parts.length > 0 ? parts.join("\n\n") : null;
  } catch {
    return null;
  }
}
