import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import ExcelJS from "exceljs";
import type { DocumentContent, DocumentReadOptions } from "./DocumentReadContract.js";
import { DocumentTextWindow } from "./DocumentText.js";
import {
  convertLegacyOfficeViaSoffice,
  LegacyXlsNeedsSofficeError,
  parseLegacyXlsBuffer,
} from "./LegacyXlsReader.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES,
  readBoundedZipBuffer,
  readBoundedZipText,
} from "./SafeOfficeZip.js";
import {
  EmptyFormulaCaches,
  extractExcelJsCell,
  extractExcelJsImageCoords,
  parseXlsxOoxmlFallback,
} from "./SpreadsheetOoxml.js";

function columnIndex(name: string) {
  let value = 0;
  for (const c of name.toUpperCase()) value = value * 26 + c.charCodeAt(0) - 64;
  if (!Number.isSafeInteger(value)) throw new Error("列号无效");
  return value;
}
function columnName(index: number) {
  let name = "";
  while (index > 0) {
    name = String.fromCharCode(65 + ((index - 1) % 26)) + name;
    index = Math.floor((index - 1) / 26);
  }
  return name;
}
export function selection(opts: Pick<DocumentReadOptions, "sheet" | "range">) {
  let sheet = opts.sheet;
  let range = opts.range?.trim();
  if (range?.includes("!")) {
    const separator = range.lastIndexOf("!");
    const sheetName = range
      .slice(0, separator)
      .replace(/^'(.*)'$/, "$1")
      .replaceAll("''", "'");
    if (!sheetName || (sheet && sheet !== sheetName)) throw new Error("工作表与区域不一致");
    sheet = sheetName;
    range = range.slice(separator + 1);
  }
  if (range === undefined) return { sheet, r1: 1, r2: Infinity, c1: 1, c2: Infinity };
  const m = /^\$?([A-Z]+)\$?([1-9]\d*)(?::\$?([A-Z]+)\$?([1-9]\d*))?$/i.exec(range);
  if (!m) throw new Error("请使用 BI1 或 A2:D4001 这样的区域");
  const [c1, c2] = [columnIndex(m[1]), columnIndex(m[3] ?? m[1])];
  const [r1, r2] = [Number(m[2]), Number(m[4] ?? m[2])];
  if (c2 < c1 || r2 < r1 || !Number.isSafeInteger(r2)) throw new Error("区域终点无效");
  return { sheet, r1, r2, c1, c2 };
}
interface Cell {
  col: number;
  text: string;
  numeric?: number;
  formula?: string;
  issue?: string;
}
function delimitedValue(text: string, index: number): Cell {
  const value = text.trim();
  const numeric = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : undefined;
  return { col: index + 1, text, numeric };
}

const MAX_AGGREGATE_SAMPLE = 200;

class MidStreamEncodingFallbackError extends Error {
  constructor() {
    super("MID_STREAM_GB18030_FALLBACK");
  }
}

export function sniffDelimitedEncoding(firstChunk: Uint8Array): "utf-16le" | "utf-16be" | "utf-8" | null {
  if (firstChunk.length >= 2) {
    if (firstChunk[0] === 0xff && firstChunk[1] === 0xfe) return "utf-16le";
    if (firstChunk[0] === 0xfe && firstChunk[1] === 0xff) return "utf-16be";
  }
  if (firstChunk.length >= 3 && firstChunk[0] === 0xef && firstChunk[1] === 0xbb && firstChunk[2] === 0xbf) {
    return "utf-8";
  }
  if (firstChunk.length >= 4) {
    const sampleLen = Math.min(firstChunk.length - (firstChunk.length % 2), 512);
    let evenNuls = 0;
    let oddNuls = 0;
    const pairs = sampleLen / 2;
    for (let i = 0; i < sampleLen; i += 2) {
      if (firstChunk[i] === 0) evenNuls += 1;
      if (firstChunk[i + 1] === 0) oddNuls += 1;
    }
    if (oddNuls >= Math.max(2, pairs * 0.35) && evenNuls < pairs * 0.1) return "utf-16le";
    if (evenNuls >= Math.max(2, pairs * 0.35) && oddNuls < pairs * 0.1) return "utf-16be";
  }
  return null;
}

// Consume logical rows rather than physical lines, including quoted newlines and escaped
// quotes split across chunks. Sniff BOM/UTF-16/UTF-8 on chunk 0 for single-pass streaming,
// falling back to gb18030 cleanly if invalid UTF-8 appears.
async function parseDelimited(
  opts: DocumentReadOptions,
  delimiter: string,
  onRow: (row: number, cells: Cell[]) => void,
  forcedEncoding?: "gb18030"
) {
  let row = 0;
  let fields: string[] = [];
  let field = "";
  let quoted = false,
    closing = false,
    cr = false;
  let sawAnyText = false;
  let emittedAny = false;
  function emit() {
    fields.push(field);
    emittedAny = true;
    onRow(++row, fields.map(delimitedValue));
    field = "";
    fields = [];
  }
  function parse(rawText: string) {
    let text = rawText;
    if (!sawAnyText && text.length > 0) {
      sawAnyText = true;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    for (const ch of text) {
      if (cr) {
        cr = false;
        if (ch === "\n") continue;
      }
      if (closing) {
        closing = false;
        if (ch === '"') {
          field += '"';
          continue;
        }
        quoted = false;
      }
      if (quoted) {
        if (ch === '"') closing = true;
        else field += ch;
      } else if (ch === '"' && !field) quoted = true;
      else if (ch === delimiter) {
        fields.push(field);
        field = "";
      } else if (ch === "\r" || ch === "\n") {
        emit();
        cr = ch === "\r";
      } else field += ch;
    }
  }

  let decoder: TextDecoder | null = forcedEncoding ? new TextDecoder(forcedEncoding, { fatal: true }) : null;
  let optimisticUtf8 = false;
  let processedFirst = false;

  for await (const rawChunk of createReadStream(opts.filePath, { signal: opts.signal })) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (!decoder) {
      const sniffed = sniffDelimitedEncoding(chunk);
      if (sniffed === "utf-16le" || sniffed === "utf-16be") {
        decoder = new TextDecoder(sniffed, { fatal: false, ignoreBOM: false });
      } else if (sniffed === "utf-8") {
        decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
      } else {
        decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
        optimisticUtf8 = true;
      }
    }
    let decoded: string;
    try {
      decoded = decoder.decode(chunk, { stream: true });
    } catch (e) {
      if (e instanceof TypeError && optimisticUtf8) {
        if (!processedFirst && !emittedAny) {
          optimisticUtf8 = false;
          decoder = new TextDecoder("gb18030", { fatal: true });
          decoded = decoder.decode(chunk, { stream: true });
        } else {
          throw new MidStreamEncodingFallbackError();
        }
      } else {
        throw e;
      }
    }
    processedFirst = true;
    parse(decoded);
  }
  if (decoder) {
    let tail: string;
    try {
      tail = decoder.decode();
    } catch (e) {
      if (e instanceof TypeError && optimisticUtf8) {
        throw new MidStreamEncodingFallbackError();
      }
      throw e;
    }
    parse(tail);
  }
  if (quoted && !closing) throw new Error("表格存在未闭合的引号");
  if (field || fields.length || closing) emit();
}

export async function readSpreadsheet(opts: DocumentReadOptions, ext: string): Promise<DocumentContent> {
  const out: DocumentContent = {
    kind: "spreadsheet",
    text: "",
    location: "",
    catalog: [],
    unavailable: [],
    figures: [],
    sheets: [],
  };
  const { sheet, r1, r2, c1, c2 } = selection(opts);
  const selectedRows = opts.selectedRows?.length ? new Set(opts.selectedRows) : null;
  const inRows = (number: number) =>
    number >= r1 && number <= r2 && (!selectedRows || selectedRows.has(number));
  const filter = opts.filter;
  const filterColumn = filter ? columnIndex(filter.column) : undefined;
  let output = new DocumentTextWindow(opts);
  const locations: string[] = [];
  const aggregate = opts.mode === "aggregate";
  function visit(name: string) {
    let lastRow = 0,
      lastCol = 0,
      matchingRows = 0,
      count = 0,
      sum = 0,
      correction = 0,
      cached = 0,
      excludedTotal = 0,
      formulasTotal = 0;
    if (opts.mode === "read" && opts.layer !== "image")
      output.write((output.length ? "\n\n" : "") + `### 工作表：${name}（按源坐标列出所选单元格）`);
    const excluded: string[] = [];
    const formulas: string[] = [];
    const row = (number: number, cells: Cell[]) => {
      lastRow = Math.max(number, lastRow);
      lastCol = Math.max(lastCol, cells.at(-1)?.col ?? 0);
      if (!inRows(number) || opts.mode === "catalog" || opts.layer === "image") return;
      if (filter) {
        const field = cells.find((c) => c.col === filterColumn);
        if (field?.issue) {
          out.unavailable.push(`${name}!${filter.column}${number}: 筛选值不可用 ${field.issue}`);
          return;
        }
        if ((field?.text ?? "") !== filter.equals) return;
      }
      matchingRows++;
      for (const cell of cells) {
        if (cell.col < c1 || cell.col > c2) continue;
        const address = columnName(cell.col) + number;
        if (cell.issue) out.unavailable.push(`${name}!${address}: ${cell.issue}`);
        if (aggregate) {
          if (cell.formula) {
            formulasTotal += 1;
            if (formulas.length < MAX_AGGREGATE_SAMPLE) formulas.push(address);
            if (!cell.issue) cached++;
          }
          if (cell.numeric === undefined || !Number.isFinite(cell.numeric)) {
            if (cell.text || cell.issue) {
              excludedTotal += 1;
              if (excluded.length < MAX_AGGREGATE_SAMPLE) excluded.push(address);
            }
            continue;
          }
          const next = sum + cell.numeric;
          correction +=
            Math.abs(sum) >= Math.abs(cell.numeric) ? sum - next + cell.numeric : cell.numeric - next + sum;
          sum = next;
          count++;
          continue;
        }
        if (opts.mode === "search") {
          if (cell.text.includes(opts.query!) || cell.formula?.includes(opts.query!))
            output.write((output.length ? "\n" : "") + `${name}!${address}`);
          continue;
        }
        const formula = cell.formula ? ` (=${cell.formula}, ${cell.issue ?? "缓存值，未重算"})` : "";
        output.write(`\n${address}: ${JSON.stringify(cell.text)}${formula}`);
      }
    };
    const finish = () => {
      const size = `${lastRow} 行 × ${lastCol} 列`;
      const area = opts.range
        ? `${columnName(c1)}${r1}:${columnName(c2)}${r2}`
        : lastRow && lastCol
          ? `A1:${columnName(lastCol)}${lastRow}`
          : "empty";
      const target = `${name}!${area}`;
      locations.push(target);
      out.catalog.push(`${name}: ${size}`);
      if (opts.mode === "catalog" || opts.layer === "image") return;
      // A requested window may extend into blank cells or cover a floating chart.
      // Report the used dimensions without treating a complete read as data loss.
      if (opts.range && opts.mode === "read" && (r2 > lastRow || c2 > lastCol))
        output.write(`\n${target}: 单元格已用范围为 ${size}，范围外没有单元格数据。`);
      if (aggregate) {
        if (!Number.isFinite(sum + correction)) throw new Error("合计超出可计算范围");
        if (output.length) output.write("\n");
        output.write(
          JSON.stringify({
            range: target,
            filter: filter ?? null,
            rows: matchingRows,
            count,
            sum: sum + correction,
            basis: "非空行中数值单元格之和，公式仅使用缓存值，未重算，非数值不计入",
            cached,
            formulas,
            formulasTotal,
            ...(formulasTotal > formulas.length ? { formulasTruncated: true } : {}),
            excluded,
            excludedTotal,
            ...(excludedTotal > excluded.length ? { excludedTruncated: true } : {}),
          })
        );
      }
    };
    return { row, finish };
  }
  async function consumeXlsxBuffer(raw: Buffer): Promise<void> {
    const zip = await loadBoundedOfficeZip(raw);
    const tracker = { totalUncompressedBytes: 0 };
    const empty = new EmptyFormulaCaches();
    // ExcelJS also inflates media and auxiliary entries. Validate before giving it the archive.
    for (const entry of Object.values(zip.files)) {
      opts.signal?.throwIfAborted();
      if (entry.dir) continue;
      if (/\.(xml|rels)$/i.test(entry.name)) {
        empty.inspect(entry.name, await readBoundedZipText(entry, tracker));
      } else {
        await readBoundedZipBuffer(entry, tracker, MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES);
      }
    }
    let book: ExcelJS.Workbook | null = null;
    try {
      const candidate = new ExcelJS.Workbook();
      await candidate.xlsx.load(raw as unknown as ExcelJS.Buffer);
      empty.apply(candidate);
      if (candidate.worksheets.length > 0) book = candidate;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      book = null;
    }
    if (book) {
      out.sheets = book.worksheets.map((ws) => ws.name);
      let figure = 0;
      for (const ws of book.worksheets) {
        opts.signal?.throwIfAborted();
        const selected = !sheet || sheet.toLowerCase() === ws.name.toLowerCase();
        for (const image of ws.getImages()) {
          figure++;
          const { col, row } = extractExcelJsImageCoords(image);
          if (!selected || !inRows(row) || col < c1 || col > c2) continue;
          out.figures.push({
            number: figure,
            label: `${ws.name}!${columnName(col)}${row}`,
            load: async () => {
              const bytes = book.getImage(Number(image.imageId))?.buffer;
              if (!bytes) throw new Error("缺少工作簿图片");
              return Buffer.from(bytes);
            },
          });
        }
        if (!selected) continue;
        const table = visit(ws.name);
        ws.eachRow((row, number) => {
          const cells: Cell[] = [];
          row.eachCell((cell, col) => {
            if (cell.type !== ExcelJS.ValueType.Merge) cells.push(extractExcelJsCell(cell, col));
          });
          table.row(number, cells);
        });
        table.finish();
      }
    } else {
      const fallbackSheets = await parseXlsxOoxmlFallback(zip, {
        signal: opts.signal,
        includeImages: true,
      });
      out.sheets = fallbackSheets.map((ws) => ws.name);
      let figure = 0;
      for (const ws of fallbackSheets) {
        opts.signal?.throwIfAborted();
        const selected = !sheet || sheet.toLowerCase() === ws.name.toLowerCase();
        for (const image of ws.images) {
          figure++;
          if (!selected || !inRows(image.row) || image.col < c1 || image.col > c2) continue;
          out.figures.push({
            number: figure,
            label: `${ws.name}!${columnName(image.col)}${image.row}`,
            load: image.load,
          });
        }
        if (!selected) continue;
        const table = visit(ws.name);
        const rowNumbers = [...ws.rows.keys()].sort((a, b) => a - b);
        for (const number of rowNumbers) {
          const cells = ws.rows.get(number);
          if (cells?.length) table.row(number, cells);
        }
        table.finish();
      }
    }
  }

  if (ext === ".xlsx" || ext === ".xlsm") {
    const raw = await readFile(opts.filePath, { signal: opts.signal });
    await consumeXlsxBuffer(raw);
  } else if (ext === ".xls") {
    const raw = await readFile(opts.filePath, { signal: opts.signal });
    let parsed: ReturnType<typeof parseLegacyXlsBuffer> | null = null;
    try {
      parsed = parseLegacyXlsBuffer(raw);
    } catch (err) {
      if (err instanceof LegacyXlsNeedsSofficeError) {
        const converted = await convertLegacyOfficeViaSoffice(opts.filePath, "xlsx", opts.signal);
        await consumeXlsxBuffer(converted);
      } else {
        throw err;
      }
    }
    if (parsed) {
      if (parsed.format === "ooxml-zip") {
        await consumeXlsxBuffer(raw);
      } else {
        out.sheets = parsed.sheets.map((ws) => ws.name);
        for (const ws of parsed.sheets) {
          opts.signal?.throwIfAborted();
          const selected = !sheet || sheet.toLowerCase() === ws.name.toLowerCase();
          if (!selected) continue;
          const table = visit(ws.name);
          const rowNumbers = [...ws.rows.keys()].sort((a, b) => a - b);
          for (const number of rowNumbers) {
            const cells = ws.rows.get(number);
            if (cells?.length) table.row(number, cells);
          }
          table.finish();
        }
      }
    }
  } else {
    const name = ext === ".tsv" ? "TSV" : "CSV";
    out.sheets = [name];
    if (!sheet || sheet.toUpperCase() === name) {
      const delim = ext === ".tsv" ? "\t" : ",";
      let table = visit(name);
      try {
        await parseDelimited(opts, delim, table.row);
      } catch (err) {
        if (!(err instanceof MidStreamEncodingFallbackError)) throw err;
        output = new DocumentTextWindow(opts);
        out.unavailable.length = 0;
        table = visit(name);
        await parseDelimited(opts, delim, table.row, "gb18030");
      }
      table.finish();
    }
  }
  if (!locations.length)
    throw new Error(`未找到工作表（可用工作表：${(out.sheets ?? []).join("、") || "无"}）`);
  out.location = locations.join(", ") + (filter ? ` filter=${JSON.stringify(filter)}` : "");
  if (opts.mode !== "catalog") output.finish(out);
  return out;
}
