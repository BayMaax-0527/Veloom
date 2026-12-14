import {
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
import {
  CircuitOpenError,
  EndpointCircuitBreaker,
  extractStructuredJson,
  fetchWithResilience,
} from "../../../packages/shared/src/LlmResilience.js";
import { findModelSpec } from "../../../packages/shared/src/ModelRegistry.js";
import type { ApiProviderProfile } from "../../../packages/shared/src/Types.js";
import type { CoreAcpRunner, CoreCharge, CoreUsageReceipt } from "./CoreAcpModel.js";
import { coreApiTarget } from "./CoreEngineEndpoint.js";
import type { CoreRoute } from "./CoreProvider.js";
import { veloomLogger } from "./VeloomLogger.js";

const maxReplyBytes = 4 * 1024 * 1024;

export interface CoreResilienceOptions {
  maxRetries?: number;
  breaker?: EndpointCircuitBreaker;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const coreEndpointCircuitBreaker = new EndpointCircuitBreaker({
  failureThreshold: 5,
  cooldownMs: 30_000,
});

export function resetCoreModelCircuitBreaker(endpoint?: string): void {
  coreEndpointCircuitBreaker.reset(endpoint);
}

// Limit the non-streaming envelope as well as the requested completion. Never persist provider error bodies.
async function readReply(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  check(reader, "模型响应为空");
  const stop = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  let total = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      if (signal.aborted) {
        stop();
        signal.throwIfAborted();
      }
      const part = await reader.read().catch(() => {
        signal.throwIfAborted();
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

function isOpenAiReasoningModel(model: string): boolean {
  const spec = findModelSpec(model);
  if (spec && spec.family === "openai") return spec.supportsReasoning;
  const bare = model.trim().toLowerCase().split("/").pop() ?? "";
  return /^(?:o[134](?:[-.]|$)|gpt-5(?:[-.]|$))/.test(bare);
}

function supportsGeminiReasoning(model: string): boolean {
  const spec = findModelSpec(model);
  if (spec && spec.family === "gemini") return spec.supportsReasoning;
  return /gemini-(?:2\.5|3)/i.test(model);
}

function buildApiPayload(
  protocol: ApiProviderProfile["protocol"],
  model: string,
  request: Request,
  thoughtLevel?: string | null,
  jpeg?: string,
  imageMime: "image/jpeg" | "image/png" | "image/webp" = "image/jpeg"
): Record<string, unknown> {
  const maxTokens = jpeg ? 4096 : 8192;
  if (protocol === "anthropic") {
    const content: Array<Record<string, unknown>> = jpeg
      ? [
          { type: "image", source: { type: "base64", media_type: imageMime, data: jpeg } },
          { type: "text", text: request.input },
        ]
      : [{ type: "text", text: request.input }];
    const budgetTokens = mapAnthropicBudget(thoughtLevel ?? null);
    const effectiveMax = budgetTokens ? Math.max(maxTokens, budgetTokens + 4096) : maxTokens;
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
    const budgetVal =
      typeof (thinkingConfig as { thinkingBudget?: number } | undefined)?.thinkingBudget === "number"
        ? Math.max(0, Number((thinkingConfig as { thinkingBudget?: number }).thinkingBudget))
        : supportsGeminiReasoning(model)
          ? 8192
          : 0;
    const geminiMaxOutput = budgetVal > 0 ? Math.max(maxTokens, budgetVal + maxTokens) : maxTokens;
    return {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: [{ role: "user", parts }],
      generationConfig: {
        maxOutputTokens: geminiMaxOutput,
        ...(thinkingConfig ? { thinkingConfig } : {}),
      },
    };
  }
  const content = jpeg
    ? [
        { type: "text", text: request.input },
        { type: "image_url", image_url: { url: `data:${imageMime};base64,${jpeg}` } },
      ]
    : request.input;
  const openAiReasoning = isOpenAiReasoningModel(model);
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
    ...(openAiReasoning ? { max_completion_tokens: Math.max(maxTokens, 16384) } : { max_tokens: maxTokens }),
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
  const { url, headers, protocol } = coreApiTarget(profile, model);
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
  const payload = buildApiPayload(protocol, model, request, thoughtLevel, jpeg, imageMime);
  const maxRetries = Math.max(0, resilience?.maxRetries ?? 0);
  const dispatchRequest = async (bodyObj: Record<string, unknown>): Promise<Response> => {
    try {
      return await fetchWithResilience({
        fetchImpl: send,
        url: url.href,
        init: {
          method: "POST",
          headers,
          signal,
          redirect: "error",
          credentials: "omit",
          body: JSON.stringify(bodyObj),
        },
        providerName: profile.name || profile.id || protocol,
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
      throw new Error("模型连接失败，请核对服务地址和网络");
    }
  };
  let response = await dispatchRequest(payload);
  if (
    protocol === "openai-compatible" &&
    !response.redirected &&
    response.status === 400 &&
    ("reasoning_effort" in payload || "max_completion_tokens" in payload || "max_tokens" in payload)
  ) {
    const errText = await response.text().catch(() => "");
    signal.throwIfAborted();
    const fallbackPayload: Record<string, unknown> = { ...payload };
    let changed = false;
    if (
      "reasoning_effort" in fallbackPayload &&
      (/reasoning_effort|unknown|unrecognized|unsupported|extra|invalid/i.test(errText) || !errText)
    ) {
      delete fallbackPayload.reasoning_effort;
      changed = true;
    }
    if ("max_tokens" in fallbackPayload && /max_completion_tokens|max_tokens/i.test(errText)) {
      const limitVal = Number(fallbackPayload.max_tokens) || 8192;
      delete fallbackPayload.max_tokens;
      fallbackPayload.max_completion_tokens = Math.max(limitVal, 16384);
      changed = true;
    } else if ("max_completion_tokens" in fallbackPayload && /max_completion_tokens/i.test(errText)) {
      fallbackPayload.max_tokens = jpeg ? 4096 : 8192;
      delete fallbackPayload.max_completion_tokens;
      changed = true;
    }
    if (changed) {
      response = await dispatchRequest(fallbackPayload);
    }
  }
  if (response.redirected || !response.ok) {
    await response.body?.cancel().catch(() => {});
    check(!response.redirected, "模型服务发生重定向，已拒绝该响应");
    throw new Error("模型请求失败，HTTP " + response.status);
  }
  const data = await readReply(response, signal);
  signal.throwIfAborted();
  const { result, charge } = parseApiReply(protocol, model, data);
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
