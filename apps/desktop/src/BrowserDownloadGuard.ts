import { extname } from "node:path";
import type { DownloadItem } from "electron";
import { classifyBrowserHostScope, resolveSafeManagedInboxDownload } from "./BrowserBridgePolicy.js";

export const MAX_MANAGED_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export const DANGEROUS_DOWNLOAD_EXTS: ReadonlySet<string> = new Set([
  ".dmg",
  ".pkg",
  ".exe",
  ".msi",
  ".bat",
  ".cmd",
  ".ps1",
  ".sh",
  ".command",
  ".app",
  ".vbs",
  ".jar",
  ".scr",
  ".com",
  ".pif",
  ".reg",
  ".hta",
  ".lnk",
  ".html",
  ".htm",
  ".svg",
]);

export function validateManagedBrowserDownload(
  filename: string,
  totalBytes: number
): { allowed: boolean; reason?: string } {
  const trimmed = filename.trim();
  const ext = extname(trimmed).toLowerCase();
  if (ext && DANGEROUS_DOWNLOAD_EXTS.has(ext)) {
    return { allowed: false, reason: `disallowed_ext:${ext}` };
  }
  // Check double-extension tricks like "report.pdf.exe" or trailing dots/spaces stripped by Windows.
  const stripped = trimmed.replace(/[. ]+$/, "");
  const strippedExt = extname(stripped).toLowerCase();
  if (strippedExt && DANGEROUS_DOWNLOAD_EXTS.has(strippedExt)) {
    return { allowed: false, reason: `disallowed_ext:${strippedExt}` };
  }
  if (Number.isFinite(totalBytes) && totalBytes > MAX_MANAGED_DOWNLOAD_BYTES) {
    return { allowed: false, reason: `exceeds_size_cap:${totalBytes}` };
  }
  return { allowed: true };
}

/**
 * Synchronous SSRF guard for `persist:veloom-browser` subresources and subframes.
 * Always blocks cloud metadata/link-local hosts and unknown schemes; blocks loopback
 * and private RFC1918/ULA hosts unless explicitly present in `approvedPrivateHosts`.
 */
export function isBlockedBrowserSubresourceUrl(
  rawUrl: string,
  approvedPrivateHosts?: ReadonlySet<string>
): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return true;
  if (
    trimmed === "about:blank" ||
    trimmed.startsWith("about:srcdoc") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("blob:")
  ) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return true;
  }
  const scope = classifyBrowserHostScope(trimmed);
  if (!scope.host || scope.scope === "blocked_metadata") {
    return true;
  }
  if (scope.scope === "loopback" || scope.scope === "private_network") {
    if (approvedPrivateHosts?.has(scope.host) || approvedPrivateHosts?.has(parsed.host.toLowerCase())) {
      return false;
    }
    return true;
  }
  return false;
}

export function routeManagedBrowserDownload(params: {
  projectRoot: string;
  item: DownloadItem;
  reservedPaths: Set<string>;
  onSaved: (absPath: string, relativePath: string) => void;
}): { managed: boolean; blocked?: boolean; reason?: string; savePath?: string; relativePath?: string } {
  const filename = params.item.getFilename();
  const totalBytes = typeof params.item.getTotalBytes === "function" ? params.item.getTotalBytes() : 0;
  const guard = validateManagedBrowserDownload(filename, totalBytes);
  if (!guard.allowed) {
    try {
      params.item.cancel();
    } catch {
      // ignore cancel error
    }
    return { managed: false, blocked: true, reason: guard.reason };
  }
  const target = resolveSafeManagedInboxDownload(params.projectRoot, filename, params.reservedPaths);
  if (!target) return { managed: false };
  const targetGuard = validateManagedBrowserDownload(target.fileName, totalBytes);
  if (!targetGuard.allowed) {
    try {
      params.item.cancel();
    } catch {
      // ignore cancel error
    }
    return { managed: false, blocked: true, reason: targetGuard.reason };
  }
  try {
    params.reservedPaths.add(target.absPath);
    params.item.setSavePath(target.absPath);
    params.item.on("updated", () => {
      const received =
        typeof params.item.getReceivedBytes === "function" ? params.item.getReceivedBytes() : 0;
      if (Number.isFinite(received) && received > MAX_MANAGED_DOWNLOAD_BYTES) {
        try {
          params.item.cancel();
        } catch {
          // ignore
        }
      }
    });
    params.item.once("done", (_event, state) => {
      params.reservedPaths.delete(target.absPath);
      if (state === "completed") {
        params.onSaved(target.absPath, target.relativePath);
      }
    });
    return { managed: true, savePath: target.absPath, relativePath: target.relativePath };
  } catch {
    params.reservedPaths.delete(target.absPath);
    return { managed: false };
  }
}
