import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { writeStateJson } from "../../../packages/shared/src/state-files.js";
import type {
  MarketplaceCatalogResponse,
  MarketplaceInstallSpec,
  MarketplacePluginItem,
  MarketplaceSourceConfig,
  MarketplaceSourceStatus,
  McpServerConfig,
  PluginCapability,
  PluginEngineScope,
  PluginManifest,
} from "../../../packages/shared/src/types.js";

const execFileAsync = promisify(execFile);

const MCP_REGISTRY_BASES = [
  "https://registry.modelcontextprotocol.io/v0.1/servers",
  "https://registry.modelcontextprotocol.io/v0/servers",
];

const CACHE_TTL_MS = 15 * 60 * 1000;

interface MarketplaceCacheFile {
  version?: number;
  updatedAt: string;
  bySource: Record<
    string,
    {
      fetchedAt: string;
      requestTime?: number;
      sourceUrl?: string;
      items: MarketplacePluginItem[];
      nextCursor?: string | null;
      hasMore?: boolean;
      error?: string;
    }
  >;
}

/**
 * Curated open-standard official Remote MCP catalog.
 * Used as instant warm baseline + offline fallback when registry.modelcontextprotocol.io
 * cannot be reached (e.g., before proxy setup). Live registry items cleanly supersede/merge with these.
 */
const CURATED_OPEN_MCP_CATALOG: ReadonlyArray<Omit<MarketplacePluginItem, "installed" | "sourceId" | "sourceName" | "sourceKind">> = [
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

function cleanText(input: unknown, fallback = ""): string {
  return typeof input === "string" ? input.trim() || fallback : fallback;
}

function httpUrl(value: unknown): string | null {
  const raw = cleanText(value);
  if (!raw || /[{}\s]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

type McpInstallSpec = Extract<MarketplaceInstallSpec, { kind: "mcp_http" | "mcp_stdio" }>;

export function marketplaceMcpIdentity(spec: MarketplaceInstallSpec | McpServerConfig): string | null {
  const kind = "kind" in spec ? spec.kind : spec.transport;
  if ((kind === "mcp_http" || kind === "http") && "url" in spec) {
    const url = httpUrl(spec.url);
    return url ? JSON.stringify(["http", url]) : null;
  }
  if ((kind === "mcp_stdio" || kind === "stdio") && "command" in spec && spec.command?.trim()) {
    return JSON.stringify(["stdio", spec.command.trim(), spec.args ?? []]);
  }
  return null;
}

function httpHeaderMap(headers: Record<string, string> | undefined) {
  return new Map(Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value] as const));
}

function marketplaceMcpInstallKey(spec: MarketplaceInstallSpec): string | null {
  const transport = marketplaceMcpIdentity(spec);
  if (!transport || spec.kind !== "mcp_http" || !spec.headers) return transport;
  const headers = httpHeaderMap(spec.headers);
  if (!headers.size) return transport;
  const sorted = [...headers.keys()].sort().map(name => [name, headers.get(name)]);
  return JSON.stringify([transport, sorted]);
}

export function marketplaceMcpInstallId(spec: McpInstallSpec): string {
  const key = marketplaceMcpInstallKey(spec);
  if (!key) throw new Error("MCP 安装配置缺少有效的地址或命令");
  return `mcp-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

export function marketplaceMcpMatches(spec: McpInstallSpec, server: McpServerConfig): boolean {
  const transport = marketplaceMcpIdentity(spec);
  if (!transport || transport !== marketplaceMcpIdentity(server)) return false;
  if (/^mcp-[0-9a-f]{24}$/.test(server.id) && server.id !== marketplaceMcpInstallId(spec)) return false;
  if (spec.kind !== "mcp_http" || !spec.headers) return true;
  const configured = httpHeaderMap(server.headers);
  return Object.entries(spec.headers).every(([name, value]) => configured.get(name.toLowerCase()) === value);
}

function parseSkillFrontmatter(markdown: string, fallbackName: string): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return { name: fallbackName, description: "" };
  const body = match[1];
  const nameMatch = /^name:\s*(.+)$/m.exec(body);
  const strip = (s?: string) => (s ?? "").trim().replace(/^["']|["']$/g, "");
  let description = "";
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const descLine = /^description:\s*(.*)$/.exec(lines[i]);
    if (!descLine) continue;
    const inline = descLine[1].trim();
    if (inline && !/^[>|][-+]?$/.test(inline)) {
      description = strip(inline);
    } else {
      const folded: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[ \t]+/.test(lines[j])) folded.push(lines[j].trim());
        else if (lines[j].trim() === "") continue;
        else break;
      }
      description = folded.join(" ").trim();
    }
    break;
  }
  return {
    name: strip(nameMatch?.[1]) || fallbackName,
    description,
  };
}

const ICON_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".gif": "image/gif",
};

const MAX_LOCAL_ICON_BYTES = 2 * 1024 * 1024;
const INLINE_ICON_RESIZE_THRESHOLD = 64 * 1024;

export type IconResizer = (buf: Buffer, mime: string) => Buffer | null;

function svgDataUri(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

// Crisp fallback vector marks for OpenAI bundled runtime plugins that ship without an image asset.
const BUILTIN_HOST_PLUGIN_ICONS: Record<string, string> = {
  "codex-app-tools": svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
      <rect width="64" height="64" rx="16" fill="#18181B"/>
      <rect x="13" y="15" width="38" height="34" rx="7" stroke="#F4F4F5" stroke-width="3.2"/>
      <path d="M13 24.5h38" stroke="#F4F4F5" stroke-width="2.6"/>
      <circle cx="19.5" cy="19.8" r="1.6" fill="#A1A1AA"/>
      <circle cx="25" cy="19.8" r="1.6" fill="#A1A1AA"/>
      <path d="M22 33.5l5 4.2-5 4.2M31 41.5h11" stroke="#38BDF8" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`
  ),
  "unified-computer-use": svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
      <defs>
        <linearGradient id="ucu" x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
          <stop stop-color="#2563EB"/>
          <stop offset="1" stop-color="#4F46E5"/>
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill="url(#ucu)"/>
      <rect x="12" y="15" width="40" height="27" rx="5" stroke="#FFFFFF" stroke-width="3.2"/>
      <path d="M24 49h16M32 42v7" stroke="#FFFFFF" stroke-width="3.2" stroke-linecap="round"/>
      <path d="M28 24l11 4.5-4.6 1.8-1.9 4.7L28 24z" fill="#FFFFFF"/>
    </svg>`
  ),
};

function isSafeRemoteOrDataIcon(raw: string): boolean {
  if (/^https?:\/\//i.test(raw)) return true;
  if (/^data:image\/(?:png|jpeg|jpg|webp|svg\+xml|gif|x-icon);base64,[a-z0-9+/=]+$/i.test(raw)) {
    return raw.length <= MAX_LOCAL_ICON_BYTES * 2;
  }
  return false;
}

async function resolvePluginLogoUrl(
  pluginDir: string,
  candidates: Array<string | undefined>,
  resizeIconPng?: IconResizer
): Promise<string | undefined> {
  const root = resolve(pluginDir);
  for (const rawCandidate of candidates) {
    const candidate = cleanText(rawCandidate);
    if (!candidate) continue;
    if (isSafeRemoteOrDataIcon(candidate)) return candidate;
    const target = resolve(root, candidate);
    const rel = relative(root, target);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
    const mime = ICON_MIME_BY_EXT[extname(target).toLowerCase()];
    if (!mime) continue;
    try {
      const buf = await readBoundedFile(target, MAX_LOCAL_ICON_BYTES, pluginDir);
      if (!buf.length) continue;
      if (resizeIconPng && mime !== "image/svg+xml" && buf.length > INLINE_ICON_RESIZE_THRESHOLD) {
        const resized = resizeIconPng(buf, mime);
        if (resized && resized.length > 0) {
          return `data:image/png;base64,${resized.toString("base64")}`;
        }
      }
      return `data:${mime};base64,${buf.toString("base64")}`;
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

const TECHNICAL_SUBDOMAIN_PREFIX = /^(?:www|mcp|docs|api|app|sse|server|remote|cloud|dev|beta|staging)\./i;

function extractBrandHost(rawUrl: string): string | null {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (!host || host === "localhost" || host === "127.0.0.1" || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      return null;
    }
    let clean = host;
    while (TECHNICAL_SUBDOMAIN_PREFIX.test(clean) && clean.split(".").length > 2) {
      clean = clean.replace(TECHNICAL_SUBDOMAIN_PREFIX, "");
    }
    return clean;
  } catch {
    return null;
  }
}

function extractGithubOwnerFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (!/^(?:www\.)?github\.com$/i.test(parsed.hostname)) return null;
    const owner = parsed.pathname.split("/").filter(Boolean)[0];
    if (!owner || ["orgs", "topics", "marketplace", "apps", "features"].includes(owner.toLowerCase())) {
      return null;
    }
    return owner;
  } catch {
    return null;
  }
}

function faviconCandidatesForHost(brandHost: string): string[] {
  const host = brandHost.trim().toLowerCase();
  if (!host || host === "github.com" || host === "npmjs.com" || host === "pypi.org" || host === "github.io") {
    return [];
  }
  return [
    `https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=${encodeURIComponent(`https://${host}`)}&size=128`,
    `https://icons.duckduckgo.com/ip3/${encodeURIComponent(host)}.ico`,
    `https://${host}/favicon.ico`,
  ];
}

function extractIconsFromReverseDnsName(rawName: string): string[] {
  const ns = rawName.split("/")[0]?.trim().toLowerCase() ?? "";
  if (!ns || !ns.includes(".")) return [];
  // Standard MCP Registry GitHub namespace: io.github.<owner>/<repo>
  const ghMatch = /^(?:io|com)\.github\.([a-z0-9-]+)$/i.exec(ns);
  if (ghMatch?.[1]) {
    return [`https://github.com/${encodeURIComponent(ghMatch[1])}.png?size=128`];
  }
  // Reverse-DNS vendor domain: com.notion -> notion.com, dev.sentry -> sentry.dev
  const parts = ns.split(".").filter(Boolean);
  if (parts.length >= 2 && parts[0].length >= 2 && parts[0].length <= 6) {
    const domain = parts.slice(0, 2).reverse().join(".");
    return faviconCandidatesForHost(domain);
  }
  return [];
}

function dedupeIconUrls(urls: Array<string | undefined | null>, max = 5): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const u = cleanText(raw);
    if (!u || seen.has(u) || !isSafeRemoteOrDataIcon(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= max) break;
  }
  return out;
}

export function resolveRegistryIconUrls(srv: Record<string, unknown>, remoteUrl?: string): {
  logoUrl?: string;
  logoFallbacks?: string[];
} {
  const candidates: string[] = [];
  const icons = Array.isArray(srv.icons) ? (srv.icons as Array<Record<string, unknown>>) : [];
  // 1) Official `server.json` icons array (prefer light/neutral)
  const sortedIcons = [...icons].sort((a, b) => {
    const aLight = a?.theme === "light" || !a?.theme ? 0 : 1;
    const bLight = b?.theme === "light" || !b?.theme ? 0 : 1;
    return aLight - bLight;
  });
  for (const icon of sortedIcons) {
    const src = cleanText(icon?.src);
    if (src && isSafeRemoteOrDataIcon(src)) candidates.push(src);
  }
  const directIcon = cleanText(srv.icon) || cleanText(srv.logo);
  if (directIcon && isSafeRemoteOrDataIcon(directIcon)) candidates.push(directIcon);

  const repo = srv.repository as { url?: string } | undefined;
  const websiteUrl = cleanText(srv.websiteUrl);
  const repoUrl = cleanText(repo?.url);
  const rawName = cleanText(srv.name);

  // 2) Brand website or Remote MCP apex domain multi-provider favicons (gstatic faviconV2 -> DuckDuckGo -> direct /favicon.ico)
  const seenHosts = new Set<string>();
  const ghOwners: string[] = [];
  for (const raw of [websiteUrl, cleanText(remoteUrl), repoUrl]) {
    if (!raw || !/^https?:\/\//i.test(raw)) continue;
    const ghOwner = extractGithubOwnerFromUrl(raw);
    if (ghOwner && !ghOwners.includes(ghOwner)) ghOwners.push(ghOwner);
    const brandHost = extractBrandHost(raw);
    if (brandHost && !seenHosts.has(brandHost)) {
      seenHosts.add(brandHost);
      candidates.push(...faviconCandidatesForHost(brandHost));
    }
  }

  // 3) GitHub repository organization/owner crisp 128px avatar
  for (const owner of ghOwners) {
    candidates.push(`https://github.com/${encodeURIComponent(owner)}.png?size=128`);
  }

  // 4) Reverse-DNS server namespace (`io.github.<owner>/...` or `com.vendor/...`)
  candidates.push(...extractIconsFromReverseDnsName(rawName));

  const unique = dedupeIconUrls(candidates, 5);
  return {
    logoUrl: unique[0],
    logoFallbacks: unique.length > 1 ? unique.slice(1) : undefined,
  };
}

function ensureIconFallbacks(item: MarketplacePluginItem): MarketplacePluginItem {
  if (item.logoUrl?.startsWith("data:")) return item;
  const candidates: string[] = [];
  const legacyGoogleDomain = item.logoUrl
    ? /^https:\/\/www\.google\.com\/s2\/favicons\?domain=([^&]+)/i.exec(item.logoUrl)?.[1]
    : undefined;
  if (legacyGoogleDomain) {
    try {
      candidates.push(...faviconCandidatesForHost(decodeURIComponent(legacyGoogleDomain)));
    } catch {
      // ignore malformed encoded host
    }
  } else if (item.logoUrl) {
    candidates.push(item.logoUrl);
  }
  if (Array.isArray(item.logoFallbacks)) {
    candidates.push(...item.logoFallbacks);
  }
  const remoteUrl = item.installSpec.kind === "mcp_http" ? item.installSpec.url : undefined;
  for (const raw of [item.homepageUrl, remoteUrl]) {
    if (!raw || !/^https?:\/\//i.test(raw)) continue;
    const ghOwner = extractGithubOwnerFromUrl(raw);
    const brandHost = extractBrandHost(raw);
    if (brandHost) candidates.push(...faviconCandidatesForHost(brandHost));
    if (ghOwner) candidates.push(`https://github.com/${encodeURIComponent(ghOwner)}.png?size=128`);
  }
  candidates.push(...extractIconsFromReverseDnsName(item.name));
  const unique = dedupeIconUrls(candidates, 5);
  if (!unique.length) return item;
  return {
    ...item,
    logoUrl: unique[0],
    logoFallbacks: unique.length > 1 ? unique.slice(1) : undefined,
  };
}

async function readResponseJson(response: Response): Promise<unknown> {
  const limit = 8 * 1024 * 1024;
  if (Number(response.headers.get("Content-Length")) > limit || !response.body) throw new Error("市场目录过大或没有正文");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw new Error("市场目录超过 8 MiB");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function readBoundedFile(path: string, limit: number, root?: string): Promise<Buffer> {
  const target = await realpath(path);
  if (root && !inside(await realpath(root), target)) throw new Error("文件位于市场目录之外");
  const handle = await open(target, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error("市场文件超过大小限制或不是普通文件");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const chunk = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!chunk.bytesRead) break;
      offset += chunk.bytesRead;
    }
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function readJsonSafe<T>(filePath: string, root?: string): Promise<T | null> {
  try {
    return JSON.parse((await readBoundedFile(filePath, 48 * 1024 * 1024, root)).toString("utf8")) as T;
  } catch {
    return null;
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function scanSkillsInsideDir(pluginDir: string): Promise<Array<{ name: string; description: string; path: string }>> {
  const skillsRoot = join(pluginDir, "skills");
  try {
    const entries = await readdir(skillsRoot, { withFileTypes: true });
    const list: Array<{ name: string; description: string; path: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillFile = join(skillsRoot, entry.name, "SKILL.md");
      try {
        const md = (await readBoundedFile(skillFile, 512 * 1024, pluginDir)).toString("utf8");
        const meta = parseSkillFrontmatter(md, entry.name);
        list.push({
          name: meta.name,
          description: meta.description.slice(0, 220),
          path: skillFile,
        });
      } catch {
        // skip directories without SKILL.md
      }
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function buildExecEnv(extraEnv?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin`,
    ...(extraEnv ?? {}),
  };
}

async function execCliJson<T>(
  command: string,
  args: string[],
  timeoutMs: number,
  extraEnv?: Record<string, string | undefined>
): Promise<{ ok: true; data: T } | { ok: false; error: string; timedOut?: boolean }> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: buildExecEnv(extraEnv),
    });
    const text = stdout.trim();
    if (!text) return { ok: false, error: "命令未返回数据" };
    return { ok: true, data: JSON.parse(text) as T };
  } catch (err) {
    const rec = err && typeof err === "object" ? (err as { stderr?: unknown; killed?: boolean; signal?: string; code?: string }) : null;
    const stderr = typeof rec?.stderr === "string" ? rec.stderr.trim() : "";
    const timedOut = Boolean(rec && ((rec.killed && rec.signal === "SIGTERM") || rec.code === "ETIMEDOUT"));
    if (timedOut && !stderr) {
      return { ok: false, timedOut: true, error: "命令执行超时" };
    }
    const msg = stderr || (err instanceof Error ? err.message : String(err));
    return { ok: false, timedOut, error: msg.slice(0, 260) };
  }
}

interface RawCodexPluginJson {
  name?: string;
  version?: string;
  description?: string;
  author?: { name?: string };
  homepage?: string;
  hooks?: unknown;
  skills?: string;
  interface?: {
    displayName?: string;
    shortDescription?: string;
    longDescription?: string;
    developerName?: string;
    category?: string;
    capabilities?: string[];
    defaultPrompt?: string[];
    brandColor?: string;
    websiteURL?: string;
    logo?: string;
    composerIcon?: string;
  };
}

async function inspectCodexPluginDir(params: {
  pluginDir: string;
  pluginId: string;
  fallbackName: string;
  marketplaceName: string;
  category?: string;
  installed: boolean;
  enabled?: boolean;
  version?: string;
  sourceId: string;
  sourceName: string;
  resizeIconPng?: IconResizer;
}): Promise<MarketplacePluginItem> {
  const { pluginDir, pluginId, fallbackName, marketplaceName, installed, enabled, sourceId, sourceName, resizeIconPng } = params;
  const manifest =
    (await readJsonSafe<RawCodexPluginJson>(join(pluginDir, ".codex-plugin", "plugin.json"), pluginDir)) ??
    (await readJsonSafe<RawCodexPluginJson>(join(pluginDir, "plugin.json"), pluginDir)) ??
    {};
  const hasAppJson = await pathExists(join(pluginDir, ".app.json"));
  const hasMcpJson =
    (await pathExists(join(pluginDir, ".mcp.json"))) || (await pathExists(join(pluginDir, "mcp.json")));
  const skills = await scanSkillsInsideDir(pluginDir);

  // Only the host CLI registers these assets. Veloom imports standard bundles separately.
  const engineScope: PluginEngineScope = "codex";

  const capabilities: PluginCapability[] = [];
  if (skills.length > 0) capabilities.push("skill");
  if (hasMcpJson || hasAppJson) capabilities.push("mcp");
  if (capabilities.length === 0) capabilities.push("skill");

  const displayName =
    cleanText(manifest.interface?.displayName) ||
    fallbackName
      .split(/[-_]+/)
      .map((p) => (p ? p[0].toUpperCase() + p.slice(1) : ""))
      .join(" ");
  const shortDescription =
    cleanText(manifest.interface?.shortDescription) ||
    cleanText(manifest.description).split(/\r?\n/)[0]?.slice(0, 140) ||
    `${displayName} 插件`;
  const longDescription = cleanText(manifest.interface?.longDescription) || cleanText(manifest.description);
  const developer = cleanText(manifest.interface?.developerName) || cleanText(manifest.author?.name) || marketplaceName;
  const category = cleanText(manifest.interface?.category) || cleanText(params.category) || "Codex 插件";
  const resolvedName = cleanText(manifest.name, fallbackName);
  const logoUrl =
    (await resolvePluginLogoUrl(
      pluginDir,
      [manifest.interface?.logo, manifest.interface?.composerIcon, "./assets/app-icon.png", "./assets/logo.png", "./assets/logo.svg"],
      resizeIconPng
    )) ?? BUILTIN_HOST_PLUGIN_ICONS[resolvedName.toLowerCase()];

  return {
    id: `codex:${pluginId}`,
    name: resolvedName,
    displayName,
    shortDescription,
    longDescription: longDescription || undefined,
    version: cleanText(manifest.version, params.version ?? ""),
    developer,
    category,
    sourceId,
    sourceName,
    sourceKind: "codex",
    engineScope,
    capabilities,
    capabilityLabels: Array.isArray(manifest.interface?.capabilities)
      ? manifest.interface?.capabilities
      : hasAppJson
        ? ["Codex 托管连接器"]
        : undefined,
    installed,
    enabled: installed ? enabled !== false : undefined,
    authState: installed ? (enabled === false ? "disabled" : hasAppJson ? "needs_login" : "ready") : undefined,
    authHint: hasAppJson ? "依赖 Codex / ChatGPT 账号托管授权" : undefined,
    logoUrl,
    brandColor: cleanText(manifest.interface?.brandColor) || undefined,
    homepageUrl: cleanText(manifest.interface?.websiteURL) || cleanText(manifest.homepage) || undefined,
    defaultPrompts: Array.isArray(manifest.interface?.defaultPrompt)
      ? manifest.interface.defaultPrompt.filter((s): s is string => typeof s === "string").slice(0, 4)
      : undefined,
    skills: skills.length > 0 ? skills : undefined,
    installSpec: {
      kind: "codex_plugin",
      pluginId,
      marketplaceName,
    },
    installPath: pluginDir,
    featured: marketplaceName === "openai-curated-remote",
  };
}

const OPENAI_PUBLIC_MARKETPLACE_URL =
  "https://raw.githubusercontent.com/openai/plugins/main/.agents/plugins/marketplace.json";

async function fetchOpenAiPublicCodexCatalog(fetchImpl: typeof fetch): Promise<MarketplacePluginItem[]> {
  try {
    const res = await fetchImpl(OPENAI_PUBLIC_MARKETPLACE_URL, {
      headers: { Accept: "application/json", "User-Agent": "Veloom-Desktop/0.1" },
      signal: AbortSignal.timeout(5500),
    });
    if (!res.ok) return [];
    const doc = (await readResponseJson(res)) as {
      name?: string;
      plugins?: Array<{
        name?: string;
        category?: string;
        source?: { path?: string };
        policy?: { authentication?: string };
        interface?: {
          displayName?: string;
          shortDescription?: string;
          longDescription?: string;
          developerName?: string;
          logo?: string;
          brandColor?: string;
          capabilities?: string[];
        };
      }>;
    };
    const mpName = cleanText(doc.name, "openai-curated");
    const plugins = Array.isArray(doc.plugins) ? doc.plugins : [];
    const out: MarketplacePluginItem[] = [];
    for (const p of plugins) {
      const name = cleanText(p?.name);
      if (!name) continue;
      const iface = p.interface ?? {};
      const displayName =
        cleanText(iface.displayName) ||
        name
          .split(/[-_]+/)
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
          .join(" ");
      const rawPath = cleanText(p.source?.path, `./plugins/${name}`).replace(/^\.\//, "");
      const rawLogo = cleanText(iface.logo);
      const logoUrl = rawLogo
        ? /^https?:\/\//i.test(rawLogo)
          ? rawLogo
          : `https://raw.githubusercontent.com/openai/plugins/main/${rawPath}/${rawLogo.replace(/^\.\//, "")}`
        : undefined;
      const pluginId = `${name}@${mpName}`;
      out.push({
        id: `codex:${pluginId}`,
        name,
        displayName,
        shortDescription: cleanText(iface.shortDescription) || `${displayName}（OpenAI 官方精选插件）`,
        longDescription: cleanText(iface.longDescription) || undefined,
        developer: cleanText(iface.developerName) || "OpenAI",
        category: cleanText(p.category) || "OpenAI 精选",
        sourceId: "codex",
        sourceName: "Codex 官方市场",
        sourceKind: "codex",
        engineScope: "codex",
        capabilities: [],
        capabilityLabels: Array.isArray(iface.capabilities) ? iface.capabilities.filter(label => typeof label === "string") : ["Codex 插件"],
        installed: false,
        logoUrl,
        brandColor: cleanText(iface.brandColor) || undefined,
        homepageUrl: `https://github.com/openai/plugins/tree/main/${rawPath}`,
        installSpec: {
          kind: "codex_plugin",
          pluginId,
          marketplaceName: mpName,
        },
        featured: false,
      });
    }
    return out;
  } catch {
    return [];
  }
}

interface CodexListingEntry {
  pluginId: string;
  name: string;
  marketplaceName?: string;
  version?: string;
  enabled?: boolean;
  installed?: boolean;
  category?: string;
  description?: string;
  displayName?: string;
  source?: { path?: string };
}
interface CodexListing {
  installed?: CodexListingEntry[];
  available?: CodexListingEntry[];
}
interface CodexMarketplace { name: string; root?: string }

function displayOnly(item: MarketplacePluginItem): MarketplacePluginItem {
  return { ...item, installed: false, enabled: undefined, authState: undefined, installedMcpId: undefined, installedPluginId: undefined };
}

async function discoverCodexMarketplace(params: {
  codexCommand: string;
  fetchImpl: typeof fetch;
  env?: Record<string, string | undefined>;
  cached?: MarketplacePluginItem[];
  installedOnly?: boolean;
  resizeIconPng?: IconResizer;
}) {
  const { codexCommand, fetchImpl, env, cached, installedOnly, resizeIconPng } = params;
  const skipCatalog = Boolean(installedOnly || cached);
  const [markets, global, publicItems] = await Promise.all([
    execCliJson<{ marketplaces?: CodexMarketplace[] }>(
      codexCommand, ["plugin", "marketplace", "list", "--json"], 4000, env),
    execCliJson<CodexListing>(codexCommand,
      skipCatalog ? ["plugin", "list", "--json"] : ["plugin", "list", "--available", "--json"], skipCatalog ? 2500 : 4500, env),
    skipCatalog ? Promise.resolve([]) : fetchOpenAiPublicCodexCatalog(fetchImpl),
  ]);
  const registered = markets.ok && Array.isArray(markets.data?.marketplaces) ? markets.data.marketplaces : [];
  const listings = await Promise.all(registered.filter(m => cleanText(m?.name)).map(async market => ({
    market,
    result: await execCliJson<CodexListing>(
      codexCommand,
      skipCatalog
        ? ["plugin", "list", "--marketplace", market.name, "--json"]
        : ["plugin", "list", "--marketplace", market.name, "--available", "--json"],
      4500,
      env
    ),
  })));
  const entries = new Map<string, { entry: CodexListingEntry; installed: boolean; market?: CodexMarketplace }>();
  const errors: string[] = [];
  function collect(list: CodexListing, market?: CodexMarketplace) {
    const keys = installedOnly ? (["installed"] as const) : (["available", "installed"] as const);
    for (const key of keys) {
      if (!Array.isArray(list?.[key])) continue;
      for (const entry of list[key]) {
        if (!cleanText(entry?.name) || !cleanText(entry?.pluginId)) continue;
        const prior = entries.get(entry.pluginId);
        const installed = key === "installed" || entry.installed === true;
        if (!prior?.installed || installed) {
          entries.set(entry.pluginId, { entry: { ...prior?.entry, ...entry }, market: market ?? prior?.market, installed });
        }
      }
    }
  }
  const localListingOk = listings.some(({ result }) => result.ok);
  if (global.ok) collect(global.data);
  else if (!(global.timedOut && (localListingOk || (cached ? cached.length > 0 : publicItems.length > 0)))) {
    errors.push(global.timedOut ? "Codex 远端插件目录同步超时" : global.error);
  }
  for (const { market, result } of listings) {
    if (result.ok) collect(result.data, market);
    else errors.push(`${market.name}: ${result.error}`);
  }

  const byId = new Map<string, MarketplacePluginItem>();
  if (!installedOnly) {
    for (const item of cached ?? publicItems) {
      let basis = displayOnly(item);
      const spec = item.installSpec;
      if (!cached && spec.kind === "codex_plugin" && !entries.has(spec.pluginId) && !registered.some(m => m.name === spec.marketplaceName)) {
        const reason = spec.marketplaceName === "openai-curated"
          ? "该插件来自 OpenAI 公开精选目录（openai-curated）。本机 Codex CLI 暂未同步远端目录，请在 Codex App 中安装，或在「开放市场 · MCP」搜索全引擎通用版。"
          : `请先在 Codex 中注册「${spec.marketplaceName}」市场，再从该市场安装插件。`;
        basis = { ...basis, installSpec: { kind: "manual", reason } };
      }
      byId.set(item.id, basis);
    }
  }

  const cacheRoot = join(env?.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), ".codex"), "plugins", "cache");
  for (const { entry, market, installed } of entries.values()) {
    const id = `codex:${entry.pluginId}`;
    const marketplaceName = cleanText(entry.marketplaceName) || market?.name || entry.pluginId.split("@").at(-1) || "Codex";
    const existing = byId.get(id);
    let item = existing;
    // Cache directories supply artwork and skills only after the CLI identifies the plugin.
    if (!cached || !item || entry.version !== item.version) {
      const paths: string[] = [];
      const declared = cleanText(entry.source?.path);
      if (declared) {
        if (market?.root) {
          const target = await realpath(resolve(market.root, declared)).catch(() => null);
          const root = await realpath(market.root).catch(() => null);
          if (target && root && inside(root, target)) paths.push(target);
        } else if (installed && isAbsolute(declared)) paths.push(declared);
      }
      const safeSegment = (value: string) => value !== "." && value !== ".." && basename(value) === value;
      if (safeSegment(entry.name) && safeSegment(marketplaceName)) {
        if (market?.root) paths.push(join(market.root, "plugins", entry.name));
        const root = join(cacheRoot, marketplaceName, entry.name);
        if (entry.version && safeSegment(entry.version)) paths.push(join(root, entry.version));
        else {
          const versions = await readdir(root, { withFileTypes: true }).catch(() => []);
          const latest = versions.filter(v => v.isDirectory() && !v.name.startsWith("."))
            .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))[0];
          if (latest) paths.push(join(root, latest.name));
        }
        paths.push(root);
      }
      for (const path of paths) {
        if (!(await pathExists(path))) continue;
        item = await inspectCodexPluginDir({ pluginDir: path, pluginId: entry.pluginId, fallbackName: entry.name,
          marketplaceName, installed, enabled: entry.enabled, category: entry.category, version: entry.version,
          sourceId: "codex", sourceName: "Codex 本机已装", resizeIconPng });
        break;
      }
    }
    const fallback: MarketplacePluginItem = {
      id, name: entry.name, displayName: cleanText(entry.displayName) || entry.name,
      shortDescription: cleanText(entry.description) || `${entry.name}（Codex 插件）`, category: cleanText(entry.category) || "Codex 插件",
      sourceId: "codex", sourceName: "Codex 本机已装", sourceKind: "codex", engineScope: "codex",
      logoUrl: BUILTIN_HOST_PLUGIN_ICONS[entry.name.toLowerCase()],
      capabilities: [], installed, installSpec: { kind: "codex_plugin", pluginId: entry.pluginId, marketplaceName },
    };
    const detail = item ?? fallback;
    byId.set(id, { ...detail, installed, enabled: installed ? entry.enabled !== false : undefined,
      authState: !installed ? undefined : entry.enabled === false ? "disabled" : detail.authState ?? "ready",
      version: cleanText(entry.version) || detail.version, engineScope: "codex", installSpec: fallback.installSpec });
  }
  const all = [...byId.values()].map(ensurePopularityScore)
    .sort((a, b) => (b.popularityScore ?? 0) - (a.popularityScore ?? 0) || a.displayName.localeCompare(b.displayName));
  return { available: global.ok || listings.some(s => s.result.ok) || all.length > 0,
    items: all, installedItems: all.filter(item => item.installed), error: errors.join("；") || undefined };
}

interface RawAgyPluginEntry {
  name: string;
  enabled?: boolean;
  version?: string;
  source?: string;
  path?: string;
  skills?: string[];
}

async function discoverAntigravityPlugins(params: {
  agyCommand: string;
  env?: Record<string, string | undefined>;
  resizeIconPng?: IconResizer;
}): Promise<{
  available: boolean;
  items: MarketplacePluginItem[];
  installedItems: MarketplacePluginItem[];
  error?: string;
}> {
  const res = await execCliJson<RawAgyPluginEntry[]>(params.agyCommand, ["plugin", "list", "--json"], 4000, params.env);
  if (!res.ok || !Array.isArray(res.data)) {
    return { available: false, items: [], installedItems: [], error: res.ok ? undefined : res.error };
  }

  const items: MarketplacePluginItem[] = [];
  for (const entry of res.data) {
    if (!cleanText(entry?.name)) continue;
    const dir = cleanText(entry.path);
    const manifest = dir ? await readJsonSafe<Record<string, unknown>>(join(dir, "plugin.json"), dir) : null;
    const skills = dir ? await scanSkillsInsideDir(dir) : [];
    const hasMcpJson = dir
      ? (await pathExists(join(dir, ".mcp.json"))) || (await pathExists(join(dir, "mcp.json")))
      : false;
    const hasAuthDir = dir ? await pathExists(join(dir, "auth")) : false;
    const hasBinDir = dir ? await pathExists(join(dir, "bin")) : false;
    // Plugins with Antigravity-managed auth/wrapper binaries (like gmail) are host-bound; pure skill/MCP packs are cross-engine.
    const isAgyExclusive = hasAuthDir || (hasBinDir && !hasMcpJson) || entry.name === "gmail";
    const engineScope: PluginEngineScope = "antigravity";

    const capabilities: PluginCapability[] = [];
    if (skills.length > 0 || (entry.skills?.length ?? 0) > 0) capabilities.push("skill");
    if (hasMcpJson) capabilities.push("mcp");
    if (hasBinDir) capabilities.push("cli");
    if (capabilities.length === 0) capabilities.push("skill");

    const displayName = cleanText(manifest?.displayName) || entry.name;
    const shortDescription = cleanText(manifest?.description) || `${displayName}（Antigravity 插件）`;
    const logoUrl = dir
      ? await resolvePluginLogoUrl(dir, [cleanText(manifest?.logo), cleanText(manifest?.icon)], params.resizeIconPng)
      : cleanText(manifest?.logo) || undefined;
    items.push({
      id: `agy:${entry.name}`,
      name: entry.name,
      displayName,
      shortDescription,
      version: cleanText(manifest?.version) || entry.version,
      developer: entry.source?.includes("official") ? "Google Antigravity" : entry.source || "Antigravity",
      category: "Antigravity 插件",
      sourceId: "antigravity",
      sourceName: "Antigravity 本机已装",
      sourceKind: "antigravity",
      engineScope,
      capabilities,
      capabilityLabels: isAgyExclusive ? ["Antigravity 托管授权"] : ["Skill", ...(hasMcpJson ? ["MCP"] : [])],
      installed: true,
      enabled: entry.enabled !== false,
      authState: entry.enabled === false ? "disabled" : "ready",
      logoUrl,
      defaultPrompts: Array.isArray(manifest?.suggestedPrompts)
        ? (manifest.suggestedPrompts as unknown[]).filter((s): s is string => typeof s === "string").slice(0, 4)
        : undefined,
      skills:
        skills.length > 0
          ? skills
          : (entry.skills ?? []).map((s) => ({ name: s, description: "" })),
      installSpec: {
        kind: "agy_plugin",
        target: entry.name,
      },
      installPath: dir || undefined,
    });
  }

  return { available: true, items, installedItems: items };
}

async function discoverClaudeInstalledPlugins(resizeIconPng?: IconResizer): Promise<MarketplacePluginItem[]> {
  const pluginsRoot = join(homedir(), ".claude", "plugins");
  const raw = await readJsonSafe<Record<string, unknown>>(join(pluginsRoot, "installed_plugins.json"), pluginsRoot);
  if (!raw || typeof raw !== "object") return [];
  const pluginMap = (raw.plugins && typeof raw.plugins === "object" ? raw.plugins : raw) as Record<string, unknown>;
  const items: MarketplacePluginItem[] = [];
  for (const [pluginKey, val] of Object.entries(pluginMap)) {
    const records = Array.isArray(val) ? val : val && typeof val === "object" ? [val] : [];
    const latest = records.find((r): r is Record<string, unknown> => Boolean(r && typeof r === "object" && cleanText((r as Record<string, unknown>).installPath)));
    if (!latest) continue;
    const installPath = cleanText(latest.installPath);
    if (!installPath || !(await pathExists(installPath))) continue;
    const manifest =
      (await readJsonSafe<Record<string, unknown>>(join(installPath, ".claude-plugin", "plugin.json"), installPath)) ??
      (await readJsonSafe<Record<string, unknown>>(join(installPath, "plugin.json"), installPath)) ??
      {};
    const baseName = cleanText(manifest.name) || pluginKey.split("@")[0] || pluginKey;
    const displayName = cleanText(manifest.displayName) || baseName;
    const skills = await scanSkillsInsideDir(installPath);
    const hasMcpJson = (await pathExists(join(installPath, ".mcp.json"))) || (await pathExists(join(installPath, "mcp.json")));
    const logoUrl = await resolvePluginLogoUrl(
      installPath,
      [cleanText(manifest.logo), cleanText(manifest.icon), "./assets/logo.png", "./assets/logo.svg"],
      resizeIconPng
    );
    items.push({
      id: `claude:${pluginKey}`,
      name: baseName,
      displayName,
      shortDescription: cleanText(manifest.description) || `${displayName}（Claude Code 已装插件）`,
      version: cleanText(latest.version) || cleanText(manifest.version) || undefined,
      developer: cleanText((manifest.author as { name?: string } | undefined)?.name) || "Claude Code",
      category: "Claude Code 插件",
      sourceId: "claude",
      sourceName: "Claude Code 本机已装",
      sourceKind: "claude",
      engineScope: "claude",
      capabilities: [...(skills.length ? (["skill"] as const) : []), ...(hasMcpJson ? (["mcp"] as const) : [])],
      capabilityLabels: ["Claude Code 插件"],
      installed: true,
      enabled: latest.enabled !== false,
      authState: latest.enabled === false ? "disabled" : "ready",
      logoUrl,
      installPath,
      skills: skills.length > 0 ? skills : undefined,
      installSpec: { kind: "manual", reason: "该插件由 Claude Code CLI 管理" },
    });
  }
  return items;
}

async function discoverGeminiInstalledPlugins(resizeIconPng?: IconResizer): Promise<MarketplacePluginItem[]> {
  const extRoot = join(homedir(), ".gemini", "extensions");
  const entries = await readdir(extRoot, { withFileTypes: true }).catch(() => []);
  const items: MarketplacePluginItem[] = [];
  for (const dirEntry of entries) {
    if (!dirEntry.isDirectory() || dirEntry.name.startsWith(".")) continue;
    const extDir = join(extRoot, dirEntry.name);
    const manifest = await readJsonSafe<Record<string, unknown>>(join(extDir, "gemini-extension.json"), extDir);
    if (!manifest) continue;
    const name = cleanText(manifest.name, dirEntry.name);
    const displayName = cleanText(manifest.displayName) || name;
    const skills = await scanSkillsInsideDir(extDir);
    const hasMcp = Boolean(manifest.mcpServers && typeof manifest.mcpServers === "object" && Object.keys(manifest.mcpServers).length > 0);
    const logoUrl = await resolvePluginLogoUrl(
      extDir,
      [cleanText(manifest.logo), cleanText(manifest.icon), "./assets/logo.png", "./assets/logo.svg"],
      resizeIconPng
    );
    items.push({
      id: `gemini:${name}`,
      name,
      displayName,
      shortDescription: cleanText(manifest.description) || `${displayName}（Gemini CLI 已装扩展）`,
      version: cleanText(manifest.version) || undefined,
      developer: "Gemini CLI",
      category: "Gemini CLI 扩展",
      sourceId: "gemini",
      sourceName: "Gemini CLI 本机已装",
      sourceKind: "gemini",
      engineScope: "gemini",
      capabilities: [...(skills.length ? (["skill"] as const) : []), ...(hasMcp ? (["mcp"] as const) : [])],
      capabilityLabels: ["Gemini CLI 扩展"],
      installed: true,
      enabled: true,
      authState: "ready",
      logoUrl,
      installPath: extDir,
      skills: skills.length > 0 ? skills : undefined,
      installSpec: { kind: "manual", reason: "该扩展由 Gemini CLI 管理" },
    });
  }
  return items;
}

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
    const direct = OPEN_MCP_CATEGORY_ORDER.find(category => text.includes(category));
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

function ensurePopularityScore(item: MarketplacePluginItem): MarketplacePluginItem {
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

function mcpCategoryPriority(category: string): number {
  const idx = OPEN_MCP_CATEGORY_ORDER.indexOf(category as (typeof OPEN_MCP_CATEGORY_ORDER)[number]);
  return idx >= 0 ? idx : OPEN_MCP_CATEGORY_ORDER.length;
}

type RegistryRow = Record<string, unknown>;
function records(value: unknown): RegistryRow[] {
  return Array.isArray(value) ? value.filter((row): row is RegistryRow => !!row && typeof row === "object") : [];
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
    for (const header of records(remote.headers)) {
      const key = cleanText(header.name);
      const value = cleanText(header.value) || cleanText(header.default);
      if (!key || !/^[!#$%&'*+.^_\`|~0-9A-Za-z-]+$/.test(key) || /[\r\n]/.test(value)) {
        needsInput = true;
        break;
      }
      if (value && !header.isSecret && !/[{}]/.test(value)) headers[key] = value;
      else if (header.isRequired || value || header.isSecret) needsInput = true;
    }
    if (needsInput) {
      reason = "该服务要求配置请求头或访问密钥，请参照发布者说明手动添加 MCP 服务。";
      continue;
    }
    return { kind: "mcp_http", url, serverName, ...(Object.keys(headers).length ? { headers } : {}) };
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
    if (publishedAt && ![py ? "https://pypi.org" : "https://registry.npmjs.org", ...(py ? ["https://pypi.org/simple"] : [])].includes(publishedAt.replace(/\/+$/, ""))) {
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
      if (arg.isSecret || /[{}]/.test(value) || (!value && arg.isRequired)) { needsInput = true; break; }
      if (!value) continue;
      if (arg.type === "named" && name) args.push(name);
      else if (arg.type !== "positional") { needsInput = true; break; }
      args.push(value);
    }
    if (needsInput) {
      reason = "安装此软件包需要填写命令参数，请参照发布者说明配置。";
      continue;
    }
    const env = records(pkg.environmentVariables);
    if (env.some(e => e.value || e.default || (e.isRequired && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanText(e.name))))) {
      reason = "此软件包包含专用环境配置，请参照发布者说明配置。";
      continue;
    }
    const envKeys = env.filter(e => e.isRequired === true).map(e => cleanText(e.name));
    return { kind: "mcp_stdio", command, args, serverName, ...(envKeys.length ? { envKeys } : {}) };
  }
  return { kind: "manual", reason };
}

function parseOfficialMcpRegistryPayload(payload: unknown): {
  items: MarketplacePluginItem[];
  nextCursor: string | null;
} {
  if (!payload || typeof payload !== "object") throw new Error("MCP 市场响应缺少服务器目录");
  const rec = payload as {
    servers?: unknown[];
    metadata?: { nextCursor?: string; next_cursor?: string };
  };
  const nextCursor =
    cleanText(rec.metadata?.nextCursor) || cleanText(rec.metadata?.next_cursor) || null;
  if (!Array.isArray(rec.servers) && !Array.isArray(payload)) throw new Error("MCP 市场响应缺少 servers 数组");
  const rows = Array.isArray(rec.servers) ? rec.servers : payload as unknown[];
  const items: MarketplacePluginItem[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const envelope = row as { server?: Record<string, unknown> } & Record<string, unknown>;
    const srv = (envelope.server && typeof envelope.server === "object" ? envelope.server : envelope) as Record<
      string,
      unknown
    >;
    const rawName = cleanText(srv.name);
    if (!rawName || seen.has(rawName)) continue;

    const installSpec = registryInstallSpec(srv, rawName.split("/").at(-1) || rawName);
    seen.add(rawName);
    const shortName = rawName.split("/").pop() || rawName;
    const displayName =
      cleanText(srv.title) ||
      shortName
        .replace(/^mcp[-_]/i, "")
        .split(/[-_]+/)
        .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
        .join(" ");
    const repo = srv.repository as { url?: string } | undefined;
    const remoteUrl = installSpec.kind === "mcp_http" ? installSpec.url : undefined;
    const hasExplicitIcon = records(srv.icons).some(icon => isSafeRemoteOrDataIcon(cleanText(icon.src)));
    const { logoUrl, logoFallbacks } = resolveRegistryIconUrls(srv, remoteUrl);
    const description = cleanText(srv.description) || `${displayName} 官方注册 MCP 服务`;
    const category = classifyMcpServerCategory({ _meta: envelope._meta, ...srv }, rawName, description);
    const developer = rawName.includes("/") ? rawName.split("/")[0] : "MCP Registry";
    const homepageUrl = cleanText(srv.websiteUrl) || cleanText(repo?.url) || undefined;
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
    });
    items.push({
      id: `registry:${rawName}`,
      name: rawName,
      displayName,
      shortDescription: description,
      version: cleanText(srv.version) || undefined,
      developer,
      category,
      sourceId: "mcp-registry",
      sourceName: "开放市场 · MCP",
      sourceKind: "mcp_registry",
      engineScope: "all",
      capabilities: ["mcp"],
      capabilityLabels: [installSpec.kind === "mcp_http" ? "Remote MCP" : installSpec.kind === "mcp_stdio" ? "Local MCP (stdio)" : "手动配置 MCP"],
      installed: false,
      logoUrl,
      logoFallbacks,
      homepageUrl,
      popularityScore,
      installSpec,
    });
  }
  return { items, nextCursor };
}

async function fetchOfficialMcpRegistryPage(params: {
  fetchImpl: typeof fetch;
  query?: string;
  cursor?: string | null;
  limit?: number;
}): Promise<{ items: MarketplacePluginItem[]; nextCursor: string | null; error?: string }> {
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
      return parseOfficialMcpRegistryPayload(data);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { items: [], nextCursor: null, error: lastError || "连接 MCP 官方注册中心超时" };
}

export async function fetchOfficialMcpRegistry(params: {
  fetchImpl: typeof fetch;
  query?: string;
  cursor?: string | null;
  maxPages?: number;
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

const curatedEndpoints = new Map(CURATED_OPEN_MCP_CATALOG.map(item => [marketplaceMcpInstallKey(item.installSpec), item]));
function mergeRegistryItems(items: MarketplacePluginItem[]) {
  const seen = new Map<string, MarketplacePluginItem>();
  for (const item of items) {
    const identity = marketplaceMcpInstallKey(item.installSpec);
    const curated = identity ? curatedEndpoints.get(identity) : undefined;
    const merged = curated && item.id !== curated.id ? {
      ...curated, ...item, id: curated.id, featured: curated.featured,
      defaultPrompts: curated.defaultPrompts, brandColor: curated.brandColor,
      installSpec: curated.installSpec.kind === "mcp_http" && item.installSpec.kind === "mcp_http"
        ? { ...curated.installSpec, ...item.installSpec } : item.installSpec,
      popularityScore: undefined,
    } : item;
    seen.set(identity ?? item.id, ensurePopularityScore(merged));
  }
  return [...seen.values()];
}

export async function loadMoreOfficialMcpRegistry(params: {
  cursor: string;
  query?: string;
  installedPlugins: PluginManifest[];
  installedMcpServers: McpServerConfig[];
  fetchImpl: typeof fetch;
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

function marketplaceRoot(sourcePath: string): string {
  const path = resolve(sourcePath);
  if (!path.toLowerCase().endsWith(".json")) return path;
  let dir = dirname(path);
  if (basename(dir) === "plugins" && basename(dirname(dir)) === ".agents") dir = dirname(dirname(dir));
  else if (basename(dir) === ".claude-plugin" || basename(dir) === ".codex-plugin") dir = dirname(dir);
  return dir;
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

export async function resolveMarketplaceLocalDirectory(sourceUrl: string, directory: string): Promise<string> {
  if (!sourceUrl || /^[a-z][a-z0-9+.-]*:\/\//i.test(sourceUrl)) throw new Error("需要本地市场源");
  const root = await realpath(marketplaceRoot(sourceUrl));
  const target = await realpath(directory);
  if (!inside(root, target) || !(await stat(target)).isDirectory()) throw new Error("目录超出本地市场源范围或不是文件夹");
  return target;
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
    const localPath = typeof entry.source === "string" ? cleanText(entry.source) : cleanText((entry.source as { path?: string } | undefined)?.path);
    const repoUrl = httpUrl((entry.source as { url?: unknown } | undefined)?.url) || httpUrl(entry.homepage) || httpUrl(source.url);

    let installSpec: MarketplacePluginItem["installSpec"];
    const endpoint = httpUrl(mcpUrl);
    if (endpoint) {
      installSpec = { kind: "mcp_http", url: endpoint, serverName: displayName, authRequired: entry.authRequired === true };
    } else if (localPath && source.url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(source.url)) {
      const base = marketplaceRoot(source.url);
      const target = resolve(base, localPath);
      installSpec = inside(base, target) ? { kind: "local_dir", dirPath: target }
        : { kind: "manual", reason: "插件目录超出此市场清单所在仓库，请核对发布者提供的安装路径。" };
    } else {
      installSpec = { kind: "manual", reason: "此清单未提供可直接注册的 MCP 地址或本地目录，请参照发布者的安装说明。" };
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

async function fetchCustomMarketplaceSource(
  source: MarketplaceSourceConfig,
  fetchImpl: typeof fetch
): Promise<{ items: MarketplacePluginItem[]; error?: string }> {
  const url = (source.url ?? "").trim();
  if (!url) return { items: [], error: "缺少市场源地址" };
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
      join(url, ".claude-plugin", "marketplace.json"),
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
            item.installSpec = { kind: "manual", reason: "插件目录不存在或超出本地市场范围，请核对发布者提供的安装路径。" };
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

function matchesQuery(item: MarketplacePluginItem, query: string) {
  const q = query.trim().toLowerCase();
  return !q || [item.name, item.displayName, item.shortDescription, item.longDescription, item.developer, item.category, item.sourceName]
    .some(value => value?.toLowerCase().includes(q));
}

function decorateInstalledStatus(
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

  return items.map(item => {
    const spec = item.installSpec;
    if (spec.kind === "mcp_http" || spec.kind === "mcp_stdio") {
      const matches = servers.get(marketplaceMcpIdentity(spec) ?? "")?.filter(s => marketplaceMcpMatches(spec, s));
      const match = matches?.find(s => s.id === marketplaceMcpInstallId(spec)) ?? (matches?.length === 1 ? matches[0] : undefined);
      if (!match) return item;
      const authState = !match.enabled ? "disabled"
        : spec.kind === "mcp_stdio" && spec.envKeys?.some(k => !match.env?.[k]) ? "needs_config"
        : spec.kind === "mcp_http" && spec.authRequired && !match.hasAuthToken && !Object.entries(match.headers ?? {}).some(([key, value]) => key.toLowerCase() === "authorization" && value.trim()) ? "needs_login"
        : "ready";
      return { ...item, installed: true, enabled: match.enabled, installedMcpId: match.id, authState };
    }
    const match = spec.kind === "builtin" ? installedPlugins.find(p => p.id === spec.pluginId)
      : spec.kind === "local_dir" ? installedPlugins.find(p => !p.bundled && p.settings?.marketplaceDirectory === spec.dirPath) : undefined;
    return match ? { ...item, installed: true, enabled: match.enabled, installedPluginId: match.id } : item;
  });
}

const cacheWriters = new Map<string, Promise<void>>();
let lastRequestTime = 0;

async function readCatalogCache(path: string): Promise<MarketplaceCacheFile> {
  const raw = await readJsonSafe<MarketplaceCacheFile>(path);
  const result: MarketplaceCacheFile = { version: 2, updatedAt: "", bySource: Object.create(null) };
  if (!raw?.bySource || typeof raw.bySource !== "object") return result;
  for (const [id, entry] of Object.entries(raw.bySource)) {
    if (!entry || !Array.isArray(entry.items) || !Number.isFinite(Date.parse(entry.fetchedAt))) continue;
    const items = entry.items.filter(item => item && typeof item.id === "string" && typeof item.name === "string"
      && typeof item.displayName === "string" && typeof item.shortDescription === "string" && typeof item.category === "string"
      && item.sourceId === id && typeof item.installSpec?.kind === "string" && Array.isArray(item.capabilities));
    result.bySource[id] = { ...entry, items: raw.version === 2 ? items : items.map(item => ({
      ...displayOnly(item), installSpec: { kind: "manual", reason: "这是旧版缓存目录，请刷新市场后核对安装配置。" },
    })) };
    if (raw.version !== 2) result.bySource[id].requestTime = 0;
  }
  return result;
}

async function saveSourceChanges(path: string, changes: MarketplaceCacheFile["bySource"], requestTime: number) {
  if (!Object.keys(changes).length) return;
  const write = (cacheWriters.get(path) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const current = await readCatalogCache(path);
    for (const [id, update] of Object.entries(changes)) {
      if ((current.bySource[id]?.requestTime ?? 0) > requestTime) continue;
      current.bySource[id] = { ...update, requestTime };
    }
    current.updatedAt = new Date().toISOString();
    await writeStateJson(path, current);
  });
  cacheWriters.set(path, write);
  try { await write; } finally { if (cacheWriters.get(path) === write) cacheWriters.delete(path); }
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
}): Promise<MarketplaceCatalogResponse> {
  const cachePath = join(params.configDir, "marketplace-cache.json");
  const requestTime = lastRequestTime = Math.max(Date.now(), lastRequestTime + 1);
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
    const cacheFresh = !params.forceRefresh && cached && cached.requestTime !== 0 &&
      now - new Date(cached.fetchedAt).getTime() < CACHE_TTL_MS;

    if (src.kind === "mcp_registry") {
      const curatedBaseline: MarketplacePluginItem[] = CURATED_OPEN_MCP_CATALOG.map((item) => ({
        ...item,
        sourceId: src.id,
        sourceName: src.name,
        sourceKind: "mcp_registry",
        installed: false,
        popularityScore: computePluginPopularityScore({
          name: item.name,
          displayName: item.displayName,
          shortDescription: item.shortDescription,
          category: item.category,
          featured: item.featured,
          logoUrl: item.logoUrl,
          hasExplicitIcon: true,
          homepageUrl: item.homepageUrl,
          isRemoteMcp: item.installSpec.kind === "mcp_http",
          developer: item.developer,
        }),
      }));

      let liveItems: MarketplacePluginItem[] = [];
      let nextCursor: string | null = null;
      let hasMore = false;
      let error: string | undefined;
      let fromCache = false;
      let fetchedAt = new Date().toISOString();

      if (!q && cacheFresh) {
        liveItems = cached.items;
        nextCursor = cached.nextCursor ?? null;
        hasMore = Boolean(cached.hasMore ?? cached.nextCursor);
        fromCache = true;
        fetchedAt = cached.fetchedAt;
      } else {
        const live = await fetchOfficialMcpRegistry({ fetchImpl: params.fetchImpl, query: q });
        liveItems = live.items;
        nextCursor = live.nextCursor;
        hasMore = live.hasMore;
        error = live.error;
        if (!q && (!error || hasMore)) {
          nextCacheBySource[src.id] = { fetchedAt, items: liveItems, nextCursor, hasMore };
        } else if (error && !hasMore && cached) {
          liveItems = q ? cached.items.filter(item => matchesQuery(item, q)) : cached.items;
          nextCursor = q ? null : cached.nextCursor ?? null;
          hasMore = Boolean(nextCursor);
          fromCache = true;
          fetchedAt = cached.fetchedAt;
        }
      }

      const merged = mergeRegistryItems([
        ...curatedBaseline.filter(item => matchesQuery(item, q)), ...liveItems,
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
        error: error ? `${fromCache ? "已显示缓存目录" : hasMore ? "部分分页暂不可用，可重试" : "已显示离线精选目录"}：${error}` : undefined,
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
      const scoped = (offline ? cached.items.map(displayOnly) : codex.items).filter(item => matchesQuery(item, q));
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
      const scoped = agy.items.filter(item => matchesQuery(item, q));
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
    customItems = customItems.filter(item => matchesQuery(item, q));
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
    ...params.sources.filter(src => src.kind !== "dingtalk" && src.id !== "dingtalk").map(async src => {
      try {
        await loadSource(src);
      } catch (error) {
        sourceStatuses.push({ id: src.id, kind: src.kind, name: src.name, builtin: src.builtin, url: src.url,
          available: false, enabled: src.enabled, count: 0, fetchedAt: null,
          error: error instanceof Error ? error.message : String(error) });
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

  const decorated = decorateInstalledStatus(allItems.map(ensureIconFallbacks), params.installedPlugins, params.installedMcpServers);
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

export async function runExternalPluginCliAction(params: {
  command: string;
  args: string[];
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}): Promise<{ ok: boolean; stdout?: string; error?: string }> {
  try {
    const { stdout } = await execFileAsync(params.command, params.args, {
      timeout: params.timeoutMs ?? 45_000,
      maxBuffer: 4 * 1024 * 1024,
      env: buildExecEnv(params.env),
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err && typeof (err as { stderr?: unknown }).stderr === "string"
        ? (err as { stderr: string }).stderr.trim()
        : "";
    return {
      ok: false,
      error: (stderr || (err instanceof Error ? err.message : String(err))).slice(0, 320),
    };
  }
}

export function isPluginCompatibleWithEngine(
  engineScope: PluginEngineScope | undefined,
  activeProviderId: string | null | undefined
): boolean {
  if (!engineScope || engineScope === "all" || !activeProviderId) return true;
  if (activeProviderId.startsWith("api:")) return false;
  return engineScope === activeProviderId;
}

export function normalizeMarketplaceSourceName(url: string, explicitName?: string): string {
  if (explicitName?.trim()) return explicitName.trim();
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (["github.com", "raw.githubusercontent.com"].includes(parsed.hostname) && parts.length >= 2) {
      return `${parts[0]}/${parts[1]}`;
    }
    return parsed.hostname;
  } catch {
    return basename(url) || "自定义市场";
  }
}
