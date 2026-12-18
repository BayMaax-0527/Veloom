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
  sanitizeApiBaseUrl,
  type ApiChatTurnMessage,
  type ApiToolDefinition,
  type ApiToolExecResult,
  type ApiTurnCallbacks,
  type RunApiTurnOptions,
} from "./ApiClientStream.js";
import { runAnthropicTurn, runGeminiTurn, runOpenAiCompatibleTurn } from "./ApiClientProviders.js";
import { geminiThinkingConfig } from "./GeminiThinking.js";

export type { ApiChatTurnMessage, ApiToolDefinition, ApiToolExecResult, ApiTurnCallbacks, RunApiTurnOptions };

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
  const ready = Boolean(
    profile.enabled &&
      !profile.credentialsUnavailable &&
      profile.baseUrl.trim() &&
      (profile.defaultModel || profile.models.length > 0)
  );
  return {
    id: `api:${profile.id}`,
    label: profile.name,
    vendor: protocolBadge(profile.protocol),
    protocol: providerProtocolEnum(profile.protocol),
    kind: "api",
    apiProfileId: profile.id,
    ...(profile.credentialsUnavailable ? { credentialsUnavailable: true } : {}),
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
  const options = (profile.thoughtLevels ?? []).filter(Boolean).map((value) => ({ value, name: value }));
  const thoughtLevelsByModel: ProviderConfigState["thoughtLevelsByModel"] =
    profile.protocol === "gemini"
      ? Object.fromEntries(
          models.map((model) => [
            model,
            options.filter((option) => geminiThinkingConfig(model, option.value)),
          ])
        )
      : undefined;
  const levels = thoughtLevelsByModel ? (thoughtLevelsByModel[currentModelId ?? ""] ?? []) : options;
  const hasAnyThoughtLevels = thoughtLevelsByModel
    ? Object.values(thoughtLevelsByModel).some((list) => list.length > 0)
    : levels.length > 0;
  return {
    providerId: `api:${profile.id}`,
    modelConfigId: "model",
    currentModelId,
    models: models.map((m) => ({ value: m, name: m })),
    thoughtConfigId: hasAnyThoughtLevels ? "thought_level" : null,
    currentThoughtLevel: profile.protocol === "gemini" ? null : (levels[0]?.value ?? null),
    thoughtLevels: levels,
    ...(thoughtLevelsByModel && { thoughtLevelsByModel }),
  };
}

export async function fetchApiModels(
  profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "headers">,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; models: string[]; error?: string; normalizedBaseUrl?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  const rawTrimmed = profile.baseUrl.trim().replace(/\/+$/, "");
  const sanitized = sanitizeApiBaseUrl(profile.baseUrl, profile.protocol);
  const effectiveBase = sanitized.url || profile.baseUrl;
  let normalizedBaseUrl = sanitized.stripped ? sanitized.url : undefined;
  try {
    if (profile.protocol === "openai-compatible") {
      const headers: Record<string, string> = { ...(profile.headers ?? {}) };
      if (profile.apiKey.trim()) headers.Authorization = `Bearer ${profile.apiKey.trim()}`;
      const url = buildOpenAiUrl(effectiveBase, "/models");
      let res = await fetchImpl(url, { method: "GET", headers, signal: controller.signal });
      if (res.status === 404 && effectiveBase && !/\/v\d+[a-z0-9-]*$/i.test(effectiveBase)) {
        const v1Base = `${effectiveBase}/v1`;
        const retryUrl = buildOpenAiUrl(v1Base, "/models");
        if (retryUrl !== url) {
          const retryRes = await fetchImpl(retryUrl, { method: "GET", headers, signal: controller.signal });
          if (retryRes.ok) {
            res = retryRes;
            normalizedBaseUrl = v1Base;
          }
        }
      }
      if (!res.ok) return { ok: false, models: [], error: await readErrorBody(res) };
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const models = Array.from(
        new Set((json.data ?? []).map((item) => String(item.id ?? "").trim()).filter(Boolean))
      ).sort((a, b) => a.localeCompare(b));
      return normalizedBaseUrl && normalizedBaseUrl !== rawTrimmed
        ? { ok: true, models, normalizedBaseUrl }
        : { ok: true, models };
    }

    const anthropic = profile.protocol === "anthropic";
    const key = profile.apiKey.trim();
    const url = new URL(
      anthropic
        ? buildAnthropicUrl(effectiveBase, "/v1/models")
        : buildGeminiUrl(effectiveBase, "/models", key)
    );
    const headers: Record<string, string> = {
      ...(anthropic ? { "anthropic-version": "2023-06-01" } : {}),
      ...profile.headers,
    };
    if (anthropic && key) headers["x-api-key"] = key;
    const models = new Set<string>();
    const cursors = new Set<string>();
    for (;;) {
      const res = await fetchImpl(url.toString(), { method: "GET", headers, signal: controller.signal });
      if (!res.ok) return { ok: false, models: [], error: await readErrorBody(res) };
      let next: string | undefined;
      if (anthropic) {
        const page = (await res.json()) as {
          data?: Array<{ id?: string }>;
          has_more?: boolean;
          last_id?: string;
        };
        for (const item of page.data ?? []) {
          const id = String(item.id ?? "").trim();
          if (id) models.add(id);
        }
        if (!page.has_more) break;
        next = page.last_id;
      } else {
        const page = (await res.json()) as {
          models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
          nextPageToken?: string;
        };
        for (const item of page.models ?? []) {
          if (item.supportedGenerationMethods && !item.supportedGenerationMethods.includes("generateContent"))
            continue;
          const id = String(item.name ?? "")
            .replace(/^models\//, "")
            .trim();
          if (id) models.add(id);
        }
        if (!page.nextPageToken) break;
        next = page.nextPageToken;
      }
      if (!next || cursors.has(next)) throw new Error("模型列表分页失败，服务未提供新的续页标识");
      cursors.add(next);
      url.searchParams.set(anthropic ? "after_id" : "pageToken", next);
    }
    return normalizedBaseUrl && normalizedBaseUrl !== rawTrimmed
      ? { ok: true, models: [...models], normalizedBaseUrl }
      : { ok: true, models: [...models] };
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
  if (options.profile.credentialsUnavailable) {
    throw new Error(
      `模型服务「${options.profile.name}」凭据不可用，请在「设置 → 模型与用量 → 直连 API」补齐密钥和请求头。`
    );
  }
  if (options.profile.protocol === "anthropic") {
    return runAnthropicTurn(options);
  }
  if (options.profile.protocol === "gemini") {
    return runGeminiTurn(options);
  }
  return runOpenAiCompatibleTurn(options);
}
