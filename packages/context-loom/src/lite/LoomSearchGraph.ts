import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  buildHitFromRow as loomerBuildHitFromRow,
  buildTimeClauses as loomerBuildTimeClauses,
  calendarIntersectsWindow,
  computeRecencyWeight,
  excerpt,
  expandOneHopAssociations as loomerExpandOneHopAssociations,
  type MemoryScope,
  queryCounterEvidenceOriginals as loomerQueryCounterEvidenceOriginals,
  type ScoredCandidate as LoomerScoredCandidate,
} from "@loomer/core/memory";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import type { EntityAliasIndex } from "./LoomEntityAliases.js";
import type { LiteSource } from "./LoomLiteDb.js";
import type { LiteHit, LiteScope } from "./LoomSearch.js";
import type { StructuredTimeFilter } from "./LoomSearchQuery.js";
import { cachedNodeSqliteDriver } from "./LoomShortFts.js";
import type { Original, Work } from "./LoomWork.js";

export interface ScoredCandidate {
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

export type VisibilityChecker = (citationsJson: string) => LiteSource[] | undefined;

export { calendarIntersectsWindow, computeRecencyWeight, excerpt };

export function buildTimeClauses(
  facts: boolean,
  scope: LiteScope,
  timeFilter: StructuredTimeFilter | undefined,
  effectiveAt: number,
  effectiveKnown: number
): { where: string[]; bound: SQLInputValue[]; allowInactiveBeforeKnown: boolean } {
  return loomerBuildTimeClauses(facts, scope, timeFilter, effectiveAt, effectiveKnown);
}

export function buildHitFromRow(
  facts: boolean,
  row: Record<string, unknown>,
  refs: string,
  sourceIds: string[],
  highlightTerms: string[],
  excerptLimit: number
): LiteHit {
  return loomerBuildHitFromRow(facts, row, refs, sourceIds, highlightTerms, excerptLimit) as LiteHit;
}

export function expandOneHopAssociations(
  db: DatabaseSync,
  scope: LiteScope,
  visible: VisibilityChecker,
  hits: Map<string, ScoredCandidate>,
  timeFilter: StructuredTimeFilter | undefined,
  effectiveAt: number,
  effectiveKnown: number,
  excerptLimit: number
): void {
  const workEdgeStmt = db.prepare(
    `SELECT citations_json FROM work_items WHERE domain=? AND progress_state NOT IN ('cancelled')
     AND EXISTS(SELECT 1 FROM json_each(citations_json) WHERE json_extract(value,'$.originalId')=?) LIMIT 3`
  );
  const adaptedScope: MemoryScope = {
    ...scope,
    extraAssociationResolver: (seedOriginalId, s) => {
      const rows = workEdgeStmt.all(s.domain, seedOriginalId) as Array<{ citations_json: string }>;
      return rows.map((r) => ({ citationsJson: r.citations_json, reason: "same_work" as const }));
    },
  };
  loomerExpandOneHopAssociations(
    cachedNodeSqliteDriver(db),
    adaptedScope,
    visible as unknown as Parameters<typeof loomerExpandOneHopAssociations>[2],
    hits as unknown as Map<string, LoomerScoredCandidate>,
    timeFilter,
    effectiveAt,
    effectiveKnown,
    excerptLimit
  );
}

const DAY_MS = 86400000;

export function queryCounterEvidenceOriginals(
  db: DatabaseSync,
  options: {
    domain: LiteDomain;
    now: number;
    pending: readonly Original[];
    aliasIndex: EntityAliasIndex;
    background: boolean;
    allowedDedicatedSources?: ReadonlySet<string>;
    maxResults?: number;
  }
): Original[] {
  return loomerQueryCounterEvidenceOriginals(cachedNodeSqliteDriver(db), options) as unknown as Original[];
}

/**
 * Deterministic SQL counter-evidence Slot B (up to 6 works):
 * Recent 14-day `done` / `cancelled` works matching current `thread_key`, `verified_alias`, or `topic_key`
 * so thank-you / follow-up messages do not resurrect recently finished tasks.
 */
export function queryRecentTerminalCounterWorks(
  db: DatabaseSync,
  options: {
    domain: LiteDomain;
    now: number;
    pending: readonly Original[];
    matchedTopics: ReadonlySet<string>;
    aliasIndex: EntityAliasIndex;
    visible: (w: Work) => boolean;
    maxResults?: number;
  }
): Work[] {
  const { domain, now, pending, matchedTopics, aliasIndex, visible } = options;
  const maxResults = options.maxResults ?? 6;
  if (!pending.length || maxResults <= 0) return [];

  const pendingThreads = new Set(
    pending
      .filter((p) => p.thread_key && p.category !== "workspace" && p.category !== "agent_decision")
      .map((p) => p.thread_key)
  );
  const pendingActors = pending.flatMap((p) => [p.actor_id, p.actor_name]).filter(Boolean);
  const pendingTexts = pending.map((p) => `${p.title}\n${p.raw_text.slice(0, 1200)}`.toLowerCase());

  const cutoff14d = now - 14 * DAY_MS;
  const candidates = (
    db
      .prepare(
        `SELECT * FROM work_items
         WHERE domain=? AND progress_state IN ('done','cancelled')
           AND updated_at>=? AND updated_at<=?
         ORDER BY updated_at DESC
         LIMIT 80`
      )
      .all(domain, cutoff14d, now) as unknown as Work[]
  ).filter(visible);

  const out: Work[] = [];
  for (const w of candidates) {
    if (out.length >= maxResults) break;
    const sameThread = Boolean(w.thread_key && pendingThreads.has(w.thread_key));
    const sameActor =
      !sameThread &&
      pendingActors.some(
        (actor) =>
          (w.counterparty_id && aliasIndex.areVerifiedSameEntity(actor, w.counterparty_id)) ||
          (w.counterparty_name && aliasIndex.areVerifiedSameEntity(actor, w.counterparty_name))
      );
    const lowTopic = w.topic_key.trim().toLowerCase();
    const sameTopic =
      !sameThread &&
      !sameActor &&
      lowTopic.length >= 2 &&
      (matchedTopics.has(lowTopic) || pendingTexts.some((txt) => txt.includes(lowTopic)));
    if (sameThread || sameActor || sameTopic) {
      out.push(w);
    }
  }
  return out;
}
