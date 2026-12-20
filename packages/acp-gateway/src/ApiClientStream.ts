import { createHash, randomUUID } from "node:crypto";
import { resolveModelContextWindow } from "../../shared/src/ModelRegistry.js";
import type {
  ApiProtocol,
  ApiProviderProfile,
  ToolCallDiffPreview,
  ToolCallItem,
  ToolCallLocationItem,
  TurnStage,
  UsageInfo,
} from "../../shared/src/Types.js";

export interface ApiToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  kind?: string;
}

export interface ApiMaterialText {
  sourceId: string;
  revision: string;
  text: string;
  label?: string;
}

export interface ApiMaterialImage {
  mimeType: string;
  dataBase64: string;
  source?: "user" | "document";
  sourceId?: string;
  revision?: string;
  imageId?: string;
  label?: string;
  page?: number;
  imageNumber?: number;
  imageIndex?: number;
}

/** Only reports payloads accepted by the provider, never the read queue. */
export interface ApiMaterialProgress {
  sourceId: string;
  revision?: string;
  requested: string[];
  delivered: string[];
  remaining: string[];
  unavailable: string[];
  complete: boolean;
  toolCallId?: string;
}

export interface ApiToolExecResult {
  images?: ApiMaterialImage[];
  outputText: string;
  isError?: boolean;
  locations?: ToolCallLocationItem[];
  diffs?: ToolCallDiffPreview[];
}

export interface ApiChatTurnMessage {
  role: "user" | "assistant";
  content: string;
  images?: ApiMaterialImage[];
  materials?: ApiMaterialText[];
}

export interface ApiTurnCallbacks {
  onMaterialProgress?: (progress: ApiMaterialProgress) => void;
  onStage?: (stage: TurnStage, label: string) => void;
  onTextDelta?: (text: string) => void;
  onThoughtDelta?: (text: string) => void;
  onToolCall?: (tool: ToolCallItem) => void;
  onToolCallUpdate?: (update: {
    toolCallId: string;
    status?: string;
    outputPreview?: string;
    locations?: ToolCallLocationItem[];
    diffs?: ToolCallDiffPreview[];
  }) => void;
  /** The last reported usage snapshot for each independent model request. */
  onUsage?: (usage: UsageInfo) => void;
  /** Live cumulative samples for the context meter, prior to the request's receipt. */
  onUsageProgress?: (usage: UsageInfo) => void;
}

export interface RunApiTurnOptions {
  chatSessionKey?: string;
  profile: ApiProviderProfile;
  modelId: string | null;
  thoughtLevel: string | null;
  systemPrompt: string;
  messages: ApiChatTurnMessage[];
  tools?: ApiToolDefinition[];
  executeTool?: (name: string, args: Record<string, unknown>) => Promise<ApiToolExecResult>;
  callbacks?: ApiTurnCallbacks;
  signal?: AbortSignal;
  maxToolRounds?: number;
  /** Budget for external dispatches only. Local delivery of authorized bytes is not a tool call. */
  toolDispatchBudget?: number;
  /** Expanded budget automatically unlocked when Computer Use (CUA) tools are invoked during the turn. */
  cuaToolDispatchBudget?: number;
  maxRetries?: number;
  retrySleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  breaker?: import("./LlmResilience.js").EndpointCircuitBreaker;
  fetchImpl?: typeof fetch;
}

export interface OpenAiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number };
}

export interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export function anthropicUsage(raw: AnthropicUsage, modelId?: string | null): UsageInfo | undefined {
  if (typeof raw.input_tokens !== "number" && typeof raw.output_tokens !== "number") return undefined;
  const cached = raw.cache_read_input_tokens ?? 0;
  const input = (raw.input_tokens ?? 0) + cached + (raw.cache_creation_input_tokens ?? 0);
  const output = raw.output_tokens ?? 0;
  return {
    used: input + output,
    size: resolveModelContextWindow(modelId, 200_000),
    totalTokens: input + output,
    inputTokens: input,
    outputTokens: output,
    cachedTokens: cached,
  };
}

export function openAiUsage(raw?: OpenAiUsage | null, modelId?: string | null): UsageInfo | undefined {
  if (!raw) return undefined;
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = raw;
  const total =
    raw.total_tokens ??
    (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return undefined;
  return {
    used: total,
    size: resolveModelContextWindow(modelId, 128_000),
    totalTokens: total,
    inputTokens,
    outputTokens,
    thoughtTokens: raw.completion_tokens_details?.reasoning_tokens,
    cachedTokens: raw.prompt_tokens_details?.cached_tokens,
  };
}

export function normalizeBaseUrl(raw: string, fallback: string): string {
  const clean = (raw || fallback).trim().replace(/\/+$/, "");
  return clean;
}

export function sanitizeApiBaseUrl(raw: string, protocol: ApiProtocol): { url: string; stripped?: string } {
  const clean = raw.trim().replace(/\/+$/, "");
  if (!clean) return { url: "" };

  const patterns =
    protocol === "anthropic"
      ? [/\/messages$/i, /\/models$/i]
      : protocol === "gemini"
        ? [/\/models\/[^/?#]+:(?:streamGenerateContent|generateContent)$/i, /\/models$/i]
        : [
            /\/chat\/completions$/i,
            /\/responses$/i,
            /\/completions$/i,
            /\/audio\/transcriptions$/i,
            /\/models$/i,
          ];

  for (const pattern of patterns) {
    const match = clean.match(pattern);
    if (match) {
      const url = clean.slice(0, clean.length - match[0].length).replace(/\/+$/, "");
      if (url) return { url, stripped: match[0] };
    }
  }
  return { url: clean };
}

/** OpenCode Go needs the same opaque identifier on every model request in a conversation. */
export function apiSessionProfile(profile: ApiProviderProfile, session?: string) {
  const base = URL.parse(profile.baseUrl);
  const headers = profile.headers ?? {};
  if (
    base?.origin !== "https://opencode.ai" ||
    !base.pathname.startsWith("/inference/go/") ||
    Object.keys(headers).some((k) => k.toLowerCase() === "x-opencode-session")
  )
    return profile;
  const marker = session
    ? createHash("sha256")
        .update(JSON.stringify([profile.id, session]))
        .digest("hex")
    : randomUUID();
  return { ...profile, headers: { ...headers, "x-opencode-session": marker } };
}

export function buildOpenAiUrl(baseUrl: string, path: string): string {
  const sanitized = sanitizeApiBaseUrl(baseUrl, "openai-compatible").url;
  const base = normalizeBaseUrl(sanitized, "https://api.openai.com/v1");
  if (base.endsWith(path)) return base;
  return `${base}${path}`;
}

export function buildAnthropicUrl(baseUrl: string, path: string): string {
  const sanitized = sanitizeApiBaseUrl(baseUrl, "anthropic").url;
  const base = normalizeBaseUrl(sanitized, "https://api.anthropic.com");
  if (base.endsWith("/v1")) return `${base}${path.replace(/^\/v1/, "")}`;
  return `${base}${path}`;
}

export function buildGeminiUrl(baseUrl: string, path: string, apiKey: string): string {
  const sanitized = sanitizeApiBaseUrl(baseUrl, "gemini").url;
  const base = normalizeBaseUrl(sanitized, "https://generativelanguage.googleapis.com/v1beta");
  const sep = path.includes("?") ? "&" : "?";
  const keyParam = apiKey ? `${sep}key=${encodeURIComponent(apiKey)}` : "";
  return `${base}${path}${keyParam}`;
}

export function mergeAnthropicUsage(prev: AnthropicUsage, incoming?: AnthropicUsage | null): AnthropicUsage {
  if (!incoming || typeof incoming !== "object") return prev;
  const next: AnthropicUsage = { ...prev };
  if (typeof incoming.input_tokens === "number") next.input_tokens = incoming.input_tokens;
  if (typeof incoming.output_tokens === "number") next.output_tokens = incoming.output_tokens;
  if (typeof incoming.cache_read_input_tokens === "number") {
    next.cache_read_input_tokens = incoming.cache_read_input_tokens;
  }
  if (typeof incoming.cache_creation_input_tokens === "number") {
    next.cache_creation_input_tokens = incoming.cache_creation_input_tokens;
  }
  return next;
}

export function parseToolArgsStrict(
  raw: string
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { ok: true, args: {} };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, args: parsed as Record<string, unknown> };
    }
    return { ok: false, error: "工具参数必须是 JSON 对象" };
  } catch (err) {
    return {
      ok: false,
      error: `工具参数 JSON 解析失败（可能被截断）：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Recursively converts arbitrary JSON Schema (built-in tools & external MCP
 * tools) into Gemini REST v1beta's strict OpenAPI-subset Schema proto.
 */
export function sanitizeSchemaForGemini(raw: unknown, depth = 0): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || depth > 8) {
    return { type: "string" };
  }
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let desc = typeof src.description === "string" ? src.description : "";

  let resolved: Record<string, unknown> = src;
  for (const unionKey of ["anyOf", "oneOf"] as const) {
    const variants = src[unionKey];
    if (Array.isArray(variants) && variants.length > 0) {
      const nonNull = variants.find(
        (v) => v && typeof v === "object" && (v as Record<string, unknown>).type !== "null"
      );
      if (nonNull && typeof nonNull === "object") {
        resolved = { ...src, ...(nonNull as Record<string, unknown>) };
      }
    }
  }

  let rawType = Array.isArray(resolved.type)
    ? resolved.type.find((t) => typeof t === "string" && t !== "null")
    : resolved.type;
  if (typeof rawType !== "string" || !rawType.trim()) {
    if (resolved.properties && typeof resolved.properties === "object") rawType = "object";
    else if (resolved.items !== undefined) rawType = "array";
    else rawType = "string";
  }
  const typeLower = String(rawType).toLowerCase();
  const validTypes = new Set(["object", "array", "string", "number", "integer", "boolean"]);
  const normalizedType = validTypes.has(typeLower) ? typeLower : "string";
  out.type = normalizedType;

  if (Array.isArray(resolved.enum) && resolved.enum.length > 0) {
    if (normalizedType === "string") {
      const strVals = resolved.enum.map((v) => String(v));
      out.enum = Array.from(new Set(strVals));
    } else {
      const allowedText = `allowed values: ${resolved.enum.map((v) => String(v)).join(", ")}`;
      desc = desc ? `${desc} (${allowedText})` : allowedText;
    }
  }

  if (desc) out.description = desc;

  if (normalizedType === "object") {
    const propsOut: Record<string, unknown> = {};
    const propsIn =
      resolved.properties && typeof resolved.properties === "object" && !Array.isArray(resolved.properties)
        ? (resolved.properties as Record<string, unknown>)
        : {};
    for (const [k, v] of Object.entries(propsIn)) {
      propsOut[k] = sanitizeSchemaForGemini(v, depth + 1);
    }
    if (Object.keys(propsOut).length > 0) {
      out.properties = propsOut;
    }
    if (Array.isArray(resolved.required)) {
      const req = resolved.required.filter((r): r is string => typeof r === "string" && r in propsOut);
      if (req.length > 0) out.required = req;
    }
  } else if (normalizedType === "array") {
    out.items = resolved.items ? sanitizeSchemaForGemini(resolved.items, depth + 1) : { type: "string" };
  }

  return out;
}

export function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function truncatePreview(text: string, maxChars = 1800): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（已截断，共 ${text.length} 字符）`;
}

export function mapAnthropicBudget(thoughtLevel: string | null): number | null {
  if (!thoughtLevel) return null;
  const lvl = thoughtLevel.toLowerCase();
  if (lvl === "off" || lvl === "none" || lvl === "disabled") return null;
  if (lvl === "low" || lvl === "minimal") return 2048;
  if (lvl === "high" || lvl === "max" || lvl === "xhigh") return 16384;
  return 8192;
}

export function parseSseChunk(chunk: string): { event?: string; data: string } | null {
  const lines = chunk.split(/\r\n|\n|\r/);
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      const payload = line.slice(5);
      dataLines.push(payload.startsWith(" ") ? payload.slice(1) : payload);
    }
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

export async function* iterateSseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let completedNormally = false;

  const separatorRe = /\r?\n\r?\n/;
  const stopReading = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", stopReading, { once: true });

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) {
        completedNormally = true;
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let match = separatorRe.exec(buffer);
      while (match !== null) {
        const chunk = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = parseSseChunk(chunk);
        if (parsed) yield parsed;
        match = separatorRe.exec(buffer);
      }
    }
    if (!signal?.aborted && buffer.trim()) {
      const parsed = parseSseChunk(buffer);
      if (parsed) yield parsed;
    }
  } finally {
    signal?.removeEventListener("abort", stopReading);
    if (!completedNormally) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel error on closed stream
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export function normalizeStrictAlternationMessages(messages: ApiChatTurnMessage[]): ApiChatTurnMessage[] {
  const cleaned: ApiChatTurnMessage[] = [];
  for (const item of messages) {
    const text = item.content.trim();
    const hasImages = Boolean(item.images && item.images.length > 0);
    if (!text && !hasImages && !item.materials?.length) continue;
    const normalized: ApiChatTurnMessage = {
      role: item.role,
      content: text || "[图片附件]",
      images: hasImages ? item.images : undefined,
      ...(item.materials?.length && { materials: item.materials }),
    };
    if (cleaned.length === 0 && normalized.role === "assistant") {
      continue;
    }
    const prev = cleaned[cleaned.length - 1];
    if (prev && prev.role === normalized.role) {
      prev.content = `${prev.content}\n\n${normalized.content}`;
      if (normalized.materials?.length) prev.materials = [...(prev.materials ?? []), ...normalized.materials];
      if (normalized.images?.length) {
        prev.images = [...(prev.images ?? []), ...normalized.images];
      }
    } else {
      cleaned.push(normalized);
    }
  }
  return cleaned;
}

export async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = await res.text();
    try {
      const json = JSON.parse(text) as {
        error?: { message?: string; code?: string } | string;
        message?: string;
      };
      if (typeof json.error === "string") return json.error;
      if (json.error?.code === "context_length_exceeded")
        return [json.error.code, json.error.message].filter(Boolean).join(" ");
      if (json.error?.message) return json.error.message;
      if (json.message) return json.message;
    } catch {
      // raw text fallback
    }
    return text.slice(0, 320) || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}
