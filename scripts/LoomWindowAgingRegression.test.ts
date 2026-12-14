import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { arrangeBrief, buildBrief } from "../packages/context-loom/src/core/Brief.js";
import { briefSnapshot } from "../packages/shared/src/LoomBrief.js";
import { hash, iso, key, type Services } from "../packages/context-loom/src/core/Contracts.js";
import { dayMs, Journal } from "../packages/context-loom/src/core/Journal.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import type { StoredCoverage } from "../packages/context-loom/src/core/WindowAging.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { sourceImpact } from "../packages/context-loom/src/core/Forget.js";
import { changeMemory, memoryView } from "../packages/context-loom/src/core/Memory.js";
import { makeSnapshot, parseSnapshot, restoreSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { letter, setUp, task } from "./fixtures/CoreHarness.js";
import {
  capture,
  isolatedRoot,
  mailbox,
  original,
  owner,
  samples,
  sent,
  workspace,
} from "./fixtures/CoreSamples.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { memoryFlow, period } from "./fixtures/MemoryFlow.js";

type Harness = ReturnType<typeof setUp>;
function setup(t: TestContext) {
  return setUp(t, [workspace, mailbox, sent, capture]);
}

async function targeted(h: Harness, service: Services = h.service) {
  const grant = h.journal.start(fixtureModel, h.db.auth.revision, undefined, {
    trigger: "capture",
    focus: [capture.source],
  });
  return new Pipeline(
    h.journal,
    grant,
    {
      ...service,
      async *read(b, opts) {
        assert.equal(b.source, capture.source);
        yield* service.read(b, opts);
      },
    },
    new AbortController().signal
  ).execute();
}

const brief = (h: Harness) => buildBrief(h.journal, h.docs.list(), iso(h.journal.now()));
const tasks = (h: Harness) => listTasks(h.journal, h.docs.list());
const count = (h: Harness, table: string) =>
  Number(h.db.sql.prepare("SELECT count(*) n FROM " + table).get()?.n);

for (const kind of ["decision", "draft"] as const) {
  test(
    "A capture-only event ages an unrelated 31-day " + kind + " without reading or recertifying its sources",
    async (t) => {
      const h = setup(t);
      h.seed();
      await h.run();
      if (kind === "draft") {
        h.decision();
        await h.run();
      }
      const [d] = h.docs.list();
      assert.equal(d.proposals[0].kind, kind);
      assert.equal(brief(h).items.length, 1);
      assert.equal(tasks(h).length, 1);
      const previous = h.journal.coverage().find((c) => c.source === mailbox.source)!;
      h.advance(31 * dayMs);
      const run = await targeted(h);
      assert.equal(run.status, "completed", run.issues.join());
      assert.deepEqual(run.calls, []);
      const kept = h.journal.coverage().find((c) => c.source === mailbox.source)!;
      assert.equal(kept.until, previous.until);
      assert.equal(kept.retained, true);
      const [doc] = h.docs.list();
      assert.deepEqual(
        {
          status: doc.status,
          tasks: tasks(h).length,
          brief: brief(h).items.length,
          dependencies: count(h, "dependencies"),
          blocks: count(h, "blocks"),
          raw: count(h, "originals"),
        },
        { status: "history", tasks: 0, brief: 0, dependencies: 0, blocks: 0, raw: 0 }
      );
      assert.equal(h.docs.history(d.id).at(-1)?.body, d.body);
      assert.equal(doc.revision, d.revision);
      assert.equal(doc.conclusion, "");
    }
  );
}

test("An idle client, held brief snapshot or stale decision cannot reuse the expired evidence, even before any new run", async (t) => {
  const h = setup(t);
  h.seed();
  await h.run();
  const [before] = h.docs.list();
  const snapshot = briefSnapshot(brief(h));
  const choice = () =>
    h.docs.change("decide", {
      ...task(before.id, before.revision),
      proposal: before.proposals[0].id,
      choice: 0,
    });
  h.advance(29 * dayMs); // Fixture evidence was one day old at the first read.
  const edge = await targeted(h);
  assert.equal(edge.calls.length, 0);
  assert.equal(brief(h).items.length, 1);
  assert.equal(count(h, "originals"), 3);
  h.advance(1);
  const held = [before];
  assert.equal(h.docs.list()[0].status, "history");
  assert.equal(buildBrief(h.journal, held, iso(h.journal.now())).items.length, 0);
  assert.equal(listTasks(h.journal, held).length, 0);
  assert.deepEqual(
    arrangeBrief(h.journal, held, { op: "arrange", instruction: "全部按建议处理", snapshot }).skipped,
    [1]
  );
  assert.throws(choice, /依据/);
  assert.throws(() => h.docs.inspect(before.id, before.evidence[0].id), /失效/);
  assert.equal(count(h, "originals"), 3, "reading a projection never mutates storage");
  await targeted(h);
  assert.equal(count(h, "originals"), 0);
  assert.equal(h.docs.history(before.id).length, 1);
});

test("The rolling cutoff retires a draft and its work, not human drafts, goals, manual tasks, historical locators or authorization fences", async (t) => {
  const h = setup(t);
  h.seed();
  await h.run();
  h.decision();
  await h.run();
  const [d] = h.docs.list();
  const text = "保留我上次的手改草稿。";
  const mine = h.docs.change("preview", {
    ...task(d.id, d.revision),
    proposal: d.proposals[0].id,
    body: text,
  });
  changeMemory(h.journal, { ...task(d.id, mine.revision), kind: "goal", text: "长期跟进人才建设" });
  const own = changeTask(h.journal, { op: "create", title: "本人独立安排", domainScope: "work" });
  await h.run();
  const history = h.docs.history(d.id);
  const backup = makeSnapshot(h.db);
  assert.ok(count(h, "work") > 0);
  h.advance(31 * dayMs);
  await targeted(h);
  assert.equal(count(h, "work"), 0);
  assert.equal(count(h, "originals"), 0);
  const [archived] = h.docs.list();
  assert.equal(archived.status, "history");
  assert.deepEqual(archived.decisions, []);
  assert.equal(archived.proposals[0].body, text);
  assert.equal(archived.proposals[0].state, "changed");
  assert.equal(archived.proposals[0].replacement, undefined);
  assert.deepEqual(h.docs.history(d.id), history);
  assert.ok(memoryView(h.journal, archived).some((v) => v.kind === "goal"));
  assert.deepEqual(
    tasks(h).map((v) => [v.actionId, v.status]),
    [[own.actionId, "pending"]]
  );
  assert.equal(brief(h).items.length, 0);
  assert.equal(brief(h).changes.length, 0);
  const after = parseSnapshot(makeSnapshot(h.db));
  assert.deepEqual(after, backup);
  assert.equal(after.data.entries[0].references.length, d.evidence.length);
  assert.doesNotMatch(JSON.stringify(after), /长期跟进人才建设|"prepared"|"replacement"/);
  const db = new CoreDatabase(isolatedRoot(t));
  try {
    restoreSnapshot(db, after);
    const j = new Journal(db, h.journal.now);
    j.configure({ ...h.db.auth, revision: db.auth.revision }, db.auth.revision);
    const grant = j.start(fixtureModel, db.auth.revision, undefined, { focus: [capture.source] });
    await new Pipeline(j, grant, h.service, new AbortController().signal).execute();
    assert.deepEqual(new Documents(j).list(), []);
    assert.equal(makeSnapshot(db).data.withheld?.sealed, 1);
  } finally {
    db.close();
  }
  const impact = sourceImpact(h.db, [workspace.source], h.db.auth.revision);
  assert.equal(impact.originals, 0);
  assert.equal(impact.matters, 1);
  assert.equal(impact.notes, 1);
  assert.equal(impact.versions, history.length);
  h.journal.configure({ ...h.db.auth, bindings: [mailbox, sent, capture] }, h.db.auth.revision, impact);
  assert.deepEqual(h.docs.list(), []);
  assert.throws(() => h.docs.history(d.id), /无权/);
  assert.equal(makeSnapshot(h.db).data.entries.length, 0);
  assert.equal(h.db.sql.prepare("PRAGMA foreign_key_check").get(), undefined);
  assert.equal(tasks(h)[0].actionId, own.actionId);
});

const expiredMark = "封存专用旧字段";
const oldDate = (h: Harness) => iso(h.journal.now() - 29 * dayMs);

async function mixed(t: TestContext) {
  const h = setup(t);
  const older = original(samples.role + expiredMark, "旧材料", { when: oldDate(h) });
  h.set(
    workspace,
    older,
    original(samples.pilot, "试点"),
    original(samples.guide, "说明书.md"),
    original(samples.sales, "独立资料")
  );
  await h.run();
  const current = () => h.docs.list().find((d) => d.topic === "北辰试点")!;
  const unrelated = () => h.docs.list().find((d) => d.topic === "营收复核")!;
  assert.equal(current().proposals[0].kind, "patch");
  assert.ok(current().evidence.some((e) => e.quote.includes(expiredMark)));
  h.service.calls.length = 0;
  h.advance(2 * dayMs);
  return { ...h, current, unrelated };
}

test("Mixed retained evidence is reconsidered from live sealed observations only. An independent file action and an unrelated matter survive", async (t) => {
  const h = await mixed(t);
  const previous = h.unrelated();
  const run = await targeted(h);
  assert.equal(run.status, "completed", run.issues.join());
  assert.deepEqual(
    run.sources?.map((v) => v.source),
    [capture.source]
  );
  assert.deepEqual(
    run.calls.map((c) => c.stage),
    ["S2", "S3", "S4"]
  );
  assert.doesNotMatch(JSON.stringify(h.service.calls), /封存专用旧字段|旧材料|营收复核/);
  assert.equal(h.current().status, "current");
  assert.equal(h.current().proposals[0].kind, "patch");
  assert.ok(!h.current().evidence.some((e) => e.quote.includes(expiredMark)));
  assert.doesNotMatch(h.current().body, /张总负责/);
  assert.deepEqual(h.unrelated(), previous);
  assert.deepEqual(
    brief(h).items.map((i) => i.matter),
    [h.current().id]
  );
  assert.deepEqual(
    tasks(h).map((i) => i.threadKey),
    [h.current().id]
  );
  assert.equal(count(h, "originals"), 3);
  assert.equal(count(h, "dependencies"), 3);
  assert.equal(h.journal.coverage().find((c) => c.source === workspace.source)?.retained, true);
  assert.equal((await targeted(h)).calls.length, 0);
  const backup = parseSnapshot(makeSnapshot(h.db));
  assert.ok(
    !backup.data.entries.find((e) => e.id === h.current().id)?.references.some((e) => e.locator === "旧材料")
  );
});

test("A mixed-window retry survives cancellation and rebuilds only eligible sources. A paused source cannot enter the model", async (t) => {
  const h = await mixed(t);
  h.journal.start(fixtureModel, h.db.auth.revision, undefined, { focus: [capture.source] });
  h.journal.cancel();
  assert.equal(h.current().status, "pending");
  assert.equal(tasks(h).length, 0);
  assert.equal(count(h, "originals"), 3);
  h.configure([workspace, mailbox, sent, capture], { ...owner, paused: [workspace.source] });
  assert.equal((await targeted(h)).calls.length, 0);
  assert.equal(h.current().status, "pending");
  assert.equal(h.journal.coverage().find((c) => c.source === workspace.source)?.status, "disabled");
  h.configure([workspace, mailbox, sent, capture]);
  assert.equal((await targeted(h)).calls.length, 0);
  h.set(workspace, ...h.sources.get(workspace.source)!.filter((o) => o.object !== "旧材料"));
  assert.equal((await h.run()).status, "completed");
  assert.equal(h.current().status, "current");
  assert.equal(h.current().proposals[0].kind, "patch");
  assert.doesNotMatch(JSON.stringify(h.service.calls), /封存专用旧字段/);
});

test("A signed preview loses authority as soon as an input rolls out, well before the ticket deadline. Rolling the clock back never revives it", async (t) => {
  const h = setup(t);
  const now = h.journal.now();
  const message = "<request@veloom.test>";
  const ask = letter();
  const when = iso(now - 30 * dayMs + 60000);
  h.set(mailbox, { ...ask, when, origin: key(mailbox.account, message), mail: { ...ask.mail!, message } });
  h.set(workspace, original(samples.approved, "批准", { when }));
  await h.run();
  const [doc] = h.docs.list();
  const item = { id: doc.id, revision: doc.revision, proposal: doc.proposals[0].id };
  const writer = new DeliveryJournal(h.journal);
  const m = writer.handle({ op: "review", item }).material!;
  assert.ok(m);
  const route = hash("offline-route");
  const signed = writer.handle({
    op: "authorize",
    item,
    seal: m.seal,
    route,
    window: { notBefore: iso(now), expiresAt: iso(now + 300000) },
  }).receipt!;
  assert.equal(signed.status, "authorized");
  h.advance(61000);
  assert.throws(() => writer.handle({ op: "review", item }), /时窗/);
  assert.equal(writer.handle({ op: "prepare", ticket: signed.ticket }).receipt?.status, "changed");
  assert.throws(() =>
    h.docs.change("preview", { ...task(doc.id, doc.revision), proposal: item.proposal, body: "继续使用" })
  );
  await targeted(h);
  assert.equal(h.docs.list()[0].status, "history");
  h.advance(-61000);
  assert.throws(() => h.journal.start(fixtureModel, h.db.auth.revision), /逆序/);
  assert.equal(h.docs.list()[0].status, "history");
  assert.equal(writer.handle({ op: "claim", ticket: signed.ticket, route, seal: m.seal }).nonce, undefined);
  assert.throws(() => writer.handle({ op: "review", item }));
  h.db.close();
  const reopened = new CoreDatabase(h.root);
  try {
    const j = new Journal(reopened, h.journal.now);
    assert.equal(new Documents(j).list()[0].status, "history");
    assert.equal(new DeliveryJournal(j).handle({ op: "list" }).list![0].status, "changed");
    assert.throws(() => j.start(fixtureModel, reopened.auth.revision), /逆序/);
  } finally {
    reopened.close();
  }
});

test("A backwards jump hides future decisions and interrupts an in-flight run before model dispatch", async (t) => {
  const h = setup(t);
  h.seed();
  await h.run();
  const [d] = h.docs.list();
  h.advance(-1);
  assert.equal(h.docs.list()[0].status, "pending");
  assert.equal(tasks(h).length, 0);
  assert.equal(brief(h).items.length, 0);
  assert.throws(
    () => h.docs.change("decide", { ...task(d.id, d.revision), proposal: d.proposals[0].id, choice: 0 }),
    /依据/
  );
  assert.throws(() => h.journal.start(fixtureModel, h.db.auth.revision), /逆序/);
  h.advance(1);
  assert.equal(tasks(h).length, 1);
  h.set(capture, original(samples.sales, "new-capture"));
  h.service.calls.length = 0;
  const run = await targeted(h, {
    ...h.service,
    async *read(b, o) {
      h.advance(-1000);
      yield* h.service.read(b, o);
    },
  });
  assert.equal(run.status, "failed");
  assert.deepEqual(h.service.calls, []);
  assert.equal(count(h, "originals"), 3);
  h.advance(1000);
  assert.equal((await targeted(h)).status, "completed");
  assert.ok(h.docs.list().some((v) => v.topic === "营收复核"));
});

test("An expired request and its human ruling never reach a new model pass, a still-live independent note remains", async (t) => {
  const h = setup(t);
  h.seed();
  h.set(mailbox, { ...letter(samples.ask + expiredMark), when: oldDate(h) });
  await h.run();
  h.decision();
  await h.run();
  const [d] = h.docs.list();
  assert.equal(d.proposals[0].kind, "draft");
  const note = "本人单独记录近期情况";
  const edited = "本人据原信写下的旧批注";
  const body = [edited, ...d.body.split("\n\n").slice(1), note].join("\n\n");
  h.docs.change("edit", { ...task(d.id, d.revision), title: d.title, body });
  await h.run();
  h.advance(2 * dayMs);
  h.service.calls.length = 0;
  const result = await targeted(h);
  assert.equal(result.status, "completed", result.issues.join());
  const [current] = h.docs.list();
  assert.equal(current.status, "current");
  assert.deepEqual(current.decisions, []);
  assert.deepEqual(current.proposals, []);
  assert.doesNotMatch(current.conclusion, /已(?:经)?(?:回复|完成|上报)/);
  assert.ok(current.evidence.every((v) => v.source === workspace.source));
  assert.deepEqual(
    h.service.calls.map((v) => v.stage),
    ["S2", "S3"]
  );
  for (const v of h.service.calls) {
    const input = JSON.parse(v.input);
    assert.deepEqual(input.decisions, []);
    assert.deepEqual(input.notes, [note]);
    assert.doesNotMatch(v.input, /封存专用旧字段|本人据原信写下的旧批注|周三前回复确认|候补另列/);
  }
  assert.ok(h.docs.history(current.id).some((v) => v.body.includes(edited)));
  assert.equal(tasks(h).length, 0);
  assert.equal(brief(h).items.length, 0);
  assert.equal((await targeted(h)).calls.length, 0);
});

test("A failed unrelated reader cannot keep expired originals pinned or invent a completion. A malformed focus rolls back", async (t) => {
  const h = setup(t);
  h.seed();
  await h.run();
  h.advance(31 * dayMs);
  const last = h.journal.latest()!;
  assert.throws(
    () => h.journal.start(fixtureModel, h.db.auth.revision, undefined, { focus: ["foreign"] }),
    /未授权/
  );
  assert.equal(count(h, "originals"), 3);
  assert.equal(h.journal.latest()!.runId, last.runId);
  const failed = await targeted(h, {
    ...h.service,
    async *read() {
      throw new Error("捕获来源不可读");
    },
  });
  assert.equal(failed.status, "partial");
  assert.equal(failed.calls.length, 0);
  assert.equal(h.docs.list()[0].status, "history");
  assert.equal(count(h, "originals"), 0);
  assert.equal(count(h, "dependencies"), 0);
  assert.equal(brief(h).items.length, 0);
  assert.equal(brief(h).changes.length, 0);
  assert.equal(h.journal.coverage().find((v) => v.source === capture.source)?.status, "failed");
  assert.equal(h.journal.coverage().find((v) => v.source === mailbox.source)?.retained, true);
});

test("A scheduled edit backed only by current originals keeps its prior proof when unrelated records of the same source age out", async (t) => {
  const h = setup(t);
  const now = h.journal.now();
  const when = iso(now - 30 * dayMs + 60000);
  h.set(
    workspace,
    original(samples.pilot, "要求.md"),
    original(samples.guide, "说明书.md"),
    original(samples.sales, "无关资料", { when })
  );
  await h.run();
  const d = h.docs.list().find((v) => v.topic === "北辰试点")!;
  const item = { id: d.id, revision: d.revision, proposal: d.proposals[0].id };
  const prior = h.journal.coverage().find((v) => v.source === workspace.source)!;
  const writer = new DeliveryJournal(h.journal);
  const m = writer.handle({ op: "review", item }).material!;
  const scheduled = writer.handle({
    op: "authorize",
    item,
    seal: m.seal,
    route: hash("offline"),
    window: { notBefore: iso(now), expiresAt: iso(now + 300000) },
  }).receipt!;
  h.advance(62000);
  const run = await targeted(h);
  assert.equal(run.status, "completed", run.issues.join());
  assert.equal(run.calls.length, 0);
  assert.equal(count(h, "originals"), 2);
  assert.deepEqual(
    h.docs.list().find((v) => v.id === item.id),
    d
  );
  const retained = h.journal.coverage().find((v) => v.source === workspace.source)!;
  assert.equal(retained.retained, true);
  assert.equal(retained.until, prior.until);
  assert.equal(retained.received, prior.received);
  assert.equal(writer.handle({ op: "prepare", ticket: scheduled.ticket }).material?.seal, m.seal);
});

async function staged(t: TestContext) {
  const h = setup(t);
  const now = h.journal.now();
  const files = [original(samples.pilot, "操作.md"), original(samples.guide, "说明书.md")];
  h.set(
    workspace,
    ...files,
    original(samples.sales, "一", { when: iso(now - 30 * dayMs + 60000) }),
    original(samples.role.replace("北辰试点", "独立事项"), "二", { when: iso(now - 30 * dayMs + 120000) })
  );
  await h.run();
  const d = h.docs.list().find((v) => v.topic === "北辰试点")!;
  const item = { id: d.id, revision: d.revision, proposal: d.proposals[0].id };
  const writer = new DeliveryJournal(h.journal);
  const review = () => writer.handle({ op: "review", item }).material!.seal;
  const coverage = () => h.db.get<StoredCoverage>("SELECT data FROM coverage WHERE id=?", workspace.source)!;
  const replace = (proof: StoredCoverage) =>
    h.db.run("UPDATE coverage SET data=? WHERE id=?", JSON.stringify(proof), workspace.source);
  return { ...h, files, item, review, coverage, replace };
}

test("Rotating page proofs cannot renew the read or change the original count. Repeated aging and a new full read start distinct ledgers", async (t) => {
  const h = await staged(t);
  const proof = h.review();
  const read = h.coverage();
  assert.equal(read.received, 4);
  assert.equal(read.aged, undefined);
  h.advance(61000);
  await targeted(h);
  const one = h.coverage();
  assert.equal(one.aged?.count, 1);
  assert.equal(one.received, 4);
  assert.equal(h.review(), proof);
  for (let i = 0; i < 10; i++) assert.equal((await targeted(h)).calls.length, 0);
  assert.deepEqual(h.coverage(), one);
  assert.equal(h.db.sql.prepare("SELECT 1 FROM receipts WHERE source=?").get(workspace.source), undefined);
  h.advance(60000);
  await targeted(h);
  const two = h.coverage();
  assert.equal(two.aged?.count, 2);
  assert.equal(two.until, read.until);
  assert.equal(two.fingerprint, read.fingerprint);
  assert.equal(two.received, 4);
  assert.equal("aged" in h.journal.coverage().find((v) => v.source === workspace.source)!, false);
  assert.equal(h.review(), proof);
  const damaged = [
    { ...two, aged: one.aged },
    { ...two, received: 3 },
    { ...two, aged: undefined },
    { ...two, aged: { ...two.aged!, count: 1 } },
    { ...two, aged: { ...two.aged!, seal: "0".repeat(64) } },
    { ...two, aged: { ...two.aged!, at: h.journal.now() + 1 } },
  ];
  for (const value of damaged) {
    h.replace(value);
    assert.throws(h.review, /核对|时窗|更新/);
  }
  h.replace(two);
  assert.equal(h.review(), proof);
  h.set(workspace, ...h.files);
  await h.run();
  const full = h.coverage();
  assert.equal(full.received, 2);
  assert.equal(full.aged, undefined);
  assert.equal(h.review(), proof);
  h.replace({ ...full, aged: two.aged });
  assert.throws(h.review, /核对|时窗|更新/);
  h.replace(full);
  assert.equal(h.review(), proof);
});

for (const failure of ["wrong generation", "unfinished block", "missing active row"]) {
  test("Aged counts cannot excuse a previously damaged read with " + failure, async (t) => {
    const h = await staged(t);
    assert.ok(h.review());
    if (failure === "unfinished block")
      h.db.run("UPDATE blocks SET result=NULL WHERE parent IN (SELECT id FROM originals WHERE object='一')");
    else
      h.db.run(
        failure === "wrong generation"
          ? "UPDATE originals SET seen=seen-1 WHERE object='一'"
          : "UPDATE originals SET active=0 WHERE object='一'"
      );
    h.advance(61000);
    await targeted(h);
    assert.equal(h.coverage().aged, undefined);
    assert.throws(h.review, /核对|时窗|更新/);
  });
}

test("Even valid local aging cannot outlive the source-specific run after 100 events", async (t) => {
  const h = await staged(t);
  h.advance(180000);
  await targeted(h);
  const read = h.coverage();
  assert.equal(read.aged?.count, 2);
  assert.ok(h.review());
  for (let n = 1; n < 100; n++) {
    const grant = h.journal.start(fixtureModel, h.db.auth.revision, undefined, { focus: [capture.source] });
    h.journal.cancel();
    assert.equal(h.journal.latest()?.runId, grant.runId);
  }
  assert.equal(h.db.sql.prepare("SELECT 1 FROM runs WHERE generation=1").get(), undefined);
  assert.deepEqual(h.coverage(), read);
  assert.throws(h.review, /核对|时窗|更新/);
});

test("A retained sent listing from the same clock tick cannot prove a newly actionable current request", async (t) => {
  const h = setup(t);
  h.set(mailbox, letter());
  await h.run();
  assert.deepEqual(tasks(h), []);
  h.set(capture, original(samples.approved, "新增批示"));
  const result = await targeted(h);
  assert.equal(result.status, "completed", result.issues.join());
  const coverage = h.journal.coverage().find((c) => c.source === sent.source)!;
  assert.equal(coverage.retained, true);
  assert.equal(coverage.until, result.startedAt);
  assert.deepEqual(tasks(h), []);
  assert.equal(brief(h).items.length, 0);
  assert.match(h.docs.list()[0].conclusion, /已发送邮件未核实，无法确认是否已回复/);
  await h.run();
  assert.equal(tasks(h)[0]?.actionKind, "draft");
});

test("An idle calendar stops contributing conflicts at the evidence boundary before a local-only event can trim it", async (t) => {
  const cal = {
    ...workspace,
    source: "calendar:private",
    category: "calendar" as const,
    domain: "personal" as const,
    localOnly: true,
  };
  const h = setUp(t, [cal, capture]);
  const now = h.journal.now();
  const calendar = { start: iso(now + 3600000), end: iso(now + 7200000), cancelled: false };
  h.set(
    cal,
    original("私人日程", "old", { calendar, when: iso(now - 30 * dayMs + 60000) }),
    original("独立日程", "fresh", { calendar })
  );
  await h.run();
  assert.equal(brief(h).conflicts.length, 1);
  h.advance(61000);
  assert.equal(brief(h).conflicts.length, 0);
  assert.equal(count(h, "originals"), 2);
  assert.equal((await targeted(h)).calls.length, 0);
  assert.equal(count(h, "originals"), 1);
  assert.equal(brief(h).conflicts.length, 0);
});

test("Capture-only events apply normal memory lifetime rules without refreshing support for expired ideas", async (t) => {
  const h = memoryFlow(t, [workspace, capture]);
  h.set(
    workspace,
    h.material("考虑从行政组开始试行月度轮值。"),
    h.material("考虑推迟推进。", "另案", period, "其他试点")
  );
  await h.read();
  h.add("goal", "持续改善轮值");
  const previous = h.view().find((v) => v.kind === "idea")!;
  h.days(31);
  assert.equal((await targeted(h)).calls.length, 0);
  assert.equal(count(h, "originals"), 0);
  assert.equal(h.doc().status, "history");
  assert.equal(h.doc(period, "其他试点").status, "history");
  h.days(60);
  assert.equal((await targeted(h)).calls.length, 0);
  assert.equal(h.doc(period, "其他试点"), undefined);
  assert.deepEqual(
    h.view().find((v) => v.kind === "idea"),
    previous
  );
  assert.ok(h.view().some((v) => v.kind === "goal"));
  assert.deepEqual(tasks(h), []);
});
