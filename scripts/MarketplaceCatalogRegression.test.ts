import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveRemoteMcpTokenGuide } from "../packages/shared/src/PluginTokenGuides.js";
import type { MarketplaceSourceConfig, McpServerConfig } from "../packages/shared/src/Types.js";
import {
  aggregateMarketplaceCatalog,
  classifyMcpServerCategory,
  decorateInstalledStatus,
  fetchOfficialMcpRegistry,
  loadMoreOfficialMcpRegistry,
  marketplaceMcpInstallId,
} from "../apps/desktop/src/PluginMarketplace.js";

const registry: MarketplaceSourceConfig = {
  id: "mcp-registry",
  kind: "mcp_registry",
  name: "MCP",
  enabled: true,
  builtin: true,
};
const row = (name: string, url: string) => ({
  server: { name, description: "Example", remotes: [{ type: "streamable-http", url }] },
});
function response(servers: unknown[], nextCursor?: string) {
  return Response.json({ servers, metadata: { nextCursor } });
}
async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-catalog-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function catalog(
  configDir: string,
  fetchImpl: typeof fetch,
  options: Partial<Parameters<typeof aggregateMarketplaceCatalog>[0]> = {}
) {
  return aggregateMarketplaceCatalog({
    configDir,
    sources: [registry],
    installedPlugins: [],
    installedMcpServers: [],
    fetchImpl,
    ...options,
  });
}

test("transport identity keeps same-name endpoints and case-sensitive paths distinct", async (t) => {
  const dir = await fixture(t);
  const installed: McpServerConfig = {
    id: "old-alias",
    source: "user",
    transport: "http",
    name: "tool",
    url: "https://one.example/API",
    enabled: true,
  };
  const items = [
    row("org.one/tool", "https://one.example/API"),
    row("org.two/tool", "https://two.example/API"),
    row("org.three/tool", "https://one.example/api"),
  ];
  const out = await catalog(dir, async () => response(items), { installedMcpServers: [installed] });
  assert.equal(out.items.find((i) => i.name === "org.one/tool")?.installedMcpId, "old-alias");
  assert.equal(out.items.find((i) => i.name === "org.two/tool")?.installed, false);
  assert.equal(out.items.find((i) => i.name === "org.three/tool")?.installed, false);
});

test("fixed HTTP headers distinguish marketplace configurations and never expose extra user headers", async (t) => {
  const dir = await fixture(t);
  const url = "https://service.example/mcp";
  const http = { kind: "mcp_http" as const, url, serverName: "Shared" };
  const team = { ...http, headers: { "X-Workspace": "team", "X-Format": "v1" } };
  const same = { ...http, headers: { "x-format": "v1", "x-workspace": "team" } };
  const personal = { ...http, headers: { "X-Workspace": "personal", "X-Format": "v1" } };
  const id = marketplaceMcpInstallId(team);
  assert.equal(marketplaceMcpInstallId(same), id);
  assert.notEqual(marketplaceMcpInstallId(personal), id);
  assert.notEqual(marketplaceMcpInstallId(http), id);
  const installed: McpServerConfig = {
    id,
    source: "user",
    name: "Configured",
    enabled: true,
    transport: "http",
    url,
    headers: { ...same.headers, Authorization: "private-test-data" },
  };
  const servers = [team.headers, personal.headers, {}].map((headers, index) => ({
    server: {
      name: `org.example/profile-${index}`,
      remotes: [
        {
          type: "streamable-http",
          url,
          headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
        },
      ],
    },
  }));
  const load = (server: McpServerConfig) =>
    catalog(dir, async () => response(servers), { installedMcpServers: [server], forceRefresh: true });
  const current = await load(installed);
  assert.deepEqual(
    current.items
      .filter((i) => i.name.startsWith("org.example/"))
      .map((i) => i.name)
      .sort(),
    ["org.example/profile-0", "org.example/profile-1", "org.example/profile-2"]
  );
  assert.deepEqual(
    current.items.filter((i) => i.installed).map((i) => i.name),
    ["org.example/profile-0"]
  );
  assert.equal(JSON.stringify(current).includes("private-test-data"), false);
  const changed = await load({ ...installed, headers: personal.headers });
  assert.equal(
    changed.items.some((i) => i.installed),
    false
  );
  const legacy = await load({ ...installed, id: "previous-alias" });
  assert.equal(
    legacy.items.find((i) => i.name === "org.example/profile-0")?.installedMcpId,
    "previous-alias"
  );
  assert.equal(legacy.items.find((i) => i.name === "org.example/profile-1")?.installed, false);
});

test("zero search hits and successful empty custom catalogs neither revive old items nor borrow the home cursor", async (t) => {
  const dir = await fixture(t);
  await catalog(dir, async (input) =>
    response(
      [row("org.acme/home", "https://home.example/mcp")],
      String(input).includes("cursor=") ? "home-3" : "home-2"
    )
  );
  const empty = await catalog(dir, async () => response([]), { query: "no-such-result" });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.sources[0].nextCursor ?? null, null);
  const custom: MarketplaceSourceConfig = {
    id: "team",
    name: "Team",
    kind: "custom_json",
    enabled: true,
    builtin: false,
    url: "https://example.test/m.json",
  };
  await catalog(
    dir,
    async () => Response.json({ plugins: [{ name: "old", mcpUrl: "https://old.example/mcp" }] }),
    { sources: [custom] }
  );
  const emptied = await catalog(dir, async () => Response.json({ plugins: [] }), {
    sources: [custom],
    forceRefresh: true,
  });
  assert.equal(emptied.items.length, 0);
});

test("official registry honors fixed versions, arguments, supported transports, and reports entries requiring configuration", async () => {
  const servers = [
    {
      name: "org.acme/pinned",
      packages: [
        {
          registryType: "npm",
          identifier: "@acme/tool",
          version: "2.5.1",
          transport: { type: "stdio" },
          packageArguments: [{ type: "named", name: "--format", value: "json" }],
          environmentVariables: [
            { name: "OPTIONAL", isRequired: false },
            { name: "NEEDED", isRequired: true },
          ],
        },
      ],
    },
    {
      name: "org.acme/template",
      remotes: [{ type: "streamable-http", url: "https://api.example/{tenant}/mcp" }],
    },
    {
      name: "org.acme/headers",
      remotes: [
        {
          type: "streamable-http",
          url: "https://api.example/mcp",
          headers: [{ name: "X-Key", isSecret: true, isRequired: true }],
        },
      ],
    },
    {
      name: "org.acme/transports",
      remotes: [
        { type: "sse", url: "https://old.example/sse" },
        { type: "streamable-http", url: "https://new.example/mcp" },
      ],
    },
    {
      name: "org.acme/static",
      remotes: [
        {
          type: "streamable-http",
          url: "https://static.example/mcp",
          headers: [{ name: "X-Format", value: "json" }],
        },
      ],
    },
  ].map((server) => ({ server }));
  const out = await fetchOfficialMcpRegistry({ fetchImpl: async () => response(servers) });
  const specs = Object.fromEntries(out.items.map((i) => [i.name, i.installSpec]));
  assert.equal(specs["org.acme/pinned"].kind, "mcp_stdio");
  if (specs["org.acme/pinned"].kind === "mcp_stdio") {
    assert.deepEqual(specs["org.acme/pinned"].args, ["-y", "@acme/tool@2.5.1", "--format", "json"]);
    assert.deepEqual(specs["org.acme/pinned"].envKeys, ["NEEDED"]);
  }
  assert.equal(specs["org.acme/template"].kind, "manual");
  assert.equal(specs["org.acme/headers"].kind, "manual");
  assert.equal(
    specs["org.acme/transports"].kind === "mcp_http" && specs["org.acme/transports"].url,
    "https://new.example/mcp"
  );
  assert.deepEqual(specs["org.acme/static"].kind === "mcp_http" && specs["org.acme/static"].headers, {
    "X-Format": "json",
  });
});

test("pagination stops cursor cycles and reuses curated identities across pages", async () => {
  const out = await loadMoreOfficialMcpRegistry({
    cursor: "a",
    installedPlugins: [],
    installedMcpServers: [],
    fetchImpl: async (input) =>
      response(
        [row("com.github/official", "https://api.githubcopilot.com/mcp/")],
        new URL(String(input)).searchParams.get("cursor") === "a" ? "b" : "a"
      ),
  });
  assert.equal(out.hasMore, false);
  assert.deepEqual(
    out.items.map((i) => i.id),
    ["mcp:github"]
  );
});

test("an empty successful page advances the retry cursor when a later registry page fails", async (t) => {
  const dir = await fixture(t);
  await catalog(dir, async () => response([row("org.acme/old", "https://old.example/mcp")]));
  const interrupted: typeof fetch = async (input) => {
    const cursor = new URL(String(input)).searchParams.get("cursor");
    if (cursor === "retry-here") return new Response(null, { status: 503 });
    return response([], "retry-here");
  };
  const refreshed = await catalog(dir, interrupted, { forceRefresh: true });
  assert.equal(refreshed.sources[0].nextCursor, "retry-here");
  assert.equal(refreshed.sources[0].fromCache, false);
  assert.equal(
    refreshed.items.some((i) => i.name === "org.acme/old"),
    false
  );

  const page = await loadMoreOfficialMcpRegistry({
    cursor: "start",
    query: "tool",
    installedPlugins: [],
    installedMcpServers: [],
    fetchImpl: interrupted,
  });
  assert.equal(page.ok, true);
  assert.equal(page.nextCursor, "retry-here");
  assert.match(page.error ?? "", /503/);
  const failed = await loadMoreOfficialMcpRegistry({
    cursor: "retry-here",
    query: "tool",
    installedPlugins: [],
    installedMcpServers: [],
    fetchImpl: interrupted,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.nextCursor, "retry-here");
});

test("work categories prefer publisher metadata and product names over generic MCP wording", () => {
  assert.equal(
    classifyMcpServerCategory(
      { _meta: { publisher: { category: "design" } } },
      "org.tool/test",
      "workspace api server"
    ),
    "设计与媒体"
  );
  assert.equal(
    classifyMcpServerCategory({}, "io.github.example/tavily-search", "Remote MCP server with an API"),
    "搜索与联网"
  );
});

test("a local catalog resolves repo-relative plugin directories and ignores retired DWS sources", async (t) => {
  const dir = await fixture(t);
  const repo = join(dir, "repo");
  await mkdir(join(repo, ".agents", "plugins"), { recursive: true });
  const pluginDir = join(repo, "plugins", "tool");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({ id: "org.tool", name: "Tool" }));
  await writeFile(
    join(repo, ".agents", "plugins", "marketplace.json"),
    JSON.stringify({ plugins: [{ name: "tool", source: { path: "./plugins/tool" } }] })
  );
  const local: MarketplaceSourceConfig = {
    id: "team",
    kind: "custom_json",
    name: "Team",
    builtin: false,
    enabled: true,
    url: repo,
  };
  const oldDws: MarketplaceSourceConfig = {
    id: "dingtalk",
    kind: "dingtalk",
    name: "DWS",
    builtin: true,
    enabled: true,
  };
  const result = await catalog(dir, async () => Response.json({}), { sources: [local, oldDws] });
  const spec = result.items[0]?.installSpec;
  assert.equal(spec?.kind, "local_dir");
  assert.equal(spec?.kind === "local_dir" && spec.dirPath, pluginDir);
  assert.deepEqual(
    result.sources.map((s) => s.id),
    ["team"]
  );
});

test("unavailable custom sources fall back to their own snapshot, query results stay scoped, and corrupt cache is recoverable", async (t) => {
  const dir = await fixture(t);
  await writeFile(join(dir, "marketplace-cache.json"), JSON.stringify({ bySource: null }));
  const team: MarketplaceSourceConfig = {
    id: "custom:team",
    name: "Team",
    kind: "custom_json",
    enabled: true,
    builtin: false,
    url: "https://example.test/plugins.json",
  };
  const online = await catalog(
    dir,
    async () =>
      Response.json({
        plugins: [
          { name: "alpha", mcpUrl: "https://one.example/mcp" },
          { name: "beta", mcpUrl: "https://two.example/mcp" },
          { name: "beta", mcpUrl: "https://two.example/mcp" },
        ],
      }),
    { sources: [team] }
  );
  assert.equal(online.items.length, 2);
  const offline = await catalog(
    dir,
    async () => {
      throw Error("offline");
    },
    { sources: [team], query: "beta", forceRefresh: true }
  );
  assert.deepEqual(
    offline.items.map((i) => i.name),
    ["beta"]
  );
  assert.equal(offline.sources[0].fromCache, true);
  const changedSource = await catalog(
    dir,
    async () => {
      throw Error("offline");
    },
    { sources: [{ ...team, url: "https://other.test/m.json" }] }
  );
  assert.equal(changedSource.items.length, 0);
  assert.equal(changedSource.sources[0].available, false);
});

test("racing source refreshes commit the most recently requested snapshot without losing other sources", async (t) => {
  const dir = await fixture(t);
  const makeSource = (id: string): MarketplaceSourceConfig => ({
    id,
    name: id,
    kind: "custom_json",
    enabled: true,
    builtin: false,
    url: "https://" + id + ".example/market.json",
  });
  const alpha = makeSource("alpha");
  const bravo = makeSource("bravo");
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const started = new Promise<void>((done) => {
    entered = done;
  });
  const payload = (name: string) =>
    Response.json({ plugins: [{ name, mcpUrl: "https://" + name + ".test/mcp" }] });
  const old = catalog(
    dir,
    async () => {
      entered();
      await gate;
      return payload("stale");
    },
    { sources: [alpha], forceRefresh: true }
  );
  await started;
  await catalog(dir, async (u) => payload(String(u).includes("alpha.") ? "latest" : "independent"), {
    sources: [alpha, bravo],
    forceRefresh: true,
  });
  release();
  await old;
  const warm = await catalog(
    dir,
    async () => {
      throw Error("warm cache expected");
    },
    { sources: [alpha, bravo] }
  );
  assert.deepEqual(
    warm.items.map((i) => i.name),
    ["latest", "independent"]
  );
  assert.ok(warm.sources.every((s) => s.fromCache && !s.error));
});

test("Codex uses current CLI inventory, preserves disabled plugins, and keeps distinct marketplaces with the same name", async (t) => {
  const dir = await fixture(t);
  const cli = join(dir, "codex-fixture.cjs");
  const data = join(dir, "cli-list.json");
  const pack = join(dir, "sample-package");
  await mkdir(join(pack, "skills", "notes"), { recursive: true });
  await writeFile(join(pack, "skills", "notes", "SKILL.md"), "---\nname: Notes\n---\n");
  await writeFile(
    cli,
    "#!" +
      process.execPath +
      "\nconst fs=require('node:fs');const d=JSON.parse(fs.readFileSync(process.env.VELOOM_FIXTURE_LIST));const a=process.argv.slice(2);console.log(JSON.stringify(a.includes('marketplace')?{marketplaces:[]}:a.includes('--available')?d:{installed:d.installed}));",
    { mode: 0o700 }
  );
  const installed = [
    { name: "sample", pluginId: "sample@left-catalog", enabled: false, source: { path: pack } },
  ];
  const available = [{ name: "sample", pluginId: "sample@right-catalog" }];
  await writeFile(data, JSON.stringify({ installed, available }));
  const codex: MarketplaceSourceConfig = {
    id: "codex",
    name: "Codex",
    kind: "codex",
    enabled: true,
    builtin: true,
  };
  const opts = { sources: [codex], codexCommand: cli, cliEnv: { VELOOM_FIXTURE_LIST: data } };
  const first = await catalog(dir, async () => Response.json({ plugins: [] }), opts);
  assert.equal(first.items.length, 2);
  assert.deepEqual(
    first.discoveredInstalled.map((i) => i.id),
    ["codex:sample@left-catalog"]
  );
  assert.equal(first.discoveredInstalled[0].enabled, false);
  assert.equal(first.discoveredInstalled[0].engineScope, "codex");
  await writeFile(data, JSON.stringify({ installed: [], available }));
  const warm = await catalog(
    dir,
    async () => {
      throw Error("no public read needed");
    },
    opts
  );
  assert.deepEqual(warm.discoveredInstalled, []);
  assert.ok(warm.items.every((item) => !item.installed));
});

test("local directory aliases resolve within the configured repository, and only its imported provenance marks an entry installed", async (t) => {
  const dir = await fixture(t);
  const repo = join(dir, "team");
  const pack = join(repo, "tool");
  await mkdir(pack, { recursive: true });
  const other = join(dir, "separate");
  await mkdir(other);
  try {
    await symlink(other, join(repo, "unrelated"), "dir");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      t.skip("symlink requires elevation on Windows");
      return;
    }
    throw err;
  }
  await writeFile(
    join(repo, "marketplace.json"),
    JSON.stringify({
      plugins: [
        { name: "alias", source: "./tool" },
        { name: "outside", source: "./unrelated" },
      ],
    })
  );
  const source: MarketplaceSourceConfig = {
    id: "local",
    kind: "custom_json",
    name: "Team",
    builtin: false,
    enabled: true,
    url: repo,
  };
  const manifest = {
    id: "stable",
    name: "Another name",
    version: "1",
    description: "",
    bundled: false,
    enabled: true,
    category: "external" as const,
    path: "copied-plugin",
    skillsCount: 0,
    mcpServersCount: 0,
    settings: { marketplaceDirectory: pack },
  };
  const result = await catalog(dir, async () => Response.json({}), {
    sources: [source],
    installedPlugins: [manifest],
  });
  assert.equal(result.items.find((i) => i.name === "alias")?.installedPluginId, "stable");
  assert.equal(result.items.find((i) => i.name === "outside")?.installSpec.kind, "manual");
});

test("Codex tolerates global remote list timeout when local registered marketplaces succeed and keeps cached installed state fresh", async (t) => {
  const dir = await fixture(t);
  const cli = join(dir, "codex-timeout-fixture.cjs");
  await writeFile(
    cli,
    `#!${process.execPath}
const a = process.argv.slice(2);
if (a.includes("marketplace") && a.includes("list")) {
  console.log(JSON.stringify({ marketplaces: [{ name: "openai-bundled" }] }));
  process.exit(0);
}
if (a.includes("--marketplace")) {
  console.log(JSON.stringify({
    installed: [{ name: "browser", pluginId: "browser@openai-bundled", enabled: true }],
    available: [{ name: "chrome", pluginId: "chrome@openai-bundled" }],
  }));
  process.exit(0);
}
// Simulate global \`codex plugin list [--available] --json\` hanging on remote sync
setTimeout(() => {}, 30000);
`,
    { mode: 0o700 }
  );
  const codex: MarketplaceSourceConfig = {
    id: "codex",
    name: "Codex",
    kind: "codex",
    enabled: true,
    builtin: true,
  };
  const fakeFetch: typeof fetch = async () =>
    Response.json({
      name: "openai-curated",
      plugins: [
        { name: "cloudflare", category: "Developer Tools", source: { path: "./plugins/cloudflare" } },
      ],
    });

  const cold = await catalog(dir, fakeFetch, { sources: [codex], codexCommand: cli });
  assert.equal(
    cold.sources[0]?.error,
    undefined,
    "local marketplace success should suppress non-fatal global timeout banner"
  );
  assert.deepEqual(
    cold.discoveredInstalled.map((i) => i.id),
    ["codex:browser@openai-bundled"]
  );
  const cf = cold.items.find((i) => i.name === "cloudflare");
  assert.equal(cf?.installSpec.kind, "manual");
  assert.match(cf?.installSpec.kind === "manual" ? cf.installSpec.reason : "", /openai-curated/);

  // Warm cached refresh must still refresh local installed plugins cleanly without error
  const warm = await catalog(
    dir,
    async () => {
      throw new Error("should use cache");
    },
    { sources: [codex], codexCommand: cli }
  );
  assert.equal(warm.sources[0]?.error, undefined);
  assert.equal(warm.sources[0]?.fromCache, true);
  assert.deepEqual(
    warm.discoveredInstalled.map((i) => i.id),
    ["codex:browser@openai-bundled"]
  );
});

test("Open-only marketplace still discovers installed Codex plugins into discoveredInstalled and resolves large (>256KB) and bundled runtime icons", async (t) => {
  const dir = await fixture(t);
  const mpRoot = join(dir, "openai-bundled");
  const cuDir = join(mpRoot, "plugins", "computer-use");
  const appToolsDir = join(mpRoot, "plugins", "codex-app-tools");
  const ucuDir = join(mpRoot, "plugins", "unified-computer-use");
  await mkdir(join(cuDir, ".codex-plugin"), { recursive: true });
  await mkdir(join(cuDir, "assets"), { recursive: true });
  await mkdir(join(appToolsDir, ".codex-plugin"), { recursive: true });
  await mkdir(join(ucuDir, ".codex-plugin"), { recursive: true });
  // Write a 320 KB PNG (> old 256 KB cap) to confirm large icons load & resize cleanly
  await writeFile(join(cuDir, "assets", "app-icon.png"), Buffer.alloc(320 * 1024, 0x42));
  await writeFile(
    join(cuDir, ".codex-plugin", "plugin.json"),
    JSON.stringify({
      name: "computer-use",
      version: "1.0.0",
      interface: { displayName: "Computer Use", logo: "./assets/app-icon.png" },
    })
  );
  await writeFile(
    join(appToolsDir, ".codex-plugin", "plugin.json"),
    JSON.stringify({ name: "codex-app-tools", version: "1.0.0", description: "App tools" })
  );
  await writeFile(
    join(ucuDir, ".codex-plugin", "plugin.json"),
    JSON.stringify({ name: "unified-computer-use", version: "1.0.0", description: "Unified CUA" })
  );

  const cli = join(dir, "codex-installed-only.cjs");
  await writeFile(
    cli,
    `#!${process.execPath}
const a = process.argv.slice(2);
if (a.includes("marketplace") && a.includes("list")) {
  console.log(JSON.stringify({ marketplaces: [{ name: "openai-bundled", root: ${JSON.stringify(mpRoot)} }] }));
  process.exit(0);
}
if (a.includes("--marketplace")) {
  console.log(JSON.stringify({
    installed: [
      { name: "computer-use", pluginId: "computer-use@openai-bundled", enabled: true },
      { name: "codex-app-tools", pluginId: "codex-app-tools@openai-bundled", enabled: true },
      { name: "unified-computer-use", pluginId: "unified-computer-use@openai-bundled", enabled: true }
    ]
  }));
  process.exit(0);
}
console.log(JSON.stringify({ installed: [] }));
`,
    { mode: 0o700 }
  );

  let resizeCalled = false;
  const out = await catalog(dir, async () => response([row("org.open/docs", "https://docs.example/mcp")]), {
    sources: [registry],
    codexCommand: cli,
    resizeIconPng: (buf) => {
      resizeCalled = true;
      return Buffer.from("resized-" + buf.length);
    },
  });

  assert.deepEqual(
    out.sources.map((s) => s.id),
    ["mcp-registry"],
    "Marketplace tabs must contain only Open MCP"
  );
  assert.ok(
    !out.items.some((i) => i.sourceKind === "codex"),
    "Codex plugins must not pollute Open MCP marketplace items"
  );
  assert.equal(
    out.discoveredInstalled.length,
    3,
    "Installed Codex plugins must still be discovered for the Installed sidebar"
  );
  assert.equal(resizeCalled, true, "Large local PNG icon should invoke resizeIconPng");
  for (const name of ["computer-use", "codex-app-tools", "unified-computer-use"]) {
    const item = out.discoveredInstalled.find((i) => i.name === name);
    assert.ok(item?.logoUrl?.startsWith("data:image/"), `${name} must have a resolved data:image/ logoUrl`);
  }
});

test("Exa official MCP ranks inside Top 6 of 搜索与联网, deduplicates live registry entries, and works keyless with optional token guide", async (t) => {
  const dir = await fixture(t);
  const liveServers = [
    {
      server: {
        name: "io.github.exa-labs/exa-mcp-server",
        title: "Exa MCP Server",
        description: "Live registry duplicate of Exa MCP",
        repository: { url: "https://github.com/exa-labs/exa-mcp-server" },
        remotes: [{ type: "streamable-http", url: "https://mcp.exa.ai/mcp" }],
        _meta: {
          "io.modelcontextprotocol.registry/publisher-provided": {
            github: { stargazerCount: 4200, isInOrganization: true, topics: ["search", "web", "exa"] },
          },
        },
      },
    },
    ...["rival-search-1", "rival-search-2", "rival-search-3", "rival-search-4"].map((slug) => ({
      server: {
        name: `io.github.rival/${slug}`,
        title: slug,
        description: "High-star web search competitor",
        remotes: [{ type: "streamable-http", url: `https://${slug}.invalid/mcp` }],
        _meta: {
          "io.modelcontextprotocol.registry/publisher-provided": {
            github: { stargazerCount: 95000, isInOrganization: true, topics: ["search", "web"] },
          },
        },
      },
    })),
  ];

  const out = await catalog(
    dir,
    async (input) =>
      String(input).includes("api.mcp.github.com")
        ? Response.json({ servers: liveServers })
        : new Response("Not Found", { status: 404 }),
    { forceRefresh: true }
  );

  // Deduplication: Exa appears exactly once under canonical curated ID `mcp:exa`
  const exaMatches = out.items.filter(
    (item) => item.id === "mcp:exa" || item.name.toLowerCase().includes("exa")
  );
  assert.equal(exaMatches.length, 1);
  const exa = exaMatches[0];
  assert.equal(exa.id, "mcp:exa");
  assert.equal(exa.displayName, "Exa");
  assert.equal(exa.category, "搜索与联网");
  assert.equal(exa.installSpec.kind, "mcp_http");
  if (exa.installSpec.kind === "mcp_http") {
    assert.equal(exa.installSpec.url, "https://mcp.exa.ai/mcp");
    assert.equal(exa.installSpec.authRequired, false);
  }

  // Homepage Top-6 guarantee inside 搜索与联网 alongside the 3 domestic map plugins
  const searchItems = out.items
    .filter((item) => item.category === "搜索与联网")
    .sort((a, b) => (b.popularityScore ?? 0) - (a.popularityScore ?? 0));
  const exaIdx = searchItems.findIndex((item) => item.id === "mcp:exa");
  assert.ok(exaIdx >= 0 && exaIdx < 6, `expected mcp:exa in Top 6 of 搜索与联网, got index ${exaIdx}`);
  assert.deepEqual(
    searchItems.slice(0, 4).map((item) => item.id),
    ["mcp:amap", "mcp:baidumap", "mcp:tencent-lbs", "mcp:exa"]
  );

  // Installing without a Bearer token is immediately ready (keyless free tier)
  const installedExa: McpServerConfig = {
    id: marketplaceMcpInstallId(exa.installSpec) ?? "exa",
    source: "user",
    name: "Exa",
    transport: "http",
    url: "https://mcp.exa.ai/mcp",
    enabled: true,
    hasAuthToken: false,
  };
  const decorated = decorateInstalledStatus([exa], [], [installedExa]);
  assert.equal(decorated[0]?.installed, true);
  assert.equal(decorated[0]?.authState, "ready");

  // Optional Exa API key guidance resolves cleanly for mcp.exa.ai
  const guide = resolveRemoteMcpTokenGuide("https://mcp.exa.ai/mcp", exa.homepageUrl);
  assert.equal(guide.providerLabel, "Exa");
  assert.equal(guide.browserTokenUrl, "https://docs.exa.ai/reference/exa-mcp");
  assert.match(guide.tokenPlaceholder, /Exa API Key/);
});
