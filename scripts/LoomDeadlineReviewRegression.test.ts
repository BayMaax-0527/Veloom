import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { arrangeBrief, buildBrief } from "../packages/context-loom/src/core/Brief.js";
import { briefSnapshot } from "../packages/shared/src/LoomBrief.js";
import { iso, key, type Binding, type Original } from "../packages/context-loom/src/core/Contracts.js";
import { deadlineReviews } from "../packages/context-loom/src/core/DeadlineReview.js";
import { currentDeliveryPreview } from "../packages/context-loom/src/core/DeliveryMaterial.js";
import { sourceImpact } from "../packages/context-loom/src/core/Forget.js";
import { dayMs } from "../packages/context-loom/src/core/Journal.js";
import { changeMemory } from "../packages/context-loom/src/core/Memory.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { fixtureModel, replay } from "./fixtures/CoreReplay.js";
import { capture, mailbox, noon, original, owner, workspace } from "./fixtures/CoreSamples.js";

type Harness = ReturnType<typeof setUp>;
const day = (n: number) => iso(Date.parse(noon) + n * dayMs);
const scope = { group: "渠道组", period: "2026年四季度", topic: "北辰试点" };
const prefix = "渠道组 2026年四季度 北辰试点。";
const action = "提交试点申请";
const due = day(45);
const request = (date = due) => owner.name + "，请在" + date + "前" + action + "。";
const brief = (h: Harness) => buildBrief(h.journal, h.docs.list(), iso(h.journal.now()));
const reviews = (h: Harness, waiting: (id: string) => boolean = () => false) =>
  deadlineReviews(
    h.journal,
    iso(h.journal.now()),
    (doc, proposals) =>
      key(
        doc.id,
        proposals.map((p) => p.request)
      ),
    waiting
  );
async function setup(
  t: TestContext,
  date = due,
  text = request(date),
  binding: Binding = workspace,
  extra: Partial<Original> = {},
  subject = owner.name
) {
  const h = setUp(t, [binding]);
  h.set(binding, original(prefix + text, "要求", { when: noon, ...extra }));
  const report = await h.run({
    ...h.service,
    async infer(q) {
      const input = JSON.parse(q.input);
      const output =
        q.stage === "S1"
          ? {
              results: [
                {
                  block: 1,
                  status: "facts",
                  reason: "",
                  claims: [
                    {
                      ...scope,
                      kind: "request",
                      subject,
                      quote: text,
                      attribute: "提交",
                      value: action,
                      effective: "",
                    },
                  ],
                },
              ],
            }
          : q.stage === "S3"
            ? {
                refs: [1],
                conclusion: "本人收到提交申请的要求。",
                reasons: [],
                actions: input.myRequests.map((n: number) => ({
                  kind: "todo",
                  title: action,
                  why: "原文明确要求本人提交。",
                  request: n,
                  refs: [n],
                  target: 0,
                  due: date,
                  priority: "high",
                  options: [],
                  cost: "low",
                  risk: "",
                })),
              }
            : replay(q);
      return { text: JSON.stringify(output), reported: fixtureModel, tokens: 1 };
    },
  });
  assert.equal(report.status, "completed", report.issues.join());
  h.set(binding);
  return h;
}

const baseline = (h: Harness) => String(h.db.sql.prepare("SELECT basis FROM matters").get()?.basis);
async function retire(h: Harness) {
  h.advance(31 * dayMs);
  const run = await h.run();
  assert.equal(run.status, "completed", run.issues.join());
  assert.deepEqual(run.calls, []);
  assert.equal(h.db.sql.prepare("SELECT 1 FROM originals").get(), undefined);
}

test("A 45-day obligation becomes a local review close to its deadline without reactivating tasks", async (t) => {
  const h = await setup(t);
  assert.equal(brief(h).items[0]?.due, due);
  const [d] = h.docs.list();
  const [p] = d.proposals;
  const history = h.docs.history(d.id);
  await retire(h);
  assert.equal(h.docs.list()[0].status, "history");
  assert.match(baseline(h), /^deadline:v1:[a-f0-9]{64}$/);
  assert.deepEqual(brief(h).changes, []);
  assert.deepEqual(reviews(h), []);
  h.advance(12 * dayMs);
  assert.deepEqual(brief(h).items, []);
  assert.equal(brief(h).notify, false);
  assert.deepEqual(listTasks(h.journal, h.docs.list()), []);
  assert.equal(reviews(h).length, 1, "No deadline review at day 43 although the deadline is on day 45");
  const [review] = reviews(h);
  assert.equal(review.deadlineReview, true);
  const pending = brief(h);
  assert.deepEqual(pending.changes, [{ ...review, unread: true }]);
  assert.deepEqual(briefSnapshot(pending).items, []);
  assert.equal(pending.conflicts.length, 0);
  arrangeBrief(h.journal, h.docs.list(), { op: "seen", id: pending.readId, section: "visible" });
  assert.equal(brief(h).changes[0].unread, true);
  arrangeBrief(h.journal, h.docs.list(), { op: "seen", id: pending.readId, section: "changes" });
  const read = brief(h);
  assert.deepEqual(
    read.changes,
    [{ ...review, unread: false }],
    "expanding the group must not erase what the user is reading"
  );
  assert.equal(read.readId, pending.readId);
  assert.equal(read.notify, false);
  assert.equal(review.matter, d.id);
  assert.equal(review.title, scope.topic);
  assert.equal(review.risk, false);
  assert.match(review.detail, /尚未核实是否已完成或改期/);
  assert.ok(review.detail.includes(due));
  assert.doesNotMatch(JSON.stringify(review), /待办|已逾期|必须|提交试点申请|陈澈|workspace:one/);
  assert.deepEqual(
    reviews(h, (id) => id === key(d.id, [p.request])),
    []
  );
  assert.deepEqual(reviews(h), [review]);
  assert.equal(currentDeliveryPreview(h.journal, { id: d.id, revision: d.revision, proposal: p.id }), false);
  assert.deepEqual(h.docs.history(d.id), history);
  assert.deepEqual(h.docs.list()[0].evidence, []);
  assert.deepEqual(h.docs.list()[0].proposals, []);
  assert.throws(() => h.docs.inspect(d.id, d.evidence[0].id), /已经失效/);
  assert.throws(() => h.docs.change("decide", { ...task(d.id, d.revision), proposal: p.id, choice: 0 }));
  assert.equal(h.db.sql.prepare("SELECT 1 FROM dependencies").get(), undefined);
  assert.equal(h.db.sql.prepare("SELECT 1 FROM blocks").get(), undefined);
  assert.equal(h.db.sql.prepare("SELECT 1 FROM meta WHERE id GLOB 'delivery:*'").get(), undefined);
  h.advance(2 * dayMs);
  assert.deepEqual(brief(h).changes, []);
  assert.deepEqual(reviews(h), []);
  await h.run();
  assert.equal(baseline(h), "");
  assert.deepEqual(h.docs.history(d.id), history);
});

test("The review window starts exactly seven days before a deadline, stays stable during aging and cannot replay future data", async (t) => {
  const h = await setup(t);
  h.advance(38 * dayMs - 1);
  assert.deepEqual(reviews(h), []);
  const prior = baseline(h);
  h.advance(1);
  const shown = reviews(h);
  assert.equal(shown.length, 1);
  assert.equal(baseline(h), prior);
  assert.ok(h.db.sql.prepare("SELECT 1 FROM originals").get());
  const grant = h.journal.start(fixtureModel, h.db.auth.revision);
  assert.equal(grant.asOf, day(38));
  assert.deepEqual(reviews(h), []);
  h.journal.cancel();
  assert.deepEqual(reviews(h), shown);
  assert.equal(h.db.sql.prepare("SELECT 1 FROM originals").get(), undefined);
  h.advance(dayMs);
  await h.run();
  assert.deepEqual(reviews(h), shown);
  h.advance(-dayMs);
  assert.deepEqual(reviews(h), []);
});

for (const stamp of ["2027年1月22日12:00", "2027-01-22 12:00:00+08:00", day(365)]) {
  test("A supported full clock survives an ordinary sealed rollover " + stamp, async (t) => {
    const h = await setup(t, stamp);
    await retire(h);
    h.advance((stamp === day(365) ? 332 : 12) * dayMs);
    assert.equal(reviews(h).length, 1);
  });
}

for (const [name, stamp, text] of [
  ["missing clock", "2027-01-22"],
  ["relative", "下周五前"],
  ["invalid day", "2027-02-29 17:00"],
  ["invalid hour", "2027-01-22 25:00"],
  ["later than one year", day(366)],
  ["truncated clock", "2027-01-22T04:00", request()],
  ["an appointment", due, request().replace("前", "后开始")],
  ["two clocks", due, request().replace("请在", "请在" + day(44) + "或")],
  ["a condition", due, request().replace("请在", "如果获批，请在")],
  ["a cancelled request", due, request().replace("请在", "不再需要在")],
  ["a different assignee", due, request().replace("请在", "请周南在")],
] as const) {
  test("No history marker for " + name, async (t) => {
    const h = await setup(t, stamp, text);
    await retire(h);
    assert.equal(baseline(h), "");
    h.advance(12 * dayMs);
    assert.deepEqual(reviews(h), []);
  });
}

test("The quote may not omit a condition, a withdrawal, or a different responsible person", async (t) => {
  const before = await setup(t, due, request(), workspace, { text: prefix + "如审批通过，" + request() });
  const after = await setup(t, due, request(), workspace, {
    text: prefix + request() + "后续取消这项安排。",
  });
  const peer = await setup(t, due, request().replace(owner.name, "方华"), workspace, {}, "方华");
  for (const h of [before, after, peer]) {
    await retire(h);
    assert.equal(baseline(h), "");
    h.advance(12 * dayMs);
    assert.deepEqual(reviews(h), []);
  }
});

test("A powerless, edited, answered, signed, pending or damaged source cannot acquire a reminder on expiration", async (t) => {
  for (const reason of [
    "paused",
    "pending",
    "empty",
    "inactive",
    "incomplete",
    "other owner",
    "edited",
    "answered",
    "signature",
    "wrong read",
  ]) {
    const h = await setup(t);
    const [doc] = h.docs.list();
    const edit = task(doc.id, doc.revision);
    if (reason === "paused") h.configure([workspace, capture], { ...owner, paused: [workspace.source] });
    if (reason === "other owner") h.configure([workspace], { ...owner, name: "方华" });
    if (reason === "pending") h.db.run("UPDATE matters SET state='pending'");
    if (reason === "empty") h.db.run("UPDATE matters SET basis=''");
    if (reason === "inactive") h.db.run("UPDATE originals SET active=0");
    if (reason === "incomplete") h.db.run("UPDATE blocks SET result=NULL");
    if (reason === "wrong read") h.db.run("UPDATE originals SET seen=seen-1");
    if (reason === "edited") h.docs.change("edit", { ...edit, title: doc.title, body: "已取消申请。" });
    if (reason === "answered") changeMemory(h.journal, { ...edit, kind: "sent", text: "我已经答复对方。" });
    if (reason === "signature")
      h.db.set("delivery:test", { status: "authorized", item: { ...edit, proposal: doc.proposals[0].id } });
    await retire(h);
    assert.equal(baseline(h), "", reason);
    h.advance(12 * dayMs);
    assert.deepEqual(reviews(h), [], reason);
  }
});

test("Pausing hides a review, unrelated pauses preserve it, withdrawal and erasure cannot revive it", async (t) => {
  const h = await setup(t);
  const [d] = h.docs.list();
  await retire(h);
  h.advance(12 * dayMs);
  const [r] = reviews(h);
  assert.ok(r);
  assert.equal(brief(h).changes.length, 1);
  h.configure([workspace, capture], { ...owner, paused: [capture.source] });
  await h.run();
  assert.deepEqual(reviews(h), [r]);
  h.configure([workspace, capture], { ...owner, paused: [workspace.source] });
  assert.deepEqual(brief(h).changes, []);
  assert.deepEqual(reviews(h), []);
  await h.run();
  assert.deepEqual(reviews(h), []);
  h.configure([workspace, capture]);
  await h.run();
  assert.deepEqual(reviews(h), [r]);
  h.configure([capture]);
  assert.deepEqual(brief(h).changes, []);
  assert.deepEqual(reviews(h), []);
  h.configure([workspace, capture]);
  await h.run();
  assert.deepEqual(reviews(h), []);
  const impact = sourceImpact(h.db, [workspace.source], h.db.auth.revision);
  h.journal.configure({ ...h.db.auth, bindings: [capture] }, h.db.auth.revision, impact);
  assert.equal(h.db.sql.prepare("SELECT 1 FROM matters WHERE id=?").get(d.id), undefined);
  assert.deepEqual(reviews(h), []);
});

test("A later self-report, different identity, damaged seal or changed historical body invalidates the review", async (t) => {
  for (const reason of ["adopted", "sent", "owner", "digest", "body", "unmarked"]) {
    const h = await setup(t);
    await retire(h);
    h.advance(12 * dayMs);
    assert.equal(reviews(h).length, 1);
    const [d] = h.docs.list();
    if (reason === "adopted" || reason === "sent")
      changeMemory(h.journal, { ...task(d.id, d.revision), kind: reason, text: "本人确认已处理" });
    if (reason === "owner") h.configure([workspace], { ...owner, name: "方华" });
    if (reason === "digest") h.db.run("UPDATE matters SET basis=?", "deadline:v1:" + "0".repeat(64));
    if (reason === "unmarked") h.db.run("UPDATE matters SET basis=''");
    if (reason === "body") h.db.run("UPDATE matters SET data=json_set(data,'$.proposals[0].due',?)", day(46));
    assert.deepEqual(reviews(h), [], reason);
  }
});

test("A different version at the same exact locator suppresses an obsolete review even after it leaves the window", async (t) => {
  const h = await setup(t, day(75));
  await retire(h);
  h.advance(7 * dayMs);
  h.set(workspace, original("不再需要原申请。", "要求", { when: day(38) }));
  await h.run();
  h.advance(30 * dayMs);
  assert.deepEqual(reviews(h), []);
  h.set(workspace);
  h.advance(1);
  await h.run();
  assert.equal(baseline(h), "");
  assert.deepEqual(reviews(h), []);
});

test("Ignoring a proposal also silences its later review, including a sensitive proposal", async (t) => {
  for (const title of ["本期要求", "机密薪酬"]) {
    const h = await setup(t, day(85), request(day(85)), workspace, { title });
    const initial = brief(h);
    assert.equal(initial.items.length, 1);
    const reply = arrangeBrief(h.journal, h.docs.list(), {
      op: "arrange",
      snapshot: briefSnapshot(initial),
      instruction: "第一项忽略",
    });
    assert.deepEqual(reply.held, [1]);
    await retire(h);
    h.advance(50 * dayMs);
    assert.equal(reviews(h).length, 1);
    assert.deepEqual(brief(h).changes, []);
    assert.deepEqual(brief(h).items, []);
    assert.deepEqual(brief(h).later, []);
    assert.equal(brief(h).notify, false);
  }
});

test("Personal and sensitive reviews reveal no content, exact time, source label or participant", async (t) => {
  const personal = await setup(t, due, request(), { ...workspace, domain: "personal" });
  const sensitive = await setup(t, due, request(), workspace, { title: "机密薪酬" });
  for (const h of [personal, sensitive]) {
    await retire(h);
    h.advance(12 * dayMs);
    const [r] = reviews(h);
    assert.equal(r.risk, true);
    assert.doesNotMatch(JSON.stringify(r), /渠道组|北辰|项目资料|提交|薪酬|陈澈|2027|04:00|申请/);
    assert.match(r.detail, /尚未核实/);
  }
});

test("Only supported locators can be checked. A request to reply by mail cannot be re-certified from expired evidence", async (t) => {
  const connector: Binding = { ...workspace, category: "cli", source: "cli:pilot", label: "收件" };
  const mcp: Binding = { ...connector, category: "mcp", source: "mcp:pilot" };
  const mail = {
    object: "45/1",
    actor: "other@example.test",
    locator: "收件箱 · UID 45/1 · <ask@example.test>",
    mail: {
      message: "<ask@example.test>",
      recipient: mailbox.account,
      direct: true,
      sentBySelf: false,
      replyTo: "",
    },
  };
  const ok = [
    await setup(t, due, request(), capture, { locator: "2026-12-08#要求" }),
    await setup(t, due, request(), mailbox, mail),
    await setup(t, due, request(), connector, {
      object: key(connector.source, "要求"),
      locator: "收件 · 要求",
    }),
    await setup(t, due, request(), mcp, { object: key(mcp.source, "要求"), locator: "收件 · 要求" }),
  ];
  const excluded = [
    await setup(t, due, request().replace("前提交", "前回复并提交"), mailbox, mail),
    await setup(t, due, request(), mailbox, { ...mail, mail: { ...mail.mail, direct: false } }),
    await setup(t, due, request(), { ...workspace, category: "calendar" }),
    await setup(t, due, request(), { ...workspace, category: "chat" }),
    await setup(t, due, request(), workspace, { locator: "另一个文件" }),
  ];
  for (const h of [...ok, ...excluded]) {
    await retire(h);
    h.advance(12 * dayMs);
    assert.equal(reviews(h).length, ok.includes(h) ? 1 : 0, h.db.auth.bindings[0].category);
  }
});
