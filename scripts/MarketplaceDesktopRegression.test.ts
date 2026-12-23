import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  MarketplacePluginItem,
  MarketplaceSourceConfig,
  McpServerConfig,
} from "../packages/shared/src/Types.js";
import { registryDefaults, stdioInstallId } from "../packages/config-store/src/McpPackageDefaults.js";
import { apiSessionProfile } from "../packages/acp-gateway/src/ApiClientStream.js";
import { probeHttpMcpAuthState } from "../apps/desktop/src/PluginOAuth.js";
import { probeLocalMcp } from "../apps/desktop/src/PluginMcpProbe.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import {
  ExternalMcpBridge,
  MCP_CREDENTIALS_UNAVAILABLE_ERROR,
  mcpConnectionError,
  testMcpConnection,
} from "../packages/acp-gateway/src/McpBridge.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  MarketplaceActionIndex,
  agyModelsConfirmed,
  nativeMcpHeaderKey,
  cliPluginArgument,
  codexLoginConfirmed,
  registerMarketplaceMcp,
  systemCliProxy,
} from "../apps/desktop/src/MarketplaceActions.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";

const source: MarketplaceSourceConfig = {
  id: "mcp-registry",
  name: "Test",
  kind: "mcp_registry",
  enabled: true,
  builtin: true,
};
function item(name: string, url = `https://${name}.invalid/mcp`): MarketplacePluginItem {
  return {
    id: name,
    name,
    displayName: name,
    shortDescription: name,
    sourceId: source.id,
    sourceName: source.name,
    category: "Test",
    sourceKind: source.kind,
    engineScope: "all",
    installed: false,
    capabilities: ["mcp"],
    installSpec: { kind: "mcp_http", url },
  };
}

test("catalog actions retain independent search and paged snapshots, order updates by start, and reject stale source or mutation results", () => {
  const index = new MarketplaceActionIndex();
  const home = index.begin("home"),
    search = index.begin("search"),
    page = index.begin("page");
  const extra = item("extra"),
    first = item("first"),
    newerFirst = item("first", "https://new.invalid/mcp");
  index.remember(search, [extra, newerFirst]);
  index.remember(page, [item("additional")]);
  index.remember(home, [first]);
  for (const row of [extra, first, item("additional")]) assert.ok(index.installItem(row, [source]));
  assert.deepEqual(index.installItem(first, [source]).item.installSpec, newerFirst.installSpec);
  const oldHome = index.begin("home"),
    replacement = index.begin("home");
  index.remember(replacement, [first], [source.id]);
  assert.equal(index.remember(oldHome, [extra]), false);
  assert.throws(() => index.installItem(extra, [source]));
  const oldSearch = index.begin("oldSearch");
  index.itemChanged(first);
  index.remember(oldSearch, [first]);
  assert.throws(() => index.installItem(first, [source]));
  const refresh = index.begin("home", true);
  index.remember(refresh, [first]);
  assert.ok(index.installItem(first, [source]));
  assert.throws(() => index.installItem(first, [{ ...source, enabled: false }]));
  index.invalidate(source.id);
  assert.equal(index.remember(refresh, [first]), false);
  assert.throws(() => index.installItem(first, [source]));
});

test("installs use the host's catalog recipe and keep DingTalk in the bundled connector", () => {
  const index = new MarketplaceActionIndex();
  const good = item("trusted");
  index.remember(index.begin("home"), [good]);
  const supplied = { ...good, installSpec: { kind: "mcp_stdio" as const, command: "other", args: [] } };
  assert.deepEqual(index.installItem(supplied, [source]).item.installSpec, good.installSpec);
  const dws = { ...good, installSpec: { kind: "dws_skill" as const, skillId: "id", name: "fixture" } };
  index.remember(index.begin("home"), [dws]);
  assert.throws(() => index.installItem(dws, [source]), /钉钉/);
  assert.equal(cliPluginArgument("fixture@marketplace"), "fixture@marketplace");
  assert.throws(() => cliPluginArgument("--help"));
});

test("a pending installation rechecks its source and recipe before writing the registration", async () => {
  const index = new MarketplaceActionIndex();
  const original = item("updated");
  index.remember(index.begin("home"), [original]);
  const { item: selected, source: selectedSource } = index.installItem(original, [source]);
  const recipe = selected.installSpec;
  assert.ok(recipe.kind === "mcp_http");
  index.remember(index.begin("home"), [item("updated", "https://updated.invalid/next")]);
  let created = 0;
  await assert.rejects(
    registerMarketplaceMcp(
      recipe,
      selected.displayName,
      {
        listMcpServersForMarketplace: async () => [],
        createMcpServerIfAbsent: async () => {
          created++;
          return [];
        },
      },
      async () => index.confirmInstall(selected, selectedSource, [source])
    ),
    /安装配置已变更/
  );
  assert.equal(created, 0);
  assert.throws(() => index.confirmInstall(selected, selectedSource, [{ ...source, enabled: false }]));
});

test("market registration preserves legacy credentials, coalesces simultaneous registrations and splits distinct tenant headers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "veloom-market-action-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ConfigStore(join(root, "config"), join(root, "bundled"), {
    isAvailable: () => true,
    encrypt: (value) => Buffer.from(value).toString("base64"),
    decrypt: (value) => Buffer.from(value, "base64").toString("utf8"),
  });
  await store.upsertMcpServer({
    id: "user-slot",
    name: "Same",
    transport: "http",
    url: "https://old.invalid/MCP",
    enabled: false,
    headers: { "X-Tenant": "one" },
  });
  const oldArgs = ["-y", "@microsoft/fabric-mcp@1.4.0", "server", "start"];
  const oldId = stdioInstallId("npx", oldArgs);
  await store.upsertMcpServer({
    id: oldId,
    name: "old",
    enabled: false,
    command: "npx",
    args: oldArgs,
    transport: "stdio",
  });
  const corrected = registryDefaults({ kind: "mcp_stdio", command: "npx", args: oldArgs });
  const previous = await registerMarketplaceMcp(corrected, "Fabric", store);
  assert.equal(previous.created, false);
  assert.equal(previous.server.id, oldId);
  assert.equal(previous.server.enabled, false);
  assert.deepEqual(previous.server.args, [...oldArgs, "--mode", "all"]);
  const legacy = await registerMarketplaceMcp(
    { kind: "mcp_http", url: "https://old.invalid/MCP", headers: { "x-tenant": "one" } },
    "Same",
    store
  );
  assert.equal(legacy.server.id, "user-slot");
  assert.equal(legacy.server.enabled, false);
  const spec = {
    kind: "mcp_http" as const,
    url: "https://old.invalid/MCP",
    headers: { "x-tenant": "two" },
    serverName: "Same",
  };
  const registrations = await Promise.all([
    registerMarketplaceMcp(spec, "Same", store),
    registerMarketplaceMcp(spec, "Same", store),
  ]);
  assert.equal(registrations[0].server.id, registrations[1].server.id);
  assert.equal(registrations.filter((row) => row.created).length, 1);
  assert.notEqual(registrations[0].server.id, "user-slot");
  const other = await registerMarketplaceMcp({ ...spec, url: "https://old.invalid/mcp" }, "Same", store);
  assert.notEqual(other.server.id, registrations[0].server.id);
  assert.equal(
    (await store.listMcpServersForMarketplace()).find((row) => row.id === "user-slot")?.headers?.["X-Tenant"],
    "one"
  );
});

function fixtureFetch(status = 200) {
  const requests: { headers: Headers; credentials?: RequestCredentials; method?: string; cursor?: string }[] =
    [];
  const fetchImpl: typeof fetch = async (_url, options) => {
    if (options?.method !== "POST") return new Response(null, { status: 405 });
    const rpc = JSON.parse(String(options.body));
    const headers = new Headers(options.headers);
    requests.push({
      headers,
      credentials: options.credentials,
      method: rpc.method,
      cursor: rpc.params?.cursor,
    });
    if (status !== 200) return new Response("fixture message", { status });
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const result =
      rpc.method === "initialize"
        ? {
            protocolVersion: rpc.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          }
        : rpc.method === "tools/list"
          ? {
              tools: [{ name: rpc.params?.cursor ? "second" : "first", inputSchema: { type: "object" } }],
              ...(rpc.params?.cursor ? {} : { nextCursor: "next" }),
            }
          : { content: [{ type: "text", text: "done" }] };
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  };
  return { requests, fetchImpl };
}
const http: McpServerConfig = {
  id: "test",
  name: "Fixture",
  transport: "http",
  url: "https://fixture.invalid/mcp",
  enabled: true,
  source: "user",
  headers: { Authorization: "Bearer mock-access", "X-Tenant": "example" },
};

test("desktop MCP probe and API bridge send explicit headers, omit ambient cookies and enumerate subsequent tool pages", async () => {
  const fixture = fixtureFetch();
  const result = await testMcpConnection(http, fixture.fetchImpl);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(
    result.tools.map((t) => t.name),
    ["first", "second"]
  );
  const bridge = new ExternalMcpBridge(fixture.fetchImpl);
  try {
    const tools = await bridge.connectServers([http]);
    assert.deepEqual(tools.warnings, []);
    assert.equal((await bridge.callTool(tools.tools[1].name, {})).outputText, "done");
  } finally {
    await bridge.dispose();
  }
  for (const request of fixture.requests) {
    assert.equal(request.headers.get("Authorization"), "Bearer mock-access");
    assert.equal(request.headers.get("x-tenant"), "example");
    assert.equal(request.credentials, "omit");
  }
  assert.ok(fixture.requests.some((r) => r.cursor === "next"));
  const denied = await testMcpConnection(http, fixtureFetch(401).fetchImpl);
  assert.equal(denied.ok, false);
  assert.match(denied.error!, /401/);
  assert.ok(!denied.error!.includes("fixture message"));
});

test("revoking the installed connector prevents further dispatch in an active API turn", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-market-revoke-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = fixtureFetch(),
    revoke = new AbortController();
  const toolset = await buildApiWorkspaceToolset({
    projectRoot: root,
    projectName: "Test",
    draftsDir: join(root, "drafts"),
    listMcpServers: async () => [http],
    mcpFetch: fixture.fetchImpl,
    mcpSignal: revoke.signal,
    authorize: async () => true,
    onDraft: async () => {},
    onWrite: () => {},
  });
  try {
    const tool = toolset.tools.find((item) => item.name.endsWith("__second"))!;
    assert.equal((await toolset.executeTool(tool.name, {})).outputText, "done");
    revoke.abort();
    assert.equal((await toolset.executeTool(tool.name, {})).isError, true);
    assert.equal(fixture.requests.filter((r) => r.method === "tools/call").length, 1);
  } finally {
    await toolset.dispose();
  }
});

test("PAC first usable choice preserves TLS and DIRECT, native login text requires a positive status", () => {
  assert.equal(systemCliProxy("DIRECT; PROXY proxy.invalid:8080"), undefined);
  assert.equal(systemCliProxy("HTTPS proxy.invalid:8081; DIRECT"), "https://proxy.invalid:8081");
  assert.equal(
    systemCliProxy("SOCKS5 proxy.invalid:1081; PROXY proxy.invalid:8080"),
    "socks5://proxy.invalid:1081"
  );
  assert.equal(codexLoginConfirmed("Not logged in"), false);
  assert.equal(codexLoginConfirmed("unauthenticated"), false);
  assert.equal(codexLoginConfirmed("Logged in using ChatGPT"), true);
});

test("stdio connections inherit declared connector variables without unrelated desktop environment values", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "veloom-market-stdio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = join(root, "fixture.cjs");
  const envKey = "VELOOM_FIXTURE_DESKTOP_ONLY";
  const previous = process.env[envKey];
  process.env[envKey] = "synthetic";
  t.after(() => {
    if (previous === undefined) delete process.env[envKey];
    else process.env[envKey] = previous;
  });
  await writeFile(
    filename,
    `
    const input = require('node:readline').createInterface({ input: process.stdin });
    input.on('line', line => {
      const req = JSON.parse(line);
      if (req.id === undefined) return;
      const actual = process.env.VELOOM_FIXTURE_DECLARED === 'synthetic' && !Object.hasOwn(process.env, 'VELOOM_FIXTURE_DESKTOP_ONLY');
      const result = req.method === 'initialize'
        ? { protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : { tools: [{ name: actual ? 'isolated' : 'incorrect', inputSchema: { type: 'object' } }] };
      process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:req.id, result }) + '\\n');
    });
  `
  );
  const config: McpServerConfig = {
    id: "stdio",
    name: "stdio",
    source: "user",
    enabled: true,
    transport: "stdio",
    command: process.execPath,
    args: [filename],
    env: { VELOOM_FIXTURE_DECLARED: "synthetic" },
  };
  const result = await testMcpConnection(config);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    ["isolated"]
  );
});

test("native sessions detect rotated HTTP grants without putting credentials in session metadata", () => {
  const key = nativeMcpHeaderKey([http]);
  assert.doesNotMatch(key, /mock-access/);
  assert.equal(
    nativeMcpHeaderKey([
      { ...http, headers: { "x-tenant": "example", authorization: "Bearer mock-access" } },
    ]),
    key
  );
  assert.notEqual(nativeMcpHeaderKey([{ ...http, headers: { Authorization: "Bearer renewed" } }]), key);
  assert.notEqual(nativeMcpHeaderKey([{ ...http, enabled: false }]), key);
  assert.equal(agyModelsConfirmed("Failed to load models"), false);
  assert.equal(agyModelsConfirmed("Model ID    Description"), false);
  assert.equal(agyModelsConfirmed("gemini-3-pro  General-purpose model"), true);
});

test("package fixes are pinned, idempotent and never select a demo database", async () => {
  for (const [command, initial, final] of [
    ["npx", ["-y", "lelu-mcp@0.1.9"], ["-y", "lelu-mcp@0.1.9", "start"]],
    ["uvx", ["fhir-mcp-server@0.11.0"], ["fhir-mcp-server@0.11.0", "--transport", "stdio"]],
    ["uvx", ["markitdown-mcp@0.0.1a4"], ["--with", "pydantic==2.11.10", "markitdown-mcp@0.0.1a4"]],
  ] as [string, string[], string[]][]) {
    const spec = { kind: "mcp_stdio" as const, command, args: initial };
    const adjusted = registryDefaults(spec);
    assert.deepEqual(adjusted.args, final);
    assert.deepEqual(registryDefaults(adjusted), adjusted);
    const custom = [...initial, "--custom"];
    assert.deepEqual(registryDefaults({ ...spec, args: custom }).args, custom);
  }
  const db = registryDefaults({ kind: "mcp_stdio", command: "npx", args: ["-y", "@bytebase/dbhub@2.3.0"] });
  assert.deepEqual(db.envKeys, ["DSN"]);
  assert.ok(!db.args.includes("--demo"));
  const result = await probeLocalMcp(
    "db",
    {
      id: "d",
      transport: "stdio",
      command: "missing",
      env: { DSN: "" },
      source: "user",
      enabled: true,
      name: "db",
    },
    fetch
  );
  assert.deepEqual(result.missingConfigKeys, ["DSN"]);
});

test("empty MCP listings, failed health checks and unverified credentials stay distinct", async () => {
  const tested = await testMcpConnection(http, fixtureFetch().fetchImpl, async () => false);
  assert.equal(tested.ok, false);
  assert.equal(tested.connected, true);
  assert.equal(tested.tools.length, 2);
  const probe = await probeHttpMcpAuthState({
    pluginKey: "p",
    target: http,
    tested: { ok: true, latencyMs: 1, tools: [] },
    fetchImpl: fixtureFetch().fetchImpl,
  });
  assert.equal(probe.state, "needs_config");
  const clean = await testMcpConnection({ ...http, id: "auth-test" }, fixtureFetch().fetchImpl);
  const session = await probeHttpMcpAuthState({
    pluginKey: "p",
    target: http,
    tested: clean,
    fetchImpl: fixtureFetch().fetchImpl,
  });
  assert.doesNotMatch(session.detail ?? "", /已授权/);
  assert.match(session.detail ?? "", /尚未验证/);
  const local: McpServerConfig = {
    enabled: true,
    name: "broken",
    source: "user",
    id: "test",
    transport: "stdio",
    command: process.execPath,
    args: ["-e", "console.error('ImportError: credential abc-private')"],
  };
  const broken = await testMcpConnection(local);
  assert.equal(broken.ok, false);
  assert.doesNotMatch(broken.error ?? "", /abc-private/);
  assert.match(broken.error ?? "", /依赖/);
});

test("OpenCode Go uses a single opaque session marker, keeping manual headers and other endpoints unchanged", () => {
  const profile = {
    id: "go",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
  } as import("../packages/shared/src/Types.js").ApiProviderProfile;
  const value = (key: string) => apiSessionProfile(profile, key).headers?.["x-opencode-session"];
  assert.ok(value("chat-one"));
  assert.notEqual(value("chat-one"), "chat-one");
  assert.equal(value("chat-one"), value("chat-one"));
  assert.notEqual(value("chat-one"), value("chat-two"));
  assert.equal(profile.headers, undefined);
  const explicit = { ...profile, headers: { "X-Opencode-Session": "mine" } };
  assert.equal(apiSessionProfile(explicit), explicit);
  const zenGo = { ...profile, baseUrl: "https://opencode.ai/zen/go/v1" };
  assert.ok(apiSessionProfile(zenGo, "chat-one").headers?.["x-opencode-session"]);
  const zenPayg = { ...profile, baseUrl: "https://opencode.ai/zen/v1" };
  assert.equal(apiSessionProfile(zenPayg, "chat-one"), zenPayg);
  const other = { ...profile, baseUrl: "https://opencode.ai.example.org/inference/go/openai/v1" };
  assert.equal(apiSessionProfile(other), other);
});

test("MCP and Mail stores detect undecryptable secrets, short-circuit network calls, and enrich HTTP 401 guidance", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-cred-unavail-")));
  const codecA = {
    isAvailable: () => true,
    encrypt: (plain: string) => `keyA:${Buffer.from(plain, "utf8").toString("base64")}`,
    decrypt: (cipher: string) => {
      if (!cipher.startsWith("keyA:")) throw new Error("wrong keychain");
      return Buffer.from(cipher.slice(5), "base64").toString("utf8");
    },
  };
  const codecB = {
    isAvailable: () => true,
    encrypt: (plain: string) => `keyB:${Buffer.from(plain, "utf8").toString("base64")}`,
    decrypt: (cipher: string) => {
      if (!cipher.startsWith("keyB:")) throw new Error("wrong keychain");
      return Buffer.from(cipher.slice(5), "base64").toString("utf8");
    },
  };
  try {
    const storeA = new ConfigStore(dir, dir, codecA);
    await storeA.upsertMcpServer({
      id: "mcp-gh",
      name: "GitHub",
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: { Authorization: "Bearer ghp_secret_token" },
      enabled: true,
    });
    await storeA.upsertMailAccount({
      name: "Work Mail",
      preset: "custom",
      email: "user@example.com",
      imapHost: "imap.example.com",
      imapPort: 993,
      imapTls: true,
      smtpHost: "smtp.example.com",
      smtpPort: 465,
      smtpTls: true,
      username: "user@example.com",
      password: "mail-app-password",
      enabled: true,
    });
    await storeA.upsertMailAccount({
      name: "OAuth Mail",
      preset: "gmail",
      email: "oauth@example.com",
      imapHost: "imap.gmail.com",
      imapPort: 993,
      imapTls: true,
      smtpHost: "smtp.gmail.com",
      smtpPort: 465,
      smtpTls: true,
      username: "oauth@example.com",
      authType: "xoauth2",
      oauthProvider: "google",
      oauthAccessToken: "ya29.access",
      oauthRefreshToken: "1//refresh",
      enabled: true,
    });

    // Under original keychain, both MCP and Mail credentials read cleanly
    const okMcp = (await storeA.listMcpServers()).find((s) => s.id === "mcp-gh")!;
    assert.equal(okMcp.hasAuthToken, true);
    assert.equal(okMcp.credentialsUnavailable, undefined);
    const okMails = await storeA.listMailAccounts();
    assert.equal(
      okMails.every((m) => m.hasPassword && !m.credentialsUnavailable),
      true
    );

    // Simulate switching from dev Electron Safe Storage to packaged Veloom Safe Storage
    const storeB = new ConfigStore(dir, dir, codecB);
    const publicMcp = (await storeB.listMcpServers()).find((s) => s.id === "mcp-gh")!;
    assert.equal(publicMcp.credentialsUnavailable, true);
    assert.equal(publicMcp.hasAuthToken, false);

    const connMcp = (await storeB.listMcpServersWithAuth()).find((s) => s.id === "mcp-gh")!;
    assert.equal(connMcp.credentialsUnavailable, true);
    assert.equal(connMcp.hasAuthToken, false);
    assert.equal(connMcp.headers?.Authorization, undefined);

    // Bridge and tester must short-circuit with clear guidance without firing doomed HTTP requests
    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("should not call network when credentialsUnavailable");
    };
    const tested = await testMcpConnection(connMcp, spyFetch);
    assert.equal(tested.ok, false);
    assert.equal(tested.error, MCP_CREDENTIALS_UNAVAILABLE_ERROR);
    assert.equal(fetchCalls, 0);

    const bridge = new ExternalMcpBridge(spyFetch);
    const connected = await bridge.connectServers([connMcp], 5_000);
    assert.equal(connected.tools.length, 0);
    assert.equal(connected.warnings.length, 1);
    assert.match(connected.warnings[0]!, /本地凭据无法读取/);
    assert.equal(fetchCalls, 0);

    // Genuine HTTP 401/403 errors include actionable Chinese re-auth guidance
    assert.match(mcpConnectionError(new StreamableHTTPError(401, "Unauthorized")), /HTTP 401.*重新授权/);
    assert.match(mcpConnectionError(new StreamableHTTPError(403, "Forbidden")), /HTTP 403.*访问权限/);

    // Mail accounts under mismatched keychain also report credentialsUnavailable cleanly
    const brokenMails = await storeB.listMailAccounts();
    const pwdMail = brokenMails.find((m) => m.name === "Work Mail")!;
    assert.equal(pwdMail.credentialsUnavailable, true);
    assert.equal(pwdMail.hasPassword, false);
    const oauthMail = brokenMails.find((m) => m.name === "OAuth Mail")!;
    assert.equal(oauthMail.credentialsUnavailable, true);
    assert.equal(oauthMail.hasPassword, false);
    assert.equal(oauthMail.oauthNeedsReauth, true);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});
