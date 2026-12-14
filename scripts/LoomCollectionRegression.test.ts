import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Services } from "../packages/context-loom/src/core/Contracts.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { workspace } from "./fixtures/CoreSamples.js";
import { memoryInputs } from "./fixtures/MemoryCases.js";

// One request and one change were each returned as two literal assertions.
// Keep the split when verifying a claim, but avoid repeating it in the reader.
const { files } = memoryInputs("budget");
function extract({ content, block }: { content: string; block: number }) {
  const i = files.findIndex((o) => o.text === content);
  const quote = content.slice(content.indexOf("。") + 1);
  const claim = (kind: string, subject: string, value: string, attribute: string) => ({
    group: "运营组",
    period: "2026年四季度",
    topic: "年度预算",
    kind,
    subject,
    value,
    attribute,
    quote,
    effective: "",
  });
  const claims = [
    [
      claim("request", "陈澈", "汇总年度预算", "汇总任务"),
      claim("request", "陈澈", "完成差异分析", "差异分析任务"),
    ],
    [claim("fact", "本轮", "12个部门", "纳入范围"), claim("fact", "预算数据", "9份", "通过核验数量")],
    [claim("fact", "市场部", "尚未提交", "提交状态")],
    [claim("fact", "销售部", "未提交", "提交状态")],
    [claim("change", "财务部", "调整", "编制口径"), claim("open", "统计口径", "需澄清", "状态")],
  ][i];
  return { block, status: "facts", reason: "", claims };
}

function replay(t: TestContext) {
  const h = setUp(t, [workspace]);
  h.set(workspace, ...files);
  const steps: string[] = [];
  let quantity = "9份";
  const model = (raw: unknown) => ({ reported: fixtureModel, text: JSON.stringify(raw) });
  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      const x = JSON.parse(req.input);
      steps.push(req.stage === "S4" ? x.focus || x.kind : req.stage);
      if (req.stage === "S1") return model({ results: x.blocks.map(extract) });
      if (req.stage === "S2") return h.service.infer(req, signal);
      if (req.stage === "S3") {
        const refs = x.facts.map((f: { n: number }) => f.n);
        return model({
          conclusion: "汇总预算待分析",
          refs,
          reasons: [],
          actions: [
            {
              refs,
              title: "汇总年度预算并完成差异分析",
              kind: "plan",
              why: "分工明确",
              request: x.myRequests[0],
              priority: "high",
              cost: "high",
              risk: "",
              target: 0,
              due: "",
              options: [],
            },
          ],
        });
      }
      const body =
        x.kind === "plan"
          ? "目标　汇总年度预算并完成差异分析。\n路径　先整理已核验的" +
            quantity +
            "数据。\n需决定　统一编制口径。\n风险　未交数据影响比较。"
          : x.focus + "，请" + (x.form === "催交" ? "提交年度预算。" : "澄清年度预算的统计口径。");
      return model({ body, before: "", after: "", risk: "" });
    },
  };
  return {
    h,
    steps,
    run: (amount: string) => {
      quantity = amount;
      steps.length = 0;
      return h.run(service);
    },
  };
}

test("A shared sentence with one addressee yields one readable passage with both facts, including a pending metric", async (t) => {
  const { h, run } = replay(t);
  const first = await run("9份");
  assert.equal(first.status, "completed", first.issues.join("\n"));
  const [doc] = h.docs.library();
  const locate = (phrase: string) => doc.paragraphs.filter((p) => p.text.includes(phrase));
  assert.equal(locate("陈澈").length, 1);
  assert.match(locate("陈澈")[0].text, /汇总年度预算.*差异分析/);
  assert.equal(locate("统计口径").length, 1);
  assert.match(locate("统计口径")[0].text, /财务部.+口径.+澄清/);
  for (const text of ["统计口径", "陈澈"]) {
    const [p] = locate(text);
    assert.equal(p.refs.length, 2);
    assert.equal(new Set(doc.evidence.filter((e) => p.refs.includes(e.id)).map((e) => e.quote)).size, 1);
  }
  assert.equal(doc.paragraphs.length, 5);
  assert.equal(new Set(doc.paragraphs.flatMap((p) => p.refs)).size, 8);
  assert.equal(listTasks(h.journal, h.docs.list()).length, 1);
});

for (const quantity of ["3份", "9个部门"]) {
  test(
    "A plan cannot invent a difference or switch denominators. Retry only the failed plan · " + quantity,
    async (t) => {
      const { h, run, steps } = replay(t);
      const first = await run(quantity);
      assert.equal(first.status, "partial");
      assert.match(first.issues.join("\n"), /数字或时间|数量和单位/);
      const outputs = () => h.docs.list().flatMap((d) => d.proposals);
      const drafts = () =>
        outputs()
          .filter((p) => p.kind === "document")
          .map((p) => [p.id, p.body, p.state, p.taskId]);
      const pending = outputs().find((p) => p.kind === "plan")!;
      assert.equal(pending.state, "pending");
      assert.equal(pending.body, "");
      const saved = drafts();
      assert.equal(saved.length, 3);
      assert.ok(saved.every(([, body, state, id]) => body && state === "preview" && id === pending.taskId));
      assert.equal((await run("9份")).status, "completed");
      assert.deepEqual(steps, ["plan"]);
      assert.deepEqual(drafts(), saved);
      assert.equal(outputs().find((p) => p.id === pending.id)?.state, "preview");
      assert.equal((await run("9份")).status, "completed");
      assert.deepEqual(steps, []);
    }
  );
}
