import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import ExcelJS from "exceljs";
import { DocumentTextWindow } from "./DocumentText.js";
import type { DocumentContent, DocumentReadOptions } from "./DocumentReadContract.js";
import {
  loadBoundedOfficeZip,
  readBoundedZipBuffer,
  readBoundedZipText,
  MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES,
} from "./SafeOfficeZip.js";
import { extractExcelJsCell, extractExcelJsImageCoords, parseXlsxOoxmlFallback } from "./SpreadsheetOoxml.js";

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
function selection(opts: DocumentReadOptions) {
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

// Consume logical rows rather than physical lines, including quoted newlines and escaped
// quotes split across chunks. Determine encoding before emitting any rows to avoid double counts.
async function parseDelimited(
  opts: DocumentReadOptions,
  delimiter: string,
  onRow: (row: number, cells: Cell[]) => void
) {
  const chunks = () => createReadStream(opts.filePath, { signal: opts.signal });
  let decoder = new TextDecoder("utf8", { fatal: true });
  try {
    for await (const chunk of chunks()) decoder.decode(chunk, { stream: true });
    decoder.decode();
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    decoder = new TextDecoder("gb18030", { fatal: true });
  }
  let row = 0;
  let fields: string[] = [];
  let field = "";
  let quoted = false,
    closing = false,
    cr = false;
  function emit() {
    fields.push(field);
    onRow(++row, fields.map(delimitedValue));
    field = "";
    fields = [];
  }
  function parse(text: string) {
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
  for await (const chunk of chunks()) parse(decoder.decode(chunk, { stream: true }));
  parse(decoder.decode());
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
  const filter = opts.filter;
  const filterColumn = filter ? columnIndex(filter.column) : undefined;
  const output = new DocumentTextWindow(opts);
  const locations: string[] = [];
  const aggregate = opts.mode === "aggregate";
  function visit(name: string) {
    let lastRow = 0,
      lastCol = 0,
      matchingRows = 0,
      count = 0,
      sum = 0,
      correction = 0,
      cached = 0;
    if (opts.mode === "read" && opts.layer !== "image")
      output.write((output.length ? "\n\n" : "") + `### 工作表：${name}（按源坐标列出所选单元格）`);
    const excluded: string[] = [];
    const formulas: string[] = [];
    const row = (number: number, cells: Cell[]) => {
      lastRow = Math.max(number, lastRow);
      lastCol = Math.max(lastCol, cells.at(-1)?.col ?? 0);
      if (number < r1 || number > r2 || opts.mode === "catalog" || opts.layer === "image") return;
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
            formulas.push(address);
            if (!cell.issue) cached++;
          }
          if (cell.numeric === undefined || !Number.isFinite(cell.numeric)) {
            if (cell.text || cell.issue) excluded.push(address);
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
      if (opts.range && (r2 > lastRow || c2 > lastCol))
        out.unavailable.push(`${target}: 超出工作表已用范围（${size}）`);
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
            excluded,
          })
        );
      }
    };
    return { row, finish };
  }
  if (ext === ".xlsx" || ext === ".xlsm") {
    const raw = await readFile(opts.filePath, { signal: opts.signal });
    const zip = await loadBoundedOfficeZip(raw);
    const tracker = { totalUncompressedBytes: 0 };
    // ExcelJS also inflates media and auxiliary entries. Validate before giving it the archive.
    for (const entry of Object.values(zip.files)) {
      opts.signal?.throwIfAborted();
      if (entry.dir) continue;
      if (/\.(xml|rels)$/i.test(entry.name)) {
        await readBoundedZipText(entry, tracker);
      } else {
        await readBoundedZipBuffer(entry, tracker, MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES);
      }
    }
    let book: ExcelJS.Workbook | null = null;
    try {
      const candidate = new ExcelJS.Workbook();
      await candidate.xlsx.load(raw as unknown as ExcelJS.Buffer);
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
          if (!selected || row < r1 || row > r2 || col < c1 || col > c2) continue;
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
          if (!selected || image.row < r1 || image.row > r2 || image.col < c1 || image.col > c2) continue;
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
  } else {
    const name = ext === ".tsv" ? "TSV" : "CSV";
    out.sheets = [name];
    if (!sheet || sheet.toUpperCase() === name) {
      const table = visit(name);
      await parseDelimited(opts, ext === ".tsv" ? "\t" : ",", table.row);
      table.finish();
    }
  }
  if (!locations.length) throw new Error(`未找到工作表（可用工作表：${out.sheets.join("、") || "无"}）`);
  out.location = locations.join(", ") + (filter ? ` filter=${JSON.stringify(filter)}` : "");
  if (opts.mode !== "catalog") output.finish(out);
  return out;
}
