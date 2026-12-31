import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type {
  DocumentCompareCellChange,
  DocumentCompareSheetAlignMode,
  DocumentCompareSheetDiff,
} from "@veloom/shared";
import { sniffDelimitedEncoding } from "@veloom/shared/DocumentSpreadsheet.js";
import {
  convertLegacyOfficeViaSoffice,
  LegacyXlsNeedsSofficeError,
  parseLegacyXlsBuffer,
} from "@veloom/shared/LegacyXlsReader.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_SINGLE_XML_BYTES,
  MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES,
  readBoundedZipBuffer,
  readBoundedZipText,
} from "@veloom/shared/SafeOfficeZip.js";
import {
  EmptyFormulaCaches,
  extractExcelJsCell,
  type ParsedSpreadsheetCell,
  parseXlsxOoxmlFallback,
} from "@veloom/shared/SpreadsheetOoxml.js";
import ExcelJS from "exceljs";

const MAX_CELL_CHANGES_PER_SHEET = 300;
const MAX_TOTAL_CELL_CHANGES = 1_000;

export interface CompareCell {
  value: string;
  valueType?: ParsedSpreadsheetCell["valueType"] | "number" | "text";
  formula?: string;
}

export interface CompareSheet {
  name: string;
  rows: Map<number, Map<number, CompareCell>>;
  maxRow: number;
  maxCol: number;
}

export function decodeCompareTextBuffer(buf: Buffer): string {
  const sniffed = sniffDelimitedEncoding(buf);
  if (sniffed === "utf-16le" || sniffed === "utf-16be") {
    return new TextDecoder(sniffed, { fatal: false, ignoreBOM: false }).decode(buf).replace(/^\uFEFF/, "");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf).replace(/^\uFEFF/, "");
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: false }).decode(buf).replace(/^\uFEFF/, "");
    } catch {
      return buf.toString("utf8").replace(/^\uFEFF/, "");
    }
  }
}

function columnIndexToLetters(index: number): string {
  let n = index;
  let name = "";
  while (n > 0) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

function parseDelimitedMatrix(rawText: string, delimiter: "," | "\t"): string[][] {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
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

function normalizeFormulaString(rawFormula?: string): string | undefined {
  if (!rawFormula) return undefined;
  const trimmed = rawFormula.trim();
  if (!trimmed || trimmed === "[shared]") return undefined;
  return trimmed.startsWith("=") ? trimmed : `=${trimmed}`;
}

function normalizeCompareDateValue(raw: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?Z$/.exec(raw);
  return m ? m[1]! : raw;
}

function formatParsedCellForCompare(cell: ParsedSpreadsheetCell): CompareCell {
  const value =
    cell.valueType === "date" ? normalizeCompareDateValue(cell.text) : cell.text || cell.issue || "";
  const formula = normalizeFormulaString(cell.formula);
  return formula
    ? { value, formula }
    : { value, valueType: cell.valueType ?? (cell.numeric === undefined ? "text" : "number") };
}

async function loadXlsxCompareSheets(rawBuf: Buffer, signal?: AbortSignal): Promise<CompareSheet[]> {
  const zip = await loadBoundedOfficeZip(rawBuf);
  const empty = new EmptyFormulaCaches();
  const tracker = { totalUncompressedBytes: 0 };
  for (const entry of Object.values(zip.files)) {
    signal?.throwIfAborted();
    if (entry.dir) continue;
    if (/\.(xml|rels)$/i.test(entry.name)) {
      const xml = await readBoundedZipText(entry, tracker, MAX_OFFICE_SINGLE_XML_BYTES);
      if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
        throw new Error(`Office XML 含不安全的 DOCTYPE/ENTITY 声明（${entry.name}）`);
      }
      empty.inspect(entry.name, xml);
    } else {
      await readBoundedZipBuffer(entry, tracker, MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES);
    }
  }

  let workbook: ExcelJS.Workbook | null = null;
  try {
    const candidate = new ExcelJS.Workbook();
    await candidate.xlsx.load(rawBuf as unknown as ExcelJS.Buffer);
    empty.apply(candidate);
    if (candidate.worksheets.length > 0) workbook = candidate;
  } catch (err) {
    if (signal?.aborted) throw err;
    workbook = null;
  }

  const sheets: CompareSheet[] = [];
  if (workbook) {
    for (const ws of workbook.worksheets) {
      signal?.throwIfAborted();
      const rows = new Map<number, Map<number, CompareCell>>();
      let maxRow = 0;
      let maxCol = 0;
      ws.eachRow((row, rNum) => {
        const rowMap = new Map<number, CompareCell>();
        row.eachCell((cell, cNum) => {
          if (cell.type === ExcelJS.ValueType.Merge) return;
          const parsed = extractExcelJsCell(cell, cNum);
          const comp = formatParsedCellForCompare(parsed);
          if (comp.value !== "" || comp.formula) {
            rowMap.set(cNum, comp);
            if (cNum > maxCol) maxCol = cNum;
          }
        });
        if (rowMap.size > 0) {
          rows.set(rNum, rowMap);
          if (rNum > maxRow) maxRow = rNum;
        }
      });
      sheets.push({ name: ws.name, rows, maxRow, maxCol });
    }
    return sheets;
  }

  const fallback = await parseXlsxOoxmlFallback(zip, { signal, includeImages: false });
  for (const ws of fallback) {
    const rows = new Map<number, Map<number, CompareCell>>();
    let maxRow = 0;
    let maxCol = 0;
    for (const [rNum, cells] of ws.rows) {
      const rowMap = new Map<number, CompareCell>();
      for (const cell of cells) {
        const comp = formatParsedCellForCompare(cell);
        if (comp.value !== "" || comp.formula) {
          rowMap.set(cell.col, comp);
          if (cell.col > maxCol) maxCol = cell.col;
        }
      }
      if (rowMap.size > 0) {
        rows.set(rNum, rowMap);
        if (rNum > maxRow) maxRow = rNum;
      }
    }
    sheets.push({ name: ws.name, rows, maxRow, maxCol });
  }
  return sheets;
}

export async function loadSpreadsheetForCompare(
  filePath: string,
  signal?: AbortSignal
): Promise<CompareSheet[]> {
  const ext = extname(filePath).toLowerCase();
  const raw = await readFile(filePath, { signal });

  if (ext === ".csv" || ext === ".tsv") {
    const matrix = parseDelimitedMatrix(decodeCompareTextBuffer(raw), ext === ".tsv" ? "\t" : ",");
    const rows = new Map<number, Map<number, CompareCell>>();
    let maxRow = 0;
    let maxCol = 0;
    for (let r = 0; r < matrix.length; r++) {
      const rowVals = matrix[r]!;
      const rowMap = new Map<number, CompareCell>();
      for (let c = 0; c < rowVals.length; c++) {
        const val = rowVals[c] ?? "";
        if (val !== "") {
          rowMap.set(c + 1, { value: val });
          if (c + 1 > maxCol) maxCol = c + 1;
        }
      }
      if (rowMap.size > 0) {
        rows.set(r + 1, rowMap);
        maxRow = r + 1;
      }
    }
    return [{ name: ext === ".tsv" ? "TSV" : "CSV", rows, maxRow, maxCol }];
  }

  if (ext === ".xls") {
    let parsed: ReturnType<typeof parseLegacyXlsBuffer> | null = null;
    try {
      parsed = parseLegacyXlsBuffer(raw);
    } catch (err) {
      if (err instanceof LegacyXlsNeedsSofficeError) {
        const converted = await convertLegacyOfficeViaSoffice(filePath, "xlsx", signal);
        return loadXlsxCompareSheets(converted, signal);
      }
      throw err;
    }
    if (parsed.format === "ooxml-zip") {
      return loadXlsxCompareSheets(raw, signal);
    }
    return parsed.sheets.map((ws) => {
      const rows = new Map<number, Map<number, CompareCell>>();
      for (const [rNum, cells] of ws.rows) {
        const rowMap = new Map<number, CompareCell>();
        for (const c of cells) {
          const value = c.text;
          const formula = normalizeFormulaString(c.formula);
          if (value !== "" || formula) {
            rowMap.set(c.col, formula ? { value, formula } : { value });
          }
        }
        if (rowMap.size > 0) rows.set(rNum, rowMap);
      }
      return { name: ws.name, rows, maxRow: ws.totalRows, maxCol: ws.totalCols };
    });
  }

  return loadXlsxCompareSheets(raw, signal);
}

function cellsEqual(a: CompareCell | undefined, b: CompareCell | undefined, ignoreCache: boolean): boolean {
  if (ignoreCache && a?.formula && a.formula === b?.formula) return true;
  if (a?.valueType && b?.valueType && a.valueType !== b.valueType) return false;
  return (a?.value ?? "") === (b?.value ?? "") && (a?.formula ?? "") === (b?.formula ?? "");
}

function displayCell(cell?: CompareCell, other?: CompareCell): string {
  if (!cell) return "";
  if (!cell.valueType || !other?.valueType || cell.valueType === other.valueType) return cell.value;
  const labels = { number: "数值", text: "文本", boolean: "布尔值", date: "日期", error: "错误" };
  return labels[cell.valueType] + " " + (cell.valueType === "text" ? JSON.stringify(cell.value) : cell.value);
}

function makeCellChange(
  address: string,
  baseCell?: CompareCell,
  targetCell?: CompareCell,
  rowKey?: string
): DocumentCompareCellChange {
  return {
    ...(rowKey !== undefined ? { rowKey } : {}),
    address,
    baseValue: displayCell(baseCell, targetCell),
    targetValue: displayCell(targetCell, baseCell),
    ...(baseCell?.formula ? { baseFormula: baseCell.formula } : {}),
    ...(targetCell?.formula ? { targetFormula: targetCell.formula } : {}),
  };
}

interface KeyedSheetRow {
  matchKey: string;
  displayKey: string;
  rowNum: number;
  cells: Map<number, CompareCell>;
}

function buildKeyedRows(sheet: CompareSheet): KeyedSheetRow[] {
  const rowNums = [...sheet.rows.keys()].sort((a, b) => a - b);
  const keyCounts = new Map<string, number>();
  const keyed: KeyedSheetRow[] = [];
  for (const rowNum of rowNums) {
    const cells = sheet.rows.get(rowNum)!;
    const rawKey = (cells.get(1)?.value ?? "").trim();
    if (!rawKey) {
      const fallback = `Row ${rowNum}`;
      keyed.push({ matchKey: `__row:${rowNum}`, displayKey: fallback, rowNum, cells });
      continue;
    }
    const count = (keyCounts.get(rawKey) ?? 0) + 1;
    keyCounts.set(rawKey, count);
    const disambiguated = count === 1 ? rawKey : `${rawKey} (#${count})`;
    keyed.push({ matchKey: disambiguated, displayKey: disambiguated, rowNum, cells });
  }
  return keyed;
}

export function compareWorkbooks(
  baseSheets: CompareSheet[],
  targetSheets: CompareSheet[],
  alignMode: DocumentCompareSheetAlignMode,
  ignoreFormulaCache = false
): {
  sheetDiffs: DocumentCompareSheetDiff[];
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  truncated: boolean;
} {
  const baseMap = new Map(baseSheets.map((s) => [s.name, s]));
  const targetMap = new Map(targetSheets.map((s) => [s.name, s]));
  const orderedNames: string[] = [];
  for (const s of baseSheets) orderedNames.push(s.name);
  for (const s of targetSheets) {
    if (!baseMap.has(s.name)) orderedNames.push(s.name);
  }

  const sheetDiffs: DocumentCompareSheetDiff[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;
  let totalEmitted = 0;
  let truncated = false;

  for (const name of orderedNames) {
    const baseSheet = baseMap.get(name);
    const targetSheet = targetMap.get(name);
    const changedCells: DocumentCompareCellChange[] = [];
    let sheetTruncated = false;

    const recordChange = (change: DocumentCompareCellChange) => {
      const isAdded = !change.baseValue && !change.baseFormula;
      const isRemoved = !change.targetValue && !change.targetFormula;
      if (isAdded) addedCount += 1;
      else if (isRemoved) removedCount += 1;
      else modifiedCount += 1;

      if (changedCells.length < MAX_CELL_CHANGES_PER_SHEET && totalEmitted < MAX_TOTAL_CELL_CHANGES) {
        changedCells.push(change);
        totalEmitted += 1;
      } else {
        sheetTruncated = true;
        truncated = true;
      }
    };

    if (!baseSheet && targetSheet) {
      const rows = [...targetSheet.rows.keys()].sort((a, b) => a - b);
      for (const r of rows) {
        const rowMap = targetSheet.rows.get(r)!;
        const cols = [...rowMap.keys()].sort((a, b) => a - b);
        const rowKey =
          alignMode === "first_column_key" ? (rowMap.get(1)?.value ?? "").trim() || `Row ${r}` : undefined;
        for (const c of cols) {
          recordChange(makeCellChange(`${columnIndexToLetters(c)}${r}`, undefined, rowMap.get(c), rowKey));
        }
      }
      sheetDiffs.push({
        sheetName: name,
        status: "added",
        changedCells,
        ...(sheetTruncated ? { truncated: true } : {}),
      });
      continue;
    }

    if (baseSheet && !targetSheet) {
      const rows = [...baseSheet.rows.keys()].sort((a, b) => a - b);
      for (const r of rows) {
        const rowMap = baseSheet.rows.get(r)!;
        const cols = [...rowMap.keys()].sort((a, b) => a - b);
        const rowKey =
          alignMode === "first_column_key" ? (rowMap.get(1)?.value ?? "").trim() || `Row ${r}` : undefined;
        for (const c of cols) {
          recordChange(makeCellChange(`${columnIndexToLetters(c)}${r}`, rowMap.get(c), undefined, rowKey));
        }
      }
      sheetDiffs.push({
        sheetName: name,
        status: "removed",
        changedCells,
        ...(sheetTruncated ? { truncated: true } : {}),
      });
      continue;
    }

    if (!baseSheet || !targetSheet) continue;

    let sheetChangeTotal = 0;
    const recordCommon = (change: DocumentCompareCellChange) => {
      sheetChangeTotal += 1;
      recordChange(change);
    };

    if (alignMode === "first_column_key") {
      const baseKeyed = buildKeyedRows(baseSheet);
      const targetKeyed = buildKeyedRows(targetSheet);
      const targetByKey = new Map(targetKeyed.map((r) => [r.matchKey, r]));
      const seenTargetKeys = new Set<string>();

      for (const bRow of baseKeyed) {
        const tRow = targetByKey.get(bRow.matchKey);
        if (!tRow) {
          const cols = [...bRow.cells.keys()].sort((a, b) => a - b);
          for (const c of cols) {
            recordCommon(
              makeCellChange(
                `${columnIndexToLetters(c)}${bRow.rowNum}`,
                bRow.cells.get(c),
                undefined,
                bRow.displayKey
              )
            );
          }
          continue;
        }
        seenTargetKeys.add(bRow.matchKey);
        const allCols = new Set<number>([...bRow.cells.keys(), ...tRow.cells.keys()]);
        const sortedCols = [...allCols].sort((a, b) => a - b);
        for (const c of sortedCols) {
          const bCell = bRow.cells.get(c);
          const tCell = tRow.cells.get(c);
          if (!cellsEqual(bCell, tCell, ignoreFormulaCache)) {
            recordCommon(
              makeCellChange(`${columnIndexToLetters(c)}${tRow.rowNum}`, bCell, tCell, tRow.displayKey)
            );
          }
        }
      }

      for (const tRow of targetKeyed) {
        if (seenTargetKeys.has(tRow.matchKey)) continue;
        const cols = [...tRow.cells.keys()].sort((a, b) => a - b);
        for (const c of cols) {
          recordCommon(
            makeCellChange(
              `${columnIndexToLetters(c)}${tRow.rowNum}`,
              undefined,
              tRow.cells.get(c),
              tRow.displayKey
            )
          );
        }
      }
    } else {
      const allRows = new Set<number>([...baseSheet.rows.keys(), ...targetSheet.rows.keys()]);
      const sortedRows = [...allRows].sort((a, b) => a - b);
      for (const r of sortedRows) {
        const bRow = baseSheet.rows.get(r);
        const tRow = targetSheet.rows.get(r);
        const allCols = new Set<number>([...(bRow?.keys() ?? []), ...(tRow?.keys() ?? [])]);
        const sortedCols = [...allCols].sort((a, b) => a - b);
        for (const c of sortedCols) {
          const bCell = bRow?.get(c);
          const tCell = tRow?.get(c);
          if (!cellsEqual(bCell, tCell, ignoreFormulaCache)) {
            recordCommon(makeCellChange(`${columnIndexToLetters(c)}${r}`, bCell, tCell));
          }
        }
      }
    }

    sheetDiffs.push({
      sheetName: name,
      status: sheetChangeTotal > 0 ? "modified" : "unchanged",
      changedCells,
      ...(sheetTruncated ? { truncated: true } : {}),
    });
  }

  return { sheetDiffs, addedCount, removedCount, modifiedCount, truncated };
}
