import { execFile } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { dirname, win32 as win32Path } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { expandSearchBinDirs, getProxyTargetUrlForProvider } from "@veloom/acp-gateway";
import { BLOCKED_CLAUDE_POLICY_REASON, isBlockedApiBaseUrl } from "@veloom/shared/BlockedProviders.js";
import { createPlatformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isPluginCompatibleWithEngine, type ProviderInfo } from "@veloom/shared/Types.js";
import {
  findCanonicalPathKey,
  joinUniquePathDirs,
  mergeProcessEnv,
  readEnvPath,
  setSingleEnvPath,
} from "@veloom/shared/WinFsHelpers.js";
import { net, session } from "electron";
import { prepareInteractiveProviderLaunch } from "./AcpProviderLaunchRegistry.js";
import { forgetAcpSessionActivity } from "./AcpSessionPool.js";
import { getLoginShellPathDirs } from "./LoginShellEnv.js";
import type { MainRuntime } from "./MainRuntime.js";
import { sendEvent } from "./MainRuntimeWorkspace.js";
import { managedCliBinDirs, managedConnectorSearchDirs } from "./ManagedConnectorCli.js";
import { systemCliProxy } from "./MarketplaceActions.js";
import { platformAdapter } from "./PlatformAdapter.js";
import { applyProviderScopeLaunchPolicy, sanitizeCodexConfigEnv } from "./ProviderScopeAdapter.js";
import {
  isBlockedCloudMetadataHost,
  sanitizeRuntimeEnvVars,
  validateElectronFetchUrl,
} from "./SecurityRules.js";

export const execFileAsync = promisify(execFile);

export const naturalFileCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const ELECTRON_FETCH_REDIRECTS = new Set([301, 302, 303, 307, 308]);

const CROSS_ORIGIN_SAFE_REDIRECT_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-language",
  "content-type",
  "if-modified-since",
  "if-none-match",
  "pragma",
  "range",
  "user-agent",
]);

export function filterHeadersForCrossOriginRedirect(headers: Headers): Headers {
  const safe = new Headers();
  headers.forEach((value, key) => {
    if (CROSS_ORIGIN_SAFE_REDIRECT_HEADERS.has(key.toLowerCase())) {
      safe.set(key, value);
    }
  });
  return safe;
}

// Response Accept-Encoding (RFC 7694) describes the encodings accepted
// for subsequent requests. Never guess support from compressed responses.
const uploadZip = new Map<string, number>();
const gzipAsync = promisify(gzip);
function acceptsGzip(value: string) {
  return value
    .split(",")
    .some((item) => /^\s*gzip(?:\s*;\s*q=(?:1(?:\.0*)?|0?\.\d*[1-9]\d*))?\s*$/i.test(item));
}
function normalizeNodeResponseHeaders(raw: Record<string, string | string[]>): Headers {
  const headers = new Headers();
  for (const [key, val] of Object.entries(raw)) {
    if (Array.isArray(val)) {
      for (const item of val) headers.append(key, item);
    } else if (typeof val === "string") {
      headers.set(key, val);
    }
  }
  return headers;
}

/**
 * Electron's Chromium-backed `net.fetch(..., { redirect: "manual" })` rejects with
 * `Error: Redirect was cancelled` instead of returning a 3xx Response with `Location`.
 * `net.request({ redirect: "manual" })` uses the exact same Chromium network stack and
 * system proxy settings, emits `"redirect"` with the target URL before following, and
 * streams large response bodies cleanly with backpressure.
 */
async function electronNetRequestManual(
  url: string,
  options: {
    method: string;
    headers: Headers;
    body?: BodyInit | null;
    signal?: AbortSignal | null;
  }
): Promise<Response> {
  const { method, signal } = options;
  const headers = new Headers(options.headers);
  let payload: Buffer | undefined;
  const rawBody = options.body;
  if (rawBody !== undefined && rawBody !== null && method !== "GET" && method !== "HEAD") {
    if (typeof rawBody === "string") {
      payload = Buffer.from(rawBody, "utf8");
    } else if (rawBody instanceof Uint8Array) {
      payload = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
    } else if (rawBody instanceof ArrayBuffer) {
      payload = Buffer.from(rawBody);
    } else {
      const tmp = new Response(rawBody);
      const autoCt = tmp.headers.get("content-type");
      if (autoCt && !headers.has("content-type")) headers.set("content-type", autoCt);
      payload = Buffer.from(await tmp.arrayBuffer());
    }
  }

  return await new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    const req = net.request({
      url,
      method,
      redirect: "manual",
      credentials: "omit",
    });
    headers.forEach((val, key) => {
      try {
        req.setHeader(key, val);
      } catch {
        // ignore forbidden/auto-managed headers
      }
    });

    let settled = false;
    type PausableIncoming = Electron.IncomingMessage & { pause?: () => void; resume?: () => void };
    let activeRes: PausableIncoming | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const cleanupSignal = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      const reason = signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
      try {
        req.abort();
      } catch {
        // ignore
      }
      if (!settled) {
        settled = true;
        cleanupSignal();
        reject(reason);
      } else if (streamController) {
        const ctrl = streamController;
        streamController = null;
        cleanupSignal();
        try {
          ctrl.error(reason);
        } catch {
          // ignore already closed stream
        }
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.on("redirect", (statusCode, _method, redirectUrl, responseHeaders) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      const respHeaders = normalizeNodeResponseHeaders(responseHeaders);
      if (redirectUrl && !respHeaders.has("location")) {
        respHeaders.set("location", redirectUrl);
      }
      try {
        req.abort();
      } catch {
        // ignore
      }
      resolve(new Response(null, { status: statusCode, headers: respHeaders }));
    });

    req.on("response", (res) => {
      const streamRes = res as PausableIncoming;
      if (settled) {
        streamRes.resume?.();
        return;
      }
      settled = true;
      activeRes = streamRes;
      const respHeaders = normalizeNodeResponseHeaders(res.headers);
      const status = res.statusCode || 200;
      const statusText = res.statusMessage || "";
      const nullBody =
        method === "HEAD" || status === 204 || status === 304 || (status >= 100 && status < 200);
      if (nullBody) {
        cleanupSignal();
        streamRes.resume?.();
        resolve(new Response(null, { status, statusText, headers: respHeaders }));
        return;
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          res.on("data", (chunk: Buffer) => {
            if (!streamController) return;
            try {
              controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
              if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                streamRes.pause?.();
              }
            } catch {
              // ignore if cancelled
            }
          });
          res.on("end", () => {
            if (!streamController) return;
            streamController = null;
            cleanupSignal();
            try {
              controller.close();
            } catch {
              // ignore
            }
          });
          res.on("error", (err) => {
            if (!streamController) return;
            streamController = null;
            cleanupSignal();
            try {
              controller.error(err);
            } catch {
              // ignore
            }
          });
          res.on("aborted", () => {
            if (!streamController) return;
            streamController = null;
            cleanupSignal();
            try {
              controller.error(
                signal?.reason ?? new DOMException("The operation was aborted.", "AbortError")
              );
            } catch {
              // ignore
            }
          });
        },
        pull() {
          activeRes?.resume?.();
        },
        cancel() {
          streamController = null;
          cleanupSignal();
          try {
            req.abort();
          } catch {
            // ignore
          }
        },
      });
      resolve(new Response(stream, { status, statusText, headers: respHeaders }));
    });

    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        cleanupSignal();
        reject(err);
      } else if (streamController) {
        const ctrl = streamController;
        streamController = null;
        cleanupSignal();
        try {
          ctrl.error(err);
        } catch {
          // ignore
        }
      }
    });

    if (payload && payload.byteLength > 0) {
      req.write(payload);
    }
    req.end();
  });
}

async function assertNotMetadataFetchTarget(urlStr: string): Promise<void> {
  const parsed = new URL(urlStr);
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isBlockedCloudMetadataHost(host)) {
    throw new Error("安全策略已阻止访问云元数据、链路本地或保留地址");
  }
  if (isIP(host) === 0 && host !== "localhost") {
    const resolved = await dnsLookup(host, { all: true, verbatim: true }).catch(() => null);
    if (resolved?.some((entry) => isBlockedCloudMetadataHost(entry.address))) {
      throw new Error("安全策略已阻止访问解析到云元数据或链路本地地址的主机");
    }
  }
}

export const electronFetch: typeof fetch = async (input, init) => {
  const initialUrl = validateElectronFetchUrl(input);
  await assertNotMetadataFetchTarget(initialUrl);
  const reqObj = input instanceof Request ? input : null;
  const requestedRedirect = init?.redirect ?? reqObj?.redirect ?? "follow";
  const baseInit: Record<string, unknown> = {
    ...(init ?? {}),
    credentials: init?.credentials ?? reqObj?.credentials ?? "omit",
    signal: init?.signal ?? reqObj?.signal,
    bypassCustomProtocolHandlers: true,
  };
  const useNetRequest = typeof net?.request === "function";
  if (
    requestedRedirect === "error" &&
    (reqObj || typeof init?.body !== "string" || init.method?.toUpperCase() !== "POST")
  ) {
    return net.fetch(
      input as Parameters<typeof net.fetch>[0],
      baseInit as Parameters<typeof net.fetch>[1]
    ) as unknown as Promise<Response>;
  }
  const direct = requestedRedirect === "manual" || requestedRedirect === "error";
  if (
    direct &&
    !useNetRequest &&
    (reqObj || typeof init?.body !== "string" || init.method?.toUpperCase() !== "POST")
  ) {
    return net.fetch(
      input as Parameters<typeof net.fetch>[0],
      baseInit as Parameters<typeof net.fetch>[1]
    ) as unknown as Promise<Response>;
  }
  // Manually follow up to 5 HTTP(S) redirects so every hop is re-validated against SSRF/scheme rules
  // and sensitive headers are stripped on cross-origin hops.
  let currentUrl = new URL(initialUrl);
  let method = (init?.method ?? reqObj?.method ?? "GET").toUpperCase();
  let body: BodyInit | null | undefined = init?.body;
  if (body === undefined && reqObj && method !== "GET" && method !== "HEAD" && reqObj.body) {
    body = await reqObj.clone().arrayBuffer();
  }
  let headers = new Headers(reqObj?.headers);
  if (init?.headers) {
    new Headers(init.headers).forEach((val, key) => {
      headers.set(key, val);
    });
  }
  for (let hop = 0; hop <= 5; hop++) {
    const send = (payload: BodyInit | null | undefined, requestHeaders: Headers) => {
      if (useNetRequest && requestedRedirect !== "error") {
        return electronNetRequestManual(currentUrl.href, {
          method,
          headers: requestHeaders,
          body: payload,
          signal: (baseInit.signal as AbortSignal | null | undefined) ?? null,
        });
      }
      return net.fetch(
        currentUrl.href as Parameters<typeof net.fetch>[0],
        {
          ...baseInit,
          method,
          body: payload,
          headers: requestHeaders,
          redirect: direct ? requestedRedirect : "manual",
        } as Parameters<typeof net.fetch>[1]
      ) as unknown as Promise<Response>;
    };
    const canNegotiate =
      method === "POST" &&
      typeof body === "string" &&
      headers.get("content-type")?.toLowerCase().startsWith("application/json") &&
      !headers.has("content-encoding") &&
      !headers.has("content-length") &&
      !currentUrl.search &&
      /\/(?:chat\/completions|responses)$/.test(currentUrl.pathname);
    const url = currentUrl.href;
    let res: Response;
    if (
      canNegotiate &&
      typeof body === "string" &&
      body.length >= 16384 &&
      (uploadZip.get(url) ?? 0) > Date.now()
    ) {
      const wireHeaders = new Headers(headers);
      wireHeaders.set("content-encoding", "gzip");
      const compressed = await gzipAsync(body, { level: 3 });
      res = await send(Uint8Array.from(compressed), wireHeaders);
      if (res.status === 415) {
        uploadZip.delete(url);
        await res.body?.cancel().catch(() => {});
        res = await send(body, headers);
      }
    } else res = await send(body, headers);
    if (canNegotiate && res.ok) {
      if (acceptsGzip(res.headers.get("accept-encoding") ?? "")) {
        if (uploadZip.size >= 64) uploadZip.delete(uploadZip.keys().next().value!);
        uploadZip.set(url, Date.now() + 15 * 60_000);
      } else uploadZip.delete(url);
    }
    if (direct || !ELECTRON_FETCH_REDIRECTS.has(res.status)) return res;
    const loc = res.headers.get("location");
    if (!loc) return res;
    await res.body?.cancel().catch(() => {});
    if (hop === 5) {
      throw new Error("请求重定向次数过多");
    }
    const nextUrl = new URL(validateElectronFetchUrl(new URL(loc, currentUrl).href));
    await assertNotMetadataFetchTarget(nextUrl.href);
    if (isBlockedApiBaseUrl(nextUrl.href)) {
      throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
    }
    if (nextUrl.origin !== currentUrl.origin) {
      headers = filterHeadersForCrossOriginRedirect(headers);
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      headers = new Headers(headers);
      headers.delete("content-type");
      headers.delete("content-length");
    }
    currentUrl = nextUrl;
  }
  throw new Error("请求重定向次数过多");
};

Object.defineProperty(electronFetch, "__veloomElectronFetch", { value: true });

const providerProxyTargets: Record<string, string> = {
  codex: "https://chatgpt.com",
  antigravity: "https://cloudcode-pa.googleapis.com",
};

export function buildCliSpawnEnv(
  cliPath?: string | null,
  extraSearchDirs?: string[],
  customPathEnv?: string,
  options?: { baseEnv?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }
): Record<string, string | undefined> {
  const platform = options?.platform ?? process.platform;
  const baseEnv = options?.baseEnv ?? process.env;
  const adapter =
    platform === process.platform && baseEnv === process.env
      ? platformAdapter
      : createPlatformAdapter(platform, baseEnv);
  const extra: Record<string, string | undefined> = {};
  const dirFn = platform === "win32" ? win32Path.dirname : dirname;
  const cliDir = cliPath && (cliPath.includes("/") || cliPath.includes("\\")) ? [dirFn(cliPath)] : [];
  const basePath = readEnvPath(baseEnv, platform);
  const searchDirs =
    platform === "win32"
      ? (extraSearchDirs ?? []).flatMap((raw) => {
          const clean = raw?.trim();
          return clean
            ? [win32Path.join(clean, "node_modules", ".bin"), win32Path.join(clean, "bin"), clean]
            : [];
        })
      : expandSearchBinDirs(extraSearchDirs ?? []);
  const mergedPath = joinUniquePathDirs(
    [
      ...cliDir,
      customPathEnv,
      ...searchDirs,
      basePath,
      ...(platform === process.platform ? getLoginShellPathDirs(platform, baseEnv) : []),
      ...adapter.extraSystemBinDirs(),
    ],
    platform
  );
  const pathKey = findCanonicalPathKey(baseEnv, platform);
  extra[pathKey] = mergedPath;
  if (platform === "win32") {
    for (const key of Object.keys(baseEnv)) {
      if (key.toLowerCase() === "path" && key !== pathKey) {
        extra[key] = undefined;
      }
    }
    if (pathKey !== "PATH") {
      extra.PATH = undefined;
    }
  }
  return extra;
}

export async function engineSpawnEnv(
  rt: MainRuntime,
  provider: Pick<ProviderInfo, "id" | "cliPath"> & Partial<Pick<ProviderInfo, "launchCommand" | "launchArgs">>
) {
  const runtimeEnv = rt.cachedPreferences?.runtimeEnv;
  const managed = new Set(managedConnectorSearchDirs(rt.dataDir));
  const searchDirs = [
    ...(runtimeEnv?.extraPathDirs ?? []),
    ...(rt.cliAgentInstaller?.getSearchDirs?.() ?? []).filter((dir) => !managed.has(dir)),
  ];
  const customVars = sanitizeRuntimeEnvVars(runtimeEnv?.customVars);
  const customPath = readEnvPath(customVars);
  for (const key of Object.keys(customVars)) {
    if (key.toLowerCase() === "path") {
      delete customVars[key];
    }
  }
  const env: Record<string, string | undefined> = mergeProcessEnv(
    customVars,
    buildCliSpawnEnv(provider.cliPath, searchDirs, customPath)
  );
  const plugins = await rt.configStore.listPlugins();
  const managedDirs = managedCliBinDirs(
    rt.dataDir,
    plugins.filter((p) => isPluginCompatibleWithEngine(p.engineScope, provider.id))
  );
  if (managedDirs.length) {
    setSingleEnvPath(env, joinUniquePathDirs([...managedDirs, readEnvPath(env)]));
  }
  const destination =
    providerProxyTargets[provider.id] ?? getProxyTargetUrlForProvider(provider.id) ?? undefined;
  const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
  const hasProxy = proxyKeys.some((key) => Boolean(env[key]?.trim() || process.env[key]?.trim()));
  if (destination && !hasProxy) {
    const pac = await session.defaultSession.resolveProxy(destination).catch(() => "");
    const url = systemCliProxy(pac);
    if (url) for (const key of proxyKeys) env[key] = url;
  }
  if (provider.id === "codex" && provider.cliPath) {
    env.CODEX_PATH = provider.cliPath;
    if (
      provider.launchCommand === process.execPath &&
      provider.launchArgs?.[0]?.endsWith("CodexEphemeral.mjs")
    ) {
      env.ELECTRON_RUN_AS_NODE = "1";
      env.CODEX_ACP_PROMPT_SUGGESTIONS = "false";
    }
  }
  return env;
}

export function clearTurnPermissions(
  rt: MainRuntime,
  sessionId: string,
  options?: { includeLifecycleOwned?: boolean }
): void {
  const includeLifecycleOwned = options?.includeLifecycleOwned === true;
  let clearedAny = false;
  for (const [id, pending] of rt.pendingPermissions) {
    if (pending.sessionId !== sessionId) continue;
    if (pending.lifecycleOwned && !includeLifecycleOwned) continue;
    rt.pendingPermissions.delete(id);
    rt.sessionWorkflows?.clearApprovalPending(sessionId, id);
    pending.resolve(null);
    sendEvent(rt, { type: "permission_resolved", sessionId, requestId: id });
    clearedAny = true;
  }
  for (const [id, pending] of rt.pendingElicitations) {
    if (pending.sessionId !== sessionId) continue;
    rt.pendingElicitations.delete(id);
    rt.sessionWorkflows?.clearApprovalPending(sessionId, id);
    pending.resolve({ action: "cancel" });
    sendEvent(rt, { type: "elicitation_resolved", sessionId, requestId: id });
    clearedAny = true;
  }
  if (includeLifecycleOwned) {
    rt.sessionWorkflows?.clearAllApprovals(sessionId);
  }
  if (clearedAny) {
    void import("./MainRuntimeSystem.js").then((sys) => sys.syncAppAttentionBadge(rt)).catch(() => {});
  }
}

export async function closeLiveSession(rt: MainRuntime, sessionId: string): Promise<void> {
  const existing = rt.liveSessions.get(sessionId);
  clearTurnPermissions(rt, sessionId);
  rt.deferredSessionReloads.delete(sessionId);
  forgetAcpSessionActivity(sessionId);
  if (!existing) return;
  rt.liveSessions.delete(sessionId);
  await Promise.all([existing.client.close(), existing.closeSessionBridges?.()]);
  if (existing.authorizationFile) {
    await moveToSystemTrash(existing.authorizationFile).catch(() => {});
  }
}

const WIN_CMD_META_RE = /[\r\n\0&|<>^%!"]/;

export function buildNormalizedPathEnv(
  baseEnv: NodeJS.ProcessEnv,
  prependDirs: readonly string[],
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const isWin = platform === "win32";
  const sep = isWin ? ";" : ":";
  const out: NodeJS.ProcessEnv = {};
  const existing: string[] = [];
  let pathKey = isWin ? "Path" : "PATH";
  for (const [key, value] of Object.entries(baseEnv)) {
    if (isWin ? key.toLowerCase() === "path" : key === "PATH") {
      if (isWin && key !== "PATH") pathKey = key;
      if (typeof value === "string" && value.trim()) existing.push(value);
      continue;
    }
    out[key] = value;
  }
  out[pathKey] = Array.from(
    new Set([...prependDirs.filter(Boolean), ...existing.flatMap((v) => v.split(sep)).filter(Boolean)])
  ).join(sep);
  return out;
}

export function buildProbeExecSpec(
  cliPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): { file: string; args: string[] } | null {
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(cliPath)) return { file: cliPath, args: [...args] };
  if (WIN_CMD_META_RE.test(cliPath) || args.some((arg) => WIN_CMD_META_RE.test(arg))) return null;
  return { file: env.ComSpec || env.COMSPEC || "cmd.exe", args: ["/d", "/c", cliPath, ...args] };
}

export async function prepareScopedAcpProviderLaunch(
  rt: MainRuntime,
  provider: ProviderInfo,
  projectPath: string,
  background = false
) {
  const rawBaseSpawnEnv = await engineSpawnEnv(rt, provider);
  const providerId = provider.id.trim().toLowerCase();
  const baseSpawnEnv =
    (providerId === "codex" || providerId.startsWith("codex-")) && rawBaseSpawnEnv.CODEX_CONFIG
      ? { ...rawBaseSpawnEnv, CODEX_CONFIG: sanitizeCodexConfigEnv(rawBaseSpawnEnv.CODEX_CONFIG) }
      : rawBaseSpawnEnv;
  const preparedRaw = await prepareInteractiveProviderLaunch({
    provider,
    baseEnv: baseSpawnEnv,
    projectPath,
    extraSearchDirs: rt.cachedPreferences?.runtimeEnv?.extraPathDirs ?? [],
  });
  const permissionPolicy = await rt.configStore.getPermissionPolicy();
  const scopeMutation = applyProviderScopeLaunchPolicy({
    providerId: provider.id,
    cliVersion: provider.cliVersion,
    args: preparedRaw.args,
    env: preparedRaw.env,
    projectPath,
    dataDir: rt.dataDir,
    policy: background ? { ...permissionPolicy, trustedExternalReadDirs: [] } : permissionPolicy,
  });
  return {
    ...preparedRaw,
    args: scopeMutation.args,
    env: scopeMutation.env,
    effectiveSignature: `${preparedRaw.effectiveSignature}::${scopeMutation.signatureToken}`,
  };
}
