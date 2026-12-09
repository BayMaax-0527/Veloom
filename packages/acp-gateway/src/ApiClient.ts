import type {
  ApiProtocol,
  ApiProviderProfile,
  ApiTestResult,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
} from "../../shared/src/Types.js";
import {
  buildAnthropicUrl,
  buildGeminiUrl,
  buildOpenAiUrl,
  readErrorBody,
  type ApiChatTurnMessage,
  type ApiToolDefinition,
  type ApiToolExecResult,
  type ApiTurnCallbacks,
  type RunApiTurnOptions,
} from "./ApiClientStream.js";
import { runAnthropicTurn, runGeminiTurn, runOpenAiCompatibleTurn } from "./ApiClientProviders.js";

export type {
  ApiChatTurnMessage,
  ApiToolDefinition,
  ApiToolExecResult,
  ApiTurnCallbacks,
  RunApiTurnOptions,
};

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
      maxRetries: 0,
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

export async function runApiTurn(options: RunApiTurnOptions): Promise<{ stopReason: string }> {
  if (options.profile.protocol === "anthropic") {
    return runAnthropicTurn(options);
  }
  if (options.profile.protocol === "gemini") {
    return runGeminiTurn(options);
  }
  return runOpenAiCompatibleTurn(options);
}
