import { strict as assert } from "node:assert";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { setUp } from "./fixtures/CoreHarness.js";
import { capture, mailbox, original, owner, samples, sent, workspace } from "./fixtures/CoreSamples.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { pairedTargets } from "../packages/context-loom/src/core/ReadPlan.js";
import type { Services } from "../packages/context-loom/src/core/Contracts.js";

test("C independent sources overlap, common credentials serialize and global reasoning waits for sealed extraction", async (t) => {
  const h = setUp(t, [workspace, mailbox, sent, capture]);
  h.seed();
  h.set(capture, original(samples.other, "quick"));
  const readers = Object.fromEntries(
    [workspace, mailbox, capture].map((b, i) => [
      b.source,
      { provider: "api:fixture-" + i, model: "unit-" + i },
    ])
  );
  const grant = h.journal.start(fixtureModel, h.db.auth.revision, undefined, { readers });
  let reading = 0,
    readingMax = 0,
    extracting = 0,
    extractionMax = 0,
    finished = 0;
  let family = 0;
  const stages: string[] = [];
  const service: Services = {
    ...h.service,
    async *read(binding, o) {
      const paired = binding.category === "mail" || binding.category === "sent";
      if (paired) assert.equal(++family, 1);
      readingMax = Math.max(++reading, readingMax);
      try {
        await wait(15);
        yield* h.service.read(binding, o);
      } finally {
        reading--;
        if (paired) family--;
      }
    },
    async infer(req, signal) {
      stages.push(req.stage);
      assert.equal(reading, 0);
      if (req.stage === "S1") {
        extractionMax = Math.max(extractionMax, ++extracting);
        try {
          await wait(15);
          return { ...(await h.service.infer(req, signal)), reported: readers[req.source!].model };
        } finally {
          extracting--;
          finished++;
        }
      }
      assert.equal(finished, 3);
      return h.service.infer(req, signal);
    },
  };
  const run = await new Pipeline(h.journal, grant, service, new AbortController().signal).execute();
  assert.equal(run.status, "completed", run.issues.join());
  assert.equal(readingMax, 3);
  assert.equal(extractionMax, 3);
  assert.deepEqual(stages.slice(0, 3), ["S1", "S1", "S1"]);
  assert.ok(stages.includes("S2"));
  assert.equal(run.sources?.length, 4);
  assert.ok(run.sources!.every((s) => s.finishedAt && s.startedAt && s.status === "complete"));
  assert.ok(run.calls.every((c) => c.model === c.reported));
  assert.equal(h.docs.list().length, 1);
});

test("C targeted updates do not fetch unrelated sources or certify retained coverage, paused sources do not run", async (t) => {
  const h = setUp(t, [workspace, mailbox, sent, capture]);
  h.seed();
  await h.run();
  const previous = h.docs.list().find((d) => d.topic === "人才盘点")!;
  const coverage = h.journal.coverage().find((c) => c.source === workspace.source)!;
  h.set(capture, original(samples.sales, "quick"));
  h.advance(3600000);
  const inputs: string[] = [];
  const service: Services = {
    ...h.service,
    async *read(b, opts) {
      inputs.push(b.source);
      yield* h.service.read(b, opts);
    },
  };
  const grant = h.journal.start(fixtureModel, h.db.auth.revision, undefined, {
    trigger: "capture",
    focus: [capture.source],
  });
  const result = await new Pipeline(h.journal, grant, service, new AbortController().signal).execute();
  assert.equal(result.status, "completed", result.issues.join());
  assert.deepEqual(inputs, [capture.source]);
  const retained = h.journal.coverage().find((c) => c.source === workspace.source)!;
  assert.equal(retained.until, coverage.until);
  assert.equal(retained.retained, true);
  assert.deepEqual(
    h.docs.list().find((d) => d.id === previous.id),
    previous
  );
  assert.ok(h.docs.list().some((d) => d.topic === "营收复核"));
  const { bindings, revision } = h.db.auth;
  h.journal.configure({ ...h.db.auth, selection: { ...owner, paused: [capture.source] } }, revision);
  assert.throws(
    () => h.journal.start(fixtureModel, h.db.auth.revision, undefined, { focus: [capture.source] }),
    /暂停/
  );
  assert.deepEqual(pairedTargets(bindings, [mailbox.source]), [mailbox.source, sent.source]);
  inputs.length = 0;
  await h.run(service);
  assert.ok(!inputs.includes(capture.source));
  assert.equal(h.journal.coverage().find((c) => c.source === capture.source)?.status, "disabled");
});

test("C a failed extraction lane never silently falls back to the primary model", async (t) => {
  const h = setUp(t, [workspace, capture]);
  h.set(workspace, original(samples.sales, "other"));
  h.set(capture, original(samples.role, "note"));
  const grant = h.journal.start(fixtureModel, h.db.auth.revision, undefined, {
    readers: { [capture.source]: { provider: "api:second", model: "explicit" } },
  });
  const result = await new Pipeline(h.journal, grant, h.service, new AbortController().signal).execute();
  assert.equal(result.status, "partial");
  assert.ok(result.issues.some((s) => s.includes("无法核实响应模型")));
  assert.equal(result.calls.filter((c) => c.source === capture.source).length, 1);
  assert.ok(h.docs.list().some((d) => d.topic === "营收复核"));
  assert.ok(!h.docs.list().some((d) => d.topic === "北辰试点"));
});
