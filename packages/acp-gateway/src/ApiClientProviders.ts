import { randomUUID } from "node:crypto";
import { assertAllowedApiRequest } from "@veloom/shared/BlockedProviders.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import { modelSupportsVision, resolveModelContextWindow } from "@veloom/shared/ModelRegistry.js";
import type { UsageInfo } from "@veloom/shared";
import {
  createHeaderTimeoutSignal,
  detectUnsupportedParamFromError,
  formatFriendlyUpstreamError,
  InlineThinkSplitter,
  sharedEndpointModelCompatCache,
} from "./DirectModelAutoAdapt.js";
import { redactRuntimeSecrets } from "@veloom/shared/StructuredLogger.js";
import { fetchWithResilience } from "./LlmResilience.js";
import { geminiThinkingConfig } from "./GeminiThinking.js";
import {
  decorateGeminiRequestForSearch,
  decorateOpenAiChatRequestForSearch,
  extractGeminiGrounding,
  extractOpenAiChatGrounding,
  inspectNativeSearchCapability,
} from "./ApiNativeSearch.js";
import { requestOpenAiResponses } from "./ApiOpenAiResponses.js";
import {
  buildGeminiUrl,
  buildOpenAiUrl,
  iterateSseEvents,
  openAiUsage,
  parseToolArgsStrict,
  readErrorBody,
  sanitizeSchemaForGemini,
  setHeaderCaseInsensitive,
  usesGpt6Responses,
  type OpenAiUsage,
  type RunApiTurnOptions,
} from "./ApiClientStream.js";

export function prepareMessagesForModelVision(
  model: string,
  messages: RunApiTurnOptions["messages"]
): RunApiTurnOptions["messages"] {
  if (modelSupportsVision(model) !== false) return messages;
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const latestUserImages = lastUserIdx >= 0 ? (messages[lastUserIdx]?.images ?? []) : [];
  if (latestUserImages.some((img) => img.source !== "document")) {
    throw new Error(
      `当前所选模型「${model}」为纯文本模型，不支持图片视觉输入。请切换到支持视觉的模型（如 GPT-4o、Gemini、Qwen-VL 等），或移除图片附件后重试。`
    );
  }
  return messages.map((m, idx) => {
    if (!m.images || m.images.length === 0) return m;
    const suffix =
      idx === lastUserIdx
        ? `[文档内嵌图片已省略：当前模型 ${model} 为纯文本模型，仅按文本内容分析]`
        : `[历史附图已省略：当前模型 ${model} 不支持视觉输入]`;
    return {
      ...m,
      content: m.content.trim() ? `${m.content}\n\n${suffix}` : suffix,
      images: undefined,
    };
  });
}

export interface ApiToolRequest {
  id: string;
  wireId?: string;
  name: string;
  parsed: ReturnType<typeof parseToolArgsStrict>;
  rawJson: string;
}

export interface ApiCompletion {
  stopReason: string;
  assistant?: Record<string, unknown>;
  calls?: ApiToolRequest[];
}

interface ProviderRequest extends RunApiTurnOptions {
  wireMessages: Record<string, unknown>[];
  features: { streamUsage: boolean };
}

export function requestCompletion(options: ProviderRequest): Promise<ApiCompletion> {
  const effectiveModel = options.modelId || options.profile.defaultModel || options.profile.models[0] || "";
  assertAllowedApiRequest({
    protocol: options.profile.protocol,
    baseUrl: options.profile.baseUrl,
    modelId: effectiveModel,
    headers: options.profile.headers,
  });
  if (options.profile.protocol === "gemini") return requestGemini(options);
  const capability = inspectNativeSearchCapability({
    profile: options.profile,
    modelId: effectiveModel,
    toolNames: (options.tools ?? []).map((t) => t.name),
    displayCompliant: options.nativeSearch?.displayCompliant,
  });
  const nativeWebSearch = Boolean(
    options.nativeSearch?.enabled &&
      !options.nativeSearch.forceDisable &&
      capability.available &&
      capability.mode === "openai_responses_web_search"
  );
  if (nativeWebSearch || usesGpt6Responses(options.profile, effectiveModel)) {
    return requestOpenAiResponses({ ...options, nativeWebSearch });
  }
  return requestOpenAi(options);
}

function mergeReasoningDetails(target: unknown[], incoming: unknown[]): void {
  for (const raw of incoming) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      target.push(raw);
      continue;
    }
    const item = raw as Record<string, unknown>;
    const type = typeof item.type === "string" ? item.type : "";
    const hasIndex = typeof item.index === "number" && Number.isInteger(item.index);
    const id = typeof item.id === "string" && item.id ? item.id : null;
    if (type !== "reasoning.encrypted" && (hasIndex || id)) {
      const existing = target.find((entry): entry is Record<string, unknown> => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
        const candidate = entry as Record<string, unknown>;
        if ((typeof candidate.type === "string" ? candidate.type : "") !== type) return false;
        if (hasIndex && candidate.index !== item.index) return false;
        if (id && typeof candidate.id === "string" && candidate.id && candidate.id !== id) return false;
        return hasIndex || candidate.id === id;
      });
      if (existing) {
        if (typeof item.text === "string") {
          existing.text = `${typeof existing.text === "string" ? existing.text : ""}${item.text}`;
        }
        if (typeof item.summary === "string") {
          existing.summary = `${typeof existing.summary === "string" ? existing.summary : ""}${item.summary}`;
        }
        for (const [k, v] of Object.entries(item)) {
          if (k === "text" || k === "summary" || v === undefined || v === null) continue;
          existing[k] = v;
        }
        continue;
      }
    }
    target.push({ ...item });
  }
}

async function requestOpenAi(options: ProviderRequest): Promise<ApiCompletion> {
  const { profile, callbacks, signal } = options;
  const model = options.modelId || profile.defaultModel || profile.models[0];
  if (!model) throw new Error(`API 供应商「${profile.name}」未配置可用模型`);

  const url = buildOpenAiUrl(profile.baseUrl, "/chat/completions");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(profile.headers ?? {}),
  };
  if (profile.apiKey.trim()) {
    setHeaderCaseInsensitive(headers, "Authorization", `Bearer ${profile.apiKey.trim()}`);
  }

  const toolDefs = (options.tools ?? []).map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
  const searchCap = inspectNativeSearchCapability({
    profile,
    modelId: model,
    toolNames: (options.tools ?? []).map((t) => t.name),
    displayCompliant: options.nativeSearch?.displayCompliant,
  });
  let stopReason = "end_turn";
  const body: Record<string, unknown> = {
    model,
    messages: options.wireMessages,
    stream: true,
  };
  if (
    options.features.streamUsage &&
    !sharedEndpointModelCompatCache.has(profile.baseUrl, model, "noStreamOptions")
  ) {
    body.stream_options = { include_usage: true };
  }
  if (toolDefs.length > 0) {
    body.tools = toolDefs;
    body.tool_choice = "auto";
  }
  if (
    options.thoughtLevel &&
    !["off", "none", "disabled"].includes(options.thoughtLevel.toLowerCase()) &&
    !sharedEndpointModelCompatCache.has(profile.baseUrl, model, "noReasoningEffort")
  ) {
    body.reasoning_effort = options.thoughtLevel;
  }
  decorateOpenAiChatRequestForSearch(body, searchCap, options.nativeSearch);

  const fetchImpl = options.fetchImpl ?? fetch;
  const headerTimeoutMs = options.headerTimeoutMs ?? 60_000;
  const streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? 90_000;
  const sendRequest = async () => {
    return await fetchWithResilience({
      // Create a fresh per-attempt header timeout inside fetchImpl so queue wait and retry
      // backoffs do not exhaust a single shared 60s timeout across attempts.
      fetchImpl: async (reqUrl, reqInit) => {
        const headerGuard = createHeaderTimeoutSignal(signal, headerTimeoutMs);
        try {
          return await fetchImpl(reqUrl, { ...(reqInit ?? {}), signal: headerGuard.signal });
        } finally {
          headerGuard.clear();
        }
      },
      url,
      init: {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      },
      providerName: profile.name,
      modelId: model,
      priority: options.priority,
      signal,
      maxRetries: options.maxRetries,
      sleep: options.retrySleep,
      breaker: options.breaker,
      onRetry: (info) => {
        const sec = (info.delayMs / 1000).toFixed(1);
        callbacks?.onStage?.(
          "waiting_response",
          `${profile.name} ${info.reason}，${sec}s 后第 ${info.attempt}/${info.maxRetries} 次重试…`
        );
      },
    });
  };
  let res = await sendRequest();
  for (
    let adaptAttempt = 0;
    adaptAttempt < 3 && (res.status === 400 || res.status === 422);
    adaptAttempt += 1
  ) {
    const detail = await readErrorBody(res);
    const badParam = detectUnsupportedParamFromError(res.status, detail);
    if (badParam === "noStreamOptions" && body.stream_options) {
      options.features.streamUsage = false;
      sharedEndpointModelCompatCache.add(profile.baseUrl, model, "noStreamOptions");
      delete body.stream_options;
      res = await sendRequest();
      continue;
    }
    if (badParam === "noReasoningEffort" && body.reasoning_effort !== undefined) {
      sharedEndpointModelCompatCache.add(profile.baseUrl, model, "noReasoningEffort");
      delete body.reasoning_effort;
      res = await sendRequest();
      continue;
    }
    throw new Error(formatFriendlyUpstreamError(profile.name, res.status, detail));
  }
  if (!res.ok) {
    throw new Error(formatFriendlyUpstreamError(profile.name, res.status, await readErrorBody(res)));
  }

  let assistantText = "";
  let assistantReasoning = "";
  let hasNativeReasoning = false;
  const thinkSplitter = new InlineThinkSplitter();
  // Replay OpenRouter's opaque blocks in order on this turn's tool follow-ups only.
  const openRouter = URL.parse(url)?.href === "https://openrouter.ai/api/v1/chat/completions";
  const reasoningDetails: unknown[] = [];
  let roundUsage: UsageInfo | undefined;
  const collectedAnnotations: unknown[] = [];
  let collectedCitations: unknown[] = [];
  let collectedSearchResults: unknown[] = [];
  let collectedUsageCost: { total_cost?: number; request_cost?: number; search_queries?: number } | null =
    null;
  const toolCallsByIndex = new Map<number, { id: string; name: string; argumentsText: string }>();
  const indexByCallId = new Map<string, number>();
  let nextUnindexedSlot = 0;
  let lastActiveSlot = 0;

  let finished = false;
  stopReason = "end_turn";
  const contentType = res.headers.get("content-type") || "";
  if (!res.body || !contentType.includes("text/event-stream")) {
    // Non-streaming JSON fallback (some proxies ignore stream:true)
    const json = (await res.json()) as {
      error?: { message?: string } | string;
      citations?: unknown[];
      search_results?: unknown[];
      choices?: Array<{
        message?: {
          content?: string;
          reasoning_content?: string;
          reasoning?: string;
          reasoning_details?: unknown[];
          annotations?: unknown[];
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
        finish_reason?: string;
      }>;
      usage?: OpenAiUsage & {
        cost?: { total_cost?: number; request_cost?: number; search_queries?: number };
      };
    };
    if (json.error) {
      const msg =
        typeof json.error === "string" ? json.error : json.error.message || JSON.stringify(json.error);
      throw new Error(`${profile.name} 返回错误：${redactRuntimeSecrets(msg)}`);
    }
    const choice = json.choices?.[0];
    const thought = choice?.message?.reasoning_content || choice?.message?.reasoning || undefined;
    if (thought) {
      assistantReasoning += thought;
      callbacks?.onThoughtDelta?.(thought);
    }
    if (openRouter && Array.isArray(choice?.message?.reasoning_details)) {
      mergeReasoningDetails(reasoningDetails, choice.message.reasoning_details);
    }
    if (choice?.message?.content) {
      if (thought) {
        assistantText = choice.message.content;
        callbacks?.onTextDelta?.(assistantText);
      } else {
        const split = thinkSplitter.push(choice.message.content);
        const tail = thinkSplitter.flush();
        const inlineThought = `${split.thought}${tail.thought}`;
        const cleanText = `${split.text}${tail.text}`;
        if (inlineThought) {
          assistantReasoning += inlineThought;
          callbacks?.onThoughtDelta?.(inlineThought);
        }
        if (cleanText) {
          assistantText = cleanText;
          callbacks?.onTextDelta?.(cleanText);
        }
      }
    }
    if (Array.isArray(choice?.message?.annotations)) {
      collectedAnnotations.push(...choice.message.annotations);
    }
    if (Array.isArray(json.citations)) collectedCitations = json.citations;
    if (Array.isArray(json.search_results)) collectedSearchResults = json.search_results;
    if (json.usage?.cost && typeof json.usage.cost === "object") {
      collectedUsageCost = json.usage.cost;
    }
    (choice?.message?.tool_calls ?? []).forEach((tc, idx) => {
      toolCallsByIndex.set(idx, {
        id: tc.id || `call_${randomUUID().slice(0, 8)}`,
        name: tc.function?.name || "",
        argumentsText: tc.function?.arguments || "{}",
      });
    });
    roundUsage = openAiUsage(json.usage, model);
    stopReason = choice?.finish_reason || "end_turn";
    finished = true;
  } else {
    for await (const ev of iterateSseEvents(res.body, signal, streamIdleTimeoutMs)) {
      if (ev.data === "[DONE]") {
        finished ||= Boolean(
          assistantText.trim() || [...toolCallsByIndex.values()].some((call) => call.name)
        );
        break;
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        throw new Error(`${profile.name} 流式响应数据损坏，回复不完整`);
      }
      if (parsed.error) {
        const errObj = parsed.error as { message?: string } | string;
        const msg = typeof errObj === "string" ? errObj : errObj.message || JSON.stringify(errObj);
        throw new Error(`${profile.name} 流式响应中断：${redactRuntimeSecrets(msg)}`);
      }
      if (Array.isArray(parsed.citations)) collectedCitations = parsed.citations;
      if (Array.isArray(parsed.search_results)) collectedSearchResults = parsed.search_results;
      const usageObj = parsed.usage as
        | (OpenAiUsage & { cost?: { total_cost?: number; request_cost?: number; search_queries?: number } })
        | undefined;
      if (usageObj?.cost && typeof usageObj.cost === "object") {
        collectedUsageCost = usageObj.cost;
      }
      const sample = openAiUsage(usageObj, model);
      if (sample) {
        roundUsage = sample;
        callbacks?.onUsageProgress?.(sample);
      }
      const choices = parsed.choices as Array<{
        delta?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
          reasoning_details?: unknown[];
          annotations?: unknown[];
          tool_calls?: Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        message?: { annotations?: unknown[] };
        finish_reason?: string | null;
      }>;
      const choice = choices?.[0];
      if (!choice) continue;
      if (Array.isArray(choice.message?.annotations)) {
        collectedAnnotations.push(...choice.message.annotations);
      }
      if (choice.finish_reason) {
        finished = true;
        stopReason = choice.finish_reason;
      }
      const delta = choice.delta;
      if (!delta) continue;
      if (Array.isArray(delta.annotations)) {
        collectedAnnotations.push(...delta.annotations);
      }

      if (openRouter && Array.isArray(delta.reasoning_details)) {
        mergeReasoningDetails(reasoningDetails, delta.reasoning_details);
      }
      const thoughtChunk = delta.reasoning_content || delta.reasoning;
      if (thoughtChunk) {
        hasNativeReasoning = true;
        assistantReasoning += thoughtChunk;
        callbacks?.onStage?.("thinking", t("rt.stage.thinking"));
        callbacks?.onThoughtDelta?.(thoughtChunk);
      }
      if (delta.content) {
        if (hasNativeReasoning && !thinkSplitter.isActive && !delta.content.includes("<")) {
          callbacks?.onStage?.("responding", t("rt.stage.responding"));
          assistantText += delta.content;
          callbacks?.onTextDelta?.(delta.content);
        } else {
          const split = thinkSplitter.push(delta.content);
          if (split.thought) {
            assistantReasoning += split.thought;
            callbacks?.onStage?.("thinking", t("rt.stage.thinking"));
            callbacks?.onThoughtDelta?.(split.thought);
          }
          if (split.text) {
            callbacks?.onStage?.("responding", t("rt.stage.responding"));
            assistantText += split.text;
            callbacks?.onTextDelta?.(split.text);
          }
        }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          let idx: number;
          if (typeof tc.index === "number" && Number.isInteger(tc.index) && tc.index >= 0) {
            const slot = toolCallsByIndex.get(tc.index);
            if (tc.id && indexByCallId.has(tc.id) && indexByCallId.get(tc.id) !== tc.index) {
              idx = indexByCallId.get(tc.id)!;
            } else if (tc.id && slot && slot.id && slot.id !== tc.id && (slot.name || slot.argumentsText)) {
              while (toolCallsByIndex.has(nextUnindexedSlot)) nextUnindexedSlot += 1;
              idx = nextUnindexedSlot;
              nextUnindexedSlot += 1;
              indexByCallId.set(tc.id, idx);
            } else {
              idx = tc.index;
              if (tc.id) indexByCallId.set(tc.id, idx);
            }
          } else if (tc.id && indexByCallId.has(tc.id)) {
            idx = indexByCallId.get(tc.id)!;
          } else if (tc.id) {
            while (toolCallsByIndex.has(nextUnindexedSlot)) nextUnindexedSlot += 1;
            idx = nextUnindexedSlot;
            nextUnindexedSlot += 1;
            indexByCallId.set(tc.id, idx);
          } else {
            idx = lastActiveSlot;
          }
          lastActiveSlot = idx;
          const existing = toolCallsByIndex.get(idx) ?? {
            id: tc.id || `call_${randomUUID().slice(0, 8)}`,
            name: "",
            argumentsText: "",
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments) existing.argumentsText += tc.function.arguments;
          toolCallsByIndex.set(idx, existing);
        }
      }
    }
  }

  const grounding = extractOpenAiChatGrounding({
    annotations: collectedAnnotations,
    citations: collectedCitations,
    searchResults: collectedSearchResults,
    providerKey: searchCap.providerKey,
    serviceLabel: searchCap.label || profile.name,
    usageCost: collectedUsageCost,
  });
  if (grounding) {
    callbacks?.onWebGrounding?.(grounding);
    if (roundUsage) {
      roundUsage = {
        ...roundUsage,
        searchCount: grounding.searchCount,
        ...(grounding.costAmount != null
          ? {
              searchCostAmount: grounding.costAmount,
              cost: roundUsage.cost ?? {
                amount: grounding.costAmount,
                currency: grounding.costCurrency || "USD",
              },
            }
          : {}),
      };
    }
  }

  if (roundUsage) callbacks?.onUsage?.(roundUsage);
  const thinkTail = thinkSplitter.flush();
  if (thinkTail.thought) {
    assistantReasoning += thinkTail.thought;
    callbacks?.onThoughtDelta?.(thinkTail.thought);
  }
  if (thinkTail.text) {
    assistantText += thinkTail.text;
    callbacks?.onTextDelta?.(thinkTail.text);
  }
  if (signal?.aborted) return { stopReason: "cancelled" };
  if (!finished) throw new Error(`${profile.name} 流式响应提前结束，未收到完成事件`);
  const pendingTools = Array.from(toolCallsByIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => item)
    .filter((t) => t.name);
  const parsedTools = pendingTools.map((tc) => ({
    tc,
    parsed: parseToolArgsStrict(tc.argumentsText),
  }));

  const assistantMsg: Record<string, unknown> = {
    role: "assistant",
    content: assistantText || null,
    ...(parsedTools.length > 0
      ? {
          tool_calls: parsedTools.map(({ tc, parsed }) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: parsed.ok ? tc.argumentsText.trim() || "{}" : "{}",
            },
          })),
        }
      : {}),
  };
  if (reasoningDetails.length) {
    assistantMsg.reasoning_details = reasoningDetails;
  } else if (assistantReasoning) {
    assistantMsg[openRouter ? "reasoning" : "reasoning_content"] = assistantReasoning;
  }

  return {
    stopReason,
    assistant: assistantMsg,
    calls: parsedTools.map(({ tc, parsed }) => ({
      id: tc.id,
      name: tc.name,
      parsed,
      rawJson: tc.argumentsText,
    })),
  };
}

async function requestGemini(options: ProviderRequest): Promise<ApiCompletion> {
  const { profile, systemPrompt, callbacks, signal } = options;
  const model = options.modelId || profile.defaultModel || profile.models[0];
  if (!model) throw new Error(`Gemini API「${profile.name}」未配置可用模型`);

  const url = buildGeminiUrl(
    profile.baseUrl,
    `/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
  );
  const thinkingConfig = geminiThinkingConfig(model, options.thoughtLevel);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(profile.headers ?? {}),
  };
  if (profile.apiKey.trim()) {
    setHeaderCaseInsensitive(headers, "x-goog-api-key", profile.apiKey.trim());
  }

  const functionDeclarations = (options.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description,
    parameters: sanitizeSchemaForGemini(t.inputSchema),
  }));
  const searchCap = inspectNativeSearchCapability({
    profile,
    modelId: model,
    toolNames: (options.tools ?? []).map((t) => t.name),
    displayCompliant: options.nativeSearch?.displayCompliant,
  });
  let stopReason = "end_turn";
  const body: Record<string, unknown> = { contents: options.wireMessages };
  if (thinkingConfig) body.generationConfig = { thinkingConfig };
  if (systemPrompt.trim()) {
    body.systemInstruction = { parts: [{ text: systemPrompt }] };
  }
  if (functionDeclarations.length > 0) {
    body.tools = [{ functionDeclarations }];
  }
  decorateGeminiRequestForSearch(body, searchCap, options.nativeSearch);

  const fetchImpl = options.fetchImpl ?? fetch;
  const geminiHeaderTimeoutMs = options.headerTimeoutMs ?? 60_000;
  const geminiIdleTimeoutMs = options.streamIdleTimeoutMs ?? 90_000;
  const sendGemini = async () => {
    return await fetchWithResilience({
      // Create a fresh per-attempt header timeout inside fetchImpl so queue wait and retry
      // backoffs do not exhaust a single shared timeout across attempts.
      fetchImpl: async (reqUrl, reqInit) => {
        const headerGuard = createHeaderTimeoutSignal(signal, geminiHeaderTimeoutMs);
        try {
          return await fetchImpl(reqUrl, { ...(reqInit ?? {}), signal: headerGuard.signal });
        } finally {
          headerGuard.clear();
        }
      },
      url,
      init: {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      },
      providerName: profile.name,
      modelId: model,
      priority: options.priority,
      signal,
      maxRetries: options.maxRetries,
      sleep: options.retrySleep,
      breaker: options.breaker,
      onRetry: (info) => {
        const sec = (info.delayMs / 1000).toFixed(1);
        callbacks?.onStage?.(
          "waiting_response",
          `${profile.name} ${info.reason}，${sec}s 后第 ${info.attempt}/${info.maxRetries} 次重试…`
        );
      },
    });
  };
  let res = await sendGemini();
  if (res.status === 400 && body.generationConfig) {
    const errDetail = await readErrorBody(res);
    if (/thinking/i.test(errDetail)) {
      delete body.generationConfig;
      res = await sendGemini();
    } else {
      throw new Error(formatFriendlyUpstreamError(profile.name, res.status, errDetail));
    }
  }
  if (!res.ok) {
    throw new Error(formatFriendlyUpstreamError(profile.name, res.status, await readErrorBody(res)));
  }

  const modelParts: Array<Record<string, unknown>> = [];
  const calls: ApiToolRequest[] = [];
  let roundUsage: UsageInfo | undefined;
  let geminiSearchCount = 0;
  let failedFinishReason: string | undefined;

  let finished = false;
  const processGeminiChunk = (parsed: Record<string, unknown>) => {
    if (parsed.error) {
      const errObj = parsed.error as { message?: string } | string;
      const msg = typeof errObj === "string" ? errObj : errObj.message || JSON.stringify(errObj);
      throw new Error(`${profile.name} 流式响应错误：${redactRuntimeSecrets(msg)}`);
    }
    const promptFeedback = parsed.promptFeedback as { blockReason?: string } | undefined;
    if (promptFeedback?.blockReason) {
      throw new Error(`${profile.name} 请求被安全策略拦截：${promptFeedback.blockReason}`);
    }
    const usageMeta = parsed.usageMetadata as
      | {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          thoughtsTokenCount?: number;
          cachedContentTokenCount?: number;
          totalTokenCount?: number;
        }
      | undefined;
    if (typeof usageMeta?.totalTokenCount === "number" && usageMeta.totalTokenCount >= 0) {
      roundUsage = {
        used: usageMeta.totalTokenCount,
        size: resolveModelContextWindow(model, 1_048_576),
        inputTokens: usageMeta.promptTokenCount,
        outputTokens: usageMeta.candidatesTokenCount,
        thoughtTokens: usageMeta.thoughtsTokenCount,
        cachedTokens: usageMeta.cachedContentTokenCount,
        totalTokens: usageMeta.totalTokenCount,
        ...(geminiSearchCount > 0 ? { searchCount: geminiSearchCount } : {}),
      };
      callbacks?.onUsageProgress?.(roundUsage);
    }
    const candidates = parsed.candidates as Array<{
      content?: { parts?: Array<Record<string, unknown>> };
      groundingMetadata?: Record<string, unknown>;
      finishReason?: string;
    }>;
    const cand = candidates?.[0];
    if (!cand) return;
    if (cand.groundingMetadata) {
      const grounding = extractGeminiGrounding(
        cand.groundingMetadata,
        options.nativeSearch?.allowGroundingPersistence === true
      );
      if (grounding) {
        geminiSearchCount = Math.max(geminiSearchCount, grounding.searchCount);
        callbacks?.onWebGrounding?.(grounding);
      }
    }
    if (cand.finishReason && cand.finishReason !== "FINISH_REASON_UNSPECIFIED") {
      finished = true;
      stopReason = cand.finishReason;
      if (stopReason !== "STOP" && stopReason !== "MAX_TOKENS") {
        failedFinishReason = stopReason;
      }
    }
    if (failedFinishReason) return;
    for (const part of cand.content?.parts ?? []) {
      const thoughtSignature = typeof part.thoughtSignature === "string" ? part.thoughtSignature : undefined;
      if (part.thought && typeof part.text === "string") {
        callbacks?.onStage?.("thinking", t("rt.stage.thinking"));
        callbacks?.onThoughtDelta?.(part.text);
        if (thoughtSignature) {
          modelParts.push({ thought: true, text: part.text, thoughtSignature });
        }
      } else if (typeof part.text === "string") {
        callbacks?.onStage?.("responding", t("rt.stage.responding"));
        callbacks?.onTextDelta?.(part.text);
        modelParts.push(thoughtSignature ? { text: part.text, thoughtSignature } : { text: part.text });
      } else if (part.functionCall && typeof part.functionCall === "object") {
        const fc = part.functionCall as { id?: string; name?: string; args?: Record<string, unknown> };
        if (fc.name) {
          calls.push({
            id: fc.id || `gem_${randomUUID().slice(0, 8)}`,
            name: fc.name,
            wireId: fc.id,
            rawJson: JSON.stringify(fc.args ?? {}),
            parsed: parseToolArgsStrict(JSON.stringify(fc.args ?? {})),
          });
          modelParts.push(thoughtSignature ? { functionCall: fc, thoughtSignature } : { functionCall: fc });
        }
      } else if (thoughtSignature) {
        modelParts.push({ ...(part.thought ? { thought: true } : {}), thoughtSignature });
      }
    }
  };

  const contentType = res.headers.get("content-type") || "";
  if (!res.body || !contentType.includes("text/event-stream")) {
    const json = (await res.json()) as unknown;
    const chunks = Array.isArray(json) ? json : [json];
    for (const chunk of chunks) {
      if (chunk && typeof chunk === "object" && !Array.isArray(chunk)) {
        processGeminiChunk(chunk as Record<string, unknown>);
      }
    }
    if (!finished && !failedFinishReason && (modelParts.length > 0 || calls.length > 0)) {
      finished = true;
    }
  } else {
    for await (const ev of iterateSseEvents(res.body, signal, geminiIdleTimeoutMs)) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        throw new Error(`${profile.name} 流式响应数据损坏，回复不完整`);
      }
      processGeminiChunk(parsed);
    }
  }

  if (roundUsage) {
    if (geminiSearchCount > 0 && !roundUsage.searchCount) {
      roundUsage = { ...roundUsage, searchCount: geminiSearchCount };
    }
    callbacks?.onUsage?.(roundUsage);
  }
  if (signal?.aborted) return { stopReason: "cancelled" };
  if (failedFinishReason) throw new Error(`${profile.name} 未能完成回复：${failedFinishReason}`);
  if (!finished) throw new Error(`${profile.name} 流式响应提前结束，未收到完成事件`);

  return { stopReason, assistant: { role: "model", parts: modelParts }, calls };
}
