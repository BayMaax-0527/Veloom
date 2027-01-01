import {
  colLettersToIndex,
  formulaAreas,
  rewriteFormulaReferences,
  type StructureChange,
} from "./OfficeFormulaReferences.js";
import {
  children,
  elements,
  type OfficeWorkbookPackage,
  remove,
  type SheetPart,
} from "./OfficeWorkbookPackage.js";
import { adjustRangeListCols } from "./OfficeWorksheetColOps.js";
import { moveComments } from "./OfficeWorksheetComments.js";

type RowDeletion = { startRow: number; count: number };
type RowInsertion = { insertBeforeRow: number; count: number };

const MAX_EXCEL_ROW = 1_048_576;
const MAX_EXCEL_COL = 16_384;

function colLettersToNumber(raw: string): number {
  const letters = raw.replaceAll("$", "").toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    col = col * 26 + (code - 64);
  }
  return col;
}

function assertValidColRef(raw: string, fullRef: string): void {
  const col = colLettersToNumber(raw);
  if (col < 1 || col > MAX_EXCEL_COL) {
    throw new Error(`区域 ${fullRef} 超出 Excel 列上限（XFD）`);
  }
}

function assertValidRowBounds(top: number, bottom: number, fullRef: string): void {
  if (
    !Number.isSafeInteger(top) ||
    !Number.isSafeInteger(bottom) ||
    top < 1 ||
    bottom < 1 ||
    top > MAX_EXCEL_ROW ||
    bottom > MAX_EXCEL_ROW
  ) {
    throw new Error(`区域 ${fullRef} 超出 Excel 行上限（${MAX_EXCEL_ROW}）`);
  }
}

function remainingRange(ref: string, deletion: RowDeletion): string | undefined {
  // Whole-column ranges like A:A or $B:$D are unaffected by row deletions.
  const colOnly = /^(\$?[A-Z]+)(?::(\$?[A-Z]+))?$/i.exec(ref);
  if (colOnly) {
    assertValidColRef(colOnly[1], ref);
    if (colOnly[2]) assertValidColRef(colOnly[2], ref);
    return ref;
  }
  // Whole-row ranges like 2:5 or $3:$8
  const rowOnly = /^(\$?)(\d+)(?::(\$?)(\d+))?$/.exec(ref);
  if (rowOnly) {
    const top = Number(rowOnly[2]);
    const bottom = Number(rowOnly[4] ?? rowOnly[2]);
    assertValidRowBounds(top, bottom, ref);
    const firstDeleted = deletion.startRow;
    const afterDeleted = firstDeleted + deletion.count;
    if (top >= firstDeleted && bottom < afterDeleted) return undefined;
    const newTop = top < firstDeleted ? top : Math.max(top - deletion.count, firstDeleted);
    const newBottom =
      bottom < firstDeleted ? bottom : bottom < afterDeleted ? firstDeleted - 1 : bottom - deletion.count;
    return `${rowOnly[1]}${newTop}${rowOnly[4] !== undefined ? `:${rowOnly[3]}${newBottom}` : ""}`;
  }
  const parts = /^(\$?[A-Z]+\$?)(\d+)(?::(\$?[A-Z]+\$?)(\d+))?$/i.exec(ref);
  if (!parts) throw new Error(`无法安全调整区域 ${ref}`);
  assertValidColRef(parts[1], ref);
  if (parts[3]) assertValidColRef(parts[3], ref);
  const top = Number(parts[2]);
  const bottom = Number(parts[4] ?? parts[2]);
  assertValidRowBounds(top, bottom, ref);
  const firstDeleted = deletion.startRow;
  const afterDeleted = firstDeleted + deletion.count;
  if (top >= firstDeleted && bottom < afterDeleted) return undefined;
  const newTop = top < firstDeleted ? top : Math.max(top - deletion.count, firstDeleted);
  const newBottom =
    bottom < firstDeleted ? bottom : bottom < afterDeleted ? firstDeleted - 1 : bottom - deletion.count;
  return parts[1] + newTop + (parts[3] ? ":" + parts[3] + newBottom : "");
}

function adjustRanges(root: Element, name: string, attr: string, deletion: RowDeletion): void {
  for (const node of elements(root, name)) {
    const ref = node.getAttribute(attr);
    if (!ref) continue;
    const result = ref
      .trim()
      .split(/\s+/)
      .map((part) => remainingRange(part, deletion))
      .filter(Boolean)
      .join(" ");
    if (result) node.setAttribute(attr, result);
    else remove(node);
  }
}

async function adjustTables(
  book: OfficeWorkbookPackage,
  sheet: SheetPart,
  root: Element,
  deletion: RowDeletion
): Promise<void> {
  for (const tablePart of elements(root, "tablePart")) {
    const path = await book.relatedPart(sheet.path, tablePart);
    const table = await book.xml(path);
    const oldRef = table.getAttribute("ref");
    if (!oldRef) continue;
    const newRef = remainingRange(oldRef, deletion);
    if (oldRef === newRef) continue;
    if (!newRef) {
      await book.removeRelatedPart(sheet.path, tablePart);
      remove(tablePart);
      continue;
    }
    const [newFirst, newLast = newFirst] = newRef.split(":").map((p) => Number(p.match(/\d+$/)?.[0] ?? 0));
    const hasHeader = table.getAttribute("headerRowCount") !== "0";
    const [first, last = first] = oldRef.split(":").map((p) => Number(p.match(/\d+$/)![0]));
    const deleted = (row: number) => row >= deletion.startRow && row < deletion.startRow + deletion.count;
    if (deleted(first) && hasHeader) {
      table.setAttribute("headerRowCount", "0");
      for (const filter of children(table, "autoFilter")) remove(filter);
    }
    if (deleted(last) && Number(table.getAttribute("totalsRowCount"))) {
      table.setAttribute("totalsRowCount", "0");
      table.setAttribute("totalsRowShown", "0");
    }
    const minRequiredRows = (table.getAttribute("headerRowCount") !== "0" ? 1 : 0) + 1;
    if (newLast - newFirst + 1 < minRequiredRows) {
      await book.removeRelatedPart(sheet.path, tablePart);
      remove(tablePart);
      continue;
    }
    table.setAttribute("ref", newRef);
    for (const name of ["autoFilter", "sortState", "sortCondition"])
      adjustRanges(table, name, "ref", deletion);
    book.changed(path);
  }
}

function preserveMergedMastersOnRowDelete(root: Element, deletion: RowDeletion): void {
  const sheetData = children(root, "sheetData")[0];
  if (!sheetData) return;
  const delStart = deletion.startRow;
  const delEnd = deletion.startRow + deletion.count - 1;
  const ns = root.namespaceURI;
  const doc = root.ownerDocument;
  if (!doc) return;

  const findRow = (rowNum: number): Element | undefined =>
    children(sheetData, "row").find((r) => Number(r.getAttribute("r") || 0) === rowNum);

  const ensureRow = (rowNum: number): Element => {
    const existing = findRow(rowNum);
    if (existing) return existing;
    const rowEl = ns ? doc.createElementNS(ns, "row") : doc.createElement("row");
    rowEl.setAttribute("r", String(rowNum));
    const nextRow = children(sheetData, "row").find((r) => Number(r.getAttribute("r") || 0) > rowNum);
    sheetData.insertBefore(rowEl, nextRow ?? null);
    return rowEl;
  };

  for (const mergeNode of elements(root, "mergeCell")) {
    const refAttr = mergeNode.getAttribute("ref");
    if (!refAttr) continue;
    const match = /^\$?([A-Z]{1,3})\$?(\d+):\$?([A-Z]{1,3})\$?(\d+)$/i.exec(refAttr.trim());
    if (!match) continue;
    const topRow = Math.min(Number(match[2]), Number(match[4]));
    const botRow = Math.max(Number(match[2]), Number(match[4]));
    if (topRow < delStart || topRow > delEnd || botRow <= delEnd) continue;
    const leftCol = colLettersToIndex(match[1]!) <= colLettersToIndex(match[3]!) ? match[1]! : match[3]!;
    const srcRow = findRow(topRow);
    const masterAddr = `${leftCol.toUpperCase()}${topRow}`;
    const srcCell = srcRow
      ? children(srcRow, "c").find((c) => (c.getAttribute("r") ?? "").toUpperCase() === masterAddr)
      : undefined;
    if (!srcCell) continue;
    const hasPayload =
      children(srcCell, "v").length > 0 ||
      children(srcCell, "is").length > 0 ||
      children(srcCell, "f").length > 0 ||
      srcCell.hasAttribute("s");
    if (!hasPayload) continue;
    const dstRowNum = delEnd + 1;
    const dstRow = ensureRow(dstRowNum);
    const dstAddr = `${leftCol.toUpperCase()}${dstRowNum}`;
    const dstColIdx = colLettersToIndex(leftCol);
    let dstCell = children(dstRow, "c").find((c) => (c.getAttribute("r") ?? "").toUpperCase() === dstAddr);
    if (!dstCell) {
      dstCell = ns ? doc.createElementNS(ns, "c") : doc.createElement("c");
      dstCell.setAttribute("r", dstAddr);
      const nextCell = children(dstRow, "c").find((c) => {
        const colM = /^([A-Z]+)/i.exec(c.getAttribute("r") ?? "");
        return colM ? colLettersToIndex(colM[1]!) > dstColIdx : false;
      });
      dstRow.insertBefore(dstCell, nextCell ?? null);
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

export async function deleteRows(
  book: OfficeWorkbookPackage,
  sheet: SheetPart,
  deletion: RowDeletion
): Promise<void> {
  const root = await book.xml(sheet.path);
  preserveMergedMastersOnRowDelete(root, deletion);
  await adjustTables(book, sheet, root, deletion);
  for (const name of ["mergeCell", "autoFilter", "sortState", "sortCondition", "hyperlink"]) {
    adjustRanges(root, name, "ref", deletion);
  }
  for (const name of ["conditionalFormatting", "dataValidation", "ignoredError", "protectedRange"]) {
    adjustRanges(root, name, "sqref", deletion);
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
  const dimension = children(root, "dimension")[0];
  const dimRef = dimension?.getAttribute("ref");
  if (dimension && dimRef) dimension.setAttribute("ref", remainingRange(dimRef, deletion) ?? "A1");
  let runningRow = 0;
  for (const row of children(children(root, "sheetData")[0], "row")) {
    const number = Number(row.getAttribute("r") || runningRow + 1);
    runningRow = number;
    if (number < deletion.startRow) continue;
    if (number < deletion.startRow + deletion.count) {
      remove(row);
      continue;
    }
    const newRow = String(number - deletion.count);
    row.setAttribute("r", newRow);
    for (const cell of children(row, "c")) {
      const rAttr = cell.getAttribute("r");
      if (rAttr) cell.setAttribute("r", rAttr.replace(/\d+$/, newRow));
    }
  }
  book.changed(sheet.path);
}

function shiftedRangeForInsert(
  ref: string,
  insertion: RowInsertion,
  options?: { clampFullColumn?: boolean }
): string {
  const colOnly = /^(\$?[A-Z]+)(?::(\$?[A-Z]+))?$/i.exec(ref);
  if (colOnly) {
    assertValidColRef(colOnly[1], ref);
    if (colOnly[2]) assertValidColRef(colOnly[2], ref);
    return ref;
  }
  const clampFullColumn = Boolean(options?.clampFullColumn);
  const shiftPair = (top: number, bottom: number, hasEnd: boolean): [number, number] => {
    assertValidRowBounds(top, bottom, ref);
    const newTop = top >= insertion.insertBeforeRow ? top + insertion.count : top;
    if (newTop > MAX_EXCEL_ROW) {
      throw new Error(`插入会把区域 ${ref} 移出 Excel 工作表范围（最大 ${MAX_EXCEL_ROW} 行）`);
    }
    if (!hasEnd) return [newTop, newTop];
    let newBottom = bottom >= insertion.insertBeforeRow ? bottom + insertion.count : bottom;
    if (clampFullColumn && bottom === MAX_EXCEL_ROW) {
      newBottom = MAX_EXCEL_ROW;
    } else if (newBottom > MAX_EXCEL_ROW) {
      throw new Error(`插入会把区域 ${ref} 移出 Excel 工作表范围（最大 ${MAX_EXCEL_ROW} 行）`);
    }
    return [newTop, newBottom];
  };

  const rowOnly = /^(\$?)(\d+)(?::(\$?)(\d+))?$/.exec(ref);
  if (rowOnly) {
    const top = Number(rowOnly[2]);
    const hasEnd = rowOnly[4] !== undefined;
    const bottom = hasEnd ? Number(rowOnly[4]) : top;
    const [newTop, newBottom] = shiftPair(top, bottom, hasEnd);
    return `${rowOnly[1]}${newTop}${hasEnd ? `:${rowOnly[3]}${newBottom}` : ""}`;
  }
  const parts = /^(\$?[A-Z]+\$?)(\d+)(?::(\$?[A-Z]+\$?)(\d+))?$/i.exec(ref);
  if (!parts) throw new Error(`无法安全调整区域 ${ref}`);
  assertValidColRef(parts[1], ref);
  if (parts[3]) assertValidColRef(parts[3], ref);
  const top = Number(parts[2]);
  const hasEnd = Boolean(parts[3]);
  const bottom = hasEnd ? Number(parts[4]) : top;
  const [newTop, newBottom] = shiftPair(top, bottom, hasEnd);
  return parts[1] + newTop + (hasEnd ? ":" + parts[3] + newBottom : "");
}

function adjustRangesForInsert(
  root: Element,
  name: string,
  attr: string,
  insertion: RowInsertion,
  options?: { clampFullColumn?: boolean }
): void {
  const updates: Array<{ node: Element; next: string }> = [];
  for (const node of elements(root, name)) {
    const ref = node.getAttribute(attr);
    if (!ref) continue;
    const result = ref
      .trim()
      .split(/\s+/)
      .map((part) => shiftedRangeForInsert(part, insertion, options))
      .filter(Boolean)
      .join(" ");
    if (result) updates.push({ node, next: result });
  }
  for (const { node, next } of updates) {
    node.setAttribute(attr, next);
  }
}

export async function insertRows(
  book: OfficeWorkbookPackage,
  sheet: SheetPart,
  insertion: RowInsertion
): Promise<void> {
  if (
    !Number.isSafeInteger(insertion.insertBeforeRow) ||
    insertion.insertBeforeRow < 1 ||
    insertion.insertBeforeRow > MAX_EXCEL_ROW ||
    !Number.isSafeInteger(insertion.count) ||
    insertion.count < 1 ||
    insertion.insertBeforeRow + insertion.count - 1 > MAX_EXCEL_ROW
  ) {
    throw new Error("插入行数超出 Excel 工作表范围");
  }
  const root = await book.xml(sheet.path);
  const sheetData = children(root, "sheetData")[0];
  const rows = sheetData ? children(sheetData, "row") : [];
  let checkRunningRow = 0;
  for (const row of rows) {
    const number = Number(row.getAttribute("r") || checkRunningRow + 1);
    checkRunningRow = number;
    if (number >= insertion.insertBeforeRow && number + insertion.count > MAX_EXCEL_ROW) {
      throw new Error("插入会把已有数据移出 Excel 工作表范围");
    }
  }

  // Validate finite object & rule shifts before mutating XML parts
  const tableUpdates: Array<{ path: string; table: Element; newRef: string }> = [];
  for (const tablePart of elements(root, "tablePart")) {
    const path = await book.relatedPart(sheet.path, tablePart);
    const table = await book.xml(path);
    const oldRef = table.getAttribute("ref");
    if (!oldRef) continue;
    const newRef = shiftedRangeForInsert(oldRef, insertion, { clampFullColumn: false });
    if (oldRef !== newRef) {
      tableUpdates.push({ path, table, newRef });
    }
  }

  for (const name of ["mergeCell", "hyperlink"]) {
    adjustRangesForInsert(root, name, "ref", insertion, { clampFullColumn: false });
  }
  for (const name of ["autoFilter", "sortState", "sortCondition"]) {
    adjustRangesForInsert(root, name, "ref", insertion, { clampFullColumn: true });
  }
  for (const name of ["conditionalFormatting", "dataValidation", "ignoredError", "protectedRange"]) {
    adjustRangesForInsert(root, name, "sqref", insertion, { clampFullColumn: true });
  }
  for (const { path, table, newRef } of tableUpdates) {
    table.setAttribute("ref", newRef);
    for (const name of ["autoFilter", "sortState", "sortCondition"]) {
      adjustRangesForInsert(table, name, "ref", insertion, { clampFullColumn: true });
    }
    book.changed(path);
  }
  const dimension = children(root, "dimension")[0];
  const dimRef = dimension?.getAttribute("ref");
  if (dimension && dimRef) {
    dimension.setAttribute("ref", shiftedRangeForInsert(dimRef, insertion, { clampFullColumn: true }));
  }
  let runningRow = 0;
  for (const row of rows) {
    const number = Number(row.getAttribute("r") || runningRow + 1);
    runningRow = number;
    if (number < insertion.insertBeforeRow) continue;
    const newRow = String(number + insertion.count);
    row.setAttribute("r", newRow);
    for (const cell of children(row, "c")) {
      const rAttr = cell.getAttribute("r");
      if (rAttr) cell.setAttribute("r", rAttr.replace(/\d+$/, newRow));
    }
  }
  book.changed(sheet.path);
}

function adjustPrintRanges(
  definition: Element,
  ownerSheet: string,
  target: string,
  change: StructureChange
): void {
  // ExcelJS treats these two built-in names as worksheet page setup.
  // The list can quote worksheet names that themselves contain commas or apostrophes.
  const input = definition.textContent ?? "";
  const token =
    /(?:(?:'((?:[^']|'')+)'|([^!,]+))!)?(\$?(?:[A-Z]+\$?\d+|[A-Z]+|\d+))(?::(\$?(?:[A-Z]+\$?\d+|[A-Z]+|\d+)))?(?=,|$)/giy;
  const output: string[] = [];
  for (let pos = 0; pos < input.length; ) {
    token.lastIndex = pos;
    const range = token.exec(input);
    if (!range) throw new Error("工作簿含无法安全调整的打印区域");
    pos = token.lastIndex + 1;
    const explicitSheet = range[1]?.replaceAll("''", "'") ?? range[2];
    const sheet = explicitSheet ?? ownerSheet;
    if (!sheet || sheet.toLowerCase() !== target.toLowerCase()) {
      output.push(range[0]);
      continue;
    }
    const bang = explicitSheet ? range[0].lastIndexOf("!") + 1 : 0;
    const coordinates = range[0].slice(bang);
    if ("newName" in change) {
      output.push(
        explicitSheet ? "'" + change.newName.replaceAll("'", "''") + "'!" + coordinates : coordinates
      );
      continue;
    }
    if ("deleteSheet" in change) {
      continue;
    }
    const prefix = explicitSheet ? range[0].slice(0, bang) : "";
    if ("insertBeforeCol" in change || "startCol" in change) {
      if (/^\$?\d+$/.test(range[3])) {
        output.push(range[0]);
      } else {
        const moved = adjustRangeListCols(coordinates, change, "insertBeforeCol" in change);
        if (moved) output.push(prefix + moved);
      }
      continue;
    }
    if (/^\$?[A-Z]+$/i.test(range[3])) {
      output.push(range[0]);
    } else if (/^\$?\d+$/.test(range[3])) {
      const withColumn = coordinates
        .split(":")
        .map((row) => "A" + row)
        .join(":");
      const moved =
        "insertBeforeRow" in change
          ? shiftedRangeForInsert(withColumn, change, { clampFullColumn: true })
          : remainingRange(withColumn, change);
      if (moved) output.push(prefix + moved.replaceAll("A", ""));
    } else {
      const moved =
        "insertBeforeRow" in change
          ? shiftedRangeForInsert(coordinates, change, { clampFullColumn: true })
          : remainingRange(coordinates, change);
      if (moved) output.push(prefix + moved);
    }
  }
  if (output.length) definition.textContent = output.join(",");
  else remove(definition);
}

function rewriteRuleReferences(
  root: Element,
  owner: SheetPart,
  target: SheetPart,
  change: StructureChange
): boolean {
  let dirty = false;
  for (const kind of ["conditionalFormatting", "dataValidation"]) {
    for (const rule of Array.from(root.getElementsByTagNameNS("*", kind))) {
      const range = rule.getElementsByTagNameNS("*", "sqref").item(0);
      const before = range?.textContent || rule.getAttribute("sqref");
      if (owner === target && before && "count" in change) {
        // Main-schema sqref is moved by the row/column operations. x14 has a separate child.
        const after =
          "startCol" in change || "insertBeforeCol" in change
            ? adjustRangeListCols(before, change, true)
            : before
                .trim()
                .split(/\s+/)
                .map((ref) =>
                  "startRow" in change
                    ? remainingRange(ref, change)
                    : shiftedRangeForInsert(ref, change, { clampFullColumn: true })
                )
                .filter(Boolean)
                .join(" ");
        if (!after) {
          if (range) {
            const parent = rule.parentNode as Element | null;
            remove(rule);
            if (parent) {
              const remaining = parent.getElementsByTagNameNS("*", kind).length;
              if (
                remaining === 0 &&
                (parent.localName === "dataValidations" || parent.localName === "conditionalFormattings")
              ) {
                remove(parent);
              } else if (parent.hasAttribute("count")) {
                parent.setAttribute("count", String(remaining));
              }
            }
            dirty = true;
          }
          continue;
        }
        if (range && after !== before) {
          range.textContent = after;
          dirty = true;
        }
      }
      for (const node of Array.from(rule.getElementsByTagNameNS("*", "*"))) {
        const threshold =
          node.localName === "cfvo" && node.getAttribute("type") === "formula" && node.hasAttribute("val");
        if (
          !threshold &&
          (!["formula", "formula1", "formula2", "f"].includes(node.localName) ||
            node.getElementsByTagName("*").length)
        )
          continue;
        const expr = (threshold ? node.getAttribute("val") : node.textContent) ?? "";
        const next = rewriteFormulaReferences(expr, owner.name, target.name, change);
        if (expr === next) continue;
        if (threshold) node.setAttribute("val", next);
        else node.textContent = next;
        dirty = true;
      }
    }
  }
  return dirty;
}

export async function updateStructuralFormulas(
  book: OfficeWorkbookPackage,
  target: SheetPart,
  change: StructureChange
): Promise<void> {
  const workbook = await book.xml(book.path);
  const allSheets = elements(workbook, "sheet");
  const BUILTIN_RANGE_NAMES = new Set(["_xlnm.Print_Area", "_xlnm.Print_Titles", "_xlnm._FilterDatabase"]);
  for (const definition of elements(workbook, "definedName")) {
    const name = definition.getAttribute("name") ?? "";
    const localAttr = definition.getAttribute("localSheetId");
    const localIdx = localAttr !== null && localAttr !== "" ? Number(localAttr) : -1;
    const ownerName =
      Number.isInteger(localIdx) && localIdx >= 0 ? (allSheets[localIdx]?.getAttribute("name") ?? "") : "";
    if ("deleteSheet" in change && ownerName && ownerName.toLowerCase() === target.name.toLowerCase()) {
      continue;
    }
    if (BUILTIN_RANGE_NAMES.has(name)) {
      const beforeText = definition.textContent;
      adjustPrintRanges(definition, ownerName, target.name, change);
      if (definition.textContent !== beforeText || !definition.parentNode) book.changed(book.path);
      continue;
    }
    const raw = (definition.textContent ?? "").trim();
    if (!raw) continue;
    const lowered = raw.toLowerCase();
    const targetLower = target.name.toLowerCase();
    const quotedTarget = ("'" + target.name.replaceAll("'", "''") + "'!").toLowerCase();
    const touchesTarget =
      (Boolean(ownerName) && ownerName.toLowerCase() === targetLower && !raw.includes("!")) ||
      lowered.includes(targetLower + "!") ||
      lowered.includes(quotedTarget);
    if (!touchesTarget) continue;
    try {
      const body = raw.startsWith("=") ? raw.slice(1) : raw;
      const rewritten = rewriteFormulaReferences(body, ownerName, target.name, change);
      const nextRaw = raw.startsWith("=") ? `=${rewritten}` : rewritten;
      if (nextRaw !== raw) {
        definition.textContent = nextRaw;
        book.changed(book.path);
      }
    } catch {
      throw new Error(
        `工作簿含引用「${target.name}」的命名区域「${name || "未命名"}」，无法安全调整结构引用`
      );
    }
  }
  for (const sheet of book.sheets) {
    if ("deleteSheet" in change && sheet === target) continue;
    const doc = await book.xml(sheet.path);
    if (sheet === target && "count" in change) await moveComments(book, target, change);
    if (rewriteRuleReferences(doc, sheet, target, change)) book.changed(sheet.path);
    for (const formula of elements(doc, "f")) {
      const cell = formula.parentNode as Element;
      if (cell.localName !== "c") continue;
      const addr = cell.getAttribute("r");
      const row = addr
        ? Number(addr.match(/\d+$/)?.[0])
        : Number((cell.parentNode as Element | null)?.getAttribute?.("r") ?? 0);
      const colMatch = addr ? /^([A-Z]+)/i.exec(addr) : null;
      const col = colMatch ? colLettersToIndex(colMatch[1]!) : 0;
      if (
        "startRow" in change &&
        sheet === target &&
        row >= change.startRow &&
        row < change.startRow + change.count
      )
        continue;
      if (
        "startCol" in change &&
        sheet === target &&
        col >= change.startCol &&
        col < change.startCol + change.count
      )
        continue;
      try {
        if (
          (formula.hasAttribute("t") && formula.getAttribute("t") !== "normal") ||
          formula.hasAttribute("ref")
        ) {
          throw new Error("共享或数组公式需要在 Excel 中调整");
        }
        const before = formula.textContent ?? "";
        const after = rewriteFormulaReferences(before, sheet.name, target.name, change);
        if (before === after) {
          const targetLower = target.name.toLowerCase();
          const affectsCachedResult =
            "startRow" in change || "insertBeforeRow" in change
              ? formulaAreas(before, sheet.name).some(
                  (area) =>
                    area.sheet === targetLower &&
                    area.bottom >= ("startRow" in change ? change.startRow : change.insertBeforeRow)
                )
              : "startCol" in change || "insertBeforeCol" in change
                ? formulaAreas(before, sheet.name).some(
                    (area) =>
                      area.sheet === targetLower &&
                      area.right >= ("startCol" in change ? change.startCol : change.insertBeforeCol)
                  )
                : false;
          if (!affectsCachedResult) continue;
          book.changedCells.add(cell);
          for (const cached of children(cell, "v")) remove(cached);
          cell.removeAttribute("t");
          book.changed(sheet.path);
          continue;
        }
        formula.textContent = after;
        book.changedCells.add(cell);
        for (const cached of children(cell, "v")) remove(cached);
        cell.removeAttribute("t");
        book.changed(sheet.path);
      } catch (error) {
        throw new Error(
          `无法修改工作表结构：${sheet.name}!${addr} ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }
  for (const part of children(await book.xml("[Content_Types].xml"), "Override")) {
    if (!part.getAttribute("ContentType")?.endsWith(".drawingml.chart+xml")) continue;
    const path = part.getAttribute("PartName")!.slice(1);
    const chart = await book.xml(path);
    for (const formula of elements(chart, "f")) {
      const before = formula.textContent ?? "";
      const after = rewriteFormulaReferences(before, "", target.name, change);
      if (before !== after) {
        formula.textContent = after;
        book.changed(path);
      }
    }
  }
  book.requestCalculation(workbook);
}
