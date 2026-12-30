import type { ShortFtsOptions } from "../storage/AdaptiveShortFts.js";
import {
  type CitationRef,
  type FactRow,
  type Namespace,
  normalizeNamespace,
  type OriginalRow,
  PRINCIPAL_ORIGIN_CLASS,
  resolveScopeNamespace,
  type SourceCursorRow,
} from "../storage/MemoryPrimitives.js";
import type { SqlValue, SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import {
  type EntityAliasIndex,
  isValidSingleEmail,
  normalizeEntityKey,
  resolveEntityAliases,
} from "./EntityAliases.js";
import type { VisibilityScope } from "./EvidenceScope.js";
import type { StructuredTimeFilter } from "./SearchQuery.js";

export type AssociationReason = "same_thread" | "same_counterparty" | "shared_citation" | "same_work";

export interface MemoryHit {
  kind: "fact" | "original";
  id: string;
  title: string;
  text: string;
  citations: CitationRef[];
  sourceIds: string[];
  at: number;
  validUntil?: number;
  recordedAt?: number;
  recordedUntil?: number;
  factKind?: FactRow["fact_kind"];
  basisKind?: FactRow["basis_kind"];
  associationReason?: AssociationReason;
  matchedExpansionOnly?: boolean;
}

export interface ExtraAssociationSeed {
  citationsJson: string;
  reason: AssociationReason;
}

export interface MemoryScope extends VisibilityScope {
  /** Precomputed verified alias index scoped to the caller's visibility boundary. */
  aliasIndex?: EntityAliasIndex;
  /** Short-token FTS options (e.g. `{ namespace: "loomer" }`). */
  shortFtsOptions?: ShortFtsOptions;
  /** Optional host-injected association resolver (e.g. for proactive `work_items` edges). */
  extraAssociationResolver?: (seedOriginalId: string, scope: MemoryScope) => ExtraAssociationSeed[];
}

export interface ScoredCandidate {
  hit: MemoryHit;
  weight: number;
  lexicalScore: number;
  direct: boolean;
  primaryMatched: boolean;
  exact: boolean;
  matchedPrimary: number;
  matchedExpansion: number;
  rawRow?: Record<string, unknown>;
}

export type VisibilityChecker = (citationsJson: string) => SourceCursorRow[] | undefined;

export function excerpt(body: string, words: string[], maxLen = 1200): string {
  if (body.length <= maxLen) return body;
  const pos = words.map((word) => (word ? body.indexOf(word) : -1)).find((p) => p >= 0) ?? 0;
  const from = Math.max(0, pos - Math.min(300, Math.floor(maxLen / 4)));
  return (from ? "…" : "") + body.slice(from, from + maxLen) + (from + maxLen < body.length ? "…" : "");
}

export function calendarIntersectsWindow(metaJson: string, from: number, until: number): boolean | null {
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

export function buildTimeClauses(
  facts: boolean,
  scope: MemoryScope,
  timeFilter: StructuredTimeFilter | undefined,
  effectiveAt: number,
  effectiveKnown: number
): { where: string[]; bound: SqlValue[]; allowInactiveBeforeKnown: boolean } {
  const ns = resolveScopeNamespace(scope);
  const where = [
    "r.domain=?",
    facts
      ? "r.created_at<=?"
      : "r.observed_at<=? AND r.external_object<>'' AND r.origin_class<>'system' AND json_extract(r.metadata_json,'$.question') IS NOT 1",
  ];
  const bound: SqlValue[] = [ns, effectiveKnown];
  let allowInactiveBeforeKnown = false;

  if (scope.history) {
    return { where, bound, allowInactiveBeforeKnown: true };
  }

  if (timeFilter?.mode === "events") {
    if (facts) {
      const partial = `SELECT s.fact_id FROM narrative_facts s
        JOIN narrative_facts member ON member.superseded_by=s.fact_id
        WHERE s.domain=? AND s.supersession_key GLOB 'consolidated:*'
          AND s.created_at<=? AND (s.recorded_until IS NULL OR ?<s.recorded_until)
          AND (member.valid_from<? OR member.valid_from>=?)`;
      const params: SqlValue[] = [ns, effectiveKnown, effectiveKnown, timeFilter.from, timeFilter.until];
      where.push(`((r.recorded_until IS NULL OR ?<r.recorded_until) AND r.fact_id NOT IN (${partial})
        OR r.superseded_by IN (${partial}))
        AND r.valid_from<? AND (r.invalid_at IS NULL OR r.invalid_at>?)
        AND (r.fact_kind<>'event' OR r.invalid_at IS NOT NULL OR r.valid_from>=?)`);
      bound.push(effectiveKnown, ...params, ...params, timeFilter.until, timeFilter.from, timeFilter.from);
    } else {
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

export function buildHitFromRow(
  facts: boolean,
  row: Record<string, unknown>,
  refs: string,
  sourceIds: string[],
  highlightTerms: string[],
  excerptLimit: number
): MemoryHit {
  const id = String(facts ? row.fact_id : row.original_id);
  const stamp = Number(facts ? row.valid_from : row.occurred_at);
  const title = String(facts ? row.topic_key : row.title);
  const text = String(facts ? row.narrative : row.raw_text);
  const hit: MemoryHit = {
    kind: facts ? "fact" : "original",
    id,
    title,
    text: excerpt(text, highlightTerms, excerptLimit),
    citations: JSON.parse(refs) as CitationRef[],
    sourceIds,
    at: stamp,
  };
  if (facts) {
    hit.factKind = row.fact_kind as FactRow["fact_kind"];
    hit.basisKind = row.basis_kind as FactRow["basis_kind"];
    if (row.invalid_at !== null) hit.validUntil = Number(row.invalid_at);
    hit.recordedAt = Number(row.created_at);
    if (row.recorded_until !== null) hit.recordedUntil = Number(row.recorded_until);
  }
  return hit;
}

export function computeRecencyWeight(facts: boolean, row: Record<string, unknown>, at: number): number {
  const stamp = Number(facts ? row.valid_from : row.occurred_at);
  const ageDays = Math.max(0, (at - (facts ? Math.max(Number(row.created_at), stamp) : stamp)) / 86400000);
  const steady = facts && ["constraint", "decision", "preference"].includes(String(row.fact_kind));
  return steady ? 1 : 0.3 + 0.7 * 2 ** (-ageDays / 45);
}

function splitNormalizedRecipients(scopeText: string): string[] {
  if (!scopeText) return [];
  return scopeText
    .split(/[,;]/)
    .map((s) => normalizeEntityKey(s))
    .filter(Boolean);
}

/**
 * 1-hop bounded association expansion from visible direct hits only.
 * Traverses non-empty `thread_key`, cross-source `verified_alias` counterparty equivalence set,
 * shared fact citation edges (`narrative_facts`), and optional host-registered association resolvers.
 * Every associated record is re-checked against `visible()` and bi-temporal boundaries.
 */
export function expandOneHopAssociations(
  driver: SyncSqliteDriver,
  scope: MemoryScope,
  visible: VisibilityChecker,
  hits: Map<string, ScoredCandidate>,
  timeFilter: StructuredTimeFilter | undefined,
  effectiveAt: number,
  effectiveKnown: number,
  excerptLimit: number
): void {
  const MAX_ASSOCIATED = 6;
  const ns = resolveScopeNamespace(scope);
  let added = 0;

  const seedOriginals: Array<{
    id: string;
    sourceId: string;
    actorId: string;
    threadKey: string;
    originClass: string;
  }> = [];

  const origLookup = driver.prepare(
    "SELECT original_id, source_id, actor_id, thread_key, origin_class FROM originals WHERE original_id=? AND domain=?"
  );

  for (const candidate of hits.values()) {
    if (!candidate.direct || seedOriginals.length >= 4) continue;
    if (candidate.hit.kind === "original" && candidate.rawRow) {
      seedOriginals.push({
        id: candidate.hit.id,
        sourceId: String(candidate.rawRow.source_id ?? ""),
        actorId: String(candidate.rawRow.actor_id ?? ""),
        threadKey: String(candidate.rawRow.thread_key ?? ""),
        originClass: String(candidate.rawRow.origin_class ?? ""),
      });
    } else if (candidate.hit.kind === "fact") {
      const firstOrig = candidate.hit.citations.find((c) => c.originalId)?.originalId;
      if (firstOrig) {
        const row = origLookup.get<{
          original_id: string;
          source_id: string;
          actor_id: string;
          thread_key: string;
          origin_class: string;
        }>(firstOrig, ns);
        if (row && visible(JSON.stringify([{ originalId: row.original_id }]))) {
          seedOriginals.push({
            id: row.original_id,
            sourceId: row.source_id,
            actorId: row.actor_id,
            threadKey: row.thread_key,
            originClass: row.origin_class,
          });
        }
      }
    }
  }

  if (!seedOriginals.length) return;
  const aliasIndex =
    scope.aliasIndex ??
    resolveEntityAliases(driver, {
      domain: ns,
      external: Boolean(scope.externalModel ?? scope.external),
      sourceIds: scope.sourceIds,
      projectId: scope.projectId,
      now: effectiveKnown,
    });

  const { where, bound } = buildTimeClauses(false, scope, timeFilter, effectiveAt, effectiveKnown);
  const addOriginalRow = (row: Record<string, unknown>, reason: AssociationReason) => {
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

  const siblingFactStmt = driver.prepare(
    `SELECT citations_json FROM narrative_facts
     WHERE domain=? AND recorded_until IS NULL AND created_at<=?
       AND EXISTS(SELECT 1 FROM json_each(citations_json) WHERE json_extract(value,'$.originalId')=?)
     ORDER BY created_at DESC LIMIT 4`
  );
  const singleOrigStmt = driver.prepare(
    `SELECT r.* FROM originals r WHERE ${where.join(" AND ")} AND r.original_id=? LIMIT 1`
  );

  for (const seed of seedOriginals) {
    if (added >= MAX_ASSOCIATED) break;

    // 1. Same communication thread
    if (seed.threadKey) {
      const rows = driver
        .prepare(
          `SELECT r.* FROM originals r WHERE ${where.join(" AND ")} AND r.thread_key=? AND r.original_id<>? ORDER BY r.occurred_at DESC LIMIT 4`
        )
        .all<Record<string, unknown>>(...bound, seed.threadKey, seed.id);
      for (const row of rows) addOriginalRow(row, "same_thread");
    }

    // 2. Same counterparty & verified cross-source aliases
    if (added < MAX_ASSOCIATED && seed.actorId && seed.originClass !== PRINCIPAL_ORIGIN_CLASS) {
      if (seed.sourceId) {
        const sameSourceRows = driver
          .prepare(
            `SELECT r.* FROM originals r WHERE ${where.join(" AND ")} AND r.source_id=? AND r.actor_id=? AND r.original_id<>? ORDER BY r.occurred_at DESC LIMIT 4`
          )
          .all<Record<string, unknown>>(...bound, seed.sourceId, seed.actorId, seed.id);
        for (const row of sameSourceRows) addOriginalRow(row, "same_counterparty");
      }
      if (added < MAX_ASSOCIATED) {
        const verifiedIds = aliasIndex.verifiedCounterpartyIdsOf(seed.actorId);
        if (verifiedIds.size > 1 || (verifiedIds.size === 1 && isValidSingleEmail(seed.actorId))) {
          const verifiedList = [...verifiedIds];
          const idJson = JSON.stringify(verifiedList);
          const actorMatchRows = driver
            .prepare(
              `SELECT r.* FROM originals r WHERE ${where.join(" AND ")}
               AND lower(r.actor_id) IN (SELECT value FROM json_each(?))
               AND r.original_id<>? ORDER BY r.occurred_at DESC LIMIT 4`
            )
            .all<Record<string, unknown>>(...bound, idJson, seed.id);
          for (const row of actorMatchRows) addOriginalRow(row, "same_counterparty");

          if (added < MAX_ASSOCIATED && verifiedList.length > 0) {
            const rcptCond = verifiedList.map(() => "instr(lower(r.recipient_scope),?)>0").join(" OR ");
            const rcptCandidates = driver
              .prepare(
                `SELECT r.* FROM originals r WHERE ${where.join(" AND ")}
                 AND r.recipient_scope<>'' AND (${rcptCond})
                 AND r.original_id<>? ORDER BY r.occurred_at DESC LIMIT 12`
              )
              .all<Record<string, unknown>>(...bound, ...verifiedList, seed.id);
            let rcptAdded = 0;
            for (const row of rcptCandidates) {
              if (added >= MAX_ASSOCIATED || rcptAdded >= 4) break;
              const tokens = splitNormalizedRecipients(String(row.recipient_scope ?? ""));
              if (tokens.some((tok) => verifiedIds.has(tok))) {
                const before = added;
                addOriginalRow(row, "same_counterparty");
                if (added > before) rcptAdded += 1;
              }
            }
          }
        }
      }
    }

    // 3. Optional host-injected association edges (e.g. shared work_items in proactive runtimes)
    if (added < MAX_ASSOCIATED && scope.extraAssociationResolver) {
      for (const edge of scope.extraAssociationResolver(seed.id, scope)) {
        if (added >= MAX_ASSOCIATED) break;
        if (!visible(edge.citationsJson)) continue;
        let cites: CitationRef[];
        try {
          cites = JSON.parse(edge.citationsJson) as CitationRef[];
        } catch {
          continue;
        }
        for (const c of cites) {
          if (!c.originalId || c.originalId === seed.id || added >= MAX_ASSOCIATED) continue;
          const row = singleOrigStmt.get<Record<string, unknown>>(...bound, c.originalId);
          if (row) addOriginalRow(row, edge.reason);
        }
      }
    }

    // 4. Pure 3-table 1-hop citation graph expansion via shared narrative_facts
    if (added < MAX_ASSOCIATED) {
      const siblingFacts = siblingFactStmt.all<{ citations_json: string }>(ns, effectiveKnown, seed.id);
      for (const sf of siblingFacts) {
        if (added >= MAX_ASSOCIATED) break;
        if (!visible(sf.citations_json)) continue;
        let cites: CitationRef[];
        try {
          cites = JSON.parse(sf.citations_json) as CitationRef[];
        } catch {
          continue;
        }
        for (const c of cites) {
          if (!c.originalId || c.originalId === seed.id || added >= MAX_ASSOCIATED) continue;
          const row = singleOrigStmt.get<Record<string, unknown>>(...bound, c.originalId);
          if (row) addOriginalRow(row, "shared_citation");
        }
      }
    }
  }
}

const DAY_MS = 86400000;

export type OriginalWithCategory = OriginalRow & { category?: string };

/**
 * Deterministic SQL counter-evidence Slot A (pure 3-table query, up to 6 originals):
 * 1) Recent 7-day principal (`origin_class = 'owner'`) replies on the same `thread_key` or to any `verified_alias` counterparty;
 * 2) Latest up to 3 post-`occurred_at` replies on the same communication `thread_key`.
 */
export function queryCounterEvidenceOriginals(
  driver: SyncSqliteDriver,
  options: {
    domain: Namespace;
    namespace?: Namespace;
    now: number;
    pending: readonly OriginalWithCategory[];
    aliasIndex: EntityAliasIndex;
    background: boolean;
    allowedDedicatedSources?: ReadonlySet<string>;
    maxResults?: number;
  }
): OriginalWithCategory[] {
  const domain = normalizeNamespace(options.namespace ?? options.domain);
  const { now, pending, aliasIndex, background, allowedDedicatedSources } = options;
  const maxResults = options.maxResults ?? 6;
  if (!pending.length || maxResults <= 0) return [];

  const pendingIds = new Set(pending.map((p) => p.original_id));
  const threadMinOccurred = new Map<string, number>();
  const verifiedTargets = new Set<string>();
  const verifiedCounterpartyIds = new Set<string>();

  for (const p of pending) {
    if (p.thread_key && p.category !== "workspace" && p.category !== "agent_decision") {
      const prev = threadMinOccurred.get(p.thread_key);
      if (prev === undefined || p.occurred_at < prev) {
        threadMinOccurred.set(p.thread_key, p.occurred_at);
      }
    }
    if (p.actor_id && p.origin_class !== PRINCIPAL_ORIGIN_CLASS) {
      for (const alias of aliasIndex.verifiedAliasesOf(p.actor_id)) {
        verifiedTargets.add(alias);
      }
      for (const cpId of aliasIndex.verifiedCounterpartyIdsOf(p.actor_id)) {
        verifiedCounterpartyIds.add(cpId);
      }
    }
  }

  if (!threadMinOccurred.size && !verifiedTargets.size) return [];

  const sourceStateClause = background
    ? "s.collection_state='active'"
    : "s.collection_state NOT IN ('removed','restored')";
  const dedicatedFilterSql = allowedDedicatedSources
    ? " AND o.source_id IN (SELECT value FROM json_each(?))"
    : "";
  const dedicatedJson = allowedDedicatedSources ? JSON.stringify([...allowedDedicatedSources]) : null;
  const out: OriginalWithCategory[] = [];
  const seen = new Set<string>();

  const accept = (row: OriginalWithCategory): boolean => {
    if (out.length >= maxResults) return false;
    if (!row.active || pendingIds.has(row.original_id) || seen.has(row.original_id)) return false;
    if (allowedDedicatedSources && !allowedDedicatedSources.has(row.source_id)) return false;
    seen.add(row.original_id);
    out.push(row);
    return true;
  };

  const verifiedDmThreads = new Set<string>();
  if (verifiedCounterpartyIds.size > 0) {
    const dmArgs: SqlValue[] = [domain, now];
    if (dedicatedJson) dmArgs.push(dedicatedJson);
    dmArgs.push(JSON.stringify([...verifiedCounterpartyIds]), now);
    const dmRows = driver
      .prepare(
        `SELECT o.thread_key
         FROM originals o
         JOIN sources_cursor s USING(source_id)
         WHERE o.domain=? AND o.domain=s.domain
           AND s.access_tier='full' AND ${sourceStateClause} AND s.category IN ('cli','mcp')
           AND o.active=1 AND o.external_object<>'' AND o.thread_key<>''
           AND o.origin_class='direct' AND o.observed_at<=?${dedicatedFilterSql}
           AND lower(o.actor_id) IN (SELECT value FROM json_each(?))
           AND (
             SELECT COUNT(DISTINCT lower(o2.actor_id))
             FROM originals o2
             WHERE o2.domain=o.domain AND o2.thread_key=o.thread_key
               AND o2.active=1 AND o2.external_object<>''
               AND o2.origin_class NOT IN ('owner','system')
               AND o2.observed_at<=?
               AND o2.actor_id<>''
           ) <= 1
         GROUP BY o.thread_key`
      )
      .all<{ thread_key: string }>(...dmArgs);
    for (const tr of dmRows) {
      if (tr.thread_key) verifiedDmThreads.add(tr.thread_key);
    }
  }

  const cutoff7d = now - 7 * DAY_MS;
  const principalArgs: SqlValue[] = [domain, PRINCIPAL_ORIGIN_CLASS, cutoff7d, now, now];
  if (dedicatedJson) principalArgs.push(dedicatedJson);
  const principalRows = driver
    .prepare(
      `SELECT o.*, s.category
       FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.domain=? AND o.domain=s.domain
         AND s.access_tier='full' AND ${sourceStateClause} AND s.category IN ('mail','sent','cli','mcp')
         AND o.active=1 AND o.external_object<>''
         AND o.ingest_status NOT IN ('pending','system_ignored')
         AND o.origin_class=?
         AND o.occurred_at>=? AND o.occurred_at<=? AND o.observed_at<=?${dedicatedFilterSql}
       ORDER BY o.occurred_at DESC
       LIMIT 64`
    )
    .all<OriginalWithCategory>(...principalArgs);

  for (const row of principalRows) {
    if (out.length >= maxResults) break;
    const sameThread = Boolean(row.thread_key && threadMinOccurred.has(row.thread_key));
    const sameDmThread = Boolean(row.thread_key && verifiedDmThreads.has(row.thread_key));
    const rcptMatched =
      verifiedTargets.size > 0 &&
      splitNormalizedRecipients(row.recipient_scope).some((rcpt) => verifiedTargets.has(rcpt));
    if (sameThread || sameDmThread || rcptMatched) {
      accept(row);
    }
  }

  if (out.length < maxResults && threadMinOccurred.size > 0) {
    const threadStmt = driver.prepare(
      `SELECT o.*, s.category
       FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.domain=? AND o.domain=s.domain
         AND s.access_tier='full' AND ${sourceStateClause} AND s.category IN ('mail','sent','cli','mcp')
         AND o.active=1 AND o.external_object<>''
         AND o.ingest_status NOT IN ('pending','system_ignored')
         AND o.origin_class<>'system'
         AND o.thread_key=? AND o.occurred_at>=? AND o.occurred_at<=? AND o.observed_at<=?${dedicatedFilterSql}
       ORDER BY (o.occurred_at>?) DESC, o.occurred_at DESC
       LIMIT 4`
    );
    for (const [threadKey, minAt] of threadMinOccurred.entries()) {
      if (out.length >= maxResults) break;
      const args: SqlValue[] = [domain, threadKey, minAt, now, now];
      if (dedicatedJson) args.push(dedicatedJson);
      args.push(minAt);
      const rows = threadStmt.all<OriginalWithCategory>(...args);
      let perThread = 0;
      for (const row of rows) {
        if (out.length >= maxResults || perThread >= 3) break;
        if (accept(row)) perThread += 1;
      }
    }
  }

  return out;
}
