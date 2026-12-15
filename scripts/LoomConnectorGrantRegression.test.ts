import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ConfigStore, type McpOAuthGrant, type SecretCodec } from "../packages/config-store/src/Store.js";
import {
  connectorChanges,
  inspectConnectorReads,
  listConnectorReads,
  readConnector,
} from "../apps/desktop/src/CoreConnectors.js";
import { refreshRemoteMcpGrant } from "../apps/desktop/src/PluginOAuth.js";
import { isolatedRoot, noon } from "./fixtures/CoreSamples.js";

const codec: SecretCodec = {
  isAvailable: () => true,
  encrypt: (value) => Buffer.from(value).toString("base64"),
  decrypt: (value) => Buffer.from(value, "base64").toString(),
};
const live = () => new AbortController().signal;
const secret = /fixture-(?:access|refresh|manual|token)-|authorization|client_id|refresh_token|\/oauth\//i;
const tool = "listed.records";
type Refresh = (grant: McpOAuthGrant, signal?: AbortSignal) => Promise<McpOAuthGrant>;

async function setup(t: TestContext, freeze = true) {
  const dataDir = isolatedRoot(t);
  const bundledPluginsDir = join(dataDir, "builtin");
  const config = join(dataDir, "config");
  let time = Date.now();
  if (freeze) t.mock.method(Date, "now", () => time);
  const state = {
    authStatus: 200,
    account: "A",
    version: "1",
    hang: false,
    redirect: "",
    closed: 0,
    paging: false,
  };
  const refreshes: {
    id: string;
    credential: string | null;
    client: string | null;
    resource: string | null;
    extra: boolean;
  }[] = [];
  const requests: { path: string; auth: string; method: string }[] = [];
  const server = createServer(async (req, res) => {
    const path = req.url!;
    const answer = (data: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    let body = "";
    for await (const chunk of req) body += chunk;
    if (path.startsWith("/oauth/")) {
      const form = new URLSearchParams(body);
      const id = path.slice(7);
      refreshes.push({
        id,
        credential: form.get("refresh_token"),
        client: form.get("client_id"),
        resource: form.get("resource"),
        extra: Boolean(req.headers.authorization || req.headers.cookie || req.headers["x-tenant"]),
      });
      if (state.hang) {
        res.once("close", () => {
          state.closed++;
        });
        return;
      }
      if (state.redirect) {
        res.writeHead(307, { Location: state.redirect });
        res.end();
        return;
      }
      if (state.authStatus !== 200) {
        answer(
          { error: state.authStatus === 400 ? "invalid_grant" : "fixture-token-hidden" },
          state.authStatus
        );
        return;
      }
      answer({
        access_token: "fixture-access-" + id + "-" + refreshes.length,
        refresh_token: "fixture-refresh-" + id + "-" + refreshes.length,
        expires_in: 120,
        token_type: "Bearer",
      });
      return;
    }
    if (req.method === "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    const { id, method, params } = JSON.parse(body);
    requests.push({ path, method, auth: req.headers.authorization ?? "" });
    if (id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    let result: unknown;
    if (method === "initialize")
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "test-mcp", version: state.version },
      };
    if (method === "tools/list")
      result = {
        tools: [
          {
            name: tool,
            annotations: { readOnlyHint: true },
            _meta: {
              "io.veloom/read": {
                ...(state.account ? { account: state.account } : {}),
                metadataOnly: true,
              },
            },
            inputSchema: {
              type: "object",
              properties: {
                from: { type: "string" },
                until: { type: "string" },
                metadataOnly: { type: "boolean" },
                cursor: { type: "string" },
              },
            },
          },
        ],
      };
    if (method === "tools/call") {
      const row = { id: "record", updatedAt: noon, version: "1" };
      const item = params.arguments.metadataOnly ? row : { ...row, text: "业务原件" };
      result = {
        content: [],
        structuredContent: {
          account: state.account,
          items: [item],
          ...(state.paging ? { nextCursor: "opaque" } : { hasMore: false }),
        },
      };
    }
    answer({ jsonrpc: "2.0", id, result });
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
  const refresh: Refresh = (grant, signal) => refreshRemoteMcpGrant(grant, fetch, signal);
  const create = (callback: Refresh = refresh, secrets = codec) =>
    new ConfigStore(config, bundledPluginsDir, secrets, callback);
  const store = create();
  const runtime = { dataDir, bundledPluginsDir, configStore: store };
  const grantFor = (id: string): McpOAuthGrant => ({
    accessToken: "fixture-access-" + id,
    refreshToken: "fixture-refresh-" + id,
    resource: base + "/" + id,
    tokenEndpoint: base + "/oauth/" + id,
    clientId: "reader-" + id,
    expiresAt: time + 120_000,
  });
  const login = async (id: string, grant = grantFor(id)) =>
    store.setMcpOAuthGrant(id, grant, await store.getMcpAuthBinding(id));
  for (const id of ["alpha", "beta"]) {
    await store.upsertMcpServer({
      id,
      name: id,
      transport: "http",
      url: base + "/" + id,
      enabled: true,
      headers: { "X-Tenant": id, authorization: "Bearer fixture-manual-" + id },
    });
    await login(id);
  }
  const inspect = async (id: string, signal = live()) => {
    const { options } = await listConnectorReads(runtime);
    const selected = options.find((o) => o.label === id);
    assert.ok(selected);
    return inspectConnectorReads(runtime, selected.instance, signal);
  };
  const authorize = async (id = "alpha") => {
    const options = await inspect(id);
    const grant = options.find((o) => o.grant?.tool === tool)?.grant;
    assert.ok(grant, JSON.stringify(options));
    const catalog = () => listConnectorReads(runtime, [grant]);
    const [binding] = (await catalog()).bindings;
    assert.ok(binding);
    const read = async (signal = live(), guard?: () => void) => {
      const pages = [];
      for await (const page of readConnector(runtime, binding, grant, noon, signal, [], guard))
        pages.push(page);
      return pages;
    };
    return {
      binding,
      grant,
      catalog,
      read,
      events: () => connectorChanges(runtime, binding, grant, noon, live()),
    };
  };
  const saved = async (id = "alpha") => {
    const text = await readFile(join(config, "mcp-tokens.json"), "utf8");
    assert.doesNotMatch(text, /fixture-(?:access|refresh|manual)-/);
    const entry = JSON.parse(text).tokens[id];
    if (!entry?.secret) return;
    return JSON.parse(codec.decrypt(entry.secret.slice("enc:v1:".length))) as McpOAuthGrant;
  };
  const expire = (ms = 130_000) => {
    time += ms;
  };
  return {
    base,
    state,
    expire,
    store,
    create,
    runtime,
    refresh,
    login,
    grantFor,
    requests,
    refreshes,
    inspect,
    authorize,
    saved,
    calls: () => requests.filter((r) => r.method === "tools/call"),
  };
}

test("C OAuth overview remains offline after expiry; only the selected read renews and retains the exact scope", async (t) => {
  const h = await setup(t);
  const scope = await h.authorize();
  const count = h.requests.length;
  h.expire();
  const list = await scope.catalog();
  assert.deepEqual(list.bindings, [scope.binding]);
  assert.equal(h.refreshes.length, 0);
  assert.equal(h.requests.length, count);
  await assert.rejects(
    scope.read(live(), () => {
      throw new Error("budget");
    })
  );
  assert.equal(h.refreshes.length, 0);
  const pages = await scope.read();
  assert.equal(pages[0].items[0].text, "业务原件");
  assert.deepEqual(h.refreshes, [
    {
      id: "alpha",
      credential: "fixture-refresh-alpha",
      client: "reader-alpha",
      resource: h.base + "/alpha",
      extra: false,
    },
  ]);
  assert.equal(h.calls()[0].auth, "Bearer fixture-access-alpha-1");
  assert.equal((await h.saved())?.refreshToken, "fixture-refresh-alpha-1");
  assert.equal((await h.saved("beta"))?.accessToken, "fixture-access-beta");
  assert.deepEqual((await scope.catalog()).bindings, [scope.binding]);
  assert.deepEqual((await h.authorize()).grant, scope.grant);
  h.expire();
  const event = await scope.events();
  assert.equal(event.status, "complete", event.reason);
  assert.equal(h.refreshes[1]?.credential, "fixture-refresh-alpha-1");
  assert.doesNotMatch(JSON.stringify([list, pages, event, await scope.catalog()]), secret);
});

test("C OAuth a manual authorization header cannot impersonate a locked, revoked or expired user", async (t) => {
  const h = await setup(t);
  const scope = await h.authorize();
  h.runtime.configStore = h.create(h.refresh, { ...codec, isAvailable: () => false });
  const locked = await h.runtime.configStore.listMcpServersForRead();
  assert.ok(
    locked.every(
      (s) => !s.hasAuthToken && !s.headers?.Authorization && !s.headers?.authorization && !s.readAuth
    )
  );
  await assert.rejects(scope.read());
  assert.equal(h.refreshes.length, 0);
  h.runtime.configStore = h.store;
  h.expire();
  h.state.authStatus = 400;
  const count = h.requests.length;
  await assert.rejects(scope.read());
  assert.equal(h.refreshes.length, 1);
  assert.equal(h.requests.length, count);
  assert.equal((await h.saved())?.refreshToken, undefined);
  assert.deepEqual((await scope.catalog()).bindings, []);
  const refused = await h.inspect("alpha");
  assert.ok(refused[0].unavailable);
  assert.doesNotMatch(JSON.stringify(refused), secret);
  assert.equal(h.refreshes.length, 1);
  assert.equal(h.requests.length, count);
  assert.ok((await h.inspect("beta"))[0].unavailable);
  assert.equal(h.refreshes.length, 2);
});

test("C OAuth after rotation a missing identity, replacement account or server version cannot read any body", async (t) => {
  const h = await setup(t);
  const scope = await h.authorize();
  h.expire();
  h.state.account = "B";
  await assert.rejects(scope.read(), /账号/);
  assert.equal(h.refreshes.length, 1);
  h.state.account = "";
  assert.ok((await h.inspect("alpha"))[0].unavailable);
  await assert.rejects(scope.read());
  h.state.account = "A";
  h.state.version = "2";
  await assert.rejects(scope.read(), /版本/);
  assert.equal(h.calls().length, 0);
  h.state.version = "1";
  assert.ok((await scope.read())[0].complete);
  assert.equal(h.calls().length, 1);
});

test("C OAuth a transient outage backs off by registration; another account and a later retry remain independent", async (t) => {
  const h = await setup(t);
  const first = await h.authorize();
  const second = await h.authorize("beta");
  h.expire();
  h.state.authStatus = 503;
  const count = h.requests.length;
  for (let i = 0; i < 3; i++) {
    await assert.rejects(
      first.read(),
      (e) => e instanceof Error && /稍后/.test(e.message) && !secret.test(e.message)
    );
  }
  assert.equal(h.requests.length, count);
  assert.equal(h.refreshes.length, 1);
  assert.equal((await h.saved())?.refreshToken, "fixture-refresh-alpha");
  h.state.authStatus = 200;
  assert.ok((await second.read())[0].complete);
  assert.equal(h.refreshes[1]?.id, "beta");
  h.expire(5_100);
  assert.ok((await first.read())[0].complete);
  assert.equal(h.refreshes[2]?.id, "alpha");
});

test("C OAuth a disabled, logged out or replaced instance cannot consume an old in-flight refresh", async (t) => {
  const h = await setup(t);
  for (const mode of ["toggle", "logout", "replace"]) {
    await h.login("alpha");
    const scope = await h.authorize();
    h.expire();
    let start!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.runtime.configStore = h.create(async (grant) => {
      start();
      await delayed;
      return { ...grant, accessToken: "late-replacement", expiresAt: Date.now() + 300_000 };
    });
    const attempt = assert.rejects(scope.read());
    await started;
    if (mode === "toggle") {
      await h.store.toggleMcpServer("alpha", false);
      await h.store.toggleMcpServer("alpha", true);
    } else if (mode === "logout") await h.store.clearMcpAuthToken("alpha");
    else await h.login("alpha", { ...h.grantFor("alpha"), accessToken: "new-login" });
    release();
    await attempt;
    assert.deepEqual((await scope.catalog()).bindings, []);
    const stored = await h.saved();
    assert.equal(
      stored?.accessToken,
      mode === "logout" ? undefined : mode === "toggle" ? "fixture-access-alpha" : "new-login"
    );
    h.runtime.configStore = h.store;
  }
  assert.equal(h.calls().length, 0);
});

test("C OAuth concurrent read and ordinary chat share one renewal; one cancellation cannot cancel the other", async (t) => {
  const h = await setup(t);
  await h.login("beta", { ...h.grantFor("beta"), expiresAt: Date.now() + 900_000 });
  const scope = await h.authorize();
  h.expire();
  let start!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let invoked = 0;
  const callback: Refresh = async (grant, signal) => {
    invoked++;
    start();
    await delayed;
    return h.refresh(grant, signal);
  };
  h.runtime.configStore = h.create(callback);
  const controller = new AbortController();
  const reader = assert.rejects(scope.read(controller.signal), /取消/);
  await started;
  const ordinary = h.create(callback);
  const chat = ordinary.listMcpServersWithAuth();
  await ordinary.withBackupLock(async () => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort();
  await reader;
  release();
  const active = await chat;
  assert.equal(invoked, 1);
  assert.equal(h.refreshes.length, 1);
  assert.equal(active.find((s) => s.id === "alpha")?.headers?.Authorization, "Bearer fixture-access-alpha-1");
  assert.ok(active.every((s) => !Object.hasOwn(s, "readAuth")));
  assert.ok((await scope.read())[0].complete);
  assert.equal(invoked, 1);
});

test("C OAuth last cancellation closes the transport and a retry uses the retained unexpired refresh token", async (t) => {
  const h = await setup(t);
  const scope = await h.authorize();
  h.expire();
  h.state.hang = true;
  const controller = new AbortController();
  const attempt = assert.rejects(scope.read(controller.signal), /取消/);
  try {
    for (let i = 0; i < 120 && !h.refreshes.length; i++) await delay(10);
    assert.equal(h.refreshes.length, 1);
  } finally {
    controller.abort();
  }
  await attempt;
  for (let i = 0; i < 120 && !h.state.closed; i++) await delay(10);
  assert.equal(h.state.closed, 1);
  assert.equal((await h.saved())?.refreshToken, "fixture-refresh-alpha");
  assert.equal(h.calls().length, 0);
  h.state.hang = false;
  assert.ok((await scope.read())[0].complete);
  assert.equal(h.refreshes.length, 2);
});

test("C OAuth a chat renewal mid-read invalidates the old connection before the next page, not the grant", async (t) => {
  const h = await setup(t);
  await h.login("beta", { ...h.grantFor("beta"), expiresAt: Date.now() + 900_000 });
  const scope = await h.authorize();
  h.state.paging = true;
  const stream = readConnector(h.runtime, scope.binding, scope.grant, noon, live());
  assert.ok((await stream.next()).value?.next);
  h.expire();
  await h.store.listMcpServersWithAuth();
  assert.equal(h.refreshes.length, 1);
  await assert.rejects(stream.next(), /凭据/);
  assert.equal(h.calls().length, 1);
  assert.deepEqual((await scope.catalog()).bindings, [scope.binding]);
  h.state.paging = false;
  assert.ok((await scope.read())[0].complete);
});

test("C OAuth a selected snapshot unseals only that instance and no read-only metadata is exposed publicly", async (t) => {
  const h = await setup(t);
  const decrypted: string[] = [];
  const store = h.create(h.refresh, {
    ...codec,
    decrypt(v) {
      const raw = codec.decrypt(v);
      decrypted.push(raw);
      return raw;
    },
  });
  const snapshot = await store.listMcpServersForRead((id) => id === "alpha");
  assert.ok(snapshot.find((s) => s.id === "alpha")?.readAuth?.identity);
  const other = snapshot.find((s) => s.id === "beta")!;
  assert.deepEqual(other.headers, { "X-Tenant": "••••••••", authorization: "••••••••" });
  assert.doesNotMatch(JSON.stringify({ ...other, headers: Object.values(other.headers!) }), secret);
  assert.ok(decrypted.length && !decrypted.some((value) => value.includes("beta")));
  for (const publicList of [await store.listMcpServers(), await store.listMcpServersForMarketplace()]) {
    assert.ok(publicList.every((server) => !Object.hasOwn(server, "readAuth")));
  }
  assert.equal(h.refreshes.length, 0);
  assert.equal(h.requests.length, 0);
});

test("C OAuth renewal never follows same-origin or cross-origin redirects carrying a refresh token", async (t) => {
  const h = await setup(t);
  const other = await setup(t, false);
  const a = await h.authorize();
  const b = await h.authorize("beta");
  h.expire();
  h.state.redirect = h.base + "/oauth/wrong";
  await assert.rejects(a.read());
  h.state.redirect = other.base + "/oauth/cross";
  await assert.rejects(b.read());
  assert.deepEqual(
    h.refreshes.map((r) => r.id),
    ["alpha", "beta"]
  );
  assert.equal(other.refreshes.length, 0);
  assert.equal(h.calls().length, 0);
  assert.equal((await h.saved())?.refreshToken, "fixture-refresh-alpha");
});

test("C OAuth a foreign token resource is never sent to the registered server, even before expiry", async (t) => {
  const h = await setup(t);
  const grant = h.grantFor("alpha");
  await h.login("alpha", { ...grant, resource: h.base + "/beta" });
  assert.ok((await h.inspect("alpha"))[0].unavailable);
  assert.equal(h.requests.length, 0);
  assert.equal(h.refreshes.length, 0);
});

test("C OAuth a changed token endpoint or client in a renewal callback cannot replace the saved grant", async (t) => {
  const h = await setup(t);
  const a = await h.authorize();
  const b = await h.authorize("beta");
  h.expire();
  for (const [scope, patch] of [
    [a, { tokenEndpoint: h.base + "/other" }],
    [b, { clientId: "another" }],
  ] as const) {
    h.runtime.configStore = h.create(async (grant) => ({
      ...grant,
      ...patch,
      accessToken: "changed",
      expiresAt: Date.now() + 60_000,
    }));
    await assert.rejects(scope.read());
  }
  assert.equal((await h.saved())?.accessToken, "fixture-access-alpha");
  assert.equal((await h.saved("beta"))?.accessToken, "fixture-access-beta");
  assert.equal(h.calls().length, 0);
});

test("C OAuth saved credentials cannot be replaced by replaying a completed login challenge", async (t) => {
  const h = await setup(t);
  const initial = await h.authorize();
  const challenge = await h.store.getMcpAuthBinding("alpha");
  await h.store.setMcpOAuthGrant("alpha", h.grantFor("alpha"), challenge);
  await assert.rejects(h.store.setMcpOAuthGrant("alpha", { accessToken: "other" }, challenge), /变更/);
  assert.deepEqual((await initial.catalog()).bindings, []);
  await assert.rejects(initial.read());
  assert.equal(h.calls().length, 0);
  assert.equal(h.refreshes.length, 0);
});

test("C OAuth raw provider and network diagnostics do not escape the renewal adapter", async (t) => {
  const h = await setup(t);
  const grant = h.grantFor("alpha");
  h.state.authStatus = 503;
  const clean = (e: unknown) => e instanceof Error && !secret.test(e.message);
  await assert.rejects(h.refresh(grant), clean);
  await assert.rejects(
    refreshRemoteMcpGrant(grant, async () => {
      throw new Error("fixture-token-hidden refresh_token=failure");
    }),
    clean
  );
  h.state.authStatus = 400;
  await assert.rejects(
    h.refresh(grant),
    (e) => clean(e) && (e as { oauthPermanentError?: string }).oauthPermanentError === "invalid_grant"
  );
});
