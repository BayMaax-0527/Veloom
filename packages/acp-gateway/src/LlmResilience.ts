import type { z } from "zod";
import {
  fetchWithRetry,
  isRetryableFetchError,
  isRetryableHttpStatus,
  type FetchWithRetryParams,
} from "./ApiClientRetry.js";

export type CircuitBreakerStatus = "closed" | "open" | "half_open";

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  now?: () => number;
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

/**
 * Per-endpoint circuit breaker preventing cascading stalls against degraded or
 * rate-limited LLM gateways while allowing bounded half-open recovery probes.
 */
export class EndpointCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, EndpointBucket>();

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 5);
    this.cooldownMs = Math.max(100, options.cooldownMs ?? 30_000);
    this.now = options.now ?? (() => Date.now());
  }

  private getBucket(endpoint: string): EndpointBucket {
    let bucket = this.buckets.get(endpoint);
    if (!bucket) {
      bucket = { consecutiveFailures: 0, openedAt: null, halfOpenInFlight: false };
      this.buckets.set(endpoint, bucket);
    }
    return bucket;
  }

  getState(rawUrlOrKey: string): CircuitStateSnapshot {
    const endpoint = normalizeEndpointKey(rawUrlOrKey);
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

  beforeRequest(rawUrlOrKey: string): void {
    const endpoint = normalizeEndpointKey(rawUrlOrKey);
    const bucket = this.getBucket(endpoint);
    if (bucket.openedAt === null) return;

    const elapsed = this.now() - bucket.openedAt;
    if (elapsed < this.cooldownMs) {
      throw new CircuitOpenError(endpoint, this.cooldownMs - elapsed);
    }
    if (bucket.halfOpenInFlight) {
      throw new CircuitOpenError(endpoint, Math.min(1000, this.cooldownMs));
    }
    bucket.halfOpenInFlight = true;
  }

  recordSuccess(rawUrlOrKey: string): void {
    const endpoint = normalizeEndpointKey(rawUrlOrKey);
    const bucket = this.buckets.get(endpoint);
    if (!bucket) return;
    bucket.consecutiveFailures = 0;
    bucket.openedAt = null;
    bucket.halfOpenInFlight = false;
  }

  recordFailure(rawUrlOrKey: string): void {
    const endpoint = normalizeEndpointKey(rawUrlOrKey);
    const bucket = this.getBucket(endpoint);
    bucket.halfOpenInFlight = false;
    bucket.consecutiveFailures += 1;
    if (bucket.consecutiveFailures >= this.failureThreshold || bucket.openedAt !== null) {
      bucket.openedAt = this.now();
    }
  }

  reset(rawUrlOrKey?: string): void {
    if (rawUrlOrKey === undefined) {
      this.buckets.clear();
      return;
    }
    this.buckets.delete(normalizeEndpointKey(rawUrlOrKey));
  }
}

export interface ResilientFetchOptions extends FetchWithRetryParams {
  breaker?: EndpointCircuitBreaker;
}

/**
 * Composes EndpointCircuitBreaker + bounded retry/backoff (fetchWithRetry)
 * into a single resilient LLM HTTP pipeline.
 */
export async function fetchWithResilience(options: ResilientFetchOptions): Promise<Response> {
  const { breaker } = options;
  breaker?.beforeRequest(options.url);
  try {
    const response = await fetchWithRetry(options);
    if (isRetryableHttpStatus(response.status)) {
      breaker?.recordFailure(options.url);
    } else {
      breaker?.recordSuccess(options.url);
    }
    return response;
  } catch (error) {
    if (!options.signal?.aborted && isRetryableFetchError(error, options.signal)) {
      breaker?.recordFailure(options.url);
    } else if (breaker) {
      // Release half-open probe lock on non-upstream errors (e.g. local AbortError)
      const state = breaker.getState(options.url);
      if (state.status === "half_open") breaker.reset(options.url);
    }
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

/**
 * Deterministic structured JSON extractor & light repair middleware for LLM
 * outputs: strips BOM/markdown fences, extracts balanced top-level objects/arrays
 * from conversational wrappers, removes trailing commas outside strings, and
 * validates against an optional Zod schema.
 */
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
