import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore, type SecretCodec } from "../packages/config-store/src/Store.js";
import {
  aggregateMarketplaceCatalog,
  classifyMcpServerCategory,
  computePluginPopularityScore,
  isPluginCompatibleWithEngine,
  loadMoreOfficialMcpRegistry,
  parseCustomMarketplaceJson,
  resolveRegistryIconUrls,
} from "../apps/desktop/src/PluginMarketplace.js";

function createMockCodec(): SecretCodec {
  return {
    isAvailable: () => true,
    encrypt: (plain) => Buffer.from(plain, "utf8").toString("base64"),
    decrypt: (stored) => Buffer.from(stored, "base64").toString("utf8"),
  };
}

test("MCP OAuth tokens stay encrypted at rest, hidden from renderer list, hydrated for main-process connections, and purged on delete", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-mp-tok-"));
  try {
    const store = new ConfigStore(dir, join(dir, "bundled"), createMockCodec());
    await store.upsertMcpServer({
      id: "notion",
      name: "Notion",
      transport: "http",
      url: "https://mcp.notion.com/mcp",
      enabled: true,
    });
    await store.setMcpAuthToken("notion", "secret_oauth_token_123");

    const rendererList = await store.listMcpServers();
    assert.equal(rendererList.length, 1);
    assert.equal(rendererList[0].hasAuthToken, true);
    assert.equal(
      rendererList[0].headers?.Authorization,
      undefined,
      "renderer list must not expose raw bearer token"
    );

    const mainList = await store.listMcpServersWithAuth();
    assert.equal(mainList[0].headers?.Authorization, "Bearer secret_oauth_token_123");

    await store.deleteMcpServer("notion");
    await store.upsertMcpServer({
      id: "notion",
      name: "Notion",
      transport: "http",
      url: "https://mcp.notion.com/mcp",
      enabled: true,
    });
    const afterReadd = await store.listMcpServersWithAuth();
    assert.equal(afterReadd[0].hasAuthToken, false, "deleting MCP server must purge stored OAuth token");
    assert.equal(afterReadd[0].headers?.Authorization, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("marketplace source registry enforces built-in protection, deduplicates URLs, and toggles cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-mp-src-"));
  try {
    const store = new ConfigStore(dir, join(dir, "bundled"), createMockCodec());
    // Seed the persisted source configuration with retired built-in entries to verify only Open MCP remains builtin
    await writeFile(
      join(dir, "plugin-marketplaces.json"),
      JSON.stringify({
        sources: [
          { id: "mcp-registry", name: "开放市场 · MCP", kind: "mcp_registry", enabled: false, builtin: true },
          { id: "codex", name: "Codex", kind: "codex", enabled: true, builtin: true },
          { id: "antigravity", name: "Antigravity", kind: "antigravity", enabled: true, builtin: true },
          { id: "dingtalk", name: "钉钉 (dws)", kind: "dingtalk", enabled: true, builtin: true },
        ],
      }),
      "utf8"
    );
    const initial = await store.listMarketplaceSources();
    assert.deepEqual(
      initial.map((s) => s.id),
      ["mcp-registry"],
      "Default marketplace must contain only Open MCP Registry; host CLIs are discovered for Installed sidebar"
    );
    assert.ok(
      initial.some((s) => s.id === "mcp-registry" && s.name === "Veloom 插件库" && s.builtin && !s.enabled),
      "saved settings must be loaded and migrated to Veloom 插件库"
    );

    const added = await store.addMarketplaceSource({
      name: "团队插件源",
      url: "https://example.com/team/marketplace.json",
    });
    const custom = added.find((s) => s.kind === "custom_json");
    assert.ok(custom);
    assert.equal(custom.name, "团队插件源");

    await assert.rejects(
      () => store.addMarketplaceSource({ name: "重复源", url: "https://example.com/team/marketplace.json" }),
      /已存在/
    );
    await assert.rejects(
      () =>
        store.addMarketplaceSource({ name: "重复主机", url: "https://EXAMPLE.com/team/marketplace.json" }),
      /已存在/
    );
    const distinct = await store.addMarketplaceSource({
      name: "另一清单",
      url: "https://example.com/Team/marketplace.json",
    });
    assert.ok(distinct.some((s) => s.name === "另一清单"));
    await assert.rejects(() => store.removeMarketplaceSource("mcp-registry"), /不可删除/);

    const disabled = await store.toggleMarketplaceSource(custom.id, false);
    assert.equal(disabled.find((s) => s.id === custom.id)?.enabled, false);

    const removed = await store.removeMarketplaceSource(custom.id);
    assert.equal(
      removed.some((s) => s.id === custom.id),
      false
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("aggregator merges Official MCP Registry, offline fallback, custom marketplace.json, and marks installed servers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-mp-agg-"));
  try {
    const customFile = join(dir, "custom-marketplace.json");
    await writeFile(
      customFile,
      JSON.stringify({
        name: "team-plugins",
        interface: { displayName: "Team Catalog" },
        plugins: [
          {
            name: "internal-wiki",
            description: "Query internal engineering docs",
            mcpUrl: "https://wiki.internal.example/mcp",
            category: "知识库",
          },
        ],
      }),
      "utf8"
    );

    const store = new ConfigStore(dir, join(dir, "bundled"), createMockCodec());
    await store.upsertMcpServer({
      id: "github",
      name: "GitHub",
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/",
      enabled: true,
    });
    const sources = await store.addMarketplaceSource({ name: "内部市场", url: customFile });

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.mcp.github.com")) {
        return new Response(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: "io.acme/search-mcp",
                  title: "Acme Search",
                  description: "Fast live search over web and docs",
                  version: "1.2.0",
                  icons: [{ src: "https://acme.example/icon.png", mimeType: "image/png", theme: "light" }],
                  remotes: [{ url: "https://mcp.acme.example/mcp" }],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const result = await aggregateMarketplaceCatalog({
      configDir: dir,
      sources,
      installedPlugins: [],
      installedMcpServers: await store.listMcpServers(),
      codexCommand: null,
      agyCommand: null,
      dwsCommand: null,
      fetchImpl: fakeFetch,
      forceRefresh: true,
    });

    const gh = result.items.find((i) => i.id === "mcp:github");
    assert.ok(gh, "curated GitHub MCP should be present");
    assert.equal(gh.installed, true, "installed GitHub MCP should be decorated as installed");
    assert.equal(gh.authState, "needs_login", "auth-required HTTP MCP without token should show needs_login");

    const acme = result.items.find((i) => i.name === "io.acme/search-mcp");
    assert.ok(acme, "live Official MCP Registry entry should be parsed");
    assert.equal(acme.displayName, "Acme Search");
    assert.equal(acme.logoUrl, "https://acme.example/icon.png");
    assert.equal(acme.engineScope, "all");

    const wiki = result.items.find((i) => i.name === "internal-wiki");
    assert.ok(wiki, "local custom marketplace.json entry should be loaded");
    assert.equal(wiki.sourceKind, "custom_json");
    assert.equal(wiki.installSpec.kind, "mcp_http");

    // Verify custom parser also handles Claude/Codex nested interface metadata
    const parsedDirect = parseCustomMarketplaceJson(
      {
        name: "demo",
        plugins: [
          {
            name: "alpha",
            interface: {
              displayName: "Alpha Tool",
              shortDescription: "Short summary",
              developerName: "Veloom",
            },
            mcpUrl: "https://alpha.example/mcp",
          },
        ],
      },
      {
        id: "c1",
        name: "Demo",
        kind: "custom_json",
        url: "https://example.com/mp.json",
        enabled: true,
        builtin: false,
      }
    );
    assert.equal(parsedDirect[0]?.displayName, "Alpha Tool");
    assert.equal(parsedDirect[0]?.developer, "Veloom");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Official MCP Registry uses version=latest, supports pypi/uvx, and paginates nextCursor", async () => {
  const seenUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (!url.includes("cursor=")) {
      return new Response(
        JSON.stringify({
          servers: [
            {
              server: {
                name: "io.py/mcp-fetch",
                title: "Py Fetch",
                description: "Python uvx MCP server",
                packages: [{ registryType: "pypi", identifier: "mcp-server-fetch" }],
              },
            },
          ],
          metadata: { nextCursor: "cursor_page_2" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("cursor=cursor_page_2")) {
      return new Response(
        JSON.stringify({
          servers: [
            {
              server: {
                name: "io.web/page-two",
                title: "Page Two Server",
                description: "Second paginated page item",
                remotes: [{ url: "https://page2.example/mcp" }],
              },
            },
          ],
          metadata: { nextCursor: "cursor_page_3" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        servers: [
          {
            server: {
              name: "io.web/page-three",
              title: "Page Three Server",
              description: "Third paginated page item",
              remotes: [{ url: "https://page3.example/mcp" }],
            },
          },
        ],
        metadata: { nextCursor: "cursor_page_4" },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const more = await loadMoreOfficialMcpRegistry({
    cursor: "cursor_page_2",
    installedPlugins: [],
    installedMcpServers: [],
    fetchImpl: fakeFetch,
  });

  assert.equal(more.ok, true);
  assert.ok(seenUrls[0].includes("version=latest"));
  assert.ok(seenUrls[0].includes("cursor=cursor_page_2"));
  assert.equal(more.hasMore, true);
  assert.equal(more.nextCursor, "cursor_page_4");
  assert.equal(more.items[0]?.name, "io.web/page-two");
  assert.equal(more.items[1]?.name, "io.web/page-three");

  // Verify pypi package maps cleanly to uvx on initial fetch
  const dir = await mkdtemp(join(tmpdir(), "veloom-mp-pypi-"));
  try {
    const store = new ConfigStore(dir, join(dir, "bundled"), createMockCodec());
    const catalog = await aggregateMarketplaceCatalog({
      configDir: dir,
      sources: (await store.listMarketplaceSources()).filter((s) => s.id === "mcp-registry"),
      installedPlugins: [],
      installedMcpServers: [],
      fetchImpl: fakeFetch,
      forceRefresh: true,
    });
    const py = catalog.items.find((i) => i.name === "io.py/mcp-fetch");
    assert.ok(py);
    assert.equal(py.installSpec.kind, "mcp_stdio");
    if (py.installSpec.kind === "mcp_stdio") {
      assert.equal(py.installSpec.command, "uvx");
      assert.deepEqual(py.installSpec.args, ["mcp-server-fetch"]);
    }
    const mcpStatus = catalog.sources.find((s) => s.id === "mcp-registry");
    assert.equal(mcpStatus?.hasMore, true);
    assert.equal(mcpStatus?.nextCursor, "cursor_page_3");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("semantic MCP categorizer honors publisher metadata and maps community servers into work categories with misc demoted", () => {
  assert.equal(
    classifyMcpServerCategory(
      { _meta: { "io.modelcontextprotocol.registry/publisher-provided": { tags: ["postgres", "sql"] } } },
      "io.example/data",
      "Generic tool"
    ),
    "数据与数据库"
  );
  assert.equal(
    classifyMcpServerCategory({}, "io.docs/tandem", "Remote MCP server for documentation and guides"),
    "知识与文档"
  );
  assert.equal(
    classifyMcpServerCategory({}, "com.slack/mcp", "Read and send messages in Slack channels"),
    "协作与办公"
  );
  assert.equal(
    classifyMcpServerCategory({}, "io.misc/compare-ac", "US air conditioners, heat pumps and space heaters"),
    "其他工具"
  );
});

test("engine compatibility filter hides host-exclusive plugins across incompatible engines while keeping open standards visible", () => {
  assert.equal(isPluginCompatibleWithEngine("all", "codex"), true);
  assert.equal(isPluginCompatibleWithEngine("all", "antigravity"), true);
  assert.equal(isPluginCompatibleWithEngine("all", "api:deepseek"), true);
  assert.equal(isPluginCompatibleWithEngine("codex", "codex"), true);
  assert.equal(isPluginCompatibleWithEngine("codex", "antigravity"), false);
  assert.equal(isPluginCompatibleWithEngine("codex", "api:openai"), false);
  assert.equal(isPluginCompatibleWithEngine("antigravity", "antigravity"), true);
  assert.equal(isPluginCompatibleWithEngine("antigravity", "codex"), false);
});

test("popularity scoring ranks official brands, explicit icons, and Remote MCP strictly above generic misc tools", () => {
  const githubScore = computePluginPopularityScore({
    name: "com.github/github-mcp",
    displayName: "GitHub",
    shortDescription: "Manage repositories, pull requests, issues, and CI workflows directly via MCP.",
    category: "开发与代码",
    featured: true,
    logoUrl: "https://github.githubassets.com/favicons/favicon.svg",
    hasExplicitIcon: true,
    homepageUrl: "https://github.com",
    isRemoteMcp: true,
    developer: "GitHub",
  });
  const brandLiveScore = computePluginPopularityScore({
    name: "com.stripe/mcp",
    displayName: "Stripe",
    shortDescription: "Official remote MCP server for querying payments, customers, and invoices.",
    category: "数据与数据库",
    logoUrl: "https://stripe.com/favicon.ico",
    hasExplicitIcon: true,
    homepageUrl: "https://stripe.com",
    isRemoteMcp: true,
    developer: "Stripe",
  });
  const miscScore = computePluginPopularityScore({
    name: "io.random/compare-ac",
    displayName: "Compare AC",
    shortDescription: "Compare AC 官方注册 MCP 服务",
    category: "其他工具",
  });

  assert.ok(
    githubScore > brandLiveScore,
    `featured brand (${githubScore}) should rank above non-featured (${brandLiveScore})`
  );
  assert.ok(
    brandLiveScore > miscScore + 80,
    `official brand Remote MCP (${brandLiveScore}) should significantly outrank misc (${miscScore})`
  );
});

test("resolveRegistryIconUrls builds a multi-provider fallback chain across explicit icons, faviconV2, DuckDuckGo, origin favicon, and GitHub owner", () => {
  const withExplicit = resolveRegistryIconUrls(
    {
      name: "ai.adadvisor/mcp-server",
      icons: [{ src: "https://app.adadvisor.ai/adadvisor-logo.png" }],
      websiteUrl: "https://www.adadvisor.ai/docs",
      repository: { url: "https://github.com/adadvisor/mcp" },
    },
    "https://api.adadvisor.ai/mcp"
  );
  assert.equal(withExplicit.logoUrl, "https://app.adadvisor.ai/adadvisor-logo.png");
  assert.ok(withExplicit.logoFallbacks?.some((u) => u.includes("t3.gstatic.com/faviconV2")));
  assert.ok(withExplicit.logoFallbacks?.some((u) => u.includes("icons.duckduckgo.com/ip3/adadvisor.ai.ico")));
  assert.ok(withExplicit.logoFallbacks?.some((u) => u === "https://github.com/adadvisor.png?size=128"));

  const withoutExplicit = resolveRegistryIconUrls(
    {
      name: "ai.achromat/mcp-server",
      websiteUrl: "https://achromat.ai",
      repository: { url: "https://github.com/achromat-ai/achromat-mcp-server" },
    },
    "https://achromat.ai/mcp"
  );
  assert.ok(withoutExplicit.logoUrl?.includes("t3.gstatic.com/faviconV2"));
  assert.ok(withoutExplicit.logoFallbacks?.includes("https://icons.duckduckgo.com/ip3/achromat.ai.ico"));
  assert.ok(withoutExplicit.logoFallbacks?.includes("https://achromat.ai/favicon.ico"));
  assert.ok(withoutExplicit.logoFallbacks?.includes("https://github.com/achromat-ai.png?size=128"));
});
