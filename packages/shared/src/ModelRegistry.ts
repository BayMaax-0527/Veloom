import type { ApiProtocol } from "./CoreTypes.js";

export type ModelFamily =
  | "openai"
  | "anthropic"
  | "gemini"
  | "deepseek"
  | "qwen"
  | "moonshot"
  | "zhipu"
  | "doubao"
  | "minimax"
  | "hunyuan"
  | "stepfun"
  | "xai"
  | "mistral"
  | "local";

export interface ModelPricingPerMillionUsd {
  input: number;
  output: number;
  cachedInput?: number;
}

export interface ModelSpec {
  id: string;
  aliases?: readonly string[];
  family: ModelFamily;
  protocol: ApiProtocol;
  contextWindow: number;
  maxOutputTokens: number;
  supportsReasoning: boolean;
  supportsVision: boolean;
  supportsTools: boolean;
  thoughtLevels?: readonly string[];
  pricingPerMillionUsd?: ModelPricingPerMillionUsd;
}

/**
 * Single Source of Truth for canonical LLM model capabilities, context windows,
 * reasoning levels, and reference USD pricing across Veloom desktop, gateway, and UI.
 */
export const MODEL_REGISTRY: readonly ModelSpec[] = [
  // OpenAI
  {
    id: "gpt-5",
    aliases: ["gpt-5-chat", "gpt-5-codex"],
    family: "openai",
    protocol: "openai-compatible",
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["low", "medium", "high"],
    pricingPerMillionUsd: { input: 1.25, output: 10.0, cachedInput: 0.125 },
  },
  {
    id: "gpt-4.1",
    aliases: ["gpt-4.1-mini", "gpt-4.1-nano"],
    family: "openai",
    protocol: "openai-compatible",
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    supportsReasoning: false,
    supportsVision: true,
    supportsTools: true,
    pricingPerMillionUsd: { input: 2.0, output: 8.0, cachedInput: 0.5 },
  },
  {
    id: "gpt-4o",
    aliases: ["gpt-4o-mini"],
    family: "openai",
    protocol: "openai-compatible",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsReasoning: false,
    supportsVision: true,
    supportsTools: true,
    pricingPerMillionUsd: { input: 2.5, output: 10.0, cachedInput: 1.25 },
  },
  {
    id: "o3-mini",
    aliases: ["o3", "o4-mini"],
    family: "openai",
    protocol: "openai-compatible",
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["low", "medium", "high"],
    pricingPerMillionUsd: { input: 1.1, output: 4.4, cachedInput: 0.55 },
  },

  // Anthropic Claude
  {
    id: "claude-sonnet-4-5",
    aliases: ["claude-sonnet-4", "claude-4-sonnet"],
    family: "anthropic",
    protocol: "anthropic",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["off", "low", "medium", "high"],
    pricingPerMillionUsd: { input: 3.0, output: 15.0, cachedInput: 0.3 },
  },
  {
    id: "claude-opus-4-1",
    aliases: ["claude-opus-4", "claude-4-opus"],
    family: "anthropic",
    protocol: "anthropic",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["off", "low", "medium", "high"],
    pricingPerMillionUsd: { input: 15.0, output: 75.0, cachedInput: 1.5 },
  },
  {
    id: "claude-3-7-sonnet",
    aliases: ["claude-3-7-sonnet-latest", "claude-3-5-sonnet"],
    family: "anthropic",
    protocol: "anthropic",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["off", "low", "medium", "high"],
    pricingPerMillionUsd: { input: 3.0, output: 15.0, cachedInput: 0.3 },
  },
  {
    id: "claude-haiku-4-5",
    aliases: ["claude-3-5-haiku"],
    family: "anthropic",
    protocol: "anthropic",
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsReasoning: false,
    supportsVision: true,
    supportsTools: true,
    pricingPerMillionUsd: { input: 0.8, output: 4.0, cachedInput: 0.08 },
  },

  // Google Gemini
  {
    id: "gemini-2.5-pro",
    aliases: ["gemini-3.1-pro"],
    family: "gemini",
    protocol: "gemini",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["low", "medium", "high"],
    pricingPerMillionUsd: { input: 1.25, output: 10.0, cachedInput: 0.31 },
  },
  {
    id: "gemini-3-pro",
    family: "gemini",
    protocol: "gemini",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["low", "high"],
    pricingPerMillionUsd: { input: 2.0, output: 12.0, cachedInput: 0.5 },
  },
  {
    id: "gemini-3-flash",
    aliases: ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-3.6-flash"],
    family: "gemini",
    protocol: "gemini",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["minimal", "low", "medium", "high"],
    pricingPerMillionUsd: { input: 0.15, output: 0.6, cachedInput: 0.0375 },
  },
  {
    id: "gemini-2.5-flash",
    aliases: ["gemini-2.5-flash-lite"],
    family: "gemini",
    protocol: "gemini",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["off", "low", "medium", "high"],
    pricingPerMillionUsd: { input: 0.15, output: 0.6, cachedInput: 0.0375 },
  },

  // DeepSeek
  {
    id: "deepseek-chat",
    aliases: ["deepseek-v3", "deepseek-ai/deepseek-v3"],
    family: "deepseek",
    protocol: "openai-compatible",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsReasoning: false,
    supportsVision: false,
    supportsTools: true,
    pricingPerMillionUsd: { input: 0.27, output: 1.1, cachedInput: 0.07 },
  },
  {
    id: "deepseek-reasoner",
    aliases: ["deepseek-r1", "deepseek-ai/deepseek-r1"],
    family: "deepseek",
    protocol: "openai-compatible",
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    supportsReasoning: true,
    supportsVision: false,
    supportsTools: true,
    pricingPerMillionUsd: { input: 0.55, output: 2.19, cachedInput: 0.14 },
  },
  {
    id: "deepseek-flash",
    aliases: ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1214", "deepseek-ai/deepseek-v4.1-flash-1214"],
    family: "deepseek",
    protocol: "openai-compatible",
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["low", "medium", "high"],
    pricingPerMillionUsd: { input: 0.28, output: 1.1, cachedInput: 0.07 },
  },

  // Domestic & Global mainstream families
  {
    id: "qwen-max",
    aliases: ["qwen-plus", "qwen-turbo", "qwq-plus", "qwen2.5"],
    family: "qwen",
    protocol: "openai-compatible",
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
  },
  {
    id: "kimi-k2",
    aliases: ["moonshot-v1-128k"],
    family: "moonshot",
    protocol: "openai-compatible",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsReasoning: false,
    supportsVision: true,
    supportsTools: true,
  },
  {
    id: "glm-4.5",
    aliases: ["glm-4.5-air", "glm-4-plus"],
    family: "zhipu",
    protocol: "openai-compatible",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
  },
  {
    id: "doubao-seed-1-6",
    family: "doubao",
    protocol: "openai-compatible",
    contextWindow: 256_000,
    maxOutputTokens: 16_384,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
  },
  {
    id: "minimax-m1",
    aliases: ["minimax-text-01"],
    family: "minimax",
    protocol: "openai-compatible",
    contextWindow: 1_000_000,
    maxOutputTokens: 16_384,
    supportsReasoning: true,
    supportsVision: false,
    supportsTools: true,
  },
  {
    id: "hunyuan-t1",
    aliases: ["hunyuan-turbos"],
    family: "hunyuan",
    protocol: "openai-compatible",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsReasoning: true,
    supportsVision: false,
    supportsTools: true,
  },
  {
    id: "step-2-16k",
    aliases: ["step-1-8k"],
    family: "stepfun",
    protocol: "openai-compatible",
    contextWindow: 16_384,
    maxOutputTokens: 8_192,
    supportsReasoning: false,
    supportsVision: true,
    supportsTools: true,
  },
  {
    id: "grok-3",
    aliases: ["grok-3-mini"],
    family: "xai",
    protocol: "openai-compatible",
    contextWindow: 131_072,
    maxOutputTokens: 16_384,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
  },
  {
    id: "mistral-large",
    aliases: ["codestral"],
    family: "mistral",
    protocol: "openai-compatible",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsReasoning: false,
    supportsVision: false,
    supportsTools: true,
  },
];

export function normalizeModelKey(rawModelId: string): string {
  const lower = rawModelId.trim().toLowerCase();
  if (!lower) return "";
  // Strip aggregator/provider namespaces (e.g. "openai/gpt-4.1", "models/gemini-2.5-pro")
  const slashIdx = lower.lastIndexOf("/");
  const bare = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
  // Strip trailing date / latest / preview tags (e.g. "-20250514", "-0711-preview", "-latest")
  return bare.replace(/-(?:(?:20\d{6}|\d{4,6})|(?:preview|exp)(?:-\d+)*|latest)$/i, "");
}

export function findModelSpec(modelId: string | null | undefined): ModelSpec | null {
  if (!modelId || !modelId.trim()) return null;
  const raw = modelId.trim().toLowerCase();
  const normalized = normalizeModelKey(raw);

  // 1. Exact ID or alias match
  for (const spec of MODEL_REGISTRY) {
    if (spec.id === raw || spec.id === normalized) return spec;
    if (spec.aliases?.some((a) => a === raw || a === normalized)) return spec;
  }

  // 2. Longest prefix match across canonical IDs and aliases
  let best: { spec: ModelSpec; len: number } | null = null;
  for (const spec of MODEL_REGISTRY) {
    const candidates = [spec.id, ...(spec.aliases ?? [])];
    for (const cand of candidates) {
      if ((normalized.startsWith(cand) || raw.startsWith(cand)) && (!best || cand.length > best.len)) {
        best = { spec, len: cand.length };
      }
    }
  }
  return best?.spec ?? null;
}

const VISION_MODEL_HINT_RE = /(?:^|[-_/.])(?:vl\d*|vision|omni|multimodal|pixtral|4v|4\.5v)(?:$|[-_/.])/i;

export function modelSupportsVision(modelId: string | null | undefined): boolean | null {
  if (!modelId || !modelId.trim()) return null;
  if (VISION_MODEL_HINT_RE.test(modelId.trim())) return true;
  const spec = findModelSpec(modelId);
  return spec ? spec.supportsVision : null;
}

export function resolveModelContextWindow(modelId: string | null | undefined, fallback = 128_000): number {
  return findModelSpec(modelId)?.contextWindow ?? fallback;
}

export function resolveModelThoughtLevels(
  modelId: string | null | undefined,
  protocol?: ApiProtocol
): string[] {
  const spec = findModelSpec(modelId);
  if (spec?.thoughtLevels) return [...spec.thoughtLevels];
  if (protocol === "anthropic" || protocol === "gemini") {
    return ["off", "low", "medium", "high"];
  }
  return [];
}

export function estimateModelCostUsd(
  modelId: string | null | undefined,
  usage: { inputTokens: number; outputTokens: number; cachedTokens?: number }
): number | null {
  const pricing = findModelSpec(modelId)?.pricingPerMillionUsd;
  if (!pricing) return null;
  const totalInput = Math.max(0, usage.inputTokens);
  const cached = Math.max(0, Math.min(totalInput, usage.cachedTokens ?? 0));
  const uncachedInput = totalInput - cached;
  const output = Math.max(0, usage.outputTokens);
  const cachedRate = pricing.cachedInput ?? pricing.input;
  const usd = (uncachedInput * pricing.input + cached * cachedRate + output * pricing.output) / 1_000_000;
  return Number.isFinite(usd) ? Math.round(usd * 1_000_000) / 1_000_000 : null;
}
