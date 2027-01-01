import { createHash, randomUUID } from "node:crypto";
import { readFileSync, type Stats, statSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";

export const MAX_SINGLE_SNAPSHOT_BYTES = 64 * 1024 * 1024; // 64 MiB
export const MAX_SNAPSHOT_STORE_BYTES = 256 * 1024 * 1024; // 256 MiB
const MAX_REVISION_HASH_BYTES = 128 * 1024 * 1024; // 128 MiB
const PRUNE_WRITE_INTERVAL = 20;
const PRUNE_BYTE_INTERVAL = 32 * 1024 * 1024;
const PRUNE_MIN_AGE_MS = 60_000;
const snapshotPruneState = new Map<string, { writes: number; addedBytes: number; running: boolean }>();
const snapshotPruneLocks = new Map<string, Promise<{ removed: number; freedBytes: number }>>();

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

async function listAllSnapshotBlobs(
  blobsDir: string
): Promise<Array<{ path: string; size: number; mtimeMs: number }>> {
  let shards: string[];
  try {
    shards = await readdir(blobsDir);
  } catch {
    return [];
  }
  const results: Array<{ path: string; size: number; mtimeMs: number }> = [];
  const candidatePaths: string[] = [];
  await Promise.all(
    shards.map(async (shard) => {
      const shardDir = join(blobsDir, shard);
      const entries = await readdir(shardDir).catch(() => [] as string[]);
      for (const name of entries) {
        if (name.endsWith(".blob")) candidatePaths.push(join(shardDir, name));
      }
    })
  );
  const CONCURRENCY = 16;
  for (let i = 0; i < candidatePaths.length; i += CONCURRENCY) {
    const batch = candidatePaths.slice(i, i + CONCURRENCY);
    const infos = await Promise.all(
      batch.map(async (fullPath) => {
        const info = await stat(fullPath).catch(() => null);
        return info?.isFile() ? { path: fullPath, size: info.size, mtimeMs: info.mtimeMs } : null;
      })
    );
    for (const item of infos) {
      if (item) results.push(item);
    }
  }
  return results;
}

export async function pruneSnapshotBlobs(
  dataDir: string,
  maxTotalBytes = MAX_SNAPSHOT_STORE_BYTES,
  options?: { minAgeMs?: number }
): Promise<{ removed: number; freedBytes: number }> {
  const prev = snapshotPruneLocks.get(dataDir) ?? Promise.resolve({ removed: 0, freedBytes: 0 });
  const run = prev
    .catch(() => ({ removed: 0, freedBytes: 0 }))
    .then(async () => {
      const blobs = await listAllSnapshotBlobs(getSnapshotBlobsDir(dataDir));
      let totalBytes = blobs.reduce((acc, b) => acc + b.size, 0);
      if (totalBytes <= maxTotalBytes) {
        return { removed: 0, freedBytes: 0 };
      }
      const cutoff = Date.now() - Math.max(0, options?.minAgeMs ?? 0);
      blobs.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let removed = 0;
      let freedBytes = 0;
      for (const blob of blobs) {
        if (totalBytes <= maxTotalBytes) break;
        if (blob.mtimeMs > cutoff) continue;
        await moveToSystemTrash(blob.path).catch(() => {});
        totalBytes -= blob.size;
        freedBytes += blob.size;
        removed += 1;
      }
      return { removed, freedBytes };
    });
  snapshotPruneLocks.set(dataDir, run);
  try {
    return await run;
  } finally {
    if (snapshotPruneLocks.get(dataDir) === run) {
      snapshotPruneLocks.delete(dataDir);
    }
  }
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
  if (existingBlob) {
    const now = new Date();
    await utimes(blobPath, now, now).catch(() => {});
  } else {
    await mkdir(dirname(blobPath), { recursive: true });
    const tempPath = `${blobPath}.${randomUUID()}.tmp`;
    await writeFile(tempPath, bytes, { mode: 0o600 });
    try {
      await renameWithWinRetry(tempPath, blobPath);
    } catch (err) {
      await moveToSystemTrash(tempPath).catch(() => {});
      throw err;
    }
    let st = snapshotPruneState.get(dataDir);
    if (!st) {
      st = { writes: 0, addedBytes: 0, running: false };
      snapshotPruneState.set(dataDir, st);
    }
    st.writes += 1;
    st.addedBytes += bytes.length;
    if (!st.running && (st.writes >= PRUNE_WRITE_INTERVAL || st.addedBytes >= PRUNE_BYTE_INTERVAL)) {
      st.writes = 0;
      st.addedBytes = 0;
      st.running = true;
      void pruneSnapshotBlobs(dataDir, MAX_SNAPSHOT_STORE_BYTES, { minAgeMs: PRUNE_MIN_AGE_MS })
        .catch(() => {})
        .finally(() => {
          const cur = snapshotPruneState.get(dataDir);
          if (cur) cur.running = false;
        });
    }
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
