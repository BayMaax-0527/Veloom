import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isContainedPath } from "@veloom/shared/SecurityRules.js";
import { renameSyncWithWinRetry, renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";

export const DEFAULT_IMAGE_EXTERNALIZE_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_LOOMI_PRODUCTS_CAP_BYTES = 500 * 1024 * 1024; // 500 MiB

interface ExternalizedImageRef {
  externalMediaPath: string;
  externalMediaSha256: string;
  mimeType?: string;
  [key: string]: unknown;
}

function extForMime(mimeType: string | undefined, rawB64?: string): string {
  const lower = (mimeType ?? "").toLowerCase();
  if (lower.includes("png")) return ".png";
  if (lower.includes("webp")) return ".webp";
  if (lower.includes("gif")) return ".gif";
  if (lower.includes("svg")) return ".svg";
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (rawB64) {
    if (rawB64.startsWith("iVBORw0KGgo")) return ".png";
    if (rawB64.startsWith("UklGR")) return ".webp";
    if (rawB64.startsWith("R0lGOD")) return ".gif";
    if (rawB64.startsWith("/9j/")) return ".jpg";
  }
  return ".jpg";
}

function writeAtomicSync(targetPath: string, data: Buffer | string, mode = 0o600): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, data, { mode });
    renameSyncWithWinRetry(tempPath, targetPath);
  } catch (err) {
    void moveToSystemTrash(tempPath).catch(() => {});
    throw err;
  }
}

/**
 * Ensures an existing SQLite database created with `auto_vacuum = NONE` (0) is migrated
 * to `INCREMENTAL` (2) via a one-time `VACUUM` so `incremental_vacuum` actually reclaims space.
 */
export function ensureIncrementalAutoVacuum(
  db: DatabaseSync,
  options?: { maxPages?: number; minFreelistPages?: number }
): boolean {
  if (db.isTransaction) return false;
  try {
    const modeRow = db.prepare("PRAGMA auto_vacuum;").get() as { auto_vacuum?: number } | undefined;
    if (Number(modeRow?.auto_vacuum ?? 0) !== 0) return false;
    const pageCountRow = db.prepare("PRAGMA page_count;").get() as { page_count?: number } | undefined;
    const freelistRow = db.prepare("PRAGMA freelist_count;").get() as { freelist_count?: number } | undefined;
    const pageCount = Number(pageCountRow?.page_count ?? 0);
    const freelistCount = Number(freelistRow?.freelist_count ?? 0);
    const withinMaxPages = options?.maxPages === undefined ? true : pageCount <= options.maxPages;
    const enoughFreelist =
      options?.minFreelistPages === undefined ? true : freelistCount >= options.minFreelistPages;
    if (!withinMaxPages && !enoughFreelist) return false;
    if (pageCount === 0) {
      db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      return true;
    }
    db.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
    return true;
  } catch {
    return false;
  }
}

/**
 * Applies bounded SQLite WAL sizing, checkpoints pending pages, and reclaims free pages.
 */
export function applySqliteWalHygiene(
  db: DatabaseSync,
  mode: "PASSIVE" | "TRUNCATE" = "PASSIVE",
  journalSizeLimitBytes = DEFAULT_WAL_SIZE_LIMIT_BYTES
): void {
  try {
    db.exec(`PRAGMA journal_size_limit = ${Math.max(1_048_576, Math.floor(journalSizeLimitBytes))};`);
  } catch {
    // ignore if unsupported in memory db
  }
  try {
    db.exec(`PRAGMA wal_checkpoint(${mode});`);
  } catch {
    // ignore if db is busy or memory db
  }
  try {
    db.exec("PRAGMA incremental_vacuum(200);");
  } catch {
    // ignore if auto_vacuum is not INCREMENTAL
  }
}

/**
 * Moves inline base64 image payloads larger than `thresholdBytes` (default 256 KiB)
 * out of SQLite `messages.image_payloads_json` into `<dataDir>/chat-media/<sha256>.<ext>`.
 */
export function externalizeLargeImagePayloads(
  dataDir: string | null | undefined,
  rawJson: string | null,
  thresholdBytes = DEFAULT_IMAGE_EXTERNALIZE_BYTES
): string | null {
  if (!dataDir || !rawJson || rawJson.length < thresholdBytes) return rawJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return rawJson;
  }
  const mediaDir = join(dataDir, "chat-media");
  let changed = false;

  const persistB64 = (
    rawB64: string,
    mimeType?: string
  ): { externalMediaPath: string; externalMediaSha256: string } | null => {
    const estBytes = Math.floor((rawB64.length * 3) / 4);
    if (estBytes <= thresholdBytes) return null;
    const bytes = Buffer.from(rawB64, "base64");
    if (bytes.length <= thresholdBytes) return null;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const ext = extForMime(mimeType, rawB64);
    const relPath = `chat-media/${sha256}${ext}`;
    const absPath = join(mediaDir, `${sha256}${ext}`);
    if (!existsSync(absPath)) {
      writeAtomicSync(absPath, bytes);
    }
    return { externalMediaPath: relPath, externalMediaSha256: sha256 };
  };

  if (Array.isArray(parsed)) {
    const updated = parsed.map((item) => {
      if (!item || typeof item !== "object") return item;
      const rec = item as Record<string, unknown>;
      const rawB64 = typeof rec.dataBase64 === "string" ? rec.dataBase64 : "";
      if (!rawB64 || rec.externalMediaPath) return item;
      const ref = persistB64(rawB64, typeof rec.mimeType === "string" ? rec.mimeType : undefined);
      if (!ref) return item;
      changed = true;
      const copy: ExternalizedImageRef = { ...rec, ...ref };
      delete copy.dataBase64;
      return copy;
    });
    return changed ? JSON.stringify(updated) : rawJson;
  }

  if (parsed && typeof parsed === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") {
        const ref = persistB64(v);
        if (ref) {
          changed = true;
          out[k] = ref;
          continue;
        }
      }
      out[k] = v;
    }
    return changed ? JSON.stringify(out) : rawJson;
  }
  return rawJson;
}

/**
 * Transparently re-hydrates `externalMediaPath` image entries back to `dataBase64`
 * when loading message rows from SQLite (strictly confined inside `<dataDir>/chat-media/`).
 */
export function hydrateImagePayloads(
  dataDir: string | null | undefined,
  rawJson: string | null
): string | null {
  if (!dataDir || !rawJson || !rawJson.includes("externalMediaPath")) return rawJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return rawJson;
  }
  const mediaRoot = resolve(dataDir, "chat-media");
  let changed = false;

  const readRef = (ref: Record<string, unknown>): string | null => {
    const rel = typeof ref.externalMediaPath === "string" ? ref.externalMediaPath : "";
    if (!rel) return null;
    const absPath = resolve(dataDir, rel);
    if (!isContainedPath(absPath, mediaRoot) || !existsSync(absPath)) return null;
    try {
      const bytes = readFileSync(absPath);
      const expectedSha = typeof ref.externalMediaSha256 === "string" ? ref.externalMediaSha256 : "";
      if (expectedSha && createHash("sha256").update(bytes).digest("hex") !== expectedSha) {
        return null;
      }
      return bytes.toString("base64");
    } catch {
      return null;
    }
  };

  if (Array.isArray(parsed)) {
    const updated = parsed.map((item) => {
      if (!item || typeof item !== "object") return item;
      const rec = item as Record<string, unknown>;
      if (typeof rec.dataBase64 === "string") return item;
      const b64 = readRef(rec);
      if (!b64) return item;
      changed = true;
      return { ...rec, dataBase64: b64 };
    });
    return changed ? JSON.stringify(updated) : rawJson;
  }

  if (parsed && typeof parsed === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v && typeof v === "object" && "externalMediaPath" in (v as object)) {
        const b64 = readRef(v as Record<string, unknown>);
        if (b64) {
          changed = true;
          out[k] = b64;
          continue;
        }
      }
      out[k] = v;
    }
    return changed ? JSON.stringify(out) : rawJson;
  }
  return rawJson;
}

async function writeAtomicAsync(targetPath: string, data: Buffer | string, mode = 0o600): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, data, { mode });
    await renameWithWinRetry(tempPath, targetPath);
  } catch (err) {
    void moveToSystemTrash(tempPath).catch(() => {});
    throw err;
  }
}

/**
 * Async variant of `externalizeLargeImagePayloads` that performs disk I/O off the sync
 * SQLite transaction path via `fs/promises`.
 */
export async function externalizeLargeImagePayloadsAsync(
  dataDir: string | null | undefined,
  rawJson: string | null,
  thresholdBytes = DEFAULT_IMAGE_EXTERNALIZE_BYTES
): Promise<string | null> {
  if (!dataDir || !rawJson || rawJson.length < thresholdBytes) return rawJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return rawJson;
  }
  const mediaDir = join(dataDir, "chat-media");
  let changed = false;

  const persistB64 = async (
    rawB64: string,
    mimeType?: string
  ): Promise<{ externalMediaPath: string; externalMediaSha256: string } | null> => {
    const estBytes = Math.floor((rawB64.length * 3) / 4);
    if (estBytes <= thresholdBytes) return null;
    const bytes = Buffer.from(rawB64, "base64");
    if (bytes.length <= thresholdBytes) return null;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const ext = extForMime(mimeType, rawB64);
    const relPath = `chat-media/${sha256}${ext}`;
    const absPath = join(mediaDir, `${sha256}${ext}`);
    const existing = await stat(absPath).catch(() => null);
    if (!existing) {
      await writeAtomicAsync(absPath, bytes);
    }
    return { externalMediaPath: relPath, externalMediaSha256: sha256 };
  };

  if (Array.isArray(parsed)) {
    const updated = await Promise.all(
      parsed.map(async (item) => {
        if (!item || typeof item !== "object") return item;
        const rec = item as Record<string, unknown>;
        const rawB64 = typeof rec.dataBase64 === "string" ? rec.dataBase64 : "";
        if (!rawB64 || rec.externalMediaPath) return item;
        const ref = await persistB64(rawB64, typeof rec.mimeType === "string" ? rec.mimeType : undefined);
        if (!ref) return item;
        changed = true;
        const copy: ExternalizedImageRef = { ...rec, ...ref };
        delete copy.dataBase64;
        return copy;
      })
    );
    return changed ? JSON.stringify(updated) : rawJson;
  }

  if (parsed && typeof parsed === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") {
        const ref = await persistB64(v);
        if (ref) {
          changed = true;
          out[k] = ref;
          continue;
        }
      }
      out[k] = v;
    }
    return changed ? JSON.stringify(out) : rawJson;
  }
  return rawJson;
}

/**
 * Async variant of `hydrateImagePayloads` that reads externalized chat media via `fs/promises`.
 */
export async function hydrateImagePayloadsAsync(
  dataDir: string | null | undefined,
  rawJson: string | null
): Promise<string | null> {
  if (!dataDir || !rawJson || !rawJson.includes("externalMediaPath")) return rawJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return rawJson;
  }
  const mediaRoot = resolve(dataDir, "chat-media");
  let changed = false;

  const readRef = async (ref: Record<string, unknown>): Promise<string | null> => {
    const rel = typeof ref.externalMediaPath === "string" ? ref.externalMediaPath : "";
    if (!rel) return null;
    const absPath = resolve(dataDir, rel);
    if (!isContainedPath(absPath, mediaRoot)) return null;
    try {
      const bytes = await readFile(absPath);
      const expectedSha = typeof ref.externalMediaSha256 === "string" ? ref.externalMediaSha256 : "";
      if (expectedSha && createHash("sha256").update(bytes).digest("hex") !== expectedSha) {
        return null;
      }
      return bytes.toString("base64");
    } catch {
      return null;
    }
  };

  if (Array.isArray(parsed)) {
    const updated = await Promise.all(
      parsed.map(async (item) => {
        if (!item || typeof item !== "object") return item;
        const rec = item as Record<string, unknown>;
        if (typeof rec.dataBase64 === "string") return item;
        const b64 = await readRef(rec);
        if (!b64) return item;
        changed = true;
        return { ...rec, dataBase64: b64 };
      })
    );
    return changed ? JSON.stringify(updated) : rawJson;
  }

  if (parsed && typeof parsed === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v && typeof v === "object" && "externalMediaPath" in (v as object)) {
        const b64 = await readRef(v as Record<string, unknown>);
        if (b64) {
          changed = true;
          out[k] = b64;
          continue;
        }
      }
      out[k] = v;
    }
    return changed ? JSON.stringify(out) : rawJson;
  }
  return rawJson;
}

function getPidManifestPath(dataDir: string): string {
  return join(dataDir, "runtime-pids.json");
}

function readPidManifest(dataDir: string): Array<{ pid: number; label: string; startedAt: number }> {
  const path = getPidManifestPath(dataDir);
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(raw) ? raw.filter((e) => e && typeof e.pid === "number" && e.pid > 0) : [];
  } catch {
    return [];
  }
}

export function registerSpawnedPid(dataDir: string, pid: number, label: string): void {
  if (!dataDir || !Number.isInteger(pid) || pid <= 0) return;
  try {
    const list = readPidManifest(dataDir).filter((e) => e.pid !== pid);
    list.push({ pid, label: label.slice(0, 80), startedAt: Date.now() });
    writeAtomicSync(getPidManifestPath(dataDir), JSON.stringify(list.slice(-128), null, 2));
  } catch {
    // non-fatal
  }
}

export function unregisterSpawnedPid(dataDir: string, pid: number): void {
  if (!dataDir || !Number.isInteger(pid) || pid <= 0) return;
  try {
    const list = readPidManifest(dataDir);
    const next = list.filter((e) => e.pid !== pid);
    if (next.length !== list.length) {
      writeAtomicSync(getPidManifestPath(dataDir), JSON.stringify(next, null, 2));
    }
  } catch {
    // non-fatal
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function reapOrphanTrackedPids(dataDir: string): { pruned: number; alive: number } {
  const list = readPidManifest(dataDir);
  if (list.length === 0) return { pruned: 0, alive: 0 };
  const kept: typeof list = [];
  let pruned = 0;
  for (const item of list) {
    if (isPidAlive(item.pid)) {
      kept.push(item);
    } else {
      pruned += 1;
    }
  }
  if (pruned > 0) {
    try {
      writeAtomicSync(getPidManifestPath(dataDir), JSON.stringify(kept, null, 2));
    } catch {
      // ignore
    }
  }
  return { pruned, alive: kept.length };
}

async function trashEntriesOlderThan(
  dirPath: string,
  maxAgeMs: number,
  nowMs: number,
  nameFilter?: (name: string) => boolean
): Promise<number> {
  if (!existsSync(dirPath)) return 0;
  let trashed = 0;
  const entries = await readdir(dirPath).catch(() => []);
  for (const name of entries) {
    if (nameFilter && !nameFilter(name)) continue;
    const full = join(dirPath, name);
    const info = await stat(full).catch(() => null);
    if (!info) continue;
    if (nowMs - info.mtimeMs >= maxAgeMs) {
      await moveToSystemTrash(full).catch(() => {});
      trashed += 1;
    }
  }
  return trashed;
}

async function dirSizeBytesRecursive(dirPath: string): Promise<number> {
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const ent of entries) {
    const full = join(dirPath, ent.name);
    if (ent.isDirectory()) total += await dirSizeBytesRecursive(full);
    else if (ent.isFile()) total += (await stat(full).catch(() => null))?.size ?? 0;
  }
  return total;
}

async function capDirectorySizeWithTrash(dirPath: string, maxBytes: number): Promise<number> {
  if (!existsSync(dirPath)) return 0;
  const names = await readdir(dirPath).catch(() => []);
  const items: Array<{ path: string; mtimeMs: number; size: number }> = [];
  let total = 0;
  for (const name of names) {
    const full = join(dirPath, name);
    const info = await stat(full).catch(() => null);
    if (!info) continue;
    const size = info.isDirectory() ? await dirSizeBytesRecursive(full) : info.size;
    total += size;
    items.push({ path: full, mtimeMs: info.mtimeMs, size });
  }
  if (total <= maxBytes) return 0;
  items.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let trashed = 0;
  for (const item of items) {
    if (total <= maxBytes) break;
    await moveToSystemTrash(item.path).catch(() => {});
    total -= item.size;
    trashed += 1;
  }
  return trashed;
}

export interface StorageSweepReport {
  trashedLogs: number;
  trashedTempDirs: number;
  trashedCanvasRuns: number;
  trashedCorruptedBackups: number;
  trashedUpdates: number;
  trashedLoomiProducts: number;
  trashedStaleLocks: number;
  prunedUsageRows: number;
  prunedScheduleRows: number;
  prunedAuxRows: number;
  prunedStalePids: number;
}

/**
 * Performs long-term desktop storage convergence using system Trash only (never permanent delete).
 */
export async function sweepLongTermStorage(params: {
  dataDir: string;
  db?: {
    getRawDatabase?: () => DatabaseSync;
    pruneOldScheduledRuns?: (days?: number) => number;
  };
  nowMs?: number;
  loomiProductsCapBytes?: number;
  skipOsTmpdir?: boolean;
  excludeNames?: readonly string[];
}): Promise<StorageSweepReport> {
  const nowMs = params.nowMs ?? Date.now();
  const day = 24 * 60 * 60 * 1000;
  const excludeSet = params.excludeNames?.length ? new Set(params.excludeNames) : null;
  const trashedLogs = await trashEntriesOlderThan(join(params.dataDir, "logs"), 30 * day, nowMs);
  const trashedTempDirs = params.skipOsTmpdir
    ? 0
    : await trashEntriesOlderThan(tmpdir(), day, nowMs, (n) => n.startsWith("veloom-"));
  const trashedCanvasRuns = await trashEntriesOlderThan(
    join(params.dataDir, "canvas-runs"),
    7 * day,
    nowMs,
    excludeSet ? (n) => !excludeSet.has(n) : undefined
  );
  const trashedCorruptedBackups = await trashEntriesOlderThan(
    join(params.dataDir, "backups", "corrupted"),
    30 * day,
    nowMs
  );
  const updatesDir = join(params.dataDir, "updates");
  let trashedUpdates = 0;
  if (existsSync(updatesDir)) {
    const versionNames = await readdir(updatesDir).catch(() => []);
    const versionStats: Array<{ path: string; mtimeMs: number }> = [];
    for (const vName of versionNames) {
      const vDir = join(updatesDir, vName);
      trashedUpdates += await trashEntriesOlderThan(vDir, day, nowMs, (n) => n.endsWith(".tmp"));
      const info = await stat(vDir).catch(() => null);
      if (info?.isDirectory()) versionStats.push({ path: vDir, mtimeMs: info.mtimeMs });
    }
    versionStats.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const older of versionStats.slice(1)) {
      if (nowMs - older.mtimeMs > 14 * day) {
        await moveToSystemTrash(older.path).catch(() => {});
        trashedUpdates += 1;
      }
    }
  }
  const trashedLoomiProducts = await capDirectorySizeWithTrash(
    join(params.dataDir, "loomi-products"),
    params.loomiProductsCapBytes ?? DEFAULT_LOOMI_PRODUCTS_CAP_BYTES
  );
  const lockDirCandidates = new Set<string>();
  const explicitLockDir = process.env.VELOOM_LOCK_DIR?.trim();
  if (explicitLockDir) lockDirCandidates.add(explicitLockDir);
  try {
    const osHome = userInfo().homedir;
    if (osHome) lockDirCandidates.add(join(osHome, ".veloom", "locks"));
  } catch {
    // ignore user lookup errors
  }
  const envHome = process.env.HOME || homedir();
  if (envHome) lockDirCandidates.add(join(envHome, ".veloom", "locks"));
  let trashedStaleLocks = 0;
  for (const lockDir of lockDirCandidates) {
    trashedStaleLocks += await trashEntriesOlderThan(lockDir, 30 * day, nowMs, (name) =>
      /^[a-f0-9]+\.sqlite(?:-wal|-shm)?$/i.test(name)
    );
  }

  let prunedUsageRows = 0;
  let prunedScheduleRows = 0;
  let prunedAuxRows = 0;
  const rawDb = params.db?.getRawDatabase?.();
  if (rawDb) {
    try {
      const cutoff = new Date(nowMs - 180 * day).toISOString();
      const res = rawDb.prepare("DELETE FROM usage_events WHERE created_at < ?").run(cutoff);
      prunedUsageRows = Number(res.changes ?? 0);
    } catch {
      // ignore if table missing
    }
    const cutoff90 = new Date(nowMs - 90 * day).toISOString();
    const cutoff180 = new Date(nowMs - 180 * day).toISOString();
    for (const [sql, args] of [
      [
        "DELETE FROM turn_checkpoints WHERE created_at < ? OR session_id NOT IN (SELECT id FROM sessions)",
        [cutoff90],
      ],
      [
        "DELETE FROM turn_effect_receipts WHERE created_at < ? OR session_id NOT IN (SELECT id FROM sessions)",
        [cutoff90],
      ],
      [
        "DELETE FROM egress_ledger WHERE created_at < ? OR (session_id IS NOT NULL AND session_id NOT IN (SELECT id FROM sessions))",
        [cutoff180],
      ],
      [
        "DELETE FROM artifact_lineage WHERE created_at < ? OR (session_id IS NOT NULL AND session_id NOT IN (SELECT id FROM sessions))",
        [cutoff180],
      ],
    ] as const) {
      try {
        const res = rawDb.prepare(sql).run(...args);
        prunedAuxRows += Number(res.changes ?? 0);
      } catch {
        // ignore if table missing on older schema
      }
    }
    try {
      const blobRows = rawDb
        .prepare(
          "SELECT id, pre_blob_sha256 FROM turn_checkpoints WHERE existed_before = 1 AND pre_blob_sha256 IS NOT NULL LIMIT 2000"
        )
        .all() as Array<{ id?: string; pre_blob_sha256?: string }>;
      const delStmt = rawDb.prepare("DELETE FROM turn_checkpoints WHERE id = ?");
      const blobsRoot = join(params.dataDir, "file-snapshots", "blobs");
      for (const row of blobRows) {
        const sha = typeof row.pre_blob_sha256 === "string" ? row.pre_blob_sha256 : "";
        if (!row.id || !/^[a-f0-9]{64}$/.test(sha)) continue;
        const blobPath = join(blobsRoot, sha.slice(0, 2), `${sha}.blob`);
        if (!existsSync(blobPath)) {
          const res = delStmt.run(row.id);
          prunedAuxRows += Number(res.changes ?? 0);
        }
      }
    } catch {
      // ignore if table missing
    }
    try {
      const mediaDir = join(params.dataDir, "chat-media");
      if (existsSync(mediaDir)) {
        const referenced = new Set<string>();
        const hasExtCol = Boolean(
          rawDb.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'has_external_media'").get()
        );
        const rows = rawDb
          .prepare(
            hasExtCol
              ? "SELECT image_payloads_json FROM messages WHERE has_external_media = 1"
              : "SELECT image_payloads_json FROM messages WHERE image_payloads_json LIKE '%externalMediaPath%'"
          )
          .all() as Array<{ image_payloads_json?: string | null }>;
        for (const row of rows) {
          const text = row.image_payloads_json ?? "";
          for (const m of text.matchAll(/chat-media\/([a-f0-9]{64}\.[a-z0-9]+)/gi)) {
            if (m[1]) referenced.add(m[1].toLowerCase());
          }
        }
        await trashEntriesOlderThan(mediaDir, day, nowMs, (name) => !referenced.has(name.toLowerCase()));
      }
    } catch {
      // non-fatal chat-media GC
    }
    ensureIncrementalAutoVacuum(rawDb, { maxPages: 32_768, minFreelistPages: 128 });
    applySqliteWalHygiene(rawDb, "PASSIVE");
  }
  if (params.db?.pruneOldScheduledRuns) {
    try {
      prunedScheduleRows = params.db.pruneOldScheduledRuns(30);
    } catch {
      // ignore
    }
  }
  const pids = reapOrphanTrackedPids(params.dataDir);
  return {
    trashedLogs,
    trashedTempDirs,
    trashedCanvasRuns,
    trashedCorruptedBackups,
    trashedUpdates,
    trashedLoomiProducts,
    trashedStaleLocks,
    prunedUsageRows,
    prunedScheduleRows,
    prunedAuxRows,
    prunedStalePids: pids.pruned,
  };
}
