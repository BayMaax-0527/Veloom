import { randomUUID } from "node:crypto";
import type {
  ApiProtocol,
  ApiProviderProfile,
  ApiTestResult,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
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
  fetchImpl?: typeof fetch;
}

export function isApiProviderId(providerId: ProviderId): providerId is `api:${string}` {
  return providerId.startsWith("api:");
}

export function extractApiProfileId(providerId: ProviderId): string {
  return providerId.replace(/^api:/, "");
}

function protocolBadge(protocol: ApiProtocol): string {
  if (protocol === "anthropic") return "Anthropic API";
  if (protocol === "gemini") return "Gemini API";
  return "OpenAI 兼容 API";
}

function providerProtocolEnum(protocol: ApiProtocol): ProviderInfo["protocol"] {
  if (protocol === "anthropic") return "api-anthropic";
  if (protocol === "gemini") return "api-gemini";
  return "api-openai";
}

export function buildApiProviderInfo(profile: ApiProviderProfile): ProviderInfo {
  const ready = Boolean(profile.enabled && profile.baseUrl.trim() && (profile.defaultModel || profile.models.length > 0));
  return {
    id: `api:${profile.id}`,
    label: profile.name,
    vendor: protocolBadge(profile.protocol),
    protocol: providerProtocolEnum(profile.protocol),
    kind: "api",
    apiProfileId: profile.id,
    cliInstalled: true,
    cliPath: profile.baseUrl || null,
    cliVersion: profile.defaultModel || profile.models[0] || null,
    adapterAvailable: true,
    launchCommand: null,
    launchArgs: [],
    ready,
  };
}

export function buildApiProviderConfigState(profile: ApiProviderProfile): ProviderConfigState {
  const models = Array.from(
    new Set([...(profile.models ?? []), ...(profile.defaultModel ? [profile.defaultModel] : [])])
  ).filter(Boolean);
  const currentModelId = profile.defaultModel || models[0] || null;
  const levels = (profile.thoughtLevels ?? []).filter(Boolean);
  return {
    providerId: `api:${profile.id}`,
    modelConfigId: "model",
    currentModelId,
    models: models.map((m) => ({ value: m, name: m })),
    thoughtConfigId: levels.length > 0 ? "thought_level" : null,
    currentThoughtLevel: levels.length > 0 ? levels[0] : null,
    thoughtLevels: levels.map((lvl) => ({ value: lvl, name: lvl })),
  };
}

interface OpenAiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number };
}

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

function anthropicUsage(raw: AnthropicUsage): UsageInfo | undefined {
  if (typeof raw.input_tokens !== "number" && typeof raw.output_tokens !== "number") return undefined;
  const cached = raw.cache_read_input_tokens ?? 0;
  const input = (raw.input_tokens ?? 0) + cached + (raw.cache_creation_input_tokens ?? 0);
  const output = raw.output_tokens ?? 0;
  return { used: input + output, size: 200000, totalTokens: input + output,
    inputTokens: input, outputTokens: output, cachedTokens: cached };
}

function openAiUsage(raw?: OpenAiUsage | null): UsageInfo | undefined {
  if (!raw) return undefined;
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = raw;
  const total = raw.total_tokens ?? (
    inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined
  );
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return undefined;
  return {
    used: total, size: 128000, totalTokens: total, inputTokens, outputTokens,
    thoughtTokens: raw.completion_tokens_details?.reasoning_tokens,
    cachedTokens: raw.prompt_tokens_details?.cached_tokens,
  };
}

function normalizeBaseUrl(raw: string, fallback: string): string {
  const clean = (raw || fallback).trim().replace(/\/+$/, "");
  return clean;
}

function buildOpenAiUrl(baseUrl: string, path: string): string {
  const base = normalizeBaseUrl(baseUrl, "https://api.openai.com/v1");
  if (base.endsWith(path)) return base;
  return `${base}${path}`;
}

function buildAnthropicUrl(baseUrl: string, path: string): string {
  const base = normalizeBaseUrl(baseUrl, "https://api.anthropic.com");
  if (base.endsWith("/v1")) return `${base}${path.replace(/^\/v1/, "")}`;
  return `${base}${path}`;
}

function buildGeminiUrl(baseUrl: string, path: string, apiKey: string): string {
  const base = normalizeBaseUrl(baseUrl, "https://generativelanguage.googleapis.com/v1beta");
  const sep = path.includes("?") ? "&" : "?";
  const keyParam = apiKey ? `${sep}key=${encodeURIComponent(apiKey)}` : "";
  return `${base}${path}${keyParam}`;
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function truncatePreview(text: string, maxChars = 1800): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（已截断，共 ${text.length} 字符）`;
}

async function* iterateSseEvents(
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

function parseSseChunk(chunk: string): { event?: string; data: string } | null {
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

async function readErrorBody(res: Response): Promise<string> {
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

export async function fetchApiModels(
  profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "headers">,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; models: string[]; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    if (profile.protocol === "openai-compatible") {
      const url = buildOpenAiUrl(profile.baseUrl, "/models");
      const headers: Record<string, string> = { ...(profile.headers ?? {}) };
      if (profile.apiKey.trim()) headers.Authorization = `Bearer ${profile.apiKey.trim()}`;
      const res = await fetchImpl(url, { method: "GET", headers, signal: controller.signal });
      if (!res.ok) return { ok: false, models: [], error: await readErrorBody(res) };
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const models = Array.from(
        new Set((json.data ?? []).map((item) => String(item.id ?? "").trim()).filter(Boolean))
      ).sort((a, b) => a.localeCompare(b));
      return { ok: true, models };
    }

    if (profile.protocol === "anthropic") {
      const url = buildAnthropicUrl(profile.baseUrl, "/v1/models");
      const headers: Record<string, string> = {
        "anthropic-version": "2023-06-01",
        ...(profile.headers ?? {}),
      };
      if (profile.apiKey.trim()) headers["x-api-key"] = profile.apiKey.trim();
      const res = await fetchImpl(url, { method: "GET", headers, signal: controller.signal });
      if (!res.ok) return { ok: false, models: [], error: await readErrorBody(res) };
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const models = Array.from(
        new Set((json.data ?? []).map((item) => String(item.id ?? "").trim()).filter(Boolean))
      );
      return { ok: true, models };
    }

    // Gemini
    const url = buildGeminiUrl(profile.baseUrl, "/models", profile.apiKey.trim());
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { ...(profile.headers ?? {}) },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, models: [], error: await readErrorBody(res) };
    const json = (await res.json()) as {
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    };
    const models = (json.models ?? [])
      .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
      .map((m) => String(m.name ?? "").replace(/^models\//, "").trim())
      .filter(Boolean);
    return { ok: true, models: Array.from(new Set(models)) };
  } catch (err) {
    return {
      ok: false,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function testApiProfile(
  profile: ApiProviderProfile,
  fetchImpl: typeof fetch = fetch
): Promise<ApiTestResult> {
  const started = Date.now();
  const model = profile.defaultModel.trim() || profile.models[0]?.trim() || "";
  if (!profile.baseUrl.trim()) {
    return { ok: false, latencyMs: 0, error: "请填写 API Base URL" };
  }
  if (!model) {
    return { ok: false, latencyMs: 0, error: "请至少填写一个模型 ID" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    let reply = "";
    await runApiTurn({
      profile,
      modelId: model,
      thoughtLevel: null,
      systemPrompt: "You are a connectivity test endpoint. Reply briefly with OK.",
      messages: [{ role: "user", content: "Reply with OK" }],
      callbacks: {
        onTextDelta: (delta) => {
          reply += delta;
        },
      },
      signal: controller.signal,
      maxToolRounds: 0,
      fetchImpl,
    });
    if (!reply.trim()) throw new Error("服务没有返回可用的模型文本回复");
    return {
      ok: true,
      latencyMs: Date.now() - started,
      replyPreview: reply.trim().slice(0, 80),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

function mapAnthropicBudget(thoughtLevel: string | null): number | null {
  if (!thoughtLevel) return null;
  const lvl = thoughtLevel.toLowerCase();
  if (lvl === "off" || lvl === "none" || lvl === "disabled") return null;
  if (lvl === "low" || lvl === "minimal") return 2048;
  if (lvl === "high" || lvl === "max" || lvl === "xhigh") return 16384;
  return 8192;
}

async function runOpenAiCompatibleTurn(options: RunApiTurnOptions): Promise<{ stopReason: string }> {
  const { profile, systemPrompt, callbacks, signal } = options;
  const model = options.modelId || profile.defaultModel || profile.models[0];
  if (!model) throw new Error(`API 供应商「${profile.name}」未配置可用模型`);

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
  for (const m of options.messages) {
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
    callbacks?.onStage?.("waiting_response", round === 0 ? `正在请求 ${model}…` : "工具已完成，等待模型继续…");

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
    if (
      options.thoughtLevel &&
      !["off", "none", "disabled"].includes(options.thoughtLevel.toLowerCase())
    ) {
      body.reasoning_effort = options.thoughtLevel;
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    const sendRequest = () => fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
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
    let roundUsage: UsageInfo | undefined;
    const toolCallsByIndex = new Map<
      number,
      { id: string; name: string; argumentsText: string }
    >();

    const contentType = res.headers.get("content-type") || "";
    if (!res.body || !contentType.includes("text/event-stream")) {
      // Non-streaming JSON fallback (some proxies ignore stream:true)
      const json = (await res.json()) as {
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
      const choice = json.choices?.[0];
      if (choice?.message?.reasoning_content) {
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
      roundUsage = openAiUsage(json.usage);
      stopReason = choice?.finish_reason || "end_turn";
    } else {
      for await (const ev of iterateSseEvents(res.body, signal)) {
        if (ev.data === "[DONE]") break;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        const sample = openAiUsage(parsed.usage as OpenAiUsage | undefined);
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
        if (choice.finish_reason) stopReason = choice.finish_reason;
        const delta = choice.delta;
        if (!delta) continue;

        const thoughtChunk = delta.reasoning_content ?? delta.reasoning;
        if (thoughtChunk) {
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
            const idx = tc.index ?? 0;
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
    const pendingTools = Array.from(toolCallsByIndex.values()).filter((t) => t.name);
    if (pendingTools.length === 0 || !options.executeTool || round >= maxRounds) {
      break;
    }

    apiMessages.push({
      role: "assistant",
      content: assistantText || null,
      tool_calls: pendingTools.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.argumentsText || "{}" },
      })),
    });

    for (const tc of pendingTools) {
      if (signal?.aborted) return { stopReason: "cancelled" };
      const parsedArgs = safeJsonParse(tc.argumentsText);
      const kind = toolKindMap.get(tc.name) || "other";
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

async function runAnthropicTurn(options: RunApiTurnOptions): Promise<{ stopReason: string }> {
  const { profile, systemPrompt, callbacks, signal } = options;
  const model = options.modelId || profile.defaultModel || profile.models[0];
  if (!model) throw new Error(`Anthropic API「${profile.name}」未配置可用模型`);

  const url = buildAnthropicUrl(profile.baseUrl, "/v1/messages");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    ...(profile.headers ?? {}),
  };
  if (profile.apiKey.trim()) headers["x-api-key"] = profile.apiKey.trim();

  const apiMessages: Array<Record<string, unknown>> = options.messages.map((m) => {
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
    callbacks?.onStage?.("waiting_response", round === 0 ? `正在请求 ${model}…` : "工具已完成，等待模型继续…");

    const body: Record<string, unknown> = {
      model,
      max_tokens: thinkingBudget ? Math.max(8192, thinkingBudget + 4096) : 4096,
      messages: apiMessages,
      stream: true,
    };
    if (systemPrompt.trim()) body.system = systemPrompt;
    if (toolDefs.length > 0 && round < maxRounds) body.tools = toolDefs;
    if (thinkingBudget) {
      body.thinking = { type: "enabled", budget_tokens: thinkingBudget };
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      throw new Error(`${profile.name} 请求失败 (${res.status})：${await readErrorBody(res)}`);
    }

    const contentBlocks: Array<Record<string, unknown>> = [];
    const blockState = new Map<
      number,
      { type: string; id?: string; name?: string; text: string; inputJson: string }
    >();
    let snapshot: AnthropicUsage = {};

    if (!res.body) break;
    for await (const ev of iterateSseEvents(res.body, signal)) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = String(parsed.type ?? ev.event ?? "");
      if (type === "message_start") {
        const msg = parsed.message as { usage?: AnthropicUsage } | undefined;
        snapshot = { ...snapshot, ...msg?.usage };
      } else if (type === "content_block_start") {
        const index = Number(parsed.index ?? 0);
        const cb = (parsed.content_block ?? {}) as Record<string, unknown>;
        blockState.set(index, {
          type: String(cb.type ?? "text"),
          id: typeof cb.id === "string" ? cb.id : undefined,
          name: typeof cb.name === "string" ? cb.name : undefined,
          text: "",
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
        } else if (delta.type === "text_delta" && typeof delta.text === "string") {
          callbacks?.onStage?.("responding", "正在生成回复…");
          state.text += delta.text;
          callbacks?.onTextDelta?.(delta.text);
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          state.inputJson += delta.partial_json;
        }
      } else if (type === "message_delta") {
        const delta = parsed.delta as { stop_reason?: string } | undefined;
        if (delta?.stop_reason) stopReason = delta.stop_reason;
        snapshot = { ...snapshot, ...parsed.usage as AnthropicUsage | undefined };
        const sample = anthropicUsage(snapshot);
        if (sample) callbacks?.onUsageProgress?.(sample);
      }
    }

    const roundUsage = anthropicUsage(snapshot);
    if (roundUsage) callbacks?.onUsage?.(roundUsage);
    const toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];
    for (const [, st] of Array.from(blockState.entries()).sort((a, b) => a[0] - b[0])) {
      if (st.type === "text" && st.text) {
        contentBlocks.push({ type: "text", text: st.text });
      } else if (st.type === "tool_use" && st.name) {
        const input = safeJsonParse(st.inputJson);
        const id = st.id || `tool_${randomUUID().slice(0, 8)}`;
        contentBlocks.push({ type: "tool_use", id, name: st.name, input });
        toolUses.push({ id, name: st.name, input });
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
      callbacks?.onStage?.("tooling", `正在执行：${tu.name}`);
      callbacks?.onToolCall?.({
        toolCallId: tu.id,
        title: tu.name,
        name: tu.name,
        kind,
        status: "in_progress",
        inputPreview: truncatePreview(JSON.stringify(tu.input, null, 2), 700),
      });
      const execRes = await options.executeTool(tu.name, tu.input);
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

async function runGeminiTurn(options: RunApiTurnOptions): Promise<{ stopReason: string }> {
  const { profile, systemPrompt, callbacks, signal } = options;
  const model = options.modelId || profile.defaultModel || profile.models[0];
  if (!model) throw new Error(`Gemini API「${profile.name}」未配置可用模型`);

  const url = buildGeminiUrl(
    profile.baseUrl,
    `/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    profile.apiKey.trim()
  );
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(profile.headers ?? {}),
  };

  const contents: Array<Record<string, unknown>> = options.messages.map((m) => {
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
    parameters: t.inputSchema,
  }));
  const toolKindMap = new Map((options.tools ?? []).map((t) => [t.name, t.kind || "other"]));
  const maxRounds = options.maxToolRounds ?? 8;
  let stopReason = "end_turn";

  for (let round = 0; round <= maxRounds; round += 1) {
    if (signal?.aborted) return { stopReason: "cancelled" };
    callbacks?.onStage?.("waiting_response", round === 0 ? `正在请求 ${model}…` : "工具已完成，等待模型继续…");

    const body: Record<string, unknown> = { contents };
    if (systemPrompt.trim()) {
      body.systemInstruction = { parts: [{ text: systemPrompt }] };
    }
    if (functionDeclarations.length > 0 && round < maxRounds) {
      body.tools = [{ functionDeclarations }];
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      throw new Error(`${profile.name} 请求失败 (${res.status})：${await readErrorBody(res)}`);
    }

    const modelParts: Array<Record<string, unknown>> = [];
    const calls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
    let roundUsage: UsageInfo | undefined;

    if (!res.body) break;
    for await (const ev of iterateSseEvents(res.body, signal)) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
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
          size: 1_000_000,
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
      if (cand.finishReason) stopReason = cand.finishReason;
      for (const part of cand.content?.parts ?? []) {
        if (part.thought && typeof part.text === "string") {
          callbacks?.onStage?.("thinking", "思考中…");
          callbacks?.onThoughtDelta?.(part.text);
        } else if (typeof part.text === "string") {
          callbacks?.onStage?.("responding", "正在生成回复…");
          callbacks?.onTextDelta?.(part.text);
          modelParts.push({ text: part.text });
        } else if (part.functionCall && typeof part.functionCall === "object") {
          const fc = part.functionCall as { name?: string; args?: Record<string, unknown> };
          if (fc.name) {
            calls.push({
              id: `gem_${randomUUID().slice(0, 8)}`,
              name: fc.name,
              args: fc.args && typeof fc.args === "object" ? fc.args : {},
            });
            modelParts.push({ functionCall: fc });
          }
        }
      }
    }

    if (roundUsage) callbacks?.onUsage?.(roundUsage);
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

export async function runApiTurn(options: RunApiTurnOptions): Promise<{ stopReason: string }> {
  if (options.profile.protocol === "anthropic") {
    return runAnthropicTurn(options);
  }
  if (options.profile.protocol === "gemini") {
    return runGeminiTurn(options);
  }
  return runOpenAiCompatibleTurn(options);
}
