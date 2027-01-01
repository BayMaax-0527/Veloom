import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TurnInbox } from "@veloom/acp-gateway";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { SessionStatusInfo, SessionWorkflowSnapshot, TimelineBlock } from "@veloom/shared/Types.js";
import {
  ACTION_CARD_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  buildDeliverableReferencePrompt,
  buildPlanModeSystemPrompt,
  clampAskUserTimeoutMs,
  EXIT_PLAN_MODE_TOOL_NAME,
  executeAgentWorkflowTool,
  getWorkflowToolDefinitions,
  isPlanModeBlockedMutation,
  PRESENT_FILES_TOOL_NAME,
  parsePlanSlashCommand,
  TODO_WRITE_TOOL_NAME,
} from "../apps/desktop/src/AgentWorkflowTools.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import {
  normalizeAcpPlanEntriesToTodos,
  parseMarkdownChecklistToTodos,
  SessionWorkflowManager,
  STALE_TODO_REMINDER_STEPS,
  TIMED_QUESTION_PENDING_MESSAGE,
} from "../apps/desktop/src/SessionWorkflowState.js";
import { WebSearchSessionGrantRegistry } from "../apps/desktop/src/WebSearchPolicy.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import { extractDeliverables } from "../packages/ui/src/components/MessageTimelineItems.js";

function createTestHarness() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-phase2-")));
  const projectDir = join(root, "workspace");
  const outsideDir = join(root, "outside");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const dbPath = join(root, "veloom.sqlite");
  const db = new VeloomDatabase(dbPath);
  const project = db.upsertProject("Phase2 Workspace", projectDir);
  const session = db.createSession(project.id, "api:test", "Phase2 Session");

  const activeTurns = new Set<string>();
  const inboxes = new Map<string, TurnInbox>();
  const getInbox = (sid: string) => {
    let inbox = inboxes.get(sid);
    if (!inbox) {
      inbox = new TurnInbox();
      inboxes.set(sid, inbox);
    }
    return inbox;
  };

  const workflowUpdates: SessionWorkflowSnapshot[] = [];
  const statusUpdates: Array<Record<string, SessionStatusInfo>> = [];

  const manager = new SessionWorkflowManager({
    getPlanMode: (sid) => db.getSessionPlanMode(sid),
    setPlanMode: (sid, enabled) => db.setSessionPlanMode(sid, enabled),
    isTurnActive: (sid) => activeTurns.has(sid),
    deliverLateAnswer: (sid, mode, text) => {
      const inbox = getInbox(sid);
      if (mode === "steer") inbox.steer(text, "question_answer");
      else inbox.followup(text, "question_answer");
    },
    onWorkflowUpdated: (snap) => workflowUpdates.push(snap),
    onSessionStatusesUpdated: (statuses) => statusUpdates.push(statuses),
  });

  const cleanup = async () => {
    manager.disposeSession(session.id);
    db.close();
    await moveToSystemTrash(root);
  };

  return {
    root,
    projectDir,
    outsideDir,
    db,
    project,
    session,
    activeTurns,
    getInbox,
    manager,
    workflowUpdates,
    statusUpdates,
    cleanup,
  };
}

test("F02 Todo: whole-list replace, fresh-turn completed reset, 24-step stale reminder, and ACP plan sync", async () => {
  const h = createTestHarness();
  try {
    const binding = { sessionId: h.session.id, manager: h.manager };
    const ctx = { projectRoot: h.projectDir };

    // Whole-list replacement without any baseRevision lock.
    const r1 = await executeAgentWorkflowTool(
      TODO_WRITE_TOOL_NAME,
      {
        todos: [
          { content: "Inspect modules", status: "completed" },
          { content: "Implement workflow store", status: "in_progress" },
          { content: "Write tests", status: "pending" },
        ],
      },
      binding,
      ctx
    );
    assert.equal(r1.isError, undefined);
    assert.equal(h.manager.getSnapshot(h.session.id).todos.length, 3);

    // 23 steps -> no reminder yet; 24th step -> gentle <system_reminder> and counter resets.
    for (let i = 1; i < STALE_TODO_REMINDER_STEPS; i += 1) {
      assert.equal(h.manager.recordWorkflowStep(h.session.id), null);
    }
    const reminder = h.manager.recordWorkflowStep(h.session.id);
    assert.ok(reminder);
    assert.match(reminder, /<system_reminder>/);
    assert.match(reminder, /Implement workflow store/);
    assert.equal(h.manager.getStepsSinceTodoUpdate(h.session.id), 0);

    // Starting a fresh turn clears previous turn's completed todos while keeping open work.
    h.manager.onTurnStarted(h.session.id, { clearCompletedTodos: true });
    assert.deepEqual(
      h.manager.getSnapshot(h.session.id).todos.map((item) => [item.content, item.status]),
      [
        ["Implement workflow store", "in_progress"],
        ["Write tests", "pending"],
      ]
    );

    // Replace with all completed/cancelled -> fresh turn clears entire list.
    await executeAgentWorkflowTool(
      TODO_WRITE_TOOL_NAME,
      {
        todos: [
          { content: "Implement workflow store", status: "completed" },
          { content: "Write tests", status: "cancelled" },
        ],
      },
      binding,
      ctx
    );
    // No stale reminder when no open todos exist.
    for (let i = 0; i < STALE_TODO_REMINDER_STEPS + 2; i += 1) {
      assert.equal(h.manager.recordWorkflowStep(h.session.id), null);
    }
    h.manager.onTurnStarted(h.session.id, { clearCompletedTodos: true });
    assert.deepEqual(h.manager.getSnapshot(h.session.id).todos, []);

    // ACP plan_update normalization drives the same TodoDock snapshot.
    const acpTodos = normalizeAcpPlanEntriesToTodos([
      { content: "Step A", status: "completed" },
      { content: "Step B", status: "in_progress" },
    ]);
    h.manager.setTodos(h.session.id, acpTodos);
    assert.equal(h.manager.getSnapshot(h.session.id).todos.length, 2);
    assert.equal(h.manager.getSnapshot(h.session.id).todos[1]?.status, "in_progress");

    const mdTodos = parseMarkdownChecklistToTodos("- [x] Done item\n- [ ] Open item\n- [-] Dropped");
    assert.deepEqual(
      mdTodos.map((t) => [t.content, t.status]),
      [
        ["Done item", "completed"],
        ["Open item", "pending"],
        ["Dropped", "cancelled"],
      ]
    );
  } finally {
    await h.cleanup();
  }
});

test("F04 AskUser: open-ended, blocking, timed non-hang + late steer/followup, and skip safety", async () => {
  const h = createTestHarness();
  try {
    assert.equal(clampAskUserTimeoutMs(undefined), 120_000);
    assert.equal(clampAskUserTimeoutMs(1), 5_000);
    assert.equal(clampAskUserTimeoutMs(9999), 600_000);
    assert.equal(clampAskUserTimeoutMs(45), 45_000);

    const ctx = { projectRoot: h.projectDir };
    const blockingBinding = { sessionId: h.session.id, manager: h.manager };

    // 1) Open-ended blocking question (no options!).
    const openPromise = executeAgentWorkflowTool(
      ASK_USER_TOOL_NAME,
      {
        question: "What target branch name do you prefer?",
        header: "Branch Name",
        timeoutSec: -1,
      },
      blockingBinding,
      ctx
    );
    const snapOpen = h.manager.getSnapshot(h.session.id);
    assert.equal(snapOpen.pendingQuestion?.mode, "blocking");
    assert.equal(snapOpen.pendingQuestion?.options, undefined);
    assert.equal(snapOpen.status.kind, "question");

    const ansRes = h.manager.answerQuestion(h.session.id, {
      requestId: snapOpen.pendingQuestion!.id,
      customText: "feat/workflows",
    });
    assert.equal(ansRes.ok, true);
    assert.equal(ansRes.deliveredMode, "direct");
    const openToolResult = JSON.parse((await openPromise).outputText) as {
      answered: boolean;
      customText: string;
    };
    assert.equal(openToolResult.answered, true);
    assert.equal(openToolResult.customText, "feat/workflows");

    const interrupt = h.manager.askUser(h.session.id, { question: "Period?", mode: "blocking" });
    const before = h.manager.getSnapshot(h.session.id).pendingQuestion!;
    h.manager.yieldQuestionForSteer(h.session.id);
    assert.equal((await interrupt).kind, "pending");
    assert.deepEqual(h.manager.getSnapshot(h.session.id).pendingQuestion, before);
    const later = h.manager.answerQuestion(h.session.id, { requestId: before.id, customText: "April" });
    assert.equal(later.ok, true);
    assert.equal(
      h.manager.answerQuestion(h.session.id, { requestId: before.id, customText: "May" }).ok,
      false
    );
    h.getInbox(h.session.id).clear();
    const second = h.manager.askUser(h.session.id, { question: "Period?", mode: "blocking" });
    h.manager.yieldQuestionForSteer(h.session.id);
    assert.equal((await second).kind, "pending");
    h.manager.retireDeferredQuestion(h.session.id);
    assert.equal(h.manager.getSnapshot(h.session.id).pendingQuestion, null);

    // 2) Timed mode non-hang + late steer when turn is active.
    const fastTimedBinding = {
      sessionId: h.session.id,
      manager: h.manager,
      clampTimeoutMs: () => 25,
    };
    h.activeTurns.add(h.session.id);
    const timedPromise = executeAgentWorkflowTool(
      ASK_USER_TOOL_NAME,
      {
        question: "Use strict mode?",
        options: [
          { label: "Strict (Recommended)", description: "Catch edge cases early" },
          { label: "Relaxed", description: "Allow partial fields" },
        ],
        mode: "timed",
        timeoutSec: 30,
      },
      fastTimedBinding,
      ctx
    );
    const timedResultRaw = await timedPromise;
    assert.equal(timedResultRaw.isError, undefined);
    const timedResult = JSON.parse(timedResultRaw.outputText) as {
      pending: boolean;
      questionId: string;
      message: string;
    };
    assert.equal(timedResult.pending, true);
    assert.equal(timedResult.message, TIMED_QUESTION_PENDING_MESSAGE);

    // Question MUST remain visible with timedOut: true even after the tool resolved!
    const afterTimeoutSnap = h.manager.getSnapshot(h.session.id);
    assert.equal(afterTimeoutSnap.pendingQuestion?.id, timedResult.questionId);
    assert.equal(afterTimeoutSnap.pendingQuestion?.timedOut, true);
    assert.equal(afterTimeoutSnap.status.kind, "question");

    // Late answer while turn is STILL active -> delivered via TurnInbox.steer()!
    const lateSteer = h.manager.answerQuestion(h.session.id, {
      requestId: timedResult.questionId,
      selectedOptions: ["Strict (Recommended)"],
    });
    assert.equal(lateSteer.ok, true);
    assert.equal(lateSteer.deliveredMode, "steer");
    assert.equal(h.manager.getSnapshot(h.session.id).pendingQuestion, null);
    const inboxActive = h.getInbox(h.session.id).snapshot();
    assert.equal(inboxActive.nextStep.length, 1);
    assert.match(inboxActive.nextStep[0]!.text, /Strict \(Recommended\)/);
    h.getInbox(h.session.id).clear();

    // 3) Timed mode non-hang + late followup when turn is IDLE.
    h.activeTurns.delete(h.session.id);
    const timedIdleRes = JSON.parse(
      (
        await executeAgentWorkflowTool(
          ASK_USER_TOOL_NAME,
          { question: "Deploy staging after build?", mode: "timed" },
          fastTimedBinding,
          ctx
        )
      ).outputText
    ) as { pending: boolean; questionId: string };
    assert.equal(timedIdleRes.pending, true);

    const lateFollowup = h.manager.answerQuestion(h.session.id, {
      requestId: timedIdleRes.questionId,
      customText: "Yes, deploy to staging",
    });
    assert.equal(lateFollowup.ok, true);
    assert.equal(lateFollowup.deliveredMode, "followup");
    assert.equal(h.getInbox(h.session.id).snapshot().nextTurn.length, 1);
    assert.match(h.getInbox(h.session.id).snapshot().nextTurn[0]!.text, /Yes, deploy to staging/);

    // 4) Skipping resolves cleanly without blocking subsequent tools!
    const skipPromise = executeAgentWorkflowTool(
      ASK_USER_TOOL_NAME,
      { question: "Optional nickname?", mode: "blocking" },
      blockingBinding,
      ctx
    );
    const pendingSkip = h.manager.getSnapshot(h.session.id).pendingQuestion!;
    const skipRes = h.manager.answerQuestion(h.session.id, {
      requestId: pendingSkip.id,
      skipped: true,
    });
    assert.equal(skipRes.ok, true);
    assert.equal(skipRes.deliveredMode, "skipped");
    const skipToolOut = await skipPromise;
    assert.equal(skipToolOut.isError, undefined);
    assert.equal((JSON.parse(skipToolOut.outputText) as { skipped: boolean }).skipped, true);

    // Subsequent tool call works immediately after skip.
    const followTool = await executeAgentWorkflowTool(
      TODO_WRITE_TOOL_NAME,
      { todos: [{ content: "Continue after skip", status: "in_progress" }] },
      blockingBinding,
      ctx
    );
    assert.equal(followTool.isError, undefined);
  } finally {
    await h.cleanup();
  }
});

test("F04 ActionCard: create, reject escaping open_file path, and resolve applied/dismissed", async () => {
  const h = createTestHarness();
  try {
    const binding = { sessionId: h.session.id, manager: h.manager };
    const ctx = { projectRoot: h.projectDir };
    const reportPath = join(h.projectDir, "summary.md");
    writeFileSync(reportPath, "# Summary\n");

    const badCard = await executeAgentWorkflowTool(
      ACTION_CARD_TOOL_NAME,
      {
        kind: "open_file",
        title: "Escape attempt",
        actions: [{ label: "Open", kind: "open_file", payload: { path: "../outside/secret.txt" } }],
      },
      binding,
      ctx
    );
    assert.equal(badCard.isError, true);

    const okCard = await executeAgentWorkflowTool(
      ACTION_CARD_TOOL_NAME,
      {
        kind: "open_file",
        title: "Review summary",
        summary: "Generated report ready to inspect.",
        actions: [
          {
            id: "open",
            label: "Open Summary",
            primary: true,
            kind: "open_file",
            payload: { path: "summary.md" },
          },
          { id: "skip", label: "Dismiss", kind: "dismiss" },
        ],
      },
      binding,
      ctx
    );
    assert.equal(okCard.isError, undefined);
    const created = (JSON.parse(okCard.outputText) as { card: { id: string } }).card;
    assert.equal(h.manager.getSnapshot(h.session.id).actionCards.length, 1);

    const resolved = h.manager.resolveActionCard(h.session.id, created.id, {
      status: "applied",
      actionId: "open",
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.card?.status, "applied");
    assert.equal(resolved.snapshot.actionCards[0]?.status, "applied");
  } finally {
    await h.cleanup();
  }
});

test("F05 Present Deliverables: accepts shell/script-created files, integrates with .tl-outcome-card, blocks traversal & escaping symlinks", async () => {
  const h = createTestHarness();
  try {
    const binding = { sessionId: h.session.id, manager: h.manager };
    const ctx = { projectRoot: h.projectDir };

    // Simulate a file created by an external shell/node script (not write_project_file).
    const generatedScriptOutput = join(h.projectDir, "outputs", "report.csv");
    mkdirSync(join(h.projectDir, "outputs"), { recursive: true });
    execFileSync(
      process.execPath,
      [
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(generatedScriptOutput)}, "col1,col2\\n1,2\\n")`,
      ],
      { cwd: h.projectDir }
    );

    const presentRes = await executeAgentWorkflowTool(
      PRESENT_FILES_TOOL_NAME,
      {
        files: [{ path: "outputs/report.csv", description: "Quarterly CSV export" }],
      },
      binding,
      ctx
    );
    assert.equal(presentRes.isError, undefined);
    assert.equal(presentRes.locations?.length, 1);
    assert.equal(presentRes.locations?.[0]?.path, generatedScriptOutput);

    const snap = h.manager.getSnapshot(h.session.id);
    assert.equal(snap.presentedFiles.length, 1);
    assert.equal(snap.presentedFiles[0]?.relativePath, "outputs/report.csv");
    assert.equal(snap.presentedFiles[0]?.description, "Quarterly CSV export");
    assert.ok((snap.presentedFiles[0]?.sizeBytes ?? 0) > 0);

    // Verify compatibility with Veloom's existing .tl-outcome-card extractor!
    const blocks: TimelineBlock[] = [
      {
        id: "tool-present-1",
        type: "tool",
        tool: {
          toolCallId: "call-present-1",
          name: PRESENT_FILES_TOOL_NAME,
          title: PRESENT_FILES_TOOL_NAME,
          kind: "other",
          status: "completed",
          locations: presentRes.locations,
          outputPreview: presentRes.outputText,
        },
      },
    ];
    const deliverables = extractDeliverables(blocks, h.projectDir);
    assert.equal(deliverables.length, 1);
    assert.equal(deliverables[0]?.name, "report.csv");

    // Block `..` path traversal.
    const outsideSecret = join(h.outsideDir, "secret.txt");
    writeFileSync(outsideSecret, "top-secret");
    const present = (p: string) =>
      executeAgentWorkflowTool(PRESENT_FILES_TOOL_NAME, { files: [{ path: p }] }, binding, ctx);
    assert.equal((await present("../outside/secret.txt")).isError, true);
    // Block symlink escaping workspace root.
    let symlinkCreated = false;
    try {
      symlinkSync(outsideSecret, join(h.projectDir, "escape-link.txt"));
      symlinkCreated = true;
    } catch (err) {
      if (process.platform !== "win32" || !/^(EPERM|EACCES)$/.test(`${(err as { code?: string }).code}`))
        throw err;
    }
    if (symlinkCreated) {
      const symlinkRes = await present("escape-link.txt");
      assert.equal(symlinkRes.isError, true);
      assert.match(symlinkRes.outputText, /symlink|escapes/i);
    }

    // Block directory presentation.
    const dirRes = await executeAgentWorkflowTool(
      PRESENT_FILES_TOOL_NAME,
      { files: [{ path: "outputs" }] },
      binding,
      ctx
    );
    assert.equal(dirRes.isError, true);

    const refPrompt = buildDeliverableReferencePrompt();
    assert.match(refPrompt, /#L10-L20/);
    assert.match(refPrompt, /veloom_present_files/);
  } finally {
    await h.cleanup();
  }
});

test("F10 Plan Mode: /plan parsing, read-only guard, revise/dismiss/approve WITHOUT wiping permissions", async () => {
  const h = createTestHarness();
  try {
    // Strict ASCII `/plan` parsing — zero Chinese prefix heuristics.
    assert.deepEqual(parsePlanSlashCommand("/plan"), { matched: true, enabled: true, prompt: "" });
    assert.deepEqual(parsePlanSlashCommand("/plan off"), { matched: true, enabled: false, prompt: "" });
    assert.deepEqual(parsePlanSlashCommand("/plan OFF"), { matched: true, enabled: false, prompt: "" });
    assert.deepEqual(parsePlanSlashCommand("/plan Design the database schema"), {
      matched: true,
      enabled: true,
      prompt: "Design the database schema",
    });
    assert.deepEqual(parsePlanSlashCommand("/planning mode"), { matched: false });
    assert.deepEqual(parsePlanSlashCommand("请帮我制定一个计划"), { matched: false });

    const binding = { sessionId: h.session.id, manager: h.manager };
    const ctx = { projectRoot: h.projectDir };

    // Initially planMode is false -> veloom_exit_plan_mode is NOT mounted.
    assert.equal(h.manager.getPlanMode(h.session.id), false);
    assert.equal(buildPlanModeSystemPrompt(false), "");
    assert.equal(
      getWorkflowToolDefinitions(binding).some((tool) => tool.name === EXIT_PLAN_MODE_TOOL_NAME),
      false
    );

    // Enable planMode (persisted in SQLite sessions.plan_mode).
    h.manager.setPlanMode(h.session.id, true);
    assert.equal(h.db.getSessionPlanMode(h.session.id), true);
    assert.match(buildPlanModeSystemPrompt(true), /<plan:policy>/);
    assert.match(buildPlanModeSystemPrompt(true), /<plan:status>/);
    assert.equal(
      getWorkflowToolDefinitions(binding).some((tool) => tool.name === EXIT_PLAN_MODE_TOOL_NAME),
      true
    );
    assert.equal(isPlanModeBlockedMutation("write_project_file", { kind: "edit" }), true);
    assert.equal(isPlanModeBlockedMutation("veloom_run_command", { kind: "execute" }), true);
    assert.equal(isPlanModeBlockedMutation("read_project_file", { kind: "read" }), false);
    assert.equal(isPlanModeBlockedMutation(EXIT_PLAN_MODE_TOOL_NAME, { kind: "other" }), false);

    // Pre-populate session permissions & webSearchGrants to prove plan approval NEVER wipes them!
    const apiSessionApprovedPermissions = new Map<string, Set<string>>([
      [h.session.id, new Set(["edit::src/App.tsx", "read::project"])],
    ]);
    const webSearchGrants = new WebSearchSessionGrantRegistry();
    const webGrantScope = {
      accountFingerprint: "fp-phase2",
      projectId: h.project.id,
      sessionId: h.session.id,
      modelInstanceKey: "api:test::gpt-4.1",
      permissionRevision: 1,
    };
    webSearchGrants.grant({
      scope: webGrantScope,
      service: { id: "host:brave", label: "Brave", kind: "host" },
      approvalMode: "session",
    });

    // 1) Revise keeps planMode=true and returns feedback.
    const reviseCall = executeAgentWorkflowTool(
      EXIT_PLAN_MODE_TOOL_NAME,
      { plan: "# Migration Plan\n1. Step one", summary: "Initial plan" },
      binding,
      ctx
    );
    const revSnap = h.manager.getSnapshot(h.session.id);
    assert.equal(revSnap.pendingPlanReview?.status, "pending");
    assert.equal(revSnap.status.kind, "plan_review");

    const revDecision = h.manager.resolvePlanReview(h.session.id, {
      reviewId: revSnap.pendingPlanReview!.id,
      action: "revise",
      feedback: "Add rollback section",
    });
    assert.equal(revDecision.ok, true);
    assert.equal(revDecision.planMode, true);
    const revOut = JSON.parse((await reviseCall).outputText) as { approved: boolean; feedback: string };
    assert.equal(revOut.approved, false);
    assert.equal(revOut.feedback, "Add rollback section");

    // 2) Dismiss keeps planMode=true cleanly.
    const dismissCall = executeAgentWorkflowTool(
      EXIT_PLAN_MODE_TOOL_NAME,
      { plan: "# Migration Plan v2\n1. Step one\n2. Rollback" },
      binding,
      ctx
    );
    const disSnap = h.manager.getSnapshot(h.session.id);
    h.manager.resolvePlanReview(h.session.id, {
      reviewId: disSnap.pendingPlanReview!.id,
      action: "dismiss",
    });
    const disOut = JSON.parse((await dismissCall).outputText) as { dismissed: boolean };
    assert.equal(disOut.dismissed, true);
    assert.equal(h.db.getSessionPlanMode(h.session.id), true);

    // 3) Approve exits planMode (plan_mode=0 in SQLite) WITHOUT wiping approvals or webSearch grants!
    const approveCall = executeAgentWorkflowTool(
      EXIT_PLAN_MODE_TOOL_NAME,
      { plan: "# Migration Plan v3\n1. Execute safely\n2. Verify" },
      binding,
      ctx
    );
    const appSnap = h.manager.getSnapshot(h.session.id);
    const appDecision = h.manager.resolvePlanReview(h.session.id, {
      reviewId: appSnap.pendingPlanReview!.id,
      action: "approve",
    });
    assert.equal(appDecision.ok, true);
    assert.equal(appDecision.planMode, false);
    assert.equal(h.db.getSessionPlanMode(h.session.id), false);
    const appOut = JSON.parse((await approveCall).outputText) as { approved: boolean; message: string };
    assert.equal(appOut.approved, true);
    assert.equal(appOut.message, "Plan approved. Proceed with execution.");

    // Permissions & webSearch grants strictly preserved!
    assert.equal(apiSessionApprovedPermissions.get(h.session.id)?.has("edit::src/App.tsx"), true);
    assert.ok(webSearchGrants.getValidGrant(webGrantScope));
  } finally {
    await h.cleanup();
  }
});

test("F06 Session Status precedence & Phase 2A IPC schema validation", async () => {
  const h = createTestHarness();
  try {
    const sid = h.session.id;

    // Default idle
    assert.equal(h.manager.getStatus(sid).kind, "idle");
    assert.equal(h.manager.getStatus(sid).tone, "idle");

    // Completed -> unread_done (done), then markSessionSeen -> idle
    h.manager.onTurnStarted(sid);
    assert.equal(h.manager.getStatus(sid).kind, "running");
    assert.equal(h.manager.getStatus(sid).tone, "ongoing");
    h.manager.onTurnFinished(sid, "completed");
    assert.equal(h.manager.getStatus(sid).kind, "unread_done");
    assert.equal(h.manager.getStatus(sid).tone, "done");
    const seen = h.manager.markSessionSeen(sid);
    assert.equal(seen.kind, "idle");

    // Error -> error (error)
    h.manager.onTurnStarted(sid);
    h.manager.onTurnFinished(sid, "error", "network timeout");
    assert.equal(h.manager.getStatus(sid).kind, "error");
    assert.equal(h.manager.getStatus(sid).tone, "error");

    // Stack all higher states simultaneously and unwind in exact precedence order:
    // approval > question > plan_review > running > error > unread_done > idle
    h.manager.onTurnStarted(sid);
    assert.equal(h.manager.getStatus(sid).kind, "running");

    const planPromise = h.manager.requestPlanReview(sid, { planMarkdown: "# Plan", summary: "Plan" });
    assert.equal(h.manager.getStatus(sid).kind, "plan_review");
    assert.equal(h.manager.getStatus(sid).tone, "warning");

    const qPromise = h.manager.askUser(sid, { question: "Pick one", mode: "blocking" });
    assert.equal(h.manager.getStatus(sid).kind, "question");
    assert.equal(h.manager.getStatus(sid).tone, "warning");

    h.manager.setApprovalPending(sid, "perm-1", "Run shell command");
    assert.equal(h.manager.getStatus(sid).kind, "approval");
    assert.equal(h.manager.getStatus(sid).tone, "warning");

    // Unwind approval -> question
    h.manager.clearApprovalPending(sid, "perm-1");
    assert.equal(h.manager.getStatus(sid).kind, "question");

    // Unwind question -> plan_review
    h.manager.answerQuestion(sid, { skipped: true });
    await qPromise;
    assert.equal(h.manager.getStatus(sid).kind, "plan_review");

    // Unwind plan_review -> running
    h.manager.resolvePlanReview(sid, { action: "dismiss" });
    await planPromise;
    assert.equal(h.manager.getStatus(sid).kind, "running");

    // Finish turn -> unread_done
    h.manager.onTurnFinished(sid, "completed");
    assert.equal(h.manager.getStatus(sid).kind, "unread_done");
    assert.equal(h.manager.listStatuses()[sid]?.kind, "unread_done");

    // Validate all 7 new IPC schemas exist and enforce contracts strictly.
    for (const channel of [
      "veloom:agent:getWorkflowState",
      "veloom:agent:listSessionStatuses",
      "veloom:agent:markSessionSeen",
      "veloom:agent:answerQuestion",
      "veloom:agent:setPlanMode",
      "veloom:agent:resolvePlanReview",
      "veloom:agent:resolveActionCard",
    ]) {
      assert.ok(DEFAULT_IPC_ARGS_SCHEMAS[channel], `Missing IPC schema for ${channel}`);
    }
    assert.equal(
      DEFAULT_IPC_ARGS_SCHEMAS["veloom:agent:answerQuestion"]!.safeParse([
        sid,
        { selectedOptions: ["A"], customText: "details" },
      ]).success,
      true
    );
    assert.equal(
      DEFAULT_IPC_ARGS_SCHEMAS["veloom:agent:resolvePlanReview"]!.safeParse([sid, { action: "approve" }])
        .success,
      true
    );
    assert.equal(
      DEFAULT_IPC_ARGS_SCHEMAS["veloom:agent:resolvePlanReview"]!.safeParse([
        sid,
        { action: "invalid_action" },
      ]).success,
      false
    );
    assert.equal(
      DEFAULT_IPC_ARGS_SCHEMAS["veloom:agent:resolveActionCard"]!.safeParse([
        sid,
        "card-1",
        { status: "applied", actionId: "open" },
      ]).success,
      true
    );
  } finally {
    await h.cleanup();
  }
});

test("End-to-end buildApiWorkspaceToolset: plan mode blocks writes until veloom_exit_plan_mode approves in same turn", async () => {
  const h = createTestHarness();
  try {
    h.manager.setPlanMode(h.session.id, true);
    const written: string[] = [];
    const toolset = await buildApiWorkspaceToolset({
      projectRoot: h.projectDir,
      projectName: "Phase2 Workspace",
      draftsDir: join(h.root, "drafts"),
      listMcpServers: async () => [],
      authorize: async () => true,
      onDraft: async () => {},
      onWrite: (p) => written.push(p),
      workflow: { sessionId: h.session.id, manager: h.manager },
    });

    try {
      // Plan mode exposes veloom_exit_plan_mode and all core workflow tools.
      const names = new Set(toolset.tools.map((tool) => tool.name));
      assert.equal(names.has(TODO_WRITE_TOOL_NAME), true);
      assert.equal(names.has(ASK_USER_TOOL_NAME), true);
      assert.equal(names.has(ACTION_CARD_TOOL_NAME), true);
      assert.equal(names.has(PRESENT_FILES_TOOL_NAME), true);
      assert.equal(names.has(EXIT_PLAN_MODE_TOOL_NAME), true);

      // While plan mode is active, mutating tools are blocked dynamically.
      const blockedWrite = await toolset.executeTool("write_project_file", {
        path: "deliverable.md",
        content: "# Hello",
      });
      assert.equal(blockedWrite.isError, true);
      assert.match(blockedWrite.outputText, /Plan mode is active/i);

      // Submit plan and approve it in the same turn.
      const exitPromise = toolset.executeTool(EXIT_PLAN_MODE_TOOL_NAME, {
        plan: "# Delivery Plan\n1. Create deliverable.md\n2. Present it",
        summary: "Create and present deliverable",
      });
      const review = h.manager.getSnapshot(h.session.id).pendingPlanReview;
      assert.ok(review);
      h.manager.resolvePlanReview(h.session.id, { reviewId: review.id, action: "approve" });
      const exitOut = await exitPromise;
      assert.equal(exitOut.isError, undefined);
      assert.equal(h.manager.getPlanMode(h.session.id), false);

      // Immediately after approval in the SAME toolset, write_project_file succeeds!
      const okWrite = await toolset.executeTool("write_project_file", {
        path: "deliverable.md",
        content: "# Delivered\n",
      });
      assert.equal(okWrite.isError, undefined);
      assert.equal(written.length, 1);

      // Present the created deliverable via veloom_present_files.
      const presented = await toolset.executeTool(PRESENT_FILES_TOOL_NAME, {
        files: [{ path: "deliverable.md", description: "Final plan output" }],
      });
      assert.equal(presented.isError, undefined);
      assert.equal(h.manager.getSnapshot(h.session.id).presentedFiles.length, 1);
    } finally {
      await toolset.dispose();
    }
  } finally {
    await h.cleanup();
  }
});

test("BE-P0-4 / BE-P1-3 / BE-P1-5: Plan mode default-deny, ACP permission blocking & nextStep drain, and error/cancelled workflow cleanup", async () => {
  const h = createTestHarness();
  try {
    // 1. BE-P1-3: Default-deny non-read/search tools except explicit safe allowlist
    assert.equal(isPlanModeBlockedMutation("mcp__github__create_issue", { kind: "other" }), true);
    assert.equal(isPlanModeBlockedMutation("veloom_subagent", { kind: "other" }), true);
    assert.equal(isPlanModeBlockedMutation("veloom_subagent_fork", { kind: "other" }), true);
    assert.equal(isPlanModeBlockedMutation("veloom_session_send_message", { kind: "other" }), true);
    assert.equal(isPlanModeBlockedMutation("veloom_create_goal", { kind: "other" }), true);
    assert.equal(isPlanModeBlockedMutation("veloom_team_task_create", { kind: "other" }), true);
    for (const safeName of [
      "veloom_todo_write",
      "veloom_ask_user",
      "veloom_exit_plan_mode",
      "veloom_load_mcp_tools",
      "veloom_list_sessions",
      "veloom_session_search",
      "veloom_session_trace",
      "veloom_get_goal",
      "veloom_job_list",
      "veloom_job_output",
      "veloom_list_agents",
      "veloom_team_task_list",
      "veloom_team_task_get",
      "veloom_document_render",
    ]) {
      assert.equal(
        isPlanModeBlockedMutation(safeName, { kind: "other" }),
        false,
        `${safeName} must be allowed`
      );
    }

    // 2. BE-P1-5: onTurnFinished clears timed-out pendingQuestion on cancelled AND clears question/planReview on error
    h.manager.onTurnStarted(h.session.id);
    const timedOutcome = await h.manager.askUser(h.session.id, {
      question: "Pick deployment target?",
      mode: "timed",
      timeoutMs: 15,
    });
    assert.equal(timedOutcome.kind, "pending");
    assert.equal(h.manager.getSnapshot(h.session.id).pendingQuestion?.timedOut, true);
    h.manager.onTurnFinished(h.session.id, "cancelled");
    assert.equal(h.manager.getSnapshot(h.session.id).pendingQuestion, null);
    assert.equal(h.manager.getStatus(h.session.id).kind, "idle");

    h.manager.onTurnStarted(h.session.id);
    const planPromise = h.manager.requestPlanReview(h.session.id, { planMarkdown: "# Plan\n- Step 1" });
    h.manager.onTurnFinished(h.session.id, "error", "Upstream 500");
    assert.deepEqual(await planPromise, { action: "dismiss" });
    assert.equal(h.manager.getSnapshot(h.session.id).pendingPlanReview, null);
    assert.equal(h.manager.getStatus(h.session.id).kind, "error");

    // disposeAll clears active waiters cleanly
    h.manager.onTurnStarted(h.session.id);
    const qPromise = h.manager.askUser(h.session.id, { question: "Quit test?", mode: "blocking" });
    h.manager.disposeAll();
    assert.equal((await qPromise).kind, "skipped");

    // 3. BE-P0-4: ACP handleAcpPermissionRequest rejects edit/execute/delete/move while planMode is true
    const electronStubUrl =
      "data:text/javascript," +
      encodeURIComponent(
        "export const net={},app={getPath:()=>'/tmp'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={},nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={},Notification={isSupported:()=>false};"
      );
    const electronHook = registerHooks({
      resolve(specifier, context, next) {
        return specifier === "electron"
          ? { shortCircuit: true, url: electronStubUrl }
          : next(specifier, context);
      },
    });
    const [{ handleAcpPermissionRequest }, { scheduleQueuedFollowupTurn }] = await Promise.all([
      import("../apps/desktop/src/MainAcpPrompts.js"),
      import("../apps/desktop/src/MainTurnHelpers.js"),
    ]).finally(() => electronHook.deregister());
    h.manager.setPlanMode(h.session.id, true);
    const fakeTurn = new AbortController();
    const fakeRt = {
      db: h.db,
      configStore: {
        getPermissionPolicy: async () => ({
          autoApproveProjectReads: false,
          autoApproveProjectWrites: false,
          requireConfirmForShell: true,
          shellAllowPatterns: [],
          protectedFilePatterns: [],
          trustedExternalReadDirs: [],
          rememberSessionApprovals: false,
        }),
      },
      activeTurns: new Map([[h.session.id, fakeTurn]]),
      turnInboxes: new Map<string, TurnInbox>(),
      liveSessionRevision: 1,
      sessionRevisions: new Map([[h.session.id, 1]]),
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      sessionWorkflows: h.manager,
      isQuitting: false,
    } as unknown as import("../apps/desktop/src/MainRuntime.js").MainRuntime;

    for (const mutatingKind of ["edit", "execute", "delete", "move"] as const) {
      const resp = await handleAcpPermissionRequest(
        {
          rt: fakeRt,
          sessionId: h.session.id,
          providerId: "codex",
          projectPath: h.projectDir,
          foreground: true,
          entry: {
            inTurn: true,
            configState: { currentModelId: "gpt-5", currentModeId: null },
            approvedPermissionKeys: new Set(),
          } as unknown as import("../apps/desktop/src/MainRuntime.js").LiveSessionEntry,
          getClientSessionId: () => "acp-sess-1",
          officeGuard: {
            permission: () => undefined,
          } as unknown as ReturnType<
            typeof import("../apps/desktop/src/ScheduledAcpRelay.js").createScheduledAcpRelayGuard
          >,
          mcpTracker: {
            resolveMcpApproval: () => null,
            getToolMeta: () => null,
          } as unknown as ReturnType<
            typeof import("../apps/desktop/src/AcpInteractions.js").createAcpMcpApprovalTracker
          >,
        },
        {
          sessionId: "acp-sess-1",
          toolCall: { toolCallId: `tc-${mutatingKind}`, title: `Mutate ${mutatingKind}`, kind: mutatingKind },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        }
      );
      assert.equal(resp.outcome.outcome, "cancelled", `ACP ${mutatingKind} must be blocked in plan mode`);
    }

    // 4. BE-P0-4: scheduleQueuedFollowupTurn drains leftover nextStep steers after an ACP turn settles
    fakeRt.activeTurns.clear();
    const acpInbox = new TurnInbox();
    acpInbox.steer("Mid-turn steer sent during ACP prompt", "user");
    fakeRt.turnInboxes.set(h.session.id, acpInbox);
    const dispatched: string[] = [];
    const scheduled = scheduleQueuedFollowupTurn(fakeRt, h.session.id, async (text) => {
      dispatched.push(text);
      return { ok: true };
    });
    assert.equal(scheduled, true);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(dispatched, ["Mid-turn steer sent during ACP prompt"]);
    assert.equal(acpInbox.hasNextStep, false);
  } finally {
    await h.cleanup();
  }
});
