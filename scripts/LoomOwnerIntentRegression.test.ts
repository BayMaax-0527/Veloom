import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { iso, type Request, type Services } from "../packages/context-loom/src/core/Contracts.js";
import { briefProjection } from "../packages/context-loom/src/core/Brief.js";
import { matters } from "../packages/context-loom/src/core/Evidence.js";
import {
  changeMemory,
  guardMemory,
  memoryView,
  recallMemory,
} from "../packages/context-loom/src/core/Memory.js";
import { entries } from "../packages/context-loom/src/core/MemoryStore.js";
import { reassertsRoutine } from "../packages/context-loom/src/core/OwnerIntent.js";
import { judge, judgeRequest, type Candidate } from "../packages/context-loom/src/core/Reasoning.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { letter, setUp, task } from "./fixtures/CoreHarness.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { mailbox, original, owner, workspace } from "./fixtures/CoreSamples.js";

const everyday = "整理日常工作台账";
const major = "决定重大投资是否启动";
const correction = "这个项目去年就交给张总了，我现在只负责重大事项的决策，日常工作不用再提醒我。";
const topic = "北辰试点";

function setup(t: TestContext, sourceBinding = workspace) {
  const h = setUp(t, [sourceBinding]);
  const calls: Request[] = [];
  const source = (actions: string[], subject = topic) =>
    (sourceBinding === mailbox ? letter : original)(
      "渠道组 2026年四季度 " + subject + "。" + owner.name + "，请" + actions.join("。另请") + "。",
      subject
    );
  h.set(sourceBinding, source([everyday, major]));
  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      calls.push(req);
      const input = JSON.parse(req.input);
      if (req.stage === "S1") {
        const results = input.blocks.map(({ content, block }: { content: string; block: number }) => {
          const [, group, period, name, tail] = /^(\S+) (\S+) (\S+?)。陈澈，请(.+)。$/u.exec(content)!;
          const claims = tail.split("。另请").map((value) => ({
            topic: name,
            period,
            group,
            kind: "request",
            quote: content,
            attribute: "本人安排",
            subject: owner.name,
            value,
            effective: "",
          }));
          return { block, status: "facts", reason: "", claims };
        });
        return { reported: fixtureModel, text: JSON.stringify({ results }) };
      }
      if (req.stage !== "S3") return h.service.infer(req, signal);
      // Deliberately ignore instructions, re-offer every request, and repeat a reminder in prose.
      const refs = input.facts.map((f: { n: number }) => f.n);
      const actions = input.facts.map(({ n, value }: { n: number; value: string }) => ({
        kind: value === major ? "decision" : "todo",
        title: value,
        why: "来信要求本人办理",
        priority: "high",
        cost: "low",
        request: n,
        refs,
        target: 0,
        due: "",
        risk: "",
        options:
          value !== major
            ? []
            : [
                { text: "启动重大投资", impact: "进入执行环节" },
                { text: "暂缓重大投资", impact: "保留复核时间" },
              ],
      }));
      return {
        reported: fixtureModel,
        text: JSON.stringify({
          refs,
          actions,
          conclusion: "请立即整理日常工作台账。",
          reasons: ["日常工作仍需本人执行。"],
        }),
      };
    },
  };
  const doc = (name = topic) => h.docs.list().find((d) => d.topic === name)!;
  async function run() {
    calls.length = 0;
    const progress = await h.run(service);
    assert.equal(progress.status, "completed", progress.issues.join("\n"));
    return progress;
  }
  function correct(text: string) {
    const d = doc();
    const command = { ...task(d.id, d.revision), kind: "correction" as const, text };
    changeMemory(h.journal, command);
    return command;
  }
  const view = () => memoryView(h.journal, doc());
  const now = () => iso(h.journal.now());
  const context = () => {
    const m = matters(h.db, now()).find((m) => m.topic === topic)!;
    return h.docs.context(m, now());
  };
  const titles = () => doc().proposals.map((p) => p.title);
  function undo(text: string) {
    const entry = view().find((v) => v.text === text)!;
    const d = doc();
    changeMemory(h.journal, { ...task(d.id, d.revision), kind: "undo", entry: entry.id });
  }
  return { ...h, source, calls, service, doc, run, correct, view, now, context, titles, undo };
}

test("D40 the owner excludes routine work but keeps a separate major decision even if S3 replays both", async (t) => {
  const h = setup(t);
  await h.run();
  assert.deepEqual(
    h.doc().proposals.map((p) => p.title),
    [everyday, major]
  );
  const manual = changeTask(h.journal, {
    op: "create",
    domainScope: "work",
    title: everyday,
    notes: "自己添加的待办",
  });
  const before = h.doc();
  h.correct(correction);
  await h.run();
  const s3 = JSON.parse(h.calls.find((r) => r.stage === "S3")!.input);
  assert.equal(s3.memory[0].text, correction);
  assert.deepEqual(
    h.doc().proposals.map((p) => p.title),
    [major]
  );
  assert.deepEqual(s3.myRequests, [2]);
  assert.deepEqual(s3.answered, []);
  assert.deepEqual(s3.decided, []);
  assert.doesNotMatch(
    h.doc().conclusion + h.doc().reasons.join(""),
    /请立即|日常工作仍需|已完成|已答复|已转交/
  );
  assert.deepEqual(h.doc().evidence, before.evidence);
  assert.deepEqual(h.doc().decisions, []);
  assert.deepEqual(h.doc().proposals[0], before.proposals[1]);
  assert.deepEqual(
    listTasks(h.journal, h.docs.list()).filter((v) => v.origin === "user"),
    [manual]
  );
  assert.deepEqual(
    listTasks(h.journal, h.docs.list())
      .filter((v) => v.origin === "ai")
      .map((v) => v.title),
    [major]
  );
  const projection = briefProjection(h.journal, h.docs.list(), h.now());
  assert.deepEqual(
    projection.brief.items.map((v) => v.detail),
    [major]
  );
  assert.ok(entries(h.db).every((v) => v.kind === "correction"));
  assert.ok(!JSON.stringify(h.doc()).includes("张总"));
  assert.equal(h.db.sql.prepare("SELECT count(*) AS n FROM meta WHERE id GLOB 'delivery:*'").get()?.n, 0);
  assert.equal((await h.run()).calls.length, 0);
});

test("D40 only a direct first-person instruction can suppress a routine request", async (t) => {
  const h = setup(t);
  h.set(workspace, h.source([everyday]));
  await h.run();
  const text = "日常工作不用再提醒我。";
  for (const unconfirmed of [
    "张总说，日常工作不用再提醒我。",
    "“日常工作不用再提醒我。”",
    "例如，日常工作不用再提醒我。",
    "如果交接完成，日常工作不用再提醒我。",
    "日常工作不用再提醒我？",
    "请转述给他，日常工作不用再提醒我。",
    "我不是说日常工作不用再提醒我。",
    "我不只负责重大事项的决策。",
    "我没有说过我只负责重大事项的决策。",
    "别的项目，日常工作不用再提醒我。",
    "南溪试点日常工作不用再提醒我。",
    "这个项目去年就交给张总了。",
    "日常工作不用再提醒我，但周一除外。",
    "日常工作不能不提醒我。",
    "日常工作不用再提醒他。",
    "日常工作仍由我负责。",
    "我现在还负责重大事项的决策。",
    "请继续提醒我。",
    "这条错了。",
  ]) {
    h.correct(unconfirmed);
    assert.equal(h.context().memory?.routine?.reminders === false, false, unconfirmed);
    assert.equal(h.context().memory?.routine?.responsible === false, false, unconfirmed);
    h.undo(unconfirmed);
  }
  const old = h.doc();
  changeMemory(h.journal, { ...task(old.id, old.revision), kind: "preference", text });
  const before = h.doc();
  h.docs.change("edit", {
    ...task(before.id, before.revision),
    title: before.title,
    body: before.body + "\n\n" + text,
  });
  await h.run();
  assert.deepEqual(h.titles(), [everyday]);
  assert.equal(h.context().memory?.routine, undefined);
  assert.match(h.doc().body, /日常工作不用再提醒我/);
  h.correct(text);
  await h.run();
  assert.deepEqual(h.titles(), []);
  assert.deepEqual(briefProjection(h.journal, h.docs.list(), h.now()).alerts, []);
  assert.ok(h.doc().evidence.some((e) => e.quote.includes(everyday)));
  assert.doesNotMatch(h.doc().conclusion, /已办|完成|转交|张总/);
});

test("D40 a direct correction survives replay but only within that matter. Undo restores normal judgment", async (t) => {
  const h = setup(t);
  const other = "南溪试点";
  h.set(workspace, h.source([everyday]), h.source([everyday], other));
  await h.run();
  const prior = h.doc(other);
  const command = h.correct("日常工作不用再提醒我。");
  await h.run();
  assert.deepEqual(h.titles(), []);
  assert.deepEqual(h.doc(other), prior);
  const revoked = h.context();
  const revision = h.doc().revision;
  changeMemory(h.journal, command);
  assert.equal(h.doc().revision, revision);
  assert.equal((await h.run()).calls.length, 0);
  h.undo(command.text);
  assert.throws(() => guardMemory(h.journal, revoked.matter, revoked.at, revoked.memory), /失效/);
  changeMemory(h.journal, command);
  await h.run();
  assert.deepEqual(h.titles(), [everyday]);
  assert.deepEqual(h.doc(other), prior);
  assert.equal(h.view().length, 0);
});

test("D40 responsibility and reminders are independent. Later personal instructions and undo apply in order", async (t) => {
  const h = setup(t);
  await h.run();
  h.correct(correction);
  await h.run();
  assert.deepEqual(h.titles(), [major]);
  const returnToWork = h.correct("日常工作现在也由我负责。");
  await h.run();
  assert.deepEqual(h.titles(), [major]);
  const restore = h.correct("日常工作要继续提醒我。");
  await h.run();
  assert.deepEqual(h.titles(), [everyday, major]);
  const current = JSON.stringify(JSON.parse(h.calls.find((c) => c.stage === "S3")!.input).memory);
  assert.ok(current.includes("交给张总"));
  assert.doesNotMatch(current, /不用再提醒|只负责重大/);
  assert.ok(h.view().some((v) => v.text === correction && v.canUndo));
  assert.equal(reassertsRoutine(correction, topic, entries(h.db)), true);
  assert.equal(reassertsRoutine(restore.text, topic, entries(h.db)), false);
  assert.equal(reassertsRoutine("举例，日常工作不用再提醒我。", topic, entries(h.db)), false);
  h.undo(restore.text);
  await h.run();
  assert.deepEqual(h.titles(), [major]);
  h.undo(correction);
  await h.run();
  assert.deepEqual(h.titles(), [everyday, major]);
  assert.ok(h.view().some((v) => v.text === returnToWork.text));
  h.correct("我现在只负责重大事项的决策。");
  await h.run();
  assert.deepEqual(h.titles(), [major]);
});

test("D40 the five-hint model limit cannot silently re-enable a reminder or defeat the stale-memory guard", async (t) => {
  const h = setup(t);
  await h.run();
  const muted = h.correct("日常事务无需再提醒我。");
  for (const line of [
    "计划先在北区试行。",
    "压缩汇报篇幅。",
    "南区延期评估。",
    "补齐背景材料。",
    "先做抽检。",
    "讨论预算。",
  ])
    h.correct(line);
  await h.run();
  const prior = h.context();
  assert.equal(prior.memory?.hints.length, 5);
  assert.ok(!JSON.stringify(prior.memory?.hints).includes("日常事务"));
  assert.deepEqual(h.titles(), [major]);
  h.undo(muted.text);
  const current = recallMemory(h.journal, prior.matter, h.now());
  assert.deepEqual(current?.hints, prior.memory?.hints);
  assert.notEqual(current?.digest, prior.memory?.digest);
  assert.throws(() => guardMemory(h.journal, prior.matter, h.now(), prior.memory), /失效/);
  await h.run();
  assert.deepEqual(h.titles(), [everyday, major]);
});

test("D40 preserve uncertain or consequential work, including a joint sentence and an urgent routine exception", async (t) => {
  const h = setup(t);
  const mixed = [
    "整理材料",
    "汇总日常资料并决定重大投资是否启动",
    "紧急处理例行检查中的异常",
    "决定是否恢复日常工作",
    "处理非日常事项",
    "处理常规工作以外的事务",
    "整理日常台账并联系投标方",
  ];
  h.set(workspace, h.source([everyday, ...mixed]));
  await h.run();
  assert.deepEqual(h.titles(), [everyday, ...mixed]);
  h.correct("我不再负责日常工作。");
  await h.run();
  assert.deepEqual(h.titles(), mixed);
});

test("D40 omitted routine mail never becomes an unchecked nudge, fact of completion or S4 preview", async (t) => {
  const h = setup(t, mailbox);
  h.set(mailbox, h.source(["回复日常工作台账"]));
  await h.run();
  assert.match(h.doc().conclusion, /未核实/);
  h.correct("本项目的日常工作不用再提醒我。");
  await h.run();
  const input = JSON.parse(h.calls.find((c) => c.stage === "S3")!.input);
  for (const key of ["myRequests", "answered", "unchecked", "decided", "missing"])
    assert.deepEqual(input[key], [], key);
  assert.deepEqual(h.titles(), []);
  assert.ok(!h.calls.some((c) => c.stage === "S4"));
  assert.doesNotMatch(h.doc().conclusion, /已回复|已完成|未核实|应处理/);
});

const analysis = { summary: "原文保留", support: [], links: [], unknowns: [], calculations: [] };
test("D40 changing only S3 labels, priority or presentation cannot bring a routine action back", async (t) => {
  const h = setup(t);
  await h.run();
  h.correct("日常工作不再由我负责。");
  await h.run();
  const ctx = h.context();
  const action: Candidate = {
    kind: "todo",
    request: 1,
    refs: [1, 2],
    title: everyday,
    why: "应尽快处理",
    due: "",
    target: 0,
    priority: "critical",
    options: [],
    risk: "",
    cost: "low",
  };
  for (const kind of ["todo", "decision", "plan", "draft", "patch"]) {
    const result = judge(ctx, analysis, {
      conclusion: "已提交日常工作台账。",
      reasons: ["请立即整理日常工作台账。"],
      refs: [1, 2],
      actions: [{ ...action, kind }],
    });
    assert.deepEqual(result.candidates, []);
    assert.doesNotMatch(result.conclusion + result.reasons.join(""), /已提交|立即/);
  }
  const swapped = judge(ctx, analysis, {
    conclusion: "来信要求处理。",
    reasons: [],
    refs: [1, 2],
    actions: [
      { ...action, request: 2 },
      { ...action, request: 2, kind: "decision", title: major, options: h.doc().proposals[0].options },
    ],
  });
  assert.deepEqual(
    swapped.candidates.map((c) => c.title),
    [major]
  );
  const independent = judge(ctx, analysis, {
    conclusion: everyday,
    reasons: [],
    refs: [1],
    actions: [
      action,
      {
        ...action,
        request: 2,
        refs: [2],
        kind: "decision",
        title: major,
        options: h.doc().proposals[0].options,
      },
    ],
  });
  assert.equal(independent.conclusion, major);
  assert.ok(independent.support.includes(ctx.matter.facts[1].view.id));
  const clipped = structuredClone(ctx);
  const first = clipped.matter.facts[0];
  first.original.text = first.original.text.replace(everyday + "。", everyday + "并决定重大投资。");
  first.claim.quote = first.claim.quote.split(everyday)[0] + everyday;
  first.claim.end = first.claim.start + first.claim.quote.length;
  assert.deepEqual(JSON.parse(judgeRequest(clipped, analysis).input).myRequests, [1, 2]);
});

test("D40 a clear project-specific request to stop reminders survives a later daily request and respects major exceptions", async (t) => {
  const h = setup(t);
  await h.run();
  const active = "北辰试点的日常工作不用再提醒我，重大事项仍要提醒我。";
  h.correct(active);
  await h.run();
  assert.deepEqual(h.titles(), [major]);
  h.set(workspace, h.source(["汇总例行报表", major]));
  await h.run();
  assert.deepEqual(h.titles(), [major]);
  const removed = h.correct("请恢复日常工作提醒。");
  await h.run();
  assert.deepEqual(h.titles(), ["汇总例行报表", major]);
  h.undo(removed.text);
  await h.run();
  assert.deepEqual(h.titles(), [major]);
  h.undo(active);
  h.correct("请不要再提醒我日常工作。");
  await h.run();
  assert.deepEqual(h.titles(), [major]);
  h.correct("日常工作由我处理，请恢复提醒。");
  await h.run();
  assert.deepEqual(h.titles(), ["汇总例行报表", major]);
  h.correct("日常工作不用再提醒我。");
  await h.run();
  const s3 = JSON.parse(h.calls.find((c) => c.stage === "S3")!.input);
  assert.match(JSON.stringify(s3.memory), /日常工作由我处理/);
  assert.doesNotMatch(JSON.stringify(s3.memory), /请恢复提醒/);
});

test("A fresh A after contrary B takes effect once. Replaying any receipt is inert and undo returns to B", async (t) => {
  const h = setup(t);
  await h.run();
  const local = async () => {
    const recheck = h.doc().recheck!;
    assert.ok(recheck);
    const grant = h.journal.start(fixtureModel, h.db.auth.revision, undefined, {
      trigger: "retry",
      focus: [],
      recheck,
    });
    const result = await new Pipeline(h.journal, grant, h.service, new AbortController().signal).execute();
    assert.equal(result.status, "completed", result.issues.join());
    assert.ok(result.calls.every((c) => c.stage !== "S1"));
  };
  const a = "日常工作不用再提醒我。";
  const first = h.correct(a);
  await local();
  assert.deepEqual(h.titles(), [major]);
  const b = h.correct("日常工作要继续提醒我。");
  await local();
  assert.deepEqual(h.titles(), [everyday, major]);
  assert.ok(h.view().find((r) => r.text === a)?.canReassert);
  changeMemory(h.journal, first);
  assert.equal(h.doc().recheck, undefined);
  const again = h.correct(a);
  await local();
  assert.deepEqual(h.titles(), [major]);
  const revision = h.doc().revision;
  const repeated = h.view().filter((r) => r.text === a);
  assert.equal(repeated.length, 2);
  assert.ok(!repeated[0].canReassert);
  h.correct(a);
  for (const command of [first, b, again]) changeMemory(h.journal, command);
  assert.equal(h.doc().revision, revision);
  changeMemory(h.journal, { ...task(h.doc().id, h.doc().revision), kind: "undo", entry: repeated[0].id });
  await local();
  assert.deepEqual(h.titles(), [everyday, major]);
  assert.deepEqual(
    h
      .view()
      .filter((r) => r.text === a)
      .map((r) => r.id),
    [repeated[1].id]
  );
  changeMemory(h.journal, again);
  assert.equal(h.doc().recheck, undefined);
});

test("A scoped handover is visible, editing its paragraph withdraws the restrictions without losing another edit", async (t) => {
  const h = setup(t);
  await h.run();
  const text = "去年交给张总，我只负责重大决策，日常不提醒。";
  h.correct(text);
  await h.run();
  const page = h.docs.library().find((p) => p.body.includes(text))!;
  assert.ok(page);
  assert.deepEqual(h.context().memory?.routine, { responsible: false, reminders: false });
  assert.deepEqual(h.titles(), [major]);
  assert.ok(!h.context().notes.some((s) => s.includes("张总")));
  const changed = page.body.replace("本人更正：" + text, "沟通方式另行商议。");
  h.docs.change("edit", { ...task(page.id, page.revision), title: page.title, body: changed });
  await h.run();
  assert.equal(h.context().memory?.routine, undefined);
  assert.deepEqual(h.titles(), [everyday, major]);
  assert.ok(h.view().some((v) => v.text === text && !v.active && v.canReassert));
  h.undo(text);
  await h.run();
  assert.ok(h.docs.library().some((p) => p.body.includes("沟通方式另行商议。")));
});
