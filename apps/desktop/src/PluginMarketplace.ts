import { join } from "node:path";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import type {
  MarketplaceCatalogResponse,
  MarketplacePluginItem,
  MarketplaceSourceConfig,
  MarketplaceSourceStatus,
  McpServerConfig,
  PluginManifest,
} from "@veloom/shared/Types.js";
import {
  ALL_CURATED_MARKETPLACE_CATALOG,
  CURATED_DOMESTIC_OFFICIAL_CATALOG,
  CURATED_OPEN_MCP_CATALOG,
  OPEN_MCP_CATEGORY_ORDER,
  classifyMcpServerCategory,
  computePluginPopularityScore,
  decorateInstalledStatus,
  mcpCategoryPriority,
  mergeRegistryItems,
} from "./PluginMarketplaceCatalog.js";
import {
  discoverAntigravityPlugins,
  discoverClaudeInstalledPlugins,
  discoverCodexMarketplace,
  discoverGeminiInstalledPlugins,
} from "./PluginMarketplaceCodex.js";
import {
  cleanText,
  displayOnly,
  ensureIconFallbacks,
  isPluginCompatibleWithEngine,
  marketplaceMcpIdentity,
  marketplaceMcpInstallId,
  marketplaceMcpMatches,
  matchesQuery,
  normalizeMarketplaceSourceName,
  readJsonSafe,
  resolveMarketplaceLocalDirectory,
  resolveRegistryIconUrls,
  runExternalPluginCliAction,
  type IconResizer,
} from "./PluginMarketplaceCommon.js";
import {
  fetchCustomMarketplaceSource,
  fetchOfficialMcpRegistry,
  loadMoreOfficialMcpRegistry,
  parseCustomMarketplaceJson,
} from "./PluginMarketplaceRegistry.js";
import { isBlockedThirdPartyWrapper } from "./PluginMarketplaceCuratedData.js";
import {
  GITHUB_MCP_REGISTRY_URL,
  VELOOM_CATALOG_SOURCE_NAME,
  extractGithubRegistryMeta,
  isOfficialBenchmarkMatch,
  type OfficialBenchmarkSnapshot,
  loadOfficialBenchmarkSnapshot,
} from "./PluginMarketplaceOfficialSources.js";

export {
  ALL_CURATED_MARKETPLACE_CATALOG,
  CURATED_DOMESTIC_OFFICIAL_CATALOG,
  CURATED_OPEN_MCP_CATALOG,
  GITHUB_MCP_REGISTRY_URL,
  OPEN_MCP_CATEGORY_ORDER,
  VELOOM_CATALOG_SOURCE_NAME,
  classifyMcpServerCategory,
  computePluginPopularityScore,
  decorateInstalledStatus,
  extractGithubRegistryMeta,
  fetchOfficialMcpRegistry,
  isBlockedThirdPartyWrapper,
  isOfficialBenchmarkMatch,
  isPluginCompatibleWithEngine,
  loadMoreOfficialMcpRegistry,
  loadOfficialBenchmarkSnapshot,
  marketplaceMcpIdentity,
  marketplaceMcpInstallId,
  marketplaceMcpMatches,
  mergeRegistryItems,
  normalizeMarketplaceSourceName,
  parseCustomMarketplaceJson,
  resolveMarketplaceLocalDirectory,
  resolveRegistryIconUrls,
  runExternalPluginCliAction,
  type IconResizer,
};

const CACHE_TTL_MS = 15 * 60 * 1000;
const CATALOG_CACHE_VERSION = 6;

interface MarketplaceCacheFile {
  version?: number;
  updatedAt: string;
  bySource: Record<
    string,
    {
      fetchedAt: string;
      requestTime?: number;
      sourceUrl?: string;
      benchmark?: OfficialBenchmarkSnapshot;
      items: MarketplacePluginItem[];
      nextCursor?: string | null;
      hasMore?: boolean;
      error?: string;
    }
  >;
}

const cacheWriters = new Map<string, Promise<void>>();
let lastRequestTime = 0;

async function readCatalogCache(path: string): Promise<MarketplaceCacheFile> {
  const raw = await readJsonSafe<MarketplaceCacheFile>(path);
  const result: MarketplaceCacheFile = {
    version: CATALOG_CACHE_VERSION,
    updatedAt: "",
    bySource: Object.create(null),
  };
  if (!raw?.bySource || typeof raw.bySource !== "object") return result;
  for (const [id, entry] of Object.entries(raw.bySource)) {
    if (!entry || !Array.isArray(entry.items) || !Number.isFinite(Date.parse(entry.fetchedAt))) continue;
    const items = entry.items.filter(
      (item) =>
        item &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        typeof item.displayName === "string" &&
        typeof item.shortDescription === "string" &&
        typeof item.category === "string" &&
        item.sourceId === id &&
        typeof item.installSpec?.kind === "string" &&
        Array.isArray(item.capabilities)
    );
    result.bySource[id] = {
      ...entry,
      items:
        raw.version === CATALOG_CACHE_VERSION
          ? items
          : items.map((item) => ({
              ...displayOnly(item),
              installSpec: { kind: "manual", reason: "这是旧版缓存目录，请刷新市场后核对安装配置。" },
            })),
    };
    if (raw.version !== CATALOG_CACHE_VERSION) result.bySource[id].requestTime = 0;
  }
  return result;
}

async function saveSourceChanges(
  path: string,
  changes: MarketplaceCacheFile["bySource"],
  requestTime: number
) {
  if (!Object.keys(changes).length) return;
  const write = (cacheWriters.get(path) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const current = await readCatalogCache(path);
      for (const [id, update] of Object.entries(changes)) {
        if ((current.bySource[id]?.requestTime ?? 0) > requestTime) continue;
        current.bySource[id] = { ...update, requestTime };
      }
      current.updatedAt = new Date().toISOString();
      await writeStateJson(path, current);
    });
  cacheWriters.set(path, write);
  try {
    await write;
  } finally {
    if (cacheWriters.get(path) === write) cacheWriters.delete(path);
  }
}

export async function aggregateMarketplaceCatalog(params: {
  configDir: string;
  sources: MarketplaceSourceConfig[];
  installedPlugins: PluginManifest[];
  installedMcpServers: McpServerConfig[];
  codexCommand?: string | null;
  agyCommand?: string | null;
  dwsCommand?: string | null;
  cliEnv?: Record<string, string | undefined>;
  agyCliEnv?: Record<string, string | undefined>;
  discoverHostClis?: boolean;
  resizeIconPng?: IconResizer;
  fetchImpl: typeof fetch;
  forceRefresh?: boolean;
  query?: string;
  wrapRegistryCursor?: (sourceId: string, cursor: string, benchmark: OfficialBenchmarkSnapshot) => string;
}): Promise<MarketplaceCatalogResponse> {
  const cachePath = join(params.configDir, "marketplace-cache.json");
  const requestTime = (lastRequestTime = Math.max(Date.now(), lastRequestTime + 1));
  const cache = await readCatalogCache(cachePath);
  const now = Date.now();
  const q = cleanText(params.query);

  const sourceStatuses: MarketplaceSourceStatus[] = [];
  const allItems: MarketplacePluginItem[] = [];
  const discoveredInstalled: MarketplacePluginItem[] = [];
  const nextCacheBySource: MarketplaceCacheFile["bySource"] = Object.create(null);

  async function loadSource(src: MarketplaceSourceConfig) {
    if (!src.enabled) {
      sourceStatuses.push({
        id: src.id,
        name: src.name,
        kind: src.kind,
        available: true,
        enabled: false,
        count: 0,
        fetchedAt: cache.bySource[src.id]?.fetchedAt ?? null,
        url: src.url,
        builtin: src.builtin,
      });
      return;
    }

    const previous = cache.bySource[src.id];
    const cached = previous && (!previous.sourceUrl || previous.sourceUrl === src.url) ? previous : undefined;
    const cacheFresh =
      !params.forceRefresh &&
      cached &&
      cached.requestTime !== 0 &&
      now - new Date(cached.fetchedAt).getTime() < CACHE_TTL_MS;

    if (src.kind === "mcp_registry") {
      const curatedBaseline: MarketplacePluginItem[] = ALL_CURATED_MARKETPLACE_CATALOG.map((item) => {
        const { benchmarkAligned, domesticPriority, curatedScoreFloor, ...rest } = item;
        return {
          ...rest,
          sourceId: src.id,
          sourceName: src.name,
          sourceKind: "mcp_registry",
          installed: false,
          popularityScore: computePluginPopularityScore({
            name: rest.name,
            displayName: rest.displayName,
            shortDescription: rest.shortDescription,
            category: rest.category,
            featured: rest.featured,
            logoUrl: rest.logoUrl,
            hasExplicitIcon: true,
            homepageUrl: rest.homepageUrl,
            isRemoteMcp: rest.installSpec.kind === "mcp_http",
            developer: rest.developer,
            benchmarkAligned,
            domesticPriority,
            curatedScoreFloor,
          }),
        };
      });

      let liveItems: MarketplacePluginItem[] = [];
      let nextCursor: string | null = null;
      let hasMore = false;
      let error: string | undefined;
      let fromCache = false;
      let fetchedAt = new Date().toISOString();

      let benchmark = await loadOfficialBenchmarkSnapshot({
        configDir: params.configDir,
        fetchImpl: params.fetchImpl,
        forceRefresh: params.forceRefresh,
      });

      if (!q && cacheFresh) {
        benchmark = cached.benchmark ?? benchmark;
        liveItems = cached.items;
        nextCursor = cached.nextCursor ?? null;
        hasMore = Boolean(cached.hasMore ?? cached.nextCursor);
        fromCache = true;
        fetchedAt = cached.fetchedAt;
      } else {
        const live = await fetchOfficialMcpRegistry({
          fetchImpl: params.fetchImpl,
          query: q,
          benchmark,
        });
        liveItems = live.items;
        nextCursor = live.nextCursor;
        hasMore = live.hasMore;
        error = live.error;
        if (!q && (!error || hasMore)) {
          nextCacheBySource[src.id] = {
            fetchedAt,
            sourceUrl: src.url,
            items: liveItems,
            nextCursor,
            hasMore,
            benchmark,
          };
        } else if (error && !hasMore && cached) {
          benchmark = cached.benchmark ?? benchmark;
          liveItems = q ? cached.items.filter((item) => matchesQuery(item, q)) : cached.items;
          nextCursor = q ? null : (cached.nextCursor ?? null);
          hasMore = Boolean(nextCursor);
          fromCache = true;
          fetchedAt = cached.fetchedAt;
        }
      }

      if (nextCursor && params.wrapRegistryCursor)
        nextCursor = params.wrapRegistryCursor(src.id, nextCursor, benchmark);
      const officialOpenMcpItems: MarketplacePluginItem[] = benchmark.openaiMcpItems
        .map((item) => ({
          ...item,
          sourceId: src.id,
          sourceName: src.name,
          sourceKind: "mcp_registry" as const,
          installed: false,
          popularityScore: computePluginPopularityScore({
            name: item.name,
            displayName: item.displayName,
            shortDescription: item.shortDescription,
            category: item.category,
            logoUrl: item.logoUrl,
            hasExplicitIcon: Boolean(item.logoUrl),
            homepageUrl: item.homepageUrl,
            isRemoteMcp: item.installSpec.kind === "mcp_http",
            developer: item.developer,
            benchmarkAligned: true,
          }),
        }))
        .filter((item) => matchesQuery(item, q));

      const normalizedLiveItems = liveItems.map((item) => ({
        ...item,
        sourceId: src.id,
        sourceName: src.name,
      }));

      const merged = mergeRegistryItems([
        ...curatedBaseline.filter((item) => matchesQuery(item, q)),
        ...officialOpenMcpItems,
        ...normalizedLiveItems,
      ]).map(ensureIconFallbacks);
      const list = merged.sort((a, b) => {
        const scoreDiff = (b.popularityScore ?? 0) - (a.popularityScore ?? 0);
        if (scoreDiff !== 0) return scoreDiff;
        const aCat = mcpCategoryPriority(a.category);
        const bCat = mcpCategoryPriority(b.category);
        if (aCat !== bCat) return aCat - bCat;
        return a.displayName.localeCompare(b.displayName);
      });
      allItems.push(...list);
      sourceStatuses.push({
        id: src.id,
        name: src.name,
        kind: src.kind,
        available: true,
        enabled: true,
        count: list.length,
        hasMore,
        nextCursor,
        fetchedAt,
        error: error
          ? `${fromCache ? "已显示缓存目录" : hasMore ? "部分分页暂不可用，可重试" : "已显示离线精选目录"}：${error}`
          : undefined,
        fromCache,
        url: src.url,
        builtin: src.builtin,
      });
      return;
    }

    if (src.kind === "codex") {
      if (!params.codexCommand) {
        sourceStatuses.push({
          id: src.id,
          name: src.name,
          kind: src.kind,
          available: false,
          enabled: true,
          count: 0,
          fetchedAt: null,
          builtin: src.builtin,
        });
        return;
      }
      const codex = await discoverCodexMarketplace({
        codexCommand: params.codexCommand,
        fetchImpl: params.fetchImpl,
        env: params.cliEnv,
        cached: cacheFresh ? cached.items : undefined,
        resizeIconPng: params.resizeIconPng,
      });
      const fetchedAt = new Date().toISOString();
      if (!cacheFresh && codex.available && !codex.error) {
        nextCacheBySource[src.id] = { fetchedAt, items: codex.items };
      }
      const offline = !codex.available && cached;
      const scoped = (offline ? cached.items.map(displayOnly) : codex.items).filter((item) =>
        matchesQuery(item, q)
      );
      allItems.push(...scoped);
      discoveredInstalled.push(...codex.installedItems);
      sourceStatuses.push({
        id: src.id,
        name: src.name,
        kind: src.kind,
        available: codex.available || Boolean(offline),
        enabled: true,
        count: scoped.length,
        fetchedAt: cacheFresh || offline ? cached.fetchedAt : fetchedAt,
        fromCache: Boolean(cacheFresh || offline),
        error: codex.error,
        builtin: src.builtin,
      });
      return;
    }

    if (src.kind === "antigravity") {
      if (!params.agyCommand) {
        sourceStatuses.push({
          id: src.id,
          name: src.name,
          kind: src.kind,
          available: false,
          enabled: true,
          count: 0,
          fetchedAt: null,
          builtin: src.builtin,
        });
        return;
      }
      const agy = await discoverAntigravityPlugins({
        agyCommand: params.agyCommand,
        env: params.agyCliEnv ?? params.cliEnv,
        resizeIconPng: params.resizeIconPng,
      });
      const fetchedAt = new Date().toISOString();
      const scoped = agy.items.filter((item) => matchesQuery(item, q));
      allItems.push(...scoped);
      discoveredInstalled.push(...agy.installedItems);
      sourceStatuses.push({
        id: src.id,
        name: src.name,
        kind: src.kind,
        available: agy.available,
        enabled: true,
        count: scoped.length,
        fetchedAt,
        error: agy.error,
        builtin: src.builtin,
      });
      return;
    }

    // Custom marketplace.json source
    let customItems: MarketplacePluginItem[] = [];
    let error: string | undefined;
    let fromCache = false;
    let fetchedAt = new Date().toISOString();
    if (cacheFresh && /^https?:\/\//i.test(src.url ?? "")) {
      customItems = cached.items;
      fromCache = true;
      fetchedAt = cached.fetchedAt;
    } else {
      const res = await fetchCustomMarketplaceSource(src, params.fetchImpl);
      customItems = res.items;
      error = res.error;
      if (!error) {
        nextCacheBySource[src.id] = { fetchedAt, sourceUrl: src.url, items: customItems };
      } else if (cached && /^https?:\/\//i.test(src.url ?? "")) {
        customItems = cached.items;
        fromCache = true;
        fetchedAt = cached.fetchedAt;
      }
    }
    customItems = customItems.filter((item) => matchesQuery(item, q));
    allItems.push(...customItems);
    sourceStatuses.push({
      id: src.id,
      name: src.name,
      kind: src.kind,
      available: !error || fromCache,
      enabled: true,
      count: customItems.length,
      fetchedAt,
      error,
      fromCache,
      url: src.url,
      builtin: src.builtin,
    });
  }

  const hasCodexSource = params.sources.some((s) => s.kind === "codex" && s.enabled);
  const hasAgySource = params.sources.some((s) => s.kind === "antigravity" && s.enabled);

  await Promise.all([
    ...params.sources
      .filter((src) => src.kind !== "dingtalk" && src.id !== "dingtalk")
      .map(async (src) => {
        try {
          await loadSource(src);
        } catch (error) {
          sourceStatuses.push({
            id: src.id,
            kind: src.kind,
            name: src.name,
            builtin: src.builtin,
            url: src.url,
            available: false,
            enabled: src.enabled,
            count: 0,
            fetchedAt: null,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }),
    // Discover installed host-CLI plugins independently of marketplace tabs so the Installed sidebar stays aware of each CLI.
    ...(!hasCodexSource && params.codexCommand
      ? [
          discoverCodexMarketplace({
            codexCommand: params.codexCommand,
            fetchImpl: params.fetchImpl,
            env: params.cliEnv,
            installedOnly: true,
            resizeIconPng: params.resizeIconPng,
          })
            .then((res) => {
              discoveredInstalled.push(...res.installedItems);
            })
            .catch(() => {}),
        ]
      : []),
    ...(!hasAgySource && params.agyCommand
      ? [
          discoverAntigravityPlugins({
            agyCommand: params.agyCommand,
            env: params.agyCliEnv ?? params.cliEnv,
            resizeIconPng: params.resizeIconPng,
          })
            .then((res) => {
              discoveredInstalled.push(...res.installedItems);
            })
            .catch(() => {}),
        ]
      : []),
    ...(params.discoverHostClis
      ? [
          discoverClaudeInstalledPlugins(params.resizeIconPng)
            .then((items) => {
              discoveredInstalled.push(...items);
            })
            .catch(() => {}),
          discoverGeminiInstalledPlugins(params.resizeIconPng)
            .then((items) => {
              discoveredInstalled.push(...items);
            })
            .catch(() => {}),
        ]
      : []),
  ]);
  if (!q) await saveSourceChanges(cachePath, nextCacheBySource, requestTime).catch(() => {});

  const decorated = decorateInstalledStatus(
    allItems.map(ensureIconFallbacks),
    params.installedPlugins,
    params.installedMcpServers
  );
  const decoratedInstalled = decorateInstalledStatus(
    discoveredInstalled,
    params.installedPlugins,
    params.installedMcpServers
  );

  // Order statuses predictably matching configured source order
  const orderIndex = new Map(params.sources.map((s, idx) => [s.id, idx]));
  sourceStatuses.sort((a, b) => (orderIndex.get(a.id) ?? 99) - (orderIndex.get(b.id) ?? 99));
  const sourceOrder = (a: MarketplacePluginItem, b: MarketplacePluginItem) =>
    (orderIndex.get(a.sourceId) ?? 99) - (orderIndex.get(b.sourceId) ?? 99);
  decorated.sort(sourceOrder);
  decoratedInstalled.sort(sourceOrder);

  return {
    sources: sourceStatuses,
    items: decorated,
    discoveredInstalled: decoratedInstalled,
    fetchedAt: new Date().toISOString(),
  };
}
