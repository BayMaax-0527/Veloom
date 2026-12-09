import type {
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

export interface ApiToolExecResult {
  outputText: string;
  isError?: boolean;
  locations?: ToolCallLocationItem[];
  diffs?: ToolCallDiffPreview[];
}

export interface ApiChatTurnMessage {
  role: "user" | "assistant";
  content: string;
  images?: Array<{ mimeType: string; dataBase64: string }>;
}

export interface ApiTurnCallbacks {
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
  maxRetries?: number;
  retrySleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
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

export function anthropicUsage(raw: AnthropicUsage): UsageInfo | undefined {
  if (typeof raw.input_tokens !== "number" && typeof raw.output_tokens !== "number") return undefined;
  const cached = raw.cache_read_input_tokens ?? 0;
  const input = (raw.input_tokens ?? 0) + cached + (raw.cache_creation_input_tokens ?? 0);
  const output = raw.output_tokens ?? 0;
  return {
    used: input + output,
    size: 200000,
    totalTokens: input + output,
    inputTokens: input,
    outputTokens: output,
    cachedTokens: cached,
  };
}

export function openAiUsage(raw?: OpenAiUsage | null): UsageInfo | undefined {
  if (!raw) return undefined;
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = raw;
  const total =
    raw.total_tokens ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return undefined;
  return {
    used: total,
    size: 128000,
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

export function buildOpenAiUrl(baseUrl: string, path: string): string {
  const base = normalizeBaseUrl(baseUrl, "https://api.openai.com/v1");
  if (base.endsWith(path)) return base;
  return `${base}${path}`;
}

export function buildAnthropicUrl(baseUrl: string, path: string): string {
  const base = normalizeBaseUrl(baseUrl, "https://api.anthropic.com");
  if (base.endsWith("/v1")) return `${base}${path.replace(/^\/v1/, "")}`;
  return `${base}${path}`;
}

export function buildGeminiUrl(baseUrl: string, path: string, apiKey: string): string {
  const base = normalizeBaseUrl(baseUrl, "https://generativelanguage.googleapis.com/v1beta");
  const sep = path.includes("?") ? "&" : "?";
  const keyParam = apiKey ? `${sep}key=${encodeURIComponent(apiKey)}` : "";
  return `${base}${path}${keyParam}`;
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
  const lines = chunk.split(/\r?\n/);
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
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

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const chunk = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const parsed = parseSseChunk(chunk);
        if (parsed) yield parsed;
        boundary = buffer.indexOf("\n\n");
      }

      // Also support CRLF separated SSE streams
      let crlfBoundary = buffer.indexOf("\r\n\r\n");
      while (crlfBoundary !== -1) {
        const chunk = buffer.slice(0, crlfBoundary);
        buffer = buffer.slice(crlfBoundary + 4);
        const parsed = parseSseChunk(chunk);
        if (parsed) yield parsed;
        crlfBoundary = buffer.indexOf("\r\n\r\n");
      }
    }
    if (buffer.trim()) {
      const parsed = parseSseChunk(buffer);
      if (parsed) yield parsed;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = await res.text();
    try {
      const json = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      if (typeof json.error === "string") return json.error;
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
