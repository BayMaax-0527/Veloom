import test from "node:test";
import assert from "node:assert/strict";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { original, samples, workspace, mailbox, noon } from "./fixtures/CoreSamples.js";
import { makeSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { matters } from "../packages/context-loom/src/core/Evidence.js";
import { decisionsFromNotes } from "../packages/context-loom/src/core/LibraryUnderstanding.js";

test("a roster, minutes and a request produce one durable understanding with actor-specific deadlines", async (t) => {
  const h = setUp(t);
  h.seed();
  const first = await h.run();
  assert.equal(first.status, "completed", first.issues.join());
  const pages = h.docs.library();
  assert.equal(pages.length, 1);
  const [page] = pages;
  assert.deepEqual(new Set(page.evidence.map((e) => e.source)), new Set([workspace.source, mailbox.source]));
  for (const sample of [samples.meeting, samples.ask, samples.roster]) assert.ok(!page.body.includes(sample));
  assert.match(page.body, /正式.{0,6}12人/);
  assert.match(page.body, /候补.{0,6}3人/);
  assert.match(page.body, /陈澈.{0,12}周三前.{0,8}回复/);
  const other = page.paragraphs.find((s) => s.text.includes("周南"));
  assert.ok(other);
  assert.ok(other.text.includes("附件"));
  assert.doesNotMatch(other.text, /周三/);
  assert.ok(
    page.paragraphs.some((p) => p.refs.length >= 2 && p.text.includes("12") && p.text.includes("3人"))
  );
  assert.equal(h.docs.history(page.id).length, 1);
  const originalRefs = h.docs.list()[0].proposals[0].documentRefs!;
  assert.ok(originalRefs.length >= 2 && originalRefs.every((r) => r.id === page.id));
  const marker = "本人判断只适用于内部评审";
  h.docs.change("edit", {
    ...task(page.id, page.revision),
    title: page.title,
    body: page.body + "\n\n" + marker,
  });
  h.configure([workspace]);
  assert.deepEqual(h.docs.library(), []);
  assert.throws(() => h.docs.history(page.id), /无权|撤回/);
  assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes(marker));
  await h.run();
  assert.ok(!JSON.stringify(h.docs.library()).includes(marker));
  assert.ok(!h.docs.library().some((d) => d.body.includes("周三") || d.body.includes("周南")));
});

test("a relevant personal note fences the old suggestion and changes a reply without reading new mail", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const [first] = h.docs.list();
  const old = first.proposals[0];
  const page = h.docs.library().find((d) => d.body.includes("12人"))!;
  const add = { ...task(page.id, page.revision), title: page.title, body: page.body + "\n\n本批候补单列。" };
  h.docs.change("edit", add);
  assert.equal(listTasks(h.journal, h.docs.list()).length, 0);
  assert.throws(
    () => h.docs.change("decide", { ...task(first.id, first.revision), proposal: old.id, choice: 1 }),
    /依据|变化/
  );
  const check = h.docs.list()[0].recheck!;
  assert.ok(check);
  const grant = h.journal.start("offline-replay", h.db.auth.revision, noon, {
    trigger: "retry",
    recheck: check,
  });
  const result = await new Pipeline(
    h.journal,
    grant,
    {
      ...h.service,
      async *read() {
        throw Error("不应重读来源");
      },
    },
    new AbortController().signal
  ).execute();
  assert.equal(result.status, "completed", result.issues.join());
  assert.ok(result.calls.length && result.calls.every((c) => c.stage !== "S1"));
  const [after] = h.docs.list();
  assert.equal(after.proposals.length, 1);
  assert.equal(after.proposals[0].kind, "draft");
  assert.match(after.proposals[0].body, /12人.*3名候补单列/);
  assert.deepEqual(after.evidence, first.evidence);
  assert.equal(after.proposals[0].taskId, old.taskId);
  assert.equal((await h.run()).calls.length, 0);
  const renewed = h.docs.library().find((d) => d.id === page.id)!;
  const wording = renewed.paragraphs.find((p) => p.text === "本批候补单列。")!;
  assert.ok(after.proposals[0].documentRefs?.some((r) => r.anchor === wording.id));
  h.docs.change("edit", {
    ...task(page.id, renewed.revision),
    title: page.title,
    body: renewed.body.replace("本批候补单列。", "下期候补单列。"),
  });
  assert.equal(listTasks(h.journal, h.docs.list()).length, 0);
  await h.run();
  assert.equal(h.docs.list()[0].proposals[0].kind, "decision");
});

test("renaming, paragraph movement, an unrelated note and a future decision cannot alter this period", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const before = h.docs.list()[0];
  const page = h.docs.library().find((d) => d.body.includes("12人"))!;
  const moved = page.paragraphs
    .toReversed()
    .map((p) => p.text)
    .join("\n\n");
  h.docs.change("edit", {
    ...task(page.id, page.revision),
    title: "团队人才结构",
    body: moved + "\n\n下期候补单列。\n\n团建场地改为滨江公园。",
  });
  const after = h.docs.list()[0];
  assert.deepEqual(before.proposals, after.proposals);
  assert.equal((await h.run()).calls.length, 0);
  assert.equal(h.docs.list()[0].revision, before.revision);
  const updated = h.docs.library().find((d) => d.id === page.id)!;
  assert.equal(updated.title, "团队人才结构");
  assert.equal(updated.body, moved + "\n\n下期候补单列。\n\n团建场地改为滨江公园。");
});

test("an existing topic accepts a new rule with a different source title instead of storing another file", async (t) => {
  const h = setUp(t);
  const a = original("运营组 2026年四季度 费用管理。差旅报销需要提供发票原件。", "第一版通知.md");
  const b = original("运营组 2026年四季度 差旅报销规则。《费用管理》差旅报销需要提供行程单。", "补充说明.md");
  h.set(workspace, a);
  await h.run();
  const [d] = h.docs.library();
  h.set(workspace, a, b);
  const run = await h.run();
  assert.equal(run.status, "completed", run.issues.join());
  const docs = h.docs.library();
  assert.equal(docs.length, 1);
  assert.equal(docs[0].id, d.id);
  assert.match(docs[0].body, /行程单/);
  assert.match(docs[0].body, /发票原件/);
  assert.ok(!docs[0].body.includes(a.text) && !docs[0].body.includes(b.text));
  assert.ok(!docs[0].body.includes("《费用管理》差旅报销需要提供行程单"));
  assert.ok(!/第一版通知|补充说明/.test(docs[0].title));
});

test("written decisions require an unambiguous scope, category, amount and treatment in the same option", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const [prior] = h.docs.list(),
    [m] = matters(h.db, noon);
  const [section] = h.docs.library()[0].paragraphs;
  const base = prior.proposals[0];
  const note = "本批候补单列。";
  function decision(text: string, ...choices: string[]) {
    const options = choices.map((text) => ({ text, impact: "" }));
    const proposals = [{ ...base, options }];
    return decisionsFromNotes(
      h.db,
      m,
      { ...prior, proposals },
      [{ ...section, text, human: true, refs: [] }],
      "陈澈"
    ).map((r) => r.text);
  }
  const include = "候补3人计入，按15人上报：正式12人加候补3人全部计入本批。";
  const omit = "候补3人不计入，按12人上报：仅正式12人计入本批。";
  const separate = "按正式12人上报，3名候补另列";
  for (const accepted of [
    omit,
    separate,
    "候补3人不计入本批，按正式12人上报，候补3人单列不计数",
    "按12人上报（仅正式人员，候补3人单列不并入本批）",
    "本批候补单列。",
    "候补3人不计入本批",
    "本批不包含3位候补",
    "3名候补单独列出",
  ]) {
    assert.deepEqual(decision(note, include, accepted), [accepted], accepted);
  }
  assert.deepEqual(decision(note, omit, separate), []);
  assert.deepEqual(decision("本批不含候补吗？", omit, include), []);
  for (const rejected of [
    "下期候补单列",
    "若已获批，本批候补单列",
    "本批候补单列已取消",
    "本批候补单列或并入",
    "本批不再将候补单列",
    "本批候补不单列",
    "本批候补单列，同时也计入本批",
    "候补另列，同时候补计入本批",
    "外地候补单列",
    "候补名单待核查，外地候补单列",
    "部分候补另列",
    "甲组3名候补另列",
    "本批候补名单",
    "候补4人不计入，本批另有3名新人",
    "候补3人不计入，按15人上报",
    "按正式3人上报，候补3人单列",
    "按正式3人上报，12名候补单列",
    "候补3份单列",
    "候补三十人单列",
    "候补3人单列或计入",
    "只把不合格的候补单列",
    "如果候补单列，按12人上报",
    "候补单列，仍纳入本批上报总数",
    "本批候补单列作废",
    "本批候补单列改为一并计入",
    "本批候补单列是个建议",
  ]) {
    assert.deepEqual(decision(note, include, rejected), [], rejected);
  }
  for (const source of [
    "下期候补单列",
    "如果本批候补单列",
    "本批候补单列？",
    "本批暂不把候补单列",
    "本批候补单列或者一并计入",
    "本批可能把候补单列",
    "本批候补单列已取消",
    "本批候补单列作废",
    "本批候补单列，仍计入本批上报人数",
    "本批候补单列或计入",
    "本批4名候补另列",
  ]) {
    assert.deepEqual(decision(source, source, include), [], source);
  }
  assert.deepEqual(decision("我确认按正式12人上报，3名候补单列。", include, separate), [separate]);
});
