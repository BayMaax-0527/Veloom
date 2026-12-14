import assert from "node:assert/strict";
import test from "node:test";
import { matters } from "../packages/context-loom/src/core/Evidence.js";
import { analyze, disposition, judge, type Context } from "../packages/context-loom/src/core/Reasoning.js";
import { letter, reply, setUp } from "./fixtures/CoreHarness.js";
import { mailbox, noon, original, samples, sent, workspace } from "./fixtures/CoreSamples.js";

const empty = { summary: "", support: [], unknowns: [], links: [], calculations: [] };
function checkText(ctx: Context, text: string) {
  const refs = ctx.matter.facts.map((_, i) => i + 1);
  const raw = { summary: text, refs, links: [], unknowns: [], calculations: [] };
  const answer = { conclusion: text, refs, reasons: [], actions: [] };
  return [() => analyze(ctx, raw), () => judge(ctx, empty, answer)];
}

test("T1 completion needs the corresponding actor, including direct subject-verb clauses", async (t) => {
  const h = setUp(t);
  h.set(mailbox, letter());
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const task = m.facts.find((f) => f.claim.subject === "周南")!;
  assert.ok(task);
  for (const quote of ["周南已上传附件。", "附件已由周南上传。", "周南上传了附件。"]) {
    const claim = { ...task.claim, quote, value: "上传", kind: "result" as const };
    const hasReceipt = { ...ctx, matter: { ...m, facts: [{ ...task, claim }] } };
    for (const text of ["陈澈已上传附件。", "本人已经上传附件。", "附件已由陈澈上传。", "陈澈上传了附件。"]) {
      for (const evaluate of checkText(hasReceipt, text))
        assert.throws(evaluate, /完成者|不能表示已经/, text);
    }
    for (const text of [
      "附件已上传。",
      "周南已经上传附件。",
      "附件已由周南上传。",
      "未发现陈澈已上传附件的证据。",
    ]) {
      for (const evaluate of checkText(hasReceipt, text)) assert.doesNotThrow(evaluate, text);
    }
  }
});

test("T5 relative year and exact day resolve before the day-of-month fallback in Shanghai", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original(samples.newRole));
  await h.run();
  const base = matters(h.db, noon)[0].facts[0];
  for (const [words, effective, at] of [
    ["明年1月1日起", "明年1月1日起", "2026-12-31T16:00:00.000Z"],
    ["次年2月8日", "2月8日", "2027-02-07T16:00:00.000Z"],
    ["下月5号起", "下月5号起", "2027-01-04T16:00:00.000Z"],
    ["2027年3月12日", "3月12日", "2027-03-11T16:00:00.000Z"],
  ]) {
    const f = { ...base, claim: { ...base.claim, effective, quote: samples.newRole.replace("即日", words) } };
    assert.equal(disposition(f, new Date(Date.parse(at) - 1).toISOString()), "尚未生效", words);
    assert.equal(disposition(f, at), "原文", words);
  }
});

test("T5 current-tense appointments need effective evidence in single-source summaries and judgments too", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original(samples.newRole));
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const base = m.facts[0];
  for (const [quote, effective] of [
    [samples.newRole.replace("即日", "2026年12月13日"), "2026年12月13日"],
    ["董事会讨论拟任李总接替张总，尚未决定。", ""],
  ]) {
    const pending = {
      ...ctx,
      matter: { ...m, facts: [{ ...base, claim: { ...base.claim, quote, effective } }] },
    };
    for (const text of ["李总已接替张总。", "李总现任项目负责人。", "任命已生效。"]) {
      for (const evaluate of checkText(pending, text)) assert.throws(evaluate, /未定|尚未生效/, text);
    }
    for (const text of ["李总是否已接替张总仍需核实。", "尚未见任命已生效的依据。", "拟由李总接替张总。"]) {
      for (const evaluate of checkText(pending, text)) assert.doesNotThrow(evaluate, text);
    }
  }
  for (const evaluate of checkText(ctx, "李总已接替张总。")) assert.doesNotThrow(evaluate);
});

test("T6 a correction must link the prior value of the same measure, never a rate or another balance", async (t) => {
  const h = setUp(t);
  h.set(workspace, original(samples.sales, "ledger"));
  h.set(mailbox, letter(samples.correction, "correct"));
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const raw = {
    summary: "原结算重复统计",
    refs: [1, 2, 3],
    unknowns: [],
    calculations: [],
    links: [{ left: 3, right: 1, relation: "correction", why: "更正重复统计的数值" }],
  };
  const old = m.facts[1],
    rate = m.facts[2];
  assert.equal(rate.claim.value, "10%");
  assert.throws(() => analyze(ctx, raw), /原值|口径|指标|单位/);
  for (const [attribute, value, quote] of [
    ["营业额", "200万元", "营业额200万元。"],
    ["应收款", "1200万元", "应收款1200万元。"],
  ]) {
    const f = { ...old, claim: { ...old.claim, attribute, value, quote } };
    const scope = { ...ctx, matter: { ...m, facts: [m.facts[0], old, f] } };
    assert.throws(() => analyze(scope, raw), /原值|口径|指标|单位/, quote);
  }
});

test("T6 explicit base and rate corrections recompute even when the model omits formulas", async (t) => {
  const h = setUp(t);
  h.set(workspace, original(samples.sales, "ledger"));
  const raw = {
    summary: "核对原结算与现在",
    refs: [1, 2, 3],
    unknowns: [],
    calculations: [],
    links: [{ left: 2, right: 1, relation: "revision", why: "核对变更前后数值" }],
  };
  for (const text of [samples.correction, samples.refund]) {
    h.set(mailbox, letter(text, "updated"));
    await h.run();
    const m = matters(h.db, noon)[0];
    const ctx = h.docs.context(m, noon);
    const result = analyze(ctx, raw).calculations.join("\n");
    assert.match(result, /1200万元 − 980万元 = 220万元/);
    assert.match(result, /1200万元 × 10% = 120万元/);
    assert.match(result, /980万元 × 10% = 98万元/);
    assert.match(result, /120万元 − 98万元 = 22万元/);
    const unrelated = {
      ...ctx,
      matter: {
        ...m,
        facts: m.facts.map((f, i) =>
          i !== 2
            ? f
            : { ...f, claim: { ...f.claim, attribute: "税率", quote: "另一项税率按成本的10%计算。" } }
        ),
      },
    };
    assert.doesNotMatch(analyze(unrelated, raw).calculations.join("\n"), /10%/);
    assert.throws(
      () =>
        analyze(unrelated, { ...raw, calculations: [{ label: "更正后", op: "percent", left: 1, right: 3 }] }),
      /基数|口径|指标/
    );
  }
});
test("T1 changing an open question to a decision is not a revision of two quantitative measures", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const open = m.facts.find((f) => f.claim.kind === "open")!;
  const input = m.facts.find((f) => f.claim.value === "12人")!;
  const answer = { ...input, claim: { ...input.claim, quote: samples.answer, kind: "decision" as const } };
  const raw = {
    summary: "本人确认按正式12人上报",
    refs: [1, 2],
    unknowns: [],
    calculations: [],
    links: [{ left: 1, right: 2, relation: "revision", why: "从待定变为本期已答复" }],
  };
  const evaluate = (prior: typeof open) => analyze({ ...ctx, matter: { ...m, facts: [prior, answer] } }, raw);
  assert.equal(evaluate(open).links[0].relation, "revision");
  const ask = m.facts.find((f) => f.claim.kind === "request")!;
  assert.deepEqual(evaluate({ ...ask, claim: { ...ask.claim, value: "15人" } }).calculations, []);
});
test("T6 a concluded prior-period record proves its own action but cannot identify its operator", async (t) => {
  const h = setUp(t);
  h.set(workspace, original(samples.last));
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const source = m.facts[0];
  const evaluate = (quote: string, text: string) =>
    checkText(
      {
        ...ctx,
        matter: { ...m, facts: [{ ...source, claim: { ...source.claim, quote } }] },
      },
      text
    );
  for (const run of evaluate("上报10人，已办结。", "三季度记录显示已上报10人。")) assert.doesNotThrow(run);
  for (const [quote, text] of [
    ["上报10人，已办结。", "本人已上报10人。"],
    ["待上报10人，已办结其他手续。", "已上报10人。"],
    ["已回复按10人上报，已办结。", "已上报10人。"],
    ["上报10人，附件已办结。", "已上报10人。"],
    ["上报10人。另一项工作已办结。", "已上报10人。"],
  ])
    for (const run of evaluate(quote, text)) assert.throws(run, /不能表示已经/);
});

test("T3 a second request with the same label cannot supply the due date or reply anchor", async (t) => {
  const h = setUp(t);
  h.set(mailbox, letter());
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const base = m.facts[0];
  const quote = "陈澈，请周三前回复确认通知标题。另请周五前回复确认投递日期。";
  const facts = ["通知标题", "投递日期"].map((value, i) => ({
    ...base,
    view: { ...base.view, id: "ask" + i },
    original: { ...base.original, text: quote },
    claim: { ...base.claim, value, quote, start: 0, end: quote.length, attribute: "确认" },
  }));
  const two = { ...ctx, matter: { ...m, facts } };
  const evaluate = (due: string, target: number) =>
    judge(two, empty, {
      conclusion: "两件需要确认的事",
      refs: [1, 2],
      reasons: [],
      actions: [
        {
          kind: "draft",
          request: 1,
          refs: [1, 2],
          target,
          title: "确认通知标题",
          why: "收到直接要求",
          due,
          priority: "high",
          cost: "low",
          risk: "",
          options: [],
        },
      ],
    });
  assert.equal(evaluate("周三前", 1).candidates.length, 1);
  assert.throws(() => evaluate("周五前", 1), /期限/);
  assert.throws(() => evaluate("周三前", 2), /原邮件|同一请求/);
});
test("T1 a missing receipt is neither a claim of completion nor evidence of one", async (t) => {
  const h = setUp(t);
  h.set(mailbox, letter());
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const task = m.facts.find((f) => f.claim.subject === "周南")!;
  for (const [gap, claim] of [
    ["材料中缺少上传完成记录和正式上报回执。", "周南已上传。"],
    ["实际上报完成情况也缺回执依据。", "本批上报已完成。"],
    ["缺乏周南已上传附件的证据。", "周南已上传。"],
    ["上传完成与否尚无记录。", "附件已上传。"],
    ["附件由周南负责，但是否已上传未见记录。", "附件已上传。"],
    ["是否已实际完成上报也缺少回执依据。", "本批已实际完成上报。"],
  ]) {
    for (const evaluate of checkText(ctx, gap)) assert.doesNotThrow(evaluate, gap);
    const source = { ...task, claim: { ...task.claim, kind: "result" as const, quote: gap } };
    for (const evaluate of checkText({ ...ctx, matter: { ...m, facts: [source] } }, claim))
      assert.throws(evaluate, /不能表示已经/, gap);
  }
  for (const text of [
    "周南上传完成，缺少回执。",
    "本批上报完成但缺少回执。",
    "正式上报已完成且缺少记录。",
    "未见回执但周南已上传附件。",
    "缺少记录，仍可认定上报完成。",
    "没有收到答复但实际上报已完成。",
  ])
    for (const evaluate of checkText(ctx, text)) assert.throws(evaluate, /不能表示已经/, text);
});

test("A reply can establish the intended scope without becoming a filing receipt", async (t) => {
  const h = setUp(t);
  h.seed();
  h.set(sent, reply());
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const evaluate = (conclusion: string) =>
    judge(ctx, empty, { conclusion, refs: m.facts.map((_, i) => i + 1), reasons: [], actions: [] });
  assert.doesNotThrow(() => evaluate("本人已在回复中明确按正式12人上报。"));
  assert.doesNotThrow(() => evaluate("口径已由同一次回复确定。"));
  assert.throws(() => evaluate("本人已在回复中明确已提交。"), /不能表示已经提交/);
  assert.throws(() => evaluate("本人已在回复中说明本批已上报。"), /不能表示已经上报/);
});
