import assert from "node:assert/strict";
import test from "node:test";
import type { Services } from "../packages/context-loom/src/core/Contracts.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { fixtureModel, replay } from "./fixtures/CoreReplay.js";
import { mailbox, sent, original, samples, workspace } from "./fixtures/CoreSamples.js";

test("T7 one malformed S1 result leaves only that block pending, independently of later stages", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original(samples.role, "a"), original(samples.roster, "b"));
  const sizes: number[] = [];
  const bad: Services = {
    ...h.service,
    async infer(req, signal) {
      if (req.stage !== "S1") return h.service.infer(req, signal);
      const { results } = replay(req) as { results: { block: number; claims: unknown[] }[] };
      sizes.push(results.length);
      results.at(-1)!.claims = [{ missing: "wrong schema" }];
      return { reported: fixtureModel, text: JSON.stringify({ results }) };
    },
  };
  assert.equal((await h.run(bad)).status, "partial");
  assert.deepEqual(sizes, [2, 1]);
  assert.equal(h.docs.list().length, 1);
  assert.equal(h.journal.coverage()[0].processed, 1);
  assert.equal((await h.run()).status, "completed");
  assert.equal(h.docs.list().length, 2);
  assert.equal((await h.run()).calls.length, 0);
});

test("T7 successive invalid hot blocks do not starve a valid older file under the S1 budget", async (t) => {
  const h = setUp(t, [workspace]);
  const bad = Array.from({ length: 24 }, (_, i) => original("x".repeat(2800), "bad" + i));
  h.set(workspace, ...bad, original(samples.roster, "ok", { when: "2026-11-24T04:00:00.000Z" }));
  const broken: Services = {
    ...h.service,
    async infer(req, signal) {
      if (req.stage !== "S1") return h.service.infer(req, signal);
      const answer = replay(req) as { results: { claims: unknown[] }[] };
      for (const item of answer.results) if (!item.claims.length) item.claims = [{}];
      return { reported: fixtureModel, text: JSON.stringify(answer) };
    },
  };
  const first = await h.run(broken);
  assert.equal(first.status, "partial");
  assert.equal(first.calls.length, 20);
  assert.equal(h.docs.list().length, 0);
  const second = await h.run(broken);
  assert.equal(second.status, "partial");
  assert.ok(second.calls.length <= 40);
  assert.equal(h.docs.list()[0].topic, "人才盘点");
  assert.equal(h.journal.coverage()[0].processed, 1);
  assert.equal((await h.run()).status, "completed");
  assert.equal(h.journal.coverage()[0].processed, 25);
  assert.equal((await h.run()).calls.length, 0);
});

for (const failAt of ["S2", "S3"]) {
  test(
    "T7 repeated " + failAt + " errors do not starve subsequent matters or exceed the budget",
    async (t) => {
      const h = setUp(t, [workspace]);
      const bad = Array.from({ length: 24 }, (_, i) =>
        original("运营组 2026年四季度 项目" + i + "。已开工。", "bad" + i)
      );
      h.set(workspace, ...bad, original(samples.roster, "ok", { when: "2026-12-01T01:00:00.000Z" }));
      const broken: Services = {
        ...h.service,
        async infer(req, signal) {
          if (req.stage === failAt && JSON.parse(req.input).topic.startsWith("项目")) {
            return { reported: fixtureModel, text: "{}" };
          }
          return h.service.infer(req, signal);
        },
      };
      for (let i = 0; i < 4 && !h.docs.list().some((d) => d.topic === "人才盘点"); i++) {
        const attempt = await h.run(broken);
        assert.equal(attempt.status, "partial");
        assert.ok(attempt.calls.length <= 40);
      }
      const usable = h.docs.list().find((d) => d.topic === "人才盘点");
      assert.ok(usable?.conclusion);
      assert.ok(!usable.pendingStage);
      for (let i = 0; i < 4; i++) if ((await h.run()).status === "completed") break;
      assert.equal(h.docs.list().length, 25);
      assert.ok(h.docs.list().every((d) => d.status === "current" && !d.pendingStage));
      assert.equal(h.db.sql.prepare("SELECT count(*) n FROM work WHERE stage='retry'").get()!.n, 0);
      assert.equal((await h.run()).calls.length, 0);
    }
  );
}
test("T7 one long email per update cannot use the entire staging budget ahead of other sources", async (t) => {
  const h = setUp(t, [mailbox, sent, workspace]);
  h.set(workspace, original(samples.role, "one"));
  h.set(sent, original("已另行回复", "sent"));
  const feeds = [original("x".repeat(112000), "long")];
  for (let i = 0; i < 2; i++) {
    h.set(mailbox, ...feeds);
    const result = await h.run();
    assert.ok(result.calls.length <= 40);
    assert.ok(result.calls.filter((c) => c.stage === "S1").length <= 20);
    feeds.push(original("y".repeat(112000), "next"));
  }
  const coverage = h.journal.coverage();
  for (const b of [sent, workspace]) assert.equal(coverage.find((c) => c.source === b.source)?.processed, 1);
  assert.equal(h.docs.list()[0].topic, "北辰试点");
});
