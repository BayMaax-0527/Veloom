import {
  LOOM_DORMANT_DAYS,
  LOOM_MAX_DOCS,
  LOOM_MAX_TOTAL_CHARS,
  LOOM_RULE_GENERALIZE_MIN_SAMPLES,
  type LoomClusterRecord,
  type LoomConsolidateOptions,
  type LoomConsolidateReport,
  type LoomDocCadence,
  type LoomDocRole,
  type LoomTemperature,
} from "../../shared/src/LoomTypes.js";
import { sha256Hex } from "./Guardrails.js";
import { countTotalDocChars, findDueCyclicDocs, warmDueCyclicDocs } from "./KernelCadence.js";
import { detectImplicitDocClusters, recomputeDocLinkStrengths } from "./KernelGraph.js";
import {
  ACTIVE_ACTION_STATUSES,
  type KernelDbContext,
  archiveDocFile,
  countDocs,
  getAllSectionAnchorsMap,
  getDocIdsReferencedByOpenActions,
  listActions,
  listInferences,
  parseJson,
} from "./KernelContext.js";
import { mergeDocs } from "./KernelDocs.js";
import { recomputeDocSalience } from "./KernelRetrieval.js";
import { runImmediateTx } from "./Schema.js";

// ---------------------------------------------------------------------------
// Primitive #2: loom_list_clusters
// ---------------------------------------------------------------------------

export function listClusters(ctx: KernelDbContext): LoomClusterRecord[] {
  const rows = ctx.db
    .prepare(`SELECT * FROM loom_clusters WHERE project_id = ? ORDER BY salience_score DESC, updated_at DESC`)
    .all(ctx.projectId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    clusterId: String(row.cluster_id),
    projectId: String(row.project_id),
    title: String(row.title),
    summary: String(row.summary),
    salienceScore: Number(row.salience_score),
    docIds: parseJson<string[]>(row.doc_ids_json, []),
    inferenceIds: parseJson<string[]>(row.inference_ids_json, []),
    actionIds: parseJson<string[]>(row.action_ids_json, []),
    updatedAt: String(row.updated_at),
  }));
}

// ---------------------------------------------------------------------------
// Primitive #12: loom_consolidate_loom (Slow Gardener Consolidation)
// ---------------------------------------------------------------------------

export function consolidateLoom(
  ctx: KernelDbContext,
  options: LoomConsolidateOptions = {}
): LoomConsolidateReport {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const dormantMs = (options.dormantDays ?? LOOM_DORMANT_DAYS) * 24 * 60 * 60 * 1000;

  const activeActionDocIds = getDocIdsReferencedByOpenActions(ctx);
  const dormantCooledDocIds: string[] = [];
  const mergedDocIds: string[] = [];
  let repointedEdgeCount = 0;
  const evictedDocIds: string[] = [];
  const protectedFromEvictionDocIds: string[] = [];

  // 1. Execute requested merges (with atomic Edge Re-pointing)
  for (const m of options.merges ?? []) {
    const res = mergeDocs(ctx, m);
    mergedDocIds.push(...res.removedDocIds);
    repointedEdgeCount += res.repointedEdgeCount;
  }

  // 2. Dormancy cooling: cool stale one_off/cyclic docs (>45 days) not pinned by active actions; evergreen NEVER cools
  runImmediateTx(ctx.db, () => {
    const docs = ctx.db
      .prepare(`SELECT doc_id, role, cadence, temperature, event_at, last_human_edit_at FROM loom_doc_index WHERE project_id = ?`)
      .all(ctx.projectId) as Array<{
      doc_id: string;
      role: LoomDocRole;
      cadence: LoomDocCadence | null;
      temperature: LoomTemperature;
      event_at: string;
      last_human_edit_at: string | null;
    }>;

    for (const d of docs) {
      const cadence: LoomDocCadence = d.cadence ?? (d.role === "matter" ? "one_off" : "evergreen");
      if (cadence === "evergreen" || d.temperature === "cold") continue;
      if (activeActionDocIds.has(d.doc_id)) continue;
      // Judge dormancy by real event_at (and recent human edits), NOT capture/ingestion updated_at!
      const latestActivityMs = Math.max(
        Date.parse(d.event_at) || 0,
        d.last_human_edit_at ? Date.parse(d.last_human_edit_at) || 0 : 0
      );
      if (nowMs - latestActivityMs > dormantMs) {
        ctx.db
          .prepare(`UPDATE loom_doc_index SET temperature = 'cold', updated_at = ? WHERE project_id = ? AND doc_id = ?`)
          .run(nowIso, ctx.projectId, d.doc_id);
        dormantCooledDocIds.push(d.doc_id);
      }
    }
  });

  // 2b. Proactive cyclic re-warming: wake cyclic docs entering their warmup window
  const warmedCyclicDocIds = warmDueCyclicDocs(ctx, findDueCyclicDocs(ctx, nowIso), nowIso);

  // 2c. Dynamic link strength breathing & objective doc salience refresh
  recomputeDocLinkStrengths(ctx, nowIso);
  recomputeDocSalience(ctx, undefined, nowIso);

  // 3. Optional cold eviction when at or near doc/char cap (physically protects open-action, evergreen & cyclic docs!)
  if (options.allowColdEviction) {
    const coldRows = ctx.db
      .prepare(
        `SELECT doc_id, slug, cadence, body_char_count, salience_score, last_human_edit_at, updated_at
         FROM loom_doc_index
         WHERE project_id = ? AND temperature = 'cold'
         ORDER BY CASE WHEN last_human_edit_at IS NULL THEN 0 ELSE 1 END, salience_score ASC, updated_at ASC`
      )
      .all(ctx.projectId) as Array<{ doc_id: string; slug: string; cadence: LoomDocCadence | null; body_char_count: number }>;

    let count = countDocs(ctx);
    let totalChars = countTotalDocChars(ctx);
    for (const row of coldRows) {
      if (count < LOOM_MAX_DOCS && totalChars <= LOOM_MAX_TOTAL_CHARS) break;
      const cadence: LoomDocCadence = row.cadence ?? "one_off";
      if (activeActionDocIds.has(row.doc_id) || cadence === "evergreen" || cadence === "cyclic") {
        protectedFromEvictionDocIds.push(row.doc_id);
        continue;
      }
      runImmediateTx(ctx.db, () => {
        // Clean up dangling anchor references in loom_inferences before deleting evicted doc
        for (const inf of listInferences(ctx)) {
          if (!inf.anchorRefs.some((r) => r.docId === row.doc_id)) continue;
          const remaining = inf.anchorRefs.filter((r) => r.docId !== row.doc_id);
          ctx.db
            .prepare(`UPDATE loom_inferences SET anchor_refs_json = ?, updated_at = ? WHERE project_id = ? AND id = ?`)
            .run(JSON.stringify(remaining), nowIso, ctx.projectId, inf.id);
        }
        ctx.db.prepare(`DELETE FROM loom_doc_fts WHERE project_id = ? AND doc_id = ?`).run(ctx.projectId, row.doc_id);
        ctx.db.prepare(`DELETE FROM loom_doc_index WHERE project_id = ? AND doc_id = ?`).run(ctx.projectId, row.doc_id);
      });
      archiveDocFile(ctx, row.slug);
      evictedDocIds.push(row.doc_id);
      count--;
      totalChars = Math.max(0, totalChars - Number(row.body_char_count ?? 0));
    }
  }

  // 4. Rebuild 5-8 dynamic clusters by connectivity density
  const clustersRebuilt = rebuildDynamicClusters(ctx, nowIso);

  // 5. Identify stale docs needing semantic refresh & generalization-ready feedback buckets
  const staleDocsPendingRefresh = (
    ctx.db
      .prepare(`SELECT doc_id FROM loom_doc_index WHERE project_id = ? AND semantic_stale = 1`)
      .all(ctx.projectId) as Array<{ doc_id: string }>
  ).map((r) => r.doc_id);

  const bucketRows = ctx.db
    .prepare(
      `SELECT audience, channel, doc_kind, COUNT(*) AS cnt
       FROM loom_feedback_ledger
       WHERE project_id = ? AND fact_only = 0 AND kind IN ('draft_diff', 'plan_diff', 'dismiss', 'rejection', 'human_edit')
       GROUP BY audience, channel, doc_kind
       HAVING COUNT(*) >= ?`
    )
    .all(ctx.projectId, LOOM_RULE_GENERALIZE_MIN_SAMPLES) as Array<{
    audience: string;
    channel: string;
    doc_kind: string;
    cnt: number;
  }>;

  return {
    dormantCooledDocIds,
    warmedCyclicDocIds,
    mergedDocIds,
    repointedEdgeCount,
    evictedDocIds,
    protectedFromEvictionDocIds,
    clustersRebuilt,
    staleDocsPendingRefresh,
    generalizationReadyBuckets: bucketRows.map((b) => ({
      audience: b.audience,
      channel: b.channel,
      docKind: b.doc_kind,
      sampleCount: Number(b.cnt),
    })),
    docCountAfter: countDocs(ctx),
    totalCharsAfter: countTotalDocChars(ctx),
  };
}

export function rebuildDynamicClusters(ctx: KernelDbContext, nowIso: string): number {
  const implicit = detectImplicitDocClusters(ctx, 8);
  const infs = listInferences(ctx).filter((i) => !i.rejectedByHuman && i.lifecycle !== "superseded");
  const actions = listActions(ctx, [...ACTIVE_ACTION_STATUSES]);
  const anchorMap = getAllSectionAnchorsMap(ctx);

  const buckets = implicit.map((c) => ({
    key: c.clusterKey,
    title: c.title,
    docIds: new Set(c.docIds),
    infIds: new Set<string>(),
    actIds: new Set<string>(),
    score: c.score,
  }));

  for (const inf of infs) {
    const docIds = inf.anchorRefs.map((r) => r.docId);
    for (const b of buckets) {
      if (docIds.some((d) => b.docIds.has(d))) {
        b.infIds.add(inf.id);
        b.score += 0.3;
      }
    }
  }
  for (const act of actions) {
    const actDocIds = act.compiledAnchorIds.map((aid) => anchorMap.get(aid)?.docId).filter(Boolean) as string[];
    for (const b of buckets) {
      if (actDocIds.some((d) => b.docIds.has(d))) {
        b.actIds.add(act.actionId);
        b.score += 0.6;
      }
    }
  }

  const topClusters = buckets.sort((a, b) => b.score - a.score).slice(0, 8);

  runImmediateTx(ctx.db, () => {
    ctx.db.prepare(`DELETE FROM loom_clusters WHERE project_id = ?`).run(ctx.projectId);
    for (const b of topClusters) {
      const clusterId = `clu_${sha256Hex(`${ctx.projectId}|${b.key}`).slice(0, 12)}`;
      const summary = `包含 ${b.docIds.size} 篇活跃文档、${b.infIds.size} 条推演结论、${b.actIds.size} 条待处理行动`;
      ctx.db
        .prepare(
          `INSERT INTO loom_clusters (
            project_id, cluster_id, title, summary, salience_score,
            doc_ids_json, inference_ids_json, action_ids_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          ctx.projectId,
          clusterId,
          b.title,
          summary,
          Number(b.score.toFixed(3)),
          JSON.stringify([...b.docIds]),
          JSON.stringify([...b.infIds]),
          JSON.stringify([...b.actIds]),
          nowIso
        );
    }
  });

  return topClusters.length;
}
