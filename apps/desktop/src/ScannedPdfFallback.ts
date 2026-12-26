import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { safeSliceUtf16 } from "@veloom/shared/OfficeXmlHelpers.js";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { ocrSemaphore } from "./LocalMediaLimiter.js";
import { resolveOfficePdfJsAssetOptions } from "./OfficePreview.js";
import { findPdftoppmBinary } from "./OfficeProcessRunner.js";

const execFileAsync = promisify(execFile);

const MAX_FALLBACK_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_PDFJS_CANVAS_PIXELS = 4096 * 4096;
export const SCANNED_PDF_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SCANNED_PDF_CACHE_MAX_BYTES = 150 * 1024 * 1024;
export const SCANNED_PDF_CACHE_MAX_ENTRIES = 80;

export interface PdfTextPageSample {
  number: number;
  text: string;
  totalPages: number;
}

export interface PdfTextLayerAssessment {
  totalPages: number;
  sampledPages: number;
  textPageCount: number;
  totalChars: number;
  extractedText: string | null;
  isLikelyScanned: boolean;
}

/**
 * Evaluates extracted pdf.js text pages to determine whether a PDF has an
 * adequate embedded text layer or is likely a scanned / image-only document.
 */
export function assessPdfTextLayer(pages: PdfTextPageSample[], maxChars = 12_000): PdfTextLayerAssessment {
  let totalPages = 0;
  let textPageCount = 0;
  let totalChars = 0;
  const formatted: string[] = [];
  let collectedChars = 0;

  for (const page of pages) {
    totalPages = Math.max(totalPages, page.totalPages || page.number);
    const cleaned = (page.text || "").trim();
    if (cleaned.length > 0) {
      totalChars += cleaned.length;
      if (cleaned.length >= 20) textPageCount += 1;
      const chunk = `[第 ${page.number} 页] ${cleaned}`;
      if (collectedChars < maxChars) {
        const remain = maxChars - collectedChars;
        if (chunk.length <= remain) {
          formatted.push(chunk);
          collectedChars += chunk.length + 1;
        } else if (remain > 60) {
          formatted.push(`${safeSliceUtf16(chunk, 0, remain)}…`);
          collectedChars = maxChars;
        }
      }
    }
  }

  const sampledPages = pages.length;
  const avgCharsPerPage = sampledPages > 0 ? totalChars / Math.min(sampledPages, 6) : 0;
  const isLikelyScanned =
    totalPages > 0 &&
    (totalChars < 60 || (avgCharsPerPage < 25 && textPageCount < Math.ceil(Math.min(sampledPages, 4) / 2)));

  let extractedText: string | null = null;
  if (formatted.length > 0) {
    const suffix = totalPages > sampledPages ? `\n…（共 ${totalPages} 页，已摘录前 ${sampledPages} 页）` : "";
    extractedText = formatted.join("\n") + suffix;
  }

  return {
    totalPages,
    sampledPages,
    textPageCount,
    totalChars,
    extractedText,
    isLikelyScanned,
  };
}

export interface ScannedPdfPageImage {
  pageNumber: number;
  mimeType: string;
  data: string;
  label: string;
}

export interface ScannedPdfFallbackResult {
  method: "swift_vision" | "pdftoppm" | "pdfjs_canvas" | "sips" | "qlmanage" | "none";
  ocrText: string | null;
  images: ScannedPdfPageImage[];
  totalPages: number;
  renderedPages: number;
  warnings: string[];
}

const SWIFT_PDF_VISION_SCRIPT = `
import Foundation
import AppKit
import PDFKit
import Vision

let args = CommandLine.arguments
guard args.count >= 4 else {
    fputs("Usage: script <pdfPath> <outDir> <maxPages>\\n", stderr)
    exit(2)
}
let pdfPath = args[1]
let outDir = args[2]
let maxPages = max(1, min(8, Int(args[3]) ?? 4))

guard let doc = PDFDocument(url: URL(fileURLWithPath: pdfPath)) else {
    fputs("Failed to open PDF\\n", stderr)
    exit(3)
}

let totalPages = doc.pageCount
let count = min(totalPages, maxPages)
var results: [[String: Any]] = []

for i in 0..<count {
    guard let page = doc.page(at: i) else { continue }
    let mediaBox = page.bounds(for: .mediaBox)
    let maxDim: CGFloat = 1440.0
    let scale = min(2.0, maxDim / max(mediaBox.width, mediaBox.height, 1.0))
    let width = max(1, Int(mediaBox.width * scale))
    let height = max(1, Int(mediaBox.height * scale))

    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: width,
        pixelsHigh: height,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ), let ctx = NSGraphicsContext(bitmapImageRep: rep) else {
        continue
    }

    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = ctx
    let cgCtx = ctx.cgContext
    cgCtx.setFillColor(NSColor.white.cgColor)
    cgCtx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    cgCtx.scaleBy(x: scale, y: scale)
    page.draw(with: .mediaBox, to: cgCtx)
    NSGraphicsContext.restoreGraphicsState()

    let fileName = String(format: "page-%02d.jpg", i + 1)
    let outPath = (outDir as NSString).appendingPathComponent(fileName)
    if let jpegData = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.78]) {
        try? jpegData.write(to: URL(fileURLWithPath: outPath))
    }

    var ocrLines: [String] = []
    if let cgImage = rep.cgImage {
        let req = VNRecognizeTextRequest()
        req.recognitionLevel = .accurate
        req.usesLanguageCorrection = true
        req.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
        let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
        try? handler.perform([req])
        if let obs = req.results {
            for item in obs {
                if let top = item.topCandidates(1).first {
                    let s = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !s.isEmpty { ocrLines.append(s) }
                }
            }
        }
    }

    results.append([
        "page": i + 1,
        "imageFile": fileName,
        "text": ocrLines.joined(separator: "\\n")
    ])
}

let payload: [String: Any] = ["totalPages": totalPages, "pages": results]
if let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
   let json = String(data: data, encoding: .utf8) {
    print(json)
}
`;

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function findBinary(candidates: string[], name: string): Promise<string | null> {
  for (const p of candidates) {
    if (await fileExists(p)) return p;
  }
  try {
    const { stdout } = await execFileAsync(platformAdapter.whichCommand, [name], {
      timeout: 2000,
      windowsHide: true,
    });
    const found = stdout.trim().split(/\r?\n/)[0]?.trim();
    return found || null;
  } catch {
    return null;
  }
}

export async function resolveScannedPdfPdftoppmBinary(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  accessImpl?: (p: string) => Promise<void>;
  findPrimary?: () => Promise<string | null>;
}): Promise<string | null> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const check = options?.accessImpl ?? (async (p: string) => access(p));
  const primary =
    options?.findPrimary !== undefined
      ? await options.findPrimary()
      : platform === process.platform
        ? await findPdftoppmBinary()
        : null;
  if (primary) return primary;

  const extraCandidates =
    platform === "win32"
      ? [
          "C:\\Program Files\\poppler\\Library\\bin\\pdftoppm.exe",
          "C:\\Program Files\\poppler\\bin\\pdftoppm.exe",
          "C:\\poppler\\Library\\bin\\pdftoppm.exe",
          env.LOCALAPPDATA ? `${env.LOCALAPPDATA}\\Programs\\poppler\\Library\\bin\\pdftoppm.exe` : "",
          env.ProgramData ? `${env.ProgramData}\\chocolatey\\bin\\pdftoppm.exe` : "",
        ].filter(Boolean)
      : ["/opt/homebrew/bin/pdftoppm", "/usr/local/bin/pdftoppm", "/usr/bin/pdftoppm"];

  for (const candidate of extraCandidates) {
    try {
      await check(candidate);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

async function computeDirSizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await computeDirSizeBytes(full);
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => null);
        if (info) total += info.size;
      }
    }
  } catch {
    // ignore unreadable subdirs
  }
  return total;
}

/**
 * Evicts expired (TTL) and excess cached scanned-PDF render directories via system trash.
 * Preserves the shared `bin/` subdirectory storing the compiled macOS Vision helper.
 */
export async function pruneScannedPdfCache(
  baseCacheDir: string,
  options?: {
    ttlMs?: number;
    maxBytes?: number;
    maxEntries?: number;
    now?: () => number;
    trashImpl?: (path: string) => Promise<void>;
  }
): Promise<{ evicted: number }> {
  const ttlMs = options?.ttlMs ?? SCANNED_PDF_CACHE_TTL_MS;
  const maxBytes = options?.maxBytes ?? SCANNED_PDF_CACHE_MAX_BYTES;
  const maxEntries = options?.maxEntries ?? SCANNED_PDF_CACHE_MAX_ENTRIES;
  const now = options?.now ?? (() => Date.now());
  const trash = options?.trashImpl ?? ((p: string) => moveToSystemTrash(p));

  let evicted = 0;
  try {
    const entries = await readdir(baseCacheDir, { withFileTypes: true });
    const items: Array<{ path: string; mtimeMs: number; size: number }> = [];
    const cutoff = now() - ttlMs;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "bin") continue;
      const entryPath = join(baseCacheDir, entry.name);
      const info = await stat(entryPath).catch(() => null);
      if (!info) continue;
      const manifestInfo = await stat(join(entryPath, "manifest.json")).catch(() => null);
      const mtimeMs = manifestInfo?.mtimeMs ?? info.mtimeMs;
      if (mtimeMs < cutoff) {
        await trash(entryPath).catch(() => {});
        evicted += 1;
        continue;
      }
      const size = await computeDirSizeBytes(entryPath);
      items.push({ path: entryPath, mtimeMs, size });
    }

    let totalBytes = items.reduce((acc, item) => acc + item.size, 0);
    if (items.length <= maxEntries && totalBytes <= maxBytes) {
      return { evicted };
    }
    items.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let remaining = items.length;
    for (const item of items) {
      if (remaining <= maxEntries && totalBytes <= maxBytes) break;
      await trash(item.path).catch(() => {});
      totalBytes -= item.size;
      remaining -= 1;
      evicted += 1;
    }
  } catch {
    // best-effort cache hygiene
  }
  return { evicted };
}

export async function renderScannedPdfWithPdfJsCanvas(
  filePath: string,
  outDir: string,
  maxPages: number,
  maxImageBytes: number,
  docName: string
): Promise<{
  totalPages: number;
  images: ScannedPdfPageImage[];
  imageFiles: Array<{ pageNumber: number; file: string; mimeType: string }>;
} | null> {
  try {
    const req = createRequire(import.meta.url);
    const pdfPkgPath = req.resolve("pdfjs-dist/package.json");
    const canvasMod = createRequire(pdfPkgPath)("@napi-rs/canvas") as typeof import("@napi-rs/canvas");
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdfBytes = await readFile(filePath);
    const task = pdfjs.getDocument({
      data: new Uint8Array(pdfBytes),
      ...resolveOfficePdfJsAssetOptions(),
      useSystemFonts: false,
      disableFontFace: true,
      useWorkerFetch: false,
      useWasm: false,
      enableXfa: false,
      disableAutoFetch: true,
      disableStream: true,
      verbosity: 0,
      maxImageSize: MAX_PDFJS_CANVAS_PIXELS,
    });
    try {
      const doc = await task.promise;
      const pageCount = Math.min(doc.numPages, maxPages);
      const images: ScannedPdfPageImage[] = [];
      const imageFiles: Array<{ pageNumber: number; file: string; mimeType: string }> = [];
      for (let pageNo = 1; pageNo <= pageCount; pageNo += 1) {
        const page = await doc.getPage(pageNo);
        try {
          const baseViewport = page.getViewport({ scale: 1 });
          const maxDim = Math.max(baseViewport.width, baseViewport.height, 1);
          let scale = Math.min(2.0, 1440 / maxDim);
          const rawPixels = baseViewport.width * scale * baseViewport.height * scale;
          if (rawPixels > MAX_PDFJS_CANVAS_PIXELS) {
            scale *= Math.sqrt(MAX_PDFJS_CANVAS_PIXELS / rawPixels);
          }
          const viewport = page.getViewport({ scale: Math.max(0.25, scale) });
          const width = Math.max(1, Math.ceil(viewport.width));
          const height = Math.max(1, Math.ceil(viewport.height));
          const canvas = canvasMod.createCanvas(width, height);
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, width, height);
          await page.render({ canvas: canvas as never, viewport }).promise;
          const fileName = `pdfjs-page-${String(pageNo).padStart(2, "0")}.jpg`;
          const outPath = join(outDir, fileName);
          const jpegBuf = canvas.toBuffer("image/jpeg", 78);
          await writeFile(outPath, jpegBuf);
          const img = await readImageIfBounded(outPath, pageNo, "image/jpeg", maxImageBytes, docName);
          if (img) {
            images.push(img);
            imageFiles.push({ pageNumber: pageNo, file: fileName, mimeType: "image/jpeg" });
          }
        } finally {
          page.cleanup();
        }
      }
      if (images.length === 0) return null;
      return { totalPages: doc.numPages, images, imageFiles };
    } finally {
      await task.destroy();
    }
  } catch {
    return null;
  }
}

async function readImageIfBounded(
  imgPath: string,
  pageNumber: number,
  mimeType: string,
  maxBytes: number,
  docName: string
): Promise<ScannedPdfPageImage | null> {
  try {
    const info = await stat(imgPath);
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null;
    const bytes = await readFile(imgPath);
    return {
      pageNumber,
      mimeType,
      data: bytes.toString("base64"),
      label: `${docName} · 第 ${pageNumber} 页（扫描件渲染图）`,
    };
  } catch {
    return null;
  }
}

const inflightSwiftCompile = new Map<string, Promise<string | null>>();

async function isOwnedByCurrentUser(targetPath: string): Promise<boolean> {
  if (typeof process.getuid !== "function") return true;
  const info = await stat(targetPath).catch(() => null);
  return Boolean(info && info.uid === process.getuid());
}

async function ensureCompiledSwiftVisionBinary(baseCacheDir: string): Promise<string | null> {
  const swiftcBin = await findBinary(["/usr/bin/swiftc"], "swiftc");
  if (!swiftcBin) return null;
  const scriptHash = createHash("sha1").update(SWIFT_PDF_VISION_SCRIPT).digest("hex").slice(0, 12);
  const binDir = join(baseCacheDir, "bin");
  const binPath = join(binDir, `veloom-pdf-vision-${scriptHash}`);
  if ((await fileExists(binPath)) && (await isOwnedByCurrentUser(binPath))) {
    return binPath;
  }

  const existing = inflightSwiftCompile.get(binPath);
  if (existing) return existing;

  const compilePromise = (async (): Promise<string | null> => {
    const { randomUUID } = await import("node:crypto");
    const { rename, chmod, rm } = await import("node:fs/promises");
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    const unique = `${process.pid}-${randomUUID().slice(0, 8)}`;
    const srcPath = join(binDir, `veloom-pdf-vision-${scriptHash}.${unique}.swift`);
    const tmpBin = `${binPath}.${unique}.tmp`;
    await writeFile(srcPath, SWIFT_PDF_VISION_SCRIPT, { encoding: "utf8", mode: 0o600 });
    try {
      await execFileAsync(swiftcBin, ["-Onone", srcPath, "-o", tmpBin], { timeout: 25_000 });
      await chmod(tmpBin, 0o700).catch(() => {});
      await rename(tmpBin, binPath).catch(async () => {
        if (!((await fileExists(binPath)) && (await isOwnedByCurrentUser(binPath)))) {
          throw new Error("无法保存 Vision 辅助程序");
        }
      });
      return binPath;
    } catch {
      await rm(tmpBin, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
      return null;
    } finally {
      await rm(srcPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
    }
  })();

  inflightSwiftCompile.set(binPath, compilePromise);
  try {
    return await compilePromise;
  } finally {
    if (inflightSwiftCompile.get(binPath) === compilePromise) {
      inflightSwiftCompile.delete(binPath);
    }
  }
}

interface CachedManifest {
  method: ScannedPdfFallbackResult["method"];
  totalPages: number;
  ocrText: string | null;
  imageFiles: Array<{ pageNumber: number; file: string; mimeType: string }>;
}

/**
 * Multi-tier scanned PDF fallback:
 * 1. macOS PDFKit + Apple Vision OCR (produces BOTH zh/en OCR text and JPEG page images)
 * 2. pdftoppm (cross-platform Poppler multi-page JPEG rasterization)
 * 3. Bundled pdfjs-dist + @napi-rs/canvas (zero-dependency cross-platform Windows/Linux/macOS renderer)
 * 4. macOS sips / qlmanage (fallback page-1 rasterization)
 * Results are cached on disk keyed by content metadata (path + mtime + size) with TTL and capacity eviction.
 */
export async function extractScannedPdfFallback(
  filePath: string,
  options?: {
    maxPages?: number;
    maxImageBytes?: number;
    cacheDir?: string;
    totalPagesHint?: number;
    signal?: AbortSignal;
    /** Skip OS-specific external tools (Swift Vision / pdftoppm) to force bundled pdfjs-canvas fallback. */
    preferBundledRenderer?: boolean;
  }
): Promise<ScannedPdfFallbackResult> {
  options?.signal?.throwIfAborted();
  return await ocrSemaphore.run(async () => {
    options?.signal?.throwIfAborted();
    return await extractScannedPdfFallbackInner(filePath, options);
  }, options?.signal);
}

async function extractScannedPdfFallbackInner(
  filePath: string,
  options?: {
    maxPages?: number;
    maxImageBytes?: number;
    cacheDir?: string;
    totalPagesHint?: number;
    signal?: AbortSignal;
    preferBundledRenderer?: boolean;
  }
): Promise<ScannedPdfFallbackResult> {
  const maxPages = Math.max(1, Math.min(6, options?.maxPages ?? 4));
  const maxImageBytes = options?.maxImageBytes ?? MAX_FALLBACK_IMAGE_BYTES;
  const docName = basename(filePath);
  const warnings: string[] = [];

  const baseCache = options?.cacheDir ?? join(tmpdir(), "veloom-scanned-pdf-cache");
  let cacheEntryDir: string | null = null;
  let manifestPath: string | null = null;
  try {
    const info = await stat(filePath);
    const key = createHash("sha1")
      .update(
        `${filePath}:${info.mtimeMs}:${info.size}:p${maxPages}${options?.preferBundledRenderer ? ":bundled" : ""}`
      )
      .digest("hex");
    cacheEntryDir = join(baseCache, key);
    manifestPath = join(cacheEntryDir, "manifest.json");
    await mkdir(cacheEntryDir, { recursive: true });

    if (await fileExists(manifestPath)) {
      const manifestStat = await stat(manifestPath).catch(() => null);
      const fresh = Boolean(manifestStat && Date.now() - manifestStat.mtimeMs <= SCANNED_PDF_CACHE_TTL_MS);
      if (fresh) {
        const cached = JSON.parse(await readFile(manifestPath, "utf8")) as CachedManifest;
        const images: ScannedPdfPageImage[] = [];
        for (const item of cached.imageFiles ?? []) {
          const loaded = await readImageIfBounded(
            join(cacheEntryDir, item.file),
            item.pageNumber,
            item.mimeType,
            maxImageBytes,
            docName
          );
          if (loaded) images.push(loaded);
        }
        if (images.length > 0 || cached.ocrText) {
          return {
            method: cached.method,
            ocrText: cached.ocrText,
            images,
            totalPages: cached.totalPages || options?.totalPagesHint || images.length,
            renderedPages: images.length,
            warnings,
          };
        }
      }
    }
  } catch {
    cacheEntryDir = join(tmpdir(), `veloom-scanned-pdf-${Date.now()}`);
    manifestPath = join(cacheEntryDir, "manifest.json");
    await mkdir(cacheEntryDir, { recursive: true }).catch(() => {});
  }

  const outDir = cacheEntryDir!;
  const sharedBinRoot =
    options?.cacheDir ?? join(tmpdir(), `veloom-scanned-pdf-cache-${process.getuid?.() ?? "user"}`);
  const persistManifest = async (manifest: CachedManifest): Promise<void> => {
    if (manifestPath) await writeFile(manifestPath, JSON.stringify(manifest), "utf8").catch(() => {});
    void pruneScannedPdfCache(baseCache);
  };

  // Tier 1: macOS native PDFKit + Vision OCR (compile-once cached native binary for ~200ms runs)
  if (!options?.preferBundledRenderer && process.platform === "darwin") {
    const compiledBin = await ensureCompiledSwiftVisionBinary(sharedBinRoot);
    if (compiledBin) {
      try {
        const { stdout } = await execFileAsync(compiledBin, [filePath, outDir, String(maxPages)], {
          timeout: 20_000,
          maxBuffer: 8 * 1024 * 1024,
          signal: options?.signal,
        });
        const parsed = JSON.parse(stdout.trim()) as {
          totalPages?: number;
          pages?: Array<{ page: number; imageFile: string; text?: string }>;
        };
        const pages = Array.isArray(parsed.pages) ? parsed.pages : [];
        const images: ScannedPdfPageImage[] = [];
        const imageFiles: CachedManifest["imageFiles"] = [];
        const ocrChunks: string[] = [];

        for (const p of pages) {
          const text = (p.text || "").trim();
          if (text) ocrChunks.push(`[第 ${p.page} 页 OCR]\n${text}`);
          const img = await readImageIfBounded(
            join(outDir, p.imageFile),
            p.page,
            "image/jpeg",
            maxImageBytes,
            docName
          );
          if (img) {
            images.push(img);
            imageFiles.push({ pageNumber: p.page, file: p.imageFile, mimeType: "image/jpeg" });
          }
        }

        const totalPages = parsed.totalPages || options?.totalPagesHint || pages.length;
        const ocrText = ocrChunks.length > 0 ? safeSliceUtf16(ocrChunks.join("\n\n"), 0, 14_000) : null;
        if (images.length > 0 || ocrText) {
          await persistManifest({ method: "swift_vision", totalPages, ocrText, imageFiles });
          return {
            method: "swift_vision",
            ocrText,
            images,
            totalPages,
            renderedPages: images.length,
            warnings,
          };
        }
      } catch (err) {
        if (options?.signal?.aborted) throw err;
        warnings.push(
          `macOS Vision OCR 不可用，已尝试图像渲染回退：${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  // Tier 2: pdftoppm (Poppler on Windows / Linux / macOS)
  const pdftoppm = options?.preferBundledRenderer ? null : await resolveScannedPdfPdftoppmBinary();
  if (pdftoppm) {
    try {
      const prefix = join(outDir, "ppm");
      await execFileAsync(
        pdftoppm,
        ["-jpeg", "-r", "144", "-f", "1", "-l", String(maxPages), filePath, prefix],
        {
          timeout: 20_000,
          windowsHide: true,
          signal: options?.signal,
        }
      );
      const files = (await readdir(outDir))
        .filter((f) => f.startsWith("ppm-") && (f.endsWith(".jpg") || f.endsWith(".jpeg")))
        .sort();
      const images: ScannedPdfPageImage[] = [];
      const imageFiles: CachedManifest["imageFiles"] = [];
      for (let i = 0; i < files.length; i += 1) {
        const img = await readImageIfBounded(
          join(outDir, files[i]),
          i + 1,
          "image/jpeg",
          maxImageBytes,
          docName
        );
        if (img) {
          images.push(img);
          imageFiles.push({ pageNumber: i + 1, file: files[i], mimeType: "image/jpeg" });
        }
      }
      if (images.length > 0) {
        const totalPages = options?.totalPagesHint || images.length;
        await persistManifest({ method: "pdftoppm", totalPages, ocrText: null, imageFiles });
        return {
          method: "pdftoppm",
          ocrText: null,
          images,
          totalPages,
          renderedPages: images.length,
          warnings,
        };
      }
    } catch (err) {
      if (options?.signal?.aborted) throw err;
      // continue to bundled pdfjs-dist + @napi-rs/canvas renderer
    }
  }

  // Tier 3: Bundled cross-platform pdfjs-dist + @napi-rs/canvas (works on Windows/Linux/macOS with zero external binaries)
  const pdfJsRendered = await renderScannedPdfWithPdfJsCanvas(
    filePath,
    outDir,
    maxPages,
    maxImageBytes,
    docName
  );
  if (pdfJsRendered && pdfJsRendered.images.length > 0) {
    const totalPages = pdfJsRendered.totalPages || options?.totalPagesHint || pdfJsRendered.images.length;
    await persistManifest({
      method: "pdfjs_canvas",
      totalPages,
      ocrText: null,
      imageFiles: pdfJsRendered.imageFiles,
    });
    return {
      method: "pdfjs_canvas",
      ocrText: null,
      images: pdfJsRendered.images,
      totalPages,
      renderedPages: pdfJsRendered.images.length,
      warnings,
    };
  }

  // Tier 4: macOS built-in sips (renders page 1 with zero extra toolchain)
  if (process.platform === "darwin" && (await fileExists("/usr/bin/sips"))) {
    try {
      const outFile = "sips-page-01.jpg";
      const outPath = join(outDir, outFile);
      await execFileAsync(
        "/usr/bin/sips",
        ["-s", "format", "jpeg", "-s", "formatOptions", "78", "-Z", "1440", filePath, "--out", outPath],
        { timeout: 12_000, signal: options?.signal }
      );
      const img = await readImageIfBounded(outPath, 1, "image/jpeg", maxImageBytes, docName);
      if (img) {
        const totalPages = options?.totalPagesHint || 1;
        await persistManifest({
          method: "sips",
          totalPages,
          ocrText: null,
          imageFiles: [{ pageNumber: 1, file: outFile, mimeType: "image/jpeg" }],
        });
        return { method: "sips", ocrText: null, images: [img], totalPages, renderedPages: 1, warnings };
      }
    } catch (err) {
      if (options?.signal?.aborted) throw err;
      // continue to qlmanage
    }
  }

  // Tier 5: macOS built-in qlmanage thumbnail fallback
  if (process.platform === "darwin" && (await fileExists("/usr/bin/qlmanage"))) {
    try {
      await execFileAsync("/usr/bin/qlmanage", ["-t", "-s", "1440", "-o", outDir, filePath], {
        timeout: 12_000,
        signal: options?.signal,
      });
      const pngs = (await readdir(outDir)).filter((f) => f.toLowerCase().endsWith(".png")).sort();
      if (pngs[0]) {
        const img = await readImageIfBounded(join(outDir, pngs[0]), 1, "image/png", maxImageBytes, docName);
        if (img) {
          const totalPages = options?.totalPagesHint || 1;
          await persistManifest({
            method: "qlmanage",
            totalPages,
            ocrText: null,
            imageFiles: [{ pageNumber: 1, file: pngs[0], mimeType: "image/png" }],
          });
          return { method: "qlmanage", ocrText: null, images: [img], totalPages, renderedPages: 1, warnings };
        }
      }
    } catch (err) {
      if (options?.signal?.aborted) throw err;
      // fall through
    }
  }

  return {
    method: "none",
    ocrText: null,
    images: [],
    totalPages: options?.totalPagesHint || 0,
    renderedPages: 0,
    warnings,
  };
}
