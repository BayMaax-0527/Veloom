import type {
  MarketplacePluginItem,
  McpServerConfig,
  PluginManifest,
} from "../../../packages/shared/src/Types.js";
import {
  cleanText,
  marketplaceMcpIdentity,
  marketplaceMcpInstallId,
  marketplaceMcpInstallKey,
  marketplaceMcpMatches,
} from "./PluginMarketplaceCommon.js";

/**
 * Curated open-standard official Remote MCP catalog.
 * Used as instant warm baseline + offline fallback when registry.modelcontextprotocol.io
 * cannot be reached (e.g., before proxy setup). Live registry items cleanly supersede/merge with these.
 */
export const CURATED_OPEN_MCP_CATALOG: ReadonlyArray<
  Omit<MarketplacePluginItem, "installed" | "sourceId" | "sourceName" | "sourceKind">
> = [
  {
    id: "mcp:github",
    name: "github",
    displayName: "GitHub",
    shortDescription: "检索与管理仓库、Issues、PR、代码审查与提交动态",
    longDescription:
      "GitHub 官方 Remote MCP 服务，支持检索仓库、阅读与创建 Issues/PR、分析代码变更并接入 Veloom 脉络巡检与草稿回发。",
    developer: "GitHub",
    category: "开发与代码",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Write", "Remote MCP"],
    brandColor: "#1F2328",
    logoUrl: "https://github.githubassets.com/favicons/favicon.svg",
    logoFallbacks: [
      "https://github.com/github.png?size=128",
      "https://icons.duckduckgo.com/ip3/github.com.ico",
    ],
    homepageUrl: "https://github.com/github/github-mcp-server",
    defaultPrompts: ["汇总我本周需要审阅的 Pull Requests", "帮我起草这个 Issue 的回复草稿"],
    installSpec: {
      kind: "mcp_http",
      url: "https://api.githubcopilot.com/mcp/",
      authRequired: true,
      serverName: "GitHub",
    },
    featured: true,
  },
  {
    id: "mcp:notion",
    name: "notion",
    displayName: "Notion",
    shortDescription: "读取、搜索并整理 Notion 文档、数据库与项目知识库",
    longDescription:
      "Notion 官方 Remote MCP 服务，通过标准 OAuth 2.1 授权后即可跨引擎检索页面与数据库，并配合 Veloom 脉络沉淀与文档草稿修订。",
    developer: "Notion",
    category: "知识与文档",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Write", "OAuth 2.1"],
    brandColor: "#191919",
    logoUrl: "https://www.google.com/s2/favicons?domain=notion.so&sz=128",
    homepageUrl: "https://developers.notion.com/docs/mcp",
    defaultPrompts: ["检索 Notion 中关于本季度路线图的最新结论", "把刚才的讨论整理成 Notion 会议纪要草稿"],
    installSpec: {
      kind: "mcp_http",
      url: "https://mcp.notion.com/mcp",
      authRequired: true,
      serverName: "Notion",
    },
    featured: true,
  },
  {
    id: "mcp:linear",
    name: "linear",
    displayName: "Linear",
    shortDescription: "跟踪研发任务、迭代进度、阻塞项并起草状态更新",
    longDescription:
      "Linear 官方 Remote MCP 服务，支持标准 OAuth 2.1 登录，用于巡检分配给你的 Issues、梳理依赖阻塞并预制评论或项目更新草稿。",
    developer: "Linear",
    category: "协作与办公",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Write", "OAuth 2.1"],
    brandColor: "#5E6AD2",
    logoUrl: "https://www.google.com/s2/favicons?domain=linear.app&sz=128",
    homepageUrl: "https://linear.app/docs/mcp",
    defaultPrompts: ["梳理我负责的高优先级阻塞任务", "根据进展起草本周迭代同步草稿"],
    installSpec: {
      kind: "mcp_http",
      url: "https://mcp.linear.app/mcp",
      authRequired: true,
      serverName: "Linear",
    },
    featured: true,
  },
  {
    id: "mcp:figma",
    name: "figma",
    displayName: "Figma",
    shortDescription: "读取设计稿结构、组件变量、标注评论与设计上下文",
    longDescription:
      "Figma 官方 Remote MCP 服务，直接把画布节点、样式变量与评审评论引入对话与本地开发任务。",
    developer: "Figma",
    category: "设计与媒体",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Interactive", "OAuth 2.1"],
    brandColor: "#A259FF",
    logoUrl: "https://www.google.com/s2/favicons?domain=figma.com&sz=128",
    homepageUrl: "https://help.figma.com/hc/en-us/articles/32132100833559",
    defaultPrompts: ["提取这份 Figma 设计稿的配色与间距规范", "汇总设计稿中的未解决评论"],
    installSpec: {
      kind: "mcp_http",
      url: "https://mcp.figma.com/mcp",
      authRequired: true,
      serverName: "Figma",
    },
    featured: true,
  },
  {
    id: "mcp:atlassian",
    name: "atlassian",
    displayName: "Atlassian (Jira & Confluence)",
    shortDescription: "跨引擎检索 Jira 工单与 Confluence 文档并起草跟进",
    longDescription:
      "Atlassian 官方 Remote MCP 服务，支持标准 OAuth 2.1 授权访问 Jira 与 Confluence，适合巡检工单变更与编写评审回复。",
    developer: "Atlassian",
    category: "协作与办公",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Write", "OAuth 2.1"],
    brandColor: "#0052CC",
    logoUrl: "https://www.google.com/s2/favicons?domain=atlassian.com&sz=128",
    homepageUrl: "https://support.atlassian.com/rovo/docs/getting-started-with-the-atlassian-remote-mcp-server/",
    defaultPrompts: ["汇总 Jira 中分配给我的待处理工单", "对照 Confluence 架构文档核对当前需求差异"],
    installSpec: {
      kind: "mcp_http",
      url: "https://mcp.atlassian.com/v1/mcp",
      authRequired: true,
      serverName: "Atlassian",
    },
    featured: true,
  },
  {
    id: "mcp:cloudflare",
    name: "cloudflare",
    displayName: "Cloudflare Docs",
    shortDescription: "免登录直连 Cloudflare 官方文档检索与架构参考",
    longDescription:
      "Cloudflare 官方公开 Remote MCP 文档服务，开箱即用无需登录，随时检索 Workers、R2、D1 与网络配置文档。",
    developer: "Cloudflare",
    category: "云服务与运维",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Remote MCP"],
    brandColor: "#F38020",
    logoUrl: "https://www.google.com/s2/favicons?domain=cloudflare.com&sz=128",
    homepageUrl: "https://developers.cloudflare.com/agents/model-context-protocol/",
    defaultPrompts: ["查询 Cloudflare Workers 定时触发器的最新配置写法"],
    installSpec: {
      kind: "mcp_http",
      url: "https://docs.mcp.cloudflare.com/mcp",
      authRequired: false,
      serverName: "Cloudflare Docs",
    },
    featured: true,
  },
  {
    id: "mcp:context7",
    name: "context7",
    displayName: "Context7",
    shortDescription: "实时检索主流开源库最新官方文档与精准 API 示例",
    longDescription:
      "Context7 Remote MCP 服务，按库名与版本实时拉取最新文档片段，避免模型使用过时 API。",
    developer: "Upstash",
    category: "知识与文档",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Remote MCP"],
    brandColor: "#10B981",
    logoUrl: "https://www.google.com/s2/favicons?domain=context7.com&sz=128",
    homepageUrl: "https://context7.com",
    defaultPrompts: ["查阅 Electron 35 WebContents 下载事件的官方最新用法"],
    installSpec: {
      kind: "mcp_http",
      url: "https://mcp.context7.com/mcp",
      authRequired: false,
      serverName: "Context7",
    },
    featured: true,
  },
  {
    id: "mcp:sentry",
    name: "sentry",
    displayName: "Sentry",
    shortDescription: "巡检线上异常堆栈、定位根因并起草修复方案",
    longDescription:
      "Sentry 官方 Remote MCP 服务，通过标准 OAuth 2.1 连接错误监控项目，帮助快速分析线上报错趋势。",
    developer: "Sentry",
    category: "云服务与运维",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "OAuth 2.1"],
    brandColor: "#362D59",
    logoUrl: "https://www.google.com/s2/favicons?domain=sentry.io&sz=128",
    homepageUrl: "https://docs.sentry.io/product/sentry-mcp/",
    defaultPrompts: ["列出最近 24 小时新增的高频异常并给出排查建议"],
    installSpec: {
      kind: "mcp_http",
      url: "https://mcp.sentry.dev/mcp",
      authRequired: true,
      serverName: "Sentry",
    },
    featured: false,
  },
  {
    id: "mcp:stripe",
    name: "stripe",
    displayName: "Stripe",
    shortDescription: "查询支付文档、账单对象与集成接口定义",
    longDescription: "Stripe 官方 Remote MCP 服务，支持标准 OAuth 2.1 授权查询与调试 Stripe 集成。",
    developer: "Stripe",
    category: "数据与数据库",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "OAuth 2.1"],
    brandColor: "#635BFF",
    logoUrl: "https://www.google.com/s2/favicons?domain=stripe.com&sz=128",
    homepageUrl: "https://docs.stripe.com/mcp",
    installSpec: {
      kind: "mcp_http",
      url: "https://mcp.stripe.com",
      authRequired: true,
      serverName: "Stripe",
    },
    featured: false,
  },
  {
    id: "mcp:canva",
    name: "canva",
    displayName: "Canva",
    shortDescription: "检索、审阅与整理 Canva 设计稿与演示素材",
    longDescription: "Canva 官方 Remote MCP 服务，通过标准 OAuth 2.1 授权后跨引擎协作处理演示与视觉稿。",
    developer: "Canva",
    category: "设计与媒体",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Write", "OAuth 2.1"],
    brandColor: "#00C4CC",
    logoUrl: "https://www.google.com/s2/favicons?domain=canva.com&sz=128",
    homepageUrl: "https://www.canva.dev/docs/connect/",
    installSpec: {
      kind: "mcp_http",
      url: "https://mcp.canva.com/mcp",
      authRequired: true,
      serverName: "Canva",
    },
    featured: false,
  },
];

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

const CATEGORY_RULES: ReadonlyArray<{ category: (typeof OPEN_MCP_CATEGORY_ORDER)[number]; pattern: RegExp }> = [
  {
    category: "协作与办公",
    pattern:
      /\b(slack|teams|discord|email|gmail|outlook|mail|calendar|jira|linear|asana|trello|clickup|todo|task|issue|ticket|meeting|crm|hubspot|salesforce|zendesk|intercom|feishu|lark|dingtalk|whatsapp|telegram|messaging|workspace|office|hr|recruiting)\b/i,
  },
  {
    category: "知识与文档",
    pattern:
      /\b(docs?|documentation|wiki|notion|confluence|obsidian|memory|knowledge|notes?|notebook|pdf|markdown|manual|guide|reference|rag|context|library|book|readwise|zotero|paper|research|study)\b/i,
  },
  {
    category: "开发与代码",
    pattern:
      /\b(github|gitlab|bitbucket|git|code|coding|repo|repository|ide|editor|sdk|api|graphql|openapi|swagger|debug|test|testing|playwright|puppeteer|browser|chrome|devtools|terminal|shell|cli|npm|pypi|typescript|python|rust|java|go|swift|xcode|android|ios|frontend|backend|refactor|lint|ci|cd|developer)\b/i,
  },
  {
    category: "数据与数据库",
    pattern:
      /\b(sql|postgres|postgresql|mysql|sqlite|mongodb|mongo|redis|clickhouse|supabase|snowflake|bigquery|duckdb|database|db|analytics|bi|metric|chart|graph|dashboard|spreadsheet|excel|sheet|csv|finance|financial|stock|crypto|trading|stripe|payment|billing|invoice|accounting|erp)\b/i,
  },
  {
    category: "云服务与运维",
    pattern:
      /\b(cloud|cloudflare|aws|gcp|azure|vercel|netlify|heroku|fly\.io|railway|docker|kubernetes|k8s|terraform|ansible|sentry|datadog|grafana|prometheus|opentelemetry|log|logging|monitor|monitoring|observability|alert|incident|deploy|deployment|infra|infrastructure|devops|security|auth|oauth|iam|vault|dns|cdn|server)\b/i,
  },
  {
    category: "搜索与联网",
    pattern:
      /\b(search|web|scrape|scraping|crawler?|fetch|http|rss|news|exa|tavily|brave|perplexity|google|bing|arxiv|scholar|maps?|geo|location|weather|flight|hotel|travel)\b/i,
  },
  {
    category: "设计与媒体",
    pattern:
      /\b(figma|canva|design|ui|ux|image|photo|picture|video|movie|audio|voice|tts|speech|music|podcast|3d|blender|svg|canvas|draw|diagram|mermaid|youtube|spotify|media|creative)\b/i,
  },
];

export function classifyMcpServerCategory(srv: Record<string, unknown>, rawName: string, description: string): string {
  // Publisher-provided categories and tags take precedence over name and prose.
  const meta = srv._meta as Record<string, unknown> | undefined;
  const pubMeta = (meta?.["io.modelcontextprotocol.registry/publisher-provided"] ??
    meta?.publisher ??
    meta) as Record<string, unknown> | undefined;
  const pubHints = [
    cleanText(pubMeta?.category),
    ...(Array.isArray(pubMeta?.tags) ? pubMeta.tags.map((t) => cleanText(t)) : []),
    ...(Array.isArray(pubMeta?.categories) ? pubMeta.categories.map((t) => cleanText(t)) : []),
  ]
    .filter(Boolean)
    .join(" ");

  // Product names and publisher hints carry more information than hosting namespaces
  // and words such as "GitHub", "API", and "MCP server" in generic descriptions.
  const name = rawName.split("/").at(-1) ?? rawName;
  const normalize = (text: string) => text.replace(/[_-]/g, " ").replace(/\b(?:mcp|server|api)\b/gi, " ");
  for (const text of [pubHints, cleanText(srv.title), name, description]) {
    const direct = OPEN_MCP_CATEGORY_ORDER.find((category) => text.includes(category));
    if (direct) return direct;
    const rule = CATEGORY_RULES.find(({ pattern }) => pattern.test(normalize(text)));
    if (rule) return rule.category;
  }
  return "其他工具";
}

const POPULAR_BRAND_PATTERN =
  /\b(github|notion|linear|figma|atlassian|jira|confluence|cloudflare|context7|sentry|stripe|canva|slack|gmail|google[-_ ]?(?:drive|calendar|docs|sheets|maps)|outlook|teams|todoist|asana|trello|clickup|airtable|firecrawl|exa|tavily|brave|perplexity|playwright|puppeteer|chrome|postgres|postgresql|supabase|mongodb|redis|snowflake|bigquery|vercel|netlify|docker|kubernetes|datadog|aws|adobe|hubspot|salesforce|zendesk|dropbox|box|zoom|granola|plaud|obsidian|raycast|shopify)\b/i;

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
}): number {
  let score = 0;
  if (item.featured) score += 120;
  if (item.installed) score += 35;
  if (item.hasExplicitIcon) score += 28;
  else if (item.logoUrl) score += 12;
  if (item.isRemoteMcp) score += 22;
  if (item.homepageUrl) score += 10;
  if (item.shortDescription.length >= 36 && !item.shortDescription.endsWith("官方注册 MCP 服务")) score += 10;
  if (item.category !== "其他工具") score += 20;
  const hay = `${item.name} ${item.displayName} ${item.developer ?? ""}`;
  if (POPULAR_BRAND_PATTERN.test(hay)) score += 45;
  if (/^(?:com|dev|ai|io\.modelcontextprotocol)\./i.test(item.name)) score += 16;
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

const curatedEndpoints = new Map(
  CURATED_OPEN_MCP_CATALOG.map((item) => [marketplaceMcpInstallKey(item.installSpec), item])
);

export function mergeRegistryItems(items: MarketplacePluginItem[]): MarketplacePluginItem[] {
  const seen = new Map<string, MarketplacePluginItem>();
  for (const item of items) {
    const identity = marketplaceMcpInstallKey(item.installSpec);
    const curated = identity ? curatedEndpoints.get(identity) : undefined;
    const merged =
      curated && item.id !== curated.id
        ? {
            ...curated,
            ...item,
            id: curated.id,
            featured: curated.featured,
            defaultPrompts: curated.defaultPrompts,
            brandColor: curated.brandColor,
            installSpec:
              curated.installSpec.kind === "mcp_http" && item.installSpec.kind === "mcp_http"
                ? { ...curated.installSpec, ...item.installSpec }
                : item.installSpec,
            popularityScore: undefined,
          }
        : item;
    seen.set(identity ?? item.id, ensurePopularityScore(merged));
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
    const spec = item.installSpec;
    if (spec.kind === "mcp_http" || spec.kind === "mcp_stdio") {
      const matches = servers.get(marketplaceMcpIdentity(spec) ?? "")?.filter((s) => marketplaceMcpMatches(spec, s));
      const match =
        matches?.find((s) => s.id === marketplaceMcpInstallId(spec)) ??
        (matches?.length === 1 ? matches[0] : undefined);
      if (!match) return item;
      const authState = !match.enabled
        ? "disabled"
        : spec.kind === "mcp_stdio" && spec.envKeys?.some((k) => !match.env?.[k])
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
      spec.kind === "builtin"
        ? installedPlugins.find((p) => p.id === spec.pluginId)
        : spec.kind === "local_dir"
          ? installedPlugins.find((p) => !p.bundled && p.settings?.marketplaceDirectory === spec.dirPath)
          : undefined;
    return match ? { ...item, installed: true, enabled: match.enabled, installedPluginId: match.id } : item;
  });
}
