import { XMLSerializer } from "@xmldom/xmldom";
import type { XlsxCellScalar } from "./OfficeInPlaceEditor.js";
import {
  append,
  children,
  element,
  elements,
  type OfficeWorkbookPackage,
  remove,
} from "./OfficeWorkbookPackage.js";

export function address(ref: string): { column: number; row: number } {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d*)$/i.exec(ref);
  if (match) {
    const column = [...match[1].toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
    const row = Number(match[2]);
    if (column <= 16384 && row <= 1048576) return { column, row };
  }
  throw new Error(`无效的单元格坐标：${ref}（示例：B5、AA12）`);
}

function letters(n: number): string {
  let result = "";
  for (; n > 0; n = Math.floor((n - 1) / 26)) result = String.fromCharCode(65 + ((n - 1) % 26)) + result;
  return result;
}

export class WorksheetCells {
  private readonly data: Element;
  private readonly byRow = new Map<number, Element>();
  private readonly byColumn = new WeakMap<Element, Map<number, Element>>();
  private readonly merges: Array<Array<ReturnType<typeof address>>>;
  lastRow = 0;
  private minColumn = Infinity;
  private minRow = Infinity;
  private maxColumn = 0;
  private maxRow = 0;
  constructor(
    private readonly root: Element,
    private readonly changedCells?: Set<Element>
  ) {
    const mergeList = children(root, "mergeCells")[0];
    this.merges = mergeList
      ? children(mergeList, "mergeCell")
          .map((m) => m.getAttribute("ref"))
          .filter((r): r is string => Boolean(r))
          .map((r) => r.split(":").map(address))
      : [];
    this.data = children(root, "sheetData")[0];
    if (!this.data) throw new Error("Excel 工作表缺少 sheetData");
    let last = 0;
    for (const item of children(this.data, "row")) {
      const number = Number(item.getAttribute("r") || last + 1);
      if (!item.getAttribute("r")) item.setAttribute("r", String(number));
      this.byRow.set(number, item);
      last = number;
      this.lastRow = Math.max(this.lastRow, number);
    }
    const ref = children(root, "dimension")[0]?.getAttribute("ref");
    if (ref) {
      const parts = ref.split(":").map(address);
      this.extend(parts[0].row, parts[0].column);
      this.extend(parts.at(-1)!.row, parts.at(-1)!.column);
    }
  }

  private extend(row: number, column: number): void {
    this.minRow = Math.min(this.minRow, row);
    this.maxRow = Math.max(this.maxRow, row);
    this.minColumn = Math.min(this.minColumn, column);
    this.maxColumn = Math.max(this.maxColumn, column);
  }

  updateDimension(): void {
    const dimension = children(this.root, "dimension")[0];
    if (!dimension || !this.maxRow) return;
    const first = letters(this.minColumn) + this.minRow;
    const last = letters(this.maxColumn) + this.maxRow;
    dimension.setAttribute("ref", first === last ? first : first + ":" + last);
  }

  row(number: number): Element {
    if (number < 1 || number > 1048576) throw new Error("行号超出 Excel 工作表范围");
    let row = this.byRow.get(number);
    if (!row) {
      row = element(this.data, "row");
      row.setAttribute("r", String(number));
      const next =
        number > this.lastRow
          ? null
          : children(this.data, "row").find((r) => Number(r.getAttribute("r")) > number);
      this.data.insertBefore(row, next ?? null);
      this.byRow.set(number, row);
      this.lastRow = Math.max(this.lastRow, number);
    }
    return row;
  }

  cell(row: Element, column: number): Element {
    if (column > 16384) throw new Error("列号超出 Excel 工作表范围");
    const number = Number(row.getAttribute("r"));
    const ref = letters(column) + number;
    let cells = this.byColumn.get(row);
    if (!cells) {
      cells = new Map();
      let runningCol = 0;
      for (const c of children(row, "c")) {
        const attr = c.getAttribute("r");
        const col = attr ? address(attr).column : runningCol + 1;
        runningCol = col;
        if (!attr) c.setAttribute("r", letters(col) + number);
        cells.set(col, c);
      }
      this.byColumn.set(row, cells);
    }
    let cell = cells.get(column);
    if (!cell) {
      cell = element(row, "c");
      cell.setAttribute("r", ref);
      const last = row.lastChild as Element | null;
      const lastAttr = last?.localName === "c" ? last.getAttribute("r") : null;
      if (!last || (lastAttr && address(lastAttr).column < column)) {
        row.appendChild(cell);
      } else {
        const next = children(row).find((c) => {
          if (c.localName !== "c") return true;
          const attr = c.getAttribute("r");
          return attr ? address(attr).column > column : false;
        });
        row.insertBefore(cell, next ?? null);
      }
      cells.set(column, cell);
      row.removeAttribute("spans");
    }
    this.extend(number, column);
    return cell;
  }

  private findMergeContaining(
    rowNum: number,
    colNum: number
  ): { start: ReturnType<typeof address>; end: ReturnType<typeof address> } | null {
    for (const [start, end] of this.merges) {
      if (end && rowNum >= start.row && rowNum <= end.row && colNum >= start.column && colNum <= end.column) {
        return { start, end };
      }
    }
    return null;
  }

  private resolveTargetPoint(ref: string): { row: number; column: number } {
    const point = address(ref);
    const merge = this.findMergeContaining(point.row, point.column);
    return merge ? merge.start : point;
  }

  private target(ref: string) {
    const point = this.resolveTargetPoint(ref);
    return this.cell(this.row(point.row), point.column);
  }

  private findCell(ref: string): { cell: Element | null; ref: string } {
    const point = this.resolveTargetPoint(ref);
    const resolvedRef = letters(point.column) + point.row;
    const row = this.byRow.get(point.row);
    if (!row) return { cell: null, ref: resolvedRef };
    const cached = this.byColumn.get(row);
    if (cached) return { cell: cached.get(point.column) ?? null, ref: resolvedRef };
    let runningCol = 0;
    for (const c of children(row, "c")) {
      const attr = c.getAttribute("r");
      const col = attr ? address(attr).column : runningCol + 1;
      runningCol = col;
      if (col === point.column) return { cell: c, ref: attr || resolvedRef };
    }
    return { cell: null, ref: resolvedRef };
  }

  async sampleRows(rows: XlsxCellScalar[][], start: number, book: OfficeWorkbookPackage) {
    const result = [];
    for (const [r, values] of rows.entries()) {
      for (const [c] of values.entries()) {
        if (result.length >= 12) return result;
        result.push(await this.inspectCell(letters(c + 1) + (start + r), book));
      }
    }
    return result;
  }

  async inspectCell(ref: string, book: OfficeWorkbookPackage) {
    const { cell, ref: resolvedRef } = this.findCell(ref);
    if (!cell) {
      return { cell: resolvedRef, value: null, type: "blank" };
    }
    const formula = children(cell, "f")[0];
    const formulaText = formula?.textContent?.trim() ?? "";
    const raw = children(cell, "v")[0]?.textContent;
    const type = cell.getAttribute("t");
    if (formula) {
      if (formulaText) {
        return { cell: cell.getAttribute("r") || resolvedRef, value: "=" + formulaText, type: "formula" };
      }
      const cachedNum = raw != null && raw !== "" ? Number(raw) : NaN;
      const cachedValue =
        raw == null || raw === ""
          ? "=(共享公式)"
          : type === "b"
            ? raw === "1"
            : type === "s"
              ? ((await book.sharedString(Number(raw))) ?? raw)
              : Number.isFinite(cachedNum) && (type === "n" || !type)
                ? cachedNum
                : raw;
      return { cell: cell.getAttribute("r") || resolvedRef, value: cachedValue, type: "formula" };
    }
    let value: string | number | boolean | null = null;
    if (type === "s") {
      value = raw != null && raw !== "" ? ((await book.sharedString(Number(raw))) ?? null) : null;
    } else if (type === "inlineStr") {
      const inline = children(cell, "is")[0];
      value = inline ? extractInlineStrText(inline) : null;
    } else if (type === "b") {
      value = raw == null || raw === "" ? null : raw === "1";
    } else if (raw == null || raw === "") {
      value = null;
    } else if (type === "n" || !type) {
      const num = Number(raw);
      value = Number.isFinite(num) ? num : raw;
    } else {
      value = raw;
    }
    return {
      cell: cell.getAttribute("r") || resolvedRef,
      value,
      type: value == null ? "blank" : typeof value,
    };
  }

  setCell(ref: string, value?: XlsxCellScalar, formula?: string) {
    const cell = this.target(ref);
    const previous = children(cell, "f")[0];
    if (
      previous?.getAttribute("t") === "shared" &&
      previous.hasAttribute("ref") &&
      elements(this.root, "f").some(
        (f) =>
          f !== previous &&
          f.getAttribute("t") === "shared" &&
          f.getAttribute("si") === previous.getAttribute("si")
      )
    ) {
      throw new Error("该单元格是共享公式的起点，无法单独替换");
    }
    assign(cell, value, formula);
    return cell;
  }

  setHeader(row: Element, column: number, text: string, style: string): void {
    const cell = this.cell(row, column);
    assign(cell, text, undefined, true);
    cell.setAttribute("s", style);
  }

  async writeRowsAt(startRow: number, rows: XlsxCellScalar[][], styles: WorkbookStyles): Promise<void> {
    const template = this.byRow.get(startRow - 1) ?? this.byRow.get(startRow + rows.length);
    const templateStyles = new Map<number, string>();
    if (template) {
      let colCursor = 0;
      for (const c of children(template, "c")) {
        const attr = c.getAttribute("r");
        const col = attr ? address(attr).column : colCursor + 1;
        colCursor = col;
        templateStyles.set(col, c.getAttribute("s") || template.getAttribute("s") || "0");
      }
    }
    for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
      const values = rows[rIdx] ?? [];
      const rowNum = startRow + rIdx;
      const row = this.row(rowNum);
      for (const [index, value] of values.entries()) {
        const colNum = index + 1;
        const merge = this.findMergeContaining(rowNum, colNum);
        const isMergedSlave = Boolean(merge && (merge.start.row !== rowNum || merge.start.column !== colNum));
        if (isMergedSlave && merge) {
          if (value !== null && value !== undefined && value !== "") {
            const cellRef = letters(colNum) + rowNum;
            const rangeRef = `${letters(merge.start.column)}${merge.start.row}:${letters(merge.end.column)}${merge.end.row}`;
            throw new Error(
              `单元格 ${cellRef} 属于合并区域 ${rangeRef} 的从属格，不能直接写入值（请留空该格或通过 set_cell 修改主格）`
            );
          }
          const source = templateStyles.get(colNum);
          if (source && source !== "0") {
            const style = await styles.inherit(source);
            if (style !== "0") this.cell(row, colNum).setAttribute("s", style);
          }
          continue;
        }
        const cell = this.cell(row, colNum);
        assign(cell, value);
        this.changedCells?.add(cell);
        const source = templateStyles.get(colNum);
        if (source && source !== "0") {
          const style = await styles.inherit(source);
          if (style !== "0") cell.setAttribute("s", style);
        }
      }
    }
  }

  async addRows(rows: XlsxCellScalar[][], styles: WorkbookStyles, inherit: boolean): Promise<void> {
    const template = inherit ? this.byRow.get(this.lastRow) : undefined;
    const templateStyles = new Map<number, string>();
    if (template) {
      let colCursor = 0;
      for (const c of children(template, "c")) {
        const attr = c.getAttribute("r");
        const col = attr ? address(attr).column : colCursor + 1;
        colCursor = col;
        templateStyles.set(col, c.getAttribute("s") || template.getAttribute("s") || "0");
      }
    }
    for (const values of rows) {
      const rowNum = this.lastRow + 1;
      const row = this.row(rowNum);
      for (const [index, value] of values.entries()) {
        const colNum = index + 1;
        const merge = this.findMergeContaining(rowNum, colNum);
        const isMergedSlave = Boolean(merge && (merge.start.row !== rowNum || merge.start.column !== colNum));
        if (isMergedSlave && merge) {
          if (value !== null && value !== undefined && value !== "") {
            const cellRef = letters(colNum) + rowNum;
            const rangeRef = `${letters(merge.start.column)}${merge.start.row}:${letters(merge.end.column)}${merge.end.row}`;
            throw new Error(
              `单元格 ${cellRef} 属于合并区域 ${rangeRef} 的从属格，不能直接写入值（请留空该格或通过 set_cell 修改主格）`
            );
          }
          continue;
        }
        const cell = this.cell(row, colNum);
        assign(cell, value);
        this.changedCells?.add(cell);
        const source = templateStyles.get(colNum);
        if (source && source !== "0") {
          const style = await styles.inherit(source);
          if (style !== "0") cell.setAttribute("s", style);
        }
      }
    }
  }
}

function extractInlineStrText(container: Element): string {
  const parts: string[] = [];
  for (const child of children(container)) {
    if (child.localName === "t") {
      parts.push(child.textContent ?? "");
    } else if (child.localName === "r") {
      for (const runChild of children(child, "t")) {
        parts.push(runChild.textContent ?? "");
      }
    }
  }
  return parts.join("");
}

function assign(cell: Element, value?: XlsxCellScalar, formula?: string, literal = false): void {
  if (
    value !== undefined &&
    value !== null &&
    typeof value !== "string" &&
    typeof value !== "number" &&
    typeof value !== "boolean"
  ) {
    throw new Error("单元格值必须为文本、数值、布尔值或空值");
  }
  if (typeof formula === "string" && formula.trim() && !formula.trim().replace(/^=/, "").trim()) {
    throw new Error("单元格公式不能为空");
  }
  const expression =
    typeof formula === "string" && formula.trim()
      ? formula.trim().replace(/^=/, "").trim()
      : !literal &&
          typeof value === "string" &&
          value.length > 1 &&
          value[0] === "=" &&
          value[1] !== "=" &&
          value.slice(1).trim().length > 0
        ? value.slice(1).trim()
        : undefined;
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error("单元格数值无效");
  }
  for (const old of children(cell)) if (["f", "is", "v"].includes(old.localName)) remove(old);
  cell.removeAttribute("t");
  const before = children(cell, "extLst")[0] ?? null;
  const insert = (name: string) => cell.insertBefore(element(cell, name), before);
  if (expression !== undefined) {
    insert("f").textContent = expression.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  } else if (typeof value === "string") {
    cell.setAttribute("t", "inlineStr");
    const t = append(insert("is"), "t");
    if (/^\s|\s$/.test(value))
      t.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
    t.textContent = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  } else if (typeof value === "boolean") {
    cell.setAttribute("t", "b");
    insert("v").textContent = value ? "1" : "0";
  } else if (typeof value === "number") {
    insert("v").textContent = String(value);
  }
}

export class WorkbookStyles {
  private readonly inherited = new Map<string, string>();
  private boldId?: string;
  constructor(private readonly book: OfficeWorkbookPackage) {}

  private index(parent: Element, item: Element, path: string): string {
    const serializer = new XMLSerializer();
    const signature = (node: Element) => serializer.serializeToString(node);
    const sig = signature(item);
    const items = children(parent, item.localName);
    const found = items.findIndex((existing) => signature(existing) === sig);
    if (found >= 0) return String(found);
    parent.appendChild(item);
    parent.setAttribute("count", String(items.length + 1));
    this.book.changed(path);
    return String(items.length);
  }

  async bold(): Promise<string> {
    if (this.boldId) return this.boldId;
    const { root, path } = await this.book.styles();
    const fonts = children(root, "fonts")[0];
    const font = element(fonts, "font");
    append(font, "b");
    const fontId = this.index(fonts, font, path);
    const formats = children(root, "cellXfs")[0];
    const xf = element(formats, "xf");
    xf.setAttribute("fontId", fontId);
    if (children(root, "cellStyleXfs").length) xf.setAttribute("xfId", "0");
    xf.setAttribute("applyFont", "1");
    this.boldId = this.index(formats, xf, path);
    return this.boldId;
  }

  async inherit(sourceId: string): Promise<string> {
    const cached = this.inherited.get(sourceId);
    if (cached !== undefined) return cached;
    const { root, path } = await this.book.styles();
    const formats = children(root, "cellXfs")[0];
    const source = children(formats, "xf")[Number(sourceId)];
    if (!source) throw new Error(`工作表引用了无效样式 ${sourceId}`);
    const alignment = children(source, "alignment")[0];
    const xf = element(formats, "xf");
    for (const attribute of ["borderId", "numFmtId"]) {
      const value = source.getAttribute(attribute);
      if (value && value !== "0") {
        xf.setAttribute(attribute, value);
        const apply = attribute === "borderId" ? "applyBorder" : "applyNumberFormat";
        xf.setAttribute(apply, source.getAttribute(apply) || "1");
      }
    }
    if (alignment) {
      xf.setAttribute("applyAlignment", source.getAttribute("applyAlignment") || "1");
      xf.appendChild(alignment.cloneNode(true));
    }
    const id = xf.attributes.length ? this.index(formats, xf, path) : "0";
    this.inherited.set(sourceId, id);
    return id;
  }
}
