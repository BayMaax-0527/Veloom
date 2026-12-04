import { randomUUID } from "node:crypto";
import type {
  LoomInferenceEdge,
  LoomInferenceNode,
  LoomLifecycle,
  LoomSectionAnchor,
  LoomUpsertInferenceInput,
} from "../../shared/src/LoomTypes.js";
import {
  LoomGuardrailError,
  assertEventTimeMonotonic,
  assertEvidenceRequired,
  assertInferenceHygiene,
  sha256Hex,
} from "./Guardrails.js";
import {
  type KernelDbContext,
  appendFeedbackTx,
  getAllSectionAnchorsMap,
  getInference,
  invalidatePendingActionsForInferences,
  listInferenceEdges,
  listInferences,
} from "./KernelContext.js";
import { readEvidence } from "./KernelEvidenceRules.js";
import { runImmediateTx } from "./Schema.js";

// ---------------------------------------------------------------------------
// Primitive #5: loom_traverse_inferences (1-2 hop graph + paragraph anchors)
// ---------------------------------------------------------------------------

export function traverseInferences(
  ctx: KernelDbContext,
  params: {
    seedIds?: string[];
    slotKey?: string;
    hops?: 1 | 2;
    includeRejected?: boolean;
  } = {}
): {
  inferences: LoomInferenceNode[];
  edges: LoomInferenceEdge[];
  anchors: LoomSectionAnchor[];
} {
  const hops = params.hops === 2 ? 2 : 1;
  const seedSet = new Set<string>();

  if (params.seedIds && params.seedIds.length > 0) {
    for (const id of params.seedIds) seedSet.add(id);
  } else if (params.slotKey) {
    const rows = ctx.db
      .prepare(`SELECT id FROM loom_inferences WHERE project_id = ? AND slot_key = ?`)
      .all(ctx.projectId, params.slotKey) as Array<{ id: string }>;
    for (const r of rows) seedSet.add(r.id);
  } else {
    const rows = ctx.db
      .prepare(`SELECT id FROM loom_inferences WHERE project_id = ? AND lifecycle != 'superseded' ORDER BY event_at DESC LIMIT 20`)
      .all(ctx.projectId) as Array<{ id: string }>;
    for (const r of rows) seedSet.add(r.id);
  }

  const visited = new Set<string>(seedSet);
  let frontier = [...seedSet];
  const allEdges = listInferenceEdges(ctx);

  for (let h = 0; h < hops; h++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const e of allEdges) {
        if (e.sourceId === cur && !visited.has(e.targetId)) {
          visited.add(e.targetId);
          next.push(e.targetId);
        } else if (e.targetId === cur && !visited.has(e.sourceId)) {
          visited.add(e.sourceId);
          next.push(e.sourceId);
        }
      }
    }
    frontier = next;
  }

  const allInfs = listInferences(ctx).filter((inf) => {
    if (!visited.has(inf.id)) return false;
    if (!params.includeRejected && inf.rejectedByHuman) return false;
    return true;
  });
  const infIds = new Set(allInfs.map((i) => i.id));
  const edges = allEdges.filter((e) => infIds.has(e.sourceId) && infIds.has(e.targetId));

  const anchorMap = getAllSectionAnchorsMap(ctx);
  const usedAnchors: LoomSectionAnchor[] = [];
  const seenAnchors = new Set<string>();
  for (const inf of allInfs) {
    for (const ref of inf.anchorRefs) {
      const a = anchorMap.get(ref.anchorId);
      if (a && !seenAnchors.has(a.anchorId)) {
        seenAnchors.add(a.anchorId);
        usedAnchors.push(a);
      }
    }
  }

  return { inferences: allInfs, edges, anchors: usedAnchors };
}

// ---------------------------------------------------------------------------
// Primitive #10: loom_upsert_inference (6 Edge Families + Monotonic Time + Cascades)
// ---------------------------------------------------------------------------

export function upsertInference(
  ctx: KernelDbContext,
  input: LoomUpsertInferenceInput
): {
  inference: LoomInferenceNode;
  edges: LoomInferenceEdge[];
  invalidatedActionIds: string[];
} {
  assertEvidenceRequired(input.evidenceVersionIds, `推演节点「${input.title}」`);
  const evidenceRows = readEvidence(ctx, input.evidenceVersionIds);
  if (evidenceRows.length === 0) {
    throw new LoomGuardrailError("EVIDENCE_NOT_FOUND", "铁律 #1 拦截：推演节点引用的原件切片不存在");
  }
  assertInferenceHygiene(`${input.title} ${input.summary}`, evidenceRows);

  // Prevent re-creating an inference explicitly rejected by user from the exact same evidence set (same ID or fresh ID)
  const normalizedNewEv = [...new Set(input.evidenceVersionIds)].sort().join(",");
  if (input.id) {
    const existing = getInference(ctx, input.id);
    if (existing?.rejectedByHuman) {
      const oldEv = [...new Set(existing.evidenceVersionIds)].sort().join(",");
      if (oldEv === normalizedNewEv) {
        throw new LoomGuardrailError(
          "REJECTED_INFERENCE_FROZEN",
          `推演节点「${existing.title}」已被用户标记为推演有误，禁止使用同一批证据重复生成`
        );
      }
    }
  }
  const rejectedList = listInferences(ctx).filter((inf) => inf.rejectedByHuman);
  for (const rej of rejectedList) {
    const oldEv = [...new Set(rej.evidenceVersionIds)].sort().join(",");
    if (oldEv !== normalizedNewEv) continue;
    const sameSlot = Boolean(input.slotKey && rej.slotKey && input.slotKey === rej.slotKey);
    const sameTitle = rej.title.trim().toLowerCase() === input.title.trim().toLowerCase();
    if (sameSlot || sameTitle) {
      throw new LoomGuardrailError(
        "REJECTED_INFERENCE_FROZEN",
        `推演节点「${rej.title}」已被用户标记为推演有误，禁止基于同一批证据换 ID 重新生成`
      );
    }
  }

  // Check if any referenced doc anchor currently has a soft-protected human-edit conflict (<=3 hits)
  const anchorMap = getAllSectionAnchorsMap(ctx);
  const detectedConflictNotes: string[] = [];
  for (const ref of input.anchorRefs) {
    const anchor = anchorMap.get(ref.anchorId);
    if (anchor && anchor.humanEditedAt && anchor.conflictHitCount > 0) {
      detectedConflictNotes.push(
        `与用户曾手改段落「${anchor.sectionHeading}」存在第 ${anchor.conflictHitCount} 次新证据冲突`
      );
    }
  }
  const humanEditConflictNote =
    input.humanEditConflictNote ?? (detectedConflictNotes.length > 0 ? detectedConflictNotes.join("；") : null);

  // Guardrail #2: check monotonic event_at on any supersedes edges!
  for (const edge of input.edges ?? []) {
    if (edge.edgeKind === "supersedes") {
      const target = getInference(ctx, edge.targetId);
      if (target) {
        assertEventTimeMonotonic(input.eventAt, target.eventAt, `推演替代「${input.title}」→「${target.title}」`);
      }
    }
  }

  const now = new Date().toISOString();
  const id = input.id?.trim() || `inf_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const lifecycle: LoomLifecycle = input.lifecycle ?? (input.confidence < 0.5 ? "hypothesis" : input.kind === "conflict" ? "disputed" : "active");
  const createdEdges: LoomInferenceEdge[] = [];
  let invalidatedActionIds: string[] = [];

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO loom_inferences (
          project_id, id, kind, title, summary, lifecycle, slot_key, scope_domain,
          event_at, confidence, owner_principal, anchor_refs_json, evidence_version_ids_json,
          human_edit_conflict_note, rejected_by_human, resolved_by_human, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
        ON CONFLICT(project_id, id) DO UPDATE SET
          kind = excluded.kind,
          title = excluded.title,
          summary = excluded.summary,
          lifecycle = excluded.lifecycle,
          slot_key = excluded.slot_key,
          scope_domain = excluded.scope_domain,
          event_at = excluded.event_at,
          confidence = excluded.confidence,
          owner_principal = excluded.owner_principal,
          anchor_refs_json = excluded.anchor_refs_json,
          evidence_version_ids_json = excluded.evidence_version_ids_json,
          human_edit_conflict_note = excluded.human_edit_conflict_note,
          updated_at = excluded.updated_at`
      )
      .run(
        ctx.projectId,
        id,
        input.kind,
        input.title.trim(),
        input.summary.trim(),
        lifecycle,
        input.slotKey ?? null,
        input.scopeDomain ?? null,
        input.eventAt,
        input.confidence,
        input.ownerPrincipal ?? null,
        JSON.stringify(input.anchorRefs),
        JSON.stringify([...new Set(input.evidenceVersionIds)]),
        humanEditConflictNote,
        now,
        now
      );

    for (const edge of input.edges ?? []) {
      const target = getInference(ctx, edge.targetId);
      if (!target) {
        throw new LoomGuardrailError(
          "CROSS_SPACE_OR_MISSING_TARGET",
          `铁律 #8 拦截：边目标节点（${edge.targetId}）不存在于当前空间（${ctx.projectId}），禁止跨空间连边`
        );
      }
      const edgeId = `edge_${sha256Hex(`${id}|${edge.targetId}|${edge.edgeKind}`).slice(0, 16)}`;
      const edgeEv = [...new Set(edge.evidenceVersionIds ?? input.evidenceVersionIds)];
      ctx.db
        .prepare(
          `INSERT OR REPLACE INTO loom_inference_edges (
            project_id, id, source_id, target_id, edge_kind, label, evidence_version_ids_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(ctx.projectId, edgeId, id, edge.targetId, edge.edgeKind, edge.label ?? edge.edgeKind, JSON.stringify(edgeEv), now);

      createdEdges.push({
        id: edgeId,
        projectId: ctx.projectId,
        sourceId: id,
        targetId: edge.targetId,
        edgeKind: edge.edgeKind,
        label: edge.label ?? edge.edgeKind,
        evidenceVersionIds: edgeEv,
        createdAt: now,
      });

      // If supersedes: mark superseded target & stale actions depending on it
      if (edge.edgeKind === "supersedes") {
        ctx.db
          .prepare(`UPDATE loom_inferences SET lifecycle = 'superseded', updated_at = ? WHERE project_id = ? AND id = ?`)
          .run(now, ctx.projectId, edge.targetId);
        invalidatedActionIds.push(
          ...invalidatePendingActionsForInferences(ctx, [edge.targetId], `推演结论「${target.title}」已被新结论替代`)
        );
      }
      // If contradicts: mark both sides disputed
      if (edge.edgeKind === "contradicts") {
        ctx.db
          .prepare(`UPDATE loom_inferences SET lifecycle = 'disputed', updated_at = ? WHERE project_id = ? AND id IN (?, ?)`)
          .run(now, ctx.projectId, id, edge.targetId);
        invalidatedActionIds.push(
          ...invalidatePendingActionsForInferences(ctx, [edge.targetId], `推演结论「${target.title}」出现新冲突待拍板`)
        );
      }
    }
  });

  return {
    inference: getInference(ctx, id)!,
    edges: createdEdges,
    invalidatedActionIds: [...new Set(invalidatedActionIds)],
  };
}

/** Direct Star-Map rejection: mark a single inference node rejected_by_human & invalidate dependent actions */
export function rejectInference(
  ctx: KernelDbContext,
  params: { inferenceId: string; reason: string }
): {
  inference: LoomInferenceNode;
  affectedActionIds: string[];
  rootDocAnchorRefs: Array<{ docId: string; anchorId: string }>;
} {
  const inf = getInference(ctx, params.inferenceId);
  if (!inf) throw new Error(`找不到推演节点：${params.inferenceId}`);
  const now = new Date().toISOString();
  let affectedActionIds: string[] = [];

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(`UPDATE loom_inferences SET rejected_by_human = 1, lifecycle = 'superseded', updated_at = ? WHERE project_id = ? AND id = ?`)
      .run(now, ctx.projectId, inf.id);
    affectedActionIds = invalidatePendingActionsForInferences(
      ctx,
      [inf.id],
      `星图推演节点「${inf.title}」已被用户标为有误（${params.reason}）`
    );
    appendFeedbackTx(ctx, {
      kind: "rejection",
      audience: "通用",
      channel: "star_map",
      docKind: inf.kind,
      summary: `用户在星图中指出推演有误「${inf.title}」：${params.reason}`,
      factOnly: false,
      actionId: null,
      evidenceVersionId: null,
    });
  });

  return {
    inference: getInference(ctx, inf.id)!,
    affectedActionIds,
    rootDocAnchorRefs: inf.anchorRefs.map((r) => ({ docId: r.docId, anchorId: r.anchorId })),
  };
}

export function findUnresolvedConflictBlockingDraft(
  ctx: KernelDbContext,
  compiledInferenceIds: string[],
  conflictSlotKey: string | null
): LoomInferenceNode | null {
  const activeConflicts = listInferences(ctx).filter(
    (i) => !i.resolvedByHuman && !i.rejectedByHuman && (i.kind === "conflict" || i.lifecycle === "disputed")
  );
  const compiledSet = new Set(compiledInferenceIds);

  for (const conf of activeConflicts) {
    if (compiledSet.has(conf.id)) return conf;
    if (conflictSlotKey && conf.slotKey === conflictSlotKey) return conf;
  }

  // Check unresolved contradicts edges directly attached to compiled inferences
  const edges = listInferenceEdges(ctx);
  for (const e of edges) {
    if (e.edgeKind !== "contradicts") continue;
    if (compiledSet.has(e.sourceId) || compiledSet.has(e.targetId)) {
      const src = getInference(ctx, e.sourceId);
      const dst = getInference(ctx, e.targetId);
      if (src && !src.resolvedByHuman && src.lifecycle === "disputed") return src;
      if (dst && !dst.resolvedByHuman && dst.lifecycle === "disputed") return dst;
    }
  }

  return null;
}
