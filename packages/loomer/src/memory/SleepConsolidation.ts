import { z } from "zod";
import {
  DEFAULT_LOCALE,
  getCompiledPolicyRule,
  type LoomSignature,
  runSignature,
  SignatureExecutionError,
  type SignatureIO,
} from "../ldce/Index.js";
import { check, key } from "../ldce/Primitives.js";
import { syncFactShortTokens } from "../storage/AdaptiveShortFts.js";
import {
  type CitationRef,
  type FactRow,
  type Namespace,
  normalizeNamespace,
  PRINCIPAL_BASIS_KIND,
} from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import { citedSources, createVisibilityChecker } from "./EvidenceScope.js";
import { nextFactReview, reviewable } from "./FactReview.js";
import type { MemoryDb } from "./MemoryDb.js";

/**
 * Stage folding is restricted to immutable communication/event sources.
 * Mutable `workspace` files, `calendar`, `temporary`, and `local_only` sources are never folded.
 */
export const IMMUTABLE_CONSOLIDATION_CATEGORIES: ReadonlySet<string> = new Set([
  "mail",
  "sent",
  "cli",
  "mcp",
  "capture",
  "api",
  "webhook",
  "git",
  "ticket",
]);

const DEFAULT_MIN_REVIEW_PENDING = 16;
const DEFAULT_MIN_INTERVAL_MS = 12 * 3600000;

export interface SleepConsolidationContext {
  hasEvents: boolean;
  hasDecisions: boolean;
}

const foldedSummarySchema = z.object({
  narrative: z.string().trim().min(1).max(2400),
  tagsText: z.string().max(400).nullish(),
});

const reconciledDecisionItemSchema = z.object({
  keepFactId: z.string().regex(/^D[1-9]\d*$/),
  retireFactIds: z
    .array(z.string().regex(/^D[1-9]\d*$/))
    .min(1)
    .max(24),
  supersessionKey: z.string().trim().min(1).max(200).nullish(),
});

export interface SleepConsolidationOutcome {
  foldedSummary?: z.infer<typeof foldedSummarySchema> | null;
  reconciledDecisions: Array<z.infer<typeof reconciledDecisionItemSchema>>;
}

export function buildSleepConsolidationWireSchema(ctx: SleepConsolidationContext) {
  return z.object({
    ...(ctx.hasEvents ? { foldedSummary: foldedSummarySchema.nullish() } : {}),
    ...(ctx.hasDecisions
      ? { reconciledDecisions: z.array(reconciledDecisionItemSchema).max(12).default([]) }
      : {}),
  });
}

export const sleepConsolidationSignature: LoomSignature<
  SleepConsolidationContext,
  Record<string, unknown>,
  SleepConsolidationOutcome
> = {
  id: "SleepConsolidation",
  stage: "S2",
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: false,
  defaultLocale: DEFAULT_LOCALE,
  wireSchema: (ctx) => buildSleepConsolidationWireSchema(ctx) as z.ZodType<Record<string, unknown>>,
  parseAndVerify: (wire) => ({
    ok: true,
    value: {
      foldedSummary: (wire.foldedSummary as SleepConsolidationOutcome["foldedSummary"]) ?? null,
      reconciledDecisions: Array.isArray(wire.reconciledDecisions)
        ? (wire.reconciledDecisions as SleepConsolidationOutcome["reconciledDecisions"])
        : [],
    },
  }),
  policies: [
    {
      id: "consolidation.sleep_cluster",
      when: () => true,
      rule: (_ctx, locale) =>
        locale === "zh-CN"
          ? `执行睡眠期主题记忆整合。${getCompiledPolicyRule("consolidation.sleep_cluster", locale)}`
          : `Perform idle sleep-time topic memory consolidation. ${getCompiledPolicyRule("consolidation.sleep_cluster", locale)}`,
    },
    {
      id: "consolidation.events",
      when: (c) => c.hasEvents,
      rule: (_ctx, locale) =>
        locale === "zh-CN"
          ? "将超过 5 条的同主题不可变沟通事件按时间脉络浓缩为 foldedSummary，保留关键节点、结论与数字，不含内部编号。"
          : "Condense >5 immutable events on the same topic chronologically into foldedSummary, preserving key milestones, outcomes, and numbers with zero internal IDs.",
    },
    {
      id: "consolidation.decisions",
      when: (c) => c.hasDecisions,
      rule: (_ctx, locale) =>
        locale === "zh-CN"
          ? "对同主题多条非本人纠偏决策识别重复表述或已被新拍板替代的旧决策，使用 D 编号填入 reconciledDecisions；独立共存的不同维度留空数组。"
          : "Identify duplicate or superseded non-principal decisions on the same topic using D identifiers in reconciledDecisions; leave empty when decisions cover distinct independent dimensions.",
    },
  ],
};

export interface ConsolidationCluster {
  topicKey: string;
  foldableEvents: FactRow[];
  reconcilableDecisions: FactRow[];
  backlogScore: number;
}

export interface ConsolidationOptions {
  namespaces?: readonly Namespace[];
  maxClusters?: number;
  minReviewPending?: number;
  minIntervalMs?: number;
  force?: boolean;
  /** Optional guard returning true when host foreground/watch activity should defer sleep consolidation. */
  isBusy?: (namespace: Namespace) => boolean;
}

export interface NamespaceConsolidationResult {
  namespace: Namespace;
  clustersProcessed: number;
  foldedEventCount: number;
  summaryFactIds: string[];
  reconciledDecisionCount: number;
}

function parseRefs(fact: Pick<FactRow, "citations_json">): CitationRef[] {
  try {
    const parsed = JSON.parse(fact.citations_json);
    return Array.isArray(parsed) ? (parsed as CitationRef[]) : [];
  } catch {
    return [];
  }
}

function eventOriginalsStmt(driver: SyncSqliteDriver) {
  return driver.prepare(
    `SELECT o.active, s.category, s.access_tier, s.collection_state
     FROM originals o JOIN sources_cursor s USING(source_id)
     WHERE o.original_id=? AND o.domain=? AND o.domain=s.domain`
  );
}

function isImmutableFoldableEvent(
  driver: SyncSqliteDriver,
  fact: FactRow,
  now: number,
  origStmt = eventOriginalsStmt(driver),
  checked = false
): boolean {
  if (fact.fact_kind !== "event" || fact.basis_kind === PRINCIPAL_BASIS_KIND) return false;
  if (fact.recorded_until !== null || fact.valid_from > now) return false;
  if (fact.invalid_at !== null && fact.invalid_at <= now) return false;
  if (fact.supersession_key && fact.supersession_key.startsWith("consolidated:")) return false;
  if (!checked && !reviewable(driver, fact)) return false;

  const cites = parseRefs(fact);
  if (!cites.length) return false;
  for (const c of cites) {
    if (c.factId) return false;
    if (!c.originalId) return false;
    const row = origStmt.get<{
      active: number;
      category: string;
      access_tier: string;
      collection_state: string;
    }>(c.originalId, fact.domain);
    if (!row || row.active !== 1 || row.access_tier !== "full" || row.collection_state !== "active") {
      return false;
    }
    if (!IMMUTABLE_CONSOLIDATION_CATEGORIES.has(row.category)) return false;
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

function scopeKeyOf(sources: ReturnType<typeof citedSources>): string {
  if (!sources || !sources.length) return "__unscoped__";
  const projects = [
    ...new Set(
      sources.map((s) => s.project_scope_id).filter((p): p is string => typeof p === "string" && p.length > 0)
    ),
  ].sort();
  return projects.length > 0 ? projects.join("\0") : "__global__";
}

function isReconcilableDecision(driver: SyncSqliteDriver, fact: FactRow, now: number): boolean {
  if (fact.fact_kind !== "decision" || fact.basis_kind === PRINCIPAL_BASIS_KIND || fact.correction_note) {
    return false;
  }
  if (fact.recorded_until !== null || fact.valid_from > now) return false;
  if (fact.invalid_at !== null && fact.invalid_at <= now) return false;
  return reviewable(driver, fact);
}

export function selectConsolidationClusters(
  driver: SyncSqliteDriver,
  namespace: Namespace,
  now: number,
  maxClusters = 2,
  existenceOnly = false
): ConsolidationCluster[] {
  const domain = normalizeNamespace(namespace);
  const activeFacts = driver
    .prepare(
      `SELECT * FROM narrative_facts
       WHERE domain=? AND recorded_until IS NULL AND topic_key<>''
         AND created_at<=? AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)
         AND basis_kind<>? AND ((fact_kind='event' AND coalesce(supersession_key,'') NOT GLOB 'consolidated:*')
           OR (fact_kind='decision' AND coalesce(correction_note,'')=''))
       ${existenceOnly ? "" : "ORDER BY valid_from ASC, created_at ASC"}`
    )
    .iterate<FactRow>(domain, now, now, now, PRINCIPAL_BASIS_KIND);

  const visible = createVisibilityChecker(driver, { domain, external: true });
  const originals = eventOriginalsStmt(driver);
  const byBucket = new Map<
    string,
    { topicKey: string; events: FactRow[]; decisions: FactRow[]; reviewFlagged: number }
  >();

  for (const f of activeFacts) {
    const topic = f.topic_key.trim();
    if (!topic) continue;
    const sources = visible(f.citations_json);
    if (!sources?.every((source) => source.collection_state === "active")) continue;
    const isFoldable = isImmutableFoldableEvent(driver, f, now, originals, true);
    if (!isFoldable && f.fact_kind !== "decision") continue;
    const scopeKey = scopeKeyOf(sources);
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
  store: MemoryDb,
  now: number,
  namespace: Namespace,
  options?: ConsolidationOptions
): boolean {
  const domain = normalizeNamespace(namespace);
  if (options?.isBusy?.(domain)) return false;
  const { driver } = store;

  if (!options?.force) {
    const cursorId = `consolidate:${domain}`;
    const lastAt = Number(
      driver.prepare("SELECT last_synced_at FROM sources_cursor WHERE source_id=?").get<{
        last_synced_at?: number;
      }>(cursorId)?.last_synced_at ?? 0
    );
    const minInterval = options?.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    if (lastAt > 0 && now - lastAt < minInterval) return false;

    const hasPending = Boolean(
      driver
        .prepare("SELECT 1 FROM originals WHERE domain=? AND active=1 AND ingest_status='pending' LIMIT 1")
        .get(domain)
    );
    if (hasPending) return false;

    const reviewPendingCount = Number(
      driver
        .prepare(
          `SELECT COUNT(*) AS n FROM originals o JOIN sources_cursor s USING(source_id)
           WHERE o.domain=? AND o.domain=s.domain AND o.active=1 AND o.ingest_status='processed'
             AND s.access_tier='full' AND s.collection_state='active'
             AND json_extract(o.metadata_json,'$.reviewPending') IS NOT NULL`
        )
        .get<{ n?: number }>(domain)?.n ?? 0
    );
    const minPending = options?.minReviewPending ?? DEFAULT_MIN_REVIEW_PENDING;
    if (reviewPendingCount < minPending) return false;
  }

  return selectConsolidationClusters(driver, domain, now, 1, true).length > 0;
}

function mergeUniqueCitations(facts: readonly FactRow[]): CitationRef[] {
  const map = new Map<string, CitationRef>();
  for (const f of facts) {
    for (const c of parseRefs(f)) {
      if (!c.originalId) continue;
      const k = key(c.originalId, c.factId);
      const prev = map.get(k);
      if (!prev || (!prev.quote && c.quote)) {
        map.set(k, {
          originalId: c.originalId,
          ...(c.factId ? { factId: c.factId } : {}),
          ...(c.quote ? { quote: c.quote } : {}),
        });
      }
    }
  }
  return [...map.values()];
}

function clusterVersion(
  driver: SyncSqliteDriver,
  cluster: ConsolidationCluster,
  now: number
): string | undefined {
  const foldableIds = new Set(cluster.foldableEvents.map((e) => e.fact_id));
  const decisionIds = new Set(cluster.reconcilableDecisions.map((d) => d.fact_id));
  const facts = [...cluster.foldableEvents, ...cluster.reconcilableDecisions];
  const current = driver.prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL");
  const original = driver.prepare(
    "SELECT o.version_stamp,o.active,o.observed_at,o.source_id,s.collection_state,s.access_tier,s.project_scope_id,s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.original_id=? AND o.domain=?"
  );
  const seen = new Set<string>();
  const versions: unknown[] = [];

  for (const f of facts) {
    if (seen.has(f.fact_id)) continue;
    seen.add(f.fact_id);
    const live = current.get<FactRow>(f.fact_id);
    if (!live || JSON.stringify(live) !== JSON.stringify(f)) return undefined;
    if (!reviewable(driver, live)) return undefined;
    if (foldableIds.has(f.fact_id) && !isImmutableFoldableEvent(driver, live, now)) return undefined;
    if (decisionIds.has(f.fact_id) && !isReconcilableDecision(driver, live, now)) return undefined;
    versions.push(live);
    for (const ref of parseRefs(live)) {
      if (ref.originalId) versions.push(original.get(ref.originalId, live.domain));
      if (ref.factId && !seen.has(ref.factId)) {
        const nested = current.get<FactRow>(ref.factId);
        if (!nested || nested.domain !== live.domain) return undefined;
        facts.push(nested);
      }
    }
  }
  return JSON.stringify(versions);
}

export async function consolidateNamespaceMemory(
  store: MemoryDb,
  io: SignatureIO,
  namespace: Namespace,
  options?: ConsolidationOptions
): Promise<NamespaceConsolidationResult> {
  const domain = normalizeNamespace(namespace);
  const { driver } = store;
  const clusters = selectConsolidationClusters(driver, domain, io.now, options?.maxClusters ?? 2);
  const result: NamespaceConsolidationResult = {
    namespace: domain,
    clustersProcessed: 0,
    foldedEventCount: 0,
    summaryFactIds: [],
    reconciledDecisionCount: 0,
  };
  if (!clusters.length) return result;

  for (const cluster of clusters) {
    io.signal?.throwIfAborted();
    if (options?.isBusy?.(domain)) break;
    if ((io.remainingCalls?.() ?? Infinity) <= 0) break;
    const version = clusterVersion(driver, cluster, io.now);
    if (!version) continue;

    let out: SleepConsolidationOutcome;
    try {
      const sigRes = await runSignature(
        io,
        sleepConsolidationSignature,
        {
          hasEvents: cluster.foldableEvents.length > 5,
          hasDecisions: cluster.reconcilableDecisions.length >= 2,
        },
        {
          namespace: domain,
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
      if (clusterVersion(driver, cluster, io.now) !== version) return;
      result.clustersProcessed += 1;

      if (cluster.foldableEvents.length > 5 && out.foldedSummary?.narrative.trim()) {
        const liveEvents = cluster.foldableEvents;
        const mergedCitations = mergeUniqueCitations(liveEvents);
        check(mergedCitations.length > 0, "Stage folding requires verifiable citations");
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

        const foldStmt = driver.prepare(
          "UPDATE narrative_facts SET recorded_until=max(created_at,?), review_at=NULL, superseded_by=? WHERE fact_id=? AND recorded_until IS NULL"
        );
        for (const ev of liveEvents) {
          if (ev.fact_id === savedId) continue;
          foldStmt.run(io.now, savedId, ev.fact_id);
          result.foldedEventCount += 1;
        }
        result.summaryFactIds.push(savedId);

        const foldedOrigIds = mergedCitations.map((c) => c.originalId).filter(Boolean);
        if (foldedOrigIds.length > 0) {
          driver
            .prepare(
              "UPDATE originals SET metadata_json=json_remove(metadata_json,'$.reviewPending') WHERE original_id IN (SELECT value FROM json_each(?))"
            )
            .run(JSON.stringify(foldedOrigIds));
        }
      }

      for (const rec of out.reconciledDecisions) {
        const keepIdx = Number(rec.keepFactId.slice(1)) - 1;
        const keepCandidate = cluster.reconcilableDecisions[keepIdx];
        if (!keepCandidate) continue;
        const liveKeep = driver
          .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
          .get<FactRow>(keepCandidate.fact_id);
        if (!liveKeep || !isReconcilableDecision(driver, liveKeep, io.now)) continue;

        const keepScope = scopeKeyOf(
          citedSources(driver, liveKeep.citations_json, { domain, external: true })
        );
        const retiredFactIds: string[] = [];
        const retiredOrigIds: string[] = [];

        for (const rRef of rec.retireFactIds) {
          if (rRef === rec.keepFactId) continue;
          const rIdx = Number(rRef.slice(1)) - 1;
          const retireCandidate = cluster.reconcilableDecisions[rIdx];
          if (!retireCandidate || retireCandidate.fact_id === liveKeep.fact_id) continue;
          const liveRetire = driver
            .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
            .get<FactRow>(retireCandidate.fact_id);
          if (!liveRetire || !isReconcilableDecision(driver, liveRetire, io.now)) continue;
          if (liveRetire.scope_target !== liveKeep.scope_target) continue;
          const retireScope = scopeKeyOf(
            citedSources(driver, liveRetire.citations_json, { domain, external: true })
          );
          if (retireScope !== keepScope) continue;

          driver
            .prepare(
              "UPDATE narrative_facts SET recorded_until=max(created_at,?), review_at=NULL, superseded_by=? WHERE fact_id=? AND recorded_until IS NULL"
            )
            .run(io.now, liveKeep.fact_id, liveRetire.fact_id);
          // Preserve bi-temporal valid-time slice when retired decision predates replacement.
          if (liveRetire.valid_from < liveKeep.valid_from) {
            const sliceEnd =
              liveRetire.invalid_at == null
                ? liveKeep.valid_from
                : Math.min(liveRetire.invalid_at, liveKeep.valid_from);
            if (sliceEnd > liveRetire.valid_from) {
              const sliceId = key(
                "reconciled-slice",
                liveRetire.fact_id,
                liveRetire.valid_from,
                sliceEnd,
                io.now
              );
              store.fact(
                {
                  fact_id: sliceId,
                  domain: liveRetire.domain,
                  fact_kind: liveRetire.fact_kind,
                  basis_kind: liveRetire.basis_kind,
                  confidence: liveRetire.confidence,
                  topic_key: liveRetire.topic_key,
                  scope_target: liveRetire.scope_target,
                  supersession_key: liveRetire.supersession_key,
                  narrative: liveRetire.narrative,
                  tags_text: liveRetire.tags_text,
                  valid_from: liveRetire.valid_from,
                  invalid_at: sliceEnd,
                  correction_note: liveRetire.correction_note,
                  citations_json: liveRetire.citations_json,
                  review_json: liveRetire.review_json,
                  preference_json: liveRetire.preference_json,
                },
                io.now,
                { invalidate: false }
              );
            }
          }
          retiredFactIds.push(liveRetire.fact_id);
          for (const c of parseRefs(liveRetire)) {
            if (c.originalId) retiredOrigIds.push(c.originalId);
          }
          result.reconciledDecisionCount += 1;
        }

        if (retiredFactIds.length > 0) {
          let nextSupKey = liveKeep.supersession_key;
          if (!nextSupKey && rec.supersessionKey?.trim()) {
            const candidateSupKey = rec.supersessionKey.trim();
            const keyTaken = Boolean(
              driver
                .prepare(
                  "SELECT 1 FROM narrative_facts WHERE domain=? AND supersession_key=? AND scope_target=? AND fact_id<>? AND recorded_until IS NULL LIMIT 1"
                )
                .get(domain, candidateSupKey, liveKeep.scope_target, liveKeep.fact_id)
            );
            if (!keyTaken) nextSupKey = candidateSupKey;
          }
          const cleanedReviewJson = clearConflictDrift(liveKeep.review_json);
          const nextReviewAt = nextFactReview(
            liveKeep.valid_from,
            liveKeep.invalid_at,
            io.now,
            cleanedReviewJson
          );
          driver
            .prepare(
              "UPDATE narrative_facts SET supersession_key=?, review_json=?, review_at=? WHERE fact_id=? AND recorded_until IS NULL"
            )
            .run(nextSupKey, cleanedReviewJson, nextReviewAt, liveKeep.fact_id);
          syncFactShortTokens(driver, { fact_id: liveKeep.fact_id }, store.shortFtsOptions);
          store.notifyFactsInvalidated(
            retiredFactIds,
            [...new Set(retiredOrigIds)],
            io.now,
            liveKeep.fact_id
          );
        }
      }

      for (const dec of cluster.reconcilableDecisions) {
        const live = driver
          .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
          .get<FactRow>(dec.fact_id);
        if (!live || !hasConflictDrift(live.review_json)) continue;
        const cleanedReviewJson = clearConflictDrift(live.review_json);
        const nextReviewAt = nextFactReview(live.valid_from, live.invalid_at, io.now, cleanedReviewJson);
        driver
          .prepare(
            "UPDATE narrative_facts SET review_json=?, review_at=? WHERE fact_id=? AND recorded_until IS NULL"
          )
          .run(cleanedReviewJson, nextReviewAt, live.fact_id);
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
  store: MemoryDb,
  io: SignatureIO,
  options?: ConsolidationOptions
): Promise<NamespaceConsolidationResult[]> {
  const namespaces: readonly Namespace[] =
    options?.namespaces ??
    store.driver
      .prepare("SELECT DISTINCT domain FROM narrative_facts WHERE recorded_until IS NULL ORDER BY domain")
      .all<{ domain: Namespace }>()
      .map((r) => r.domain);

  const out: NamespaceConsolidationResult[] = [];
  for (const ns of namespaces) {
    if (!shouldRunSleepConsolidation(store, io.now, ns, options)) continue;
    out.push(await consolidateNamespaceMemory(store, io, ns, options));
  }
  return out;
}
