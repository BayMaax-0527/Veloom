import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { LookupAddressesFn } from "./WorkspaceToolsExtra.js";
import { isPrivateOrReservedIp, verifyPublicWebAddresses } from "./PublicWebDns.js";

const SEARCH_TIMEOUT_MS = 15_000;
const SEARCH_MAX_BYTES = 1024 * 1024;
const SEARCH_MAX_REDIRECTS = 3;
const BLOCKED_CUSTOM_PORTS = new Set([
  21, 22, 23, 25, 53, 69, 110, 111, 135, 137, 138, 139, 143, 389, 445, 465, 587, 636, 993, 995, 1433, 1521,
  2049, 2375, 2376, 2379, 3306, 3389, 5432, 5900, 6379, 9200, 11211, 27017,
]);
const SENSITIVE_AUTH_HEADERS = new Set([
  "authorization",
  "x-subscription-token",
  "x-api-key",
  "api-key",
  "cookie",
  "proxy-authorization",
]);

export interface SearchTargetValidationOptions {
  isCustomEndpoint?: boolean;
  proxyActive?: boolean;
  lookupImpl?: LookupAddressesFn;
}

export interface SearchHttpRequestOptions extends SearchTargetValidationOptions {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  hasSecretHeader?: boolean;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

const defaultLookup: LookupAddressesFn = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((item) => ({ address: item.address }));
};

export async function validateSearchEndpointTarget(
  rawUrl: string,
  options: SearchTargetValidationOptions = {},
  pinnedReaderSignal?: AbortSignal
): Promise<{ url: URL; pinnedAddress?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("无效的搜索服务 URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`搜索地址仅支持 http/https 协议，已拒绝：${parsed.protocol}`);
  }
  if (!options.isCustomEndpoint && parsed.protocol !== "https:") {
    throw new Error(`官方搜索接口必须使用 https 协议，已拒绝：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("拒绝包含内嵌凭据（username/password）的搜索 URL");
  }
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(`无效端口号：${parsed.port}`);
    }
    if (BLOCKED_CUSTOM_PORTS.has(portNum) || (portNum < 1024 && portNum !== 80 && portNum !== 443)) {
      throw new Error(`出于安全限制，拒绝访问受限端口：${portNum}`);
    }
  }
  const host = parsed.hostname.trim().toLowerCase().replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    throw new Error(`出于安全限制，拒绝访问本地或内网搜索地址：${host || rawUrl}`);
  }

  const strippedHost = host.replace(/^\[|\]$/g, "");
  if (isIP(strippedHost) !== 0) {
    if (isPrivateOrReservedIp(strippedHost)) {
      throw new Error(`出于安全限制，拒绝访问内网/保留 IP 搜索地址：${strippedHost}`);
    }
    return { url: parsed, pinnedAddress: strippedHost };
  }

  if (options.proxyActive && options.isCustomEndpoint) {
    throw new Error(
      `代理模式下无法校验自定义搜索地址「${host}」的实际目标 IP，出于安全限制已停用该自定义地址`
    );
  }

  const lookupImpl = options.lookupImpl ?? defaultLookup;
  let resolved: Array<{ address: string }>;
  try {
    resolved = await lookupImpl(host);
  } catch (error) {
    if (options.proxyActive && options.isCustomEndpoint) {
      throw new Error(
        `代理模式下无法校验自定义搜索地址「${host}」的实际目标 IP，出于安全限制已停用该自定义地址`
      );
    }
    if (options.proxyActive) {
      return { url: parsed };
    }
    throw new Error(`搜索域名解析失败 (${host})：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!resolved.length) {
    if (options.proxyActive && options.isCustomEndpoint) {
      throw new Error(`代理模式下未能解析自定义搜索地址「${host}」的目标 IP，出于安全限制已停用该自定义地址`);
    }
    if (options.proxyActive) return { url: parsed };
    throw new Error(`搜索域名未解析出有效地址：${host}`);
  }
  if (pinnedReaderSignal && !options.proxyActive && !options.isCustomEndpoint && !options.lookupImpl)
    resolved = await verifyPublicWebAddresses(parsed, resolved, pinnedReaderSignal);
  for (const entry of resolved) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error(`出于安全限制，搜索域名「${host}」解析到内网/保留地址 (${entry.address})，已拒绝访问`);
    }
  }
  return { url: parsed, pinnedAddress: resolved[0]!.address };
}

async function pinnedDirectRequest(params: {
  targetUrl: URL;
  pinnedAddress: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  maxBytes: number;
}): Promise<{ status: number; headers: Headers; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const isHttps = params.targetUrl.protocol === "https:";
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const family = isIP(params.pinnedAddress) === 6 ? 6 : 4;
    const sniHost = params.targetUrl.hostname.replace(/^\[|\]$/g, "");
    const payloadBuf = params.body !== undefined ? Buffer.from(params.body, "utf8") : undefined;
    const wireHeaders: Record<string, string> = { ...params.headers };
    if (payloadBuf && !Object.keys(wireHeaders).some((k) => k.toLowerCase() === "content-length")) {
      wireHeaders["Content-Length"] = String(payloadBuf.byteLength);
    }
    const req = reqFn(
      params.targetUrl,
      {
        method: params.method,
        agent: false,
        headers: wireHeaders,
        family,
        ...(isHttps && !isIP(sniHost) ? { servername: sniHost } : {}),
        lookup: ((
          _hostname: string,
          opts: { all?: boolean } | number | undefined,
          cb: (...args: unknown[]) => void
        ) => {
          if (typeof opts === "object" && opts?.all) {
            cb(null, [{ address: params.pinnedAddress, family }]);
          } else {
            cb(null, params.pinnedAddress, family);
          }
        }) as NonNullable<Parameters<typeof httpsRequest>[1]["lookup"]>,
        signal: params.signal,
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
          resolve({ status, headers: respHeaders, bodyText: "" });
          return;
        }
        const cap = status >= 400 ? Math.min(params.maxBytes, 16_384) : params.maxBytes;
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        res.on("data", (chunk: Buffer | Uint8Array) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (total + buf.byteLength > cap) {
            const slice = buf.subarray(0, Math.max(0, cap - total));
            if (slice.byteLength > 0) chunks.push(slice);
            total = cap;
            settled = true;
            res.destroy();
            resolve({ status, headers: respHeaders, bodyText: Buffer.concat(chunks).toString("utf8") });
            return;
          }
          chunks.push(buf);
          total += buf.byteLength;
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({ status, headers: respHeaders, bodyText: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", (err) => {
          if (settled || total >= cap) return;
          settled = true;
          reject(err);
        });
      }
    );
    req.on("error", reject);
    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, Math.max(0, maxBytes - total)));
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, val] of Object.entries(headers)) {
    if (!SENSITIVE_AUTH_HEADERS.has(key.toLowerCase())) {
      cleaned[key] = val;
    }
  }
  return cleaned;
}

function hasAnySecretHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((key) => SENSITIVE_AUTH_HEADERS.has(key.toLowerCase()));
}

export async function safeSearchHttpRequest(
  options: SearchHttpRequestOptions
): Promise<{ status: number; headers: Headers; bodyText: string; finalUrl: string }> {
  const timeoutMs = Math.max(1_000, Math.min(30_000, options.timeoutMs ?? SEARCH_TIMEOUT_MS));
  const maxBytes = Math.max(4_096, Math.min(2 * 1024 * 1024, options.maxBytes ?? SEARCH_MAX_BYTES));
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(new Error("网页搜索请求超时")), timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutController.signal])
    : timeoutController.signal;

  const usePinnedDirect = !options.proxyActive && !options.fetchImpl;
  let method: "GET" | "POST" = options.method ?? "GET";
  let body = options.body;
  let headers: Record<string, string> = {
    "User-Agent": "Veloom/1.0 (Public Web Search)",
    ...(options.headers ?? {}),
  };
  const secretBearing = Boolean(options.hasSecretHeader || hasAnySecretHeader(headers));

  try {
    const pinnedReaderSignal = usePinnedDirect ? signal : undefined;
    let target = await validateSearchEndpointTarget(options.url, options, pinnedReaderSignal);
    for (let hop = 0; hop <= SEARCH_MAX_REDIRECTS; hop += 1) {
      signal.throwIfAborted();
      let status = 0;
      let respHeaders: Headers;
      let bodyText = "";

      if (usePinnedDirect && target.pinnedAddress) {
        const res = await pinnedDirectRequest({
          targetUrl: target.url,
          pinnedAddress: target.pinnedAddress,
          method,
          headers,
          body,
          signal,
          maxBytes,
        });
        status = res.status;
        respHeaders = res.headers;
        bodyText = res.bodyText;
      } else {
        const fetchImpl = options.fetchImpl ?? fetch;
        const res = await fetchImpl(target.url.href, {
          method,
          headers,
          ...(method === "POST" && body !== undefined ? { body } : {}),
          redirect: "manual",
          signal,
        });
        status = res.status;
        respHeaders = res.headers;
        if (status >= 300 && status < 400) {
          await res.body?.cancel?.().catch(() => {});
        } else {
          bodyText = await readBoundedText(res, status >= 400 ? Math.min(maxBytes, 16_384) : maxBytes);
        }
      }

      if (status >= 300 && status < 400) {
        const location = respHeaders.get("location");
        if (!location || hop === SEARCH_MAX_REDIRECTS) {
          throw new Error(`搜索请求重定向次数过多或缺少目标地址 (${status})`);
        }
        const nextUrl = new URL(location, target.url);
        if (target.url.protocol === "https:" && nextUrl.protocol !== "https:") {
          throw new Error(`出于安全限制，拒绝搜索请求从 HTTPS 降级重定向至 ${nextUrl.protocol}`);
        }
        const nextHref = nextUrl.href;
        const nextTarget = await validateSearchEndpointTarget(
          nextHref,
          {
            ...options,
            isCustomEndpoint: options.isCustomEndpoint || target.url.origin !== nextUrl.origin,
          },
          pinnedReaderSignal
        );
        if (nextTarget.url.origin !== target.url.origin) {
          if (secretBearing) {
            throw new Error(
              `出于凭据安全保护，已阻止搜索服务跨主机重定向（${target.url.hostname} -> ${nextTarget.url.hostname}）`
            );
          }
          headers = stripSensitiveHeaders(headers);
        }
        if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
          const nextHeaders = { ...headers };
          for (const key of Object.keys(nextHeaders)) {
            if (key.toLowerCase() === "content-type" || key.toLowerCase() === "content-length") {
              delete nextHeaders[key];
            }
          }
          headers = nextHeaders;
        }
        target = nextTarget;
        continue;
      }

      return { status, headers: respHeaders, bodyText, finalUrl: target.url.href };
    }
    throw new Error("搜索请求重定向次数过多");
  } finally {
    clearTimeout(timer);
  }
}
