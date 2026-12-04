import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import ExcelJS from "exceljs";
import type { SpreadsheetPreviewData, SpreadsheetSheetPreview } from "../../../packages/shared/src/types.js";

const MAX_ROWS = 200;
const MAX_COLS = 40;

function parseDelimitedRows(text: string, delimiter: "," | "\t" = ","): string[][] {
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
    } else if (ch === delimiter) {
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

  if (ext === ".csv" || ext === ".tsv") {
    const raw = await readFile(filePath, "utf8");
    const parsed = parseDelimitedRows(raw, ext === ".tsv" ? "\t" : ",");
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
      sheets: [{ name: ext === ".tsv" ? "TSV" : "CSV", rows: sliced, totalRows, totalCols }],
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

/**
 * Format a compact, bounded Markdown-friendly table preview of an Excel / CSV / TSV file
 * for inclusion in prompt compilation.
 */
export async function formatSpreadsheetExcerpt(
  filePath: string,
  maxChars = 2800
): Promise<string | null> {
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
        const cleaned = row.slice(0, 14).map((c) => String(c ?? "").replace(/[\r\n|]+/g, " ").trim());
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
