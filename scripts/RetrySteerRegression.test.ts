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
