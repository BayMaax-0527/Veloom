import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import mammoth from "mammoth";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_ARCHIVE_BYTES,
  readBoundedZipBuffer,
  readBoundedZipText,
  type ZipByteTracker,
} from "@veloom/shared/SafeOfficeZip.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { OfficePreviewData, PptSlidePreview, WordBlockPreview } from "@veloom/shared/Types.js";
import { renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import { parseStyledPptxSlides } from "./PptxPreviewParser.js";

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
let customSofficePath: string | null = null;

export function setCustomSofficeBinaryPath(binaryPath: string | null): void {
  const cleaned = binaryPath?.trim() || null;
  if (cleaned !== customSofficePath) {
    customSofficePath = cleaned;
    cachedSofficePath = undefined;
  }
}

export function resetSofficeBinaryCache(): void {
  cachedSofficePath = undefined;
}

export async function findSofficeBinary(forceRefresh = false): Promise<string | null> {
  if (forceRefresh) cachedSofficePath = undefined;
  if (cachedSofficePath !== undefined) return cachedSofficePath;
  if (customSofficePath) {
    try {
      await access(customSofficePath);
      cachedSofficePath = customSofficePath;
      return customSofficePath;
    } catch {
      // fall through to standard detection
    }
  }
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
    const { stdout } = await execFileAsync(platformAdapter.whichCommand, ["soffice"], {
      timeout: 2500,
      windowsHide: true,
    });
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

let cachedPdfJsAssets: { cMapUrl?: string; cMapPacked?: boolean; standardFontDataUrl?: string } | undefined;

function ensureTrailingSlash(dirPath: string): string {
  return dirPath.endsWith("/") || dirPath.endsWith("\\") ? dirPath : `${dirPath}/`;
}

/**
 * Resolves filesystem paths for PDF.js CMaps and standard fonts (matching `DocumentVisual.ts`).
 * Returns plain filesystem paths (never `file://` URLs) because pdfjs-dist's `NodeBinaryDataFactory`
 * passes `baseUrl + filename` directly to `fs.promises.readFile`.
 */
export function resolveOfficePdfJsAssetOptions(): {
  cMapUrl?: string;
  cMapPacked?: boolean;
  standardFontDataUrl?: string;
} {
  if (cachedPdfJsAssets !== undefined) return cachedPdfJsAssets;
  const candidates: string[] = [];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(join(resourcesPath, "pdfjs"));
    candidates.push(join(resourcesPath, "app.asar.unpacked", "node_modules", "pdfjs-dist"));
  }
  try {
    const req = createRequire(import.meta.url);
    candidates.push(dirname(req.resolve("pdfjs-dist/package.json")));
  } catch {
    // ignore
  }
  for (const baseDir of candidates) {
    const cmapsDir = join(baseDir, "cmaps");
    const fontsDir = join(baseDir, "standard_fonts");
    if (existsSync(cmapsDir) && existsSync(fontsDir)) {
      cachedPdfJsAssets = {
        cMapUrl: ensureTrailingSlash(cmapsDir),
        cMapPacked: true,
        standardFontDataUrl: ensureTrailingSlash(fontsDir),
      };
      return cachedPdfJsAssets;
    }
  }
  cachedPdfJsAssets = {};
  return cachedPdfJsAssets;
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
    const task = pdfjs.getDocument({
      data: new Uint8Array(pdfBuf),
      ...resolveOfficePdfJsAssetOptions(),
      useSystemFonts: true,
      verbosity: 0,
    });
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

// Some macOS headless builds ship an older fontconfig that cannot see
// system-managed fonts. Only change the converter's private environment.
export async function officeFontEnvironment(workDir: string) {
  if (process.platform !== "darwin" || process.env.FONTCONFIG_FILE || process.env.FONTCONFIG_PATH) return;
  const root = "/System/Library/AssetsV2";
  const assets = (await readdir(root).catch(() => []))
    .filter((name) => /^com_apple_MobileAsset_Font[0-9]+$/.test(name))
    .map((name) => join(root, name));
  if (!assets.length) return;
  const dirs = ["/System/Library/Fonts", "/Library/Fonts", "~/Library/Fonts", ...assets];
  const config = join(workDir, "OfficeFonts.conf");
  await writeFile(
    config,
    [
      '<?xml version="1.0"?>',
      '<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">',
      "<fontconfig>",
      ...dirs.map((dir) => "<dir>" + dir + "</dir>"),
      '<cachedir prefix="xdg">fontconfig</cachedir>',
      "</fontconfig>",
    ].join("\n"),
    { flag: "wx", mode: 0o600 }
  );
  return { ...process.env, FONTCONFIG_FILE: config };
}

async function tryConvertOfficeToPdfBase64(filePath: string, cacheDir: string): Promise<string | null> {
  const soffice = await findSofficeBinary();
  if (!soffice) return null;
  try {
    const info = await stat(filePath);
    const key = createHash("sha1")
      .update(`fonts-v2:${soffice}:${filePath}:${info.mtimeMs}:${info.size}`)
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
        { timeout: 30_000, env: await officeFontEnvironment(workDir), windowsHide: true }
      );
      const stem = basename(filePath, extname(filePath));
      const generated = join(workDir, `${stem}.pdf`);
      const genStat = await stat(generated);
      if (genStat.size > MAX_PDF_BYTES) return null;
      await renameWithWinRetry(generated, cachedPdf);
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
): Array<{ tag: string; openTag: string; inner: string }> {
  const results: Array<{ tag: string; openTag: string; inner: string }> = [];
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
    const openTag = openMatch[0];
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
    results.push({ tag, openTag, inner: html.slice(innerStart, innerEnd) });
    pos = endIdx;
  }
  return results;
}

function collectListItemsRecursive(listHtml: string, ordered: boolean, depth = 0): string[] {
  const items: string[] = [];
  const indent = depth > 0 ? "  ".repeat(depth) : "";
  const liElements = extractBalancedElements(listHtml, new Set(["li"]));
  let directIndex = 0;
  for (const li of liElements) {
    const nestedLists = extractBalancedElements(li.inner, new Set(["ul", "ol"]));
    // Strip top-level balanced nested lists without corrupting multi-level same-tag nesting.
    let ownHtml = "";
    let cursor = 0;
    const openRe = /<(ul|ol)\b[^>]*>/gi;
    while (cursor < li.inner.length) {
      openRe.lastIndex = cursor;
      const m = openRe.exec(li.inner);
      if (!m) {
        ownHtml += li.inner.slice(cursor);
        break;
      }
      ownHtml += li.inner.slice(cursor, m.index);
      const tag = m[1].toLowerCase();
      let nesting = 1;
      const scanRe = new RegExp(`<(\\/)?${tag}\\b[^>]*>`, "gi");
      scanRe.lastIndex = openRe.lastIndex;
      let endPos = li.inner.length;
      while (nesting > 0) {
        const next = scanRe.exec(li.inner);
        if (!next) break;
        if (next[1]) nesting -= 1;
        else if (!next[0].endsWith("/>")) nesting += 1;
        if (nesting === 0) endPos = scanRe.lastIndex;
      }
      cursor = endPos;
    }
    const ownText = stripHtmlTags(ownHtml);
    if (ownText) {
      directIndex += 1;
      items.push(ordered ? `${indent}${directIndex}. ${ownText}` : `${indent}• ${ownText}`);
    }
    for (const nested of nestedLists) {
      items.push(...collectListItemsRecursive(nested.inner, nested.tag === "ol", depth + 1));
    }
  }
  return items;
}

function parseSpanAttr(openTag: string, attrName: "rowspan" | "colspan", maxSpan: number): number {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"(\\d+)"|'(\\d+)'|(\\d+))`, "i");
  const m = re.exec(openTag);
  const raw = Number(m?.[1] ?? m?.[2] ?? m?.[3] ?? 1);
  if (!Number.isFinite(raw) || raw < 1) return 1;
  return Math.min(maxSpan, Math.floor(raw));
}

export function parseMammothHtmlToBlocks(html: string): WordBlockPreview[] {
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
      const activeRowSpans: number[] = [];
      for (const tr of extractBalancedElements(inner, new Set(["tr"]))) {
        const rowCells: string[] = [];
        let col = 0;
        const fillSpannedColumns = () => {
          while ((activeRowSpans[col] ?? 0) > 0) {
            rowCells.push("");
            activeRowSpans[col] -= 1;
            col += 1;
          }
        };
        for (const cell of extractBalancedElements(tr.inner, new Set(["td", "th"]))) {
          fillSpannedColumns();
          const colSpan = parseSpanAttr(cell.openTag, "colspan", 64);
          const rowSpan = parseSpanAttr(cell.openTag, "rowspan", 1000);
          rowCells.push(stripHtmlTags(cell.inner));
          for (let offset = 1; offset < colSpan; offset += 1) {
            rowCells.push("");
          }
          if (rowSpan > 1) {
            for (let offset = 0; offset < colSpan; offset += 1) {
              activeRowSpans[col + offset] = Math.max(activeRowSpans[col + offset] ?? 0, rowSpan - 1);
            }
          }
          col += colSpan;
        }
        fillSpannedColumns();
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

async function readDocxBlocksFromPath(
  filePath: string
): Promise<{ blocks: WordBlockPreview[]; warnings: string[] }> {
  const warnings: string[] = [];
  const info = await stat(filePath);
  if (info.size > MAX_OFFICE_ARCHIVE_BYTES) {
    throw new Error("Word 文档体积超出 32 MB 预览安全上限");
  }
  const rawBuf = await readFile(filePath);
  const docxZip = await loadBoundedOfficeZip(rawBuf);
  const docxTracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  for (const name of Object.keys(docxZip.files)) {
    const f = docxZip.file(name);
    if (!f || f.dir) continue;
    if (name.endsWith(".xml") || name.endsWith(".rels")) {
      await readBoundedZipText(f, docxTracker);
    } else if (name.startsWith("word/media/")) {
      const mediaBuf = await readBoundedZipBuffer(f, docxTracker);
      if (mediaBuf.byteLength > 16 * 1024 * 1024) {
        throw new Error(`Word 内嵌媒体体积超过安全上限：${name}`);
      }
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

export async function extractLegacyDocBlocksViaSoffice(
  filePath: string,
  sofficeOverride?: string | null
): Promise<{ blocks: WordBlockPreview[]; warnings: string[] } | null> {
  const soffice = sofficeOverride ?? (await findSofficeBinary());
  if (!soffice) return null;
  const workDir = join(tmpdir(), `veloom-doc-blocks-${randomUUID().slice(0, 8)}`);
  const profileDir = join(workDir, "lo-profile");
  await mkdir(profileDir, { recursive: true });
  const stem = basename(filePath, extname(filePath));
  const commonArgs = [
    "--headless",
    "--nologo",
    "--nodefault",
    "--nolockcheck",
    "--norestore",
    `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
  ];
  try {
    const env = await officeFontEnvironment(workDir);
    // Prefer converting to .docx so headings, lists, and tables are preserved cleanly.
    try {
      await execFileAsync(soffice, [...commonArgs, "--convert-to", "docx", "--outdir", workDir, filePath], {
        timeout: 25_000,
        env,
        windowsHide: true,
      });
      const convertedDocx = join(workDir, `${stem}.docx`);
      await access(convertedDocx);
      const parsed = await readDocxBlocksFromPath(convertedDocx);
      if (parsed.blocks.length > 0) return parsed;
    } catch {
      // fall back to plain UTF-8 text conversion
    }
    for (const format of ["txt:Text (encoded):UTF8", "txt"]) {
      try {
        await execFileAsync(soffice, [...commonArgs, "--convert-to", format, "--outdir", workDir, filePath], {
          timeout: 25_000,
          env,
          windowsHide: true,
        });
        const convertedTxt = join(workDir, `${stem}.txt`);
        const rawText = (await readFile(convertedTxt, "utf8")).replace(/^\uFEFF/, "");
        const paras = rawText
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
          warnings: [],
        };
      } catch {
        // try next format
      }
    }
    return null;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
  }
}

export async function readWordBlocks(
  filePath: string
): Promise<{ blocks: WordBlockPreview[]; warnings: string[] }> {
  const ext = extname(filePath).toLowerCase();
  const warnings: string[] = [];

  if (ext === ".doc") {
    if (process.platform === "darwin") {
      try {
        const { stdout } = await execFileAsync(
          "/usr/bin/textutil",
          ["-convert", "txt", "-stdout", filePath],
          {
            timeout: 10_000,
            maxBuffer: 8 * 1024 * 1024,
          }
        );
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
        // fall through to cross-platform LibreOffice conversion
      }
    }
    const viaSoffice = await extractLegacyDocBlocksViaSoffice(filePath);
    if (viaSoffice) return viaSoffice;
    return {
      blocks: [],
      warnings: ["旧版 .doc 格式解析失败，建议转为 .docx 或安装 LibreOffice 获得结构化与版式预览。"],
    };
  }

  return readDocxBlocksFromPath(filePath);
}

export async function readPptxSlides(filePath: string): Promise<{
  slides: PptSlidePreview[];
  aspectRatio: number;
  warnings: string[];
}> {
  return parseStyledPptxSlides(filePath);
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
  const task = pdfjs.getDocument({
    data: new Uint8Array(buf),
    ...resolveOfficePdfJsAssetOptions(),
    useSystemFonts: true,
    verbosity: 0,
  });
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
