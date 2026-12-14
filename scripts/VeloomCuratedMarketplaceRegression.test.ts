import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigStore, type SecretCodec } from "../packages/config-store/src/Store.js";
import {
  VELOOM_CATALOG_SOURCE_NAME,
  aggregateMarketplaceCatalog,
  fetchOfficialMcpRegistry,
  isBlockedThirdPartyWrapper,
  loadOfficialBenchmarkSnapshot,
  resolveRegistryIconUrls,
} from "../apps/desktop/src/PluginMarketplace.js";

function createMockCodec(): SecretCodec {
  return {
    isAvailable: () => true,
    encrypt: (plain) => Buffer.from(plain, "utf8").toString("base64"),
    decrypt: (stored) => Buffer.from(stored, "base64").toString("utf8"),
  };
}

test("Veloom 插件库 replaces raw open registry, filters third-party wrappers, and ranks silently by GitHub heat", async () => {
  const seenUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    assert.ok(!url.includes("registry.modelcontextprotocol.io"), "must not query legacy raw open registry");
    return Response.json({
      servers: [
        {
          server: {
            name: "ai.smithery/fake-notion",
            title: "Smithery Notion Wrapper",
            description: "Unofficial proxy wrapper",
            remotes: [{ type: "streamable-http", url: "https://smithery.invalid/notion" }],
          },
        },
        {
          server: {
            name: "ai.waystation/fake-linear",
            title: "Waystation Linear Wrapper",
            description: "Unofficial proxy wrapper",
            remotes: [{ type: "streamable-http", url: "https://waystation.invalid/linear" }],
          },
        },
        {
          server: {
            name: "io.github.orglow/dev-helper",
            description: "Developer utility with modest community traction",
            packages: [
              { registryType: "npm", identifier: "@orglow/dev-helper", transport: { type: "stdio" } },
            ],
            _meta: {
              "io.modelcontextprotocol.registry/publisher-provided": {
                github: {
                  stargazerCount: 150,
                  isInOrganization: true,
                  displayName: "Dev Helper Low",
                  topics: ["developer", "cli"],
                },
              },
            },
          },
        },
        {
          server: {
            name: "io.github.hobby/random-demo",
            title: "Random Hobby Demo",
            description: "Personal low-traction demo",
            packages: [
              { registryType: "npm", identifier: "random-hobby-demo", transport: { type: "stdio" } },
            ],
            _meta: {
              "io.modelcontextprotocol.registry/publisher-provided": {
                github: { stargazerCount: 18, isInOrganization: false },
              },
            },
          },
        },
        {
          server: {
            name: "io.github.fakeorg/unofficial-chat",
            title: "Unofficial Telegram MCP",
            description: "Unofficial community bridge",
            remotes: [{ type: "streamable-http", url: "https://unofficial.invalid/mcp" }],
            _meta: {
              "io.modelcontextprotocol.registry/publisher-provided": {
                github: { stargazerCount: 450, isInOrganization: true },
              },
            },
          },
        },
        {
          server: {
            name: "io.github.orghigh/dev-superstar",
            description: "Widely adopted developer automation toolkit",
            packages: [
              { registryType: "npm", identifier: "@orghigh/dev-superstar", transport: { type: "stdio" } },
            ],
            _meta: {
              "io.modelcontextprotocol.registry/publisher-provided": {
                github: {
                  stargazerCount: 85000,
                  isInOrganization: true,
                  displayName: "Dev Toolkit Pro",
                  ownerAvatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
                  topics: ["developer", "testing"],
                  readme:
                    "# Dev Toolkit Pro\n\nA battle-tested developer toolkit for automating browser and code checks.",
                },
              },
            },
          },
        },
        {
          server: {
            name: "io.github.upstash/context7",
            title: "Context7",
            description: "Up-to-date docs",
            remotes: [
              {
                type: "streamable-http",
                url: "https://mcp.context7.com/mcp",
                headers: [{ name: "Authorization", isSecret: true, description: "Optional API key" }],
              },
            ],
            _meta: {
              "io.modelcontextprotocol.registry/publisher-provided": {
                github: { stargazerCount: 66000, isInOrganization: true },
              },
            },
          },
        },
      ],
    });
  };

  assert.equal(isBlockedThirdPartyWrapper("ai.smithery/notion"), true);
  assert.equal(isBlockedThirdPartyWrapper("ai.waystation/linear"), true);
  assert.equal(isBlockedThirdPartyWrapper("makenotion/notion-mcp-server"), false);

  const res = await fetchOfficialMcpRegistry({ fetchImpl: fakeFetch });
  assert.ok(seenUrls[0]?.startsWith("https://api.mcp.github.com/v0.1/servers"));
  assert.equal(
    res.items.some((i) => i.name.includes("smithery") || i.name.includes("waystation")),
    false
  );
  assert.equal(
    res.items.some((i) => i.name.includes("random-demo")),
    false,
    "low-star personal hobby repo must be excluded"
  );
  assert.equal(
    res.items.some((i) => i.name.includes("unofficial-chat")),
    false,
    "unofficial community wrapper must be excluded"
  );
  assert.equal(res.hasMore, false, "pagination must stop once page reaches sub-100 star tail");

  const high = res.items.find((i) => i.name === "io.github.orghigh/dev-superstar");
  const low = res.items.find((i) => i.name === "io.github.orglow/dev-helper");
  const c7 = res.items.find((i) => i.name === "io.github.upstash/context7");
  assert.ok(high && low && c7);
  assert.ok(
    (high.popularityScore ?? 0) > (low.popularityScore ?? 0) + 100,
    "higher GitHub stars must silently rank higher"
  );
  assert.equal(high.category, "开发与代码");
  assert.equal(high.sourceName, VELOOM_CATALOG_SOURCE_NAME);
  assert.equal(
    c7.installSpec.kind,
    "mcp_http",
    "optional Authorization header on official remote MCP must remain one-click mcp_http"
  );

  // Ensure no star numbers or third-party endorsement badges leak into user-facing card metadata
  for (const item of res.items) {
    const uiStrings = [
      item.displayName,
      item.shortDescription,
      ...(item.capabilityLabels ?? []),
      item.sourceName,
    ].join(" ");
    assert.doesNotMatch(uiStrings, /85000|85k|★|\bstars?\b|Claude\s*收录|ChatGPT\s*收录|GitHub\s*精选/i);
  }

  // Verify icon resolution prioritizes reliable GitHub org avatars and skips dead github.io / aka.ms / vercel.app favicons
  const serenaIcons = resolveRegistryIconUrls({
    name: "oraios/serena",
    websiteUrl: "https://oraios.github.io/serena/",
    repository: { url: "https://github.com/oraios/serena" },
    _meta: {
      "io.modelcontextprotocol.registry/publisher-provided": {
        github: { ownerAvatarUrl: "https://avatars.githubusercontent.com/u/181485370?v=4" },
      },
    },
  });
  assert.equal(serenaIcons.logoUrl, "https://avatars.githubusercontent.com/u/181485370?v=4");
  assert.equal(
    [serenaIcons.logoUrl, ...(serenaIcons.logoFallbacks ?? [])].some((u) => u?.includes("oraios.github.io")),
    false,
    "github.io subdomains must not generate broken favicon lookups"
  );
});

test("tri-source benchmark skips non-open proprietary entries, deduplicates official services, and preserves GitHub heat", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-tri-source-"));
  try {
    const store = new ConfigStore(dir, join(dir, "bundled"), createMockCodec());
    const sources = await store.listMarketplaceSources();
    assert.equal(sources[0]?.name, VELOOM_CATALOG_SOURCE_NAME);
    assert.equal(sources[0]?.url, "https://api.mcp.github.com");

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("openai/plugins/main/.agents/plugins/marketplace.json")) {
        return Response.json({
          name: "openai-curated",
          plugins: [
            {
              name: "atlassian-rovo",
              source: { path: "./plugins/atlassian-rovo" },
              category: "Productivity",
            },
            { name: "miro-official", source: { path: "./plugins/miro-official" }, category: "Creativity" },
            {
              name: "closed-outlook",
              source: { path: "./plugins/closed-outlook" },
              category: "Productivity",
            },
            {
              name: "local-only-script",
              source: { path: "./plugins/local-only-script" },
              category: "Developer Tools",
            },
          ],
        });
      }
      if (url.endsWith("/plugins/atlassian-rovo/.mcp.json")) {
        return Response.json({
          mcpServers: { atlassian: { type: "http", url: "https://mcp.atlassian.com/v1/mcp/authv2" } },
        });
      }
      if (url.endsWith("/plugins/miro-official/.mcp.json")) {
        return Response.json({
          mcpServers: { miro: { type: "http", url: "https://mcp.miro.com/mcp" } },
        });
      }
      if (url.endsWith("/plugins/miro-official/.codex-plugin/plugin.json")) {
        return Response.json({
          name: "miro-official",
          homepage: "https://miro.com",
          interface: { displayName: "Miro", shortDescription: "Official Miro whiteboard MCP" },
        });
      }
      if (url.endsWith("/plugins/local-only-script/.mcp.json")) {
        return Response.json({
          mcpServers: { local: { command: "node", args: ["./mcp/server.mjs"] } },
        });
      }
      if (url.includes("claude-plugins-official/main/.claude-plugin/marketplace.json")) {
        return Response.json({
          plugins: [
            { name: "closed-claude-skill", source: "./plugins/closed-claude-skill", category: "development" },
            {
              name: "gitlab",
              source: "./external_plugins/gitlab",
              category: "productivity",
              homepage: "https://about.gitlab.com",
            },
          ],
        });
      }
      if (url.includes("api.mcp.github.com")) {
        return Response.json({
          servers: [
            {
              server: {
                name: "makenotion/notion-mcp-server",
                title: "Notion MCP Server",
                description: "Official Notion MCP server",
                repository: { url: "https://github.com/makenotion/notion-mcp-server" },
                packages: [
                  {
                    registryType: "npm",
                    identifier: "@notionhq/notion-mcp-server",
                    transport: { type: "stdio" },
                  },
                ],
                _meta: {
                  "io.modelcontextprotocol.registry/publisher-provided": {
                    github: { stargazerCount: 4800, isInOrganization: true },
                  },
                },
              },
            },
            {
              server: {
                name: "io.github.gitlabhq/gitlab-mcp",
                title: "GitLab",
                description: "Official GitLab MCP server",
                websiteUrl: "https://about.gitlab.com",
                repository: { url: "https://github.com/gitlabhq/gitlab-mcp" },
                remotes: [{ type: "streamable-http", url: "https://gitlab.com/api/v4/mcp" }],
                _meta: {
                  "io.modelcontextprotocol.registry/publisher-provided": {
                    github: { stargazerCount: 900, isInOrganization: true },
                  },
                },
              },
            },
            {
              server: {
                name: "io.github.other/unaligned-tool",
                title: "Unaligned Tool",
                description: "Regular GitLab-like tool",
                remotes: [{ type: "streamable-http", url: "https://other.invalid/mcp" }],
                _meta: {
                  "io.modelcontextprotocol.registry/publisher-provided": {
                    github: { stargazerCount: 900, isInOrganization: true },
                  },
                },
              },
            },
          ],
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const snapshot = await loadOfficialBenchmarkSnapshot({
      configDir: dir,
      fetchImpl: fakeFetch,
      forceRefresh: true,
    });
    assert.deepEqual(
      snapshot.openaiMcpItems.map((i) => i.name).sort(),
      ["atlassian-rovo", "miro-official"],
      "proprietary entries without open MCP and relative local-script entries must be skipped"
    );

    const catalog = await aggregateMarketplaceCatalog({
      configDir: dir,
      sources,
      installedPlugins: [],
      installedMcpServers: [],
      fetchImpl: fakeFetch,
      forceRefresh: true,
    });

    // 1. Proprietary non-open entries never get forced into the catalog
    assert.equal(
      catalog.items.some(
        (i) =>
          i.name === "closed-outlook" || i.name === "closed-claude-skill" || i.name === "local-only-script"
      ),
      false
    );

    // 2. Open official MCP discovered from OpenAI manifest is included cleanly as Veloom 插件库
    const miro = catalog.items.find((i) => i.displayName === "Miro");
    assert.ok(miro, "official open MCP from benchmark should be included");
    assert.equal(miro.sourceName, VELOOM_CATALOG_SOURCE_NAME);
    assert.equal(miro.installSpec.kind, "mcp_http");

    // 3. Deduplication: Atlassian (/v1/mcp + /v1/mcp/authv2) collapses to 1 card; Notion (curated remote + GitHub stdio) collapses to 1 card
    const atlassianCards = catalog.items.filter(
      (i) => i.installSpec.kind === "mcp_http" && i.installSpec.url.includes("mcp.atlassian.com")
    );
    assert.equal(atlassianCards.length, 1, "Atlassian endpoints must deduplicate into one card");

    const notionCards = catalog.items.filter((i) => i.id === "mcp:notion" || i.name.includes("notion"));
    assert.equal(
      notionCards.length,
      1,
      "Notion curated Remote MCP and official GitHub stdio server must deduplicate into one card"
    );
    assert.equal(
      notionCards[0]?.installSpec.kind,
      "mcp_http",
      "deduplicated Notion should prefer first-party Remote MCP"
    );

    // 4. Claude official partner alignment silently boosts GitLab above an equal-star unaligned tool
    const gitlab = catalog.items.find((i) => i.name === "io.github.gitlabhq/gitlab-mcp");
    const unaligned = catalog.items.find((i) => i.name === "io.github.other/unaligned-tool");
    assert.ok(gitlab && unaligned);
    assert.ok(
      (gitlab.popularityScore ?? 0) > (unaligned.popularityScore ?? 0),
      "Claude-aligned official partner should silently outrank an equal-star unaligned tool"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
