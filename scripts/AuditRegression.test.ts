import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AcpGatewaySession, testApiProfile } from "../packages/acp-gateway/src/Index.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { deleteLoomNote, ensureLoomInitialized, readLoomOverview } from "../packages/context-loom/src/Loom.js";
import { makeCanvasDraft, projectCanvasFile, readActiveCanvas, readCanvasDrafts, writeCanvasDraft } from "../packages/shared/src/CanvasState.js";
import { writeStateJson } from "../packages/shared/src/StateFiles.js";
import { createTextFile, readEditableText, renameProjectItem, resolveProjectPath, saveEditableText } from "../packages/shared/src/ProjectFiles.js";
import { applyTextReplacement } from "../packages/shared/src/TextDrafts.js";
import type { ApiProviderProfile, ScheduledTaskInput } from "../packages/shared/src/Types.js";
import { latestCronSlot, validateCronExpression } from "../apps/desktop/src/Cron.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  collectDeclarativeCliPluginSense,
  probeDeclarativeCliAuth,
  type GenericCliExec,
} from "../apps/desktop/src/DeclarativeCliSense.js";
import { LoomKernel, upsertExternalSource } from "../packages/context-loom/src/Index.js";
import type { PluginManifest } from "../packages/shared/src/Types.js";
import { TaskScheduler } from "../apps/desktop/src/Scheduler.js";
import { readExternalReference } from "../apps/desktop/src/ScheduledContext.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-regression-")));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

function profile(id: string, baseUrl = "http://127.0.0.1") {
  return {
    id, name: id, baseUrl, apiKey: "fixture-only", protocol: "openai-compatible",
    defaultModel: "fixture-model", models: ["fixture-model"], enabled: true,
  } satisfies ApiProviderProfile;
}

test("large UTF-8 saves preserve the tail and reject stale or concurrent writes", async (t) => {
  const dir = await fixture(t);
  const file = join(dir, "large.md");
  const original = "# Title\n" + "中abc\n".repeat(64_000) + "unchanged tail";
  await createTextFile(file, original);
  const snapshot = await readEditableText(file);
  assert.equal(snapshot.content, original);
  assert.ok(snapshot.size > 256 * 1024);
  const edited = original.replace("Title", "Edited");
  const next = await saveEditableText(dir, file, edited, snapshot.revision);
  assert.equal(await readFile(file, "utf8"), edited);
  await assert.rejects(saveEditableText(dir, file, original, snapshot.revision), /磁盘文件已变更/);
  const competing = await Promise.allSettled([
    saveEditableText(dir, file, edited + "A", next),
    saveEditableText(dir, file, edited + "B", next),
  ]);
  assert.equal(competing.filter((result) => result.status === "fulfilled").length, 1);
  assert.match(await readFile(file, "utf8"), /unchanged tail[AB]$/);
  await writeFile(join(dir, "binary.txt"), Buffer.from([0xc0, 0x00]));
  await assert.rejects(readEditableText(join(dir, "binary.txt")), /UTF-8/);
  await writeFile(join(dir, "too-big.txt"), Buffer.alloc(8 * 1024 * 1024 + 1, 65));
  await assert.rejects(readEditableText(join(dir, "too-big.txt")), /编辑上限/);
});

test("project file entry points preserve collisions and reject symbolic links", async (t) => {
  const root = await fixture(t);
  const outside = await fixture(t);
  await createTextFile(join(root, "a.md"), "first");
  await createTextFile(join(root, "b.md"), "second");
  await assert.rejects(createTextFile(join(root, "b.md"), "overwritten"), { code: "EEXIST" });
  await assert.rejects(renameProjectItem(root, "a.md", "b.md"), /存在/);
  await renameProjectItem(root, "a.md", "A.md");
  assert.equal(await readFile(join(root, "A.md"), "utf8"), "first");
  assert.equal(await readFile(join(root, "b.md"), "utf8"), "second");

  await mkdir(join(root, "folder"));
  await mkdir(join(root, "occupied"));
  await assert.rejects(renameProjectItem(root, "folder", "occupied"), /存在/);
  await renameProjectItem(root, "folder", "moved");
  assert.equal(await resolveProjectPath(root, "moved"), join(root, "moved"));

  await writeFile(join(outside, "note.md"), "outside");
  await symlink(outside, join(root, "linked"));
  await assert.rejects(resolveProjectPath(root, "linked/note.md"), /符号链接/);
  await assert.rejects(resolveProjectPath(root, "linked/new.md", true), /符号链接/);
  await assert.rejects(resolveProjectPath(root, join(outside, "note.md")), /授权范围/);
  assert.equal(await readExternalReference([join(outside, "note.md")], join(outside, "note.md")), "outside");
  await assert.rejects(readExternalReference([join(outside, "note.md")], join(root, "b.md")), /授权/);
});

test("drafts are revision-bound and concurrent proposals retain both records", async (t) => {
  const root = await fixture(t);
  const filePath = join(root, "draft.md");
  const revision = await createTextFile(filePath, "intro\nold\ntail\n");
  const canvas = { filePath, title: "Draft", kind: "markdown" as const, selectedText: "old", revision };
  const first = await makeCanvasDraft({ projectRoot: root, canvas, replacement: "$&", rationale: "" });
  const second = await makeCanvasDraft({ projectRoot: root, canvas, replacement: "updated", rationale: "" });
  const store = join(root, ".drafts");
  await Promise.all([writeCanvasDraft(store, first), writeCanvasDraft(store, second)]);
  assert.deepEqual(new Set((await readCanvasDrafts(store)).map((draft) => draft.draftId)), new Set([first.draftId, second.draftId]));
  assert.equal(first.baseRevision, revision);
  assert.equal(first.projectRoot, root);
  assert.equal(applyTextReplacement(canvas.selectedText, first.originalText, first.replacement), "$&");
  assert.throws(() => applyTextReplacement("old and old", "old", "new"), /唯一匹配/);
  const otherRoot = await fixture(t);
  const canvasFile = projectCanvasFile(store, root);
  await writeStateJson(canvasFile, { activeCanvas: canvas });
  assert.equal(await readActiveCanvas(projectCanvasFile(store, otherRoot)), null);
  assert.equal((await readActiveCanvas(canvasFile))?.filePath, filePath);
});

test("a retry changes the stored suffix only after both replacement messages can be saved", async (t) => {
  const dir = await fixture(t);
  const db = new VeloomDatabase(join(dir, "test.sqlite"));
  t.after(() => db.close());
  const project = db.upsertProject("Fixture", dir);
  const session = db.createSession(project.id, "api:fixture");
  const message = (role: "user" | "assistant", content: string) => ({ sessionId: session.id, role, content, providerId: session.providerId });
  const before = [message("user", "prefix-user"), message("assistant", "prefix-answer"),
    message("user", "old-question"), message("assistant", "old-answer")].map((input) => db.addMessage(input));
  const args = { expectedIds: before.map((m) => m.id), fromIndex: 2,
    user: message("user", "updated-question"), assistant: message("assistant", "updated-answer") };
  assert.throws(() => db.replaceTurnFrom({ ...args, assistant: { ...args.assistant, sessionId: "missing" } }));
  assert.deepEqual(db.listMessages(session.id).map((m) => m.id), args.expectedIds);
  assert.throws(() => db.replaceTurnFrom({ ...args, expectedIds: [] }), /已更新/);
  db.replaceTurnFrom(args);
  assert.deepEqual(db.listMessages(session.id).map((m) => m.content), ["prefix-user", "prefix-answer", "updated-question", "updated-answer"]);
});

test("ACP child launch errors reject normally", async (t) => {
  const root = await fixture(t);
  const child = new AcpGatewaySession({ command: process.execPath, cwd: join(root, "missing"), args: ["--version"] });
  await assert.rejects(child.connect(), /ENOENT/);
  assert.equal(child.isConnected, false);
  await child.close();
});

test("an ACP permission request with no callback is cancelled", async (t) => {
  const root = await fixture(t);
  const agent = join(root, "agent.cjs");
  await writeFile(agent, `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    function send(value) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n"); }
    let prompt;
    rl.on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1 } });
      if (message.method === "session/new") send({ id: message.id, result: { sessionId: "fixture" } });
      if (message.method === "session/prompt") {
        prompt = message.id;
        send({ id: 42, method: "session/request_permission", params: {
          sessionId: "fixture", toolCall: { toolCallId: "call", title: "Fixture file action", kind: "edit" },
          options: [{ optionId: "allow", kind: "allow_once", name: "Allow fixture action" }]
        }});
      }
      if (message.id === 42 && !message.method) {
        const cancelled = message.result?.outcome?.outcome === "cancelled";
        send({ id: prompt, result: { stopReason: cancelled ? "end_turn" : "cancelled" } });
      }
    });
  `);
  const child = new AcpGatewaySession({ command: process.execPath, cwd: root, args: [agent] });
  t.after(() => child.close());
  await child.connect();
  await child.createSession();
  assert.equal((await child.prompt("fixture")).stopReason, "end_turn");
});

test("Cron rejects any invalid member and applies OR to restricted date and weekday", () => {
  assert.equal(validateCronExpression("*,99 9 * * 1").valid, false);
  assert.equal(validateCronExpression("0 9 * * 1,,2").valid, false);
  assert.equal(validateCronExpression("0 9 20 * 1").valid, true);
  assert.equal(latestCronSlot("0 9 20 * 1", new Date("2026-12-07T09:07:00Z"), "UTC"), "2026-12-07T09:00:00.000Z");
  assert.equal(latestCronSlot("0 9 20 * 1", new Date("2026-12-20T10:00:00Z"), "UTC"), "2026-12-20T09:00:00.000Z");
  assert.equal(latestCronSlot("0 9 * * 7", new Date("2026-12-20T09:00:00Z"), "UTC"), "2026-12-20T09:00:00.000Z");
});

test("scheduler reserves before launch, records failures and deduplicates restarts", async (t) => {
  const dir = await fixture(t);
  const db = new VeloomDatabase(join(dir, "state.sqlite"));
  t.after(() => db.close());
  const project = db.upsertProject("Fixture", dir);
  const task = db.upsertScheduledTask({
    projectId: project.id, name: "Example", cron: "* * * * *", enabled: true, providerId: "api:fixture", prompt: "run",
  });
  let attempts = 0;
  const deps = {
    db,
    execute: async () => {
      attempts += 1;
      await yieldTurn();
      throw new Error("fixture engine unavailable");
    },
    onRunUpdated: () => {},
  };
  const scheduler = new TaskScheduler(deps);
  const now = new Date(Date.parse(task.scheduleSince) + 60 * 60_000);
  scheduler.tick(now);
  assert.equal(scheduler.runTask(task.id).ok, false);
  await yieldTurn();
  await yieldTurn();
  assert.equal(attempts, 1);
  const failure = db.listTaskRuns(task.id)[0];
  assert.equal(failure.status, "failed");
  assert.equal(failure.error, "fixture engine unavailable");
  assert.ok(failure.scheduledAt);
  const restarted = new TaskScheduler(deps);
  restarted.tick(now);
  assert.equal(db.listTaskRuns(task.id).length, 1);
  restarted.tick(new Date(now.getTime() + 10 * 60_000));
  await yieldTurn();
  await yieldTurn();
  assert.equal(attempts, 2);
  const interrupted = db.createTaskRun(task, null, null);
  assert.ok(interrupted);
  db.recoverInterruptedTaskRuns();
  assert.equal(db.listTaskRuns(task.id).find((run) => run.id === interrupted.id)?.status, "failed");
});

test("failed collection keeps its time window until a successful result", async (t) => {
  const dir = await fixture(t);
  const db = new VeloomDatabase(join(dir, "state.sqlite"));
  t.after(() => db.close());
  const project = db.upsertProject("Fixture", dir);
  const format: ScheduledTaskInput = {
    projectId: project.id, name: "Collection", cron: "* * * * *", enabled: true, providerId: "api:fixture", prompt: "summarize",
    dingtalk: { profile: "corp:fixture", groupId: null },
  };
  const task = db.upsertScheduledTask(format, { id: "loom-a", dir });
  const windows: Array<{ from: string; until: string } | null> = [];
  let fail = true;
  const scheduler = new TaskScheduler({
    db,
    execute: async ({ window }) => {
      windows.push(window);
      if (fail) throw new Error("partial response");
    },
    onRunUpdated: () => {},
  });
  const end = new Date(Date.parse(task.scheduleSince) + 60_000);
  assert.equal(scheduler.runTask(task.id, null, end).ok, true);
  await yieldTurn();
  assert.equal(db.getScheduledTask(task.id)?.collectionCursor, task.collectionCursor);
  assert.ok(db.getScheduledTask(task.id)?.collectionPendingUntil);
  fail = false;
  db.toggleScheduledTask(task.id, false);
  assert.equal(scheduler.runTask(task.id, null, new Date(end.getTime() + 600_000)).ok, true);
  await yieldTurn();
  assert.equal(windows.length, 2);
  assert.deepEqual(windows[1], windows[0]);
  assert.equal(db.getScheduledTask(task.id)?.collectionPendingUntil, null);
  assert.equal(db.getScheduledTask(task.id)?.collectionCursor, windows[0]?.until);
});

test("scheduled toolset exposes scoped reads and honours explicit writes", async (t) => {
  const root = await fixture(t);
  const db = new VeloomDatabase(join(root, "test.sqlite"));
  t.after(() => db.close());
  const project = db.upsertProject("Fixture", root);
  const input: ScheduledTaskInput = {
    projectId: project.id, name: "read", cron: "0 9 * * *", enabled: true, providerId: "api:fixture", prompt: "read notes",
  };
  const task = db.upsertScheduledTask(input);
  await writeFile(join(root, "note.md"), "original");
  let mcpProbes = 0;
  const options = {
    projectRoot: root, projectName: "Fixture", draftsDir: root,
    onWrite: () => {}, onDraft: async () => {},
    listMcpServers: async () => { mcpProbes += 1; return []; },
  };
  const tools = await buildApiWorkspaceToolset({ ...options, task });
  t.after(() => tools.dispose());
  assert.deepEqual(tools.tools.map((tool) => tool.name), ["list_project_files", "read_project_file", "search_project_files"]);
  assert.equal(mcpProbes, 0);
  assert.equal((await tools.executeTool("read_project_file", { path: "note.md" })).outputText, "original");
  assert.equal((await tools.executeTool("write_project_file", { path: "note.md", content: "new" })).isError, true);
  assert.equal((await tools.executeTool("veloom_get_canvas_selection", {})).isError, true);
  const writer = await buildApiWorkspaceToolset({
    ...options, task: db.upsertScheduledTask({ ...input, id: task.id, permissions: { projectWrites: true } }),
  });
  t.after(() => writer.dispose());
  assert.equal((await writer.executeTool("write_project_file", { path: "note.md", content: "authorized" })).isError, undefined);
  assert.equal(await readFile(join(root, "note.md"), "utf8"), "authorized");
});

test("config writes serialize and enabled plugin MCP declarations register", async (t) => {
  const root = await fixture(t);
  const config = join(root, "config");
  const bundled = join(root, "bundled");
  const one = new ConfigStore(config, bundled);
  const two = new ConfigStore(config, bundled);
  await Promise.all([one.upsertApiProfile(profile("a")), two.upsertApiProfile(profile("b"))]);
  assert.deepEqual((await one.listApiProfiles()).map((item) => item.id).sort(), ["a", "b"]);
  const plugin = join(root, "raw");
  await mkdir(plugin);
  await writeFile(join(plugin, "plugin.json"), JSON.stringify({
    id: "test.tooling", name: "Fixture", mcpServers: [{ name: "sample", transport: "stdio", command: "node" }],
  }));
  await one.importPluginFromDir(plugin);
  const [server] = await two.listMcpServers();
  assert.equal(server.source, "plugin");
  assert.equal(server.command, "node");
  await two.togglePlugin("test.tooling", false);
  assert.deepEqual(await one.listMcpServers(), []);
});

test("API readiness requires actual assistant text from the configured model", async (t) => {
  let answer: object = { object: "not-a-completion" };
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const fixtureProfile = profile("fixture", `http://127.0.0.1:${addr.port}`);
  assert.equal((await testApiProfile(fixtureProfile)).ok, false);
  answer = { choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] };
  const testResult = await testApiProfile(fixtureProfile);
  assert.equal(testResult.ok, true);
  assert.equal(testResult.replyPreview, "OK");
});

test("workspace MCP reports an empty canvas and proposes a draft from real fixture state", async (t) => {
  const root = await fixture(t);
  const filePath = join(root, "fixture.md");
  const canvas = join(root, "canvas.json");
  const state = join(root, "draft.json");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "packages/workspace-mcp/src/server.ts"],
    env: { VELOOM_PROJECT_ROOT: root, VELOOM_CANVAS_STATE_FILE: canvas, VELOOM_MCP_STATE_FILE: state },
  });
  const client = new McpClient({ name: "fixture", version: "0" });
  t.after(() => client.close());
  await client.connect(transport);
  const empty = await client.callTool({ name: "veloom_get_canvas_selection" });
  assert.deepEqual(JSON.parse((empty.content as Array<{ text: string }>)[0].text).activeCanvas, null);
  const revision = await createTextFile(filePath, "test source");
  await writeStateJson(canvas, { activeCanvas: { filePath, targetId: "real-fixture", kind: "markdown", selectedText: "test source", revision } });
  const proposed = await client.callTool({ name: "veloom_propose_edit", arguments: { targetId: "real-fixture", replacement: "updated" } });
  assert.notEqual(proposed.isError, true);
  const draft = JSON.parse(await readFile(state, "utf8"));
  assert.equal(draft.targetId, "real-fixture");
  assert.equal(draft.baseRevision, revision);
});

test("declarative CLI plugin checks authentication, binds profile, and collects across all declared senseSources", async (t) => {
  const dir = await fixture(t);
  const manifest = JSON.parse(await readFile("plugins/templates/dingtalk/plugin.json", "utf8")) as PluginManifest;
  const plugin: PluginManifest = {
    ...manifest,
    bundled: false,
    enabled: true,
    path: join(dir, "plugin.json"),
    skillsCount: 0,
    mcpServersCount: 0,
    settings: { cliCommand: "dws", defaultProfile: "corp:user", defaultGroupId: "cidFixture" },
  };
  const kernel = new LoomKernel({ dataRoot: dir, projectId: "audit-decl" });
  t.after(() => kernel.close());
  const source = upsertExternalSource(kernel, {
    sourceId: "cli:audit-decl",
    pluginId: plugin.id,
    displayName: plugin.name,
    sourceType: "cli",
    enabled: true,
    allowedReadTools: [],
    scopeInstruction: "",
    enhancedCollectorId: null,
  });

  const args: string[][] = [];
  const execCli: GenericCliExec = async (_cmd, argv) => {
    args.push(argv);
    const key = argv.slice(0, 2).join(" ");
    if (key === "profile list") {
      return { stdout: JSON.stringify({ data: { profiles: [{ profile: "corp:user", corpName: "Fixture", isOrgCurrent: true }] } }), stderr: "" };
    }
    if (key === "auth status") {
      return { stdout: JSON.stringify({ data: { authenticated: true, corp_id: "corp", user_id: "user", token_valid: true } }), stderr: "" };
    }
    if (key === "todo +get-my-tasks") {
      return { stdout: JSON.stringify({ data: { hasMore: false, todos: [{ taskId: "todo-1", subject: "an action" }] } }), stderr: "" };
    }
    if (key === "minutes +search") {
      const scope = argv[argv.indexOf("--scope") + 1];
      return {
        stdout: JSON.stringify({
          data: { complete: true, minutes: scope === "mine" ? [{ taskUuid: "meeting-1", title: "fixture meeting" }] : [] },
        }),
        stderr: "",
      };
    }
    if (key === "minutes get") {
      return { stdout: JSON.stringify({ data: { fullSummary: "approved decision" } }), stderr: "" };
    }
    if (key === "chat +chat-messages") {
      return { stdout: JSON.stringify({ data: { complete: true, messages: [{ messageId: "chat-1", text: "follow up" }] } }), stderr: "" };
    }
    throw new Error(argv.join(" "));
  };

  const items = await collectDeclarativeCliPluginSense({
    kernel,
    source,
    plugin,
    execCli,
    nowIso: "2026-11-30T10:30:00.000Z",
  });
  const combined = items.map((i) => i.excerpt).join("\n");
  assert.ok(combined.includes("an action"));
  assert.ok(combined.includes("approved decision"));
  assert.ok(combined.includes("follow up"));
  assert.ok(
    args
      .filter((argv) => argv[0] !== "profile")
      .every((argv) => argv[argv.indexOf("--profile") + 1] === "corp:user")
  );
  await assert.rejects(
    collectDeclarativeCliPluginSense({
      kernel,
      source,
      plugin,
      execCli: async (_cmd, argv) =>
        argv[0] === "profile" || argv[0] === "auth"
          ? execCli(_cmd, argv)
          : { stdout: JSON.stringify({ success: false, error: "CLI 返回不完整" }), stderr: "" },
    }),
    /不完整/
  );

  const command = join(dir, "mock-dws");
  await writeFile(
    command,
    `#!/bin/sh
case "$1 $2" in
  "profile list") echo '{"profiles":[{"profile":"corp:user","corpName":"Fixture","isOrgCurrent":true}]}' ;;
  "auth status") echo '{"authenticated":false}' ;;
esac
`,
    { mode: 0o700 }
  );
  const auth = await probeDeclarativeCliAuth({ command, spec: plugin.cli!.authProbe! });
  assert.equal(auth.authenticated, false);
  assert.equal(auth.profiles.length, 1);
  assert.equal(auth.activeProfile, "corp:user");
});

test("a Loom stays empty after its last note is removed", async (t) => {
  const root = await fixture(t);
  await ensureLoomInitialized(root);
  const first = await readLoomOverview(root);
  assert.equal(first.notes.length, 1);
  await deleteLoomNote(root, first.notes[0].slug, unlink);
  await ensureLoomInitialized(root);
  assert.equal((await readLoomOverview(root)).notes.length, 0);
});
