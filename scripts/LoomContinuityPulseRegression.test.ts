import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import type { Access } from "../apps/desktop/src/CoreAccess.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { createManual } from "@veloom/context-loom/lite/LoomConversation";
import { nextAlarm, publishAlarms } from "@veloom/context-loom/lite/LoomSchedule";
import {
  controlPulse,
  pulseCursor,
  resetPulse,
  settlePulse,
  type PulseCommand,
} from "../packages/context-loom/src/core/Pulse.js";
import {
  hash,
  iso,
  selectionSchema,
  type Authorization,
  type Binding,
} from "../packages/context-loom/src/core/Contracts.js";
import type { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import type { CoreProgress } from "../packages/shared/src/LoomCoreTypes.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { capture } from "./fixtures/CoreSamples.js";

// The desktop timer and the storage queue are real. No Electron application, host account or network.
async function loadContinuity() {
  const url =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const imports = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url } : next(name, context);
    },
  });
  try {
    return await import("../apps/desktop/src/CoreContinuity.js");
  } finally {
    imports.deregister();
  }
}
const { CoreContinuity } = await loadContinuity();
const minute = 60000;
const chat: Binding = {
  ...capture,
  category: "chat",
  source: "chat:one",
  account: "session-one",
  fingerprint: "bound-chat",
};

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

async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setUp(t, [capture, chat]);
  const { db, pulseHost } = h;
  const setAuth = (next: Authorization) => applyAuth(db, next, h.now());
  const selection = {
    ...db.auth.selection,
    automation: {
      events: true,
      cadence: "manual" as const,
      notifications: false,
      independent: false,
    },
  };
  setAuth({ ...db.auth, selection, automaticEngine: db.auth.engine });
  let enabled = true,
    cost = 0;
  let lastRun: CoreProgress | undefined;
  const rt = {
    cachedPreferences: { budget: { dailyLimitUsd: 1, pauseBackgroundOnLimit: true } },
    db: { getUsageStats: () => ({ totals: { costsByCurrency: { USD: cost } } }) },
  } as unknown as MainRuntime;
  const access = () => ({ enabled, auth: db.auth, options: {} }) as Access;
  const commands: PulseCommand[] = [];
  const runs: string[][] = [];
  const continuity = new CoreContinuity(rt, {
    async access() {
      return access();
    },
    busy: () => false,
    async notify() {
      assert.fail("notifications disabled");
    },
    async pulse(command) {
      commands.push(command);
      return controlPulse(pulseHost, command);
    },
    async run(trigger, focus, revision) {
      assert.equal(revision, db.auth.revision);
      const now = h.now();
      const startedAt = iso(now);
      const cursor = pulseCursor(db);
      const targets = focus ?? db.auth.bindings.map((b) => b.source);
      runs.push(focus ?? []);
      const progress: CoreProgress = {
        runId: `run-${runs.length}`,
        startedAt,
        scopeRevision: revision,
        trigger,
        stage: "S4",
        status: "completed",
        issues: [],
        calls: [],
        sources: targets.map((source) => ({
          source,
          status: "complete" as const,
          enqueuedAt: startedAt,
          pages: 1,
        })),
      };
      db.tx(() => settlePulse(db, { trigger, focus, pulseCursor: cursor }, progress, now));
      lastRun = progress;
      return progress;
    },
  });
  const record = async () => {
    continuity.record("capture", "work", "private-capture-id");
    continuity.record("chat", chat.account, "private-chat-id");
    await Promise.resolve();
  };
  const tick = () => continuity["tick"]();
  const sync = () => continuity.sync(access());
  const disable = async () => {
    enabled = false;
    await sync();
  };
  const budget = (used: number) => {
    cost = used;
  };
  const view = () => controlPulse(pulseHost, { op: "view", revision: db.auth.revision });
  await sync();
  return {
    ...h,
    continuity,
    tick,
    sync,
    disable,
    commands,
    record,
    runs,
    budget,
    view,
    setAuth,
    lastRun: () => lastRun,
  };
}

for (const mode of ["pause", "budget"] as const) {
  test(
    "continuity retains authorized capture and chat signals during " + mode + " without reading or replaying",
    async (t) => {
      const h = await setup(t);
      try {
        if (mode === "pause") await h.continuity.control("pause");
        else {
          h.budget(2);
          await h.tick();
        }
        assert.equal(h.continuity.status.running, false);
        assert.ok(h.continuity.status.pausedUntil);
        await h.record();
        await h.record();
        h.advance(minute);
        await h.tick();
        assert.equal(h.lastRun(), undefined);
        assert.deepEqual(h.runs, []);
        assert.equal(h.view().batch, undefined);
        assert.equal(h.view().status.waiting, 2);
        assert.doesNotMatch(JSON.stringify([h.db.meta("pulse:v1"), h.commands]), /private-|session-one/);
        if (mode === "pause") await h.continuity.control("resume");
        else {
          h.advance(14 * minute);
          await h.tick();
          assert.deepEqual(h.runs, []);
          assert.equal(h.view().status.waiting, 2);
          h.budget(0);
          h.advance(15 * minute);
        }
        await h.tick();
        assert.deepEqual(h.runs, [[capture.source, chat.source]]);
        assert.equal(h.lastRun()?.status, "completed");
        assert.equal(h.view().status.waiting, 0);
        await h.record();
        h.advance(10 * minute);
        await h.tick();
        assert.equal(h.runs.length, 1);
      } finally {
        await h.continuity.close();
      }
    }
  );
}

test("a held wake cannot survive a source pause, even when the same chat returns", async (t) => {
  const h = await setup(t);
  try {
    await h.continuity.control("pause");
    await h.record();
    const original = h.db.auth;
    const paused = h.setAuth({
      ...original,
      selection: { ...original.selection, paused: [chat.source] },
    });
    await h.sync();
    assert.equal(h.view().status.waiting, 1);
    const count = h.commands.length;
    h.continuity.record("chat", chat.account, "while-source-paused");
    assert.equal(h.commands.length, count);
    h.setAuth({ ...paused, selection: original.selection });
    await h.sync();
    assert.equal(h.view().status.running, false);
    h.advance(minute);
    await h.continuity.control("resume");
    await h.tick();
    assert.deepEqual(h.runs, [[capture.source]]);
    assert.equal(h.view().status.waiting, 0);
  } finally {
    await h.continuity.close();
  }
});

test("a late resume rechecks account identity before running a held event", async (t) => {
  const h = await setup(t);
  try {
    await h.continuity.control("pause");
    h.continuity.record("chat", chat.account, "private-chat-id");
    await Promise.resolve();
    assert.equal(h.view().status.waiting, 1);
    const auth = h.db.auth;
    h.setAuth({ ...auth, bindings: [capture, { ...chat, fingerprint: "replacement" }] });
    // Let the hold expire with no earlier UI refresh. The timer observes the
    // new grant first, and no subsequent wake may replay that old note.
    h.advance(60 * minute);
    await h.tick();
    await h.tick();
    assert.equal(h.view().status.waiting, 0);
    assert.deepEqual(h.runs, []);
  } finally {
    await h.continuity.close();
  }
});

for (const mode of ["disabled", "stop", "close", "events-off"] as const) {
  test("continuity does not record capture or chat after " + mode, async (t) => {
    const h = await setup(t);
    try {
      await h.continuity.control("pause");
      if (mode === "disabled") await h.disable();
      else if (mode === "stop") await h.continuity.control("stop");
      else if (mode === "close") await h.continuity.close();
      else {
        const auth = h.db.auth;
        const automation = { ...auth.selection.automation!, events: false, cadence: "weekly" as const };
        h.setAuth({ ...auth, selection: { ...auth.selection, automation } });
        await h.sync();
      }
      const before = h.db.meta("pulse:v1");
      const count = h.commands.length;
      await h.record();
      assert.equal(h.commands.length, count);
      assert.deepEqual(h.db.meta("pulse:v1"), before);
      assert.equal(h.view().status.waiting, 0);
      assert.equal(h.lastRun(), undefined);
    } finally {
      await h.continuity.close();
    }
  });
}

test("quiet hours keep the real background queue running and manual pause still wins", async (t) => {
  const h = await setup(t);
  try {
    const rt = h.continuity["rt"];
    t.mock.method(Date, "now", () => h.now());
    const hour = new Date().getHours();
    rt.cachedPreferences.quietHours = { enabled: true, start: hour + ":00", end: ((hour + 1) % 24) + ":00" };
    await h.record();
    h.advance(minute);
    await h.tick();
    assert.equal(h.runs.length, 1);
    assert.equal(h.view().status.eventQuota?.remaining, 23);
    await h.continuity.control("pause");
    h.advance(6 * minute);
    await h.tick();
    assert.equal(h.runs.length, 1);
    assert.equal(h.continuity.status.running, false);
  } finally {
    await h.continuity.close();
  }
});

test("an explicitly authorized, temporary-only clock can run during quiet hours, then pause or expire", async (t) => {
  const h = await setup(t);
  const port = h.continuity["port"];
  const rt = h.continuity["rt"];
  const hour = new Date().getHours();
  rt.cachedPreferences.quietHours = { enabled: true, start: hour + ":00", end: ((hour + 1) % 24) + ":00" };
  const auth = h.db.auth;
  const selection = {
    ...auth.selection,
    automation: {
      ...auth.selection.automation!,
      events: false,
      digestTime: "09:00",
    },
  };
  h.setAuth({ ...auth, selection, bindings: [] });
  let checks = 0,
    active = true;
  port.temporaryWake = () => (active ? 0 : Infinity);
  port.due = async () => {
    checks++;
    return true;
  };
  port.digest = () => assert.fail("quiet digest was delivered");
  try {
    await h.sync();
    await h.tick();
    assert.equal(checks, 1);
    assert.equal(h.view().status.running, false);
    await h.continuity.control("pause");
    await h.tick();
    assert.equal(checks, 1);
    await h.continuity.control("resume");
    await h.tick();
    assert.equal(checks, 2);
    active = false;
    await h.tick();
    assert.equal(checks, 2);
    assert.equal(h.continuity.status.running, false);
    assert.equal(h.runs.length, 0);
  } finally {
    await h.continuity.close();
  }
});

for (const mode of ["unavailable", "budget", "busy", "paused", "stopped", "engine-change"] as const) {
  test("local alarm timer checks the live pause independently of inference: " + mode, async (t) => {
    const h = await setup(t);
    const store = new LoomLiteDb(":memory:");
    t.after(async () => {
      await h.continuity.close();
      store.close();
    });
    t.mock.method(Date, "now", () => h.now());
    const port = h.continuity["port"];
    const access = port.access;
    if (mode === "unavailable")
      port.access = async () => {
        const a = await access();
        return { ...a, options: { ...a.options, unavailable: "模型不可用" } };
      };
    if (mode === "budget") h.budget(2);
    if (mode === "busy") port.busy = () => true;
    if (mode === "engine-change") {
      const auth = h.db.auth;
      h.setAuth({ ...auth, automaticEngine: "replaced", bindings: [] });
    }
    let deliveries = 0;
    port.alarmWake = () => nextAlarm(store.db);
    port.alarms = () => {
      deliveries += publishAlarms(store, Date.now());
    };
    port.due = async () => assert.fail("an alarm cannot require model scheduling");
    const start = Date.now();
    createManual(
      store,
      { op: "create", requestId: "alarm", title: "本人定时", dueAt: start + minute },
      start
    );
    await h.sync();
    if (mode === "paused") await h.continuity.control("pause");
    if (mode === "stopped") await h.continuity.control("stop");
    if (mode === "budget" || mode === "unavailable") {
      await h.tick();
      assert.ok(h.continuity.status.pausedUntil);
      assert.equal(h.continuity.status.userPaused, undefined);
    }
    assert.equal(deliveries, 0);
    h.advance(minute);
    t.mock.timers.tick(minute);
    await h.continuity["ringing"];
    await h.continuity["ticking"];
    if (mode === "paused") {
      assert.equal(deliveries, 0);
      assert.equal(nextAlarm(store.db), Date.now());
      await h.continuity.control("resume");
      t.mock.timers.tick(1);
      await h.continuity["ringing"];
    }
    assert.equal(deliveries, Number(mode !== "stopped"));
    assert.equal(nextAlarm(store.db), mode === "stopped" ? Date.now() : Infinity);
    assert.equal(store.db.prepare("SELECT count(*) n FROM agent_turns WHERE unread=1").get()?.n, deliveries);
    assert.equal(h.runs.length, 0);
  });
}
