import { createHash, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { extname, join } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import {
  isPrivateOrReservedIp,
  pinnedWebSocketOptions,
  pinPublicWebRoute,
  publicWebHostname,
  type PublicWebRoute,
} from "./PublicWebDns.js";

const DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const DEFAULT_NEGATIVE_TTL_MS = 60 * 1000; // 1 minute
const DEFAULT_MAX_MEMORY_ENTRIES = 256;
const DEFAULT_MAX_MEMORY_BYTES = 8 * 1024 * 1024; // 8 MiB
const DEFAULT_MAX_DISK_ENTRIES = 500;
const DEFAULT_MAX_DISK_BYTES = 25 * 1024 * 1024; // 25 MiB
const DEFAULT_FETCH_TIMEOUT_MS = 8000;
const DEFAULT_ROUTE_CACHE_TTL_MS = 60 * 1000; // 60 seconds
const MAX_ROUTE_CACHE_ENTRIES = 256;
const DEFAULT_MAX_ICON_BYTES = 512 * 1024; // 512 KiB
const MAX_CANDIDATES_PER_REQUEST = 4;

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
};

const KNOWN_EXTS = Object.keys(EXT_TO_MIME);

export interface CachedIconResult {
  bytes: Buffer;
  contentType: string;
  cacheStatus: "hit-mem" | "hit-disk" | "stale" | "miss";
}

interface MemoryCacheEntry {
  bytes: Buffer;
  contentType: string;
  cachedAt: number;
}

export type IconLookupAddressesFn = (hostname: string) => Promise<Array<{ address: string }>>;

export interface PluginIconCacheOptions {
  cacheDir: string;
  fetchImpl?: typeof fetch;
  lookupImpl?: IconLookupAddressesFn;
  pinResolvedIp?: boolean;
  ttlMs?: number;
  negativeTtlMs?: number;
  maxMemoryEntries?: number;
  maxMemoryBytes?: number;
  maxDiskEntries?: number;
  maxDiskBytes?: number;
  fetchTimeoutMs?: number;
  maxIconBytes?: number;
  now?: () => number;
}

async function defaultIconDnsLookup(hostname: string): Promise<Array<{ address: string }>> {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({ address: entry.address }));
}

export function isSafeRemoteIconUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const cleanHost = parsed.hostname
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.$/, "");
  if (!cleanHost) return null;
  if (isIP(cleanHost) !== 0) {
    return isPrivateOrReservedIp(cleanHost) ? null : parsed;
  }
  return publicWebHostname(cleanHost) ? parsed : null;
}

async function pinnedDirectHttpsGet(
  targetUrl: URL,
  route: PublicWebRoute,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxBytes: number
): Promise<{ status: number; headers: Headers; bytes: Buffer | null }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpsRequest(
      targetUrl,
      {
        method: "GET",
        ...pinnedWebSocketOptions(targetUrl, route),
        headers,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) respHeaders.set(k, v.join(", "));
          else if (typeof v === "string") respHeaders.set(k, v);
        }
        if (status >= 300 && status < 400) {
          res.resume();
          resolveReq({ status, headers: respHeaders, bytes: null });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          resolveReq({ status, headers: respHeaders, bytes: null });
          return;
        }
        const declaredLen = Number(respHeaders.get("content-length") ?? "");
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          res.destroy();
          resolveReq({ status, headers: respHeaders, bytes: null });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let overflow = false;
        res.on("data", (chunk: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > maxBytes) {
            overflow = true;
            res.destroy();
            resolveReq({ status, headers: respHeaders, bytes: null });
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          if (overflow) return;
          resolveReq({
            status,
            headers: respHeaders,
            bytes: total > 0 ? Buffer.concat(chunks, total) : null,
          });
        });
        res.on("error", (err) => {
          if (overflow) return;
          rejectReq(err);
        });
      }
    );
    req.on("error", rejectReq);
    req.end();
  });
}

async function hasActiveElectronSystemProxy(targetHref: string): Promise<boolean> {
  if (!process.versions.electron) return false;
  try {
    const electronMod = await import("electron");
    const proxy = await electronMod.session?.defaultSession?.resolveProxy(targetHref);
    return Boolean(proxy && !/^\s*DIRECT\s*$/i.test(proxy));
  } catch {
    return false;
  }
}

export function detectIconImageFormat(
  headerContentType: string | null,
  bytes: Buffer
): { contentType: string; ext: string } | null {
  if (!bytes || bytes.length < 4) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { contentType: "image/png", ext: ".png" };
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { contentType: "image/jpeg", ext: ".jpg" };
  }
  // GIF: GIF87a / GIF89a
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString("ascii") === "GIF8") {
    return { contentType: "image/gif", ext: ".gif" };
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { contentType: "image/webp", ext: ".webp" };
  }
  // ICO: 00 00 01 00
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return { contentType: "image/x-icon", ext: ".ico" };
  }
  // AVIF: ....ftypavif / ftypavis
  if (
    bytes.length >= 12 &&
    bytes.subarray(4, 8).toString("ascii") === "ftyp" &&
    /^(?:avif|avis)$/.test(bytes.subarray(8, 12).toString("ascii"))
  ) {
    return { contentType: "image/avif", ext: ".avif" };
  }
  // SVG: XML/SVG markup (reject HTML error pages)
  const head = bytes.subarray(0, Math.min(bytes.length, 512)).toString("utf8").trimStart();
  const normalizedMime = (headerContentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    !/^<!doctype\s+html/i.test(head) &&
    !/^<html[\s>]/i.test(head) &&
    (/^(?:<\?xml[\s\S]{0,200})?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head) ||
      (normalizedMime === "image/svg+xml" && /<svg[\s>]/i.test(head)))
  ) {
    return { contentType: "image/svg+xml", ext: ".svg" };
  }
  return null;
}

export function isSmallGoogleFaviconPng(url: string, contentType: string, bytes: Buffer): boolean {
  if (
    contentType !== "image/png" ||
    (!url.includes("google.com/s2/favicons") && !url.includes("gstatic.com/faviconV2"))
  ) {
    return false;
  }
  // PNG IHDR chunk starts at byte 12 ("IHDR"), width at 16..19, height at 20..23
  if (bytes.length < 24 || bytes.subarray(12, 16).toString("ascii") !== "IHDR") return false;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width <= 16 && height <= 16;
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer | null> {
  const declaredLen = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) {
    const ab = await response.arrayBuffer();
    return ab.byteLength > 0 && ab.byteLength <= maxBytes ? Buffer.from(ab) : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  return Buffer.concat(chunks, total);
}

function sanitizeCandidates(rawUrls: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawUrls) {
    const safe = isSafeRemoteIconUrl(raw);
    if (!safe) continue;
    const href = safe.href;
    if (seen.has(href)) continue;
    seen.add(href);
    out.push(href);
    if (out.length >= MAX_CANDIDATES_PER_REQUEST) break;
  }
  return out;
}

function hashIconKey(candidates: readonly string[]): string {
  return createHash("sha256").update(candidates.join("\n")).digest("hex");
}

export class PluginIconCache {
  private readonly cacheDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly lookupImpl: IconLookupAddressesFn;
  private readonly isDefaultLookup: boolean;
  private readonly pinResolvedIp: boolean;
  private readonly ttlMs: number;
  private readonly negativeTtlMs: number;
  private readonly maxMemoryEntries: number;
  private readonly maxMemoryBytes: number;
  private readonly maxDiskEntries: number;
  private readonly maxDiskBytes: number;
  private readonly fetchTimeoutMs: number;
  private readonly maxIconBytes: number;
  private readonly now: () => number;

  private readonly memory = new Map<string, MemoryCacheEntry>();
  private memoryBytes = 0;
  private readonly negative = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<CachedIconResult | null>>();
  private readonly routeCache = new Map<string, { route: PublicWebRoute; cachedAt: number }>();
  private readonly routeInFlight = new Map<string, Promise<PublicWebRoute | null>>();
  private readonly backgroundRefreshing = new Set<string>();
  private dirEnsured = false;
  private pruning = false;
  private writesSincePrune = 0;

  constructor(options: PluginIconCacheOptions) {
    this.cacheDir = options.cacheDir;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.lookupImpl = options.lookupImpl ?? defaultIconDnsLookup;
    this.isDefaultLookup = !options.lookupImpl;
    const isElectronDefaultFetch = Boolean(
      (options.fetchImpl as { __veloomElectronFetch?: boolean } | undefined)?.__veloomElectronFetch
    );
    this.pinResolvedIp = options.pinResolvedIp ?? (!options.fetchImpl || isElectronDefaultFetch);
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.negativeTtlMs = options.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;
    this.maxMemoryEntries = options.maxMemoryEntries ?? DEFAULT_MAX_MEMORY_ENTRIES;
    this.maxMemoryBytes = options.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES;
    this.maxDiskEntries = options.maxDiskEntries ?? DEFAULT_MAX_DISK_ENTRIES;
    this.maxDiskBytes = options.maxDiskBytes ?? DEFAULT_MAX_DISK_BYTES;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.maxIconBytes = options.maxIconBytes ?? DEFAULT_MAX_ICON_BYTES;
    this.now = options.now ?? (() => Date.now());
  }

  clearNegativeCache(): void {
    this.negative.clear();
    this.routeCache.clear();
  }

  private putMemory(key: string, entry: MemoryCacheEntry): void {
    const existing = this.memory.get(key);
    if (existing) {
      this.memoryBytes -= existing.bytes.length;
      this.memory.delete(key);
    }
    this.memory.set(key, entry);
    this.memoryBytes += entry.bytes.length;
    while (this.memory.size > this.maxMemoryEntries || this.memoryBytes > this.maxMemoryBytes) {
      const oldestKey = this.memory.keys().next().value;
      if (!oldestKey || oldestKey === key) break;
      const oldest = this.memory.get(oldestKey);
      this.memory.delete(oldestKey);
      if (oldest) this.memoryBytes -= oldest.bytes.length;
    }
  }

  private async ensureCacheDir(): Promise<void> {
    if (this.dirEnsured) return;
    await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
    this.dirEnsured = true;
  }

  private async readFromDisk(key: string): Promise<MemoryCacheEntry | null> {
    for (const ext of KNOWN_EXTS) {
      const filePath = join(this.cacheDir, `${key}${ext}`);
      try {
        const info = await stat(filePath);
        if (!info.isFile() || info.size <= 0 || info.size > this.maxIconBytes) continue;
        const bytes = await readFile(filePath);
        const contentType = EXT_TO_MIME[ext];
        if (!contentType) continue;
        return { bytes, contentType, cachedAt: info.mtimeMs };
      } catch {
        // file not present for this extension
      }
    }
    return null;
  }

  private async writeToDisk(key: string, ext: string, bytes: Buffer): Promise<void> {
    await this.ensureCacheDir();
    const targetPath = join(this.cacheDir, `${key}${ext}`);
    const tmpPath = join(this.cacheDir, `.${key}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    try {
      await writeFile(tmpPath, bytes, { mode: 0o600 });
      await renameWithWinRetry(tmpPath, targetPath);
    } catch {
      await rm(tmpPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
      return;
    }
    // If the icon's format changed on refresh, trash any stale sibling extension file
    for (const otherExt of KNOWN_EXTS) {
      if (otherExt === ext) continue;
      const staleSibling = join(this.cacheDir, `${key}${otherExt}`);
      try {
        const info = await stat(staleSibling);
        if (info.isFile()) await moveToSystemTrash(staleSibling).catch(() => {});
      } catch {
        // sibling absent
      }
    }
    this.writesSincePrune += 1;
    if (this.writesSincePrune >= 20) {
      this.writesSincePrune = 0;
      void this.pruneDiskIfNeeded();
    }
  }

  async pruneDiskIfNeeded(): Promise<void> {
    if (this.pruning) return;
    this.pruning = true;
    try {
      const names = await readdir(this.cacheDir).catch(() => [] as string[]);
      const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
      let totalBytes = 0;
      for (const name of names) {
        if (name.startsWith(".")) continue;
        const ext = extname(name).toLowerCase();
        if (!EXT_TO_MIME[ext]) continue;
        const fullPath = join(this.cacheDir, name);
        try {
          const info = await stat(fullPath);
          if (!info.isFile()) continue;
          files.push({ path: fullPath, size: info.size, mtimeMs: info.mtimeMs });
          totalBytes += info.size;
        } catch {
          // ignore race
        }
      }
      if (files.length <= this.maxDiskEntries && totalBytes <= this.maxDiskBytes) return;
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let remainingCount = files.length;
      for (const file of files) {
        if (remainingCount <= this.maxDiskEntries && totalBytes <= this.maxDiskBytes) break;
        await moveToSystemTrash(file.path).catch(() => {});
        remainingCount -= 1;
        totalBytes -= file.size;
      }
    } finally {
      this.pruning = false;
    }
  }

  private putCachedRoute(origin: string, route: PublicWebRoute): void {
    this.routeCache.delete(origin);
    this.routeCache.set(origin, { route, cachedAt: this.now() });
    while (this.routeCache.size > MAX_ROUTE_CACHE_ENTRIES) {
      const oldest = this.routeCache.keys().next().value;
      if (!oldest || oldest === origin) break;
      this.routeCache.delete(oldest);
    }
  }

  private async resolvePinnedIconRoute(safe: URL, signal: AbortSignal): Promise<PublicWebRoute | null> {
    const cleanHost = safe.hostname
      .replace(/^\[|\]$/g, "")
      .toLowerCase()
      .replace(/\.$/, "");
    if (isIP(cleanHost) !== 0) {
      return isPrivateOrReservedIp(cleanHost) ? null : { pinnedAddress: cleanHost };
    }
    if (!this.isDefaultLookup) {
      try {
        const resolved = await this.lookupImpl(cleanHost);
        if (!resolved.length) return null;
        return await pinPublicWebRoute(safe, resolved);
      } catch {
        return null;
      }
    }
    const origin = safe.origin;
    const now = this.now();
    const cached = this.routeCache.get(origin);
    if (cached && now - cached.cachedAt < DEFAULT_ROUTE_CACHE_TTL_MS) {
      this.routeCache.delete(origin);
      this.routeCache.set(origin, cached);
      return cached.route;
    }
    const inflight = this.routeInFlight.get(origin);
    if (inflight) return inflight;

    const routeSignal = AbortSignal.timeout(Math.min(this.fetchTimeoutMs, 6000));
    const pending = (async (): Promise<PublicWebRoute | null> => {
      try {
        const resolved = await this.lookupImpl(cleanHost);
        if (!resolved.length) return null;
        const pinned = await pinPublicWebRoute(safe, resolved, routeSignal);
        this.putCachedRoute(origin, pinned);
        return pinned;
      } catch {
        return null;
      }
    })().finally(() => {
      if (this.routeInFlight.get(origin) === pending) this.routeInFlight.delete(origin);
    });
    this.routeInFlight.set(origin, pending);
    if (signal.aborted) return null;
    return pending;
  }

  private async fetchSafeCandidate(
    candidateUrl: string
  ): Promise<{ bytes: Buffer; contentType: string | null; finalUrl: string } | null> {
    const redirectStatuses = new Set([301, 302, 303, 307, 308]);
    const headers = {
      Accept: "image/avif,image/webp,image/png,image/svg+xml,image/*,*/*;q=0.8",
    };
    let currentUrl = candidateUrl;
    for (let hop = 0; hop <= 4; hop += 1) {
      const safe = isSafeRemoteIconUrl(currentUrl);
      if (!safe) return null;
      const routeSignal = AbortSignal.timeout(Math.min(this.fetchTimeoutMs, 6000));
      const route = await this.resolvePinnedIconRoute(safe, routeSignal);
      if (!route) return null;
      const signal = AbortSignal.timeout(this.fetchTimeoutMs);
      const usePinnedSocket = this.pinResolvedIp && !(await hasActiveElectronSystemProxy(safe.href));
      if (usePinnedSocket) {
        const pinned = await pinnedDirectHttpsGet(safe, route, headers, signal, this.maxIconBytes);
        if (redirectStatuses.has(pinned.status)) {
          const loc = pinned.headers.get("location");
          if (!loc || hop === 4) return null;
          try {
            currentUrl = new URL(loc, safe).href;
          } catch {
            return null;
          }
          continue;
        }
        if (pinned.status < 200 || pinned.status >= 300 || !pinned.bytes) {
          return null;
        }
        return {
          bytes: pinned.bytes,
          contentType: pinned.headers.get("content-type"),
          finalUrl: safe.href,
        };
      }
      const res = await this.fetchImpl(safe.href, {
        method: "GET",
        redirect: "manual",
        signal,
        headers,
      });
      if (redirectStatuses.has(res.status)) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!loc || hop === 4) return null;
        try {
          currentUrl = new URL(loc, safe).href;
        } catch {
          return null;
        }
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      if (res.url && !isSafeRemoteIconUrl(res.url)) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const bytes = await readBoundedBytes(res, this.maxIconBytes);
      if (!bytes) return null;
      return {
        bytes,
        contentType: res.headers.get("content-type"),
        finalUrl: res.url || safe.href,
      };
    }
    return null;
  }

  private async fetchAndStore(key: string, candidates: readonly string[]): Promise<CachedIconResult | null> {
    for (const candidateUrl of candidates) {
      try {
        const fetched = await this.fetchSafeCandidate(candidateUrl);
        if (!fetched) continue;
        const { bytes, contentType, finalUrl } = fetched;
        const detected = detectIconImageFormat(contentType, bytes);
        if (!detected) continue;
        if (
          isSmallGoogleFaviconPng(candidateUrl, detected.contentType, bytes) ||
          isSmallGoogleFaviconPng(finalUrl, detected.contentType, bytes)
        ) {
          continue;
        }

        const entry: MemoryCacheEntry = {
          bytes,
          contentType: detected.contentType,
          cachedAt: this.now(),
        };
        this.negative.delete(key);
        this.putMemory(key, entry);
        await this.writeToDisk(key, detected.ext, bytes);
        return { bytes, contentType: detected.contentType, cacheStatus: "miss" };
      } catch {
        // advance to next candidate
      }
    }
    this.negative.set(key, this.now() + this.negativeTtlMs);
    return null;
  }

  private scheduleBackgroundRefresh(key: string, candidates: readonly string[]): void {
    if (this.backgroundRefreshing.has(key) || this.inFlight.has(key)) return;
    this.backgroundRefreshing.add(key);
    void this.fetchAndStore(key, candidates)
      .catch(() => {})
      .finally(() => {
        this.backgroundRefreshing.delete(key);
      });
  }

  async resolve(candidateUrls: readonly string[]): Promise<CachedIconResult | null> {
    const candidates = sanitizeCandidates(candidateUrls);
    if (candidates.length === 0) return null;
    const key = hashIconKey(candidates);
    const now = this.now();

    // 1. L1 in-memory cache
    const mem = this.memory.get(key);
    if (mem) {
      // Refresh LRU position
      this.memory.delete(key);
      this.memory.set(key, mem);
      if (now - mem.cachedAt < this.ttlMs) {
        return { bytes: mem.bytes, contentType: mem.contentType, cacheStatus: "hit-mem" };
      }
      this.scheduleBackgroundRefresh(key, candidates);
      return { bytes: mem.bytes, contentType: mem.contentType, cacheStatus: "stale" };
    }

    // 2. L2 persistent disk cache
    const disk = await this.readFromDisk(key);
    if (disk) {
      this.putMemory(key, disk);
      if (now - disk.cachedAt < this.ttlMs) {
        return { bytes: disk.bytes, contentType: disk.contentType, cacheStatus: "hit-disk" };
      }
      this.scheduleBackgroundRefresh(key, candidates);
      return { bytes: disk.bytes, contentType: disk.contentType, cacheStatus: "stale" };
    }

    // 3. Short negative cache prevents repeated stalls on broken hosts
    const negUntil = this.negative.get(key);
    if (negUntil !== undefined) {
      if (now < negUntil) return null;
      this.negative.delete(key);
    }

    // 4. Coalesced upstream fetch
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const pending = this.fetchAndStore(key, candidates).finally(() => {
      if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
    });
    this.inFlight.set(key, pending);
    return pending;
  }

  async handleProtocolRequest(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    const primary = url.searchParams.get("u");
    const fallbacks = url.searchParams.getAll("fb");
    const rawCandidates = [primary, ...fallbacks].filter((v): v is string => Boolean(v?.trim()));
    if (rawCandidates.length === 0) {
      return new Response("Bad Request", { status: 400 });
    }

    const result = await this.resolve(rawCandidates);
    if (!result) {
      return new Response("Not Found", {
        status: 404,
        headers: { "Cache-Control": "no-store" },
      });
    }

    const headers: Record<string, string> = {
      "Content-Type": result.contentType,
      "Content-Length": String(result.bytes.length),
      "Cache-Control": "public, max-age=604800, immutable",
      "X-Content-Type-Options": "nosniff",
      "X-Veloom-Icon-Cache": result.cacheStatus,
    };
    if (result.contentType === "image/svg+xml") {
      headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    }
    return new Response(method === "HEAD" ? null : new Uint8Array(result.bytes), {
      status: 200,
      headers,
    });
  }

  warm(
    items: ReadonlyArray<{ logoUrl?: string; logoFallbacks?: string[] }>,
    maxItems = 24,
    concurrency = 4
  ): void {
    const queue: string[][] = [];
    const seenKeys = new Set<string>();
    for (const item of items) {
      if (queue.length >= maxItems) break;
      const candidates = sanitizeCandidates(
        [item.logoUrl, ...(item.logoFallbacks ?? [])].filter((v): v is string => Boolean(v))
      );
      if (candidates.length === 0) continue;
      const key = hashIconKey(candidates);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      queue.push(candidates);
    }
    if (queue.length === 0) return;

    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (cursor < queue.length) {
        const next = queue[cursor++];
        if (!next) break;
        await this.resolve(next).catch(() => {});
      }
    });
    void Promise.allSettled(workers);
  }
}
