import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import JSZip from "jszip";
import mammoth from "mammoth";
import type {
  OfficePreviewData,
  PdfRegionRect,
  PptBlockPreview,
  PptSlidePreview,
  WordBlockPreview,
} from "../../../packages/shared/src/Types.js";

const execFileAsync = promisify(execFile);
const MAX_PDF_BYTES = 40 * 1024 * 1024;

let cachedSofficePath: string | null | undefined = undefined;

async function findSofficeBinary(): Promise<string | null> {
  if (cachedSofficePath !== undefined) return cachedSofficePath;
  const candidates = [
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    "/opt/homebrew/bin/soffice",
    "/usr/local/bin/soffice",
  ];
  for (const p of candidates) {
    try {
      await access(p);
      cachedSofficePath = p;
      return p;
    } catch {
      // continue
    }
  }
  try {
    const { stdout } = await execFileAsync("/usr/bin/which", ["soffice"], { timeout: 2500 });
    const found = stdout.trim().split("\n")[0];
    cachedSofficePath = found || null;
  } catch {
    cachedSofficePath = null;
  }
  return cachedSofficePath;
}

async function tryConvertOfficeToPdfBase64(filePath: string, cacheDir: string): Promise<string | null> {
  const soffice = await findSofficeBinary();
  if (!soffice) return null;
  try {
    const info = await stat(filePath);
    const key = createHash("sha1")
      .update(`${filePath}:${info.mtimeMs}:${info.size}`)
      .digest("hex");
    await mkdir(cacheDir, { recursive: true });
    const cachedPdf = join(cacheDir, `${key}.pdf`);
    try {
      const buf = await readFile(cachedPdf);
      return buf.toString("base64");
    } catch {
      // cache miss
    }

    const workDir = join(cacheDir, `tmp-${key}`);
    await mkdir(workDir, { recursive: true });
    await execFileAsync(
      soffice,
      ["--headless", "--convert-to", "pdf", "--outdir", workDir, filePath],
      { timeout: 30_000 }
    );
    const stem = basename(filePath, extname(filePath));
    const generated = join(workDir, `${stem}.pdf`);
    await rename(generated, cachedPdf);
    const buf = await readFile(cachedPdf);
    return buf.toString("base64");
  } catch {
    return null;
  }
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function stripHtmlTags(html: string): string {
  return decodeXmlEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseMammothHtmlToBlocks(html: string): WordBlockPreview[] {
  const blocks: WordBlockPreview[] = [];
  let seq = 0;

  // Match top-level semantic elements produced by mammoth: h1-h6, p, ul, ol, table
  const tokenRegex = /<(h[1-6]|p|ul|ol|table)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(html)) !== null) {
    const tag = match[1].toLowerCase();
    const inner = match[2];

    if (tag.startsWith("h")) {
      const text = stripHtmlTags(inner);
      if (!text) continue;
      seq += 1;
      blocks.push({
        id: `wb-${seq}`,
        index: seq,
        type: "heading",
        level: Math.min(4, Math.max(1, Number(tag.slice(1)) || 1)),
        text,
      });
    } else if (tag === "p") {
      const text = stripHtmlTags(inner);
      if (!text) continue;
      seq += 1;
      blocks.push({
        id: `wb-${seq}`,
        index: seq,
        type: "paragraph",
        text,
      });
    } else if (tag === "ul" || tag === "ol") {
      const items: string[] = [];
      const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
      let li: RegExpExecArray | null;
      while ((li = liRe.exec(inner)) !== null) {
        const t = stripHtmlTags(li[1]);
        if (t) items.push(tag === "ol" ? `${items.length + 1}. ${t}` : `• ${t}`);
      }
      if (items.length === 0) continue;
      seq += 1;
      blocks.push({
        id: `wb-${seq}`,
        index: seq,
        type: "list",
        text: items.join("\n"),
      });
    } else if (tag === "table") {
      const rows: string[][] = [];
      const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
      let tr: RegExpExecArray | null;
      while ((tr = trRe.exec(inner)) !== null) {
        const rowCells: string[] = [];
        const cellRe = /<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi;
        let cell: RegExpExecArray | null;
        while ((cell = cellRe.exec(tr[1])) !== null) {
          rowCells.push(stripHtmlTags(cell[2]));
        }
        if (rowCells.length > 0) rows.push(rowCells);
      }
      if (rows.length === 0) continue;
      seq += 1;
      blocks.push({
        id: `wb-${seq}`,
        index: seq,
        type: "table",
        text: rows.map((r) => r.join(" | ")).join("\n"),
        rows,
      });
    }
  }

  return blocks;
}

export async function readWordBlocks(filePath: string): Promise<{ blocks: WordBlockPreview[]; warnings: string[] }> {
  const ext = extname(filePath).toLowerCase();
  const warnings: string[] = [];

  if (ext === ".doc") {
    try {
      const { stdout } = await execFileAsync("/usr/bin/textutil", ["-convert", "txt", "-stdout", filePath], {
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      const paras = stdout
        .split(/\r?\n+/)
        .map((s) => s.trim())
        .filter(Boolean);
      return {
        blocks: paras.map((text, idx) => ({
          id: `wb-${idx + 1}`,
          index: idx + 1,
          type: "paragraph",
          text,
        })),
        warnings,
      };
    } catch {
      return {
        blocks: [],
        warnings: ["旧版 .doc 格式解析失败，建议转为 .docx 或安装 LibreOffice 获得版式预览。"],
      };
    }
  }

  const result = await mammoth.convertToHtml({ path: filePath });
  const blocks = parseMammothHtmlToBlocks(result.value);
  if (blocks.length === 0) {
    const raw = await mammoth.extractRawText({ path: filePath });
    const paras = raw.value
      .split(/\r?\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      blocks: paras.map((text, idx) => ({
        id: `wb-${idx + 1}`,
        index: idx + 1,
        type: "paragraph",
        text,
      })),
      warnings,
    };
  }
  return { blocks, warnings };
}

function extractParagraphsFromXml(xmlFragment: string): string {
  const paraRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  const paragraphs: string[] = [];
  let pMatch: RegExpExecArray | null;
  while ((pMatch = paraRe.exec(xmlFragment)) !== null) {
    const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
    let tMatch: RegExpExecArray | null;
    const parts: string[] = [];
    while ((tMatch = tRe.exec(pMatch[1])) !== null) {
      parts.push(decodeXmlEntities(tMatch[1]));
    }
    const line = parts.join("").trim();
    if (line) paragraphs.push(line);
  }
  return paragraphs.join("\n");
}

function extractBoxFromXml(xmlFragment: string, slideW: number, slideH: number): PdfRegionRect | undefined {
  const xfrmMatch = /<a:xfrm\b[^>]*>([\s\S]*?)<\/a:xfrm>/.exec(xmlFragment);
  if (!xfrmMatch) return undefined;
  const offMatch = /<a:off\b[^>]*\bx="(-?\d+)"[^>]*\by="(-?\d+)"/.exec(xfrmMatch[1]);
  const extMatch = /<a:ext\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(xfrmMatch[1]);
  if (!offMatch || !extMatch || slideW <= 0 || slideH <= 0) return undefined;

  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  const x = clamp01(Number(offMatch[1]) / slideW);
  const y = clamp01(Number(offMatch[2]) / slideH);
  const w = clamp01(Number(extMatch[1]) / slideW);
  const h = clamp01(Number(extMatch[2]) / slideH);
  if (w < 0.02 || h < 0.02) return undefined;
  return { x, y, w, h };
}

export async function readPptxSlides(filePath: string): Promise<{
  slides: PptSlidePreview[];
  aspectRatio: number;
  warnings: string[];
}> {
  const buf = await readFile(filePath);
  const zip = await JSZip.loadAsync(buf);
  const warnings: string[] = [];

  // Default 16:9 EMU dimensions (12192000 x 6858000)
  let slideW = 12192000;
  let slideH = 6858000;
  let slidePaths: string[] = [];

  const presXml = await zip.file("ppt/presentation.xml")?.async("text");
  const presRelsXml = await zip.file("ppt/_rels/presentation.xml.rels")?.async("text");

  if (presXml) {
    const szMatch = /<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(presXml);
    if (szMatch) {
      slideW = Number(szMatch[1]) || slideW;
      slideH = Number(szMatch[2]) || slideH;
    }

    if (presRelsXml) {
      const relMap = new Map<string, string>();
      const relRe = /<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"/g;
      let rm: RegExpExecArray | null;
      while ((rm = relRe.exec(presRelsXml)) !== null) {
        relMap.set(rm[1], rm[2]);
      }
      const sldIdRe = /<p:sldId\b[^>]*\br:id="([^"]+)"/g;
      let sm: RegExpExecArray | null;
      while ((sm = sldIdRe.exec(presXml)) !== null) {
        const target = relMap.get(sm[1]);
        if (target) {
          const normalized = target.startsWith("ppt/") ? target : `ppt/${target.replace(/^\/+/, "")}`;
          slidePaths.push(normalized);
        }
      }
    }
  }

  if (slidePaths.length === 0) {
    slidePaths = Object.keys(zip.files)
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
      .sort((a, b) => {
        const na = Number(/slide(\d+)\.xml$/.exec(a)?.[1] ?? 0);
        const nb = Number(/slide(\d+)\.xml$/.exec(b)?.[1] ?? 0);
        return na - nb;
      });
  }

  const slides: PptSlidePreview[] = [];

  for (let i = 0; i < slidePaths.length; i += 1) {
    const slidePath = slidePaths[i];
    const slideXml = await zip.file(slidePath)?.async("text");
    if (!slideXml) continue;

    const blocks: PptBlockPreview[] = [];
    let slideTitle = "";

    // Shapes <p:sp>
    const spRe = /<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g;
    let spMatch: RegExpExecArray | null;
    let blockSeq = 0;
    while ((spMatch = spRe.exec(slideXml)) !== null) {
      const spXml = spMatch[1];
      const text = extractParagraphsFromXml(spXml);
      if (!text) continue;
      const isTitle = /<p:ph\b[^>]*type="(title|ctrTitle)"/.test(spXml);
      if (isTitle && !slideTitle) {
        slideTitle = text.split("\n")[0];
      }
      blockSeq += 1;
      blocks.push({
        id: `s${i + 1}-b${blockSeq}`,
        kind: isTitle ? "title" : "text",
        text,
        box: extractBoxFromXml(spXml, slideW, slideH),
      });
    }

    // Tables <p:graphicFrame> containing <a:tbl>
    const gfRe = /<p:graphicFrame\b[^>]*>([\s\S]*?)<\/p:graphicFrame>/g;
    let gfMatch: RegExpExecArray | null;
    while ((gfMatch = gfRe.exec(slideXml)) !== null) {
      const gfXml = gfMatch[1];
      if (!gfXml.includes("<a:tbl")) continue;
      const rows: string[][] = [];
      const trRe = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g;
      let tr: RegExpExecArray | null;
      while ((tr = trRe.exec(gfXml)) !== null) {
        const cells: string[] = [];
        const tcRe = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g;
        let tc: RegExpExecArray | null;
        while ((tc = tcRe.exec(tr[1])) !== null) {
          cells.push(extractParagraphsFromXml(tc[1]));
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) {
        blockSeq += 1;
        blocks.push({
          id: `s${i + 1}-b${blockSeq}`,
          kind: "table",
          text: rows.map((r) => r.join(" | ")).join("\n"),
          rows,
          box: extractBoxFromXml(gfXml, slideW, slideH),
        });
      }
    }

    // Speaker notes if linked
    let notes = "";
    const slideName = basename(slidePath);
    const slideRelsXml = await zip.file(`ppt/slides/_rels/${slideName}.rels`)?.async("text");
    if (slideRelsXml) {
      const noteRel = /Target="([^"]*notesSlides\/notesSlide\d+\.xml)"/.exec(slideRelsXml);
      if (noteRel) {
        const notePath = noteRel[1].replace(/^\.\.\//, "ppt/");
        const noteXml = await zip.file(notePath)?.async("text");
        if (noteXml) {
          notes = extractParagraphsFromXml(noteXml);
        }
      }
    }

    slides.push({
      slideNumber: i + 1,
      title: slideTitle || blocks[0]?.text.split("\n")[0]?.slice(0, 48) || `第 ${i + 1} 页幻灯片`,
      blocks,
      notes,
    });
  }

  return {
    slides,
    aspectRatio: slideH > 0 ? slideW / slideH : 16 / 9,
    warnings,
  };
}

export async function readOfficePreviewData(filePath: string, cacheDir: string): Promise<OfficePreviewData> {
  const ext = extname(filePath).toLowerCase();

  if (ext === ".pdf") {
    const info = await stat(filePath);
    if (info.size > MAX_PDF_BYTES) {
      throw new Error("PDF 文件超过 40 MB 预览上限");
    }
    const buf = await readFile(filePath);
    return {
      kind: "pdf",
      pdfBase64: buf.toString("base64"),
    };
  }

  if (ext === ".docx" || ext === ".doc") {
    const [parsed, pdfBase64] = await Promise.all([
      readWordBlocks(filePath),
      tryConvertOfficeToPdfBase64(filePath, cacheDir),
    ]);
    return {
      kind: "word",
      wordBlocks: parsed.blocks,
      pdfBase64: pdfBase64 ?? undefined,
      libreOfficeUsed: Boolean(pdfBase64),
      warnings: parsed.warnings,
    };
  }

  if (ext === ".pptx" || ext === ".ppt") {
    const pdfBase64 = await tryConvertOfficeToPdfBase64(filePath, cacheDir);
    if (ext === ".ppt") {
      return {
        kind: "ppt",
        pdfBase64: pdfBase64 ?? undefined,
        libreOfficeUsed: Boolean(pdfBase64),
        pptSlides: [],
        warnings: pdfBase64 ? [] : ["旧版 .ppt 二进制格式需要转为 .pptx 或安装 LibreOffice 以启用预览。"],
      };
    }
    const parsed = await readPptxSlides(filePath);
    return {
      kind: "ppt",
      pptSlides: parsed.slides,
      aspectRatio: parsed.aspectRatio,
      pdfBase64: pdfBase64 ?? undefined,
      libreOfficeUsed: Boolean(pdfBase64),
      warnings: parsed.warnings,
    };
  }

  throw new Error(`不支持的文档预览格式：${ext || "未知"}`);
}

export async function* readPdfPages(filePath: string, maxPages = Infinity) {
  const info = await stat(filePath);
  if (info.size <= 0 || info.size > MAX_PDF_BYTES) return;
  const buf = await readFile(filePath);
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, verbosity: 0 });
  try {
    const doc = await task.promise;
    for (let number = 1; number <= Math.min(doc.numPages, maxPages); number++) {
      const page = await doc.getPage(number);
      const content = await page.getTextContent();
      const text = content.items.map((item) => "str" in item ? item.str : "").join(" ").replace(/\s+/g, " ").trim();
      page.cleanup();
      yield { number, text, totalPages: doc.numPages };
    }
  } finally {
    await task.destroy();
  }
}

async function extractPdfPlainText(filePath: string, maxChars: number): Promise<string | null> {
  const pages: string[] = [];
  let total = 0;
  let totalPages = 0;
  for await (const page of readPdfPages(filePath, 20)) {
    totalPages = page.totalPages;
    if (!page.text) continue;
    const chunk = `[第 ${page.number} 页] ${page.text}`;
    if (total + chunk.length > maxChars) {
      const remain = maxChars - total;
      if (remain > 60) pages.push(`${chunk.slice(0, remain)}…`);
      break;
    }
    pages.push(chunk);
    total += chunk.length + 1;
  }
  if (!pages.length) return null;
  const suffix = totalPages > 20 ? `\n…（共 ${totalPages} 页，已摘录前 20 页）` : "";
  return pages.join("\n") + suffix;
}

/**
 * Lightweight, fast in-process text extraction for PDF / Word / PPT attachments
 * (never launches LibreOffice), bounded cleanly for prompt compilation.
 */
export async function extractOfficePlainText(
  filePath: string,
  maxChars = 2800
): Promise<{ kind: "pdf" | "word" | "ppt"; text: string } | null> {
  const ext = extname(filePath).toLowerCase();
  try {
    if (ext === ".pdf") {
      const text = await extractPdfPlainText(filePath, maxChars);
      return text ? { kind: "pdf", text } : null;
    }
    if (ext === ".docx" || ext === ".doc") {
      const { blocks } = await readWordBlocks(filePath);
      if (blocks.length === 0) return null;
      const lines = blocks.map((b) =>
        b.type === "heading" ? `${"#".repeat(Math.min(4, Math.max(1, b.level ?? 2)))} ${b.text}` : b.text
      );
      const joined = lines.join("\n").trim();
      if (!joined) return null;
      return {
        kind: "word",
        text: joined.length > maxChars ? `${joined.slice(0, maxChars)}\n…（正文已截断）` : joined,
      };
    }
    if (ext === ".pptx") {
      const { slides } = await readPptxSlides(filePath);
      if (slides.length === 0) return null;
      const parts = slides.map((slide) => {
        const body = slide.blocks.map((b) => b.text).filter(Boolean).join("\n");
        const noteLine = slide.notes ? `\n演讲备注：${slide.notes}` : "";
        return `### 第 ${slide.slideNumber} 页：${slide.title}${body ? `\n${body}` : ""}${noteLine}`;
      });
      const joined = parts.join("\n\n").trim();
      if (!joined) return null;
      return {
        kind: "ppt",
        text: joined.length > maxChars ? `${joined.slice(0, maxChars)}\n…（其余幻灯片已截断）` : joined,
      };
    }
  } catch {
    return null;
  }
  return null;
}
