import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { LiteDomain, LiteFact, LiteSource } from "./LoomLiteDb.js";
import { buildSourceCoverageSummary, type SourceCoverageSummary } from "./LoomCoverageSummary.js";
import { buildProjectOverview, type ProjectOverviewProjection } from "./LoomProjectOverview.js";
import { parseLoomSearchQuery, type ParsedLoomQuery, type StructuredTimeFilter } from "./LoomSearchQuery.js";
import { ensureShortFts, prepareShortFts, twoCharQueryToken } from "./LoomShortFts.js";
export { prepareShortFts };

export interface LiteScope {
  domain: LiteDomain;
  sourceIds?: readonly string[];
  projectId?: string;
  external?: boolean;
  at?: number;
  knownAt?: number;
  history?: boolean;
  limit?: number;
  checkedSources?: readonly string[];
}
export interface LiteCitation {
  originalId?: string;
  factId?: string;
  sourceId?: string;
  quote?: string;
  start?: number;
  end?: number;
}
export interface LiteHit {
  kind: "fact" | "original";
  id: string;
  title: string;
  text: string;
  citations: LiteCitation[];
  sourceIds: string[];
  at: number;
  validUntil?: number;
  recordedAt?: number;
  recordedUntil?: number;
  factKind?: LiteFact["fact_kind"];
  basisKind?: LiteFact["basis_kind"];
  associationReason?: "same_thread" | "same_counterparty" | "same_work";
  matchedExpansionOnly?: boolean;
}
export interface LiteSearchDetailedResult {
  hits: LiteHit[];
  truncated: boolean;
  structured: boolean;
  detail: "brief" | "overview";
  error?: string;
  coverage?: SourceCoverageSummary;
  overview?: ProjectOverviewProjection;
}

export function sourceVisible(source: LiteSource, scope: LiteScope) {
  if (source.domain !== scope.domain || source.collection_state === "removed") return false;
  if (scope.sourceIds && !scope.sourceIds.includes(source.source_id)) return false;
  if (scope.projectId !== undefined && source.project_scope_id !== scope.projectId) return false;
  if (scope.external && (source.access_tier !== "full" || source.collection_state === "restored"))
    return false;
  return true;
}

// A derived item is available only when each independent input is available.
// Keep memoization within a read. Changing grants in the next transaction must take effect immediately.
function visibility(db: DatabaseSync, scope: LiteScope) {
  const source = db.prepare("SELECT * FROM sources_cursor WHERE source_id=?");
  const original = db.prepare(
    "SELECT source_id FROM originals WHERE original_id=? AND domain=? AND external_object<>''"
  );
  const fact = db.prepare("SELECT citations_json FROM narrative_facts WHERE fact_id=? AND domain=?");
  const grants = new Map<string, LiteSource>();
  const allowed = (id: string) => {
    if (!grants.has(id)) {
      const s = source.get(id) as LiteSource | undefined;
      if (s && sourceVisible(s, scope)) grants.set(id, s);
    }
    return grants.get(id);
  };
  return (json: string) => {
    const unique = new Map<string, LiteSource>();
    const queue = [json];
    const seen = new Set<string>();
    while (queue.length) {
      let refs: LiteCitation[];
      try {
        refs = JSON.parse(queue.pop()!);
      } catch {
        return;
      }
      if (
        !Array.isArray(refs) ||
        (!refs.length && (scope.external || scope.projectId !== undefined || scope.sourceIds !== undefined))
      )
        return;
      for (const ref of refs) {
        if (!ref || !(ref.originalId || ref.factId || ref.sourceId)) return;
        if (ref.factId) {
          if (typeof ref.factId !== "string") return;
          if (!seen.has(ref.factId)) {
            const row = fact.get(ref.factId, scope.domain);
            if (typeof row?.citations_json !== "string") return;
            seen.add(ref.factId);
            queue.push(row.citations_json);
          }
        }
        if (ref.originalId) {
          if (typeof ref.originalId !== "string") return;
          const s = original.get(ref.originalId, scope.domain)?.source_id;
          if (typeof s !== "string" || (ref.sourceId && ref.sourceId !== s)) return;
          const grant = allowed(s);
          if (!grant) return;
          unique.set(s, grant);
        } else if (ref.sourceId) {
          if (typeof ref.sourceId !== "string") return;
          const grant = allowed(ref.sourceId);
          if (!grant) return;
          unique.set(ref.sourceId, grant);
        }
      }
    }
    if (!unique.size && (scope.external || scope.projectId !== undefined || seen.size)) return;
    return [...unique.values()];
  };
}
export function isVisible(db: DatabaseSync, citationsJson: string, scope: LiteScope): boolean {
  return visibility(db, scope)(citationsJson) !== undefined;
}
export function citedSources(db: DatabaseSync, citationsJson: string, scope: LiteScope) {
  return visibility(db, scope)(citationsJson);
}

const wordSegments = new Intl.Segmenter("zh-CN", { granularity: "word" });
const MAX_FALLBACK_SCAN_ROWS = 2500;

function excerpt(body: string, words: string[], maxLen = 1200) {
  if (body.length <= maxLen) return body;
  const pos = words.map((word) => (word ? body.indexOf(word) : -1)).find((p) => p >= 0) ?? 0;
  const from = Math.max(0, pos - Math.min(300, Math.floor(maxLen / 4)));
  return (from ? "…" : "") + body.slice(from, from + maxLen) + (from + maxLen < body.length ? "…" : "");
}

function segmentTerms(phrase: string): string[] {
  const clean = phrase.trim().slice(0, 256);
  if (!clean) return [];
  const terms = [clean];
  if ([...clean].length >= 4) {
    for (const { segment, isWordLike } of wordSegments.segment(clean)) {
      if (isWordLike && [...segment].length >= 2 && !terms.includes(segment)) terms.push(segment);
      if (terms.length >= 10) break;
    }
  }
  return terms;
}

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

function calendarIntersectsWindow(metaJson: string, from: number, until: number): boolean | null {
  if (!metaJson || !metaJson.includes("calendar")) return null;
  try {
    const meta = JSON.parse(metaJson) as { calendar?: { start?: string; end?: string; cancelled?: boolean } };
    if (!meta?.calendar || meta.calendar.cancelled) return meta?.calendar ? false : null;
    const start = Date.parse(String(meta.calendar.start ?? ""));
    const end = Date.parse(String(meta.calendar.end ?? ""));
    if (!Number.isFinite(start)) return null;
    const effectiveEnd = Number.isFinite(end) && end > start ? end : start + 1;
    return start < until && effectiveEnd > from;
  } catch {
    return null;
  }
}

interface ScoredCandidate {
  hit: LiteHit;
  weight: number;
  lexicalScore: number;
  direct: boolean;
  primaryMatched: boolean;
  exact: boolean;
  matchedPrimary: number;
  matchedExpansion: number;
  rawRow?: Record<string, unknown>;
}

function buildTimeClauses(
  facts: boolean,
  scope: LiteScope,
  timeFilter: StructuredTimeFilter | undefined,
  effectiveAt: number,
  effectiveKnown: number
): { where: string[]; bound: SQLInputValue[]; allowInactiveBeforeKnown: boolean } {
  const where = [
    "r.domain=?",
    facts
      ? "r.created_at<=?"
      : "r.observed_at<=? AND r.external_object<>'' AND r.origin_class<>'system' AND json_extract(r.metadata_json,'$.question') IS NOT 1",
  ];
  const bound: SQLInputValue[] = [scope.domain, effectiveKnown];
  let allowInactiveBeforeKnown = false;

  if (scope.history) {
    return { where, bound, allowInactiveBeforeKnown: true };
  }

  if (timeFilter?.mode === "events") {
    if (facts) {
      where.push(
        "(r.recorded_until IS NULL OR ?<r.recorded_until) AND r.valid_from<? AND (r.invalid_at IS NULL OR r.invalid_at>?)"
      );
      bound.push(effectiveKnown, timeFilter.until, timeFilter.from);
    } else {
      // Calendar items may have occurred_at outside their actual event range; filter them accurately in JS.
      where.push(
        "r.active=1 AND ((r.occurred_at>=? AND r.occurred_at<?) OR json_type(r.metadata_json,'$.calendar')='object')"
      );
      bound.push(timeFilter.from, timeFilter.until);
    }
    return { where, bound, allowInactiveBeforeKnown };
  }

  if (timeFilter?.mode === "asKnown") {
    allowInactiveBeforeKnown = true;
    if (facts) {
      where.push(
        "(r.recorded_until IS NULL OR ?<r.recorded_until) AND r.valid_from<=? AND (r.invalid_at IS NULL OR ?<r.invalid_at)"
      );
      bound.push(effectiveKnown, effectiveAt, effectiveAt);
    } else {
      where.push(
        "(r.active=1 OR coalesce(json_extract(r.metadata_json,'$.retiredAt'),0)>?) AND r.occurred_at<=?"
      );
      bound.push(effectiveKnown, effectiveAt);
    }
    return { where, bound, allowInactiveBeforeKnown };
  }

  // Default or timeFilter.mode === "effective"
  if (facts) {
    where.push(
      "(r.recorded_until IS NULL OR ?<r.recorded_until) AND r.valid_from<=? AND (r.invalid_at IS NULL OR ?<r.invalid_at)"
    );
    bound.push(effectiveKnown, effectiveAt, effectiveAt);
  } else {
    where.push("r.active=1 AND r.occurred_at<=?");
    bound.push(effectiveAt);
  }
  return { where, bound, allowInactiveBeforeKnown };
}

function buildHitFromRow(
  facts: boolean,
  row: Record<string, unknown>,
  refs: string,
  sourceIds: string[],
  highlightTerms: string[],
  excerptLimit: number
): LiteHit {
  const id = String(facts ? row.fact_id : row.original_id);
  const stamp = Number(facts ? row.valid_from : row.occurred_at);
  const title = String(facts ? row.topic_key : row.title);
  const text = String(facts ? row.narrative : row.raw_text);
  const hit: LiteHit = {
    kind: facts ? "fact" : "original",
    id,
    title,
    text: excerpt(text, highlightTerms, excerptLimit),
    citations: JSON.parse(refs),
    sourceIds,
    at: stamp,
  };
  if (facts) {
    hit.factKind = row.fact_kind as LiteFact["fact_kind"];
    hit.basisKind = row.basis_kind as LiteFact["basis_kind"];
    if (row.invalid_at !== null) hit.validUntil = Number(row.invalid_at);
    hit.recordedAt = Number(row.created_at);
    if (row.recorded_until !== null) hit.recordedUntil = Number(row.recorded_until);
  }
  return hit;
}

function computeRecencyWeight(facts: boolean, row: Record<string, unknown>, at: number): number {
  const stamp = Number(facts ? row.valid_from : row.occurred_at);
  const ageDays = Math.max(0, (at - (facts ? Math.max(Number(row.created_at), stamp) : stamp)) / 86400000);
  const steady = facts && ["constraint", "decision", "preference"].includes(String(row.fact_kind));
  return steady ? 1 : 0.3 + 0.7 * 2 ** (-ageDays / 45);
}

function runTermBranch(
  db: DatabaseSync,
  scope: LiteScope,
  visible: ReturnType<typeof visibility>,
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
    ensureShortFts(db, terms);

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
      const params: SQLInputValue[] =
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
      for (const raw of db.prepare(sql).iterate(...queryArgs)) {
        scannedRows += 1;
        const row = raw as Record<string, unknown>;
        if (!facts && timeFilter?.mode === "events") {
          const calMatch = calendarIntersectsWindow(
            String(row.metadata_json ?? ""),
            timeFilter.from,
            timeFilter.until
          );
          if (calMatch === false) continue;
          if (calMatch === null) {
            const occ = Number(row.occurred_at);
            if (occ < timeFilter.from || occ >= timeFilter.until) continue;
          }
        }
        const id = String(facts ? row.fact_id : row.original_id);
        const refs = facts ? String(row.citations_json) : JSON.stringify([{ originalId: id }]);
        const allowed = visible(refs);
        if (!allowed) continue;

        const values = fields.map((f) => String(row[f] ?? "").toLowerCase());
        const matchedWords = terms.filter((t) => values.some((v) => v.includes(t.toLowerCase())));
        const occurrences = countOccurrences(values, matchedWords.length ? matchedWords : words);
        const lexicalScore =
          mode === "trigram"
            ? 1 / (1 + branchRank * 0.35)
            : Math.min(1, 0.4 + 0.12 * Math.max(1, occurrences));
        branchRank += 1;

        const hitKey = `${facts ? "fact" : "original"}:${id}`;
        const existing = hits.get(hitKey);
        const weight = computeRecencyWeight(facts, row, effectiveAt);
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
            row,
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
            rawRow: row,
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
          const overflowProbe = db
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
  db: DatabaseSync,
  scope: LiteScope,
  visible: ReturnType<typeof visibility>,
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
    for (const raw of db.prepare(sql).iterate(...bound)) {
      rawScanned += 1;
      if (rawScanned > MAX_FALLBACK_SCAN_ROWS) {
        truncated = true;
        break;
      }
      const row = raw as Record<string, unknown>;
      if (!facts && timeFilter.mode === "events") {
        const calMatch = calendarIntersectsWindow(
          String(row.metadata_json ?? ""),
          timeFilter.from,
          timeFilter.until
        );
        if (calMatch === false) continue;
        if (calMatch === null) {
          const occ = Number(row.occurred_at);
          if (occ < timeFilter.from || occ >= timeFilter.until) continue;
        }
      }
      const id = String(facts ? row.fact_id : row.original_id);
      const refs = facts ? String(row.citations_json) : JSON.stringify([{ originalId: id }]);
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
            row,
            refs,
            allowed.map((s) => s.source_id),
            [],
            excerptLimit
          ),
          weight: computeRecencyWeight(facts, row, effectiveAt),
          lexicalScore: 0.5,
          direct: true,
          primaryMatched: true,
          exact: false,
          matchedPrimary: 1,
          matchedExpansion: 0,
          rawRow: row,
        });
      }
      taken += 1;
    }
  }
  return { truncated };
}

/**
 * 1-hop bounded association expansion from visible direct hits only.
 * Traverses same-source verified actor identity, non-empty thread_key, or shared active work.
 * Every associated record is re-checked against `visible()` and time boundaries.
 */
function expandOneHopAssociations(
  db: DatabaseSync,
  scope: LiteScope,
  visible: ReturnType<typeof visibility>,
  hits: Map<string, ScoredCandidate>,
  timeFilter: StructuredTimeFilter | undefined,
  effectiveAt: number,
  effectiveKnown: number,
  excerptLimit: number
): void {
  const MAX_ASSOCIATED = 6;
  let added = 0;
  const seedOriginals: Array<{ id: string; sourceId: string; actorId: string; threadKey: string }> = [];
  const origLookup = db.prepare(
    "SELECT original_id, source_id, actor_id, thread_key FROM originals WHERE original_id=? AND domain=?"
  );

  for (const candidate of hits.values()) {
    if (!candidate.direct || seedOriginals.length >= 4) continue;
    if (candidate.hit.kind === "original" && candidate.rawRow) {
      seedOriginals.push({
        id: candidate.hit.id,
        sourceId: String(candidate.rawRow.source_id ?? ""),
        actorId: String(candidate.rawRow.actor_id ?? ""),
        threadKey: String(candidate.rawRow.thread_key ?? ""),
      });
    } else if (candidate.hit.kind === "fact") {
      const firstOrig = candidate.hit.citations.find((c) => c.originalId)?.originalId;
      if (firstOrig) {
        const row = origLookup.get(firstOrig, scope.domain) as
          | { original_id: string; source_id: string; actor_id: string; thread_key: string }
          | undefined;
        if (row && visible(JSON.stringify([{ originalId: row.original_id }]))) {
          seedOriginals.push({
            id: row.original_id,
            sourceId: row.source_id,
            actorId: row.actor_id,
            threadKey: row.thread_key,
          });
        }
      }
    }
  }

  const { where, bound } = buildTimeClauses(false, scope, timeFilter, effectiveAt, effectiveKnown);
  const addOriginalRow = (
    row: Record<string, unknown>,
    reason: NonNullable<LiteHit["associationReason"]>
  ) => {
    if (added >= MAX_ASSOCIATED) return;
    const id = String(row.original_id);
    const hitKey = `original:${id}`;
    if (hits.has(hitKey)) return;
    if (timeFilter?.mode === "events") {
      const calMatch = calendarIntersectsWindow(
        String(row.metadata_json ?? ""),
        timeFilter.from,
        timeFilter.until
      );
      if (calMatch === false) return;
      if (calMatch === null) {
        const occ = Number(row.occurred_at);
        if (occ < timeFilter.from || occ >= timeFilter.until) return;
      }
    }
    const refs = JSON.stringify([{ originalId: id }]);
    const allowed = visible(refs);
    if (!allowed) return;
    const hit = buildHitFromRow(
      false,
      row,
      refs,
      allowed.map((s) => s.source_id),
      [],
      excerptLimit
    );
    hit.associationReason = reason;
    hits.set(hitKey, {
      hit,
      weight: computeRecencyWeight(false, row, effectiveAt),
      lexicalScore: 0.2,
      direct: false,
      primaryMatched: false,
      exact: false,
      matchedPrimary: 0,
      matchedExpansion: 0,
    });
    added += 1;
  };

  for (const seed of seedOriginals) {
    if (added >= MAX_ASSOCIATED) break;
    if (seed.threadKey) {
      const rows = db
        .prepare(
          `SELECT r.* FROM originals r WHERE ${where.join(" AND ")} AND r.thread_key=? AND r.original_id<>? ORDER BY r.occurred_at DESC LIMIT 4`
        )
        .all(...bound, seed.threadKey, seed.id) as Record<string, unknown>[];
      for (const row of rows) addOriginalRow(row, "same_thread");
    }
    if (added < MAX_ASSOCIATED && seed.sourceId && seed.actorId) {
      const rows = db
        .prepare(
          `SELECT r.* FROM originals r WHERE ${where.join(" AND ")} AND r.source_id=? AND r.actor_id=? AND r.original_id<>? ORDER BY r.occurred_at DESC LIMIT 4`
        )
        .all(...bound, seed.sourceId, seed.actorId, seed.id) as Record<string, unknown>[];
      for (const row of rows) addOriginalRow(row, "same_counterparty");
    }
    if (added < MAX_ASSOCIATED) {
      const siblingWork = db
        .prepare(
          `SELECT citations_json FROM work_items WHERE domain=? AND progress_state NOT IN ('cancelled')
           AND EXISTS(SELECT 1 FROM json_each(citations_json) WHERE json_extract(value,'$.originalId')=?) LIMIT 3`
        )
        .all(scope.domain, seed.id) as Array<{ citations_json: string }>;
      for (const w of siblingWork) {
        if (!visible(w.citations_json)) continue;
        const cites = JSON.parse(w.citations_json) as LiteCitation[];
        for (const c of cites) {
          if (!c.originalId || c.originalId === seed.id || added >= MAX_ASSOCIATED) continue;
          const row = db
            .prepare(`SELECT r.* FROM originals r WHERE ${where.join(" AND ")} AND r.original_id=? LIMIT 1`)
            .get(...bound, c.originalId) as Record<string, unknown> | undefined;
          if (row) addOriginalRow(row, "same_work");
        }
      }
    }
  }
}

export function searchLoomDetailed(
  db: DatabaseSync,
  query: string,
  scope: LiteScope
): LiteSearchDetailedResult {
  const parsedResult = parseLoomSearchQuery(query);
  if (!parsedResult.ok) {
    return {
      hits: [],
      truncated: false,
      structured: true,
      detail: "brief",
      error: parsedResult.error,
    };
  }
  const parsed: ParsedLoomQuery = parsedResult.parsed;
  const now = scope.knownAt ?? Date.now();
  const limit = Math.max(1, Math.min(100, Math.trunc(scope.limit ?? 20)));
  const excerptLimit = parsed.detail === "brief" && parsed.structured ? 420 : 1200;

  if (parsed.overviewOnly) {
    const checkVisible = visibility(db, scope);
    const overview = buildProjectOverview(db, {
      domain: scope.domain,
      external: Boolean(scope.external),
      now,
      projectId: scope.projectId,
      topic: parsed.topic,
      sourceIds: scope.sourceIds,
      checkedSources: scope.checkedSources,
      isVisible: (json) => checkVisible(json) !== undefined,
    });
    return {
      hits: [],
      truncated: false,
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
  const effectiveKnown =
    parsed.time?.mode === "asKnown" ? parsed.time.knownAt : (scope.knownAt ?? Date.now());
  const visible = visibility(db, scope);
  const hits = new Map<string, ScoredCandidate>();
  let truncated = false;

  if (parsed.text) {
    const primaryTerms = segmentTerms(parsed.text);
    const res = runTermBranch(
      db,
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
    const expTerms = segmentTerms(term);
    if (!expTerms.length) continue;
    const res = runTermBranch(
      db,
      scope,
      visible,
      hits,
      term,
      expTerms,
      !parsed.text, // If no primary text was given, treat explicit terms as direct matches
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
      db,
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

  if (parsed.structured && parsed.includeRelated && hits.size > 0) {
    expandOneHopAssociations(
      db,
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
  const coverage = parsed.structured
    ? buildSourceCoverageSummary(db, {
        domain: scope.domain,
        external: Boolean(scope.external),
        now: effectiveKnown,
        truncated,
        projectId: scope.projectId,
        sourceIds: scope.sourceIds,
        checkedSources: scope.checkedSources,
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

export function searchLoom(db: DatabaseSync, query: string, scope: LiteScope): LiteHit[] {
  return searchLoomDetailed(db, query, scope).hits;
}
