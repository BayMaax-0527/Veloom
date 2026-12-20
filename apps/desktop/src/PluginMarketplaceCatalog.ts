import { registryDefaults } from "../../../packages/config-store/src/McpPackageDefaults.js";
import type {
  MarketplacePluginItem,
  McpServerConfig,
  PluginManifest,
} from "../../../packages/shared/src/Types.js";
import { tencentLocationEndpoint } from "../../../packages/shared/src/PluginMarketplaceTypes.js";
import {
  cleanText,
  marketplaceMcpIdentity,
  marketplaceMcpInstallId,
  marketplaceMcpInstallKey,
  marketplaceMcpMatches,
} from "./PluginMarketplaceCommon.js";
import {
  CURATED_OPEN_MCP_CATALOG,
  OFFICIAL_NAME_TO_CURATED_ID,
  OFFICIAL_REPO_TO_CURATED_ID,
  type CuratedPluginSeed,
} from "./PluginMarketplaceCuratedData.js";
import {
  CURATED_DOMESTIC_OFFICIAL_CATALOG,
  DOMESTIC_OFFICIAL_NAME_TO_CURATED_ID,
  DOMESTIC_OFFICIAL_REPO_TO_CURATED_ID,
} from "./PluginMarketplaceDomesticData.js";
import { LIVE_PUBLISHER_SIGNALS, extractGithubRepoSlug } from "./PluginMarketplaceOfficialSources.js";

export const ALL_CURATED_MARKETPLACE_CATALOG: ReadonlyArray<CuratedPluginSeed> = [
  ...CURATED_DOMESTIC_OFFICIAL_CATALOG,
  ...CURATED_OPEN_MCP_CATALOG,
];

const MERGED_OFFICIAL_NAME_TO_CURATED_ID: Readonly<Record<string, string>> = {
  ...OFFICIAL_NAME_TO_CURATED_ID,
  ...DOMESTIC_OFFICIAL_NAME_TO_CURATED_ID,
};

const MERGED_OFFICIAL_REPO_TO_CURATED_ID: Readonly<Record<string, string>> = {
  ...OFFICIAL_REPO_TO_CURATED_ID,
  ...DOMESTIC_OFFICIAL_REPO_TO_CURATED_ID,
};

export { CURATED_DOMESTIC_OFFICIAL_CATALOG, CURATED_OPEN_MCP_CATALOG, type CuratedPluginSeed };

export const OPEN_MCP_CATEGORY_ORDER = [
  "知识与文档",
  "开发与代码",
  "协作与办公",
  "数据与数据库",
  "搜索与联网",
  "云服务与运维",
  "设计与媒体",
  "其他工具",
] as const;

const CATEGORY_RULES: ReadonlyArray<{ category: (typeof OPEN_MCP_CATEGORY_ORDER)[number]; pattern: RegExp }> =
  [
    {
      category: "知识与文档",
      pattern:
        /\b(docs?|documentation|wiki|notion|confluence|obsidian|memory|knowledge|notes?|notebook|pdf|markdown|markitdown|manual|guide|reference|rag|context7?|library|book|readwise|zotero|paper|research|study|drive|dropbox|granola)\b/i,
    },
    {
      category: "开发与代码",
      pattern:
        /\b(github|gitlab|bitbucket|git|code|coding|repo|repository|ide|editor|sdk|api|graphql|openapi|swagger|debug|test|testing|playwright|puppeteer|browser|chrome|devtools|terminal|shell|cli|npm|pypi|typescript|python|rust|java|go|swift|xcode|android|ios|frontend|backend|refactor|lint|ci|cd|developer|serena|huggingface|hugging face|nuxt|svelte)\b/i,
    },
    {
      category: "搜索与联网",
      pattern:
        /\b(search|web|scrape|scraping|crawler?|fetch|http|rss|news|exa|tavily|brave|perplexity|google|bing|arxiv|scholar|consensus|firecrawl|apify|skyvern|searxng|mapbox|maps?|geo|location|weather|flight|hotel|travel)\b/i,
    },
    {
      category: "云服务与运维",
      pattern:
        /\b(cloud|cloudflare|aws|gcp|azure|vercel|netlify|heroku|fly\.io|railway|docker|kubernetes|k8s|terraform|terravision|ansible|sentry|datadog|netdata|pagerduty|grafana|prometheus|opentelemetry|log|logging|monitor|monitoring|observability|alert|incident|deploy|deployment|infra|infrastructure|devops|security|crowdstrike|auth|oauth|iam|vault|dns|cdn|server|firebase)\b/i,
    },
    {
      category: "数据与数据库",
      pattern:
        /\b(sql|postgres|postgresql|mysql|sqlite|mongodb|mongo|redis|clickhouse|supabase|snowflake|bigquery|duckdb|neon|prisma|database|db|analytics|posthog|airtable|bi|metric|chart|graph|dashboard|spreadsheet|excel|sheet|csv|finance|financial|stock|crypto|trading|stripe|payment|billing|invoice|accounting|erp|shopify|fabric|dataverse)\b/i,
    },
    {
      category: "协作与办公",
      pattern:
        /\b(slack|teams|discord|email|gmail|outlook|mail|calendar|jira|linear|asana|trello|clickup|monday|zoom|justcall|telephony|todo|todoist|task|issue|ticket|meeting|crm|hubspot|salesforce|zendesk|intercom|feishu|lark|dingtalk|whatsapp|telegram|messaging|workspace|office|hr|recruiting)\b/i,
    },
    {
      category: "设计与媒体",
      pattern:
        /\b(figma|canva|design|ui|ux|image|photo|picture|video|movie|audio|voice|tts|speech|music|podcast|3d|blender|svg|canvas|draw|drawio|diagram|mermaid|youtube|spotify|media|creative|higgsfield)\b/i,
    },
  ];

export function classifyMcpServerCategory(
  srv: Record<string, unknown>,
  rawName: string,
  description: string
): string {
  // Explicit publisher categories/tags take precedence; product name beats broad GitHub topics & prose.
  const meta = srv._meta as Record<string, unknown> | undefined;
  const pubMeta = (meta?.["io.modelcontextprotocol.registry/publisher-provided"] ??
    meta?.publisher ??
    meta) as Record<string, unknown> | undefined;
  const ghMeta = pubMeta?.github as Record<string, unknown> | undefined;
  const explicitPubHints = [
    cleanText(pubMeta?.category),
    ...(Array.isArray(pubMeta?.tags) ? pubMeta.tags.map((t) => cleanText(t)) : []),
    ...(Array.isArray(pubMeta?.categories) ? pubMeta.categories.map((t) => cleanText(t)) : []),
  ]
    .filter(Boolean)
    .join(" ");
  const ghTopics = Array.isArray(ghMeta?.topics)
    ? ghMeta.topics
        .map((t) => cleanText(t))
        .filter(Boolean)
        .join(" ")
    : "";

  const name = rawName.split("/").at(-1) ?? rawName;
  const normalize = (text: string) => text.replace(/[_-]/g, " ").replace(/\b(?:mcp|server|api)\b/gi, " ");
  for (const text of [
    explicitPubHints,
    cleanText(srv.title),
    cleanText(ghMeta?.displayName),
    name,
    ghTopics,
    description,
  ]) {
    if (!text) continue;
    const direct = OPEN_MCP_CATEGORY_ORDER.find((category) => text.includes(category));
    if (direct) return direct;
    const rule = CATEGORY_RULES.find(({ pattern }) => pattern.test(normalize(text)));
    if (rule) return rule.category;
  }
  return "其他工具";
}

const POPULAR_BRAND_PATTERN =
  /\b(github|notion|linear|figma|atlassian|jira|confluence|cloudflare|context7|sentry|stripe|canva|slack|gmail|google[-_ ]?(?:drive|calendar|docs|sheets|maps)|outlook|teams|todoist|asana|trello|clickup|monday|airtable|firecrawl|exa|tavily|brave|perplexity|playwright|puppeteer|chrome|devtools|markitdown|netdata|serena|skyvern|apify|postgres|postgresql|supabase|mongodb|redis|snowflake|bigquery|neon|prisma|vercel|netlify|docker|kubernetes|datadog|posthog|aws|firebase|terraform|gitlab|adobe|hubspot|salesforce|zendesk|intercom|dropbox|box|zoom|granola|plaud|obsidian|raycast|shopify|consensus)\b/i;

export function computePluginPopularityScore(item: {
  name: string;
  displayName: string;
  shortDescription: string;
  category: string;
  featured?: boolean;
  installed?: boolean;
  logoUrl?: string;
  hasExplicitIcon?: boolean;
  homepageUrl?: string;
  isRemoteMcp?: boolean;
  developer?: string;
  githubStars?: number;
  isOfficialOrg?: boolean;
  benchmarkAligned?: boolean;
  domesticPriority?: number;
  curatedScoreFloor?: number;
}): number {
  let score = 0;
  const hasStars = typeof item.githubStars === "number" && item.githubStars > 0;
  // Silent GitHub popularity heat (log-scaled so stars cleanly drive ordering without rendering numbers in UI)
  if (hasStars) {
    score += Math.round(Math.log10((item.githubStars ?? 0) + 1) * 42);
  }
  if (item.isOfficialOrg) score += 18;
  // Official first-party hosted SaaS Remote MCPs don't always expose a public star-heavy repo;
  // give benchmark-aligned hosted Remote MCPs fair parity alongside GitHub OSS servers.
  if (item.benchmarkAligned) {
    score += !hasStars && item.isRemoteMcp ? 130 : 65;
  }
  if (item.featured) score += 90;
  if (item.installed) score += 35;
  if (item.hasExplicitIcon) score += 24;
  else if (item.logoUrl) score += 10;
  if (item.isRemoteMcp) score += 22;
  if (item.homepageUrl) score += 10;
  if (item.shortDescription.length >= 36 && !item.shortDescription.endsWith("官方注册 MCP 服务")) score += 10;
  if (item.category !== "其他工具") score += 20;
  const hay = `${item.name} ${item.displayName} ${item.developer ?? ""}`;
  if (POPULAR_BRAND_PATTERN.test(hay)) score += 45;
  if (/^(?:com|dev|ai|io\.modelcontextprotocol)\./i.test(item.name)) score += 14;
  if (typeof item.curatedScoreFloor === "number" && item.curatedScoreFloor > 0) {
    score = Math.max(score, item.curatedScoreFloor);
  }
  if (typeof item.domesticPriority === "number" && item.domesticPriority > 0) {
    // Keep verified domestic first-party plugins in deterministic Top-6 slots of each existing category.
    const tierFloor = 600 + item.domesticPriority * 10 + (item.installed ? 2 : 0);
    return Math.max(score, tierFloor);
  }
  return score;
}

export function ensurePopularityScore(item: MarketplacePluginItem): MarketplacePluginItem {
  if (typeof item.popularityScore === "number") return item;
  return {
    ...item,
    popularityScore: computePluginPopularityScore({
      name: item.name,
      displayName: item.displayName,
      shortDescription: item.shortDescription,
      category: item.category,
      featured: item.featured,
      installed: item.installed,
      logoUrl: item.logoUrl,
      homepageUrl: item.homepageUrl,
      isRemoteMcp: item.installSpec.kind === "mcp_http",
      developer: item.developer,
    }),
  };
}

export function mcpCategoryPriority(category: string): number {
  const idx = OPEN_MCP_CATEGORY_ORDER.indexOf(category as (typeof OPEN_MCP_CATEGORY_ORDER)[number]);
  return idx >= 0 ? idx : OPEN_MCP_CATEGORY_ORDER.length;
}

const curatedById = new Map<string, CuratedPluginSeed>(
  ALL_CURATED_MARKETPLACE_CATALOG.map((item) => [item.id, item])
);

const curatedByEndpoint = new Map<string, CuratedPluginSeed>();
const curatedByOfficialHost = new Map<string, CuratedPluginSeed>();
const curatedByBrandTitle = new Map<string, CuratedPluginSeed>();

function normalizeServiceBrandKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(?:remote|official|rovo|mcp|server|plugin|connector|app)\b/g, " ")
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

function hasCustomFixedHeaders(spec: MarketplacePluginItem["installSpec"]): boolean {
  return spec.kind === "mcp_http" && Boolean(spec.headers && Object.keys(spec.headers).length > 0);
}

function officialRemoteHostKey(spec: MarketplacePluginItem["installSpec"]): string | null {
  if (spec.kind !== "mcp_http" || hasCustomFixedHeaders(spec)) return null;
  try {
    const parsed = new URL(spec.url);
    const host = parsed.hostname.toLowerCase();
    // Only collapse verified vendor `mcp.<brand>.*` or Google `<app>mcp.googleapis.com` endpoints
    // when no custom headers are present, keeping arbitrary third-party paths case-sensitively distinct.
    if (
      host.startsWith("mcp.") ||
      /^[a-z]+mcp\.googleapis\.com$/i.test(host) ||
      host === "api.githubcopilot.com"
    ) {
      return `official-host:${host}`;
    }
    return null;
  } catch {
    return null;
  }
}

for (const seed of ALL_CURATED_MARKETPLACE_CATALOG) {
  const exact = marketplaceMcpInstallKey(seed.installSpec);
  if (exact) curatedByEndpoint.set(exact, seed);
  const hostKey = officialRemoteHostKey(seed.installSpec);
  if (hostKey && !curatedByOfficialHost.has(hostKey)) curatedByOfficialHost.set(hostKey, seed);
  const brandKey = normalizeServiceBrandKey(seed.displayName);
  if (brandKey && !curatedByBrandTitle.has(brandKey)) curatedByBrandTitle.set(brandKey, seed);
}

function extractNormalizedRepoSlug(item: MarketplacePluginItem): string | null {
  const signals = LIVE_PUBLISHER_SIGNALS.get(item);
  const fromRepo = extractGithubRepoSlug(signals?.repoUrl) ?? extractGithubRepoSlug(item.homepageUrl);
  if (fromRepo) return fromRepo;
  const stripped = item.name.replace(/^(?:io|com)\.github\./i, "");
  if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(stripped) && !stripped.includes(".")) {
    return stripped.toLowerCase();
  }
  return null;
}

function findCuratedSeed(item: MarketplacePluginItem): CuratedPluginSeed | undefined {
  const byId = curatedById.get(item.id);
  if (byId) return byId;

  const byOfficialName = MERGED_OFFICIAL_NAME_TO_CURATED_ID[item.name.toLowerCase()];
  if (byOfficialName) return curatedById.get(byOfficialName);

  const exactKey = marketplaceMcpInstallKey(item.installSpec);
  if (exactKey) {
    const byExact = curatedByEndpoint.get(exactKey);
    if (byExact) return byExact;
  }

  const hostKey = officialRemoteHostKey(item.installSpec);
  if (hostKey) {
    const byHost = curatedByOfficialHost.get(hostKey);
    if (byHost) return byHost;
  }

  const repoSlug = extractNormalizedRepoSlug(item);
  if (repoSlug && MERGED_OFFICIAL_REPO_TO_CURATED_ID[repoSlug]) {
    return curatedById.get(MERGED_OFFICIAL_REPO_TO_CURATED_ID[repoSlug]);
  }

  if (!hasCustomFixedHeaders(item.installSpec)) {
    const brandKey = normalizeServiceBrandKey(item.displayName);
    if (brandKey && curatedByBrandTitle.has(brandKey)) {
      const candidate = curatedByBrandTitle.get(brandKey)!;
      const devLow = (item.developer ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const candDevLow = (candidate.developer ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
      if (
        (devLow && candDevLow && (devLow.includes(candDevLow) || candDevLow.includes(devLow))) ||
        brandKey === normalizeServiceBrandKey(candidate.name)
      ) {
        return candidate;
      }
    }
  }
  return undefined;
}

function dedupeBucketKey(item: MarketplacePluginItem, curated?: CuratedPluginSeed): string {
  if (curated) return `curated:${curated.id}`;
  if (!hasCustomFixedHeaders(item.installSpec)) {
    const normTitle = normalizeServiceBrandKey(item.displayName);
    if (normTitle === "desktopcommander") return "service:desktopcommander";
    if (item.name === "io.github.mapbox/mcp-devkit-server" || item.name === "io.github.mapbox/mcp-server") {
      return "service:mapbox";
    }
    if (item.name === "io.github.ClickHouse/loom" || item.name === "io.github.ClickHouse/mcp-clickhouse") {
      return "service:clickhouse";
    }
    const hostKey = officialRemoteHostKey(item.installSpec);
    if (hostKey) return hostKey;
  }
  const exact = marketplaceMcpInstallKey(item.installSpec);
  if (exact) return `install:${exact}`;
  const repoSlug = extractNormalizedRepoSlug(item);
  if (repoSlug) return `repo:${repoSlug}`;
  return `item:${item.id}`;
}

function installSpecPriority(spec: MarketplacePluginItem["installSpec"]): number {
  if (
    spec.kind === "mcp_http" ||
    spec.kind === "cli_connector" ||
    spec.kind === "repo_plugin" ||
    spec.kind === "speech_runtime"
  )
    return 3;
  if (spec.kind === "mcp_stdio") return 2;
  if (spec.kind === "local_dir") return 1;
  return 0;
}

function mergeTwoItems(prev: MarketplacePluginItem, next: MarketplacePluginItem): MarketplacePluginItem {
  const prevSpecRank = installSpecPriority(prev.installSpec);
  const nextSpecRank = installSpecPriority(next.installSpec);
  const primary = prevSpecRank >= nextSpecRank ? prev : next;
  const secondary = primary === prev ? next : prev;
  const bestScore = Math.max(prev.popularityScore ?? 0, next.popularityScore ?? 0);

  return {
    ...secondary,
    ...primary,
    shortDescription: primary.shortDescription || secondary.shortDescription,
    longDescription: primary.longDescription || secondary.longDescription,
    brandColor: primary.brandColor || secondary.brandColor,
    defaultPrompts: primary.defaultPrompts?.length ? primary.defaultPrompts : secondary.defaultPrompts,
    logoUrl: primary.logoUrl || secondary.logoUrl,
    logoFallbacks: primary.logoFallbacks?.length ? primary.logoFallbacks : secondary.logoFallbacks,
    homepageUrl: primary.homepageUrl || secondary.homepageUrl,
    version: primary.version || secondary.version,
    featured: Boolean(primary.featured || secondary.featured),
    recommendedRank: primary.recommendedRank ?? secondary.recommendedRank,
    popularityScore: bestScore,
  };
}

export function mergeRegistryItems(items: MarketplacePluginItem[]): MarketplacePluginItem[] {
  const seen = new Map<string, MarketplacePluginItem>();

  for (const rawItem of items) {
    const item = ensurePopularityScore(rawItem);
    const curated = findCuratedSeed(item);
    const bucketKey = dedupeBucketKey(item, curated);

    let normalized: MarketplacePluginItem = item;
    if (curated && item.id !== curated.id) {
      const { benchmarkAligned, domesticPriority, curatedScoreFloor, ...curatedFields } = curated;
      const curatedScore = computePluginPopularityScore({
        name: curatedFields.name,
        displayName: curatedFields.displayName,
        shortDescription: curatedFields.shortDescription,
        category: curatedFields.category,
        featured: curatedFields.featured,
        logoUrl: curatedFields.logoUrl,
        hasExplicitIcon: true,
        homepageUrl: curatedFields.homepageUrl,
        isRemoteMcp: curatedFields.installSpec.kind === "mcp_http",
        developer: curatedFields.developer,
        benchmarkAligned,
        domesticPriority,
        curatedScoreFloor,
      });
      // Prefer verified curated first-party Remote MCP & crisp Chinese metadata while absorbing live popularity & version
      normalized = {
        ...item,
        ...curatedFields,
        sourceId: item.sourceId,
        sourceName: item.sourceName,
        sourceKind: item.sourceKind,
        installed: item.installed,
        version: item.version || curatedFields.version,
        installSpec: curatedFields.installSpec,
        popularityScore: Math.max(curatedScore, item.popularityScore ?? 0),
      };
    }

    const existing = seen.get(bucketKey);
    if (!existing) {
      seen.set(bucketKey, normalized);
    } else {
      seen.set(bucketKey, mergeTwoItems(existing, normalized));
    }
  }
  return [...seen.values()];
}

export function decorateInstalledStatus(
  items: MarketplacePluginItem[],
  installedPlugins: PluginManifest[],
  installedMcpServers: McpServerConfig[]
): MarketplacePluginItem[] {
  const servers = new Map<string, McpServerConfig[]>();
  for (const server of installedMcpServers) {
    if (server.source !== "user") continue;
    const key = marketplaceMcpIdentity(server);
    if (key) servers.set(key, [...(servers.get(key) ?? []), server]);
  }

  return items.map((item) => {
    if (item.sourceKind === "mcp_registry" && item.installSpec.kind === "mcp_stdio")
      item = { ...item, installSpec: registryDefaults(item.installSpec) };
    const spec = item.installSpec;
    if (spec.kind === "mcp_http" || spec.kind === "mcp_stdio") {
      const matches = servers
        .get(marketplaceMcpIdentity(spec) ?? "")
        ?.filter((s) => marketplaceMcpMatches(spec, s));
      const match =
        matches?.find((s) => s.id === marketplaceMcpInstallId(spec)) ??
        (matches?.length === 1 ? matches[0] : undefined);
      if (!match) return item;
      const keyedEndpoint = match.transport === "http" ? tencentLocationEndpoint(match.url) : null;
      const authState = !match.enabled
        ? "disabled"
        : (keyedEndpoint && !keyedEndpoint.searchParams.get("key")?.trim()) ||
            (spec.kind === "mcp_stdio" && spec.envKeys?.some((k) => !match.env?.[k]))
          ? "needs_config"
          : spec.kind === "mcp_http" &&
              spec.authRequired &&
              !match.hasAuthToken &&
              !Object.entries(match.headers ?? {}).some(
                ([key, value]) => key.toLowerCase() === "authorization" && value.trim()
              )
            ? "needs_login"
            : "ready";
      return { ...item, installed: true, enabled: match.enabled, installedMcpId: match.id, authState };
    }
    const match =
      spec.kind === "builtin" || spec.kind === "cli_connector" || spec.kind === "repo_plugin"
        ? installedPlugins.find((p) => p.id === spec.pluginId)
        : spec.kind === "local_dir"
          ? installedPlugins.find((p) => !p.bundled && p.settings?.marketplaceDirectory === spec.dirPath)
          : undefined;
    return match ? { ...item, installed: true, enabled: match.enabled, installedPluginId: match.id } : item;
  });
}
