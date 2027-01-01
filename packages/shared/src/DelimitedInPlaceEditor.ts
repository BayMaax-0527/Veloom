import { readFile, realpath, stat } from "node:fs/promises";
import { extname } from "node:path";
import { withPathWriteLock } from "./DirectoryWriteLock.js";
import { sniffDelimitedEncoding } from "./DocumentSpreadsheet.js";
import type { XlsxCellScalar, XlsxEditOp } from "./OfficeEditTypes.js";
import { type OfficeWrite, writeBufferAtomically } from "./OfficeXmlHelpers.js";
import { MAX_OFFICE_ARCHIVE_BYTES } from "./SafeOfficeZip.js";

const MAX_DELIMITED_ROWS = 1_048_576;
const MAX_DELIMITED_COLS = 16_384;

function colLettersToIndex0(letters: string): number {
  let num = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    num = num * 26 + (code - 64);
  }
  return num - 1;
}

function parseA1(cellRef: string): { row: number; col: number } {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(cellRef.trim());
  if (!m) throw new Error(`无效的单元格坐标：${cellRef}`);
  const col = colLettersToIndex0(m[1]!);
  const row = Number.parseInt(m[2]!, 10) - 1;
  if (
    col < 0 ||
    col >= MAX_DELIMITED_COLS ||
    !Number.isSafeInteger(row) ||
    row < 0 ||
    row >= MAX_DELIMITED_ROWS
  ) {
    throw new Error(`单元格坐标超出范围：${cellRef}`);
  }
  return { row, col };
}

type DelimitedEncoding = "utf-8" | "utf-16le" | "utf-16be" | "gb18030";

function decodeDelimited(rawBuf: Buffer): {
  text: string;
  hasBom: boolean;
  eol: "\r\n" | "\n";
  encoding: DelimitedEncoding;
} {
  const sniffed = sniffDelimitedEncoding(rawBuf);
  let decoded: string;
  let encoding: DelimitedEncoding = "utf-8";
  if (sniffed === "utf-16le" || sniffed === "utf-16be") {
    encoding = sniffed;
    decoded = new TextDecoder(sniffed, { fatal: false, ignoreBOM: true }).decode(rawBuf);
  } else {
    try {
      decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBuf);
    } catch {
      try {
        encoding = "gb18030";
        decoded = new TextDecoder("gb18030", { fatal: false }).decode(rawBuf);
      } catch {
        decoded = rawBuf.toString("utf8");
      }
    }
  }
  const hasBom = decoded.charCodeAt(0) === 0xfeff;
  const text = hasBom ? decoded.slice(1) : decoded;
  const eol: "\r\n" | "\n" = text.includes("\r\n") ? "\r\n" : "\n";
  return { text, hasBom, eol, encoding };
}

function encodeDelimited(text: string, encoding: DelimitedEncoding, hasBom: boolean): Buffer {
  if (encoding === "utf-16le") {
    const content = (hasBom ? "\uFEFF" : "") + text;
    return Buffer.from(content, "utf16le");
  }
  if (encoding === "utf-16be") {
    const content = (hasBom ? "\uFEFF" : "") + text;
    const le = Buffer.from(content, "utf16le");
    for (let i = 0; i + 1 < le.length; i += 2) {
      const tmp = le[i]!;
      le[i] = le[i + 1]!;
      le[i + 1] = tmp;
    }
    return le;
  }
  // When converting legacy GB18030 to UTF-8, emit a UTF-8 BOM so Windows Excel opens it without mojibake.
  const emitBom = hasBom || encoding === "gb18030";
  return Buffer.from((emitBom ? "\uFEFF" : "") + text, "utf8");
}

function parseDelimited(text: string, delimiter: "," | "\t"): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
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
      row.push(field);
      field = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else if (ch === "\n" || ch === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (inQuotes) {
    throw new Error("表格存在未闭合的引号");
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function scalarToCsvCell(value: XlsxCellScalar | undefined, formula?: string): string {
  if (typeof formula === "string" && formula.trim()) {
    const expr = formula.trim();
    return expr.startsWith("=") ? expr : `=${expr}`;
  }
  if (value === null || value === undefined) return "";
  return String(value);
}

/** RFC 4180 serializer preserving embedded commas/tabs, quotes, and newlines. */
export function serializeDelimitedRows(
  rows: readonly (readonly string[])[],
  delimiter: "," | "\t",
  eol: "\r\n" | "\n" = "\n"
): string {
  const quoteField = (raw: string): string => {
    const val = String(raw ?? "");
    const needsQuote =
      val.includes(delimiter) || val.includes('"') || val.includes("\n") || val.includes("\r");
    return needsQuote ? `"${val.replaceAll('"', '""')}"` : val;
  };
  return rows.map((row) => row.map(quoteField).join(delimiter)).join(eol) + (rows.length > 0 ? eol : "");
}

export interface DelimitedInPlaceEditResult {
  written?: OfficeWrite;
  ok: boolean;
  path: string;
  appliedOps: number;
  requestedOps: number;
  skippedOps: number[];
  summary: string;
}

export async function editDelimitedBuffer(
  rawBuf: Buffer,
  ext: ".csv" | ".tsv",
  ops: XlsxEditOp[]
): Promise<Omit<DelimitedInPlaceEditResult, "path"> & { buffer: Buffer }> {
  const delimiter: "," | "\t" = ext === ".tsv" ? "\t" : ",";
  const { text, hasBom, eol, encoding } = decodeDelimited(rawBuf);
  const rows = parseDelimited(text, delimiter);
  const maxWidth = () => rows.reduce((max, r) => Math.max(max, r.length), 0);
  const summaryParts: string[] = [];
  const skippedOps: number[] = [];

  for (const [index, op] of ops.entries()) {
    if (!op || typeof op !== "object") {
      skippedOps.push(index + 1);
      continue;
    }
    if (op.op === "set_cell") {
      const { row, col } = parseA1(op.cell);
      while (rows.length <= row) rows.push([]);
      const targetRow = rows[row]!;
      while (targetRow.length <= col) targetRow.push("");
      targetRow[col] = scalarToCsvCell(op.value, op.formula);
      summaryParts.push(op.cell.trim().toUpperCase());
      continue;
    }
    if (op.op === "append_rows") {
      if (!Array.isArray(op.rows) || op.rows.length === 0) {
        skippedOps.push(index + 1);
        continue;
      }
      for (const r of op.rows) {
        rows.push(r.map((cell) => scalarToCsvCell(cell)));
      }
      summaryParts.push(`追加 ${op.rows.length} 行`);
      continue;
    }
    if (op.op === "insert_rows") {
      const beforeRow = Math.floor(Number(op.beforeRow ?? op.startRow));
      if (!Number.isSafeInteger(beforeRow) || beforeRow < 1) {
        throw new Error("insert_rows 需要有效的 1-based beforeRow");
      }
      const insertIdx = beforeRow - 1;
      if (insertIdx > rows.length) {
        if (insertIdx - rows.length > 2000) {
          throw new Error("insert_rows 目标行超出当前表尾过多");
        }
        const width = Math.max(1, maxWidth());
        while (rows.length < insertIdx) rows.push(new Array<string>(width).fill(""));
      }
      const insertAt = insertIdx;
      if (Array.isArray(op.rows) && op.rows.length > 0) {
        const mapped = op.rows.map((r) => r.map((cell) => scalarToCsvCell(cell)));
        rows.splice(insertAt, 0, ...mapped);
        summaryParts.push(`在第 ${beforeRow} 行前插入 ${mapped.length} 行`);
      } else {
        const count = Math.floor(Number(op.count ?? 1));
        if (!Number.isSafeInteger(count) || count < 1 || count > 2000) {
          throw new Error("插入行数无效");
        }
        const width = Math.max(1, maxWidth());
        const blanks = Array.from({ length: count }, () => new Array<string>(width).fill(""));
        rows.splice(insertAt, 0, ...blanks);
        summaryParts.push(`在第 ${beforeRow} 行前插入 ${count} 行`);
      }
      continue;
    }
    if (op.op === "delete_rows") {
      const startRow = Math.floor(Number(op.startRow));
      const count = Math.floor(Number(op.count ?? 1));
      if (!Number.isSafeInteger(startRow) || startRow < 1 || !Number.isSafeInteger(count) || count < 1) {
        throw new Error("delete_rows 参数无效");
      }
      const startIdx = startRow - 1;
      if (startIdx >= rows.length) {
        skippedOps.push(index + 1);
        continue;
      }
      rows.splice(startIdx, count);
      summaryParts.push(`删除第 ${startRow} 行起共 ${count} 行`);
      continue;
    }
    if (op.op === "insert_cols") {
      const beforeCol = Math.floor(Number(op.beforeCol));
      const count = Math.floor(Number(op.count ?? 1));
      if (
        !Number.isSafeInteger(beforeCol) ||
        beforeCol < 1 ||
        !Number.isSafeInteger(count) ||
        count < 1 ||
        count > 500
      ) {
        throw new Error("insert_cols 参数无效");
      }
      const insertAt = beforeCol - 1;
      const blanks = new Array<string>(count).fill("");
      for (const r of rows) {
        while (r.length < insertAt) r.push("");
        r.splice(insertAt, 0, ...blanks);
      }
      summaryParts.push(`在第 ${beforeCol} 列前插入 ${count} 列`);
      continue;
    }
    if (op.op === "delete_cols") {
      const startCol = Math.floor(Number(op.startCol));
      const count = Math.floor(Number(op.count ?? 1));
      if (!Number.isSafeInteger(startCol) || startCol < 1 || !Number.isSafeInteger(count) || count < 1) {
        throw new Error("delete_cols 参数无效");
      }
      const startIdx = startCol - 1;
      for (const r of rows) {
        if (startIdx < r.length) r.splice(startIdx, count);
      }
      summaryParts.push(`删除第 ${startCol} 列起共 ${count} 列`);
      continue;
    }
    throw new Error(`CSV/TSV 不支持操作：${String((op as { op?: unknown }).op ?? "unknown")}`);
  }

  const appliedOps = summaryParts.length;
  const serialized = serializeDelimitedRows(rows, delimiter, eol);
  return {
    ok: appliedOps > 0,
    buffer: appliedOps > 0 ? encodeDelimited(serialized, encoding, hasBom) : rawBuf,
    appliedOps,
    requestedOps: ops.length,
    skippedOps,
    summary:
      (summaryParts.join("；") || "表格未变更") +
      (skippedOps.length ? `；未执行第 ${skippedOps.join("、")} 项` : ""),
  };
}

export async function editDelimitedInPlace(
  filePath: string,
  ops: XlsxEditOp[],
  recheck?: () => Promise<void>
): Promise<DelimitedInPlaceEditResult> {
  const ext = extname(filePath).toLowerCase();
  if (ext !== ".csv" && ext !== ".tsv") {
    throw new Error("仅支持 .csv 或 .tsv 文本表格");
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error("请至少提供一项表格修改操作 (ops)");
  }
  const resolved = await realpath(filePath);
  return withPathWriteLock(resolved, async () => {
    await recheck?.();
    const info = await stat(resolved);
    if (info.size > MAX_OFFICE_ARCHIVE_BYTES) {
      throw new Error(
        `表格文件体积过大（${Math.round(info.size / (1024 * 1024))} MB），超出 32 MB 原地编辑安全上限`
      );
    }
    const { buffer, ...result } = await editDelimitedBuffer(await readFile(resolved), ext, ops);
    if (result.appliedOps > 0) {
      result.written = await writeBufferAtomically(resolved, buffer, recheck);
    }
    return { path: resolved, ...result };
  });
}
