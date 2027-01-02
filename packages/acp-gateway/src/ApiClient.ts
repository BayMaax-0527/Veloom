import { isChatCandidate } from "@veloom/shared/ApiChatModels.js";
import {
  assertAllowedApiRequest,
  filterAllowedModelIds,
  isBlockedApiProfile,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import type {
  ApiProtocol,
  ApiProviderProfile,
  ApiTestResult,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
} from "@veloom/shared";
import {
  apiSessionProfile,
  buildGeminiUrl,
  buildOpenAiUrl,
  readErrorBody,
  sanitizeApiBaseUrl,
  setHeaderCaseInsensitive,
  usesGpt6Responses,
  type ApiChatTurnMessage,
  type ApiToolDefinition,
  type ApiToolExecResult,
  type ApiTurnCallbacks,
  type RunApiTurnOptions,
} from "./ApiClientStream.js";
import { runModelLoop } from "./ApiModelLoop.js";
import { recordDiscoveredModelMeta } from "./DirectModelAutoAdapt.js";
import { geminiThinkingConfig } from "./GeminiThinking.js";
export { discoveredModelMetaCache, getDiscoveredModelMeta } from "./DirectModelAutoAdapt.js";

export type { ApiChatTurnMessage, ApiToolDefinition, ApiToolExecResult, ApiTurnCallbacks, RunApiTurnOptions };

export function isApiProviderId(providerId: ProviderId): providerId is `api:${string}` {
  return providerId.startsWith("api:");
}

export function extractApiProfileId(providerId: ProviderId): string {
  return providerId.replace(/^api:/, "");
}

function protocolBadge(protocol: ApiProtocol): string {
  if (protocol === "gemini") return "Gemini API";
  return "OpenAI 兼容 API";
}

function providerProtocolEnum(protocol: ApiProtocol): ProviderInfo["protocol"] {
  if (protocol === "gemini") return "api-gemini";
  return "api-openai";
}

export function buildApiProviderInfo(profile: ApiProviderProfile): ProviderInfo {
  const blocked = isBlockedApiProfile(profile);
  const allowedModels = filterAllowedModelIds([
    ...(profile.models ?? []),
    ...(profile.defaultModel ? [profile.defaultModel] : []),
  ]);
  const primaryModel =
    profile.defaultModel && !isBlockedModelId(profile.defaultModel)
      ? profile.defaultModel
      : (allowedModels[0] ?? null);
  const ready = Boolean(
    !blocked && profile.enabled && !profile.credentialsUnavailable && profile.baseUrl.trim() && primaryModel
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
    cliVersion: primaryModel,
    adapterAvailable: true,
    launchCommand: null,
    launchArgs: [],
    ready,
  };
}

import { findModelSpec } from "@veloom/shared/ModelRegistry.js";

export function buildApiProviderConfigState(profile: ApiProviderProfile): ProviderConfigState {
  const blocked = isBlockedApiProfile(profile);
  const models = blocked
    ? []
    : filterAllowedModelIds([
        ...(profile.models ?? []),
        ...(profile.defaultModel ? [profile.defaultModel] : []),
      ]);
  const currentModelId =
    !blocked && profile.defaultModel && !isBlockedModelId(profile.defaultModel)
      ? profile.defaultModel
      : (models[0] ?? null);
  const options = (profile.thoughtLevels ?? []).filter(Boolean).map((value) => ({ value, name: value }));
  const thoughtLevelsByModel: ProviderConfigState["thoughtLevelsByModel"] =
    profile.protocol === "gemini"
      ? Object.fromEntries(
          models.map((model) => [
            model,
            options.filter((option) => geminiThinkingConfig(model, option.value)),
          ])
        )
      : models.length > 0
        ? Object.fromEntries(
            models.map((model) => {
              const spec = findModelSpec(model);
              if (spec && !spec.supportsReasoning) return [model, []];
              if (!spec && /(?:^|\/)gpt-4(?:[.-]|o|$)/i.test(model.trim())) return [model, []];
              if (options.length > 0) return [model, options];
              if (spec?.thoughtLevels?.length) {
                return [model, spec.thoughtLevels.map((value) => ({ value, name: value }))];
              }
              return [model, []];
            })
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

interface ListedModel {
  id?: string;
  type?: string;
  context_length?: number;
  max_context_length?: number;
  max_output_tokens?: number;
  architecture?: { modality?: string; input_modalities?: string[] };
  modalities?: { input?: string[] };
  api?: Record<string, unknown>;
  cost?: { text?: { input?: { price?: number }; output?: { price?: number } } };
}

// OpenCode returns the entire catalog even at /openai/v1/models. An ID alone
// does not imply Chat Completions support. Its free tier is client-exclusive.
// https://opencode.ai/docs/console/api/models and /console/api/inference
function openCodeChatModel(item: ListedModel): boolean {
  if (!item || typeof item !== "object") return false;
  if (item.type && item.type !== "chat") return false;
  if (item.api && !item.api["chat-completions"]) return false;
  const text = item.cost?.text;
  return !(text?.input?.price === 0 && text.output?.price === 0);
}

export async function fetchApiModels(
  profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "headers">,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; models: string[]; error?: string; normalizedBaseUrl?: string }> {
  try {
    assertAllowedApiRequest({
      protocol: profile.protocol,
      baseUrl: profile.baseUrl,
      headers: profile.headers,
    });
  } catch (err) {
    return { ok: false, models: [], error: err instanceof Error ? err.message : String(err) };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  const rawTrimmed = profile.baseUrl.trim().replace(/\/+$/, "");
  const sanitized = sanitizeApiBaseUrl(profile.baseUrl, profile.protocol);
  const effectiveBase = sanitized.url || profile.baseUrl;
  let normalizedBaseUrl = sanitized.stripped ? sanitized.url : undefined;
  try {
    assertAllowedApiRequest({
      protocol: profile.protocol,
      baseUrl: effectiveBase,
      headers: profile.headers,
    });
    if (profile.protocol === "openai-compatible") {
      const headers: Record<string, string> = { ...(profile.headers ?? {}) };
      if (profile.apiKey.trim()) {
        setHeaderCaseInsensitive(headers, "Authorization", `Bearer ${profile.apiKey.trim()}`);
      }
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
      const json = (await res.json()) as { data?: unknown };
      const resolvedBase = normalizedBaseUrl ?? effectiveBase;
      const endpoint = URL.parse(resolvedBase);
      const openCode =
        endpoint?.origin === "https://opencode.ai" &&
        /^\/(?:inference\/(?:go\/)?openai|zen(?:\/go)?)\/v1$/.test(endpoint.pathname);
      const items = Array.isArray(json.data) ? (json.data as ListedModel[]) : [];
      for (const item of items) {
        if (!item || typeof item !== "object" || !item.id) continue;
        const ctxLen = item.context_length ?? item.max_context_length;
        const inputMods = item.modalities?.input ?? item.architecture?.input_modalities;
        const supportsVision = Array.isArray(inputMods)
          ? inputMods.some((m) => String(m).toLowerCase() === "image")
          : item.architecture?.modality
            ? item.architecture.modality.toLowerCase().includes("image")
            : undefined;
        recordDiscoveredModelMeta(resolvedBase, String(item.id).trim(), {
          ...(typeof ctxLen === "number" && ctxLen > 0 ? { contextWindow: ctxLen } : {}),
          ...(typeof item.max_output_tokens === "number" && item.max_output_tokens > 0
            ? { maxOutputTokens: item.max_output_tokens }
            : {}),
          ...(supportsVision !== undefined ? { supportsVision } : {}),
        });
      }
      const models = filterAllowedModelIds(
        items
          .filter(
            (item) =>
              item &&
              typeof item === "object" &&
              (!openCode || openCodeChatModel(item)) &&
              isChatCandidate(resolvedBase, String(item.id ?? ""))
          )
          .map((item) => String(item.id ?? "").trim())
      ).sort((a, b) => a.localeCompare(b));
      return normalizedBaseUrl && normalizedBaseUrl !== rawTrimmed
        ? { ok: true, models, normalizedBaseUrl }
        : { ok: true, models };
    }

    const key = profile.apiKey.trim();
    const url = new URL(buildGeminiUrl(effectiveBase, "/models"));
    const headers: Record<string, string> = { ...profile.headers };
    if (key) {
      setHeaderCaseInsensitive(headers, "x-goog-api-key", key);
    }
    const models = new Set<string>();
    const cursors = new Set<string>();
    const MAX_MODEL_LIST_PAGES = 50;
    for (let pageCount = 0; pageCount < MAX_MODEL_LIST_PAGES; pageCount += 1) {
      const res = await fetchImpl(url.toString(), { method: "GET", headers, signal: controller.signal });
      if (!res.ok) return { ok: false, models: [], error: await readErrorBody(res) };
      const page = (await res.json()) as {
        models?: Array<{
          name?: string;
          supportedGenerationMethods?: string[];
          inputTokenLimit?: number;
          outputTokenLimit?: number;
        }>;
        nextPageToken?: string;
      };
      for (const item of page.models ?? []) {
        if (item.supportedGenerationMethods && !item.supportedGenerationMethods.includes("generateContent"))
          continue;
        const id = String(item.name ?? "")
          .replace(/^models\//, "")
          .trim();
        if (id && !isBlockedModelId(id)) {
          models.add(id);
          recordDiscoveredModelMeta(effectiveBase, id, {
            ...(typeof item.inputTokenLimit === "number" && item.inputTokenLimit > 0
              ? { contextWindow: item.inputTokenLimit }
              : {}),
            ...(typeof item.outputTokenLimit === "number" && item.outputTokenLimit > 0
              ? { maxOutputTokens: item.outputTokenLimit }
              : {}),
          });
        }
      }
      if (!page.nextPageToken) break;
      const next = page.nextPageToken;
      if (!next || cursors.has(next)) throw new Error("模型列表分页失败，服务未提供新的续页标识");
      cursors.add(next);
      url.searchParams.set("pageToken", next);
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
  try {
    assertAllowedApiRequest({
      protocol: profile.protocol,
      baseUrl: profile.baseUrl,
      modelId: model,
      headers: profile.headers,
    });
  } catch (err) {
    return {
      ok: false,
      latencyMs: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    let reply = "";
    // Test tool declaration and the profile's default effort in the same
    // request. This synthetic tool has no dispatcher or workspace access.
    const probeTools = usesGpt6Responses(profile, model);
    await runApiTurn({
      profile,
      modelId: model,
      thoughtLevel: probeTools ? (profile.thoughtLevels?.find(Boolean) ?? null) : null,
      tools: probeTools
        ? [
            {
              name: "connection_probe",
              description: "Connectivity probe only. Do not call this function.",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
            },
          ]
        : undefined,
      systemPrompt: "You are a connectivity test endpoint. Reply briefly with OK.",
      messages: [{ role: "user", content: "Reply with OK" }],
      callbacks: {
        onTextDelta: (delta) => {
          reply += delta;
        },
      },
      signal: controller.signal,
      nativeSearch: { enabled: false, forceDisable: true },
      maxToolRounds: probeTools ? 1 : 0,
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
  const effectiveModel = options.modelId || options.profile.defaultModel || options.profile.models[0] || "";
  assertAllowedApiRequest({
    protocol: options.profile.protocol,
    baseUrl: options.profile.baseUrl,
    modelId: effectiveModel,
    headers: options.profile.headers,
  });
  if (options.profile.credentialsUnavailable) {
    throw new Error(
      `模型服务「${options.profile.name}」凭据不可用，请在「设置 → 模型与用量 → 直连 API」补齐密钥和请求头。`
    );
  }
  return runModelLoop({ ...options, profile: apiSessionProfile(options.profile, options.chatSessionKey) });
}
