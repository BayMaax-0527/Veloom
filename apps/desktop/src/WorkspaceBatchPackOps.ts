import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import { PDFDocument } from "pdf-lib";
import ZipStream from "zip-stream";
import type {
  MergeFilesToPdfInput,
  MergeFilesToPdfResult,
  PackCleanZipInput,
  PackCleanZipResult,
} from "@veloom/shared";
import { isHeicImageExt } from "@veloom/shared/AttachmentTypes.js";
import { withPathWriteLock } from "@veloom/shared/DirectoryWriteLock.js";
import { detectImageMime } from "@veloom/shared/ImageMimeSniff.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isProtectedSensitiveFile } from "@veloom/shared/SecurityRules.js";
import { canonicalPathsEqualSync, safeRelativeInsideRoot } from "@veloom/shared/WinFsHelpers.js";
import { trashBackupPath } from "./BackupTrash.js";
import { exportOrigin, type RecordExport, retainExportOrigin } from "./CoreExportOrigins.js";
import { transcodeHeicFileToJpegBuffer, type TranscodeHeicOptions } from "./HeicImageIntake.js";
import { isBlockedSensitiveHostPath } from "./SecurityRules.js";

const execFileAsync = promisify(execFile);

const A4_PORTRAIT_WIDTH = 595.28;
const A4_PORTRAIT_HEIGHT = 841.89;
const A4_PAGE_MARGIN = 36;
const MAX_MERGE_FILES = 64;
const MAX_MERGE_PDF_BYTES = 40 * 1024 * 1024;
const MAX_MERGE_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_MERGE_TOTAL_INPUT_BYTES = 150 * 1024 * 1024;
const MAX_MERGE_TOTAL_PAGES = 1_000;

const MAX_PACK_ROOT_PATHS = 200;
const MAX_PACK_ENTRIES = 10_000;
const MAX_PACK_TOTAL_RAW_BYTES = 512 * 1024 * 1024;

const EXCLUSIVE_CREATE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_RDWR |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const JUNK_EXACT_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini", "__macosx"]);
const JUNK_DIR_NAMES = new Set([".git", "__macosx", ".assets"]);

export interface BatchPackOriginHooks {
  recordOrigin?: RecordExport;
  originIndex?: Set<string>;
}

export interface BatchPackHostOptions {
  dataDir?: string | null;
  allowedDataSubdirs?: string[];
  protectedFilePatterns?: string[];
  originHooks?: BatchPackOriginHooks;
  onFileWritten?: (absPath: string) => void;
  heicOptions?: TranscodeHeicOptions;
  webpTranscodeImpl?: (filePath: string) => Promise<Buffer>;
}

async function trackBatchExportOrigin(
  fileHandle: Awaited<ReturnType<typeof open>>,
  hooks?: BatchPackOriginHooks
): Promise<void> {
  if (!hooks?.originIndex && !hooks?.recordOrigin) return;
  const st = await fileHandle.stat();
  const digest = exportOrigin(st);
  if (hooks.originIndex) {
    retainExportOrigin(hooks.originIndex, digest);
  }
  if (hooks.recordOrigin) {
    await hooks.recordOrigin(digest);
  }
}

function sanitizeOutputStem(rawName: string | undefined, expectedExt: string, fallbackStem: string): string {
  const lowerExt = expectedExt.toLowerCase();
  let raw = String(rawName ?? "").trim();
  if (raw.toLowerCase().endsWith(lowerExt)) {
    raw = raw.slice(0, -lowerExt.length);
  }
  const cleaned = raw
    .normalize("NFC")
    .split(/[/\\]/)
    .pop()
    ?.replace(/[<>:"|?*\x00-\x1f\x7f]/g, " ")
    .replace(/\.{2,}/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^\.+|[. ]+$/g, "")
    .trim();
  if (!cleaned) return fallbackStem;
  let out = "";
  for (const ch of cleaned) {
    if (Buffer.byteLength(out + ch) > 150) break;
    out += ch;
  }
  return out.replace(/[. ]+$/, "").trim() || fallbackStem;
}

async function allocateExclusiveWorkspaceFile(
  outputDir: string,
  safeRoot: string,
  stem: string,
  ext: ".pdf" | ".zip",
  options?: BatchPackHostOptions
): Promise<{ filePath: string; handle: Awaited<ReturnType<typeof open>> }> {
  for (let seq = 1; seq <= 256; seq++) {
    const fileName = seq === 1 ? `${stem}${ext}` : `${stem} (${seq})${ext}`;
    const candidate = join(outputDir, fileName);
    const rel = safeRelativeInsideRoot(safeRoot, candidate);
    if (rel === null) {
      throw new Error("输出路径超出当前工作区边界");
    }
    const blocked = isBlockedSensitiveHostPath({
      realTargetPath: candidate,
      dataDir: options?.dataDir,
      allowedDataSubdirs: options?.allowedDataSubdirs ?? [safeRoot],
      protectedFilePatterns: options?.protectedFilePatterns,
    });
    if (blocked.blocked) {
      throw new Error(`安全拦截：无法写入受保护路径（${blocked.reason}）`);
    }
    try {
      const handle = await open(candidate, EXCLUSIVE_CREATE_FLAGS, 0o600);
      return { filePath: candidate, handle };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") continue;
      throw err;
    }
  }
  throw new Error("同名输出文件数量过多，请先整理当前目录后再试");
}

async function resolveVerifiedOutputDir(
  safeRoot: string,
  requestedTargetDir: string | null | undefined,
  verifiedSourceParents: readonly string[],
  options?: BatchPackHostOptions
): Promise<string> {
  if (requestedTargetDir?.trim()) {
    const raw = isAbsolute(requestedTargetDir)
      ? resolve(requestedTargetDir)
      : resolve(safeRoot, requestedTargetDir);
    const lst = await lstat(raw);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error("输出目录必须是工作区内的普通文件夹");
    }
    const realDir = await realpath(raw);
    if (safeRelativeInsideRoot(safeRoot, realDir) === null) {
      throw new Error("输出目录超出当前工作区边界");
    }
    const blocked = isBlockedSensitiveHostPath({
      realTargetPath: realDir,
      dataDir: options?.dataDir,
      allowedDataSubdirs: options?.allowedDataSubdirs ?? [safeRoot],
      protectedFilePatterns: options?.protectedFilePatterns,
    });
    if (blocked.blocked) {
      throw new Error(`安全拦截：无法写入受保护目录（${blocked.reason}）`);
    }
    return realDir;
  }

  if (verifiedSourceParents.length === 0) return safeRoot;
  let common = verifiedSourceParents[0]!;
  for (let i = 1; i < verifiedSourceParents.length; i++) {
    const next = verifiedSourceParents[i]!;
    while (safeRelativeInsideRoot(common, next) === null && !canonicalPathsEqualSync(common, safeRoot)) {
      const parent = dirname(common);
      if (parent === common) {
        common = safeRoot;
        break;
      }
      common = parent;
    }
  }
  return safeRelativeInsideRoot(safeRoot, common) !== null ? common : safeRoot;
}

async function transcodeWebpToPngBuffer(filePath: string, options?: BatchPackHostOptions): Promise<Buffer> {
  if (options?.webpTranscodeImpl) {
    return options.webpTranscodeImpl(filePath);
  }
  if (process.platform === "darwin") {
    const tmpBase = await realpath(tmpdir()).catch(() => tmpdir());
    await mkdir(tmpBase, { recursive: true });
    const workDir = await mkdtemp(join(tmpBase, "veloom-webp-pdf-"));
    const outPng = join(workDir, "page.png");
    try {
      await execFileAsync("/usr/bin/sips", ["-s", "format", "png", filePath, "--out", outPng], {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const pngBytes = await readFile(outPng);
      if (detectImageMime(pngBytes) !== "image/png") {
        throw new Error("WebP 转码输出不是有效的 PNG 图像");
      }
      return pngBytes;
    } finally {
      await moveToSystemTrash(workDir).catch(() => {});
    }
  }
  throw new Error("当前操作系统暂不支持将 .webp 直接合并入 PDF，请先转换为 PNG/JPG 格式");
}

/**
 * Pure-Node deterministic batch merger combining 2..64 workspace PDFs and images
 * (`.pdf`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.heic`, `.heif`) into a single new PDF.
 * Images are centered on standard A4 pages with 36 pt margins preserving aspect ratio.
 */
export async function mergeWorkspaceFilesToPdf(
  input: MergeFilesToPdfInput,
  options?: BatchPackHostOptions
): Promise<MergeFilesToPdfResult> {
  try {
    if (!Array.isArray(input.filePaths) || input.filePaths.length < 2) {
      return { ok: false, error: "请至少选择 2 个文件进行 PDF 合并" };
    }
    if (input.filePaths.length > MAX_MERGE_FILES) {
      return { ok: false, error: `单次最多合并 ${MAX_MERGE_FILES} 个文件` };
    }

    const safeRoot = await realpath(resolve(input.projectRoot));
    const rootBlocked = isBlockedSensitiveHostPath({
      realTargetPath: safeRoot,
      dataDir: options?.dataDir,
      allowedDataSubdirs: options?.allowedDataSubdirs ?? [safeRoot],
      protectedFilePatterns: options?.protectedFilePatterns,
    });
    if (rootBlocked.blocked) {
      return { ok: false, error: `安全拦截：拒绝访问受保护工作区（${rootBlocked.reason}）` };
    }

    const validatedSources: Array<{ realPath: string; ext: string; size: number; name: string }> = [];
    let totalInputBytes = 0;

    for (const rawPath of input.filePaths) {
      const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(safeRoot, rawPath);
      const lst = await lstat(candidate);
      if (lst.isSymbolicLink()) {
        return { ok: false, error: `安全拦截：不支持合并符号链接文件「${basename(candidate)}」` };
      }
      if (!lst.isFile()) {
        return { ok: false, error: `无法合并文件夹或非普通文件「${basename(candidate)}」` };
      }
      const realPath = await realpath(candidate);
      if (safeRelativeInsideRoot(safeRoot, realPath) === null) {
        return { ok: false, error: `安全拦截：文件「${basename(candidate)}」超出工作区范围` };
      }
      const prot = isProtectedSensitiveFile(realPath, options?.protectedFilePatterns);
      if (prot.protected) {
        return {
          ok: false,
          error: `安全拦截：拒绝合并受保护敏感文件「${basename(realPath)}」（命中规则：${prot.matchedRule}）`,
        };
      }
      const blocked = isBlockedSensitiveHostPath({
        realTargetPath: realPath,
        dataDir: options?.dataDir,
        allowedDataSubdirs: options?.allowedDataSubdirs ?? [safeRoot],
        protectedFilePatterns: options?.protectedFilePatterns,
      });
      if (blocked.blocked) {
        return { ok: false, error: `安全拦截：拒绝读取受保护路径「${basename(realPath)}」` };
      }

      const ext = extname(realPath).toLowerCase();
      const isPdf = ext === ".pdf";
      const isSupportedImage =
        ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp" || isHeicImageExt(ext);
      if (!isPdf && !isSupportedImage) {
        return {
          ok: false,
          error: `文件「${basename(realPath)}」格式不支持合并为 PDF（仅支持 PDF 及 PNG/JPG/WebP/HEIC 图片）`,
        };
      }
      if (isPdf && lst.size > MAX_MERGE_PDF_BYTES) {
        return { ok: false, error: `PDF 文件「${basename(realPath)}」超过 40 MB 单文件上限` };
      }
      if (isSupportedImage && lst.size > MAX_MERGE_IMAGE_BYTES) {
        return { ok: false, error: `图片「${basename(realPath)}」超过 25 MB 单文件上限` };
      }
      totalInputBytes += lst.size;
      if (totalInputBytes > MAX_MERGE_TOTAL_INPUT_BYTES) {
        return { ok: false, error: "待合并文件总大小超过 150 MB 安全上限" };
      }
      validatedSources.push({ realPath, ext, size: lst.size, name: basename(realPath) });
    }

    const mergedPdf = await PDFDocument.create();
    mergedPdf.setProducer("Veloom");
    mergedPdf.setCreator("Veloom");

    for (const src of validatedSources) {
      if (src.ext === ".pdf") {
        const pdfBytes = await readFile(src.realPath);
        let srcDoc: PDFDocument;
        try {
          srcDoc = await PDFDocument.load(pdfBytes);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/encrypt/i.test(msg)) {
            return { ok: false, error: `无法合并已加密或受密码保护的 PDF：「${src.name}」` };
          }
          return { ok: false, error: `PDF 文件「${src.name}」损坏或无法解析：${msg}` };
        }
        const indices = srcDoc.getPageIndices();
        if (mergedPdf.getPageCount() + indices.length > MAX_MERGE_TOTAL_PAGES) {
          return { ok: false, error: `合并后总页数超过 ${MAX_MERGE_TOTAL_PAGES} 页上限` };
        }
        const copiedPages = await mergedPdf.copyPages(srcDoc, indices);
        for (const page of copiedPages) {
          mergedPdf.addPage(page);
        }
        continue;
      }

      if (mergedPdf.getPageCount() + 1 > MAX_MERGE_TOTAL_PAGES) {
        return { ok: false, error: `合并后总页数超过 ${MAX_MERGE_TOTAL_PAGES} 页上限` };
      }

      let imgBytes: Buffer;
      let imgMime: "image/png" | "image/jpeg";
      if (isHeicImageExt(src.ext)) {
        const transcoded = await transcodeHeicFileToJpegBuffer(src.realPath, options?.heicOptions);
        const sniffed = detectImageMime(transcoded.buffer);
        if (sniffed !== "image/jpeg" && sniffed !== "image/png") {
          return { ok: false, error: `HEIC 图片「${src.name}」转码后格式不受 PDF 嵌入支持` };
        }
        imgBytes = transcoded.buffer;
        imgMime = sniffed;
      } else if (src.ext === ".webp") {
        const rawHead = await readFile(src.realPath);
        const sniffed = detectImageMime(rawHead);
        if (sniffed === "image/png" || sniffed === "image/jpeg") {
          imgBytes = rawHead;
          imgMime = sniffed;
        } else {
          imgBytes = await transcodeWebpToPngBuffer(src.realPath, options);
          imgMime = "image/png";
        }
      } else {
        const rawBytes = await readFile(src.realPath);
        const sniffed = detectImageMime(rawBytes);
        if (sniffed === "image/png" || sniffed === "image/jpeg") {
          imgBytes = rawBytes;
          imgMime = sniffed;
        } else {
          return { ok: false, error: `图片「${src.name}」签名无效或不受 PDF 嵌入支持` };
        }
      }

      const embedded =
        imgMime === "image/png" ? await mergedPdf.embedPng(imgBytes) : await mergedPdf.embedJpg(imgBytes);
      const isLandscape = embedded.width > embedded.height;
      const pageW = isLandscape ? A4_PORTRAIT_HEIGHT : A4_PORTRAIT_WIDTH;
      const pageH = isLandscape ? A4_PORTRAIT_WIDTH : A4_PORTRAIT_HEIGHT;
      const availW = pageW - A4_PAGE_MARGIN * 2;
      const availH = pageH - A4_PAGE_MARGIN * 2;
      const scale = Math.min(availW / embedded.width, availH / embedded.height);
      const drawW = embedded.width * scale;
      const drawH = embedded.height * scale;
      const x = (pageW - drawW) / 2;
      const y = (pageH - drawH) / 2;

      const page = mergedPdf.addPage([pageW, pageH]);
      page.drawImage(embedded, { x, y, width: drawW, height: drawH });
    }

    const outBytes = Buffer.from(await mergedPdf.save());
    const outputDir = await resolveVerifiedOutputDir(
      safeRoot,
      input.targetDir,
      validatedSources.map((s) => dirname(s.realPath)),
      options
    );
    const stem = sanitizeOutputStem(input.outputFileName, ".pdf", "Merged");

    return await withPathWriteLock(outputDir, async () => {
      const { filePath, handle } = await allocateExclusiveWorkspaceFile(
        outputDir,
        safeRoot,
        stem,
        ".pdf",
        options
      );
      let closed = false;
      try {
        await trackBatchExportOrigin(handle, options?.originHooks);
        await handle.writeFile(outBytes);
        await handle.sync();
        await handle.close();
        closed = true;
      } catch (writeErr) {
        if (!closed) await handle.close().catch(() => {});
        await trashBackupPath(filePath).catch(() => {});
        throw writeErr;
      }
      options?.onFileWritten?.(filePath);
      return {
        ok: true,
        savedPath: filePath,
        relativePath: relative(safeRoot, filePath).replaceAll(sep, "/"),
        pageCount: mergedPdf.getPageCount(),
        sourceCount: validatedSources.length,
      };
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function isPackJunkEntry(entryName: string, isDirectory: boolean): boolean {
  const lower = entryName.toLowerCase();
  if (JUNK_EXACT_NAMES.has(lower)) return true;
  if (entryName.startsWith("._")) return true;
  if (isDirectory && JUNK_DIR_NAMES.has(lower)) return true;
  return false;
}

interface PackFileRecord {
  absPath: string;
  zipPath: string;
  size: number;
  mtime: Date;
}

/**
 * Pure-Node streaming clean `.zip` packager for workspace multi-select files & folders:
 * - Uses `zip-stream` streaming directly to an exclusively opened non-overwriting `.zip` file.
 * - Filters OS/VCS/hidden junk (`.DS_Store`, `Thumbs.db`, `desktop.ini`, `__MACOSX`, `.git/`, `.assets/`, `._*`).
 * - Strictly refuses symlinks (recording them in `skippedSymlinks`), out-of-root escapes, sensitive files, and self-inclusion.
 * - Registers export origin to prevent Loomi re-ingest loops.
 */
export async function packWorkspaceCleanZip(
  input: PackCleanZipInput,
  options?: BatchPackHostOptions
): Promise<PackCleanZipResult> {
  try {
    if (!Array.isArray(input.paths) || input.paths.length < 1) {
      return { ok: false, error: "请至少选择 1 个文件或文件夹进行打包" };
    }
    if (input.paths.length > MAX_PACK_ROOT_PATHS) {
      return { ok: false, error: `单次最多选择 ${MAX_PACK_ROOT_PATHS} 个顶层项目打包` };
    }

    const safeRoot = await realpath(resolve(input.projectRoot));
    const rootBlocked = isBlockedSensitiveHostPath({
      realTargetPath: safeRoot,
      dataDir: options?.dataDir,
      allowedDataSubdirs: options?.allowedDataSubdirs ?? [safeRoot],
      protectedFilePatterns: options?.protectedFilePatterns,
    });
    if (rootBlocked.blocked) {
      return { ok: false, error: `安全拦截：拒绝访问受保护工作区（${rootBlocked.reason}）` };
    }

    const skippedSymlinks: string[] = [];
    let skippedJunkCount = 0;

    interface TopItem {
      realPath: string;
      isDir: boolean;
      name: string;
      size: number;
      mtime: Date;
    }

    const rawTopItems: TopItem[] = [];
    const seenTopReal = new Set<string>();

    for (const rawPath of input.paths) {
      const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(safeRoot, rawPath);
      const lst = await lstat(candidate);
      if (lst.isSymbolicLink()) {
        const display =
          safeRelativeInsideRoot(safeRoot, candidate)?.replaceAll(sep, "/") ?? basename(candidate);
        skippedSymlinks.push(display);
        continue;
      }
      const realPath = await realpath(candidate);
      if (safeRelativeInsideRoot(safeRoot, realPath) === null) {
        skippedSymlinks.push(basename(candidate));
        continue;
      }
      if (seenTopReal.has(realPath)) continue;
      seenTopReal.add(realPath);

      const prot = isProtectedSensitiveFile(realPath, options?.protectedFilePatterns);
      if (prot.protected) {
        return {
          ok: false,
          error: `安全拦截：拒绝打包受保护敏感文件「${basename(realPath)}」（命中规则：${prot.matchedRule}）`,
        };
      }
      const blocked = isBlockedSensitiveHostPath({
        realTargetPath: realPath,
        dataDir: options?.dataDir,
        allowedDataSubdirs: options?.allowedDataSubdirs ?? [safeRoot],
        protectedFilePatterns: options?.protectedFilePatterns,
      });
      if (blocked.blocked) {
        return { ok: false, error: `安全拦截：拒绝打包受保护路径「${basename(realPath)}」` };
      }

      const name = basename(realPath);
      if (isPackJunkEntry(name, lst.isDirectory())) {
        skippedJunkCount += 1;
        continue;
      }
      if (!lst.isFile() && !lst.isDirectory()) continue;
      rawTopItems.push({
        realPath,
        isDir: lst.isDirectory(),
        name,
        size: lst.isFile() ? lst.size : 0,
        mtime: lst.mtime,
      });
    }

    // Remove items already nested inside another selected top-level directory so entries are not duplicated.
    const selectedDirPaths = rawTopItems.filter((it) => it.isDir).map((it) => it.realPath);
    const topItems = rawTopItems.filter(
      (it) =>
        !selectedDirPaths.some(
          (dirPath) =>
            !canonicalPathsEqualSync(dirPath, it.realPath) &&
            safeRelativeInsideRoot(dirPath, it.realPath) !== null
        )
    );

    if (topItems.length === 0) {
      return {
        ok: false,
        error: "没有可打包的有效文件（所选项目均为空、系统杂项或符号链接）",
        skippedJunkCount,
        skippedSymlinks,
      };
    }

    // Compute default output filename and directory
    const fallbackStem =
      topItems.length === 1
        ? sanitizeOutputStem(
            topItems[0]!.isDir ? topItems[0]!.name : basename(topItems[0]!.name, extname(topItems[0]!.name)),
            ".zip",
            "Archive"
          )
        : "Archive";
    const stem = sanitizeOutputStem(input.outputFileName, ".zip", fallbackStem);
    const outputDir = await resolveVerifiedOutputDir(
      safeRoot,
      input.targetDir,
      topItems.map((it) =>
        canonicalPathsEqualSync(it.realPath, safeRoot) ? safeRoot : dirname(it.realPath)
      ),
      options
    );

    // Disambiguate colliding top-level names cleanly
    const baseNameCounts = new Map<string, number>();
    for (const it of topItems) {
      const k = it.name.toLowerCase();
      baseNameCounts.set(k, (baseNameCounts.get(k) ?? 0) + 1);
    }

    return await withPathWriteLock(outputDir, async () => {
      const { filePath, handle } = await allocateExclusiveWorkspaceFile(
        outputDir,
        safeRoot,
        stem,
        ".zip",
        options
      );
      const outputZipReal = await realpath(filePath).catch(() => filePath);

      let closed = false;
      const failAndTrash = async (error: string): Promise<PackCleanZipResult> => {
        if (!closed) {
          await handle.close().catch(() => {});
          closed = true;
        }
        await trashBackupPath(filePath).catch(() => {});
        return { ok: false, error, skippedJunkCount, skippedSymlinks };
      };

      try {
        const filesToPack: PackFileRecord[] = [];
        const usedZipPaths = new Set<string>();
        const allocateUniqueZipPath = (desiredPath: string): string => {
          const clean = desiredPath.replace(/^\/+/, "");
          if (!usedZipPaths.has(clean.toLowerCase())) {
            usedZipPaths.add(clean.toLowerCase());
            return clean;
          }
          const lastSlash = clean.lastIndexOf("/");
          const dirPart = lastSlash >= 0 ? clean.slice(0, lastSlash + 1) : "";
          const filePart = lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean;
          const ext = extname(filePart);
          const stem = ext ? filePart.slice(0, -ext.length) : filePart;
          for (let seq = 2; seq <= MAX_PACK_ENTRIES + 16; seq += 1) {
            const candidate = `${dirPart}${stem} (${seq})${ext}`;
            if (!usedZipPaths.has(candidate.toLowerCase())) {
              usedZipPaths.add(candidate.toLowerCase());
              return candidate;
            }
          }
          const fallback = `${dirPart}${stem}-${randomUUID().slice(0, 8)}${ext}`;
          usedZipPaths.add(fallback.toLowerCase());
          return fallback;
        };
        let totalRawBytes = 0;

        const walkDir = async (dirAbs: string, zipPrefix: string): Promise<string | null> => {
          const dirents = await readdir(dirAbs, { withFileTypes: true });
          dirents.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
          for (const d of dirents) {
            const childAbs = join(dirAbs, d.name);
            const childZipPath = zipPrefix ? `${zipPrefix}/${d.name}` : d.name;

            if (d.isSymbolicLink()) {
              const relDisplay =
                safeRelativeInsideRoot(safeRoot, childAbs)?.replaceAll(sep, "/") ?? childZipPath;
              skippedSymlinks.push(relDisplay);
              continue;
            }
            if (isPackJunkEntry(d.name, d.isDirectory())) {
              skippedJunkCount += 1;
              continue;
            }

            const childReal = await realpath(childAbs).catch(() => null);
            if (!childReal || safeRelativeInsideRoot(safeRoot, childReal) === null) {
              skippedSymlinks.push(childZipPath);
              continue;
            }
            if (canonicalPathsEqualSync(childReal, outputZipReal)) {
              continue;
            }

            const prot = isProtectedSensitiveFile(childReal, options?.protectedFilePatterns);
            const blocked = isBlockedSensitiveHostPath({
              realTargetPath: childReal,
              dataDir: options?.dataDir,
              allowedDataSubdirs: options?.allowedDataSubdirs ?? [safeRoot],
              protectedFilePatterns: options?.protectedFilePatterns,
            });
            if (prot.protected || blocked.blocked) {
              continue;
            }

            if (d.isDirectory()) {
              const err = await walkDir(childReal, childZipPath);
              if (err) return err;
            } else if (d.isFile()) {
              const st = await lstat(childReal);
              if (st.isSymbolicLink() || !st.isFile()) continue;
              if (filesToPack.length + 1 > MAX_PACK_ENTRIES) {
                return `打包条目数超过安全上限（${MAX_PACK_ENTRIES}）`;
              }
              totalRawBytes += st.size;
              if (totalRawBytes > MAX_PACK_TOTAL_RAW_BYTES) {
                return "待打包文件总大小超过 512 MB 安全上限";
              }
              filesToPack.push({
                absPath: childReal,
                zipPath: allocateUniqueZipPath(childZipPath),
                size: st.size,
                mtime: st.mtime,
              });
            }
          }
          return null;
        };

        for (const it of topItems) {
          if (canonicalPathsEqualSync(it.realPath, outputZipReal)) continue;
          const hasCollision = (baseNameCounts.get(it.name.toLowerCase()) ?? 0) > 1;
          const rootZipName = hasCollision
            ? safeRelativeInsideRoot(safeRoot, it.realPath)?.replaceAll(sep, "/") || it.name
            : it.name;

          if (it.isDir) {
            const err = await walkDir(it.realPath, rootZipName);
            if (err) return await failAndTrash(err);
          } else {
            if (filesToPack.length + 1 > MAX_PACK_ENTRIES) {
              return await failAndTrash(`打包条目数超过安全上限（${MAX_PACK_ENTRIES}）`);
            }
            totalRawBytes += it.size;
            if (totalRawBytes > MAX_PACK_TOTAL_RAW_BYTES) {
              return await failAndTrash("待打包文件总大小超过 512 MB 安全上限");
            }
            filesToPack.push({
              absPath: it.realPath,
              zipPath: allocateUniqueZipPath(rootZipName),
              size: it.size,
              mtime: it.mtime,
            });
          }
        }

        if (filesToPack.length === 0) {
          return await failAndTrash("没有可打包的有效文件（所选目录内仅含系统杂项、敏感文件或符号链接）");
        }

        await trackBatchExportOrigin(handle, options?.originHooks);

        await new Promise<void>((resolveStream, rejectStream) => {
          const zip = new ZipStream({ zlib: { level: 6 } });
          const outStream = new Writable({
            write(chunk: Buffer, _encoding, callback) {
              void (async () => {
                let offset = 0;
                while (offset < chunk.length) {
                  const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
                  if (bytesWritten <= 0) throw new Error("写入 ZIP 压缩包数据失败");
                  offset += bytesWritten;
                }
              })()
                .then(() => callback())
                .catch((err) => callback(err instanceof Error ? err : new Error(String(err))));
            },
          });
          let settled = false;
          const fail = (err: unknown) => {
            if (settled) return;
            settled = true;
            zip.destroy();
            outStream.destroy();
            rejectStream(err instanceof Error ? err : new Error(String(err)));
          };
          zip.once("error", fail);
          outStream.once("error", fail);
          outStream.once("finish", () => {
            if (settled) return;
            settled = true;
            resolveStream();
          });
          zip.pipe(outStream);

          const appendOne = (rec: PackFileRecord) =>
            new Promise<void>((res, rej) => {
              const rs = createReadStream(rec.absPath);
              rs.once("error", rej);
              zip.entry(rs, { name: rec.zipPath, mode: 0o100644, date: rec.mtime }, (entryErr) => {
                if (entryErr) rej(entryErr);
                else res();
              });
            });

          void (async () => {
            try {
              for (const rec of filesToPack) {
                if (settled) return;
                await appendOne(rec);
              }
              if (!settled) zip.finish();
            } catch (err) {
              fail(err);
            }
          })();
        });

        await handle.sync();
        await handle.close();
        closed = true;

        const finalStat = await stat(filePath);
        options?.onFileWritten?.(filePath);
        return {
          ok: true,
          savedPath: filePath,
          relativePath: relative(safeRoot, filePath).replaceAll(sep, "/"),
          entryCount: filesToPack.length,
          skippedJunkCount,
          skippedSymlinks,
          totalBytes: finalStat.size,
        };
      } catch (err) {
        return await failAndTrash(err instanceof Error ? err.message : String(err));
      }
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
