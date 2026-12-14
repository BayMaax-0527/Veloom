import assert from "node:assert/strict";
import { test } from "node:test";
import { briefProjection } from "../packages/context-loom/src/core/Brief.js";
import { entries, writeEntry } from "../packages/context-loom/src/core/MemoryStore.js";
import { makeSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { workspace } from "./fixtures/CoreSamples.js";
import { memoryFlow, period } from "./fixtures/MemoryFlow.js";

const later = "2026年二季度";
const idea = "考虑添置咖啡机。";
const goal = "长期改善夜班衔接";

test("D17 a different quarter's goal cannot pin an old idea in hints, storage or history", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  const first = h.doc();
  assert.deepEqual(
    entries(h.db).map((e) => e.text),
    [idea]
  );
  h.days(45);
  h.set(workspace, h.material("夜班交接已有计划。", "交接", later));
  await h.read();
  h.add("goal", goal, later);
  assert.notEqual(h.doc(later).id, first.id);
  h.days(55);
  h.calls.length = 0;
  h.set(workspace, h.material("夜班记录已复核。", "交接", later));
  await h.read();
  const requests = h.calls.filter((c) => c.stage === "S3");
  assert.ok(requests.some((c) => c.input.includes(goal)));
  const observed = {
    entries: entries(h.db).map((e) => e.text),
    hints: h.recall(later)?.hints.map((v) => v.text),
    visible: h.view(later).map((v) => v.text),
    inPrompt: requests.some((c) => c.input.includes("咖啡机")),
    inHistory: !!h.doc(),
    inSnapshot: makeSnapshot(h.db).data.entries.some((v) => v.id === first.id),
  };
  assert.deepEqual(observed, {
    entries: [goal],
    hints: [goal],
    visible: [goal],
    inPrompt: false,
    inHistory: false,
    inSnapshot: false,
  });
  assert.deepEqual(listTasks(h.journal, h.docs.list()), []);
  assert.deepEqual(briefProjection(h.journal, h.docs.list(), h.now()).alerts, []);
  assert.equal(h.doc(later).insights, undefined);
  assert.equal(h.db.sql.prepare("PRAGMA foreign_key_check").get(), undefined);
});

test("D17 an earlier goal remains available without keeping every subsequent idea alive", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material("夜班记录已复核。"));
  await h.read();
  h.add("goal", goal);
  h.days(45);
  h.set(workspace, h.material(idea, "下期", later));
  await h.read();
  assert.ok(h.view(later).some((v) => v.kind === "goal" && v.fromPeriod === period));
  h.days(90);
  h.set(workspace);
  await h.read();
  assert.deepEqual(
    entries(h.db).map((e) => e.text),
    [goal]
  );
  assert.equal(h.doc(later), undefined);
  assert.equal(h.doc().status, "history");
});

test("D17 undo ends a real link even with a second goal in the same scene", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  h.add("goal", "改善休息区，配置咖啡机");
  const own = h.view().find((v) => v.kind === "goal")!;
  h.days(60);
  h.set(workspace, h.material("夜班交接已有计划。", "交接", later));
  await h.read();
  h.add("goal", goal, later);
  h.days(45);
  h.set(workspace);
  h.tick();
  assert.ok(h.view().some((v) => v.kind === "idea"));
  h.undo(own.id);
  h.tick();
  assert.deepEqual(
    entries(h.db).map((v) => v.text),
    [goal]
  );
  assert.equal(h.doc().status, "history");
  assert.deepEqual(h.view(), []);
});

test("D17 the short trace of a retired goal has no power to renew an idea", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  h.add("goal", "配置咖啡机");
  h.days(85);
  const linked = entries(h.db).find((v) => v.kind === "goal")!;
  h.db.tx(() => writeEntry(h.db, { ...linked, retiredAt: h.now() }));
  h.days(5);
  h.set(workspace);
  await h.read();
  assert.deepEqual(h.view(), []);
  assert.deepEqual(
    entries(h.db).map((v) => v.id),
    [linked.id]
  );
  h.days(25);
  h.tick();
  assert.deepEqual(entries(h.db), []);
});

test("D17 a new goal after expiry cannot resurrect an idea between maintenance passes", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  h.days(91);
  assert.deepEqual(h.view(), []);
  h.add("goal", goal);
  assert.deepEqual(
    h.view().map((v) => v.text),
    [goal]
  );
  h.set(workspace);
  await h.read();
  assert.deepEqual(
    entries(h.db).map((v) => v.text),
    [goal]
  );
});

test("D17 an explicit goal withdrawal supersedes the prior link without rewriting the user's own notes", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material("考虑月度轮值试点。"));
  await h.read();
  h.add("goal", "优先保证轮值试点");
  h.days(40);
  h.add("goal", "取消试点目标，转为保交付");
  h.days(60);
  h.set(workspace);
  await h.read();
  assert.deepEqual(
    h.view().map((v) => [v.text, v.active, v.canUndo]),
    [
      ["取消试点目标，转为保交付", true, true],
      ["优先保证轮值试点", false, true],
    ]
  );
  assert.ok(entries(h.db).every((v) => v.kind === "goal"));
  assert.equal(h.doc().status, "history");
});

for (const [name, object, text] of [
  ["rewording one file", "记录", "讨论是否添置咖啡机。"],
  ["copying a quotation verbatim", "抄录", idea],
])
  test("D17 switching periods and " + name + " never resets the clock", async (t) => {
    const h = memoryFlow(t);
    h.set(workspace, h.material(idea));
    await h.read();
    const initial = entries(h.db)[0];
    h.days(45);
    h.set(workspace, h.material(text, object, later));
    await h.read();
    assert.deepEqual(
      h.view(later).map((v) => v.text),
      [text]
    );
    assert.ok(entries(h.db).every((v) => v.supportedAt === initial.supportedAt));
    h.days(55);
    h.set(workspace);
    await h.read();
    assert.deepEqual(entries(h.db), []);
    assert.equal(h.doc(), undefined);
    assert.equal(h.doc(later), undefined);
    h.days(5);
    h.set(workspace, h.material(text, object, "2026年三季度"));
    await h.read();
    assert.deepEqual(entries(h.db), []);
  });

test("D17 the same topic still accepts a genuinely new idea next quarter", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  h.days(45);
  const next = h.material("考虑增加夜班接驳车。", "接送", later);
  h.set(workspace, next);
  await h.read();
  h.days(55);
  h.set(workspace);
  await h.read();
  const items = entries(h.db);
  assert.equal(items.length, 1);
  assert.equal(items[0].text, "考虑增加夜班接驳车。");
  assert.equal(items[0].supportedAt, next.when);
  assert.equal(h.doc(), undefined);
  assert.equal(h.doc(later).status, "history");
});

for (const [object, independent] of [
  ["批示", false],
  ["记录", false],
  ["新决定", true],
] as const) {
  test("D17 a new period requires independent support, checked with " + object, async (t) => {
    const h = memoryFlow(t);
    h.set(workspace, h.material("考虑月度轮值。"));
    await h.read();
    h.days(30);
    const approval = h.material("正式批准月度轮值，已安排试点。", "批示");
    h.set(workspace, approval);
    await h.read();
    assert.equal(entries(h.db)[0].supportedAt, approval.when);
    h.days(15);
    const copy =
      object === "记录"
        ? h.material("考虑月度轮值。", "抄录", later)
        : h.material("提议月度轮值。", "记录", later);
    h.set(workspace, copy);
    await h.read();
    assert.deepEqual(
      h.view(later).map((v) => v.text),
      [object === "记录" ? "考虑月度轮值。" : "提议月度轮值。"]
    );
    h.days(20);
    const next = h.material("正式批准月度轮值并推进。", object, later);
    h.set(workspace, next);
    await h.read();
    const item = entries(h.db).find((v) => v.period === later)!;
    assert.equal(item.supportedAt, independent ? next.when : approval.when);
    h.days(56);
    h.set(workspace);
    await h.read();
    assert.deepEqual(
      entries(h.db).map((v) => v.period),
      independent ? [later] : []
    );
  });
}

test("D17 an unrelated authorized workspace has its own lifetime even for identical quotations", async (t) => {
  const other = { ...workspace, source: "workspace:two", account: "two", fingerprint: "bound-two" };
  const h = memoryFlow(t, [workspace, other]);
  h.set(workspace, h.material(idea));
  await h.read();
  h.days(95);
  h.set(workspace);
  await h.read();
  assert.deepEqual(entries(h.db), []);
  const fresh = h.material(idea, "记录", later);
  h.set(other, fresh);
  await h.read();
  assert.deepEqual(
    entries(h.db).map((v) => v.supportedAt),
    [fresh.when]
  );
});

test("D17 a negated cancellation and a later reaffirmation do not interrupt a valid link", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material("考虑月度轮值试点。"));
  await h.read();
  h.add("goal", "不取消试点目标，继续优化月度轮值");
  h.days(100);
  h.set(workspace);
  await h.read();
  assert.ok(h.view().some((v) => v.kind === "idea"));
  h.add("goal", "长期继续完成轮值试点");
  h.tick();
  assert.ok(h.view().some((v) => v.kind === "idea"));
});

for (const copyPeriod of [period, later])
  test("D17 an initial batch can deliver a newer copy first in " + copyPeriod, async (t) => {
    const h = memoryFlow(t);
    const first = h.material(idea, "源文件", period, "夜班管理");
    h.days(5);
    h.set(workspace, h.material(idea, "抄录", copyPeriod, "夜班管理"), first);
    await h.read();
    const memory = entries(h.db);
    assert.ok(memory.length > 0);
    assert.deepEqual(new Set(memory.map((v) => v.supportedAt)), new Set([first.when]));
    h.days(85);
    h.set(workspace);
    await h.read();
    assert.deepEqual(entries(h.db), []);
    assert.equal(h.docs.list().length, 0);
  });

test("D17 same period and source cannot renew an idea when the active goal concerns another object", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  h.add("goal", "改善休息区，配置咖啡机");
  h.days(31);
  h.add("goal", goal);
  h.days(60);
  assert.ok(!h.view().some((m) => m.kind === "idea"));
  h.set(workspace);
  await h.read();
  assert.ok(!entries(h.db).some((m) => m.kind === "idea"));
});
