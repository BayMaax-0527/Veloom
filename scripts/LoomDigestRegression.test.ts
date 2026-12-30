import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { insertTurn } from "@veloom/context-loom/lite/LoomWork";
import { hash, iso, selectionSchema, type Authorization } from "@veloom/context-loom/core/Contracts";
import {
  backgroundAllowed,
  controlPulse,
  resetPulse,
  type PulseCommand,
  type PulseHost,
} from "@veloom/context-loom/core/Pulse";
import { CoreDatabase } from "@veloom/context-loom/core/Database";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { runLoom, type LiteIO } from "@veloom/context-loom/lite/LoomUnderstand";
import {
  nextWake,
  publishDigest,
  publishObservation,
  reserveBanner,
} from "@veloom/context-loom/lite/LoomSchedule";
import { viewLoom } from "@veloom/context-loom/lite/LoomView";
import { createManual, updateWork } from "@veloom/context-loom/lite/LoomConversation";
import { owner, isolatedRoot, capture } from "./fixtures/CoreSamples.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { DesktopLoom, Notification, findAccess, runtime } from "./LoomCoreWorkerTestHarness.js";
const { LiteAssistant } = await import("../apps/desktop/src/LiteAssistant.js");

const at = +new Date(2026, 11, 10, 9);
const minute = 60000;
const day = 1440 * minute;
const now = at - 15 * minute;
const automation = { cadence: "manual" as const, independent: false, notifications: false, events: false };
const digestTime = "09:00";

function applyAuth(db: CoreDatabase, next: Authorization, nowMs: number): Authorization {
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
    resetPulse(db, nowMs, old);
    return db.auth;
  });
}

test("strict local report times round-trip without changing old selections or granting reads", async (t) => {
  const legacy = { ...owner, automation };
  assert.deepEqual(selectionSchema.parse(legacy), legacy);
  for (const time of ["09:0", "9:00", "24:00", "00:60", " 09:00", "09:00Z", "09:00:00", null, 900]) {
    assert.equal(
      selectionSchema.safeParse({ ...owner, automation: { ...automation, digestTime: time } }).success,
      false
    );
  }
  const { rt, selection } = await runtime(t);
  const db = new CoreDatabase(isolatedRoot(t));
  t.after(() => db.close());
  const pulseHost: PulseHost = { db, now: () => now };
  for (const time of ["00:00", "23:59", "09:00"]) {
    const input = { ...selection, automation: { ...automation, digestTime: time } };
    const access = await findAccess(rt, input, db.auth.revision, true);
    const grant = applyAuth(db, access.auth, now);
    assert.equal(backgroundAllowed(grant), true);
    assert.deepEqual(db.auth.selection, input);
    assert.equal(backgroundAllowed({ ...grant, engine: "replaced" }), false);
    assert.equal(backgroundAllowed({ ...grant, bindings: [] }), false);
    const wake = controlPulse(pulseHost, { op: "view", revision: grant.revision });
    assert.equal(wake.batch, undefined);
    assert.equal(wake.digestAt, undefined);
    assert.deepEqual(wake.poll, []);
  }
});

test("a local digest survives sleep, quiet hours and restart independently of periodic/event cursors", (t) => {
  const h = setUp(t, [capture], iso(now));
  const selection = {
    ...owner,
    automation: { ...automation, events: true, cadence: "daily" as const, digestTime: "09:15" },
  };
  const auth = h.db.auth;
  const { revision } = applyAuth(h.db, { ...auth, selection, automaticEngine: auth.engine }, h.now());
  const view = () => controlPulse(h.pulseHost, { op: "view", revision });
  assert.equal(view().status.nextUpdate, iso(at));
  h.advance(15 * minute);
  assert.equal(view().batch?.trigger, "periodic");
  assert.equal(view().digestAt, undefined);
  const pause = controlPulse(h.pulseHost, { op: "pause", revision }).status;
  assert.equal(pause.userPaused, true);
  h.advance(15 * minute);
  assert.equal(view().digestAt, undefined);
  h.advance(45 * minute);
  assert.equal(view().digestAt, at + 15 * minute);
  controlPulse(h.pulseHost, { op: "digested", at: at + 15 * minute, revision });
  assert.equal(view().digestAt, undefined);
  assert.equal(view().batch?.trigger, "periodic");
  h.db.close();
  const db = new CoreDatabase(h.root);
  t.after(() => db.close());
  const reopenedHost: PulseHost = { db, now: h.now };
  const after = () => controlPulse(reopenedHost, { op: "view", revision });
  assert.equal(after().digestAt, undefined);
  h.advance(2 * day);
  assert.equal(after().digestAt, at + 2 * day + 15 * minute);
  controlPulse(reopenedHost, { op: "stop", revision });
  assert.throws(() => controlPulse(reopenedHost, { op: "digested", at, revision }), /改变/);
});

test("real Lite work, urgent reminders and independent alerts produce one ordered unread digest per domain", async (t) => {
  const file = join(isolatedRoot(t), "reports.sqlite");
  const store = new LoomLiteDb(file);
  t.after(() => store.close());
  store.source({ source_id: "mail", category: "mail", collection_state: "active", access_tier: "full" });
  const id = store.ingest({
    source_id: "mail",
    external_object: "a",
    version_stamp: "1",
    locator: "inbox",
    origin_class: "direct",
    raw_text: "核对合同金额",
    occurred_at: now,
    observed_at: now,
  });
  let calls = 0;
  const io: LiteIO = {
    now,
    digestTime,
    owner: "采购",
    role: "",
    infer: async () => {
      calls++;
      return JSON.stringify({
        workOps: ["合同", "报价", "稍后"].map((title) => ({
          title,
          progressState: "open",
          itemKind: "owner_todo",
          citations: [{ originalId: "O1", quote: "合同" }],
        })),
        workDecisions: ["now", "next_digest", "later"].map((when, workIndex) => ({
          workIndex,
          notify: { when, urgency: "urgent", at: when === "later" ? iso(at + minute) : undefined },
          prepare: { when: "never" },
        })),
      });
    },
  };
  assert.deepEqual(await runLoom(store, io), { issues: [], published: 0 });
  assert.equal(calls, 1);
  publishObservation(store, io, "work", "另有变化", [{ originalId: id }]);
  assert.equal(nextWake(store.db, digestTime), Infinity);
  assert.equal(nextWake(store.db), now);
  assert.equal(viewLoom(store.db, true).turns.length, 0);
  assert.equal(publishDigest(store, at, at - 1, digestTime), 0);
  createManual(
    store,
    { op: "create", requestId: "private", domain: "personal", title: "预约", dueAt: at },
    now
  );
  const muted = createManual(store, { op: "create", requestId: "muted", title: "勿提醒", dueAt: at }, now);
  updateWork(store, { op: "update", workId: muted, revision: 1, muted: true }, now, true);
  store.close();
  const reopened = new LoomLiteDb(file);
  t.after(() => reopened.close());
  assert.equal(publishDigest(reopened, at, at + minute, digestTime), 2);
  assert.equal(publishDigest(reopened, at, at + minute, digestTime), 0);
  const view = viewLoom(reopened.db, true);
  assert.equal(view.turns.length, 2);
  const work = view.turns.find((t) => t.domain === "work")!;
  assert.match(work.text, /每日汇总\n1. 另有变化/);
  assert.match(work.text, /合同/);
  assert.match(work.text, /报价/);
  assert.doesNotMatch(work.text, /稍后|预约|勿提醒/);
  assert.equal(view.cards.filter((c) => c.turnId === work.id).length, 3);
  assert.ok(view.turns.every((t) => t.unread));
  assert.match(view.turns.find((t) => t.domain === "personal")!.text, /预约/);
  assert.equal(publishDigest(reopened, at + day, at + day, digestTime), 1);
  assert.match(viewLoom(reopened.db, true).turns.at(-1)!.text, /稍后/);
  assert.equal(publishDigest(reopened, at + day * 2, at + day * 2, digestTime), 0);
  assert.equal(calls, 1);
});

for (const notifications of [false, true])
  test("Desktop Lite report-only clock honours quiet hours and notifications=" + notifications, async (t) => {
    const { rt, selection, usage } = await runtime(t);
    t.mock.timers.enable({ apis: ["Date"], now });
    const db = new CoreDatabase(isolatedRoot(t));
    const pulseHost: PulseHost = { db, now: () => Date.now() };
    const access = await findAccess(
      rt,
      { ...selection, automation: { ...automation, digestTime, notifications } },
      db.auth.revision,
      true
    );
    access.auth = applyAuth(db, access.auth, Date.now());
    access.options.revision = access.auth.revision;
    const loom = new DesktopLoom(rt);
    const updates: string[] = [];
    const assistant = new LiteAssistant(
      rt,
      async () => access,
      (reason) => updates.push(reason)
    );
    let clicks = 0;
    rt.openBrief = () => {
      clicks++;
    };
    const mode = Notification.mode;
    Notification.mode = "success";
    const commands: string[] = [];
    Object.assign(loom, {
      assistant,
      access: async () => access,
      connection: {
        call: async (name: string, command: PulseCommand) => {
          commands.push(name);
          assert.equal(name, "pulse");
          return controlPulse(pulseHost, command);
        },
        close: async () => {},
      },
    });
    t.after(async () => {
      Notification.mode = mode;
      await loom.close();
      db.close();
    });
    await loom.refresh();
    const tick = () => loom["continuity"]["tick"]();
    const create = (title: string) => loom.lite({ op: "create", title, requestId: title, dueAt: at });
    await create("第一项");
    await create("第二项");
    await tick();
    assert.equal((await loom.lite({ op: "view" })).turns.length, 0);
    t.mock.timers.tick(15 * minute);
    rt.cachedPreferences.quietHours = { enabled: true, start: "08:00", end: "09:30" };
    await tick();
    assert.equal((await loom.lite({ op: "view" })).turns.length, 0);
    t.mock.timers.tick(30 * minute);
    await tick();
    await tick();
    const result = await loom.lite({ op: "view" });
    assert.equal(result.turns.length, 1);
    assert.equal(result.cards.length, 2);
    assert.equal(result.turns[0].unread, true);
    assert.equal(clicks, Number(notifications));
    assert.deepEqual(updates, ["digest"]);
    await loom.lite({ op: "read", turnIds: [result.turns[0].id] });
    t.mock.timers.tick(day);
    await tick();
    assert.equal((await loom.lite({ op: "view" })).turns[0].unread, false);
    assert.deepEqual(updates, ["digest"]);
    assert.equal(clicks, Number(notifications));
    assert.equal(usage.length, 0);
    assert.deepEqual([...new Set(commands)], ["pulse"]);
  });

test("paused and withdrawn evidence, completed work and empty windows do not generate reports", (t) => {
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const io: LiteIO = { now, owner: "", role: "", digestTime, infer: async () => assert.fail("no model") };
  const id = createManual(store, { op: "create", requestId: "finished", title: "已完成", dueAt: now }, now);
  updateWork(store, { op: "update", workId: id, revision: 1, progress: "done" }, now, true);
  for (const source_id of ["paused", "withdrawn"]) {
    store.source({ source_id, category: "mail", collection_state: "active", access_tier: "full" });
    const ref = store.ingest({
      source_id,
      external_object: "x",
      version_stamp: "1",
      origin_class: "direct",
      locator: "local",
      raw_text: "保密",
      occurred_at: now,
      observed_at: now,
      ingest_status: "processed",
    });
    publishObservation(store, io, "work", "保密", [{ originalId: ref }]);
  }
  store.source({ source_id: "paused", category: "mail", collection_state: "paused", access_tier: "full" });
  store.remove("withdrawn");
  assert.equal(publishDigest(store, at, at, digestTime), 0);
  assert.equal(viewLoom(store.db, true).turns.length, 0);
  assert.equal(nextWake(store.db, digestTime), Infinity);
});

test("the independent todo maintenance loop only sends manual alarms and never duplicates Loomi reports", async (t) => {
  const { startSettingsMaintenanceLoop } = await import("../apps/desktop/src/SettingsSystemIpc.js");
  const { rt } = await runtime(t);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now });
  const probes = t.mock.method(
    Notification as unknown as { isSupported: () => boolean },
    "isSupported",
    () => false
  );
  const actions = ["ai", "user"].map((origin) => ({
    actionId: origin,
    origin,
    status: "pending",
    dueAt: iso(at),
  }));
  Object.assign(rt, { loomCore: { actions: async () => actions } });
  const stop = startSettingsMaintenanceLoop(rt);
  t.after(stop);
  t.mock.timers.tick(30000);
  await Promise.resolve();
  assert.equal(probes.mock.callCount(), 1);
  t.mock.timers.tick(15 * minute);
  await Promise.resolve();
  assert.equal(probes.mock.callCount(), 1);
  actions.push({ actionId: "manual-new", origin: "user", status: "pending", dueAt: iso(at + 60 * minute) });
  t.mock.timers.tick(15 * minute);
  await Promise.resolve();
  assert.equal(probes.mock.callCount(), 2);
});

test("changing only digest time keeps overdue periodic and event work and rejects the stale clock", (t) => {
  const h = setUp(t, [capture], iso(now));
  const configure = (time: string) => {
    const auth = h.db.auth;
    const selection = {
      ...owner,
      automation: { ...automation, cadence: "daily" as const, events: true, digestTime: time },
    };
    return applyAuth(h.db, { ...auth, selection, automaticEngine: auth.engine }, h.now()).revision;
  };
  const first = configure("09:00");
  controlPulse(h.pulseHost, {
    op: "note",
    revision: first,
    source: capture.source,
    reason: "capture",
    object: "one",
    version: "v1",
  });
  h.advance(16 * minute);
  assert.equal(controlPulse(h.pulseHost, { op: "view", revision: first }).digestAt, at);
  const revision = configure("09:15");
  const plan = controlPulse(h.pulseHost, { op: "view", revision });
  assert.equal(plan.batch?.trigger, "periodic");
  assert.equal(plan.status.waiting, 1);
  assert.equal(plan.digestAt, undefined);
  assert.throws(() => controlPulse(h.pulseHost, { op: "digested", at, revision: first }), /改变/);
  h.advance(14 * minute);
  assert.equal(controlPulse(h.pulseHost, { op: "view", revision }).digestAt, at + 15 * minute);
});

test("desktop banners share a rolling limit across restarts, old databases and both domains", (t) => {
  const file = join(isolatedRoot(t), "alerts.sqlite");
  const legacy = new DatabaseSync(file);
  legacy.exec(
    "CREATE TABLE agent_turns(turn_id TEXT PRIMARY KEY,domain TEXT,role TEXT,content_md TEXT,focused_card_id TEXT,citations_json TEXT,unread INTEGER,created_at INTEGER)"
  );
  legacy.close();
  let store = new LoomLiteDb(file);
  t.after(() => store.close());
  function emit(delta: number) {
    const time = now + delta * minute;
    insertTurn(
      store.db,
      String(delta),
      delta % 2 ? "personal" : "work",
      "assistant_proactive",
      "只在应用内显示",
      time,
      []
    );
    return reserveBanner(store, time, time);
  }
  const fail = emit(0);
  assert.ok(fail);
  fail();
  assert.ok(emit(1));
  store.close();
  store = new LoomLiteDb(file);
  assert.equal(emit(180), undefined);
  assert.ok(emit(181));
  assert.equal(emit(600), undefined);
  assert.equal(emit(1440), undefined);
  assert.ok(emit(1441));
  assert.equal(viewLoom(store.db, true).turns.length, 7);
});

test("本人定时横幅不挤占普通限额，仍尊重用户开关、系统拒绝和一次投递", async (t) => {
  const { notifyLoomReply } = await import("../apps/desktop/src/LoomNotification.js");
  const { rt } = await runtime(t);
  const mode = Notification.mode;
  t.after(() => {
    Notification.mode = mode;
  });
  const s = new LoomLiteDb(":memory:");
  t.after(() => s.close());
  const { publishAlarms } = await import("@veloom/context-loom/lite/LoomSchedule");
  let clicked = 0;
  rt.openBrief = () => {
    clicked++;
  };
  for (const [i, outcome] of ["disabled", "unsupported", "success"].entries()) {
    const time = at + i * minute;
    createManual(s, { op: "create", requestId: outcome, title: "本人定时", dueAt: time }, now);
    assert.equal(publishAlarms(s, time), 1);
    assert.equal(publishAlarms(s, time), 0);
    Notification.mode = outcome === "disabled" ? "success" : outcome;
    const release = reserveBanner(s, time, time);
    assert.ok(release);
    notifyLoomReply(rt, { notifications: outcome !== "disabled" }, release);
    assert.equal(clicked, Number(outcome === "success"));
    const saved = s.db.prepare("SELECT desktop_at FROM agent_turns WHERE created_at=?").get(time);
    assert.equal(saved?.desktop_at, outcome === "success" ? time : null);
  }
  insertTurn(s.db, "report", "work", "assistant_proactive", "普通汇报", at + 3 * minute, []);
  assert.ok(reserveBanner(s, at + 3 * minute, at + 3 * minute));
  assert.equal(viewLoom(s.db, true).turns.length, 4);
});
