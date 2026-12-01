import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import ExcelJS from "exceljs";
import type { SpreadsheetPreviewData, SpreadsheetSheetPreview } from "../../../packages/shared/src/types.js";

const MAX_ROWS = 200;
const MAX_COLS = 40;

function parseCsvRows(text: string): string[][] {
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

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else if (ch === "\n") {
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
      return String(val.result);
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

export async function readSpreadsheetPreview(filePath: string): Promise<SpreadsheetPreviewData> {
  const ext = extname(filePath).toLowerCase();

  if (ext === ".csv") {
    const raw = await readFile(filePath, "utf8");
    const parsed = parseCsvRows(raw);
    const totalRows = parsed.length;
    const totalCols = parsed.reduce((max, r) => Math.max(max, r.length), 0);
    const truncated = totalRows > MAX_ROWS || totalCols > MAX_COLS;
    const sliced = parsed.slice(0, MAX_ROWS).map((r) => {
      const cols = Math.min(totalCols, MAX_COLS);
      const out = r.slice(0, cols);
      while (out.length < cols) out.push("");
      return out;
    });
    return {
      sheets: [{ name: "CSV", rows: sliced, totalRows, totalCols }],
      truncated,
    };
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheets: SpreadsheetSheetPreview[] = [];
  let truncated = false;

  for (const ws of workbook.worksheets) {
    const totalRows = ws.rowCount;
    const totalCols = ws.columnCount;
    if (totalRows > MAX_ROWS || totalCols > MAX_COLS) truncated = true;

    const rowLimit = Math.min(totalRows, MAX_ROWS);
    const colLimit = Math.min(totalCols, MAX_COLS);
    const rows: string[][] = [];

    for (let r = 1; r <= rowLimit; r += 1) {
      const wsRow = ws.getRow(r);
      const cells: string[] = [];
      for (let c = 1; c <= colLimit; c += 1) {
        cells.push(formatExcelCell(wsRow.getCell(c)));
      }
      rows.push(cells);
    }

    sheets.push({
      name: ws.name,
      rows,
      totalRows,
      totalCols,
    });
  }

  return { sheets, truncated };
}
