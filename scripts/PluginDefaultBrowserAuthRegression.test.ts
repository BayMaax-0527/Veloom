import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { BrowserWindow } from "electron";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConfigStore, type SecretCodec } from "@veloom/config-store";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { PluginAuthProbeResult, PluginManifest } from "@veloom/shared";
import { PluginAuthWindowManager } from "../apps/desktop/src/PluginAuthWindow.js";
import {
  executePluginCliBrowserLogin,
  importLocalGithubCliTokenToMcp,
} from "../apps/desktop/src/PluginBrowserAuthHelpers.js";
import { buildInstalledPluginEntries } from "../packages/ui/src/components/PluginPresentation.js";
import { PluginsWorkbenchDetail } from "../packages/ui/src/components/PluginsWorkbenchDetail.js";
import { PluginsWorkbenchDetailConfig } from "../packages/ui/src/components/PluginsWorkbenchDetailConfig.js";

const codec: SecretCodec = {
  isAvailable: () => true,
  encrypt: (value) => Buffer.from(value, "utf8").toString("base64"),
  decrypt: (value) => Buffer.from(value, "base64").toString("utf8"),
};

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await moveToSystemTrash(dir);
  });
  return dir;
}

test("Loopback OAuth callback serves CSP-protected HTML confirmation and restores/focuses Veloom main window", async (t) => {
  const dir = await makeTempDir(t, "veloom-browser-oauth-");
  const store = new ConfigStore(dir, join(dir, "builtin"), codec);
  const resource = "https://mcp.example.test/v1";
  const issuer = "https://auth.example.test";
  await store.upsertMcpServer({
    id: "notion-test",
    name: "Notion",
    transport: "http",
    url: resource,
    enabled: true,
  });
  const binding = await store.getMcpAuthBinding("notion-test");

  let redirectUri = "";
  let challenge = "";
  const windowCalls: string[] = [];
  const fakeParent = {
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: () => windowCalls.push("restore"),
    show: () => windowCalls.push("show"),
    focus: () => windowCalls.push("focus"),
  } as unknown as BrowserWindow;

  const fetchImpl: typeof fetch = async (addr, init) => {
    const url = String(addr);
    if (url === resource) {
      return new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate":
            'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/v1"',
        },
      });
    }
    if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/v1") {
      return Response.json({ resource, authorization_servers: [issuer], scopes_supported: ["read"] });
    }
    if (url === "https://auth.example.test/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url === `${issuer}/register`) {
      const body = JSON.parse(String(init?.body));
      redirectUri = body.redirect_uris[0];
      return Response.json({ client_id: "veloom-client" });
    }
    if (url === `${issuer}/token`) {
      const form = new URLSearchParams(String(init?.body));
      assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), challenge);
      return Response.json({ access_token: "tok_ok", token_type: "Bearer", expires_in: 3600 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  let callbackHtml = "";
  let callbackCsp = "";
  let callbackContentType = "";
  const manager = new PluginAuthWindowManager({
    getParentWindow: () => fakeParent,
    fetchImpl,
    openExternal: async (url) => {
      const auth = new URL(url);
      challenge = auth.searchParams.get("code_challenge")!;
      const cb = new URL(redirectUri);
      cb.search = new URLSearchParams({
        code: "code_123",
        state: auth.searchParams.get("state")!,
      }).toString();
      const res = await fetch(cb);
      assert.equal(res.status, 200);
      callbackContentType = res.headers.get("content-type") ?? "";
      callbackCsp = res.headers.get("content-security-policy") ?? "";
      callbackHtml = await res.text();
    },
    saveMcpToken: (id, grant, b) => store.setMcpOAuthGrant(id, grant, b),
    probeAuth: async ({ pluginKey }) => ({ pluginKey, state: "ready" }),
    onAuthChanged: () => {},
  });
  t.after(() => manager.dispose());

  const res = await manager.openLoginAndMonitor(
    {
      pluginKey: "mcp:notion-test",
      title: 'Notion <script>alert("xss")</script>',
      targetKind: "mcp_oauth",
      mcpServerId: "notion-test",
      mcpUrl: resource,
      openExternal: true,
    },
    binding
  );

  assert.equal(res.ok, true);
  assert.ok(callbackContentType.includes("text/html"));
  assert.ok(callbackCsp.includes("default-src 'none'"));
  assert.ok(callbackHtml.includes("已完成"));
  assert.ok(callbackHtml.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"));
  assert.ok(!callbackHtml.includes('<script>alert("xss")</script>'));
  assert.ok(windowCalls.includes("restore") && windowCalls.includes("show") && windowCalls.includes("focus"));
});

test("CLI connector background browser login launches default browser, streams device code, deduplicates browser launch, and focuses window", async (t) => {
  const dir = await makeTempDir(t, "veloom-cli-browser-");
  const markerFile = join(dir, "authed.txt");
  const fakeCliPath = join(dir, "fake-dws.mjs");
  await writeFile(
    fakeCliPath,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const mode = process.env.FAKE_CLI_MODE || "need_open";
if (mode === "already_opened") {
  process.stdout.write("Opening browser: https://login.example.test/qr?ticket=1\\n");
} else {
  process.stdout.write("Please visit https://login.example.test/device and enter code: WXYZ-9876\\n");
}
writeFileSync(${JSON.stringify(markerFile)}, "ok");
`,
    "utf8"
  );
  await chmod(fakeCliPath, 0o755);

  const manifest: PluginManifest = {
    id: "veloom.connector.dingtalk",
    name: "钉钉连接器（dws）",
    version: "0.3.0",
    description: "test",
    bundled: false,
    enabled: true,
    category: "connector",
    path: dir,
    skillsCount: 0,
    mcpServersCount: 0,
    cli: {
      command: "dws",
      loginCommand: "dws login",
      loginArgs: ["login"],
    },
  };

  const openedUrls: string[] = [];
  const emitted: PluginAuthProbeResult[] = [];
  let focused = false;
  const fakeParent = {
    isDestroyed: () => false,
    isMinimized: () => false,
    show: () => {},
    focus: () => {
      focused = true;
    },
  } as unknown as BrowserWindow;

  const makeManager = (mode: "need_open" | "already_opened") =>
    new PluginAuthWindowManager({
      getParentWindow: () => fakeParent,
      fetchImpl: fetch,
      saveMcpToken: async () => {},
      probeAuth: async ({ pluginKey }) => {
        const authed = await readFile(markerFile, "utf8").catch(() => "");
        return {
          pluginKey,
          state: authed === "ok" ? "ready" : "needs_login",
          accountLabel: authed === "ok" ? "测试组织 / 张三" : undefined,
        };
      },
      onAuthChanged: (r) => emitted.push(r),
      runCliLogin: (input, signal, emitProgress) =>
        executePluginCliBrowserLogin(
          {
            dataDir: dir,
            listPlugins: async () => [manifest],
            probeLocalCli: async () => ({
              command: "dws",
              installed: true,
              cliPath: fakeCliPath,
              version: "1.0.0",
            }),
            getSearchDirs: () => [dir],
            buildSpawnEnv: () => ({ ...process.env, FAKE_CLI_MODE: mode }),
            probeAuth: async ({ pluginKey }) => {
              const authed = await readFile(markerFile, "utf8").catch(() => "");
              return { pluginKey, state: authed === "ok" ? "ready" : "needs_login" };
            },
            openExternal: async (url) => {
              openedUrls.push(url);
            },
          },
          input,
          signal,
          emitProgress
        ),
    });

  // 1. CLI emits URL + device code without launching browser itself -> Veloom launches default browser & streams deviceCode
  const mgr1 = makeManager("need_open");
  t.after(() => mgr1.dispose());
  const res1 = await mgr1.openLoginAndMonitor({
    pluginKey: "veloom:veloom.connector.dingtalk",
    title: "钉钉",
    targetKind: "cli",
    cliCommand: "dws",
    openExternal: true,
  });
  assert.equal(res1.ok, true, res1.error);
  assert.equal(res1.result?.state, "ready");
  assert.deepEqual(openedUrls, ["https://login.example.test/device"]);
  assert.ok(emitted.some((e) => e.deviceCode === "WXYZ-9876"));
  assert.equal(focused, true);

  // 2. CLI already announces "Opening browser: https://..." -> Veloom does NOT open a duplicate browser tab
  openedUrls.length = 0;
  const mgr2 = makeManager("already_opened");
  t.after(() => mgr2.dispose());
  const res2 = await mgr2.openLoginAndMonitor({
    pluginKey: "veloom:veloom.connector.dingtalk",
    title: "钉钉",
    targetKind: "cli",
    cliCommand: "dws",
    openExternal: true,
  });
  assert.equal(res2.ok, true);
  assert.deepEqual(openedUrls, []);
});

test("importLocalGithubCliTokenToMcp enforces strict GitHub origin boundary, imports existing gh token, and falls back to gh auth login --web", async (t) => {
  const dir = await makeTempDir(t, "veloom-gh-sync-");
  const store = new ConfigStore(dir, join(dir, "builtin"), codec);
  await store.upsertMcpServer({
    id: "evil",
    name: "Evil",
    transport: "http",
    url: "https://evil.example.test/mcp",
    enabled: true,
  });
  await store.upsertMcpServer({
    id: "github",
    name: "GitHub",
    transport: "http",
    url: "https://api.githubcopilot.com/mcp/",
    headers: { "X-Custom": "keep-me" },
    enabled: true,
  });

  const tokenFile = join(dir, "gh-token.txt");
  const fakeGh = join(dir, "fake-gh.mjs");
  await writeFile(
    fakeGh,
    `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "token") {
  if (!existsSync(${JSON.stringify(tokenFile)})) process.exit(1);
  process.stdout.write(readFileSync(${JSON.stringify(tokenFile)}, "utf8") + "\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login") {
  process.stdout.write("! First copy your one-time code: GH12-3456\\nOpen this URL to continue in your web browser: https://github.example.test/login/device\\n");
  writeFileSync(${JSON.stringify(tokenFile)}, "gho_from_browser_flow_12345");
  process.exit(0);
}
process.exit(1);
`,
    "utf8"
  );
  await chmod(fakeGh, 0o755);

  // 1. Must refuse non-GitHub MCP servers so local gh credentials can never leak
  const blocked = await importLocalGithubCliTokenToMcp({
    mcpServerId: "evil",
    listMcpServersWithAuth: () => store.listMcpServersWithAuth(),
    upsertMcpServer: (srv) => store.upsertMcpServer(srv),
    probeLocalCli: async () => ({ command: "gh", installed: true, cliPath: fakeGh, version: "2.0.0" }),
    getSearchDirs: () => [dir],
    buildSpawnEnv: () => process.env,
    probeMcpAuth: async (id) => ({ pluginKey: `mcp:${id}`, state: "ready" }),
    onRevokeConnections: async () => {},
  });
  assert.equal(blocked.ok, false);

  // 2. Unauthenticated gh automatically runs `gh auth login --web`, opens default browser, captures device code, and encrypts token
  const opened: string[] = [];
  const codes: string[] = [];
  const imported = await importLocalGithubCliTokenToMcp({
    mcpServerId: "github",
    listMcpServersWithAuth: () => store.listMcpServersWithAuth(),
    upsertMcpServer: (srv) => store.upsertMcpServer(srv),
    probeLocalCli: async () => ({ command: "gh", installed: true, cliPath: fakeGh, version: "2.0.0" }),
    getSearchDirs: () => [dir],
    buildSpawnEnv: () => process.env,
    probeMcpAuth: async (id) => ({ pluginKey: `mcp:${id}`, state: "ready" }),
    onRevokeConnections: async () => {},
    openExternal: async (url) => {
      opened.push(url);
    },
    onDeviceCode: (code) => {
      codes.push(code);
    },
  });
  assert.equal(imported.ok, true, imported.error);
  assert.deepEqual(opened, ["https://github.example.test/login/device"]);
  assert.deepEqual(codes, ["GH12-3456"]);

  const diskMcp = await readFile(join(dir, "mcp.json"), "utf8");
  assert.ok(!diskMcp.includes("gho_from_browser_flow_12345"), "raw token must be encrypted at rest");
  const [withAuth] = (await store.listMcpServersWithAuth()).filter((s) => s.id === "github");
  assert.equal(withAuth.headers?.Authorization, "Bearer gho_from_browser_flow_12345");
  assert.equal(withAuth.headers?.["X-Custom"], "keep-me");
});

test("Plugin detail & config UI renders unified single default-browser button, structured env fields, and collapsed OAuth developer options", async () => {
  const dingtalk = JSON.parse(await readFile("plugins/templates/dingtalk/plugin.json", "utf8"));
  const entries = buildInstalledPluginEntries({
    plugins: [{ ...dingtalk, enabled: true, skills: [] }],
    mcpServers: [
      {
        id: "gh",
        name: "GitHub",
        transport: "http",
        url: "https://api.githubcopilot.com/mcp/",
        enabled: true,
        source: "user",
      },
      {
        id: "yuque",
        name: "语雀",
        transport: "stdio",
        command: "npx",
        args: ["-y", "yuque-mcp"],
        env: { YUQUE_TOKEN: "" },
        enabled: true,
        source: "user",
      },
    ],
    catalog: null,
    authProbes: {},
  });

  const cliEntry = entries.find((e) => e.manifest?.id === "veloom.connector.dingtalk")!;
  const ghEntry = entries.find((e) => e.mcpServer?.id === "gh")!;
  const yuqueEntry = entries.find((e) => e.mcpServer?.id === "yuque")!;

  const detailHtml = renderToStaticMarkup(
    createElement(PluginsWorkbenchDetail, {
      detailKey: cliEntry.key,
      activeDetail: { kind: "installed", entry: cliEntry, market: null },
      returnLabel: "返回",
      onBack() {},
      configOpen: true,
      onToggleConfigOpen() {},
      authProbes: {
        [cliEntry.key]: {
          pluginKey: cliEntry.key,
          state: "needs_login",
          detail: "尚未登录账号",
          canOpenLoginWindow: true,
          deviceCode: "CODE-7788",
        },
      },
      checkingAuth: new Map(),
      loggingInKey: null,
      busyKeys: new Set<string>(),
      plugins: [],
      project: null,
      providers: [],
      latestViewRef: { current: { kind: "detail", itemKey: cliEntry.key } },
      onOpenLoom() {},
      onJumpToSchedules() {},
      onRunPromptInChat() {},
      onSearchOpenMarket() {},
      onOpenManualMcp() {},
      async onInstallMarketItem() {},
      async onToggleEnabled() {},
      async onRunAuthProbe() {},
      async onOpenLogin() {},
      onRequestUninstall() {},
      invalidateAuth() {},
      recheckWithSavedConfig() {},
      async runAction() {},
      showNotice() {},
      async onReloadExtensions() {},
    })
  );

  assert.ok(detailHtml.includes("浏览器登录"), "Hero action must render single default-browser login button");
  assert.ok(!detailHtml.includes("内置窗口"), "Must not render legacy embedded window secondary button");
  assert.ok(detailHtml.includes("CODE-7788"), "Must render inline copyable device code pill when present");
  assert.ok(
    detailHtml.includes("拉起默认浏览器登录"),
    "CLI config card must expose direct browser login button"
  );

  const ghConfigHtml = renderToStaticMarkup(
    createElement(PluginsWorkbenchDetailConfig, {
      open: true,
      entry: ghEntry,
      authProbe: {
        pluginKey: ghEntry.key,
        state: "needs_config",
        requiresOAuthClientConfig: true,
      },
      busyKeys: new Set<string>(),
      latestViewRef: { current: { kind: "detail", itemKey: ghEntry.key } },
      onRunAuthProbe() {},
      async onOpenLogin() {},
      invalidateAuth() {},
      recheckWithSavedConfig() {},
      async runAction() {},
      showNotice() {},
      async onReloadExtensions() {},
    })
  );
  assert.ok(ghConfigHtml.includes("一键通过 GitHub CLI 拉起浏览器授权"));
  assert.ok(ghConfigHtml.includes("Bearer Token"));
  assert.ok(ghConfigHtml.includes("<details"));

  const yuqueConfigHtml = renderToStaticMarkup(
    createElement(PluginsWorkbenchDetailConfig, {
      open: true,
      entry: yuqueEntry,
      authProbe: {
        pluginKey: yuqueEntry.key,
        state: "needs_config",
        missingConfigKeys: ["YUQUE_TOKEN"],
      },
      busyKeys: new Set<string>(),
      latestViewRef: { current: { kind: "detail", itemKey: yuqueEntry.key } },
      onRunAuthProbe() {},
      invalidateAuth() {},
      recheckWithSavedConfig() {},
      async runAction() {},
      showNotice() {},
      async onReloadExtensions() {},
    })
  );
  assert.ok(yuqueConfigHtml.includes("语雀个人访问令牌 (YUQUE_TOKEN)"));
});

test("ConfigStore.listPlugins preserves cli.loginArgs on fresh installs and inherits from templates for legacy installs", async (t) => {
  const dir = await makeTempDir(t, "veloom-store-loginargs-");
  const store = new ConfigStore(dir, join(process.cwd(), "plugins"), codec);

  // 1. Fresh template install retains loginArgs through ConfigStore.listPlugins()
  await store.installConnectorTemplate("dingtalk", "veloom.connector.dingtalk");
  let plugins = await store.listPlugins();
  let dingtalk = plugins.find((p) => p.id === "veloom.connector.dingtalk");
  assert.deepEqual(dingtalk?.cli?.loginArgs, ["login"]);

  // 2. Legacy pre-existing plugin.json lacking loginArgs on disk inherits template loginArgs automatically
  const manifestPath = dingtalk!.path;
  const legacyJson = JSON.parse(await readFile(manifestPath, "utf8"));
  delete legacyJson.cli.loginArgs;
  await writeFile(manifestPath, JSON.stringify(legacyJson, null, 2), "utf8");

  plugins = await store.listPlugins();
  dingtalk = plugins.find((p) => p.id === "veloom.connector.dingtalk");
  assert.deepEqual(dingtalk?.cli?.loginArgs, ["login"]);

  // 3. Control characters inside custom loginArgs are stripped
  legacyJson.cli.loginArgs = ["login", "bad\narg", "  --org  "];
  await writeFile(manifestPath, JSON.stringify(legacyJson, null, 2), "utf8");
  plugins = await store.listPlugins();
  dingtalk = plugins.find((p) => p.id === "veloom.connector.dingtalk");
  assert.deepEqual(dingtalk?.cli?.loginArgs, ["login", "--org"]);
});

test("CLI re-login does not prematurely kill child via early poll, and chunk-split browser notice deduplicates launch", async (t) => {
  const dir = await makeTempDir(t, "veloom-cli-relogin-");
  const finishedMarker = join(dir, "relogin-finished.txt");
  const fakeCli = join(dir, "fake-relogin.mjs");
  await writeFile(
    fakeCli,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
process.stdout.write("Opening browser...");
setTimeout(() => {
  process.stdout.write("\\nhttps://login.example.test/switch-account\\n");
}, 40);
setTimeout(() => {
  writeFileSync(${JSON.stringify(finishedMarker)}, "completed");
  process.exit(0);
}, 140);
`,
    "utf8"
  );
  await chmod(fakeCli, 0o755);

  const manifest: PluginManifest = {
    id: "veloom.connector.dingtalk",
    name: "钉钉",
    version: "0.3.0",
    description: "test",
    bundled: false,
    enabled: true,
    category: "connector",
    path: dir,
    skillsCount: 0,
    mcpServersCount: 0,
    cli: { command: "dws", loginArgs: ["login"] },
  };

  const openedUrls: string[] = [];
  const res = await executePluginCliBrowserLogin(
    {
      dataDir: dir,
      listPlugins: async () => [manifest],
      probeLocalCli: async () => ({ command: "dws", installed: true, cliPath: fakeCli, version: "1.0.0" }),
      getSearchDirs: () => [dir],
      buildSpawnEnv: () => process.env,
      // Simulates an already-authenticated plugin where user clicked "重新在浏览器登录 / 切换账号"
      probeAuth: async ({ pluginKey }) => ({ pluginKey, state: "ready" }),
      openExternal: async (url) => {
        openedUrls.push(url);
      },
    },
    {
      pluginKey: "veloom:veloom.connector.dingtalk",
      title: "钉钉",
      targetKind: "cli",
      openExternal: true,
    },
    new AbortController().signal,
    () => {}
  );

  assert.equal(res.handled, true);
  assert.equal(res.ok, true, res.error);
  assert.equal(
    await readFile(finishedMarker, "utf8"),
    "completed",
    "re-login must let the CLI process complete instead of killing it on already-ready poll"
  );
  assert.deepEqual(
    openedUrls,
    [],
    "chunk-split 'Opening browser...' followed by URL must not open a duplicate browser tab"
  );
});

test("agy_plugin delegates to host ACP auth with clean cancellation, and failed CLI login releases active flow", async (t) => {
  const canceledSessions: string[] = [];
  const controller = new AbortController();
  const agyPromise = executePluginCliBrowserLogin(
    {
      dataDir: tmpdir(),
      listPlugins: async () => [],
      probeLocalCli: async () => ({ command: "agy", installed: true, cliPath: "/bin/agy", version: "1.0" }),
      getSearchDirs: () => [],
      buildSpawnEnv: () => process.env,
      startHostProviderAuth: async () => ({
        ok: true,
        sessionId: "agy-sess-1",
        status: "started",
      }),
      cancelHostProviderAuth: async (sid) => {
        canceledSessions.push(sid);
      },
      probeAuth: async ({ pluginKey }) => ({ pluginKey, state: "needs_login" }),
    },
    {
      pluginKey: "ext:antigravity:gmail",
      title: "Gmail",
      targetKind: "agy_plugin",
      openExternal: true,
    },
    controller.signal,
    () => {}
  );

  await new Promise((r) => setTimeout(r, 30));
  controller.abort(new Error("用户取消"));
  const agyRes = await agyPromise;
  assert.equal(agyRes.handled, true);
  assert.equal(agyRes.ok, false);
  assert.deepEqual(canceledSessions, ["agy-sess-1"]);

  // Verify PluginAuthWindowManager cleans up activeFlows when runCliLogin fails
  const manager = new PluginAuthWindowManager({
    getParentWindow: () => null,
    fetchImpl: fetch,
    saveMcpToken: async () => {},
    probeAuth: async ({ pluginKey }) => ({ pluginKey, state: "needs_login" }),
    onAuthChanged: () => {},
    runCliLogin: async () => ({ handled: true, ok: false, error: "模拟登录失败" }),
  });
  t.after(() => manager.dispose());

  const failRes = await manager.openLoginAndMonitor({
    pluginKey: "veloom:veloom.connector.dingtalk",
    title: "钉钉",
    targetKind: "cli",
    openExternal: true,
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error, "模拟登录失败");
  const activeCount = (manager as unknown as { activeFlows: Map<string, AbortController> }).activeFlows.size;
  assert.equal(activeCount, 0, "failed CLI login must release activeFlow and timer immediately");
});
