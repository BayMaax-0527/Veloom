import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DOMParser } from "@xmldom/xmldom";
import { findSofficeBinaryForDocumentOffice } from "./DocumentOffice.js";
import {
  extractOle2WorkbookStream,
  isOle2CompoundBuffer,
  type LegacyXlsCell,
  LegacyXlsNeedsSofficeError,
  type LegacyXlsSheet,
  MAX_LEGACY_CELLS,
  MAX_LEGACY_COLS,
  MAX_LEGACY_ROWS,
  MAX_LEGACY_SHEETS,
  parseBiff8WorkbookStream,
} from "./LegacyXlsBiff8.js";
import { moveToSystemTrash } from "./SafeTrash.js";
import { runSofficeProcessIsolated } from "./SofficeRunner.js";

export {
  extractOle2WorkbookStream,
  isOle2CompoundBuffer,
  type LegacyXlsCell,
  LegacyXlsNeedsSofficeError,
  type LegacyXlsSheet,
  parseBiff8WorkbookStream,
};

export type LegacyXlsFormat = "ooxml-zip" | "html" | "xml2003" | "biff8" | "delimited";

export interface LegacyXlsParseResult {
  format: LegacyXlsFormat;
  sheets: LegacyXlsSheet[];
}

export function isZipMagicBuffer(buf: Uint8Array): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function sniffUtf16Encoding(buf: Uint8Array): "utf-16le" | "utf-16be" | null {
  if (buf.length >= 2) {
    if (buf[0] === 0xff && buf[1] === 0xfe) return "utf-16le";
    if (buf[0] === 0xfe && buf[1] === 0xff) return "utf-16be";
  }
  if (buf.length >= 4) {
    const sampleLen = Math.min(buf.length - (buf.length % 2), 512);
    let evenNuls = 0;
    let oddNuls = 0;
    const pairs = sampleLen / 2;
    for (let i = 0; i < sampleLen; i += 2) {
      if (buf[i] === 0) evenNuls += 1;
      if (buf[i + 1] === 0) oddNuls += 1;
    }
    if (oddNuls >= Math.max(2, pairs * 0.35) && evenNuls < pairs * 0.1) return "utf-16le";
    if (evenNuls >= Math.max(2, pairs * 0.35) && oddNuls < pairs * 0.1) return "utf-16be";
  }
  return null;
}

function decodeTextAuto(buf: Buffer): string {
  const utf16 = sniffUtf16Encoding(buf);
  if (utf16) {
    return new TextDecoder(utf16, { fatal: false, ignoreBOM: false }).decode(buf).replace(/^\uFEFF/, "");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(buf).replace(/^\uFEFF/, "");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf).replace(/^\uFEFF/, "");
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: false }).decode(buf).replace(/^\uFEFF/, "");
    } catch {
      return buf.toString("utf8").replace(/^\uFEFF/, "");
    }
  }
}

const HTML_ENTITY_MAP: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  ndash: "\u2013",
  mdash: "\u2014",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, raw: string) => {
    const lower = raw.toLowerCase();
    if (lower.startsWith("#x")) {
      const cp = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (lower.startsWith("#")) {
      const cp = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return HTML_ENTITY_MAP[lower] ?? match;
  });
}

function toLegacyCell(
  col: number,
  rawText: string,
  explicitNumeric?: number,
  formula?: string
): LegacyXlsCell {
  const text = rawText;
  const trimmedFormula = formula?.trim() || undefined;
  if (explicitNumeric !== undefined && Number.isFinite(explicitNumeric)) {
    return { col, text, numeric: explicitNumeric, ...(trimmedFormula ? { formula: trimmedFormula } : {}) };
  }
  const trimmed = text.trim();
  const numeric = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed) ? Number(trimmed) : undefined;
  return { col, text, numeric, ...(trimmedFormula ? { formula: trimmedFormula } : {}) };
}

// Both export formats omit covered cells. Keep the last occupied row by column
// so reading the next row does not repeat a value or shift its neighbours left.
function mergedGrid() {
  const through: number[] = [];
  return (row: number, column: number, width: number, height: number) => {
    while (column <= MAX_LEGACY_COLS && (through[column] ?? 0) >= row) column++;
    const end = Math.min(MAX_LEGACY_COLS, column + width - 1);
    if (height > 1) {
      for (let i = column; i <= end; i++) through[i] = row + height - 1;
    }
    return { column, end };
  };
}

function looksLikeSpreadsheetMlXml(head: string): boolean {
  const sample = head.trimStart().slice(0, 4096).toLowerCase();
  if (
    !sample.startsWith("<?xml") &&
    !sample.startsWith("<?mso-application") &&
    !sample.startsWith("<workbook")
  ) {
    return false;
  }
  return (
    sample.includes("schemas-microsoft-com:office:spreadsheet") ||
    (sample.includes("<workbook") && sample.includes("<worksheet"))
  );
}

function looksLikeHtmlTableXls(head: string): boolean {
  const sample = head.trimStart().slice(0, 8192).toLowerCase();
  if (
    sample.startsWith("<!doctype html") ||
    sample.startsWith("<html") ||
    sample.startsWith("<table") ||
    sample.startsWith("<head") ||
    sample.startsWith("<meta") ||
    sample.startsWith("<style")
  ) {
    return sample.includes("<table") || sample.includes("<tr");
  }
  return (
    sample.includes("<table") && sample.includes("<tr") && (sample.includes("<td") || sample.includes("<th"))
  );
}

function parseSpreadsheetMl2003(xmlText: string): LegacyXlsSheet[] {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xmlText)) {
    throw new Error("SpreadsheetML XML 包含不安全的 DOCTYPE/ENTITY 声明");
  }
  const fail = () => {
    throw new Error("无效的 Excel 2003 XML 表格文件");
  };
  const doc = new DOMParser({
    errorHandler: { warning: () => {}, error: fail, fatalError: fail },
  }).parseFromString(xmlText, "application/xml");
  const root = doc.documentElement;
  if (!root) fail();
  const worksheets = Array.from(root.getElementsByTagNameNS("*", "Worksheet"));
  const sheets: LegacyXlsSheet[] = [];
  let totalCells = 0;

  for (let sIdx = 0; sIdx < worksheets.length && sheets.length < MAX_LEGACY_SHEETS; sIdx++) {
    const ws = worksheets[sIdx]!;
    const nameAttr =
      Array.from(ws.attributes).find((a) => a.localName === "Name" || a.name === "ss:Name")?.value ?? "";
    const name = nameAttr.trim() || `Sheet${sIdx + 1}`;
    const rows = new Map<number, LegacyXlsCell[]>();
    let maxRow = 0;
    let maxCol = 0;
    const tableEl = ws.getElementsByTagNameNS("*", "Table")[0];
    if (tableEl) {
      const rowEls = Array.from(tableEl.getElementsByTagNameNS("*", "Row"));
      const place = mergedGrid();
      let curRow = 0;
      for (const rowEl of rowEls) {
        const idxAttr = Array.from(rowEl.attributes).find(
          (a) => a.localName === "Index" || a.name === "ss:Index"
        )?.value;
        curRow = idxAttr && /^\d+$/.test(idxAttr) ? Number(idxAttr) : curRow + 1;
        if (curRow < 1 || curRow > MAX_LEGACY_ROWS) continue;
        const cellEls = Array.from(rowEl.getElementsByTagNameNS("*", "Cell"));
        const rowCells: LegacyXlsCell[] = [];
        let curCol = 0;
        for (const cellEl of cellEls) {
          const attrs = Array.from(cellEl.attributes);
          const integer = (name: string, fallback = 0) => {
            const value = attrs.find((a) => a.localName === name || a.name === `ss:${name}`)?.value;
            return value && /^\d+$/.test(value) ? Number(value) : fallback;
          };
          const { column, end } = place(
            curRow,
            integer("Index", curCol + 1),
            1 + integer("MergeAcross"),
            1 + integer("MergeDown")
          );
          curCol = end;
          if (column < 1 || column > MAX_LEGACY_COLS) continue;
          const formulaAttr = Array.from(cellEl.attributes)
            .find((a) => a.localName === "Formula" || a.name === "ss:Formula")
            ?.value?.trim();
          const dataEl = cellEl.getElementsByTagNameNS("*", "Data")[0];
          const text = (dataEl?.textContent ?? cellEl.textContent ?? "").trim();
          const dataType = dataEl
            ? Array.from(dataEl.attributes).find((a) => a.localName === "Type" || a.name === "ss:Type")?.value
            : undefined;
          const numeric =
            dataType === "Number" && text !== "" && Number.isFinite(Number(text)) ? Number(text) : undefined;
          if (text !== "" || numeric !== undefined || formulaAttr) {
            rowCells.push(toLegacyCell(column, text, numeric, formulaAttr));
            totalCells += 1;
            if (totalCells > MAX_LEGACY_CELLS) {
              throw new Error("旧版 .xls 单元格总数超出安全读取上限");
            }
            if (curCol > maxCol) maxCol = curCol;
          }
        }
        if (rowCells.length > 0) {
          rowCells.sort((a, b) => a.col - b.col);
          rows.set(curRow, rowCells);
          if (curRow > maxRow) maxRow = curRow;
        }
      }
    }
    sheets.push({ name, rows, totalRows: maxRow, totalCols: maxCol });
  }
  return sheets;
}

function parseHtmlTableXls(htmlText: string): LegacyXlsSheet[] {
  const cleaned = htmlText
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  const worksheetNames: string[] = [];
  for (const m of cleaned.matchAll(/<x:Name>([^<]+)<\/x:Name>/gi)) {
    const label = decodeHtmlEntities(m[1] ?? "").trim();
    if (label) worksheetNames.push(label);
  }

  const tableMatches = Array.from(cleaned.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi));
  const tableBlocks = tableMatches.length > 0 ? tableMatches.map((m) => m[1] ?? "") : [cleaned];
  const sheets: LegacyXlsSheet[] = [];
  let totalCells = 0;

  for (let tIdx = 0; tIdx < tableBlocks.length && sheets.length < MAX_LEGACY_SHEETS; tIdx++) {
    const tableHtml = tableBlocks[tIdx]!;
    const rows = new Map<number, LegacyXlsCell[]>();
    let rowNum = 0;
    let maxCol = 0;
    const place = mergedGrid();
    for (const trMatch of tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      rowNum += 1;
      if (rowNum > MAX_LEGACY_ROWS) break;
      const trHtml = trMatch[1] ?? "";
      const rowCells: LegacyXlsCell[] = [];
      let colNum = 0;
      for (const tdMatch of trHtml.matchAll(/<t[dh]\b([^>]*)>([\s\S]*?)<\/t[dh]>/gi)) {
        const attrs = tdMatch[1] ?? "";
        const width = Math.max(1, Number(/\bcolspan\s*=\s*["']?(\d+)/i.exec(attrs)?.[1] ?? 1));
        const height = Number(/\browspan\s*=\s*["']?(\d+)/i.exec(attrs)?.[1] ?? 1);
        const { column, end } = place(rowNum, colNum + 1, width, height || MAX_LEGACY_ROWS);
        if (column > MAX_LEGACY_COLS) break;
        colNum = end;
        const rawInner = tdMatch[2] ?? "";
        const text = decodeHtmlEntities(
          rawInner
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/(?:p|div|li)>/gi, "\n")
            .replace(/<[^>]+>/g, "")
        )
          .replace(/\r\n?/g, "\n")
          .replace(/[ \t]+/g, " ")
          .trim();
        if (text !== "") {
          rowCells.push(toLegacyCell(column, text));
          totalCells += 1;
          if (totalCells > MAX_LEGACY_CELLS) {
            throw new Error("旧版 .xls 表格单元格总数超出安全读取上限");
          }
          if (colNum > maxCol) maxCol = colNum;
        }
      }
      if (rowCells.length > 0) {
        rows.set(rowNum, rowCells);
      }
    }
    if (rows.size > 0) {
      const sheetName = worksheetNames[sheets.length] ?? `Sheet${sheets.length + 1}`;
      sheets.push({ name: sheetName, rows, totalRows: rowNum, totalCols: maxCol });
    }
  }
  return sheets;
}

function parseDelimitedTextToSheets(text: string): LegacyXlsSheet[] {
  const sampleLines = text.split(/\r?\n/, 10).filter((l) => l.trim().length > 0);
  // Prefer a consistent column count, ignoring separators inside quoted fields.
  const samples = sampleLines.map((line) => line.replace(/"[^"]*"/g, ""));
  const consistentRows = (separator: string) => {
    const counts = samples.map((line) => line.split(separator).length).filter((n) => n > 1);
    return Math.max(0, ...counts.map((n) => counts.filter((m) => n === m).length));
  };
  const tabs = consistentRows("\t");
  const delimiter = tabs > 0 && tabs >= consistentRows(",") ? "\t" : ",";

  const rows = new Map<number, LegacyXlsCell[]>();
  let rowNum = 0;
  let maxCol = 0;
  let field = "";
  let fields: string[] = [];
  let inQuotes = false;
  let totalCells = 0;

  const flushRow = () => {
    fields.push(field);
    field = "";
    rowNum += 1;
    if (rowNum <= MAX_LEGACY_ROWS) {
      const cells: LegacyXlsCell[] = [];
      for (let i = 0; i < Math.min(fields.length, MAX_LEGACY_COLS); i++) {
        const val = fields[i] ?? "";
        if (val !== "") {
          const amount = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(val.trim())
            ? Number(val.replaceAll(",", ""))
            : undefined;
          cells.push(toLegacyCell(i + 1, val, amount));
          totalCells += 1;
          if (totalCells > MAX_LEGACY_CELLS) {
            throw new Error("旧版 .xls 单元格总数超出安全读取上限");
          }
          if (i + 1 > maxCol) maxCol = i + 1;
        }
      }
      if (cells.length > 0) rows.set(rowNum, cells);
    }
    fields = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      fields.push(field);
      field = "";
    } else if (ch === "\r" && next === "\n") {
      flushRow();
      i += 1;
    } else if (ch === "\n" || ch === "\r") {
      flushRow();
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || fields.length > 0) flushRow();
  return [{ name: "Sheet1", rows, totalRows: rowNum, totalCols: maxCol }];
}

/**
 * Sniffs and parses legacy `.xls` buffers in pure TypeScript:
 * 1. Misnamed OOXML ZIP (`PK\x03\x04`) -> signals `"ooxml-zip"` for standard XLSX parsing
 * 2. Real OLE2 Compound Binary (`D0 CF 11 E0 A1 B1 1A E1`) -> CFBF + BIFF8 reader
 * 3. ERP/OA SpreadsheetML 2003 XML (`<Workbook>` / `<Worksheet>`)
 * 4. ERP/OA HTML Table export (`<table>` / `<tr>`) with UTF-8 / UTF-16 / GB18030 decoding
 * 5. Misnamed delimited TSV/CSV text with UTF-8 / UTF-16 / GB18030 decoding
 */
export function parseLegacyXlsBuffer(buf: Buffer): LegacyXlsParseResult {
  if (isZipMagicBuffer(buf)) {
    return { format: "ooxml-zip", sheets: [] };
  }
  if (isOle2CompoundBuffer(buf)) {
    const workbookStream = extractOle2WorkbookStream(buf);
    const sheets = parseBiff8WorkbookStream(workbookStream);
    return { format: "biff8", sheets };
  }

  const text = decodeTextAuto(buf);
  if (looksLikeSpreadsheetMlXml(text)) {
    return { format: "xml2003", sheets: parseSpreadsheetMl2003(text) };
  }
  if (looksLikeHtmlTableXls(text)) {
    return { format: "html", sheets: parseHtmlTableXls(text) };
  }

  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  let nonTextControls = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i]!;
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      nonTextControls += 1;
    }
  }
  if (sample.length > 0 && nonTextControls / sample.length > 0.1 && !sniffUtf16Encoding(buf)) {
    throw new LegacyXlsNeedsSofficeError("无法直接识别该 .xls 二进制格式，需要借助 LibreOffice 转换");
  }

  return { format: "delimited", sheets: parseDelimitedTextToSheets(text) };
}

/**
 * Fallback headless LibreOffice converter for exotic legacy `.xls` or `.ppt` files.
 * Uses an isolated temp profile and cleans up strictly via System Trash.
 */
export async function convertLegacyOfficeViaSoffice(
  filePath: string,
  targetExt: "xlsx" | "pptx",
  signal?: AbortSignal
): Promise<Buffer> {
  const soffice = await findSofficeBinaryForDocumentOffice();
  if (!soffice) {
    throw new Error(
      `读取该旧版 ${extname(filePath).toLowerCase()} 文件需要安装 LibreOffice（soffice），或先将其另存为 .${targetExt}`
    );
  }
  const tmpRoot = await realpath(tmpdir()).catch(() => tmpdir());
  const workDir = join(tmpRoot, `veloom-legacy-office-${randomUUID().slice(0, 8)}`);
  const profileDir = join(workDir, "lo-profile");
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const stem = basename(filePath, extname(filePath));
  try {
    const res = await runSofficeProcessIsolated(
      soffice,
      [
        "--headless",
        "--nologo",
        "--nodefault",
        "--nolockcheck",
        "--norestore",
        `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
        "--convert-to",
        targetExt,
        "--outdir",
        workDir,
        filePath,
      ],
      { timeoutMs: 30_000, maxOutputBytes: 256 * 1024, signal }
    );
    if (res.aborted) {
      throw signal?.reason instanceof Error ? signal.reason : new Error("LibreOffice 转换已取消");
    }
    if (res.timedOut) {
      throw new Error(`LibreOffice 转换旧版 ${extname(filePath).toLowerCase()} 超时`);
    }
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim().slice(0, 400);
      throw new Error(`LibreOffice 退出码 ${res.exitCode}${detail ? `: ${detail}` : ""}`);
    }
    const convertedPath = join(workDir, `${stem}.${targetExt}`);
    return await readFile(convertedPath, { signal });
  } finally {
    await moveToSystemTrash(workDir).catch(() => {});
  }
}
