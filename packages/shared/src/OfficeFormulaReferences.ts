export type StructureChange =
  | { newName: string }
  | { startRow: number; count: number }
  | { insertBeforeRow: number; count: number }
  | { startCol: number; count: number }
  | { insertBeforeCol: number; count: number }
  | { deleteSheet: true };

const MAX_EXCEL_ROW = 1_048_576;
const MAX_EXCEL_COL = 16_384;

// Only rewrite tokens whose A1 references can be resolved without evaluating Excel.
// A range's unqualified second endpoint belongs to the same sheet as the first.
const cellReference =
  /(?:(?:'((?:[^']|'')+)'|([\p{L}\p{N}_.]+))!)?(\$?[A-Z]{1,3}\$?)([1-9]\d*)(?::(\$?[A-Z]{1,3}\$?)([1-9]\d*))?(?![\p{L}\p{N}_.]|\s*\()/iuy;
const colRangeReference =
  /(?:(?:'((?:[^']|'')+)'|([\p{L}\p{N}_.]+))!)?(\$?[A-Z]{1,3}):(\$?[A-Z]{1,3})(?![\p{L}\p{N}_.]|\s*\()/iuy;
const rowRangeReference =
  /(?:(?:'((?:[^']|'')+)'|([\p{L}\p{N}_.]+))!)?(\$?)([1-9]\d*):(\$?)([1-9]\d*)(?![\p{L}\p{N}_.]|\s*\()/iuy;
const literal = /"(?:[^"]|"")*"|(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|TRUE\b|FALSE\b|[\s,+*/^%&()=<>-]+/iy;
const functionCall = /[A-Z_][A-Z0-9_.]*(?=\s*\()/iy;
const OPAQUE_REFERENCE_FUNCTIONS = new Set(["INDIRECT", "OFFSET", "ADDRESS", "HYPERLINK", "EVALUATE"]);

export function colLettersToIndex(raw: string): number {
  const letters = raw.replaceAll("$", "").toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    col = col * 26 + (code - 64);
  }
  return col;
}

export function indexToColLetters(index: number): string {
  if (!Number.isSafeInteger(index) || index < 1 || index > MAX_EXCEL_COL) {
    throw new Error(`列号超出 Excel 范围（最大 XFD）：${index}`);
  }
  let n = index;
  let result = "";
  while (n > 0) {
    result = String.fromCharCode(65 + ((n - 1) % 26)) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

function assertColumnAddress(column: string): void {
  const col = colLettersToIndex(column);
  if (col < 1 || col > MAX_EXCEL_COL) {
    throw new Error("引用超出 Excel 单元格范围");
  }
}

function assertRowAddress(row: string): void {
  const num = Number(row);
  if (!Number.isSafeInteger(num) || num < 1 || num > MAX_EXCEL_ROW) {
    throw new Error("引用超出 Excel 单元格范围");
  }
}

function assertCellAddress(column: string, row: string): void {
  assertColumnAddress(column);
  assertRowAddress(row);
}

function adjustSingleRow(row: string, change: StructureChange): string {
  if ("insertBeforeRow" in change) {
    const num = Number(row);
    if (num >= change.insertBeforeRow) {
      const next = num + change.count;
      if (next > MAX_EXCEL_ROW) {
        throw new Error(`插入行会导致公式引用超出 Excel 行上限（${MAX_EXCEL_ROW}）`);
      }
      return String(next);
    }
    return row;
  }
  if ("startRow" in change) {
    if (Number(row) < change.startRow) return row;
    if (Number(row) < change.startRow + change.count) throw new Error("引用的单元格将被删除");
    return String(Number(row) - change.count);
  }
  return row;
}

function adjustRangeRows(startStr: string, endStr: string, change: StructureChange): [string, string] {
  if (!("insertBeforeRow" in change) && !("startRow" in change)) return [startStr, endStr];
  const a = Number(startStr);
  const b = Number(endStr);
  const reversed = a > b;
  const top = reversed ? b : a;
  const bottom = reversed ? a : b;
  if ("insertBeforeRow" in change) {
    const newTop = top >= change.insertBeforeRow ? top + change.count : top;
    const newBottom = bottom >= change.insertBeforeRow ? bottom + change.count : bottom;
    if (newTop > MAX_EXCEL_ROW || newBottom > MAX_EXCEL_ROW) {
      throw new Error(`插入行会导致公式引用超出 Excel 行上限（${MAX_EXCEL_ROW}）`);
    }
    return reversed ? [String(newBottom), String(newTop)] : [String(newTop), String(newBottom)];
  }
  const firstDeleted = change.startRow;
  const afterDeleted = firstDeleted + change.count;
  if (top >= firstDeleted && bottom < afterDeleted) {
    throw new Error("引用的单元格将被删除");
  }
  const newTop = top < firstDeleted ? top : Math.max(top - change.count, firstDeleted);
  const newBottom =
    bottom < firstDeleted ? bottom : bottom < afterDeleted ? firstDeleted - 1 : bottom - change.count;
  return reversed ? [String(newBottom), String(newTop)] : [String(newTop), String(newBottom)];
}

function splitColToken(colToken: string): { prefix: string; letters: string; suffix: string } {
  const m = /^(\$?)([A-Z]+)(\$?)$/i.exec(colToken);
  if (!m) throw new Error("引用超出 Excel 单元格范围");
  return { prefix: m[1]!, letters: m[2]!, suffix: m[3]! };
}

function adjustSingleCol(colToken: string, change: StructureChange): string {
  if (!("insertBeforeCol" in change) && !("startCol" in change)) return colToken;
  const { prefix, letters, suffix } = splitColToken(colToken);
  const num = colLettersToIndex(letters);
  if ("insertBeforeCol" in change) {
    if (num >= change.insertBeforeCol) {
      const next = num + change.count;
      if (next > MAX_EXCEL_COL) {
        throw new Error("插入列会导致公式引用超出 Excel 列上限（XFD）");
      }
      return prefix + indexToColLetters(next) + suffix;
    }
    return colToken;
  }
  if (num < change.startCol) return colToken;
  if (num < change.startCol + change.count) throw new Error("引用的单元格将被删除");
  return prefix + indexToColLetters(num - change.count) + suffix;
}

function adjustRangeCols(startToken: string, endToken: string, change: StructureChange): [string, string] {
  if (!("insertBeforeCol" in change) && !("startCol" in change)) return [startToken, endToken];
  const s = splitColToken(startToken);
  const e = splitColToken(endToken);
  const a = colLettersToIndex(s.letters);
  const b = colLettersToIndex(e.letters);
  const reversed = a > b;
  const left = reversed ? b : a;
  const right = reversed ? a : b;
  let newLeft = left;
  let newRight = right;
  if ("insertBeforeCol" in change) {
    newLeft = left >= change.insertBeforeCol ? left + change.count : left;
    newRight = right >= change.insertBeforeCol ? right + change.count : right;
    if (newLeft > MAX_EXCEL_COL || newRight > MAX_EXCEL_COL) {
      throw new Error("插入列会导致公式引用超出 Excel 列上限（XFD）");
    }
  } else {
    const firstDeleted = change.startCol;
    const afterDeleted = firstDeleted + change.count;
    if (left >= firstDeleted && right < afterDeleted) {
      throw new Error("引用的单元格将被删除");
    }
    newLeft = left < firstDeleted ? left : Math.max(left - change.count, firstDeleted);
    newRight = right < firstDeleted ? right : right < afterDeleted ? firstDeleted - 1 : right - change.count;
  }
  const outStart = s.prefix + indexToColLetters(reversed ? newRight : newLeft) + s.suffix;
  const outEnd = e.prefix + indexToColLetters(reversed ? newLeft : newRight) + e.suffix;
  return [outStart, outEnd];
}

function sheetQualifier(name: string): string {
  const needsQuote =
    !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ||
    /^(?:TRUE|FALSE)$/i.test(name) ||
    /^[A-Z]{1,3}[1-9]\d*$/i.test(name) ||
    /^(?:R\d*C\d*|R\d*|C\d*)$/i.test(name);
  return (needsQuote ? "'" + name.replaceAll("'", "''") + "'" : name) + "!";
}

function resolveRefPrefix(fullToken: string, sheetName: string | undefined, change: StructureChange): string {
  const bang = fullToken.lastIndexOf("!");
  return sheetName && "newName" in change ? sheetQualifier(change.newName) : fullToken.slice(0, bang + 1);
}

export function rewriteFormulaReferences(
  formula: string,
  owner: string,
  sheet: string,
  change: StructureChange
): string {
  let result = "";
  for (let i = 0; i < formula.length; ) {
    cellReference.lastIndex = i;
    const ref = cellReference.exec(formula);
    if (ref) {
      assertCellAddress(ref[3], ref[4]);
      if (ref[5]) assertCellAddress(ref[5], ref[6]);
      const sheetName = ref[1]?.replaceAll("''", "'") ?? ref[2];
      if (sheetName && /[:[\]]/.test(sheetName)) throw new Error("跨工作簿或多表区间引用需要在 Excel 中调整");
      if ((sheetName ?? owner).toLowerCase() === sheet.toLowerCase()) {
        if ("deleteSheet" in change && owner.toLowerCase() !== sheet.toLowerCase()) {
          throw new Error("引用的工作表将被删除");
        }
        const prefix = resolveRefPrefix(ref[0], sheetName, change);
        if (ref[5]) {
          const [nextStartRow, nextEndRow] = adjustRangeRows(ref[4], ref[6], change);
          const [nextStartCol, nextEndCol] = adjustRangeCols(ref[3], ref[5], change);
          result += prefix + nextStartCol + nextStartRow + ":" + nextEndCol + nextEndRow;
        } else {
          result += prefix + adjustSingleCol(ref[3], change) + adjustSingleRow(ref[4], change);
        }
      } else result += ref[0];
      i += ref[0].length;
      continue;
    }

    colRangeReference.lastIndex = i;
    const colRef = colRangeReference.exec(formula);
    if (colRef) {
      assertColumnAddress(colRef[3]);
      assertColumnAddress(colRef[4]);
      const sheetName = colRef[1]?.replaceAll("''", "'") ?? colRef[2];
      if (sheetName && /[:[\]]/.test(sheetName)) throw new Error("跨工作簿或多表区间引用需要在 Excel 中调整");
      if ((sheetName ?? owner).toLowerCase() === sheet.toLowerCase()) {
        if ("deleteSheet" in change && owner.toLowerCase() !== sheet.toLowerCase()) {
          throw new Error("引用的工作表将被删除");
        }
        const prefix = resolveRefPrefix(colRef[0], sheetName, change);
        const [nextStartCol, nextEndCol] = adjustRangeCols(colRef[3], colRef[4], change);
        result += prefix + nextStartCol + ":" + nextEndCol;
      } else result += colRef[0];
      i += colRef[0].length;
      continue;
    }

    rowRangeReference.lastIndex = i;
    const rowRef = rowRangeReference.exec(formula);
    if (rowRef) {
      assertRowAddress(rowRef[4]);
      assertRowAddress(rowRef[6]);
      const sheetName = rowRef[1]?.replaceAll("''", "'") ?? rowRef[2];
      if (sheetName && /[:[\]]/.test(sheetName)) throw new Error("跨工作簿或多表区间引用需要在 Excel 中调整");
      if ((sheetName ?? owner).toLowerCase() === sheet.toLowerCase()) {
        if ("deleteSheet" in change && owner.toLowerCase() !== sheet.toLowerCase()) {
          throw new Error("引用的工作表将被删除");
        }
        const prefix = resolveRefPrefix(rowRef[0], sheetName, change);
        const [nextStart, nextEnd] = adjustRangeRows(rowRef[4], rowRef[6], change);
        result += prefix + rowRef[3] + nextStart + ":" + rowRef[5] + nextEnd;
      } else result += rowRef[0];
      i += rowRef[0].length;
      continue;
    }

    functionCall.lastIndex = literal.lastIndex = i;
    const fn = functionCall.exec(formula);
    if (fn) {
      const fnName = fn[0].replace(/^_XLFN\./i, "").toUpperCase();
      if (OPAQUE_REFERENCE_FUNCTIONS.has(fnName)) {
        throw new Error(`包含动态引用函数 ${fnName}，无法安全调整公式引用`);
      }
      result += fn[0];
      i += fn[0].length;
      continue;
    }
    const token = literal.exec(formula);
    if (!token) throw new Error("包含无法安全调整的公式引用");
    result += token[0];
    i += token[0].length;
  }
  return result;
}

// Static A1 areas use the same token boundaries as structural edits. Quoted text is
// never a dependency. Shared formula followers inherit the master's relative offsets.
const namedReference = /(?:(?:'((?:[^']|'')+)'|([\p{L}\p{N}_.]+))!)?([\p{L}_\\][\p{L}\p{N}_.\\]*)/uy;

export function formulaAreas(
  formula: string,
  owner: string,
  dx = 0,
  dy = 0,
  names?: ReadonlyMap<
    string,
    readonly { sheet: string; left: number; top: number; right: number; bottom: number }[]
  >
) {
  const areas: { sheet: string; left: number; top: number; right: number; bottom: number }[] = [];
  const col = (token: string) => colLettersToIndex(token) + (token.startsWith("$") ? 0 : dx);
  const row = (prefix: string, digits: string) => Number(digits) + (prefix.endsWith("$") ? 0 : dy);
  for (let i = 0; i < formula.length; ) {
    cellReference.lastIndex = colRangeReference.lastIndex = rowRangeReference.lastIndex = i;
    const cell = cellReference.exec(formula);
    const cols = cell ? null : colRangeReference.exec(formula);
    const rows = cell || cols ? null : rowRangeReference.exec(formula);
    const ref = cell ?? cols ?? rows;
    if (!ref) {
      functionCall.lastIndex = literal.lastIndex = i;
      const token = functionCall.exec(formula) ?? literal.exec(formula);
      if (token) i += token[0].length;
      else {
        if (names?.size) {
          namedReference.lastIndex = i;
          const name = namedReference.exec(formula);
          if (name) {
            const scope = (name[1]?.replaceAll("''", "'") ?? name[2] ?? owner).toLowerCase();
            const key = name[3]!.toLowerCase();
            for (const area of names.get(scope + "!" + key) ?? names.get(key) ?? []) areas.push(area);
            i += name[0].length;
            continue;
          }
        }
        // Skip an unsupported name as a unit, not as a potential A1 suffix.
        i++;
        while (i < formula.length && /[\p{L}\p{N}_.]/u.test(formula[i]!)) i++;
      }
      continue;
    }
    const sheet = (ref[1]?.replaceAll("''", "'") ?? ref[2] ?? owner).toLowerCase();
    const c1 = rows ? 1 : col(ref[3]);
    const c2 = rows ? MAX_EXCEL_COL : col(cols?.[4] ?? ref[5] ?? ref[3]);
    const r1 = cols ? 1 : row(ref[3], ref[4]);
    const r2 = cols ? MAX_EXCEL_ROW : row(ref[5] ?? ref[3], ref[6] ?? ref[4]);
    areas.push({
      sheet,
      left: Math.min(c1, c2),
      right: Math.max(c1, c2),
      top: Math.min(r1, r2),
      bottom: Math.max(r1, r2),
    });
    i += ref[0].length;
  }
  return areas;
}
