import { isBlockedApiProfile, isBlockedModelId } from "@veloom/shared/BlockedProviders.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import type { ApiProtocol, ApiProviderProfile } from "@veloom/shared/CoreTypes.js";
import {
  isSafeCitationHttpUrl,
  type WebSearchCitationItem,
  type WebSearchGroundingPayload,
  type WebSearchSuggestionChip,
} from "@veloom/shared/WebSearchTypes.js";

export type NativeSearchWireMode =
  | "openai_responses_web_search"
  | "openai_chat_web_search_options"
  | "gemini_google_search"
  | "perplexity_sonar"
  | "perplexity_agent"
  | "none";

export interface NativeSearchCapabilityInfo {
  supported: boolean;
  available: boolean;
  mode: NativeSearchWireMode;
  providerKey: string;
  label: string;
  costNote: string;
  forcedByModel: boolean;
  canDisableSearch: boolean;
  supportsMixedFunctionTools: boolean;
  requiresDisplayCompliance: boolean;
  tosComplianceNote?: string;
  unavailableReason?: string;
}

export interface ApiNativeSearchTurnOptions {
  enabled: boolean;
  /** Explicitly disable search on models that default search on (e.g. Perplexity Sonar or connectivity tests). */
  forceDisable?: boolean;
  /** Whether the active UI/host can satisfy provider-specific display rules (required for Gemini Grounding). */
  displayCompliant?: boolean;
  /** Whether user/policy explicitly approved persisting provider grounding metadata (default false for Gemini ToS). */
  allowGroundingPersistence?: boolean;
  /** Whether user explicitly allowed a single controlled fallback on confirmed 400 capability incompatibility. */
  allowFallback?: boolean;
  /** Optional fallback callback invoked at most once when native search fails with confirmed 400 incompatibility before any output. */
  onCapabilityFallback?: (reason: string) => Promise<{
    tools?: import("./ApiClientStream.js").ApiToolDefinition[];
    executeTool?: (
      name: string,
      args: Record<string, unknown>
    ) => Promise<import("./ApiClientStream.js").ApiToolExecResult>;
    fallbackLabel: string;
    fallbackProvider?: string;
    fallbackChannelKind?: "host" | "mcp";
  } | null>;
}

interface CapabilityCacheRecord {
  unsupported: boolean;
  reason: string;
  recordedAt: number;
}

const CAPABILITY_CACHE_TTL_MS = 30 * 60 * 1000;
const capabilityCache = new Map<string, CapabilityCacheRecord>();

export function buildNativeSearchCapabilityKey(params: {
  protocol: ApiProtocol;
  baseUrl: string;
  modelId: string;
  toolNames?: readonly string[];
}): string {
  const endpoint = (params.baseUrl ?? "").trim().toLowerCase().replace(/\/+$/, "");
  const model = (params.modelId ?? "").trim().toLowerCase();
  const toolSig = params.toolNames?.length ? Array.from(new Set(params.toolNames)).sort().join(",") : "none";
  return `${params.protocol}|${endpoint}|${model}|${toolSig}`;
}

export function getCachedNativeSearchIncompatibility(key: string): CapabilityCacheRecord | null {
  const rec = capabilityCache.get(key);
  if (!rec) return null;
  if (Date.now() - rec.recordedAt > CAPABILITY_CACHE_TTL_MS) {
    capabilityCache.delete(key);
    return null;
  }
  return rec;
}

export function recordNativeSearchIncompatibility(key: string, reason: string): void {
  capabilityCache.set(key, {
    unsupported: true,
    reason,
    recordedAt: Date.now(),
  });
}

export function clearNativeSearchCapabilityCache(): void {
  capabilityCache.clear();
}

function parseHostname(baseUrl: string): { host: string; pathname: string } {
  try {
    const u = new URL((baseUrl ?? "").trim());
    return { host: u.hostname.toLowerCase(), pathname: u.pathname.toLowerCase() };
  } catch {
    return { host: "", pathname: "" };
  }
}

export function inspectNativeSearchCapability(params: {
  profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "name" | "headers">;
  modelId: string;
  toolNames?: readonly string[];
  displayCompliant?: boolean;
}): NativeSearchCapabilityInfo {
  const model = (params.modelId ?? "").trim();
  const lowerModel = model.toLowerCase();
  if (
    !model ||
    isBlockedModelId(model) ||
    isBlockedApiProfile({
      protocol: params.profile.protocol,
      baseUrl: params.profile.baseUrl,
      headers: params.profile.headers,
    })
  ) {
    return {
      supported: false,
      available: false,
      mode: "none",
      providerKey: "blocked",
      label: t("rt.search.unavailable"),
      costNote: "",
      forcedByModel: false,
      canDisableSearch: true,
      supportsMixedFunctionTools: false,
      requiresDisplayCompliance: false,
      unavailableReason: "所选模型或协议不可用",
    };
  }

  const cacheKey = buildNativeSearchCapabilityKey({
    protocol: params.profile.protocol,
    baseUrl: params.profile.baseUrl,
    modelId: model,
    toolNames: params.toolNames,
  });
  const wildcardCacheKey = buildNativeSearchCapabilityKey({
    protocol: params.profile.protocol,
    baseUrl: params.profile.baseUrl,
    modelId: model,
  });
  const cachedFail =
    getCachedNativeSearchIncompatibility(cacheKey) ?? getCachedNativeSearchIncompatibility(wildcardCacheKey);
  const { host, pathname } = parseHostname(params.profile.baseUrl);

  // 1. Gemini protocol (Google Search Grounding)
  if (params.profile.protocol === "gemini") {
    const supportsGeminiSearch = /^gemini-(?:1\.5|2\.|3\.|[4-9][.-])/i.test(lowerModel);
    if (!supportsGeminiSearch) {
      return {
        supported: false,
        available: false,
        mode: "none",
        providerKey: "gemini",
        label: t("rt.search.geminiLabel"),
        costNote: "由 Google 按 grounding 计费",
        forcedByModel: false,
        canDisableSearch: true,
        supportsMixedFunctionTools: false,
        requiresDisplayCompliance: true,
        unavailableReason: `模型「${model}」不支持 Gemini googleSearch 原生检索`,
      };
    }
    const displayOk = params.displayCompliant !== false;
    const tosNote =
      "遵循 Gemini 服务条款：搜索建议需合规展示，未核准的检索依据仅限当前会话展示，不写入持久索引、脉络、备份或自动导出。";
    if (!displayOk) {
      return {
        supported: true,
        available: false,
        mode: "gemini_google_search",
        providerKey: "gemini",
        label: "Gemini 原生搜索（Google Search）",
        costNote: "由 Google 按检索配额/单次请求计费，厂商自主生成查询词",
        forcedByModel: false,
        canDisableSearch: true,
        supportsMixedFunctionTools: /^gemini-(?:2\.|3\.|[4-9][.-])/i.test(lowerModel),
        requiresDisplayCompliance: true,
        tosComplianceNote: tosNote,
        unavailableReason: "当前运行场景无法满足 Gemini 搜索建议展示条件，已按服务条款停用该通道",
      };
    }
    return {
      supported: true,
      available: !cachedFail,
      mode: "gemini_google_search",
      providerKey: "gemini",
      label: t("rt.search.geminiGoogleLabel"),
      costNote: "由 Google 按检索配额/单次请求计费，厂商自主生成查询词",
      forcedByModel: false,
      canDisableSearch: true,
      supportsMixedFunctionTools: /^gemini-(?:2\.|3\.|[4-9][.-])/i.test(lowerModel),
      requiresDisplayCompliance: true,
      tosComplianceNote: tosNote,
      ...(cachedFail ? { unavailableReason: cachedFail.reason } : {}),
    };
  }

  // 2. Perplexity official endpoint & Sonar models on compatible endpoints
  const isPerplexityHost = host === "api.perplexity.ai" || host.endsWith(".perplexity.ai");
  const isSonarModel = /(?:^|\/)sonar(?:-|$)/i.test(lowerModel);
  if (isPerplexityHost || isSonarModel) {
    const isAgent = isPerplexityHost && pathname.includes("/agent");
    if (isAgent) {
      return {
        supported: false,
        available: false,
        mode: "none",
        providerKey: "perplexity",
        label: t("rt.search.perplexityAgentLabel"),
        costNote: "由 Perplexity 按检索与请求档位计费",
        forcedByModel: true,
        canDisableSearch: false,
        supportsMixedFunctionTools: false,
        requiresDisplayCompliance: false,
        unavailableReason:
          "暂不支持 Perplexity Agent 专属端点（/agent），请改用标准 Sonar 端点或宿主/MCP 搜索",
      };
    }
    const canDisable = isPerplexityHost;
    return {
      supported: true,
      available: !cachedFail,
      mode: "perplexity_sonar",
      providerKey: "perplexity",
      label: t("rt.search.perplexitySonarLabel"),
      costNote: "由 Perplexity 按检索与请求档位计费，厂商自主生成查询词",
      forcedByModel: !canDisable,
      canDisableSearch: canDisable,
      supportsMixedFunctionTools: false,
      requiresDisplayCompliance: false,
      ...(cachedFail ? { unavailableReason: cachedFail.reason } : {}),
    };
  }

  // 3. OpenAI Search-Preview Chat Completions models (forced search)
  const isOpenAiHost = host === "api.openai.com" || host.endsWith(".openai.com");
  const isSearchPreviewModel = /gpt-4o(?:-[a-z0-9]+)?-search-preview/i.test(lowerModel);
  if (isSearchPreviewModel) {
    return {
      supported: true,
      available: !cachedFail,
      mode: "openai_chat_web_search_options",
      providerKey: "openai",
      label: t("rt.search.openaiChatLabel"),
      costNote: "由 OpenAI 按 search_context_size 计收工具费，厂商自主生成查询词",
      forcedByModel: true,
      canDisableSearch: false,
      supportsMixedFunctionTools: false,
      requiresDisplayCompliance: false,
      ...(cachedFail ? { unavailableReason: cachedFail.reason } : {}),
    };
  }

  // 4. OpenAI Responses API web_search models
  const isOpenAiResponsesCapable =
    isOpenAiHost && /^(?:gpt-4o|gpt-4\.1|gpt-5|gpt-6|o3|o4-mini)/i.test(lowerModel);
  if (isOpenAiResponsesCapable) {
    return {
      supported: true,
      available: !cachedFail,
      mode: "openai_responses_web_search",
      providerKey: "openai",
      label: t("rt.search.openaiResponsesLabel"),
      costNote: "由 OpenAI 按每次 web_search 工具调用与 token 用量计费，厂商自主生成查询词",
      forcedByModel: false,
      canDisableSearch: true,
      supportsMixedFunctionTools: true,
      requiresDisplayCompliance: false,
      ...(cachedFail ? { unavailableReason: cachedFail.reason } : {}),
    };
  }

  return {
    supported: false,
    available: false,
    mode: "none",
    providerKey: host || "openai-compatible",
    label: t("rt.search.noNativeProtocol"),
    costNote: "",
    forcedByModel: false,
    canDisableSearch: true,
    supportsMixedFunctionTools: true,
    requiresDisplayCompliance: false,
    unavailableReason:
      "当前直连模型或兼容端点未声明受支持的原生搜索协议，可使用已连接搜索 MCP 或宿主搜索服务",
  };
}

export function decorateOpenAiChatRequestForSearch(
  body: Record<string, unknown>,
  capability: NativeSearchCapabilityInfo,
  nativeSearch?: ApiNativeSearchTurnOptions
): void {
  const enabled = Boolean(nativeSearch?.enabled && !nativeSearch.forceDisable);
  if (capability.mode === "perplexity_sonar") {
    if (enabled) {
      delete body.disable_search;
      body.return_citations = true;
    } else {
      if (capability.canDisableSearch) {
        body.disable_search = true;
      } else {
        delete body.disable_search;
      }
      delete body.return_citations;
    }
    return;
  }
  if (enabled && capability.mode === "openai_chat_web_search_options") {
    body.web_search_options = { search_context_size: "medium" };
    return;
  }
  delete body.web_search_options;
}

export function decorateGeminiRequestForSearch(
  body: Record<string, unknown>,
  capability: NativeSearchCapabilityInfo,
  nativeSearch?: ApiNativeSearchTurnOptions
): void {
  const enabled = Boolean(
    nativeSearch?.enabled &&
      !nativeSearch.forceDisable &&
      capability.mode === "gemini_google_search" &&
      capability.available
  );
  if (!enabled) return;
  const existingTools = Array.isArray(body.tools) ? [...(body.tools as Record<string, unknown>[])] : [];
  existingTools.push({ googleSearch: {} });
  body.tools = existingTools;
}

export function extractOpenAiChatGrounding(params: {
  annotations?: unknown[];
  citations?: unknown[];
  searchResults?: unknown[];
  providerKey: string;
  serviceLabel: string;
  usageCost?: { total_cost?: number; request_cost?: number; search_queries?: number } | null;
}): WebSearchGroundingPayload | null {
  const items: WebSearchCitationItem[] = [];
  const seen = new Set<string>();
  const addItem = (item: Omit<WebSearchCitationItem, "index">) => {
    if (!isSafeCitationHttpUrl(item.url)) return;
    const key = `${item.url}|${item.startOffset ?? ""}|${item.endOffset ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ ...item, index: items.length + 1 });
  };

  for (const raw of params.annotations ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const citationObj =
      rec.type === "url_citation" && rec.url_citation && typeof rec.url_citation === "object"
        ? (rec.url_citation as Record<string, unknown>)
        : rec.type === "url_citation"
          ? rec
          : null;
    if (!citationObj) continue;
    const url = typeof citationObj.url === "string" ? citationObj.url.trim() : "";
    const title =
      typeof citationObj.title === "string" && citationObj.title.trim() ? citationObj.title.trim() : url;
    const startOffset =
      typeof citationObj.start_index === "number" && Number.isInteger(citationObj.start_index)
        ? citationObj.start_index
        : undefined;
    const endOffset =
      typeof citationObj.end_index === "number" && Number.isInteger(citationObj.end_index)
        ? citationObj.end_index
        : undefined;
    addItem({
      title,
      url,
      provider: params.providerKey,
      startOffset,
      endOffset,
      displayPolicy: "standard",
      persistAllowed: true,
    });
  }

  for (const raw of params.searchResults ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    const title = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : url;
    const snippet = typeof rec.snippet === "string" ? rec.snippet.trim() : undefined;
    addItem({
      title,
      url,
      snippet,
      provider: params.providerKey,
      displayPolicy: "standard",
      persistAllowed: true,
    });
  }

  for (const raw of params.citations ?? []) {
    if (typeof raw !== "string") continue;
    addItem({
      title: raw.trim(),
      url: raw.trim(),
      provider: params.providerKey,
      displayPolicy: "standard",
      persistAllowed: true,
    });
  }

  if (items.length === 0) return null;
  const searchCount = Math.max(
    1,
    typeof params.usageCost?.search_queries === "number" && params.usageCost.search_queries > 0
      ? Math.round(params.usageCost.search_queries)
      : 1
  );
  const costAmount =
    typeof params.usageCost?.total_cost === "number" && Number.isFinite(params.usageCost.total_cost)
      ? params.usageCost.total_cost
      : typeof params.usageCost?.request_cost === "number" && Number.isFinite(params.usageCost.request_cost)
        ? params.usageCost.request_cost
        : null;
  return {
    provider: params.providerKey,
    serviceLabel: params.serviceLabel,
    channelKind: "native",
    citations: items,
    persistAllowed: true,
    searchCount,
    costAmount,
    costCurrency: costAmount !== null ? "USD" : null,
  };
}

function parseGeminiSuggestionChips(renderedHtml: string): WebSearchSuggestionChip[] {
  const chips: WebSearchSuggestionChip[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of renderedHtml.matchAll(anchorRe)) {
    const rawHref = (match[1] ?? "").replaceAll("&amp;", "&").trim();
    const label = (match[2] ?? "")
      .replace(/<[^>]+>/g, " ")
      .replaceAll("&amp;", "&")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replace(/\s+/g, " ")
      .trim();
    if (!rawHref || !label || !isSafeCitationHttpUrl(rawHref)) continue;
    try {
      const parsed = new URL(rawHref);
      const host = parsed.hostname.toLowerCase();
      if (
        host !== "www.google.com" &&
        host !== "google.com" &&
        !host.endsWith(".google.com") &&
        host !== "vertexaisearch.cloud.google.com"
      ) {
        continue;
      }
      if (seen.has(parsed.href)) continue;
      seen.add(parsed.href);
      chips.push({ label: label.slice(0, 120), url: parsed.href });
    } catch {
      continue;
    }
  }
  return chips;
}

export function extractGeminiGrounding(
  groundingMetadata: Record<string, unknown> | undefined,
  allowGroundingPersistence = false
): WebSearchGroundingPayload | null {
  if (!groundingMetadata || typeof groundingMetadata !== "object") return null;
  const queries = Array.isArray(groundingMetadata.webSearchQueries)
    ? groundingMetadata.webSearchQueries
        .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
        .map((q) => q.trim())
    : [];
  const rawChunks = Array.isArray(groundingMetadata.groundingChunks)
    ? (groundingMetadata.groundingChunks as Array<{ web?: { uri?: string; title?: string } }>)
    : [];
  const rawSupports = Array.isArray(groundingMetadata.groundingSupports)
    ? (groundingMetadata.groundingSupports as Array<{
        segment?: { startIndex?: number; endIndex?: number; text?: string };
        groundingChunkIndices?: number[];
      }>)
    : [];
  const entryPoint =
    groundingMetadata.searchEntryPoint && typeof groundingMetadata.searchEntryPoint === "object"
      ? (groundingMetadata.searchEntryPoint as { renderedContent?: string })
      : undefined;
  const renderedHtml =
    typeof entryPoint?.renderedContent === "string" ? entryPoint.renderedContent : undefined;
  const suggestions = renderedHtml ? parseGeminiSuggestionChips(renderedHtml) : [];

  const citations: WebSearchCitationItem[] = [];
  const chunkLookup = rawChunks.map((chunk) => ({
    url: typeof chunk?.web?.uri === "string" ? chunk.web.uri.trim() : "",
    title: typeof chunk?.web?.title === "string" ? chunk.web.title.trim() : "",
  }));

  const usedChunkIndices = new Set<number>();
  for (const sup of rawSupports) {
    const indices = Array.isArray(sup?.groundingChunkIndices) ? sup.groundingChunkIndices : [];
    for (const idx of indices) {
      if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= chunkLookup.length) continue;
      const chunk = chunkLookup[idx]!;
      if (!isSafeCitationHttpUrl(chunk.url)) continue;
      usedChunkIndices.add(idx);
      citations.push({
        index: citations.length + 1,
        title: chunk.title || chunk.url,
        url: chunk.url,
        provider: "gemini",
        startOffset: typeof sup.segment?.startIndex === "number" ? sup.segment.startIndex : undefined,
        endOffset: typeof sup.segment?.endIndex === "number" ? sup.segment.endIndex : undefined,
        segmentText: typeof sup.segment?.text === "string" ? sup.segment.text : undefined,
        displayPolicy: allowGroundingPersistence ? "standard" : "gemini_grounding_ephemeral",
        persistAllowed: allowGroundingPersistence,
      });
    }
  }

  for (let idx = 0; idx < chunkLookup.length; idx += 1) {
    if (usedChunkIndices.has(idx)) continue;
    const chunk = chunkLookup[idx]!;
    if (!isSafeCitationHttpUrl(chunk.url)) continue;
    citations.push({
      index: citations.length + 1,
      title: chunk.title || chunk.url,
      url: chunk.url,
      provider: "gemini",
      displayPolicy: allowGroundingPersistence ? "standard" : "gemini_grounding_ephemeral",
      persistAllowed: allowGroundingPersistence,
    });
  }

  if (queries.length === 0 && citations.length === 0 && suggestions.length === 0) return null;

  return {
    provider: "gemini",
    serviceLabel: t("rt.search.geminiGoogleLabel"),
    channelKind: "native",
    ...(queries.length ? { queries } : {}),
    citations,
    ...(suggestions.length ? { searchSuggestions: suggestions } : {}),
    ...(renderedHtml ? { searchSuggestionsHtml: renderedHtml } : {}),
    persistAllowed: allowGroundingPersistence,
    ...(allowGroundingPersistence
      ? {}
      : {
          retentionNotice: t("rt.search.geminiRetentionNotice"),
        }),
    searchCount: Math.max(1, queries.length),
  };
}

/**
 * Strictly matches ONLY confirmed HTTP 400 / 422 capability incompatibility errors for
 * native search parameters or tool-mixing. Never matches auth (401/403), rate limit (429),
 * timeouts, aborts, or server errors (5xx).
 */
export function isNativeSearchCapabilityIncompatibilityError(error: unknown): boolean {
  const detail = error instanceof Error ? error.message : String(error ?? "");
  if (!/\((?:400|404|422)\)/.test(detail)) return false;
  if (/\((?:401|402|403|408|429|5\d\d)\)/.test(detail)) return false;
  return /(?:web_search_options|web_search|google_?search|grounding|search_context_size|\/responses|responses api|tool use with function calling is unsupported|cannot combine|not supported with search|unknown (?:field|parameter)|unsupported tool)/i.test(
    detail
  );
}
