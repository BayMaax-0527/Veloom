import { randomUUID } from "node:crypto";
import { modelSupportsVision, resolveModelContextWindow } from "../../shared/src/ModelRegistry.js";
import type { UsageInfo } from "../../shared/src/Types.js";
import { isContextOverflowError } from "./ApiClientRetry.js";
import { fetchWithResilience } from "./LlmResilience.js";
import { geminiThinkingConfig } from "./GeminiThinking.js";
import {
  anthropicUsage,
  buildAnthropicUrl,
  buildGeminiUrl,
  buildOpenAiUrl,
  iterateSseEvents,
  mapAnthropicBudget,
  mergeAnthropicUsage,
  normalizeStrictAlternationMessages,
  openAiUsage,
  parseToolArgsStrict,
  readErrorBody,
  sanitizeSchemaForGemini,
  truncatePreview,
  type AnthropicUsage,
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
      `当前所选模型「${model}」为纯文本模型，不支持图片视觉输入。请切换到支持视觉的模型（如 GPT-4o、Claude、Gemini、Qwen-VL 等），或移除图片附件后重试。`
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

export async function runOpenAiCompatibleTurn(options: RunApiTurnOptions): Promise<{ stopReason: string }> {
  const { profile, systemPrompt, callbacks, signal } = options;
  const model = options.modelId || profile.defaultModel || profile.models[0];
  if (!model) throw new Error(`API 供应商「${profile.name}」未配置可用模型`);
  const safeMessages = prepareMessagesForModelVision(model, options.messages);

  const url = buildOpenAiUrl(profile.baseUrl, "/chat/completions");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(profile.headers ?? {}),
  };
  if (profile.apiKey.trim()) {
    headers.Authorization = `Bearer ${profile.apiKey.trim()}`;
  }

  const apiMessages: Array<Record<string, unknown>> = [];
  if (systemPrompt.trim()) {
    apiMessages.push({ role: "system", content: systemPrompt });
  }
  for (const m of safeMessages) {
    const trimmed = m.content.trim();
    if (!trimmed && !(m.images && m.images.length > 0)) continue;
    if (m.role === "user" && m.images && m.images.length > 0) {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ type: "text", text: m.content });
      for (const img of m.images) {
        parts.push({
          type: "image_url",
          image_url: { url: `data:${img.mimeType || "image/png"};base64,${img.dataBase64}` },
        });
      }
      apiMessages.push({ role: "user", content: parts });
    } else {
      apiMessages.push({ role: m.role, content: m.content });
    }
  }

  const toolDefs = (options.tools ?? []).map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
  const toolKindMap = new Map((options.tools ?? []).map((t) => [t.name, t.kind || "other"]));

  const maxRounds = options.maxToolRounds ?? 8;
  let stopReason = "end_turn";
  let includeStreamUsage = true;

  for (let round = 0; round <= maxRounds; round += 1) {
    if (signal?.aborted) return { stopReason: "cancelled" };
    callbacks?.onStage?.(
      "waiting_response",
      round === 0 ? `正在请求 ${model}…` : "工具已完成，等待模型继续…"
    );

    const body: Record<string, unknown> = {
      model,
      messages: apiMessages,
      stream: true,
    };
    if (includeStreamUsage) body.stream_options = { include_usage: true };
    if (toolDefs.length > 0 && round < maxRounds) {
      body.tools = toolDefs;
      body.tool_choice = "auto";
    }
    if (options.thoughtLevel && !["off", "none", "disabled"].includes(options.thoughtLevel.toLowerCase())) {
      body.reasoning_effort = options.thoughtLevel;
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    const sendRequest = () =>
      fetchWithResilience({
        fetchImpl,
        url,
        init: {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal,
        },
        providerName: profile.name,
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
    let res = await sendRequest();
    if (includeStreamUsage && (res.status === 400 || res.status === 422)) {
      const detail = await readErrorBody(res);
      if (!/\b(stream_options|include_usage)\b/i.test(detail)) {
        throw new Error(`${profile.name} 请求失败 (${res.status})：${detail}`);
      }
      // Some compatible endpoints explicitly reject this optional protocol field.
      includeStreamUsage = false;
      delete body.stream_options;
      res = await sendRequest();
    }
    if (!res.ok) {
      throw new Error(`${profile.name} 请求失败 (${res.status})：${await readErrorBody(res)}`);
    }

    let assistantText = "";
    let assistantReasoning = "";
    let roundUsage: UsageInfo | undefined;
    const toolCallsByIndex = new Map<number, { id: string; name: string; argumentsText: string }>();
    const indexByCallId = new Map<string, number>();
    let nextUnindexedSlot = 0;

    let finished = false;
    stopReason = "end_turn";
    const contentType = res.headers.get("content-type") || "";
    if (!res.body || !contentType.includes("text/event-stream")) {
      // Non-streaming JSON fallback (some proxies ignore stream:true)
      const json = (await res.json()) as {
        error?: { message?: string } | string;
        choices?: Array<{
          message?: {
            content?: string;
            reasoning_content?: string;
            tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
          };
          finish_reason?: string;
        }>;
        usage?: OpenAiUsage;
      };
      if (json.error) {
        const msg =
          typeof json.error === "string" ? json.error : json.error.message || JSON.stringify(json.error);
        throw new Error(`${profile.name} 返回错误：${msg}`);
      }
      const choice = json.choices?.[0];
      if (choice?.message?.reasoning_content) {
        assistantReasoning += choice.message.reasoning_content;
        callbacks?.onThoughtDelta?.(choice.message.reasoning_content);
      }
      if (choice?.message?.content) {
        assistantText = choice.message.content;
        callbacks?.onTextDelta?.(assistantText);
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
      for await (const ev of iterateSseEvents(res.body, signal)) {
        if (ev.data === "[DONE]") {
          finished = true;
          break;
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (parsed.error) {
          const errObj = parsed.error as { message?: string } | string;
          const msg = typeof errObj === "string" ? errObj : errObj.message || JSON.stringify(errObj);
          throw new Error(`${profile.name} 流式响应中断：${msg}`);
        }
        const sample = openAiUsage(parsed.usage as OpenAiUsage | undefined, model);
        if (sample) {
          roundUsage = sample;
          callbacks?.onUsageProgress?.(sample);
        }
        const choices = parsed.choices as Array<{
          delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
          finish_reason?: string | null;
        }>;
        const choice = choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) {
          finished = true;
          stopReason = choice.finish_reason;
        }
        const delta = choice.delta;
        if (!delta) continue;

        const thoughtChunk = delta.reasoning_content ?? delta.reasoning;
        if (thoughtChunk) {
          assistantReasoning += thoughtChunk;
          callbacks?.onStage?.("thinking", "思考中…");
          callbacks?.onThoughtDelta?.(thoughtChunk);
        }
        if (delta.content) {
          callbacks?.onStage?.("responding", "正在生成回复…");
          assistantText += delta.content;
          callbacks?.onTextDelta?.(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            let idx: number;
            if (typeof tc.index === "number" && Number.isInteger(tc.index) && tc.index >= 0) {
              idx = tc.index;
              if (tc.id) indexByCallId.set(tc.id, idx);
            } else if (tc.id && indexByCallId.has(tc.id)) {
              idx = indexByCallId.get(tc.id)!;
            } else if (tc.id) {
              while (toolCallsByIndex.has(nextUnindexedSlot)) nextUnindexedSlot += 1;
              idx = nextUnindexedSlot;
              nextUnindexedSlot += 1;
              indexByCallId.set(tc.id, idx);
            } else {
              idx = Math.max(0, nextUnindexedSlot - 1);
            }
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

    if (roundUsage) callbacks?.onUsage?.(roundUsage);
    if (signal?.aborted) return { stopReason: "cancelled" };
    if (!finished) throw new Error(`${profile.name} 流式响应提前结束，未收到完成事件`);
    const pendingTools = Array.from(toolCallsByIndex.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, item]) => item)
      .filter((t) => t.name);
    if (pendingTools.length === 0 || !options.executeTool || round >= maxRounds) {
      break;
    }

    const parsedTools = pendingTools.map((tc) => ({
      tc,
      parsed: parseToolArgsStrict(tc.argumentsText),
    }));

    const assistantMsg: Record<string, unknown> = {
      role: "assistant",
      content: assistantText || null,
      tool_calls: parsedTools.map(({ tc, parsed }) => ({
        id: tc.id,
        type: "function",
        function: {
          name: tc.name,
          arguments: parsed.ok ? tc.argumentsText || "{}" : "{}",
        },
      })),
    };
    if (assistantReasoning) {
      assistantMsg.reasoning_content = assistantReasoning;
    }
    apiMessages.push(assistantMsg);

    for (const { tc, parsed } of parsedTools) {
      if (signal?.aborted) return { stopReason: "cancelled" };
      const kind = toolKindMap.get(tc.name) || "other";
      if (!parsed.ok) {
        callbacks?.onToolCall?.({
          toolCallId: tc.id,
          title: tc.name,
          name: tc.name,
          kind,
          status: "failed",
          inputPreview: truncatePreview(tc.argumentsText || "", 700),
        });
        callbacks?.onToolCallUpdate?.({
          toolCallId: tc.id,
          status: "failed",
          outputPreview: parsed.error,
        });
        apiMessages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: parsed.error,
        });
        continue;
      }
      const parsedArgs = parsed.args;
      callbacks?.onStage?.("tooling", `正在执行：${tc.name}`);
      callbacks?.onToolCall?.({
        toolCallId: tc.id,
        title: tc.name,
        name: tc.name,
        kind,
        status: "in_progress",
        inputPreview: truncatePreview(JSON.stringify(parsedArgs, null, 2), 700),
      });

      const execRes = await options.executeTool(tc.name, parsedArgs);
      callbacks?.onToolCallUpdate?.({
        toolCallId: tc.id,
        status: execRes.isError ? "failed" : "completed",
        outputPreview: truncatePreview(execRes.outputText, 2400),
        locations: execRes.locations,
        diffs: execRes.diffs,
      });

      apiMessages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: execRes.outputText,
      });
    }
  }

  return { stopReason };
}

export async function runAnthropicTurn(options: RunApiTurnOptions): Promise<{ stopReason: string }> {
  const { profile, systemPrompt, callbacks, signal } = options;
  const model = options.modelId || profile.defaultModel || profile.models[0];
  if (!model) throw new Error(`Anthropic API「${profile.name}」未配置可用模型`);
  const safeMessages = prepareMessagesForModelVision(model, options.messages);

  const url = buildAnthropicUrl(profile.baseUrl, "/v1/messages");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    ...(profile.headers ?? {}),
  };
  if (profile.apiKey.trim()) headers["x-api-key"] = profile.apiKey.trim();

  const normalizedMessages = normalizeStrictAlternationMessages(safeMessages);
  const apiMessages: Array<Record<string, unknown>> = normalizedMessages.map((m) => {
    if (m.role === "user" && m.images && m.images.length > 0) {
      const blocks: Array<Record<string, unknown>> = [];
      for (const img of m.images) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: img.mimeType || "image/png",
            data: img.dataBase64,
          },
        });
      }
      if (m.content) blocks.push({ type: "text", text: m.content });
      return { role: "user", content: blocks };
    }
    return { role: m.role, content: m.content };
  });

  const toolDefs = (options.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }));
  const toolKindMap = new Map((options.tools ?? []).map((t) => [t.name, t.kind || "other"]));
  const thinkingBudget = mapAnthropicBudget(options.thoughtLevel);
  const maxRounds = options.maxToolRounds ?? 8;
  let stopReason = "end_turn";

  for (let round = 0; round <= maxRounds; round += 1) {
    if (signal?.aborted) return { stopReason: "cancelled" };
    callbacks?.onStage?.(
      "waiting_response",
      round === 0 ? `正在请求 ${model}…` : "工具已完成，等待模型继续…"
    );

    const initialMaxTokens = thinkingBudget ? Math.max(16384, thinkingBudget + 16384) : 16384;
    const body: Record<string, unknown> = {
      model,
      max_tokens: initialMaxTokens,
      messages: apiMessages,
      stream: true,
    };
    if (systemPrompt.trim()) body.system = systemPrompt;
    if (toolDefs.length > 0 && round < maxRounds) body.tools = toolDefs;
    if (thinkingBudget) {
      body.thinking = { type: "enabled", budget_tokens: thinkingBudget };
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    const sendAnthropic = () =>
      fetchWithResilience({
        fetchImpl,
        url,
        init: {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal,
        },
        providerName: profile.name,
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
    let res = await sendAnthropic();
    if (res.status === 400 && typeof body.max_tokens === "number") {
      const errDetail = await readErrorBody(res);
      if (!isContextOverflowError(errDetail) && /max_tokens/i.test(errDetail)) {
        const matched =
          errDetail.match(
            /(?:<=|at most|maximum(?:\s+allowed)?(?:\s+is)?|limit(?:\s+of)?)\s*:?\s*(\d{4,6})/i
          ) ?? errDetail.match(/max_tokens\s*[:=]\s*\d+\s*>\s*(\d{4,6})/i);
        const lowered = matched?.[1] ? Number(matched[1]) : body.max_tokens > 8192 ? 8192 : 4096;
        if (Number.isSafeInteger(lowered) && lowered >= 1024 && lowered < body.max_tokens) {
          body.max_tokens = lowered;
          const th = body.thinking as { budget_tokens?: number } | undefined;
          if (th && typeof th.budget_tokens === "number" && th.budget_tokens >= lowered) {
            if (lowered > 2048) body.thinking = { type: "enabled", budget_tokens: lowered - 1024 };
            else delete body.thinking;
          }
          res = await sendAnthropic();
        } else {
          throw new Error(`${profile.name} 请求失败 (${res.status})：${errDetail}`);
        }
      } else {
        throw new Error(`${profile.name} 请求失败 (${res.status})：${errDetail}`);
      }
    }
    if (!res.ok) {
      throw new Error(`${profile.name} 请求失败 (${res.status})：${await readErrorBody(res)}`);
    }

    const contentBlocks: Array<Record<string, unknown>> = [];
    const blockState = new Map<
      number,
      {
        type: string;
        id?: string;
        name?: string;
        text: string;
        signature: string;
        data?: string;
        inputJson: string;
      }
    >();
    let snapshot: AnthropicUsage = {};
    let finished = false;
    stopReason = "end_turn";

    if (!res.body) throw new Error(`${profile.name} 未返回响应流`);
    for await (const ev of iterateSseEvents(res.body, signal)) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = String(parsed.type ?? ev.event ?? "");
      if (type === "error") {
        const errObj = parsed.error as { message?: string; type?: string } | undefined;
        throw new Error(`${profile.name} 流式响应错误：${errObj?.message || errObj?.type || ev.data}`);
      }
      if (type === "message_start") {
        const msg = parsed.message as { usage?: AnthropicUsage } | undefined;
        snapshot = mergeAnthropicUsage(snapshot, msg?.usage);
      } else if (type === "content_block_start") {
        const index = Number(parsed.index ?? 0);
        const cb = (parsed.content_block ?? {}) as Record<string, unknown>;
        blockState.set(index, {
          type: String(cb.type ?? "text"),
          id: typeof cb.id === "string" ? cb.id : undefined,
          name: typeof cb.name === "string" ? cb.name : undefined,
          text: typeof cb.thinking === "string" ? cb.thinking : typeof cb.text === "string" ? cb.text : "",
          signature: typeof cb.signature === "string" ? cb.signature : "",
          data: typeof cb.data === "string" ? cb.data : undefined,
          inputJson: "",
        });
      } else if (type === "content_block_delta") {
        const index = Number(parsed.index ?? 0);
        const delta = (parsed.delta ?? {}) as Record<string, unknown>;
        const state = blockState.get(index);
        if (!state) continue;
        if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          callbacks?.onStage?.("thinking", "思考中…");
          state.text += delta.thinking;
          callbacks?.onThoughtDelta?.(delta.thinking);
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          state.signature += delta.signature;
        } else if (delta.type === "text_delta" && typeof delta.text === "string") {
          callbacks?.onStage?.("responding", "正在生成回复…");
          state.text += delta.text;
          callbacks?.onTextDelta?.(delta.text);
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          state.inputJson += delta.partial_json;
        }
      } else if (type === "message_delta") {
        const delta = parsed.delta as { stop_reason?: string } | undefined;
        if (delta?.stop_reason) {
          finished = true;
          stopReason = delta.stop_reason;
        }
        snapshot = mergeAnthropicUsage(snapshot, parsed.usage as AnthropicUsage | undefined);
        const sample = anthropicUsage(snapshot, model);
        if (sample) callbacks?.onUsageProgress?.(sample);
      } else if (type === "message_stop") {
        finished = true;
        break;
      }
    }

    const roundUsage = anthropicUsage(snapshot, model);
    if (roundUsage) callbacks?.onUsage?.(roundUsage);
    if (signal?.aborted) return { stopReason: "cancelled" };
    if (!finished) throw new Error(`${profile.name} 流式响应提前结束，未收到完成事件`);
    const toolUses: Array<{
      id: string;
      name: string;
      parsed: ReturnType<typeof parseToolArgsStrict>;
      rawJson: string;
    }> = [];
    for (const [, st] of Array.from(blockState.entries()).sort((a, b) => a[0] - b[0])) {
      if (st.type === "thinking") {
        // Anthropic strictly requires unmodified thinking + signature blocks on tool-use turns
        contentBlocks.push({
          type: "thinking",
          thinking: st.text,
          ...(st.signature ? { signature: st.signature } : {}),
        });
      } else if (st.type === "redacted_thinking" && st.data) {
        contentBlocks.push({ type: "redacted_thinking", data: st.data });
      } else if (st.type === "text" && st.text) {
        contentBlocks.push({ type: "text", text: st.text });
      } else if (st.type === "tool_use" && st.name) {
        const parsed = parseToolArgsStrict(st.inputJson);
        const id = st.id || `tool_${randomUUID().slice(0, 8)}`;
        contentBlocks.push({ type: "tool_use", id, name: st.name, input: parsed.ok ? parsed.args : {} });
        toolUses.push({ id, name: st.name, parsed, rawJson: st.inputJson });
      }
    }

    if (toolUses.length === 0 || !options.executeTool || round >= maxRounds) {
      break;
    }

    apiMessages.push({ role: "assistant", content: contentBlocks });
    const toolResultBlocks: Array<Record<string, unknown>> = [];

    for (const tu of toolUses) {
      if (signal?.aborted) return { stopReason: "cancelled" };
      const kind = toolKindMap.get(tu.name) || "other";
      if (!tu.parsed.ok) {
        callbacks?.onToolCall?.({
          toolCallId: tu.id,
          title: tu.name,
          name: tu.name,
          kind,
          status: "failed",
          inputPreview: truncatePreview(tu.rawJson, 700),
        });
        callbacks?.onToolCallUpdate?.({
          toolCallId: tu.id,
          status: "failed",
          outputPreview: tu.parsed.error,
        });
        toolResultBlocks.push({
          type: "tool_result",
          tool_use_id: tu.id,
          content: tu.parsed.error,
          is_error: true,
        });
        continue;
      }
      callbacks?.onStage?.("tooling", `正在执行：${tu.name}`);
      callbacks?.onToolCall?.({
        toolCallId: tu.id,
        title: tu.name,
        name: tu.name,
        kind,
        status: "in_progress",
        inputPreview: truncatePreview(JSON.stringify(tu.parsed.args, null, 2), 700),
      });
      const execRes = await options.executeTool(tu.name, tu.parsed.args);
      callbacks?.onToolCallUpdate?.({
        toolCallId: tu.id,
        status: execRes.isError ? "failed" : "completed",
        outputPreview: truncatePreview(execRes.outputText, 2400),
        locations: execRes.locations,
        diffs: execRes.diffs,
      });
      toolResultBlocks.push({
        type: "tool_result",
        tool_use_id: tu.id,
        content: execRes.outputText,
        is_error: Boolean(execRes.isError),
      });
    }

    apiMessages.push({ role: "user", content: toolResultBlocks });
  }

  return { stopReason };
}

export async function runGeminiTurn(options: RunApiTurnOptions): Promise<{ stopReason: string }> {
  const { profile, systemPrompt, callbacks, signal } = options;
  const model = options.modelId || profile.defaultModel || profile.models[0];
  if (!model) throw new Error(`Gemini API「${profile.name}」未配置可用模型`);
  const safeMessages = prepareMessagesForModelVision(model, options.messages);

  const url = buildGeminiUrl(
    profile.baseUrl,
    `/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    profile.apiKey.trim()
  );
  const thinkingConfig = geminiThinkingConfig(model, options.thoughtLevel);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(profile.headers ?? {}),
  };

  const normalizedMessages = normalizeStrictAlternationMessages(safeMessages);
  const contents: Array<Record<string, unknown>> = normalizedMessages.map((m) => {
    const parts: Array<Record<string, unknown>> = [];
    if (m.content) parts.push({ text: m.content });
    for (const img of m.images ?? []) {
      parts.push({
        inline_data: {
          mime_type: img.mimeType || "image/png",
          data: img.dataBase64,
        },
      });
    }
    return { role: m.role === "assistant" ? "model" : "user", parts };
  });

  const functionDeclarations = (options.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description,
    parameters: sanitizeSchemaForGemini(t.inputSchema),
  }));
  const toolKindMap = new Map((options.tools ?? []).map((t) => [t.name, t.kind || "other"]));
  const maxRounds = options.maxToolRounds ?? 8;
  let stopReason = "end_turn";

  for (let round = 0; round <= maxRounds; round += 1) {
    if (signal?.aborted) return { stopReason: "cancelled" };
    callbacks?.onStage?.(
      "waiting_response",
      round === 0 ? `正在请求 ${model}…` : "工具已完成，等待模型继续…"
    );

    const body: Record<string, unknown> = { contents };
    if (thinkingConfig) body.generationConfig = { thinkingConfig };
    if (systemPrompt.trim()) {
      body.systemInstruction = { parts: [{ text: systemPrompt }] };
    }
    if (functionDeclarations.length > 0 && round < maxRounds) {
      body.tools = [{ functionDeclarations }];
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    const sendGemini = () =>
      fetchWithResilience({
        fetchImpl,
        url,
        init: {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal,
        },
        providerName: profile.name,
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
    let res = await sendGemini();
    if (res.status === 400 && body.generationConfig) {
      const errDetail = await readErrorBody(res);
      if (/thinking/i.test(errDetail)) {
        delete body.generationConfig;
        res = await sendGemini();
      } else {
        throw new Error(`${profile.name} 请求失败 (${res.status})：${errDetail}`);
      }
    }
    if (!res.ok) {
      throw new Error(`${profile.name} 请求失败 (${res.status})：${await readErrorBody(res)}`);
    }

    const modelParts: Array<Record<string, unknown>> = [];
    const calls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
    let roundUsage: UsageInfo | undefined;
    let failedFinishReason: string | undefined;

    let finished = false;
    if (!res.body) throw new Error(`${profile.name} 未返回响应流`);
    for await (const ev of iterateSseEvents(res.body, signal)) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.error) {
        const errObj = parsed.error as { message?: string } | string;
        const msg = typeof errObj === "string" ? errObj : errObj.message || JSON.stringify(errObj);
        throw new Error(`${profile.name} 流式响应错误：${msg}`);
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
        };
        callbacks?.onUsageProgress?.(roundUsage);
      }
      const candidates = parsed.candidates as Array<{
        content?: { parts?: Array<Record<string, unknown>> };
        finishReason?: string;
      }>;
      const cand = candidates?.[0];
      if (!cand) continue;
      if (cand.finishReason && cand.finishReason !== "FINISH_REASON_UNSPECIFIED") {
        finished = true;
        stopReason = cand.finishReason;
        if (stopReason !== "STOP" && stopReason !== "MAX_TOKENS") {
          failedFinishReason = stopReason;
        }
      }
      if (failedFinishReason) continue;
      for (const part of cand.content?.parts ?? []) {
        const thoughtSignature =
          typeof part.thoughtSignature === "string" ? part.thoughtSignature : undefined;
        if (part.thought && typeof part.text === "string") {
          callbacks?.onStage?.("thinking", "思考中…");
          callbacks?.onThoughtDelta?.(part.text);
          if (thoughtSignature) {
            modelParts.push({ thought: true, text: part.text, thoughtSignature });
          }
        } else if (typeof part.text === "string") {
          callbacks?.onStage?.("responding", "正在生成回复…");
          callbacks?.onTextDelta?.(part.text);
          modelParts.push(thoughtSignature ? { text: part.text, thoughtSignature } : { text: part.text });
        } else if (part.functionCall && typeof part.functionCall === "object") {
          const fc = part.functionCall as { id?: string; name?: string; args?: Record<string, unknown> };
          if (fc.name) {
            calls.push({
              id: fc.id || `gem_${randomUUID().slice(0, 8)}`,
              name: fc.name,
              args: fc.args && typeof fc.args === "object" ? fc.args : {},
            });
            modelParts.push(thoughtSignature ? { functionCall: fc, thoughtSignature } : { functionCall: fc });
          }
        }
      }
    }

    if (roundUsage) callbacks?.onUsage?.(roundUsage);
    if (signal?.aborted) return { stopReason: "cancelled" };
    if (failedFinishReason) throw new Error(`${profile.name} 未能完成回复：${failedFinishReason}`);
    if (!finished) throw new Error(`${profile.name} 流式响应提前结束，未收到完成事件`);
    if (calls.length === 0 || !options.executeTool || round >= maxRounds) {
      break;
    }

    contents.push({ role: "model", parts: modelParts });
    const responseParts: Array<Record<string, unknown>> = [];

    for (const c of calls) {
      if (signal?.aborted) return { stopReason: "cancelled" };
      const kind = toolKindMap.get(c.name) || "other";
      callbacks?.onStage?.("tooling", `正在执行：${c.name}`);
      callbacks?.onToolCall?.({
        toolCallId: c.id,
        title: c.name,
        name: c.name,
        kind,
        status: "in_progress",
        inputPreview: truncatePreview(JSON.stringify(c.args, null, 2), 700),
      });
      const execRes = await options.executeTool(c.name, c.args);
      callbacks?.onToolCallUpdate?.({
        toolCallId: c.id,
        status: execRes.isError ? "failed" : "completed",
        outputPreview: truncatePreview(execRes.outputText, 2400),
        locations: execRes.locations,
        diffs: execRes.diffs,
      });
      responseParts.push({
        functionResponse: {
          name: c.name,
          response: { output: execRes.outputText },
        },
      });
    }

    contents.push({ role: "user", parts: responseParts });
  }

  return { stopReason };
}
