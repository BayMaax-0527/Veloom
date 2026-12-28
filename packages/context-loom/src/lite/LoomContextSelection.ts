import type { DatabaseSync } from "node:sqlite";
import type { LiteDomain, LiteTableView } from "@veloom/shared/LoomLite.js";
import { isPreferenceStopped, parsePreferenceMeta, preferenceEvidenceCount } from "./LoomPreference.js";
import type { LiteHit } from "./LoomSearch.js";
import type { Fact, Work } from "./LoomWork.js";

export interface SelectedFactsResult {
  facts: Fact[];
  /** Number of facts at the front of `facts` that are high-priority applicable owner/confirmed rules. */
  priorityRuleCount: number;
  /** Applicable owner rules that exceeded the rule character budget (must be surfaced as an explicit gap). */
  omittedRuleCount: number;
  omittedRuleTopics: string[];
}

export interface SelectFactsOptions {
  domain: LiteDomain;
  now: number;
  visible: (row: Fact) => boolean;
  hits: LiteHit[];
  /** Counterparty IDs / names / focus subjects to match target-specific preferences. */
  targets?: readonly string[];
  maxRuleChars?: number;
  maxGeneralFacts?: number;
}

function normalizeTarget(value: string | undefined | null): string {
  return (value ?? "").trim().toLowerCase();
}

function matchesTarget(scopeTarget: string, targets: Set<string>): boolean {
  if (!scopeTarget || scopeTarget === "*" || !targets.size) return false;
  const norm = normalizeTarget(scopeTarget);
  if (!norm) return false;
  if (targets.has(norm)) return true;
  for (const t of targets) {
    if (norm.length >= 2 && t.length >= 2 && (norm.includes(t) || t.includes(norm))) return true;
  }
  return false;
}

/**
 * Determine if a preference fact is safe to inject proactively for the given targets.
 * - Owner constraints & corrections always apply (subject to target match when non-global).
 * - Owner preferences with explicit global or matching target apply.
 * - Legacy rows with `scope_target === '*'` and `basis_kind === 'inferred'` without explicit
 *   `applicability === 'global'` are NOT elevated as global preferences.
 * - Inferred preferences require confirmed confidence (>= 0.55), active status, and target match.
 */
function classifyRuleTier(fact: Fact, targetSet: Set<string>): number | null {
  if (fact.fact_kind === "preference" && isPreferenceStopped(fact)) return null;
  const meta = parsePreferenceMeta(fact.preference_json);
  const specific = fact.scope_target !== "*";
  const targetHit = matchesTarget(fact.scope_target, targetSet);

  if (fact.basis_kind === "owner") {
    if (specific) {
      if (targetSet.size > 0 && !targetHit) return null;
      if (targetHit) return 0; // Specific owner rule for current target — highest priority
      return fact.fact_kind === "constraint" ? 2 : 3;
    }
    if (fact.fact_kind === "constraint" || fact.correction_note) return 1;
    if (fact.fact_kind === "preference") return 2;
    if (fact.fact_kind === "decision") return 3;
    return null;
  }

  if (fact.basis_kind === "inferred" && fact.fact_kind === "preference") {
    if (Number(fact.confidence ?? 0) < 0.55) return null;
    if (meta?.counterexampleKeys?.length) return null;
    if (specific && targetHit) return 4;
    // Never elevate legacy inferred scope_target='*' to global unless explicitly tagged global
    if (!specific && meta?.applicability === "global") return 5;
    return null;
  }

  return null;
}

function isPreferenceEligibleForContext(fact: Fact, targetSet: Set<string>): boolean {
  if (fact.fact_kind !== "preference") return true;
  if (isPreferenceStopped(fact)) return false;
  const meta = parsePreferenceMeta(fact.preference_json);
  const specific = fact.scope_target !== "*";
  const targetHit = matchesTarget(fact.scope_target, targetSet);

  if (fact.basis_kind === "owner") {
    if (specific && targetSet.size > 0 && !targetHit) return false;
    return true;
  }

  if (fact.basis_kind === "inferred") {
    if (Number(fact.confidence ?? 0) < 0.55) return false;
    if (meta?.counterexampleKeys?.length) return false;
    if (specific) return targetHit;
    return meta?.applicability === "global";
  }

  return false;
}

/**
 * Select applicable owner rules & confirmed preferences BEFORE general candidate LIMIT truncation,
 * then fill remaining context with search hits (in ranked order) and recent facts.
 */
export function selectApplicableFacts(db: DatabaseSync, opts: SelectFactsOptions): SelectedFactsResult {
  const { domain, now, visible, hits } = opts;
  const maxRuleChars = opts.maxRuleChars ?? 16000;
  const maxGeneralFacts = opts.maxGeneralFacts ?? 48;
  const targetSet = new Set((opts.targets ?? []).map(normalizeTarget).filter((s) => s.length > 0));

  // 1. Dedicated query for applicable rules & preferences BEFORE general LIMIT 200 cutoff
  const rawRules = (
    db
      .prepare(
        `SELECT * FROM narrative_facts
         WHERE domain=? AND created_at<=? AND (recorded_until IS NULL OR recorded_until>?)
           AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)
           AND (
             (basis_kind='owner' AND (fact_kind IN ('constraint','preference','decision') OR correction_note<>''))
             OR (basis_kind='inferred' AND fact_kind='preference' AND confidence>=0.55)
           )
         ORDER BY (correction_note<>'') DESC, (fact_kind='constraint') DESC, created_at ASC`
      )
      .all(domain, now, now, now, now) as unknown as Fact[]
  ).filter(visible);

  const tieredRules: Array<{ fact: Fact; tier: number }> = [];
  for (const row of rawRules) {
    const tier = classifyRuleTier(row, targetSet);
    if (tier !== null) tieredRules.push({ fact: row, tier });
  }
  tieredRules.sort(
    (a, b) =>
      a.tier - b.tier ||
      Number(Boolean(b.fact.correction_note)) - Number(Boolean(a.fact.correction_note)) ||
      a.fact.created_at - b.fact.created_at
  );

  const selected: Fact[] = [];
  const seen = new Set<string>();
  let usedRuleChars = 0;
  let omittedRuleCount = 0;
  const omittedRuleTopics: string[] = [];

  for (const { fact } of tieredRules) {
    const approxLen = fact.topic_key.length + Math.min(fact.narrative.length, 1200) + 32;
    if (usedRuleChars + approxLen > maxRuleChars && selected.length > 0) {
      if (fact.basis_kind === "owner" && fact.fact_kind === "constraint") {
        omittedRuleCount += 1;
        if (omittedRuleTopics.length < 6) omittedRuleTopics.push(fact.topic_key);
      }
      continue;
    }
    usedRuleChars += approxLen;
    selected.push(fact);
    seen.add(fact.fact_id);
  }
  const priorityRuleCount = selected.length;

  // 2. Preserve ranked order of search-matched facts
  let generalAdded = 0;
  const byId = db.prepare("SELECT * FROM narrative_facts WHERE fact_id=?");
  for (const hit of hits) {
    if (hit.kind !== "fact" || seen.has(hit.id)) continue;
    const row = byId.get(hit.id) as unknown as Fact | undefined;
    if (!row || !visible(row) || isPreferenceStopped(row)) continue;
    if (!isPreferenceEligibleForContext(row, targetSet)) continue;
    selected.push(row);
    seen.add(row.fact_id);
    if (++generalAdded >= maxGeneralFacts) break;
  }

  // 3. Recent active context facts
  if (generalAdded < maxGeneralFacts) {
    const recent = (
      db
        .prepare(
          `SELECT * FROM narrative_facts
           WHERE domain=? AND recorded_until IS NULL AND valid_from<=?
             AND (invalid_at IS NULL OR invalid_at>?) AND created_at<=?
           ORDER BY (fact_kind IN ('constraint','decision','preference')) DESC, created_at DESC
           LIMIT 48`
        )
        .all(domain, now, now, now) as unknown as Fact[]
    ).filter((row) => visible(row) && !isPreferenceStopped(row));
    for (const row of recent) {
      if (seen.has(row.fact_id)) continue;
      // Never leak another counterparty's scoped preference or an unconfirmed inferred preference via recency fallback
      if (!isPreferenceEligibleForContext(row, targetSet)) continue;
      selected.push(row);
      seen.add(row.fact_id);
      if (++generalAdded >= maxGeneralFacts) break;
    }
  }

  return {
    facts: selected,
    priorityRuleCount,
    omittedRuleCount,
    omittedRuleTopics,
  };
}

export function extractTargetHints(
  pending: ReadonlyArray<{ actor_id?: string; actor_name?: string; title?: string }>,
  works: ReadonlyArray<Pick<Work, "counterparty_id" | "counterparty_name" | "topic_key">> = [],
  extraTargets: readonly string[] = []
): string[] {
  const hints = new Set<string>();
  for (const item of pending) {
    if (item.actor_id?.trim()) hints.add(item.actor_id.trim());
    if (item.actor_name?.trim()) hints.add(item.actor_name.trim());
  }
  for (const w of works) {
    if (w.counterparty_id?.trim()) hints.add(w.counterparty_id.trim());
    if (w.counterparty_name?.trim()) hints.add(w.counterparty_name.trim());
  }
  for (const t of extraTargets) {
    if (t?.trim()) hints.add(t.trim());
  }
  return [...hints];
}

export interface SerializedFactItem {
  index: number;
  payload: Record<string, unknown>;
}

/**
 * Serialize selected facts under a total character budget while guaranteeing
 * priority applicable rules are placed first and reporting exact included indices.
 */
export function serializeBudgetedFacts(
  rows: Fact[],
  options?: {
    maxNarrative?: number;
    maxTotalChars?: number;
    priorityCount?: number;
    formatStamp?: (ts: number) => string;
  }
): { items: SerializedFactItem[]; omittedPriorityCount: number } {
  const maxNarrative = options?.maxNarrative ?? 1200;
  const maxTotalChars = options?.maxTotalChars ?? 32000;
  const priorityCount = options?.priorityCount ?? 0;
  const formatStamp = options?.formatStamp ?? ((ts: number) => new Date(ts).toISOString());

  let used = 0;
  const items: SerializedFactItem[] = [];
  let omittedPriorityCount = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const f = rows[i]!;
    const isPriority = i < priorityCount;
    const remaining = maxTotalChars - used;
    if (remaining < 160 && items.length >= 8) {
      if (isPriority && f.basis_kind === "owner" && f.fact_kind === "constraint") {
        omittedPriorityCount += 1;
      }
      continue;
    }
    const cap = Math.min(maxNarrative, Math.max(160, remaining));
    const text = f.narrative.length > cap ? `${f.narrative.slice(0, cap)}…` : f.narrative;
    used += text.length + f.topic_key.length + 24;
    const prefMeta = f.fact_kind === "preference" ? parsePreferenceMeta(f.preference_json) : undefined;
    items.push({
      index: i,
      payload: {
        id: `F${i + 1}`,
        kind: f.fact_kind,
        basis: f.basis_kind,
        ownerCorrection: Boolean(f.correction_note),
        review: f.review_json ? JSON.parse(f.review_json) : undefined,
        topic: f.topic_key,
        target: f.scope_target,
        ...(f.fact_kind === "preference" && f.basis_kind === "inferred"
          ? {
              inferredEvidenceCount: preferenceEvidenceCount(f),
              applicability: prefMeta?.applicability ?? (f.scope_target === "*" ? "unknown" : "target"),
            }
          : {}),
        dimension: f.supersession_key,
        text,
        from: formatStamp(f.valid_from),
        until: f.invalid_at == null ? undefined : formatStamp(f.invalid_at),
      },
    });
  }

  return { items, omittedPriorityCount };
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
  type SourceCoverageSummary,
} from "./LoomCoverageSummary.js";
