import assert from "node:assert/strict";
import { test } from "node:test";
import { hash } from "../packages/context-loom/src/core/Contracts.js";
import { maintainMemory, memoryView, pruneMemory } from "../packages/context-loom/src/core/Memory.js";
import { entries, storage, MAX_AUTOMATIC, MAX_BYTES } from "../packages/context-loom/src/core/MemoryStore.js";
import { makeSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { task } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { mailbox, workspace } from "./fixtures/CoreSamples.js";
import { memoryFlow, period } from "./fixtures/MemoryFlow.js";

const idea = "考虑从行政组开始试行月度轮值。";
const assign = "公司正式任命王明担任项目负责人，即日生效。";
const later = "2026年二季度";

test("D17 an idea's own file, rewrites, replays, view count and model wording never extend its life", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  const first = h.doc();
  const [note] = entries(h.db);
  assert.equal(note.kind, "idea");
  assert.equal(note.createdAt, h.now());
  assert.equal(h.recall(), undefined);
  const baseline = hash(entries(h.db));
  for (let i = 0; i < 5; i++) {
    assert.equal((await h.read()).calls.length, 0);
    assert.deepEqual(
      h.view().map((v) => v.text),
      [idea]
    );
  }
  assert.equal(hash(entries(h.db)), baseline);
  h.days(45);
  h.set(workspace, h.material("建议讨论从行政组开始试行月度轮值。"));
  await h.read();
  const [next] = entries(h.db);
  assert.equal(next.id, note.id);
  assert.equal(next.createdAt, note.createdAt);
  assert.equal(next.supportedAt, note.supportedAt);
  h.days(44);
  h.set(workspace);
  await h.read();
  assert.equal(h.doc().status, "history");
  assert.equal(h.view().length, 1);
  h.days(1);
  h.tick();
  assert.equal(entries(h.db).length, 0);
  assert.equal(h.doc(), undefined);
  assert.deepEqual(memoryView(h.journal, first), []);
  assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes("行政组"));
  h.days(10);
  h.set(workspace, h.material(idea));
  await h.read();
  assert.equal(entries(h.db).length, 0);
  assert.ok(h.doc());
});

test("D17 new independent, matching support extends an idea once and rewriting that source does not", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  const [old] = entries(h.db);
  h.days(45);
  h.set(workspace, h.material("正式批准月度轮值，已安排试点。", "批示"));
  await h.read();
  const [fresh] = entries(h.db);
  assert.equal(fresh.createdAt, old.createdAt);
  assert.equal(fresh.supportedAt, h.now());
  assert.equal(fresh.supporters?.length, 1);
  h.days(30);
  h.set(workspace, h.material("正式批准月度轮值，已安排试点并推进。", "批示"));
  await h.read();
  assert.equal(entries(h.db)[0].supportedAt, fresh.supportedAt);
  h.days(40);
  h.set(workspace);
  await h.read();
  assert.equal(entries(h.db).length, 1);
  h.days(20);
  h.tick();
  assert.equal(entries(h.db).length, 0);
  assert.equal(h.doc().status, "history");
});

test("D17 an unrelated update and an explicit cancellation do not count as support", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  const [old] = entries(h.db);
  h.days(46);
  h.set(workspace, h.material("已安排仓库整理。", "仓库"), h.material("正式批准取消月度轮值。", "停止"));
  await h.read();
  assert.equal(entries(h.db)[0].supportedAt, old.supportedAt);
  assert.equal(h.recall(), undefined);
  h.days(45);
  h.set(workspace);
  await h.read();
  assert.equal(entries(h.db).length, 0);
});

test("D13 / D17 an explicit long-running goal protects its linked idea until undone", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea), h.material("考虑延后启动。", "其他", period, "其他试点"));
  await h.read();
  h.add("goal", "持续改善月度轮值");
  h.days(100);
  h.set(workspace);
  await h.read();
  assert.equal(h.doc(period, "其他试点"), undefined);
  assert.equal(h.doc().status, "history");
  assert.deepEqual(new Set(h.view().map((v) => v.kind)), new Set(["goal", "idea"]));
  h.days(270);
  h.tick();
  assert.equal(h.view().length, 2);
  h.undo(h.view().find((v) => v.kind === "goal")!.id);
  h.tick();
  assert.equal(h.view().length, 0);
  assert.equal(entries(h.db).length, 0);
  assert.equal(h.doc().status, "history");
});

test("D46 only a scoped, confirmed appointment records a duty and the next holder replaces its slot", async (t) => {
  const h = memoryFlow(t);
  h.set(
    workspace,
    h.material(assign),
    h.material("董事会拟任命李明担任项目负责人。", "草案"),
    h.material("董事会正式任命张华担任项目负责人，明年生效。", "将来"),
    h.material("王明、李明、赵悦在讨论重启，仍未作决定。", "成员")
  );
  await h.read();
  const first = entries(h.db);
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, "collaborator");
  assert.equal(first[0].text, "王明 · 项目负责人");
  assert.equal(h.recall(), undefined);
  assert.throws(() => h.undo(first[0].id), /本人记录/);
  h.days(45);
  h.set(workspace, h.material("本轮进展已登记。", "下期", later));
  await h.read();
  const next = h.recall(later);
  assert.ok(next?.hints.some((hint) => hint.kind === "collaborator"));
  assert.doesNotMatch(JSON.stringify(next), /王明|李明|赵悦|张华/);
  h.days(4);
  h.set(workspace, h.material("公司正式任命陈芸担任项目负责人，即日生效。", "接任", later));
  await h.read();
  assert.deepEqual(
    entries(h.db).map((x) => x.text),
    ["陈芸 · 项目负责人"]
  );
  assert.equal(h.recall(later), undefined);
  assert.equal(
    h.view().some((x) => x.kind === "collaborator"),
    false
  );
});

test("D46 equal-time conflicting appointments are not promoted to current responsibilities", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(assign), h.material("公司正式任命周鸿担任项目负责人，即日生效。", "另一份"));
  await h.read();
  assert.equal(entries(h.db).length, 0);
});

test("D46 a verified departure cannot leave an old duty active after the source leaves the window", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(assign));
  await h.read();
  assert.equal(entries(h.db).length, 1);
  h.days(15);
  h.set(workspace, h.material("王明上周已卸任项目负责人。", "更新"));
  await h.read();
  h.days(45);
  h.set(workspace, h.material("下一期排班开始。", "下期", later));
  await h.read();
  assert.equal(h.recall(later), undefined);
  assert.equal(h.view(later).length, 0);
});

test("D17 cancellation does not resurface as an old idea next quarter, even for a long goal", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  h.add("goal", "降低轮值的交接成本");
  h.days(20);
  h.set(workspace, h.material("正式批准取消月度轮值。", "取消决定"));
  await h.read();
  h.days(45);
  h.set(workspace, h.material("新一期任务开始。", "下期", later));
  await h.read();
  assert.deepEqual(
    h.recall(later)?.hints.map((hint) => hint.kind),
    ["goal"]
  );
});

test("D11 automated history retirement excludes hand-edited, formally decided and delivered work", async (t) => {
  const h = memoryFlow(t);
  h.set(
    workspace,
    h.material("周报同步完毕。"),
    h.material("日常整理完毕。", "编辑", period, "档案整理"),
    h.material("日常整理完毕。", "交付", period, "通知"),
    h.material("正式批准月度轮值。", "批准", period, "批准流程"),
    h.material("已记录一笔合同款。", "重要", period, "回款")
  );
  await h.read();
  const edited = h.doc(period, "档案整理");
  h.docs.change("edit", {
    ...task(edited.id, edited.revision),
    title: "本人确认",
    body: edited.body + "\n\n保留",
  });
  h.db.set("delivery:signed", { item: { id: h.doc(period, "通知").id } });
  h.set(workspace);
  h.days(179);
  await h.read();
  assert.equal(h.doc().status, "history");
  h.days(2);
  h.tick();
  assert.equal(h.doc(), undefined);
  assert.equal(h.doc(period, "档案整理").title, "本人确认");
  assert.equal(h.doc(period, "通知").status, "history");
  assert.equal(h.doc(period, "批准流程").status, "history");
  assert.equal(h.doc(period, "回款").status, "history");
  assert.ok(makeSnapshot(h.db));
  assert.equal(h.db.sql.prepare("PRAGMA foreign_key_check").get(), undefined);
});

test("D11 / D47 a failed or stale transaction cannot age or promote a signal", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  const before = hash(entries(h.db));
  h.days(100);
  const grant = h.journal.start(fixtureModel, h.db.auth.revision);
  assert.throws(() => maintainMemory(h.journal, grant), /阶段/);
  h.journal.advance(grant, "S1");
  h.journal.advance(grant, "S2");
  h.journal.advance(grant, "S3");
  h.journal.advance(grant, "S4");
  assert.throws(() => maintainMemory(h.journal, grant), /事务/);
  assert.throws(
    () =>
      h.db.tx(() => {
        maintainMemory(h.journal, grant);
        throw new Error("回滚模拟");
      }),
    /回滚模拟/
  );
  assert.equal(hash(entries(h.db)), before);
  h.journal.cancel();
  assert.throws(() => h.db.tx(() => maintainMemory(h.journal, grant)), /取消/);
  assert.equal(hash(entries(h.db)), before);
});

test("D47 only separately grounded outcomes with reasons can become historical review cues", async (t) => {
  const h = memoryFlow(t);
  const decision = h.material("正式批准月度轮值。", "批示");
  h.set(workspace, decision, h.material("反馈结果，月度轮值邮件已发出。", "邮件"));
  await h.read();
  assert.deepEqual(h.view(), []);
  h.days(1);
  h.set(workspace, decision, h.material("反馈结果，月度轮值审核通过。", "简报"));
  await h.read();
  assert.deepEqual(h.view(), []);
  h.days(1);
  h.set(workspace, decision, h.material("反馈结果，因漏填周三的12条月度轮值记录，审计未通过。", "结论"));
  await h.read();
  const [example] = h.view();
  assert.equal(example.kind, "case");
  assert.match(example.text, /核|审计/);
  assert.ok(!example.canUndo);
  assert.equal(h.recall(), undefined);
  h.days(50);
  h.set(workspace, h.material("新一期月度轮值开始。", "安排", later));
  await h.read();
  const [hint] = h.recall(later)!.hints;
  assert.equal(hint.kind, "case");
  assert.doesNotMatch(hint.text, /周三|12/);
  assert.match(hint.text, /漏填/);
  assert.deepEqual(h.doc(later).decisions, []);
  assert.deepEqual(h.doc(later).proposals, []);
});

test("D17 adding an independent source after a rewrite binds both authorities without cloning the idea", async (t) => {
  const h = memoryFlow(t, [workspace, mailbox]);
  const initial = h.material(idea);
  h.set(workspace, initial);
  await h.read();
  h.days(20);
  h.set(workspace, h.material("考虑优化月度轮值方案。"));
  h.set(
    mailbox,
    h.material("正式批准月度轮值，已安排推进。", "批示", period, "排班优化", "运营组", {
      actor: "mgr@example.test",
      mail: { direct: true, sentBySelf: false, recipient: mailbox.account, replyTo: "", message: "<a>" },
    })
  );
  await h.read();
  const seen = entries(h.db);
  assert.ok(seen.length > 0 && seen.every((v) => v.authorities.length === 2));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].createdAt, initial.when);
  assert.equal(seen[0].supportedAt, h.now());
  h.configure([workspace]);
  h.db.tx(() => pruneMemory(h.db));
  assert.deepEqual(entries(h.db), []);
});

test("D17 dated support discovered after day ninety counts only if it was actually issued inside that window", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  h.days(83);
  const dated = h.material("正式批准月度轮值，已安排试点。", "批复");
  h.days(17);
  h.set(workspace, dated);
  await h.read();
  assert.equal(entries(h.db)[0].supportedAt, dated.when);
  h.days(74);
  h.set(workspace, h.material("正式批准月度轮值，已安排推进。", "过期批复"));
  await h.read();
  assert.deepEqual(entries(h.db), []);
});

test("D35 engine changes discard automatic extraction-dependent cues and retain explicit personal preferences", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  h.add("preference", "排班记录分点写");
  assert.equal(entries(h.db).length, 2);
  h.configure([workspace], undefined, "new-provider");
  h.db.tx(() => pruneMemory(h.db));
  assert.deepEqual(
    entries(h.db).map((v) => v.kind),
    ["preference"]
  );
});

// Measure the complete main database, including indexes and reusable pages.
// WAL file allocation is deliberately separate from live payload size.
function footprint({ sql }: ReturnType<typeof memoryFlow>["db"]) {
  const pages = Number(sql.prepare("PRAGMA page_count").get()?.page_count);
  const free = Number(sql.prepare("PRAGMA freelist_count").get()?.freelist_count);
  const size = Number(sql.prepare("PRAGMA page_size").get()?.page_size);
  const counts = sql
    .prepare(`SELECT (SELECT count(*) FROM library_heads WHERE state='current') active,
    (SELECT count(*) FROM library_versions) versions, (SELECT count(*) FROM library_nodes) paragraphs,
    (SELECT count(*) FROM receipts) receipts,(SELECT count(*) FROM originals) originals,
    (SELECT count(*) FROM meta WHERE id GLOB 'delivery:*') delivery,
    (SELECT count(*) FROM revisions) judgments`)
    .get();
  const types = sql.prepare("SELECT name, type FROM sqlite_schema").all();
  const indexes = new Set(types.filter((r) => r.type === "index").map((r) => r.name));
  const groups: Record<string, number> = {};
  if (sql.prepare("SELECT 1 FROM pragma_module_list WHERE name='dbstat'").get()) {
    for (const row of sql.prepare("SELECT name,sum(pgsize) bytes FROM dbstat GROUP BY name").all()) {
      const name = String(row.name);
      const group = indexes.has(name)
        ? "indexes"
        : name.startsWith("library_")
          ? "library"
          : ["originals", "blocks"].includes(name)
            ? "source"
            : name === "meta"
              ? "meta"
              : "other";
      groups[group] = (groups[group] ?? 0) + Number(row.bytes);
    }
  }
  return { bytes: pages * size, used: (pages - free) * size, groups, counts };
}

test("D11 / D18 daily churn stays bounded and does not manufacture user preferences or completions", async (t) => {
  const h = memoryFlow(t);
  const baseline = storage(h.db);
  const empty = footprint(h.db);
  let peakBytes = 0,
    peakCount = 0;
  for (let day = 0; day < 19; day++) {
    h.days(1);
    h.set(
      workspace,
      ...Array.from({ length: 12 }, (_, i) =>
        h.material("考虑调整设备轮值安排。", "设备" + day + "-" + i, period, "设备" + day + "-" + i)
      )
    );
    await h.read();
    const actual = storage(h.db);
    peakBytes = Math.max(peakBytes, actual.bytes);
    peakCount = Math.max(peakCount, actual.count);
    assert.ok(actual.bytes <= MAX_BYTES);
    assert.ok(entries(h.db).length <= MAX_AUTOMATIC);
    assert.ok(entries(h.db).every((v) => v.kind === "idea"));
    assert.ok(h.docs.list().every((d) => !d.proposals.length && !d.decisions.length));
  }
  const busy = footprint(h.db);
  assert.equal(peakCount, MAX_AUTOMATIC);
  assert.ok(peakBytes > baseline.bytes);
  h.set(workspace);
  h.days(100);
  await h.read();
  h.tick();
  assert.equal(h.docs.list().length, 0);
  assert.equal(entries(h.db).length, 0);
  assert.ok(storage(h.db).count <= 128);
  assert.equal(h.db.sql.prepare("PRAGMA foreign_key_check").get(), undefined);
  const aged = footprint(h.db);
  assert.ok(aged.used < busy.used && busy.used > empty.used);
  t.diagnostic(
    JSON.stringify({
      days: 119,
      originals: 228,
      empty,
      busy,
      aged,
      peakCount,
      peakBytes,
      expiryMarkers: storage(h.db).count,
      expiredMetaBytes: storage(h.db).bytes,
    })
  );
});

test("D47 an evidenced check reaches next period S3 without old values and leaves after a rule change", async (t) => {
  const h = memoryFlow(t);
  const decision = h.material("财务正式批准，提交经营月报前先核对退款口径。", "批示", period, "经营月报");
  h.days(1);
  const result = h.material(
    "反馈结果经财务复核确认一笔跨月退款，核对退款口径时发现差异并已消除，审核通过。",
    "复核",
    period,
    "经营月报"
  );
  h.set(workspace, decision, result);
  await h.read();
  const method = h.docs.library().find((d) => d.role === "playbook");
  assert.ok(method, JSON.stringify(h.docs.library().map((d) => [d.role, d.body])));
  assert.ok(method.paragraphs.some((p) => p.text.includes("核对退款口径") && p.refs.length === 2));
  h.days(47);
  h.calls.length = 0;
  h.set(workspace, h.material("本期经营月报已开始汇总。", "下期", later, "经营月报"));
  await h.read();
  const ask = h.calls.find((c) => c.stage === "S3");
  assert.ok(ask);
  const context = JSON.parse(ask.input).memory;
  assert.match(JSON.stringify(context ?? []), /核对退款口径/);
  assert.doesNotMatch(JSON.stringify(context), /一笔|已消除|审核通过/);
  assert.deepEqual(h.doc(later, "经营月报").proposals, []);
  h.days(1);
  h.calls.length = 0;
  h.set(workspace, h.material("新规已生效，不再采用核对退款口径的做法。", "新规", later, "经营月报"));
  await h.read();
  assert.ok(!h.docs.library().some((d) => d.role === "playbook" && d.status === "current"));
  assert.ok(
    h.calls
      .filter((c) => c.stage === "S3")
      .every((c) => !JSON.stringify(JSON.parse(c.input).memory ?? []).includes("核对退款口径"))
  );
});
