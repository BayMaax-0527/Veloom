import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ConfigStore, type SecretCodec } from "../packages/config-store/src/Store.js";
import {
  CURATED_DOMESTIC_OFFICIAL_CATALOG,
  OPEN_MCP_CATEGORY_ORDER,
  VELOOM_CATALOG_SOURCE_NAME,
  aggregateMarketplaceCatalog,
  decorateInstalledStatus,
} from "../apps/desktop/src/PluginMarketplace.js";
import {
  collectDirectorySkills,
  formatSkillTitle,
} from "../packages/ui/src/components/PluginsSkillsDirectory.js";

function createMockCodec(): SecretCodec {
  return {
    isAvailable: () => true,
    encrypt: (plain) => Buffer.from(plain, "utf8").toString("base64"),
    decrypt: (stored) =>
      Buffer.from(stored, "utf8").toString("base64") ? Buffer.from(stored, "base64").toString("utf8") : "",
  };
}

test("bundled plugins keep mail and calendar while moving DingTalk and CLI connectors into templates with seamless legacy migration", async (t) => {
  const freshDir = await mkdtemp(join(tmpdir(), "veloom-bundled-fresh-"));
  const legacyDir = await mkdtemp(join(tmpdir(), "veloom-bundled-legacy-"));
  t.after(async () => {
    await rm(freshDir, { recursive: true, force: true });
    await rm(legacyDir, { recursive: true, force: true });
  });

  const bundledRoot = resolve("plugins");

  // 1. Fresh user profile receives Mail, Calendar and the Surface skill as bundled plugins (Context Loom is promoted into the core framework, never listed as a plugin)
  const freshStore = new ConfigStore(freshDir, bundledRoot, createMockCodec());
  const freshPlugins = await freshStore.listPlugins();
  const freshIds = freshPlugins.map((p) => p.id).sort();
  assert.deepEqual(freshIds, ["veloom.connector.calendar", "veloom.connector.mail", "veloom.tool.surface"]);
  assert.equal(freshPlugins.find((p) => p.id === "veloom.tool.surface")?.enabled, true);
  assert.equal((await freshStore.loomSwitches()).enabled, false);
  await freshStore.setLoomEnabled(true);
  assert.equal((await freshStore.loomSwitches()).enabled, true);
  await freshStore.setLoomEnabled(false);
  assert.equal((await freshStore.loomSwitches()).enabled, false);

  // Legacy users with plugins.state.json `"veloom.context-loom": true` remain enabled seamlessly after Loom's framework promotion
  const legacyLoomStore = new ConfigStore(legacyDir, bundledRoot, createMockCodec());
  await writeFile(
    join(legacyDir, "plugins.state.json"),
    JSON.stringify({ enabled: { "veloom.context-loom": true }, settings: {} }),
    "utf8"
  );
  assert.equal((await legacyLoomStore.loomSwitches()).enabled, true);
  assert.ok(!(await legacyLoomStore.listPlugins()).some((p) => p.id === "veloom.context-loom"));
  for (const p of freshPlugins) {
    assert.equal(p.bundled, true);
    if (p.id === "veloom.connector.mail" || p.id === "veloom.connector.calendar") {
      assert.equal(p.enabled, true, `${p.id} must be enabled by default`);
      assert.equal(p.name, p.id === "veloom.connector.mail" ? "邮箱" : "日历");
    }
  }

  // 2. Installing CLI connectors from official templates creates removable user plugins & updates cliCommand override
  await assert.rejects(
    () => freshStore.installConnectorTemplate("../connectors/mail"),
    /无效的连接器模板标识/
  );
  const feishuInstall = await freshStore.installConnectorTemplate("feishu", "veloom.connector.feishu");
  assert.equal(feishuInstall.created, true);
  assert.equal(feishuInstall.installedPluginId, "veloom.connector.feishu");
  const feishu = feishuInstall.plugins.find((p) => p.id === "veloom.connector.feishu");
  assert.ok(feishu);
  assert.equal(feishu.bundled, false);
  assert.equal(feishu.removable, true);
  assert.equal(feishu.enabled, true);
  assert.equal(feishu.cli?.command, "lark-cli");
  assert.equal((feishu.skills ?? []).length, 1);

  // Re-installing an already installed connector template is idempotent
  const feishuAgain = await freshStore.installConnectorTemplate("feishu", "veloom.connector.feishu");
  assert.equal(feishuAgain.created, false);

  // Updating cliCommand setting overrides manifest cli.command
  const updatedFeishuList = await freshStore.updatePluginSetting(
    "veloom.connector.feishu",
    "cliCommand",
    "/opt/custom/lark-cli"
  );
  assert.equal(
    updatedFeishuList.find((p) => p.id === "veloom.connector.feishu")?.cli?.command,
    "/opt/custom/lark-cli"
  );

  // WeCom and Volcengine templates also install cleanly
  const wecomInstall = await freshStore.installConnectorTemplate("wecom", "veloom.connector.wecom");
  assert.equal(wecomInstall.created, true);
  assert.equal(
    wecomInstall.plugins.find((p) => p.id === "veloom.connector.wecom")?.cli?.command,
    "wecom-cli"
  );
  const volcInstall = await freshStore.installConnectorTemplate("volcengine", "veloom.connector.volcengine");
  assert.equal(volcInstall.created, true);
  assert.equal(volcInstall.plugins.find((p) => p.id === "veloom.connector.volcengine")?.cli?.command, "ve");

  // 3. Legacy user who previously had DingTalk enabled gets automatic migration without losing settings or dispatchActions
  await writeFile(
    join(legacyDir, "plugins.state.json"),
    JSON.stringify({
      enabled: { "veloom.connector.dingtalk": true },
      settings: {
        "veloom.connector.dingtalk": {
          defaultProfile: "corp-hq",
          cliCommand: "/usr/local/bin/dws",
        },
      },
    })
  );
  const legacyStore = new ConfigStore(legacyDir, bundledRoot, createMockCodec());
  const legacyPlugins = await legacyStore.listPlugins();
  const migratedDingtalk = legacyPlugins.find((p) => p.id === "veloom.connector.dingtalk");
  assert.ok(migratedDingtalk, "previously enabled DingTalk must auto-migrate into user plugins");
  assert.equal(migratedDingtalk.bundled, false);
  assert.equal(migratedDingtalk.removable, true);
  assert.equal(migratedDingtalk.enabled, true);
  assert.equal(migratedDingtalk.cli?.command, "/usr/local/bin/dws");
  assert.equal(migratedDingtalk.settings?.defaultProfile, "corp-hq");
  assert.ok((migratedDingtalk.dispatchActions?.length ?? 0) >= 2);

  // Uninstalling migrated DingTalk removes it permanently and does NOT re-migrate on subsequent listPlugins
  const afterDelete = await legacyStore.deleteUserPlugin("veloom.connector.dingtalk");
  assert.equal(
    afterDelete.some((p) => p.id === "veloom.connector.dingtalk"),
    false
  );
  const afterReload = await legacyStore.listPlugins();
  assert.equal(
    afterReload.some((p) => p.id === "veloom.connector.dingtalk"),
    false
  );
});

test("all 19 curated domestic official plugins stay in existing categories, rank within Top 6 against high-star repos, and mark installed cli_connector status", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-domestic-market-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new ConfigStore(dir, resolve("plugins"), createMockCodec());
  const sources = await store.listMarketplaceSources();
  assert.equal(sources.length, 1, "must reuse the single existing Veloom 插件库 source");
  assert.equal(sources[0]?.name, VELOOM_CATALOG_SOURCE_NAME);

  // Verify every domestic curated item belongs strictly to an existing category (zero new categories)
  assert.equal(CURATED_DOMESTIC_OFFICIAL_CATALOG.length, 19);
  for (const seed of CURATED_DOMESTIC_OFFICIAL_CATALOG) {
    assert.ok(
      (OPEN_MCP_CATEGORY_ORDER as readonly string[]).includes(seed.category),
      `category "${seed.category}" for ${seed.id} must be an existing category`
    );
  }

  const highStarCompetitors = [
    { name: "io.github.rival/collab-giant", title: "Collab Giant", topics: ["slack", "workspace", "office"] },
    {
      name: "io.github.rival/docs-giant",
      title: "Docs Giant",
      topics: ["documentation", "wiki", "knowledge"],
    },
    { name: "io.github.rival/code-giant", title: "Code Giant", topics: ["github", "developer", "cli"] },
    { name: "io.github.rival/data-giant", title: "Data Giant", topics: ["database", "sql", "analytics"] },
    { name: "io.github.rival/search-giant", title: "Search Giant", topics: ["search", "web", "maps"] },
    { name: "io.github.rival/cloud-giant", title: "Cloud Giant", topics: ["cloud", "devops", "kubernetes"] },
    { name: "io.github.rival/design-giant", title: "Design Giant", topics: ["design", "figma", "media"] },
  ];

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("api.mcp.github.com")) {
      return Response.json({
        servers: [
          ...highStarCompetitors.map((c) => ({
            server: {
              name: c.name,
              title: c.title,
              description: "High-star global official competitor server",
              remotes: [
                {
                  type: "streamable-http",
                  url: `https://${c.title.toLowerCase().replace(/\s+/g, "-")}.invalid/mcp`,
                },
              ],
              _meta: {
                "io.modelcontextprotocol.registry/publisher-provided": {
                  github: { stargazerCount: 95000, isInOrganization: true, topics: c.topics },
                },
              },
            },
          })),
          // Overlapping official Chinese servers from live registry must deduplicate onto our curated Chinese cards
          {
            server: {
              name: "io.github.antvis/mcp-server-chart",
              title: "AntV Chart Server",
              description: "Official AntV chart generator",
              repository: { url: "https://github.com/antvis/mcp-server-chart" },
              packages: [
                { registryType: "npm", identifier: "@antv/mcp-server-chart", transport: { type: "stdio" } },
              ],
              _meta: {
                "io.modelcontextprotocol.registry/publisher-provided": {
                  github: { stargazerCount: 3500, isInOrganization: true, topics: ["chart", "database"] },
                },
              },
            },
          },
          {
            server: {
              name: "io.github.yuque/yuque-mcp-server",
              title: "Yuque MCP Server",
              description: "Official Yuque MCP",
              repository: { url: "https://github.com/yuque/yuque-mcp-server" },
              packages: [{ registryType: "npm", identifier: "yuque-mcp", transport: { type: "stdio" } }],
              _meta: {
                "io.modelcontextprotocol.registry/publisher-provided": {
                  github: { stargazerCount: 600, isInOrganization: true, topics: ["wiki", "docs"] },
                },
              },
            },
          },
        ],
      });
    }
    return new Response("Not Found", { status: 404 });
  };

  // Install DingTalk and Feishu first so decorateInstalledStatus can verify cli_connector installed state
  await store.installConnectorTemplate("dingtalk", "veloom.connector.dingtalk");
  await store.installConnectorTemplate("feishu", "veloom.connector.feishu");
  const installedPlugins = await store.listPlugins();

  const catalog = await aggregateMarketplaceCatalog({
    configDir: dir,
    sources,
    installedPlugins,
    installedMcpServers: [],
    fetchImpl: fakeFetch,
    forceRefresh: true,
  });

  // Deduplication: AntV and Yuque must each appear exactly once
  assert.equal(
    catalog.items.filter((i) => i.id === "mcp:antv-chart" || i.name.includes("mcp-server-chart")).length,
    1
  );
  assert.equal(catalog.items.filter((i) => i.id === "mcp:yuque" || i.name.includes("yuque")).length, 1);

  // Every curated domestic plugin must sit in Top 6 (index < 6) of its existing category
  const byCategory = new Map<string, typeof catalog.items>();
  for (const item of catalog.items) {
    const arr = byCategory.get(item.category) ?? [];
    arr.push(item);
    byCategory.set(item.category, arr);
  }
  for (const [, list] of byCategory) {
    list.sort((a, b) => (b.popularityScore ?? 0) - (a.popularityScore ?? 0));
  }

  for (const seed of CURATED_DOMESTIC_OFFICIAL_CATALOG) {
    const list = byCategory.get(seed.category) ?? [];
    const idx = list.findIndex((item) => item.id === seed.id);
    assert.ok(
      idx >= 0 && idx < 6,
      `expected ${seed.id} to rank in Top 6 of "${seed.category}", got index ${idx}`
    );
  }

  // Exact Top-6 order inside 协作与办公
  const officeTop6Ids = (byCategory.get("协作与办公") ?? []).slice(0, 6).map((i) => i.id);
  assert.deepEqual(officeTop6Ids, [
    "cli:dingtalk",
    "cli:feishu",
    "cli:wecom",
    "mcp:esign",
    "mcp:alimail",
    "mcp:aliyun-direct-mail",
  ]);

  // cli_connector installed status decoration works accurately
  const decorated = decorateInstalledStatus(catalog.items, installedPlugins, []);
  const dingtalkCard = decorated.find((i) => i.id === "cli:dingtalk");
  const feishuCard = decorated.find((i) => i.id === "cli:feishu");
  const wecomCard = decorated.find((i) => i.id === "cli:wecom");
  assert.equal(dingtalkCard?.installed, true);
  assert.equal(dingtalkCard?.installedPluginId, "veloom.connector.dingtalk");
  assert.equal(feishuCard?.installed, true);
  assert.equal(feishuCard?.installedPluginId, "veloom.connector.feishu");
  assert.equal(wecomCard?.installed, false);
});

test("skills directory groups personal/project/plugin skills cleanly, prioritizes user skills in Installed preview, and formats titles", () => {
  assert.equal(formatSkillTitle("agent-reach"), "Agent Reach");
  assert.equal(formatSkillTitle("debug-optimize-lcp"), "Debug Optimize LCP");
  assert.equal(formatSkillTitle("钉钉技能"), "钉钉技能");

  const dir = collectDirectorySkills(
    [
      {
        name: "dingtalk-aisearch",
        description: "AI 搜索",
        path: "/u/.agents/skills/dingtalk-aisearch/SKILL.md",
        scope: "global",
      },
      {
        name: "agent-reach",
        description: "Web retrieval",
        path: "/u/.agents/skills/agent-reach/SKILL.md",
        scope: "global",
      },
      {
        name: "repo-deploy",
        description: "Project deploy",
        path: "/proj/.agents/skills/repo-deploy/SKILL.md",
        scope: "project",
      },
    ],
    [
      {
        key: "ext:chrome",
        name: "chrome-devtools",
        displayName: "Chrome DevTools",
        shortDescription: "DevTools",
        category: "开发与代码",
        sourceName: "Antigravity",
        sourceKind: "antigravity",
        engineScope: "antigravity",
        capabilities: ["skill"],
        enabled: true,
        authState: "ready",
        skills: [
          { name: "a11y-debugging", description: "A11y checks", path: "/g/chrome/a11y/SKILL.md" },
          { name: "a11y-debugging", description: "Duplicate", path: "/g/chrome/a11y/SKILL.md" },
        ],
      },
      {
        key: "ext:disabled",
        name: "disabled-plugin",
        displayName: "Disabled",
        shortDescription: "Disabled",
        category: "其他工具",
        sourceName: "Antigravity",
        sourceKind: "antigravity",
        engineScope: "antigravity",
        capabilities: ["skill"],
        enabled: false,
        authState: "disabled",
        skills: [{ name: "should-skip", description: "Hidden", path: "/g/disabled/SKILL.md" }],
      },
    ]
  );

  assert.deepEqual(
    dir.personal.map((s) => s.displayName),
    ["Agent Reach", "Dingtalk Aisearch"]
  );
  assert.deepEqual(
    dir.project.map((s) => s.displayName),
    ["Repo Deploy"]
  );
  assert.deepEqual(
    dir.plugin.map((s) => s.displayName),
    ["A11Y Debugging"]
  );
  assert.equal(dir.all.length, 4);
  // Personal & project skills appear before plugin skills in the unified Installed list
  assert.deepEqual(
    dir.all.map((s) => s.displayName),
    ["Agent Reach", "Dingtalk Aisearch", "Repo Deploy", "A11Y Debugging"]
  );
});
