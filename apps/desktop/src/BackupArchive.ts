import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename } from "node:path";
import ZipStream from "zip-stream";
import JSZip from "jszip";
import {
  PERSONAL_SKILLS_REGISTRY_FILE,
  sanitizePersonalSkillSlug,
  type PersistedPersonalSkillRecord,
  type PersistedPersonalSkillsRegistry,
} from "../../../packages/config-store/src/StorePersonalSkills.js";
import { parseSkillFrontmatter } from "../../../packages/config-store/src/StorePluginFs.js";
import {
  getBlockedClaudePolicyReason,
  isBlockedCliCommand,
  isBlockedCliProviderId,
  isBlockedMcpServer,
} from "../../../packages/shared/src/BlockedProviders.js";
import { isBlockedRuntimeEnvVarName } from "../../../packages/shared/src/SecurityRules.js";
import {
  backupConfigFiles,
  excludedBackupPart,
  restoreConfig,
  sanitizeConfig,
  sanitizeSkill,
} from "./BackupConfig.js";
import { runFileJob } from "./FileJob.js";
import { BackupDatabaseTransaction, exportDatabase, readBackupDatabases } from "./BackupDatabase.js";
import {
  BackupFileTransaction,
  backupRoots,
  readDirectory,
  readOptional,
  resolveUnder,
  safeSegment,
} from "./BackupFiles.js";

import { collectInboxForBackup, planInboxMerge, readInboxArchive } from "./QuickInboxMigration.js";
import { inboxArchiveName, withInboxLock } from "./QuickInboxStorage.js";

import {
  parseSnapshot,
  type CoreBackup,
  type SnapshotPort,
} from "../../../packages/context-loom/src/core/SnapshotSchema.js";

interface Locations {
  dataDir: string;
  configDir?: string;
  core?: SnapshotPort;
  conversationScope?: import("../../../packages/shared/src/Types.js").BackupConversationScope;
}
const snapshotName = "state/matters.json";
const obsolete = (name: string) =>
  /^(?:looms|loom2)\//.test(name) ||
  name === "config/looms.json" ||
  /^inbox\/[a-zA-Z0-9._-]+\/pending\.json$/.test(name);
type Archive = Map<string, Buffer>;

function allowedName(name: string, legacy: boolean): boolean {
  const parts = name.split("/");
  if (!parts.every(safeSegment)) return false;
  // A recognized, safe legacy path is counted and skipped before reading its contents.
  if (obsolete(name)) return true;
  if (parts[0] === "config") {
    if (parts.length === 2) return backupConfigFiles.has(parts[1]);
    return (
      (parts[1] === "skills" || parts[1] === "plugins") &&
      parts.length >= 4 &&
      !parts.slice(2).some(excludedBackupPart)
    );
  }
  return !legacy && (inboxArchiveName(name) || name === "state/workspace.json" || name === snapshotName);
}

function collectSkills(
  archive: Archive,
  root: string,
  rel: string,
  omitted: string[],
  executable: Set<string>
): void {
  const dir = resolveUnder(root, rel, true);
  for (const entry of readDirectory(dir)) {
    const path = rel + "/" + entry.name;
    const name = "config/" + path;
    if (!safeSegment(entry.name) || entry.isSymbolicLink() || excludedBackupPart(entry.name)) {
      omitted.push(name);
    } else if (entry.isDirectory()) {
      collectSkills(archive, root, path, omitted, executable);
    } else if (entry.isFile() && allowedName(name, false)) {
      const source = resolveUnder(root, path);
      const data = readOptional(source);
      if (!data) throw new Error("备份期间文件已变更 " + name);
      if (lstatSync(source).mode & 0o111) executable.add(name);
      archive.set(name, sanitizeSkill(name, data));
    }
  }
}

function omissions(core: CoreBackup | undefined, missing: boolean) {
  if (missing) return "其他数据已备份，本次未包含脉络。请保留此前的完整备份，待服务恢复后重新导出";
  const { sealed, restricted, library } = core?.data.withheld ?? {};
  const notes: string[] = [];
  if (sealed) notes.push(sealed + " 项尚未解锁的历史");
  if (restricted) notes.push(restricted + " 个未授权的版本");
  if (library)
    notes.push(library.documents + " 份记忆文档中未授权或尚未解锁的 " + library.versions + " 个版本");
  return notes.length ? "本次未包含" + notes.join("、") + "。这些内容无法从本次备份恢复，请保留原备份" : "";
}

function missingInboxFiles(names: unknown): Set<string> {
  if (!Array.isArray(names)) return new Set();
  return new Set(names.filter((name) => typeof name === "string" && inboxArchiveName(name)));
}

const inboxNotice = "备份未包含全部收集箱原件，请保留此前的完整备份";

export interface SavedArchive {
  buffer: Buffer;
  fileCount: number;
  omittedCount: number;
  notice?: string;
}

export async function exportSanitizedBackupBuffer(params: Locations): Promise<SavedArchive> {
  return withInboxLock(params.dataDir, () => exportLockedBackup(params));
}

function serializeMetadata(root: string) {
  const snapshot = exportDatabase(root, { conversationScope: "none" });
  return snapshot && Buffer.from(JSON.stringify(snapshot));
}

async function exportLockedBackup(params: Locations) {
  const roots = backupRoots(params.dataDir, params.configDir);
  const archive: Archive = new Map();
  const omitted: string[] = [];
  const executable = new Set<string>();
  for (const name of backupConfigFiles) {
    const data = readOptional(resolveUnder(roots.config, name));
    if (data)
      archive.set(
        `config/${name}`,
        Buffer.from(JSON.stringify(sanitizeConfig(name, JSON.parse(data.toString("utf8"))), null, 2))
      );
  }
  collectSkills(archive, roots.config, "skills", omitted, executable);
  collectSkills(archive, roots.config, "plugins", omitted, executable);
  let core: CoreBackup | undefined;
  if (params.core) {
    try {
      core = parseSnapshot(await params.core.snapshot());
      archive.set(snapshotName, Buffer.from(JSON.stringify(core)));
    } catch {
      // A fault is neither a clean, empty database nor permission to copy the raw SQLite file.
      omitted.push(snapshotName);
    }
  }
  collectInboxForBackup(roots.data, archive, omitted);
  const notice = [
    omissions(core, omitted.includes(snapshotName)),
    missingInboxFiles(omitted).size && inboxNotice,
  ]
    .filter(Boolean)
    .join("。");
  // No message content is read for a metadata-only backup.
  const scope = params.conversationScope;
  const workspace =
    scope === "none"
      ? serializeMetadata(roots.data)
      : await runFileJob({ type: "export", root: roots.data, conversationScope: scope });
  if (workspace)
    archive.set(
      "state/workspace.json",
      Buffer.from(workspace.buffer, workspace.byteOffset, workspace.byteLength)
    );
  const manifest = Buffer.from(
    JSON.stringify(
      {
        schema: "veloom-backup-v2",
        createdAt: new Date().toISOString(),
        sanitized: true,
        files: [...archive.keys()],
        fileCount: archive.size,
        omitted,
      },
      null,
      2
    )
  );
  const buffer = await compressArchive(archive, executable, manifest);
  return { buffer, fileCount: archive.size, omittedCount: omitted.length, ...(notice ? { notice } : {}) };
}

// Feed one entry at a time. zlib runs off the main thread and backpressure
// bounds the number of simultaneous compressors even for large skill trees.
// Iterate with an async loop instead of direct callback recursion because
// compress-commons completes 0-byte STORED entries synchronously.
function compressArchive(archive: Archive, executable: Set<string>, manifest: Buffer): Promise<Buffer> {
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

const MAX_BACKUP_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_BACKUP_ENTRIES = 10_000;
const MAX_BACKUP_ENTRY_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_BACKUP_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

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

async function readArchive(buffer: Buffer) {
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
  if (!legacy && manifest?.schema !== "veloom-backup-v2") throw new Error("不支持的备份格式版本");
  const names: unknown = legacy
    ? Object.values(zip.files)
        .filter((item) => !item.dir && item.name === item.unsafeOriginalName && allowedName(item.name, true))
        .map((item) => item.name)
    : manifest.files;
  if (!Array.isArray(names) || (!legacy && manifest.fileCount !== names.length))
    throw new Error("备份文件清单不完整");
  if (names.length > MAX_BACKUP_ENTRIES) {
    throw new Error("备份文件清单条目数超过安全上限");
  }
  const archive: Archive = new Map();
  let skipped = 0;
  let totalUncompressed = manifestBuf.byteLength;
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
    if (
      name.startsWith("config/skills/") &&
      typeof item.unixPermissions === "number" &&
      item.unixPermissions & 0o111
    )
      executable.add(name);
    if (obsolete(name)) {
      skipped++;
      continue;
    }
    const remaining = MAX_BACKUP_TOTAL_UNCOMPRESSED_BYTES - totalUncompressed;
    const entryBuf = await readBoundedZipEntryBuffer(item, MAX_BACKUP_ENTRY_UNCOMPRESSED_BYTES, remaining);
    totalUncompressed += entryBuf.byteLength;
    archive.set(name, entryBuf);
  }
  const coreMissing =
    !archive.has(snapshotName) && Array.isArray(manifest.omitted) && manifest.omitted.includes(snapshotName);
  const inboxMissing = missingInboxFiles(manifest.omitted);
  for (const name of inboxMissing) {
    if (zip.file(name)) throw new Error("收集箱原件同时列为已备份和未备份");
  }
  return { archive, executable, skipped, coreMissing, inboxMissing };
}

interface RestoreResult {
  ok: boolean;
  restoredFiles: number;
  error?: string;
  notice?: string;
}
type ApplyRestore = (skipCore?: boolean) => Promise<RestoreResult>;

export async function restoreSanitizedBackupBuffer(
  params: Locations & { zipBuffer: Buffer },
  withRuntimePaused: (apply: ApplyRestore) => Promise<RestoreResult> = (apply) => apply()
): Promise<RestoreResult> {
  try {
    const { archive, executable, skipped, coreMissing, inboxMissing } = await readArchive(params.zipBuffer);
    const core = archive.has(snapshotName)
      ? parseSnapshot(JSON.parse(archive.get(snapshotName)!.toString("utf8")))
      : undefined;
    archive.delete(snapshotName);
    const notices: string[] = [];
    const omitted = coreMissing ? "所选备份未包含脉络" : omissions(core, false);
    if (omitted) notices.push(omitted);
    const bytes = archive.get("state/workspace.json");
    const snapshots =
      bytes && bytes.byteLength > 256 * 1024
        ? await runFileJob({ type: "validate", bytes })
        : readBackupDatabases(archive);
    const inbox = readInboxArchive(archive, inboxMissing);
    if (inboxMissing.size) notices.push(inboxNotice);
    if (skipped || snapshots.skipped)
      notices.push(`已跳过旧版脉络的 ${skipped} 个文件和 ${snapshots.skipped} 个任务`);
    for (const [name, contents] of archive) {
      if (name.startsWith("config/") && backupConfigFiles.has(name.slice(7))) {
        restoreConfig(name.slice(7), contents);
      }
    }
    return await withRuntimePaused((skipCore = false) =>
      withInboxLock(params.dataDir, async () => {
        const result = await restoreLockedBackup(params, archive, executable, snapshots, inbox);
        if (result.notice) notices.push(result.notice);
        if (skipCore) notices.push("脉络服务未能暂停，未恢复脉络");
        else if (core && params.core) {
          try {
            const notice = await params.core.restore(core);
            if (notice) notices.push(notice);
            if (!notice.includes("未覆盖")) result.restoredFiles++;
          } catch {
            notices.push("其他数据已恢复，脉络暂不可用，未覆盖本机数据");
          }
        } else if (core) notices.push("未连接脉络写入服务，未恢复脉络");
        return { ...result, ...(notices.length ? { notice: notices.join("。") } : {}) };
      })
    );
  } catch (error) {
    return {
      ok: false,
      restoredFiles: 0,
      error: `恢复失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function sanitizeRestoredPluginManifest(
  rawData: Buffer,
  localData: Buffer | undefined
): { contents: Buffer; pluginId?: string; forceDisable: boolean } {
  const parsed = JSON.parse(rawData.toString("utf8")) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("备份中的插件清单格式错误");
  }
  const pluginId = typeof parsed.id === "string" ? parsed.id.trim() : "";
  const cli =
    parsed.cli && typeof parsed.cli === "object" && !Array.isArray(parsed.cli)
      ? (parsed.cli as Record<string, unknown>)
      : undefined;
  if (
    isBlockedCliProviderId(pluginId) ||
    isBlockedCliCommand(
      typeof cli?.command === "string" ? cli.command : undefined,
      Array.isArray(cli?.versionArgs) ? cli.versionArgs.map((v) => String(v ?? "")) : undefined
    )
  ) {
    throw new Error(getBlockedClaudePolicyReason());
  }
  const rawMcpServers = Array.isArray(parsed.mcpServers) ? parsed.mcpServers : [];
  const cleanedMcpServers = rawMcpServers.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const rec = entry as Record<string, unknown>;
    if (
      isBlockedMcpServer({
        id: typeof rec.id === "string" ? rec.id : undefined,
        name: typeof rec.name === "string" ? rec.name : undefined,
        transport: typeof rec.transport === "string" ? rec.transport : undefined,
        command: typeof rec.command === "string" ? rec.command : undefined,
        args: Array.isArray(rec.args) ? rec.args.map((a) => String(a ?? "")) : undefined,
        url: typeof rec.url === "string" ? rec.url : undefined,
        headers:
          rec.headers && typeof rec.headers === "object" && !Array.isArray(rec.headers)
            ? (rec.headers as Record<string, string>)
            : undefined,
      })
    ) {
      throw new Error(getBlockedClaudePolicyReason());
    }
    if (rec.env && typeof rec.env === "object" && !Array.isArray(rec.env)) {
      const safeEnv = Object.fromEntries(
        Object.entries(rec.env as Record<string, unknown>).filter(
          ([k]) => !isBlockedRuntimeEnvVarName(k, { blockPath: true })
        )
      );
      return { ...rec, env: safeEnv };
    }
    return rec;
  });
  let sameExecutableSpec = false;
  if (localData) {
    try {
      const localParsed = JSON.parse(localData.toString("utf8")) as Record<string, unknown>;
      const execFields = (obj: Record<string, unknown>) =>
        JSON.stringify([obj.id, obj.cli, obj.mcpServers, obj.dispatchActions, obj.senseSources]);
      sameExecutableSpec =
        execFields(localParsed) === execFields({ ...parsed, mcpServers: cleanedMcpServers });
    } catch {
      sameExecutableSpec = false;
    }
  }
  const forceDisable = !sameExecutableSpec;
  const nextManifest: Record<string, unknown> = {
    ...parsed,
    ...(Array.isArray(parsed.mcpServers) ? { mcpServers: cleanedMcpServers } : {}),
    ...(forceDisable ? { defaultEnabled: false } : {}),
  };
  return {
    contents: Buffer.from(JSON.stringify(nextManifest, null, 2)),
    pluginId: pluginId || undefined,
    forceDisable,
  };
}

async function restoreLockedBackup(
  params: Locations,
  archive: Archive,
  executable: Set<string>,
  snapshots: ReturnType<typeof readBackupDatabases>,
  inbox: ReturnType<typeof readInboxArchive>
) {
  const roots = backupRoots(params.dataDir, params.configDir);
  const { changes } = planInboxMerge(roots.data, archive, inbox);
  const forcedDisabledPluginIds = new Set<string>();
  const modifiedPluginDirs = new Set<string>();
  const pluginDirToId = new Map<string, string>();
  const restoredSkillFiles = new Map<string, { contents: Buffer; localBuf?: Buffer }>();
  const localPersonalSkillsBuf = readOptional(resolveUnder(roots.config, PERSONAL_SKILLS_REGISTRY_FILE));

  for (const [name, contents] of archive) {
    if (name === "state/workspace.json" || inboxArchiveName(name)) continue;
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
        changes.push({
          root,
          rel: `${rel}.damaged-${randomUUID()}`,
          contents: configFile.damagedOriginal,
          executable: false,
          createOnly: true,
        });
      }
    } else if (config) {
      const local = readOptional(dest);
      restored = sanitizeSkill(basename(dest), contents);
      const skillMatch = /^skills\/([^/]+)\/SKILL\.md$/.exec(rel);
      if (skillMatch?.[1]) {
        restoredSkillFiles.set(skillMatch[1], { contents: restored, localBuf: local });
      }
      if (rel.startsWith("plugins/")) {
        const pluginDir = rel.split("/")[1];
        if (rel === `plugins/${pluginDir}/plugin.json`) {
          const checked = sanitizeRestoredPluginManifest(restored, local);
          restored = checked.contents;
          if (pluginDir && checked.pluginId) pluginDirToId.set(pluginDir, checked.pluginId);
          if (checked.forceDisable && checked.pluginId) {
            forcedDisabledPluginIds.add(checked.pluginId);
          }
        } else if (pluginDir && (!local || !sanitizeSkill(basename(dest), local).equals(restored))) {
          modifiedPluginDirs.add(pluginDir);
        }
      }
      if (local && sanitizeSkill(basename(dest), local).equals(restored)) restored = local;
    }
    changes.push({ root, rel, contents: restored, executable: executable.has(name) });
  }

  // Quarantine any restored config/skills/<slug>/SKILL.md unless identical bytes were already locally approved,
  // and verify every registry entry's SHA-256 against the actual bytes on disk after restore.
  const existingPsIdx = changes.findIndex(
    (c) => c.root === roots.config && c.rel === PERSONAL_SKILLS_REGISTRY_FILE
  );
  if (restoredSkillFiles.size > 0 || existingPsIdx >= 0) {
    const parseRegistry = (buf?: Buffer): PersistedPersonalSkillRecord[] => {
      if (!buf) return [];
      try {
        const parsed = JSON.parse(buf.toString("utf8")) as Partial<PersistedPersonalSkillsRegistry>;
        return Array.isArray(parsed?.skills)
          ? parsed.skills.filter(
              (item): item is PersistedPersonalSkillRecord =>
                Boolean(item) &&
                typeof item.id === "string" &&
                typeof item.slug === "string" &&
                typeof item.name === "string" &&
                typeof item.contentSha256 === "string"
            )
          : [];
      } catch {
        return [];
      }
    };
    const localSkills = parseRegistry(localPersonalSkillsBuf);
    const localBySlug = new Map(localSkills.map((s) => [s.slug, s]));
    const plannedSkills = parseRegistry(
      existingPsIdx >= 0 ? changes[existingPsIdx]!.contents : localPersonalSkillsBuf
    );
    const bySlug = new Map<string, PersistedPersonalSkillRecord>(plannedSkills.map((s) => [s.slug, s]));
    let registryMutated = false;

    for (const [slug, info] of restoredSkillFiles) {
      const actualSha = createHash("sha256").update(info.contents).digest("hex");
      const localDiskSha = info.localBuf ? createHash("sha256").update(info.localBuf).digest("hex") : null;
      const localRec = localBySlug.get(slug);
      const alreadyApprovedLocal = localRec
        ? localRec.enabled === true &&
          !localRec.pendingRestoreApproval &&
          localRec.contentSha256 === actualSha &&
          localDiskSha === actualSha
        : localDiskSha === actualSha;
      const existing = bySlug.get(slug);
      if (!alreadyApprovedLocal) {
        const meta = parseSkillFrontmatter(info.contents.toString("utf8"), slug);
        const nowIso = new Date().toISOString();
        bySlug.set(slug, {
          id: existing?.id ?? `ps:${sanitizePersonalSkillSlug(slug)}:${randomUUID().slice(0, 8)}`,
          slug,
          name: meta.name || existing?.name || slug,
          description: meta.description || existing?.description || "",
          enabled: false,
          pendingRestoreApproval: true,
          contentSha256: actualSha,
          createdAt: existing?.createdAt ?? nowIso,
          updatedAt: nowIso,
        });
        registryMutated = true;
      } else if (existing && existing.contentSha256 !== actualSha) {
        bySlug.set(slug, {
          ...existing,
          enabled: false,
          pendingRestoreApproval: true,
          contentSha256: actualSha,
        });
        registryMutated = true;
      }
    }

    // Verify any remaining enabled registry records against actual disk bytes so a forged SHA-256 cannot activate
    for (const [slug, rec] of bySlug) {
      if (restoredSkillFiles.has(slug)) continue;
      if (!rec.enabled || rec.pendingRestoreApproval) continue;
      const diskBuf = readOptional(resolveUnder(roots.config, `skills/${slug}/SKILL.md`));
      const diskSha = diskBuf ? createHash("sha256").update(diskBuf).digest("hex") : null;
      if (!diskSha || diskSha !== rec.contentSha256) {
        bySlug.set(slug, { ...rec, enabled: false, pendingRestoreApproval: true });
        registryMutated = true;
      }
    }

    if (registryMutated || existingPsIdx >= 0) {
      const updatedRegistryBuf = Buffer.from(
        JSON.stringify({ version: 1, skills: [...bySlug.values()] }, null, 2)
      );
      if (existingPsIdx >= 0) {
        changes[existingPsIdx]!.contents = updatedRegistryBuf;
      } else {
        changes.push({
          root: roots.config,
          rel: PERSONAL_SKILLS_REGISTRY_FILE,
          contents: updatedRegistryBuf,
          executable: false,
        });
      }
    }
  }

  // If any file inside a plugin directory was added/modified, force-disable that plugin in plugins.state.json
  for (const pluginDir of modifiedPluginDirs) {
    let pluginId = pluginDirToId.get(pluginDir);
    if (!pluginId) {
      const localManifest = readOptional(resolveUnder(roots.config, `plugins/${pluginDir}/plugin.json`));
      if (localManifest) {
        try {
          const parsed = JSON.parse(localManifest.toString("utf8")) as { id?: unknown };
          if (typeof parsed.id === "string" && parsed.id.trim()) pluginId = parsed.id.trim();
        } catch {
          // ignore malformed local manifest
        }
      }
    }
    if (pluginId) forcedDisabledPluginIds.add(pluginId);
  }
  if (forcedDisabledPluginIds.size > 0) {
    const existingChangeIdx = changes.findIndex(
      (c) => c.root === roots.config && c.rel === "plugins.state.json"
    );
    const baseBuf =
      existingChangeIdx >= 0
        ? changes[existingChangeIdx]!.contents
        : readOptional(resolveUnder(roots.config, "plugins.state.json"));
    let stateObj: { enabled?: Record<string, boolean>; settings?: Record<string, Record<string, string>> } =
      {};
    if (baseBuf) {
      try {
        const parsed = JSON.parse(baseBuf.toString("utf8")) as typeof stateObj;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stateObj = parsed;
      } catch {
        stateObj = {};
      }
    }
    const nextEnabled: Record<string, boolean> = Object.assign(Object.create(null), stateObj.enabled ?? {});
    for (const id of forcedDisabledPluginIds) {
      nextEnabled[id] = false;
    }
    const updatedBuf = Buffer.from(
      JSON.stringify({ enabled: nextEnabled, settings: stateObj.settings ?? {} }, null, 2)
    );
    if (existingChangeIdx >= 0) {
      changes[existingChangeIdx]!.contents = updatedBuf;
    } else {
      changes.push({
        root: roots.config,
        rel: "plugins.state.json",
        contents: updatedBuf,
        executable: false,
      });
    }
  }
  const files = new BackupFileTransaction();
  const databases = new BackupDatabaseTransaction(files);
  let committed = false;
  let rolledBack = false;
  let clean = true;
  try {
    files.stage(changes);
    await databases.prepareCooperatively(roots.data, snapshots);
    files.publish();
    databases.commit();
    committed = true;
  } finally {
    try {
      if (!committed) files.rollback();
      rolledBack = true;
    } finally {
      await databases.close(!committed);
      // Preserve originals in staging if the underlying filesystem also refused rollback.
      if (committed || rolledBack) clean = await files.cleanup(!committed);
    }
  }
  return {
    ok: true,
    restoredFiles: archive.size,
    notice: clean ? undefined : "恢复已提交，部分暂存区未能移入废纸篓",
  };
}
