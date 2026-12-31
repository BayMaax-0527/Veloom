import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type {
  SpreadsheetPreviewData,
  SpreadsheetSearchLocation,
  SpreadsheetSheetPreview,
} from "@veloom/shared";
import { sniffDelimitedEncoding } from "@veloom/shared/DocumentSpreadsheet.js";
import {
  convertLegacyOfficeViaSoffice,
  LegacyXlsNeedsSofficeError,
  parseLegacyXlsBuffer,
} from "@veloom/shared/LegacyXlsReader.js";
import {
  EmptyFormulaCaches,
  excelJsPreviewCell,
  formatExcelJsPreviewCell,
  type ParsedSpreadsheetCell,
  type ParsedSpreadsheetSheet,
  parseXlsxOoxmlFallback,
} from "@veloom/shared/SpreadsheetOoxml.js";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { runFileJob } from "./FileJob.js";
import { computeBufferSha256 } from "./FileSnapshotStore.js";
import { officeWorkerSemaphore } from "./LocalMediaLimiter.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_SINGLE_XML_BYTES,
  MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES,
  readBoundedZipBuffer,
  readBoundedZipText,
  type ZipByteTracker,
} from "./SafeOfficeZip.js";
import { type SheetWindow, windowWorksheet } from "./SpreadsheetWindow.js";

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

type LoadedWorkbook =
  | { kind: "exceljs"; compact?: boolean; workbook: ExcelJS.Workbook }
  | { kind: "ooxml"; sheets: ParsedSpreadsheetSheet[] };

function formatFallbackPreviewCell(cell?: ParsedSpreadsheetCell): string {
  if (!cell) return "";
  if (cell.text) {
    if (/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/.test(cell.text)) return cell.text.slice(0, 10);
    return cell.text;
  }
  if (cell.issue && cell.formula && cell.formula !== "[shared]") {
    return cell.formula.startsWith("=") ? cell.formula : `=${cell.formula}`;
  }
  return cell.issue ?? "";
}

export function decodeDelimitedBuffer(buf: Buffer): string {
  const sniffed = sniffDelimitedEncoding(buf);
  if (sniffed === "utf-16le" || sniffed === "utf-16be") {
    return new TextDecoder(sniffed, { fatal: false, ignoreBOM: false }).decode(buf);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: false }).decode(buf);
    } catch {
      return buf.toString("utf8");
    }
  }
}

async function readDelimitedSheet(source: string | Buffer, ext: string) {
  const rawBuf = typeof source === "string" ? await readFile(source) : source;
  const rows = parseDelimitedRows(decodeDelimitedBuffer(rawBuf), ext === ".tsv" ? "\t" : ",");
  return { name: ext === ".tsv" ? "TSV" : "CSV", rows };
}

const LARGE_XLSX_OOXML_FASTPATH_BYTES = 8 * 1024 * 1024;

async function readWorkbook(source: string | Buffer, view?: SheetWindow): Promise<LoadedWorkbook> {
  const rawBuf = typeof source === "string" ? await readFile(source) : source;
  let zip: JSZip | null = await loadBoundedOfficeZip(rawBuf);
  const empty = new EmptyFormulaCaches();
  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  const entries = Object.values(zip.files);
  const worksheet = /^xl\/worksheets\/sheet\d+\.xml$/i;
  let compact =
    view &&
    rawBuf.length >= 128 * 1024 &&
    rawBuf.length < LARGE_XLSX_OOXML_FASTPATH_BYTES &&
    ("rows" in view || entries.filter((e) => worksheet.test(e.name)).length === 1)
      ? new JSZip()
      : undefined;
  let changed = false;
  for (const entry of entries) {
    if (entry.dir) continue;
    if (/\.(xml|rels)$/i.test(entry.name)) {
      const xml = await readBoundedZipText(entry, tracker, MAX_OFFICE_SINGLE_XML_BYTES);
      if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
        throw new Error(`Office XML 含不安全的 DOCTYPE/ENTITY 声明（${entry.name}）`);
      }
      if (rawBuf.byteLength < LARGE_XLSX_OOXML_FASTPATH_BYTES) empty.inspect(entry.name, xml);
      if (compact && view) {
        const window = worksheet.test(entry.name) ? windowWorksheet(xml, view) : undefined;
        if (window) changed = true;
        compact.file(entry.name, window ?? xml);
      }
    } else {
      const data = await readBoundedZipBuffer(entry, tracker, MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES);
      compact?.file(entry.name, data);
    }
  }
  // For large workbooks, parse directly from the already-opened zip without double-inflating via ExcelJS.
  if (rawBuf.byteLength >= LARGE_XLSX_OOXML_FASTPATH_BYTES) {
    compact = undefined;
    const sheets = await parseXlsxOoxmlFallback(zip, {
      includeImages: false,
      preview: !!view && "rows" in view,
    });
    return { kind: "ooxml", sheets };
  }
  // Release JSZip structure before handing rawBuf to ExcelJS to avoid holding both full archives simultaneously.
  zip = null;
  if (changed && compact) {
    let subset: Buffer | undefined;
    try {
      subset = await compact.generateAsync({ type: "nodebuffer", compression: "STORE" });
      compact = undefined;
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(subset as unknown as ExcelJS.Buffer);
      empty.apply(workbook);
      if (workbook.worksheets.length) return { kind: "exceljs", workbook, compact: true };
    } catch {
      // Retry unmodified bytes for linked or unusual workbook structures.
    } finally {
      subset = undefined;
    }
  }
  compact = undefined;
  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(rawBuf as unknown as ExcelJS.Buffer);
    empty.apply(workbook);
    if (workbook.worksheets.length > 0) {
      return { kind: "exceljs", workbook };
    }
  } catch {
    // Fall back to resilient OOXML parser when ExcelJS crashes on real-world drawings/shared formulas
  }
  const fallbackZip = await loadBoundedOfficeZip(rawBuf);
  const sheets = await parseXlsxOoxmlFallback(fallbackZip, {
    includeImages: false,
    preview: !!view && "rows" in view,
  });
  return { kind: "ooxml", sheets };
}

async function assertSpreadsheetWithinSizeLimit(filePath: string): Promise<void> {
  const info = await stat(filePath);
  if (info.size > MAX_SPREADSHEET_BYTES) {
    throw new Error(`表格文件过大（${Math.round(info.size / (1024 * 1024))} MB），超出 30 MB 预览与索引上限`);
  }
}

export async function readSpreadsheetCells(filePath: string, limit = MAX_INDEX_CELLS) {
  await assertSpreadsheetWithinSizeLimit(filePath);
  const ext = extname(filePath).toLowerCase();
  const bytes = await readFile(filePath);
  if (bytes.length > MAX_SPREADSHEET_BYTES) throw new Error("表格文件超过索引大小上限");
  const cap = Math.min(limit, MAX_INDEX_CELLS);
  try {
    return await (bytes.length >= 128 * 1024
      ? officeWorkerSemaphore.run(() => runFileJob({ type: "cells", ext, bytes, limit: cap }))
      : spreadsheetCellsFromBytes(bytes, ext, cap));
  } catch (err) {
    if (ext === ".xls" && err instanceof LegacyXlsNeedsSofficeError) {
      const converted = await convertLegacyOfficeViaSoffice(filePath, "xlsx");
      return spreadsheetCellsFromBytes(converted, ".xlsx", cap);
    }
    throw err;
  }
}

export async function spreadsheetCellsFromBytes(
  bytes: Buffer,
  ext: string,
  limit: number,
  compact = true
): Promise<{ text: string; location: SpreadsheetSearchLocation }[]> {
  const cells: { text: string; location: SpreadsheetSearchLocation }[] = [];
  const add = (sheet: string, row: number, column: number, text: string) => {
    if (text && cells.length < limit) {
      cells.push({ text, location: { kind: "spreadsheet", sheet, row, column } });
    }
  };
  if (ext === ".csv" || ext === ".tsv") {
    const sheet = await readDelimitedSheet(bytes, ext);
    for (let r = 0; r < sheet.rows.length && cells.length < limit; r++) {
      const row = sheet.rows[r];
      for (let c = 0; c < row.length && cells.length < limit; c++) {
        add(sheet.name, r + 1, c + 1, row[c]);
      }
    }
  } else if (ext === ".xls") {
    const parsed = parseLegacyXlsBuffer(bytes);
    if (parsed.format === "ooxml-zip") {
      return spreadsheetCellsFromBytes(bytes, ".xlsx", limit, compact);
    }
    for (const sheet of parsed.sheets) {
      if (cells.length >= limit) break;
      const rowNumbers = [...sheet.rows.keys()].sort((a, b) => a - b);
      for (const r of rowNumbers) {
        if (cells.length >= limit) break;
        for (const cell of sheet.rows.get(r) ?? []) {
          if (cells.length >= limit) break;
          add(sheet.name, r, cell.col, cell.text);
        }
      }
    }
  } else {
    const loaded = await readWorkbook(bytes, compact ? { cells: limit } : undefined);
    if (loaded.kind === "exceljs") {
      for (const sheet of loaded.workbook.worksheets) {
        if (cells.length >= limit) break;
        sheet.eachRow((row, r) => {
          if (cells.length >= limit) return;
          row.eachCell((cell, c) => {
            if (cells.length >= limit) return;
            if (!cell.isMerged || cell.master === cell) add(sheet.name, r, c, formatExcelJsPreviewCell(cell));
          });
        });
      }
      if (loaded.compact && cells.length < limit) return spreadsheetCellsFromBytes(bytes, ext, limit, false);
    } else {
      for (const sheet of loaded.sheets) {
        if (cells.length >= limit) break;
        const rowNumbers = [...sheet.rows.keys()].sort((a, b) => a - b);
        for (const r of rowNumbers) {
          if (cells.length >= limit) break;
          for (const cell of sheet.rows.get(r) ?? []) {
            if (cells.length >= limit) break;
            add(sheet.name, r, cell.col, formatFallbackPreviewCell(cell));
          }
        }
      }
    }
  }
  return cells;
}

// Reuse only bounded views, keyed by the digest of the exact bytes read.
// A new read still checks access and catches external edits, even with equal mtimes.
const previewCache = new Map<string, SpreadsheetPreviewData>();
export async function readSpreadsheetPreview(
  filePath: string,
  target?: SpreadsheetSearchLocation
): Promise<SpreadsheetPreviewData> {
  await assertSpreadsheetWithinSizeLimit(filePath);
  const ext = extname(filePath).toLowerCase();
  const bytes = await readFile(filePath);
  if (bytes.length > MAX_SPREADSHEET_BYTES) throw new Error("表格文件超过预览大小上限");
  const revision = computeBufferSha256(bytes);
  const key = JSON.stringify([revision, ext, target?.sheet, target?.row, target?.column]);
  const cached = previewCache.get(key);
  if (cached) return structuredClone(cached);
  let result: SpreadsheetPreviewData;
  try {
    result =
      bytes.byteLength >= 128 * 1024
        ? await officeWorkerSemaphore.run(() => runFileJob({ type: "sheet", ext, bytes, target }))
        : await previewSpreadsheetBytes(bytes, ext, target);
  } catch (err) {
    if (ext === ".xls" && err instanceof LegacyXlsNeedsSofficeError) {
      const converted = await convertLegacyOfficeViaSoffice(filePath, "xlsx");
      result = { ...(await previewSpreadsheetBytes(converted, ".xlsx", target)), readOnly: true };
    } else {
      throw err;
    }
  }
  const view = { ...result, revision };
  if (view.sheets.length <= 8 && JSON.stringify(view).length <= 512 * 1024) {
    if (previewCache.size >= 4) previewCache.delete(previewCache.keys().next().value!);
    previewCache.set(key, structuredClone(view));
  }
  return view;
}

export async function previewSpreadsheetBytes(
  bytes: Buffer,
  ext: string,
  target?: SpreadsheetSearchLocation
): Promise<SpreadsheetPreviewData> {
  const sheets: SpreadsheetSheetPreview[] = [];
  let truncated = false;

  function preview(
    name: string,
    totalRows: number,
    totalCols: number,
    getCell: (row: number, col: number) => string | { text: string; numeric: number }
  ) {
    const focus = target?.sheet === name ? target : undefined;
    const offset = (size: number, limit: number, index = 1) =>
      Number.isSafeInteger(index) && index > limit
        ? Math.min(Math.max(0, size - limit), index - Math.ceil(limit / 2))
        : 0;
    const rowOffset = offset(totalRows, MAX_ROWS, focus?.row);
    const columnOffset = offset(totalCols, MAX_COLS, focus?.column);
    const rows: string[][] = [];
    const numericRows: (number | null)[][] = [];
    let hasNumbers = false;
    for (let r = rowOffset; r < Math.min(totalRows, rowOffset + MAX_ROWS); r++) {
      const cells: string[] = [];
      const numbers: (number | null)[] = [];
      for (let c = columnOffset; c < Math.min(totalCols, columnOffset + MAX_COLS); c++) {
        const cell = getCell(r, c);
        cells.push(typeof cell === "string" ? cell : cell.text);
        numbers.push(typeof cell === "string" ? null : cell.numeric);
        if (typeof cell !== "string") hasNumbers = true;
      }
      rows.push(cells);
      numericRows.push(numbers);
    }
    sheets.push({
      name,
      rows,
      totalRows,
      totalCols,
      rowOffset,
      columnOffset,
      ...(hasNumbers ? { numericRows } : {}),
    });
    if (totalRows > MAX_ROWS || totalCols > MAX_COLS) truncated = true;
  }

  if (ext === ".csv" || ext === ".tsv") {
    const sheet = await readDelimitedSheet(bytes, ext);
    const width = sheet.rows.reduce((max, row) => Math.max(max, row.length), 0);
    preview(sheet.name, sheet.rows.length, width, (r, c) => sheet.rows[r][c] ?? "");
  } else if (ext === ".xls") {
    const parsed = parseLegacyXlsBuffer(bytes);
    if (parsed.format === "ooxml-zip") {
      const inner = await previewSpreadsheetBytes(bytes, ".xlsx", target);
      return { ...inner, readOnly: true };
    }
    for (const sheet of parsed.sheets) {
      const rowIndex = new Map<number, Map<number, string>>();
      for (const [rNum, rowCells] of sheet.rows) {
        const cols = new Map<number, string>();
        for (const cell of rowCells) cols.set(cell.col, cell.text);
        rowIndex.set(rNum, cols);
      }
      preview(sheet.name, sheet.totalRows, sheet.totalCols, (r, c) => rowIndex.get(r + 1)?.get(c + 1) ?? "");
    }
    return { sheets, truncated, readOnly: true };
  } else {
    const loaded = await readWorkbook(bytes, { rows: MAX_ROWS, target: target?.row });
    if (loaded.kind === "exceljs") {
      for (const sheet of loaded.workbook.worksheets) {
        preview(sheet.name, sheet.rowCount, sheet.columnCount, (r, c) =>
          excelJsPreviewCell(sheet.getCell(r + 1, c + 1))
        );
      }
    } else {
      for (const sheet of loaded.sheets) {
        const rowIndex = new Map<number, Map<number, ParsedSpreadsheetCell>>();
        for (const [rNum, rowCells] of sheet.rows) {
          const cols = new Map<number, ParsedSpreadsheetCell>();
          for (const cell of rowCells) cols.set(cell.col, cell);
          rowIndex.set(rNum, cols);
        }
        preview(sheet.name, sheet.totalRows, sheet.totalCols, (r, c) => {
          const cell = rowIndex.get(r + 1)?.get(c + 1);
          return cell?.numeric === undefined
            ? formatFallbackPreviewCell(cell)
            : { numeric: cell.numeric, text: cell.text };
        });
      }
    }
  }
  return { sheets, truncated };
}
