import type { SpreadsheetPreviewData, XlsxEditOp } from "@veloom/shared";

export type ExcelSheetNameError =
  "empty" | "too_long" | "invalid_chars" | "edge_quote" | "reserved_history" | "exists";

export interface ExcelSheetNameValidationResult {
  ok: boolean;
  cleaned: string;
  error?: ExcelSheetNameError;
}

export const EXCEL_SHEET_NAME_MAX_LEN = 31;
const EXCEL_SHEET_NAME_INVALID_RE = /[\\/?*[\]:\u0000-\u001f]/;

/**
 * Strict Excel worksheet name validator aligned with OOXML / OfficeInPlaceEditor rules:
 * non-empty, <= 31 chars, no `: \ / ? * [ ]` or control chars, no leading/trailing `'`,
 * not reserved `"History"` (case-insensitive), and case-insensitively unique among sheets.
 */
export function validateExcelSheetName(
  raw: string,
  existingNames: readonly string[],
  currentName?: string
): ExcelSheetNameValidationResult {
  const cleaned = raw.trim();
  if (!cleaned) {
    return { ok: false, cleaned, error: "empty" };
  }
  if (cleaned.length > EXCEL_SHEET_NAME_MAX_LEN) {
    return { ok: false, cleaned, error: "too_long" };
  }
  if (EXCEL_SHEET_NAME_INVALID_RE.test(cleaned)) {
    return { ok: false, cleaned, error: "invalid_chars" };
  }
  if (/^'|'$/.test(cleaned)) {
    return { ok: false, cleaned, error: "edge_quote" };
  }
  if (cleaned.toLowerCase() === "history") {
    return { ok: false, cleaned, error: "reserved_history" };
  }
  const lower = cleaned.toLowerCase();
  const hasConflict = existingNames.some((name) => {
    if (currentName !== undefined && name === currentName) return false;
    return name.toLowerCase() === lower;
  });
  if (hasConflict) {
    return { ok: false, cleaned, error: "exists" };
  }
  return { ok: true, cleaned };
}

export interface SpreadsheetComputedSelection {
  r1: number;
  r2: number;
  c1: number;
  c2: number;
  range: string;
  sourceRange?: string;
  selectedRows?: number[];
  previewText: string;
}

export function computeSpreadsheetSelection(
  sheet: SpreadsheetPreviewData["sheets"][number] | undefined,
  startCell: { r: number; c: number } | null,
  endCell: { r: number; c: number } | null,
  selMode: "cells" | "rows" | "cols" | "all",
  displayedRows: ReadonlyArray<{ origRow: number; cells: string[] }>,
  colCount: number,
  columnOffset: number,
  rowOffset: number
): SpreadsheetComputedSelection | null {
  if (!sheet || !startCell || displayedRows.length === 0 || colCount === 0) return null;
  const maxR = displayedRows.length - 1;
  const maxC = colCount - 1;
  const end = endCell ?? startCell;
  const clampR = (v: number) => Math.max(0, Math.min(maxR, v));
  const clampC = (v: number) => Math.max(0, Math.min(maxC, v));

  let r1 = clampR(Math.min(startCell.r, end.r));
  let r2 = clampR(Math.max(startCell.r, end.r));
  let c1 = clampC(Math.min(startCell.c, end.c));
  let c2 = clampC(Math.max(startCell.c, end.c));

  if (selMode === "rows") {
    c1 = 0;
    c2 = maxC;
  } else if (selMode === "cols") {
    r1 = 0;
    r2 = maxR;
  } else if (selMode === "all") {
    r1 = 0;
    r2 = maxR;
    c1 = 0;
    c2 = maxC;
  }

  const colStart = colIndexToLetter(c1 + columnOffset);
  const colEnd = colIndexToLetter(c2 + columnOffset);
  let rowStartNum = Infinity,
    rowEndNum = 0;
  const rows = displayedRows.slice(r1, r2 + 1).map(({ origRow }) => {
    const number = origRow + rowOffset + 1;
    rowStartNum = Math.min(rowStartNum, number);
    rowEndNum = Math.max(rowEndNum, number);
    return number;
  });
  const selectedRows = rows.some((n, index) => n !== rowStartNum + index) ? rows : undefined;
  // Keep native row/column labels in the grid. For the A1 reader, expand
  // those selections to the sheet's used extent, respecting a filtered view.
  let sourceRange: string | undefined;
  if (selMode === "cols") {
    const full = displayedRows.length === sheet.rows.length && !selectedRows;
    sourceRange = `${sheet.name}!${colStart}${full ? 1 : rowStartNum}:${colEnd}${full ? Math.max(rowEndNum, sheet.totalRows) : rowEndNum}`;
  } else if (selMode === "rows") {
    sourceRange = `${sheet.name}!A${rowStartNum}:${colIndexToLetter(Math.max(sheet.totalCols - 1, c2 + columnOffset))}${rowEndNum}`;
  }

  let range: string;
  if (selMode === "cols") {
    range =
      colStart === colEnd ? `${sheet.name}!${colStart}:${colStart}` : `${sheet.name}!${colStart}:${colEnd}`;
  } else if (selMode === "rows") {
    range =
      rowStartNum === rowEndNum
        ? `${sheet.name}!${rowStartNum}:${rowStartNum}`
        : `${sheet.name}!${rowStartNum}:${rowEndNum}`;
  } else {
    const refStart = `${colStart}${rowStartNum}`;
    const refEnd = `${colEnd}${rowEndNum}`;
    range = refStart === refEnd ? `${sheet.name}!${refStart}` : `${sheet.name}!${refStart}:${refEnd}`;
  }

  const lines: string[] = [];
  for (let r = r1; r <= r2 && lines.length < 40; r += 1) {
    const cells = displayedRows[r]?.cells ?? [];
    const rowVals: string[] = [];
    for (let c = c1; c <= c2; c += 1) {
      rowVals.push(cells[c] ?? "");
    }
    lines.push(rowVals.join("\t"));
  }
  return { r1, r2, c1, c2, range, sourceRange, selectedRows, previewText: lines.join("\n") };
}

export interface SpreadsheetEditSnapshot {
  data: SpreadsheetPreviewData;
  ops: XlsxEditOp[];
  dirtyCells: string[];
}

export interface SpreadsheetEditHistory {
  current: SpreadsheetEditSnapshot;
  undoStack: SpreadsheetEditSnapshot[];
  redoStack: SpreadsheetEditSnapshot[];
}

export function colIndexToLetter(idx: number): string {
  let n = idx + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

export function letterToColIndex(letters: string): number {
  let num = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    num = num * 26 + (code - 64);
  }
  return num - 1;
}

export function parseA1CellRef(cellRef: string): { row: number; col: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(cellRef.trim());
  if (!m) return null;
  const col = letterToColIndex(m[1]!);
  const row = Number.parseInt(m[2]!, 10) - 1;
  if (col < 0 || !Number.isFinite(row) || row < 0) return null;
  return { row, col };
}

export function parseExcelInputToOp(
  sheetName: string,
  cellRef: string,
  rawText: string,
  previousNumber?: number | null
): Extract<XlsxEditOp, { op: "set_cell" }> {
  const trimmed = rawText.trim();
  if (trimmed.startsWith("=") && trimmed.length > 1) {
    return { op: "set_cell", sheet: sheetName, cell: cellRef, formula: trimmed };
  }
  if (rawText === "") {
    return { op: "set_cell", sheet: sheetName, cell: cellRef, value: null };
  }
  // Only existing numeric cells accept numeric display syntax. Text fields and CSV retain their input.
  const percent = previousNumber != null && trimmed.endsWith("%");
  let literal = percent ? trimmed.slice(0, -1) : trimmed;
  if (previousNumber != null && /^-?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/.test(literal))
    literal = literal.replaceAll(",", "");
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(literal)) {
    const unsigned = literal.startsWith("-") ? literal.slice(1) : literal;
    const isInteger = !percent && !unsigned.includes(".");
    const significantDigits = unsigned.replace(".", "").replace(/^0+/, "").length;
    const num = Number(percent ? literal + "e-2" : literal);
    if (Number.isFinite(num) && significantDigits <= 15 && (!isInteger || Number.isSafeInteger(num))) {
      return { op: "set_cell", sheet: sheetName, cell: cellRef, value: num };
    }
  }
  return { op: "set_cell", sheet: sheetName, cell: cellRef, value: rawText };
}

export function cloneSpreadsheetData(data: SpreadsheetPreviewData): SpreadsheetPreviewData {
  return {
    ...data,
    sheets: data.sheets.map((s) => ({
      ...s,
      rows: s.rows.map((r) => [...r]),
      ...(s.numericRows ? { numericRows: s.numericRows.map((r) => [...r]) } : {}),
    })),
  };
}

export function createSpreadsheetEditHistory(base: SpreadsheetPreviewData): SpreadsheetEditHistory {
  return {
    current: {
      data: cloneSpreadsheetData(base),
      ops: [],
      dirtyCells: [],
    },
    undoStack: [],
    redoStack: [],
  };
}

export function applyLocalXlsxOp(
  prev: SpreadsheetPreviewData,
  op: XlsxEditOp
): { data: SpreadsheetPreviewData; dirtyKey?: string } {
  const next = cloneSpreadsheetData(prev);
  if (op.op === "set_cell") {
    const target = next.sheets.find((s) => s.name === op.sheet);
    const parsed = parseA1CellRef(op.cell);
    if (!target || !parsed) return { data: next };
    const localRow = parsed.row - (target.rowOffset ?? 0);
    const localCol = parsed.col - (target.columnOffset ?? 0);
    if (localRow < 0 || localCol < 0) return { data: next };
    while (target.rows.length <= localRow) {
      target.rows.push(new Array<string>(Math.max(1, target.totalCols)).fill(""));
      target.numericRows?.push([]);
    }
    const row = target.rows[localRow]!;
    while (row.length <= localCol) row.push("");
    const display =
      op.formula !== undefined
        ? op.formula.startsWith("=")
          ? op.formula
          : `=${op.formula}`
        : op.value === null || op.value === undefined
          ? ""
          : String(op.value);
    row[localCol] = display;
    if (target.numericRows) {
      const numbers = target.numericRows[localRow]!;
      while (numbers.length <= localCol) numbers.push(null);
      numbers[localCol] = typeof op.value === "number" && !op.formula ? op.value : null;
    }
    target.totalRows = Math.max(target.totalRows, parsed.row + 1);
    target.totalCols = Math.max(target.totalCols, parsed.col + 1);
    return { data: next, dirtyKey: `${op.sheet}!${op.cell.toUpperCase()}` };
  }

  if (op.op === "insert_rows") {
    const target = next.sheets.find((s) => s.name === op.sheet);
    if (!target) return { data: next };
    const count = Math.max(1, Math.min(200, Math.floor(op.count ?? op.rows?.length ?? 1)));
    const beforeRow = op.beforeRow ?? op.startRow ?? target.totalRows + 1;
    const localIdx = Math.max(0, Math.min(target.rows.length, beforeRow - 1 - (target.rowOffset ?? 0)));
    const width = Math.max(1, target.rows[0]?.length ?? target.totalCols);
    const blanks = Array.from({ length: count }, () => new Array<string>(width).fill(""));
    target.rows.splice(localIdx, 0, ...blanks);
    target.numericRows?.splice(localIdx, 0, ...blanks.map(() => new Array<null>(width).fill(null)));
    target.totalRows += count;
    return { data: next };
  }

  if (op.op === "delete_rows") {
    const target = next.sheets.find((s) => s.name === op.sheet);
    if (!target) return { data: next };
    const count = Math.max(1, Math.min(200, Math.floor(op.count ?? 1)));
    const localIdx = Math.max(0, op.startRow - 1 - (target.rowOffset ?? 0));
    if (localIdx < target.rows.length) {
      target.rows.splice(localIdx, count);
      target.numericRows?.splice(localIdx, count);
    }
    target.totalRows = Math.max(0, target.totalRows - count);
    return { data: next };
  }

  if (op.op === "insert_cols") {
    const target = next.sheets.find((s) => s.name === op.sheet);
    if (!target) return { data: next };
    const count = Math.max(1, Math.min(100, Math.floor(op.count ?? 1)));
    const localIdx = Math.max(0, op.beforeCol - 1 - (target.columnOffset ?? 0));
    const blanks = new Array<string>(count).fill("");
    for (const r of target.rows) {
      while (r.length < localIdx) r.push("");
      r.splice(localIdx, 0, ...blanks);
    }
    for (const numbers of target.numericRows ?? [])
      numbers.splice(localIdx, 0, ...new Array<null>(count).fill(null));
    target.totalCols += count;
    return { data: next };
  }

  if (op.op === "delete_cols") {
    const target = next.sheets.find((s) => s.name === op.sheet);
    if (!target) return { data: next };
    const count = Math.max(1, Math.min(100, Math.floor(op.count ?? 1)));
    const localIdx = Math.max(0, op.startCol - 1 - (target.columnOffset ?? 0));
    for (const r of target.rows) {
      if (localIdx < r.length) r.splice(localIdx, count);
    }
    for (const numbers of target.numericRows ?? []) numbers.splice(localIdx, count);
    target.totalCols = Math.max(0, target.totalCols - count);
    return { data: next };
  }

  if (op.op === "delete_sheet") {
    const name = (op.sheet ?? op.name ?? "").trim();
    if (next.sheets.length > 1 && name) {
      const idx = next.sheets.findIndex((s) => s.name === name);
      if (idx >= 0) next.sheets.splice(idx, 1);
    }
    return { data: next };
  }

  if (op.op === "add_sheet") {
    const rawName = op.name ?? op.sheet ?? "";
    const validation = validateExcelSheetName(
      rawName,
      next.sheets.map((s) => s.name)
    );
    if (validation.ok) {
      const colCount = Math.max(4, next.sheets[0]?.totalCols ?? 4);
      const initialRows = Array.from({ length: 8 }, () => new Array<string>(colCount).fill(""));
      next.sheets.push({
        name: validation.cleaned,
        rows: initialRows,
        totalRows: initialRows.length,
        totalCols: colCount,
      });
    }
    return { data: next };
  }

  if (op.op === "rename_sheet") {
    const fromName = (op.from ?? op.sheet ?? "").trim();
    const rawToName = op.to ?? op.newName ?? "";
    const target = fromName ? next.sheets.find((s) => s.name === fromName) : undefined;
    if (target) {
      const validation = validateExcelSheetName(
        rawToName,
        next.sheets.map((s) => s.name),
        fromName
      );
      if (validation.ok) {
        target.name = validation.cleaned;
      }
    }
    return { data: next };
  }

  return { data: next };
}

function parseDirtyCellKey(key: string): { sheet: string; cell: string; row: number; col: number } | null {
  const sep = key.lastIndexOf("!");
  if (sep <= 0) return null;
  const sheet = key.slice(0, sep);
  const cell = key.slice(sep + 1);
  const parsed = parseA1CellRef(cell);
  if (!parsed) return null;
  return { sheet, cell: cell.toUpperCase(), row: parsed.row, col: parsed.col };
}

export function remapDirtyCellsForXlsxOp(
  prevDirtyCells: readonly string[],
  prevData: SpreadsheetPreviewData,
  op: XlsxEditOp,
  addedDirtyKey?: string
): string[] {
  if (op.op === "set_cell") {
    return addedDirtyKey ? Array.from(new Set([...prevDirtyCells, addedDirtyKey])) : [...prevDirtyCells];
  }

  if (op.op === "rename_sheet") {
    const fromName = (op.from ?? op.sheet ?? "").trim();
    const rawToName = op.to ?? op.newName ?? "";
    const target = fromName ? prevData.sheets.find((s) => s.name === fromName) : undefined;
    if (!target) return [...prevDirtyCells];
    const validation = validateExcelSheetName(
      rawToName,
      prevData.sheets.map((s) => s.name),
      fromName
    );
    if (!validation.ok || validation.cleaned === fromName) return [...prevDirtyCells];
    const toName = validation.cleaned;
    return Array.from(
      new Set(
        prevDirtyCells.map((key) => {
          const sep = key.lastIndexOf("!");
          if (sep > 0 && key.slice(0, sep) === fromName) {
            return `${toName}!${key.slice(sep + 1)}`;
          }
          return key;
        })
      )
    );
  }

  if (op.op === "insert_rows") {
    const target = prevData.sheets.find((s) => s.name === op.sheet);
    if (!target) return [...prevDirtyCells];
    const count = Math.max(1, Math.min(200, Math.floor(op.count ?? op.rows?.length ?? 1)));
    const beforeRow = op.beforeRow ?? op.startRow ?? target.totalRows + 1;
    return Array.from(
      new Set(
        prevDirtyCells.map((key) => {
          const parsed = parseDirtyCellKey(key);
          if (!parsed || parsed.sheet !== target.name) return key;
          const row1 = parsed.row + 1;
          if (row1 >= beforeRow) {
            return `${parsed.sheet}!${colIndexToLetter(parsed.col)}${row1 + count}`;
          }
          return key;
        })
      )
    );
  }

  if (op.op === "delete_rows") {
    const target = prevData.sheets.find((s) => s.name === op.sheet);
    if (!target) return [...prevDirtyCells];
    const count = Math.max(1, Math.min(200, Math.floor(op.count ?? 1)));
    const startRow = op.startRow;
    const remapped: string[] = [];
    for (const key of prevDirtyCells) {
      const parsed = parseDirtyCellKey(key);
      if (!parsed || parsed.sheet !== target.name) {
        remapped.push(key);
        continue;
      }
      const row1 = parsed.row + 1;
      if (row1 >= startRow && row1 < startRow + count) {
        continue;
      }
      if (row1 >= startRow + count) {
        remapped.push(`${parsed.sheet}!${colIndexToLetter(parsed.col)}${row1 - count}`);
      } else {
        remapped.push(key);
      }
    }
    return Array.from(new Set(remapped));
  }

  if (op.op === "delete_sheet") {
    const name = (op.sheet ?? op.name ?? "").trim();
    if (!name) return [...prevDirtyCells];
    return prevDirtyCells.filter((key) => {
      const sep = key.lastIndexOf("!");
      return !(sep > 0 && key.slice(0, sep) === name);
    });
  }

  if (op.op === "insert_cols") {
    const target = prevData.sheets.find((s) => s.name === op.sheet);
    if (!target) return [...prevDirtyCells];
    const count = Math.max(1, Math.min(100, Math.floor(op.count ?? 1)));
    return Array.from(
      new Set(
        prevDirtyCells.map((key) => {
          const parsed = parseDirtyCellKey(key);
          if (!parsed || parsed.sheet !== target.name) return key;
          const col1 = parsed.col + 1;
          if (col1 >= op.beforeCol) {
            return `${parsed.sheet}!${colIndexToLetter(parsed.col + count)}${parsed.row + 1}`;
          }
          return key;
        })
      )
    );
  }

  if (op.op === "delete_cols") {
    const target = prevData.sheets.find((s) => s.name === op.sheet);
    if (!target) return [...prevDirtyCells];
    const count = Math.max(1, Math.min(100, Math.floor(op.count ?? 1)));
    const remapped: string[] = [];
    for (const key of prevDirtyCells) {
      const parsed = parseDirtyCellKey(key);
      if (!parsed || parsed.sheet !== target.name) {
        remapped.push(key);
        continue;
      }
      const col1 = parsed.col + 1;
      if (col1 >= op.startCol && col1 < op.startCol + count) continue;
      if (col1 >= op.startCol + count) {
        remapped.push(`${parsed.sheet}!${colIndexToLetter(parsed.col - count)}${parsed.row + 1}`);
      } else {
        remapped.push(key);
      }
    }
    return Array.from(new Set(remapped));
  }

  return [...prevDirtyCells];
}

/** Parses pasted TSV text (respecting quoted cells) into a matrix bounded by maxCells. */
export function parseClipboardTsvMatrix(
  rawText: string,
  maxCells = 500
): { matrix: string[][]; truncated: boolean } {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (!trimmed) return { matrix: [], truncated: false };
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    const next = trimmed[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === "\t") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  rows.push(row);

  let cellCount = 0;
  let truncated = false;
  const bounded: string[][] = [];
  for (const r of rows) {
    const outRow: string[] = [];
    for (const v of r) {
      if (cellCount >= maxCells) {
        truncated = true;
        break;
      }
      outRow.push(v);
      cellCount += 1;
    }
    if (outRow.length > 0) bounded.push(outRow);
    if (truncated) break;
  }
  return { matrix: bounded, truncated };
}

export function pushXlsxEditOpBatch(
  history: SpreadsheetEditHistory,
  ops: readonly XlsxEditOp[]
): SpreadsheetEditHistory {
  if (ops.length === 0) return history;
  let data = history.current.data;
  let dirtyCells = [...history.current.dirtyCells];
  for (const op of ops) {
    const prevData = data;
    const applied = applyLocalXlsxOp(prevData, op);
    data = applied.data;
    dirtyCells = remapDirtyCellsForXlsxOp(dirtyCells, prevData, op, applied.dirtyKey);
  }
  return {
    current: {
      data,
      ops: [...history.current.ops, ...ops],
      dirtyCells,
    },
    undoStack: [...history.undoStack.slice(-49), history.current],
    redoStack: [],
  };
}

export function pushXlsxEditOp(history: SpreadsheetEditHistory, op: XlsxEditOp): SpreadsheetEditHistory {
  const { data, dirtyKey } = applyLocalXlsxOp(history.current.data, op);
  const nextDirty = remapDirtyCellsForXlsxOp(history.current.dirtyCells, history.current.data, op, dirtyKey);
  return {
    current: {
      data,
      ops: [...history.current.ops, op],
      dirtyCells: nextDirty,
    },
    undoStack: [...history.undoStack.slice(-49), history.current],
    redoStack: [],
  };
}

export function undoXlsxEdit(history: SpreadsheetEditHistory): SpreadsheetEditHistory {
  if (history.undoStack.length === 0) return history;
  const previous = history.undoStack[history.undoStack.length - 1]!;
  return {
    current: previous,
    undoStack: history.undoStack.slice(0, -1),
    redoStack: [...history.redoStack, history.current],
  };
}

export function redoXlsxEdit(history: SpreadsheetEditHistory): SpreadsheetEditHistory {
  if (history.redoStack.length === 0) return history;
  const next = history.redoStack[history.redoStack.length - 1]!;
  return {
    current: next,
    undoStack: [...history.undoStack, history.current],
    redoStack: history.redoStack.slice(0, -1),
  };
}
