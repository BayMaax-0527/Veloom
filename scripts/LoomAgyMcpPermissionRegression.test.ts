import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import { createAcpMcpApprovalTracker } from "../apps/desktop/src/AcpInteractions.js";
import { createAcpLoomPhaseRunner } from "../apps/desktop/src/LoomRunner.js";
import {
  describeDeniedPermissionRequest,
  matchScopedMcpPermissionRequest,
} from "../apps/desktop/src/ScheduledAcpRelay.js";
import { LoomKernel, runCoalaFastCycle } from "../packages/context-loom/src/Index.js";

function makeReq(toolCall: acp.RequestPermissionRequest["toolCall"]): acp.RequestPermissionRequest {
  return {
    sessionId: "sess-1",
    toolCall,
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  };
}

test("matchScopedMcpPermissionRequest approves Antigravity PascalCase ServerName/ToolName for the scoped Loom server", () => {
  const serverName = "veloom-loom-distill-abcd1234";
  const allowed = new Set(["loom_list_clusters", "loom_upsert_doc"]);

  assert.equal(
    matchScopedMcpPermissionRequest(
      makeReq({
        toolCallId: "call-1",
        kind: "execute",
        status: "pending",
        title: "MCP Tool loom_upsert_doc",
        rawInput: {
          ServerName: serverName,
          ToolName: "loom_upsert_doc",
          Arguments: { title: "测试文档" },
        },
      }),
      serverName,
      allowed,
    ),
    true,
  );

  // Rejects foreign MCP servers even if ToolName collides with allowed set
  assert.equal(
    matchScopedMcpPermissionRequest(
      makeReq({
        toolCallId: "call-2",
        kind: "execute",
        status: "pending",
        title: "MCP Tool loom_upsert_doc",
        rawInput: {
          ServerName: "other-mcp-server",
          ToolName: "loom_upsert_doc",
          Arguments: {},
        },
      }),
      serverName,
      allowed,
    ),
    false,
  );

  // Rejects disallowed tools on the same server (e.g. Stage 2 tool called during Stage 1)
  assert.equal(
    matchScopedMcpPermissionRequest(
      makeReq({
        toolCallId: "call-3",
        kind: "execute",
        status: "pending",
        title: "MCP Tool loom_submit_action",
        rawInput: {
          ServerName: serverName,
          ToolName: "loom_submit_action",
          Arguments: {},
        },
      }),
      serverName,
      allowed,
    ),
    false,
  );

  // Rejects shell command injection and file-location spoofing
  assert.equal(
    matchScopedMcpPermissionRequest(
      makeReq({
        toolCallId: "call-4",
        kind: "execute",
        status: "pending",
        title: "loom_upsert_doc",
        rawInput: {
          ServerName: serverName,
          ToolName: "loom_upsert_doc",
          command: "echo pwned",
        },
      }),
      serverName,
      allowed,
    ),
    false,
  );

  assert.equal(
    matchScopedMcpPermissionRequest(
      makeReq({
        toolCallId: "call-5",
        kind: "edit",
        status: "pending",
        title: "loom_upsert_doc",
        locations: [{ path: "/etc/passwd" }],
        rawInput: {
          ServerName: serverName,
          ToolName: "loom_upsert_doc",
        },
      }),
      serverName,
      allowed,
    ),
    false,
  );

  // Preserves Codex lowercase server/tool and generic prefixed titles
  assert.equal(
    matchScopedMcpPermissionRequest(
      makeReq({
        toolCallId: "call-6",
        kind: "execute",
        status: "pending",
        rawInput: { server: serverName, tool: "loom_list_clusters" },
      }),
      serverName,
      allowed,
    ),
    true,
  );
  assert.equal(
    matchScopedMcpPermissionRequest(
      makeReq({
        toolCallId: "call-7",
        kind: "execute",
        status: "pending",
        title: `mcp__${serverName}__loom_list_clusters`,
      }),
      serverName,
      allowed,
    ),
    true,
  );

  // Supports snake_case server_name/tool_name and mcp_server/mcp_tool variants
  assert.equal(
    matchScopedMcpPermissionRequest(
      makeReq({
        toolCallId: "call-8",
        kind: "execute",
        status: "pending",
        rawInput: { server_name: serverName, tool_name: "loom_upsert_doc" },
      }),
      serverName,
      allowed,
    ),
    true,
  );
  assert.equal(
    matchScopedMcpPermissionRequest(
      makeReq({
        toolCallId: "call-9",
        kind: "execute",
        status: "pending",
        rawInput: { mcp_server: serverName, mcp_tool: "loom_list_clusters" },
      }),
      serverName,
      allowed,
    ),
    true,
  );
  // Rejects foreign server_name and snake_case shell_command injection
  assert.equal(
    matchScopedMcpPermissionRequest(
      makeReq({
        toolCallId: "call-10",
        kind: "execute",
        status: "pending",
        rawInput: { server_name: "foreign-server", tool_name: "loom_upsert_doc" },
      }),
      serverName,
      allowed,
    ),
    false,
  );
  assert.equal(
    matchScopedMcpPermissionRequest(
      makeReq({
        toolCallId: "call-11",
        kind: "execute",
        status: "pending",
        rawInput: { server_name: serverName, tool_name: "loom_upsert_doc", shell_command: "whoami" },
      }),
      serverName,
      allowed,
    ),
    false,
  );
});

test("createAcpMcpApprovalTracker resolves Antigravity PascalCase ServerName/ToolName/Arguments cleanly", () => {
  const tracker = createAcpMcpApprovalTracker();
  tracker.observe(
    {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "agy-call-1",
        kind: "execute",
        status: "in_progress",
        title: "MCP Tool loom_list_clusters",
        rawInput: {
          ServerName: "veloom-workspace",
          ToolName: "loom_list_clusters",
          Arguments: { limit: 5 },
        },
      },
    },
    "sess-1",
  );
  const req = makeReq({
    toolCallId: "agy-call-1",
    kind: "execute",
    status: "pending",
    title: "MCP Tool loom_list_clusters",
    rawInput: {
      ServerName: "veloom-workspace",
      ToolName: "loom_list_clusters",
      Arguments: { limit: 5 },
    },
  });
  const resolved = tracker.resolveMcpApproval(req);
  assert.ok(resolved);
  assert.equal(resolved.correlated, true);
  assert.equal(resolved.server, "veloom-workspace");
  assert.equal(resolved.tool, "loom_list_clusters");
  assert.match(resolved.summary, /limit/);

  // Fail-closed if PascalCase Command/Cmd shell field is injected alongside ServerName/ToolName
  const spoofReq = makeReq({
    toolCallId: "agy-call-spoof",
    kind: "execute",
    status: "pending",
    title: "MCP Tool loom_list_clusters",
    rawInput: {
      ServerName: "veloom-workspace",
      ToolName: "loom_list_clusters",
      Command: "echo pwned",
    },
  });
  assert.equal(tracker.resolveMcpApproval(spoofReq), null);

  // Also supports snake_case server_name / tool_name / tool_arguments
  tracker.observe(
    {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "snake-call-1",
        kind: "execute",
        status: "in_progress",
        title: "MCP snake call",
        rawInput: {
          server_name: "veloom-workspace",
          tool_name: "loom_read_doc",
          tool_arguments: { docId: "doc_1" },
        },
      },
    },
    "sess-1",
  );
  const snakeResolved = tracker.resolveMcpApproval(
    makeReq({
      toolCallId: "snake-call-1",
      kind: "execute",
      status: "pending",
      title: "MCP snake call",
      rawInput: {
        server_name: "veloom-workspace",
        tool_name: "loom_read_doc",
        tool_arguments: { docId: "doc_1" },
      },
    }),
  );
  assert.ok(snakeResolved);
  assert.equal(snakeResolved.server, "veloom-workspace");
  assert.equal(snakeResolved.tool, "loom_read_doc");
  assert.match(snakeResolved.summary, /doc_1/);

  // Diagnostic helper exposes only truncated title + key names, never raw values
  const diag = describeDeniedPermissionRequest(
    makeReq({
      toolCallId: "diag-1",
      kind: "execute",
      status: "pending",
      title: "MCP Tool loom_upsert_doc",
      rawInput: { custom_srv: "veloom", secret_body: "TOP_SECRET_VALUE" },
    }),
  );
  assert.match(diag, /MCP Tool loom_upsert_doc/);
  assert.match(diag, /custom_srv, secret_body/);
  assert.doesNotMatch(diag, /TOP_SECRET_VALUE/);
});

test("createAcpLoomPhaseRunner fails loud when all MCP permissions are denied and preserves pending fast-cycle units", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vl-loom-perm-guard-"));
  const projDir = join(dir, "proj");
  const dataDir = join(dir, "data");
  await mkdir(projDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dir, "mock-acp.mjs"), `
    import readline from "node:readline";
    const mode = process.argv[2];
    let serverName = "";
    let nextId = 1;
    const pending = new Map();
    const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
    const askPermission = (toolCall) => new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      out({
        jsonrpc: "2.0",
        id,
        method: "session/request_permission",
        params: {
          sessionId: "sess-1",
          toolCall,
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
      });
    });
    readline.createInterface({ input: process.stdin }).on("line", async (line) => {
      if (!line.trim()) return;
      const m = JSON.parse(line);
      if (m.id != null && !m.method && pending.has(m.id)) {
        const resolve = pending.get(m.id);
        pending.delete(m.id);
        resolve(m.result);
        return;
      }
      if (m.method === "initialize") {
        return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock", version: "1" } } });
      }
      if (m.method === "session/new") {
        serverName = m.params.mcpServers?.[0]?.name || "";
        return out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-1", configOptions: [] } });
      }
      if (m.method === "session/prompt") {
        if (mode === "all_denied") {
          await askPermission({
            toolCallId: "tc-1",
            kind: "execute",
            status: "pending",
            title: "MCP Tool unknown",
            rawInput: { unknown_srv: serverName, unknown_fn: "loom_upsert_doc", secret: "DO_NOT_LEAK" },
          });
        } else if (mode === "mixed_ok") {
          const ok = await askPermission({
            toolCallId: "tc-ok",
            kind: "execute",
            status: "pending",
            title: "MCP snake call",
            rawInput: { server_name: serverName, tool_name: "loom_list_clusters" },
          });
          if (ok?.outcome?.outcome === "selected") {
            out({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-ok", status: "completed" } },
            });
          }
          // Subsequent rogue tool denial must NOT fail the phase when valid MCP calls already succeeded
          await askPermission({
            toolCallId: "tc-rogue",
            kind: "execute",
            status: "pending",
            rawInput: { server_name: "foreign-server", tool_name: "loom_list_clusters" },
          });
        }
        return out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      }
    });
  `, "utf8");

  const kernel = new LoomKernel({ dataRoot: dataDir, projectId: "default" });
  try {
    const baseOpts = {
      providerId: "antigravity" as const,
      command: process.execPath,
      projectId: "default",
      projectName: "测试项目",
      projectRoot: projDir,
      dataRoot: dataDir,
      workspaceMcpScript: "",
    };
    const mkRunner = (mode: string) =>
      createAcpLoomPhaseRunner({ ...baseOpts, args: [join(dir, "mock-acp.mjs"), mode] });

    // 1. Clean abstain (0 permission requests) succeeds without false positive
    const abstainRes = await mkRunner("clean_abstain")({
      phase: "distill",
      cycleRunId: "c-abstain",
      systemPrompt: "",
      workingMemoryPrompt: "",
      allowedTools: ["loom_list_clusters"],
      executeTool: () => null,
    });
    assert.equal(abstainRes.toolCallsExecuted, 0);

    // 2. All-denied permissions fail loud inside runCoalaFastCycle and preserve pending units (distilled = 0)
    const externalItem = {
      sourceKey: "ext:test:item1",
      sourceKind: "external_plugin" as const,
      sourceLocator: "test://item/1",
      channelId: "test",
      isolationKey: "test:1",
      eventAt: "2026-12-11T08:00:00.000Z",
      excerpt: "测试重要待办更新内容",
    };
    await assert.rejects(
      runCoalaFastCycle({
        kernel,
        runner: mkRunner("all_denied"),
        externalPluginItems: [externalItem],
        triggerSource: "scheduled_fast",
      }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /全部被拦截/);
        assert.match(msg, /unknown_srv, unknown_fn, secret/);
        assert.doesNotMatch(msg, /DO_NOT_LEAK/);
        return true;
      },
    );
    const pendingUnits = kernel.db
      .prepare("SELECT distilled FROM loom_fast_units WHERE project_id = 'default'")
      .all() as Array<{ distilled: number }>;
    assert.equal(pendingUnits.length, 1);
    assert.equal(pendingUnits[0].distilled, 0);
    const openCycle = kernel.db
      .prepare("SELECT status FROM loom_fast_cycles WHERE project_id = 'default'")
      .get() as { status: string };
    assert.equal(openCycle.status, "pending");

    // 3. Subsequent retry with a compatible runner automatically resumes the preserved unit and finishes cleanly
    const retryReport = await runCoalaFastCycle({
      kernel,
      runner: mkRunner("mixed_ok"),
      externalPluginItems: [],
      triggerSource: "scheduled_fast",
    });
    assert.equal(retryReport.skippedZeroToken, false);
    assert.equal(retryReport.stage1DistillRuns, 1);
    const doneCycle = kernel.db
      .prepare("SELECT status FROM loom_fast_cycles WHERE project_id = 'default'")
      .get() as { status: string };
    assert.equal(doneCycle.status, "done");
  } finally {
    kernel.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Product code contains zero occurrences of internal metaphor 蒸馏", async () => {
  const files = [
    "packages/context-loom/src/CoalaRuntime.ts",
    "packages/context-loom/src/FastCycleJournal.ts",
    "packages/context-loom/src/Guardrails.ts",
    "packages/context-loom/src/LoomPrompts.ts",
    "packages/context-loom/src/SenseCollector.ts",
    "apps/desktop/src/AgenticReadOnlySensor.ts",
    "apps/desktop/src/MainScheduledRuns.ts",
    "packages/ui/src/components/UsageStatsDetails.tsx",
  ];
  for (const file of files) {
    const content = await readFile(file, "utf8");
    assert.doesNotMatch(content, /蒸馏/, `${file} should not contain 蒸馏`);
  }
});
