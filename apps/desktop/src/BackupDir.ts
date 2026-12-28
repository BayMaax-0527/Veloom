import { type Dirent, existsSync, lstatSync, realpathSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { BackupArchiveListItem } from "../../../packages/shared/src/CoreTypes.js";
import { backupRoots, resolveUnder } from "./BackupFiles.js";
import { isInsideAppDataDir } from "./UserDataIsolation.js";

export const PROJECT_BACKUP_SUBDIR = ".veloom-backups";

const ENCRYPTED_MAGIC_PREFIX = Buffer.from([0x56, 0x4c, 0x4f, 0x4f, 0x4d, 0x45, 0x4e, 0x43, 0x01]);
const AUTO_ARCHIVE_PATTERN =
  /^veloom-auto-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}(?:-partial)?\.zip$/i;
const PROJECT_ARCHIVE_PATTERN = /^veloom-project-/i;
const ARCHIVE_EXT_PATTERN = /\.(?:zip|vbackup)$/i;

export interface ResolvedAutoBackupDir {
  dir: string;
  isCustom: boolean;
  insideAppData: boolean;
}

function isFilesystemRoot(pathStr: string): boolean {
  const resolved = resolve(pathStr);
  return dirname(resolved) === resolved;
}

export function validateCustomBackupDir(dataDir: string, candidateDir: string): string {
  const trimmed = candidateDir.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new Error("备份目录必须是有效的绝对路径");
  }
  const resolved = resolve(trimmed);
  if (isFilesystemRoot(resolved)) {
    throw new Error("不能将磁盘根目录直接设为备份目录，请选择或新建子文件夹");
  }
  if (isInsideAppDataDir(dataDir, resolved)) {
    throw new Error("请勿将自定义备份目录设在应用内部数据目录中，卸载应用时会一并清空");
  }
  if (existsSync(resolved)) {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) {
      const real = realpathSync(resolved);
      if (isFilesystemRoot(real) || isInsideAppDataDir(dataDir, real)) {
        throw new Error("备份目录符号链接指向受限位置");
      }
      return real;
    }
    if (!st.isDirectory()) {
      throw new Error("所选备份路径不是文件夹");
    }
    return realpathSync(resolved);
  }
  return resolved;
}

export function resolveAutoBackupDir(
  dataDir: string,
  configuredBackupDir?: string | null
): ResolvedAutoBackupDir {
  const raw = typeof configuredBackupDir === "string" ? configuredBackupDir.trim() : "";
  if (raw) {
    try {
      const validated = validateCustomBackupDir(dataDir, raw);
      return {
        dir: validated,
        isCustom: true,
        insideAppData: false,
      };
    } catch {
      // Fall back safely to default directory if configured custom directory is malformed.
    }
  }
  const fallback = resolveUnder(backupRoots(dataDir).data, "auto-backups", true);
  return {
    dir: fallback,
    isCustom: false,
    insideAppData: true,
  };
}

export function resolveProjectBackupDir(projectPath: string): string {
  return join(resolve(projectPath), PROJECT_BACKUP_SUBDIR);
}

async function detectEncryptedFileHeader(filePath: string): Promise<boolean> {
  if (filePath.toLowerCase().endsWith(".vbackup")) return true;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const head = Buffer.allocUnsafe(ENCRYPTED_MAGIC_PREFIX.byteLength);
    const { bytesRead } = await handle.read(head, 0, head.byteLength, 0);
    return bytesRead === head.byteLength && head.equals(ENCRYPTED_MAGIC_PREFIX);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function listBackupArchivesInDir(
  dir: string,
  defaultScope: "auto" | "project" | "manual",
  sourceLabel?: string,
  limit = 20
): Promise<BackupArchiveListItem[]> {
  if (!dir || !existsSync(dir)) return [];
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const items: BackupArchiveListItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (!ARCHIVE_EXT_PATTERN.test(entry.name)) continue;
    const fullPath = join(dir, entry.name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(fullPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const encrypted = await detectEncryptedFileHeader(fullPath);
    const partial = /-partial\.(?:zip|vbackup)$/i.test(entry.name);
    const scope: BackupArchiveListItem["scope"] = AUTO_ARCHIVE_PATTERN.test(entry.name)
      ? "auto"
      : PROJECT_ARCHIVE_PATTERN.test(entry.name)
        ? "project"
        : defaultScope;
    items.push({
      name: entry.name,
      path: fullPath,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      encrypted,
      partial,
      scope,
      ...(sourceLabel ? { sourceLabel } : {}),
    });
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items.slice(0, limit);
}
