import type { ApiProtocol } from "./CoreTypes.js";

export type ModelFamily =
  | "openai"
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
  ...["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"].map(
    (id): ModelSpec => ({
      id,
      family: "openai",
      protocol: "openai-compatible",
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      supportsReasoning: true,
      supportsVision: true,
      supportsTools: true,
      thoughtLevels: ["low", "medium", "high", "xhigh", "max"],
    })
  ),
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
    id: "gpt-5-mini",
    family: "openai",
    protocol: "openai-compatible",
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["low", "medium", "high"],
    pricingPerMillionUsd: { input: 0.25, output: 2.0, cachedInput: 0.025 },
  },
  {
    id: "gpt-5-nano",
    family: "openai",
    protocol: "openai-compatible",
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["low", "medium", "high"],
    pricingPerMillionUsd: { input: 0.05, output: 0.4, cachedInput: 0.005 },
  },
  {
    id: "gpt-4.1",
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
    id: "gpt-4.1-mini",
    family: "openai",
    protocol: "openai-compatible",
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    supportsReasoning: false,
    supportsVision: true,
    supportsTools: true,
    pricingPerMillionUsd: { input: 0.4, output: 1.6, cachedInput: 0.1 },
  },
  {
    id: "gpt-4.1-nano",
    family: "openai",
    protocol: "openai-compatible",
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    supportsReasoning: false,
    supportsVision: true,
    supportsTools: true,
    pricingPerMillionUsd: { input: 0.1, output: 0.4, cachedInput: 0.025 },
  },
  {
    id: "gpt-4o",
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
    id: "gpt-4o-mini",
    family: "openai",
    protocol: "openai-compatible",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsReasoning: false,
    supportsVision: true,
    supportsTools: true,
    pricingPerMillionUsd: { input: 0.15, output: 0.6, cachedInput: 0.075 },
  },
  {
    id: "o3",
    family: "openai",
    protocol: "openai-compatible",
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["low", "medium", "high"],
    pricingPerMillionUsd: { input: 2.0, output: 8.0, cachedInput: 0.5 },
  },
  {
    id: "o3-mini",
    aliases: ["o4-mini"],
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

  // Google Gemini
  ...["gemini-3.8-flash", "gemini-4-carbon", "gemini-4-neon"].map(
    (id): ModelSpec => ({
      id,
      family: "gemini",
      protocol: "gemini",
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      supportsReasoning: true,
      supportsVision: true,
      supportsTools: true,
      thoughtLevels: id === "gemini-4-neon" ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"],
    })
  ),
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
  {
    id: "gemini-2.5-flash-lite",
    family: "gemini",
    protocol: "gemini",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsReasoning: true,
    supportsVision: true,
    supportsTools: true,
    thoughtLevels: ["off", "low", "medium", "high"],
    pricingPerMillionUsd: { input: 0.1, output: 0.4, cachedInput: 0.025 },
  },

  // DeepSeek
  {
    id: "deepseek-v4-pro",
    family: "deepseek",
    protocol: "openai-compatible",
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    supportsReasoning: true,
    supportsVision: false,
    supportsTools: true,
  },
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
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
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

const TIER_MODIFIER_TOKEN_RE = /(?:^|[-_:@])(?:mini|nano|lite|micro|tiny|flash|pro|ultra|max)(?:$|[-_:@])/i;
const REASONING_MODIFIER_TOKEN_RE = /(?:^|[-_:@])(?:reasoner|reasoning|thinking|r1)(?:$|[-_:@])/i;

function matchesPrefixWithBoundary(target: string, candidate: string, spec: ModelSpec): boolean {
  if (!target.startsWith(candidate)) return false;
  if (target.length === candidate.length) return true;
  const nextChar = target[candidate.length];
  // Require a strict token delimiter (never '.' or alphanumeric) so e.g.
  // "deepseek-v3.2-reasoner" cannot match "deepseek-v3" and "qwen2.50" cannot match "qwen2.5".
  if (nextChar !== "-" && nextChar !== "_" && nextChar !== ":" && nextChar !== "@") {
    return false;
  }
  const suffix = target.slice(candidate.length);
  // Prevent cheaper or distinct tier variants (e.g. "*-mini", "*-nano", "*-lite", "*-pro")
  // from inheriting an unrelated flagship tier's pricing or capabilities.
  if (TIER_MODIFIER_TOKEN_RE.test(suffix)) {
    return false;
  }
  // Prevent reasoning variants (e.g. "deepseek-v3-reasoner") from matching a non-reasoning spec.
  if (!spec.supportsReasoning && REASONING_MODIFIER_TOKEN_RE.test(suffix)) {
    return false;
  }
  return true;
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

  // 2. Longest token-boundary prefix match across canonical IDs and aliases
  let best: { spec: ModelSpec; len: number } | null = null;
  for (const spec of MODEL_REGISTRY) {
    const candidates = [spec.id, ...(spec.aliases ?? [])];
    for (const cand of candidates) {
      if (
        (matchesPrefixWithBoundary(normalized, cand, spec) || matchesPrefixWithBoundary(raw, cand, spec)) &&
        (!best || cand.length > best.len)
      ) {
        best = { spec, len: cand.length };
      }
    }
  }
  return best?.spec ?? null;
}

const VISION_MODEL_HINT_RE = /(?:^|[-_/.])(?:vl\d*|vision|omni|multimodal|pixtral|4v|4\.5v)(?:$|[-_/.])/i;

interface RuntimeDiscoveredModelMeta {
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
}

const MAX_RUNTIME_DISCOVERED_MODELS = 512;
const runtimeDiscoveredModels = new Map<string, RuntimeDiscoveredModelMeta>();

function normalizeRuntimeModelKey(modelId: string): string {
  return modelId.trim().toLowerCase();
}

export function registerDiscoveredModelMeta(
  modelId: string | null | undefined,
  meta: RuntimeDiscoveredModelMeta
): void {
  if (!modelId || !modelId.trim()) return;
  if (!meta.contextWindow && !meta.maxOutputTokens && meta.supportsVision === undefined) return;
  const key = normalizeRuntimeModelKey(modelId);
  const existing = runtimeDiscoveredModels.get(key) ?? {};
  const merged: RuntimeDiscoveredModelMeta = {
    ...existing,
    ...(typeof meta.contextWindow === "number" && meta.contextWindow > 0
      ? { contextWindow: meta.contextWindow }
      : {}),
    ...(typeof meta.maxOutputTokens === "number" && meta.maxOutputTokens > 0
      ? { maxOutputTokens: meta.maxOutputTokens }
      : {}),
    ...(meta.supportsVision !== undefined ? { supportsVision: meta.supportsVision } : {}),
  };
  if (runtimeDiscoveredModels.size >= MAX_RUNTIME_DISCOVERED_MODELS && !runtimeDiscoveredModels.has(key)) {
    const oldest = runtimeDiscoveredModels.keys().next();
    if (!oldest.done) runtimeDiscoveredModels.delete(oldest.value);
  }
  runtimeDiscoveredModels.delete(key);
  runtimeDiscoveredModels.set(key, merged);
}

export function modelSupportsVision(modelId: string | null | undefined): boolean | null {
  if (!modelId || !modelId.trim()) return null;
  const discovered = runtimeDiscoveredModels.get(normalizeRuntimeModelKey(modelId));
  if (discovered?.supportsVision !== undefined) return discovered.supportsVision;
  if (VISION_MODEL_HINT_RE.test(modelId.trim())) return true;
  const spec = findModelSpec(modelId);
  return spec ? spec.supportsVision : null;
}

export function resolveModelContextWindow(modelId: string | null | undefined, fallback = 128_000): number {
  if (modelId && modelId.trim()) {
    const discovered = runtimeDiscoveredModels.get(normalizeRuntimeModelKey(modelId));
    if (discovered?.contextWindow && discovered.contextWindow > 0) return discovered.contextWindow;
  }
  return findModelSpec(modelId)?.contextWindow ?? fallback;
}

export function resolveModelThoughtLevels(
  modelId: string | null | undefined,
  protocol?: ApiProtocol
): string[] {
  const spec = findModelSpec(modelId);
  if (spec?.thoughtLevels) return [...spec.thoughtLevels];
  if (protocol === "gemini") {
    return ["off", "low", "medium", "high"];
  }
  return [];
}

export interface EstimateModelCostOptions {
  /**
   * OpenAI Chat Completions, Responses API, and DeepSeek include reasoning tokens inside
   * `outputTokens` (`completion_tokens` / `output_tokens`). Gemini excludes `thoughtsTokenCount`
   * from `candidatesTokenCount` (default `false` preserves backward compatibility).
   */
  thoughtTokensIncludedInOutput?: boolean;
  /** Skip cloud USD estimation when the request targets a local loopback endpoint. */
  baseUrl?: string | null;
}

function isLocalLoopbackBaseUrl(baseUrl?: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "::1" || host === "[::1]") return true;
    return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
      host
    );
  } catch {
    return false;
  }
}

export function estimateModelCostUsd(
  modelId: string | null | undefined,
  usage: { inputTokens: number; outputTokens: number; thoughtTokens?: number; cachedTokens?: number },
  options?: EstimateModelCostOptions
): number | null {
  if (isLocalLoopbackBaseUrl(options?.baseUrl)) return null;
  const pricing = findModelSpec(modelId)?.pricingPerMillionUsd;
  if (!pricing) return null;
  const totalInput = Math.max(0, usage.inputTokens);
  const cached = Math.max(0, Math.min(totalInput, usage.cachedTokens ?? 0));
  const uncachedInput = totalInput - cached;
  // Reasoning/thinking tokens are billed at the output token rate. Only add them separately
  // when the upstream protocol reports them outside `outputTokens` (e.g. Gemini).
  const rawOutput = Math.max(0, usage.outputTokens);
  const extraThoughts = options?.thoughtTokensIncludedInOutput ? 0 : Math.max(0, usage.thoughtTokens ?? 0);
  const output = rawOutput + extraThoughts;
  const cachedRate = pricing.cachedInput ?? pricing.input;
  const usd = (uncachedInput * pricing.input + cached * cachedRate + output * pricing.output) / 1_000_000;
  return Number.isFinite(usd) ? Math.round(usd * 1_000_000) / 1_000_000 : null;
}
