import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { openScheduledMcp } from "../apps/desktop/src/ScheduledMcp.js";
import { TaskScheduler } from "../apps/desktop/src/Scheduler.js";
import { loadSkillContext } from "../apps/desktop/src/SkillContext.js";
import {
  approveScheduledExternal,
  type ToolPermission,
} from "../apps/desktop/src/ExternalToolPermissions.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import type { McpServerConfig } from "../packages/shared/src/Types.js";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-integration-")));
  const db = new VeloomDatabase(":memory:");
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const project = db.upsertProject("Test", root);
  return {
    root,
    db,
    project,
    workspace: {
      projectRoot: root,
      projectName: project.name,
      draftsDir: root,
      onDraft: async () => {},
      onWrite: () => {},
      listMcpServers: async () => [],
    },
  };
}

test("interactive workspace reads ask before returning data and allow the requested read after approval", async (t) => {
  const { root, workspace } = await fixture(t);
  await writeFile(join(root, "note.md"), "user note");
  let approved = false;
  const requests: ToolPermission[] = [];
  const tools = await buildApiWorkspaceToolset({
    ...workspace,
    ...{ loomDir: root },
    authorize: async (request) => {
      requests.push(request);
      return approved;
    },
  });
  t.after(() => tools.dispose());
  const reads = ["list_project_files", "read_project_file", "veloom_get_canvas_selection"];
  for (const name of reads) {
    const result = await tools.executeTool(name, { path: "note.md", relativePath: "note.md", query: "user" });
    assert.equal(result.isError, true);
    assert.match(result.outputText, /未获用户授权/);
  }
  for (const name of [
    "veloom_loom_read_summary",
    "veloom_loom_search",
    "veloom_loom_read_note",
    "loom_submit_action",
  ]) {
    assert.equal((await tools.executeTool(name, {})).isError, true);
    assert.ok(!tools.tools.find((tool) => tool.name === name));
  }
  assert.equal(requests.length, reads.length);
  assert.ok(requests.every((request) => request.isReadOnly));
  approved = true;
  assert.equal((await tools.executeTool("read_project_file", { path: "note.md" })).outputText, "user note");
});

test("canvas drafts keep selected text local and a legacy Loom directory grants no access", async (t) => {
  const { root, workspace } = await fixture(t);
  const canvasFile = join(root, "selection.json");
  const filePath = join(root, "article.md");
  await writeFile(filePath, "local passage");
  const snapshot = (selectedText: string) => JSON.stringify({ activeCanvas: { filePath, selectedText } });
  await writeFile(canvasFile, snapshot("local passage"));
  const tools = await buildApiWorkspaceToolset({ ...workspace, canvasFile, authorize: async () => false });
  t.after(() => tools.dispose());
  assert.equal((await tools.executeTool("veloom_get_canvas_selection", {})).isError, true);
  const receipt = JSON.parse(
    (await tools.executeTool("veloom_propose_edit", { replacement: "suggestion" })).outputText
  );
  assert.equal(receipt.ok, true);
  assert.deepEqual(Object.keys(receipt.draft).sort(), ["draftId", "kind", "status"]);
  const selected = await buildApiWorkspaceToolset({
    ...workspace,
    canvasFile,
    authorize: async (request) => {
      assert.equal(request.onceOnly, true);
      assert.ok(request.summary.includes(filePath));
      await writeFile(canvasFile, snapshot("another selection"));
      return true;
    },
  });
  t.after(() => selected.dispose());
  const approved = await selected.executeTool("veloom_get_canvas_selection", {});
  assert.equal(JSON.parse(approved.outputText).activeCanvas.selectedText, "local passage");

  const remembered = new Set<string>();
  for (const dir of [root, join(root, "other-loom")]) {
    const loom = await buildApiWorkspaceToolset({
      ...workspace,
      ...{ loomDir: dir },
      authorize: async (request) => {
        assert.ok(request.summary.includes(dir));
        assert.ok(!remembered.has(request.permKey));
        remembered.add(request.permKey);
        return false;
      },
    });
    try {
      assert.equal((await loom.executeTool("veloom_loom_read_summary", {})).isError, true);
    } finally {
      await loom.dispose();
    }
  }
  assert.equal(remembered.size, 0, "retired tools must not even prompt for a grant");
});

test("only an approved connector payload executes through scheduled API and ACP entry points", async (t) => {
  const { db, project, workspace } = await fixture(t);
  const config: McpServerConfig = {
    id: "fixture",
    name: "Fixture",
    source: "user",
    transport: "stdio",
    command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/ReviewConnector.ts", import.meta.url))],
    enabled: true,
  };
  const input = {
    projectId: project.id,
    name: "read",
    cron: "0 9 * * *",
    enabled: true,
    providerId: "api:fixture" as const,
    prompt: "inspect sample",
    permissions: { externalMcp: true },
  };
  const task = db.upsertScheduledTask(input);
  const controller = new AbortController();
  const requests: ToolPermission[] = [];
  let choice: "trust" | "deny" | "once" = "deny";
  const authorize = async (request: ToolPermission, signal = controller.signal) =>
    approveScheduledExternal(db, task.id, request, signal, async () => {
      requests.push(request);
      return choice;
    });
  const tools = await buildApiWorkspaceToolset({
    ...workspace,
    task,
    signal: controller.signal,
    listMcpServers: async () => [config],
    confirmExternal: authorize,
  });
  t.after(() => tools.dispose());
  const connector = await openScheduledMcp(
    [config],
    fileURLToPath(new URL("../packages/workspace-mcp/src/Relay.ts", import.meta.url)),
    controller.signal,
    authorize
  );
  const client = new Client({ name: "acp-test", version: "1" });
  t.after(async () => {
    controller.abort();
    await client.close();
    await connector.close();
  });
  await client.connect(
    new StdioClientTransport({ command: connector.definition.command, args: connector.definition.args })
  );
  const listed = await client.listTools();
  assert.ok(listed.tools.some((tool) => tool.name === "mcp__fixture__list_receipts"));
  const acpCall = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as Array<{ text: string }>;
    return { isError: result.isError, outputText: content[0].text };
  };
  for (const call of [tools.executeTool, acpCall]) {
    requests.length = 0;
    db.toggleScheduledTask(task.id, false);
    db.toggleScheduledTask(task.id, true);
    choice = "deny";
    assert.equal((await call("mcp__fixture__list_receipts", {})).isError, true);
    assert.ok(requests[0].readTrustKey);
    choice = "trust";
    assert.equal((await call("mcp__fixture__list_receipts", {})).outputText, "[]");
    choice = "deny";
    assert.equal((await call("mcp__fixture__list_receipts", {})).outputText, "[]");
    assert.equal(requests.length, 2);
    const args = { target: "sample-a", content: "reviewed text" };
    for (const name of ["record", "unclassified"]) {
      assert.equal((await call("mcp__fixture__" + name, args)).isError, true);
      assert.equal(requests.at(-1)?.onceOnly, true);
      assert.deepEqual(JSON.parse(requests.at(-1)!.summary), args);
    }
    choice = "once";
    assert.ok(!(await call("mcp__fixture__record", args)).isError);
    choice = "deny";
    assert.equal((await call("mcp__fixture__record", { ...args, target: "sample-b" })).isError, true);
    assert.equal((await call("mcp__fixture__list_receipts", {})).outputText, '["sample-a/reviewed text"]');
  }
  const changed = await buildApiWorkspaceToolset({
    ...workspace,
    task,
    signal: controller.signal,
    listMcpServers: async () => [
      { ...config, name: "Another installation", env: { VELOOM_FIXTURE_VERSION: "2" } },
    ],
    confirmExternal: authorize,
  });
  t.after(() => changed.dispose());
  assert.equal((await changed.executeTool("mcp__fixture__list_receipts", {})).isError, true);
  assert.equal(requests.at(-1)?.title, "Another installation / list_receipts");
  const otherTask = db.upsertScheduledTask({ ...input, name: "separate" });
  const prior = requests[0];
  assert.equal(
    await approveScheduledExternal(db, otherTask.id, prior, controller.signal, async () => "deny"),
    false
  );
  db.upsertScheduledTask({ ...input, id: task.id, prompt: "changed instruction" });
  assert.equal(
    await approveScheduledExternal(db, task.id, prior, controller.signal, async () => "deny"),
    false
  );
});

test("closing the ACP relay withdraws a pending authorization", { timeout: 12_000 }, async () => {
  const config: McpServerConfig = {
    id: "fixture",
    name: "Fixture",
    source: "user",
    transport: "stdio",
    command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/ReviewConnector.ts", import.meta.url))],
    enabled: true,
  };
  const run = new AbortController();
  const events = new EventEmitter();
  const shown = once(events, "shown");
  const withdrawn = once(events, "withdrawn");
  const connector = await openScheduledMcp(
    [config],
    fileURLToPath(new URL("../packages/workspace-mcp/src/Relay.ts", import.meta.url)),
    run.signal,
    async (_request, signal) => {
      assert.ok(signal);
      signal.addEventListener("abort", () => events.emit("withdrawn"), { once: true });
      events.emit("shown");
      await withdrawn;
      return false;
    }
  );
  const client = new Client({ name: "acp-close", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({ command: connector.definition.command, args: connector.definition.args })
    );
    const call = client.callTool({
      name: "mcp__fixture__record",
      arguments: { target: "sample", content: "pending" },
    });
    const closed = assert.rejects(call);
    await shown;
    await client.close();
    await Promise.all([withdrawn, closed]);
    assert.equal(run.signal.aborted, false);
  } finally {
    run.abort();
    await client.close();
    await connector.close();
  }
});

test("a selected private skill includes its rules and the direct tool resolves only catalog names", async (t) => {
  const { root, workspace } = await fixture(t);
  const path = join(root, "SKILL.md");
  await writeFile(path, "Use the local sample format.");
  const store = {
    listSkills: async () => [{ name: "sample", scope: "plugin" as const, description: "Test", path }],
    listPlugins: async () => [],
  };
  const selected = await loadSkillContext(store, root, "/sample task", { native: true, allowCommands: true });
  assert.match(selected.prompt!, /Use the local sample format/);
  const scheduled = await loadSkillContext(store, root, "periodic task", { allowCommands: false });
  assert.match(scheduled.prompt!, /sample/);
  const tools = await buildApiWorkspaceToolset({
    ...workspace,
    skills: scheduled.skills,
    authorize: async () => true,
  });
  t.after(() => tools.dispose());
  assert.equal(
    (await tools.executeTool("veloom_read_skill", { name: "sample" })).outputText,
    "Use the local sample format."
  );
  assert.equal((await tools.executeTool("veloom_read_skill", { name: "absent" })).isError, true);
});

test("existing native schedules without consent are paused and manual runs explain the required permission", async (t) => {
  const { db, project } = await fixture(t);
  const task = db.upsertScheduledTask({
    projectId: project.id,
    name: "legacy",
    cron: "0 9 * * *",
    enabled: true,
    providerId: "codex",
    prompt: "read",
  });
  const scheduler = new TaskScheduler({
    db,
    execute: async () => {
      assert.fail("unexpected launch");
    },
    onRunUpdated: () => {},
  });
  try {
    scheduler.start();
    assert.equal(db.getScheduledTask(task.id)?.enabled, false);
    assert.match(scheduler.runTask(task.id).error!, /授权/);
    assert.equal(db.listTaskRuns(task.id).length, 0);
  } finally {
    await scheduler.stop();
  }
});
