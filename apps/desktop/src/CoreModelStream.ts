import { type AnthropicUsage, mergeAnthropicUsage, parseSseChunk } from "@veloom/acp-gateway/ApiClientStream";
import { isContextOverflowError, normalizeEndpointKey } from "@veloom/shared/LlmResilience.js";
import type { ApiProviderProfile } from "@veloom/shared/Types.js";

const learnedMaxOutputTokens = new Map<string, number>();
const streamRequiredEndpoints = new Set<string>();

export function endpointModelCacheKey(
  baseUrl: string,
  protocol: ApiProviderProfile["protocol"],
  model: string
): string {
  return `${protocol}|${normalizeEndpointKey(baseUrl)}|${model.trim().toLowerCase()}`;
}

export function getLearnedMaxOutputTokens(key: string): number | undefined {
  return learnedMaxOutputTokens.get(key);
}

export function setLearnedMaxOutputTokens(key: string, maxTokens: number): void {
  if (Number.isSafeInteger(maxTokens) && maxTokens >= 512) {
    learnedMaxOutputTokens.set(key, maxTokens);
  }
}

export function isStreamPreferredForEndpoint(key: string): boolean {
  return streamRequiredEndpoints.has(key);
}

export function markStreamPreferredForEndpoint(key: string): void {
  streamRequiredEndpoints.add(key);
}

export function clearLearnedModelEndpointCaps(): void {
  learnedMaxOutputTokens.clear();
  streamRequiredEndpoints.clear();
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
  const parsed = matched?.[1] ? Number(matched[1]) : NaN;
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

export function isSseContentType(response: Response): boolean {
  const ct = response.headers?.get?.("content-type") ?? "";
  return ct.toLowerCase().includes("text/event-stream");
}

export function looksLikeRawSsePayload(rawText: string): boolean {
  const trimmed = rawText.trimStart();
  return /^(?:event:\s*\S+|data:\s*\{|:\s*\S+)/.test(trimmed);
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  onTimeout: () => void
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (idleTimeoutMs <= 0) return reader.read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new Error("模型流式响应空闲超时，已保留当前断点"));
        }, idleTimeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function assembleSyntheticJsonFromSseEvents(
  protocol: ApiProviderProfile["protocol"],
  fallbackModel: string,
  events: ReadonlyArray<{ event?: string; data: string }>
): Record<string, unknown> {
  if (protocol === "anthropic") {
    let reportedModel = "";
    let role = "assistant";
    let stopReason = "";
    let usage: AnthropicUsage = {};
    const blocks = new Map<number, Record<string, unknown>>();
    for (const ev of events) {
      if (!ev.data || ev.data === "[DONE]") continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = String(parsed.type ?? ev.event ?? "");
      if (type === "error") {
        const errObj = parsed.error as { message?: string } | undefined;
        if (isContextOverflowError(errObj?.message ?? "")) {
          throw new Error("本次输入超出所选模型上下文上限");
        }
        throw new Error("模型流式响应中断");
      }
      if (type === "message_start") {
        const msg = (parsed.message ?? {}) as Record<string, unknown>;
        if (typeof msg.model === "string") reportedModel = msg.model;
        if (typeof msg.role === "string") role = msg.role;
        usage = mergeAnthropicUsage(usage, msg.usage as AnthropicUsage | undefined);
      } else if (type === "content_block_start") {
        const idx = Number(parsed.index ?? 0);
        const cb = (parsed.content_block ?? {}) as Record<string, unknown>;
        const cbType = String(cb.type ?? "text");
        blocks.set(idx, {
          type: cbType,
          ...(typeof cb.text === "string" ? { text: cb.text } : cbType === "text" ? { text: "" } : {}),
        });
      } else if (type === "content_block_delta") {
        const idx = Number(parsed.index ?? 0);
        const delta = (parsed.delta ?? {}) as Record<string, unknown>;
        const prev = blocks.get(idx) ?? { type: "text", text: "" };
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          prev.text = String(prev.text ?? "") + delta.text;
          blocks.set(idx, prev);
        }
      } else if (type === "message_delta") {
        const delta = (parsed.delta ?? {}) as Record<string, unknown>;
        if (typeof delta.stop_reason === "string") stopReason = delta.stop_reason;
        usage = mergeAnthropicUsage(usage, parsed.usage as AnthropicUsage | undefined);
      }
    }
    const orderedBlocks = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
    return {
      model: reportedModel,
      role,
      stop_reason: stopReason,
      content: orderedBlocks,
      usage,
    };
  }

  if (protocol === "gemini") {
    let modelVersion = fallbackModel;
    let finishReason = "";
    let usageMetadata: Record<string, unknown> | undefined;
    const parts: Array<Record<string, unknown>> = [];
    for (const ev of events) {
      if (!ev.data || ev.data === "[DONE]") continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.error) {
        if (isContextOverflowError(JSON.stringify(parsed.error))) {
          throw new Error("本次输入超出所选模型上下文上限");
        }
        throw new Error("模型流式响应返回错误");
      }
      if (typeof parsed.modelVersion === "string" && parsed.modelVersion) {
        modelVersion = parsed.modelVersion;
      }
      if (parsed.usageMetadata && typeof parsed.usageMetadata === "object") {
        usageMetadata = parsed.usageMetadata as Record<string, unknown>;
      }
      const cand = Array.isArray(parsed.candidates)
        ? (parsed.candidates[0] as Record<string, unknown> | undefined)
        : undefined;
      if (!cand) continue;
      if (typeof cand.finishReason === "string" && cand.finishReason !== "FINISH_REASON_UNSPECIFIED") {
        finishReason = cand.finishReason;
      }
      const content = cand.content as { parts?: Array<Record<string, unknown>> } | undefined;
      for (const part of content?.parts ?? []) {
        parts.push(part);
      }
    }
    return {
      modelVersion,
      candidates: parts.length || finishReason ? [{ finishReason, content: { parts } }] : [],
      ...(usageMetadata ? { usageMetadata } : {}),
    };
  }

  let reportedModel = "";
  let finishReason: string | null = null;
  let content = "";
  let role = "assistant";
  let refusal: unknown;
  let hasToolCalls = false;
  let usage: Record<string, unknown> | undefined;
  for (const ev of events) {
    if (!ev.data || ev.data === "[DONE]") continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.error) {
      if (isContextOverflowError(JSON.stringify(parsed.error))) {
        throw new Error("本次输入超出所选模型上下文上限");
      }
      throw new Error("模型流式响应返回错误");
    }
    if (typeof parsed.model === "string" && parsed.model) {
      reportedModel = parsed.model;
    }
    if (parsed.usage && typeof parsed.usage === "object") {
      usage = parsed.usage as Record<string, unknown>;
    }
    const choices = Array.isArray(parsed.choices) ? (parsed.choices as Array<Record<string, unknown>>) : [];
    const choice = choices[0];
    if (!choice) continue;
    if (typeof choice.finish_reason === "string" && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
    const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>;
    if (typeof delta.role === "string" && delta.role) role = delta.role;
    if (typeof delta.content === "string") content += delta.content;
    if (delta.refusal) refusal = delta.refusal;
    if ((Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) || Boolean(delta.function_call)) {
      hasToolCalls = true;
    }
  }
  return {
    model: reportedModel,
    choices: [
      {
        finish_reason: finishReason,
        message: {
          role,
          content,
          ...(refusal ? { refusal } : {}),
          ...(hasToolCalls ? { tool_calls: [{ id: "stream_tool" }] } : {}),
        },
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

export function parseRawSseTextToSyntheticJson(
  protocol: ApiProviderProfile["protocol"],
  fallbackModel: string,
  rawText: string
): Record<string, unknown> | null {
  const events: Array<{ event?: string; data: string }> = [];
  for (const block of rawText.split(/\r?\n\r?\n/)) {
    const parsed = parseSseChunk(block);
    if (parsed) events.push(parsed);
  }
  if (events.length === 0) return null;
  return assembleSyntheticJsonFromSseEvents(protocol, fallbackModel, events);
}

export async function readSseStreamReply(
  protocol: ApiProviderProfile["protocol"],
  fallbackModel: string,
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
  idleTimeoutMs = 45_000
): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("模型响应为空");
  const stop = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  const decoder = new TextDecoder("utf-8");
  const separatorRe = /\r?\n\r?\n/;
  const events: Array<{ event?: string; data: string }> = [];
  let buffer = "";
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) {
        stop();
        signal.throwIfAborted();
      }
      const part = await readChunkWithIdleTimeout(reader, idleTimeoutMs, stop).catch((err) => {
        signal.throwIfAborted();
        if (err instanceof Error && err.message.includes("空闲超时")) throw err;
        throw new Error("模型响应读取中断，保留当前断点");
      });
      signal.throwIfAborted();
      if (part.done) {
        buffer += decoder.decode();
        break;
      }
      total += part.value.byteLength;
      if (total > maxBytes) {
        stop();
        throw new Error("模型响应超出大小限制");
      }
      buffer += decoder.decode(part.value, { stream: true });
      let match = separatorRe.exec(buffer);
      while (match !== null) {
        const chunk = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = parseSseChunk(chunk);
        if (parsed) events.push(parsed);
        match = separatorRe.exec(buffer);
      }
    }
    if (buffer.trim()) {
      const parsed = parseSseChunk(buffer);
      if (parsed) events.push(parsed);
    }
  } finally {
    signal.removeEventListener("abort", stop);
    try {
      reader.releaseLock();
    } catch {
      // ignore released reader
    }
  }
  return assembleSyntheticJsonFromSseEvents(protocol, fallbackModel, events);
}
