import type { DatabaseSync } from "node:sqlite";
import {
  extractTargetHints as loomerExtractTargetHints,
  isFactEligibleForTargetContext as loomerIsFactEligibleForTargetContext,
  isNotificationPreference as loomerIsNotificationPreference,
  isPreferenceEligibleForContext as loomerIsPreferenceEligibleForContext,
  matchesTarget,
  normalizeFileScopeTarget,
  type SerializedFactItem,
  selectApplicableFacts as loomerSelectApplicableFacts,
  serializeBudgetedFacts as loomerSerializeBudgetedFacts,
} from "@loomer/core/memory";
import type { LiteDomain, LiteTableView } from "@veloom/shared/LoomLite.js";
import type { EntityAliasIndex } from "./LoomEntityAliases.js";
import type { LiteHit } from "./LoomSearch.js";
import { cachedNodeSqliteDriver } from "./LoomShortFts.js";
import type { Fact, Work } from "./LoomWork.js";

export { matchesTarget, normalizeFileScopeTarget, type SerializedFactItem };

export interface SelectedFactsResult {
  facts: Fact[];
  /** Number of facts at the front of `facts` that are high-priority applicable owner/confirmed rules. */
  priorityRuleCount: number;
  /** Number of facts selected by step-1 applicable rules or step-2 search hits (excluding step-3 fallback). */
  matchedFactCount: number;
  /** Fact IDs added solely by step-3 unrelated recency fallback (must NOT pull context originals). */
  fallbackFactIds: ReadonlySet<string>;
  /** Applicable owner rules that exceeded the rule character budget (must be surfaced as an explicit gap). */
  omittedRuleCount: number;
  omittedRuleTopics: string[];
}

export interface SelectFactsOptions {
  domain: LiteDomain;
  now: number;
  visible: (row: Fact) => boolean;
  hits: LiteHit[];
  targets?: readonly string[];
  verifiedAliases?: EntityAliasIndex;
  sourceIds?: readonly string[];
  external?: boolean;
  maxRuleChars?: number;
  maxGeneralFacts?: number;
  maxFallbackFacts?: number;
}

export function isNotificationPreference(fact: Pick<Fact, "fact_kind" | "preference_json">): boolean {
  return loomerIsNotificationPreference(fact);
}

export function isPreferenceEligibleForContext(
  fact: Fact,
  targetSet: ReadonlySet<string>,
  aliasIndex?: EntityAliasIndex
): boolean {
  return loomerIsPreferenceEligibleForContext(fact, targetSet, aliasIndex);
}

export function isFactEligibleForTargetContext(
  fact: Fact,
  targetSet: ReadonlySet<string>,
  aliasIndex?: EntityAliasIndex
): boolean {
  return loomerIsFactEligibleForTargetContext(fact, targetSet, aliasIndex);
}

export function selectApplicableFacts(db: DatabaseSync, opts: SelectFactsOptions): SelectedFactsResult {
  return loomerSelectApplicableFacts(cachedNodeSqliteDriver(db), {
    ...opts,
    visible: (row) => opts.visible(row as unknown as Fact),
  }) as unknown as SelectedFactsResult;
}

export function extractTargetHints(
  pending: ReadonlyArray<{
    actor_id?: string;
    actor_name?: string;
    title?: string;
    locator?: string;
    external_object?: string;
    category?: string;
  }>,
  works: ReadonlyArray<
    Pick<Work, "counterparty_id" | "counterparty_name" | "topic_key"> & { target_file_path?: string }
  > = [],
  extraTargets: readonly string[] = []
): string[] {
  return loomerExtractTargetHints(pending, works, extraTargets);
}

export function serializeBudgetedFacts(
  rows: Fact[],
  options?: {
    maxNarrative?: number;
    maxTotalChars?: number;
    priorityCount?: number;
    formatStamp?: (ts: number) => string;
  }
): { items: SerializedFactItem[]; omittedPriorityCount: number } {
  return loomerSerializeBudgetedFacts(rows, options);
}

/**
 * Produce an explicit 1-based ordering summary of focused tables so ordinal
 * references like "the second vendor" bind deterministically to the visible card.
 */
export function buildFocusTableOrder(tables: readonly LiteTableView[] | undefined) {
  if (!tables?.length) return undefined;
  return tables.slice(0, 4).map((table) => {
    const firstColKey = table.columns[0]?.key;
    return {
      tableId: table.id,
      title: table.title,
      revision: table.revision ?? 1,
      edited: Boolean(table.edited),
      totalRows: table.rows.length,
      orderedItems: table.rows.slice(0, 30).map((row, idx) => ({
        ordinal: idx + 1,
        label: firstColKey ? String(row[firstColKey] ?? "") : Object.values(row).slice(0, 2).join(" · "),
      })),
    };
  });
}

export {
  buildSourceCoverageSummary,
  type CategoryCoverageEntry,
  type CoverageCategoryState,
  isProjectVisibleSource,
  type SourceCoverageSummary,
} from "./LoomCoverageSummary.js";
