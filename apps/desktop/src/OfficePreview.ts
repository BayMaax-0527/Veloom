import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import mammoth from "mammoth";
import { decodeXmlEntities, normalizeOfficePartPath } from "@veloom/shared/OfficeXmlHelpers.js";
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
import { renameWithWinRetry, resolveSafeSpawnCommand } from "@veloom/shared/WinFsHelpers.js";
import { computeFileRevisionSha256 } from "./FileSnapshotStore.js";
import { HARDENED_PDFJS_OPTIONS, sofficeSemaphore } from "./LocalMediaLimiter.js";
import { parseStyledPptxSlides } from "./PptxPreviewParser.js";

export { decodeXmlEntities };
export const normalizePptxTargetPath = normalizeOfficePartPath;

const execFileAsync = promisify(execFile);
const SOFFICE_HEADLESS_FLAGS = [
  "--headless",
  "--nologo",
  "--nodefault",
  "--nolockcheck",
  "--norestore",
] as const;
const MAX_PDF_BYTES = 40 * 1024 * 1024;
const MAX_PREVIEW_CACHE_BYTES = 200 * 1024 * 1024;
const MAX_PREVIEW_CACHE_FILES = 60;
const SOFFICE_KILL_GRACE_MS = 1500;

const activePreviewCacheKeyCounts = new Map<string, number>();
const inflightPdfConversions = new Map<string, Promise<string | null>>();
const activePruneByDir = new Map<string, Promise<void>>();

function retainPreviewCacheKey(cacheFileName: string): () => void {
  activePreviewCacheKeyCounts.set(cacheFileName, (activePreviewCacheKeyCounts.get(cacheFileName) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (activePreviewCacheKeyCounts.get(cacheFileName) ?? 1) - 1;
    if (next <= 0) activePreviewCacheKeyCounts.delete(cacheFileName);
    else activePreviewCacheKeyCounts.set(cacheFileName, next);
  };
}

function killPreviewProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* exited */
      }
    }
    return;
  }
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        /* exited */
      }
    }
  };
  signalGroup("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null) signalGroup("SIGKILL");
  }, SOFFICE_KILL_GRACE_MS);
  timer.unref?.();
}

async function runSofficeIsolatedProcess(
  soffice: string,
  args: readonly string[],
  options: { timeoutMs: number; env?: NodeJS.ProcessEnv }
): Promise<void> {
  const launch = resolveSafeSpawnCommand(soffice, args, options.env ?? process.env);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      env: options.env ?? process.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let timedOut = false;
    let settled = false;
    let stderrText = "";
    child.stdout?.resume();
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrText.length < 1024) stderrText += chunk.toString("utf8").slice(0, 1024 - stderrText.length);
    });
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killPreviewProcessTree(child);
    }, options.timeoutMs);
    timer.unref?.();
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err ? reject(err) : resolve();
    };
    child.once("error", finish);
    child.once("close", (code) => {
      if (timedOut) finish(new Error(`LibreOffice preview timed out after ${options.timeoutMs}ms`));
      else if (code !== 0) finish(new Error(`LibreOffice exit ${code}: ${stderrText.trim()}`));
      else finish();
    });
  });
}

export async function prunePreviewCache(
  cacheDir: string,
  protectedFileNames?: ReadonlySet<string>
): Promise<void> {
  const prev = activePruneByDir.get(cacheDir) ?? Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(async () => {
      try {
        const names = await readdir(cacheDir);
        const pdfs: Array<{ name: string; path: string; mtimeMs: number; size: number }> = [];
        let total = 0;
        for (const name of names) {
          if (!name.endsWith(".pdf")) continue;
          const p = join(cacheDir, name);
          const info = await stat(p).catch(() => null);
          if (!info || !info.isFile()) continue;
          total += info.size;
          pdfs.push({ name, path: p, mtimeMs: info.mtimeMs, size: info.size });
        }
        if (total <= MAX_PREVIEW_CACHE_BYTES && pdfs.length <= MAX_PREVIEW_CACHE_FILES) return;
        pdfs.sort((a, b) => a.mtimeMs - b.mtimeMs);
        let remainingCount = pdfs.length;
        for (const item of pdfs) {
          if (total <= MAX_PREVIEW_CACHE_BYTES * 0.8 && remainingCount <= MAX_PREVIEW_CACHE_FILES) break;
          if (activePreviewCacheKeyCounts.has(item.name) || protectedFileNames?.has(item.name)) continue;
          await moveToSystemTrash(item.path).catch(() => {});
          total -= item.size;
          remainingCount -= 1;
        }
      } catch {
        // best-effort cache hygiene
      }
    });
  activePruneByDir.set(cacheDir, run);
  try {
    await run;
  } finally {
    if (activePruneByDir.get(cacheDir) === run) activePruneByDir.delete(cacheDir);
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
      ...HARDENED_PDFJS_OPTIONS,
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

export interface OfficePreviewConvertOptions {
  sofficeOverride?: string | null;
  timeoutMs?: number;
  runConvert?: (params: {
    soffice: string;
    filePath: string;
    workDir: string;
    profileDir: string;
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
  }) => Promise<void>;
}

export async function tryConvertOfficeToPdfBase64(
  filePath: string,
  cacheDir: string,
  options?: OfficePreviewConvertOptions
): Promise<string | null> {
  const soffice =
    options?.sofficeOverride !== undefined ? options.sofficeOverride : await findSofficeBinary();
  if (!soffice) return null;
  try {
    const info = await stat(filePath);
    const key = createHash("sha1")
      .update(`fonts-v2:${soffice}:${filePath}:${info.mtimeMs}:${info.size}`)
      .digest("hex");
    const cacheFileName = `${key}.pdf`;
    const flightKey = `${cacheDir}\0${cacheFileName}`;
    const existingFlight = inflightPdfConversions.get(flightKey);
    if (existingFlight) return await existingFlight;

    const releaseKey = retainPreviewCacheKey(cacheFileName);
    const task = (async (): Promise<string | null> => {
      try {
        await mkdir(cacheDir, { recursive: true });
        const cachedPdf = join(cacheDir, cacheFileName);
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
        const realProfile = await realpath(profileDir).catch(() => profileDir);
        try {
          const timeoutMs = options?.timeoutMs ?? 30_000;
          const env = await officeFontEnvironment(workDir);
          if (options?.runConvert) {
            await sofficeSemaphore.run(() =>
              options.runConvert!({ soffice, filePath, workDir, profileDir, timeoutMs, env })
            );
          } else {
            await sofficeSemaphore.run(() =>
              runSofficeIsolatedProcess(
                soffice,
                [
                  ...SOFFICE_HEADLESS_FLAGS,
                  `-env:UserInstallation=${pathToFileURL(realProfile).href}`,
                  "--convert-to",
                  "pdf",
                  "--outdir",
                  workDir,
                  filePath,
                ],
                { timeoutMs, env }
              )
            );
          }
          const stem = basename(filePath, extname(filePath));
          const generated = join(workDir, `${stem}.pdf`);
          const genStat = await stat(generated);
          if (genStat.size > MAX_PDF_BYTES) return null;
          // Read bytes BEFORE moving into shared cache so cache eviction/rename races never lose the result.
          const buf = await readFile(generated);
          await renameWithWinRetry(generated, cachedPdf).catch(() => {});
          void prunePreviewCache(cacheDir);
          return buf.toString("base64");
        } finally {
          await rm(workDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
        }
      } catch {
        return null;
      } finally {
        releaseKey();
      }
    })();

    inflightPdfConversions.set(flightKey, task);
    try {
      return await task;
    } finally {
      if (inflightPdfConversions.get(flightKey) === task) {
        inflightPdfConversions.delete(flightKey);
      }
    }
  } catch {
    return null;
  }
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
  const workDir = join(
    await realpath(tmpdir()).catch(() => tmpdir()),
    `veloom-doc-blocks-${randomUUID().slice(0, 8)}`
  );
  const profileDir = join(workDir, "lo-profile");
  await mkdir(profileDir, { recursive: true });
  const stem = basename(filePath, extname(filePath));
  const commonArgs = [...SOFFICE_HEADLESS_FLAGS, `-env:UserInstallation=${pathToFileURL(profileDir).href}`];
  try {
    const env = await officeFontEnvironment(workDir);
    // Prefer converting to .docx so headings, lists, and tables are preserved cleanly.
    try {
      await runSofficeIsolatedProcess(
        soffice,
        [...commonArgs, "--convert-to", "docx", "--outdir", workDir, filePath],
        { timeoutMs: 25_000, env }
      );
      const convertedDocx = join(workDir, `${stem}.docx`);
      await access(convertedDocx);
      const parsed = await readDocxBlocksFromPath(convertedDocx);
      if (parsed.blocks.length > 0) return parsed;
    } catch {
      // fall back to plain UTF-8 text conversion
    }
    for (const format of ["txt:Text (encoded):UTF8", "txt"]) {
      try {
        await runSofficeIsolatedProcess(
          soffice,
          [...commonArgs, "--convert-to", format, "--outdir", workDir, filePath],
          { timeoutMs: 25_000, env }
        );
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
  const revision = await computeFileRevisionSha256(filePath).catch(() => null);
  const warnings: string[] = [];

  if (ext === ".doc") {
    if (process.platform === "darwin") {
      try {
        const { stdout } = await execFileAsync(
          "/usr/bin/textutil",
          ["-convert", "txt", "-stdout", "-noload", "-nostore", "--", filePath],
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

export async function readOfficePreviewData(
  filePath: string,
  cacheDir: string,
  binaryPdf = false
): Promise<OfficePreviewData> {
  const ext = extname(filePath).toLowerCase();

  if (ext === ".pdf") {
    const info = await stat(filePath);
    if (info.size > MAX_PDF_BYTES) {
      throw new Error("PDF 文件超过 40 MB 预览上限");
    }
    const buf = await readFile(filePath);
    return {
      kind: "pdf",
      ...(binaryPdf ? { pdfBytes: Uint8Array.from(buf).buffer } : { pdfBase64: buf.toString("base64") }),
    };
  }

  const revision = await computeFileRevisionSha256(filePath).catch(() => null);
  if (ext === ".docx" || ext === ".doc") {
    // `.doc` triggers soffice inside `readWordBlocks`, so serialize it to avoid double concurrent spawns.
    const parsed = ext === ".doc" ? await readWordBlocks(filePath) : undefined;
    const [finalParsed, pdfBase64] =
      ext === ".doc"
        ? [parsed!, await tryConvertOfficeToPdfBase64(filePath, cacheDir)]
        : await Promise.all([readWordBlocks(filePath), tryConvertOfficeToPdfBase64(filePath, cacheDir)]);
    const warnings = [...finalParsed.warnings];
    let pdfCjkDegraded = false;
    if (pdfBase64 && finalParsed.blocks.length > 0) {
      const sampleText = finalParsed.blocks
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
      wordBlocks: finalParsed.blocks,
      pdfBase64: pdfBase64 ?? undefined,
      libreOfficeUsed: Boolean(pdfBase64),
      pdfCjkDegraded: pdfCjkDegraded || undefined,
      warnings,
      ...(revision ? { revision } : {}),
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
      ...(revision ? { revision } : {}),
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
    ...HARDENED_PDFJS_OPTIONS,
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
