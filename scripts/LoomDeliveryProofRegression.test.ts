import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { hash, iso, key } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import {
  deliveryGuards,
  guardedDelivery,
  restoreDeliveryGuards,
  retainClearedDeliveries,
} from "../packages/context-loom/src/core/DeliveryGuards.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { sourceImpact } from "../packages/context-loom/src/core/Forget.js";
import { dayMs, Journal } from "../packages/context-loom/src/core/Journal.js";
import { editDocument } from "../packages/context-loom/src/core/LibraryEdits.js";
import {
  headers,
  loadParts,
  manifest,
  writeVersion,
} from "../packages/context-loom/src/core/LibraryStorage.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { makeSnapshot, restoreSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { task } from "./fixtures/CoreHarness.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import { deliverySample } from "./fixtures/DeliveryServices.js";

// Exercise the internal permit boundary only. No payload goes to the transport.
async function fixture(t: TestContext, kind = "draft") {
  const sample = await deliverySample(t);
  const { h, writer, events } = sample;
  t.after(() => assert.equal(events.smtpConnections, 0));
  const db = h.db;
  const item = sample.item(kind);
  const doc = h.docs.get(item.id)!;
  const p = doc.proposals.find((q) => q.id === item.proposal)!;
  assert.ok(p.taskId && p.documentRefs?.length);
  const review = () => writer.current.handle({ op: "review", item }).material!;
  const material = review();
  const { seal } = material;
  const route = hash("local fixture");
  const window = { notBefore: iso(h.journal.now()), expiresAt: iso(h.journal.now() + 60000) };
  const sign = () => writer.current.handle({ op: "authorize", item, seal, route, window }).receipt!.ticket;
  const claim = () => {
    const ticket = sign();
    const { nonce } = writer.current.handle({ op: "claim", ticket, route, seal });
    assert.ok(nonce);
    return { ticket, route, seal, nonce };
  };
  return { ...sample, db, doc, p, review, material, sign, claim };
}

test("delivery proof: moving a paragraph, renaming its document and changing an unused neighbor preserve approval", async (t) => {
  const { db, h, p, writer, sign, material } = await fixture(t, "patch");
  const ticket = sign();
  const [head] = headers(db, p.documentRefs![0].id);
  const { id } = manifest(db, head);
  const used = loadParts(db, manifest(db, head));
  assert.ok(used.length > 1);
  let revision = head.revision;
  for (const text of ["明年春季维护花园。", "明年春季修剪果树。"]) {
    const result = editDocument(h.journal, {
      ...task(id, revision),
      title: "改名 " + revision,
      body: [text, ...used.reverse().map((part) => part.text)].join("\n\n"),
    });
    assert.equal(result.revision, ++revision);
    assert.deepEqual(writer.current.handle({ op: "prepare", ticket }).material, material);
  }
});

test("delivery proof: replacing a fact with a draft cannot establish a new source", async (t) => {
  const { db, p, doc, review, material } = await fixture(t);
  const e = doc.evidence.find((x) => x.id === p.targetRef)!;
  e.quote = material.body;
  e.start = 0;
  e.end = e.quote.length;
  db.run("UPDATE matters SET data=? WHERE id=?", JSON.stringify(doc), doc.id);
  db.run("UPDATE originals SET data=json_set(data,'$.text',?) WHERE id=?", e.quote, e.origin);
  assert.throws(review, /原件/);
});

test("delivery proof: removing and freshly reauthorizing a source never revives a scheduled approval", async (t) => {
  const { db, h, writer, sign, workspace, material, item } = await fixture(t);
  const ticket = sign();
  const auth = db.auth;
  h.configure([workspace], auth.selection);
  h.configure(auth.bindings, auth.selection);
  assert.equal((await h.run()).status, "completed");
  const local = new DeliveryJournal(h.journal);
  assert.equal(local.handle({ op: "prepare", ticket }).receipt?.status, "changed");
  assert.equal(writer.current.handle({ op: "review", item: item() }).material!.body, material.body);
  assert.deepEqual(deliveryGuards(db), []);
});

test("delivery proof: a substituted destination in a pending receipt cannot outlive the signed target", async (t) => {
  const { db, writer, claim } = await fixture(t);
  const attempt = claim();
  db.run(
    "UPDATE meta SET value=json_set(value,'$.destination',?) WHERE id=?",
    hash("other"),
    "delivery:" + attempt.ticket
  );
  assert.equal(writer.current.handle({ op: "permit", ...attempt }).receipt!.status, "changed");
  assert.deepEqual(deliveryGuards(db), []);
});

test("delivery proof: changing an adopted paragraph and restoring its text never revives a claim", async (t) => {
  const { db, h, p, claim, review, writer } = await fixture(t);
  const attempt = claim();
  const ref = p.documentRefs![0];
  const [head] = headers(db, ref.id);
  const { id, role, group, topic, domain, title } = manifest(db, head);
  const parts = loadParts(db, manifest(db, head));
  // Simulate a missed invalidation. A stale compatibility view is never proof.
  for (const next of [
    parts.map((n) => (n.id === ref.anchor ? { ...n, text: n.text + " 有变动。", human: true } : n)),
    parts,
  ]) {
    db.tx(() =>
      writeVersion(
        db,
        head,
        { id, role, group, topic, domain, title },
        next,
        "human",
        h.journal.now(),
        "更新"
      )
    );
  }
  const permit = writer.current.handle({ op: "permit", ...attempt });
  assert.equal(permit.nonce, undefined);
  assert.equal(permit.receipt?.status, "changed");
  assert.throws(review, /依据|段落/);
});

for (const change of [
  "output version",
  "missing task",
  "altered body",
  "swapped target",
  "missing paragraph pin",
  "missing claim",
  "altered original",
  "different identity",
  "stale original",
  "withheld document",
] as const) {
  test("delivery proof: an otherwise unchanged preview is retired on " + change, async (t) => {
    const { db, h, p, doc, sign, writer, review } = await fixture(t);
    const ticket = sign();
    const ref = p.documentRefs![0];
    const origin = doc.evidence.find((e) => e.id === p.targetRef)!.origin;
    switch (change) {
      case "output version":
        db.run("UPDATE duty_outputs SET version=version+1 WHERE id=?", p.id);
        break;
      case "missing task":
        db.run("DELETE FROM duties WHERE id=?", p.taskId!);
        break;
      case "altered body":
      case "swapped target":
        if (change === "altered body") p.body = "擅自修改的正文";
        else p.targetRef = p.refs.find((r) => r !== p.targetRef);
        db.run("UPDATE matters SET data=? WHERE id=?", JSON.stringify(doc), doc.id);
        break;
      case "missing paragraph pin":
        db.run(
          "DELETE FROM library_uses WHERE context=? AND document=? AND anchor=?",
          doc.id,
          ref.id,
          ref.anchor
        );
        break;
      case "missing claim":
        db.run("DELETE FROM library_claims WHERE ref=?", p.targetRef!);
        break;
      case "altered original":
        db.run(
          "UPDATE originals SET data=json_set(data,'$.text',json_extract(data,'$.text') || '附加文字') WHERE id=?",
          origin
        );
        break;
      case "different identity":
        db.run("UPDATE originals SET identity=? WHERE id=?", key("other"), origin);
        break;
      case "stale original":
        db.run("UPDATE originals SET seen=seen-1 WHERE id=?", origin);
        break;
      case "withheld document":
        db.run("UPDATE library_heads SET held=99 WHERE id=?", ref.id);
        break;
    }
    assert.equal(writer.current.handle({ op: "list" }).list![0].status, "changed");
    assert.equal(new DeliveryJournal(h.journal).handle({ op: "prepare", ticket }).material, undefined);
    if (change !== "output version") assert.throws(review);
  });
}

test("delivery proof: retiring a verified result cannot reopen it after a clock rollback", async (t) => {
  const { h, writer, claim, review, material } = await fixture(t, "patch");
  const attempt = claim();
  assert.equal(writer.current.handle({ op: "permit", ...attempt }).nonce, attempt.nonce);
  const receipt = writer.current.handle({
    op: "finish",
    ticket: attempt.ticket,
    nonce: attempt.nonce,
    status: "verified",
    result: material.output,
  }).receipt!;
  assert.equal(receipt.status, "verified");
  h.advance(32 * dayMs);
  assert.deepEqual(writer.current.handle({ op: "list" }).list, []);
  h.advance(-32 * dayMs);
  assert.throws(review, /重复/);
});

const saved = (db: CoreDatabase) =>
  db.sql.prepare("SELECT id,value FROM meta WHERE id GLOB 'deliveryGuard:*' ORDER BY id").all();

for (const state of ["verified", "unknown", "accepted", "archived", "interrupted"] as const) {
  test("delivery proof: erasure retains only opaque duplicate checks for " + state, async (t) => {
    const { db, h, writer, claim, material, inbox, sent, workspace } = await fixture(t);
    const { ticket, nonce, seal, route } = claim();
    assert.equal(writer.current.handle({ op: "permit", ticket, nonce, seal, route }).nonce, nonce);
    if (state !== "interrupted") {
      const status = state === "unknown" ? "unknown" : "accepted";
      const finished = writer.current.handle({
        op: "finish",
        ticket,
        nonce,
        status,
        result: material.output,
      });
      assert.equal(finished.receipt!.status, status);
      if (state === "verified")
        assert.equal(
          writer.current.handle({ op: "verified", ticket, route, result: material.output }).receipt!.status,
          "verified"
        );
    }
    const before = deliveryGuards(db);
    assert.equal(before.length, 2);
    assert.deepEqual(before, [...new Set(before)].sort());
    if (state === "archived") {
      h.advance(32 * dayMs);
      assert.deepEqual(writer.current.handle({ op: "list" }).list, []);
      assert.deepEqual(deliveryGuards(db), before);
    }
    const auth = db.auth;
    const scope = sourceImpact(db, [inbox.source, sent.source], auth.revision);
    h.journal.configure({ ...auth, bindings: [workspace] }, auth.revision, scope);
    assert.throws(() => writer.current.handle({ op: "prepare", ticket }), /没有对应/);
    assert.deepEqual(deliveryGuards(db), before);
    const rows = saved(db);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.match(String(row.id), /^deliveryGuard:v1:[0-9a-f]{64}$/);
      assert.equal(row.value, "1");
    }
    const data = JSON.stringify(rows);
    for (const secret of [
      ticket,
      nonce,
      seal,
      route,
      material.output,
      material.action,
      material.destination,
      material.origin,
      material.source,
      material.body,
      material.target,
      inbox.label,
      material.item.id,
      material.item.proposal,
    ]) {
      assert.equal(data.includes(secret), false);
    }
    assert.ok(guardedDelivery(db, { ...material, action: hash("new request") }));
    assert.ok(guardedDelivery(db, { ...material, output: hash("new copy") }));
    assert.equal(
      guardedDelivery(db, { ...material, action: hash("other"), destination: hash("elsewhere") }),
      false
    );
    db.tx(() => restoreDeliveryGuards(db, [...before, ...before]));
    assert.deepEqual(saved(db), rows);
  });
}

test("delivery proof: an unclaimed approval is neither restored nor a permanent duplicate block", async (t) => {
  const { db, h, writer, sign, inbox, sent, workspace } = await fixture(t);
  const ticket = sign();
  const auth = db.auth;
  assert.deepEqual(deliveryGuards(db), []);
  assert.equal(makeSnapshot(db).data.deliveryGuards, undefined);
  const scope = sourceImpact(db, [inbox.source, sent.source], auth.revision);
  h.journal.configure({ ...auth, bindings: [workspace] }, auth.revision, scope);
  assert.deepEqual(saved(db), []);
  h.configure(auth.bindings, auth.selection);
  assert.throws(() => writer.current.handle({ op: "prepare", ticket }), /没有对应/);
});

test("delivery proof: transactional guard retention uses revision row ids and rolls back with the clear", async (t) => {
  const { db, h, writer, claim, material } = await fixture(t);
  const attempt = claim();
  writer.current.handle({ op: "permit", ...attempt });
  writer.current.handle({ op: "finish", ticket: attempt.ticket, nonce: attempt.nonce, status: "unknown" });
  const row = db.sql
    .prepare("SELECT rowid FROM revisions WHERE matter=? AND revision=?")
    .get(material.item.id, material.item.revision)!;
  const unrelated = db.sql.prepare("SELECT rowid FROM revisions WHERE matter<>?").get(material.item.id)!;
  db.tx(() => retainClearedDeliveries(db, [Number(unrelated.rowid)]));
  assert.deepEqual(saved(db), []);
  assert.throws(
    () =>
      db.tx(() => {
        retainClearedDeliveries(db, [Number(row.rowid)]);
        assert.ok(guardedDelivery(db, material));
        throw new Error("clear aborted");
      }),
    /clear aborted/
  );
  assert.deepEqual(saved(db), []);
  assert.throws(() => db.tx(() => restoreDeliveryGuards(db, [hash("valid"), "not a guard"])));
  assert.deepEqual(saved(db), []);
  assert.equal(h.docs.get(material.item.id)?.revision, material.item.revision);
});

test("delivery proof: recovery followed by fresh reads allows independent work but never replays an unknown action", async (t) => {
  const { db, h, writer, claim, material } = await fixture(t);
  const { ticket, nonce, seal, route } = claim();
  writer.current.handle({ op: "permit", ticket, nonce, seal, route });
  assert.equal(
    writer.current.handle({ op: "finish", ticket, nonce, status: "unknown" }).receipt!.status,
    "unknown"
  );
  const snapshot = makeSnapshot(db);
  assert.deepEqual(snapshot.data.deliveryGuards, deliveryGuards(db));
  const fresh = new CoreDatabase(isolatedRoot(t));
  t.after(() => fresh.close());
  restoreSnapshot(fresh, snapshot);
  const journal = new Journal(fresh, h.journal.now);
  const local = new DeliveryJournal(journal);
  assert.deepEqual(local.handle({ op: "list" }).list, []);
  assert.throws(() => local.handle({ op: "permit", ticket, nonce, seal, route }), /没有对应/);
  assert.deepEqual(makeSnapshot(fresh).data.deliveryGuards, snapshot.data.deliveryGuards);
  const { revision } = fresh.auth;
  journal.configure({ ...db.auth, revision }, revision);
  const grant = journal.start(fixtureModel, fresh.auth.revision);
  const result = await new Pipeline(journal, grant, h.service, new AbortController().signal).execute();
  assert.equal(result.status, "completed", result.issues.join());
  const docs = new Documents(journal).list();
  const locate = (kind: string) => {
    const doc = docs.find((d) => d.proposals.some((p) => p.kind === kind && p.state === "preview"))!;
    assert.ok(doc);
    return { id: doc.id, revision: doc.revision, proposal: doc.proposals.find((p) => p.kind === kind)!.id };
  };
  const draft = locate("draft");
  assert.equal(draft.proposal, material.item.proposal);
  assert.throws(() => local.handle({ op: "review", item: draft }), /重复/);
  assert.equal(local.handle({ op: "review", item: locate("patch") }).material!.kind, "patch");
});
