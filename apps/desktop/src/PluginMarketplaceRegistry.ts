import { registryDefaults } from "../../../packages/config-store/src/McpPackageDefaults.js";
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

export async function fetchCustomMarketplaceSource(
  source: MarketplaceSourceConfig,
  fetchImpl: typeof fetch
): Promise<{ items: MarketplacePluginItem[]; error?: string }> {
  const url = (source.url ?? "").trim();
  if (!url) return { items: [], error: "缺少市场源地址" };
  if (isBlockedMarketplaceSource(source)) {
    return { items: [], error: BLOCKED_CLAUDE_POLICY_REASON };
  }
  try {
    if (/^https?:\/\//i.test(url)) {
      const res = await fetchImpl(url, {
        headers: { Accept: "application/json", "User-Agent": "Veloom-Desktop/0.1" },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) return { items: [], error: `HTTP ${res.status}` };
      const json = await readResponseJson(res);
      return { items: parseCustomMarketplaceJson(json, source) };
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
