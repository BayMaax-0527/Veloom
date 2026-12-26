import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { buildBrief, claimNotice } from "../../packages/context-loom/src/core/Brief.js";
import { hash, iso } from "../../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase, databasePath } from "../../packages/context-loom/src/core/Database.js";
import { Journal } from "../../packages/context-loom/src/core/Journal.js";
import { moveToSystemTrash } from "../../packages/shared/src/SafeTrash.js";
import { setUp } from "../fixtures/CoreHarness.js";
import { samples, workspace } from "../fixtures/CoreSamples.js";
import { labels } from "../fixtures/HistoryAnswers.js";
import { reviewDigest, syntheticHistory } from "../fixtures/HistorySamples.js";
import { groups, type Group } from "./HistoryInput.js";
import { offlineModel, type ModelSource } from "./HistoryModels.js";
import { observeNotice } from "./HistoryNotices.js";
import { equalPrefix, reviewHistory } from "./HistoryReview.js";
import { replayGroup, type ReplayOptions } from "./HistoryRunner.js";
import { readHistory, type Receipt } from "./HistoryStore.js";

function sample(t: TestContext) {
  const input = syntheticHistory(reviewDigest);
  const roots = new Set<string>();
  t.after(async () => {
    for (const root of roots) await moveToSystemTrash(root);
  });
  const run = async (options: ReplayOptions = {}, group: Group = "ordinary", source?: ModelSource) => {
    const result = await replayGroup(input, source ?? offlineModel(input.plan, group), options);
    roots.add(result.root);
    return result;
  };
  return { input, run };
}

test("F all three 30-day groups reserve real merged batches, never deliver, and replay identical claims only once", async (t) => {
  const { input, run } = sample(t);
  const receipts: Receipt[] = [];
  for (const group of groups) receipts.push(await run({ brief: buildBrief }, group));
  const result = reviewHistory(input.plan, receipts, () => labels);
  assert.equal(result.independentChecks, true);
  assert.equal(result.formalRelease, false);
  for (const r of result.results) {
    assert.deepEqual(
      r.days.filter((d) => d.brief?.notify).map((d) => d.day),
      [1, 16]
    );
    assert.equal(r.notifications.mode, "enabled");
    assert.equal(r.notifications.batches, 2);
    assert.equal(r.notifications.claimed, 3);
    assert.equal(r.notifications.repeatClaims, 0);
    assert.equal(r.notifications.duplicateItems, 0);
    assert.deepEqual(r.notifications.quiet, { numerator: 17, denominator: 17, value: 1 });
    assert.deepEqual(r.notifications.noChanges, { numerator: 18, denominator: 18, value: 1 });
    assert.equal(r.sideEffects.desktopDeliveries, 0);
    assert.deepEqual(
      r.days.filter((d) => d.notice.claimed).map((d) => [d.day, d.notice.claimed]),
      [
        [1, 2],
        [16, 1],
      ]
    );
    assert.ok(r.days.every((d) => d.notice.repeatClaims === 0 && !d.notice.notifyAfter));
    for (const d of r.days.filter((d) => d.changes === 0 || [7, 20, 25, 26].includes(d.day))) {
      assert.ok(!d.notice.notify && !d.notice.claimed);
    }
  }
});

test("F disabled controls cannot certify quietness, mix settings on resume or impersonate an enabled prefix", async (t) => {
  const { input, run } = sample(t);
  const paused = await run({ stopAfter: 1 });
  await assert.rejects(run({ resume: paused.root, notifications: "disabled" }), /通知/);
  const resumed = await run({ resume: paused.root });
  const complete = await run();
  assert.equal(equalPrefix(resumed, input.plan, complete, input.plan, 30), true);
  const disabled = await run({ notifications: "disabled" });
  assert.equal(equalPrefix(disabled, input.plan, complete, input.plan, 30), false);
  const report = reviewHistory(input.plan, [disabled], () => labels);
  assert.equal(report.ordinary, "unverified");
  const [r] = report.results;
  assert.equal(r.notifications.mode, "disabled");
  assert.equal(r.notifications.batches, 0);
  assert.equal(r.notifications.claimed, 0);
  assert.equal(r.days[0].notice.candidates.length, 2);
  assert.ok(r.days.every((d) => !d.notice.notify && !d.notice.repeatClaims));
  assert.deepEqual(r.recall, { numerator: 3, denominator: 3, value: 1 });
  assert.equal(r.sideEffects.desktopDeliveries, 0);
});

test("F a modified reminder inbox invalidates an otherwise valid pause before more source reads", async (t) => {
  const { input, run } = sample(t);
  const paused = await run({ stopAfter: 1 });
  const db = new DatabaseSync(databasePath(paused.root));
  try {
    assert.equal(
      db.prepare("UPDATE meta SET value=? WHERE id='brief:v1'").run('{"index":{},"alerts":[]}').changes,
      1
    );
  } finally {
    db.close();
  }
  input.readSlice = () => assert.fail("the altered day cannot be replayed");
  await assert.rejects(run({ resume: paused.root }), /通知/);
  assert.throws(() => readHistory(paused, input.plan, () => {}), /通知/);
});

test("F full withdrawal produces no reads, proposals, eligibility or reminder claims", async (t) => {
  const { input, run } = sample(t);
  for (const s of input.slices[1].sources) s.state = "revoked";
  input.plan.days[1].digest = hash(input.slices[1]);
  const result = await run({ stopAfter: 2 });
  assert.equal(result.done, 2);
  readHistory(result, input.plan, (d, docs) => {
    if (d.day !== 2) return;
    assert.equal(d.status, "suspended");
    assert.equal(docs.length + d.active.length + d.calls.length, 0);
    assert.equal(d.notice.allowed, false);
    assert.equal(d.notice.candidates.length + d.notice.claimed + d.notice.repeatClaims, 0);
    assert.equal(d.notice.notify, false);
  });
});

test("F a short complete archive can pass every scored label without proving a month of quiet operation", async (t) => {
  const { input, run } = sample(t);
  const shorter = structuredClone(labels);
  shorter.items.forEach((i) => {
    i.through = Math.min(i.through, 20);
  });
  shorter.quiet = shorter.quiet.filter((n) => n <= 20);
  input.plan.reviewHash = hash(shorter);
  input.plan.days = input.plan.days.slice(0, 20);
  const receipt = await run();
  const report = reviewHistory(input.plan, [receipt], () => shorter);
  assert.equal(receipt.outcome, "complete");
  assert.equal(report.results[0].recall.value, 1);
  assert.equal(report.results[0].precision.value, 1);
  assert.equal(report.ordinary, "unverified");
});

test("F an unfinished action window cannot earn early precision credit or count future quiet days", async (t) => {
  const { input, run } = sample(t);
  const wider = structuredClone(labels);
  wider.items[0].through = 2;
  input.plan.reviewHash = hash(wider);
  input.plan.days[1].digest = hash("blocked after one day");
  const receipt = await run();
  assert.equal(receipt.outcome, "blocked");
  assert.equal(receipt.done, 1);
  const [r] = reviewHistory(input.plan, [receipt], () => wider).results;
  assert.equal(r.check, "failed");
  assert.deepEqual(r.recall, { numerator: 1, denominator: 1, value: 1 });
  assert.deepEqual(r.precision, { numerator: 1, denominator: 1, value: 1 });
  assert.equal(r.unscoredActions, 1);
  assert.equal(r.unscored, 4);
  assert.deepEqual(r.notifications.quiet, { numerator: 0, denominator: 0, value: null });
});

test("F intraday probes distinguish 3h and rolling 24h cutoffs exactly across a restart and stale scopes", async (t) => {
  const h = setUp(t);
  h.seed();
  const auth = h.db.auth;
  h.journal.configure(
    {
      ...auth,
      automaticEngine: auth.engine,
      selection: {
        ...auth.selection,
        automation: { cadence: "manual", events: false, independent: false, notifications: true },
      },
    },
    auth.revision
  );
  assert.equal((await h.run()).status, "completed");
  const d = h.docs.list().find((doc) => doc.proposals.some((p) => p.priority === "high"))!;
  assert.ok(d);
  const older = buildBrief(h.journal, [d], iso(h.journal.now()));
  const docs = [d, { ...d, id: "second" }];
  assert.equal(claimNotice(h.journal, docs, older.readId), 0);
  const first = observeNotice(h.journal, docs);
  assert.deepEqual([first.claimed, first.repeatClaims], [2, 0]);
  const hour = 3600000;
  h.advance(3 * hour - 1);
  docs.push({ ...d, id: "third" });
  const blocked = observeNotice(h.journal, docs);
  assert.equal(blocked.candidates.length, 1);
  assert.equal(blocked.claimed, 0);
  assert.equal(blocked.stateHash, first.stateHash);
  h.advance(1);
  const second = observeNotice(h.journal, docs);
  assert.deepEqual([second.claimed, second.repeatClaims], [1, 0]);
  h.db.close();
  const db = new CoreDatabase(h.root);
  try {
    const journal = new Journal(db, h.journal.now);
    docs.push({ ...d, id: "fourth" });
    h.advance(21 * hour - 1);
    const capped = observeNotice(journal, docs);
    assert.equal(capped.candidates.length, 1);
    assert.equal(capped.claimed, 0);
    assert.equal(capped.stateHash, second.stateHash);
    h.advance(1);
    const open = buildBrief(journal, docs, iso(journal.now()));
    assert.equal(open.notify, true);
    const toggle = (notifications: boolean) => {
      const base = db.auth;
      journal.configure(
        {
          ...base,
          selection: {
            ...base.selection,
            automation: {
              ...base.selection.automation!,
              notifications,
            },
          },
        },
        base.revision
      );
    };
    toggle(false);
    assert.equal(observeNotice(journal, docs).claimed, 0);
    toggle(true);
    assert.equal(claimNotice(journal, docs, open.readId), 0, "a changed scope invalidates the old version");
    const third = observeNotice(journal, docs);
    assert.deepEqual([third.claimed, third.repeatClaims], [1, 0]);
    docs.push({ ...d, id: "fifth" });
    h.advance(3 * hour);
    const beforeWithdrawal = buildBrief(journal, docs, iso(journal.now()));
    assert.equal(beforeWithdrawal.notify, true);
    journal.configure({ ...db.auth, bindings: [] }, db.auth.revision);
    assert.equal(claimNotice(journal, docs, beforeWithdrawal.readId), 0);
    assert.equal(observeNotice(journal, docs).candidates.length, 0);
  } finally {
    db.close();
  }
});

test("F a late seal failure rolls the inbox back with the day. A false projection cannot certify a successful run", async (t) => {
  const { input, run } = sample(t);
  const collision = await run({
    brief(journal, docs, at) {
      // Fault injection in the temporary database only. The day insert after the claim must fail.
      journal.db.set("history.v1.1", {});
      return buildBrief(journal, docs, at);
    },
  });
  assert.equal(collision.done, 0);
  assert.equal(collision.reason, "integrity");
  readHistory(collision, input.plan, () => assert.fail("no sealed day"));
  const db = new DatabaseSync(databasePath(collision.root), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE id='brief:v1'").get(), undefined);
  } finally {
    db.close();
  }
  const misleading = await run({ brief: () => ({ items: [], notify: false }) });
  const [r] = reviewHistory(input.plan, [misleading], () => labels).results;
  assert.equal(r.check, "failed");
  assert.deepEqual(r.failures.notifications, [1, 16]);
  assert.equal(r.notifications.claimed, 3);
});

test("F an enabled control with no high-priority scenario cannot prove reminder deduplication", async (t) => {
  const { input, run } = sample(t);
  const source = offlineModel(input.plan, "ordinary");
  const receipt = await run({}, "ordinary", {
    ...source,
    async infer(day, i, route, req, signal) {
      const response = await source.infer(day, i, route, req, signal);
      if (req.stage !== "S2") return response;
      const answer = JSON.parse(response.text);
      for (const matter of answer.matters ?? []) {
        for (const proposal of matter.proposals ?? []) proposal.priority = "normal";
      }
      return { ...response, text: JSON.stringify(answer) };
    },
  });
  const [r] = reviewHistory(input.plan, [receipt], () => labels).results;
  assert.equal(r.recall.value, 1);
  assert.equal(r.precision.value, 1);
  assert.equal(r.notifications.batches, 0);
  assert.equal(r.check, "unverified");
  assert.ok(r.unverified.includes("no-notice-batch"));
});

test("F a reminder about a silent matter cannot hide behind citations to a different source", async (t) => {
  const { input, run } = sample(t);
  const additional = structuredClone(labels);
  additional.items.push({
    id: "same-matter",
    from: 1,
    through: 1,
    source: workspace.source,
    object: "minutes",
    version: hash(samples.meeting),
    expected: "silent",
    contains: ["候补"],
  });
  input.plan.reviewHash = hash(additional);
  const source = offlineModel(input.plan, "ordinary");
  const receipt = await run({}, "ordinary", {
    ...source,
    async infer(day, i, route, req, signal) {
      const response = await source.infer(day, i, route, req, signal);
      if (req.stage !== "S3" || day !== 1) return response;
      const { facts } = JSON.parse(req.input);
      const answer = JSON.parse(response.text);
      for (const a of answer.actions)
        a.refs = a.refs.filter((n: number) => facts[n - 1].quote !== samples.meeting);
      return { ...response, text: JSON.stringify(answer) };
    },
  });
  const [r] = reviewHistory(input.plan, [receipt], () => additional).results;
  assert.equal(r.recall.value, 1);
  assert.equal(r.precision.value, 1);
  assert.deepEqual(r.silence, { numerator: 1, denominator: 2, value: 0.5 });
  assert.equal(r.check, "failed");
});

test("F an explicitly empty archive path or group never falls back to a successful synthetic replay", () => {
  const script = fileURLToPath(new URL("./HistoryReplay.ts", import.meta.url));
  for (const args of [
    ["--archive", "", "--recordings", "", "--review", ""],
    ["--group", ""],
  ]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", script, ...args], {
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /没有签发放行/);
  }
});
