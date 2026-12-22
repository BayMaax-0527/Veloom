import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { parseIcsEvents } from "../apps/desktop/src/CalendarSense.js";
import {
  installManagedConnectorCli,
  managedConnectorSearchDirs,
  withTerminalLoginCommand,
} from "../apps/desktop/src/ManagedConnectorCli.js";
import { registerMarketplaceMcp } from "../apps/desktop/src/MarketplaceActions.js";
import {
  discoverGeminiInstalledPlugins,
  isDiscoveredHostSkillPath,
} from "../apps/desktop/src/PluginMarketplaceCodex.js";
import { CURATED_DOMESTIC_OFFICIAL_CATALOG } from "../apps/desktop/src/PluginMarketplaceDomesticData.js";
import { marketplaceMcpMatches } from "../apps/desktop/src/PluginMarketplaceCommon.js";
import { testMcpConnection } from "../packages/acp-gateway/src/McpBridge.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import {
  BUILTIN_MAIL_PLUGIN_ID,
  eligibleMailSenders,
  resolvedMcpHttpMode,
  type MailAccountConfig,
  type MarketplaceCatalogResponse,
} from "../packages/shared/src/Types.js";
import { buildInstalledPluginEntries } from "../packages/ui/src/components/PluginPresentation.js";
import { collectDirectorySkills } from "../packages/ui/src/components/PluginsSkillsDirectory.js";

const execute = promisify(execFile);

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-connectors-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, store: new ConfigStore(join(dir, "config"), resolve("plugins")) };
}

test("mail senders require a currently enabled connector and a sender in the action domain", async (t) => {
  const { store } = await fixture(t);
  const sample = {
    id: "legacy",
    email: "work@audit.invalid",
    name: "Work",
    enabled: true,
    smtpHost: "unused.invalid",
    hasPassword: true,
  } as MailAccountConfig;
  const accounts = [sample, { ...sample, id: "personal", domainScope: "personal" as const }];
  const plugins = await store.listPlugins();
  assert.deepEqual(
    eligibleMailSenders(accounts, plugins, "work").map((a) => a.id),
    ["legacy"]
  );
  assert.deepEqual(
    eligibleMailSenders(accounts, plugins, "personal").map((a) => a.id),
    ["personal"]
  );
  const disabled = await store.togglePlugin(BUILTIN_MAIL_PLUGIN_ID, false);
  assert.deepEqual(eligibleMailSenders(accounts, disabled), []);
});

test("the managed installer retains each connector and returns executable login commands for an ordinary shell", {
  skip: process.platform === "win32",
}, async (t) => {
  const { dir, store } = await fixture(t);
  const dataDir = join(dir, "private profile's apps");
  const fakeNpm = join(dir, "npm");
  const log = join(dir, "commands");
  await writeFile(
    fakeNpm,
    [
      "#!/usr/bin/env node",
      "const fs = require('node:fs'), path = require('node:path');",
      "const args = process.argv.slice(2); const prefix = args[args.indexOf('--prefix')+1];",
      "const name = args.at(-1) === '@larksuite/cli' ? 'lark-cli' : 'wecom-cli';",
      "const bins = path.join(prefix, 'node_modules', '.bin'); fs.rmSync(bins, {force:true,recursive:true});",
      "fs.mkdirSync(bins,{recursive:true}); fs.writeFileSync(path.join(bins,name), " +
        JSON.stringify(
          "#!/usr/bin/env node\nrequire('node:fs').appendFileSync(process.env.CONNECTOR_TEST_LOG, JSON.stringify(process.argv.slice(2))+'\\n');\n"
        ) +
        ",{mode:0o755});",
    ].join("\n"),
    { mode: 0o755 }
  );
  await Promise.all(
    ["@larksuite/cli", "@larksuite/cli", "@wecom/cli"].map((pkg) =>
      installManagedConnectorCli(pkg, dataDir, fakeNpm, process.env)
    )
  );
  const manifest = (await store.installConnectorTemplate("feishu")).plugins.find(
    (p) => p.id === "veloom.connector.feishu"
  )!;
  const command = withTerminalLoginCommand(manifest, dataDir).cli!.loginCommand!;
  await execute("/bin/sh", ["-c", command], { env: { ...process.env, CONNECTOR_TEST_LOG: log } });
  assert.deepEqual(
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    [
      ["config", "init"],
      ["auth", "login"],
    ]
  );
  const dirs = managedConnectorSearchDirs(dataDir);
  for (const [index, name] of [
    [0, "lark-cli"],
    [1, "wecom-cli"],
  ] as const) {
    assert.ok(await readFile(join(dirs[index], "node_modules", ".bin", name)));
  }
});

test("each host plugin keeps its own same-name skill, and only its discovered files can be revealed", async (t) => {
  const { dir } = await fixture(t);
  const geminiA = join(dir, ".gemini", "extensions", "audit-a");
  const geminiB = join(dir, ".gemini", "extensions", "audit-b");
  const claudeDir = join(dir, ".claude", "plugins", "cache", "blocked");
  for (const root of [geminiA, geminiB, claudeDir]) {
    await mkdir(join(root, "skills", "review"), { recursive: true });
    await writeFile(
      join(root, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: local\n---\n" + root
    );
  }
  await writeFile(
    join(dir, ".claude", "plugins", "installed_plugins.json"),
    JSON.stringify({ plugins: { blocked: [{ installPath: claudeDir }] } })
  );
  await writeFile(join(geminiA, "gemini-extension.json"), JSON.stringify({ name: "audit-a" }));
  await writeFile(join(geminiB, "gemini-extension.json"), JSON.stringify({ name: "audit-b" }));
  const discoveredInstalled = await discoverGeminiInstalledPlugins(undefined, dir);
  const catalog = { items: [], discoveredInstalled } as unknown as MarketplaceCatalogResponse;
  const entries = buildInstalledPluginEntries({ plugins: [], mcpServers: [], catalog, authProbes: {} });
  const skills = collectDirectorySkills([], entries);
  assert.equal(skills.plugin.length, 2);
  assert.equal(skills.all.length, 2);
  for (const skill of skills.all) assert.equal(await isDiscoveredHostSkillPath(skill.path!, dir), true);
  assert.equal(await isDiscoveredHostSkillPath(join(geminiA, "unlisted.txt"), dir), false);
  assert.equal(await isDiscoveredHostSkillPath(join(claudeDir, "skills", "review", "SKILL.md"), dir), false);
});

test("embedded VTIMEZONE definitions supply both fixed and recurring offsets independently of host time", () => {
  const dates = ["20261208", "20260608"];
  const calendar = (parts: string[], date: string) =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Audit//EN",
      "BEGIN:VTIMEZONE",
      "TZID:Fixture/Office",
      ...parts,
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:sample",
      "DTSTAMP:20260101T000000Z",
      "SUMMARY:Meeting",
      "DTSTART;TZID=Fixture/Office:" + date + "T090000",
      "DTEND;TZID=Fixture/Office:" + date + "T100000",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
  const fixed = [
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    "TZOFFSETFROM:-0500",
    "TZOFFSETTO:-0500",
    "END:STANDARD",
  ];
  const seasonal = [
    "BEGIN:STANDARD",
    "DTSTART:19701101T020000",
    "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
    "TZOFFSETFROM:-0400",
    "TZOFFSETTO:-0500",
    "END:STANDARD",
    "BEGIN:DAYLIGHT",
    "DTSTART:19700308T020000",
    "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
    "TZOFFSETFROM:-0500",
    "TZOFFSETTO:-0400",
    "END:DAYLIGHT",
  ];
  for (const date of dates) {
    const day = date.slice(0, 4) + "-" + date.slice(4, 6) + "-" + date.slice(6);
    for (const [zone, hour] of [
      [fixed, 14],
      [seasonal, date === dates[0] ? 14 : 13],
    ] as const) {
      const [event] = parseIcsEvents(calendar(zone, date), Date.parse(day + "T12:00:00Z"));
      assert.equal(event.startIso, day + "T" + hour + ":00:00.000Z");
      assert.equal(event.endIso, day + "T" + (hour + 1) + ":00:00.000Z");
    }
  }
  for (const [day, local, expected] of [
    ["20260308", "023000", "2026-03-08T07:30:00.000Z"],
    ["20261101", "013000", "2026-11-01T05:30:00.000Z"],
  ]) {
    const feed = calendar(seasonal, day).replace("T090000", "T" + local);
    assert.equal(parseIcsEvents(feed, Date.parse(expected))[0].startIso, expected);
  }
});

test("the Tencent card registers SSE, retains its configured key, and connects through the standard SSE protocol", async (t) => {
  const { store } = await fixture(t);
  const card = CURATED_DOMESTIC_OFFICIAL_CATALOG.find((item) => item.id === "mcp:tencent-lbs")!;
  const spec = card.installSpec;
  assert.ok(spec.kind === "mcp_http");
  const { server } = await registerMarketplaceMcp(spec, card.displayName, store);
  assert.equal(server.httpMode, "sse");
  await store.upsertMcpServer({ ...server, url: spec.url + "?key=sample" });
  const saved = (await store.listMcpServers())[0];
  assert.equal(marketplaceMcpMatches(spec, saved), true);
  assert.equal(resolvedMcpHttpMode({ url: saved.url }), "sse");
  assert.equal(resolvedMcpHttpMode({ url: "https://example.invalid/sse" }), "streamable");
  const methods: string[] = [];
  const sockets = new Map<string, SSEServerTransport>();
  const http = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    methods.push(req.method + " " + url.pathname);
    if (req.method === "GET" && url.pathname === "/sse") {
      const session = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
      session.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: "list_sample", inputSchema: { type: "object" } }],
      }));
      const transport = new SSEServerTransport("/messages", res);
      sockets.set(transport.sessionId, transport);
      await session.connect(transport);
    } else if (req.method === "POST" && sockets.has(url.searchParams.get("sessionId")!)) {
      await sockets.get(url.searchParams.get("sessionId")!)!.handlePostMessage(req, res);
    } else {
      res.writeHead(405);
      res.end();
    }
  });
  await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
  try {
    const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/sse`;
    const result = await testMcpConnection({ ...saved, url });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(
      result.tools.map((tool) => tool.name),
      ["list_sample"]
    );
    assert.equal(methods[0], "GET /sse");
    assert.ok(methods.includes("POST /messages"));
  } finally {
    for (const transport of sockets.values()) await transport.close();
    http.closeAllConnections();
    await new Promise<void>((ok) => http.close(() => ok()));
  }
});
