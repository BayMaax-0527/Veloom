import { strict as assert } from "node:assert";
import test from "node:test";
import { setUp } from "./fixtures/CoreHarness.js";
import { capture, mailbox, original, owner, samples, sent, workspace } from "./fixtures/CoreSamples.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { hash } from "../packages/context-loom/src/core/Contracts.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";

type Harness = ReturnType<typeof setUp>;
function select(h: Harness, second = "b", primary = "model") {
  const { revision, bindings } = h.db.auth;
  const models = {
    primary: hash(primary),
    readers: Object.fromEntries(
      bindings.map((b) => [b.source, hash(b.source === capture.source ? second : "a")])
    ),
  };
  return h.journal.configure(
    { revision, selection: owner, bindings, engine: hash(models), models },
    revision
  );
}
async function focusProject(h: Harness) {
  const grant = h.journal.start(fixtureModel, h.db.auth.revision, undefined, {
    trigger: "event",
    focus: [workspace.source],
  });
  return new Pipeline(h.journal, grant, h.service, new AbortController().signal).execute();
}

test("An unrelated file in a participating project does not suppress a prior mail decision or advance sent coverage", async (t) => {
  const h = setUp(t, [mailbox, sent, workspace]);
  h.seed();
  await h.run();
  const previous = h.docs.list()[0];
  assert.equal(previous.proposals[0].kind, "decision");
  const at = h.journal.coverage().find((c) => c.source === sent.source)!.until;
  h.advance(15 * 60 * 1000);
  h.set(workspace, ...h.sources.get(workspace.source)!, original("测试，无关通知。", "other"));
  const run = await focusProject(h);
  assert.equal(run.status, "completed");
  assert.deepEqual(
    run.sources?.map((s) => s.source),
    [workspace.source]
  );
  assert.deepEqual(
    run.calls.map((c) => c.stage),
    ["S1"]
  );
  assert.deepEqual(h.docs.list()[0], previous);
  const proof = h.journal.coverage().find((c) => c.source === sent.source)!;
  assert.equal(proof.retained, true);
  assert.equal(proof.until, at);
  h.advance(60_000);
  h.set(workspace, ...h.sources.get(workspace.source)!, original(samples.other, "meeting"));
  const changed = await focusProject(h);
  assert.ok(changed.calls.some((c) => c.stage === "S3"));
  assert.equal(h.docs.list()[0].proposals.length, 0, "new reasoning must not assume no mail reply");
  assert.match(h.docs.list()[0].conclusion, /核实/);
  await h.run();
  assert.equal(h.docs.list()[0].proposals[0].kind, "decision");
});

test("Changing one reader keeps independent extraction, matter version and conclusions available", async (t) => {
  const h = setUp(t, [workspace, capture]);
  select(h);
  h.set(workspace, original(samples.sales, "sales"));
  h.set(capture, original(samples.role, "role"));
  await h.run();
  const previous = h.docs.list().find((d) => d.topic === "营收复核")!;
  assert.equal(h.docs.list().length, 2);
  select(h, "changed");
  assert.deepEqual(
    h.docs.list().find((d) => d.id === previous.id),
    previous
  );
  assert.equal(h.docs.list().find((d) => d.id !== previous.id)?.status, "pending");
  const run = await h.run();
  assert.equal(run.status, "completed");
  assert.deepEqual(
    run.calls.filter((c) => c.stage === "S1").map((c) => c.source),
    [capture.source]
  );
  assert.equal(run.calls.filter((c) => c.stage === "S2").length, 1);
  assert.deepEqual(
    h.docs.list().find((d) => d.id === previous.id),
    previous
  );
  assert.equal((await h.run()).calls.length, 0);
  select(h, "changed", "reasoning2");
  const updated = await h.run();
  assert.equal(updated.calls.filter((c) => c.stage === "S1").length, 0);
  assert.equal(updated.calls.filter((c) => c.stage === "S2").length, 2);
});

test("A verified mirror is extracted once per approved reader and remains one piece of evidence", async (t) => {
  for (const incoming of [true, false]) {
    const h = setUp(t, [workspace, capture]);
    select(h);
    const shared = original(samples.sales, "shared");
    h.set(workspace, shared);
    if (!incoming) await h.run();
    h.set(capture, { ...shared, object: "copy", locator: "copy" });
    const result = await h.run();
    assert.equal(result.status, "completed", result.issues.join());
    assert.deepEqual(
      result.calls
        .filter((c) => c.stage === "S1")
        .map((c) => c.source)
        .sort(),
      incoming ? [workspace.source, capture.source].sort() : [capture.source]
    );
    const docs = h.docs.list();
    assert.equal(docs.length, 1);
    assert.ok(docs[0].evidence.length);
    assert.ok(docs[0].evidence.every((e) => e.positions.length === 2));
    assert.equal((await h.run()).calls.length, 0);
  }
  const h = setUp(t, [workspace, capture]);
  select(h, "a");
  const same = original(samples.sales, "same");
  h.set(workspace, same);
  h.set(capture, { ...same, object: "copy", locator: "copy" });
  const result = await h.run();
  assert.equal(result.calls.filter((c) => c.stage === "S1").length, 1);
  assert.ok(h.journal.coverage().every((c) => c.processed === c.blocks && c.blocks > 0));
});
