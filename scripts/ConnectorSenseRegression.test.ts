import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseIcsEvents } from "../apps/desktop/src/CalendarSense.js";
import { collectDeclarativeCliPluginSense, type GenericCliExec } from "../apps/desktop/src/DeclarativeCliSense.js";
import { collectOptedInExternalSources } from "../apps/desktop/src/LoomExternalSense.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { LoomKernel, runCoalaFastCycle, sha256Hex, upsertExternalSource } from "../packages/context-loom/src/Index.js";
import type { LoomSenseDeltaItem, PluginManifest } from "../packages/shared/src/Types.js";

async function openSourceFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "veloom-source-review-"));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "space" });
  const configStore = new ConfigStore(root, join(root, "bundled"));
  t.after(async () => { kernel.close(); await rm(root, { recursive: true, force: true }); });
  const collect = (fetchImpl: typeof fetch = fetch) => collectOptedInExternalSources({ kernel, configStore, fetchImpl });
  const ingest = (items: LoomSenseDeltaItem[]) => runCoalaFastCycle({
    projectRoot: root, kernel, triggerSource: "post_chat", externalPluginItems: items,
    runner: async () => ({ summaryText: "", toolCallsExecuted: 0 }),
  });
  return { root, kernel, configStore, collect, ingest };
}

test("declarative CLI plugin acknowledges every record in a window, preserves long tails, and deduplicates repeated IDs", async (t) => {
  const { root, kernel, ingest } = await openSourceFixture(t);
  const templateManifest = JSON.parse(await readFile("plugins/templates/dingtalk/plugin.json", "utf8")) as PluginManifest;
  const plugin: PluginManifest = {
    ...templateManifest,
    bundled: false,
    enabled: true,
    path: join(root, "plugin.json"),
    skillsCount: 0,
    mcpServersCount: 0,
    settings: { cliCommand: "dws", defaultProfile: "fixture:reader", defaultGroupId: "group" },
  };
  const source = upsertExternalSource(kernel, {
    sourceId: "cli:fixture", pluginId: plugin.id, displayName: "Declarative CLI Fixture",
    sourceType: "cli", enabled: true, allowedReadTools: [], scopeInstruction: "", enhancedCollectorId: null,
  });
  const execCli: GenericCliExec = async (_cmd, args) => {
    const cmd = args.slice(0, 2).join(" ");
    let data: unknown;
    if (cmd === "profile list") {
      data = { profiles: [{ profile: "fixture:reader", corpName: "Fixture", isOrgCurrent: true }] };
    } else if (cmd === "auth status") {
      data = { corp_id: "fixture", user_id: "reader", authenticated: true, token_valid: true };
    } else if (cmd === "todo +get-my-tasks") {
      data = { hasMore: false, todos: Array.from({ length: 21 }, (_, i) => ({ id: `t${i}`, title: `todo ${i}`, description: `desc-t${i}` })) };
    } else if (cmd === "minutes +search") {
      const scope = args[args.indexOf("--scope") + 1];
      data = {
        complete: true,
        minutes: scope === "mine" ? Array.from({ length: 12 }, (_, i) => ({ taskUuid: `m${i}`, title: `meeting ${i}` })) : [],
      };
    } else if (cmd === "minutes get") {
      data = { summary: args.includes("m11") ? "会议内容".repeat(1700) + "摘要末尾" : "会议纪要" };
    } else if (cmd === "chat +chat-messages") {
      data = {
        complete: true,
        messages: Array.from({ length: 31 }, (_, i) => ({
          messageId: `g${i}`,
          createTime: "2026-12-07T05:59:00Z",
          text: `群消息 g${i}`,
        })),
      };
    } else {
      throw new Error(`Unexpected fixture read: ${args.join(" ")}`);
    }
    return { stdout: JSON.stringify({ success: true, data }), stderr: "" };
  };
  const poll = () => collectDeclarativeCliPluginSense({ kernel, source, plugin, execCli });
  const items = await poll();
  assert.ok(items.every((item) => item.excerpt.length <= 16_500));
  const text = items.map((item) => item.excerpt).join("\n");
  for (let i = 0; i < 31; i++) assert.ok(text.includes(`群消息 g${i}`));
  for (let i = 0; i < 21; i++) assert.ok(text.includes(`desc-t${i}`));
  assert.equal(new Set(items.filter((item) => item.metadata?.senseId === "minutes_mine").map((item) => item.metadata?.itemId)).size, 12);
  assert.ok(text.includes("摘要末尾"));
  const concurrent = await poll();
  const result = await ingest(items);
  assert.equal(result.stage0DeltaCount, items.length);
  assert.equal((await ingest(concurrent)).stage1DistillRuns, 0);
  assert.deepEqual(await poll(), []);
});


async function openRevisionFixture(t: TestContext, spec: NonNullable<PluginManifest["senseSources"]>[number]) {
  const { root, kernel, ingest } = await openSourceFixture(t);
  const plugin: PluginManifest = {
    id: "cli", name: "Fixture", version: "1", description: "", bundled: false, enabled: true,
    path: root, category: "connector", skillsCount: 0, mcpServersCount: 0, cli: { command: "fixture" }, senseSources: [spec],
  };
  const source = upsertExternalSource(kernel, {
    sourceId: "cli:fixture", displayName: plugin.name, pluginId: plugin.id, sourceType: "cli",
    enabled: true, scopeInstruction: "", allowedReadTools: [], enhancedCollectorId: null,
  });
  const poll = (execCli: GenericCliExec, nowIso: string) =>
    collectDeclarativeCliPluginSense({ kernel, source, plugin, execCli, nowIso });
  return { kernel, ingest, poll, source };
}

test("CLI revisions use source time across Unix and ISO representations and adopt existing time receipts", async (t) => {
  const { kernel, source, poll, ingest } = await openRevisionFixture(t, {
    senseId: "tasks", label: "任务", argsTemplate: ["list"], timePath: "due",
  });
  const original = "2026-12-08T09:30:00.000Z";
  const later = "2026-12-16T09:30:00.000Z";
  const scan = "2026-12-10T02:00:00.000Z";
  const title = "核对供应商计划", text = "确认修订后的交付日期";
  const oldHash = sha256Hex(`${title}\n\n${text}`);
  const channelId = source.sourceId + ":tasks";
  for (const [id, eventAt] of [["old", original], ["incorrect", scan]]) {
    kernel.setIngestCursor(`ext:${source.sourceId}:sense:tasks:item:${id}`, oldHash, oldHash);
    kernel.recordEvidence({
      sourceKind: "external_plugin", sourceLocator: `${source.sourceId}/tasks/${id}`, channelId, isolationKey: id,
      eventAt, excerpt: text, metadata: { contentRevision: oldHash },
    });
  }
  let deadline: string | number = Date.parse(original) / 1000;
  const collect: GenericCliExec = async () => ({
    stdout: JSON.stringify({ items: [
      { id: "old", title, text, due: original }, { id: "incorrect", title, text, due: String(Date.parse(original)) },
      { id: "task", title, text, due: deadline }, { id: "undated", title, text, due: "" },
    ] }), stderr: "",
  });
  const first = await poll(collect, scan);
  assert.deepEqual(first.map(item => [item.metadata?.itemId, item.eventAt]), [
    ["incorrect", original], ["task", original], ["undated", scan],
  ]);
  await ingest(first);
  deadline = original;
  assert.deepEqual(await poll(collect, later), []);
  deadline = Date.parse(later);
  const changed = await poll(collect, later);
  assert.deepEqual(changed.map(item => [item.metadata?.itemId, item.eventAt]), [["task", later]]);
  await ingest(changed);
  deadline = String(Date.parse(later) / 1000);
  assert.deepEqual(await poll(collect, later), []);
});

test("CLI detail retries use the newest listing and acknowledge unchanged summaries without replay", async (t) => {
  const { poll, ingest } = await openRevisionFixture(t, {
    senseId: "minutes", label: "听记", argsTemplate: ["list"], detailArgsTemplate: ["detail", "{{itemId}}"],
  });
  let revision = 1;
  let title = "会议原题";
  let summary = "约定交付一百件";
  let failing = false;
  let details = 0;
  const collect: GenericCliExec = async (_cmd, args) => {
    if (args[0] === "list") return { stdout: JSON.stringify({ items: [{ id: "one", title, revision }] }), stderr: "" };
    details++;
    if (failing) throw new Error("受控详情暂不可用");
    return { stdout: JSON.stringify({ summary }), stderr: "" };
  };
  const scan = () => poll(collect, `2026-12-10T0${revision}:00:00.000Z`);
  await ingest(await scan());
  assert.deepEqual(await scan(), []);
  assert.equal(details, 1);
  revision++;
  failing = true;
  title = "第一次更正";
  assert.deepEqual(await scan(), []);
  assert.equal(details, 2);
  revision++;
  title = "最终更正";
  summary = "约定交付两百件";
  failing = false;
  const corrected = await scan();
  assert.equal(corrected.length, 1);
  assert.match(corrected[0].excerpt, /最终更正\n约定交付两百件/);
  await ingest(corrected);
  revision++;
  assert.deepEqual(await scan(), []);
  assert.deepEqual(await scan(), []);
  assert.equal(details, 4);
});

test("enabled declarative CLI source resolves one verified profile, rejects ambiguous accounts, and preserves its binding", async (t) => {
  if (process.platform === "win32") { t.skip("Local executable fixture requires a POSIX interpreter"); return; }
  const { root, configStore, collect, ingest, kernel } = await openSourceFixture(t);
  const profilesFile = join(root, "profiles.json");
  const historyFile = join(root, "calls.jsonl");
  const cli = join(root, "CliFixture.cjs");
  const pluginDir = join(root, "bundled", "connector");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(cli, [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    `const profiles = JSON.parse(fs.readFileSync(${JSON.stringify(profilesFile)}, "utf8"));`,
    'const args = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(historyFile)}, JSON.stringify(args) + "\\n");`,
    'const cmd = args.slice(0, 2).join(" ");',
    'const pIdx = args.indexOf("--profile");',
    'const selected = pIdx >= 0 ? args[pIdx + 1] : "";',
    'const [corp_id, user_id] = selected.split(":");',
    'const data = cmd === "profile list" ? { profiles: profiles.map(profile => ({profile})) }',
    '  : cmd === "auth status" ? {corp_id, user_id, authenticated: profiles.includes(selected), token_valid: true}',
    '  : cmd === "todo +get-my-tasks" ? {hasMore:false, todos:[{id:"one", title:selected, description:"profile-item-" + selected}]}',
    '  : cmd === "minutes +search" ? {complete:true, minutes:[]} : null;',
    'if (!data) throw Error(cmd);',
    'process.stdout.write(JSON.stringify({success:true, data}));',
  ].join("\n"), { mode: 0o700 });
  const templateManifest = JSON.parse(await readFile("plugins/templates/dingtalk/plugin.json", "utf8")) as PluginManifest;
  const pluginId = "fixture.connector.declarative";
  await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({
    ...templateManifest,
    id: pluginId,
    name: "Fixture",
    defaultEnabled: true,
    cli: { ...templateManifest.cli, command: cli },
    settings: { cliCommand: cli },
  }));
  upsertExternalSource(kernel, {
    sourceId: "cli:profile-test", pluginId, displayName: "Fixture", sourceType: "cli",
    enabled: true, scopeInstruction: "", allowedReadTools: [], enhancedCollectorId: null,
  });
  await writeFile(profilesFile, JSON.stringify(["test:a", "test:b"]));
  assert.deepEqual(await collect(), []);
  const history = async (): Promise<string[][]> => (await readFile(historyFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual((await history()).map((args) => args.slice(0, 2)), [["profile", "list"]]);

  await writeFile(profilesFile, JSON.stringify(["test:a"]));
  const first = await collect();
  assert.ok(first.some((item) => item.excerpt.includes("test:a")));
  await ingest(first);
  assert.ok((await history()).some((args) => args.includes("test:a") && args.includes("--readonly")));

  await writeFile(profilesFile, JSON.stringify(["test:b"]));
  assert.deepEqual(await collect(), []);
  assert.equal((await history()).at(-1)?.includes("test:a"), true);
  await configStore.updatePluginSetting(pluginId, "defaultProfile", "test:b");
  const changed = await collect();
  assert.ok(changed.some((item) => item.excerpt.includes("test:b")));
  assert.ok(changed.every((item) => item.sourceKey.includes("account:test%3Ab")));
});

test("unchanged MCP observations are free across minutes; changed and reverted snapshots enter once", async (t) => {
  const { kernel, configStore, collect, ingest } = await openSourceFixture(t);
  const now = Date.parse("2026-12-07T12:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  await configStore.upsertMcpServer({ id: "reports", name: "reports", transport: "http", url: "https://fixture.invalid/mcp", enabled: true });
  upsertExternalSource(kernel, {
    sourceId: "mcp:reports", pluginId: "reports", displayName: "reports", sourceType: "mcp",
    enabled: true, allowedReadTools: ["list_reports"], scopeInstruction: "", enhancedCollectorId: null,
  });
  let value = "Case A";
  const fetchImpl: typeof fetch = async (_url, request) => {
    if (request?.method !== "POST") return new Response(null, { status: 405 });
    const rpc = JSON.parse(String(request.body));
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (rpc.method === "initialize") {
      result = { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
    } else if (rpc.method === "tools/list") {
      result = { tools: [{ name: "list_reports", inputSchema: { type: "object" } }] };
    } else {
      assert.equal(rpc.method, "tools/call");
      result = { content: [{ type: "text", text: value }] };
    }
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  };
  const poll = () => collect(fetchImpl);
  const first = await poll();
  assert.equal(first[0].metadata?.observedAt, new Date(now).toISOString());
  assert.equal((await ingest(first)).stage1DistillRuns, 1);
  t.mock.timers.setTime(now + 300_000);
  const same = await ingest(await poll());
  assert.equal(same.stage1DistillRuns, 0);
  assert.equal(same.stage2ReasonRan, false);
  for (value of ["case a", "Case A"]) assert.equal((await ingest(await poll())).stage1DistillRuns, 1);
});

function calendarEvent(start: string, end: string, fields: string[] = ["SUMMARY:会议"]) {
  return ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:stable", start, end, ...fields, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
}

test("ICS dates preserve UTC, floating time and IANA DST transitions for both endpoints", () => {
  for (const [local, utc] of [
    ["20261207T090000", "20261207T140000Z"], ["20260707T090000", "20260707T130000Z"],
    ["20260308T023000", "20260308T073000Z"], ["20261101T013000", "20261101T053000Z"],
  ]) {
    const iso = `${utc.slice(0, 4)}-${utc.slice(4, 6)}-${utc.slice(6, 8)}T${utc.slice(9, 11)}:${utc.slice(11, 13)}:00Z`;
    const now = Date.parse(iso);
    const actual = parseIcsEvents(calendarEvent(`DTSTART;TZID="America/New_York":${local}`, `DTEND;TZID=America/New_York:${local}`), now);
    const expected = parseIcsEvents(calendarEvent(`DTSTART:${utc}`, `DTEND:${utc}`), now);
    assert.equal(actual.length, 1);
    assert.equal(actual[0].startIso, new Date(now).toISOString());
    assert.deepEqual(actual, expected);
  }
  const floating = parseIcsEvents(calendarEvent("DTSTART:20261207T090000", "DTEND:20261207T103000"), Date.parse("2026-12-07"));
  assert.equal(floating[0].startIso, new Date(2026, 11, 7, 9).toISOString());

  // Windows/Exchange TZID names (e.g. Outlook / DingTalk) map accurately and unknown TZIDs fall back cleanly without crashing.
  const shanghaiNow = Date.parse("2026-12-07T02:00:00Z");
  const winEvent = parseIcsEvents(
    calendarEvent('DTSTART;TZID="China Standard Time":20261207T100000', 'DTEND;TZID="China Standard Time":20261207T110000'),
    shanghaiNow
  );
  assert.equal(winEvent.length, 1);
  assert.equal(winEvent[0].startIso, "2026-12-07T02:00:00.000Z");
  const unknownTz = parseIcsEvents(
    calendarEvent('DTSTART;TZID="Custom/Unknown_Corp_Zone":20261207T090000', 'DTEND;TZID="Custom/Unknown_Corp_Zone":20261207T100000'),
    Date.parse("2026-12-07")
  );
  assert.equal(unknownTz.length, 1);
  assert.equal(unknownTz[0].startIso, new Date(2026, 11, 7, 9).toISOString());
});

test("calendar snapshots detect fields edited in place and acknowledge an emptied window", async (t) => {
  const { root, configStore, collect, ingest } = await openSourceFixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-07T12:00:00Z") });
  const location = join(root, "fixture.ics");
  await configStore.upsertCalendarFeed({ id: "calendar", name: "日历", sourceKind: "ics_file", location, enabled: true });
  const fields = ["SUMMARY:会议", "LOCATION:甲室", "ATTENDEE:mailto:a@example.invalid", "DESCRIPTION:初稿"];
  for (const edit of ["", "SUMMARY:审阅", "LOCATION:乙室", "ATTENDEE:mailto:b@example.invalid", "DESCRIPTION:终稿"]) {
    if (edit) fields[fields.findIndex((line) => line.split(":")[0] === edit.split(":")[0])] = edit;
    await writeFile(location, calendarEvent("DTSTART:20261207T140000Z", "DTEND:20261207T150000Z", fields));
    const items = await collect();
    assert.equal(items.length, 1);
    if (edit) assert.ok(items[0].excerpt.includes(edit.split(":").at(-1)!));
    assert.equal((await ingest(items)).stage1DistillRuns, 1);
    assert.deepEqual(await collect(), []);
  }
  await writeFile(location, "BEGIN:VCALENDAR\r\nEND:VCALENDAR");
  const empty = await collect();
  assert.match(empty[0].excerpt, /共 0 场/);
  await ingest(empty);
  assert.deepEqual(await collect(), []);
});
