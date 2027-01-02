import { randomUUID } from "node:crypto";
import { t } from "@veloom/shared/I18nRuntime.js";
import { findModelSpec, normalizeModelKey, resolveModelContextWindow } from "@veloom/shared/ModelRegistry.js";
import type { UsageInfo } from "@veloom/shared/CoreTypes.js";
import {
  isSafeCitationHttpUrl,
  type WebSearchCitationItem,
  type WebSearchGroundingPayload,
} from "@veloom/shared/WebSearchTypes.js";
import { createHeaderTimeoutSignal, formatFriendlyUpstreamError } from "./DirectModelAutoAdapt.js";
import { redactRuntimeSecrets } from "@veloom/shared/StructuredLogger.js";
import { fetchWithResilience } from "./LlmResilience.js";
import {
  buildOpenAiUrl,
  iterateSseEvents,
  parseToolArgsStrict,
  readErrorBody,
  setHeaderCaseInsensitive,
  usesGpt6Responses,
  type ApiToolDefinition,
  type RunApiTurnOptions,
} from "./ApiClientStream.js";
import type { ApiCompletion, ApiToolRequest } from "./ApiClientProviders.js";

export interface ResponsesApiRequestOptions extends RunApiTurnOptions {
  wireMessages: Record<string, unknown>[];
  nativeWebSearch: boolean;
}

// Kept on this model loop's assistant message only. Symbols do not serialize
// into chat history or another provider's request.
const responseOutput = Symbol("responses.output");
type ResponseMessage = Record<string, unknown> & { [responseOutput]?: Record<string, unknown>[] };

function toResponsesInputItems(wireMessages: ResponseMessage[]): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  for (const msg of wireMessages) {
    const role = msg.role;
    if (role === "system") continue;
    if (role === "assistant" && msg[responseOutput]) {
      items.push(...msg[responseOutput]);
      continue;
    }
    if (role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: String(msg.tool_call_id ?? ""),
        output: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? ""),
      });
      continue;
    }
    if (role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      if (typeof msg.content === "string" && msg.content.trim()) {
        items.push({
          role: "assistant",
          content: [{ type: "output_text", text: msg.content }],
        });
      }
      for (const tc of msg.tool_calls as Array<{
        id?: string;
        function?: { name?: string; arguments?: string };
      }>) {
        items.push({
          type: "function_call",
          call_id: tc.id || `call_${randomUUID().slice(0, 8)}`,
          name: tc.function?.name ?? "",
          arguments: tc.function?.arguments ?? "{}",
        });
      }
      continue;
    }
    if (role === "user" || role === "assistant") {
      const content = msg.content;
      if (typeof content === "string") {
        if (role === "assistant") {
          items.push({ role, content });
          continue;
        }
        items.push({
          role,
          content: [{ type: "input_text", text: content }],
        });
      } else if (Array.isArray(content)) {
        const parts: Record<string, unknown>[] = [];
        for (const part of content as Array<Record<string, unknown>>) {
          if (part.type === "text" && typeof part.text === "string") {
            parts.push({ type: role === "assistant" ? "output_text" : "input_text", text: part.text });
          } else if (
            part.type === "image_url" &&
            part.image_url &&
            typeof (part.image_url as { url?: string }).url === "string"
          ) {
            parts.push({
              type: "input_image",
              image_url: (part.image_url as { url: string }).url,
            });
          }
        }
        if (parts.length > 0) items.push({ role, content: parts });
      }
    }
  }
  return items;
}

function buildResponsesTools(
  tools: ApiToolDefinition[] | undefined,
  nativeWebSearch: boolean
): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = nativeWebSearch ? [{ type: "web_search" }] : [];
  for (const t of tools ?? []) {
    result.push({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
      // Preserve optional parameters in the existing workspace and MCP schemas.
      strict: false,
    });
  }
  return result;
}

function responsesUsage(
  raw: Record<string, unknown> | undefined,
  model: string,
  searchCount: number
): UsageInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const inputTokens = typeof raw.input_tokens === "number" ? raw.input_tokens : undefined;
  const outputTokens = typeof raw.output_tokens === "number" ? raw.output_tokens : undefined;
  const totalTokens =
    typeof raw.total_tokens === "number"
      ? raw.total_tokens
      : inputTokens !== undefined && outputTokens !== undefined
        ? inputTokens + outputTokens
        : undefined;
  if (totalTokens === undefined || !Number.isFinite(totalTokens) || totalTokens < 0) return undefined;
  const outputDetails = raw.output_tokens_details as { reasoning_tokens?: number } | undefined;
  const inputDetails = raw.input_tokens_details as { cached_tokens?: number } | undefined;
  const reportedCost =
    raw.cost && typeof raw.cost === "object"
      ? (raw.cost as { total_cost?: number; amount?: number; currency?: string })
      : undefined;
  const costVal =
    typeof reportedCost?.amount === "number"
      ? reportedCost.amount
      : typeof reportedCost?.total_cost === "number"
        ? reportedCost.total_cost
        : null;
  const toolFee =
    typeof raw.web_search_cost === "number" && Number.isFinite(raw.web_search_cost)
      ? raw.web_search_cost
      : null;
  return {
    used: totalTokens,
    size: resolveModelContextWindow(model, 128_000),
    inputTokens,
    outputTokens,
    thoughtTokens: outputDetails?.reasoning_tokens,
    cachedTokens: inputDetails?.cached_tokens,
    totalTokens,
    searchCount: searchCount > 0 ? searchCount : undefined,
    searchCostAmount: toolFee,
    ...(costVal !== null ? { cost: { amount: costVal, currency: reportedCost?.currency || "USD" } } : {}),
  };
}

function modelSupportsResponsesReasoning(modelId: string): boolean {
  const spec = findModelSpec(modelId);
  if (spec) return spec.supportsReasoning;
  const normalized = normalizeModelKey(modelId);
  if (/^gpt-4(?:[.-]|o|$)/i.test(normalized)) return false;
  return /^(?:o[134](?:[-.]|$)|gpt-(?:[5-9]|\d{2,})(?:[-.]|$)|.*codex\b)/i.test(normalized);
}

export async function requestOpenAiResponses(options: ResponsesApiRequestOptions): Promise<ApiCompletion> {
  const { profile, callbacks, signal } = options;
  const model = options.modelId || profile.defaultModel || profile.models[0];
  if (!model) throw new Error(`API 供应商「${profile.name}」未配置可用模型`);

  const url = buildOpenAiUrl(profile.baseUrl, "/responses");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(profile.headers ?? {}),
  };
  if (profile.apiKey.trim()) {
    setHeaderCaseInsensitive(headers, "Authorization", `Bearer ${profile.apiKey.trim()}`);
  }

  const tools = buildResponsesTools(options.tools, options.nativeWebSearch);
  const supportsReasoning = modelSupportsResponsesReasoning(model);
  const body: Record<string, unknown> = {
    model,
    input: toResponsesInputItems(options.wireMessages),
    store: false,
    ...(tools.length ? { tools } : {}),
    ...(tools.length && supportsReasoning ? { include: ["reasoning.encrypted_content"] } : {}),
    stream: true,
  };
  if (options.systemPrompt.trim()) {
    body.instructions = options.systemPrompt.trim();
  }
  if (supportsReasoning && options.thoughtLevel) {
    const effort = options.thoughtLevel.toLowerCase();
    if (!["off", "none", "disabled"].includes(effort)) body.reasoning = { effort };
    else if (usesGpt6Responses(profile, model)) body.reasoning = { effort: "none" };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const headerTimeoutMs = options.headerTimeoutMs ?? 60_000;
  const sendResponsesRequest = () =>
    fetchWithResilience({
      // Create a fresh per-attempt header timeout inside fetchImpl so queue wait and retry
      // backoffs do not exhaust a single shared timeout across attempts.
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

  let res = await sendResponsesRequest();
  if (
    (res.status === 400 || res.status === 422) &&
    (body.reasoning !== undefined || body.include !== undefined)
  ) {
    const errDetail = await readErrorBody(res);
    if (/(?:reasoning|encrypted_content|include)/i.test(errDetail)) {
      delete body.reasoning;
      delete body.include;
      res = await sendResponsesRequest();
    } else {
      throw new Error(formatFriendlyUpstreamError(profile.name, res.status, errDetail));
    }
  }

  if (!res.ok) {
    throw new Error(formatFriendlyUpstreamError(profile.name, res.status, await readErrorBody(res)));
  }

  let assistantText = "";
  let assistantReasoning = "";
  let stopReason = "end_turn";
  let finished = false;
  let roundUsage: UsageInfo | undefined;

  const citations: WebSearchCitationItem[] = [];
  const seenCitations = new Set<string>();
  const searchQueries: string[] = [];
  const seenSearchIds = new Set<string>();
  const failedSearchIds = new Set<string>();
  const completedSearchIds = new Set<string>();
  const fnCalls = new Map<string, { callId: string; name: string; argumentsText: string }>();
  const itemIdToCallId = new Map<string, string>();
  const doneItems = new Map<number, Record<string, unknown>>();
  let output: Record<string, unknown>[] = [];

  const pushUrlCitation = (raw: Record<string, unknown>) => {
    const urlStr = typeof raw.url === "string" ? raw.url.trim() : "";
    if (!isSafeCitationHttpUrl(urlStr)) return;
    const startOffset =
      typeof raw.start_index === "number" && Number.isInteger(raw.start_index) ? raw.start_index : undefined;
    const endOffset =
      typeof raw.end_index === "number" && Number.isInteger(raw.end_index) ? raw.end_index : undefined;
    const key = `${urlStr}|${startOffset ?? ""}|${endOffset ?? ""}`;
    if (seenCitations.has(key)) return;
    seenCitations.add(key);
    citations.push({
      index: citations.length + 1,
      title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : urlStr,
      url: urlStr,
      provider: "openai",
      startOffset,
      endOffset,
      displayPolicy: "standard",
      persistAllowed: true,
    });
  };

  const inspectOutputItems = (items: unknown[]) => {
    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      if (item.type === "web_search_call") {
        const callId = typeof item.id === "string" ? item.id : `ws_${seenSearchIds.size + 1}`;
        seenSearchIds.add(callId);
        const action = item.action as { query?: string } | undefined;
        if (typeof action?.query === "string" && action.query.trim()) {
          searchQueries.push(action.query.trim());
        }
        if (item.status === "failed" || item.status === "incomplete") {
          failedSearchIds.add(callId);
        } else if (item.status === "completed") {
          completedSearchIds.add(callId);
        }
      } else if (item.type === "function_call") {
        const itemId = typeof item.id === "string" && item.id ? item.id : "";
        const callId = String(item.call_id ?? item.id ?? `call_${randomUUID().slice(0, 8)}`);
        const prev = fnCalls.get(callId) ?? (itemId && itemId !== callId ? fnCalls.get(itemId) : undefined);
        if (itemId) {
          itemIdToCallId.set(itemId, callId);
          if (itemId !== callId) fnCalls.delete(itemId);
        }
        const name = String(item.name ?? prev?.name ?? "");
        const incomingArgs = typeof item.arguments === "string" ? item.arguments : "";
        const argsText = incomingArgs || prev?.argumentsText || "{}";
        if (name) fnCalls.set(callId, { callId, name, argumentsText: argsText });
      } else if (item.type === "message" && Array.isArray(item.content)) {
        for (const contentPart of item.content as Array<Record<string, unknown>>) {
          if (Array.isArray(contentPart.annotations)) {
            for (const ann of contentPart.annotations as Array<Record<string, unknown>>) {
              if (ann.type === "url_citation") pushUrlCitation(ann);
            }
          }
        }
      }
    }
  };

  const readCompletedOutput = (items: Record<string, unknown>[]) => {
    output = items;
    inspectOutputItems(items);
    if (assistantText) return;
    for (const item of items) {
      if (item.type !== "message" || !Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (part.type === "output_text" && typeof part.text === "string") {
          assistantText += part.text;
          callbacks?.onTextDelta?.(part.text);
        }
      }
    }
  };
  const contentType = res.headers.get("content-type") || "";
  if (!res.body || !contentType.includes("text/event-stream")) {
    const json = (await res.json()) as Record<string, unknown>;
    if (json.error) {
      const errObj = json.error as { message?: string } | string;
      const rawErr = typeof errObj === "string" ? errObj : errObj.message || JSON.stringify(errObj);
      throw new Error(`${profile.name} 返回错误：${redactRuntimeSecrets(rawErr).slice(0, 500)}`);
    }
    if (Array.isArray(json.output)) {
      readCompletedOutput(json.output);
    } else if (typeof json.output_text === "string") {
      assistantText = json.output_text;
      callbacks?.onTextDelta?.(assistantText);
    }
    const searchCount = Math.max(seenSearchIds.size, completedSearchIds.size);
    roundUsage = responsesUsage(json.usage as Record<string, unknown> | undefined, model, searchCount);
    const incompleteReason = String(
      (json.incomplete_details as { reason?: unknown } | undefined)?.reason ?? ""
    ).toLowerCase();
    stopReason =
      typeof json.status === "string" && json.status === "incomplete"
        ? incompleteReason === "content_filter"
          ? "content_filter"
          : "length"
        : "end_turn";
    finished = true;
  } else {
    for await (const ev of iterateSseEvents(res.body, signal, options.streamIdleTimeoutMs ?? 90_000)) {
      if (ev.data === "[DONE]") {
        break;
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        throw new Error(`${profile.name} 流式响应数据损坏，回复不完整`);
      }
      const evType = String(parsed.type ?? ev.event ?? "");
      if (evType === "error" || evType === "response.failed") {
        const errRec = (parsed.error ?? (parsed.response as Record<string, unknown> | undefined)?.error) as
          | { message?: string }
          | string
          | undefined;
        const msg = typeof errRec === "string" ? errRec : errRec?.message || JSON.stringify(errRec ?? parsed);
        throw new Error(`${profile.name} Responses 流式错误：${redactRuntimeSecrets(msg)}`);
      }
      if (
        evType === "response.web_search_call.in_progress" ||
        evType === "response.web_search_call.searching"
      ) {
        const id = typeof parsed.item_id === "string" ? parsed.item_id : `ws_${seenSearchIds.size + 1}`;
        seenSearchIds.add(id);
        callbacks?.onStage?.("tooling", t("rt.stage.openaiWebSearching"));
      } else if (evType === "response.web_search_call.completed") {
        const id = typeof parsed.item_id === "string" ? parsed.item_id : `ws_${seenSearchIds.size + 1}`;
        seenSearchIds.add(id);
        completedSearchIds.add(id);
      } else if (evType === "response.web_search_call.failed") {
        const id = typeof parsed.item_id === "string" ? parsed.item_id : `ws_${seenSearchIds.size + 1}`;
        seenSearchIds.add(id);
        failedSearchIds.add(id);
      } else if (evType === "response.reasoning_summary_text.delta" && typeof parsed.delta === "string") {
        assistantReasoning += parsed.delta;
        callbacks?.onStage?.("thinking", t("rt.stage.thinking"));
        callbacks?.onThoughtDelta?.(parsed.delta);
      } else if (evType === "response.output_text.delta" && typeof parsed.delta === "string") {
        callbacks?.onStage?.("responding", t("rt.stage.responding"));
        assistantText += parsed.delta;
        callbacks?.onTextDelta?.(parsed.delta);
      } else if (evType === "response.output_text.annotation.added") {
        const ann = (parsed.annotation ?? parsed) as Record<string, unknown>;
        if (ann.type === "url_citation") pushUrlCitation(ann);
      } else if (evType === "response.output_item.added" || evType === "response.output_item.done") {
        const item = parsed.item as Record<string, unknown> | undefined;
        if (item) {
          if (evType === "response.output_item.done") {
            doneItems.set(
              typeof parsed.output_index === "number" ? parsed.output_index : doneItems.size,
              item
            );
          }
          if (item.type === "function_call") {
            const itemId = typeof item.id === "string" && item.id ? item.id : "";
            const callId =
              (typeof item.call_id === "string" && item.call_id ? item.call_id : "") ||
              (itemId ? itemIdToCallId.get(itemId) : undefined) ||
              itemId ||
              `call_${randomUUID().slice(0, 8)}`;
            if (itemId) itemIdToCallId.set(itemId, callId);
            let existing = fnCalls.get(callId);
            if (!existing && itemId && itemId !== callId && fnCalls.has(itemId)) {
              existing = fnCalls.get(itemId)!;
              existing.callId = callId;
              fnCalls.delete(itemId);
            }
            existing ??= { callId, name: "", argumentsText: "" };
            if (typeof item.name === "string" && item.name) existing.name = item.name;
            if (typeof item.arguments === "string" && item.arguments) existing.argumentsText = item.arguments;
            fnCalls.set(callId, existing);
          } else if (evType === "response.output_item.done") {
            inspectOutputItems([item]);
          }
        }
      } else if (evType === "response.function_call_arguments.delta") {
        const rawItemId = String(parsed.item_id ?? "");
        if (rawItemId) {
          const canonicalKey = itemIdToCallId.get(rawItemId) ?? rawItemId;
          const existing = fnCalls.get(canonicalKey) ?? {
            callId: canonicalKey,
            name: "",
            argumentsText: "",
          };
          if (typeof parsed.delta === "string") existing.argumentsText += parsed.delta;
          fnCalls.set(canonicalKey, existing);
        }
      } else if (evType === "response.completed" || evType === "response.incomplete") {
        finished = true;
        const resp = parsed.response as Record<string, unknown> | undefined;
        const incompleteReason = String(
          (resp?.incomplete_details as { reason?: unknown } | undefined)?.reason ?? ""
        ).toLowerCase();
        stopReason =
          evType === "response.incomplete"
            ? incompleteReason === "content_filter"
              ? "content_filter"
              : "length"
            : "end_turn";
        if (resp && Array.isArray(resp.output)) {
          readCompletedOutput(resp.output);
        }
        const searchCount = Math.max(seenSearchIds.size, completedSearchIds.size);
        roundUsage = responsesUsage(resp?.usage as Record<string, unknown> | undefined, model, searchCount);
        if (roundUsage) callbacks?.onUsageProgress?.(roundUsage);
      }
    }
  }

  const searchCount = Math.max(seenSearchIds.size, completedSearchIds.size);
  if (searchCount > 0 || citations.length > 0 || failedSearchIds.size > 0) {
    const allSearchesFailed =
      failedSearchIds.size > 0 && completedSearchIds.size === 0 && citations.length === 0;
    const grounding: WebSearchGroundingPayload = {
      provider: "openai",
      serviceLabel: t("rt.search.openaiResponsesLabel"),
      channelKind: "native",
      ...(searchQueries.length ? { queries: Array.from(new Set(searchQueries)) } : {}),
      citations,
      persistAllowed: true,
      searchCount,
      costAmount: roundUsage?.searchCostAmount ?? roundUsage?.cost?.amount ?? null,
      costCurrency: roundUsage?.cost?.currency ?? (roundUsage?.searchCostAmount != null ? "USD" : null),
      ...(allSearchesFailed
        ? {
            unverifiedNotice: t("rt.search.openaiFailedNotice"),
          }
        : {}),
    };
    callbacks?.onWebGrounding?.(grounding);
  }

  if (roundUsage) callbacks?.onUsage?.(roundUsage);
  if (signal?.aborted) return { stopReason: "cancelled" };
  if (!finished) throw new Error(`${profile.name} Responses 流式响应提前结束，未收到完成事件`);

  const parsedCalls: ApiToolRequest[] = Array.from(fnCalls.values())
    .filter((tc) => Boolean(tc.name))
    .map((tc) => ({
      id: tc.callId,
      name: tc.name,
      rawJson: tc.argumentsText,
      parsed: parseToolArgsStrict(tc.argumentsText),
    }));

  // Stateless continuation requires the original ordered output, including
  // encrypted reasoning and message phases, before the function results.
  if (!output.length && doneItems.size) {
    output = [...doneItems].sort(([a], [b]) => a - b).map(([, item]) => item);
  }
  const replay =
    parsedCalls.length > 0 &&
    parsedCalls.every((call) =>
      output.some((item) => item.type === "function_call" && item.call_id === call.id)
    );
  const assistantMsg: ResponseMessage = {
    role: "assistant",
    ...(replay ? { [responseOutput]: output } : {}),
    content: assistantText || null,
    ...(parsedCalls.length
      ? {
          tool_calls: parsedCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: tc.parsed.ok ? tc.rawJson.trim() || "{}" : "{}",
            },
          })),
        }
      : {}),
    ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}),
  };

  return { stopReason, assistant: assistantMsg, calls: parsedCalls };
}
