import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import "./LoomCoreWorkerTestHarness.js";
import { buildDesktopOverlayHtml } from "../apps/desktop/src/ComputerUseDesktopOverlay.js";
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
import { bindPoolEventSession, resolvePoolEventSession } from "../apps/desktop/src/MainRuntimeWorkspace.js";

const { clearComputerUseAppGrantState, evaluateComputerUseTargetPolicy, parseDshElicitationMessage } =
  await import("../apps/desktop/src/ComputerUseApprovalBridge.js");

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
  const dir = process.platform === "win32" ? null : await mkdtemp(join(tmpdir(), "vl-cua-obs-test-"));
  if (dir) {
    t.after(async () => {
      await moveToSystemTrash(dir);
    });
  }
  const sockPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\veloom-cua-obs-test-${process.pid}-${Date.now()}`
      : join(dir!, "obs.sock");
  const received: Array<Record<string, unknown>> = [];
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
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
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const prevEnv = {
    ep: process.env.VELOOM_CUA_BRIDGE_ENDPOINT,
    tok: process.env.VELOOM_CUA_OBSERVER_TOKEN,
    sid: process.env.VELOOM_CUA_SESSION_ID,
  };
  process.env.VELOOM_CUA_BRIDGE_ENDPOINT = sockPath;
  process.env.VELOOM_CUA_OBSERVER_TOKEN = "obs-token-123";
  process.env.VELOOM_CUA_SESSION_ID = "sess-obs-1";
  t.after(() => {
    if (prevEnv.ep === undefined) delete process.env.VELOOM_CUA_BRIDGE_ENDPOINT;
    else process.env.VELOOM_CUA_BRIDGE_ENDPOINT = prevEnv.ep;
    if (prevEnv.tok === undefined) delete process.env.VELOOM_CUA_OBSERVER_TOKEN;
    else process.env.VELOOM_CUA_OBSERVER_TOKEN = prevEnv.tok;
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

test("parseDshElicitationMessage prioritizes explicit app names and blocks Apple Passwords without false positives", () => {
  const keyboardApp = parseDshElicitationMessage("Allow DeepSeek Harness to control Logi Options+ Keyboard?");
  assert.equal(keyboardApp.appName, "Logi Options+ Keyboard");
  assert.equal(keyboardApp.isPointerConsent, false);

  const systemInput = parseDshElicitationMessage(
    "Allow DeepSeek Harness to use physical mouse and keyboard system input?"
  );
  assert.equal(systemInput.appName, "系统物理键鼠输入");
  assert.equal(systemInput.isPointerConsent, true);

  for (const blockedApp of ["Passwords", "密码", "com.apple.Passwords", "Keychain Access"]) {
    const verdict = evaluateComputerUseTargetPolicy({ appName: blockedApp, appRules: [] });
    assert.equal(verdict.decision, "hard_block", `${blockedApp} must be hard blocked`);
  }

  // Ordinary browser prose mentioning password must NOT false-positive as Apple Passwords app
  const safariVerdict = evaluateComputerUseTargetPolicy({
    appName: "Safari",
    rawMessage: "Allow control Safari? 页面包含密码提示文案",
    appRules: [],
  });
  assert.equal(safariVerdict.decision, "prompt");
  assert.equal(safariVerdict.highRiskOnceOnly, false);

  const sysPrefVerdict = evaluateComputerUseTargetPolicy({
    appName: "com.apple.systempreferences",
    appRules: [],
  });
  assert.equal(sysPrefVerdict.decision, "prompt");
  assert.equal(sysPrefVerdict.highRiskOnceOnly, true);
});

test("bindPoolEventSession maps Loomi pool keys to live turn IDs and clearComputerUseAppGrantState purges cached approvals", async () => {
  const fakeRuntime = {
    liveSessions: new Map([["loomi-scope:live", { activeEventSessionId: "loomi:live-req" }]]),
    apiSessionApprovedPermissions: new Map([
      ["loomi-scope:abc", new Set(["cua_app::日历", "other_perm"])],
      ["chat-1", new Set(["cua_app::日历"])],
    ]),
    extensionConnections: new AbortController(),
  } as unknown as MainRuntime;

  const unbind = bindPoolEventSession(fakeRuntime, "loomi-scope:abc", "loomi:req-1");
  assert.equal(resolvePoolEventSession(fakeRuntime, "loomi-scope:abc"), "loomi:req-1");
  assert.equal(resolvePoolEventSession(fakeRuntime, "loomi-scope:live"), "loomi:live-req");
  assert.equal(resolvePoolEventSession(fakeRuntime, "chat-1"), "chat-1");

  // Re-binding turn 2 cleanly updates live mapping
  const unbind2 = bindPoolEventSession(fakeRuntime, "loomi-scope:abc", "loomi:req-2");
  assert.equal(resolvePoolEventSession(fakeRuntime, "loomi-scope:abc"), "loomi:req-2");
  // Old unbind must NOT clobber turn 2's binding
  unbind();
  assert.equal(resolvePoolEventSession(fakeRuntime, "loomi-scope:abc"), "loomi:req-2");
  unbind2();
  assert.equal(resolvePoolEventSession(fakeRuntime, "loomi-scope:abc"), "loomi-scope:abc");

  await clearComputerUseAppGrantState(fakeRuntime, "日历");
  assert.equal(fakeRuntime.apiSessionApprovedPermissions.get("loomi-scope:abc")?.has("cua_app::日历"), false);
  assert.equal(fakeRuntime.apiSessionApprovedPermissions.get("loomi-scope:abc")?.has("other_perm"), true);
  assert.equal(fakeRuntime.apiSessionApprovedPermissions.get("chat-1")?.has("cua_app::日历"), false);
});

test("Computer Use skill and lazy tool schema enforce background-first execution without unsolicited app.activate()", async () => {
  const { readFile } = await import("node:fs/promises");
  const { COMPUTER_USE_LAZY_TOOLS } = await import("../apps/desktop/src/ComputerUseRuntime.js");
  const skillText = await readFile("plugins/templates/computeruse/skills/computeruse-cli/SKILL.md", "utf8");
  assert.match(skillText, /默认全程后台静默操控/);
  assert.match(skillText, /app\.activate\(\)/);
  assert.match(skillText, /FOREGROUND_REQUIRED/);
  const runTool = COMPUTER_USE_LAZY_TOOLS.find((t) => t.name === "cua_run_code");
  assert.ok(runTool, "cua_run_code tool definition must exist");
  assert.match(runTool.description ?? "", /background by default/i);
  assert.match(runTool.description ?? "", /app\.activate\(\)/);
});

test("ComputerUseKillSwitch and MonitorHub hold steady across multi-step turns, preserve open popovers, and support idle grace", async () => {
  const fakeRuntime = {
    dataDir: tmpdir(),
    mainWindow: {
      isDestroyed: () => false,
      isFocused: () => true,
      on: () => {},
      webContents: { isDestroyed: () => false, send: () => {} },
    },
    configStore: { listPlugins: async () => [] },
  } as unknown as MainRuntime;

  const ks = new ComputerUseKillSwitch({ idleGraceMs: 40, doneHoldMs: 35 });
  const hub = new ComputerUseMonitorHub(fakeRuntime, ks, async () => {}, { idleGraceMs: 40 });

  try {
    let killedCount = 0;
    const turnOpts = { turnBound: true, turnSessionIds: ["pool-1", "turn-1"] };

    // Step 1 starts and completes rapidly within the same active turn
    ks.startActivity(
      "pool-1",
      "读取窗口结构",
      () => {
        killedCount += 1;
      },
      turnOpts
    );
    hub.onRunActivity("turn-1", "start", "读取窗口结构", turnOpts);
    const firstRunId = hub.getSnapshot().runId;

    ks.endActivity("pool-1");
    hub.onRunActivity("turn-1", "end");

    // Between rapid steps, top bar & kill-switch stay armed and PiP stays running without flashing done
    assert.equal(ks.isActive(), true);
    assert.equal(ks.isBarVisibleIntended(), true);
    assert.equal(hub.getSnapshot().phase, "running");

    // Step 2 starts inside the same turn without bumping runId
    ks.startActivity(
      "pool-1",
      "点击导出按钮",
      () => {
        killedCount += 1;
      },
      turnOpts
    );
    hub.onRunActivity("turn-1", "start", "点击导出按钮", turnOpts);
    assert.equal(hub.getSnapshot().runId, firstRunId);
    ks.endActivity("pool-1");
    hub.onRunActivity("turn-1", "end");

    // Open popover before turn ends: bar must NOT snap shut under the user's cursor
    ks.setPopoverOpenState(true);
    ks.onTurnEnded("turn-1");
    hub.onTurnEnded("turn-1");
    assert.equal(ks.isActive(), false);
    assert.equal(hub.getSnapshot().phase, "done");
    assert.equal(ks.isBarVisibleIntended(), true);

    await new Promise((r) => setTimeout(r, 55));
    // Still open because user has the grant popover expanded
    assert.equal(ks.isBarVisibleIntended(), true);
    ks.setPopoverOpenState(false);
    assert.equal(ks.isBarVisibleIntended(), false);
    assert.equal(ks.getBarState().phase, "idle");

    // Emergency stop during the inter-step thinking gap must still abort the turn immediately
    ks.startActivity(
      "pool-2",
      "输入表单",
      () => {
        killedCount += 1;
      },
      { turnBound: true, turnSessionIds: ["pool-2", "turn-2"] }
    );
    hub.onRunActivity("turn-2", "start", "输入表单", {
      turnBound: true,
      turnSessionIds: ["pool-2", "turn-2"],
    });
    ks.endActivity("pool-2");
    hub.onRunActivity("turn-2", "end");
    const aborted = await ks.trigger("hotkey");
    assert.equal(aborted, 1);
    assert.equal(killedCount, 1);
    assert.equal(ks.isBarVisibleIntended(), false);
    assert.equal(ks.getBarState().phase, "stopped");

    // Non-turn-bound fallback holds steady during idleGraceMs and hides after inactivity
    ks.startActivity("detached-1", "外部 CLI 操作", () => {});
    hub.onRunActivity("detached-1", "start", "外部 CLI 操作");
    ks.endActivity("detached-1");
    hub.onRunActivity("detached-1", "end");
    assert.equal(ks.isActive(), true);
    assert.equal(ks.isBarVisibleIntended(), true);
    assert.equal(hub.getSnapshot().phase, "running");

    await new Promise((r) => setTimeout(r, 65));
    assert.equal(ks.isActive(), false);
    assert.equal(ks.isBarVisibleIntended(), false);
    assert.equal(hub.getSnapshot().phase, "done");
  } finally {
    hub.dispose();
    ks.dispose();
  }
});

test("ComputerUseDesktopOverlay renders pure ambient rim mist without top-edge pill and honors reduced motion", () => {
  const url = buildDesktopOverlayHtml();
  assert.ok(url.startsWith("data:text/html;charset=utf-8,"));
  const html = decodeURIComponent(url.slice("data:text/html;charset=utf-8,".length));
  assert.match(html, /@property --mist-angle/);
  assert.match(html, /class="mist-glow"/);
  assert.match(html, /class="mist-rim"/);
  assert.match(html, /prefers-reduced-motion:reduce/);
  assert.match(html, /\.frame\.pending \.mist-rim/);
  assert.match(html, /\.frame\.done \.mist-rim/);
  assert.match(html, /\.frame\.stopped \.mist-rim/);
  assert.doesNotMatch(html, /class="tag"/);
  assert.doesNotMatch(html, /Veloom 操控中/);
  assert.match(html, /window\.__veloomCuaOverlayUpdate/);
});
