import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join, resolve } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import { isPrivateOrReservedIp } from "./PublicWebDns.js";
import {
  assertSafeArchiveDownloadUrl,
  atomicReplaceFile,
  safeExtractTarGzArchive,
} from "./SafeArchiveExtract.js";

export { atomicReplaceFile };

export const MAX_SPEECH_REDIRECT_HOPS = 5;
export const SPEECH_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_SPEECH_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".arpa",
  ".lan",
  ".home",
  ".corp",
  ".intranet",
  ".private",
];
const BLOCKED_SPEECH_HOSTS = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

export function isLoopbackRegistryUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Validates that a Speech download / redirect URL uses HTTPS (allowing explicit loopback
 * test fixture origins only) and never targets private, reserved, or metadata hosts/IPs.
 */
export function assertSafeSpeechDownloadUrl(rawUrl: string, allowedLoopbackBaseUrl?: string): string {
  const validated = assertSafeArchiveDownloadUrl(rawUrl, allowedLoopbackBaseUrl);
  const parsed = new URL(validated);
  if (allowedLoopbackBaseUrl && isLoopbackRegistryUrl(allowedLoopbackBaseUrl)) {
    try {
      if (parsed.origin === new URL(allowedLoopbackBaseUrl).origin) {
        return validated;
      }
    } catch {
      // fall through to strict public HTTPS checks
    }
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`安全拦截：语音组件下载地址必须使用 HTTPS（${parsed.protocol}）`);
  }
  const host = parsed.hostname.trim().toLowerCase().replace(/\.$/, "");
  const stripped = host.replace(/^\[|\]$/g, "");
  if (!stripped) {
    throw new Error("安全拦截：无效的语音组件下载主机");
  }
  if (isIP(stripped) !== 0) {
    if (isPrivateOrReservedIp(stripped)) {
      throw new Error(`安全拦截：禁止从内网或保留地址下载语音组件（${stripped}）`);
    }
    return validated;
  }
  if (
    BLOCKED_SPEECH_HOSTS.has(stripped) ||
    !stripped.includes(".") ||
    BLOCKED_SPEECH_HOST_SUFFIXES.some((suffix) => stripped.endsWith(suffix))
  ) {
    throw new Error(`安全拦截：禁止从本地或内部主机下载语音组件（${stripped}）`);
  }
  return validated;
}

export async function nonEmptyFileExists(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isFile() && s.size > 0;
  } catch {
    return false;
  }
}

export async function getDirectorySizeBytes(targetPath: string): Promise<number> {
  try {
    const info = await stat(targetPath);
    if (!info.isDirectory()) return info.size;
    const entries = await readdir(targetPath, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) {
      const full = join(targetPath, entry.name);
      if (entry.isDirectory()) total += await getDirectorySizeBytes(full);
      else if (entry.isFile()) {
        const s = await stat(full).catch(() => null);
        if (s) total += s.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

export async function safeExtractNpmTarball(tgzPath: string, destDir: string): Promise<void> {
  await safeExtractTarGzArchive(tgzPath, destDir, { stripComponents: 1 });
}

export function parseIntegrityHash(
  integrity: string | undefined
): { algo: "sha512" | "sha256"; encoding: "base64"; expected: string } | null {
  if (!integrity) return null;
  const firstToken = integrity.trim().split(/\s+/)[0] ?? "";
  if (firstToken.startsWith("sha512-")) {
    const digest = firstToken.slice("sha512-".length);
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(digest) && Buffer.from(digest, "base64").length === 64) {
      return { algo: "sha512", encoding: "base64", expected: digest };
    }
  }
  if (firstToken.startsWith("sha256-")) {
    const digest = firstToken.slice("sha256-".length);
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(digest) && Buffer.from(digest, "base64").length === 32) {
      return { algo: "sha256", encoding: "base64", expected: digest };
    }
  }
  return null;
}

/**
 * Atomically swaps one or more staged sibling directories into their destination paths.
 * If any step fails midway, all previously swapped destinations are rolled back before rethrowing.
 * Replaced destination directories are moved to System Trash only after all swaps succeed.
 */
export async function atomicSwapDirectoryPair(
  pairs: ReadonlyArray<{ stageDir: string; destDir: string }>
): Promise<void> {
  const swapped: Array<{ stageDir: string; destDir: string; backupDir: string | null }> = [];
  try {
    for (const pair of pairs) {
      const resolvedDest = resolve(pair.destDir);
      const parentDir = dirname(resolvedDest);
      await mkdir(parentDir, { recursive: true });
      const existing = await lstat(resolvedDest).catch(() => null);
      let backupDir: string | null = null;
      if (existing) {
        backupDir = join(parentDir, `.veloom-swap-bak-${randomUUID().slice(0, 8)}`);
        await renameWithWinRetry(resolvedDest, backupDir);
      }
      try {
        await renameWithWinRetry(pair.stageDir, resolvedDest);
      } catch (err) {
        if (backupDir) {
          await renameWithWinRetry(backupDir, resolvedDest).catch(() => {});
        }
        throw err;
      }
      swapped.push({ stageDir: pair.stageDir, destDir: resolvedDest, backupDir });
    }
  } catch (err) {
    for (let i = swapped.length - 1; i >= 0; i -= 1) {
      const item = swapped[i]!;
      await renameWithWinRetry(item.destDir, item.stageDir).catch(() => {});
      if (item.backupDir) {
        await renameWithWinRetry(item.backupDir, item.destDir).catch(() => {});
      }
    }
    throw err;
  }
  for (const item of swapped) {
    if (item.backupDir) {
      await moveToSystemTrash(item.backupDir).catch(() => {});
    }
  }
}
