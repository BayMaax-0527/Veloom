import type { DatabaseSync } from "node:sqlite";
import type { LiteCitation, LiteDomain } from "@veloom/shared/LoomLite.js";
import { check, key } from "../core/Contracts.js";
import { watching } from "./LoomCoordination.js";
import { sleepConsolidationSignature } from "./LoomCoreSignatures.js";
import { invalidateRelatedWork, nextFactReview } from "./LoomFactMutations.js";
import { reviewable } from "./LoomFactReview.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { citedSources, visibility } from "./LoomSearch.js";
import { syncLiteFactShortTokens } from "./LoomShortFts.js";
import { runSignature, SignatureExecutionError } from "./LoomSignature.js";
import { type Fact, type LiteIO, refsOf } from "./LoomWork.js";

/**
 * Stage folding is strictly restricted to immutable communication/record sources.
 * Mutable `workspace` documents, `calendar`, `temporary`, and `local_only` sources MUST NEVER be folded,
 * preventing a single character edit in a live workspace document from retiring 5+ folded email/IM memories.
 */
export const IMMUTABLE_CONSOLIDATION_CATEGORIES = new Set(["mail", "sent", "cli", "mcp", "capture"]);

const DEFAULT_MIN_REVIEW_PENDING = 16;
const DEFAULT_MIN_INTERVAL_MS = 12 * 3600000;

export interface ConsolidationCluster {
  topicKey: string;
  foldableEvents: Fact[];
  reconcilableDecisions: Fact[];
  backlogScore: number;
}

export interface ConsolidationOptions {
  domains?: readonly LiteDomain[];
  maxClusters?: number;
  minReviewPending?: number;
  minIntervalMs?: number;
  force?: boolean;
}

export interface DomainConsolidationResult {
  domain: LiteDomain;
  clustersProcessed: number;
  foldedEventCount: number;
  summaryFactIds: string[];
  reconciledDecisionCount: number;
}

function eventOriginals(db: DatabaseSync) {
  return db.prepare(`SELECT o.active, s.category, s.access_tier, s.collection_state
     FROM originals o JOIN sources_cursor s USING(source_id)
     WHERE o.original_id=? AND o.domain=? AND o.domain=s.domain`);
}
function isImmutableFoldableEvent(
  db: DatabaseSync,
  fact: Fact,
  now: number,
  origStmt = eventOriginals(db),
  checked = false
): boolean {
  if (fact.fact_kind !== "event" || fact.basis_kind === "owner") return false;
  if (fact.recorded_until !== null || fact.valid_from > now) return false;
  if (fact.invalid_at !== null && fact.invalid_at <= now) return false;
  if (fact.supersession_key && fact.supersession_key.startsWith("consolidated:")) return false;
  if (!checked && !reviewable(db, fact)) return false;

  const cites = refsOf(fact);
  if (!cites.length) return false;
  for (const c of cites) {
    // Reject events citing nested facts because upstream mutable dependencies cannot be folded safely.
    if (!c.originalId || c.factId) return false;
    const row = origStmt.get(c.originalId, fact.domain) as
      | { active: number; category: string; access_tier: string; collection_state: string }
      | undefined;
    if (!row || row.active !== 1 || row.access_tier !== "full" || row.collection_state !== "active") {
      return false;
    }
    if (!IMMUTABLE_CONSOLIDATION_CATEGORIES.has(row.category)) {
      return false;
    }
  }
  return true;
}

function hasConflictDrift(reviewJson: string | null | undefined): boolean {
  if (!reviewJson) return false;
  try {
    return (JSON.parse(reviewJson) as { conflictDrift?: unknown })?.conflictDrift === true;
  } catch {
    return false;
  }
}

function clearConflictDrift(reviewJson: string | null | undefined): string | null {
  if (!reviewJson) return null;
  try {
    const parsed = JSON.parse(reviewJson) as Record<string, unknown>;
    if (!("conflictDrift" in parsed)) return reviewJson;
    const { conflictDrift: _drop, ...rest } = parsed;
    return Object.keys(rest).length ? JSON.stringify(rest) : null;
  } catch {
    return reviewJson;
  }
}

function factProjectScopeKey(db: DatabaseSync, fact: Pick<Fact, "domain" | "citations_json">): string {
  const sources = citedSources(db, fact.citations_json, { domain: fact.domain, external: true });
  return scopeOf(sources);
}
function scopeOf(sources: ReturnType<typeof citedSources>) {
  if (!sources || !sources.length) return "__unscoped__";
  const projects = [
    ...new Set(
      sources.map((s) => s.project_scope_id).filter((p): p is string => typeof p === "string" && p.length > 0)
    ),
  ].sort();
  return projects.length > 0 ? projects.join("\0") : "__global__";
}

function isReconcilableDecision(db: DatabaseSync, fact: Fact, now: number): boolean {
  if (fact.fact_kind !== "decision" || fact.basis_kind === "owner" || fact.correction_note) return false;
  if (fact.recorded_until !== null || fact.valid_from > now) return false;
  if (fact.invalid_at !== null && fact.invalid_at <= now) return false;
  return reviewable(db, fact);
}

export function selectConsolidationClusters(
  db: DatabaseSync,
  domain: LiteDomain,
  now: number,
  maxClusters = 2,
  existenceOnly = false
): ConsolidationCluster[] {
  const activeFacts = db
    .prepare(
      `SELECT * FROM narrative_facts
       WHERE domain=? AND recorded_until IS NULL AND topic_key<>''
         AND created_at<=? AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)
         AND basis_kind<>'owner' AND ((fact_kind='event' AND coalesce(supersession_key,'') NOT GLOB 'consolidated:*')
           OR (fact_kind='decision' AND coalesce(correction_note,'')=''))
       ${existenceOnly ? "" : "ORDER BY valid_from ASC, created_at ASC"}`
    )
    .iterate(domain, now, now, now) as unknown as Iterable<Fact>;
  const visible = visibility(db, { domain, external: true });
  const originals = eventOriginals(db);

  // Partition by (topic_key, normalized project_scope_id set) so distinct projects under the same topic_key never fold or retire each other
  const byBucket = new Map<
    string,
    { topicKey: string; events: Fact[]; decisions: Fact[]; reviewFlagged: number }
  >();

  for (const f of activeFacts) {
    const topic = f.topic_key.trim();
    if (!topic) continue;
    const sources = visible(f.citations_json);
    if (!sources?.every((source) => source.collection_state === "active")) continue;
    const isFoldable = isImmutableFoldableEvent(db, f, now, originals, true);
    if (!isFoldable && f.fact_kind !== "decision") continue;
    const scopeKey = scopeOf(sources);
    const bucketKey = `${topic}\0${scopeKey}`;
    let group = byBucket.get(bucketKey);
    if (!group) {
      group = { topicKey: topic, events: [], decisions: [], reviewFlagged: 0 };
      byBucket.set(bucketKey, group);
    }
    if ((f.review_at != null && f.review_at <= now) || hasConflictDrift(f.review_json)) {
      group.reviewFlagged += 1;
    }
    if (isFoldable) {
      if (group.events.length < 24) group.events.push(f);
    } else if (group.decisions.length < 16) {
      group.decisions.push(f);
    }
    if (existenceOnly && (group.events.length > 5 || group.decisions.length >= 2)) break;
  }

  const clusters: ConsolidationCluster[] = [];
  for (const group of byBucket.values()) {
    const foldableEvents = group.events.length > 5 ? group.events.slice(0, 24) : [];
    const reconcilableDecisions = group.decisions.length >= 2 ? group.decisions.slice(0, 16) : [];
    if (!foldableEvents.length && !reconcilableDecisions.length) continue;
    const backlogScore =
      foldableEvents.length * 2 + reconcilableDecisions.length * 3 + group.reviewFlagged * 5;
    clusters.push({
      topicKey: group.topicKey,
      foldableEvents,
      reconcilableDecisions,
      backlogScore,
    });
  }

  clusters.sort((a, b) => b.backlogScore - a.backlogScore || a.topicKey.localeCompare(b.topicKey));
  return clusters.slice(0, Math.max(1, maxClusters));
}

export function shouldRunSleepConsolidation(
  store: LoomLiteDb,
  io: LiteIO,
  domain: LiteDomain,
  options?: ConsolidationOptions
): boolean {
  if (io.focus?.length) return false;
  if (watching(store, io, domain).length > 0) return false;
  const { db } = store;

  if (!options?.force) {
    const cursorId = `consolidate:${domain}`;
    const lastAt = Number(
      (
        db.prepare("SELECT last_synced_at FROM sources_cursor WHERE source_id=?").get(cursorId) as
          | { last_synced_at?: number }
          | undefined
      )?.last_synced_at ?? 0
    );
    const minInterval = options?.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    if (lastAt > 0 && io.now - lastAt < minInterval) return false;

    const hasPending = Boolean(
      db
        .prepare("SELECT 1 FROM originals WHERE domain=? AND active=1 AND ingest_status='pending' LIMIT 1")
        .get(domain)
    );
    if (hasPending) return false;

    const reviewPendingCount = Number(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM originals o JOIN sources_cursor s USING(source_id)
             WHERE o.domain=? AND o.domain=s.domain AND o.active=1 AND o.ingest_status='processed'
               AND s.access_tier='full' AND s.collection_state='active'
               AND json_extract(o.metadata_json,'$.reviewPending') IS NOT NULL`
          )
          .get(domain) as { n?: number } | undefined
      )?.n ?? 0
    );
    const minPending = options?.minReviewPending ?? DEFAULT_MIN_REVIEW_PENDING;
    if (reviewPendingCount < minPending) return false;
  }

  return selectConsolidationClusters(db, domain, io.now, 1, true).length > 0;
}

function mergeUniqueCitations(facts: readonly Fact[]): LiteCitation[] {
  const map = new Map<string, LiteCitation>();
  for (const f of facts) {
    for (const c of refsOf(f)) {
      if (!c.originalId) continue;
      const k = key(c.originalId, c.factId);
      const prev = map.get(k);
      if (!prev || (!prev.quote && c.quote))
        map.set(k, {
          originalId: c.originalId,
          ...(c.factId ? { factId: c.factId } : {}),
          ...(c.quote ? { quote: c.quote } : {}),
        });
    }
  }
  return [...map.values()];
}

// Capture all inputs used for one inference, including indirect dependencies and source grants.
function clusterVersion(db: DatabaseSync, cluster: ConsolidationCluster, now: number) {
  const foldableIds = new Set(cluster.foldableEvents.map((e) => e.fact_id));
  const decisionIds = new Set(cluster.reconcilableDecisions.map((d) => d.fact_id));
  const facts = [...cluster.foldableEvents, ...cluster.reconcilableDecisions];
  const current = db.prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL");
  const original = db.prepare(
    "SELECT o.version_stamp,o.active,o.observed_at,o.source_id,s.collection_state,s.access_tier,s.project_scope_id,s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.original_id=? AND o.domain=?"
  );
  const seen = new Set<string>();
  const versions: unknown[] = [];
  for (const f of facts) {
    if (seen.has(f.fact_id)) continue;
    seen.add(f.fact_id);
    const live = current.get(f.fact_id) as unknown as Fact | undefined;
    if (!live || JSON.stringify(live) !== JSON.stringify(f)) return;
    if (!reviewable(db, live)) return;
    if (foldableIds.has(f.fact_id) && !isImmutableFoldableEvent(db, live, now)) return;
    if (decisionIds.has(f.fact_id) && !isReconcilableDecision(db, live, now)) return;
    versions.push(live);
    for (const ref of refsOf(live)) {
      if (ref.originalId) versions.push(original.get(ref.originalId, live.domain));
      if (ref.factId && !seen.has(ref.factId)) {
        const nested = current.get(ref.factId) as unknown as Fact | undefined;
        if (!nested || nested.domain !== live.domain) return;
        facts.push(nested);
      }
    }
  }
  return JSON.stringify(versions);
}

export async function consolidateDomainMemory(
  store: LoomLiteDb,
  io: LiteIO,
  domain: LiteDomain,
  options?: ConsolidationOptions
): Promise<DomainConsolidationResult> {
  const { db } = store;
  const clusters = selectConsolidationClusters(db, domain, io.now, options?.maxClusters ?? 2);
  const result: DomainConsolidationResult = {
    domain,
    clustersProcessed: 0,
    foldedEventCount: 0,
    summaryFactIds: [],
    reconciledDecisionCount: 0,
  };
  if (!clusters.length) return result;

  for (const cluster of clusters) {
    io.signal?.throwIfAborted();
    if (io.focus?.length || watching(store, io, domain).length > 0) break;
    if ((io.remainingCalls?.() ?? Infinity) <= 0) break;
    const version = clusterVersion(db, cluster, io.now);
    if (!version) continue;
    let out: Awaited<ReturnType<typeof runSignature>>["value"] & {
      foldedSummary?: { narrative: string; tagsText?: string | null } | null;
      reconciledDecisions: Array<{
        keepFactId: string;
        retireFactIds: string[];
        supersessionKey?: string | null;
      }>;
    };
    try {
      const sigRes = await runSignature(
        io,
        sleepConsolidationSignature,
        {
          hasEvents: cluster.foldableEvents.length > 5,
          hasDecisions: cluster.reconcilableDecisions.length >= 2,
        },
        {
          domain,
          topicKey: cluster.topicKey,
          events: cluster.foldableEvents.map((e, i) => ({
            id: `E${i + 1}`,
            from: new Date(e.valid_from).toISOString(),
            text: e.narrative,
          })),
          decisions: cluster.reconcilableDecisions.map((d, i) => ({
            id: `D${i + 1}`,
            from: new Date(d.valid_from).toISOString(),
            target: d.scope_target,
            dimension: d.supersession_key,
            text: d.narrative,
          })),
        }
      );
      out = sigRes.value;
    } catch (err) {
      if (err instanceof SignatureExecutionError) continue;
      throw err;
    }

    store.tx(() => {
      if (clusterVersion(db, cluster, io.now) !== version) return;
      result.clustersProcessed += 1;
      // 1. Fold >5 immutable communication/record events into 1 stage summary fact with superseded_by chain
      if (cluster.foldableEvents.length > 5 && out.foldedSummary?.narrative.trim()) {
        const liveEvents = cluster.foldableEvents;
        const mergedCitations = mergeUniqueCitations(liveEvents);
        check(mergedCitations.length > 0, "阶段折叠缺少可核实引文");
        const minValidFrom = Math.min(...liveEvents.map((e) => e.valid_from));
        const allHaveInvalidAt = liveEvents.every((e) => e.invalid_at != null);
        const maxInvalidAt = allHaveInvalidAt
          ? Math.max(...liveEvents.map((e) => Number(e.invalid_at)))
          : null;
        const targets = new Set(liveEvents.map((e) => e.scope_target));
        const scopeTarget = targets.size === 1 ? [...targets][0]! : "*";
        const consolidatedKey = `consolidated:${key(
          domain,
          cluster.topicKey,
          liveEvents.map((e) => e.fact_id)
        )}`;
        const summaryFactId = key(
          "stage-summary",
          domain,
          cluster.topicKey,
          consolidatedKey,
          out.foldedSummary.narrative,
          minValidFrom
        );
        const mergedTags = [
          out.foldedSummary.tagsText?.trim(),
          ...new Set(
            liveEvents
              .flatMap((e) => e.tags_text.split(/\s+/))
              .map((s) => s.trim())
              .filter(Boolean)
          ),
        ]
          .filter(Boolean)
          .join(" ")
          .slice(0, 500);

        const savedId = store.fact(
          {
            fact_id: summaryFactId,
            domain,
            fact_kind: "event",
            basis_kind: "evidence",
            topic_key: cluster.topicKey,
            scope_target: scopeTarget,
            supersession_key: consolidatedKey,
            narrative: out.foldedSummary.narrative.trim(),
            tags_text: mergedTags,
            valid_from: minValidFrom,
            invalid_at: maxInvalidAt && maxInvalidAt > minValidFrom ? maxInvalidAt : null,
            citations_json: JSON.stringify(mergedCitations),
          },
          io.now,
          { invalidate: false }
        );

        const foldStmt = db.prepare(
          "UPDATE narrative_facts SET recorded_until=max(created_at,?), review_at=NULL, superseded_by=? WHERE fact_id=? AND recorded_until IS NULL"
        );
        for (const ev of liveEvents) {
          if (ev.fact_id === savedId) continue;
          foldStmt.run(io.now, savedId, ev.fact_id);
          result.foldedEventCount += 1;
        }
        result.summaryFactIds.push(savedId);

        // Clear reviewPending on folded originals
        const foldedOrigIds = mergedCitations.map((c) => c.originalId).filter(Boolean);
        if (foldedOrigIds.length > 0) {
          db.prepare(
            "UPDATE originals SET metadata_json=json_remove(metadata_json,'$.reviewPending') WHERE original_id IN (SELECT value FROM json_each(?))"
          ).run(JSON.stringify(foldedOrigIds));
        }
      }

      // 2. Reconcile duplicate/conflicting non-owner decisions
      for (const rec of out.reconciledDecisions) {
        const keepIdx = Number(rec.keepFactId.slice(1)) - 1;
        const keepCandidate = cluster.reconcilableDecisions[keepIdx];
        if (!keepCandidate) continue;
        const liveKeep = db
          .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
          .get(keepCandidate.fact_id) as unknown as Fact | undefined;
        if (!liveKeep || !isReconcilableDecision(db, liveKeep, io.now)) continue;

        const retiredIds: string[] = [];
        const retiredOrigs: string[] = [];
        for (const rRef of rec.retireFactIds) {
          if (rRef === rec.keepFactId) continue;
          const rIdx = Number(rRef.slice(1)) - 1;
          const retireCandidate = cluster.reconcilableDecisions[rIdx];
          if (!retireCandidate || retireCandidate.fact_id === liveKeep.fact_id) continue;
          const liveRetire = db
            .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
            .get(retireCandidate.fact_id) as unknown as Fact | undefined;
          if (!liveRetire || !isReconcilableDecision(db, liveRetire, io.now)) continue;
          if (liveRetire.scope_target !== liveKeep.scope_target) continue;
          if (factProjectScopeKey(db, liveRetire) !== factProjectScopeKey(db, liveKeep)) continue;

          // Preserve bi-temporal valid-time history for [liveRetire.valid_from, min(liveRetire.invalid_at, liveKeep.valid_from))
          if (liveRetire.valid_from < liveKeep.valid_from) {
            const sliceEnd =
              liveRetire.invalid_at == null
                ? liveKeep.valid_from
                : Math.min(liveRetire.invalid_at, liveKeep.valid_from);
            if (sliceEnd > liveRetire.valid_from) {
              store.sliceFact(liveRetire, liveRetire.valid_from, sliceEnd, io.now);
            }
          }
          db.prepare(
            "UPDATE narrative_facts SET recorded_until=max(created_at,?), review_at=NULL, superseded_by=? WHERE fact_id=? AND recorded_until IS NULL"
          ).run(io.now, liveKeep.fact_id, liveRetire.fact_id);
          retiredIds.push(liveRetire.fact_id);
          for (const c of refsOf(liveRetire)) {
            if (c.originalId) retiredOrigs.push(c.originalId);
          }
          result.reconciledDecisionCount += 1;
        }

        if (retiredIds.length > 0) {
          let nextSupKey = liveKeep.supersession_key || rec.supersessionKey?.trim() || null;
          if (nextSupKey && !liveKeep.supersession_key) {
            const collision = db
              .prepare(
                "SELECT 1 FROM narrative_facts WHERE domain=? AND supersession_key=? AND scope_target=? AND recorded_until IS NULL AND fact_id<>? LIMIT 1"
              )
              .get(liveKeep.domain, nextSupKey, liveKeep.scope_target, liveKeep.fact_id);
            if (collision) nextSupKey = null;
          }
          const cleanedReviewJson = clearConflictDrift(liveKeep.review_json);
          const nextReviewAt = nextFactReview(
            liveKeep.valid_from,
            liveKeep.invalid_at,
            io.now,
            cleanedReviewJson
          );
          db.prepare(
            "UPDATE narrative_facts SET supersession_key=?, review_json=?, review_at=? WHERE fact_id=? AND recorded_until IS NULL"
          ).run(nextSupKey, cleanedReviewJson, nextReviewAt, liveKeep.fact_id);
          syncLiteFactShortTokens(db, liveKeep.fact_id);
          invalidateRelatedWork(db, retiredIds, retiredOrigs, io.now);
        }
      }

      // Clear conflictDrift flag on any remaining live reviewed decisions in this cluster and recompute review_at
      for (const dec of cluster.reconcilableDecisions) {
        const live = db
          .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
          .get(dec.fact_id) as unknown as Fact | undefined;
        if (!live || !hasConflictDrift(live.review_json)) continue;
        const cleanedReviewJson = clearConflictDrift(live.review_json);
        const nextReviewAt = nextFactReview(live.valid_from, live.invalid_at, io.now, cleanedReviewJson);
        db.prepare(
          "UPDATE narrative_facts SET review_json=?, review_at=? WHERE fact_id=? AND recorded_until IS NULL"
        ).run(cleanedReviewJson, nextReviewAt, live.fact_id);
      }
    });
  }

  if (result.clustersProcessed > 0) {
    store.source({
      source_id: `consolidate:${domain}`,
      domain,
      category: "agent_decision",
      collection_state: "paused",
      last_synced_at: io.now,
    });
  }

  return result;
}

export async function runSleepConsolidation(
  store: LoomLiteDb,
  io: LiteIO,
  options?: ConsolidationOptions
): Promise<DomainConsolidationResult[]> {
  const domains = options?.domains ?? (["work", "personal"] as const);
  const out: DomainConsolidationResult[] = [];
  for (const domain of domains) {
    if (!shouldRunSleepConsolidation(store, io, domain, options)) continue;
    out.push(await consolidateDomainMemory(store, io, domain, options));
  }
  return out;
}
