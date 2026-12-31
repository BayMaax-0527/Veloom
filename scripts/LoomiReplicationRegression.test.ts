import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { MessageRecord } from "@veloom/shared/Types.js";
import type { HistoryScope } from "../apps/desktop/src/ConversationHistory.js";
import type { PromptAttachment } from "@veloom/shared/CoreTypes.js";
import {
  controlLoomiReplication,
  getLoomiReplication,
  loomiReplicationContext,
  loomiReplicationId,
  rememberLoomiInputs,
} from "../apps/desktop/src/LoomiReplication.js";
import type { ChatInput, ForegroundRun } from "../apps/desktop/src/LoomiRuns.js";
import { currentReplicationInputs, startReplicationGoal } from "../apps/desktop/src/ReplicationPrompt.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { deferred, runtime } from "./LoomCoreWorkerTestHarness.js";

const { getSessionActiveGoalRow, setSessionActiveGoalRow } = await import(
  "../apps/desktop/src/DatabaseSessionRuntime.js"
);
const { LoomiRuns } = await import("../apps/desktop/src/LoomiRuns.js");
const { initAgentRuntimeServices } = await import("../apps/desktop/src/MainRuntimeAgent.js");
const { prepareFiles, selectFiles } = await import("../apps/desktop/src/LoomiFiles.js");

const { prepareReplicationTurn } = await import("../apps/desktop/src/ReplicationTurn.js");
const { SessionScratchWorkspace } = await import("../apps/desktop/src/SessionScratchWorkspace.js");
const { executeBoundGoalTool } = await import("../apps/desktop/src/GoalTools.js");

const request: ChatInput = { op: "chat", text: "/replicate", projectId: "demo", domain: "work" };
const sid = loomiReplicationId(request);

async function fixture(t: TestContext) {
  const { rt } = await runtime(t);
  const store = new LoomLiteDb(":memory:");
  const followups: ChatInput[] = [];
  const events: string[] = [];
  const window = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (event: string) => events.push(event) },
  };
  Object.assign(rt, {
    activeTurns: new Map(),
    liveSessions: new Map(),
    sessionRevisions: new Map(),
    turnInboxes: new Map(),
    apiSessionApprovedPermissions: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    mainWindow: window,
    loomiPopup: window,
    loomCore: {
      loomDb: store.db,
      lite: async (input: ChatInput) => {
        followups.push(input);
      },
    },
  });
  Object.assign(rt.configStore, { getPermissionPolicy: async () => DEFAULT_PERMISSION_POLICY });
  const restart = () => {
    rt.goalDriver?.disposeAll();
    initAgentRuntimeServices(rt, rt.dataDir);
    return new LoomiRuns(rt, store, () => {});
  };
  const runs = restart();
  t.after(() => {
    rt.goalDriver.disposeAll();
    store.db.close();
  });
  const start = (run: ForegroundRun, input = request) => {
    const goal = startReplicationGoal(rt.goalDriver, run.sessionId, input.text, {
      mode: input.selectedSkillId ? "replay" : "replicate",
      skillId: input.selectedSkillId,
      inputMessageId: run.userId,
    })!;
    assert.ok(goal);
    return goal;
  };
  return { rt, runs, store, start, restart, events, followups };
}

test("Loomi binds both surfaces to one waiting task, persists the exact question, restores disarmed, and accepts one late answer", async (t) => {
  const { rt, runs, start, restart, events, followups } = await fixture(t);
  let requestId = "";
  let goalId = "";
  await runs.run(request, true, async (run) => {
    assert.equal(run.sessionId, sid);
    assert.equal(runs.list(true)[0]?.sessionId, sid);
    assert.equal(runs.isPopupSession(sid), true);
    const goal = start(run);
    goalId = goal.id;
    rt.goalDriver.updateGoal(sid, {
      expectedRevision: goal.revision,
      status: "waiting_user",
      progressSummary: "查明还差抵销口径",
    });
    const prompt = rt.sessionWorkflows.askUser(sid, {
      mode: "blocking",
      question: "如何抵销？",
      options: [{ label: "按明细" }],
    });
    const state = getLoomiReplication(rt, request);
    requestId = state.pendingQuestion!.id;
    assert.equal(state.goal?.question?.id, requestId);
    assert.equal(rt.goalDriver.takeForegroundRound(sid), undefined);
    rt.sessionWorkflows.yieldQuestionForSteer(sid);
    assert.equal((await prompt).kind, "pending");
    run.receipt("准备完成");
    run.finish(run.replyId);
    return run.replyId;
  });
  assert.ok(events.includes("veloom:loomi:replicationChanged"));
  const resumed = restart();
  assert.equal(followups.length, 0);
  const state = getLoomiReplication(rt, request);
  assert.equal(state.goal?.id, goalId);
  assert.equal(state.goal?.activation, "disarmed");
  assert.equal(state.goal?.lastProgressSummary, "查明还差抵销口径");
  assert.equal(state.pendingQuestion?.id, requestId);
  assert.equal(state.pendingQuestion?.options?.[0]?.label, "按明细");
  assert.equal(getLoomiReplication(rt, { ...request, domain: "personal" }).goal, null);
  assert.equal(getLoomiReplication(rt, { projectId: "different" }).goal, null);
  assert.equal(getLoomiReplication(rt, { ...request, focusedCardId: "another" }).goal, null);
  await resumed.run({ ...request, text: "先看看进度" }, false, async (run) => {
    assert.equal(run.sessionId, sid);
    assert.equal(rt.goalDriver.takeForegroundRound(sid), undefined);
    run.finish(run.replyId);
    return run.replyId;
  });
  assert.equal(
    (await controlLoomiReplication(rt, sid, { requestId: "old", customText: "不同意" }, false)).ok,
    false
  );
  assert.equal((await controlLoomiReplication(rt, sid, "pause", false)).ok, true);
  assert.equal(getLoomiReplication(rt, request).pendingQuestion, null);
  assert.equal((await controlLoomiReplication(rt, sid, "resume", false)).ok, true);
  assert.equal(getLoomiReplication(rt, request).pendingQuestion?.id, requestId);
  assert.equal(followups.length, 0);
  const answer = { requestId, selectedOptions: ["按明细"] };
  assert.equal((await controlLoomiReplication(rt, sid, answer, false)).ok, true);
  assert.equal((await controlLoomiReplication(rt, sid, answer, true)).ok, false);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].projectId, "demo");
  assert.equal(followups[0].text, "按明细");
  restart();
  assert.equal(getLoomiReplication(rt, request).pendingQuestion, null);
  assert.match(getLoomiReplication(rt, request).goal!.questionAnswers![0], /按明细/);
  assert.equal((await controlLoomiReplication(rt, sid, "clear", false)).ok, true);
  restart();
  assert.equal(getLoomiReplication(rt, request).goal, null);
});

test("Loomi reuses host-verified attachments on restart, keeps original roles and rejects a copied renderer identity", async (t) => {
  const { rt, runs, store, start, restart } = await fixture(t);
  const project = rt.db.listProjects()[0];
  const path = join(project.path, "monthly.csv");
  await writeFile(path, "period,count\n01,4\n");
  const attach: PromptAttachment = {
    id: "ref",
    kind: "file",
    name: "monthly.csv",
    path,
    replicationRole: "target",
  };
  selectFiles(rt.mainWindow!.webContents, [path]);
  const initial = { ...request, attachments: [attach] };
  await runs.run(initial, false, async (run) => {
    const goal = start(run);
    const files = await prepareFiles(rt, project, initial, false, run.signal);
    try {
      rememberLoomiInputs(
        store.db,
        request.text,
        run.userId,
        files.safeAttachments,
        files.sessionAuthorizedPaths,
        files.verifiedFiles
      );
      rt.goalDriver.updateGoal(sid, { expectedRevision: goal.revision, status: "waiting_user" });
      run.bind("scope", "demo");
      run.finish(run.replyId);
      return run.replyId;
    } finally {
      files.release();
    }
  });
  restart();
  const next = { ...request, text: "继续" };
  const previous = await loomiReplicationContext(rt, store.db, sid, next);
  assert.equal(previous?.workspace, "demo");
  assert.equal(previous?.restored[0]?.replicationRole, "target");
  assert.ok(previous?.restored[0]?.fileIdentity);
  const signal = new AbortController().signal;
  await assert.rejects(
    prepareFiles(rt, project, { ...next, attachments: structuredClone(previous.restored) }, false, signal),
    /重新选择/
  );
  const files = await prepareFiles(rt, project, { ...next, attachments: previous.restored }, false, signal);
  assert.ok(files.sessionAuthorizedPaths.has(path));
  assert.equal(files.safeAttachments[0].replicationRole, "target");
  files.release();
  assert.equal(
    await loomiReplicationContext(rt, store.db, sid, {
      ...next,
      text: "/replay next",
      selectedSkillId: "other",
    }),
    undefined
  );
});

test("Loomi serializes an interjection behind the yielded waiter and keeps ordinary request IDs after completion", async (t) => {
  const { rt, runs, start, restart } = await fixture(t);
  const ready = deferred();
  const replay = { ...request, text: "/replay Monthly", selectedSkillId: "monthly" };
  const first = runs.run(replay, true, async (run) => {
    const goal = start(run, replay);
    const result = rt.sessionWorkflows.askUser(sid, { mode: "blocking", question: "月份？" });
    ready.done();
    assert.equal((await result).kind, "pending");
    assert.equal(run.hasFollowup?.(), true);
    assert.equal(rt.goalDriver.getGoal(sid)?.id, goal.id);
    run.finish(run.replyId);
    return run.replyId;
  });
  await ready.ready;
  const second = runs.run({ ...request, text: "只说说进度" }, false, async (run) => {
    assert.equal(run.sessionId, sid);
    assert.equal(rt.goalDriver.getGoal(sid)?.status, "waiting_user");
    const wait = rt.sessionWorkflows.askUser(sid, { mode: "blocking", question: "月份？" });
    const requestId = getLoomiReplication(rt, request).pendingQuestion!.id;
    await controlLoomiReplication(rt, sid, { requestId, customText: "二月" }, false);
    assert.equal((await wait).kind, "answered");
    const current = rt.goalDriver.getGoal(sid)!;
    assert.match(current.questionAnswers![0], /二月/);
    const active = rt.goalDriver.updateGoal(sid, { expectedRevision: current.revision, status: "active" })
      .goal!;
    assert.match(rt.goalDriver.takeForegroundRound(sid)!, /Monthly/);
    assert.equal(rt.goalDriver.getGoal(sid)?.roundCount, active.roundCount + 1);
    rt.goalDriver.updateGoal(sid, { expectedRevision: active.revision, status: "complete" });
    assert.equal(rt.goalDriver.takeForegroundRound(sid), undefined);
    run.finish(run.replyId);
    return run.replyId;
  });
  await Promise.all([first, second]);
  await restart().run({ ...request, requestId: "normal", text: "普通对话" }, false, async (run) => {
    assert.equal(run.sessionId, "loomi:normal");
    run.finish(run.replyId);
    return run.replyId;
  });
});

async function mainChat(t: TestContext) {
  const { rt, store, restart } = await fixture(t);
  const session = "main-chat";
  store.db.exec(
    "CREATE TABLE sessions (id TEXT PRIMARY KEY,active_goal_json TEXT); INSERT INTO sessions VALUES ('main-chat',NULL)"
  );
  Object.assign(rt.db, {
    getSession: (id: string) => (id === session ? { id } : null),
    getSessionActiveGoal: (id: string) => getSessionActiveGoalRow(store.db, id),
    setSessionActiveGoal: (id: string, goal: Record<string, unknown> | null) =>
      setSessionActiveGoalRow(store.db, id, goal),
  });
  return { rt, session, restart };
}

test("main chat restores the same pending card and recorded partial answers after restart, without starting idle rounds", async (t) => {
  const { rt, session, restart } = await mainChat(t);
  const goal = startReplicationGoal(rt.goalDriver, session, "/replicate", {
    mode: "replicate",
    inputMessageId: "start",
  })!;
  const waiting = rt.goalDriver.updateGoal(session, {
    status: "waiting_user",
    expectedRevision: goal.revision,
    progressSummary: "已核对部门合计",
  }).goal!;
  const first = rt.sessionWorkflows.askUser(session, { mode: "blocking", question: "抵销依据与汇率？" });
  const id = rt.sessionWorkflows.getSnapshot(session).pendingQuestion!.id;
  assert.equal(
    rt.sessionWorkflows.answerQuestion(session, { requestId: id, customText: "按明细抵销" }).deliveredMode,
    "direct"
  );
  assert.equal((await first).kind, "answered");
  assert.equal(rt.goalDriver.getGoal(session)?.revision, waiting.revision);
  const second = rt.sessionWorkflows.askUser(session, { mode: "blocking", question: "汇率？" });
  const card = rt.sessionWorkflows.getSnapshot(session).pendingQuestion!;
  rt.sessionWorkflows.yieldQuestionForSteer(session);
  assert.equal((await second).kind, "pending");
  assert.equal(rt.goalDriver.onTurnSettled(session, "completed"), false);
  restart();
  const current = rt.goalDriver.getGoal(session)!;
  assert.equal(current.id, goal.id);
  assert.equal(current.activation, "disarmed");
  assert.match(current.questionAnswers![0], /按明细抵销/);
  assert.deepEqual(rt.sessionWorkflows.getSnapshot(session).pendingQuestion, card);
  assert.equal(
    rt.sessionWorkflows.answerQuestion(session, { requestId: id, customText: "旧答复" }).ok,
    false
  );
  assert.equal(
    rt.sessionWorkflows.answerQuestion(session, { requestId: card.id, customText: "期末汇率" }).deliveredMode,
    "followup"
  );
  assert.equal(
    rt.sessionWorkflows.answerQuestion(session, { requestId: card.id, customText: "重复答复" }).ok,
    false
  );
  assert.equal(rt.turnInboxes.get(session)?.snapshot().nextTurn.length, 1);
  assert.equal(rt.goalDriver.getGoal(session)?.questionAnswers?.length, 2);
  assert.equal(rt.goalDriver.onTurnSettled(session, "completed"), false);
  assert.equal(
    rt.goalDriver.updateGoal(session, { expectedRevision: waiting.revision, status: "active" }).ok,
    true
  );
  assert.equal(
    rt.goalDriver.updateGoal(session, { expectedRevision: waiting.revision, status: "active" }).ok,
    false
  );
  const final = rt.sessionWorkflows.askUser(session, {
    mode: "blocking",
    question: "本期暂缺的说明怎么处理？",
  });
  const last = rt.sessionWorkflows.getSnapshot(session).pendingQuestion!;
  rt.sessionWorkflows.yieldQuestionForSteer(session);
  assert.equal((await final).kind, "pending");
  const skip = { requestId: last.id, skipped: true };
  assert.equal(rt.sessionWorkflows.answerQuestion(session, skip).deliveredMode, "followup");
  assert.equal(rt.sessionWorkflows.answerQuestion(session, skip).ok, false);
  assert.match(rt.goalDriver.getGoal(session)!.questionAnswers!.at(-1)!, /已跳过/);
  assert.equal(rt.goalDriver.onTurnSettled(session, "completed"), false);
  rt.goalDriver.clearGoal(session);
  assert.equal(rt.goalDriver.onTurnSettled(session, "completed"), false);
});

async function materials(t: TestContext) {
  const { rt, session, restart } = await mainChat(t);
  const project = rt.db.listProjects()[0];
  const scratch = new SessionScratchWorkspace(rt.dataDir, () => true);
  Object.assign(rt, { portableRuntimeService: { scratch } });
  const files = await Promise.all(
    ["common.xlsx", "detail.xlsx", "output.pptx", "second.xlsx", "append.xlsx"].map(async (name) => {
      const path = join(project.path, "..", name);
      await writeFile(path, name);
      return { id: "file:" + path, name, path, kind: "file" as const, replicationStructure: null };
    })
  );
  const history: { role: string; content: string; id: string; attachments: PromptAttachment[] }[] = [];
  const open = async (
    id: string,
    text: string,
    attachments: PromptAttachment[],
    controller = new AbortController()
  ) => {
    const authorized = new Set(attachments.flatMap((a) => (a.path ? [a.path] : [])));
    const turn = await prepareReplicationTurn(
      rt,
      session,
      project.path,
      text,
      { mode: "replicate" },
      (anchor, ids, only) =>
        currentReplicationInputs(text, attachments, history, authorized, anchor, ids, only),
      undefined,
      controller.signal,
      id
    );
    history.push({ role: "user", content: text, id, attachments });
    return turn;
  };
  return { rt, session, restart, scratch, files, open, project };
}

test("a cold main chat verifies each external file, retains steered badges, and reports a replaced input only", async (t) => {
  const { rt, session, restart, files, open } = await materials(t);
  const [common, detail, output, first] = files;
  const a = await open("A", "/replicate", [{ ...first, replicationRole: "target" }]);
  const extra = await a.supplement([common, detail, output]);
  const packet = JSON.parse(extra.split("\n")[1]);
  assert.deepEqual(
    packet.files.map((file: { role: string }) => file.role),
    ["source", "source", "target"]
  );
  assert.deepEqual([...a.explicitTargets], [first.path]);
  rt.goalDriver.rememberReplicationQuestion(session, {
    id: "Q",
    sessionId: session,
    mode: "blocking",
    question: "Which dates?",
    createdAt: Date.now(),
  });
  await a.finish();
  await rename(detail.path, detail.path + ".old");
  await writeFile(detail.path, "someone else's document");
  restart();
  const restored = await open("reply", "Use the service date", []);
  assert.equal(restored.runId, a.runId);
  assert.equal(rt.goalDriver.getGoal(session)?.question?.id, "Q");
  assert.deepEqual(restored.paths, new Set([common.path, output.path, first.path]));
  assert.equal(await readFile(common.path, "utf8"), common.name);
  assert.equal(restored.roles.get(output.path), "target");
  assert.deepEqual([...restored.explicitTargets], [first.path]);
  assert.ok(restored.prompt.includes(JSON.stringify([detail.path])));
  assert.ok(!JSON.stringify(rt.goalDriver.getGoal(session)).includes(common.path));
  const supplied = await open("replace", "Replacement", [detail]);
  assert.ok(supplied.paths.has(detail.path));
  assert.equal(supplied.roles.get(first.path), "target");
});

test("a second extraction owns its files, even when one path was another task's manual target", async (t) => {
  const { rt, session, restart, files, open } = await materials(t);
  const [common, detail, output, first] = files;
  const a = await open("A", "/replicate A", [{ ...common, replicationRole: "target" }, first]);
  rt.goalDriver.rememberReplicationQuestion(session, {
    id: "A-q",
    sessionId: session,
    mode: "blocking",
    question: "A?",
    createdAt: Date.now(),
  });
  const b = await open("B", "/replicate Separate slide deck", [common, detail, output]);
  assert.notEqual(a.runId, b.runId);
  assert.ok(!b.paths.has(first.path));
  assert.ok(!b.prompt.includes(first.path));
  assert.equal(b.roles.get(common.path), "source");
  restart();
  const driver = rt.goalDriver;
  const before = driver.getGoal(session)!;
  assert.equal(before.id, b.runId);
  driver.resumeGoal(session);
  const continued = await open("b1", "check the deck", []);
  const again = await open("b2", "review", []);
  for (const second of [continued, again]) {
    assert.deepEqual(second.paths, new Set([common.path, detail.path, output.path]));
    assert.equal(second.roles.get(common.path), "source");
    assert.equal(second.roles.get(output.path), "target");
    assert.equal(second.explicitTargets.size, 0);
  }
  driver.updateGoal(session, { expectedRevision: driver.getGoal(session)!.revision, status: "complete" });
  const returned = await open("a2", "Use consolidated accounts", []);
  assert.equal(returned.runId, a.runId);
  assert.deepEqual(returned.paths, new Set([common.path, first.path]));
  assert.equal(returned.roles.get(common.path), "target");
  assert.equal(driver.getGoal(session)?.question?.id, "A-q");
});

test("a model-selected continuation rebinds the running turn, tool grants, question and scratch without asking twice", async (t) => {
  const { rt, session, restart, files, open, scratch } = await materials(t);
  const [common, detail, output, first] = files;
  const a = await open("A", "/replicate A", [{ ...first, replicationRole: "target" }]);
  const lease = await scratch.acquire(session, a.runId);
  await writeFile(join(lease.dir, "relay.duckdb"), "checkpoint");
  lease.release();
  rt.goalDriver.rememberReplicationQuestion(session, {
    id: "Q",
    sessionId: session,
    mode: "blocking",
    question: "Period?",
    createdAt: Date.now(),
  });
  restart();
  const driver = rt.goalDriver;
  const ctrl = new AbortController();
  const turn = await open("B", "/replicate Carry on", [common, detail, output], ctrl);
  const bound = turn.paths;
  const primary = driver.getGoal(session)!;
  assert.notEqual(primary.id, a.runId);
  assert.ok(!bound.has(first.path));
  const select = (expectedRevision: number, resumeRunId: string) =>
    executeBoundGoalTool(
      "veloom_update_goal",
      { expectedRevision, resumeRunId },
      { sessionId: session, driver, resumeWaiting: turn.resumeWaiting }
    );
  assert.ok((await select(primary.revision + 1, a.runId)).isError);
  assert.ok((await select(primary.revision, "other")).isError);
  const result = await select(primary.revision, a.runId);
  assert.ok(!result.isError, result.outputText);
  const payload = JSON.parse(result.outputText);
  assert.equal(payload.goal.question.id, "Q");
  assert.match(payload.context, /relay\.duckdb/);
  assert.equal(turn.runId, a.runId);
  assert.equal(driver.getGoal(session)?.id, a.runId);
  assert.equal(driver.getGoal(session)?.activation, "disarmed");
  assert.deepEqual(bound, new Set([first.path, common.path, detail.path, output.path]));
  assert.deepEqual([...turn.explicitTargets], [first.path]);
  assert.equal(turn.roles.get(output.path), "target");
  assert.equal(driver.hasPendingRun(session, primary.id), false);
  const different = new AbortController();
  driver.stopReplicationTurn(session, different);
  assert.equal(different.signal.aborted, false);
  driver.stopReplicationTurn(session, ctrl);
  assert.equal(ctrl.signal.aborted, true);
  driver.clearGoal(session);
  await turn.finish();
  assert.equal(driver.getGoal(session), null);
  assert.equal(driver.onTurnSettled(session, "completed"), false);
});

test("ACP resumes the original run and writes only verified files back to its live tool permissions", async (t) => {
  const { createAcpHostWorkspaceToolHandler } = await import("../apps/desktop/src/AcpHostWorkspaceTools.js");
  const { rt, session, files, restart, project, open } = await materials(t);
  const [common, detail, other] = files;
  const a = await open("A", "/replicate A", [common]);
  rt.goalDriver.rememberReplicationQuestion(session, {
    id: "Q",
    sessionId: session,
    mode: "blocking",
    question: "Date?",
    createdAt: Date.now(),
  });
  restart();
  const controller = new AbortController();
  rt.activeTurns.set(session, controller);
  const b = await open("B", "/replicate Continue A", [detail], controller);
  const authorizationFile = join(project.path, "Authorized.json");
  const entry = {
    authorizationFile,
    inTurn: true,
    activeReplication: b,
    activePythonRunId: b.runId,
    activeAuthorizedPaths: new Set([detail.path, other.path]),
    activeEventSessionId: session,
  } as unknown as import("../apps/desktop/src/MainRuntime.js").LiveSessionEntry;
  rt.liveSessions.set(session, entry);
  const host = createAcpHostWorkspaceToolHandler({ rt, sessionId: session, project, entry });
  const response = await host(
    "veloom_update_goal",
    { expectedRevision: rt.goalDriver.getGoal(session)?.revision, resumeRunId: a.runId },
    controller.signal
  );
  assert.equal(Boolean(response.isError), false, response.outputText);
  assert.equal(entry.activeReplication?.runId, a.runId);
  assert.equal(entry.activePythonRunId, a.runId);
  assert.deepEqual(JSON.parse(await readFile(authorizationFile, "utf8")).paths, [common.path, detail.path]);
  assert.equal(JSON.parse(response.outputText).goal.question.id, "Q");
});

test("Loomi shows separate command materials, retains the pending grant on a natural continuation and reuses supplement roles", async (t) => {
  const { rt, runs, store, restart } = await fixture(t);
  const project = rt.db.listProjects()[0];
  const batch = await Promise.all(
    ["manual.xlsx", "A.xlsx", "B.xlsx", "target.pptx"].map(async (name) => {
      const path = join(project.path, name);
      await writeFile(path, name);
      return { id: path, name, kind: "file" as const, path, replicationStructure: null };
    })
  );
  const [manual, ...more] = batch;
  let firstId = "";
  await runs.run(request, true, async (run) => {
    const original = await prepareReplicationTurn(
      rt,
      sid,
      project.path,
      request.text,
      { mode: "replicate" },
      () => new Map([[manual.path, { ...manual, replicationRole: "target" }]]),
      undefined,
      run.signal,
      run.userId
    );
    firstId = original.runId;
    rt.goalDriver.rememberReplicationQuestion(sid, {
      id: "Q",
      sessionId: sid,
      mode: "blocking",
      question: "Date?",
      createdAt: Date.now(),
    });
    run.bind("original", "demo");
    run.finish(run.replyId);
    return run.replyId;
  });
  const next = restart();
  const isolated = await loomiReplicationContext(rt, store.db, sid, {
    ...request,
    text: "/replicate A separate deck",
  });
  assert.deepEqual(isolated?.restored, []);
  const supplement = { ...request, text: "Here are additional files", attachments: more };
  await next.run(supplement, true, async (run) => {
    const prior = await loomiReplicationContext(rt, store.db, sid, supplement);
    assert.equal(prior?.restored.length, 1);
    assert.equal(prior?.restored[0].replicationRole, "target");
    const resumed = await prepareReplicationTurn(
      rt,
      sid,
      project.path,
      supplement.text,
      { mode: "replicate" },
      () => new Map(more.map((file) => [file.path, file])),
      undefined,
      run.signal,
      run.userId
    );
    assert.equal(resumed.runId, firstId);
    assert.deepEqual([...resumed.roles.values()], ["target", "source", "source", "target"]);
    assert.deepEqual([...resumed.explicitTargets], [manual.path]);
    run.finish(run.replyId);
    return run.replyId;
  });
  restart();
  const restored = await loomiReplicationContext(rt, store.db, sid, { ...request, text: "Continue" });
  assert.deepEqual(
    restored?.restored.map((file) => file.replicationRole),
    ["target", "source", "source", "target"]
  );
});

test("a provider handoff cannot restore excluded files, and an explicit reattachment remains available", async (t) => {
  const { rt, session, files, open, project, restart } = await materials(t);
  const [blocked, retained, reattached] = files;
  const original = [blocked, retained, reattached];
  const a = await open("A", "/replicate", original);
  const { prepareHandoff } = await import("../apps/desktop/src/ChatHandoff.js");
  const raw = [
    {
      id: "A",
      sessionId: session,
      providerId: "old",
      role: "user",
      content: "/replicate",
      attachments: original,
    },
  ] as MessageRecord[];
  const destination = {
    ...rt.db.getSession(session)!,
    projectId: project.id,
    providerId: "new",
    title: "Test",
  };
  let scope: HistoryScope | null = null;
  Object.assign(rt.db, {
    listMessages: () => raw,
    historyScope: () => scope,
    saveHistoryScope: (_id: string, value: HistoryScope) => {
      scope = value;
    },
  });
  Object.assign(rt.mainWindow!, { isFocused: () => true, isMinimized: () => false });
  const signal = new AbortController().signal;
  const transfer = prepareHandoff(rt, destination, null, raw, [reattached], "continue", signal, false);
  const request = rt.pendingPermissions.values().next().value;
  assert.ok(request);
  request.resolve(JSON.stringify({ mode: "full", selected: [] }));
  const handoff = await transfer;
  handoff.commit();
  assert.deepEqual(handoff.prior[0].attachments, []);
  const resume = (state: typeof handoff, fresh: PromptAttachment[]) =>
    prepareReplicationTurn(
      rt,
      session,
      project.path,
      "continue",
      { mode: "replicate" },
      (anchor, ids, only) =>
        currentReplicationInputs(
          "continue",
          fresh,
          state.prior,
          new Set(fresh.map((item) => item.path!)),
          anchor,
          ids,
          only
        ),
      undefined,
      signal,
      "reply",
      state.materialHistory
    );
  const b = await resume(handoff, [reattached]);
  assert.equal(b.runId, a.runId);
  assert.deepEqual(b.paths, new Set([reattached.path]));
  assert.ok(!b.prompt.includes(blocked.path));
  restart();
  assert.ok(rt.goalDriver.resumeGoal(session).ok);
  // A persisted scope may retain an explicit subset of historical materials.
  rt.db.saveHistoryScope(session, { ...rt.db.historyScope(session)!, materials: { A: [1] } });
  raw.push({ ...raw[0], id: "reply", providerId: "new", attachments: [reattached] });
  const next = await prepareHandoff(rt, destination, null, raw, [], "more", signal, false);
  const c = await resume(next, []);
  assert.equal(c.runId, a.runId);
  assert.deepEqual(c.paths, new Set([retained.path, reattached.path]));
  assert.ok(!c.prompt.includes(blocked.path));
});
