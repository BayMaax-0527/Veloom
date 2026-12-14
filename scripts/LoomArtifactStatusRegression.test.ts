import assert from "node:assert/strict";
import test from "node:test";
import { confirmedProgress } from "../packages/context-loom/src/core/ArtifactStatus.js";
import { key, type StoredOriginal } from "../packages/context-loom/src/core/Contracts.js";
import type { Claim, Observation } from "../packages/context-loom/src/core/Evidence.js";
import { draftRequest, prioritize, validateDraft } from "../packages/context-loom/src/core/Preview.js";
import {
  judge,
  judgeRequest,
  type Analysis,
  type Context,
} from "../packages/context-loom/src/core/Reasoning.js";
import { noon, original, owner, workspace } from "./fixtures/CoreSamples.js";

const scope = { topic: "月度库存表", period: "2026年12月", group: "运营组" };
function fact(subject: string, quote: string, kind: Claim["kind"] = "fact"): Observation {
  const id = key(subject, quote);
  const o: StoredOriginal = { ...original(quote, "来源" + id), ...workspace, collected: noon, id };
  const claim: Claim = {
    ...scope,
    subject,
    quote,
    kind,
    value: quote,
    attribute: "收集状态",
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
      when: o.when,
      title: o.title,
      locator: o.locator,
      positions: [o.locator],
    },
  };
}

function collection() {
  const facts = [
    fact(owner.name, owner.name + "，请汇总月度库存表并分析差异。", "request"),
    fact("物流部", "物流部尚未提交月度库存表。"),
    fact("仓储部", "仓储部月度库存表仍未交。"),
    fact("财务部", "财务部月度库存表的统计口径待澄清。", "open"),
  ];
  const ctx: Context = {
    matter: { ...scope, facts, id: key("stock") },
    at: noon,
    me: owner,
    notes: [],
    coverage: [],
    decisions: [],
    rulings: [],
    documentRefs: facts.map((f) => ({
      id: "stock",
      anchor: f.view.id,
      revision: 1,
      digest: key(f.view.id),
      refs: [f.view.id],
    })),
  };
  const analysis: Analysis = {
    summary: "物流部尚未提交。",
    support: facts.map((f) => f.view.id),
    unknowns: [],
    calculations: [],
    links: [],
  };
  const plan = {
    kind: "plan",
    request: 1,
    title: "汇总月度库存表并分析差异",
    why: "核对差异。",
    refs: [1, 2, 3, 4],
    target: 0,
    cost: "high",
    priority: "high",
    risk: "",
    options: [],
    due: "",
  };
  const letters = facts.slice(1).map((f, i) => ({
    ...plan,
    kind: "document",
    cost: "low",
    title: f.claim.subject + "草稿",
    refs: [1, i + 2],
    artifact: { purpose: i === 2 ? "澄清" : "催交", fact: i + 2, focus: f.claim.subject },
  }));
  const intents = (onlyPlan = false) =>
    prioritize(
      ctx,
      analysis,
      judge(ctx, analysis, {
        refs: plan.refs,
        conclusion: "需汇总并分析。",
        reasons: [],
        actions: onlyPlan ? [plan] : [plan, ...letters],
      })
    );
  const audiences = () => intents().flatMap((i) => i.proposal.artifact?.focus ?? []);
  const writePlan = (path: string) =>
    validateDraft(
      ctx,
      intents()[0],
      {
        body: "目标　核对月度库存表。\n路径　" + path + "\n需决定　确认统计口径。\n风险　缺失材料影响分析。",
        before: "",
        after: "",
        risk: "",
      },
      analysis
    );
  return { facts, ctx, analysis, intents, audiences, writePlan };
}

test("Only a direct progress correction qualifies, never a claim that I sent a reminder", () => {
  for (const note of [
    "本人更正：市场部已经补交了。",
    "财务部统计口径已明确。",
    "工程团队已提交材料。",
    "物流部已经补交月度库存表，但尚未验收。",
    "仓储部仍未提交，物流部已补交。",
  ])
    assert.equal(confirmedProgress(note), true, note);
  for (const note of [
    "市场部尚未补交。",
    "市场部可能已补交。",
    "市场部应该已提交。",
    "市场部已补交吗？",
    "市场部已补交，待核实。",
    "市场部已补交，但是还没交齐。",
    "我觉得，市场部已经补交。",
    "请把市场部记为已补交。",
    "市场部先不要催。",
    "我已给市场部发了消息。",
    "本人已提交。",
    "市场部张三已提交。",
    "如果市场部已补交，请更新。",
    "上季度市场部已补交。",
    "市场部已提交一部分。",
    "请确认市场部已补交。",
  ])
    assert.equal(confirmedProgress(note), false, note);
});

test("A correction must identify the same department, deliverable and kind of work", () => {
  const bound = { ...scope, focus: "物流部", purpose: "催交", proof: "物流部尚未提交月度库存表。" };
  for (const note of ["物流部已经补交了。", "物流部已提交月度库存表。", "物流部已交。"])
    assert.equal(confirmedProgress(note, bound), true, note);
  for (const note of [
    "海外物流部已经补交了。",
    "物流部已补交考勤表。",
    "物流部已提交2025年12月月度库存表。",
    "物流部确认了统计口径。",
    "物流部张三已提交。",
    "我已替物流部提交月度库存表。",
  ])
    assert.equal(confirmedProgress(note, bound), false, note);
});

test("Owner correction retracts a single reminder and informs the plan without disclosing internal notes", () => {
  const s = collection();
  const [initial, old, ...unaffected] = s.intents();
  const before = draftRequest(s.ctx, s.analysis, initial);
  const note = "内部备注勿外传。本人更正：物流部已经补交了，仓储部仍未交，财务部口径待澄清。";
  s.ctx.notes = [note];
  s.analysis.summary += note;
  const input = JSON.parse(judgeRequest(s.ctx, s.analysis).input);
  assert.deepEqual(
    input.outputs.map((x: { artifact: { focus: string } }) => x.artifact.focus),
    ["仓储部", "财务部"]
  );
  for (const onlyPlan of [false, true]) {
    const [plan, ...messages] = s.intents(onlyPlan);
    assert.deepEqual(
      messages.map((i) => i.proposal.id),
      unaffected.map((i) => i.proposal.id)
    );
    assert.equal(plan.proposal.id, initial.proposal.id);
    const updated = draftRequest(s.ctx, s.analysis, plan);
    assert.notEqual(updated.hash, before.hash);
    assert.deepEqual(JSON.parse(updated.input).progress, [{ focus: "物流部", status: "已补交" }]);
    assert.doesNotMatch(updated.input, /内部备注|物流部尚未提交|本人更正/);
    for (const item of messages)
      assert.doesNotMatch(draftRequest(s.ctx, s.analysis, item).input, /物流部|内部备注|本人更正/);
  }
  assert.throws(() => draftRequest(s.ctx, s.analysis, old), /依据/);
  assert.throws(() => s.writePlan("继续催交物流部。"), /催办/);
  assert.throws(() => s.writePlan("将物流部材料计入已核验数据。"), /核验/);
  assert.equal(s.writePlan("核对物流部补交的材料，联系仓储部补交。").state, "preview");
});

test("A scoped, newer receipt changes only the matching purpose. A tentative update pauses a reminder without closing it", () => {
  const s = collection();
  const all = ["物流部", "仓储部", "财务部"];
  for (const note of [
    "海外物流部已经补交。",
    "物流部张三已提交。",
    "物流部已提交招聘计划。",
    "物流部已提交上月的月度库存表。",
    "物流部的统计口径已澄清。",
    "财务部已提交月度库存表。",
    "我已发给物流部。",
    "物流部还没有补交。",
  ]) {
    s.ctx.notes = [note];
    assert.deepEqual(s.audiences(), all, note);
  }
  s.ctx.notes = ["物流部先不要催，仓储部仍需催交。"];
  assert.deepEqual(s.audiences(), all.slice(1));
  s.ctx.notes = ["物流部可能已经补交。"];
  assert.deepEqual(s.audiences(), all.slice(1));
  assert.match(draftRequest(s.ctx, s.analysis, s.intents()[0]).input, /提交情况待核对/);
  assert.throws(() => s.writePlan("物流部已经补交。"), /尚未核实/);
  s.ctx.notes = ["财务部口径已经澄清。"];
  assert.deepEqual(s.audiences(), all.slice(0, 2));
  s.ctx.notes = [];
  const receipt = fact("物流部", "物流部已补交月度库存表，仓储部未交。", "result");
  s.facts.push(receipt);
  const when = receipt.original.when;
  receipt.original.when = "2026-10-02T00:00:00Z";
  assert.deepEqual(s.audiences(), all);
  receipt.original.when = "2027-10-02T00:00:00Z";
  assert.deepEqual(s.audiences(), all);
  receipt.original.when = when;
  for (const patch of [{ period: "去年" }, { topic: "排班表" }, { group: "门店组" }]) {
    Object.assign(receipt.claim, patch);
    assert.deepEqual(s.audiences(), all);
    Object.assign(receipt.claim, scope);
  }
  receipt.original.text = "如果" + receipt.claim.quote;
  receipt.claim.start += 2;
  receipt.claim.end += 2;
  assert.deepEqual(s.audiences(), all);
  receipt.original.text = receipt.claim.quote;
  receipt.claim.start -= 2;
  receipt.claim.end -= 2;
  assert.deepEqual(s.audiences(), all.slice(1));
  assert.match(draftRequest(s.ctx, s.analysis, s.intents()[0]).input, /物流部.*已补交/);
});

test("An independent clause cannot lend a submission or an addressee to a sibling draft", () => {
  const s = collection();
  const quote = "物流部已补交月度库存表，仓储部仍未交月度库存表。";
  s.facts[2] = fact("仓储部", quote);
  s.facts.push(fact("物流部", quote, "result"));
  const [, draft] = s.intents();
  assert.equal(draft.proposal.artifact?.focus, "仓储部");
  assert.doesNotMatch(draftRequest(s.ctx, s.analysis, draft).input, /物流部/);
});
