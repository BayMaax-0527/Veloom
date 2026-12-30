import {
  assertModelAllowed,
  isContextOverflowError,
  isHighThoughtLevel,
  LoomError,
  matchesReportedModel,
  type ModelPolicyHook,
  ModelRefusalError,
  type ModelResponse,
  type Request,
} from "./Primitives.js";
import { readReplyPayload } from "./SseStreamParser.js";
import {
  advanceOrthogonalNegotiation,
  buildDecoratedApiPayload,
  clearLearnedModelEndpointCaps,
  clearStructuredTierCache,
  endpointModelCacheKey,
  getLearnedMaxOutputTokens,
  isGatewayTimeoutStatus,
  isNonStreamingTimeoutDrop,
  isStreamPreferredForEndpoint,
  type ModelProtocol,
  markStreamPreferredForEndpoint,
  normalizeStructuredReplyText,
  parseMaxTokensLimitFromError,
  readBoundedErrorText,
  type ReportedCharge,
  reportedCharge,
  resolveInitialStructuredTier,
  STRUCTURED_NEGOTIATION_MAX_ROUNDS,
  setLearnedMaxOutputTokens,
  type TransportNegotiationState,
  usesMaxCompletionTokens,
} from "./StructuredModelNegotiator.js";

export {
  buildCliInferencePrompt,
  type CliExecParams,
  type CliExecResult,
  type CliModelDriverConfig,
  createCliModelDriver,
  shouldUseCliRationale,
} from "./CliModelDriver.js";
export {
  assembleSyntheticJsonFromSseEvents,
  isSseContentType,
  looksLikeRawSsePayload,
  parseRawSseTextToSyntheticJson,
  parseSseChunk,
  readSseStreamReply,
} from "./SseStreamParser.js";

const DEFAULT_MAX_REPLY_BYTES = 4 * 1024 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const OPENAI_REACTIVE_UNLOCK_MAX_TOKENS = 32768;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

export interface ModelDriverCallOptions {
  signal?: AbortSignal;
  thoughtLevel?: string | null;
  imageBase64?: string;
  onUsage?: (response: ModelResponse, charge: ReportedCharge | null) => void;
}

export interface ModelDriver {
  readonly id: string;
  readonly model: string;
  infer(request: Request, options?: ModelDriverCallOptions): Promise<ModelResponse>;
}

export interface FetchSseModelDriverConfig {
  id?: string;
  protocol: ModelProtocol;
  baseUrl: string;
  apiKey?: string;
  model: string;
  headers?: Record<string, string>;
  thoughtLevel?: string | null;
  fetchImpl?: typeof fetch;
  modelPolicyHook?: ModelPolicyHook;
  unlockTruncatedOutput?: boolean;
  allowStreamFallback?: boolean;
  preferStream?: boolean;
  streamIdleTimeoutMs?: number;
  maxReplyBytes?: number;
  maxRetries?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  env?: Record<string, string | undefined>;
  envVarName?: string;
  decorateOpenAiPayload?: (payload: Record<string, unknown>) => void;
}

export function resetDriverNegotiationCaches(): void {
  clearLearnedModelEndpointCaps();
  clearStructuredTierCache();
}

const nonNegInt = (value?: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function detectBase64ImageMime(base64: string): "image/jpeg" | "image/png" | "image/webp" | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  if (base64.startsWith("/9j/")) return "image/jpeg";
  if (base64.startsWith("iVBORw0KGgo")) return "image/png";
  if (base64.startsWith("UklGR")) return "image/webp";
  return null;
}

interface GeminiPartPayload {
  text?: unknown;
  thought?: unknown;
  functionCall?: unknown;
  executableCode?: unknown;
}

interface RawApiReplyPayload {
  usageMetadata?: Record<string, unknown>;
  candidates?: Array<{ finishReason?: unknown; content?: { parts?: GeminiPartPayload[] } }>;
  modelVersion?: unknown;
  model?: unknown;
  usage?: Record<string, unknown>;
  choices?: Array<{
    finish_reason?: unknown;
    message?: {
      role?: unknown;
      content?: unknown;
      refusal?: unknown;
      tool_calls?: unknown;
      function_call?: unknown;
    };
  }>;
}

function asRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
}

export function parseProviderReply(
  protocol: ModelProtocol,
  model: string,
  rawData: unknown,
  policy?: ModelPolicyHook
): { result: ModelResponse; charge: ReportedCharge | null; refusal?: string } {
  const data = (rawData && typeof rawData === "object" ? rawData : {}) as RawApiReplyPayload;
  if (protocol === "gemini") {
    const meta = data.usageMetadata;
    const inputTokens = nonNegInt(meta?.promptTokenCount);
    const candidateTokens = nonNegInt(meta?.candidatesTokenCount);
    const thoughtTokens = nonNegInt(meta?.thoughtsTokenCount);
    const cachedTokens = nonNegInt(meta?.cachedContentTokenCount);
    const outputTokens =
      candidateTokens != null || thoughtTokens != null
        ? (candidateTokens ?? 0) + (thoughtTokens ?? 0)
        : undefined;
    const totalTokens =
      nonNegInt(meta?.totalTokenCount) ??
      (inputTokens != null && outputTokens != null ? inputTokens + outputTokens : undefined);
    const candidate = Array.isArray(data.candidates) ? data.candidates[0] : undefined;
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const hasToolCall = parts.some((p) => Boolean(p?.functionCall || p?.executableCode));
    const text = parts
      .filter((p): p is GeminiPartPayload & { text: string } => typeof p?.text === "string" && !p?.thought)
      .map((p) => p.text)
      .join("");
    const reported =
      typeof data?.modelVersion === "string" && data.modelVersion.length <= 256 ? data.modelVersion : model;
    const result: ModelResponse = {
      text: normalizeStructuredReplyText(text),
      reported,
      tokens: totalTokens,
      inputTokens,
      outputTokens,
      ...(cachedTokens !== undefined ? { cachedTokens } : {}),
      ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    };
    const finishReason = candidate?.finishReason;
    if (!matchesReportedModel(model, result.reported, policy)) {
      result.text = "";
      result.rejected = "Unable to verify reported model against requested model or policy";
    } else if (
      !Array.isArray(data?.candidates) ||
      data.candidates.length < 1 ||
      hasToolCall ||
      !result.text.trim() ||
      finishReason !== "STOP"
    ) {
      result.text = "";
      result.rejected =
        finishReason === "MAX_TOKENS"
          ? "Model output truncated at MAX_TOKENS"
          : "Model output was incomplete or included disallowed tool calls";
    }
    return { result, charge: reportedCharge(meta) };
  }

  const usage = data?.usage;
  const promptDetails = asRecord(usage?.prompt_tokens_details);
  const completionDetails = asRecord(usage?.completion_tokens_details);
  const inputTokens = nonNegInt(usage?.prompt_tokens);
  const outputTokens = nonNegInt(usage?.completion_tokens);
  const totalTokens =
    nonNegInt(usage?.total_tokens) ??
    (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  const cachedTokens = nonNegInt(promptDetails?.cached_tokens);
  const thoughtTokens = nonNegInt(completionDetails?.reasoning_tokens);
  const choice = data?.choices?.[0];
  const rawContent = typeof choice?.message?.content === "string" ? choice.message.content : "";
  const rawRefusal = choice?.message?.refusal;
  const refusal =
    typeof rawRefusal === "string"
      ? rawRefusal.trim() || undefined
      : rawRefusal
        ? String(rawRefusal)
        : undefined;
  const result: ModelResponse = {
    text: normalizeStructuredReplyText(rawContent),
    reported: typeof data?.model === "string" && data.model.length <= 256 ? data.model : "",
    tokens: totalTokens,
    inputTokens,
    outputTokens,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
  };
  const tools = choice?.message?.tool_calls;
  if (!matchesReportedModel(model, result.reported, policy)) {
    result.text = "";
    result.rejected = "Unable to verify reported model against requested model or policy";
  } else if (
    !Array.isArray(data?.choices) ||
    data.choices.length !== 1 ||
    !result.text.trim() ||
    (choice?.message?.role && choice.message.role !== "assistant") ||
    rawRefusal ||
    (tools != null && (!Array.isArray(tools) || tools.length)) ||
    choice?.message?.function_call ||
    choice?.finish_reason !== "stop"
  ) {
    result.text = "";
    result.rejected =
      choice?.finish_reason === "length"
        ? "Model output truncated at finish_reason=length"
        : "Model output was incomplete or included disallowed tool calls";
  }
  return { result, charge: reportedCharge(usage), ...(refusal ? { refusal } : {}) };
}

function buildEndpoints(
  protocol: ModelProtocol,
  rawBaseUrl: string,
  model: string
): { standardUrl: string; streamUrl: string } {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, "");
  if (protocol === "gemini") {
    const base = trimmed || "https://generativelanguage.googleapis.com/v1beta";
    const normalizedModel = model.trim().replace(/^models\//i, "");
    const encoded = encodeURIComponent(normalizedModel);
    return {
      standardUrl: `${base}/models/${encoded}:generateContent`,
      streamUrl: `${base}/models/${encoded}:streamGenerateContent?alt=sse`,
    };
  }
  const base = trimmed || "https://api.openai.com/v1";
  const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  return { standardUrl: url, streamUrl: url };
}

function buildHeaders(config: FetchSseModelDriverConfig): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(config.headers ?? {}),
  };
  const key = config.apiKey?.trim();
  if (key) {
    if (config.protocol === "gemini") {
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "x-goog-api-key")) {
        headers["x-goog-api-key"] = key;
      }
    } else if (!Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
      headers.authorization = `Bearer ${key}`;
    }
  }
  return headers;
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryableNetworkError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || !(error instanceof Error) || error.name === "AbortError") return false;
  const msg = `${error.name} ${error.message}`;
  if (
    /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EPIPE|UND_ERR_|GOAWAY|fetch failed|network error|socket hang up|other side closed)\b/i.test(
      msg
    )
  ) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return Boolean(cause && cause !== error && isRetryableNetworkError(cause, signal));
}

function computeRetryDelayMs(attempt: number, retryAfter: string | null): number {
  if (retryAfter) {
    const secs = Number(retryAfter.trim());
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.max(300, Math.min(20_000, Math.round(secs * 1000)));
    }
  }
  return Math.max(300, Math.min(12_000, 1000 * 2 ** Math.max(0, attempt - 1)));
}

/**
 * Create a lightweight, runtime-agnostic HTTP JSON/SSE `ModelDriver` supporting
 * OpenAI-compatible and Gemini endpoints with 6-round orthogonal structured-output
 * negotiation, adaptive rationale injection, refusal handling, and token metering.
 */
export function createFetchSseModelDriver(config: FetchSseModelDriverConfig): ModelDriver {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const maxReplyBytes = config.maxReplyBytes ?? DEFAULT_MAX_REPLY_BYTES;
  const idleMs = config.streamIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const maxRetries = Math.max(0, Math.min(5, config.maxRetries ?? 2));
  const sleep = config.sleep ?? defaultSleep;
  const allowStreamFallback = config.allowStreamFallback ?? true;
  const unlockTruncatedOutput = config.unlockTruncatedOutput ?? true;
  const { standardUrl, streamUrl } = buildEndpoints(config.protocol, config.baseUrl, config.model);
  const headers = buildHeaders(config);

  return {
    id: config.id ?? `${config.protocol}:${config.model}`,
    model: config.model,
    async infer(request: Request, options: ModelDriverCallOptions = {}): Promise<ModelResponse> {
      const signal = options.signal;
      signal?.throwIfAborted();
      assertModelAllowed(config.model, config.modelPolicyHook);

      const thoughtLevel = options.thoughtLevel !== undefined ? options.thoughtLevel : config.thoughtLevel;
      const preferStream = config.preferStream ?? isHighThoughtLevel(thoughtLevel);
      let imageMime: "image/jpeg" | "image/png" | "image/webp" = "image/jpeg";
      if (options.imageBase64 !== undefined) {
        const detected = detectBase64ImageMime(options.imageBase64);
        if (!detected || options.imageBase64.length > 2_800_000) {
          throw new LoomError("INVALID_INPUT", "Invalid or oversized base64 image payload");
        }
        imageMime = detected;
      }

      const capKey = endpointModelCacheKey(config.baseUrl, config.protocol, config.model);
      const learnedCap = getLearnedMaxOutputTokens(capKey);
      const initialTier = resolveInitialStructuredTier(
        config.protocol,
        capKey,
        config.env,
        config.envVarName
      );
      const state: TransportNegotiationState = {
        tier: initialTier.tier,
        cacheable: initialTier.cacheable,
        includeThinking: true,
        useStream: preferStream || (allowStreamFallback && isStreamPreferredForEndpoint(capKey)),
        includeStreamOptions: true,
      };

      const buildPayload = () =>
        buildDecoratedApiPayload({
          protocol: config.protocol,
          model: config.model,
          request,
          thoughtLevel,
          jpeg: options.imageBase64,
          imageMime,
          state,
          learnedMaxOutputTokens: learnedCap,
          decorateOpenAiSearch: config.decorateOpenAiPayload,
        });

      const dispatch = async (bodyObj: Record<string, unknown>, streaming: boolean): Promise<Response> => {
        const url = streaming ? streamUrl : standardUrl;
        for (let attempt = 0; ; attempt += 1) {
          signal?.throwIfAborted();
          const headersController = new AbortController();
          const timer = setTimeout(() => headersController.abort(), idleMs);
          timer.unref?.();
          const attemptSignal = signal
            ? AbortSignal.any([signal, headersController.signal])
            : headersController.signal;
          try {
            const res = await fetchImpl(url, {
              method: "POST",
              headers,
              signal: attemptSignal,
              redirect: "error",
              credentials: "omit",
              body: JSON.stringify(bodyObj),
            });
            if (res.ok || !RETRYABLE_HTTP_STATUSES.has(res.status) || attempt >= maxRetries) {
              return res;
            }
            const retryAfter = res.headers?.get?.("retry-after") ?? null;
            await res.body?.cancel?.().catch(() => {});
            await sleep(computeRetryDelayMs(attempt + 1, retryAfter), signal);
          } catch (error) {
            signal?.throwIfAborted();
            const timedOutLocally = headersController.signal.aborted && !signal?.aborted;
            if (attempt < maxRetries && !timedOutLocally && isRetryableNetworkError(error, signal)) {
              await sleep(computeRetryDelayMs(attempt + 1, null), signal);
              continue;
            }
            const wrapped = new LoomError(
              timedOutLocally ? "TIMEOUT" : "NETWORK_ERROR",
              timedOutLocally ? "Model response headers timed out" : "Model HTTP connection failed",
              { cause: error }
            );
            if (timedOutLocally || isNonStreamingTimeoutDrop(error)) {
              (wrapped as LoomError & { timeoutDrop?: boolean }).timeoutDrop = true;
            }
            throw wrapped;
          } finally {
            clearTimeout(timer);
          }
        }
      };

      let activePayload = buildPayload();
      let response: Response;
      try {
        response = await dispatch(activePayload, state.useStream);
      } catch (err) {
        if (
          allowStreamFallback &&
          !state.useStream &&
          !signal?.aborted &&
          (err as { timeoutDrop?: boolean })?.timeoutDrop
        ) {
          state.useStream = true;
          markStreamPreferredForEndpoint(capKey);
          activePayload = buildPayload();
          response = await dispatch(activePayload, true);
        } else {
          throw err;
        }
      }

      let consumedErrorText: string | null = null;
      for (let round = 0; round < STRUCTURED_NEGOTIATION_MAX_ROUNDS; round += 1) {
        if (response.redirected) break;
        if (allowStreamFallback && !state.useStream && isGatewayTimeoutStatus(response.status)) {
          await response.body?.cancel().catch(() => {});
          signal?.throwIfAborted();
          state.useStream = true;
          markStreamPreferredForEndpoint(capKey);
          activePayload = buildPayload();
          consumedErrorText = null;
          response = await dispatch(activePayload, true);
          continue;
        }
        if (response.status !== 400 && response.status !== 422) break;
        consumedErrorText = await readBoundedErrorText(response);
        signal?.throwIfAborted();
        const advanced = advanceOrthogonalNegotiation({
          protocol: config.protocol,
          capKey,
          errText: consumedErrorText,
          hasContract: Boolean(request.outputContract),
          activePayload,
          allowStreamFallback,
          preferStream,
          state,
        });
        if (!advanced) break;
        activePayload = buildPayload();
        consumedErrorText = null;
        response = await dispatch(activePayload, state.useStream);
      }

      if (response.redirected || !response.ok) {
        if (response.redirected) {
          await response.body?.cancel().catch(() => {});
          throw new LoomError("REDIRECT_REJECTED", "Model endpoint attempted an HTTP redirect");
        }
        let errSnippet = "";
        if (consumedErrorText !== null) {
          errSnippet = consumedErrorText;
        } else if (response.status === 400 || response.status === 413 || response.status === 422) {
          errSnippet = await readBoundedErrorText(response);
        } else {
          await response.body?.cancel().catch(() => {});
        }
        signal?.throwIfAborted();
        if (response.status === 413 || isContextOverflowError(errSnippet)) {
          throw new LoomError("CONTEXT_OVERFLOW", "Input exceeds the selected model context window");
        }
        throw new LoomError("HTTP_ERROR", `Model request failed with HTTP ${response.status}`, {
          details: { status: response.status },
        });
      }

      let data = await readReplyPayload(
        response,
        signal,
        config.protocol,
        config.model,
        maxReplyBytes,
        idleMs
      );
      signal?.throwIfAborted();
      let { result, charge, refusal } = parseProviderReply(
        config.protocol,
        config.model,
        data,
        config.modelPolicyHook
      );

      const finalize = (res: ModelResponse, ch: ReportedCharge | null, ref?: string): ModelResponse => {
        options.onUsage?.(res, ch);
        if (
          request.outputContract &&
          ref &&
          matchesReportedModel(config.model, res.reported, config.modelPolicyHook)
        ) {
          throw new ModelRefusalError(ref, {
            model: res.reported || config.model,
            contractId: request.outputContract.id,
          });
        }
        return res;
      };

      const firstChoice = (
        data as { choices?: Array<{ finish_reason?: string; message?: { content?: string } }> }
      )?.choices?.[0];
      const rawFirstContent =
        typeof firstChoice?.message?.content === "string" ? firstChoice.message.content : "";
      const hitImplicitCap =
        unlockTruncatedOutput &&
        config.protocol === "openai-compatible" &&
        activePayload.max_tokens === undefined &&
        activePayload.max_completion_tokens === undefined &&
        firstChoice?.finish_reason === "length" &&
        (result.outputTokens !== undefined
          ? result.outputTokens >= 512 && result.outputTokens <= 16384
          : rawFirstContent.length >= 1024);

      if (hitImplicitCap) {
        options.onUsage?.(result, charge);
        let targetMax = OPENAI_REACTIVE_UNLOCK_MAX_TOKENS;
        const expectedField: "max_tokens" | "max_completion_tokens" = usesMaxCompletionTokens(config.model)
          ? "max_completion_tokens"
          : "max_tokens";
        let field: "max_tokens" | "max_completion_tokens" = expectedField;
        let unlockPayload: Record<string, unknown> = { ...activePayload, [field]: targetMax };
        let unlockRes = await dispatch(unlockPayload, state.useStream);
        if (!unlockRes.redirected && (unlockRes.status === 400 || unlockRes.status === 422)) {
          const unlockErr = await readBoundedErrorText(unlockRes);
          signal?.throwIfAborted();
          const parsedCap = parseMaxTokensLimitFromError(unlockErr, targetMax);
          if (parsedCap !== null && parsedCap > (result.outputTokens ?? 512)) {
            targetMax = parsedCap;
            unlockPayload = { ...activePayload, [field]: targetMax };
            unlockRes = await dispatch(unlockPayload, state.useStream);
          } else if (
            field === "max_completion_tokens" &&
            /\bmax_completion_tokens\b/i.test(unlockErr) &&
            !isContextOverflowError(unlockErr)
          ) {
            field = "max_tokens";
            unlockPayload = { ...activePayload, max_tokens: targetMax };
            unlockRes = await dispatch(unlockPayload, state.useStream);
          }
        }
        if (!unlockRes.redirected && unlockRes.ok) {
          if (field === expectedField) setLearnedMaxOutputTokens(capKey, targetMax);
          data = await readReplyPayload(
            unlockRes,
            signal,
            config.protocol,
            config.model,
            maxReplyBytes,
            idleMs
          );
          signal?.throwIfAborted();
          ({ result, charge, refusal } = parseProviderReply(
            config.protocol,
            config.model,
            data,
            config.modelPolicyHook
          ));
          return finalize(result, charge, refusal);
        }
        await unlockRes.body?.cancel().catch(() => {});
        return result;
      }

      return finalize(result, charge, refusal);
    },
  };
}
