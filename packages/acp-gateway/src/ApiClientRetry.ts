const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

const DEFAULT_MAX_RETRIES = 3;
const MIN_RETRY_DELAY_MS = 300;
const MAX_RETRY_DELAY_MS = 20_000;

export function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status);
}

export function isRetryableFetchError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (!error) return false;
  if (error instanceof Error) {
    if (error.name === "AbortError") return false;
    const msg = `${error.name} ${error.message}`;
    if (
      /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EPIPE|UND_ERR_|fetch failed|network error|socket hang up|other side closed)\b/i.test(
        msg
      )
    ) {
      return true;
    }
    const cause = (error as { cause?: unknown }).cause;
    if (cause && cause !== error && isRetryableFetchError(cause, signal)) {
      return true;
    }
  }
  return false;
}

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.max(MIN_RETRY_DELAY_MS, Math.min(MAX_RETRY_DELAY_MS, ms));
    }
    return null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - nowMs;
    if (delta > 0) {
      return Math.max(MIN_RETRY_DELAY_MS, Math.min(MAX_RETRY_DELAY_MS, delta));
    }
  }
  return null;
}

export function computeBackoffDelayMs(
  attempt: number,
  retryAfterHeader?: string | null,
  nowMs = Date.now(),
  jitterRatio = Math.random()
): number {
  const fromHeader = parseRetryAfterMs(retryAfterHeader, nowMs);
  if (fromHeader !== null) return fromHeader;
  const base = Math.min(12_000, 1000 * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.round(base * 0.25 * Math.max(0, Math.min(1, jitterRatio)));
  return Math.max(MIN_RETRY_DELAY_MS, Math.min(MAX_RETRY_DELAY_MS, base + jitter));
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("请求已取消");
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("请求已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RetryEventInfo {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  status?: number;
  reason: string;
}

export interface FetchWithRetryParams {
  fetchImpl: typeof fetch;
  url: string;
  init: RequestInit;
  providerName: string;
  signal?: AbortSignal;
  maxRetries?: number;
  onRetry?: (info: RetryEventInfo) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Wraps a Direct API HTTP request with bounded exponential backoff & Retry-After
 * support for transient rate limits (429), upstream overload (502/503/504/529),
 * and temporary socket/network drops BEFORE stream reading starts.
 */
export async function fetchWithRetry(params: FetchWithRetryParams): Promise<Response> {
  const maxRetries = Math.max(0, Math.min(5, params.maxRetries ?? DEFAULT_MAX_RETRIES));
  const sleep = params.sleep ?? sleepWithAbort;

  for (let attempt = 0; ; attempt += 1) {
    if (params.signal?.aborted) {
      throw params.signal.reason instanceof Error ? params.signal.reason : new Error("请求已取消");
    }

    try {
      const res = await params.fetchImpl(params.url, params.init);
      if (res.ok || !isRetryableHttpStatus(res.status) || attempt >= maxRetries) {
        return res;
      }
      const retryAfter = res.headers?.get?.("retry-after") ?? null;
      // Drain body cleanly to avoid leaking keep-alive sockets before retrying
      await res.body?.cancel?.().catch(() => {});
      const nextAttempt = attempt + 1;
      const delayMs = computeBackoffDelayMs(nextAttempt, retryAfter);
      params.onRetry?.({
        attempt: nextAttempt,
        maxRetries,
        delayMs,
        status: res.status,
        reason: res.status === 429 ? "触发限流 (429)" : `上游服务繁忙 (${res.status})`,
      });
      await sleep(delayMs, params.signal);
    } catch (error) {
      if (attempt >= maxRetries || !isRetryableFetchError(error, params.signal)) {
        throw error;
      }
      const nextAttempt = attempt + 1;
      const delayMs = computeBackoffDelayMs(nextAttempt, null);
      params.onRetry?.({
        attempt: nextAttempt,
        maxRetries,
        delayMs,
        reason: "网络瞬时波动",
      });
      await sleep(delayMs, params.signal);
    }
  }
}

/**
 * Detects context-window / prompt-length overflow errors across OpenAI-compatible,
 * Anthropic, and Gemini Direct API providers so callers can auto-compact and retry.
 */
export function isContextOverflowError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  if (!text) return false;
  return (
    /\bcontext_length_exceeded\b/i.test(text) ||
    /maximum context length/i.test(text) ||
    /prompt is too long/i.test(text) ||
    /input length and max_tokens exceed/i.test(text) ||
    /exceeds the maximum number of tokens/i.test(text) ||
    /input token count.*exceed/i.test(text) ||
    /request.*too large.*token/i.test(text) ||
    /context window.*exceed/i.test(text) ||
    /too many tokens/i.test(text)
  );
}
