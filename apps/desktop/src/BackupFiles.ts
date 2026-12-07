import {
  closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export function safeSegment(part: string): boolean {
  return !!part && part !== "." && part !== ".." && !/[\\/\x00-\x1f:]/.test(part);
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
  try { return readFileSync(fd); } finally { closeSync(fd); }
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
    return realpathSync(full);
  }
  return join(canonicalRoot(dirname(full)), basename(full));
}

export function backupRoots(dataDir: string, configDir?: string) {
  const data = canonicalRoot(dataDir);
  const rel = relative(resolve(dataDir), resolve(configDir ?? join(dataDir, "config")));
  const config = rel && !rel.startsWith(".." + sep) && rel !== ".." && !rel.startsWith(sep)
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

export interface FileChange {
  root: string;
  rel: string;
  contents: Buffer;
  executable: boolean;
}

interface StagedFile extends FileChange {
  original: string;
  staged: string;
  moved: boolean;
  published: boolean;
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

  stage(files: FileChange[]): void {
    for (const { root, rel } of files) resolveUnder(root, rel);
    for (const file of files) {
      const dest = resolveUnder(file.root, file.rel);
      const parent = dirname(dest);
      this.ensureDirectory(parent);
      const local = inspect(dest);
      if (local && Boolean(local.mode & 0o111) === file.executable && readOptional(dest)?.equals(file.contents)) continue;
      let area = this.stages.get(parent);
      if (!area) {
        area = mkdtempSync(join(parent, ".veloom-restore-"));
        this.stages.set(parent, area);
      }
      const stem = join(area, String(this.files.length));
      const staged = stem + ".new";
      writeFileSync(staged, file.contents, { flag: "wx", mode: file.executable ? 0o700 : 0o600 });
      this.files.push({ ...file, original: stem + ".original", staged, published: false, moved: false });
    }
  }

  publish(): void {
    for (const file of this.files) {
      const dest = resolveUnder(file.root, file.rel);
      if (existingFile(dest)) {
        renameSync(dest, file.original);
        file.moved = true;
      }
      renameSync(file.staged, dest);
      file.published = true;
    }
  }

  rollback(): void {
    for (const file of this.files.slice().reverse()) {
      if (!file.moved && !file.published) continue;
      const dest = resolveUnder(file.root, file.rel);
      if (file.moved) renameSync(file.original, dest);
      else if (file.published) rmSync(dest);
    }
  }

  cleanup(failed: boolean): void {
    for (const area of this.stages.values()) rmSync(area, { recursive: true, force: true });
    if (failed) {
      for (const path of [...this.dirs].reverse()) {
        try { rmdirSync(path); } catch (error) {
          if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
      }
    }
  }
}
