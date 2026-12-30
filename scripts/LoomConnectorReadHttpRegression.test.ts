import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { McpServerConfig } from "../packages/shared/src/PluginMarketplaceTypes.js";
import {
  connectorChanges,
  inspectConnectorReads,
  listConnectorReads,
  readConnector,
} from "../apps/desktop/src/CoreConnectors.js";
import { validateMcp } from "../apps/desktop/src/CoreConnectorMcp.js";
import type { ConnectorHost } from "../apps/desktop/src/CoreConnectorSession.js";
import type { ReadPage } from "../packages/context-loom/src/core/Contracts.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import type { Access, ReadSession } from "../apps/desktop/src/CoreAccess.js";
import type { HostJob } from "../apps/desktop/src/CoreReadSession.js";
import { collectLiteSources, readingsLite } from "../apps/desktop/src/LiteSources.js";
import { isolatedRoot, noon, owner } from "./fixtures/CoreSamples.js";

const live = () => new AbortController().signal;
const tool = (name: string) => ({
  name,
  annotations: { readOnlyHint: true, destructiveHint: false },
  _meta: { "io.veloom/read": { account: "org-A", metadataOnly: true } },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      from: { type: "string" },
      until: { type: "string" },
      cursor: { type: "string" },
      metadataOnly: { type: "boolean" },
    },
    required: ["from", "until"],
  },
});
const row = { id: "A", updatedAt: noon, version: "1" };
const root = "records.list";
const secret = "local-only-sentinel";
async function serve(t: TestContext, mode: "streamable" | "sse" = "streamable") {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const received: { path: string; auth: string | undefined; method: string | undefined }[] = [];
  const config = {
    tools: [tool(root)] as unknown[],
    version: "1",
    redirect: "",
    endpoint: "",
    error: false,
    hang: false,
    redirectOnCall: false,
    disconnect: false,
    unauthorized: false,
    changed: false,
    response: (args: Record<string, unknown>): unknown => ({
      items: [args.metadataOnly ? row : { ...row, text: "原始正文" }],
      hasMore: false,
    }),
  };
  let stream: ServerResponse | undefined;
  let cancelled = 0;
  const server = createServer(async (req, res) => {
    received.push({ path: req.url!, auth: req.headers.authorization, method: req.method });
    if (config.redirect) {
      res.writeHead(307, { Location: config.redirect });
      res.end();
      return;
    }
    if (req.method === "GET") {
      if (mode !== "sse") {
        res.writeHead(405);
        res.end();
        return;
      }
      stream = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: endpoint\ndata: " + (config.endpoint || "/messages?session=opaque") + "\n\n");
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { id, method, params } = JSON.parse(raw);
    let result: unknown;
    if (method === "initialize") {
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "same-service", version: config.version },
      };
    } else if (method === "tools/list") result = { tools: config.tools };
    else if (method === "tools/call") {
      calls.push(params);
      if (config.disconnect) {
        res.destroy();
        return;
      }
      if (config.unauthorized) {
        res.writeHead(401);
        res.end(secret);
        return;
      }
      if (config.changed && stream) {
        stream.write(
          "event: message\ndata: " +
            JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) +
            "\n\n"
        );
      }
      if (config.redirectOnCall) {
        res.writeHead(307, { Location: "/different" });
        res.end();
        return;
      }
      if (config.hang) {
        res.once("close", () => {
          cancelled++;
        });
        return;
      }
      result = config.error
        ? { isError: true, content: [{ type: "text", text: secret }] }
        : { content: [], structuredContent: config.response(params.arguments) };
    }
    if (id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    const json = JSON.stringify({ jsonrpc: "2.0", id, result });
    if (mode === "sse") {
      stream?.write("event: message\ndata: " + json + "\n\n");
      res.writeHead(202);
      res.end();
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(json);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  );
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const service: McpServerConfig = {
    id: "instance",
    name: "重名",
    enabled: true,
    source: "user",
    transport: "http",
    url: base + "/" + mode,
    httpMode: mode,
    headers: { Authorization: "Bearer " + secret },
  };
  let unseals = 0;
  const runtime: ConnectorHost = {
    dataDir: isolatedRoot(t),
    bundledPluginsDir: "",
    extensionConnections: new AbortController(),
    configStore: {
      async listPlugins() {
        return [];
      },
      async listMcpServers() {
        return [{ ...service, headers: { Authorization: "••••••••" } }];
      },
      async listMcpServersForRead() {
        unseals++;
        return [structuredClone(service)];
      },
    },
  };
  const choices = await listConnectorReads(runtime);
  assert.equal(received.length, 0);
  assert.equal(unseals, 0);
  const inspect = (signal = live()) => inspectConnectorReads(runtime, choices.options[0].instance, signal);
  const authorize = async () => {
    const options = await inspect();
    assert.doesNotMatch(JSON.stringify(options), new RegExp(secret));
    const grant = options.find((o) => o.grant?.tool === root)?.grant;
    assert.ok(grant, JSON.stringify(options));
    const { bindings } = await listConnectorReads(runtime, [grant]);
    const binding = bindings[0];
    assert.ok(binding);
    const read = (signal = live()) => readConnector(runtime, binding, grant, noon, signal);
    const collect = async () => {
      const result = [];
      for await (const p of read()) result.push(p);
      return result;
    };
    return {
      options,
      binding,
      grant,
      read,
      collect,
      events: () => connectorChanges(runtime, binding, grant, noon, live()),
    };
  };
  return { calls, received, authorize, inspect, base, config, service, runtime, cancelled: () => cancelled };
}

for (const mode of ["streamable", "sse"] as const) {
  test(
    "C " +
      mode +
      " checks exact read annotations, preserves original tool names and structured full bodies, supports explicit metadata only",
    async (t) => {
      const fixture = await serve(t, mode);
      fixture.config.tools.push(
        tool("records-list"),
        { ...tool("get_contacts"), annotations: {} },
        { ...tool("fetch_next"), annotations: { readOnlyHint: true, destructiveHint: true } },
        {
          ...tool("get_by_query"),
          inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        },
        tool("deleteAll")
      );
      const current = await fixture.authorize();
      assert.deepEqual(
        current.options.map((o) => o.grant?.tool),
        [root, "records-list"]
      );
      assert.equal(fixture.calls.length, 0);
      const hints = await current.events();
      assert.equal(hints.status, "complete", hints.reason);
      assert.ok(hints.changes.length && fixture.calls[0].arguments.metadataOnly === true);
      fixture.config.response = (args) =>
        args.cursor
          ? { items: [{ ...row, id: "B", text: "续页" }], hasMore: false }
          : { items: [{ ...row, text: "长".repeat(30000) }], nextCursor: "server-secret-cursor" };
      const result = await current.collect();
      assert.equal(result.length, 2);
      assert.ok(result[0].next && result[0].next === result[1].cursor);
      assert.equal(result[0].items[0].text.length, 30000);
      assert.ok(result[1].complete);
      assert.doesNotMatch(JSON.stringify(result), /server-secret-cursor|local-only-sentinel/);
      assert.ok(fixture.calls.every((call) => call.name === root && call.arguments.until === noon));
      assert.ok(fixture.received.every((r) => r.auth === "Bearer " + secret));
      assert.equal(
        (await current.events()).status,
        "limited",
        "a normal body must never become a metadata-only hint"
      );
    }
  );
}

test("C no unverified tool before or after version, annotation, account, duplicate name, credential or configuration change", async (t) => {
  const h = await serve(t);
  const scope = await h.authorize();
  h.config.version = "2";
  await assert.rejects(scope.collect(), /版本/);
  h.config.version = "1";
  for (const tools of [
    [tool(root), tool(root)],
    [{ ...tool(root), annotations: { readOnlyHint: false } }],
    [{ ...tool(root), _meta: { "io.veloom/read": { account: "org-B" } } }],
  ]) {
    h.config.tools = tools;
    await assert.rejects(scope.collect());
  }
  assert.equal(h.calls.length, 0);
  const requests = h.received.length;
  h.service.headers = { Authorization: "Bearer rotated" };
  await assert.rejects(scope.collect());
  assert.equal(h.received.length, requests);
  assert.deepEqual((await listConnectorReads(h.runtime, [scope.grant])).bindings, []);
  h.service.hasOAuthToken = true;
  h.service.hasAuthToken = false;
  assert.ok((await h.inspect())[0].unavailable);
  assert.equal(h.received.length, requests);
});

test("C redirects never forward credentials or retry tools including same-origin, cross-origin or negotiated SSE targets", async (t) => {
  const source = await serve(t);
  const other = await serve(t);
  const scope = await source.authorize();
  source.config.redirectOnCall = true;
  await assert.rejects(scope.collect());
  assert.equal(source.calls.length, 1);
  assert.ok(source.received.every((r) => r.path === "/streamable"));
  source.config.redirect = other.base + "/redirected";
  assert.ok((await source.inspect())[0].unavailable);
  const sse = await serve(t, "sse");
  sse.config.endpoint = other.base + "/sse";
  assert.ok((await sse.inspect())[0].unavailable);
  assert.equal(other.received.length, 0);
});

test("C HTTP service errors are redacted and interrupted reads release the request without publishing a page", async (t) => {
  const h = await serve(t);
  const scope = await h.authorize();
  h.config.error = true;
  await assert.rejects(scope.collect(), (e) => e instanceof Error && !e.message.includes(secret));
  h.config.error = false;
  h.config.hang = true;
  const controller = new AbortController();
  const wait = scope.read(controller.signal).next();
  try {
    for (let i = 0; i < 100 && h.calls.length < 2; i++) await delay(10);
    assert.equal(h.calls.length, 2);
  } finally {
    controller.abort();
  }
  await assert.rejects(wait);
  for (let i = 0; i < 100 && !h.cancelled(); i++) await delay(10);
  assert.equal(h.cancelled(), 1);
});

test("C timeout never retries or leaves a hanging HTTP read, then a fresh generation can resume", async (t) => {
  const h = await serve(t);
  const scope = await h.authorize();
  h.config.hang = true;
  await assert.rejects(scope.collect(), /超时/);
  for (let i = 0; i < 100 && !h.cancelled(); i++) await delay(10);
  assert.equal(h.cancelled(), 1);
  assert.equal(h.calls.length, 1);
  h.config.hang = false;
  assert.equal((await scope.collect())[0].complete, true);
});

test("C a rotation between pages invalidates the next request before transmission", async (t) => {
  const h = await serve(t);
  const scope = await h.authorize();
  h.config.response = () => ({ items: [{ ...row, text: "旧范围" }], nextCursor: "old" });
  const stream = scope.read();
  assert.equal((await stream.next()).value?.complete, false);
  h.service.headers = { Authorization: "Bearer different" };
  await assert.rejects(stream.next(), /改变/);
  assert.equal(h.calls.length, 1);
});

test("C incomplete or inconsistent result envelopes, counts, metadata and echoed credentials cannot enter evidence", async (t) => {
  const h = await serve(t);
  const scope = await h.authorize();
  for (const response of [
    { items: [], totalCount: 1 },
    { result: { success: false, items: [] } },
    { items: [], errors: ["unauthorized"] },
    { items: [], meta: { incomplete: true } },
    { items: [], pagination: { has_more: true } },
    { items: [{ ...row, text: secret }] },
    { items: [{ ...row, text: "外层" }], data: [] },
    { data: { items: [] }, result: { items: [row] } },
  ]) {
    h.config.response = () => response;
    await assert.rejects(
      scope.collect(),
      (error) => error instanceof Error && !error.message.includes(secret)
    );
  }
  h.config.response = () => ({ items: [{ ...row, snippets: [{ text: "非元数据" }] }] });
  assert.equal((await scope.events()).status, "limited");
  h.config.response = () => ({ items: [row], body: "额外内容" });
  assert.equal((await scope.events()).status, "limited");
  h.config.response = (args) =>
    args.cursor
      ? { items: [{ ...row, id: "B", text: "续页" }], total: 2, has_more: false }
      : { items: [{ ...row, text: "第一页" }], total: 2, has_more: true, page_token: "opaque" };
  assert.equal((await scope.collect())[1]?.complete, true);
});

test("C a positive public token flag cannot authorize an unsealed service with missing or masked credentials", async (t) => {
  const h = await serve(t);
  const remote = { ...h.service, url: "https://example.invalid/mcp", hasAuthToken: true };
  const rejected: Record<string, string>[] = [
    {},
    { Authorization: "Bearer " },
    { Authorization: "Bearer ••••••••" },
  ];
  for (const headers of rejected) {
    assert.throws(() => validateMcp({ ...remote, headers }));
  }
  assert.doesNotThrow(() => validateMcp({ ...remote, headers: {} }, true));
  assert.equal(h.received.length, 0);
});

test("C ambiguous input branches and optional operation selectors are not read capabilities", async (t) => {
  const h = await serve(t);
  h.config.tools = [
    { ...tool(root), inputSchema: { type: "object", anyOf: [{ required: ["method"] }, {}] } },
    { ...tool("read_info"), inputSchema: { type: "object", properties: { action: { type: "string" } } } },
  ];
  const options = await h.inspect();
  assert.equal(options.filter((o) => o.grant).length, 0);
  assert.equal(h.calls.length, 0);
});

test("C actual HTTP pages stop at the fresh-read budget, retain an unread tail and use the durable index on replay", async (t) => {
  const now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const h = await serve(t);
  const scope = await h.authorize();
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const access = {
    enabled: true,
    auth: { revision: 1, engine: "test", selection: owner, bindings: [scope.binding] },
    options: { projects: [], chats: [] },
  } as unknown as Access;
  h.config.response = (args) => {
    const page = Number(args.cursor ?? 1);
    const metadata = { ...row, id: "item-" + page };
    return {
      items: [args.metadataOnly ? metadata : { ...metadata, text: "阅件" + page }],
      nextCursor: page < 10 ? String(page + 1) : "",
      total: 10,
    };
  };
  const run = async () => {
    const controller = new AbortController();
    const streams = new Map<string, AsyncIterator<ReadPage>>();
    const session = {
      token: "http-budget",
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
            it = readConnector(h.runtime, q.binding, scope.grant, q.until, controller.signal, q.known ?? [])[
              Symbol.asyncIterator
            ]();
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
    return { collected, coverage: readingsLite(store, access)[0]! };
  };
  const limited = await scope.events();
  assert.equal(limited.status, "limited");
  assert.equal(limited.changes.length, 0);
  assert.equal(h.calls.length, 2);
  const { coverage: first } = await run();
  assert.equal(first.status, "partial", JSON.stringify(first));
  assert.ok(first.next);
  assert.equal(first.received, 8);
  assert.equal(h.calls.length, 10);
  const { coverage: second } = await run();
  assert.equal(second.status, "complete", JSON.stringify(second));
  assert.equal(second.received, 10);
  assert.equal(h.calls.length, 20);
  const third = await run();
  assert.equal(third.collected.added, 0);
  assert.equal(third.coverage.status, "complete");
  assert.equal(third.coverage.received, 10);
});

test("C disconnection, response 401 and tool announcements abort without retry, subsequent independent reads recover", async (t) => {
  const h = await serve(t);
  const scope = await h.authorize();
  h.config.disconnect = true;
  await assert.rejects(scope.collect());
  assert.equal(h.calls.length, 1);
  h.config.disconnect = false;
  h.config.unauthorized = true;
  await assert.rejects(scope.collect(), (error) => error instanceof Error && !error.message.includes(secret));
  assert.equal(h.calls.length, 2);
  h.config.unauthorized = false;
  assert.equal((await scope.collect())[0].complete, true);
  const other = await serve(t, "sse");
  const changing = await other.authorize();
  other.config.changed = true;
  await assert.rejects(changing.collect());
  assert.equal(other.calls.length, 1);
});

test("全部工具缺少只读声明时，名称和独立元数据字段均不能授权后台调用", async (t) => {
  const fixture = await serve(t);
  const read = await fixture.authorize();
  fixture.config.tools = [
    { ...tool(root), annotations: {} },
    { ...tool("list_readonly"), annotations: undefined },
  ];
  assert.ok((await fixture.inspect()).every((entry) => !entry.grant));
  await assert.rejects(read.collect());
  assert.equal(fixture.calls.length, 0);
});
