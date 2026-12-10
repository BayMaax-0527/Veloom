import { randomUUID } from "node:crypto";
import {
  LOOM_MAX_DOC_CHARS,
  type LoomActionItem,
  type LoomDispatchAuditRecord,
  type LoomDispatchPreview,
  type LoomDocFullRecord,
  type LoomEvidenceRecord,
} from "../../shared/src/LoomTypes.js";
import {
  LoomGuardrailError,
  assertDispatchAuthorized,
  classifyDraftEdit,
  computeApprovalHash,
} from "./Guardrails.js";
import {
  type KernelDbContext,
  appendFeedbackTx,
  getAction,
  getActiveUnknownAttempt,
  getAllSectionAnchorsMap,
  getDispatchAttempt,
  invalidatePendingActionsForAnchors,
} from "./KernelContext.js";
import { appendVerifiedMatterDocProgress, humanEditDoc, readDoc } from "./KernelDocs.js";
import { getSelfAnchor, recordEvidence } from "./KernelEvidenceRules.js";
import { runImmediateTx } from "./Schema.js";

// ---------------------------------------------------------------------------
// Draft Save & Guardrail #9 Dispatch Lifecycle (Issue -> Complete -> Reconcile)
// ---------------------------------------------------------------------------

/** Run once after the desktop acquires its single-instance lock, before dispatch is enabled. */
export function recoverInterruptedDispatches(ctx: KernelDbContext): number {
  return runImmediateTx(ctx.db, () => {
    const now = new Date().toISOString();
    ctx.db.prepare(
      `UPDATE loom_actions SET status = 'unknown', updated_at = ?
       WHERE project_id = ? AND action_id IN
         (SELECT action_id FROM loom_dispatch_audit WHERE project_id = ? AND status = 'issued')`
    ).run(now, ctx.projectId, ctx.projectId);
    const result = ctx.db.prepare(
      `UPDATE loom_dispatch_audit SET status = 'unknown', updated_at = ?, error_message = ?
       WHERE project_id = ? AND status = 'issued'`
    ).run(now, "上次派发中断，尚无回执，请核对实际结果", ctx.projectId);
    return Number(result.changes);
  });
}

/** State #4: Save draft edit without dispatching -> ZERO reverse impact on docs/rules/Few-Shot! */
export function saveDraftEdit(
  ctx: KernelDbContext,
  params: {
    actionId: string;
    draftText: string;
    dispatchPreview?: LoomDispatchPreview | null;
  }
): LoomActionItem {
  runImmediateTx(ctx.db, () => {
    const action = getAction(ctx, params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    if (action.status !== "pending" && action.status !== "draft_saved") {
      throw new LoomGuardrailError("DRAFT_NOT_EDITABLE", `当前行动卡状态为 ${action.status}，无法修改派发草稿`);
    }
    const nextPreview = params.dispatchPreview === undefined ? action.dispatchPreview : params.dispatchPreview;
    const approvalHash = computeApprovalHash({
      actionId: action.actionId,
      actionKind: action.actionKind,
      draftText: params.draftText,
      dispatchPreview: nextPreview,
    });
    const now = new Date().toISOString();
    ctx.db
      .prepare(
        `UPDATE loom_actions
         SET status = 'draft_saved', draft_text = ?, dispatch_preview_json = ?,
             approval_hash = ?, stale_needs_refresh = 0, stale_reason = NULL, updated_at = ?
         WHERE project_id = ? AND action_id = ?`
      )
      .run(
        params.draftText,
        nextPreview ? JSON.stringify(nextPreview) : null,
        approvalHash,
        now,
        ctx.projectId,
        action.actionId
      );
  });
  return getAction(ctx, params.actionId)!;
}

/** Guardrail #9 Step 1: Verify approval hash & unknown lock, then persist issued attempt BEFORE I/O */
export function issueDispatchAttempt(
  ctx: KernelDbContext,
  params: {
    actionId: string;
    providedApprovalHash: string;
  }
): LoomDispatchAuditRecord {
  const attemptId = `att_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
  runImmediateTx(ctx.db, () => {
    const action = getAction(ctx, params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    assertDispatchAuthorized({
      action,
      providedApprovalHash: params.providedApprovalHash,
      activeUnknownAttempt: getActiveUnknownAttempt(ctx, action.actionId),
    });
    const issued = ctx.db.prepare(
      "SELECT 1 FROM loom_dispatch_audit WHERE project_id = ? AND action_id = ? AND status = 'issued' LIMIT 1"
    ).get(ctx.projectId, action.actionId);
    if (issued || (action.status !== "pending" && action.status !== "draft_saved")) {
      throw new LoomGuardrailError("DISPATCH_NOT_PENDING", `当前行动卡状态为 ${action.status}，无法再次派发`);
    }
    const now = new Date().toISOString();
    const adapterKind = action.dispatchPreview?.adapterKind ?? "manual_copy";
    const channelLabel = action.dispatchPreview?.channelLabel ?? "手动执行";
    const previewJson = JSON.stringify(action.dispatchPreview ?? {});
    ctx.db
      .prepare(
        `INSERT INTO loom_dispatch_audit (
          project_id, attempt_id, action_id, approval_hash, adapter_kind, channel_label,
          preview_json, status, receipt_id, receipt_json, error_message, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'issued', NULL, NULL, NULL, ?, ?)`
      )
      .run(ctx.projectId, attemptId, action.actionId, params.providedApprovalHash, adapterKind, channelLabel, previewJson, now, now);

    ctx.db
      .prepare(`UPDATE loom_actions SET status = 'issued', updated_at = ? WHERE project_id = ? AND action_id = ?`)
      .run(now, ctx.projectId, action.actionId);
  });

  return getDispatchAttempt(ctx, attemptId)!;
}

/** States #2 & #3 (+ unknown lock): Finalize dispatch result with receipt backfill & dual-track Draft-Diff learning */
export function completeDispatchAttempt(
  ctx: KernelDbContext,
  params: {
    attemptId: string;
    outcome: "dispatched" | "failed" | "unknown";
    receiptId?: string | null;
    receiptPayload?: Record<string, unknown> | null;
    errorMessage?: string | null;
    audience?: string;
    docKind?: string;
  }
): {
  attempt: LoomDispatchAuditRecord;
  action: LoomActionItem;
  receiptEvidence: LoomEvidenceRecord | null;
  diffFeedback: { changed: boolean; factOnly: boolean; summary: string } | null;
} {
  const attempt = getDispatchAttempt(ctx, params.attemptId);
  if (!attempt) throw new Error(`找不到发布尝试记录：${params.attemptId}`);
  const action = getAction(ctx, attempt.actionId)!;
  // Never overwrite an already-terminal dispatch attempt (`dispatched` / `failed`),
  // while still allowing `unknown` attempts to reconcile via `reconcileDispatchAttempt`.
  if (attempt.status === "dispatched" || attempt.status === "failed") {
    return {
      attempt,
      action,
      receiptEvidence: null,
      diffFeedback: null,
    };
  }
  const now = new Date().toISOString();

  // Missing receipt on supposed success MUST fall into unknown lock!
  const effectiveOutcome =
    params.outcome === "dispatched" && !params.receiptId?.trim() ? "unknown" : params.outcome;

  if (effectiveOutcome === "unknown") {
    runImmediateTx(ctx.db, () => {
      ctx.db
        .prepare(`UPDATE loom_dispatch_audit SET status = 'unknown', error_message = ?, updated_at = ? WHERE project_id = ? AND attempt_id = ?`)
        .run(params.errorMessage ?? "未获取到可验证回执，已锁定防盲目重发", now, ctx.projectId, attempt.attemptId);
      ctx.db
        .prepare(`UPDATE loom_actions SET status = 'unknown', updated_at = ? WHERE project_id = ? AND action_id = ?`)
        .run(now, ctx.projectId, action.actionId);
    });
    return {
      attempt: getDispatchAttempt(ctx, attempt.attemptId)!,
      action: getAction(ctx, action.actionId)!,
      receiptEvidence: null,
      diffFeedback: null,
    };
  }

  if (effectiveOutcome === "failed") {
    runImmediateTx(ctx.db, () => {
      ctx.db
        .prepare(`UPDATE loom_dispatch_audit SET status = 'failed', error_message = ?, updated_at = ? WHERE project_id = ? AND attempt_id = ?`)
        .run(params.errorMessage ?? "执行失败", now, ctx.projectId, attempt.attemptId);
      ctx.db
        .prepare(`UPDATE loom_actions SET status = 'pending', updated_at = ? WHERE project_id = ? AND action_id = ?`)
        .run(now, ctx.projectId, action.actionId);
    });
    return {
      attempt: getDispatchAttempt(ctx, attempt.attemptId)!,
      action: getAction(ctx, action.actionId)!,
      receiptEvidence: null,
      diffFeedback: null,
    };
  }

  // Dispatched with verifiable receipt! Backfill receipt into Episodic Memory + dual-track Draft-Diff feedback
  const finalText = action.draftText ?? action.aiDraftText ?? "";
  const { record: receiptEvidence } = recordEvidence(ctx, {
    sourceKind: "dispatch_receipt",
    sourceLocator: `${attempt.adapterKind}:${action.dispatchPreview?.targetLabel ?? action.actionId}#${params.receiptId}`,
    channelId: attempt.channelLabel,
    isolationKey: `receipt:${attempt.attemptId}`,
    eventAt: now,
    actorPrincipal: getSelfAnchor(ctx)?.ownerPrincipal ?? action.ownerPrincipal,
    isOwnerAction: true,
    excerpt: `已授权通过「${attempt.channelLabel}」发送至「${action.dispatchPreview?.targetLabel ?? ""}」（回执 ${params.receiptId}）：${finalText.slice(0, 180)}`,
    metadata: {
      attemptId: attempt.attemptId,
      actionId: action.actionId,
      receiptId: params.receiptId,
      receiptPayload: params.receiptPayload ?? {},
    },
  });

  const diffFeedback =
    action.aiDraftText != null ? classifyDraftEdit(action.aiDraftText, finalText) : null;

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_dispatch_audit
         SET status = 'dispatched', receipt_id = ?, receipt_json = ?, updated_at = ?
         WHERE project_id = ? AND attempt_id = ?`
      )
      .run(
        params.receiptId!,
        params.receiptPayload ? JSON.stringify(params.receiptPayload) : null,
        now,
        ctx.projectId,
        attempt.attemptId
      );

    ctx.db
      .prepare(`UPDATE loom_actions SET status = 'dispatched', updated_at = ? WHERE project_id = ? AND action_id = ?`)
      .run(now, ctx.projectId, action.actionId);

    // Section 6.2 #2: Auto-clear duplicate open actions on the same threadKey after real receipt
    if (action.threadKey) {
      ctx.db
        .prepare(
          `UPDATE loom_actions
           SET status = 'completed_manually', approval_hash = NULL, stale_reason = ?, updated_at = ?
           WHERE project_id = ? AND thread_key = ? AND action_id != ? AND status IN ('pending', 'draft_saved', 'plan_saved')`
        )
        .run(`同线程已通过回执 ${params.receiptId} 完成外发，自动消警`, now, ctx.projectId, action.threadKey, action.actionId);
    }

    if (diffFeedback) {
      appendFeedbackTx(ctx, {
        kind: diffFeedback.changed ? "draft_diff" : "zero_edit_accept",
        audience: params.audience ?? action.dispatchPreview?.targetLabel ?? "通用",
        channel: attempt.channelLabel,
        docKind: params.docKind ?? action.actionKind,
        summary: diffFeedback.summary,
        factOnly: diffFeedback.factOnly,
        actionId: action.actionId,
        evidenceVersionId: receiptEvidence.versionId,
      });
    }

    // Section 6.2 #3: If edited draft changed factual/date/commitment terms, mark sibling actions stale
    if (diffFeedback?.changed && diffFeedback.factOnly && action.compiledAnchorIds.length > 0) {
      invalidatePendingActionsForAnchors(
        ctx,
        action.compiledAnchorIds,
        `关联草稿「${action.title}」已按新事实口径发送（回执 ${params.receiptId}），请同步核对`
      );
    }
  });

  // Section 6.2 #2 & #3: Write verified dispatch progress / edited commitment back to linked matter doc
  const anchorMap = getAllSectionAnchorsMap(ctx);
  const candidateDocIds = [
    ...new Set(
      action.compiledAnchorIds
        .map((aid) => anchorMap.get(aid)?.docId)
        .filter((id): id is string => Boolean(id))
    ),
  ];
  let targetMatterDoc: LoomDocFullRecord | null = null;
  for (const did of candidateDocIds) {
    const candidate = readDoc(ctx, did, "full");
    if (candidate && candidate.index.role === "matter") {
      targetMatterDoc = candidate;
      break;
    }
  }
  if (targetMatterDoc) {
    const progressLine = `- [${now.slice(0, 16)}] 已通过「${attempt.channelLabel}」执行（回执 ${params.receiptId}）：${finalText.slice(0, 160).replace(/\s+/g, " ")}`;
    const heading = "## 推进与回执记录";
    const nextBody = targetMatterDoc.body.includes(heading)
      ? `${targetMatterDoc.body.trimEnd()}\n${progressLine}\n`
      : `${targetMatterDoc.body.trimEnd()}\n\n${heading}\n${progressLine}\n`;
    if (nextBody.length <= LOOM_MAX_DOC_CHARS) {
      // Backfill is best-effort AFTER verified dispatch is committed; never fail or roll back a dispatched receipt.
      try {
        if (diffFeedback?.changed && diffFeedback.factOnly) {
          // Enter soft protection (conflictHitCount = 0) when user edited factual commitment before sending,
          // without double-recording a non-factOnly human_edit feedback entry!
          humanEditDoc(ctx, { docId: targetMatterDoc.index.docId, body: nextBody, recordFeedback: false });
        } else {
          appendVerifiedMatterDocProgress(ctx, targetMatterDoc, nextBody, receiptEvidence.versionId, now);
        }
      } catch {
        // Ignore quota / disk backfill errors so verified external dispatch remains strictly committed
      }
    }
  }

  return {
    attempt: getDispatchAttempt(ctx, attempt.attemptId)!,
    action: getAction(ctx, action.actionId)!,
    receiptEvidence,
    diffFeedback,
  };
}

/** Reconcile an unknown dispatch lock after verifying remote state or manual confirmation */
export function reconcileDispatchAttempt(
  ctx: KernelDbContext,
  params: {
    attemptId: string;
    resolvedStatus: "dispatched" | "failed";
    receiptId?: string | null;
    receiptPayload?: Record<string, unknown> | null;
    note?: string;
  }
): { attempt: LoomDispatchAuditRecord; action: LoomActionItem } {
  const attempt = getDispatchAttempt(ctx, params.attemptId);
  if (!attempt) throw new Error(`找不到发布尝试记录：${params.attemptId}`);
  if (attempt.status !== "unknown") {
    throw new Error(`该尝试记录当前状态为 ${attempt.status}，无需 reconcile 解锁`);
  }

  if (params.resolvedStatus === "dispatched") {
    const res = completeDispatchAttempt(ctx, {
      attemptId: params.attemptId,
      outcome: "dispatched",
      receiptId: params.receiptId || `reconciled_${attempt.attemptId}`,
      receiptPayload: { ...(params.receiptPayload ?? {}), reconciledNote: params.note ?? "" },
    });
    return { attempt: res.attempt, action: res.action };
  }

  const now = new Date().toISOString();
  const action = getAction(ctx, attempt.actionId)!;
  const freshHash = computeApprovalHash({
    actionId: action.actionId,
    actionKind: action.actionKind,
    draftText: action.draftText,
    dispatchPreview: action.dispatchPreview,
  });

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_dispatch_audit
         SET status = 'reconciled', error_message = ?, updated_at = ?
         WHERE project_id = ? AND attempt_id = ?`
      )
      .run(params.note ?? "核对确认未发送，已解锁可重新授权", now, ctx.projectId, attempt.attemptId);
    ctx.db
      .prepare(`UPDATE loom_actions SET status = 'pending', approval_hash = ?, updated_at = ? WHERE project_id = ? AND action_id = ?`)
      .run(freshHash, now, ctx.projectId, action.actionId);
  });

  return {
    attempt: getDispatchAttempt(ctx, attempt.attemptId)!,
    action: getAction(ctx, action.actionId)!,
  };
}
