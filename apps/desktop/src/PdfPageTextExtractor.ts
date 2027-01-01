import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { HARDENED_PDFJS_OPTIONS } from "./LocalMediaLimiter.js";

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

export async function readPdfPagesFromBytes(
  bytes: Buffer | Uint8Array,
  maxPages = Infinity
): Promise<Array<{ number: number; text: string; totalPages: number }>> {
  const out: Array<{ number: number; text: string; totalPages: number }> = [];
  const data = Buffer.isBuffer(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : bytes;
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data,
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
