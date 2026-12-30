import { snapshotEntry, planSnapshots } from "./BackupSnapshots.js";
import { hash } from "@veloom/context-loom/core/Contracts";
import { redactJsonField } from "./BackupProjectScope.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { basename } from "node:path";
import type { SecretCodec } from "@veloom/config-store/StoreHelpers.js";
import {
  PERSONAL_SKILLS_REGISTRY_FILE,
  sanitizePersonalSkillSlug,
  type PersistedPersonalSkillRecord,
  type PersistedPersonalSkillsRegistry,
} from "@veloom/config-store/StorePersonalSkills.js";
import { parseSkillFrontmatter } from "@veloom/config-store/StorePluginFs.js";
import {
  getBlockedClaudePolicyReason,
  isBlockedCliCommand,
  isBlockedCliProviderId,
  isBlockedMcpServer,
} from "@veloom/shared/BlockedProviders.js";
import type { BackupScope, RestoredProjectSummary } from "@veloom/shared/CoreTypes.js";
import { isBlockedRuntimeEnvVarName } from "@veloom/shared/SecurityRules.js";
import {
  backupConfigFiles,
  excludedBackupPart,
  restoreConfig,
  sanitizeConfig,
  sanitizeSkill,
} from "./BackupConfig.js";
import {
  decryptBackupBuffer,
  encryptBackupBuffer,
  inspectEncryptedBackupHeader,
  isEncryptedBackupBuffer,
} from "./BackupCrypto.js";
import {
  ENCRYPTED_EXTRA_CONFIG_FILES,
  collectMissingCredentialHints,
  exportEncryptedConfig,
  restoreEncryptedConfig,
} from "./BackupEncryptedConfig.js";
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
import {
  PROJECT_STATE_ENTRY_NAME,
  SNAPSHOT_ENTRY_NAME,
  type BackupArchiveMap,
  allowedBackupEntryName,
  compressBackupArchive,
  splitBackupState,
  checkArchiveLength,
  missingInboxFiles,
  readBackupArchiveZip,
} from "./BackupZipIo.js";

import { collectInboxForBackup, planInboxMerge, readInboxArchive } from "./QuickInboxMigration.js";
import { inboxArchiveName, withInboxLock } from "./QuickInboxStorage.js";

import {
  parseSnapshot,
  type CoreBackup,
  type SnapshotPort,
} from "@veloom/context-loom/core/SnapshotSchema.js";

export { inspectBackupBuffer } from "./BackupInspect.js";

interface Locations {
  dataDir: string;
  configDir?: string;
  core?: SnapshotPort;
  conversationScope?: import("../../../packages/shared/src/Types.js").BackupConversationScope;
  encrypted?: boolean;
  passphrase?: string;
  secretCodec?: SecretCodec;
  scope?: BackupScope;
  projectId?: string;
  targetProjectPath?: string;
}
const snapshotName = SNAPSHOT_ENTRY_NAME;
const projectStateName = PROJECT_STATE_ENTRY_NAME;
type Archive = BackupArchiveMap;

function collectSkills(
  archive: Archive,
  root: string,
  rel: string,
  omitted: string[],
  executable: Set<string>,
  rawForEncrypted = false
): void {
  const dir = resolveUnder(root, rel, true);
  for (const entry of readDirectory(dir)) {
    const path = rel + "/" + entry.name;
    const name = "config/" + path;
    if (!safeSegment(entry.name) || entry.isSymbolicLink() || excludedBackupPart(entry.name)) {
      omitted.push(name);
    } else if (entry.isDirectory()) {
      collectSkills(archive, root, path, omitted, executable, rawForEncrypted);
    } else if (entry.isFile() && allowedBackupEntryName(name, false, rawForEncrypted, false)) {
      const source = resolveUnder(root, path);
      const data = readOptional(source);
      if (!data) throw new Error("备份期间文件已变更 " + name);
      if (lstatSync(source).mode & 0o111) executable.add(name);
      archive.set(name, rawForEncrypted ? data : sanitizeSkill(name, data));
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

const inboxNotice = "备份未包含全部收集箱原件，请保留此前的完整备份";

export interface SavedArchive {
  buffer: Buffer;
  fileCount: number;
  omittedCount: number;
  notice?: string;
  encrypted?: boolean;
  scope?: BackupScope;
  projectName?: string;
}

export async function exportSanitizedBackupBuffer(params: Locations): Promise<SavedArchive> {
  return withInboxLock(params.dataDir, () => exportLockedBackup(params));
}

export const exportBackupBuffer = exportSanitizedBackupBuffer;

function serializeMetadata(root: string, unredacted = false) {
  const snapshot = exportDatabase(root, { conversationScope: "none", unredacted });
  return snapshot && Buffer.from(JSON.stringify(snapshot));
}

async function exportLockedBackup(params: Locations): Promise<SavedArchive> {
  const roots = backupRoots(params.dataDir, params.configDir);
  const encrypted = Boolean(params.encrypted);
  if (encrypted && !params.passphrase) {
    throw new Error("导出加密备份必须提供口令");
  }
  const archive: Archive = new Map();
  const omitted: string[] = [];
  const executable = new Set<string>();
  const createdAt = new Date().toISOString();

  const snapshotNotice = "部分文件回退快照缺失或无法脱敏，相关版本可能无法回退。完整原件请使用加密备份";
  function includeSnapshots(result: { blobs: Map<string, Uint8Array>; omitted: string[] }) {
    for (const [name, value] of result.blobs)
      archive.set(name, Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    omitted.push(...result.omitted);
  }
  if (params.scope === "project") {
    const projectId = params.projectId?.trim();
    if (!projectId) throw new Error("单项目备份缺少项目标识");
    const projectBytes = await runFileJob({
      type: "export",
      root: roots.data,
      conversationScope: params.conversationScope ?? "all",
      unredacted: encrypted,
      projectId,
    });
    if (!projectBytes) throw new Error("未找到工作区数据库，无法导出项目备份");
    includeSnapshots(projectBytes);
    const { meta, bytes } = projectBytes;
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    archive.set(projectStateName, buf);
    splitBackupState(archive);
    const manifest = Buffer.from(
      JSON.stringify(
        {
          schema: "veloom-project-backup-v1",
          scope: "project",
          createdAt,
          sanitized: !encrypted,
          projectId: meta.projectId ?? projectId,
          projectName: meta.projectName,
          projectPath: meta.projectPath,
          files: [...archive.keys()],
          fileCount: archive.size,
          omitted,
        },
        null,
        2
      )
    );
    let buffer = await compressBackupArchive(archive, executable, manifest);
    if (encrypted) {
      buffer = await encryptBackupBuffer(buffer, params.passphrase!, {
        scope: "project",
        projectId: meta.projectId ?? projectId,
        projectName: meta.projectName,
        projectPath: meta.projectPath,
        createdAt,
      });
    }
    checkArchiveLength(buffer);
    return {
      buffer,
      fileCount: archive.size,
      omittedCount: omitted.length,
      ...(omitted.length ? { notice: snapshotNotice } : {}),
      encrypted,
      scope: "project",
      projectName: meta.projectName,
    };
  }

  const configNames = encrypted
    ? [...backupConfigFiles, ...ENCRYPTED_EXTRA_CONFIG_FILES]
    : [...backupConfigFiles];
  for (const name of configNames) {
    const data = readOptional(resolveUnder(roots.config, name));
    if (!data) continue;
    const parsed: unknown = JSON.parse(data.toString("utf8"));
    const serialized = encrypted
      ? exportEncryptedConfig(name, parsed, params.secretCodec)
      : sanitizeConfig(name, parsed);
    archive.set(`config/${name}`, Buffer.from(JSON.stringify(serialized, null, 2)));
  }
  collectSkills(archive, roots.config, "skills", omitted, executable, encrypted);
  collectSkills(archive, roots.config, "plugins", omitted, executable, encrypted);
  let core: CoreBackup | undefined;
  if (params.core) {
    try {
      core = parseSnapshot(await params.core.snapshot());
      const lite = core.data.lite;
      const history = lite?.data as Record<string, unknown> | undefined;
      if (!encrypted && lite && history && Array.isArray(history.surface_states)) {
        if (lite.digest !== hash(history)) throw Error("面板历史校验失败");
        for (const panel of history.surface_states) redactJsonField(panel, "changes");
        lite.digest = hash(history);
        core = { data: core.data, digest: hash(core.data) };
      }
      archive.set(snapshotName, Buffer.from(JSON.stringify(core)));
    } catch {
      // A fault is neither a clean, empty database nor permission to copy the raw SQLite file.
      omitted.push(snapshotName);
    }
  }
  collectInboxForBackup(roots.data, archive, omitted);
  let notice = [
    omissions(core, omitted.includes(snapshotName)),
    missingInboxFiles(omitted).size && inboxNotice,
  ]
    .filter(Boolean)
    .join("。");
  // No message content is read for a metadata-only backup.
  const scope = params.conversationScope;
  const workspace =
    scope === "none"
      ? serializeMetadata(roots.data, encrypted)
      : await runFileJob({
          type: "export",
          root: roots.data,
          conversationScope: scope ?? (encrypted ? "all" : undefined),
          unredacted: encrypted,
        });
  if (workspace && "blobs" in workspace) {
    includeSnapshots(workspace);
    if (workspace.omitted.length) notice = [notice, snapshotNotice].filter(Boolean).join("。");
  }
  if (workspace) {
    const bytes = "bytes" in workspace ? workspace.bytes : workspace;
    archive.set("state/workspace.json", Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }
  splitBackupState(archive);
  const manifest = Buffer.from(
    JSON.stringify(
      {
        schema: "veloom-backup-v3",
        scope: "global",
        createdAt,
        sanitized: !encrypted,
        files: [...archive.keys()],
        fileCount: archive.size,
        omitted,
      },
      null,
      2
    )
  );
  let buffer = await compressBackupArchive(archive, executable, manifest);
  if (encrypted) {
    buffer = await encryptBackupBuffer(buffer, params.passphrase!, {
      scope: "global",
      createdAt,
    });
  }
  checkArchiveLength(buffer);
  return {
    buffer,
    fileCount: archive.size,
    omittedCount: omitted.length,
    encrypted,
    scope: "global",
    ...(notice ? { notice } : {}),
  };
}

interface RestoreResult {
  ok: boolean;
  restoredFiles: number;
  error?: string;
  notice?: string;
  needsPassphrase?: boolean;
  scope?: BackupScope;
  encrypted?: boolean;
  restoredProjects?: RestoredProjectSummary[];
  missingCredentialHints?: string[];
}
type ApplyRestore = (skipCore?: boolean) => Promise<RestoreResult>;

export async function restoreSanitizedBackupBuffer(
  params: Locations & { zipBuffer: Buffer },
  withRuntimePaused: (apply: ApplyRestore) => Promise<RestoreResult> = (apply) => apply()
): Promise<RestoreResult> {
  try {
    let rawZipBuffer = params.zipBuffer;
    let trustedEncrypted = false;
    if (isEncryptedBackupBuffer(params.zipBuffer)) {
      const { header } = inspectEncryptedBackupHeader(params.zipBuffer);
      if (!params.passphrase) {
        return {
          ok: false,
          needsPassphrase: true,
          encrypted: true,
          scope: header.scope,
          restoredFiles: 0,
          error: "此备份已加密，请输入备份口令",
        };
      }
      const decrypted = await decryptBackupBuffer(params.zipBuffer, params.passphrase);
      rawZipBuffer = decrypted.zipBuffer;
      trustedEncrypted = true;
    }
    const { archive, executable, skipped, coreMissing, inboxMissing, isProjectArchive } =
      await readBackupArchiveZip(rawZipBuffer, trustedEncrypted);
    const core =
      !isProjectArchive && archive.has(snapshotName)
        ? parseSnapshot(JSON.parse(archive.get(snapshotName)!.toString("utf8")))
        : undefined;
    archive.delete(snapshotName);
    const notices: string[] = [];
    const omitted = coreMissing ? "所选备份未包含脉络" : omissions(core, false);
    if (omitted) notices.push(omitted);
    const dbEntryName = isProjectArchive ? projectStateName : "state/workspace.json";
    const bytes = archive.get(dbEntryName);
    const snapshots =
      bytes && bytes.byteLength > 256 * 1024
        ? await runFileJob({ type: "validate", bytes, entryName: dbEntryName })
        : readBackupDatabases(archive);
    const inbox = isProjectArchive
      ? readInboxArchive(new Map(), new Set())
      : readInboxArchive(archive, inboxMissing);
    if (inboxMissing.size) notices.push(inboxNotice);
    if (skipped || snapshots.skipped)
      notices.push(`已跳过旧版脉络的 ${skipped} 个文件和 ${snapshots.skipped} 个任务`);
    if (!isProjectArchive) {
      for (const [name, contents] of archive) {
        if (!name.startsWith("config/")) continue;
        const rel = name.slice(7);
        if (trustedEncrypted && (backupConfigFiles.has(rel) || ENCRYPTED_EXTRA_CONFIG_FILES.has(rel))) {
          restoreEncryptedConfig(rel, contents, params.secretCodec);
        } else if (backupConfigFiles.has(rel)) {
          restoreConfig(rel, contents);
        }
      }
    }
    return await withRuntimePaused((skipCore = false) =>
      withInboxLock(params.dataDir, async () => {
        const result = await restoreLockedBackup(
          params,
          archive,
          executable,
          snapshots,
          inbox,
          trustedEncrypted,
          isProjectArchive
        );
        if (result.notice) notices.push(result.notice);
        if (!isProjectArchive) {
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
        }
        return {
          ...result,
          encrypted: trustedEncrypted,
          scope: isProjectArchive ? "project" : "global",
          ...(notices.length ? { notice: notices.join("。") } : {}),
        };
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

export const restoreBackupBuffer = restoreSanitizedBackupBuffer;

function toStringArgArray(raw: unknown): string[] | undefined {
  return Array.isArray(raw) ? raw.map((v) => String(v ?? "")) : undefined;
}

function collectLocalPluginManifestIds(configRoot: string, relDir: string, out: Set<string>): void {
  const dir = resolveUnder(configRoot, relDir, true);
  for (const entry of readDirectory(dir)) {
    if (!safeSegment(entry.name) || entry.isSymbolicLink()) continue;
    const childRel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      collectLocalPluginManifestIds(configRoot, childRel, out);
    } else if (entry.isFile() && entry.name.toLowerCase() === "plugin.json") {
      const buf = readOptional(resolveUnder(configRoot, childRel));
      if (!buf) continue;
      try {
        const parsed = JSON.parse(buf.toString("utf8")) as { id?: unknown };
        if (typeof parsed.id === "string" && parsed.id.trim()) out.add(parsed.id.trim());
      } catch {
        // ignore malformed local manifest
      }
    }
  }
}

function sanitizeRestoredPluginManifest(
  rawData: Buffer,
  localData: Buffer | undefined,
  preserveDefaultEnabled = false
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
  const cliCommand = typeof cli?.command === "string" ? cli.command : undefined;
  const authProbe =
    cli?.authProbe && typeof cli.authProbe === "object" && !Array.isArray(cli.authProbe)
      ? (cli.authProbe as Record<string, unknown>)
      : undefined;
  const cliArgArrays: Array<string[] | undefined> = [
    toStringArgArray(cli?.versionArgs),
    toStringArgArray(cli?.loginArgs),
    toStringArgArray(authProbe?.statusArgs),
    toStringArgArray(authProbe?.profileListArgs),
    toStringArgArray(cli?.identityArgs),
  ];
  if (Array.isArray(parsed.dispatchActions)) {
    for (const action of parsed.dispatchActions) {
      if (action && typeof action === "object" && !Array.isArray(action)) {
        cliArgArrays.push(toStringArgArray((action as Record<string, unknown>).argsTemplate));
      }
    }
  }
  if (Array.isArray(parsed.senseSources)) {
    for (const source of parsed.senseSources) {
      if (source && typeof source === "object" && !Array.isArray(source)) {
        const rec = source as Record<string, unknown>;
        cliArgArrays.push(
          toStringArgArray(rec.argsTemplate),
          toStringArgArray(rec.detailArgsTemplate),
          toStringArgArray(rec.metadataArgsTemplate)
        );
      }
    }
  }
  if (
    isBlockedCliProviderId(pluginId) ||
    isBlockedCliCommand(cliCommand) ||
    (typeof cli?.loginCommand === "string" && isBlockedCliCommand(cli.loginCommand)) ||
    cliArgArrays.some(
      (args) =>
        args &&
        (isBlockedCliCommand(cliCommand, args) ||
          (args.length > 0 && isBlockedCliCommand(args[0], args.slice(1))))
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
  const forceDisable = !preserveDefaultEnabled && !sameExecutableSpec;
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
  inbox: ReturnType<typeof readInboxArchive>,
  trustedEncrypted: boolean,
  isProjectArchive: boolean
): Promise<RestoreResult> {
  const roots = backupRoots(params.dataDir, params.configDir);
  const { changes } = isProjectArchive
    ? { changes: [] as ReturnType<typeof planInboxMerge>["changes"] }
    : planInboxMerge(roots.data, archive, inbox);
  const missingSnapshots = planSnapshots(roots.data, snapshots.snapshot, archive, changes);
  const forcedDisabledPluginIds = new Set<string>();
  const modifiedPluginDirs = new Set<string>();
  const pluginDirToIds = new Map<string, Set<string>>();
  const restoredSkillFiles = new Map<string, { contents: Buffer; localBuf?: Buffer }>();
  const localPersonalSkillsBuf = readOptional(resolveUnder(roots.config, PERSONAL_SKILLS_REGISTRY_FILE));

  for (const [name, contents] of archive) {
    if (
      snapshotEntry.test(name) ||
      name === "state/workspace.json" ||
      name === projectStateName ||
      inboxArchiveName(name)
    )
      continue;
    const config = name.startsWith("config/");
    const root = config ? roots.config : roots.data;
    const rel = config ? name.slice(7) : name;
    let targetRel = rel;
    const dest = resolveUnder(root, rel);
    let restored = contents;
    if (config && trustedEncrypted && (backupConfigFiles.has(rel) || ENCRYPTED_EXTRA_CONFIG_FILES.has(rel))) {
      restored = restoreEncryptedConfig(rel, contents, params.secretCodec).contents;
    } else if (config && backupConfigFiles.has(rel)) {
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
      restored = trustedEncrypted ? contents : sanitizeSkill(basename(dest), contents);
      if (rel.startsWith("skills/") && basename(rel).toLowerCase() === "skill.md") {
        const skillMatch = /^skills\/([^/]+)\/skill\.md$/i.exec(rel);
        if (!skillMatch?.[1]) {
          if (!trustedEncrypted) {
            throw new Error(`备份包含不受支持的嵌套技能文件：${rel}`);
          }
        } else {
          const slug = skillMatch[1];
          const canonicalRel = `skills/${slug}/SKILL.md`;
          if (!trustedEncrypted && rel !== canonicalRel) {
            throw new Error(`备份包含非规范大小写技能文件：${rel}`);
          }
          targetRel = canonicalRel;
          if (!trustedEncrypted) {
            const canonicalLocal = readOptional(resolveUnder(root, canonicalRel));
            restoredSkillFiles.set(slug, { contents: restored, localBuf: canonicalLocal });
          }
        }
      }
      if (rel.startsWith("plugins/")) {
        const pluginDir = rel.split("/")[1];
        if (basename(rel).toLowerCase() === "plugin.json") {
          const checked = sanitizeRestoredPluginManifest(restored, local, trustedEncrypted);
          restored = checked.contents;
          if (!trustedEncrypted) {
            if (pluginDir && checked.pluginId) {
              const ids = pluginDirToIds.get(pluginDir) ?? new Set<string>();
              ids.add(checked.pluginId);
              pluginDirToIds.set(pluginDir, ids);
            }
            if (checked.pluginId) {
              forcedDisabledPluginIds.add(checked.pluginId);
            }
            if (pluginDir && (!local || !sanitizeSkill(basename(dest), local).equals(restored))) {
              modifiedPluginDirs.add(pluginDir);
            }
          }
        } else if (
          !trustedEncrypted &&
          pluginDir &&
          (!local || !sanitizeSkill(basename(dest), local).equals(restored))
        ) {
          modifiedPluginDirs.add(pluginDir);
        }
      }
      if (!trustedEncrypted && local && sanitizeSkill(basename(dest), local).equals(restored))
        restored = local;
    }
    changes.push({ root, rel: targetRel, contents: restored, executable: executable.has(name) });
  }

  // Quarantine any restored config/skills/<slug>/SKILL.md unless identical bytes were already locally approved,
  // and verify every registry entry's SHA-256 against the actual bytes on disk after restore.
  const existingPsIdx = changes.findIndex(
    (c) => c.root === roots.config && c.rel === PERSONAL_SKILLS_REGISTRY_FILE
  );
  if (!trustedEncrypted && (restoredSkillFiles.size > 0 || existingPsIdx >= 0)) {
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

  // If any file inside a plugin directory was added/modified, force-disable all plugins in that subtree in plugins.state.json
  for (const pluginDir of modifiedPluginDirs) {
    const discoveredIds = new Set<string>(pluginDirToIds.get(pluginDir) ?? []);
    collectLocalPluginManifestIds(roots.config, `plugins/${pluginDir}`, discoveredIds);
    for (const pluginId of discoveredIds) {
      forcedDisabledPluginIds.add(pluginId);
    }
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
    await databases.prepareCooperatively(roots.data, snapshots, {
      targetProjectPath: params.targetProjectPath,
      trustedEncrypted,
    });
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
  const restoredProjects: RestoredProjectSummary[] = (snapshots.snapshot?.tables.projects ?? []).map((p) => {
    const effectivePath =
      isProjectArchive && params.targetProjectPath?.trim()
        ? params.targetProjectPath.trim()
        : String(p.path ?? "");
    return {
      id: String(p.id ?? ""),
      name: String(p.name ?? ""),
      path: effectivePath,
      pathMissing: !effectivePath || !existsSync(effectivePath),
    };
  });
  const missingCredentialHints =
    !isProjectArchive && !trustedEncrypted ? collectMissingCredentialHints(roots.config) : [];
  return {
    ok: true,
    restoredFiles: archive.size,
    restoredProjects,
    ...(missingCredentialHints.length > 0 ? { missingCredentialHints } : {}),
    notice:
      [
        missingSnapshots && "部分文件回退快照缺失，相关版本无法回退",
        !clean && "恢复已提交，部分暂存区未能移入废纸篓",
      ]
        .filter(Boolean)
        .join("。") || undefined,
  };
}
