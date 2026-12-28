import JSZip from "jszip";
import ZipStream from "zip-stream";
import { backupConfigFiles, excludedBackupPart } from "./BackupConfig.js";
import { ENCRYPTED_EXTRA_CONFIG_FILES } from "./BackupEncryptedConfig.js";
import { safeSegment } from "./BackupFiles.js";
import { inboxArchiveName } from "./QuickInboxStorage.js";

export type BackupArchiveMap = Map<string, Buffer>;

export const SNAPSHOT_ENTRY_NAME = "state/matters.json";
export const PROJECT_STATE_ENTRY_NAME = "state/project.json";

const MAX_BACKUP_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_BACKUP_ENTRIES = 10_000;
const MAX_BACKUP_ENTRY_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_BACKUP_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

export function isObsoleteBackupEntry(name: string): boolean {
  return (
    /^(?:looms|loom2)\//.test(name) ||
    name === "config/looms.json" ||
    /^inbox\/[a-zA-Z0-9._-]+\/pending\.json$/.test(name)
  );
}

export function missingInboxFiles(names: unknown): Set<string> {
  if (!Array.isArray(names)) return new Set();
  return new Set(names.filter((name) => typeof name === "string" && inboxArchiveName(name)));
}

export function allowedBackupEntryName(
  name: string,
  legacy: boolean,
  trustedEncrypted = false,
  isProjectArchive = false
): boolean {
  const parts = name.split("/");
  if (!parts.every(safeSegment)) return false;
  if (isProjectArchive) return name === PROJECT_STATE_ENTRY_NAME;
  // A recognized, safe legacy path is counted and skipped before reading its contents.
  if (isObsoleteBackupEntry(name)) return true;
  if (parts[0] === "config") {
    if (parts.length === 2) {
      return (
        backupConfigFiles.has(parts[1]) || (trustedEncrypted && ENCRYPTED_EXTRA_CONFIG_FILES.has(parts[1]))
      );
    }
    return (
      (parts[1] === "skills" || parts[1] === "plugins") &&
      parts.length >= 4 &&
      !parts.slice(2).some(excludedBackupPart)
    );
  }
  return (
    !legacy && (inboxArchiveName(name) || name === "state/workspace.json" || name === SNAPSHOT_ENTRY_NAME)
  );
}

// Feed one entry at a time. zlib runs off the main thread and backpressure
// bounds the number of simultaneous compressors even for large skill trees.
// Iterate with an async loop instead of direct callback recursion because
// compress-commons completes 0-byte STORED entries synchronously.
export function compressBackupArchive(
  archive: BackupArchiveMap,
  executable: Set<string>,
  manifest: Buffer
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zip = new ZipStream({ zlib: { level: 6 } });
    const chunks: Buffer[] = [];
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      zip.removeAllListeners("data");
      zip.removeAllListeners("end");
      zip.removeAllListeners("error");
      zip.on("error", () => {});
      zip.destroy();
      reject(err);
    };
    zip.on("data", (chunk: Buffer) => chunks.push(chunk));
    zip.once("error", fail);
    zip.once("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    const appendEntry = (name: string, bytes: Buffer, mode: number) =>
      new Promise<void>((res, rej) => {
        try {
          zip.entry(bytes, { name, mode }, (error, entry) => {
            if (error || entry?.getName() !== name) {
              rej(error ?? new Error("备份路径已改变 " + name));
              return;
            }
            res();
          });
        } catch (error) {
          rej(error);
        }
      });

    void (async () => {
      try {
        for (const [name, bytes] of archive) {
          if (settled) return;
          await appendEntry(name, bytes, executable.has(name) ? 0o100700 : 0o100600);
        }
        if (settled) return;
        await appendEntry("manifest.json", manifest, 0o100600);
        if (settled) return;
        zip.finish();
      } catch (error) {
        fail(error);
      }
    })();
  });
}

async function readBoundedZipEntryBuffer(
  item: JSZip.JSZipObject,
  maxEntryBytes: number,
  remainingTotalBytes: number
): Promise<Buffer> {
  const cap = Math.min(maxEntryBytes, remainingTotalBytes);
  const declared = Number(
    (item as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize
  );
  if (Number.isFinite(declared) && declared > cap) {
    throw new Error(`备份条目体积超过安全上限：${item.name}`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolveRead, rejectRead) => {
    const stream = item.nodeStream("nodebuffer");
    stream.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > cap) {
        stream.pause();
        rejectRead(new Error(`备份解压体积超过安全上限：${item.name}`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => resolveRead());
    stream.on("error", rejectRead);
  });
  return Buffer.concat(chunks);
}

export async function readBackupArchiveZip(buffer: Buffer, trustedEncrypted: boolean) {
  if (buffer.byteLength > MAX_BACKUP_ARCHIVE_BYTES) {
    throw new Error("备份 ZIP 文件体积超过 256 MB 安全上限");
  }
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  } catch (cause) {
    throw new Error("备份 ZIP 已损坏或不完整，请重新选择文件", { cause });
  }
  const allEntries = Object.keys(zip.files);
  if (allEntries.length > MAX_BACKUP_ENTRIES) {
    throw new Error("备份 ZIP 包含的文件条目数超过安全上限");
  }
  const manifestEntry = zip.file("manifest.json");
  if (!manifestEntry || manifestEntry.unsafeOriginalName !== "manifest.json")
    throw new Error("缺少有效的 manifest.json");
  const manifestBuf = await readBoundedZipEntryBuffer(manifestEntry, 8 * 1024 * 1024, 8 * 1024 * 1024);
  const manifest = JSON.parse(manifestBuf.toString("utf8"));
  const legacy = manifest?.schema === "veloom-backup-v1";
  const isProjectArchive = manifest?.schema === "veloom-project-backup-v1";
  const supportedGlobal =
    legacy || manifest?.schema === "veloom-backup-v2" || manifest?.schema === "veloom-backup-v3";
  if (!supportedGlobal && !isProjectArchive) throw new Error("不支持的备份格式版本");
  const names: unknown = legacy
    ? Object.values(zip.files)
        .filter(
          (item) =>
            !item.dir && item.name === item.unsafeOriginalName && allowedBackupEntryName(item.name, true)
        )
        .map((item) => item.name)
    : manifest.files;
  if (!Array.isArray(names) || (!legacy && manifest.fileCount !== names.length))
    throw new Error("备份文件清单不完整");
  if (names.length > MAX_BACKUP_ENTRIES) {
    throw new Error("备份文件清单条目数超过安全上限");
  }
  const archive: BackupArchiveMap = new Map();
  let skipped = 0;
  let totalUncompressed = manifestBuf.byteLength;
  const normalized = new Set<string>();
  const executable = new Set<string>();
  for (const name of names) {
    if (typeof name !== "string" || !allowedBackupEntryName(name, legacy, trustedEncrypted, isProjectArchive))
      throw new Error("清单包含不可恢复的目标");
    const identity = name.normalize("NFC").toLowerCase();
    if (normalized.has(identity)) throw new Error("清单包含重名文件");
    normalized.add(identity);
    const item = zip.file(name);
    if (!item || item.unsafeOriginalName !== name) throw new Error(`清单中的文件缺失或路径无效：${name}`);
    if (typeof item.unixPermissions === "number" && (item.unixPermissions & 0o170000) === 0o120000) {
      throw new Error(`备份文件包含符号链接：${name}`);
    }
    if (
      name.startsWith("config/skills/") &&
      typeof item.unixPermissions === "number" &&
      item.unixPermissions & 0o111
    )
      executable.add(name);
    if (isObsoleteBackupEntry(name)) {
      skipped++;
      continue;
    }
    const remaining = MAX_BACKUP_TOTAL_UNCOMPRESSED_BYTES - totalUncompressed;
    const entryBuf = await readBoundedZipEntryBuffer(item, MAX_BACKUP_ENTRY_UNCOMPRESSED_BYTES, remaining);
    totalUncompressed += entryBuf.byteLength;
    archive.set(name, entryBuf);
  }
  const coreMissing =
    !isProjectArchive &&
    !archive.has(SNAPSHOT_ENTRY_NAME) &&
    Array.isArray(manifest.omitted) &&
    manifest.omitted.includes(SNAPSHOT_ENTRY_NAME);
  const inboxMissing = isProjectArchive ? new Set<string>() : missingInboxFiles(manifest.omitted);
  for (const name of inboxMissing) {
    if (zip.file(name)) throw new Error("收集箱原件同时列为已备份和未备份");
  }
  return { archive, executable, skipped, coreMissing, inboxMissing, isProjectArchive };
}
