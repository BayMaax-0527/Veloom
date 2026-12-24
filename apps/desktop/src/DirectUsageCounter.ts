import type { MainRuntime } from "./MainRuntime.js";
import type { ProviderId } from "@veloom/shared/Types.js";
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

export function recordDirectTurnUsage(
  rt: MainRuntime,
  params: {
    sessionId: string;
    projectId: string;
    providerId: ProviderId;
    modelId: string | null;
    startedAt: number;
    totals: DirectUsageTotals;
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
      costsByCurrency: totals.costsByCurrency,
      searchCount: totals.searchCount,
      durationMs: Date.now() - params.startedAt,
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
    if (cost && currency && /^[A-Z]{3}$/.test(currency) && Number.isFinite(cost.amount) && cost.amount >= 0) {
      const amounts = receipt.costsByCurrency;
      amounts[currency] = (amounts[currency] ?? 0) + cost.amount;
    }
  }
}
