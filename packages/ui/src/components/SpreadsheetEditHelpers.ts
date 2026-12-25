import type { SpreadsheetPreviewData, XlsxEditOp } from "../../../shared/src/Types.js";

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
  rawText: string
): Extract<XlsxEditOp, { op: "set_cell" }> {
  const trimmed = rawText.trim();
  if (trimmed.startsWith("=") && trimmed.length > 1) {
    return { op: "set_cell", sheet: sheetName, cell: cellRef, formula: trimmed };
  }
  if (rawText === "") {
    return { op: "set_cell", sheet: sheetName, cell: cellRef, value: null };
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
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
    }
    target.totalRows = Math.max(0, target.totalRows - count);
    return { data: next };
  }

  if (op.op === "add_sheet") {
    const nextName = (op.name ?? op.sheet ?? "").trim();
    if (nextName && !next.sheets.some((s) => s.name === nextName)) {
      const colCount = Math.max(4, next.sheets[0]?.totalCols ?? 4);
      const initialRows = Array.from({ length: 8 }, () => new Array<string>(colCount).fill(""));
      next.sheets.push({
        name: nextName,
        rows: initialRows,
        totalRows: initialRows.length,
        totalCols: colCount,
      });
    }
    return { data: next };
  }

  if (op.op === "rename_sheet") {
    const fromName = (op.from ?? op.sheet ?? "").trim();
    const toName = (op.to ?? op.newName ?? "").trim();
    const target = fromName ? next.sheets.find((s) => s.name === fromName) : undefined;
    if (target && toName && !next.sheets.some((s) => s.name === toName)) {
      target.name = toName;
    }
    return { data: next };
  }

  return { data: next };
}

export function pushXlsxEditOp(history: SpreadsheetEditHistory, op: XlsxEditOp): SpreadsheetEditHistory {
  const { data, dirtyKey } = applyLocalXlsxOp(history.current.data, op);
  const nextDirty = dirtyKey
    ? Array.from(new Set([...history.current.dirtyCells, dirtyKey]))
    : history.current.dirtyCells;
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
