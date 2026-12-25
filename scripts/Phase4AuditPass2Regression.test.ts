import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AcpGatewaySession, runApiTurn, TurnInbox } from "@veloom/acp-gateway";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { ApiProviderProfile, ProviderId, SessionRecord } from "@veloom/shared/Types.js";
import { createAcpMcpApprovalTracker } from "../apps/desktop/src/AcpInteractions.js";
import {
  CrossSessionDispatchGuard,
  executeCrossSessionTool,
  extractCrossSessionHopDepth,
  LIST_SESSIONS_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_MESSAGE_TOOL_NAME,
  SESSION_TRACE_TOOL_NAME,
} from "../apps/desktop/src/CrossSessionTools.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import { JobRegistry } from "../apps/desktop/src/JobRegistry.js";
import type { LiveSessionEntry, MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { createScheduledAcpRelayGuard } from "../apps/desktop/src/ScheduledAcpRelay.js";
import { SessionWorkflowManager } from "../apps/desktop/src/SessionWorkflowState.js";
import { SidechatService } from "../apps/desktop/src/SidechatService.js";
import { SubagentService } from "../apps/desktop/src/SubagentService.js";
import {
  executeSubagentTool,
  SUBAGENT_INTERRUPT_TOOL_NAME,
  SUBAGENT_SEND_MESSAGE_TOOL_NAME,
  SUBAGENT_SPAWN_TOOL_NAME,
} from "../apps/desktop/src/SubagentTools.js";

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={getPath:()=>'/tmp'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={},nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={},Notification={isSupported:()=>false};"
  );
const electronHook = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(specifier, context);
  },
});
const [
  { requestDirectPermission },
  { clearTurnPermissions },
  { handleAcpPermissionRequest },
  { isPermissiveAcpMode, selectPlanSafeAcpMode, syncLiveAcpSessionForPlanMode },
  { formatTurnInboxItemsForStandaloneTurn, scheduleQueuedFollowupTurn },
  { executeChatTurn },
] = await Promise.all([
  import("../apps/desktop/src/DirectPermission.js"),
  import("../apps/desktop/src/MainRuntimeEnv.js"),
  import("../apps/desktop/src/MainAcpPrompts.js"),
  import("../apps/desktop/src/MainAcpConfig.js"),
  import("../apps/desktop/src/MainTurnHelpers.js"),
  import("../apps/desktop/src/MainTurnExecution.js"),
]).finally(() => electronHook.deregister());

const TEST_API_PROFILE: ApiProviderProfile = {
  id: "p1",
  name: "P1",
  protocol: "openai-compatible",
  baseUrl: "https://example.test/v1",
  apiKey: "k",
  enabled: true,
  defaultModel: "gpt-5",
  models: ["gpt-5"],
};

const STRICT_PERM_POLICY = {
  autoApproveProjectReads: false,
  autoApproveProjectWrites: false,
  requireConfirmForShell: true,
  shellAllowPatterns: [],
  protectedFilePatterns: [],
  trustedExternalReadDirs: [],
  rememberSessionApprovals: false,
};

test("BE2-P0-1: ACP Plan Mode default-denies kind=other/missing/MCP/Office tools and downgrades permissive modes", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-be2-p0-1-")));
  try {
    const officeGuard = createScheduledAcpRelayGuard("codex");
    officeGuard.bind("acp-1", "veloom-workspace", ["veloom_generate_docx"]);
    const mcpTracker = createAcpMcpApprovalTracker();
    mcpTracker.observe(
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-mcp-1",
        title: "veloom-workspace: veloom_generate_docx",
        kind: "other",
        status: "pending",
        rawInput: { server: "veloom-workspace", tool: "veloom_generate_docx" },
      } as never,
      "acp-1"
    );

    const turnAc = new AbortController();
    const entry = {
      inTurn: true,
      configState: { currentModelId: "gpt-5", currentModeId: "read-only" },
      approvedPermissionKeys: new Set<string>(),
    } as unknown as LiveSessionEntry;
    const rt = {
      liveSessionRevision: 1,
      sessionRevisions: new Map([["sess-plan", 1]]),
      activeTurns: new Map([["sess-plan", turnAc]]),
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      sessionWorkflows: { getPlanMode: (sid: string) => sid === "sess-plan" },
      configStore: {
        getPermissionPolicy: async () => ({
          autoApproveProjectReads: true,
          autoApproveProjectWrites: true,
          requireConfirmForShell: false,
          shellAllowPatterns: [],
          protectedFilePatterns: [],
          trustedExternalReadDirs: [],
          rememberSessionApprovals: false,
        }),
      },
    } as unknown as MainRuntime;

    const ctx = {
      rt,
      sessionId: "sess-plan",
      providerId: "codex",
      projectPath: root,
      foreground: false,
      entry,
      getClientSessionId: () => "acp-1",
      officeGuard,
      mcpTracker,
    };

    const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }];

    // 1) Correlated MCP Office write approval must be denied BEFORE officeGuard.permission can auto-approve
    const mcpRes = await handleAcpPermissionRequest(ctx, {
      sessionId: "acp-1",
      toolCall: { toolCallId: "tc-mcp-1", title: "veloom_generate_docx", kind: "other" },
      options,
      _meta: { is_mcp_tool_approval: true },
    });
    assert.equal(mcpRes.outcome.outcome, "cancelled");

    // 2) Missing kind defaults to "other" and is denied
    const missingKindRes = await handleAcpPermissionRequest(ctx, {
      sessionId: "acp-1",
      toolCall: { toolCallId: "tc-2", title: "Unknown mutation" },
      options,
    });
    assert.equal(missingKindRes.outcome.outcome, "cancelled");

    // 3) Permissive mode classification + safe mode selection + live downgrade/close
    assert.equal(isPermissiveAcpMode("auto"), true);
    assert.equal(isPermissiveAcpMode("full-access"), true);
    assert.equal(isPermissiveAcpMode("acceptEdits"), true);
    assert.equal(isPermissiveAcpMode("read-only"), false);
    assert.equal(isPermissiveAcpMode("plan"), false);

    assert.equal(
      selectPlanSafeAcpMode(
        [{ value: "auto" }, { value: "full-access" }, { value: "read-only" }],
        "full-access"
      ),
      "read-only"
    );

    const appliedModes: string[] = [];
    let closed = false;
    const liveEntry = {
      providerId: "codex",
      inTurn: false,
      configState: {
        providerId: "codex",
        modeSource: "session_mode",
        modeConfigId: null,
        currentModeId: "full-access",
        modes: [
          { value: "read-only", name: "Read Only" },
          { value: "full-access", name: "Full Access" },
        ],
      },
      client: {
        isConnected: true,
        setMode: async (m: string) => {
          appliedModes.push(m);
          return {};
        },
        close: async () => {
          closed = true;
        },
      },
    } as unknown as LiveSessionEntry;
    const liveRt = {
      liveSessions: new Map([["sess-plan", liveEntry]]),
      activeTurns: new Map(),
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      deferredSessionReloads: new Set(),
    } as unknown as MainRuntime;

    await syncLiveAcpSessionForPlanMode(liveRt, "sess-plan", true);
    assert.deepEqual(appliedModes, ["read-only"]);
    assert.equal(liveEntry.configState.currentModeId, "read-only");
    assert.equal(closed, false);

    // When no safe mode exists, live permissive session must be closed!
    liveEntry.configState.currentModeId = "full-access";
    liveEntry.configState.modes = [{ value: "full-access", name: "Full Access" }];
    await syncLiveAcpSessionForPlanMode(liveRt, "sess-plan", true);
    assert.equal(closed, true);
    assert.equal(liveRt.liveSessions.has("sess-plan"), false);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("BE2-P0-2: Cross-session ping-pong guard enforces hop depth, consecutive wakes (reset on human turn), and rate limit", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-be2-p0-2-")));
  const db = new VeloomDatabase(join(root, "test.sqlite"));
  try {
    const proj = db.upsertProject("ProjA", root);
    const sA = db.createSession(proj.id, "api:p1", "Session A");
    const sB = db.createSession(proj.id, "api:p1", "Session B");
    const sC = db.createSession(proj.id, "api:p1", "Session C");
    const sD = db.createSession(proj.id, "api:p1", "Session D");
    const inboxes = new Map<string, TurnInbox>();
    const getInbox = (sid: string) => {
      let box = inboxes.get(sid);
      if (!box) {
        box = new TurnInbox();
        inboxes.set(sid, box);
      }
      return box;
    };

    let nowMs = 10_000;
    const guard = new CrossSessionDispatchGuard({
      maxHopDepth: 2,
      maxConsecutiveWakes: 3,
      maxSendsPerWindow: 4,
      rateWindowMs: 60_000,
      now: () => nowMs,
    });

    const sendFrom = (caller: SessionRecord, targetId: string, msg: string) =>
      executeCrossSessionTool(
        SESSION_SEND_MESSAGE_TOOL_NAME,
        { sessionId: targetId, message: msg },
        {
          callerSessionId: caller.id,
          callerTitle: caller.title,
          currentProjectId: proj.id,
          guard,
          db,
          getInbox,
          isSessionActive: () => false,
          dispatchIdleTurn: () => {},
        }
      );

    // Hop 1: A (depth 0) -> B (depth 1)
    const r1 = sendFrom(sA, sB.id, "Ping B");
    assert.equal(r1.isError, undefined);
    const msgToB = getInbox(sB.id).claimTurn()!.text;
    assert.equal(extractCrossSessionHopDepth(msgToB), 1);

    // Hop 2: B wakes with hop_depth=1 -> sends to C (depth 2)
    guard.beginTurn(sB.id, msgToB);
    const r2 = sendFrom(sB, sC.id, "Forward C");
    assert.equal(r2.isError, undefined);
    const msgToC = getInbox(sC.id).claimTurn()!.text;
    assert.equal(extractCrossSessionHopDepth(msgToC), 2);

    // Hop 3: C wakes with hop_depth=2 -> sending to D (depth 3 > 2) must be rejected!
    guard.beginTurn(sC.id, msgToC);
    const r3 = sendFrom(sC, sD.id, "Too deep");
    assert.equal(r3.isError, true);
    assert.equal(JSON.parse(r3.outputText).errorCode, "hop_limit_exceeded");
    guard.endTurn(sB.id);
    guard.endTurn(sC.id);

    // Consecutive autonomous wakeups on target sB: already 1, allow 2 more -> 4th blocked until human turn
    assert.equal(sendFrom(sA, sB.id, "Wake 2").isError, undefined);
    assert.equal(sendFrom(sA, sB.id, "Wake 3").isError, undefined);
    const wakeCap = sendFrom(sA, sB.id, "Wake 4");
    assert.equal(wakeCap.isError, true);
    assert.equal(JSON.parse(wakeCap.outputText).errorCode, "consecutive_wakeup_limit_exceeded");

    // Human turn on B resets B's consecutive wakeup counter
    guard.onHumanTurn(sB.id);
    assert.equal(sendFrom(sA, sB.id, "Wake after human").isError, undefined);

    // Caller A now has 4 sends inside 60s window -> 5th send hits rate limit
    const rateBlocked = sendFrom(sA, sC.id, "Rate limited");
    assert.equal(rateBlocked.isError, true);
    assert.equal(JSON.parse(rateBlocked.outputText).errorCode, "rate_limit_exceeded");

    // Advancing clock past window allows again
    nowMs += 61_000;
    assert.equal(sendFrom(sA, sC.id, "After window").isError, undefined);
  } finally {
    db.close();
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("BE2-P0-3: Client.applySessionPreferences fails closed on blocked model & normalizes 'default' to null", async () => {
  const makeClient = (
    setConfigImpl: (configId: string, value: string) => Promise<{ configOptions: unknown[] }>
  ) => {
    const client = new AcpGatewaySession({ command: "echo", cwd: process.cwd() });
    (client as unknown as { setConfigOption: typeof setConfigImpl }).setConfigOption = setConfigImpl;
    return client;
  };

  const blockedInitOptions = [
    {
      id: "model",
      category: "model",
      type: "select" as const,
      name: "Model",
      currentValue: "claude-3-7-sonnet",
      options: [
        { value: "claude-3-7-sonnet", name: "Claude" },
        { value: "gpt-5", name: "GPT-5" },
      ],
    },
  ];

  // 1) CLI ignores switch and keeps blocked Claude -> MUST throw BLOCKED_CLAUDE_POLICY_REASON
  const stubbornClient = makeClient(async () => ({ configOptions: blockedInitOptions }));
  await assert.rejects(
    () =>
      stubbornClient.applySessionPreferences({ providerId: "codex", modelId: "default" }, blockedInitOptions),
    /Claude|Anthropic/i
  );

  // 2) CLI drops model option in updated configOptions after booting with blocked model -> MUST fail closed
  const emptyUpdateClient = makeClient(async () => ({ configOptions: [] }));
  await assert.rejects(
    () =>
      emptyUpdateClient.applySessionPreferences(
        { providerId: "codex", modelId: "gpt-5" },
        blockedInitOptions
      ),
    /Claude|Anthropic/i
  );

  // 3) CLI genuinely switches from blocked default to gpt-5 -> succeeds cleanly!
  const calls: Array<[string, string]> = [];
  const compliantClient = makeClient(async (configId, value) => {
    calls.push([configId, value]);
    return {
      configOptions: [
        {
          ...blockedInitOptions[0]!,
          currentValue: value,
        },
      ],
    };
  });
  const switched = await compliantClient.applySessionPreferences(
    { providerId: "codex", modelId: "default" },
    blockedInitOptions
  );
  assert.deepEqual(calls, [["model", "gpt-5"]]);
  assert.equal(switched.currentModelId, "gpt-5");

  // 4) Passing modelId: "default" on non-blocked session normalizes to null (no literal "default" forwarded)
  const nonBlockedCalls: Array<[string, string]> = [];
  const normalClient = makeClient(async (configId, value) => {
    nonBlockedCalls.push([configId, value]);
    return { configOptions: [] };
  });
  const okConfig = await normalClient.applySessionPreferences({ providerId: "codex", modelId: "default" }, [
    {
      id: "model",
      category: "model",
      type: "select" as const,
      name: "Model",
      currentValue: "gpt-5",
      options: [{ value: "gpt-5", name: "GPT-5" }],
    },
  ]);
  assert.deepEqual(nonBlockedCalls, []);
  assert.equal(okConfig.currentModelId, "gpt-5");
});

test("BE2-P1-4: Cross-session tools enforce binding.currentProjectId across list/search/trace/send while Loomi retains cross-project access", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-be2-p1-4-")));
  const dirA = join(root, "proj-a");
  const dirB = join(root, "proj-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const db = new VeloomDatabase(join(root, "test.sqlite"));
  try {
    const projA = db.upsertProject("ProjA", dirA);
    const projB = db.upsertProject("ProjB", dirB);
    const sessA = db.createSession(projA.id, "api:p1", "Alpha Session");
    const sessB = db.createSession(projB.id, "api:p1", "Secret Beta");
    db.addMessage({ sessionId: sessB.id, role: "user", content: "topsecret financial token" });

    const inboxMap = new Map<string, TurnInbox>();
    const makeBinding = (currentProjectId?: string) => ({
      callerSessionId: sessA.id,
      callerTitle: currentProjectId ? "Alpha" : "Loomi",
      currentProjectId,
      guard: new CrossSessionDispatchGuard(),
      db,
      getInbox: (sid: string) => {
        let box = inboxMap.get(sid);
        if (!box) {
          box = new TurnInbox();
          inboxMap.set(sid, box);
        }
        return box;
      },
      isSessionActive: () => false,
      dispatchIdleTurn: () => {},
    });

    const scoped = makeBinding(projA.id);
    const listAll = JSON.parse(executeCrossSessionTool(LIST_SESSIONS_TOOL_NAME, {}, scoped).outputText);
    assert.deepEqual(
      listAll.sessions.map((s: { sessionId: string }) => s.sessionId),
      [sessA.id]
    );
    const listForeign = JSON.parse(
      executeCrossSessionTool(LIST_SESSIONS_TOOL_NAME, { projectId: projB.id }, scoped).outputText
    );
    assert.equal(listForeign.sessions.length, 0);

    assert.equal(
      executeCrossSessionTool(SESSION_SEARCH_TOOL_NAME, { query: "topsecret", sessionId: sessB.id }, scoped)
        .isError,
      true
    );
    assert.equal(
      executeCrossSessionTool(SESSION_TRACE_TOOL_NAME, { sessionId: sessB.id }, scoped).isError,
      true
    );
    assert.equal(
      executeCrossSessionTool(
        SESSION_SEND_MESSAGE_TOOL_NAME,
        { sessionId: sessB.id, message: "run command" },
        scoped
      ).isError,
      true
    );

    // R5-P0-01: Unscoped (currentProjectId: undefined) cross-session access fails closed
    const unscoped = makeBinding(undefined);
    assert.equal(executeCrossSessionTool(LIST_SESSIONS_TOOL_NAME, {}, unscoped).isError, true);
    assert.equal(
      executeCrossSessionTool(SESSION_TRACE_TOOL_NAME, { sessionId: sessB.id }, unscoped).isError,
      true
    );
  } finally {
    db.close();
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("BE2-P1-5: clearTurnPermissions preserves lifecycleOwned subagent approvals on parent turn end and clears them on session disposal", async () => {
  const workflow = new SessionWorkflowManager({
    getPlanMode: () => false,
    setPlanMode: () => {},
    isTurnActive: () => false,
    deliverLateAnswer: () => {},
  });
  const pendingPermissions = new Map<
    string,
    { sessionId: string; lifecycleOwned?: boolean; resolve: (optionId: string | null) => void }
  >();
  const parentTurn = new AbortController();
  const rt = {
    activeTurns: new Map([["sess-1", parentTurn]]),
    liveSessionRevision: 1,
    sessionRevisions: new Map([["sess-1", 1]]),
    apiSessionApprovedPermissions: new Map(),
    pendingPermissions,
    pendingElicitations: new Map(),
    sessionWorkflows: workflow,
    cachedPreferences: { notifications: { permissionNeededInBackground: false } },
    mainWindow: null,
    db: { getSession: () => null },
    configStore: {
      getPermissionPolicy: async () => STRICT_PERM_POLICY,
    },
  } as unknown as MainRuntime;

  const subagentAc = new AbortController();
  const parentPermP = requestDirectPermission(rt, "sess-1", {
    kind: "edit",
    title: "Parent write",
    summary: "parent.ts",
    permKey: "edit::parent.ts",
  });
  const subagentPermP = requestDirectPermission(
    rt,
    "sess-1",
    {
      kind: "edit",
      title: "Subagent write",
      summary: "sub.ts",
      permKey: "edit::sub.ts",
    },
    undefined,
    "sess-1",
    { lifecycleSignal: subagentAc.signal }
  );

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(pendingPermissions.size, 2);

  // Parent turn ends -> clears ONLY parent's non-lifecycle prompt, keeps subagent prompt & approval status!
  clearTurnPermissions(rt, "sess-1");
  assert.equal(await parentPermP, false);
  assert.equal(pendingPermissions.size, 1);
  const [remainingId, remainingEntry] = [...pendingPermissions.entries()][0]!;
  assert.equal(remainingEntry.lifecycleOwned, true);
  assert.equal(workflow.getStatus("sess-1").kind, "approval");

  // Approve subagent prompt after parent turn ended
  pendingPermissions.delete(remainingId);
  remainingEntry.resolve("allow_once");
  assert.equal(await subagentPermP, true);
  assert.notEqual(workflow.getStatus("sess-1").kind, "approval");

  // Session delete/archive/quit (includeLifecycleOwned: true) DOES clear lifecycleOwned prompts
  const subagentPerm2P = requestDirectPermission(
    rt,
    "sess-1",
    { kind: "edit", title: "Subagent write 2", summary: "sub2.ts", permKey: "edit::sub2.ts" },
    undefined,
    "sess-1",
    { lifecycleSignal: subagentAc.signal }
  );
  await new Promise((r) => setTimeout(r, 15));
  clearTurnPermissions(rt, "sess-1", { includeLifecycleOwned: true });
  assert.equal(await subagentPerm2P, false);
  assert.equal(pendingPermissions.size, 0);
});

test("BE2-P1-6: GoalDriver folds subagent notices into resumed goal round and purges stale goal-round items on pause/complete/clear", async () => {
  const persisted = new Map<string, Record<string, unknown> | null>();
  const inbox = new TurnInbox();
  let launched = 0;
  let releaseTree!: () => void;
  const treeWait = new Promise<void>((resolve) => {
    releaseTree = resolve;
  });

  const driver = new GoalDriver({
    getPersistedGoal: (sid) => persisted.get(sid) ?? null,
    setPersistedGoal: (sid, goal) => persisted.set(sid, goal),
    sessionExists: () => true,
    getInbox: () => inbox,
    isTurnActive: () => false,
    waitForTreeWork: () => treeWait,
    launchFullTurn: () => {
      launched += 1;
    },
  });

  driver.createGoal("s1", "Complete migration", 5, { initialRoundCount: 1 });
  assert.equal(driver.onTurnSettled("s1", "completed"), true);

  // Two subagents settle while waitForTreeWork is pending
  inbox.followup('<subagent_completed id="sub1">ok1</subagent_completed>', "subagent-completed");
  inbox.followup('<subagent_completed id="sub2">ok2</subagent_completed>', "subagent-completed");
  releaseTree();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(launched, 1);
  const snap = inbox.snapshot();
  assert.equal(snap.nextTurn.length, 1, "Subagent notices must be folded into single goal-round item");
  assert.equal(snap.nextTurn[0]?.source, "goal-round");
  assert.match(snap.nextTurn[0]!.text, /subagent_completed id="sub1"/);
  assert.match(snap.nextTurn[0]!.text, /subagent_completed id="sub2"/);
  assert.match(snap.nextTurn[0]!.text, /<goal_round\b/);

  // Pausing goal purges goal-round, replays folded subagent notices, and rolls back roundCount
  driver.pauseGoal("s1");
  assert.ok(inbox.snapshot().nextTurn.every((i) => i.source === "subagent-completed"));
  assert.equal(driver.getGoal("s1")?.roundCount, 1);
  inbox.clear();

  // Same for terminal complete & clearGoal
  driver.resumeGoal("s1");
  inbox.followup('<goal_round round="3" max_rounds="5" revision="3">x</goal_round>', "goal-round");
  const curRev = driver.getGoal("s1")!.revision;
  driver.updateGoal("s1", { status: "complete", expectedRevision: curRev });
  assert.equal(inbox.snapshot().nextTurn.length, 0);

  inbox.followup('<goal_round round="4" max_rounds="5" revision="4">y</goal_round>', "goal-round");
  driver.clearGoal("s1");
  assert.equal(inbox.snapshot().nextTurn.length, 0);
});

test("BE2-P1-7: TurnInbox.returnClaims removes returned IDs from pendingClaims and ApiModelLoop settles claims on emitted error/cancel", async () => {
  const inbox = new TurnInbox();
  inbox.steer("S1", "user");
  const claimed = inbox.claimStep();
  assert.equal(claimed.length, 1);
  inbox.returnClaims(claimed, "nextTurn");
  assert.equal(inbox.snapshot().nextTurn.length, 1);
  // Subsequent no-arg returnClaims must NOT resurrect S1 from pendingClaims!
  assert.deepEqual(inbox.returnClaims(), []);
  assert.equal(inbox.claimTurn()?.text, "S1");
  inbox.settleClaims();

  // Emitted error inside runApiTurn settles claimed steer so a later pre-emit rollback cannot resurrect it
  const profile = TEST_API_PROFILE;
  const loopInbox = new TurnInbox();
  loopInbox.steer("OLD_STEER_S1", "user");

  // Turn 1: emits 1 SSE token then stream fails mid-response
  const enc = new TextEncoder();
  let sentChunk = false;
  let receivedDelta = "";
  const failingStreamFetch: typeof fetch = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          if (!sentChunk) {
            sentChunk = true;
            controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"partial "}}]}\n\n'));
          } else {
            controller.error(new Error("mid-stream disconnect"));
          }
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );

  await assert.rejects(
    () =>
      runApiTurn({
        profile,
        modelId: "gpt-5",
        thoughtLevel: null,
        systemPrompt: "sys",
        messages: [{ role: "user", content: "turn 1" }],
        inbox: loopInbox,
        fetchImpl: failingStreamFetch,
        callbacks: {
          onTextDelta: (chunk) => {
            receivedDelta += chunk;
          },
        },
      }),
    /mid-stream disconnect/
  );
  assert.equal(receivedDelta, "partial ");

  // Turn 2: fails BEFORE emitting any token -> rollbackUnsettledInbox must NOT resurrect OLD_STEER_S1!
  loopInbox.steer("NEW_STEER_S2", "user");
  const preEmitFailFetch: typeof fetch = async () => {
    throw new Error("network down before emit");
  };
  await assert.rejects(
    () =>
      runApiTurn({
        profile,
        modelId: "gpt-5",
        thoughtLevel: null,
        systemPrompt: "sys",
        messages: [{ role: "user", content: "turn 2" }],
        inbox: loopInbox,
        fetchImpl: preEmitFailFetch,
      }),
    /network down/
  );
  const restoredTexts = loopInbox.snapshot().nextStep.map((i) => i.text);
  assert.deepEqual(restoredTexts, ["NEW_STEER_S2"]);
});

test("BE2-P1-8 & BE2-P1-9 & BE2-P2-12: Sidechat/Subagent TOCTOU & teardown, ACP providerId/modelId separation, and ownership validation", async () => {
  const sessionA: SessionRecord = {
    id: "sess-A",
    projectId: "proj-1",
    providerId: "api:p1",
    modelId: "gpt-5",
    thoughtLevel: null,
    modeId: null,
    acpSessionId: null,
    groupId: null,
    pinned: false,
    archived: false,
    sortOrder: 0,
    title: "A",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const sessionB: SessionRecord = { ...sessionA, id: "sess-B", title: "B" };

  // 1) Sidechat TOCTOU: concurrent send blocked during async resolveRunner, close cancels cleanly, disposeAll awaits teardown
  let releaseProfiles!: () => void;
  const profilesGate = new Promise<void>((resolve) => {
    releaseProfiles = resolve;
  });
  let runnerCalls = 0;
  let releaseRun!: () => void;
  const sidechat = new SidechatService({
    getSession: (sid) => (sid === "sess-A" ? sessionA : null),
    getProjectPath: () => process.cwd(),
    listMessages: () => [],
    listApiProfiles: async () => {
      await profilesGate;
      return [TEST_API_PROFILE];
    },
    runDirectPrompt: async ({ signal }) => {
      runnerCalls += 1;
      await new Promise<void>((resolve) => {
        releaseRun = resolve;
        signal.addEventListener("abort", () => setTimeout(resolve, 20), { once: true });
      });
      return { stopReason: "end_turn" };
    },
  });

  const created = await sidechat.createSidechat({ parentSessionId: "sess-A" });
  assert.equal(created.ok, true);
  const tid = created.thread!.id;

  const firstSend = sidechat.sendMessage(tid, "first");
  const concurrentSend = await sidechat.sendMessage(tid, "second");
  assert.equal(concurrentSend.ok, false);
  assert.match(concurrentSend.error ?? "", /already generating/i);

  // Close thread while resolveRunner is still pending -> runner must NEVER launch
  sidechat.closeSidechat(tid);
  releaseProfiles();
  const firstRes = await firstSend;
  assert.equal(firstRes.ok, false);
  assert.equal(runnerCalls, 0);

  // disposeAll waits for active execution teardown
  const created2 = await sidechat.createSidechat({ parentSessionId: "sess-A" });
  const runningSend = sidechat.sendMessage(created2.thread!.id, "run");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(runnerCalls, 1);
  let settledBeforeDispose = false;
  void runningSend.then(() => {
    settledBeforeDispose = true;
  });
  await sidechat.disposeAll();
  assert.equal(settledBeforeDispose, true);
  releaseRun?.();

  // 2) Subagent ACP providerId vs modelId separation + TOCTOU on disposeSession + ownership checks
  const acpCalls: Array<{ providerId?: ProviderId; modelId?: string }> = [];
  let releaseSubProfiles!: () => void;
  const subProfilesGate = new Promise<void>((resolve) => {
    releaseSubProfiles = resolve;
  });
  let subDone = false;
  const subagents = new SubagentService({
    getSession: (sid) => (sid === "sess-A" ? sessionA : sid === "sess-B" ? sessionB : null),
    getProject: () => ({ id: "proj-1", name: "P", path: process.cwd() }),
    listMessages: () => [],
    listApiProfiles: async () => {
      await subProfilesGate;
      return [TEST_API_PROFILE];
    },
    runAcpSubagent: async (params) => {
      acpCalls.push({ providerId: params.providerId, modelId: params.modelId });
      await new Promise<void>((resolve) => {
        if (params.signal.aborted) return resolve();
        params.signal.addEventListener(
          "abort",
          () =>
            setTimeout(() => {
              subDone = true;
              resolve();
            }, 20),
          { once: true }
        );
      });
      return { text: "ok", stopReason: "cancelled", modelId: params.modelId };
    },
  });

  // Case A: explicit providerId + modelId
  const acp1 = await executeSubagentTool(
    SUBAGENT_SPAWN_TOOL_NAME,
    { prompt: "task 1", providerKind: "acp", providerId: "codex", modelId: "gpt-5" },
    { sessionId: "sess-A", depth: 0, service: subagents }
  );
  assert.equal(acp1.isError, undefined);
  const acp1Id = JSON.parse(acp1.outputText).id as string;

  // Case B: modelId only ("gpt-5") must NOT overwrite providerId with "gpt-5"
  const acp2 = await executeSubagentTool(
    SUBAGENT_SPAWN_TOOL_NAME,
    { prompt: "task 2", providerKind: "acp", modelId: "gpt-5" },
    { sessionId: "sess-A", depth: 0, service: subagents }
  );
  assert.equal(acp2.isError, undefined);

  // Case C: legacy shorthand modelId="codex" selects providerId="codex" without passing "codex" as modelId
  const acp3 = await executeSubagentTool(
    SUBAGENT_SPAWN_TOOL_NAME,
    { prompt: "task 3", providerKind: "acp", modelId: "codex" },
    { sessionId: "sess-A", depth: 0, service: subagents }
  );
  assert.equal(acp3.isError, undefined);

  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(acpCalls, [
    { providerId: "codex", modelId: "gpt-5" },
    { providerId: undefined, modelId: "gpt-5" },
    { providerId: "codex", modelId: undefined },
  ]);

  // BE2-P2-12: Ownership validation on send_agent_message & interrupt_agent
  const foreignSend = await executeSubagentTool(
    SUBAGENT_SEND_MESSAGE_TOOL_NAME,
    { agentId: acp1Id, message: "hijack" },
    { sessionId: "sess-B", depth: 0, service: subagents }
  );
  assert.equal(foreignSend.isError, true);
  const foreignInterrupt = await executeSubagentTool(
    SUBAGENT_INTERRUPT_TOOL_NAME,
    { agentId: acp1Id },
    { sessionId: "sess-B", depth: 0, service: subagents }
  );
  assert.equal(foreignInterrupt.isError, true);

  // TOCTOU: disposeSession during pending direct launch rejects without registering orphan
  const pendingLaunch = subagents.launchSubagent({ parentSessionId: "sess-B", prompt: "direct task" });
  subagents.disposeSession("sess-B");
  releaseSubProfiles();
  const launchRes = await pendingLaunch;
  assert.equal(launchRes.ok, false);
  assert.equal(subagents.listSubagents("sess-B").length, 0);

  // disposeAll awaits ACP runner cleanup
  await subagents.disposeAll();
  assert.equal(subDone, true);
});

test("BE2-P1-10: scheduleQueuedFollowupTurn avoids <system_reminder> wrappers and drains queue after /plan slash command", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-be2-p1-10-")));
  const db = new VeloomDatabase(join(root, "test.sqlite"));
  try {
    const proj = db.upsertProject("ProjSlash", root);
    const sess = db.createSession(proj.id, "api:p1", "Slash Session");
    const inbox = new TurnInbox();
    inbox.inject('<job_completed id="j1">done</job_completed>', "job-completed");

    const standalone = formatTurnInboxItemsForStandaloneTurn(inbox.snapshot().nextStep);
    assert.equal(standalone.includes("<system_reminder>"), false);
    assert.equal(standalone, '<job_completed id="j1">done</job_completed>');

    const delivered: string[] = [];
    const planChanges: boolean[] = [];
    const rt = {
      db,
      isQuitting: false,
      activeTurns: new Map(),
      turnInboxes: new Map([[sess.id, inbox]]),
      liveSessions: new Map(),
      sessionWorkflows: new SessionWorkflowManager({
        getPlanMode: (sid) => db.getSessionPlanMode(sid),
        setPlanMode: (sid, enabled) => {
          planChanges.push(enabled);
          db.setSessionPlanMode(sid, enabled);
        },
        isTurnActive: () => false,
        deliverLateAnswer: () => {},
      }),
      mainWindow: null,
    } as unknown as MainRuntime;

    assert.equal(
      scheduleQueuedFollowupTurn(rt, sess.id, async (txt) => {
        delivered.push(txt);
        return { ok: true };
      }),
      true
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(delivered, ['<job_completed id="j1">done</job_completed>']);

    inbox.followup("/plan off", "user");
    const res = await executeChatTurn(rt, sess.id, "/plan");
    assert.equal(res.ok, true);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(planChanges, [true, false]);
    assert.equal(db.getSessionPlanMode(sess.id), false);
    assert.equal(inbox.snapshot().nextTurn.length, 0);
  } finally {
    db.close();
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("BE2-P2-11, BE2-P2-13, BE2-P2-14: JobRegistry awaits spill close & sweeps stale logs; desktop runner/office hygiene verified", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-be2-p2-")));
  const spillDir = join(root, "job-spills");
  try {
    mkdirSync(spillDir, { recursive: true });
    const staleLog = join(spillDir, "job_stale123456.log");
    writeFileSync(staleLog, "leftover crash spill", "utf8");

    const registry = new JobRegistry({ spillDir, liveRingCapBytes: 256, settledTailCapBytes: 128 });
    const swept = await registry.sweepStaleSpillFiles();
    assert.equal(swept, 1);
    assert.equal(existsSync(staleLog), false);

    // Trigger a live spill and verify disposeAll waits for stream close & trashes spill file cleanly
    let spillPath = "";
    const job = registry.registerTaskJob({
      sessionId: "sess-job",
      label: "noisy",
      run: async ({ appendOutput }) => {
        appendOutput("x".repeat(600), "stdout");
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    const snap = registry.getJob(job.id);
    assert.equal(snap?.spilled, true);
    spillPath = snap?.spillPath ?? "";
    assert.equal(Boolean(spillPath && existsSync(spillPath)), true);

    await registry.disposeAll();
    assert.equal(
      existsSync(spillPath),
      false,
      "disposeAll must await spill stream close and trash spill file"
    );

    // Verify BE2-P2-11 & BE2-P2-13 source invariants
    const subRunnerSrc = readFileSync("apps/desktop/src/SubagentDesktopRunner.ts", "utf8");
    assert.equal(subRunnerSrc.includes("autoApproveProjectReads !== false"), false);
    const officeSrc = readFileSync("apps/desktop/src/OfficeDocumentTools.ts", "utf8");
    assert.match(officeSrc, /randomUUID\(\)\.slice\(0, 8\)/);
    assert.match(officeSrc, /moveToSystemTrash\(stagePath\)/);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});
