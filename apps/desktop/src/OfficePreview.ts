import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import mammoth from "mammoth";
import { platformAdapter } from "../../../packages/shared/src/PlatformAdapter.js";
import {
  loadBoundedOfficeZip,
  readBoundedZipText,
  type ZipByteTracker,
} from "../../../packages/shared/src/SafeOfficeZip.js";
import { moveToSystemTrash } from "../../../packages/shared/src/SafeTrash.js";
import type {
  OfficePreviewData,
  PdfRegionRect,
  PptBlockPreview,
  PptSlidePreview,
  WordBlockPreview,
} from "../../../packages/shared/src/Types.js";

const execFileAsync = promisify(execFile);
const MAX_PDF_BYTES = 40 * 1024 * 1024;
const MAX_PREVIEW_CACHE_BYTES = 200 * 1024 * 1024;
const MAX_PREVIEW_CACHE_FILES = 60;

async function prunePreviewCache(cacheDir: string): Promise<void> {
  try {
    const names = await readdir(cacheDir);
    const pdfs: Array<{ path: string; mtimeMs: number; size: number }> = [];
    let total = 0;
    for (const name of names) {
      if (!name.endsWith(".pdf")) continue;
      const p = join(cacheDir, name);
      const info = await stat(p).catch(() => null);
      if (!info || !info.isFile()) continue;
      total += info.size;
      pdfs.push({ path: p, mtimeMs: info.mtimeMs, size: info.size });
    }
    if (total <= MAX_PREVIEW_CACHE_BYTES && pdfs.length <= MAX_PREVIEW_CACHE_FILES) return;
    pdfs.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let remainingCount = pdfs.length;
    for (const item of pdfs) {
      if (total <= MAX_PREVIEW_CACHE_BYTES * 0.8 && remainingCount <= MAX_PREVIEW_CACHE_FILES) break;
      await moveToSystemTrash(item.path).catch(() => {});
      total -= item.size;
      remainingCount -= 1;
    }
  } catch {
    // best-effort cache hygiene
  }
}

let cachedSofficePath: string | null | undefined;

async function findSofficeBinary(): Promise<string | null> {
  if (cachedSofficePath !== undefined) return cachedSofficePath;
  const stableCandidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
          "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
        ]
      : [
          "/Applications/LibreOffice.app/Contents/MacOS/soffice",
          join(homedir(), "Applications/LibreOffice.app/Contents/MacOS/soffice"),
          "/opt/homebrew/bin/soffice",
          "/usr/local/bin/soffice",
          "/usr/bin/soffice",
        ];
  for (const p of stableCandidates) {
    try {
      await access(p);
      cachedSofficePath = p;
      return p;
    } catch {
      // continue
    }
  }
  let devFallback: string | null = null;
  try {
    const { stdout } = await execFileAsync(platformAdapter.whichCommand, ["soffice"], { timeout: 2500 });
    const found = stdout.trim().split(/\r?\n/)[0]?.trim() || null;
    if (found) {
      if (!found.toLowerCase().includes("libreOfficedev".toLowerCase())) {
        cachedSofficePath = found;
        return found;
      }
      devFallback = found;
    }
  } catch {
    // ignore
  }
  if (!devFallback && process.platform === "darwin") {
    const devPath = "/Applications/LibreOfficeDev.app/Contents/MacOS/soffice";
    try {
      await access(devPath);
      devFallback = devPath;
    } catch {
      // ignore
    }
  }
  cachedSofficePath = devFallback;
  return cachedSofficePath;
}

function collectDistinctCjkCodepoints(text: string, limit = 300): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < text.length && out.size < limit; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) out.add(code);
  }
  return out;
}

export async function assessOfficePdfCjkFidelity(
  sourceText: string,
  pdfBase64: string,
  maxPages = 5
): Promise<{ degraded: boolean; retentionRatio: number }> {
  const sourceSet = collectDistinctCjkCodepoints(sourceText);
  if (sourceSet.size < 6) return { degraded: false, retentionRatio: 1 };
  try {
    const pdfBuf = Buffer.from(pdfBase64, "base64");
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({ data: new Uint8Array(pdfBuf), useSystemFonts: true, verbosity: 0 });
    try {
      const doc = await task.promise;
      const chunks: string[] = [];
      for (let pageNo = 1; pageNo <= Math.min(doc.numPages, Math.max(1, maxPages)); pageNo += 1) {
        const page = await doc.getPage(pageNo);
        const content = await page.getTextContent();
        chunks.push(content.items.map((item) => ("str" in item ? item.str : "")).join(""));
        page.cleanup();
      }
      const pdfSet = collectDistinctCjkCodepoints(chunks.join(""), 600);
      let retained = 0;
      for (const cp of sourceSet) {
        if (pdfSet.has(cp)) retained += 1;
      }
      const ratio = retained / sourceSet.size;
      return { degraded: ratio < 0.35, retentionRatio: ratio };
    } finally {
      await task.destroy();
    }
  } catch {
    return { degraded: false, retentionRatio: 1 };
  }
}

async function tryConvertOfficeToPdfBase64(filePath: string, cacheDir: string): Promise<string | null> {
  const soffice = await findSofficeBinary();
  if (!soffice) return null;
  try {
    const info = await stat(filePath);
    const key = createHash("sha1")
      .update(`${soffice}:${filePath}:${info.mtimeMs}:${info.size}`)
      .digest("hex");
    await mkdir(cacheDir, { recursive: true });
    const cachedPdf = join(cacheDir, `${key}.pdf`);
    try {
      const cachedStat = await stat(cachedPdf);
      if (cachedStat.size > MAX_PDF_BYTES) return null;
      const buf = await readFile(cachedPdf);
      return buf.toString("base64");
    } catch {
      // cache miss
    }

    const workDir = join(cacheDir, `tmp-${key}-${randomUUID().slice(0, 8)}`);
    const profileDir = join(workDir, "lo-profile");
    await mkdir(profileDir, { recursive: true });
    try {
      await execFileAsync(
        soffice,
        [
          "--headless",
          `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
          "--convert-to",
          "pdf",
          "--outdir",
          workDir,
          filePath,
        ],
        { timeout: 30_000 }
      );
      const stem = basename(filePath, extname(filePath));
      const generated = join(workDir, `${stem}.pdf`);
      const genStat = await stat(generated);
      if (genStat.size > MAX_PDF_BYTES) return null;
      await rename(generated, cachedPdf);
      const buf = await readFile(cachedPdf);
      void prunePreviewCache(cacheDir);
      return buf.toString("base64");
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
    }
  } catch {
    return null;
  }
}

function safeFromCodePoint(code: number, fallback: string): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return fallback;
  return String.fromCodePoint(code);
}

export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => safeFromCodePoint(parseInt(hex, 16), m))
    .replace(/&#(\d+);/g, (m, dec) => safeFromCodePoint(parseInt(dec, 10), m))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function readXmlAttr(tagText: string, attrName: string): string | null {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?:^|\\s)${escaped}="([^"]*)"`, "i").exec(tagText);
  return m ? decodeXmlEntities(m[1]) : null;
}

export function normalizePptxTargetPath(rawTarget: string, baseDir = "ppt"): string {
  const trimmed = rawTarget.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) {
    return trimmed.replace(/^\/+/, "");
  }
  const stripped = trimmed.replace(/^\.\//, "");
  if (stripped.startsWith("ppt/")) return stripped;
  if (stripped.startsWith("../")) {
    return `ppt/${stripped.replace(/^(?:\.\.\/)+/, "")}`;
  }
  return `${baseDir.replace(/\/+$/, "")}/${stripped}`;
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

function extractBalancedElements(
  html: string,
  tagNames: ReadonlySet<string>
): Array<{ tag: string; inner: string }> {
  const results: Array<{ tag: string; inner: string }> = [];
  const tagRe = /<(\/?)([a-z][a-z0-9]*)\b[^>]*>/gi;
  let pos = 0;
  while (pos < html.length) {
    tagRe.lastIndex = pos;
    const openMatch = tagRe.exec(html);
    if (!openMatch) break;
    const isClose = openMatch[1] === "/";
    const tag = openMatch[2]!.toLowerCase();
    if (isClose || !tagNames.has(tag)) {
      pos = tagRe.lastIndex;
      continue;
    }
    const innerStart = tagRe.lastIndex;
    let depth = 1;
    let endIdx = -1;
    let innerEnd = innerStart;
    while (depth > 0) {
      const next = tagRe.exec(html);
      if (!next) break;
      const nextTag = next[2]!.toLowerCase();
      if (nextTag !== tag) continue;
      if (next[1] === "/") {
        depth -= 1;
        if (depth === 0) {
          innerEnd = next.index;
          endIdx = tagRe.lastIndex;
        }
      } else if (!next[0].endsWith("/>")) {
        depth += 1;
      }
    }
    if (endIdx < 0) {
      pos = innerStart;
      continue;
    }
    results.push({ tag, inner: html.slice(innerStart, innerEnd) });
    pos = endIdx;
  }
  return results;
}

function collectListItemsRecursive(listHtml: string, ordered: boolean, depth = 0): string[] {
  const items: string[] = [];
  const indent = depth > 0 ? "  ".repeat(depth) : "";
  const liElements = extractBalancedElements(listHtml, new Set(["li"]));
  for (const li of liElements) {
    const nestedLists = extractBalancedElements(li.inner, new Set(["ul", "ol"]));
    // Remove nested lists before reading this item's direct label text
    let ownHtml = li.inner;
    for (const nested of nestedLists) {
      const fullNestedRe = new RegExp(`<${nested.tag}\\b[^>]*>[\\s\\S]*?<\\/${nested.tag}>`, "i");
      ownHtml = ownHtml.replace(fullNestedRe, "");
    }
    const ownText = stripHtmlTags(ownHtml);
    if (ownText) {
      items.push(ordered ? `${indent}${items.length + 1}. ${ownText}` : `${indent}• ${ownText}`);
    }
    for (const nested of nestedLists) {
      items.push(...collectListItemsRecursive(nested.inner, nested.tag === "ol", depth + 1));
    }
  }
  return items;
}

function parseMammothHtmlToBlocks(html: string): WordBlockPreview[] {
  const blocks: WordBlockPreview[] = [];
  let seq = 0;

  const topTags = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "table"]);
  for (const { tag, inner } of extractBalancedElements(html, topTags)) {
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
      const items = collectListItemsRecursive(inner, tag === "ol", 0);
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
      for (const tr of extractBalancedElements(inner, new Set(["tr"]))) {
        const rowCells: string[] = [];
        for (const cell of extractBalancedElements(tr.inner, new Set(["td", "th"]))) {
          rowCells.push(stripHtmlTags(cell.inner));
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

export async function readWordBlocks(
  filePath: string
): Promise<{ blocks: WordBlockPreview[]; warnings: string[] }> {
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

  const rawBuf = await readFile(filePath);
  const docxZip = await loadBoundedOfficeZip(rawBuf);
  const docxTracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  for (const name of Object.keys(docxZip.files)) {
    if (name.endsWith(".xml") || name.endsWith(".rels")) {
      const f = docxZip.file(name);
      if (f) await readBoundedZipText(f, docxTracker);
    }
  }
  const result = await mammoth.convertToHtml({ buffer: rawBuf });
  const blocks = parseMammothHtmlToBlocks(result.value);
  if (blocks.length === 0) {
    const raw = await mammoth.extractRawText({ buffer: rawBuf });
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
  const offTag = /<a:off\b([^>]*)\/?>/.exec(xfrmMatch[1])?.[1];
  const extTag = /<a:ext\b([^>]*)\/?>/.exec(xfrmMatch[1])?.[1];
  if (!offTag || !extTag || slideW <= 0 || slideH <= 0) return undefined;
  const xRaw = readXmlAttr(offTag, "x");
  const yRaw = readXmlAttr(offTag, "y");
  const cxRaw = readXmlAttr(extTag, "cx");
  const cyRaw = readXmlAttr(extTag, "cy");
  if (xRaw === null || yRaw === null || cxRaw === null || cyRaw === null) return undefined;

  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  const x = clamp01(Number(xRaw) / slideW);
  const y = clamp01(Number(yRaw) / slideH);
  const w = clamp01(Number(cxRaw) / slideW);
  const h = clamp01(Number(cyRaw) / slideH);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h))
    return undefined;
  if (w < 0.02 || h < 0.02) return undefined;
  return { x, y, w, h };
}

export async function readPptxSlides(filePath: string): Promise<{
  slides: PptSlidePreview[];
  aspectRatio: number;
  warnings: string[];
}> {
  const buf = await readFile(filePath);
  const zip = await loadBoundedOfficeZip(buf);
  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  const readZipText = async (entryPath: string): Promise<string | undefined> => {
    const f = zip.file(entryPath);
    return f ? readBoundedZipText(f, tracker) : undefined;
  };
  const warnings: string[] = [];

  // Default 16:9 EMU dimensions (12192000 x 6858000)
  let slideW = 12192000;
  let slideH = 6858000;
  let slidePaths: string[] = [];

  const presXml = await readZipText("ppt/presentation.xml");
  const presRelsXml = await readZipText("ppt/_rels/presentation.xml.rels");

  if (presXml) {
    const sldSzTag = /<p:sldSz\b([^>]*)\/?>/.exec(presXml)?.[1];
    if (sldSzTag) {
      const cx = Number(readXmlAttr(sldSzTag, "cx"));
      const cy = Number(readXmlAttr(sldSzTag, "cy"));
      if (cx > 0) slideW = cx;
      if (cy > 0) slideH = cy;
    }

    if (presRelsXml) {
      const relMap = new Map<string, string>();
      const relTagRe = /<Relationship\b([^>]*)\/?>/g;
      let rmMatch: RegExpExecArray | null;
      while ((rmMatch = relTagRe.exec(presRelsXml)) !== null) {
        const id = readXmlAttr(rmMatch[1], "Id");
        const target = readXmlAttr(rmMatch[1], "Target");
        if (id && target) relMap.set(id, target);
      }
      const sldIdTagRe = /<p:sldId\b([^>]*)\/?>/g;
      let sm: RegExpExecArray | null;
      while ((sm = sldIdTagRe.exec(presXml)) !== null) {
        const rId = readXmlAttr(sm[1], "r:id");
        const target = rId ? relMap.get(rId) : undefined;
        if (target) {
          const normalized = normalizePptxTargetPath(target, "ppt");
          if (normalized) slidePaths.push(normalized);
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
    const slideXml = await readZipText(slidePath);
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
    const slideRelsXml = await readZipText(`ppt/slides/_rels/${slideName}.rels`);
    if (slideRelsXml) {
      const noteRel = /Target="([^"]*notesSlides\/notesSlide\d+\.xml)"/.exec(slideRelsXml);
      if (noteRel) {
        const notePath = normalizePptxTargetPath(noteRel[1], "ppt/slides");
        const noteXml = await readZipText(notePath);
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
    const warnings = [...parsed.warnings];
    let pdfCjkDegraded = false;
    if (pdfBase64 && parsed.blocks.length > 0) {
      const sampleText = parsed.blocks
        .slice(0, 24)
        .map((b) => b.text)
        .join("\n");
      const fidelity = await assessOfficePdfCjkFidelity(sampleText, pdfBase64);
      if (fidelity.degraded) {
        pdfCjkDegraded = true;
        warnings.push("检测到本机 LibreOffice 导出的 PDF 存在中文字形缺失，已自动切换为高可读结构化视图。");
      }
    }
    return {
      kind: "word",
      wordBlocks: parsed.blocks,
      pdfBase64: pdfBase64 ?? undefined,
      libreOfficeUsed: Boolean(pdfBase64),
      pdfCjkDegraded: pdfCjkDegraded || undefined,
      warnings,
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
    const warnings = [...parsed.warnings];
    let pdfCjkDegraded = false;
    if (pdfBase64 && parsed.slides.length > 0) {
      const sampleSlides = parsed.slides.slice(0, 5);
      const sampleText = sampleSlides
        .map((sl) => [sl.title, ...sl.blocks.map((b) => b.text)].join("\n"))
        .join("\n");
      const fidelity = await assessOfficePdfCjkFidelity(sampleText, pdfBase64, sampleSlides.length);
      if (fidelity.degraded) {
        pdfCjkDegraded = true;
        warnings.push("检测到本机 LibreOffice 导出的 PDF 存在中文字形缺失，已自动切换为高可读结构化视图。");
      }
    }
    return {
      kind: "ppt",
      pptSlides: parsed.slides,
      aspectRatio: parsed.aspectRatio,
      pdfBase64: pdfBase64 ?? undefined,
      libreOfficeUsed: Boolean(pdfBase64),
      pdfCjkDegraded: pdfCjkDegraded || undefined,
      warnings,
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
      const text = content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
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
        const body = slide.blocks
          .map((b) => b.text)
          .filter(Boolean)
          .join("\n");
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
