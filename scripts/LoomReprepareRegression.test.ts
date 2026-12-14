import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { CoreDocument } from "../packages/shared/src/LoomCoreTypes.js";
import { key, iso, hash } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { changeMemory } from "../packages/context-loom/src/core/Memory.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { makeSnapshot, restoreSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { letter, names, reply, setUp, task } from "./fixtures/CoreHarness.js";
import {
  isolatedRoot,
  mailbox,
  noon,
  original,
  owner,
  samples,
  capture,
  sent,
  workspace,
} from "./fixtures/CoreSamples.js";
import { fixtureModel, offline } from "./fixtures/CoreReplay.js";

const myDraft = "仅限内部。本人上次改写，不能沿用。";
const prepare = (doc: CoreDocument, p = doc.proposals[0]) => ({
  ...task(doc.id, doc.revision),
  proposal: p.id,
  reprepare: true as const,
});

async function held(t: TestContext, extraSource = false) {
  const h = setUp(t);
  if (extraSource) h.configure([workspace, mailbox, sent, capture], { ...owner, captures: true });
  h.seed();
  await h.run();
  h.decision();
  await h.run();
  const [initial] = h.docs.list();
  const edited = h.docs.change("preview", {
    ...task(initial.id, initial.revision),
    proposal: initial.proposals[0].id,
    body: myDraft,
  });
  changeMemory(h.journal, {
    ...task(initial.id, edited.revision),
    kind: "correction",
    text: "请按本期正式成员口径复核。",
  });
  return { ...h, initial, edited };
}

test("D40 current evidence produces a separate, non-executable replacement and explicit adoption keeps every human edit", async (t) => {
  const h = await held(t);
  assert.equal(h.docs.list()[0].proposals[0].replacement, undefined);
  await h.run();
  const [review] = h.docs.list();
  const p = review.proposals[0];
  assert.equal(p.state, "changed");
  assert.equal(p.body, myDraft);
  assert.equal(p.replacement, h.initial.proposals[0].body);
  assert.equal(p.previousRevision, h.edited.revision);
  assert.deepEqual(listTasks(h.journal, [review]), []);
  const input = prepare(review);
  const next = h.docs.change("preview", input);
  const [current] = h.docs.list();
  assert.equal(next.revision, review.revision + 1);
  assert.equal(current.proposals[0].edited, false);
  assert.equal(current.proposals[0].state, "preview");
  assert.equal(current.proposals[0].body, p.replacement);
  assert.equal(current.proposals[0].replacement, undefined);
  assert.equal(current.proposals[0].previousRevision, h.edited.revision);
  assert.deepEqual(h.docs.change("preview", input), next);
  assert.equal(
    h.docs.history(current.id).find((v) => v.revision === h.edited.revision)?.editedPreview?.body,
    myDraft
  );
  assert.equal(makeSnapshot(h.db).data.entries[0].edits.length, 0);
  assert.equal((await h.run()).calls.length, 0);
  assert.deepEqual(h.docs.list()[0], current);
});

test("No-op save, body injection, stale bases, the wrong target or a mismatched period cannot promote a held draft", async (t) => {
  const h = await held(t);
  await h.run();
  const [doc] = h.docs.list();
  const input = prepare(doc);
  const p = doc.proposals[0];
  assert.equal("prepared" in p, false);
  assert.throws(() => h.docs.change("preview", { ...input, body: "伪造候选" }));
  assert.throws(
    () => h.docs.change("preview", { ...task(doc.id, doc.revision), proposal: p.id, body: myDraft }),
    /失效/
  );
  assert.throws(() => h.docs.change("preview", { ...input, revision: doc.revision - 1 }), /更新/);
  assert.throws(() => h.docs.change("preview", { ...input, proposal: "other" }));
  const row = String(h.db.sql.prepare("SELECT data FROM matters WHERE id=?").get(doc.id)!.data);
  for (const path of [
    "$.period",
    "$.proposals[0].request",
    "$.proposals[0].target",
    "$.proposals[0].targetRef",
    "$.proposals[0].prepared.body",
  ]) {
    h.db.run("UPDATE matters SET data=json_set(?,?,'已变化') WHERE id=?", row, path, doc.id);
    assert.equal(h.docs.list()[0].proposals[0].replacement, undefined);
    assert.throws(() => h.docs.change("preview", input), /依据已变化/);
  }
  h.db.run("UPDATE matters SET data=? WHERE id=?", row, doc.id);
  const saved = h.docs.change("preview", input);
  const edit = h.docs.change("preview", {
    ...task(doc.id, saved.revision),
    proposal: p.id,
    body: "独立的二次修订",
  });
  assert.deepEqual(h.docs.change("preview", input), saved);
  assert.equal(h.docs.list()[0].revision, edit.revision);
  assert.equal(h.docs.list()[0].proposals[0].body, "独立的二次修订");
  assert.throws(() => h.docs.change("preview", { ...input, revision: edit.revision }), /请求编号/);
  assert.throws(() => h.docs.change("preview", prepare(h.docs.list()[0])), /依据已变化/);
});

test("Revalidation does not revive legacy stuck edits, emit new tasks or run S4 again when the checked result exists", async (t) => {
  const h = await held(t);
  await h.run();
  const [doc] = h.docs.list();
  h.db.run("UPDATE matters SET data=json_remove(data,'$.proposals[0].prepared') WHERE id=?", doc.id);
  assert.equal(h.docs.list()[0].proposals[0].replacement, undefined);
  assert.throws(() => h.docs.change("preview", prepare(doc)), /依据已变化/);
  const pass = await h.run();
  assert.equal(pass.calls.length, 0);
  const [restored] = h.docs.list();
  assert.equal(restored.proposals[0].replacement, doc.proposals[0].replacement);
  assert.equal(restored.proposals[0].state, "changed");
  assert.equal(restored.proposals[0].body, myDraft);
  assert.equal((await h.run()).calls.length, 0);
  assert.deepEqual(h.docs.list(), [restored]);
});

for (const stage of ["S3", "S4"] as const) {
  test(
    "A partial " + stage + " keeps the human version, with no replacement until the retry succeeds",
    async (t) => {
      const h = await held(t);
      // An unchanged approved answer may legitimately reuse S4. Evict just the stage under fault injection.
      h.db.run("DELETE FROM work WHERE stage=?", stage);
      const first = await h.run({
        ...h.service,
        async infer(request, signal) {
          if (request.stage === stage) throw new Error("校验中断");
          return h.service.infer(request, signal);
        },
      });
      assert.equal(first.status, "partial");
      const [partial] = h.docs.list();
      assert.equal(partial.pendingStage, stage);
      assert.equal(partial.proposals[0].body, myDraft);
      assert.equal(partial.proposals[0].state, "changed");
      assert.equal(partial.proposals[0].replacement, undefined);
      assert.throws(() => h.docs.change("preview", prepare(partial)));
      assert.equal((await h.run()).status, "completed");
      const [review] = h.docs.list();
      assert.equal(review.proposals[0].body, myDraft);
      assert.equal(review.proposals[0].replacement, h.initial.proposals[0].body);
      assert.throws(() => h.docs.change("preview", prepare(partial)));
    }
  );
}

test("A new piece of evidence keeps the edit separate, while a verified answer withdraws both alternatives", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  h.decision();
  await h.run();
  const [doc] = h.docs.list();
  const edit = h.docs.change("preview", {
    ...task(doc.id, doc.revision),
    proposal: doc.proposals[0].id,
    body: myDraft,
  });
  h.set(workspace, ...names(), original(samples.other, "新依据.md"));
  await h.run();
  const [review] = h.docs.list();
  assert.equal(review.evidence.length, doc.evidence.length + 1);
  assert.equal(review.proposals[0].state, "changed");
  assert.equal(review.proposals[0].body, myDraft);
  assert.ok(review.proposals[0].replacement);
  assert.equal(review.proposals[0].previousRevision, edit.revision);
  h.set(sent, reply());
  await h.run();
  assert.deepEqual(h.docs.list()[0].proposals, []);
  assert.throws(() => h.docs.change("preview", prepare(review)));
  assert.ok(h.docs.history(doc.id).some((v) => v.editedPreview?.body === myDraft));
});

test("An added manual paragraph makes a held preview ineligible without overwriting that paragraph", async (t) => {
  const h = await held(t);
  await h.run();
  const [doc] = h.docs.list();
  h.docs.change("edit", {
    ...task(doc.id, doc.revision),
    title: doc.title,
    body: doc.body + "\n\n本人另加的口径",
  });
  const [changed] = h.docs.list();
  assert.equal(changed.status, "pending");
  assert.equal(changed.proposals[0].replacement, undefined);
  assert.throws(() => h.docs.change("preview", prepare(changed)));
  await h.run();
  const [fresh] = h.docs.list();
  assert.ok(fresh.proposals[0].replacement);
  h.docs.change("preview", prepare(fresh));
  assert.match(h.docs.list()[0].body, /本人另加的口径/);
});

test("An expired original, a paused source or a history-only matter cannot issue a replacement", async (t) => {
  const h = await held(t);
  await h.run();
  const [doc] = h.docs.list();
  h.advance(31 * 86400000);
  assert.equal(h.docs.list()[0].proposals[0].replacement, undefined);
  assert.throws(() => h.docs.change("preview", prepare(doc)));
  h.advance(-31 * 86400000);
  h.configure([workspace, mailbox, sent], { ...owner, paused: [workspace.source] });
  assert.equal(h.docs.list()[0].proposals[0].replacement, undefined);
  assert.throws(() => h.docs.change("preview", prepare(doc)));
  h.configure([workspace, mailbox, sent]);
  h.set(workspace);
  h.set(mailbox);
  await h.run();
  const [history] = h.docs.list();
  assert.equal(history.status, "history");
  assert.equal(history.proposals[0].body, myDraft);
  assert.equal(history.proposals[0].replacement, undefined);
  assert.throws(() => h.docs.change("preview", prepare(history)));
});

test("Revocation and reselection do not expose the hand edit or new candidate before rechecking the original", async (t) => {
  const h = await held(t);
  await h.run();
  const [doc] = h.docs.list();
  const input = prepare(doc);
  h.configure([workspace]);
  assert.equal(h.docs.list().length, 0);
  assert.throws(() => h.docs.history(doc.id), /无权/);
  assert.throws(() => h.docs.change("preview", input));
  assert.equal(makeSnapshot(h.db).data.entries.length, 0);
  h.configure([workspace, mailbox, sent]);
  assert.equal(h.docs.list().length, 0);
  assert.throws(() => h.docs.history(doc.id));
  assert.throws(() => h.docs.change("preview", input));
  await h.run();
  const [fresh] = h.docs.list();
  assert.equal(fresh.proposals[0].state, "changed");
  assert.equal(fresh.proposals[0].body, myDraft);
  assert.ok(fresh.revision > doc.revision);
  assert.throws(() => h.docs.change("preview", input));
});

test("Restoring a snapshot recovers history only. A replacement must come from the new, authorized S4 pass", async (t) => {
  const h = await held(t);
  await h.run();
  const backup = makeSnapshot(h.db);
  assert.equal(backup.data.entries[0].edits[0].body, myDraft);
  assert.doesNotMatch(JSON.stringify(backup), /"prepared"|"replacement"/);
  const db = new CoreDatabase(isolatedRoot(t));
  t.after(() => db.close());
  restoreSnapshot(db, backup);
  const j = new Journal(db, () => Date.parse(noon)),
    docs = new Documents(j);
  const { revision } = db.auth;
  j.configure({ selection: owner, bindings: [workspace, mailbox, sent], engine: "test", revision }, revision);
  assert.deepEqual(docs.list(), []);
  const services = offline(h.sources),
    fresh = "本批按正式12人上报，另有3名候补单列。谢谢。";
  const pass = new Pipeline(
    j,
    j.start(fixtureModel, db.auth.revision),
    {
      ...services,
      async infer(request, signal) {
        const output = await services.infer(request, signal);
        if (request.stage === "S4") output.text = JSON.stringify({ ...JSON.parse(output.text), body: fresh });
        return output;
      },
    },
    new AbortController().signal
  );
  const result = await pass.execute();
  assert.equal(result.status, "completed", result.issues.join());
  const [restored] = docs.list();
  assert.equal(restored.proposals[0].state, "changed");
  assert.equal(restored.proposals[0].body, myDraft);
  assert.equal(restored.proposals[0].replacement, fresh);
  docs.change("preview", prepare(restored));
  assert.equal(docs.list()[0].proposals[0].body, fresh);
});

test("Reprepare cannot issue, reuse or unseal a signed reply, even when the new text matches the old one", async (t) => {
  const h = setUp(t);
  const msg = "<ask@example.test>";
  const target = letter();
  h.set(mailbox, { ...target, origin: key(mailbox.account, msg), mail: { ...target.mail!, message: msg } });
  h.set(workspace, ...names(), original(samples.approved, "批准.md"));
  await h.run();
  const [originalDoc] = h.docs.list();
  const p = originalDoc.proposals[0];
  const revise = (d: CoreDocument, body: string) =>
    h.docs.change("preview", { ...task(d.id, d.revision), proposal: p.id, body });
  revise(originalDoc, myDraft);
  revise(h.docs.list()[0], p.body);
  const [old] = h.docs.list();
  const delivery = new DeliveryJournal(h.journal);
  const item = { id: old.id, revision: old.revision, proposal: p.id };
  const oldView = delivery.handle({ op: "review", item }).material!;
  const issued = delivery.handle({
    op: "authorize",
    item,
    seal: oldView.seal,
    route: hash("test"),
    window: { notBefore: noon, expiresAt: iso(Date.parse(noon) + 600000) },
  }).receipt!;
  assert.equal(issued.status, "authorized");
  changeMemory(h.journal, { ...task(old.id, old.revision), kind: "correction", text: "请复核本期口径。" });
  await h.run();
  const [pending] = h.docs.list();
  assert.equal(pending.proposals[0].replacement, p.body);
  assert.throws(() => delivery.handle({ op: "review", item: { ...item, revision: pending.revision } }));
  const next = h.docs.change("preview", prepare(pending));
  assert.equal(delivery.handle({ op: "prepare", ticket: issued.ticket }).receipt?.status, "changed");
  assert.throws(() => delivery.handle({ op: "review", item }));
  const revised = delivery.handle({ op: "review", item: { ...item, revision: next.revision } }).material!;
  assert.equal(revised.body, oldView.body);
  assert.notEqual(revised.seal, oldView.seal);
  assert.deepEqual(
    delivery.handle({ op: "list" }).list?.map((r) => r.status),
    ["changed"]
  );
  assert.throws(() =>
    delivery.handle({
      op: "authorize",
      item: revised.item,
      seal: oldView.seal,
      route: hash("test"),
      window: { notBefore: noon, expiresAt: iso(Date.parse(noon) + 600000) },
    })
  );
});

test("A newly addressed message cannot inherit the old text, even when the request segment did not change", async (t) => {
  const h = await held(t);
  await h.run();
  const [doc] = h.docs.list();
  const recipient = "different@example.test";
  h.set(mailbox, { ...letter(), object: "new-mailbox-entry", actor: recipient });
  // The earlier personal decision is bound to the original sender. Supply an independent approval instead.
  h.set(workspace, ...names(), original(samples.approved, "approved"));
  await h.run();
  const [current] = h.docs.list();
  const revised = current.proposals.find((p) => p.kind === "draft");
  assert.ok(revised);
  assert.equal(revised.request, doc.proposals[0].request);
  assert.ok(revised.target.startsWith(recipient));
  assert.equal(revised.edited, false);
  assert.equal(revised.previousRevision, undefined);
  assert.equal(revised.replacement, undefined);
  assert.doesNotMatch(JSON.stringify(current), /本人上次改写/);
  assert.throws(() => h.docs.change("preview", prepare(doc)));
  assert.throws(() => h.docs.change("preview", prepare(current, revised)));
});

test("Plan reprepare keeps the original hand edit, the candidate's disclosure warning, and no delivery capability", async (t) => {
  const h = setUp(t);
  h.seed();
  const planned = {
    ...h.service,
    async infer(request: Parameters<typeof h.service.infer>[0], signal: AbortSignal) {
      const output = await h.service.infer(request, signal);
      const value = JSON.parse(output.text);
      if (request.stage === "S3")
        for (const action of value.actions) {
          if (action.kind === "draft")
            Object.assign(action, { kind: "plan", target: 0, cost: "high", risk: "" });
        }
      if (request.stage === "S4")
        Object.assign(value, {
          body: "目标　复核人数。\n路径　对照名册和本人决定。\n需决定　暂无。\n风险　仅限内部。",
          risk: "涉及内部数据",
        });
      return { ...output, text: JSON.stringify(value) };
    },
  };
  await h.run(planned);
  h.decision();
  await h.run(planned);
  const [doc] = h.docs.list();
  const p = doc.proposals[0];
  assert.equal(p.kind, "plan");
  const edit = h.docs.change("preview", {
    ...task(doc.id, doc.revision),
    proposal: p.id,
    body: "手改方案。",
  });
  changeMemory(h.journal, { ...task(doc.id, edit.revision), kind: "correction", text: "核对这次的口径。" });
  await h.run(planned);
  const [review] = h.docs.list();
  assert.equal(review.proposals[0].replacement, p.body);
  assert.match(review.proposals[0].risk, /依据涉及本人设置的披露规则.*涉及内部数据/);
  const fresh = h.docs.change("preview", prepare(review));
  const [active] = h.docs.list();
  assert.equal(active.proposals[0].state, "preview");
  assert.equal(active.proposals[0].risk, review.proposals[0].risk);
  assert.equal(active.proposals[0].body, p.body);
  const delivery = new DeliveryJournal(h.journal);
  assert.throws(() =>
    delivery.handle({ op: "review", item: { id: active.id, revision: fresh.revision, proposal: p.id } })
  );
});

test("File patches remain read-only under both edit and reprepare commands", async (t) => {
  const h = setUp(t);
  h.set(workspace, original(samples.guide, "说明书.md"), original(samples.pilot, "要求.md"));
  await h.run();
  const [doc] = h.docs.list();
  assert.equal(doc.proposals[0].kind, "patch");
  assert.throws(() => h.docs.change("preview", prepare(doc)));
  assert.throws(() =>
    h.docs.change("preview", { ...task(doc.id, doc.revision), proposal: doc.proposals[0].id, body: "替代" })
  );
  assert.deepEqual(h.docs.list()[0], doc);
});

test("Unrelated refreshes preserve a rechecked alternative, but an incomplete read of its own source hides it", async (t) => {
  const h = await held(t, true);
  await h.run();
  const originalDoc = h.docs.list()[0];
  const view = () => h.docs.list().find((d) => d.id === originalDoc.id)!;
  const prepared = originalDoc.proposals[0].replacement;
  assert.ok(prepared);
  h.advance(60000);
  h.set(capture, original(samples.sales, "other"));
  const focus = (id: string) =>
    h.journal.start(fixtureModel, h.db.auth.revision, undefined, { focus: [id], trigger: "retry" });
  const result = await new Pipeline(
    h.journal,
    focus(capture.source),
    h.service,
    new AbortController().signal
  ).execute();
  assert.equal(result.status, "completed");
  const refreshed = view();
  assert.equal(refreshed.revision, originalDoc.revision);
  assert.equal(refreshed.proposals[0].replacement, prepared);
  h.advance(60000);
  const reading = focus(sent.source);
  assert.equal(view().proposals[0].replacement, undefined);
  assert.throws(() => h.docs.change("preview", prepare(refreshed)));
  await new Pipeline(h.journal, reading, h.service, new AbortController().signal).execute();
  const checked = view();
  assert.equal(checked.proposals[0].replacement, prepared);
  const accepted = h.docs.change("preview", prepare(checked));
  assert.equal(accepted.revision, checked.revision + 1);
  assert.equal(view().proposals[0].body, prepared);
});

test("Tray projections carry a document disclosure warning even for an otherwise plain proposal", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const [doc] = h.docs.list();
  doc.risk = "仅供内部讨论";
  doc.proposals[0].risk = "";
  assert.deepEqual(listTasks(h.journal, [doc])[0].reasoningView.risks, [doc.risk]);
});
