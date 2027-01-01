import { createHash, randomUUID } from "node:crypto";
import { sanitizeApiBaseUrl } from "@veloom/shared/ApiEndpoint.js";
import { resolveModelContextWindow } from "@veloom/shared/ModelRegistry.js";
import { redactRuntimeSecrets } from "@veloom/shared/StructuredLogger.js";
import type {
  ApiProviderProfile,
  ToolCallDiffPreview,
  ToolCallItem,
  ToolCallLocationItem,
  TurnStage,
  UsageInfo,
} from "@veloom/shared";

export interface ApiToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  kind?: string;
  concurrencySafe?: boolean;
  timeoutMs?: number;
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
  revision?: string;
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
  /** Web search grounding citations, queries, and provider display compliance metadata. */
  onWebGrounding?: (grounding: import("@veloom/shared/WebSearchTypes.js").WebSearchGroundingPayload) => void;
}

export interface RunApiTurnOptions {
  chatSessionKey?: string;
  profile: ApiProviderProfile;
  modelId: string | null;
  thoughtLevel: string | null;
  systemPrompt: string;
  messages: ApiChatTurnMessage[];
  tools?: ApiToolDefinition[];
  /** Optional dynamic tool provider evaluated before each model step (e.g., for on-demand MCP tool loading). */
  getTools?: () => ApiToolDefinition[];
  /** Optional hook to transparently activate a deferred built-in or cached lazy tool when called directly. */
  resolveDeferredTool?: (name: string) => boolean;
  executeTool?: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<ApiToolExecResult>;
  nativeSearch?: import("./ApiNativeSearch.js").ApiNativeSearchTurnOptions;
  callbacks?: ApiTurnCallbacks;
  signal?: AbortSignal;
  inbox?: import("./TurnInbox.js").TurnInbox;
  /**
   * When true, a user `steer` arriving while the model is streaming prose/thought
   * (before tool execution) immediately aborts the in-flight LLM stream, preserves
   * emitted partial text in wire history, and starts the steered step right away.
   */
  abortOnMidStreamSteer?: boolean;
  /**
   * Optional async resolver that converts claimed `TurnInboxItem`s (including
   * attachments/images/quotes) into an `ApiChatTurnMessage` for the next model step.
   */
  resolveInboxItemsForModel?: (
    items: readonly import("../../shared/src/Types.js").TurnInboxItem[]
  ) => Promise<ApiChatTurnMessage | null>;
  maxParallelToolCalls?: number;
  defaultToolTimeoutMs?: number;
  repeatToolOptions?: import("./TurnGuards.js").RepeatToolTrackerOptions;
  injectLatestReminder?: boolean;
  locale?: string;
  onBeforeLlmStep?: (info: { round: number; model: string }) => void | Promise<void>;
  onBeforeToolExecute?: (info: {
    round: number;
    calls: ReadonlyArray<{ id: string; name: string }>;
  }) => void | Promise<void>;
  onInboxClaimed?: (items: readonly import("../../shared/src/Types.js").TurnInboxItem[]) => unknown;
  maxToolRounds?: number;
  /** Budget for external dispatches only. Local delivery of authorized bytes is not a tool call. */
  toolDispatchBudget?: number;
  /** Expanded budget automatically unlocked when Computer Use (CUA) tools are invoked during the turn. */
  cuaToolDispatchBudget?: number;
  maxRetries?: number;
  headerTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  priority?: import("../../shared/src/LlmConcurrency.js").LlmRequestPriority;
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
  cost?: number | { total_cost?: number; amount?: number; currency?: string };
  cost_details?: { upstream_inference_cost?: number };
}

function parseOpenAiUsageCost(raw: OpenAiUsage): UsageInfo["cost"] {
  if (typeof raw.cost === "number" && Number.isFinite(raw.cost) && raw.cost >= 0) {
    return { amount: raw.cost, currency: "USD" };
  }
  if (raw.cost && typeof raw.cost === "object") {
    const currency =
      typeof raw.cost.currency === "string" && /^[A-Za-z]{3}$/.test(raw.cost.currency.trim())
        ? raw.cost.currency.trim().toUpperCase()
        : "USD";
    const val =
      typeof raw.cost.amount === "number"
        ? raw.cost.amount
        : typeof raw.cost.total_cost === "number"
          ? raw.cost.total_cost
          : null;
    if (val !== null && Number.isFinite(val) && val >= 0) {
      return { amount: val, currency };
    }
  }
  const upstream = raw.cost_details?.upstream_inference_cost;
  if (typeof upstream === "number" && Number.isFinite(upstream) && upstream >= 0) {
    return { amount: upstream, currency: "USD" };
  }
  return undefined;
}

export function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      delete headers[key];
    }
  }
  headers[name] = value;
}

export function openAiUsage(raw?: OpenAiUsage | null, modelId?: string | null): UsageInfo | undefined {
  if (!raw) return undefined;
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = raw;
  const total =
    raw.total_tokens ??
    (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return undefined;
  const cost = parseOpenAiUsageCost(raw);
  return {
    used: total,
    size: resolveModelContextWindow(modelId, 128_000),
    totalTokens: total,
    inputTokens,
    outputTokens,
    thoughtTokens: raw.completion_tokens_details?.reasoning_tokens,
    cachedTokens: raw.prompt_tokens_details?.cached_tokens,
    ...(cost ? { cost } : {}),
  };
}

export function normalizeBaseUrl(raw: string, fallback: string): string {
  const clean = (raw || fallback).trim().replace(/\/+$/, "");
  return clean;
}

export { sanitizeApiBaseUrl };

function joinEndpointUrl(base: string, path: string): string {
  const qIdx = path.indexOf("?");
  const suffixPath = qIdx >= 0 ? path.slice(0, qIdx) : path;
  const suffixQuery = qIdx >= 0 ? path.slice(qIdx + 1) : "";
  try {
    const parsed = new URL(base);
    const cleanBasePath = parsed.pathname.replace(/\/+$/, "");
    if (!cleanBasePath.endsWith(suffixPath)) {
      parsed.pathname = `${cleanBasePath}${suffixPath.startsWith("/") ? suffixPath : `/${suffixPath}`}`;
    }
    if (suffixQuery) {
      const extra = new URLSearchParams(suffixQuery);
      for (const [k, v] of extra.entries()) {
        if (!parsed.searchParams.has(k)) parsed.searchParams.append(k, v);
      }
    }
    return parsed.href;
  } catch {
    const cleanBase = base.replace(/\/+$/, "");
    if (cleanBase.endsWith(suffixPath)) return suffixQuery ? `${cleanBase}?${suffixQuery}` : cleanBase;
    return `${cleanBase}${path}`;
  }
}

/** OpenCode Go needs the same opaque identifier on every model request in a conversation. */
export function apiSessionProfile(profile: ApiProviderProfile, session?: string) {
  const base = URL.parse(profile.baseUrl);
  const headers = profile.headers ?? {};
  const isOpenCodeGoPath =
    Boolean(base?.pathname.startsWith("/inference/go/")) || Boolean(base?.pathname.startsWith("/zen/go/"));
  if (
    base?.origin !== "https://opencode.ai" ||
    !isOpenCodeGoPath ||
    Object.keys(headers).some((k) => k.toLowerCase() === "x-opencode-session")
  )
    return profile;
  const trimmedSession = session?.trim();
  const marker = trimmedSession
    ? createHash("sha256")
        .update(JSON.stringify([profile.id, trimmedSession]))
        .digest("hex")
    : randomUUID();
  return { ...profile, headers: { ...headers, "x-opencode-session": marker } };
}

export function buildOpenAiUrl(baseUrl: string, path: string): string {
  const sanitized = sanitizeApiBaseUrl(baseUrl, "openai-compatible").url;
  const base = normalizeBaseUrl(sanitized, "https://api.openai.com/v1");
  return joinEndpointUrl(base, path);
}

// GPT-6 tool turns with reasoning require Responses. Match the actual official
// endpoint, never a provider label or a model alias on a compatible gateway.
export function usesGpt6Responses(profile: ApiProviderProfile, model: string): boolean {
  return (
    profile.protocol === "openai-compatible" &&
    /^gpt-6(?:\.\d+)?(?:-|$)/i.test(model) &&
    URL.parse(buildOpenAiUrl(profile.baseUrl, "/responses"))?.href === "https://api.openai.com/v1/responses"
  );
}

export function buildGeminiUrl(baseUrl: string, path: string, _deprecatedApiKey?: string): string {
  const sanitized = sanitizeApiBaseUrl(baseUrl, "gemini").url;
  const base = normalizeBaseUrl(sanitized, "https://generativelanguage.googleapis.com/v1beta");
  return joinEndpointUrl(base, path);
}

function tryRecoverJsonObject(raw: string): Record<string, unknown> | null {
  const candidates: string[] = [];
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  candidates.push(trimmed);
  for (const cand of candidates) {
    const cleaned = cand.replace(/,\s*([}\]])/g, "$1");
    try {
      const parsed = JSON.parse(cleaned);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // try next recovery candidate
    }
  }
  return null;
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
    const recovered = tryRecoverJsonObject(trimmed);
    if (recovered) return { ok: true, args: recovered };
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
      // Gemini supports scalar alternatives in Schema.anyOf. Dropping the numeric
      // and boolean branches turns spreadsheet quantities into strings.
      if (
        unionKey === "anyOf" &&
        variants.length > 1 &&
        variants.every((v) => v && ["string", "boolean", "number", "integer", "null"].includes(v.type))
      ) {
        const scalars = variants.filter((v) => v.type !== "null");
        // Gemini REST v1beta Schema rejects sibling fields (nullable/description) alongside anyOf.
        if (scalars.length > 1) {
          return {
            anyOf: scalars.map((v) => sanitizeSchemaForGemini(v, depth + 1)),
          };
        }
      }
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
    return tryRecoverJsonObject(raw) ?? {};
  }
}

export function truncatePreview(text: string, maxChars = 1800): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（已截断，共 ${text.length} 字符）`;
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

export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 90_000;

export async function* iterateSseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  idleTimeoutMs = DEFAULT_SSE_IDLE_TIMEOUT_MS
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
      let readResult: Awaited<ReturnType<typeof reader.read>>;
      if (idleTimeoutMs > 0 && Number.isFinite(idleTimeoutMs)) {
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const idlePromise = new Promise<never>((_, reject) => {
          idleTimer = setTimeout(() => {
            const err = new Error(
              `流式响应空闲超时（超过 ${Math.round(idleTimeoutMs / 1000)}s 未收到新数据）`
            );
            void reader.cancel(err).catch(() => {});
            reject(err);
          }, idleTimeoutMs);
          idleTimer.unref?.();
        });
        try {
          readResult = await Promise.race([reader.read(), idlePromise]);
        } finally {
          if (idleTimer !== undefined) clearTimeout(idleTimer);
        }
      } else {
        readResult = await reader.read();
      }
      const { value, done } = readResult;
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
      if (typeof json.error === "string") return redactRuntimeSecrets(json.error);
      if (json.error?.code === "context_length_exceeded") {
        return redactRuntimeSecrets([json.error.code, json.error.message].filter(Boolean).join(" "));
      }
      if (json.error?.message) return redactRuntimeSecrets(json.error.message);
      if (json.message) return redactRuntimeSecrets(json.message);
    } catch {
      // raw text fallback
    }
    return redactRuntimeSecrets(text.slice(0, 320) || `HTTP ${res.status}`);
  } catch {
    return `HTTP ${res.status}`;
  }
}
