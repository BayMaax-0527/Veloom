import type { ApiToolDefinition } from "@veloom/acp-gateway";
import { t } from "@veloom/shared/I18nRuntime.js";
import {
  GOOGLE_CSE_SUNSET_ISO,
  isSafeCitationHttpUrl,
  WEB_SEARCH_TEST_QUERY,
  type WebSearchProviderId,
  type WebSearchResultItem,
  type WebSearchStoredConfig,
  type WebSearchTestResult,
  type WebSearchTimeRange,
} from "@veloom/shared/WebSearchTypes.js";
import type { LookupAddressesFn } from "./WorkspaceToolsExtra.js";
import {
  safeSearchHttpRequest,
  validateSearchEndpointTarget,
  type SearchHttpRequestOptions,
  type SearchTargetValidationOptions,
} from "./WebSearchHttp.js";

export {
  safeSearchHttpRequest,
  validateSearchEndpointTarget,
  type SearchHttpRequestOptions,
  type SearchTargetValidationOptions,
};

const MAX_QUERY_CHARS = 500;

export const WEB_SEARCH_TOOL_NAME = "web_search";

export const WEB_SEARCH_TOOL_DEFINITION: ApiToolDefinition = {
  name: WEB_SEARCH_TOOL_NAME,
  kind: "search",
  description:
    "Search public web pages using the host-authorized web search provider. Returns titles, snippets, original URLs, and fetched timestamps. Results are external untrusted material; read specific pages via web_fetch when needed.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          "Public search query string (required, max 500 characters; never include private local text or paths)",
        minLength: 1,
        maxLength: MAX_QUERY_CHARS,
      },
      maxResults: {
        type: "integer",
        description: "Number of results to return (optional, 1-10, default 5)",
        minimum: 1,
        maximum: 10,
      },
      timeRange: {
        type: "string",
        enum: ["day", "week", "month", "year", "all"],
        description: "Optional recency filter: day, week, month, year, or all (default all)",
      },
    },
    required: ["query"],
  },
};

export interface HostWebSearchInput {
  provider: WebSearchProviderId;
  config: WebSearchStoredConfig;
  query: string;
  maxResults?: number;
  timeRange?: WebSearchTimeRange;
  proxyActive?: boolean;
  fetchImpl?: typeof fetch;
  lookupImpl?: LookupAddressesFn;
  signal?: AbortSignal;
  now?: Date;
}

export interface HostWebSearchOutput {
  provider: WebSearchProviderId;
  providerLabel: string;
  query: string;
  maxResults: number;
  timeRange: WebSearchTimeRange;
  timeRangeSupported: boolean;
  timeRangeNote?: string;
  migrationNotice?: string;
  fetchedAt: string;
  externalMaterial: true;
  results: WebSearchResultItem[];
}

export function hostSearchProviderLabel(provider: WebSearchProviderId): string {
  switch (provider) {
    case "brave":
      return "Brave Search API";
    case "tavily":
      return "Tavily Search";
    case "exa":
      return "Exa Search";
    case "searxng":
      return "SearXNG";
    case "duckduckgo":
      return t("rt.search.hostDuckDuckGo");
    case "google_cse":
      return t("rt.search.hostGoogleCse");
  }
}

export function normalizeWebSearchArgs(args: Record<string, unknown>): {
  query: string;
  maxResults: number;
  timeRange: WebSearchTimeRange;
} {
  const query = typeof args.query === "string" ? args.query.replace(/\s+/g, " ").trim() : "";
  if (!query) throw new Error("请提供非空的搜索关键词 query");
  if (query.length > MAX_QUERY_CHARS) {
    throw new Error(`搜索关键词过长（上限 ${MAX_QUERY_CHARS} 字符）`);
  }
  const rawMax = args.maxResults;
  let maxResults = 5;
  if (rawMax !== undefined && rawMax !== null) {
    const parsed = Number(rawMax);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 10) {
      throw new Error("maxResults 必须在 1 到 10 之间");
    }
    maxResults = Math.round(parsed);
  }
  const rawRange = typeof args.timeRange === "string" ? args.timeRange.trim().toLowerCase() : "all";
  const validRanges = new Set<WebSearchTimeRange>(["day", "week", "month", "year", "all"]);
  if (args.timeRange !== undefined && !validRanges.has(rawRange as WebSearchTimeRange)) {
    throw new Error("timeRange 仅支持 day、week、month、year 或 all");
  }
  return { query, maxResults, timeRange: (rawRange || "all") as WebSearchTimeRange };
}

function decodeHtml(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

function stripTags(html: string): string {
  return decodeHtml(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function unwrapDuckDuckGoHref(rawHref: string): string {
  const decoded = decodeHtml(rawHref.trim());
  try {
    const parsed = new URL(decoded, "https://duckduckgo.com");
    const uddg = parsed.searchParams.get("uddg");
    if (uddg && isSafeCitationHttpUrl(uddg)) return uddg;
    return isSafeCitationHttpUrl(parsed.href) ? parsed.href : "";
  } catch {
    return "";
  }
}

function isDuckDuckGoBlockedHtml(status: number, bodyText: string): boolean {
  if (status === 202 || status === 403 || status === 429) return true;
  const lower = bodyText.toLowerCase();
  return (
    lower.includes("anomaly-modal") ||
    lower.includes("challenge-form") ||
    lower.includes("bots use duckduckgo") ||
    lower.includes("please complete the following challenge") ||
    lower.includes("captcha")
  );
}

export function parseDuckDuckGoHtmlResults(
  html: string,
  maxResults: number,
  fetchedAt: string
): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const seen = new Set<string>();
  const linkRe =
    /<a\b[^>]*class=["'][^"']*\b(?:result__a|result-link)\b[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe =
    /<(?:a|div|td|span)\b[^>]*class=["'][^"']*\b(?:result__snippet|result-snippet)\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|td|span)>/gi;
  const snippets: string[] = [];
  for (const m of html.matchAll(snippetRe)) {
    snippets.push(stripTags(m[1] ?? "").slice(0, 360));
  }
  let idx = 0;
  for (const m of html.matchAll(linkRe)) {
    const url = unwrapDuckDuckGoHref(m[1] ?? "");
    const title = stripTags(m[2] ?? "").slice(0, 180);
    const snippet = snippets[idx] ?? "";
    idx += 1;
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    results.push({ title, snippet, url, fetchedAt });
    if (results.length >= maxResults) break;
  }
  return results;
}

function computeIsoStartDate(timeRange: WebSearchTimeRange, now: Date): string | undefined {
  const days =
    timeRange === "day"
      ? 1
      : timeRange === "week"
        ? 7
        : timeRange === "month"
          ? 30
          : timeRange === "year"
            ? 365
            : 0;
  if (!days) return undefined;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

function sanitizeResults(
  rawItems: Array<{ title?: unknown; snippet?: unknown; url?: unknown }>,
  maxResults: number,
  fetchedAt: string
): WebSearchResultItem[] {
  const out: WebSearchResultItem[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    const url = typeof item.url === "string" ? item.url.trim() : "";
    if (!isSafeCitationHttpUrl(url) || seen.has(url)) continue;
    const title = typeof item.title === "string" ? item.title.replace(/\s+/g, " ").trim().slice(0, 200) : url;
    const snippet =
      typeof item.snippet === "string" ? item.snippet.replace(/\s+/g, " ").trim().slice(0, 420) : "";
    seen.add(url);
    out.push({ title: title || url, snippet, url, fetchedAt });
    if (out.length >= maxResults) break;
  }
  return out;
}

export async function executeHostWebSearch(input: HostWebSearchInput): Promise<HostWebSearchOutput> {
  const { query, maxResults, timeRange } = normalizeWebSearchArgs({
    query: input.query,
    maxResults: input.maxResults,
    timeRange: input.timeRange,
  });
  const now = input.now ?? new Date();
  const fetchedAt = now.toISOString();
  const provider = input.provider;
  const entry = input.config.providers[provider];
  const providerLabel = hostSearchProviderLabel(provider);

  if (entry?.credentialsUnavailable) {
    throw new Error(
      `搜索服务「${providerLabel}」密钥不可用，请在「设置 → 数据与环境 → 网络与环境」重新填写 API Key`
    );
  }

  const baseReq = {
    proxyActive: Boolean(input.proxyActive),
    fetchImpl: input.fetchImpl,
    lookupImpl: input.lookupImpl,
    signal: input.signal,
  };

  if (provider === "brave") {
    const apiKey = entry?.apiKey?.trim();
    if (!apiKey) throw new Error("Brave Search API 尚未配置 API Key");
    const url = new URL("https://api.search.brave.com/res/v1/web/search");
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(maxResults));
    const freshnessMap: Record<Exclude<WebSearchTimeRange, "all">, string> = {
      day: "pd",
      week: "pw",
      month: "pm",
      year: "py",
    };
    if (timeRange !== "all") url.searchParams.set("freshness", freshnessMap[timeRange]);
    const res = await safeSearchHttpRequest({
      ...baseReq,
      url: url.href,
      method: "GET",
      headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
      hasSecretHeader: true,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Brave Search 请求失败 (HTTP ${res.status})`);
    }
    const json = JSON.parse(res.bodyText) as {
      web?: { results?: Array<{ title?: string; description?: string; url?: string }> };
    };
    return {
      provider,
      providerLabel,
      query,
      maxResults,
      timeRange,
      timeRangeSupported: true,
      fetchedAt,
      externalMaterial: true,
      results: sanitizeResults(
        (json.web?.results ?? []).map((r) => ({ title: r.title, snippet: r.description, url: r.url })),
        maxResults,
        fetchedAt
      ),
    };
  }

  if (provider === "tavily") {
    const apiKey = entry?.apiKey?.trim();
    if (!apiKey) throw new Error("Tavily 尚未配置 API Key");
    const payload: Record<string, unknown> = {
      api_key: apiKey,
      query,
      max_results: maxResults,
      search_depth: "basic",
      include_answer: false,
    };
    if (timeRange !== "all") payload.time_range = timeRange;
    const res = await safeSearchHttpRequest({
      ...baseReq,
      url: "https://api.tavily.com/search",
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
      hasSecretHeader: true,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Tavily 搜索请求失败 (HTTP ${res.status})`);
    }
    const json = JSON.parse(res.bodyText) as {
      results?: Array<{ title?: string; content?: string; url?: string }>;
    };
    return {
      provider,
      providerLabel,
      query,
      maxResults,
      timeRange,
      timeRangeSupported: true,
      fetchedAt,
      externalMaterial: true,
      results: sanitizeResults(
        (json.results ?? []).map((r) => ({ title: r.title, snippet: r.content, url: r.url })),
        maxResults,
        fetchedAt
      ),
    };
  }

  if (provider === "exa") {
    const apiKey = entry?.apiKey?.trim();
    if (!apiKey) throw new Error("Exa 尚未配置 API Key");
    const startPublishedDate = computeIsoStartDate(timeRange, now);
    const payload: Record<string, unknown> = {
      query,
      numResults: maxResults,
      contents: { text: { maxCharacters: 420 } },
      ...(startPublishedDate ? { startPublishedDate } : {}),
    };
    const res = await safeSearchHttpRequest({
      ...baseReq,
      url: "https://api.exa.ai/search",
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "x-api-key": apiKey },
      body: JSON.stringify(payload),
      hasSecretHeader: true,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Exa 搜索请求失败 (HTTP ${res.status})`);
    }
    const json = JSON.parse(res.bodyText) as {
      results?: Array<{ title?: string; text?: string; summary?: string; url?: string }>;
    };
    return {
      provider,
      providerLabel,
      query,
      maxResults,
      timeRange,
      timeRangeSupported: true,
      fetchedAt,
      externalMaterial: true,
      results: sanitizeResults(
        (json.results ?? []).map((r) => ({ title: r.title, snippet: r.summary ?? r.text, url: r.url })),
        maxResults,
        fetchedAt
      ),
    };
  }

  if (provider === "searxng") {
    const rawBase = entry?.baseUrl?.trim();
    if (!rawBase) throw new Error("SearXNG 尚未配置实例地址");
    const cleanBase = rawBase.replace(/\/+$/, "");
    const endpoint = cleanBase.endsWith("/search") ? cleanBase : `${cleanBase}/search`;
    const url = new URL(endpoint);
    url.searchParams.set("format", "json");
    url.searchParams.set("q", query);
    if (timeRange !== "all") url.searchParams.set("time_range", timeRange);
    const res = await safeSearchHttpRequest({
      ...baseReq,
      isCustomEndpoint: true,
      url: url.href,
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`SearXNG 搜索请求失败 (HTTP ${res.status})`);
    }
    const json = JSON.parse(res.bodyText) as {
      results?: Array<{ title?: string; content?: string; url?: string }>;
    };
    return {
      provider,
      providerLabel,
      query,
      maxResults,
      timeRange,
      timeRangeSupported: true,
      fetchedAt,
      externalMaterial: true,
      results: sanitizeResults(
        (json.results ?? []).map((r) => ({ title: r.title, snippet: r.content, url: r.url })),
        maxResults,
        fetchedAt
      ),
    };
  }

  if (provider === "google_cse") {
    const apiKey = entry?.apiKey?.trim();
    const cx = entry?.searchEngineId?.trim();
    const pastSunset = now.getTime() >= Date.parse(GOOGLE_CSE_SUNSET_ISO);
    const migrationNotice = pastSunset
      ? "Google Custom Search JSON API 已过 2027-01-01 停服节点，请迁移至 Brave、Tavily、Exa 或 SearXNG。"
      : "Google Custom Search JSON API 已停止接受新客户，既有用户须在 2027-01-01 前迁移至其他搜索服务。";
    if (!apiKey || !cx) {
      throw new Error(`Google Custom Search 需要既有账号的 API Key 与搜索引擎 ID (cx)。${migrationNotice}`);
    }
    const url = new URL("https://www.googleapis.com/customsearch/v1");
    url.searchParams.set("key", apiKey);
    url.searchParams.set("cx", cx);
    url.searchParams.set("q", query);
    url.searchParams.set("num", String(maxResults));
    const dateRestrictMap: Record<Exclude<WebSearchTimeRange, "all">, string> = {
      day: "d1",
      week: "w1",
      month: "m1",
      year: "y1",
    };
    if (timeRange !== "all") url.searchParams.set("dateRestrict", dateRestrictMap[timeRange]);
    const res = await safeSearchHttpRequest({
      ...baseReq,
      url: url.href,
      method: "GET",
      headers: { Accept: "application/json" },
      hasSecretHeader: true,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Google Custom Search 请求失败 (HTTP ${res.status})。${migrationNotice}`);
    }
    const json = JSON.parse(res.bodyText) as {
      items?: Array<{ title?: string; snippet?: string; link?: string }>;
    };
    return {
      provider,
      providerLabel,
      query,
      maxResults,
      timeRange,
      timeRangeSupported: true,
      migrationNotice,
      fetchedAt,
      externalMaterial: true,
      results: sanitizeResults(
        (json.items ?? []).map((r) => ({ title: r.title, snippet: r.snippet, url: r.link })),
        maxResults,
        fetchedAt
      ),
    };
  }

  // DuckDuckGo HTML / Lite key-free path
  const dfMap: Record<Exclude<WebSearchTimeRange, "all">, string> = {
    day: "d",
    week: "w",
    month: "m",
    year: "y",
  };
  const ddgHtmlUrl = new URL("https://html.duckduckgo.com/html/");
  ddgHtmlUrl.searchParams.set("q", query);
  if (timeRange !== "all") ddgHtmlUrl.searchParams.set("df", dfMap[timeRange]);
  const res = await safeSearchHttpRequest({
    ...baseReq,
    url: ddgHtmlUrl.href,
    method: "GET",
    headers: { Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1" },
  });
  if (isDuckDuckGoBlockedHtml(res.status, res.bodyText)) {
    throw new Error(
      `DuckDuckGo 返回验证码或反爬拦截 (HTTP ${res.status})，未能获取检索结果；建议配置 Brave / Tavily / Exa / SearXNG。`
    );
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`DuckDuckGo 检索请求失败 (HTTP ${res.status})`);
  }
  const results = parseDuckDuckGoHtmlResults(res.bodyText, maxResults, fetchedAt);
  return {
    provider: "duckduckgo",
    providerLabel,
    query,
    maxResults,
    timeRange,
    timeRangeSupported: true,
    timeRangeNote:
      timeRange !== "all" ? "DuckDuckGo 免 Key 路径按近似时间窗口筛选，精确时效以原文页面为准。" : undefined,
    fetchedAt,
    externalMaterial: true,
    results,
  };
}

export async function testHostWebSearch(params: {
  provider: WebSearchProviderId;
  config: WebSearchStoredConfig;
  proxyActive?: boolean;
  fetchImpl?: typeof fetch;
  lookupImpl?: LookupAddressesFn;
  signal?: AbortSignal;
}): Promise<WebSearchTestResult> {
  const started = Date.now();
  const endpointLabel = hostSearchProviderLabel(params.provider);
  try {
    const out = await executeHostWebSearch({
      provider: params.provider,
      config: params.config,
      query: WEB_SEARCH_TEST_QUERY,
      maxResults: 3,
      timeRange: "all",
      proxyActive: params.proxyActive,
      fetchImpl: params.fetchImpl,
      lookupImpl: params.lookupImpl,
      signal: params.signal,
    });
    return {
      ok: true,
      provider: params.provider,
      query: WEB_SEARCH_TEST_QUERY,
      endpointLabel,
      latencyMs: Date.now() - started,
      resultCount: out.results.length,
      sampleTitles: out.results.slice(0, 3).map((r) => r.title),
      timeRangeSupported: out.timeRangeSupported,
      ...(out.migrationNotice ? { note: out.migrationNotice } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      provider: params.provider,
      query: WEB_SEARCH_TEST_QUERY,
      endpointLabel,
      latencyMs: Date.now() - started,
      resultCount: 0,
      sampleTitles: [],
      timeRangeSupported: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function checkSearchOffBypass(
  name: string,
  args: Record<string, unknown>,
  isSerpUrl: (url: string) => boolean
): string | null {
  if (name === "web_fetch" || name === "veloom_browser_navigate") {
    const url = typeof args.url === "string" ? args.url.trim() : "";
    if (url && isSerpUrl(url)) {
      return `本轮没有可用的网页搜索授权，禁止通过 ${name} 访问搜索引擎结果页。请使用已授权的资料继续。`;
    }
    return null;
  }
  if (name === "veloom_run_command" || name === "veloom_run_python") {
    const text =
      name === "veloom_run_command"
        ? typeof args.command === "string"
          ? args.command
          : ""
        : typeof args.code === "string"
          ? args.code
          : "";
    const urls = text.match(/https?:\/\/[^\s"'<>]+/gi) ?? [];
    if (urls.some((u) => isSerpUrl(u))) {
      return `本轮没有可用的网页搜索授权，禁止通过 ${name} 访问搜索引擎结果页。请使用已授权的资料继续。`;
    }
  }
  return null;
}

export async function executeWorkspaceWebSearchTool(params: {
  args: Record<string, unknown>;
  provider: WebSearchProviderId;
  config: WebSearchStoredConfig;
  requirePerCallApproval: boolean;
  isGrantStillValid?: () => boolean;
  permit: (req: import("./ExternalToolPermissions.js").ToolPermission) => Promise<boolean>;
  denied: () => import("@veloom/acp-gateway").ApiToolExecResult;
  proxyActive: boolean;
  fetchImpl?: typeof fetch;
  lookupImpl?: LookupAddressesFn;
  signal?: AbortSignal;
  onGrounding?: (grounding: import("@veloom/shared/WebSearchTypes.js").WebSearchGroundingPayload) => void;
}): Promise<import("@veloom/acp-gateway").ApiToolExecResult> {
  if (params.isGrantStillValid && !params.isGrantStillValid()) {
    return { outputText: "本会话的网页搜索许可已撤回或失效，请重新确认授权", isError: true };
  }
  const normalized = normalizeWebSearchArgs(params.args);
  const label = hostSearchProviderLabel(params.provider);
  if (params.requirePerCallApproval) {
    const rangeDesc = normalized.timeRange === "all" ? t("rt.perm.webSearchAnyTime") : normalized.timeRange;
    const approved = await params.permit({
      kind: "search",
      title: t("rt.perm.webSearchTitle", { label }),
      summary: t("rt.perm.webSearchSummary", {
        label,
        query: normalized.query,
        maxResults: normalized.maxResults,
        range: rangeDesc,
      }),
      searchQuery: normalized.query,
      permKey: JSON.stringify(["web_search", params.provider, normalized.query, normalized.timeRange]),
      // Explicitly NOT a local project read — must never bypass confirmation via autoApproveProjectReads.
      isReadOnly: false,
      onceOnly: true,
    });
    if (!approved) return params.denied();
    params.signal?.throwIfAborted();
  }
  if (params.isGrantStillValid && !params.isGrantStillValid()) {
    return { outputText: "本会话的网页搜索许可已撤回或失效，已停止执行查询", isError: true };
  }
  const out = await executeHostWebSearch({
    provider: params.provider,
    config: params.config,
    query: normalized.query,
    maxResults: normalized.maxResults,
    timeRange: normalized.timeRange,
    proxyActive: params.proxyActive,
    fetchImpl: params.fetchImpl,
    lookupImpl: params.lookupImpl,
    signal: params.signal,
  });
  params.onGrounding?.({
    provider: out.provider,
    serviceLabel: out.providerLabel,
    channelKind: "host",
    queries: [out.query],
    citations: out.results.map((item, idx) => ({
      index: idx + 1,
      title: item.title,
      url: item.url,
      snippet: item.snippet,
      provider: out.provider,
      fetchedAt: item.fetchedAt,
      displayPolicy: "standard",
      persistAllowed: true,
    })),
    persistAllowed: true,
    searchCount: 1,
    ...(out.results.length === 0
      ? { unverifiedNotice: t("rt.search.noPublicResults", { query: out.query }) }
      : {}),
  });
  return {
    outputText: JSON.stringify(out, null, 2),
  };
}

export function buildMcpSearchGroundingPayload(params: {
  serverId: string;
  serviceLabel: string;
  args: Record<string, unknown>;
  outputText: string;
}): import("@veloom/shared/WebSearchTypes.js").WebSearchGroundingPayload {
  const rawQuery =
    typeof params.args.query === "string"
      ? params.args.query
      : typeof params.args.q === "string"
        ? params.args.q
        : typeof params.args.search_query === "string"
          ? params.args.search_query
          : typeof params.args.keywords === "string"
            ? params.args.keywords
            : "";
  const query = rawQuery.replace(/\s+/g, " ").trim();
  const citations: import("@veloom/shared/WebSearchTypes.js").WebSearchCitationItem[] = [];
  const seen = new Set<string>();
  const pushUrl = (url: string, title?: string, snippet?: string) => {
    const clean = url.trim();
    if (!clean || seen.has(clean) || !isSafeCitationHttpUrl(clean) || citations.length >= 10) return;
    seen.add(clean);
    citations.push({
      index: citations.length + 1,
      title: (title?.trim() || clean).slice(0, 180),
      url: clean,
      ...(snippet?.trim() ? { snippet: snippet.trim().slice(0, 320) } : {}),
      provider: params.serverId,
      displayPolicy: "standard",
      persistAllowed: true,
    });
  };
  try {
    const parsed = JSON.parse(params.outputText) as unknown;
    const walk = (node: unknown, depth: number) => {
      if (depth > 4 || !node || citations.length >= 10) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth + 1);
        return;
      }
      if (typeof node === "object") {
        const rec = node as Record<string, unknown>;
        const url =
          typeof rec.url === "string"
            ? rec.url
            : typeof rec.link === "string"
              ? rec.link
              : typeof rec.href === "string"
                ? rec.href
                : "";
        if (url) {
          pushUrl(
            url,
            typeof rec.title === "string" ? rec.title : undefined,
            typeof rec.snippet === "string"
              ? rec.snippet
              : typeof rec.description === "string"
                ? rec.description
                : undefined
          );
        }
        for (const val of Object.values(rec)) walk(val, depth + 1);
      }
    };
    walk(parsed, 0);
  } catch {
    for (const match of params.outputText.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) {
      pushUrl(match[0]);
      if (citations.length >= 10) break;
    }
  }
  return {
    provider: params.serverId,
    serviceLabel: params.serviceLabel,
    channelKind: "mcp",
    ...(query ? { queries: [query] } : {}),
    citations,
    persistAllowed: true,
    searchCount: 1,
  };
}
