import assert from "node:assert/strict";
import test from "node:test";
import { hash, type Services } from "../packages/context-loom/src/core/Contracts.js";
import { matters, responsible } from "../packages/context-loom/src/core/Evidence.js";
import { judge, analyze, disposition, type Candidate } from "../packages/context-loom/src/core/Reasoning.js";
import {
  obligation,
  replied,
  resolvedByAuthority,
  needsSentCheck,
} from "../packages/context-loom/src/core/Obligations.js";
import { draftRequest, prioritize, validateDraft } from "../packages/context-loom/src/core/Preview.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { letter, names, reply, setUp, task } from "./fixtures/CoreHarness.js";
import { capture, mailbox, noon, original, owner, samples, sent, workspace } from "./fixtures/CoreSamples.js";

test("T1 single source vs combined evidence, original location, one decision, one bounded reply, sent and zero work replay", async (t) => {
  const h = setUp(t);
  h.set(mailbox, letter());
  assert.equal((await h.run()).status, "completed");
  const initial = h.docs.list()[0];
  assert.doesNotMatch(initial.body, /候补/);
  assert.deepEqual(initial.proposals, []);
  h.set(workspace, ...names());
  assert.equal((await h.run()).status, "completed");
  const before = h.docs.list()[0];
  assert.equal(before.id, initial.id);
  assert.match(before.body, /正式12人.*候补3人/);
  assert.match(before.body, /尚未确定/);
  assert.deepEqual(
    before.proposals.map((p) => p.kind),
    ["decision"]
  );
  assert.equal(before.proposals[0].options.length, 2);
  assert.ok(before.proposals[0].options.every((o) => o.impact));
  assert.equal(before.proposals[0].due, "周三前");
  const origins = new Map(before.evidence.map((e) => [e.id, e.origin]));
  assert.ok(before.links.some((l) => origins.get(l.left) !== origins.get(l.right)));
  for (const item of before.evidence) {
    const ref = h.docs.inspect(before.id, item.id);
    assert.equal(ref.content.slice(ref.start, ref.end), item.quote);
  }
  assert.throws(() => h.docs.inspect(before.id, "invalid"), /失效/);
  const { input, result } = h.decision();
  assert.equal(result.revision, before.revision + 1);
  assert.deepEqual(h.docs.change("decide", input), result);
  assert.throws(() => h.docs.change("decide", { ...input, choice: 1 }), /编号/);
  assert.throws(() => h.docs.change("decide", { ...input, requestId: "stale" }), /版本/);
  const after = await h.run();
  assert.equal(after.status, "completed", after.issues.join());
  assert.deepEqual(
    after.calls.map((c) => c.stage),
    ["S2", "S3", "S4"]
  );
  const doc = h.docs.list()[0];
  const [draft] = doc.proposals;
  assert.equal(doc.proposals.length, 1);
  assert.equal(draft.kind, "draft");
  assert.equal(draft.state, "preview");
  assert.match(draft.target, /lead@example.test.*INBOX\/ask/);
  assert.match(draft.body, /正式12人.*3名候补/);
  assert.ok(draft.risk);
  const [p] = listTasks(h.journal, h.docs.list());
  assert.ok(!p.dispatchPreview && !p.approvalHash && !p.executionPlan && !p.linkedSessionId);
  assert.throws(() => changeTask(h.journal, { op: "complete", actionId: p.actionId }), /手动/);
  h.set(sent, reply());
  const final = await h.run();
  assert.equal(final.status, "completed", final.issues.join());
  assert.ok(!final.calls.some((c) => c.stage === "S4"));
  const done = h.docs.list()[0];
  assert.equal(done.proposals.length, 0);
  assert.match(done.conclusion, /已经回复/);
  assert.ok(done.links.length && done.decisions.length === 1);
  const digest = h.digest();
  h.advance(1800000);
  const replay = await h.run();
  assert.equal(replay.status, "completed");
  assert.equal(replay.calls.length, 0);
  assert.equal(h.digest(), digest);
});

test("T1 committee approval removes the dispute and permits the supported number in a review-only response", async (t) => {
  const h = setUp(t);
  h.set(mailbox, letter());
  h.set(workspace, original(samples.approved, "approval"), original(samples.roster, "list"));
  const run = await h.run();
  assert.equal(run.status, "completed", run.issues.join());
  const [d] = h.docs.list();
  assert.deepEqual(
    d.proposals.map((p) => p.kind),
    ["draft"]
  );
  assert.match(d.proposals[0].body, /15人.*3名/);
  const req = h.service.calls.find((r) => r.stage === "S4")!;
  const payload = JSON.parse(req.input);
  assert.match(payload.approved, /上报15人，包含3名候补/);
  assert.doesNotMatch(req.input, /12人|周南|不发群|会议室/);
  assert.deepEqual(payload.requiredAmounts, ["15人", "3人"]);
  const ctx = h.docs.context(matters(h.db, noon)[0], noon);
  const refs = ctx.matter.facts.map((_, i) => i + 1);
  const a = { summary: "", support: [], links: [], unknowns: [], calculations: [] };
  const c: Candidate = {
    kind: "draft",
    request: 1,
    target: 1,
    refs,
    due: "",
    cost: "low",
    priority: "high",
    options: [],
    title: "准备回复",
    why: "已有批准",
    risk: "",
  };
  const [intent] = prioritize(
    ctx,
    a,
    judge(ctx, a, { refs, conclusion: "已核实", actions: [c], reasons: [] })
  );
  for (const body of [
    "确认按15人上报。",
    "确认15人，3名候补另列。",
    "确认按15人上报，其中正式12人，候补3人。",
  ]) {
    assert.throws(() => validateDraft(ctx, intent, { body, before: "", after: "", risk: "" }));
  }
  assert.deepEqual(d.unknowns, []);
});

test("T2 unrelated count conflict does not suppress an authorized format-only preview, no invented path or content change", async (t) => {
  const h = setUp(t);
  h.set(mailbox, letter(samples.pilot, "pilot"));
  h.set(workspace, original(samples.guide, "说明书.md"));
  const run = await h.run();
  assert.equal(run.status, "completed", run.issues.join());
  const [doc] = h.docs.list();
  assert.match(doc.body, /40人.*60人/);
  const [p] = doc.proposals;
  assert.equal(p.kind, "patch");
  assert.equal(p.target, "说明书.md");
  assert.equal(p.risk, "", "名册披露规则不应警告无关的格式预览");
  const unavailable: Services = {
    ...h.service,
    async *read(b, opts) {
      if (b.category === "sent") throw new Error("已发送未读取");
      yield* h.service.read(b, opts);
    },
  };
  const gap = await h.run(unavailable);
  assert.equal(gap.status, "partial");
  assert.equal(gap.calls.length, 0);
  assert.equal(h.docs.list()[0].revision, doc.revision);
  assert.equal((await h.run()).calls.length, 0);
  assert.equal(h.docs.list()[0].revision, doc.revision);
  assert.equal(p.body, "− # 试点流程\n+ ## 试点流程");
  assert.throws(() =>
    h.docs.change("preview", { ...task(doc.id, doc.revision), proposal: p.id, body: "改为40人" })
  );
  const ctx = h.docs.context(matters(h.db, noon)[0], noon);
  const summary = analyze(ctx, {
    summary: "两个不同人数",
    refs: [1, 2, 3],
    unknowns: [],
    calculations: [],
    links: [{ left: 2, right: 3, relation: "conflict", why: "人数不同" }],
  });
  const a: Candidate = {
    kind: "patch",
    title: "调整标题",
    due: "",
    refs: [1, 2, 3],
    target: 3,
    request: 1,
    cost: "low",
    options: [],
    why: "原始要求",
    risk: "",
    priority: "high",
  };
  const value = { conclusion: "只调整格式", refs: [1], reasons: [], actions: [a] };
  const decision = judge(ctx, summary, value);
  const [intent] = prioritize(ctx, summary, decision);
  for (const [before, after] of [
    ["# 试点流程", "## 试点流程60人"],
    ["# 试点流程", "### 试点流程"],
    ["# 不存在", "## 不存在"],
  ]) {
    assert.throws(() => validateDraft(ctx, intent, { body: "", risk: "", before, after }));
  }
  assert.throws(() => judge(ctx, summary, { ...value, actions: [{ ...a, target: 1 }] }), /工作区/);
  h.set(workspace, original(samples.guide, "冒名.md"));
  const changed = await h.run();
  assert.equal(changed.status, "partial");
  assert.match(changed.issues.join(""), /目标文件/);
  assert.equal(listTasks(h.journal, h.docs.list()).length, 0);
});

test("T3 message text in the wrong reply, envelope, issue, thread, quote or account never closes the obligation", async (t) => {
  const h = setUp(t);
  h.seed();
  h.set(sent, reply());
  await h.run();
  const m = matters(h.db, noon)[0];
  const ask = m.facts.find((f) => f.original.category === "mail" && f.claim.subject === owner.name)!;
  const answer = m.facts.find((f) => f.original.category === "sent")!;
  assert.ok(replied(m, ask));
  const mut = (patch: Partial<typeof answer.original>, quote = answer.claim.quote) => {
    const f = {
      ...answer,
      original: { ...answer.original, text: quote, ...patch },
      claim: { ...answer.claim, start: 0, end: quote.length, quote, value: quote },
    };
    return replied({ ...m, facts: [ask, f] }, ask);
  };
  for (const text of [
    samples.other,
    "收到",
    "会议室我已经订好，能坐15人。",
    "稍后回复。\n> " + samples.answer,
    "已经订好。\n--\n" + samples.answer,
    "还没有决定按12人上报。",
    "是否按15人上报？",
  ]) {
    assert.equal(mut({}, text), false, text);
  }
  assert.equal(mut({ domain: "personal" }), false);
  assert.equal(mut({ actor: "someone@example.test" }), false);
  assert.equal(mut({ account: "another@example.test" }), false);
  assert.equal(mut({ source: "sent:another" }), false);
  assert.equal(mut({ when: "2026-11-01T00:00:00Z" }), false);
  for (const patch of [{ sentBySelf: false }, { replyTo: "<other>" }, { recipient: "other@example.test" }]) {
    assert.equal(mut({ mail: { ...answer.original.mail!, ...patch } }), false);
  }
  const other = { ...ask, claim: { ...ask.claim, quote: "请确认会场是否已安排。", attribute: "会场" } };
  assert.equal(replied(m, other), false);
  const wrong = {
    ...answer,
    original: { ...answer.original, mail: { ...answer.original.mail!, replyTo: "<other>" } },
  };
  const ctx = { ...h.docs.context(m, noon), matter: { ...m, facts: [ask, wrong] } };
  const a = { summary: "", support: [], links: [], unknowns: [], calculations: [] };
  for (const conclusion of ["本人已回复本次要求。", "已由本人回复。", "本人已于12月8日回复确认。"]) {
    assert.throws(() => judge(ctx, a, { refs: [1, 2], conclusion, actions: [], reasons: [] }), /回复|原邮件/);
  }
});

test("T3 unknown self, CC, incomplete sent coverage and new requests have independent outcomes", async (t) => {
  const h = setUp(t);
  h.seed();
  h.set(mailbox, letter(samples.ask, "cc", false));
  assert.equal((await h.run()).status, "completed");
  assert.deepEqual(h.docs.list()[0].proposals, []);
  h.set(mailbox, letter());
  h.configure([mailbox, sent, workspace], { ...owner, name: "" });
  await h.run();
  assert.deepEqual(h.docs.list()[0].proposals, []);
  h.configure([mailbox, sent, workspace]);
  const incomplete: Services = {
    ...h.service,
    async *read(b, options) {
      if (b.category === "sent") throw new Error("已发送超时");
      yield* h.service.read(b, options);
    },
  };
  assert.equal((await h.run(incomplete)).status, "partial");
  assert.ok(h.docs.list()[0].links.length);
  assert.deepEqual(h.docs.list()[0].proposals, []);
  const pending = h.docs.list()[0];
  assert.match(pending.conclusion, /已发送.*无法确认是否已回复/);
  assert.doesNotMatch(pending.conclusion + pending.reasons.join(""), /仍需|只需|尽快|必须回复/);
  assert.equal(h.journal.coverage().find((c) => c.source === sent.source)?.status, "failed");
  assert.equal((await h.run()).status, "completed");
  assert.equal(h.docs.list()[0].proposals[0].kind, "decision");
  h.set(sent, reply());
  await h.run();
  assert.deepEqual(h.docs.list()[0].proposals, []);
  h.set(mailbox, letter(), letter(samples.ask, "second"));
  await h.run();
  assert.equal(h.docs.list()[0].proposals.length, 1);
  assert.equal(h.docs.list()[0].proposals[0].kind, "decision");
});

test("T3 domain, named team, period and insufficient context are independent, input order does not change support", async (t) => {
  const personal = { ...capture, source: "capture:personal", domain: "personal" as const };
  const h = setUp(t, [workspace, mailbox, sent, personal]);
  h.seed();
  h.set(
    workspace,
    original(samples.last, "prior"),
    original(samples.roster.replace("运营组", "研发组"), "namesake")
  );
  h.set(personal, original(samples.roster, "personal"));
  const first = await h.run();
  assert.equal(first.status, "completed");
  assert.equal(h.docs.list().length, 4);
  const current = h.docs.list().find((d) => d.evidence[0]?.source === mailbox.source)!;
  assert.doesNotMatch(current.body, /12人|3人|10人/);
  assert.ok(h.docs.list().every((d) => !d.proposals.length));
  h.set(workspace, ...h.sources.get(workspace.source)!.reverse());
  h.configure([personal, mailbox, workspace, sent]);
  assert.equal((await h.run()).calls.length, 0);
  assert.equal(hash({ a: 1, b: { x: 2, y: 3 } }), hash({ b: { y: 3, x: 2 }, a: 1 }));
  assert.notEqual(hash([1, 2]), hash([2, 1]));
});

test("T3 duplicate representations of one original have one vote and independently revocable positions", async (t) => {
  const h = setUp(t, [workspace, capture]);
  const originalFile = original(samples.roster, "a");
  h.set(workspace, originalFile);
  h.set(capture, { ...originalFile, locator: "copy", object: "b" });
  const result = await h.run();
  assert.equal(result.status, "completed");
  assert.equal(result.calls.filter((c) => c.stage === "S1").length, 1);
  assert.ok(h.journal.coverage().every((c) => c.blocks === 1 && c.processed === 1));
  const [d] = h.docs.list();
  assert.equal(d.evidence.length, 2);
  assert.ok(d.evidence.every((e) => e.positions.length === 2));
  h.configure([workspace]);
  assert.equal(h.docs.list().length, 0);
  await h.run();
  assert.ok(h.docs.list()[0].evidence.every((e) => e.positions.length === 1));
});

test("T6 critical obligations have no artificial cutoff, ordinary news is silent, high review cost becomes a plan", async (t) => {
  const h = setUp(t);
  h.set(mailbox, ...Array.from({ length: 8 }, (_, i) => letter(samples.ask, "notice" + i)));
  h.set(workspace, ...names());
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const facts = m.facts.flatMap((f, i) => (responsible(f, ctx.me) ? [i + 1] : []));
  const analysis = { summary: "", support: [], links: [], calculations: [], unknowns: [] };
  const actions = facts.map(
    (request, i): Candidate => ({
      request,
      kind: "todo",
      title: "本人现场核对",
      why: "现场需要本人",
      target: 0,
      refs: [request],
      cost: "low",
      options: [],
      risk: "",
      priority: i === 7 ? "low" : "critical",
      due: "",
    })
  );
  const refs = [facts[0]];
  const value = { conclusion: "现场核对", refs, reasons: [], actions: [...actions, actions[0]] };
  const results = prioritize(ctx, analysis, judge(ctx, analysis, value), true);
  assert.equal(results.length, 7);
  assert.ok(results.every((i) => i.proposal.priority === "critical"));
  const costly: Candidate = { ...actions[0], kind: "draft", cost: "high", target: refs[0] };
  const [result] = prioritize(ctx, analysis, judge(ctx, analysis, { ...value, actions: [costly] }));
  assert.equal(result.proposal.kind, "plan");
  assert.throws(() => judge(ctx, analysis, { ...value, actions: [{ ...costly, due: "周日" }] }), /期限/);
  assert.throws(
    () => judge(ctx, analysis, { ...value, actions: [{ ...costly, request: 2, refs: [2] }] }),
    /责任人/
  );
});

test("T6 numeric correction vs subsequent event, retained version and out-of-scope calculations", async (t) => {
  const h = setUp(t);
  h.set(workspace, original(samples.sales, "ledger"));
  await h.run();
  h.set(mailbox, letter(samples.correction, "correct"));
  await h.run();
  const [d] = h.docs.list();
  assert.match(d.body, /更正为980万元/);
  assert.match(d.body, /1200万元 − 980万元 = 220万元/);
  assert.match(d.body, /980万元 × 10% = 98万元/);
  assert.match(d.body, /120万元 − 98万元 = 22万元/);
  assert.ok(d.links.some((l) => l.relation === "correction"));
  assert.equal(d.proposals.length, 0);
  const corrected = h.docs.context(matters(h.db, noon)[0], noon);
  const raw = {
    summary: "财务确认原结算重复统计",
    refs: [1, 2],
    unknowns: [],
    calculations: [],
    links: [{ left: 2, right: 1, relation: "revision", why: "原营业额重复统计，现已更正" }],
  };
  assert.equal(analyze(corrected, raw).links[0].relation, "correction");
  const originalClaim = corrected.matter.facts[0].claim;
  const incorrect = {
    ...corrected,
    matter: {
      ...corrected.matter,
      facts: corrected.matter.facts.map((f, i) =>
        i === 0 ? { ...f, claim: { ...originalClaim, value: "1200万元" } } : f
      ),
    },
  };
  assert.throws(() => analyze(incorrect, raw), /正确值/);
  const analysis = analyze(corrected, raw);
  assert.throws(
    () =>
      judge(corrected, analysis, { conclusion: "分成差额220万元", refs: [1, 2], reasons: [], actions: [] }),
    /数字/
  );
  h.set(mailbox, letter(samples.refund, "return"));
  await h.run();
  const [later] = h.docs.list();
  assert.match(later.body, /原结算1200万元正确/);
  assert.ok(later.links.some((l) => l.relation === "revision"));
  assert.equal(h.docs.history(later.id).length, 3);
  const ctx = h.docs.context(matters(h.db, noon)[0], noon);
  const basic = {
    summary: "变化",
    refs: [1, 2, 3],
    links: [{ left: 2, right: 1, relation: "correction", why: "错用" }],
    calculations: [],
    unknowns: [],
  };
  assert.throws(() => analyze(ctx, basic), /后来/);
  assert.throws(() => analyze(ctx, { ...basic, refs: [4] }), /编号/);
  assert.throws(() => analyze(ctx, { ...basic, summary: "已更正为880万元" }), /数字/);
  assert.throws(
    () => analyze(ctx, { ...basic, links: [{ left: 1, right: 1, relation: "support", why: "自指" }] }),
    /两端/
  );
});
test("T1 ask alone never becomes an invented choice, unsupported upload or unsupported confirmation", async (t) => {
  const h = setUp(t);
  h.set(mailbox, letter());
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const basic = { summary: "本次确认请求", refs: [1, 2], links: [], unknowns: [], calculations: [] };
  assert.throws(() => analyze(ctx, { ...basic, summary: "附件已由周南上传" }), /分工/);
  assert.throws(() => analyze(ctx, { ...basic, summary: "周南已经上传附件" }), /分工/);
  const analysis = analyze(ctx, basic);
  const confirm: Candidate = {
    kind: "decision",
    request: 1,
    target: 0,
    refs: [1, 2],
    priority: "high",
    title: "是否确认按15人上报",
    due: "",
    why: "对方要求确认",
    cost: "low",
    risk: "",
    options: [
      { text: "确认按15人", impact: "直接回复" },
      { text: "先不确认", impact: "稍后再回复" },
    ],
  };
  const value = { conclusion: "需核实口径", refs: [1], reasons: [], actions: [confirm] };
  assert.deepEqual(judge(ctx, analysis, value).candidates, []);
  const direct = judge(ctx, analysis, {
    ...value,
    actions: [{ ...confirm, target: 1, kind: "draft", options: [] }],
  });
  assert.deepEqual(prioritize(ctx, analysis, direct), []);
  for (const kind of ["todo", "plan"]) {
    const disguised = judge(ctx, analysis, { ...value, actions: [{ ...confirm, kind, options: [] }] });
    assert.deepEqual(disguised.candidates, [], "缺资料不能变成 " + kind);
  }
  assert.throws(() => judge(ctx, analysis, { ...value, reasons: ["附件已由周南上传"] }), /分工/);
  assert.throws(() => judge(ctx, analysis, { ...value, reasons: ["下周六上报"] }), /时间/);
});

test("T1 bounded reply prohibits guesses, disclosure, execution, promises and a substituted recipient", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  h.decision();
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const a = { summary: "待审答复", support: [], links: [], calculations: [], unknowns: [] };
  const refs = m.facts.map((_, i) => i + 1);
  const c: Candidate = {
    kind: "draft",
    priority: "high",
    title: "准备答复",
    why: "本人拍板",
    request: 1,
    target: 1,
    refs,
    cost: "low",
    due: "",
    options: [],
    risk: "",
  };
  const j = judge(ctx, a, { conclusion: "等待审阅", refs, reasons: [], actions: [c] });
  const [intent] = prioritize(ctx, a, j);
  const valid = "本批按正式12人上报，3名候补单列。";
  const result = (body: string) => ({ body, risk: "", before: "", after: "" });
  assert.equal(validateDraft(ctx, intent, result(valid)).body, valid);
  const input = JSON.parse(draftRequest(ctx, a, intent).input);
  assert.deepEqual(input.requiredAmounts, ["12人", "3人"]);
  assert.doesNotMatch(JSON.stringify(input), /15人|周南|实名名册不发群/);
  assert.throws(
    () => validateDraft(ctx, intent, result("本批按12人上报，仅正式12人计入，候补不计入。")),
    /3人/
  );
  assert.ok(intent.proposal.risk, "真实要求涉及受限名册，不能因模型漏标而静默");
  for (const invalid of [
    "本批按正式3人上报，12名候补单列。",
    "本批按3人上报，另有12名候补单列。",
    "本批按候补3人上报，正式12名单列。",
    valid + "实名名册不在群内发送。",
    valid + "实名名册不发群。",
    "本批按正式15人上报，3名候补单列。",
    "本批上报12人，包含3名候补。",
    "本批按12位上报。",
    "按12元上报，3名候补单列。",
    "确认12人，3名候补单列，另有15人已确定。",
    ...[
      "周三前补齐材料。",
      "周南负责。",
      "已提交。",
      "我会再确认。",
      "名单如下。",
      "陈澈",
      "[姓名]",
      "a@test.example",
      "周五前回复。",
    ].map((s) => valid + s),
  ])
    assert.throws(() => validateDraft(ctx, intent, result(invalid)), Error, invalid);
  assert.throws(() => validateDraft(ctx, { ...intent, target: m.facts.at(-1) }, result(valid)), /对象/);
});

test("T4 three independent milestones, formal change and conjecture use the same rule regardless of channel", async (t) => {
  const h = setUp(t, [workspace, mailbox, sent]);
  h.set(workspace, original(samples.dates, "budget"));
  h.set(mailbox, letter(samples.delay, "date-change"));
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const due = m.facts.find((f) => f.original.category === "mail")!;
  const prior = m.facts.find((f) => f.original.category === "workspace")!;
  const c = { ...ctx, matter: { ...m, facts: [prior, due] } };
  const analysis = {
    summary: "周五部门上报，周四复核，周三集团签发已改至下周一",
    refs: [1, 2],
    links: [{ left: 1, right: 2, relation: "revision", why: "同一节点正式改期" }],
    unknowns: [],
    calculations: [],
  };
  assert.equal(analyze(c, analysis).links[0].relation, "revision");
  const guess = { ...due, claim: { ...due.claim, quote: samples.guess, value: "下周一" } };
  for (const kind of ["fact", "idea", "decision", "change"] as const) {
    const alt = { ...guess, claim: { ...guess.claim, kind } };
    const changed = { ...c, matter: { ...m, facts: [prior, alt] } };
    assert.throws(() => analyze(changed, analysis), /未定/);
  }
  assert.throws(() => analyze(c, { ...analysis, summary: "周日开会" }), /数字或时间/);
});

test("T5 appointment status follows the source date and cannot replace an incumbent early", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original(samples.newRole));
  await h.run();
  const m = matters(h.db, noon)[0];
  const base = m.facts[0];
  assert.equal(disposition(base, noon), "原文");
  for (const [effective, at] of [
    ["下周一起", "2026-12-13T16:00:00.000Z"],
    ["明日起", "2026-12-07T16:00:00.000Z"],
    ["下月", "2026-12-31T16:00:00.000Z"],
    ["2026年12月13日", "2026-12-12T16:00:00.000Z"],
  ]) {
    const f = {
      ...base,
      claim: { ...base.claim, effective, quote: samples.newRole.replace("即日", effective) },
    };
    assert.equal(disposition(f, new Date(Date.parse(at) - 1).toISOString()), "尚未生效");
    assert.equal(disposition(f, at), "原文");
  }
  assert.equal(
    disposition({ ...base, claim: { ...base.claim, quote: "董事会讨论拟任李总。" } }, noon),
    "待核"
  );
});
test("T3 exact mirror arriving later adds locations with zero new model calls, decisions or document versions", async (t) => {
  const h = setUp(t, [workspace, capture]);
  const source = original(samples.roster, "original");
  h.set(workspace, source);
  await h.run();
  const [first] = h.docs.list();
  h.set(
    capture,
    { ...source, object: "mirror", locator: "copy" },
    { ...source, object: "second", locator: "another location" }
  );
  assert.equal((await h.run()).calls.length, 0);
  const [now] = h.docs.list();
  assert.equal(now.body, first.body);
  assert.equal(now.revision, first.revision);
  assert.equal(now.evidence.length, first.evidence.length);
  assert.ok(now.evidence.every((f) => f.positions.length === 3));
  assert.equal(h.db.sql.prepare("SELECT count(*) n FROM dependencies").get()!.n, 3);
  assert.equal((await h.run()).calls.length, 0);
  h.set(capture, { ...source, origin: "independent", object: "same words", locator: "another author" });
  const independent = await h.run();
  assert.ok(independent.calls.some((c) => c.stage === "S2"));
  assert.equal(h.docs.list()[0].evidence.length, first.evidence.length * 2);
});
test("T3 multiple requests in a shared citation remain independent, time and quantity still describe one obligation", async (t) => {
  const h = setUp(t);
  h.seed();
  h.set(sent, reply());
  await h.run();
  const m = matters(h.db, noon)[0];
  const req = m.facts.find((f) => f.original.category === "mail" && f.claim.subject === owner.name)!;
  const answer = m.facts.find((f) => f.original.category === "sent")!;
  const quote = "陈澈，请周三前回复确认本批是否按15人上报。另请确认会场地址。请把说明书改为二级标题。";
  const part = (attribute: string, value: string) => ({
    ...req,
    original: { ...req.original, text: quote },
    claim: { ...req.claim, quote, attribute, value, start: 0, end: quote.length },
  });
  const total = part("上报人数", "15人");
  const due = part("本次确认期限", "周三前");
  const venue = part("会议地点", "会场地址");
  const format = part("说明书", "二级标题");
  const scope = { ...m, facts: [total, due, venue, format, answer] };
  assert.ok(replied(scope, total));
  assert.ok(replied(scope, due));
  assert.equal(replied(scope, venue), false);
  assert.equal(replied(scope, format), false);
  assert.equal(obligation(total), obligation(due));
  assert.notEqual(obligation(total), obligation(venue));
  assert.notEqual(obligation(venue), obligation(format));
  const ctx = { ...h.docs.context(m, noon), matter: scope, coverage: [] };
  assert.ok(needsSentCheck(ctx, venue));
  assert.ok(!needsSentCheck(ctx, format));
  const otherText = "会场地址为北区大楼。上报人数还没决定。";
  const other = {
    ...answer,
    original: { ...answer.original, text: otherText },
    claim: {
      ...answer.claim,
      quote: otherText,
      start: 0,
      end: otherText.length,
      value: "北区大楼",
    },
  };
  const venueOnly = { ...scope, facts: [total, due, venue, format, other] };
  assert.ok(replied(venueOnly, venue));
  assert.equal(replied(venueOnly, total), false);
});

test("T3 matching quantity from a different approved subject is not a ruling on this request", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const m = matters(h.db, noon)[0];
  const ask = m.facts.find((f) => f.original.category === "mail" && f.claim.subject === owner.name)!;
  const sample = m.facts.find((f) => f.original.category === "workspace")!;
  const approved = (quote: string) => ({
    ...sample,
    claim: {
      ...sample.claim,
      kind: "decision" as const,
      attribute: "核定人数",
      quote,
      value: "15人",
      start: 0,
      end: quote.length,
    },
  });
  const check = (quote: string) =>
    resolvedByAuthority({ ...h.docs.context(m, noon), matter: { ...m, facts: [ask, approved(quote)] } }, ask);
  assert.ok(check(samples.approved));
  assert.equal(check("会场批准容纳15人。"), false);
  assert.equal(check("会议室核准15人。本批上报没有批准。"), false);
});

test("T3 verified original reply is explicit in the conclusion with both request and receipt as evidence", async (t) => {
  const h = setUp(t);
  h.seed();
  h.set(sent, reply());
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const request = m.facts.find((f) => responsible(f, ctx.me))!;
  const receipt = m.facts.find((f) => f.original.category === "sent")!;
  const a = { summary: "", support: [], links: [], calculations: [], unknowns: [] };
  const j = judge(ctx, a, { conclusion: "当前口径已明确。", refs: [1], reasons: [], actions: [] });
  assert.match(j.conclusion, /已.*回复|已.*答复/);
  assert.ok(j.support.includes(request.view.id) && j.support.includes(receipt.view.id));
});
test("T1 a sent confirmation is not proof of submission, upload or delivery", async (t) => {
  const h = setUp(t);
  h.seed();
  h.set(sent, reply());
  await h.run();
  const m = matters(h.db, noon)[0];
  const ctx = h.docs.context(m, noon);
  const refs = m.facts.map((_, i) => i + 1);
  const summary = { summary: "", support: [], links: [], calculations: [], unknowns: [] };
  const evaluate = (conclusion: string) =>
    judge(ctx, summary, { conclusion, refs, actions: [], reasons: [] });
  for (const text of [
    "运营组本批已按正式12人上报、3名候补单列，口径已确认。",
    "已经按回复口径提交。",
    "材料已经由周南上传。",
    "已将本批材料交付。",
    "本批已完成上报。",
    "本批上报已完成。",
  ])
    assert.throws(() => evaluate(text), /不能表示已经/, text);
  for (const text of [
    "本人已回复确认按正式12人上报，3名候补单列。",
    "上报口径已由本人回复确定，附件没有完成记录。",
    "已确认按正式12人上报，尚未见上报回执。",
    "未发现已按正式12人上报的记录。",
    "原邮件询问是否已完成上报。",
  ])
    assert.doesNotThrow(() => evaluate(text), text);
  const proven = {
    ...ctx,
    matter: {
      ...m,
      facts: m.facts.map((f, i) =>
        i ? f : { ...f, claim: { ...f.claim, quote: "本批已按正式12人上报。" } }
      ),
    },
  };
  assert.doesNotThrow(() =>
    judge(proven, summary, { conclusion: "本批已经上报。", refs, actions: [], reasons: [] })
  );
});

test("T1 T2 disclosure belongs to the matter after closure and follows human edits without warning on unrelated text", async (t) => {
  const h = setUp(t);
  h.seed();
  h.set(sent, reply());
  await h.run();
  const [closed] = h.docs.list();
  assert.equal(closed.proposals.length, 0);
  assert.ok(closed.risk, "verified reply must not remove disclosure protection");
  const g = setUp(t);
  g.set(mailbox, letter(samples.pilot, "pilot"));
  g.set(workspace, original(samples.guide, "说明书.md"));
  await g.run();
  const [guide] = g.docs.list();
  assert.ok(!guide.risk && !guide.proposals[0].risk);
  const edit = {
    id: guide.id,
    title: guide.title,
    body: guide.body + "\n\n另有保密的薪酬数据。",
    revision: guide.revision,
    requestId: "edit-sensitive",
  };
  g.docs.change("edit", edit);
  assert.ok(g.docs.list()[0].risk);
  g.docs.change("edit", { ...edit, body: guide.body, revision: guide.revision + 1, requestId: "redact" });
  assert.ok(!g.docs.list()[0].risk);
});
