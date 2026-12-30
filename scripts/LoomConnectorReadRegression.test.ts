import assert from "node:assert/strict";
import test from "node:test";
import { join, resolve } from "node:path";
import type { McpServerConfig, PluginManifest } from "../packages/shared/src/PluginMarketplaceTypes.js";
import { connectorReadGrantSchema } from "../packages/shared/src/ConnectorReadTypes.js";
import {
  connectorChanges,
  grantForBinding,
  inspectConnectorReads,
  listConnectorReads,
  readConnector,
} from "../apps/desktop/src/CoreConnectors.js";
import { Session, type ConnectorHost } from "../apps/desktop/src/CoreConnectorSession.js";
import { program } from "../apps/desktop/src/CoreConnectorProcess.js";
import type { ReadPage } from "../packages/context-loom/src/core/Contracts.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { runLoom } from "../packages/context-loom/src/lite/LoomUnderstand.js";
import type { Access, ReadSession } from "../apps/desktop/src/CoreAccess.js";
import type { HostJob } from "../apps/desktop/src/CoreReadSession.js";
import { collectLiteSources, readingsLite } from "../apps/desktop/src/LiteSources.js";
import { isolatedRoot, noon, owner } from "./fixtures/CoreSamples.js";

const live = () => new AbortController().signal;
const fixture = resolve("scripts/fixtures/ConnectorReadServer.mjs");
const stdio = (id: string): McpServerConfig => ({
  id,
  name: "同名服务",
  enabled: true,
  source: "user",
  transport: "stdio",
  command: process.execPath,
  args: [fixture],
  env: { VELOOM_FIXTURE_AT: "2026-12-08T03:00:00.000Z" },
});
function host(dataDir: string, servers: McpServerConfig[], plugins: PluginManifest[] = []): ConnectorHost {
  return {
    dataDir,
    bundledPluginsDir: resolve("plugins"),
    extensionConnections: new AbortController(),
    configStore: {
      async listPlugins() {
        return plugins;
      },
      async listMcpServers() {
        return servers;
      },
      async listMcpServersForRead() {
        return servers;
      },
    },
  };
}
async function inspect(runtime: ConnectorHost, id: string) {
  const { options } = await listConnectorReads(runtime);
  const choice = options.find((o) => o.label.includes(id));
  assert.ok(choice?.inspect, JSON.stringify(options));
  const inspected = await inspectConnectorReads(runtime, choice.instance, live());
  const grant = inspected[0]?.grant;
  assert.ok(grant, JSON.stringify(inspected));
  return grant;
}
test("a workspace CLI with chat instructions alone is not a background source", async (t) => {
  const workspace: PluginManifest = {
    id: "tool.workspace",
    name: "workspace",
    version: "1",
    description: "",
    enabled: true,
    bundled: true,
    category: "workspace",
    path: "/p",
    skillsCount: 1,
    mcpServersCount: 0,
    cli: { command: "tool" },
  };
  const runtime = host(isolatedRoot(t), [], [workspace]);
  assert.deepEqual((await listConnectorReads(runtime)).options, []);
  workspace.senseSources = [{ senseId: "tasks", label: "Tasks", argsTemplate: ["list"] }];
  assert.equal((await listConnectorReads(runtime)).options[0].pluginKey, "veloom:tool.workspace");
});
test("C stdio grants bind the original tool to one instance, give opaque changes, replay through S0 and never probe other instances", async (t) => {
  const servers = [stdio("first"), stdio("second")];
  servers[1].args = [join(isolatedRoot(t), "must-not-start.mjs")];
  const runtime = host(isolatedRoot(t), servers);
  const first = await inspect(runtime, "first");
  const catalog = (await listConnectorReads(runtime)).options;
  assert.deepEqual(
    catalog.map((o) => o.pluginKey),
    ["mcp:first", "mcp:second"]
  );
  assert.equal("pluginKey" in first, false);
  assert.equal(first.tool, "records.list");
  assert.equal(first.account, "fixture-user");
  assert.equal(connectorReadGrantSchema.safeParse({ ...first, argv: ["anything"] }).success, false);
  const { bindings, options } = await listConnectorReads(runtime, [first]);
  assert.equal(bindings.length, 1);
  const [binding] = bindings;
  assert.deepEqual(grantForBinding(binding, [first]), first);
  assert.throws(() => grantForBinding({ ...binding, domain: "personal" }, [first]));
  assert.ok(options.find((o) => o.grant)?.events);
  const hints = await connectorChanges(runtime, binding, first, noon, live());
  assert.equal(hints.status, "complete", hints.reason);
  assert.equal(hints.changes.length, 1);
  assert.doesNotMatch(JSON.stringify(hints), /roster|名单|周南|fixture-user/);
  const now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const access = {
    enabled: true,
    auth: { revision: 1, engine: "test", selection: owner, bindings },
    options: { projects: [], chats: [] },
  } as unknown as Access;
  let inferCalls = 0;
  const run = async () => {
    const controller = new AbortController();
    const streams = new Map<string, AsyncIterator<ReadPage>>();
    const session = {
      token: "stdio-test",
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
              runtime,
              q.binding,
              grantForBinding(q.binding, [first]),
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
    const collected = await collectLiteSources(store, session);
    const before = inferCalls;
    const understood = await runLoom(store, {
      now,
      owner: owner.name,
      role: owner.role,
      rules: owner.rules,
      infer: async (req) => {
        inferCalls += 1;
        const m = JSON.parse(req.input).context.materials[0] as { id: string; text: string };
        return JSON.stringify({
          memoryOps: [
            {
              factKind: "decision",
              topicKey: "人才盘点",
              narrative: m.text,
              citations: [{ originalId: m.id }],
            },
          ],
          workOps: [],
        });
      },
    });
    assert.deepEqual(understood.issues, []);
    return { collected, calls: inferCalls - before };
  };
  const firstRun = await run();
  assert.deepEqual(firstRun.collected.gaps, []);
  const source = readingsLite(store, access)[0]!;
  assert.equal(source.status, "complete", source.gaps.join());
  assert.equal(source.received, 1);
  const stored = store.db.prepare("SELECT raw_text, locator FROM originals WHERE active=1").all() as Array<{
    raw_text: string;
    locator: string;
  }>;
  assert.equal(stored.length, 1);
  assert.match(stored[0]!.raw_text, /正式12人/);
  assert.match(stored[0]!.locator, /first.*records.list.*roster/);
  assert.equal((await run()).calls, 0);
  assert.deepEqual(await connectorChanges(runtime, binding, first, noon, live()), hints);
  servers[0].env!.VELOOM_FIXTURE_AT = "2026-12-08T02:00:00.000Z";
  assert.equal((await listConnectorReads(runtime, [first])).bindings.length, 0);
  await assert.rejects(readConnector(runtime, binding, first, noon, live()).next(), /已改变/);
});

test("C empty credentials, shell launch, masked secrets, extra environment and duplicate instances grant no capability", async (t) => {
  const missing = stdio("missing");
  missing.env = { KEY: "" };
  const masked = stdio("masked");
  masked.env = { APP_SECRET: "••••••••" };
  const injected = stdio("injected");
  injected.env = { NODE_OPTIONS: "--no-warnings" };
  const shell = { ...stdio("shell"), command: "/bin/sh", args: ["-c", "exit 0"] };
  const servers = [missing, masked, injected, shell, stdio("dupe"), stdio("dupe")];
  const runtime = host(isolatedRoot(t), servers);
  const { options } = await listConnectorReads(runtime);
  assert.equal(options.length, 5);
  for (const opt of options) {
    const result = await inspectConnectorReads(runtime, opt.instance, live());
    assert.ok(result[0].unavailable && !result[0].grant);
    assert.doesNotMatch(JSON.stringify(result), /--no-warnings|--eval|NODE_OPTIONS|••••|\/bin\/sh/);
  }
});

test("C interrupted authorization guards release the caller, byte and request caps permanently stop the current session", async () => {
  const controller = new AbortController();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const guard = new Session(controller.signal, () => pending);
  const waiting = guard.verify();
  controller.abort();
  const state = await Promise.race([
    waiting.catch(() => "cancelled"),
    new Promise((resolve) => setImmediate(() => resolve("stuck"))),
  ]);
  release();
  assert.equal(state, "cancelled");
  const bytes = new Session(live());
  assert.throws(() => bytes.take(9 * 1024 * 1024), /限制/);
  assert.throws(() => bytes.check(), /限制/);
  const calls = new Session(live());
  for (let i = 0; i < 64; i++) await calls.call(async () => "ok");
  await assert.rejects(
    calls.call(async () => "excess"),
    /限制/
  );
  assert.throws(() => calls.check(), /限制/);
});

test("C system utilities and command launchers are not MCP executables", {
  skip: process.platform === "win32",
}, async () => {
  // Static resolution only. No executable is started by this test.
  await assert.rejects(program("/usr/bin/true"));
  await assert.rejects(program("/usr/bin/xargs"));
});
