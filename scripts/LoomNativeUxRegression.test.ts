import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Services } from "../packages/context-loom/src/core/Contracts.js";
import {
  forgetInTransaction,
  resetClearWatermark,
  sourceImpact,
} from "../packages/context-loom/src/core/Forget.js";
import { activeOwnerPreferences, changeMemory } from "../packages/context-loom/src/core/Memory.js";
import { SYNTHESIS_SCHEMA_VERSION } from "../packages/context-loom/src/core/NativeSynthesis.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import type { CoreState } from "../packages/shared/src/LoomCoreTypes.js";
import { isSensitiveMatter } from "../packages/ui/src/components/CoreOverview.js";
import { buildLoomCatalog } from "../packages/ui/src/components/LoomCatalog.js";
import { MatterDetail } from "../packages/ui/src/components/LoomCatalogViews.js";
import { projectLoomStars } from "../packages/ui/src/components/LoomStarProjection.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { original, workspace } from "./fixtures/CoreSamples.js";

test("1. Ordinary project risks do not trigger privacy masking, internal D1:P1 IDs are stripped, and task evidenceVersionIds are deduplicated", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(
    workspace,
    original("# 项目概览\n预算待确认，需在周五前完成核对。\n次要备注：周五前同步排期。", "overview.md"),
    original("# 隐私备案\n客户身份证与合同底价仅供内部核对，禁止外传。", "secret.md")
  );

  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        const input = JSON.parse(req.input) as {
          origins: Array<{ id: string; file: string }>;
        };
        const o1 = input.origins.find((o) => o.file.includes("overview.md"))!;
        const o2 = input.origins.find((o) => o.file.includes("secret.md"))!;
        return {
          reported: fixtureModel,
          tokens: 180,
          text: JSON.stringify({
            documents: [
              {
                title: "城市花园计划",
                topic: "城市花园计划",
                group: "规划组",
                role: "matter",
                paragraphs: [
                  {
                    text: "预算假设尚未敲定，需在周五前完成核对。",
                    kind: "request",
                    originIds: [o1.id],
                    quote: "预算待确认，需在周五前完成核对。",
                    subject: "陈澈",
                    attribute: "预算核对",
                    value: "周五前完成核对",
                    effective: "2026-12-18",
                  },
                  {
                    text: "项目排期同样需要在周五前同步。",
                    kind: "fact",
                    originIds: [o1.id],
                    quote: "次要备注：周五前同步排期。",
                    subject: "城市花园计划",
                    attribute: "排期",
                    value: "周五前同步",
                    effective: "",
                  },
                ],
              },
              {
                title: "客户隐私备案",
                topic: "客户隐私备案",
                group: "法务组",
                role: "matter",
                paragraphs: [
                  {
                    text: "包含客户身份证与底价条款，严禁外传。",
                    kind: "fact",
                    originIds: [o2.id],
                    quote: "客户身份证与合同底价仅供内部核对，禁止外传。",
                    subject: "底价条款",
                    attribute: "保密等级",
                    value: "禁止外传",
                    effective: "",
                  },
                ],
              },
            ],
            hints: [],
            ignoredOrigins: [],
          }),
        };
      }
      const s2Input = JSON.parse(req.input) as {
        documents: Array<{ id: string; title: string; paragraphs: Array<{ id: string }> }>;
      };
      const gardenDoc = s2Input.documents.find((d) => d.title === "城市花园计划")!;
      const secretDoc = s2Input.documents.find((d) => d.title === "客户隐私备案")!;
      const gardenP1 = gardenDoc.paragraphs[0]!.id;
      const gardenP2 = gardenDoc.paragraphs[1]!.id;
      const secretP = secretDoc.paragraphs[0]!.id;
      return {
        reported: fixtureModel,
        tokens: 240,
        text: JSON.stringify({
          matters: [
            {
              title: "城市花园计划",
              topic: "城市花园计划",
              group: "规划组",
              period: "2026",
              status: "active",
              participants: [],
              paragraphIds: [gardenP1, gardenP2],
              summary: `依据 ${gardenP1}，项目需尽快敲定预算。`,
              conclusion: "预算尚待确认，存在进度延误风险。",
              unknowns: [`${gardenP1} 未写明最终预算上限`],
              privacyRisk: "",
              links: [],
              insights: [
                {
                  kind: "risk",
                  note: `${gardenP1} 预算未敲定可能影响下阶段排期`,
                  paragraphIds: [gardenP1],
                },
              ],
              proposals: [
                {
                  kind: "todo",
                  title: "核对城市花园预算假设",
                  why: `根据 ${gardenP1} 和 ${gardenP2}，需在周五前完成核对`,
                  priority: "high",
                  due: "2026-12-18",
                  paragraphIds: [gardenP1, gardenP2],
                  target: "",
                  privacyRisk: "",
                  options: [],
                  body: "",
                },
              ],
            },
            {
              title: "客户隐私备案",
              topic: "客户隐私备案",
              group: "法务组",
              period: "2026",
              status: "active",
              participants: [],
              paragraphIds: [secretP],
              summary: "涉及客户敏感身份信息与底价。",
              conclusion: "仅限内部核对。",
              unknowns: [],
              privacyRisk: "含客户身份证与商业底价，外发前请严格脱敏",
              links: [],
              insights: [],
              proposals: [
                {
                  kind: "todo",
                  title: "内部复核底价条款",
                  why: "需内部复核",
                  priority: "normal",
                  due: "",
                  paragraphIds: [secretP],
                  target: "",
                  privacyRisk: "含商业底价，切勿外传",
                  options: [],
                  body: "",
                },
              ],
            },
          ],
        }),
      };
    },
  };

  const run = await h.run(service);
  assert.equal(run.status, "completed", JSON.stringify(run.issues));
  const matters = h.docs.list();
  const library = h.docs.library();
  const trackedMatters = h.docs.tracked();
  const tasks = listTasks(h.journal, matters);
  const garden = matters.find((m) => m.topic === "城市花园计划")!;
  const secret = matters.find((m) => m.topic === "客户隐私备案")!;

  assert.equal(isSensitiveMatter(garden), false);
  assert.equal(garden.risk, "");
  assert.ok(!garden.body.includes("D1:P1"), `Raw prompt ID leaked in body: ${garden.body}`);
  assert.ok(garden.body.includes("「城市花园计划」"), "Prompt ID should be replaced with doc title");
  assert.ok(!garden.proposals[0]!.why.includes("D1:P1"), "Raw prompt ID leaked in proposal.why");
  assert.ok(garden.proposals[0]!.why.includes("「城市花园计划」"));

  assert.equal(isSensitiveMatter(secret), true);

  const coreState = {
    options: {
      enabled: true,
      revision: h.db.auth.revision,
      selection: h.db.auth.selection,
      sources: [
        {
          source: workspace.source,
          label: workspace.label,
          category: workspace.category,
          domain: workspace.domain,
          paused: false,
          localOnly: false,
        },
      ],
    },
    coverage: h.journal.coverage(),
    documents: matters,
    library,
    matters: trackedMatters,
    actions: tasks,
  } as unknown as CoreState;

  const catalog = buildLoomCatalog(coreState);
  assert.equal(catalog.privateContext(garden), false, "Ordinary project risk must not mask matter");
  assert.equal(catalog.privateContext(secret), true, "Explicit privacyRisk must mask matter");

  const stars = projectLoomStars(catalog, null, true);
  const gardenTaskNode = stars.nodes.find((n) => n.kind === "task" && n.label === "核对城市花园预算假设");
  const secretTaskNode = stars.nodes.find((n) => n.kind === "task" && n.label === "敏感待办");
  assert.ok(gardenTaskNode, "Non-sensitive project todo must display its real title on the Star Map");
  assert.equal(gardenTaskNode.masked, false);
  assert.ok(secretTaskNode, "Privacy-risk todo must still be masked as 敏感待办 on the Star Map");
  assert.equal(secretTaskNode.masked, true);

  const gardenTask = tasks.find((tk) => tk.title === "核对城市花园预算假设")!;
  assert.equal(
    gardenTask.evidenceVersionIds.length,
    new Set(gardenTask.evidenceVersionIds).size,
    "evidenceVersionIds must not contain duplicates"
  );
  assert.equal(gardenTask.evidenceVersionIds.length, 1);
});

test("2. Clearing a source discloses clearedSkipped watermark and resetClearWatermark explicitly lifts it", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(
    workspace,
    original("# 计划文档\n第一份测试文件。", "doc1.md"),
    original("# 检查清单\n第二份测试文件。", "doc2.md")
  );
  const noopService: Services = {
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
                title: "测试项目",
                topic: "测试项目",
                group: "",
                role: "matter",
                paragraphs: [
                  {
                    text: "包含两份测试文件。",
                    kind: "fact",
                    originIds: input.origins.map((o) => o.id),
                    quote: "第一份测试文件。",
                    subject: "计划文档",
                    attribute: "内容",
                    value: "第一份测试文件",
                    effective: "",
                  },
                ],
              },
            ],
            hints: [],
            ignoredOrigins: [],
          }),
        };
      }
      return { reported: fixtureModel, tokens: 60, text: JSON.stringify({ matters: [] }) };
    },
  };

  const r1 = await h.run(noopService);
  assert.equal(r1.status, "completed", JSON.stringify(r1.issues));
  const covBefore = h.journal.coverage().find((c) => c.source === workspace.source)!;
  assert.equal(covBefore.received, 2);
  assert.equal(covBefore.clearedAt, undefined);

  h.advance(60_000);
  const impact = sourceImpact(h.db, [workspace.source], h.db.auth.revision);
  h.db.tx(() => {
    forgetInTransaction(h.db, [workspace], impact, h.journal.now());
  });

  h.advance(10_000);
  const r2 = await h.run(noopService);
  assert.equal(r2.status, "completed", JSON.stringify(r2.issues));
  const covAfterClear = h.journal.coverage().find((c) => c.source === workspace.source)!;
  assert.equal(covAfterClear.received, 0);
  assert.ok(covAfterClear.clearedAt, "clearedAt must be disclosed on SourceCoverage");
  assert.equal(covAfterClear.clearedSkipped, 2, "clearedSkipped must report skipped pre-clear originals");

  resetClearWatermark(h.db, workspace.source, h.db.auth.revision);

  h.advance(10_000);
  const r3 = await h.run(noopService);
  assert.equal(r3.status, "completed", JSON.stringify(r3.issues));
  const covAfterReset = h.journal.coverage().find((c) => c.source === workspace.source)!;
  assert.equal(covAfterReset.received, 2);
  assert.equal(covAfterReset.clearedAt, undefined);
  assert.equal(covAfterReset.clearedSkipped, undefined);
});

test("3. Owner preferences saved via changeMemory flow natively into S2 ownerPreferences and invalidate cache", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original("# 周报事项\n每周五提交团队进展。", "weekly.md"));

  const seenS2Inputs: Array<Record<string, unknown>> = [];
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
                title: "团队周报",
                topic: "团队周报",
                group: "研发组",
                role: "matter",
                paragraphs: [
                  {
                    text: "每周五需提交团队进展周报。",
                    kind: "request",
                    originIds: [input.origins[0]!.id],
                    quote: "每周五提交团队进展。",
                    subject: "陈澈",
                    attribute: "周报",
                    value: "每周五提交团队进展",
                    effective: "",
                  },
                ],
              },
            ],
            hints: [],
            ignoredOrigins: [],
          }),
        };
      }
      const s2Input = JSON.parse(req.input) as {
        documents: Array<{ paragraphs: Array<{ id: string }> }>;
        ownerPreferences?: string[];
      };
      seenS2Inputs.push(s2Input);
      const pid = s2Input.documents[0]!.paragraphs[0]!.id;
      return {
        reported: fixtureModel,
        tokens: 120,
        text: JSON.stringify({
          matters: [
            {
              title: "团队周报",
              topic: "团队周报",
              group: "研发组",
              period: "2026-12",
              status: "active",
              participants: [],
              paragraphIds: [pid],
              summary: "每周五提交团队进展。",
              conclusion: "常规周报安排。",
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

  const run1 = await h.run(service);
  assert.equal(run1.status, "completed", JSON.stringify(run1.issues));
  assert.equal(seenS2Inputs.length, 1);
  assert.equal(seenS2Inputs[0]!.ownerPreferences, undefined);

  const matter = h.docs.list()[0]!;
  changeMemory(h.journal, {
    ...task(matter.id, matter.revision),
    kind: "preference",
    text: "周报总结请先写结论，再分点列风险",
  });
  const prefs = activeOwnerPreferences(h.db, h.journal.now());
  assert.equal(prefs.length, 1);
  assert.match(prefs[0]!, /\[偏好\] 周报总结请先写结论，再分点列风险/);

  h.advance(10_000);
  const run2 = await h.run(service);
  assert.equal(run2.status, "completed", JSON.stringify(run2.issues));
  assert.equal(seenS2Inputs.length, 2, "Adding a user preference must invalidate S2 cache");
  assert.deepEqual(seenS2Inputs[1]!.ownerPreferences, ["[偏好] 周报总结请先写结论，再分点列风险"]);
});

test("4. S1 Markdown sections, S2 concise brief & todo checklist notes, and MatterDetail Markdown/insights rendering work end-to-end", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(
    workspace,
    original("# 云帆 2.3 上线周会\n12-22 灰度上线，12-18 封板。需陈澈确认合规脱敏规则。", "01 周会纪要.md"),
    original(
      "# 供应商对比\n年预算上限 18 万。星海云 19.6 万，极光智联 16.2 万，需确认峰值阶梯价。",
      "02 供应商对比.md"
    )
  );

  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        const input = JSON.parse(req.input) as { origins: Array<{ id: string; file: string }> };
        const o1 = input.origins.find((o) => o.file.includes("周会"))!;
        const o2 = input.origins.find((o) => o.file.includes("供应商"))!;
        return {
          reported: fixtureModel,
          tokens: 220,
          text: JSON.stringify({
            documents: [
              {
                title: "云帆 2.3 企业版上线",
                topic: "云帆 2.3 上线",
                group: "产品研发",
                role: "matter",
                sections: [
                  {
                    heading: "节奏与关键节点",
                    markdown: "- **12-18**：代码封板并确认脱敏规则\n\n- **12-22**：灰度切流上线",
                    kind: "fact",
                    originIds: [o1.id],
                    quote: "12-22 灰度上线，12-18 封板",
                  },
                  {
                    heading: "供应商报价对比",
                    markdown:
                      "| 供应商 | 报价 | 关注点 |\n| --- | --- | --- |\n| 星海云 | 19.6万 | 超预算 |\n| 极光智联 | 16.2万 | 峰值阶梯价待书面确认 |",
                    kind: "open",
                    originIds: [o2.id],
                    quote: "年预算上限 18 万",
                  },
                ],
              },
            ],
            matters: [],
            ignoredOrigins: [],
          }),
        };
      }
      const s2Input = JSON.parse(req.input) as {
        documents: Array<{ paragraphs: Array<{ id: string }> }>;
      };
      const [p1, p2] = s2Input.documents[0]!.paragraphs.map((p) => p.id);
      return {
        reported: fixtureModel,
        tokens: 240,
        text: JSON.stringify({
          matters: [
            {
              title: "云帆 2.3 上线与供应商定型",
              topic: "云帆 2.3 上线",
              group: "产品研发",
              period: "2026-12",
              status: "active",
              participants: ["陈澈"],
              paragraphIds: [p1!, p2!],
              brief:
                "距 12-18 封板仅剩 2 天：\n- **合规脱敏规则**待本人拍板\n- **供应商选型**卡在预算与峰值阶梯口径",
              conclusion: "本周内需同步完成合规脱敏拍板与供应商锁价，保障 12-22 灰度窗口。",
              unknowns: ["极光智联峰值 QPS 阶梯加价口径尚未书面确认"],
              privacyRisk: "",
              links: [],
              insights: [
                {
                  kind: "risk",
                  note: "若 12-18 封板前未锁死供应商与脱敏规则，将直接挤占 12-22 灰度窗口。",
                  paragraphIds: [p1!, p2!],
                },
              ],
              proposals: [
                {
                  kind: "todo",
                  title: "确认脱敏规则并敲定供应商",
                  why: "两项均卡在 12-18 封板前，否则影响 12-22 灰度上线。",
                  due: "2026-12-18",
                  priority: "high",
                  paragraphIds: [p1!, p2!],
                  privacyRisk: "",
                  notes: "- 确认操作日志邮箱脱敏位数并同步后端\n- 确认极光智联峰值阶梯价并走采购审批",
                },
              ],
            },
          ],
        }),
      };
    },
  };

  const run = await h.run(service);
  assert.equal(run.status, "completed", JSON.stringify(run.issues));

  const lib = h.docs.library();
  assert.equal(lib.length, 1);
  assert.equal(lib[0]!.paragraphs.length, 2);
  // Section formatting guarantees heading prefix + NO internal \n\n (preserves ParagraphEdits 3-way merge!)
  assert.ok(lib[0]!.paragraphs[0]!.text.startsWith("## 节奏与关键节点\n"));
  assert.equal(lib[0]!.paragraphs[0]!.text.includes("\n\n"), false);
  assert.ok(lib[0]!.paragraphs[1]!.text.includes("| 星海云 | 19.6万 |"));

  // Todo preserves concise Markdown execution notes while keeping state='pending' (pure AI reminder)
  const matters = h.docs.list();
  const proposal = matters[0]!.proposals[0]!;
  assert.equal(proposal.kind, "todo");
  assert.equal(proposal.state, "pending");
  assert.match(proposal.body, /确认操作日志邮箱脱敏位数/);

  // MatterDetail renders Markdown brief, core judgment, insights, AND grouped 待核实 list!
  const coreState = {
    options: {
      enabled: true,
      revision: h.db.auth.revision,
      selection: h.db.auth.selection,
      sources: [
        {
          source: workspace.source,
          label: workspace.label,
          category: workspace.category,
          domain: workspace.domain,
          paused: false,
          localOnly: false,
        },
      ],
    },
    coverage: h.journal.coverage(),
    documents: matters,
    library: lib,
    matters: h.docs.tracked(),
    actions: listTasks(h.journal, matters),
  } as unknown as CoreState;
  const catalog = buildLoomCatalog(coreState);
  const tracked = h.docs.tracked()[0]!;
  const html = renderToStaticMarkup(createElement(MatterDetail, { catalog, matter: tracked, open() {} }));
  assert.match(html, /核心判断/);
  assert.match(html, /<strong>合规脱敏规则<\/strong>/);
  assert.match(html, /<b>风险<\/b>/);
  assert.match(html, /挤占 12-22 灰度窗口/);
  assert.match(html, /<h3>待核实<\/h3>.*<li>极光智联峰值 QPS 阶梯加价口径尚未书面确认<\/li>/s);
});

test("5. Upgrading SYNTHESIS_SCHEMA_VERSION automatically refreshes legacy native-s1-v1 blocks once while preserving human edits", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original("# 项目概览\n核心里程碑为 12-31 交付。", "overview.md"));

  let s1Calls = 0;
  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        s1Calls += 1;
        const input = JSON.parse(req.input) as { origins: Array<{ id: string }> };
        return {
          reported: fixtureModel,
          tokens: 100,
          text: JSON.stringify({
            documents: [
              {
                title: "项目概览",
                topic: "项目概览",
                group: "",
                role: "matter",
                sections: [
                  {
                    heading: "里程碑",
                    markdown: `- 第 ${s1Calls} 次整理：12-31 交付`,
                    kind: "fact",
                    originIds: [input.origins[0]!.id],
                    quote: "核心里程碑为 12-31 交付。",
                  },
                ],
              },
            ],
            matters: [],
            ignoredOrigins: [],
          }),
        };
      }
      return { reported: fixtureModel, tokens: 60, text: JSON.stringify({ matters: [] }) };
    },
  };

  assert.equal((await h.run(service)).status, "completed");
  assert.equal(s1Calls, 1);

  // User adds a handwritten note, then simulate a pre-upgrade DB (legacy v1 block without schemaVersion)
  const docBefore = h.docs.library()[0]!;
  const handNote = "【本人备注】优先保核心功能交付。";
  h.docs.change("edit", {
    ...task(docBefore.id, docBefore.revision),
    title: docBefore.title,
    body: `${docBefore.body}\n\n${handNote}`,
  });
  h.db.run("UPDATE blocks SET result=json_remove(result,'$.schemaVersion') WHERE result IS NOT NULL");
  h.db.run("DELETE FROM meta WHERE id='native_s1_schema_version'");

  // Next run detects schema version upgrade -> re-runs S1 once while keeping user note intact
  h.advance(10_000);
  assert.equal((await h.run(service)).status, "completed");
  assert.equal(s1Calls, 2);
  assert.equal(h.db.meta<string>("native_s1_schema_version"), SYNTHESIS_SCHEMA_VERSION);
  const docAfter = h.docs.library()[0]!;
  assert.ok(docAfter.paragraphs.some((p) => !p.human && p.text.includes("第 2 次整理")));
  assert.ok(docAfter.paragraphs.some((p) => p.human && p.text === handNote));

  // Immediate replay must NOT re-run S1 again
  h.advance(10_000);
  assert.equal((await h.run(service)).status, "completed");
  assert.equal(s1Calls, 2, "Replay after upgrade must not trigger extra S1 calls");
});
