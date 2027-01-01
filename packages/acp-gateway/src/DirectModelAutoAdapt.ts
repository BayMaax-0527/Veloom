import { registerDiscoveredModelMeta } from "@veloom/shared/ModelRegistry.js";

export type EndpointCompatFlag =
  "noStreamOptions" | "noReasoningEffort" | "noMaxCompletionTokens" | "noTools";

interface CachedCompatEntry {
  flags: Set<EndpointCompatFlag>;
  updatedAt: number;
}

const MAX_COMPAT_ENTRIES = 256;
const COMPAT_TTL_MS = 30 * 60 * 1000;

export class EndpointModelCompatCache {
  private readonly entries = new Map<string, CachedCompatEntry>();

  private buildKey(baseUrl: string, modelId: string): string {
    return `${baseUrl.trim().replace(/\/+$/, "").toLowerCase()}::${modelId.trim().toLowerCase()}`;
  }

  has(baseUrl: string, modelId: string, flag: EndpointCompatFlag, now = Date.now()): boolean {
    const key = this.buildKey(baseUrl, modelId);
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (now - entry.updatedAt > COMPAT_TTL_MS) {
      this.entries.delete(key);
      return false;
    }
    return entry.flags.has(flag);
  }

  add(baseUrl: string, modelId: string, flag: EndpointCompatFlag, now = Date.now()): void {
    const key = this.buildKey(baseUrl, modelId);
    let entry = this.entries.get(key);
    if (!entry || now - entry.updatedAt > COMPAT_TTL_MS) {
      entry = { flags: new Set(), updatedAt: now };
      if (this.entries.size >= MAX_COMPAT_ENTRIES) {
        const oldest = this.entries.keys().next();
        if (!oldest.done) this.entries.delete(oldest.value);
      }
    } else {
      entry.updatedAt = now;
      this.entries.delete(key);
    }
    entry.flags.add(flag);
    this.entries.set(key, entry);
  }

  clear(): void {
    this.entries.clear();
  }
}

export const sharedEndpointModelCompatCache = new EndpointModelCompatCache();

/**
 * Detects an unsupported optional request parameter rejected by HTTP 400/422
 * from an OpenAI-compatible gateway so the caller can strip, cache, and retry once.
 */
export function detectUnsupportedParamFromError(status: number, detail: string): EndpointCompatFlag | null {
  if (status !== 400 && status !== 422) return null;
  const text = detail.toLowerCase();
  const isParamRejection =
    /(?:unknown|unrecognized|unsupported|invalid|extra|not allowed|unexpected|forbidden)\s+(?:field|parameter|param|property|argument|input)/i.test(
      detail
    ) || /\b(?:is not supported|not supported|does not support|unexpected keyword)\b/i.test(detail);
  if (!isParamRejection) return null;

  if (text.includes("stream_options") || text.includes("include_usage")) return "noStreamOptions";
  if (text.includes("reasoning_effort")) return "noReasoningEffort";
  if (text.includes("max_completion_tokens")) return "noMaxCompletionTokens";
  if (/\b(?:tools|tool_choice|function_call)\b/.test(text)) return "noTools";
  return null;
}

/**
 * Stateful streaming splitter for OpenAI-compatible endpoints that emit raw
 * `<think>...</think>` tags inside normal `content` deltas instead of `reasoning_content`.
 */
export class InlineThinkSplitter {
  private inThink = false;
  private buffer = "";
  private decided = false;

  get isActive(): boolean {
    return this.inThink || this.buffer.length > 0;
  }

  push(chunk: string): { thought: string; text: string } {
    if (!chunk) return { thought: "", text: "" };
    if (this.decided && !this.inThink && !this.buffer && !chunk.includes("<")) {
      return { thought: "", text: chunk };
    }
    this.buffer += chunk;
    let thought = "";
    let text = "";

    while (this.buffer.length > 0) {
      if (!this.inThink) {
        const openIdx = this.buffer.indexOf("<think>");
        if (openIdx >= 0) {
          this.decided = true;
          text += this.buffer.slice(0, openIdx);
          this.buffer = this.buffer.slice(openIdx + "<think>".length);
          this.inThink = true;
          continue;
        }
        // Hold back a potential partial `<think>` prefix at the chunk boundary.
        const ltIdx = this.buffer.lastIndexOf("<");
        if (ltIdx >= 0 && "<think>".startsWith(this.buffer.slice(ltIdx))) {
          text += this.buffer.slice(0, ltIdx);
          this.buffer = this.buffer.slice(ltIdx);
          break;
        }
        this.decided = true;
        text += this.buffer;
        this.buffer = "";
        break;
      }

      const closeIdx = this.buffer.indexOf("</think>");
      if (closeIdx >= 0) {
        thought += this.buffer.slice(0, closeIdx);
        this.buffer = this.buffer.slice(closeIdx + "</think>".length);
        this.inThink = false;
        continue;
      }
      const ltIdx = this.buffer.lastIndexOf("<");
      if (ltIdx >= 0 && "</think>".startsWith(this.buffer.slice(ltIdx))) {
        thought += this.buffer.slice(0, ltIdx);
        this.buffer = this.buffer.slice(ltIdx);
        break;
      }
      thought += this.buffer;
      this.buffer = "";
      break;
    }

    return { thought, text };
  }

  flush(): { thought: string; text: string } {
    if (!this.buffer) return { thought: "", text: "" };
    const rest = this.buffer;
    this.buffer = "";
    return this.inThink ? { thought: rest, text: "" } : { thought: "", text: rest };
  }
}

export function formatFriendlyUpstreamError(providerName: string, status: number, detail: string): string {
  const safeDetail = detail.trim().slice(0, 320);
  if (status === 401) {
    return `${providerName} 鉴权失败 (401)：请检查 API Key 是否有效或已过期。${safeDetail ? `详情：${safeDetail}` : ""}`;
  }
  if (status === 402) {
    return `${providerName} 额度不足 (402)：请核对套餐余额、账单或切换备用模型。${safeDetail ? `详情：${safeDetail}` : ""}`;
  }
  if (status === 403) {
    return `${providerName} 无权访问 (403)：请检查账号权限、区域限制或 API Key 授权范围。${safeDetail ? `详情：${safeDetail}` : ""}`;
  }
  if (status === 404) {
    return `${providerName} 未找到模型或接口 (404)：请核对 Base URL 与模型 ID 是否匹配。${safeDetail ? `详情：${safeDetail}` : ""}`;
  }
  if (status === 413) {
    return `${providerName} 请求体积超限 (413)：建议执行 /compact 压缩上下文或减少大附件后重试。${safeDetail ? `详情：${safeDetail}` : ""}`;
  }
  if (status === 429) {
    return `${providerName} 触发限流 (429)：请求过于频繁或并发已满，请稍候重试或切换备用模型。${safeDetail ? `详情：${safeDetail}` : ""}`;
  }
  if (status === 502 || status === 503 || status === 504 || status === 529) {
    return `${providerName} 服务暂不可用 (${status})：上游过载或代理异常，请稍后重试或切换备用模型。${safeDetail ? `详情：${safeDetail}` : ""}`;
  }
  return `${providerName} 请求失败 (${status})：${safeDetail}`;
}

export interface DiscoveredModelMeta {
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
}

const MAX_MODEL_META_ENTRIES = 512;
export const discoveredModelMetaCache = new Map<string, DiscoveredModelMeta>();

export function recordDiscoveredModelMeta(baseUrl: string, modelId: string, meta: DiscoveredModelMeta): void {
  if (!baseUrl.trim() || !modelId.trim()) return;
  if (!meta.contextWindow && !meta.maxOutputTokens && meta.supportsVision === undefined) return;
  const key = `${baseUrl.trim().replace(/\/+$/, "").toLowerCase()}::${modelId.trim().toLowerCase()}`;
  if (discoveredModelMetaCache.size >= MAX_MODEL_META_ENTRIES && !discoveredModelMetaCache.has(key)) {
    const oldest = discoveredModelMetaCache.keys().next();
    if (!oldest.done) discoveredModelMetaCache.delete(oldest.value);
  }
  discoveredModelMetaCache.delete(key);
  discoveredModelMetaCache.set(key, meta);
  registerDiscoveredModelMeta(modelId, meta);
}

/**
 * Creates an AbortSignal that aborts ONLY if response headers fail to arrive within
 * `headerTimeoutMs`. Callers MUST invoke `clear()` immediately once `fetch()` resolves
 * so healthy long-running response streams are never killed by the header timer.
 */
export function createHeaderTimeoutSignal(
  upstreamSignal: AbortSignal | undefined,
  headerTimeoutMs: number
): { signal: AbortSignal | undefined; clear: () => void } {
  if (!(headerTimeoutMs > 0)) {
    return { signal: upstreamSignal, clear: () => {} };
  }
  const controller = new AbortController();
  let cleared = false;
  const onUpstreamAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(upstreamSignal?.reason);
    }
  };
  if (upstreamSignal) {
    if (upstreamSignal.aborted) {
      controller.abort(upstreamSignal.reason);
      return { signal: controller.signal, clear: () => {} };
    }
    upstreamSignal.addEventListener("abort", onUpstreamAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (!cleared && !controller.signal.aborted) {
      controller.abort(new DOMException("Response header timeout", "TimeoutError"));
    }
  }, headerTimeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    clear: () => {
      if (cleared) return;
      cleared = true;
      clearTimeout(timer);
    },
  };
}

export function getDiscoveredModelMeta(baseUrl: string, modelId: string): DiscoveredModelMeta | undefined {
  const key = `${baseUrl.trim().replace(/\/+$/, "").toLowerCase()}::${modelId.trim().toLowerCase()}`;
  return discoveredModelMetaCache.get(key);
}
