import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { decodeXmlEntities, normalizeOfficePartPath } from "@veloom/shared/OfficeXmlHelpers.js";
import { MAX_OFFICE_ARCHIVE_BYTES } from "@veloom/shared/SafeOfficeZip.js";
import type { OfficePreviewData, PptSlidePreview, WordBlockPreview } from "@veloom/shared/Types.js";
import { renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import { computeFileRevisionSha256 } from "./FileSnapshotStore.js";
import { HARDENED_PDFJS_OPTIONS, sofficeSemaphore } from "./LocalMediaLimiter.js";
import {
  findSofficeBinary,
  MAX_PDF_BYTES,
  type OfficePreviewConvertOptions,
  officeFontEnvironment,
  prunePreviewCache,
  retainPreviewCacheKey,
  runSofficeIsolatedProcess,
  SOFFICE_HEADLESS_FLAGS,
} from "./OfficePreviewSoffice.js";
import {
  buildParagraphWordBlocks,
  readDocxBlocksFromPath,
  readLegacyDocBlocksViaMacTextutil,
} from "./OfficePreviewWord.js";
import { parseStyledPptxSlides } from "./PptxPreviewParser.js";

export {
  findSofficeBinary,
  type OfficePreviewConvertOptions,
  officeFontEnvironment,
  prunePreviewCache,
  resetSofficeBinaryCache,
  setCustomSofficeBinaryPath,
  setSofficePluginEnabled,
} from "./OfficePreviewSoffice.js";
export { parseMammothHtmlToBlocks } from "./OfficePreviewWord.js";
export { decodeXmlEntities };
export const normalizePptxTargetPath = normalizeOfficePartPath;

const inflightPdfConversions = new Map<string, Promise<Buffer | null>>();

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
  pdfInput: string | Buffer | Uint8Array,
  maxPages = 5
): Promise<{ degraded: boolean; retentionRatio: number }> {
  const sourceSet = collectDistinctCjkCodepoints(sourceText);
  if (sourceSet.size < 6) return { degraded: false, retentionRatio: 1 };
  try {
    const pdfData =
      typeof pdfInput === "string"
        ? new Uint8Array(Buffer.from(pdfInput, "base64"))
        : pdfInput instanceof Uint8Array
          ? pdfInput
          : new Uint8Array(pdfInput);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({
      data: pdfData,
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

export async function tryConvertOfficeToPdfBuffer(
  filePath: string,
  cacheDir: string,
  options?: OfficePreviewConvertOptions
): Promise<Buffer | null> {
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
    const task = (async (): Promise<Buffer | null> => {
      try {
        await mkdir(cacheDir, { recursive: true });
        const cachedPdf = join(cacheDir, cacheFileName);
        try {
          const cachedStat = await stat(cachedPdf);
          if (cachedStat.size > MAX_PDF_BYTES) return null;
          return await readFile(cachedPdf);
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
          return buf;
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

export async function tryConvertOfficeToPdfBase64(
  filePath: string,
  cacheDir: string,
  options?: OfficePreviewConvertOptions
): Promise<string | null> {
  const buf = await tryConvertOfficeToPdfBuffer(filePath, cacheDir, options);
  return buf ? buf.toString("base64") : null;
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
        return { blocks: buildParagraphWordBlocks(rawText), warnings: [] };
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

  if (ext === ".doc") {
    const viaMacTextutil = await readLegacyDocBlocksViaMacTextutil(filePath);
    if (viaMacTextutil) return viaMacTextutil;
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

async function sniffZipMagicHeader(filePath: string): Promise<boolean> {
  const info = await stat(filePath).catch(() => null);
  if (!info || info.size < 4 || info.size > MAX_OFFICE_ARCHIVE_BYTES) return false;
  const fh = await open(filePath, "r").catch(() => null);
  if (!fh) return false;
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await fh.read(header, 0, 4, 0);
    return (
      bytesRead === 4 && header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04
    );
  } finally {
    await fh.close().catch(() => {});
  }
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
    const [finalParsed, pdfBuf] =
      ext === ".doc"
        ? [parsed!, await tryConvertOfficeToPdfBuffer(filePath, cacheDir)]
        : await Promise.all([readWordBlocks(filePath), tryConvertOfficeToPdfBuffer(filePath, cacheDir)]);
    const warnings = [...finalParsed.warnings];
    let pdfCjkDegraded = false;
    if (pdfBuf && finalParsed.blocks.length > 0) {
      const sampleText = finalParsed.blocks
        .slice(0, 24)
        .map((b) => b.text)
        .join("\n");
      const fidelity = await assessOfficePdfCjkFidelity(sampleText, pdfBuf);
      if (fidelity.degraded) {
        pdfCjkDegraded = true;
        warnings.push("检测到本机 LibreOffice 导出的 PDF 存在中文字形缺失，已自动切换为高可读结构化视图。");
      }
    }
    return {
      kind: "word",
      wordBlocks: finalParsed.blocks,
      ...(pdfBuf
        ? binaryPdf
          ? { pdfBytes: Uint8Array.from(pdfBuf).buffer }
          : { pdfBase64: pdfBuf.toString("base64") }
        : {}),
      libreOfficeUsed: Boolean(pdfBuf),
      pdfCjkDegraded: pdfCjkDegraded || undefined,
      warnings,
      ...(revision ? { revision } : {}),
    };
  }

  if (ext === ".pptx" || ext === ".ppt") {
    const pdfBuf = await tryConvertOfficeToPdfBuffer(filePath, cacheDir);
    if (ext === ".ppt") {
      const isZipPptx = await sniffZipMagicHeader(filePath);
      if (isZipPptx) {
        const parsed = await readPptxSlides(filePath);
        return {
          kind: "ppt",
          pptSlides: parsed.slides,
          aspectRatio: parsed.aspectRatio,
          ...(pdfBuf
            ? binaryPdf
              ? { pdfBytes: Uint8Array.from(pdfBuf).buffer }
              : { pdfBase64: pdfBuf.toString("base64") }
            : {}),
          libreOfficeUsed: Boolean(pdfBuf),
          readOnly: true,
          warnings: parsed.warnings,
          ...(revision ? { revision } : {}),
        };
      }
      return {
        kind: "ppt",
        ...(pdfBuf
          ? binaryPdf
            ? { pdfBytes: Uint8Array.from(pdfBuf).buffer }
            : { pdfBase64: pdfBuf.toString("base64") }
          : {}),
        libreOfficeUsed: Boolean(pdfBuf),
        readOnly: true,
        pptSlides: [],
        warnings: pdfBuf ? [] : ["旧版 .ppt 二进制格式需要转为 .pptx 或安装 LibreOffice 以启用预览。"],
        ...(revision ? { revision } : {}),
      };
    }
    const parsed = await readPptxSlides(filePath);
    const warnings = [...parsed.warnings];
    let pdfCjkDegraded = false;
    if (pdfBuf && parsed.slides.length > 0) {
      const sampleSlides = parsed.slides.slice(0, 5);
      const sampleText = sampleSlides
        .map((sl) => [sl.title, ...sl.blocks.map((b) => b.text)].join("\n"))
        .join("\n");
      const fidelity = await assessOfficePdfCjkFidelity(sampleText, pdfBuf, sampleSlides.length);
      if (fidelity.degraded) {
        pdfCjkDegraded = true;
        warnings.push("检测到本机 LibreOffice 导出的 PDF 存在中文字形缺失，已自动切换为高可读结构化视图。");
      }
    }
    return {
      kind: "ppt",
      pptSlides: parsed.slides,
      aspectRatio: parsed.aspectRatio,
      ...(pdfBuf
        ? binaryPdf
          ? { pdfBytes: Uint8Array.from(pdfBuf).buffer }
          : { pdfBase64: pdfBuf.toString("base64") }
        : {}),
      libreOfficeUsed: Boolean(pdfBuf),
      pdfCjkDegraded: pdfCjkDegraded || undefined,
      warnings,
      ...(revision ? { revision } : {}),
    };
  }

  throw new Error(`不支持的文档预览格式：${ext || "未知"}`);
}

export async function readPdfPagesFromBytes(
  bytes: Uint8Array,
  maxPages = Infinity
): Promise<Array<{ number: number; text: string; totalPages: number }>> {
  const out: Array<{ number: number; text: string; totalPages: number }> = [];
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: bytes,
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
      out.push({ number, text, totalPages: doc.numPages });
    }
  } finally {
    await task.destroy();
  }
  return out;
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
