import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import type { ExtractZipResult, ZipArchivePreviewData } from "@veloom/shared";
import { withPathWriteLock } from "@veloom/shared/DirectoryWriteLock.js";
import { DEFAULT_SENSITIVE_PATTERNS, isProtectedSensitiveFile } from "@veloom/shared/SensitivePathRules.js";
import {
  assertSafeZipForExtraction,
  inspectZipBuffer,
  MAX_ZIP_INSPECT_FILE_BYTES,
} from "@veloom/shared/ZipArchiveInspect.js";
import { MAX_ARCHIVE_UNCOMPRESSED_BYTES, safeExtractZipArchive } from "./SafeArchiveExtract.js";
import { isBlockedSensitiveHostPath } from "./SecurityRules.js";

function sanitizeSubfolderStem(zipFileName: string): string {
  const ext = extname(zipFileName);
  const rawStem = ext ? zipFileName.slice(0, -ext.length) : zipFileName;
  const cleaned = rawStem
    .normalize("NFC")
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, " ")
    .replace(/\.{2,}/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^\.+|[. ]+$/g, "")
    .trim();
  return cleaned || "archive-extracted";
}

async function allocateUniqueSiblingDirPath(parentDir: string, baseName: string): Promise<string> {
  for (let seq = 1; seq <= 256; seq++) {
    const folderName = seq === 1 ? baseName : `${baseName} (${seq})`;
    const candidate = join(parentDir, folderName);
    const exists = await lstat(candidate)
      .then(() => true)
      .catch(() => false);
    if (!exists) return candidate;
  }
  throw new Error("同名解压目录数量过多，请先整理当前目录后再试");
}

async function countFilesRecursive(dirPath: string): Promise<number> {
  let count = 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      count += await countFilesRecursive(full);
    } else if (entry.isFile()) {
      count += 1;
    }
  }
  return count;
}

/**
 * Inspects a `.zip` archive in read-only mode without extracting any file to disk.
 * Flags path-traversal, absolute-path, and symlink entries in `skippedUnsafeCount`.
 */
export async function inspectWorkspaceZip(filePath: string): Promise<ZipArchivePreviewData> {
  const info = await stat(filePath);
  if (!info.isFile()) {
    throw new Error("目标路径不是有效的 ZIP 文件");
  }
  if (info.size > MAX_ZIP_INSPECT_FILE_BYTES) {
    throw new Error("ZIP 压缩包超过 100 MB 预览上限");
  }
  const buf = await readFile(filePath);
  return inspectZipBuffer(buf, basename(filePath));
}

export interface ExtractWorkspaceZipOptions {
  dataDir?: string | null;
  allowedDataSubdirs?: string[];
  protectedFilePatterns?: string[];
  maxUncompressedBytes?: number;
  assertInside?: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>;
}

/**
 * Safely extracts a workspace `.zip` archive into a newly allocated non-overwriting sibling subfolder,
 * enforcing path traversal, symlink, encrypted-entry, and Zip-Bomb defenses before and during extraction.
 */
export async function extractWorkspaceZipToSubfolder(
  filePath: string,
  projectRoot: string,
  options?: ExtractWorkspaceZipOptions
): Promise<ExtractZipResult> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      return { ok: false, error: "目标路径不是有效的 ZIP 文件" };
    }
    if (info.size > MAX_ZIP_INSPECT_FILE_BYTES) {
      return { ok: false, error: "ZIP 压缩包超过 100 MB 解压上限" };
    }
    const maxUncompressedBytes = options?.maxUncompressedBytes ?? MAX_ARCHIVE_UNCOMPRESSED_BYTES;
    const rawBuf = await readFile(filePath);
    const inspected = assertSafeZipForExtraction(rawBuf, basename(filePath), {
      maxTotalUncompressedBytes: maxUncompressedBytes,
    });
    const mergedPatterns = [
      ...new Set([...DEFAULT_SENSITIVE_PATTERNS, ...(options?.protectedFilePatterns ?? [])]),
    ];
    for (const entry of inspected.allEntries) {
      const normalizedRel = entry.normalizedPath.replace(/\/+$/, "");
      const segments = normalizedRel.split("/").filter(Boolean);
      if (segments.some((seg) => seg.toLowerCase() === ".git")) {
        return {
          ok: false,
          error: `安全拦截：ZIP 压缩包包含受保护的 .git 目录条目（${normalizedRel}），已阻止解压`,
        };
      }
      const sensitive = isProtectedSensitiveFile(normalizedRel, mergedPatterns);
      if (sensitive.protected) {
        return {
          ok: false,
          error: `安全拦截：ZIP 压缩包包含受保护敏感文件「${normalizedRel}」（命中规则：${sensitive.matchedRule}），已阻止解压`,
        };
      }
    }

    const parentDir = dirname(filePath);
    const stem = sanitizeSubfolderStem(basename(filePath));

    return await withPathWriteLock(parentDir, async () => {
      const candidateDir = await allocateUniqueSiblingDirPath(parentDir, stem);
      const safeTargetDir = options?.assertInside
        ? await options.assertInside(candidateDir, projectRoot, true)
        : candidateDir;

      const blocked = isBlockedSensitiveHostPath({
        realTargetPath: safeTargetDir,
        dataDir: options?.dataDir,
        allowedDataSubdirs: options?.allowedDataSubdirs ?? [projectRoot],
        protectedFilePatterns: options?.protectedFilePatterns,
      });
      if (blocked.blocked) {
        return { ok: false, error: `安全拦截：无法解压到受保护路径（${blocked.reason}）` };
      }

      const files = inspected.allEntries
        .filter((entry) => !entry.isDirectory)
        .map((entry) => entry.normalizedPath);
      await safeExtractZipArchive({ bytes: rawBuf, files }, safeTargetDir, {
        mergeIntoDest: false,
        maxUncompressedBytes,
        preserveExecutableMode: false,
      });
      const extractedCount = await countFilesRecursive(safeTargetDir);
      const relDir = relative(projectRoot, safeTargetDir).replaceAll(sep, "/");
      return {
        ok: true,
        targetDir: safeTargetDir,
        relativeTargetDir: relDir,
        extractedCount,
      };
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
