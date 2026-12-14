import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { act } from "react";
import type { PromptAttachment } from "../packages/shared/src/Types.js";
import { mount, note } from "./fixtures/CoreChat.js";

const providerId = "api:sample";
const modelId = "chosen-model";
const prompt = "第二项暂缓，其余按建议处理";
const pin = { signal: "a".repeat(32), scope: 7, revision: 1, position: 1 };
const ref: PromptAttachment = { ...note, brief: pin };

async function staged(t: TestContext, quick = false) {
  const h = await mount(t);
  const overview = h.api.loom2.core.overview;
  h.api.loom2.core.overview = async () => ({
    ...(await overview()),
    brief: { scope: 7, items: [{ matter: "x", id: pin.signal, revision: 1 }] },
  });
  await act(async () => {
    h.app.setSessions((sessions) =>
      sessions.map((s) =>
        s.id === "a"
          ? {
              ...s,
              providerId,
              modelId,
              thoughtLevel: "high",
              linkedActionId: "unrelated",
              loomReferenceEnabled: true,
            }
          : s
      )
    );
    await h.app.loom.refreshLoom2State();
  });
  await act(async () => {
    if (quick) h.app.setQuickAttachments([ref], prompt);
    else h.app.setAttachments([ref], prompt);
  });
  const calls: unknown[][] = [];
  const config: unknown[] = [];
  const create = h.api.sessions.create;
  h.api.sessions.create = async (project: string, ...args: unknown[]) => {
    calls.push([project, ...args]);
    return { ...(await create(project)), providerId };
  };
  Object.assign(h.api.sessions, {
    updateConfig: async (id: string, params: object) => {
      config.push(params);
      return { session: { id, projectId: "p", ...params } };
    },
  });
  assert.equal((quick ? h.app.quickAttachments : h.app.attachments)[0]?.brief?.signal, pin.signal);
  return { h, calls, config };
}

for (const quick of [false, true]) {
  test(
    "Brief review starts a fresh, unlinked session using the displayed API model " +
      (quick ? "(quick)" : "(full)"),
    async (t) => {
      const { h, calls, config } = await staged(t, quick);
      await act(async () => {
        await Promise.all([h.app.actions.handleSend(quick), h.app.actions.handleSend(quick)]);
      });
      assert.deepEqual(calls, [["p", providerId, undefined, "fresh"]]);
      assert.equal(config.length, 1);
      assert.deepEqual(config[0], {
        providerId,
        modelId,
        thoughtLevel: "high",
        modeId: null,
        loomReferenceEnabled: false,
        linkedActionId: null,
      });
      assert.deepEqual(h.sent, [
        { id: "created", text: prompt, attachments: [{ ...ref, name: "脉络事项" }] },
      ]);
      assert.deepEqual(h.targets, [{ projectId: "p", providerId, modelId, scopeRevision: 7 }]);
      assert.equal(h.app.activeSessionId, "created");
      assert.equal(h.app.sessions.find((s) => s.id === "a")?.linkedActionId, "unrelated");
      assert.doesNotMatch(JSON.stringify([...h.storage]), /样本内部|loom2:x/);
    }
  );
}

test("A brief cannot queue behind another session's reply or silently lose the draft", async (t) => {
  const { h, calls } = await staged(t);
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  assert.equal(h.app.chatMemory.activeQueuedItems.length, 0);
  await act(async () => h.emit({ type: "turn_released", sessionId: "a" }));
  assert.equal(h.sent.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(h.app.attachments[0]?.brief?.signal, pin.signal);
  await act(async () => h.app.actions.handleSend());
  assert.equal(h.sent.at(0)?.text, prompt);
  assert.equal(h.sent.at(0)?.id, "created");
});

test("A fallback to the current conversation is refused before reconfiguration", async (t) => {
  const { h, config } = await staged(t);
  const create = h.api.sessions.create;
  h.api.sessions.create = async (id) => ({ ...(await create(id)), id: "a" });
  await act(async () => h.app.actions.handleSend());
  assert.equal(config.length, 0);
  assert.equal(h.app.activeSessionId, "a");
  assert.deepEqual(h.sent, []);
  assert.equal(h.app.attachments[0]?.brief?.signal, pin.signal);
});

for (const loss of ["authorization", "session"]) {
  test("Late session creation cannot send after a change to " + loss, async (t) => {
    const { h } = await staged(t);
    const created = await h.api.sessions.create("p");
    let finish!: () => void;
    h.api.sessions.create = () =>
      new Promise((resolve) => {
        finish = () => resolve(created);
      });
    let sending!: Promise<void>;
    await act(async () => {
      sending = h.app.actions.handleSend();
    });
    if (loss === "authorization") {
      h.access.enabled = false;
      await act(async () => h.app.loom.refreshLoom2State());
    } else await act(async () => h.app.setActiveSessionId("b"));
    await act(async () => {
      finish();
      await sending;
    });
    assert.deepEqual(h.sent, []);
    assert.equal(h.app.activeSessionId, loss === "authorization" ? "a" : "b");
  });
}
