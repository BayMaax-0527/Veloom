import { z } from "zod";
import { hash } from "../core/Contracts.js";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";

const OFFSET_ISO_RE = /(?:Z|[+-]\d{2}:\d{2})$/i;

function parseOffsetTimestamp(raw: string): number | null {
  const trimmed = raw.trim();
  if (!OFFSET_ISO_RE.test(trimmed)) return null;
  const date = /^(\d{4})-(\d{2})-(\d{2})T/i.exec(trimmed);
  if (!date) return null;
  const localDay = new Date(trimmed.slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(localDay.getTime()) || localDay.toISOString().slice(0, 10) !== trimmed.slice(0, 10))
    return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

const isoOffsetString = z
  .string()
  .trim()
  .min(10)
  .max(64)
  .refine((val) => parseOffsetTimestamp(val) !== null, "时间必须为带时区偏移的有效 ISO 8601 字符串");

const eventsTimeSchema = z
  .strictObject({
    mode: z.literal("events"),
    from: isoOffsetString,
    until: isoOffsetString,
  })
  .refine(
    (t) => (parseOffsetTimestamp(t.from) ?? 0) < (parseOffsetTimestamp(t.until) ?? 0),
    "事件时间窗的开始时间必须早于结束时间"
  );

const effectiveTimeSchema = z.strictObject({
  mode: z.literal("effective"),
  at: isoOffsetString,
});

const asKnownTimeSchema = z.strictObject({
  mode: z.literal("asKnown"),
  at: isoOffsetString,
  knownAt: isoOffsetString,
});

export const structuredLoomQuerySchema = z
  .strictObject({
    v: z.literal(1),
    text: z.string().trim().max(256).optional(),
    terms: z.array(z.string().trim().min(1).max(32)).max(5).optional(),
    time: z.discriminatedUnion("mode", [eventsTimeSchema, effectiveTimeSchema, asKnownTimeSchema]).optional(),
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
    "结构化查询至少需要提供 text、terms、time 或 overview"
  );

export type StructuredTimeFilter =
  | { mode: "events"; from: number; until: number }
  | { mode: "effective"; at: number }
  | { mode: "asKnown"; at: number; knownAt: number };

export interface ParsedLoomQuery {
  structured: boolean;
  overviewOnly: boolean;
  topic?: string;
  text: string;
  terms: string[];
  time?: StructuredTimeFilter;
  detail: "brief" | "overview";
  includeRelated: boolean;
}

export type ParseLoomQueryResult = { ok: true; parsed: ParsedLoomQuery } | { ok: false; error: string };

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
    // Malformed JSON object starting with '{"' or mentioning structured query keys should be rejected explicitly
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

export function parseLoomSearchQuery(rawQuery: string, maxLength = 500): ParseLoomQueryResult {
  if (typeof rawQuery !== "string" || rawQuery.includes("\u0000")) {
    return { ok: false, error: "查询字符串无效" };
  }
  if (rawQuery.length > maxLength) {
    return { ok: false, error: `查询长度超出 ${maxLength} 字符上限` };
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
    return { ok: false, error: "结构化查询 JSON 格式无效，请检查语法后重试" };
  }

  const validated = structuredLoomQuerySchema.safeParse(rawObj);
  if (!validated.success) {
    const detail = validated.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join(".") || "query"}: ${issue.message}`)
      .join("；");
    return { ok: false, error: `结构化查询参数无效（未执行宽松回退）：${detail}` };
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

export interface TurnSearchCacheKeyInput {
  query: string;
  domain: LiteDomain;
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
 * authorization scopes (`external`, `domain`, `projectId`, `sourceIds`) or after
 * any database mutation. Only serves smaller limits as prefixes when the cached
 * result was NOT truncated.
 */
export class LoomTurnSearchCache<T extends { hits: unknown[]; truncated?: boolean }> {
  private readonly store = new Map<string, CacheEntry<T>>();

  private keyFor(input: TurnSearchCacheKeyInput): string {
    return hash(
      "turn-search-v1",
      input.query.trim(),
      input.domain,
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
