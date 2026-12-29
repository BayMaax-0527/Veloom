import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { hash, type Request } from "../../packages/context-loom/src/core/Contracts.js";
import { databasePath } from "../../packages/context-loom/src/core/Database.js";
import type { CoreDocument } from "../../packages/shared/src/LoomCoreTypes.js";
import { moveToSystemTrash } from "../../packages/shared/src/SafeTrash.js";
import { labels } from "../fixtures/HistoryAnswers.js";
import { reviewDigest, syntheticHistory, time } from "../fixtures/HistorySamples.js";
import { samples, workspace } from "../fixtures/CoreSamples.js";
import { groups, HistoryClock, parsePlan, type Archive, type Group } from "./HistoryInput.js";
import { offlineModel, selectModel, type ModelSource } from "./HistoryModels.js";
import { equalPrefix, reviewHistory, timing } from "./HistoryReview.js";
import { replayGroup, type ReplayOptions } from "./HistoryRunner.js";
import { readHistory, type Receipt, type SealedDay } from "./HistoryStore.js";

const corpus = (alternate = false) => syntheticHistory(reviewDigest, alternate);
const offline = (input: Archive, group: Group = "ordinary") => offlineModel(input.plan, group);
function runner(t: TestContext) {
  const roots = new Set<string>();
  t.after(async () => {
    for (const root of roots) await moveToSystemTrash(root);
  });
  return async (input: Archive, source: ModelSource = offline(input), options: ReplayOptions = {}) => {
    const run = await replayGroup(input, source, options);
    roots.add(run.root);
    return run;
  };
}
function inspect(run: Receipt, input: Archive) {
  const data: Array<{ day: SealedDay; docs: CoreDocument[] }> = [];
  readHistory(run, input.plan, (day, docs) => data.push({ day, docs }));
  return (n: number) => data[n - 1];
}
function reseal(input: ReturnType<typeof corpus>) {
  for (const [i, s] of input.slices.entries()) {
    input.plan.days[i].digest = hash(s);
  }
}

test("F 30 contiguous cuts use real SQLite, not pre-filled judgments. Later evidence never leaks into early calls", async (t) => {
  assert.equal(hash(labels), reviewDigest);
  const input = corpus(),
    model = offline(input);
  const seen: number[] = [];
  const requests: Array<{ day: number; req: Request }> = [];
  const result = await runner(t)(
    {
      ...input,
      readSlice(day) {
        seen.push(day);
        return input.readSlice(day);
      },
    },
    {
      ...model,
      async infer(day, i, route, request, signal) {
        requests.push({ day, req: request });
        return model.infer(day, i, route, request, signal);
      },
    }
  );
  assert.deepEqual(
    seen,
    Array.from({ length: 30 }, (_, i) => i + 1)
  );
  assert.equal(result.outcome, "complete");
  assert.equal(result.done, 30);
  assert.equal(readFileSync(databasePath(result.root)).subarray(0, 15).toString(), "SQLite format 3");
  const data = inspect(result, input);
  for (const { day, req } of requests) {
    assert.doesNotMatch(req.input, /already-answered|minimumRecall|minimumPrecision|reviewHash/);
    if (day < 3) assert.ok(!req.input.includes("改到下周一上午"));
    if (day < 4) assert.ok(!req.input.includes("南辰试点"));
    if (day < 5) assert.ok(!req.input.includes("李总"));
    if (day < 16) assert.ok(!req.input.includes(samples.approved));
    if (day < 20) assert.ok(!req.input.includes(samples.answer));
    for (const item of JSON.parse(req.input).blocks ?? []) {
      assert.ok(Date.parse(item.when) <= Date.parse(time(day)));
      if (item.content === samples.sales) assert.equal(item.depth, "overview");
      if (item.content === samples.ask) assert.equal(item.depth, "full");
    }
  }
  const doc = (day: number, topic: string) =>
    data(day).docs.find((d) => d.topic === topic && d.status === "current");
  assert.match(doc(1, "启动会")!.evidence[0].quote, /周五/);
  assert.match(doc(3, "启动会")!.evidence[0].quote, /下周一/);
  assert.equal(doc(3, "南辰试点"), undefined);
  assert.match(doc(4, "南辰试点")!.body, /张总/);
  assert.match(doc(5, "南辰试点")!.body, /李总/);
  assert.ok(doc(6, "营收复核")!.links.some((l) => l.relation === "correction"));
  assert.equal(doc(1, "北辰试点")!.proposals[0].kind, "patch");
  assert.equal(doc(7, "北辰试点")!.proposals.length, 0);
  assert.equal(doc(15, "人才盘点")!.proposals[0].kind, "decision");
  assert.equal(doc(16, "人才盘点")!.proposals[0].kind, "draft");
  assert.equal(doc(20, "人才盘点")!.proposals.length, 0);
  assert.equal(doc(30, "人才盘点")!.decisions.length, 0);
  assert.ok(doc(24, "设备清查"));
  assert.equal(doc(25, "设备清查"), undefined);
  assert.ok(doc(26, "设备清查")?.evidence.every((e) => e.locator === "note2"));
  assert.notEqual(
    data(22).day.visibleHash,
    data(21).day.visibleHash,
    "older evidence ages out without new events"
  );
  for (const n of labels.quiet) {
    const { day } = data(n);
    assert.equal(day.newlyRead, 0);
    assert.equal(day.reused, day.visible);
    assert.equal(day.calls.length, 0);
    assert.equal(day.status, "completed");
  }
  const report = reviewHistory(input.plan, [result], () => labels);
  assert.equal(report.formalRelease, false);
  assert.equal(report.independentChecks, false);
  assert.equal(report.ordinary, "satisfied");
  const [metrics] = report.results;
  assert.deepEqual(metrics.recall, { numerator: 3, denominator: 3, value: 1 });
  assert.equal(metrics.wait.numerator, 1);
  assert.equal(metrics.silence.numerator, 1);
  assert.equal(metrics.unknownUsageCalls, metrics.modelCalls);
  assert.equal(metrics.monetaryCost, null);
  assert.equal(metrics.humanSavings, null);
  assert.equal(metrics.coverage.numerator, 30);
  assert.equal(metrics.days[0].brief, null);
  assert.ok(!JSON.stringify(report).includes("人才盘点") && !JSON.stringify(report).includes("陈澈"));
  assert.throws(() => reviewHistory(input.plan, [result], () => ({ ...labels, minimumRecall: 0.1 })), /封存/);
});

test("F replacing only the result in the second half leaves the sealed first half bit-for-bit equivalent", async (t) => {
  const run = runner(t),
    left = corpus(),
    right = corpus(true);
  const a = await run(left),
    b = await run(right);
  assert.notEqual(a.root, b.root);
  assert.equal(equalPrefix(a, left.plan, b, right.plan, 15), true);
  assert.equal(equalPrefix(a, left.plan, b, right.plan, 16), false);
  const current = (run: Receipt, input: Archive) =>
    inspect(run, input)(16).docs.find((d) => d.topic === "人才盘点")?.proposals[0]?.kind;
  assert.equal(current(a, left), "draft");
  assert.equal(current(b, right), "decision");
});

test("F a paused group reopens the same independent database and cannot open labels, skip ahead, swap archives or repeat alerts", async (t) => {
  const run = runner(t),
    input = corpus();
  const first = await run(input, offline(input), { stopAfter: 15 });
  const before = inspect(first, input);
  assert.equal(first.outcome, "paused");
  assert.equal(first.done, 15);
  assert.throws(() => reviewHistory(input.plan, [first], () => assert.fail("never read labels")), /未封存/);
  let readAnswers = 0;
  assert.throws(() =>
    reviewHistory(input.plan, [{ ...first, outcome: "complete" }], () => {
      readAnswers++;
      return labels;
    })
  );
  assert.equal(readAnswers, 0);
  await assert.rejects(run(corpus(true), offline(input), { resume: first.root }), /跨组/);
  await assert.rejects(run(input, offline(input, "high"), { resume: first.root }), /跨组/);
  await assert.rejects(
    run(input, { ...offline(input), identity: "swapped" }, { resume: first.root }),
    /断点/
  );
  const source = offline(input),
    invoked: number[] = [];
  const next = await run(
    input,
    {
      ...source,
      async infer(day, i, route, req, signal) {
        invoked.push(day);
        return source.infer(day, i, route, req, signal);
      },
    },
    { resume: first.root }
  );
  assert.equal(next.root, first.root);
  assert.equal(next.outcome, "complete");
  assert.ok(invoked.length && invoked.every((n) => n > 15));
  const after = inspect(next, input);
  for (let n = 1; n <= 15; n++) assert.deepEqual(before(n), after(n));
  const full = await run(input);
  assert.equal(equalPrefix(next, input.plan, full, input.plan, 30), true);
  await assert.rejects(run(input, source, { resume: next.root }), /断点/);
  const db = new DatabaseSync(databasePath(next.root));
  try {
    db.prepare("UPDATE meta SET value=? WHERE id=?").run("{}", "history.v1." + after(1).day.docs[0]);
  } finally {
    db.close();
  }
  assert.throws(() => inspect(next, input), /变化/);
});

test("F fixed model parameters, missed actions, failed ordinary group and mixed capability cannot cancel one another", async (t) => {
  const run = runner(t),
    input = corpus();
  const receipts: Receipt[] = [];
  for (const group of groups) {
    const model = offline(input, group);
    const receipt = await run(input, {
      ...model,
      async infer(day, i, route, req, signal) {
        const expected =
          group === "ordinary" || (group === "mixed" && req.stage === "S1") ? "ordinary" : "high";
        assert.deepEqual(route, input.plan.models[expected]);
        assert.deepEqual(route, selectModel(input.plan, group, req.stage));
        const answer = await model.infer(day, i, route, req, signal);
        if (group === "ordinary" && req.stage === "S2") {
          const parsed = JSON.parse(answer.text) as {
            matters?: Array<Record<string, unknown>>;
          };
          answer.text = JSON.stringify({
            ...parsed,
            matters: (parsed.matters ?? []).map((m) => ({
              ...m,
              proposals: [],
              conclusion: "待核",
              unknowns: ["待核"],
            })),
          });
        }
        return answer;
      },
    });
    receipts.push(receipt);
    if (group === "mixed" && receipt.outcome === "unsupported") {
      assert.equal(receipt.reason, "mixed-unavailable");
      assert.equal(receipt.done, 0);
      t.diagnostic("当前内核无分阶段授权，混合组明确未验");
    } else assert.equal(receipt.outcome, "complete");
  }
  assert.equal(new Set(receipts.map((r) => r.root)).size, 3);
  const report = reviewHistory(input.plan, receipts, () => labels);
  assert.equal(report.ordinary, "failed");
  assert.equal(report.independentChecks, false);
  assert.equal(report.formalRelease, false);
  assert.equal(report.results[0].recall.numerator, 0);
  assert.equal(report.results[0].recall.denominator, 3);
  assert.equal(report.results[2].check, "satisfied");
  assert.equal(report.results[1].check, receipts[1].outcome === "unsupported" ? "unverified" : "satisfied");
  if (receipts[1].outcome === "unsupported") assert.equal(report.results[1].recall.denominator, 0);
  assert.throws(() => reviewHistory(input.plan, [receipts[0], receipts[0]], () => labels), /独立/);
  assert.throws(
    () => reviewHistory(input.plan, [{ ...receipts[2], group: "ordinary" }], () => labels),
    /跨组/
  );
});

test("F an unknown or borrowed model, stage retry and budget overrun never get silently promoted", async (t) => {
  const run = runner(t),
    input = corpus();
  for (const reported of ["", input.plan.models.high.model]) {
    const model = offline(input);
    const calls: string[] = [];
    const result = await run(input, {
      ...model,
      async infer(_day, _i, route) {
        calls.push(route.model);
        return { text: "{}", reported };
      },
    });
    assert.deepEqual(calls, [input.plan.models.ordinary.model]);
    assert.equal(result.reason, "model");
    assert.equal(result.outcome, "blocked");
    const audited = reviewHistory(input.plan, [result], () => labels);
    assert.equal(audited.ordinary, "failed");
    assert.equal(audited.results[0].modelCalls, 1, "an unsealed failed attempt still consumed a request");
    assert.equal(audited.results[0].unknownUsageCalls, 1);
    assert.equal(audited.results[0].recall.denominator, 0, "no completed window can be scored");
    await assert.rejects(run(input, model, { resume: result.root }), /断点/);
  }
  const normal = offline(input),
    retry: string[] = [];
  const result = await run(
    input,
    {
      ...normal,
      async infer(day, index, route, req, signal) {
        retry.push(route.model);
        const res = await normal.infer(day, index, route, req, signal);
        if (!index) res.text = "invalid";
        return res;
      },
    },
    { stopAfter: 1 }
  );
  const calls = inspect(result, input)(1).day.calls;
  assert.ok(calls.some((c) => c.retry === 1));
  assert.ok(retry.every((s) => s === input.plan.models.ordinary.model));
  input.plan.budget.calls = 1;
  let sent = 0;
  const blocked = await run(input, {
    ...normal,
    async infer(...args) {
      sent++;
      return normal.infer(...args);
    },
  });
  assert.equal(blocked.reason, "budget");
  assert.equal(sent, 1);
});

test("F tampering, omitted receipts, future events, reused versions and answer injection stop before another day", async (t) => {
  const run = runner(t);
  for (const change of ["hash", "future", "later-version", "overwritten", "extra", "missing"] as const) {
    const input = corpus(),
      days: number[] = [];
    const source = input.slices[0].sources[0],
      planned = input.slices[1].sources[0];
    const item = structuredClone(source.events[0]);
    if (item.op !== "put") assert.fail("expected put");
    item.at = time(change === "future" ? 3 : 2);
    if (change === "later-version") item.item.when = time(3);
    if (change === "overwritten") item.item.text += "another original with the same version";
    if (change === "extra") Object.assign(item, { answer: "future" });
    if (change === "missing") input.slices[1].sources.pop();
    planned.events.push(item);
    if (change !== "hash") reseal(input);
    const failure = await run({
      ...input,
      readSlice(day) {
        days.push(day);
        return input.readSlice(day);
      },
    });
    assert.equal(failure.outcome, "blocked", change);
    assert.equal(failure.reason, "integrity");
    assert.equal(failure.done, 1);
    assert.deepEqual(days, [1, 2]);
  }
  const input = corpus();
  input.plan.days[2].until = time(4);
  assert.throws(() => parsePlan(input.plan), /不连续/);
});

test("F a missed interval is explicit, restoration needs a fresh listing and a stale day cannot read new originals", async (t) => {
  const run = runner(t),
    input = corpus();
  input.plan.sources[2].coveredFrom = time(-28);
  input.slices[1].sources[0].state = "gap";
  reseal(input);
  const result = await run(input);
  assert.equal(result.done, 2);
  assert.equal(result.reason, "integrity");
  const data = inspect(result, input);
  assert.equal(data(1).day.status, "partial");
  assert.equal(data(1).day.inputGaps, 1);
  assert.equal(data(2).day.status, "partial");
  const clock = new HistoryClock(corpus());
  const first = clock.advance();
  clock.advance();
  await assert.rejects(async () => {
    for await (const _ of first.read(workspace, {
      cursor: "",
      until: first.until,
      known: [],
      signal: AbortSignal.timeout(500),
    })) {
      assert.fail("stale day must not read");
    }
  }, /授权/);
  assert.deepEqual(timing({ handledAt: time(1), deadlineAt: time(2) }, time(3)), {
    firstAlert: time(3),
    fromClueMs: null,
    leadMs: -172800000,
    remainingMs: -86400000,
  });
  assert.equal(timing({ handledAt: time(2) }).leadMs, null);
});
