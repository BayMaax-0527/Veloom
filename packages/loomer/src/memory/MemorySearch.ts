import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { ensureShortFts, prepareShortFts, twoCharQueryToken } from "../storage/AdaptiveShortFts.js";
import { type FactRow, resolveScopeNamespace } from "../storage/MemoryPrimitives.js";
import type { SqlValue, SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import { buildSourceCoverageSummary, type SourceCoverageSummary } from "./CoverageSummary.js";
import { createVisibilityChecker } from "./EvidenceScope.js";
import {
  buildHitFromRow,
  buildTimeClauses,
  calendarIntersectsWindow,
  computeRecencyWeight,
  expandOneHopAssociations,
  type MemoryHit,
  type MemoryScope,
  type ScoredCandidate,
} from "./SearchGraph.js";
import {
  extractHighSignalQueryTerms,
  type ParsedMemoryQuery,
  parseMemorySearchQuery,
  type StructuredTimeFilter,
} from "./SearchQuery.js";

export { prepareShortFts };

export interface MemoryOverviewProjection {
  asOf: string;
  namespace: string;
  topic?: string;
  activeFacts: Array<{
    factId: string;
    factKind: FactRow["fact_kind"];
    basisKind: FactRow["basis_kind"];
    topicKey: string;
    scopeTarget: string;
    narrative: string;
    validFrom: string;
  }>;
  truncated: boolean;
  coverage: SourceCoverageSummary;
}

export interface MemorySearchDetailedResult {
  hits: MemoryHit[];
  truncated: boolean;
  structured: boolean;
  detail: "brief" | "overview";
  error?: string;
  coverage?: SourceCoverageSummary;
  overview?: MemoryOverviewProjection;
}

export interface SearchMemoryOptions {
  locale?: LocaleCode;
}

const MAX_FALLBACK_SCAN_ROWS = 2500;

function countOccurrences(haystacks: readonly string[], needles: readonly string[]): number {
  let total = 0;
  for (const needle of needles) {
    const low = needle.toLowerCase();
    if (!low) continue;
    for (const text of haystacks) {
      let idx = 0;
      while (total < 12) {
        const found = text.indexOf(low, idx);
        if (found < 0) break;
        total += 1;
        idx = found + low.length;
      }
    }
  }
  return total;
}

function buildMemoryOverview(
  driver: SyncSqliteDriver,
  scope: MemoryScope,
  options: { now: number; topic?: string; locale: LocaleCode }
): MemoryOverviewProjection {
  const ns = resolveScopeNamespace(scope);
  const external = Boolean(scope.externalModel ?? scope.external);
  const visible = createVisibilityChecker(driver, { ...scope, knownAt: options.now });
  const topicFilter = options.topic?.trim().toLowerCase();

  const rows = driver
    .prepare(
      `SELECT * FROM narrative_facts
       WHERE domain=? AND recorded_until IS NULL AND created_at<=?
         AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)
       ORDER BY (basis_kind='owner') DESC,
                (fact_kind IN ('constraint','decision','preference')) DESC,
                created_at DESC
       LIMIT 64`
    )
    .all<FactRow>(ns, options.now, options.now, options.now);

  const activeFacts: MemoryOverviewProjection["activeFacts"] = [];
  let truncated = false;
  for (const row of rows) {
    if (!visible(row.citations_json)) continue;
    if (
      topicFilter &&
      !row.topic_key.toLowerCase().includes(topicFilter) &&
      !row.narrative.toLowerCase().includes(topicFilter)
    ) {
      continue;
    }
    if (activeFacts.length >= 24) {
      truncated = true;
      break;
    }
    activeFacts.push({
      factId: row.fact_id,
      factKind: row.fact_kind,
      basisKind: row.basis_kind,
      topicKey: row.topic_key,
      scopeTarget: row.scope_target,
      narrative: row.narrative.slice(0, 420),
      validFrom: new Date(row.valid_from).toISOString(),
    });
  }

  const coverage = buildSourceCoverageSummary(driver, {
    domain: ns,
    external,
    now: options.now,
    truncated,
    projectId: scope.projectId,
    sourceIds: scope.sourceIds,
    checkedSources: scope.checkedSources,
    locale: options.locale,
  });

  return {
    asOf: new Date(options.now).toISOString(),
    namespace: ns,
    ...(options.topic ? { topic: options.topic } : {}),
    activeFacts,
    truncated,
    coverage,
  };
}

function runTermBranch(
  driver: SyncSqliteDriver,
  scope: MemoryScope,
  visible: ReturnType<typeof createVisibilityChecker>,
  hits: Map<string, ScoredCandidate>,
  phrase: string,
  terms: string[],
  isPrimary: boolean,
  timeFilter: StructuredTimeFilter | undefined,
  effectiveAt: number,
  effectiveKnown: number,
  limit: number,
  excerptLimit: number
): { truncated: boolean } {
  let truncated = false;
  const allowBi =
    !scope.history &&
    timeFilter?.mode !== "asKnown" &&
    terms.some((t) => twoCharQueryToken(t) !== null) &&
    ensureShortFts(driver, terms, scope.shortFtsOptions);

  for (const facts of [true, false]) {
    const fields = facts ? ["topic_key", "tags_text", "narrative"] : ["title", "actor_name", "raw_text"];
    const table = facts ? "narrative_facts" : "originals";
    const fts = facts ? "facts_fts" : "originals_fts";
    const biFts = facts ? "facts_bi_fts" : "originals_bi_fts";
    const { where, bound } = buildTimeClauses(facts, scope, timeFilter, effectiveAt, effectiveKnown);

    for (const mode of ["trigram", "bigram", "scan"] as const) {
      const words = terms.filter((t) => {
        const len = [...t].length;
        if (mode === "trigram") return len >= 3;
        const bi = twoCharQueryToken(t);
        return mode === "bigram" ? allowBi && bi !== null : len < 3 && (!allowBi || bi === null);
      });
      if (!words.length) continue;

      const fromJoin =
        mode === "trigram"
          ? `${fts} CROSS JOIN ${table} r ON r.rowid=${fts}.rowid`
          : mode === "bigram"
            ? `temp.${biFts} CROSS JOIN ${table} r ON r.rowid=${biFts}.rowid`
            : "";
      const instrCond = words
        .map(() => fields.map((f) => `instr(lower(r.${f}),lower(?))>0`).join(" OR "))
        .join(" OR ");
      const cond =
        mode === "trigram"
          ? `${fts} MATCH ?`
          : mode === "bigram"
            ? `${biFts} MATCH ? AND (${instrCond})`
            : instrCond;
      const params: SqlValue[] =
        mode === "trigram"
          ? [words.map((w) => `"${w.replaceAll('"', '""')}"`).join(" OR ")]
          : mode === "bigram"
            ? [
                words.map((w) => `"${twoCharQueryToken(w)!.replaceAll('"', '""')}"`).join(" OR "),
                ...words.flatMap((w) => fields.map(() => w)),
              ]
            : words.flatMap((w) => fields.map(() => w));
      const order =
        (facts ? "(r.fact_kind IN ('constraint','decision','preference')) DESC, " : "") +
        (mode === "trigram" ? "rank" : facts ? "r.created_at DESC" : "r.occurred_at DESC");
      const sql =
        mode === "scan"
          ? `SELECT r.* FROM (SELECT * FROM ${table} r WHERE ${where.join(" AND ")} ORDER BY ${
              facts ? "r.created_at DESC" : "r.occurred_at DESC"
            } LIMIT ${MAX_FALLBACK_SCAN_ROWS}) r WHERE (${cond}) ORDER BY ${order}`
          : `SELECT r.* FROM ${fromJoin} WHERE (${cond}) AND ${where.join(" AND ")} ORDER BY ${order}`;
      const queryArgs = mode === "scan" ? [...bound, ...params] : [...params, ...bound];

      const rowCap = Math.max(80, limit * 6);
      let taken = 0;
      let branchRank = 0;
      let scannedRows = 0;

      for (const raw of driver.prepare(sql).iterate<Record<string, unknown>>(...queryArgs)) {
        scannedRows += 1;
        if (!facts && timeFilter?.mode === "events") {
          const calMatch = calendarIntersectsWindow(
            String(raw.metadata_json ?? ""),
            timeFilter.from,
            timeFilter.until
          );
          if (calMatch === false) continue;
          if (calMatch === null) {
            const occ = Number(raw.occurred_at);
            if (occ < timeFilter.from || occ >= timeFilter.until) continue;
          }
        }

        const id = String(facts ? raw.fact_id : raw.original_id);
        const refs = facts ? String(raw.citations_json) : JSON.stringify([{ originalId: id }]);
        const allowed = visible(refs);
        if (!allowed) continue;

        const values = fields.map((f) => String(raw[f] ?? "").toLowerCase());
        const matchedWords = terms.filter((t) => values.some((v) => v.includes(t.toLowerCase())));
        const occurrences = countOccurrences(values, matchedWords.length ? matchedWords : words);
        const lexicalScore =
          mode === "trigram"
            ? 1 / (1 + branchRank * 0.35)
            : Math.min(1, 0.4 + 0.12 * Math.max(1, occurrences));
        branchRank += 1;

        const hitKey = `${facts ? "fact" : "original"}:${id}`;
        const existing = hits.get(hitKey);
        const weight = computeRecencyWeight(facts, raw, effectiveAt);
        const exactMatch = isPrimary && matchedWords.includes(phrase);

        if (existing) {
          existing.direct = true;
          if (isPrimary) {
            existing.primaryMatched = true;
            existing.exact = existing.exact || exactMatch;
            existing.matchedPrimary = Math.max(existing.matchedPrimary, matchedWords.length);
            existing.lexicalScore = Math.max(existing.lexicalScore, lexicalScore);
            existing.hit.matchedExpansionOnly = false;
          } else {
            existing.matchedExpansion = Math.max(existing.matchedExpansion, matchedWords.length);
            if (!existing.primaryMatched) {
              existing.lexicalScore = Math.max(existing.lexicalScore, lexicalScore);
            }
          }
        } else {
          const hit = buildHitFromRow(
            facts,
            raw,
            refs,
            allowed.map((s) => s.source_id),
            matchedWords.length ? matchedWords : terms,
            excerptLimit
          );
          if (!isPrimary) hit.matchedExpansionOnly = true;
          hits.set(hitKey, {
            hit,
            weight,
            lexicalScore,
            direct: true,
            primaryMatched: isPrimary,
            exact: exactMatch,
            matchedPrimary: isPrimary ? matchedWords.length : 0,
            matchedExpansion: isPrimary ? 0 : matchedWords.length,
            rawRow: raw,
          });
        }
        if (++taken >= rowCap) {
          truncated = true;
          break;
        }
      }

      if (mode === "scan") {
        if (scannedRows >= MAX_FALLBACK_SCAN_ROWS) {
          truncated = true;
        } else {
          const overflowProbe = driver
            .prepare(
              `SELECT 1 FROM ${table} r WHERE ${where.join(" AND ")} LIMIT 1 OFFSET ${MAX_FALLBACK_SCAN_ROWS}`
            )
            .get(...bound);
          if (overflowProbe) truncated = true;
        }
      }
    }
  }
  return { truncated };
}

function runTimeWindowOnlyScan(
  driver: SyncSqliteDriver,
  scope: MemoryScope,
  visible: ReturnType<typeof createVisibilityChecker>,
  hits: Map<string, ScoredCandidate>,
  timeFilter: StructuredTimeFilter,
  effectiveAt: number,
  effectiveKnown: number,
  limit: number,
  excerptLimit: number
): { truncated: boolean } {
  let truncated = false;
  const rowCap = Math.max(40, limit * 4);
  for (const facts of [true, false]) {
    const table = facts ? "narrative_facts" : "originals";
    const { where, bound } = buildTimeClauses(facts, scope, timeFilter, effectiveAt, effectiveKnown);
    const sql = `SELECT r.* FROM ${table} r WHERE ${where.join(" AND ")} ORDER BY ${
      facts ? "r.valid_from DESC, r.created_at DESC" : "r.occurred_at DESC"
    } LIMIT ${MAX_FALLBACK_SCAN_ROWS + 1}`;
    let taken = 0;
    let rawScanned = 0;
    for (const raw of driver.prepare(sql).iterate<Record<string, unknown>>(...bound)) {
      rawScanned += 1;
      if (rawScanned > MAX_FALLBACK_SCAN_ROWS) {
        truncated = true;
        break;
      }
      if (!facts && timeFilter.mode === "events") {
        const calMatch = calendarIntersectsWindow(
          String(raw.metadata_json ?? ""),
          timeFilter.from,
          timeFilter.until
        );
        if (calMatch === false) continue;
        if (calMatch === null) {
          const occ = Number(raw.occurred_at);
          if (occ < timeFilter.from || occ >= timeFilter.until) continue;
        }
      }
      const id = String(facts ? raw.fact_id : raw.original_id);
      const refs = facts ? String(raw.citations_json) : JSON.stringify([{ originalId: id }]);
      const allowed = visible(refs);
      if (!allowed) continue;
      if (taken >= rowCap) {
        truncated = true;
        break;
      }
      const hitKey = `${facts ? "fact" : "original"}:${id}`;
      if (!hits.has(hitKey)) {
        hits.set(hitKey, {
          hit: buildHitFromRow(
            facts,
            raw,
            refs,
            allowed.map((s) => s.source_id),
            [],
            excerptLimit
          ),
          weight: computeRecencyWeight(facts, raw, effectiveAt),
          lexicalScore: 0.5,
          direct: true,
          primaryMatched: true,
          exact: false,
          matchedPrimary: 1,
          matchedExpansion: 0,
          rawRow: raw,
        });
      }
      taken += 1;
    }
  }
  return { truncated };
}

/**
 * Pure 3-table bi-temporal memory search with trigram FTS5, adaptive 2-char short-token FTS5
 * (Node UDF & Bun/WASM app-layer parity), 3-tier privacy visibility closure, stopword-aware
 * term extraction, and 1-hop bounded association expansion.
 */
export function searchMemoryDetailed(
  driver: SyncSqliteDriver,
  query: string,
  scope: MemoryScope,
  options?: SearchMemoryOptions
): MemorySearchDetailedResult {
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const parsedResult = parseMemorySearchQuery(query, { locale });
  if (!parsedResult.ok) {
    return {
      hits: [],
      truncated: false,
      structured: true,
      detail: "brief",
      error: parsedResult.error,
    };
  }
  const parsed: ParsedMemoryQuery = parsedResult.parsed;
  const now = scope.knownAt ?? Date.now();
  const limit = Math.max(1, Math.min(100, Math.trunc(scope.limit ?? 20)));
  const excerptLimit = parsed.detail === "brief" && parsed.structured ? 420 : 1200;

  if (parsed.overviewOnly) {
    const overview = buildMemoryOverview(driver, scope, {
      now,
      topic: parsed.topic,
      locale,
    });
    return {
      hits: [],
      truncated: overview.truncated,
      structured: true,
      detail: "overview",
      coverage: overview.coverage,
      overview,
    };
  }

  if (!parsed.text && parsed.terms.length === 0 && !parsed.time) {
    return {
      hits: [],
      truncated: false,
      structured: parsed.structured,
      detail: parsed.detail,
    };
  }

  const effectiveAt =
    parsed.time?.mode === "effective" || parsed.time?.mode === "asKnown"
      ? parsed.time.at
      : (scope.at ?? Date.now());
  const effectiveKnown = parsed.time?.mode === "asKnown" ? Math.min(now, parsed.time.knownAt) : now;
  const visible = createVisibilityChecker(driver, { ...scope, knownAt: effectiveKnown });
  const hits = new Map<string, ScoredCandidate>();
  let truncated = false;

  if (parsed.text) {
    const primaryTerms = extractHighSignalQueryTerms(parsed.text, { maxTerms: 10 });
    const res = runTermBranch(
      driver,
      scope,
      visible,
      hits,
      parsed.text,
      primaryTerms,
      true,
      parsed.time,
      effectiveAt,
      effectiveKnown,
      limit,
      excerptLimit
    );
    if (res.truncated) truncated = true;
  }

  for (const term of parsed.terms) {
    const expTerms = extractHighSignalQueryTerms(term, { maxTerms: 10 });
    if (!expTerms.length) continue;
    const res = runTermBranch(
      driver,
      scope,
      visible,
      hits,
      term,
      expTerms,
      !parsed.text,
      parsed.time,
      effectiveAt,
      effectiveKnown,
      limit,
      excerptLimit
    );
    if (res.truncated) truncated = true;
  }

  if (!parsed.text && parsed.terms.length === 0 && parsed.time) {
    const res = runTimeWindowOnlyScan(
      driver,
      scope,
      visible,
      hits,
      parsed.time,
      effectiveAt,
      effectiveKnown,
      limit,
      excerptLimit
    );
    if (res.truncated) truncated = true;
  }

  const shouldExpandRelated =
    hits.size > 0 &&
    (scope.includeRelated === true ||
      (scope.includeRelated !== false && parsed.structured && parsed.includeRelated));
  if (shouldExpandRelated) {
    expandOneHopAssociations(
      driver,
      scope,
      visible,
      hits,
      parsed.time,
      effectiveAt,
      effectiveKnown,
      excerptLimit
    );
  }

  const sorted = [...hits.values()].sort(
    (a, b) =>
      Number(b.direct) - Number(a.direct) ||
      Number(b.primaryMatched) - Number(a.primaryMatched) ||
      Number(b.exact) - Number(a.exact) ||
      b.matchedPrimary - a.matchedPrimary ||
      Number(a.hit.basisKind === "inferred") - Number(b.hit.basisKind === "inferred") ||
      b.lexicalScore * 0.65 + b.weight * 0.35 - (a.lexicalScore * 0.65 + a.weight * 0.35) ||
      Number(a.hit.kind === "original") - Number(b.hit.kind === "original") ||
      b.hit.at - a.hit.at ||
      a.hit.id.localeCompare(b.hit.id)
  );

  if (sorted.length > limit) truncated = true;
  const finalHits = sorted.slice(0, limit).map((x) => x.hit);
  const ns = resolveScopeNamespace(scope);
  const coverage = parsed.structured
    ? buildSourceCoverageSummary(driver, {
        domain: ns,
        external: Boolean(scope.externalModel ?? scope.external),
        now: effectiveKnown,
        truncated,
        projectId: scope.projectId,
        sourceIds: scope.sourceIds,
        checkedSources: scope.checkedSources,
        locale,
      })
    : undefined;

  return {
    hits: finalHits,
    truncated,
    structured: parsed.structured,
    detail: parsed.detail,
    coverage,
  };
}

export function searchMemory(
  driver: SyncSqliteDriver,
  query: string,
  scope: MemoryScope,
  options?: SearchMemoryOptions
): MemoryHit[] {
  return searchMemoryDetailed(driver, query, scope, options).hits;
}
