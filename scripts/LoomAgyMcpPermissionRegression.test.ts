import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import { createAcpMcpApprovalTracker } from "../apps/desktop/src/AcpInteractions.js";
import {
  describeDeniedPermissionRequest,
  matchScopedMcpPermissionRequest,
} from "../apps/desktop/src/ScheduledAcpRelay.js";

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
      allowed
    ),
    true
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
      allowed
    ),
    false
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
      allowed
    ),
    false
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
      allowed
    ),
    false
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
      allowed
    ),
    false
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
      allowed
    ),
    true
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
      allowed
    ),
    true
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
      allowed
    ),
    true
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
      allowed
    ),
    true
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
      allowed
    ),
    false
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
      allowed
    ),
    false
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
    "sess-1"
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
    "sess-1"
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
    })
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
    })
  );
  assert.match(diag, /MCP Tool loom_upsert_doc/);
  assert.match(diag, /custom_srv, secret_body/);
  assert.doesNotMatch(diag, /TOP_SECRET_VALUE/);
});

test("Product code contains zero occurrences of internal metaphor 蒸馏", async () => {
  const files = [
    "packages/context-loom/src/lite/LoomUnderstand.ts",
    "packages/context-loom/src/core/Database.ts",
    "apps/desktop/src/MainScheduledRuns.ts",
    "packages/ui/src/components/UsageStatsDetails.tsx",
  ];
  for (const file of files) {
    const content = await readFile(file, "utf8");
    assert.doesNotMatch(content, /蒸馏/, `${file} should not contain 蒸馏`);
  }
});
