import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { hash, type StoredRevision } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { unresolvedDeliveryRevisions } from "../packages/context-loom/src/core/DeliveryTrail.js";
import { sourceImpact } from "../packages/context-loom/src/core/Forget.js";
import { dayMs, Journal } from "../packages/context-loom/src/core/Journal.js";
import { protectedIds } from "../packages/context-loom/src/core/MemoryStore.js";
import { makeSnapshot, restoreSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import { deliverySample } from "./fixtures/DeliveryServices.js";

const horizon = 31 * dayMs;
const rows = (db: CoreDatabase) =>
  db.sql.prepare("SELECT id,value FROM meta WHERE id GLOB 'deliveryTrail:*' ORDER BY id").all();

for (const status of ["accepted", "unknown"] as const) {
  test("receipt trail: an old " + status + " survives restart outside the live list", async (t) => {
    const { issue, h, events } = await deliverySample(t);
    if (status === "unknown") events.response = "";
    const result = await issue();
    assert.equal(result.status, status);
    const { id, revision, proposal } = result.item;
    const { ticket } = result;
    const active = h.db.meta<{
      action: string;
      output: string;
      destination: string;
      nonce: string;
      seal: string;
      route: string;
    }>("delivery:" + ticket);
    const snapshot = makeSnapshot(h.db);
    assert.equal(unresolvedDeliveryRevisions(h.db, id).size, 0);
    h.advance(horizon);
    assert.deepEqual(new DeliveryJournal(h.journal).handle({ op: "list" }).list, [result]);
    h.advance(1);
    const writer = new DeliveryJournal(h.journal);
    assert.deepEqual(writer.handle({ op: "list" }).list, []);
    const remaining = h.db.sql.prepare(
      "SELECT count(*) n FROM meta WHERE json_extract(value,'$.item.id')=? " +
        "AND json_extract(value,'$.item.revision')=? AND json_extract(value,'$.status')=?"
    );
    assert.equal(
      remaining.get(result.item.id, result.item.revision, status)?.n,
      1,
      "unresolved receipt disappeared"
    );
    assert.deepEqual([...unresolvedDeliveryRevisions(h.db, id)], [revision]);
    assert.equal(protectedIds(h.db).has(id), true);
    const view = h.docs.history(id);
    assert.deepEqual(
      view.filter((v) => v.unresolvedDelivery).map((v) => v.revision),
      [revision]
    );
    assert.ok(!JSON.stringify(h.docs.list()).includes("unresolvedDelivery"));
    assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes("unresolvedDelivery"));
    assert.equal(
      h.db.sql
        .prepare("SELECT 1 FROM revisions WHERE json_type(data,'$.unresolvedDelivery') IS NOT NULL")
        .get(),
      undefined
    );
    const [row] = rows(h.db);
    assert.equal(row.id, "deliveryTrail:" + active.action);
    const summary = JSON.parse(String(row.value));
    assert.deepEqual(summary, {
      item: { id, revision },
      status,
      copy: hash(active.output, active.destination),
      version: summary.version,
    });
    assert.match(summary.version, /^[a-f0-9]{32}$/);
    assert.ok(Buffer.byteLength(String(row.value)) < 240);
    for (const value of [
      ticket,
      proposal,
      active.nonce,
      active.seal,
      active.route,
      active.output,
      active.destination,
      "example.test",
      "说明书",
    ]) {
      assert.ok(!String(row.value).includes(value));
    }
    assert.deepEqual(makeSnapshot(h.db), snapshot);
    for (const op of ["revoke", "changed", "prepare", "verification"] as const) {
      assert.throws(() => writer.handle({ op, ticket }), /没有对应/);
    }
    assert.throws(
      () =>
        writer.handle({
          op: "finish",
          ticket,
          nonce: active.nonce,
          status: "verified",
          result: active.output,
        }),
      /没有对应/
    );
    assert.throws(
      () => writer.handle({ op: "verified", ticket, route: active.route, result: active.output }),
      /没有对应/
    );
    assert.throws(
      () => writer.handle({ op: "claim", ticket, seal: active.seal, route: active.route }),
      /没有对应/
    );
    assert.throws(
      () =>
        writer.handle({ op: "permit", ticket, seal: active.seal, route: active.route, nonce: active.nonce }),
      /没有对应/
    );
    assert.equal(events.payloads.length, 1);
    h.db.close();
    const db = new CoreDatabase(h.root);
    const copy = new CoreDatabase(isolatedRoot(t));
    try {
      h.advance(500 * dayMs);
      const reopened = new DeliveryJournal(new Journal(db, h.journal.now));
      assert.deepEqual(reopened.handle({ op: "list" }).list, []);
      assert.deepEqual(rows(db), [row]);
      assert.deepEqual([...unresolvedDeliveryRevisions(db, id)], [revision]);
      restoreSnapshot(copy, snapshot);
      assert.deepEqual(rows(copy), []);
      assert.equal(unresolvedDeliveryRevisions(copy, id).size, 0);
    } finally {
      db.close();
      copy.close();
    }
  });
}

test("receipt trail: rolling retirement and pre-existing permits keep both duplicate predicates", async (t) => {
  const { h, issue, desktop, events, edit } = await deliverySample(t);
  const r = await issue();
  const key = "delivery:" + r.ticket;
  h.db.run("UPDATE meta SET value=json_remove(value,'$.signedVersion') WHERE id=?", key);
  h.advance(horizon + 1);
  assert.deepEqual(await desktop.deliveryList(), []);
  assert.deepEqual([...unresolvedDeliveryRevisions(h.db, r.item.id)], [r.item.revision]);
  const original = rows(h.db);
  // Simulate a clock rollback to a time when the original would be signable.
  h.advance(-horizon - 1);
  h.db.run("UPDATE meta SET id=? WHERE id=?", "deliveryTrail:" + hash("other"), original[0].id);
  await assert.rejects(desktop.deliveryReview(r.item), /重复/, "same result at the same destination");
  h.db.run("UPDATE meta SET id=? WHERE id GLOB 'deliveryTrail:*'", original[0].id);
  edit("一份不同的回信。");
  await assert.rejects(
    desktop.deliveryReview({ ...r.item, revision: r.item.revision + 1 }),
    /重复/,
    "same action, new output"
  );
  assert.deepEqual(rows(h.db), original);
  assert.equal(events.payloads.length, 1);
});

test("receipt trail: interrupted claim has no permit, cannot restart, and preserves the exact signed revision", async (t) => {
  const { h, writer, issue, edit, events } = await deliverySample(t);
  const { ticket, item } = await issue("draft", 60000);
  h.advance(60000);
  const prepared = writer.current.handle({ op: "prepare", ticket });
  const seal = prepared.material!.seal;
  const route = prepared.route!;
  const nonce = writer.current.handle({ op: "claim", ticket, seal, route }).nonce!;
  assert.ok(nonce);
  const crash = new DeliveryJournal(h.journal);
  assert.equal(crash.handle({ op: "list" }).list![0].status, "unknown");
  edit();
  h.advance(horizon + 1);
  assert.deepEqual(crash.handle({ op: "list" }).list, []);
  assert.throws(() => crash.handle({ op: "permit", ticket, seal, route, nonce }));
  assert.deepEqual([...unresolvedDeliveryRevisions(h.db, item.id)], [item.revision]);
  assert.equal(h.docs.history(item.id).at(-1)!.revision, item.revision + 1);
  assert.deepEqual(
    h.docs
      .history(item.id)
      .filter((v) => v.unresolvedDelivery)
      .map((v) => v.revision),
    [item.revision]
  );
  assert.equal(events.smtpConnections, 0);
});

test("receipt trail: only an exact readable local version with the original sender and sent scope may display", async (t) => {
  const { h, issue, sent, inbox, workspace } = await deliverySample(t);
  const {
    item: { id, revision },
  } = await issue();
  const { db } = h;
  const auth = db.auth;
  const stored = db.get<StoredRevision>(
    "SELECT data FROM revisions WHERE matter=? AND revision=?",
    id,
    revision
  )!;
  h.advance(horizon + 1);
  new DeliveryJournal(h.journal);
  const visible = () => [...unresolvedDeliveryRevisions(db, id)];
  assert.deepEqual(visible(), [revision]);
  assert.deepEqual([...unresolvedDeliveryRevisions(db, "0".repeat(32))], []);
  for (const b of [workspace, inbox, sent]) {
    db.set("auth", { ...auth, selection: { ...auth.selection, paused: [b.source] } });
    assert.deepEqual(visible(), []);
    for (const delta of [
      { source: "alias" },
      { fingerprint: "new" },
      { account: "other" },
      { domain: "personal" },
    ]) {
      db.set("auth", {
        ...auth,
        bindings: auth.bindings.map((v) => (v.source === b.source ? { ...v, ...delta } : v)),
      });
      assert.deepEqual(visible(), []);
    }
  }
  db.set("auth", auth);
  for (const delta of [
    { body: "另一份正文" },
    { fromSnapshot: true },
    { authorities: [] },
    { revision: revision + 1 },
  ]) {
    db.run(
      "UPDATE revisions SET data=? WHERE matter=? AND revision=?",
      JSON.stringify({ ...stored, ...delta }),
      id,
      revision
    );
    assert.deepEqual(visible(), []);
  }
  db.run("UPDATE revisions SET data=? WHERE matter=? AND revision=?", JSON.stringify(stored), id, revision);
  h.configure(auth.bindings, auth.selection, "new-model");
  assert.deepEqual(visible(), [revision]);
  h.configure([workspace], auth.selection);
  assert.deepEqual(visible(), []);
  assert.throws(() => h.docs.history(id), /无权读取/);
  h.configure(auth.bindings, auth.selection);
  assert.deepEqual(visible(), [], "selecting a withdrawn source does not prove a fresh read");
  assert.equal(rows(db).length, 1);
});

for (const archiveFirst of [true, false]) {
  test(
    "receipt trail: explicit source erasure removes scoped " +
      (archiveFirst ? "archived" : "live") +
      " attempts",
    async (t) => {
      const { h, issue, inbox, sent, workspace, hooks, desktop } = await deliverySample(t);
      const mail = await issue();
      hooks.trash = async () => {
        throw new Error("unavailable");
      };
      const patch = await issue("patch");
      assert.equal(patch.status, "unknown");
      const { db } = h;
      const { auth } = db;
      const save = join(h.root, "recovery.sqlite");
      const old = db.meta<{ action: string; signedVersion: string }>("delivery:" + mail.ticket);
      if (archiveFirst) {
        h.advance(horizon + 1);
        await desktop.deliveryList();
        assert.equal(rows(db).length, 2);
      }
      const scope = sourceImpact(db, [inbox.source, sent.source], auth.revision, save);
      const recovery = new DatabaseSync(save, { readOnly: true });
      try {
        const data = JSON.stringify(recovery.prepare("SELECT * FROM records").all());
        for (const marker of ["deliveryTrail:", old.action, old.signedVersion, mail.ticket, patch.ticket])
          assert.ok(!data.includes(marker));
      } finally {
        recovery.close();
      }
      h.journal.configure({ ...auth, bindings: [workspace] }, auth.revision, scope);
      assert.equal(
        db.sql
          .prepare("SELECT 1 FROM meta WHERE id IN (?,?)")
          .get("delivery:" + mail.ticket, "deliveryTrail:" + old.action),
        undefined
      );
      if (!archiveFirst) h.advance(horizon + 1);
      const journal = new DeliveryJournal(h.journal);
      assert.deepEqual(journal.handle({ op: "list" }).list, []);
      assert.throws(() => journal.handle({ op: "verification", ticket: mail.ticket }), /没有对应/);
      assert.equal(rows(db).length, 1);
      assert.deepEqual([...unresolvedDeliveryRevisions(db, patch.item.id)], [patch.item.revision]);
      h.configure(auth.bindings, auth.selection);
      assert.equal(unresolvedDeliveryRevisions(db, mail.item.id).size, 0);
      assert.equal(rows(db).length, 1);
    }
  );
}

test("receipt trail: final outcomes retire normally, old summaries never consume the live authorization quota", async (t) => {
  const { h, issue, desktop, events } = await deliverySample(t);
  h.db.tx(() => {
    for (let i = 0; i < 1025; i++)
      h.db.set("deliveryTrail:" + hash("old", i), {
        item: { id: "0".repeat(32), revision: i + 1 },
        status: "unknown",
        copy: hash("copy", i),
      });
  });
  const r = await issue();
  assert.equal((await desktop.deliveryVerify(r.ticket)).status, "verified");
  assert.equal((await issue("patch")).status, "verified");
  h.advance(horizon + 1);
  assert.deepEqual(await desktop.deliveryList(), []);
  assert.equal(rows(h.db).length, 1025);
  assert.equal(unresolvedDeliveryRevisions(h.db, r.item.id).size, 0);
  assert.equal(events.payloads.length, 1);
});

test("receipt trail: a stale ticket cannot reopen readback before a long-running writer refreshes its list", async (t) => {
  const { h, issue, desktop, events } = await deliverySample(t);
  const r = await issue();
  const connections = events.imapConnections;
  h.advance(horizon + 1);
  assert.deepEqual([...unresolvedDeliveryRevisions(h.db, r.item.id, h.journal.now())], [r.item.revision]);
  assert.deepEqual(rows(h.db), [], "reading history never writes to the database");
  await assert.rejects(desktop.deliveryVerify(r.ticket), /超期/);
  assert.equal(events.imapConnections, connections);
  assert.equal(rows(h.db).length, 1);
  assert.deepEqual(await desktop.deliveryList(), []);
  assert.deepEqual([...unresolvedDeliveryRevisions(h.db, r.item.id)], [r.item.revision]);
});

test("receipt trail: aging out all originals does not erase the signed history, and a failed rollover is atomic", async (t) => {
  const { h, issue } = await deliverySample(t);
  const { ticket, item } = await issue();
  h.advance(horizon + 1);
  h.sources.clear();
  assert.equal((await h.run()).status, "completed");
  assert.equal(h.db.sql.prepare("SELECT count(*) n FROM originals").get()?.n, 0);
  assert.equal(h.docs.list().find((d) => d.id === item.id)?.status, "history");
  h.db.set("blockRollover", true);
  h.db.sql.exec(
    "CREATE TEMP TRIGGER stop_rollover BEFORE DELETE ON meta WHEN OLD.id GLOB 'delivery:*' " +
      "AND (SELECT value FROM meta WHERE id='blockRollover')='true' BEGIN SELECT RAISE(ABORT,'simulated interruption'); END"
  );
  assert.throws(() => new DeliveryJournal(h.journal), /simulated interruption/);
  assert.deepEqual(rows(h.db), []);
  assert.equal(h.db.meta<{ status: string }>("delivery:" + ticket).status, "accepted");
  h.db.set("blockRollover", false);
  new DeliveryJournal(h.journal);
  assert.deepEqual([...unresolvedDeliveryRevisions(h.db, item.id)], [item.revision]);
  assert.equal(rows(h.db).length, 1);
});

test("receipt trail: a legacy attempt without version proof cannot borrow a same-numbered history entry", async (t) => {
  const { h, issue, desktop } = await deliverySample(t);
  const r = await issue();
  h.db.run(
    "UPDATE meta SET value=json_remove(value,'$.signedVersion','$.basis') WHERE id=?",
    "delivery:" + r.ticket
  );
  h.advance(horizon + 1);
  assert.deepEqual(await desktop.deliveryList(), []);
  assert.equal(rows(h.db).length, 1);
  assert.deepEqual([...unresolvedDeliveryRevisions(h.db, r.item.id)], []);
  h.advance(-horizon - 1);
  await assert.rejects(desktop.deliveryReview(r.item), /重复/);
});
