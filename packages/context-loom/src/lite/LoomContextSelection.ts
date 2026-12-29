import type { DatabaseSync } from "node:sqlite";
import type { LiteDomain, LiteTableView } from "@veloom/shared/LoomLite.js";
import { type EntityAliasIndex, resolveEntityAliases } from "./LoomEntityAliases.js";
import { isPreferenceStopped, parsePreferenceMeta, preferenceEvidenceCount } from "./LoomPreference.js";
import type { LiteHit } from "./LoomSearch.js";
import type { Fact, Work } from "./LoomWork.js";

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
  /** Counterparty IDs / names / focus subjects / normalized file targets to match target-specific preferences. */
  targets?: readonly string[];
  /** Pre-resolved alias index (scoped to caller's visibility boundary). Resolved automatically when omitted. */
  verifiedAliases?: EntityAliasIndex;
  sourceIds?: readonly string[];
  external?: boolean;
  maxRuleChars?: number;
  maxGeneralFacts?: number;
  /** Maximum unrelated recency fallback facts in step 3 (default 6, down from 48). */
  maxFallbackFacts?: number;
}

function normalizeTarget(value: string | undefined | null): string {
  return (value ?? "").trim().toLowerCase();
}

/**
 * Notification-noise preferences (`preference_json.kind === 'notification'`) control
 * digest/interruptibility routing and must NEVER be injected as drafting/style preferences.
 */
export function isNotificationPreference(fact: Pick<Fact, "fact_kind" | "preference_json">): boolean {
  if (fact.fact_kind !== "preference" || !fact.preference_json) return false;
  const meta = parsePreferenceMeta(fact.preference_json) as { kind?: string } | undefined;
  if (meta?.kind === "notification") return true;
  try {
    const raw = JSON.parse(fact.preference_json) as { kind?: unknown };
    return raw?.kind === "notification";
  } catch {
    return false;
  }
}

/**
 * Exact normalized target match or `verified_alias` equivalence set match.
 * Bidirectional 2-char `.includes()` substring matching is strictly forbidden to prevent cross-person leaks.
 */
export function matchesTarget(
  scopeTarget: string,
  expandedTargets: ReadonlySet<string>,
  aliasIndex?: EntityAliasIndex
): boolean {
  if (!scopeTarget || scopeTarget === "*" || !expandedTargets.size) return false;
  const norm = normalizeTarget(scopeTarget);
  if (!norm) return false;
  if (expandedTargets.has(norm)) return true;
  if (aliasIndex) {
    for (const alias of aliasIndex.verifiedAliasesOf(norm)) {
      if (expandedTargets.has(alias)) return true;
    }
  }
  return false;
}

/**
 * Determine if a preference/rule fact is safe to inject proactively for the given targets.
 */
function classifyRuleTier(
  fact: Fact,
  targetSet: ReadonlySet<string>,
  aliasIndex?: EntityAliasIndex
): number | null {
  if (fact.fact_kind === "preference" && (isPreferenceStopped(fact) || isNotificationPreference(fact))) {
    return null;
  }
  const meta = parsePreferenceMeta(fact.preference_json);
  const specific = fact.scope_target !== "*";
  const targetHit = matchesTarget(fact.scope_target, targetSet, aliasIndex);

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
    if (!specific && meta?.applicability === "global") return 5;
    return null;
  }

  return null;
}

export function isPreferenceEligibleForContext(
  fact: Fact,
  targetSet: ReadonlySet<string>,
  aliasIndex?: EntityAliasIndex
): boolean {
  if (fact.fact_kind !== "preference") return true;
  if (isPreferenceStopped(fact) || isNotificationPreference(fact)) return false;
  const meta = parsePreferenceMeta(fact.preference_json);
  const specific = fact.scope_target !== "*";
  const targetHit = matchesTarget(fact.scope_target, targetSet, aliasIndex);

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

export function isFactEligibleForTargetContext(
  fact: Fact,
  targetSet: ReadonlySet<string>,
  aliasIndex?: EntityAliasIndex
): boolean {
  if (!isPreferenceEligibleForContext(fact, targetSet, aliasIndex)) return false;
  if (
    (fact.fact_kind === "constraint" || fact.fact_kind === "preference" || fact.fact_kind === "decision") &&
    fact.scope_target !== "*" &&
    targetSet.size > 0 &&
    !matchesTarget(fact.scope_target, targetSet, aliasIndex)
  ) {
    return false;
  }
  return true;
}

/**
 * Select applicable owner rules & confirmed preferences BEFORE general candidate LIMIT truncation,
 * then fill remaining context with search hits (in ranked order) and at most 6 recent fallback facts.
 */
export function selectApplicableFacts(db: DatabaseSync, opts: SelectFactsOptions): SelectedFactsResult {
  const { domain, now, visible, hits } = opts;
  const maxRuleChars = opts.maxRuleChars ?? 16000;
  const maxGeneralFacts = opts.maxGeneralFacts ?? 48;
  const maxFallbackFacts = Math.max(0, Math.min(opts.maxFallbackFacts ?? 6, maxGeneralFacts));
  const rawTargets = (opts.targets ?? []).map(normalizeTarget).filter((s) => s.length > 0);
  const aliasIndex =
    opts.verifiedAliases ??
    (rawTargets.length > 0
      ? resolveEntityAliases(db, {
          domain,
          external: opts.external ?? true,
          sourceIds: opts.sourceIds,
          now,
        })
      : undefined);
  const targetSet = aliasIndex ? aliasIndex.expandVerifiedTargets(rawTargets) : new Set(rawTargets);

  // 1. Dedicated query for applicable rules & preferences BEFORE general LIMIT cutoff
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
    const tier = classifyRuleTier(row, targetSet, aliasIndex);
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
    if (!row || !visible(row) || isPreferenceStopped(row) || isNotificationPreference(row)) continue;
    if (!isFactEligibleForTargetContext(row, targetSet, aliasIndex)) continue;
    selected.push(row);
    seen.add(row.fact_id);
    if (++generalAdded >= maxGeneralFacts) break;
  }
  const matchedFactCount = selected.length;

  // 3. Bounded recent active context fallback (at most 6 unrelated recent facts)
  const fallbackFactIds = new Set<string>();
  const fallbackBudget = Math.min(maxFallbackFacts, maxGeneralFacts - generalAdded);
  if (fallbackBudget > 0) {
    const recent = (
      db
        .prepare(
          `SELECT * FROM narrative_facts
           WHERE domain=? AND recorded_until IS NULL AND valid_from<=?
             AND (invalid_at IS NULL OR invalid_at>?) AND created_at<=?
           ORDER BY (fact_kind IN ('constraint','decision','preference')) DESC, created_at DESC
           LIMIT 24`
        )
        .all(domain, now, now, now) as unknown as Fact[]
    ).filter((row) => visible(row) && !isPreferenceStopped(row) && !isNotificationPreference(row));
    let fallbackAdded = 0;
    for (const row of recent) {
      if (seen.has(row.fact_id)) continue;
      if (!isFactEligibleForTargetContext(row, targetSet, aliasIndex)) continue;
      selected.push(row);
      seen.add(row.fact_id);
      fallbackFactIds.add(row.fact_id);
      generalAdded += 1;
      if (++fallbackAdded >= fallbackBudget) break;
    }
  }

  return {
    facts: selected,
    priorityRuleCount,
    matchedFactCount,
    fallbackFactIds,
    omittedRuleCount,
    omittedRuleTopics,
  };
}

const FILE_PATH_EXT_RE = /^(.+)\.([a-z0-9]{1,12})$/i;
const INLINE_DOC_FILE_RE =
  /([\p{L}\p{N}_-]+)\.(md|mdx|txt|csv|tsv|rst|json|docx?|xlsx?|pptx?|pdf|html?|vmap)(?![\p{L}\p{N}_])/giu;
const KNOWN_FILE_EXTS = new Set([
  "md",
  "mdx",
  "txt",
  "csv",
  "tsv",
  "rst",
  "json",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "pdf",
  "html",
  "htm",
  "vmap",
  "ts",
  "tsx",
  "js",
  "jsx",
  "py",
  "sql",
  "yaml",
  "yml",
  "xml",
]);

/**
 * Normalize a file path or locator into canonical `file:<ext>:<basename>` target key.
 */
export function normalizeFileScopeTarget(rawPathOrLocator: string | undefined | null): string | undefined {
  const trimmed = (rawPathOrLocator ?? "").trim();
  if (!trimmed || trimmed.includes("@") || trimmed.includes("://")) return undefined;
  const low = trimmed.toLowerCase();
  if (low.startsWith("file:")) {
    const parts = low.split(":");
    if (parts.length >= 3 && parts[1]) {
      const ext = parts[1].replace(/^\./, "");
      const rest = parts.slice(2).join(":").trim();
      const stem = rest.endsWith(`.${ext}`) ? rest.slice(0, -(ext.length + 1)) : rest;
      if (ext && stem) return `file:${ext}:${stem}`;
    }
    return low;
  }
  const tail = trimmed.includes(" · ") ? trimmed.split(" · ").pop()!.trim() : trimmed;
  const leaf = tail.split(/[\\/]/).pop()?.trim() ?? "";
  const m = FILE_PATH_EXT_RE.exec(leaf);
  if (!m) return undefined;
  const stem = m[1]!.trim().toLowerCase();
  const ext = m[2]!.trim().toLowerCase();
  if (!stem || !KNOWN_FILE_EXTS.has(ext)) return undefined;
  return `file:${ext}:${stem}`;
}

function addFileHintVariants(hints: Set<string>, raw: string | undefined | null, freeText = false): void {
  if (!raw?.trim()) return;
  if (!freeText) {
    const canon = normalizeFileScopeTarget(raw);
    if (canon) {
      hints.add(canon);
      const parts = canon.split(":");
      if (parts.length >= 3) {
        const ext = parts[1]!;
        const stem = parts.slice(2).join(":");
        hints.add(`file:${ext}:${stem}.${ext}`);
      }
      return;
    }
  }
  for (const m of raw.matchAll(INLINE_DOC_FILE_RE)) {
    const stem = m[1]!.trim().toLowerCase();
    const ext = m[2]!.trim().toLowerCase();
    if (stem && ext) {
      hints.add(`file:${ext}:${stem}`);
      hints.add(`file:${ext}:${stem}.${ext}`);
    }
  }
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
  const hints = new Set<string>();
  for (const item of pending) {
    if (item.actor_id?.trim()) hints.add(item.actor_id.trim());
    if (item.actor_name?.trim()) hints.add(item.actor_name.trim());
    if (item.category === "workspace") {
      addFileHintVariants(hints, item.external_object);
      addFileHintVariants(hints, item.locator);
      addFileHintVariants(hints, item.title);
    } else if (item.title) {
      addFileHintVariants(hints, item.title, true);
    }
  }
  for (const w of works) {
    if (w.counterparty_id?.trim()) hints.add(w.counterparty_id.trim());
    if (w.counterparty_name?.trim()) hints.add(w.counterparty_name.trim());
    if (w.target_file_path?.trim()) {
      addFileHintVariants(hints, w.target_file_path);
    }
  }
  for (const t of extraTargets) {
    if (t?.trim()) {
      hints.add(t.trim());
      addFileHintVariants(hints, t.trim());
    }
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
  isProjectVisibleSource,
  type SourceCoverageSummary,
} from "./LoomCoverageSummary.js";
