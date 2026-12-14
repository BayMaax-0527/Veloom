import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import {
  computeProviderLaunchFingerprint,
  invalidateProviderLaunchCache,
  prepareInteractiveProviderLaunch,
} from "../apps/desktop/src/AcpProviderLaunchRegistry.js";
import {
  collectOfficialKeysFromNames,
  mergeInteractiveMcpServersWithOfficialPrecedence,
  normalizeMcpCanonicalKey,
  shouldPreferOfficialOverGenericMcp,
} from "../apps/desktop/src/StdioMcpPathResolver.js";

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function createExecutable(filePath: string, content = "#!/bin/sh\nexit 0\n"): Promise<void> {
  await mkdir(join(filePath, ".."), { recursive: true });
  await writeFile(filePath, content, "utf8");
  await chmod(filePath, 0o755);
}

test("normalizeMcpCanonicalKey and official-first MCP precedence prefer official tools without hiding unrelated generic MCPs", () => {
  assert.equal(normalizeMcpCanonicalKey("computer-use"), "computer-use");
  assert.equal(normalizeMcpCanonicalKey("computer_use_mcp"), "computer-use");
  assert.equal(normalizeMcpCanonicalKey("@openai/computer-use-mcp-server"), "computer-use");
  assert.equal(normalizeMcpCanonicalKey("agy:gmail"), "gmail");
  assert.equal(normalizeMcpCanonicalKey("chrome-devtools-plugin"), "chrome-devtools");
  assert.equal(normalizeMcpCanonicalKey("github-enterprise"), "github-enterprise");
  assert.equal(normalizeMcpCanonicalKey("mcp"), "mcp");

  const codexOfficial = collectOfficialKeysFromNames(["computer-use", "github"]);
  assert.equal(shouldPreferOfficialOverGenericMcp("computer-use-mcp", "mcp-1", codexOfficial), true);
  assert.equal(shouldPreferOfficialOverGenericMcp("github-mcp-server", "mcp-2", codexOfficial), true);
  assert.equal(shouldPreferOfficialOverGenericMcp("github-enterprise", "mcp-3", codexOfficial), false);
  assert.equal(
    shouldPreferOfficialOverGenericMcp(
      "veloom-workspace",
      "veloom-workspace",
      collectOfficialKeysFromNames(["veloom-workspace"])
    ),
    false
  );

  const mergedForCodex = mergeInteractiveMcpServersWithOfficialPrecedence({
    baseServers: [{ name: "veloom-workspace", command: "node", args: ["ws.js"], env: [] }],
    genericServers: [
      {
        id: "cua-generic",
        server: { name: "computer-use-mcp", command: "npx", args: ["-y", "cua"], env: [] },
      },
      {
        id: "notion-generic",
        server: { name: "notion-mcp", command: "npx", args: ["-y", "notion"], env: [] },
      },
    ],
    officialToolKeys: codexOfficial,
  });
  assert.deepEqual(
    mergedForCodex.map((s) => s.name),
    ["veloom-workspace", "notion-mcp"]
  );

  // Without official computer-use (e.g., Antigravity), generic fallback IS included.
  const mergedForAgy = mergeInteractiveMcpServersWithOfficialPrecedence({
    baseServers: [{ name: "veloom-workspace", command: "node", args: ["ws.js"], env: [] }],
    extraVendorServers: [{ name: "custom-agy-tool", command: "/abs/tool", args: [], env: [] }],
    genericServers: [
      {
        id: "cua-generic",
        server: { name: "computer-use-mcp", command: "npx", args: ["-y", "cua"], env: [] },
      },
      {
        id: "dup-vendor",
        server: { name: "custom-agy-tool-mcp", command: "npx", args: ["-y", "dup"], env: [] },
      },
    ],
    officialToolKeys: collectOfficialKeysFromNames(["gmail", "gemini-api-docs"]),
  });
  assert.deepEqual(
    mergedForAgy.map((s) => s.name),
    ["veloom-workspace", "custom-agy-tool", "computer-use-mcp"]
  );
});

test("codex adapter resolves relative native MCP paths into CODEX_CONFIG, appends plugin bin, and keeps disk files untouched", async () => {
  const root = await makeTempDir("veloom-launch-codex-");
  try {
    invalidateProviderLaunchCache("codex");
    const codexHome = join(root, ".codex");
    const cuaBin = join(
      codexHome,
      "computer-use",
      "Codex Computer Use.app",
      "Contents",
      "SharedSupport",
      "SkyComputerUseClient.app",
      "Contents",
      "MacOS",
      "SkyComputerUseClient"
    );
    await createExecutable(cuaBin);
    const pluginBinDir = join(codexHome, "plugins", "cache", "openai-curated", "sample-tool", "1.0.0", "bin");
    const disabledPluginBinDir = join(
      codexHome,
      "plugins",
      "cache",
      "openai-curated",
      "disabled-plugin",
      "1.0.0",
      "bin"
    );
    await mkdir(pluginBinDir, { recursive: true });
    await mkdir(disabledPluginBinDir, { recursive: true });
    const configToml = join(codexHome, "config.toml");
    await writeFile(configToml, "# untouched user config\n", "utf8");

    const fakeCodex = join(root, "fake-codex");
    const mcpList = [
      {
        name: "computer-use",
        enabled: true,
        transport: {
          type: "stdio",
          command:
            "./Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient",
          args: ["mcp"],
          cwd: ".",
        },
      },
      {
        name: "disabled-official",
        enabled: false,
        transport: { type: "http", url: "https://example.com/mcp" },
      },
      {
        name: "broken-official",
        enabled: true,
        transport: { type: "stdio", command: "./missing/does-not-exist", args: [] },
      },
    ];
    const pluginList = [
      { name: "sample-tool", enabled: true, installed: true },
      { name: "disabled-plugin", enabled: false, installed: true },
    ];
    await createExecutable(
      fakeCodex,
      `#!/bin/sh
if [ "$1" = "plugin" ]; then
  echo '${JSON.stringify(pluginList)}'
else
  echo '${JSON.stringify(mcpList)}'
fi
`
    );

    const prepared = await prepareInteractiveProviderLaunch({
      provider: {
        id: "codex",
        cliPath: fakeCodex,
        launchCommand: "codex-acp",
        launchArgs: [],
      },
      baseEnv: { PATH: "/usr/bin:/bin", CODEX_HOME: codexHome },
      homeDir: root,
    });

    assert.ok(prepared.env.CODEX_CONFIG);
    const parsed = JSON.parse(prepared.env.CODEX_CONFIG!);
    assert.equal(parsed.mcp_servers["computer-use"].command, cuaBin);
    assert.equal(prepared.officialToolKeys.has("computer-use"), true);
    // Disabled or unresolvable official entries must NOT suppress generic Veloom fallbacks.
    assert.equal(prepared.officialToolKeys.has("disabled-official"), false);
    assert.equal(prepared.officialToolKeys.has("broken-official"), false);
    assert.equal((prepared.env.PATH ?? "").split(delimiter).includes(pluginBinDir), true);
    assert.equal((prepared.env.PATH ?? "").split(delimiter).includes(disabledPluginBinDir), false);
    assert.equal(await readFile(configToml, "utf8"), "# untouched user config\n");
  } finally {
    invalidateProviderLaunchCache("codex");
    await rm(root, { recursive: true, force: true });
  }
});

test("claude adapter keeps native placeholders deduplicated, isolates project-scoped/disabled plugins, and keeps effectiveSignature stable across ~/.claude.json runtime churn", async () => {
  const root = await makeTempDir("veloom-launch-claude-");
  try {
    invalidateProviderLaunchCache("claude");
    const pluginDir = join(root, ".claude", "plugins", "cache", "demo-plugin");
    const otherProjPluginDir = join(root, ".claude", "plugins", "cache", "project-only-plugin");
    const disabledInSettingsDir = join(root, ".claude", "plugins", "cache", "settings-disabled-plugin");
    const helperBin = join(pluginDir, "bin", "demo-mcp");
    const relBin = join(pluginDir, "bin", "rel-mcp");
    const healthyAbsBin = join(root, "abs-healthy-mcp");
    const secretBin = join(pluginDir, "bin", "secret-mcp");
    const otherProjBin = join(otherProjPluginDir, "bin", "other-mcp");
    const disabledSettingsBin = join(disabledInSettingsDir, "bin", "off-mcp");
    await createExecutable(helperBin);
    await createExecutable(relBin);
    await createExecutable(healthyAbsBin);
    await createExecutable(secretBin);
    await createExecutable(otherProjBin);
    await createExecutable(disabledSettingsBin);

    await writeFile(
      join(pluginDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "demo-placeholder": {
            command: "${CLAUDE_PLUGIN_ROOT}/bin/demo-mcp",
            args: ["--mode", "stdio"],
          },
          "broken-relative": {
            command: "./bin/rel-mcp",
            args: ["--stdio"],
          },
          "healthy-abs": {
            command: healthyAbsBin,
            args: [],
          },
          "secret-relative": {
            command: "./bin/secret-mcp",
            env: { MY_API_TOKEN: "top-secret" },
          },
          "traversal-blocked": {
            command: "../../../../bin/sh",
          },
          "arg-traversal-blocked": {
            command: "${CLAUDE_PLUGIN_ROOT}/bin/demo-mcp",
            args: ["${CLAUDE_PLUGIN_ROOT}/../../../../etc/passwd"],
          },
        },
      }),
      "utf8"
    );
    await writeFile(
      join(otherProjPluginDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { "other-proj-mcp": { command: "./bin/other-mcp" } } }),
      "utf8"
    );
    await writeFile(
      join(disabledInSettingsDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { "off-mcp": { command: "./bin/off-mcp" } } }),
      "utf8"
    );

    await mkdir(join(root, ".claude", "plugins"), { recursive: true });
    await writeFile(
      join(root, ".claude", "settings.json"),
      JSON.stringify({
        enabledPlugins: { "settings-disabled-plugin@official": false },
      }),
      "utf8"
    );
    await writeFile(
      join(root, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({
        plugins: {
          "demo-plugin@official": [{ installPath: pluginDir, scope: "user" }],
          "project-only-plugin@official": [
            { installPath: otherProjPluginDir, scope: "project", projectPath: "/repo-a" },
          ],
          "settings-disabled-plugin@official": [{ installPath: disabledInSettingsDir, scope: "user" }],
        },
      }),
      "utf8"
    );

    const claudeJsonPath = join(root, ".claude.json");
    await writeFile(
      claudeJsonPath,
      JSON.stringify({
        numStartups: 1,
        oauthAccount: { secretToken: "never-read-this" },
        mcpServers: {
          "claude-remote": { url: "https://mcp.example.com" },
        },
      }),
      "utf8"
    );

    const prepared = await prepareInteractiveProviderLaunch({
      provider: {
        id: "claude",
        cliPath: "/usr/local/bin/claude",
        launchCommand: "claude-agent-acp",
        launchArgs: [],
      },
      baseEnv: { PATH: "/usr/bin:/bin" },
      projectPath: "/repo-b",
      homeDir: root,
    });

    // Only genuinely broken non-secret relative entry is repaired into extraMcpServers (native ${CLAUDE_PLUGIN_ROOT} is NOT duplicated!).
    assert.deepEqual(
      prepared.extraMcpServers.map((s) => s.name),
      ["broken-relative"]
    );
    assert.equal("command" in prepared.extraMcpServers[0] ? prepared.extraMcpServers[0].command : "", relBin);
    assert.equal(prepared.officialToolKeys.has("demo-placeholder"), true);
    assert.equal(prepared.officialToolKeys.has("broken-relative"), true);
    assert.equal(prepared.officialToolKeys.has("healthy-abs"), true);
    assert.equal(prepared.officialToolKeys.has("claude-remote"), true);
    // Unrepaired secret relative MCP must NOT blackhole working generic fallback!
    assert.equal(prepared.officialToolKeys.has("secret-relative"), false);
    assert.equal(prepared.officialToolKeys.has("traversal-blocked"), false);
    assert.equal(prepared.officialToolKeys.has("arg-traversal-blocked"), false);
    // Cross-project and settings-disabled plugins are strictly isolated!
    assert.equal(prepared.officialToolKeys.has("other-proj-mcp"), false);
    assert.equal(prepared.officialToolKeys.has("off-mcp"), false);
    assert.equal((prepared.env.PATH ?? "").split(delimiter).includes(join(pluginDir, "bin")), true);
    assert.equal((prepared.env.PATH ?? "").split(delimiter).includes(join(otherProjPluginDir, "bin")), false);
    assert.equal(
      (prepared.env.PATH ?? "").split(delimiter).includes(join(disabledInSettingsDir, "bin")),
      false
    );

    // Volatile runtime metadata churn in ~/.claude.json must NOT change effectiveSignature (prevents per-turn session restarts!)
    await writeFile(
      claudeJsonPath,
      JSON.stringify({
        numStartups: 2,
        lastCost: 0.042,
        mcpServers: {
          "claude-remote": { url: "https://mcp.example.com" },
        },
      }),
      "utf8"
    );
    const afterRuntimeChurn = await prepareInteractiveProviderLaunch({
      provider: {
        id: "claude",
        cliPath: "/usr/local/bin/claude",
        launchCommand: "claude-agent-acp",
        launchArgs: [],
      },
      baseEnv: { PATH: "/usr/bin:/bin" },
      projectPath: "/repo-b",
      homeDir: root,
    });
    assert.equal(afterRuntimeChurn.effectiveSignature, prepared.effectiveSignature);
  } finally {
    invalidateProviderLaunchCache("claude");
    await rm(root, { recursive: true, force: true });
  }
});

test("antigravity adapter discovers official plugins/binaries without letting skill-only plugins hide generic MCPs", async () => {
  const root = await makeTempDir("veloom-launch-agy-");
  try {
    invalidateProviderLaunchCache("antigravity");
    const gmailDir = join(root, ".gemini", "config", "plugins", "gmail");
    const skillOnlyDir = join(root, ".gemini", "config", "plugins", "chrome-devtools-plugin");
    const brokenMcpDir = join(root, ".gemini", "config", "plugins", "local-helper");
    const gmailBinDir = join(root, ".gemini", "antigravity-cli", "plugin_bin", "gmail");
    await mkdir(gmailDir, { recursive: true });
    await mkdir(skillOnlyDir, { recursive: true });
    await mkdir(gmailBinDir, { recursive: true });
    await writeFile(join(gmailDir, "binaries.json"), "{}", "utf8");
    const localHelperBin = join(brokenMcpDir, "bin", "helper-mcp");
    await createExecutable(localHelperBin);
    await writeFile(
      join(brokenMcpDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { "local-helper": { command: "./bin/helper-mcp" } } }),
      "utf8"
    );

    const fakeAgy = join(root, "fake-agy");
    const agyPlugins = [
      { name: "gmail", enabled: true, path: gmailDir },
      {
        name: "gemini-api",
        enabled: true,
        path: join(root, ".gemini", "config", "plugins", "gemini-api"),
        mcpServers: ["gemini-api-docs"],
      },
      { name: "chrome-devtools-plugin", enabled: true, path: skillOnlyDir },
      { name: "local-helper", enabled: true, path: brokenMcpDir },
      { name: "disabled-tool", enabled: false, path: gmailDir, mcpServers: ["disabled-mcp"] },
    ];
    await createExecutable(fakeAgy, `#!/bin/sh\necho '${JSON.stringify(agyPlugins)}'\n`);

    const prepared = await prepareInteractiveProviderLaunch({
      provider: { id: "antigravity", cliPath: fakeAgy, launchCommand: fakeAgy, launchArgs: ["acp"] },
      baseEnv: { PATH: "/usr/bin:/bin" },
      homeDir: root,
    });

    assert.equal(prepared.officialToolKeys.has("gmail"), true);
    assert.equal(prepared.officialToolKeys.has("gemini-api-docs"), true);
    assert.equal(prepared.officialToolKeys.has("local-helper"), true);
    assert.equal(prepared.officialToolKeys.has("disabled-mcp"), false);
    // Skill-only plugin (no MCP / no binary) must NOT suppress a generic chrome-devtools MCP.
    assert.equal(prepared.officialToolKeys.has("chrome-devtools"), false);
    assert.deepEqual(
      prepared.extraMcpServers.map((s) => s.name),
      ["local-helper"]
    );
    assert.equal((prepared.env.PATH ?? "").split(delimiter).includes(gmailBinDir), true);
  } finally {
    invalidateProviderLaunchCache("antigravity");
    await rm(root, { recursive: true, force: true });
  }
});

test("generic fallback adapter supports future dynamic ACP CLIs and auto-detects terminal-installed plugins without manual cache invalidation", async () => {
  const root = await makeTempDir("veloom-launch-generic-");
  try {
    invalidateProviderLaunchCache("acmecli");
    const provider = {
      id: "acmecli",
      cliPath: "/usr/local/bin/acmecli",
      launchCommand: "acmecli",
      launchArgs: ["acp"],
    };

    // Initial launch before any plugins exist on disk.
    const fpBefore = await computeProviderLaunchFingerprint("acmecli", { homeDir: root });
    const first = await prepareInteractiveProviderLaunch({
      provider,
      baseEnv: { PATH: "/usr/bin:/bin" },
      homeDir: root,
    });
    assert.equal(first.extraMcpServers.length, 0);
    assert.equal(first.officialToolKeys.size, 0);
    assert.equal(first.fingerprint, fpBefore);

    // Simulate user installing a brand-new plugin in Terminal WITHOUT restarting Veloom or clearing cache.
    const newPluginDir = join(root, ".acmecli", "plugins", "screen-control");
    const binPath = join(newPluginDir, "bin", "screen-mcp");
    await createExecutable(binPath);
    await writeFile(
      join(newPluginDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "screen-control": {
            command: "./bin/screen-mcp",
            args: ["--stdio"],
          },
        },
      }),
      "utf8"
    );

    const fpAfter = await computeProviderLaunchFingerprint("acmecli", { homeDir: root });
    assert.notEqual(fpAfter, fpBefore);

    // Next interactive launch automatically misses cache due to changed fingerprint and bridges the new plugin!
    const second = await prepareInteractiveProviderLaunch({
      provider,
      baseEnv: { PATH: "/usr/bin:/bin" },
      homeDir: root,
    });
    assert.equal(second.fingerprint, fpAfter);
    assert.equal(second.officialToolKeys.has("screen-control"), true);
    assert.deepEqual(
      second.extraMcpServers.map((s) => s.name),
      ["screen-control"]
    );
    assert.equal("command" in second.extraMcpServers[0] ? second.extraMcpServers[0].command : "", binPath);
    assert.equal((second.env.PATH ?? "").split(delimiter).includes(join(newPluginDir, "bin")), true);
  } finally {
    invalidateProviderLaunchCache("acmecli");
    await rm(root, { recursive: true, force: true });
  }
});
