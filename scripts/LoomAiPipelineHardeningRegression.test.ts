import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Services } from "../packages/context-loom/src/core/Contracts.js";
import {
  partitionReasoningClusters,
  selectExistingDocsForBatch,
} from "../packages/context-loom/src/core/NativeScale.js";
import {
  buildSynthesisRequest,
  type ExistingDocDigest,
  type SynthesisBatch,
} from "../packages/context-loom/src/core/NativeSynthesis.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import type { CoreProgress, LibraryDocument } from "../packages/shared/src/LoomCoreTypes.js";
import { progressText } from "../packages/ui/src/components/CoreOverview.js";
import { MarkdownBlocks, separateCompactTables } from "../packages/ui/src/components/MarkdownView.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { noon, original, workspace } from "./fixtures/CoreSamples.js";

test("1. Completed/dismissed AI todos and active manual todos flow back into S2 to prevent resurrection", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original("# 客户确认\n请在本周五前回复华晨物流导出方案。", "customer.md"));

  const s2Inputs: Array<Record<string, unknown>> = [];
  let rev = 0;
  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        rev += 1;
        const input = JSON.parse(req.input) as { origins: Array<{ id: string }> };
        return {
          reported: fixtureModel,
          tokens: 120,
          text: JSON.stringify({
            documents: [
              {
                title: "华晨物流试点",
                topic: "华晨物流试点",
                group: "客户成功",
                role: "matter",
                sections: [
                  {
                    heading: "待确认事项",
                    markdown: `- 第 ${rev} 版：周五前回复华晨物流导出方案`,
                    kind: "request",
                    originIds: [input.origins[0]!.id],
                    quote: "请在本周五前回复华晨物流导出方案。",
                  },
                ],
              },
            ],
            ignoredOrigins: [],
          }),
        };
      }
      const parsed = JSON.parse(req.input) as {
        documents: Array<{ paragraphs: Array<{ id: string }> }>;
        resolvedActions?: Array<{ title: string; status: string }>;
        manualTodos?: Array<{ title: string; domain: string }>;
      };
      s2Inputs.push(parsed);
      const pid = parsed.documents[0]!.paragraphs[0]!.id;
      return {
        reported: fixtureModel,
        tokens: 150,
        text: JSON.stringify({
          matters: [
            {
              title: "华晨物流导出确认",
              topic: "华晨物流试点",
              group: "客户成功",
              period: "2026-12",
              status: "active",
              participants: ["陈澈"],
              paragraphIds: [pid],
              brief: "需在周五前回复华晨物流导出方案。",
              conclusion: "先书面回复客户。",
              unknowns: [],
              privacyRisk: "",
              links: [],
              insights: [],
              proposals: parsed.resolvedActions?.length
                ? []
                : [
                    {
                      kind: "todo",
                      title: "周五前向华晨物流确认导出方案",
                      why: "客户等待书面回复",
                      due: "2026-12-18 17:00",
                      priority: "high",
                      paragraphIds: [pid],
                      privacyRisk: "",
                      notes: "- 确认异步队列方案\n- 同步切流窗口",
                    },
                  ],
            },
          ],
        }),
      };
    },
  };

  assert.equal((await h.run(service)).status, "completed");
  const tasks = listTasks(h.journal, h.docs.list());
  const aiTodo = tasks.find((tk) => tk.origin === "ai")!;
  assert.ok(aiTodo);

  // User marks the AI todo completed AND adds a manual todo
  changeTask(h.journal, { op: "complete", actionId: aiTodo.actionId });
  changeTask(h.journal, {
    op: "create",
    title: "准备 12-22 灰度演练清单",
    domainScope: "work",
    dueAt: "2026-12-20T10:00:00.000Z",
  });

  // Source updates -> S2 runs again and receives resolvedActions + manualTodos
  h.advance(60_000);
  h.set(workspace, original("# 客户确认\n请在本周五前回复华晨物流导出方案，并抄送韩雪。", "customer.md"));
  assert.equal((await h.run(service)).status, "completed");

  assert.equal(s2Inputs.length, 2);
  const second = s2Inputs[1] as {
    resolvedActions?: Array<{ title: string; status: string; matter?: string }>;
    manualTodos?: Array<{ title: string; domain: string }>;
  };
  assert.ok(
    second.resolvedActions?.some((a) => a.title === "周五前向华晨物流确认导出方案" && a.status === "done"),
    `Expected completed AI todo in resolvedActions, got: ${JSON.stringify(second.resolvedActions)}`
  );
  assert.ok(
    second.manualTodos?.some((m) => m.title === "准备 12-22 灰度演练清单" && m.domain === "work"),
    `Expected manual todo in manualTodos, got: ${JSON.stringify(second.manualTodos)}`
  );
});

test("2. Explicit M1 matterId anchoring preserves matter identity, history, and user decisions even when topic/title are refined", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original("# 供应商选型\n星海云 19.6 万，极光智联 16.2 万，需拍板。", "vendor.md"));

  let phase = 1;
  let seenSystemPrompt = "";
  let seenExistingMatters: Array<Record<string, unknown>> = [];
  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        const input = JSON.parse(req.input) as { origins: Array<{ id: string }> };
        return {
          reported: fixtureModel,
          tokens: 100,
          text: JSON.stringify({
            documents: [
              {
                title: "云帆 2.3 供应商选型",
                topic: "云帆 2.3 企业版上线",
                group: "产品研发",
                role: "matter",
                sections: [
                  {
                    heading: "候选方案",
                    markdown: "- 星海云 19.6 万\n- 极光智联 16.2 万",
                    kind: "open",
                    originIds: [input.origins[0]!.id],
                    quote: "星海云 19.6 万，极光智联 16.2 万，需拍板。",
                  },
                ],
              },
            ],
            ignoredOrigins: [],
          }),
        };
      }
      const s2Input = JSON.parse(req.input) as {
        documents: Array<{ paragraphs: Array<{ id: string }> }>;
        existingMatters?: Array<Record<string, unknown>>;
      };
      seenSystemPrompt = req.system;
      seenExistingMatters = s2Input.existingMatters ?? [];
      const pid = s2Input.documents[0]!.paragraphs[0]!.id;
      if (phase === 1) {
        return {
          reported: fixtureModel,
          tokens: 150,
          text: JSON.stringify({
            matters: [
              {
                title: "云帆 2.3 企业版上线：供应商选型",
                topic: "云帆 2.3 企业版上线",
                group: "产品研发",
                period: "2026-12",
                status: "active",
                participants: [],
                paragraphIds: [pid],
                brief: "需在星海云与极光智联之间拍板。",
                conclusion: "先拍板供应商。",
                unknowns: [],
                privacyRisk: "",
                links: [],
                insights: [],
                proposals: [
                  {
                    kind: "decision",
                    title: "拍板 OCR 供应商",
                    why: "影响 12-22 上线",
                    due: "2026-12-18",
                    priority: "critical",
                    paragraphIds: [pid],
                    privacyRisk: "",
                    options: [
                      { text: "星海云续签（压至 17.5 万）", impact: "零迁移" },
                      { text: "切换极光智联（16.2 万）", impact: "2 人日迁移" },
                    ],
                  },
                ],
              },
            ],
          }),
        };
      }
      // Phase 2: Model renames topic/title AND drops group, but explicitly anchors via matterId: "M1"
      return {
        reported: fixtureModel,
        tokens: 140,
        text: JSON.stringify({
          matters: [
            {
              matterId: String(seenExistingMatters[0]!.matterId),
              title: "云帆 2.3 上线收尾（已拍板星海云）",
              topic: "云帆 2.3 封板收尾",
              group: "",
              period: "2026-12",
              status: "active",
              participants: [],
              paragraphIds: [pid],
              brief: "已拍板星海云续签，接下来跟进商务压价与合同签署。",
              conclusion: "推动星海云商务压价落地。",
              unknowns: [],
              privacyRisk: "",
              links: [],
              insights: [],
              proposals: [],
            },
          ],
        }),
      };
    },
  };

  assert.equal((await h.run(service)).status, "completed");
  const initialMatter = h.docs.list()[0]!;
  const decisionProp = initialMatter.proposals[0]!;
  assert.equal(decisionProp.kind, "decision");

  // User makes decision choice 0
  h.docs.change("decide", {
    ...task(initialMatter.id, initialMatter.revision),
    proposal: decisionProp.id,
    choice: 0,
  });

  phase = 2;
  h.advance(10_000);
  assert.equal((await h.run(service)).status, "completed");

  assert.equal(seenExistingMatters[0]?.matterId, "M1");
  assert.deepEqual(seenExistingMatters[0]?.decisions, ["星海云续签（压至 17.5 万）"]);
  assert.equal(
    "openProposalTitles" in (seenExistingMatters[0] ?? {}),
    false,
    "existingMatters must not expose openProposalTitles so S2 never omits active proposals as 'already open'"
  );
  assert.ok(
    seenSystemPrompt.includes("actionUpdates"),
    "S2 prompt must describe anchored actionUpdates stabilization protocol"
  );

  const afterMatters = h.docs.list().filter((m) => m.status === "current");
  assert.equal(afterMatters.length, 1, "Must continue the exact same matter instead of splitting");
  assert.equal(afterMatters[0]!.id, initialMatter.id, "Matter ID must be preserved via M1 anchoring");
  assert.equal(afterMatters[0]!.title, "云帆 2.3 上线收尾（已拍板星海云）");
  assert.deepEqual(afterMatters[0]!.decisions, ["星海云续签（压至 17.5 万）"]);
});

test("3. S1 ignoredOrigins cleans up stale model-only paragraphs while preserving user handwritten edits verbatim", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(
    workspace,
    original("# 纯噪音样本\nabcdefghijklmnopqrstuvwxyz", "noise.md"),
    original("# 临时草稿\n测试占位符内容。", "draft.md")
  );

  let mode: "keep" | "ignore" = "keep";
  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        const input = JSON.parse(req.input) as { origins: Array<{ id: string; file: string }> };
        if (mode === "keep") {
          return {
            reported: fixtureModel,
            tokens: 120,
            text: JSON.stringify({
              documents: input.origins.map((o) => ({
                title: o.file.includes("noise") ? "纯噪音样本" : "临时草稿",
                topic: o.file.includes("noise") ? "纯噪音样本" : "临时草稿",
                group: "",
                role: "case",
                sections: [
                  {
                    heading: "内容",
                    markdown: "初始归纳内容",
                    kind: "fact",
                    originIds: [o.id],
                    quote: "",
                  },
                ],
              })),
              ignoredOrigins: [],
            }),
          };
        }
        return {
          reported: fixtureModel,
          tokens: 80,
          text: JSON.stringify({
            documents: [],
            ignoredOrigins: input.origins.map((o) => ({ originId: o.id, reason: "纯测试噪声" })),
          }),
        };
      }
      return { reported: fixtureModel, tokens: 60, text: JSON.stringify({ matters: [] }) };
    },
  };

  assert.equal((await h.run(service)).status, "completed");
  assert.equal(h.docs.library().filter((d) => d.status === "current").length, 2);

  // User adds a handwritten note to 临时草稿
  const draftDoc = h.docs.library().find((d) => d.topic === "临时草稿")!;
  const handNote = "【本人手记】此条备忘即使原件被忽略也必须保留。";
  h.docs.change("edit", {
    ...task(draftDoc.id, draftDoc.revision),
    title: draftDoc.title,
    body: `${draftDoc.body}\n\n${handNote}`,
  });

  // Both files update slightly -> S1 marks both as ignoredOrigins
  mode = "ignore";
  h.advance(60_000);
  h.set(
    workspace,
    original("# 纯噪音样本\nabcdefghijklmnopqrstuvwxyz2", "noise.md"),
    original("# 临时草稿\n测试占位符内容 v2。", "draft.md")
  );
  assert.equal((await h.run(service)).status, "completed");

  const currentLib = h.docs.library().filter((d) => d.status === "current");
  assert.equal(
    currentLib.some((d) => d.topic === "纯噪音样本"),
    false,
    "Pure model doc whose origin became ignoredOrigins must be archived"
  );
  const keptDraft = currentLib.find((d) => d.topic === "临时草稿")!;
  assert.ok(keptDraft, "Doc with human paragraph must stay current");
  assert.equal(keptDraft.paragraphs.length, 1);
  assert.equal(keptDraft.paragraphs[0]!.human, true);
  assert.equal(keptDraft.paragraphs[0]!.text, handNote);
});

test("4. separateCompactTables enables GFM table rendering immediately after bullets inside compact sections while sparing code fences", () => {
  const compactSection = [
    "## 外部 OCR 与短信服务供应商选型",
    "- **约束与时限**：年度预算不超过 **18 万元/年**",
    "| 候选方 | 年框报价 | SLA 承诺 |",
    "| :--- | :--- | :--- |",
    "| 星海云 | 19.6 万元 | 99.95% |",
    "| 极光智联 | 16.2 万元 | 99.95% |",
    "- **待推进**：向极光智联索要峰值阶梯计费说明",
  ].join("\n");

  const prepared = separateCompactTables(compactSection);
  assert.match(prepared, /18 万元\/年\*\*\n\n\| 候选方/);
  assert.match(prepared, /99\.95% \|\n\n- \*\*待推进/);

  const html = renderToStaticMarkup(
    createElement(MarkdownBlocks, { content: compactSection, passive: true })
  );
  assert.match(html, /<table\b/, "Compact list + table section must render as a real HTML <table>");
  assert.match(html, /<th[^>]*>候选方<\/th>/);
  assert.match(html, /<td[^>]*>星海云<\/td>/);
  assert.match(html, /<li[^>]*>.*<strong>待推进<\/strong>/);

  // Pipes inside fenced code blocks must never be altered
  const fenced = "```text\n- note\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```";
  assert.equal(separateCompactTables(fenced), fenced);
});

test("5. Large-scale S1 full directory index (>30 docs) and S2 multi-cluster partitioning avoid truncation cliff", async (t) => {
  // Part A: S1 directory index handles 45 existing docs (well beyond old 30-doc limit)
  const existingDocs: ExistingDocDigest[] = Array.from({ length: 45 }, (_, i) => ({
    docId: `doc:${String(i).padStart(32, "0")}`,
    title: i === 42 ? "云帆供应商档案" : `历史项目档案 ${i + 1}`,
    topic: i === 42 ? "云帆供应商" : `历史主题 ${i + 1}`,
    group: "运营组",
    role: "matter",
    paragraphs: [{ id: `p-${i}`, text: `历史内容 ${i + 1}`, human: false }],
  }));
  const mockBatch: SynthesisBatch = {
    source: workspace.source,
    domain: "work",
    items: [
      {
        origin: {
          ...original("# 云帆供应商更新\n极光智联新报价 16.2 万", "vendor.md"),
          ...workspace,
          collected: noon,
          id: "orig-1",
        },
        blockIds: ["b-1"],
        sliceStart: 0,
        sliceEnd: 30,
        text: "# 云帆供应商更新\n极光智联新报价 16.2 万",
      },
    ],
  };

  const split = selectExistingDocsForBatch(existingDocs, mockBatch, 16, 300);
  assert.equal(split.detailed.length, 16);
  assert.equal(split.directory.length, 29);
  assert.ok(
    split.detailed.some((d) => d.title === "云帆供应商档案"),
    "Relevance ranking must pull matching doc #43 into detailed existingDocuments"
  );

  const builtS1 = buildSynthesisRequest(mockBatch, existingDocs, noon);
  assert.equal(builtS1.docMap.size, 45, "All 45 docs must remain addressable in docMap");
  const s1Payload = JSON.parse(builtS1.request.input) as {
    existingDocuments: unknown[];
    documentDirectory: unknown[];
  };
  assert.equal(s1Payload.existingDocuments.length, 16);
  assert.equal(s1Payload.documentDirectory.length, 29);

  // Part B: S2 multi-cluster partitioning
  const makeLibDoc = (i: number, domain: "work" | "personal"): LibraryDocument =>
    ({
      id: `doc:${String(i).padStart(32, "a")}`,
      title: `文档 ${i}`,
      topic: `主题 ${i}`,
      group: domain === "work" ? `组${i % 3}` : "",
      domain,
      role: "matter",
      status: "current",
      revision: 1,
      body: "业务内容要点。".repeat(80),
      createdAt: noon,
      paragraphs: [],
      evidence: [],
      contextIds: [],
      matterIds: [],
    }) as unknown as LibraryDocument;

  const smallSet = [makeLibDoc(1, "work"), makeLibDoc(2, "personal")];
  assert.equal(partitionReasoningClusters(smallSet).length, 1, "Small libraries stay in 1 single S2 call");

  const largeSet = [
    ...Array.from({ length: 22 }, (_, i) => makeLibDoc(i, "work")),
    ...Array.from({ length: 4 }, (_, i) => makeLibDoc(100 + i, "personal")),
  ];
  const clusters = partitionReasoningClusters(largeSet);
  assert.ok(clusters.length >= 2, `Expected multi-cluster split for 26 docs, got ${clusters.length}`);
  assert.equal(
    clusters.reduce((sum, c) => sum + c.length, 0),
    largeSet.length,
    "Every document must appear in exactly one cluster"
  );
  for (const cluster of clusters) {
    const domains = new Set(cluster.map((d) => d.domain));
    assert.equal(domains.size, 1, "Each large-scale cluster must stay within a single domain");
  }

  // Part C: End-to-end multi-cluster S2 execution in Pipeline when > 20 library docs exist
  const h = setUp(t, [workspace]);
  h.set(
    workspace,
    ...Array.from({ length: 22 }, (_, i) =>
      original(`# 项目${i + 1}\n第 ${i + 1} 项任务需要跟进。`, `p${String(i + 1).padStart(2, "0")}.md`)
    )
  );
  let s2Calls = 0;
  const multiService: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        const input = JSON.parse(req.input) as { origins: Array<{ id: string; title: string }> };
        return {
          reported: fixtureModel,
          tokens: 300,
          text: JSON.stringify({
            documents: input.origins.map((o) => ({
              title: o.title,
              topic: o.title,
              group: "",
              role: "matter",
              sections: [
                {
                  heading: "要点",
                  markdown: `- ${o.title} 跟进事项`,
                  kind: "fact",
                  originIds: [o.id],
                  quote: "",
                },
              ],
            })),
            ignoredOrigins: [],
          }),
        };
      }
      s2Calls += 1;
      const s2Input = JSON.parse(req.input) as {
        documents: Array<{ title: string; topic: string; paragraphs: Array<{ id: string }> }>;
      };
      return {
        reported: fixtureModel,
        tokens: 200,
        text: JSON.stringify({
          matters: s2Input.documents.slice(0, 2).map((d) => ({
            title: d.title,
            topic: d.topic,
            group: "",
            period: "2026-12",
            status: "active",
            participants: [],
            paragraphIds: d.paragraphs.map((p) => p.id),
            brief: `${d.title} 推进中。`,
            conclusion: `${d.title} 正常跟进。`,
            unknowns: [],
            privacyRisk: "",
            links: [],
            insights: [],
            proposals: [],
          })),
        }),
      };
    },
  };

  const run1 = await h.run(multiService);
  assert.equal(run1.status, "completed", JSON.stringify(run1.issues));
  assert.ok(s2Calls >= 2, `Expected multi-cluster S2 (>=2 calls for 22 docs), got ${s2Calls}`);
  const matterCount = h.docs.list().filter((m) => m.status === "current").length;
  assert.ok(matterCount >= 4, `Expected matters aggregated across all clusters, got ${matterCount}`);

  // Replay immediately hits native_s2 scope cache (0 additional S2 calls!)
  const callsAfterRun1 = s2Calls;
  h.advance(10_000);
  const run2 = await h.run(multiService);
  assert.equal(run2.status, "completed", JSON.stringify(run2.issues));
  assert.equal(
    s2Calls,
    callsAfterRun1,
    "Multi-cluster scope cache must prevent duplicate S2 calls on replay"
  );
});

test("6. Live running progress exposes in-flight activeCalls and human-friendly stage + elapsed text", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original("# 进度提示测试\n用于验证实时调用进度提示。", "progress.md"));

  const seenProgress: CoreProgress[] = [];
  const service: Services = {
    ...h.service,
    progress(p) {
      seenProgress.push(structuredClone(p));
      h.service.progress(p);
    },
    async infer(req, signal) {
      signal.throwIfAborted();
      // At this moment, Pipeline must already have published an activeCalls entry for this stage.
      const latest = seenProgress.at(-1);
      assert.ok(latest?.activeCalls?.length === 1, `Expected 1 activeCall during ${req.stage}`);
      assert.equal(latest.activeCalls[0]!.stage, req.stage);
      assert.equal(latest.activeCalls[0]!.model, fixtureModel);
      if (req.stage === "S1") {
        const input = JSON.parse(req.input) as { origins: Array<{ id: string }> };
        return {
          reported: fixtureModel,
          tokens: 100,
          text: JSON.stringify({
            documents: [
              {
                title: "进度提示测试",
                topic: "进度提示测试",
                group: "",
                role: "matter",
                sections: [
                  {
                    heading: "背景",
                    markdown: "- 用于验证实时调用进度提示。",
                    kind: "fact",
                    originIds: [input.origins[0]!.id],
                    quote: "用于验证实时调用进度提示。",
                  },
                ],
              },
            ],
            ignoredOrigins: [],
          }),
        };
      }
      const s2Input = JSON.parse(req.input) as { documents: Array<{ paragraphs: Array<{ id: string }> }> };
      return {
        reported: fixtureModel,
        tokens: 100,
        text: JSON.stringify({
          matters: [
            {
              title: "进度提示验证",
              topic: "进度提示测试",
              group: "",
              period: "2026-12",
              status: "active",
              participants: [],
              paragraphIds: [s2Input.documents[0]!.paragraphs[0]!.id],
              brief: "验证实时进度。",
              conclusion: "进度正常。",
              unknowns: [],
              privacyRisk: "",
              links: [],
              insights: [],
              proposals: [],
            },
          ],
        }),
      };
    },
  };

  const res = await h.run(service);
  assert.equal(res.status, "completed", JSON.stringify(res.issues));
  assert.equal(res.activeCalls, undefined, "Completed progress must clear activeCalls");

  const runningS2 = seenProgress.find(
    (p) => p.status === "running" && p.stage === "S2" && p.activeCalls?.length
  );
  assert.ok(runningS2, "Expected a running S2 progress snapshot with activeCalls");
  const baseMs = Date.parse(runningS2.activeCalls![0]!.startedAt);
  const at24s = progressText(runningS2, baseMs + 24_000);
  assert.ok(at24s.includes("推演事项与待办"), at24s);
  assert.ok(at24s.includes(`正在调用 ${fixtureModel}`), at24s);
  assert.ok(at24s.includes("已等待 24 秒"), at24s);
  assert.ok(!at24s.includes("0 次模型调用"), at24s);

  const at75s = progressText(runningS2, baseMs + 75_000);
  assert.ok(at75s.includes("已等待 1 分 15 秒"), at75s);

  const runningS0: CoreProgress = {
    runId: "r-s0",
    stage: "S0",
    status: "running",
    startedAt: new Date(baseMs).toISOString(),
    issues: [],
    calls: [],
  };
  assert.equal(progressText(runningS0, baseMs + 500), "正在核对来源…");
});

test("7. Repeated no-op refreshes beyond 10 generations do not evict native_s2 scope cache", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original("# 缓存稳定性\n用于验证连续多次无变化刷新不误删 S2 缓存。", "cache.md"));

  let s2Calls = 0;
  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        const input = JSON.parse(req.input) as { origins: Array<{ id: string }> };
        return {
          reported: fixtureModel,
          tokens: 100,
          text: JSON.stringify({
            documents: [
              {
                title: "缓存稳定性",
                topic: "缓存稳定性",
                group: "",
                role: "matter",
                sections: [
                  {
                    heading: "说明",
                    markdown: "- 无文件变更时应保持缓存命中。",
                    kind: "fact",
                    originIds: [input.origins[0]!.id],
                    quote: "用于验证连续多次无变化刷新不误删 S2 缓存。",
                  },
                ],
              },
            ],
            ignoredOrigins: [],
          }),
        };
      }
      s2Calls += 1;
      const s2Input = JSON.parse(req.input) as { documents: Array<{ paragraphs: Array<{ id: string }> }> };
      return {
        reported: fixtureModel,
        tokens: 100,
        text: JSON.stringify({
          matters: [
            {
              title: "缓存稳定性检查",
              topic: "缓存稳定性",
              group: "",
              period: "2026-12",
              status: "active",
              participants: [],
              paragraphIds: [s2Input.documents[0]!.paragraphs[0]!.id],
              brief: "验证缓存不被 trim 误删。",
              conclusion: "缓存稳定。",
              unknowns: [],
              privacyRisk: "",
              links: [],
              insights: [],
              proposals: [],
            },
          ],
        }),
      };
    },
  };

  assert.equal((await h.run(service)).status, "completed");
  assert.equal(s2Calls, 1);

  for (let i = 0; i < 12; i += 1) {
    h.advance(5_000);
    const noop = await h.run(service);
    assert.equal(noop.status, "completed");
    assert.equal(noop.calls.length, 0, `No-op refresh #${i + 1} should not re-call model`);
  }
  assert.equal(s2Calls, 1, "12 consecutive no-op refreshes must never evict native_s2 cache");
});
