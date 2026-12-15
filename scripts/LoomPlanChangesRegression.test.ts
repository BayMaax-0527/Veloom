import assert from "node:assert/strict";
import test from "node:test";
import { planReview } from "../packages/shared/src/PlanChanges.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import type { Services } from "../packages/context-loom/src/core/Contracts.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { workspace, original } from "./fixtures/CoreSamples.js";
import { writingInputs, writingSamples, writingReplay } from "./fixtures/WritingSamples.js";
import { previewUndo } from "../packages/ui/src/components/CoreReprepare.js";

const old =
  "目标　筹备校招和社招。\n路径　核对两类预算。排定校招日程。社招按常规流程。\n需决定　校招场地。\n风险　进度延误。";
const edit = old
  .replace("筹备校招和社招", "取消校招，保留社招")
  .replace("社招按常规流程", "社招必须保留技术面试");
const next = edit
  .replace("核对两类预算", "移除校招预算")
  .replace("排定校招日程", "取消校园排期")
  .replace("校招场地", "暂无");

test("Budget, timeline and decision can be accepted separately without re-reviewing the untouched owner clause", () => {
  const diff = planReview(edit, next);
  assert.deepEqual(
    diff.changes.map((c) => c.section),
    ["路径", "路径", "需决定"]
  );
  assert.equal(diff.select([]), edit);
  assert.equal(diff.select([1]), edit.replace("排定校招日程", "取消校园排期"));
  assert.equal(diff.select([0, 1, 2]), next);
  assert.equal(diff.select([8]), undefined);
  assert.equal(diff.select([0, 0]), undefined);
  assert.equal(diff.select([Infinity]), undefined);
  assert.doesNotMatch(JSON.stringify(diff.changes), /技术面试/);
  const example = planReview(edit, next.replace("社招必须保留技术面试。", ""));
  assert.equal(
    example.select([0, 1]),
    edit.replace("核对两类预算", "移除校招预算").replace("排定校招日程", "取消校园排期")
  );
});

test("A plan adjustment uses only the selected saved edit at S4 and commits a host-composed selection as a reversible new revision", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, ...writingInputs(writingSamples[3]).map((text, i) => original(text, "材料" + i + ".md")));
  const model: Services = {
    ...h.service,
    async infer(r) {
      const answer = writingReplay(r);
      if (r.stage === "S4") Object.assign(answer, { body: old });
      return { reported: fixtureModel, text: JSON.stringify(answer) };
    },
  };
  const first = await h.run(model);
  assert.equal(first.status, "completed", first.issues.join());
  const [doc] = h.docs.list(),
    p = doc.proposals[0];
  const request = { ...task(doc.id, doc.revision), proposal: p.id };
  assert.throws(() => h.docs.change("preview", { ...request, adjustPlan: true }), /本人方案/);
  const edited = h.docs.change("preview", { ...request, body: edit });
  assert.equal((await h.run(model)).calls.length, 0);
  const input = { ...task(doc.id, edited.revision), proposal: p.id, adjustPlan: true as const };
  h.docs.change("preview", input);
  const recheck = h.docs.list()[0].recheck;
  assert.ok(recheck);
  const service: Services = {
    ...model,
    async *read() {
      assert.fail("no rescan");
    },
    async infer(r) {
      assert.equal(r.stage, "S4");
      const data = JSON.parse(r.input);
      assert.deepEqual(data.planEdit, { body: edit, before: old });
      return {
        reported: fixtureModel,
        text: JSON.stringify({
          body: next,
          before: "",
          after: "",
          risk: "",
          planReasons: [{ section: "路径", why: "校招取消后，预算与校园排期需同步撤下。" }],
        }),
      };
    },
  };
  const grant = h.journal.start(fixtureModel, h.db.auth.revision, undefined, {
    trigger: "retry",
    focus: [],
    recheck,
  });
  const result = await new Pipeline(h.journal, grant, service, new AbortController().signal).execute();
  assert.equal(result.status, "completed", result.issues.join());
  assert.deepEqual(
    result.calls.map((c) => c.stage),
    ["S4"]
  );
  const [review] = h.docs.list();
  const held = review.proposals[0];
  assert.equal(held.body, edit);
  assert.equal(held.replacement, next);
  assert.match(held.planReasons?.[0].why ?? "", /校招取消/);
  const accept = {
    ...task(doc.id, review.revision),
    proposal: p.id,
    reprepare: true as const,
    accept: [0, 1],
  };
  assert.throws(() => h.docs.change("preview", { ...accept, body: "替换" }));
  assert.throws(() => h.docs.change("preview", { ...accept, accept: [999] }), /选择|失效/);
  assert.throws(() => h.docs.change("preview", { ...accept, accept: [1, 1] }), /选择|失效/);
  const saved = h.docs.change("preview", accept);
  assert.deepEqual(h.docs.change("preview", accept), saved);
  const [final] = h.docs.list();
  assert.equal(final.proposals[0].body, planReview(edit, next).select([0, 1]));
  assert.equal(final.proposals[0].replacement, undefined);
  assert.equal(final.proposals[0].planReasons, undefined);
  assert.equal(previewUndo(final, final.proposals[0], h.docs.history(doc.id))?.before, edit);
  assert.throws(() => h.docs.change("preview", { ...accept, ...task(doc.id, review.revision) }), /已更新/);
  assert.equal((await h.run(model)).calls.length, 0);
  assert.deepEqual(h.docs.list()[0], final);
});
