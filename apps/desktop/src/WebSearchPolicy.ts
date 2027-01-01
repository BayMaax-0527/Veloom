import { createHash, randomUUID } from "node:crypto";
import {
  type ApiNativeSearchTurnOptions,
  type ApiToolDefinition,
  inspectNativeSearchCapability,
  isApiProviderId,
  type NativeSearchCapabilityInfo,
} from "@veloom/acp-gateway";
import { BoundedLruMap } from "@veloom/shared/LlmResilience.js";
import type {
  ApiProviderProfile,
  McpServerConfig,
  ProviderId,
  ScheduledTaskRecord,
} from "@veloom/shared/Types.js";
import {
  WEB_SEARCH_OFF_NOTICE,
  WEB_SEARCH_PROVIDER_ORDER,
  type WebSearchApprovalMode,
  type WebSearchProviderId,
  type WebSearchServiceDescriptor,
  type WebSearchSessionGrant,
  type WebSearchStatusSnapshot,
  type WebSearchStoredConfig,
  type WebSearchTurnRequest,
} from "@veloom/shared/WebSearchTypes.js";
import { hostSearchProviderLabel } from "./WorkspaceWebSearch.js";

export interface SearchMcpServerInspection {
  server: McpServerConfig;
  connected?: boolean;
  authenticated?: boolean;
  unavailableReason?: string;
  tools?: readonly Pick<ApiToolDefinition, "name" | "description" | "inputSchema">[];
}

export interface WebSearchGrantScope {
  accountFingerprint: string;
  projectId: string;
  sessionId: string;
  modelInstanceKey: string;
  permissionRevision: number;
}

export interface ResolvedWebSearchPlan {
  allowed: boolean;
  isAcpEngine: boolean;
  canControlSearch: boolean;
  acpCapabilityNote?: string;
  selectedService: WebSearchServiceDescriptor | null;
  fallbackService: WebSearchServiceDescriptor | null;
  approvalMode: WebSearchApprovalMode;
  sessionGrantMatched: boolean;
  nativeSearchOptions: ApiNativeSearchTurnOptions;
  allowHostWebSearch: boolean;
  hostProvider: WebSearchProviderId | null;
  allowedSearchMcpServerIds: ReadonlySet<string>;
  recognizedSearchMcpServerIds: ReadonlySet<string>;
  recognizedSearchMcpToolNames: ReadonlySet<string>;
  blockedReason?: string;
  forcedSearchModelWarning?: string;
  localOnlyGuidance?: string;
  services: WebSearchServiceDescriptor[];
}

const KNOWN_SEARCH_MCP_HINTS = [
  "brave-search",
  "brave_search",
  "tavily",
  "exa",
  "perplexity",
  "searxng",
  "duckduckgo",
  "kagi",
  "bing-search",
  "bing_search",
  "web-search",
  "web_search",
  "google-search",
  "google_search",
];

const SERP_HOST_PATH_RULES: ReadonlyArray<{ hostRe: RegExp; pathOrQueryRe: RegExp }> = [
  { hostRe: /(?:^|\.)google\.[a-z.]+$/i, pathOrQueryRe: /^\/search\b|[?&]q=/i },
  { hostRe: /(?:^|\.)bing\.com$/i, pathOrQueryRe: /^\/search\b|[?&]q=/i },
  { hostRe: /(?:^|\.)duckduckgo\.com$/i, pathOrQueryRe: /^\/(?:html|lite)?\/?(?:\?|$)|[?&]q=/i },
  { hostRe: /^search\.brave\.com$/i, pathOrQueryRe: /^\/search\b|[?&]q=/i },
  { hostRe: /(?:^|\.)baidu\.com$/i, pathOrQueryRe: /^\/s\b|[?&](?:wd|word)=/i },
  { hostRe: /(?:^|\.)sogou\.com$/i, pathOrQueryRe: /^\/web\b|[?&]query=/i },
  { hostRe: /(?:^|\.)so\.com$/i, pathOrQueryRe: /^\/s\b|[?&]q=/i },
  { hostRe: /(?:^|\.)yandex\.[a-z.]+$/i, pathOrQueryRe: /^\/search\b|[?&]text=/i },
  { hostRe: /^search\.yahoo\.com$/i, pathOrQueryRe: /^\/search\b|[?&]p=/i },
  { hostRe: /(?:^|\.)kagi\.com$/i, pathOrQueryRe: /^\/search\b|[?&]q=/i },
  { hostRe: /searx/i, pathOrQueryRe: /^\/search\b|[?&]q=/i },
];

/**
 * Detects public search engine SERP URLs so web_fetch cannot be used to bypass
 * an explicit search-off decision for the current turn.
 */
export function isSearchEngineSerpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    const pathAndQuery = `${parsed.pathname}${parsed.search}`;
    return SERP_HOST_PATH_RULES.some(
      (rule) => rule.hostRe.test(host) && rule.pathOrQueryRe.test(pathAndQuery)
    );
  } catch {
    return false;
  }
}

export function buildAccountFingerprint(
  profile?: Pick<ApiProviderProfile, "id" | "protocol" | "baseUrl" | "apiKey"> | null,
  providerId?: string
): string {
  const keyDigest = profile?.apiKey
    ? createHash("sha256").update(profile.apiKey).digest("hex").slice(0, 12)
    : "keyless";
  const payload = profile
    ? `${profile.id}|${profile.protocol ?? ""}|${(profile.baseUrl ?? "").trim().toLowerCase()}|${keyDigest}`
    : `acp|${providerId ?? "unknown"}`;
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function buildModelInstanceKey(
  providerId: ProviderId,
  modelId?: string | null,
  profile?: Pick<ApiProviderProfile, "baseUrl" | "protocol"> | null
): string {
  const endpoint = profile?.baseUrl?.trim().toLowerCase().replace(/\/+$/, "") ?? "";
  return `${providerId}|${profile?.protocol ?? "acp"}|${endpoint}|${(modelId ?? "").trim().toLowerCase()}`;
}

export function isSearchMcpToolDeclaration(
  tool: Pick<ApiToolDefinition, "name" | "description" | "inputSchema">
): boolean {
  const nameLower = tool.name.toLowerCase();
  const descLower = (tool.description ?? "").toLowerCase();
  const props =
    tool.inputSchema && typeof tool.inputSchema === "object"
      ? (tool.inputSchema.properties as Record<string, unknown> | undefined)
      : undefined;
  const hasQueryParam = Boolean(
    props &&
      typeof props === "object" &&
      ("query" in props || "q" in props || "search_query" in props || "keywords" in props)
  );
  const nameLooksSearch =
    /(?:web_?search|search_?web|internet_?search|brave_?web_?search|tavily_?search|exa_?search|perplexity_?search|searxng_?search|ddg_?search|duckduckgo_?search)/i.test(
      nameLower
    );
  if (nameLooksSearch) return true;
  if (
    hasQueryParam &&
    /(?:search the web|web search|public web|search engine|internet search|live web)/i.test(descLower)
  ) {
    return true;
  }
  return false;
}

export function isRecognizedSearchMcpServer(inspection: SearchMcpServerInspection): boolean {
  if (inspection.tools?.some((tool) => isSearchMcpToolDeclaration(tool))) return true;
  const hay = [
    inspection.server.id,
    inspection.server.name,
    inspection.server.command ?? "",
    ...(inspection.server.args ?? []),
    inspection.server.url ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return KNOWN_SEARCH_MCP_HINTS.some((hint) => hay.includes(hint));
}

function mcpServerAccountFingerprint(server: McpServerConfig): string {
  const raw = JSON.stringify({
    id: server.id,
    transport: server.transport,
    url: server.url ?? "",
    command: server.command ?? "",
    args: server.args ?? [],
    headerKeys: Object.keys(server.headers ?? {}).sort(),
    envKeys: Object.keys(server.env ?? {}).sort(),
  });
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function checkMcpCredentialsReady(inspection: SearchMcpServerInspection): {
  ready: boolean;
  reason?: string;
} {
  if (inspection.unavailableReason) {
    return { ready: false, reason: inspection.unavailableReason };
  }
  if (!inspection.server.enabled) {
    return { ready: false, reason: "该搜索 MCP 未启用" };
  }
  if (inspection.authenticated === false) {
    return { ready: false, reason: "该搜索 MCP 已安装但尚未登录或缺少有效凭据" };
  }
  if (inspection.connected === false) {
    return { ready: false, reason: "该搜索 MCP 当前未连接" };
  }
  const hasEmptyAuthHeader = Object.entries(inspection.server.headers ?? {}).some(
    ([k, v]) => /^(?:authorization|x-api-key|api-key)$/i.test(k) && !v.trim()
  );
  if (hasEmptyAuthHeader) {
    return { ready: false, reason: "该搜索 MCP 缺少鉴权凭据，请先在扩展设置中完成认证" };
  }
  return { ready: true };
}

export function classifySearchMcpDescriptors(inspections: readonly SearchMcpServerInspection[]): {
  descriptors: WebSearchServiceDescriptor[];
  recognizedServerIds: Set<string>;
  recognizedToolNames: Set<string>;
} {
  const descriptors: WebSearchServiceDescriptor[] = [];
  const recognizedServerIds = new Set<string>();
  const recognizedToolNames = new Set<string>();
  const dedupeKeys = new Set<string>();

  for (const item of inspections) {
    if (!isRecognizedSearchMcpServer(item)) continue;
    recognizedServerIds.add(item.server.id);
    const searchTools = (item.tools ?? []).filter((t) => isSearchMcpToolDeclaration(t));
    for (const tool of searchTools) recognizedToolNames.add(tool.name);

    const accountFp = mcpServerAccountFingerprint(item.server);
    const toolSig = searchTools
      .map((t) => t.name)
      .sort()
      .join(",");
    const cred = checkMcpCredentialsReady(item);
    const dedupeKey = `${item.server.id}|${accountFp}|${toolSig}|${cred.ready ? "ready" : "unavail"}`;
    if (dedupeKeys.has(dedupeKey)) continue;
    dedupeKeys.add(dedupeKey);

    descriptors.push({
      id: `mcp:${item.server.id}`,
      kind: "mcp",
      label: `${item.server.name}（MCP）`,
      providerKey: item.server.id,
      queryPreviewable: true,
      costNote: "由对应 MCP 搜索服务按其自身配额或计费规则收取",
      available: cred.ready,
      ...(cred.reason ? { unavailableReason: cred.reason } : {}),
      supportsTimeRange: true,
      mcpServerId: item.server.id,
      toolNames: searchTools.map((t) => t.name),
      accountFingerprint: accountFp,
    });
  }

  return { descriptors, recognizedServerIds, recognizedToolNames };
}

export function listHostWebSearchDescriptors(
  config: WebSearchStoredConfig,
  proxyActive = false
): WebSearchServiceDescriptor[] {
  const list: WebSearchServiceDescriptor[] = [];
  const order: WebSearchProviderId[] = [
    config.preferredHostProvider,
    ...WEB_SEARCH_PROVIDER_ORDER.filter((p) => p !== config.preferredHostProvider),
  ];
  for (const id of order) {
    const entry = config.providers[id];
    if (!entry) continue;
    let available = false;
    let unavailableReason: string | undefined;
    if (!entry.enabled) {
      unavailableReason = "未启用";
    } else if (entry.credentialsUnavailable) {
      unavailableReason = "凭据不可用，请重新填写 API Key";
    } else if (id === "brave" || id === "tavily" || id === "exa") {
      available = Boolean(entry.apiKey?.trim());
      if (!available) unavailableReason = "尚未填写 API Key";
    } else if (id === "searxng") {
      available = Boolean(entry.baseUrl?.trim());
      if (!available) unavailableReason = "尚未填写 SearXNG 实例地址";
    } else if (id === "google_cse") {
      available = Boolean(entry.apiKey?.trim() && entry.searchEngineId?.trim());
      if (!available) unavailableReason = "需要既有账号 API Key 与搜索引擎 ID (cx)";
    } else if (id === "duckduckgo") {
      available = true;
    }

    const costNote =
      id === "duckduckgo"
        ? "免额外 Key（可能触发验证码或反爬拦截）"
        : id === "searxng"
          ? proxyActive
            ? "自建实例无官方费用（代理模式下须可校验目标公网地址）"
            : "自建实例无官方 API 费用"
          : id === "google_cse"
            ? "兼容旧账号（2027-01-01 前须迁移）"
            : "按你配置的搜索服务账号配额或套餐计费";

    list.push({
      id: `host:${id}`,
      kind: "host",
      label: hostSearchProviderLabel(id),
      providerKey: id,
      queryPreviewable: true,
      costNote,
      available,
      ...(unavailableReason ? { unavailableReason } : {}),
      supportsTimeRange: true,
    });
  }
  return list;
}

const MAX_WEB_SEARCH_GRANT_SESSIONS = 200;

export class WebSearchSessionGrantRegistry {
  private readonly grants = new BoundedLruMap<string, WebSearchSessionGrant>(MAX_WEB_SEARCH_GRANT_SESSIONS);

  grant(params: {
    scope: WebSearchGrantScope;
    service: Pick<WebSearchServiceDescriptor, "id" | "kind" | "label">;
    approvalMode: WebSearchApprovalMode;
  }): WebSearchSessionGrant {
    if (params.approvalMode === "per_call" && params.service.kind === "native") {
      throw new Error("逐次确认模式仅支持可预览查询词的宿主搜索或搜索 MCP 通道");
    }
    const grant: WebSearchSessionGrant = {
      grantId: randomUUID(),
      accountFingerprint: params.scope.accountFingerprint,
      projectId: params.scope.projectId,
      sessionId: params.scope.sessionId,
      modelInstanceKey: params.scope.modelInstanceKey,
      serviceId: params.service.id,
      serviceKind: params.service.kind,
      serviceLabel: params.service.label,
      approvalMode: params.approvalMode,
      permissionRevision: params.scope.permissionRevision,
      grantedAt: new Date().toISOString(),
    };
    this.grants.set(params.scope.sessionId, grant);
    return grant;
  }

  getValidGrant(scope: WebSearchGrantScope, expectedServiceId?: string): WebSearchSessionGrant | null {
    const existing = this.grants.get(scope.sessionId);
    if (!existing) return null;
    const valid =
      existing.accountFingerprint === scope.accountFingerprint &&
      existing.projectId === scope.projectId &&
      existing.modelInstanceKey === scope.modelInstanceKey &&
      existing.permissionRevision === scope.permissionRevision &&
      (!expectedServiceId || existing.serviceId === expectedServiceId);
    if (!valid) {
      this.grants.delete(scope.sessionId);
      return null;
    }
    return existing;
  }

  revokeSession(sessionId: string): boolean {
    return this.grants.delete(sessionId);
  }

  invalidateAll(): void {
    this.grants.clear();
  }
}

export interface ResolveWebSearchPlanInput {
  /** Expose a query-previewable tool only. No permission is granted until dispatch. */
  foregroundPolicy?: "review" | "deny";
  providerId: ProviderId;
  modelId?: string | null;
  profile?: ApiProviderProfile | null;
  config: WebSearchStoredConfig;
  mcpServers?: readonly SearchMcpServerInspection[];
  request?: WebSearchTurnRequest | null;
  sessionGrant?: WebSearchSessionGrant | null;
  localOnlyMaterial?: boolean;
  scheduledTask?: ScheduledTaskRecord | null;
  budgetPaused?: boolean;
  isConnectivityTest?: boolean;
  displayCompliant?: boolean;
  allowGroundingPersistence?: boolean;
  proxyActive?: boolean;
  toolNames?: readonly string[];
}

export function resolveWebSearchTurnPlan(input: ResolveWebSearchPlanInput): ResolvedWebSearchPlan {
  const isApi = isApiProviderId(input.providerId);
  const effectiveModel = input.modelId || input.profile?.defaultModel || input.profile?.models?.[0] || "";
  const mcpInfo = classifySearchMcpDescriptors(input.mcpServers ?? []);
  const hostDescriptors = listHostWebSearchDescriptors(input.config, input.proxyActive);

  let nativeCap: NativeSearchCapabilityInfo | null = null;
  let nativeDescriptor: WebSearchServiceDescriptor | null = null;
  if (isApi && input.profile) {
    nativeCap = inspectNativeSearchCapability({
      profile: input.profile,
      modelId: effectiveModel,
      toolNames: input.toolNames,
      displayCompliant: input.displayCompliant,
    });
    if (nativeCap.supported) {
      nativeDescriptor = {
        id: `native:${nativeCap.providerKey}`,
        kind: "native",
        label: nativeCap.label,
        providerKey: nativeCap.providerKey,
        queryPreviewable: false,
        costNote: nativeCap.costNote,
        available: nativeCap.available,
        ...(nativeCap.unavailableReason ? { unavailableReason: nativeCap.unavailableReason } : {}),
        supportsTimeRange: false,
        forcedByModel: nativeCap.forcedByModel,
        canDisableSearch: nativeCap.canDisableSearch,
        ...(nativeCap.tosComplianceNote ? { tosComplianceNote: nativeCap.tosComplianceNote } : {}),
      };
    }
  }

  const allServices: WebSearchServiceDescriptor[] = [
    ...(nativeDescriptor ? [nativeDescriptor] : []),
    ...mcpInfo.descriptors,
    ...hostDescriptors,
  ];

  const forcedSearchModelWarning =
    nativeCap?.forcedByModel && !nativeCap.canDisableSearch
      ? `所选模型「${effectiveModel}」由服务端强制联网搜索且无法可靠关闭；如需不联网，请切换至可关闭搜索的模型。`
      : undefined;

  const baseDisabledPlan = (blockedReason?: string): ResolvedWebSearchPlan => ({
    allowed: false,
    isAcpEngine: !isApi,
    canControlSearch: isApi,
    ...(!isApi
      ? {
          acpCapabilityNote:
            "当前为本机 ACP CLI 引擎，引擎内部联网能力由对应 CLI 自身策略决定，Veloom 仅控制其附加的外部搜索 MCP。",
        }
      : {}),
    selectedService: null,
    fallbackService: null,
    approvalMode: "per_call",
    sessionGrantMatched: false,
    nativeSearchOptions: { enabled: false, forceDisable: true },
    allowHostWebSearch: false,
    hostProvider: null,
    allowedSearchMcpServerIds: new Set<string>(),
    recognizedSearchMcpServerIds: mcpInfo.recognizedServerIds,
    recognizedSearchMcpToolNames: mcpInfo.recognizedToolNames,
    ...(blockedReason ? { blockedReason } : {}),
    ...(forcedSearchModelWarning ? { forcedSearchModelWarning } : {}),
    services: allServices,
  });

  // 1. Model connectivity tests MUST always disable search.
  if (input.isConnectivityTest) {
    return baseDisabledPlan();
  }

  // 2. ACP CLI engines: Veloom cannot pretend to turn off native CLI web search.
  if (!isApi) {
    return baseDisabledPlan();
  }

  // 3. Unattended scheduled tasks: strict task-level webSearch permission (never borrow foreground grant).
  if (input.scheduledTask) {
    if (input.scheduledTask.permissions.webSearch !== true) {
      return baseDisabledPlan("该定时任务未开启「允许联网搜索」权限（旧任务默认关闭）");
    }
    if (input.budgetPaused) {
      return baseDisabledPlan("预算上限已触发，后台定时任务已跳过联网检索");
    }
    const eligibleMcp = input.scheduledTask.permissions.externalMcp
      ? mcpInfo.descriptors.filter((s) => s.available)
      : [];
    const eligibleNative = nativeDescriptor?.available ? [nativeDescriptor] : [];
    const eligibleHost = hostDescriptors.filter((s) => s.available);
    const chosen = selectSingleService({
      preferredChannel: input.config.preferredChannel,
      preferredServiceId: input.request?.preferredServiceId,
      nativeList: eligibleNative,
      mcpList: eligibleMcp,
      hostList: eligibleHost,
    });
    if (!chosen.selected) {
      return baseDisabledPlan(chosen.reason || "当前没有可用的已授权后台搜索服务，已跳过检索");
    }
    return buildAllowedPlan({
      selected: chosen.selected,
      fallback: chosen.fallback,
      approvalMode: "session",
      sessionGrantMatched: true,
      allowFallback: Boolean(input.config.allowControlledFallback),
      displayCompliant: input.displayCompliant,
      allowGroundingPersistence: input.allowGroundingPersistence,
      mcpInfo,
      allServices,
      forcedSearchModelWarning,
    });
  }

  // Old callers can only supply explicit grants. A policy-controlled turn cannot inherit one.
  const review = input.foregroundPolicy === "review";
  if (input.foregroundPolicy === "deny" || (!review && input.request?.enabled !== true)) {
    return baseDisabledPlan();
  }

  const localOnly = Boolean(input.localOnlyMaterial);
  if (localOnly && (review || !input.request?.confirmedLocalOnlyPublicQuery)) {
    return baseDisabledPlan(
      review
        ? "本轮包含「仅本机」材料，不能联网搜索。请使用本地资料继续。"
        : "本轮包含「仅本机」材料，须单独确认仅发送公开查询词，或移除受限材料后继续。"
    );
  }

  const requestedMode: WebSearchApprovalMode =
    review || localOnly
      ? "per_call"
      : (input.request?.approvalMode ?? input.sessionGrant?.approvalMode ?? "per_call");
  // Local-only material and explicit per-call approval mode both strictly require query-previewable
  // services (host or MCP) so vendor-initiated native search can never emit unreviewed queries.
  // When approvalMode is omitted on a non-local-only turn, single-turn native search remains allowed.
  const requirePreviewable = review || localOnly || input.request?.approvalMode === "per_call";

  const preferredServiceId = input.request?.preferredServiceId;
  if (preferredServiceId) {
    const exact = allServices.find((s) => s.id === preferredServiceId);
    if (!exact) {
      return baseDisabledPlan("所选搜索服务不存在或已被移除，未静默改投其他服务");
    }
    if (!exact.available) {
      return baseDisabledPlan(
        `所选搜索服务「${exact.label}」当前不可用（${exact.unavailableReason || "未就绪"}），未静默改投其他服务`
      );
    }
    if (requirePreviewable && !exact.queryPreviewable) {
      return baseDisabledPlan(
        localOnly
          ? `包含「仅本机」材料时不可使用由厂商自主生成查询词的「${exact.label}」，请改选可预览查询词的宿主搜索或搜索 MCP`
          : `逐次确认模式仅支持可预览查询词的服务，「${exact.label}」不支持查询词预览`
      );
    }
    const allowFallback =
      !review && !localOnly && Boolean(input.request?.allowFallback ?? input.config.allowControlledFallback);
    const fallback =
      allowFallback && exact.kind === "native"
        ? (mcpInfo.descriptors.find((s) => s.available) ?? hostDescriptors.find((s) => s.available) ?? null)
        : null;
    const grantMatched = Boolean(
      !review &&
        input.sessionGrant &&
        input.sessionGrant.serviceId === exact.id &&
        input.sessionGrant.approvalMode === "session" &&
        !localOnly
    );
    return buildAllowedPlan({
      selected: exact,
      fallback,
      approvalMode: grantMatched ? "session" : requestedMode,
      sessionGrantMatched: grantMatched,
      allowFallback,
      displayCompliant: input.displayCompliant,
      allowGroundingPersistence: input.allowGroundingPersistence,
      mcpInfo,
      allServices,
      forcedSearchModelWarning,
      localOnlyGuidance: localOnly
        ? "本轮包含仅本机受限材料：任何网页搜索查询词只能包含公开事实关键词，严禁将本地受限正文、私有路径或历史细节拼入查询词。"
        : undefined,
    });
  }

  const eligibleNative = !requirePreviewable && nativeDescriptor?.available ? [nativeDescriptor] : [];
  const eligibleMcp = mcpInfo.descriptors.filter((s) => s.available);
  const eligibleHost = hostDescriptors.filter((s) => s.available);
  const effectivePreferredChannel =
    review && input.config.preferredChannel === "native" && !localOnly && input.config.allowControlledFallback
      ? "auto"
      : localOnly && input.config.preferredChannel === "native"
        ? "auto"
        : input.config.preferredChannel;
  const chosen = selectSingleService({
    preferredChannel: effectivePreferredChannel,
    nativeList: eligibleNative,
    mcpList: eligibleMcp,
    hostList: eligibleHost,
  });

  if (!chosen.selected) {
    const reviewNativeReason =
      review && input.config.preferredChannel === "native" && !input.config.allowControlledFallback
        ? "前台逐次确认模式需要可预览查询词的通道（宿主搜索或搜索 MCP）；当前已固定为模型原生搜索且未允许受控回退，请切换通道或开启受控回退"
        : undefined;
    return baseDisabledPlan(
      reviewNativeReason ||
        chosen.reason ||
        "尚未配置可用的搜索服务，请前往「设置 → 数据与环境 → 网络与环境」配置搜索服务，或连接搜索 MCP"
    );
  }

  const allowFallback =
    !review && !localOnly && Boolean(input.request?.allowFallback ?? input.config.allowControlledFallback);
  const grantMatched = Boolean(
    !review &&
      input.sessionGrant &&
      input.sessionGrant.serviceId === chosen.selected.id &&
      input.sessionGrant.approvalMode === "session" &&
      !localOnly
  );
  return buildAllowedPlan({
    selected: chosen.selected,
    fallback: allowFallback ? chosen.fallback : null,
    approvalMode: grantMatched ? "session" : requestedMode,
    sessionGrantMatched: grantMatched,
    allowFallback,
    displayCompliant: input.displayCompliant,
    allowGroundingPersistence: input.allowGroundingPersistence,
    mcpInfo,
    allServices,
    forcedSearchModelWarning,
    localOnlyGuidance: localOnly
      ? "本轮包含仅本机受限材料：任何网页搜索查询词只能包含公开事实关键词，严禁将本地受限正文、私有路径或历史细节拼入查询词。"
      : undefined,
  });
}

function selectSingleService(params: {
  preferredChannel: WebSearchStoredConfig["preferredChannel"];
  preferredServiceId?: string;
  nativeList: WebSearchServiceDescriptor[];
  mcpList: WebSearchServiceDescriptor[];
  hostList: WebSearchServiceDescriptor[];
}): {
  selected: WebSearchServiceDescriptor | null;
  fallback: WebSearchServiceDescriptor | null;
  reason?: string;
} {
  const { preferredChannel, nativeList, mcpList, hostList } = params;
  const fallbackPool = mcpList[0] ?? hostList[0] ?? null;

  if (preferredChannel === "native") {
    return nativeList[0]
      ? { selected: nativeList[0], fallback: fallbackPool }
      : { selected: null, fallback: null, reason: "当前模型或场景不支持原生搜索，且已固定使用原生搜索通道" };
  }
  if (preferredChannel === "mcp") {
    return mcpList[0]
      ? { selected: mcpList[0], fallback: null }
      : { selected: null, fallback: null, reason: "没有已连接且认证就绪的搜索 MCP 服务" };
  }
  if (preferredChannel === "host") {
    return hostList[0]
      ? { selected: hostList[0], fallback: null }
      : { selected: null, fallback: null, reason: "尚未启用或配置可用的宿主搜索服务" };
  }

  // Auto priority order: native -> connected search MCP -> host search (strictly ONE service).
  if (nativeList[0]) return { selected: nativeList[0], fallback: fallbackPool };
  if (mcpList[0]) return { selected: mcpList[0], fallback: null };
  if (hostList[0]) return { selected: hostList[0], fallback: null };
  return { selected: null, fallback: null };
}

function buildAllowedPlan(params: {
  selected: WebSearchServiceDescriptor;
  fallback: WebSearchServiceDescriptor | null;
  approvalMode: WebSearchApprovalMode;
  sessionGrantMatched: boolean;
  allowFallback: boolean;
  displayCompliant?: boolean;
  allowGroundingPersistence?: boolean;
  mcpInfo: { recognizedServerIds: Set<string>; recognizedToolNames: Set<string> };
  allServices: WebSearchServiceDescriptor[];
  forcedSearchModelWarning?: string;
  localOnlyGuidance?: string;
}): ResolvedWebSearchPlan {
  const isNative = params.selected.kind === "native";
  const isMcp = params.selected.kind === "mcp";
  const isHost = params.selected.kind === "host";
  const allowedMcpIds = new Set<string>();
  if (isMcp && params.selected.mcpServerId) {
    allowedMcpIds.add(params.selected.mcpServerId);
  }
  return {
    allowed: true,
    isAcpEngine: false,
    canControlSearch: true,
    selectedService: params.selected,
    fallbackService: isNative ? params.fallback : null,
    approvalMode: params.approvalMode,
    sessionGrantMatched: params.sessionGrantMatched,
    nativeSearchOptions: {
      enabled: isNative,
      forceDisable: !isNative,
      displayCompliant: params.displayCompliant !== false,
      allowGroundingPersistence: params.allowGroundingPersistence === true,
      allowFallback: isNative && params.allowFallback && Boolean(params.fallback),
    },
    allowHostWebSearch: isHost,
    hostProvider: isHost ? (params.selected.providerKey as WebSearchProviderId) : null,
    allowedSearchMcpServerIds: allowedMcpIds,
    recognizedSearchMcpServerIds: params.mcpInfo.recognizedServerIds,
    recognizedSearchMcpToolNames: params.mcpInfo.recognizedToolNames,
    ...(params.forcedSearchModelWarning ? { forcedSearchModelWarning: params.forcedSearchModelWarning } : {}),
    ...(params.localOnlyGuidance ? { localOnlyGuidance: params.localOnlyGuidance } : {}),
    services: params.allServices,
  };
}

export function buildWebSearchStatusSnapshot(params: {
  providerId: ProviderId;
  modelId?: string | null;
  profile?: ApiProviderProfile | null;
  config: WebSearchStoredConfig;
  mcpServers?: readonly SearchMcpServerInspection[];
  sessionGrant: WebSearchSessionGrant | null;
  localOnlyMaterial: boolean;
  displayCompliant?: boolean;
  foregroundPolicy?: "review" | "deny";
  proxyActive?: boolean;
}): WebSearchStatusSnapshot {
  const effectiveForegroundPolicy = params.foregroundPolicy;
  const plan = resolveWebSearchTurnPlan({
    providerId: params.providerId,
    modelId: params.modelId,
    profile: params.profile,
    config: params.config,
    mcpServers: params.mcpServers,
    foregroundPolicy: effectiveForegroundPolicy,
    request: {
      enabled: true,
      approvalMode: params.sessionGrant?.approvalMode ?? "session",
      preferredServiceId: params.sessionGrant?.serviceId,
      confirmedLocalOnlyPublicQuery: true,
    },
    sessionGrant: params.sessionGrant,
    localOnlyMaterial: params.localOnlyMaterial,
    displayCompliant: params.displayCompliant ?? true,
    proxyActive: params.proxyActive,
  });

  const requirePreviewableUi = params.localOnlyMaterial || effectiveForegroundPolicy === "review";
  const services = requirePreviewableUi
    ? plan.services.map((svc) =>
        svc.queryPreviewable
          ? svc
          : {
              ...svc,
              available: false,
              unavailableReason: params.localOnlyMaterial
                ? "包含「仅本机」材料时不可使用由厂商自主生成查询词的原生搜索，请改选可预览查询词的宿主搜索或搜索 MCP"
                : "前台逐次确认模式需要可预览查询词的服务，原生搜索暂不用于前台自动调用",
            }
      )
    : plan.services;

  return {
    isAcpEngine: plan.isAcpEngine,
    ...(plan.acpCapabilityNote ? { acpCapabilityNote: plan.acpCapabilityNote } : {}),
    canControlSearch: plan.canControlSearch,
    ...(plan.forcedSearchModelWarning ? { forcedSearchModelWarning: plan.forcedSearchModelWarning } : {}),
    localOnlyMaterial: params.localOnlyMaterial,
    ...(params.localOnlyMaterial
      ? {
          localOnlyWarning:
            "当前项目或附件含「仅本机」材料：默认关闭搜索。仅在确认发送公开查询词（不含受限正文或路径）后，可使用支持查询词预览的通道。",
        }
      : {}),
    preferredChannel: params.config.preferredChannel,
    allowControlledFallback: params.config.allowControlledFallback,
    activeService: plan.selectedService,
    services,
    sessionGrant: params.sessionGrant,
    offNotice: WEB_SEARCH_OFF_NOTICE,
  };
}
