import { check, requireItem } from "@veloom/context-loom/core/Contracts.js";
import type { XlsxCellScalar } from "@veloom/shared/OfficeInPlaceEditor.js";
import { children, elements, OfficeWorkbookPackage } from "@veloom/shared/OfficeWorkbookPackage.js";
import { colLettersToIndex, indexToColLetters } from "@veloom/shared/OfficeFormulaReferences.js";
import { address } from "@veloom/shared/OfficeWorksheetCells.js";

export type WorkbookRowRecord = {
  rowRef: string;
  row: number;
  values: XlsxCellScalar[];
  hidden?: boolean;
};

export type WorkbookSheetRecord = {
  name: string;
  rows: WorkbookRowRecord[];
  hidden?: boolean;
  hiddenColumns?: number[];
};

export const MAX_EXCEL_ROW = 1_048_576;
export const MAX_EXCEL_COL = 16_384;
export const unsupportedWorkbookCellMsg = "工作簿中有无法完整核对的单元格，请在原表中核对。";

export const isFormulaScalar = (value: XlsxCellScalar): boolean =>
  typeof value === "string" && value.startsWith("=");

const cellRefToken =
  /(?:(?:'((?:[^']|'')+)'|([\p{L}\p{N}_.]+))!)?(\$?)([A-Z]{1,3})(\$?)([1-9]\d*)(?::(\$?)([A-Z]{1,3})(\$?)([1-9]\d*))?(?![\p{L}\p{N}_.]|\s*\()/iuy;
const colRangeToken =
  /(?:(?:'((?:[^']|'')+)'|([\p{L}\p{N}_.]+))!)?(\$?)([A-Z]{1,3}):(\$?)([A-Z]{1,3})(?![\p{L}\p{N}_.]|\s*\()/iuy;
const rowRangeToken =
  /(?:(?:'((?:[^']|'')+)'|([\p{L}\p{N}_.]+))!)?(\$?)([1-9]\d*):(\$?)([1-9]\d*)(?![\p{L}\p{N}_.]|\s*\()/iuy;
const literalToken =
  /"(?:[^"]|"")*"|(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|TRUE\b|FALSE\b|[\s,+*/^%&()=<>-]+/iy;
const fnCallToken = /[A-Z_][A-Z0-9_.]*(?=\s*\()/iy;

const OPAQUE_FUNCTIONS = new Set(["INDIRECT", "OFFSET", "ADDRESS", "HYPERLINK", "EVALUATE"]);
const POSITION_SENSITIVE_ROW_FUNCTIONS = new Set([
  ...OPAQUE_FUNCTIONS,
  "ROW",
  "ROWS",
  "COLUMN",
  "COLUMNS",
  "CELL",
  "VLOOKUP",
  "HLOOKUP",
  "XLOOKUP",
  "INDEX",
  "MATCH",
]);

function shiftColCoord(dollar: string, letters: string, dCol: number): string {
  const col = colLettersToIndex(letters);
  check(col >= 1 && col <= MAX_EXCEL_COL, unsupportedWorkbookCellMsg);
  if (dollar) return dollar + letters.toUpperCase();
  const next = col + dCol;
  check(next >= 1 && next <= MAX_EXCEL_COL, unsupportedWorkbookCellMsg);
  return indexToColLetters(next);
}

function shiftRowCoord(dollar: string, digits: string, dRow: number): string {
  const row = Number(digits);
  check(Number.isSafeInteger(row) && row >= 1 && row <= MAX_EXCEL_ROW, unsupportedWorkbookCellMsg);
  if (dollar) return dollar + digits;
  const next = row + dRow;
  check(Number.isSafeInteger(next) && next >= 1 && next <= MAX_EXCEL_ROW, unsupportedWorkbookCellMsg);
  return String(next);
}

/**
 * Expands an OOXML `t="shared"` master formula for a follower cell at `(dRow, dCol)`
 * relative to the master cell, respecting `$` absolute/mixed coordinate locks.
 */
export function shiftSharedFormula(baseFormula: string, dRow: number, dCol: number): string {
  let out = "";
  for (let i = 0; i < baseFormula.length; ) {
    cellRefToken.lastIndex = i;
    const ref = cellRefToken.exec(baseFormula);
    if (ref) {
      const sheetName = ref[1]?.replaceAll("''", "'") ?? ref[2];
      check(!sheetName || !/[:[\]]/.test(sheetName), unsupportedWorkbookCellMsg);
      const bang = ref[0].lastIndexOf("!");
      const prefix = bang >= 0 ? ref[0].slice(0, bang + 1) : "";
      const c1 = shiftColCoord(ref[3]!, ref[4]!, dCol);
      const r1 = shiftRowCoord(ref[5]!, ref[6]!, dRow);
      if (ref[8]) {
        const c2 = shiftColCoord(ref[7]!, ref[8]!, dCol);
        const r2 = shiftRowCoord(ref[9]!, ref[10]!, dRow);
        out += `${prefix}${c1}${r1}:${c2}${r2}`;
      } else {
        out += `${prefix}${c1}${r1}`;
      }
      i += ref[0].length;
      continue;
    }

    colRangeToken.lastIndex = i;
    const colRef = colRangeToken.exec(baseFormula);
    if (colRef) {
      const sheetName = colRef[1]?.replaceAll("''", "'") ?? colRef[2];
      check(!sheetName || !/[:[\]]/.test(sheetName), unsupportedWorkbookCellMsg);
      const bang = colRef[0].lastIndexOf("!");
      const prefix = bang >= 0 ? colRef[0].slice(0, bang + 1) : "";
      out += `${prefix}${shiftColCoord(colRef[3]!, colRef[4]!, dCol)}:${shiftColCoord(colRef[5]!, colRef[6]!, dCol)}`;
      i += colRef[0].length;
      continue;
    }

    rowRangeToken.lastIndex = i;
    const rowRef = rowRangeToken.exec(baseFormula);
    if (rowRef) {
      const sheetName = rowRef[1]?.replaceAll("''", "'") ?? rowRef[2];
      check(!sheetName || !/[:[\]]/.test(sheetName), unsupportedWorkbookCellMsg);
      const bang = rowRef[0].lastIndexOf("!");
      const prefix = bang >= 0 ? rowRef[0].slice(0, bang + 1) : "";
      out += `${prefix}${shiftRowCoord(rowRef[3]!, rowRef[4]!, dRow)}:${shiftRowCoord(rowRef[5]!, rowRef[6]!, dRow)}`;
      i += rowRef[0].length;
      continue;
    }

    fnCallToken.lastIndex = literalToken.lastIndex = i;
    const fn = fnCallToken.exec(baseFormula);
    if (fn) {
      const fnName = fn[0].replace(/^_XLFN\./i, "").toUpperCase();
      check(!OPAQUE_FUNCTIONS.has(fnName), unsupportedWorkbookCellMsg);
      out += fn[0];
      i += fn[0].length;
      continue;
    }
    const lit = literalToken.exec(baseFormula);
    check(lit, unsupportedWorkbookCellMsg);
    out += lit[0];
    i += lit[0].length;
  }
  return out;
}

export type SharedMaster = { row: number; col: number; formula: string };

export function collectSharedMasters(root: Element): Map<string, SharedMaster> {
  const masters = new Map<string, SharedMaster>();
  for (const rowEl of elements(root, "row")) {
    const fallbackRow = Number(rowEl.getAttribute("r") || 0);
    for (const cell of children(rowEl, "c")) {
      const formula = children(cell, "f")[0];
      if (!formula || formula.getAttribute("t") !== "shared") continue;
      const body = formula.textContent?.trim() ?? "";
      if (!body) continue;
      const si = formula.getAttribute("si");
      check(si !== null && /^\d+$/.test(si) && !masters.has(si), unsupportedWorkbookCellMsg);
      const rAttr = cell.getAttribute("r");
      const pt = rAttr ? address(rAttr) : { row: fallbackRow, column: 0 };
      check(pt.row >= 1 && pt.column >= 1, unsupportedWorkbookCellMsg);
      masters.set(si, { row: pt.row, col: pt.column, formula: body });
    }
  }
  return masters;
}

export async function materializeSharedFormulas(raw: Buffer): Promise<Buffer> {
  const book = await OfficeWorkbookPackage.load(raw);
  let mutated = false;
  for (const sheet of book.sheets) {
    const root = await book.xml(sheet.path);
    const sharedNodes = elements(root, "f").filter((f) => f.getAttribute("t") === "shared");
    if (!sharedNodes.length) continue;
    const masters = collectSharedMasters(root);
    for (const rowEl of elements(root, "row")) {
      for (const cell of children(rowEl, "c")) {
        const formula = children(cell, "f")[0];
        if (!formula || formula.getAttribute("t") !== "shared") continue;
        const si = formula.getAttribute("si");
        check(si !== null && /^\d+$/.test(si), unsupportedWorkbookCellMsg);
        const master = requireItem(masters.get(si), unsupportedWorkbookCellMsg);
        const pt = address(cell.getAttribute("r") || "");
        formula.textContent = shiftSharedFormula(master.formula, pt.row - master.row, pt.column - master.col);
        formula.removeAttribute("t");
        formula.removeAttribute("ref");
        formula.removeAttribute("si");
        mutated = true;
      }
    }
    book.changed(sheet.path);
  }
  return mutated ? book.buffer() : raw;
}

/**
 * Validates that a formula inside a detail row only references cells on `fromRow` of the
 * same worksheet (no cross-sheet or cross-row dependencies) and rewrites `fromRow` -> `toRow`.
 */
export function rewriteRowInternalFormula(formula: string, fromRow: number, toRow: number): string {
  check(isFormulaScalar(formula), unsupportedWorkbookCellMsg);
  const body = formula.slice(1);
  let out = "";
  for (let i = 0; i < body.length; ) {
    cellRefToken.lastIndex = i;
    const ref = cellRefToken.exec(body);
    if (ref) {
      check(!ref[1] && !ref[2], unsupportedWorkbookCellMsg);
      check(Number(ref[6]) === fromRow, unsupportedWorkbookCellMsg);
      const c1 = colLettersToIndex(ref[4]!);
      check(c1 >= 1 && c1 <= MAX_EXCEL_COL, unsupportedWorkbookCellMsg);
      if (ref[8]) {
        const c2 = colLettersToIndex(ref[8]!);
        check(Number(ref[10]) === fromRow && c2 >= 1 && c2 <= MAX_EXCEL_COL, unsupportedWorkbookCellMsg);
        out += `${ref[3]}${ref[4]!.toUpperCase()}${ref[5]}${toRow}:${ref[7]}${ref[8]!.toUpperCase()}${ref[9]}${toRow}`;
      } else {
        out += `${ref[3]}${ref[4]!.toUpperCase()}${ref[5]}${toRow}`;
      }
      i += ref[0].length;
      continue;
    }
    colRangeToken.lastIndex = i;
    check(!colRangeToken.exec(body), unsupportedWorkbookCellMsg);
    rowRangeToken.lastIndex = i;
    check(!rowRangeToken.exec(body), unsupportedWorkbookCellMsg);

    fnCallToken.lastIndex = literalToken.lastIndex = i;
    const fn = fnCallToken.exec(body);
    if (fn) {
      const fnName = fn[0].replace(/^_XLFN\./i, "").toUpperCase();
      check(!POSITION_SENSITIVE_ROW_FUNCTIONS.has(fnName), unsupportedWorkbookCellMsg);
      out += fn[0];
      i += fn[0].length;
      continue;
    }
    const lit = literalToken.exec(body);
    check(lit, unsupportedWorkbookCellMsg);
    out += lit[0];
    i += lit[0].length;
  }
  return "=" + out;
}

function excelRound(x: number, digits: number): number {
  if (x === 0) return 0;
  const sign = x < 0 ? -1 : 1;
  const abs = Math.abs(x);
  const [mantissa, expStr] = abs.toExponential(14).split("e");
  const shifted = Number(`${mantissa}e${Number(expStr) + digits}`);
  if (!Number.isFinite(shifted)) return x;
  const rounded = Math.floor(shifted + 0.5);
  if (rounded === 0) return 0;
  const [rMantissa, rExpStr] = rounded.toExponential().split("e");
  const result = Number(`${rMantissa}e${Number(rExpStr) - digits}`);
  return Number.isFinite(result) ? sign * result : x;
}

/**
 * Deterministically evaluates literal numbers or pure row-internal arithmetic (`+ - * / () SUM ROUND`)
 * on a single row without trusting cached `<v>` values or dynamic evaluation.
 */
export function evaluateRowNumericCell(
  row: WorkbookRowRecord,
  colIdx: number,
  visited = new Set<number>()
): number {
  check(!visited.has(colIdx), unsupportedWorkbookCellMsg);
  const raw = row.values[colIdx] ?? null;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  check(typeof raw === "string" && isFormulaScalar(raw), unsupportedWorkbookCellMsg);

  const nextVisited = new Set(visited);
  nextVisited.add(colIdx);
  const src = raw.slice(1).trim();
  let pos = 0;

  const skipWs = () => {
    while (pos < src.length && /\s/.test(src[pos]!)) pos += 1;
  };
  const parseExpr = (): number => {
    let val = parseTerm();
    for (;;) {
      skipWs();
      const ch = src[pos];
      if (ch !== "+" && ch !== "-") break;
      pos += 1;
      const rhs = parseTerm();
      val = ch === "+" ? val + rhs : val - rhs;
    }
    return val;
  };
  const parseTerm = (): number => {
    let val = parseFactor();
    for (;;) {
      skipWs();
      const ch = src[pos];
      if (ch !== "*" && ch !== "/") break;
      pos += 1;
      const rhs = parseFactor();
      if (ch === "/") check(rhs !== 0, unsupportedWorkbookCellMsg);
      val = ch === "*" ? val * rhs : val / rhs;
    }
    return val;
  };
  const parseFactor = (): number => {
    skipWs();
    const ch = src[pos];
    if (ch === "+" || ch === "-") {
      pos += 1;
      const inner = parseFactor();
      return ch === "-" ? -inner : inner;
    }
    if (ch === "(") {
      pos += 1;
      const inner = parseExpr();
      skipWs();
      check(src[pos] === ")", unsupportedWorkbookCellMsg);
      pos += 1;
      return inner;
    }
    const fnMatch = /^(SUM|ROUND)\s*\(/i.exec(src.slice(pos));
    if (fnMatch) {
      const fnName = fnMatch[1]!.toUpperCase();
      pos += fnMatch[0].length;
      if (fnName === "ROUND") {
        const x = parseExpr();
        skipWs();
        check(src[pos] === ",", unsupportedWorkbookCellMsg);
        pos += 1;
        const digits = parseExpr();
        skipWs();
        check(
          src[pos] === ")" && Number.isInteger(digits) && Math.abs(digits) <= 12,
          unsupportedWorkbookCellMsg
        );
        pos += 1;
        return excelRound(x, digits);
      }
      let total = 0;
      skipWs();
      check(src[pos] !== ")", unsupportedWorkbookCellMsg);
      for (;;) {
        skipWs();
        const rangeMatch = /^\$?([A-Z]{1,3})\$?([1-9]\d*):\$?([A-Z]{1,3})\$?([1-9]\d*)/i.exec(src.slice(pos));
        if (rangeMatch) {
          check(
            Number(rangeMatch[2]) === row.row && Number(rangeMatch[4]) === row.row,
            unsupportedWorkbookCellMsg
          );
          const cStart = colLettersToIndex(rangeMatch[1]!) - 1;
          const cEnd = colLettersToIndex(rangeMatch[3]!) - 1;
          check(cStart >= 0 && cEnd >= 0, unsupportedWorkbookCellMsg);
          for (let c = Math.min(cStart, cEnd); c <= Math.max(cStart, cEnd); c += 1) {
            total += evaluateRowNumericCell(row, c, nextVisited);
          }
          pos += rangeMatch[0].length;
        } else {
          total += parseExpr();
        }
        skipWs();
        if (src[pos] === ",") {
          pos += 1;
          continue;
        }
        check(src[pos] === ")", unsupportedWorkbookCellMsg);
        pos += 1;
        break;
      }
      return total;
    }
    const cellMatch = /^\$?([A-Z]{1,3})\$?([1-9]\d*)(?![A-Za-z0-9_.:(])/i.exec(src.slice(pos));
    if (cellMatch) {
      check(Number(cellMatch[2]) === row.row, unsupportedWorkbookCellMsg);
      const refCol = colLettersToIndex(cellMatch[1]!) - 1;
      check(refCol >= 0 && refCol < 256, unsupportedWorkbookCellMsg);
      pos += cellMatch[0].length;
      return evaluateRowNumericCell(row, refCol, nextVisited);
    }
    const numMatch = /^(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?/i.exec(src.slice(pos));
    check(numMatch, unsupportedWorkbookCellMsg);
    pos += numMatch[0].length;
    const parsed = Number(numMatch[0]);
    check(Number.isFinite(parsed), unsupportedWorkbookCellMsg);
    return parsed;
  };

  const result = parseExpr();
  skipWs();
  check(pos === src.length && Number.isFinite(result), unsupportedWorkbookCellMsg);
  return result;
}

export interface ParsedColumnSum {
  targetSheet: string;
  colLetters: string;
  startColToken: string;
  endColToken: string;
  column: number;
  startRow: number;
  endRow: number;
  sheetPrefix: string;
}

export function parseColumnSum(formula: string, ownerSheet: string): ParsedColumnSum | undefined {
  const match =
    /^=SUM\(((?:(?:'(?:[^']|'')+'|[^!]+)!))?(\$?([A-Z]{1,3})\$?)([1-9]\d*):(\$?([A-Z]{1,3})\$?)([1-9]\d*)\)$/i.exec(
      formula
    );
  if (!match) return undefined;
  const rawQualifier = match[1] ?? "";
  let targetSheet = ownerSheet;
  if (rawQualifier) {
    const inner = rawQualifier.slice(0, -1);
    targetSheet =
      inner.startsWith("'") && inner.endsWith("'") ? inner.slice(1, -1).replaceAll("''", "'") : inner;
  }
  const colLetters = match[3]!.toUpperCase();
  if (colLetters !== match[6]!.toUpperCase()) return undefined;
  const colIndex = colLettersToIndex(colLetters);
  if (colIndex < 1 || colIndex > MAX_EXCEL_COL) return undefined;
  const r1 = Number(match[4]);
  const r2 = Number(match[7]);
  if (
    !Number.isSafeInteger(r1) ||
    !Number.isSafeInteger(r2) ||
    r1 < 1 ||
    r1 > MAX_EXCEL_ROW ||
    r2 < 1 ||
    r2 > MAX_EXCEL_ROW
  ) {
    return undefined;
  }
  let column: number;
  try {
    column = address(colLetters + r1).column - 1;
  } catch {
    return undefined;
  }
  if (column < 0 || column >= MAX_EXCEL_COL) return undefined;
  const reversed = r1 > r2;
  return {
    targetSheet,
    colLetters,
    startColToken: reversed ? match[5]! : match[2]!,
    endColToken: reversed ? match[2]! : match[5]!,
    column,
    startRow: reversed ? r2 : r1,
    endRow: reversed ? r1 : r2,
    sheetPrefix: rawQualifier,
  };
}

export function sumSheetRange(
  sheet: WorkbookSheetRecord,
  startRow: number,
  endRow: number,
  column: number
): number {
  return sheet.rows
    .filter((r) => r.row >= startRow && r.row <= endRow)
    .reduce((acc, r) => acc + evaluateRowNumericCell(r, column), 0);
}
