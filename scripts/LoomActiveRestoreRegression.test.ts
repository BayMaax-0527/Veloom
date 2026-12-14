import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { searchCore } from "../apps/desktop/src/CoreSearch.js";
import { hash, type Binding } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { matters } from "../packages/context-loom/src/core/Evidence.js";
import { sourceImpact } from "../packages/context-loom/src/core/Forget.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import {
  backupHistory,
  entryHistory,
  historyEntries,
} from "../packages/context-loom/src/core/LibraryArchive.js";
import { readableHeads } from "../packages/context-loom/src/core/LibraryStorage.js";
import { makeSnapshot, restoreSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { accessibleLibrary, chatContexts } from "../packages/shared/src/LibraryAccess.js";
import type { CoreState } from "../packages/shared/src/LoomCoreTypes.js";
import { visibleLibrary } from "../packages/ui/src/components/CoreOverview.js";
import { names, setUp, task } from "./fixtures/CoreHarness.js";
import { isolatedRoot, mailbox, noon, owner, sent, workspace } from "./fixtures/CoreSamples.js";

const account = [mailbox.source, sent.source];
const note = "另记，先请合规同事核对本批材料。";
const oldDecision = "上次已经比较过两种报送口径。";
const day = 86400000;
function clear(journal: Journal, keep: Binding[]) {
  const { db } = journal;
  const auth = db.auth;
  const impact = sourceImpact(db, account, auth.revision);
  journal.configure({ ...auth, bindings: keep }, auth.revision, impact);
  return impact;
}
function view(journal: Journal): CoreState {
  const docs = new Documents(journal);
  const { selection, revision } = journal.db.auth;
  return {
    options: {
      enabled: true,
      selection,
      revision,
      projects: [],
      mail: [],
      provider: "",
      model: "",
      sources: [],
    },
    ...docs.catalog(),
    documents: historyEntries(journal.db),
    actions: [],
    coverage: [],
  };
}
async function sample(t: TestContext) {
  const h = setUp(t);
  h.seed();
  const run = await h.run();
  assert.equal(run.status, "completed", run.issues.join());
  const [d] = h.docs.library();
  const [c] = h.docs.list();
  h.docs.change("edit", { ...task(d.id, d.revision), title: d.title, body: d.body + "\n\n" + note });
  h.docs.change("edit", { ...task(c.id, c.revision), title: c.title, body: c.body + "\n\n" + oldDecision });
  return { h, backup: makeSnapshot(h.db, noon) };
}

test("explicit same-device and fresh-device restores recover independent history, never a grant or an action", async (t) => {
  const { h, backup } = await sample(t);
  const original = h.docs.library()[0];
  const old = h.docs.history(original.id);
  h.advance(2 * day);
  clear(h.journal, [workspace]);
  h.advance(2 * day);
  const daily = await h.run();
  assert.equal(daily.status, "completed", daily.issues.join());
  assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes(note));
  const fresh = new CoreDatabase(isolatedRoot(t));
  t.after(() => fresh.close());
  const existing = h.docs.library()[0];
  for (const journal of [h.journal, new Journal(fresh, h.journal.now)]) {
    const { db } = journal;
    const docs = new Documents(journal);
    const bindings = db.auth.bindings;
    const before = docs.list();
    const attempts = db.sql.prepare("SELECT id FROM meta WHERE id GLOB 'delivery:*'").all();
    assert.match(restoreSnapshot(db, backup, "explicit"), /已恢复备份中的记忆/);
    const restored = view(journal);
    const archived = restored.library!.filter((d) => d.archivedAt);
    assert.equal(archived.length, 1);
    const [page] = archived;
    assert.equal(page.archivedAt, noon);
    assert.equal(page.status, "history");
    assert.equal(page.body, original.body);
    assert.equal(page.createdAt, original.createdAt);
    assert.ok(!page.proposals.length && !page.evidence.length && !page.contextIds.length);
    assert.deepEqual(
      docs.history(page.id).map((v) => ({ ...v, id: original.id })),
      old
    );
    assert.deepEqual(db.auth.bindings, bindings);
    assert.deepEqual(docs.list(), before);
    assert.deepEqual(db.sql.prepare("SELECT id FROM meta WHERE id GLOB 'delivery:*'").all(), attempts);
    assert.equal(readableHeads(db, page.id, true).length, 0);
    assert.equal(
      visibleLibrary(restored).library.some((d) => d.id === page.id),
      true
    );
    assert.equal(searchCore(restored, "合规同事")[0].targetId, page.id);
    assert.ok(!accessibleLibrary(restored).some((d) => d.id === page.id));
    assert.deepEqual(chatContexts(restored), []);
    assert.throws(() => docs.inspect(page.id, original.evidence[0].id), /失效|无权/);
    const [historic] = historyEntries(db);
    assert.equal(historic.status, "history");
    assert.ok(!historic.proposals.length && !historic.evidence.length);
    assert.ok(entryHistory(db, historic.id)?.at(-1)?.body.includes(oldDecision));
    assert.equal(searchCore(restored, oldDecision)[0].targetId, historic.id);
    for (const copy of [backup, makeSnapshot(db, noon)]) {
      restoreSnapshot(db, copy, "explicit");
      const saved = historyEntries(db);
      assert.equal(saved.length, copy.data.entries.length + (copy.data.archivedEntries?.length ?? 0));
      assert.equal(saved.filter((d) => d.body.includes(oldDecision)).length, 1);
      assert.equal(docs.library().filter((d) => d.archivedAt && d.body.includes(note)).length, 1);
      const once = makeSnapshot(db);
      restoreSnapshot(db, copy, "explicit");
      assert.deepEqual(makeSnapshot(db), once);
    }
    if (db === h.db)
      assert.deepEqual(
        h.docs.library().find((d) => d.id === existing.id),
        existing
      );
    assert.deepEqual(db.sql.prepare("PRAGMA foreign_key_check").all(), []);
  }
});

test("a restored copy remains readable after reopen and a second source clear removes only affected history", async (t) => {
  const { backup } = await sample(t);
  const root = isolatedRoot(t);
  const first = new CoreDatabase(root);
  try {
    restoreSnapshot(first, backup, "explicit");
  } finally {
    first.close();
  }
  const db = new CoreDatabase(root);
  t.after(() => db.close());
  const journal = new Journal(db, () => Date.parse(noon) + 4 * day);
  const docs = new Documents(journal);
  const [page] = docs.library();
  assert.ok(page.body.includes(note));
  const revised = page.body.replace(note, note + "后续另行跟进。");
  docs.change("edit", { ...task(page.id, page.revision), title: page.title, body: revised });
  assert.equal(docs.library()[0].body, revised);
  restoreSnapshot(db, backup, "explicit");
  assert.equal(docs.library().length, 1);
  assert.equal(docs.library()[0].body, revised);
  const configure = (bindings: Binding[]) =>
    journal.configure({ ...db.auth, engine: "fixture", bindings }, db.auth.revision);
  configure([workspace, mailbox, sent]);
  configure([workspace]);
  assert.equal(docs.library()[0].body, revised);
  configure([workspace, mailbox, sent]);
  const affected = clear(journal, [workspace]);
  assert.equal(affected.library.documents, 1);
  assert.equal(affected.matters, 1);
  assert.equal(affected.withheld, 0);
  assert.equal(historyEntries(db).length, 0);
  const retained = docs.library()[0];
  assert.ok(retained.archivedAt && retained.body.includes("候补"));
  assert.equal(readableHeads(db, retained.id, true).length, 0);
  const clean = JSON.stringify(makeSnapshot(db));
  for (const text of [note, oldDecision, "周三前回复", mailbox.source])
    assert.ok(!clean.includes(text), text);
});

test("only active, same-scene and same-owner authorized inference can recall backup history", async (t) => {
  const { backup } = await sample(t);
  const h = setUp(t, [workspace]);
  restoreSnapshot(h.db, backup, "explicit");
  h.set(workspace, ...names());
  h.advance(4 * day);
  let checked = 0;
  const services = {
    ...h.service,
    async infer(request: Parameters<typeof h.service.infer>[0], signal: AbortSignal) {
      if (request.stage === "S2") {
        const now = new Date(h.journal.now()).toISOString();
        const [scene] = matters(h.db, now);
        assert.ok(scene);
        const hints = backupHistory(h.journal, scene, now);
        assert.ok(hints.length && hints.length <= 3);
        assert.ok(hints.every((hint) => hint.asOf === noon && hint.text.length <= 360));
        assert.deepEqual(backupHistory(h.journal, { ...scene, group: "另一部门" }, now), []);
        assert.deepEqual(backupHistory(h.journal, { ...scene, topic: "财务汇报" }, now), []);
        assert.deepEqual(backupHistory(h.journal, scene, noon), []);
        checked++;
      }
      return h.service.infer(request, signal);
    },
  };
  const run = await h.run(services);
  assert.equal(run.status, "completed", run.issues.join());
  assert.ok(checked > 0);
  const [scene] = matters(h.db, run.startedAt);
  assert.deepEqual(backupHistory(h.journal, scene, run.startedAt), []);
  assert.deepEqual(h.db.auth.bindings, [workspace]);
  assert.ok(!h.docs.list().some((d) => d.evidence.some((e) => e.source === mailbox.source)));
  h.configure([workspace], { ...owner, name: "另一位" });
  assert.deepEqual(backupHistory(h.journal, scene, run.startedAt), []);
});

test("damaged explicit backup is rejected before merging any history or profile", async (t) => {
  const { backup } = await sample(t);
  const db = new CoreDatabase(isolatedRoot(t));
  t.after(() => db.close());
  const before = makeSnapshot(db);
  backup.data.library![0].nodes[0].text += "被改动";
  backup.digest = hash(backup.data);
  assert.throws(() => restoreSnapshot(db, backup, "explicit"), /校验|不匹配/);
  assert.deepEqual(makeSnapshot(db), before);
});
