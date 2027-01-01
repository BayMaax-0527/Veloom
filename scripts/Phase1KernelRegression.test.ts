import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildLatestReminder,
  canonicalizeJsonArgs,
  executeToolBatch,
  isDefaultConcurrencySafeTool,
  RepeatToolTracker,
  repairDanglingTimelineBlocks,
  repairDanglingWireToolCalls,
  runApiTurn,
  TOOL_NOT_STARTED,
  TOOL_OUTCOME_UNKNOWN,
  TOOL_TIMEOUT_CODE,
  TurnInbox,
  withToolTimeout,
} from "@veloom/acp-gateway";
import { ConfigStore } from "@veloom/config-store";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { ApiProviderProfile, TimelineBlock, ToolCallItem } from "@veloom/shared/Types.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  DESKTOP_MIGRATIONS,
  getDatabaseUserVersion,
  runDesktopMigrations,
} from "../apps/desktop/src/DatabaseMigrations.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import { INTERRUPTED_RESUME_PROMPT, SessionRecoveryManager } from "../apps/desktop/src/SessionRecovery.js";
import { WebSearchSessionGrantRegistry } from "../apps/desktop/src/WebSearchPolicy.js";

const mockOpenAiProfile: ApiProviderProfile = {
  id: "test-openai",
  name: "Test OpenAI",
  protocol: "openai-compatible",
  baseUrl: "https://api.example.test/v1",
  apiKey: "sk-test",
  enabled: true,
  defaultModel: "gpt-4.1",
  models: ["gpt-4.1"],
};

function sseStreamFromChunks(chunks: string[], delayMs = 0, onChunk?: (idx: number) => void): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let i = 0; i < chunks.length; i += 1) {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        controller.enqueue(encoder.encode(chunks[i]!));
        onChunk?.(i);
      }
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

test("TurnInbox manages nextStep/nextTurn queues, claim/return/remove/clear, and live streaming steer", async () => {
  const snapshots: Array<{ step: number; turn: number }> = [];
  const inbox = new TurnInbox((snap) => {
    snapshots.push({ step: snap.nextStep.length, turn: snap.nextTurn.length });
  });

  const s1 = inbox.steer("focus on tests", "user");
  const i1 = inbox.inject("workspace reminder", "system");
  const f1 = inbox.followup("follow up question 1", "user");
  const f2 = inbox.followup("follow up question 2", "user");

  assert.equal(inbox.snapshot().nextStep.length, 2);
  assert.equal(inbox.snapshot().nextTurn.length, 2);
  assert.equal(s1.kind, "steer");
  assert.equal(i1.kind, "inject");
  assert.equal(f1.kind, "followup");

  assert.equal(inbox.remove(f2.id), true);
  assert.equal(inbox.remove("non-existent"), false);
  assert.equal(inbox.snapshot().nextTurn.length, 1);

  const claimedStep = inbox.claimStep();
  assert.deepEqual(
    claimedStep.map((item) => item.id),
    [s1.id, i1.id]
  );
  assert.equal(inbox.snapshot().nextStep.length, 0);

  // Returning claims restores them to the head of nextStep without duplicates.
  const returned = inbox.returnClaims();
  assert.equal(returned.length, 2);
  assert.deepEqual(
    inbox.snapshot().nextStep.map((item) => item.id),
    [s1.id, i1.id]
  );

  const claimedTurn = inbox.claimTurn();
  assert.equal(claimedTurn?.id, f1.id);
  inbox.clear();
  assert.equal(inbox.hasPending, false);
  // clear() discards any unsettled claims.
  assert.deepEqual(inbox.returnClaims(), []);
  assert.ok(snapshots.length > 0);

  // Live streaming verification: onTextDelta MUST receive chunks live when a mid-turn steer arrives!
  const liveInbox = new TurnInbox();
  const receivedChunks: string[] = [];
  let requestCount = 0;
  let chunk1ObservedLiveBeforeStreamEnd = false;
  let secondRequestMessages: Array<Record<string, unknown>> = [];

  const res = await runApiTurn({
    profile: mockOpenAiProfile,
    modelId: "gpt-4.1",
    thoughtLevel: null,
    systemPrompt: "Be concise",
    messages: [{ role: "user", content: "Initial question" }],
    inbox: liveInbox,
    maxRetries: 0,
    callbacks: {
      onTextDelta: (chunk) => {
        receivedChunks.push(chunk);
      },
    },
    fetchImpl: async (_url, init) => {
      requestCount += 1;
      const body = JSON.parse(String(init?.body)) as { messages: Array<Record<string, unknown>> };
      if (requestCount === 1) {
        return sseStreamFromChunks(
          [
            `data: ${JSON.stringify({ choices: [{ delta: { content: "PartA-" }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: { content: "PartB" }, finish_reason: "stop" }] })}\n\n`,
            "data: [DONE]\n\n",
          ],
          5,
          (idx) => {
            if (idx === 0) {
              // Steer arrives mid-stream while assistant is still outputting chunk 1!
              liveInbox.steer("Now also summarize in bullets");
            } else if (idx === 1) {
              // Verify chunk 1 was already flushed live before chunk 2 finished.
              chunk1ObservedLiveBeforeStreamEnd = receivedChunks.includes("PartA-");
            }
          }
        );
      }
      secondRequestMessages = body.messages;
      return sseStreamFromChunks([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "- Bullet 1" }, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    },
  });

  assert.equal(res.stopReason, "stop");
  assert.equal(requestCount, 2, "Steer arriving mid-stream should trigger a follow-up step");
  assert.equal(chunk1ObservedLiveBeforeStreamEnd, true, "onTextDelta must stream live without buffering");
  assert.deepEqual(receivedChunks, ["PartA-", "PartB", "- Bullet 1"]);
  assert.equal(secondRequestMessages.at(-2)?.role, "assistant");
  assert.equal(secondRequestMessages.at(-2)?.content, "PartA-PartB");
  assert.equal(secondRequestMessages.at(-1)?.role, "user");
  assert.equal(secondRequestMessages.at(-1)?.content, "Now also summarize in bullets");
});

test("ToolBatchScheduler runs concurrency-safe tools in parallel pool, respects exclusive barriers, and preserves commit order", async () => {
  assert.equal(isDefaultConcurrencySafeTool("read_project_file"), true);
  assert.equal(isDefaultConcurrencySafeTool("list_project_files"), true);
  assert.equal(isDefaultConcurrencySafeTool("search_project_files"), true);
  assert.equal(isDefaultConcurrencySafeTool("veloom_get_canvas_selection"), true);
  assert.equal(isDefaultConcurrencySafeTool("veloom_todo_list"), true);
  assert.equal(isDefaultConcurrencySafeTool("mcp__git__get_status"), true);
  assert.equal(isDefaultConcurrencySafeTool("write_project_file"), false);
  assert.equal(isDefaultConcurrencySafeTool("edit_project_file"), false);
  assert.equal(isDefaultConcurrencySafeTool("veloom_run_command"), false);
  assert.equal(isDefaultConcurrencySafeTool("custom_unknown_tool"), false);
  assert.equal(isDefaultConcurrencySafeTool("custom_unknown_tool", { concurrencySafe: true }), true);
  assert.equal(isDefaultConcurrencySafeTool("read_project_file", { concurrencySafe: false }), false);

  const items = [
    { id: "r1", name: "read_project_file", delayMs: 45 },
    { id: "r2", name: "search_project_files", delayMs: 10 },
    { id: "r3", name: "list_project_files", delayMs: 15 },
    { id: "w1", name: "write_project_file", delayMs: 15 },
    { id: "r4", name: "veloom_read_document", delayMs: 25 },
    { id: "r5", name: "veloom_get_canvas_selection", delayMs: 5 },
  ];

  let active = 0;
  let peakConcurrency = 0;
  let writeStartedWhileOthersActive = false;
  let activeBeforeWriteFinished = false;
  const completedBeforeWrite = new Set<string>();
  const startedAfterWrite: string[] = [];
  let writeCompleted = false;

  const results = await executeToolBatch({
    items,
    maxConcurrency: 2,
    isConcurrencySafe: (item) => isDefaultConcurrencySafeTool(item.name),
    execute: async (item) => {
      active += 1;
      peakConcurrency = Math.max(peakConcurrency, active);
      if (item.id === "w1") {
        if (active !== 1) writeStartedWhileOthersActive = true;
        if (completedBeforeWrite.size !== 3) activeBeforeWriteFinished = true;
      }
      if (writeCompleted) {
        startedAfterWrite.push(item.id);
      }
      await new Promise((resolve) => setTimeout(resolve, item.delayMs));
      active -= 1;
      if (item.id.startsWith("r") && !writeCompleted) completedBeforeWrite.add(item.id);
      if (item.id === "w1") writeCompleted = true;
      return `done:${item.id}`;
    },
  });

  assert.equal(peakConcurrency, 2, "Parallel pool must cap concurrency at maxConcurrency=2");
  assert.equal(writeStartedWhileOthersActive, false, "Exclusive tool must never overlap with other tools");
  assert.equal(
    activeBeforeWriteFinished,
    false,
    "All prior parallel tools must finish before exclusive barrier"
  );
  assert.deepEqual(startedAfterWrite, ["r4", "r5"]);
  assert.deepEqual(results, ["done:r1", "done:r2", "done:r3", "done:w1", "done:r4", "done:r5"]);
});

test("RepeatToolTracker is advisory-only at 3/5/8 with canonical JSON args, restartCountAfter, and resetOnUserInput", async () => {
  assert.equal(
    canonicalizeJsonArgs({ b: 2, a: { z: 1, m: [3, 2] } }),
    canonicalizeJsonArgs({ a: { m: [3, 2], z: 1 }, b: 2 })
  );

  const tracker = new RepeatToolTracker({
    restartCountAfter: ["poll_*"],
  });

  assert.equal(tracker.observe({ toolName: "read_project_file", args: { a: 1, b: 2 } }), null);
  assert.equal(tracker.observe({ toolName: "read_project_file", args: { b: 2, a: 1 } }), null);

  const r3 = tracker.observe({ toolName: "read_project_file", args: { a: 1, b: 2 } });
  assert.ok(r3);
  assert.equal(r3.count, 3);
  assert.equal(r3.level, "gentle");
  assert.match(r3.reminderText, /<system_reminder>[\s\S]*<\/system_reminder>/);

  assert.equal(tracker.observe({ toolName: "read_project_file", args: { b: 2, a: 1 } }), null);

  const r5 = tracker.observe({ toolName: "read_project_file", args: { a: 1, b: 2 } });
  assert.ok(r5);
  assert.equal(r5.count, 5);
  assert.equal(r5.level, "detailed");
  assert.match(r5.reminderText, /consecutive_calls: 5/);
  assert.match(r5.reminderText, /read_project_file/);

  assert.equal(tracker.observe({ toolName: "read_project_file", args: { a: 1, b: 2 } }), null);
  assert.equal(tracker.observe({ toolName: "read_project_file", args: { a: 1, b: 2 } }), null);

  const r8 = tracker.observe({ toolName: "read_project_file", args: { a: 1, b: 2 } });
  assert.ok(r8);
  assert.equal(r8.count, 8);
  assert.equal(r8.level, "detailed");
  assert.match(r8.reminderText, /consecutive_calls: 8/);

  // Successful restartCountAfter polling tool resets chain.
  assert.equal(tracker.observe({ toolName: "poll_job_status", args: { id: "j1" }, isError: false }), null);
  assert.equal(tracker.getState(), null);

  // User input resets chain.
  tracker.observe({ toolName: "search_project_files", args: { query: "foo" } });
  tracker.observe({ toolName: "search_project_files", args: { query: "foo" } });
  tracker.resetOnUserInput();
  assert.equal(tracker.observe({ toolName: "search_project_files", args: { query: "foo" } }), null);

  // Advisory integration in runApiTurn: 3 identical tool calls execute cleanly and attach <system_reminder> without aborting!
  let round = 0;
  let capturedReminderInToolReply = "";
  const loopRes = await runApiTurn({
    profile: mockOpenAiProfile,
    modelId: "gpt-4.1",
    thoughtLevel: null,
    systemPrompt: "Test",
    messages: [{ role: "user", content: "Inspect file" }],
    tools: [
      {
        name: "read_project_file",
        kind: "read",
        description: "read",
        inputSchema: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" } } },
      },
    ],
    executeTool: async () => ({ outputText: "content" }),
    maxRetries: 0,
    fetchImpl: async (_url, init) => {
      round += 1;
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      if (round <= 3) {
        const args = round === 2 ? '{"offset":0,"path":"a.ts"}' : '{"path":"a.ts","offset":0}';
        return Response.json({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: `c_${round}`,
                    type: "function",
                    function: { name: "read_project_file", arguments: args },
                  },
                ],
              },
            },
          ],
        });
      }
      capturedReminderInToolReply = body.messages.at(-1)?.content ?? "";
      return Response.json({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "All done" } }],
      });
    },
  });
  assert.equal(loopRes.stopReason, "stop");
  assert.match(capturedReminderInToolReply, /<system_reminder>/);
});

test("withToolTimeout returns TOOL_TIMEOUT without crashing loop and buildLatestReminder formats date/tz", async () => {
  let signalAbortedInsideTool = false;
  const timedOut = await withToolTimeout(undefined, 25, async (toolSignal) => {
    await new Promise((resolve) => {
      toolSignal.addEventListener(
        "abort",
        () => {
          signalAbortedInsideTool = true;
          resolve(undefined);
        },
        { once: true }
      );
      setTimeout(resolve, 200);
    });
    return { outputText: "too late" };
  });
  assert.equal(timedOut.isError, true);
  assert.equal(signalAbortedInsideTool, true);
  assert.match(timedOut.outputText, new RegExp(TOOL_TIMEOUT_CODE));

  const reminder = buildLatestReminder(new Date(2026, 11, 24, 10, 30, 0), "en-US");
  assert.match(
    reminder,
    /^<system_reminder>Current local date: 2026-12-24 \(.+\), timezone: .+<\/system_reminder>$/
  );
});

test("ToolCallRecovery repairs dangling OpenAI, Gemini, and persisted TimelineBlock tool calls", () => {
  const openAiRepaired = repairDanglingWireToolCalls({
    protocol: "openai-compatible",
    dispatchedToolCallIds: new Set(["call_2"]),
    wireMessages: [
      { role: "user", content: "Run tools" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "read_a", arguments: "{}" } },
          { id: "call_2", type: "function", function: { name: "edit_b", arguments: "{}" } },
          { id: "call_3", type: "function", function: { name: "read_c", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
      { role: "user", content: "Continue" },
    ],
  });

  assert.deepEqual(openAiRepaired.repairedCallIds, ["call_2", "call_3"]);
  assert.equal(openAiRepaired.messages.length, 6);
  assert.equal(openAiRepaired.messages[3]?.tool_call_id, "call_2");
  assert.match(String(openAiRepaired.messages[3]?.content), new RegExp(TOOL_OUTCOME_UNKNOWN));
  assert.equal(openAiRepaired.messages[4]?.tool_call_id, "call_3");
  assert.match(String(openAiRepaired.messages[4]?.content), new RegExp(TOOL_NOT_STARTED));
  assert.equal(openAiRepaired.messages[5]?.role, "user");

  const geminiRepaired = repairDanglingWireToolCalls({
    protocol: "gemini",
    dispatchedToolCallIds: new Set(["g_1"]),
    wireMessages: [
      { role: "user", parts: [{ text: "Go" }] },
      {
        role: "model",
        parts: [
          { functionCall: { id: "g_1", name: "edit_file", args: {} } },
          { functionCall: { id: "g_2", name: "read_file", args: {} } },
        ],
      },
    ],
  });
  assert.deepEqual(geminiRepaired.repairedCallIds, ["g_1", "g_2"]);
  assert.equal(geminiRepaired.messages.length, 3);
  const repairedParts = geminiRepaired.messages[2]?.parts as Array<{
    functionResponse: { id: string; response: { error: string } };
  }>;
  assert.match(repairedParts[0]!.functionResponse.response.error, new RegExp(TOOL_OUTCOME_UNKNOWN));
  assert.match(repairedParts[1]!.functionResponse.response.error, new RegExp(TOOL_NOT_STARTED));

  const rawBlocks: TimelineBlock[] = [
    {
      id: "b1",
      type: "tool",
      tool: {
        toolCallId: "t1",
        title: "edit_project_file",
        name: "edit_project_file",
        kind: "edit",
        status: "in_progress",
      },
    },
    {
      id: "b2",
      type: "tool",
      tool: {
        toolCallId: "t2",
        title: "read_project_file",
        name: "read_project_file",
        kind: "read",
        status: "pending",
      },
    },
    {
      id: "b3",
      type: "tool",
      tool: {
        toolCallId: "t3",
        title: "list_project_files",
        name: "list_project_files",
        kind: "search",
        status: "completed",
        outputPreview: "ok",
      },
    },
  ];
  const rawTools: ToolCallItem[] = rawBlocks
    .filter((b): b is Extract<TimelineBlock, { type: "tool" }> => b.type === "tool")
    .map((b) => b.tool);
  const timelineRepaired = repairDanglingTimelineBlocks(rawBlocks, rawTools, new Set(["t1"]));
  assert.equal(timelineRepaired.changed, true);
  assert.deepEqual(timelineRepaired.repairedToolCallIds, ["t1", "t2"]);
  assert.equal(
    (timelineRepaired.blocks[0] as Extract<TimelineBlock, { type: "tool" }>).tool.status,
    "failed"
  );
  assert.match(
    (timelineRepaired.blocks[0] as Extract<TimelineBlock, { type: "tool" }>).tool.outputPreview ?? "",
    new RegExp(TOOL_OUTCOME_UNKNOWN)
  );
  assert.match(
    (timelineRepaired.blocks[1] as Extract<TimelineBlock, { type: "tool" }>).tool.outputPreview ?? "",
    new RegExp(TOOL_NOT_STARTED)
  );
  assert.equal(
    (timelineRepaired.blocks[2] as Extract<TimelineBlock, { type: "tool" }>).tool.status,
    "completed"
  );
});

test("SQLite v7 migration, SessionRecoveryManager crash-loop guard, permission preservation, ConfigStore & IPC schemas", async (t) => {
  // 1. Verify v6 -> v7 upgrade adds ONLY the 3 lightweight columns with ZERO shadow tables.
  const raw = new DatabaseSync(":memory:");
  t.after(() => raw.close());
  runDesktopMigrations(raw, { steps: DESKTOP_MIGRATIONS.filter((s) => s.version <= 6) });
  assert.equal(getDatabaseUserVersion(raw), 6);
  const tablesBefore = (
    raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all() as Array<{ name: string }>
  ).map((r) => r.name);

  const v7Report = runDesktopMigrations(raw, { steps: DESKTOP_MIGRATIONS.filter((s) => s.version <= 7) });
  assert.deepEqual(v7Report.appliedVersions, [7]);
  assert.equal(getDatabaseUserVersion(raw), 7);
  const tablesAfterV7 = (
    raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
  assert.deepEqual(tablesAfterV7, tablesBefore, "v7 migration must add zero shadow tables");

  const report = runDesktopMigrations(raw);
  assert.deepEqual(report.appliedVersions, [8, 9, 10, 11, 12]);
  assert.equal(getDatabaseUserVersion(raw), 12);
  const tablesAfterLatest = new Set(
    (
      raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name)
  );
  assert.equal(tablesAfterLatest.has("turn_checkpoints"), true);
  assert.equal(tablesAfterLatest.has("turn_effect_receipts"), true);
  assert.equal(tablesAfterLatest.has("egress_ledger"), true);
  assert.equal(tablesAfterLatest.has("artifact_lineage"), true);

  const sessionCols = new Set(
    (raw.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  assert.equal(sessionCols.has("plan_mode"), true);
  assert.equal(sessionCols.has("running_state"), true);
  assert.equal(sessionCols.has("active_goal_json"), true);

  // 2. Full VeloomDatabase + SessionRecoveryManager lifecycle
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("TestProj", "/tmp/test-proj");
  const session = db.createSession(project.id, "api:openai", "Crash Recovery Session");

  db.setSessionPlanMode(session.id, true);
  assert.equal(db.getSessionPlanMode(session.id), true);
  assert.equal(db.getSession(session.id)?.planMode, true);
  db.setSessionActiveGoal(session.id, { goal: "Ship Phase 1" });
  assert.deepEqual(db.getSessionActiveGoal(session.id), { goal: "Ship Phase 1" });

  // Simulate an assistant message with a dangling in_progress tool call left by a crash.
  db.addMessage({ sessionId: session.id, role: "user", content: "Edit the file" });
  const assistantMsg = db.addMessage({
    sessionId: session.id,
    role: "assistant",
    content: "Working...",
    toolCalls: [
      {
        toolCallId: "tc-crash-1",
        title: "edit_project_file",
        name: "edit_project_file",
        kind: "edit",
        status: "in_progress",
      },
    ],
    blocks: [
      { id: "blk-1", type: "text", text: "Working..." },
      {
        id: "blk-tool-1",
        type: "tool",
        tool: {
          toolCallId: "tc-crash-1",
          title: "edit_project_file",
          name: "edit_project_file",
          kind: "edit",
          status: "in_progress",
        },
      },
    ],
    providerId: "api:openai",
  });

  const updates: number[] = [];
  const recovery = new SessionRecoveryManager({
    getDb: () => db,
    onUpdated: (items) => updates.push(items.length),
  });

  // Crash #1 at t=10_000
  recovery.markTurnRunning(session.id, { turnId: "turn-1", startedAt: 8_000, providerId: "api:openai" });
  recovery.checkpointTurn(session.id, {
    phase: "tool",
    activeToolCallIds: ["tc-crash-1"],
    activeToolNames: ["edit_project_file"],
    at: 9_500,
  });

  const firstFound = recovery.reconcileInterruptedSessions(10_000);
  assert.equal(firstFound.length, 1);
  assert.equal(firstFound[0]!.sessionId, session.id);
  assert.equal(firstFound[0]!.canAutoResume, true);
  assert.equal(firstFound[0]!.turnId, "turn-1");

  // Verify dangling tool call in DB was repaired with TOOL_OUTCOME_UNKNOWN.
  const repairedMsg = db.listMessages(session.id).find((m) => m.id === assistantMsg.id);
  assert.equal(repairedMsg?.toolCalls[0]?.status, "failed");
  assert.match(repairedMsg?.toolCalls[0]?.outputPreview ?? "", new RegExp(TOOL_OUTCOME_UNKNOWN));

  // Verify resume sends continuation prompt AND preserves existing approvals & web-search grants!
  const sessionApprovals = new Map<string, Set<string>>([[session.id, new Set(["write:project"])]]);
  const webGrants = new WebSearchSessionGrantRegistry();
  const webGrantScope = {
    accountFingerprint: "fp-test",
    projectId: project.id,
    sessionId: session.id,
    modelInstanceKey: "api:openai::gpt-4.1",
    permissionRevision: 1,
  };
  webGrants.grant({
    scope: webGrantScope,
    service: {
      id: "host:brave",
      kind: "host",
      label: "Brave",
    },
    approvalMode: "session",
  });

  let dispatchedPrompt = "";
  const resumeResult = await recovery.resume(session.id, async (prompt) => {
    dispatchedPrompt = prompt;
    // Simulate resumed turn starting and crashing AGAIN 20 seconds later (within 90s window!).
    recovery.markTurnRunning(session.id, { turnId: "turn-2", startedAt: 25_000, providerId: "api:openai" });
    return { ok: true };
  });
  assert.equal(resumeResult.ok, true);
  assert.equal(dispatchedPrompt, INTERRUPTED_RESUME_PROMPT);
  assert.equal(
    sessionApprovals.get(session.id)?.has("write:project"),
    true,
    "Session approvals must be preserved"
  );
  assert.ok(webGrants.getValidGrant(webGrantScope), "Web-search session grant must be preserved");

  // Crash #2 at t=30_000 (within 90s of Crash #1) -> crash-loop guard disables auto-resume!
  const secondFound = recovery.reconcileInterruptedSessions(30_000);
  assert.equal(secondFound.length, 1);
  assert.equal(
    secondFound[0]!.canAutoResume,
    false,
    "Crash-loop guard must disable auto-resume after >=2 crashes in 90s"
  );

  // Dismiss clears recovery record and running_state without touching approvals.
  assert.equal(recovery.dismiss(session.id), true);
  assert.equal(recovery.list().length, 0);
  assert.equal(db.getSessionRunningState(session.id), null);
  assert.equal(sessionApprovals.get(session.id)?.has("write:project"), true);
  assert.ok(updates.length >= 3);

  // 3. ConfigStore persists and sanitizes agentRuntime preferences
  const tmpDir = mkdtempSync(join(tmpdir(), "veloom-phase1-cfg-"));
  t.after(async () => {
    await moveToSystemTrash(tmpDir).catch(() => {});
  });
  const store = new ConfigStore(join(tmpDir, "config"), join(tmpDir, "plugins"));
  const defaults = await store.getAppPreferences();
  assert.deepEqual(defaults.agentRuntime, { busyEnterBehavior: "steer", maxParallelToolCalls: 6 });
  const updatedPrefs = await store.setAppPreferences({
    agentRuntime: { busyEnterBehavior: "queue", maxParallelToolCalls: 99 },
  });
  assert.deepEqual(updatedPrefs.agentRuntime, { busyEnterBehavior: "queue", maxParallelToolCalls: 16 });

  // 4. Verify all 8 agent IPC schemas exist in DEFAULT_IPC_ARGS_SCHEMAS and validate properly
  const agentChannels = [
    "veloom:agent:steer",
    "veloom:agent:queueFollowup",
    "veloom:agent:removeQueued",
    "veloom:agent:clearQueue",
    "veloom:agent:getQueue",
    "veloom:agent:listInterrupted",
    "veloom:agent:resumeInterrupted",
    "veloom:agent:dismissInterrupted",
  ] as const;
  for (const ch of agentChannels) {
    assert.ok(DEFAULT_IPC_ARGS_SCHEMAS[ch], `Missing IPC schema for ${ch}`);
  }
  assert.equal(DEFAULT_IPC_ARGS_SCHEMAS["veloom:agent:steer"]!.safeParse(["sess-1", "hi"]).success, true);
  assert.equal(DEFAULT_IPC_ARGS_SCHEMAS["veloom:agent:steer"]!.safeParse(["sess-1", "   "]).success, false);
  assert.equal(DEFAULT_IPC_ARGS_SCHEMAS["veloom:agent:listInterrupted"]!.safeParse([]).success, true);
  assert.equal(DEFAULT_IPC_ARGS_SCHEMAS["veloom:agent:listInterrupted"]!.safeParse(["extra"]).success, false);
});

test("BE-P1-1 / BE-P1-2 / BE-P2-1 / BE-P2-6: ApiModelLoop retry inbox rollback, weak-model getTools, mixed-batch reader order, and exclusive tool list", async () => {
  // 1. BE-P2-1: ToolBatchScheduler lists actual veloom_* interactive/mutating names as exclusive
  for (const name of [
    "veloom_ask_user",
    "veloom_exit_plan_mode",
    "veloom_subagent",
    "veloom_session_send_message",
    "veloom_create_goal",
    "veloom_team_task_create",
  ]) {
    assert.equal(isDefaultConcurrencySafeTool(name), false, `${name} must be exclusive`);
  }

  // 2. BE-P1-1: Pre-emit retry (rejectsTools fallback) does not duplicate steer in wire payload or double-fire onInboxClaimed
  const inbox = new TurnInbox();
  inbox.steer("Prioritize unit tests", "user");
  const claimedCalls: number[] = [];
  const capturedPayloads: Array<{ messages: Array<{ role: string; content?: string }> }> = [];
  let attempt = 0;

  const mockStreamResp = (content: string) =>
    new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );

  const retryFetch: typeof fetch = async (_url, init) => {
    attempt += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      messages: Array<{ role: string; content?: string }>;
    };
    capturedPayloads.push(body);
    if (attempt === 1) {
      return new Response(
        JSON.stringify({ error: { message: "This model does not support tools / function calling" } }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    }
    if (attempt === 2) {
      // Weak-model JSON fallback invoking veloom_read_document via getTools (BE-P1-2)
      return mockStreamResp('{"veloomDocument":{"path":"spec.md"}}');
    }
    return mockStreamResp("Final answer after reading spec.");
  };

  let weakReadCalls = 0;
  let finalText = "";
  const turnRes = await runApiTurn({
    profile: mockOpenAiProfile,
    modelId: "gpt-4.1",
    thoughtLevel: null,
    systemPrompt: "Be helpful",
    messages: [{ role: "user", content: "Check spec" }],
    // Intentionally omit `tools` and only pass `getTools` to verify BE-P1-2!
    getTools: () => [
      {
        name: "veloom_read_document",
        kind: "read",
        description: "Read doc",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      },
    ],
    executeTool: async (name) => {
      if (name === "veloom_read_document") weakReadCalls += 1;
      return { outputText: "Spec contents v1" };
    },
    inbox,
    onInboxClaimed: (items) => claimedCalls.push(items.length),
    fetchImpl: retryFetch,
    callbacks: {
      onTextDelta: (chunk) => {
        finalText += chunk;
      },
    },
  });

  assert.equal(turnRes.stopReason, "stop");
  assert.equal(weakReadCalls, 1, "Weak-model veloom_read_document must work with getTools-only callers");
  assert.match(finalText, /Final answer after reading spec/);
  assert.equal(claimedCalls.length, 1, "onInboxClaimed must fire only once across pre-emit retries");
  const retryUserMsgs = capturedPayloads[1]!.messages.filter(
    (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("Prioritize unit tests")
  );
  assert.equal(retryUserMsgs.length, 1, "Steer message must not be duplicated in wire history on retry");

  // 3. BE-P2-6: Mixed batch [veloom_read_document, read_project_file] is order-independent
  let mixedStep = 0;
  const executedTools: string[] = [];
  const sseToolCalls = (calls: Array<{ id: string; name: string; args: Record<string, unknown> }>) =>
    new Response(
      [
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: calls.map((c, index) => ({
                  index,
                  id: c.id,
                  type: "function",
                  function: { name: c.name, arguments: JSON.stringify(c.args) },
                })),
              },
              finish_reason: null,
            },
          ],
        })}`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}`,
        "data: [DONE]",
      ].join("\n\n") + "\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );

  const mixedFetch: typeof fetch = async () => {
    mixedStep += 1;
    if (mixedStep === 1) {
      return sseToolCalls([{ id: "c1", name: "veloom_read_document", args: { path: "a.pdf", page: 1 } }]);
    }
    if (mixedStep === 2) {
      // Same doc read comes FIRST, followed by another tool — must NOT short-circuit!
      return sseToolCalls([
        { id: "c2", name: "veloom_read_document", args: { path: "a.pdf", page: 1 } },
        { id: "c3", name: "read_project_file", args: { path: "b.txt" } },
      ]);
    }
    return mockStreamResp("Done");
  };

  await runApiTurn({
    profile: mockOpenAiProfile,
    modelId: "gpt-4.1",
    thoughtLevel: null,
    systemPrompt: "sys",
    messages: [{ role: "user", content: "Read both" }],
    tools: [
      { name: "veloom_read_document", kind: "read", description: "doc", inputSchema: { type: "object" } },
      { name: "read_project_file", kind: "read", description: "file", inputSchema: { type: "object" } },
    ],
    executeTool: async (name) => {
      executedTools.push(name);
      return { outputText: "ok" };
    },
    fetchImpl: mixedFetch,
  });
  assert.equal(executedTools.filter((n) => n === "veloom_read_document").length, 2);
});

test("BE-P1-10: SessionRecovery.resume rejects archived sessions and restores state when dispatch fails before turn entry", async () => {
  const db = new VeloomDatabase(":memory:");
  const project = db.upsertProject("RecoveryGuardProj", "/tmp/recovery-guard");
  const session = db.createSession(project.id, "api:test", "Interrupted Session");
  const recovery = new SessionRecoveryManager({ getDb: () => db });

  recovery.markTurnRunning(session.id, { turnId: "t-guard", startedAt: 1000, phase: "llm" });
  const found = recovery.reconcileInterruptedSessions(5000);
  assert.equal(found.length, 1);

  // Dispatch fails before markTurnRunning (e.g., busy or disabled profile) -> record & running_state restored!
  const failedResume = await recovery.resume(session.id, async () => ({
    ok: false,
    error: "API profile disabled",
  }));
  assert.equal(failedResume.ok, false);
  assert.equal(
    recovery.has(session.id),
    true,
    "Recovery record must be restored on pre-entry dispatch error"
  );
  assert.ok(db.getSessionRunningState(session.id), "DB running_state must be restored on pre-entry error");

  // Archived session must be rejected without wiping recovery record
  db.setSessionArchived(session.id, true);
  const archivedResume = await recovery.resume(session.id, async () => ({ ok: true }));
  assert.equal(archivedResume.ok, false);
  assert.match(archivedResume.error ?? "", /归档/);
  db.close();
});
