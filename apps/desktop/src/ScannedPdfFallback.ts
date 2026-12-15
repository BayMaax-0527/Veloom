import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { platformAdapter } from "../../../packages/shared/src/PlatformAdapter.js";

const execFileAsync = promisify(execFile);

const MAX_FALLBACK_IMAGE_BYTES = 4 * 1024 * 1024;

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
          formatted.push(`${chunk.slice(0, remain)}…`);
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
  method: "swift_vision" | "pdftoppm" | "sips" | "qlmanage" | "none";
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
    const { stdout } = await execFileAsync(platformAdapter.whichCommand, [name], { timeout: 2000 });
    const found = stdout.trim().split(/\r?\n/)[0]?.trim();
    return found || null;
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
 * 2. pdftoppm (multi-page JPEG rasterization for multimodal LLMs)
 * 3. macOS sips / qlmanage (zero-dependency page-1 JPEG/PNG rasterization)
 * Results are cached on disk keyed by content metadata (path + mtime + size).
 */
export async function extractScannedPdfFallback(
  filePath: string,
  options?: {
    maxPages?: number;
    maxImageBytes?: number;
    cacheDir?: string;
    totalPagesHint?: number;
  }
): Promise<ScannedPdfFallbackResult> {
  const maxPages = Math.max(1, Math.min(6, options?.maxPages ?? 4));
  const maxImageBytes = options?.maxImageBytes ?? MAX_FALLBACK_IMAGE_BYTES;
  const docName = basename(filePath);
  const warnings: string[] = [];

  let cacheEntryDir: string | null = null;
  let manifestPath: string | null = null;
  try {
    const info = await stat(filePath);
    const key = createHash("sha1")
      .update(`${filePath}:${info.mtimeMs}:${info.size}:p${maxPages}`)
      .digest("hex");
    const baseCache = options?.cacheDir ?? join(tmpdir(), "veloom-scanned-pdf-cache");
    cacheEntryDir = join(baseCache, key);
    manifestPath = join(cacheEntryDir, "manifest.json");
    await mkdir(cacheEntryDir, { recursive: true });

    if (await fileExists(manifestPath)) {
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
  } catch {
    cacheEntryDir = join(tmpdir(), `veloom-scanned-pdf-${Date.now()}`);
    manifestPath = join(cacheEntryDir, "manifest.json");
    await mkdir(cacheEntryDir, { recursive: true }).catch(() => {});
  }

  const outDir = cacheEntryDir!;
  const sharedBinRoot =
    options?.cacheDir ?? join(tmpdir(), `veloom-scanned-pdf-cache-${process.getuid?.() ?? "user"}`);

  // Tier 1: macOS native PDFKit + Vision OCR (compile-once cached native binary for ~200ms runs)
  if (process.platform === "darwin") {
    const compiledBin = await ensureCompiledSwiftVisionBinary(sharedBinRoot);
    if (compiledBin) {
      try {
        const { stdout } = await execFileAsync(compiledBin, [filePath, outDir, String(maxPages)], {
          timeout: 20_000,
          maxBuffer: 8 * 1024 * 1024,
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
        const ocrText = ocrChunks.length > 0 ? ocrChunks.join("\n\n").slice(0, 14_000) : null;
        if (images.length > 0 || ocrText) {
          const manifest: CachedManifest = { method: "swift_vision", totalPages, ocrText, imageFiles };
          if (manifestPath) await writeFile(manifestPath, JSON.stringify(manifest), "utf8").catch(() => {});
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
        warnings.push(
          `macOS Vision OCR 不可用，已尝试图像渲染回退：${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  // Tier 2: pdftoppm (poppler)
  const pdftoppm = await findBinary(
    ["/opt/homebrew/bin/pdftoppm", "/usr/local/bin/pdftoppm", "/usr/bin/pdftoppm"],
    "pdftoppm"
  );
  if (pdftoppm) {
    try {
      const prefix = join(outDir, "ppm");
      await execFileAsync(
        pdftoppm,
        ["-jpeg", "-r", "144", "-f", "1", "-l", String(maxPages), filePath, prefix],
        {
          timeout: 20_000,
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
        const manifest: CachedManifest = { method: "pdftoppm", totalPages, ocrText: null, imageFiles };
        if (manifestPath) await writeFile(manifestPath, JSON.stringify(manifest), "utf8").catch(() => {});
        return {
          method: "pdftoppm",
          ocrText: null,
          images,
          totalPages,
          renderedPages: images.length,
          warnings,
        };
      }
    } catch {
      // continue to macOS sips/qlmanage
    }
  }

  // Tier 3: macOS built-in sips (renders page 1 with zero extra toolchain)
  if (process.platform === "darwin" && (await fileExists("/usr/bin/sips"))) {
    try {
      const outFile = "sips-page-01.jpg";
      const outPath = join(outDir, outFile);
      await execFileAsync(
        "/usr/bin/sips",
        ["-s", "format", "jpeg", "-s", "formatOptions", "78", "-Z", "1440", filePath, "--out", outPath],
        { timeout: 12_000 }
      );
      const img = await readImageIfBounded(outPath, 1, "image/jpeg", maxImageBytes, docName);
      if (img) {
        const totalPages = options?.totalPagesHint || 1;
        const manifest: CachedManifest = {
          method: "sips",
          totalPages,
          ocrText: null,
          imageFiles: [{ pageNumber: 1, file: outFile, mimeType: "image/jpeg" }],
        };
        if (manifestPath) await writeFile(manifestPath, JSON.stringify(manifest), "utf8").catch(() => {});
        return { method: "sips", ocrText: null, images: [img], totalPages, renderedPages: 1, warnings };
      }
    } catch {
      // continue to qlmanage
    }
  }

  // Tier 4: macOS built-in qlmanage thumbnail fallback
  if (process.platform === "darwin" && (await fileExists("/usr/bin/qlmanage"))) {
    try {
      await execFileAsync("/usr/bin/qlmanage", ["-t", "-s", "1440", "-o", outDir, filePath], {
        timeout: 12_000,
      });
      const pngs = (await readdir(outDir)).filter((f) => f.toLowerCase().endsWith(".png")).sort();
      if (pngs[0]) {
        const img = await readImageIfBounded(join(outDir, pngs[0]), 1, "image/png", maxImageBytes, docName);
        if (img) {
          const totalPages = options?.totalPagesHint || 1;
          const manifest: CachedManifest = {
            method: "qlmanage",
            totalPages,
            ocrText: null,
            imageFiles: [{ pageNumber: 1, file: pngs[0], mimeType: "image/png" }],
          };
          if (manifestPath) await writeFile(manifestPath, JSON.stringify(manifest), "utf8").catch(() => {});
          return { method: "qlmanage", ocrText: null, images: [img], totalPages, renderedPages: 1, warnings };
        }
      }
    } catch {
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
