import { registryDefaults } from "../../../packages/config-store/src/McpPackageDefaults.js";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { BLOCKED_CLAUDE_POLICY_REASON, isBlockedMarketplaceSource } from "@veloom/shared/BlockedProviders.js";
import type {
  MarketplaceInstallSpec,
  MarketplacePluginItem,
  MarketplaceSourceConfig,
  McpServerConfig,
  PluginManifest,
} from "@veloom/shared/Types.js";
import {
  isPrivateOrReservedIp,
  pinPublicWebRoute,
  pinnedWebSocketOptions,
  publicWebHostname,
  type PublicWebRoute,
} from "./PublicWebDns.js";
import {
  classifyMcpServerCategory,
  computePluginPopularityScore,
  decorateInstalledStatus,
  mergeRegistryItems,
} from "./PluginMarketplaceCatalog.js";
import {
  cleanText,
  httpUrl,
  inside,
  isSafeRemoteOrDataIcon,
  marketplaceRoot,
  readJsonSafe,
  readResponseJson,
  resolveMarketplaceLocalDirectory,
  resolveRegistryIconUrls,
} from "./PluginMarketplaceCommon.js";
import {
  OFFICIAL_NAME_TO_CURATED_ID,
  OFFICIAL_REPO_TO_CURATED_ID,
  isBlockedThirdPartyWrapper,
} from "./PluginMarketplaceCuratedData.js";
import {
  CURATED_MIN_ORG_STARS,
  GITHUB_MCP_REGISTRY_URL,
  LIVE_PUBLISHER_SIGNALS,
  VELOOM_CATALOG_SOURCE_NAME,
  extractGithubRegistryMeta,
  extractGithubRepoSlug,
  isOfficialBenchmarkMatch,
  passesCuratedAdmissionGate,
  type OfficialBenchmarkSnapshot,
} from "./PluginMarketplaceOfficialSources.js";

const MCP_REGISTRY_BASES = [GITHUB_MCP_REGISTRY_URL];

type RegistryRow = Record<string, unknown>;

function records(value: unknown): RegistryRow[] {
  return Array.isArray(value)
    ? value.filter((row): row is RegistryRow => !!row && typeof row === "object")
    : [];
}

function registryInstallSpec(srv: RegistryRow, serverName: string): MarketplaceInstallSpec {
  let reason = "该条目未提供可直接配置的 MCP 传输或软件包，请参照发布者的安装说明。";
  for (const remote of records(srv.remotes)) {
    const url = httpUrl(remote.url);
    if (!url || (remote.type && remote.type !== "streamable-http")) {
      reason = "此远程地址需要填写参数或使用其他传输，请参照发布者的配置说明。";
      continue;
    }
    const headers: Record<string, string> = {};
    let needsInput = false;
    let optionalBearerAuth = false;
    for (const header of records(remote.headers)) {
      const key = cleanText(header.name);
      const value = cleanText(header.value) || cleanText(header.default);
      if (!key || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || /[\r\n]/.test(value)) {
        needsInput = true;
        break;
      }
      if (value && !header.isSecret && !/[{}]/.test(value)) headers[key] = value;
      else if (key.toLowerCase() === "authorization" && header.isRequired !== true && !/[{}]/.test(value)) {
        // Optional Authorization / OAuth 2.1 header (e.g., GitHub & Context7 official remotes)
        optionalBearerAuth = true;
      } else if (header.isRequired || value || header.isSecret) needsInput = true;
    }
    if (needsInput) {
      reason = "该服务要求配置请求头或访问密钥，请参照发布者说明手动添加 MCP 服务。";
      continue;
    }
    return {
      kind: "mcp_http",
      url,
      serverName,
      ...(optionalBearerAuth ? { authRequired: false } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
    };
  }
  for (const pkg of records(srv.packages)) {
    const registry = cleanText(pkg.registryType) || cleanText(pkg.registry_name);
    if (registry !== "npm" && registry !== "pypi") continue;
    const stdio = pkg.transport as { type?: string } | undefined;
    if (stdio?.type && stdio.type !== "stdio") continue;
    const py = registry === "pypi";
    const identifier = cleanText(pkg.identifier) || cleanText(pkg.name);
    const validName = py ? /^[a-z0-9][a-z0-9._-]*$/i : /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
    if (!validName.test(identifier)) continue;
    const version = cleanText(pkg.version);
    if (version && !/^[0-9a-z][0-9a-z._+-]*$/i.test(version)) continue;
    const publishedAt = cleanText(pkg.registryBaseUrl);
    if (
      publishedAt &&
      ![
        py ? "https://pypi.org" : "https://registry.npmjs.org",
        ...(py ? ["https://pypi.org/simple"] : []),
      ].includes(publishedAt.replace(/\/+$/, ""))
    ) {
      reason = "该软件包使用独立包索引，请按发布者说明安装。";
      continue;
    }
    const command = py ? "uvx" : "npx";
    if ((pkg.runtimeHint && pkg.runtimeHint !== command) || records(pkg.runtimeArguments).length) {
      reason = "此软件包需要额外的运行器配置，请参照发布者说明安装。";
      continue;
    }
    const pinned = version ? `${identifier}@${version}` : identifier;
    const args = py ? [pinned] : ["-y", pinned];
    let needsInput = false;
    for (const arg of records(pkg.packageArguments)) {
      const name = cleanText(arg.name);
      const value = cleanText(arg.value) || cleanText(arg.default);
      if (arg.isSecret || /[{}]/.test(value) || (!value && arg.isRequired)) {
        needsInput = true;
        break;
      }
      if (!value) continue;
      if (arg.type === "named" && name) args.push(name);
      else if (arg.type !== "positional") {
        needsInput = true;
        break;
      }
      args.push(value);
    }
    if (needsInput) {
      reason = "安装此软件包需要填写命令参数，请参照发布者说明配置。";
      continue;
    }
    const env = records(pkg.environmentVariables);
    if (
      env.some(
        (e) => e.value || e.default || (e.isRequired && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanText(e.name)))
      )
    ) {
      reason = "此软件包包含专用环境配置，请参照发布者说明配置。";
      continue;
    }
    const envKeys = env.filter((e) => e.isRequired === true).map((e) => cleanText(e.name));
    return registryDefaults({
      kind: "mcp_stdio",
      command,
      args,
      serverName,
      ...(envKeys.length ? { envKeys } : {}),
    });
  }
  return { kind: "manual", reason };
}

function parseOfficialMcpRegistryPayload(
  payload: unknown,
  benchmark?: OfficialBenchmarkSnapshot
): {
  items: MarketplacePluginItem[];
  nextCursor: string | null;
  reachedLowStarTail?: boolean;
} {
  if (!payload || typeof payload !== "object") throw new Error("插件目录响应缺少服务器列表");
  const rec = payload as {
    servers?: unknown[];
    metadata?: { nextCursor?: string; next_cursor?: string };
  };
  const nextCursor = cleanText(rec.metadata?.nextCursor) || cleanText(rec.metadata?.next_cursor) || null;
  if (!Array.isArray(rec.servers) && !Array.isArray(payload))
    throw new Error("插件目录响应缺少 servers 数组");
  const rows = Array.isArray(rec.servers) ? rec.servers : (payload as unknown[]);
  const items: MarketplacePluginItem[] = [];
  const seen = new Set<string>();
  let minObservedStars: number | null = null;

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const envelope = row as { server?: Record<string, unknown>; _meta?: unknown } & Record<string, unknown>;
    const srv = (
      envelope.server && typeof envelope.server === "object" ? envelope.server : envelope
    ) as Record<string, unknown>;
    const rawName = cleanText(srv.name);
    if (!rawName || seen.has(rawName) || isBlockedThirdPartyWrapper(rawName)) continue;

    const ghMeta = extractGithubRegistryMeta(srv, envelope._meta);
    if (typeof ghMeta.stargazerCount === "number") {
      minObservedStars =
        minObservedStars === null ? ghMeta.stargazerCount : Math.min(minObservedStars, ghMeta.stargazerCount);
    }

    const installSpec = registryInstallSpec(srv, rawName.split("/").at(-1) || rawName);
    seen.add(rawName);
    const shortName = rawName.split("/").pop() || rawName;
    const displayName =
      cleanText(srv.title) ||
      ghMeta.displayName ||
      shortName
        .replace(/^mcp[-_]/i, "")
        .split(/[-_]+/)
        .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
        .join(" ");
    const repo = srv.repository as { url?: string } | undefined;
    const repoUrl = cleanText(repo?.url) || undefined;
    const remoteUrl = installSpec.kind === "mcp_http" ? installSpec.url : undefined;
    const mergedSrv = envelope._meta && !srv._meta ? { ...srv, _meta: envelope._meta } : srv;
    const description = cleanText(srv.description) || `${displayName} 官方注册 MCP 服务`;
    const homepageUrl = cleanText(srv.websiteUrl) || ghMeta.homepageUrl || repoUrl || undefined;
    const normalizedRepoSlug =
      extractGithubRepoSlug(repoUrl) ??
      extractGithubRepoSlug(homepageUrl) ??
      ghMeta.nameWithOwner?.toLowerCase() ??
      rawName.replace(/^(?:io|com)\.github\./i, "").toLowerCase();
    const isCuratedKnown = Boolean(
      OFFICIAL_NAME_TO_CURATED_ID[rawName.toLowerCase()] ||
        (normalizedRepoSlug && OFFICIAL_REPO_TO_CURATED_ID[normalizedRepoSlug])
    );
    const benchmarkAligned = isOfficialBenchmarkMatch(
      {
        name: rawName,
        displayName,
        shortDescription: description,
        homepageUrl,
        remoteUrl,
        repoUrl,
        isOfficialOrg: ghMeta.isInOrganization,
      },
      benchmark
    );
    if (
      !passesCuratedAdmissionGate({
        rawName,
        displayName,
        shortDescription: description,
        githubStars: ghMeta.stargazerCount,
        isOfficialOrg: ghMeta.isInOrganization,
        benchmarkAligned,
        isCuratedKnown,
      })
    ) {
      continue;
    }

    const hasExplicitIcon =
      records(srv.icons).some((icon) => isSafeRemoteOrDataIcon(cleanText(icon.src))) ||
      Boolean(ghMeta.preferredImage || ghMeta.ownerAvatarUrl);
    const { logoUrl, logoFallbacks } = resolveRegistryIconUrls(mergedSrv, remoteUrl);
    const category = classifyMcpServerCategory(mergedSrv, rawName, description);
    const developer =
      ghMeta.nameWithOwner?.split("/")[0] || (rawName.includes("/") ? rawName.split("/")[0] : "MCP");
    const popularityScore = computePluginPopularityScore({
      name: rawName,
      displayName,
      shortDescription: description,
      category,
      logoUrl,
      hasExplicitIcon,
      homepageUrl,
      isRemoteMcp: installSpec.kind === "mcp_http",
      developer,
      githubStars: ghMeta.stargazerCount,
      isOfficialOrg: ghMeta.isInOrganization,
      benchmarkAligned,
    });
    const builtItem: MarketplacePluginItem = {
      id: `registry:${rawName}`,
      name: rawName,
      displayName,
      shortDescription: description,
      longDescription: ghMeta.readmeExcerpt || (description.length > 60 ? description : undefined),
      version: cleanText(srv.version) || undefined,
      developer,
      category,
      sourceId: "mcp-registry",
      sourceName: VELOOM_CATALOG_SOURCE_NAME,
      sourceKind: "mcp_registry",
      engineScope: "all",
      capabilities: ["mcp"],
      capabilityLabels: [
        installSpec.kind === "mcp_http"
          ? "Remote MCP"
          : installSpec.kind === "mcp_stdio"
            ? "Local MCP (stdio)"
            : "手动配置 MCP",
      ],
      installed: false,
      logoUrl,
      logoFallbacks,
      homepageUrl,
      popularityScore,
      installSpec,
    };
    LIVE_PUBLISHER_SIGNALS.set(builtItem, {
      isOfficialOrg: ghMeta.isInOrganization === true,
      repoUrl,
    });
    items.push(builtItem);
  }
  const reachedLowStarTail = minObservedStars !== null && minObservedStars < CURATED_MIN_ORG_STARS;
  return { items, nextCursor, reachedLowStarTail };
}

async function fetchOfficialMcpRegistryPage(params: {
  fetchImpl: typeof fetch;
  query?: string;
  cursor?: string | null;
  limit?: number;
  benchmark?: OfficialBenchmarkSnapshot;
}): Promise<{
  items: MarketplacePluginItem[];
  nextCursor: string | null;
  reachedLowStarTail?: boolean;
  error?: string;
}> {
  const q = cleanText(params.query);
  const limit = params.limit ?? 100;
  let lastError = "";
  for (const base of MCP_REGISTRY_BASES) {
    const qs = new URLSearchParams({ version: "latest", limit: String(limit) });
    if (q) qs.set("search", q);
    if (params.cursor) qs.set("cursor", params.cursor);
    const url = `${base}?${qs.toString()}`;
    try {
      const res = await params.fetchImpl(url, {
        headers: { Accept: "application/json", "User-Agent": "Veloom-Desktop/0.1" },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }
      const data = await readResponseJson(res);
      return parseOfficialMcpRegistryPayload(data, params.benchmark);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { items: [], nextCursor: null, error: lastError || "连接 Veloom 插件目录超时" };
}

export async function fetchOfficialMcpRegistry(params: {
  fetchImpl: typeof fetch;
  query?: string;
  cursor?: string | null;
  maxPages?: number;
  benchmark?: OfficialBenchmarkSnapshot;
}): Promise<{ items: MarketplacePluginItem[]; nextCursor: string | null; hasMore: boolean; error?: string }> {
  const maxPages = params.maxPages ?? (params.query?.trim() ? 1 : 2);
  const collected: MarketplacePluginItem[] = [];
  const seenIds = new Set<string>();
  let cursor: string | null = params.cursor ?? null;
  let lastError: string | undefined;
  let successfulPages = 0;
  const requestedCursors = new Set<string | null>();

  for (let page = 0; page < maxPages; page += 1) {
    requestedCursors.add(cursor);
    const res = await fetchOfficialMcpRegistryPage({
      fetchImpl: params.fetchImpl,
      query: params.query,
      cursor,
      limit: 100,
      benchmark: params.benchmark,
    });
    if (res.error && !successfulPages) {
      return { items: [], nextCursor: null, hasMore: false, error: res.error };
    }
    if (res.error) {
      lastError = res.error;
      break;
    }
    successfulPages++;
    for (const item of res.items) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        collected.push(item);
      }
    }
    if (res.reachedLowStarTail && !cleanText(params.query)) {
      // GitHub registry is sorted by stargazerCount descending; once a page dips below the
      // curated star threshold, stop pagination so 0-star tail repos never flood the catalog.
      cursor = null;
      break;
    }
    if (!res.nextCursor || requestedCursors.has(res.nextCursor)) {
      cursor = null;
      break;
    }
    cursor = res.nextCursor;
  }

  return {
    items: collected,
    nextCursor: cursor,
    hasMore: Boolean(cursor),
    error: lastError,
  };
}

export async function loadMoreOfficialMcpRegistry(params: {
  cursor: string;
  query?: string;
  installedPlugins: PluginManifest[];
  installedMcpServers: McpServerConfig[];
  fetchImpl: typeof fetch;
  benchmark?: OfficialBenchmarkSnapshot;
}): Promise<{
  ok: boolean;
  items: MarketplacePluginItem[];
  nextCursor: string | null;
  hasMore: boolean;
  error?: string;
}> {
  const res = await fetchOfficialMcpRegistry({
    fetchImpl: params.fetchImpl,
    query: params.query,
    cursor: params.cursor,
    maxPages: 2,
    benchmark: params.benchmark,
  });
  if (res.error && !res.nextCursor) {
    return { ok: false, items: [], nextCursor: params.cursor, hasMore: true, error: res.error };
  }
  const decorated = decorateInstalledStatus(
    mergeRegistryItems(res.items),
    params.installedPlugins,
    params.installedMcpServers
  );
  return {
    ok: true,
    items: decorated,
    nextCursor: res.nextCursor,
    hasMore: res.hasMore,
    error: res.error,
  };
}

export function parseCustomMarketplaceJson(
  raw: unknown,
  source: MarketplaceSourceConfig
): MarketplacePluginItem[] {
  if (!raw || typeof raw !== "object") throw new Error("无效的市场清单");
  const doc = raw as {
    name?: string;
    interface?: { displayName?: string };
    plugins?: Array<Record<string, unknown>>;
  };
  if (!Array.isArray(doc.plugins)) throw new Error("市场清单缺少 plugins 数组");
  const plugins = doc.plugins;
  const items: MarketplacePluginItem[] = [];
  const seen = new Set<string>();

  for (const entry of plugins) {
    if (!entry || typeof entry !== "object") continue;
    const name = cleanText(entry.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const iface = (entry.interface as Record<string, unknown> | undefined) ?? {};
    const displayName = cleanText(iface.displayName) || cleanText(entry.displayName) || name;
    const shortDescription =
      cleanText(iface.shortDescription) || cleanText(entry.description) || `${displayName} 插件`;
    const mcpUrl =
      cleanText(entry.mcpUrl) ||
      cleanText((entry.mcp as { url?: string } | undefined)?.url) ||
      cleanText((entry.remote as { url?: string } | undefined)?.url);
    const localPath =
      typeof entry.source === "string"
        ? cleanText(entry.source)
        : cleanText((entry.source as { path?: string } | undefined)?.path);
    const repoUrl =
      httpUrl((entry.source as { url?: unknown } | undefined)?.url) ||
      httpUrl(entry.homepage) ||
      httpUrl(source.url);

    let installSpec: MarketplacePluginItem["installSpec"];
    const endpoint = httpUrl(mcpUrl);
    if (endpoint) {
      installSpec = {
        kind: "mcp_http",
        url: endpoint,
        serverName: displayName,
        authRequired: entry.authRequired === true,
      };
    } else if (localPath && source.url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(source.url)) {
      const base = marketplaceRoot(source.url);
      const target = resolve(base, localPath);
      installSpec = inside(base, target)
        ? { kind: "local_dir", dirPath: target }
        : { kind: "manual", reason: "插件目录超出此市场清单所在仓库，请核对发布者提供的安装路径。" };
    } else {
      installSpec = {
        kind: "manual",
        reason: "此清单未提供可直接注册的 MCP 地址或本地目录，请参照发布者的安装说明。",
      };
    }

    const logoUrl = (() => {
      const rawLogo = cleanText(iface.logo) || cleanText(entry.logo) || cleanText(entry.icon);
      return rawLogo && isSafeRemoteOrDataIcon(rawLogo) ? rawLogo : undefined;
    })();
    const developer = cleanText(iface.developerName) || cleanText(doc.interface?.displayName) || source.name;
    const category = cleanText(entry.category) || source.name;
    items.push({
      id: `custom:${source.id}:${encodeURIComponent(name)}`,
      name,
      displayName,
      shortDescription,
      longDescription: cleanText(iface.longDescription) || cleanText(entry.description) || undefined,
      version: cleanText(entry.version) || undefined,
      developer,
      category,
      sourceId: source.id,
      sourceName: source.name,
      sourceKind: "custom_json",
      engineScope: "all",
      capabilities: installSpec.kind === "mcp_http" ? ["mcp"] : ["skill"],
      installed: false,
      logoUrl,
      homepageUrl: repoUrl || undefined,
      popularityScore: computePluginPopularityScore({
        name,
        displayName,
        shortDescription,
        category,
        logoUrl,
        hasExplicitIcon: Boolean(logoUrl),
        homepageUrl: repoUrl || undefined,
        isRemoteMcp: installSpec.kind === "mcp_http",
        developer,
      }),
      installSpec,
    });
  }
  return items;
}

export type MarketplaceDnsLookup = (hostname: string) => Promise<Array<{ address: string }>>;

export interface CustomMarketplaceFetchOptions {
  lookupImpl?: MarketplaceDnsLookup;
  pinResolvedIp?: boolean;
  allowLoopbackDev?: boolean;
}

const MARKETPLACE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_MARKETPLACE_REDIRECTS = 5;
const MAX_MARKETPLACE_RESPONSE_BYTES = 8 * 1024 * 1024;
const UNSAFE_MARKETPLACE_URL_CHARS_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const BLOCKED_MARKETPLACE_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);
const BLOCKED_MARKETPLACE_INTERNAL_SUFFIXES = [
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

function isLoopbackMarketplaceHost(hostname: string): boolean {
  const clean = hostname
    .trim()
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[|\]$/g, "");
  if (clean === "localhost" || clean.endsWith(".localhost") || clean === "::1") return true;
  return isIP(clean) === 4 && clean.startsWith("127.");
}

function isReservedTestMarketplaceHost(host: string): boolean {
  return (
    host.endsWith(".test") ||
    host.endsWith(".example") ||
    host === "example.com" ||
    host.endsWith(".example.com")
  );
}

export function validateCustomMarketplaceUrl(
  raw: string,
  options?: { allowLoopbackDev?: boolean; allowReservedTestTld?: boolean }
): URL {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || UNSAFE_MARKETPLACE_URL_CHARS_RE.test(trimmed)) {
    throw new Error("无效或不安全的自定义市场源地址");
  }
  const parsed = new URL(trimmed);
  const cleanHost = parsed.hostname
    .trim()
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[|\]$/g, "");
  if (!cleanHost || parsed.username || parsed.password) {
    throw new Error("自定义市场源地址不允许包含内嵌凭据或空主机名");
  }
  const loopback = isLoopbackMarketplaceHost(cleanHost);
  if (parsed.protocol === "http:") {
    if (!(options?.allowLoopbackDev === true && loopback)) {
      throw new Error("自定义市场源必须使用 HTTPS，已拒绝明文 HTTP 地址");
    }
    return parsed;
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`自定义市场源仅支持 HTTPS 协议（不支持 ${parsed.protocol}）`);
  }
  if (loopback) {
    if (options?.allowLoopbackDev === true) return parsed;
    throw new Error(`安全拦截：自定义市场源禁止指向本机回环地址（${cleanHost}）`);
  }
  if (isIP(cleanHost) !== 0) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw new Error(`安全拦截：自定义市场源禁止指向内网、保留或云元数据地址（${cleanHost}）`);
    }
    return parsed;
  }
  if (
    BLOCKED_MARKETPLACE_METADATA_HOSTS.has(cleanHost) ||
    cleanHost.endsWith(".metadata.google.internal") ||
    !cleanHost.includes(".") ||
    BLOCKED_MARKETPLACE_INTERNAL_SUFFIXES.some((suffix) => cleanHost.endsWith(suffix))
  ) {
    throw new Error(`安全拦截：自定义市场源禁止指向内部或云元数据域名（${cleanHost}）`);
  }
  if (
    !publicWebHostname(cleanHost) &&
    !(options?.allowReservedTestTld && isReservedTestMarketplaceHost(cleanHost))
  ) {
    throw new Error(`安全拦截：自定义市场源域名无效或受保留限制（${cleanHost}）`);
  }
  return parsed;
}

export async function resolveSafeCustomMarketplaceTarget(
  raw: string | URL,
  options?: {
    signal?: AbortSignal;
    lookupImpl?: MarketplaceDnsLookup;
    allowLoopbackDev?: boolean;
    allowUnresolvableTestTld?: boolean;
  }
): Promise<{ url: URL; route?: PublicWebRoute }> {
  const url = validateCustomMarketplaceUrl(raw.toString(), {
    allowLoopbackDev: options?.allowLoopbackDev,
    allowReservedTestTld: options?.allowUnresolvableTestTld && !options?.lookupImpl,
  });
  const cleanHost = url.hostname
    .trim()
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[|\]$/g, "");
  if (isLoopbackMarketplaceHost(cleanHost)) {
    return { url };
  }
  if (isIP(cleanHost) !== 0) {
    return { url, route: { pinnedAddress: cleanHost } };
  }
  if (options?.allowUnresolvableTestTld && !options?.lookupImpl && isReservedTestMarketplaceHost(cleanHost)) {
    return { url };
  }
  const lookupImpl =
    options?.lookupImpl ?? (async (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
  let resolved: Array<{ address: string }>;
  try {
    resolved = await lookupImpl(cleanHost);
  } catch {
    throw new Error(`安全拦截：无法核验自定义市场域名「${cleanHost}」的公网解析地址`);
  }
  if (!resolved.length) {
    throw new Error(`安全拦截：自定义市场域名「${cleanHost}」未解析出有效公网地址`);
  }
  const route = await pinPublicWebRoute(url, resolved, options?.lookupImpl ? undefined : options?.signal);
  return { url, route };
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

async function pinnedDirectHttpsGetJson(
  targetUrl: URL,
  route: PublicWebRoute,
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<{ status: number; headers: Headers; json?: unknown }> {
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
        if (MARKETPLACE_REDIRECT_STATUSES.has(status) || status < 200 || status >= 300) {
          res.resume();
          resolveReq({ status, headers: respHeaders });
          return;
        }
        const declaredLen = Number(respHeaders.get("content-length") ?? "");
        if (Number.isFinite(declaredLen) && declaredLen > MAX_MARKETPLACE_RESPONSE_BYTES) {
          res.destroy();
          rejectReq(new Error("市场目录超过 8 MiB"));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        let overflow = false;
        res.on("data", (chunk: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.byteLength;
          if (size > MAX_MARKETPLACE_RESPONSE_BYTES) {
            overflow = true;
            res.destroy();
            rejectReq(new Error("市场目录超过 8 MiB"));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          if (overflow) return;
          try {
            const json = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
            resolveReq({ status, headers: respHeaders, json });
          } catch (err) {
            rejectReq(err);
          }
        });
        res.on("error", (err) => {
          if (!overflow) rejectReq(err);
        });
      }
    );
    req.on("error", rejectReq);
    req.end();
  });
}

export async function fetchCustomMarketplaceSource(
  source: MarketplaceSourceConfig,
  fetchImpl: typeof fetch,
  options?: CustomMarketplaceFetchOptions
): Promise<{ items: MarketplacePluginItem[]; error?: string }> {
  const url = (source.url ?? "").trim();
  if (!url) return { items: [], error: "缺少市场源地址" };
  if (isBlockedMarketplaceSource(source)) {
    return { items: [], error: BLOCKED_CLAUDE_POLICY_REASON };
  }
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      const isElectronDefaultFetch = Boolean(
        (fetchImpl as { __veloomElectronFetch?: boolean } | undefined)?.__veloomElectronFetch
      );
      const isCustomMockFetch = fetchImpl !== fetch && !isElectronDefaultFetch;
      const allowLoopbackInitial =
        options?.allowLoopbackDev === true || process.env.VELOOM_ALLOW_LOOPBACK_MARKETPLACE === "1";
      const headers = { Accept: "application/json", "User-Agent": "Veloom-Desktop/0.1" };
      const signal = AbortSignal.timeout(10_000);
      let currentUrl = url;
      let startedLoopback = false;

      for (let hop = 0; hop <= MAX_MARKETPLACE_REDIRECTS; hop += 1) {
        if (hop > 0 && isBlockedMarketplaceSource({ url: currentUrl, id: source.id, kind: source.kind })) {
          return { items: [], error: BLOCKED_CLAUDE_POLICY_REASON };
        }
        const allowLoopbackHop = hop === 0 ? allowLoopbackInitial : startedLoopback && allowLoopbackInitial;
        const { url: safeUrl, route } = await resolveSafeCustomMarketplaceTarget(currentUrl, {
          signal,
          lookupImpl: options?.lookupImpl,
          allowLoopbackDev: allowLoopbackHop,
          allowUnresolvableTestTld: isCustomMockFetch,
        });
        if (hop === 0) {
          startedLoopback = isLoopbackMarketplaceHost(safeUrl.hostname);
        }

        const usePinnedSocket =
          !isCustomMockFetch &&
          options?.pinResolvedIp !== false &&
          Boolean(route) &&
          safeUrl.protocol === "https:" &&
          !(await hasActiveElectronSystemProxy(safeUrl.href));

        if (usePinnedSocket && route) {
          const pinned = await pinnedDirectHttpsGetJson(safeUrl, route, headers, signal);
          if (MARKETPLACE_REDIRECT_STATUSES.has(pinned.status)) {
            const loc = pinned.headers.get("location");
            if (!loc) return { items: [], error: `HTTP ${pinned.status}` };
            if (hop === MAX_MARKETPLACE_REDIRECTS) return { items: [], error: "市场源重定向次数过多" };
            currentUrl = new URL(loc, safeUrl).href;
            continue;
          }
          if (pinned.status < 200 || pinned.status >= 300) {
            return { items: [], error: `HTTP ${pinned.status}` };
          }
          return { items: parseCustomMarketplaceJson(pinned.json, source) };
        }

        const res = await fetchImpl(safeUrl.href, {
          headers,
          redirect: "manual",
          signal,
        });
        if (MARKETPLACE_REDIRECT_STATUSES.has(res.status)) {
          const loc = res.headers.get("location");
          await res.body?.cancel().catch(() => {});
          if (!loc) return { items: [], error: `HTTP ${res.status}` };
          if (hop === MAX_MARKETPLACE_REDIRECTS) return { items: [], error: "市场源重定向次数过多" };
          currentUrl = new URL(loc, safeUrl).href;
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return { items: [], error: `HTTP ${res.status}` };
        }
        if (res.url && res.url !== safeUrl.href) {
          if (isBlockedMarketplaceSource({ url: res.url, id: source.id, kind: source.kind })) {
            await res.body?.cancel().catch(() => {});
            return { items: [], error: BLOCKED_CLAUDE_POLICY_REASON };
          }
          validateCustomMarketplaceUrl(res.url, {
            allowLoopbackDev: allowLoopbackHop,
            allowReservedTestTld: isCustomMockFetch && !options?.lookupImpl,
          });
        }
        const json = await readResponseJson(res);
        return { items: parseCustomMarketplaceJson(json, source) };
      }
      return { items: [], error: "市场源重定向次数过多" };
    }
    // Local file or directory containing marketplace.json
    const candidates = [
      url,
      join(url, "marketplace.json"),
      join(url, ".agents", "plugins", "marketplace.json"),
    ];
    for (const candidate of candidates) {
      const json = await readJsonSafe<unknown>(candidate, marketplaceRoot(url));
      if (json) {
        const items = parseCustomMarketplaceJson(json, { ...source, url: candidate });
        for (const item of items) {
          if (item.installSpec.kind !== "local_dir") continue;
          try {
            item.installSpec.dirPath = await resolveMarketplaceLocalDirectory(url, item.installSpec.dirPath);
          } catch {
            item.installSpec = {
              kind: "manual",
              reason: "插件目录不存在或超出本地市场范围，请核对发布者提供的安装路径。",
            };
          }
        }
        return { items };
      }
    }
    return { items: [], error: "未在指定路径找到 marketplace.json" };
  } catch (err) {
    return { items: [], error: err instanceof Error ? err.message : String(err) };
  }
}
