import { lstat, stat } from "node:fs/promises";
import { basename } from "node:path";

const ICLOUD_STUB_RE = /^\..+\.icloud$/i;
const MIN_SPARSE_PLACEHOLDER_BYTES = 4096;

export function isCloudPlaceholderName(name: string): boolean {
  return ICLOUD_STUB_RE.test(name.trim());
}

export interface CloudPlaceholderCheckResult {
  isPlaceholder: boolean;
  reason?: "icloud_stub" | "sparse_unhydrated";
}

/**
 * Non-blockingly detects unhydrated macOS iCloud / Windows OneDrive cloud placeholder
 * files via filename patterns and `stat` block counts — never opens or reads file bytes.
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
    // macOS iCloud Drive dataless / OneDrive Files On-Demand unhydrated entries report size >= 4KB with 0 allocated blocks.
    if (
      process.platform !== "win32" &&
      info.size >= MIN_SPARSE_PLACEHOLDER_BYTES &&
      typeof info.blocks === "number" &&
      info.blocks === 0
    ) {
      return { isPlaceholder: true, reason: "sparse_unhydrated" };
    }
    return { isPlaceholder: false };
  } catch {
    return { isPlaceholder: false };
  }
}
