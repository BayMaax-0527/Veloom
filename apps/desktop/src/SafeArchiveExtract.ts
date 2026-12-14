import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { moveToSystemTrash } from "../../../packages/shared/src/SafeTrash.js";

const execFileAsync = promisify(execFile);

/**
 * Validates that an archive download URL uses HTTPS (allowing loopback HTTP only when
 * the configured registry base URL itself is a local loopback test fixture).
 */
export function assertSafeArchiveDownloadUrl(rawUrl: string, registryBaseUrl?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的安装包下载地址：${rawUrl.slice(0, 120)}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("安全拦截：拒绝包含内嵌凭据的安装包地址");
  }
  if (parsed.protocol === "https:") return parsed.toString();
  if (parsed.protocol === "http:" && registryBaseUrl) {
    try {
      const reg = new URL(registryBaseUrl);
      const isLoopback =
        reg.hostname === "127.0.0.1" || reg.hostname === "localhost" || reg.hostname === "::1";
      if (isLoopback && parsed.origin === reg.origin) {
        return parsed.toString();
      }
    } catch {
      // fall through to reject
    }
  }
  throw new Error(`安全拦截：安装包下载地址必须使用 HTTPS（${parsed.protocol}）`);
}

function assertCleanEntryPath(rawEntry: string): void {
  const norm = rawEntry.trim().replaceAll("\\", "/");
  if (!norm) return;
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm) || norm.split("/").some((seg) => seg === "..")) {
    throw new Error(`安全拦截：压缩包包含越界路径条目（${rawEntry}）`);
  }
}

async function verifyExtractedTreeNoSymlinkEscape(rootDir: string): Promise<void> {
  const realRoot = await realpath(rootDir);
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        const resolved = await realpath(full).catch(() => null);
        if (!resolved) {
          throw new Error(`安全拦截：压缩包包含悬空符号链接（${entry.name}）`);
        }
        const rel = relative(realRoot, resolved);
        if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
          throw new Error(`安全拦截：压缩包包含越界符号链接（${entry.name}）`);
        }
        continue;
      }
      if (!info.isFile() && !info.isDirectory()) {
        throw new Error(`安全拦截：压缩包包含非常规特殊文件条目（${entry.name}）`);
      }
      if (info.isDirectory()) {
        await walk(full);
      }
    }
  };
  await walk(realRoot);
}

/**
 * Safely extracts a `.tgz` / `.tar.gz` archive by pre-scanning for path traversal and
 * symlink/hardlink entries (`tar -tvzf`), extracting into an isolated staging directory,
 * verifying zero symlink escapes, and moving any replaced target directory to System Trash.
 */
export async function safeExtractTarGzArchive(
  tgzPath: string,
  destDir: string,
  options: { stripComponents?: number; mergeIntoDest?: boolean } = {}
): Promise<void> {
  const [{ stdout: namesOut }, { stdout: verboseOut }] = await Promise.all([
    execFileAsync("tar", ["-tzf", tgzPath], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }),
    execFileAsync("tar", ["-tvzf", tgzPath], { timeout: 30_000, maxBuffer: 12 * 1024 * 1024 }),
  ]);
  for (const line of namesOut.split(/\r?\n/)) {
    if (line.trim()) assertCleanEntryPath(line);
  }
  for (const rawLine of verboseOut.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const typeChar = trimmed[0];
    if (typeChar === "l" || typeChar === "h" || typeChar === "c" || typeChar === "b" || typeChar === "p") {
      throw new Error(`安全拦截：压缩包包含不允许的链接或设备节点条目（${trimmed.slice(0, 120)}）`);
    }
  }

  const parentDir = dirname(resolve(destDir));
  await mkdir(parentDir, { recursive: true });
  const stageDir = await mkdtemp(join(parentDir, ".veloom-stage-tar-"));
  try {
    const args = ["-xzf", tgzPath];
    if (options.stripComponents && options.stripComponents > 0) {
      args.push(`--strip-components=${options.stripComponents}`);
    }
    args.push("-C", stageDir);
    await execFileAsync("tar", args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
    await verifyExtractedTreeNoSymlinkEscape(stageDir);

    if (options.mergeIntoDest) {
      await mkdir(destDir, { recursive: true });
      const items = await readdir(stageDir);
      for (const name of items) {
        const dst = join(destDir, name);
        const existing = await lstat(dst).catch(() => null);
        if (existing) await moveToSystemTrash(dst);
        await cp(join(stageDir, name), dst, { recursive: true });
      }
    } else {
      const existing = await lstat(destDir).catch(() => null);
      if (existing) await moveToSystemTrash(destDir);
      await rename(stageDir, destDir);
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
  }
}

/**
 * Safely extracts a `.zip` archive into an isolated staging directory after rejecting
 * path traversal and symlink entries (`unzip -Z -l`), then merges verified files into `destDir`.
 */
export async function safeExtractZipArchive(zipPath: string, destDir: string): Promise<void> {
  const [{ stdout: namesOut }, { stdout: detailOut }] = await Promise.all([
    execFileAsync("unzip", ["-Z1", zipPath], { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }),
    execFileAsync("unzip", ["-Z", "-l", zipPath], { timeout: 20_000, maxBuffer: 12 * 1024 * 1024 }),
  ]);
  for (const line of namesOut.split(/\r?\n/)) {
    if (line.trim()) assertCleanEntryPath(line);
  }
  for (const rawLine of detailOut.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^l[rwx-]{9}\b/.test(trimmed)) {
      throw new Error(`安全拦截：ZIP 安装包包含不允许的符号链接条目（${trimmed.slice(0, 120)}）`);
    }
  }

  const parentDir = dirname(resolve(destDir));
  await mkdir(parentDir, { recursive: true });
  const stageDir = await mkdtemp(join(parentDir, ".veloom-stage-zip-"));
  try {
    await execFileAsync("unzip", ["-o", zipPath, "-d", stageDir], {
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    await verifyExtractedTreeNoSymlinkEscape(stageDir);
    await mkdir(destDir, { recursive: true });
    const items = await readdir(stageDir);
    for (const name of items) {
      const dst = join(destDir, name);
      const existing = await lstat(dst).catch(() => null);
      if (existing) await moveToSystemTrash(dst);
      await cp(join(stageDir, name), dst, { recursive: true });
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
  }
}

/**
 * Atomically creates or replaces a symlink at `linkPath` without calling `unlink` on user directories.
 */
export async function atomicReplaceSymlink(targetPath: string, linkPath: string): Promise<void> {
  const existing = await lstat(linkPath).catch(() => null);
  if (existing && !existing.isSymbolicLink()) return;
  const tmpLink = join(dirname(linkPath), `.veloom-link-${randomUUID().slice(0, 8)}`);
  try {
    await symlink(targetPath, tmpLink);
    await rename(tmpLink, linkPath);
  } catch {
    await rm(tmpLink, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
  }
}
