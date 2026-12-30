import { geminiThinkingConfig } from "@veloom/acp-gateway/GeminiThinking.js";
import type { Request } from "@veloom/context-loom/core/Contracts.js";
import type { CompiledOutputContract } from "@veloom/shared/JsonSchemaTargets.js";
import { extractStructuredJson, isContextOverflowError } from "@veloom/shared/LlmResilience.js";
import type { ApiProviderProfile } from "@veloom/shared/Types.js";
import type { CoreCharge } from "./CoreAcpModel.js";
import {
  isStreamOptionsUnsupportedError,
  isStreamRequiredHttpError,
  isStreamUnsupportedHttpError,
  markStreamPreferredForEndpoint,
} from "./CoreModelStream.js";

export type StructuredTier = "tier_a" | "tier_a2" | "tier_b" | "tier_c";
export type StructuredTierEnvMode = "auto" | "tier_a" | "tier_b" | "tier_c";

export const STRUCTURED_NEGOTIATION_MAX_ROUNDS = 6;

const MAX_ERROR_SNIPPET_BYTES = 4096;
const MAX_STRUCTURED_CAP_ENTRIES = 256;
const structuredTierCache = new Map<string, StructuredTier>();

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

// Direct API endpoints do not share a billing unit. Accept only an explicit
// per-request amount AND currency in the provider's usage envelope. Never inspect
// answer text, assume bare numbers are dollars, or derive prices from token counts.
export function reportedCharge(raw: unknown): CoreCharge | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const usage = raw as Record<string, unknown>;
  if (usage.cumulative || usage.cost_type === "cumulative") return null;
  const amounts: unknown[] = [],
    currencies: unknown[] = [];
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
    } else amounts.push(cost);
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
  )
    return null;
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

export class ModelRefusalError extends Error {
  readonly retryable = false;
  readonly refusal: string;
  readonly model: string;
  readonly contractId?: string;

  constructor(refusal: string, options: { model: string; contractId?: string } = { model: "" }) {
    const trimmed = refusal.trim().slice(0, 300);
    super(trimmed ? `模型拒绝响应：${trimmed}` : "模型拒绝响应");
    this.name = "ModelRefusalError";
    this.refusal = trimmed;
    this.model = options.model;
    this.contractId = options.contractId;
  }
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
  env: Record<string, string | undefined> = process.env
): StructuredTierEnvMode {
  const raw = env.VELOOM_LOOM_STRUCTURED_TIER?.trim().toLowerCase();
  if (raw === "tier_a" || raw === "tier_b" || raw === "tier_c" || raw === "auto") {
    return raw;
  }
  return "auto";
}

export function resolveInitialStructuredTier(
  protocol: ApiProviderProfile["protocol"],
  capKey: string,
  env: Record<string, string | undefined> = process.env
): { tier: StructuredTier; cacheable: boolean } {
  const override = readStructuredTierEnvOverride(env);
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

function stripModelNamespace(model: string): string {
  const lower = model.trim().toLowerCase();
  const slashIdx = lower.lastIndexOf("/");
  return slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
}

export function isNativeOpenAiReasoningModel(model: string): boolean {
  const bare = stripModelNamespace(model);
  return NATIVE_OPENAI_REASONING_MODEL_RE.test(bare);
}

export function usesMaxCompletionTokens(model: string): boolean {
  const bare = stripModelNamespace(model);
  return OPENAI_MAX_COMPLETION_TOKENS_MODEL_RE.test(bare);
}

export function isGeminiThinkingActive(
  thinkingConfig: { thinkingBudget: number } | { thinkingLevel: string } | undefined
): boolean {
  if (!thinkingConfig) return false;
  if ("thinkingBudget" in thinkingConfig) {
    return thinkingConfig.thinkingBudget !== 0;
  }
  const level = thinkingConfig.thinkingLevel.trim().toUpperCase();
  return level !== "" && level !== "MINIMAL" && level !== "OFF" && level !== "NONE" && level !== "DISABLED";
}

export function hasNativeIndependentThinking(options: {
  protocol: ApiProviderProfile["protocol"];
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
  protocol: ApiProviderProfile["protocol"];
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
 * Unlike `sanitizeSchemaForGemini`, this preserves ALL multi-branch `anyOf` object unions
 * AND `propertyOrdering` on every object while stripping proto-unsupported `additionalProperties`
 * and `{ type: "null" }` branches.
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
      if (Array.isArray(inner.anyOf)) {
        return inner;
      }
      return {
        ...inner,
        ...(hasNull ? { nullable: true } : {}),
        ...(desc && !inner.description ? { description: desc } : {}),
      };
    }
    // Preserve every non-null branch (including multi-object discriminated unions).
    // Gemini v1beta Schema rejects sibling fields alongside `anyOf`.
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
  protocol: ApiProviderProfile["protocol"];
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
  protocol: ApiProviderProfile["protocol"];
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

  // Gemini orthogonal transitions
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
