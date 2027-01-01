import {
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import {
  isDirectCanonicalMatch,
  isWindowsReservedDeviceName,
  renameSyncWithWinRetry,
  safeRelativeInsideRoot,
} from "@veloom/shared/WinFsHelpers.js";
import { trashBackupPath } from "./BackupTrash.js";
import { basename, dirname, join, resolve, sep } from "node:path";

export function safeSegment(part: string): boolean {
  return (
    !!part &&
    part !== "." &&
    part !== ".." &&
    !/[<>:"/\\|?*\x00-\x1f]/.test(part) &&
    !/[. ]$/.test(part) &&
    !isWindowsReservedDeviceName(part)
  );
}

const inspect = (path: string) => lstatSync(path, { throwIfNoEntry: false });

export function existingFile(path: string): boolean {
  const entry = inspect(path);
  if (!entry) return false;
  if (!entry.isFile()) throw new Error(`文件路径已被目录、链接或特殊文件占用：${basename(path)}`);
  return true;
}

export function readOptional(path: string): Buffer | undefined {
  if (!existingFile(path)) return undefined;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function readDirectory(path: string) {
  const stat = inspect(path);
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error(`目录路径已被文件或链接占用：${basename(path)}`);
  return readdirSync(path, { withFileTypes: true });
}

function canonicalRoot(root: string): string {
  const full = resolve(root);
  const entry = inspect(full);
  if (entry) {
    if (!entry.isDirectory()) throw new Error(`备份根目录无效：${basename(full)}`);
    return realpathSync.native(full);
  }
  return join(canonicalRoot(dirname(full)), basename(full));
}

export function backupRoots(dataDir: string, configDir?: string) {
  const data = canonicalRoot(dataDir);
  const rel = safeRelativeInsideRoot(resolve(dataDir), resolve(configDir ?? join(dataDir, "config")));
  const config = rel
    ? resolveUnder(data, rel.split(sep).join("/"), true)
    : canonicalRoot(configDir ?? join(dataDir, "config"));
  return { data, config };
}

export function resolveUnder(root: string, rel: string, directory = false): string {
  const base = inspect(root);
  if (base && !base.isDirectory()) throw new Error("备份根目录类型发生变化");
  const parts = rel.split("/");
  if (!parts.every(safeSegment)) throw new Error("备份路径无效");
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const entry = inspect(path);
    if (!entry) continue;
    const expectDirectory = directory || index < parts.length - 1;
    if (!(expectDirectory ? entry.isDirectory() : entry.isFile())) {
      throw new Error(`备份目标路径包含链接或类型冲突：${rel}`);
    }
  }
  return path;
}

export function validateDatabaseLocation(root: string, rel: string): string {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const path = resolveUnder(root, rel + suffix);
    if ((inspect(path)?.nlink ?? 1) !== 1) throw new Error("数据库路径包含硬链接");
  }
  return join(root, rel);
}

function version(path: string) {
  const stat = inspect(path);
  return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("/") : undefined;
}

export interface FileChange {
  root: string;
  rel: string;
  contents: Buffer;
  executable: boolean;
  createOnly?: boolean;
}

interface StagedFile extends FileChange {
  original: string;
  staged: string;
  moved: boolean;
  published: boolean;
  prior?: string;
  publishedVersion?: string;
}

// Stage and publish on each destination's filesystem. Directory entries are renamed,
// so the final publication never opens a link or truncates a pre-existing file.
export class BackupFileTransaction {
  private readonly dirs = new Set<string>();
  private readonly stages = new Map<string, string>();
  private readonly files: StagedFile[] = [];

  ensureDirectory(path: string): void {
    const stat = inspect(path);
    if (stat) {
      if (!stat.isDirectory()) throw new Error(`恢复目标不是目录：${basename(path)}`);
      return;
    }
    this.ensureDirectory(dirname(path));
    mkdirSync(path, { mode: 0o700 });
    this.dirs.add(path);
  }

  private *prepare(files: FileChange[]): Generator<StagedFile> {
    for (const { root, rel } of files) resolveUnder(root, rel);
    for (const file of files) {
      const dest = resolveUnder(file.root, file.rel);
      const parent = dirname(dest);
      this.ensureDirectory(parent);
      const local = inspect(dest);
      if (local && file.createOnly) throw new Error(`文件已存在：${file.rel}`);
      if (
        local &&
        Boolean(local.mode & 0o111) === file.executable &&
        readOptional(dest)?.equals(file.contents)
      )
        continue;
      let area = this.stages.get(parent);
      if (!area) {
        area = mkdtempSync(join(parent, ".veloom-restore-"));
        this.stages.set(parent, area);
      }
      const stem = join(area, String(this.files.length));
      const entry = {
        ...file,
        original: stem + ".original",
        staged: stem + ".new",
        prior: version(dest),
        published: false,
        moved: false,
      };
      this.files.push(entry);
      yield entry;
    }
  }

  stage(files: FileChange[]): void {
    for (const file of this.prepare(files)) {
      writeFileSync(file.staged, file.contents, { flag: "wx", mode: file.executable ? 0o700 : 0o600 });
    }
  }

  async stageAsync(files: FileChange[]): Promise<void> {
    for (const file of this.prepare(files)) {
      await writeFile(file.staged, file.contents, { flag: "wx", mode: file.executable ? 0o700 : 0o600 });
    }
  }

  publish(): void {
    for (const file of this.files) {
      const dest = resolveUnder(file.root, file.rel);
      if (!file.createOnly && version(dest) !== file.prior)
        throw new Error("备份期间目标已变化，未覆盖 " + file.rel);
      if (file.createOnly) {
        // A hard-link in the system trash would keep the user's published file attached to a second path.
        copyFileSync(file.staged, dest, constants.COPYFILE_EXCL);
        file.published = true;
        file.publishedVersion = version(dest);
        continue;
      }
      if (existingFile(dest)) {
        // Copy existing file to backup first so dest is never missing on POSIX mid-replace crash
        copyFileSync(dest, file.original);
        file.moved = true;
      }
      try {
        renameSyncWithWinRetry(file.staged, dest);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (!file.moved || !["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(code)) throw error;
        renameSyncWithWinRetry(dest, file.original + ".previous");
        renameSyncWithWinRetry(file.staged, dest);
      }
      file.published = true;
      file.publishedVersion = version(dest);
    }
  }

  rollback(): void {
    let conflict = false;
    for (const file of this.files.slice().reverse()) {
      if (!file.moved && !file.published) continue;
      const dest = resolveUnder(file.root, file.rel);
      if (file.published) {
        // Move our own publication back to staging. Never erase a replacement from another writer.
        if (
          !file.publishedVersion ||
          version(dest) !== file.publishedVersion ||
          !readOptional(dest)?.equals(file.contents)
        ) {
          conflict = true;
          continue;
        }
        renameSyncWithWinRetry(dest, file.staged + ".rollback");
      }
      if (file.moved && !existingFile(dest)) renameSyncWithWinRetry(file.original, dest);
      else if (file.moved && version(dest) !== file.prior) conflict = true;
    }
    if (conflict) throw new Error("恢复期间目标已由其他程序改动，已保留暂存区和原件供核对");
  }

  async cleanup(failed: boolean, recycle = trashBackupPath): Promise<boolean> {
    let complete = true;
    const dispose = async (path: string, requireEmpty: boolean) => {
      try {
        const stat = inspect(path);
        if (!stat) return;
        if (!stat.isDirectory() || !isDirectCanonicalMatch(path, realpathSync(path))) {
          complete = false;
          return;
        }
        if (requireEmpty && readdirSync(path).length) return;
        await recycle(path);
      } catch {
        complete = false;
      }
    };
    for (const area of this.stages.values()) await dispose(area, false);
    if (failed) for (const path of [...this.dirs].reverse()) await dispose(path, true);
    return complete;
  }
}
