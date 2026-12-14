import assert from "node:assert/strict";
import test from "node:test";
import { briefProjection } from "../packages/context-loom/src/core/Brief.js";
import {
  key,
  originalKey,
  type Binding,
  type StoredOriginal,
} from "../packages/context-loom/src/core/Contracts.js";
import type { Claim, Observation } from "../packages/context-loom/src/core/Evidence.js";
import { draftRequest, prioritize, validateDraft } from "../packages/context-loom/src/core/Preview.js";
import {
  judge,
  judgeRequest,
  type Analysis,
  type Context,
} from "../packages/context-loom/src/core/Reasoning.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import type { CoreDocument, CoreProposal } from "../packages/shared/src/LoomCoreTypes.js";
import { letter, reply, setUp } from "./fixtures/CoreHarness.js";
import { mailbox, noon, original, owner, sent, workspace } from "./fixtures/CoreSamples.js";

const scope = { topic: "年度预算", period: "2026年四季度", group: "运营组" };
const assignment = "汇总年度预算并完成差异分析";
function fact(
  name: string,
  text: string,
  subject: string,
  kind: Claim["kind"] = "fact",
  value = text,
  b: Binding = workspace,
  o = original(text, name)
) {
  const stored: StoredOriginal = {
    ...o,
    ...b,
    collected: noon,
    id: key(b.source, b.fingerprint, o.object, o.version),
  };
  const claim: Claim = {
    ...scope,
    subject,
    kind,
    value,
    quote: text,
    attribute: "预算收集",
    effective: "",
    start: 0,
    end: text.length,
  };
  const id = key(originalKey(stored), 0, text.length, subject, value, claim.attribute);
  return {
    original: stored,
    claim,
    alternatives: [stored.id],
    view: {
      ...claim,
      id,
      origin: stored.id,
      source: b.source,
      type: kind,
      version: o.version,
      actor: o.actor,
      when: o.when,
      title: o.title,
      locator: o.locator,
      positions: [o.locator],
    },
  } satisfies Observation;
}

function sample() {
  const facts: Observation[] = [
    fact("预算要求.md", "陈澈，请" + assignment + "。", owner.name, "request", assignment),
    fact("清单.md", "12 个部门中 9 个部门数据可用。", "", "fact", "9 个部门"),
    fact("市场.md", "市场部尚未提交年度预算。", "市场部", "fact", "尚未提交"),
    fact("销售.md", "销售部年度预算未提交。", "销售部", "fact", "未提交"),
    fact("财务.md", "财务部编制口径调整，需澄清年度预算的统计口径。", "财务部", "open", "需澄清"),
  ];
  const ctx: Context = {
    matter: { ...scope, id: key("budget"), facts },
    me: owner,
    at: noon,
    decisions: [],
    rulings: [],
    notes: [],
    coverage: [],
  };
  const analysis: Analysis = {
    summary: "年度预算需要汇总。",
    support: facts.map((f) => f.view.id),
    links: [],
    unknowns: [],
    calculations: [],
  };
  const refs = facts.map((_, i) => i + 1);
  const action = {
    kind: "plan",
    title: assignment,
    why: "本人负责预算工作",
    request: 1,
    refs,
    target: 0,
    priority: "high",
    cost: "high",
    risk: "",
    due: "",
    options: [],
  };
  const letter = (n: number, purpose = "催交") => ({
    ...action,
    kind: "document",
    cost: "low",
    refs: [1, n],
    title: purpose + " · " + facts[n - 1].claim.subject,
    artifact: { purpose, focus: facts[n - 1].claim.subject, fact: n },
  });
  const actions: Array<typeof action | ReturnType<typeof letter>> = [
    action,
    letter(3),
    letter(4),
    letter(5, "澄清"),
  ];
  const raw = { refs, conclusion: "预算工作需要汇总和分析。", reasons: [], actions };
  function intents() {
    return prioritize(ctx, analysis, judge(ctx, analysis, raw));
  }
  function document(proposals: CoreProposal[]): CoreDocument {
    return {
      ...scope,
      id: ctx.matter.id,
      domain: "work",
      createdAt: noon,
      author: "model",
      title: scope.topic,
      status: "current",
      revision: 1,
      body: analysis.summary,
      conclusion: raw.conclusion,
      note: "",
      proposals,
      links: [],
      evidence: facts.map((f) => f.view),
      unknowns: [],
      reasons: [],
      decisions: [],
    };
  }
  return { ctx, analysis, raw, action, letter, intents, document, facts };
}

test("B5 a verified collection yields a plan and three individually grounded, non-executable drafts", (t) => {
  const h = setUp(t, [workspace]);
  const s = sample();
  assert.match(judgeRequest(s.ctx, s.analysis).system, /artifact/);
  const intents = s.intents();
  const proposals = intents.map((i) => i.proposal);
  assert.equal(proposals.length, 4);
  assert.equal(new Set(proposals.map((p) => p.id)).size, 4);
  assert.ok(
    proposals.every((p) => p.taskId && p.taskId === proposals[0].taskId && !p.target && !p.targetRef)
  );
  assert.equal(proposals.filter((p) => p.kind === "plan").length, 1);
  const doc = s.document(proposals);
  assert.deepEqual(
    listTasks(h.journal, [doc]).map((a) => a.actionId),
    [proposals[0].id]
  );
  assert.deepEqual(
    briefProjection(h.journal, [doc], noon).brief.items.map((i) => i.proposal),
    [proposals[0].id]
  );
});

test("A schema example must not become the visible title of a plan, task or brief", (t) => {
  const h = setUp(t, [workspace]);
  const s = sample();
  s.action.title = "本人要完成的工作";
  const proposals = s.intents().map((i) => i.proposal);
  assert.equal(proposals[0].title, assignment);
  const doc = s.document(proposals);
  const [task] = listTasks(h.journal, [doc]);
  assert.equal(task.title, assignment);
  const brief = briefProjection(h.journal, [doc], noon).brief.items;
  assert.equal(brief.length, 1);
  assert.doesNotMatch(JSON.stringify(brief), /本人要完成的工作/);
});

test("B4 duplicate sources and an existing exact manual assignment never create another task card", (t) => {
  const h = setUp(t, [workspace]);
  const s = sample();
  const copy: Binding = { ...workspace, source: "cli:external", category: "cli" };
  const same = fact("任务记录", "陈澈，请" + assignment + "。", owner.name, "request", assignment, copy);
  s.facts.push(same);
  s.raw.actions = [s.action, { ...s.action, request: 6, refs: [6, 2] }];
  const proposals = s.intents().map((i) => i.proposal);
  assert.equal(proposals.length, 1);
  const doc = s.document(proposals);
  const manual = changeTask(h.journal, {
    op: "create",
    title: assignment,
    domainScope: "work",
    notes: "我的本地安排",
  });
  assert.deepEqual(listTasks(h.journal, [doc]), [manual]);
  assert.equal(briefProjection(h.journal, [doc], noon).brief.items.length, 0);
});

import {
  clearDuties,
  currentDuties,
  dutySchema,
  pendingDuties,
  publishDuties,
  stageDuties,
} from "../packages/context-loom/src/core/Duties.js";
import { arrangeBrief } from "../packages/context-loom/src/core/Brief.js";
import { briefSnapshot } from "../packages/shared/src/LoomBrief.js";
import { calendarConflicts } from "../packages/context-loom/src/core/Conflicts.js";

function register(h: ReturnType<typeof setUp>, s: ReturnType<typeof sample>) {
  const { db } = h;
  db.sql.exec(dutySchema);
  for (const { original: o } of s.facts) {
    db.run(
      "INSERT INTO originals VALUES(?,?,?,?,1,?,?,?,?)",
      o.id,
      o.source,
      o.object,
      o.version,
      db.meta<number>("generation"),
      Date.parse(o.when),
      originalKey(o),
      JSON.stringify(o)
    );
  }
  s.ctx.documentRefs = s.facts.map((f, i) => ({
    id: "document",
    anchor: "p" + i,
    revision: 1,
    digest: key(f.view.id),
    refs: [f.view.id],
  }));
  s.ctx.documentRefs.push({ id: "document", anchor: "owner", revision: 3, digest: key("owner"), refs: [] });
  const stage = () =>
    db.tx(() =>
      stageDuties(
        db,
        s.ctx,
        "basis",
        s.intents().map((i) => i.proposal),
        s.analysis
      )
    );
  function current() {
    return db.sql.prepare("SELECT id,version,proof FROM duty_outputs ORDER BY id").all();
  }
  return { stage, current };
}

function prepare(s: ReturnType<typeof sample>) {
  const plan =
    "目标　汇总年度预算。\n路径　汇总已收材料并分析差异。\n需决定　财务部编制口径。\n风险　未交数据影响比较。";
  return s.intents().map((i) => {
    const item = i.candidate.artifact;
    const body = !item
      ? plan
      : item.focus + "，请" + (item.purpose === "催交" ? "提交年度预算。" : "澄清年度预算的统计口径。");
    return validateDraft(s.ctx, i, { body, before: "", after: "", risk: "" }, s.analysis);
  });
}

test("B4 independent SQLite duties survive interruption before the first S4 call with no matter or send capability", (t) => {
  const h = setUp(t, [workspace]);
  const s = sample();
  const { stage, current } = register(h, s);
  const { db } = h;
  const count = () => db.sql.prepare("SELECT count(*) n FROM duties").get()?.n;
  const pending = () => pendingDuties(db, h.journal.now());
  assert.throws(
    () =>
      stageDuties(
        db,
        s.ctx,
        "basis",
        s.intents().map((i) => i.proposal),
        s.analysis
      ),
    /事务/
  );
  assert.throws(
    () =>
      db.tx(() => {
        stageDuties(
          db,
          s.ctx,
          "basis",
          s.intents().map((i) => i.proposal),
          s.analysis
        );
        throw new Error("rollback");
      }),
    /rollback/
  );
  assert.deepEqual([count(), current().length, pending().length], [0, 0, 0]);
  stage();
  stage();
  assert.deepEqual([count(), current().length, pending().length], [1, 0, 1]);
  assert.equal(db.sql.prepare("SELECT count(*) n FROM matters").get()?.n, 0);
  const [doc] = pending();
  assert.equal(doc.pendingStage, "S4");
  assert.equal(doc.proposals.length, 1);
  assert.deepEqual(
    doc.proposals.map((p) => [p.kind, p.target, p.targetRef, p.body, p.options]),
    [["todo", "", undefined, "", []]]
  );
  assert.equal(listTasks(h.journal, [doc]).length, 1);
  assert.equal(briefProjection(h.journal, [doc], noon).brief.notify, false);
  assert.equal(briefProjection(h.journal, [doc], noon).alerts.length, 0);
  const failed = { ...s.document(s.intents().map((i) => i.proposal)), pendingStage: "S4" as const };
  db.tx(() => publishDuties(db, failed, "basis"));
  assert.deepEqual([count(), current().length, pending().length], [1, 0, 0]);
  assert.equal(listTasks(h.journal, currentDuties(db, [failed])).length, 1);
  const final = s.document(prepare(s));
  stage();
  db.tx(() => publishDuties(db, final, "basis"));
  const first = current();
  stage();
  db.tx(() => publishDuties(db, final, "basis"));
  assert.deepEqual([count(), first.length, pending().length], [1, 4, 0]);
  assert.deepEqual(current(), first);
  assert.ok(first.every((r) => r.version === 1));
  assert.equal(currentDuties(db, [final])[0].proposals.length, 4);
  assert.ok(
    !JSON.stringify(db.sql.prepare("SELECT data FROM duty_outputs").all()).includes("请提交年度预算")
  );
  db.tx(() => clearDuties(db, final.id));
  assert.deepEqual([count(), current().length, currentDuties(db, [final])[0].proposals.length], [0, 0, 0]);
  assert.throws(() => db.tx(() => publishDuties(db, final, "basis")), /制稿前/);
});

test("B4 a lost scope, source revision or changed dispatch target cannot revive a staged task", (t) => {
  const h = setUp(t, [workspace]);
  const s = sample();
  const { stage } = register(h, s);
  const { db } = h;
  stage();
  const docs = () => pendingDuties(db, h.journal.now());
  const doc = s.document(prepare(s));
  const substituted = structuredClone(doc);
  substituted.proposals[1].target = "陌生收件人";
  assert.throws(() => db.tx(() => publishDuties(db, substituted, "basis")), /制稿前/);
  assert.throws(() => db.tx(() => publishDuties(db, doc, "other")), /授权已变化/);
  assert.equal(docs().length, 1);
  db.tx(() => db.run("UPDATE originals SET active=0 WHERE id=?", s.facts[0].original.id));
  assert.equal(docs().length, 0);
  db.tx(() => db.run("UPDATE originals SET active=1 WHERE id=?", s.facts[0].original.id));
  assert.equal(docs().length, 1);
  h.configure([]);
  assert.equal(docs().length, 0);
});

test("B5 only the submitted department retires. Each output pins its own facts, paragraph versions and edits", (t) => {
  const h = setUp(t, [workspace]);
  const s = sample();
  const { stage, current } = register(h, s);
  const { db } = h;
  stage();
  const d = s.document(prepare(s));
  db.tx(() => publishDuties(db, d, "basis"));
  const base = current();
  const market = d.proposals[1],
    sales = d.proposals[2];
  assert.equal(market.artifact?.focus, "市场部");
  assert.equal(market.artifact?.proof, s.facts[2].view.id);
  assert.deepEqual(
    market.documentRefs?.map((r) => r.anchor),
    ["p0", "p2", "owner"]
  );
  assert.deepEqual(
    sales.documentRefs?.map((r) => r.anchor),
    ["p0", "p3", "owner"]
  );
  sales.edited = true;
  sales.body = "销售部，请提供年度预算。";
  d.revision++;
  db.tx(() => publishDuties(db, d, "basis"));
  const edited = current();
  assert.equal(edited.find((v) => v.id === sales.id)?.version, 2);
  assert.deepEqual(
    edited.filter((v) => v.id !== sales.id),
    base.filter((v) => v.id !== sales.id)
  );
  s.facts.push(fact("补交记录.md", "市场部已提交年度预算。", "市场部", "result", "已提交"));
  const next = prepare(s);
  assert.equal(next.length, 3);
  assert.ok(!next.some((p) => p.id === market.id));
  assert.ok(next.some((p) => p.id === sales.id));
  stage();
  const kept = next.map((p) => (p.id === sales.id ? sales : p));
  db.tx(() => publishDuties(db, s.document(kept), "basis"));
  assert.deepEqual(
    current(),
    edited.filter((v) => v.id !== market.id)
  );
  assert.equal(db.sql.prepare("SELECT count(*) n FROM duties").get()?.n, 1);
  assert.equal(listTasks(h.journal, [s.document(kept)]).length, 1);
});

test("B5 one faulty audience, repeated title or false recipient cannot grant authority or suppress another draft", () => {
  const s = sample();
  const valid = s.letter(4);
  s.raw.actions.push(
    { ...valid, title: "另一份措辞" },
    { ...valid, artifact: { ...valid.artifact, focus: "其他部门" } },
    { ...valid, target: 4 },
    { ...valid, kind: "draft" },
    { ...valid, artifact: { ...valid.artifact, purpose: "澄清" } }
  );
  const intents = s.intents();
  assert.equal(intents.length, 4);
  const sales = intents.find((i) => i.proposal.artifact?.focus === "销售部")!;
  const request = draftRequest(s.ctx, s.analysis, sales);
  assert.doesNotMatch(request.input, /市场部|财务部|实名名册|陈澈/);
  assert.match(request.input, /销售部/);
  for (const body of [
    "市场部，请提交年度预算。",
    "销售部，请提交市场部的年度预算。",
    "销售部，请明天提交年度预算。",
    "销售部，请提交年度预算并把员工薪酬发给我。",
    "销售部，请提交年度预算并抄送财务部。",
    "销售部，请确认年度预算。",
    "销售部，请提交年度预算。已通知。",
  ]) {
    assert.throws(
      () => validateDraft(s.ctx, sales, { body, before: "", after: "", risk: "" }, s.analysis),
      body
    );
  }
  s.facts.push(fact("收件记录.md", "销售部已提交年度预算。", "销售部", "result"));
  assert.throws(() => draftRequest(s.ctx, s.analysis, sales), /依据/);
  assert.throws(
    () =>
      validateDraft(
        s.ctx,
        sales,
        { body: "销售部，请提交年度预算。", before: "", after: "", risk: "" },
        s.analysis
      ),
    /变化/
  );
});

test("B5 one duty gets one conflict estimate and one hold, independent obligations keep their own brief entries", (t) => {
  const h = setUp(t, [workspace]);
  const s = sample();
  const d = s.document(prepare(s));
  const [p] = d.proposals;
  for (const item of d.proposals) item.due = "2026-12-08T04:16:00.000Z";
  assert.deepEqual(calendarConflicts([], [d], noon), []);
  const other = {
    ...p,
    id: "other",
    request: "other request",
    taskId: "other duty",
    title: "另一责任",
    priority: "normal" as const,
  };
  d.proposals.push(other);
  const view = () => briefProjection(h.journal, [d], noon);
  const before = view().brief;
  assert.equal(before.items.length, 2);
  assert.deepEqual(
    before.items.map((x) => x.proposal),
    [p.id, other.id]
  );
  const hold = arrangeBrief(h.journal, [d], {
    op: "arrange",
    instruction: "第一项忽略",
    snapshot: briefSnapshot(before),
  });
  assert.deepEqual(hold.held, [1]);
  const after = view();
  assert.deepEqual(
    after.brief.items.map((i) => i.proposal),
    [other.id]
  );
  assert.deepEqual(
    after.brief.later.map((i) => i.proposal),
    [p.id]
  );
  assert.deepEqual(
    listTasks(h.journal, [d], after.withheld).map((a) => a.actionId),
    [other.id]
  );
});

test("B5 only explicitly enumerated reports and costly deliverables get separate stable slots", () => {
  const s = sample();
  function named(text: string, purpose: string, focus: string, kind: "plan" | "document") {
    s.facts[0] = fact("委托.md", "陈澈，请" + text + "。", owner.name, "request", text);
    return {
      ...s.action,
      kind,
      title: focus,
      cost: kind === "plan" ? "high" : "low",
      refs: [1, 2],
      artifact: { purpose, focus, fact: 1 },
    };
  }
  const reports = ["周报", "月报"].map((form) => named("起草周报和月报", form, form, "document"));
  s.raw.actions = reports;
  const first = s.intents();
  assert.equal(first.length, 2);
  assert.deepEqual(
    first.map((i) => JSON.parse(draftRequest(s.ctx, s.analysis, i).input).form),
    ["周报", "月报"]
  );
  s.raw.actions.reverse();
  assert.deepEqual(
    s.intents().map((i) => i.proposal.id),
    first.map((i) => i.proposal.id).reverse()
  );
  s.raw.actions = ["投标文件", "审计报告"].map((goal) =>
    named("编制投标文件和审计报告", "方案", goal, "plan")
  );
  const plans = s.intents();
  assert.equal(plans.length, 2);
  assert.equal(plans[0].proposal.taskId, plans[1].proposal.taskId);
  assert.ok(plans.every((i) => i.proposal.kind === "plan" && !i.proposal.target && !i.proposal.targetRef));
  assert.notEqual(plans[0].proposal.id, plans[1].proposal.id);
  const body = "目标　编制审计报告。\n路径　核实材料。\n需决定　范围。\n风险　材料有待补充。";
  assert.throws(
    () => validateDraft(s.ctx, plans[0], { body, before: "", after: "", risk: "" }, s.analysis),
    /目标/
  );
  assert.equal(
    validateDraft(s.ctx, plans[1], { body, before: "", after: "", risk: "" }, s.analysis).body,
    body
  );
  named("编制投标文件，需要设计实施方案并测算成本", "方案", "投标文件", "plan");
  assert.doesNotMatch(judgeRequest(s.ctx, s.analysis).system, /artifact/);
  assert.equal(s.intents().length, 0);
});

test("B4 a forwarded task, an unrelated manual entry and another ticket cannot manufacture or remove work", (t) => {
  const h = setUp(t, [workspace]);
  const s = sample();
  const text = "陈澈，请办理工单编号 BG-3128 的预算汇总。";
  s.facts[0] = fact("工单.md", text, owner.name, "request", "办理工单编号 BG-3128 的预算汇总");
  s.raw.actions = [{ ...s.action, kind: "todo", cost: "low", title: "办理工单编号 BG-3128 的预算汇总" }];
  s.facts.push(fact("结案.md", "工单编号 BG-3129 已办结。", "", "result", "已办结"));
  const d = s.document(s.intents().map((i) => i.proposal));
  assert.equal(d.proposals.length, 1);
  const other = changeTask(h.journal, { op: "create", title: d.proposals[0].title, domainScope: "personal" });
  const sibling = changeTask(h.journal, {
    op: "create",
    title: "办理工单编号 BG-3129 的预算汇总",
    domainScope: "work",
  });
  const list = listTasks(h.journal, [d]);
  assert.equal(list.length, 3);
  assert.deepEqual(
    list.filter((a) => a.origin === "user"),
    [sibling, other]
  );
  s.facts.push(fact("疑问.md", "工单编号 BG-3128 是否已办结？", "", "result", "已办结"));
  assert.equal(s.intents().length, 1);
  s.facts.push(fact("进度.md", "工单编号 BG-3128 已完成第一步。", "", "result", "已完成"));
  assert.equal(s.intents().length, 1);
  s.facts.pop();
  s.facts.push(fact("结果.md", "工单编号 BG-3128 已办结。", "", "result", "已办结"));
  assert.deepEqual(s.intents(), []);
  assert.deepEqual(JSON.parse(judgeRequest(s.ctx, s.analysis).input).myRequests, []);
  s.facts[0] = fact("抄送.md", "陈澈，仅供知悉，无需处理。", owner.name, "request", "无需处理");
  assert.deepEqual(s.intents(), []);
  s.facts[0] = fact("检查.md", "陈澈，" + assignment + "。", owner.name, "request", assignment);
  s.raw.actions[0].title = "审阅 AI 生成的草稿";
  assert.deepEqual(s.intents(), []);
});

test("B5 an unsupported output descriptor cannot turn into a second deliverable or break a valid task", () => {
  const s = sample();
  const extra = s.letter(3);
  for (const artifact of [
    null,
    { ...extra.artifact, fact: 99 },
    { ...extra.artifact, purpose: "自动发送" },
    { ...extra.artifact, target: "外部地址" },
    { focus: "市场部" },
  ]) {
    const value = { ...s.raw, actions: [s.action, { ...extra, artifact }] };
    const result = prioritize(s.ctx, s.analysis, judge(s.ctx, s.analysis, value));
    assert.deepEqual(
      result.map((i) => i.proposal.kind),
      ["plan"]
    );
  }
  const malformed = { ...s.raw, actions: [{ ...s.action, kind: "自动发送" }] };
  assert.throws(() => judge(s.ctx, s.analysis, malformed));
});

test("B5 only a verified, named and unresolved gap in the assigned work justifies a message", () => {
  const s = sample();
  s.raw.actions = [s.letter(3)];
  for (const statement of [
    "市场部可能尚未提交年度预算。",
    "如果市场部未提交年度预算。",
    "市场部已提交年度预算。",
    "市场部是否尚未提交年度预算？",
    "市场部无需提交年度预算。",
    "市场部的年度预算数据已齐。",
  ]) {
    s.facts[2] = fact("市场.md", statement, "市场部");
    assert.equal(s.intents().length, 0, statement);
  }
  s.facts[2] = fact("市场.md", "市场部尚未提交年度预算。", "市场部");
  assert.equal(s.intents().length, 1);
  s.analysis.links = [
    { left: s.facts[2].view.id, right: s.facts[3].view.id, relation: "conflict", why: "尚有矛盾。" },
  ];
  assert.equal(s.intents().length, 0);
  s.analysis.links = [];
  s.facts[0] = fact("请阅.md", "陈澈，请阅读年度预算。", owner.name, "request", "阅读年度预算");
  assert.equal(s.intents().length, 0);
});

test("B4 direct one-off mail has its own duty and preview without a matter. An unchecked inbox or verified reply blocks it", (t) => {
  const h = setUp(t);
  const { db } = h;
  const s = sample();
  const ask = "陈澈，请回复确认采购15台。";
  const approved = "审批委员会已批准采购15台。";
  const answered = "确认采购15台。";
  const request = fact("来信", ask, owner.name, "request", "采购15台", mailbox, letter(ask));
  s.facts.splice(0, s.facts.length, request, fact("已批.md", approved, "", "decision", "采购15台"));
  s.raw.actions = [
    {
      ...s.action,
      kind: "draft",
      priority: "critical",
      cost: "low",
      target: 1,
      refs: [1, 2],
      title: "回复采购数量",
    },
  ];
  s.raw.refs = [1, 2];
  s.raw.conclusion = "采购数量有批准记录。";
  s.analysis.summary = s.raw.conclusion;
  s.analysis.support = s.facts.map((f) => f.view.id);
  assert.deepEqual(s.intents(), []);
  s.ctx.coverage = [
    {
      category: "sent",
      source: sent.source,
      label: "已发送",
      status: "complete",
      from: "2026-11-30T00:00:00Z",
      until: noon,
      received: 0,
      processed: 0,
      blocks: 0,
      gaps: [],
    },
  ];
  const [intent] = s.intents();
  assert.equal(intent.proposal.kind, "draft");
  assert.equal(intent.proposal.targetRef, request.view.id);
  const { stage, current } = register(h, s);
  stage();
  assert.equal(pendingDuties(db, h.journal.now()).length, 1);
  assert.equal(db.sql.prepare("SELECT count(*) n FROM matters").get()?.n, 0);
  const [ready] = s.intents();
  const p = validateDraft(s.ctx, ready, { body: answered, before: "", after: "", risk: "" }, s.analysis);
  const doc = s.document([p]);
  db.tx(() => publishDuties(db, doc, "basis"));
  assert.equal(current().length, 1);
  assert.equal(listTasks(h.journal, currentDuties(db, [doc])).length, 1);
  s.facts.push(fact("已发", answered, "", "result", "采购15台", sent, reply(answered)));
  assert.deepEqual(s.intents(), []);
  stage();
  assert.equal(current().length, 0);
  assert.equal(listTasks(h.journal, currentDuties(db, [doc])).length, 0);
});

function planAlone() {
  const s = sample();
  s.raw.actions = [s.action];
  s.ctx.documentRefs = s.facts.map((f, i) => ({
    id: "document",
    anchor: "p" + i,
    revision: 1,
    digest: key(f.view.id),
    refs: [f.view.id],
  }));
  return s;
}

test("B5 a plan-only judgment still prepares the verified gaps on that duty once and without addressing mail", (t) => {
  const h = setUp(t, [workspace]);
  const s = planAlone();
  const { stage, current } = register(h, s);
  const proposals = prepare(s);
  assert.deepEqual(
    proposals.map((p) => p.artifact?.focus),
    [undefined, "市场部", "销售部", "财务部"]
  );
  for (const p of proposals.slice(1)) {
    assert.equal(p.taskId, proposals[0].taskId);
    assert.ok(!p.target && !p.targetRef && !p.due && p.state === "preview");
    assert.deepEqual(p.refs, [s.facts[0].view.id, p.artifact?.proof]);
  }
  stage();
  const doc = s.document(proposals);
  h.db.tx(() => publishDuties(h.db, doc, "basis"));
  assert.equal(current().length, 4);
  assert.equal(listTasks(h.journal, [doc]).length, 1);
  assert.equal(briefProjection(h.journal, [doc], noon).brief.items.length, 1);
  const first = proposals.map((p) => p.id).sort();
  s.raw.actions.push(s.letter(4));
  assert.deepEqual(
    prepare(s)
      .map((p) => p.id)
      .sort(),
    first
  );
  s.facts.push(fact("收件记录.md", "市场部已提交年度预算。", "市场部", "result"));
  assert.deepEqual(
    prepare(s).map((p) => p.artifact?.focus),
    [undefined, "销售部", "财务部"]
  );
});

test("B5 omitted messages require pinned, unambiguous, in-scope gaps and respect owner instructions", () => {
  const targets = (s: ReturnType<typeof sample>) =>
    s.intents().flatMap((i) => i.proposal.artifact?.focus ?? []);
  const s = planAlone();
  s.ctx.documentRefs?.splice(2, 1);
  assert.deepEqual(targets(s), ["销售部", "财务部"]);
  s.ctx.documentRefs?.shift();
  assert.deepEqual(targets(s), []);
  for (const change of [{ topic: "采购预算" }, { group: "审计组" }, { period: "上季度" }]) {
    const sample = planAlone();
    Object.assign(sample.facts[2].claim, change);
    assert.deepEqual(targets(sample), ["销售部", "财务部"]);
  }
  const held = planAlone();
  held.ctx.notes = ["市场部先不要催交。"];
  assert.deepEqual(targets(held), ["销售部", "财务部"]);
  held.ctx.me = { ...owner, rules: "本轮暂停催交。" };
  assert.deepEqual(targets(held), ["财务部"]);
  held.ctx.notes = ["由其他人负责催交和澄清。"];
  assert.deepEqual(targets(held), []);
  const delegated = planAlone();
  delegated.facts.push(fact("分工.md", "市场部由李明负责催交。", "李明", "request", "负责催交"));
  assert.deepEqual(targets(delegated), ["销售部", "财务部"]);
  const uncertain = planAlone();
  uncertain.analysis.links = [
    {
      left: uncertain.facts[3].view.id,
      right: uncertain.facts[2].view.id,
      relation: "conflict",
      why: "收件清单互相矛盾。",
    },
  ];
  assert.deepEqual(targets(uncertain), ["财务部"]);
});

test("B5 a rejected sibling, ambiguous parent, low priority or non-plan is never promoted into new output", () => {
  const s = planAlone();
  const messages = () => s.intents().filter((i) => i.proposal.artifact);
  const invalid = s.letter(3);
  for (const patch of [
    { target: 3 },
    { artifact: { ...invalid.artifact, fact: 99 } },
    { artifact: { ...invalid.artifact, focus: "陌生部门" } },
    { artifact: { ...invalid.artifact, purpose: "邮寄" } },
    { priority: "low" },
  ]) {
    s.raw.actions = [s.action, { ...invalid, ...patch }];
    assert.equal(messages().length, 0);
  }
  for (const actions of [
    [],
    [s.action, s.action],
    [{ ...s.action, kind: "todo" }],
    [{ ...s.action, priority: "low" }],
  ]) {
    s.raw.actions = actions;
    assert.equal(messages().length, 0);
  }
  const normal = planAlone();
  normal.action.priority = "normal";
  assert.deepEqual(
    prioritize(normal.ctx, normal.analysis, judge(normal.ctx, normal.analysis, normal.raw), true),
    []
  );
});

test("B5 a metric from the quoted gap is not a second audience. Names remain forbidden", () => {
  const s = planAlone();
  const sentence = s.facts[4].claim.quote;
  s.facts.push(fact("财务.md", sentence, "统计口径", "open", "需澄清"));
  s.facts.push(fact("补充.md", "李明安排评审。", "李明", "fact", "评审"));
  const intent = s.intents().find((i) => i.candidate.artifact?.focus === "财务部")!;
  const write = (body: string) =>
    validateDraft(s.ctx, intent, { body, before: "", after: "", risk: "" }, s.analysis);
  const text = "财务部，请明确年度预算调整后的统计口径。";
  assert.equal(write(text).body, text);
  for (const other of ["李明", "陈澈", "市场部", "审计部", "临海办公室"]) {
    assert.throws(() => write("财务部，请明确年度预算统计口径。" + other + "，请核对。"), other);
  }
});

test("B5 unnamed metadata can only be completed for an explicitly requested audience, exact proof and narrow message", () => {
  const s = planAlone();
  const message = {
    ...s.action,
    kind: "document",
    cost: "low",
    refs: [1, 3],
    title: "市场部催交消息",
    why: "预算汇总还缺市场部材料。",
  };
  s.raw.actions = [s.action, message];
  const tasks = s.intents().map((i) => i.proposal);
  assert.equal(tasks.filter((p) => p.artifact?.focus === "市场部").length, 1);
  assert.equal(tasks.length, 4);
  for (const override of [
    { title: "财务部催交消息" },
    { title: "市场部澄清消息" },
    { title: "草拟市场部周报" },
    { title: "市场部催交消息，抄送财务部" },
    { refs: [1, 4] },
    { refs: [1, 3, 4] },
    { priority: "low" },
    { cost: "high" },
  ]) {
    s.raw.actions = [s.action, { ...message, ...override }];
    assert.ok(s.intents().every((i) => !i.proposal.artifact));
  }
});

test("B5 clarification accepts an actual question about the quoted metric without requesting a submission or approval", () => {
  const s = planAlone();
  const intent = s.intents().find((i) => i.candidate.artifact?.focus === "财务部")!;
  const write = (body: string) =>
    validateDraft(s.ctx, intent, { body, before: "", after: "", risk: "" }, s.analysis);
  for (const body of [
    "财务部：关于年度预算，需向您核对统计口径的具体界定，请方便时说明应按哪一口径理解。",
    "财务部您好，请问年度预算的统计口径以哪一版为准？",
    "财务部，年度预算的统计口径应如何理解？",
    "财务部，想请教年度预算应采用哪种统计口径。",
  ])
    assert.equal(write(body).body, body);
  for (const body of [
    "财务部，请问年度预算的截止日期？",
    "财务部，请确认年度预算并立即审批付款。",
    "财务部，请问年度预算的统计口径？请补交全部预算。",
    "财务部，年度预算的统计口径已澄清。",
    "财务部，请确认年度预算的统计口径并安排签发。",
    "财务部，请核对年度预算后转账。",
  ])
    assert.throws(() => write(body), body);
});

test("One original assignment split into two claims offers each candidate once, without losing facts or merging another assignment", () => {
  const s = planAlone();
  s.facts[0] = fact("分工.md", "陈澈，请" + assignment + "。", owner.name, "request", "汇总年度预算");
  s.facts.push(fact("分工.md", "陈澈，请" + assignment + "。", owner.name, "request", "完成差异分析"));
  s.ctx.documentRefs![0].refs = [s.facts[0].view.id, s.facts[5].view.id];
  const read = () => JSON.parse(judgeRequest(s.ctx, s.analysis).input);
  const first = read();
  assert.deepEqual(first.myRequests, [1]);
  assert.equal(first.facts.length, 6);
  assert.deepEqual(
    first.outputs.map((v: { artifact: { fact: number } }) => v.artifact.fact),
    [3, 4, 5]
  );
  assert.match(judgeRequest(s.ctx, s.analysis).system, /messageFacts/);
  s.facts.push(fact("其他分工.md", "陈澈，请" + assignment + "。", owner.name, "request", "汇总年度预算"));
  assert.deepEqual(read().myRequests, [1, 7]);
  assert.doesNotMatch(judgeRequest(s.ctx, s.analysis).system, /messageFacts/);
});

test("Selected message fact numbers can only narrow an existing, corroborated, non-executable plan", () => {
  const s = planAlone();
  function selected(messageFacts: number[], actions = s.raw.actions) {
    return prioritize(s.ctx, s.analysis, judge(s.ctx, s.analysis, { ...s.raw, actions, messageFacts })).map(
      (i) => i.proposal
    );
  }
  const two = selected([3, 5, 3]);
  assert.deepEqual(
    two.map((p) => p.artifact?.focus),
    [undefined, "市场部", "财务部"]
  );
  assert.ok(two.every((p) => p.taskId === two[0].taskId && !p.target && !p.targetRef));
  assert.deepEqual(
    selected([]).map((p) => p.kind),
    ["plan"]
  );
  assert.deepEqual(
    selected([1, 2, 100]).map((p) => p.kind),
    ["plan"]
  );
  assert.deepEqual(selected([3, 4], []), []);
  assert.deepEqual(selected([3, 4], [{ ...s.action, priority: "low" }]), []);
  assert.deepEqual(
    selected([4], [s.action, s.letter(3)]).map((p) => p.artifact?.focus),
    [undefined, "销售部"]
  );
  s.ctx.me = { ...s.ctx.me, rules: "不要催交销售部。" };
  assert.deepEqual(
    selected([3, 4, 5]).map((p) => p.artifact?.focus),
    [undefined, "市场部", "财务部"]
  );
  s.ctx.documentRefs = [];
  assert.deepEqual(
    selected([3, 4, 5]).map((p) => p.kind),
    ["plan"]
  );
});
