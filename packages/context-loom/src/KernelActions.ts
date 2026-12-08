import { randomUUID } from "node:crypto";
import type {
  LoomActionItem,
  LoomDomainScope,
  LoomEvidenceRecord,
  LoomReasoningView,
  LoomSubmitActionInput,
  LoomUserRule,
} from "../../shared/src/LoomTypes.js";
import {
  LoomGuardrailError,
  assertActionNotAlreadyHandled,
  assertEvidenceRequired,
  assertOwnerAccountableForAction,
  computeApprovalHash,
} from "./Guardrails.js";
import {
  type KernelDbContext,
  appendFeedbackTx,
  findPrimaryMatterDocId,
  getAction,
  getInference,
  invalidatePendingActionsForInferences,
} from "./KernelContext.js";
import { humanEditDoc, readDoc } from "./KernelDocs.js";
import { getSelfAnchor, recordEvidence, setHumanRule } from "./KernelEvidenceRules.js";
import { findUnresolvedConflictBlockingDraft } from "./KernelInferences.js";
import { runImmediateTx } from "./Schema.js";

// ---------------------------------------------------------------------------
// Primitive #13: loom_submit_action (Guardrails #1, #3, #4, #7)
// ---------------------------------------------------------------------------

export function submitAction(ctx: KernelDbContext, input: LoomSubmitActionInput): LoomActionItem {
  // Guardrail #1: Evidence required
  assertEvidenceRequired(input.evidenceVersionIds, `行动卡「${input.title}」`);
  const selfAnchor = getSelfAnchor(ctx);

  // Guardrail #3: Owner accountability
  assertOwnerAccountableForAction(selfAnchor, input.ownerPrincipal);

  // Guardrail #7: Already-Handled gate, sticky dismissal, cycle action cap
  const stickyRow = ctx.db
    .prepare(`SELECT reason_kind FROM loom_sticky_dismissals WHERE project_id = ? AND fingerprint = ?`)
    .get(ctx.projectId, input.fingerprint) as { reason_kind: string } | undefined;

  const cycleCount = input.cycleRunId
    ? Number(
        (
          ctx.db
            .prepare(`SELECT COUNT(*) AS cnt FROM loom_actions WHERE project_id = ? AND cycle_run_id = ?`)
            .get(ctx.projectId, input.cycleRunId) as { cnt: number }
        ).cnt
      )
    : 0;

  // Also check if an identical active fingerprint already exists
  const dupRow = ctx.db
    .prepare(
      `SELECT action_id FROM loom_actions
       WHERE project_id = ? AND fingerprint = ? AND status IN ('pending', 'draft_saved', 'plan_saved', 'executing', 'awaiting_review', 'issued', 'unknown')`
    )
    .get(ctx.projectId, input.fingerprint) as { action_id: string } | undefined;
  if (dupRow) {
    return getAction(ctx, dupRow.action_id)!;
  }

  assertActionNotAlreadyHandled({
    threadLastActorIsOwner: input.threadLastActorIsOwner,
    stickyDismissalReason: stickyRow?.reason_kind ?? null,
    cycleActionCount: cycleCount,
  });

  // Guardrail #4: Precise Claim-Level Conflict Blocking for drafts & execution plans!
  // Only blocks drafts/plans that actually depend on an unresolved conflict slot/inference; unrelated items pass!
  if (input.actionKind === "draft" || input.actionKind === "plan") {
    const blockingConflict = findUnresolvedConflictBlockingDraft(
      ctx,
      input.compiledInferenceIds,
      input.conflictSlotKey ?? null
    );
    if (blockingConflict) {
      throw new LoomGuardrailError(
        "CONFLICT_BLOCKS_DRAFT",
        `铁律 #4 精确拦截：${input.actionKind === "plan" ? "执行方案" : "草稿"}「${input.title}」依赖尚未拍板的冲突槽位「${blockingConflict.slotKey ?? blockingConflict.title}」，请先推送决策建议卡交由用户裁决`,
        { conflictInferenceId: blockingConflict.id, slotKey: blockingConflict.slotKey }
      );
    }
  }

  if (input.actionKind === "plan" && !input.executionPlan) {
    throw new LoomGuardrailError(
      "MISSING_EXECUTION_PLAN",
      `提交执行方案「${input.title}」时必须附带结构化 executionPlan（包含分类、产物清单与分步计划）`
    );
  }

  // Guardrail #10: Work vs Personal Domain Isolation on generated drafts & execution plans
  const citedDomains = new Set<LoomDomainScope>();
  for (const evId of input.evidenceVersionIds) {
    const evRow = ctx.db
      .prepare(`SELECT metadata_json FROM loom_evidence WHERE project_id = ? AND version_id = ?`)
      .get(ctx.projectId, evId) as { metadata_json?: string } | undefined;
    if (evRow?.metadata_json) {
      try {
        const meta = JSON.parse(evRow.metadata_json) as Record<string, unknown>;
        if (meta.domainScope === "personal" || meta.domainScope === "work") {
          citedDomains.add(meta.domainScope);
        }
      } catch {
        // ignore malformed metadata json
      }
    }
  }
  const domainScope: LoomDomainScope =
    input.domainScope === "personal" || input.domainScope === "work"
      ? input.domainScope
      : citedDomains.has("personal") && !citedDomains.has("work")
        ? "personal"
        : "work";

  if (input.actionKind === "draft" || input.actionKind === "plan") {
    if (domainScope === "work" && citedDomains.has("personal")) {
      throw new LoomGuardrailError(
        "DOMAIN_ISOLATION_VIOLATION",
        `工作/个人隔离拦截：工作${input.actionKind === "plan" ? "方案" : "草稿"}「${input.title}」引用了个人域证据，请拆分为独立个人事项`
      );
    }
    if (domainScope === "personal" && citedDomains.has("work")) {
      throw new LoomGuardrailError(
        "DOMAIN_ISOLATION_VIOLATION",
        `工作/个人隔离拦截：个人${input.actionKind === "plan" ? "方案" : "草稿"}「${input.title}」引用了工作域证据，请拆分处理避免串台`
      );
    }
  }

  // Surface any soft-protected human-edit conflict notes transparently in reasoningView
  const conflictNotes = [...(input.reasoningView.humanEditConflictNotes ?? [])];
  for (const infId of input.compiledInferenceIds) {
    const inf = getInference(ctx, infId);
    if (inf?.humanEditConflictNote && !conflictNotes.includes(inf.humanEditConflictNote)) {
      conflictNotes.push(inf.humanEditConflictNote);
    }
  }
  const finalReasoningView: LoomReasoningView = {
    ...input.reasoningView,
    humanEditConflictNotes: conflictNotes.length > 0 ? conflictNotes : undefined,
  };

  const actionId = `act_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const now = new Date().toISOString();
  const draftText = input.aiDraftText ?? null;
  const approvalHash =
    input.actionKind === "draft"
      ? computeApprovalHash({
          actionId,
          actionKind: input.actionKind,
          draftText,
          dispatchPreview: input.dispatchPreview ?? null,
        })
      : null;

  const planJson = input.executionPlan ? JSON.stringify(input.executionPlan) : null;

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO loom_actions (
          project_id, action_id, action_kind, domain_scope, status, title, short_label, owner_principal,
          reasoning_view_json, compiled_anchor_ids_json, compiled_inference_ids_json,
          compiled_rule_ids_json, evidence_version_ids_json, conflict_slot_key, thread_key,
          fingerprint, cycle_run_id, stale_needs_refresh, stale_reason, approval_hash,
          ai_draft_text, draft_text, dispatch_preview_json,
          ai_execution_plan_json, execution_plan_json, linked_session_id, execution_summary, produced_artifacts_json,
          decision_options_json, chosen_option_id, chosen_summary, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?, NULL, NULL, ?, ?)`
      )
      .run(
        ctx.projectId,
        actionId,
        input.actionKind,
        domainScope,
        input.title.trim(),
        (input.shortLabel ?? input.title).trim(),
        input.ownerPrincipal.trim(),
        JSON.stringify(finalReasoningView),
        JSON.stringify([...new Set(input.compiledAnchorIds)]),
        JSON.stringify([...new Set(input.compiledInferenceIds)]),
        JSON.stringify([...new Set(input.compiledRuleIds ?? [])]),
        JSON.stringify([...new Set(input.evidenceVersionIds)]),
        input.conflictSlotKey ?? null,
        input.threadKey ?? null,
        input.fingerprint,
        input.cycleRunId ?? null,
        approvalHash,
        input.aiDraftText ?? null,
        draftText,
        input.dispatchPreview ? JSON.stringify(input.dispatchPreview) : null,
        planJson,
        planJson,
        JSON.stringify(input.decisionOptions ?? []),
        now,
        now
      );
  });

  return getAction(ctx, actionId)!;
}

// ---------------------------------------------------------------------------
// Section 6.2 Action Lifecycle Operations (Decision / Done / Dismiss / Reject / Delete)
// ---------------------------------------------------------------------------

/** State #1: Decision Proposal decided -> write back matter doc (soft protection) + resolve conflict + unlock downstream drafts */
export function decideAction(
  ctx: KernelDbContext,
  params: {
    actionId: string;
    chosenOptionId?: string | null;
    chosenSummary: string;
    targetMatterDocId?: string | null;
    rationale?: string;
  }
): {
  action: LoomActionItem;
  evidence: LoomEvidenceRecord;
  resolvedInferenceIds: string[];
  unlockedActionIds: string[];
  updatedDocId: string | null;
} {
  const action = getAction(ctx, params.actionId);
  if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
  const now = new Date().toISOString();

  const { record: decisionEvidence } = recordEvidence(ctx, {
    sourceKind: "human_decision",
    sourceLocator: `action:${action.actionId}`,
    channelId: "veloom_todo",
    isolationKey: `decision:${action.actionId}`,
    eventAt: now,
    actorPrincipal: getSelfAnchor(ctx)?.ownerPrincipal ?? action.ownerPrincipal,
    isOwnerAction: true,
    excerpt: `用户拍板「${action.title}」：${params.chosenSummary}${params.rationale ? `（理由：${params.rationale}）` : ""}`,
    metadata: { actionId: action.actionId, chosenOptionId: params.chosenOptionId ?? null },
  });

  const resolvedInferenceIds: string[] = [];
  const unlockedActionIds: string[] = [];

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_actions
         SET status = 'decided', chosen_option_id = ?, chosen_summary = ?, updated_at = ?
         WHERE project_id = ? AND action_id = ?`
      )
      .run(params.chosenOptionId ?? null, params.chosenSummary.trim(), now, ctx.projectId, action.actionId);

    // Resolve associated conflict inferences
    for (const infId of action.compiledInferenceIds) {
      const inf = getInference(ctx, infId);
      if (inf && (inf.kind === "conflict" || inf.lifecycle === "disputed")) {
        ctx.db
          .prepare(
            `UPDATE loom_inferences
             SET kind = 'conclusion', lifecycle = 'active', resolved_by_human = 1,
                 summary = ?, evidence_version_ids_json = ?, updated_at = ?
             WHERE project_id = ? AND id = ?`
          )
          .run(
            `${inf.summary}（已拍板：${params.chosenSummary.trim()}）`,
            JSON.stringify([...new Set([...inf.evidenceVersionIds, decisionEvidence.versionId])]),
            now,
            ctx.projectId,
            inf.id
          );
        resolvedInferenceIds.push(inf.id);
      }
    }

    // Mark any pending downstream actions tied to this conflictSlotKey as ready to refresh / unlocked
    if (action.conflictSlotKey) {
      const downstream = ctx.db
        .prepare(
          `SELECT action_id FROM loom_actions
           WHERE project_id = ? AND action_id != ? AND conflict_slot_key = ? AND status IN ('pending', 'draft_saved', 'plan_saved')`
        )
        .all(ctx.projectId, action.actionId, action.conflictSlotKey) as Array<{ action_id: string }>;
      for (const row of downstream) {
        ctx.db
          .prepare(
            `UPDATE loom_actions
             SET stale_needs_refresh = 1, stale_reason = ?, approval_hash = NULL, updated_at = ?
             WHERE project_id = ? AND action_id = ?`
          )
          .run(`冲突已拍板（${params.chosenSummary.trim()}），可刷新草稿补全口径`, now, ctx.projectId, row.action_id);
        unlockedActionIds.push(row.action_id);
      }
    }

    if (params.rationale?.trim()) {
      appendFeedbackTx(ctx, {
        kind: "decision",
        audience: "通用",
        channel: "todo_decision",
        docKind: "matter",
        summary: `拍板「${action.title}」选择「${params.chosenSummary.trim()}」，理由：${params.rationale.trim()}`,
        factOnly: false,
        actionId: action.actionId,
        evidenceVersionId: decisionEvidence.versionId,
      });
    }
  });

  // Write back settled decision into target matter doc (with human-edited soft protection)
  const targetDocId = params.targetMatterDocId ?? findPrimaryMatterDocId(ctx, action.compiledAnchorIds);
  let updatedDocId: string | null = null;
  if (targetDocId) {
    const doc = readDoc(ctx, targetDocId, "full");
    if (doc) {
      const decisionLine = `- [已拍板 ${now.slice(0, 10)}] ${action.title}：${params.chosenSummary.trim()}`;
      const nextBody = doc.body.includes("## 当前明确结论")
        ? doc.body.replace("## 当前明确结论", `## 当前明确结论\n${decisionLine}`)
        : `${doc.body.trim()}\n\n## 当前明确结论\n${decisionLine}\n`;
      humanEditDoc(ctx, { docId: doc.index.docId, body: nextBody });
      updatedDocId = doc.index.docId;
    }
  }

  return {
    action: getAction(ctx, action.actionId)!,
    evidence: decisionEvidence,
    resolvedInferenceIds,
    unlockedActionIds,
    updatedDocId,
  };
}

/** State #5: Mark Todo completed manually -> record evidence + release blocks edges */
export function completeActionManually(
  ctx: KernelDbContext,
  params: { actionId: string; note?: string }
): {
  action: LoomActionItem;
  evidence: LoomEvidenceRecord;
  clearedBlockingEdgeIds: string[];
} {
  const action = getAction(ctx, params.actionId);
  if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
  const now = new Date().toISOString();

  const { record: evidence } = recordEvidence(ctx, {
    sourceKind: "human_marked_done",
    sourceLocator: `action:${action.actionId}`,
    channelId: "veloom_todo",
    isolationKey: `done:${action.actionId}`,
    eventAt: now,
    actorPrincipal: getSelfAnchor(ctx)?.ownerPrincipal ?? action.ownerPrincipal,
    isOwnerAction: true,
    excerpt: `用户确认已完成「${action.title}」${params.note ? `：${params.note}` : ""}`,
    metadata: { actionId: action.actionId },
  });

  const clearedBlockingEdgeIds: string[] = [];
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(`UPDATE loom_actions SET status = 'completed_manually', updated_at = ? WHERE project_id = ? AND action_id = ?`)
      .run(now, ctx.projectId, action.actionId);

    for (const infId of action.compiledInferenceIds) {
      const blocking = ctx.db
        .prepare(`SELECT id FROM loom_inference_edges WHERE project_id = ? AND source_id = ? AND edge_kind = 'blocks'`)
        .all(ctx.projectId, infId) as Array<{ id: string }>;
      for (const e of blocking) {
        ctx.db.prepare(`DELETE FROM loom_inference_edges WHERE project_id = ? AND id = ?`).run(ctx.projectId, e.id);
        clearedBlockingEdgeIds.push(e.id);
      }
    }
  });

  return {
    action: getAction(ctx, action.actionId)!,
    evidence,
    clearedBlockingEdgeIds,
  };
}

/** State #6: Dismiss / Ignore -> sticky fingerprint, optional human_authored suppression rule, NEVER mutate facts */
export function dismissAction(
  ctx: KernelDbContext,
  params: {
    actionId: string;
    suppressCategory?: { audience: string; channel: string; docKind: string; statement: string };
  }
): { action: LoomActionItem; createdRule: LoomUserRule | null } {
  const action = getAction(ctx, params.actionId);
  if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
  const now = new Date().toISOString();

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(`UPDATE loom_actions SET status = 'dismissed', updated_at = ? WHERE project_id = ? AND action_id = ?`)
      .run(now, ctx.projectId, action.actionId);

    ctx.db
      .prepare(
        `INSERT OR REPLACE INTO loom_sticky_dismissals (project_id, fingerprint, reason_kind, created_at)
         VALUES (?, ?, 'dismissed', ?)`
      )
      .run(ctx.projectId, action.fingerprint, now);

    appendFeedbackTx(ctx, {
      kind: "dismiss",
      audience: action.dispatchPreview?.targetLabel ?? "通用",
      channel: action.dispatchPreview?.channelLabel ?? "todo",
      docKind: action.actionKind,
      summary: `用户忽略事项「${action.title}」（已记入粘性指纹永不复扰）`,
      factOnly: false,
      actionId: action.actionId,
      evidenceVersionId: null,
    });
  });

  const createdRule = params.suppressCategory
    ? setHumanRule(ctx, {
        strength: "hard",
        audience: params.suppressCategory.audience,
        channel: params.suppressCategory.channel,
        docKind: params.suppressCategory.docKind,
        statement: params.suppressCategory.statement,
        enabled: true,
      })
    : null;

  return { action: getAction(ctx, action.actionId)!, createdRule };
}

/** State #7: Reject as wrong -> mark Star rejected_by_human + cancel/stale sibling drafts + return root anchors to fix */
export function rejectActionAsWrong(
  ctx: KernelDbContext,
  params: {
    actionId: string;
    reason: string;
    wrongInferenceIds?: string[];
  }
): {
  action: LoomActionItem;
  rejectedInferenceIds: string[];
  affectedSiblingActionIds: string[];
  rootDocAnchorRefs: Array<{ docId: string; anchorId: string }>;
} {
  const action = getAction(ctx, params.actionId);
  if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
  const now = new Date().toISOString();
  const targetInfIds =
    params.wrongInferenceIds && params.wrongInferenceIds.length > 0
      ? params.wrongInferenceIds
      : action.compiledInferenceIds;

  const rootDocAnchorRefs: Array<{ docId: string; anchorId: string }> = [];
  const seenAnchors = new Set<string>();
  for (const infId of targetInfIds) {
    const inf = getInference(ctx, infId);
    if (!inf) continue;
    for (const ref of inf.anchorRefs) {
      if (!seenAnchors.has(ref.anchorId)) {
        seenAnchors.add(ref.anchorId);
        rootDocAnchorRefs.push({ docId: ref.docId, anchorId: ref.anchorId });
      }
    }
  }

  let affectedSiblingActionIds: string[] = [];

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(`UPDATE loom_actions SET status = 'rejected_as_wrong', approval_hash = NULL, updated_at = ? WHERE project_id = ? AND action_id = ?`)
      .run(now, ctx.projectId, action.actionId);

    for (const infId of targetInfIds) {
      ctx.db
        .prepare(`UPDATE loom_inferences SET rejected_by_human = 1, lifecycle = 'superseded', updated_at = ? WHERE project_id = ? AND id = ?`)
        .run(now, ctx.projectId, infId);
    }

    affectedSiblingActionIds = invalidatePendingActionsForInferences(
      ctx,
      targetInfIds,
      `关联推演已被用户标为有误（${params.reason}）`
    ).filter((id) => id !== action.actionId);

    appendFeedbackTx(ctx, {
      kind: "rejection",
      audience: action.dispatchPreview?.targetLabel ?? "通用",
      channel: action.dispatchPreview?.channelLabel ?? "todo",
      docKind: action.actionKind,
      summary: `用户指出推演有误「${action.title}」：${params.reason}`,
      factOnly: false,
      actionId: action.actionId,
      evidenceVersionId: null,
    });
  });

  return {
    action: getAction(ctx, action.actionId)!,
    rejectedInferenceIds: targetInfIds,
    affectedSiblingActionIds,
    rootDocAnchorRefs,
  };
}

/** State #8: Delete action card -> tombstone only, ZERO doc mutation & ZERO negative style learning! */
export function deleteAction(ctx: KernelDbContext, actionId: string): { deleted: boolean } {
  const action = getAction(ctx, actionId);
  if (!action) return { deleted: false };
  const now = new Date().toISOString();

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(`UPDATE loom_actions SET status = 'deleted', approval_hash = NULL, updated_at = ? WHERE project_id = ? AND action_id = ?`)
      .run(now, ctx.projectId, actionId);
    ctx.db
      .prepare(
        `INSERT OR REPLACE INTO loom_sticky_dismissals (project_id, fingerprint, reason_kind, created_at)
         VALUES (?, ?, 'deleted_tombstone', ?)`
      )
      .run(ctx.projectId, action.fingerprint, now);
  });
  return { deleted: true };
}

/** Manually create a user-authored todo action card with explicit work/personal isolation & optional due date. */
export function createManualTodo(
  ctx: KernelDbContext,
  input: { title: string; domainScope: LoomDomainScope; notes?: string; dueAt?: string | null }
): LoomActionItem {
  const title = input.title.trim();
  if (!title) throw new Error("待办标题不能为空");
  const domainScope: LoomDomainScope = input.domainScope === "personal" ? "personal" : "work";
  const notes = (input.notes ?? "").trim();
  const dueAt = input.dueAt && input.dueAt.trim() ? input.dueAt.trim() : null;
  const now = new Date().toISOString();
  const actionId = `act_${randomUUID().slice(0, 12)}`;
  const selfAnchor = getSelfAnchor(ctx);
  const ownerPrincipal = selfAnchor?.ownerPrincipal?.trim() || "owner";

  const ev = recordEvidence(ctx, {
    sourceKind: "human_edit",
    sourceLocator: `manual:todo:${actionId}`,
    channelId: "manual_todo",
    isolationKey: `manual:${domainScope}`,
    eventAt: now,
    actorPrincipal: ownerPrincipal,
    isOwnerAction: true,
    excerpt: notes ? `${title}\n${notes}` : title,
    metadata: { domainScope, manualTodo: true, dueAt },
  }).record;

  const reasoningView: LoomReasoningView = {
    origin: "手动创建",
    goal: notes,
    considerations: "",
    appliedRules: [],
    risks: [],
    simulationCheck: "",
  };
  const shortLabel = title.length > 24 ? `${title.slice(0, 23)}…` : title;
  const fingerprint = `manual:${actionId}`;

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO loom_actions (
           project_id, action_id, action_kind, origin, domain_scope, status, due_at, snoozed_until,
           title, short_label, owner_principal, reasoning_view_json,
           compiled_anchor_ids_json, compiled_inference_ids_json, compiled_rule_ids_json,
           evidence_version_ids_json, conflict_slot_key, thread_key, fingerprint,
           cycle_run_id, stale_needs_refresh, stale_reason, approval_hash,
           ai_draft_text, draft_text, dispatch_preview_json, decision_options_json,
           chosen_option_id, chosen_summary, created_at, updated_at
         ) VALUES (?, ?, 'todo', 'user', ?, 'pending', ?, NULL, ?, ?, ?, ?, '[]', '[]', '[]', ?, NULL, NULL, ?, NULL, 0, NULL, NULL, NULL, NULL, NULL, '[]', NULL, NULL, ?, ?)`
      )
      .run(
        ctx.projectId,
        actionId,
        domainScope,
        dueAt,
        title,
        shortLabel,
        ownerPrincipal,
        JSON.stringify(reasoningView),
        JSON.stringify([ev.versionId]),
        fingerprint,
        now,
        now
      );
  });

  return getAction(ctx, actionId)!;
}

/** Update an existing todo item's title, work/personal scope, due date, and notes. */
export function updateManualTodo(
  ctx: KernelDbContext,
  input: {
    actionId: string;
    title: string;
    domainScope: LoomDomainScope;
    notes?: string;
    dueAt?: string | null;
  }
): LoomActionItem {
  const existing = getAction(ctx, input.actionId);
  if (!existing) throw new Error(`待办 ${input.actionId} 不存在`);
  const title = input.title.trim();
  if (!title) throw new Error("待办标题不能为空");
  const domainScope: LoomDomainScope = input.domainScope === "personal" ? "personal" : "work";
  const notes = (input.notes ?? "").trim();
  const dueAt = input.dueAt && input.dueAt.trim() ? input.dueAt.trim() : null;
  const shortLabel = title.length > 24 ? `${title.slice(0, 23)}…` : title;
  const now = new Date().toISOString();
  const nextReasoningView: LoomReasoningView =
    existing.origin === "user"
      ? {
          origin: "手动创建",
          goal: notes,
          considerations: "",
          appliedRules: [],
          risks: [],
          simulationCheck: "",
        }
      : {
          ...existing.reasoningView,
          goal: notes || existing.reasoningView.goal,
        };

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_actions
         SET title = ?, short_label = ?, domain_scope = ?, due_at = ?,
             reasoning_view_json = ?, updated_at = ?
         WHERE project_id = ? AND action_id = ?`
      )
      .run(
        title,
        shortLabel,
        domainScope,
        dueAt,
        JSON.stringify(nextReasoningView),
        now,
        ctx.projectId,
        input.actionId
      );
  });

  return getAction(ctx, input.actionId)!;
}

/** Manually switch an action card between Work and Personal domain scope, recording a correction entry. */
export function updateActionDomain(
  ctx: KernelDbContext,
  actionId: string,
  domainScope: LoomDomainScope
): LoomActionItem {
  const action = getAction(ctx, actionId);
  if (!action) throw new Error(`行动卡 ${actionId} 不存在`);
  const nextScope: LoomDomainScope = domainScope === "personal" ? "personal" : "work";
  if (action.domainScope === nextScope) return action;
  const now = new Date().toISOString();

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(`UPDATE loom_actions SET domain_scope = ?, updated_at = ? WHERE project_id = ? AND action_id = ?`)
      .run(nextScope, now, ctx.projectId, actionId);
    appendFeedbackTx(ctx, {
      kind: "human_edit",
      audience: action.dispatchPreview?.targetLabel ?? "通用",
      channel: action.dispatchPreview?.channelLabel ?? "todo",
      docKind: action.actionKind,
      summary: `用户将「${action.title}」归属域调整为「${nextScope === "personal" ? "个人" : "工作"}」`,
      factOnly: true,
      actionId,
      evidenceVersionId: null,
    });
  });

  return getAction(ctx, actionId)!;
}

/** Snooze or unsnooze an action card until an ISO timestamp (null clears snooze). */
export function snoozeAction(
  ctx: KernelDbContext,
  actionId: string,
  snoozedUntil: string | null
): LoomActionItem {
  const action = getAction(ctx, actionId);
  if (!action) throw new Error(`行动卡 ${actionId} 不存在`);
  const cleanUntil = snoozedUntil && snoozedUntil.trim() ? snoozedUntil.trim() : null;
  const now = new Date().toISOString();
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(`UPDATE loom_actions SET snoozed_until = ?, updated_at = ? WHERE project_id = ? AND action_id = ?`)
      .run(cleanUntil, now, ctx.projectId, actionId);
  });
  return getAction(ctx, actionId)!;
}

/** Reopen a completed/dismissed (or snoozed) action card back to active pending status. */
export function reopenAction(ctx: KernelDbContext, actionId: string): LoomActionItem {
  const action = getAction(ctx, actionId);
  if (!action) throw new Error(`行动卡 ${actionId} 不存在`);
  if (action.status === "dispatched" || action.status === "issued" || action.status === "unknown") {
    throw new Error("已外部发出的草稿无法重新打开");
  }
  const now = new Date().toISOString();
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_actions SET status = 'pending', snoozed_until = NULL, updated_at = ? WHERE project_id = ? AND action_id = ?`
      )
      .run(now, ctx.projectId, actionId);
  });
  return getAction(ctx, actionId)!;
}
