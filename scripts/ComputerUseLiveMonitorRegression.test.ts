import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { ComputerUseKillSwitch } from "../apps/desktop/src/ComputerUseKillSwitch.js";
import {
  ComputerUseMonitorHub,
  classifyCuaActionCategory,
  formatCuaMethodLabel,
  formatKeyChordDisplay,
} from "../apps/desktop/src/ComputerUseMonitorHub.js";
import {
  apply as applyObserver,
  sanitizePrepareInput,
} from "../apps/desktop/src/ComputerUseObserverEntry.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";

test("sanitizePrepareInput preserves pointer/key cues and strictly redacts raw typed/pasted text", () => {
  const ptr = sanitizePrepareInput({
    type: "pointer",
    x: 240,
    y: 120,
    gesture: { kind: "click", count: 1, holdMs: 40 },
  });
  assert.deepEqual(ptr, {
    type: "pointer",
    x: 240,
    y: 120,
    gesture: { kind: "click", count: 1, holdMs: 40 },
  });

  const key = sanitizePrepareInput({
    type: "key",
    key: "v",
    modifiers: ["command", "shift"],
  });
  assert.deepEqual(key, {
    type: "key",
    key: "v",
    modifiers: ["command", "shift"],
  });

  const secretText = sanitizePrepareInput({
    type: "text",
    text: "SuperSecretPassword!2026",
  });
  assert.deepEqual(secretText, { type: "text", length: 24 });
  assert.equal(JSON.stringify(secretText).includes("SuperSecret"), false);
});

test("ComputerUseObserverEntry forwards cua/operation-submit, cua/operation-prepare, and finished over local bridge socket", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vl-cua-obs-test-"));
  t.after(async () => {
    await moveToSystemTrash(dir);
  });
  const sockPath = join(dir, "obs.sock");
  const received: Array<Record<string, unknown>> = [];
  const server = createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) received.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  t.after(() => server.close());

  const prevEnv = {
    ep: process.env.VELOOM_CUA_BRIDGE_ENDPOINT,
    tok: process.env.VELOOM_CUA_BRIDGE_TOKEN,
    sid: process.env.VELOOM_CUA_SESSION_ID,
  };
  process.env.VELOOM_CUA_BRIDGE_ENDPOINT = sockPath;
  process.env.VELOOM_CUA_BRIDGE_TOKEN = "obs-token-123";
  process.env.VELOOM_CUA_SESSION_ID = "sess-obs-1";
  t.after(() => {
    if (prevEnv.ep === undefined) delete process.env.VELOOM_CUA_BRIDGE_ENDPOINT;
    else process.env.VELOOM_CUA_BRIDGE_ENDPOINT = prevEnv.ep;
    if (prevEnv.tok === undefined) delete process.env.VELOOM_CUA_BRIDGE_TOKEN;
    else process.env.VELOOM_CUA_BRIDGE_TOKEN = prevEnv.tok;
    if (prevEnv.sid === undefined) delete process.env.VELOOM_CUA_SESSION_ID;
    else process.env.VELOOM_CUA_SESSION_ID = prevEnv.sid;
  });

  const listeners = new Map<string, (ev: unknown) => unknown>();
  let cleanupFn: (() => void) | undefined;
  applyObserver({
    on: (ev, cb) => {
      listeners.set(ev, cb);
      return () => listeners.delete(ev);
    },
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === "function") cleanupFn = dispose;
    },
  });
  t.after(() => cleanupFn?.());

  assert.ok(listeners.has("cua/operation-submit"));
  assert.ok(listeners.has("cua/operation-prepare"));

  let resolveFinished!: (val: { windowId?: string }) => void;
  const finished = new Promise<{ windowId?: string }>((resolve) => {
    resolveFinished = resolve;
  });

  listeners.get("cua/operation-submit")?.({
    method: "click",
    target: { appId: "/System/Applications/Notes.app", appName: "备忘录", windowId: "win-101" },
    finished,
  });

  // Prepare must return synchronously (0ms blocking) and redact raw text!
  const prepareRet = listeners.get("cua/operation-prepare")?.({
    method: "typeText",
    windowId: "win-101",
    input: { type: "text", text: "TopSecretToken99" },
  });
  assert.equal(prepareRet, undefined);

  resolveFinished({ windowId: "win-101" });

  // Wait briefly for Unix socket flush
  const deadline = Date.now() + 2000;
  while (received.length < 3 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }

  assert.ok(
    received.some((m) => m.type === "cua_submit" && m.token === "obs-token-123" && m.method === "click")
  );
  const prepMsg = received.find((m) => m.type === "cua_prepare");
  assert.ok(prepMsg, "cua_prepare must be delivered");
  assert.deepEqual(prepMsg.input, { type: "text", length: 16 });
  assert.equal(JSON.stringify(prepMsg).includes("TopSecret"), false);
  assert.ok(received.some((m) => m.type === "cua_finish" && m.windowId === "win-101"));
});

test("ComputerUseMonitorHub aggregates steps, normalizes coordinates, tracks grants, and handles emergency stop", async () => {
  const pushedSnapshots: unknown[] = [];
  const fakeRuntime = {
    dataDir: tmpdir(),
    mainWindow: {
      isDestroyed: () => false,
      isFocused: () => true,
      on: () => {},
      webContents: {
        isDestroyed: () => false,
        send: (_channel: string, payload: unknown) => pushedSnapshots.push(payload),
      },
    },
    configStore: { listPlugins: async () => [] },
  } as unknown as MainRuntime;

  const revokedKeys: string[] = [];
  const ks = new ComputerUseKillSwitch();
  const hub = new ComputerUseMonitorHub(fakeRuntime, ks, async (appKey) => {
    revokedKeys.push(appKey);
  });

  try {
    assert.equal(classifyCuaActionCategory("click"), "pointer");
    assert.equal(classifyCuaActionCategory("pressKey"), "keyboard");
    assert.equal(classifyCuaActionCategory("screenshot"), "screenshot");
    assert.equal(classifyCuaActionCategory("listWindows"), "window");
    assert.ok(formatCuaMethodLabel("getState", "备忘录").includes("备忘录"));
    assert.ok(formatKeyChordDisplay("v", ["command"]).includes("V"));

    hub.onRunActivity("sess-1", "start", "整理备忘录");
    hub.onObserverSubmit("sess-1", {
      opId: "op-1",
      method: "click",
      target: { appId: "/System/Applications/Notes.app", appName: "备忘录", windowId: "w-1" },
    });
    hub.onObserverPrepare("sess-1", {
      method: "click",
      windowId: "w-1",
      input: {
        type: "pointer",
        x: 640,
        y: 400,
        gesture: { kind: "click", count: 1, holdMs: 30 },
      },
    });

    let snap = hub.getSnapshot();
    assert.equal(snap.phase, "running");
    assert.equal(snap.activeWindowId, "w-1");
    assert.equal(snap.windows.length, 1);
    assert.equal(snap.steps.length, 1);
    assert.ok(snap.pointerCue);
    assert.equal(snap.pointerCue.normX, 0.5);
    assert.equal(snap.pointerCue.normY, 0.5);

    hub.onObserverPrepare("sess-1", {
      method: "typeText",
      windowId: "w-1",
      input: { type: "text", length: 12 },
    });
    snap = hub.getSnapshot();
    assert.equal(snap.keyCue?.badge, "12 字 · 已脱敏");

    hub.onPendingAuth("sess-1", {
      sessionId: "sess-1",
      appName: "日历",
      appKey: "日历",
      summary: "请求读取日历窗口",
      highRiskOnceOnly: false,
      requestedAt: Date.now(),
    });
    assert.equal(hub.getSnapshot().phase, "pending_auth");

    hub.onAuthResolved("sess-1", "日历", "日历", true, "session");
    snap = hub.getSnapshot();
    assert.equal(snap.phase, "running");
    assert.equal(snap.pendingAuth, null);
    assert.equal(snap.sessionGrants.length, 1);
    assert.equal(snap.sessionGrants[0]?.appName, "日历");

    await hub.revokeSessionGrant("日历");
    assert.deepEqual(revokedKeys, ["日历"]);
    assert.equal(hub.getSnapshot().sessionGrants.length, 0);

    hub.onEmergencyStop();
    snap = hub.getSnapshot();
    assert.equal(snap.phase, "stopped");
    assert.equal(snap.pointerCue, null);
    assert.ok(pushedSnapshots.length >= 4);

    // Dismissing after finished/stopped must immediately clear monitor back to idle
    const prevRunId = snap.runId ?? 0;
    hub.dismissMonitor();
    snap = hub.getSnapshot();
    assert.equal(snap.phase, "idle");
    assert.equal(snap.windows.length, 0);
    assert.equal(snap.steps.length, 0);

    // Starting a new run increments runId and ignores dismiss while actively running
    hub.onRunActivity("sess-1", "start", "新一轮桌面操控");
    snap = hub.getSnapshot();
    assert.equal(snap.phase, "running");
    assert.ok((snap.runId ?? 0) > prevRunId);
    hub.dismissMonitor();
    assert.equal(hub.getSnapshot().phase, "running");

    // Ending run transitions to done, then dismiss clears cleanly to idle
    hub.onRunActivity("sess-1", "end");
    assert.equal(hub.getSnapshot().phase, "done");
    hub.dismissMonitor();
    assert.equal(hub.getSnapshot().phase, "idle");
  } finally {
    hub.dispose();
    ks.dispose();
  }
});
