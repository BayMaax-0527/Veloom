import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync } from "node:fs";
import { hash, iso } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { matters, prompt } from "../packages/context-loom/src/core/Evidence.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import {
  changeMemory,
  clearMemory,
  guardMemory,
  memoryRequest,
  memoryView,
  pruneMemory,
  recallMemory,
} from "../packages/context-loom/src/core/Memory.js";
import { entries, storage } from "../packages/context-loom/src/core/MemoryStore.js";
import { MAX_PROMPT_INPUT_CHARS } from "../packages/context-loom/src/core/PromptBudget.js";
import { makeSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { mailbox, owner, workspace } from "./fixtures/CoreSamples.js";
import { memoryFlow, period } from "./fixtures/MemoryFlow.js";

const later = "2026年二季度";
const initial = "月度轮值计划待审。";
const preference = "周报先结论，正文分点，结尾简洁。";
const correction = "本次安排仅为讨论，未授权发送。";

test("D40 one correction binds the exact item, survives retries and undoes without erasing a later edit", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(initial), h.material("另一安排待审。", "复核", period, "流程更新"));
  await h.read();
  const before = h.doc();
  const other = h.doc(period, "流程更新");
  assert.equal(h.recall(), undefined);
  const op = h.add("correction", correction);
  assert.equal(h.doc().revision, before.revision + 1);
  assert.equal(h.doc().status, "pending");
  assert.equal(h.doc().body, before.body);
  assert.deepEqual(h.doc(period, "流程更新"), other);
  assert.deepEqual(memoryView(h.journal, other), []);
  const [view] = h.view();
  assert.ok(view.canUndo && view.active && view.kind === "correction");
  changeMemory(h.journal, op);
  h.add("correction", correction);
  assert.equal(h.doc().revision, before.revision + 1);
  assert.throws(() => changeMemory(h.journal, { ...op, text: "滥用重试编号" }), /编号/);
  assert.throws(
    () => changeMemory(h.journal, { ...task(other.id, other.revision), kind: "undo", entry: view.id }),
    /本事项/
  );
  assert.throws(
    () =>
      changeMemory(h.journal, { ...task(before.id, before.revision), kind: "preference", text: preference }),
    /版本/
  );
  const context = h.recall();
  assert.ok(context);
  assert.equal(recallMemory(h.journal, h.scene(period, "流程更新"), h.now()), undefined);
  assert.equal(JSON.stringify(makeSnapshot(h.db)).includes(correction), false);
  const after = h.doc();
  h.docs.change("edit", {
    ...task(after.id, after.revision),
    title: "本人保留的标题",
    body: after.body + "\n\n独立的新判断",
  });
  const next = h.add("goal", "轮值交接不能中断");
  const afterUndo = h.undo(view.id);
  assert.equal(h.doc().title, "本人保留的标题");
  assert.match(h.doc().body, /独立的新判断/);
  assert.deepEqual(
    h.view().map((v) => v.kind),
    ["goal"]
  );
  changeMemory(h.journal, afterUndo);
  changeMemory(h.journal, op);
  changeMemory(h.journal, next);
  assert.equal(h.view().length, 1);
  assert.throws(() => guardMemory(h.journal, h.scene(), h.now(), context), /失效/);
  assert.equal(h.docs.history(before.id).at(-1)?.body, h.doc().body);
});

test("D40 an edited reply is preserved but cannot become executable after a correction with unchanged references", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  h.decision();
  await h.run();
  const [d] = h.docs.list();
  const preview = d.proposals.find((p) => p.kind === "draft")!;
  assert.equal(preview.state, "preview");
  h.docs.change("preview", {
    ...task(d.id, d.revision),
    proposal: preview.id,
    body: "本人拟复，原口径待确认。",
  });
  const [edited] = h.docs.list();
  changeMemory(h.journal, { ...task(edited.id, edited.revision), kind: "correction", text: correction });
  assert.equal(h.docs.list()[0].status, "pending");
  await h.run();
  const [after] = h.docs.list();
  assert.deepEqual(
    after.evidence.map((e) => e.id),
    d.evidence.map((e) => e.id)
  );
  const held = after.proposals.find((p) => p.id === preview.id)!;
  assert.equal(held.body, "本人拟复，原口径待确认。");
  assert.equal(held.state, "changed");
  assert.ok(makeSnapshot(h.db));
});

test("D07 / D14 memory accepts only explicit bounded user reports and cannot turn a command into a receipt", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(initial));
  await h.read();
  const d = h.doc();
  const op = { ...task(d.id, d.revision), kind: "sent" as const, text: "我已发给经理" };
  for (const value of [
    { ...op, text: " " },
    { ...op, text: "甲".repeat(241) },
    { ...op, kind: "approve" },
    { ...op, execute: true },
    { ...op, text: "记录\0隐藏" },
  ]) {
    assert.throws(() => changeMemory(h.journal, value as typeof op));
  }
  assert.equal(storage(h.db).count, 0);
  changeMemory(h.journal, op);
  h.add("adopted", "采用了这个思路");
  assert.equal(h.doc().revision, d.revision);
  assert.equal(h.docs.history(d.id).length, 1);
  assert.deepEqual(new Set(h.view().map((m) => m.kind)), new Set(["sent", "adopted"]));
  assert.equal(h.recall(), undefined);
  assert.equal(h.doc().status, "current");
  assert.deepEqual(h.doc().decisions, d.decisions);
  assert.deepEqual(h.doc().proposals, d.proposals);
  assert.deepEqual(h.doc().conclusion, d.conclusion);
  assert.equal(h.db.sql.prepare("SELECT count(*) AS n FROM personal").get()?.n, 0);
  assert.equal(h.db.sql.prepare("SELECT count(*) AS n FROM meta WHERE id GLOB 'delivery:*'").get()?.n, 0);
  h.days(1);
  h.set(workspace, h.material("轮值重新评审。", "新周期", later));
  await h.read();
  assert.equal(h.recall(later), undefined);
  assert.deepEqual(h.view(later), []);
});

test("D09 / D10 transfer a method only to the same organization, topic, role, source and later cycle", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(initial));
  await h.read();
  h.add("preference", preference);
  h.add("success", "先核对休假表再确认排班，避免临时换班");
  h.add("goal", "轮值交接不能中断");
  h.days(45);
  const prior = "2025年四季度";
  h.set(
    workspace,
    h.material("轮值核验。", "下期", later),
    h.material("另组。", "另组", later, "排班优化", "销售组"),
    h.material("本次历史复核。", "回填", prior),
    h.material("值班室安排。", "另事项", later, "房间安排")
  );
  await h.read();
  const hints = h.recall(later);
  assert.ok(hints);
  assert.deepEqual(new Set(hints.hints.map((m) => m.kind)), new Set(["preference", "success", "goal"]));
  assert.ok(hints.hints.every((m) => m.earlier));
  assert.ok(h.view(later).some((m) => m.kind === "case" && !m.canUndo && m.fromPeriod === period));
  assert.throws(() => h.undo(h.view(later)[0].id, later), /本事项/);
  assert.equal(h.recall(prior), undefined);
  assert.equal(recallMemory(h.journal, h.scene(later, "排班优化", "销售组"), h.now()), undefined);
  assert.equal(recallMemory(h.journal, h.scene(later, "房间安排"), h.now()), undefined);
  const taken = h.scene(later);
  assert.equal(recallMemory(h.journal, taken, iso(h.journal.now() - 1)), undefined);
  const digest = hash(entries(h.db));
  for (let i = 0; i < 20; i++) assert.deepEqual(h.recall(later), hints);
  assert.equal(hash(entries(h.db)), digest);
  assert.equal((await h.read()).calls.length, 0);
  const firstPreference = h.view().find((x) => x.kind === "preference")!;
  h.undo(firstPreference.id);
  assert.equal(h.doc(later).status, "pending");
  assert.equal(h.doc(prior).status, "current");
  assert.equal(h.doc(later, "房间安排").status, "current");
  assert.ok(!h.recall(later)?.hints.some((m) => m.kind === "preference"));
  assert.ok(h.view(later).some((item) => item.kind === "case"));
});

test("D45 similar topic and source cannot transfer a preference between a review and a reply", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material("请复核近期轮值情况。"));
  await h.read();
  h.add("preference", preference);
  h.days(45);
  h.set(workspace, h.material("请回复排班安排。", "收信", later));
  await h.read();
  assert.equal(h.recall(later), undefined);
  h.days(1);
  h.set(workspace, h.material("请复核下期轮值情况。", "复核", later));
  await h.read();
  assert.deepEqual(
    h.recall(later)?.hints.map((hint) => hint.kind),
    ["preference"]
  );
});

test("D45 later negative feedback disables earlier style, without allowing usage frequency to train a new rule", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(initial));
  await h.read();
  h.add("preference", preference);
  h.add("success", "之前的格式易读");
  h.add("failure", "最新复核发现这个写法造成误解");
  assert.ok(!h.view().find((v) => v.kind === "preference")?.active);
  assert.ok(!h.view().find((v) => v.kind === "success")?.active);
  h.days(45);
  h.set(workspace, h.material("新一轮排班。", "新周期", later));
  await h.read();
  assert.deepEqual(
    h.recall(later)?.hints.map((m) => m.kind),
    ["failure"]
  );
  const failure = h.view().find((v) => v.kind === "failure")!;
  h.undo(failure.id);
  assert.ok(h.recall(later)?.hints.some((m) => m.kind === "preference"));
  assert.ok(h.recall(later)?.hints.some((m) => m.kind === "success"));
  h.days(1);
  h.set(workspace, h.material("正式批准本次例外，改用新的格式。", "新周期", later));
  await h.read();
  assert.ok(!h.recall(later)?.hints.some((m) => m.kind === "preference"));
  // Updating only the user's job title/role preserves their personal memory,
  // while switching to a different owner name isolates and prunes prior memories.
  h.configure([workspace], { ...owner, role: "新任主管" });
  h.db.tx(() => pruneMemory(h.db));
  assert.ok(storage(h.db).count > 0);
  h.configure([workspace], { ...owner, name: "另一位负责人" });
  h.db.tx(() => pruneMemory(h.db));
  assert.equal(storage(h.db).count, 0);
  h.configure([workspace], owner);
  assert.deepEqual(h.view(later), []);
});

test("D35 a revoked binding, a changed mailbox or a different audience does not inherit a prior method", async (t) => {
  const h = memoryFlow(t, [mailbox]);
  const mail = (actor: string, cycle: string) =>
    h.material("本轮材料已收到。", cycle, cycle, "排班优化", "运营组", {
      actor,
      mail: { direct: true, sentBySelf: false, recipient: mailbox.account, replyTo: "", message: cycle },
    });
  h.set(mailbox, mail("ops@example.test", period));
  await h.read();
  h.add("preference", preference);
  h.days(42);
  h.set(mailbox, mail("external@example.test", later));
  await h.read();
  assert.equal(h.recall(later), undefined);
  assert.deepEqual(h.view(later), []);
  h.days(1);
  h.set(mailbox, mail("ops@example.test", later));
  await h.read();
  assert.ok(h.recall(later)?.hints.length);
  const cachedDoc = h.doc(later);
  h.configure([{ ...mailbox, fingerprint: "changed" }]);
  h.db.tx(() => pruneMemory(h.db));
  assert.equal(entries(h.db).length, 0);
  assert.deepEqual(memoryView(h.journal, cachedDoc), []);
  h.configure([mailbox]);
  await h.read();
  assert.equal(h.recall(later), undefined);
  assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes(preference));
});

test("D35 same names in another workspace or the personal domain cannot access a work goal", async (t) => {
  const second = { ...workspace, source: "workspace:second", account: "second", fingerprint: "bound-second" };
  const personal = {
    ...second,
    source: "workspace:personal",
    account: "home",
    fingerprint: "private",
    domain: "personal" as const,
  };
  const h = memoryFlow(t, [workspace, second, personal]);
  h.set(workspace, h.material(initial));
  await h.read();
  h.add("goal", "内部薪酬预算");
  h.days(45);
  h.set(workspace);
  h.set(second, h.material(initial, "其他", later));
  h.set(personal, h.material(initial, "家里", later));
  await h.read();
  const targets = matters(h.db, h.now());
  assert.equal(targets.length, 2);
  for (const m of targets) assert.equal(recallMemory(h.journal, m, h.now()), undefined);
  for (const d of h.docs.list().filter((d) => d.period === later)) {
    assert.deepEqual(memoryView(h.journal, d), []);
  }
});

test("D11 reopening preserves a correction only in SQLite and a single clear forgets its model cache", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(initial));
  await h.read();
  h.add("correction", correction);
  const [item] = h.view();
  const at = h.now();
  h.db.close();
  assert.deepEqual(readdirSync(h.root), ["loom-core"]);
  assert.ok(
    readdirSync(h.root + "/loom-core").every((name) => /^state\.sqlite(?:-(?:wal|shm|journal))?$/.test(name))
  );
  const db = new CoreDatabase(h.root);
  t.after(() => db.close());
  const j = new Journal(db, () => Date.parse(at));
  const docs = new Documents(j);
  assert.deepEqual(memoryView(j, docs.list()[0]), [item]);
  const [target] = matters(db, at);
  assert.equal(recallMemory(j, target, at)?.hints[0].text, correction);
  db.remember("S3", target.id, "before", { sample: correction });
  db.tx(() => clearMemory(db));
  assert.deepEqual(memoryView(j, docs.list()[0]), []);
  assert.equal(recallMemory(j, target, at), undefined);
  assert.equal(db.cached("S3", target.id, "before"), undefined);
  assert.equal(docs.list()[0].id, target.id);
});

test("D15 scoped memory is stage-limited, immutable, bounded and never supplies raw prose to drafts", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(initial));
  await h.read();
  const secret = "薪酬属于机密，原收件人李某。请先结论，简洁。";
  h.add("preference", secret);
  h.add("goal", "合理交接");
  h.add("correction", correction);
  const context = h.recall();
  assert.ok(context?.risk);
  assert.ok(h.view().some((m) => m.kind === "preference" && m.risk));
  h.add("preference", "简洁，先结论，电话 123456 不得外发。");
  const next = h.recall();
  assert.ok(next?.risk);
  for (const stage of ["S1", "S2", "S3", "S4"] as const) {
    const r = prompt(stage, "现有约束", { kind: "draft", facts: [] });
    const req = memoryRequest(next, r);
    assert.strictEqual(memoryRequest(undefined, r), r);
    if (stage === "S1") assert.strictEqual(req, r);
    if (stage === "S2") {
      assert.ok(req.input.includes(correction));
      assert.ok(!req.input.includes("123456"));
    }
    if (stage === "S3") {
      assert.match(req.input, /合理交接/);
      assert.match(req.system, /不可作为授权/);
    }
    if (stage === "S4") {
      assert.match(req.input, /先给结论/);
      assert.doesNotMatch(req.input, /123456|薪酬|李某|交接|纠正|机密|电话/);
    }
    assert.equal(req.hash, hash(stage, req.system, req.input));
    assert.ok(req.input.length <= r.input.length + 1200);
  }
  const patch = prompt("S4", "保留", { kind: "patch" });
  assert.strictEqual(memoryRequest(next, patch), patch);
  const full = prompt("S3", "保留", { facts: "x".repeat(MAX_PROMPT_INPUT_CHARS - 12) });
  assert.strictEqual(memoryRequest(next, full), full);
  const fullAnalysis = prompt("S2", "保留", { facts: "x".repeat(MAX_PROMPT_INPUT_CHARS - 12) });
  assert.throws(() => memoryRequest(next, fullAnalysis), /无法带上本人的纠正/);
  const oversized = { ...next, hints: Array.from({ length: 30 }, () => next.hints[0]) };
  const req = prompt("S3", "保留", {});
  assert.ok(memoryRequest(oversized, req).input.length < 1203);
});

test("D40 a new cross-period preference during an in-flight judgment fences stale output, not unrelated work", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(initial));
  await h.read();
  h.days(50);
  h.set(
    workspace,
    h.material("轮值再次评估。", "下期", later),
    h.material("另组复核。", "其他", later, "归档", "建设组")
  );
  await h.read();
  const target = h.scene(later),
    unaffected = h.scene(later, "归档", "建设组");
  const grant = h.journal.start(fixtureModel, h.db.auth.revision);
  h.advance(20);
  h.add("preference", preference);
  assert.throws(() => guardMemory(h.journal, target, grant.asOf), /重新判断/);
  assert.doesNotThrow(() => guardMemory(h.journal, unaffected, grant.asOf));
  h.journal.cancel();
  h.db.tx(() => clearMemory(h.db));
  assert.equal(storage(h.db).count, 0);
  assert.equal(h.doc(later).status, "pending");
  assert.equal(h.doc(period).status, "history");
  assert.equal(h.doc(later, "归档", "建设组").status, "current");
});

test("D45 the full section order can reach S4 while names and free-form text cannot", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(initial));
  await h.read();
  h.add("preference", "月报先列异常，再列原因。机密材料只交给张经理，电话 123456。");
  const writing = prompt("S4", "", { kind: "document" });
  const input = () => JSON.parse(memoryRequest(h.recall(), writing).input);
  assert.deepEqual(
    input().memory.map((v: { text: string }) => v.text),
    ["先列异常，再列原因"]
  );
  h.add("preference", "不要先列异常，再列原因。");
  assert.equal(input().memory, undefined);
  h.add("preference", "先列原因，再列异常。");
  assert.deepEqual(
    input().memory.map((v: { text: string }) => v.text),
    ["先列原因，再列异常"]
  );
  h.add("preference", "以后别这么写。");
  assert.equal(input().memory, undefined);
});
