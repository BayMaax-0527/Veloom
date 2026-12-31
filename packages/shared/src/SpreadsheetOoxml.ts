import { posix } from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import ExcelJS from "exceljs";
import type JSZip from "jszip";
import {
  MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES,
  readBoundedZipBuffer,
  readBoundedZipText,
  type ZipByteTracker,
} from "./SafeOfficeZip.js";
import { formatNumber, spreadsheetFormats } from "./SpreadsheetFormats.js";

export interface ParsedSpreadsheetCell {
  col: number;
  text: string;
  numeric?: number;
  valueType?: "date" | "boolean" | "error";
  formula?: string;
  issue?: string;
}

export interface ParsedSpreadsheetImage {
  col: number;
  row: number;
  mediaPath: string;
  load: () => Promise<Buffer>;
}

export interface ParsedSpreadsheetSheet {
  name: string;
  totalRows: number;
  totalCols: number;
  rows: Map<number, ParsedSpreadsheetCell[]>;
  images: ParsedSpreadsheetImage[];
}

function columnLettersToIndex(letters: string): number {
  let value = 0;
  for (const ch of letters.toUpperCase()) {
    const code = ch.charCodeAt(0) - 64;
    if (code < 1 || code > 26) return 0;
    value = value * 26 + code;
  }
  return Number.isSafeInteger(value) ? value : 0;
}

function parseCellAddress(ref: string): { col: number; row: number } | null {
  const m = /^\$?([A-Z]{1,3})\$?([1-9]\d*)$/i.exec(ref.trim());
  if (!m) return null;
  const col = columnLettersToIndex(m[1]!);
  const row = Number(m[2]);
  if (col < 1 || !Number.isSafeInteger(row) || row < 1) return null;
  return { col, row };
}

function flattenUnknownText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if ("error" in obj && typeof obj.error === "string") return obj.error;
    if ("richText" in obj && Array.isArray(obj.richText)) {
      return obj.richText
        .map((part) =>
          part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
            ? (part as { text: string }).text
            : ""
        )
        .join("");
    }
    if ("text" in obj) return flattenUnknownText(obj.text);
  }
  return String(value);
}

/**
 * Extracts a structured cell value from an ExcelJS cell safely, guarding against
 * broken shared formulas and nested richText inside hyperlink cells.
 */
export function extractExcelJsCell(cell: ExcelJS.Cell, col: number): ParsedSpreadsheetCell {
  let isFormula = false;
  let formula: string | undefined;
  let value: unknown;
  try {
    isFormula = cell.type === ExcelJS.ValueType.Formula;
    if (isFormula) {
      try {
        formula = cell.formula || "[shared]";
      } catch {
        formula = "[shared]";
      }
      try {
        value = cell.result;
      } catch {
        value = undefined;
      }
    } else {
      value = cell.value;
    }
  } catch {
    return { col, text: "", issue: "单元格解析异常" };
  }
  if (value == null) return { col, formula, text: "", issue: isFormula ? "公式无缓存值" : undefined };
  if (typeof value === "number") return { col, formula, text: String(value), numeric: value };
  if (value instanceof Date) return { col, formula, text: value.toISOString(), valueType: "date" };
  if (typeof value === "boolean") return { col, formula, text: String(value), valueType: "boolean" };
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if ("error" in obj && typeof obj.error === "string") {
      return { col, formula, text: obj.error, issue: obj.error, valueType: "error" };
    }
    if ("richText" in obj || "text" in obj) {
      return { col, formula, text: flattenUnknownText(obj) };
    }
  }
  return { col, formula, text: String(value) };
}

/**
 * Formats an ExcelJS cell for visual preview grids safely without crashing on
 * broken shared formulas or richText hyperlinks.
 */
export function formatExcelJsPreviewCell(cell: ExcelJS.Cell, displayFormat = false): string {
  const item = excelJsPreviewCell(cell, displayFormat);
  return typeof item === "string" ? item : item.text;
}

export function excelJsPreviewCell(
  cell: ExcelJS.Cell,
  displayFormat = true
): string | { text: string; numeric: number } {
  let val: unknown;
  try {
    val = cell.type === ExcelJS.ValueType.Formula ? (cell.result ?? cell.value) : cell.value;
  } catch {
    return "";
  }
  if (val === null || val === undefined) return "";
  if (displayFormat && typeof val === "number")
    return {
      numeric: val,
      text: cell.numFmt && cell.numFmt !== "General" ? formatNumber(val, cell.numFmt) : String(val),
    };
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  if (val instanceof Date) {
    return val.toISOString().slice(0, 10);
  }
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if ("result" in obj && obj.result !== undefined && obj.result !== null) {
      if (obj.result instanceof Date) return obj.result.toISOString().slice(0, 10);
      if (
        typeof obj.result === "object" &&
        "error" in (obj.result as Record<string, unknown>) &&
        typeof (obj.result as { error?: unknown }).error === "string"
      ) {
        return (obj.result as { error: string }).error;
      }
      return flattenUnknownText(obj.result);
    }
    if ("formula" in obj && typeof obj.formula === "string" && obj.formula.trim()) {
      const f = obj.formula.trim();
      return f.startsWith("=") ? f : `=${f}`;
    }
    if ("sharedFormula" in obj && typeof obj.sharedFormula === "string" && obj.sharedFormula.trim()) {
      const f = obj.sharedFormula.trim();
      return f.startsWith("=") ? f : `=${f}`;
    }
    if ("error" in obj && typeof obj.error === "string") {
      return obj.error;
    }
    if ("richText" in obj || "text" in obj) {
      return flattenUnknownText(obj);
    }
  }
  try {
    return cell.text ?? String(val);
  } catch {
    return "";
  }
}

/** Safely extracts 1-based (col, row) from an ExcelJS worksheet image anchor. */
export function extractExcelJsImageCoords(image: unknown): { col: number; row: number } {
  const range = (image as { range?: unknown } | null)?.range;
  if (typeof range === "string") {
    const first = range.split(":")[0] ?? "";
    const parsed = parseCellAddress(first);
    if (parsed) return parsed;
  }
  if (range && typeof range === "object") {
    const tl = (range as { tl?: { col?: unknown; row?: unknown } }).tl;
    const rawCol = typeof tl?.col === "number" && Number.isFinite(tl.col) ? Math.floor(tl.col) + 1 : 1;
    const rawRow = typeof tl?.row === "number" && Number.isFinite(tl.row) ? Math.floor(tl.row) + 1 : 1;
    return { col: Math.max(1, rawCol), row: Math.max(1, rawRow) };
  }
  return { col: 1, row: 1 };
}

function findZipEntry(zip: JSZip, targetPath: string): JSZip.JSZipObject | null {
  const norm = targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const direct = zip.file(norm);
  if (direct) return direct;
  const lower = norm.toLowerCase();
  for (const key of Object.keys(zip.files)) {
    if (!zip.files[key]?.dir && key.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase() === lower) {
      return zip.files[key]!;
    }
  }
  return null;
}

function parseLenientXml(xml: string): Element | null {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
    throw new Error("Excel 工作簿包含不安全的 XML 实体声明");
  }
  let fatal = false;
  const doc = new DOMParser({
    errorHandler: {
      warning: () => {},
      error: () => {},
      fatalError: () => {
        fatal = true;
      },
    },
  }).parseFromString(xml, "application/xml");
  if (fatal || !doc?.documentElement) return null;
  return doc.documentElement;
}

function elementsByLocalName(root: Element, localName: string): Element[] {
  return Array.from(root.getElementsByTagNameNS("*", localName));
}

function directChildByLocalName(parent: Element, localName: string): Element | null {
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && (node as Element).localName === localName) return node as Element;
  }
  return null;
}

function attrByLocalName(el: Element, localName: string): string {
  for (const attr of Array.from(el.attributes)) {
    if (attr.localName === localName) return attr.value;
  }
  return "";
}

function richStringText(el: Element): string {
  return elementsByLocalName(el, "t")
    .filter((t) => (t.parentNode as Element | null)?.localName !== "rPh")
    .map((t) => t.textContent ?? "")
    .join("");
}

function isExcelDateNumFmt(numFmtId: number, code?: string): boolean {
  if (
    (numFmtId >= 14 && numFmtId <= 22) ||
    (numFmtId >= 27 && numFmtId <= 36) ||
    (numFmtId >= 45 && numFmtId <= 47) ||
    (numFmtId >= 50 && numFmtId <= 58)
  ) {
    return true;
  }
  if (!code) return false;
  const cleaned = code
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "")
    .toLowerCase();
  return /[ymd]/.test(cleaned) && !/[#0?]/.test(cleaned.replace(/[ymdhsa/\-:.\s,]/g, ""));
}

function formatExcelSerialDate(serial: number, date1904: boolean): string | null {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2958465) return null;
  const wholeDays = Math.floor(serial);
  const dayMs = 86_400_000;
  const baseUtc = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
  const adjustedDays = !date1904 && wholeDays >= 60 ? wholeDays - 1 : wholeDays;
  const fracMs = Math.round((serial - wholeDays) * dayMs);
  const dt = new Date(baseUtc + adjustedDays * dayMs + fracMs);
  if (!Number.isFinite(dt.getTime())) return null;
  return dt.toISOString();
}

function resolveRelTarget(baseDir: string, target: string): string {
  let decoded = target.trim().replace(/\\/g, "/");
  try {
    decoded = decodeURI(decoded);
  } catch {
    // keep raw target when literal % is present
  }
  if (decoded.startsWith("/")) return posix.normalize(decoded).replace(/^\/+/, "");
  return posix.normalize(posix.join(baseDir, decoded)).replace(/^\/+/, "");
}

async function readRelations(
  zip: JSZip,
  partPath: string,
  tracker: ZipByteTracker
): Promise<Map<string, { target: string; type: string }>> {
  const dir = posix.dirname(partPath);
  const relsPath = posix.join(dir, "_rels", `${posix.basename(partPath)}.rels`);
  const relsEntry = findZipEntry(zip, relsPath);
  return parseRelations(dir, relsEntry ? await readBoundedZipText(relsEntry, tracker) : "");
}

function parseRelations(dir: string, xml: string) {
  const out = new Map<string, { target: string; type: string }>();
  if (!xml) return out;
  const root = parseLenientXml(xml);
  if (!root) return out;
  for (const rel of elementsByLocalName(root, "Relationship")) {
    const id = rel.getAttribute("Id") ?? "";
    const target = rel.getAttribute("Target") ?? "";
    const targetMode = rel.getAttribute("TargetMode") ?? "";
    const type = rel.getAttribute("Type") ?? "";
    if (!id || !target || targetMode === "External") continue;
    out.set(id, { target: resolveRelTarget(dir, target), type });
  }
  return out;
}

// ExcelJS collapses a cached empty string and a missing result into undefined.
// Keep only explicit empty strings during the existing bounded XML pass.
export class EmptyFormulaCaches {
  private workbook = "";
  private rels = "";
  private readonly byPart = new Map<string, Array<{ row: number; col: number }>>();
  inspect(part: string, xml: string) {
    if (part === "xl/workbook.xml") this.workbook = xml;
    else if (part === "xl/_rels/workbook.xml.rels") this.rels = xml;
    else if (part.startsWith("xl/worksheets/") && /\bt\s*=\s*["']str["']/.test(xml)) {
      const addresses = [];
      for (const match of xml.matchAll(
        /<c\s+([^<>]*\bt\s*=\s*["']str["'][^<>]*)>\s*<f\b[^<>]*(?:\/>|>[^<]*<\/f>)\s*<v\s*(?:\/>|><\/v>)/g
      )) {
        const coord = parseCellAddress(/\br\s*=\s*["']([^"']+)["']/.exec(match[1]!)?.[1] ?? "");
        if (coord) addresses.push(coord);
      }
      if (addresses.length) this.byPart.set(part, addresses);
    }
  }
  apply(book: ExcelJS.Workbook) {
    if (!this.byPart.size) return;
    const root = parseLenientXml(this.workbook);
    if (!root) return;
    const rels = parseRelations("xl", this.rels);
    for (const sheet of elementsByLocalName(root, "sheet")) {
      const part = rels.get(attrByLocalName(sheet, "id"))?.target;
      const ws = book.getWorksheet(sheet.getAttribute("name") ?? "");
      if (!part || !ws) continue;
      for (const { row, col } of this.byPart.get(part) ?? []) {
        const cell = ws.findRow(row)?.findCell(col);
        if (cell?.type === ExcelJS.ValueType.Formula && cell.result == null) cell.model.result = "";
      }
    }
  }
}

async function parseCellStyles(zip: JSZip, tracker: ZipByteTracker) {
  const styles = { dates: new Set<number>(), formats: new Map<number, string>() };
  const entry = findZipEntry(zip, "xl/styles.xml");
  if (!entry) return styles;
  try {
    const root = parseLenientXml(await readBoundedZipText(entry, tracker));
    if (!root) return styles;
    const customFmts = new Map<number, string>();
    for (const fmt of elementsByLocalName(root, "numFmt")) {
      const id = Number(fmt.getAttribute("numFmtId"));
      if (Number.isInteger(id)) customFmts.set(id, fmt.getAttribute("formatCode") ?? "");
    }
    const cellXfs = elementsByLocalName(root, "cellXfs")[0];
    if (cellXfs) {
      let idx = 0;
      for (let node = cellXfs.firstChild; node; node = node.nextSibling) {
        if (node.nodeType !== 1 || (node as Element).localName !== "xf") continue;
        const numFmtId = Number((node as Element).getAttribute("numFmtId"));
        if (Number.isInteger(numFmtId) && isExcelDateNumFmt(numFmtId, customFmts.get(numFmtId))) {
          styles.dates.add(idx);
        } else {
          const code = customFmts.get(numFmtId) ?? spreadsheetFormats[numFmtId];
          if (code) styles.formats.set(idx, code);
        }
        idx += 1;
      }
    }
  } catch {
    // ignore optional style parsing faults
  }
  return styles;
}

async function parseDrawingImages(
  zip: JSZip,
  sheetPath: string,
  sheetRoot: Element,
  tracker: ZipByteTracker
): Promise<ParsedSpreadsheetImage[]> {
  const images: ParsedSpreadsheetImage[] = [];
  const drawings = elementsByLocalName(sheetRoot, "drawing");
  if (!drawings.length) return images;
  const sheetRels = await readRelations(zip, sheetPath, tracker);
  for (const drawingEl of drawings) {
    const rId = attrByLocalName(drawingEl, "id");
    const rel = rId ? sheetRels.get(rId) : undefined;
    if (!rel) continue;
    const drawingEntry = findZipEntry(zip, rel.target);
    if (!drawingEntry) continue;
    const drawingRoot = parseLenientXml(await readBoundedZipText(drawingEntry, tracker));
    if (!drawingRoot) continue;
    const drawingRels = await readRelations(zip, rel.target, tracker);
    const anchors = [
      ...elementsByLocalName(drawingRoot, "twoCellAnchor"),
      ...elementsByLocalName(drawingRoot, "oneCellAnchor"),
      ...elementsByLocalName(drawingRoot, "absoluteAnchor"),
    ];
    for (const anchor of anchors) {
      const fromEl = directChildByLocalName(anchor, "from");
      const colRaw = fromEl ? Number(directChildByLocalName(fromEl, "col")?.textContent ?? "0") : 0;
      const rowRaw = fromEl ? Number(directChildByLocalName(fromEl, "row")?.textContent ?? "0") : 0;
      const col = Number.isFinite(colRaw) && colRaw >= 0 ? Math.floor(colRaw) + 1 : 1;
      const row = Number.isFinite(rowRaw) && rowRaw >= 0 ? Math.floor(rowRaw) + 1 : 1;
      for (const blip of elementsByLocalName(anchor, "blip")) {
        const embedId = attrByLocalName(blip, "embed");
        const imgRel = embedId ? drawingRels.get(embedId) : undefined;
        if (!imgRel) continue;
        const mediaEntry = findZipEntry(zip, imgRel.target);
        if (!mediaEntry) continue;
        const mediaPath = imgRel.target;
        images.push({
          col,
          row,
          mediaPath,
          load: () => readBoundedZipBuffer(mediaEntry, undefined, MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES),
        });
      }
    }
  }
  return images;
}

/**
 * Direct OOXML `.xlsx`/`.xlsm` fallback parser resilient to real-world Excel/WPS/Numbers
 * files that trigger ExcelJS parser bugs (such as namespace-less `<wsDr>` drawings causing
 * `Cannot read properties of undefined (reading 'anchors')` or out-of-order shared formulas).
 */
export async function parseXlsxOoxmlFallback(
  zip: JSZip,
  opts?: { signal?: AbortSignal; includeImages?: boolean; preview?: boolean }
): Promise<ParsedSpreadsheetSheet[]> {
  opts?.signal?.throwIfAborted();
  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  const wbEntry = findZipEntry(zip, "xl/workbook.xml");
  if (!wbEntry) throw new Error("工作簿缺少 xl/workbook.xml，无法解析");
  const wbRoot = parseLenientXml(await readBoundedZipText(wbEntry, tracker));
  if (!wbRoot) throw new Error("无法解析工作簿结构 xl/workbook.xml");

  const wbPr = elementsByLocalName(wbRoot, "workbookPr")[0];
  const date1904 = /^(1|true)$/i.test(wbPr?.getAttribute("date1904") ?? "");
  const wbRels = await readRelations(zip, "xl/workbook.xml", tracker);
  const styles = await parseCellStyles(zip, tracker);

  const sharedStrings: string[] = [];
  const sstEntry = findZipEntry(zip, "xl/sharedStrings.xml");
  if (sstEntry) {
    const sstRoot = parseLenientXml(await readBoundedZipText(sstEntry, tracker));
    if (sstRoot) {
      for (const si of elementsByLocalName(sstRoot, "si")) {
        sharedStrings.push(richStringText(si));
      }
    }
  }

  const sheets: ParsedSpreadsheetSheet[] = [];
  for (const sheetEl of elementsByLocalName(wbRoot, "sheet")) {
    opts?.signal?.throwIfAborted();
    const name = sheetEl.getAttribute("name") || `Sheet${sheets.length + 1}`;
    const rId = attrByLocalName(sheetEl, "id");
    const rel = rId ? wbRels.get(rId) : undefined;
    if (!rel) continue;
    // Skip non-worksheet tabs such as chartsheets or dialogsheets cleanly
    if (rel.type && !/worksheet/i.test(rel.type) && !/worksheets\//i.test(rel.target)) continue;
    const wsEntry = findZipEntry(zip, rel.target);
    if (!wsEntry) continue;
    const wsRoot = parseLenientXml(await readBoundedZipText(wsEntry, tracker));
    if (!wsRoot || wsRoot.localName !== "worksheet") continue;

    // Track merged slave coordinates so merged ranges are not emitted repeatedly
    const mergedSlaves = new Set<string>();
    for (const mc of elementsByLocalName(wsRoot, "mergeCell")) {
      const ref = mc.getAttribute("ref") ?? "";
      const [startRef, endRef] = ref.split(":");
      const start = startRef ? parseCellAddress(startRef) : null;
      const end = endRef ? parseCellAddress(endRef) : null;
      if (!start || !end) continue;
      if ((end.row - start.row + 1) * (end.col - start.col + 1) > 10_000) continue;
      for (let r = start.row; r <= end.row; r++) {
        for (let c = start.col; c <= end.col; c++) {
          if (r === start.row && c === start.col) continue;
          mergedSlaves.add(`${r}:${c}`);
        }
      }
    }

    const rows = new Map<number, ParsedSpreadsheetCell[]>();
    const sharedFormulas = new Map<string, string>();
    let totalRows = 0;
    let totalCols = 0;
    let implicitRow = 0;

    const sheetData =
      directChildByLocalName(wsRoot, "sheetData") ?? elementsByLocalName(wsRoot, "sheetData")[0];
    if (sheetData) {
      for (let rNode = sheetData.firstChild; rNode; rNode = rNode.nextSibling) {
        if (rNode.nodeType !== 1 || (rNode as Element).localName !== "row") continue;
        const rowEl = rNode as Element;
        const rAttr = Number(rowEl.getAttribute("r"));
        const rowNum = Number.isInteger(rAttr) && rAttr > 0 ? rAttr : implicitRow + 1;
        implicitRow = rowNum;

        const rowCells: ParsedSpreadsheetCell[] = [];
        let implicitCol = 0;
        for (let cNode = rowEl.firstChild; cNode; cNode = cNode.nextSibling) {
          if (cNode.nodeType !== 1 || (cNode as Element).localName !== "c") continue;
          const cellEl = cNode as Element;
          const refAttr = cellEl.getAttribute("r") ?? "";
          const parsedRef = refAttr ? parseCellAddress(refAttr) : null;
          const col = parsedRef ? parsedRef.col : implicitCol + 1;
          implicitCol = col;
          if (mergedSlaves.has(`${rowNum}:${col}`)) continue;

          const type = cellEl.getAttribute("t") || "n";
          const fEl = directChildByLocalName(cellEl, "f");
          const vEl = directChildByLocalName(cellEl, "v");
          const isEl = directChildByLocalName(cellEl, "is");
          const rawV = vEl?.textContent;

          let formula: string | undefined;
          if (fEl) {
            const fText = (fEl.textContent ?? "").trim();
            const si = fEl.getAttribute("si");
            if (fEl.getAttribute("t") === "shared" && si !== null) {
              if (fText) {
                sharedFormulas.set(si, fText);
                formula = fText;
              } else {
                formula = sharedFormulas.get(si) || "[shared]";
              }
            } else {
              formula = fText || "[shared]";
            }
          }

          let text = "";
          let numeric: number | undefined;
          let valueType: ParsedSpreadsheetCell["valueType"] =
            type === "b" ? "boolean" : type === "e" ? "error" : type === "d" ? "date" : undefined;
          let issue: string | undefined;

          if (type === "inlineStr") {
            text = isEl ? richStringText(isEl) : richStringText(cellEl);
          } else if (type === "s") {
            const trimmed = (rawV ?? "").trim();
            if (trimmed !== "") {
              const idx = Number(trimmed);
              text =
                Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : "";
            }
          } else if (type === "b") {
            if (rawV !== undefined && rawV !== null && rawV !== "") {
              text = rawV.trim() === "1" || rawV.trim().toLowerCase() === "true" ? "true" : "false";
            }
          } else if (type === "e") {
            text = (rawV ?? "").trim();
            if (text) issue = text;
          } else if (type === "str" || type === "d") {
            text = rawV ?? "";
          } else {
            const trimmed = (rawV ?? "").trim();
            if (trimmed !== "") {
              const num = Number(trimmed);
              const styleAttr = cellEl.getAttribute("s");
              const styleIdx = styleAttr !== null && styleAttr !== "" ? Number(styleAttr) : -1;
              if (Number.isFinite(num)) {
                if (styleIdx >= 0 && styles.dates.has(styleIdx)) {
                  text = formatExcelSerialDate(num, date1904) ?? String(num);
                  valueType = "date";
                } else {
                  numeric = num;
                  const code = opts?.preview && styles.formats.get(styleIdx);
                  text = code ? formatNumber(num, code) : String(num);
                }
              } else {
                text = rawV ?? "";
              }
            }
          }

          if (formula && !text && (!vEl || (type !== "str" && !rawV?.trim()))) {
            issue = "公式无缓存值";
          }

          if (!text && !formula && !issue && numeric === undefined) continue;
          rowCells.push({ col, text, numeric, formula, issue, valueType });
          if (col > totalCols) totalCols = col;
        }

        if (rowCells.length > 0) {
          rows.set(rowNum, rowCells);
          if (rowNum > totalRows) totalRows = rowNum;
        }
      }
    }

    const images = opts?.includeImages ? await parseDrawingImages(zip, rel.target, wsRoot, tracker) : [];
    sheets.push({ name, totalRows, totalCols, rows, images });
  }

  return sheets;
}
