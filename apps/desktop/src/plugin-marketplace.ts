import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { writeStateJson } from "../../../packages/shared/src/state-files.js";
import type {
  MarketplaceCatalogResponse,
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
  updatedAt: string;
  bySource: Record<
    string,
    {
      fetchedAt: string;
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
    logoUrl: "https://www.google.com/s2/favicons?domain=github.com&sz=128",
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
      url: "https://mcp.atlassian.com/v1/sse",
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
  return typeof input === "string" ? input.trim() : fallback;
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "").toLowerCase();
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

const MAX_LOCAL_ICON_BYTES = 256 * 1024;

function isSafeRemoteOrDataIcon(raw: string): boolean {
  if (/^https?:\/\//i.test(raw)) return true;
  if (/^data:image\/(?:png|jpeg|jpg|webp|svg\+xml|gif|x-icon);base64,[a-z0-9+/=]+$/i.test(raw)) {
    return raw.length <= MAX_LOCAL_ICON_BYTES * 2;
  }
  return false;
}

async function resolvePluginLogoUrl(
  pluginDir: string,
  candidates: Array<string | undefined>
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
      const info = await stat(target);
      if (!info.isFile() || info.size === 0 || info.size > MAX_LOCAL_ICON_BYTES) continue;
      const buf = await readFile(target);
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

function extractIconFromReverseDnsName(rawName: string): string | null {
  const ns = rawName.split("/")[0]?.trim().toLowerCase() ?? "";
  if (!ns || !ns.includes(".")) return null;
  // Standard MCP Registry GitHub namespace: io.github.<owner>/<repo>
  const ghMatch = /^(?:io|com)\.github\.([a-z0-9-]+)$/i.exec(ns);
  if (ghMatch?.[1]) {
    return `https://github.com/${encodeURIComponent(ghMatch[1])}.png?size=128`;
  }
  // Reverse-DNS vendor domain: com.notion -> notion.com, dev.sentry -> sentry.dev
  const parts = ns.split(".").filter(Boolean);
  if (parts.length >= 2 && parts[0].length >= 2 && parts[0].length <= 6) {
    const domain = parts.slice(0, 2).reverse().join(".");
    if (!["github.io", "github.com", "npmjs.org", "pypi.org"].includes(domain)) {
      return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128`;
    }
  }
  return null;
}

function resolveRegistryIconUrl(srv: Record<string, unknown>, remoteUrl?: string): string | undefined {
  const icons = Array.isArray(srv.icons) ? (srv.icons as Array<Record<string, unknown>>) : [];
  // 1) Official `server.json` icons array (prefer light/neutral)
  const sortedIcons = [...icons].sort((a, b) => {
    const aLight = a?.theme === "light" || !a?.theme ? 0 : 1;
    const bLight = b?.theme === "light" || !b?.theme ? 0 : 1;
    return aLight - bLight;
  });
  for (const icon of sortedIcons) {
    const src = cleanText(icon?.src);
    if (src && isSafeRemoteOrDataIcon(src)) return src;
  }
  const directIcon = cleanText(srv.icon) || cleanText(srv.logo);
  if (directIcon && isSafeRemoteOrDataIcon(directIcon)) return directIcon;

  const repo = srv.repository as { url?: string } | undefined;
  const websiteUrl = cleanText(srv.websiteUrl);
  const repoUrl = cleanText(repo?.url);
  const rawName = cleanText(srv.name);

  // 2) Brand website or Remote MCP apex domain favicon
  for (const raw of [websiteUrl, cleanText(remoteUrl)]) {
    if (!raw || !/^https?:\/\//i.test(raw)) continue;
    const ghOwner = extractGithubOwnerFromUrl(raw);
    if (ghOwner) return `https://github.com/${encodeURIComponent(ghOwner)}.png?size=128`;
    const brandHost = extractBrandHost(raw);
    if (brandHost && brandHost !== "github.com" && brandHost !== "npmjs.com" && brandHost !== "pypi.org") {
      return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(brandHost)}&sz=128`;
    }
  }

  // 3) GitHub repository organization/owner crisp 128px avatar (covers ~70% of open-source MCP servers)
  if (repoUrl) {
    const ghOwner = extractGithubOwnerFromUrl(repoUrl);
    if (ghOwner) return `https://github.com/${encodeURIComponent(ghOwner)}.png?size=128`;
    const repoHost = extractBrandHost(repoUrl);
    if (repoHost && repoHost !== "github.com") {
      return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(repoHost)}&sz=128`;
    }
  }

  // 4) Reverse-DNS server namespace (`io.github.<owner>/...` or `com.vendor/...`)
  const nsIcon = extractIconFromReverseDnsName(rawName);
  if (nsIcon) return nsIcon;

  return undefined;
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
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
        const md = await readFile(skillFile, "utf8");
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
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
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
    const msg =
      err && typeof err === "object" && "stderr" in err && typeof (err as { stderr?: unknown }).stderr === "string"
        ? (err as { stderr: string }).stderr.trim() || (err instanceof Error ? err.message : String(err))
        : err instanceof Error
          ? err.message
          : String(err);
    return { ok: false, error: msg.slice(0, 260) };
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
}): Promise<MarketplacePluginItem> {
  const { pluginDir, pluginId, fallbackName, marketplaceName, installed, enabled, sourceId, sourceName } = params;
  const manifest =
    (await readJsonSafe<RawCodexPluginJson>(join(pluginDir, ".codex-plugin", "plugin.json"))) ??
    (await readJsonSafe<RawCodexPluginJson>(join(pluginDir, "plugin.json"))) ??
    {};
  const hasAppJson = await pathExists(join(pluginDir, ".app.json"));
  const hasMcpJson =
    (await pathExists(join(pluginDir, ".mcp.json"))) || (await pathExists(join(pluginDir, "mcp.json")));
  const skills = await scanSkillsInsideDir(pluginDir);

  const hasCodexOnlyHooks = Boolean(manifest.hooks && JSON.stringify(manifest.hooks).includes("node_repl"));
  const isCodexBundledRuntime = marketplaceName === "openai-bundled";
  const isCodexOnly = hasAppJson || hasCodexOnlyHooks || isCodexBundledRuntime || (skills.length === 0 && !hasMcpJson);
  const engineScope: PluginEngineScope = isCodexOnly ? "codex" : "all";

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
  const developer = cleanText(manifest.interface?.developerName) || cleanText(manifest.author?.name) || "OpenAI";
  const category = cleanText(manifest.interface?.category) || cleanText(params.category) || "Codex 插件";
  const logoUrl = await resolvePluginLogoUrl(pluginDir, [
    manifest.interface?.logo,
    manifest.interface?.composerIcon,
  ]);

  return {
    id: `codex:${pluginId}`,
    name: cleanText(manifest.name, fallbackName),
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
    featured: marketplaceName === "openai-curated-remote" && !isCodexOnly,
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
    const doc = (await res.json()) as {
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
        : `https://www.google.com/s2/favicons?domain=${encodeURIComponent(`${name}.com`)}&sz=128`;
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
        capabilities: ["skill", "mcp"],
        capabilityLabels: Array.isArray(iface.capabilities) ? iface.capabilities : ["Codex 插件"],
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

async function discoverCodexMarketplace(params: {
  codexCommand: string;
  fetchImpl: typeof fetch;
  env?: Record<string, string | undefined>;
}): Promise<{
  available: boolean;
  items: MarketplacePluginItem[];
  installedItems: MarketplacePluginItem[];
  error?: string;
}> {
  const { codexCommand, fetchImpl, env } = params;
  const mpRes = await execCliJson<{
    marketplaces?: Array<{ name: string; root?: string; marketplaceSource?: { sourceType?: string; source?: string } }>;
  }>(codexCommand, ["plugin", "marketplace", "list", "--json"], 4000, env);

  if (!mpRes.ok) {
    // Also inspect ~/.codex/plugins/cache even if codex binary failed
    const cacheDir = join(homedir(), ".codex", "plugins", "cache");
    if (!(await pathExists(cacheDir))) {
      return { available: false, items: [], installedItems: [], error: mpRes.error };
    }
  }

  const byPluginId = new Map<string, MarketplacePluginItem>();
  const installedIds = new Set<string>();
  const errors: string[] = [];

  // 1) Fast local marketplaces via `codex plugin list --marketplace <name> --available --json`
  const marketplaces = mpRes.ok ? mpRes.data.marketplaces ?? [] : [];
  await Promise.all(
    marketplaces.map(async (mp) => {
      const listRes = await execCliJson<{
        installed?: Array<{
          pluginId: string;
          name: string;
          marketplaceName?: string;
          version?: string;
          enabled?: boolean;
          category?: string;
          source?: { path?: string };
        }>;
        available?: Array<{
          pluginId: string;
          name: string;
          marketplaceName?: string;
          version?: string;
          category?: string;
          source?: { path?: string };
        }>;
      }>(codexCommand, ["plugin", "list", "--marketplace", mp.name, "--available", "--json"], 4500, env);

      if (!listRes.ok) {
        errors.push(`${mp.name}: ${listRes.error}`);
        return;
      }

      for (const entry of listRes.data.installed ?? []) {
        installedIds.add(entry.pluginId);
        const dirPath = entry.source?.path ?? (mp.root ? join(mp.root, "plugins", entry.name) : "");
        if (dirPath && (await pathExists(dirPath))) {
          const item = await inspectCodexPluginDir({
            pluginDir: dirPath,
            pluginId: entry.pluginId,
            fallbackName: entry.name,
            marketplaceName: entry.marketplaceName ?? mp.name,
            category: entry.category,
            installed: true,
            enabled: entry.enabled !== false,
            version: entry.version,
            sourceId: "codex",
            sourceName: "Codex 官方市场",
          });
          byPluginId.set(entry.pluginId, item);
        }
      }

      for (const entry of listRes.data.available ?? []) {
        if (byPluginId.has(entry.pluginId)) continue;
        const dirPath = entry.source?.path ?? (mp.root ? join(mp.root, "plugins", entry.name) : "");
        if (dirPath && (await pathExists(dirPath))) {
          const item = await inspectCodexPluginDir({
            pluginDir: dirPath,
            pluginId: entry.pluginId,
            fallbackName: entry.name,
            marketplaceName: entry.marketplaceName ?? mp.name,
            category: entry.category,
            installed: installedIds.has(entry.pluginId),
            version: entry.version,
            sourceId: "codex",
            sourceName: "Codex 官方市场",
          });
          byPluginId.set(entry.pluginId, item);
        }
      }
    })
  );

  // 2) Scan ~/.codex/plugins/cache/* (catches openai-curated-remote plugins installed via Codex app/CLI!)
  const cacheRoot = join(homedir(), ".codex", "plugins", "cache");
  try {
    const mpDirs = await readdir(cacheRoot, { withFileTypes: true });
    for (const mpEntry of mpDirs) {
      if (!mpEntry.isDirectory()) continue;
      const mpName = mpEntry.name;
      const mpPath = join(cacheRoot, mpName);
      const pluginDirs = await readdir(mpPath, { withFileTypes: true }).catch(() => []);
      for (const pEntry of pluginDirs) {
        if (!pEntry.isDirectory() || pEntry.name.startsWith("app-")) continue;
        const pRoot = join(mpPath, pEntry.name);
        const pluginId = `${pEntry.name}@${mpName}`;
        if (byPluginId.has(pluginId)) continue;
        // Find version subdir inside pRoot
        const children = await readdir(pRoot, { withFileTypes: true }).catch(() => []);
        const versionDir = children.find((c) => c.isDirectory() && !c.name.startsWith("."));
        const targetDir = versionDir ? join(pRoot, versionDir.name) : pRoot;
        const item = await inspectCodexPluginDir({
          pluginDir: targetDir,
          pluginId,
          fallbackName: pEntry.name,
          marketplaceName: mpName,
          installed: true,
          enabled: true,
          version: versionDir?.name,
          sourceId: "codex",
          sourceName: "Codex 官方市场",
        });
        byPluginId.set(pluginId, item);
      }
    }
  } catch {
    // cache directory optional
  }

  // 3) Also merge OpenAI's official public GitHub curated marketplace (`github.com/openai/plugins`)
  // and remote `codex plugin list --available --json` (best-effort with bounded timeout)
  const existingNames = new Set([...byPluginId.values()].map((i) => i.name.toLowerCase()));
  const [publicGithubItems, remoteCliList] = await Promise.all([
    fetchOpenAiPublicCodexCatalog(fetchImpl),
    execCliJson<{
      available?: Array<{
        pluginId: string;
        name: string;
        marketplaceName?: string;
        version?: string;
        category?: string;
        description?: string;
        displayName?: string;
      }>;
    }>(codexCommand, ["plugin", "list", "--available", "--json"], 6500, env),
  ]);

  if (remoteCliList.ok) {
    for (const entry of remoteCliList.data.available ?? []) {
      if (!entry.pluginId || !entry.name) continue;
      if (byPluginId.has(entry.pluginId) || existingNames.has(entry.name.toLowerCase())) continue;
      existingNames.add(entry.name.toLowerCase());
      const displayName =
        cleanText(entry.displayName) ||
        entry.name
          .split(/[-_]+/)
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
          .join(" ");
      byPluginId.set(entry.pluginId, {
        id: `codex:${entry.pluginId}`,
        name: entry.name,
        displayName,
        shortDescription: cleanText(entry.description) || `${displayName}（Codex 公开市场插件）`,
        version: cleanText(entry.version) || undefined,
        developer: "OpenAI",
        category: cleanText(entry.category) || "Codex 公开市场",
        sourceId: "codex",
        sourceName: "Codex 官方市场",
        sourceKind: "codex",
        engineScope: "codex",
        capabilities: ["skill", "mcp"],
        installed: false,
        installSpec: {
          kind: "codex_plugin",
          pluginId: entry.pluginId,
          marketplaceName: entry.marketplaceName ?? "openai-curated",
        },
      });
    }
  }

  for (const item of publicGithubItems) {
    if (existingNames.has(item.name.toLowerCase())) continue;
    existingNames.add(item.name.toLowerCase());
    byPluginId.set(item.installSpec.kind === "codex_plugin" ? item.installSpec.pluginId : item.id, item);
  }

  const all = [...byPluginId.values()]
    .map((item) => ({
      ...item,
      popularityScore:
        item.popularityScore ??
        computePluginPopularityScore({
          name: item.name,
          displayName: item.displayName,
          shortDescription: item.shortDescription,
          category: item.category,
          featured: item.featured,
          installed: item.installed,
          logoUrl: item.logoUrl,
          homepageUrl: item.homepageUrl,
          developer: item.developer,
        }),
    }))
    .sort((a, b) => (b.popularityScore ?? 0) - (a.popularityScore ?? 0) || a.displayName.localeCompare(b.displayName));
  return {
    available: mpRes.ok || all.length > 0,
    items: all,
    installedItems: all.filter((i) => i.installed),
    error: errors.length > 0 ? errors.join("；") : undefined,
  };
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
    const dir = entry.path ?? "";
    const manifest = dir ? await readJsonSafe<Record<string, unknown>>(join(dir, "plugin.json")) : null;
    const skills = dir ? await scanSkillsInsideDir(dir) : [];
    const hasMcpJson = dir
      ? (await pathExists(join(dir, ".mcp.json"))) || (await pathExists(join(dir, "mcp.json")))
      : false;
    const hasAuthDir = dir ? await pathExists(join(dir, "auth")) : false;
    const hasBinDir = dir ? await pathExists(join(dir, "bin")) : false;
    // Plugins with Antigravity-managed auth/wrapper binaries (like gmail) are host-bound; pure skill/MCP packs are cross-engine.
    const isAgyExclusive = hasAuthDir || (hasBinDir && !hasMcpJson) || entry.name === "gmail";
    const engineScope: PluginEngineScope = isAgyExclusive ? "antigravity" : "all";

    const capabilities: PluginCapability[] = [];
    if (skills.length > 0 || (entry.skills?.length ?? 0) > 0) capabilities.push("skill");
    if (hasMcpJson) capabilities.push("mcp");
    if (hasBinDir) capabilities.push("cli");
    if (capabilities.length === 0) capabilities.push("skill");

    const displayName = cleanText(manifest?.displayName) || entry.name;
    const shortDescription = cleanText(manifest?.description) || `${displayName}（Antigravity 插件）`;
    const logoUrl = dir
      ? await resolvePluginLogoUrl(dir, [cleanText(manifest?.logo), cleanText(manifest?.icon)])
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
      sourceName: "Antigravity",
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

async function discoverDingtalkMarketplace(params: {
  dwsCommand: string;
  query?: string;
  env?: Record<string, string | undefined>;
}): Promise<{ available: boolean; items: MarketplacePluginItem[]; error?: string }> {
  const versionCheck = await execCliJson<unknown>(params.dwsCommand, ["--version"], 2500, params.env).catch(() => null);
  // `dws --version` prints plain text rather than JSON; run execFile directly to test existence
  let dwsPresent = Boolean(versionCheck);
  try {
    await execFileAsync(params.dwsCommand, ["--version"], { timeout: 2500, env: buildExecEnv(params.env) });
    dwsPresent = true;
  } catch {
    dwsPresent = false;
  }
  if (!dwsPresent) {
    return { available: false, items: [] };
  }

  const searchTerm = (params.query ?? "").trim() || "钉钉";
  const res = await execCliJson<unknown>(
    params.dwsCommand,
    ["skill", "search", "--query", searchTerm, "--format", "json"],
    5000,
    params.env
  );
  if (!res.ok) {
    return { available: true, items: [], error: res.error };
  }

  const root = res.data as Record<string, unknown>;
  if (root && typeof root === "object" && "error" in root && root.error) {
    const errObj = root.error as { message?: string };
    return {
      available: true,
      items: [],
      error: cleanText(errObj?.message, "钉钉技能市场查询需要有效登录态"),
    };
  }

  const rawList = Array.isArray(res.data)
    ? res.data
    : Array.isArray(root?.result)
      ? root.result
      : Array.isArray((root?.result as { items?: unknown[] } | undefined)?.items)
        ? (root.result as { items: unknown[] }).items
        : Array.isArray(root?.items)
          ? root.items
          : [];

  const items: MarketplacePluginItem[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const skillId = cleanText(r.id) || cleanText(r.skillId) || cleanText(r.name);
    const name = cleanText(r.name) || skillId;
    if (!skillId || !name) continue;
    items.push({
      id: `dws:${skillId}`,
      name,
      displayName: cleanText(r.displayName) || cleanText(r.title) || name,
      shortDescription: cleanText(r.description) || cleanText(r.summary) || "钉钉开放技能市场技能包",
      version: cleanText(r.version) || undefined,
      developer: cleanText(r.author) || cleanText(r.publisher) || "钉钉技能市场",
      category: cleanText(r.category) || "钉钉技能",
      sourceId: "dingtalk",
      sourceName: "钉钉 (dws)",
      sourceKind: "dingtalk",
      engineScope: "all",
      capabilities: ["skill", "cli"],
      capabilityLabels: ["Skill", "dws CLI"],
      installed: false,
      brandColor: "#007FFF",
      installSpec: {
        kind: "dws_skill",
        skillId,
        name,
      },
    });
  }

  return { available: true, items };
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
  // 1) Honor official optional publisher-provided metadata if present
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

  const haystack = `${pubHints} ${rawName} ${cleanText(srv.title)} ${description}`.trim();
  for (const rule of CATEGORY_RULES) {
    if (rule.pattern.test(haystack)) {
      return rule.category;
    }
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

function parseOfficialMcpRegistryPayload(payload: unknown): {
  items: MarketplacePluginItem[];
  nextCursor: string | null;
} {
  if (!payload || typeof payload !== "object") return { items: [], nextCursor: null };
  const rec = payload as {
    servers?: unknown[];
    metadata?: { nextCursor?: string; next_cursor?: string };
  };
  const nextCursor =
    cleanText(rec.metadata?.nextCursor) || cleanText(rec.metadata?.next_cursor) || null;
  const rows = Array.isArray(rec.servers) ? rec.servers : Array.isArray(payload) ? payload : [];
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

    const remotes = Array.isArray(srv.remotes) ? (srv.remotes as Array<Record<string, unknown>>) : [];
    const packages = Array.isArray(srv.packages) ? (srv.packages as Array<Record<string, unknown>>) : [];

    let installSpec: MarketplacePluginItem["installSpec"] | null = null;
    const httpRemote = remotes.find(
      (r) => typeof r?.url === "string" && /^https?:\/\//i.test(r.url)
    );
    if (httpRemote && typeof httpRemote.url === "string") {
      installSpec = {
        kind: "mcp_http",
        url: httpRemote.url.trim(),
        authRequired: Boolean(httpRemote.headers && Array.isArray(httpRemote.headers) && httpRemote.headers.length > 0),
        serverName: rawName.split("/").pop() || rawName,
      };
    } else {
      const npmPkg = packages.find((p) => p?.registryType === "npm" || p?.registry_name === "npm");
      const pypiPkg = packages.find((p) => p?.registryType === "pypi" || p?.registry_name === "pypi");
      const chosenPkg = npmPkg ?? pypiPkg;
      const pkgName = cleanText(chosenPkg?.identifier) || cleanText(chosenPkg?.name);
      if (chosenPkg && pkgName) {
        const envList = Array.isArray(chosenPkg?.environmentVariables)
          ? (chosenPkg.environmentVariables as Array<Record<string, unknown>>)
              .map((e) => cleanText(e?.name))
              .filter(Boolean)
          : [];
        const isPypi = chosenPkg === pypiPkg && !npmPkg;
        installSpec = {
          kind: "mcp_stdio",
          command: isPypi ? "uvx" : "npx",
          args: isPypi ? [pkgName] : ["-y", pkgName],
          envKeys: envList.length > 0 ? envList : undefined,
          serverName: rawName.split("/").pop() || rawName,
        };
      }
    }
    if (!installSpec) continue;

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
    const hasExplicitIcon = Array.isArray(srv.icons) && srv.icons.length > 0;
    const logoUrl = resolveRegistryIconUrl(srv, remoteUrl);
    const description = cleanText(srv.description) || `${displayName} 官方注册 MCP 服务`;
    const category = classifyMcpServerCategory(srv, rawName, description);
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
      capabilityLabels: [installSpec.kind === "mcp_http" ? "Remote MCP" : "Local MCP (stdio)"],
      installed: false,
      logoUrl,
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
  const q = (params.query ?? "").trim();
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
      const data = (await res.json()) as unknown;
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

  for (let page = 0; page < maxPages; page += 1) {
    const res = await fetchOfficialMcpRegistryPage({
      fetchImpl: params.fetchImpl,
      query: params.query,
      cursor,
      limit: 100,
    });
    if (res.error && collected.length === 0) {
      return { items: [], nextCursor: null, hasMore: false, error: res.error };
    }
    if (res.error) {
      lastError = res.error;
      break;
    }
    for (const item of res.items) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        collected.push(item);
      }
    }
    if (!res.nextCursor || res.nextCursor === cursor) {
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
  if (res.error && res.items.length === 0) {
    return { ok: false, items: [], nextCursor: params.cursor, hasMore: true, error: res.error };
  }
  const decorated = decorateInstalledStatus(
    res.items,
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
  if (!raw || typeof raw !== "object") return [];
  const doc = raw as {
    name?: string;
    interface?: { displayName?: string };
    plugins?: Array<Record<string, unknown>>;
  };
  const plugins = Array.isArray(doc.plugins) ? doc.plugins : [];
  const items: MarketplacePluginItem[] = [];

  for (const entry of plugins) {
    if (!entry || typeof entry !== "object") continue;
    const name = cleanText(entry.name);
    if (!name) continue;
    const iface = (entry.interface as Record<string, unknown> | undefined) ?? {};
    const displayName = cleanText(iface.displayName) || cleanText(entry.displayName) || name;
    const shortDescription =
      cleanText(iface.shortDescription) || cleanText(entry.description) || `${displayName} 插件`;
    const mcpUrl =
      cleanText(entry.mcpUrl) ||
      cleanText((entry.mcp as { url?: string } | undefined)?.url) ||
      cleanText((entry.remote as { url?: string } | undefined)?.url);
    const localPath = cleanText((entry.source as { path?: string } | undefined)?.path);
    const repoUrl = cleanText((entry.source as { url?: string } | undefined)?.url) || cleanText(entry.homepage);

    let installSpec: MarketplacePluginItem["installSpec"];
    if (mcpUrl && /^https?:\/\//i.test(mcpUrl)) {
      installSpec = {
        kind: "mcp_http",
        url: mcpUrl,
        authRequired: true,
        serverName: displayName,
      };
    } else if (localPath && source.url && !/^https?:\/\//i.test(source.url)) {
      const baseDir = source.url.endsWith(".json") ? dirname(source.url) : source.url;
      installSpec = {
        kind: "local_dir",
        dirPath: resolve(baseDir, localPath),
      };
    } else {
      installSpec = {
        kind: "codex_plugin",
        pluginId: `${name}@${cleanText(doc.name, source.name)}`,
        marketplaceName: cleanText(doc.name, source.name),
      };
    }

    const logoUrl = (() => {
      const rawLogo = cleanText(iface.logo) || cleanText(entry.logo) || cleanText(entry.icon);
      return rawLogo && isSafeRemoteOrDataIcon(rawLogo) ? rawLogo : undefined;
    })();
    const developer = cleanText(iface.developerName) || cleanText(doc.interface?.displayName) || source.name;
    const category = cleanText(entry.category) || source.name;
    items.push({
      id: `custom:${source.id}:${name}`,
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
      const json = (await res.json()) as unknown;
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
      const json = await readJsonSafe<unknown>(candidate);
      if (json) {
        return { items: parseCustomMarketplaceJson(json, { ...source, url: candidate }) };
      }
    }
    return { items: [], error: "未在指定路径找到 marketplace.json" };
  } catch (err) {
    return { items: [], error: err instanceof Error ? err.message : String(err) };
  }
}

function decorateInstalledStatus(
  items: MarketplacePluginItem[],
  installedPlugins: PluginManifest[],
  installedMcpServers: McpServerConfig[]
): MarketplacePluginItem[] {
  const mcpByUrl = new Map<string, McpServerConfig>();
  const mcpByName = new Map<string, McpServerConfig>();
  for (const srv of installedMcpServers) {
    if (srv.url) mcpByUrl.set(normalizeUrl(srv.url), srv);
    mcpByName.set(srv.name.trim().toLowerCase(), srv);
  }
  const pluginByName = new Map<string, PluginManifest>();
  for (const p of installedPlugins) {
    pluginByName.set(p.id.toLowerCase(), p);
    pluginByName.set(p.name.toLowerCase(), p);
  }

  return items.map((item) => {
    if (item.installSpec.kind === "mcp_http") {
      const matched =
        mcpByUrl.get(normalizeUrl(item.installSpec.url)) ??
        mcpByName.get((item.installSpec.serverName ?? item.displayName).trim().toLowerCase());
      if (matched) {
        return {
          ...item,
          installed: true,
          enabled: matched.enabled,
          installedMcpId: matched.id,
          authState: !matched.enabled
            ? "disabled"
            : item.installSpec.authRequired && !matched.hasAuthToken
              ? "needs_login"
              : "ready",
        };
      }
    } else if (item.installSpec.kind === "mcp_stdio") {
      const stdioSpec = item.installSpec;
      const matched =
        mcpByName.get((stdioSpec.serverName ?? item.displayName).trim().toLowerCase()) ??
        installedMcpServers.find(
          (s) =>
            s.transport === "stdio" &&
            s.command === stdioSpec.command &&
            JSON.stringify(s.args ?? []) === JSON.stringify(stdioSpec.args)
        );
      if (matched) {
        const missingEnv = (stdioSpec.envKeys ?? []).some((k) => !matched.env?.[k]);
        return {
          ...item,
          installed: true,
          enabled: matched.enabled,
          installedMcpId: matched.id,
          authState: !matched.enabled ? "disabled" : missingEnv ? "needs_config" : "ready",
        };
      }
    } else if (item.installSpec.kind === "local_dir" || item.installSpec.kind === "builtin") {
      const matched =
        pluginByName.get(item.name.toLowerCase()) ?? pluginByName.get(item.displayName.toLowerCase());
      if (matched) {
        return {
          ...item,
          installed: true,
          enabled: matched.enabled,
          installedPluginId: matched.id,
        };
      }
    }
    return item;
  });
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
  fetchImpl: typeof fetch;
  forceRefresh?: boolean;
  query?: string;
}): Promise<MarketplaceCatalogResponse> {
  const cachePath = join(params.configDir, "marketplace-cache.json");
  const cache = (await readJsonSafe<MarketplaceCacheFile>(cachePath)) ?? {
    updatedAt: new Date(0).toISOString(),
    bySource: {},
  };
  const now = Date.now();
  const q = (params.query ?? "").trim();

  const sourceStatuses: MarketplaceSourceStatus[] = [];
  const allItems: MarketplacePluginItem[] = [];
  const discoveredInstalled: MarketplacePluginItem[] = [];
  const nextCacheBySource: MarketplaceCacheFile["bySource"] = { ...cache.bySource };

  await Promise.all(
    params.sources.map(async (src) => {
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

      const cached = cache.bySource[src.id];
      const cacheFresh =
        !params.forceRefresh &&
        !q &&
        cached &&
        now - new Date(cached.fetchedAt).getTime() < CACHE_TTL_MS &&
        cached.items.length > 0;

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

        if (cacheFresh) {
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
          if (liveItems.length > 0 && !q) {
            nextCacheBySource[src.id] = { fetchedAt, items: liveItems, nextCursor, hasMore };
          } else if (liveItems.length === 0 && cached?.items?.length) {
            liveItems = cached.items;
            nextCursor = cached.nextCursor ?? null;
            hasMore = Boolean(cached.hasMore ?? cached.nextCursor);
            fromCache = true;
            fetchedAt = cached.fetchedAt;
          }
        }

        // Merge curated open MCP + live Official MCP Registry (dedup by normalized URL or name)
        const merged = new Map<string, MarketplacePluginItem>();
        for (const item of curatedBaseline) {
          const key = item.installSpec.kind === "mcp_http" ? normalizeUrl(item.installSpec.url) : item.id;
          merged.set(key, item);
        }
        for (const item of liveItems) {
          const scored = ensurePopularityScore(item);
          const key = scored.installSpec.kind === "mcp_http" ? normalizeUrl(scored.installSpec.url) : scored.id;
          if (!merged.has(key)) merged.set(key, scored);
        }

        const list = [...merged.values()].sort((a, b) => {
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
          error: error ? `官方目录暂不可达（已展示精选离线目录）：${error}` : undefined,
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
        if (cacheFresh && cached.items.length > 0) {
          const scoredCached = cached.items
            .map(ensurePopularityScore)
            .sort((a, b) => (b.popularityScore ?? 0) - (a.popularityScore ?? 0) || a.displayName.localeCompare(b.displayName));
          allItems.push(...scoredCached);
          discoveredInstalled.push(...scoredCached.filter((i) => i.installed));
          sourceStatuses.push({
            id: src.id,
            name: src.name,
            kind: src.kind,
            available: true,
            enabled: true,
            count: scoredCached.length,
            fetchedAt: cached.fetchedAt,
            fromCache: true,
            builtin: src.builtin,
          });
          return;
        }
        const codex = await discoverCodexMarketplace({
          codexCommand: params.codexCommand,
          fetchImpl: params.fetchImpl,
          env: params.cliEnv,
        });
        const fetchedAt = new Date().toISOString();
        if (codex.items.length > 0) {
          nextCacheBySource[src.id] = { fetchedAt, items: codex.items };
        }
        allItems.push(...codex.items);
        discoveredInstalled.push(...codex.installedItems);
        sourceStatuses.push({
          id: src.id,
          name: src.name,
          kind: src.kind,
          available: codex.available,
          enabled: true,
          count: codex.items.length,
          fetchedAt,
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
          env: params.cliEnv,
        });
        const fetchedAt = new Date().toISOString();
        allItems.push(...agy.items);
        discoveredInstalled.push(...agy.installedItems);
        sourceStatuses.push({
          id: src.id,
          name: src.name,
          kind: src.kind,
          available: agy.available,
          enabled: true,
          count: agy.items.length,
          fetchedAt,
          error: agy.error,
          builtin: src.builtin,
        });
        return;
      }

      if (src.kind === "dingtalk") {
        if (!params.dwsCommand) {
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
        const dt = await discoverDingtalkMarketplace({
          dwsCommand: params.dwsCommand,
          query: q,
          env: params.cliEnv,
        });
        const fetchedAt = new Date().toISOString();
        allItems.push(...dt.items);
        sourceStatuses.push({
          id: src.id,
          name: src.name,
          kind: src.kind,
          available: dt.available,
          enabled: true,
          count: dt.items.length,
          fetchedAt,
          error: dt.error,
          builtin: src.builtin,
        });
        return;
      }

      // Custom marketplace.json source
      let customItems: MarketplacePluginItem[] = [];
      let error: string | undefined;
      let fromCache = false;
      let fetchedAt = new Date().toISOString();
      if (cacheFresh) {
        customItems = cached.items;
        fromCache = true;
        fetchedAt = cached.fetchedAt;
      } else {
        const res = await fetchCustomMarketplaceSource(src, params.fetchImpl);
        customItems = res.items;
        error = res.error;
        if (customItems.length > 0) {
          nextCacheBySource[src.id] = { fetchedAt, items: customItems };
        } else if (cached?.items?.length) {
          customItems = cached.items;
          fromCache = true;
          fetchedAt = cached.fetchedAt;
        }
      }
      allItems.push(...customItems);
      sourceStatuses.push({
        id: src.id,
        name: src.name,
        kind: src.kind,
        available: true,
        enabled: true,
        count: customItems.length,
        fetchedAt,
        error,
        fromCache,
        url: src.url,
        builtin: src.builtin,
      });
    })
  );

  // Persist refreshed cache atomically (best-effort)
  if (!q) {
    await writeStateJson(cachePath, {
      updatedAt: new Date().toISOString(),
      bySource: nextCacheBySource,
    }).catch(() => {});
  }

  const decorated = decorateInstalledStatus(allItems, params.installedPlugins, params.installedMcpServers);
  const decoratedInstalled = decorateInstalledStatus(
    discoveredInstalled,
    params.installedPlugins,
    params.installedMcpServers
  );

  // Order statuses predictably matching configured source order
  const orderIndex = new Map(params.sources.map((s, idx) => [s.id, idx]));
  sourceStatuses.sort((a, b) => (orderIndex.get(a.id) ?? 99) - (orderIndex.get(b.id) ?? 99));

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
    if (parsed.hostname.includes("github") && parts.length >= 2) {
      return `${parts[0]}/${parts[1]}`;
    }
    return parsed.hostname;
  } catch {
    return basename(url) || "自定义市场";
  }
}
