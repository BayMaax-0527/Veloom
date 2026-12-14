import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { matters, type Observation } from "../packages/context-loom/src/core/Evidence.js";
import { analyze } from "../packages/context-loom/src/core/Reasoning.js";
import { setUp, letter } from "./fixtures/CoreHarness.js";
import { mailbox, noon, original, samples, workspace } from "./fixtures/CoreSamples.js";

// Day 6 of a live ordinary-model replay put the name on the subject of a
// correction and the time marker on its attribute. Keep this split in the test.
async function scenario(t: TestContext) {
  const h = setUp(t);
  h.set(workspace, original(samples.sales, "ledger"));
  h.set(mailbox, letter(samples.correction, "notice"));
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  function observe(value: string, subject: string, attribute: string, quote: string) {
    const base = m.facts.find((f) => f.claim.value === value)!;
    return {
      ...base,
      claim: { ...base.claim, subject, attribute, quote },
      view: { ...base.view, subject, attribute, quote },
    };
  }
  const sales = "结算营业额1200万元，分成按营业额的10%计算。";
  const correction = "财务核定同期重复统计，原营业额1200万元应更正为980万元。";
  const prior = observe("1200万元", "结算营业额", "结算营业额", sales);
  const current = observe("980万元", "原营业额", "更正后金额", correction);
  const pct = observe("10%", "分成", "计算口径", sales);
  function compare(
    a: Observation,
    b: Observation,
    rate = pct,
    explicit = false,
    summary = "财务核定原结算重复统计，应更正。"
  ) {
    return analyze(
      { ...ctx, matter: { ...m, facts: [a, rate, b] } },
      {
        summary,
        refs: [1, 2, 3],
        unknowns: [],
        links: [{ left: 1, right: 3, relation: "correction", why: "同期重复统计，原值有误。" }],
        calculations: explicit
          ? [
              { label: "结算差额", op: "difference", left: 1, right: 3 },
              { label: "按原值复算", op: "percent", left: 1, right: 2 },
              { label: "更正后复算", op: "percent", left: 3, right: 2 },
            ]
          : [],
      }
    );
  }
  return { observe, prior, current, pct, compare, correction, sales };
}

test("T6 a generic amount field with an explicitly named subject supports correction and dependent percentages", async (t) => {
  const { compare, prior, current, pct, observe, sales } = await scenario(t);
  for (const a of [prior, observe("1200万元", "结算营业额", "原金额", sales)]) {
    for (const explicit of [true, false]) {
      const result = compare(a, current, pct, explicit);
      assert.equal(result.links[0].relation, "correction");
      assert.equal(result.calculations.length, 4);
      const arithmetic = result.calculations.join("\n");
      assert.match(arithmetic, /1200万元 − 980万元 = 220万元/);
      assert.match(arithmetic, /1200万元 × 10% = 120万元/);
      assert.match(arithmetic, /980万元 × 10% = 98万元/);
      assert.match(arithmetic, /120万元 − 98万元 = 22万元/);
    }
  }
  assert.throws(() => compare(prior, current, pct, true, "分成差额220万元。"), /数字/);
});

test("T6 generic labels cannot merge different subjects, scopes or unattached amounts", async (t) => {
  const { compare, current, prior, observe, correction, sales } = await scenario(t);
  for (const name of ["应收款", "成本", "其他渠道营业额", "预估营业额"]) {
    const other = observe("1200万元", name, "原金额", name + "1200万元。");
    assert.throws(() => compare(other, current), /指标/, name);
  }
  const old = observe("1200万元", "结算营业额", "金额", sales);
  for (const [subject, quote] of [
    ["财务", correction],
    ["营业额", "营业额已核对，原成本1200万元应更正为980万元。"],
    ["营业额", "营业额和原成本1200万元应更正为980万元。"],
    ["营业额", "预计营业额1200万元应更正为980万元。"],
    ["原营业额", "原营业额1200万元，原成本1200万元应更正为980万元。"],
    ["原营业额", "原营业额1200万元与成本1200万元应更正为980万元。"],
    ["原营业额", "原营业额1200万元应更正为980万元或970万元。"],
  ]) {
    const candidate = observe("980万元", subject, "更正后金额", quote);
    assert.throws(() => compare(old, candidate), /指标|未定/, quote);
    assert.throws(() => compare(prior, candidate), /指标|未定/, quote);
  }
  assert.throws(() => compare(prior, observe("980万元", "原营业额", "成本", correction)), /指标/);
});

test("T6 matching quantity with generic fields retains the original unit, value, base and direction checks", async (t) => {
  const { compare, observe, current, prior, pct, correction } = await scenario(t);
  const other = observe("10%", "分成", "计算口径", "分成按成本的10%计算。");
  assert.throws(() => compare(prior, current, other, true), /基数/);
  assert.equal(compare(prior, current, other).calculations.length, 1);
  const wrong = observe("980万元", "原营业额", "更正后金额", correction.replace("1200", "1300"));
  assert.throws(() => compare(prior, wrong), /原值/);
  const wrongUnit = {
    ...current,
    claim: { ...current.claim, value: "980元", quote: correction.replace("980万", "980") },
  };
  assert.throws(() => compare(prior, wrongUnit), /单位/);
  const swapped = { ...current, claim: { ...current.claim, value: "1200万元" } };
  assert.throws(() => compare(prior, swapped, pct, true), /正确值|指标/);
});
