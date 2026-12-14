import assert from "node:assert/strict";
import test from "node:test";
import type {
  MarketplacePluginItem,
  McpServerConfig,
  PluginManifest,
  ProviderInfo,
} from "../packages/shared/src/Types.js";
import {
  buildInstalledPluginEntries,
  buildInstalledPluginGroups,
  normalizeUnifiedCategory,
  readArgs,
} from "../packages/ui/src/components/PluginPresentation.js";
import type { InstalledPluginEntry } from "../packages/ui/src/components/PluginsSidebar.js";

test("market cards attach MCP metadata only to the server explicitly marked installed", () => {
  const item: MarketplacePluginItem = {
    id: "registry:docs",
    name: "docs",
    displayName: "资料库",
    shortDescription: "搜索",
    category: "知识与文档",
    sourceId: "registry",
    sourceName: "Registry",
    sourceKind: "mcp_registry",
    engineScope: "all",
    capabilities: ["mcp"],
    installed: true,
    installedMcpId: "installed",
    installSpec: { kind: "mcp_http", url: "https://test.invalid/mcp" },
  };
  const mcpServers: McpServerConfig[] = ["manual-same-name", "installed"].map((id) => ({
    id,
    name: "docs",
    url: "https://test.invalid/mcp",
    transport: "http",
    enabled: true,
    source: "user",
  }));
  const entries = buildInstalledPluginEntries({
    plugins: [],
    mcpServers,
    authProbes: {},
    catalog: { items: [item], sources: [], discoveredInstalled: [], fetchedAt: "" },
  });
  assert.equal(entries[0].marketplaceItem, undefined);
  assert.equal(entries[0].sourceName, "本机配置");
  assert.equal(entries[0].authState, "checking");
  assert.equal(entries[1].marketplaceItem?.id, item.id);
});

test("connector argument editing round-trips whitespace, empty and multiline values", () => {
  const args = ["--input", "/path with spaces/file", "", "a\nb"];
  assert.deepEqual(readArgs(JSON.stringify(args)), args);
  assert.deepEqual(readArgs(""), []);
  assert.throws(() => readArgs('{"arg":"--bad"}'));
});

test("market categorization keeps DevOps and video out of developer tools", () => {
  assert.equal(normalizeUnifiedCategory("DevOps"), "云服务与运维");
  assert.equal(normalizeUnifiedCategory("Video"), "设计与媒体");
  assert.equal(normalizeUnifiedCategory("知识库"), "知识与文档");
});

test("CLI plugins use one unified presentation and auth probe lifecycle without vendor branches", () => {
  const cliPlugin: PluginManifest = {
    id: "veloom.connector.dingtalk",
    name: "钉钉连接器",
    version: "0.3.0",
    description: "CLI connector",
    bundled: false,
    enabled: true,
    category: "connector",
    path: "/tmp/dingtalk/plugin.json",
    skillsCount: 1,
    mcpServersCount: 0,
    cli: { command: "dws" },
  };
  const checkingEntries = buildInstalledPluginEntries({
    plugins: [cliPlugin],
    mcpServers: [],
    catalog: null,
    authProbes: {},
  });
  assert.equal(checkingEntries[0].sourceKind, "veloom");
  assert.equal(checkingEntries[0].authState, "checking");

  const readyEntries = buildInstalledPluginEntries({
    plugins: [cliPlugin],
    mcpServers: [],
    catalog: null,
    authProbes: {
      "veloom:veloom.connector.dingtalk": {
        pluginKey: "veloom:veloom.connector.dingtalk",
        state: "ready",
        accountLabel: "HQ / Alice",
        detail: "已登录 /usr/local/bin/dws",
      },
    },
  });
  assert.equal(readyEntries[0].authState, "ready");
  assert.equal(readyEntries[0].authHint, "已登录 /usr/local/bin/dws");
});

test("buildInstalledPluginGroups groups universal plugins and only configured ready CLIs", () => {
  const providers = [
    {
      id: "antigravity",
      label: "Antigravity",
      vendor: "Google",
      protocol: "acp-native",
      kind: "acp",
      cliInstalled: true,
      cliPath: "/usr/local/bin/agy",
      cliVersion: "1.0",
      adapterAvailable: true,
      launchCommand: "agy",
      launchArgs: [],
      ready: true,
    },
    {
      id: "codex",
      label: "Codex",
      vendor: "OpenAI",
      protocol: "acp-adapter",
      kind: "acp",
      cliInstalled: true,
      cliPath: "/usr/local/bin/codex",
      cliVersion: "1.0",
      adapterAvailable: true,
      launchCommand: "codex-acp",
      launchArgs: [],
      ready: true,
    },
    {
      id: "claude",
      label: "Claude Code",
      vendor: "Anthropic",
      protocol: "acp-adapter",
      kind: "acp",
      cliInstalled: false,
      cliPath: null,
      cliVersion: null,
      adapterAvailable: false,
      launchCommand: null,
      launchArgs: [],
      ready: false,
    },
    {
      id: "api:openai",
      label: "OpenAI API",
      vendor: "OpenAI",
      protocol: "api-openai",
      kind: "api",
      cliInstalled: false,
      cliPath: null,
      cliVersion: null,
      adapterAvailable: true,
      launchCommand: null,
      launchArgs: [],
      ready: true,
    },
  ] as ProviderInfo[];

  const base = {
    name: "p",
    shortDescription: "",
    category: "协作与办公",
    sourceName: "Veloom",
    sourceKind: "veloom" as const,
    capabilities: ["mcp" as const],
    enabled: true,
    authState: "ready" as const,
    skills: [],
  };
  const entries: InstalledPluginEntry[] = [
    { ...base, key: "veloom:cal", displayName: "日历", engineScope: "all" },
    {
      ...base,
      key: "ext:agy-gmail",
      displayName: "Gmail",
      sourceKind: "antigravity",
      engineScope: "antigravity",
    },
    {
      ...base,
      key: "ext:codex-chrome",
      displayName: "Chrome",
      sourceKind: "codex",
      engineScope: "codex",
      authState: "needs_login",
    },
    { ...base, key: "ext:codex-docs", displayName: "Documents", sourceKind: "codex", engineScope: "codex" },
  ];

  const groups = buildInstalledPluginGroups(entries, providers);
  assert.deepEqual(
    groups.map((g) => ({
      id: g.id,
      label: g.label,
      count: g.entries.length,
      needsActionCount: g.needsActionCount,
    })),
    [
      { id: "common", label: "通用插件", count: 1, needsActionCount: 0 },
      { id: "antigravity", label: "Antigravity", count: 1, needsActionCount: 0 },
      { id: "codex", label: "Codex", count: 2, needsActionCount: 1 },
    ]
  );
});
