import {
  LOOM_MAX_DOC_CHARS,
  type LoomActionItem,
  type LoomActionStatus,
  type LoomEvidenceRecord,
  type LoomExecutionPlanCategory,
  type LoomExecutionPlanSpec,
  type LoomProducedArtifact,
} from "../../shared/src/LoomTypes.js";
import { submitAction } from "./KernelActions.js";
import {
  type KernelDbContext,
  appendFeedbackTx,
  getAction,
  getAllSectionAnchorsMap,
} from "./KernelContext.js";
import { appendVerifiedMatterDocProgress, readDoc } from "./KernelDocs.js";
import { getSelfAnchor, recordEvidence } from "./KernelEvidenceRules.js";
import { runImmediateTx } from "./Schema.js";

// ---------------------------------------------------------------------------
// Execution Plan Lifecycle (Approve -> Background Execute -> Review -> Accept)
// ---------------------------------------------------------------------------

/** Temp-save edits to an execution plan (ZERO reverse impact to docs/rules). */
export function savePlanEdit(
  ctx: KernelDbContext,
  params: { actionId: string; executionPlan: LoomExecutionPlanSpec }
): LoomActionItem {
  const action = getAction(ctx, params.actionId);
  if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
  if (action.actionKind !== "plan") throw new Error("仅执行方案类待办支持方案编辑暂存");
  const now = new Date().toISOString();
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_actions
         SET execution_plan_json = ?, status = 'plan_saved', stale_needs_refresh = 0, stale_reason = NULL, updated_at = ?
         WHERE project_id = ? AND action_id = ?`
      )
      .run(JSON.stringify(params.executionPlan), now, ctx.projectId, action.actionId);
  });
  return getAction(ctx, action.actionId)!;
}

/** Escalate a draft card into a full Execution Plan without losing anchors, inferences, or evidence. */
export function escalateDraftToPlan(
  ctx: KernelDbContext,
  params: {
    actionId: string;
    category?: LoomExecutionPlanCategory;
    reason?: string;
  }
): LoomActionItem {
  const action = getAction(ctx, params.actionId);
  if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
  if (action.actionKind !== "draft") throw new Error("仅预制草稿支持转为执行方案");
  const now = new Date().toISOString();
  const targetPath =
    action.dispatchPreview?.adapterKind === "local_workspace"
      ? String(
          action.dispatchPreview.payload.relativePath ??
            action.dispatchPreview.payload.filePath ??
            action.dispatchPreview.targetLabel ??
            ""
        ).trim()
      : "";
  const inferredCategory: LoomExecutionPlanCategory =
    params.category ??
    (/\.(ts|tsx|js|jsx|py|go|rs|java|c|cpp|h|css|scss|sql|sh)$/i.test(targetPath)
      ? "code"
      : /\.(pptx|docx|xlsx|pdf)$/i.test(targetPath)
        ? "office"
        : /\.(png|jpg|jpeg|webp|svg|gif)$/i.test(targetPath)
          ? "media"
          : "document");
  const synthesizedPlan: LoomExecutionPlanSpec = {
    category: inferredCategory,
    summary: params.reason?.trim()
      ? `${action.reasoningView.goal || action.title}（${params.reason.trim()}）`
      : action.reasoningView.goal || action.title,
    deliverables: targetPath
      ? [{ path: targetPath, description: action.title }]
      : [{ path: "待确定产出路径", description: action.title }],
    steps: [
      "核对关联脉络文档与项目现有文件上下文",
      action.draftText?.trim()
        ? `基于原有草稿方向完善并产出完整内容：${action.draftText.trim().slice(0, 120)}`
        : `完成「${action.title}」所需的全部文件编写与修改`,
      "自检产出物是否符合用户亲定规则与验收标准",
    ],
    expectedTools: ["项目文件读写", "脉络只读查阅"],
    acceptanceCriteria: ["产出物已落盘至项目空间且内容完整可预览"],
    followUpHint:
      action.dispatchPreview && action.dispatchPreview.adapterKind !== "local_workspace"
        ? {
            channelLabel: action.dispatchPreview.channelLabel,
            targetLabel: action.dispatchPreview.targetLabel,
          }
        : null,
  };
  const planJson = JSON.stringify(synthesizedPlan);
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_actions
         SET action_kind = 'plan', status = 'pending', approval_hash = NULL,
             ai_execution_plan_json = ?, execution_plan_json = ?, updated_at = ?
         WHERE project_id = ? AND action_id = ?`
      )
      .run(planJson, planJson, now, ctx.projectId, action.actionId);
  });
  return getAction(ctx, action.actionId)!;
}

/** Mark an Execution Plan as actively running in its bound background/quick-panel session. */
export function startPlanExecution(
  ctx: KernelDbContext,
  params: { actionId: string; sessionId: string }
): LoomActionItem {
  const action = getAction(ctx, params.actionId);
  if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
  if (action.actionKind !== "plan") throw new Error("仅执行方案类待办支持启动托管执行");
  const now = new Date().toISOString();
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_actions
         SET status = 'executing', linked_session_id = ?, stale_needs_refresh = 0, stale_reason = NULL, updated_at = ?
         WHERE project_id = ? AND action_id = ?`
      )
      .run(params.sessionId, now, ctx.projectId, action.actionId);
  });
  return getAction(ctx, action.actionId)!;
}

/** Record completed turn output & produced workspace artifacts -> transitions plan into awaiting_review. */
export function recordPlanExecutionTurnResult(
  ctx: KernelDbContext,
  params: {
    actionId: string;
    sessionId: string;
    summary: string;
    producedArtifacts: LoomProducedArtifact[];
  }
): LoomActionItem {
  const action = getAction(ctx, params.actionId);
  if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
  if (action.actionKind !== "plan") throw new Error("目标行动卡不是执行方案");
  const now = new Date().toISOString();
  const mergedMap = new Map<string, LoomProducedArtifact>();
  for (const prev of action.producedArtifacts) mergedMap.set(prev.relativePath, prev);
  for (const art of params.producedArtifacts) mergedMap.set(art.relativePath, art);
  const mergedArtifacts = [...mergedMap.values()];

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_actions
         SET status = 'awaiting_review', linked_session_id = ?, execution_summary = ?,
             produced_artifacts_json = ?, updated_at = ?
         WHERE project_id = ? AND action_id = ?`
      )
      .run(
        params.sessionId,
        params.summary.trim().slice(0, 2000),
        JSON.stringify(mergedArtifacts),
        now,
        ctx.projectId,
        action.actionId
      );
  });
  return getAction(ctx, action.actionId)!;
}

/** Safely revert an executing plan if the underlying model turn failed or was cancelled. */
export function revertPlanExecutionOnAbort(
  ctx: KernelDbContext,
  params: { actionId: string; errorMessage?: string }
): LoomActionItem | null {
  const action = getAction(ctx, params.actionId);
  if (!action || action.actionKind !== "plan" || action.status !== "executing") return action;
  const now = new Date().toISOString();
  const fallbackStatus: LoomActionStatus =
    action.producedArtifacts.length > 0 || Boolean(action.executionSummary) ? "awaiting_review" : "plan_saved";
  const summaryNote = params.errorMessage?.trim()
    ? action.executionSummary
      ? `${action.executionSummary}\n\n（最近一次执行中断：${params.errorMessage.trim().slice(0, 240)}）`
      : `执行中断：${params.errorMessage.trim().slice(0, 240)}`
    : action.executionSummary;
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_actions
         SET status = ?, execution_summary = ?, updated_at = ?
         WHERE project_id = ? AND action_id = ?`
      )
      .run(fallbackStatus, summaryNote ?? null, now, ctx.projectId, action.actionId);
  });
  return getAction(ctx, action.actionId);
}

/** Accept plan artifacts -> write immutable completion evidence + matter progress + optional follow-up dispatch draft! */
export function acceptPlanArtifacts(
  ctx: KernelDbContext,
  params: {
    actionId: string;
    note?: string;
    createFollowUpDraft?: {
      title?: string;
      draftText?: string;
      channelLabel?: string;
      targetLabel?: string;
    };
  }
): {
  action: LoomActionItem;
  evidence: LoomEvidenceRecord;
  clearedBlockingEdgeIds: string[];
  followUpDraftAction: LoomActionItem | null;
} {
  const action = getAction(ctx, params.actionId);
  if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
  if (action.actionKind !== "plan") throw new Error("仅执行方案支持产物验收");
  const now = new Date().toISOString();
  const artifactSummary =
    action.producedArtifacts.length > 0
      ? action.producedArtifacts.map((a) => `${a.relativePath} (${a.contentHash.slice(0, 8)})`).join("、")
      : "无新增文件";

  const { record: evidence } = recordEvidence(ctx, {
    sourceKind: "plan_completed",
    sourceLocator: `plan:${action.actionId}`,
    channelId: "veloom_todo",
    isolationKey: `plan:${action.actionId}`,
    eventAt: now,
    actorPrincipal: getSelfAnchor(ctx)?.ownerPrincipal ?? action.ownerPrincipal,
    isOwnerAction: true,
    excerpt: `已验收通过执行方案「${action.title}」，空间产出物：${artifactSummary}${params.note ? `；备注：${params.note}` : ""}`,
    metadata: {
      actionId: action.actionId,
      linkedSessionId: action.linkedSessionId,
      producedArtifacts: action.producedArtifacts,
    },
  });

  const planEdited =
    Boolean(action.aiExecutionPlan && action.executionPlan) &&
    JSON.stringify(action.aiExecutionPlan) !== JSON.stringify(action.executionPlan);

  const clearedBlockingEdgeIds: string[] = [];
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(`UPDATE loom_actions SET status = 'completed', updated_at = ? WHERE project_id = ? AND action_id = ?`)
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

    appendFeedbackTx(ctx, {
      kind: planEdited ? "plan_diff" : "zero_edit_accept",
      audience: "通用",
      channel: action.executionPlan?.category ?? "plan",
      docKind: "plan",
      summary: planEdited
        ? `用户调整执行方案「${action.title}」并验收通过（步骤数 ${action.executionPlan?.steps.length ?? 0}，产出 ${action.producedArtifacts.length} 个文件）`
        : `用户原样采纳执行方案「${action.title}」并验收通过`,
      factOnly: false,
      actionId: action.actionId,
      evidenceVersionId: evidence.versionId,
    });
  });

  // Write verified completion summary + workspace pointers back to linked matter doc (NEVER copy raw files into Loom!)
  const anchorMap = getAllSectionAnchorsMap(ctx);
  const candidateDocIds = [
    ...new Set(
      action.compiledAnchorIds
        .map((aid) => anchorMap.get(aid)?.docId)
        .filter((id): id is string => Boolean(id))
    ),
  ];
  for (const did of candidateDocIds) {
    const candidate = readDoc(ctx, did, "full");
    if (!candidate || candidate.index.role !== "matter") continue;
    const line = `- [${now.slice(0, 16)}] 执行方案「${action.title}」已验收通过，空间产物：${artifactSummary}${params.note ? `（${params.note}）` : ""}`;
    const heading = "## 推进与回执记录";
    const nextBody = candidate.body.includes(heading)
      ? `${candidate.body.trimEnd()}\n${line}\n`
      : `${candidate.body.trimEnd()}\n\n${heading}\n${line}\n`;
    if (nextBody.length <= LOOM_MAX_DOC_CHARS) {
      appendVerifiedMatterDocProgress(ctx, candidate, nextBody, evidence.versionId, now);
    }
    break;
  }

  // Optional follow-up notification / dispatch draft (user explicitly opted in!)
  let followUpDraftAction: LoomActionItem | null = null;
  if (params.createFollowUpDraft) {
    const f = params.createFollowUpDraft;
    const channelLabel = f.channelLabel || action.executionPlan?.followUpHint?.channelLabel || "复制终稿手动发送";
    const targetLabel = f.targetLabel || action.executionPlan?.followUpHint?.targetLabel || "相关干系人";
    const draftBody =
      f.draftText?.trim() ||
      [
        `已完成「${action.title}」。`,
        action.executionSummary ? `\n要点：${action.executionSummary.slice(0, 320)}` : "",
        action.producedArtifacts.length > 0
          ? `\n相关产出文件：${action.producedArtifacts.map((a) => a.relativePath).join("、")}`
          : "",
      ]
        .filter(Boolean)
        .join("");
    followUpDraftAction = submitAction(ctx, {
      actionKind: "draft",
      title: f.title?.trim() || `同步成果：${action.title}`,
      shortLabel: `同步：${action.shortLabel}`,
      ownerPrincipal: action.ownerPrincipal,
      reasoningView: {
        origin: `执行方案「${action.title}」已验收通过`,
        goal: `将最终产出与进展同步给 ${targetLabel}`,
        considerations: "基于已验收的真实产物生成通知草稿，待你核对后决定是否发出。",
        appliedRules: action.reasoningView.appliedRules,
        risks: [],
        simulationCheck: "仅生成待审批草稿，未触发任何自动外发。",
      },
      compiledAnchorIds: action.compiledAnchorIds,
      compiledInferenceIds: [],
      compiledRuleIds: action.compiledRuleIds,
      evidenceVersionIds: [evidence.versionId],
      fingerprint: `followup:${action.actionId}:${now.slice(0, 19)}`,
      aiDraftText: draftBody,
      dispatchPreview: {
        adapterKind: "manual_copy",
        channelLabel,
        targetLabel,
        actionName: "copy",
        payload: { text: draftBody },
        readableFields: [
          { label: "同步对象", value: targetLabel },
          { label: "附带产物", value: artifactSummary },
        ],
      },
    });
  }

  return {
    action: getAction(ctx, action.actionId)!,
    evidence,
    clearedBlockingEdgeIds,
    followUpDraftAction,
  };
}
