import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { openOfficeWriteApproval } from "@veloom/workspace-mcp/OfficeWriteApproval.js";

test("ACP replication: desktop bridge forwards typed tool parameters only for declared capabilities and unrestricted turns", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "VeloomBridge"));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const grants = join(root, "Grants.json");
  await writeFile(grants, JSON.stringify({ paths: [], scopes: {}, turnId: "open" }));
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const bridge = await openOfficeWriteApproval(
    async () => false,
    undefined,
    undefined,
    async (name, args, signal) => {
      assert.ok(!signal.aborted);
      calls.push({ name, args });
      return { outputText: JSON.stringify({ name, args }), isError: args.jobId === "expired" };
    }
  );
  t.after(() => bridge.close());
  const connect = async (caps: string, phase = "") => {
    const client = new Client({ name: "VeloomBridgeTest", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        "--import",
        "tsx",
        fileURLToPath(new URL("../packages/workspace-mcp/src/Server.ts", import.meta.url)),
      ],
      env: {
        PATH: process.env.PATH ?? "",
        VELOOM_PROJECT_ROOT: root,
        VELOOM_OFFICE_APPROVAL_SOCKET: bridge.endpoint,
        VELOOM_AUTHORIZED_PATHS_FILE: grants,
        VELOOM_HOST_TOOLS: caps,
        VELOOM_LOOM_PHASE: phase,
      },
    });
    await client.connect(transport);
    t.after(() => client.close());
    const { tools } = await client.listTools();
    return { client, names: tools.map((tool) => tool.name) };
  };
  const caps = "skill,python,jobs,skill_save";
  const tools: { name: string; arguments: Record<string, unknown> }[] = [
    {
      name: "veloom_run_python",
      arguments: {
        action: "run",
        code: "print(42)",
        args: ["A.xls", "/B/明细.xlsx"],
        label: "部门明细",
        timeoutMs: 5000,
      },
    },
    { name: "veloom_run_python", arguments: { action: "install_packages", packages: ["xlrd"] } },
    { name: "veloom_job_list", arguments: {} },
    {
      name: "veloom_job_output",
      arguments: { jobId: "jan", offset: 0, maxBytes: 4096, wait: true, timeoutSec: 8 },
    },
    { name: "veloom_job_kill", arguments: { jobId: "jan" } },
    {
      name: "veloom_save_personal_skill",
      arguments: {
        name: "月度 分析",
        description: "部门月报",
        stepsMarkdown: "按用户指定口径进行抵销并汇总形成月报。",
        mode: "update",
        kind: "replication",
        overwriteManagedId: "managed",
        shards: [{ name: "dept_pnl", title: "分部收支", contentMarkdown: "内部交易逐笔抵销。" }],
        removeShards: ["legacy"],
        stageOnly: true,
        targetFormat: "xlsx",
      },
    },
    { name: "veloom_read_skill", arguments: { name: "月度 分析" } },
    { name: "veloom_read_skill", arguments: { name: "月度 分析", shard: "dept_pnl" } },
  ];
  const { client, names } = await connect(caps);
  for (const req of tools) {
    assert.ok(names.includes(req.name));
    const result = await client.callTool(req);
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.deepEqual(calls.at(-1), { name: req.name, args: req.arguments });
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(calls.at(-1)) }]);
  }
  // A complete 1,216 KiB draft cannot fit the 512 KiB socket request. Each
  // staged call must arrive unaltered, including multibyte content at the limit.
  const save = (args: Record<string, unknown>) =>
    client.callTool({ name: "veloom_save_personal_skill", arguments: args });
  const outline = "A".repeat(64 * 1024);
  const shards = Array.from({ length: 24 }, (_, i) => ({
    name: "section_" + i,
    contentMarkdown: "财".repeat(16 * 1024),
  }));
  const count = calls.length;
  for (const invalid of [
    { stepsMarkdown: outline + "x" },
    { shards: [{ name: "dept", contentMarkdown: shards[0].contentMarkdown + "x" }] },
    { shards: [{ name: "../dept", contentMarkdown: "test" }] },
    { removeShards: ["../dept"] },
    { removeShards: Array.from({ length: 25 }, (_, i) => "section_" + i) },
  ])
    assert.equal((await save(invalid)).isError, true);
  const oversized = await save({ stageOnly: true, shards });
  assert.equal(oversized.isError, true);
  assert.match(JSON.stringify(oversized.content), /stageOnly/);
  assert.equal(calls.length, count);
  const first = {
    name: "Annual",
    description: "Annual consolidation",
    stepsMarkdown: outline,
    mode: "create",
    stageOnly: true,
  };
  assert.ok(!(await save(first)).isError);
  assert.deepEqual(calls.at(-1)?.args, first);
  for (let i = 0; i < shards.length; i += 6) {
    const batch = { shards: shards.slice(i, i + 6), stageOnly: true };
    assert.ok(!(await save(batch)).isError);
    assert.deepEqual(calls.at(-1)?.args, batch);
  }
  assert.ok(!(await save({})).isError);
  assert.deepEqual(calls.at(-1)?.args, {});
  // A denied host response must remain an MCP error, never a successful text result.
  const expired = await client.callTool({ name: "veloom_job_output", arguments: { jobId: "expired" } });
  assert.equal(expired.isError, true);
  const before = calls.length;
  const bad = await client.callTool({
    name: "veloom_read_skill",
    arguments: { name: "月度 分析", shard: "../secret" },
  });
  assert.equal(bad.isError, true);
  await writeFile(
    grants,
    JSON.stringify({
      paths: [],
      scopes: { map: { revision: "v", allowedNodeIds: ["n"] } },
      turnId: "restricted",
    })
  );
  for (const req of tools.filter((t) => t.name !== "veloom_read_skill")) {
    const blocked = await client.callTool(req);
    assert.equal(blocked.isError, true, req.name);
  }
  assert.equal(calls.length, before);
  // Missing grants and isolated background work must not silently inherit interactive capabilities.
  const limited = await connect("skill,pdf_read");
  const background = await connect(caps, "chat_read");
  for (const { name } of tools) {
    assert.equal(limited.names.includes(name), name === "veloom_read_skill");
    assert.ok(!background.names.includes(name));
  }
});
