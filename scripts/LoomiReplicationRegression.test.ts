import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { PromptAttachment } from "@veloom/shared/CoreTypes.js";
import {
  controlLoomiReplication,
  getLoomiReplication,
  loomiReplicationContext,
  loomiReplicationId,
  rememberLoomiInputs,
} from "../apps/desktop/src/LoomiReplication.js";
import type { ChatInput, ForegroundRun } from "../apps/desktop/src/LoomiRuns.js";
import { startReplicationGoal } from "../apps/desktop/src/ReplicationPrompt.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { deferred, runtime } from "./LoomCoreWorkerTestHarness.js";

const { getSessionActiveGoalRow, setSessionActiveGoalRow } = await import(
  "../apps/desktop/src/DatabaseSessionRuntime.js"
);
const { LoomiRuns } = await import("../apps/desktop/src/LoomiRuns.js");
const { initAgentRuntimeServices } = await import("../apps/desktop/src/MainRuntimeAgent.js");
const { prepareFiles, selectFiles } = await import("../apps/desktop/src/LoomiFiles.js");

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

test("main chat restores the same pending card and recorded partial answers after restart, without starting idle rounds", async (t) => {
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
