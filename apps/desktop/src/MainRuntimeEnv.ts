import { gzip } from "node:zlib";
import { execFile } from "node:child_process";
import { dirname, win32 as win32Path } from "node:path";
import { promisify } from "node:util";
import { net, session } from "electron";
import { expandSearchBinDirs, getProxyTargetUrlForProvider } from "@veloom/acp-gateway";
import { createPlatformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { isPluginCompatibleWithEngine, type ProviderInfo } from "@veloom/shared/Types.js";
import {
  findCanonicalPathKey,
  joinUniquePathDirs,
  mergeProcessEnv,
  readEnvPath,
  setSingleEnvPath,
} from "@veloom/shared/WinFsHelpers.js";
import type { MainRuntime } from "./MainRuntime.js";
import { sendEvent } from "./MainRuntimeWorkspace.js";
import { systemCliProxy } from "./MarketplaceActions.js";
import { managedConnectorSearchDirs, managedCliBinDirs } from "./ManagedConnectorCli.js";
import { getLoginShellPathDirs } from "./LoginShellEnv.js";
import { platformAdapter } from "./PlatformAdapter.js";
import { forgetAcpSessionActivity } from "./AcpSessionPool.js";
import { sanitizeRuntimeEnvVars, validateElectronFetchUrl } from "./SecurityRules.js";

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
export const electronFetch: typeof fetch = async (input, init) => {
  const initialUrl = validateElectronFetchUrl(input);
  const reqObj = input instanceof Request ? input : null;
  const requestedRedirect = init?.redirect ?? reqObj?.redirect ?? "follow";
  const baseInit: Record<string, unknown> = {
    ...(init ?? {}),
    credentials: init?.credentials ?? reqObj?.credentials ?? "omit",
    signal: init?.signal ?? reqObj?.signal,
    bypassCustomProtocolHandlers: true,
  };
  const direct = requestedRedirect === "manual" || requestedRedirect === "error";
  if (direct && (reqObj || typeof init?.body !== "string" || init.method?.toUpperCase() !== "POST")) {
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
    new Headers(init.headers).forEach((val, key) => headers.set(key, val));
  }
  for (let hop = 0; hop <= 5; hop++) {
    const send = (payload: BodyInit | null | undefined, requestHeaders: Headers) =>
      net.fetch(
        currentUrl.href as Parameters<typeof net.fetch>[0],
        {
          ...baseInit,
          method,
          body: payload,
          headers: requestHeaders,
          redirect: direct ? requestedRedirect : "manual",
        } as Parameters<typeof net.fetch>[1]
      ) as unknown as Promise<Response>;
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
  for (const [id, pending] of rt.pendingPermissions) {
    if (pending.sessionId !== sessionId) continue;
    if (pending.lifecycleOwned && !includeLifecycleOwned) continue;
    rt.pendingPermissions.delete(id);
    rt.sessionWorkflows?.clearApprovalPending(sessionId, id);
    pending.resolve(null);
    sendEvent(rt, { type: "permission_resolved", sessionId, requestId: id });
  }
  for (const [id, pending] of rt.pendingElicitations) {
    if (pending.sessionId !== sessionId) continue;
    rt.pendingElicitations.delete(id);
    rt.sessionWorkflows?.clearApprovalPending(sessionId, id);
    pending.resolve({ action: "cancel" });
    sendEvent(rt, { type: "elicitation_resolved", sessionId, requestId: id });
  }
  if (includeLifecycleOwned) {
    rt.sessionWorkflows?.clearAllApprovals(sessionId);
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
}
