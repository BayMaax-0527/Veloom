import type { AcpProviderId, ProviderId } from "./CoreTypes.js";

export type UsageRange = "today" | "7d" | "30d" | "all";
export type UsageSource = "chat" | "schedule" | "loom_manual" | "loom_auto" | "loom_post_chat";

export interface UsageEventInput {
  sessionId?: string | null;
  projectId?: string | null;
  source: UsageSource;
  providerId: ProviderId;
  modelId?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  contextUsed?: number;
  contextSize?: number;
  costAmount?: number | null;
  costCurrency?: string | null;
  costEstimated?: boolean;
  costsByCurrency?: Record<string, number>;
  cumulativeCostSessionId?: string | null;
  tokensReported?: boolean;
  searchCount?: number;
  durationMs?: number;
  turnId?: string | null;
  actorKind?: string | null;
  ttftMs?: number | null;
  toolDurationMs?: number | null;
  approvalWaitMs?: number | null;
  mcpConnectMs?: number | null;
}

export interface UsageRollup {
  reportedTokenTurns: number;
  costsByCurrency: Record<string, number>;
  costAmount: number | null;
  costCurrency: string | null;
}

export interface UsageProviderBreakdown extends UsageRollup {
  providerId: ProviderId;
  kind: "acp" | "api";
  turns: number;
  scheduleRuns: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedTokens: number;
  totalTokens: number;
  maxContextUsed: number;
  maxContextSize: number;
  avgDurationMs: number;
  lastUsedAt: string | null;
}

export interface UsageModelBreakdown extends UsageRollup {
  providerId: ProviderId;
  modelId: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  lastUsedAt: string | null;
}

export interface UsageDailyPoint extends UsageRollup {
  date: string;
  turns: number;
  scheduleRuns: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
}

export interface UsageStatsSummary {
  range: UsageRange;
  projectId: string | null;
  totals: UsageRollup & {
    turns: number;
    chatTurns: number;
    loomTurns: number;
    /** Includes unreported charges and charges in other currencies, across the whole range. */
    usdUnverifiedTurns?: number;
    loomUsdUnverifiedTurns?: number;
    scheduleRuns: number;
    inputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    cachedTokens: number;
    totalTokens: number;
    searchCount?: number;
    maxContextUsed: number;
    maxContextSize: number;
    avgDurationMs: number;
    cacheHitRate?: number | null;
  };
  cliOnlyTotals: UsageRollup & {
    turns: number;
    totalTokens: number;
  };
  localActivity: {
    totalSessions: number;
    totalMessages: number;
    assistantMessages: number;
    totalScheduledRuns: number;
    succeededScheduledRuns: number;
    failedScheduledRuns: number;
  };
  byProvider: UsageProviderBreakdown[];
  byModel: UsageModelBreakdown[];
  daily: UsageDailyPoint[];
  recentEvents: Array<{
    tokensReported: boolean;
    id: string;
    source: UsageSource;
    providerId: ProviderId;
    modelId: string | null;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    contextUsed: number;
    contextSize: number;
    costAmount: number | null;
    costCurrency: string | null;
    costEstimated?: boolean;
    searchCount?: number;
    durationMs: number;
    turnId?: string | null;
    actorKind?: string | null;
    ttftMs?: number | null;
    toolDurationMs?: number | null;
    approvalWaitMs?: number | null;
    mcpConnectMs?: number | null;
    createdAt: string;
  }>;
}

export interface OfficialCliMetricItem {
  label: string;
  value: string;
}

export interface OfficialCliUsageProbe {
  providerId: AcpProviderId;
  label: string;
  vendor: string;
  installed: boolean;
  ready: boolean;
  cliPath: string | null;
  version: string | null;
  latencyMs: number;
  authStatus: string | null;
  modelsCount: number | null;
  availableModels: string[];
  savedConversations: number | null;
  diskUsage: string | null;
  healthStatus: "ok" | "warn" | "error" | "unknown";
  healthSummary: string | null;
  metrics: OfficialCliMetricItem[];
  commandsExecuted: string[];
  probedAt: string;
  error?: string;
}
