import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  controlPulse,
  pulseContext,
  pulseCursor,
  resetPulse,
  settlePulse,
  type PulseHost,
} from "@veloom/context-loom/core/Pulse";
import {
  hash,
  iso,
  selectionSchema,
  type Authorization,
  type Binding,
} from "@veloom/context-loom/core/Contracts";
import { CoreDatabase } from "@veloom/context-loom/core/Database";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { EventBatchLimit, RunTrigger } from "@veloom/shared/LoomCoreTypes.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { capture, original, workspace } from "./fixtures/CoreSamples.js";
import type { Access } from "../apps/desktop/src/CoreAccess.js";
import { Notification, runtime } from "./LoomCoreWorkerTestHarness.js";
const { notifyLoomReply } = await import("../apps/desktop/src/LoomNotification.js");
const { captureConnectorVersions } = await import("../apps/desktop/src/ConnectorCapture.js");
const { syncLiteSources } = await import("../apps/desktop/src/LiteSourcesScope.js");

const minute = 60000;
const day = 1440 * minute;
const connector: Binding = { ...workspace, category: "cli", source: "cli:demo", signals: false };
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

function setup(t: TestContext, limit?: EventBatchLimit) {
  const h = setUp(t, [capture, connector]);
  const { pulseHost, db, now } = h;
  const configure = (eventBatchLimit?: EventBatchLimit, events = true) => {
    const automation = {
      events,
      eventBatchLimit,
      cadence: "manual" as const,
      notifications: false,
      independent: false,
    };
    const { auth } = db;
    return applyAuth(
      db,
      { ...auth, automaticEngine: auth.engine, selection: { ...auth.selection, automation } },
      now()
    );
  };
  configure(limit);
  const note = (id: string) =>
    controlPulse(pulseHost, {
      op: "note",
      source: capture.source,
      object: id,
      version: id,
      revision: db.auth.revision,
      reason: "capture",
    });
  const view = () => controlPulse(pulseHost, { op: "view", revision: db.auth.revision });
  const finish = (trigger: RunTrigger, source = capture.source) => {
    const current = now();
    const startedAt = iso(current);
    settlePulse(
      db,
      { trigger, pulseCursor: pulseCursor(db) },
      {
        runId: "merged",
        startedAt,
        status: "completed",
        issues: [],
        stage: "S4",
        calls: [],
        sources: [{ source, status: "complete", enqueuedAt: startedAt, pages: 1 }],
      },
      current
    );
  };
  return { ...h, configure, note, view, finish };
}

for (const limit of [8, undefined, 48] as const) {
  test(
    "rolling batch allowance survives continuous input and restart, limit " + (limit ?? "default"),
    (t) => {
      const h = setup(t, limit);
      const total = limit ?? 24;
      let first = 0;
      for (let i = 0; i < total; i++) {
        h.note("id" + i);
        h.advance(i ? 5 * minute - 1 : 19999);
        assert.equal(h.view().batch, undefined);
        h.advance(1);
        assert.equal(h.view().batch?.trigger, "capture");
        if (!i) first = h.now();
        h.finish("capture");
        assert.equal(h.view().status.eventQuota?.remaining, total - i - 1);
      }
      h.note("pending");
      h.advance(6 * minute);
      assert.equal(h.view().batch, undefined);
      assert.equal(h.view().status.waiting, 1);
      assert.equal(h.view().status.eventQuota?.nextAvailableAt, iso(first + day));
      const before = h.view(),
        revision = h.db.auth.revision;
      h.db.close();
      const db = new CoreDatabase(h.root);
      t.after(() => db.close());
      const reopenedHost: PulseHost = { db, now: h.now };
      const view = () => controlPulse(reopenedHost, { op: "view", revision });
      assert.deepEqual(view(), before);
      h.advance(first + day - h.now() - 1);
      assert.equal(view().batch, undefined);
      h.advance(1);
      assert.equal(view().batch?.trigger, "capture");
      assert.equal(view().status.eventQuota?.remaining, 1);
    }
  );
}

test("changing tiers and disabling event reads never reset rolling spend; periodic and manual runs are independent", (t) => {
  const h = setup(t, 48);
  for (let i = 0; i < 9; i++) {
    h.note("id" + i);
    h.advance(5 * minute);
    h.finish("capture");
  }
  h.configure(8);
  assert.equal(h.view().status.eventQuota?.remaining, 0);
  h.finish("manual");
  h.finish("retry");
  h.finish("periodic");
  h.configure(24, false);
  assert.equal(h.view().status.eventQuota, undefined);
  h.configure(24);
  assert.equal(h.view().status.eventQuota?.remaining, 15);
  assert.equal(pulseContext(h.db, h.now()).eventQuota?.remaining, 15);
});

test("failed and recovered probes are deduplicated; a plan deadline never advances the read watermark", (t) => {
  const h = setup(t);
  const revision = h.db.auth.revision,
    source = connector.source;
  assert.ok(h.view().poll.includes(source));
  const from = h.view().from?.[source];
  h.advance(10 * minute);
  controlPulse(h.pulseHost, {
    op: "probe",
    revision,
    source,
    set: { review: "due", status: "complete", changes: [], nextProbeAt: iso(h.now() + 1) },
  });
  h.advance(21000);
  assert.equal(h.view().batch?.trigger, "event");
  assert.equal(pulseContext(h.db, h.now()).sourceEvents?.[0]?.kind, "due");
  h.finish("event", source);
  assert.equal(h.view().poll.length, 0);
  h.advance(9000);
  assert.equal(h.view().from?.[source], from);
  for (let i = 0; i < 2; i++) controlPulse(h.pulseHost, { op: "failure", source, revision, review: true });
  for (let i = 0; i < 2; i++)
    controlPulse(h.pulseHost, { op: "probe", source, revision, set: { status: "complete", changes: [] } });
  assert.deepEqual(
    pulseContext(h.db, h.now()).sourceEvents?.map((e) => e.kind),
    ["failed", "recovered"]
  );
  h.advance(5 * minute);
  h.finish("event", source);
  assert.equal(pulseContext(h.db, h.now()).sourceEvents, undefined);
});

test("ten authorized version snapshots stay in Lite, cost one merged batch and stop on revocation", (t) => {
  const h = setup(t, 8);
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const access = { auth: h.db.auth, enabled: true } as Access;
  syncLiteSources(store, access);
  const revision = h.db.auth.revision,
    source = connector.source;
  for (let i = 0; i < 10; i++) {
    h.advance(1000);
    const when = iso(h.now()),
      item = original("private-body-" + i, "doc", { version: "v" + i, when });
    const set = {
      status: "complete" as const,
      changes: [{ object: item.object, version: item.version, when }],
    };
    captureConnectorVersions(store, access, connector, { ...set, capture: [item] }, h.now());
    controlPulse(h.pulseHost, { op: "probe", source, revision, set, push: true });
  }
  const versions = store.db.prepare("SELECT version_stamp, active FROM originals ORDER BY observed_at").all();
  assert.equal(versions.length, 10);
  assert.deepEqual(
    versions.map((v) => v.active),
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1]
  );
  assert.doesNotMatch(JSON.stringify(h.db.meta("pulse:v1")), /private-body/);
  assert.equal(h.view().status.eventQuota?.remaining, 8);
  h.advance(20000);
  assert.deepEqual(h.view().batch?.targets, [source]);
  h.finish("event", source);
  assert.equal(h.view().status.eventQuota?.remaining, 7);
  assert.equal(h.view().status.waiting, 0);
  access.auth.selection.paused = [source];
  assert.throws(
    () => captureConnectorVersions(store, access, connector, { changes: [], status: "complete" }),
    /授权/
  );
});

test("app quiet override requires both explicit consent and a model decision; system and completion preferences still win", async (t) => {
  const { rt } = await runtime(t);
  const mode = Notification.mode;
  t.after(() => {
    Notification.mode = mode;
  });
  Notification.mode = "success";
  const hour = new Date().getHours();
  const quietHours = { enabled: true, start: hour + ":00", end: ((hour + 1) % 24) + ":00" };
  const { applyServicePreferences } = await import("../apps/desktop/src/MainRuntimeSystem.js");
  const previous = { ...rt.cachedPreferences };
  t.after(() => applyServicePreferences(previous));
  rt.cachedPreferences.quietHours = quietHours;
  await applyServicePreferences(rt.cachedPreferences);
  rt.cachedPreferences.notifications = {
    ...rt.cachedPreferences.notifications,
    chatCompletedInBackground: true,
  };
  let opened = 0,
    released = 0;
  rt.openBrief = () => {
    opened++;
  };
  const send = (allowQuietOverride: boolean, decision: boolean, notifications = true) =>
    notifyLoomReply(rt, { allowQuietOverride, notifications }, () => released++, decision);
  send(false, true);
  send(true, false);
  send(true, true, false);
  assert.equal(opened, 0);
  send(true, true);
  assert.equal(opened, 1);
  Notification.mode = "unsupported";
  send(true, true);
  Notification.mode = "success";
  rt.cachedPreferences.notifications.chatCompletedInBackground = false;
  send(true, true);
  assert.equal(opened, 1);
  assert.equal(released, 5);
});

test("a live subscription reconnects on restart while ordinary probe cadence is preserved", (t) => {
  const h = setup(t);
  const source = connector.source,
    revision = h.db.auth.revision;
  controlPulse(h.pulseHost, {
    op: "probe",
    revision,
    source,
    set: {
      listening: true,
      status: "complete",
      changes: [],
      nextProbeAt: iso(h.now() + day),
    },
  });
  const view = (connected: string[]) => controlPulse(h.pulseHost, { op: "view", revision, connected });
  assert.deepEqual(view([source]).poll, []);
  assert.deepEqual(view([]).poll, [source]);
  controlPulse(h.pulseHost, { op: "pause", revision });
  assert.deepEqual(view([]).poll, []);
  controlPulse(h.pulseHost, { op: "resume", revision });
  assert.deepEqual(view([]).poll, [source]);
  controlPulse(h.pulseHost, {
    op: "probe",
    revision,
    source,
    set: { review: "failed", status: "limited", changes: [] },
    push: true,
  });
  assert.deepEqual(view([]).poll, []);
});

test("IMAP 元数据探测在收件变化时给出新标识，不取正文或更改未读", async (t) => {
  const { mailboxServer } = await import("./fixtures/CoreMailbox.js");
  const { mailBinding, mailboxChanges } = await import("../apps/desktop/src/CoreMail.js");
  const server = await mailboxServer();
  t.after(server.close);
  const { account, inbox, commands } = server;
  const probe = async () =>
    (
      await mailboxChanges(
        account,
        mailBinding(account, "mail"),
        new Date().toISOString(),
        new AbortController().signal
      )
    ).changes[0].version;
  const a = await probe();
  assert.equal(await probe(), a);
  inbox.push({ title: "新邮件", id: "m1", body: "保密" });
  const b = await probe();
  assert.notEqual(b, a);
  assert.equal(await probe(), b);
  assert.doesNotMatch(commands.join("\n"), /FETCH|STORE|保密/);
});

test("内容版本复现取得新引用，旧触发重放及迟到版本不改变当前指针", async (t) => {
  const { runLoom } = await import("@veloom/context-loom/lite/LoomUnderstand");
  const { originalEvent } = await import("@veloom/context-loom/lite/LoomOriginalVersions");
  const { nextWake } = await import("@veloom/context-loom/lite/LoomSchedule");
  const h = setup(t, 8);
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const access = { auth: h.db.auth, enabled: true } as Access;
  syncLiteSources(store, access);
  const start = h.now(),
    source = connector.source;
  const push = (text: string, seconds: number) => {
    h.advance(1000);
    const when = iso(start + seconds * 1000);
    const item = original(text, "payee", { version: text, when });
    const set = { status: "complete" as const, changes: [{ object: item.object, version: text, when }] };
    captureConnectorVersions(store, access, connector, { ...set, capture: [item] }, h.now());
    controlPulse(h.pulseHost, { op: "probe", source, revision: h.db.auth.revision, set, push: true });
  };
  push("A", 1);
  push("B", 2);
  push("A", 3);
  push("A", 3);
  push("B", 2);
  push("A", 1);
  const rows = store.db
    .prepare("SELECT original_id,active,occurred_at,version_stamp FROM originals ORDER BY rowid")
    .all();
  assert.deepEqual(
    rows.map((r) => [r.version_stamp, r.active, r.occurred_at]),
    [
      ["A", 0, start + 1000],
      ["B", 0, start + 2000],
      ["A", 1, start + 3000],
    ]
  );
  const id = String(rows[2].original_id);
  assert.notEqual(id, rows[0].original_id);
  assert.equal(originalEvent(store.db, id).id, id);
  assert.throws(() => originalEvent(store.db, String(rows[0].original_id)), /已失效/);
  h.advance(20000);
  assert.deepEqual(h.view().batch?.targets, [source]);
  h.finish("event", source);
  h.advance(5 * minute);
  const values: unknown[] = [];
  const result = await runLoom(store, {
    now: h.now(),
    owner: "",
    role: "",
    infer: async (req) => {
      const { materials, versionChanges } = JSON.parse(req.input).context;
      values.push(materials.map((o: { text: string; active: boolean }) => [o.text, o.active]));
      assert.deepEqual(
        versionChanges.map((v: { from: string; to: string }) => [v.from, v.to]),
        [
          ["O1", "O2"],
          ["O2", "O3"],
        ]
      );
      return "{}";
    },
  });
  assert.deepEqual(result.issues, []);
  assert.deepEqual(values, [
    [
      ["A", false],
      ["B", false],
      ["A", true],
    ],
  ]);
  assert.equal(nextWake(store.db), Infinity);
  assert.equal(h.view().status.eventQuota?.remaining, 7);
  push("C", 1.5);
  push("C", 1.5);
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM originals WHERE active=0 AND version_stamp='C'").get()?.n,
    1
  );
  assert.equal(store.db.prepare("SELECT original_id FROM originals WHERE active=1").get()?.original_id, id);
  store.clearOriginals([id]);
  push("A", 4);
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM originals WHERE raw_text='A' OR active=1").get()?.n,
    0
  );
});

test("同一时点冲突须回读，迟到列表不回滚，撤回和本人清除不能靠重放恢复", async (t) => {
  const { toLiteOriginal, readingsLite } = await import("../apps/desktop/src/LiteSources.js");
  const { clearLiteScope } = await import("../apps/desktop/src/LiteSourcesScope.js");
  const h = setup(t),
    store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const access = { auth: h.db.auth, enabled: true } as Access;
  syncLiteSources(store, access);
  const start = h.now();
  const push = (text: string, when = iso(start)) => {
    h.advance(1000);
    const item = original(text, "doc", { version: text, when });
    captureConnectorVersions(
      store,
      access,
      connector,
      {
        status: "complete",
        changes: [{ object: item.object, version: text, when }],
        capture: [item],
      },
      h.now()
    );
    return toLiteOriginal(connector, item, h.now());
  };
  const a = push("A");
  const b = push("B");
  push("A");
  const current = () =>
    store.db.prepare("SELECT original_id FROM originals WHERE active=1").get()?.original_id;
  assert.equal(current(), a.original_id);
  assert.match(
    readingsLite(store, access)
      .find((s) => s.source === connector.source)!
      .gaps.join(" "),
    /版本顺序/
  );
  const fresh = store.ingestVersion(b, "current");
  assert.ok(fresh.added && !fresh.gap);
  assert.equal(current(), fresh.id);
  assert.equal(store.ingestVersion(b, "current").added, false);
  assert.ok(store.ingestVersion({ ...a, occurred_at: start - 1, observed_at: h.now() }, "current").gap);
  assert.equal(current(), fresh.id);
  store.retire(fresh.id, h.now(), "withdrawn");
  const newer = push("B", iso(start + 2000));
  assert.ok(store.ingestVersion(newer, "current").gap);
  assert.equal(current(), undefined);
  clearLiteScope(store, connector);
  syncLiteSources(store, access);
  push("A");
  assert.equal(store.db.prepare("SELECT count(*) n FROM originals WHERE raw_text<>''").get()?.n, 0);
});
