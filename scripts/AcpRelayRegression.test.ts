import assert from "node:assert/strict";
import { test } from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import { createScheduledAcpRelayGuard } from "../apps/desktop/src/ScheduledAcpRelay.js";

const sessionId = "scheduled-session";
const relay = "veloom-relay-this-run";
const tool = "mcp__example__list";
const cancelled = { outcome: { outcome: "cancelled" } };
const allowed = { outcome: { outcome: "selected", optionId: "allow_once" } };

function boundGuard(providerId = "codex") {
  const guard = createScheduledAcpRelayGuard(providerId);
  guard.bind(sessionId, relay, [tool]);
  return guard;
}

// Wire shapes emitted by McpToolReporter and ElicitationReporter in codex-acp.
type Start = Extract<acp.SessionUpdate, { sessionUpdate: "tool_call" }>;
function start(id: string, overrides: Partial<Start> = {}): acp.SessionNotification {
  return {
    sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId: id,
      kind: "execute",
      status: "in_progress",
      title: `mcp.${relay}.${tool}`,
      rawInput: { server: relay, tool, arguments: { filter: "x".repeat(1024) } },
      _meta: { is_mcp_tool_call: true },
      ...overrides,
    },
  };
}

function preflight(id: string): acp.RequestPermissionRequest {
  return {
    sessionId,
    toolCall: { toolCallId: id, kind: "execute", status: "pending" },
    _meta: { is_mcp_tool_approval: true },
    options: [
      { optionId: "allow_session", kind: "allow_always", name: "Allow for this session" },
      { optionId: "allow_once", kind: "allow_once", name: "Allow" },
      { optionId: "cancel", kind: "reject_once", name: "Cancel" },
    ],
  };
}

test("a scheduled Codex relay can pass the correlated preflight once without command permission", () => {
  const guard = boundGuard();
  guard.observe(start("a"));
  guard.observe({
    sessionId,
    update: { sessionUpdate: "tool_call_update", toolCallId: "a", _meta: { mcp_output_delta: {} } },
  });
  assert.deepEqual(guard.permission(preflight("a")), allowed);
  assert.deepEqual(guard.permission(preflight("a")), cancelled);
  guard.observe(start("a"));
  assert.deepEqual(guard.permission(preflight("a")), cancelled);

  guard.observe(start("b"));
  assert.deepEqual(guard.permission(preflight("b")), allowed);
});

test("a native preflight requires both Codex markers and the registered server, tool, call and session", () => {
  const guard = boundGuard();
  for (const fields of [
    { rawInput: { server: "previous-run", tool } },
    { rawInput: { server: relay, tool: "undeclared" } },
    { rawInput: { arguments: { server: relay, tool } } },
    { _meta: null },
    { kind: "other" as const },
  ]) {
    const isolated = boundGuard();
    isolated.observe(start("a", fields));
    assert.deepEqual(isolated.permission(preflight("a")), cancelled);
  }
  guard.observe({ ...start("other-session"), sessionId: "elsewhere" });
  assert.deepEqual(guard.permission(preflight("other-session")), cancelled);
  guard.observe(start("a"));
  assert.deepEqual(guard.permission({ ...preflight("a"), sessionId: "elsewhere" }), cancelled);
  assert.deepEqual(guard.permission(preflight("not-the-call")), cancelled);
  assert.deepEqual(guard.permission({ ...preflight("a"), _meta: null }), cancelled);
  assert.deepEqual(guard.permission(preflight("a")), cancelled);

  const unbound = createScheduledAcpRelayGuard("codex");
  unbound.observe(start("a"));
  assert.deepEqual(unbound.permission(preflight("a")), cancelled);

  // Non-Codex ACP providers (e.g. antigravity / opencode / gemini) also support scheduled relay preflight
  // when properly bound, and remain fail-closed when unbound or unregistered.
  const otherProvider = boundGuard("antigravity");
  otherProvider.observe(start("a"));
  assert.deepEqual(otherProvider.permission(preflight("a")), allowed);
  assert.deepEqual(otherProvider.permission(preflight("unregistered")), cancelled);
});

test("standalone, ambiguous, terminal or changed calls cannot authorize a relay preflight", () => {
  const guard = boundGuard();
  guard.observe(start("a"));
  guard.observe(start("b"));
  const standalone = preflight("elicitation:scheduled-session:relay:1");
  standalone.toolCall.title = "MCP tool call approval";
  standalone.toolCall.rawInput = { serverName: relay, description: "Allow?", schema: null };
  assert.deepEqual(guard.permission(standalone), cancelled);
  assert.deepEqual(
    guard.permission({ ...standalone, toolCall: { ...standalone.toolCall, toolCallId: "a" } }),
    cancelled
  );
  guard.observe(start("b"));
  assert.deepEqual(guard.permission(preflight("b")), cancelled);

  for (const update of [
    { status: "completed" as const },
    { status: "failed" as const },
    { rawInput: { server: relay, tool: "different" } },
    { kind: "edit" as const },
  ]) {
    const isolated = boundGuard();
    isolated.observe(start("c"));
    isolated.observe({
      sessionId,
      update: { sessionUpdate: "tool_call_update", toolCallId: "c", ...update },
    });
    assert.deepEqual(isolated.permission(preflight("c")), cancelled);
  }
});

test("ordinary native permissions keep their policy, and relay approval only selects the Codex single-use option", () => {
  const guard = boundGuard();
  guard.observe(start("shell", { _meta: null, rawInput: { command: "fixture-only" } }));
  assert.equal(guard.permission({ ...preflight("shell"), _meta: null }), undefined);
  assert.deepEqual(guard.permission(preflight("shell")), cancelled);

  guard.observe(start("mcp"));
  const wrongOptions = preflight("mcp");
  wrongOptions.options = [
    { kind: "allow_always", optionId: "allow_once", name: "Always" },
    { kind: "allow_once", optionId: "allow_session", name: "Once" },
  ];
  assert.deepEqual(guard.permission(wrongOptions), cancelled);
  assert.deepEqual(guard.permission(preflight("mcp")), cancelled);
});

test("the workspace MCP and external relay keep independent tool lists within the live session", () => {
  const guard = boundGuard();
  const workspace = "veloom-workspace-this-run";
  const read = "veloom_loom_read_summary";
  const write = "veloom_loom_upsert_note";
  const reads = [read];
  guard.bind(sessionId, workspace, reads);
  reads.push(write);
  guard.observe(start("read", { rawInput: { server: workspace, tool: read } }));
  guard.observe(start("write", { rawInput: { server: workspace, tool: write } }));
  guard.observe(start("wrong-server", { rawInput: { server: relay, tool: read } }));
  guard.observe(start("external"));
  assert.deepEqual(guard.permission(preflight("read")), allowed);
  assert.deepEqual(guard.permission(preflight("write")), cancelled);
  assert.deepEqual(guard.permission(preflight("wrong-server")), cancelled);
  assert.deepEqual(guard.permission(preflight("external")), allowed);

  guard.observe(start("from-old-session"));
  guard.bind("next-session", workspace, [read, write]);
  assert.deepEqual(guard.permission(preflight("from-old-session")), cancelled);
  const onNextSession = (id: string, server: string, name: string) => {
    guard.observe({ ...start(id, { rawInput: { server, tool: name } }), sessionId: "next-session" });
    return guard.permission({ ...preflight(id), sessionId: "next-session" });
  };
  assert.deepEqual(onNextSession("old-relay", relay, tool), cancelled);
  assert.deepEqual(onNextSession("new-write", workspace, write), allowed);
});
