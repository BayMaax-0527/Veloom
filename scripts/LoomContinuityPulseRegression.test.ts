import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import type { Access } from "../apps/desktop/src/CoreAccess.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { controlPulse, type PulseCommand } from "../packages/context-loom/src/core/Pulse.js";
import type { Binding } from "../packages/context-loom/src/core/Contracts.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { capture } from "./fixtures/CoreSamples.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";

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

async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setUp(t, [capture, chat]);
  const { db, journal } = h;
  const selection = {
    ...db.auth.selection,
    automation: {
      events: true,
      cadence: "manual" as const,
      notifications: false,
      independent: false,
    },
  };
  journal.configure({ ...db.auth, selection, automaticEngine: db.auth.engine }, db.auth.revision);
  let enabled = true,
    cost = 0;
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
      return controlPulse(journal, command);
    },
    async run(trigger, focus, revision) {
      const grant = journal.start(fixtureModel, revision, undefined, { trigger, focus });
      runs.push(focus ?? []);
      return new Pipeline(journal, grant, h.service, new AbortController().signal).execute();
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
  const view = () => controlPulse(journal, { op: "view", revision: db.auth.revision });
  await sync();
  return { ...h, continuity, tick, sync, disable, commands, record, runs, budget, view };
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
        assert.equal(h.journal.latest(), undefined);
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
        assert.equal(h.journal.latest()?.status, "completed");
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
    const paused = h.journal.configure(
      {
        ...original,
        selection: { ...original.selection, paused: [chat.source] },
      },
      original.revision
    );
    await h.sync();
    assert.equal(h.view().status.waiting, 1);
    const count = h.commands.length;
    h.continuity.record("chat", chat.account, "while-source-paused");
    assert.equal(h.commands.length, count);
    h.journal.configure({ ...paused, selection: original.selection }, paused.revision);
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
    h.journal.configure(
      { ...auth, bindings: [capture, { ...chat, fingerprint: "replacement" }] },
      auth.revision
    );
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
        h.journal.configure({ ...auth, selection: { ...auth.selection, automation } }, auth.revision);
        await h.sync();
      }
      const before = h.db.meta("pulse:v1");
      const count = h.commands.length;
      await h.record();
      assert.equal(h.commands.length, count);
      assert.deepEqual(h.db.meta("pulse:v1"), before);
      assert.equal(h.view().status.waiting, 0);
      assert.equal(h.journal.latest(), undefined);
    } finally {
      await h.continuity.close();
    }
  });
}
