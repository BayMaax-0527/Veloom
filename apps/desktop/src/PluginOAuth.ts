import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { buildDiscoveryUrls, extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { mcpProbeSummary } from "@veloom/shared/Types.js";
import type { McpOAuthGrant } from "../../../packages/config-store/src/Store.js";
import type {
  McpServerConfig,
  McpTestResult,
  PluginAuthProbeResult,
} from "../../../packages/shared/src/Types.js";
import {
  isPrivateOrReservedIp,
  pinPublicWebRoute,
  pinnedWebSocketOptions,
  type PublicWebRoute,
} from "./PublicWebDns.js";

export type OAuthDnsLookup = (host: string) => Promise<Array<{ address: string }>>;

export interface OAuthDiscoveryResult {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported: string[];
  resource: string;
}

export interface DiscoverRemoteMcpOAuthOptions {
  /** Also check RFC 9728 `/.well-known/oauth-protected-resource` when anonymous `initialize` returns HTTP 200 (e.g. Google Workspace MCPs). */
  checkProtectedResourceOnOk?: boolean;
  /** Configured static OAuth 2.0/2.1 client ID for providers without RFC 7591 Dynamic Client Registration. */
  staticClientId?: string;
  /** Optional DNS lookup implementation for SSRF verification & unit testing. */
  lookupImpl?: OAuthDnsLookup;
  /** Force pinned direct HTTPS socket transport when a public route is resolved. */
  pinResolvedIp?: boolean;
}

type Discovery = {
  requiresAuth: boolean;
  oauth: OAuthDiscoveryResult | null;
  staticOAuth?: Omit<OAuthDiscoveryResult, "registrationEndpoint">;
  detail?: string;
  unavailable?: boolean;
};

const UNSAFE_OAUTH_URL_CHARS_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const BLOCKED_OAUTH_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);
const BLOCKED_OAUTH_INTERNAL_SUFFIXES = [
  ".local",
  ".internal",
  ".localdomain",
  ".arpa",
  ".lan",
  ".home",
  ".corp",
  ".intranet",
  ".private",
  ".onion",
  ".invalid",
];

export function isLoopbackOAuthHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  const stripped = normalized.replace(/^\[|\]$/g, "");
  if (stripped === "localhost" || stripped.endsWith(".localhost") || stripped === "::1") {
    return true;
  }
  return isIP(stripped) === 4 && stripped.startsWith("127.");
}

function isReservedTestHostname(host: string): boolean {
  return (
    host.endsWith(".test") ||
    host.endsWith(".example") ||
    host === "example.com" ||
    host.endsWith(".example.com")
  );
}

// The registered resource may be a local-development server. Its metadata must never downgrade
// an external resource or target private/reserved/metadata/IPv4-mapped-IPv6 endpoints.
export function oauthUrl(raw: unknown, resource?: URL): URL {
  const rawString = raw instanceof URL ? raw.href : raw;
  if (typeof rawString !== "string") throw new Error("缺少授权地址");
  const trimmed = rawString.trim();
  if (!trimmed || trimmed.length > 4096 || UNSAFE_OAUTH_URL_CHARS_RE.test(trimmed)) {
    throw new Error("无效或不安全的授权地址");
  }
  const url = new URL(trimmed);
  const host = url.hostname.trim().toLowerCase().replace(/\.$/, "");
  const stripped = host.replace(/^\[|\]$/g, "");
  const local = isLoopbackOAuthHost(host);
  const resourceLocal = resource ? isLoopbackOAuthHost(resource.hostname) : false;
  if (
    !stripped ||
    url.username ||
    url.password ||
    url.hash ||
    (resource && local && !resourceLocal) ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && local))
  ) {
    throw new Error("授权地址必须使用 HTTPS，本机回环地址可使用 HTTP");
  }
  if (!local) {
    if (isIP(stripped) !== 0) {
      if (isPrivateOrReservedIp(stripped)) {
        throw new Error(`安全拦截：授权地址禁止指向内网、保留或云元数据地址（${stripped}）`);
      }
    } else if (
      BLOCKED_OAUTH_METADATA_HOSTS.has(stripped) ||
      stripped.endsWith(".metadata.google.internal") ||
      !stripped.includes(".") ||
      BLOCKED_OAUTH_INTERNAL_SUFFIXES.some((suffix) => stripped.endsWith(suffix))
    ) {
      throw new Error(`安全拦截：授权地址禁止指向内部或云元数据域名（${stripped}）`);
    }
  }
  return url;
}

export async function resolveSafeOAuthTarget(
  raw: string | URL,
  options?: {
    resource?: URL;
    signal?: AbortSignal;
    lookupImpl?: OAuthDnsLookup;
    allowUnresolvableTestTld?: boolean;
  }
): Promise<{ url: URL; route?: PublicWebRoute }> {
  const url = oauthUrl(raw.toString(), options?.resource);
  const host = url.hostname.trim().toLowerCase().replace(/\.$/, "");
  const stripped = host.replace(/^\[|\]$/g, "");
  if (isLoopbackOAuthHost(host)) {
    return { url };
  }
  if (isIP(stripped) !== 0) {
    return { url, route: { pinnedAddress: stripped } };
  }
  if (options?.allowUnresolvableTestTld && !options?.lookupImpl && isReservedTestHostname(stripped)) {
    // In-memory mock fetchImpl unit tests use RFC 2606 .test/.example hosts; skip OS DNS
    // (which may return ENOTFOUND or local TUN Fake-IPs) while preserving all literal IP/SSRF checks above.
    return { url };
  }
  const lookupImpl =
    options?.lookupImpl ?? (async (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
  let resolved: Array<{ address: string }>;
  try {
    resolved = await lookupImpl(stripped);
  } catch {
    if (options?.allowUnresolvableTestTld && !options?.lookupImpl && isReservedTestHostname(stripped)) {
      return { url };
    }
    throw new Error(`安全拦截：无法核验授权域名「${stripped}」的公网解析地址`);
  }
  if (!resolved.length) {
    if (options?.allowUnresolvableTestTld && !options?.lookupImpl && isReservedTestHostname(stripped)) {
      return { url };
    }
    throw new Error(`安全拦截：授权域名「${stripped}」未解析出有效公网地址`);
  }
  const verificationSignal = options?.lookupImpl ? undefined : options?.signal;
  const route = await pinPublicWebRoute(url, resolved, verificationSignal);
  return { url, route };
}

async function hasSystemProxyForOAuthUrl(targetUrl: URL): Promise<boolean> {
  if (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy
  ) {
    return true;
  }
  if (process.versions.electron) {
    try {
      const { session } = await import("electron");
      const proxy = await session.defaultSession.resolveProxy(targetUrl.href);
      return Boolean(proxy && !/^\s*DIRECT\s*$/i.test(proxy));
    } catch {
      return false;
    }
  }
  return false;
}

function pinnedOAuthHttpsRequest(
  targetUrl: URL,
  route: PublicWebRoute,
  init: RequestInit,
  signal: AbortSignal
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const method = (init.method ?? "GET").toUpperCase();
    const wireHeaders: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      wireHeaders[key] = value;
    });
    const payload =
      typeof init.body === "string"
        ? Buffer.from(init.body, "utf8")
        : init.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : undefined;
    if (payload && !Object.keys(wireHeaders).some((k) => k.toLowerCase() === "content-length")) {
      wireHeaders["Content-Length"] = String(payload.byteLength);
    }
    const req = httpsRequest(
      targetUrl,
      {
        method,
        ...pinnedWebSocketOptions(targetUrl, route),
        headers: wireHeaders,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new Error(`授权服务发生重定向，已中止请求（HTTP ${status}）`));
          return;
        }
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) respHeaders.set(k, v.join(", "));
          else if (typeof v === "string") respHeaders.set(k, v);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        const limit = 512 * 1024 + 1024;
        res.on("data", (chunk: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.byteLength;
          if (size > limit) {
            res.destroy(new Error("授权响应内容过大"));
            return;
          }
          chunks.push(buf);
        });
        res.on("error", reject);
        res.on("end", () => {
          const bodyBytes = Buffer.concat(chunks);
          resolve(
            new Response(status === 204 || status === 304 ? null : bodyBytes, {
              status,
              headers: respHeaders,
            })
          );
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function signalFor(signal: AbortSignal | undefined, ms: number) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function responseText(res: Response, limit: number) {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("响应内容为空");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw new Error("授权响应内容过大");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

const permanent = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);
async function jsonResponse(res: Response): Promise<Record<string, unknown>> {
  if (!res.ok) {
    let oauthError = "";
    try {
      const text = await responseText(res, 4096);
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === "string" && permanent.has(parsed.error.trim().toLowerCase()))
        oauthError = parsed.error.trim().toLowerCase();
    } catch {
      // ignore non-JSON error body
    }
    const err = new Error(
      oauthError ? `服务返回 HTTP ${res.status} (${oauthError})` : `服务返回 HTTP ${res.status}`
    ) as Error & {
      oauthPermanentError?: string;
    };
    if (oauthError) err.oauthPermanentError = oauthError;
    throw err;
  }
  const value = JSON.parse(await responseText(res, 512 * 1024)) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("授权响应格式无效");
  return value as Record<string, unknown>;
}

async function request(
  fetchImpl: typeof fetch,
  url: string | URL,
  init: RequestInit,
  signal?: AbortSignal,
  resource?: URL,
  options?: { lookupImpl?: OAuthDnsLookup; pinResolvedIp?: boolean }
): Promise<Response> {
  const timeoutSignal = signalFor(signal, 7000);
  const isElectronFetch = Boolean(
    (fetchImpl as { __veloomElectronFetch?: boolean } | undefined)?.__veloomElectronFetch
  );
  const isMockFetch = fetchImpl !== globalThis.fetch && !isElectronFetch && !options?.pinResolvedIp;
  const target = await resolveSafeOAuthTarget(url, {
    resource,
    signal: timeoutSignal,
    lookupImpl: options?.lookupImpl,
    allowUnresolvableTestTld: isMockFetch,
  });
  if (
    target.route &&
    target.url.protocol === "https:" &&
    (options?.pinResolvedIp || (!isMockFetch && !(await hasSystemProxyForOAuthUrl(target.url))))
  ) {
    return pinnedOAuthHttpsRequest(target.url, target.route, init, timeoutSignal);
  }
  // Per RFC 9700, OAuth discovery/registration/token/refresh requests must never follow HTTP redirects
  // that could leak authorization codes, refresh tokens, or client credentials.
  const res = await fetchImpl(target.url.href, {
    ...init,
    redirect: "error",
    credentials: "omit",
    signal: timeoutSignal,
  });
  if (res.redirected || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`授权服务发生重定向，已中止请求（HTTP ${res.status}）`);
  }
  return res;
}

export async function discoverRemoteMcpOAuth(
  mcpUrl: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  resourceHeaders?: Record<string, string>,
  options?: DiscoverRemoteMcpOAuthOptions
): Promise<Discovery> {
  const reqOpts = { lookupImpl: options?.lookupImpl, pinResolvedIp: options?.pinResolvedIp };
  let endpoint: URL;
  try {
    endpoint = oauthUrl(mcpUrl);
  } catch {
    return { requiresAuth: false, oauth: null, unavailable: true, detail: "无效或不安全的 Remote MCP 地址" };
  }
  let challenge: ReturnType<typeof extractWWWAuthenticateParams> = {};
  let speculative = false;
  try {
    // Tenant and routing headers belong only to the registered resource. Discover a challenge independently of existing browser or OAuth credentials.
    const headers = new Headers(resourceHeaders);
    for (const field of [
      "authorization",
      "cookie",
      "cookie2",
      "proxy-authorization",
      "proxy-connection",
      "host",
      "connection",
      "content-length",
      "transfer-encoding",
    ])
      headers.delete(field);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", "application/json, text/event-stream");
    let res = await request(
      fetchImpl,
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "veloom-auth-probe", version: "0.1.0" },
          },
        }),
      },
      signal,
      endpoint,
      reqOpts
    );
    if (res.status === 404 || res.status === 405) {
      await res.body?.cancel();
      headers.delete("Content-Type");
      headers.set("Accept", "text/event-stream");
      res = await request(fetchImpl, endpoint, { headers }, signal, endpoint, reqOpts);
    }
    const protectedResource = res.status === 401 || res.status === 403;
    if (!protectedResource) {
      const ok =
        res.ok && /application\/json|text\/event-stream/i.test(res.headers.get("content-type") ?? "");
      await res.body?.cancel();
      if (!ok || !options?.checkProtectedResourceOnOk) {
        return {
          requiresAuth: false,
          oauth: null,
          unavailable: !ok,
          detail: ok ? "服务接受匿名探测" : `无法确认 MCP 服务可用（HTTP ${res.status}）`,
        };
      }
      speculative = true;
    } else {
      challenge = extractWWWAuthenticateParams(res);
      await res.body?.cancel();
    }
  } catch {
    signal?.throwIfAborted();
    return {
      requiresAuth: false,
      oauth: null,
      unavailable: true,
      detail: "无法连接 MCP 服务，请检查地址和网络",
    };
  }

  const suffix = endpoint.pathname === "/" ? "" : endpoint.pathname;
  const urls = new Set(
    [
      challenge.resourceMetadataUrl?.href,
      endpoint.origin + "/.well-known/oauth-protected-resource" + suffix,
      endpoint.origin + "/.well-known/oauth-protected-resource",
    ].filter((url): url is string => !!url)
  );
  let issuers: string[] = [endpoint.origin];
  let resource = endpoint.href;
  let scopes: string[] = [];
  let foundProtectedMetadata = false;
  for (const raw of urls) {
    try {
      const metadataUrl = oauthUrl(raw, endpoint);
      const res = await request(
        fetchImpl,
        metadataUrl,
        { headers: { Accept: "application/json" } },
        signal,
        endpoint,
        reqOpts
      );
      if (!res.ok) {
        await res.body?.cancel();
        continue;
      }
      const doc = await jsonResponse(res);
      if (
        typeof doc.resource !== "string" ||
        !checkResourceAllowed({
          requestedResource: endpoint,
          configuredResource: oauthUrl(doc.resource, endpoint).href,
        })
      ) {
        if (speculative) continue;
        return { requiresAuth: true, oauth: null, detail: "认证元数据与登记的 MCP 资源不匹配" };
      }
      if (!Array.isArray(doc.authorization_servers) || !doc.authorization_servers.length) continue;
      const validIssuers: string[] = [];
      for (const candidateIssuer of doc.authorization_servers) {
        try {
          validIssuers.push(oauthUrl(candidateIssuer, endpoint).href);
        } catch {
          // skip invalid issuer entries while trying remaining authorization servers
        }
      }
      if (!validIssuers.length) continue;
      issuers = Array.from(new Set(validIssuers));
      resource = doc.resource;
      scopes = Array.isArray(doc.scopes_supported)
        ? doc.scopes_supported.filter((s): s is string => typeof s === "string")
        : [];
      foundProtectedMetadata = true;
      break;
    } catch {
      signal?.throwIfAborted();
    }
  }

  if (speculative && !foundProtectedMetadata) {
    return {
      requiresAuth: false,
      oauth: null,
      unavailable: false,
      detail: "服务接受匿名探测",
    };
  }

  let missingRegistration = false;
  let staticOAuth: Omit<OAuthDiscoveryResult, "registrationEndpoint"> | undefined;
  const staticClientId = options?.staticClientId?.trim() || "";
  for (const issuer of issuers) {
    for (const candidate of buildDiscoveryUrls(issuer)) {
      try {
        const discoveryUrl = oauthUrl(candidate.url.href, endpoint);
        const res = await request(
          fetchImpl,
          discoveryUrl,
          { headers: { Accept: "application/json" } },
          signal,
          endpoint,
          reqOpts
        );
        if (!res.ok) {
          await res.body?.cancel();
          continue;
        }
        const doc = await jsonResponse(res);
        if (oauthUrl(doc.issuer, endpoint).href !== new URL(issuer).href) continue;
        if (
          Array.isArray(doc.code_challenge_methods_supported) &&
          !doc.code_challenge_methods_supported.includes("S256")
        )
          continue;
        const authorizationEndpoint = oauthUrl(doc.authorization_endpoint, endpoint).href;
        const tokenEndpoint = oauthUrl(doc.token_endpoint, endpoint).href;
        const scopesSupported = challenge.scope ? challenge.scope.split(/\s+/).filter(Boolean) : scopes;
        if (!doc.registration_endpoint) {
          const candidateOAuth = { authorizationEndpoint, tokenEndpoint, scopesSupported, resource };
          if (!staticOAuth) staticOAuth = candidateOAuth;
          missingRegistration = true;
          continue;
        }
        const oauth: OAuthDiscoveryResult = {
          authorizationEndpoint,
          tokenEndpoint,
          registrationEndpoint: oauthUrl(doc.registration_endpoint, endpoint).href,
          scopesSupported,
          resource,
        };
        return { requiresAuth: true, oauth };
      } catch {
        signal?.throwIfAborted();
      }
    }
  }
  if (staticClientId && staticOAuth) {
    return { requiresAuth: true, oauth: staticOAuth };
  }
  return {
    requiresAuth: true,
    oauth: null,
    ...(staticOAuth ? { staticOAuth } : {}),
    detail: missingRegistration
      ? "目标服务未提供动态客户端注册，请在「配置」中填写 OAuth Client ID（或授权请求头）后再登录"
      : "服务需要认证，未提供可用的 OAuth 配置。可在配置中填写授权请求头。",
  };
}

export async function registerMcpClient(
  oauth: OAuthDiscoveryResult,
  redirectUri: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  options?: { lookupImpl?: OAuthDnsLookup; pinResolvedIp?: boolean }
) {
  if (!oauth.registrationEndpoint) throw new Error("目标服务未提供动态客户端注册，请填写 OAuth Client ID");
  const resource = oauth.resource ? oauthUrl(oauth.resource) : undefined;
  const registrationUrl = oauthUrl(oauth.registrationEndpoint, resource);
  const doc = await jsonResponse(
    await request(
      fetchImpl,
      registrationUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_name: "Veloom Desktop",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      },
      signal,
      resource,
      options
    )
  );
  if (typeof doc.client_id !== "string" || !doc.client_id.trim())
    throw new Error("OAuth 服务未返回客户端标识");
  return doc.client_id;
}

async function exchange(
  form: URLSearchParams,
  tokenEndpoint: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  resource?: URL,
  options?: { lookupImpl?: OAuthDnsLookup; pinResolvedIp?: boolean }
) {
  const safeTokenEndpoint = oauthUrl(tokenEndpoint, resource);
  const doc = await jsonResponse(
    await request(
      fetchImpl,
      safeTokenEndpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: form.toString(),
      },
      signal,
      resource,
      options
    )
  );
  if (
    typeof doc.access_token !== "string" ||
    !doc.access_token.trim() ||
    (doc.token_type !== undefined && String(doc.token_type).toLowerCase() !== "bearer")
  ) {
    throw new Error("授权响应缺少有效的 Bearer 令牌");
  }
  const hasExpiry = doc.expires_in !== undefined && doc.expires_in !== null && doc.expires_in !== "";
  const ttl = hasExpiry ? Number(doc.expires_in) : undefined;
  if (
    ttl !== undefined &&
    (!Number.isFinite(ttl) || ttl < 0 || !Number.isSafeInteger(Math.round(ttl * 1000) + Date.now()))
  ) {
    throw new Error("访问令牌有效期无效");
  }
  return {
    accessToken: doc.access_token,
    expiresAt: ttl === undefined ? undefined : Date.now() + ttl * 1000,
    refreshToken: typeof doc.refresh_token === "string" && doc.refresh_token ? doc.refresh_token : undefined,
  };
}

export async function exchangeMcpAuthorization(
  oauth: OAuthDiscoveryResult,
  clientId: string,
  code: string,
  redirectUri: string,
  verifier: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  clientSecret?: string,
  options?: { lookupImpl?: OAuthDnsLookup; pinResolvedIp?: boolean }
): Promise<McpOAuthGrant> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    resource: oauth.resource,
  });
  const trimmedSecret = clientSecret?.trim();
  if (trimmedSecret) form.set("client_secret", trimmedSecret);
  const resource = oauth.resource ? oauthUrl(oauth.resource) : undefined;
  return {
    ...(await exchange(form, oauth.tokenEndpoint, fetchImpl, signal, resource, options)),
    resource: oauth.resource,
    tokenEndpoint: oauth.tokenEndpoint,
    clientId,
    ...(trimmedSecret ? { clientSecret: trimmedSecret } : {}),
  };
}

export async function refreshRemoteMcpGrant(
  grant: McpOAuthGrant,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  options?: { lookupImpl?: OAuthDnsLookup; pinResolvedIp?: boolean }
): Promise<McpOAuthGrant> {
  if (!grant.refreshToken || !grant.clientId || !grant.tokenEndpoint) throw new Error("该授权需要重新登录");
  try {
    const resource = grant.resource ? oauthUrl(grant.resource) : undefined;
    const endpoint = oauthUrl(grant.tokenEndpoint, resource);
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: grant.refreshToken,
      client_id: grant.clientId,
    });
    if (grant.clientSecret?.trim()) form.set("client_secret", grant.clientSecret.trim());
    if (grant.resource) form.set("resource", grant.resource);
    const next = await exchange(form, endpoint.href, fetchImpl, signal, resource, options);
    return { ...grant, ...next, refreshToken: next.refreshToken ?? grant.refreshToken };
  } catch (error) {
    if (signal?.aborted) throw new DOMException("已取消插件续期", "AbortError");
    const code = (error as { oauthPermanentError?: string } | null)?.oauthPermanentError;
    if (code && permanent.has(code))
      throw Object.assign(new Error("插件授权已失效"), { oauthPermanentError: code });
    throw new Error("插件授权续期失败");
  }
}

export function findMissingStdioEnvKeys(env?: Record<string, string>): string[] {
  if (!env) return [];
  return Object.entries(env)
    .filter(([, value]) => !String(value ?? "").trim())
    .map(([key]) => key);
}

/**
 * Classifies an HTTP Remote MCP server's auth readiness from its connection test and RFC 9728 metadata.
 * Prevents false "ready" states on servers (such as Google Workspace or Shopify MCPs) that allow anonymous
 * `initialize` / `tools/list` while requiring OAuth 2.1 tokens on tool execution, while keeping genuinely
 * anonymous-capable optional-auth servers (such as Context7) ready with an optional login entry.
 */
export async function probeHttpMcpAuthState(params: {
  pluginKey: string;
  target: McpServerConfig;
  tested: McpTestResult;
  fetchImpl: typeof fetch;
  authOptional?: boolean;
  lookupImpl?: OAuthDnsLookup;
}): Promise<PluginAuthProbeResult> {
  const { pluginKey, target, tested, fetchImpl, authOptional, lookupImpl } = params;
  const url = target.url ?? "";
  if (target.credentialsUnavailable) {
    const disc = await discoverRemoteMcpOAuth(url, fetchImpl, undefined, target.headers, {
      staticClientId: target.oauthClientId,
      lookupImpl,
    });
    return {
      pluginKey,
      state: "needs_login",
      detail:
        tested.error || "本地凭据无法读取（如刚切换开发版/打包版或系统钥匙串变更），请重新授权或导入凭据。",
      authUrl: disc.oauth?.authorizationEndpoint ?? disc.staticOAuth?.authorizationEndpoint,
      canOpenLoginWindow: Boolean(disc.oauth),
      requiresOAuthClientConfig: Boolean(!disc.oauth && disc.staticOAuth),
      oauthScopesSupported: disc.oauth?.scopesSupported ?? disc.staticOAuth?.scopesSupported,
    };
  }
  const hasCredentials = Boolean(
    target.hasAuthToken ||
      target.hasOAuthToken ||
      Object.entries(target.headers ?? {}).some(
        ([k, v]) => k.toLowerCase() === "authorization" && Boolean(v.trim())
      )
  );
  if ((tested.ok || tested.connected) && !tested.tools.length)
    return { pluginKey, state: "needs_config", detail: mcpProbeSummary(tested) };
  if (tested.ok) {
    if (hasCredentials) {
      return {
        pluginKey,
        state: "ready",
        detail: "已携带凭据，" + mcpProbeSummary(tested),
      };
    }
    const disc = await discoverRemoteMcpOAuth(url, fetchImpl, undefined, target.headers, {
      checkProtectedResourceOnOk: true,
      staticClientId: target.oauthClientId,
      lookupImpl,
    });
    if (!disc.requiresAuth) {
      return {
        pluginKey,
        state: "ready",
        detail: mcpProbeSummary(tested),
      };
    }
    if (authOptional) {
      return {
        pluginKey,
        state: "ready",
        detail: mcpProbeSummary(tested) + "（支持登录账号提升额度）",
        authUrl: disc.oauth?.authorizationEndpoint ?? disc.staticOAuth?.authorizationEndpoint,
        canOpenLoginWindow: Boolean(disc.oauth),
        oauthScopesSupported: disc.oauth?.scopesSupported ?? disc.staticOAuth?.scopesSupported,
      };
    }
    if (disc.oauth) {
      return {
        pluginKey,
        state: "needs_login",
        detail: `已发现 ${tested.tools.length} 项工具，但尚未登录账号，请点击「登录」完成授权。`,
        authUrl: disc.oauth.authorizationEndpoint,
        canOpenLoginWindow: true,
        oauthScopesSupported: disc.oauth.scopesSupported,
      };
    }
    return {
      pluginKey,
      state: "needs_config",
      detail: disc.detail || "该服务需要登录授权，请先在「配置」中填写 OAuth 凭据或授权请求头。",
      authUrl: disc.staticOAuth?.authorizationEndpoint,
      canOpenLoginWindow: false,
      requiresOAuthClientConfig: Boolean(disc.staticOAuth),
      oauthScopesSupported: disc.staticOAuth?.scopesSupported,
    };
  }
  if (!/\b(?:401|403)\b|unauthoriz|forbidden/i.test(tested.error ?? "")) {
    return { pluginKey, state: "error", detail: tested.error || "连接失败" };
  }
  const disc = await discoverRemoteMcpOAuth(url, fetchImpl, undefined, target.headers, {
    staticClientId: target.oauthClientId,
  });
  if (disc.unavailable) {
    return {
      pluginKey,
      state: "needs_config",
      detail: "服务返回未授权（401/403），未发现可用 OAuth 元数据，请在「配置」中填写 Authorization 请求头。",
      canOpenLoginWindow: false,
    };
  }
  return {
    pluginKey,
    state: disc.oauth ? "needs_login" : "needs_config",
    detail:
      disc.detail ||
      (disc.oauth ? "请点击「登录」通过系统浏览器完成账号授权。" : "请核对该服务要求的授权或请求头"),
    authUrl: disc.oauth?.authorizationEndpoint ?? disc.staticOAuth?.authorizationEndpoint,
    canOpenLoginWindow: Boolean(disc.oauth),
    requiresOAuthClientConfig: Boolean(!disc.oauth && disc.staticOAuth),
    oauthScopesSupported: disc.oauth?.scopesSupported ?? disc.staticOAuth?.scopesSupported,
  };
}
