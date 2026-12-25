import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { scanAntigravityPluginsFallback } from "../apps/desktop/src/ProviderMentionHelpers.js";
import { inspectAntigravityPlugin } from "../apps/desktop/src/PluginMarketplaceCommon.js";
import { managedCliBinDirs } from "../apps/desktop/src/ManagedConnectorCli.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { openDesktopMcp, openScheduledMcp } from "../apps/desktop/src/ScheduledMcp.js";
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
    new StdioClientTransport({
      command: connector.definition.command,
      args: connector.definition.args,
      env: Object.fromEntries(connector.definition.env.map((e) => [e.name, e.value])),
    })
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
      new StdioClientTransport({
        command: connector.definition.command,
        args: connector.definition.args,
        env: Object.fromEntries(connector.definition.env.map((e) => [e.name, e.value])),
      })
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

test("interactive ACP uses the current approval for each call, disambiguates instances and discards late decisions", async (t) => {
  const { root } = await fixture(t);
  const session = new AbortController();
  let turn: AbortController | undefined;
  const record: ToolPermission[] = [];
  let accept = false;
  let pending: (() => void) | undefined;
  const source = (id: string): McpServerConfig => ({
    id,
    name: "Amber",
    enabled: true,
    source: "user",
    transport: "stdio",
    command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/ReviewConnector.ts", import.meta.url))],
  });
  const relay = await openDesktopMcp(
    [source("one"), source("two"), { ...source("missing"), command: join(root, "missing") }],
    fileURLToPath(new URL("../packages/workspace-mcp/src/Relay.ts", import.meta.url)),
    session.signal,
    {
      scheduled: false,
      currentTurn: () =>
        turn && {
          signal: turn.signal,
          authorize: async (r, signal) => {
            record.push(r);
            if (pending) {
              const start = pending;
              pending = undefined;
              const abort = once(signal!, "abort");
              start();
              await abort;
              return true;
            }
            return accept || Boolean(r.isReadOnly);
          },
        },
    }
  );
  const client = new Client({ name: "interactive", version: "1" });
  t.after(async () => {
    session.abort();
    await client.close();
    await relay.close();
  });
  assert.ok(relay.warnings[0].includes("missing"));
  assert.ok(!JSON.stringify(relay.definition).includes("ReviewConnector"));
  await client.connect(
    new StdioClientTransport({
      command: relay.definition.command,
      args: relay.definition.args,
      env: Object.fromEntries(relay.definition.env.map((e) => [e.name, e.value])),
    })
  );
  const { tools } = await client.listTools();
  assert.equal(tools.length, 6);
  const call = async (id: string, name = "record", content = "data") => {
    const result = await client.callTool({
      name: "mcp__" + id + "__" + name,
      arguments: name === "list_receipts" ? {} : { target: id, content },
    });
    return { failed: !!result.isError, text: (result.content as { text: string }[])[0].text };
  };
  assert.equal((await call("one")).failed, true);
  assert.equal(record.length, 0);
  turn = new AbortController();
  assert.equal((await call("one", "unclassified")).failed, true);
  assert.equal(record[0].onceOnly, true);
  assert.equal(record[0].isReadOnly, false);
  accept = true;
  assert.equal((await call("one")).failed, false);
  accept = false;
  assert.equal((await call("one")).failed, true);
  assert.equal((await call("two")).failed, true);
  assert.notEqual(record[2].title, record[3].title);
  assert.notEqual(record[2].permKey, record[3].permKey);
  for (const reason of [new Error("cancelled"), new DOMException("timeout", "TimeoutError")]) {
    const requested = new Promise<void>((r) => {
      pending = r;
    });
    const late = call("two", "record", "must never arrive");
    await requested;
    turn.abort(reason);
    turn = new AbortController();
    assert.equal((await late).failed, true);
  }
  assert.equal((await call("one", "list_receipts")).text, '["one/data"]');
  assert.equal((await call("two", "list_receipts")).text, "[]");
  session.abort();
  assert.equal((await call("one")).failed, true);
});

test("Antigravity fallback keeps mixed CLI, skill and MCP capabilities and ignores disabled plugins", async (t) => {
  const { root } = await fixture(t);
  const config = join(root, ".gemini", "config");
  const dir = join(config, "plugins", "mixed");
  const skill = join(dir, "skills", "tool");
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "---\nname: tool\ndescription: inspect\n---\n");
  await writeFile(join(dir, "plugin.json"), JSON.stringify({ name: "mixed" }));
  for (const file of ["mcp_config.json", "auth.json", "binaries.json"])
    await writeFile(join(dir, file), "{}");
  const installed = await inspectAntigravityPlugin(dir);
  assert.deepEqual(installed.capabilityLabels, ["Skill", "MCP", "CLI", "Antigravity 托管授权"]);
  const [mention] = await scanAntigravityPluginsFallback(root);
  assert.deepEqual(mention.capabilities, ["skill", "mcp", "cli"]);
  assert.deepEqual(mention.skillNames, ["tool"]);
  await writeFile(join(config, "config.json"), JSON.stringify({ plugins: { mixed: { enabled: false } } }));
  assert.deepEqual(await scanAntigravityPluginsFallback(root), []);
});

test("importing an engine-only bundle preserves skill, CLI and MCP scope after restart", async (t) => {
  const { root } = await fixture(t);
  const folder = join(root, "bundle");
  const skills = join(folder, "skills", "scopeexample");
  await mkdir(skills, { recursive: true });
  await writeFile(
    join(skills, "SKILL.md"),
    "---\nname: scopeexample\ndescription: example\n---\nScoped instructions"
  );
  const file = join(folder, "plugin.json");
  const manifest = {
    id: "scope.demo",
    name: "Scope example",
    version: "1",
    engineScope: "codex",
    defaultEnabled: true,
    skills: ["skills/scopeexample"],
    cli: { command: "test-scoped-cli" },
    mcpServers: [{ id: "mytool", name: "test", command: process.execPath }],
  };
  await writeFile(file, JSON.stringify(manifest));
  const createStore = () => new ConfigStore(join(root, "cfg"), join(root, "bundled"));
  const store = createStore();
  await store.importPluginFromDir(folder);
  await store.togglePlugin(manifest.id, true);
  const after = createStore();
  assert.equal((await after.listPlugins()).find((p) => p.id === manifest.id)?.engineScope, "codex");
  for (const providerId of ["api:test", "antigravity", "veloom", "codex"]) {
    const expected = providerId === "codex";
    const data = await loadSkillContext(after, root, "/scopeexample", { providerId, allowCommands: true });
    assert.equal(
      data.skills.some((s) => s.name === "scopeexample"),
      expected
    );
    assert.equal(Boolean(data.prompt?.includes("Scoped instructions")), expected);
    assert.equal(Boolean(data.prompt?.includes("test-scoped-cli")), expected);
    for (const servers of [
      await after.listMcpServers(providerId),
      await after.listMcpServersWithAuth(providerId),
      await after.listMcpServersForRead(undefined, providerId),
    ])
      assert.equal(
        servers.some((s) => s.id === "plugin:scope.demo:mytool"),
        expected
      );
  }
  await after.togglePlugin(manifest.id, false);
  assert.equal((await after.listMcpServersWithAuth("codex")).length, 0);
  await writeFile(file, JSON.stringify({ ...manifest, id: "scope.bad", engineScope: "typo" }));
  await assert.rejects(store.importPluginFromDir(folder), /engineScope/);
});

test("managed CLI resolves before a homonym only while the registered connector is enabled", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX fixture");
  const { root, workspace } = await fixture(t);
  const bin = join(root, "plugin-cli-runtime", "packages", "feishu", "node_modules", ".bin");
  const system = join(root, "system");
  async function script(dir: string, out: string) {
    await mkdir(dir, { recursive: true });
    const file = join(dir, "lark-cli");
    await writeFile(file, "#!/bin/sh\necho " + out + "\n");
    await chmod(file, 0o755);
  }
  await script(system, "other");
  const plugin = {
    id: "veloom.connector.feishu",
    name: "test",
    cli: { command: "lark-cli" },
    enabled: true,
  } as import("../packages/shared/src/Types.js").PluginManifest;
  assert.deepEqual(managedCliBinDirs(root, [plugin]), []);
  await script(bin, "managed");
  const run = async (enabled: boolean) => {
    const ws = await buildApiWorkspaceToolset({
      ...workspace,
      dataDir: root,
      cliPlugins: [{ ...plugin, enabled }],
      runtimeEnv: { extraPathDirs: [system], customVars: {} },
      authorize: async () => true,
    });
    try {
      return await ws.executeTool("veloom_run_command", { command: "lark-cli --version" });
    } finally {
      await ws.dispose();
    }
  };
  assert.match((await run(true)).outputText, /managed/);
  assert.match((await run(false)).outputText, /other/);
  await script(bin, "upgraded");
  assert.match((await run(true)).outputText, /upgraded/);
});
