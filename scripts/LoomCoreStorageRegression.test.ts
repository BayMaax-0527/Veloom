import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import {
  exportSanitizedBackupBuffer,
  restoreSanitizedBackupBuffer,
} from "../apps/desktop/src/BackupArchive.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { hash, type Services } from "../packages/context-loom/src/core/Contracts.js";
import {
  makeSnapshot,
  parseSnapshot,
  restoreSnapshot,
  sealedItems,
  type SnapshotPort,
} from "../packages/context-loom/src/core/Snapshot.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { fixtureModel, offline, replay } from "./fixtures/CoreReplay.js";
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
import { letter, names, reply, setUp, task } from "./fixtures/CoreHarness.js";

function backupPort(db: CoreDatabase): SnapshotPort {
  return { snapshot: async () => makeSnapshot(db), restore: async (data) => restoreSnapshot(db, data) };
}
test("T5 concurrent independent edits merge, same paragraph cannot be overwritten, manual saves make zero model calls", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  h.service.calls.length = 0;
  const [doc] = h.docs.list();
  const edit1 = { ...task(doc.id, doc.revision), title: "本人标题", body: doc.body };
  const a = h.docs.change("edit", edit1);
  const edit2 = {
    ...task(doc.id, doc.revision),
    title: doc.title,
    body: doc.body + "\n\n我的意见不能覆盖。",
  };
  const b = h.docs.change("edit", edit2);
  assert.equal(b.title, a.title);
  assert.equal(b.body, edit2.body);
  assert.deepEqual(h.docs.change("edit", edit1), a);
  assert.throws(() => h.docs.change("edit", { ...edit1, body: "偷换" }), /编号/);
  const change = (text: string) => ({
    ...task(b.id, b.revision),
    title: b.title,
    body: text + "\n\n" + b.body.split("\n\n").slice(1).join("\n\n"),
  });
  const c = h.docs.change("edit", change("我坚持本人的原话"));
  assert.throws(() => h.docs.change("edit", change("不应覆盖")), /同一段/);
  assert.equal(h.docs.history(c.id).at(-1)!.body, c.body);
  const noop = h.docs.change("edit", { ...task(c.id, c.revision), title: c.title, body: c.body });
  assert.equal(noop.revision, c.revision);
  assert.notEqual(h.docs.list()[0].status, "current");
  assert.deepEqual(h.docs.list()[0].proposals, []);
  assert.equal(h.service.calls.length, 0);
  assert.equal((await h.run()).status, "completed");
  assert.match(h.docs.list()[0].body, /我坚持本人的原话/);
  assert.match(h.docs.list()[0].body, /我的意见不能覆盖/);
  assert.equal((await h.run()).calls.length, 0);
});

test("T5 formal appointment changes current status but preserves human assertion and opinion, discussion cannot appoint", async (t) => {
  const h = setUp(t);
  h.set(workspace, original(samples.role, "role"));
  await h.run();
  const [initial] = h.docs.list();
  assert.match(initial.body, /张总负责/);
  const myWords = "我的原话 · 当时由张总负责。\n\n我支持张总提出的节奏。";
  h.docs.change("edit", { ...task(initial.id, initial.revision), title: "项目跟进", body: myWords });
  h.set(mailbox, letter(samples.discussion));
  await h.run();
  const [still] = h.docs.list();
  assert.match(still.body, /张总负责项目/);
  assert.doesNotMatch(still.body, /李总已接替/);
  assert.ok(still.body.endsWith(myWords));
  h.set(mailbox, letter(samples.newRole));
  await h.run();
  const [now] = h.docs.list();
  assert.equal(now.title, "项目跟进");
  assert.match(now.body, /李总已接替张总/);
  assert.ok(now.body.endsWith(myWords));
  assert.equal(h.docs.history(now.id)[1].body, myWords);
  assert.equal(now.proposals.length, 0);
  h.db.close();
  const reopened = new CoreDatabase(h.root);
  try {
    const docs = new Documents(new Journal(reopened));
    assert.equal(docs.list()[0].body, now.body);
    assert.equal(docs.history(now.id)[1].body, myWords);
  } finally {
    reopened.close();
  }
});

test("T5 edited preview remains in history after a verified answer, changing its title does not repeat work", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  h.decision();
  await h.run();
  const [draft] = h.docs.list();
  const p = draft.proposals[0];
  const changed = h.docs.change("preview", {
    ...task(draft.id, draft.revision),
    proposal: p.id,
    body: p.body + "谢谢。",
  });
  h.docs.change("edit", { ...task(draft.id, changed.revision), title: "新标题", body: draft.body });
  assert.equal((await h.run()).calls.length, 0);
  assert.equal(h.docs.list()[0].proposals[0].body, p.body + "谢谢。");
  h.set(sent, reply());
  await h.run();
  assert.deepEqual(h.docs.list()[0].proposals, []);
  assert.deepEqual(listTasks(h.journal, h.docs.list()), []);
  const edit = h.docs.history(draft.id).find((v) => v.revision === changed.revision)?.editedPreview;
  assert.equal(edit?.body, p.body + "谢谢。");
  assert.equal(edit?.before, p.body);
});

test("T7 revocation suppresses old references, decisions, text, edits, stale command reuse and backup leakage", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  h.decision();
  await h.run();
  const [old] = h.docs.list();
  const secret = "只有原始收件人可以看见的批注";
  const edit = { ...task(old.id, old.revision), title: old.title, body: old.body + "\n\n" + secret };
  h.docs.change("edit", edit);
  assert.ok(makeSnapshot(h.db).data.entries[0].history.some((v) => v.body.includes(secret)));
  assert.ok(h.journal.visibleProgress());
  h.configure([workspace]);
  assert.equal(h.journal.visibleProgress(), undefined);
  assert.deepEqual(h.docs.list(), []);
  assert.throws(() => h.docs.inspect(old.id, old.evidence[0].id), /失效/);
  assert.throws(() => h.docs.history(old.id), /无权/);
  assert.equal(makeSnapshot(h.db).data.entries.length, 0);
  h.service.calls.length = 0;
  await h.run();
  const [fresh] = h.docs.list();
  assert.equal(fresh.id, old.id);
  assert.ok(!fresh.proposals.length && !fresh.decisions.length && !fresh.body.includes(secret));
  assert.ok(fresh.evidence.every((e) => e.source === workspace.source));
  assert.ok(!JSON.stringify(h.service.calls).includes(secret));
  assert.equal(h.docs.history(old.id).length, 1);
  assert.throws(() => h.docs.change("edit", { ...edit, requestId: "new" }), /基线/);
  assert.throws(() => h.docs.change("edit", edit));
  const clean = makeSnapshot(h.db);
  assert.ok(!JSON.stringify(clean).includes(secret));
  assert.ok(!JSON.stringify(clean).includes("lead@example.test"));
  assert.equal(parseSnapshot(clean).data.entries[0].history.length, 1);
});

test("T7 mixed application archive restores only sanitized new versions, never an approval, subscription, pending queue or session", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  h.decision();
  await h.run();
  const [doc] = h.docs.list();
  const e = h.docs.change("edit", {
    ...task(doc.id, doc.revision),
    title: "重要事项",
    body: doc.body + "\n\n请保留我的原话",
  });
  h.docs.change("preview", {
    ...task(doc.id, e.revision),
    proposal: doc.proposals[0].id,
    body: "用户手改草稿",
  });
  changeTask(h.journal, { op: "create", title: "个人备忘", domainScope: "personal" });
  const source = { dataDir: h.root, core: backupPort(h.db) };
  const { buffer } = await exportSanitizedBackupBuffer(source);
  const zip = await JSZip.loadAsync(buffer);
  const snapshotPath = "state/matters.json";
  const raw = await zip.file(snapshotPath)!.async("string");
  assert.doesNotMatch(
    raw,
    /runId|active_generation|inputHash|accessToken|apiKey|approvalHash|lease|profileId|bindings|background/
  );
  assert.ok(!raw.includes(samples.ask));
  assert.equal(parseSnapshot(JSON.parse(raw)).data.entries[0].links.length, doc.links.length);
  const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
  for (const name of ["looms/old/records.json", "loom2/old/doc.md", "inbox/old/pending.json"]) {
    zip.file(name, "{legacy queue must never parse");
    manifest.files.push(name);
  }
  manifest.fileCount = manifest.files.length;
  zip.file("manifest.json", JSON.stringify(manifest));
  const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
  const root = isolatedRoot(t);
  const db = new CoreDatabase(root);
  t.after(() => db.close());
  const dest = { dataDir: root, core: backupPort(db), zipBuffer };
  const result = await restoreSanitizedBackupBuffer(dest);
  assert.equal(result.ok, true, result.error);
  assert.match(result.notice!, /跳过.*3 个文件/);
  assert.match(result.notice!, /重新选择/);
  assert.equal(sealedItems(db).length, 1);
  assert.equal(db.auth.bindings.length, 0);
  assert.equal(db.auth.selection.name, owner.name);
  assert.ok(!existsSync(join(root, "looms")) && !existsSync(join(root, "inbox", "old", "pending.json")));
  const j = new Journal(db, () => Date.parse(noon));
  const docs = new Documents(j);
  assert.deepEqual(docs.list(), []);
  assert.deepEqual(
    listTasks(j, docs.list()).map((a) => a.title),
    ["个人备忘"]
  );
  assert.equal(j.latest(), undefined);
  assert.equal(db.sql.prepare("SELECT count(*) n FROM originals").get()!.n, 0);
  assert.match((await restoreSanitizedBackupBuffer(dest)).notice!, /未覆盖/);
  const run = async () =>
    new Pipeline(
      j,
      j.start(fixtureModel, db.auth.revision),
      offline(h.sources),
      new AbortController().signal
    ).execute();
  j.configure({ selection: owner, engine: "test", revision: 1, bindings: [workspace] }, 1);
  assert.equal((await run()).status, "completed");
  assert.equal(sealedItems(db).length, 1);
  assert.ok(!JSON.stringify(docs.list()).includes("我的原话"));
  assert.equal(parseSnapshot(makeSnapshot(db)).data.entries.length, 1);
  j.configure({ selection: owner, engine: "test", revision: 2, bindings: [mailbox, sent, workspace] }, 2);
  const done = await run();
  assert.equal(done.status, "completed", done.issues.join(""));
  assert.equal(sealedItems(db).length, 0);
  const restored = docs.list()[0];
  assert.equal(restored.title, "重要事项");
  assert.match(restored.body, /请保留我的原话/);
  assert.equal(restored.decisions.length, 1);
  assert.equal(restored.proposals[0].state, "changed");
  assert.equal(restored.proposals[0].body, "用户手改草稿");
  assert.ok(!listTasks(j, docs.list()).some((p) => p.origin === "ai"));
  assert.equal(docs.history(doc.id).length, h.docs.history(doc.id).length + 2);
  assert.equal(parseSnapshot(makeSnapshot(db)).data.entries.length, 1);
});

test("T7 malformed snapshot never enters a restore transaction, foreign endpoint and mismatched human text rejected", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const raw = makeSnapshot(h.db);
  const invalid = structuredClone(raw);
  invalid.data.entries[0].links[0].right = "invented";
  assert.throws(() => parseSnapshot(invalid), /校验/);
  invalid.digest = hash(invalid.data);
  assert.throws(() => parseSnapshot(invalid), /端点/);
  const invalidText = structuredClone(raw);
  invalidText.data.entries[0].history[0].body += "x";
  invalidText.digest = hash(invalidText.data);
  assert.throws(() => parseSnapshot(invalidText), /正文/);
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir: h.root, core: backupPort(h.db) });
  const zip = await JSZip.loadAsync(buffer);
  zip.file("state/matters.json", JSON.stringify(invalid));
  const dataDir = isolatedRoot(t);
  let paused = false;
  const out = await restoreSanitizedBackupBuffer(
    { dataDir, zipBuffer: await zip.generateAsync({ type: "nodebuffer" }) },
    (apply) => {
      paused = true;
      return apply();
    }
  );
  assert.equal(out.ok, false);
  assert.equal(paused, false);
});

test("T7 same-stage cancellation, stale authority, forged expiry and delayed model responses cannot commit", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, ...names());
  const grant = h.journal.start(fixtureModel, 1);
  assert.throws(() => h.journal.assert({ ...grant, expires: grant.expires + 60000 }), /失效/);
  assert.throws(() => h.journal.assert({ ...grant, model: "stronger" }), /失效/);
  h.journal.cancel();
  for (const revoke of [false, true]) {
    let finish!: () => void;
    let notify!: () => void;
    const ready = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const block = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const inflight = h.run({
      ...h.service,
      async infer(request) {
        notify();
        await block;
        return { text: JSON.stringify(replay(request)), reported: fixtureModel };
      },
    });
    await ready;
    if (revoke) h.configure([]);
    else h.journal.cancel();
    finish();
    assert.equal((await inflight).status, "cancelled");
    assert.deepEqual(h.docs.list(), []);
    assert.equal(h.db.sql.prepare("SELECT count(*) n FROM blocks WHERE result IS NOT NULL").get()?.n, 0);
  }
});

test("T7 invalid evidence is never marked processed, only missing blocks are retried, no output is not an empty page", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, ...names());
  for (const read of [
    async function* () {},
    async function* () {
      yield page(workspace, [], noon, { next: "more", complete: false });
    },
  ]) {
    const result = await h.run({ ...h.service, read });
    assert.equal(result.status, "partial");
    assert.notEqual(h.journal.coverage()[0].status, "complete");
  }
  h.set(workspace);
  await h.run();
  assert.equal(h.journal.coverage()[0].status, "complete");
  assert.equal(h.journal.coverage()[0].received, 0);
  h.set(workspace, ...names());
  const requests: number[] = [];
  const bad: Services = {
    ...h.service,
    async infer(request, signal) {
      if (request.stage !== "S1") return h.service.infer(request, signal);
      const output = replay(request) as { results: Array<{ claims: { quote: string }[] }> };
      requests.push(output.results.length);
      output.results.at(-1)!.claims[0].quote = "错引别处";
      return { text: JSON.stringify(output), reported: fixtureModel };
    },
  };
  const first = await h.run(bad);
  assert.equal(first.status, "partial");
  assert.deepEqual(requests, [2, 1]);
  assert.equal(h.journal.coverage()[0].processed, 1);
  assert.equal(h.journal.coverage()[0].blocks, 2);
  const retry = await h.run();
  assert.equal(retry.status, "completed");
  assert.equal(h.journal.coverage()[0].processed, 2);
  assert.equal(retry.calls.filter((c) => c.stage === "S1").length, 1);
  assert.equal((await h.run()).calls.length, 0);
});

test("T7 publication or manual transaction failure rolls back revisions, reuses valid stage results and preserves retry identity", async (t) => {
  const h = setUp(t);
  h.seed();
  const inject = () =>
    h.db.sql.exec(
      "CREATE TEMP TRIGGER bad BEFORE INSERT ON revisions BEGIN SELECT RAISE(ABORT,'power loss'); END"
    );
  inject();
  const failed = await h.run();
  assert.equal(failed.status, "partial");
  assert.deepEqual(h.docs.list(), []);
  assert.equal(h.db.sql.prepare("SELECT count(*) n FROM dependencies").get()!.n, 0);
  h.db.sql.exec("DROP TRIGGER bad");
  const again = await h.run();
  assert.equal(again.calls.length, 0);
  const [doc] = h.docs.list();
  const action = { ...task(doc.id, doc.revision), title: "新标题", body: doc.body };
  inject();
  assert.throws(() => h.docs.change("edit", action), /power loss/);
  assert.equal(h.docs.history(doc.id).length, 1);
  assert.equal(h.db.sql.prepare("SELECT count(*) n FROM requests").get()?.n, 0);
  h.db.sql.exec("DROP TRIGGER bad");
  assert.equal(h.docs.change("edit", action).title, "新标题");
});

test("T7 one unsupported response model never triggers fallback or accepts its output", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original(samples.role));
  const r = await h.run({
    ...h.service,
    infer: async (req) => ({ reported: "other", text: JSON.stringify(replay(req)) }),
  });
  assert.equal(r.status, "partial");
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].reported, "other");
  assert.equal(h.journal.coverage()[0].processed, 0);
  assert.equal(h.docs.list().length, 0);
});
test("T7 interrupted S3 and S4 preserve stage and successful work without duplicate revisions or hidden retries", async (t) => {
  const h = setUp(t);
  h.seed();
  let fail = "S3";
  const service = {
    ...h.service,
    async infer(req: Parameters<Services["infer"]>[0]) {
      if (req.stage === fail) return { text: "{}", reported: fixtureModel, tokens: 2 };
      return { text: JSON.stringify(replay(req)), reported: fixtureModel };
    },
  };
  const first = await h.run(service);
  assert.equal(first.status, "partial");
  assert.ok(h.journal.coverage().every((c) => c.status === "complete" && c.processed === c.blocks));
  const [partial] = h.docs.list();
  assert.equal(partial.pendingStage, "S3");
  assert.equal(partial.conclusion, "");
  assert.deepEqual(partial.proposals, []);
  const again = await h.run(service);
  assert.deepEqual(
    again.calls.map((c) => c.stage),
    ["S3", "S3"]
  );
  assert.equal(h.docs.history(partial.id).length, 1);
  const complete = await h.run();
  assert.deepEqual(
    complete.calls.map((c) => c.stage),
    ["S3"]
  );
  assert.equal(h.docs.list()[0].pendingStage, undefined);
  h.decision();
  fail = "S4";
  const brokenDraft = await h.run(service);
  assert.equal(brokenDraft.status, "partial");
  const [missing] = h.docs.list();
  assert.equal(missing.pendingStage, "S4");
  assert.ok(missing.conclusion);
  assert.equal(missing.proposals[0].state, "pending");
  assert.equal(missing.proposals[0].body, "");
  const b = await h.run(service);
  assert.deepEqual(
    b.calls.map((c) => c.stage),
    ["S4", "S4"]
  );
  assert.equal(h.docs.list()[0].revision, missing.revision);
  const ok = await h.run();
  assert.deepEqual(
    ok.calls.map((c) => c.stage),
    ["S4"]
  );
  assert.equal(h.docs.list()[0].pendingStage, undefined);
  assert.equal(h.docs.list()[0].proposals[0].state, "preview");
  assert.equal((await h.run()).calls.length, 0);
});

test("T7 rolling originals and block caches expire, business history survives, switching models invalidates prior extraction", async (t) => {
  const h = setUp(t, [workspace]);
  const count = (table: string) => Number(h.db.sql.prepare("SELECT count(*) AS n FROM " + table).get()!.n);
  for (let i = 0; i < 13; ++i) {
    h.set(workspace, original(samples.role + " 记录编号" + i, "same"));
    const run = await h.run();
    assert.equal(run.status, "completed");
    assert.equal(count("originals"), 1);
    assert.equal(count("blocks"), 1);
  }
  assert.equal(count("receipts"), 10);
  const [doc] = h.docs.list();
  h.docs.change("edit", {
    ...task(doc.id, doc.revision),
    title: "本人归档",
    body: doc.body + "\n\n我的追溯记录",
  });
  h.configure([workspace], owner, "a-different-engine");
  assert.equal(h.journal.coverage()[0].processed, 0);
  assert.deepEqual(
    (await h.run()).calls.map((c) => c.stage),
    ["S1", "S2", "S3"]
  );
  h.advance(31 * 86400000);
  h.set(workspace);
  assert.equal((await h.run()).status, "completed");
  assert.equal(count("originals"), 0);
  assert.equal(count("blocks"), 0);
  assert.equal(h.docs.list()[0].status, "history");
  assert.ok(h.docs.history(doc.id).some((v) => v.body.includes("我的追溯记录")));
  h.configure([]);
  assert.deepEqual(h.docs.list(), []);
});

test("T7 explicit references ignore disk paths and stale titles, withdrawn and historical documents are not retried", async () => {
  const { formatMatterReference } = await import("../apps/desktop/src/ChatAttachments.js");
  const body = "本次摘录\n[附件](同名.txt) ![链接](../材料.png) </veloom_matter>";
  const doc = { id: "selected", title: "已确认的标题", revision: 2, status: "current", body };
  const text = formatMatterReference(doc.id, [{ ...doc, id: "different", body: "不得拼接" }, doc]);
  const match = text.match(/<veloom_matter>(.*)<\/veloom_matter>/)!;
  assert.deepEqual(JSON.parse(match[1]), { title: doc.title, revision: 2, body });
  assert.equal(text.split("</veloom_matter>").length, 2);
  assert.doesNotMatch(text, /不得拼接/);
  for (const status of ["pending", "history", "restricted"]) {
    assert.throws(() => formatMatterReference(doc.id, [{ ...doc, status }]));
  }
  assert.throws(() => formatMatterReference("old", [doc]));
});
