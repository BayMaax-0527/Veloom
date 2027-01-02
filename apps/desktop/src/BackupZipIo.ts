import { crc32, inflateRawSync } from "node:zlib";
import JSZip from "jszip";
import ZipStream from "zip-stream";
import { backupConfigFiles, excludedBackupPart } from "./BackupConfig.js";
import { ENCRYPTED_EXTRA_CONFIG_FILES } from "./BackupEncryptedConfig.js";
import { safeSegment } from "./BackupFiles.js";
import { backupShardEntries, skillRegistryEntry, verifyBackupShards } from "./BackupPersonalSkills.js";
import { snapshotEntry } from "./BackupSnapshots.js";
import { inboxArchiveName } from "./QuickInboxStorage.js";

export type BackupArchiveMap = Map<string, Buffer>;

export const SNAPSHOT_ENTRY_NAME = "state/matters.json";
export const PROJECT_STATE_ENTRY_NAME = "state/project.json";

export const MAX_BACKUP_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const MAX_BACKUP_ENTRIES = 10_000;
const MAX_BACKUP_ENTRY_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_BACKUP_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

const statePart = /^(state\/(?:matters|project|workspace)\.json)\.part([1-4])of([2-4])$/;
const stateFiles = new Set([PROJECT_STATE_ENTRY_NAME, SNAPSHOT_ENTRY_NAME, "state/workspace.json"]);
export function splitBackupState(archive: BackupArchiveMap) {
  for (const name of stateFiles) {
    const bytes = archive.get(name);
    if (!bytes || bytes.length <= MAX_BACKUP_ENTRY_UNCOMPRESSED_BYTES) continue;
    const count = Math.ceil(bytes.length / MAX_BACKUP_ENTRY_UNCOMPRESSED_BYTES);
    if (count > 4) throw Error("备份数据超过可恢复的总容量");
    archive.delete(name);
    for (let i = 0; i < count; i++)
      archive.set(
        name + ".part" + (i + 1) + "of" + count,
        bytes.subarray(i * MAX_BACKUP_ENTRY_UNCOMPRESSED_BYTES, (i + 1) * MAX_BACKUP_ENTRY_UNCOMPRESSED_BYTES)
      );
  }
}

export function checkBackupStateParts(names: Iterable<string>) {
  const unique = new Set<string>();
  const present = new Set<string>();
  const chunks = new Map<string, string[]>();
  for (const key of names) {
    const identity = key.normalize("NFC").toLowerCase();
    if (unique.has(identity)) throw Error("清单包含重名文件");
    unique.add(identity);
    present.add(key);
  }
  for (const key of present) {
    const match = statePart.exec(key);
    if (!match) continue;
    const name = match[1]!,
      index = Number(match[2]) - 1,
      count = Number(match[3]);
    const keys = chunks.get(name) ?? Array<string>(count).fill("");
    if (present.has(name) || keys.length !== count || index >= count || keys[index])
      throw Error("备份分块冲突");
    keys[index] = key;
    chunks.set(name, keys);
  }
  for (const keys of chunks.values()) {
    if (keys.some((k) => !k)) throw Error("备份分块缺失");
  }
  return chunks;
}

function combineBackupState(archive: BackupArchiveMap) {
  const chunks = checkBackupStateParts(archive.keys());
  for (const [name, keys] of chunks) {
    archive.set(name, Buffer.concat(keys.map((k) => archive.get(k)!)));
    for (const key of keys) archive.delete(key);
  }
}

export function checkBackupSizes(sizes: Iterable<number>, manifestBytes: number) {
  let count = 1,
    total = manifestBytes;
  if (total > 8 * 1024 * 1024) throw Error("备份文件清单过大");
  for (const n of sizes) {
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_BACKUP_ENTRY_UNCOMPRESSED_BYTES)
      throw Error("备份条目体积超过安全上限");
    total += n;
    if (++count > MAX_BACKUP_ENTRIES || total > MAX_BACKUP_TOTAL_UNCOMPRESSED_BYTES)
      throw Error("备份文件的数量或展开体积超过安全上限");
  }
}
export function checkArchiveLength(buffer: Buffer) {
  if (buffer.length > MAX_BACKUP_ARCHIVE_BYTES) throw Error("备份文件体积超过 256 MB 安全上限");
}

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
  isProjectArchive = false,
  shards?: Set<string>
): boolean {
  const parts = name.split("/");
  if (!parts.every(safeSegment)) return false;
  if (!legacy && snapshotEntry.test(name)) return true;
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
      (!parts.slice(2).some(excludedBackupPart) || (!!shards?.has(name) && !excludedBackupPart(parts[2])))
    );
  }
  return (
    !legacy &&
    (inboxArchiveName(name) ||
      name === "state/workspace.json" ||
      name === SNAPSHOT_ENTRY_NAME ||
      name === "plugin-cli-runtime/dsh-cua/policy.json")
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
  checkBackupSizes(
    [...archive.values()].map((b) => b.length),
    manifest.length
  );
  const unique = new Set<string>();
  for (const name of archive.keys()) {
    const identity = name.normalize("NFC").toLowerCase();
    if (unique.has(identity)) throw Error("清单包含重名文件");
    unique.add(identity);
  }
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

interface JsZipCompressedData {
  compressedSize?: number;
  uncompressedSize?: number;
  crc32?: number;
  compression?: { magic?: string };
  compressedContent?: Uint8Array | Buffer;
}

interface JsZipWorkerLike {
  isPaused?: boolean;
  isFinished?: boolean;
  previous?: JsZipWorkerLike | null;
  cleanUp?: () => void;
  pause?: () => void;
}

interface JsZipInternalStreamLike {
  _worker?: JsZipWorkerLike;
  on: (event: string, cb: (...args: unknown[]) => void) => JsZipInternalStreamLike;
  resume: () => JsZipInternalStreamLike;
  pause: () => JsZipInternalStreamLike;
}

function isZlibMaxOutputError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  const message = (err as { message?: unknown }).message;
  return (
    code === "ERR_BUFFER_TOO_LARGE" ||
    (typeof message === "string" && message.includes("Cannot create a Buffer larger than"))
  );
}

function haltJsZipWorkerChain(worker?: JsZipWorkerLike): void {
  const chain: JsZipWorkerLike[] = [];
  const seen = new Set<JsZipWorkerLike>();
  let cur: JsZipWorkerLike | null | undefined = worker;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    cur.isPaused = true;
    cur.isFinished = true;
    cur = cur.previous;
  }
  queueMicrotask(() => {
    for (const w of chain) {
      try {
        w.cleanUp?.();
      } catch {
        // ignore
      }
    }
  });
}

export async function readBoundedZipEntryBuffer(
  item: JSZip.JSZipObject,
  maxEntryBytes: number,
  remainingTotalBytes: number
): Promise<Buffer> {
  const cap = Math.floor(Math.min(maxEntryBytes, remainingTotalBytes));
  if (cap < 0) {
    throw new Error(`备份解压体积超过安全上限：${item.name}`);
  }
  const rawData = (item as unknown as { _data?: JsZipCompressedData })._data;
  const declared = Number(rawData?.uncompressedSize);
  if (Number.isFinite(declared) && declared > cap) {
    throw new Error(`备份条目体积超过安全上限：${item.name}`);
  }
  const magic = rawData?.compression?.magic;
  const compressed = rawData?.compressedContent;
  if (compressed instanceof Uint8Array && (magic === "\x00\x00" || magic === "\x08\x00")) {
    let out: Buffer;
    if (magic === "\x00\x00") {
      if (compressed.byteLength > cap) {
        throw new Error(`备份解压体积超过安全上限：${item.name}`);
      }
      out = Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength);
    } else {
      try {
        out = inflateRawSync(compressed, { maxOutputLength: Math.max(1, cap) });
      } catch (err) {
        if (isZlibMaxOutputError(err)) {
          throw new Error(`备份解压体积超过安全上限：${item.name}`);
        }
        throw new Error(`备份 ZIP 条目损坏：${item.name}`, { cause: err });
      }
      if (out.byteLength > cap) {
        throw new Error(`备份解压体积超过安全上限：${item.name}`);
      }
    }
    if (typeof rawData?.crc32 === "number" && crc32(out) >>> 0 !== rawData.crc32 >>> 0) {
      throw new Error(`备份条目校验和不匹配，文件可能已损坏：${item.name}`);
    }
    return out;
  }

  // Fallback for in-memory or Promise-backed JSZip entries using internalStream + worker halt.
  return new Promise<Buffer>((resolveRead, rejectRead) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const helper = (
      item as unknown as { internalStream: (type: "nodebuffer") => JsZipInternalStreamLike }
    ).internalStream("nodebuffer");

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        helper.pause();
      } catch {
        // ignore
      }
      haltJsZipWorkerChain(helper._worker);
      rejectRead(err);
    };

    helper
      .on("data", (chunk: unknown) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : Buffer.from(String(chunk));
        total += buf.byteLength;
        if (total > cap) {
          fail(new Error(`备份解压体积超过安全上限：${item.name}`));
          return;
        }
        chunks.push(buf);
      })
      .on("error", (err: unknown) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      })
      .on("end", () => {
        if (settled) return;
        settled = true;
        const out = Buffer.concat(chunks);
        if (typeof rawData?.crc32 === "number" && crc32(out) >>> 0 !== rawData.crc32 >>> 0) {
          rejectRead(new Error(`备份条目校验和不匹配，文件可能已损坏：${item.name}`));
          return;
        }
        resolveRead(out);
      })
      .resume();
  });
}

export async function readBackupArchiveZip(buffer: Buffer, trustedEncrypted: boolean) {
  if (buffer.byteLength > MAX_BACKUP_ARCHIVE_BYTES) {
    throw new Error("备份 ZIP 文件体积超过 256 MB 安全上限");
  }
  let zip: JSZip;
  try {
    // Never pass checkCRC32: true here — JSZip eagerly inflates every entry without byte caps
    // during loadAsync (zip-bomb DoS). CRC32 is verified inside readBoundedZipEntryBuffer instead.
    zip = await JSZip.loadAsync(buffer, { checkCRC32: false });
  } catch (cause) {
    throw new Error("备份 ZIP 已损坏或不完整，请重新选择文件", { cause });
  }
  const allEntries = Object.keys(zip.files);
  if (allEntries.length > MAX_BACKUP_ENTRIES) {
    throw new Error("备份 ZIP 包含的文件条目数超过安全上限");
  }
  const manifestEntry = zip.file("manifest.json");
  if (!manifestEntry || manifestEntry.dir || manifestEntry.unsafeOriginalName !== "manifest.json")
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
  // Read the registry first, independent of the ZIP manifest's file order.
  const index = names.indexOf(skillRegistryEntry);
  if (index > 0) names.unshift(...names.splice(index, 1));
  let shards = new Set<string>();
  for (const name of names) {
    if (
      typeof name !== "string" ||
      !allowedBackupEntryName(
        (!legacy && statePart.exec(name)?.[1]) || name,
        legacy,
        trustedEncrypted,
        isProjectArchive,
        shards
      )
    )
      throw new Error("清单包含不可恢复的目标");
    const identity = name.normalize("NFC").toLowerCase();
    if (normalized.has(identity)) throw new Error("清单包含重名文件");
    normalized.add(identity);
    const item = zip.file(name);
    if (!item || item.dir || item.unsafeOriginalName !== name)
      throw new Error(`清单中的文件缺失或路径无效：${name}`);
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
    if (name === skillRegistryEntry) shards = backupShardEntries(entryBuf);
  }
  verifyBackupShards(shards, archive);
  combineBackupState(archive);
  const coreMissing =
    !isProjectArchive &&
    !archive.has(SNAPSHOT_ENTRY_NAME) &&
    Array.isArray(manifest.omitted) &&
    manifest.omitted.includes(SNAPSHOT_ENTRY_NAME);
  const inboxMissing = isProjectArchive ? new Set<string>() : missingInboxFiles(manifest.omitted);
  for (const name of inboxMissing) {
    if (zip.file(name)) throw new Error("收集箱原件同时列为已备份和未备份");
  }
  return { archive, executable, skipped, coreMissing, inboxMissing, isProjectArchive, shards };
}
