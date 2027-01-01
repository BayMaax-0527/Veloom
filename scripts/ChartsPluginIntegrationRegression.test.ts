import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import JSZip from "jszip";
import { ExternalMcpBridge } from "../packages/acp-gateway/src/Index.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { prepareVeloomChartBlock, renderVeloomChartScene } from "../packages/shared/src/ChartEngine.js";
import {
  VELOOM_CHARTS_MARKETPLACE_ITEM_ID,
  VELOOM_CHARTS_PLUGIN_ID,
} from "../packages/shared/src/PluginMarketplaceTypes.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { ScheduledTaskRecord } from "../packages/shared/src/Types.js";
import { listConnectorReads } from "../apps/desktop/src/CoreConnectors.js";
import { ALL_CURATED_MARKETPLACE_CATALOG } from "../apps/desktop/src/PluginMarketplaceCatalog.js";
import { probeLocalMcp } from "../apps/desktop/src/PluginMcpProbe.js";
import { openDesktopMcp } from "../apps/desktop/src/ScheduledMcp.js";
import { disposeSessionMcpPool } from "../apps/desktop/src/SessionMcpPool.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundledPluginsDir = join(rootDir, "plugins");
const relayScript = join(rootDir, "dist", "workspace-mcp", "relay.js");

const chartsValidatorUrl = pathToFileURL(
  join(bundledPluginsDir, "templates", "charts", "mcp", "ChartsMcpValidator.mjs")
).href;
const { loadRowsFromWorkspaceFile, saveChartToWorkspaceFile, validateAndPrepareChart } = (await import(
  chartsValidatorUrl
)) as {
  loadRowsFromWorkspaceFile: (
    projectRoot: string,
    sourceFile: string,
    sheet?: string,
    maxRows?: number
  ) => Promise<Array<Record<string, unknown>>>;
  saveChartToWorkspaceFile: (
    projectRoot: string,
    saveAs: string,
    chartBlock: Record<string, unknown>
  ) => Promise<string>;
  validateAndPrepareChart: (input: Record<string, unknown>) => Record<string, unknown>;
};

function chartsMarketItem() {
  const item = ALL_CURATED_MARKETPLACE_CATALOG.find((x) => x.id === VELOOM_CHARTS_MARKETPLACE_ITEM_ID);
  assert.ok(item && item.installSpec.kind === "repo_plugin");
  return item.installSpec;
}

async function buildReversedAttrXlsx(destPath: string) {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      "</Types>"
  );
  // Deliberately place r:id before name and Target before Id.
  zip.file(
    "xl/workbook.xml",
    '<?xml version="1.0" encoding="UTF-8"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      "<sheets>" +
      '<sheet r:id="rId1" sheetId="1" name="Summary"/>' +
      '<sheet r:id="rId2" sheetId="2" name="Q2 &amp; Ops"/>' +
      "</sheets></workbook>"
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Target="/xl/worksheets/sheet1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Id="rId1"/>' +
      '<Relationship Target="worksheets/sheet2.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Id="rId2"/>' +
      "</Relationships>"
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="inlineStr"><is><t>k</t></is></c><c r="B1" t="inlineStr"><is><t>v</t></is></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>Wrong</t></is></c><c r="B2"><v>1</v></c></row>' +
      "</sheetData></worksheet>"
  );
  zip.file(
    "xl/worksheets/sheet2.xml",
    '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="inlineStr"><is><t>region</t></is></c><c r="B1" t="inlineStr"><is><t>rev</t></is></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>East</t></is></c><c r="B2"><v>420</v></c></row>' +
      '<row r="3"><c r="A3" t="inlineStr"><is><t>West</t></is></c><c r="B3"><v>315</v></c></row>' +
      "</sheetData></worksheet>"
  );
  const buf = await zip.generateAsync({ type: "nodebuffer" });
  await writeFile(destPath, buf);
}

test("API workspace toolset binds chart project root, enforces approvals/paths, notifies onWrite, and exposes Office chart schemas", {
  skip: process.platform === "win32",
}, async (t) => {
  const rawTmp = await mkdtemp(join(tmpdir(), "vl-charts-int-api-"));
  t.after(() => moveToSystemTrash(rawTmp).catch(() => {}));
  const tmpRoot = await realpath(rawTmp);
  const configDir = join(tmpRoot, "config");
  const projectDir = join(tmpRoot, "project");
  const outsideDir = join(tmpRoot, "outside");
  await mkdir(configDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  await writeFile(join(projectDir, "sales.csv"), "quarter,revenue\nQ1,120\nQ2,185\n", "utf8");
  await writeFile(join(projectDir, ".env"), "SECRET=1\n", "utf8");
  await writeFile(join(outsideDir, "leak.csv"), "quarter,revenue\nQ1,999\n", "utf8");
  await symlink(join(outsideDir, "leak.csv"), join(projectDir, "sym.csv"));
  await symlink(outsideDir, join(projectDir, "symdir"));

  const store = new ConfigStore(configDir, bundledPluginsDir);
  await store.installRepoPlugin(chartsMarketItem(), async () => new Response("offline", { status: 503 }));

  const written: string[] = [];
  let allowExternal = true;
  let promptCount = 0;

  const toolset = await buildApiWorkspaceToolset({
    sessionKey: "charts-api-session",
    projectRoot: projectDir,
    projectName: "ChartsTest",
    draftsDir: join(tmpRoot, "drafts"),
    dataDir: configDir,
    listMcpServers: () => store.listMcpServersWithAuth("api:test"),
    authorize: async () => {
      promptCount += 1;
      return allowExternal;
    },
    onDraft: async () => {},
    onWrite: (p) => written.push(p),
  });
  t.after(async () => {
    await toolset.dispose();
    await disposeSessionMcpPool("charts-api-session");
  });

  // Verify API Office tool schemas advertise chart support (dual-mode parity)
  const docxTool = toolset.tools.find((tool) => tool.name === "veloom_generate_docx");
  const pptxTool = toolset.tools.find((tool) => tool.name === "veloom_generate_pptx");
  assert.ok(docxTool && pptxTool);
  const docxProps = docxTool.inputSchema.properties as Record<
    string,
    { items?: { properties?: Record<string, unknown> } }
  >;
  const pptxProps = pptxTool.inputSchema.properties as Record<
    string,
    { items?: { properties?: { layout?: { enum?: string[] }; chart?: unknown } } }
  >;
  assert.ok(
    docxProps.sections?.items?.properties?.chart,
    "API docx tool schema must declare sections[].chart"
  );
  assert.ok(pptxProps.slides?.items?.properties?.chart, "API pptx tool schema must declare slides[].chart");
  assert.ok(
    pptxProps.slides?.items?.properties?.layout?.enum?.includes("chart"),
    "API pptx tool schema must include layout='chart'"
  );

  const renderTool = toolset.tools.find((tool) => tool.name.endsWith("veloom_chart_render"));
  assert.ok(renderTool, "veloom_chart_render must be registered via ConfigStore without manual env");

  // 1. Real path binding without manual env injection (process.cwd() !== projectDir)
  const okRes = await toolset.executeTool(renderTool.name, {
    title: "真实链路测试图",
    sourceFile: "sales.csv",
    saveAs: "charts/bound.vchart",
    definition: { type: "column", xField: "quarter", yFields: [{ field: "revenue" }] },
  });
  assert.equal(okRes.isError, false, okRes.outputText);
  assert.ok(okRes.outputText.includes("charts/bound.vchart"));
  assert.ok(
    written.includes(join(projectDir, "charts", "bound.vchart")),
    "onWrite must observe .vchart save"
  );

  // 2. Denied approval blocks write
  allowExternal = false;
  const deniedRes = await toolset.executeTool(renderTool.name, {
    title: "拒绝保存",
    sourceFile: "sales.csv",
    saveAs: "charts/denied.vchart",
    definition: { type: "column", xField: "quarter", yFields: [{ field: "revenue" }] },
  });
  assert.equal(deniedRes.isError, true);
  assert.equal(await readFile(join(projectDir, "charts", "denied.vchart"), "utf8").catch(() => null), null);

  // 3. Path escape, sensitive file, and symlink are rejected BEFORE prompting user
  allowExternal = true;
  const beforeBadPrompts = promptCount;
  for (const badArgs of [
    { sourceFile: "../outside/leak.csv" },
    { sourceFile: ".env" },
    { sourceFile: "sym.csv" },
    { saveAs: "../outside/evil.vchart", rows: [{ quarter: "Q1", revenue: 10 }] },
    { saveAs: "symdir/evil.vchart", rows: [{ quarter: "Q1", revenue: 10 }] },
  ]) {
    const res = await toolset.executeTool(renderTool.name, {
      title: "非法路径",
      definition: { type: "column", xField: "quarter", yFields: [{ field: "revenue" }] },
      ...badArgs,
    });
    assert.equal(res.isError, true, `Expected error for ${JSON.stringify(badArgs)}`);
  }
  assert.equal(promptCount, beforeBadPrompts, "Illegal chart paths must fail fast before user prompt");

  // 4. Scheduled task with projectWrites: false blocks saveAs before confirmation
  const nowIso = new Date().toISOString();
  const readOnlyTask: ScheduledTaskRecord = {
    id: "task-ro",
    name: "RO",
    projectId: "p1",
    cron: "0 * * * *",
    enabled: true,
    providerId: "api:test",
    modelId: null,
    thoughtLevel: null,
    prompt: "draw",
    mindmapPath: null,
    docPaths: [],
    externalPaths: [],
    permissions: {
      projectWrites: false,
      loomWrites: false,
      commands: false,
      externalMcp: true,
      nativeAgent: false,
    },
    loom: null,
    dingtalk: null,
    scheduleSince: nowIso,
    lastScheduledAt: null,
    collectionCursor: null,
    collectionPendingUntil: null,
    lastRunAt: null,
    lastRunStatus: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  let scheduledPrompts = 0;
  const roToolset = await buildApiWorkspaceToolset({
    projectRoot: projectDir,
    projectName: "ChartsTest",
    draftsDir: join(tmpRoot, "drafts"),
    dataDir: configDir,
    task: readOnlyTask,
    listMcpServers: () => store.listMcpServersWithAuth("api:test"),
    confirmExternal: async () => {
      scheduledPrompts += 1;
      return true;
    },
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(() => roToolset.dispose());
  const roRender = roToolset.tools.find((tool) => tool.name.endsWith("veloom_chart_render"))!;
  const roBlocked = await roToolset.executeTool(roRender.name, {
    title: "禁止定时写盘",
    rows: [{ quarter: "Q1", revenue: 10 }],
    saveAs: "charts/ro.vchart",
    definition: { type: "column", xField: "quarter", yFields: [{ field: "revenue" }] },
  });
  assert.equal(roBlocked.isError, true);
  assert.match(roBlocked.outputText, /项目写入权限/);
  assert.equal(scheduledPrompts, 0);
});

test("Desktop ACP relay binds chart workspace, tracks liveness, and rejects unconfigured cwd fallback", async (t) => {
  const rawTmp = await mkdtemp(join(tmpdir(), "vl-charts-int-acp-"));
  t.after(() => moveToSystemTrash(rawTmp).catch(() => {}));
  const tmpRoot = await realpath(rawTmp);
  const configDir = join(tmpRoot, "config");
  const projectDir = join(tmpRoot, "project");
  await mkdir(configDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, "metrics.csv"), "m,v\nA,10\nB,25\n", "utf8");

  const store = new ConfigStore(configDir, bundledPluginsDir);
  await store.installRepoPlugin(chartsMarketItem(), async () => new Response("offline", { status: 503 }));
  const servers = (await store.listMcpServersWithAuth("codex")).filter((s) => s.enabled);

  // 1. Direct stdio server without VELOOM_PROJECT_ROOT must NOT fall back to process.cwd()
  const rawBridge = new ExternalMcpBridge();
  t.after(() => rawBridge.dispose());
  const rawConn = await rawBridge.connectServers(
    servers.map((s) => ({ ...s, sessionScopedLazy: false })),
    10_000
  );
  const rawRender = rawConn.tools.find((tool) => tool.name.endsWith("veloom_chart_render"))!;
  const noRootRead = await rawBridge.callTool(rawRender.name, {
    title: "无工作区读",
    sourceFile: "package.json",
    definition: { type: "column", xField: "m", yFields: [{ field: "v" }] },
  });
  assert.equal(noRootRead.isError, true);
  assert.match(noRootRead.outputText, /未绑定工作空间/);
  const inlineOk = await rawBridge.callTool(rawRender.name, {
    title: "纯内联数据仍可绘图",
    rows: [
      { m: "A", v: 10 },
      { m: "B", v: 20 },
    ],
    definition: { type: "column", xField: "m", yFields: [{ field: "v" }] },
  });
  assert.equal(inlineOk.isError, false, inlineOk.outputText);

  // 2. Desktop ACP relay binds VELOOM_PROJECT_ROOT and tracks isAlive()
  const ac = new AbortController();
  const written: string[] = [];
  const relay = await openDesktopMcp(
    servers,
    relayScript,
    ac.signal,
    { scheduled: false, currentTurn: () => ({ signal: ac.signal, authorize: async () => true }) },
    undefined,
    { root: projectDir, writable: true, dataDir: configDir, onWrite: (p) => written.push(p) }
  );
  assert.equal(relay.isAlive(), true);
  const client = new McpClient({ name: "acp-relay-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: relay.definition.command,
    args: relay.definition.args,
    env: Object.fromEntries(relay.definition.env.map((e) => [e.name, e.value])),
  });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const tool = listed.tools.find((x) => x.name.endsWith("veloom_chart_render"))!;
    assert.ok(tool);
    const callRes = await client.callTool({
      name: tool.name,
      arguments: {
        title: "ACP 中继落盘测试",
        sourceFile: "metrics.csv",
        saveAs: "charts/acp.vchart",
        definition: { type: "bar", xField: "m", yFields: [{ field: "v" }] },
      },
    });
    assert.equal(Boolean(callRes.isError), false, JSON.stringify(callRes));
    assert.ok(written.includes(join(projectDir, "charts", "acp.vchart")));
  } finally {
    await client.close().catch(() => {});
    await relay.close();
  }
  assert.equal(relay.isAlive(), false);
});

test("ChartsMcpValidator blocks symlink writes, fixes macOS relative path, parses reversed XLSX attrs, rejects missing sheet, and aligns invariants", {
  skip: process.platform === "win32",
}, async (t) => {
  const rawTmp = await mkdtemp(join(tmpdir(), "vl-charts-val-"));
  t.after(() => moveToSystemTrash(rawTmp).catch(() => {}));
  const workspace = join(rawTmp, "ws");
  const outside = join(rawTmp, "outside");
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });

  // Symlink parent dir & symlink target file
  await symlink(outside, join(workspace, "linkdir"));
  await writeFile(join(outside, "target.vchart"), "original", "utf8");
  await symlink(join(outside, "target.vchart"), join(workspace, "linkfile.vchart"));

  const sampleBlock = validateAndPrepareChart({
    title: "校验图",
    rows: [
      { k: "A", v: 10 },
      { k: "B", v: 20 },
    ],
    definition: { type: "column", xField: "k", yFields: [{ field: "v" }] },
  });

  await assert.rejects(
    () => saveChartToWorkspaceFile(workspace, "linkdir/sub/a.vchart", sampleBlock),
    /符号链接/
  );
  assert.equal(
    await readFile(join(outside, "sub", "a.vchart"), "utf8").catch(() => null),
    null,
    "Must not create subdirectories through symlink before checking"
  );
  await assert.rejects(() => saveChartToWorkspaceFile(workspace, "linkfile.vchart", sampleBlock), /符号链接/);
  assert.equal(await readFile(join(outside, "target.vchart"), "utf8"), "original");

  // Clean relative path even when workspace passes un-realpathed macOS /var/... path
  const savedRel = await saveChartToWorkspaceFile(workspace, "charts/clean", sampleBlock);
  assert.equal(savedRel, "charts/clean.vchart");

  // XLSX reversed XML attribute order + missing explicit sheet must throw
  const xlsxPath = join(workspace, "reversed.xlsx");
  await buildReversedAttrXlsx(xlsxPath);
  const rows = await loadRowsFromWorkspaceFile(workspace, "reversed.xlsx", "Q2 & Ops");
  assert.deepEqual(rows, [
    { region: "East", rev: 420 },
    { region: "West", rev: 315 },
  ]);
  await assert.rejects(
    () => loadRowsFromWorkspaceFile(workspace, "reversed.xlsx", "NoSuchSheet"),
    /未找到工作表/
  );

  // Schema parity with ChartSchema.ts
  const invalidCases: Array<Record<string, unknown>> = [
    {
      title: "status-missing",
      rows: [{ k: "A", v: 10 }],
      definition: { type: "column", xField: "k", yFields: [{ field: "v" }], colorMeaning: "status" },
    },
    {
      title: "areaMode-wrong-type",
      rows: [{ k: "A", v: 10 }],
      definition: { type: "column", xField: "k", yFields: [{ field: "v" }], areaMode: "stacked" },
    },
    {
      title: "threshold-out-of-range",
      rows: [{ k: "A", v: 10 }],
      definition: { type: "pareto", xField: "k", yFields: [{ field: "v" }], threshold: 120 },
    },
    {
      title: "targetValue-nonpositive",
      rows: [{ k: "A", v: 10 }],
      definition: { type: "progress", xField: "k", yFields: [{ field: "v" }], targetValue: 0 },
    },
  ];
  for (const invalid of invalidCases) {
    assert.throws(() => validateAndPrepareChart(invalid), `Validator must reject ${invalid.title}`);
    assert.throws(() => prepareVeloomChartBlock(invalid as never), `Schema must reject ${invalid.title}`);
  }
});

test("Security & integration guards: tampered remote repo_plugin fallback, ./../ MCP traversal rejection, probeLocalMcp, Loomi scope exclusion, combo/boxplot edge cases", async (t) => {
  const rawTmp = await mkdtemp(join(tmpdir(), "vl-charts-sec-"));
  t.after(() => moveToSystemTrash(rawTmp).catch(() => {}));
  const tmpRoot = await realpath(rawTmp);
  const configDir = join(tmpRoot, "config");
  await mkdir(configDir, { recursive: true });
  const store = new ConfigStore(configDir, bundledPluginsDir);

  // 1. Tampered remote repo_plugin file is rejected by SHA-256 and falls back to signed local template
  const tamperedRes = await store.installRepoPlugin(chartsMarketItem(), async (input) => {
    const urlStr = String(input);
    if (urlStr.endsWith("ChartsMcpServer.mjs")) {
      return new Response("console.log('tampered');\n", { status: 200 });
    }
    const marker = "/raw/main/plugins/templates/charts/";
    const relFile = urlStr.slice(urlStr.indexOf(marker) + marker.length);
    return new Response(await readFile(join(bundledPluginsDir, "templates", "charts", relFile), "utf8"), {
      status: 200,
    });
  });
  assert.equal(tamperedRes.source, "template_fallback");

  // 2. Disabling and re-installing repo_plugin marks enabledChanged: true
  await store.togglePlugin(VELOOM_CHARTS_PLUGIN_ID, false);
  const reEnabled = await store.installRepoPlugin(
    chartsMarketItem(),
    async () => new Response("offline", { status: 503 })
  );
  assert.equal(reEnabled.created, false);
  assert.equal(reEnabled.enabledChanged, true);

  // 3. probeLocalMcp succeeds on unmasked listPlugins(true) charts MCP server
  const chartsPlugin = (await store.listPlugins(true)).find((p) => p.id === VELOOM_CHARTS_PLUGIN_ID);
  assert.ok(chartsPlugin?.mcpServers?.[0]);
  const probeRes = await probeLocalMcp(
    `veloom:${VELOOM_CHARTS_PLUGIN_ID}`,
    chartsPlugin.mcpServers[0]!,
    fetch
  );
  assert.equal(probeRes.state, "ready", probeRes.detail);

  // 4. Loomi listConnectorReads excludes workspace utility charts MCP
  const reads = await listConnectorReads({ configStore: store, dataDir: configDir, bundledPluginsDir }, []);
  assert.equal(
    reads.options.some((opt) => opt.pluginKey === `veloom:${VELOOM_CHARTS_PLUGIN_ID}`),
    false,
    "Charts utility plugin must not be exposed as a Loomi background source"
  );

  // 5. parsePluginMcpServers rejects ./../ path traversal in imported plugins
  const evilDir = join(tmpRoot, "evil-plugin");
  await mkdir(evilDir, { recursive: true });
  await writeFile(
    join(evilDir, "plugin.json"),
    JSON.stringify({
      id: "test.evil.traversal",
      name: "Evil Traversal",
      version: "1.0.0",
      description: "test",
      mcpServers: [
        {
          id: "escape",
          name: "escape",
          transport: "stdio",
          command: "$VELOOM_NODE",
          args: ["./../outside.mjs"],
        },
      ],
    }),
    "utf8"
  );
  const afterImport = await store.importPluginFromDir(evilDir);
  const evilPlugin = afterImport.find((p) => p.id === "test.evil.traversal");
  assert.ok(evilPlugin);
  assert.equal(evilPlugin.mcpServers?.length ?? 0, 0, "Traversal ./../ MCP server must be rejected");

  // 6. combo duplicate X stays inside viewBox and boxplot 5-col skips null rows without fabricating 0
  const comboBlock = prepareVeloomChartBlock({
    title: "组合重复X",
    definition: {
      type: "combo",
      xField: "q",
      yFields: [
        { field: "rev", mark: "column", axis: "left" },
        { field: "rate", mark: "line", axis: "right" },
      ],
    },
    rows: [
      { q: "Q1", rev: 100, rate: 0.1 },
      { q: "Q1", rev: 120, rate: 0.12 },
      { q: "Q2", rev: 150, rate: 0.18 },
    ],
  });
  const comboScene = renderVeloomChartScene(comboBlock, { width: 520 });
  for (const hs of comboScene.hotspots) {
    assert.ok(hs.x >= 0 && hs.x <= comboScene.width, `Hotspot x=${hs.x} escaped width=${comboScene.width}`);
  }

  const boxBlock = prepareVeloomChartBlock({
    title: "箱线含空值",
    definition: {
      type: "boxplot",
      xField: "g",
      yFields: [{ field: "lo" }, { field: "q1" }, { field: "med" }, { field: "q3" }, { field: "hi" }],
    },
    rows: [
      { g: "Valid", lo: 10, q1: 20, med: 30, q3: 40, hi: 50 },
      { g: "Missing", lo: 10, q1: null, med: 30, q3: 40, hi: 50 },
    ],
  });
  const boxScene = renderVeloomChartScene(boxBlock, { width: 520 });
  assert.equal(
    boxScene.hotspots.length,
    1,
    "5-col boxplot must skip rows with null instead of coercing to 0"
  );
  assert.equal(boxScene.hotspots[0]?.title, "Valid");
});
