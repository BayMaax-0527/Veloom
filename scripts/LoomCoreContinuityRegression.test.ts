import assert from "node:assert/strict";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { projectBinding, readProject, verifyWorkspaceVersion } from "../apps/desktop/src/CoreSources.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import {
  makeSnapshot,
  parseSnapshot,
  recoverable,
  restoreSnapshot,
} from "../packages/context-loom/src/core/Snapshot.js";
import { letter, names, setUp, task } from "./fixtures/CoreHarness.js";
import {
  capture,
  isolatedRoot,
  mailbox,
  noon,
  original,
  page,
  samples,
  sent,
  workspace,
} from "./fixtures/CoreSamples.js";

test("T7 direct projects below a custom legacy root cannot bypass the legacy-folder exclusion", async (t) => {
  const path = isolatedRoot(t);
  const project = { id: "test", name: "普通工作区", path };
  for (const [root, folder, marker] of [
    ["oldA", "notes", "SUMMARY.md"],
    ["oldB", "docs", "loom.sqlite"],
  ]) {
    const legacy = join(path, root);
    const nested = join(legacy, folder);
    await mkdir(join(nested, "deeper"), { recursive: true });
    await writeFile(join(nested, "old.md"), "旧记忆不能导入");
    const before = await projectBinding({ ...project, path: nested });
    await writeFile(join(legacy, marker), "legacy");
    await assert.rejects(projectBinding({ ...project, path: nested }), /旧版|脉络/);
    await assert.rejects(projectBinding({ ...project, path: join(nested, "deeper") }), /旧版|脉络/);
    await assert.rejects(async () => {
      for await (const _ of readProject(
        before,
        { ...project, path: nested },
        new Date().toISOString(),
        new AbortController().signal
      )) {
        assert.fail("旧版项目不得读取");
      }
    }, /旧版|脉络/);
    assert.ok(
      !(await verifyWorkspaceVersion({ ...project, path: nested }, before.source, "old.md", "invalid"))
    );
  }
  for (const folder of ["notes", "docs"]) {
    const dir = join(path, folder);
    await mkdir(dir);
    const file = join(dir, "ok.md");
    await writeFile(file, "普通材料");
    const reference = new Date(noon);
    await utimes(file, reference, reference);
    assert.ok(await projectBinding({ ...project, path: dir }));
  }
  const excluded = join(path, "custom-private");
  await mkdir(excluded);
  await writeFile(join(excluded, "user.md"), "自选的旧脉络目录，没有通用特征");
  await utimes(join(excluded, "user.md"), new Date(noon), new Date(noon));
  await assert.rejects(projectBinding({ ...project, path: excluded }, "work", excluded), /旧版/);
  const b = await projectBinding(project, "work", excluded);
  const items = [];
  for await (const p of readProject(b, project, noon, new AbortController().signal, [], excluded))
    items.push(...p.items);
  assert.deepEqual(
    items.map((i) => i.text),
    ["普通材料", "普通材料"]
  );
});

test("T7 one page cannot sign both an old version hint and a new body of the same object", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original(samples.role, "one"));
  await h.run();
  const run = h.journal.start("test", h.db.auth.revision);
  const [previous] = h.journal.index(run, workspace.source);
  const seen = new Set<string>();
  assert.throws(
    () =>
      h.journal.receive(
        run,
        page(workspace, [original(samples.newRole, "one")], noon, { unchanged: [previous.id] }),
        seen,
        ""
      ),
    /冲突|多个|重复/
  );
  assert.equal(seen.size, 0);
  assert.equal(h.journal.coverage()[0].received, 0);
  assert.equal(h.journal.index(run, workspace.source)[0].id, previous.id);
});

test("T5 repeatedly editing the refreshed summary keeps unique anchors, both notes and a restorable snapshot", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original(samples.role));
  await h.run();
  const notes = ["第一次由我修改", "第二次确认", "第三次核对"];
  for (const text of notes) {
    const [d] = h.docs.list();
    const sections = d.body.split("\n\n");
    sections[0] = text;
    h.docs.change("edit", { ...task(d.id, d.revision), title: d.title, body: sections.join("\n\n") });
    const next = await h.run();
    assert.equal(next.status, "completed", next.issues.join());
    parseSnapshot(makeSnapshot(h.db));
  }
  const doc = h.docs.list()[0];
  for (const text of notes) assert.equal(doc.body.split(text).length, 2);
  const history = makeSnapshot(h.db).data.entries[0].history;
  for (const v of history) assert.equal(new Set(v.sections.map((s) => s.id)).size, v.sections.length);
  assert.equal((await h.run()).calls.length, 0);
});

test("T3 withdrawing a secondary mirror does not erase a verified primary's handwritten title and notes", async (t) => {
  const h = setUp(t, [workspace, capture]);
  const record = original(samples.roster, "primary");
  h.set(workspace, record);
  await h.run();
  const [doc] = h.docs.list();
  const title = "本人标题";
  h.docs.change("edit", { ...task(doc.id, doc.revision), title, body: doc.body + "\n\n我的批注" });
  await h.run();
  h.set(capture, { ...record, object: "both", locator: "secondary" });
  assert.equal((await h.run()).calls.length, 0);
  assert.ok(h.docs.list()[0].evidence.every((e) => e.positions.length === 2));
  h.configure([workspace]);
  assert.equal((await h.run()).status, "completed");
  const [retained] = h.docs.list();
  assert.equal(retained.title, title);
  assert.match(retained.body, /我的批注/);
  assert.ok(retained.evidence.every((e) => e.positions.length === 1));
});

test("T7 a reused source name with different credentials cannot re-expose the earlier history or a replay", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const [doc] = h.docs.list();
  const input = { ...task(doc.id, doc.revision), title: "原邮箱批注", body: doc.body };
  h.docs.change("edit", input);
  h.configure([workspace]);
  await h.run();
  assert.equal(h.docs.history(doc.id).length, 1);
  for (const binding of [
    { ...mailbox, fingerprint: "new" },
    { ...mailbox, account: "elsewhere@example.test" },
    { ...mailbox, domain: "personal" as const },
  ]) {
    h.configure([workspace, binding, sent]);
    assert.equal(h.docs.history(doc.id).length, 1);
    assert.throws(() => h.docs.change("edit", input));
    assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes("原邮箱批注"));
    h.configure([workspace]);
  }
});

test("T7 a backup cannot unlock one excerpt with a different excerpt or different scope on the same object", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const db = new CoreDatabase(isolatedRoot(t));
  t.after(() => db.close());
  const [doc] = h.docs.list();
  restoreSnapshot(db, makeSnapshot(h.db));
  db.set("auth", h.db.auth);
  assert.ok(recoverable(db, doc.id, doc.evidence));
  const [first] = doc.evidence;
  for (const change of [{ id: "changed" }, { start: first.start + 1 }, { end: first.end - 1 }]) {
    assert.ok(!recoverable(db, doc.id, [{ ...first, ...change }, ...doc.evidence.slice(1)]));
  }
  assert.ok(!recoverable(db, doc.id, doc.evidence.slice(1)));
  db.set("auth", { ...h.db.auth, bindings: [workspace, { ...mailbox, fingerprint: "different" }, sent] });
  assert.ok(!recoverable(db, doc.id, doc.evidence));
});

test("T7 carried draft edits keep permission dependencies when a secondary document leaves the window", async (t) => {
  const h = setUp(t, [workspace, mailbox, sent, capture]);
  h.set(workspace, ...names(), original(samples.approved, "approved"));
  h.set(mailbox, letter());
  h.set(capture, original(samples.meeting, "additional"));
  await h.run();
  const [doc] = h.docs.list();
  const p = doc.proposals[0];
  assert.equal(p.kind, "draft");
  h.docs.change("preview", { ...task(doc.id, doc.revision), proposal: p.id, body: "批注引用了额外材料" });
  h.set(capture);
  await h.run();
  assert.equal(h.docs.list()[0].proposals[0].body, "批注引用了额外材料");
  h.configure([workspace, mailbox, sent]);
  assert.ok(!JSON.stringify(h.docs.list()).includes("额外材料"));
  assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes("额外材料"));
  await h.run();
  assert.ok(!JSON.stringify(h.docs.list()).includes("额外材料"));
  assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes("额外材料"));
});
