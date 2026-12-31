import { posix } from "node:path";
import { indexToColLetters } from "@veloom/shared/OfficeFormulaReferences.js";
import {
  children,
  elements,
  type OfficeWorkbookPackage,
  type SheetPart,
} from "@veloom/shared/OfficeWorkbookPackage.js";
import { address } from "@veloom/shared/OfficeWorksheetCells.js";
import { normalizeOfficePartPath } from "@veloom/shared/OfficeXmlHelpers.js";
import type { ChartRange } from "./OfficeSnapshotChartData.js";
import { attr, child, descendants, formatNumber, formatText } from "./OfficeSnapshotFormats.js";
import { type SheetCell, sheetStyles } from "./OfficeSnapshotSheetStyles.js";

export async function relations(book: OfficeWorkbookPackage, owner: string) {
  const path = posix.join(posix.dirname(owner), "_rels", posix.basename(owner) + ".rels");
  if (!book.zip.file(path)) return [];
  return children(await book.xml(path), "Relationship")
    .filter((r) => attr(r, "TargetMode") !== "External")
    .map((r) => ({
      type: attr(r, "Type").split("/").at(-1),
      id: attr(r, "Id"),
      path: normalizeOfficePartPath(attr(r, "Target"), posix.dirname(owner)),
    }));
}

export function splitReference(raw: string) {
  const bang = raw.lastIndexOf("!");
  return {
    sheet: bang >= 0 ? raw.slice(0, bang).replace(/^'|'$/g, "").replaceAll("''", "'") : undefined,
    range: raw.slice(bang + 1),
  };
}
export function region(raw: string) {
  const bounds = raw.split(":");
  if (bounds.length > 2) throw new Error("无效的区域 " + raw);
  const first = address(bounds[0]),
    last = address(bounds.at(-1)!);
  return {
    left: Math.min(first.column, last.column),
    right: Math.max(first.column, last.column),
    top: Math.min(first.row, last.row),
    bottom: Math.max(first.row, last.row),
  };
}
export type Region = ReturnType<typeof region>;
export function coordinate(row: number, col: number) {
  return indexToColLetters(col) + row;
}

// Keep positions sparse, including areas far from A1 and sheets with hidden rows.
function dimension(standard: number, custom: Map<number, number>) {
  const indices = [...custom.keys()].sort((a, b) => a - b);
  let delta = 0;
  const offsets = indices.map((i) => {
    delta += custom.get(i)! - standard;
    return delta;
  });
  const start = (i: number) => {
    let lo = 0,
      hi = indices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (indices[mid] < i) lo = mid + 1;
      else hi = mid;
    }
    return standard * (i - 1) + (offsets[lo - 1] ?? 0);
  };
  return { start, size: (i: number) => custom.get(i) ?? standard, standard, indices };
}
const enabled = (e: Element | undefined, key: string) => ["true", "1"].includes(attr(e, key));
async function readSheet(
  book: OfficeWorkbookPackage,
  part: SheetPart,
  styles: ReturnType<typeof sheetStyles>,
  signal?: AbortSignal
) {
  const root = await book.xml(part.path);
  const defaults = child(root, "sheetFormatPr");
  const widths = new Map<number, number>(),
    heights = new Map<number, number>();
  const colStyles = new Map<number, number>();
  const defaultWidth = Number(attr(defaults, "defaultColWidth"));
  const standardWidth = defaultWidth ? Math.round(defaultWidth * 7) : 64;
  const standardHeight = Math.round((Number(attr(defaults, "defaultRowHeight", "15")) * 4) / 3);
  for (const col of elements(root, "col")) {
    const w = enabled(col, "hidden")
      ? 0
      : attr(col, "width")
        ? Math.round(Number(attr(col, "width")) * 7)
        : standardWidth;
    for (let i = Number(attr(col, "min")); i <= Math.min(16384, Number(attr(col, "max"))); i++) {
      widths.set(i, w);
      if (attr(col, "style")) colStyles.set(i, Number(attr(col, "style")));
    }
  }
  const cells = new Map<string, SheetCell>();
  let lastRow = 1,
    lastColumn = 1,
    number = 0;
  const data = child(root, "sheetData");
  for (const row of data ? children(data, "row") : []) {
    signal?.throwIfAborted();
    number = Number(attr(row, "r", String(number + 1)));
    if (enabled(row, "hidden") || attr(row, "ht") || enabled(defaults, "zeroHeight"))
      heights.set(
        number,
        enabled(row, "hidden")
          ? 0
          : attr(row, "ht")
            ? Math.round((Number(attr(row, "ht")) * 4) / 3)
            : standardHeight
      );
    let column = 0;
    for (const c of children(row, "c")) {
      const ref = attr(c, "r") || coordinate(number, column + 1);
      column = address(ref).column;
      lastColumn = Math.max(lastColumn, column);
      lastRow = Math.max(lastRow, number);
      const style = styles.get(Number(attr(c, "s") || attr(row, "s") || colStyles.get(column) || 0));
      const type = attr(c, "t");
      const value = child(c, "v")?.textContent ?? "";
      let raw: string | number | null = value || null;
      if (type === "s") raw = (await book.sharedString(Number(value))) ?? null;
      else if (type === "inlineStr")
        raw = descendants(child(c, "is"), "t")
          .map((t) => t.textContent)
          .join("");
      else if (type === "b") raw = value === "1" ? "TRUE" : "FALSE";
      else if (!type || type === "n") {
        if (value !== "" && Number.isFinite(Number(value))) raw = Number(value);
      } else if (type === "d" && Number.isFinite(Date.parse(value)))
        raw = Date.parse(value) / 86400000 + (styles.date1904 ? 24107 : 25569);
      const display =
        typeof raw === "number"
          ? formatNumber(raw, style.format, styles.date1904)
          : raw !== null && (type === "s" || type === "str" || type === "inlineStr")
            ? formatText(raw, style.format)
            : (raw ?? "");
      const missingResult = !!child(c, "f") && !value && type !== "str";
      cells.set(ref, { row: number, column, ref, style, raw, display, missingResult });
    }
  }
  const unsupportedConditions = applyConditions(root, cells, styles);
  const merges = elements(root, "mergeCell").map((m) => region(attr(m, "ref")));
  for (const m of merges) {
    lastRow = Math.max(lastRow, m.bottom);
    lastColumn = Math.max(lastColumn, m.right);
  }
  return {
    root,
    part,
    cells,
    merges,
    unsupportedConditions,
    lastColumn,
    lastRow,
    columns: dimension(standardWidth, widths),
    rows: dimension(enabled(defaults, "zeroHeight") ? 0 : standardHeight, heights),
  };
}
// Apply stored numeric comparisons only. Formula-driven formatting requires a calculation engine.
function applyConditions(
  root: Element,
  cells: Map<string, SheetCell>,
  styles: ReturnType<typeof sheetStyles>
) {
  let unsupported = false;
  for (const block of elements(root, "conditionalFormatting")) {
    const regions = attr(block, "sqref").trim().split(/\s+/).map(region);
    const rules = children(block, "cfRule").sort(
      (a, b) => Number(attr(b, "priority")) - Number(attr(a, "priority"))
    );
    for (const rule of rules) {
      const format = styles.differential[Number(attr(rule, "dxfId", "-1"))];
      const [a, b] = children(rule, "formula").map((n) => Number(n.textContent));
      const op = attr(rule, "operator");
      const tests: Record<string, (n: number) => boolean> = {
        equal: (n) => n === a,
        notEqual: (n) => n !== a,
        greaterThan: (n) => n > a,
        lessThan: (n) => n < a,
        greaterThanOrEqual: (n) => n >= a,
        lessThanOrEqual: (n) => n <= a,
        between: (n) => n >= a && n <= b,
        notBetween: (n) => n < a || n > b,
      };
      if (
        attr(rule, "type") !== "cellIs" ||
        !format ||
        !Object.keys(format).length ||
        !Object.hasOwn(tests, op) ||
        !Number.isFinite(a) ||
        (/between/i.test(op) && !Number.isFinite(b))
      ) {
        unsupported = true;
        continue;
      }
      for (const cell of cells.values()) {
        if (typeof cell.raw !== "number" || !tests[op](cell.raw)) continue;
        if (
          regions.some(
            (r) =>
              r.top <= cell.row && cell.row <= r.bottom && r.left <= cell.column && cell.column <= r.right
          )
        )
          cell.style = { ...cell.style, ...format };
      }
    }
  }
  return unsupported;
}
export type SnapshotSheet = Awaited<ReturnType<typeof readSheet>>;

export async function sheetContext(book: OfficeWorkbookPackage, signal?: AbortSignal) {
  const root = await book.xml(book.path);
  const rels = await relations(book, book.path);
  const stylePart = rels.find((r) => r.type === "styles");
  const themePart = rels.find((r) => r.type === "theme");
  const styles = sheetStyles(
    stylePart && (await book.xml(stylePart.path)),
    themePart && (await book.xml(themePart.path)),
    enabled(child(root, "workbookPr"), "date1904")
  );
  const parts: SheetPart[] = [];
  for (const entry of elements(root, "sheet"))
    parts.push({ entry, path: await book.relatedPart(book.path, entry), name: attr(entry, "name") });
  const sheets = new Map<string, SnapshotSheet>();
  const load = async (part: SheetPart) => {
    signal?.throwIfAborted();
    const cached = sheets.get(part.path);
    if (cached) return cached;
    const sheet = await readSheet(book, part, styles, signal);
    sheets.set(part.path, sheet);
    return sheet;
  };
  const names = elements(root, "definedName");
  const findSheet = (key?: string) =>
    key ? parts.find((p) => p.name.toLowerCase() === key.toLowerCase()) : undefined;
  async function resolve(raw: string, owner?: SheetPart) {
    let { sheet, range } = splitReference(raw.replace(/^=/, ""));
    const part = sheet ? findSheet(sheet) : owner;
    // Workbook or sheet-local names that resolve to a range, without evaluating formulas.
    const candidates = names.filter((n) => attr(n, "name").toLowerCase() === range.toLowerCase());
    const scope = String(parts.findIndex((p) => p.path === part?.path));
    const defined =
      candidates.find((n) => attr(n, "localSheetId") === scope) ??
      candidates.find((n) => !attr(n, "localSheetId"));
    if (defined?.textContent) ({ sheet, range } = splitReference(defined.textContent));
    let target = sheet ? findSheet(sheet) : part;
    if (!target) return;
    let area: Region | undefined;
    // Structured references follow the table's actual data bounds, excluding headers and totals.
    const structured = /^([^[\]]+)\[(?:\[#Data\],\[([^\]]+)\]|([^[\]]+))\]$/i.exec(range);
    if (structured) {
      for (const source of sheet ? [target] : book.sheets) {
        const tables = (await relations(book, source.path)).filter((r) => r.type === "table");
        for (const item of tables) {
          const table = await book.xml(item.path);
          if (attr(table, "displayName").toLowerCase() !== structured[1].toLowerCase()) continue;
          const col = elements(table, "tableColumn").findIndex(
            (c) => attr(c, "name").toLowerCase() === (structured[2] ?? structured[3]).toLowerCase()
          );
          if (col < 0) return;
          const bounds = region(attr(table, "ref"));
          const top = bounds.top + Number(attr(table, "headerRowCount", "1"));
          const bottom = bounds.bottom - Number(attr(table, "totalsRowCount"));
          area = { top, bottom, left: bounds.left + col, right: bounds.left + col };
          target = source;
          break;
        }
        if (area) break;
      }
      if (!area) return;
    } else area = region(range);
    const data = await load(target);
    if (area.left !== area.right && area.top !== area.bottom) return;
    const result: ChartRange = { values: [], labels: [], hidden: new Set<number>() };
    for (let row = area.top; row <= area.bottom; row++)
      for (let column = area.left; column <= area.right; column++) {
        const cell = data.cells.get(coordinate(row, column));
        if (cell?.missingResult) return;
        if (!data.rows.size(row) || !data.columns.size(column)) result.hidden!.add(result.values.length);
        result.values.push(cell?.raw ?? null);
        result.labels!.push(cell?.display ?? "");
        if (cell) result.format ??= cell.style.format;
      }
    return result;
  }
  const ranges = async (chartRoot: Element, owner?: SheetPart) => {
    const map = new Map<string, ChartRange>();
    const refs = new Set(
      descendants(chartRoot, "f")
        .map((f) => f.textContent?.trim())
        .filter(Boolean)
    );
    for (const ref of refs) {
      if (!ref) continue;
      signal?.throwIfAborted();
      try {
        const range = await resolve(ref, owner);
        if (range) map.set(ref, range);
      } catch {
        signal?.throwIfAborted();
      } // Unresolved or external references use the chart cache with a warning.
    }
    return map;
  };
  return { load, ranges, parts, styles, findSheet };
}

export async function chartRanges(
  book: OfficeWorkbookPackage,
  chartRoot: Element
): Promise<Map<string, ChartRange>> {
  return (await sheetContext(book)).ranges(chartRoot, book.sheets[0]);
}
