import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildGatedLoomChatRecall,
  evaluateCycleWindow,
  LoomKernel,
  runCoalaFastCycle,
} from "../packages/context-loom/src/Index.js";
import {
  LOOM_MAX_DOC_CHARS,
  LOOM_MAX_DOCS,
  LOOM_MAX_TOTAL_CHARS,
} from "../packages/shared/src/LoomTypes.js";

function withKernel(t: test.TestContext): LoomKernel {
  const root = mkdtempSync(join(tmpdir(), "veloom-loom-evo-"));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "default" });
  t.after(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });
  kernel.setSelfAnchor({ ownerName: "林总", ownerPrincipal: "owner" });
  return kernel;
}

function recordEv(kernel: LoomKernel, key: string, eventAt = "2026-09-01T08:00:00Z"): string {
  return kernel.recordEvidence({
    sourceKind: "chat_window",
    sourceLocator: `chat:${key}`,
    channelId: "chat",
    isolationKey: key,
    eventAt,
    excerpt: `证据切片 ${key}`,
  }).record.versionId;
}

test("capacity upgrades to 300 docs / 1M total chars / 50k per doc and lifts 100-doc truncation", (t) => {
  assert.equal(LOOM_MAX_DOCS, 300);
  assert.equal(LOOM_MAX_TOTAL_CHARS, 1_000_000);
  assert.equal(LOOM_MAX_DOC_CHARS, 50_000);

  const kernel = withKernel(t);
  const ev = recordEv(kernel, "cap");

  // Single doc > 20,000 chars now succeeds (up to 50,000), while > 50,000 is rejected
  const largeDoc = kernel.upsertDoc({
    title: "年度人才战略全景",
    role: "domain",
    body: `## 战略框架\n${"纵".repeat(25_000)}`,
    semanticSummary: "年度人才战略核心背景",
    eventAt: "2026-09-01T08:00:00Z",
    evidenceVersionIds: [ev],
  });
  assert.ok(largeDoc.doc.body.length > 25_000);

  assert.throws(
    () =>
      kernel.upsertDoc({
        title: "超限巨文",
        role: "domain",
        body: `## 超限\n${"超".repeat(50_050)}`,
        semanticSummary: "超限",
        eventAt: "2026-09-01T08:00:00Z",
        evidenceVersionIds: [ev],
      }),
    /50,000/
  );

  // Create 115 docs (> old 100 cap) and verify listAllDocs / searchDocs return all without 100 truncation
  for (let i = 0; i < 115; i++) {
    kernel.upsertDoc({
      title: `合作方档案 ${i}`,
      role: "entity",
      entityKeys: [`partner_${i}`],
      body: `## 概况\n核心干系人档案编号 ${i}`,
      semanticSummary: `干系人 ${i}`,
      eventAt: "2026-09-01T08:00:00Z",
      evidenceVersionIds: [ev],
    });
  }
  assert.equal(kernel.countDocs(), 116);
  assert.equal(kernel.listAllDocs().length, 116);
  assert.equal(kernel.searchDocs({ includeCold: true, limit: 300 }).length, 116);
  assert.ok(kernel.countTotalDocChars() > 25_000);

  // Enforce 1,000,000 total char cap cleanly via simulated near-cap doc sizes
  for (let i = 0; i < 19; i++) {
    kernel.upsertDoc({
      title: `深度领域研究 ${i}`,
      role: "domain",
      body: `## 专题\n${"深".repeat(49_500)}`,
      semanticSummary: `深度专题 ${i}`,
      eventAt: "2026-09-01T08:00:00Z",
      evidenceVersionIds: [ev],
    });
  }
  assert.ok(kernel.countTotalDocChars() > 960_000);
  assert.throws(
    () =>
      kernel.upsertDoc({
        title: "压垮总字数上限",
        role: "domain",
        body: `## 溢出\n${"溢".repeat(48_000)}`,
        semanticSummary: "总字数溢出",
        eventAt: "2026-09-01T08:00:00Z",
        evidenceVersionIds: [ev],
      }),
    /1,000,000/
  );
});

test("deliverable vs Loom guardrail blocks raw periodic reports while allowing durable playbooks", (t) => {
  const kernel = withKernel(t);
  const ev = recordEv(kernel, "deliv");

  for (const badTitle of ["2026年第48周周报", "W49 周报", "11月月报", "2026Q3汇报PPT", "校准会议完整逐字稿"]) {
    assert.throws(
      () =>
        kernel.upsertDoc({
          title: badTitle,
          role: "matter",
          body: "## 本期汇报\n本周完成了三项工作。",
          semanticSummary: "单期产出正文",
          eventAt: "2026-09-01T08:00:00Z",
          evidenceVersionIds: [ev],
        }),
      /脉络与产出分离拦截/
    );
  }

  // Durable playbook distilled FROM periodic reports is allowed!
  const playbook = kernel.upsertDoc({
    title: "管理层周报口径与避坑模板",
    role: "playbook",
    cadence: "cyclic",
    rhythm: { frequency: "weekly", anchorWeekday: 5, leadDays: 1, anchorHint: "每周五下午" },
    body: "## 核心口径\n先给结论与风险红灯，再附关键指标变化。",
    semanticSummary: "周报撰写口径与高频避坑项",
    eventAt: "2026-09-01T08:00:00Z",
    evidenceVersionIds: [ev],
  });
  assert.equal(playbook.created, true);
  assert.equal(playbook.doc.index.cadence, "cyclic");
});

test("entity alias fallback merges nicknames while non-entity duplicate titles fail closed", (t) => {
  const kernel = withKernel(t);
  const ev1 = recordEv(kernel, "alias1");
  const ev2 = recordEv(kernel, "alias2", "2026-09-02T08:00:00Z");

  const first = kernel.upsertDoc({
    title: "王明（华东负责人）",
    role: "entity",
    entityKeys: ["王明", "Tony Wang", "老王"],
    body: "## 风格\n重视数据口径。",
    semanticSummary: "华东业务线负责人王明",
    eventAt: "2026-09-01T08:00:00Z",
    evidenceVersionIds: [ev1],
  });
  // Second upsert without docId referencing nickname "Tony Wang" merges cleanly into the SAME doc!
  const merged = kernel.upsertDoc({
    title: "Tony Wang",
    role: "entity",
    entityKeys: ["Tony Wang"],
    body: "## 风格\n重视数据口径。\n\n## 近期关注\n关注 Q4 招聘效率。",
    semanticSummary: "华东业务线负责人王明（Tony Wang）",
    eventAt: "2026-09-02T08:00:00Z",
    evidenceVersionIds: [ev2],
  });
  assert.equal(merged.created, false);
  assert.equal(merged.doc.index.docId, first.doc.index.docId);
  assert.ok(merged.doc.index.entityKeys.includes("老王"));

  // Non-entity exact topic duplicate must fail closed
  kernel.upsertDoc({
    title: "半年度人才盘点打法",
    role: "playbook",
    body: "## 校准流程\n先业务自评再跨部门校准。",
    semanticSummary: "半年度人才盘点方法论",
    eventAt: "2026-09-01T08:00:00Z",
    evidenceVersionIds: [ev1],
  });
  assert.throws(
    () =>
      kernel.upsertDoc({
        title: "半年度人才盘点打法",
        role: "playbook",
        body: "## 重复\n重复新建",
        semanticSummary: "重复",
        eventAt: "2026-09-02T08:00:00Z",
        evidenceVersionIds: [ev2],
      }),
    /同名文档/
  );
});

test("doc clue links power forward Star Map (even at 0 actions) and repoint atomically on merge", (t) => {
  const kernel = withKernel(t);
  const ev = recordEv(kernel, "links");

  const docA = kernel.upsertDoc({
    title: "张总",
    role: "entity",
    entityKeys: ["张总", "张伟"],
    body: "## 偏好\n看重高潜梯队。",
    semanticSummary: "CEO 张总偏好",
    eventAt: "2026-09-01T08:00:00Z",
    evidenceVersionIds: [ev],
  }).doc;
  const docB = kernel.upsertDoc({
    title: "半年度人才盘点机制",
    role: "playbook",
    cadence: "cyclic",
    rhythm: { frequency: "semiannual", anchorMonths: [4, 10], anchorDayOfMonth: 15, leadDays: 21, anchorHint: "4月/10月" },
    body: "## 节奏\n每年4月和10月开展盘点。",
    semanticSummary: "半年度人才盘点机制与节奏",
    eventAt: "2026-09-01T08:00:00Z",
    evidenceVersionIds: [ev],
  }).doc;
  const docC = kernel.upsertDoc({
    title: "研发线打分通胀复盘",
    role: "case",
    body: "## 复盘教训\n去年研发线 A 档比例偏高，需要提前设定强分布权衡。",
    semanticSummary: "去年盘点研发线打分通胀教训",
    eventAt: "2026-09-01T08:00:00Z",
    evidenceVersionIds: [ev],
  }).doc;

  kernel.upsertDocLink({ sourceDocId: docB.index.docId, targetDocId: docA.index.docId, linkKind: "owned_by", label: "最终拍板" });
  kernel.upsertDocLink({ sourceDocId: docC.index.docId, targetDocId: docB.index.docId, linkKind: "informs", label: "历史踩坑警示" });

  // Zero active actions: Panorama Star Map STILL shows connected document constellation!
  const starMap = kernel.projectStarMap({ mode: "panorama", includeComets: true });
  assert.equal(starMap.stats.activeCoreCount, 0);
  assert.equal(starMap.stats.docCount, 3);
  assert.equal(starMap.stats.maxDocs, 300);
  assert.equal(starMap.stats.docLinkCount, 2);
  assert.equal(starMap.nodes.filter((n) => n.entityKind === "doc").length, 3);
  assert.equal(starMap.edges.length, 2);

  // Merge docC into docB repoints/cleans doc links without dangling references
  const docD = kernel.upsertDoc({
    title: "旧版盘点补充复盘",
    role: "case",
    body: "## 教训\n提前校准取舍。",
    semanticSummary: "旧复盘",
    eventAt: "2026-09-01T08:00:00Z",
    evidenceVersionIds: [ev],
  }).doc;
  kernel.upsertDocLink({ sourceDocId: docD.index.docId, targetDocId: docA.index.docId, linkKind: "involves", label: "牵涉高管" });
  const merged = kernel.mergeDocs({
    sourceDocIds: [docD.index.docId],
    targetDocId: docC.index.docId,
    mergedBody: "## 复盘教训\n合并后的研发线打分通胀与提前校准取舍。",
    mergedSummary: "合并复盘",
  });
  assert.ok(merged.repointedEdgeCount >= 1);
  const linksAfter = kernel.listDocLinks({ docIds: [docC.index.docId] });
  assert.ok(linksAfter.some((l) => l.targetDocId === docA.index.docId && l.linkKind === "involves"));
});

test("cyclic docs resist eviction, wake up on temporal window into Stage 2 with 1-hop neighbors, and fire once per cycle", async (t) => {
  const kernel = withKernel(t);
  const ev = recordEv(kernel, "cyclic", "2026-04-20T08:00:00Z");

  const talentDoc = kernel.upsertDoc({
    title: "半年度人才盘点打法",
    role: "playbook",
    cadence: "cyclic",
    rhythm: { frequency: "semiannual", anchorMonths: [4, 10], anchorDayOfMonth: 15, leadDays: 21, anchorHint: "4月/10月" },
    body: "## 启动步骤\n提前三周发调研表并约各 VP 校准。",
    semanticSummary: "每年4月和10月半年度人才盘点打法",
    eventAt: "2026-04-20T08:00:00Z",
    evidenceVersionIds: [ev],
  }).doc;
  const lessonDoc = kernel.upsertDoc({
    title: "去年盘点校准踩坑复盘",
    role: "case",
    cadence: "evergreen",
    sensitivity: "confidential",
    body: "## 复盘教训\n去年研发线打分通胀且涉及高管接班人机密评估，需私下对齐。",
    semanticSummary: "研发线打分通胀与接班人机密复盘",
    eventAt: "2026-04-20T08:00:00Z",
    evidenceVersionIds: [ev],
  }).doc;
  kernel.upsertDocLink({ sourceDocId: lessonDoc.index.docId, targetDocId: talentDoc.index.docId, linkKind: "informs", label: "盘点警示" });

  // After >45 days in July: cyclic doc cools quietly, evergreen stays hot, NEITHER is evicted
  const julyReport = kernel.consolidateLoom({ nowIso: "2026-07-15T08:00:00Z", allowColdEviction: true });
  assert.ok(julyReport.dormantCooledDocIds.includes(talentDoc.index.docId));
  assert.ok(!julyReport.dormantCooledDocIds.includes(lessonDoc.index.docId));
  assert.equal(julyReport.evictedDocIds.length, 0);

  // Evaluate window: July is outside warmup, Sept 28 (17 days before Oct 15) is inside 21-day warmup
  assert.equal(evaluateCycleWindow(talentDoc.index.rhythm!, new Date("2026-07-15T08:00:00Z")).inWarmupWindow, false);
  const septEval = evaluateCycleWindow(talentDoc.index.rhythm!, new Date("2026-09-28T08:00:00Z"));
  assert.equal(septEval.inWarmupWindow, true);
  assert.equal(septEval.cycleKey, "2026-H2");

  // Fast cycle on Sept 28 with ZERO external deltas wakes up cyclic doc directly into Stage 2 with 1-hop confidential neighbor!
  let capturedStage2Prompt = "";
  const firstRun = await runCoalaFastCycle({
    kernel,
    triggerSource: "scheduled_fast",
    nowIso: "2026-09-28T08:00:00Z",
    runner: async (req) => {
      assert.equal(req.phase, "reason");
      capturedStage2Prompt = req.workingMemoryPrompt;
      return { summaryText: "已评估周期预热", toolCallsExecuted: 0 };
    },
  });
  assert.equal(firstRun.skippedZeroToken, false);
  assert.equal(firstRun.stage1DistillRuns, 0);
  assert.equal(firstRun.stage2ReasonRan, true);
  assert.deepEqual(firstRun.wokenCyclicDocIds, [talentDoc.index.docId]);
  assert.ok(capturedStage2Prompt.includes("周期节律预热唤醒"));
  assert.ok(capturedStage2Prompt.includes("去年盘点校准踩坑复盘"));
  assert.ok(capturedStage2Prompt.includes("[高敏·禁外发引用]"));
  assert.equal(kernel.readDoc(talentDoc.index.docId, "semantic")?.index.temperature, "warm");

  // Second run next day in the SAME 2026-H2 window -> 0-Token skip (no repeated nagging!)
  const secondRun = await runCoalaFastCycle({
    kernel,
    triggerSource: "scheduled_fast",
    nowIso: "2026-09-29T08:00:00Z",
    runner: async () => {
      throw new Error("Should not re-run Stage 2 within the same cycleKey");
    },
  });
  assert.equal(secondRun.skippedZeroToken, true);
});

test("gated chat recall blocks unrelated coding queries and surfaces high-relevance docs with clue links and sensitivity warning", (t) => {
  const kernel = withKernel(t);
  const ev = recordEv(kernel, "recall");

  const exec = kernel.upsertDoc({
    title: "王明（研发VP）",
    role: "entity",
    entityKeys: ["王明", "Tony", "老王"],
    sensitivity: "confidential",
    body: "## 薪酬与风格\n薪酬沟通敏感，汇报先给结论。",
    semanticSummary: "研发VP王明，重视数据与先给结论",
    eventAt: "2026-09-01T08:00:00Z",
    evidenceVersionIds: [ev],
  }).doc;
  const playbook = kernel.upsertDoc({
    title: "半年度人才盘点打法",
    role: "playbook",
    body: "## 流程\n先校准再汇报。",
    semanticSummary: "半年度人才盘点校准流程",
    eventAt: "2026-09-01T08:00:00Z",
    evidenceVersionIds: [ev],
  }).doc;
  kernel.upsertDocLink({ sourceDocId: playbook.index.docId, targetDocId: exec.index.docId, linkKind: "involves", label: "重点对齐人" });

  // Unrelated coding / chitchat queries -> strict gate returns null (0 chars injected!)
  assert.equal(buildGatedLoomChatRecall(kernel, "帮我写一个 Python 正则匹配邮箱"), null);
  assert.equal(buildGatedLoomChatRecall(kernel, "你好，今天天气怎么样"), null);

  // Relevant HRD query hitting alias "Tony" and "人才盘点" -> returns compact recall with 1-hop clue + confidential warning
  const recall = buildGatedLoomChatRecall(kernel, "帮我准备一下跟 Tony 沟通半年度人才盘点的提纲");
  assert.ok(recall !== null);
  assert.ok(recall.hits.length >= 2);
  assert.ok(recall.promptBlock.includes("<veloom_loom_recall>"));
  assert.ok(recall.promptBlock.includes("[高敏·禁外泄]"));
  assert.ok(recall.promptBlock.includes("重点对齐人"));

  // Lightly transparent metadata update API works cleanly
  kernel.updateDocMeta(exec.index.docId, {
    sensitivity: "internal",
    cadence: "cyclic",
    rhythm: { frequency: "quarterly", anchorMonths: [3, 6, 9, 12], leadDays: 10 },
  });
  const updated = kernel.readDoc(exec.index.docId, "full")!;
  assert.equal(updated.semantics.sensitivity, "internal");
  assert.equal(updated.index.cadence, "cyclic");
  assert.equal(updated.index.rhythm?.frequency, "quarterly");
});
