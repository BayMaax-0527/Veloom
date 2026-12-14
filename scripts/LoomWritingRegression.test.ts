import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Request, Services } from "../packages/context-loom/src/core/Contracts.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { matters } from "../packages/context-loom/src/core/Evidence.js";
import { judge, type Candidate } from "../packages/context-loom/src/core/Reasoning.js";
import { draftRequest, prioritize, validateDraft } from "../packages/context-loom/src/core/Preview.js";
import { makeSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { preparation } from "../packages/context-loom/src/core/Writing.js";
import { editablePreview } from "../packages/ui/src/components/CoreOverview.js";
import { candidates } from "../packages/ui/src/components/CoreDeliveryReviewParts.js";
import { task, setUp } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { noon, original, workspace } from "./fixtures/CoreSamples.js";
import { writingInputs, writingPlan, writingReplay, writingSamples } from "./fixtures/WritingSamples.js";

function setup(t: TestContext, index: number, missing = false) {
  const h = setUp(t);
  const inputs = writingInputs(writingSamples[index]);
  h.set(workspace, ...inputs.slice(0, missing ? 1 : 2).map((text, i) => original(text, "材料" + i + ".md")));
  const calls: Request[] = [];
  const svc: Services = {
    ...h.service,
    async infer(r) {
      calls.push(r);
      return { text: JSON.stringify(writingReplay(r)), reported: fixtureModel };
    },
  };
  return { ...h, calls, svc };
}

for (const [index, s] of writingSamples.entries()) {
  test(
    "An editable " + s.title + " with verified material is a preview only, with no execution target",
    async (t) => {
      const h = setup(t, index);
      const r = await h.run(h.svc);
      assert.equal(r.status, "completed", r.issues.join());
      const [d] = h.docs.list();
      const [p] = d.proposals;
      assert.equal(p.kind, index === 3 ? "plan" : "document");
      assert.equal(p.target, "");
      assert.equal(p.targetRef, undefined);
      assert.equal(d.proposals.length, 1);
      assert.equal(p.state, "preview");
      assert.ok(editablePreview(p));
      assert.deepEqual(candidates(d, []), []);
      const input = JSON.parse(h.calls.find((c) => c.stage === "S4")!.input);
      if (index === 3) {
        assert.equal(p.body, writingPlan);
        assert.ok(p.risk);
        assert.equal(input.kind, "plan");
      } else {
        assert.equal(p.body, s.title + "\n" + s.facts);
        assert.equal(input.kind, "document");
        assert.doesNotMatch(JSON.stringify(input), /陈澈|请整理|请编写|请起草|实名名册/);
      }
      const a = listTasks(h.journal, [d]);
      assert.equal(a.length, 1);
      assert.equal(a[0].draftText, p.body);
      const log = new DeliveryJournal(h.journal);
      assert.throws(() =>
        log.handle({ op: "review", item: { id: d.id, proposal: p.id, revision: d.revision } })
      );
      const edited = h.docs.change("preview", {
        ...task(d.id, d.revision),
        proposal: p.id,
        body: "本人编辑后的原稿。",
      });
      assert.equal(edited.editedPreview?.before, p.body);
      assert.equal(h.docs.list()[0].proposals[0].previousRevision, edited.revision);
      assert.equal(
        makeSnapshot(h.db).data.entries[0].history.at(-1)?.editedPreview?.body,
        edited.editedPreview?.body
      );
      assert.equal((await h.run(h.svc)).calls.length, 0);
      assert.equal(h.docs.list()[0].proposals[0].body, edited.editedPreview?.body);
    }
  );
}

test("A writing request cannot supply its own report figures or turn an open question into an assignment", async (t) => {
  const h = setup(t, 0, true);
  const r = await h.run(h.svc);
  assert.equal(r.status, "completed", r.issues.join());
  assert.deepEqual(h.docs.list()[0].proposals, []);
  assert.ok(!r.calls.some((c) => c.stage === "S4"));
  assert.deepEqual(listTasks(h.journal, h.docs.list()), []);
});

async function ready(t: TestContext, index: number) {
  const h = setup(t, index);
  await h.run(h.svc);
  const ctx = h.docs.context(matters(h.db, noon)[0], noon);
  const refs = ctx.matter.facts.map((_, i) => i + 1);
  const request = ctx.matter.facts.findIndex((f) => f.claim.kind === "request") + 1;
  const action: Candidate = {
    kind: "draft",
    title: "整理本期情况",
    why: "本人受托",
    priority: "normal",
    cost: "high",
    request,
    refs,
    target: 0,
    due: "",
    risk: "",
    options: [],
  };
  const analysis = { support: [], summary: "本期情况", links: [], unknowns: [], calculations: [] };
  const decide = (c: Partial<Candidate>) =>
    judge(ctx, analysis, { refs, conclusion: "需要准备", reasons: [], actions: [{ ...action, ...c }] });
  return { ctx, refs, request, analysis, decide };
}

test("High-cost work becomes a decision plan before validating any delivery address or reserving attention", async (t) => {
  const { ctx, analysis, decide, request } = await ready(t, 3);
  for (const kind of ["draft", "patch", "document", "plan", "todo"] as const) {
    const judgment = decide({ kind, target: kind === "plan" ? 0 : request });
    const [c] = judgment.candidates;
    assert.equal(c.kind, "plan");
    assert.equal(c.target, 0);
    assert.deepEqual(prioritize(ctx, analysis, judgment, true), []);
    const [intent] = prioritize(ctx, analysis, judgment);
    assert.equal(intent.target, undefined);
    assert.equal(intent.proposal.target, "");
    assert.equal(JSON.parse(draftRequest(ctx, analysis, intent).input).kind, "plan");
    for (const body of [
      "试制初稿。",
      "目标　复核\n路径　开始\n需决定　待填\n风险　未核实",
      writingPlan + "长".repeat(640),
      writingPlan.replace("安装成本", "800万元安装成本"),
    ]) {
      assert.throws(() => validateDraft(ctx, intent, { body, before: "", after: "", risk: "" }, analysis));
    }
  }
  assert.equal(decide({ kind: "draft", cost: "low" }).candidates[0].kind, "plan");
  assert.throws(() => decide({ kind: "patch", due: "下周三" }), /期限/);
  assert.throws(() => decide({ kind: "draft", request: request === 1 ? 2 : 1 }), /责任人/);
});

test("A short report cannot leak an instruction, claim delivery, swap quantities or omit a key figure", async (t) => {
  const { ctx, analysis, decide, request } = await ready(t, 0);
  const [intent] = prioritize(ctx, analysis, decide({ kind: "document", cost: "low" }));
  const ask = ctx.matter.facts[request - 1];
  for (const body of [
    "进度周报\n通过18台",
    "进度周报\n通过18台，另有2台，已经发送。",
    "周报\n[请填写]通过18台和2台",
    "进度周报\n通过18台，另有3台待复核。",
    "进度周报\n我会在本周完成18台和2台的验收。",
    "进度周报\n实测通过18台，另有2台待复核，排产2026台。",
    "进度周报\n实测通过2台，另有18台待复核。",
  ]) {
    assert.throws(
      () => validateDraft(ctx, intent, { body, before: "", after: "", risk: "" }, analysis),
      body
    );
  }
  for (const text of ["请转发周报。", "是否请你起草通知？", "不用编写周报。", "请你回复周报收到。"]) {
    const f = { ...ask, claim: { ...ask.claim, quote: text, value: text } };
    assert.equal(preparation({ ...intent.candidate, kind: "todo" }, f).kind, "todo");
  }
});

test("Report polarity follows each verified result, including when only one count occurs", async (t) => {
  const { ctx, analysis, decide } = await ready(t, 2);
  const fact = ctx.matter.facts.find((f) => f.claim.kind === "fact")!;
  const [intent] = prioritize(ctx, analysis, decide({ kind: "document", cost: "low" }));
  function write(body: string) {
    return validateDraft(
      ctx,
      intent,
      { body: "巡检月报\n" + body, before: "", after: "", risk: "" },
      analysis
    );
  }
  for (const [actual, falseText] of [
    ["巡检组4项例行检查未通过。", "巡检组4项例行检查通过。"],
    ["巡检组4项例行检查未通过。", "巡检组4项例行检查全部通过。"],
    ["复测通过4项。", "复测未通过4项。"],
    ["巡检组4项例行检查未完成。", "巡检组4项例行检查完成。"],
    ["巡检组已完成4项例行检查。", "巡检组未完成4项例行检查。"],
    ["巡检组有4项待复核。", "巡检组有4项复核通过。"],
  ]) {
    fact.claim.quote = actual;
    assert.doesNotThrow(() => write(actual));
    assert.throws(() => write(falseText), actual + " 被写成 " + falseText);
  }
});

test("A correct day or one retained keyword does not justify moving the venue, omitting it or changing the result", async (t) => {
  const { ctx, analysis, decide } = await ready(t, 1);
  const [intent] = prioritize(ctx, analysis, decide({ kind: "document", cost: "low" }));
  function write(body: string) {
    return validateDraft(
      ctx,
      intent,
      { body: "资料归档通知\n" + body, before: "", after: "", risk: "" },
      analysis
    );
  }
  assert.doesNotThrow(() => write("归档时间为周四，地点为星湖会议室。"));
  for (const body of [
    "请于周四到东湖会议室归档。",
    "本期归档时间定为周四。",
    "周四不再归档，地点为星湖会议室。",
  ]) {
    assert.throws(() => write(body), body);
  }
});

test("A two-part report must not turn the unverified part into a successful one", async (t) => {
  const { ctx, analysis, decide } = await ready(t, 0);
  const [intent] = prioritize(ctx, analysis, decide({ kind: "document", cost: "low" }));
  function write(body: string) {
    return validateDraft(
      ctx,
      intent,
      { body: "实测周报\n" + body, before: "", after: "", risk: "" },
      analysis
    );
  }
  assert.doesNotThrow(() => write("18台实测通过，2台待复核。"));
  for (const body of ["本周实测未通过18台，另有2台待复核。", "本周实测通过18台，另有2台复核完毕。"]) {
    assert.throws(() => write(body), body);
  }
});
