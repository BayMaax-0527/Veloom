import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export interface PdfJsNodeAssetOptions {
  cMapUrl?: string;
  cMapPacked?: true;
  standardFontDataUrl?: string;
}

function ensureTrailingSlash(dirPath: string): string {
  return `${dirPath.replace(/[\\/]+$/, "")}/`;
}

function resolveAssetsFromBaseDir(baseDir: string): PdfJsNodeAssetOptions {
  const cmapsDir = join(baseDir, "cmaps");
  const fontsDir = join(baseDir, "standard_fonts");
  const hasCmaps = existsSync(cmapsDir);
  const hasFonts = existsSync(fontsDir);
  return {
    ...(hasCmaps ? { cMapUrl: ensureTrailingSlash(cmapsDir), cMapPacked: true as const } : {}),
    ...(hasFonts ? { standardFontDataUrl: ensureTrailingSlash(fontsDir) } : {}),
  };
}

let cachedAssetOptions: PdfJsNodeAssetOptions | undefined;

/**
 * Resolves pure filesystem directory paths (never `file://` URLs) with trailing `/`
 * for `pdfjs-dist/legacy/build/pdf.mjs`'s `NodeBinaryDataFactory`, which passes
 * `baseUrl + filename` directly to `fs.promises.readFile`.
 * Supports packaged Electron layouts (`process.resourcesPath`) and dev/unpacked
 * `node_modules/pdfjs-dist`.
 */
export function resolvePdfJsNodeAssetOptions(overrides?: {
  resourcesPath?: string | null;
  packageDir?: string | null;
  bypassCache?: boolean;
}): PdfJsNodeAssetOptions {
  const useCache =
    !overrides?.bypassCache && overrides?.resourcesPath === undefined && overrides?.packageDir === undefined;
  if (useCache && cachedAssetOptions) return cachedAssetOptions;

  const candidates: string[] = [];
  const resPath =
    overrides?.resourcesPath !== undefined
      ? overrides.resourcesPath
      : (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resPath) {
    candidates.push(
      join(resPath, "pdfjs"),
      join(resPath, "app.asar.unpacked", "node_modules", "pdfjs-dist"),
      join(resPath, "app", "node_modules", "pdfjs-dist")
    );
  }
  if (overrides?.packageDir !== undefined) {
    if (overrides.packageDir) candidates.push(overrides.packageDir);
  } else {
    try {
      const req = createRequire(import.meta.url);
      const pkgDir = dirname(req.resolve("pdfjs-dist/package.json"));
      const unpackedPkgDir = pkgDir.replace(/(^|[\\/])app\.asar(?=$|[\\/])/, "$1app.asar.unpacked");
      if (unpackedPkgDir !== pkgDir) candidates.push(unpackedPkgDir);
      candidates.push(pkgDir);
    } catch {
      // pdfjs-dist resolution unavailable
    }
  }

  let resolved: PdfJsNodeAssetOptions = {};
  for (const dir of candidates) {
    const found = resolveAssetsFromBaseDir(dir);
    if (found.cMapUrl && found.standardFontDataUrl) {
      resolved = found;
      break;
    }
    if (!resolved.cMapUrl && found.cMapUrl) {
      resolved = { ...resolved, cMapUrl: found.cMapUrl, cMapPacked: true };
    }
    if (!resolved.standardFontDataUrl && found.standardFontDataUrl) {
      resolved = { ...resolved, standardFontDataUrl: found.standardFontDataUrl };
    }
  }

  if (useCache) cachedAssetOptions = resolved;
  return resolved;
}
