import { lookup as dnsLookup } from "node:dns/promises";
import { lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { basename, dirname, extname, join } from "node:path";
import type { BrowserSnapshotElement } from "@veloom/shared/BrowserBridgeTypes.js";
import { isBlockedSensitiveHostPath, isContainedPath } from "@veloom/shared/SecurityRules.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { isPrivateOrReservedIp, verifyPublicWebAddresses } from "./PublicWebDns.js";
import { isBenchmarkAddress, webTunnelSource } from "./PublicWebTunnel.js";

export const ALLOWED_BROWSER_BRIDGE_PARTITION = "persist:veloom-browser";
export const MAX_OPEN_BROWSER_TABS = 12;
export const GUEST_POPUP_USER_GESTURE_WINDOW_MS = 2_000;
export const GUEST_POPUP_RATE_LIMIT_WINDOW_MS = 10_000;
export const GUEST_POPUP_MAX_PER_ORIGIN_WINDOW = 3;
export const GUEST_POPUP_MIN_INTERVAL_MS = 600;

export type BrowserHostScope = "blocked_metadata" | "loopback" | "private_network" | "public";

export interface BrowserHostScopeResult {
  scope: BrowserHostScope;
  host: string;
  reason?: string;
}

const UNSAFE_BROWSER_URL_CHARS_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;
const CLOUD_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);
const PRIVATE_HOST_SUFFIXES = [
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

function parseIpv6ToGroups(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
    const octets = addr
      .slice(lastColon + 1)
      .split(".")
      .map((n) => Number(n));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parseHalf = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const tok of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };
  const left = parseHalf(halves[0]!);
  const right = halves.length === 2 ? parseHalf(halves[1]!) : [];
  if (!left || !right) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function classifyIpv4Scope(ip: string): BrowserHostScope {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return "blocked_metadata";
  }
  const [a, b, c, d] = parts as [number, number, number, number];
  // Link-local / cloud metadata (169.254.0.0/16), Alibaba Cloud IMDS (100.100.100.200),
  // unspecified (0.0.0.0/8), and multicast/reserved (224.0.0.0/4+)
  if (a === 0 || (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200) || a >= 224) {
    return "blocked_metadata";
  }
  if (a === 127) return "loopback";
  return isPrivateOrReservedIp(ip) ? "private_network" : "public";
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function classifyIpAddressScope(rawIp: string): BrowserHostScope {
  const stripped = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const zoneIdx = stripped.indexOf("%");
  const clean = zoneIdx >= 0 ? stripped.slice(0, zoneIdx) : stripped;
  const kind = isIP(clean);
  if (kind === 4) return classifyIpv4Scope(clean);
  if (kind === 6) {
    const g = parseIpv6ToGroups(clean);
    if (!g) return "blocked_metadata";
    const zero6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    // Unspecified ::
    if (zero6 && g[6] === 0 && g[7] === 0) return "blocked_metadata";
    // Loopback ::1
    if (zero6 && g[6] === 0 && g[7] === 1) return "loopback";
    // IPv4-compatible ::a.b.c.d
    if (zero6 && (g[6] !== 0 || g[7] !== 0)) return classifyIpv4Scope(groupsToIpv4(g[6]!, g[7]!));
    // IPv4-mapped ::ffff:a.b.c.d / ::ffff:7f00:1
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return classifyIpv4Scope(groupsToIpv4(g[6]!, g[7]!));
    }
    // IPv4-translated ::ffff:0:a.b.c.d
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return classifyIpv4Scope(groupsToIpv4(g[6]!, g[7]!));
    }
    // NAT64 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return classifyIpv4Scope(groupsToIpv4(g[6]!, g[7]!));
    }
    // 6to4 2002::/16
    if (g[0] === 0x2002) return classifyIpv4Scope(groupsToIpv4(g[1]!, g[2]!));
    // Link-local fe80::/10, multicast ff00::/8, AWS IPv6 IMDS fd00:ec2::254
    if (
      (g[0]! & 0xffc0) === 0xfe80 ||
      (g[0]! & 0xff00) === 0xff00 ||
      (g[0] === 0xfd00 &&
        g[1] === 0x0ec2 &&
        g[2] === 0 &&
        g[3] === 0 &&
        g[4] === 0 &&
        g[5] === 0 &&
        g[6] === 0 &&
        g[7] === 0x0254)
    ) {
      return "blocked_metadata";
    }
    return isPrivateOrReservedIp(clean) ? "private_network" : "public";
  }
  return "blocked_metadata";
}

export function classifyBrowserHostScope(rawUrl: string): BrowserHostScopeResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { scope: "blocked_metadata", host: "", reason: "无效网址" };
  }
  const host = parsed.hostname.trim().toLowerCase().replace(/\.$/, "");
  const stripped = host.replace(/^\[|\]$/g, "");
  if (!stripped) {
    return { scope: "blocked_metadata", host: "", reason: "缺少目标主机" };
  }
  if (CLOUD_METADATA_HOSTS.has(stripped) || stripped.endsWith(".metadata.google.internal")) {
    return { scope: "blocked_metadata", host: stripped, reason: "云元数据地址" };
  }
  if (isIP(stripped) !== 0) {
    const scope = classifyIpAddressScope(stripped);
    return {
      scope,
      host: stripped,
      ...(scope === "blocked_metadata"
        ? { reason: "链路本地、未指定或云元数据地址" }
        : scope === "loopback"
          ? { reason: "本机回环地址" }
          : scope === "private_network"
            ? { reason: "局域网/内网私有地址" }
            : {}),
    };
  }
  if (stripped === "localhost" || stripped.endsWith(".localhost")) {
    return { scope: "loopback", host: stripped, reason: "本机回环主机" };
  }
  if (!stripped.includes(".") || PRIVATE_HOST_SUFFIXES.some((suffix) => stripped.endsWith(suffix))) {
    return { scope: "private_network", host: stripped, reason: "内部或本地网络域名" };
  }
  return { scope: "public", host: stripped };
}

export interface RawCdpAxProperty {
  name?: string;
  value?: { value?: unknown };
}

export interface RawCdpAxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: string };
  backendDOMNodeId?: number;
  properties?: RawCdpAxProperty[];
}

const INTERACTIVE_AX_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
]);

/**
 * Strictly validates that a browser bridge navigation URL uses http: or https: only,
 * rejects embedded credentials / control characters, and unconditionally blocks
 * link-local, unspecified, multicast, and cloud metadata endpoints.
 */
export function assertSafeBrowserNavigationUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || UNSAFE_BROWSER_URL_CHARS_RE.test(trimmed)) {
    throw new Error("无效的网页地址。");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无法解析网址：${trimmed.slice(0, 120)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`安全拦截：内置浏览器仅允许访问 http/https 协议，已拒绝 ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("安全拦截：禁止在网址中内嵌账号密码凭据。");
  }
  const hostScope = classifyBrowserHostScope(parsed.href);
  if (hostScope.scope === "blocked_metadata") {
    throw new Error(
      `安全拦截：禁止内置浏览器访问链路本地、未指定或云元数据地址（${hostScope.host || trimmed}）。`
    );
  }
  return parsed.href;
}

const DNS_TIMEOUT_SENTINEL = Symbol("browser_dns_timeout");
const PROXY_ENV_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

export interface InspectBrowserNavigationOptions {
  proxyActive?: boolean;
  resolveProxyActive?: (url: string) => Promise<boolean>;
  signal?: AbortSignal;
  timeoutMs?: number;
  verifyPublicWeb?: typeof verifyPublicWebAddresses;
  tunnelSource?: typeof webTunnelSource;
}

function addProxyHost(target: Set<string>, rawHost: string): void {
  const clean = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (clean) target.add(clean);
}

export function extractProxyHostsFromPac(pac: string): Set<string> {
  const hosts = new Set<string>();
  for (const rawPart of pac.split(";")) {
    const part = rawPart.trim();
    if (!part || /^DIRECT$/i.test(part)) continue;
    const match = part.match(/^(?:PROXY|HTTPS|HTTP|SOCKS|SOCKS4|SOCKS5)\s+(\[[^\]]+\]|[^:\s]+)(?::\d+)?$/i);
    if (match?.[1]) addProxyHost(hosts, match[1]);
  }
  return hosts;
}

export async function resolveBrowserProxyHostsForUrl(
  targetUrl: string
): Promise<{ proxyActive: boolean; proxyHosts: Set<string> }> {
  const proxyHosts = new Set<string>();
  let envProxyActive = false;
  for (const key of PROXY_ENV_KEYS) {
    const raw = process.env[key]?.trim();
    if (!raw) continue;
    envProxyActive = true;
    try {
      const normalized = raw.includes("://") ? raw : `http://${raw}`;
      addProxyHost(proxyHosts, new URL(normalized).hostname);
    } catch {
      // ignore unparseable proxy env string while still marking proxy active
    }
  }
  if (process.versions.electron) {
    try {
      const { session } = await import("electron");
      const pac = await session.defaultSession?.resolveProxy?.(targetUrl);
      if (typeof pac === "string" && pac.trim() && !/^\s*DIRECT\s*$/i.test(pac)) {
        for (const host of extractProxyHostsFromPac(pac)) proxyHosts.add(host);
        return { proxyActive: true, proxyHosts };
      }
    } catch {
      // fall back to env proxy state
    }
  }
  return { proxyActive: envProxyActive, proxyHosts };
}

export async function isBrowserProxyActiveForUrl(targetUrl: string): Promise<boolean> {
  return (await resolveBrowserProxyHostsForUrl(targetUrl)).proxyActive;
}

export function isBlockedBrowserResponseIp(params: {
  url: string;
  ip?: string;
  approvedPrivateHosts?: ReadonlySet<string>;
  proxyHosts?: ReadonlySet<string>;
  proxyActive?: boolean;
  tunnelVerified?: boolean;
}): { blocked: boolean; scope?: BrowserHostScope; reason?: string } {
  const rawIp = params.ip?.trim();
  if (!rawIp) return { blocked: false };
  const cleanIp = rawIp.toLowerCase().replace(/^\[|\]$/g, "");
  const scope = classifyIpAddressScope(cleanIp);
  if (scope === "blocked_metadata") {
    return {
      blocked: true,
      scope,
      reason: `安全拦截：响应来源 IP（${cleanIp}）属于链路本地、未指定或云元数据地址，已中止访问。`,
    };
  }
  if (scope === "loopback" || scope === "private_network") {
    if (isBenchmarkAddress(cleanIp) && (params.tunnelVerified || params.proxyActive)) {
      return { blocked: false, scope };
    }
    const hostScope = classifyBrowserHostScope(params.url);
    let urlHost = "";
    try {
      urlHost = new URL(params.url).host.toLowerCase();
    } catch {
      urlHost = "";
    }
    if (
      (hostScope.host && params.approvedPrivateHosts?.has(hostScope.host)) ||
      (urlHost && params.approvedPrivateHosts?.has(urlHost))
    ) {
      return { blocked: false, scope };
    }
    if (params.proxyActive && params.proxyHosts?.has(cleanIp)) {
      return { blocked: false, scope };
    }
    return {
      blocked: true,
      scope,
      reason: `安全拦截：响应来源 IP（${cleanIp}）属于未经授权的本机/内网地址，已中止访问。`,
    };
  }
  return { blocked: false, scope };
}

export async function inspectBrowserNavigationTarget(
  rawUrl: string,
  lookupImpl?: (host: string) => Promise<Array<{ address: string }>>,
  options?: InspectBrowserNavigationOptions
): Promise<{ safeUrl: string; host: string; scope: BrowserHostScope; resolvedIp?: string }> {
  const safeUrl = assertSafeBrowserNavigationUrl(rawUrl);
  const base = classifyBrowserHostScope(safeUrl);
  if (base.scope !== "public" || isIP(base.host) !== 0) {
    return { safeUrl, host: base.host, scope: base.scope };
  }
  const checkProxyActive = async (): Promise<boolean> => {
    if (typeof options?.proxyActive === "boolean") return options.proxyActive;
    if (options?.resolveProxyActive)
      return Boolean(await options.resolveProxyActive(safeUrl).catch(() => false));
    return isBrowserProxyActiveForUrl(safeUrl);
  };
  let resolved: Array<{ address: string }>;
  try {
    const lookupPromise = lookupImpl
      ? lookupImpl(base.host)
      : dnsLookup(base.host, { all: true, verbatim: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = options?.timeoutMs ?? 1500;
    const raced = await Promise.race([
      lookupPromise,
      new Promise<typeof DNS_TIMEOUT_SENTINEL>((resolve) => {
        timer = setTimeout(() => resolve(DNS_TIMEOUT_SENTINEL), timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (raced === DNS_TIMEOUT_SENTINEL) {
      throw new Error(`DNS 解析超时（>${timeoutMs}ms）`);
    }
    resolved = raced;
    if (!Array.isArray(resolved) || resolved.length === 0) {
      throw new Error("DNS 未返回有效地址");
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("安全拦截：")) throw err;
    if (await checkProxyActive()) {
      return { safeUrl, host: base.host, scope: "public" };
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `安全拦截：无法核验域名「${base.host}」的 DNS 解析结果（${reason}），且未检测到系统代理，已拒绝访问以防 SSRF。`
    );
  }

  if (resolved.every((entry) => isBenchmarkAddress(entry.address))) {
    const verifyFn = options?.verifyPublicWeb ?? verifyPublicWebAddresses;
    const tunnelFn = options?.tunnelSource ?? webTunnelSource;
    const verifyTimeout = AbortSignal.timeout(4000);
    const verifySignal = options?.signal ? AbortSignal.any([options.signal, verifyTimeout]) : verifyTimeout;
    const proxyActive = await checkProxyActive();
    let verifiedEntries = resolved;
    try {
      verifiedEntries = await verifyFn(new URL(safeUrl), resolved, verifySignal);
    } catch (err) {
      const tunnelSrc = await tunnelFn(resolved[0]!.address, verifySignal).catch(() => undefined);
      if (tunnelSrc || proxyActive) {
        return { safeUrl, host: base.host, scope: "public" };
      }
      if (err instanceof Error && err.message.startsWith("安全拦截：")) throw err;
      throw new Error(
        `安全拦截：域名「${base.host}」返回保留基准地址（${resolved[0]!.address}），未能核实公网解析且未检测到已核验的代理/TUN，已拒绝访问。`
      );
    }
    if (verifiedEntries.every((entry) => isBenchmarkAddress(entry.address))) {
      const tunnelSrc = await tunnelFn(resolved[0]!.address, verifySignal).catch(() => undefined);
      if (tunnelSrc || proxyActive) {
        return { safeUrl, host: base.host, scope: "public" };
      }
      throw new Error(
        `安全拦截：域名「${base.host}」解析至 Fake-IP/保留基准地址（${resolved[0]!.address}），未检测到已核验的代理/TUN 或公网 DNS 核实结果，已拒绝访问。`
      );
    }
    resolved = verifiedEntries;
  }

  for (const entry of resolved) {
    const ipScope = classifyIpAddressScope(entry.address);
    if (ipScope === "blocked_metadata") {
      throw new Error(
        `安全拦截：域名「${base.host}」解析至链路本地、未指定或云元数据地址（${entry.address}），已拒绝访问。`
      );
    }
    if (ipScope === "loopback" || ipScope === "private_network") {
      return { safeUrl, host: base.host, scope: ipScope, resolvedIp: entry.address };
    }
  }
  return { safeUrl, host: base.host, scope: "public" };
}

export interface GuestPopupEvaluationInput {
  guestId: number;
  targetUrl: string;
  sourceUrl?: string;
  activeBrowserTabCount: number;
  mainWindowActive: boolean;
  guestFocused: boolean;
  isPreviewPartition?: boolean;
  now?: number;
}

export type GuestPopupEvaluationResult =
  { allowed: true; safeUrl: string } | { allowed: false; reason: string };

/**
 * Prevents background `<webview>` popup floods and UI focus hijacking by requiring
 * a fresh physical user gesture on the originating visible/focused guest, enforcing
 * per-origin rate limiting, blocking SSRF/cross-zone escalations, and capping open tabs.
 */
export class GuestPopupGuard {
  private readonly lastGestureByGuest = new Map<number, number>();
  private readonly popupTimestampsByOrigin = new Map<string, number[]>();

  recordUserGesture(guestId: number, now = Date.now()): void {
    this.lastGestureByGuest.set(guestId, now);
  }

  clearGuest(guestId: number): void {
    this.lastGestureByGuest.delete(guestId);
  }

  evaluatePopup(input: GuestPopupEvaluationInput): GuestPopupEvaluationResult {
    const now = input.now ?? Date.now();
    if (input.isPreviewPartition) {
      return { allowed: false, reason: "preview_partition_blocked" };
    }
    if (!input.mainWindowActive) {
      return { allowed: false, reason: "main_window_inactive" };
    }
    const lastGesture = this.lastGestureByGuest.get(input.guestId) ?? 0;
    const gestureAge = now - lastGesture;
    if (!lastGesture || gestureAge < 0 || gestureAge > GUEST_POPUP_USER_GESTURE_WINDOW_MS) {
      return { allowed: false, reason: "missing_user_gesture" };
    }
    if (!input.guestFocused && gestureAge > 1_000) {
      return { allowed: false, reason: "guest_not_focused" };
    }
    if (input.activeBrowserTabCount >= MAX_OPEN_BROWSER_TABS) {
      return { allowed: false, reason: "max_tabs_reached" };
    }

    let safeUrl: string;
    try {
      safeUrl = assertSafeBrowserNavigationUrl(input.targetUrl);
    } catch {
      return { allowed: false, reason: "unsafe_target_url" };
    }

    const targetScope = classifyBrowserHostScope(safeUrl);
    const sourceScope = input.sourceUrl ? classifyBrowserHostScope(input.sourceUrl) : null;
    if (
      sourceScope &&
      sourceScope.scope === "public" &&
      (targetScope.scope === "loopback" || targetScope.scope === "private_network")
    ) {
      return { allowed: false, reason: "cross_zone_private_popup_blocked" };
    }

    let rateOrigin = "unknown";
    try {
      rateOrigin = input.sourceUrl ? new URL(input.sourceUrl).origin : new URL(safeUrl).origin;
    } catch {
      rateOrigin = `guest:${input.guestId}`;
    }
    const recent = (this.popupTimestampsByOrigin.get(rateOrigin) ?? []).filter(
      (ts) => now - ts >= 0 && now - ts < GUEST_POPUP_RATE_LIMIT_WINDOW_MS
    );
    const lastTs = recent[recent.length - 1] ?? 0;
    if (lastTs > 0 && now - lastTs < GUEST_POPUP_MIN_INTERVAL_MS) {
      this.popupTimestampsByOrigin.set(rateOrigin, recent);
      return { allowed: false, reason: "popup_cooldown" };
    }
    if (recent.length >= GUEST_POPUP_MAX_PER_ORIGIN_WINDOW) {
      this.popupTimestampsByOrigin.set(rateOrigin, recent);
      return { allowed: false, reason: "origin_rate_limited" };
    }

    recent.push(now);
    this.popupTimestampsByOrigin.set(rateOrigin, recent);
    // Consume the gesture token so a single click cannot spawn multiple popups in one handler
    this.lastGestureByGuest.delete(input.guestId);
    return { allowed: true, safeUrl };
  }
}

export type BrowserHighRiskCategory = "payment" | "delete" | "publish" | "credential" | "upload";

export interface BrowserRiskClassification {
  highRisk: boolean;
  category?: BrowserHighRiskCategory;
  reason?: string;
}

const CREDENTIAL_TERMS = [
  "password",
  "passwd",
  "passcode",
  "secret",
  "token",
  "2fa",
  "otp",
  "sign in",
  "log in",
  "login",
  "signin",
  "密码",
  "口令",
  "验证码",
  "登录",
  "登入",
  "授权登录",
];

const PAYMENT_TERMS = [
  "pay now",
  "checkout",
  "place order",
  "confirm payment",
  "purchase",
  "buy now",
  "transfer",
  "withdraw",
  "recharge",
  "支付",
  "立即付款",
  "确认付款",
  "下单",
  "结算",
  "确认购买",
  "转账",
  "充值",
  "打款",
];

const DELETE_TERMS = [
  "delete",
  "remove",
  "remove all",
  "clear all",
  "destroy",
  "purge",
  "deactivate",
  "close account",
  "revoke",
  "删除",
  "彻底删除",
  "清空",
  "注销",
  "销毁",
  "移除",
  "移除全部",
  "作废",
  "撤回",
  "撤销授权",
];

const PUBLISH_TERMS = [
  "publish",
  "broadcast",
  "send email",
  "send message",
  "submit order",
  "post reply",
  "confirm send",
  "发布",
  "群发",
  "外发",
  "发送邮件",
  "发送消息",
  "确认发送",
  "提交审批",
  "对外发布",
];

const PUBLISH_CLICK_WORDS = new Set([
  "send",
  "submit",
  "post",
  "reply",
  "发送",
  "提交",
  "回复",
  "发帖",
  "评论",
]);

const AUTH_URL_RE = /\/(?:login|signin|sign-in|log-in|auth|oauth|sso|passport|verify|2fa|otp)(?:[/?#]|$)/i;

const UPLOAD_TERMS = ["upload", "choose file", "select file", "attach file", "上传", "选择文件", "上传附件"];

function includesAnyTerm(haystack: string, terms: readonly string[]): boolean {
  for (const term of terms) {
    if (haystack.includes(term)) return true;
  }
  return false;
}

function matchesStandaloneClickPublish(elementName: string, intent: string): boolean {
  const tokens = `${elementName} ${intent}`
    .toLowerCase()
    .split(/[\s,.;:!?()[\]{}<>"'/|、，。！？；：]+/)
    .filter(Boolean);
  return tokens.some((tok) => PUBLISH_CLICK_WORDS.has(tok));
}

/**
 * Deterministic high-risk classifier implementing Veloom's tiered browser approval boundary:
 * routine clicks/pagination/filtering/export run smoothly, while payment/delete/publish/credential/upload
 * ALWAYS force a native one-time approval confirmation card.
 */
export function classifyHighRiskBrowserAction(input: {
  action: "click" | "fill" | "select";
  url: string;
  elementRole?: string;
  elementName?: string;
  elementNameCandidates?: readonly string[];
  inputType?: string;
  intent?: string;
}): BrowserRiskClassification {
  const inputType = (input.inputType ?? "").toLowerCase().trim();
  const nameCandidates = Array.from(
    new Set(
      [input.elementName ?? "", ...(input.elementNameCandidates ?? [])].map((s) => s.trim()).filter(Boolean)
    )
  );
  const combined = [...nameCandidates, input.intent ?? "", input.elementRole ?? ""].join(" ").toLowerCase();
  const urlLower = (input.url ?? "").toLowerCase();

  if (
    inputType === "password" ||
    includesAnyTerm(combined, CREDENTIAL_TERMS) ||
    (AUTH_URL_RE.test(urlLower) && (input.action === "fill" || input.action === "click"))
  ) {
    return {
      highRisk: true,
      category: "credential",
      reason: "涉及登录或凭据输入（建议使用人工接管在右栏亲手完成）",
    };
  }
  if (inputType === "file" || includesAnyTerm(combined, UPLOAD_TERMS)) {
    return {
      highRisk: true,
      category: "upload",
      reason: "涉及本地文件上传",
    };
  }
  if (
    includesAnyTerm(combined, PAYMENT_TERMS) ||
    (input.action === "click" &&
      (urlLower.includes("checkout") || urlLower.includes("payment") || urlLower.includes("cashier")) &&
      (combined.includes("confirm") ||
        combined.includes("submit") ||
        combined.includes("确认") ||
        combined.includes("提交")))
  ) {
    return {
      highRisk: true,
      category: "payment",
      reason: "涉及支付、下单或资金流转",
    };
  }
  if (includesAnyTerm(combined, DELETE_TERMS)) {
    return {
      highRisk: true,
      category: "delete",
      reason: "涉及删除、清空或注销等不可逆操作",
    };
  }
  if (
    includesAnyTerm(combined, PUBLISH_TERMS) ||
    (input.action === "click" &&
      (nameCandidates.length > 0 ? nameCandidates : [""]).some((n) =>
        matchesStandaloneClickPublish(n, input.intent ?? "")
      ))
  ) {
    return {
      highRisk: true,
      category: "publish",
      reason: "涉及对外发送、发布或正式提交",
    };
  }
  return { highRisk: false };
}

/**
 * Filters a CDP Accessibility.getFullAXTree response into a compact numbered list
 * of visible interactive elements (`e1`..`eN`) for low-token reliable agent control.
 */
export function buildCompactAxSnapshot(
  nodes: readonly RawCdpAxNode[],
  maxElements = 120
): { elements: BrowserSnapshotElement[]; summaryText: string } {
  const limit = Math.max(10, Math.min(250, Math.floor(maxElements)));
  const elements: BrowserSnapshotElement[] = [];
  const seenDomIds = new Set<number>();

  for (const node of nodes) {
    if (elements.length >= limit) break;
    if (!node || node.ignored) continue;
    const role = typeof node.role?.value === "string" ? node.role.value.toLowerCase() : "";
    if (!INTERACTIVE_AX_ROLES.has(role)) continue;
    const domId = typeof node.backendDOMNodeId === "number" ? node.backendDOMNodeId : 0;
    if (domId <= 0 || seenDomIds.has(domId)) continue;

    const propMap = new Map<string, unknown>();
    for (const p of node.properties ?? []) {
      if (p?.name) propMap.set(p.name, p.value?.value);
    }
    if (propMap.get("hidden") === true) continue;

    const rawName = typeof node.name?.value === "string" ? node.name.value.replace(/\s+/g, " ").trim() : "";
    const rawValue =
      typeof node.value?.value === "string" ? node.value.value.replace(/\s+/g, " ").trim() : "";
    const isInputRole =
      role === "textbox" || role === "searchbox" || role === "combobox" || role === "spinbutton";
    if (!rawName && !rawValue && !isInputRole) continue;

    seenDomIds.add(domId);
    const ref = `e${elements.length + 1}`;
    const el: BrowserSnapshotElement = {
      ref,
      role,
      name: rawName.slice(0, 120),
      backendDOMNodeId: domId,
      ...(rawValue ? { value: rawValue.slice(0, 120) } : {}),
      ...(propMap.get("focused") === true ? { focused: true } : {}),
      ...(propMap.get("disabled") === true ? { disabled: true } : {}),
      ...(propMap.get("checked") === true || propMap.get("checked") === "true" ? { checked: true } : {}),
    };
    elements.push(el);
  }

  const lines = elements.map((el) => {
    const flags: string[] = [];
    if (el.focused) flags.push("focused");
    if (el.disabled) flags.push("disabled");
    if (el.checked) flags.push("checked");
    if (el.value) flags.push(`value=${JSON.stringify(el.value)}`);
    const suffix = flags.length > 0 ? ` (${flags.join(", ")})` : "";
    return `[${el.ref}] ${el.role} ${JSON.stringify(el.name || "")}${suffix}`;
  });

  return {
    elements,
    summaryText: lines.join("\n"),
  };
}

export function sanitizeBrowserDownloadFilename(rawFileName: string): string {
  let cleaned = basename(rawFileName || "download")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .trim();
  if (!cleaned) cleaned = "download";
  if (WINDOWS_RESERVED_DEVICE_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  if (cleaned.length > 120) {
    const ext = extname(cleaned);
    if (ext && ext.length < 120) {
      const stem = cleaned.slice(0, -ext.length);
      cleaned = `${stem.slice(0, Math.max(1, 120 - ext.length))}${ext}`;
    } else {
      cleaned = cleaned.slice(0, 120);
    }
  }
  return cleaned || "download";
}

export function buildInboxDownloadTarget(
  projectRoot: string,
  rawFileName: string,
  existingNames: ReadonlySet<string> = new Set()
): { absPath: string; relativePath: string; fileName: string } {
  const safe = sanitizeBrowserDownloadFilename(rawFileName);
  const ext = extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  let candidate = safe;
  let seq = 2;
  while (existingNames.has(candidate.toLowerCase())) {
    candidate = `${stem}_${seq}${ext}`;
    seq += 1;
  }
  const relativePath = `${SPACE_INBOX_DIR_NAME}/${candidate}`;
  return {
    absPath: join(projectRoot, SPACE_INBOX_DIR_NAME, candidate),
    relativePath,
    fileName: candidate,
  };
}

/**
 * Synchronously validates `<projectRoot>/待整理文件` against symlink escapes and
 * sensitive host paths before allowing Electron's `will-download` auto-save.
 * Returns `null` on any boundary or symlink violation so the caller falls back
 * to `{ managed: false }` (system save dialog).
 */
export function resolveSafeManagedInboxDownload(
  projectRoot: string,
  rawFileName: string,
  reservedDownloadPaths: ReadonlySet<string>,
  dataDir?: string | null
): { absPath: string; relativePath: string; fileName: string } | null {
  try {
    const realRoot = realpathSync(projectRoot);
    const inboxDir = join(projectRoot, SPACE_INBOX_DIR_NAME);
    let inboxExists = false;
    try {
      const preStat = lstatSync(inboxDir);
      if (preStat.isSymbolicLink() || !preStat.isDirectory()) return null;
      inboxExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
    }
    if (!inboxExists) {
      mkdirSync(inboxDir, { recursive: false });
    }
    const postStat = lstatSync(inboxDir);
    if (postStat.isSymbolicLink() || !postStat.isDirectory()) return null;
    const realInbox = realpathSync(inboxDir);
    if (!isContainedPath(realInbox, realRoot)) return null;
    if (isBlockedSensitiveHostPath({ realTargetPath: realInbox, dataDir }).blocked) return null;

    const diskNames = new Set(readdirSync(realInbox).map((name) => name.toLowerCase()));
    const fold = (p: string) =>
      process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p;
    const normInbox = fold(inboxDir);
    const normRealInbox = fold(realInbox);
    for (const reserved of reservedDownloadPaths) {
      const dir = fold(dirname(reserved));
      if (dir === normInbox || dir === normRealInbox) {
        diskNames.add(basename(reserved).toLowerCase());
      }
    }

    const target = buildInboxDownloadTarget(projectRoot, rawFileName, diskNames);
    const realCandidate = join(realInbox, target.fileName);
    if (!isContainedPath(realCandidate, realInbox) || !isContainedPath(realCandidate, realRoot)) {
      return null;
    }
    if (isBlockedSensitiveHostPath({ realTargetPath: realCandidate, dataDir }).blocked) return null;
    try {
      if (lstatSync(realCandidate).isSymbolicLink()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
    }
    return target;
  } catch {
    return null;
  }
}
