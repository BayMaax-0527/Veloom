import {
  apiSessionProfile,
  anthropicUsage,
  mapAnthropicBudget,
  openAiUsage,
} from "../../../packages/acp-gateway/src/ApiClientStream.js";
import { geminiThinkingConfig } from "../../../packages/acp-gateway/src/GeminiThinking.js";
import {
  check,
  matchesReportedModel,
  type ModelResponse,
  type Request,
} from "../../../packages/context-loom/src/core/Contracts.js";
import { isHighThoughtLevel } from "../../../packages/context-loom/src/core/PromptBudget.js";
import {
  CircuitOpenError,
  EndpointCircuitBreaker,
  extractStructuredJson,
  fetchWithResilience,
  isContextOverflowError,
} from "../../../packages/shared/src/LlmResilience.js";
import type { ApiProviderProfile } from "../../../packages/shared/src/Types.js";
import type { CoreAcpRunner, CoreCharge, CoreUsageReceipt } from "./CoreAcpModel.js";
import { buildGeminiUrl } from "@veloom/acp-gateway/ApiClientStream";
import { coreApiTarget } from "./CoreEngineEndpoint.js";
import {
  clearLearnedModelEndpointCaps,
  endpointModelCacheKey,
  getLearnedMaxOutputTokens,
  isGatewayTimeoutStatus,
  isNonStreamingTimeoutDrop,
  isSseContentType,
  isStreamOptionsUnsupportedError,
  isStreamPreferredForEndpoint,
  isStreamRequiredHttpError,
  isStreamUnsupportedHttpError,
  looksLikeRawSsePayload,
  markStreamPreferredForEndpoint,
  parseMaxTokensLimitFromError,
  parseRawSseTextToSyntheticJson,
  readSseStreamReply,
  setLearnedMaxOutputTokens,
} from "./CoreModelStream.js";
import type { CoreRoute } from "./CoreProvider.js";
import { veloomLogger } from "./VeloomLogger.js";

const maxReplyBytes = 4 * 1024 * 1024;
const maxErrorSnippetBytes = 4096;
const ANTHROPIC_DEFAULT_MAX_TOKENS = 16384;
const ANTHROPIC_VISION_MAX_TOKENS = 8192;

/** Read a small bounded prefix of an HTTP error body for classification only. Never persist raw bodies. */
async function readBoundedErrorText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxErrorSnippetBytes) {
      const part = await reader.read().catch(() => ({ done: true as const, value: undefined }));
      if (part.done || !part.value) break;
      const remain = maxErrorSnippetBytes - total;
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

const OPENAI_REACTIVE_UNLOCK_MAX_TOKENS = 32768;

export interface CoreResilienceOptions {
  maxRetries?: number;
  breaker?: EndpointCircuitBreaker;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Reactively retry OpenAI-compatible servers that defaulted omitted max_tokens to a low ceiling (<=16384). */
  unlockTruncatedOutput?: boolean;
  /** Fall back to SSE streaming when a proxy requires stream:true or drops long non-streaming connections. */
  allowStreamFallback?: boolean;
  /** Start directly with SSE streaming (e.g. for high-thinking models that generate long traces before finalizing). */
  preferStream?: boolean;
  streamIdleTimeoutMs?: number;
}

export const coreEndpointCircuitBreaker = new EndpointCircuitBreaker({
  failureThreshold: 5,
  cooldownMs: 30_000,
});

export function resetCoreModelCircuitBreaker(endpoint?: string): void {
  coreEndpointCircuitBreaker.reset(endpoint);
  if (endpoint === undefined) {
    clearLearnedModelEndpointCaps();
  }
}

// Limit the non-streaming or SSE envelope as well as the requested completion. Never persist provider error bodies.
async function readReply(
  response: Response,
  signal: AbortSignal,
  protocol: ApiProviderProfile["protocol"],
  model: string,
  streamIdleTimeoutMs = 120_000
) {
  if (isSseContentType(response)) {
    return readSseStreamReply(protocol, model, response, signal, maxReplyBytes, streamIdleTimeoutMs);
  }
  const reader = response.body?.getReader();
  check(reader, "模型响应为空");
  const stop = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  let total = 0;
  const chunks: Uint8Array[] = [];
  const readChunkWithTimeout = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            stop();
            reject(new Error("模型响应读取超时，保留当前断点"));
          }, streamIdleTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  try {
    while (true) {
      if (signal.aborted) {
        stop();
        signal.throwIfAborted();
      }
      const part = await readChunkWithTimeout().catch((err) => {
        signal.throwIfAborted();
        if (err instanceof Error && err.message.includes("超时")) throw err;
        throw new Error("模型响应读取中断，保留当前断点");
      });
      signal.throwIfAborted();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxReplyBytes) {
        stop();
        throw new Error("模型响应超出大小限制");
      }
      chunks.push(part.value);
    }
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
  let rawText: string;
  try {
    rawText = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new Error("模型响应不是完整的 JSON");
  }
  try {
    return JSON.parse(rawText);
  } catch {
    if (looksLikeRawSsePayload(rawText)) {
      const sseAssembled = parseRawSseTextToSyntheticJson(protocol, model, rawText);
      if (sseAssembled) return sseAssembled;
    }
    const repaired = extractStructuredJson<unknown>(rawText);
    if (repaired.ok && repaired.value && typeof repaired.value === "object") {
      return repaired.value;
    }
    throw new Error("模型响应不是完整的 JSON");
  }
}

function normalizeStructuredReplyText(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return rawText;
  try {
    JSON.parse(trimmed);
    return rawText;
  } catch {
    // Attempt light structural extraction only when fenced or trailing-comma JSON is detected.
    if (!trimmed.includes("{") && !trimmed.includes("[")) return rawText;
    const extracted = extractStructuredJson<unknown>(trimmed);
    if (extracted.ok) {
      return JSON.stringify(extracted.value);
    }
    return rawText;
  }
}

const count = (value?: number) =>
  value != null && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

// Direct API endpoints do not share a billing unit. Accept only an explicit
// per-request amount AND currency in the provider's usage envelope. Never inspect
// answer text, assume bare numbers are dollars, or derive prices from token counts.
function reportedCharge(raw: unknown): CoreCharge | null {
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

function detectBase64ImageMime(base64: string): "image/jpeg" | "image/png" | "image/webp" | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  if (base64.startsWith("/9j/")) return "image/jpeg";
  if (base64.startsWith("iVBORw0KGgo")) return "image/png";
  if (base64.startsWith("UklGR")) return "image/webp";
  return null;
}

function buildApiPayload(
  protocol: ApiProviderProfile["protocol"],
  model: string,
  request: Request,
  thoughtLevel?: string | null,
  jpeg?: string,
  imageMime: "image/jpeg" | "image/png" | "image/webp" = "image/jpeg"
): Record<string, unknown> {
  if (protocol === "anthropic") {
    const content: Array<Record<string, unknown>> = jpeg
      ? [
          { type: "image", source: { type: "base64", media_type: imageMime, data: jpeg } },
          { type: "text", text: request.input },
        ]
      : [{ type: "text", text: request.input }];
    const baseMaxTokens = jpeg ? ANTHROPIC_VISION_MAX_TOKENS : ANTHROPIC_DEFAULT_MAX_TOKENS;
    const budgetTokens = mapAnthropicBudget(thoughtLevel ?? null);
    const effectiveMax = budgetTokens ? Math.max(baseMaxTokens, budgetTokens + 8192) : baseMaxTokens;
    return {
      model,
      max_tokens: effectiveMax,
      system: request.system,
      messages: [{ role: "user", content }],
      ...(budgetTokens ? { thinking: { type: "enabled", budget_tokens: budgetTokens } } : {}),
    };
  }
  if (protocol === "gemini") {
    const parts: Array<Record<string, unknown>> = jpeg
      ? [{ inline_data: { mime_type: imageMime, data: jpeg } }, { text: request.input }]
      : [{ text: request.input }];
    const thinkingConfig = geminiThinkingConfig(model, thoughtLevel ?? null);
    return {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: [{ role: "user", parts }],
      ...(thinkingConfig ? { generationConfig: { thinkingConfig } } : {}),
    };
  }
  const content = jpeg
    ? [
        { type: "text", text: request.input },
        { type: "image_url", image_url: { url: `data:${imageMime};base64,${jpeg}` } },
      ]
    : request.input;
  // OpenAI-compatible endpoints use each model's native output limit when max_tokens is omitted,
  // avoiding artificial truncation on unregistered reasoning models (DeepSeek, Qwen, custom proxies, etc.).
  return {
    model,
    stream: false,
    messages: [
      { role: "system", content: request.system },
      { role: "user", content },
    ],
    ...(thoughtLevel && !["none", "off", "disabled"].includes(thoughtLevel.toLowerCase())
      ? { reasoning_effort: thoughtLevel }
      : {}),
  };
}

function parseApiReply(
  protocol: ApiProviderProfile["protocol"],
  model: string,
  data: any
): { result: ModelResponse; charge: CoreCharge | null } {
  if (protocol === "anthropic") {
    const usage = data?.usage
      ? anthropicUsage({
          input_tokens: count(data.usage.input_tokens),
          output_tokens: count(data.usage.output_tokens),
          cache_read_input_tokens: count(data.usage.cache_read_input_tokens),
          cache_creation_input_tokens: count(data.usage.cache_creation_input_tokens),
        })
      : undefined;
    const blocks = Array.isArray(data?.content) ? data.content : [];
    const hasToolUse = blocks.some((b: any) => b?.type === "tool_use" || b?.type === "server_tool_use");
    const text = blocks
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("");
    const result: ModelResponse = {
      text: normalizeStructuredReplyText(text),
      reported: typeof data?.model === "string" && data.model.length <= 256 ? data.model : "",
      tokens: count(usage?.totalTokens),
      inputTokens: count(usage?.inputTokens),
      outputTokens: count(usage?.outputTokens),
    };
    const stopReason = data?.stop_reason;
    if (!matchesReportedModel(model, result.reported)) {
      result.text = "";
      result.rejected = "无法核实响应模型，已保留断点";
    } else if (
      hasToolUse ||
      !result.text.trim() ||
      (data?.role && data.role !== "assistant") ||
      (stopReason !== "end_turn" && stopReason !== "stop_sequence")
    ) {
      result.text = "";
      result.rejected =
        stopReason === "max_tokens"
          ? "模型输出截断，请限制关系数量和摘要篇幅"
          : "模型输出不完整或附带工具调用，保留当前断点";
    }
    return { result, charge: reportedCharge(data?.usage) };
  }

  if (protocol === "gemini") {
    const meta = data?.usageMetadata;
    const inputTokens = count(meta?.promptTokenCount);
    const candidateTokens = count(meta?.candidatesTokenCount);
    const thoughtTokens = count(meta?.thoughtsTokenCount);
    const outputTokens =
      candidateTokens != null || thoughtTokens != null
        ? (candidateTokens ?? 0) + (thoughtTokens ?? 0)
        : undefined;
    const totalTokens =
      count(meta?.totalTokenCount) ??
      (inputTokens != null && outputTokens != null ? inputTokens + outputTokens : undefined);
    const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : undefined;
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const hasToolCall = parts.some((p: any) => p?.functionCall || p?.executableCode);
    const text = parts
      .filter((p: any) => typeof p?.text === "string" && !p?.thought)
      .map((p: any) => p.text)
      .join("");
    const reported =
      typeof data?.modelVersion === "string" && data.modelVersion.length <= 256 ? data.modelVersion : model;
    const result: ModelResponse = {
      text: normalizeStructuredReplyText(text),
      reported,
      tokens: totalTokens,
      inputTokens,
      outputTokens,
    };
    const finishReason = candidate?.finishReason;
    if (!matchesReportedModel(model, result.reported)) {
      result.text = "";
      result.rejected = "无法核实响应模型，已保留断点";
    } else if (
      !Array.isArray(data?.candidates) ||
      data.candidates.length < 1 ||
      hasToolCall ||
      !result.text.trim() ||
      finishReason !== "STOP"
    ) {
      result.text = "";
      result.rejected =
        finishReason === "MAX_TOKENS"
          ? "模型输出截断，请限制关系数量和摘要篇幅"
          : "模型输出不完整或附带工具调用，保留当前断点";
    }
    return { result, charge: reportedCharge(meta) };
  }

  const usage = openAiUsage({
    prompt_tokens: count(data?.usage?.prompt_tokens),
    completion_tokens: count(data?.usage?.completion_tokens),
    total_tokens: count(data?.usage?.total_tokens),
  });
  const choice = data?.choices?.[0];
  const rawContent = typeof choice?.message?.content === "string" ? choice.message.content : "";
  const result: ModelResponse = {
    text: normalizeStructuredReplyText(rawContent),
    reported: typeof data?.model === "string" && data.model.length <= 256 ? data.model : "",
    tokens: count(usage?.totalTokens),
    inputTokens: count(usage?.inputTokens),
    outputTokens: count(usage?.outputTokens),
  };
  const tools = choice?.message?.tool_calls;
  if (!matchesReportedModel(model, result.reported)) {
    result.text = "";
    result.rejected = "无法核实响应模型，已保留断点";
  } else if (
    !Array.isArray(data?.choices) ||
    data.choices.length !== 1 ||
    !result.text.trim() ||
    (choice?.message?.role && choice.message.role !== "assistant") ||
    choice?.message?.refusal ||
    (tools != null && (!Array.isArray(tools) || tools.length)) ||
    choice?.message?.function_call ||
    choice?.finish_reason !== "stop"
  ) {
    result.text = "";
    result.rejected =
      choice?.finish_reason === "length"
        ? "模型输出截断，请限制关系数量和摘要篇幅"
        : "模型输出不完整或附带工具调用，保留当前断点";
  }
  return { result, charge: reportedCharge(data?.usage) };
}

/** One logical completion, no tool loop, no redirects, no alternative provider or model. */
export async function coreCompletion(
  profile: ApiProviderProfile,
  model: string,
  request: Request,
  signal: AbortSignal,
  send: typeof fetch,
  onUsage?: CoreUsageReceipt,
  thoughtLevel?: string | null,
  jpeg?: string,
  resilience?: CoreResilienceOptions
): Promise<ModelResponse> {
  signal.throwIfAborted();
  const { url, headers, protocol } = coreApiTarget(apiSessionProfile(profile), model);
  let imageMime: "image/jpeg" | "image/png" | "image/webp" = "image/jpeg";
  if (jpeg !== undefined) {
    const detected = detectBase64ImageMime(jpeg);
    check(
      request.stage === "S1" &&
        /^capture:(work|personal)$/.test(request.source ?? "") &&
        jpeg.length <= 2800000 &&
        detected !== null,
      "图片仅可用于本轮已授权收集的识别"
    );
    imageMime = detected;
  }
  const capKey = endpointModelCacheKey(profile.baseUrl, protocol, model);
  const payload = buildApiPayload(protocol, model, request, thoughtLevel, jpeg, imageMime);
  const learnedCap = resilience ? getLearnedMaxOutputTokens(capKey) : undefined;
  if (learnedCap !== undefined) {
    if (
      protocol === "anthropic" &&
      typeof payload.max_tokens === "number" &&
      learnedCap < payload.max_tokens
    ) {
      payload.max_tokens = learnedCap;
      const thinking = payload.thinking as { budget_tokens?: number } | undefined;
      if (thinking && typeof thinking.budget_tokens === "number" && thinking.budget_tokens >= learnedCap) {
        if (learnedCap > 2048) payload.thinking = { type: "enabled", budget_tokens: learnedCap - 1024 };
        else delete payload.thinking;
      }
    } else if (protocol === "openai-compatible" && payload.max_tokens === undefined) {
      payload.max_tokens = learnedCap;
    }
  }
  const allowStreamFallback = Boolean(resilience?.allowStreamFallback);
  const applyStreamingFields = (
    base: Record<string, unknown>,
    streaming: boolean,
    includeUsageOption = true
  ): Record<string, unknown> => {
    if (protocol === "gemini") return { ...base };
    const next: Record<string, unknown> = { ...base, stream: streaming };
    if (protocol === "openai-compatible") {
      if (streaming && includeUsageOption) {
        next.stream_options = { include_usage: true };
      } else {
        delete next.stream_options;
      }
    }
    return next;
  };
  let useStream =
    Boolean(resilience?.preferStream) || (allowStreamFallback && isStreamPreferredForEndpoint(capKey));
  if (useStream) {
    Object.assign(payload, applyStreamingFields(payload, true));
  }
  const streamUrlHref =
    protocol === "gemini"
      ? buildGeminiUrl(
          profile.baseUrl,
          `/models/${encodeURIComponent(model.trim())}:streamGenerateContent?alt=sse`,
          ""
        )
      : url.href;
  const maxRetries = Math.max(0, resilience?.maxRetries ?? 0);
  const idleMs = resilience?.streamIdleTimeoutMs ?? 120_000;
  const dispatchRequest = async (bodyObj: Record<string, unknown>, streaming = false): Promise<Response> => {
    const headersController = new AbortController();
    const headersTimer = setTimeout(() => headersController.abort(), idleMs);
    headersTimer.unref?.();
    const attemptSignal = AbortSignal.any([signal, headersController.signal]);
    try {
      return await fetchWithResilience({
        fetchImpl: send,
        url: streaming ? streamUrlHref : url.href,
        init: {
          method: "POST",
          headers,
          signal: attemptSignal,
          redirect: "error",
          credentials: "omit",
          body: JSON.stringify(bodyObj),
        },
        providerName: profile.name || profile.id || protocol,
        signal: attemptSignal,
        maxRetries,
        breaker: resilience?.breaker,
        sleep: resilience?.sleep,
        onRetry: (info) => {
          veloomLogger.warn("core-model", "脉络模型请求触发瞬时退避重试", {
            stage: request.stage,
            model,
            attempt: info.attempt,
            maxRetries: info.maxRetries,
            delayMs: info.delayMs,
            status: info.status,
            reason: info.reason,
          });
        },
      });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CircuitOpenError || (error instanceof Error && error.name === "CoreBudgetError"))
        throw error;
      const timedOutLocally = headersController.signal.aborted && !signal.aborted;
      const wrapped = new Error(
        timedOutLocally ? "模型响应超时，请稍后重试" : "模型连接失败，请核对服务地址和网络"
      );
      if (timedOutLocally || isNonStreamingTimeoutDrop(error)) {
        (wrapped as Error & { timeoutDrop?: boolean }).timeoutDrop = true;
      }
      throw wrapped;
    } finally {
      clearTimeout(headersTimer);
    }
  };

  let activePayload: Record<string, unknown> = payload;
  let response: Response;
  try {
    response = await dispatchRequest(activePayload, useStream);
  } catch (err) {
    if (
      allowStreamFallback &&
      !useStream &&
      !signal.aborted &&
      Boolean((err as { timeoutDrop?: boolean })?.timeoutDrop)
    ) {
      useStream = true;
      markStreamPreferredForEndpoint(capKey);
      activePayload = applyStreamingFields(activePayload, true);
      response = await dispatchRequest(activePayload, true);
    } else {
      throw err;
    }
  }

  let consumedErrorText: string | null = null;
  for (let fallbackRound = 0; fallbackRound < 4; fallbackRound += 1) {
    if (response.redirected) break;
    if (allowStreamFallback && !useStream && isGatewayTimeoutStatus(response.status)) {
      await response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
      useStream = true;
      markStreamPreferredForEndpoint(capKey);
      activePayload = applyStreamingFields(activePayload, true);
      consumedErrorText = null;
      response = await dispatchRequest(activePayload, true);
      continue;
    }
    if (response.status !== 400 && response.status !== 422) break;
    consumedErrorText = await readBoundedErrorText(response);
    signal.throwIfAborted();
    if (allowStreamFallback && !useStream && isStreamRequiredHttpError(consumedErrorText)) {
      useStream = true;
      markStreamPreferredForEndpoint(capKey);
      activePayload = applyStreamingFields(activePayload, true);
      consumedErrorText = null;
      response = await dispatchRequest(activePayload, true);
    } else if (
      useStream &&
      protocol === "openai-compatible" &&
      "stream_options" in activePayload &&
      isStreamOptionsUnsupportedError(consumedErrorText)
    ) {
      activePayload = applyStreamingFields(activePayload, true, false);
      consumedErrorText = null;
      response = await dispatchRequest(activePayload, true);
    } else if (
      useStream &&
      Boolean(resilience?.preferStream) &&
      isStreamUnsupportedHttpError(consumedErrorText)
    ) {
      useStream = false;
      activePayload = applyStreamingFields(activePayload, false);
      consumedErrorText = null;
      response = await dispatchRequest(activePayload, false);
    } else if (
      protocol === "openai-compatible" &&
      "reasoning_effort" in activePayload &&
      !isContextOverflowError(consumedErrorText) &&
      (/reasoning_effort|unknown|unrecognized|unsupported|extra|invalid/i.test(consumedErrorText) ||
        !consumedErrorText)
    ) {
      const fallbackPayload: Record<string, unknown> = { ...activePayload };
      delete fallbackPayload.reasoning_effort;
      activePayload = fallbackPayload;
      consumedErrorText = null;
      response = await dispatchRequest(activePayload, useStream);
    } else if (protocol === "anthropic") {
      const loweredMax =
        typeof activePayload.max_tokens === "number"
          ? parseMaxTokensLimitFromError(consumedErrorText, activePayload.max_tokens)
          : null;
      if (loweredMax !== null) {
        if (resilience) setLearnedMaxOutputTokens(capKey, loweredMax);
        const fallbackPayload: Record<string, unknown> = { ...activePayload, max_tokens: loweredMax };
        const thinking = fallbackPayload.thinking as { budget_tokens?: number } | undefined;
        if (thinking && typeof thinking.budget_tokens === "number" && thinking.budget_tokens >= loweredMax) {
          if (loweredMax > 2048) {
            fallbackPayload.thinking = { type: "enabled", budget_tokens: loweredMax - 1024 };
          } else {
            delete fallbackPayload.thinking;
          }
        }
        activePayload = fallbackPayload;
        consumedErrorText = null;
        response = await dispatchRequest(activePayload, useStream);
      } else if ("thinking" in activePayload && !isContextOverflowError(consumedErrorText)) {
        const fallbackPayload: Record<string, unknown> = { ...activePayload };
        delete fallbackPayload.thinking;
        activePayload = fallbackPayload;
        consumedErrorText = null;
        response = await dispatchRequest(activePayload, useStream);
      } else {
        break;
      }
    } else if (protocol === "gemini" && activePayload.generationConfig) {
      const genCfg = activePayload.generationConfig as Record<string, unknown>;
      if ("thinkingConfig" in genCfg && !isContextOverflowError(consumedErrorText)) {
        const nextGen = { ...genCfg };
        delete nextGen.thinkingConfig;
        const fallbackPayload: Record<string, unknown> = { ...activePayload };
        if (Object.keys(nextGen).length > 0) fallbackPayload.generationConfig = nextGen;
        else delete fallbackPayload.generationConfig;
        activePayload = fallbackPayload;
        consumedErrorText = null;
        response = await dispatchRequest(activePayload, useStream);
      } else {
        break;
      }
    } else {
      break;
    }
  }

  const ensureOkResponse = async (res: Response, preReadErr: string | null) => {
    if (res.redirected || !res.ok) {
      if (res.redirected) {
        await res.body?.cancel().catch(() => {});
        throw new Error("模型服务发生重定向，已拒绝该响应");
      }
      const errSnippet =
        preReadErr !== null
          ? preReadErr
          : res.status === 400 || res.status === 413 || res.status === 422
            ? await readBoundedErrorText(res)
            : (await res.body?.cancel().catch(() => {}), "");
      signal.throwIfAborted();
      if (res.status === 413 || isContextOverflowError(errSnippet)) {
        throw new Error("本次输入超出所选模型上下文上限");
      }
      throw new Error("模型请求失败，HTTP " + res.status);
    }
  };

  await ensureOkResponse(response, consumedErrorText);
  let data = await readReply(response, signal, protocol, model, idleMs);
  signal.throwIfAborted();
  let { result, charge } = parseApiReply(protocol, model, data);

  // Reactive OpenAI-compatible max_tokens unlock: if max_tokens was omitted and the server
  // truncated output due to a low implicit server default (e.g. 4096/8192, including reasoning tokens),
  // retry once with an explicit 32768 ceiling (and downscale if the server reports a smaller limit).
  const firstChoice = (
    data as { choices?: Array<{ finish_reason?: string; message?: { content?: string } }> }
  )?.choices?.[0];
  const rawFirstContent =
    typeof firstChoice?.message?.content === "string" ? firstChoice.message.content : "";
  const hitImplicitServerCap =
    Boolean(resilience?.unlockTruncatedOutput) &&
    protocol === "openai-compatible" &&
    activePayload.max_tokens === undefined &&
    activePayload.max_completion_tokens === undefined &&
    firstChoice?.finish_reason === "length" &&
    (result.outputTokens !== undefined
      ? result.outputTokens >= 512 && result.outputTokens <= 16384
      : rawFirstContent.length >= 1024);

  if (hitImplicitServerCap) {
    onUsage?.(result, charge);
    let targetMax = OPENAI_REACTIVE_UNLOCK_MAX_TOKENS;
    let unlockPayload: Record<string, unknown> = { ...activePayload, max_tokens: targetMax };
    let unlockRes = await dispatchRequest(unlockPayload, useStream);
    let unlockErrText: string | null = null;
    if (!unlockRes.redirected && (unlockRes.status === 400 || unlockRes.status === 422)) {
      unlockErrText = await readBoundedErrorText(unlockRes);
      signal.throwIfAborted();
      const parsedCap = parseMaxTokensLimitFromError(unlockErrText, targetMax);
      if (parsedCap !== null && parsedCap > (result.outputTokens ?? 512)) {
        targetMax = parsedCap;
        unlockPayload = { ...activePayload, max_tokens: targetMax };
        unlockErrText = null;
        unlockRes = await dispatchRequest(unlockPayload, useStream);
      }
    }
    if (!unlockRes.redirected && unlockRes.ok) {
      setLearnedMaxOutputTokens(capKey, targetMax);
      data = await readReply(unlockRes, signal, protocol, model, idleMs);
      signal.throwIfAborted();
      ({ result, charge } = parseApiReply(protocol, model, data));
      onUsage?.(result, charge);
      return result;
    }
    await unlockRes.body?.cancel().catch(() => {});
    return result;
  }

  // Even an unusable or substituted answer may have incurred a charge. Billing
  // metadata stays on the host and never participates in inference or caching.
  onUsage?.(result, charge);
  return result;
}

/** Dispatch only to the selected host route. A failed light stage must never be promoted. */
export async function coreEngineCompletion(
  route: CoreRoute,
  request: Request,
  signal: AbortSignal,
  send: typeof fetch,
  onUsage?: CoreUsageReceipt,
  beforeSend?: () => Promise<void>,
  jpeg?: string,
  acpRunner?: CoreAcpRunner,
  resilience?: CoreResilienceOptions
): Promise<ModelResponse> {
  signal.throwIfAborted();
  check(!route.unavailable, route.unavailable ?? "所选模型不可用");
  if (route.kind === "acp" || (!route.profile && !route.provider.startsWith("api:"))) {
    check(
      route.acpProvider && route.acpProvider.id === route.provider && route.acpProvider.ready,
      "所选 CLI 引擎尚未就绪或实例不匹配"
    );
    check(acpRunner, "当前环境未配置 CLI 引擎执行器");
    if (beforeSend) await beforeSend();
    return acpRunner(route, request, signal, onUsage, jpeg);
  }
  const { provider, profile, model, thoughtLevel } = route;
  check(profile && provider === "api:" + profile.id, "所选模型与接口实例不匹配");
  if (beforeSend) await beforeSend();
  const effectiveResilience: CoreResilienceOptions = resilience ?? {
    maxRetries: 2,
    breaker: coreEndpointCircuitBreaker,
    unlockTruncatedOutput: true,
    allowStreamFallback: true,
    preferStream: isHighThoughtLevel(thoughtLevel),
    streamIdleTimeoutMs: 120_000,
  };
  return coreCompletion(
    profile,
    model,
    request,
    signal,
    send,
    onUsage,
    thoughtLevel,
    jpeg,
    effectiveResilience
  );
}
