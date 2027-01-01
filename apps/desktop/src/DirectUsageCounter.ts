import { estimateModelCostUsd } from "@veloom/shared/ModelRegistry.js";
import type { ApiProtocol, ProviderId } from "@veloom/shared/Types.js";
import type { MainRuntime } from "./MainRuntime.js";

export interface DirectUsageTotals {
  tokensReported: boolean;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedTokens: number;
  totalTokens: number;
  maxContextUsed: number;
  maxContextSize: number;
  costsByCurrency: Record<string, number>;
  searchCount: number;
}

export function resolveTurnCostsByCurrency(params: {
  modelId: string | null | undefined;
  protocol?: ApiProtocol | null;
  baseUrl?: string | null;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens?: number;
  cachedTokens?: number;
  searchCount?: number;
  costsByCurrency?: Record<string, number>;
  searchCostAmount?: number | null;
}): { costsByCurrency: Record<string, number>; costEstimated: boolean } {
  const costsByCurrency: Record<string, number> = { ...(params.costsByCurrency ?? {}) };
  const searchCount = params.searchCount ?? 0;
  const searchCost =
    typeof params.searchCostAmount === "number" &&
    Number.isFinite(params.searchCostAmount) &&
    params.searchCostAmount > 0
      ? params.searchCostAmount
      : 0;
  const hasUpstreamCost = Object.keys(costsByCurrency).length > 0;
  // A tiny standalone search fee (e.g. $0.005) without full token cost must not wipe out token cost estimation.
  const onlyTinySearchFee =
    searchCount > 0 &&
    hasUpstreamCost &&
    Object.keys(costsByCurrency).length === 1 &&
    typeof costsByCurrency.USD === "number" &&
    costsByCurrency.USD <= searchCount * 0.015;
  let costEstimated = false;
  const inputTokens = Math.max(0, params.inputTokens);
  const outputTokens = Math.max(0, params.outputTokens);
  const thoughtTokens = Math.max(0, params.thoughtTokens ?? 0);
  if ((!hasUpstreamCost || onlyTinySearchFee) && inputTokens + outputTokens + thoughtTokens > 0) {
    const thoughtTokensIncludedInOutput =
      params.protocol === "openai-compatible" ? true : params.protocol === "gemini" ? false : false;
    const estimatedUsd = estimateModelCostUsd(
      params.modelId,
      {
        inputTokens,
        outputTokens,
        thoughtTokens,
        cachedTokens: params.cachedTokens ?? 0,
      },
      { thoughtTokensIncludedInOutput, baseUrl: params.baseUrl }
    );
    if (estimatedUsd !== null && estimatedUsd > 0) {
      costsByCurrency.USD = Math.round(((costsByCurrency.USD ?? 0) + estimatedUsd) * 1_000_000) / 1_000_000;
      costEstimated = true;
    }
  }
  if (searchCost > 0 && (!hasUpstreamCost || costEstimated)) {
    costsByCurrency.USD = Math.round(((costsByCurrency.USD ?? 0) + searchCost) * 1_000_000) / 1_000_000;
  }
  return { costsByCurrency, costEstimated };
}

export class TurnTelemetryTracker {
  private readonly startedAt: number;
  private firstTokenAt: number | null = null;
  toolDurationMs = 0;
  approvalWaitMs = 0;
  mcpConnectMs = 0;

  constructor(startedAt = Date.now()) {
    this.startedAt = startedAt;
  }

  markFirstToken(now = Date.now()): void {
    if (this.firstTokenAt === null) {
      this.firstTokenAt = Math.max(this.startedAt, now);
    }
  }

  addToolDuration(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) this.toolDurationMs += Math.round(ms);
  }

  addApprovalWait(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) this.approvalWaitMs += Math.round(ms);
  }

  addMcpConnect(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) this.mcpConnectMs += Math.round(ms);
  }

  get ttftMs(): number | null {
    return this.firstTokenAt !== null ? Math.max(0, this.firstTokenAt - this.startedAt) : null;
  }
}

export function recordDirectTurnUsage(
  rt: MainRuntime,
  params: {
    sessionId: string;
    projectId: string;
    providerId: ProviderId;
    modelId: string | null;
    protocol?: ApiProtocol | null;
    baseUrl?: string | null;
    startedAt: number;
    totals: DirectUsageTotals;
    turnId?: string | null;
    actorKind?: string | null;
    telemetry?: TurnTelemetryTracker;
  }
): void {
  const { totals } = params;
  if (
    !totals.tokensReported &&
    totals.inputTokens === 0 &&
    totals.outputTokens === 0 &&
    totals.totalTokens === 0
  ) {
    return;
  }
  const { costsByCurrency, costEstimated } = resolveTurnCostsByCurrency({
    modelId: params.modelId,
    protocol: params.protocol,
    baseUrl: params.baseUrl,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    thoughtTokens: totals.thoughtTokens,
    cachedTokens: totals.cachedTokens,
    searchCount: totals.searchCount,
    costsByCurrency: totals.costsByCurrency,
  });
  try {
    rt.db.recordUsageEvent({
      sessionId: params.sessionId,
      projectId: params.projectId,
      source: "chat",
      providerId: params.providerId,
      modelId: params.modelId,
      tokensReported: totals.tokensReported,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      thoughtTokens: totals.thoughtTokens,
      cachedTokens: totals.cachedTokens,
      totalTokens: totals.totalTokens,
      contextUsed: totals.maxContextUsed,
      contextSize: totals.maxContextSize,
      costsByCurrency,
      costEstimated,
      searchCount: totals.searchCount,
      durationMs: Math.max(0, Date.now() - params.startedAt - (params.telemetry?.approvalWaitMs ?? 0)),
      turnId: params.turnId ?? null,
      actorKind: params.actorKind ?? "chat",
      ttftMs: params.telemetry?.ttftMs ?? null,
      toolDurationMs: params.telemetry ? params.telemetry.toolDurationMs : null,
      approvalWaitMs: params.telemetry ? params.telemetry.approvalWaitMs : null,
      mcpConnectMs: params.telemetry ? params.telemetry.mcpConnectMs : null,
    });
  } catch {
    // ignore ledger write failure
  }
}

export class DirectUsageCounter {
  readonly totals: Omit<DirectUsageTotals, "searchCount"> = {
    tokensReported: false,
    inputTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    maxContextUsed: 0,
    maxContextSize: 0,
    costsByCurrency: {},
  };
  add(usage: import("@veloom/shared/CoreTypes.js").UsageInfo, child = false) {
    const receipt = this.totals;
    receipt.tokensReported = true;
    for (const field of ["inputTokens", "outputTokens", "thoughtTokens", "cachedTokens"] as const)
      receipt[field] += usage[field] ?? 0;
    receipt.totalTokens += usage.totalTokens ?? usage.used ?? 0;
    if (!child && usage.used > receipt.maxContextUsed) {
      receipt.maxContextUsed = usage.used;
      receipt.maxContextSize = usage.size;
    }
    const { cost } = usage;
    const currency = cost?.currency?.toUpperCase();
    const amounts = receipt.costsByCurrency;
    let recordedUpstreamUsd = false;
    if (cost && currency && /^[A-Z]{3}$/.test(currency) && Number.isFinite(cost.amount) && cost.amount >= 0) {
      amounts[currency] = (amounts[currency] ?? 0) + cost.amount;
      if (currency === "USD") recordedUpstreamUsd = true;
    }
    const searchFee = usage.searchCostAmount;
    if (
      typeof searchFee === "number" &&
      Number.isFinite(searchFee) &&
      searchFee > 0 &&
      !(recordedUpstreamUsd && cost && Math.abs(cost.amount - searchFee) < 1e-9)
    ) {
      amounts.USD = Math.round(((amounts.USD ?? 0) + searchFee) * 1_000_000) / 1_000_000;
    }
  }
}
