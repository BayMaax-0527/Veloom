import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { ConfigStore, type McpOAuthGrant, type SecretCodec } from "../packages/config-store/src/Store.js";
import {
  discoverRemoteMcpOAuth,
  findMissingStdioEnvKeys,
  PluginAuthWindowManager,
  probeHttpMcpAuthState,
  refreshRemoteMcpGrant,
} from "../apps/desktop/src/PluginAuthWindow.js";
import type { PluginAuthWindowOpenInput } from "../packages/shared/src/Types.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const codec: SecretCodec = {
  isAvailable: () => true,
  encrypt: (value) => Buffer.from(value).toString("base64"),
  decrypt: (value) => Buffer.from(value, "base64").toString(),
};
const resource = "https://mcp.example.test/teams/A";
const issuer = "https://accounts.example.test/tenant";
const target = { id: "fixture", name: "Fixture", transport: "http" as const, url: resource, enabled: true };
const login: PluginAuthWindowOpenInput = {
  title: "Fixture",
  pluginKey: "fixture",
  targetKind: "mcp_oauth",
  mcpServerId: target.id,
  mcpUrl: resource,
  openExternal: true,
};

async function config(t: TestContext, refresh?: (grant: McpOAuthGrant) => Promise<McpOAuthGrant>) {
  const dir = await mkdtemp(join(tmpdir(), "veloom-oauth-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  return { dir, store: new ConfigStore(dir, join(dir, "builtin"), codec, refresh) };
}

function provider(tenant?: string) {
  let redirect = "",
    challenge = "",
    exchanges = 0;
  const fetchImpl: typeof fetch = async (address, init) => {
    const url = String(address);
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("X-Tenant"), url === resource ? (tenant ?? null) : null);
    assert.equal(headers.get("Authorization"), null);
    if (url === resource)
      return new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate":
            'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/teams/A", scope="notes.read"',
        },
      });
    if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/teams/A") {
      return Response.json({
        resource,
        authorization_servers: [issuer],
        scopes_supported: ["notes.read", "notes.write"],
      });
    }
    if (url === "https://accounts.example.test/.well-known/oauth-authorization-server/tenant") {
      return Response.json({
        issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: issuer + "/token",
        registration_endpoint: issuer + "/register",
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url === issuer + "/register") {
      const registration = JSON.parse(String(init?.body));
      assert.equal(registration.token_endpoint_auth_method, "none");
      redirect = registration.redirect_uris[0];
      return Response.json({ client_id: "local-desktop" });
    }
    if (url === issuer + "/token") {
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get("grant_type"), "authorization_code");
      assert.equal(body.get("redirect_uri"), redirect);
      assert.equal(body.get("resource"), resource);
      assert.equal(body.get("code"), "fixture-code");
      assert.equal(createHash("sha256").update(body.get("code_verifier")!).digest("base64url"), challenge);
      exchanges++;
      return Response.json({
        access_token: "example-access",
        refresh_token: "example-refresh",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    throw new Error("Unexpected fixture endpoint");
  };
  async function complete(url: string) {
    const auth = new URL(url);
    assert.equal(auth.origin + auth.pathname, issuer + "/authorize");
    assert.equal(auth.searchParams.get("scope"), "notes.read");
    assert.equal(auth.searchParams.get("redirect_uri"), redirect);
    assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    challenge = auth.searchParams.get("code_challenge")!;
    const callback = new URL(redirect);
    assert.equal(callback.hostname, "127.0.0.1");
    callback.search = new URLSearchParams({
      code: "fixture-code",
      state: auth.searchParams.get("state")!,
    }).toString();
    const response = await fetch(callback);
    assert.equal(response.status, 200);
    await response.text();
  }
  return { fetchImpl, complete, exchanges: () => exchanges };
}

test("desktop OAuth registers the actual loopback, exchanges one PKCE code and publishes the real connection result", async (t) => {
  const { store, dir } = await config(t);
  await store.upsertMcpServer({
    ...target,
    headers: { "X-Tenant": "fixture-tenant", Authorization: "Basic fixture-manual" },
  });
  const binding = await store.getMcpAuthBinding(target.id);
  const fixture = provider("fixture-tenant");
  const updates: string[] = [];
  const manager = new PluginAuthWindowManager({
    getParentWindow: () => null,
    fetchImpl: fixture.fetchImpl,
    openExternal: fixture.complete,
    saveMcpToken: (id, grant, binding) => store.setMcpOAuthGrant(id, grant, binding),
    probeAuth: async ({ pluginKey }) => ({
      pluginKey,
      state:
        (await store.listMcpServersWithAuth())[0]?.headers?.Authorization === "Bearer example-access"
          ? "ready"
          : "error",
    }),
    onAuthChanged: (result) => {
      updates.push(result.state);
    },
  });
  t.after(() => manager.dispose());
  const result = await manager.openLoginAndMonitor(login, binding);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(updates, ["ready"]);
  assert.equal(fixture.exchanges(), 1);
  const disk = await readFile(join(dir, "mcp-tokens.json"), "utf8");
  assert.ok(
    !disk.includes("example-access") &&
      !disk.includes("example-refresh") &&
      !disk.includes("fixture-manual") &&
      !disk.includes("fixture-tenant")
  );
  const [view] = await store.listMcpServers();
  assert.equal(view.headers?.Authorization, "••••••••");
  await store.upsertMcpServer({ ...view, headers: { ...view.headers, "X-Tenant": "new-tenant" } });
  await assert.rejects(store.setMcpOAuthGrant(target.id, { accessToken: "late" }, binding), /变更/);
  assert.equal((await store.listMcpServersWithAuth())[0].headers?.Authorization, "Basic fixture-manual");
});

test("canceling a pending system-browser login settles promptly and each new attempt owns its callback", async (t) => {
  const { store } = await config(t);
  await store.upsertMcpServer(target);
  const binding = await store.getMcpAuthBinding(target.id);
  const fixture = provider();
  const waiting = deferred<void>();
  let attempts = 0;
  const manager = new PluginAuthWindowManager({
    getParentWindow: () => null,
    fetchImpl: fixture.fetchImpl,
    openExternal: async (url) => {
      if (++attempts === 1) waiting.resolve();
      else await fixture.complete(url);
    },
    saveMcpToken: (id, grant, binding) => store.setMcpOAuthGrant(id, grant, binding),
    probeAuth: async ({ pluginKey }) => ({ pluginKey, state: "ready" }),
    onAuthChanged: () => {},
  });
  t.after(() => manager.dispose());
  const first = manager.openLoginAndMonitor(login, binding);
  await waiting.promise;
  const second = manager.openLoginAndMonitor(login, binding);
  assert.equal((await first).ok, false);
  assert.equal((await second).ok, true);
  assert.equal(fixture.exchanges(), 1);
});

test("anonymous connectivity and provider availability are distinct from a verified successful MCP login", async () => {
  for (const res of [
    new Response("temporarily unavailable", { status: 503 }),
    new Response("<html>maintenance</html>", { headers: { "Content-Type": "text/html" } }),
  ]) {
    assert.equal((await discoverRemoteMcpOAuth(resource, async () => res)).unavailable, true);
  }
  const methods: string[] = [];
  const sse = await discoverRemoteMcpOAuth(resource, async (_url, init) => {
    methods.push(init?.method ?? "GET");
    return init?.method === "POST"
      ? new Response(null, { status: 404 })
      : new Response(null, { headers: { "Content-Type": "text/event-stream" } });
  });
  assert.deepEqual(methods, ["POST", "GET"]);
  assert.equal(sse.unavailable, false);
  const fixture = provider();
  const manual = await discoverRemoteMcpOAuth(resource, async (url, init) => {
    const response = await fixture.fetchImpl(url, init);
    if (!String(url).includes("/.well-known/oauth-authorization-server/")) return response;
    const metadata = await response.json();
    delete metadata.registration_endpoint;
    return Response.json(metadata);
  });
  assert.equal(manual.requiresAuth, true);
  assert.equal(manual.oauth, null);
  assert.match(manual.detail!, /动态客户端注册/);
  const manager = new PluginAuthWindowManager({
    getParentWindow: () => null,
    fetchImpl: async () => Response.json({}),
    saveMcpToken: async () => assert.fail("anonymous service must not persist a credential"),
    probeAuth: async ({ pluginKey }) => ({
      pluginKey,
      state: "error",
      detail: "fixture MCP initialization failed",
    }),
    onAuthChanged: () => {},
  });
  const result = await manager.openLoginAndMonitor(login, { url: resource, generation: "fixture" });
  assert.equal(result.ok, false);
  assert.equal(result.result?.state, "error");
});

test("bound credentials survive ordinary edits, rotate on clear, and cannot attach to a replacement registration", async (t) => {
  const { store, dir } = await config(t);
  await store.upsertMcpServer({
    ...target,
    headers: { "X-Api-Key": "manual-fixture", authorization: "Basic manual" },
    env: { REQUIRED: "", EXTRA: "fixture-env" },
  });
  const [view] = await store.listMcpServers();
  assert.equal("hasOAuthToken" in view && view.hasOAuthToken, false);
  assert.equal(view.hasAuthToken, true);
  assert.notEqual(view.headers?.["X-Api-Key"], "manual-fixture");
  assert.notEqual(view.env?.EXTRA, "fixture-env");
  assert.equal(view.env?.REQUIRED, "");
  await store.upsertMcpServer(view);
  const superseded = await store.getMcpAuthBinding(target.id);
  const binding = await store.getMcpAuthBinding(target.id);
  await assert.rejects(store.setMcpOAuthGrant(target.id, { accessToken: "late" }, superseded), /变更/);
  await store.setMcpOAuthGrant(target.id, { accessToken: "oauth-example" }, binding);
  const [active] = await store.listMcpServersWithAuth();
  assert.equal("hasOAuthToken" in active && active.hasOAuthToken, true);
  assert.deepEqual(active.headers, { "X-Api-Key": "manual-fixture", Authorization: "Bearer oauth-example" });
  assert.equal(active.env?.EXTRA, "fixture-env");
  const [configured] = await store.listMcpServersForMarketplace();
  assert.deepEqual(configured.headers, { "X-Api-Key": "manual-fixture", authorization: "Basic manual" });
  assert.equal(configured.env?.EXTRA, view.env?.EXTRA);
  const pending = await store.getMcpAuthBinding(target.id);
  await store.toggleMcpServer(target.id, false);
  await store.toggleMcpServer(target.id, true);
  await assert.rejects(store.setMcpOAuthGrant(target.id, { accessToken: "late" }, pending), /变更/);
  assert.equal((await store.listMcpServersWithAuth())[0].headers?.Authorization, "Bearer oauth-example");
  await store.clearMcpAuthToken(target.id);
  await assert.rejects(store.setMcpOAuthGrant(target.id, { accessToken: "late" }, binding), /变更/);
  const newBinding = await store.getMcpAuthBinding(target.id);
  await store.upsertMcpServer({ ...view, url: "https://mcp.example.test/teams/B" });
  assert.deepEqual((await store.listMcpServersWithAuth())[0].headers ?? {}, {});
  await assert.rejects(store.setMcpOAuthGrant(target.id, { accessToken: "late" }, newBinding), /变更/);
  await store.deleteMcpServer(target.id);
  await store.upsertMcpServer(target);
  await assert.rejects(store.setMcpOAuthGrant(target.id, { accessToken: "late" }, binding), /变更/);
  const locked = new ConfigStore(dir, join(dir, "builtin"), { ...codec, isAvailable: () => false });
  await assert.rejects(locked.setMcpAuthToken(target.id, "never-on-disk"), /安全存储/);
  await assert.rejects(locked.upsertMcpServer({ ...target, env: { FIXTURE: "example" } }), /安全存储/);
  assert.ok(!(await readFile(join(dir, "mcp-tokens.json"), "utf8")).includes("never-on-disk"));
});

test("refresh is single-flight across stores, persists the rotated token and respects explicit logout while refreshing", async (t) => {
  let calls = 0;
  const release = deferred<void>();
  const started = deferred<void>();
  const http: typeof fetch = async (_url, init) => {
    calls++;
    const body = new URLSearchParams(String(init?.body));
    assert.equal(body.get("grant_type"), "refresh_token");
    assert.equal(body.get("refresh_token"), "fixture-refresh");
    started.resolve();
    await release.promise;
    return Response.json({
      access_token: "fresh",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "rotated",
    });
  };
  const refresh = (grant: McpOAuthGrant) => refreshRemoteMcpGrant(grant, http);
  const { store, dir } = await config(t, refresh);
  await store.upsertMcpServer(target);
  const grant = {
    accessToken: "expired",
    refreshToken: "fixture-refresh",
    expiresAt: 1,
    tokenEndpoint: issuer + "/token",
    clientId: "fixture",
    resource,
  };
  await store.setMcpOAuthGrant(target.id, grant, await store.getMcpAuthBinding(target.id));
  const other = new ConfigStore(dir, join(dir, "builtin"), codec, refresh);
  const reads = Promise.all([store.listMcpServersWithAuth(), other.listMcpServersWithAuth()]);
  await started.promise;
  release.resolve();
  for (const [server] of await reads) assert.equal(server.headers?.Authorization, "Bearer fresh");
  assert.equal(calls, 1);
  const stored = JSON.parse(await readFile(join(dir, "mcp-tokens.json"), "utf8")).tokens[target.id].secret;
  assert.equal(JSON.parse(codec.decrypt(stored.slice("enc:v1:".length))).refreshToken, "rotated");
  const retained = await refreshRemoteMcpGrant(grant, async () =>
    Response.json({ access_token: "another", token_type: "Bearer" })
  );
  assert.equal(retained.refreshToken, grant.refreshToken);
  assert.equal(retained.expiresAt, undefined);

  const paused = deferred<McpOAuthGrant>();
  const inFlight = deferred<void>();
  const delayed = new ConfigStore(dir, join(dir, "builtin"), codec, async () => {
    inFlight.resolve();
    return paused.promise;
  });
  await store.setMcpOAuthGrant(target.id, grant, await store.getMcpAuthBinding(target.id));
  const later = delayed.listMcpServersWithAuth();
  await inFlight.promise;
  await store.clearMcpAuthToken(target.id);
  paused.resolve({ accessToken: "ignored" });
  assert.equal((await later)[0].hasAuthToken, false);
  await store.setMcpOAuthGrant(
    target.id,
    { accessToken: "expired", expiresAt: 1 },
    await store.getMcpAuthBinding(target.id)
  );
  const [expired] = await store.listMcpServersWithAuth();
  assert.equal(expired.headers?.Authorization, undefined);
  assert.equal("hasOAuthToken" in expired && expired.hasOAuthToken, true);
});

test("migrates only the registered legacy token and preserves disabled sources, custom source paths, plugin ownership and CLI guides", async (t) => {
  const { store, dir } = await config(t);
  await store.upsertMcpServer(target);
  await writeFile(join(dir, "mcp-tokens.json"), JSON.stringify({ tokens: { fixture: "old-fixture" } }));
  assert.equal((await store.listMcpServersWithAuth())[0].headers?.Authorization, "Bearer old-fixture");
  assert.ok(!(await readFile(join(dir, "mcp-tokens.json"), "utf8")).includes("old-fixture"));
  await writeFile(
    join(dir, "marketplaces.json"),
    JSON.stringify({
      sources: [
        { id: "mcp-registry", enabled: false },
        { id: "codex", enabled: false },
        { id: "dingtalk", kind: "dingtalk", builtin: true },
        { id: "custom:a", kind: "custom_json", url: "https://example.test/Team.json", name: "Team" },
      ],
    })
  );
  const sources = await store.addMarketplaceSource({ name: "Other", url: "https://example.test/team.json" });
  assert.equal(sources.find((item) => item.id === "mcp-registry")?.enabled, false);
  assert.ok(!sources.some((item) => item.kind === "dingtalk" || item.kind === "codex"));
  assert.ok(sources.some((item) => item.url?.endsWith("/Team.json")));
  const file = join(dir, "team.json");
  await writeFile(file, "{}");
  await store.addMarketplaceSource({ name: "Local", url: file });
  await assert.rejects(
    store.addMarketplaceSource({ name: "Alias", url: pathToFileURL(file).href }),
    /已存在/
  );
  const bundle = join(dir, "bundle");
  await mkdir(bundle);
  await writeFile(
    join(bundle, "plugin.json"),
    JSON.stringify({ id: "imported", name: "Imported", version: "1", description: "" })
  );
  const imported = await store.importSmartPluginFromDir(bundle, bundle);
  assert.equal(imported.importedPluginId, "imported");
  assert.equal(
    imported.plugins.find((plugin) => plugin.id === "imported")?.settings?.marketplaceDirectory,
    bundle
  );
  const input = {
    name: "Example CLI",
    description: "Fixture",
    command: "fixture",
    instructions: "Retained guide",
  };
  const created = (await store.createOrUpdateCliPlugin(input)).find((item) => item.name === input.name)!;
  await store.createOrUpdateCliPlugin({
    ...input,
    id: created.id,
    command: "new-fixture",
    instructions: undefined,
  });
  assert.match(await readFile(created.skills![0].path, "utf8"), /Retained guide/);
  await assert.rejects(store.createMcpServerIfAbsent(target), /占用/);
});

test("publishes installed plugins and their source together, permits retry and discards orphaned credentials on reinstallation", async (t) => {
  const { store, dir } = await config(t);
  const bundle = join(dir, "bundle");
  await mkdir(bundle);
  await writeFile(
    join(bundle, "plugin.json"),
    JSON.stringify({
      id: "retry",
      name: "Retry",
      mcpServers: [{ id: "remote", transport: "http", url: resource }],
    })
  );
  const serverId = "plugin:retry:remote";
  await writeFile(join(dir, "mcp-tokens.json"), JSON.stringify({ tokens: { [serverId]: "orphaned-token" } }));
  const dest = join(dir, "plugins", "retry");
  await mkdir(join(dir, "plugins"));
  await writeFile(dest, "occupied");
  await assert.rejects(store.importSmartPluginFromDir(bundle, bundle));
  assert.equal(await readFile(dest, "utf8"), "occupied");
  assert.equal(JSON.parse(await readFile(join(dir, "plugins.state.json"), "utf8")).enabled.retry, undefined);
  await unlink(dest);
  const added = await store.importSmartPluginFromDir(bundle, bundle);
  assert.equal(added.plugins.find((plugin) => plugin.id === "retry")?.settings?.marketplaceDirectory, bundle);
  assert.equal((await store.listMcpServersWithAuth())[0].headers?.Authorization, undefined);
  const pending = await store.getMcpAuthBinding(serverId);
  await store.togglePlugin("retry", false);
  await store.togglePlugin("retry", true);
  await assert.rejects(store.setMcpOAuthGrant(serverId, { accessToken: "late" }, pending), /变更/);
  const pack = join(dir, "sample-skills");
  await mkdir(pack);
  await writeFile(join(pack, "SKILL.md"), "---\nname: Sample\n---\nExample");
  const skills = await store.importSmartPluginFromDir(pack, pack);
  assert.equal(skills.kind, "skill-pack");
  assert.equal(
    skills.plugins.find((plugin) => plugin.id === skills.importedPluginId)?.settings?.marketplaceDirectory,
    pack
  );
  assert.equal(skills.plugins.find((plugin) => plugin.id === skills.importedPluginId)?.skills?.length, 1);
});

test("Electron's embedded consent page uses its own temporary session and completes after the user closes the callback page", {
  timeout: 30_000,
  skip: process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-oauth-window-"));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  const worker = join(dir, "oauth-window.cjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/PluginAuthWindow.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["electron"],
    outfile: worker,
  });
  const electron: string = createRequire(import.meta.url)("electron");
  const result = await promisify(execFile)(electron, [worker], { cwd: dir, timeout: 23_000 });
  assert.match(result.stdout, /VELOOM_AUTH_WINDOW_VERIFIED/, result.stderr || result.stdout);
});

test("Google-style anonymous-200 MCP with RFC 9728 metadata requires OAuth setup, supports static client PKCE + client_secret exchange & refresh", async (t) => {
  const { store, dir } = await config(t);
  const gmailUrl = "https://gmailmcp.googleapis.com/mcp/v1";
  const serverId = "gmail-static-oauth";
  await store.upsertMcpServer({
    id: serverId,
    name: "Gmail",
    transport: "http",
    url: gmailUrl,
    headers: {},
    enabled: true,
  });

  let expectedChallenge = "";
  let capturedRedirect = "";
  let tokenExchangeCalls = 0;
  let refreshCalls = 0;
  const googleFetch: typeof fetch = async (address, init) => {
    const url = String(address);
    if (url === gmailUrl) {
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { capabilities: { tools: { listChanged: false } }, protocolVersion: "2025-03-26" },
      });
    }
    if (url === "https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1") {
      return Response.json({
        resource: gmailUrl,
        authorization_servers: ["https://accounts.google.com/"],
        scopes_supported: ["https://www.googleapis.com/auth/gmail.readonly", "https://mail.google.com/"],
      });
    }
    if (url === "https://accounts.google.com/.well-known/openid-configuration") {
      return Response.json({
        issuer: "https://accounts.google.com",
        authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        token_endpoint: "https://oauth2.googleapis.com/token",
        code_challenge_methods_supported: ["plain", "S256"],
      });
    }
    if (url === "https://oauth2.googleapis.com/token") {
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get("client_id"), "google-desktop-client.apps.googleusercontent.com");
      assert.equal(body.get("client_secret"), "google-desktop-secret");
      if (body.get("grant_type") === "authorization_code") {
        assert.equal(body.get("redirect_uri"), capturedRedirect);
        assert.equal(
          createHash("sha256").update(body.get("code_verifier")!).digest("base64url"),
          expectedChallenge
        );
        tokenExchangeCalls++;
        return Response.json({
          access_token: "google-access-1",
          refresh_token: "google-refresh-1",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (body.get("grant_type") === "refresh_token") {
        assert.equal(body.get("refresh_token"), "google-refresh-1");
        refreshCalls++;
        return Response.json({
          access_token: "google-access-2",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
    }
    return new Response("not found", { status: 404 });
  };

  // 1. Anonymous HTTP 200 tools/list MUST NOT report ready when RFC 9728 metadata requires OAuth
  const mockGoogleLookup = async () => [{ address: "142.250.190.78" }];
  const [initialServer] = await store.listMcpServersWithAuth();
  const unconfiguredProbe = await probeHttpMcpAuthState({
    pluginKey: `mcp:${serverId}`,
    target: initialServer,
    tested: { ok: true, latencyMs: 40, tools: [{ name: "list_messages" }] },
    fetchImpl: googleFetch,
    lookupImpl: mockGoogleLookup,
  });
  assert.equal(unconfiguredProbe.state, "needs_config");
  assert.equal(unconfiguredProbe.requiresOAuthClientConfig, true);
  assert.equal(unconfiguredProbe.canOpenLoginWindow, false);
  assert.deepEqual(unconfiguredProbe.oauthScopesSupported, [
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://mail.google.com/",
  ]);

  // 2. Saving static OAuth Client ID + encrypted Secret masks secret on public view and unlocks needs_login
  await store.upsertMcpServer({
    id: serverId,
    name: "Gmail",
    transport: "http",
    url: gmailUrl,
    headers: {},
    oauthClientId: "google-desktop-client.apps.googleusercontent.com",
    oauthClientSecret: "google-desktop-secret",
    oauthScopes: "https://www.googleapis.com/auth/gmail.readonly",
    enabled: true,
  });
  const mcpDisk = await readFile(join(dir, "mcp.json"), "utf8");
  assert.ok(!mcpDisk.includes("google-desktop-secret"), "oauthClientSecret must be encrypted on disk");
  const [publicView] = await store.listMcpServers();
  assert.equal(publicView.oauthClientId, "google-desktop-client.apps.googleusercontent.com");
  assert.equal(publicView.oauthClientSecret, "••••••••");
  assert.equal(publicView.hasOAuthClientSecret, true);

  const [configuredServer] = await store.listMcpServersWithAuth();
  const readyToLoginProbe = await probeHttpMcpAuthState({
    pluginKey: `mcp:${serverId}`,
    target: configuredServer,
    tested: { ok: true, latencyMs: 35, tools: [{ name: "list_messages" }] },
    fetchImpl: googleFetch,
    lookupImpl: mockGoogleLookup,
  });
  assert.equal(readyToLoginProbe.state, "needs_login");
  assert.equal(readyToLoginProbe.canOpenLoginWindow, true);

  // 3. Running login uses system browser automatically for accounts.google.com, requests offline refresh token, exchanges with client_secret
  const binding = await store.getMcpAuthBinding(serverId);
  assert.equal(binding.oauthClientId, "google-desktop-client.apps.googleusercontent.com");
  assert.equal(binding.oauthClientSecret, "google-desktop-secret");
  let launchedExternal = false;
  const manager = new PluginAuthWindowManager({
    getParentWindow: () => null,
    fetchImpl: googleFetch,
    lookupImpl: mockGoogleLookup,
    openExternal: async (url) => {
      launchedExternal = true;
      const auth = new URL(url);
      assert.equal(auth.hostname, "accounts.google.com");
      assert.equal(auth.searchParams.get("access_type"), "offline");
      assert.equal(auth.searchParams.get("prompt"), "consent");
      assert.equal(auth.searchParams.get("client_id"), "google-desktop-client.apps.googleusercontent.com");
      assert.equal(auth.searchParams.get("scope"), "https://www.googleapis.com/auth/gmail.readonly");
      expectedChallenge = auth.searchParams.get("code_challenge")!;
      capturedRedirect = auth.searchParams.get("redirect_uri")!;
      const cb = new URL(capturedRedirect);
      cb.search = new URLSearchParams({
        code: "google-auth-code",
        state: auth.searchParams.get("state")!,
      }).toString();
      const cbRes = await fetch(cb);
      assert.equal(cbRes.status, 200);
      await cbRes.text();
    },
    saveMcpToken: (id, grant, b) => store.setMcpOAuthGrant(id, grant, b),
    probeAuth: async ({ pluginKey }) => {
      const [srv] = await store.listMcpServersWithAuth();
      return probeHttpMcpAuthState({
        pluginKey,
        target: srv,
        tested: { ok: true, latencyMs: 30, tools: [{ name: "list_messages" }] },
        fetchImpl: googleFetch,
        lookupImpl: mockGoogleLookup,
      });
    },
    onAuthChanged: () => {},
  });
  t.after(() => manager.dispose());
  const loginRes = await manager.openLoginAndMonitor(
    {
      title: "Gmail",
      pluginKey: `mcp:${serverId}`,
      targetKind: "mcp_oauth",
      mcpServerId: serverId,
      mcpUrl: gmailUrl,
      openExternal: false,
    },
    binding
  );
  assert.equal(loginRes.ok, true, loginRes.error);
  assert.equal(launchedExternal, true, "Google OAuth must automatically use system browser");
  assert.equal(tokenExchangeCalls, 1);
  assert.equal(loginRes.result?.state, "ready");
  assert.equal((await store.listMcpServersWithAuth())[0].headers?.Authorization, "Bearer google-access-1");

  // 4. Refresh grant preserves and sends client_secret to oauth2.googleapis.com/token
  const refreshed = await refreshRemoteMcpGrant(
    {
      accessToken: "google-access-1",
      refreshToken: "google-refresh-1",
      clientId: "google-desktop-client.apps.googleusercontent.com",
      clientSecret: "google-desktop-secret",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      resource: gmailUrl,
    },
    googleFetch,
    undefined,
    { lookupImpl: mockGoogleLookup }
  );
  assert.equal(refreshCalls, 1);
  assert.equal(refreshed.accessToken, "google-access-2");
  assert.equal(refreshed.clientSecret, "google-desktop-secret");
});

test("unified MCP auth handles multi-issuer RFC 9728, optional auth (Context7), pinned callback port (GitHub/Slack/Zoom), 401 header fallback, and stdio missing env", async (t) => {
  // 1. Multi-issuer RFC 9728: falls through non-DCR first issuer to DCR-capable second issuer
  const multiUrl = "https://mcp.multi.test/mcp";
  const multiFetch: typeof fetch = async (address) => {
    const url = String(address);
    if (url === multiUrl) return Response.json({ jsonrpc: "2.0", id: 1, result: { capabilities: {} } });
    if (url === "https://mcp.multi.test/.well-known/oauth-protected-resource/mcp") {
      return Response.json({
        resource: multiUrl,
        authorization_servers: ["https://static-only.multi.test", "https://dcr.multi.test"],
        scopes_supported: ["read"],
      });
    }
    if (url === "https://static-only.multi.test/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: "https://static-only.multi.test",
        authorization_endpoint: "https://static-only.multi.test/authorize",
        token_endpoint: "https://static-only.multi.test/token",
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url === "https://dcr.multi.test/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: "https://dcr.multi.test",
        authorization_endpoint: "https://dcr.multi.test/authorize",
        token_endpoint: "https://dcr.multi.test/token",
        registration_endpoint: "https://dcr.multi.test/register",
        code_challenge_methods_supported: ["S256"],
      });
    }
    return new Response("not found", { status: 404 });
  };
  const multiDisc = await discoverRemoteMcpOAuth(multiUrl, multiFetch, undefined, undefined, {
    checkProtectedResourceOnOk: true,
  });
  assert.equal(multiDisc.requiresAuth, true);
  assert.equal(multiDisc.oauth?.registrationEndpoint, "https://dcr.multi.test/register");

  // 2. Optional-auth anonymous-200 MCP (Context7 pattern): remains ready while exposing optional login
  const optionalProbe = await probeHttpMcpAuthState({
    pluginKey: "mcp:context7",
    target: { id: "c7", name: "Context7", transport: "http", url: multiUrl, enabled: true, source: "user" },
    tested: { ok: true, latencyMs: 25, tools: [{ name: "resolve-library-id" }] },
    fetchImpl: multiFetch,
    authOptional: true,
  });
  assert.equal(optionalProbe.state, "ready");
  assert.equal(optionalProbe.canOpenLoginWindow, true);
  assert.equal(optionalProbe.authUrl, "https://dcr.multi.test/authorize");

  // 3. 401 server without usable OAuth metadata (e.g. strict redirect / Bearer header only) degrades cleanly to needs_config
  const headerOnlyProbe = await probeHttpMcpAuthState({
    pluginKey: "mcp:header-only",
    target: {
      id: "h1",
      name: "HeaderOnly",
      transport: "http",
      url: "https://header-only.example.test/mcp/",
      enabled: true,
      source: "user",
    },
    tested: { ok: false, latencyMs: 18, tools: [], error: "HTTP 401 Unauthorized" },
    fetchImpl: async () => new Response(null, { status: 307, headers: { Location: "https://other.test/" } }),
  });
  assert.equal(headerOnlyProbe.state, "needs_config");
  assert.equal(headerOnlyProbe.canOpenLoginWindow, false);

  // 4. Pinned callback port for static OAuth apps (GitHub / Slack / Zoom / Shopify / Enterprise)
  const { store } = await config(t);
  const pinnedPort = 43921;
  const ghUrl = "https://api.githubcopilot.test/mcp/";
  await store.upsertMcpServer({
    id: "gh-static",
    name: "GitHub",
    transport: "http",
    url: ghUrl,
    headers: {},
    oauthClientId: "Iv23liTestClient",
    oauthCallbackPort: pinnedPort,
    enabled: true,
  });
  const [ghPublic] = await store.listMcpServers();
  assert.equal(ghPublic.oauthCallbackPort, pinnedPort);
  const ghBinding = await store.getMcpAuthBinding("gh-static");
  assert.equal(ghBinding.oauthCallbackPort, pinnedPort);

  let observedRedirectUri = "";
  const ghFetch: typeof fetch = async (address, init) => {
    const url = String(address);
    if (url === ghUrl) return new Response("Unauthorized", { status: 401 });
    if (url === "https://api.githubcopilot.test/.well-known/oauth-protected-resource/mcp/") {
      return Response.json({
        resource: ghUrl,
        authorization_servers: ["https://github.test/login/oauth"],
        scopes_supported: ["repo"],
      });
    }
    if (url === "https://github.test/.well-known/oauth-authorization-server/login/oauth") {
      return Response.json({
        issuer: "https://github.test/login/oauth",
        authorization_endpoint: "https://github.test/login/oauth/authorize",
        token_endpoint: "https://github.test/login/oauth/access_token",
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url === "https://github.test/login/oauth/access_token") {
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get("redirect_uri"), `http://127.0.0.1:${pinnedPort}/oauth/callback`);
      return Response.json({ access_token: "gho_test_token", token_type: "bearer" });
    }
    return new Response("not found", { status: 404 });
  };
  const ghManager = new PluginAuthWindowManager({
    getParentWindow: () => null,
    fetchImpl: ghFetch,
    openExternal: async (url) => {
      const auth = new URL(url);
      observedRedirectUri = auth.searchParams.get("redirect_uri")!;
      const cb = new URL(observedRedirectUri);
      cb.search = new URLSearchParams({ code: "gh-code", state: auth.searchParams.get("state")! }).toString();
      const cbRes = await fetch(cb);
      assert.equal(cbRes.status, 200);
      await cbRes.text();
    },
    saveMcpToken: (id, grant, b) => store.setMcpOAuthGrant(id, grant, b),
    probeAuth: async ({ pluginKey }) => ({ pluginKey, state: "ready" }),
    onAuthChanged: () => {},
  });
  t.after(() => ghManager.dispose());
  const ghRes = await ghManager.openLoginAndMonitor(
    {
      title: "GitHub",
      pluginKey: "mcp:gh-static",
      targetKind: "mcp_oauth",
      mcpServerId: "gh-static",
      mcpUrl: ghUrl,
      openExternal: true,
    },
    ghBinding
  );
  assert.equal(ghRes.ok, true, ghRes.error);
  assert.equal(observedRedirectUri, `http://127.0.0.1:${pinnedPort}/oauth/callback`);

  // Clearing oauthCallbackPort removes it cleanly
  await store.upsertMcpServer({ ...ghPublic, oauthCallbackPort: null });
  assert.equal((await store.listMcpServers())[0].oauthCallbackPort, undefined);

  // 5. Stdio MCP missing env vars guard
  assert.deepEqual(findMissingStdioEnvKeys({ YUQUE_TOKEN: "", GITEE_ACCESS_TOKEN: "   ", OK: "1" }), [
    "YUQUE_TOKEN",
    "GITEE_ACCESS_TOKEN",
  ]);
  assert.deepEqual(findMissingStdioEnvKeys({ OK: "1" }), []);
});
