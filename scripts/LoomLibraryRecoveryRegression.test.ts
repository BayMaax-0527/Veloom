import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { CoreDatabase, CORE_DIRECTORY, databasePath } from "../packages/context-loom/src/core/Database.js";
import { listTasks, changeTask } from "../packages/context-loom/src/core/Tasks.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { makeSnapshot, parseSnapshot, restoreSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { workspace, mailbox, sent, original, samples, noon } from "./fixtures/CoreSamples.js";

type Fixture = ReturnType<typeof setUp>;
const copy = (db: CoreDatabase) => parseSnapshot(JSON.parse(JSON.stringify(makeSnapshot(db))));
function recover(t: TestContext, h: Fixture) {
  const fresh = new CoreDatabase(h.root + "/recovered");
  t.after(() => fresh.close());
  restoreSnapshot(fresh, copy(h.db));
  const j = new Journal(fresh, h.journal.now);
  j.configure({ ...h.db.auth, revision: fresh.auth.revision }, fresh.auth.revision);
  const run = (cancel = false) =>
    new Pipeline(
      j,
      j.start("offline-replay", fresh.auth.revision),
      {
        ...h.service,
        progress(p) {
          if (cancel && p.stage === "S3") j.cancel();
        },
      },
      new AbortController().signal
    ).execute();
  return { db: fresh, docs: new Documents(j), run };
}

const hidden = "只在联合旧版能读到的标题";
const manual = "按本人最新手记办理。";
async function mixed(t: TestContext, source: string) {
  const h = setUp(t);
  h.seed();
  assert.equal((await h.run()).status, "completed");
  const [page] = h.docs.library();
  const own = page.paragraphs.filter((p) =>
    p.refs.every((r) => page.evidence.find((e) => e.id === r)?.source === source)
  );
  assert.ok(own.length && own.length < page.paragraphs.length);
  const { id } = page;
  const old = h.docs.change("edit", { ...task(id, page.revision), title: hidden, body: page.body });
  const cut = h.docs.change("edit", {
    ...task(id, old.revision),
    title: "来源缩小",
    body: own.map((p) => p.text).join("\n\n"),
  });
  const current = h.docs.change("edit", {
    ...task(id, cut.revision),
    title: "当前手记",
    body: cut.body + "\n\n" + manual,
  });
  assert.deepEqual(
    h.docs.library()[0].evidence.map((e) => e.source),
    h.docs.library()[0].evidence.map(() => source)
  );
  return { h, id, current };
}

function openOnly(target: Pick<Fixture, "db" | "docs">, id: string) {
  const [page] = target.docs.library();
  assert.equal(page?.id, id);
  assert.ok(page.body.includes(manual));
  assert.ok(!target.docs.history(id).some((v) => v.title === hidden), "未复核旧版随最新版一同解封");
  const backup = copy(target.db);
  assert.ok(!JSON.stringify(backup).includes(hidden));
  assert.deepEqual(backup.data.withheld?.library, { documents: 1, versions: 2 });
  assert.throws(() =>
    target.docs.change("edit", {
      ...task(id, page.revision),
      title: hidden,
      body: page.body,
      resolutionBase: 2,
    })
  );
}

test("A signed empty mailbox cannot revive the email-bearing history of a reauthorized local page", async (t) => {
  const { h, id } = await mixed(t, workspace.source);
  h.configure([workspace]);
  h.configure([workspace, mailbox, sent]);
  const mail = h.sources.get(mailbox.source)!;
  h.set(mailbox);
  assert.deepEqual(h.docs.library(), []);
  const result = await h.run();
  assert.equal(result.status, "completed", result.issues.join());
  openOnly(h, id);
  h.set(mailbox, ...mail);
  const back = await h.run();
  assert.equal(back.status, "completed", back.issues.join());
  assert.ok(h.docs.history(id).some((v) => v.title === hidden));
  assert.equal(copy(h.db).data.withheld?.library, undefined);
});

test("Cancelling after version import cannot convert unconfirmed backup editions to local history", async (t) => {
  const { h, id } = await mixed(t, workspace.source);
  const data = recover(t, h);
  const stopped = await data.run(true);
  assert.equal(stopped.status, "cancelled");
  assert.deepEqual(data.docs.library(), []);
  assert.ok(data.db.sql.prepare("SELECT 1 FROM library_heads WHERE id=? AND held!=0").get(id));
  h.set(mailbox);
  const result = await data.run();
  assert.equal(result.status, "completed", result.issues.join());
  openOnly(data, id);
});

test("Exact evidence from the remaining channel can reopen the edited page in its original scope", async (t) => {
  const { h, id } = await mixed(t, mailbox.source);
  const data = recover(t, h);
  h.set(workspace);
  const result = await data.run();
  assert.equal(result.status, "completed", result.issues.join());
  openOnly(data, id);
  assert.equal(data.docs.library().length, 1);
  assert.equal((await data.run()).calls.length, 0);
  openOnly(data, id);
});

async function changed(t: TestContext, changes: number) {
  const h = setUp(t, [workspace]);
  h.set(workspace, original(samples.roster, "同一份.md"));
  await h.run();
  const [first] = h.docs.library();
  const id = first.id;
  h.docs.change("edit", {
    ...task(id, first.revision),
    title: "旧版",
    body: first.body + "\n\n仅供本人核对。",
  });
  h.set(workspace, original(samples.roster + "\n", "同一份.md", { when: noon }));
  await h.run();
  const [next] = h.docs.library();
  for (let i = 0; i < changes; i++)
    h.docs.change("edit", { ...task(id, next.revision + i), title: "新标题" + i, body: next.body });
  const data = recover(t, h);
  const open = await data.run();
  assert.equal(open.status, "completed", open.issues.join());
  // A machine edition older than the latest 24 may already be absent on
  // the source. The earliest retained human edit is then version 4.
  assert.equal(data.docs.history(id)[0].revision, changes >= 24 ? 4 : 3);
  return { data, id };
}

test("The sealed remainder never releases already retired editions or overflows a later backup", async (t) => {
  const { data, id } = await changed(t, 31);
  const [head] = data.docs.library();
  for (let i = 0; i < 81; i++)
    data.docs.change("edit", { ...task(id, head.revision + i), title: "本地修改" + i, body: head.body });
  const wanted = data.docs.history(id).map((v) => v.revision);
  assert.ok(wanted.length <= 81);
  const result = await data.run();
  assert.equal(result.status, "completed", result.issues.join());
  assert.deepEqual(
    data.docs.history(id).map((v) => v.revision),
    wanted
  );
  const packed = copy(data.db);
  assert.deepEqual(
    packed.data.library![0].versions.map((v) => v.revision),
    wanted
  );
  assert.deepEqual(packed.data.withheld?.library, { documents: 1, versions: 2 });
  const remainder = data.db.sql
    .prepare("SELECT json_array_length(data,'$.versions') AS n FROM library_recovery WHERE id=?")
    .get(id);
  assert.equal(remainder?.n, 2);
});

test("Many edits to an emptied, partially recovered page retain its earliest verified proof for backup", async (t) => {
  const { data, id } = await changed(t, 1);
  const [head] = data.docs.library();
  const empty = data.docs.change("edit", { ...task(id, head.revision), title: head.title, body: "" });
  for (let i = 0; i < 82; i++)
    data.docs.change("edit", { ...task(id, empty.revision + i), title: "手记" + i, body: manual });
  const packed = copy(data.db);
  assert.ok(packed.data.library![0].references.length);
  assert.equal(packed.data.library![0].versions[0].revision, 3);
  assert.deepEqual(packed.data.withheld?.library, { documents: 1, versions: 2 });
  assert.deepEqual(data.docs.library()[0].evidence, []);
  assert.equal(data.docs.library()[0].body, manual);
});

// Rebuild only the verified pre-library tables from the isolated fixture. The
// hash is the one written by v1, independent of the schema in this checkout.
function beforeLibrary(h: Fixture, damaged = false) {
  const root = join(h.root, damaged ? "incomplete" : "upgrade");
  mkdirSync(join(root, CORE_DIRECTORY), { recursive: true });
  const old = new DatabaseSync(databasePath(root));
  const base = [
    "meta",
    "runs",
    "receipts",
    "coverage",
    "originals",
    "blocks",
    "matters",
    "revisions",
    "dependencies",
    "work",
    "requests",
    "personal",
  ];
  try {
    old.exec("PRAGMA application_id=0x564c4d33; PRAGMA user_version=1; BEGIN IMMEDIATE");
    for (const table of base) {
      const definitions = h.db.sql
        .prepare("SELECT sql FROM sqlite_schema WHERE tbl_name=? AND sql IS NOT NULL ORDER BY rowid")
        .all(table);
      for (const row of definitions) old.exec(String(row.sql));
      for (const row of h.db.sql.prepare("SELECT * FROM " + table).all()) {
        const fields = Object.values(row);
        old
          .prepare("INSERT INTO " + table + " VALUES(" + fields.map(() => "?").join(",") + ")")
          .run(...fields);
      }
    }
    old
      .prepare("UPDATE meta SET value=? WHERE id='schema'")
      .run(JSON.stringify("f25d869576aca4882f003b8120242dca350907686b17dca8a1816046b0c26b31"));
    old.exec(
      "UPDATE matters SET data=json_remove(data,'$.documentRefs','$.proposals[0].taskId','$.proposals[0].documentRefs')"
    );
    if (damaged) old.exec("CREATE TABLE library_versions(bogus INTEGER)");
    old.exec("COMMIT");
  } finally {
    old.close();
  }
  return root;
}

test("Populated v1 keeps its owner's work but no unpinned previews, decisions or cached rechecks become active on upgrade", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const manual = changeTask(h.journal, { op: "create", domainScope: "work", title: "核对发票" });
  const [prior] = h.docs.list();
  assert.ok(prior.proposals[0].kind === "decision");
  const root = beforeLibrary(h);
  const broken = beforeLibrary(h, true);
  assert.throws(() => new CoreDatabase(broken), /结构/);
  const raw = new DatabaseSync(databasePath(broken), { readOnly: true });
  try {
    assert.equal(raw.prepare("PRAGMA user_version").get()?.user_version, 1);
    assert.equal(raw.prepare("SELECT state FROM matters").get()?.state, "current");
    assert.equal(raw.prepare("SELECT name FROM sqlite_schema WHERE name='duties'").get(), undefined);
  } finally {
    raw.close();
  }
  const db = new CoreDatabase(root);
  const journal = new Journal(db, h.journal.now),
    docs = new Documents(journal);
  t.after(() => {
    if (db.sql.isOpen) db.close();
  });
  assert.equal(db.sql.prepare("PRAGMA user_version").get()?.user_version, 3);
  assert.deepEqual(docs.library(), []);
  const [held] = docs.list();
  assert.equal(held.status, "pending");
  assert.deepEqual(held.proposals, []);
  assert.deepEqual(held.evidence, []);
  assert.equal(held.recheck, undefined);
  assert.deepEqual(listTasks(journal, docs.list()), [manual]);
  assert.ok(docs.history(prior.id).length);
  assert.throws(() =>
    docs.change("decide", { ...task(prior.id, prior.revision), proposal: prior.proposals[0].id, choice: 0 })
  );
  const grant = journal.start("offline-replay", db.auth.revision);
  const start = h.service.calls.length;
  const run = await new Pipeline(journal, grant, h.service, new AbortController().signal).execute();
  assert.equal(run.status, "completed", run.issues.join("\n"));
  assert.deepEqual(
    run.calls.map((c) => c.stage),
    ["S2", "S2", "S3"]
  );
  const [writing, analysis, judgment] = h.service.calls.slice(start).map((q) => JSON.parse(q.input));
  assert.equal(writing.composition, true);
  const saved = docs.library()[0].paragraphs.map((p) => p.text);
  for (const input of [analysis, judgment])
    assert.deepEqual(
      input.readings.map((p: { text: string }) => p.text),
      saved
    );
  const [rebuilt] = docs.list();
  assert.equal(rebuilt.status, "current");
  assert.ok(
    rebuilt.documentRefs?.length && rebuilt.proposals[0].taskId && rebuilt.proposals[0].documentRefs?.length
  );
  assert.equal(listTasks(journal, docs.list()).length, 2);
  db.close();
  const again = new CoreDatabase(root);
  try {
    const j = new Journal(again, h.journal.now),
      reopened = new Documents(j);
    assert.equal(reopened.list()[0].status, "current");
    assert.equal(listTasks(j, reopened.list()).length, 2);
  } finally {
    again.close();
  }
});

test("A populated v2 library upgrades without treating existing human text as a new commitment", async (t) => {
  const h = setUp(t);
  h.set(workspace, original(samples.role, "role"));
  await h.run();
  const [page] = h.docs.library();
  const body = page.body + "\n\n我会提交北辰试点月报。";
  h.docs.change("edit", { ...task(page.id, page.revision), title: page.title, body });
  const before = h.docs.history(page.id);
  // Isolated copy of the previous on-disk format. Use the actual v2 schema
  // fingerprint from 26b797f, never the hash of today's install script.
  const root = join(h.root, "previous");
  mkdirSync(join(root, CORE_DIRECTORY), { recursive: true });
  h.db.sql.prepare("VACUUM INTO ?").run(databasePath(root));
  const old = new DatabaseSync(databasePath(root));
  try {
    old.exec("DROP TABLE hand_commitments; PRAGMA user_version=2");
    old
      .prepare("UPDATE meta SET value=? WHERE id='schema'")
      .run(JSON.stringify("aaa1e72fa611c44ed5d3c91dd1b7f81213607d85585b3267777f66ae3df87ef7"));
  } finally {
    old.close();
  }
  const db = new CoreDatabase(root);
  try {
    const docs = new Documents(new Journal(db, h.journal.now));
    assert.equal(db.sql.prepare("PRAGMA user_version").get()?.user_version, 3);
    assert.deepEqual(docs.history(page.id), before);
    const [current] = docs.library();
    assert.equal(current.body, body);
    docs.change("edit", {
      ...task(current.id, current.revision),
      title: current.title,
      body: body + "\n\n保留上月原话。",
    });
    assert.equal(db.sql.prepare("SELECT count(*) n FROM hand_commitments").get()?.n, 0);
  } finally {
    db.close();
  }
});
