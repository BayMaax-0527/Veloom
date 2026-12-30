import { extractStructuredJson, isContextOverflowError, LoomError } from "./Primitives.js";
import type { ModelProtocol } from "./StructuredModelNegotiator.js";

export function isSseContentType(response: Response): boolean {
  const ct = response.headers?.get?.("content-type") ?? "";
  return ct.toLowerCase().includes("text/event-stream");
}

export function looksLikeRawSsePayload(rawText: string): boolean {
  const trimmed = rawText.trimStart();
  return /^(?:event:\s*\S+|data:\s*\{|:\s*\S+)/.test(trimmed);
}

export function parseSseChunk(chunk: string): { event?: string; data: string } | null {
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const rawLine of chunk.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    const colon = rawLine.indexOf(":");
    const field = colon >= 0 ? rawLine.slice(0, colon) : rawLine;
    let value = colon >= 0 ? rawLine.slice(colon + 1) : "";
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

export function assembleSyntheticJsonFromSseEvents(
  protocol: ModelProtocol,
  fallbackModel: string,
  events: ReadonlyArray<{ event?: string; data: string }>
): Record<string, unknown> {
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
          throw new LoomError("CONTEXT_OVERFLOW", "Input exceeds the selected model context window");
        }
        throw new LoomError("STREAM_ERROR", "Model SSE stream returned an error payload");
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
  let refusal = "";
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
        throw new LoomError("CONTEXT_OVERFLOW", "Input exceeds the selected model context window");
      }
      throw new LoomError("STREAM_ERROR", "Model SSE stream returned an error payload");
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
    if (typeof delta.refusal === "string") refusal += delta.refusal;
    if ((Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) || delta.function_call) {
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
  protocol: ModelProtocol,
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

async function readChunkWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  onTimeout: () => void
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>> {
  if (idleTimeoutMs <= 0) return reader.read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new LoomError("TIMEOUT", "Model response stream idle timeout"));
        }, idleTimeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function readSseStreamReply(
  protocol: ModelProtocol,
  fallbackModel: string,
  response: Response,
  signal: AbortSignal | undefined,
  maxBytes: number,
  idleTimeoutMs: number
): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new LoomError("STREAM_ERROR", "Model response body is empty");
  const stop = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", stop, { once: true });
  const decoder = new TextDecoder("utf-8");
  const separatorRe = /\r?\n\r?\n/;
  const events: Array<{ event?: string; data: string }> = [];
  let buffer = "";
  let total = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        stop();
        signal.throwIfAborted();
      }
      const part = await readChunkWithTimeout(reader, idleTimeoutMs, stop);
      signal?.throwIfAborted();
      if (part.done) {
        buffer += decoder.decode();
        break;
      }
      total += part.value.byteLength;
      if (total > maxBytes) {
        stop();
        throw new LoomError("REPLY_TOO_LARGE", "Model response exceeded maximum byte limit");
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
    signal?.removeEventListener("abort", stop);
    try {
      reader.releaseLock();
    } catch {
      // Reader already released
    }
  }
  return assembleSyntheticJsonFromSseEvents(protocol, fallbackModel, events);
}

export async function readReplyPayload(
  response: Response,
  signal: AbortSignal | undefined,
  protocol: ModelProtocol,
  model: string,
  maxBytes: number,
  idleTimeoutMs: number
): Promise<unknown> {
  if (isSseContentType(response)) {
    return readSseStreamReply(protocol, model, response, signal, maxBytes, idleTimeoutMs);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new LoomError("STREAM_ERROR", "Model response body is empty");
  const stop = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", stop, { once: true });
  let total = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      if (signal?.aborted) {
        stop();
        signal.throwIfAborted();
      }
      const part = await readChunkWithTimeout(reader, idleTimeoutMs, stop);
      signal?.throwIfAborted();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        stop();
        throw new LoomError("REPLY_TOO_LARGE", "Model response exceeded maximum byte limit");
      }
      chunks.push(part.value);
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    try {
      reader.releaseLock();
    } catch {
      // Reader already released
    }
  }

  let rawText: string;
  try {
    rawText = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new LoomError("INVALID_JSON", "Model response is not valid UTF-8 JSON");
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
    throw new LoomError("INVALID_JSON", "Model response is not complete JSON");
  }
}
