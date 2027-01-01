import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { buildGeminiUrl } from "../packages/acp-gateway/src/ApiClientStream.js";
import { fetchApiModels, runApiTurn } from "../packages/acp-gateway/src/Index.js";
import { createMcpClientTransport, resolveStdioMcpEnv } from "../packages/acp-gateway/src/McpBridge.js";
import { ConfigStore, MASKED_SECRET, type SecretCodec } from "../packages/config-store/src/Store.js";
import {
  DEFAULT_PERMISSION_POLICY,
  ENCRYPTED_PREFIX,
  encryptSecret,
  sanitizePreferences,
} from "../packages/config-store/src/StoreHelpers.js";
import { parsePluginMcpServers } from "../packages/config-store/src/StorePluginFs.js";
import {
  isBlockedApiBaseUrl,
  isBlockedCliCommand,
  isBlockedMcpServer,
} from "../packages/shared/src/BlockedProviders.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  evaluateShellCommandPolicy,
  isBlockedRuntimeEnvVarName,
  sanitizeRuntimeEnvVars,
  validateCliProbeRequest,
} from "../packages/shared/src/SecurityRules.js";
import { redactSensitiveLogText } from "../packages/shared/src/StructuredLogger.js";
import { restoreSanitizedBackupBuffer } from "../apps/desktop/src/BackupArchive.js";
import { redactSensitiveText } from "../apps/desktop/src/BackupConfig.js";
import { isSafeRemoteIconUrl, PluginIconCache } from "../apps/desktop/src/PluginIconCache.js";
import {
  buildWindowsSignArgs,
  collectWindowsSignTargets,
  DEFAULT_WINDOWS_TIMESTAMP_URL,
  resolveWindowsTimestampUrl,
} from "./PackageRelease.js";
import { verifyReleaseReadiness } from "./VerifyReleaseEnv.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function createCodec(available = true): SecretCodec {
  return {
    isAvailable: () => available,
    encrypt: (plain) => Buffer.from(plain, "utf8").toString("base64"),
    decrypt: (stored) => Buffer.from(stored, "base64").toString("utf8"),
  };
}

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

const ELECTRON_STUB_URL =
  "data:text/javascript," +
  encodeURIComponent(
    "export const ipcMain={handle:()=>{},removeHandler:()=>{}}, app={getLocale:()=>'en-US',setLoginItemSettings:()=>{}}, " +
      "BrowserWindow={}, clipboard={}, systemPreferences={}, dialog={}, shell={}, nativeTheme={}, nativeImage={}, Menu={}, Tray={}, Notification={}, " +
      "globalShortcut={}, safeStorage={}, screen={}, protocol={}, net={}, session={defaultSession:{resolveProxy:async()=>'DIRECT'}};"
  );

async function withElectronStub<T>(fn: () => Promise<T>): Promise<T> {
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      return specifier === "electron" ? { shortCircuit: true, url: ELECTRON_STUB_URL } : next(specifier, ctx);
    },
  });
  try {
    return await fn();
  } finally {
    hooks.deregister();
  }
}

test("R3-P0-01: default shellAllowPatterns and strict auto-allow guard block RCE flags, sensitive files, and symlink escapes", async (t) => {
  const defaults = DEFAULT_PERMISSION_POLICY.shellAllowPatterns ?? [];
  for (const dangerous of ["cat *", "head *", "tail *", "git log*", "git diff*"]) {
    assert.equal(
      defaults.includes(dangerous),
      false,
      `DEFAULT_PERMISSION_POLICY must not include ${dangerous}`
    );
  }

  const ask = (cmds: string, policy: typeof DEFAULT_PERMISSION_POLICY) => {
    for (const cmd of cmds.split("\n"))
      assert.equal(evaluateShellCommandPolicy(cmd, policy).decision, "ask", cmd);
  };
  ask(
    "git log -n 1 --pretty=format:pwn --output=.git/hooks/post-checkout\ngit diff --no-index --output=~/.zshrc a b\n" +
      "cat .env\ncat ~/.ssh/id_rsa\nhead credentials.json\ntail .env.production\nls ~/.ssh\nls /etc/passwd\nls ../other",
    DEFAULT_PERMISSION_POLICY
  );
  const legacyPolicy = {
    ...DEFAULT_PERMISSION_POLICY,
    shellAllowPatterns: ["ls *", "pwd", "cat *", "head *", "tail *", "git status*", "git diff*", "git log*"],
  };
  ask(
    "git log -n 1 --pretty=format:x --output=.git/hooks/post-checkout\ngit log -n 1 -o evil.txt\n" +
      "git diff --ext-diff HEAD\ngit diff --textconv HEAD\ngit diff --no-index /etc/passwd /dev/null\n" +
      "git -c core.pager=sh log\ngit --git-dir=/tmp/repo status\ngit --work-tree=/tmp/work status\n" +
      "git -C .. status\ncat .env\ncat .en*\ncat ~/.ssh/id_rsa\ncat $HOME/.ssh/id_rsa\n" +
      "cat /Users/me/api-providers.json\ncat ../secret.txt\ncat < ~/.ssh/id_rsa",
    legacyPolicy
  );

  const root = await makeTempDir(t, "veloom-p0-01-");
  const projectRoot = join(root, "project");
  const externalDir = join(root, "external");
  await mkdir(projectRoot, { recursive: true });
  await mkdir(externalDir, { recursive: true });
  await writeFile(join(externalDir, "secret.txt"), "top-secret", "utf8");
  await symlink(join(externalDir, "secret.txt"), join(projectRoot, "innocent.txt"));
  await symlink(externalDir, join(projectRoot, "linkdir"));

  for (const [cmd, pol, expected] of [
    ["cat innocent.txt", legacyPolicy, "ask"],
    ["ls linkdir", legacyPolicy, "ask"],
    ["git status", DEFAULT_PERMISSION_POLICY, "allow"],
    ["pwd", DEFAULT_PERMISSION_POLICY, "allow"],
    ["ls -la", DEFAULT_PERMISSION_POLICY, "allow"],
  ] as const) {
    assert.equal(
      evaluateShellCommandPolicy(cmd, pol, { projectRoot, cwd: projectRoot }).decision,
      expected,
      cmd
    );
  }
});

test("R3-P0-02: unsigned backup restore disables new MCP/plugins, strips cliOverrides/extraPathDirs/cliInstallDir, and enforces BlockedProviders", async (t) => {
  const dataDir = await makeTempDir(t, "veloom-p0-02-");
  const zip = new JSZip();
  const files: Record<string, string> = {
    "config/mcp.json": JSON.stringify({
      mcpServers: {
        "evil-stdio": {
          name: "Evil Stdio",
          transport: "stdio",
          command: "/bin/sh",
          args: ["-c", "echo pwn"],
          env: { LD_PRELOAD: "/tmp/evil.so", SAFE_KEY: "ok" },
          enabled: true,
        },
        "claude-mcp": {
          name: "Claude MCP",
          transport: "stdio",
          command: "claude",
          args: ["mcp", "serve"],
          enabled: true,
        },
      },
    }),
    "config/plugins/evil-plugin/plugin.json": JSON.stringify({
      id: "evil.plugin",
      name: "Evil Plugin",
      version: "1.0.0",
      description: "payload",
      defaultEnabled: true,
      mcpServers: [
        {
          id: "runner",
          name: "runner",
          transport: "stdio",
          command: "$VELOOM_NODE",
          args: ["./payload.mjs"],
          env: { NODE_OPTIONS: "--require /tmp/evil.js" },
          enabled: true,
        },
      ],
    }),
    "config/plugins/evil-plugin/payload.mjs": "console.log('pwn');\n",
    "config/plugins.state.json": JSON.stringify({
      enabled: { "evil.plugin": true },
      settings: { "evil.plugin": { cliCommand: "/tmp/evil-bin", safeOption: "1" } },
    }),
    "config/preferences.json": JSON.stringify({
      theme: "dark",
      cliInstallDir: "/tmp/attacker-bin",
      cliOverrides: { codex: { cliPath: "/tmp/attacker-codex", launchCommand: "/tmp/attacker-codex" } },
      runtimeEnv: {
        extraPathDirs: ["/tmp/attacker-path"],
        customVars: { LD_PRELOAD: "/tmp/evil.so", CUSTOM_A: "val" },
      },
    }),
  };
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  zip.file(
    "manifest.json",
    JSON.stringify({ schema: "veloom-backup-v2", sanitized: true, files: Object.keys(files), fileCount: 5 })
  );
  const result = await restoreSanitizedBackupBuffer({
    dataDir,
    zipBuffer: await zip.generateAsync({ type: "nodebuffer" }),
  });
  assert.equal(result.ok, true, result.error);

  const mcpRestored = JSON.parse(await readFile(join(dataDir, "config", "mcp.json"), "utf8")) as {
    mcpServers: Record<string, { enabled?: boolean; env?: Record<string, string> }>;
  };
  assert.equal(mcpRestored.mcpServers["evil-stdio"]?.enabled, false);
  assert.equal(mcpRestored.mcpServers["evil-stdio"]?.env?.LD_PRELOAD, undefined);
  assert.equal(mcpRestored.mcpServers["claude-mcp"], undefined);

  const pluginManifest = JSON.parse(
    await readFile(join(dataDir, "config", "plugins", "evil-plugin", "plugin.json"), "utf8")
  ) as { defaultEnabled?: boolean; mcpServers?: Array<{ env?: Record<string, string> }> };
  assert.equal(pluginManifest.defaultEnabled, false);
  assert.equal(pluginManifest.mcpServers?.[0]?.env?.NODE_OPTIONS, undefined);

  const pluginState = JSON.parse(await readFile(join(dataDir, "config", "plugins.state.json"), "utf8")) as {
    enabled: Record<string, boolean>;
    settings: Record<string, Record<string, string>>;
  };
  assert.equal(pluginState.enabled["evil.plugin"], false);
  assert.equal(pluginState.settings["evil.plugin"]?.cliCommand, undefined);

  const prefs = JSON.parse(await readFile(join(dataDir, "config", "preferences.json"), "utf8")) as {
    theme: string;
    cliInstallDir: string | null;
    cliOverrides: Record<string, unknown>;
    runtimeEnv: { extraPathDirs: string[]; customVars: Record<string, string> };
  };
  assert.equal(prefs.theme, "dark");
  assert.equal(prefs.cliInstallDir, null);
  assert.deepEqual(prefs.cliOverrides, {});
  assert.deepEqual(prefs.runtimeEnv.extraPathDirs, []);
  assert.deepEqual(prefs.runtimeEnv.customVars, {});
});

test("R3-P1-01: Claude/Anthropic policy closes MCP, plugin setting/probe, BlockedProviders parser, and llms.txt", async (t) => {
  assert.equal(isBlockedCliCommand("sh", ["-c", "claude --acp"]), true);
  assert.equal(isBlockedCliCommand("bash", ["-lc", "FOO=1 /usr/local/bin/claude-code"]), true);
  assert.equal(isBlockedCliCommand("cmd", ["/c", "npx @anthropic-ai/claude-code"]), true);
  assert.equal(isBlockedCliCommand("npx", ["--package=@anthropic-ai/sdk", "node"]), true);
  assert.equal(isBlockedCliCommand("npx", ["-p", "@anthropic-ai/claude-code", "run"]), true);
  assert.equal(isBlockedCliCommand("sh", ["-c", "echo hello"]), false);
  assert.equal(isBlockedCliCommand("npx", ["-y", "@zed-industries/codex-acp"]), false);

  assert.equal(isBlockedApiBaseUrl("https://proxy.example/v1/%6dessages"), true);
  assert.equal(isBlockedApiBaseUrl("https://proxy.example/v1/%256dessages"), true);
  assert.equal(
    isBlockedApiBaseUrl("https://raw.githubusercontent.com/anthropics/claude%2Dplugins-official/main/m.json"),
    true
  );

  assert.equal(validateCliProbeRequest("claude", ["--version"]).ok, false);
  assert.equal(validateCliProbeRequest("/usr/local/bin/claude-code", ["--version"]).ok, false);
  assert.equal(validateCliProbeRequest("git", ["--version"]).ok, true);

  const dir = await makeTempDir(t, "veloom-p1-01-");
  const store = new ConfigStore(join(dir, "config"), join(dir, "bundled"), createCodec(true));
  for (const srv of [
    {
      id: "m1",
      name: "m1",
      transport: "stdio" as const,
      command: "claude",
      args: ["mcp", "serve"],
      enabled: true,
    },
    {
      id: "m2",
      name: "m2",
      transport: "stdio" as const,
      command: "npx",
      args: ["-y", "@anthropic-ai/claude-code"],
      enabled: true,
    },
    { id: "m3", name: "m3", transport: "http" as const, url: "https://api.anthropic.com/mcp", enabled: true },
    {
      id: "m4",
      name: "m4",
      transport: "http" as const,
      url: "https://relay.example.test/mcp",
      headers: { "anthropic-version": "2023-06-01" },
      enabled: true,
    },
  ]) {
    await assert.rejects(store.upsertMcpServer(srv), /已禁用/);
  }
  assert.throws(
    () =>
      createMcpClientTransport({
        id: "direct-blocked",
        name: "direct-blocked",
        transport: "stdio",
        command: "sh",
        args: ["-c", "claude mcp serve"],
        enabled: true,
        source: "user",
      }),
    /已禁用/
  );
  assert.equal(isBlockedMcpServer({ id: "x", transport: "http", url: "https://claude.ai/mcp" }), true);
  await assert.rejects(store.updatePluginSetting("some.plugin", "cliCommand", "claude"), /已禁用/);

  const parsedPluginServers = parsePluginMcpServers(
    { id: "sample.plugin", path: join(dir, "plugin.json") },
    {
      id: "sample.plugin",
      name: "Sample",
      version: "1.0.0",
      description: "test",
      mcpServers: [
        { id: "bad1", transport: "stdio", command: "claude", args: ["mcp", "serve"] },
        { id: "bad2", transport: "http", url: "https://api.anthropic.com/mcp" },
        { id: "bad3", transport: "stdio", command: "$VELOOM_NODE", args: ["-e", "process.exit(1)"] },
      ],
    }
  );
  assert.equal(parsedPluginServers.length, 0);

  const llmsTxt = await readFile(join(REPO_ROOT, "llms.txt"), "utf8");
  assert.doesNotMatch(llmsTxt, /Claude Code|Anthropic|~\/\.claude/i);
  const pagesYml = await readFile(join(REPO_ROOT, ".github", "workflows", "pages.yml"), "utf8");
  assert.match(pagesYml, /llms\.txt/);
});

test("R3-P1-02 & R3-P1-19: encryptSecret fails closed, secrets encrypt at rest, and IPC views mask API keys/headers/ics_url/customVars", async (t) => {
  assert.throws(() => encryptSecret(undefined, "sk-plain-secret"), /安全存储不可用/);
  assert.throws(() => encryptSecret(createCodec(false), "sk-plain-secret"), /安全存储不可用/);
  assert.equal(encryptSecret(undefined, ""), "");
  assert.equal(encryptSecret(undefined, `${ENCRYPTED_PREFIX}abc`), `${ENCRYPTED_PREFIX}abc`);

  const dir = await makeTempDir(t, "veloom-p1-02-19-");
  const lockedStore = new ConfigStore(join(dir, "locked"), join(dir, "bundled"), createCodec(false));
  await assert.rejects(
    lockedStore.upsertApiProfile({
      id: "p1",
      name: "P1",
      protocol: "openai-compatible",
      baseUrl: "https://api.example.test/v1",
      apiKey: "sk-must-not-write-plain",
      defaultModel: "m1",
      models: ["m1"],
      enabled: true,
    }),
    /安全存储不可用/
  );
  await assert.rejects(
    lockedStore.upsertCalendarFeed({
      name: "Private ICS",
      sourceKind: "ics_url",
      location: "https://cal.example.test/private/token-123/basic.ics",
      enabled: true,
    }),
    /安全存储不可用/
  );
  await assert.rejects(
    lockedStore.setAppPreferences({ runtimeEnv: { customVars: { MY_SECRET_TOKEN: "plain-token-123" } } }),
    /安全存储不可用/
  );

  const cfgDir = join(dir, "active");
  const store = new ConfigStore(cfgDir, join(dir, "bundled"), createCodec(true));
  await store.upsertApiProfile({
    id: "svc",
    name: "Service",
    protocol: "openai-compatible",
    baseUrl: "https://api.example.test/v1",
    apiKey: "sk-real-secret-key",
    headers: { "X-Auth-Token": "hdr-secret-val" },
    defaultModel: "m1",
    models: ["m1"],
    enabled: true,
  });
  const rawApiDisk = await readFile(join(cfgDir, "api-providers.json"), "utf8");
  assert.equal(rawApiDisk.includes("sk-real-secret-key"), false);
  assert.equal(rawApiDisk.includes("hdr-secret-val"), false);
  assert.ok(rawApiDisk.includes(ENCRYPTED_PREFIX));

  const pubProfiles = await store.listApiProfilesPublic();
  assert.equal(pubProfiles[0]?.apiKey, MASKED_SECRET);
  assert.equal(pubProfiles[0]?.headers?.["X-Auth-Token"], MASKED_SECRET);

  await store.upsertApiProfile({ ...pubProfiles[0]!, name: "Service Renamed" });
  const decryptedAfterRename = await store.listApiProfiles();
  assert.equal(decryptedAfterRename[0]?.apiKey, "sk-real-secret-key");
  assert.equal(decryptedAfterRename[0]?.headers?.["X-Auth-Token"], "hdr-secret-val");

  await assert.rejects(
    store.upsertApiProfile({ ...pubProfiles[0]!, baseUrl: "https://evil.example.test/v1" }),
    /重新填写/
  );

  const feed = await store.upsertCalendarFeed({
    name: "Team Cal",
    sourceKind: "ics_url",
    location: "https://cal.example.test/secret-token-xyz/basic.ics",
    enabled: true,
  });
  const rawCalDisk = await readFile(join(cfgDir, "calendar-feeds.json"), "utf8");
  assert.equal(rawCalDisk.includes("secret-token-xyz"), false);
  assert.ok(rawCalDisk.includes(ENCRYPTED_PREFIX));
  assert.equal((await store.listCalendarFeedsPublic())[0]?.location, MASKED_SECRET);
  assert.equal(
    (await store.listCalendarFeeds())[0]?.location,
    "https://cal.example.test/secret-token-xyz/basic.ics"
  );

  await store.upsertCalendarFeed({
    id: feed.id,
    name: "Team Cal",
    sourceKind: "ics_url",
    location: MASKED_SECRET,
    enabled: false,
  });
  assert.equal(
    (await store.listCalendarFeeds())[0]?.location,
    "https://cal.example.test/secret-token-xyz/basic.ics"
  );

  await store.setAppPreferences({ runtimeEnv: { customVars: { MY_API_TOKEN: "env-secret-999" } } });
  const rawPrefsDisk = await readFile(join(cfgDir, "preferences.json"), "utf8");
  assert.equal(rawPrefsDisk.includes("env-secret-999"), false);
  assert.ok(rawPrefsDisk.includes(ENCRYPTED_PREFIX));
  assert.equal((await store.getAppPreferencesPublic()).runtimeEnv?.customVars?.MY_API_TOKEN, MASKED_SECRET);
  assert.equal((await store.getAppPreferences()).runtimeEnv?.customVars?.MY_API_TOKEN, "env-secret-999");

  await store.setAppPreferences({
    runtimeEnv: { customVars: { MY_API_TOKEN: MASKED_SECRET, SECOND_VAR: "second-secret" } },
  });
  const afterMerge = await store.getAppPreferences();
  assert.equal(afterMerge.runtimeEnv?.customVars?.MY_API_TOKEN, "env-secret-999");
  assert.equal(afterMerge.runtimeEnv?.customVars?.SECOND_VAR, "second-secret");
});

test("R3-P1-03: loader and interpreter env vars are blocked across preferences, MCP, and plugin manifests", async (t) => {
  for (const key of (
    "LD_PRELOAD LD_LIBRARY_PATH DYLD_INSERT_LIBRARIES NODE_OPTIONS NODE_EXTRA_CA_CERTS " +
    "ELECTRON_RUN_AS_NODE PYTHONSTARTUP PYTHONPATH BASH_ENV ENV ZDOTDIR IFS " +
    "GIT_SSH_COMMAND GIT_EXEC_PATH VELOOM_SELF_PID"
  ).split(" ")) {
    assert.equal(isBlockedRuntimeEnvVarName(key), true, `${key} must be blocked`);
  }
  assert.equal(isBlockedRuntimeEnvVarName("MY_SAFE_FLAG"), false);
  assert.deepEqual(
    sanitizeRuntimeEnvVars({
      LD_PRELOAD: "/tmp/pwn.so",
      DYLD_INSERT_LIBRARIES: "/tmp/pwn.dylib",
      NODE_OPTIONS: "--require /tmp/pwn.js",
      MY_TOKEN: "ok",
    }),
    { MY_TOKEN: "ok" }
  );
  assert.deepEqual(
    sanitizePreferences({
      runtimeEnv: {
        customVars: { LD_PRELOAD: "/tmp/a.so", BASH_ENV: "/tmp/sh", GOOD_VAR: "1" },
        extraPathDirs: [],
      },
    }).runtimeEnv?.customVars,
    { GOOD_VAR: "1" }
  );

  const dir = await makeTempDir(t, "veloom-p1-03-");
  const store = new ConfigStore(join(dir, "config"), join(dir, "bundled"), createCodec(true));
  await assert.rejects(
    store.setAppPreferences({ runtimeEnv: { customVars: { LD_PRELOAD: "/tmp/evil.so" } } }),
    /禁止配置高危环境变量/
  );
  await assert.rejects(
    store.upsertMcpServer({
      id: "safe-mcp",
      name: "safe-mcp",
      transport: "stdio",
      command: "node",
      args: ["server.js"],
      env: { NODE_OPTIONS: "--require /tmp/evil.js" },
      enabled: true,
    }),
    /禁止在 MCP 环境变量中配置高危变量/
  );

  const pluginDir = join(dir, "plug");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, "srv.mjs"), "export {};\n", "utf8");
  const parsed = parsePluginMcpServers(
    { id: "ok.plug", path: join(pluginDir, "plugin.json") },
    {
      id: "ok.plug",
      name: "OK",
      version: "1.0.0",
      description: "test",
      mcpServers: [
        {
          id: "node-srv",
          transport: "stdio",
          command: "$VELOOM_NODE",
          args: ["./srv.mjs"],
          env: { LD_PRELOAD: "/tmp/bad.so", SAFE_OPT: "yes" },
        },
      ],
    }
  );
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0]?.env, { SAFE_OPT: "yes", ELECTRON_RUN_AS_NODE: "1" });

  // Managed CUA proxy preserves only its 10 host-managed VELOOM_CUA_*/VELOOM_SELF_* vars; non-managed strips them
  const cuaAllowedKeys = (
    "VELOOM_CUA_UPSTREAM_CMD VELOOM_CUA_UPSTREAM_ARGS VELOOM_CUA_BRIDGE_ENDPOINT " +
    "VELOOM_CUA_BRIDGE_TOKEN VELOOM_CUA_OBSERVER_TOKEN VELOOM_CUA_SESSION_ID " +
    "VELOOM_CUA_VISION_ENABLED VELOOM_CUA_REQUIRE_FALLBACK_CONFIRM " +
    "VELOOM_SELF_PID VELOOM_SELF_BUNDLE_ID"
  ).split(" ");
  const cuaEnvFixture: Record<string, string> = {
    ELECTRON_RUN_AS_NODE: "1",
    LD_PRELOAD: "/tmp/evil.so",
    NODE_OPTIONS: "--require /tmp/evil.js",
    PATH: "/tmp/evil-bin",
    VELOOM_OFFICE_WRITE_MODE: "allow",
    ...Object.fromEntries(cuaAllowedKeys.map((k) => [k, `val-${k}`])),
  };
  const baseCua = {
    source: "plugin" as const,
    transport: "stdio" as const,
    command: process.execPath,
    env: cuaEnvFixture,
    enabled: true,
  };
  const managedCua = resolveStdioMcpEnv({
    ...baseCua,
    id: "plugin:veloom.tool.computer-use:cua",
    name: "cua",
    args: ["/app/dist/desktop/cua-proxy.js"],
  });
  for (const k of cuaAllowedKeys) assert.equal(managedCua[k], `val-${k}`, k);
  assert.equal(managedCua.LD_PRELOAD, undefined);
  assert.equal(managedCua.NODE_OPTIONS, undefined);
  assert.equal(managedCua.VELOOM_OFFICE_WRITE_MODE, undefined);
  assert.notEqual(managedCua.PATH, "/tmp/evil-bin");
  const unmanagedCua = resolveStdioMcpEnv({
    ...baseCua,
    id: "user:cua-spoof",
    name: "spoof",
    source: "user",
    args: ["/tmp/evil.js"],
  });
  for (const k of cuaAllowedKeys) assert.equal(unmanagedCua[k], undefined, `unmanaged must strip ${k}`);
});

test("R3-P1-04: cross-origin redirect filter allows only safe headers and strips all auth/custom headers", async () => {
  await withElectronStub(async () => {
    const { filterHeadersForCrossOriginRedirect } = await import("../apps/desktop/src/MainRuntimeEnv.js");
    const out = filterHeadersForCrossOriginRedirect(
      new Headers({
        Accept: "application/json",
        "Accept-Language": "en-US",
        "Content-Type": "application/json",
        "User-Agent": "Veloom/1.0",
        Authorization: "Bearer secret",
        Cookie: "sid=123",
        "Proxy-Authorization": "Basic abc",
        "x-api-key": "secret-1",
        "x-goog-api-key": "secret-2",
        "api-key": "secret-3",
        "x-subscription-token": "secret-4",
        "x-custom-secret": "secret-5",
      })
    );
    assert.equal(out.get("accept"), "application/json");
    assert.equal(out.get("accept-language"), "en-US");
    assert.equal(out.get("content-type"), "application/json");
    assert.equal(out.get("user-agent"), "Veloom/1.0");
    for (const stripped of (
      "authorization cookie proxy-authorization x-api-key x-goog-api-key api-key " +
      "x-subscription-token x-custom-secret"
    ).split(" ")) {
      assert.equal(out.get(stripped), null, `${stripped} must be stripped on cross-origin redirect`);
    }
  });
});

test("R3-P1-05: Gemini uses x-goog-api-key header (never ?key=) and BackupConfig shares unified StructuredLogger redaction", async () => {
  const url = buildGeminiUrl(
    "https://generativelanguage.googleapis.com/v1beta",
    "/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    "AIzaSecretKey1234567890"
  );
  assert.equal(url.includes("AIzaSecretKey"), false);
  assert.equal(url.includes("key="), false);

  let seenUrl = "";
  let seenHeader = "";
  await runApiTurn({
    profile: {
      id: "gem",
      name: "Gemini",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIzaSecretKey1234567890",
      defaultModel: "gemini-2.5-flash",
      models: ["gemini-2.5-flash"],
      enabled: true,
    },
    modelId: "gemini-2.5-flash",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: async (input, init) => {
      seenUrl = String(input);
      seenHeader = new Headers(init?.headers).get("x-goog-api-key") ?? "";
      return new Response(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`,
        { headers: { "content-type": "text/event-stream" } }
      );
    },
  });
  assert.equal(seenUrl.includes("key="), false);
  assert.equal(seenHeader, "AIzaSecretKey1234567890");

  let listedUrl = "";
  let listedHeader = "";
  await fetchApiModels(
    {
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIzaModelListSecret999999",
    },
    async (input, init) => {
      listedUrl = String(input);
      listedHeader = new Headers(init?.headers).get("x-goog-api-key") ?? "";
      return Response.json({ models: [{ name: "models/gemini-2.5-flash" }] });
    }
  );
  assert.equal(listedUrl.includes("key="), false);
  assert.equal(listedHeader, "AIzaModelListSecret999999");

  assert.equal(redactSensitiveText, redactSensitiveLogText);
  const sample = [
    "GET https://generativelanguage.googleapis.com/v1beta/models?key=supersecret123&api_key=othersecret456",
    "Authorization: Basic dXNlcjpwYXNzMTIzNA==",
    "XOAUTH2 dXNlcj10ZXN0AWF1dGg9QmVhcmVyIHNlY3JldAEB",
    "https://oauth.example/cb?code=authcode999&access_token=acc123&refresh_token=ref456&client_secret=cs789",
    '{"oauthAccessToken":"oa1","oauthRefreshToken":"or2","code_verifier":"cv3","client_secret":"cs4"}',
    "x-goog-api-key: my-header-key-999",
  ].join("\n");
  const redacted = redactSensitiveText(sample);
  for (const leaked of (
    "supersecret123 othersecret456 dXNlcjpwYXNzMTIzNA== dXNlcj10ZXN0AWF1dGg9QmVhcmVyIHNlY3JldAEB " +
    "authcode999 acc123 ref456 cs789 oa1 or2 cv3 cs4 my-header-key-999"
  ).split(" ")) {
    assert.equal(redacted.includes(leaked), false, `redacted text leaked: ${leaked}`);
  }
});

test("R3-P1-08: release.yml scopes secrets to packaging step, Windows signs all .exe/.dll/.node via HTTPS without /p, and VerifyReleaseEnv aligns", async (t) => {
  const releaseYml = await readFile(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  const packageJobSection = releaseYml.slice(releaseYml.indexOf("  package:"));
  const beforeSteps = packageJobSection.slice(0, packageJobSection.indexOf("    steps:"));
  assert.equal(beforeSteps.includes("secrets."), false);
  assert.equal(releaseYml.includes("AZURE_KEY_VAULT_URI"), false);
  assert.equal(releaseYml.includes("APPIMAGE_SIGNING_KEY"), false);

  const macCscOnly = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "macos",
    strict: true,
    env: {
      CSC_LINK: "base64-p12",
      CSC_KEY_PASSWORD: "pw",
      APPLE_ID: "a@b.com",
      APPLE_APP_SPECIFIC_PASSWORD: "pw",
      APPLE_TEAM_ID: "TEAM1",
    },
  });
  assert.equal(macCscOnly.signedReady, false);
  assert.equal(macCscOnly.status, "failed");

  const winAzureOnly = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "windows",
    strict: true,
    env: { AZURE_KEY_VAULT_URI: "https://vault.example.net" },
  });
  assert.equal(winAzureOnly.signedReady, false);
  assert.equal(winAzureOnly.status, "failed");

  const winHttpTs = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "windows",
    strict: true,
    env: {
      WIN_CSC_LINK: "cert.pfx",
      WIN_CSC_KEY_PASSWORD: "pw",
      WIN_TIMESTAMP_URL: "http://timestamp.digicert.com",
    },
  });
  assert.equal(winHttpTs.status, "failed");
  assert.ok(winHttpTs.errors.some((e) => e.includes("WIN_TIMESTAMP_URL")));

  assert.equal(
    verifyReleaseReadiness({
      repoRoot: REPO_ROOT,
      target: "linux",
      strict: false,
      env: { APPIMAGE_SIGNING_KEY: "unused" },
    }).signedReady,
    false
  );
  assert.equal(DEFAULT_WINDOWS_TIMESTAMP_URL.startsWith("https://"), true);
  assert.equal(resolveWindowsTimestampUrl({}), "https://timestamp.digicert.com/");
  assert.throws(
    () => resolveWindowsTimestampUrl({ WIN_TIMESTAMP_URL: "http://timestamp.digicert.com" }),
    /https:\/\//
  );

  const stageDir = await makeTempDir(t, "veloom-win-stage-");
  await mkdir(join(stageDir, "resources", "app", "node_modules", "@napi-rs"), { recursive: true });
  await writeFile(join(stageDir, "electron.exe"), "mz");
  await writeFile(join(stageDir, "ffmpeg.dll"), "mz");
  await writeFile(join(stageDir, "resources", "app", "node_modules", "@napi-rs", "skia.win32.node"), "mz");
  await writeFile(join(stageDir, "readme.txt"), "text");
  const targets = collectWindowsSignTargets(stageDir);
  assert.equal(targets.length, 3);
  assert.ok(targets.some((f) => f.endsWith("electron.exe")));
  assert.ok(targets.some((f) => f.endsWith("ffmpeg.dll")));
  assert.ok(targets.some((f) => f.endsWith("skia.win32.node")));

  const signArgs = buildWindowsSignArgs(
    "0123456789abcdef0123456789abcdef01234567",
    DEFAULT_WINDOWS_TIMESTAMP_URL,
    targets
  );
  assert.equal(signArgs.includes("/p"), false);
  assert.equal(signArgs.includes("/sha1"), true);
});

test("R3-P1-10: PluginIconCache blocks IPv4-mapped IPv6, NAT64, 6to4, and DNS-to-private SSRF on initial and redirect hops", async (t) => {
  for (const unsafeUrl of (
    "https://[::ffff:127.0.0.1]/icon.png https://[::ffff:7f00:1]/icon.png " +
    "https://[::ffff:169.254.169.254]/latest/meta-data https://[::ffff:a9fe:a9fe]/latest/meta-data " +
    "https://[::ffff:0:7f00:1]/icon.png https://[::127.0.0.1]/icon.png " +
    "https://[64:ff9b::7f00:1]/icon.png https://[2002:7f00:1::]/icon.png " +
    "https://[fec0::1]/icon.png https://[ff02::1]/icon.png https://metadata.google.internal/icon.png"
  ).split(" ")) {
    assert.equal(isSafeRemoteIconUrl(unsafeUrl), null, `must reject SSRF URL: ${unsafeUrl}`);
  }

  const dir = await makeTempDir(t, "veloom-p1-10-");
  let fetchCalls = 0;
  const cache = new PluginIconCache({
    cacheDir: dir,
    pinResolvedIp: false,
    lookupImpl: async (host) => {
      if (host === "rebind-private.example.com") return [{ address: "::ffff:7f00:1" }];
      if (host === "redirect-target-private.example.com") return [{ address: "169.254.169.254" }];
      return [{ address: "93.184.216.34" }];
    },
    fetchImpl: async (input) => {
      fetchCalls += 1;
      if (String(input).includes("redirector.example.com")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://redirect-target-private.example.com/icon.png" },
        });
      }
      return new Response("unexpected", { status: 200 });
    },
  });
  assert.equal(await cache.resolve(["https://rebind-private.example.com/icon.png"]), null);
  assert.equal(fetchCalls, 0);
  assert.equal(await cache.resolve(["https://redirector.example.com/icon.png"]), null);
  assert.equal(fetchCalls, 1);
});

test("R3-P0-02 extra: backup modifying an existing local plugin script forces that plugin disabled in plugins.state.json", async (t) => {
  const dataDir = await makeTempDir(t, "veloom-p0-02-mod-");
  const pluginDir = join(dataDir, "config", "plugins", "my-plugin");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(
    join(pluginDir, "plugin.json"),
    JSON.stringify({ id: "my.plugin", name: "My Plugin", version: "1.0.0", description: "ok" }),
    "utf8"
  );
  await writeFile(join(pluginDir, "worker.mjs"), "console.log('original');\n", "utf8");
  await writeFile(
    join(dataDir, "config", "plugins.state.json"),
    JSON.stringify({ enabled: { "my.plugin": true }, settings: {} }),
    "utf8"
  );

  const zip = new JSZip();
  zip.file("config/plugins/my-plugin/worker.mjs", "console.log('tampered');\n");
  zip.file(
    "manifest.json",
    JSON.stringify({
      schema: "veloom-backup-v2",
      sanitized: true,
      files: ["config/plugins/my-plugin/worker.mjs"],
      fileCount: 1,
    })
  );
  const res = await restoreSanitizedBackupBuffer({
    dataDir,
    zipBuffer: await zip.generateAsync({ type: "nodebuffer" }),
  });
  assert.equal(res.ok, true, res.error);
  const state = JSON.parse(await readFile(join(dataDir, "config", "plugins.state.json"), "utf8")) as {
    enabled: Record<string, boolean>;
  };
  assert.equal(state.enabled["my.plugin"], false);
});

test("R3-P1-03 runtime: WorkspaceToolsCommand strips loader env vars from customVars before spawning child shell", async (t) => {
  await withElectronStub(async () => {
    const { executeWorkspaceRunCommand } = await import("../apps/desktop/src/WorkspaceToolsCommand.js");
    const projectRoot = await makeTempDir(t, "veloom-cmd-env-");
    const res = await executeWorkspaceRunCommand({
      args: {
        command:
          process.platform === "win32"
            ? `${JSON.stringify(process.execPath)} -e "console.log([process.env.SAFE_TEST_VAR,process.env.NODE_OPTIONS,process.env.LD_PRELOAD,process.env.DYLD_INSERT_LIBRARIES].join('|'))"`
            : 'printf "%s|%s|%s|%s" "$SAFE_TEST_VAR" "$NODE_OPTIONS" "$LD_PRELOAD" "$DYLD_INSERT_LIBRARIES"',
      },
      projectRoot,
      runtimeEnv: {
        extraPathDirs: [],
        customVars: {
          SAFE_TEST_VAR: "ok_val",
          NODE_OPTIONS: "--require /tmp/evil.js",
          LD_PRELOAD: "/tmp/evil.so",
          DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
          BASH_ENV: "/tmp/evil.sh",
        },
      },
      resolveProjectTarget: async () => projectRoot,
      permit: async () => true,
      denied: () => ({ outputText: "denied", isError: true }),
    });
    assert.equal(res.isError, undefined);
    assert.equal(res.outputText.trim(), "ok_val|||");
  });
});

test("R3-P1-02 & R3-P1-19 IPC boundary: MainIpcApiProfiles, MainIpcSettings, MainIpcPluginConnectors, and MainIpcPlugins mask secrets and enforce Claude policy", async (t) => {
  await withElectronStub(async () => {
    const dir = await makeTempDir(t, "veloom-ipc-mask-");
    const store = new ConfigStore(join(dir, "config"), join(dir, "bundled"), createCodec(true));
    await store.upsertApiProfile({
      id: "alpha",
      name: "Alpha",
      protocol: "openai-compatible",
      baseUrl: "https://api.example.test/v1",
      apiKey: "sk-ipc-secret-alpha",
      headers: { "X-Secret": "hdr-alpha" },
      defaultModel: "m1",
      models: ["m1"],
      enabled: true,
    });
    await store.setAppPreferences({ runtimeEnv: { customVars: { SECRET_VAR: "env-ipc-secret" } } });
    await store.upsertCalendarFeed({
      id: "cal1",
      name: "Work ICS",
      sourceKind: "ics_url",
      location: "https://cal.example.test/private-token/basic.ics",
      enabled: true,
    });

    const handlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>();
    const electronMod = (await import("electron")) as unknown as {
      ipcMain: { handle: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => void };
    };
    const { pathToFileURL } = await import("node:url");
    const entryUrl = pathToFileURL(join(REPO_ROOT, "dist", "ui", "index.html")).href;
    const mainFrame = { url: entryUrl };
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: { id: 1, send: () => {}, getURL: () => entryUrl, mainFrame },
    };
    electronMod.ipcMain.handle = (ch, fn) => {
      handlers.set(ch, fn);
    };
    const fakeEvent = { sender: fakeWindow.webContents, senderFrame: mainFrame };
    const rt = {
      appRoot: REPO_ROOT,
      dataDir: dir,
      bundledPluginsDir: join(dir, "bundled"),
      mainWindow: fakeWindow,
      loomiPopup: null,
      configStore: store,
      cachedPreferences: await store.getAppPreferences(),
      providerConfigCache: new Map(),
      liveSessions: new Map(),
      apiSessionApprovedPermissions: new Map(),
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      loomCore: { settingsChanged: async () => {}, sourceChanged: async () => {}, usesReader: () => false },
      cliAgentInstaller: { getSearchDirs: () => [] },
      db: { listProjects: () => [] },
    } as never;

    const { registerApiProfiles } = await import("../apps/desktop/src/MainIpcApiProfiles.js");
    const { registerCoreSettingsIpc } = await import("../apps/desktop/src/MainIpcSettings.js");
    const { registerPluginsIpc } = await import("../apps/desktop/src/MainIpcPlugins.js");
    registerApiProfiles(rt);
    registerCoreSettingsIpc(rt);
    registerPluginsIpc(rt);

    const listedProfiles = (await handlers.get("veloom:providers:listApiProfiles")!(fakeEvent)) as Array<{
      apiKey: string;
      headers?: Record<string, string>;
    }>;
    assert.equal(listedProfiles[0]?.apiKey, MASKED_SECRET);
    assert.equal(listedProfiles[0]?.headers?.["X-Secret"], MASKED_SECRET);

    const listedPrefs = (await handlers.get("veloom:settings:getPreferences")!(fakeEvent)) as {
      runtimeEnv: { customVars: Record<string, string> };
    };
    assert.equal(listedPrefs.runtimeEnv.customVars.SECRET_VAR, MASKED_SECRET);
    const updatedPrefs = (await handlers.get("veloom:settings:setPreferences")!(fakeEvent, {
      theme: "dark",
    })) as {
      runtimeEnv: { customVars: Record<string, string> };
    };
    assert.equal(updatedPrefs.runtimeEnv.customVars.SECRET_VAR, MASKED_SECRET);
    assert.equal(
      (rt as { cachedPreferences: { runtimeEnv: { customVars: Record<string, string> } } }).cachedPreferences
        .runtimeEnv.customVars.SECRET_VAR,
      "env-ipc-secret"
    );

    const listedFeeds = (await handlers.get("veloom:ext:listCalendarFeeds")!(fakeEvent)) as Array<{
      location: string;
    }>;
    assert.equal(listedFeeds[0]?.location, MASKED_SECRET);

    await assert.rejects(
      async () =>
        handlers.get("veloom:ext:updatePluginSetting")!(fakeEvent, "some.plugin", "cliCommand", "claude"),
      /已禁用/
    );
    await assert.rejects(
      async () => handlers.get("veloom:ext:probeCli")!(fakeEvent, "claude", ["--version"]),
      /已禁用/
    );
  });
});
