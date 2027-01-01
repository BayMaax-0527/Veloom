import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, renameSync } from "node:fs";
import { lstat, mkdir, rename, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { isCaseInsensitivePlatform, normalizePathForCompare } from "./WinFsHelpers.js";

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
  const caseInsensitive = isCaseInsensitivePlatform();
  return candidates.some((abs) => {
    const cmpAbs = caseInsensitive
      ? normalizePathForCompare(abs).replaceAll("\\", "/")
      : abs.replaceAll("\\", "/");
    return tmpRoots.some((rootDir) => {
      const cmpRoot = (
        caseInsensitive
          ? normalizePathForCompare(rootDir).replaceAll("\\", "/")
          : rootDir.replaceAll("\\", "/")
      ).replace(/\/+$/, "");
      return cmpAbs.startsWith(`${cmpRoot}/`);
    });
  });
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
  // Final same-volume quarantine fallback when every central trash root sits on a different mount (EXDEV).
  const targetParent = dirname(absTarget);
  if (targetParent && targetParent !== absTarget) {
    const targetBase = basename(absTarget);
    if (targetBase === ".veloom-trash" || targetBase.startsWith(".veloom-trash-")) {
      const siblingName = targetBase === ".veloom-trash-retired" ? ".veloom-trash" : ".veloom-trash-retired";
      candidates.push(join(targetParent, siblingName));
      const grandParent = dirname(targetParent);
      if (grandParent && grandParent !== targetParent) {
        candidates.push(join(grandParent, ".veloom-trash"));
      }
    } else {
      candidates.push(join(targetParent, ".veloom-trash"));
    }
  }
  return [...new Set(candidates)];
}

async function moveToQuarantineTrashDir(targetPath: string): Promise<void> {
  const absTarget = resolve(targetPath);
  const base = basename(absTarget) || "item";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const uniqueName = `${stamp}-${randomUUID().slice(0, 8)}-${base}`;
  let lastError: unknown;

  for (const trashFilesDir of resolveFallbackTrashRoots(absTarget)) {
    if (
      trashFilesDir === absTarget ||
      trashFilesDir.startsWith(`${absTarget}/`) ||
      trashFilesDir.startsWith(`${absTarget}\\`)
    ) {
      continue;
    }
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
 * Synchronous non-destructive quarantine fallback for synchronous callers (e.g. EXDEV directory
 * moves) that cannot await `moveToSystemTrash`. Atomically renames the target into a same-volume
 * quarantine trash folder and returns the quarantined path so callers may hand it off to OS Trash.
 */
export function moveToQuarantineTrashDirSync(targetPath: string): string {
  const absTarget = resolve(targetPath);
  const base = basename(absTarget) || "item";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const uniqueName = `${stamp}-${randomUUID().slice(0, 8)}-${base}`;
  let lastError: unknown;

  for (const trashFilesDir of resolveFallbackTrashRoots(absTarget)) {
    if (
      trashFilesDir === absTarget ||
      trashFilesDir.startsWith(`${absTarget}/`) ||
      trashFilesDir.startsWith(`${absTarget}\\`)
    ) {
      continue;
    }
    try {
      mkdirSync(trashFilesDir, { recursive: true, mode: 0o700 });
      const destPath = join(trashFilesDir, uniqueName);
      renameSync(absTarget, destPath);
      return destPath;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`无法将路径移入回收站: ${targetPath}`);
}

export const WINDOWS_SILENT_RECYCLE_BIN_SCRIPT = [
  "$p = $env:VELOOM_TRASH_TARGET;",
  "if (-not (Test-Path -LiteralPath $p)) { exit 0 }",
  "$pack = if ([IntPtr]::Size -eq 4) { ', Pack = 1' } else { '' };",
  '$typeDef = @"',
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class VeloomSilentTrash {",
  "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode$pack)]",
  "  public struct SHFILEOPSTRUCTW {",
  "    public IntPtr hwnd;",
  "    public uint wFunc;",
  "    public string pFrom;",
  "    public string pTo;",
  "    public ushort fFlags;",
  "    [MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted;",
  "    public IntPtr hNameMappings;",
  "    public string lpszProgressTitle;",
  "  }",
  '  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]',
  "  public static extern int SHFileOperationW(ref SHFILEOPSTRUCTW lpFileOp);",
  "}",
  '"@;',
  "Add-Type -TypeDefinition $typeDef;",
  "$op = New-Object VeloomSilentTrash+SHFILEOPSTRUCTW;",
  "$op.wFunc = 3;",
  "$op.pFrom = $p + [char]0;",
  "$op.fFlags = 0x0454;",
  "$rc = [VeloomSilentTrash]::SHFileOperationW([ref]$op);",
  "if ($rc -ne 0 -or $op.fAnyOperationsAborted) { exit 1 }",
].join("\n");

/**
 * Moves a file or directory to the operating system's Trash / Recycle Bin
 * instead of permanently deleting it (Veloom Iron Rule #3).
 * Automatically routes automated-test OS scratch paths and headless/sandboxed environments
 * to a non-destructive quarantine Trash directory via atomic rename (zero permanent unlink/rm
 * and zero macOS Finder/TCC authorization popups during unattended test runs).
 */
export async function moveToSystemTrash(targetPath: string, trashFn?: TrashPathFn): Promise<boolean> {
  const absTarget = resolve(targetPath);
  const exists = await lstat(absTarget)
    .then(() => true)
    .catch(() => false);
  if (!exists) return false;

  if (trashFn) {
    await trashFn(absTarget);
    return true;
  }

  if (process.env.VELOOM_TRASH_DIR?.trim() || (isAutomatedTestRuntime() && isInsideOsTmpdir(absTarget))) {
    await moveToQuarantineTrashDir(absTarget);
    return true;
  }

  // Prefer Electron shell.trashItem when running inside an Electron process.
  if (typeof process !== "undefined" && process.versions?.electron) {
    try {
      const electron = await import("electron");
      if (electron?.shell?.trashItem) {
        await electron.shell.trashItem(absTarget);
        return true;
      }
    } catch {
      // Fall through to OS trash utility when Electron shell is unavailable (e.g. worker / Node test)
    }
  }

  try {
    if (process.platform === "darwin") {
      await execFileAsync("/usr/bin/trash", [absTarget], { timeout: 15_000 });
      return true;
    }

    if (process.platform === "win32") {
      // Pass target path through environment variable so Unicode smart quotes or metacharacters
      // in filenames can never terminate PowerShell string literals or inject commands.
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SILENT_RECYCLE_BIN_SCRIPT],
        {
          timeout: 15_000,
          env: { ...process.env, VELOOM_TRASH_TARGET: absTarget },
          windowsHide: true,
        }
      );
      return true;
    }

    // Linux / POSIX primary path via gio trash (freedesktop Trash specification)
    await execFileAsync("gio", ["trash", "--", absTarget], { timeout: 15_000 });
    return true;
  } catch (osTrashError) {
    const stillExists = await lstat(absTarget)
      .then(() => true)
      .catch(() => false);
    if (!stillExists) return true;
    try {
      await moveToQuarantineTrashDir(absTarget);
      return true;
    } catch {
      throw osTrashError;
    }
  }
}
