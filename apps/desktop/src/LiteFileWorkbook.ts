import { check, hash, key, requireItem } from "../../../packages/context-loom/src/core/Contracts.js";
import type { LiteFilePlan } from "@veloom/shared/LoomLite.js";
import { editXlsxBuffer, type XlsxCellScalar } from "@veloom/shared/OfficeInPlaceEditor.js";
import { children, elements, OfficeWorkbookPackage } from "@veloom/shared/OfficeWorkbookPackage.js";
import { rewriteFormulaReferences } from "@veloom/shared/OfficeFormulaReferences.js";
import { address } from "@veloom/shared/OfficeWorksheetCells.js";

type Row = { rowRef: string; row: number; values: XlsxCellScalar[] };
type Sheet = { name: string; rows: Row[] };
const text = (node: Element) =>
  elements(node, "t")
    .filter((t) => (t.parentNode as Element)?.localName !== "rPh")
    .map((t) => t.textContent)
    .join("");
const unsupported = "工作簿中有无法完整核对的单元格，请在原表中核对。";
const isFormula = (value: XlsxCellScalar) => typeof value === "string" && value.startsWith("=");

function literal(c: Element, strings: string[]): XlsxCellScalar {
  const formula = children(c, "f")[0];
  if (formula) {
    check(!formula.getAttribute("t") && formula.textContent, unsupported);
    return "=" + formula.textContent;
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
export async function workbookRows(raw: Buffer, version: string): Promise<Sheet[]> {
  const book = await OfficeWorkbookPackage.load(raw);
  const strings = book.zip.file("xl/sharedStrings.xml")
    ? elements(await book.xml("xl/sharedStrings.xml"), "si").map(text)
    : [];
  const sheets: Sheet[] = [];
  let cells = 0;
  for (const sheet of book.sheets) {
    check((sheet.entry.getAttribute("state") || "visible") === "visible", unsupported);
    const root = await book.xml(sheet.path);
    const visible = (n: Element) => !["1", "true"].includes(n.getAttribute("hidden") || "");
    check(elements(root, "col").every(visible), unsupported);
    const rows: Row[] = [];
    for (const current of elements(root, "row")) {
      const values: XlsxCellScalar[] = [];
      const row = Number(current.getAttribute("r"));
      check(visible(current) && Number.isSafeInteger(row) && row > (rows.at(-1)?.row ?? 0), unsupported);
      for (const cell of children(current, "c")) {
        const point = address(cell.getAttribute("r") || "");
        check(
          point.row === row && point.column > values.length && point.column <= 256 && ++cells <= 32000,
          unsupported
        );
        while (values.length < point.column - 1) values.push(null);
        const value = literal(cell, strings);
        check(children(cell, "f").length > 0 || !isFormula(value), unsupported);
        values.push(value);
      }
      rows.push({ row, values, rowRef: "r" + key(version, sheet.name, values).slice(0, 12) });
    }
    sheets.push({ name: sheet.name, rows });
  }
  return sheets;
}

type Move = Extract<LiteFilePlan["intent"], { op: "move_detail" }>;

function locate(sheets: Sheet[], intent: Move) {
  const matches = sheets.flatMap((sheet) =>
    sheet.rows.filter((r) => r.rowRef === intent.rowRef).map((row) => ({ sheet, row }))
  );
  check(matches.length === 1, "采购明细已变化或同一行有多个匹配，请重新核对。");
  const { sheet, row } = matches[0];
  const headers = sheet.rows[0]?.values;
  check(
    sheet.rows[0] !== row &&
      headers?.length &&
      headers.every((v): v is string => typeof v === "string" && !isFormula(v)) &&
      row.values.length <= headers.length &&
      row.values.some((v) => v !== null) &&
      !row.values.some(isFormula),
    unsupported
  );
  check(
    intent.destinationSheet.trim() &&
      intent.destinationSheet.length <= 31 &&
      !sheets.some((s) => s.name === intent.destinationSheet),
    "目标工作表已存在或名称无效"
  );
  return { sheet, row, headers };
}

// Independently sum only directly verifiable numeric column ranges. This does not
// evaluate Excel formulas or trust cached formula results.
function verifySum(
  formula: string,
  owner: string,
  source: Sheet,
  selected: Row,
  remaining: Sheet,
  other: Sheet
) {
  const match = /^=SUM\((?:(?:'((?:[^']|'')+)'|([^!]+))!)?\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)\)$/i.exec(
    formula
  );
  if (
    !match ||
    (match[1]?.replaceAll("''", "'") ?? match[2] ?? owner) !== source.name ||
    match[3] !== match[5]
  )
    return;
  const start = Number(match[4]),
    end = Number(match[6]),
    column = address(match[3] + match[4]).column - 1;
  if (selected.row < start || selected.row > end) return;
  const amount = (row: Row) => {
    const value = row.values[column];
    check(typeof value === "number" && Number.isFinite(value), unsupported);
    return value;
  };
  const sum = (s: Sheet, until: number) =>
    s.rows.filter((r) => r.row >= start && r.row <= until).reduce((a, b) => a + amount(b), 0);
  const total = sum(source, end);
  const current = sum(remaining, end - 1);
  const moved = amount(other.rows[1]);
  check(
    Number.isFinite(total) &&
      Math.abs(current + moved - total) <= Number.EPSILON * Math.max(1, Math.abs(total)) * 4,
    "明细合计与修改前不符"
  );
  return {
    label: String(source.rows[0].values[column] ?? match[3]),
    before: total,
    remaining: current,
    moved,
  };
}

export function checkMovedRows(before: Sheet[], after: Sheet[], intent: Move) {
  const { sheet, row, headers } = locate(before, intent);
  const other = after.at(-1);
  check(
    other &&
      other.name === intent.destinationSheet &&
      after.length === before.length + 1 &&
      hash(other.rows.map((r) => r.values)) === hash([headers, row.values]),
    "新工作表中的明细与已选对象不一致。"
  );
  const remaining = requireItem(after.find((s) => s.name === sheet.name));
  const totals: NonNullable<LiteFilePlan["workbook"]>["totals"] = [];
  const notes = [
    sheet.name + " 第 " + row.row + " 行 → " + other.name,
    headers.map((label, i) => label + " " + (row.values[i] ?? "")).join(" · "),
  ];
  for (const [i, source] of before.entries()) {
    const result = after[i];
    const expected = source.rows
      .filter((r) => r !== row)
      .map((r) => {
        const position = source === sheet && r.row > row.row ? r.row - 1 : r.row;
        const values = r.values.map((value) => {
          if (typeof value !== "string" || !isFormula(value)) return value;
          const next = rewriteFormulaReferences(value, source.name, sheet.name, {
            startRow: row.row,
            count: 1,
          });
          if (value !== next) {
            const total = verifySum(value, source.name, sheet, row, remaining, other);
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
        return [position, values];
      });
    check(
      result.name === source.name && hash(expected) === hash(result.rows.map((r) => [r.row, r.values])),
      "原工作表存在其他变更，明细身份、数量或公式引用不符。"
    );
  }
  const cells = headers
    .flatMap((label, index) => {
      const value = row.values[index];
      return value == null || value === "" || label.length > 100 || String(value).length > 200
        ? []
        : [{ label, value: String(value) }];
    })
    .slice(0, 12);
  return {
    preview: [...new Set(notes)].join("\n"),
    workbook: { source: sheet.name, row: row.row, destination: other.name, cells, totals },
  };
}

export async function previewMove(raw: Buffer, version: string, intent: Move) {
  const before = await workbookRows(raw, version);
  const { sheet, row, headers } = locate(before, intent);
  const { buffer } = await editXlsxBuffer(raw, [
    { op: "add_sheet", name: intent.destinationSheet, headers, rows: [row.values] },
    { op: "delete_rows", sheet: sheet.name, startRow: row.row, count: 1 },
  ]);
  const after = await workbookRows(buffer, version);
  return { buffer, ...checkMovedRows(before, after, intent) };
}
