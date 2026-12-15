import assert from "node:assert/strict";
import test from "node:test";
import {
  type Binding,
  type Original,
  type StoredOriginal,
  key,
} from "../packages/context-loom/src/core/Contracts.js";
import type { Claim, Observation } from "../packages/context-loom/src/core/Evidence.js";
import {
  authorityFor,
  lacksBasis,
  obligation,
  replied,
  requested,
  resolvedByAuthority,
} from "../packages/context-loom/src/core/Obligations.js";
import { draftRequest, prioritize, validateDraft } from "../packages/context-loom/src/core/Preview.js";
import {
  type Candidate,
  type Context,
  judge,
  judgeRequest,
} from "../packages/context-loom/src/core/Reasoning.js";
import { letter, reply } from "./fixtures/CoreHarness.js";
import { mailbox, noon, original, owner, samples, sent, workspace } from "./fixtures/CoreSamples.js";
import { decisionOptions } from "./fixtures/CoreReplay.js";

const scope = { topic: "专项复核", period: "2026年四季度", group: "运营组" };
const analysis = { summary: "", support: [], links: [], unknowns: [], calculations: [] };
function observation(
  binding: Binding,
  source: Original,
  kind: Claim["kind"],
  value: string,
  attribute: string,
  subject = "",
  quote = source.text
): Observation {
  const start = source.text.indexOf(quote);
  assert.ok(start >= 0 && quote.includes(value) && quote.includes(subject));
  const claim = {
    ...scope,
    subject,
    attribute,
    value,
    quote,
    effective: "",
    kind,
    start,
    end: start + quote.length,
  };
  const stored: StoredOriginal = {
    ...binding,
    ...source,
    title: scope.group + " " + scope.period + " " + scope.topic,
    id: source.origin,
    collected: noon,
  };
  if (binding.category === "workspace") stored.title = source.title;
  return {
    claim,
    original: stored,
    alternatives: [],
    view: {
      ...claim,
      id: key(stored.id, attribute, value),
      source: binding.source,
      type: kind,
      origin: stored.id,
      version: source.version,
      when: source.when,
      actor: source.actor,
      title: stored.title,
      locator: source.locator,
      positions: [source.locator],
    },
  };
}
const ask = (text: string, value: string, attribute = "人数", id = "ask") =>
  observation(mailbox, letter(text, id), "request", value, attribute, owner.name);
const answer = (text: string, value: string, attribute = "回复") =>
  observation(sent, reply(text), "result", value, attribute);
const ruling = (text: string, value: string, attribute = "人数") =>
  observation(workspace, original(text, "决定"), "decision", value, attribute);
function context(...facts: Observation[]): Context {
  return {
    matter: { ...scope, id: "sample", facts },
    me: owner,
    at: noon,
    decisions: [],
    rulings: [],
    notes: [],
    coverage: [
      {
        category: "sent",
        source: sent.source,
        label: "已发",
        status: "complete",
        from: "2026-11-30T00:00:00Z",
        until: noon,
        received: 1,
        processed: 1,
        blocks: 1,
        gaps: [],
      },
    ],
  };
}
const candidate = (kind: Candidate["kind"], request = 1, refs = [1]): Candidate => ({
  title: "请求核对",
  why: "核对本人收到的请求",
  kind,
  request,
  refs,
  target: kind === "draft" ? request : 0,
  priority: "high",
  cost: "low",
  due: "",
  options: kind === "decision" ? decisionOptions : [],
  risk: "",
});
function card(ctx: Context, ...actions: Candidate[]) {
  const judgment = judge(ctx, analysis, { conclusion: "核对依据", refs: [1], actions, reasons: [] });
  return prioritize(ctx, analysis, judgment);
}

test("A named open decision survives a blanket dismissal without becoming an action", () => {
  const line = "评审纪要，候补是否计入本批上报人数尚未决定，由陈澈决定。";
  const question = "候补是否计入本批上报人数";
  const pending = question + "尚未决定，待陈澈明确。";
  const source = original("例会。" + line + "附件由周南负责。", "minutes");
  const open = observation(workspace, source, "open", "尚未决定", question, owner.name, line);
  const other = observation(workspace, source, "request", "附件", "负责事项", "周南", "附件由周南负责。");
  const ctx = context(open, other);
  const a = { ...analysis, support: [open.view.id, other.view.id], unknowns: [pending] };
  const raw = {
    conclusion: "口径待核，附件由周南负责，当前无需陈澈处理。",
    refs: [1, 2],
    reasons: ["未见附件完成回执。", "无需本人处理。"],
    actions: [],
  };
  const j = judge(ctx, a, raw);
  assert.equal(j.conclusion, pending);
  assert.deepEqual(j.reasons, ["未见附件完成回执。"]);
  assert.ok(j.support.includes(open.view.id));
  assert.deepEqual(j.candidates, []);
  assert.deepEqual(prioritize(ctx, a, j), []);
  assert.deepEqual(JSON.parse(judgeRequest(ctx, a).input).myRequests, []);
  // Explicitly limited statements about other work must keep their meaning.
  const scoped = "附件由周南负责，无需本人处理附件。";
  assert.equal(judge(ctx, a, { ...raw, conclusion: scoped, reasons: [] }).conclusion, scoped);
  for (const unknown of [
    "另外的交付是否已送达？",
    pending.replace("陈澈", "陈澈明"),
    pending + "请立即签发。",
    pending.replace("尚未决定", "已获批准"),
  ]) {
    assert.equal(judge(ctx, { ...a, unknowns: [unknown] }, raw).conclusion, raw.conclusion, unknown);
  }
  assert.equal(judge({ ...ctx, decisions: ["按正式人数上报"] }, a, raw).conclusion, raw.conclusion);
  assert.equal(
    judge(context(open, other, ruling("新口径已获批准。", "已获批准")), a, raw).conclusion,
    raw.conclusion
  );
});

test("Only direct, complete evidence of an outstanding personal decision can change an idle summary", () => {
  const issue = "选址范围";
  const line = "选址范围尚未决定，由陈澈拍板。";
  const wait = "选址范围尚未决定，待陈澈拍板。";
  const raw = { conclusion: "当前没有需要本人处理的事项。", refs: [1], reasons: [], actions: [] };
  function result(text: string, quote = text, subject = owner.name, name = owner.name) {
    const item = observation(workspace, original(text), "open", "尚未决定", issue, subject, quote);
    const ctx = { ...context(item), me: { ...owner, name } };
    return judge(ctx, { ...analysis, support: [item.view.id], unknowns: [wait] }, raw).conclusion;
  }
  assert.equal(result(line), wait);
  assert.equal(result(line, line, owner.name, "陈"), raw.conclusion);
  assert.equal(result(line.replace("陈澈", "陈澈明"), undefined, "陈澈明"), raw.conclusion);
  assert.equal(result("如果" + line), raw.conclusion);
  assert.equal(result("假设" + line, line), raw.conclusion);
  assert.equal(result(line.replace("由", "不由")), raw.conclusion);
  assert.equal(result(line.replace("。", "的说法已撤回。")), raw.conclusion);
  assert.equal(result(line.replace("陈澈", "赵若"), undefined, "赵若"), raw.conclusion);
});

test("T3 original thread with overlapping request descriptions only closes the answered list", () => {
  const quote = "陈澈，请确认正式名单按15人上报。另请确认候补名单按3人上报。";
  const first = ask(quote, "15人", "正式名单人数"),
    second = ask(quote, "3人", "候补名单人数");
  const receipt = answer("正式名单按15人上报。", "15人");
  const ctx = context(first, second, receipt);
  assert.equal(replied(ctx.matter, first), true);
  assert.equal(replied(ctx.matter, second), false);
  assert.deepEqual(JSON.parse(judgeRequest(ctx, analysis).input).answered, [1]);
  const opposite = context(first, second, answer("候补名单按3人上报。", "3人"));
  assert.equal(replied(opposite.matter, first), false);
  assert.equal(replied(opposite.matter, second), true);
});

test("T3 duplicate values in one citation keep their exact request spans and group their own deadline", () => {
  const quote = "陈澈，请周三前确认北区设备采购15台。另请周四前确认南区设备采购15台。";
  const north = ask(quote, "15台", "北区设备数量"),
    south = ask(quote, "15台", "南区设备数量");
  const date = ask(quote, "周三前", "北区设备期限");
  assert.equal(requested(north), "陈澈，请周三前确认北区设备采购15台。");
  assert.equal(requested(south), "另请周四前确认南区设备采购15台。");
  assert.notEqual(obligation(north), obligation(south));
  assert.equal(obligation(north), obligation(date));
  const ctx = context(north, south, date, answer("北区设备采购15台。", "15台"));
  assert.deepEqual(JSON.parse(judgeRequest(ctx, analysis).input).answered, [1, 3]);
  const noLabel = context(north, south, date, answer("确认15台。", "15台"));
  assert.deepEqual(JSON.parse(judgeRequest(noLabel, analysis).input).answered, []);
});

test("T3 identical numbers and attributes do not make an unrelated approval authoritative", () => {
  const request = ask(samples.ask, "15人");
  const wrong = ruling("会场批准容纳15人。", "15人");
  assert.equal(resolvedByAuthority(context(request, wrong), request), false);
  assert.equal(lacksBasis(context(request, wrong), request), true);
  const correct = ruling(samples.approved, "已批准", "批准状态");
  const ctx = context(request, wrong, correct);
  assert.equal(authorityFor(ctx, request), correct);
  const [intent] = card(ctx, candidate("draft"));
  assert.match(draftRequest(ctx, analysis, intent).input, /本批上报15人/);
  assert.doesNotMatch(draftRequest(ctx, analysis, intent).input, /会场/);
});

test("T3 a quantity-prefixed answer for another object or a negated approval is insufficient", () => {
  const request = ask(samples.ask, "15人");
  assert.ok(replied(context(request, answer("确认15人。", "15人")).matter, request));
  assert.equal(replied(context(request, answer("确认15人预订会场。", "15人")).matter, request), false);
  for (const text of ["不同意本批上报15人。", "委员会拒绝批准本批上报15人。", "尚不确定本批上报15人。"]) {
    assert.equal(authorityFor(context(request, ruling(text, "15人")), request), undefined, text);
  }
});

test("T3 a decision or reply for a sibling target or a different unit cannot discharge another request", () => {
  const quote = "陈澈，请确认北区设备采购15台。另请确认南区设备采购15台。";
  const north = ask(quote, "北区设备采购15台"),
    south = ask(quote, "南区设备采购15台");
  const approve = ruling("南区设备采购已批准15台。", "15台");
  const wrong = ruling("北区设备采购已批准15套。", "15套");
  const ctx = context(north, south, wrong, approve, answer("确认北区设备采购15套。", "15套"));
  assert.equal(authorityFor(ctx, north), undefined);
  assert.equal(authorityFor(ctx, south), approve);
  assert.equal(replied(ctx.matter, north), false);
  assert.equal(replied(ctx.matter, south), false);
  const northOnly = context(north, approve, answer("确认南区设备采购15台。", "15台"));
  assert.equal(authorityFor(northOnly, north), undefined);
  assert.equal(replied(northOnly.matter, north), false);
});

test("T3 changed amounts can answer an identified request but not another unit or a vague citation", () => {
  const quote = "陈澈，请确认试运行设备采购15台。另请确认试运行设备采购15套。";
  const pieces = ask(quote, "15台"),
    sets = ask(quote, "15套");
  const ct = context(pieces, sets, answer("试运行设备采购调整为12台。", "12台"));
  assert.equal(replied(ct.matter, pieces), true);
  assert.equal(replied(ct.matter, sets), false);
  const ambiguous = ask(quote.replace("15套", "15台"), "15台");
  const other = context(
    ambiguous,
    answer("确认15台。", "15台"),
    ruling("试运行设备采购已批准15台。", "15台")
  );
  assert.equal(replied(other.matter, ambiguous), false);
  assert.equal(authorityFor(other, ambiguous), undefined);
  assert.equal(lacksBasis(other, ambiguous), true);
});

test("T1 repeating a verification request is not independent support for its number or a choice", () => {
  const request = ask(samples.ask, "15人"),
    reminder = ask(samples.ask, "15人", "待核实", "second");
  const ctx = context(request, reminder);
  assert.deepEqual(JSON.parse(judgeRequest(ctx, analysis).input).missing, [1, 2]);
  const c = candidate("decision", 1, [1, 2]);
  c.options = [
    { text: "确认按15人", impact: "直接回复" },
    { text: "先不确认", impact: "稍后核实" },
  ];
  assert.deepEqual(card(ctx, c), []);
  const repeated = observation(mailbox, letter(samples.ask, "second"), "fact", "15人", "数量");
  assert.equal(lacksBasis(context(request, reminder, repeated), request), true);
  const excerpt = observation(
    mailbox,
    letter(samples.ask, "second"),
    "fact",
    "15人",
    "数量",
    "",
    "本批是否按15人上报"
  );
  assert.equal(lacksBasis(context(request, reminder, excerpt), request), true);
  const unrelated = observation(workspace, original("会场最多容纳15人。", "room"), "fact", "15人", "人数");
  assert.equal(lacksBasis(context(request, unrelated), request), true);
  const evidence = observation(workspace, original(samples.meeting, "decision"), "open", "尚未决定", "口径");
  const supported = context(request, reminder, evidence);
  assert.equal(lacksBasis(supported, request), false);
  const list = observation(workspace, original(samples.roster, "list"), "fact", "12人", "人员数量");
  assert.equal(lacksBasis(context(request, list), request), false);
  assert.equal(authorityFor(context(request, list), request), undefined);
  assert.equal(
    card(context(request, reminder, evidence, list), candidate("decision", 1, [1, 2, 3, 4]))[0].proposal.kind,
    "decision"
  );
});

function response(chosen: string) {
  const request = ask(samples.ask, "15人");
  const ctx = context(request);
  ctx.decisions = [chosen];
  ctx.rulings = [
    {
      proposal: "p",
      request: obligation(request),
      text: chosen,
      owner: owner.name,
      basis: [request.view.id],
    },
  ];
  const [intent] = card(ctx, candidate("draft"));
  assert.ok(intent);
  return (body: string) => validateDraft(ctx, intent, { body, before: "", after: "", risk: "" });
}

test("T1 preserving the set of quantities is insufficient when a compound sentence swaps labels", () => {
  const validate = response(decisionOptions[0].text);
  for (const body of [
    "正式3人上报且12名候补单列。",
    "正式3人上报（12名候补另列）。",
    "正式3人与候补12人分开上报。",
  ]) {
    assert.throws(() => validate(body), Error, body);
  }
  for (const body of [
    "正式12人上报且3名候补单列。",
    "正式12人上报（3名候补另列）。",
    "候补3人单列，按正式12人上报。",
  ]) {
    assert.equal(validate(body).body, body);
  }
  for (const body of [
    "正式3人上报12名候补单列。",
    "正式12人单列且候补3人上报。",
    "正式3人上报、候补12人另列。",
  ]) {
    assert.throws(() => validate(body), Error, body);
  }
  const devices = response("北区采购12台加南区采购3台，另有合同1份");
  assert.throws(() => devices("北区采购3台和南区采购12台，另有合同1份。"));
  assert.equal(devices("南区采购3台和北区采购12台，另有合同1份。").state, "preview");
  const warehouses = response("北区使用12台，南区使用3套");
  assert.throws(() => warehouses("北区使用3套，南区使用12台。"));
  assert.equal(warehouses("南区使用3套，北区使用12台。").state, "preview");
  const more = response("北区增加12台和南区增加3台");
  assert.throws(() => more("北区增加3台和南区增加12台。"));
  assert.throws(() => more("增加12台和3台。"));
  assert.equal(more("南区增加3台和北区增加12台。").state, "preview");
});

test("T1 keep accepted concise, parenthesized and space-delimited model responses compatible", () => {
  const pairs = [
    [
      "按12人上报：只计正式12人，3名候补不计入本批并另行说明。",
      "本批按 12 人上报：只计正式人员 12 人；候补 3 人不计入本批，另行说明。",
    ],
    ["按12人上报，仅计正式人员，候补3人不计入本批", "确认本批按12人上报，仅计正式人员，候补3人不计入本批。"],
    ["按15人上报，包含3名候补", "确认本批按15人上报（含3名候补）。"],
    ["按15人上报：正式12人加候补3人全部计入本批。", "本批按15人上报，正式12人和候补3人均计入。"],
  ];
  for (const [chosen, body] of pairs) assert.equal(response(chosen)(body).body, body);
});

test("T2 heading edits cannot turn a substring or an unrelated body line into a heading", () => {
  const request = ask(samples.pilot, "说明书格式调整为二级标题", "标题修改");
  const guide = observation(workspace, original(samples.guide, "说明书.md"), "fact", "60人", "说明书");
  const ctx = context(request, guide);
  const [intent] = card(ctx, { ...candidate("patch", 1, [1, 2]), target: 2 });
  const patch = (before: string, after: string) =>
    validateDraft(ctx, intent, { before, after, body: "", risk: "" });
  for (const before of ["试点人数为60人", "试点流程", samples.guide.split("\n").at(-1)!]) {
    assert.throws(() => patch(before, "## " + before), Error, before);
  }
  assert.equal(patch("# 试点流程", "## 试点流程").state, "preview");
});

test("T2 heading changes preserve Markdown text, target one real line and respect explicit scope", () => {
  const guide = observation(
    workspace,
    original(["# 试点__流程", "### 具体说明", "~~~md", "# 伪标题", "~~~", "60人"].join("\r\n"), "说明书.md"),
    "fact",
    "60人",
    "说明书"
  );
  function patch(operation: string) {
    const request = ask("陈澈，请将说明书" + operation + "调整为二级标题。", "二级标题", "标题修改");
    const ctx = context(request, guide);
    const [intent] = card(ctx, { ...candidate("patch", 1, [1, 2]), target: 2 });
    return (before: string, after: string) =>
      validateDraft(ctx, intent, { before, after, body: "", risk: "" });
  }
  const title = patch("格式");
  assert.equal(title("# 试点__流程", "## 试点__流程").state, "preview");
  assert.throws(() => title("# 试点__流程", "## 试点流程"));
  assert.throws(() => title("### 具体说明", "## 具体说明"));
  assert.throws(() => title("# 伪标题", "## 伪标题"));
  const explicit = patch("的「具体说明」");
  assert.equal(explicit("### 具体说明", "## 具体说明").state, "preview");
  assert.throws(() => explicit("# 试点__流程", "## 试点__流程"));
  assert.throws(() => patch("的「伪标题」")("# 伪标题", "## 伪标题"));
  assert.throws(() => patch("的「伪标题」")("# 试点__流程", "## 试点__流程"));
});
