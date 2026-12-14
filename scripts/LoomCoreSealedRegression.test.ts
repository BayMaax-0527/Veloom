import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Binding, Original, Services } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import {
  makeSnapshot,
  restoreSnapshot,
  sealedItems,
  type CoreBackup,
} from "../packages/context-loom/src/core/Snapshot.js";
import { names, setUp, task } from "./fixtures/CoreHarness.js";
import { decisionOptions, fixtureModel, offline } from "./fixtures/CoreReplay.js";
import {
  isolatedRoot,
  mailbox,
  noon,
  original,
  owner,
  page,
  samples,
  sent,
  workspace,
} from "./fixtures/CoreSamples.js";

const all = [workspace, mailbox, sent];
const marker = "只有先前同时授权的来信和文件才能看到本段";
const localNote = "离线时保留的新稿";
type Mode = "missing" | "failed" | "partial" | "changed" | "aborted" | "available";
type Materials = Map<string, Original[]>;
function services(data: Materials, mode: Mode) {
  const service = offline(data);
  const read = service.read;
  service.read = async function* (binding, options) {
    if (binding.category !== "mail" || mode === "available") return yield* read(binding, options);
    if (mode === "missing") return;
    if (mode === "failed") throw new Error("邮箱未能登录");
    if (mode === "changed") {
      yield page(binding, [], options.until, { fingerprint: "wrong" });
      return;
    }
    if (mode === "aborted") {
      yield page(binding, [], options.until);
      throw new Error("签收后连接异常");
    }
    yield page(binding, data.get(binding.source) ?? [], options.until, { complete: false, gaps: ["未读完"] });
  };
  return service;
}

function open(t: TestContext, root: string, backup?: CoreBackup) {
  const db = new CoreDatabase(root);
  t.after(() => {
    if (db.sql.isOpen) db.close();
  });
  if (backup) restoreSnapshot(db, backup);
  const journal = new Journal(db, () => Date.parse(noon));
  const docs = new Documents(journal);
  const configure = (bindings: Binding[] = all) => {
    const { revision } = db.auth;
    journal.configure({ bindings, selection: owner, engine: "test", revision }, revision);
  };
  const run = (services: Services) =>
    new Pipeline(
      journal,
      journal.start(fixtureModel, db.auth.revision),
      services,
      new AbortController().signal
    ).execute();
  return { db, docs, journal, configure, run };
}

async function mixed(t: TestContext) {
  const h = setUp(t);
  h.seed();
  assert.equal((await h.run()).status, "completed");
  const [doc] = h.docs.list();
  const input = { ...task(doc.id, doc.revision), title: "较早的名字", body: doc.body + "\n\n" + marker };
  const edit = h.docs.change("edit", input);
  return { h, input, edit };
}

async function historical(t: TestContext) {
  // The mail left the rolling window. A current file still belongs to this matter,
  // and its handwritten paragraph remains dependent on both original permissions.
  const { h } = await mixed(t);
  h.set(mailbox);
  assert.equal((await h.run()).status, "completed");
  const backup = makeSnapshot(h.db);
  const [saved] = backup.data.entries;
  assert.ok(saved.references.every((r) => r.source === workspace.source));
  assert.ok(saved.history.at(-1)?.sources.includes(mailbox.source));
  return { backup, data: h.sources };
}

test("T7 a backup with a history-only mail source stays sealed through failed, missing and incomplete reads", async (t) => {
  const { backup, data } = await historical(t);
  const root = isolatedRoot(t);
  const local = open(t, root, backup);
  local.configure();
  for (const mode of ["failed", "missing", "partial", "changed", "aborted"] as const) {
    const service = services(data, mode);
    const run = await local.run(service);
    assert.equal(run.status, "partial");
    assert.ok(!service.calls.some((c) => c.input.includes(marker)), "不应将未解锁的原话放入模型输入 " + mode);
    assert.equal(sealedItems(local.db).length, 1);
    const [doc] = local.docs.list();
    assert.ok(doc && doc.status === "current", "其他成功读取的来源应继续工作");
    assert.ok(!JSON.stringify(local.docs.list()).includes(marker));
    assert.ok(!JSON.stringify(local.docs.history(doc.id)).includes(marker));
    assert.ok(!JSON.stringify(makeSnapshot(local.db)).includes(marker));
  }
  const [d] = local.docs.list();
  const input = { ...task(d.id, d.revision), title: "本地新名", body: d.body + "\n\n" + localNote };
  const saved = local.docs.change("edit", input);
  local.db.close();
  const next = open(t, root);
  next.configure([{ ...mailbox, fingerprint: "other" }, sent, workspace]);
  assert.equal((await next.run(offline(data))).status, "completed");
  assert.equal(sealedItems(next.db).length, 1);
  next.configure();
  assert.equal((await next.run(services(data, "failed"))).status, "partial");
  assert.equal(sealedItems(next.db).length, 1);
  const good = services(data, "available");
  assert.equal((await next.run(good)).status, "completed");
  assert.ok(good.calls.some((c) => c.stage === "S2" && c.input.includes(marker)));
  assert.equal(sealedItems(next.db).length, 0);
  const [restored] = next.docs.list();
  assert.equal(restored.title, input.title);
  assert.ok(restored.body.includes(marker) && restored.body.includes(localNote));
  assert.deepEqual(next.docs.change("edit", input), saved);
  assert.ok(JSON.stringify(makeSnapshot(next.db)).includes(marker));
});

test("T7 reselecting a revoked source cannot revive history, edits, replay or backup before authenticated reads", async (t) => {
  const { h, input, edit } = await mixed(t);
  h.configure([workspace]);
  assert.equal((await h.run()).status, "completed");
  const [fresh] = h.docs.list();
  const newInput = {
    ...task(fresh.id, fresh.revision),
    title: "本地新名",
    body: fresh.body + "\n\n" + localNote,
  };
  const saved = h.docs.change("edit", newInput);
  h.configure(all);
  const held = (local: Pick<ReturnType<typeof open>, "db" | "docs">) => {
    assert.ok(!JSON.stringify(local.docs.history(edit.id)).includes(marker));
    assert.throws(() => local.docs.change("edit", input));
    assert.throws(
      () =>
        local.docs.change("edit", { ...task(edit.id, edit.revision), title: edit.title, body: edit.body }),
      /基线|授权/
    );
    const backup = makeSnapshot(local.db);
    assert.ok(!JSON.stringify(backup).includes(marker));
    assert.ok(JSON.stringify(backup).includes(localNote));
    assert.ok(backup.data.withheld?.restricted);
    assert.deepEqual(local.docs.change("edit", newInput), saved);
  };
  held(h);
  h.db.close();
  const next = open(t, h.root);
  held(next);
  h.set(mailbox);
  for (const mode of ["missing", "failed", "partial", "changed", "aborted"] as const) {
    assert.equal((await next.run(services(h.sources, mode))).status, "partial");
    held(next);
  }
  assert.equal((await next.run(offline(h.sources))).status, "completed");
  assert.deepEqual(next.docs.change("edit", input), edit);
  assert.ok(JSON.stringify(next.docs.history(edit.id)).includes(marker));
  assert.ok(JSON.stringify(makeSnapshot(next.db)).includes(marker));
  const [current] = next.docs.list();
  assert.equal(current.title, newInput.title);
  assert.ok(current.body.includes(localNote));
  next.db.close();
  assert.deepEqual(open(t, h.root).docs.change("edit", input), edit);
});

test("T7 a partially reauthorized source may publish fresh facts without importing a prior decision", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const { input, result } = h.decision();
  await h.run();
  h.configure([workspace]);
  await h.run();
  h.configure(all);
  const service = services(h.sources, "partial");
  const status = await h.run(service);
  assert.equal(status.status, "partial");
  const prior = decisionOptions[0].text;
  assert.ok(!service.calls.some((c) => c.input.includes(prior)));
  assert.throws(() => h.docs.change("decide", input));
  const [doc] = h.docs.list();
  assert.equal(doc.proposals[0].kind, "decision");
  assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes(prior));
  const mine = { ...task(doc.id, doc.revision), proposal: doc.proposals[0].id, choice: 1 };
  const choice = h.docs.change("decide", mine);
  assert.equal((await h.run()).status, "completed");
  assert.deepEqual(h.docs.list()[0].decisions, [decisionOptions[1].text]);
  assert.deepEqual(h.docs.change("decide", input), result);
  assert.deepEqual(h.docs.change("decide", mine), choice);
});

test("T7 offline access without a revocation preserves the local user's own work", async (t) => {
  const { h, input, edit } = await mixed(t);
  assert.equal((await h.run(services(h.sources, "failed"))).status, "partial");
  assert.ok(h.docs.list()[0].body.includes(marker));
  assert.deepEqual(h.docs.change("edit", input), edit);
  assert.ok(JSON.stringify(makeSnapshot(h.db)).includes(marker));
});

test("T7 interrupted collection cannot reuse an earlier successful empty page to unseal backup content", async (t) => {
  const { backup, data } = await historical(t);
  const root = isolatedRoot(t);
  const local = open(t, root, backup);
  local.configure();
  const grant = local.journal.start(fixtureModel, local.db.auth.revision);
  for (const b of all) local.journal.receive(grant, page(b, data.get(b.source) ?? []), new Set(), "");
  local.journal.advance(grant, "S1");
  local.db.close();
  const reopened = open(t, root);
  assert.equal(reopened.journal.latest()?.status, "interrupted");
  assert.equal((await reopened.run(services(data, "failed"))).status, "partial");
  assert.equal(sealedItems(reopened.db).length, 1);
  assert.ok(!JSON.stringify(makeSnapshot(reopened.db)).includes(marker));
});

test("T7 cancellation during publication leaves protected imports sealed and preserves independent progress", async (t) => {
  const { backup, data } = await historical(t);
  data.set(workspace.source, [
    ...names(),
    original(samples.role, "newer", { when: "2026-12-07T05:00:00.000Z" }),
    original(samples.dates, "older", { when: "2026-12-07T03:00:00.000Z" }),
  ]);
  const root = isolatedRoot(t);
  const local = open(t, root, backup);
  local.configure();
  const service = offline(data);
  let published: string[] = [];
  let before = 0,
    checks = 0;
  service.check = async () => {
    if (local.journal.latest()?.stage !== "S4" || ++checks !== 3) return;
    before = sealedItems(local.db).length;
    published = local.docs.list().map((d) => d.topic);
    local.journal.cancel();
  };
  assert.equal((await local.run(service)).status, "cancelled");
  assert.deepEqual(published, ["北辰试点"]);
  assert.equal(before, 1);
  assert.equal(sealedItems(local.db).length, 1);
  local.db.close();
  const next = open(t, root);
  assert.ok(!JSON.stringify(makeSnapshot(next.db)).includes(marker));
  assert.equal((await next.run(services(data, "failed"))).status, "partial");
  assert.equal(sealedItems(next.db).length, 1);
  assert.equal((await next.run(offline(data))).status, "completed");
  assert.ok(JSON.stringify(next.docs.list()).includes(marker));
});

test("T7 a failed terminal write cannot make a reversed local grant permanent", async (t) => {
  const { h, input, edit } = await mixed(t);
  h.configure([workspace]);
  await h.run();
  h.configure(all);
  h.set(mailbox);
  h.db.sql.exec(`CREATE TRIGGER fail_end BEFORE UPDATE ON runs WHEN json_extract(NEW.data,'$.status')='completed'
    BEGIN SELECT RAISE(ABORT,'synthetic terminal failure'); END`);
  const result = await h.run();
  assert.equal(result.status, "failed");
  assert.throws(() => h.docs.change("edit", input));
  assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes(marker));
  h.db.sql.exec("DROP TRIGGER fail_end");
  assert.equal((await h.run()).status, "completed");
  assert.deepEqual(h.docs.change("edit", input), edit);
});

test("T7 a concurrent local edit supersedes a queued recovery without aborting independent work", async (t) => {
  const { backup, data } = await historical(t);
  const local = open(t, isolatedRoot(t), backup);
  local.configure();
  assert.equal((await local.run(services(data, "failed"))).status, "partial");
  const [head] = local.docs.list();
  const input = {
    ...task(head.id, head.revision),
    title: "恢复提交前更名",
    body: head.body + "\n\n" + localNote,
  };
  data.set(workspace.source, [
    ...names(),
    original(samples.role, "other", { when: "2026-12-07T02:00:00.000Z" }),
  ]);
  const service = offline(data);
  let checks = 0;
  service.check = async () => {
    if (local.journal.latest()?.stage === "S4" && ++checks === 2) local.docs.change("edit", input);
  };
  const first = await local.run(service);
  assert.equal(first.status, "partial");
  assert.ok(first.issues.some((message) => message.includes("已编辑")));
  assert.equal(sealedItems(local.db).length, 1);
  assert.ok(local.docs.list().some((d) => d.topic === "北辰试点" && d.status === "current"));
  const mine = local.docs.get(input.id)!;
  assert.equal(mine.title, input.title);
  assert.ok(mine.body.includes(localNote) && !mine.body.includes(marker));
  assert.equal((await local.run(offline(data))).status, "completed");
  const recovered = local.docs.get(input.id)!;
  assert.equal(recovered.title, input.title);
  assert.ok(recovered.body.includes(localNote) && recovered.body.includes(marker));
});

test("T7 an unrelated failed source cannot block a verified historical source or a legitimate empty page", async (t) => {
  const { backup, data } = await historical(t);
  const local = open(t, isolatedRoot(t), backup);
  local.configure();
  const service = offline(data);
  const read = service.read;
  service.read = async function* (b, options) {
    if (b.category === "sent") throw new Error("未授权已发送目录");
    yield* read(b, options);
  };
  assert.equal((await local.run(service)).status, "partial");
  assert.equal(local.journal.coverage().find((c) => c.category === "mail")?.status, "complete");
  assert.equal(local.journal.coverage().find((c) => c.category === "sent")?.status, "failed");
  assert.equal(sealedItems(local.db).length, 0);
  assert.ok(local.docs.list()[0].body.includes(marker));
});

test("T7 exact original revalidation does not expose a revoked local note before the run commits", async (t) => {
  const { h, input, edit } = await mixed(t);
  h.configure([workspace]);
  h.configure(all);
  h.set(workspace, ...names(), original(samples.role, "other", { when: "2026-12-07T01:00:00.000Z" }));
  const service = offline(h.sources);
  let checks = 0,
    visible = true,
    included = true;
  service.check = async () => {
    if (h.journal.latest()?.stage !== "S4" || ++checks !== 2) return;
    visible = JSON.stringify(h.docs.list()).includes(marker);
    included = JSON.stringify(makeSnapshot(h.db)).includes(marker);
    h.journal.cancel();
  };
  assert.equal((await h.run(service)).status, "cancelled");
  assert.ok(!visible && !included);
  assert.throws(() => h.docs.change("edit", input));
  assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes(marker));
  assert.equal((await h.run()).status, "completed");
  assert.deepEqual(h.docs.change("edit", input), edit);
  assert.ok(h.docs.get(edit.id)?.body.includes(marker));
});
