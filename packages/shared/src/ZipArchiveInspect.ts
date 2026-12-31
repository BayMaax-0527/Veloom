import { crc32 } from "node:zlib";
import type { ZipArchivePreviewData, ZipEntryInfo } from "./WorkspaceTypes.js";

export const MAX_ZIP_INSPECT_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_ZIP_INSPECT_ENTRIES = 1_000;
export const MAX_ZIP_TOTAL_ENTRIES = 10_000;
export const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
export const MAX_ZIP_COMPRESSION_RATIO = 100;
export const ZIP_RATIO_CHECK_MIN_UNCOMPRESSED_BYTES = 10 * 1024 * 1024;

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const UNIX_SYMLINK_MODE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;

export interface RawCentralDirEntry {
  rawPath: string;
  normalizedPath: string;
  name: string;
  isDirectory: boolean;
  sizeBytes: number;
  compressedBytes: number;
  modifiedAt?: number;
  encrypted: boolean;
  isSymlink: boolean;
  safe: boolean;
  unsafeReason?: string;
}

export interface InspectedZipInternal {
  preview: ZipArchivePreviewData;
  allEntries: RawCentralDirEntry[];
  hasEncryptedEntries: boolean;
  suspiciousBombReason?: string;
}

export function decodeZipFileName(nameBytes: Buffer, utf8Flag = false, extra?: Buffer): string {
  if (utf8Flag) {
    return nameBytes.toString("utf8");
  }
  // Like JSZip, prefer the Info-ZIP Unicode Path when it belongs to this name.
  for (let pos = 0; extra && pos + 4 <= extra.length; ) {
    const id = extra.readUInt16LE(pos);
    const size = extra.readUInt16LE(pos + 2);
    const start = pos + 4;
    pos = start + size;
    if (pos > extra.length) break;
    if (
      id === 0x7075 &&
      size >= 5 &&
      extra[start] === 1 &&
      extra.readUInt32LE(start + 1) === crc32(nameBytes)
    ) {
      return extra.toString("utf8", start + 5, pos);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: false }).decode(nameBytes);
    } catch {
      return nameBytes.toString("utf8");
    }
  }
}

function dosDateTimeToMs(dosTime: number, dosDate: number): number | undefined {
  if (dosDate === 0 && dosTime === 0) return undefined;
  const year = ((dosDate >> 9) & 0x7f) + 1980;
  const month = ((dosDate >> 5) & 0x0f) - 1;
  const day = dosDate & 0x1f;
  const hours = (dosTime >> 11) & 0x1f;
  const minutes = (dosTime >> 5) & 0x3f;
  const seconds = (dosTime & 0x1f) * 2;
  if (month < 0 || month > 11 || day < 1 || day > 31) return undefined;
  const ms = Date.UTC(year, month, day, hours, minutes, seconds);
  return Number.isFinite(ms) ? ms : undefined;
}

export function validateZipEntryPath(
  rawPath: string,
  isSymlink = false
): { safe: boolean; normalizedPath: string; reason?: string } {
  if (isSymlink) {
    return { safe: false, normalizedPath: rawPath, reason: "symlink" };
  }
  if (!rawPath || rawPath.includes("\0") || /[\x00-\x1f\x7f]/.test(rawPath)) {
    return { safe: false, normalizedPath: rawPath, reason: "control-char" };
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\") || /^[a-zA-Z]:/.test(rawPath)) {
    return { safe: false, normalizedPath: rawPath, reason: "absolute-path" };
  }
  const normalized = rawPath.replaceAll("\\", "/");
  const trimmed = normalized.replace(/\/+$/, "");
  if (!trimmed) {
    return { safe: false, normalizedPath: normalized, reason: "empty-path" };
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || /^[a-zA-Z]:/.test(seg)) {
      return { safe: false, normalizedPath: normalized, reason: "path-traversal" };
    }
  }
  return { safe: true, normalizedPath: normalized };
}

function findEocdOffset(buf: Buffer): number {
  const minPos = Math.max(0, buf.length - 65_557);
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        return pos;
      }
    }
  }
  return -1;
}

function readZip64SizesFromExtra(
  extra: Buffer,
  needUncompressed: boolean,
  needCompressed: boolean
): { uncompressed?: number; compressed?: number } {
  let off = 0;
  while (off + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(off);
    const dataSize = extra.readUInt16LE(off + 2);
    const bodyStart = off + 4;
    if (bodyStart + dataSize > extra.length) break;
    if (headerId === 0x0001) {
      let cur = bodyStart;
      let uncompressed: number | undefined;
      let compressed: number | undefined;
      if (needUncompressed && cur + 8 <= bodyStart + dataSize) {
        uncompressed = Number(extra.readBigUInt64LE(cur));
        cur += 8;
      }
      if (needCompressed && cur + 8 <= bodyStart + dataSize) {
        compressed = Number(extra.readBigUInt64LE(cur));
      }
      return { uncompressed, compressed };
    }
    off = bodyStart + dataSize;
  }
  return {};
}

export function inspectZipBufferDetailed(
  buf: Buffer,
  fileName: string,
  options?: {
    maxDisplayedEntries?: number;
    maxTotalEntries?: number;
    maxTotalUncompressedBytes?: number;
  }
): InspectedZipInternal {
  if (buf.length < 22) {
    throw new Error("无效的 ZIP 压缩包文件（体积过小或已损坏）");
  }
  const headSig = buf.readUInt32LE(0);
  if (headSig !== SIG_LOCAL_FILE_HEADER && headSig !== SIG_EOCD) {
    throw new Error("文件不是有效的 ZIP 压缩包格式");
  }
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new Error("ZIP 压缩包目录结构损坏或缺少结束标记");
  }

  let cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let cdSize = buf.readUInt32LE(eocdOffset + 12);
  let declaredEntryCount = buf.readUInt16LE(eocdOffset + 10);

  // Support ZIP64 EOCD locator when standard fields saturate to 0xFFFFFFFF / 0xFFFF.
  if (
    (cdOffset === 0xffffffff || cdSize === 0xffffffff || declaredEntryCount === 0xffff) &&
    eocdOffset >= 20 &&
    buf.readUInt32LE(eocdOffset - 20) === SIG_ZIP64_EOCD_LOCATOR
  ) {
    const zip64EocdOffset = Number(buf.readBigUInt64LE(eocdOffset - 12));
    if (
      zip64EocdOffset >= 0 &&
      zip64EocdOffset + 56 <= buf.length &&
      buf.readUInt32LE(zip64EocdOffset) === SIG_ZIP64_EOCD
    ) {
      declaredEntryCount = Number(buf.readBigUInt64LE(zip64EocdOffset + 32));
      cdSize = Number(buf.readBigUInt64LE(zip64EocdOffset + 40));
      cdOffset = Number(buf.readBigUInt64LE(zip64EocdOffset + 48));
    }
  }

  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > buf.length) {
    throw new Error("ZIP 中央目录偏移超出文件范围");
  }

  const maxDisplayed = options?.maxDisplayedEntries ?? MAX_ZIP_INSPECT_ENTRIES;
  const maxTotalEntries = options?.maxTotalEntries ?? MAX_ZIP_TOTAL_ENTRIES;
  const maxTotalBytes = options?.maxTotalUncompressedBytes ?? MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES;

  const allEntries: RawCentralDirEntry[] = [];
  const safeDisplayed: ZipEntryInfo[] = [];
  let safeEntryCount = 0;
  let skippedUnsafeCount = 0;
  let totalUncompressedBytes = 0;
  let hasEncryptedEntries = false;
  let suspiciousBombReason: string | undefined;

  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  const hardWalkCap = Math.max(maxTotalEntries + 1, 20_000);

  while (pos + 46 <= cdEnd && allEntries.length < hardWalkCap) {
    if (buf.readUInt32LE(pos) !== SIG_CENTRAL_DIR_HEADER) break;
    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const gpbf = buf.readUInt16LE(pos + 8);
    const modTime = buf.readUInt16LE(pos + 12);
    const modDate = buf.readUInt16LE(pos + 14);
    let compressedBytes = buf.readUInt32LE(pos + 20);
    let sizeBytes = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const extAttrs = buf.readUInt32LE(pos + 38);

    const nameStart = pos + 46;
    const extraStart = nameStart + nameLen;
    const nextPos = extraStart + extraLen + commentLen;
    if (nextPos > cdEnd) break;

    if (sizeBytes === 0xffffffff || compressedBytes === 0xffffffff) {
      const zip64 = readZip64SizesFromExtra(
        buf.subarray(extraStart, extraStart + extraLen),
        sizeBytes === 0xffffffff,
        compressedBytes === 0xffffffff
      );
      if (zip64.uncompressed !== undefined) sizeBytes = zip64.uncompressed;
      if (zip64.compressed !== undefined) compressedBytes = zip64.compressed;
    }

    const utf8Flag = (gpbf & 0x0800) !== 0;
    const encrypted = (gpbf & 0x0001) !== 0;
    if (encrypted) hasEncryptedEntries = true;

    const rawPath = decodeZipFileName(
      buf.subarray(nameStart, nameStart + nameLen),
      utf8Flag,
      buf.subarray(extraStart, extraStart + extraLen)
    );
    const unixMode = (extAttrs >>> 16) & 0xffff;
    const isUnixHost = versionMadeBy >> 8 === 3 || unixMode !== 0;
    const isSymlink = isUnixHost && (unixMode & UNIX_SYMLINK_MODE_MASK) === UNIX_SYMLINK_MODE;

    const validation = validateZipEntryPath(rawPath, isSymlink);
    const isDirectory = validation.normalizedPath.endsWith("/") || (extAttrs & 0x10) !== 0;
    const trimmedPath = validation.normalizedPath.replace(/\/+$/, "");
    const parts = trimmedPath.split("/");
    const entryName = parts[parts.length - 1] || trimmedPath || rawPath;
    const modifiedAt = dosDateTimeToMs(modTime, modDate);

    allEntries.push({
      rawPath,
      normalizedPath: validation.normalizedPath,
      name: entryName,
      isDirectory,
      sizeBytes,
      compressedBytes,
      modifiedAt,
      encrypted,
      isSymlink,
      safe: validation.safe,
      unsafeReason: validation.reason,
    });

    if (!validation.safe) {
      skippedUnsafeCount += 1;
    } else {
      safeEntryCount += 1;
      if (!isDirectory) {
        totalUncompressedBytes += sizeBytes;
        if (
          !suspiciousBombReason &&
          sizeBytes >= ZIP_RATIO_CHECK_MIN_UNCOMPRESSED_BYTES &&
          compressedBytes > 0 &&
          sizeBytes / compressedBytes > MAX_ZIP_COMPRESSION_RATIO
        ) {
          suspiciousBombReason = `安全拦截：ZIP 条目「${entryName}」压缩比异常过高，疑似解压炸弹`;
        }
      }
      if (safeDisplayed.length < maxDisplayed) {
        safeDisplayed.push({
          path: trimmedPath,
          name: entryName,
          isDirectory,
          sizeBytes: isDirectory ? 0 : sizeBytes,
          compressedBytes: isDirectory ? 0 : compressedBytes,
          ...(modifiedAt !== undefined ? { modifiedAt } : {}),
          ...(encrypted ? { encrypted: true } : {}),
        });
      }
    }

    pos = nextPos;
  }

  if (
    !suspiciousBombReason &&
    (allEntries.length > maxTotalEntries || declaredEntryCount > maxTotalEntries)
  ) {
    suspiciousBombReason = `安全拦截：ZIP 压缩包条目数超过安全上限（${maxTotalEntries}）`;
  }
  if (!suspiciousBombReason && totalUncompressedBytes > maxTotalBytes) {
    suspiciousBombReason = `安全拦截：ZIP 压缩包解压总体积超过安全上限（${Math.round(maxTotalBytes / (1024 * 1024))} MB）`;
  }

  safeDisplayed.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.path.localeCompare(b.path, "en", { numeric: true });
  });

  const truncated = safeEntryCount > safeDisplayed.length || allEntries.length >= hardWalkCap;
  return {
    preview: {
      fileName,
      totalEntries: safeEntryCount,
      totalUncompressedBytes,
      truncated,
      skippedUnsafeCount,
      entries: safeDisplayed,
    },
    allEntries,
    hasEncryptedEntries,
    suspiciousBombReason,
  };
}

export function inspectZipBuffer(
  buf: Buffer,
  fileName: string,
  options?: {
    maxDisplayedEntries?: number;
    maxTotalEntries?: number;
    maxTotalUncompressedBytes?: number;
  }
): ZipArchivePreviewData {
  return inspectZipBufferDetailed(buf, fileName, options).preview;
}

export function assertSafeZipForExtraction(
  buf: Buffer,
  fileName: string,
  options?: { maxTotalEntries?: number; maxTotalUncompressedBytes?: number }
): InspectedZipInternal {
  const inspected = inspectZipBufferDetailed(buf, fileName, options);
  if (inspected.suspiciousBombReason) {
    throw new Error(inspected.suspiciousBombReason);
  }
  if (inspected.preview.skippedUnsafeCount > 0) {
    throw new Error(
      `安全拦截：ZIP 压缩包包含 ${inspected.preview.skippedUnsafeCount} 个不安全路径或符号链接条目，已阻止解压`
    );
  }
  if (inspected.hasEncryptedEntries) {
    throw new Error("该 ZIP 压缩包包含加密条目，暂不支持直接解压");
  }
  return inspected;
}

function formatSizeShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatZipManifestForDocumentReader(preview: ZipArchivePreviewData): {
  text: string;
  catalog: string[];
  unavailable: string[];
} {
  const lines: string[] = [
    `# ZIP 压缩包清单：${preview.fileName}`,
    `条目总数：${preview.totalEntries}，预计解压体积：${formatSizeShort(preview.totalUncompressedBytes)}`,
  ];
  const unavailable: string[] = [];
  if (preview.skippedUnsafeCount > 0) {
    const notice = `已跳过 ${preview.skippedUnsafeCount} 个不安全路径或符号链接条目（未落盘）`;
    lines.push(`安全提示：${notice}`);
    unavailable.push(notice);
  }
  if (preview.truncated) {
    const notice = `仅展示前 ${preview.entries.length} 条记录（共 ${preview.totalEntries} 条）`;
    lines.push(`截断提示：${notice}`);
    unavailable.push(notice);
  }
  lines.push("");
  for (const entry of preview.entries) {
    const suffix = entry.isDirectory
      ? "/"
      : ` (${formatSizeShort(entry.sizeBytes)}${entry.encrypted ? ", encrypted" : ""})`;
    lines.push(`- ${entry.path}${suffix}`);
  }
  return {
    text: lines.join("\n"),
    catalog: [
      `${preview.fileName}: ${preview.totalEntries} entries, ${formatSizeShort(preview.totalUncompressedBytes)}`,
    ],
    unavailable,
  };
}
