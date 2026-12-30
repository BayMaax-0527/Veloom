import {
  isStructuredSearchPayload,
  type ParsedMemoryQuery,
  type ParseMemoryQueryResult,
  parseMemorySearchQuery,
  type StructuredTimeFilter,
  structuredMemoryQuerySchema,
  TurnSearchCache,
  type TurnSearchCacheKeyInput as LoomerTurnSearchCacheKeyInput,
} from "@loomer/core/memory";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";

export const structuredLoomQuerySchema = structuredMemoryQuerySchema;
export type ParsedLoomQuery = ParsedMemoryQuery;
export type ParseLoomQueryResult = ParseMemoryQueryResult;
export type { StructuredTimeFilter };
export { isStructuredSearchPayload };

export function parseLoomSearchQuery(rawQuery: string, maxLength = 500): ParseLoomQueryResult {
  return parseMemorySearchQuery(rawQuery, { maxLength, locale: "zh-CN" });
}

export interface TurnSearchCacheKeyInput extends Omit<LoomerTurnSearchCacheKeyInput, "domain" | "namespace"> {
  domain: LiteDomain;
}

export class LoomTurnSearchCache<
  T extends { hits: unknown[]; truncated?: boolean },
> extends TurnSearchCache<T> {
  override get(input: TurnSearchCacheKeyInput, requestedLimit: number): T | undefined {
    return super.get(input, requestedLimit);
  }

  override set(input: TurnSearchCacheKeyInput, limit: number, value: T): void {
    super.set(input, limit, value);
  }
}
