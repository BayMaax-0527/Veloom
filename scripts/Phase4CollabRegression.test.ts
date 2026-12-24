import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { TurnInbox, type ApiChatTurnMessage } from "../packages/acp-gateway/src/Index.js";
import { AGENT_COLLAB_IPC_SCHEMAS } from "../apps/desktop/src/IpcAgentCollabSchemas.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { ApiProviderProfile, SessionGoalState } from "../packages/shared/src/Types.js";
import { AgentTeamBoard } from "../apps/desktop/src/AgentTeamBoard.js";
import {
  TEAM_TASK_CREATE_TOOL_NAME,
  TEAM_TASK_GET_TOOL_NAME,
  TEAM_TASK_LIST_TOOL_NAME,
  TEAM_TASK_UPDATE_TOOL_NAME,
} from "../apps/desktop/src/AgentTeamBoardTools.js";
import {
  CROSS_SESSION_TOOL_NAMES,
  LIST_SESSIONS_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_MESSAGE_TOOL_NAME,
  SESSION_TRACE_TOOL_NAME,
  executeCrossSessionTool,
} from "../apps/desktop/src/CrossSessionTools.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { GoalDriver, parseGoalSlashCommand } from "../apps/desktop/src/GoalDriver.js";
import {
  CREATE_GOAL_TOOL_NAME,
  GET_GOAL_TOOL_NAME,
  UPDATE_GOAL_TOOL_NAME,
  executeGoalTool,
} from "../apps/desktop/src/GoalTools.js";
import {
  MAX_SESSION_REFERENCE_BYTES,
  enrichPromptWithSessionReferences,
  listSessionCandidates,
} from "../apps/desktop/src/SessionReferenceService.js";
import { SubagentService, type SubagentDirectRunParams } from "../apps/desktop/src/SubagentService.js";
import {
  SUBAGENT_FORK_TOOL_NAME,
  SUBAGENT_INTERRUPT_TOOL_NAME,
  SUBAGENT_LIST_TOOL_NAME,
  SUBAGENT_SEND_MESSAGE_TOOL_NAME,
  SUBAGENT_SPAWN_TOOL_NAME,
  SUBAGENT_WAIT_TOOL_NAME,
  executeSubagentTool,
  getSubagentToolDefinitions,
} from "../apps/desktop/src/SubagentTools.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import { applyGoalSlashCommand } from "../apps/desktop/src/GoalDriverHelpers.js";
import { createMockAgentBridge } from "../packages/ui/src/services/VeloomClientAgent.js";

function makeTestProfile(overrides: Partial<ApiProviderProfile> = {}): ApiProviderProfile {
  return {
    id: "prof-deepseek",
    name: "DeepSeek Direct",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-test-token",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner", "qwen3-coder"],
    enabled: true,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("F01 Subagents: spawn, fork prefix inheritance, concurrency limit, cold resume, steer wait wakeup, interrupt, maxDepth, and BlockedProviders", async () => {
  const db = new VeloomDatabase(":memory:");
  const proj = db.upsertProject("DemoApp", "/tmp/demo-app");
  const parentSess = db.createSession(proj.id, "api:prof-deepseek", "Main Feature");
  db.updateSessionConfig(parentSess.id, { modelId: "deepseek-chat" });
  db.addMessage({ sessionId: parentSess.id, role: "user", content: "Analyze auth.ts carefully." });
  db.addMessage({
    sessionId: parentSess.id,
    role: "assistant",
    content: "auth.ts validates bearer tokens using HS256.",
  });

  const parentInbox = new TurnInbox();
  let parentActive = true;
  const recordedDirectCalls: Array<{
    agentId: string;
    messages: ApiChatTurnMessage[];
    modelId: string;
    depth: number;
  }> = [];
  const gates = new Map<string, ReturnType<typeof deferred<{ text: string; stopReason: string }>>>();

  let maxConcurrent = 2;
  let allowedModels: string[] = [];

  const service = new SubagentService({
    getSession: (id) => db.getSession(id),
    getProject: (id) => db.getProject(id),
    listMessages: (id) => db.listMessages(id),
    listApiProfiles: async () => [makeTestProfile()],
    getMaxConcurrent: () => maxConcurrent,
    getAllowedModels: () => allowedModels,
    getInbox: (id) => (id === parentSess.id ? parentInbox : undefined),
    isTurnActive: (id) => id === parentSess.id && parentActive,
    runDirectSubagent: async (params: SubagentDirectRunParams) => {
      recordedDirectCalls.push({
        agentId: params.agentId,
        messages: params.messages.map((m) => ({ ...m })),
        modelId: params.modelId,
        depth: params.depth,
      });
      const gate = deferred<{ text: string; stopReason: string }>();
      gates.set(
        `${params.agentId}:${recordedDirectCalls.filter((c) => c.agentId === params.agentId).length}`,
        gate
      );
      params.signal.addEventListener("abort", () => gate.resolve({ text: "", stopReason: "cancelled" }), {
        once: true,
      });
      return await gate.promise;
    },
    runAcpSubagent: async (params) => {
      return { text: `ACP worker done for ${params.name}`, stopReason: "end_turn", modelId: params.modelId };
    },
  });

  // 1. BlockedProviders strictly rejects Claude/Anthropic across spawn & acp!
  const blockedSpawn = await service.launchSubagent({
    parentSessionId: parentSess.id,
    prompt: "Check code",
    providerKind: "spawn",
    modelId: "claude-sonnet-4",
  });
  assert.equal(blockedSpawn.ok, false);
  assert.match(blockedSpawn.error ?? "", /Claude|Anthropic/i);

  const blockedAnthropic = await service.launchSubagent({
    parentSessionId: parentSess.id,
    prompt: "Check code",
    providerKind: "spawn",
    modelId: "anthropic/claude-3.7-sonnet",
  });
  assert.equal(blockedAnthropic.ok, false);

  const blockedAcp = await service.launchSubagent({
    parentSessionId: parentSess.id,
    prompt: "Run ACP task",
    providerKind: "acp",
    modelId: "claude-code",
  });
  assert.equal(blockedAcp.ok, false);
  assert.match(blockedAcp.error ?? "", /Claude|Anthropic/i);

  // 2. Allowed models guard (filtering out Claude even if passed)
  allowedModels = ["deepseek-reasoner", "claude-3-5-sonnet"];
  const disallowedModelRes = await service.launchSubagent({
    parentSessionId: parentSess.id,
    prompt: "Run task",
    modelId: "qwen3-coder",
  });
  assert.equal(disallowedModelRes.ok, false);
  assert.match(disallowedModelRes.error ?? "", /subagentAllowedModels/);
  allowedModels = [];

  // 3. Non-blocking spawn + fork prefix inheritance + concurrency limit
  const binding = { sessionId: parentSess.id, depth: 0, service };
  const spawnToolRes = await executeSubagentTool(
    SUBAGENT_SPAWN_TOOL_NAME,
    { name: "researcher-a", prompt: "Inspect token expiry", role: "researcher" },
    binding
  );
  assert.equal(spawnToolRes.isError, undefined);
  const spawnJson = JSON.parse(spawnToolRes.outputText) as { id: string; name: string; status: string };
  assert.equal(spawnJson.status, "running");
  assert.equal(spawnJson.name, "researcher-a");

  const forkToolRes = await executeSubagentTool(
    SUBAGENT_FORK_TOOL_NAME,
    { name: "fork-reviewer", prompt: "Verify HS256 secret rotation", role: "reviewer" },
    binding
  );
  assert.equal(forkToolRes.isError, undefined);
  const forkJson = JSON.parse(forkToolRes.outputText) as {
    id: string;
    name: string;
    status: string;
    providerKind: string;
  };
  assert.equal(forkJson.status, "running");
  assert.equal(forkJson.providerKind, "fork");

  // Concurrency limit (2) blocks 3rd running subagent
  const overflowRes = await executeSubagentTool(
    SUBAGENT_SPAWN_TOOL_NAME,
    { name: "overflow-worker", prompt: "Should hit cap" },
    binding
  );
  assert.equal(overflowRes.isError, true);
  assert.match(overflowRes.outputText, /concurrency limit/i);

  // Allow microtasks so direct runner starts
  await new Promise((r) => setTimeout(r, 15));

  // Verify fork inherited exact parent completed turns as prefix BEFORE its task prompt!
  const forkCall = recordedDirectCalls.find((c) => c.agentId === forkJson.id);
  assert.ok(forkCall, "fork subagent should have started");
  assert.equal(forkCall.messages.length, 3);
  assert.equal(forkCall.messages[0]?.role, "user");
  assert.equal(forkCall.messages[0]?.content, "Analyze auth.ts carefully.");
  assert.equal(forkCall.messages[1]?.role, "assistant");
  assert.equal(forkCall.messages[1]?.content, "auth.ts validates bearer tokens using HS256.");
  assert.equal(forkCall.messages[2]?.role, "user");
  assert.equal(forkCall.messages[2]?.content, "Verify HS256 secret rotation");

  // 4. veloom_list_agents reports capacity & children
  const listRes = await executeSubagentTool(SUBAGENT_LIST_TOOL_NAME, {}, binding);
  const listJson = JSON.parse(listRes.outputText) as {
    running: number;
    maxConcurrent: number;
    agents: Array<{ id: string; status: string }>;
  };
  assert.equal(listJson.running, 2);
  assert.equal(listJson.maxConcurrent, 2);
  assert.equal(listJson.agents.length, 2);

  // 5. Event-driven wait_agent wakes immediately on parent TurnInbox steer!
  const waitSteerPromise = executeSubagentTool(
    SUBAGENT_WAIT_TOOL_NAME,
    { agentId: spawnJson.id, timeoutSec: 30 },
    binding
  );
  await new Promise((r) => setTimeout(r, 15));
  parentInbox.steer("User changed priorities mid-wait", "user");
  const waitSteerRes = await waitSteerPromise;
  const waitSteerJson = JSON.parse(waitSteerRes.outputText) as { reason: string };
  assert.equal(waitSteerJson.reason, "steer");

  // 6. Settle spawn subagent -> delivers <subagent_completed> into parent inbox & wakes wait_agent
  const waitSettlePromise = executeSubagentTool(
    SUBAGENT_WAIT_TOOL_NAME,
    { agentId: spawnJson.id, timeoutSec: 30 },
    binding
  );
  gates.get(`${spawnJson.id}:1`)!.resolve({ text: "Found expiry bug in line 42.", stopReason: "end_turn" });
  const waitSettleRes = await waitSettlePromise;
  const waitSettleJson = JSON.parse(waitSettleRes.outputText) as {
    reason: string;
    agents: Array<{ status: string }>;
  };
  assert.equal(waitSettleJson.reason, "settled");
  assert.equal(waitSettleJson.agents[0]?.status, "completed");

  const nextStepItems = parentInbox.snapshot().nextStep;
  assert.ok(
    nextStepItems.some(
      (i) =>
        i.source === "subagent-completed" &&
        i.text.includes("<subagent_completed") &&
        i.text.includes("line 42")
    ),
    "Expected <subagent_completed> notice injected into active parent TurnInbox"
  );

  // 7. Cold-resume completed child via veloom_send_agent_message preserving full transcript!
  const resumeRes = await executeSubagentTool(
    SUBAGENT_SEND_MESSAGE_TOOL_NAME,
    { agentId: spawnJson.id, message: "Also check refresh token rotation." },
    binding
  );
  assert.equal(Boolean(resumeRes.isError), false);
  await new Promise((r) => setTimeout(r, 15));
  const secondRun = recordedDirectCalls.filter((c) => c.agentId === spawnJson.id)[1];
  assert.ok(secondRun, "cold-resumed child should execute a 2nd turn");
  assert.equal(secondRun.messages.length, 3);
  assert.equal(secondRun.messages[0]?.content, "Inspect token expiry");
  assert.equal(secondRun.messages[1]?.content, "Found expiry bug in line 42.");
  assert.equal(secondRun.messages[2]?.content, "Also check refresh token rotation.");

  // 8. Interrupt both running children via veloom_interrupt_agent
  const int1 = await executeSubagentTool(SUBAGENT_INTERRUPT_TOOL_NAME, { agentId: spawnJson.id }, binding);
  const int2 = await executeSubagentTool(SUBAGENT_INTERRUPT_TOOL_NAME, { agentId: forkJson.id }, binding);
  assert.equal(Boolean(int1.isError), false);
  assert.equal(Boolean(int2.isError), false);
  assert.equal(service.getRunningCount(), 0);
  assert.equal(service.getAgent(spawnJson.id)?.status, "interrupted");
  assert.equal(service.getAgent(forkJson.id)?.status, "interrupted");

  // 9. Verify maxDepth = 3 recursion guard & tool omission at maxDepth
  maxConcurrent = 6;
  const depth3Defs = getSubagentToolDefinitions({ sessionId: "sub-d3", depth: 3, service });
  assert.equal(
    depth3Defs.some((t) => t.name === SUBAGENT_SPAWN_TOOL_NAME || t.name === SUBAGENT_FORK_TOOL_NAME),
    false,
    "Depth 3 subagents must not be given spawn/fork tools"
  );
  const d1 = await service.launchSubagent({ parentSessionId: parentSess.id, prompt: "d1" });
  assert.equal(d1.ok, true);
  assert.equal(d1.agent?.depth, 1);
  const d2 = await service.launchSubagent({ parentSessionId: d1.agent!.id, prompt: "d2" });
  assert.equal(d2.ok, true);
  assert.equal(d2.agent?.depth, 2);
  const d3 = await service.launchSubagent({ parentSessionId: d2.agent!.id, prompt: "d3" });
  assert.equal(d3.ok, true);
  assert.equal(d3.agent?.depth, 3);
  const d4 = await service.launchSubagent({ parentSessionId: d3.agent!.id, prompt: "d4" });
  assert.equal(d4.ok, false);
  assert.match(d4.error ?? "", /recursion limit/i);

  // Interrupting d1 recursively interrupts d2 and d3!
  service.interruptSubagent(d1.agent!.id);
  assert.equal(service.getRunningCount(), 0);

  // 10. Non-blocked ACP subagent succeeds cleanly when parent idle -> queues followup
  parentActive = false;
  const acpOk = await service.launchSubagent({
    parentSessionId: parentSess.id,
    name: "codex-helper",
    prompt: "Check build output",
    providerKind: "acp",
    modelId: "codex",
  });
  assert.equal(acpOk.ok, true);
  await service.waitForTreeWork(parentSess.id);
  assert.equal(service.getAgent(acpOk.agent!.id)?.status, "completed");
  assert.ok(
    parentInbox.snapshot().nextTurn.some((i) => i.text.includes("ACP worker done for codex-helper")),
    "Idle parent should receive <subagent_completed> in nextTurn followup"
  );

  db.close();
});

test("F01 AgentTeamBoard: teamMode tool mounting, CAS revision enforcement, DAG cycle detection, and writeScopes overlap warnings", async () => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "veloom-phase4-team-")));
  try {
    const board = new AgentTeamBoard();
    const sessionId = "sess-team-1";

    // Disabled by default -> team tools NOT mounted in WorkspaceTools
    const toolsetOff = await buildApiWorkspaceToolset({
      projectRoot: workDir,
      projectName: "TeamProj",
      draftsDir: join(workDir, "drafts"),
      listMcpServers: async () => [],
      collab: { teamBoard: { sessionId, board } },
      onDraft: async () => {},
      onWrite: () => {},
    });
    assert.equal(
      toolsetOff.tools.some((t) => t.name === TEAM_TASK_CREATE_TOOL_NAME),
      false
    );
    await toolsetOff.dispose();

    // Enable teamMode -> all 4 team tools mounted
    board.setTeamMode(sessionId, true);
    const toolsetOn = await buildApiWorkspaceToolset({
      projectRoot: workDir,
      projectName: "TeamProj",
      draftsDir: join(workDir, "drafts"),
      listMcpServers: async () => [],
      collab: { teamBoard: { sessionId, board } },
      onDraft: async () => {},
      onWrite: () => {},
    });
    for (const name of [
      TEAM_TASK_CREATE_TOOL_NAME,
      TEAM_TASK_LIST_TOOL_NAME,
      TEAM_TASK_GET_TOOL_NAME,
      TEAM_TASK_UPDATE_TOOL_NAME,
    ]) {
      assert.ok(
        toolsetOn.tools.some((t) => t.name === name),
        `Expected team tool ${name} to be mounted when teamMode is enabled`
      );
    }

    // Create task A with writeScopes
    const createA = await toolsetOn.executeTool(TEAM_TASK_CREATE_TOOL_NAME, {
      title: "Implement parser",
      description: "Parse AST",
      owner: "worker-a",
      writeScopes: ["src/parser/"],
    });
    assert.equal(createA.isError, false);
    const taskA = (JSON.parse(createA.outputText) as { task: { id: string; revision: number } }).task;
    assert.equal(taskA.revision, 1);

    // Create task B depending on A with overlapping writeScopes -> advisory warning (not error!)
    const createB = await toolsetOn.executeTool(TEAM_TASK_CREATE_TOOL_NAME, {
      title: "Add parser tests",
      owner: "worker-b",
      blockedBy: [taskA.id],
      writeScopes: ["src/parser/index.ts"],
    });
    assert.equal(createB.isError, false);
    const parsedB = JSON.parse(createB.outputText) as {
      task: { id: string; revision: number };
      overlapWarnings?: string[];
    };
    assert.ok(
      parsedB.overlapWarnings && parsedB.overlapWarnings.length > 0,
      "Expected advisory writeScopes overlap warning"
    );

    // Cycle detection: updating A to depend on B (which depends on A) MUST fail!
    const cycleRes = await toolsetOn.executeTool(TEAM_TASK_UPDATE_TOOL_NAME, {
      taskId: taskA.id,
      expectedRevision: 1,
      blockedBy: [parsedB.task.id],
    });
    assert.equal(cycleRes.isError, true);
    assert.match(cycleRes.outputText, /cycle/i);

    // Valid CAS update increments revision 1 -> 2
    const okUpdate = await toolsetOn.executeTool(TEAM_TASK_UPDATE_TOOL_NAME, {
      taskId: taskA.id,
      expectedRevision: 1,
      status: "in_progress",
    });
    assert.equal(okUpdate.isError, false);
    assert.equal((JSON.parse(okUpdate.outputText) as { task: { revision: number } }).task.revision, 2);

    // Stale expectedRevision (1) MUST be rejected with conflict
    const staleUpdate = await toolsetOn.executeTool(TEAM_TASK_UPDATE_TOOL_NAME, {
      taskId: taskA.id,
      expectedRevision: 1,
      status: "completed",
    });
    assert.equal(staleUpdate.isError, true);
    const staleJson = JSON.parse(staleUpdate.outputText) as { conflictCurrentRevision: number };
    assert.equal(staleJson.conflictCurrentRevision, 2);

    // Get & List tools work cleanly
    const getRes = await toolsetOn.executeTool(TEAM_TASK_GET_TOOL_NAME, { taskId: taskA.id });
    assert.equal(getRes.isError, undefined);
    const listRes = await toolsetOn.executeTool(TEAM_TASK_LIST_TOOL_NAME, { status: "in_progress" });
    assert.equal((JSON.parse(listRes.outputText) as { count: number }).count, 1);

    await toolsetOn.dispose();
  } finally {
    await moveToSystemTrash(workDir).catch(() => {});
  }
});

test("F17 Cross-Session Tools & @ Session Reference: list/search/trace/send guards, Loomi + Chat toolset mounting, and <= 8 KiB snapshot injection", async () => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "veloom-phase4-xsession-")));
  const db = new VeloomDatabase(":memory:");
  try {
    const proj = db.upsertProject("AlphaProj", workDir);
    const sessA = db.createSession(proj.id, "api:p1", "Backend API");
    const sessB = db.createSession(proj.id, "api:p1", "Frontend Dashboard");
    const sessArchived = db.createSession(proj.id, "api:p1", "Archived Legacy");
    db.setSessionArchived(sessArchived.id, true);

    db.addMessage({ sessionId: sessB.id, role: "user", content: "Deploy dashboard metrics v2" });
    db.addMessage({
      sessionId: sessB.id,
      role: "assistant",
      content: "Dashboard metrics endpoint /api/metrics is ready and verified.",
    });
    db.addMessage({ sessionId: sessArchived.id, role: "user", content: "Legacy archived secret metrics" });

    const inboxes = new Map<string, TurnInbox>();
    const getInbox = (sid: string) => {
      let box = inboxes.get(sid);
      if (!box) {
        box = new TurnInbox();
        inboxes.set(sid, box);
      }
      return box;
    };

    const activeSessions = new Set<string>();
    const dispatchedIdleTurns: string[] = [];
    const subagentIds = new Set<string>(["sub_fake_child"]);

    const chatBinding = {
      callerSessionId: sessA.id,
      callerTitle: sessA.title,
      currentProjectId: proj.id,
      db,
      getInbox,
      isSessionActive: (sid: string) => activeSessions.has(sid),
      isSubagentSession: (sid: string) => subagentIds.has(sid),
      dispatchIdleTurn: (sid: string) => dispatchedIdleTurns.push(sid),
    };

    // 1. veloom_list_sessions excludes archived sessions
    const listRes = executeCrossSessionTool(LIST_SESSIONS_TOOL_NAME, { limit: 10 }, chatBinding);
    const listJson = JSON.parse(listRes.outputText) as {
      sessions: Array<{ sessionId: string; title: string }>;
    };
    assert.equal(listJson.sessions.length, 2);
    assert.equal(
      listJson.sessions.some((s) => s.sessionId === sessArchived.id),
      false
    );

    // 2. veloom_session_search finds active match and excludes archived session
    const searchRes = executeCrossSessionTool(
      SESSION_SEARCH_TOOL_NAME,
      { query: "metrics", limit: 10 },
      chatBinding
    );
    const searchJson = JSON.parse(searchRes.outputText) as {
      hits: Array<{ sessionId: string; snippet: string }>;
    };
    assert.ok(searchJson.hits.some((h) => h.sessionId === sessB.id));
    assert.equal(
      searchJson.hits.some((h) => h.sessionId === sessArchived.id),
      false
    );

    // 3. veloom_session_trace returns SessionTrajectory turns + stats
    const traceRes = executeCrossSessionTool(
      SESSION_TRACE_TOOL_NAME,
      { sessionId: sessB.id, limit: 5 },
      chatBinding
    );
    const traceJson = JSON.parse(traceRes.outputText) as {
      ok: boolean;
      totalTurns: number;
      turns: Array<{ promptPreview: string }>;
    };
    assert.equal(traceJson.ok, true);
    assert.equal(traceJson.totalTurns, 1);
    assert.match(traceJson.turns[0]?.promptPreview ?? "", /metrics v2/);

    // 4. veloom_session_send_message strictly rejects self, archived, and subagent sessions
    const selfSend = executeCrossSessionTool(
      SESSION_SEND_MESSAGE_TOOL_NAME,
      { sessionId: sessA.id, message: "Hello self" },
      chatBinding
    );
    assert.equal(selfSend.isError, true);

    const archivedSend = executeCrossSessionTool(
      SESSION_SEND_MESSAGE_TOOL_NAME,
      { sessionId: sessArchived.id, message: "Wake archive" },
      chatBinding
    );
    assert.equal(archivedSend.isError, true);

    const subagentSend = executeCrossSessionTool(
      SESSION_SEND_MESSAGE_TOOL_NAME,
      { sessionId: "sub_fake_child", message: "Bypass subagent" },
      chatBinding
    );
    assert.equal(subagentSend.isError, true);

    // 5. Busy delivery -> steer in nextStep with runtime attribution
    activeSessions.add(sessB.id);
    const busySend = executeCrossSessionTool(
      SESSION_SEND_MESSAGE_TOOL_NAME,
      { sessionId: sessB.id, message: "Please include p99 latency too." },
      chatBinding
    );
    assert.equal(busySend.isError, undefined);
    const busyJson = JSON.parse(busySend.outputText) as { deliveryMode: string };
    assert.equal(busyJson.deliveryMode, "steer");
    const steerItem = getInbox(sessB.id).snapshot().nextStep[0];
    assert.ok(
      steerItem?.text.includes(
        `<cross_session_message from_session="${sessA.id}" from_title="Backend API" hop_depth="1">`
      )
    );
    assert.ok(steerItem?.text.includes("p99 latency"));

    // 6. Idle delivery -> followup in nextTurn + dispatchIdleTurn
    activeSessions.delete(sessB.id);
    const idleSend = executeCrossSessionTool(
      SESSION_SEND_MESSAGE_TOOL_NAME,
      { sessionId: sessB.id, message: "Run final smoke check." },
      chatBinding
    );
    assert.equal(idleSend.isError, undefined);
    const idleJson = JSON.parse(idleSend.outputText) as { deliveryMode: string };
    assert.equal(idleJson.deliveryMode, "followup_dispatched");
    assert.deepEqual(dispatchedIdleTurns, [sessB.id]);
    assert.ok(getInbox(sessB.id).snapshot().nextTurn[0]?.text.includes("Run final smoke check."));

    // 7. Verify BOTH normal Chat toolset AND Loomi toolset mount all 4 cross-session tools
    const loomiToolset = await buildApiWorkspaceToolset({
      projectRoot: workDir,
      projectName: "Loomi Workspace",
      draftsDir: "",
      listMcpServers: async () => [],
      collab: {
        crossSession: {
          ...chatBinding,
          callerSessionId: "loomi-run-1",
          callerTitle: "Loomi",
          currentProjectId: undefined,
        },
      },
      onDraft: async () => {},
      onWrite: () => {},
    });
    for (const toolName of CROSS_SESSION_TOOL_NAMES) {
      assert.ok(
        loomiToolset.tools.some((t) => t.name === toolName),
        `Loomi workspace toolset must expose ${toolName}`
      );
    }
    const loomiSendRes = await loomiToolset.executeTool(SESSION_SEND_MESSAGE_TOOL_NAME, {
      sessionId: sessA.id,
      message: "Loomi reminder: verify API schema",
    });
    assert.equal(loomiSendRes.isError, undefined);
    assert.ok(getInbox(sessA.id).snapshot().nextTurn[0]?.text.includes('from_title="Loomi"'));
    await loomiToolset.dispose();

    // 8. @ Session Reference: listSessionCandidates + @[label](veloom-session:<id>) snapshot injection <= 8 KiB, max 3 refs
    const candidates = listSessionCandidates(db, {
      query: "front",
      excludeSessionId: sessA.id,
    });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.sessionId, sessB.id);

    const sessHuge = db.createSession(proj.id, "api:p1", "Huge Session");
    const sess3 = db.createSession(proj.id, "api:p1", "Session Three");
    const sess4 = db.createSession(proj.id, "api:p1", "Session Four");
    db.addMessage({ sessionId: sessHuge.id, role: "user", content: "X".repeat(20_000) });
    db.addMessage({ sessionId: sess3.id, role: "user", content: "Context three" });
    db.addMessage({ sessionId: sess4.id, role: "user", content: "Context four (exceeds max 3)" });

    const prompt = [
      `Compare @[Frontend Dashboard](veloom-session:${sessB.id})`,
      `with @[Huge Session](veloom-session:${sessHuge.id})`,
      `and @[Session Three](veloom-session:${sess3.id})`,
      `and @[Session Four](veloom-session:${sess4.id})`,
    ].join(" ");
    const enriched = enrichPromptWithSessionReferences(db, prompt, sessA.id);
    assert.equal(enriched.snapshots.length, 3, "Must cap explicit session references at max 3");
    assert.deepEqual(enriched.referencedSessionIds, [sessB.id, sessHuge.id, sess3.id]);
    for (const snap of enriched.snapshots) {
      assert.ok(snap.startsWith("<referenced_session "), "Expected <referenced_session> XML wrapper");
      assert.ok(
        Buffer.byteLength(snap, "utf8") <= MAX_SESSION_REFERENCE_BYTES,
        `Snapshot byte length ${Buffer.byteLength(snap, "utf8")} must stay <= 8192 bytes`
      );
    }
  } finally {
    db.close();
    await moveToSystemTrash(workDir).catch(() => {});
  }
});

test("F15 Continuous Goals: active_goal_json persistence, restart disarmed safety, full-tool GoalRoundDriver after subagents settle, CAS + anti-premature-block floor, and /goal commands", async () => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "veloom-phase4-goal-")));
  const db = new VeloomDatabase(":memory:");
  try {
    const proj = db.upsertProject("GoalProj", workDir);
    const sess = db.createSession(proj.id, "api:prof-deepseek", "Autonomous Migration");
    const inbox = new TurnInbox();

    // 1. Persistence + Restart disarmed safety
    const driver1 = new GoalDriver({
      getPersistedGoal: (sid) => db.getSessionActiveGoal(sid),
      setPersistedGoal: (sid, g) => db.setSessionActiveGoal(sid, g),
      sessionExists: (sid) => Boolean(db.getSession(sid)),
      getInbox: () => inbox,
    });
    const created = driver1.createGoal(sess.id, "Migrate all services to strict schemas", 5);
    assert.equal(created.ok, true);
    assert.equal(created.goal?.status, "active");
    assert.equal(created.goal?.activation, "armed");
    assert.equal(created.goal?.revision, 1);

    // Persisted in sessions.active_goal_json (zero new tables!)
    const rawRow = db.getSessionActiveGoal(sess.id);
    assert.ok(rawRow && rawRow.objective === "Migrate all services to strict schemas");

    // Simulate process restart with a fresh GoalDriver instance -> MUST start disarmed!
    const restartLaunches: string[] = [];
    const driver2 = new GoalDriver({
      getPersistedGoal: (sid) => db.getSessionActiveGoal(sid),
      setPersistedGoal: (sid, g) => db.setSessionActiveGoal(sid, g),
      sessionExists: (sid) => Boolean(db.getSession(sid)),
      getInbox: () => inbox,
      launchFullTurn: (sid) => restartLaunches.push(sid),
    });
    const loadedAfterRestart = driver2.getGoal(sess.id);
    assert.equal(loadedAfterRestart?.status, "active");
    assert.equal(loadedAfterRestart?.activation, "disarmed");
    assert.equal(driver2.onTurnSettled(sess.id, "completed"), false);
    assert.equal(restartLaunches.length, 0, "Restarted disarmed goal must NEVER auto-spend tokens");

    // 2. CAS & anti-premature-block floor via GoalTools
    const goalBinding = { sessionId: sess.id, driver: driver2 };
    const staleRes = executeGoalTool(
      UPDATE_GOAL_TOOL_NAME,
      { expectedRevision: 99, progressSummary: "stale" },
      goalBinding
    );
    assert.equal(staleRes.isError, true);

    // First blocked check -> stays active (consecutiveBlockedChecks = 1 < 2)
    const block1 = executeGoalTool(
      UPDATE_GOAL_TOOL_NAME,
      { expectedRevision: 1, status: "blocked", blockedReason: "Missing fixture file" },
      goalBinding
    );
    assert.equal(block1.isError, false);
    const block1Json = JSON.parse(block1.outputText) as { goal: SessionGoalState; blockDeferred: boolean };
    assert.equal(block1Json.blockDeferred, true);
    assert.equal(block1Json.goal.status, "active");
    assert.equal(block1Json.goal.consecutiveBlockedChecks, 1);
    assert.equal(block1Json.goal.revision, 2);

    // Second consecutive blocked check -> hits floor (>= 2) -> transitions to blocked & disarmed
    const block2 = executeGoalTool(
      UPDATE_GOAL_TOOL_NAME,
      {
        expectedRevision: 2,
        status: "blocked",
        blockedReason: "Still missing fixture after fallback search",
      },
      goalBinding
    );
    assert.equal(block2.isError, false);
    const block2Json = JSON.parse(block2.outputText) as { goal: SessionGoalState };
    assert.equal(block2Json.goal.status, "blocked");
    assert.equal(block2Json.goal.activation, "disarmed");
    assert.equal(block2Json.goal.consecutiveBlockedChecks, 2);
    assert.equal(block2Json.goal.revision, 3);

    // Resume goal -> re-arms & resets consecutiveBlockedChecks to 0
    const resumed = driver2.resumeGoal(sess.id);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.goal?.status, "active");
    assert.equal(resumed.goal?.activation, "armed");
    assert.equal(resumed.goal?.consecutiveBlockedChecks, 0);

    // 3. GoalRoundDriver waits for subagents.waitForTreeWork() BEFORE launching full-tool continuation round!
    const childGate = deferred<{ text: string; stopReason: string }>();
    const subagents = new SubagentService({
      getSession: (id) => db.getSession(id),
      getProject: (id) => db.getProject(id),
      listMessages: (id) => db.listMessages(id),
      listApiProfiles: async () => [makeTestProfile()],
      getInbox: () => inbox,
      runDirectSubagent: async () => await childGate.promise,
    });

    const launchedFullTurnTools: string[][] = [];
    const roundScheduled = deferred<void>();
    const driver3 = new GoalDriver({
      getPersistedGoal: (sid) => db.getSessionActiveGoal(sid),
      setPersistedGoal: (sid, g) => db.setSessionActiveGoal(sid, g),
      sessionExists: (sid) => Boolean(db.getSession(sid)),
      getInbox: () => inbox,
      waitForTreeWork: (sid, sig) => subagents.waitForTreeWork(sid, sig),
      launchFullTurn: (sid) => {
        void (async () => {
          // Verify the dispatched goal round runs with FULL workspace + collab tools (never tools: [])
          const fullToolset = await buildApiWorkspaceToolset({
            projectRoot: workDir,
            projectName: "GoalProj",
            draftsDir: join(workDir, "drafts"),
            listMcpServers: async () => [],
            collab: {
              subagents: { sessionId: sid, depth: 0, service: subagents },
              goal: { sessionId: sid, driver: driver3 },
            },
            onDraft: async () => {},
            onWrite: () => {},
          });
          launchedFullTurnTools.push(fullToolset.tools.map((t) => t.name));
          await fullToolset.dispose();
          roundScheduled.resolve();
        })();
      },
    });
    driver3.resumeGoal(sess.id);

    // Launch a running child subagent before parent turn settles
    const child = await subagents.launchSubagent({
      parentSessionId: sess.id,
      name: "migration-worker",
      prompt: "Convert module A",
    });
    assert.equal(child.ok, true);

    // Parent turn finishes cleanly -> GoalDriver starts waiting for subagent tree work
    assert.equal(driver3.onTurnSettled(sess.id, "completed"), true);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(
      launchedFullTurnTools.length,
      0,
      "GoalRoundDriver MUST wait for running subagents before launching next round"
    );

    // Now settle the subagent -> GoalRoundDriver immediately schedules <goal_round> full turn!
    childGate.resolve({ text: "Module A converted cleanly.", stopReason: "end_turn" });
    await roundScheduled.promise;

    assert.equal(launchedFullTurnTools.length, 1);
    const mountedNames = launchedFullTurnTools[0]!;
    assert.ok(mountedNames.includes("read_project_file"), "Goal round must have full workspace tools");
    assert.ok(mountedNames.includes("write_project_file"), "Goal round must have write tools");
    assert.ok(mountedNames.includes(SUBAGENT_SPAWN_TOOL_NAME), "Goal round must have subagent tools");
    assert.ok(
      mountedNames.includes(GET_GOAL_TOOL_NAME) &&
        mountedNames.includes(CREATE_GOAL_TOOL_NAME) &&
        mountedNames.includes(UPDATE_GOAL_TOOL_NAME)
    );
    assert.ok(
      inbox.snapshot().nextTurn.some((i) => i.source === "goal-round" && i.text.includes("<goal_round")),
      "GoalRoundDriver must queue <goal_round> prompt via TurnInbox.followup()"
    );
    assert.equal(driver3.getGoal(sess.id)?.roundCount, 1);

    // 4. /goal slash commands (zero OS dialogs, strict ASCII matching)
    assert.deepEqual(parseGoalSlashCommand("/goal"), { matched: true, action: "status" });
    assert.deepEqual(parseGoalSlashCommand("/goal Ship v2"), {
      matched: true,
      action: "create",
      objective: "Ship v2",
    });
    assert.deepEqual(parseGoalSlashCommand("/goal pause"), { matched: true, action: "pause" });
    assert.deepEqual(parseGoalSlashCommand("/goal resume"), { matched: true, action: "resume" });
    assert.deepEqual(parseGoalSlashCommand("/goal clear"), { matched: true, action: "clear" });
    assert.deepEqual(parseGoalSlashCommand("please set a goal for me"), { matched: false });

    const notices: Array<{ title: string; description: string }> = [];
    const slashCtx = {
      sessionExists: (sid: string) => Boolean(db.getSession(sid)),
      getGoal: (sid: string) => driver3.getGoal(sid),
      createGoal: (sid: string, obj: string) => driver3.createGoal(sid, obj),
      pauseGoal: (sid: string) => driver3.pauseGoal(sid),
      resumeGoal: (sid: string) => driver3.resumeGoal(sid),
      clearGoal: (sid: string) => driver3.clearGoal(sid),
      emitNotice: (_severity: "info" | "warning", title: string, description: string) => {
        notices.push({ title, description });
      },
    };

    const createSlash = applyGoalSlashCommand(slashCtx, sess.id, "/goal Build release notes", false);
    assert.equal(createSlash.handled, false);
    assert.equal(createSlash.text, "Build release notes");
    assert.equal(driver3.getGoal(sess.id)?.objective, "Build release notes");

    const pauseSlash = applyGoalSlashCommand(slashCtx, sess.id, "/goal pause", false);
    assert.equal(pauseSlash.handled, true);
    assert.equal(driver3.getGoal(sess.id)?.status, "paused");
    assert.equal(driver3.getGoal(sess.id)?.activation, "disarmed");

    const resumeSlash = applyGoalSlashCommand(slashCtx, sess.id, "/goal resume", false);
    assert.equal(resumeSlash.handled, false);
    assert.match(resumeSlash.text, /<goal_round/);
    assert.equal(driver3.getGoal(sess.id)?.activation, "armed");

    const statusSlash = applyGoalSlashCommand(slashCtx, sess.id, "/goal", false);
    assert.equal(statusSlash.handled, true);
    assert.ok(notices.some((n) => n.title === "Goal Status"));

    const clearSlash = applyGoalSlashCommand(slashCtx, sess.id, "/goal clear", false);
    assert.equal(clearSlash.handled, true);
    assert.equal(driver3.getGoal(sess.id), null);
    assert.equal(db.getSessionActiveGoal(sess.id), null);

    // 5. Verify VeloomClientAgent mock bridge exposes all Phase 4 methods
    const mockAgent = createMockAgentBridge();
    assert.deepEqual(await mockAgent.listSubagents(sess.id), []);
    assert.equal((await mockAgent.setTeamMode(sess.id, true)).board.enabled, true);
    assert.deepEqual(await mockAgent.listSessionCandidates("test", sess.id), []);
    assert.equal((await mockAgent.createGoal(sess.id, "Mock goal", 5)).goal?.activation, "armed");
    assert.equal((await mockAgent.clearGoal(sess.id)).cleared, true);

    // 6. Verify ConfigStore subagent preferences sanitization (stripping Claude) & Phase 4 IPC schemas
    const cfgStore = new ConfigStore(join(workDir, "config"), join(workDir, "plugins"));
    const updatedCfg = await cfgStore.setAppPreferences({
      agentRuntime: {
        subagentMaxConcurrent: 99,
        subagentAllowedModels: ["deepseek-chat", "claude-sonnet-4", "anthropic/claude-3.7", "qwen3-coder"],
      },
    });
    assert.equal(updatedCfg.agentRuntime?.subagentMaxConcurrent, 16);
    assert.deepEqual(updatedCfg.agentRuntime?.subagentAllowedModels, ["deepseek-chat", "qwen3-coder"]);

    for (const ch of Object.keys(AGENT_COLLAB_IPC_SCHEMAS)) {
      assert.ok(DEFAULT_IPC_ARGS_SCHEMAS[ch], `Missing IPC schema in DEFAULT_IPC_ARGS_SCHEMAS: ${ch}`);
    }
    assert.equal(
      DEFAULT_IPC_ARGS_SCHEMAS["veloom:agent:createGoal"]!.safeParse(["sess-1", "Ship v2", 8]).success,
      true
    );
    assert.equal(
      DEFAULT_IPC_ARGS_SCHEMAS["veloom:agent:setTeamMode"]!.safeParse(["sess-1", true]).success,
      true
    );
    assert.equal(DEFAULT_IPC_ARGS_SCHEMAS["veloom:agent:listSessionCandidates"]!.safeParse([]).success, true);
  } finally {
    db.close();
    await moveToSystemTrash(workDir).catch(() => {});
  }
});
