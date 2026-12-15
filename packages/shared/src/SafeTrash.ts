import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type TrashPathFn = (absPath: string) => Promise<void>;

function collectOsTmpRoots(): string[] {
  const roots = new Set<string>();
  const rawTmp = resolve(tmpdir());
  roots.add(rawTmp);
  try {
    roots.add(realpathSync(rawTmp));
  } catch {
    // ignore missing tmp realpath
  }
  if (process.platform !== "win32") {
    roots.add("/tmp");
    roots.add("/private/tmp");
    roots.add("/private/var/folders");
    roots.add("/var/folders");
  }
  return [...roots];
}

export function isInsideOsTmpdir(targetPath: string): boolean {
  const candidates = [resolve(targetPath)];
  try {
    candidates.push(realpathSync(targetPath));
  } catch {
    // target may only exist via parent realpath
  }
  const tmpRoots = collectOsTmpRoots();
  return candidates.some((abs) =>
    tmpRoots.some((rootDir) => abs.startsWith(`${rootDir}/`) || abs.startsWith(`${rootDir}\\`))
  );
}

function isAutomatedTestRuntime(): boolean {
  return Boolean(
    process.env.NODE_TEST_CONTEXT ||
      process.env.VITEST ||
      process.env.VELOOM_SMOKE_TEST === "1" ||
      process.env.CI
  );
}

function resolveFallbackTrashRoots(targetPath: string): string[] {
  const candidates: string[] = [];
  const configured = process.env.VELOOM_TRASH_DIR?.trim();
  if (configured) {
    candidates.push(resolve(configured));
  }
  const absTarget = resolve(targetPath);
  const sysTmp = resolve(tmpdir());
  // Keep same-volume atomic rename when trashing scratch artifacts under OS tmpdir
  if (isInsideOsTmpdir(absTarget)) {
    candidates.push(join(sysTmp, ".veloom-trash"));
  }
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  if (xdgDataHome) {
    candidates.push(join(resolve(xdgDataHome), "Trash", "files"));
  }
  const home = homedir();
  if (home) {
    if (process.platform === "linux") {
      candidates.push(join(home, ".local", "share", "Trash", "files"));
    }
    candidates.push(join(home, ".veloom-trash"));
  }
  candidates.push(join(sysTmp, ".veloom-trash"));
  return [...new Set(candidates)];
}

async function moveToQuarantineTrashDir(targetPath: string): Promise<void> {
  const absTarget = resolve(targetPath);
  const base = basename(absTarget) || "item";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const uniqueName = `${stamp}-${randomUUID().slice(0, 8)}-${base}`;
  let lastError: unknown;

  for (const trashFilesDir of resolveFallbackTrashRoots(absTarget)) {
    try {
      await mkdir(trashFilesDir, { recursive: true, mode: 0o700 });
      const destPath = join(trashFilesDir, uniqueName);
      await rename(absTarget, destPath);
      // Emit freedesktop .trashinfo metadata best-effort when using XDG Trash/files layout
      if (basename(trashFilesDir) === "files") {
        const infoDir = join(dirname(trashFilesDir), "info");
        await mkdir(infoDir, { recursive: true, mode: 0o700 }).catch(() => {});
        const infoBody = `[Trash Info]\nPath=${encodeURI(absTarget)}\nDeletionDate=${new Date().toISOString().slice(0, 19)}\n`;
        await writeFile(join(infoDir, `${uniqueName}.trashinfo`), infoBody, {
          encoding: "utf8",
          mode: 0o600,
        }).catch(() => {});
      }
      return;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`无法将路径移入回收站: ${targetPath}`);
}

/**
 * Moves a file or directory to the operating system's Trash / Recycle Bin
 * instead of permanently deleting it (Veloom Iron Rule #3).
 * Automatically routes automated-test OS scratch paths and headless/sandboxed environments
 * to a non-destructive quarantine Trash directory via atomic rename (zero permanent unlink/rm
 * and zero macOS Finder/TCC authorization popups during unattended test runs).
 */
export async function moveToSystemTrash(targetPath: string, trashFn?: TrashPathFn): Promise<boolean> {
  const exists = await stat(targetPath)
    .then(() => true)
    .catch(() => false);
  if (!exists) return false;

  if (trashFn) {
    await trashFn(targetPath);
    return true;
  }

  if (process.env.VELOOM_TRASH_DIR?.trim() || (isAutomatedTestRuntime() && isInsideOsTmpdir(targetPath))) {
    await moveToQuarantineTrashDir(targetPath);
    return true;
  }

  // Prefer Electron shell.trashItem when running inside an Electron process.
  if (typeof process !== "undefined" && process.versions?.electron) {
    try {
      const electron = await import("electron");
      if (electron?.shell?.trashItem) {
        await electron.shell.trashItem(targetPath);
        return true;
      }
    } catch {
      // Fall through to OS trash utility when Electron shell is unavailable (e.g. worker / Node test)
    }
  }

  try {
    if (process.platform === "darwin") {
      await execFileAsync("/usr/bin/trash", [targetPath], { timeout: 15_000 });
      return true;
    }

    if (process.platform === "win32") {
      const escaped = targetPath.replace(/'/g, "''");
      const script = [
        "Add-Type -AssemblyName Microsoft.VisualBasic;",
        `if (Test-Path -LiteralPath '${escaped}' -PathType Container) {`,
        `  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('${escaped}', 'OnlyErrorDialogs', 'SendToRecycleBin')`,
        `} elseif (Test-Path -LiteralPath '${escaped}') {`,
        `  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${escaped}', 'OnlyErrorDialogs', 'SendToRecycleBin')`,
        "}",
      ].join(" ");
      await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        timeout: 15_000,
      });
      return true;
    }

    // Linux / POSIX primary path via gio trash (freedesktop Trash specification)
    await execFileAsync("gio", ["trash", targetPath], { timeout: 15_000 });
    return true;
  } catch (osTrashError) {
    const stillExists = await stat(targetPath)
      .then(() => true)
      .catch(() => false);
    if (!stillExists) return true;
    try {
      await moveToQuarantineTrashDir(targetPath);
      return true;
    } catch {
      throw osTrashError;
    }
  }
}
