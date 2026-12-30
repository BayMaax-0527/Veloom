import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import type { PluginManifest } from "../packages/shared/src/PluginMarketplaceTypes.js";
import { hash, key, type ReadPage } from "../packages/context-loom/src/core/Contracts.js";
import {
  historicalConnector,
  connectorChanges,
  inspectConnectorReads,
  listConnectorReads,
  readConnector,
} from "../apps/desktop/src/CoreConnectors.js";
import { trustedIdentityPlugins } from "../apps/desktop/src/CoreConnectorCli.js";
import type { ConnectorHost } from "../apps/desktop/src/CoreConnectorSession.js";
import type { Access, ReadSession } from "../apps/desktop/src/CoreAccess.js";
import type { HostJob } from "../apps/desktop/src/CoreReadSession.js";
import { collectLiteSources, readingsLite } from "../apps/desktop/src/LiteSources.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { isolatedRoot, noon, owner } from "./fixtures/CoreSamples.js";

const live = () => new AbortController().signal;
type Trace = { args: string[]; leaked: boolean; pid: number };
async function setup(t: TestContext, custom = false) {
  const dataDir = isolatedRoot(t);
  const root = join(dataDir, "plugin-cli-runtime", "node_modules", ".bin");
  await mkdir(root, { recursive: true });
  const executable = join(root, "dws");
  await copyFile(resolve("scripts/fixtures/ConnectorReadCli.cjs"), executable);
  await chmod(executable, 0o700);
  const template = resolve("plugins/templates/dingtalk/plugin.json");
  const raw = JSON.parse(await readFile(template, "utf8"));
  let bundledPluginsDir = resolve("plugins");
  if (custom) {
    bundledPluginsDir = join(dataDir, "factory");
    const folder = join(bundledPluginsDir, "templates", "custom");
    await mkdir(folder, { recursive: true });
    const spec = raw.senseSources.find((s: { senseId: string }) => s.senseId === "group_messages");
    spec.metadataArgsTemplate = [...spec.argsTemplate, "--metadata-only"];
    raw.id = "test.extension";
    await writeFile(join(folder, "plugin.json"), JSON.stringify(raw));
  }
  const plugin: PluginManifest = {
    ...raw,
    enabled: true,
    bundled: false,
    path: join(dataDir, "plugin.json"),
    settings: { ...raw.settings, defaultGroupId: "team-a" },
  };
  const runtime: ConnectorHost = {
    dataDir,
    bundledPluginsDir,
    configStore: {
      async listPlugins() {
        return [plugin];
      },
      async listMcpServers() {
        return [];
      },
    },
  };
  const configure = (data: object = {}) => writeFile(join(root, "case.json"), JSON.stringify(data));
  const trace = async (): Promise<Trace[]> => {
    const raw = await readFile(join(root, "trace.jsonl"), "utf8").catch(() => "");
    return raw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  await configure();
  const { options } = await listConnectorReads(runtime);
  assert.equal(options.length, 1);
  assert.deepEqual(await trace(), []);
  const inspect = () => inspectConnectorReads(runtime, options[0].instance, live());
  async function grant(tool = "group_messages", account = "org:alice") {
    const choices = await inspect();
    const selected = choices.find((o) => o.grant?.account === account && o.grant.tool === tool)?.grant;
    assert.ok(selected, JSON.stringify(choices));
    const { bindings } = await listConnectorReads(runtime, [selected]);
    assert.equal(bindings.length, 1);
    const read = (signal = live(), guard?: () => void) =>
      readConnector(runtime, bindings[0], selected, noon, signal, [], guard);
    const collect = async () => {
      const pages: ReadPage[] = [];
      for await (const page of read()) pages.push(page);
      return pages;
    };
    return { binding: bindings[0], selected, read, collect };
  }
  return { plugin, runtime, inspect, configure, trace, grant };
}

test("C CLI exact shipped declarations isolate profiles, scope, cursor and user environment without opening an account at overview", async (t) => {
  const old = process.env.VELOOM_SHOULD_NOT_INHERIT;
  process.env.VELOOM_SHOULD_NOT_INHERIT = "other-secret";
  t.after(() => {
    if (old === undefined) delete process.env.VELOOM_SHOULD_NOT_INHERIT;
    else process.env.VELOOM_SHOULD_NOT_INHERIT = old;
  });
  const h = await setup(t);
  const first = await h.grant();
  const second = await h.grant("group_messages", "org:bob");
  const index = (await h.trace()).length;
  const { bindings } = await listConnectorReads(h.runtime, [
    first.selected,
    { ...second.selected, domain: "personal" },
  ]);
  assert.equal(bindings.length, 2);
  assert.equal(bindings[1].domain, "personal");
  assert.notEqual(bindings[0].source, bindings[1].source);
  const limited = await connectorChanges(h.runtime, first.binding, first.selected, noon, live());
  assert.equal(limited.status, "limited");
  assert.equal((await h.trace()).length, index);
  const pages = await first.collect();
  assert.equal(pages.length, 2);
  assert.equal(pages[0].complete, false);
  assert.ok(pages[0].next && pages[0].next === pages[1].cursor);
  assert.equal(pages[1].complete, true);
  assert.deepEqual(
    pages.flatMap((p) => p.items.map((i) => i.text)),
    ["账号 org:alice", "第二页"]
  );
  assert.doesNotMatch(JSON.stringify(pages), /opaque-page-secret|other-secret/);
  const trace = (await h.trace()).slice(index);
  assert.ok(trace.every((x) => !x.leaked && !x.args.includes("org:bob")));
  const calls = trace.filter((x) => x.args[0] === "chat");
  assert.equal(calls.length, 2);
  assert.ok(
    calls.every((x) => x.args.includes("team-a") && x.args.includes("org:alice") && x.args.includes(noon))
  );
  assert.ok(!calls[0].args.includes("--page-token") && calls[1].args.includes("opaque-page-secret"));
  assert.notEqual((await second.collect())[0].items[0].object, pages[0].items[0].object);
  h.plugin.settings!.defaultGroupId = "team-b";
  assert.equal((await listConnectorReads(h.runtime, [first.selected])).bindings.length, 0);
  await assert.rejects(first.collect(), /改变/);
});

test("C a template loaded through ConfigStore requires its group, excludes extra scopes and stops at plugin disable", async (t) => {
  const h = await setup(t);
  const store = new ConfigStore(join(h.runtime.dataDir, "config"), h.runtime.bundledPluginsDir);
  const { installedPluginId } = await store.installConnectorTemplate("dingtalk", "veloom.connector.dingtalk");
  h.runtime.configStore = store;
  await store.togglePlugin(installedPluginId, true);
  const initial = await h.inspect();
  assert.ok(initial.some((o) => o.grant?.tool === "todos"));
  assert.ok(!initial.some((o) => o.grant?.tool === "group_messages"));
  await store.updatePluginSetting(installedPluginId, "defaultGroupId", "team-a");
  const group = await h.grant();
  assert.equal((await group.collect())[1].complete, true);
  const at = (await h.trace()).length;
  await store.togglePlugin(installedPluginId, false);
  await assert.rejects(group.collect(), /停用/);
  assert.equal((await h.trace()).length, at);
});

test("C CLI rechecks version, account and positive auth, and rejects altered operations before activation", async (t) => {
  const h = await setup(t);
  const { collect } = await h.grant();
  for (const config of [{ user: "switched" }, { version: "9.9.9" }, { auth: "false" }, { auth: false }]) {
    await h.configure(config);
    await assert.rejects(collect());
  }
  assert.ok(!(await h.trace()).some((x) => x.args[0] === "chat"));
  const at = (await h.trace()).length;
  h.plugin.cli!.authProbe!.statusArgs = ["send"];
  assert.ok((await h.inspect())[0].unavailable);
  assert.equal((await h.trace()).length, at);
});

test("C changing a group setting invalidates that group without revoking independent tasks on the same account", async (t) => {
  const h = await setup(t);
  const group = await h.grant();
  const tasks = await h.grant("todos");
  h.plugin.settings!.defaultGroupId = "team-b";
  const listed = await listConnectorReads(h.runtime, [group.selected, tasks.selected]);
  assert.deepEqual(listed.bindings, [tasks.binding]);
  await assert.rejects(group.collect(), /改变/);
  assert.equal((await tasks.collect())[1].complete, true);
});

test("C CLI profile reassignment, hidden scope and expired authorization stop before the next command", async (t) => {
  const h = await setup(t);
  const entry = await h.grant();
  for (const config of [{ user: "switched" }, { auth: false }]) {
    await h.configure();
    const stream = entry.read();
    assert.equal((await stream.next()).value?.complete, false);
    const at = (await h.trace()).length;
    await h.configure(config);
    await assert.rejects(stream.next(), /账号|授权/);
    assert.equal((await h.trace()).slice(at).filter((row) => row.args[0] === "chat").length, 0);
  }
  await h.configure({ first: { messages: [{ messageId: "no-thread", createTime: noon, text: "缺群" }] } });
  const gap = (await entry.collect())[0];
  assert.equal(gap.complete, false);
  assert.equal(gap.items.length, 0);
});

test("C CLI errors, duplicate cursors, wrong scope and incomplete lists stay unread, with no untrusted switches or diagnostic disclosure", async (t) => {
  const h = await setup(t);
  const { collect } = await h.grant();
  const row = { messageId: "one", text: "正式内容", createTime: noon, conversationId: "team-a" };
  await h.configure({
    first: { messages: [row, { ...row, conversationId: "other" }, { messageId: "empty" }] },
  });
  const partial = (await collect())[0];
  assert.equal(partial.complete, false);
  assert.equal(partial.items.length, 1);
  await h.configure({
    second: { messages: [{ ...row, messageId: "second" }], nextPageToken: "opaque-page-secret" },
  });
  const repeat = await collect();
  assert.equal(repeat.length, 2);
  assert.equal(repeat[1].complete, false);
  assert.match(repeat[1].gaps.join(), /重复/);
  for (const first of [
    { messages: [], hasMore: true },
    { messages: [], nextPageToken: "--override" },
    {},
    { messages: [], partial: true },
  ]) {
    await h.configure({ first });
    await assert.rejects(collect());
  }
  assert.ok(!(await h.trace()).some((r) => r.args.includes("--override")));
  await h.configure({ error: "hidden-secret" });
  await assert.rejects(collect(), (e) => e instanceof Error && !e.message.includes("hidden-secret"));
});

test("C CLI detail must match item, numbered pages require closure, optional metadata never fetches bodies", async (t) => {
  const h = await setup(t, true);
  const minutes = await h.grant("minutes_mine");
  assert.equal((await minutes.collect())[0].items[0].text, "完整详情");
  for (const config of [{ other: "different" }, { item: "--other-flag" }]) {
    await h.configure(config);
    const page = (await minutes.collect())[0];
    assert.equal(page.complete, false);
    assert.equal(page.items.length, 0);
  }
  await h.configure();
  assert.ok(!(await h.trace()).some((r) => r.args.includes("--other-flag")));
  const numbered = await (await h.grant("todos")).collect();
  assert.deepEqual(
    numbered.map((page) => page.complete),
    [false, true]
  );
  const group = await h.grant();
  const hints = await connectorChanges(h.runtime, group.binding, group.selected, noon, live());
  assert.equal(hints.status, "complete", hints.reason);
  assert.equal(hints.changes.length, 1);
  assert.ok(
    (await h.trace()).filter((r) => r.args[0] === "chat").every((r) => r.args.includes("--metadata-only"))
  );
});

test("C CLI cancellation tears down the active child, and a rejected budget cannot start another read", async (t) => {
  const h = await setup(t);
  const entry = await h.grant();
  const count = (await h.trace()).length;
  await assert.rejects(
    entry
      .read(live(), () => {
        throw new Error("budget");
      })
      .next(),
    /预算/
  );
  assert.equal((await h.trace()).length, count);
  await h.configure({ hang: true });
  const controller = new AbortController();
  const attempt = entry.read(controller.signal).next();
  let child: number | undefined;
  try {
    // The four identity probes run in separate processes before the hung read.
    // Wait for each fixture readiness signal before timing the chat command itself.
    for (const [i, expected] of ["--version", "profile", "auth", "auth"].entries()) {
      let probe: Trace | undefined;
      for (let n = 0; n < 80 && !probe; n++) {
        await delay(25);
        probe = (await h.trace())[count + i];
      }
      assert.equal(probe?.args[0], expected);
    }
    for (let i = 0; i < 80 && !child; i++) {
      await delay(25);
      child = (await h.trace()).slice(count).find((r) => r.args[0] === "chat")?.pid;
    }
    assert.ok(child);
  } finally {
    controller.abort();
  }
  await assert.rejects(attempt, /取消/);
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(child, 0);
    } catch (e) {
      assert.equal((e as NodeJS.ErrnoException).code, "ESRCH");
      return;
    }
    await delay(20);
  }
  assert.fail("cancelled CLI did not exit");
});

test("C a big CLI detail batch retains the verified subset, resumes by version and re-reads a changed detail", async (t) => {
  const now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const h = await setup(t);
  const scope = await h.grant("minutes_mine");
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const access = {
    enabled: true,
    auth: { revision: 1, engine: "test", selection: owner, bindings: [scope.binding] },
    options: { projects: [], chats: [] },
  } as unknown as Access;
  const run = async () => {
    const controller = new AbortController();
    const streams = new Map<string, AsyncIterator<ReadPage>>();
    const session = {
      token: "cli-batch",
      access,
      controller,
      async handle(job: HostJob) {
        const q = job.query;
        if (q.kind === "check") return;
        if (q.kind === "release") {
          const it = streams.get(q.source);
          streams.delete(q.source);
          await it?.return?.(undefined);
          return;
        }
        if (q.kind === "pull") {
          let it = streams.get(q.binding.source);
          if (!it) {
            it = readConnector(
              h.runtime,
              q.binding,
              scope.selected,
              q.until,
              controller.signal,
              q.known ?? []
            )[Symbol.asyncIterator]();
            streams.set(q.binding.source, it);
          }
          const next = await it.next();
          if (next.done) {
            streams.delete(q.binding.source);
            return null;
          }
          if (!next.value.next) {
            streams.delete(q.binding.source);
            await it.return?.(undefined);
          }
          return next.value;
        }
        return undefined;
      },
    } as unknown as ReadSession;
    await collectLiteSources(store, session);
    return readingsLite(store, access)[0]!;
  };
  await h.configure({ minutes: 21 });
  const first = await run();
  assert.equal(first.status, "partial", JSON.stringify(first));
  assert.ok(first.received > 0 && first.received < 21);
  const details = async () => (await h.trace()).filter((r) => r.args[0] === "minutes" && r.args[1] === "get");
  assert.equal((await details()).length, first.received);
  const second = await run();
  assert.equal(second.status, "complete", JSON.stringify(second));
  assert.equal(second.received, 21);
  assert.equal((await details()).length, 21);
  await h.configure({ minutes: 21, replace: "task-2" });
  const third = await run();
  assert.equal(third.status, "complete", JSON.stringify(third));
  const calls = await details();
  assert.equal(calls.length, 22);
  assert.ok(calls.at(-1)?.args.includes("task-2"));
});

test("Historical connector review contacts the one versioned read-only detail, never repeats a listing", async (t) => {
  const h = await setup(t);
  const scope = await h.grant("minutes_mine");
  await h.configure({ minutes: 2 });
  const [page] = await scope.collect();
  const original = page.items[0];
  const { object, version, when, text, stamp } = original;
  const { source, fingerprint } = scope.binding;
  assert.ok(stamp);
  const target = {
    source,
    object,
    version,
    when,
    stamp,
    start: 0,
    end: text.length,
    detailId: "task-0",
    digest: hash(text),
    origin: key(source, fingerprint, object, version),
  };
  const run = (input = target) =>
    historicalConnector(h.runtime, scope.binding, scope.selected, input, noon, live());
  const n = (await h.trace()).length;
  const verified = await run();
  assert.equal(verified.text, text);
  assert.equal(verified.version, version);
  await assert.rejects(run({ ...target, detailId: "task-1" }));
  await h.configure({ minutes: 2, replace: "task-0" });
  await assert.rejects(run());
  const calls = (await h.trace()).slice(n).filter((r) => r.args[0] === "minutes");
  assert.equal(calls.length, 2);
  assert.ok(calls.every((r) => r.args[1] === "get" && r.args.includes("task-0")));
});

test("技能只从宿主已核实的只读声明选取，账号由宿主绑定，技能文本与模型不得增加参数或群范围", async (t) => {
  const h = await setup(t);
  const path = join(h.runtime.dataDir, "Guide.md");
  await writeFile(path, "dws minutes +search\ndws chat +chat-messages --group team-b");
  h.runtime.configStore.listSkills = async () => [
    { path, name: "dingtalk-minutes", description: "dws minutes", scope: "global" },
  ];
  const scope = await h.grant("autonomous_skills");
  const pages = [];
  const at = (await h.trace()).length;
  for await (const page of readConnector(
    h.runtime,
    scope.binding,
    scope.selected,
    noon,
    live(),
    [],
    undefined,
    undefined,
    {
      async complete(request) {
        assert.ok(request.input.includes("Approved reads:"));
        const text = JSON.stringify({
          commands: [
            { commandIndex: 1, effects: [] },
            { commandIndex: 1, argv: ["minutes", "+search", "--extra"], effects: [] },
            { argv: ["chat", "+chat-messages", "--group", "team-b"], effects: [] },
            { argv: ["minutes", "+search", "--profile", "org:bob"], effects: [] },
          ],
        });
        return { text, reported: "mock" };
      },
    }
  ))
    pages.push(page);
  const calls = (await h.trace())
    .slice(at)
    .filter(({ args }) => !["profile", "auth", "--version"].includes(args[0]));
  assert.equal(calls.length, 1, JSON.stringify(pages));
  assert.deepEqual(calls[0].args.slice(0, 4), ["minutes", "+search", "--scope", "mine"]);
  assert.ok(calls[0].args.includes("org:alice"));
  assert.ok(!calls[0].args.includes("--extra"));
  await writeFile(path, "dws minutes +search\ndws todo list");
  assert.equal((await listConnectorReads(h.runtime, [scope.selected])).bindings.length, 0);
});

test("后台身份探测仅接受内置声明和安全配置的账号参数", async (t) => {
  const h = await setup(t);
  const allowed = await trustedIdentityPlugins(h.runtime, [h.plugin]);
  assert.equal(allowed.length, 1);
  assert.deepEqual(allowed[0].cli?.identityArgs, h.plugin.cli?.identityArgs);
  const altered = structuredClone(h.plugin);
  altered.cli!.identityArgs = ["unclassified"];
  const invalid = structuredClone(h.plugin);
  invalid.settings!.defaultProfile = "--unknown";
  const other = structuredClone(h.plugin);
  other.cli!.command = join(h.runtime.dataDir, "dws");
  await copyFile(allowed[0].cli!.command, other.cli!.command);
  assert.deepEqual(await trustedIdentityPlugins(h.runtime, [altered, invalid, other]), []);
  assert.deepEqual(await h.trace(), []);
});
