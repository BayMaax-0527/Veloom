import { extname } from "node:path";
import type { DownloadItem } from "electron";
import { resolveSafeManagedInboxDownload } from "./BrowserBridgePolicy.js";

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

function normalizeHost(rawHost: string): string {
  const lower = rawHost.trim().toLowerCase().replace(/\.+$/, "");
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

function isCloudMetadataOrLinkLocalHost(host: string): boolean {
  if (host === "169.254.169.254" || host === "100.100.100.200") return true;
  if (host.startsWith("169.254.")) return true;
  if (host === "metadata.google.internal" || host === "metadata.goog") return true;
  if (host === "fd00:ec2::254" || host.startsWith("fe80:")) return true;
  if (host.startsWith("::ffff:169.254.") || host === "::ffff:100.100.100.200") return true;
  return false;
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "127.0.0.1" || host.startsWith("127.") || host === "0.0.0.0") return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "::") return true;
  if (host.startsWith("::ffff:127.") || host === "::ffff:0.0.0.0") return true;
  return false;
}

function isPrivateNetworkHost(host: string): boolean {
  const clean = host.startsWith("::ffff:") ? host.slice(7) : host;
  if (/^10\.\d+\.\d+\.\d+$/.test(clean) || /^192\.168\.\d+\.\d+$/.test(clean)) return true;
  const m172 = /^172\.(\d+)\.\d+\.\d+$/.exec(clean);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  const m100 = /^100\.(\d+)\.\d+\.\d+$/.exec(clean);
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  return false;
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
  const host = normalizeHost(parsed.hostname);
  if (!host) return true;
  if (isCloudMetadataOrLinkLocalHost(host)) {
    return true;
  }
  if (isLoopbackHost(host) || isPrivateNetworkHost(host)) {
    if (approvedPrivateHosts?.has(host) || approvedPrivateHosts?.has(parsed.host.toLowerCase())) {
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
