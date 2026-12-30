import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";

export const MAX_SINGLE_SNAPSHOT_BYTES = 64 * 1024 * 1024; // 64 MiB
export const MAX_SNAPSHOT_STORE_BYTES = 256 * 1024 * 1024; // 256 MiB
const MAX_REVISION_HASH_BYTES = 128 * 1024 * 1024; // 128 MiB

export interface PreEditSnapshotResult {
  sha256: string | null;
  existed: boolean;
  byteSize: number;
  skippedReason?: string;
}

export function getSnapshotBlobsDir(dataDir: string): string {
  return join(dataDir, "file-snapshots", "blobs");
}

function getBlobPath(dataDir: string, sha256: string): string {
  const clean = sha256.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error(`Invalid snapshot SHA-256 digest: ${sha256}`);
  }
  return join(getSnapshotBlobsDir(dataDir), clean.slice(0, 2), `${clean}.blob`);
}

export function computeBufferSha256(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

export async function computeFileRevisionSha256(filePath: string): Promise<string | null> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) return null;
    if (info.size > MAX_REVISION_HASH_BYTES) return null;
    const buf = await readFile(filePath);
    return computeBufferSha256(buf);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    return null;
  }
}

export function computeFileRevisionSha256Sync(filePath: string): string | null {
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size > MAX_REVISION_HASH_BYTES) return null;
    return computeBufferSha256(readFileSync(filePath));
  } catch {
    return null;
  }
}

function listAllSnapshotBlobs(blobsDir: string): Array<{ path: string; size: number; mtimeMs: number }> {
  if (!existsSync(blobsDir)) return [];
  const results: Array<{ path: string; size: number; mtimeMs: number }> = [];
  let shards: string[];
  try {
    shards = readdirSync(blobsDir);
  } catch {
    return [];
  }
  for (const shard of shards) {
    const shardDir = join(blobsDir, shard);
    let entries: string[];
    try {
      entries = readdirSync(shardDir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith(".blob")) continue;
      const fullPath = join(shardDir, name);
      try {
        const info = statSync(fullPath);
        if (info.isFile()) {
          results.push({ path: fullPath, size: info.size, mtimeMs: info.mtimeMs });
        }
      } catch {
        // ignore vanishing blob
      }
    }
  }
  return results;
}

export async function pruneSnapshotBlobs(
  dataDir: string,
  maxTotalBytes = MAX_SNAPSHOT_STORE_BYTES
): Promise<{ removed: number; freedBytes: number }> {
  const blobs = listAllSnapshotBlobs(getSnapshotBlobsDir(dataDir));
  let totalBytes = blobs.reduce((acc, b) => acc + b.size, 0);
  if (totalBytes <= maxTotalBytes) {
    return { removed: 0, freedBytes: 0 };
  }
  blobs.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  let freedBytes = 0;
  for (const blob of blobs) {
    if (totalBytes <= maxTotalBytes) break;
    await moveToSystemTrash(blob.path).catch(() => {});
    totalBytes -= blob.size;
    freedBytes += blob.size;
    removed += 1;
  }
  return { removed, freedBytes };
}

/**
 * Captures a content-addressed SHA-256 snapshot of `filePath` before mutation.
 * Works independently of Git so Office/PDF/Markdown/text edits always have an undo floor.
 */
export async function capturePreEditSnapshot(
  dataDir: string,
  filePath: string
): Promise<PreEditSnapshotResult> {
  if (!dataDir) {
    return { sha256: null, existed: false, byteSize: 0, skippedReason: "no_data_dir" };
  }
  let info: Stats;
  try {
    info = await lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { sha256: null, existed: false, byteSize: 0 };
    }
    return { sha256: null, existed: false, byteSize: 0, skippedReason: "stat_error" };
  }
  if (!info.isFile()) {
    return { sha256: null, existed: false, byteSize: 0, skippedReason: "not_regular_file" };
  }
  if (info.size > MAX_SINGLE_SNAPSHOT_BYTES) {
    return {
      sha256: null,
      existed: true,
      byteSize: info.size,
      skippedReason: "exceeds_64mib_limit",
    };
  }
  const bytes = await readFile(filePath);
  const sha256 = computeBufferSha256(bytes);
  const blobPath = getBlobPath(dataDir, sha256);
  const existingBlob = await stat(blobPath).catch(() => null);
  if (!existingBlob) {
    mkdirSync(dirname(blobPath), { recursive: true });
    const tempPath = `${blobPath}.${randomUUID()}.tmp`;
    await writeFile(tempPath, bytes, { mode: 0o600 });
    try {
      await renameWithWinRetry(tempPath, blobPath);
    } catch (err) {
      await moveToSystemTrash(tempPath).catch(() => {});
      throw err;
    }
    void pruneSnapshotBlobs(dataDir).catch(() => {});
  }
  return { sha256, existed: true, byteSize: bytes.length };
}

/**
 * Restores a file from its captured pre-edit snapshot.
 * If the file did not exist prior to the edit, moves the created file safely to Trash.
 */
export async function restorePreEditSnapshot(
  dataDir: string,
  filePath: string,
  preBlobSha256: string | null,
  existedBefore: boolean
): Promise<{ ok: boolean; error?: string }> {
  if (!existedBefore) {
    const existing = await lstat(filePath).catch(() => null);
    if (!existing) return { ok: true };
    if (existing.isSymbolicLink()) {
      return { ok: false, error: "Refusing to trash symlink target during rollback." };
    }
    await moveToSystemTrash(filePath);
    return { ok: true };
  }
  if (!preBlobSha256) {
    return { ok: false, error: "Snapshot blob digest missing (file may have exceeded 64 MiB)." };
  }
  let blobPath: string;
  try {
    blobPath = getBlobPath(dataDir, preBlobSha256);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const blobInfo = await stat(blobPath).catch(() => null);
  if (!blobInfo?.isFile()) {
    return { ok: false, error: "Snapshot blob unavailable (not backed up or no longer stored locally)." };
  }
  const bytes = await readFile(blobPath);
  const actualSha = computeBufferSha256(bytes);
  if (actualSha !== preBlobSha256.toLowerCase()) {
    return { ok: false, error: "Snapshot blob integrity check failed." };
  }
  const existing = await lstat(filePath).catch(() => null);
  if (existing?.isSymbolicLink()) {
    return { ok: false, error: "Refusing to overwrite symlink target during rollback." };
  }
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.restore.tmp`;
  await writeFile(tempPath, bytes, { mode: existing ? existing.mode & 0o777 : 0o600 });
  try {
    await renameWithWinRetry(tempPath, filePath);
  } catch (err) {
    await moveToSystemTrash(tempPath).catch(() => {});
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true };
}
