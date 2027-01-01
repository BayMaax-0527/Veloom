import { apiSessionProfile, buildGeminiUrl, openAiUsage } from "@veloom/acp-gateway/ApiClientStream.js";
import {
  decorateOpenAiChatRequestForSearch,
  inspectNativeSearchCapability,
} from "@veloom/acp-gateway/ApiNativeSearch.js";
import {
  check,
  isHighThoughtLevel,
  matchesReportedModel,
  type ModelResponse,
  type Request,
} from "@veloom/context-loom/core/Contracts.js";
import type { ApiProviderProfile } from "@veloom/shared";
import {
  CircuitOpenError,
  EndpointCircuitBreaker,
  extractStructuredJson,
  fetchWithResilience,
  isContextOverflowError,
} from "@veloom/shared/LlmResilience.js";
import type { CoreAcpRunner, CoreCharge, CoreUsageReceipt } from "./CoreAcpModel.js";
import { coreApiTarget } from "./CoreEngineEndpoint.js";
import {
  clearLearnedModelEndpointCaps,
  endpointModelCacheKey,
  getLearnedMaxOutputTokens,
  isGatewayTimeoutStatus,
  isNonStreamingTimeoutDrop,
  isSseContentType,
  isStreamPreferredForEndpoint,
  looksLikeRawSsePayload,
  markStreamPreferredForEndpoint,
  parseMaxTokensLimitFromError,
  parseRawSseTextToSyntheticJson,
  readSseStreamReply,
  setLearnedMaxOutputTokens,
} from "./CoreModelStream.js";
import {
  advanceOrthogonalNegotiation,
  buildDecoratedApiPayload,
  clearStructuredTierCache,
  ModelRefusalError,
  normalizeStructuredReplyText,
  readBoundedErrorText,
  reportedCharge,
  resolveInitialStructuredTier,
  STRUCTURED_NEGOTIATION_MAX_ROUNDS,
  type TransportNegotiationState,
  usesMaxCompletionTokens,
} from "./CoreModelStructured.js";
import type { CoreRoute } from "./CoreProvider.js";
import { veloomLogger } from "./VeloomLogger.js";

export { clearStructuredTierCache, ModelRefusalError };

const maxReplyBytes = 4 * 1024 * 1024;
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
    clearStructuredTierCache();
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

const count = (value?: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function detectBase64ImageMime(base64: string): "image/jpeg" | "image/png" | "image/webp" | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  if (base64.startsWith("/9j/")) return "image/jpeg";
  if (base64.startsWith("iVBORw0KGgo")) return "image/png";
  if (base64.startsWith("UklGR")) return "image/webp";
  return null;
}

interface GeminiPartPayload {
  text?: unknown;
  thought?: unknown;
  functionCall?: unknown;
  executableCode?: unknown;
}

interface RawApiReplyPayload {
  usageMetadata?: Record<string, unknown>;
  candidates?: Array<{
    finishReason?: unknown;
    content?: { parts?: GeminiPartPayload[] };
  }>;
  modelVersion?: unknown;
  model?: unknown;
  usage?: Record<string, unknown>;
  choices?: Array<{
    finish_reason?: unknown;
    message?: {
      role?: unknown;
      content?: unknown;
      refusal?: unknown;
      tool_calls?: unknown;
      function_call?: unknown;
    };
  }>;
}

function extractUsageRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
}

function parseApiReply(
  protocol: ApiProviderProfile["protocol"],
  model: string,
  rawData: unknown
): { result: ModelResponse; charge: CoreCharge | null; refusal?: string } {
  const data = (rawData && typeof rawData === "object" ? rawData : {}) as RawApiReplyPayload;
  if (protocol === "gemini") {
    const meta = data.usageMetadata;
    const inputTokens = count(meta?.promptTokenCount);
    const candidateTokens = count(meta?.candidatesTokenCount);
    const thoughtTokens = count(meta?.thoughtsTokenCount);
    const cachedTokens = count(meta?.cachedContentTokenCount);
    const outputTokens =
      candidateTokens != null || thoughtTokens != null
        ? (candidateTokens ?? 0) + (thoughtTokens ?? 0)
        : undefined;
    const totalTokens =
      count(meta?.totalTokenCount) ??
      (inputTokens != null && outputTokens != null ? inputTokens + outputTokens : undefined);
    const candidate = Array.isArray(data.candidates) ? data.candidates[0] : undefined;
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const hasToolCall = parts.some((p) => Boolean(p?.functionCall || p?.executableCode));
    const text = parts
      .filter((p): p is GeminiPartPayload & { text: string } => typeof p?.text === "string" && !p?.thought)
      .map((p) => p.text)
      .join("");
    const reported =
      typeof data?.modelVersion === "string" && data.modelVersion.length <= 256 ? data.modelVersion : model;
    const result: ModelResponse = {
      text: normalizeStructuredReplyText(text),
      reported,
      tokens: totalTokens,
      inputTokens,
      outputTokens,
      ...(cachedTokens !== undefined ? { cachedTokens } : {}),
      ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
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

  const promptDetails = extractUsageRecord(data?.usage?.prompt_tokens_details);
  const completionDetails = extractUsageRecord(data?.usage?.completion_tokens_details);
  const rawCached = count(promptDetails?.cached_tokens);
  const rawThought = count(completionDetails?.reasoning_tokens);
  const usage = openAiUsage({
    prompt_tokens: count(data?.usage?.prompt_tokens),
    completion_tokens: count(data?.usage?.completion_tokens),
    total_tokens: count(data?.usage?.total_tokens),
    ...(rawCached !== undefined ? { prompt_tokens_details: { cached_tokens: rawCached } } : {}),
    ...(rawThought !== undefined ? { completion_tokens_details: { reasoning_tokens: rawThought } } : {}),
  });
  const cachedTokens = count(usage?.cachedTokens) ?? rawCached;
  const thoughtTokens = count(usage?.thoughtTokens) ?? rawThought;
  const choice = data?.choices?.[0];
  const rawContent = typeof choice?.message?.content === "string" ? choice.message.content : "";
  const rawRefusal = choice?.message?.refusal;
  const refusal =
    typeof rawRefusal === "string"
      ? rawRefusal.trim() || undefined
      : rawRefusal
        ? String(rawRefusal)
        : undefined;
  const result: ModelResponse = {
    text: normalizeStructuredReplyText(rawContent),
    reported: typeof data?.model === "string" && data.model.length <= 256 ? data.model : "",
    tokens: count(usage?.totalTokens),
    inputTokens: count(usage?.inputTokens),
    outputTokens: count(usage?.outputTokens),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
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
    rawRefusal ||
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
  return { result, charge: reportedCharge(data?.usage), ...(refusal ? { refusal } : {}) };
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
  const searchCap = inspectNativeSearchCapability({ profile, modelId: model });
  check(
    !(searchCap.forcedByModel && !searchCap.canDisableSearch),
    `后台分析模型「${model}」在服务端强制联网且无法关闭搜索，已阻止发送私有材料`
  );
  const capKey = endpointModelCacheKey(profile.baseUrl, protocol, model);
  const learnedCap = resilience ? getLearnedMaxOutputTokens(capKey) : undefined;
  const allowStreamFallback = Boolean(resilience?.allowStreamFallback);
  const initialTier = resolveInitialStructuredTier(protocol, capKey);
  const state: TransportNegotiationState = {
    tier: initialTier.tier,
    cacheable: initialTier.cacheable,
    includeThinking: true,
    useStream:
      Boolean(resilience?.preferStream) || (allowStreamFallback && isStreamPreferredForEndpoint(capKey)),
    includeStreamOptions: true,
  };
  const decorateOpenAiSearch =
    protocol === "openai-compatible"
      ? (body: Record<string, unknown>) =>
          decorateOpenAiChatRequestForSearch(body, searchCap, { enabled: false, forceDisable: true })
      : undefined;
  const buildCurrentPayload = () =>
    buildDecoratedApiPayload({
      protocol,
      model,
      request,
      thoughtLevel,
      jpeg,
      imageMime,
      state,
      learnedMaxOutputTokens: learnedCap,
      decorateOpenAiSearch,
    });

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
    let lastAttemptTimedOut = false;
    try {
      return await fetchWithResilience({
        // Create a fresh per-attempt header timeout inside fetchImpl so queue wait and retry
        // backoffs do not consume a single shared timeout across attempts.
        fetchImpl: async (reqUrl, reqInit) => {
          const headersController = new AbortController();
          const headersTimer = setTimeout(() => headersController.abort(), idleMs);
          headersTimer.unref?.();
          const attemptSignal = AbortSignal.any([signal, headersController.signal]);
          try {
            return await send(reqUrl, { ...(reqInit ?? {}), signal: attemptSignal });
          } catch (attemptErr) {
            if (headersController.signal.aborted && !signal.aborted) {
              lastAttemptTimedOut = true;
            }
            throw attemptErr;
          } finally {
            clearTimeout(headersTimer);
          }
        },
        url: streaming ? streamUrlHref : url.href,
        init: {
          method: "POST",
          headers,
          redirect: "error",
          credentials: "omit",
          body: JSON.stringify(bodyObj),
        },
        providerName: profile.name || profile.id || protocol,
        modelId: model,
        priority: "background",
        signal,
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
      const timedOutLocally = lastAttemptTimedOut;
      const wrapped = new Error(
        timedOutLocally ? "模型响应超时，请稍后重试" : "模型连接失败，请核对服务地址和网络"
      );
      if (timedOutLocally || isNonStreamingTimeoutDrop(error)) {
        (wrapped as Error & { timeoutDrop?: boolean }).timeoutDrop = true;
      }
      throw wrapped;
    }
  };

  let activePayload = buildCurrentPayload();
  let response: Response;
  try {
    response = await dispatchRequest(activePayload, state.useStream);
  } catch (err) {
    if (
      allowStreamFallback &&
      !state.useStream &&
      !signal.aborted &&
      (err as { timeoutDrop?: boolean })?.timeoutDrop
    ) {
      state.useStream = true;
      markStreamPreferredForEndpoint(capKey);
      activePayload = buildCurrentPayload();
      response = await dispatchRequest(activePayload, true);
    } else {
      throw err;
    }
  }

  let consumedErrorText: string | null = null;
  for (let fallbackRound = 0; fallbackRound < STRUCTURED_NEGOTIATION_MAX_ROUNDS; fallbackRound += 1) {
    if (response.redirected) break;
    if (allowStreamFallback && !state.useStream && isGatewayTimeoutStatus(response.status)) {
      await response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
      state.useStream = true;
      markStreamPreferredForEndpoint(capKey);
      activePayload = buildCurrentPayload();
      consumedErrorText = null;
      response = await dispatchRequest(activePayload, true);
      continue;
    }
    if (response.status !== 400 && response.status !== 422) break;
    consumedErrorText = await readBoundedErrorText(response);
    signal.throwIfAborted();
    const advanced = advanceOrthogonalNegotiation({
      protocol,
      capKey,
      errText: consumedErrorText,
      hasContract: Boolean(request.outputContract),
      activePayload,
      allowStreamFallback,
      preferStream: Boolean(resilience?.preferStream),
      state,
    });
    if (!advanced) break;
    activePayload = buildCurrentPayload();
    consumedErrorText = null;
    response = await dispatchRequest(activePayload, state.useStream);
  }

  if (response.redirected || !response.ok) {
    if (response.redirected) {
      await response.body?.cancel().catch(() => {});
      throw new Error("模型服务发生重定向，已拒绝该响应");
    }
    let errSnippet = "";
    if (consumedErrorText !== null) {
      errSnippet = consumedErrorText;
    } else if (response.status === 400 || response.status === 413 || response.status === 422) {
      errSnippet = await readBoundedErrorText(response);
    } else {
      await response.body?.cancel().catch(() => {});
    }
    signal.throwIfAborted();
    if (response.status === 413 || isContextOverflowError(errSnippet)) {
      throw new Error("本次输入超出所选模型上下文上限");
    }
    throw new Error("模型请求失败，HTTP " + response.status);
  }

  let data = await readReply(response, signal, protocol, model, idleMs);
  signal.throwIfAborted();
  let { result, charge, refusal } = parseApiReply(protocol, model, data);

  const finalizeResponse = (res: ModelResponse, ch: CoreCharge | null, ref?: string): ModelResponse => {
    // Even an unusable or substituted answer may have incurred a charge. Billing
    // metadata stays on the host and never participates in inference or caching.
    onUsage?.(res, ch);
    if (request.outputContract && ref && matchesReportedModel(model, res.reported)) {
      throw new ModelRefusalError(ref, {
        model: res.reported || model,
        contractId: request.outputContract.id,
      });
    }
    return res;
  };

  // Reactive OpenAI-compatible max_tokens / max_completion_tokens unlock for implicit low server caps.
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
    const expectedMaxTokensField: "max_tokens" | "max_completion_tokens" = usesMaxCompletionTokens(model)
      ? "max_completion_tokens"
      : "max_tokens";
    let maxTokensField: "max_tokens" | "max_completion_tokens" = expectedMaxTokensField;
    let unlockPayload: Record<string, unknown> = { ...activePayload, [maxTokensField]: targetMax };
    let unlockRes = await dispatchRequest(unlockPayload, state.useStream);
    if (!unlockRes.redirected && (unlockRes.status === 400 || unlockRes.status === 422)) {
      const unlockErrText = await readBoundedErrorText(unlockRes);
      signal.throwIfAborted();
      const parsedCap = parseMaxTokensLimitFromError(unlockErrText, targetMax);
      if (parsedCap !== null && parsedCap > (result.outputTokens ?? 512)) {
        targetMax = parsedCap;
        unlockPayload = { ...activePayload, [maxTokensField]: targetMax };
        unlockRes = await dispatchRequest(unlockPayload, state.useStream);
      } else if (
        maxTokensField === "max_completion_tokens" &&
        /\bmax_completion_tokens\b/i.test(unlockErrText) &&
        !isContextOverflowError(unlockErrText)
      ) {
        maxTokensField = "max_tokens";
        unlockPayload = { ...activePayload, max_tokens: targetMax };
        unlockRes = await dispatchRequest(unlockPayload, state.useStream);
      }
    }
    if (!unlockRes.redirected && unlockRes.ok) {
      if (maxTokensField === expectedMaxTokensField) {
        setLearnedMaxOutputTokens(capKey, targetMax);
      }
      data = await readReply(unlockRes, signal, protocol, model, idleMs);
      signal.throwIfAborted();
      ({ result, charge, refusal } = parseApiReply(protocol, model, data));
      return finalizeResponse(result, charge, refusal);
    }
    await unlockRes.body?.cancel().catch(() => {});
    return result;
  }

  return finalizeResponse(result, charge, refusal);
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
