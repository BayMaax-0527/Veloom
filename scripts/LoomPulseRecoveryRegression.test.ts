import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { iso, type Binding } from "@veloom/context-loom/core/Contracts";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { createManual } from "@veloom/context-loom/lite/LoomConversation";
import { insertTurn } from "@veloom/context-loom/lite/LoomWork";
import { nextWake, publishDigest, reserveBanner } from "@veloom/context-loom/lite/LoomSchedule";
import { capture, workspace, owner, isolatedRoot, noon } from "./fixtures/CoreSamples.js";
import { deferred, runtime, DesktopLoom } from "./LoomCoreWorkerTestHarness.js";
import type { Access } from "../apps/desktop/src/CoreAccess.js";
import type { CoreWorkerClient } from "../apps/desktop/src/CoreWorkerClient.js";
import { LiteStateHost } from "../apps/desktop/src/LiteStateHost.js";
const { LiteAssistant } = await import("../apps/desktop/src/LiteAssistant.js");
const { CoreContinuity } = await import("../apps/desktop/src/CoreContinuity.js");
const { resolveRunFocus } = await import("../apps/desktop/src/LoomRunQueue.js");
const minute = 60000;
const connector: Binding = { ...workspace, category: "cli", source: "cli:demo", signals: false };
const source = connector.source;
async function setup(t: TestContext, bindings = [capture, connector]) {
  let time = Date.parse(noon);
  t.mock.method(Date, "now", () => time);
  const advance = (ms: number) => {
    time += ms;
  };
  const root = isolatedRoot(t);
  let host = new LiteStateHost(root);
  t.after(() => host.close());
  const seed = await host.call("auth");
  const auth = await host.call(
    "authorize",
    {
      ...seed,
      engine: "offline",
      automaticEngine: "offline",
      bindings,
      selection: {
        ...owner,
        automation: {
          events: true,
          cadence: "manual",
          notifications: false,
          independent: false,
          eventBatchLimit: 8,
        },
      },
    },
    seed.revision
  );
  const revision = auth.revision;
  const view = () => host.call("pulse", { op: "view", revision });
  const note = (object: string) =>
    host.call("pulse", {
      op: "note",
      reason: "capture",
      object,
      version: "1",
      source: capture.source,
      revision,
    });
  const signal = (review: "due" | "failed" | "recovered", id = source) =>
    host.call("pulse", {
      op: "probe",
      source: id,
      revision,
      set: {
        review,
        status: review === "recovered" ? "complete" : "limited",
        changes: [],
        nextProbeAt: iso(time + minute),
      },
    });
  const open = async (clock = false) => {
    const batch = clock ? { trigger: "event" as const, targets: [] } : (await view()).batch;
    assert.ok(batch);
    const startedAt = iso(time);
    const runId = String(time);
    const { cursor, charge } = await host.call("priorities", { runId, revision, ...batch, clock });
    return {
      charge,
      settle: (status?: "failed" | "complete", confirmed: string[] = []) =>
        host.call(
          "settled",
          {
            runId,
            startedAt,
            scopeRevision: revision,
            trigger: batch.trigger,
            stage: "S0",
            calls: [],
            issues: [],
            status: status === "complete" ? "completed" : "failed",
            sources: status
              ? batch.targets?.map((source) => ({ source, status, enqueuedAt: startedAt, pages: 1 }))
              : undefined,
          },
          cursor,
          { confirmed, clock }
        ),
    };
  };
  const reopen = async () => {
    await host.close();
    host = new LiteStateHost(root);
  };
  return {
    get host() {
      return host;
    },
    view,
    advance,
    note,
    signal,
    open,
    reopen,
    auth,
  };
}

for (const mode of ["missing", "due", "failed"] as const)
  test("无来源回执、重复到期与明确失败均按原批次退避 · " + mode, async (t) => {
    const h = await setup(t);
    await h.signal("failed");
    const runs: number[] = [];
    for (let tick = 1; tick <= 240; tick++) {
      h.advance(30000);
      const v = await h.view();
      if (v.batch) {
        runs.push(tick / 2);
        const batch = await h.open();
        assert.equal(batch.charge, runs.length === 1);
        await batch.settle(mode === "missing" ? undefined : "failed");
        if (runs.length === 1) await h.reopen();
      } else if (mode === "due" && v.poll.includes(source)) await h.signal("due");
    }
    assert.deepEqual(runs, [0.5, 30.5, 90.5]);
    assert.equal((await h.view()).status.eventQuota?.remaining, 7);
    await h.note("other");
    await h.signal("recovered");
    h.advance(21000);
    assert.deepEqual(new Set((await h.view()).batch?.targets), new Set([capture.source, source]));
    await (await h.open()).settle("complete", [capture.source, source]);
    assert.equal((await h.view()).status.waiting, 0);
    assert.equal((await h.view()).status.eventQuota?.remaining, 6);
  });

test("最后一批已记账后故障续采仍可运行，其他新事件继续等候额度", async (t) => {
  const h = await setup(t);
  for (let i = 0; i < 7; i++) {
    await h.note(String(i));
    h.advance(5 * minute);
    await (await h.open()).settle("complete");
  }
  await h.signal("failed");
  h.advance(5 * minute);
  await (await h.open()).settle();
  assert.equal((await h.view()).status.eventQuota?.remaining, 0);
  await h.note("later");
  h.advance(30 * minute);
  assert.deepEqual((await h.view()).batch?.targets, [source]);
  await (await h.open()).settle("complete", [source]);
  assert.equal((await h.view()).status.waiting, 1);
  assert.equal((await h.view()).batch, undefined);
});

test("续判失败独立退避，重启后不重复扣采集额度", async (t) => {
  const h = await setup(t);
  await h.signal("failed");
  h.advance(21000);
  await (await h.open()).settle("complete");
  const runs: number[] = [];
  for (let i = 5; i <= 40; i += 5) {
    h.advance(5 * minute);
    if ((await h.view()).retryJudgment) {
      runs.push(i);
      await (await h.open(true)).settle();
      await h.reopen();
    }
  }
  assert.deepEqual(runs, [5, 15, 35]);
  assert.equal((await h.view()).status.eventQuota?.remaining, 7);
  h.advance(35 * minute);
  assert.equal((await h.view()).retryJudgment, true);
  await h.note("other");
  await h.open(true);
  await h.host.call("cancel");
  h.advance(21000);
  assert.equal((await h.view()).retryJudgment, undefined);
  assert.deepEqual((await h.view()).batch?.targets, [capture.source]);
});

for (const op of ["cancel", "interruptRun"] as const)
  test("Lite 批次中止保留随后到达的变化 · " + op, async (t) => {
    const h = await setup(t);
    await h.signal("failed");
    h.advance(21000);
    await h.open();
    await h.signal("recovered");
    await h.note("new");
    await h.host.call(op);
    await h.reopen();
    h.advance(21000);
    assert.deepEqual(
      (await h.host.call("priorities")).sourceEvents?.map((e) => e.kind),
      op === "cancel" ? ["recovered"] : ["failed", "recovered"]
    );
    assert.deepEqual(new Set((await h.view()).batch?.targets), new Set([source, capture.source]));
    assert.equal((await h.view()).status.eventQuota?.remaining, 8);
    await h.host.call("cancel");
    assert.equal((await h.view()).status.waiting, 0);
  });

test("已连接列表与监听断开后重连不会挤掉其余到期来源", async (t) => {
  const bindings = Array.from({ length: 7 }, (_, i) => ({ ...connector, source: "cli:" + i }));
  const h = await setup(t, bindings);
  const poll = () => h.host.call("pulse", { op: "view", revision: h.auth.revision, connected: [] });
  const sampled = new Set<string>();
  for (let i = 0; i < 3; i++) {
    const { poll: ids } = await poll();
    assert.equal(ids.length, 3);
    for (const id of ids) {
      sampled.add(id);
      await h.host.call("pulse", {
        op: "probe",
        revision: h.auth.revision,
        source: id,
        set: { status: "complete", changes: [], listening: true, nextProbeAt: iso(Date.now() + 86400000) },
      });
    }
    h.advance(30000);
  }
  assert.equal(sampled.size, 7);
});

for (const fast of [true, false])
  test("普通积压或另一来源故障不能压住新入队材料 · " + fast, (t) => {
    const store = new LoomLiteDb(":memory:");
    t.after(() => store.close());
    const now = Date.now();
    const observed = now - (fast ? 90000 : 300000) - 1000;
    store.source({ source_id: "notice", category: "mail", collection_state: "active", access_tier: "full" });
    store.ingest({
      source_id: "notice",
      external_object: "one",
      version_stamp: "1",
      origin_class: "direct",
      locator: "报价",
      raw_text: "报价",
      observed_at: observed,
      occurred_at: observed,
      fast_wake: fast ? 1 : 0,
    });
    const assistant = Object.assign(Object.create(LiteAssistant.prototype), {
      store,
      retryAfter: observed + 30 * minute,
    });
    assert.equal(nextWake(store.db, undefined, true) - observed, fast ? 90000 : 300000);
    assert.deepEqual(assistant.due(), []);
  });

test("闹钟和简报同次发布时，普通限频不占用本人闹钟横幅", (t) => {
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const start = Date.now(),
    at = start + minute;
  insertTurn(store.db, "earlier", "work", "assistant_proactive", "普通汇报", start, []);
  assert.ok(reserveBanner(store, start, start));
  createManual(store, { op: "create", requestId: "alarm", title: "本人指定", dueAt: at }, start, {
    local: true,
  });
  const id = createManual(store, { op: "create", requestId: "daily", title: "普通汇总", dueAt: at }, start);
  store.db.prepare("UPDATE work_items SET origin='inferred' WHERE work_id=?").run(id);
  const ids: string[] = [];
  assert.equal(publishDigest(store, at, at, "08:01", ids), 2);
  assert.equal(ids.length, 2);
  assert.equal(
    reserveBanner(
      store,
      at,
      at,
      false,
      ids.filter((id) => !id.startsWith("alarm:"))
    ),
    undefined
  );
  const release = reserveBanner(store, at, at, false, ids);
  assert.ok(release);
  assert.equal(reserveBanner(store, at, at), undefined);
  const row = store.db.prepare("SELECT turn_id FROM agent_turns WHERE desktop_at=?").get(at);
  assert.ok(String(row?.turn_id).startsWith("alarm:"));
  release();
  assert.ok(reserveBanner(store, at, at));
});

for (const mode of ["merged", "fault"] as const)
  test("执行前批次合并重新排程，真实服务故障仍暂停 · " + mode, async (t) => {
    const { rt } = await runtime(t);
    const h = await setup(t);
    const access = { auth: h.auth, enabled: true, options: {} } as Access;
    const worker = h.host as unknown as CoreWorkerClient;
    const service = new CoreContinuity(rt, {
      access: async () => access,
      busy: () => false,
      notify: async () => {},
      pulse: (command) => h.host.call("pulse", command),
      run: async (trigger, targets, revision) => {
        if (mode === "fault") throw Error("unavailable");
        await h.note("later");
        h.advance(21000);
        await resolveRunFocus(worker, access, false, trigger, targets, revision);
        assert.fail("stale batch proceeded");
      },
    });
    t.after(() => service.close());
    await h.signal("due");
    h.advance(21000);
    await service.sync(access);
    await service["tick"]();
    assert.equal((await h.view()).status.running, mode === "merged");
    assert.equal((await h.view()).status.eventQuota?.remaining, 8);
    if (mode === "merged") assert.equal((await h.view()).batch?.targets?.length, 2);
  });

test("并发同步共用已核实状态，保存不推迟已有唤醒，关闭等待在途事件写入", async (t) => {
  const { rt } = await runtime(t);
  const h = await setup(t, [workspace, capture]);
  const access = { auth: h.auth, enabled: true, options: {} } as Access;
  const release = deferred(),
    recorded = deferred();
  let reads = 0;
  const service = new CoreContinuity(rt, {
    access: async () => access,
    busy: () => false,
    notify: async () => {},
    pulse: async (command) => {
      reads++;
      if (command.op === "note") await recorded.ready;
      else await release.ready;
      return h.host.call("pulse", command);
    },
    run: async () => assert.fail("unexpected run"),
  });
  t.after(() => service.close());
  const first = service.sync(access);
  let done = false;
  const second = service.sync(access).then(() => {
    done = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(done, false);
  release.done();
  await Promise.all([first, second]);
  assert.equal(reads, 1);
  assert.equal(service.status.running, true);
  service.nudgeWorkspace();
  const scheduled = service["timer"];
  h.advance(1000);
  service.nudgeWorkspace();
  assert.equal(service["timer"], scheduled);
  service.record("capture", "work", "one");
  let closed = false;
  const drain = service.close().then(() => {
    closed = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  recorded.done();
  await drain;
  assert.equal(service.status.running, false);
  assert.equal((await h.view()).status.waiting, 1);
});

test("桌面关闭等待已开始的 Loomi 对话退出后才关闭 Lite 存储", async (t) => {
  const { rt } = await runtime(t);
  const loom = new DesktopLoom(rt);
  const resume = deferred();
  const calls: string[] = [];
  Object.assign(loom, {
    assistant: {
      command: async () => {
        await resume.ready;
        calls.push("finished");
        return {};
      },
      cancel: () => calls.push("cancel"),
      close: () => calls.push("store closed"),
    },
  });
  const reading = loom.lite({ op: "view" });
  const closing = loom.close();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["cancel"]);
  resume.done();
  await Promise.all([reading, closing]);
  assert.deepEqual(calls, ["cancel", "finished", "store closed"]);
});

for (const op of ["cancel", "interruptRun", "failure"] as const)
  test("Lite 桌面采集的首次授权核验尚未返回时结算 · " + op, async (t) => {
    const { rt } = await runtime(t);
    const h = await setup(t);
    await h.signal("failed");
    h.advance(21000);
    const access = { auth: h.auth, enabled: true, options: { projects: [] } } as unknown as Access;
    const loom = new DesktopLoom(rt);
    const assistant = new LiteAssistant(
      rt,
      async () => access,
      () => {}
    );
    const entered = deferred(),
      release = deferred();
    const controller = new AbortController();
    const session = {
      access,
      token: "pending",
      controller,
      close: () => controller.abort(),
      handle: async () => {
        entered.done();
        await release.ready;
        controller.signal.throwIfAborted();
        throw Error("offline");
      },
    } as unknown as import("../apps/desktop/src/CoreAccess.js").ReadSession;
    Object.assign(loom, { connection: h.host, assistant, current: session });
    t.after(() => loom.close());
    const run = assistant.run(session, "event", h.host as unknown as CoreWorkerClient, [source]);
    await Promise.race([entered.ready, run.then(() => assert.fail("missing initial check"))]);
    if (op === "cancel") await loom.cancel();
    else if (op === "interruptRun") await loom["stopRun"]("interruptRun");
    release.done();
    const result = await run;
    assert.equal(result.status, op === "failure" ? "failed" : "cancelled");
    h.advance(30000);
    assert.equal((await h.view()).batch?.trigger, op === "interruptRun" ? "event" : undefined);
    assert.equal((await h.view()).status.waiting, op === "cancel" ? 0 : 1);
    assert.equal((await h.view()).status.eventQuota?.remaining, op === "failure" ? 7 : 8);
    if (op === "failure") {
      assert.deepEqual((await h.view()).poll, []);
      h.advance(30 * minute);
      assert.equal((await h.view()).batch?.trigger, "event");
    }
  });
