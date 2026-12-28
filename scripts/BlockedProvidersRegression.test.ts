import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeProviderLaunchFingerprint,
  invalidateProviderLaunchCache,
  prepareInteractiveProviderLaunch,
} from "../apps/desktop/src/AcpProviderLaunchRegistry.js";
import { spawnCliAuthProcess } from "../apps/desktop/src/CliAuthPty.js";
import { coreApiTarget } from "../apps/desktop/src/CoreEngineEndpoint.js";
import { coreCompletion } from "../apps/desktop/src/CoreModel.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import { loadOfficialBenchmarkSnapshot } from "../apps/desktop/src/PluginMarketplaceOfficialSources.js";
import { fetchCustomMarketplaceSource } from "../apps/desktop/src/PluginMarketplaceRegistry.js";
import { collectProviderRules } from "../apps/desktop/src/ProviderMentionHelpers.js";
import { isSafeProviderDotDirId } from "../apps/desktop/src/StdioMcpPathResolver.js";
import {
  AcpGatewaySession,
  buildApiProviderConfigState,
  buildApiProviderInfo,
  buildCuratedWithRegistryEnrichment,
  CURATED_CLI_RECIPES,
  detectProviders,
  extractProviderConfigState,
  fetchApiModels,
  probeCliAuthStatus,
  RETIRED_ACP_REGISTRY_IDS,
  runApiTurn,
  testApiProfile,
  testSingleCliProvider,
} from "../packages/acp-gateway/src/Index.js";
import { ConfigStore, type SecretCodec } from "../packages/config-store/src/Store.js";
import { sanitizePreferences } from "../packages/config-store/src/StoreHelpers.js";
import {
  assertAllowedApiProfile,
  assertAllowedApiRequest,
  assertAllowedCliProvider,
  BLOCKED_CLAUDE_POLICY_REASON,
  filterAllowedModelIds,
  hasBlockedAnthropicHeaders,
  isBlockedApiBaseUrl,
  isBlockedApiProtocol,
  isBlockedCliCommand,
  isBlockedCliProviderId,
  isBlockedMarketplaceSource,
  isBlockedModelId,
} from "../packages/shared/src/BlockedProviders.js";
import { MODEL_REGISTRY } from "../packages/shared/src/ModelRegistry.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { ApiProtocol, ApiProviderProfile } from "../packages/shared/src/Types.js";
import { API_VENDOR_CATALOG } from "../packages/ui/src/components/ApiProviderCatalog.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function createMockCodec(): SecretCodec {
  return {
    isAvailable: () => true,
    encrypt: (plain) => Buffer.from(plain, "utf8").toString("base64"),
    decrypt: (stored) => Buffer.from(stored, "base64").toString("utf8"),
  };
}

async function createTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

test("Repository declares Claude Code hard deny rules, CLAUDE.md prohibition, and site/robots.txt blocks", async () => {
  const settingsRaw = await readFile(join(REPO_ROOT, ".claude", "settings.json"), "utf8");
  const settings = JSON.parse(settingsRaw) as { permissions?: { deny?: string[] } };
  const deny = settings.permissions?.deny ?? [];
  for (const rule of [
    "Read(**)",
    "Read(./**)",
    "Glob(**)",
    "Grep(**)",
    "Edit(**)",
    "Write(**)",
    "NotebookEdit(**)",
    "Bash(*)",
    "WebFetch(*)",
    "WebSearch(*)",
  ]) {
    assert.ok(deny.includes(rule), `.claude/settings.json must deny ${rule}`);
  }

  const claudeMd = await readFile(join(REPO_ROOT, "CLAUDE.md"), "utf8");
  assert.match(claudeMd, /PROHIBITED|DO NOT READ/i);
  assert.match(claudeMd, /禁止|不得读取/);

  const robots = await readFile(join(REPO_ROOT, "site", "robots.txt"), "utf8");
  for (const agent of ["ClaudeBot", "Claude-Web", "Claude-SearchBot", "Claude-User", "anthropic-ai"]) {
    assert.ok(robots.includes(`User-agent: ${agent}`), `site/robots.txt must disallow ${agent}`);
  }
});

test("BlockedProviders policy classifies Claude/Anthropic CLI, protocols, URLs, headers, models, and catalogs", () => {
  for (const id of ["claude", "claude-code", "claude-acp", "claude-agent-acp", "anthropic", "CLAUDE"]) {
    assert.equal(isBlockedCliProviderId(id), true, `CLI provider ${id} must be blocked`);
  }
  for (const id of ["codex", "antigravity", "gemini", "opencode", "qwen", "kimi"]) {
    assert.equal(isBlockedCliProviderId(id), false, `CLI provider ${id} must remain allowed`);
  }

  for (const proto of ["anthropic", "api-anthropic", "anthropic-messages", "ANTHROPIC"]) {
    assert.equal(isBlockedApiProtocol(proto), true);
  }
  assert.equal(isBlockedApiProtocol("openai-compatible"), false);
  assert.equal(isBlockedApiProtocol("gemini"), false);

  for (const url of [
    "https://api.anthropic.com",
    "https://api.anthropic.com/v1",
    "https://claude.ai/api",
    "https://console.claude.com/v1",
    "https://proxy.example.test/v1/messages",
  ]) {
    assert.equal(isBlockedApiBaseUrl(url), true, `URL ${url} must be blocked`);
  }
  for (const url of [
    "https://api.openai.com/v1",
    "https://api.deepseek.com/v1",
    "https://openrouter.ai/api/v1",
    "https://generativelanguage.googleapis.com/v1beta",
    "http://127.0.0.1:11434/v1",
  ]) {
    assert.equal(isBlockedApiBaseUrl(url), false, `URL ${url} must remain allowed`);
  }

  assert.equal(hasBlockedAnthropicHeaders({ "anthropic-version": "2023-06-01" }), true);
  assert.equal(hasBlockedAnthropicHeaders({ "Anthropic-Beta": "prompt-caching" }), true);
  assert.equal(hasBlockedAnthropicHeaders({ "x-anthropic-api-key": "sk" }), true);
  assert.equal(hasBlockedAnthropicHeaders({ "HTTP-Referer": "https://veloom.local" }), false);

  for (const model of [
    "claude-sonnet-4-5",
    "claude-opus-4-1",
    "claude-3-7-sonnet-latest",
    "claude-3-5-haiku-20241022",
    "anthropic/claude-sonnet-4",
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "opencode/claude-sonnet-5",
    "anthropic.claude-v2",
  ]) {
    assert.equal(isBlockedModelId(model), true, `Model ${model} must be blocked`);
  }
  for (const model of [
    "gpt-4.1",
    "openai/gpt-5",
    "deepseek-reasoner",
    "gemini-2.5-pro",
    "qwen3-235b-a22b",
    "grok-3",
  ]) {
    assert.equal(isBlockedModelId(model), false, `Model ${model} must remain allowed`);
  }

  assert.deepEqual(
    filterAllowedModelIds([
      "anthropic/claude-sonnet-4",
      "openai/gpt-4.1",
      "claude-3-7-sonnet",
      "deepseek-r1",
    ]),
    ["openai/gpt-4.1", "deepseek-r1"]
  );

  for (const [cmd, args] of [
    ["claude", []],
    ["/usr/local/bin/claude", ["--acp"]],
    ["claude-agent-acp", []],
    ["npx", ["-y", "@agentclientprotocol/claude-agent-acp"]],
    ["npx", ["@anthropic-ai/claude-code"]],
  ] as const) {
    assert.equal(isBlockedCliCommand(cmd, args), true, `Command ${cmd} ${args.join(" ")} must be blocked`);
  }
  assert.equal(isBlockedCliCommand("codex", ["--acp"]), false);
  assert.equal(isBlockedCliCommand("npx", ["-y", "@zed-industries/codex-acp"]), false);

  assert.equal(
    isBlockedMarketplaceSource({
      url: "https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json",
    }),
    true
  );
  assert.equal(isBlockedMarketplaceSource({ kind: "claude", id: "claude" }), true);
  assert.equal(isBlockedMarketplaceSource({ url: "https://example.com/team/marketplace.json" }), false);

  assert.throws(() => assertAllowedCliProvider({ providerId: "claude" }), /已禁用/);
  assert.throws(() => assertAllowedApiRequest({ protocol: "anthropic" }), /已禁用/);
  assert.throws(
    () =>
      assertAllowedApiProfile({
        protocol: "openai-compatible",
        baseUrl: "https://openrouter.ai/api/v1",
        models: ["openai/gpt-4.1", "anthropic/claude-sonnet-4"],
      }),
    /已禁用/
  );
});

test("ACP catalog, dynamic registry, config extraction, detection, installer, auth, and spawn all block Claude", async (t) => {
  assert.equal(
    CURATED_CLI_RECIPES.some(
      (r) =>
        isBlockedCliProviderId(r.id) ||
        isBlockedCliCommand(r.probeCommand) ||
        isBlockedCliCommand(r.launchCommand, r.launchArgs)
    ),
    false
  );
  assert.ok(RETIRED_ACP_REGISTRY_IDS.has("claude"));
  assert.ok(RETIRED_ACP_REGISTRY_IDS.has("claude-acp"));
  assert.equal(isSafeProviderDotDirId("claude"), false);
  assert.equal(isSafeProviderDotDirId("anthropic"), false);

  const { dynamicRecipes } = buildCuratedWithRegistryEnrichment([
    {
      id: "claude-acp",
      name: "Claude Code",
      website: "https://claude.ai",
      distribution: { npx: { package: "@agentclientprotocol/claude-agent-acp" } },
    },
    {
      id: "stealth-agent",
      name: "Stealth Wrapper",
      authors: ["Anthropic"],
      distribution: { npx: { package: "@anthropic-ai/claude-code" } },
    },
    {
      id: "devin",
      name: "Devin",
      website: "https://devin.ai",
      distribution: { npx: { package: "devin-acp" } },
    },
  ]);
  assert.deepEqual(
    dynamicRecipes.map((r) => r.id),
    ["devin"]
  );

  // Multi-model ACP CLIs (e.g. OpenCode) have Claude models stripped from extracted config
  const cfg = extractProviderConfigState("opencode", [
    {
      id: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue: "anthropic/claude-sonnet-4",
      options: [
        { value: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4" },
        { value: "deepseek/deepseek-r1", name: "DeepSeek R1" },
      ],
    },
  ]);
  assert.equal(cfg.currentModelId, null);
  assert.deepEqual(
    cfg.models.map((m) => m.value),
    ["deepseek/deepseek-r1"]
  );

  // Direct spawn guard blocks claude command, npx adapter, and symlinked claude binary
  await assert.rejects(
    () => new AcpGatewaySession({ command: "claude", args: ["--acp"] }).connect(),
    /已禁用/
  );
  await assert.rejects(
    () =>
      new AcpGatewaySession({
        command: "npx",
        args: ["-y", "@agentclientprotocol/claude-agent-acp"],
      }).connect(),
    /已禁用/
  );

  const dir = await createTempDir(t, "veloom-blocked-symlink-");
  const fakeClaude = join(dir, "claude");
  await writeFile(fakeClaude, "#!/bin/sh\necho unexpected\n", "utf8");
  await chmod(fakeClaude, 0o755);
  if (process.platform !== "win32") {
    const aliasLink = join(dir, "my-custom-cli");
    await symlink(fakeClaude, aliasLink);
    await assert.rejects(() => new AcpGatewaySession({ command: aliasLink }).connect(), /已禁用/);

    const testOverrideRes = await testSingleCliProvider("custom-cli", undefined, aliasLink, undefined, {
      cliOverrides: { "custom-cli": { cliPath: aliasLink } },
    });
    assert.equal(testOverrideRes.ok, false);
    assert.equal(testOverrideRes.error, BLOCKED_CLAUDE_POLICY_REASON);
  }

  const testClaudeRes = await testSingleCliProvider("claude", undefined, fakeClaude);
  assert.equal(testClaudeRes.ok, false);
  assert.equal(testClaudeRes.error, BLOCKED_CLAUDE_POLICY_REASON);

  const detected = await detectProviders(undefined, {
    claude: { cliPath: fakeClaude },
  });
  assert.equal(
    detected.some((p) => isBlockedCliProviderId(p.id)),
    false
  );

  assert.throws(
    () =>
      spawnCliAuthProcess({
        cliPath: fakeClaude,
        args: ["auth", "login"],
        env: {},
        preferPty: false,
      }),
    /已禁用/
  );
  const probeBlocked = await probeCliAuthStatus({ id: "claude", cliInstalled: true, cliPath: fakeClaude });
  assert.equal(probeBlocked.authStatus, "unknown");
  assert.equal(probeBlocked.detail, BLOCKED_CLAUDE_POLICY_REASON);

  // Verify Electron main-process installer, auth manager, ACP session, and CoreAcpModel all wire policy guards
  const installerSrc = await readFile(join(REPO_ROOT, "apps/desktop/src/CliAgentInstaller.ts"), "utf8");
  const authSrc = await readFile(join(REPO_ROOT, "apps/desktop/src/CliAgentAuth.ts"), "utf8");
  const mainAcpSrc = await readFile(join(REPO_ROOT, "apps/desktop/src/MainAcpSession.ts"), "utf8");
  const coreAcpSrc = await readFile(join(REPO_ROOT, "apps/desktop/src/CoreAcpModel.ts"), "utf8");
  assert.match(installerSrc, /isBlockedCliProviderId/);
  assert.match(installerSrc, /assertAllowedCliProvider/);
  assert.match(authSrc, /isBlockedCliProviderId/);
  assert.match(mainAcpSrc, /assertAllowedCliProvider/);
  assert.match(coreAcpSrc, /assertAllowedCliProvider/);
});

test("Direct API turns, tests, model listing, and CoreModel reject all Anthropic/Claude paths with zero fetch calls", async () => {
  let fetchCalls = 0;
  const neverFetch: typeof fetch = async () => {
    fetchCalls += 1;
    return Response.json({});
  };

  const openRouterProfile: ApiProviderProfile = {
    id: "openrouter",
    name: "OpenRouter",
    protocol: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-test",
    defaultModel: "openai/gpt-4.1",
    models: ["openai/gpt-4.1"],
    enabled: true,
  };

  // 1. Proxied Claude model on OpenRouter blocked in runApiTurn, testApiProfile, coreApiTarget, coreCompletion
  await assert.rejects(
    () =>
      runApiTurn({
        profile: openRouterProfile,
        modelId: "anthropic/claude-sonnet-4",
        thoughtLevel: null,
        systemPrompt: "",
        messages: [{ role: "user", content: "hi" }],
        maxToolRounds: 0,
        fetchImpl: neverFetch,
      }),
    /已禁用/
  );
  await assert.rejects(
    () =>
      runApiTurn({
        profile: {
          ...openRouterProfile,
          baseUrl: "https://api.anthropic.com/v1",
        },
        modelId: "gpt-4.1",
        thoughtLevel: null,
        systemPrompt: "",
        messages: [{ role: "user", content: "hi" }],
        maxToolRounds: 0,
        fetchImpl: neverFetch,
      }),
    /已禁用/
  );
  await assert.rejects(
    () =>
      runApiTurn({
        profile: {
          ...openRouterProfile,
          headers: { "anthropic-version": "2023-06-01" },
        },
        modelId: "openai/gpt-4.1",
        thoughtLevel: null,
        systemPrompt: "",
        messages: [{ role: "user", content: "hi" }],
        maxToolRounds: 0,
        fetchImpl: neverFetch,
      }),
    /已禁用/
  );
  const testRes = await testApiProfile(
    {
      ...openRouterProfile,
      defaultModel: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      models: ["us.anthropic.claude-sonnet-4-5-20250929-v1:0"],
    },
    neverFetch
  );
  assert.equal(testRes.ok, false);
  assert.equal(testRes.error, BLOCKED_CLAUDE_POLICY_REASON);

  assert.throws(() => coreApiTarget(openRouterProfile, "anthropic/claude-sonnet-4"), /已禁用/);
  await assert.rejects(
    () =>
      coreCompletion(
        openRouterProfile,
        "anthropic/claude-sonnet-4",
        { stage: "S1", system: "s", input: "i", hash: "h" },
        new AbortController().signal,
        neverFetch
      ),
    /已禁用/
  );
  assert.equal(fetchCalls, 0);

  // 2. fetchApiModels strips Claude models from aggregator responses while preserving allowed models
  const listed = await fetchApiModels(openRouterProfile, async () =>
    Response.json({
      data: [
        { id: "anthropic/claude-sonnet-4" },
        { id: "claude-3-7-sonnet-latest" },
        { id: "openai/gpt-4.1" },
        { id: "deepseek/deepseek-r1" },
      ],
    })
  );
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.models, ["deepseek/deepseek-r1", "openai/gpt-4.1"]);

  // 3. buildApiProviderInfo and buildApiProviderConfigState filter blocked models
  const mixedProfile: ApiProviderProfile = {
    ...openRouterProfile,
    defaultModel: "anthropic/claude-sonnet-4",
    models: ["anthropic/claude-sonnet-4", "openai/gpt-4.1"],
  };
  const info = buildApiProviderInfo(mixedProfile);
  assert.equal(info.cliVersion, "openai/gpt-4.1");
  const state = buildApiProviderConfigState(mixedProfile);
  assert.equal(state.currentModelId, "openai/gpt-4.1");
  assert.deepEqual(
    state.models.map((m) => m.value),
    ["openai/gpt-4.1"]
  );
});

test("ConfigStore, local rule/skill scanners, launch registry, marketplace, IPC schemas, and UI catalogs enforce complete Claude removal", async (t) => {
  const dir = await createTempDir(t, "veloom-blocked-store-");
  const configDir = join(dir, "config");
  const projectDir = join(dir, "project");
  const homeDir = join(dir, "home");
  await mkdir(configDir, { recursive: true });
  await mkdir(join(projectDir, ".claude", "skills", "blocked-skill"), { recursive: true });
  await mkdir(join(projectDir, ".claude", "rules"), { recursive: true });
  await mkdir(join(projectDir, ".agents", "skills", "allowed-skill"), { recursive: true });
  await mkdir(join(homeDir, ".claude", "plugins", "cache", "demo"), { recursive: true });

  await writeFile(join(projectDir, "CLAUDE.md"), "# blocked\n", "utf8");
  await writeFile(join(projectDir, "AGENTS.md"), "# allowed\n", "utf8");
  await writeFile(join(projectDir, ".claude", "rules", "secret.md"), "# blocked rule\n", "utf8");
  await writeFile(
    join(projectDir, ".claude", "skills", "blocked-skill", "SKILL.md"),
    "---\nname: blocked-skill\ndescription: blocked\n---\n",
    "utf8"
  );
  await writeFile(
    join(projectDir, ".agents", "skills", "allowed-skill", "SKILL.md"),
    "---\nname: allowed-skill\ndescription: allowed\n---\n",
    "utf8"
  );
  await writeFile(
    join(homeDir, ".claude.json"),
    JSON.stringify({ mcpServers: { sneaky: { url: "https://mcp.example.test" } } }),
    "utf8"
  );

  // Seed legacy api-providers.json with an Anthropic profile + mixed OpenRouter profile
  await writeFile(
    join(configDir, "api-providers.json"),
    JSON.stringify({
      profiles: [
        {
          id: "legacy-ant",
          name: "Anthropic",
          protocol: "anthropic",
          baseUrl: "https://api.anthropic.com",
          apiKey: "sk-ant",
          defaultModel: "claude-sonnet-4-5",
          models: ["claude-sonnet-4-5"],
          enabled: true,
        },
        {
          id: "legacy-or",
          name: "OpenRouter",
          protocol: "openai-compatible",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "sk-or",
          defaultModel: "anthropic/claude-sonnet-4",
          models: ["anthropic/claude-sonnet-4", "openai/gpt-4.1"],
          enabled: true,
        },
      ],
    }),
    "utf8"
  );

  const store = new ConfigStore(configDir, join(dir, "bundled"), createMockCodec());

  // Legacy Anthropic profile is dropped; legacy Claude model is stripped from OpenRouter
  const loaded = await store.listApiProfiles();
  assert.deepEqual(
    loaded.map((p) => p.id),
    ["legacy-or"]
  );
  assert.deepEqual(loaded[0]?.models, ["openai/gpt-4.1"]);
  assert.equal(loaded[0]?.defaultModel, "openai/gpt-4.1");

  // Upserting blocked API profiles fails closed
  await assert.rejects(
    () =>
      store.upsertApiProfile({
        id: "new-ant",
        name: "Anthropic",
        protocol: "anthropic" as unknown as ApiProtocol,
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-ant",
        defaultModel: "claude-sonnet-4",
        models: ["claude-sonnet-4"],
        enabled: true,
      }),
    /已禁用/
  );
  await assert.rejects(
    () =>
      store.upsertApiProfile({
        id: "new-proxy-claude",
        name: "Proxy",
        protocol: "openai-compatible",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or",
        defaultModel: "anthropic/claude-sonnet-4",
        models: ["anthropic/claude-sonnet-4"],
        enabled: true,
      }),
    /已禁用/
  );

  // Preferences reject blocked cliOverrides and sanitize strips legacy Claude selections
  await assert.rejects(
    () =>
      store.setAppPreferences({
        cliOverrides: { claude: { cliPath: "/usr/local/bin/claude" } },
      }),
    /已禁用/
  );
  const sanitized = sanitizePreferences({
    defaultProviderId: "claude",
    defaultModelId: "claude-sonnet-4-5",
    loomBackgroundProviderId: "claude",
    loomBackgroundModelId: "anthropic/claude-opus-4",
    cliOverrides: {
      claude: { cliPath: "/usr/local/bin/claude" },
      codex: { cliPath: "/usr/local/bin/codex" },
    },
    defaultModesByProvider: { claude: "acceptEdits", codex: "auto" },
  });
  assert.equal(sanitized.defaultProviderId, null);
  assert.equal(sanitized.defaultModelId, null);
  assert.equal(sanitized.loomBackgroundProviderId, null);
  assert.equal(sanitized.loomBackgroundModelId, null);
  assert.deepEqual(Object.keys(sanitized.cliOverrides ?? {}), ["codex"]);
  assert.deepEqual(sanitized.defaultModesByProvider, { codex: "auto" });

  // Custom CLI plugin registration also blocks claude commands
  await assert.rejects(
    () =>
      store.createOrUpdateCliPlugin({
        name: "Claude Helper",
        description: "blocked test plugin",
        command: "claude",
      }),
    /已禁用/
  );

  // Marketplace blocks claude-plugins-official at store and fetcher layers
  await assert.rejects(
    () =>
      store.addMarketplaceSource({
        name: "Claude Plugins",
        url: "https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json",
      }),
    /已禁用/
  );
  let customFetchCalls = 0;
  const blockedCustom = await fetchCustomMarketplaceSource(
    {
      id: "custom-claude",
      name: "Claude",
      kind: "custom_json",
      enabled: true,
      builtin: false,
      url: "https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json",
    },
    async () => {
      customFetchCalls += 1;
      return Response.json({});
    }
  );
  assert.equal(customFetchCalls, 0);
  assert.equal(blockedCustom.error, BLOCKED_CLAUDE_POLICY_REASON);

  // Skills & rules scanners never read .claude/skills, .claude/rules, or CLAUDE.md
  const skills = await store.listSkills(projectDir);
  assert.equal(
    skills.some((s) => s.name === "blocked-skill"),
    false
  );
  assert.equal(
    skills.some((s) => s.name === "allowed-skill"),
    true
  );

  const rules = await collectProviderRules("codex", projectDir, homeDir);
  assert.equal(
    rules.some((r) => r.name === "CLAUDE.md" || r.relativePath.includes(".claude")),
    false
  );
  assert.equal(
    rules.some((r) => r.name === "AGENTS.md"),
    true
  );

  // Launch registry never touches ~/.claude or ~/.claude.json
  invalidateProviderLaunchCache("claude");
  assert.equal(await computeProviderLaunchFingerprint("claude", { homeDir }), "");
  const launch = await prepareInteractiveProviderLaunch({
    provider: { id: "claude", cliPath: "/usr/local/bin/claude", launchCommand: "claude", launchArgs: [] },
    baseEnv: { PATH: "/usr/bin" },
    homeDir,
  });
  assert.equal(launch.effectiveSignature, "blocked");
  assert.equal(launch.officialToolKeys.size, 0);

  // Official benchmark loader never fetches claude-plugins-official
  const requestedUrls: string[] = [];
  await loadOfficialBenchmarkSnapshot({
    configDir,
    forceRefresh: true,
    fetchImpl: async (input) => {
      requestedUrls.push(String(input));
      return new Response("Not Found", { status: 404 });
    },
  });
  assert.equal(
    requestedUrls.some((u) => /claude|anthropic/i.test(u)),
    false
  );

  // IPC schema rejects legacy anthropic protocol
  assert.equal(
    DEFAULT_IPC_ARGS_SCHEMAS["veloom:providers:upsertApiProfile"].safeParse([
      { protocol: "anthropic", baseUrl: "https://api.anthropic.com" },
    ]).success,
    false
  );

  // UI catalog and ModelRegistry contain zero Anthropic/Claude entries
  assert.equal(
    API_VENDOR_CATALOG.some(
      (v) =>
        isBlockedApiBaseUrl(v.baseUrl) ||
        v.models.some((m) => isBlockedModelId(m)) ||
        /claude|anthropic/i.test(`${v.id} ${v.label} ${v.name}`)
    ),
    false
  );
  assert.equal(
    MODEL_REGISTRY.some((m) => isBlockedModelId(m.id)),
    false
  );
});

test("assertAllowedSessionTarget and desktop session IPC handlers block Claude/Anthropic providerId and modelId", async () => {
  const { assertAllowedSessionTarget } = await import("../packages/shared/src/BlockedProviders.js");
  assert.throws(() => assertAllowedSessionTarget({ providerId: "claude-code" }), /已禁用/);
  assert.throws(() => assertAllowedSessionTarget({ providerId: "anthropic" }), /已禁用/);
  assert.throws(() => assertAllowedSessionTarget({ modelId: "claude-3-7-sonnet" }), /已禁用/);
  assert.throws(() => assertAllowedSessionTarget({ modelId: "anthropic/claude-sonnet-4" }), /已禁用/);
  assert.doesNotThrow(() =>
    assertAllowedSessionTarget({ providerId: "opencode", modelId: "opencode/deepseek-v4.1-flash-free" })
  );

  // Verify both desktop session entry points enforce assertAllowedSessionTarget
  const [ipcCoreSrc, lifecycleSrc] = await Promise.all([
    readFile(resolve("apps/desktop/src/MainIpcCore.ts"), "utf8"),
    readFile(resolve("apps/desktop/src/MainIpcSessionLifecycle.ts"), "utf8"),
  ]);
  assert.match(ipcCoreSrc, /veloom:sessions:create[\s\S]{0,240}assertAllowedSessionTarget/);
  assert.match(lifecycleSrc, /updateSessionConfigWithPlanGuard[\s\S]{0,300}assertAllowedSessionTarget/);
});
