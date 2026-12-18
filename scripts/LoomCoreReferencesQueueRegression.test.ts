import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ComposerFollowUpQueue } from "../packages/ui/src/components/ComposerFollowUpQueue.js";
import { doc, file, mount, noop, note } from "./fixtures/CoreChat.js";

type Chat = Awaited<ReturnType<typeof mount>>;
const written = "  手写且待核\n\n  保留空白  ";
const generic = "请结合所选脉络，梳理下一步。";
const expected = { projectId: "p", providerId: "antigravity", modelId: null, scopeRevision: 7 };

async function queue(h: Chat) {
  await act(async () => {
    h.app.setInput(written);
    h.app.setAttachments([note, file]);
  });
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  return h.app.chatMemory.activeQueuedItems[0];
}
const release = (h: Chat) => act(async () => h.emit({ type: "turn_released", sessionId: "a" }));

async function declineLater(h: Chat, inline = false) {
  await act(async () => {
    if (inline) {
      h.app.setQuickInput(written);
      h.app.setQuickSources([{ kind: "loom", label: doc.title, text: doc.body, reference: note }]);
    } else {
      h.app.setInput(written);
      h.app.setAttachments([note]);
    }
  });
  let fail!: () => void;
  h.api.chat.send = () =>
    new Promise((resolve) => {
      fail = () => resolve({ ok: false });
    });
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.app.actions.handleSend(inline);
  });
  return () =>
    act(async () => {
      fail();
      await pending;
    });
}

test("An IPC rejection retires a queued matter even after a later ordinary turn", async (t) => {
  const h = await mount(t);
  await queue(h);
  const original = h.api.chat.send;
  h.api.chat.send = async (...args) => {
    await original(...args);
    return { ok: false };
  };
  await release(h);
  h.api.chat.send = original;
  await act(async () => h.app.setInput("普通问候"));
  await act(async () => h.app.actions.handleSend());
  await release(h);
  assert.deepEqual(
    h.sent.map((x) => x.text),
    [written.trim(), "普通问候"]
  );
  assert.deepEqual(h.targets, [expected, undefined]);
  const [review] = h.app.chatMemory.activeQueuedItems;
  assert.deepEqual(review.attachments, [file]);
  const markup = renderToStaticMarkup(
    createElement(ComposerFollowUpQueue, { items: [review], onEdit: noop, onRemove: noop })
  );
  assert.match(markup, /重新选择 Loomi/);
  assert.doesNotMatch(markup, /将依次自动发送/);
  await act(async () => h.app.chatMemory.editQueuedFollowUp(review));
  assert.equal(h.app.input, written);
  assert.deepEqual(h.app.attachments, [file]);
});

for (const cause of ["revoked", "access changed", "disabled", "model changed"]) {
  test("A queued matter cannot resume after " + cause + " even with the same ID", async (t) => {
    const h = await mount(t);
    const old = await queue(h);
    await act(async () => h.app.setActiveSessionId("b"));
    if (cause === "revoked") h.docs.length = 0;
    if (cause === "access changed") h.access.revision++;
    if (cause === "disabled") h.access.enabled = false;
    if (cause === "model changed") {
      await act(async () =>
        h.app.setSessions((prev) => prev.map((s) => (s.id === "a" ? { ...s, modelId: "other" } : s)))
      );
    }
    await act(async () => h.app.loom.refreshLoom2State());
    h.docs[0] = { ...doc, revision: 3, title: "同号的新事项" };
    h.access.enabled = true;
    await act(async () => h.app.loom.refreshLoom2State());
    await release(h);
    assert.deepEqual(h.sent, []);
    assert.equal(h.app.chatMemory.activeQueuedItems.length, 0);
    await act(async () => h.app.setActiveSessionId("a"));
    await act(async () => h.app.chatMemory.editQueuedFollowUp(old));
    assert.deepEqual(h.app.attachments, []);
    const [review] = h.app.chatMemory.activeQueuedItems;
    assert.deepEqual(review.attachments, [file]);
    await act(async () => h.app.chatMemory.editQueuedFollowUp(review));
    assert.equal(h.app.input, written);
    assert.deepEqual(h.app.attachments, [file]);
    assert.doesNotMatch(JSON.stringify([...h.storage]), /样本内部|loom2:x|同号的新事项/);
  });
}

test("A paused automatic suggestion keeps neither its words nor an ID and never stalls later valid items", async (t) => {
  const h = await mount(t);
  await act(async () => h.app.insertChatPrompt(generic, note));
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  h.access.revision++;
  await act(async () => h.app.loom.refreshLoom2State());
  await act(async () => h.app.setInput("只发送这一条"));
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  await release(h);
  assert.deepEqual(
    h.sent.map((item) => item.text),
    ["只发送这一条"]
  );
  assert.doesNotMatch(JSON.stringify(h.app.chatMemory.activeQueuedItems), /请结合所选脉络|loom2:x|样本内部/);
});

for (const inline of [false, true]) {
  for (const change of ["session", "project"]) {
    test(
      (inline ? "Quick" : "Main") +
        " rejection restores exact writing to its owner after a " +
        change +
        " switch",
      async (t) => {
        const h = await mount(t);
        const reject = await declineLater(h, inline);
        const read = () => (inline ? h.app.quickInput : h.app.input);
        const write = (value: string) => (inline ? h.app.setQuickInput(value) : h.app.setInput(value));
        const away = () =>
          act(async () => {
            if (change === "session") h.app.setActiveSessionId("b");
            else h.app.setActiveProjectId("q");
          });
        await away();
        await act(async () => write("其他会话中写的"));
        await reject();
        assert.equal(read(), "其他会话中写的");
        assert.equal(h.app.chatMemory.activeQueuedItems.length, 0);
        await act(async () => {
          if (change === "session") h.app.setActiveSessionId("a");
          else {
            h.app.pendingJumpSessionIdRef.current = "a";
            h.app.setActiveProjectId("p");
          }
        });
        assert.equal(read(), written);
        assert.equal(h.app.attachments.length + h.app.quickAttachments.length + h.app.quickSources.length, 0);
        assert.doesNotMatch(JSON.stringify([...h.storage]), /样本内部|loom2:x/);
        await away();
        assert.equal(read(), "其他会话中写的");
      }
    );
  }
}

test("A rejected request cannot attach to or overwrite later user input", async (t) => {
  const h = await mount(t);
  const reject = await declineLater(h);
  await act(async () => h.app.setInput("后来写的"));
  await reject();
  assert.equal(h.app.input, "后来写的");
  assert.deepEqual(h.app.attachments, []);
  const [held] = h.app.chatMemory.activeQueuedItems;
  assert.equal(held.text, written);
  assert.deepEqual(held.attachments, []);
  await release(h);
  assert.equal(h.app.chatMemory.activeQueuedItems.length, 1);
  await act(async () => h.app.chatMemory.editQueuedFollowUp(held));
  assert.equal(h.app.input, "后来写的\n" + written);
});

test("An authorization lost and restored in flight never revives the old selection", async (t) => {
  const h = await mount(t);
  const reject = await declineLater(h);
  h.docs.length = 0;
  await act(async () => h.app.loom.refreshLoom2State());
  h.docs.push(doc);
  await act(async () => h.app.loom.refreshLoom2State());
  await reject();
  assert.equal(h.app.input, written);
  assert.deepEqual(h.app.attachments, []);
});

test("An authorization change retires inactive drafts and stale callbacks even if the ID remains visible", async (t) => {
  const h = await mount(t);
  await act(async () => h.app.insertChatPrompt(generic, note));
  const old = h.app;
  await act(async () => h.app.setActiveSessionId("b"));
  h.access.revision++;
  await act(async () => h.app.loom.refreshLoom2State());
  await act(async () => h.app.setActiveSessionId("a"));
  await act(async () => {
    old.chatMemory.enqueueFollowUp();
    await old.actions.handleSend();
  });
  assert.equal(h.app.input, "");
  assert.deepEqual(h.app.attachments, []);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.app.chatMemory.activeQueuedItems, []);
});

test("Queued, main, quick and newly created sessions bind the selected provider, model and authorization", async (t) => {
  const h = await mount(t);
  await queue(h);
  await release(h);
  await act(async () =>
    h.app.setSessions((prev) => prev.map((s) => (s.id === "a" ? { ...s, modelId: "chosen" } : s)))
  );
  await act(async () => h.app.insertChatPrompt(generic, note));
  await act(async () => h.app.actions.handleSend());
  await act(async () => {
    h.app.setQuickInput("快捷");
    h.app.setQuickAttachments([note]);
  });
  await act(async () => h.app.actions.handleSend(true));
  await act(async () => h.app.setActiveSessionId(null));
  await act(async () => h.app.insertChatPrompt(generic, note));
  await act(async () => h.app.actions.handleSend());
  assert.deepEqual(h.targets, [
    expected,
    { ...expected, modelId: "chosen" },
    { ...expected, modelId: "chosen" },
    expected,
  ]);
});

test("A late fork from another project cannot replace the active destination of a matter", async (t) => {
  const h = await mount(t);
  const fork = await h.api.sessions.forkFromMessage();
  const list = h.api.sessions.list;
  h.api.sessions.list = async (id) => (id === "p" ? [...(await list(id)), fork] : list(id));
  let complete!: () => void;
  h.api.sessions.forkFromMessage = () =>
    new Promise((resolve) => {
      complete = () => resolve(fork);
    });
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.app.actions.handleForkFromMessage("m");
  });
  await act(async () => h.app.setActiveProjectId("q"));
  await act(async () => {
    complete();
    await pending;
  });
  await act(async () => h.app.insertChatPrompt(generic, note));
  await act(async () => h.app.actions.handleSend());
  assert.deepEqual(
    h.sent.map((x) => x.id),
    ["c"]
  );
  assert.equal(h.app.activeProjectId, "q");
  assert.equal(h.app.activeSession?.projectId, "q");
});

test("The visible engine default is bound for a null-model session and the queue", async (t) => {
  const h = await mount(t);
  const loadConfig = () =>
    act(async () =>
      h.emit({
        type: "config_updated",
        sessionId: "a",
        config: {
          providerId: "antigravity",
          currentModelId: "default-model",
          modelConfigId: null,
          models: [],
          thoughtConfigId: null,
          currentThoughtLevel: null,
          thoughtLevels: [],
        },
      })
    );
  await loadConfig();
  await queue(h);
  await act(async () => h.app.setActiveSessionId("b"));
  await release(h);
  await act(async () => h.app.setActiveSessionId("a"));
  await loadConfig();
  assert.equal(h.app.currentProviderConfig?.currentModelId, "default-model");
  await act(async () => h.app.insertChatPrompt(generic, note));
  await act(async () => h.app.actions.handleSend());
  assert.deepEqual(
    h.targets,
    [1, 2].map(() => ({ ...expected, modelId: "default-model" }))
  );
});

test("A failed matter with an ordinary attachment cannot copy the file to another project", async (t) => {
  const h = await mount(t);
  await act(async () => {
    h.app.setInput(written);
    h.app.setAttachments([note, file]);
  });
  h.api.chat.send = async () => ({ ok: false });
  await act(async () => h.app.actions.handleSend());
  assert.equal(h.app.attachments.length, 2);
  await act(async () => h.app.setActiveProjectId("q"));
  assert.equal(h.app.input, "");
  assert.equal(h.app.attachments.length, 0);
  h.app.pendingJumpSessionIdRef.current = "a";
  await act(async () => h.app.setActiveProjectId("p"));
  assert.equal(h.app.input, written);
  assert.deepEqual(
    h.app.attachments.map((a) => a.id),
    [note.id, file.id]
  );
});

test("A delayed session creation cannot erase writing added before IPC", async (t) => {
  const h = await mount(t);
  await act(async () => h.app.setActiveSessionId(null));
  await act(async () => {
    h.app.setInput(written);
    h.app.setAttachments([note]);
  });
  const created = await h.api.sessions.create("p");
  let create!: () => void;
  h.api.sessions.create = () =>
    new Promise((resolve) => {
      create = () => resolve(created);
    });
  let pending!: Promise<void>;
  h.api.chat.send = async () => ({ ok: false });
  await act(async () => {
    pending = h.app.actions.handleSend();
  });
  await act(async () => h.app.setInput("新写的要求"));
  await act(async () => {
    create();
    await pending;
  });
  assert.equal(h.app.input, written);
  await act(async () => h.app.setActiveSessionId(null));
  assert.equal(h.app.input, "新写的要求");
});

test("Queued failures after turn_started are never shown as pending drafts", async (t) => {
  const h = await mount(t);
  await queue(h);
  h.api.chat.send = async () => {
    h.emit({ type: "turn_started", sessionId: "a", providerId: "antigravity", startedAt: Date.now() });
    return { ok: false };
  };
  await release(h);
  assert.equal(h.app.chatMemory.activeQueuedItems.length, 0);
  assert.equal(h.app.input, "");
});

test("An invalid scope revision never grants a direct or a queued selection", async (t) => {
  const h = await mount(t);
  h.access.revision = -1;
  await act(async () => h.app.loom.refreshLoom2State());
  await act(async () => h.app.insertChatPrompt(generic, note));
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  await release(h);
  await act(async () => h.app.insertChatPrompt(generic, note));
  await act(async () => h.app.actions.handleSend());
  assert.deepEqual(h.sent, []);
  assert.equal(h.app.attachments.length, 0);
});

test("A preflight refusal rechecks a revoked grant even before the renderer notification arrives", async (t) => {
  const h = await mount(t);
  await act(async () => h.app.insertChatPrompt(generic, note));
  h.api.chat.send = async () => {
    h.docs.length = 0;
    h.access.revision++;
    return { ok: false };
  };
  await act(async () => h.app.actions.handleSend());
  assert.equal(h.app.input, "");
  assert.equal(h.app.attachments.length, 0);
});

test("The preload bridge passes a target only on explicit matter sends", async () => {
  const fixture =
    "data:text/javascript," +
    encodeURIComponent(`
    export let api;
    export const calls = [];
    export const contextBridge = { exposeInMainWorld: (_key, value) => { api = value; } };
    export const webUtils = {}, ipcRenderer = { invoke: async (...args) => calls.push(args) };
  `);
  const hooks = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { url: fixture, shortCircuit: true } : next(name, context);
    },
  });
  try {
    await import("../apps/desktop/src/Preload.js");
    const { api, calls } = (await import(fixture)) as { api: typeof window.veloom; calls: unknown[][] };
    await api.chat.send("a", written, [note], expected);
    await api.chat.send("b", "普通消息", [file]);
    assert.deepEqual(calls, [
      ["veloom:chat:send", "a", written, [note], expected],
      ["veloom:chat:send", "b", "普通消息", [file]],
    ]);
  } finally {
    hooks.deregister();
  }
});

test("The project switch does not replace a non-first conversation with the prior project's session ID", async (t) => {
  const h = await mount(t);
  await act(async () => h.app.setActiveSessionId("b"));
  const reject = await declineLater(h);
  await act(async () => h.app.setActiveProjectId("q"));
  await reject();
  await act(async () => h.app.setActiveProjectId("p"));
  assert.equal(h.app.activeSessionId, "b");
  assert.equal(h.app.input, written);
  assert.equal(h.app.attachments.length, 0);
  await act(async () => h.app.setActiveProjectId("q"));
  assert.equal(h.app.activeSessionId, "c");
  assert.equal(h.app.input, "");
});
test("A queued reference keeps the selected API instance until release, unrelated changes do not pause it", async (t) => {
  const h = await mount(t);
  const update = async (mine: string, other: string) => {
    Object.assign(h.access, { chatInstances: { "api:test": mine, "api:other": other } });
    await act(async () => h.app.loom.refreshLoom2State());
  };
  await act(async () =>
    h.app.setSessions((s) => s.map((v) => (v.id === "a" ? { ...v, providerId: "api:test" } : v)))
  );
  await update("first", "x");
  await queue(h);
  await update("first", "y");
  await release(h);
  assert.equal(h.targets[0]?.instanceId, "first");
  await queue(h);
  await update("second", "y");
  await release(h);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.app.chatMemory.activeQueuedItems[0].attachments, [file]);
});
