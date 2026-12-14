import type * as acp from "@agentclientprotocol/sdk";
import type { UsageInfo } from "../../../packages/shared/src/Types.js";

export function extractAcpPromptUsage(
  result: acp.PromptResponse,
  fallback: UsageInfo | null
): {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedTokens: number;
  totalTokens: number;
  contextUsed: number;
  contextSize: number;
  costAmount: number | null;
  costCurrency: string | null;
  tokensReported: boolean;
} {
  const promptUsage = (
    result as {
      usage?: {
        totalTokens?: number;
        inputTokens?: number;
        outputTokens?: number;
        thoughtTokens?: number | null;
        cachedReadTokens?: number | null;
        cachedWriteTokens?: number | null;
      } | null;
    }
  ).usage;
  const inputTokens = promptUsage?.inputTokens ?? fallback?.inputTokens ?? 0;
  const outputTokens = promptUsage?.outputTokens ?? fallback?.outputTokens ?? 0;
  const thoughtTokens = promptUsage?.thoughtTokens ?? fallback?.thoughtTokens ?? 0;
  const cachedTokens =
    (promptUsage?.cachedReadTokens ?? 0) + (promptUsage?.cachedWriteTokens ?? 0) ||
    (fallback?.cachedTokens ?? 0);
  const totalTokens =
    promptUsage?.totalTokens ?? fallback?.totalTokens ?? inputTokens + outputTokens + thoughtTokens;
  return {
    inputTokens,
    outputTokens,
    thoughtTokens,
    cachedTokens,
    totalTokens,
    tokensReported: [
      promptUsage?.totalTokens,
      promptUsage?.inputTokens,
      promptUsage?.outputTokens,
      promptUsage?.thoughtTokens,
      fallback?.totalTokens,
      fallback?.inputTokens,
      fallback?.outputTokens,
      fallback?.thoughtTokens,
    ].some((value) => value != null),
    contextUsed: fallback?.used ?? 0,
    contextSize: fallback?.size ?? 0,
    costAmount: fallback?.cost?.amount ?? null,
    costCurrency: fallback?.cost?.currency ?? null,
  };
}
