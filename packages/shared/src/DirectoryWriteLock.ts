import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { resolveProjectPath } from "./ProjectFiles.js";

// The desktop host and ACP MCP servers run in separate processes. SQLite releases
// this advisory writer lock on process exit, including after an interrupted write.
export const directoryWriteLockFilename = ".veloom-write-lock.sqlite";

async function runWithLockFile<T>(lockPath: string, write: () => Promise<T>): Promise<T> {
  const lock = new DatabaseSync(lockPath);
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error;
        if (Date.now() >= deadline) throw new Error("目录内有写入正在进行，请稍后重试", { cause: error });
        await delay(20);
      }
    }
    return await write();
  } finally {
    lock.close();
  }
}

export async function withDirectoryWriteLock<T>(dir: string, write: () => Promise<T>): Promise<T> {
  return runWithLockFile(await resolveProjectPath(dir, directoryWriteLockFilename, true), write);
}

function resolveStableLockDir(): string {
  try {
    const home = userInfo().homedir || homedir();
    if (home) return join(home, ".veloom", "locks");
  } catch {
    // Fallback when OS user database lookup is unavailable.
  }
  return join(tmpdir(), "veloom-locks");
}

/**
 * Cross-process advisory lock keyed by canonical target path, stored under the user's
 * stable lock directory (~/.veloom/locks) so stripped-env child processes share the exact
 * same lock file while user project/git folders are never polluted.
 */
export async function withPathWriteLock<T>(canonicalPath: string, write: () => Promise<T>): Promise<T> {
  let lockDir = resolveStableLockDir();
  try {
    await mkdir(lockDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EPERM" || code === "EACCES") {
      lockDir = join(tmpdir(), "veloom-locks");
      await mkdir(lockDir, { recursive: true, mode: 0o700 });
    } else {
      throw err;
    }
  }
  const key = createHash("sha256").update(canonicalPath).digest("hex").slice(0, 24);
  return runWithLockFile(join(lockDir, `${key}.sqlite`), write);
}
