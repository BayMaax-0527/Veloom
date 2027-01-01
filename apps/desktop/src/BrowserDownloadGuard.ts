import { extname } from "node:path";
import type { DownloadItem } from "electron";
import {
  classifyBrowserHostScope,
  type InspectBrowserNavigationOptions,
  inspectBrowserNavigationTarget,
  isBlockedBrowserResponseIp,
  resolveBrowserProxyHostsForUrl,
  resolveSafeManagedInboxDownload,
} from "./BrowserBridgePolicy.js";
import { isBenchmarkAddress, webTunnelSource } from "./PublicWebTunnel.js";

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

const SUBRESOURCE_DNS_CACHE_TTL_MS = 15_000;
const SUBRESOURCE_DNS_CACHE_MAX = 512;
const subresourcePublicHostCache = new Map<string, number>();

export function clearBrowserSubresourceDnsCache(): void {
  subresourcePublicHostCache.clear();
}

function getCachedPublicHostVerdict(host: string, now = Date.now()): boolean {
  const expiresAt = subresourcePublicHostCache.get(host);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    subresourcePublicHostCache.delete(host);
    return false;
  }
  return true;
}

function cachePublicHostVerdict(host: string, now = Date.now()): void {
  if (subresourcePublicHostCache.size >= SUBRESOURCE_DNS_CACHE_MAX) {
    const oldest = subresourcePublicHostCache.keys().next().value;
    if (oldest !== undefined) subresourcePublicHostCache.delete(oldest);
  }
  subresourcePublicHostCache.set(host, now + SUBRESOURCE_DNS_CACHE_TTL_MS);
}

/**
 * Asynchronous DNS-backed SSRF guard for `persist:veloom-browser` subresources, subframes,
 * and redirects. Uses a bounded TTL cache for verified public hosts; frame navigations pass
 * `bypassCache: true` so redirects and DNS rebinding are re-verified on every hop.
 */
export async function isBlockedBrowserSubresourceUrlAsync(
  rawUrl: string,
  approvedPrivateHosts?: ReadonlySet<string>,
  options?: {
    bypassCache?: boolean;
    lookupImpl?: (host: string) => Promise<Array<{ address: string }>>;
    inspectOptions?: InspectBrowserNavigationOptions;
  }
): Promise<{ blocked: boolean; reason?: string }> {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { blocked: true, reason: "安全拦截：空白请求地址。" };
  if (
    trimmed === "about:blank" ||
    trimmed.startsWith("about:srcdoc") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("blob:")
  ) {
    return { blocked: false };
  }
  if (isBlockedBrowserSubresourceUrl(trimmed, approvedPrivateHosts)) {
    return { blocked: true, reason: "安全拦截：禁止访问链路本地、云元数据或未授权的本机/内网地址。" };
  }
  const scope = classifyBrowserHostScope(trimmed);
  if (scope.scope !== "public") {
    return { blocked: false };
  }
  const isIpHost = /^[0-9.]+$/.test(scope.host) || scope.host.includes(":");
  if (isIpHost) return { blocked: false };

  let urlHost = "";
  try {
    urlHost = new URL(trimmed).host.toLowerCase();
  } catch {
    return { blocked: true, reason: "安全拦截：无效的请求地址。" };
  }
  if (approvedPrivateHosts?.has(scope.host) || (urlHost && approvedPrivateHosts?.has(urlHost))) {
    return { blocked: false };
  }
  if (!options?.bypassCache && !options?.lookupImpl && getCachedPublicHostVerdict(scope.host)) {
    return { blocked: false };
  }

  try {
    const inspected = await inspectBrowserNavigationTarget(
      trimmed,
      options?.lookupImpl,
      options?.inspectOptions
    );
    if (inspected.scope === "blocked_metadata") {
      return {
        blocked: true,
        reason: `安全拦截：域名「${inspected.host}」解析至链路本地、未指定或云元数据地址。`,
      };
    }
    if (inspected.scope === "loopback" || inspected.scope === "private_network") {
      if (approvedPrivateHosts?.has(inspected.host) || (urlHost && approvedPrivateHosts?.has(urlHost))) {
        return { blocked: false };
      }
      return {
        blocked: true,
        reason: `安全拦截：域名「${inspected.host}」解析至未授权的本机/内网地址${inspected.resolvedIp ? `（${inspected.resolvedIp}）` : ""}。`,
      };
    }
    if (!options?.lookupImpl) cachePublicHostVerdict(scope.host);
    return { blocked: false };
  } catch (err) {
    return {
      blocked: true,
      reason: err instanceof Error ? err.message : `安全拦截：DNS 校验失败（${scope.host}）。`,
    };
  }
}

export async function evaluateBrowserResponseIp(
  details: { url: string; ip?: string },
  approvedPrivateHosts?: ReadonlySet<string>,
  options?: {
    proxyActive?: boolean;
    proxyHosts?: ReadonlySet<string>;
    tunnelSource?: typeof webTunnelSource;
  }
): Promise<{ blocked: boolean; reason?: string }> {
  const ip = details.ip?.trim();
  if (!ip) return { blocked: false };
  const cleanIp = ip.toLowerCase().replace(/^\[|\]$/g, "");
  const proxyInfo =
    options?.proxyActive !== undefined
      ? { proxyActive: options.proxyActive, proxyHosts: options.proxyHosts ?? new Set<string>() }
      : await resolveBrowserProxyHostsForUrl(details.url);
  let tunnelVerified = false;
  if (isBenchmarkAddress(cleanIp) && !proxyInfo.proxyActive) {
    const tunnelFn = options?.tunnelSource ?? webTunnelSource;
    tunnelVerified = Boolean(await tunnelFn(cleanIp, AbortSignal.timeout(1500)).catch(() => undefined));
  }
  const verdict = isBlockedBrowserResponseIp({
    url: details.url,
    ip: cleanIp,
    approvedPrivateHosts,
    proxyActive: proxyInfo.proxyActive,
    proxyHosts: proxyInfo.proxyHosts,
    tunnelVerified,
  });
  return verdict.blocked ? { blocked: true, reason: verdict.reason } : { blocked: false };
}

export function routeManagedBrowserDownload(params: {
  projectRoot: string;
  dataDir?: string | null;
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
  const target = resolveSafeManagedInboxDownload(
    params.projectRoot,
    filename,
    params.reservedPaths,
    params.dataDir
  );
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
