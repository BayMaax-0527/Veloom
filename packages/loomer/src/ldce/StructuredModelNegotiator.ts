import type { CompiledOutputContract } from "./JsonSchemaTargets.js";
import { extractStructuredJson, isContextOverflowError, type Request } from "./Primitives.js";

export type ModelProtocol = "openai-compatible" | "gemini";
export type StructuredTier = "tier_a" | "tier_a2" | "tier_b" | "tier_c";
export type StructuredTierEnvMode = "auto" | "tier_a" | "tier_b" | "tier_c";
export type GeminiThinkingConfig = { thinkingBudget: number } | { thinkingLevel: string };

export interface ReportedCharge {
  amount: number;
  currency: string;
}

export const STRUCTURED_NEGOTIATION_MAX_ROUNDS = 6;

const MAX_ERROR_SNIPPET_BYTES = 4096;
const MAX_STRUCTURED_CAP_ENTRIES = 256;
const structuredTierCache = new Map<string, StructuredTier>();
const learnedMaxOutputTokens = new Map<string, number>();
const streamRequiredEndpoints = new Set<string>();

const GEMINI_THINKING_BUDGETS = new Map([
  ["low", 1024],
  ["medium", 8192],
  ["high", 16384],
]);
const GEMINI_STANDARD_LEVELS = ["low", "medium", "high"];
const GEMINI_WITH_MINIMAL = ["minimal", ...GEMINI_STANDARD_LEVELS];
const GEMINI_WITH_EXTRA_HIGH = [...GEMINI_STANDARD_LEVELS, "xhigh"];
const GEMINI_NATIVE_LEVELS = new Map<string, string[]>([
  ["gemini-3-pro", ["low", "high"]],
  ["gemini-3-flash", GEMINI_WITH_MINIMAL],
  ["gemini-3.1-pro", GEMINI_STANDARD_LEVELS],
  ["gemini-3.1-flash-lite", GEMINI_WITH_MINIMAL],
  ["gemini-3.5-flash-lite", GEMINI_WITH_MINIMAL],
  ["gemini-3.6-flash", GEMINI_WITH_MINIMAL],
  ["gemini-3.8-flash", GEMINI_STANDARD_LEVELS],
  ["gemini-4-carbon", GEMINI_STANDARD_LEVELS],
  ["gemini-4-argon", GEMINI_STANDARD_LEVELS],
  ["gemini-4-neon", GEMINI_WITH_EXTRA_HIGH],
  ["gemini-4-hydrogen", GEMINI_WITH_EXTRA_HIGH],
]);

export function geminiThinkingConfig(
  modelId: string,
  choice: string | null
): GeminiThinkingConfig | undefined {
  if (!choice) return undefined;
  const level = choice.trim().toLowerCase();
  const model = modelId
    .toLowerCase()
    .replace(/^models\//, "")
    .replace(/-(?:(?:preview|exp)(?:-\d+)*|latest|\d{3})$/, "");
  if (["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro"].includes(model)) {
    if (model !== "gemini-2.5-pro" && ["off", "none", "disabled"].includes(level)) {
      return { thinkingBudget: 0 };
    }
    const budget = GEMINI_THINKING_BUDGETS.get(level);
    return budget === undefined ? undefined : { thinkingBudget: budget };
  }
  const futureGeminiThinking = /^gemini-(?:[4-9]|[1-9]\d)(?:[-.]|$)/.test(model);
  const levels = model.startsWith("gemini-")
    ? (GEMINI_NATIVE_LEVELS.get(model) ?? (futureGeminiThinking ? GEMINI_WITH_MINIMAL : undefined))
    : ["minimal", ...GEMINI_WITH_EXTRA_HIGH];
  return levels?.includes(level) ? { thinkingLevel: level.toUpperCase() } : undefined;
}

export function normalizeEndpointKey(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return rawUrl.trim().toLowerCase().slice(0, 128) || "unknown";
  }
}

export function endpointModelCacheKey(baseUrl: string, protocol: ModelProtocol, model: string): string {
  return `${protocol}|${normalizeEndpointKey(baseUrl)}|${model.trim().toLowerCase()}`;
}

export function getLearnedMaxOutputTokens(capKey: string): number | undefined {
  return learnedMaxOutputTokens.get(capKey);
}

export function setLearnedMaxOutputTokens(capKey: string, maxTokens: number): void {
  if (Number.isSafeInteger(maxTokens) && maxTokens >= 512) {
    learnedMaxOutputTokens.delete(capKey);
    learnedMaxOutputTokens.set(capKey, maxTokens);
    while (learnedMaxOutputTokens.size > MAX_STRUCTURED_CAP_ENTRIES) {
      const oldest = learnedMaxOutputTokens.keys().next();
      if (oldest.done) break;
      learnedMaxOutputTokens.delete(oldest.value);
    }
  }
}

export function isStreamPreferredForEndpoint(capKey: string): boolean {
  return streamRequiredEndpoints.has(capKey);
}

export function markStreamPreferredForEndpoint(capKey: string): void {
  streamRequiredEndpoints.delete(capKey);
  streamRequiredEndpoints.add(capKey);
  while (streamRequiredEndpoints.size > MAX_STRUCTURED_CAP_ENTRIES) {
    const oldest = streamRequiredEndpoints.values().next();
    if (oldest.done) break;
    streamRequiredEndpoints.delete(oldest.value);
  }
}

export function clearLearnedModelEndpointCaps(): void {
  learnedMaxOutputTokens.clear();
  streamRequiredEndpoints.clear();
}

export function getCachedStructuredTier(capKey: string): StructuredTier | undefined {
  const hit = structuredTierCache.get(capKey);
  if (hit === undefined) return undefined;
  structuredTierCache.delete(capKey);
  structuredTierCache.set(capKey, hit);
  return hit;
}

export function setCachedStructuredTier(capKey: string, tier: StructuredTier): void {
  structuredTierCache.delete(capKey);
  structuredTierCache.set(capKey, tier);
  while (structuredTierCache.size > MAX_STRUCTURED_CAP_ENTRIES) {
    const oldest = structuredTierCache.keys().next();
    if (oldest.done) break;
    structuredTierCache.delete(oldest.value);
  }
}

export function clearStructuredTierCache(capKey?: string): void {
  if (capKey === undefined) {
    structuredTierCache.clear();
    return;
  }
  structuredTierCache.delete(capKey);
}

export function readStructuredTierEnvOverride(
  env: Record<string, string | undefined> = process.env,
  envVarName = "LOOMER_STRUCTURED_TIER"
): StructuredTierEnvMode {
  const raw = env[envVarName]?.trim().toLowerCase();
  if (raw === "tier_a" || raw === "tier_b" || raw === "tier_c" || raw === "auto") {
    return raw;
  }
  return "auto";
}

export function resolveInitialStructuredTier(
  protocol: ModelProtocol,
  capKey: string,
  env: Record<string, string | undefined> = process.env,
  envVarName = "LOOMER_STRUCTURED_TIER"
): { tier: StructuredTier; cacheable: boolean } {
  const override = readStructuredTierEnvOverride(env, envVarName);
  if (override !== "auto") {
    return { tier: override, cacheable: false };
  }
  const cached = getCachedStructuredTier(capKey);
  if (!cached) return { tier: "tier_a", cacheable: true };
  if (protocol === "openai-compatible" && cached === "tier_a2") {
    return { tier: "tier_b", cacheable: true };
  }
  return { tier: cached, cacheable: true };
}

/** Read a small bounded prefix of an HTTP error body for classification only. Never persist raw bodies. */
export async function readBoundedErrorText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_SNIPPET_BYTES) {
      const part = await reader.read().catch(() => ({ done: true as const, value: undefined }));
      if (part.done || !part.value) break;
      const remain = MAX_ERROR_SNIPPET_BYTES - total;
      const slice = part.value.byteLength > remain ? part.value.subarray(0, remain) : part.value;
      chunks.push(slice);
      total += slice.byteLength;
      if (part.value.byteLength >= remain) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // Reader already released
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

export function normalizeStructuredReplyText(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return rawText;
  try {
    JSON.parse(trimmed);
    return rawText;
  } catch {
    if (!trimmed.includes("{") && !trimmed.includes("[")) return rawText;
    const extracted = extractStructuredJson<unknown>(trimmed);
    return extracted.ok ? JSON.stringify(extracted.value) : rawText;
  }
}

/**
 * Extract an explicit per-request charge amount AND 3-letter ISO currency code
 * from a provider usage envelope. Never infers pricing from token counts.
 */
export function reportedCharge(raw: unknown): ReportedCharge | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const usage = raw as Record<string, unknown>;
  if (usage.cumulative || usage.cost_type === "cumulative") return null;
  const amounts: unknown[] = [];
  const currencies: unknown[] = [];
  if ("cost_usd" in usage) {
    amounts.push(usage.cost_usd);
    currencies.push("USD");
  }
  if ("cost" in usage) {
    const cost = usage.cost;
    if (cost && typeof cost === "object" && !Array.isArray(cost)) {
      const item = cost as Record<string, unknown>;
      if (item.cumulative || item.cost_type === "cumulative") return null;
      if ("amount" in item) amounts.push(item.amount);
      if ("currency" in item) currencies.push(item.currency);
    } else {
      amounts.push(cost);
    }
  }
  if ("cost_amount" in usage) amounts.push(usage.cost_amount);
  if ("cost_currency" in usage) currencies.push(usage.cost_currency);
  if ("currency" in usage) currencies.push(usage.currency);
  const amount = amounts[0];
  if (
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount < 0 ||
    amounts.some((n) => n !== amount)
  ) {
    return null;
  }
  const normalize = (value: unknown) =>
    typeof value === "string" && /^[a-z]{3}$/i.test(value.trim()) ? value.trim().toUpperCase() : "";
  const currency = normalize(currencies[0]);
  if (!currency || currencies.some((c) => normalize(c) !== currency)) return null;
  return { amount, currency };
}

const DISABLED_THOUGHT_LEVELS = new Set(["none", "off", "disabled"]);
const NON_THINKING_THOUGHT_LEVELS = new Set(["none", "off", "disabled", "minimal"]);
const NATIVE_OPENAI_REASONING_MODEL_RE =
  /^(?:o[134](?:[-_.:]|$)|gpt-[56](?:[-_.:]|$)|deepseek-(?:r1|reasoner)(?:[-_.:]|$)|qwq(?:[-_.:]|$))/i;
const OPENAI_MAX_COMPLETION_TOKENS_MODEL_RE = /^(?:o[134]|gpt-[56])(?:$|[-_.:])/i;

function stripModelNamespace(model: string): string {
  const lower = model.trim().toLowerCase();
  const slashIdx = lower.lastIndexOf("/");
  return slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
}

export function isNativeOpenAiReasoningModel(model: string): boolean {
  return NATIVE_OPENAI_REASONING_MODEL_RE.test(stripModelNamespace(model));
}

export function usesMaxCompletionTokens(model: string): boolean {
  return OPENAI_MAX_COMPLETION_TOKENS_MODEL_RE.test(stripModelNamespace(model));
}

export function isGeminiThinkingActive(thinkingConfig: GeminiThinkingConfig | undefined): boolean {
  if (!thinkingConfig) return false;
  if ("thinkingBudget" in thinkingConfig) {
    return thinkingConfig.thinkingBudget !== 0;
  }
  const level = thinkingConfig.thinkingLevel.trim().toUpperCase();
  return level !== "" && level !== "MINIMAL" && level !== "OFF" && level !== "NONE" && level !== "DISABLED";
}

export function hasNativeIndependentThinking(options: {
  protocol: ModelProtocol;
  model: string;
  thoughtLevel?: string | null;
  includeThinking: boolean;
}): boolean {
  const { protocol, model, thoughtLevel, includeThinking } = options;
  const normLevel = thoughtLevel?.trim().toLowerCase() ?? "";
  if (protocol === "gemini") {
    if (!includeThinking) return false;
    const cfg = geminiThinkingConfig(model, thoughtLevel ?? null);
    return isGeminiThinkingActive(cfg);
  }
  const thinkingDisabled = normLevel !== "" && NON_THINKING_THOUGHT_LEVELS.has(normLevel);
  if (thinkingDisabled) return false;
  const activeReasoningEffort =
    includeThinking && normLevel !== "" && !DISABLED_THOUGHT_LEVELS.has(normLevel);
  return activeReasoningEffort || isNativeOpenAiReasoningModel(model);
}

export function shouldInjectStructuredRationale(options: {
  contract: CompiledOutputContract;
  protocol: ModelProtocol;
  model: string;
  thoughtLevel?: string | null;
  includeThinking: boolean;
}): boolean {
  if (!options.contract.complexReasoning) return false;
  return !hasNativeIndependentThinking(options);
}

type JsonNode = Record<string, unknown>;
const isJsonNode = (v: unknown): v is JsonNode => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isNullSchemaNode = (v: unknown): boolean => isJsonNode(v) && v.type === "null";
const GEMINI_SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean"]);

/**
 * Convert a compiled `geminiJsonSchema` to Gemini REST v1beta `responseSchema` proto format
 * (Tier A2 fallback when an endpoint does not recognize `responseJsonSchema`).
 * Preserves ALL multi-branch `anyOf` object unions AND `propertyOrdering` on every object
 * while stripping proto-unsupported `additionalProperties` and `{ type: "null" }` branches.
 */
export function toGeminiResponseSchema(raw: unknown, depth = 0): Record<string, unknown> {
  if (!isJsonNode(raw) || depth > 16) return { type: "string" };
  const desc =
    typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : undefined;

  if (Array.isArray(raw.anyOf) && raw.anyOf.length > 0) {
    const hasNull = raw.anyOf.some((branch) => isNullSchemaNode(branch));
    const nonNull = raw.anyOf.filter((branch) => !isNullSchemaNode(branch));
    if (nonNull.length === 0) {
      return { type: "string", nullable: true, ...(desc ? { description: desc } : {}) };
    }
    if (nonNull.length === 1) {
      const inner = toGeminiResponseSchema(nonNull[0], depth + 1);
      if (Array.isArray(inner.anyOf)) return inner;
      return {
        ...inner,
        ...(hasNull ? { nullable: true } : {}),
        ...(desc && !inner.description ? { description: desc } : {}),
      };
    }
    return {
      anyOf: nonNull.map((branch) => toGeminiResponseSchema(branch, depth + 1)),
    };
  }

  if (raw.type === "null") {
    return { type: "string", nullable: true, ...(desc ? { description: desc } : {}) };
  }

  let typeStr = typeof raw.type === "string" ? raw.type.toLowerCase() : "";
  if (!typeStr) {
    if (isJsonNode(raw.properties)) typeStr = "object";
    else if (raw.items !== undefined) typeStr = "array";
    else typeStr = "string";
  }
  const normalizedType = GEMINI_SCHEMA_TYPES.has(typeStr) ? typeStr : "string";
  const out: JsonNode = { type: normalizedType };
  let outDesc = desc;

  if (Array.isArray(raw.enum) && raw.enum.length > 0) {
    if (normalizedType === "string") {
      out.enum = [...new Set(raw.enum.map((v) => String(v)))];
    } else {
      const allowed = `allowed: ${raw.enum.map((v) => String(v)).join(", ")}`;
      outDesc = outDesc ? `${outDesc} (${allowed})` : allowed;
    }
  }
  if (outDesc) out.description = outDesc;

  if (normalizedType === "object") {
    if (isJsonNode(raw.properties)) {
      const propsOut: JsonNode = {};
      for (const [k, v] of Object.entries(raw.properties)) {
        propsOut[k] = toGeminiResponseSchema(v, depth + 1);
      }
      const propKeys = Object.keys(propsOut);
      if (propKeys.length > 0) {
        out.properties = propsOut;
        const ordering = Array.isArray(raw.propertyOrdering)
          ? raw.propertyOrdering.filter(
              (k): k is string => typeof k === "string" && Object.hasOwn(propsOut, k)
            )
          : propKeys;
        if (ordering.length > 0) out.propertyOrdering = ordering;
        if (Array.isArray(raw.required)) {
          const req = raw.required.filter(
            (r): r is string => typeof r === "string" && Object.hasOwn(propsOut, r)
          );
          if (req.length > 0) out.required = req;
        }
      }
    }
  } else if (normalizedType === "array") {
    out.items = raw.items !== undefined ? toGeminiResponseSchema(raw.items, depth + 1) : { type: "string" };
  }

  return out;
}

export function appendCompactDslToInput(input: string, compactDsl: string): string {
  return [
    input,
    "",
    "<output_contract>",
    "Respond ONLY with a single valid JSON object matching this exact TypeScript schema (no markdown fences or commentary):",
    compactDsl,
    "</output_contract>",
  ].join("\n");
}

export function parseMaxTokensLimitFromError(errText: string, currentMax?: number): number | null {
  if (!errText || !/max_(?:completion_)?tokens/i.test(errText) || isContextOverflowError(errText)) {
    return null;
  }
  if (!/(?:exceed|greater|maximum|limit|at most|must be <=|range|should be|<=|>)/i.test(errText)) {
    return null;
  }
  const matched =
    errText.match(/(?:<=|at most|maximum(?:\s+allowed)?(?:\s+is)?|limit(?:\s+of)?)\s*:?\s*(\d{3,6})/i) ??
    errText.match(/max_(?:completion_)?tokens\s*[:=]\s*\d+\s*>\s*(\d{3,6})/i) ??
    errText.match(/\[\s*1\s*,\s*(\d{3,6})\s*\]/i);
  const parsed = matched?.[1] ? Number(matched[1]) : Number.NaN;
  if (Number.isSafeInteger(parsed) && parsed >= 1024 && (currentMax === undefined || parsed < currentMax)) {
    return parsed;
  }
  if (currentMax !== undefined) {
    if (currentMax > 16384) return 16384;
    if (currentMax > 8192) return 8192;
    if (currentMax > 4096) return 4096;
  }
  return null;
}

export function isStreamRequiredHttpError(errText: string): boolean {
  if (!errText || isContextOverflowError(errText)) return false;
  return /\bstream(?:ing)?\b[^.\n]{0,64}\b(?:true|required|must|only)\b/i.test(errText);
}

export function isStreamUnsupportedHttpError(errText: string): boolean {
  if (!errText || isContextOverflowError(errText)) return false;
  return /\bstream(?:ing)?\b[^.\n]{0,64}\b(?:false|unsupported|not supported|disallowed|forbidden)\b/i.test(
    errText
  );
}

export function isStreamOptionsUnsupportedError(errText: string): boolean {
  if (!errText || isContextOverflowError(errText)) return false;
  return /\b(?:stream_options|include_usage)\b/i.test(errText);
}

export function isGatewayTimeoutStatus(status: number): boolean {
  return status === 504 || status === 524;
}

export function isNonStreamingTimeoutDrop(error: unknown): boolean {
  if (!error || !(error instanceof Error)) return false;
  if (error.name === "AbortError") return false;
  const msg = `${error.name} ${error.message}`;
  if (
    /\b(UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|HeadersTimeoutError|ETIMEDOUT|socket hang up|other side closed)\b/i.test(
      msg
    )
  ) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return Boolean(cause && cause !== error && isNonStreamingTimeoutDrop(cause));
}

export function isOpenAiStructuredOutputError(errText: string): boolean {
  if (!errText || isContextOverflowError(errText)) return false;
  return /\b(?:response_format|json_schema|json_object|structured[\s_-]?output|strict\s*schema|additionalProperties|schema)\b/i.test(
    errText
  );
}

export function isOpenAiReasoningEffortError(errText: string): boolean {
  if (!errText || isContextOverflowError(errText)) return false;
  return /\b(?:reasoning_effort|reasoning[\s._-]effort|reasoning\s+(?:parameter|is\s+not\s+supported|unsupported))\b/i.test(
    errText
  );
}

export function isGeminiResponseJsonSchemaError(errText: string): boolean {
  if (!errText || isContextOverflowError(errText)) return false;
  return /\b(?:responseJsonSchema|response_json_schema)\b/i.test(errText);
}

export function isGeminiStructuredSchemaError(errText: string): boolean {
  if (!errText || isContextOverflowError(errText)) return false;
  return /\b(?:responseJsonSchema|response_json_schema|responseSchema|response_schema|propertyOrdering|property_ordering|responseMimeType|response_mime_type|additionalProperties|schema|anyOf|too\s+many\s+states)\b/i.test(
    errText
  );
}

export function isGeminiMimeTypeError(errText: string): boolean {
  if (!errText || isContextOverflowError(errText)) return false;
  return /\b(?:responseMimeType|response_mime_type|application\/json)\b/i.test(errText);
}

export function isGeminiThinkingError(errText: string): boolean {
  if (!errText || isContextOverflowError(errText)) return false;
  return /\b(?:thinkingConfig|thinking_config|thinkingBudget|thinking_budget|thinkingLevel|thinking_level|thinking)\b/i.test(
    errText
  );
}

export interface TransportNegotiationState {
  tier: StructuredTier;
  cacheable: boolean;
  includeThinking: boolean;
  useStream: boolean;
  includeStreamOptions: boolean;
}

export interface BuildDecoratedPayloadParams {
  protocol: ModelProtocol;
  model: string;
  request: Request;
  thoughtLevel?: string | null;
  jpeg?: string;
  imageMime: "image/jpeg" | "image/png" | "image/webp";
  state: TransportNegotiationState;
  learnedMaxOutputTokens?: number;
  decorateOpenAiSearch?: (payload: Record<string, unknown>) => void;
}

/**
 * Pure, idempotent builder producing the exact HTTP JSON body for the active negotiation state.
 * Rebuilding cleanly from state guarantees zero duplicate `<output_contract>` tails and immediate
 * `rationale` re-evaluation if thinking is dropped during negotiation.
 */
export function buildDecoratedApiPayload(params: BuildDecoratedPayloadParams): Record<string, unknown> {
  const {
    protocol,
    model,
    request,
    thoughtLevel,
    jpeg,
    imageMime,
    state,
    learnedMaxOutputTokens,
    decorateOpenAiSearch,
  } = params;
  const contract = request.outputContract;
  const useRationale = contract
    ? shouldInjectStructuredRationale({
        contract,
        protocol,
        model,
        thoughtLevel,
        includeThinking: state.includeThinking,
      })
    : false;

  if (protocol === "gemini") {
    const thinkingConfig = state.includeThinking
      ? geminiThinkingConfig(model, thoughtLevel ?? null)
      : undefined;
    const generationConfig: Record<string, unknown> = {};
    if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;

    let userText = request.input;
    if (contract) {
      if (state.tier === "tier_a") {
        generationConfig.responseMimeType = "application/json";
        generationConfig.responseJsonSchema = useRationale
          ? (contract.geminiJsonSchemaWithRationale ?? contract.geminiJsonSchema)
          : contract.geminiJsonSchema;
      } else if (state.tier === "tier_a2") {
        const baseSchema = useRationale
          ? (contract.geminiJsonSchemaWithRationale ?? contract.geminiJsonSchema)
          : contract.geminiJsonSchema;
        generationConfig.responseMimeType = "application/json";
        generationConfig.responseSchema = toGeminiResponseSchema(baseSchema);
      } else if (state.tier === "tier_b") {
        const dsl = useRationale
          ? (contract.compactDslWithRationale ?? contract.compactDsl)
          : contract.compactDsl;
        generationConfig.responseMimeType = "application/json";
        userText = appendCompactDslToInput(request.input, dsl);
      } else {
        const dsl = useRationale
          ? (contract.compactDslWithRationale ?? contract.compactDsl)
          : contract.compactDsl;
        userText = appendCompactDslToInput(request.input, dsl);
      }
    }

    const parts: Array<Record<string, unknown>> = jpeg
      ? [{ inline_data: { mime_type: imageMime, data: jpeg } }, { text: userText }]
      : [{ text: userText }];
    return {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: [{ role: "user", parts }],
      ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    };
  }

  let userText = request.input;
  let responseFormat: Record<string, unknown> | undefined;
  if (contract) {
    if (state.tier === "tier_a") {
      const strictSchema = useRationale
        ? (contract.openAiStrictWithRationale ?? contract.openAiStrict)
        : contract.openAiStrict;
      responseFormat = { type: "json_schema", json_schema: strictSchema };
    } else if (state.tier === "tier_b") {
      const dsl = useRationale
        ? (contract.compactDslWithRationale ?? contract.compactDsl)
        : contract.compactDsl;
      responseFormat = { type: "json_object" };
      userText = appendCompactDslToInput(request.input, dsl);
    } else {
      const dsl = useRationale
        ? (contract.compactDslWithRationale ?? contract.compactDsl)
        : contract.compactDsl;
      userText = appendCompactDslToInput(request.input, dsl);
    }
  }

  const content = jpeg
    ? [
        { type: "text", text: userText },
        { type: "image_url", image_url: { url: `data:${imageMime};base64,${jpeg}` } },
      ]
    : userText;

  const normLevel = thoughtLevel?.trim().toLowerCase() ?? "";
  const includeEffort = state.includeThinking && normLevel !== "" && !DISABLED_THOUGHT_LEVELS.has(normLevel);

  const payload: Record<string, unknown> = {
    model,
    stream: state.useStream,
    messages: [
      { role: "system", content: request.system },
      { role: "user", content },
    ],
    ...(includeEffort ? { reasoning_effort: thoughtLevel } : {}),
    ...(responseFormat ? { response_format: responseFormat } : {}),
    ...(state.useStream && state.includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
  };

  if (decorateOpenAiSearch) {
    decorateOpenAiSearch(payload);
  }
  if (
    learnedMaxOutputTokens !== undefined &&
    payload.max_tokens === undefined &&
    payload.max_completion_tokens === undefined
  ) {
    const field = usesMaxCompletionTokens(model) ? "max_completion_tokens" : "max_tokens";
    payload[field] = learnedMaxOutputTokens;
  }

  return payload;
}

export interface OrthogonalStepParams {
  protocol: ModelProtocol;
  capKey: string;
  errText: string;
  hasContract: boolean;
  activePayload: Record<string, unknown>;
  allowStreamFallback: boolean;
  preferStream: boolean;
  state: TransportNegotiationState;
}

/**
 * Pure orthogonal HTTP 400/422 state transition.
 * Strictly separates stream negotiation, structured-output tier fallback, and thinking-parameter
 * removal so schema rejections NEVER kill `reasoning_effort` or `thinkingConfig`.
 */
export function advanceOrthogonalNegotiation(params: OrthogonalStepParams): boolean {
  const { protocol, capKey, errText, hasContract, activePayload, allowStreamFallback, preferStream, state } =
    params;
  if (isContextOverflowError(errText)) return false;

  if (allowStreamFallback && !state.useStream && isStreamRequiredHttpError(errText)) {
    state.useStream = true;
    markStreamPreferredForEndpoint(capKey);
    return true;
  }
  if (
    state.useStream &&
    protocol === "openai-compatible" &&
    "stream_options" in activePayload &&
    isStreamOptionsUnsupportedError(errText)
  ) {
    state.includeStreamOptions = false;
    return true;
  }
  if (state.useStream && preferStream && isStreamUnsupportedHttpError(errText)) {
    state.useStream = false;
    return true;
  }

  let changed = false;

  if (protocol === "openai-compatible") {
    if (hasContract && isOpenAiStructuredOutputError(errText)) {
      if (state.tier === "tier_a") {
        state.tier = "tier_b";
        if (state.cacheable) setCachedStructuredTier(capKey, "tier_b");
        changed = true;
      } else if (state.tier === "tier_b") {
        state.tier = "tier_c";
        if (state.cacheable) setCachedStructuredTier(capKey, "tier_c");
        changed = true;
      }
    }
    if (
      state.includeThinking &&
      "reasoning_effort" in activePayload &&
      isOpenAiReasoningEffortError(errText)
    ) {
      state.includeThinking = false;
      changed = true;
    }
    return changed;
  }

  if (hasContract) {
    if (
      state.tier === "tier_a" &&
      (isGeminiResponseJsonSchemaError(errText) || isGeminiStructuredSchemaError(errText))
    ) {
      state.tier = "tier_a2";
      if (state.cacheable) setCachedStructuredTier(capKey, "tier_a2");
      changed = true;
    } else if (state.tier === "tier_a2" && isGeminiStructuredSchemaError(errText)) {
      state.tier = "tier_b";
      if (state.cacheable) setCachedStructuredTier(capKey, "tier_b");
      changed = true;
    } else if (state.tier === "tier_b" && isGeminiMimeTypeError(errText)) {
      state.tier = "tier_c";
      if (state.cacheable) setCachedStructuredTier(capKey, "tier_c");
      changed = true;
    }
  }
  const genCfg = activePayload.generationConfig as Record<string, unknown> | undefined;
  if (state.includeThinking && genCfg && "thinkingConfig" in genCfg && isGeminiThinkingError(errText)) {
    state.includeThinking = false;
    changed = true;
  }

  return changed;
}
