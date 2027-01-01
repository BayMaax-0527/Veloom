import { colLettersToIndex, indexToColLetters } from "./OfficeFormulaReferences.js";
import {
  children,
  elements,
  remove,
  type OfficeWorkbookPackage,
  type SheetPart,
} from "./OfficeWorkbookPackage.js";

const MAX_EXCEL_COL = 16_384;

export type ColChange = { insertBeforeCol: number; count: number } | { startCol: number; count: number };

function parseRangeColBounds(ref: string): { left: number; right: number } | null {
  const colOnly = /^\$?([A-Z]{1,3})(?::\$?([A-Z]{1,3}))?$/i.exec(ref);
  if (colOnly) {
    const a = colLettersToIndex(colOnly[1]!);
    const b = colOnly[2] ? colLettersToIndex(colOnly[2]) : a;
    return { left: Math.min(a, b), right: Math.max(a, b) };
  }
  const cellRange = /^\$?([A-Z]{1,3})\$?\d+(?::\$?([A-Z]{1,3})\$?\d+)?$/i.exec(ref);
  if (cellRange) {
    const a = colLettersToIndex(cellRange[1]!);
    const b = cellRange[2] ? colLettersToIndex(cellRange[2]) : a;
    return { left: Math.min(a, b), right: Math.max(a, b) };
  }
  return null;
}

function splitCellAddr(addr: string): { colToken: string; col: number; rowPart: string } | null {
  const m = /^(\$?[A-Z]{1,3})(\$?\d+)$/i.exec(addr);
  if (!m) return null;
  const col = colLettersToIndex(m[1]!);
  if (col < 1 || col > MAX_EXCEL_COL) return null;
  return { colToken: m[1]!, col, rowPart: m[2]! };
}

function transformSingleRangeCols(ref: string, change: ColChange, clampFullRow = false): string | undefined {
  // Whole-row ranges like 2:5 are unaffected by column insert/delete.
  if (/^\$?\d+(?::\$?\d+)?$/.test(ref)) return ref;

  const shiftCol = (token: string, isEnd: boolean, origRight: number): number | null => {
    const col = colLettersToIndex(token);
    if (col < 1 || col > MAX_EXCEL_COL) throw new Error(`区域 ${ref} 超出 Excel 列上限（XFD）`);
    if ("insertBeforeCol" in change) {
      if (isEnd && clampFullRow && origRight === MAX_EXCEL_COL) return MAX_EXCEL_COL;
      const next = col >= change.insertBeforeCol ? col + change.count : col;
      if (next > MAX_EXCEL_COL) {
        throw new Error(`插入列会把区域 ${ref} 移出 Excel 列上限（XFD）`);
      }
      return next;
    }
    return col;
  };

  const formatColToken = (orig: string, newCol: number): string => {
    const prefix = orig.startsWith("$") ? "$" : "";
    return prefix + indexToColLetters(newCol);
  };

  const colOnly = /^(\$?[A-Z]{1,3})(?::(\$?[A-Z]{1,3}))?$/i.exec(ref);
  if (colOnly) {
    const leftOrig = colOnly[1]!;
    const rightOrig = colOnly[2] ?? leftOrig;
    const left = colLettersToIndex(leftOrig);
    const right = colLettersToIndex(rightOrig);
    if ("insertBeforeCol" in change) {
      const nl = shiftCol(leftOrig, false, right)!;
      const nr = shiftCol(rightOrig, true, right)!;
      return colOnly[2]
        ? `${formatColToken(leftOrig, nl)}:${formatColToken(rightOrig, nr)}`
        : formatColToken(leftOrig, nl);
    }
    const delStart = change.startCol;
    const delEnd = delStart + change.count;
    if (left >= delStart && right < delEnd) return undefined;
    const nl = left < delStart ? left : Math.max(left - change.count, delStart);
    const nr = right < delStart ? right : right < delEnd ? delStart - 1 : right - change.count;
    return colOnly[2]
      ? `${formatColToken(leftOrig, nl)}:${formatColToken(rightOrig, nr)}`
      : formatColToken(leftOrig, nl);
  }

  const parts = /^(\$?[A-Z]{1,3})(\$?\d+)(?::(\$?[A-Z]{1,3})(\$?\d+))?$/i.exec(ref);
  if (!parts) throw new Error(`无法安全调整区域 ${ref}`);
  const leftOrig = parts[1]!;
  const row1 = parts[2]!;
  const rightOrig = parts[3] ?? leftOrig;
  const row2 = parts[4];
  const left = colLettersToIndex(leftOrig);
  const right = colLettersToIndex(rightOrig);
  if ("insertBeforeCol" in change) {
    const nl = shiftCol(leftOrig, false, right)!;
    const nr = shiftCol(rightOrig, Boolean(parts[3]), right)!;
    return `${formatColToken(leftOrig, nl)}${row1}${parts[3] ? `:${formatColToken(rightOrig, nr)}${row2}` : ""}`;
  }
  const delStart = change.startCol;
  const delEnd = delStart + change.count;
  if (left >= delStart && right < delEnd) return undefined;
  const nl = left < delStart ? left : Math.max(left - change.count, delStart);
  const nr = right < delStart ? right : right < delEnd ? delStart - 1 : right - change.count;
  return `${formatColToken(leftOrig, nl)}${row1}${parts[3] ? `:${formatColToken(rightOrig, nr)}${row2}` : ""}`;
}

export function adjustRangeListCols(
  refList: string,
  change: ColChange,
  clampFullRow = false
): string | undefined {
  const mapped = refList
    .trim()
    .split(/\s+/)
    .map((part) => transformSingleRangeCols(part, change, clampFullRow))
    .filter((v): v is string => Boolean(v));
  return mapped.length > 0 ? mapped.join(" ") : undefined;
}

function adjustRangesColsOnRoot(
  root: Element,
  name: string,
  attr: string,
  change: ColChange,
  clampFullRow = false
): void {
  const updates: Array<{ node: Element; next: string | undefined }> = [];
  for (const node of elements(root, name)) {
    const ref = node.getAttribute(attr);
    if (!ref) continue;
    updates.push({ node, next: adjustRangeListCols(ref, change, clampFullRow) });
  }
  for (const { node, next } of updates) {
    if (next) node.setAttribute(attr, next);
    else remove(node);
  }
}

async function checkAndAdjustTablesCols(
  book: OfficeWorkbookPackage,
  sheet: SheetPart,
  root: Element,
  change: ColChange
): Promise<Array<{ path: string; table: Element; newRef: string }>> {
  const updates: Array<{ path: string; table: Element; newRef: string }> = [];
  for (const tablePart of elements(root, "tablePart")) {
    const path = await book.relatedPart(sheet.path, tablePart);
    const table = await book.xml(path);
    const oldRef = table.getAttribute("ref");
    if (!oldRef) continue;
    const bounds = parseRangeColBounds(oldRef);
    if (!bounds) continue;
    if ("insertBeforeCol" in change) {
      if (change.insertBeforeCol > bounds.left && change.insertBeforeCol <= bounds.right) {
        throw new Error("无法在结构化 Excel 表格内部插入列，请在 Excel 中调整");
      }
    } else {
      const delEnd = change.startCol + change.count - 1;
      const overlaps = !(delEnd < bounds.left || change.startCol > bounds.right);
      if (overlaps) {
        throw new Error("无法删除结构化 Excel 表格包含的列，请在 Excel 中调整");
      }
    }
    const nextRef = transformSingleRangeCols(oldRef, change, false);
    if (nextRef && nextRef !== oldRef) {
      updates.push({ path, table, newRef: nextRef });
    }
  }
  return updates;
}

function adjustColsDefinitions(root: Element, change: ColChange): void {
  for (const colsWrap of children(root, "cols")) {
    const colNodes = children(colsWrap, "col");
    const nextNodes: Element[] = [];
    for (const colEl of colNodes) {
      const min = Number(colEl.getAttribute("min") ?? 0);
      const max = Number(colEl.getAttribute("max") ?? min);
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || max < min) {
        nextNodes.push(colEl);
        continue;
      }
      if ("insertBeforeCol" in change) {
        if (max < change.insertBeforeCol) {
          nextNodes.push(colEl);
        } else if (min >= change.insertBeforeCol) {
          if (max + change.count > MAX_EXCEL_COL) {
            throw new Error("插入列会超出 Excel 列上限（XFD）");
          }
          colEl.setAttribute("min", String(min + change.count));
          colEl.setAttribute("max", String(max + change.count));
          nextNodes.push(colEl);
        } else {
          // Split the <col> range so existing columns on left & right keep their widths.
          const leftClone = colEl.cloneNode(true) as Element;
          leftClone.setAttribute("min", String(min));
          leftClone.setAttribute("max", String(change.insertBeforeCol - 1));
          const rightClone = colEl.cloneNode(true) as Element;
          rightClone.setAttribute("min", String(change.insertBeforeCol + change.count));
          rightClone.setAttribute("max", String(Math.min(MAX_EXCEL_COL, max + change.count)));
          nextNodes.push(leftClone, rightClone);
        }
      } else {
        const delStart = change.startCol;
        const delEnd = delStart + change.count - 1;
        if (min >= delStart && max <= delEnd) continue;
        const newMin = min < delStart ? min : Math.max(delStart, min - change.count);
        const newMax = max < delStart ? max : max <= delEnd ? delStart - 1 : max - change.count;
        if (newMax >= newMin) {
          colEl.setAttribute("min", String(newMin));
          colEl.setAttribute("max", String(newMax));
          nextNodes.push(colEl);
        }
      }
    }
    while (colsWrap.firstChild) colsWrap.removeChild(colsWrap.firstChild);
    for (const n of nextNodes) colsWrap.appendChild(n);
    if (nextNodes.length === 0) remove(colsWrap);
  }
}

function cleanupEmptyContainers(root: Element): void {
  for (const [group, item, hasCount] of [
    ["tableParts", "tablePart", true],
    ["mergeCells", "mergeCell", true],
    ["dataValidations", "dataValidation", true],
    ["hyperlinks", "hyperlink", false],
    ["ignoredErrors", "ignoredError", false],
    ["protectedRanges", "protectedRange", false],
  ] as const) {
    for (const container of children(root, group)) {
      const count = children(container, item).length;
      if (count) {
        if (hasCount) container.setAttribute("count", String(count));
      } else {
        remove(container);
      }
    }
  }
}

function validateBoundsAndCells(root: Element, change: ColChange): Element[] {
  const sheetData = children(root, "sheetData")[0];
  const rows = sheetData ? children(sheetData, "row") : [];
  if ("insertBeforeCol" in change) {
    for (const row of rows) {
      let runningCol = 0;
      for (const cell of children(row, "c")) {
        const addr = cell.getAttribute("r");
        const parsed = addr ? splitCellAddr(addr) : null;
        const col = parsed ? parsed.col : runningCol + 1;
        runningCol = col;
        if (col >= change.insertBeforeCol && col + change.count > MAX_EXCEL_COL) {
          throw new Error("插入列会把已有数据移出 Excel 列上限（XFD）");
        }
      }
    }
  }
  return rows;
}

export async function insertCols(
  book: OfficeWorkbookPackage,
  sheet: SheetPart,
  insertion: { insertBeforeCol: number; count: number }
): Promise<void> {
  if (
    !Number.isSafeInteger(insertion.insertBeforeCol) ||
    insertion.insertBeforeCol < 1 ||
    insertion.insertBeforeCol > MAX_EXCEL_COL ||
    !Number.isSafeInteger(insertion.count) ||
    insertion.count < 1 ||
    insertion.insertBeforeCol + insertion.count - 1 > MAX_EXCEL_COL
  ) {
    throw new Error("插入列数超出 Excel 工作表范围");
  }
  const root = await book.xml(sheet.path);
  const rows = validateBoundsAndCells(root, insertion);
  const tableUpdates = await checkAndAdjustTablesCols(book, sheet, root, insertion);

  for (const name of ["mergeCell", "hyperlink"]) {
    adjustRangesColsOnRoot(root, name, "ref", insertion, false);
  }
  for (const name of ["autoFilter", "sortState", "sortCondition"]) {
    adjustRangesColsOnRoot(root, name, "ref", insertion, true);
  }
  for (const name of ["conditionalFormatting", "dataValidation", "ignoredError", "protectedRange"]) {
    adjustRangesColsOnRoot(root, name, "sqref", insertion, true);
  }
  for (const { path, table, newRef } of tableUpdates) {
    table.setAttribute("ref", newRef);
    for (const name of ["autoFilter", "sortState", "sortCondition"]) {
      adjustRangesColsOnRoot(table, name, "ref", insertion, true);
    }
    book.changed(path);
  }
  adjustColsDefinitions(root, insertion);

  const dimension = children(root, "dimension")[0];
  const dimRef = dimension?.getAttribute("ref");
  if (dimension && dimRef) {
    const nextDim = adjustRangeListCols(dimRef, insertion, true);
    if (nextDim) dimension.setAttribute("ref", nextDim);
  }

  for (const row of rows) {
    const rowNum = row.getAttribute("r") ?? "";
    let runningCol = 0;
    let rowChanged = false;
    for (const cell of children(row, "c")) {
      const addr = cell.getAttribute("r");
      const parsed = addr ? splitCellAddr(addr) : null;
      const col = parsed ? parsed.col : runningCol + 1;
      runningCol = col;
      if (col >= insertion.insertBeforeCol) {
        const nextCol = col + insertion.count;
        const suffix = parsed ? parsed.rowPart : rowNum;
        cell.setAttribute("r", `${indexToColLetters(nextCol)}${suffix}`);
        rowChanged = true;
      }
    }
    if (rowChanged) row.removeAttribute("spans");
  }
  book.changed(sheet.path);
}

function preserveMergedMastersOnColDelete(
  root: Element,
  deletion: { startCol: number; count: number }
): void {
  const sheetData = children(root, "sheetData")[0];
  if (!sheetData) return;
  const delStart = deletion.startCol;
  const delEnd = deletion.startCol + deletion.count - 1;
  const ns = root.namespaceURI;
  const doc = root.ownerDocument;
  if (!doc) return;

  for (const mergeNode of elements(root, "mergeCell")) {
    const refAttr = mergeNode.getAttribute("ref");
    if (!refAttr) continue;
    const match = /^\$?([A-Z]{1,3})\$?(\d+):\$?([A-Z]{1,3})\$?(\d+)$/i.exec(refAttr.trim());
    if (!match) continue;
    const cA = colLettersToIndex(match[1]!);
    const cB = colLettersToIndex(match[3]!);
    const leftCol = Math.min(cA, cB);
    const rightCol = Math.max(cA, cB);
    if (leftCol < delStart || leftCol > delEnd || rightCol <= delEnd) continue;
    const topRow = Math.min(Number(match[2]), Number(match[4]));
    const rowEl = children(sheetData, "row").find((r) => Number(r.getAttribute("r") || 0) === topRow);
    if (!rowEl) continue;
    const srcAddr = `${indexToColLetters(leftCol)}${topRow}`;
    const srcCell = children(rowEl, "c").find((c) => (c.getAttribute("r") ?? "").toUpperCase() === srcAddr);
    if (!srcCell) continue;
    const hasPayload =
      children(srcCell, "v").length > 0 ||
      children(srcCell, "is").length > 0 ||
      children(srcCell, "f").length > 0 ||
      srcCell.hasAttribute("s");
    if (!hasPayload) continue;
    const dstCol = delEnd + 1;
    const dstAddr = `${indexToColLetters(dstCol)}${topRow}`;
    let dstCell = children(rowEl, "c").find((c) => (c.getAttribute("r") ?? "").toUpperCase() === dstAddr);
    if (!dstCell) {
      dstCell = ns ? doc.createElementNS(ns, "c") : doc.createElement("c");
      dstCell.setAttribute("r", dstAddr);
      const nextCell = children(rowEl, "c").find((c) => {
        const parsed = splitCellAddr(c.getAttribute("r") ?? "");
        return parsed ? parsed.col > dstCol : false;
      });
      rowEl.insertBefore(dstCell, nextCell ?? null);
    }
    while (dstCell.firstChild) dstCell.removeChild(dstCell.firstChild);
    for (const attr of ["t", "s"] as const) {
      const val = srcCell.getAttribute(attr);
      if (val !== null) dstCell.setAttribute(attr, val);
      else dstCell.removeAttribute(attr);
    }
    for (let i = 0; i < srcCell.childNodes.length; i++) {
      dstCell.appendChild(srcCell.childNodes[i]!.cloneNode(true));
    }
  }
}

export async function deleteCols(
  book: OfficeWorkbookPackage,
  sheet: SheetPart,
  deletion: { startCol: number; count: number }
): Promise<void> {
  if (
    !Number.isSafeInteger(deletion.startCol) ||
    deletion.startCol < 1 ||
    deletion.startCol > MAX_EXCEL_COL ||
    !Number.isSafeInteger(deletion.count) ||
    deletion.count < 1
  ) {
    throw new Error("delete_cols 参数无效");
  }
  const root = await book.xml(sheet.path);
  const rows = validateBoundsAndCells(root, deletion);
  preserveMergedMastersOnColDelete(root, deletion);
  const tableUpdates = await checkAndAdjustTablesCols(book, sheet, root, deletion);

  for (const name of ["mergeCell", "autoFilter", "sortState", "sortCondition", "hyperlink"]) {
    adjustRangesColsOnRoot(root, name, "ref", deletion, false);
  }
  for (const name of ["conditionalFormatting", "dataValidation", "ignoredError", "protectedRange"]) {
    adjustRangesColsOnRoot(root, name, "sqref", deletion, false);
  }
  for (const node of elements(root, "mergeCell")) {
    const refAttr = node.getAttribute("ref");
    if (!refAttr) {
      remove(node);
      continue;
    }
    const [first, last] = refAttr.split(":");
    if (!last || first === last) remove(node);
  }
  cleanupEmptyContainers(root);
  for (const { path, table, newRef } of tableUpdates) {
    table.setAttribute("ref", newRef);
    for (const name of ["autoFilter", "sortState", "sortCondition"]) {
      adjustRangesColsOnRoot(table, name, "ref", deletion, false);
    }
    book.changed(path);
  }
  adjustColsDefinitions(root, deletion);

  const dimension = children(root, "dimension")[0];
  const dimRef = dimension?.getAttribute("ref");
  if (dimension && dimRef) {
    dimension.setAttribute("ref", adjustRangeListCols(dimRef, deletion, false) ?? "A1");
  }

  for (const row of rows) {
    const rowNum = row.getAttribute("r") ?? "";
    let runningCol = 0;
    let rowChanged = false;
    for (const cell of children(row, "c")) {
      const addr = cell.getAttribute("r");
      const parsed = addr ? splitCellAddr(addr) : null;
      const col = parsed ? parsed.col : runningCol + 1;
      runningCol = col;
      if (col < deletion.startCol) continue;
      if (col < deletion.startCol + deletion.count) {
        remove(cell);
        rowChanged = true;
        continue;
      }
      const suffix = parsed ? parsed.rowPart : rowNum;
      cell.setAttribute("r", `${indexToColLetters(col - deletion.count)}${suffix}`);
      rowChanged = true;
    }
    if (rowChanged) row.removeAttribute("spans");
  }
  // Ensure <c> order stays consistent (already preserved) and mark modified.
  if (root.getElementsByTagNameNS(root.namespaceURI, "c").length === 0) {
    const dim = children(root, "dimension")[0];
    if (dim) dim.setAttribute("ref", "A1");
  }
  book.changed(sheet.path);
}
