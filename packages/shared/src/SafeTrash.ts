import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type TrashPathFn = (absPath: string) => Promise<void>;

/**
 * Moves a file or directory to the operating system's Trash / Recycle Bin
 * instead of permanently deleting it (Veloom Iron Rule #3).
 * Returns true if the path existed and was moved to Trash, false if already absent.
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
      "} elseif (Test-Path -LiteralPath '${escaped}') {",
      `  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${escaped}', 'OnlyErrorDialogs', 'SendToRecycleBin')`,
      "}",
    ].join(" ");
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      timeout: 15_000,
    });
    return true;
  }

  // Linux / POSIX fallback via gio trash (freedesktop Trash specification)
  await execFileAsync("gio", ["trash", targetPath], { timeout: 15_000 });
  return true;
}
