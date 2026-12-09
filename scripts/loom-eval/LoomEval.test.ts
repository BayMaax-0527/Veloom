import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  LOOM_MAX_DOC_CHARS,
  LOOM_MAX_DOCS,
  type LoomReasoningView,
} from "../../packages/shared/src/LoomTypes.js";
import {
  LoomGuardrailError,
  LoomKernel,
  migrateLegacyLoomDir,
} from "../../packages/context-loom/src/Index.js";

function makeKernel(t: TestContext, projectId = "proj-beian") {
  const root = mkdtempSync(join(tmpdir(), "veloom-loom-eval-"));
  const kernel = new LoomKernel({ dataRoot: root, projectId });
  kernel.setSelfAnchor({
    ownerPrincipal: "u_baymax",
    ownerName: "Baymax",
    ownerAliases: ["baymax@veloom.local", "我"],
    role: "北岸二期交付负责人",
    goal: "保住周五 18:00 离线验收底线",
    bias: "风险控制优先于一次性放量",
  });
  t.after(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { kernel, root };
}

const sampleReasoning: LoomReasoningView = {
  origin: "客户群追问周五验收排期与交付物形式",
  goal: "同步已确定的 .ics 方案，不越权承诺未拍板名额",
  considerations: "已命中对外披露红线",
  appliedRules: ["对外禁提采购底价与内部排班"],
  risks: ["测试凭证尚未签发"],
  simulationCheck: "心智预演通过：无内部术语泄露",
};

test("Eval 1: Guardrail #1 (Evidence required + 收到≠同意/参加 inference hygiene)", (t) => {
  const { kernel } = makeKernel(t);

  // Missing evidence -> blocked
  assert.throws(
    () =>
      kernel.upsertDoc({
        title: "无原件文档",
        role: "matter",
        body: "# 无原件文档\n\n## 现状\n- 凭空捏造",
        semanticSummary: "无原件",
        eventAt: "2026-12-02T10:00:00Z",
        evidenceVersionIds: [],
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "EVIDENCE_REQUIRED"
  );

  // Incoming invitation without owner reply MUST NOT be inferred as owner accepted/attended
  const { record: inviteEv } = kernel.recordEvidence({
    sourceKind: "external_plugin",
    sourceLocator: "gmail:msg-invite-01",
    channelId: "gmail",
    isolationKey: "gmail:msg-invite-01",
    eventAt: "2026-12-02T11:00:00Z",
    actorPrincipal: "client_liming",
    isOwnerAction: false,
    excerpt: "邀请你参加周五下午 14:00 的北岸验收评审会，请确认能否参加。",
  });

  assert.throws(
    () =>
      kernel.upsertInference({
        kind: "conclusion",
        title: "我已同意参加周五评审会",
        summary: "已确认参加周五 14:00 评审会",
        eventAt: "2026-12-02T11:05:00Z",
        confidence: 0.9,
        anchorRefs: [],
        evidenceVersionIds: [inviteEv.versionId],
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "INVITATION_NOT_CONFIRMATION"
  );

  // Once owner-side confirmation evidence arrives, asserting attendance is allowed
  const { record: replyEv } = kernel.recordEvidence({
    sourceKind: "external_plugin",
    sourceLocator: "gmail:msg-reply-02",
    channelId: "gmail",
    isolationKey: "gmail:msg-reply-02",
    eventAt: "2026-12-02T11:30:00Z",
    actorPrincipal: "u_baymax",
    isOwnerAction: true,
    excerpt: "好的，我周五 14:00 准时参加。",
  });

  const ok = kernel.upsertInference({
    kind: "conclusion",
    title: "我已同意参加周五评审会",
    summary: "已确认参加周五 14:00 评审会",
    eventAt: "2026-12-02T11:30:00Z",
    confidence: 0.95,
    anchorRefs: [],
    evidenceVersionIds: [inviteEv.versionId, replyEv.versionId],
  });
  assert.equal(ok.inference.lifecycle, "active");
});

test("Eval 2: Guardrail #2 (Monotonic event_at prevents stale event backflow)", (t) => {
  const { kernel } = makeKernel(t);
  const { record: evNew } = kernel.recordEvidence({
    sourceKind: "external_plugin",
    sourceLocator: "minutes:mt-08",
    channelId: "dingtalk",
    isolationKey: "mt-08",
    eventAt: "2026-12-02T14:00:00Z",
    isOwnerAction: true,
    excerpt: "12/02 评审会拍板仅交付离线 .ics 文件。",
  });
  const { record: evOld } = kernel.recordEvidence({
    sourceKind: "workspace_file",
    sourceLocator: "docs/old-plan.md",
    channelId: "workspace",
    isolationKey: "old-plan",
    eventAt: "2026-11-20T09:00:00Z",
    isOwnerAction: false,
    excerpt: "11/20 初稿讨论做实时双向同步。",
  });

  const settled = kernel.upsertInference({
    kind: "conclusion",
    title: "仅交付 .ics 离线包",
    summary: "12/02 正式拍板仅交付 .ics",
    eventAt: "2026-12-02T14:00:00Z",
    confidence: 0.96,
    anchorRefs: [],
    evidenceVersionIds: [evNew.versionId],
  });

  assert.throws(
    () =>
      kernel.upsertInference({
        kind: "conclusion",
        title: "恢复实时双向同步",
        summary: "根据旧文档继续做双向同步",
        eventAt: "2026-11-20T09:00:00Z",
        confidence: 0.8,
        anchorRefs: [],
        evidenceVersionIds: [evOld.versionId],
        edges: [{ targetId: settled.inference.id, edgeKind: "supersedes" }],
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "STALE_EVENT_OVERRIDE"
  );
});

test("Eval 3: Guardrail #3 (Owner Block blocks self entity doc, non-owner todos, and cross-source bleed)", (t) => {
  const { kernel } = makeKernel(t);
  const { record: evA } = kernel.recordEvidence({
    sourceKind: "chat_window",
    sourceLocator: "session:s1#m1-m8",
    channelId: "chat",
    isolationKey: "source-A",
    eventAt: "2026-12-02T10:00:00Z",
    isOwnerAction: true,
    excerpt: "Baymax 负责周五交付",
  });
  const { record: evB } = kernel.recordEvidence({
    sourceKind: "external_plugin",
    sourceLocator: "gmail:other",
    channelId: "gmail",
    isolationKey: "source-B",
    eventAt: "2026-12-02T10:10:00Z",
    isOwnerAction: false,
    excerpt: "无关邮件 B",
  });

  // Forbid creating third-party entity doc for owner
  assert.throws(
    () =>
      kernel.upsertDoc({
        title: "Baymax",
        role: "entity",
        body: "# Baymax\n\n## 角色\n- 负责人",
        semanticSummary: "主人画像",
        eventAt: "2026-12-02T10:00:00Z",
        evidenceVersionIds: [evA.versionId],
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "OWNER_ENTITY_FORBIDDEN"
  );

  // Single-source isolation violation during Stage 1 distill
  assert.throws(
    () =>
      kernel.upsertDoc({
        title: "北岸二期主线",
        role: "matter",
        body: "# 北岸二期主线\n\n## 进展\n- 混入两源",
        semanticSummary: "混源",
        eventAt: "2026-12-02T10:15:00Z",
        evidenceVersionIds: [evA.versionId, evB.versionId],
        isolationKey: "source-A",
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "SINGLE_SOURCE_ISOLATION_VIOLATION"
  );

  // Non-owner task MUST NOT enter owner's Todo hub
  assert.throws(
    () =>
      kernel.submitAction({
        actionKind: "todo",
        title: "张三去买服务器",
        ownerPrincipal: "u_zhangsan",
        reasoningView: sampleReasoning,
        compiledAnchorIds: [],
        compiledInferenceIds: [],
        evidenceVersionIds: [evA.versionId],
        fingerprint: "fp-zhangsan",
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "NOT_OWNER_ACCOUNTABLE"
  );
});

test("Eval 4: Guardrail #4 (Claim-level conflict blocks ONLY dependent draft, NOT unrelated draft in same doc)", (t) => {
  const { kernel } = makeKernel(t);
  const { record: ev } = kernel.recordEvidence({
    sourceKind: "external_plugin",
    sourceLocator: "minutes:mt-08",
    channelId: "dingtalk",
    isolationKey: "mt-08",
    eventAt: "2026-12-02T14:00:00Z",
    isOwnerAction: false,
    excerpt: "内部 10 人 vs 客户 15 人，且确认仅交付 .ics 文件。",
  });

  const docRes = kernel.upsertDoc({
    title: "北岸二期交付主线",
    role: "matter",
    body: "# 北岸二期交付主线\n\n## 明确结论\n- 本期仅交付离线 .ics 文件。\n\n## 待决分歧\n- 试点人数 10 vs 15 人。",
    semanticSummary: "交付 .ics 文件，人数 10 vs 15 待决",
    eventAt: "2026-12-02T14:00:00Z",
    evidenceVersionIds: [ev.versionId],
  });
  const scopeAnchor = docRes.doc.semantics.sectionAnchors[0]!;
  const riskAnchor = docRes.doc.semantics.sectionAnchors[1]!;

  const infIcs = kernel.upsertInference({
    kind: "conclusion",
    title: "仅交付 .ics 包",
    summary: "已拍板仅交 .ics",
    eventAt: "2026-12-02T14:00:00Z",
    confidence: 0.95,
    anchorRefs: [{ docId: docRes.doc.index.docId, anchorId: scopeAnchor.anchorId }],
    evidenceVersionIds: [ev.versionId],
  });

  const infConflict = kernel.upsertInference({
    kind: "conflict",
    title: "试点人数 10 vs 15 分歧",
    summary: "内部 10 人与客户 15 人冲突",
    slotKey: "pilot.cohortSize",
    scopeDomain: "beian",
    eventAt: "2026-12-02T14:00:00Z",
    confidence: 0.9,
    anchorRefs: [{ docId: docRes.doc.index.docId, anchorId: riskAnchor.anchorId }],
    evidenceVersionIds: [ev.versionId],
  });

  // Draft depending on conflict slot -> BLOCKED!
  assert.throws(
    () =>
      kernel.submitAction({
        actionKind: "draft",
        title: "回复客户确认试点名额",
        ownerPrincipal: "u_baymax",
        reasoningView: sampleReasoning,
        compiledAnchorIds: [riskAnchor.anchorId],
        compiledInferenceIds: [infConflict.inference.id],
        conflictSlotKey: "pilot.cohortSize",
        evidenceVersionIds: [ev.versionId],
        fingerprint: "fp-blocked-draft",
        aiDraftText: "同意首轮 15 人",
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "CONFLICT_BLOCKS_DRAFT"
  );

  // Unrelated draft from the SAME doc relying ONLY on settled .ics scope -> PASSES!
  const okDraft = kernel.submitAction({
    actionKind: "draft",
    title: "修订《客户导入说明.md》",
    ownerPrincipal: "u_baymax",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [scopeAnchor.anchorId],
    compiledInferenceIds: [infIcs.inference.id],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-ics-doc-draft",
    aiDraftText: "本期交付离线 .ics 日历包",
  });
  assert.equal(okDraft.status, "pending");
  assert.ok(okDraft.approvalHash);
});

test("Eval 5: Rules-only immutability + Doc human-edit 3-hit soft protection + semantic_stale anti-drift", (t) => {
  const { kernel } = makeKernel(t);

  // 1. Human-authored rule is physically immutable by AI
  const hardRule = kernel.setHumanRule({
    strength: "hard",
    audience: "北岸客户",
    channel: "dingtalk",
    docKind: "reply",
    statement: "对外严禁透露采购底价",
  });
  const { record: ev0 } = kernel.recordEvidence({
    sourceKind: "chat_window",
    sourceLocator: "session:s0",
    channelId: "chat",
    isolationKey: "s0",
    eventAt: "2026-12-01T10:00:00Z",
    isOwnerAction: true,
    excerpt: "记录规则测试",
  });
  assert.throws(
    () =>
      kernel.proposeUserRule({
        strength: "soft",
        audience: hardRule.audience,
        channel: hardRule.channel,
        docKind: hardRule.docKind,
        statement: hardRule.statement,
        evidenceVersionIds: [ev0.versionId],
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "HUMAN_RULE_IMMUTABLE"
  );

  // 2. Create matter doc, then user manually edits section -> semantic_stale = 1 & fallback read returns latest body
  const created = kernel.upsertDoc({
    title: "北岸二期交付主线",
    role: "matter",
    body: "# 北岸二期交付主线\n\n## 试点人数\n- 暂定 10 人。\n\n## 交付物\n- 离线 .ics 文件。",
    semanticSummary: "暂定 10 人",
    eventAt: "2026-12-01T10:00:00Z",
    evidenceVersionIds: [ev0.versionId],
  });
  const docId = created.doc.index.docId;

  const editRes = kernel.humanEditDoc({
    docId,
    body: "# 北岸二期交付主线\n\n## 试点人数\n- 我坚持先控在 8 人。\n\n## 交付物\n- 离线 .ics 文件。",
  });
  assert.equal(editRes.doc.index.semanticStale, true);

  // Anti-drift check: readDoc(layer="semantic") MUST fall back to latest Body when semantic_stale=1!
  const semRead = kernel.readDoc(docId, "semantic")!;
  assert.equal(semRead.staleFallbackUsed, true);
  assert.match(semRead.body, /我坚持先控在 8 人/);

  // 3. Collide with 3 distinct newer evidence items -> keep user's text & emit conflict note; 4th hit (>3) -> AI may rewrite!
  const hitTimes = [
    "2099-01-01T10:00:00Z",
    "2099-01-02T10:00:00Z",
    "2099-01-03T10:00:00Z",
    "2099-01-04T10:00:00Z",
  ];
  for (let i = 0; i < 4; i++) {
    const { record: hitEv } = kernel.recordEvidence({
      sourceKind: "external_plugin",
      sourceLocator: `mail:hit-${i + 1}`,
      channelId: "gmail",
      isolationKey: `hit-${i + 1}`,
      eventAt: hitTimes[i]!,
      isOwnerAction: false,
      excerpt: `第 ${i + 1} 次确认改为 15 人试点`,
    });
    const up = kernel.upsertDoc({
      docId,
      title: "北岸二期交付主线",
      role: "matter",
      body: `# 北岸二期交付主线\n\n## 试点人数\n- 最新确定改为 15 人试点（依据第 ${i + 1} 条）。\n\n## 交付物\n- 离线 .ics 文件。`,
      semanticSummary: "最新讨论 15 人",
      eventAt: hitTimes[i]!,
      evidenceVersionIds: [hitEv.versionId],
    });
    assert.equal(up.humanEditConflicts.length, 1);
    if (i < 3) {
      // Hits 1..3: protected!
      assert.equal(up.humanEditConflicts[0]!.overridden, false);
      assert.equal(up.humanEditConflicts[0]!.conflictHitCount, i + 1);
      assert.match(up.doc.body, /我坚持先控在 8 人/);
    } else {
      // Hit 4 (>3): allowed to rewrite with prior wording preserved as trace!
      assert.equal(up.humanEditConflicts[0]!.overridden, true);
      assert.match(up.doc.body, /最新确定改为 15 人试点/);
      assert.match(up.doc.body, /历史修订留痕/);
    }
  }
});

test("Eval 6: Guardrail #6 (<=100 docs, <=20,000 chars) + Case anti-bloat + Merge Edge Re-pointing + Active-action eviction protection", (t) => {
  const { kernel } = makeKernel(t);
  const { record: ev } = kernel.recordEvidence({
    sourceKind: "workspace_file",
    sourceLocator: "docs/spec.md",
    channelId: "workspace",
    isolationKey: "spec",
    eventAt: "2026-12-01T00:00:00Z",
    isOwnerAction: true,
    excerpt: "测试容量与复盘校验",
  });

  // Char limit > 20,000 blocked
  assert.throws(
    () =>
      kernel.upsertDoc({
        title: "超长文档",
        role: "domain",
        body: `# 超长文档\n\n## 正文\n${"字".repeat(LOOM_MAX_DOC_CHARS + 50)}`,
        semanticSummary: "超长",
        eventAt: "2026-12-01T00:00:00Z",
        evidenceVersionIds: [ev.versionId],
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "DOC_CHAR_LIMIT_EXCEEDED"
  );

  // Case anti-bloat rejects routine meeting log
  assert.throws(
    () =>
      kernel.upsertDoc({
        title: "第 12 周例会周会纪要",
        role: "case",
        body: "# 第 12 周例会周会纪要\n\n## 同步\n- 大家报了一下进度。",
        semanticSummary: "常规周会同步",
        eventAt: "2026-12-01T00:00:00Z",
        evidenceVersionIds: [ev.versionId],
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "CASE_ANTI_BLOAT_REJECTED"
  );

  // Fill to 100 docs (first one cold & referenced by an active action -> protected from eviction!)
  let protectedDocId = "";
  let mergeSourceId = "";
  let mergeTargetId = "";
  for (let i = 0; i < LOOM_MAX_DOCS; i++) {
    const res = kernel.upsertDoc({
      title: `领域条目 ${i + 1}`,
      role: "domain",
      temperature: i < 5 ? "cold" : "warm",
      body: `# 领域条目 ${i + 1}\n\n## 说明\n- 知识点 ${i + 1}`,
      semanticSummary: `知识点 ${i + 1}`,
      eventAt: "2026-10-01T00:00:00Z",
      evidenceVersionIds: [ev.versionId],
    });
    if (i === 0) protectedDocId = res.doc.index.docId;
    if (i === 1) mergeSourceId = res.doc.index.docId;
    if (i === 2) mergeTargetId = res.doc.index.docId;
  }
  assert.equal(kernel.countDocs(), LOOM_MAX_DOCS);

  const protectedDoc = kernel.readDoc(protectedDocId, "full")!;
  const mergeSourceDoc = kernel.readDoc(mergeSourceId, "full")!;

  // Pin protectedDoc with an active action & link mergeSourceDoc to an inference
  kernel.submitAction({
    actionKind: "todo",
    title: "跟进冷文档关联事项",
    ownerPrincipal: "u_baymax",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [protectedDoc.semantics.sectionAnchors[0]!.anchorId],
    compiledInferenceIds: [],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-protect-cold",
  });
  const linkedInf = kernel.upsertInference({
    kind: "conclusion",
    title: "引用合并前文档的推论",
    summary: "将被自动重绑到合并目标文档",
    eventAt: "2026-12-01T00:00:00Z",
    confidence: 0.9,
    anchorRefs: [{ docId: mergeSourceId, anchorId: mergeSourceDoc.semantics.sectionAnchors[0]!.anchorId }],
    evidenceVersionIds: [ev.versionId],
  });

  // 101st doc -> rejected with cold candidates!
  assert.throws(
    () =>
      kernel.upsertDoc({
        title: "第 101 篇超限文档",
        role: "domain",
        body: "# 超限\n\n## 说明\n- 应该被拒绝",
        semanticSummary: "超限",
        eventAt: "2026-12-02T00:00:00Z",
        evidenceVersionIds: [ev.versionId],
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "DOC_LIMIT_REACHED"
  );

  // Consolidate: merge + cold eviction must protect protectedDocId AND repoint linkedInf cleanly!
  const report = kernel.consolidateLoom({
    merges: [
      {
        sourceDocIds: [mergeSourceId],
        targetDocId: mergeTargetId,
        mergedBody: "# 领域条目 3（合并）\n\n## 说明\n- 合并知识点 2 与 3",
        mergedSummary: "合并后的知识点",
      },
    ],
    allowColdEviction: true,
  });
  assert.ok(report.repointedEdgeCount >= 1);
  assert.equal(kernel.getInference(linkedInf.inference.id)?.anchorRefs[0]?.docId, mergeTargetId);
  assert.ok(kernel.readDoc(protectedDocId, "semantic"), "Active-action-referenced cold doc MUST survive eviction");
  assert.ok(kernel.countDocs() < LOOM_MAX_DOCS);
});

test("Eval 7: Section 6.2 All 8 Action Reverse Impacts + Guardrail #9 Approval Hash & Unknown Lock + Dual-Track Draft-Diff", (t) => {
  const { kernel } = makeKernel(t);
  const { record: ev } = kernel.recordEvidence({
    sourceKind: "external_plugin",
    sourceLocator: "dingtalk:msg-1",
    channelId: "dingtalk",
    isolationKey: "dt-1",
    eventAt: "2026-12-02T15:00:00Z",
    isOwnerAction: false,
    excerpt: "客户群追问排期与人数",
  });

  const matter = kernel.upsertDoc({
    title: "北岸二期交付主线",
    role: "matter",
    body: "# 北岸二期交付主线\n\n## 当前明确结论\n- 仅交付 .ics 包。\n\n## 当前卡点\n- 人数 10 vs 15 待决。",
    semanticSummary: "交付主线",
    eventAt: "2026-12-02T15:00:00Z",
    evidenceVersionIds: [ev.versionId],
  });
  const anchor0 = matter.doc.semantics.sectionAnchors[0]!.anchorId;
  const anchor1 = matter.doc.semantics.sectionAnchors[1]!.anchorId;

  const infConflict = kernel.upsertInference({
    kind: "conflict",
    title: "人数 10 vs 15 冲突",
    summary: "待拍板",
    slotKey: "cohort",
    scopeDomain: "beian",
    eventAt: "2026-12-02T15:00:00Z",
    confidence: 0.9,
    anchorRefs: [{ docId: matter.doc.index.docId, anchorId: anchor1 }],
    evidenceVersionIds: [ev.versionId],
  });

  // 1. Decision card -> decide writes back matter doc & resolves conflict star
  const decCard = kernel.submitAction({
    actionKind: "decision",
    title: "拍板试点人数",
    ownerPrincipal: "u_baymax",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [anchor1],
    compiledInferenceIds: [infConflict.inference.id],
    conflictSlotKey: "cohort",
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-dec-cohort",
  });
  const decRes = kernel.decideAction({
    actionId: decCard.actionId,
    chosenOptionId: "opt-10",
    chosenSummary: "首批定为 10 人分两批放量",
    rationale: "先控风险",
  });
  assert.equal(decRes.action.status, "decided");
  assert.equal(kernel.getInference(infConflict.inference.id)?.resolvedByHuman, true);
  assert.match(kernel.readDoc(matter.doc.index.docId, "body")!.body, /首批定为 10 人分两批放量/);

  // 2. Draft card -> saveDraftEdit (zero reverse impact) -> humanEditDoc invalidates approvalHash -> re-save -> unknown lock -> reconcile -> dispatched with fact-only abstention!
  const draftCard = kernel.submitAction({
    actionKind: "draft",
    title: "回复北岸群",
    ownerPrincipal: "u_baymax",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [anchor0],
    compiledInferenceIds: [],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-reply-beian",
    aiDraftText: "各位好，我们计划周五 18:00 前同步 10 人验收包。",
    dispatchPreview: {
      adapterKind: "declared_cli",
      channelLabel: "钉钉群消息",
      targetLabel: "北岸交付群",
      actionName: "send_group_message",
      payload: { chatId: "cid_1" },
      readableFields: [{ label: "目标群", value: "北岸交付群" }],
    },
  });
  const oldHash = draftCard.approvalHash!;

  // Edit doc -> dependent draft MUST become stale and block dispatch with oldHash!
  const editRes = kernel.humanEditDoc({
    docId: matter.doc.index.docId,
    body: "# 北岸二期交付主线\n\n## 当前明确结论\n- 仅交付 .ics 包，顺延至周六。\n\n## 当前卡点\n- 人数 10 vs 15 待决。",
  });
  assert.ok(editRes.invalidatedActionIds.includes(draftCard.actionId));
  assert.throws(
    () => kernel.issueDispatchAttempt({ actionId: draftCard.actionId, providedApprovalHash: oldHash }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "ACTION_STALE_NEEDS_REFRESH"
  );

  // User saves fact-only draft edit (18:00 -> 19:00, 10 -> 12): ZERO feedback written until actually dispatched!
  const fbCountBeforeSave = kernel.listFeedbackLedger(50).length;
  const saved = kernel.saveDraftEdit({
    actionId: draftCard.actionId,
    draftText: "各位好，我们计划周五 19:00 前同步 12 人验收包。",
  });
  assert.equal(saved.status, "draft_saved");
  assert.equal(kernel.listFeedbackLedger(50).length, fbCountBeforeSave);

  // Issue dispatch -> simulate missing receipt -> falls into unknown lock!
  const attempt1 = kernel.issueDispatchAttempt({ actionId: saved.actionId, providedApprovalHash: saved.approvalHash! });
  const unk = kernel.completeDispatchAttempt({ attemptId: attempt1.attemptId, outcome: "dispatched", receiptId: "" });
  assert.equal(unk.attempt.status, "unknown");
  assert.equal(unk.action.status, "unknown");

  // Blind retry MUST be blocked while unknown!
  assert.throws(
    () => kernel.issueDispatchAttempt({ actionId: saved.actionId, providedApprovalHash: saved.approvalHash! }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "DISPATCH_UNKNOWN_LOCKED"
  );

  // Reconcile as dispatched with real receipt -> receipt backfilled + fact-only diff marked factOnly=true!
  const reconciled = kernel.reconcileDispatchAttempt({
    attemptId: attempt1.attemptId,
    resolvedStatus: "dispatched",
    receiptId: "msg_receipt_9981",
  });
  assert.equal(reconciled.action.status, "dispatched");
  const latestFb = kernel.listFeedbackLedger(5)[0]!;
  assert.equal(latestFb.factOnly, true);

  // 3. Dismiss with sticky fingerprint & delete without negative learning
  const todoDismiss = kernel.submitAction({
    actionKind: "todo",
    title: "忽略例会提醒",
    ownerPrincipal: "u_baymax",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-weekly-noise",
  });
  kernel.dismissAction({ actionId: todoDismiss.actionId });
  assert.throws(
    () =>
      kernel.submitAction({
        actionKind: "todo",
        title: "忽略例会提醒",
        ownerPrincipal: "u_baymax",
        reasoningView: sampleReasoning,
        compiledAnchorIds: [],
        compiledInferenceIds: [],
        evidenceVersionIds: [ev.versionId],
        fingerprint: "fp-weekly-noise",
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "STICKY_DISMISSED"
  );

  const todoDelete = kernel.submitAction({
    actionKind: "todo",
    title: "随手删掉的待办",
    ownerPrincipal: "u_baymax",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-delete-me",
  });
  const fbBeforeDelete = kernel.listFeedbackLedger(50).length;
  kernel.deleteAction(todoDelete.actionId);
  assert.equal(kernel.listFeedbackLedger(50).length, fbBeforeDelete, "Delete MUST NOT pollute style feedback");
  assert.throws(
    () =>
      kernel.submitAction({
        actionKind: "todo",
        title: "随手删掉的待办",
        ownerPrincipal: "u_baymax",
        reasoningView: sampleReasoning,
        compiledAnchorIds: [],
        compiledInferenceIds: [],
        evidenceVersionIds: [ev.versionId],
        fingerprint: "fp-delete-me",
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "STICKY_DISMISSED"
  );
});

test("Eval 8: Dynamic Planet <-> Comet Projection (same doc paragraph shifts role across Focus cores) + Legacy Migration", (t) => {
  const { kernel, root } = makeKernel(t);
  const { record: ev } = kernel.recordEvidence({
    sourceKind: "workspace_file",
    sourceLocator: "docs/all.md",
    channelId: "workspace",
    isolationKey: "all",
    eventAt: "2026-12-02T10:00:00Z",
    isOwnerAction: true,
    excerpt: "主线与复盘原文",
  });

  const docMatter = kernel.upsertDoc({
    title: "北岸主线",
    role: "matter",
    body: "# 北岸主线\n\n## 交付结论\n- 交付 .ics 文件。\n\n## 远期备忘\n- 三期或许接 SSO。",
    semanticSummary: "交付结论与远期 SSO",
    eventAt: "2026-12-02T10:00:00Z",
    evidenceVersionIds: [ev.versionId],
  });
  const docPlaybook = kernel.upsertDoc({
    title: "说明撰写套路",
    role: "playbook",
    body: "# 说明撰写套路\n\n## 三段式\n- 范围 + 3 步操作 + 边界。",
    semanticSummary: "三段式套路",
    eventAt: "2026-12-02T10:00:00Z",
    evidenceVersionIds: [ev.versionId],
  });

  const aScope = docMatter.doc.semantics.sectionAnchors[0]!;
  const aSso = docMatter.doc.semantics.sectionAnchors[1]!;
  const aPlaybook = docPlaybook.doc.semantics.sectionAnchors[0]!;

  const infScope = kernel.upsertInference({
    kind: "conclusion",
    title: "交付 .ics",
    summary: "已确认",
    eventAt: "2026-12-02T10:00:00Z",
    confidence: 0.95,
    anchorRefs: [{ docId: docMatter.doc.index.docId, anchorId: aScope.anchorId }],
    evidenceVersionIds: [ev.versionId],
  });
  const infPlay = kernel.upsertInference({
    kind: "conclusion",
    title: "按三段式写说明",
    summary: "套路指导",
    eventAt: "2026-12-02T10:00:00Z",
    confidence: 0.9,
    anchorRefs: [{ docId: docPlaybook.doc.index.docId, anchorId: aPlaybook.anchorId }],
    evidenceVersionIds: [ev.versionId],
  });

  const coreReply = kernel.submitAction({
    actionKind: "draft",
    title: "北岸群回复",
    ownerPrincipal: "u_baymax",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [aScope.anchorId],
    compiledInferenceIds: [infScope.inference.id],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-core-reply",
    aiDraftText: "同步 .ics",
  });
  const coreDoc = kernel.submitAction({
    actionKind: "draft",
    title: "修订导入说明",
    ownerPrincipal: "u_baymax",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [aScope.anchorId, aPlaybook.anchorId],
    compiledInferenceIds: [infScope.inference.id, infPlay.inference.id],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-core-doc",
    aiDraftText: "三段式说明",
  });

  // Add an explicit clue link between docs + an independent doc not tied to any action
  kernel.upsertDocLink({
    sourceDocId: docMatter.doc.index.docId,
    targetDocId: docPlaybook.doc.index.docId,
    linkKind: "informs",
    label: "交付说明按三段式套路撰写",
    strength: 0.85,
  });
  const docStandalone = kernel.upsertDoc({
    title: "远期 SSO 备忘",
    role: "domain",
    body: "# 远期 SSO 备忘\n\n## 背景\n- 三期或许接 SSO。",
    semanticSummary: "三期 SSO 远期背景",
    eventAt: "2026-12-02T10:00:00Z",
    evidenceVersionIds: [ev.versionId],
  });

  // Panorama: independent docs exist first and connect via clue links; derived actions sit as cores
  const pan = kernel.projectStarMap({ mode: "panorama", includeComets: true });
  assert.ok(pan.nodes.some((n) => n.entityId === docMatter.doc.index.docId));
  assert.ok(pan.nodes.some((n) => n.entityId === docPlaybook.doc.index.docId));
  assert.ok(pan.nodes.some((n) => n.entityId === docStandalone.doc.index.docId));
  assert.ok(pan.edges.some((e) => e.relation.includes("三段式")));
  assert.ok(pan.nodes.some((n) => n.entityId === coreReply.actionId && n.effectiveTier === "core"));

  // Focus on coreReply: aScope is Planet, while aPlaybook is Comet (NOT used by coreReply, yet adoptedByCoreIds includes coreDoc!)
  const focusReply = kernel.projectStarMap({ mode: "focus", focusedCoreId: coreReply.actionId, includeComets: true });
  const playInReply = focusReply.nodes.find((n) => n.entityId === aPlaybook.anchorId)!;
  assert.equal(playInReply.effectiveTier, "comet");
  assert.deepEqual(playInReply.adoptedByCoreIds, [coreDoc.actionId]);

  // Focus on coreDoc: the EXACT SAME aPlaybook anchor is now a Planet!
  const focusDoc = kernel.projectStarMap({ mode: "focus", focusedCoreId: coreDoc.actionId, includeComets: true });
  const playInDoc = focusDoc.nodes.find((n) => n.entityId === aPlaybook.anchorId)!;
  assert.equal(playInDoc.effectiveTier, "planet");

  // Legacy migration test
  const legacyDir = join(root, "legacy-loom");
  mkdirSync(join(legacyDir, "notes"), { recursive: true });
  writeFileSync(join(legacyDir, "SUMMARY.md"), "# 个人总纲\n\n## 主线\n- 做稳交付\n");
  writeFileSync(
    join(legacyDir, "notes", "client-guide.md"),
    "---\ntitle: 客户协作套路\ntags: [套路, 客户]\nsummary: 常用交付方法\n---\n\n# 客户协作套路\n\n## 步骤\n1. 先定范围\n"
  );

  const migratedKernel = new LoomKernel({ dataRoot: root, projectId: "proj-migrated" });
  t.after(() => migratedKernel.close());
  const mig = migrateLegacyLoomDir(legacyDir, migratedKernel);
  assert.equal(mig.migratedSelfAnchor, true);
  assert.equal(mig.migratedCount, 1);
  const migratedDoc = migratedKernel.readDoc("client-guide", "full")!;
  assert.equal(migratedDoc.index.role, "playbook");
  assert.doesNotMatch(migratedDoc.body, /^---/);
  assert.ok(existsSync(join(migratedKernel.paths.docsDir, "client-guide.md")));
  assert.doesNotMatch(readFileSync(join(migratedKernel.paths.docsDir, "client-guide.md"), "utf8"), /^---/);
});
