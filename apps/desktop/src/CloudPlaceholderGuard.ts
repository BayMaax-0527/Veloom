import { execFile } from "node:child_process";
import { lstat, stat } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ICLOUD_STUB_RE = /^\..+\.icloud$/i;
const MIN_SPARSE_PLACEHOLDER_BYTES = 4096;

export function isCloudPlaceholderName(name: string): boolean {
  return ICLOUD_STUB_RE.test(name.trim());
}

export interface CloudPlaceholderCheckResult {
  isPlaceholder: boolean;
  reason?: "icloud_stub" | "sparse_unhydrated" | "onedrive_unhydrated";
}

/**
 * Parses `attrib <filePath>` output on Windows: columns before the path contain
 * attribute letters; `O` (Offline) or `U` (Unpinned / recall-on-open) indicate
 * OneDrive Files On-Demand cloud-only placeholders.
 */
export function parseWindowsAttribPlaceholder(stdout: string, filePath: string): boolean {
  const firstLine = stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
  if (!firstLine) return false;
  const idx = firstLine.toLowerCase().lastIndexOf(basename(filePath).toLowerCase());
  const flagSlice = idx > 0 ? firstLine.slice(0, Math.min(22, idx)) : firstLine.slice(0, 22);
  // Look for standalone O (Offline) or U (Unpinned) attribute flags.
  return /\b[OU]\b/.test(flagSlice) || /(?:^|\s)[A-Z]*[OU][A-Z]*(?:\s|$)/.test(flagSlice);
}

/**
 * Non-blockingly detects unhydrated macOS iCloud / Windows OneDrive cloud placeholder
 * files via filename patterns, `stat` block counts, and Windows file attributes —
 * never opens or reads file bytes.
 */
export async function detectCloudPlaceholder(
  filePath: string,
  nameHint?: string
): Promise<CloudPlaceholderCheckResult> {
  const baseName = nameHint || basename(filePath);
  if (isCloudPlaceholderName(baseName)) {
    return { isPlaceholder: true, reason: "icloud_stub" };
  }
  try {
    const info = await lstat(filePath).catch(() => stat(filePath));
    if (!info.isFile()) return { isPlaceholder: false };
    // macOS iCloud Drive dataless placeholders report size >= 4KB with 0 allocated blocks.
    // Narrow to darwin so regular Linux POSIX sparse files are not skipped.
    if (
      process.platform === "darwin" &&
      info.size >= MIN_SPARSE_PLACEHOLDER_BYTES &&
      typeof info.blocks === "number" &&
      info.blocks === 0
    ) {
      return { isPlaceholder: true, reason: "sparse_unhydrated" };
    }
    if (process.platform === "win32" && info.size >= MIN_SPARSE_PLACEHOLDER_BYTES) {
      try {
        const { stdout } = await execFileAsync("attrib", [filePath], {
          timeout: 1500,
          windowsHide: true,
        });
        if (parseWindowsAttribPlaceholder(stdout, filePath)) {
          return { isPlaceholder: true, reason: "onedrive_unhydrated" };
        }
      } catch {
        // Non-fatal: attrib probe unavailable
      }
    }
    return { isPlaceholder: false };
  } catch {
    return { isPlaceholder: false };
  }
}
