import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import ExcelJS from "exceljs";
import mammoth from "mammoth";
import { parseMindMapJson, serializeMindMapToPlaybook } from "./Mindmap.js";
import { resolveProjectPath } from "./ProjectFiles.js";
import { loadBoundedOfficeZip, readBoundedZipText, type ZipByteTracker } from "./SafeOfficeZip.js";
import {
  isBlockedSensitiveHostPath,
  isProtectedSensitiveFile,
  resolveTrustedExternalPath,
} from "./SecurityRules.js";

const execFileAsync = promisify(execFile);

const MAX_READABLE_DOC_BYTES = 40 * 1024 * 1024;
const MAX_READABLE_TEXT_BYTES = 20 * 1024 * 1024;
const DEFAULT_READ_DOC_MAX_CHARS = 16_000;
const MIN_READ_DOC_MAX_CHARS = 200;
const MAX_READ_DOC_MAX_CHARS = 32_000;

function expandTildePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function isContainedWithin(targetReal: string, rootReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export async function resolveAuthorizedReadTarget(params: {
  rawPath: string;
  projectRoot: string;
  authorizedLocalPaths?: Iterable<string>;
  trustedExternalReadDirs?: string[];
  protectedFilePatterns?: string[];
  dataDir?: string | null;
}): Promise<string> {
  const raw = expandTildePath(String(params.rawPath ?? ""));
  if (!raw) {
    throw new Error("请提供有效的文件路径 path");
  }
  const rawProt = isProtectedSensitiveFile(raw, params.protectedFilePatterns);
  if (rawProt.protected) {
    throw new Error(
      `拒绝读取敏感文件（命中保护规则「${rawProt.matchedRule}」；可在设置 → 权限与安全中调整）`
    );
  }

  let resolvedTarget: string | null = null;
  try {
    resolvedTarget = await resolveProjectPath(params.projectRoot, raw, false);
  } catch (projectErr) {
    const candidate = isAbsolute(raw) ? resolve(raw) : resolve(params.projectRoot, raw);
    const realCandidate = await realpath(candidate).catch(() => null);
    if (realCandidate && params.authorizedLocalPaths) {
      for (const entry of params.authorizedLocalPaths) {
        if (!entry) continue;
        const realAuth = await realpath(entry).catch(() => resolve(entry));
        if (realCandidate === realAuth || isContainedWithin(realCandidate, realAuth)) {
          resolvedTarget = realCandidate;
          break;
        }
      }
    }
    if (!resolvedTarget) {
      resolvedTarget = await resolveTrustedExternalPath(
        raw,
        params.trustedExternalReadDirs,
        params.projectRoot
      );
    }
    if (!resolvedTarget) {
      throw projectErr;
    }
  }

  const resolvedProt = isProtectedSensitiveFile(resolvedTarget, params.protectedFilePatterns);
  if (resolvedProt.protected) {
    throw new Error(`拒绝读取敏感文件（命中保护规则「${resolvedProt.matchedRule}」）`);
  }
  const hostBlocked = isBlockedSensitiveHostPath({
    realTargetPath: resolvedTarget,
    dataDir: params.dataDir,
    allowedDataSubdirs: [params.projectRoot],
    protectedFilePatterns: params.protectedFilePatterns,
  });
  if (hostBlocked.blocked) {
    throw new Error(`拒绝读取受保护路径（${hostBlocked.reason}）`);
  }
  return resolvedTarget;
}

function safeCodePoint(code: number, fallback: string): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return fallback;
  return String.fromCodePoint(code);
}

function decodeXmlText(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => safeCodePoint(parseInt(hex, 16), m))
    .replace(/&#(\d+);/g, (m, dec) => safeCodePoint(parseInt(dec, 10), m))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseDelimitedText(rawText: string, delimiter: "," | "\t"): string[][] {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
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
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function formatExcelCellValue(cell: ExcelJS.Cell): string {
  const val = cell.value;
  if (val === null || val === undefined) return "";
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") return String(val);
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  if (typeof val === "object") {
    if ("result" in val && val.result !== undefined && val.result !== null) {
      if (val.result instanceof Date) return val.result.toISOString().slice(0, 10);
      if (typeof val.result === "object" && "error" in val.result && typeof val.result.error === "string") {
        return val.result.error;
      }
      return String(val.result);
    }
    if ("formula" in val && typeof val.formula === "string" && val.formula.trim()) {
      const f = val.formula.trim();
      return f.startsWith("=") ? f : `=${f}`;
    }
    if ("richText" in val && Array.isArray(val.richText)) {
      return val.richText.map((p) => p.text ?? "").join("");
    }
    if ("text" in val && typeof val.text === "string") return val.text;
  }
  try {
    return cell.text ?? String(val);
  } catch {
    return "";
  }
}

async function extractPdfDocumentText(
  filePath: string,
  startPage?: number,
  endPage?: number
): Promise<{ text: string; totalPages: number; pageRange: [number, number] }> {
  const buf = await readFile(filePath);
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, verbosity: 0 });
  try {
    const doc = await task.promise;
    const totalPages = doc.numPages;
    if (totalPages <= 0) {
      return { text: "", totalPages: 0, pageRange: [0, 0] };
    }
    const from = Math.max(1, Math.min(totalPages, Math.floor(Number(startPage) || 1)));
    const defaultEnd = Math.min(totalPages, from + 29);
    const to = Math.max(from, Math.min(totalPages, Math.floor(Number(endPage) || defaultEnd)));
    const chunks: string[] = [];
    for (let pageNo = from; pageNo <= to; pageNo += 1) {
      const page = await doc.getPage(pageNo);
      const content = await page.getTextContent();
      const pageText = content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      page.cleanup();
      chunks.push(`[第 ${pageNo} 页 / 共 ${totalPages} 页]\n${pageText || "（本页无内嵌文字层）"}`);
    }
    return { text: chunks.join("\n\n"), totalPages, pageRange: [from, to] };
  } finally {
    await task.destroy();
  }
}

async function extractWordDocumentText(filePath: string, ext: string): Promise<string> {
  if (ext === ".doc") {
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("/usr/bin/textutil", ["-convert", "txt", "-stdout", filePath], {
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      return stdout.trim();
    }
    throw new Error("旧版 .doc 二进制文档暂不支持直接提取，请先另存为 .docx");
  }
  const rawBuf = await readFile(filePath);
  const zip = await loadBoundedOfficeZip(rawBuf);
  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  for (const name of Object.keys(zip.files)) {
    if (name.endsWith(".xml") || name.endsWith(".rels")) {
      const f = zip.file(name);
      if (f) await readBoundedZipText(f, tracker);
    }
  }
  const htmlRes = await mammoth.convertToHtml({ buffer: rawBuf });
  const html = htmlRes.value || "";
  if (html.trim()) {
    const cleaned = decodeXmlText(
      html
        .replace(
          /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
          (_m, lvl, inner) => `\n${"#".repeat(Number(lvl))} ${inner}\n`
        )
        .replace(/<li\b[^>]*>/gi, "\n• ")
        .replace(/<\/tr>/gi, "\n")
        .replace(/<(?:td|th)\b[^>]*>/gi, " | ")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(?:p|div|table|ul|ol)>/gi, "\n")
        .replace(/<[^>]+>/g, "")
    )
      .split(/\r?\n/)
      .map((line) =>
        line
          .replace(/[ \t]+/g, " ")
          .replace(/^\|\s*/, "")
          .trim()
      )
      .filter(Boolean)
      .join("\n");
    if (cleaned) return cleaned;
  }
  const raw = await mammoth.extractRawText({ buffer: rawBuf });
  return (raw.value || "").trim();
}

function extractPptParagraphs(xmlFragment: string): string {
  const paraRe = /<a:p(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:p>/g;
  const paragraphs: string[] = [];
  let pMatch: RegExpExecArray | null;
  while ((pMatch = paraRe.exec(xmlFragment)) !== null) {
    const tRe = /<a:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:t>/g;
    let tMatch: RegExpExecArray | null;
    const parts: string[] = [];
    while ((tMatch = tRe.exec(pMatch[1]!)) !== null) {
      parts.push(decodeXmlText(tMatch[1]!));
    }
    const line = parts.join("").trim();
    if (line) paragraphs.push(line);
  }
  return paragraphs.join("\n");
}

function normalizePptZipTarget(rawTarget: string, baseDir = "ppt"): string {
  const trimmed = rawTarget.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) return trimmed.replace(/^\/+/, "");
  const stripped = trimmed.replace(/^\.\//, "");
  if (stripped.startsWith("ppt/")) return stripped;
  if (stripped.startsWith("../")) return `ppt/${stripped.replace(/^(?:\.\.\/)+/, "")}`;
  return `${baseDir.replace(/\/+$/, "")}/${stripped}`;
}

async function extractPptxDocumentText(
  filePath: string,
  startSlide?: number,
  endSlide?: number
): Promise<{ text: string; totalPages: number; pageRange: [number, number] }> {
  const rawBuf = await readFile(filePath);
  const zip = await loadBoundedOfficeZip(rawBuf);
  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  let slideFiles: string[] = [];
  const presEntry = zip.file("ppt/presentation.xml");
  const presRelsEntry = zip.file("ppt/_rels/presentation.xml.rels");
  if (presEntry && presRelsEntry) {
    const presXml = await readBoundedZipText(presEntry, tracker);
    const presRelsXml = await readBoundedZipText(presRelsEntry, tracker);
    const relMap = new Map<string, string>();
    const relRe = /<Relationship\b([^>]*)\/?>/g;
    let rm: RegExpExecArray | null;
    while ((rm = relRe.exec(presRelsXml)) !== null) {
      const id = /\bId="([^"]+)"/.exec(rm[1]!)?.[1];
      const target = /\bTarget="([^"]+)"/.exec(rm[1]!)?.[1];
      if (id && target) relMap.set(id, target);
    }
    const sldRe = /<p:sldId\b([^>]*)\/?>/g;
    let sm: RegExpExecArray | null;
    while ((sm = sldRe.exec(presXml)) !== null) {
      const rId = /\br:id="([^"]+)"/.exec(sm[1]!)?.[1];
      const target = rId ? relMap.get(rId) : undefined;
      if (target) {
        const normalized = normalizePptZipTarget(target, "ppt");
        if (normalized && zip.file(normalized)) slideFiles.push(normalized);
      }
    }
  }
  if (slideFiles.length === 0) {
    slideFiles = Object.keys(zip.files)
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
      .sort((a, b) => {
        const na = Number(/slide(\d+)\.xml$/.exec(a)?.[1] ?? 0);
        const nb = Number(/slide(\d+)\.xml$/.exec(b)?.[1] ?? 0);
        return na - nb;
      });
  }
  const totalPages = slideFiles.length;
  if (totalPages === 0) return { text: "", totalPages: 0, pageRange: [0, 0] };

  const from = Math.max(1, Math.min(totalPages, Math.floor(Number(startSlide) || 1)));
  const to = Math.max(from, Math.min(totalPages, Math.floor(Number(endSlide) || totalPages)));
  const blocks: string[] = [];

  for (let idx = from - 1; idx < to; idx += 1) {
    const slidePath = slideFiles[idx]!;
    const entry = zip.file(slidePath);
    if (!entry) continue;
    const xml = await readBoundedZipText(entry, tracker);
    const lines: string[] = [];
    const spRe = /<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g;
    let sp: RegExpExecArray | null;
    while ((sp = spRe.exec(xml)) !== null) {
      const text = extractPptParagraphs(sp[1]!);
      if (text) lines.push(text);
    }
    const gfRe = /<p:graphicFrame\b[^>]*>([\s\S]*?)<\/p:graphicFrame>/g;
    let gf: RegExpExecArray | null;
    while ((gf = gfRe.exec(xml)) !== null) {
      if (!gf[1]!.includes("<a:tbl")) continue;
      const trRe = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g;
      let tr: RegExpExecArray | null;
      while ((tr = trRe.exec(gf[1]!)) !== null) {
        const cells: string[] = [];
        const tcRe = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g;
        let tc: RegExpExecArray | null;
        while ((tc = tcRe.exec(tr[1]!)) !== null) {
          cells.push(extractPptParagraphs(tc[1]!).replace(/\s+/g, " "));
        }
        if (cells.length > 0) lines.push(`| ${cells.join(" | ")} |`);
      }
    }

    const slideName = basename(slidePath);
    const relEntry = zip.file(`ppt/slides/_rels/${slideName}.rels`);
    if (relEntry) {
      const relXml = await readBoundedZipText(relEntry, tracker);
      const noteMatch = /Target="([^"]*notesSlides\/notesSlide\d+\.xml)"/.exec(relXml);
      if (noteMatch?.[1]) {
        const cleanNote = normalizePptZipTarget(noteMatch[1], "ppt/slides");
        const noteEntry = zip.file(cleanNote);
        if (noteEntry) {
          const noteText = extractPptParagraphs(await readBoundedZipText(noteEntry, tracker));
          if (noteText) lines.push(`演讲备注：${noteText}`);
        }
      }
    }

    blocks.push(`### 第 ${idx + 1} 页 / 共 ${totalPages} 页\n${lines.join("\n") || "（空白幻灯片）"}`);
  }

  return { text: blocks.join("\n\n"), totalPages, pageRange: [from, to] };
}

async function extractSpreadsheetDocumentText(
  filePath: string,
  ext: string,
  targetSheet?: string
): Promise<{ text: string; sheets: string[] }> {
  if (ext === ".csv" || ext === ".tsv") {
    const rawBuf = await readFile(filePath);
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(rawBuf);
    } catch {
      decoded = new TextDecoder("gb18030", { fatal: false }).decode(rawBuf);
    }
    const rows = parseDelimitedText(decoded, ext === ".tsv" ? "\t" : ",");
    const name = ext === ".tsv" ? "TSV" : "CSV";
    const lines = rows.map((r) => `| ${r.map((c) => c.replace(/[\r\n|]+/g, " ").trim()).join(" | ")} |`);
    return {
      sheets: [name],
      text: `### 工作表：${name}（共 ${rows.length} 行）\n${lines.join("\n")}`,
    };
  }

  const rawBuf = await readFile(filePath);
  const zip = await loadBoundedOfficeZip(rawBuf);
  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  for (const name of Object.keys(zip.files)) {
    if (name.endsWith(".xml") || name.endsWith(".rels")) {
      const f = zip.file(name);
      if (f) await readBoundedZipText(f, tracker);
    }
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(rawBuf as unknown as ExcelJS.Buffer);
  const sheetNames = wb.worksheets.map((ws) => ws.name);
  const wanted = targetSheet?.trim().toLowerCase();
  const selected = wanted ? wb.worksheets.filter((ws) => ws.name.toLowerCase() === wanted) : wb.worksheets;
  if (wanted && selected.length === 0) {
    throw new Error(`未找到工作表「${targetSheet}」（可用工作表：${sheetNames.join("、") || "无"}）`);
  }

  const sections: string[] = [];
  const MAX_SHEET_NONEMPTY_ROWS = 4000;
  const MAX_TOTAL_SHEET_CHARS = 500_000;
  let totalChars = 0;
  for (const ws of selected) {
    if (totalChars >= MAX_TOTAL_SHEET_CHARS) break;
    const lines: string[] = [`### 工作表：${ws.name}（共 ${ws.rowCount} 行 × ${ws.columnCount} 列）`];
    const colCount = Math.min(60, Math.max(1, ws.columnCount));
    let emittedRows = 0;
    let truncatedRows = false;
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (emittedRows >= MAX_SHEET_NONEMPTY_ROWS || totalChars >= MAX_TOTAL_SHEET_CHARS) {
        truncatedRows = true;
        return;
      }
      const cells: string[] = [];
      let nonEmpty = false;
      let lastNonEmptyCol = 0;
      for (let c = 1; c <= colCount; c += 1) {
        const val = formatExcelCellValue(row.getCell(c))
          .replace(/[\r\n|]+/g, " ")
          .trim();
        if (val) {
          nonEmpty = true;
          lastNonEmptyCol = c;
        }
        cells.push(val);
      }
      if (nonEmpty) {
        const trimmedLine = `${rowNumber}: | ${cells.slice(0, lastNonEmptyCol).join(" | ")} |`;
        lines.push(trimmedLine);
        emittedRows += 1;
        totalChars += trimmedLine.length + 1;
      }
    });
    if (truncatedRows) {
      lines.push(`…（工作表「${ws.name}」有效行较多，已按上限截断，可按工作表名分页读取）`);
    }
    sections.push(lines.join("\n"));
  }
  return { sheets: sheetNames, text: sections.join("\n\n") };
}

export interface StructuredDocumentReadResult {
  path: string;
  kind: "pdf" | "word" | "ppt" | "spreadsheet" | "mindmap" | "text";
  totalChars: number;
  offset: number;
  returnedChars: number;
  nextOffset: number | null;
  hasMore: boolean;
  totalPages?: number;
  pageRange?: [number, number];
  sheets?: string[];
  text: string;
}

export async function readStructuredDocument(params: {
  filePath: string;
  startPage?: number;
  endPage?: number;
  sheet?: string;
  offset?: number;
  maxChars?: number;
}): Promise<StructuredDocumentReadResult> {
  const info = await stat(params.filePath);
  if (!info.isFile()) {
    throw new Error("目标路径不是文件");
  }
  if (info.size > MAX_READABLE_DOC_BYTES) {
    throw new Error(`文件体积超过 40 MB 读取上限（当前 ${Math.round(info.size / (1024 * 1024))} MB）`);
  }

  const ext = extname(params.filePath).toLowerCase();
  const maxChars = Math.max(
    MIN_READ_DOC_MAX_CHARS,
    Math.min(MAX_READ_DOC_MAX_CHARS, Math.floor(Number(params.maxChars) || DEFAULT_READ_DOC_MAX_CHARS))
  );
  const rawOffset = Math.max(0, Math.floor(Number(params.offset) || 0));

  let kind: StructuredDocumentReadResult["kind"] = "text";
  let fullText = "";
  let totalPages: number | undefined;
  let pageRange: [number, number] | undefined;
  let sheets: string[] | undefined;

  if (ext === ".pdf") {
    kind = "pdf";
    const res = await extractPdfDocumentText(params.filePath, params.startPage, params.endPage);
    fullText = res.text;
    totalPages = res.totalPages;
    pageRange = res.pageRange;
  } else if (ext === ".docx" || ext === ".doc") {
    kind = "word";
    fullText = await extractWordDocumentText(params.filePath, ext);
  } else if (ext === ".pptx") {
    kind = "ppt";
    const res = await extractPptxDocumentText(params.filePath, params.startPage, params.endPage);
    fullText = res.text;
    totalPages = res.totalPages;
    pageRange = res.pageRange;
  } else if (ext === ".xlsx" || ext === ".csv" || ext === ".tsv") {
    kind = "spreadsheet";
    const res = await extractSpreadsheetDocumentText(params.filePath, ext, params.sheet);
    fullText = res.text;
    sheets = res.sheets;
  } else if (ext === ".vmap" || params.filePath.toLowerCase().endsWith(".mindmap.json")) {
    kind = "mindmap";
    const raw = await readFile(params.filePath, "utf8");
    const doc = parseMindMapJson(raw, basename(params.filePath));
    fullText = serializeMindMapToPlaybook(doc);
  } else {
    if (info.size > MAX_READABLE_TEXT_BYTES) {
      throw new Error("文本文件超过 20 MB 读取上限");
    }
    const buf = await readFile(params.filePath);
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
      throw new Error(`暂不支持直接按文本解析二进制文件（${ext || "无扩展名"}）`);
    }
    fullText = buf.toString("utf8");
  }

  const totalChars = fullText.length;
  const safeOffset = Math.min(rawOffset, totalChars);
  const sliced = fullText.slice(safeOffset, safeOffset + maxChars);
  const nextOffset = safeOffset + sliced.length < totalChars ? safeOffset + sliced.length : null;
  const hasMorePages = Boolean(totalPages && pageRange && pageRange[1] < totalPages);

  return {
    path: params.filePath,
    kind,
    totalChars,
    offset: safeOffset,
    returnedChars: sliced.length,
    nextOffset,
    hasMore: nextOffset !== null || hasMorePages,
    ...(totalPages !== undefined ? { totalPages } : {}),
    ...(pageRange !== undefined ? { pageRange } : {}),
    ...(sheets !== undefined ? { sheets } : {}),
    text: sliced,
  };
}
