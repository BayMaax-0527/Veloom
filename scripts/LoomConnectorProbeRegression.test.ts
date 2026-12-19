import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { McpServerConfig } from "../packages/shared/src/PluginMarketplaceTypes.js";
import type { ConnectorReadGrant, ConnectorChangeSet } from "../packages/shared/src/ConnectorReadTypes.js";
import { key, type Original } from "../packages/context-loom/src/core/Contracts.js";
import {
  confirmConnectorCapture,
  connectorChanges,
  listConnectorReads,
  inspectConnectorReads,
  readConnector,
} from "../apps/desktop/src/CoreConnectors.js";
import type { ConnectorHost } from "../apps/desktop/src/CoreConnectorSession.js";
import { probeFor, type ProbeContext } from "../apps/desktop/src/CoreConnectorProbe.js";
import { noon, isolatedRoot } from "./fixtures/CoreSamples.js";

const paths = {
  itemsPath: "batch",
  idPath: "ref",
  timePath: "changed",
  versionPath: "rev",
  textPath: "body",
  nextCursorPath: "continuation",
};
const oneMinute = "2026-12-08T04:01:00.000Z";
async function setup(t: TestContext, mode: string) {
  const host: McpServerConfig = {
    id: "fixture",
    name: "fixture",
    enabled: true,
    source: "user",
    transport: "stdio",
    command: process.execPath,
    args: [resolve("scripts/fixtures/ConnectorWatchServer.mjs")],
    env: { VELOOM_WATCH_MODE: mode },
  };
  const rt: ConnectorHost = {
    dataDir: isolatedRoot(t),
    bundledPluginsDir: resolve("plugins"),
    configStore: {
      async listPlugins() {
        return [];
      },
      async listMcpServers() {
        return [host];
      },
      async listMcpServersForRead() {
        return [host];
      },
    },
  };
  const life = new AbortController();
  t.after(() => life.abort());
  const { options } = await listConnectorReads(rt);
  const [entry] = await inspectConnectorReads(rt, options[0].instance, life.signal);
  const grant = entry.grant!;
  assert.ok(grant, JSON.stringify(entry));
  const {
    bindings: [binding],
  } = await listConnectorReads(rt, [grant]);
  const published: ConnectorChangeSet<Original>[] = [];
  const context: ProbeContext = {
    listenerSignal: life.signal,
    revision: 1,
    quiet: false,
    eventQuota: { remaining: 2 },
    guardListener: async () => context.eventQuota,
    publish: async (set) => {
      published.push(set);
    },
  };
  const object = key(binding.source, "target");
  const prompts: string[] = [];
  const read = async (custom: object = {}, at = noon, auth: ConnectorReadGrant = grant) => {
    const pages = [];
    for await (const page of readConnector(
      rt,
      binding,
      auth,
      at,
      life.signal,
      [{ id: "known", object, version: "old" }],
      undefined,
      undefined,
      {
        events: { revision: context.revision, cadence: "daily", rules: "关注指定对象" },
        async complete(req) {
          prompts.push(req.input);
          return {
            text: JSON.stringify({
              mode: "list",
              minutes: 2,
              quietMinutes: 30,
              effects: [],
              paths,
              ...custom,
            }),
            reported: "mock",
          };
        },
      }
    ))
      pages.push(page);
    return pages;
  };
  const poll = (at = noon) =>
    connectorChanges(
      rt,
      binding,
      grant,
      at,
      new AbortController().signal,
      undefined,
      new Map(),
      undefined,
      context
    );
  return { rt, binding, grant, read, poll, life, context, published, object, prompts };
}

test("模型编排同一只读工具的自定义列表、版本与游标，静默重放只传客观信号，限定版本先采集", async (t) => {
  const h = await setup(t, "list");
  assert.equal((await h.poll()).review, "due");
  assert.equal((await h.read({ objects: [h.object], capture: [h.object] })).length, 2);
  h.context.eventQuota = { remaining: 0 };
  const limited = await h.poll();
  assert.equal(limited.status, "complete", limited.reason);
  assert.equal(limited.capture, undefined);
  assert.equal(limited.changes.length, 1);
  assert.doesNotMatch(JSON.stringify(limited), /confidential|cursor-hidden/);
  h.context.eventQuota = { remaining: 1 };
  h.context.quiet = true;
  const changed = await h.poll(oneMinute);
  assert.equal(changed.nextProbeAt, "2026-12-08T04:31:00.000Z");
  assert.deepEqual(
    changed.capture?.map((i) => i.text),
    ["confidential target"]
  );
  assert.deepEqual(
    changed.capture?.map(({ object, when, version }) => ({ object, when, version })),
    changed.changes
  );
  const retried = await h.poll(oneMinute);
  assert.deepEqual(retried.capture, changed.capture);
  confirmConnectorCapture(h.rt, h.binding, retried);
  const acknowledged = await h.poll(oneMinute);
  assert.equal(acknowledged.capture, undefined);
  assert.deepEqual(acknowledged.changes, changed.changes);
  assert.equal(h.prompts.length, 1);
  h.context.revision++;
  assert.equal((await h.poll(oneMinute)).review, "due");
});
test("计划严格拒绝命令、地址、未验证目标和订阅，低频复核到点才交还模型", async (t) => {
  const h = await setup(t, "list");
  for (const bad of [
    { argv: ["delete"] },
    { url: "https://example.invalid/" },
    { mode: "push" },
    { objects: ["b".repeat(32)] },
    { capture: [h.object] },
    { paths: { idPath: "__proto__.id" } },
    { paths: { versionPath: "body" } },
  ])
    await assert.rejects(h.read(bad));
  await h.read({ mode: "review", minutes: 180 });
  const early = await h.poll(oneMinute);
  assert.equal(early.review, undefined);
  assert.equal(early.nextProbeAt, "2026-12-08T07:00:00.000Z");
  const due = await h.poll("2026-12-08T07:00:00.000Z");
  assert.equal(due.review, "due");
  assert.equal(due.nextProbeAt, "2026-12-08T10:00:00.000Z");
  assert.equal(due.changes.length, 0);
  await h.read({ mode: "off" }, "2026-12-08T07:00:00.000Z");
  assert.equal((await h.poll("2026-12-08T07:01:00.000Z")).review, undefined);
});
test("字段失效记录缺口并唤醒重研，新方案使用更新后字段恢复", async (t) => {
  const h = await setup(t, "drift");
  await h.read();
  assert.equal((await h.poll()).changes.length, 2);
  const broken = await h.poll(oneMinute);
  assert.equal(broken.review, "failed");
  assert.equal(broken.status, "limited");
  await h.read({ paths: { ...paths, versionPath: "sequence" } }, oneMinute);
  assert.match(h.prompts[1], /sequence/);
  assert.doesNotMatch(h.prompts[1], /cursor-hidden|confidential/);
  assert.equal((await h.poll(oneMinute)).changes.length, 2);
});
test("访问历史和已读回执分别同意，撤销后拒绝继续读取，来源不改名", async (t) => {
  const h = await setup(t, "trace");
  await assert.rejects(h.read(), /已读/);
  await assert.rejects(h.read({}, noon, { ...h.grant, readEffects: ["markRead"] }), /访问记录/);
  const auth: ConnectorReadGrant = { ...h.grant, readEffects: ["markRead", "accessLog"] };
  const found = await listConnectorReads(h.rt, [auth]);
  assert.deepEqual(found.bindings, [h.binding]);
  assert.deepEqual(found.options.find((o) => o.grant)?.effects, ["accessLog", "markRead"]);
  assert.equal((await h.read({}, noon, auth)).length, 2);
  await assert.rejects(h.read(), /已读/);
});
test("MCP 原生资源只接收绑定 URI，断线触发重连补查，撤权停止订阅", async (t) => {
  const h = await setup(t, "push");
  const now = () => new Date().toISOString();
  const states: boolean[] = [];
  const tracked: Promise<void>[] = [];
  h.context.onListening = (active) => states.push(active);
  h.context.trackListener = (task) => {
    tracked.push(task);
    return task;
  };
  await h.read({ mode: "push" }, now());
  const watching = await h.poll(now());
  assert.ok(watching.listening, watching.reason);
  const probe = probeFor(h.rt, h.binding.source);
  assert.ok(probe.stop);
  for (let i = 0; i < 60 && !h.published.some((s) => s.review === "failed"); i++) await delay(50);
  assert.equal(h.published.filter((s) => s.status === "complete").length, 1, JSON.stringify(h.published));
  assert.equal(h.published.at(-1)?.review, "failed");
  assert.equal(probe.stop, undefined);
  assert.deepEqual(states, [true, false]);
  assert.equal(tracked.length, 2);
  await Promise.all(tracked);
  const resumed = await h.poll(now());
  assert.ok(resumed.listening);
  assert.equal(resumed.changes.length, 2);
  const before = h.published.length;
  h.life.abort();
  assert.equal(probe.stop, undefined);
  assert.deepEqual(states, [true, false, true, false]);
  await delay(250);
  assert.equal(h.published.length, before);
  await assert.rejects(h.poll(now()));
});

test("纯文本展示时生成的时间和编号不能充当稳定的变化信号", async (t) => {
  const h = await setup(t, "plaintext");
  await h.read({ paths: {} });
  const result = await h.poll();
  assert.equal(result.review, "failed");
  assert.deepEqual(result.changes, []);
  assert.match(result.reason ?? "", /低频复查/);
});

test("计划重建或订阅被拒时不残留已连接状态，主动关闭不报告故障", async (t) => {
  const now = () => new Date().toISOString();
  const h = await setup(t, "push");
  const states: boolean[] = [];
  h.context.onListening = (active) => states.push(active);
  await h.read({ mode: "push" }, now());
  await h.poll(now());
  h.context.revision++;
  assert.equal((await h.poll(now())).review, "due");
  assert.deepEqual(states, [true, false]);
  assert.ok(!h.published.some((item) => item.review === "failed"));

  const rejected = await setup(t, "reject");
  rejected.context.onListening = (active) => states.push(active);
  await rejected.read({ mode: "push" }, now());
  assert.equal((await rejected.poll(now())).review, "failed");
  assert.deepEqual(states, [true, false, false]);
  assert.equal(probeFor(rejected.rt, rejected.binding.source).stop, undefined);
});

test("监听回调失败会关闭连接，失败通知自身失败仍可重连", async (t) => {
  const h = await setup(t, "push");
  const states: boolean[] = [];
  const tasks: Promise<void>[] = [];
  h.context.onListening = (active) => states.push(active);
  h.context.trackListener = (task) => {
    tasks.push(task);
    return task;
  };
  h.context.publish = async () => {
    throw new Error("fixture unavailable");
  };
  const now = () => new Date().toISOString();
  await h.read({ mode: "push" }, now());
  await h.poll(now());
  for (let i = 0; i < 50 && tasks.length < 2; i++) await delay(50);
  assert.equal(tasks.length, 2);
  await Promise.allSettled(tasks);
  assert.deepEqual(states, [true, false]);
  assert.ok((await h.poll(now())).listening);
  assert.deepEqual(states, [true, false, true]);
});
