import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SecretCodec } from "../../../packages/config-store/src/StoreHelpers.js";
import type { BackupScope } from "../../../packages/shared/src/CoreTypes.js";
import type { SnapshotPort } from "../../../packages/context-loom/src/core/SnapshotSchema.js";
import { exportSanitizedBackupBuffer, type SavedArchive } from "./BackupArchive.js";
import { resolveAutoBackupDir } from "./BackupDir.js";
import { BackupFileTransaction, backupRoots, existingFile, resolveUnder } from "./BackupFiles.js";
import { trashBackupPath } from "./BackupTrash.js";

interface Runtime {
  dataDir: string;
  cachedPreferences?: {
    autoBackup?: {
      conversationScope?: import("../../../packages/shared/src/Types.js").BackupConversationScope;
      backupDir?: string | null;
    };
  };
  configStore: {
    withBackupLock<T>(fn: () => Promise<T>): Promise<T>;
    getSecretCodec?: () => SecretCodec | undefined;
  };
  db: { listProjects(): Array<{ id: string; path: string }> };
  loomCore: SnapshotPort & { refresh(): Promise<void>; cancel(): Promise<void> };
}

export interface RuntimeArchiveOptions {
  scope?: BackupScope;
  projectId?: string;
  encrypted?: boolean;
  passphrase?: string;
}

// Never acquire a second ConfigStore lock via access()/refresh() while holding withBackupLock.
// Check local source bindings again if another settings operation was queued between the two.
function bindingStamp(rt: Runtime) {
  const { config } = backupRoots(rt.dataDir);
  const stamps = ["plugins.state.json", "mail-accounts.json"].map((name) => {
    const f = lstatSync(resolveUnder(config, name), { throwIfNoEntry: false });
    return f && [f.dev, f.ino, f.size, f.ctimeMs, f.mtimeMs];
  });
  const projects = rt.db
    .listProjects()
    .map(({ id, path }) => [id, path])
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({ projects, stamps });
}

export async function runtimeArchive(rt: Runtime, options: RuntimeArchiveOptions = {}) {
  const isProject = options.scope === "project";
  let confirmed = "";
  if (!isProject) {
    try {
      const before = bindingStamp(rt);
      await rt.loomCore.refresh();
      if (bindingStamp(rt) === before) confirmed = before;
    } catch {
      /* Isolate a storage fault from the rest of the application's backup. */
    }
  }
  return rt.configStore.withBackupLock(() =>
    exportSanitizedBackupBuffer({
      dataDir: rt.dataDir,
      conversationScope: isProject ? "all" : (rt.cachedPreferences?.autoBackup?.conversationScope ?? "all"),
      scope: options.scope ?? "global",
      projectId: options.projectId,
      encrypted: options.encrypted,
      passphrase: options.passphrase,
      secretCodec: options.encrypted ? rt.configStore.getSecretCodec?.() : undefined,
      ...(isProject
        ? {}
        : {
            core: {
              async snapshot() {
                if (!confirmed || bindingStamp(rt) !== confirmed) throw new Error("脉络来源未能核实");
                // Direct worker snapshot, which never reads the host's configuration.
                const value = await rt.loomCore.snapshot();
                if (bindingStamp(rt) !== confirmed) throw new Error("备份期间脉络授权已改变");
                return value;
              },
              restore: (value) => rt.loomCore.restore(value),
            },
          }),
    })
  );
}

export async function pausedRestore<T>(
  rt: Pick<Runtime, "loomCore" | "configStore">,
  closeSessions: () => Promise<void>,
  apply: (skipCore: boolean) => Promise<T>
) {
  let skipCore = false;
  try {
    await rt.loomCore.cancel();
  } catch {
    skipCore = true;
  }
  await closeSessions();
  return rt.configStore.withBackupLock(() => apply(skipCore));
}

// Stage first. A crash or disk-full error while writing a ZIP must not create an apparently complete recovery point.
async function publishArchive(root: string, rel: string, contents: Buffer, replace: boolean) {
  if (!replace && existingFile(resolveUnder(root, rel))) throw new Error("备份文件已存在，未覆盖");
  const tx = new BackupFileTransaction();
  try {
    await tx.stageAsync([{ root, rel, executable: false, contents }]);
    tx.publish();
  } catch (error) {
    tx.rollback();
    await tx.cleanup(true);
    throw error;
  }
  return (await tx.cleanup(false)) ? "" : "备份已保存，暂存区未能移入废纸篓";
}

export async function saveUserArchive(path: string, archive: SavedArchive) {
  const root = await realpath(dirname(path));
  let rel = basename(path);
  const target = resolveUnder(root, rel);
  const exists = existingFile(target);
  let notice = archive.notice;
  // Never silently replace a complete archive with a partial one, even in the manual save dialog.
  if (exists && notice) {
    rel =
      rel.replace(/\.(?:zip|vbackup)$/i, "") +
      "-partial-" +
      randomUUID().slice(0, 6) +
      (rel.toLowerCase().endsWith(".vbackup") ? ".vbackup" : ".zip");
    notice += "。已另存为 " + rel;
  }
  const staging = await publishArchive(root, rel, archive.buffer, exists && !notice);
  if (staging) notice = [notice, staging].filter(Boolean).join("。");
  return { savedPath: join(root, rel), notice };
}

const generated = /^veloom-auto-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}(?:-partial)?\.zip$/;
const partial = (name: string) => name.endsWith("-partial.zip");
async function managedArchives(dir: string) {
  return (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isFile() && generated.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse();
}

export async function backupSummary(dataDir: string, configuredBackupDir?: string | null) {
  const { dir } = resolveAutoBackupDir(dataDir, configuredBackupDir);
  const files = await managedArchives(dir);
  return { count: files.length, partial: !!files.length && partial(files[0]) };
}

export async function saveAutoArchive(
  dataDir: string,
  archive: SavedArchive,
  maxCopies: number,
  configuredBackupDir?: string | null
) {
  const { dir } = resolveAutoBackupDir(dataDir, configuredBackupDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename =
    "veloom-auto-" + stamp + "-" + randomUUID().slice(0, 6) + (archive.notice ? "-partial.zip" : ".zip");
  const savedPath = join(dir, filename);
  const staging = await publishArchive(dir, filename, archive.buffer, false);
  const files = await managedArchives(dir).catch(() => undefined);
  if (!files) {
    const notice = [archive.notice, staging, "备份已保存，未能核实保留的份数"].filter(Boolean).join("。");
    return { savedPath, filename, totalCopies: undefined, notice };
  }
  const keep = new Set([filename]);
  // Bound incomplete attempts as well. A partial archive must not evict the last complete copy.
  const full = files.find((f) => !partial(f));
  if (archive.notice && full) keep.add(full);
  const limit = Number.isInteger(maxCopies) ? Math.max(1, Math.min(30, maxCopies)) : 5;
  for (const f of files) if (keep.size < limit) keep.add(f);
  let totalCopies = files.length;
  let rotationFailed = false;
  for (const f of files) {
    if (keep.has(f)) continue;
    try {
      await trashBackupPath(resolveUnder(dir, f));
      --totalCopies;
    } catch {
      rotationFailed = true;
    }
  }
  const notice =
    [archive.notice, staging, rotationFailed && "部分旧备份未能移入废纸篓"].filter(Boolean).join("。") ||
    undefined;
  return { savedPath, filename, totalCopies, notice };
}
