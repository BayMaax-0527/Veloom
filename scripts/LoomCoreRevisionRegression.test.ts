import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import {
  makeSnapshot,
  parseSnapshot,
  restoreSnapshot,
  sealedItems,
  type CoreBackup,
} from "../packages/context-loom/src/core/Snapshot.js";
import { letter, names, setUp, task } from "./fixtures/CoreHarness.js";
import { fixtureModel, offline } from "./fixtures/CoreReplay.js";
import {
  capture,
  isolatedRoot,
  mailbox,
  noon,
  original,
  owner,
  samples,
  sent,
  workspace,
} from "./fixtures/CoreSamples.js";

const partial = [workspace, mailbox, sent];
const all = [...partial, capture];

async function paragraphs(t: TestContext) {
  const h = setUp(t);
  h.seed();
  await h.run();
  const [d] = h.docs.list();
  const save = (revision: number, text: string[], title = d.title) =>
    h.docs.change("edit", { ...task(d.id, revision), title, body: text.join("\n\n") });
  const base = save(d.revision, ["甲", "乙", "丙"]);
  return { h, save, base };
}

test("T5 a stale no-op or rename cannot reorder paragraphs inserted in the middle", async (t) => {
  const { h, save, base } = await paragraphs(t);
  const original = base.body.split("\n\n");
  const insert = save(base.revision, ["甲", "补充", "乙", "丙"]);
  const unchanged = save(base.revision, original);
  assert.equal(unchanged.revision, insert.revision);
  const renamed = save(base.revision, original, "本人改名");
  assert.equal(renamed.title, "本人改名");
  assert.equal(renamed.body, insert.body);
  assert.equal(h.docs.history(base.id).length, renamed.revision);
});

test("T5 both writers' independent insertions and text changes keep their neighbors even after a move", async (t) => {
  const { save, base } = await paragraphs(t);
  save(base.revision, ["甲", "补充", "乙", "丙"]);
  const merged = save(base.revision, ["甲", "乙", "末段前", "丙"]);
  assert.equal(merged.body, "甲\n\n补充\n\n乙\n\n末段前\n\n丙");
  save(merged.revision, ["丙", "甲", "补充", "乙", "末段前"]);
  const revised = save(merged.revision, ["甲", "补充", "乙（已核）", "末段前", "丙"]);
  assert.equal(revised.body, "丙\n\n甲\n\n补充\n\n乙（已核）\n\n末段前");
});

test("T5 ambiguous concurrent paragraph order conflicts do not overwrite the saved version", async (t) => {
  const { h, save, base } = await paragraphs(t);
  const moved = save(base.revision, ["乙", "甲", "丙"]);
  assert.throws(() => save(base.revision, ["丙", "乙", "甲"]), /同一段|顺序/);
  assert.throws(() => save(base.revision, ["甲", "冲突", "乙", "丙"]), /同一段|顺序/);
  assert.equal(h.docs.history(base.id).at(-1)!.body, moved.body);
});

test("T5 two legal edits cannot commit an oversized merged revision or poison later backups", async (t) => {
  const { h, save, base } = await paragraphs(t);
  const head = save(base.revision, ["甲", "前".repeat(65000), "乙", "丙"]);
  assert.throws(() => save(base.revision, ["甲", "乙", "后".repeat(65000), "丙"]), /长度|上限|过长/);
  assert.equal(h.docs.history(base.id).at(-1)!.revision, head.revision);
  assert.equal(parseSnapshot(makeSnapshot(h.db)).data.entries[0].history.length, head.revision);
  assert.ok(save(base.revision, ["甲", "乙", "精简", "丙"]).body.endsWith("乙\n\n精简\n\n丙"));
});

test("T5 an oversized decision rolls back the decision, draft invalidation and request together", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const [doc] = h.docs.list();
  const body = doc.body + "\n\n" + "甲".repeat(120000 - doc.body.length - 2);
  const head = h.docs.change("edit", { ...task(doc.id, doc.revision), title: doc.title, body });
  const input = { ...task(doc.id, head.revision), proposal: doc.proposals[0].id, choice: 0 };
  assert.throws(() => h.docs.change("decide", input), /长度|上限|过长/);
  const [saved] = h.docs.list();
  assert.equal(saved.status, "current");
  assert.equal(saved.proposals[0].id, input.proposal);
  assert.deepEqual(saved.decisions, []);
  assert.equal(parseSnapshot(makeSnapshot(h.db)).data.entries[0].history.at(-1)!.body.length, 120000);
  const shortened = h.docs.change("edit", {
    ...task(doc.id, head.revision),
    title: doc.title,
    body: doc.body,
  });
  assert.equal(h.docs.change("decide", { ...input, revision: shortened.revision }).author, "decision");
});

function reopen(t: TestContext, backup: CoreBackup, h: ReturnType<typeof setUp>) {
  const db = new CoreDatabase(isolatedRoot(t));
  t.after(() => db.close());
  restoreSnapshot(db, backup);
  const journal = new Journal(db, () => Date.parse(noon));
  const docs = new Documents(journal);
  const run = async (bindings = all) => {
    const { revision } = db.auth;
    journal.configure({ selection: owner, engine: "test", revision, bindings }, revision);
    const result = await new Pipeline(
      journal,
      journal.start(fixtureModel, db.auth.revision),
      offline(h.sources),
      new AbortController().signal
    ).execute();
    assert.equal(result.status, "completed", result.issues.join());
    return docs.list()[0];
  };
  return { db, docs, run };
}

test("T7 staggered restore keeps the newer local draft, both histories and the original idempotency key", async (t) => {
  const h = setUp(t, all);
  h.set(workspace, ...names(), original(samples.approved, "approved"));
  h.set(mailbox, letter());
  h.set(capture, original(samples.meeting, "additional"));
  await h.run();
  const [old] = h.docs.list();
  const proposal = old.proposals[0].id;
  h.docs.change("preview", { ...task(old.id, old.revision), proposal, body: "封存前旧稿" });
  const local = reopen(t, makeSnapshot(h.db), h);
  const d = await local.run(partial);
  assert.equal(sealedItems(local.db).length, 1);
  assert.equal(d.proposals[0].id, proposal);
  const input = { ...task(d.id, d.revision), proposal, body: "恢复后本人新稿" };
  const edit = local.docs.change("preview", input);
  const unlocked = await local.run();
  assert.equal(sealedItems(local.db).length, 0);
  assert.equal(unlocked.proposals[0].body, input.body);
  assert.equal(unlocked.proposals[0].state, "changed");
  assert.deepEqual(local.docs.change("preview", input), edit);
  const backup = parseSnapshot(makeSnapshot(local.db));
  const versions = backup.data.entries[0].history.flatMap((v) => v.editedPreview?.body ?? []);
  assert.deepEqual(versions, ["封存前旧稿", input.body]);
  assert.equal((await reopen(t, backup, h).run()).proposals[0].body, input.body);
});

test("T7 staggered restore retains a newer local ruling even after a second export and unlock", async (t) => {
  const h = setUp(t, all);
  h.seed();
  h.set(capture, original(samples.meeting, "additional"));
  await h.run();
  h.decision();
  await h.run();
  const local = reopen(t, makeSnapshot(h.db), h);
  const d = await local.run(partial);
  const p = d.proposals[0];
  const mine = p.options[1].text;
  local.docs.change("decide", { ...task(d.id, d.revision), proposal: p.id, choice: 1 });
  assert.deepEqual((await local.run()).decisions, [mine]);
  assert.deepEqual((await local.run()).decisions, [mine]);
  assert.deepEqual((await reopen(t, makeSnapshot(local.db), h).run()).decisions, [mine]);
});

test("T7 delayed authorization keeps a locally renamed title and both manual paragraphs after model refresh", async (t) => {
  const h = setUp(t, all);
  h.seed();
  h.set(capture, original(samples.meeting, "additional"));
  await h.run();
  const [old] = h.docs.list();
  h.docs.change("edit", { ...task(old.id, old.revision), title: "封存标题", body: "封存原话" });
  const local = reopen(t, makeSnapshot(h.db), h);
  const d = await local.run(partial);
  local.docs.change("edit", { ...task(d.id, d.revision), title: "恢复后标题", body: "恢复后原话" });
  assert.equal((await local.run(partial)).author, "model");
  const unlocked = await local.run();
  assert.equal(unlocked.title, "恢复后标题");
  assert.match(unlocked.body, /封存原话/);
  assert.match(unlocked.body, /恢复后原话/);
  const restored = await reopen(t, makeSnapshot(local.db), h).run();
  assert.equal(restored.title, unlocked.title);
  assert.equal(restored.body, unlocked.body);
});

test("T7 a later grant can unlock a title even when the missing source exists only in older versions", async (t) => {
  const h = setUp(t, all);
  h.seed();
  h.set(capture, original(samples.meeting, "additional"));
  await h.run();
  h.set(capture);
  await h.run();
  const [old] = h.docs.list();
  h.docs.change("edit", { ...task(old.id, old.revision), title: "此前已命名", body: old.body });
  const snapshot = makeSnapshot(h.db);
  assert.ok(snapshot.data.entries[0].history.some((v) => v.sources.includes(capture.source)));
  assert.ok(snapshot.data.entries[0].references.every((r) => r.source !== capture.source));
  const local = reopen(t, snapshot, h);
  assert.notEqual((await local.run(partial)).title, "此前已命名");
  assert.equal(sealedItems(local.db).length, 1);
  const doc = await local.run();
  assert.equal(doc.title, "此前已命名");
  assert.equal(sealedItems(local.db).length, 0);
  assert.equal((await local.run()).revision, doc.revision);
  assert.ok(!JSON.stringify(parseSnapshot(makeSnapshot(local.db))).includes("fromSnapshot"));
});
