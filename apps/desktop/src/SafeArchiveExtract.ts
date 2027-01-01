import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { crc32, createGunzip, createInflateRaw } from "node:zlib";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import { decodeZipFileName } from "@veloom/shared/ZipArchiveInspect.js";
import JSZip from "jszip";

const execFileAsync = promisify(execFile);
export const MAX_ARCHIVE_ENTRIES = 10_000;
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const TAR_HEADER_OVERHEAD_PER_ENTRY = 4096;

/**
 * Parses declared uncompressed byte totals from `tar -tvzf` output (supports both BSD tar
 * and GNU tar listing formats) so oversized archives are rejected BEFORE extracting to disk.
 */
export function parseTarVerboseDeclaredBytes(verboseOut: string): number {
  let total = 0;
  for (const rawLine of verboseOut.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] === "d") continue;
    // BSD tar: `-rw-r--r--  0 owner group   12345 Dec 26 03:03 path`
    const bsd = /^[-dS?][rwxstST-]{9}\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+/.exec(line);
    if (bsd) {
      total += Number(bsd[1]);
      continue;
    }
    // GNU tar: `-rw-r--r-- owner/group   12345 2026-12-26 03:03 path`
    const gnu = /^[-dS?][rwxstST-]{9}\S*\s+\S+\/\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+/.exec(line);
    if (gnu) {
      total += Number(gnu[1]);
    }
  }
  return total;
}

/**
 * Parses declared uncompressed byte totals from `unzip -Z -l` (ZipInfo) output,
 * returning the maximum of summed per-entry sizes and the ZipInfo summary line.
 */
export function parseZipInfoDeclaredBytes(detailOut: string): number {
  let entrySum = 0;
  let summaryBytes = 0;
  for (const rawLine of detailOut.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const entryMatch = /^[-dl?][rwxstST-]{9}\S*\s+\d+\.\d+\s+\S+\s+(\d+)\s+/.exec(line);
    if (entryMatch) {
      entrySum += Number(entryMatch[1]);
      continue;
    }
    const summaryMatch = /^\d+\s+files?,\s+(\d+)\s+bytes\s+uncompressed\b/i.exec(line);
    if (summaryMatch) {
      summaryBytes = Number(summaryMatch[1]);
    }
  }
  return Math.max(entrySum, summaryBytes);
}

/**
 * Streams `.tar.gz` through gunzip counting raw decompressed bytes with zero disk writes
 * and ~64 KiB RAM, aborting immediately if a gzip decompression bomb exceeds the ceiling.
 */
async function assertGunzipStreamWithinLimit(
  tgzPath: string,
  maxBytes: number,
  entryCount: number
): Promise<void> {
  // Allow tar 512-byte blocks + PAX headers + end-of-archive padding over file payload size.
  const streamCeiling = maxBytes + Math.max(64 * 1024, entryCount * TAR_HEADER_OVERHEAD_PER_ENTRY);
  let seen = 0;
  const counter = new Writable({
    write(chunk: Buffer, _enc, callback) {
      seen += chunk.byteLength;
      if (seen > streamCeiling) {
        callback(
          new Error(`安全拦截：TAR 压缩包解压流体积超过上限（${Math.round(maxBytes / (1024 * 1024))} MB）`)
        );
        return;
      }
      callback();
    },
  });
  await pipeline(createReadStream(tgzPath), createGunzip(), counter);
}

/**
 * Commits a fully verified staging directory to `destDir` atomically via sibling `rename()`.
 * In merge mode, untouched entries from an existing `destDir` are copied into `stageDir` FIRST
 * while `destDir` remains intact; only once `stageDir` is complete are `destDir` and `stageDir`
 * swapped atomically with rollback on failure, and replaced backups sent to System Trash.
 */
async function commitStagedDirectory(
  stageDir: string,
  destDir: string,
  mergeIntoDest: boolean
): Promise<void> {
  const resolvedDest = resolve(destDir);
  const existing = await lstat(resolvedDest).catch(() => null);
  if (!existing) {
    await renameWithWinRetry(stageDir, resolvedDest);
    return;
  }

  if (mergeIntoDest && existing.isDirectory()) {
    const stagedNames = new Set(await readdir(stageDir));
    const existingNames = await readdir(resolvedDest);
    for (const name of existingNames) {
      if (stagedNames.has(name)) continue;
      await cp(join(resolvedDest, name), join(stageDir, name), {
        recursive: true,
        verbatimSymlinks: true,
      });
    }
  }

  const parentDir = dirname(resolvedDest);
  const backupDir = join(parentDir, `.veloom-backup-${randomUUID().slice(0, 8)}`);
  await renameWithWinRetry(resolvedDest, backupDir);
  try {
    await renameWithWinRetry(stageDir, resolvedDest);
  } catch (err) {
    await renameWithWinRetry(backupDir, resolvedDest).catch(() => {});
    throw err;
  }
  await moveToSystemTrash(backupDir).catch(() => {});
}

/**
 * Validates that an archive download URL uses HTTPS (allowing loopback HTTP only when
 * the configured registry base URL itself is a local loopback test fixture).
 */
export function assertSafeArchiveDownloadUrl(rawUrl: string, registryBaseUrl?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的安装包下载地址：${rawUrl.slice(0, 120)}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("安全拦截：拒绝包含内嵌凭据的安装包地址");
  }
  if (parsed.protocol === "https:") return parsed.toString();
  if (parsed.protocol === "http:" && registryBaseUrl) {
    try {
      const reg = new URL(registryBaseUrl);
      const isLoopback =
        reg.hostname === "127.0.0.1" || reg.hostname === "localhost" || reg.hostname === "::1";
      if (isLoopback && parsed.origin === reg.origin) {
        return parsed.toString();
      }
    } catch {
      // fall through to reject
    }
  }
  throw new Error(`安全拦截：安装包下载地址必须使用 HTTPS（${parsed.protocol}）`);
}

function assertCleanEntryPath(rawEntry: string): void {
  const norm = rawEntry.trim().replaceAll("\\", "/");
  if (!norm) return;
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm) || norm.split("/").some((seg) => seg === "..")) {
    throw new Error(`安全拦截：压缩包包含越界路径条目（${rawEntry}）`);
  }
}

async function verifyExtractedTreeNoSymlinkEscape(
  rootDir: string,
  maxBytes = MAX_ARCHIVE_UNCOMPRESSED_BYTES
): Promise<void> {
  const realRoot = await realpath(rootDir);
  let entryCount = 0;
  let totalBytes = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      entryCount += 1;
      if (entryCount > MAX_ARCHIVE_ENTRIES) {
        throw new Error(`安全拦截：压缩包解压条目数超过上限（${MAX_ARCHIVE_ENTRIES}）`);
      }
      const full = join(dir, entry.name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        const resolved = await realpath(full).catch(() => null);
        if (!resolved) {
          throw new Error(`安全拦截：压缩包包含悬空符号链接（${entry.name}）`);
        }
        const rel = relative(realRoot, resolved);
        if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
          throw new Error(`安全拦截：压缩包包含越界符号链接（${entry.name}）`);
        }
        continue;
      }
      if (!info.isFile() && !info.isDirectory()) {
        throw new Error(`安全拦截：压缩包包含非常规特殊文件条目（${entry.name}）`);
      }
      if (info.isFile()) {
        totalBytes += info.size;
        if (totalBytes > maxBytes) {
          throw new Error("安全拦截：压缩包解压总体积超过上限");
        }
      }
      if (info.isDirectory()) {
        await walk(full);
      }
    }
  };
  await walk(realRoot);
}

/**
 * Safely extracts a `.tgz` / `.tar.gz` archive by pre-scanning for path traversal,
 * symlink/hardlink entries, and declared/streamed decompression bomb sizes BEFORE extraction,
 * verifying zero symlink escapes, and committing atomically via sibling swap.
 */
export async function safeExtractTarGzArchive(
  tgzPath: string,
  destDir: string,
  options: { stripComponents?: number; mergeIntoDest?: boolean; maxUncompressedBytes?: number } = {}
): Promise<void> {
  const maxBytes = options.maxUncompressedBytes ?? MAX_ARCHIVE_UNCOMPRESSED_BYTES;
  const tarBin =
    process.platform === "win32"
      ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
      : "tar";
  const [{ stdout: namesOut }, { stdout: verboseOut }] = await Promise.all([
    execFileAsync(tarBin, ["-tzf", tgzPath], {
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    }),
    execFileAsync(tarBin, ["-tvzf", tgzPath], {
      timeout: 30_000,
      maxBuffer: 12 * 1024 * 1024,
      windowsHide: true,
    }),
  ]);
  const nameLines = namesOut.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (nameLines.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`安全拦截：TAR 安装包条目数超过上限（${MAX_ARCHIVE_ENTRIES}）`);
  }
  for (const line of nameLines) {
    assertCleanEntryPath(line);
  }
  for (const rawLine of verboseOut.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const typeChar = trimmed[0];
    if (
      typeChar === "l" ||
      typeChar === "h" ||
      typeChar === "c" ||
      typeChar === "b" ||
      typeChar === "p" ||
      typeChar === "S"
    ) {
      throw new Error(`安全拦截：压缩包包含不允许的链接、稀疏或设备节点条目（${trimmed.slice(0, 120)}）`);
    }
  }
  const declaredBytes = parseTarVerboseDeclaredBytes(verboseOut);
  if (declaredBytes > maxBytes) {
    throw new Error("安全拦截：TAR 安装包声明解压总体积超过上限");
  }
  await assertGunzipStreamWithinLimit(tgzPath, maxBytes, nameLines.length);

  const parentDir = dirname(resolve(destDir));
  await mkdir(parentDir, { recursive: true });
  const stageDir = await mkdtemp(join(parentDir, ".veloom-stage-tar-"));
  try {
    const args = ["-xzf", tgzPath];
    if (options.stripComponents && options.stripComponents > 0) {
      args.push(`--strip-components=${options.stripComponents}`);
    }
    args.push("-C", stageDir);
    await execFileAsync(tarBin, args, {
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    await verifyExtractedTreeNoSymlinkEscape(stageDir, maxBytes);
    await commitStagedDirectory(stageDir, destDir, Boolean(options.mergeIntoDest));
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
  }
}

// A workspace extraction must use the same bytes and filenames that passed inspection.
type ArchiveSource = string | { bytes: Buffer; files: readonly string[] };

async function extractZipViaJsZip(
  zipPath: ArchiveSource,
  stageDir: string,
  maxBytes = MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  preserveExecutableMode = false
): Promise<void> {
  const workspace = typeof zipPath === "string" ? undefined : zipPath;
  const raw = typeof zipPath === "string" ? await readFile(zipPath) : zipPath.bytes;
  const zip = await JSZip.loadAsync(raw, {
    // Never set checkCRC32: true during loadAsync — JSZip decompresses every entry unbounded in RAM
    // before MAX_ARCHIVE_ENTRIES and maxBytes caps execute (ZIP-bomb DoS).
    checkCRC32: false,
    ...(workspace
      ? {
          decodeFileName: (bytes: Uint8Array | string[]) =>
            decodeZipFileName(Buffer.from(bytes as Uint8Array)),
        }
      : {}),
  });
  const entries = Object.values(zip.files);
  if (workspace) {
    const paths = new Set(
      entries.filter((entry) => !entry.dir).map((entry) => entry.name.replaceAll("\\", "/"))
    );
    if (paths.size !== workspace.files.length || workspace.files.some((path) => !paths.has(path))) {
      throw new Error("ZIP 文件名冲突或与预览不一致，无法完整解压");
    }
  }
  const flags = workspace ? "wx" : "w";
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`安全拦截：ZIP 安装包条目数超过上限（${MAX_ARCHIVE_ENTRIES}）`);
  }
  // Pre-check declared uncompressed sizes before streaming any entry to disk or memory.
  let declaredTotal = 0;
  for (const entry of entries) {
    assertCleanEntryPath(entry.unsafeOriginalName || entry.name);
    if (typeof entry.unixPermissions === "number" && (entry.unixPermissions & 0o170000) === 0o120000) {
      throw new Error(`安全拦截：ZIP 安装包包含不允许的符号链接条目（${entry.name}）`);
    }
    const meta = (entry as unknown as { _data?: { uncompressedSize?: number } })._data;
    if (typeof meta?.uncompressedSize === "number" && Number.isFinite(meta.uncompressedSize)) {
      declaredTotal += Math.max(0, meta.uncompressedSize);
      if (declaredTotal > maxBytes) {
        throw new Error("安全拦截：ZIP 安装包声明解压总体积超过上限");
      }
    }
  }

  let totalBytes = 0;
  for (const entry of entries) {
    const cleanRel = entry.name.replaceAll("\\", "/").replace(/^\/+/, "");
    if (!cleanRel) continue;
    const outPath = resolve(stageDir, cleanRel);
    const rel = relative(stageDir, outPath);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
      throw new Error(`安全拦截：ZIP 条目路径越界（${entry.name}）`);
    }
    if (entry.dir) {
      await mkdir(outPath, { recursive: true });
      continue;
    }
    await mkdir(dirname(outPath), { recursive: true });
    // Stream entry through a bounded byte counter using Node zlib when raw compressed bytes are available
    // so zip bombs terminate immediately at the C/zlib boundary instead of buffering whole entries.
    const rawData = (
      entry as unknown as {
        _data?: {
          crc32?: number;
          compression?: { magic?: string };
          compressedContent?: Uint8Array | Buffer;
        };
      }
    )._data;
    const magic = rawData?.compression?.magic;
    const compressed = rawData?.compressedContent;
    if (compressed instanceof Uint8Array && magic === "\x00\x00") {
      totalBytes += compressed.byteLength;
      if (totalBytes > maxBytes) {
        throw new Error("安全拦截：ZIP 安装包解压总体积超过上限");
      }
      if (typeof rawData?.crc32 === "number" && crc32(compressed) >>> 0 !== rawData.crc32 >>> 0) {
        throw new Error(`安全拦截：ZIP 条目校验和不匹配（${entry.name}）`);
      }
      await writeFile(outPath, compressed, { flag: flags });
    } else if (compressed instanceof Uint8Array && magic === "\x08\x00") {
      let entryCrc = 0;
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            callback(new Error("安全拦截：ZIP 安装包解压总体积超过上限"));
            return;
          }
          entryCrc = crc32(chunk, entryCrc);
          callback(null, chunk);
        },
      });
      await pipeline(
        Readable.from([compressed]),
        createInflateRaw(),
        limiter,
        createWriteStream(outPath, { flags })
      );
      if (typeof rawData?.crc32 === "number" && entryCrc >>> 0 !== rawData.crc32 >>> 0) {
        throw new Error(`安全拦截：ZIP 条目校验和不匹配（${entry.name}）`);
      }
    } else {
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            callback(new Error("安全拦截：ZIP 安装包解压总体积超过上限"));
            return;
          }
          callback(null, chunk);
        },
      });
      await pipeline(entry.nodeStream("nodebuffer"), limiter, createWriteStream(outPath, { flags }));
    }
    if (
      preserveExecutableMode &&
      process.platform !== "win32" &&
      typeof entry.unixPermissions === "number" &&
      entry.unixPermissions & 0o111
    ) {
      await chmod(outPath, 0o755).catch(() => {});
    }
  }
}

/**
 * Safely extracts a `.zip` archive into an isolated staging directory after rejecting
 * path traversal, symlink entries, and compression bombs BEFORE extraction, then commits
 * atomically into `destDir` via sibling swap.
 */
export async function safeExtractZipArchive(
  zipPath: ArchiveSource,
  destDir: string,
  options: {
    mergeIntoDest?: boolean;
    maxUncompressedBytes?: number;
    forceJsZip?: boolean;
    preserveExecutableMode?: boolean;
  } = {}
): Promise<void> {
  const maxBytes = options.maxUncompressedBytes ?? MAX_ARCHIVE_UNCOMPRESSED_BYTES;
  const preserveExecutableMode = options.preserveExecutableMode ?? false;
  const parentDir = dirname(resolve(destDir));
  await mkdir(parentDir, { recursive: true });
  const stageDir = await mkdtemp(join(parentDir, ".veloom-stage-zip-"));
  try {
    // Always route untrusted ZIP extraction through bounded streaming extraction so forged
    // central-directory sizes can never bypass maxUncompressedBytes on any OS.
    await extractZipViaJsZip(zipPath, stageDir, maxBytes, preserveExecutableMode);
    await verifyExtractedTreeNoSymlinkEscape(stageDir, maxBytes);
    await commitStagedDirectory(stageDir, destDir, options.mergeIntoDest ?? true);
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
  }
}

const WIN_REPLACE_RETRY_CODES = new Set(["EEXIST", "EPERM", "EACCES"]);

/**
 * Atomically replaces `destPath` with `srcPath` without a delete-before-rename crash window.
 * On POSIX, `rename()` atomically replaces an existing destination file in one syscall.
 * On Windows, tries direct `rename()` first and falls back to backing up `destPath` safely
 * before renaming `srcPath` into place, restoring the backup on error.
 */
export async function atomicReplaceFile(
  srcPath: string,
  destPath: string,
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  const resolvedDest = resolve(destPath);
  await mkdir(dirname(resolvedDest), { recursive: true });
  try {
    await renameWithWinRetry(srcPath, resolvedDest);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (platform !== "win32" || !code || !WIN_REPLACE_RETRY_CODES.has(code)) {
      throw err;
    }
  }
  const backupPath = join(dirname(resolvedDest), `.veloom-replace-bak-${randomUUID().slice(0, 8)}`);
  let backedUp = false;
  try {
    await renameWithWinRetry(resolvedDest, backupPath);
    backedUp = true;
    await renameWithWinRetry(srcPath, resolvedDest);
  } catch (err) {
    if (backedUp) {
      await renameWithWinRetry(backupPath, resolvedDest).catch(() => {});
    }
    throw err;
  }
  await moveToSystemTrash(backupPath).catch(() => {});
}

/**
 * Atomically creates or replaces a symlink at `linkPath` without calling `unlink` on user directories.
 * On unprivileged Windows where symlinks fail with `EPERM`/`EEXIST`, falls back to a `.cmd` wrapper.
 */
export async function atomicReplaceSymlink(targetPath: string, linkPath: string): Promise<void> {
  const existing = await lstat(linkPath).catch(() => null);
  if (existing && !existing.isSymbolicLink()) return;
  const tmpLink = join(dirname(linkPath), `.veloom-link-${randomUUID().slice(0, 8)}`);
  try {
    await symlink(targetPath, tmpLink);
    await renameWithWinRetry(tmpLink, linkPath);
  } catch (err) {
    await rm(tmpLink, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EEXIST" || code === "EINVAL")) {
      const wrapperPath = /\.cmd$/i.test(linkPath) ? linkPath : `${linkPath}.cmd`;
      const escapedTarget = targetPath.replace(/"/g, '""');
      await writeFile(wrapperPath, `@echo off\r\n"${escapedTarget}" %*\r\n`, "utf8").catch(() => {});
      return;
    }
    throw err;
  }
}
