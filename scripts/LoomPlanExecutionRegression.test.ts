import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  DispatchRegistry,
  LoomGuardrailError,
  LoomKernel,
} from "../packages/context-loom/src/Index.js";

const BASE_REASONING = {
  origin: "产品评审确认本周需产出客户汇报 PPT 并修订项目路线图",
  goal: "先审阅执行方案再后台托管生成，避免盲目硬跑",
  considerations: "涉及多页 PPT 生成与代码/文档联动",
  appliedRules: ["对外材料严禁泄露内部研发成本"],
  risks: ["原始指标需与最新周报核对一致"],
  simulationCheck: "归属本人，无未拍板冲突。",
};

test("LocalWorkspaceDispatchAdapter executes patch_file uniquely, preserves surrounding text, and cleanly fails on mismatch", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-patch-file-")));
  const dataRoot = join(root, "data");
  const projectRoot = join(root, "workspace");
  mkdirSync(join(projectRoot, "docs"), { recursive: true });
  const targetDoc = join(projectRoot, "docs", "roadmap.md");
  writeFileSync(
    targetDoc,
    "# Q3 路线图\n\n## 交付时间\n原定 12 月 10 日发布 v1。\n\n## 负责人\n林默\n",
    "utf8"
  );

  const kernel = new LoomKernel({ dataRoot, projectId: "proj-patch" });
  kernel.setSelfAnchor({ ownerPrincipal: "u_me", ownerName: "林默", role: "PM", goal: "稳步交付", bias: "先结论" });
  t.after(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });

  const { record: ev } = kernel.recordEvidence({
    sourceKind: "chat_window",
    sourceLocator: "chat://s1#m1",
    channelId: "chat:s1",
    isolationKey: "iso-patch",
    eventAt: "2026-12-03T10:00:00Z",
    isOwnerAction: true,
    excerpt: "会议拍板将 v1 发布时间调整为 12 月 15 日。",
  });

  const patchAction = kernel.submitAction({
    actionKind: "draft",
    title: "局部修订路线图交付时间",
    ownerPrincipal: "u_me",
    reasoningView: BASE_REASONING,
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-patch-ok",
    aiDraftText: "调整为 12 月 15 日发布 v1（已同步评审口径）。",
    dispatchPreview: {
      adapterKind: "local_workspace",
      channelLabel: "局部修订工作区文档",
      targetLabel: "docs/roadmap.md",
      actionName: "patch_file",
      payload: {
        relativePath: "docs/roadmap.md",
        originalText: "原定 12 月 10 日发布 v1。",
        replacement: "调整为 12 月 15 日发布 v1（已同步评审口径）。",
      },
      readableFields: [{ label: "目标文件", value: "docs/roadmap.md" }],
    },
  });

  const registry = new DispatchRegistry();
  const res = await registry.executeAuthorizedDispatch({
    kernel,
    actionId: patchAction.actionId,
    providedApprovalHash: patchAction.approvalHash!,
    context: { projectRoot, plugins: [] },
  });

  assert.equal(res.action.status, "dispatched");
  assert.ok(res.attempt.receiptId?.startsWith("local-patch:"));
  const updatedText = readFileSync(targetDoc, "utf8");
  assert.ok(updatedText.includes("# Q3 路线图"));
  assert.ok(updatedText.includes("调整为 12 月 15 日发布 v1（已同步评审口径）。"));
  assert.ok(updatedText.includes("## 负责人\n林默"));
  assert.ok(!updatedText.includes("原定 12 月 10 日发布 v1。"));

  // Mismatching originalText must fail cleanly (NOT lock into unknown!)
  const mismatchAction = kernel.submitAction({
    actionKind: "draft",
    title: "不存在片段的局部修订",
    ownerPrincipal: "u_me",
    reasoningView: BASE_REASONING,
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-patch-mismatch",
    aiDraftText: "新文本",
    dispatchPreview: {
      adapterKind: "local_workspace",
      channelLabel: "局部修订工作区文档",
      targetLabel: "docs/roadmap.md",
      actionName: "patch_file",
      payload: {
        relativePath: "docs/roadmap.md",
        originalText: "完全不存在的原文段落",
        replacement: "新文本",
      },
      readableFields: [{ label: "目标文件", value: "docs/roadmap.md" }],
    },
  });

  const failRes = await registry.executeAuthorizedDispatch({
    kernel,
    actionId: mismatchAction.actionId,
    providedApprovalHash: mismatchAction.approvalHash!,
    context: { projectRoot, plugins: [] },
  });
  assert.equal(failRes.attempt.status, "failed");
  assert.equal(failRes.action.status, "pending");
  assert.equal(kernel.getActiveUnknownAttempt(mismatchAction.actionId), null);
});

test("Execution Plan full lifecycle: Guardrail #4 blocking, savePlanEdit zero impact, abort recovery, multi-turn artifacts, matter pointer write-back & follow-up notification draft", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-plan-lifecycle-")));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "proj-plan" });
  kernel.setSelfAnchor({ ownerPrincipal: "u_me", ownerName: "林默", role: "PM", goal: "交付", bias: "务实" });
  t.after(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });

  const { record: ev } = kernel.recordEvidence({
    sourceKind: "chat_window",
    sourceLocator: "chat://s1#m1",
    channelId: "chat:s1",
    isolationKey: "iso-plan",
    eventAt: "2026-12-03T10:00:00Z",
    isOwnerAction: true,
    excerpt: "需要制作 Q3 客户汇报 PPT，但交付口径存在冲突需先拍板。",
  });

  const matterRes = kernel.upsertDoc({
    title: "Q3 客户汇报事项",
    role: "matter",
    body: "## 背景\n周五向客户高层汇报 Q3 交付成果。\n",
    semanticSummary: "Q3 客户汇报事项主文档",
    eventAt: "2026-12-03T10:00:00Z",
    evidenceVersionIds: [ev.versionId],
  });
  const anchor = matterRes.doc.semantics.sectionAnchors[0];

  // Missing executionPlan must throw MISSING_EXECUTION_PLAN
  assert.throws(
    () =>
      kernel.submitAction({
        actionKind: "plan",
        title: "缺少方案结构的任务",
        ownerPrincipal: "u_me",
        reasoningView: BASE_REASONING,
        compiledAnchorIds: [anchor.anchorId],
        compiledInferenceIds: [],
        evidenceVersionIds: [ev.versionId],
        fingerprint: "fp-missing-plan",
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "MISSING_EXECUTION_PLAN"
  );

  // Unresolved conflict blocks Plan just like Draft (Guardrail #4)
  const conflictInf = kernel.upsertInference({
    kind: "conflict",
    title: "汇报版本口径冲突",
    summary: "销售希望展示全量路线图，研发建议只展示已锁定功能。",
    slotKey: "q3_deck_scope",
    eventAt: "2026-12-03T10:05:00Z",
    confidence: 0.9,
    anchorRefs: [{ docId: matterRes.doc.index.docId, anchorId: anchor.anchorId }],
    evidenceVersionIds: [ev.versionId],
  });

  const planSpec = {
    category: "office" as const,
    summary: "生成 10 页 Q3 客户汇报 PPT 并输出结构大纲",
    deliverables: [{ path: "deliverables/q3-review.pptx", description: "客户汇报演示文稿", format: "pptx" }],
    steps: ["读取最新周报指标", "编写 10 页结构化脚本生成 PPTX", "自检排版与红线"],
    acceptanceCriteria: ["无内部成本数字", "10 页全部可正常预览"],
    followUpHint: { channelLabel: "客户项目群", targetLabel: "客户高层接口人" },
  };

  assert.throws(
    () =>
      kernel.submitAction({
        actionKind: "plan",
        title: "制作 Q3 客户汇报 PPT",
        ownerPrincipal: "u_me",
        reasoningView: BASE_REASONING,
        compiledAnchorIds: [anchor.anchorId],
        compiledInferenceIds: [conflictInf.inference.id],
        conflictSlotKey: "q3_deck_scope",
        evidenceVersionIds: [ev.versionId],
        fingerprint: "fp-blocked-plan",
        executionPlan: planSpec,
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "CONFLICT_BLOCKS_DRAFT"
  );

  // Create a non-conflicting inference with a blocking edge to verify blocks clearing on acceptance
  const blockerInf = kernel.upsertInference({
    kind: "risk",
    title: "汇报 PPT 尚未产出",
    summary: "客户会议材料未就绪",
    eventAt: "2026-12-03T10:06:00Z",
    confidence: 0.9,
    anchorRefs: [{ docId: matterRes.doc.index.docId, anchorId: anchor.anchorId }],
    evidenceVersionIds: [ev.versionId],
  });
  const targetInf = kernel.upsertInference({
    kind: "conclusion",
    title: "周五客户汇报可按期召开",
    summary: "依赖 PPT 产出完成后发出会前预告",
    eventAt: "2026-12-03T10:07:00Z",
    confidence: 0.88,
    anchorRefs: [{ docId: matterRes.doc.index.docId, anchorId: anchor.anchorId }],
    evidenceVersionIds: [ev.versionId],
  });
  kernel.upsertInference({
    id: blockerInf.inference.id,
    kind: "risk",
    title: "汇报 PPT 尚未产出",
    summary: "客户会议材料未就绪",
    eventAt: "2026-12-03T10:08:00Z",
    confidence: 0.9,
    anchorRefs: [{ docId: matterRes.doc.index.docId, anchorId: anchor.anchorId }],
    evidenceVersionIds: [ev.versionId],
    edges: [{ targetId: targetInf.inference.id, edgeKind: "blocks", label: "阻塞会前同步" }],
  });

  const planAction = kernel.submitAction({
    actionKind: "plan",
    title: "制作 Q3 客户汇报 PPT",
    shortLabel: "Q3 汇报 PPT",
    ownerPrincipal: "u_me",
    reasoningView: BASE_REASONING,
    compiledAnchorIds: [anchor.anchorId],
    compiledInferenceIds: [blockerInf.inference.id],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-q3-deck",
    executionPlan: planSpec,
  });
  assert.equal(planAction.status, "pending");

  // Star Map projection maps plan actions to group = "plan"
  const starMap = kernel.projectStarMap({ mode: "panorama" });
  const planNode = starMap.nodes.find((n) => n.entityId === planAction.actionId);
  assert.ok(planNode);
  assert.equal(planNode.group, "plan");
  assert.equal(planNode.effectiveTier, "core");

  // 1. savePlanEdit -> zero feedback, zero doc mutation
  const feedbackBefore = kernel.listFeedbackLedger(20).length;
  const editedPlan = kernel.savePlanEdit({
    actionId: planAction.actionId,
    executionPlan: {
      ...planSpec,
      steps: [...planSpec.steps, "补充第 11 页后续合作建议"],
    },
  });
  assert.equal(editedPlan.status, "plan_saved");
  assert.equal(editedPlan.executionPlan?.steps.length, 4);
  assert.equal(editedPlan.aiExecutionPlan?.steps.length, 3);
  assert.equal(kernel.listFeedbackLedger(20).length, feedbackBefore);

  // 2. Start execution + verify abort recovery doesn't leave card stuck in executing
  const running = kernel.startPlanExecution({ actionId: planAction.actionId, sessionId: "sess-plan-1" });
  assert.equal(running.status, "executing");
  assert.equal(running.linkedSessionId, "sess-plan-1");

  const reverted = kernel.revertPlanExecutionOnAbort({
    actionId: planAction.actionId,
    errorMessage: "模型超时",
  });
  assert.equal(reverted?.status, "plan_saved");

  // 3. Re-start + two execution turns (initial + rework) merge artifacts cleanly
  kernel.startPlanExecution({ actionId: planAction.actionId, sessionId: "sess-plan-1" });
  const turn1 = kernel.recordPlanExecutionTurnResult({
    actionId: planAction.actionId,
    sessionId: "sess-plan-1",
    summary: "已生成 11 页 PPT 初稿",
    producedArtifacts: [
      {
        relativePath: "deliverables/q3-review.pptx",
        sizeBytes: 184320,
        contentHash: "aaaa1111bbbb2222",
        producedAt: "2026-12-03T10:15:00Z",
      },
    ],
  });
  assert.equal(turn1.status, "awaiting_review");
  assert.equal(turn1.producedArtifacts.length, 1);

  const turn2 = kernel.recordPlanExecutionTurnResult({
    actionId: planAction.actionId,
    sessionId: "sess-plan-1",
    summary: "已按要求精简第 4 页并补充执行摘要文档",
    producedArtifacts: [
      {
        relativePath: "deliverables/q3-review.pptx",
        sizeBytes: 190100,
        contentHash: "cccc3333dddd4444",
        producedAt: "2026-12-03T10:20:00Z",
      },
      {
        relativePath: "deliverables/executive-summary.md",
        sizeBytes: 2400,
        contentHash: "eeee5555ffff6666",
        producedAt: "2026-12-03T10:20:00Z",
      },
    ],
  });
  assert.equal(turn2.producedArtifacts.length, 2);
  assert.equal(
    turn2.producedArtifacts.find((a) => a.relativePath === "deliverables/q3-review.pptx")?.contentHash,
    "cccc3333dddd4444"
  );

  // 4. Accept artifacts WITH follow-up notification draft
  const accepted = kernel.acceptPlanArtifacts({
    actionId: planAction.actionId,
    note: "全部 11 页核对无误",
    createFollowUpDraft: {
      channelLabel: "客户项目群",
      targetLabel: "客户高层接口人",
    },
  });
  assert.equal(accepted.action.status, "completed");
  assert.equal(accepted.evidence.sourceKind, "plan_completed");
  assert.equal(accepted.clearedBlockingEdgeIds.length, 1);

  // Linked matter doc gets concise progress pointer, NEVER raw binary copied into looms/<projectId>/docs/
  const refreshedMatter = kernel.readDoc(matterRes.doc.index.docId, "full");
  assert.ok(refreshedMatter?.body.includes("deliverables/q3-review.pptx"));
  assert.ok(refreshedMatter?.body.includes("全部 11 页核对无误"));
  assert.equal(existsSync(join(kernel.paths.docsDir, "q3-review.pptx")), false);

  // plan_diff feedback logged because user edited steps before approving
  const feedbacks = kernel.listFeedbackLedger(10);
  assert.equal(feedbacks[0]?.kind, "plan_diff");

  // Follow-up notification draft is pending (human-gated, NOT auto-sent!)
  assert.ok(accepted.followUpDraftAction);
  assert.equal(accepted.followUpDraftAction.actionKind, "draft");
  assert.equal(accepted.followUpDraftAction.status, "pending");
  assert.ok(accepted.followUpDraftAction.approvalHash);
  assert.ok(accepted.followUpDraftAction.draftText?.includes("deliverables/q3-review.pptx"));
});

test("escalateDraftToPlan upgrades a draft into a structured plan while preserving anchors, inferences, and evidence", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-escalate-plan-")));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "proj-esc" });
  kernel.setSelfAnchor({ ownerPrincipal: "u_me", ownerName: "林默", role: "Lead", goal: "Ship", bias: "Clean" });
  t.after(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });

  const { record: ev } = kernel.recordEvidence({
    sourceKind: "chat_window",
    sourceLocator: "chat://s2#m1",
    channelId: "chat:s2",
    isolationKey: "iso-esc",
    eventAt: "2026-12-03T11:00:00Z",
    isOwnerAction: true,
    excerpt: "需要顺手修一下 auth.ts 的 token 刷新竞态问题。",
  });

  const draft = kernel.submitAction({
    actionKind: "draft",
    title: "修改 auth.ts 刷新逻辑",
    ownerPrincipal: "u_me",
    reasoningView: BASE_REASONING,
    compiledAnchorIds: ["anc_1"],
    compiledInferenceIds: ["inf_1"],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-esc-code",
    aiDraftText: "更新 refreshToken 加锁逻辑",
    dispatchPreview: {
      adapterKind: "local_workspace",
      channelLabel: "本地空间",
      targetLabel: "src/auth.ts",
      actionName: "patch_file",
      payload: { relativePath: "src/auth.ts", originalText: "old", replacement: "new" },
      readableFields: [{ label: "目标文件", value: "src/auth.ts" }],
    },
  });

  const escalated = kernel.escalateDraftToPlan({
    actionId: draft.actionId,
    reason: "涉及并发单测与多文件改动",
  });
  assert.equal(escalated.actionKind, "plan");
  assert.equal(escalated.status, "pending");
  assert.equal(escalated.approvalHash, null);
  assert.equal(escalated.executionPlan?.category, "code");
  assert.equal(escalated.executionPlan?.deliverables[0]?.path, "src/auth.ts");
  assert.deepEqual(escalated.compiledAnchorIds, ["anc_1"]);
  assert.deepEqual(escalated.compiledInferenceIds, ["inf_1"]);
  assert.deepEqual(escalated.evidenceVersionIds, [ev.versionId]);
});

test("LoomKernel losslessly migrates v1 loom_actions SQLite table to v2 with plan statuses & columns", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-v1-migrate-")));
  const spaceDir = join(root, "looms", "proj-v1");
  mkdirSync(join(spaceDir, "docs"), { recursive: true });
  const sqlitePath = join(spaceDir, "loom.sqlite");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Construct an authentic v1 database with old strict CHECK constraints on loom_actions
  const legacyDb = new DatabaseSync(sqlitePath);
  legacyDb.exec(`
    CREATE TABLE loom_meta (
      project_id TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO loom_meta (project_id, schema_version, created_at, updated_at)
    VALUES ('proj-v1', 1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    CREATE TABLE loom_actions (
      project_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      action_kind TEXT NOT NULL CHECK(action_kind IN ('decision', 'draft', 'todo')),
      status TEXT NOT NULL CHECK(status IN (
        'pending', 'draft_saved', 'decided', 'issued', 'dispatched',
        'unknown', 'completed_manually', 'dismissed', 'rejected_as_wrong',
        'cancelled_source_deleted', 'deleted'
      )),
      title TEXT NOT NULL,
      short_label TEXT NOT NULL,
      owner_principal TEXT NOT NULL,
      reasoning_view_json TEXT NOT NULL,
      compiled_anchor_ids_json TEXT NOT NULL DEFAULT '[]',
      compiled_inference_ids_json TEXT NOT NULL DEFAULT '[]',
      compiled_rule_ids_json TEXT NOT NULL DEFAULT '[]',
      evidence_version_ids_json TEXT NOT NULL DEFAULT '[]',
      conflict_slot_key TEXT,
      thread_key TEXT,
      fingerprint TEXT NOT NULL,
      cycle_run_id TEXT,
      stale_needs_refresh INTEGER NOT NULL DEFAULT 0,
      stale_reason TEXT,
      approval_hash TEXT,
      ai_draft_text TEXT,
      draft_text TEXT,
      dispatch_preview_json TEXT,
      decision_options_json TEXT NOT NULL DEFAULT '[]',
      chosen_option_id TEXT,
      chosen_summary TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, action_id)
    );
    INSERT INTO loom_actions (
      project_id, action_id, action_kind, status, title, short_label, owner_principal,
      reasoning_view_json, fingerprint, ai_draft_text, draft_text, created_at, updated_at
    ) VALUES (
      'proj-v1', 'act_legacy_1', 'draft', 'pending', '旧版待办草稿', '旧草稿', 'u_me',
      '{"origin":"o","goal":"g","considerations":"c","appliedRules":[],"risks":[],"simulationCheck":"ok"}',
      'fp-legacy', 'hello', 'hello', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'
    );
  `);
  legacyDb.close();

  // Opening LoomKernel must automatically migrate schema v1 -> v2 losslessly!
  const kernel = new LoomKernel({ dataRoot: root, projectId: "proj-v1" });
  try {
    const legacy = kernel.getAction("act_legacy_1");
    assert.ok(legacy);
    assert.equal(legacy.title, "旧版待办草稿");
    assert.deepEqual(legacy.producedArtifacts, []);
    assert.equal(legacy.executionPlan, null);

    // Inserting a new v2 plan must succeed under migrated CHECK constraints
    kernel.setSelfAnchor({ ownerPrincipal: "u_me", ownerName: "Me", role: "PM", goal: "Ship", bias: "Safe" });
    const { record: ev } = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat://v2#m1",
      channelId: "chat:v2",
      isolationKey: "iso-v2",
      eventAt: "2026-12-03T12:00:00Z",
      excerpt: "新迁移测试",
    });
    const plan = kernel.submitAction({
      actionKind: "plan",
      title: "迁移后新建执行方案",
      ownerPrincipal: "u_me",
      reasoningView: BASE_REASONING,
      compiledAnchorIds: [],
      compiledInferenceIds: [],
      evidenceVersionIds: [ev.versionId],
      fingerprint: "fp-after-v2",
      executionPlan: {
        category: "code",
        summary: "重构模块并跑测试",
        deliverables: [{ path: "src/index.ts", description: "主模块" }],
        steps: ["修改代码", "运行单测"],
      },
    });
    assert.equal(plan.actionKind, "plan");
    assert.equal(kernel.startPlanExecution({ actionId: plan.actionId, sessionId: "s-v2" }).status, "executing");
  } finally {
    kernel.close();
  }
});

test("VeloomDatabase persists linkedActionId on sessions and UI keeps Plan execution in bottom-right quick panel", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-db-linked-")));
  const db = new VeloomDatabase(join(root, "veloom.sqlite"));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const proj = db.upsertProject("demo", join(root, "ws"));
  const sess = db.createSession(proj.id, "claude", "执行：Q3 汇报 PPT");
  assert.equal(sess.linkedActionId, null);

  const updated = db.updateSessionConfig(sess.id, {
    loomReferenceEnabled: true,
    linkedActionId: "act_plan_123",
  });
  assert.equal(updated.linkedActionId, "act_plan_123");
  assert.equal(db.getSession(sess.id)?.linkedActionId, "act_plan_123");
  assert.equal(db.listSessions(proj.id)[0]?.linkedActionId, "act_plan_123");

  // Verify UI contract: App.tsx opens vl-quick-panel (setQuickOpen(true)) without switching navTab to "chat"
  const appSrc = readFileSync(join(process.cwd(), "packages/ui/src/App.tsx"), "utf8");
  const approveBlockMatch = appSrc.match(/async function handleApproveAndRunPlan[\s\S]*?^  \}/m);
  assert.ok(approveBlockMatch, "App.tsx must define handleApproveAndRunPlan");
  assert.ok(approveBlockMatch[0].includes("setQuickOpen(true)"), "Plan execution must open bottom-right quick panel");
  assert.ok(
    !approveBlockMatch[0].includes('setNavTab("chat")'),
    "Plan execution must NOT jump away to the full Chat page"
  );

  const todoSrc = readFileSync(join(process.cwd(), "packages/ui/src/components/TodoReviewHubView.tsx"), "utf8");
  for (const label of [
    "批准并后台执行",
    "打开右下角执行进度",
    "固定到右侧查看",
    "继续返工",
    "验收通过",
    "验收通过并生成通知草稿",
    "在空间查看修订",
    "转为执行方案",
  ]) {
    assert.ok(todoSrc.includes(label), `TodoReviewHubView must render "${label}"`);
  }
});
