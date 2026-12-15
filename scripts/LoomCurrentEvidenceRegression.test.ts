import assert from "node:assert/strict";
import test from "node:test";
import { artifactSlots, collectionProgress } from "../packages/context-loom/src/core/Artifacts.js";
import { briefProjection } from "../packages/context-loom/src/core/Brief.js";
import { key, type StoredOriginal } from "../packages/context-loom/src/core/Contracts.js";
import {
  groupObservations,
  type Claim,
  type Observation,
} from "../packages/context-loom/src/core/Evidence.js";
import { draftRequest, prioritize, validateDraft } from "../packages/context-loom/src/core/Preview.js";
import {
  analyze,
  analyzeRequest,
  checkedAnalysis,
  judge,
  judgeRequest,
  type Analysis,
  type Context,
} from "../packages/context-loom/src/core/Reasoning.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { noon, original, owner, workspace } from "./fixtures/CoreSamples.js";

const scope = { group: "运营组", period: "2026年四季度", topic: "年度预算" };
function fact(
  quote: string,
  kind: Claim["kind"],
  day: number,
  subject = owner.name,
  value = quote,
  topic = scope.topic
): Observation {
  const id = key(quote, day, topic),
    when = "2026-12-0" + day + "T02:00:00.000Z";
  const o: StoredOriginal = { ...original(quote, id, { when }), ...workspace, collected: noon, id };
  const claim: Claim = {
    ...scope,
    topic,
    subject,
    quote,
    kind,
    value,
    attribute: "工作安排",
    effective: "",
    start: 0,
    end: quote.length,
  };
  return {
    original: o,
    claim,
    alternatives: [id],
    view: {
      ...claim,
      id,
      origin: id,
      source: o.source,
      type: kind,
      version: o.version,
      actor: o.actor,
      when,
      title: o.title,
      locator: o.locator,
      positions: [o.locator],
    },
  };
}
function context(facts: Observation[]): Context {
  return {
    matter: { ...scope, id: "assignment", facts },
    at: noon,
    me: owner,
    notes: [],
    coverage: [],
    decisions: [],
    rulings: [],
  };
}
const base = {
  summary: "同批年度预算提交日期从周五改至下周一。",
  refs: [1, 2],
  unknowns: [],
  calculations: [],
  links: [{ left: 1, right: 2, relation: "revision", why: "正式改期" }],
};
const ask = fact("陈澈，请于周五前提交年度预算。", "request", 3, owner.name, "周五");
const revision = fact(
  "董事长确认，运营组同批年度预算提交日期从周五正式改至下周一。",
  "change",
  4,
  "董事长",
  "下周一"
);
function plan(ctx: Context, analysis: Analysis, due: string) {
  return prioritize(
    ctx,
    analysis,
    judge(ctx, analysis, {
      conclusion: "需提交年度预算。",
      refs: [1],
      reasons: [],
      actions: [
        {
          kind: "plan",
          request: 1,
          title: "提交年度预算",
          why: "负责预算工作",
          refs: [1],
          due,
          priority: "high",
          cost: "high",
          options: [],
          risk: "",
          target: 0,
        },
      ],
    })
  )[0];
}
test("A formal revision updates the original duty, brief and plan with verifiable evidence, leaving other dates alone", (t) => {
  const h = setUp(t, [workspace]);
  const review = fact("陈澈，请于周四前复核年度预算。", "request", 3, owner.name, "周四");
  const sign = fact("陈澈，请于周三前签发年度预算。", "request", 3, owner.name, "周三");
  const ctx = context([ask, revision, review, sign]);
  const analysis = analyze(ctx, { ...base, refs: [1, 2, 3, 4] });
  assert.deepEqual(JSON.parse(judgeRequest(ctx, analysis).input).deadlines, [
    { request: 1, due: "下周一", previous: ["周五"], refs: [1, 2] },
  ]);
  const updated = plan(ctx, analysis, "下周一");
  const old = plan(ctx, { ...analysis, links: [] }, "周五");
  assert.equal(updated.proposal.taskId, old.proposal.taskId);
  assert.equal(updated.proposal.due, "下周一");
  assert.equal(plan(ctx, analysis, "").proposal.due, "下周一");
  assert.deepEqual(updated.proposal.refs, [ask.view.id, revision.view.id]);
  assert.throws(() => plan(ctx, analysis, "周五"), /期限必须/);
  assert.throws(() => plan(ctx, analysis, "周一"), /期限必须/);
  const doc = {
    ...scope,
    id: ctx.matter.id,
    domain: "work" as const,
    createdAt: noon,
    author: "model" as const,
    title: scope.topic,
    status: "current" as const,
    revision: 1,
    body: analysis.summary,
    conclusion: "需提交。",
    note: "",
    proposals: [updated.proposal],
    links: analysis.links,
    evidence: ctx.matter.facts.map((f) => f.view),
    unknowns: [],
    reasons: [],
    decisions: [],
  };
  assert.deepEqual(listTasks(h.journal, [doc])[0].evidenceVersionIds, [
    ask.original.version,
    revision.original.version,
  ]);
  assert.equal(briefProjection(h.journal, [doc], noon).brief.items[0].due, "下周一");
  assert.equal(JSON.parse(draftRequest(ctx, analysis, updated).input).currentDue, "下周一");
  const preview = (day: string) =>
    validateDraft(
      ctx,
      updated,
      {
        body: "目标　提交年度预算。\n路径　" + day + "前核对材料。\n需决定　暂无。\n风险　可能缺材料。",
        before: "",
        after: "",
        risk: "",
      },
      analysis
    );
  assert.equal(preview("下周一").state, "preview");
  assert.throws(() => preview("周五"), /旧日期/);
});
test("Only an unambiguous same-step change can override the request", () => {
  for (const alternative of [
    fact("董事长确认，年度预算复核日期从周五正式改至下周一。", "change", 4, "董事长", "下周一"),
    fact("董事长确认，年度预算提交日期从下周五正式改至下周一。", "change", 4, "董事长", "下周一"),
    fact("听说董事长确认，年度预算提交日期从周五正式改至下周一。", "change", 4, "董事长", "下周一"),
    fact(revision.claim.quote, "change", 2, "董事长", "下周一"),
  ]) {
    const ctx = context([ask, alternative]);
    const analysis = analyze(ctx, base);
    assert.throws(() => plan(ctx, analysis, "下周一"), /期限必须/);
    assert.equal(plan(ctx, analysis, "周五").proposal.due, "周五");
  }
  const pending = fact(
    "董事长确认，年度预算提交日期从周五正式改至下周一，明年生效。",
    "change",
    4,
    "董事长",
    "下周一"
  );
  pending.claim.effective = "明年";
  const ctx = context([ask, pending]);
  assert.throws(() => plan(ctx, analyze(ctx, base), "下周一"), /期限必须/);
  assert.throws(
    () => analyze(context([ask, fact("我猜年度预算提交日期从周五改至下周一。", "idea", 4)]), base),
    /未定/
  );
});
test("Different labelled contracts stay apart, while scoped aliases meet on one stable key", () => {
  const a = fact("甲公司续租。合同编号 HT734。", "fact", 3, "甲公司", "续租", "办公楼续租");
  const b = fact("乙公司续租。合同编号 HT987。", "fact", 4, "乙公司", "续租", "办公楼续租");
  const c = fact("甲公司办公楼租期延长。合同编号 HT734。", "fact", 4, "甲公司", "延长", "写字楼租约");
  const [match] = groupObservations([c, a]);
  assert.equal(groupObservations([a, b]).length, 2);
  assert.equal(match.facts.length, 2);
  assert.deepEqual(groupObservations([a, b, c], match.id), [match]);
  assert.equal(groupObservations([a, c])[0].id, groupObservations([c])[0].id);
  assert.equal(groupObservations([a, { ...c, original: { ...c.original, account: "other" } }]).length, 2);
  assert.equal(groupObservations([a, { ...c, claim: { ...c.claim, period: "去年" } }]).length, 2);
  // Simulate an older grouped head independently of today's partitioner.
  const ctx = context([a, b]);
  const output = { ...base, summary: "两份材料涉及不同合同。", links: [] };
  const separate = analyze(ctx, output);
  assert.equal(separate.separate, true);
  assert.deepEqual(checkedAnalysis(ctx, separate), separate);
  assert.throws(() => analyze(ctx, { ...output, refs: [1] }), /跨原件/);
  assert.throws(
    () =>
      analyze(ctx, { ...output, links: [{ left: 1, right: 2, relation: "support", why: "两份材料互证" }] }),
    /跨原件/
  );
  assert.throws(
    () => analyze(ctx, { ...output, calculations: [{ left: 1, right: 2, op: "sum", label: "合计" }] }),
    /复算/
  );
});
test("Unverified connections cannot supply the assignment with missing materials or a second audience", () => {
  const gap = fact("市场部尚未提交年度预算。", "fact", 4, "市场部");
  const ctx = context([fact("陈澈，请汇总年度预算并分析差异。", "request", 3), gap]);
  assert.match(analyzeRequest(ctx).system, /没有可靠关联/);
  const separate = analyze(ctx, { ...base, summary: "是否同一批次，关联证据不足。", links: [] });
  assert.deepEqual(artifactSlots(ctx, separate, 1), []);
  const hand = context([ask, { ...gap, original: { ...gap.original, id: "hand:test" } }]);
  assert.deepEqual(analyze(hand, { ...base, summary: "记录与指派分别保留。", links: [] }).links, []);
  hand.backupHistory = [{ asOf: noon, recordedAt: noon, text: "去年的批次为99人。" }];
  const analysis = analyze(hand, { ...base, summary: "指派仍有效。", links: [] });
  for (const request of [analyzeRequest(hand), judgeRequest(hand, analysis)]) {
    assert.deepEqual(JSON.parse(request.input).backupHistory, hand.backupHistory);
    assert.match(request.system, /不得当作当前事实/);
  }
  assert.throws(() => analyze(hand, { ...base, summary: "本批次为99人。", links: [] }), /数字/);
});
test("A returned submission reopens only its own collection until a later receipt, independent of source order", () => {
  const assignment = fact("陈澈，请汇总年度预算并分析差异。", "request", 3);
  const dept = "市场部";
  const missing = fact("市场部尚未提交年度预算。", "fact", 4, dept);
  const receipt = fact("市场部已补交年度预算。", "result", 5, dept);
  const rejection = fact("市场部年度预算已退回，须重新提交。", "change", 6, dept);
  const retry = fact("市场部已重新提交年度预算。", "result", 7, dept);
  function state(list: Observation[], relation?: "revision" | "sequence") {
    const ctx = context([assignment, ...list]);
    const analysis: Analysis = {
      summary: "年度预算工作。",
      unknowns: [],
      calculations: [],
      support: ctx.matter.facts.map((f) => f.view.id),
      links: relation
        ? [{ left: receipt.view.id, right: rejection.view.id, relation, why: "先补交后退回。" }]
        : [],
    };
    return {
      progress: collectionProgress(ctx, analysis, assignment).map((p) => p.status),
      requested: artifactSlots(ctx, analysis, 1).map(
        (a) => ctx.matter.facts[a.artifact.fact - 1].claim.quote
      ),
    };
  }
  const reopened = { progress: [], requested: [rejection.claim.quote] };
  for (const relation of ["revision", "sequence", undefined] as const) {
    assert.deepEqual(state([missing, receipt, rejection], relation), reopened);
    assert.deepEqual(state([rejection, receipt, missing], relation), reopened);
    assert.deepEqual(state([retry, missing, rejection, receipt], relation), {
      progress: ["已提交"],
      requested: [],
    });
  }
  assert.deepEqual(state([rejection]), reopened);
  for (const text of [
    "市场部上年度预算已退回，须重新提交。",
    "市场部年度预算可能已退回，须重新提交。",
    "市场部考勤表已退回，须重新提交。",
    "海外市场部年度预算已退回，须重新提交。",
  ]) {
    assert.deepEqual(state([missing, receipt, fact(text, "change", 6, dept)]), {
      progress: ["已补交"],
      requested: [],
    });
  }
  assert.deepEqual(state([missing, receipt, fact("市场部年度预算已退回。", "change", 6, dept)]), {
    progress: ["提交情况待核对"],
    requested: [],
  });
  assert.deepEqual(
    state([
      missing,
      receipt,
      { ...rejection, original: { ...rejection.original, when: receipt.original.when } },
    ]),
    { progress: ["提交情况待核对"], requested: [] }
  );
});

test("Low-risk, verifiable short pieces are not limited to one document name. External release or expensive review requires a plan", () => {
  const arrangement = fact("年度预算活动定于周四在星湖会议室举行。", "fact", 4, "", "星湖会议室");
  function produce(name: string, cost = "low") {
    const request = fact("陈澈，请起草一份简短的" + name + "。", "request", 3);
    const ctx = context([request, arrangement]);
    const analysis = analyze(ctx, {
      ...base,
      summary: "活动安排在周四。",
      links: [{ left: 1, right: 2, relation: "detail", why: "活动的时间和地点。" }],
    });
    const action = {
      kind: "document",
      title: name,
      why: "有明确写作要求。",
      request: 1,
      refs: [1, 2],
      due: "",
      priority: "normal",
      cost,
      risk: "",
      options: [],
      target: 0,
    };
    const judgment = judge(ctx, analysis, {
      conclusion: "需要准备活动文稿。",
      refs: [1, 2],
      reasons: [],
      actions: [action],
    });
    const [intent] = prioritize(ctx, analysis, judgment);
    assert.equal(intent.proposal.target, "");
    const preview = (body: string) =>
      validateDraft(ctx, intent, { body, before: "", after: "", risk: "" }, analysis);
    return {
      kind: intent.proposal.kind,
      preview,
      input: JSON.parse(draftRequest(ctx, analysis, intent).input),
    };
  }
  for (const name of ["活动通知", "活动简讯", "内部活动导语"]) {
    const item = produce(name);
    assert.equal(item.kind, "document");
    assert.ok(name.includes(item.input.form));
    assert.equal(item.preview(name + "\n" + arrangement.claim.quote).state, "preview");
    assert.throws(() => item.preview(name + "\n周四在其他会议室举行。"));
    assert.throws(() => item.preview(name + "\n活动地点改为星湖会议室。"));
  }
  for (const item of [produce("对外公告"), produce("活动简讯", "high"), produce("对外活动通知")]) {
    assert.equal(item.kind, "plan");
    assert.throws(() => item.preview("活动通知\n" + arrangement.claim.quote));
  }
});
