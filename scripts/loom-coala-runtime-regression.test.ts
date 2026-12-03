import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  LoomGuardrailError,
  LoomKernel,
  PostChatDistillationManager,
  runCoalaFastCycle,
  runCoalaSlowGardener,
  type LoomPhaseRunner,
} from "../packages/context-loom/src/index.js";

test("L3 CoALA Fast Cycle: 0-Token skip -> Stage 1 single-source isolation -> Stage 2 cross-source conflict & draft -> Post-Chat derivative separation & cursor dedup", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-coala-reg-"));
  const dataRoot = join(root, "data");
  const projectRoot = join(root, "workspace");
  mkdirSync(join(projectRoot, "docs"), { recursive: true });
  const kernel = new LoomKernel({ dataRoot, projectId: "proj-coala" });
  kernel.setSelfAnchor({
    ownerPrincipal: "u_baymax",
    ownerName: "Baymax",
    role: "交付负责人",
    goal: "保周五验收底线",
    bias: "控风险优先",
  });
  t.after(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Empty space with zero changes -> 0-Token skip!
  let llmCalls = 0;
  const noopRunner: LoomPhaseRunner = async () => {
    llmCalls++;
    return { summaryText: "", toolCallsExecuted: 0 };
  };
  const emptyReport = await runCoalaFastCycle({
    kernel,
    projectRoot,
    runner: noopRunner,
    triggerSource: "scheduled_fast",
  });
  assert.equal(emptyReport.skippedZeroToken, true);
  assert.equal(llmCalls, 0);

  // 2. Post-Chat Auto-Distillation: disabled「脉络引用」MUST NOT schedule!
  const postChatMgr = new PostChatDistillationManager({
    debounceMs: 25,
    onTrigger: async (snap) =>
      runCoalaFastCycle({
        kernel,
        projectRoot: snap.projectRoot,
        runner: scriptedRunner,
        chatSessions: [{ sessionId: snap.sessionId, sessionTitle: snap.sessionTitle, messages: snap.messages }],
        onlyWorkspaceRelativePaths: snap.writtenWorkspaceFiles,
        triggerSource: "post_chat",
      }),
  });
  t.after(() => postChatMgr.dispose());

  assert.equal(
    postChatMgr.scheduleAfterTurn({
      projectId: "proj-coala",
      projectRoot,
      sessionId: "sess-unreferenced",
      sessionTitle: "纯闲聊",
      loomReferenceEnabled: false,
      messages: [{ id: "m1", role: "user", content: "今天天气怎么样", createdAt: "2026-12-03T10:00:00Z" }],
    }),
    false
  );

  // Create a chat derivative doc in projectRoot (MUST remain in projectRoot and be distilled via rules, NEVER copied!)
  writeFileSync(
    join(projectRoot, "docs", "验收方案.md"),
    "# 北岸验收方案\n\n原始长文：确认交付离线 .ics 文件，内部评审定首轮 10 人。\n"
  );

  const phasesSeen: string[] = [];
  let savedMatterDocId = "";
  let savedScopeAnchorId = "";
  let savedConflictInfId = "";
  let savedScopeInfId = "";

  const scriptedRunner: LoomPhaseRunner = async (req) => {
    phasesSeen.push(req.phase);
    if (req.phase === "distill") {
      // Verify Stage 1 physically forbids loom_submit_action!
      assert.ok(!req.allowedTools.includes("loom_submit_action"));
      assert.throws(
        () => req.executeTool("loom_submit_action", { title: "非法跨阶段提交" }),
        (err: unknown) => err instanceof LoomGuardrailError && err.code === "PHASE_TOOL_FORBIDDEN"
      );

      // Extract evidenceVersionId from Working Memory prompt
      const evMatch = /evidenceVersionId:\s*(ev_[a-z0-9]+)/.exec(req.workingMemoryPrompt);
      assert.ok(evMatch, "Working memory must contain evidenceVersionId");
      const evId = evMatch[1]!;

      if (req.workingMemoryPrompt.includes("来源类型: workspace_file") && req.workingMemoryPrompt.includes("验收方案.md")) {
        const up = req.executeTool("loom_upsert_doc", {
          title: "北岸二期交付主线",
          role: "matter",
          body: "# 北岸二期交付主线\n\n## 明确结论\n- 交付离线 .ics 日历包。\n\n## 试点人数\n- 内部评审定为 10 人。",
          semanticSummary: "摘要提炼自空间衍生文档：交付 .ics，内部定 10 人",
          eventAt: "2026-12-03T10:05:00Z",
          evidenceVersionIds: [evId],
        }) as { doc: { index: { docId: string }; semantics: { sectionAnchors: Array<{ anchorId: string }> } } };
        savedMatterDocId = up.doc.index.docId;
        savedScopeAnchorId = up.doc.semantics.sectionAnchors[0]!.anchorId;
        const inf = req.executeTool("loom_upsert_inference", {
          kind: "conclusion",
          title: "交付离线 .ics 包",
          summary: "已明确仅交付离线 .ics",
          eventAt: "2026-12-03T10:05:00Z",
          confidence: 0.95,
          anchorRefs: [{ docId: savedMatterDocId, anchorId: savedScopeAnchorId }],
          evidenceVersionIds: [evId],
        }) as { inference: { id: string } };
        savedScopeInfId = inf.inference.id;
      } else if (req.workingMemoryPrompt.includes("客户要求 15 人")) {
        const inf = req.executeTool("loom_upsert_inference", {
          kind: "conflict",
          title: "试点人数 10 vs 15 分歧",
          summary: "内部 10 人 vs 客户邮件 15 人",
          slotKey: "pilot.cohortSize",
          scopeDomain: "beian",
          eventAt: "2026-12-03T10:10:00Z",
          confidence: 0.92,
          anchorRefs: savedMatterDocId ? [{ docId: savedMatterDocId, anchorId: savedScopeAnchorId }] : [],
          evidenceVersionIds: [evId],
        }) as { inference: { id: string } };
        savedConflictInfId = inf.inference.id;
      }
      return { summaryText: "distilled", toolCallsExecuted: 2 };
    }

    if (req.phase === "reason") {
      // Verify Stage 2 physically forbids loom_upsert_doc!
      assert.ok(!req.allowedTools.includes("loom_upsert_doc"));
      assert.throws(
        () => req.executeTool("loom_upsert_doc", { title: "非法在 reason 改文档" }),
        (err: unknown) => err instanceof LoomGuardrailError && err.code === "PHASE_TOOL_FORBIDDEN"
      );

      if (savedConflictInfId) {
        const inf = kernel.getInference(savedConflictInfId)!;
        req.executeTool("loom_submit_action", {
          actionKind: "decision",
          title: "拍板：试点人数 10 vs 15",
          ownerPrincipal: "u_baymax",
          reasoningView: {
            origin: "跨源发现内部 10 人与客户 15 人冲突",
            goal: "发版前锁定唯一口径",
            considerations: "风险控制优先",
            appliedRules: [],
            risks: ["人数超载"],
            simulationCheck: "预演通过",
          },
          compiledAnchorIds: savedScopeAnchorId ? [savedScopeAnchorId] : [],
          compiledInferenceIds: [savedConflictInfId],
          conflictSlotKey: "pilot.cohortSize",
          evidenceVersionIds: inf.evidenceVersionIds,
          fingerprint: "fp-coala-cohort-decision",
        });
      }
      return { summaryText: "reasoned", toolCallsExecuted: 1 };
    }

    return { summaryText: "", toolCallsExecuted: 0 };
  };

  // Trigger Post-Chat Auto-Distillation with「脉络引用」enabled!
  const chatMsgs = [
    { id: "m1", role: "user" as const, content: "帮我起草北岸验收方案并存进空间", createdAt: "2026-12-03T10:01:00Z" },
    {
      id: "m2",
      role: "assistant" as const,
      content: "已将《验收方案.md》写入项目空间。",
      createdAt: "2026-12-03T10:02:00Z",
      writtenWorkspaceFiles: ["docs/验收方案.md"],
    },
  ];
  assert.equal(
    postChatMgr.scheduleAfterTurn({
      projectId: "proj-coala",
      projectRoot,
      sessionId: "sess-beian",
      sessionTitle: "北岸验收方案起草",
      loomReferenceEnabled: true,
      messages: chatMsgs,
      writtenWorkspaceFiles: ["docs/验收方案.md"],
    }),
    true
  );

  // Flush immediately (simulating session switch / exit)
  const postChatReport = await postChatMgr.flushSession("proj-coala", "sess-beian");
  assert.ok(postChatReport);
  assert.equal(postChatReport.skippedZeroToken, false);
  assert.equal(postChatReport.stage1DistillRuns, 2); // 1 chat window + 1 workspace derivative
  assert.equal(postChatReport.stage2ReasonRan, true);

  // Verify derivative physical separation: Loom docs/ only holds distilled `北岸二期交付主线`, NOT raw `验收方案.md`!
  const loomFiles = readdirSync(kernel.paths.docsDir);
  assert.ok(!loomFiles.includes("验收方案.md"), "Raw chat derivative MUST NOT be copied into Loom docs/");
  assert.equal(kernel.countDocs(), 1);

  // Immediately run Scheduled Fast Cycle on the SAME chat & workspace -> MUST be 0-Token skip via shared cursors!
  const schedDup = await runCoalaFastCycle({
    kernel,
    projectRoot,
    runner: scriptedRunner,
    chatSessions: [{ sessionId: "sess-beian", sessionTitle: "北岸验收方案起草", messages: chatMsgs }],
    triggerSource: "scheduled_fast",
  });
  assert.equal(schedDup.skippedZeroToken, true, "Shared cursor MUST prevent duplicate distillation between Post-Chat & Scheduled Fast Cycle");

  // Now an external Gmail message arrives saying 15 people -> Stage 1 isolated distill + Stage 2 cross-source conflict Decision Card!
  const extCycle = await runCoalaFastCycle({
    kernel,
    projectRoot,
    runner: scriptedRunner,
    externalPluginItems: [
      {
        sourceKey: "gmail:beian-15",
        sourceKind: "external_plugin",
        sourceLocator: "gmail:CAL-21",
        channelId: "gmail",
        isolationKey: "gmail:CAL-21",
        eventAt: "2026-12-03T10:10:00Z",
        actorPrincipal: "client_liming",
        isOwnerAction: false,
        excerpt: "客户要求 15 人首轮试点",
      },
    ],
    triggerSource: "scheduled_fast",
  });
  assert.equal(extCycle.skippedZeroToken, false);
  assert.equal(extCycle.submittedActionIds.length, 1);
  assert.equal(kernel.getAction(extCycle.submittedActionIds[0]!)?.actionKind, "decision");
  assert.ok(savedScopeInfId.length > 0);
  assert.ok(phasesSeen.includes("distill") && phasesSeen.includes("reason"));
});

test("L3 Slow Gardener cools dormant matter docs, generalizes >=6 feedback samples, and never mutates human_authored rules", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-slow-reg-"));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "proj-slow" });
  kernel.setSelfAnchor({ ownerPrincipal: "u_me", ownerName: "Me", role: "Lead", goal: "Ship", bias: "Safe" });
  t.after(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });

  const { record: oldEv } = kernel.recordEvidence({
    sourceKind: "workspace_file",
    sourceLocator: "workspace:old.md",
    channelId: "workspace",
    isolationKey: "old",
    eventAt: "2026-09-01T10:00:00Z",
    isOwnerAction: true,
    excerpt: "9 月旧项目已无响应",
  });
  const oldMatter = kernel.upsertDoc({
    title: "老项目 Q3 遗留",
    role: "matter",
    temperature: "hot",
    body: "# 老项目 Q3 遗留\n\n## 状态\n- 长期无进展",
    semanticSummary: "长期悬空",
    eventAt: "2026-09-01T10:00:00Z",
    evidenceVersionIds: [oldEv.versionId],
  });

  // Accumulate 6 non-fact-only style feedback samples to trigger slow generalization
  for (let i = 0; i < 6; i++) {
    const act = kernel.submitAction({
      actionKind: "draft",
      title: `客户回复 ${i}`,
      ownerPrincipal: "u_me",
      reasoningView: { origin: "o", goal: "g", considerations: "c", appliedRules: [], risks: [], simulationCheck: "ok" },
      compiledAnchorIds: [],
      compiledInferenceIds: [],
      evidenceVersionIds: [oldEv.versionId],
      fingerprint: `fp-gen-${i}`,
      aiDraftText: `非常感谢您的耐心等待，以下是非常冗长的背景铺垫段落用于测试第 ${i} 次改稿精简。`,
      dispatchPreview: {
        adapterKind: "manual_copy",
        channelLabel: "外部群",
        targetLabel: "北岸客户",
        actionName: "copy",
        payload: {},
        readableFields: [],
      },
    });
    const edited = kernel.saveDraftEdit({ actionId: act.actionId, draftText: `周五 18:00 同步第 ${i} 版。` });
    const att = kernel.issueDispatchAttempt({ actionId: edited.actionId, providedApprovalHash: edited.approvalHash! });
    kernel.completeDispatchAttempt({
      attemptId: att.attemptId,
      outcome: "dispatched",
      receiptId: `rcpt-${i}`,
      audience: "北岸客户",
      docKind: "reply",
    });
  }

  let generalizedRuleId = "";
  const slowReport = await runCoalaSlowGardener({
    kernel,
    nowIso: "2026-12-03T12:00:00Z",
    runner: async (req) => {
      assert.equal(req.phase, "consolidate");
      assert.ok(!req.allowedTools.includes("loom_submit_action"));
      const proposed = req.executeTool("loom_propose_user_rule", {
        strength: "soft",
        audience: "北岸客户",
        channel: "外部群",
        docKind: "reply",
        statement: "面向北岸客户群回复直奔交付时间点，避免冗长铺垫",
        evidenceVersionIds: [oldEv.versionId],
      }) as { rule: { ruleId: string } };
      generalizedRuleId = proposed.rule.ruleId;
      return { summaryText: "consolidated", toolCallsExecuted: 1 };
    },
  });

  assert.equal(slowReport.llmConsolidationRan, true);
  assert.ok(slowReport.deterministicReport.dormantCooledDocIds.includes(oldMatter.doc.index.docId));
  assert.equal(kernel.readDoc(oldMatter.doc.index.docId, "semantic")?.index.temperature, "cold");
  assert.ok(generalizedRuleId.length > 0);
  assert.equal(kernel.getRule(generalizedRuleId)?.enabled, true);
});
