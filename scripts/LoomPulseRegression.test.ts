import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import {
  backgroundAllowed,
  controlPulse,
  discardPulse,
  pulseCursor,
  pulsePriorities,
  resetPulse,
  settlePulse,
  type PulseCommand,
  type PulseHost,
} from "../packages/context-loom/src/core/Pulse.js";
import { eventDigest } from "../packages/context-loom/src/core/ReadPlan.js";
import type { ConnectorChangeSet } from "../packages/shared/src/ConnectorReadTypes.js";
import type { CoreProgress, RunTrigger, SourceRun } from "../packages/shared/src/LoomCoreTypes.js";
import {
  hash,
  iso,
  selectionSchema,
  type Authorization,
  type Binding,
} from "../packages/context-loom/src/core/Contracts.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { capture, owner, workspace, noon } from "./fixtures/CoreSamples.js";

const minute = 60000;
const ms = Date.parse(noon);
const signal = (object: string, at: number, version = "v1") => ({
  object,
  version,
  when: iso(ms + at * minute),
});
function applyAuth(db: CoreDatabase, next: Authorization, now: number): Authorization {
  const selection = selectionSchema.parse(next.selection);
  const bindings = [...next.bindings].sort((a, b) => a.source.localeCompare(b.source));
  return db.tx(() => {
    const old = db.auth;
    const candidate: Authorization = {
      selection,
      ...(next.models ? { models: next.models } : {}),
      engine: next.engine,
      revision: old.revision,
      bindings,
      ...(next.automaticEngine ? { automaticEngine: next.automaticEngine } : {}),
    };
    if (hash(old) === hash(candidate)) return old;
    db.set("auth", { ...candidate, revision: old.revision + 1 });
    resetPulse(db, now, old);
    return db.auth;
  });
}
function probe(
  host: PulseHost,
  changes: ConnectorChangeSet["changes"],
  status: ConnectorChangeSet["status"] = "complete",
  source = workspace.source
) {
  return controlPulse(host, {
    revision: host.db.auth.revision,
    op: "snapshot",
    source,
    set: { status, changes },
  });
}
function pulse(
  t: TestContext,
  cadence: "manual" | "daily" | "weekly" = "manual",
  bindings: Binding[] = [capture, workspace]
) {
  const h = setUp(t, bindings);
  const { db, pulseHost } = h;
  const setAuth = (next: Authorization) => applyAuth(db, next, h.now());
  const automatic = { events: true, notifications: true, independent: true, cadence };
  const auth = setAuth({
    ...db.auth,
    selection: { ...owner, automation: automatic },
    automaticEngine: db.auth.engine,
  });
  const run = (input: PulseCommand) => controlPulse(pulseHost, input);
  const { revision } = auth;
  const step = (op: "pause" | "resume" | "stop" | "view" | "defer") => run({ op, revision });
  const view = () => step("view");
  const note = (object: string, version = object) =>
    run({ revision, op: "note", object, version, reason: "capture", source: capture.source });
  const snap = (version: string, when = noon, id = "a") =>
    run({
      op: "snapshot",
      revision,
      source: workspace.source,
      set: { status: "complete", changes: [{ object: id, version, when }] },
    });
  const settle = (
    options: {
      trigger?: RunTrigger;
      focus?: string[];
      status?: CoreProgress["status"];
      sources?: SourceRun[];
      startedAt?: string;
      cursor?: number;
      processed?: ReadonlySet<string>;
    } = {}
  ): CoreProgress => {
    const current = h.now();
    const startedAt = options.startedAt ?? iso(current);
    const trigger = options.trigger ?? "manual";
    const cursor = options.cursor ?? pulseCursor(db);
    const sources: SourceRun[] =
      options.sources ??
      (options.focus ?? db.auth.bindings.map((b) => b.source)).map((source) => ({
        source,
        status: "complete",
        enqueuedAt: startedAt,
        pages: 1,
      }));
    const progress: CoreProgress = {
      runId: "pulse-run-" + current,
      startedAt,
      scopeRevision: db.auth.revision,
      trigger,
      stage: "S4",
      status: options.status ?? "completed",
      issues: [],
      calls: [],
      sources,
    };
    db.tx(() =>
      settlePulse(
        db,
        { trigger, focus: options.focus, pulseCursor: cursor },
        progress,
        current,
        options.processed
      )
    );
    return progress;
  };
  return { ...h, auth, view, step, note, runPulse: run, snap, revision, setAuth, settle };
}
test("manual is dormant, daily and weekly run at the next local 09:00 once even after waking late", (t) => {
  for (const cadence of ["manual", "daily", "weekly"] as const) {
    const h = pulse(t, cadence);
    assert.equal(h.view().status.waiting, 0);
    assert.equal(h.view().status.independent, true);
    if (cadence === "manual") {
      assert.equal(h.view().status.nextUpdate, undefined);
      continue;
    }
    const next = new Date(h.view().status.nextUpdate!);
    assert.equal(next.getHours(), 9);
    assert.equal(next.getMinutes(), 0);
    if (cadence === "weekly") assert.equal(next.getDay(), 1);
    h.advance(+next - ms - 1);
    assert.equal(h.view().batch, undefined);
    h.advance(10 * 86400000);
    assert.deepEqual(h.view().batch, { trigger: "periodic" });
    h.settle({ trigger: "periodic" });
    assert.equal(h.view().batch, undefined);
    assert.ok(Date.parse(h.view().status.nextUpdate!) > h.now());
  }
});
test("only an explicit engine grant enables the background service, stopping fences the previous queue", (t) => {
  const h = pulse(t);
  const { auth } = h;
  for (const changed of [
    { automaticEngine: undefined },
    { engine: "other" },
    { bindings: [] },
    { selection: { ...auth.selection, paused: [capture.source, workspace.source] } },
  ])
    assert.equal(backgroundAllowed({ ...auth, ...changed }), false);
  h.note("pending");
  assert.equal(h.step("stop").status.independent, false);
  assert.throws(h.view, /改变/);
  assert.throws(() => h.note("late"), /改变/);
  assert.equal(h.db.auth.selection.automation, undefined);
  assert.equal(h.db.auth.automaticEngine, undefined);
  assert.equal(controlPulse(h.pulseHost, { op: "view", revision: h.db.auth.revision }).status.waiting, 0);
});
test("capture bursts share a durable batch without pushing the ticket back indefinitely", (t) => {
  const h = pulse(t);
  for (let i = 0; i < 18; i++) {
    h.note("object:" + i);
    h.advance(10000);
  }
  assert.deepEqual(h.view().batch, { trigger: "capture", targets: [capture.source] });
  assert.equal(h.view().status.waiting, 1);
  const before = h.view();
  h.db.close();
  const reopened = new CoreDatabase(h.root);
  try {
    const reopenedHost: PulseHost = { db: reopened, now: h.now };
    assert.deepEqual(controlPulse(reopenedHost, { op: "view", revision: h.revision }), before);
    const raw = reopened.meta<object>("pulse:v1");
    assert.doesNotMatch(JSON.stringify(raw), /object:/);
  } finally {
    reopened.close();
  }
});
test("same-clock later arrivals survive commit and a consumed capture replay never opens a second batch", (t) => {
  const h = pulse(t);
  h.note("first");
  h.advance(20001);
  const startedAt = iso(h.now());
  const cursor = pulseCursor(h.db);
  h.note("second");
  const outcome = h.settle({ trigger: "capture", focus: [capture.source], startedAt, cursor });
  assert.equal(outcome.status, "completed");
  assert.equal(h.view().status.waiting, 1);
  h.advance(4 * minute);
  assert.equal(h.view().batch, undefined);
  h.advance(minute);
  assert.deepEqual(h.view().batch?.targets, [capture.source]);
  h.settle();
  assert.equal(h.view().status.waiting, 0);
  h.note("second");
  assert.equal(h.view().status.waiting, 0);
});
test("cancel consumes only the old signal. Sleep and deferral expire, user stop bars late writes", (t) => {
  const h = pulse(t);
  h.note("one");
  h.advance(21000);
  const cursor = pulseCursor(h.db);
  h.db.tx(() =>
    discardPulse(
      h.db,
      { revision: h.revision, trigger: "capture", focus: [capture.source], pulseCursor: cursor },
      h.now()
    )
  );
  assert.equal(h.view().status.waiting, 0);
  assert.equal(h.step("pause").status.running, false);
  h.advance(60 * minute);
  assert.equal(h.view().status.running, true);
  h.note("two");
  h.step("defer");
  h.advance(14 * minute);
  assert.equal(h.view().batch, undefined);
  h.advance(minute);
  assert.equal(h.view().batch?.trigger, "capture");
  h.step("pause");
  assert.equal(h.step("resume").status.running, true);
  h.step("stop");
  assert.throws(() => h.note("two"));
});
test("the first probe covers the opt-in gap, ignores existing rows and isolates failures per source", (t) => {
  const h = pulse(t);
  h.advance(3000);
  assert.equal(h.snap("v1", iso(ms + 1000)).status.waiting, 1);
  const next = pulse(t);
  next.advance(3000);
  assert.equal(next.snap("v1", noon).status.waiting, 0);
  assert.equal(next.snap("v1", noon).status.waiting, 0);
  next.advance(5 * minute);
  assert.deepEqual(next.view().poll, [workspace.source]);
  next.runPulse({ op: "failure", source: workspace.source, revision: next.revision });
  next.advance(9 * minute);
  assert.deepEqual(next.view().poll, []);
  next.note("unrelated");
  next.advance(21000);
  assert.equal(next.view().batch?.trigger, "capture");
  assert.throws(() => next.runPulse({ op: "failure", source: capture.source, revision: next.revision }));
  assert.throws(() =>
    next.runPulse({
      op: "note",
      source: workspace.source,
      revision: next.revision,
      reason: "chat",
      object: "a",
      version: "b",
    })
  );
});
test("equal timestamp revisions deduplicate despite replay order, partial lists are no proof of deletion", (t) => {
  const h = pulse(t);
  h.snap("first");
  h.advance(minute);
  assert.equal(h.snap("next").status.waiting, 1);
  h.advance(21000);
  h.settle();
  assert.equal(h.snap("first").status.waiting, 0);
  assert.equal(h.snap("next").status.waiting, 0);
  assert.equal(h.snap("old", iso(ms - 6000)).status.waiting, 0);
  assert.equal(
    h.runPulse({
      revision: h.revision,
      op: "snapshot",
      source: workspace.source,
      set: { status: "limited", changes: [] },
    }).status.waiting,
    0
  );
  assert.equal(
    h.runPulse({
      revision: h.revision,
      op: "snapshot",
      source: workspace.source,
      set: { status: "complete", changes: [] },
    }).status.waiting,
    1
  );
});
test("a different instance never inherits pending work, unrelated changes keep valid pending signals", (t) => {
  const h = pulse(t);
  h.note("one");
  const still = h.setAuth({ ...h.auth, selection: { ...h.auth.selection, role: "新职责" } });
  assert.equal(controlPulse(h.pulseHost, { op: "view", revision: still.revision }).status.waiting, 1);
  const replaced = h.setAuth({ ...still, bindings: [{ ...capture, fingerprint: "new" }] });
  assert.equal(controlPulse(h.pulseHost, { op: "view", revision: replaced.revision }).status.waiting, 0);
  assert.throws(() => h.note("late"), /改变/);
});
test("saving unrelated settings does not swallow a new object between two successful probes", (t) => {
  const h = pulse(t);
  h.advance(minute);
  assert.equal(probe(h.pulseHost, []).status.waiting, 0);
  h.advance(4 * minute);
  h.setAuth({ ...h.auth, selection: { ...h.auth.selection, role: "新职责" } });
  h.advance(minute);
  const added = signal("created-before-save", 3);
  assert.equal(probe(h.pulseHost, [added]).status.waiting, 1);
  assert.equal(h.settle().status, "completed");
  assert.equal(probe(h.pulseHost, [added]).status.waiting, 0);
});
test("an edit before first wake preserves opt-in but never replays an earlier or simultaneous baseline", (t) => {
  const h = pulse(t);
  h.advance(2 * minute);
  h.setAuth({ ...h.auth, selection: { ...h.auth.selection, rules: "新偏好" } });
  h.advance(3 * minute);
  probe(h.pulseHost, [], "limited");
  const added = signal("after-opt-in", 1);
  const plan = probe(h.pulseHost, [signal("before", -1), signal("simultaneous", 0), added]);
  assert.equal(plan.status.waiting, 1);
  assert.deepEqual(pulsePriorities(h.db, h.now()), {
    [workspace.source]: [eventDigest(workspace.source, added.object, added.version)],
  });
});
test("a limited listing cannot advance the last complete scan past a delayed object", (t) => {
  const h = pulse(t);
  h.advance(minute);
  assert.equal(probe(h.pulseHost, []).status.waiting, 0);
  h.advance(14 * minute);
  assert.equal(probe(h.pulseHost, [], "limited").status.waiting, 0);
  h.advance(30 * minute);
  assert.equal(probe(h.pulseHost, [signal("delayed", 4)]).status.waiting, 1);
});
test("an unusable row cannot prove deletion or close the discovery gap", (t) => {
  const h = pulse(t);
  const baseline = signal("retained", 0);
  h.advance(minute);
  probe(h.pulseHost, [baseline]);
  h.advance(14 * minute);
  const incomplete = probe(h.pulseHost, [{ ...baseline, version: "" }]);
  assert.equal(incomplete.status.waiting, 0);
  assert.match(incomplete.status.issue ?? "", /核实/);
  h.advance(30 * minute);
  assert.equal(probe(h.pulseHost, [baseline, signal("missed", 2)]).status.waiting, 1);
});
test("rotating large partial pages do not replay consumed objects and still admit a missed object", (t) => {
  const h = pulse(t);
  h.advance(minute);
  probe(h.pulseHost, []);
  const page = (prefix: string) => Array.from({ length: 192 }, (_, i) => signal(prefix + i, 3));
  const a = page("secret-page-a-");
  const b = page("secret-page-b-");
  for (const entries of [a, b]) {
    h.advance(30 * minute);
    const plan = probe(h.pulseHost, entries, "limited");
    assert.equal(plan.status.waiting, 1);
    assert.match(plan.status.issue ?? "", /核实/);
    assert.equal(h.settle().status, "completed");
  }
  for (const entries of [a, b, a.toReversed(), b.toReversed()]) {
    h.advance(30 * minute);
    assert.equal(probe(h.pulseHost, entries, "limited").status.waiting, 0);
  }
  const raw = h.db.meta<{ sources: Record<string, { signatures: Record<string, unknown> }> }>("pulse:v1");
  assert.equal(Object.keys(raw.sources[workspace.source].signatures).length, 192);
  assert.doesNotMatch(JSON.stringify(raw), /secret-page/);
  const added = signal("missed", 2);
  const full = [...a, ...b, added];
  h.advance(30 * minute);
  assert.equal(probe(h.pulseHost, full).status.waiting, 1);
  assert.deepEqual(pulsePriorities(h.db, h.now()), {
    [workspace.source]: [eventDigest(workspace.source, added.object, added.version)],
  });
  assert.equal(h.settle().status, "completed");
  assert.equal(probe(h.pulseHost, full).status.waiting, 0);
  assert.doesNotMatch(JSON.stringify(h.db.meta("pulse:v1")), /overflow/);
});
test("a failed probe retains its backoff and gap across an unrelated save and a storage restart", (t) => {
  const h = pulse(t);
  h.advance(minute);
  probe(h.pulseHost, []);
  h.advance(14 * minute);
  h.runPulse({ op: "failure", source: workspace.source, revision: h.revision });
  const { revision } = h.setAuth({ ...h.auth, selection: { ...h.auth.selection, role: "协同" } });
  h.db.close();
  const db = new CoreDatabase(h.root);
  try {
    const reopenedHost: PulseHost = { db, now: h.now };
    const view = () => controlPulse(reopenedHost, { op: "view", revision });
    h.advance(9 * minute);
    assert.deepEqual(view().poll, []);
    assert.match(view().status.issue ?? "", /核实/);
    assert.equal(view().status.lastScan, iso(ms + 15 * minute));
    h.advance(minute);
    assert.deepEqual(view().poll, [workspace.source]);
    const result = probe(reopenedHost, [signal("gap", 4)]);
    assert.equal(result.status.waiting, 1);
    assert.equal(result.status.issue, undefined);
  } finally {
    db.close();
  }
});
test("a disabled metadata capability never inherits a signal when enabled again", (t) => {
  const connector: Binding = {
    ...workspace,
    category: "cli",
    source: "cli:one",
    signals: true,
    resource: "tool",
  };
  const h = pulse(t, "manual", [connector]);
  h.advance(2 * minute);
  const row = signal("under-old-grant", 1);
  const feed = () => probe(h.pulseHost, [row], "complete", connector.source);
  assert.equal(feed().status.waiting, 1);
  const revoked = h.setAuth({ ...h.auth, bindings: [{ ...connector, signals: false }] });
  assert.equal(controlPulse(h.pulseHost, { op: "view", revision: revoked.revision }).status.waiting, 0);
  assert.throws(feed, /不匹配/);
  h.advance(30 * minute);
  const resumed = h.setAuth({ ...revoked, bindings: [connector] });
  assert.equal(feed().status.waiting, 0);
  assert.deepEqual(pulsePriorities(h.db, h.now()), {});
  h.advance(minute);
  assert.equal(probe(h.pulseHost, [row, signal("new", 33)], "complete", connector.source).status.waiting, 1);
  assert.throws(() => h.runPulse({ op: "view", revision: resumed.revision - 1 }), /改变/);
});
test("oversized partial metadata is bounded, cannot mark an absence and expires after the lookback", (t) => {
  const h = pulse(t);
  h.advance(minute);
  probe(h.pulseHost, [signal("baseline", 0)]);
  h.advance(minute);
  const rows = Array.from({ length: 5001 }, (_, i) => signal("opaque-bulk-id-" + i, 2));
  const plan = probe(h.pulseHost, rows);
  assert.equal(plan.status.waiting, 1);
  assert.match(plan.status.issue ?? "", /核实/);
  assert.equal(h.settle().status, "completed");
  assert.equal(probe(h.pulseHost, rows).status.waiting, 0);
  const raw = JSON.stringify(h.db.meta("pulse:v1"));
  assert.doesNotMatch(raw, /opaque-bulk-id/);
  assert.ok(Buffer.byteLength(raw) < 300000);
  assert.match(raw, /overflow/);
  h.advance(7 * 1440 * minute + 1);
  const expired = probe(h.pulseHost, []);
  assert.equal(expired.status.waiting, 0);
  assert.equal(expired.status.issue, undefined);
  assert.doesNotMatch(JSON.stringify(h.db.meta("pulse:v1")), /overflow/);
});
test("three failed reads end automated retries and retain a visible gap", (t) => {
  const h = pulse(t);
  h.note("one");
  for (let i = 0; i < 3; i++) {
    h.advance((i ? 60 : 1) * minute);
    assert.equal(h.view().batch?.trigger, "capture");
    const startedAt = iso(h.now());
    const result = h.settle({
      trigger: "capture",
      focus: [capture.source],
      status: "partial",
      startedAt,
      sources: [{ source: capture.source, status: "failed", enqueuedAt: startedAt, pages: 0 }],
    });
    assert.equal(result.status, "partial");
    assert.equal(h.view().batch, undefined);
  }
  assert.equal(h.view().status.waiting, 0);
  assert.match(h.view().status.issue ?? "", /核实/);
});

test("a failed source retries independently when all other processing finished", (t) => {
  const h = pulse(t);
  const source = workspace.source;
  h.note("item");
  h.advance(1000);
  h.snap("a", iso(ms + 1000));
  h.advance(21000);
  assert.equal(h.view().status.waiting, 2);
  const startedAt = iso(h.now());
  const run = h.settle({
    trigger: "event",
    focus: [capture.source, source],
    status: "partial",
    startedAt,
    processed: new Set([capture.source]),
    sources: [
      { source: capture.source, status: "complete", enqueuedAt: startedAt, pages: 1 },
      { source, status: "failed", enqueuedAt: startedAt, pages: 0 },
    ],
  });
  assert.equal(run.status, "partial");
  assert.equal(run.sources!.find((v) => v.source === capture.source)!.status, "complete");
  assert.equal(h.view().status.waiting, 1);
  h.advance(31 * minute);
  assert.deepEqual(h.view().batch?.targets, [source]);
});

test("an unfinished reasoning stage can never consume its event on a source receipt alone", (t) => {
  const h = pulse(t);
  h.note("item");
  h.advance(21000);
  const startedAt = iso(h.now());
  const result = h.settle({
    trigger: "capture",
    focus: [capture.source],
    status: "partial",
    startedAt,
    processed: new Set(),
    sources: [{ source: capture.source, status: "complete", enqueuedAt: startedAt, pages: 1 }],
  });
  assert.equal(result.status, "partial");
  assert.equal(h.view().status.waiting, 1);
});
