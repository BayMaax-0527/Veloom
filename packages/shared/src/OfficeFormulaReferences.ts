export type StructureChange =
  { newName: string } | { startRow: number; count: number } | { insertBeforeRow: number; count: number };

// Only rewrite tokens whose A1 references can be resolved without evaluating Excel.
// A range's unqualified second endpoint belongs to the same sheet as the first.
const reference =
  /(?:(?:'((?:[^']|'')+)'|([\p{L}\p{N}_.]+))!)?(\$?[A-Z]{1,3}\$?)([1-9]\d*)(?::(\$?[A-Z]{1,3}\$?)([1-9]\d*))?(?![\p{L}\p{N}_.]|\s*\()/iuy;
const literal = /"(?:[^"]|"")*"|(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|TRUE\b|FALSE\b|[\s,+*/^%&()=<>-]+/iy;
const functionCall = /[A-Z_][A-Z0-9_.]*(?=\s*\()/iy;
const OPAQUE_REFERENCE_FUNCTIONS = new Set(["INDIRECT", "OFFSET", "ADDRESS", "HYPERLINK", "EVALUATE"]);

function assertCellAddress(column: string, row: string): void {
  const letters = column.replaceAll("$", "").toUpperCase();
  if ((letters.length === 3 && letters > "XFD") || Number(row) > 1_048_576) {
    throw new Error("引用超出 Excel 单元格范围");
  }
}

function adjustSingleRow(row: string, change: StructureChange): string {
  if ("newName" in change) return row;
  if ("insertBeforeRow" in change) {
    return Number(row) >= change.insertBeforeRow ? String(Number(row) + change.count) : row;
  }
  if (Number(row) < change.startRow) return row;
  if (Number(row) < change.startRow + change.count) throw new Error("引用的单元格将被删除");
  return String(Number(row) - change.count);
}

function adjustRangeRows(startStr: string, endStr: string, change: StructureChange): [string, string] {
  if ("newName" in change) return [startStr, endStr];
  const a = Number(startStr);
  const b = Number(endStr);
  const reversed = a > b;
  const top = reversed ? b : a;
  const bottom = reversed ? a : b;
  if ("insertBeforeRow" in change) {
    const newTop = top >= change.insertBeforeRow ? top + change.count : top;
    const newBottom = bottom >= change.insertBeforeRow ? bottom + change.count : bottom;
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

function sheetQualifier(name: string): string {
  const needsQuote =
    !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ||
    /^(?:TRUE|FALSE)$/i.test(name) ||
    /^[A-Z]{1,3}[1-9]\d*$/i.test(name) ||
    /^R\d*C\d*$/i.test(name);
  return (needsQuote ? "'" + name.replaceAll("'", "''") + "'" : name) + "!";
}

export function rewriteFormulaReferences(
  formula: string,
  owner: string,
  sheet: string,
  change: StructureChange
): string {
  let result = "";
  for (let i = 0; i < formula.length; ) {
    reference.lastIndex = i;
    const ref = reference.exec(formula);
    if (ref) {
      assertCellAddress(ref[3], ref[4]);
      if (ref[5]) assertCellAddress(ref[5], ref[6]);
      const sheetName = ref[1]?.replaceAll("''", "'") ?? ref[2];
      if (sheetName && /[:[\]]/.test(sheetName)) throw new Error("跨工作簿或多表区间引用需要在 Excel 中调整");
      if ((sheetName ?? owner).toLowerCase() === sheet.toLowerCase()) {
        const bang = ref[0].lastIndexOf("!");
        const prefix =
          sheetName && "newName" in change ? sheetQualifier(change.newName) : ref[0].slice(0, bang + 1);
        if (ref[5]) {
          const [nextStart, nextEnd] = adjustRangeRows(ref[4], ref[6], change);
          result += prefix + ref[3] + nextStart + ":" + ref[5] + nextEnd;
        } else {
          result += prefix + ref[3] + adjustSingleRow(ref[4], change);
        }
      } else result += ref[0];
      i += ref[0].length;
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
