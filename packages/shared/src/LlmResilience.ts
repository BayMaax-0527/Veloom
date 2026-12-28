import type { z } from "zod";
import {
  globalLlmConcurrencyLimiter,
  type LlmRequestPriority,
  type OriginConcurrencyLimiter,
} from "./LlmConcurrency.js";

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
      /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EPIPE|UND_ERR_|GOAWAY|ERR_HTTP2_SERVER_REFUSED_STREAM|fetch failed|network error|socket hang up|other side closed)\b/i.test(
        msg
      ) ||
      /net::ERR_(?:HTTP2_PROTOCOL_ERROR|NETWORK_CHANGED|CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_ABORTED|TIMED_OUT|INTERNET_DISCONNECTED|PROXY_CONNECTION_FAILED)/i.test(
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
    if (Number.isFinite(ms) && ms >= 0) {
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
  const clampedJitter = Math.max(0, Math.min(1, jitterRatio));
  const fromHeader = parseRetryAfterMs(retryAfterHeader, nowMs);
  if (fromHeader !== null) {
    const headerJitter = Math.round(fromHeader * 0.2 * clampedJitter);
    return Math.max(MIN_RETRY_DELAY_MS, Math.min(MAX_RETRY_DELAY_MS, fromHeader + headerJitter));
  }
  const base = Math.min(12_000, 1000 * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.round(base * 0.25 * clampedJitter);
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

export type CircuitBreakerStatus = "closed" | "open" | "half_open";

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  now?: () => number;
  maxBuckets?: number;
}

export interface CircuitStateSnapshot {
  endpoint: string;
  status: CircuitBreakerStatus;
  consecutiveFailures: number;
  retryAfterMs: number;
}

interface EndpointBucket {
  consecutiveFailures: number;
  openedAt: number | null;
  halfOpenInFlight: boolean;
}

export class CircuitOpenError extends Error {
  readonly endpoint: string;
  readonly retryAfterMs: number;

  constructor(endpoint: string, retryAfterMs: number) {
    const sec = Math.max(1, Math.ceil(retryAfterMs / 1000));
    super(`上游端点（${endpoint}）连续失败触发熔断保护，请 ${sec} 秒后重试`);
    this.name = "CircuitOpenError";
    this.endpoint = endpoint;
    this.retryAfterMs = retryAfterMs;
  }
}

export function normalizeEndpointKey(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return rawUrl.trim().toLowerCase().slice(0, 128) || "unknown";
  }
}

export const DEFAULT_MAX_CIRCUIT_BREAKER_BUCKETS = 256;

/**
 * Bounded Set subclass with O(1) LRU eviction on `add`.
 * Drop-in compatible with `Set<T>` and safe during iteration (`has` does not mutate order).
 */
export class BoundedLruSet<T> extends Set<T> {
  readonly maxEntries: number;

  constructor(maxEntries: number, entries?: Iterable<T> | null) {
    super();
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
    if (entries) {
      for (const item of entries) this.add(item);
    }
  }

  override add(value: T): this {
    if (super.has(value)) super.delete(value);
    super.add(value);
    while (this.size > this.maxEntries) {
      const oldest = this.values().next();
      if (oldest.done) break;
      super.delete(oldest.value);
    }
    return this;
  }
}

/**
 * Bounded Map subclass with O(1) LRU eviction on `set`.
 * Drop-in compatible with `Map<K, V>` and safe during iteration (`get` does not mutate order).
 */
export class BoundedLruMap<K, V> extends Map<K, V> {
  readonly maxEntries: number;

  constructor(maxEntries: number, entries?: readonly (readonly [K, V])[] | null) {
    super();
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
    if (entries) {
      for (const [k, v] of entries) this.set(k, v);
    }
  }

  override set(key: K, value: V): this {
    if (super.has(key)) super.delete(key);
    super.set(key, value);
    while (this.size > this.maxEntries) {
      const oldest = this.keys().next();
      if (oldest.done) break;
      super.delete(oldest.value);
    }
    return this;
  }
}

export class EndpointCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly maxBuckets: number;
  private readonly buckets = new Map<string, EndpointBucket>();

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 5);
    this.cooldownMs = Math.max(100, options.cooldownMs ?? 30_000);
    this.now = options.now ?? (() => Date.now());
    this.maxBuckets = Math.max(1, Math.trunc(options.maxBuckets ?? DEFAULT_MAX_CIRCUIT_BREAKER_BUCKETS));
  }

  get bucketCount(): number {
    return this.buckets.size;
  }

  private evictIfNeeded(): void {
    if (this.buckets.size < this.maxBuckets) return;
    const nowMs = this.now();
    // Prefer evicting closed or cooldown-expired idle buckets before touching active open circuits.
    for (const [key, bucket] of this.buckets) {
      const closedOrExpired =
        bucket.openedAt === null || (!bucket.halfOpenInFlight && nowMs - bucket.openedAt >= this.cooldownMs);
      if (closedOrExpired) {
        this.buckets.delete(key);
        if (this.buckets.size < this.maxBuckets) return;
      }
    }
    while (this.buckets.size >= this.maxBuckets) {
      const oldest = this.buckets.keys().next();
      if (oldest.done) break;
      this.buckets.delete(oldest.value);
    }
  }

  private getBucket(endpoint: string): EndpointBucket {
    let bucket = this.buckets.get(endpoint);
    if (bucket) {
      this.buckets.delete(endpoint);
      this.buckets.set(endpoint, bucket);
      return bucket;
    }
    this.evictIfNeeded();
    bucket = { consecutiveFailures: 0, openedAt: null, halfOpenInFlight: false };
    this.buckets.set(endpoint, bucket);
    return bucket;
  }

  private formatBucketKey(rawUrlOrKey: string, modelId?: string | null): string {
    const origin = normalizeEndpointKey(rawUrlOrKey);
    const cleanModel = modelId?.trim().toLowerCase();
    return cleanModel ? `${origin}::${cleanModel}` : origin;
  }

  getState(rawUrlOrKey: string, modelId?: string | null): CircuitStateSnapshot {
    const endpoint = this.formatBucketKey(rawUrlOrKey, modelId);
    const bucket = this.buckets.get(endpoint);
    if (!bucket || bucket.openedAt === null) {
      return {
        endpoint,
        status: "closed",
        consecutiveFailures: bucket?.consecutiveFailures ?? 0,
        retryAfterMs: 0,
      };
    }
    const elapsed = this.now() - bucket.openedAt;
    if (elapsed >= this.cooldownMs) {
      return {
        endpoint,
        status: "half_open",
        consecutiveFailures: bucket.consecutiveFailures,
        retryAfterMs: 0,
      };
    }
    return {
      endpoint,
      status: "open",
      consecutiveFailures: bucket.consecutiveFailures,
      retryAfterMs: Math.max(0, this.cooldownMs - elapsed),
    };
  }

  beforeRequest(rawUrlOrKey: string, modelId?: string | null): void {
    const endpoint = this.formatBucketKey(rawUrlOrKey, modelId);
    const bucket = this.buckets.get(endpoint);
    if (!bucket || bucket.openedAt === null) return;

    this.buckets.delete(endpoint);
    this.buckets.set(endpoint, bucket);

    const elapsed = this.now() - bucket.openedAt;
    if (elapsed < this.cooldownMs) {
      throw new CircuitOpenError(endpoint, this.cooldownMs - elapsed);
    }
    if (bucket.halfOpenInFlight) {
      throw new CircuitOpenError(endpoint, Math.min(1000, this.cooldownMs));
    }
    bucket.halfOpenInFlight = true;
  }

  recordSuccess(rawUrlOrKey: string, modelId?: string | null): void {
    const endpoint = this.formatBucketKey(rawUrlOrKey, modelId);
    this.buckets.delete(endpoint);
  }

  recordFailure(rawUrlOrKey: string, modelId?: string | null): void {
    const endpoint = this.formatBucketKey(rawUrlOrKey, modelId);
    const bucket = this.getBucket(endpoint);
    bucket.halfOpenInFlight = false;
    bucket.consecutiveFailures += 1;
    if (bucket.consecutiveFailures >= this.failureThreshold || bucket.openedAt !== null) {
      bucket.openedAt = this.now();
    }
  }

  releaseHalfOpenProbe(rawUrlOrKey: string, modelId?: string | null): void {
    const endpoint = this.formatBucketKey(rawUrlOrKey, modelId);
    const bucket = this.buckets.get(endpoint);
    if (!bucket) return;
    bucket.halfOpenInFlight = false;
  }

  reset(rawUrlOrKey?: string): void {
    if (rawUrlOrKey === undefined) {
      this.buckets.clear();
      return;
    }
    const base = normalizeEndpointKey(rawUrlOrKey);
    this.buckets.delete(base);
    const prefix = `${base}::`;
    for (const key of Array.from(this.buckets.keys())) {
      if (key.startsWith(prefix)) this.buckets.delete(key);
    }
  }
}

export interface ResilientFetchOptions extends FetchWithRetryParams {
  breaker?: EndpointCircuitBreaker;
  modelId?: string | null;
  priority?: LlmRequestPriority;
  limiter?: OriginConcurrencyLimiter;
}

// A fetch resolves when headers arrive. Keep the lease for an SSE stream
// until EOF, cancellation or a read failure. Retry sleeps hold no leases.
async function fetchAttempt(
  options: ResilientFetchOptions,
  url: Parameters<typeof fetch>[0],
  init?: RequestInit
): Promise<Response> {
  const limiter = options.limiter ?? globalLlmConcurrencyLimiter;
  const signal = options.signal ?? init?.signal ?? undefined;
  const release = await limiter.acquire(options.url, options.priority, signal);
  let streaming = false;
  try {
    signal?.throwIfAborted();
    const res = await options.fetchImpl(url, init);
    if (
      !res.ok ||
      res.redirected ||
      !res.body ||
      !res.headers?.get?.("content-type")?.toLowerCase().includes("text/event-stream")
    )
      return res;
    const reader = res.body.getReader();
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      release();
    };
    const abort = () => {
      void reader.cancel(signal?.reason).catch(() => {});
      finish();
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            finish();
          } else controller.enqueue(value);
        } catch (error) {
          controller.error(error);
          finish();
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          finish();
        }
      },
    });
    const response = new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    signal?.addEventListener("abort", abort, { once: true });
    // The last upstream chunk may already be buffered by the wrapper.
    // Release at upstream EOF/error even if the client pauses before its next read.
    void reader.closed.then(finish, finish);
    if (signal?.aborted) abort();
    streaming = true;
    return response;
  } finally {
    if (!streaming) release();
  }
}

export async function fetchWithResilience(options: ResilientFetchOptions): Promise<Response> {
  const { breaker, modelId } = options;
  breaker?.beforeRequest(options.url, modelId);
  try {
    const response = await fetchWithRetry({
      ...options,
      fetchImpl: (url, init) => fetchAttempt(options, url, init),
    });
    if (isRetryableHttpStatus(response.status)) breaker?.recordFailure(options.url, modelId);
    else breaker?.recordSuccess(options.url, modelId);
    return response;
  } catch (error) {
    if (!options.signal?.aborted && isRetryableFetchError(error, options.signal))
      breaker?.recordFailure(options.url, modelId);
    else breaker?.releaseHalfOpenProbe(options.url, modelId);
    throw error;
  }
}

function sliceBalancedJsonContainer(input: string): string | null {
  const start = input.search(/[[{]/);
  if (start < 0) return null;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = start; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? "}" : "]");
    } else if (ch === "}" || ch === "]") {
      const expected = stack.pop();
      if (ch !== expected) return null;
      if (stack.length === 0) return input.slice(start, i + 1);
    }
  }
  return null;
}

function stripTrailingCommasOutsideStrings(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j]!)) j += 1;
      if (input[j] === "}" || input[j] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export type StructuredJsonResult<T> =
  { ok: true; value: T; repaired: boolean } | { ok: false; error: string };

export function extractStructuredJson<T = unknown>(
  rawText: string,
  options?: { schema?: z.ZodType<T> }
): StructuredJsonResult<T> {
  const cleaned = rawText.replace(/^\uFEFF/, "").trim();
  if (!cleaned) return { ok: false, error: "模型输出为空，无法解析 JSON" };

  const candidates: Array<{ text: string; repaired: boolean }> = [{ text: cleaned, repaired: false }];

  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    candidates.push({ text: fenced[1].trim(), repaired: true });
  }
  const balanced = sliceBalancedJsonContainer(cleaned);
  if (balanced && balanced !== cleaned) {
    candidates.push({ text: balanced, repaired: true });
  }

  let lastError = "JSON 格式无效";
  for (const cand of candidates) {
    const variants: Array<{ text: string; repaired: boolean }> = [
      cand,
      { text: stripTrailingCommasOutsideStrings(cand.text), repaired: true },
    ];
    for (const variant of variants) {
      try {
        const parsed: unknown = JSON.parse(variant.text);
        if (options?.schema) {
          const checked = options.schema.safeParse(parsed);
          if (!checked.success) {
            lastError = checked.error.issues[0]?.message ?? "JSON 字段不符合 Schema 约束";
            continue;
          }
          return { ok: true, value: checked.data, repaired: variant.repaired };
        }
        return { ok: true, value: parsed as T, repaired: variant.repaired };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  return { ok: false, error: lastError };
}
