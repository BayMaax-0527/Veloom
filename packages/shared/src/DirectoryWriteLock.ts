import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

// The desktop host and ACP MCP servers run in separate processes. SQLite releases
// this advisory writer lock on process exit, including after an interrupted write.
async function runWithLockFile<T>(lockPath: string, write: () => Promise<T>): Promise<T> {
  const lock = new DatabaseSync(lockPath);
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        const errcode = (error as { errcode?: number }).errcode;
        const baseCode = typeof errcode === "number" ? errcode & 0xff : -1;
        // Retry on SQLITE_BUSY (5, including extended codes) and SQLITE_LOCKED (6).
        if (baseCode !== 5 && baseCode !== 6) throw error;
        if (Date.now() >= deadline) throw new Error("目录内有写入正在进行，请稍后重试", { cause: error });
        await delay(20);
      }
    }
    return await write();
  } finally {
    lock.close();
  }
}

export function normalizeWriteLockPathKey(
  canonicalPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  let normalized = canonicalPath.normalize("NFC");
  if (platform === "win32") {
    normalized = normalized.replace(/\//g, "\\");
    if (normalized.length > 3 && normalized.endsWith("\\")) {
      normalized = normalized.replace(/\\+$/, "");
    }
    return normalized.toLowerCase();
  }
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.replace(/\/+$/, "");
  }
  return platform === "darwin" ? normalized.toLowerCase() : normalized;
}

function resolveFallbackLockDir(): string {
  if (process.platform !== "win32") {
    try {
      const uid = userInfo().uid;
      if (typeof uid === "number" && uid >= 0) return `/tmp/veloom-locks-${uid}`;
    } catch {
      // Fallback when uid lookup is unavailable.
    }
    return "/tmp/veloom-locks";
  }
  return join(tmpdir(), "veloom-locks");
}

function resolveStableLockDirCandidates(): string[] {
  const candidates: string[] = [];
  const explicit = process.env.VELOOM_LOCK_DIR?.trim();
  if (explicit) candidates.push(explicit);
  try {
    const osHome = userInfo().homedir;
    if (osHome) {
      const c = join(osHome, ".veloom", "locks");
      if (!candidates.includes(c)) candidates.push(c);
    }
  } catch {
    // Ignore user database lookup error.
  }
  const envHome = process.env.HOME || homedir();
  if (envHome) {
    const candidate = join(envHome, ".veloom", "locks");
    if (!candidates.includes(candidate)) candidates.push(candidate);
  }
  const fallback = resolveFallbackLockDir();
  if (!candidates.includes(fallback)) candidates.push(fallback);
  return candidates;
}

async function ensureVerifiedLockDir(candidate: string): Promise<void> {
  await mkdir(candidate, { recursive: true, mode: 0o700 });
  const info = await lstat(candidate);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    const err = new Error(`锁目录不安全（非真实目录）：${candidate}`) as NodeJS.ErrnoException;
    err.code = "EPERM";
    throw err;
  }
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    const uid = process.getuid();
    if (typeof info.uid === "number" && info.uid !== uid) {
      const err = new Error(`锁目录属主不匹配：${candidate}`) as NodeJS.ErrnoException;
      err.code = "EPERM";
      throw err;
    }
  }
}

/**
 * Cross-process advisory lock keyed by canonical target path, stored under the user's
 * stable lock directory (~/.veloom/locks, or verified TMPDIR-independent /tmp/veloom-locks-<uid>
 * when ~/.veloom is sandboxed) so stripped-env MCP child processes share the exact
 * same lock file while user project/git folders are never polluted.
 */
export async function withPathWriteLock<T>(canonicalPath: string, write: () => Promise<T>): Promise<T> {
  let lockDir = resolveFallbackLockDir();
  let lastErr: unknown;
  for (const candidate of resolveStableLockDirCandidates()) {
    try {
      await ensureVerifiedLockDir(candidate);
      lockDir = candidate;
      lastErr = undefined;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EPERM" || code === "EACCES" || code === "EROFS") {
        lastErr = err;
        continue;
      }
      throw err;
    }
  }
  if (lastErr) throw lastErr;
  const key = createHash("sha256")
    .update(normalizeWriteLockPathKey(canonicalPath))
    .digest("hex")
    .slice(0, 24);
  return runWithLockFile(join(lockDir, `${key}.sqlite`), write);
}
