import assert from "node:assert/strict";
import test from "node:test";
import {
  key,
  originalKey,
  type Services,
  type StoredOriginal,
} from "../packages/context-loom/src/core/Contracts.js";
import {
  anchorQuote,
  buildEvidenceView,
  renderOriginalForPrompt,
} from "../packages/context-loom/src/core/NativeAnchor.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { noon, original, workspace } from "./fixtures/CoreSamples.js";

const VELOOM_TEST_CORPUS = {
  overview: `# 01 项目概览

测试项目：城市花园计划（虚构数据）。用于检查空间列表、文档编辑、搜索、排序与脉络展示。所有名称、日期和内容仅供测试。

项目目标：整理从想法、调研、计划到交付的资料；检查短标题和较长标题在不同窗口宽度下的换行、截断及对齐。

里程碑：2026-01-05 启动；2026-02-14 调研；2026-06-30 中期复盘；2026-12-31 交付。

相关资料：02 调研记录；10 交付清单；项目脉络图。`,

  research: `# 02 调研记录

本文为虚构测试资料，与实际人物、地点和事件无关。

调研 01｜社区需求：居民希望有遮阴座位、雨水收集和无障碍通行。优先级：高；状态：已整理。
调研 02｜场地观察：入口较窄，需核对车流与人流动线。优先级：中；状态：待核对。
调研 10｜长期维护：记录季节变化、植物更替与维护频率。优先级：低；状态：进行中。

待跟进：比较三个方案，确认预算假设，整理交付清单。关联：01 项目概览、项目脉络图。`,

  uiCheck: `# 10 界面检查点

文档：打开“02 调研记录”，编辑后切换预览并重新打开；检查标题、列表和中英文是否保留、溢出。
空间：切换列表与网格、名称与最近更新排序；比较“2 排序样本”和“10 界面检查点”。
导图：打开“项目脉络图”，展开或收起分支并重新打开；检查节点、连接和文字是否保留。
待办：切换工作、个人和已闭环筛选；比较有日期与无日期项目。
脉络：检查未配置引擎时的提示与读取范围；配置可用引擎后更新，核对来源和事项。`,

  sortSample: `# 2 排序样本

虚构样本，用于观察数字、日期和中英文混排。
编号：1、2、10、02；日期：2026-01-02、2026-12-01、2026-02-10；名称：Alpha、beta、中文。`,

  checklist: `# 10 交付清单

城市花园计划的虚构交付清单，用于测试嵌套文件夹、文档与列表呈现。

* [x] 整理调研记录
* [ ] 审阅方案与计划
* [ ] 核对长标题、数字排序及中英文混排
* [ ] 完成复盘并归档`,

  vmap: JSON.stringify(
    {
      version: 1,
      title: "城市花园计划",
      rootId: "root",
      layout: "mind",
      edgeStyle: "curve",
      rainbow: true,
      nodes: {
        root: {
          id: "root",
          label: "城市花园计划",
          parentId: null,
          children: ["n-1", "n-2", "n-3"],
          note: "项目总览导图",
          collapsed: false,
        },
        "n-1": {
          id: "n-1",
          label: "01 调研与资料",
          parentId: "root",
          children: [],
          note: "关联本地文档沉淀上下文背景",
          collapsed: false,
        },
        "n-2": {
          id: "n-2",
          label: "02 方案与计划",
          parentId: "root",
          children: [],
          note: "按优先级梳理变化项、风险项与待确认问题",
          collapsed: false,
        },
        "n-3": {
          id: "n-3",
          label: "10 交付与复盘",
          parentId: "root",
          children: [],
          note: "一键导出多格式成果",
          collapsed: false,
        },
      },
      links: [],
      frames: [],
      updatedAt: "2026-12-15T13:15:36.790Z",
    },
    null,
    2
  ),
};

test("1. Real 6-file Veloom corpus runs in 2 LLM calls (0 on replay), renders .vmap outline, accepts natural Chinese dates/short checklists, and produces tracked matters & actionable todos", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(
    workspace,
    original(VELOOM_TEST_CORPUS.overview, "01 项目概览.md"),
    original(VELOOM_TEST_CORPUS.research, "02 调研记录.md"),
    original(VELOOM_TEST_CORPUS.uiCheck, "10 界面检查点.md"),
    original(VELOOM_TEST_CORPUS.sortSample, "2 排序样本.md"),
    original(VELOOM_TEST_CORPUS.checklist, "交付资料/10 交付清单.md"),
    original(VELOOM_TEST_CORPUS.vmap, "项目脉络图.vmap")
  );

  const calls: Array<{ stage: string; input: string }> = [];
  const nativeService: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      calls.push({ stage: req.stage, input: req.input });
      if (req.stage === "S1") {
        const parsed = JSON.parse(req.input) as {
          origins: Array<{ id: string; file: string; content: string }>;
        };
        assert.equal(parsed.origins.length, 6, "All 6 small files must fit into a single S1 batch");
        const byFile = (needle: string) => parsed.origins.find((o) => o.file.includes(needle))!;
        const vmapOrigin = byFile("项目脉络图.vmap");
        assert.match(vmapOrigin.content, /思维导图：城市花园计划/);
        assert.match(vmapOrigin.content, /01 调研与资料/);
        assert.ok(
          !vmapOrigin.content.includes('"rootId"'),
          ".vmap JSON must be rendered as readable outline"
        );

        return {
          reported: fixtureModel,
          tokens: 1800,
          text: JSON.stringify({
            documents: [
              {
                title: "城市花园计划",
                topic: "城市花园计划",
                group: "Veloom 测试用例",
                role: "matter",
                paragraphs: [
                  {
                    // Rewrites ISO dates (2026-01-05) into natural Chinese (2026年1月5日) — previously rejected by units()!
                    text: "城市花园计划覆盖从想法、调研、计划到交付的全流程，关键里程碑为2026年1月5日启动、2026年2月14日完成调研、2026年6月30日中期复盘、2026年12月31日最终交付，脉络图按调研与资料、方案与计划、交付与复盘三个主干展开。",
                    kind: "fact",
                    originIds: [byFile("01 项目概览").id, vmapOrigin.id],
                    quote: "里程碑：2026-01-05 启动；2026-02-14 调研；2026-06-30 中期复盘；2026-12-31 交付。",
                    subject: "城市花园计划",
                    attribute: "项目里程碑",
                    value: "2026年1月5日至12月31日",
                    effective: "",
                  },
                  {
                    text: "调研进展显示：社区需求（遮阴座位、雨水收集、无障碍通行，高优先级）已整理；场地观察（入口较窄需核对车流与人流动线，中优先级）待核对；长期维护记录进行中。",
                    kind: "fact",
                    originIds: [byFile("02 调研记录").id],
                    quote: "调研 02｜场地观察：入口较窄，需核对车流与人流动线。优先级：中；状态：待核对。",
                    subject: "场地观察",
                    attribute: "调研状态",
                    value: "待核对",
                    effective: "",
                  },
                  {
                    // Short checklist & follow-up without an explicit person's name — previously caught in copied() Catch-22!
                    text: "待跟进事项包括比较三个方案、确认预算假设与整理交付清单；交付清单中调研记录已整理，仍有审阅方案与计划、核对长标题与排序混排、完成复盘归档三项未勾选。",
                    kind: "open",
                    originIds: [byFile("02 调研记录").id, byFile("10 交付清单").id],
                    quote: "* [ ] 审阅方案与计划",
                    subject: "交付清单",
                    attribute: "未完成事项",
                    value: "3项未完成",
                    effective: "",
                  },
                ],
              },
              {
                title: "界面检查与排序测试规范",
                topic: "界面检查点",
                group: "Veloom 测试用例",
                role: "playbook",
                paragraphs: [
                  {
                    text: "界面验收覆盖文档预览编辑、空间列表网格与自然排序（结合 2 排序样本验证 1/2/10/02 与日期混排）、导图分支展开、待办筛选及脉络引擎更新验证。",
                    kind: "fact",
                    originIds: [byFile("10 界面检查点").id, byFile("2 排序样本").id],
                    quote: "空间：切换列表与网格、名称与最近更新排序；比较“2 排序样本”和“10 界面检查点”。",
                    subject: "界面验收",
                    attribute: "检查范围",
                    value: "文档/空间/导图/待办/脉络",
                    effective: "",
                  },
                ],
              },
            ],
            matters: [
              {
                topic: "城市花园计划",
                title: "城市花园计划",
                summary: "项目处于调研收尾与方案审阅阶段，场地动线待核对，仍有未完成交付清单项。",
                status: "active",
                participants: [],
                originIds: [byFile("01 项目概览").id, byFile("02 调研记录").id, byFile("10 交付清单").id],
              },
            ],
            ignoredOrigins: [],
          }),
        };
      }
      if (req.stage === "S2") {
        const parsed = JSON.parse(req.input) as {
          documents: Array<{ id: string; topic: string; paragraphs: Array<{ id: string; text: string }> }>;
        };
        const garden = parsed.documents.find((d) => d.topic === "城市花园计划")!;
        assert.ok(garden, "S2 must receive synthesized 城市花园计划 document");
        const pids = garden.paragraphs.map((p) => p.id);
        return {
          reported: fixtureModel,
          tokens: 1400,
          text: JSON.stringify({
            matters: [
              {
                topic: "城市花园计划",
                title: "城市花园计划",
                group: "Veloom 测试用例",
                period: "2026年",
                summary:
                  "已完成社区需求调研并设定全年里程碑，当前需核对场地车流与人流动线，并推进方案审阅与交付清单收尾。",
                conclusion: "优先核对场地观察动线、比较三个候选方案并完成未勾选的交付清单项。",
                status: "active",
                participants: [],
                paragraphIds: pids,
                links: [
                  {
                    left: pids[0]!,
                    right: pids[2]!,
                    relation: "detail",
                    why: "项目里程碑与交付清单及待跟进任务直接关联",
                  },
                ],
                unknowns: ["场地入口车流与人流动线尚待核对", "三个方案的预算假设尚待确认"],
                risk: "",
                insights: [
                  {
                    kind: "goal",
                    note: "调研阶段已部分完成，重心转向方案比较与交付审阅。",
                    paragraphIds: [pids[1]!, pids[2]!],
                  },
                ],
                proposals: [
                  {
                    kind: "todo",
                    title: "比较三个方案并确认预算假设",
                    why: "调研记录列为明确待跟进项，且交付清单尚未完成方案审阅。",
                    due: "2026-06-30",
                    priority: "high",
                    paragraphIds: [pids[1]!, pids[2]!],
                    target: "",
                    risk: "",
                    options: [],
                    body: "",
                  },
                  {
                    kind: "todo",
                    title: "核对场地入口车流与人流动线并完成交付清单复盘",
                    why: "场地观察标记为待核对，且交付清单仍有三项未勾选。",
                    due: "",
                    priority: "normal",
                    paragraphIds: [pids[2]!],
                    target: "",
                    risk: "",
                    options: [],
                    body: "",
                  },
                ],
              },
            ],
          }),
        };
      }
      throw new Error(`Unexpected stage ${req.stage}`);
    },
  };

  // Run 1: must complete in exactly 2 calls (1 S1 + 1 S2) with ZERO issues!
  const run1 = await h.run(nativeService);
  assert.equal(run1.status, "completed", JSON.stringify(run1.issues));
  assert.deepEqual(run1.issues, []);
  assert.deepEqual(
    calls.map((c) => c.stage),
    ["S1", "S2"]
  );

  // Cohesive library docs (2 docs, NOT 10 fragmented robot-prose stubs)
  const library = h.docs.library();
  assert.equal(library.length, 2);
  const gardenLib = library.find((d) => d.topic === "城市花园计划")!;
  assert.equal(gardenLib.paragraphs.length, 3);
  assert.ok(gardenLib.paragraphs[0]!.text.includes("2026年1月5日"));

  // Every single evidence slice in the library must be an exact verbatim slice of its StoredOriginal!
  for (const libDoc of library) {
    for (const ev of libDoc.evidence) {
      const stored = h.db.get<StoredOriginal>("SELECT data FROM originals WHERE id=?", ev.origin)!;
      assert.ok(stored, `Origin ${ev.origin} must exist`);
      assert.equal(stored.text.slice(ev.start, ev.end), ev.quote);
    }
  }

  // Tracked matters must NOT be 0!
  const tracked = h.docs.tracked();
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0]!.title, "城市花园计划");
  assert.equal(tracked[0]!.status, "active");

  // Open checklists & follow-ups in personal workspace must become actionable todo items that can be completed & reopened!
  const tasks = listTasks(h.journal, h.docs.list());
  assert.equal(tasks.length, 2);
  assert.ok(tasks.some((item) => item.title.includes("比较三个方案")));
  const doneTask = changeTask(h.journal, { op: "complete", actionId: tasks[0]!.actionId });
  assert.equal(doneTask.status, "completed_manually");
  const reopenedTask = changeTask(h.journal, { op: "reopen", actionId: tasks[0]!.actionId });
  assert.equal(reopenedTask.status, "pending");

  // Run 2 (unchanged workspace): must take 0 LLM calls!
  calls.length = 0;
  const run2 = await h.run(nativeService);
  assert.equal(run2.status, "completed", JSON.stringify(run2.issues));
  assert.equal(calls.length, 0, "Unchanged workspace rerun must make 0 LLM calls");
});

test("2. Provenance allowlist rejects hallucinated originIds in S1 and hallucinated paragraphIds in S2 while preserving valid siblings", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original("# 真实备忘\n项目预算核定为50万元。", "memo.md"));

  const hallucinatingService: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        const parsed = JSON.parse(req.input) as { origins: Array<{ id: string }> };
        const realId = parsed.origins[0]!.id;
        return {
          reported: fixtureModel,
          text: JSON.stringify({
            documents: [
              {
                title: "真实备忘",
                topic: "真实备忘",
                group: "",
                role: "matter",
                paragraphs: [
                  {
                    text: "项目预算核定为50万元。",
                    kind: "fact",
                    originIds: [realId, "O999"],
                    quote: "项目预算核定为50万元。",
                    subject: "项目",
                    attribute: "预算",
                    value: "50万元",
                    effective: "",
                  },
                  {
                    text: "这是纯幻觉编造的机密段落，来源 O999 并不存在。",
                    kind: "fact",
                    originIds: ["O999"],
                    quote: "不存在的原句",
                    subject: "",
                    attribute: "",
                    value: "",
                    effective: "",
                  },
                ],
              },
            ],
            matters: [],
            ignoredOrigins: [],
          }),
        };
      }
      const parsed = JSON.parse(req.input) as {
        documents: Array<{ paragraphs: Array<{ id: string }> }>;
      };
      const realPid = parsed.documents[0]!.paragraphs[0]!.id;
      return {
        reported: fixtureModel,
        text: JSON.stringify({
          matters: [
            {
              topic: "幻觉事项",
              title: "幻觉事项",
              group: "",
              period: "",
              summary: "无真实段落依据的幻觉事项。",
              conclusion: "应被丢弃。",
              status: "active",
              participants: [],
              paragraphIds: ["D99:P99"],
              links: [],
              unknowns: [],
              risk: "",
              insights: [],
              proposals: [],
            },
            {
              topic: "真实备忘",
              title: "真实备忘",
              group: "",
              period: "",
              summary: "项目预算核定为50万元。",
              conclusion: "预算已明确。",
              status: "active",
              participants: [],
              paragraphIds: [realPid, "D99:P99"],
              links: [{ left: realPid, right: "D99:P99", relation: "detail", why: "无效连线应被过滤" }],
              unknowns: [],
              risk: "",
              insights: [],
              proposals: [],
            },
          ],
        }),
      };
    },
  };

  const run = await h.run(hallucinatingService);
  assert.equal(run.status, "completed", JSON.stringify(run.issues));

  const lib = h.docs.library();
  assert.equal(lib.length, 1);
  assert.equal(lib[0]!.paragraphs.length, 1, "Paragraph citing only hallucinated O999 must be dropped");
  assert.ok(!lib[0]!.body.includes("纯幻觉编造"));

  const matters = h.docs.list();
  assert.equal(matters.length, 1, "Matter citing only hallucinated D99:P99 must be dropped");
  assert.equal(matters[0]!.topic, "真实备忘");
  assert.equal(matters[0]!.links.length, 0, "Links to hallucinated D99:P99 must be stripped");
});

test("3. Human-edited paragraphs (human: true) survive model updates and deleted-file pruning verbatim", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(
    workspace,
    original("# 方案A\n当前报价为80万元。", "planA.md"),
    original("# 临时草稿\n待清理测试数据。", "temp.md")
  );

  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        const parsed = JSON.parse(req.input) as {
          origins: Array<{ id: string; file: string; content: string }>;
          existingDocuments?: Array<{ docId: string; topic: string }>;
        };
        const planDoc = (parsed.existingDocuments ?? []).find((d) => d.topic === "方案A");
        const docsOut = [];
        const planOrig = parsed.origins.find((o) => o.file === "planA.md");
        if (planOrig) {
          docsOut.push({
            ...(planDoc ? { docId: planDoc.docId } : {}),
            title: "方案A",
            topic: "方案A",
            group: "",
            role: "matter",
            paragraphs: [
              {
                text: planOrig.content.includes("90万元")
                  ? "方案A报价已调整为90万元。"
                  : "方案A当前报价为80万元。",
                kind: "fact",
                originIds: [planOrig.id],
                quote: planOrig.content.includes("90万元") ? "当前报价为90万元。" : "当前报价为80万元。",
                subject: "方案A",
                attribute: "报价",
                value: planOrig.content.includes("90万元") ? "90万元" : "80万元",
                effective: "",
              },
            ],
          });
        }
        const tempOrig = parsed.origins.find((o) => o.file === "temp.md");
        if (tempOrig) {
          docsOut.push({
            title: "临时草稿",
            topic: "临时草稿",
            group: "",
            role: "matter",
            paragraphs: [
              {
                text: "临时草稿记录了待清理的测试数据。",
                kind: "fact",
                originIds: [tempOrig.id],
                quote: "待清理测试数据。",
                subject: "临时草稿",
                attribute: "状态",
                value: "待清理",
                effective: "",
              },
            ],
          });
        }
        return {
          reported: fixtureModel,
          text: JSON.stringify({ documents: docsOut, matters: [], ignoredOrigins: [] }),
        };
      }
      const parsed = JSON.parse(req.input) as {
        documents: Array<{ topic: string; title: string; paragraphs: Array<{ id: string; text: string }> }>;
      };
      return {
        reported: fixtureModel,
        text: JSON.stringify({
          matters: parsed.documents.map((d) => ({
            topic: d.topic,
            title: d.title,
            group: "",
            period: "",
            summary: d.paragraphs.map((p) => p.text).join(" "),
            conclusion: `持续跟进${d.topic}。`,
            status: "active",
            participants: [],
            paragraphIds: d.paragraphs.map((p) => p.id),
            links: [],
            unknowns: [],
            risk: "",
            insights: [],
            proposals: [],
          })),
        }),
      };
    },
  };

  assert.equal((await h.run(service)).status, "completed");
  const planBefore = h.docs.library().find((d) => d.topic === "方案A")!;
  const tempBefore = h.docs.library().find((d) => d.topic === "临时草稿")!;

  // User adds handwritten notes to BOTH documents
  const userNoteA = "【人工补充】已与采购确认，含税上限不可超过95万元。";
  const userNoteTemp = "【人工保留】即使原草稿删除，这条个人备忘也要留存。";
  h.docs.change("edit", {
    ...task(planBefore.id, planBefore.revision),
    title: planBefore.title,
    body: `${planBefore.body}\n\n${userNoteA}`,
  });
  h.docs.change("edit", {
    ...task(tempBefore.id, tempBefore.revision),
    title: tempBefore.title,
    body: `${tempBefore.body}\n\n${userNoteTemp}`,
  });

  // Update planA.md (80 -> 90万元) AND delete temp.md!
  h.advance(60_000);
  h.set(workspace, original("# 方案A\n当前报价为90万元。", "planA.md"));
  const run2 = await h.run(service);
  assert.equal(run2.status, "completed", JSON.stringify(run2.issues));

  const libAfter = h.docs.library();
  const planAfter = libAfter.find((d) => d.topic === "方案A")!;
  assert.ok(planAfter.paragraphs.some((p) => !p.human && p.text.includes("90万元")));
  assert.ok(
    planAfter.paragraphs.some((p) => p.human && p.text === userNoteA),
    "User handwritten paragraph on updated doc must survive verbatim"
  );

  const tempAfter = libAfter.find((d) => d.topic === "临时草稿")!;
  assert.equal(tempAfter.paragraphs.length, 1, "Deleted original's model paragraph must be pruned");
  assert.equal(tempAfter.paragraphs[0]!.human, true);
  assert.equal(
    tempAfter.paragraphs[0]!.text,
    userNoteTemp,
    "User handwritten paragraph on deleted-file doc must never be erased"
  );
});

test("4. NativeAnchor guarantees exact verbatim slice invariant across exact, CRLF, paraphrase, .vmap outline, and fallback cases", () => {
  const crlf = "标题：季度复盘\r\n一、核心指标：   营收 1200 万元\r\n二、待跟进：周五前核对成本明细";
  for (const candidate of [
    "营收 1200 万元",
    "一、核心指标：营收1200万元",
    "周五之前核对成本明细",
    "完全无关的改写总结句子",
    "",
  ]) {
    const span = anchorQuote(crlf, candidate);
    assert.equal(crlf.slice(span.start, span.end), span.quote);
    assert.ok(span.end > span.start);
  }

  const vmapOrig: StoredOriginal = {
    ...original(VELOOM_TEST_CORPUS.vmap, "项目脉络图.vmap"),
    ...workspace,
    collected: noon,
    id: key(workspace.source, "vmap-1"),
  };
  const rendered = renderOriginalForPrompt(vmapOrig.locator, vmapOrig.text);
  assert.match(rendered, /思维导图：城市花园计划/);
  assert.match(rendered, /02 方案与计划/);

  const span = anchorQuote(vmapOrig.text, "02 方案与计划");
  assert.equal(vmapOrig.text.slice(span.start, span.end), span.quote);
  const view = buildEvidenceView(vmapOrig, span, {
    kind: "fact",
    subject: "城市花园计划",
    attribute: "阶段节点",
    value: "02 方案与计划",
    effective: "",
  });
  assert.equal(
    view.id,
    key(originalKey(vmapOrig), view.start, view.end, view.subject, view.value, view.attribute)
  );
});
