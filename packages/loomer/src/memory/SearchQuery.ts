import { z } from "zod";
import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { hash } from "../ldce/Primitives.js";
import { filterHighSignalTerms, type StopwordLocale } from "../privacy/Stopwords.js";
import { type Namespace, normalizeNamespace } from "../storage/MemoryPrimitives.js";

const OFFSET_ISO_RE = /(?:Z|[+-]\d{2}:\d{2})$/i;

function parseOffsetTimestamp(raw: string): number | null {
  const trimmed = raw.trim();
  if (!OFFSET_ISO_RE.test(trimmed)) return null;
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})T/i.exec(trimmed);
  if (!dateMatch) return null;
  const localDay = new Date(`${trimmed.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(localDay.getTime()) || localDay.toISOString().slice(0, 10) !== trimmed.slice(0, 10)) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function buildStructuredMemoryQuerySchema(locale: LocaleCode) {
  const zh = locale === "zh-CN";
  const isoOffset = z
    .string()
    .trim()
    .min(10)
    .max(64)
    .refine(
      (val) => parseOffsetTimestamp(val) !== null,
      zh
        ? "时刻必须是含时区偏移的有效 ISO-8601 字符串"
        : "Timestamp must be a valid ISO-8601 datetime with timezone offset"
    );

  const eventsSchema = z
    .strictObject({
      mode: z.literal("events"),
      from: isoOffset,
      until: isoOffset,
    })
    .refine(
      (t) => (parseOffsetTimestamp(t.from) ?? 0) < (parseOffsetTimestamp(t.until) ?? 0),
      zh ? "事件时间窗起点必须早于终点" : "Event window 'from' timestamp must precede 'until'"
    );

  const effectiveSchema = z.strictObject({
    mode: z.literal("effective"),
    at: isoOffset,
  });

  const asKnownSchema = z.strictObject({
    mode: z.literal("asKnown"),
    at: isoOffset,
    knownAt: isoOffset,
  });

  return z
    .strictObject({
      v: z.literal(1),
      text: z.string().trim().max(256).optional(),
      terms: z.array(z.string().trim().min(1).max(32)).max(5).optional(),
      time: z.discriminatedUnion("mode", [eventsSchema, effectiveSchema, asKnownSchema]).optional(),
      detail: z.enum(["brief", "overview"]).optional(),
      overview: z.boolean().optional(),
      topic: z.string().trim().max(128).optional(),
      related: z.boolean().optional(),
    })
    .refine(
      (q) =>
        Boolean(q.text && q.text.length > 0) ||
        Boolean(q.terms && q.terms.length > 0) ||
        Boolean(q.time) ||
        q.overview === true,
      zh
        ? "结构化查询至少需包含 text、terms、time 或 overview 之一"
        : "Structured query must specify at least one of text, terms, time, or overview"
    );
}

export const structuredMemoryQuerySchema = buildStructuredMemoryQuerySchema(DEFAULT_LOCALE);
const STRUCTURED_QUERY_SCHEMAS: Record<LocaleCode, typeof structuredMemoryQuerySchema> = {
  en: structuredMemoryQuerySchema,
  "zh-CN": buildStructuredMemoryQuerySchema("zh-CN"),
};

export type StructuredTimeFilter =
  | { mode: "events"; from: number; until: number }
  | { mode: "effective"; at: number }
  | { mode: "asKnown"; at: number; knownAt: number };

export interface ParsedMemoryQuery {
  structured: boolean;
  overviewOnly: boolean;
  topic?: string;
  text: string;
  terms: string[];
  time?: StructuredTimeFilter;
  detail: "brief" | "overview";
  includeRelated: boolean;
}

export type ParseMemoryQueryResult = { ok: true; parsed: ParsedMemoryQuery } | { ok: false; error: string };

export interface ParseMemoryQueryOptions {
  maxLength?: number;
  locale?: LocaleCode;
}

const LEGACY_CONTROL_KEYS = new Set(["calendarFrom", "calendarUntil", "productSearch", "card", "original"]);

export function isStructuredSearchPayload(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const obj = JSON.parse(trimmed);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    const keys = Object.keys(obj);
    if (keys.length === 0) return true;
    // Only treat as legacy control syntax when "v" is absent AND every key is a known legacy control key.
    if (!("v" in obj) && keys.every((k) => LEGACY_CONTROL_KEYS.has(k))) return false;
    return true;
  } catch {
    return (
      /^\{\s*"/.test(trimmed) ||
      trimmed.includes('"v"') ||
      trimmed.includes('"text"') ||
      trimmed.includes('"terms"') ||
      trimmed.includes('"time"') ||
      trimmed.includes('"overview"') ||
      trimmed.includes('"topic"') ||
      trimmed.includes('"detail"') ||
      trimmed.includes('"related"')
    );
  }
}

export function parseMemorySearchQuery(
  rawQuery: string,
  optionsOrMaxLength?: number | ParseMemoryQueryOptions
): ParseMemoryQueryResult {
  const maxLength =
    typeof optionsOrMaxLength === "number" ? optionsOrMaxLength : (optionsOrMaxLength?.maxLength ?? 500);
  const locale: LocaleCode =
    typeof optionsOrMaxLength === "object" && optionsOrMaxLength?.locale
      ? optionsOrMaxLength.locale
      : DEFAULT_LOCALE;
  const zh = locale === "zh-CN";

  if (typeof rawQuery !== "string" || rawQuery.includes("\u0000")) {
    return { ok: false, error: zh ? "查询字符串无效" : "Invalid query string" };
  }
  if (rawQuery.length > maxLength) {
    return {
      ok: false,
      error: zh
        ? `查询长度超出 ${maxLength} 字符上限`
        : `Query exceeds maximum length of ${maxLength} characters`,
    };
  }
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return {
      ok: true,
      parsed: {
        structured: false,
        overviewOnly: false,
        text: "",
        terms: [],
        detail: "brief",
        includeRelated: false,
      },
    };
  }

  if (!isStructuredSearchPayload(trimmed)) {
    return {
      ok: true,
      parsed: {
        structured: false,
        overviewOnly: false,
        text: trimmed.slice(0, 256),
        terms: [],
        detail: "brief",
        includeRelated: false,
      },
    };
  }

  let rawObj: unknown;
  try {
    rawObj = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      error: zh
        ? "结构化查询 JSON 格式无效，请检查语法后重试"
        : "Malformed structured query JSON; verify syntax and retry",
    };
  }

  const validated = STRUCTURED_QUERY_SCHEMAS[locale].safeParse(rawObj);
  if (!validated.success) {
    const detail = validated.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join(".") || "query"}: ${issue.message}`)
      .join(zh ? "；" : "; ");
    return {
      ok: false,
      error: zh
        ? `结构化查询参数无效（未执行宽松回退）：${detail}`
        : `Invalid structured query parameters (strict mode, no loose fallback): ${detail}`,
    };
  }

  const data = validated.data;
  const dedupedTerms: string[] = [];
  const seenLower = new Set<string>();
  const primaryLower = (data.text ?? "").toLowerCase();
  if (primaryLower) seenLower.add(primaryLower);
  for (const term of data.terms ?? []) {
    const low = term.toLowerCase();
    if (!low || seenLower.has(low)) continue;
    seenLower.add(low);
    dedupedTerms.push(term);
  }

  let time: StructuredTimeFilter | undefined;
  if (data.time) {
    if (data.time.mode === "events") {
      time = {
        mode: "events",
        from: parseOffsetTimestamp(data.time.from)!,
        until: parseOffsetTimestamp(data.time.until)!,
      };
    } else if (data.time.mode === "effective") {
      time = {
        mode: "effective",
        at: parseOffsetTimestamp(data.time.at)!,
      };
    } else {
      time = {
        mode: "asKnown",
        at: parseOffsetTimestamp(data.time.at)!,
        knownAt: parseOffsetTimestamp(data.time.knownAt)!,
      };
    }
  }

  const overviewOnly = data.overview === true && !data.text && dedupedTerms.length === 0 && !time;
  return {
    ok: true,
    parsed: {
      structured: true,
      overviewOnly,
      topic: data.topic,
      text: data.text ?? "",
      terms: dedupedTerms,
      time,
      detail: data.detail ?? (data.overview ? "overview" : "brief"),
      includeRelated: data.related !== false,
    },
  };
}

const wordSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });

/**
 * Extract high-signal multilingual search keywords from a free-text phrase,
 * filtering out English and Chinese conversational/function stopwords via `@loomer/core/privacy`.
 */
export function extractHighSignalQueryTerms(
  phrase: string,
  options?: { maxTerms?: number; locales?: readonly StopwordLocale[]; includeFullPhrase?: boolean }
): string[] {
  const clean = phrase.trim().slice(0, 256);
  if (!clean) return [];
  const maxTerms = options?.maxTerms ?? 10;
  const includeFullPhrase = options?.includeFullPhrase ?? true;

  const rawSegments: string[] = [];
  if ([...clean].length >= 4) {
    for (const { segment, isWordLike } of wordSegmenter.segment(clean)) {
      if (isWordLike && [...segment].length >= 2) {
        rawSegments.push(segment);
      }
      if (rawSegments.length >= 32) break;
    }
  }

  const filtered = filterHighSignalTerms(rawSegments, {
    locales: options?.locales,
    minLength: 2,
    maxLength: 64,
    maxTerms,
  });

  if (!includeFullPhrase) return filtered.slice(0, maxTerms);

  const out: string[] = [clean];
  const seen = new Set<string>([clean.toLowerCase()]);
  for (const term of filtered) {
    if (out.length >= maxTerms) break;
    const low = term.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(term);
  }
  return out;
}

export interface TurnSearchCacheKeyInput {
  query: string;
  domain: Namespace;
  namespace?: Namespace;
  external: boolean;
  projectId?: string;
  sourceIds?: readonly string[];
  at?: number;
  knownAt?: number;
  history?: boolean;
  dataVersion: string;
}

interface CacheEntry<T> {
  limit: number;
  truncated: boolean;
  value: T;
}

/**
 * Ephemeral single-turn search cache. Never shares results across different
 * authorization scopes (`external`, `domain`/`namespace`, `projectId`, `sourceIds`)
 * or after any database mutation. Only serves smaller limits as prefixes when the cached
 * result was NOT truncated.
 */
export class TurnSearchCache<T extends { hits: unknown[]; truncated?: boolean }> {
  private readonly store = new Map<string, CacheEntry<T>>();

  private keyFor(input: TurnSearchCacheKeyInput): string {
    const ns = normalizeNamespace(input.namespace ?? input.domain);
    return hash(
      "turn-search-v1",
      input.query.trim(),
      ns,
      input.external,
      input.projectId ?? null,
      input.sourceIds ? [...input.sourceIds].sort() : null,
      input.at ?? null,
      input.knownAt ?? null,
      Boolean(input.history),
      input.dataVersion
    );
  }

  get(input: TurnSearchCacheKeyInput, requestedLimit: number): T | undefined {
    const entry = this.store.get(this.keyFor(input));
    if (!entry) return undefined;
    if (entry.limit === requestedLimit) return entry.value;
    if (entry.limit > requestedLimit && !entry.truncated) {
      return {
        ...entry.value,
        hits: entry.value.hits.slice(0, requestedLimit),
      };
    }
    return undefined;
  }

  set(input: TurnSearchCacheKeyInput, limit: number, value: T): void {
    const k = this.keyFor(input);
    const existing = this.store.get(k);
    if (!existing || limit >= existing.limit) {
      this.store.set(k, {
        limit,
        truncated: Boolean(value.truncated),
        value,
      });
    }
  }

  clear(): void {
    this.store.clear();
  }
}
