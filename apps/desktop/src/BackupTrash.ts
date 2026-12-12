import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { promisify } from "node:util";

/** Refuse destructive fallbacks. Callers keep their private staging area if the system cannot recycle it. */
export async function trashBackupPath(path: string) {
  if (process.versions.electron) return (await import("electron")).shell.trashItem(path);
  if (process.platform === "darwin") {
    await promisify(execFile)("/usr/bin/trash", [path]);
    return;
  }
  throw new Error("当前环境没有可用的系统废纸篓");
}

/** Only for files created by an unsuccessful restore, after closing SQLite. */
export async function trashFailedDatabase(path: string) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = path + suffix;
    if (!(await lstat(file).catch(() => undefined))?.isFile()) continue;
    await trashBackupPath(file);
  }
}
