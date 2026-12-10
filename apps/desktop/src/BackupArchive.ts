import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename } from "node:path";
import JSZip from "jszip";
import { backupConfigFiles, excludedBackupPart, restoreConfig, sanitizeConfig, sanitizeSkill } from "./BackupConfig.js";
import { BackupDatabaseTransaction, checkLoomDocuments, exportDatabase, readBackupDatabases } from "./BackupDatabase.js";
import {
  BackupFileTransaction, backupRoots, readDirectory, readOptional, resolveUnder, safeSegment,
} from "./BackupFiles.js";

import {
  collectInboxForBackup, planInboxMerge, portableInboxMetadata, readInboxArchive, requireSnapshotImages, sanitizeExportInboxImages,
} from "./QuickInboxMigration.js";
import { inboxArchiveName, withInboxLock } from "./QuickInboxStorage.js";

interface Locations { dataDir: string; configDir?: string }
type Archive = Map<string, Buffer>;

function allowedName(name: string, legacy: boolean): boolean {
  const parts = name.split("/");
  if (!parts.every(safeSegment)) return false;
  if (parts[0] === "config") {
    if (parts.length === 2) return backupConfigFiles.has(parts[1]);
    return parts[1] === "skills" && parts.length >= 4 && !parts.slice(2).some(excludedBackupPart);
  }
  if (parts[0] === "loom2") return parts.length >= 3 && !parts.slice(1).some(excludedBackupPart);
  if (legacy) return false;
  if (inboxArchiveName(name)) return true;
  if (name === "state/workspace.json") return true;
  return parts[0] === "looms" && (
    (parts.length === 3 && parts[2] === "records.json") ||
    (parts.length === 4 && ["docs", ".archive"].includes(parts[2]) && parts[3].endsWith(".md"))
  );
}

function collectTree(
  archive: Archive, root: string, prefix: string, rel: string, omitted: string[], executable: Set<string>,
  accept: (name: string) => boolean = () => true
): void {
  const dir = resolveUnder(root, rel, true);
  for (const entry of readDirectory(dir)) {
    const name = `${prefix}/${entry.name}`;
    const path = `${rel}/${entry.name}`;
    if (!safeSegment(entry.name) || entry.isSymbolicLink() || (!prefix.startsWith("looms/") && excludedBackupPart(entry.name))) {
      omitted.push(name);
    } else if (entry.isDirectory() && !prefix.startsWith("looms/")) {
      collectTree(archive, root, name, path, omitted, executable, accept);
    } else if (entry.isFile() && accept(name) && allowedName(name, false)) {
      const source = resolveUnder(root, path);
      const data = readOptional(source);
      if (!data) throw new Error(`备份期间文件已变更：${name}`);
      if (name.startsWith("config/skills/") && (lstatSync(source).mode & 0o111)) executable.add(name);
      archive.set(name, prefix.startsWith("config/skills") ? sanitizeSkill(name, data) : data);
    }
  }
}

export async function exportSanitizedBackupBuffer(params: Locations): Promise<{
  buffer: Buffer; fileCount: number; omittedCount: number;
}> {
  return withInboxLock(params.dataDir, () => exportLockedBackup(params));
}

async function exportLockedBackup(params: Locations) {
  const roots = backupRoots(params.dataDir, params.configDir);
  const archive: Archive = new Map();
  const omitted: string[] = [];
  const executable = new Set<string>();
  for (const name of backupConfigFiles) {
    const data = readOptional(resolveUnder(roots.config, name));
    if (data) archive.set(`config/${name}`, Buffer.from(JSON.stringify(sanitizeConfig(name, JSON.parse(data.toString("utf8"))), null, 2)));
  }
  collectTree(archive, roots.config, "config/skills", "skills", omitted, executable);
  collectTree(archive, roots.data, "loom2", "loom2", omitted, executable);

  collectInboxForBackup(roots.data, archive, omitted);
  const workspace = exportDatabase(roots.data);
  if (workspace) archive.set("state/workspace.json", Buffer.from(JSON.stringify(workspace)));
  for (const entry of readDirectory(resolveUnder(roots.data, "looms", true))) {
    if (!entry.isDirectory()) continue;
    if (!safeSegment(entry.name)) throw new Error("脉络目录名称无法备份");
    const snapshot = exportDatabase(roots.data, entry.name);
    if (!snapshot) continue;
    const prefix = `looms/${entry.name}`;
    for (const dir of ["docs", ".archive"]) {
      collectTree(archive, roots.data, `${prefix}/${dir}`, `${prefix}/${dir}`, omitted, executable, (name) => name.endsWith(".md"));
    }
    rewriteInboxEvidence(snapshot, entry.name, archive, undefined, omitted);
    checkLoomDocuments(entry.name, snapshot, archive);
    archive.set(`${prefix}/records.json`, Buffer.from(JSON.stringify(snapshot)));
  }

  const zip = new JSZip();
  for (const [name, contents] of archive) {
    zip.file(name, contents, { unixPermissions: executable.has(name) ? 0o100700 : 0o100600 });
  }
  zip.file("manifest.json", JSON.stringify({
    schema: "veloom-backup-v2", createdAt: new Date().toISOString(), sanitized: true,
    files: [...archive.keys()], fileCount: archive.size, omitted,
  }, null, 2));
  const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", platform: "UNIX" });
  return { buffer, fileCount: archive.size, omittedCount: omitted.length };
}

function rewriteInboxEvidence(
  snapshot: NonNullable<ReturnType<typeof exportDatabase>>,
  scope: string,
  archive: Archive,
  assetMap?: Map<string, string>,
  omitted?: string[]
): void {
  for (const row of snapshot.tables.loom_evidence ?? []) {
    if (row.source_kind !== "quick_inbox" || typeof row.metadata_json !== "string") continue;
    const metadata = JSON.parse(row.metadata_json);
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) continue;
    if (assetMap) {
      requireSnapshotImages(metadata, scope, archive);
      row.metadata_json = JSON.stringify(portableInboxMetadata(metadata, scope, String(row.excerpt ?? ""), undefined, assetMap));
    } else {
      const normalized = portableInboxMetadata(metadata, scope, String(row.excerpt ?? ""), archive, undefined, omitted);
      const sanitized = omitted ? sanitizeExportInboxImages(normalized, scope, archive, omitted) : normalized;
      row.metadata_json = JSON.stringify(sanitized);
    }
  }
}

async function readArchive(buffer: Buffer): Promise<{ archive: Archive; executable: Set<string> }> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  } catch (cause) {
    throw new Error("备份 ZIP 已损坏或不完整，请重新选择文件", { cause });
  }
  const manifestEntry = zip.file("manifest.json");
  if (!manifestEntry || manifestEntry.unsafeOriginalName !== "manifest.json") throw new Error("缺少有效的 manifest.json");
  const manifest = JSON.parse(await manifestEntry.async("string"));
  const legacy = manifest?.schema === "veloom-backup-v1";
  if (!legacy && manifest?.schema !== "veloom-backup-v2") throw new Error("不支持的备份格式版本");
  const names: unknown = legacy
    ? Object.values(zip.files).filter((item) => !item.dir && item.name === item.unsafeOriginalName && allowedName(item.name, true)).map((item) => item.name)
    : manifest.files;
  if (!Array.isArray(names) || (!legacy && manifest.fileCount !== names.length)) throw new Error("备份文件清单不完整");
  const archive: Archive = new Map();
  const normalized = new Set<string>();
  const executable = new Set<string>();
  for (const name of names) {
    if (typeof name !== "string" || !allowedName(name, legacy)) throw new Error("清单包含不可恢复的目标");
    const identity = name.normalize("NFC").toLowerCase();
    if (normalized.has(identity)) throw new Error("清单包含重名文件");
    normalized.add(identity);
    const item = zip.file(name);
    if (!item || item.unsafeOriginalName !== name) throw new Error(`清单中的文件缺失或路径无效：${name}`);
    if (typeof item.unixPermissions === "number" && (item.unixPermissions & 0o170000) === 0o120000) {
      throw new Error(`备份文件包含符号链接：${name}`);
    }
    if (name.startsWith("config/skills/") && typeof item.unixPermissions === "number" && (item.unixPermissions & 0o111)) executable.add(name);
    archive.set(name, await item.async("nodebuffer"));
  }
  for (const name of archive.keys()) {
    const [root, dir, kind] = name.split("/");
    if (root === "looms" && kind !== "records.json" && !archive.has(`looms/${dir}/records.json`)) {
      throw new Error("脉络备份缺少对应的数据库记录");
    }
  }
  return { archive, executable };
}

interface RestoreResult { ok: boolean; restoredFiles: number; error?: string }
type ApplyRestore = () => Promise<RestoreResult>;

export async function restoreSanitizedBackupBuffer(
  params: Locations & { zipBuffer: Buffer },
  withRuntimePaused: (apply: ApplyRestore) => Promise<RestoreResult> = (apply) => apply()
): Promise<RestoreResult> {
  try {
    const { archive, executable } = await readArchive(params.zipBuffer);
    const snapshots = readBackupDatabases(archive);
    const inbox = readInboxArchive(archive);
    for (const { directory, snapshot } of snapshots) {
      if (directory) rewriteInboxEvidence(snapshot, directory, archive, inbox.assetMap);
    }
    for (const [name, contents] of archive) {
      if (name.startsWith("config/") && backupConfigFiles.has(name.slice(7))) {
        restoreConfig(name.slice(7), contents);
      }
    }
    return await withRuntimePaused(() => withInboxLock(params.dataDir, () =>
      restoreLockedBackup(params, archive, executable, snapshots, inbox)));
  } catch (error) {
    return { ok: false, restoredFiles: 0, error: `恢复失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

function restoreLockedBackup(
  params: Locations, archive: Archive, executable: Set<string>,
  snapshots: ReturnType<typeof readBackupDatabases>, inbox: ReturnType<typeof readInboxArchive>
) {
  const roots = backupRoots(params.dataDir, params.configDir);
  const { changes } = planInboxMerge(roots.data, archive, inbox);
  for (const [name, contents] of archive) {
    if (name === "state/workspace.json" || inboxArchiveName(name)) continue;
    if (/^looms\/[^/]+\/records\.json$/.test(name)) continue;
    const config = name.startsWith("config/");
    const root = config ? roots.config : roots.data;
    const rel = config ? name.slice(7) : name;
    const dest = resolveUnder(root, rel);
    let restored = contents;
    if (config && backupConfigFiles.has(rel)) {
      const vault = rel === "mcp.json" ? readOptional(resolveUnder(root, "mcp-tokens.json")) : undefined;
      const configFile = restoreConfig(rel, contents, readOptional(dest), vault);
      restored = configFile.contents;
      if (configFile.damagedOriginal) {
        changes.push({ root, rel: `${rel}.damaged-${randomUUID()}`, contents: configFile.damagedOriginal,
          executable: false, createOnly: true });
      }
    } else if (config) {
      const local = readOptional(dest);
      restored = sanitizeSkill(basename(dest), contents);
      if (local && sanitizeSkill(basename(dest), local).equals(restored)) restored = local;
    }
    changes.push({ root, rel, contents: restored, executable: executable.has(name) });
  }
  const files = new BackupFileTransaction();
  const databases = new BackupDatabaseTransaction(files);
  let committed = false;
  let rolledBack = false;
  try {
    files.stage(changes);
    databases.prepare(roots.data, snapshots);
    files.publish();
    databases.commit();
    committed = true;
  } finally {
    try {
      if (!committed) files.rollback();
      rolledBack = true;
    } finally {
      databases.close(!committed);
      // Preserve originals in staging if the underlying filesystem also refused rollback.
      if (committed || rolledBack) files.cleanup(!committed);
    }
  }
  return { ok: true, restoredFiles: archive.size };
}
