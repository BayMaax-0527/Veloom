import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { MessageRecord, PromptAttachment, SessionGoalState } from "@veloom/shared/Types.js";
import {
  getSessionActiveGoalRow,
  setSessionActiveGoalRow,
} from "../apps/desktop/src/DatabaseSessionRuntime.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import * as helpers from "../apps/desktop/src/GoalDriverHelpers.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import {
  continuingReplication,
  currentReplicationInputs,
  startReplicationGoal,
} from "../apps/desktop/src/ReplicationPrompt.js";
import { prepareReplicationTurn } from "../apps/desktop/src/ReplicationTurn.js";
import { SessionWorkflowManager } from "../apps/desktop/src/SessionWorkflowState.js";
import { TurnInbox } from "../packages/acp-gateway/src/TurnInbox.js";

const sid = "work";
const learn = { mode: "replicate", inputMessageId: "jan" } as const;
const replay = { mode: "replay", skillId: "monthly", inputMessageId: "feb" } as const;

function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE sessions (id TEXT PRIMARY KEY, active_goal_json TEXT); INSERT INTO sessions VALUES ('work', NULL)"
  );
  const inbox = new TurnInbox();
  const retired: string[] = [];
  const stored = () => getSessionActiveGoalRow(db, sid);
  const create = () =>
    new GoalDriver({
      getPersistedGoal: stored,
      setPersistedGoal: (id, goal) => setSessionActiveGoalRow(db, id, goal),
      getInbox: () => inbox,
      onGoalRetired: (_, id) => retired.push(id),
    });
  let driver = create();
  t.after(() => {
    driver.disposeAll();
    db.close();
  });
  return {
    driver,
    inbox,
    retired,
    stored,
    restart() {
      driver.disposeAll();
      driver = create();
      return driver;
    },
  };
}

function change(
  driver: GoalDriver,
  goal: SessionGoalState,
  status: SessionGoalState["status"],
  progressSummary?: string
) {
  const result = driver.updateGoal(sid, { expectedRevision: goal.revision, status, progressSummary });
  assert.ok(result.ok, result.error);
  return result.goal!;
}

test("replication borrows a session with an armed unrelated goal without running or replacing it", (t) => {
  const { driver, inbox, retired } = fixture(t);
  const original = driver.createGoal(sid, "Inventory", 9, { initialRoundCount: 1 }).goal!;
  assert.ok(driver.onTurnSettled(sid, "completed"));
  const queued = inbox.snapshot().nextTurn[0]!;
  assert.equal(queued.source, "goal-round");
  const task = startReplicationGoal(driver, sid, "/replicate", learn);
  assert.ok(task);
  assert.notEqual(task.id, original.id);
  assert.equal(task.maxRounds, 30);
  assert.equal(inbox.snapshot().nextTurn.length, 0);
  assert.equal(driver.claimQueuedRoundForExecution(sid, queued.id), null);
  assert.doesNotMatch(JSON.stringify(driver.getGoal(sid)), /Inventory/);
  assert.equal(driver.updateGoal(sid, { expectedRevision: original.revision, status: "complete" }).ok, false);
  const waiting = change(driver, task, "waiting_user", "Internal transfers?");
  assert.equal(driver.onTurnSettled(sid, "completed"), false);
  const answer = startReplicationGoal(driver, sid, "Use actual amounts", learn)!;
  assert.deepEqual(answer, waiting);
  const active = change(driver, answer, "active");
  const done = change(driver, active, "complete");
  assert.equal(done.id, task.id);
  assert.equal(done.status, "complete");
  const restored = driver.getGoal(sid)!;
  assert.equal(restored.id, original.id);
  assert.equal(restored.status, "paused");
  assert.equal(restored.roundCount, 1);
  assert.equal(restored.maxRounds, 9);
  assert.equal(driver.updateGoal(sid, { expectedRevision: done.revision, status: "active" }).ok, false);
  assert.equal(driver.onTurnSettled(sid, "completed"), false);
  assert.ok(!retired.includes(original.id));
  assert.equal(driver.resumeGoal(sid).goal?.id, original.id);
  assert.ok(driver.onTurnSettled(sid, "completed"));
  assert.match(inbox.snapshot().nextTurn[0]!.text, /Inventory/);
});

test("explicit command for the same waiting skill keeps the first input and question across restart", (t) => {
  const f = fixture(t);
  const task = startReplicationGoal(f.driver, sid, "/replay Report", replay);
  assert.ok(task);
  const waiting = change(f.driver, task, "waiting_user", "Which period?");
  const driver = f.restart();
  const provisional = startReplicationGoal(driver, sid, "/replay Report use accruals", {
    ...replay,
    inputMessageId: "reply",
  });
  assert.ok(provisional);
  // The command can denote another month. The tool first selects the matching
  // prior task. Its original evidence stays intact with a new CAS revision.
  const returned = driver.returnToWaiting(sid, provisional.id, provisional.revision, waiting.id);
  assert.ok(returned);
  assert.equal(returned.revision, provisional.revision + 1);
  assert.deepEqual(returned, { ...waiting, revision: returned.revision, updatedAt: returned.updatedAt });
  assert.equal(returned?.replication?.inputMessageId, "feb");
  assert.equal(driver.onTurnSettled(sid, "completed"), false);
  assert.deepEqual(f.retired, []);
  change(driver, returned, "complete");
  assert.equal(startReplicationGoal(driver, sid, "Late answer", replay), null);
  const next = startReplicationGoal(driver, sid, "/replay Report", { ...replay, inputMessageId: "mar" })!;
  assert.notEqual(next.id, task.id);
  assert.equal(next.replication?.inputMessageId, "mar");
});

test("attachments claimed after resuming a task survive restart without changing its revision", (t) => {
  const f = fixture(t);
  const task = startReplicationGoal(f.driver, sid, "/replay Report", replay)!;
  const waiting = change(f.driver, task, "waiting_user", "Period?");
  f.driver.rememberReplicationInputs(sid, "other", ["unrelated"]);
  f.driver.rememberReplicationInputs(sid, task.id, ["supplement", "supplement"]);
  const restored = f.restart().getGoal(sid)!;
  assert.deepEqual(restored.replication?.supplementIds, ["supplement"]);
  assert.equal(restored.revision, waiting.revision);
});

for (const legacy of [false, true]) {
  test(`resuming from ${legacy ? "legacy messages" : "saved grants"} keeps steered files and roles without exposing hidden history`, async (t) => {
    const f = fixture(t);
    // Real file identities, with no writes to the files or the project.
    const root = import.meta.dirname;
    const file = (name: string, role?: PromptAttachment["replicationRole"]) => ({
      kind: "file" as const,
      id: name,
      name,
      path: join(root, name + ".test.ts"),
      replicationRole: role,
    });
    const old = file("ReplicationGoalRegression", "source");
    const hidden = file("ReplicationSkillStoreRegression", "target");
    const current = file("ReplicationRuntimeRegression");
    const extra = file("ReplicationIntakeRegression", "target");
    const inferred = {
      ...file("ReplicationRehearsalRegression"),
      replicationStructure: { linkedSheets: true, reportObjects: false, multipleSheets: true },
    };
    const visible: MessageRecord = {
      id: learn.inputMessageId,
      role: "user",
      sessionId: sid,
      content: "/replicate",
      thought: "",
      toolCalls: [],
      providerId: null,
      createdAt: new Date().toISOString(),
      attachments: [old],
    };
    const copies = new Map<string, string[]>();
    let duringCopy: ((id: string) => Promise<void>) | undefined;
    const scratch = {
      prepareInputCopies: async (_session: string, id: string, paths: Set<string>) => {
        copies.set(id, [...(copies.get(id) ?? []), ...paths]);
        await duringCopy?.(id);
        return [...paths].map((source) => ({ source, path: join(root, id, basename(source)) }));
      },
      existingFiles: async () => [],
      finish: async (_session: string, id: string) => copies.delete(id),
    };
    const rt = { goalDriver: f.driver, portableRuntimeService: { scratch } } as unknown as MainRuntime;
    const open = (id: string, files: PromptAttachment[], history?: MessageRecord[]) =>
      prepareReplicationTurn(
        rt,
        sid,
        root,
        "/replicate",
        learn,
        (anchor, supplements, currentOnly) =>
          currentReplicationInputs(
            "/replicate",
            files,
            history ?? [],
            new Set([old.path, hidden.path, current.path]),
            anchor,
            supplements,
            currentOnly
          ),
        undefined,
        new AbortController().signal,
        id,
        history
      );
    if (legacy) startReplicationGoal(f.driver, sid, "/replicate", learn);
    else await open(learn.inputMessageId, [old, hidden]);
    const waiting = change(f.driver, f.driver.getGoal(sid)!, "waiting_user", "Which file?");
    copies.clear(); // Track the files handed to this recipient only.
    const turn = await open("second", [current], [visible]);
    const temporary = turn.runId;
    assert.notEqual(waiting.id, temporary);
    await turn.supplement([inferred]);
    await turn.supplement([extra]);
    const paths = turn.paths;
    assert.deepEqual(paths, new Set([current.path, extra.path, inferred.path]));
    const resume = () => turn.resumeWaiting(waiting.id, f.driver.getGoal(sid)!.revision);
    let resumed: Awaited<ReturnType<typeof resume>>;
    if (legacy) resumed = await resume();
    else {
      // An ACP steer can still be preparing copies when the model resumes.
      duringCopy = async (id) => {
        if (id === temporary) resumed = await resume();
      };
      const update = await turn.supplement([{ ...current, replicationRole: "source" }]);
      assert.ok(update.includes(JSON.stringify(join(root, waiting.id, basename(current.path)))), update);
      assert.equal(turn.roles.get(current.path), "source");
    }
    assert.ok(resumed);
    const expected = new Set([old.path, current.path, extra.path, inferred.path]);
    assert.deepEqual(paths, expected);
    assert.deepEqual(new Set(copies.get(waiting.id)), expected);
    assert.ok(!copies.has(temporary));
    assert.equal(turn.roles.get(inferred.path), "target");
    assert.deepEqual(turn.explicitTargets, new Set([extra.path]));
    assert.ok(
      resumed.context.includes(JSON.stringify(extra.path)) &&
        !resumed.context.includes(JSON.stringify(hidden.path))
    );
    const restarted = f.restart();
    assert.equal(restarted.replicationFiles(sid, temporary), undefined);
    const files = restarted.replicationFiles(sid, waiting.id)!;
    assert.equal(files.find((item) => item.path === inferred.path)?.manual, false);
    assert.equal(files.find((item) => item.path === extra.path)?.manual, true);
  });
}

test("switching skills preserves suspended waiting materials, ordinary progress and disarmed restart", (t) => {
  const f = fixture(t);
  const old = f.driver.createGoal(sid, "Investigate").goal!;
  change(f.driver, old, "paused", "Table 2 checked");
  const task = startReplicationGoal(f.driver, sid, "/replay Report", replay);
  assert.ok(task);
  const waiting = change(f.driver, task, "waiting_user", "Which period?");
  const other = startReplicationGoal(f.driver, sid, "/replay Other", { ...replay, skillId: "other" })!;
  assert.notEqual(other.id, waiting.id);
  assert.deepEqual(f.retired, []);
  assert.ok(helpers.hasPendingGoalRun(f.stored(), waiting.id));
  assert.ok(helpers.hasPendingGoalRun(f.stored(), other.id));
  const driver = f.restart();
  assert.equal(driver.onTurnSettled(sid, "completed"), false);
  assert.equal(continuingReplication(driver.getGoal(sid)), undefined);
  driver.clearGoal(sid);
  assert.deepEqual(f.retired, [other.id]);
  const restored = driver.getGoal(sid)!;
  assert.equal(restored.id, waiting.id);
  assert.equal(restored.lastProgressSummary, "Which period?");
  assert.equal(restored.status, "waiting_user");
  assert.deepEqual(continuingReplication(restored), replay);
  assert.equal(driver.onTurnSettled(sid, "completed"), false);
  change(driver, restored, "complete");
  assert.equal(helpers.hasPendingGoalRun(f.stored(), waiting.id), false);
  assert.equal(driver.getGoal(sid)?.id, old.id);
  assert.equal(driver.getGoal(sid)?.lastProgressSummary, "Table 2 checked");
  assert.equal(driver.getGoal(sid)?.activation, "disarmed");
  assert.equal(f.stored()?.suspendedGoals, undefined);
});

test("return to waiting extraction explicitly, retaining an intervening ordinary task until manual resume", (t) => {
  const { driver, retired } = fixture(t);
  const task = startReplicationGoal(driver, sid, "/replicate", learn)!;
  change(driver, task, "waiting_user", "How to offset?");
  const ordinary = driver.createGoal(sid, "Investigate").goal!;
  assert.deepEqual(retired, []);
  const returned = startReplicationGoal(driver, sid, "/replicate", learn)!;
  assert.equal(returned.id, task.id);
  assert.equal(returned.lastProgressSummary, "How to offset?");
  assert.equal(driver.onTurnSettled(sid, "completed"), false);
  driver.clearGoal(sid);
  assert.deepEqual(retired, [task.id]);
  assert.equal(driver.getGoal(sid)?.id, ordinary.id);
  assert.equal(driver.onTurnSettled(sid, "completed"), false);
  driver.clearGoal(sid);
  assert.equal(driver.getGoal(sid), null);
});

test("an ordinary goal still replaces another ordinary goal, and late answers cannot bind to either", (t) => {
  const { driver } = fixture(t);
  driver.createGoal(sid, "Superseded");
  const goal = driver.createGoal(sid, "Current").goal!;
  assert.equal(startReplicationGoal(driver, sid, "Late answer", learn), null);
  change(driver, goal, "complete");
  assert.equal(driver.getGoal(sid)?.id, goal.id);
  driver.clearGoal(sid);
  assert.equal(driver.getGoal(sid), null);
});

test("replication tracks presented files and retires outstanding reminders for the completed run only", () => {
  let runId: string | undefined = "feb";
  const manager = new SessionWorkflowManager({
    replicationRunId: () => runId,
    getPlanMode: () => false,
    setPlanMode: () => {},
    isTurnActive: () => false,
    deliverLateAnswer: () => {},
  });
  const items = [{ id: "check", content: "Check output", status: "in_progress" as const }];
  manager.setTodos(sid, items);
  manager.addPresentedFiles(sid, [
    {
      id: "out",
      path: "/reports/current.xlsx",
      relativePath: "current.xlsx",
      name: "current.xlsx",
      createdAt: Date.now(),
    },
  ]);
  assert.deepEqual(manager.replicationDeliveries(sid, "feb"), ["current.xlsx"]);
  assert.deepEqual(manager.replicationDeliveries(sid, "mar"), []);
  manager.retireReplicationTodos(sid, "jan");
  assert.deepEqual(manager.getSnapshot(sid).todos, items);
  manager.retireReplicationTodos(sid, "feb");
  assert.deepEqual(manager.getSnapshot(sid).todos, []);
  assert.equal(manager.getSnapshot(sid).presentedFiles.length, 1);
  runId = undefined;
  manager.setTodos(sid, items);
  manager.retireReplicationTodos(sid, "feb");
  assert.deepEqual(manager.getSnapshot(sid).todos, items);
});
