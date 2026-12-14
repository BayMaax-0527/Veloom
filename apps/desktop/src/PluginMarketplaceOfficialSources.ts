import { join } from "node:path";
import { writeStateJson } from "../../../packages/shared/src/StateFiles.js";
import type { MarketplaceInstallSpec, MarketplacePluginItem } from "../../../packages/shared/src/Types.js";
import {
  cleanText,
  httpUrl,
  isSafeRemoteOrDataIcon,
  readJsonSafe,
  readResponseJson,
} from "./PluginMarketplaceCommon.js";

export const VELOOM_CATALOG_SOURCE_NAME = "Veloom 插件库";
export const GITHUB_MCP_REGISTRY_URL = "https://api.mcp.github.com/v0.1/servers";
export const OPENAI_OFFICIAL_MARKETPLACE_URL =
  "https://raw.githubusercontent.com/openai/plugins/main/.agents/plugins/marketplace.json";
export const OPENAI_OFFICIAL_PLUGIN_RAW_BASE = "https://raw.githubusercontent.com/openai/plugins/main";
export const CLAUDE_OFFICIAL_MARKETPLACE_URL =
  "https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json";

const BENCHMARK_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const BENCHMARK_CACHE_VERSION = 2;
const FETCH_CONCURRENCY = 16;

export const CURATED_MIN_ORG_STARS = 100;
export const CURATED_BREAKOUT_STARS = 5000;

const GENERIC_DOMAINS = new Set([
  "github.com",
  "githubusercontent.com",
  "raw.githubusercontent.com",
  "npmjs.com",
  "pypi.org",
  "openai.com",
  "chatgpt.com",
  "anthropic.com",
  "claude.ai",
  "claude.com",
  "modelcontextprotocol.io",
]);

const GENERIC_ORGS = new Set(["openai", "anthropics", "modelcontextprotocol"]);

const INTERNAL_BENCHMARK_SLUGS = new Set([
  "fakechat",
  "plugin-dev",
  "plugin-eval",
  "hookify",
  "ralph-loop",
  "claude-code-setup",
  "claude-md-management",
  "commit-commands",
  "code-review",
  "code-simplifier",
  "feature-dev",
  "frontend-design",
  "security-guidance",
  "pr-review-toolkit",
  "explanatory-output-style",
  "learning-output-style",
  "playground",
  "codex-security",
  "openai-developers",
]);

export interface GithubRegistryPublisherMeta {
  stargazerCount?: number;
  isInOrganization?: boolean;
  displayName?: string;
  homepageUrl?: string;
  ownerAvatarUrl?: string;
  preferredImage?: string;
  topics: string[];
  readmeExcerpt?: string;
  nameWithOwner?: string;
}

export const LIVE_PUBLISHER_SIGNALS = new WeakMap<
  MarketplacePluginItem,
  { isOfficialOrg: boolean; repoUrl?: string }
>();

export interface OfficialBenchmarkSnapshot {
  version: number;
  fetchedAt: string;
  openaiMcpItems: MarketplacePluginItem[];
  benchmarkDomains: string[];
  benchmarkGithubOrgs: string[];
  benchmarkSlugs: string[];
}

export function emptyOfficialBenchmarkSnapshot(): OfficialBenchmarkSnapshot {
  return {
    version: BENCHMARK_CACHE_VERSION,
    fetchedAt: "",
    openaiMcpItems: [],
    benchmarkDomains: [],
    benchmarkGithubOrgs: [],
    benchmarkSlugs: [],
  };
}

function normalizeApexDomain(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (!["https:", "http:"].includes(parsed.protocol)) return null;
    let host = parsed.hostname.toLowerCase();
    host = host.replace(/^(?:www|mcp|docs|api|app|developers|developer|support|help|cloud)\./i, "");
    const parts = host.split(".").filter(Boolean);
    if (parts.length < 2) return null;
    const apex = parts.slice(-2).join(".");
    if (GENERIC_DOMAINS.has(apex) || GENERIC_DOMAINS.has(host)) return null;
    return apex;
  } catch {
    return null;
  }
}

export function extractGithubRepoSlug(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (!/^(?:www\.)?github\.com$/i.test(parsed.hostname)) return null;
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const owner = parts[0].toLowerCase();
    const repo = parts[1].replace(/\.git$/i, "").toLowerCase();
    if (!owner || !repo || ["orgs", "topics", "marketplace", "apps"].includes(owner)) return null;
    return `${owner}/${repo}`;
  } catch {
    return null;
  }
}

function summarizeReadmeExcerpt(raw: unknown): string | undefined {
  const text = cleanText(raw);
  if (!text) return undefined;
  const paragraphs = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .split(/\r?\n\s*\r?\n/);

  for (const para of paragraphs) {
    const cleaned = para
      .replace(/^#+\s*/gm, "")
      .replace(/^>\s*(?:\[![A-Z]+\])?\s*/gm, "")
      .replace(/[*_`~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length >= 28) {
      return cleaned.length > 360 ? `${cleaned.slice(0, 357).trimEnd()}…` : cleaned;
    }
  }
  return undefined;
}

export function extractGithubRegistryMeta(
  srv: Record<string, unknown>,
  envelopeMeta?: unknown
): GithubRegistryPublisherMeta {
  const srvMeta = (srv._meta as Record<string, unknown> | undefined) ?? undefined;
  const envMeta = (envelopeMeta as Record<string, unknown> | undefined) ?? undefined;
  const pubMeta = (srvMeta?.["io.modelcontextprotocol.registry/publisher-provided"] ??
    envMeta?.["io.modelcontextprotocol.registry/publisher-provided"]) as Record<string, unknown> | undefined;
  const gh = (pubMeta?.github as Record<string, unknown> | undefined) ?? undefined;
  if (!gh || typeof gh !== "object") {
    return { topics: [] };
  }

  const stars =
    typeof gh.stargazerCount === "number" && Number.isFinite(gh.stargazerCount)
      ? Math.max(0, Math.floor(gh.stargazerCount))
      : undefined;
  const preferredRaw = cleanText(gh.preferredImage);
  const preferredImage =
    preferredRaw &&
    isSafeRemoteOrDataIcon(preferredRaw) &&
    !/opengraph\.githubassets\.com/i.test(preferredRaw)
      ? preferredRaw
      : undefined;
  const avatarRaw = cleanText(gh.ownerAvatarUrl);
  const ownerAvatarUrl = avatarRaw && isSafeRemoteOrDataIcon(avatarRaw) ? avatarRaw : undefined;
  const topics = Array.isArray(gh.topics) ? gh.topics.map((t) => cleanText(t)).filter(Boolean) : [];

  return {
    stargazerCount: stars,
    isInOrganization: gh.isInOrganization === true,
    displayName: cleanText(gh.displayName) || undefined,
    homepageUrl: httpUrl(gh.homepageUrl) || undefined,
    ownerAvatarUrl,
    preferredImage,
    topics,
    readmeExcerpt: summarizeReadmeExcerpt(gh.readme),
    nameWithOwner: cleanText(gh.nameWithOwner) || undefined,
  };
}

function mapOfficialCategory(rawCategory: string | undefined, name: string, description: string): string {
  const low = (rawCategory ?? "").toLowerCase();
  if (/creativ|design|media/.test(low)) return "设计与媒体";
  if (/security|cloud|infra|devops|monitor/.test(low)) return "云服务与运维";
  if (/finance|data|analytic|database/.test(low)) return "数据与数据库";
  if (/education|research|knowledge|doc/.test(low)) return "知识与文档";
  if (/developer|code|testing|migration/.test(low)) return "开发与代码";
  if (/communication|productivity|business|operation/.test(low)) return "协作与办公";
  const hay = `${name} ${description}`.toLowerCase();
  if (/\b(search|research|scholar|consensus)\b/.test(hay)) return "搜索与联网";
  if (/\b(docs?|notion|drive|dropbox|notes?|granola)\b/.test(hay)) return "知识与文档";
  return "协作与办公";
}

function parseOpenAiMcpJsonToInstallSpec(
  mcpJson: unknown,
  fallbackServerName: string
): MarketplaceInstallSpec | null {
  if (!mcpJson || typeof mcpJson !== "object") return null;
  const servers = (mcpJson as { mcpServers?: Record<string, unknown> }).mcpServers;
  if (!servers || typeof servers !== "object") return null;

  for (const [key, rawCfg] of Object.entries(servers)) {
    if (!rawCfg || typeof rawCfg !== "object") continue;
    const cfg = rawCfg as Record<string, unknown>;
    // 1) Public Streamable HTTP Remote MCP endpoint
    const url = httpUrl(cfg.url);
    if (url && (!cfg.type || cfg.type === "http" || cfg.type === "streamable-http")) {
      return {
        kind: "mcp_http",
        url,
        authRequired: true,
        serverName: fallbackServerName || key,
      };
    }
    // 2) Public standard npx / uvx package ONLY (strictly skip relative local paths like ./mcp/server.mjs)
    const cmd = cleanText(cfg.command);
    if ((cmd === "npx" || cmd === "uvx") && Array.isArray(cfg.args)) {
      const args = cfg.args.map((a) => cleanText(a)).filter(Boolean);
      const hasLocalPath = args.some((a) => a.startsWith("./") || a.startsWith("../") || a.startsWith("/"));
      if (args.length > 0 && !hasLocalPath) {
        return {
          kind: "mcp_stdio",
          command: cmd,
          args,
          serverName: fallbackServerName || key,
        };
      }
    }
  }
  return null;
}

async function runPooled<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number
): Promise<unknown | null> {
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: "application/json", "User-Agent": "Veloom-Desktop/0.1" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await readResponseJson(res);
  } catch {
    return null;
  }
}

function collectClaudeBenchmarkSignals(
  raw: unknown,
  domains: Set<string>,
  orgs: Set<string>,
  slugs: Set<string>
) {
  if (!raw || typeof raw !== "object") return;
  const plugins = (raw as { plugins?: unknown[] }).plugins;
  if (!Array.isArray(plugins)) return;

  for (const entry of plugins) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const name = cleanText(rec.name).toLowerCase();
    if (!name || INTERNAL_BENCHMARK_SLUGS.has(name)) continue;

    const source = rec.source;
    const isInternalOnly = typeof source === "string" && source.startsWith("./plugins/");
    if (isInternalOnly) continue;

    slugs.add(name);
    const homepage = cleanText(rec.homepage);
    const domain = homepage ? normalizeApexDomain(homepage) : null;
    if (domain) domains.add(domain);

    const urlsToInspect = [
      homepage,
      typeof source === "object" && source ? cleanText((source as Record<string, unknown>).url) : "",
    ];
    for (const candidateUrl of urlsToInspect) {
      const slug = extractGithubRepoSlug(candidateUrl);
      if (slug) {
        const org = slug.split("/")[0];
        if (org && !GENERIC_ORGS.has(org)) orgs.add(org);
      }
      const d = candidateUrl ? normalizeApexDomain(candidateUrl) : null;
      if (d) domains.add(d);
    }

    if (typeof source === "object" && source) {
      const repoField = cleanText((source as Record<string, unknown>).repo);
      if (repoField && repoField.includes("/")) {
        const org = repoField.split("/")[0].toLowerCase();
        if (org && !GENERIC_ORGS.has(org)) orgs.add(org);
      }
    }
  }
}

async function fetchOpenAiOfficialOpenMcps(
  raw: unknown,
  fetchImpl: typeof fetch,
  domains: Set<string>,
  slugs: Set<string>
): Promise<MarketplacePluginItem[]> {
  if (!raw || typeof raw !== "object") return [];
  const plugins = (raw as { plugins?: unknown[] }).plugins;
  if (!Array.isArray(plugins)) return [];

  const entries = plugins.filter((p): p is Record<string, unknown> =>
    Boolean(p && typeof p === "object" && cleanText((p as Record<string, unknown>).name))
  );

  const resolved = await runPooled(
    entries,
    FETCH_CONCURRENCY,
    async (entry): Promise<MarketplacePluginItem | null> => {
      const slug = cleanText(entry.name);
      const source = entry.source as { path?: string } | undefined;
      const relPath = cleanText(source?.path).replace(/^\.\//, "");
      if (!relPath || relPath.includes("..")) return null;

      // Fetch .mcp.json first — if a plugin has no open MCP server, skip it cleanly (never fabricate a stub).
      const mcpJson = await fetchJsonWithTimeout(
        fetchImpl,
        `${OPENAI_OFFICIAL_PLUGIN_RAW_BASE}/${relPath}/.mcp.json`,
        4000
      );
      const installSpec = parseOpenAiMcpJsonToInstallSpec(mcpJson, slug);
      if (!installSpec) return null;

      const pluginJson = (await fetchJsonWithTimeout(
        fetchImpl,
        `${OPENAI_OFFICIAL_PLUGIN_RAW_BASE}/${relPath}/.codex-plugin/plugin.json`,
        4000
      )) as Record<string, unknown> | null;

      const iface = (pluginJson?.interface as Record<string, unknown> | undefined) ?? {};
      const author = (pluginJson?.author as { name?: string; url?: string } | undefined) ?? {};
      const displayName =
        cleanText(iface.displayName) ||
        slug
          .split(/[-_]+/)
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
          .join(" ");
      const shortDescription =
        cleanText(iface.shortDescription) ||
        cleanText(pluginJson?.description) ||
        `${displayName} 官方 MCP 服务`;
      const longDescription =
        cleanText(iface.longDescription) || cleanText(pluginJson?.description) || undefined;
      const homepageUrl = httpUrl(pluginJson?.homepage) || httpUrl(author.url) || undefined;
      const brandColor = /^#[0-9a-f]{3,8}$/i.test(cleanText(iface.brandColor))
        ? cleanText(iface.brandColor)
        : undefined;
      const category = mapOfficialCategory(
        cleanText(entry.category) || cleanText(iface.category),
        slug,
        shortDescription
      );
      const developer = cleanText(iface.developerName) || cleanText(author.name) || displayName;
      const defaultPrompts = Array.isArray(iface.defaultPrompt)
        ? iface.defaultPrompt
            .map((p) => cleanText(p))
            .filter(Boolean)
            .slice(0, 3)
        : undefined;
      const rawLogo = cleanText(iface.logo);
      const logoUrl = rawLogo
        ? isSafeRemoteOrDataIcon(rawLogo)
          ? rawLogo
          : !rawLogo.includes("..")
            ? `${OPENAI_OFFICIAL_PLUGIN_RAW_BASE}/${relPath}/${rawLogo.replace(/^\.\//, "")}`
            : undefined
        : undefined;

      slugs.add(slug.toLowerCase());
      const d1 = homepageUrl ? normalizeApexDomain(homepageUrl) : null;
      if (d1) domains.add(d1);
      const d2 = installSpec.kind === "mcp_http" ? normalizeApexDomain(installSpec.url) : null;
      if (d2) domains.add(d2);

      return {
        id: `official:${slug}`,
        name: slug,
        displayName,
        shortDescription,
        longDescription,
        version: cleanText(pluginJson?.version) || undefined,
        developer,
        category,
        sourceId: "mcp-registry",
        sourceName: VELOOM_CATALOG_SOURCE_NAME,
        sourceKind: "mcp_registry",
        engineScope: "all",
        capabilities: ["mcp"],
        capabilityLabels: [installSpec.kind === "mcp_http" ? "Remote MCP" : "Local MCP (stdio)"],
        installed: false,
        logoUrl,
        brandColor,
        homepageUrl,
        defaultPrompts: defaultPrompts?.length ? defaultPrompts : undefined,
        installSpec:
          installSpec.kind === "mcp_http"
            ? { ...installSpec, serverName: displayName }
            : installSpec.kind === "mcp_stdio"
              ? { ...installSpec, serverName: displayName }
              : installSpec,
      };
    }
  );

  return resolved.filter((item): item is MarketplacePluginItem => item !== null);
}

export async function loadOfficialBenchmarkSnapshot(params: {
  configDir: string;
  fetchImpl: typeof fetch;
  forceRefresh?: boolean;
}): Promise<OfficialBenchmarkSnapshot> {
  const cachePath = join(params.configDir, "official-benchmark-cache.json");
  const cached = await readJsonSafe<OfficialBenchmarkSnapshot>(cachePath);
  const now = Date.now();
  const cacheValid =
    !params.forceRefresh &&
    cached &&
    cached.version === BENCHMARK_CACHE_VERSION &&
    Number.isFinite(Date.parse(cached.fetchedAt)) &&
    now - Date.parse(cached.fetchedAt) < BENCHMARK_CACHE_TTL_MS &&
    Array.isArray(cached.openaiMcpItems) &&
    Array.isArray(cached.benchmarkDomains);

  if (cacheValid) return cached;

  const [openaiRaw, claudeRaw] = await Promise.all([
    fetchJsonWithTimeout(params.fetchImpl, OPENAI_OFFICIAL_MARKETPLACE_URL, 8000),
    fetchJsonWithTimeout(params.fetchImpl, CLAUDE_OFFICIAL_MARKETPLACE_URL, 8000),
  ]);

  const hasValidOpenAi = Boolean(
    openaiRaw && typeof openaiRaw === "object" && Array.isArray((openaiRaw as { plugins?: unknown }).plugins)
  );
  const hasValidClaude = Boolean(
    claudeRaw && typeof claudeRaw === "object" && Array.isArray((claudeRaw as { plugins?: unknown }).plugins)
  );

  if (!hasValidOpenAi && !hasValidClaude) {
    return cached && cached.version === BENCHMARK_CACHE_VERSION ? cached : emptyOfficialBenchmarkSnapshot();
  }

  const domains = new Set<string>();
  const orgs = new Set<string>();
  const slugs = new Set<string>();

  if (hasValidClaude) {
    collectClaudeBenchmarkSignals(claudeRaw, domains, orgs, slugs);
  }
  const openaiMcpItems = hasValidOpenAi
    ? await fetchOpenAiOfficialOpenMcps(openaiRaw, params.fetchImpl, domains, slugs)
    : [];

  const snapshot: OfficialBenchmarkSnapshot = {
    version: BENCHMARK_CACHE_VERSION,
    fetchedAt: new Date().toISOString(),
    openaiMcpItems,
    benchmarkDomains: [...domains].sort(),
    benchmarkGithubOrgs: [...orgs].sort(),
    benchmarkSlugs: [...slugs].sort(),
  };

  await writeStateJson(cachePath, snapshot).catch(() => {});
  return snapshot;
}

export function passesCuratedAdmissionGate(params: {
  rawName: string;
  displayName?: string;
  shortDescription?: string;
  githubStars?: number;
  isOfficialOrg?: boolean;
  benchmarkAligned?: boolean;
  isCuratedKnown?: boolean;
}): boolean {
  if (/\bunofficial\b/i.test(`${params.displayName ?? ""} ${params.shortDescription ?? ""}`)) {
    return false;
  }
  // Always admit curated first-party official services (so live GitHub stars merge into the curated card).
  if (params.isCuratedKnown) return true;
  // Synthetic or non-GitHub rows without GitHub star telemetry pass through (keeps unit fixtures & custom registries intact).
  if (typeof params.githubStars !== "number") return true;
  // 1) Official partner aligned with Claude / OpenAI official catalogs (must be published by a verified org).
  if (params.benchmarkAligned && params.isOfficialOrg) return true;
  // 2) Verified organization server with meaningful community adoption (>= 100 stars).
  if (params.isOfficialOrg && params.githubStars >= CURATED_MIN_ORG_STARS) return true;
  // 3) Breakout open-source flagship (>= 5,000 stars even under an individual maintainer handle).
  if (params.githubStars >= CURATED_BREAKOUT_STARS) return true;
  return false;
}

export function isOfficialBenchmarkMatch(
  item: {
    name: string;
    displayName?: string;
    shortDescription?: string;
    homepageUrl?: string;
    remoteUrl?: string;
    repoUrl?: string;
    isOfficialOrg?: boolean;
  },
  snapshot: OfficialBenchmarkSnapshot | undefined
): boolean {
  if (!snapshot) return false;
  if (/\bunofficial\b/i.test(`${item.displayName ?? ""} ${item.shortDescription ?? ""}`)) {
    return false;
  }
  if (
    !snapshot.benchmarkDomains.length &&
    !snapshot.benchmarkGithubOrgs.length &&
    !snapshot.benchmarkSlugs.length
  ) {
    return false;
  }

  const domainSet = new Set(snapshot.benchmarkDomains);
  for (const url of [item.homepageUrl, item.remoteUrl]) {
    const domain = url ? normalizeApexDomain(url) : null;
    if (domain && domainSet.has(domain)) return true;
  }

  const repoSlug = extractGithubRepoSlug(item.repoUrl || item.homepageUrl);
  const org = repoSlug ? repoSlug.split("/")[0] : null;
  if (org && snapshot.benchmarkGithubOrgs.includes(org)) return true;

  // Match partner slug ONLY when published by a verified GitHub organization or vendor reverse-DNS domain
  const isTrustedPublisher =
    item.isOfficialOrg === true || /^(?:com|dev|ai|io\.modelcontextprotocol)\./i.test(item.name);
  if (isTrustedPublisher) {
    const shortSlug = (item.name.split("/").pop() ?? item.name)
      .toLowerCase()
      .replace(/^(?:mcp[-_]|server[-_])+/i, "")
      .replace(/(?:[-_]mcp|[-_]server)+$/i, "");
    if (shortSlug && snapshot.benchmarkSlugs.includes(shortSlug)) return true;
    if (org && snapshot.benchmarkSlugs.includes(org)) return true;
  }
  return false;
}
