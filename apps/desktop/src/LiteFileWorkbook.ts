import { check, hash, key, requireItem } from "@veloom/context-loom/core/Contracts.js";
import type { LiteFilePlan } from "@veloom/shared/LoomLite.js";
import {
  editXlsxBuffer,
  validateExcelSheetName,
  type XlsxCellScalar,
  type XlsxEditOp,
} from "@veloom/shared/OfficeInPlaceEditor.js";
import { children, elements, OfficeWorkbookPackage } from "@veloom/shared/OfficeWorkbookPackage.js";
import { indexToColLetters, rewriteFormulaReferences } from "@veloom/shared/OfficeFormulaReferences.js";
import { address } from "@veloom/shared/OfficeWorksheetCells.js";
import {
  collectSharedMasters,
  evaluateRowNumericCell,
  isFormulaScalar,
  materializeSharedFormulas,
  parseColumnSum,
  rewriteRowInternalFormula,
  shiftSharedFormula,
  sumSheetRange,
  unsupportedWorkbookCellMsg,
  type ParsedColumnSum,
  type SharedMaster,
  type WorkbookRowRecord,
  type WorkbookSheetRecord,
} from "./LiteFileWorkbookFormulas.js";

export { shiftSharedFormula };
export type Row = WorkbookRowRecord;
export type Sheet = WorkbookSheetRecord;

type Move = Extract<LiteFilePlan["intent"], { op: "move_detail" }>;
type UpdateCells = Extract<LiteFilePlan["intent"], { op: "update_cells" }>;
type AppendDetailRow = Extract<LiteFilePlan["intent"], { op: "append_detail_row" }>;

const text = (node: Element) =>
  elements(node, "t")
    .filter((t) => (t.parentNode as Element)?.localName !== "rPh")
    .map((t) => t.textContent)
    .join("");
const unsupported = unsupportedWorkbookCellMsg;
const isVisibleAttr = (n: Element) => !["1", "true"].includes((n.getAttribute("hidden") || "").toLowerCase());

function literal(
  c: Element,
  strings: string[],
  point: { row: number; column: number },
  sharedMasters: ReadonlyMap<string, SharedMaster>
): XlsxCellScalar {
  const formula = children(c, "f")[0];
  if (formula) {
    const fType = formula.getAttribute("t") || "";
    const body = formula.textContent?.trim() ?? "";
    if (!fType || fType === "normal") {
      check(body.length > 0, unsupported);
      return "=" + body;
    }
    if (fType === "shared") {
      const si = formula.getAttribute("si");
      check(si !== null && /^\d+$/.test(si), unsupported);
      const master = requireItem(sharedMasters.get(si), unsupported);
      return "=" + shiftSharedFormula(master.formula, point.row - master.row, point.column - master.col);
    }
    check(false, unsupported);
  }
  const v = children(c, "v")[0]?.textContent;
  const kind = c.getAttribute("t") || "n";
  if (kind === "inlineStr") return text(c);
  if (!v) return null;
  if (kind === "s") return requireItem(strings[Number(v)], unsupported);
  if (kind === "str") return v;
  if (kind === "b" && (v === "0" || v === "1")) return v === "1";
  check(kind === "n" && Number.isFinite(Number(v)), unsupported);
  return Number(v);
}

// A row ID is scoped to the verified original. Equal rows deliberately collide
// so neither a duplicate nor a stale position can be treated as a unique target.
// Hidden columns and rows preserve exact column indices in `values[]` so `verifySum` never shifts.
export async function workbookRows(raw: Buffer, version: string): Promise<Sheet[]> {
  const book = await OfficeWorkbookPackage.load(raw);
  const strings = book.zip.file("xl/sharedStrings.xml")
    ? elements(await book.xml("xl/sharedStrings.xml"), "si").map(text)
    : [];
  const sheets: Sheet[] = [];
  let cells = 0;
  for (const sheet of book.sheets) {
    const sheetState = (sheet.entry.getAttribute("state") || "visible").toLowerCase();
    const sheetHidden = sheetState !== "visible";
    const root = await book.xml(sheet.path);
    const hiddenColSet = new Set<number>();
    for (const colEl of elements(root, "col")) {
      if (!isVisibleAttr(colEl)) {
        const min = Number(colEl.getAttribute("min") || 0);
        const max = Number(colEl.getAttribute("max") || min);
        check(Number.isSafeInteger(min) && Number.isSafeInteger(max) && min >= 1 && max >= min, unsupported);
        for (let c = min; c <= Math.min(256, max); c += 1) hiddenColSet.add(c);
      }
    }
    const hiddenColumns = [...hiddenColSet].sort((a, b) => a - b);
    const sharedMasters = collectSharedMasters(root);
    const rows: Row[] = [];
    for (const current of elements(root, "row")) {
      const values: XlsxCellScalar[] = [];
      const row = Number(current.getAttribute("r"));
      const rowHidden = !isVisibleAttr(current);
      check(Number.isSafeInteger(row) && row > (rows.at(-1)?.row ?? 0), unsupported);
      for (const cell of children(current, "c")) {
        const point = address(cell.getAttribute("r") || "");
        check(
          point.row === row && point.column > values.length && point.column <= 256 && ++cells <= 32000,
          unsupported
        );
        while (values.length < point.column - 1) values.push(null);
        const value = literal(cell, strings, point, sharedMasters);
        check(children(cell, "f").length > 0 || !isFormulaScalar(value), unsupported);
        values.push(value);
      }
      rows.push({
        row,
        values,
        rowRef: "r" + key(version, sheet.name, values).slice(0, 12),
        ...(rowHidden ? { hidden: true } : {}),
      });
    }
    sheets.push({
      name: sheet.name,
      rows,
      ...(sheetHidden ? { hidden: true } : {}),
      ...(hiddenColumns.length ? { hiddenColumns } : {}),
    });
  }
  return sheets;
}

const trimTrailingNulls = (values: readonly XlsxCellScalar[]): XlsxCellScalar[] => {
  const out = [...values];
  while (out.length > 0 && out.at(-1) === null) out.pop();
  return out;
};

function validHeaderRow(sheet: Sheet): string[] {
  const headers = sheet.rows[0]?.values;
  check(
    !sheet.hidden &&
      sheet.rows[0]?.row === 1 &&
      headers?.length &&
      headers.every((v): v is string => typeof v === "string" && Boolean(v.trim()) && !isFormulaScalar(v)),
    unsupported
  );
  return headers;
}

interface ExtendedSumEdit {
  ownerSheet: string;
  beforeRowNum: number;
  afterRowNum: number;
  colIdx: number;
  beforeFormula: string;
  afterFormula: string;
  parsed: ParsedColumnSum;
}

interface SheetAppendPlan {
  hasBottomTotalRow: boolean;
  prevLastDetailRow: number;
  appendedRowNum: number;
  extendedSums: ExtendedSumEdit[];
}

function isRowInternalFormulaOnly(formula: string, rowNum: number): boolean {
  try {
    rewriteRowInternalFormula(formula, rowNum, rowNum);
    return true;
  } catch {
    return false;
  }
}

function planAppendIntoSheet(sheets: Sheet[], sheet: Sheet): SheetAppendPlan {
  const lastRow = sheet.rows.at(-1)!;
  const prevRow = sheet.rows.length >= 3 ? sheet.rows.at(-2) : undefined;
  const isVerifiableBottomSum = (v: XlsxCellScalar): boolean => {
    if (!prevRow || lastRow.row !== prevRow.row + 1 || typeof v !== "string" || !isFormulaScalar(v)) {
      return false;
    }
    const parsed = parseColumnSum(v, sheet.name);
    return Boolean(
      parsed &&
        parsed.targetSheet.toLowerCase() === sheet.name.toLowerCase() &&
        parsed.startRow >= 2 &&
        parsed.startRow <= prevRow.row &&
        parsed.endRow === prevRow.row
    );
  };
  const hasBottomTotalRow = lastRow.values.some(isVerifiableBottomSum);
  if (lastRow.row > 1) {
    const hasUnverifiableBottomFormula = lastRow.values.some(
      (v) =>
        typeof v === "string" &&
        isFormulaScalar(v) &&
        !isVerifiableBottomSum(v) &&
        !isRowInternalFormulaOnly(v, lastRow.row)
    );
    check(!hasUnverifiableBottomFormula, "目标工作表底部存在复杂或无法完整核验的合计公式，请在原表中核对。");
  }

  const prevLastDetailRow = hasBottomTotalRow ? prevRow!.row : lastRow.row;
  const appendedRowNum = hasBottomTotalRow ? lastRow.row : lastRow.row + 1;
  const extendedSums: ExtendedSumEdit[] = [];

  if (prevLastDetailRow >= 2) {
    for (const s of sheets) {
      for (const r of s.rows) {
        for (const [cIdx, val] of r.values.entries()) {
          if (typeof val !== "string" || !isFormulaScalar(val)) continue;
          const parsed = parseColumnSum(val, s.name);
          if (!parsed || parsed.targetSheet.toLowerCase() !== sheet.name.toLowerCase()) continue;
          if (
            parsed.startRow >= 2 &&
            parsed.startRow <= prevLastDetailRow &&
            parsed.endRow === prevLastDetailRow
          ) {
            const afterRowNum =
              hasBottomTotalRow && s === sheet && r.row >= appendedRowNum ? r.row + 1 : r.row;
            const afterFormula = `=SUM(${parsed.sheetPrefix}${parsed.startColToken}${parsed.startRow}:${parsed.endColToken}${appendedRowNum})`;
            extendedSums.push({
              ownerSheet: s.name,
              beforeRowNum: r.row,
              afterRowNum,
              colIdx: cIdx,
              beforeFormula: val,
              afterFormula,
              parsed,
            });
          }
        }
      }
    }
  }

  return { hasBottomTotalRow, prevLastDetailRow, appendedRowNum, extendedSums };
}

function locateMove(sheets: Sheet[], intent: Move) {
  const matches = sheets
    .filter((s) => !s.hidden)
    .flatMap((sheet) => sheet.rows.filter((r) => r.rowRef === intent.rowRef).map((row) => ({ sheet, row })));
  check(matches.length === 1, "表格内容已变化或同一行有多个匹配，请重新核对。");
  const { sheet, row } = matches[0]!;
  const headers = validHeaderRow(sheet);
  check(
    sheet.rows[0] !== row && row.values.length <= headers.length && row.values.some((v) => v !== null),
    unsupported
  );

  const destName = intent.destinationSheet.trim();
  check(
    destName.length > 0 && destName === intent.destinationSheet && destName.length <= 31,
    "目标工作表已存在或名称无效"
  );
  const existingDest = sheets.find((s) => s.name === destName);
  let destPlan: SheetAppendPlan | undefined;
  if (existingDest) {
    check(!existingDest.hidden && existingDest !== sheet, "目标工作表不可为原表或隐藏表");
    const destHeaders = existingDest.rows[0]?.values ?? [];
    check(
      existingDest.rows.length >= 1 &&
        existingDest.rows[0]?.row === 1 &&
        hash(trimTrailingNulls(destHeaders)) === hash(trimTrailingNulls(headers)),
      "目标工作表已存在但表头不一致"
    );
    destPlan = planAppendIntoSheet(sheets, existingDest);
  } else {
    const validated = validateExcelSheetName(
      destName,
      sheets.map((s) => s.name)
    );
    check(validated.ok, "目标工作表已存在或名称无效");
  }

  const destRowNum = destPlan ? destPlan.appendedRowNum : 2;
  const movedValues = row.values.map((v) =>
    typeof v === "string" && isFormulaScalar(v) ? rewriteRowInternalFormula(v, row.row, destRowNum) : v
  );
  return { sheet, row, headers, existingDest, destPlan, destRowNum, movedValues };
}

function verifyMovedSum(
  formula: string,
  owner: string,
  source: Sheet,
  selected: Row,
  remaining: Sheet,
  movedRow: Row
) {
  const parsed = parseColumnSum(formula, owner);
  if (!parsed || parsed.targetSheet.toLowerCase() !== source.name.toLowerCase()) return;
  if (selected.row < parsed.startRow || selected.row > parsed.endRow) return;
  const total = sumSheetRange(source, parsed.startRow, parsed.endRow, parsed.column);
  const current = sumSheetRange(remaining, parsed.startRow, parsed.endRow - 1, parsed.column);
  const moved = evaluateRowNumericCell(movedRow, parsed.column);
  check(
    Number.isFinite(total) &&
      Math.abs(current + moved - total) <= Number.EPSILON * Math.max(1, Math.abs(total)) * 4,
    "明细合计与修改前不符"
  );
  return {
    label: String(source.rows[0]!.values[parsed.column] ?? parsed.colLetters),
    before: total,
    remaining: current,
    moved,
  };
}

export function checkMovedRows(before: Sheet[], after: Sheet[], intent: Move) {
  const { sheet, row, headers, existingDest, destPlan, destRowNum, movedValues } = locateMove(before, intent);
  const other = existingDest ? after.find((s) => s.name === existingDest.name) : after.at(-1);
  if (!existingDest) {
    check(
      other &&
        other.name === intent.destinationSheet &&
        after.length === before.length + 1 &&
        hash(other.rows.map((r) => r.values)) === hash([headers, movedValues]),
      "新工作表中的明细与已选对象不一致。"
    );
  } else {
    check(
      other && other.name === existingDest.name && after.length === before.length,
      "目标工作表中的明细与已选对象不一致。"
    );
  }
  const movedRowInDest = requireItem(
    other?.rows.find((r) => r.row === destRowNum),
    "新工作表中的明细与已选对象不一致。"
  );
  const remaining = requireItem(after.find((s) => s.name === sheet.name));
  const totals: NonNullable<LiteFilePlan["workbook"]>["totals"] = [];
  const notes = [
    sheet.name + " 第 " + row.row + " 行 → " + other!.name,
    headers.map((label, i) => label + " " + (movedValues[i] ?? "")).join(" · "),
  ];
  const destSumOverrideKey = (sheetName: string, rowNum: number, colIdx: number) =>
    `${sheetName}#${rowNum}#${colIdx}`;
  const destSumOverrides = new Map(
    (destPlan?.extendedSums ?? []).map((item) => [
      destSumOverrideKey(item.ownerSheet, item.afterRowNum, item.colIdx),
      item,
    ])
  );
  for (const [i, source] of before.entries()) {
    const result = after[i]!;
    const expected: Array<readonly [number, XlsxCellScalar[]]> = [];
    for (const r of source.rows) {
      if (source === sheet && r === row) continue;
      if (existingDest && destPlan?.hasBottomTotalRow && source === existingDest && r.row === destRowNum) {
        expected.push([destRowNum, movedValues] as const);
      }
      const posAfterDestInsert =
        existingDest && destPlan?.hasBottomTotalRow && source === existingDest && r.row >= destRowNum
          ? r.row + 1
          : r.row;
      const position = source === sheet && r.row > row.row ? r.row - 1 : posAfterDestInsert;
      const values = r.values.map((rawVal, cIdx) => {
        let value = rawVal;
        const override = destSumOverrides.get(destSumOverrideKey(source.name, posAfterDestInsert, cIdx));
        if (override) {
          value = override.afterFormula;
        } else if (
          existingDest &&
          destPlan?.hasBottomTotalRow &&
          typeof value === "string" &&
          isFormulaScalar(value)
        ) {
          value = rewriteFormulaReferences(value, source.name, existingDest.name, {
            insertBeforeRow: destRowNum,
            count: 1,
          });
        }
        if (typeof value !== "string" || !isFormulaScalar(value)) return value;
        const next = rewriteFormulaReferences(value, source.name, sheet.name, {
          startRow: row.row,
          count: 1,
        });
        if (value !== next) {
          const total = verifyMovedSum(value, source.name, sheet, row, remaining, movedRowInDest);
          notes.push(source.name + " " + value + " → " + next);
          if (total) {
            notes.push(
              total.label + " 独立求和 " + total.before + " = " + total.remaining + " + " + total.moved
            );
            if (
              totals.length < 8 &&
              total.label.length <= 100 &&
              !totals.some(
                (t) => t.label === total.label && t.before === total.before && t.moved === total.moved
              )
            )
              totals.push(total);
          }
        }
        return next;
      });
      expected.push([position, values] as const);
    }
    if (existingDest && !destPlan?.hasBottomTotalRow && source === existingDest) {
      expected.push([destRowNum, movedValues] as const);
    }
    check(
      result.name === source.name &&
        hash(expected.map(([pos, vals]) => [pos, trimTrailingNulls(vals)])) ===
          hash(result.rows.map((r) => [r.row, trimTrailingNulls(r.values)])),
      "原工作表存在其他变更，明细身份、数量或公式引用不符。"
    );
  }
  if (existingDest && destPlan && destPlan.extendedSums.length > 0) {
    const afterDest = requireItem(after.find((s) => s.name === existingDest.name));
    for (const item of destPlan.extendedSums) {
      const destBefore = sumSheetRange(
        existingDest,
        item.parsed.startRow,
        destPlan.prevLastDetailRow,
        item.parsed.column
      );
      const destAfter = sumSheetRange(afterDest, item.parsed.startRow, destRowNum, item.parsed.column);
      const movedAmt = evaluateRowNumericCell(movedRowInDest, item.parsed.column);
      check(
        Number.isFinite(destBefore) &&
          Math.abs(destBefore + movedAmt - destAfter) <=
            Number.EPSILON * Math.max(1, Math.abs(destBefore), Math.abs(destAfter)) * 8,
        "目标工作表明细合计与修改前不符"
      );
      const label = String(headers[item.parsed.column] ?? item.parsed.colLetters);
      notes.push(`${item.ownerSheet} ${item.beforeFormula} → ${item.afterFormula}`);
      notes.push(`${existingDest.name} ${label} 独立求和 ${destBefore} + ${movedAmt} = ${destAfter}`);
    }
  }
  const cells = headers
    .flatMap((label, index) => {
      const value = movedValues[index];
      return value == null || value === "" || label.length > 100 || String(value).length > 200
        ? []
        : [{ label, value: String(value) }];
    })
    .slice(0, 12);
  return {
    preview: [...new Set(notes)].join("\n"),
    workbook: { source: sheet.name, row: row.row, destination: other!.name, cells, totals },
  };
}

export async function previewMove(raw: Buffer, version: string, intent: Move) {
  const before = await workbookRows(raw, version);
  const { sheet, row, headers, existingDest, destPlan, destRowNum, movedValues } = locateMove(before, intent);
  const workRaw = await materializeSharedFormulas(raw);
  const ops: XlsxEditOp[] =
    existingDest && destPlan
      ? [
          destPlan.hasBottomTotalRow
            ? { op: "insert_rows", sheet: existingDest.name, beforeRow: destRowNum, rows: [movedValues] }
            : { op: "append_rows", sheet: existingDest.name, rows: [movedValues] },
          ...destPlan.extendedSums.map(
            (item): XlsxEditOp => ({
              op: "set_cell",
              sheet: item.ownerSheet,
              cell: indexToColLetters(item.colIdx + 1) + item.afterRowNum,
              formula: item.afterFormula.slice(1),
            })
          ),
          { op: "delete_rows", sheet: sheet.name, startRow: row.row, count: 1 },
        ]
      : [
          { op: "add_sheet", name: intent.destinationSheet, headers, rows: [movedValues] },
          { op: "delete_rows", sheet: sheet.name, startRow: row.row, count: 1 },
        ];
  const { buffer } = await editXlsxBuffer(workRaw, ops);
  const after = await workbookRows(buffer, version);
  return { buffer, ...checkMovedRows(before, after, intent) };
}

const normalizeScalarForCas = (value: XlsxCellScalar | undefined): XlsxCellScalar =>
  value === undefined || value === "" ? null : value;

function locateUpdateCells(sheets: Sheet[], intent: UpdateCells) {
  const sheet = requireItem(
    sheets.find((s) => s.name === intent.sheet && !s.hidden),
    "未找到目标工作表"
  );
  const headers = validHeaderRow(sheet);
  const matches = sheet.rows.filter((r) => r.rowRef === intent.rowRef);
  check(matches.length === 1, "表格内容已变化或同一行有多个匹配，请重新核对。");
  const row = matches[0]!;
  check(sheet.rows[0] !== row, unsupported);
  check(intent.edits.length >= 1 && intent.edits.length <= 16, "单元格修改数量超出核验范围");

  const seenCols = new Set<number>();
  const resolved = intent.edits.map((edit) => {
    const header = edit.columnHeader.trim();
    const colMatches = headers.flatMap((h, idx) => (h.trim() === header ? [idx] : []));
    check(colMatches.length === 1, `未找到唯一的表头列：${edit.columnHeader}`);
    const colIdx = colMatches[0]!;
    check(!seenCols.has(colIdx), `同一列存在重复修改：${edit.columnHeader}`);
    seenCols.add(colIdx);

    const currentVal = row.values[colIdx] ?? null;
    check(!isFormulaScalar(currentVal), "目标单元格为公式列，禁止直接覆盖为固定值");
    check(
      normalizeScalarForCas(currentVal) === normalizeScalarForCas(edit.beforeValue),
      `单元格「${edit.columnHeader}」当前值与预期原值不符，请重新核对。`
    );
    check(!isFormulaScalar(edit.afterValue), "不允许通过数值更新注入公式");
    if (typeof edit.afterValue === "number") check(Number.isFinite(edit.afterValue), "单元格数值无效");
    if (typeof edit.afterValue === "string") {
      check(!edit.afterValue.includes("\0") && edit.afterValue.length <= 2000, "单元格文本超出核验范围");
    }
    check(
      normalizeScalarForCas(currentVal) !== normalizeScalarForCas(edit.afterValue),
      `单元格「${edit.columnHeader}」修改前后无变化`
    );
    return { colIdx, label: headers[colIdx]!, beforeValue: currentVal, afterValue: edit.afterValue };
  });

  return { sheet, row, headers, resolved };
}

export function checkUpdatedCells(before: Sheet[], after: Sheet[], intent: UpdateCells) {
  const { sheet, row, headers, resolved } = locateUpdateCells(before, intent);
  check(after.length === before.length, "工作表数量发生意外变化");

  const editedByCol = new Map(resolved.map((e) => [e.colIdx, e]));
  const maxEditedCol = Math.max(...resolved.map((e) => e.colIdx));

  for (const [i, source] of before.entries()) {
    const result = after[i]!;
    const expected = source.rows.map((r) => {
      if (source === sheet && r === row) {
        const nextVals = [...r.values];
        while (nextVals.length <= maxEditedCol) nextVals.push(null);
        for (const edit of resolved) nextVals[edit.colIdx] = edit.afterValue;
        return [r.row, trimTrailingNulls(nextVals)] as const;
      }
      return [r.row, trimTrailingNulls(r.values)] as const;
    });
    check(
      result.name === source.name &&
        hash(expected) === hash(result.rows.map((r) => [r.row, trimTrailingNulls(r.values)])),
      "工作表存在预期之外的其他单元格变更。"
    );
  }

  const afterSheet = requireItem(after.find((s) => s.name === sheet.name));
  const afterRow = requireItem(afterSheet.rows.find((r) => r.row === row.row));
  const totals: NonNullable<LiteFilePlan["workbook"]>["totals"] = [];
  const notes = [
    `${sheet.name} 第 ${row.row} 行更新 ${resolved.length} 处单元格`,
    resolved.map((e) => `${e.label}: ${e.beforeValue ?? "空"} → ${e.afterValue ?? "空"}`).join(" · "),
  ];

  for (const s of after) {
    for (const r of s.rows) {
      for (const value of r.values) {
        if (typeof value !== "string" || !isFormulaScalar(value)) continue;
        const parsed = parseColumnSum(value, s.name);
        if (!parsed || parsed.targetSheet.toLowerCase() !== sheet.name.toLowerCase()) continue;
        if (row.row < parsed.startRow || row.row > parsed.endRow) continue;
        const totalBefore = sumSheetRange(sheet, parsed.startRow, parsed.endRow, parsed.column);
        const totalAfter = sumSheetRange(afterSheet, parsed.startRow, parsed.endRow, parsed.column);
        const rowDelta =
          evaluateRowNumericCell(afterRow, parsed.column) - evaluateRowNumericCell(row, parsed.column);
        check(
          Math.abs(totalAfter - totalBefore - rowDelta) <=
            Number.EPSILON * Math.max(1, Math.abs(totalBefore), Math.abs(totalAfter)) * 8,
          "明细合计差额与单元格更新不符"
        );
        if (totalBefore !== totalAfter || editedByCol.has(parsed.column)) {
          const label = String(headers[parsed.column] ?? parsed.colLetters);
          const diff = totalAfter - totalBefore;
          notes.push(
            `${label} 独立求和 ${totalBefore} → ${totalAfter}（差额 ${diff >= 0 ? "+" : ""}${diff}）`
          );
          if (
            totals.length < 8 &&
            label.length <= 100 &&
            !totals.some((t) => t.label === label && t.before === totalBefore && t.remaining === totalAfter)
          ) {
            totals.push({
              label,
              before: totalBefore,
              remaining: totalAfter,
              moved: totalBefore - totalAfter,
            });
          }
        }
      }
    }
  }

  const cells = resolved
    .slice(0, 12)
    .map((e) => ({ label: e.label, value: `${e.beforeValue ?? ""} → ${e.afterValue ?? ""}` }));

  return {
    preview: [...new Set(notes)].join("\n"),
    workbook: { source: sheet.name, row: row.row, destination: sheet.name, cells, totals },
  };
}

export async function previewUpdateCells(raw: Buffer, version: string, intent: UpdateCells) {
  const before = await workbookRows(raw, version);
  const { sheet, row, resolved } = locateUpdateCells(before, intent);
  const workRaw = await materializeSharedFormulas(raw);
  const ops: XlsxEditOp[] = resolved.map((edit) => ({
    op: "set_cell",
    sheet: sheet.name,
    cell: indexToColLetters(edit.colIdx + 1) + row.row,
    value: edit.afterValue,
  }));
  const { buffer } = await editXlsxBuffer(workRaw, ops);
  const after = await workbookRows(buffer, version);
  return { buffer, ...checkUpdatedCells(before, after, intent) };
}

function locateAppendDetailRow(sheets: Sheet[], intent: AppendDetailRow) {
  const sheet = requireItem(
    sheets.find((s) => s.name === intent.sheet && !s.hidden),
    "未找到目标工作表"
  );
  const headers = validHeaderRow(sheet);
  check(
    intent.values.length >= 1 &&
      intent.values.length <= headers.length &&
      intent.values.some((v) => v !== null && v !== "") &&
      !intent.values.some(isFormulaScalar),
    "追加明细行长度与表头不符或含不支持的公式"
  );
  for (const val of intent.values) {
    if (typeof val === "number") check(Number.isFinite(val), "追加明细行含无效数值");
    if (typeof val === "string") check(!val.includes("\0") && val.length <= 2000, "追加明细行文本超出范围");
  }

  const plan = planAppendIntoSheet(sheets, sheet);
  return {
    sheet,
    headers,
    ...plan,
    appendedValues: [...intent.values],
  };
}

export function checkAppendedRow(before: Sheet[], after: Sheet[], intent: AppendDetailRow) {
  const {
    sheet,
    headers,
    hasBottomTotalRow,
    prevLastDetailRow,
    appendedRowNum,
    appendedValues,
    extendedSums,
  } = locateAppendDetailRow(before, intent);
  check(after.length === before.length, "工作表数量发生意外变化");

  const sumOverrideKey = (sheetName: string, rowNum: number, colIdx: number) =>
    `${sheetName}#${rowNum}#${colIdx}`;
  const sumOverrides = new Map(
    extendedSums.map((item) => [sumOverrideKey(item.ownerSheet, item.afterRowNum, item.colIdx), item])
  );

  for (const [i, source] of before.entries()) {
    const result = after[i]!;
    const expected: Array<readonly [number, XlsxCellScalar[]]> = [];
    for (const r of source.rows) {
      if (hasBottomTotalRow && source === sheet && r.row === appendedRowNum) {
        expected.push([appendedRowNum, trimTrailingNulls(appendedValues)] as const);
      }
      const nextPos = hasBottomTotalRow && source === sheet && r.row >= appendedRowNum ? r.row + 1 : r.row;
      const nextVals = r.values.map((val, cIdx) => {
        const override = sumOverrides.get(sumOverrideKey(source.name, nextPos, cIdx));
        if (override) return override.afterFormula;
        if (hasBottomTotalRow && typeof val === "string" && isFormulaScalar(val)) {
          return rewriteFormulaReferences(val, source.name, sheet.name, {
            insertBeforeRow: appendedRowNum,
            count: 1,
          });
        }
        return val;
      });
      expected.push([nextPos, trimTrailingNulls(nextVals)] as const);
    }
    if (!hasBottomTotalRow && source === sheet) {
      expected.push([appendedRowNum, trimTrailingNulls(appendedValues)] as const);
    }
    check(
      result.name === source.name &&
        hash(expected) === hash(result.rows.map((r) => [r.row, trimTrailingNulls(r.values)])),
      "追加明细行后工作表结构或公式与预期不符。"
    );
  }

  const afterSheet = requireItem(after.find((s) => s.name === sheet.name));
  const afterAppendedRow = requireItem(afterSheet.rows.find((r) => r.row === appendedRowNum));
  const totals: NonNullable<LiteFilePlan["workbook"]>["totals"] = [];
  const notes = [
    `${sheet.name} 第 ${appendedRowNum} 行追加明细`,
    headers.map((label, idx) => `${label} ${appendedValues[idx] ?? ""}`).join(" · "),
  ];

  for (const item of extendedSums) {
    const totalBefore = sumSheetRange(sheet, item.parsed.startRow, prevLastDetailRow, item.parsed.column);
    const totalAfter = sumSheetRange(afterSheet, item.parsed.startRow, appendedRowNum, item.parsed.column);
    const added = evaluateRowNumericCell(afterAppendedRow, item.parsed.column);
    check(
      Math.abs(totalBefore + added - totalAfter) <=
        Number.EPSILON * Math.max(1, Math.abs(totalBefore), Math.abs(totalAfter)) * 8,
      "追加行后的独立合计与预期不符"
    );
    const label = String(headers[item.parsed.column] ?? item.parsed.colLetters);
    notes.push(`${item.ownerSheet} ${item.beforeFormula} → ${item.afterFormula}`);
    notes.push(`${label} 独立求和 ${totalBefore} + ${added} = ${totalAfter}`);
    if (
      totals.length < 8 &&
      label.length <= 100 &&
      !totals.some((t) => t.label === label && t.before === totalBefore && t.remaining === totalAfter)
    ) {
      totals.push({
        label,
        before: totalBefore,
        remaining: totalAfter,
        moved: totalBefore - totalAfter,
      });
    }
  }

  const cells = headers
    .flatMap((label, idx) => {
      const val = appendedValues[idx];
      return val == null || val === "" || label.length > 100 || String(val).length > 200
        ? []
        : [{ label, value: String(val) }];
    })
    .slice(0, 12);

  return {
    preview: [...new Set(notes)].join("\n"),
    workbook: { source: sheet.name, row: appendedRowNum, destination: sheet.name, cells, totals },
  };
}

export async function previewAppendDetailRow(raw: Buffer, version: string, intent: AppendDetailRow) {
  const before = await workbookRows(raw, version);
  const { sheet, hasBottomTotalRow, appendedRowNum, appendedValues, extendedSums } = locateAppendDetailRow(
    before,
    intent
  );
  const workRaw = await materializeSharedFormulas(raw);
  const ops: XlsxEditOp[] = [
    hasBottomTotalRow
      ? { op: "insert_rows", sheet: sheet.name, beforeRow: appendedRowNum, rows: [appendedValues] }
      : { op: "append_rows", sheet: sheet.name, rows: [appendedValues] },
    ...extendedSums.map(
      (item): XlsxEditOp => ({
        op: "set_cell",
        sheet: item.ownerSheet,
        cell: indexToColLetters(item.colIdx + 1) + item.afterRowNum,
        formula: item.afterFormula.slice(1),
      })
    ),
  ];
  const { buffer } = await editXlsxBuffer(workRaw, ops);
  const after = await workbookRows(buffer, version);
  return { buffer, ...checkAppendedRow(before, after, intent) };
}
