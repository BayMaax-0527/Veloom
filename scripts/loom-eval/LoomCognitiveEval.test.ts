import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  buildGatedLoomChatRecall,
  executeLoomPrimitive,
  LoomKernel,
  resolveUnifiedIsOwnerAction,
} from "../../packages/context-loom/src/Index.js";
import { LOOM_DOC_SOFT_COMPACT_CHARS } from "../../packages/shared/src/LoomTypes.js";

function makeHrdKernel(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "veloom-loom-cog-eval-"));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "hrd-eval" });
  kernel.setSelfAnchor({
    ownerPrincipal: "u_hrd_lin",
    ownerName: "林远",
    ownerAliases: ["linyuan@corp.local"],
    role: "人力资源总监（HRD）",
    goal: "稳定推进年度组织升级、人才盘点与关键岗位薪酬校准",
    bias: "先摸清业务一号位真实诉求，再推制度落地",
  });
  t.after(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { kernel, root };
}

function addEvidence(kernel: LoomKernel, id: string, excerpt: string, eventAt = "2026-06-10T09:00:00Z") {
  return kernel.recordEvidence({
    sourceKind: "external_plugin",
    sourceLocator: `eval://${id}`,
    channelId: "eval",
    isolationKey: `eval:${id}`,
    eventAt,
    actorPrincipal: "u_hrd_lin",
    isOwnerAction: true,
    excerpt,
  }).record.versionId;
}

test("Cognitive Eval 1: CJK trigram retrieval hits Chinese HRD topics accurately with zero unrelated bleed", (t) => {
  const { kernel } = makeHrdKernel(t);
  const ev1 = addEvidence(kernel, "ev-talent", "半年度人才盘点与九宫格校准将在 6 月下旬启动，重点关注研发骨干梯队。");
  const ev2 = addEvidence(kernel, "ev-pitfall", "去年校准会研发 VP 对 A 档比例超标提出强烈异议，今年必须提前一周单独预对齐。");
  const ev3 = addEvidence(kernel, "ev-comp", "核心岗位年度薪酬带宽调整方案仅限高管层讨论，严禁外泄给外部候选人。");

  const talent = kernel.upsertDoc({
    title: "半年度人才盘点与九宫格校准",
    role: "playbook",
    cadence: "cyclic",
    rhythm: { frequency: "semiannual", anchorMonths: [6, 12], anchorDayOfMonth: 20, leadDays: 14 },
    body: "## 核心打法\n- 每年 6 月与 12 月提前两周启动九宫格初评。\n- 研发与销售分口径校准，避免一刀切。",
    semanticSummary: "每半年一次的人才盘点与九宫格校准方法论，6月/12月周期推进。",
    entityKeys: ["人才盘点", "九宫格", "绩效校准"],
    eventAt: "2026-06-10T09:00:00Z",
    evidenceVersionIds: [ev1],
  }).doc.index;

  const pitfall = kernel.upsertDoc({
    title: "研发 VP 绩效校准红线复盘",
    role: "case",
    cadence: "evergreen",
    body: "## 踩坑复盘\n- 去年 A 档比例未提前预对齐导致现场卡壳。\n- 下次校准前 7 天务必先与研发 VP 单独对齐口径。",
    semanticSummary: "去年校准会因 A 档比例未提前预对齐引发分歧的复盘教训。",
    entityKeys: ["研发VP", "A档比例", "校准踩坑"],
    eventAt: "2026-06-10T09:05:00Z",
    evidenceVersionIds: [ev2],
  }).doc.index;

  kernel.upsertDoc({
    title: "高管与关键岗位薪酬带宽密案",
    role: "domain",
    cadence: "evergreen",
    sensitivity: "confidential",
    body: "## 内部口径\n- 核心架构师薪酬带宽上浮 15%，仅限总裁办内部使用。",
    semanticSummary: "核心岗位薪酬带宽内部红线，高敏严禁外泄。",
    entityKeys: ["薪酬带宽", "高管薪酬"],
    eventAt: "2026-06-10T09:10:00Z",
    evidenceVersionIds: [ev3],
  });

  kernel.upsertDocLink({
    sourceDocId: talent.docId,
    targetDocId: pitfall.docId,
    linkKind: "informs",
    label: "去年A档超标，校准前须先单独对齐研发VP",
    strength: 0.9,
  });

  // Direct Chinese query hits talent playbook and auto-expands 1-hop pitfall clue!
  const recall = buildGatedLoomChatRecall(kernel, "下周要启动半年度人才盘点九宫格了，先准备什么？");
  assert.ok(recall, "HRD query should hit Loom");
  assert.ok(recall.hits.some((h) => h.docId === talent.docId));
  assert.ok(recall.linkedClues.some((c) => c.docId === pitfall.docId));
  assert.ok(recall.promptBlock.includes("研发 VP 绩效校准红线复盘"));

  // Multi-turn follow-up pronoun resolves via recentUserTurns
  const followUp = buildGatedLoomChatRecall(kernel, "那去年踩过什么坑需要注意？", {
    recentUserTurns: ["下周要启动半年度人才盘点九宫格了"],
  });
  assert.ok(followUp, "follow-up anaphora should resolve cleanly");
  assert.ok(
    followUp.hits.some((h) => h.docId === pitfall.docId) ||
      followUp.linkedClues.some((c) => c.docId === pitfall.docId)
  );

  // Completely unrelated technical query MUST return null (0-token zero bleed!)
  const unrelated = buildGatedLoomChatRecall(kernel, "请帮我写一段 Python 冒泡排序并分析时间复杂度");
  assert.equal(unrelated, null, "unrelated coding query must NOT bleed HRD memories");
});

test("Cognitive Eval 2: Cyclic wakeup, deliverable separation guard, and owner alias self-learning", (t) => {
  const { kernel } = makeHrdKernel(t);
  const ev = addEvidence(kernel, "ev-semi", "2025 年底复盘确认 6 月中旬需启动半年度盘点。");

  const doc = kernel.upsertDoc({
    title: "半年度人才盘点周期规律",
    role: "playbook",
    cadence: "cyclic",
    rhythm: { frequency: "semiannual", anchorMonths: [6, 12], anchorDayOfMonth: 20, leadDays: 15 },
    body: "## 周期准备清单\n- 提前 15 天向各 BU 收集初评名单。",
    semanticSummary: "半年度人才盘点周期打法。",
    eventAt: "2025-12-18T10:00:00Z",
    evidenceVersionIds: [ev],
  }).doc.index;

  // Cool it in spring, then verify proactive wakeup in early June (within 15-day lead window)
  const cooled = kernel.consolidateLoom({ nowIso: "2026-03-10T09:00:00Z" });
  assert.ok(cooled.dormantCooledDocIds.includes(doc.docId));

  const woken = kernel.consolidateLoom({ nowIso: "2026-06-08T09:00:00Z" });
  assert.ok(woken.warmedCyclicDocIds?.includes(doc.docId));

  const reread = kernel.readDoc(doc.docId, "full");
  assert.equal(reread?.index.temperature, "warm");

  // Single-period deliverable report title (e.g. W48周报) must be blocked from polluting Loom docs
  assert.throws(() =>
    kernel.upsertDoc({
      title: "W48周报",
      role: "matter",
      body: "## 本周完成\n- 处理了若干日常事务",
      semanticSummary: "第48周周报正文",
      eventAt: "2026-06-08T09:00:00Z",
      evidenceVersionIds: [ev],
    })
  );

  // AI learns verified flower name via primitive -> immediately matches owner action!
  const learned = executeLoomPrimitive(
    kernel,
    "loom_learn_owner_alias",
    { alias: "大白", evidenceSummary: "钉钉群内成员统一称呼林远为大白" },
    { phase: "distill" }
  ) as { added: boolean; aliases: string[] };
  assert.equal(learned.added, true);
  assert.ok(learned.aliases.includes("大白"));
  assert.equal(
    resolveUnifiedIsOwnerAction({ selfAnchor: kernel.getSelfAnchor(), actorPrincipal: "大白" }),
    true
  );
});

test("Cognitive Eval 3: Oversized rolling doc (>=35K) triggers urgent soft compaction diagnostic", (t) => {
  const { kernel } = makeHrdKernel(t);
  const ev = addEvidence(kernel, "ev-long", "持续一整年的组织变革项目滚动记录。");
  const longBody = "## 核心原则\n- 稳中求进。\n\n## 进展流水\n" + "月度复盘纪要与业务对齐细节。".repeat(2_600);
  assert.ok(longBody.length >= LOOM_DOC_SOFT_COMPACT_CHARS);

  const longDoc = kernel.upsertDoc({
    title: "2026 组织架构升级总脉络",
    role: "matter",
    cadence: "evergreen",
    body: longBody,
    semanticSummary: "贯穿全年的组织架构升级滚动文档。",
    eventAt: "2026-06-10T09:00:00Z",
    evidenceVersionIds: [ev],
  }).doc.index;

  const diag = kernel.analyzeGraphForConsolidation();
  const flagged = diag.bloatedDocs.find((d) => d.docId === longDoc.docId);
  assert.ok(flagged, "oversized doc must be surfaced to Slow Gardener");
  assert.equal(flagged.urgent, true, "doc >= 35K chars must be marked urgent for rolling soft compaction");
});
