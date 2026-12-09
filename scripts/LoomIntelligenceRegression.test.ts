import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LoomGuardrailError,
  LoomKernel,
  assembleDistillWorkingMemory,
  assembleReasonWorkingMemory,
  buildGatedLoomChatRecall,
  executeLoomPrimitive,
  runCoalaSlowGardener,
} from "../packages/context-loom/src/Index.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/LoomTypes.js";

async function withTempKernel<T>(fn: (kernel: LoomKernel) => Promise<T> | T): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "veloom-loom-intel-"));
  const kernel = new LoomKernel({ dataRoot: dir, projectId: GLOBAL_LOOM_ID });
  try {
    return await fn(kernel);
  } finally {
    kernel.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("CJK trigram search matches mid-string Chinese, multi-word queries, and body_preview while dynamically evolving salience", async () => {
  await withTempKernel((kernel) => {
    const ev1 = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat:hrd-1",
      channelId: "chat",
      isolationKey: "iso-1",
      eventAt: "2026-09-20T09:00:00Z",
      excerpt: "HRD 盘点与薪酬沟通",
    }).record.versionId;

    const docTalent = kernel.upsertDoc({
      title: "半年度人才盘点打法",
      role: "playbook",
      cadence: "cyclic",
      body: "## 校准步骤\n先自评再对齐强分布比例。\n\n## 薪酬衔接\n涉及核心骨干薪酬带宽调整与留任红线。",
      semanticSummary: "每年4月与10月的半年度盘点节奏与防扯皮步骤",
      eventAt: "2026-09-20T09:00:00Z",
      evidenceVersionIds: [ev1],
    }).doc;

    const docExec = kernel.upsertDoc({
      title: "王明（研发VP）",
      role: "entity",
      entityKeys: ["王明", "Tony"],
      body: "## 决策风格\n重视数据口径与直接结论。",
      semanticSummary: "研发VP，注重数据口径",
      eventAt: "2026-09-20T09:00:00Z",
      evidenceVersionIds: [ev1],
    }).doc;

    // 1. Mid-string CJK substring search (broken under default unicode61 FTS5, now fixed via trigram + hybrid scorer)
    const midHits = kernel.searchDocs({ query: "人才盘点" });
    assert.equal(midHits[0]?.docId, docTalent.index.docId);

    // 2. Multi-word mixed query ("王明 盘点") must return both docs instead of failing raw LIKE
    const multiHits = kernel.searchDocs({ query: "王明 盘点" });
    assert.ok(multiHits.some((d) => d.docId === docExec.index.docId));
    assert.ok(multiHits.some((d) => d.docId === docTalent.index.docId));

    // 3. Body-only detail ("薪酬带宽调整", absent from title & semanticSummary) matched via body_preview FTS5
    const bodyHits = kernel.searchDocs({ query: "薪酬带宽调整" });
    assert.equal(bodyHits[0]?.docId, docTalent.index.docId);

    // 4. Dynamic salience rises when clue links + additional evidence accumulate
    const baseSalience = kernel.readDoc(docTalent.index.docId, "semantic")!.index.salienceScore;
    kernel.upsertDocLink({
      sourceDocId: docTalent.index.docId,
      targetDocId: docExec.index.docId,
      linkKind: "involves",
      label: "核心业务校准人，须提前对齐红线",
      evidenceVersionIds: [ev1],
    });
    const afterLinkSalience = kernel.readDoc(docTalent.index.docId, "semantic")!.index.salienceScore;
    assert.ok(afterLinkSalience > baseSalience, `expected salience ${afterLinkSalience} > ${baseSalience}`);
  });
});

test("4-signal discovery, 2-hop weighted spreading activation, and Stage 2 multi-hop causal chains", async () => {
  await withTempKernel((kernel) => {
    const ev = kernel.recordEvidence({
      sourceKind: "workspace_file",
      sourceLocator: "workspace:hr/review.md",
      channelId: "ws",
      isolationKey: "iso-spread",
      eventAt: "2026-09-22T10:00:00Z",
      excerpt: "Q4 研发组织调整与 Tony 对齐",
    }).record.versionId;

    const docOrg = kernel.upsertDoc({
      title: "Q4 研发组织调整",
      role: "matter",
      cadence: "one_off",
      body: "## 当前状态\n拟调整研发架构与骨干定级。",
      semanticSummary: "Q4研发线组织架构调整与核心岗位梳理",
      eventAt: "2026-09-22T10:00:00Z",
      evidenceVersionIds: [ev],
    }).doc;

    const docExec = kernel.upsertDoc({
      title: "王明（研发VP）",
      role: "entity",
      entityKeys: ["王明", "Tony"],
      body: "## 风格\n偏好量化口径。",
      semanticSummary: "研发VP王明，看重数据结论",
      eventAt: "2026-09-20T10:00:00Z",
      evidenceVersionIds: [ev],
    }).doc;

    const docCase = kernel.upsertDoc({
      title: "研发线打分通胀复盘",
      role: "case",
      body: "## 复盘教训\n去年研发线 A 档比例严重超标，今年务必先锁红线再谈评优权衡。",
      semanticSummary: "去年研发线A档打分通胀踩坑复盘，须提前对齐校准红线",
      eventAt: "2026-06-15T10:00:00Z",
      evidenceVersionIds: [ev],
    }).doc;

    // Build 2-hop chain: Q4组织调整 --involves--> 王明 <--informs(high tension)-- 研发线打分通胀复盘
    const link1 = kernel.upsertDocLink({
      sourceDocId: docOrg.index.docId,
      targetDocId: docExec.index.docId,
      linkKind: "involves",
      label: "本次组织调整核心负责人",
      strength: 0.82,
      evidenceVersionIds: [ev],
    });
    kernel.upsertDocLink({
      sourceDocId: docCase.index.docId,
      targetDocId: docExec.index.docId,
      linkKind: "informs",
      label: "去年A档超标，须提前对齐红线",
      strength: 0.88,
      evidenceVersionIds: [ev],
    });

    // 1. 2-hop spreading activation from Q4组织调整 penetrates through 王明 to surface 研发线打分通胀复盘!
    const spread = kernel.spreadDocActivation([docOrg.index.docId], { hops: 2, maxDocs: 8 });
    const hop2Case = spread.activatedDocs.find((d) => d.docId === docCase.index.docId);
    assert.ok(hop2Case, "expected 2-hop high-tension penetration to surface 研发线打分通胀复盘");
    assert.equal(hop2Case.hop, 2);
    assert.ok(spread.chains.some((c) => c.includes("Q4 研发组织调整") && c.includes("去年A档超标")));

    // 2. Stage 2 working memory displays explicit multi-hop causal chain & tags 2-hop clue doc
    const stage2 = assembleReasonWorkingMemory({
      kernel,
      touchedDocIds: [docOrg.index.docId],
      touchedInferenceIds: [],
      humanEditConflictNotes: [],
      cycleRunId: "cycle-test-1",
    });
    assert.match(stage2.workingMemoryPrompt, /\[2跳高张力穿透线索\].*研发线打分通胀复盘/);
    assert.match(stage2.workingMemoryPrompt, /去年A档超标，须提前对齐红线/);

    // 3. 4-signal discovery detects Tony entity mention + open triadic closure (Q4组织调整 <-> 研发线打分通胀复盘)
    const deltaCands = kernel.discoverDeltaLinkCandidates("下周和 Tony 沟通 Q4 研发组织调整细节", [docOrg.index.docId]);
    assert.ok(deltaCands.some((c) => c.docId === docExec.index.docId && c.signal === "entity_mention"));
    assert.ok(deltaCands.some((c) => c.docId === docCase.index.docId && c.signal === "triadic_closure"));

    // 4. Re-confirming a link with a 2nd independent evidence strengthens it, and unlinkDocs prunes it cleanly
    const ev2 = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat:hrd-2",
      channelId: "chat",
      isolationKey: "iso-spread-2",
      eventAt: "2026-09-23T10:00:00Z",
      excerpt: "再次确认王明牵头",
    }).record.versionId;
    const reinforced = kernel.upsertDocLink({
      sourceDocId: docOrg.index.docId,
      targetDocId: docExec.index.docId,
      linkKind: "involves",
      label: "本次组织调整核心负责人",
      strength: 0.82,
      evidenceVersionIds: [ev2],
    });
    assert.ok(reinforced.strength > link1.strength, "re-confirmed link should increase in strength");

    const removed = executeLoomPrimitive(
      kernel,
      "loom_unlink_docs",
      { linkId: reinforced.linkId },
      { phase: "distill", cycleRunId: "c1" }
    ) as { removedCount: number };
    assert.equal(removed.removedCount, 1);
    assert.equal(kernel.listDocLinks({ docIds: [docOrg.index.docId] }).length, 0);
  });
});

test("ChatRecall resolves multi-turn pronoun follow-ups, auto-pulls 1-hop high-tension clues, and keeps zero bleed on unrelated topics", async () => {
  await withTempKernel((kernel) => {
    const ev = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat:recall",
      channelId: "chat",
      isolationKey: "iso-recall",
      eventAt: "2026-09-20T09:00:00Z",
      excerpt: "晋升与打分复盘",
    }).record.versionId;

    const docExec = kernel.upsertDoc({
      title: "王明（研发VP）",
      role: "entity",
      entityKeys: ["王明", "Tony"],
      sensitivity: "confidential",
      body: "## 沟通偏好\n喜欢直接看结论和数据。",
      semanticSummary: "研发VP王明，看重数据结论与骨干保留",
      eventAt: "2026-09-20T09:00:00Z",
      evidenceVersionIds: [ev],
    }).doc;

    const docCase = kernel.upsertDoc({
      title: "研发线打分通胀复盘",
      role: "case",
      body: "## 教训与权衡\n去年A档超标，今年必须前置对齐红线。",
      semanticSummary: "去年研发线A档比例超标的复盘教训与红线措施",
      eventAt: "2026-09-18T09:00:00Z",
      evidenceVersionIds: [ev],
    }).doc;

    kernel.upsertDocLink({
      sourceDocId: docCase.index.docId,
      targetDocId: docExec.index.docId,
      linkKind: "informs",
      label: "去年A档超标，谈晋升须提前锁红线",
      strength: 0.9,
      evidenceVersionIds: [ev],
    });

    // 1. Direct query mentioning only 王明 (NOT inflation) auto-pulls 1-hop high-tension pitfall doc!
    const directRecall = buildGatedLoomChatRecall(kernel, "帮我起草明天跟王明沟通晋升的提纲");
    assert.ok(directRecall);
    assert.ok(directRecall.hits.some((h) => h.docId === docExec.index.docId));
    assert.ok(directRecall.linkedClues.some((c) => c.docId === docCase.index.docId));
    assert.match(directRecall.promptBlock, /关联线索.*研发线打分通胀复盘/);
    assert.match(directRecall.promptBlock, /高敏·禁外泄/);

    // 2. Pronoun follow-up turn ("他去年...") resolves via recentUserTurns without repeating name
    const followUpRecall = buildGatedLoomChatRecall(kernel, "他去年是不是因为打分被说过？", {
      recentUserTurns: ["聊聊明天跟王明沟通的事情"],
    });
    assert.ok(followUpRecall);
    assert.ok(followUpRecall.hits.some((h) => h.docId === docExec.index.docId || h.docId === docCase.index.docId));

    // 3. Sudden switch to unrelated coding topic must NOT bleed HRD memory from prior turn!
    const unrelatedRecall = buildGatedLoomChatRecall(kernel, "帮我写一个 TypeScript debounce 防抖函数", {
      recentUserTurns: ["聊聊明天跟王明沟通晋升校准的事情"],
    });
    assert.equal(unrelatedRecall, null);
  });
});

test("Anti-blind-overwrite guard, delta-aware Stage 1 context, idempotent cross-source Slow Gardener, and implicit Star Map constellations", async () => {
  await withTempKernel(async (kernel) => {
    const ev = kernel.recordEvidence({
      sourceKind: "workspace_file",
      sourceLocator: "workspace:notes.md",
      channelId: "ws",
      isolationKey: "iso-guard",
      eventAt: "2026-09-20T09:00:00Z",
      excerpt: "综合脉络初始化",
    }).record.versionId;

    // Create a rich multi-section doc
    const richDoc = kernel.upsertDoc({
      title: "核心高管沟通手册",
      role: "playbook",
      body: [
        "## 汇报结构",
        "开场三分钟先给红绿灯与核心结论，不要从过程讲起，确保管理层第一时间看到业务风险与资源诉求。",
        "",
        "## 预算口径",
        "所有人力预算对比必须同时附带去年同期基线、行业分位与离职成本测算，避免只看绝对值引发误解。",
        "",
        "## 避坑红线",
        "跨部门校准前务必单独完成预沟通，切忌在大会上突然抛出未经对齐的降档结论引发当场抵触。",
      ].join("\n"),
      semanticSummary: "面向高管汇报的节奏、预算口径与跨部门避坑红线",
      eventAt: "2026-09-20T09:00:00Z",
      evidenceVersionIds: [ev],
    }).doc;

    // 1. Blind destructive overwrite without baseBodyHash is rejected with READ_BEFORE_OVERWRITE_REQUIRED
    assert.throws(
      () =>
        executeLoomPrimitive(
          kernel,
          "loom_upsert_doc",
          {
            docId: richDoc.index.docId,
            title: "核心高管沟通手册",
            role: "playbook",
            body: "## 汇报结构\n只写一句话覆盖。",
            semanticSummary: "更新后摘要",
            eventAt: "2026-09-21T09:00:00Z",
            evidenceVersionIds: [ev],
          },
          { phase: "distill", forcedIsolationKey: "iso-guard", cycleRunId: "c-guard" }
        ),
      (err: unknown) => err instanceof LoomGuardrailError && err.code === "READ_BEFORE_OVERWRITE_REQUIRED"
    );

    // Passing exact baseBodyHash (after reading full doc) succeeds cleanly
    const updatedOk = executeLoomPrimitive(
      kernel,
      "loom_upsert_doc",
      {
        docId: richDoc.index.docId,
        title: "核心高管沟通手册",
        role: "playbook",
        body: "## 汇报结构\n压缩后的完整结论。",
        semanticSummary: "精炼后高管汇报手册",
        eventAt: "2026-09-21T09:00:00Z",
        evidenceVersionIds: [ev],
        baseBodyHash: richDoc.index.bodyHash,
      },
      { phase: "distill", forcedIsolationKey: "iso-guard", cycleRunId: "c-guard" }
    ) as { doc: { index: { docId: string } } };
    assert.equal(updatedOk.doc.index.docId, richDoc.index.docId);

    // 2. Build two distinct implicit topic constellations + unlinked entity mention
    const hrA = kernel.upsertDoc({
      title: "半年度人才盘点打法",
      role: "playbook",
      body: "## 节奏\n4月和10月与林总、王明共同校准。",
      semanticSummary: "半年度人才盘点方法，涉及王明校准",
      eventAt: "2026-09-21T09:00:00Z",
      evidenceVersionIds: [ev],
    }).doc;
    const hrB = kernel.upsertDoc({
      title: "王明（研发VP）",
      role: "entity",
      entityKeys: ["王明", "Tony"],
      body: "## 风格\n数据导向。",
      semanticSummary: "研发VP王明",
      eventAt: "2026-09-21T09:00:00Z",
      evidenceVersionIds: [ev],
    }).doc;
    const vendorA = kernel.upsertDoc({
      title: "猎头供应商续约谈判策略",
      role: "playbook",
      body: "## 阶梯费率\n按年框量阶梯压降费率。",
      semanticSummary: "猎头供应商费率谈判打法",
      eventAt: "2026-09-21T09:00:00Z",
      evidenceVersionIds: [ev],
    }).doc;
    const vendorB = kernel.upsertDoc({
      title: "锐仕猎头（核心供应商）",
      role: "entity",
      entityKeys: ["锐仕猎头"],
      body: "## 合作\n研发高端岗位交付稳定。",
      semanticSummary: "核心技术岗位猎头供应商",
      eventAt: "2026-09-21T09:00:00Z",
      evidenceVersionIds: [ev],
    }).doc;
    kernel.upsertDocLink({
      sourceDocId: vendorA.index.docId,
      targetDocId: vendorB.index.docId,
      linkKind: "involves",
      label: "年框费率续约谈判主力供应商",
      evidenceVersionIds: [ev],
    });

    // Stage 1 delta-aware prompt surfaces relevant docs & cognitive No-Op guidance
    const stage1 = assembleDistillWorkingMemory({
      kernel,
      evidenceVersionId: ev,
      delta: {
        sourceKey: "chat:s1",
        sourceKind: "chat_window",
        sourceLocator: "session/s1",
        channelId: "chat",
        isolationKey: "iso-guard",
        eventAt: "2026-09-22T09:00:00Z",
        excerpt: "和 Tony 聊了下今年半年度人才盘点的强分布口径",
      },
    });
    assert.match(stage1.systemPrompt, /0 次写入/);
    assert.match(stage1.workingMemoryPrompt, /半年度人才盘点打法/);
    assert.match(stage1.workingMemoryPrompt, /王明（研发VP）/);

    // 3. Slow Gardener detects unlinked entity mention (半年度人才盘点打法 -> 王明), runs once, then skips idempotently!
    let slowCalls = 0;
    const firstSlow = await runCoalaSlowGardener({
      kernel,
      runner: async (req) => {
        slowCalls++;
        assert.match(req.workingMemoryPrompt, /正文\/摘要提及但尚未建边的实体线索/);
        req.executeTool("loom_link_docs", {
          sourceDocId: hrA.index.docId,
          targetDocId: hrB.index.docId,
          linkKind: "involves",
          label: "研发线半年度人才盘点核心校准人",
          evidenceVersionIds: [ev],
        });
        return { summaryText: "已补连跨源实体线索", toolCallsExecuted: 1 };
      },
    });
    assert.equal(firstSlow.llmConsolidationRan, true);
    assert.equal(slowCalls, 1);

    // Immediate second run with zero corpus changes -> 0-Token skip!
    const secondSlow = await runCoalaSlowGardener({
      kernel,
      runner: async () => {
        slowCalls++;
        return { summaryText: "should not run", toolCallsExecuted: 0 };
      },
    });
    assert.equal(secondSlow.llmConsolidationRan, false);
    assert.equal(slowCalls, 1);

    // 4. Panorama Star Map assigns two distinct implicit constellation clusterIds (HR circle vs Vendor circle)
    const starMap = kernel.projectStarMap({ mode: "panorama", includeComets: true });
    const hrANode = starMap.nodes.find((n) => n.docId === hrA.index.docId);
    const hrBNode = starMap.nodes.find((n) => n.docId === hrB.index.docId);
    const vendorANode = starMap.nodes.find((n) => n.docId === vendorA.index.docId);
    const vendorBNode = starMap.nodes.find((n) => n.docId === vendorB.index.docId);
    assert.ok(hrANode?.clusterId && hrANode.clusterId === hrBNode?.clusterId);
    assert.ok(vendorANode?.clusterId && vendorANode.clusterId === vendorBNode?.clusterId);
    assert.notEqual(hrANode.clusterId, vendorANode.clusterId);
  });
});
