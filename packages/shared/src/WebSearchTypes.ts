export type WebSearchProviderId = "brave" | "tavily" | "exa" | "searxng" | "duckduckgo" | "google_cse";

export type WebSearchTimeRange = "day" | "week" | "month" | "year" | "all";

export type WebSearchChannelKind = "native" | "mcp" | "host";

export type WebSearchApprovalMode = "per_call" | "session";

export type WebSearchChannelPreference = "auto" | "native" | "mcp" | "host";

export const WEB_SEARCH_PROVIDER_ORDER: readonly WebSearchProviderId[] = [
  "brave",
  "tavily",
  "exa",
  "searxng",
  "duckduckgo",
  "google_cse",
] as const;

export const WEB_SEARCH_TEST_QUERY = "IETF RFC 9110 HTTP Semantics";

export const WEB_SEARCH_OFF_NOTICE = "本轮不使用网页搜索。问题仍会发给所选模型。";

export const GOOGLE_CSE_SUNSET_ISO = "2027-01-01T00:00:00.000Z";

export interface WebSearchProviderSecretEntry {
  enabled: boolean;
  apiKey?: string;
  requiresKey?: boolean;
  credentialsUnavailable?: boolean;
  baseUrl?: string;
  searchEngineId?: string;
}

export interface WebSearchStoredConfig {
  preferredChannel: WebSearchChannelPreference;
  preferredHostProvider: WebSearchProviderId;
  allowControlledFallback: boolean;
  providers: Record<WebSearchProviderId, WebSearchProviderSecretEntry>;
}

export interface WebSearchProviderPublicEntry {
  enabled: boolean;
  hasApiKey: boolean;
  requiresKey?: boolean;
  credentialsUnavailable?: boolean;
  baseUrl?: string;
  searchEngineId?: string;
}

export interface WebSearchPublicConfig {
  preferredChannel: WebSearchChannelPreference;
  preferredHostProvider: WebSearchProviderId;
  allowControlledFallback: boolean;
  providers: Record<WebSearchProviderId, WebSearchProviderPublicEntry>;
}

export interface WebSearchProviderPatch {
  enabled?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
  baseUrl?: string;
  searchEngineId?: string;
}

export interface WebSearchConfigPatch {
  preferredChannel?: WebSearchChannelPreference;
  preferredHostProvider?: WebSearchProviderId;
  allowControlledFallback?: boolean;
  providers?: Partial<Record<WebSearchProviderId, WebSearchProviderPatch>>;
}

export interface WebSearchTurnRequest {
  enabled: boolean;
  approvalMode?: WebSearchApprovalMode;
  preferredServiceId?: string;
  allowFallback?: boolean;
  confirmedLocalOnlyPublicQuery?: boolean;
}

export interface WebSearchServiceDescriptor {
  id: string;
  kind: WebSearchChannelKind;
  label: string;
  providerKey: string;
  queryPreviewable: boolean;
  costNote: string;
  available: boolean;
  unavailableReason?: string;
  supportsTimeRange: boolean;
  forcedByModel?: boolean;
  canDisableSearch?: boolean;
  tosComplianceNote?: string;
  mcpServerId?: string;
  toolNames?: string[];
  accountFingerprint?: string;
}

export interface WebSearchSessionGrant {
  grantId: string;
  accountFingerprint: string;
  projectId: string;
  sessionId: string;
  modelInstanceKey: string;
  serviceId: string;
  serviceKind: WebSearchChannelKind;
  serviceLabel: string;
  approvalMode: WebSearchApprovalMode;
  permissionRevision: number;
  grantedAt: string;
}

export interface WebSearchStatusSnapshot {
  isAcpEngine: boolean;
  acpCapabilityNote?: string;
  canControlSearch: boolean;
  forcedSearchModelWarning?: string;
  localOnlyMaterial: boolean;
  localOnlyWarning?: string;
  preferredChannel: WebSearchChannelPreference;
  allowControlledFallback: boolean;
  activeService: WebSearchServiceDescriptor | null;
  services: WebSearchServiceDescriptor[];
  sessionGrant: WebSearchSessionGrant | null;
  offNotice: string;
}

export interface WebSearchCitationItem {
  index: number;
  title: string;
  url: string;
  snippet?: string;
  provider: string;
  fetchedAt?: string;
  startOffset?: number;
  endOffset?: number;
  segmentText?: string;
  displayPolicy?: "standard" | "gemini_grounding_ephemeral";
  persistAllowed?: boolean;
}

export interface WebSearchSuggestionChip {
  label: string;
  url: string;
}

export interface WebSearchGroundingPayload {
  provider: string;
  serviceLabel: string;
  channelKind: WebSearchChannelKind;
  queries?: string[];
  citations: WebSearchCitationItem[];
  searchSuggestions?: WebSearchSuggestionChip[];
  searchSuggestionsHtml?: string;
  persistAllowed: boolean;
  retentionNotice?: string;
  searchCount: number;
  costAmount?: number | null;
  costCurrency?: string | null;
  unverifiedNotice?: string;
  fallbackUsed?: boolean;
  fallbackNote?: string;
}

export interface WebSearchResultItem {
  title: string;
  snippet: string;
  url: string;
  fetchedAt: string;
}

export interface WebSearchTestResult {
  ok: boolean;
  provider: WebSearchProviderId;
  query: string;
  endpointLabel: string;
  latencyMs: number;
  resultCount: number;
  sampleTitles: string[];
  timeRangeSupported: boolean;
  note?: string;
  error?: string;
}

export function isSafeCitationHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function createDefaultWebSearchStoredConfig(): WebSearchStoredConfig {
  return {
    preferredChannel: "auto",
    preferredHostProvider: "brave",
    allowControlledFallback: false,
    providers: {
      brave: { enabled: false },
      tavily: { enabled: false },
      exa: { enabled: false },
      searxng: { enabled: false, baseUrl: "" },
      duckduckgo: { enabled: false },
      google_cse: { enabled: false, searchEngineId: "" },
    },
  };
}
