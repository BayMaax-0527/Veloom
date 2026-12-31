import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import { startReplicationGoal } from "../apps/desktop/src/ReplicationPrompt.js";
import assert from "node:assert/strict";
import test from "node:test";
import { TurnInbox } from "../packages/acp-gateway/src/TurnInbox.js";
import { USER_STEER_MESSAGE_BLOCK_ID } from "../packages/shared/src/Types.js";
import { executeChatTurn, setup, transport } from "./fixtures/DialogHarness.js";

function stream(content: string) {
  return new Response(
    "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\ndata: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } }
  );
}

for (const mode of ["retry", "branch", "stop", "error", "changed"]) {
  test(`Direct ${mode} keeps steering and the replaced turn in the same transaction`, async (t) => {
    const { session, db, runtime } = setup(t);
    const rt = runtime as unknown as Parameters<typeof executeChatTurn>[0];
    const prompt = "梳理本周发货计划";
    assert.ok((await executeChatTurn(rt, session.id, prompt, [])).ok);
    const original = db.listMessages(session.id);
    const id =
      mode === "branch"
        ? db.forkSessionForModelRetry({
            sessionId: session.id,
            messageId: original[0]!.id,
            target: { providerId: session.providerId, modelId: "other" },
            targetLabel: "other",
          }).session.id
        : session.id;
    const messages = db.listMessages(id);
    const inbox = new TurnInbox();
    runtime.turnInboxes.set(id, inbox);
    const requests: string[] = [];
    const corrections = ["改为星期五 BAY-3802", "送达二号库 BAY-5901"];
    transport.send = async (_url, init) => {
      requests.push(String(init?.body));
      if (requests.length === 1) inbox.steer(corrections[0]!, "user");
      if (requests.length === 2) {
        assert.deepEqual(db.listMessages(id), messages);
        if (mode === "stop") rt.activeTurns.get(id)?.abort();
        if (mode === "error") return new Response("invalid", { status: 400 });
        if (mode === "changed") db.addMessage({ sessionId: id, role: "user", content: "later" });
        if (mode === "retry" || mode === "branch") inbox.steer(corrections[1]!, "user");
      }
      return stream("回复" + requests.length);
    };
    const res = await executeChatTurn(rt, id, prompt, [], {
      messages,
      fromIndex: 0,
      appendToExistingAnchor: mode === "branch",
    });
    const saved = db.listMessages(id);
    const committed = runtime.events.filter((e) => e === "turn_steer_committed");
    assert.match(requests[1]!, /BAY-3802/);
    if (mode === "stop" || mode === "error" || mode === "changed") {
      assert.equal(res.ok, false);
      assert.deepEqual(saved.slice(0, original.length), original);
      assert.deepEqual(
        saved.slice(original.length).map((m) => m.content),
        mode === "changed" ? ["later"] : []
      );
      assert.equal(committed.length, 0);
      if (mode === "changed") {
        assert.deepEqual(inbox.snapshot(), { nextStep: [], nextTurn: [] });
        assert.ok((await executeChatTurn(rt, id, "继续", [])).ok);
        assert.doesNotMatch(requests.at(-1)!, /BAY-3802/);
      }
      return;
    }
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(
      saved.map((m) => [m.role, m.content]),
      [
        ["user", prompt],
        ["assistant", "回复1"],
        ["user", corrections[0]],
        ["assistant", "回复2"],
        ["user", corrections[1]],
        ["assistant", "回复3"],
      ]
    );
    assert.equal(committed.length, 2);
    for (const i of [2, 4]) assert.equal(saved[i]?.blocks?.[0]?.id, USER_STEER_MESSAGE_BLOCK_ID);
    if (mode === "branch") {
      assert.equal(saved[0]!.id, messages[0]!.id);
      assert.deepEqual(db.listMessages(session.id), original);
    }
    assert.deepEqual(inbox.snapshot(), { nextStep: [], nextTurn: [] });
    assert.ok((await executeChatTurn(rt, id, "继续", [])).ok);
    for (const code of ["BAY-3802", "BAY-5901"]) assert.equal(requests.at(-1)!.split(code).length, 2);
  });
}

const monthly = { name: "集团 月报", selectedSkillId: "beforeRename" };
const text = "/replay 集团 月报 按本期计算";
for (const acp of [false, true]) {
  test(`${acp ? "ACP" : "Direct"} replay retains its selected identity through SQLite retries until the skill name is edited`, async (t) => {
    const { session, db, runtime, requests, entry } = setup(t, acp);
    if (acp) {
      const send = entry.client.prompt;
      entry.client.prompt = async (blocks) => {
        Object.assign(entry, { currentBlocks: [{ id: "reply", type: "text", text: "本期汇总" }] });
        return send(blocks);
      };
    }
    const rt = runtime as unknown as Parameters<typeof executeChatTurn>[0];
    Object.assign(runtime.configStore, {
      listSkills: async () =>
        ["集团 月报", "季度 统计"].map((name) => ({
          name,
          kind: "replication",
          managedPersonalId: "replacement-" + name,
        })),
    });
    const seen: (string | undefined)[] = [];
    transport.loadSkills = (options) => seen.push(options.selectedSkillId);
    const sent = await executeChatTurn(rt, session.id, text, [], undefined, undefined, undefined, undefined, {
      replay: monthly,
    });
    assert.equal(sent.ok, true, sent.error);
    assert.deepEqual(seen, ["beforeRename"]);
    for (const edit of [text + "，改为万元", "/replay 季度 统计 按本期计算", "普通消息"]) {
      const messages = db.listMessages(session.id);
      const result = await executeChatTurn(rt, session.id, edit, [], { messages, fromIndex: 0 });
      assert.equal(result.ok, true, result.error);
    }
    assert.deepEqual(seen, ["beforeRename", "beforeRename", "replacement-季度 统计", undefined]);
    for (const req of requests) assert.doesNotMatch(req.body, /beforeRename/);
  });
}

test("the queued command starts once with its original ID and the prior unfinished goal survives", async (t) => {
  const { session, db, runtime } = setup(t);
  const rt = runtime as unknown as Parameters<typeof executeChatTurn>[0];
  const sid = session.id;
  const inbox = new TurnInbox();
  runtime.turnInboxes.set(sid, inbox);
  const driver = new GoalDriver({
    getInbox: () => inbox,
    getPersistedGoal: () => null,
    setPersistedGoal: () => {},
  });
  t.after(() => driver.disposeAll());
  Object.assign(runtime, { goalDriver: driver });
  const original = driver.createGoal(sid, "Original task", 10, { initialRoundCount: 1 }).goal!;
  const item = inbox.followup(text, "user", undefined, monthly);
  assert.equal(inbox.hasNextStep, false);
  const updated = text + "，同时分析环比";
  inbox.replace(item.id, updated);
  const seen: (string | undefined)[] = [];
  transport.loadSkills = ({ selectedSkillId }) => {
    seen.push(selectedSkillId);
    const task = startReplicationGoal(driver, sid, updated, { mode: "replay", skillId: selectedSkillId });
    assert.ok(task && task.id !== original.id);
    assert.equal(driver.updateGoal(sid, { status: "complete", expectedRevision: task.revision }).ok, true);
  };
  const { queuedFollowupRunner } = await import("../apps/desktop/src/MainTurnExecution.js");
  const drain = queuedFollowupRunner(rt, sid);
  const { handleTurnSettledAutomation } = await import("../apps/desktop/src/MainTurnHelpers.js");
  const result = await new Promise<{ ok: boolean; error?: string }>((resolve, reject) => {
    const drained = handleTurnSettledAutomation(rt, sid, "completed", false, (message, attachments, opts) => {
      const run = drain(message, attachments, opts);
      run.then(resolve, reject);
      return run;
    });
    assert.equal(drained, true);
  });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(seen, ["beforeRename"]);
  assert.equal(db.listMessages(sid)[0]?.content, updated);
  assert.equal(inbox.hasPending, false);
  assert.equal(driver.getGoal(sid)?.id, original.id);
  assert.equal(driver.getGoal(sid)?.activation, "disarmed");
  const next = inbox.followup(text, "user", undefined, monthly);
  assert.equal(inbox.replace(next.id, "/replay 新技能")?.replay, undefined);
});

test("strict IPC parsing preserves replay IDs through both composer surfaces and the queue", async () => {
  const { DEFAULT_IPC_ARGS_SCHEMAS: schemas } = await import("../apps/desktop/src/IpcSchemas.js");
  for (const [channel, args] of [
    [
      "veloom:chat:send",
      ["s", text, undefined, undefined, undefined, undefined, { privacyProtected: true, replay: monthly }],
    ],
    ["veloom:agent:queueFollowup", ["s", text, undefined, monthly]],
    ["veloom:loomi:chat", [text, "work", { selectedSkillId: "beforeRename" }]],
  ] as const) {
    assert.deepEqual(schemas[channel].parse(args), args);
  }
});
