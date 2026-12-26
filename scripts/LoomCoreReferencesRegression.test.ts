import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WelcomeQuickPill } from "../packages/ui/src/components/ChatWelcomeModel.js";
import { buildApiChatHistory } from "../apps/desktop/src/ChatImageHistory.js";
import { generateApiAutoSessionTitle } from "../apps/desktop/src/SessionAutoTitle.js";
import type { MessageRecord, PromptAttachment } from "../packages/shared/src/Types.js";
import { addReference } from "../packages/ui/src/app/AppTypes.js";

import { mount, noop, doc, note, file, AppRightPaneHost, ChatWelcomeHero } from "./fixtures/CoreChat.js";

test("Draft matter citations stay with their chat in both composers, including project restoration", async (t) => {
  const h = await mount(t);
  await act(async () => {
    h.app.setAttachments((prev) => addReference([...prev, file], note));
    h.app.setQuickAttachments([note]);
    h.app.setQuickSources([{ label: doc.title, kind: "loom", reference: note, text: "请梳理" }]);
  });
  assert.equal(h.app.attachments[1].id, note.id);
  await act(async () => h.app.setActiveSessionId("b"));
  // A new owner never inherits a file. B can explicitly select the same document.
  assert.deepEqual([...h.app.attachments], []);
  await act(async () => h.app.setAttachments([file]));
  assert.deepEqual([...h.app.attachments], [file]);
  assert.deepEqual([...h.app.quickAttachments], []);
  assert.deepEqual([...h.app.quickSources], []);
  await act(async () => h.app.setInput("继续"));
  await act(async () => h.app.actions.handleSend());
  assert.deepEqual(h.sent, [{ id: "b", text: "继续", attachments: [file] }]);
  await act(async () => h.app.setActiveSessionId("a"));
  assert.deepEqual(h.app.attachments[0], file);
  assert.equal(h.app.attachments[1].id, note.id);
  assert.equal(h.app.quickAttachments[0].id, note.id);
  await act(async () => h.app.setActiveProjectId("q"));
  assert.equal(h.app.activeSessionId, "c");
  assert.deepEqual([...h.app.quickAttachments], []);
  h.app.pendingJumpSessionIdRef.current = "b";
  await act(async () => h.app.setActiveProjectId("p"));
  assert.equal(h.app.activeSessionId, "b");
  assert.deepEqual([...h.app.attachments], []);
  assert.deepEqual([...h.app.quickAttachments], []);
  await act(async () => h.app.setActiveSessionId("a"));
  assert.deepEqual(h.app.attachments[0], file);
  assert.equal(h.app.attachments[1].id, note.id);
  assert.equal(h.app.quickAttachments[0].id, note.id);
  assert.doesNotMatch(JSON.stringify([...h.storage]), /样本内部|loom2:x/);
});

test("API history does not replay matter labels from the user's original attachment", async () => {
  const message = {
    id: "1",
    sessionId: "a",
    content: "保留用户原话",
    role: "user",
    providerId: null,
    thought: "",
    toolCalls: [],
    createdAt: "2026-12-10",
    attachments: [note, file],
  } satisfies MessageRecord;
  const history = await buildApiChatHistory([message], (m) => m.attachments ?? [], {
    projectRoot: "/sample",
    authorizedLocalPaths: new Set(),
    assertInsideProject: async () => {
      throw new Error("unexpected file access");
    },
  });
  assert.match(history[0].content, /保留用户原话/);
  assert.match(history[0].content, /普通文档/);
  assert.doesNotMatch(history[0].content, /样本内部|loom2:x/);
  assert.equal(message.attachments[0].name, doc.title);
});

test("API title generation does not send matter labels as file names", async () => {
  let body = "";
  await generateApiAutoSessionTitle({
    profile: {
      id: "sample",
      protocol: "openai-compatible",
      enabled: true,
      name: "sample",
      models: ["test"],
      defaultModel: "test",
      baseUrl: "https://example.invalid/v1",
      apiKey: "fixture",
    },
    modelId: "test",
    userText: "保留用户原话",
    assistantText: doc.title,
    attachments: [note, file],
    fetchImpl: async (_url, init) => {
      body = String(init?.body);
      return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  assert.match(body, /保留用户原话/);
  assert.match(body, /普通文档/);
  assert.doesNotMatch(body, /样本内部|loom2:x/);
});

// Exercise production turn assembly, retry and SQLite writes with the model transport,
// OS services, disk discovery and ACP process replaced by in-memory test doubles.
async function turns() {
  const fixture =
    "data:text/javascript," +
    encodeURIComponent(`
    export const requests = [];
    export const transport = { send: undefined, connect: undefined };
    export const electronFetch = (_url, init) => {
      requests.push(init.body);
      return transport.send();
    };
    export const no = () => {}, clearTurnPermissions = no, closeLiveSession = no, emitStage = no,
      assertInsideProject = no, markAppWritten = no, sendEvent = no, showDesktopNotification = no,
      syncNewDraftsFromDisk = no, sendAppNavigate = no, requestDirectPermission = no;
    export const loadSkillContext = async () => ({ skills: [], prompt: "" });
    export const buildApiWorkspaceToolset = async () => ({
      tools: [], getTools: () => [], executeTool: no, dispose: async () => {}, mcpWarnings: [],
    });
    export const compactSessionHistory = async () => ({ ok: false, compactedCount: 0 });
    export const ensureLiveSession = async () => {
      transport.connect?.();
      return { providerId: "antigravity", turnWrittenFiles: new Set(), nativeCommands: new Set(),
        client: { prompt: async blocks => { requests.push(JSON.stringify(blocks)); return { stopReason: "stop" }; } } };
    };
    export const extractAcpPromptUsage = () => ({});
    export const getOrCreateTurnInbox = (rt, sessionId) => {
      if (!rt.turnInboxes) rt.turnInboxes = new Map();
      let inbox = rt.turnInboxes.get(sessionId);
      if (!inbox) {
        inbox = {
          hasNextStep: false,
          hasNextTurn: false,
          hasPending: false,
          snapshot: () => ({ nextStep: [], nextTurn: [] }),
          claimStep: () => [],
          claimTurn: () => null,
          returnClaims: () => [],
          settleClaims: () => {},
          steer: () => {},
          inject: () => {},
          followup: () => {},
          remove: () => false,
          clear: () => {},
        };
        rt.turnInboxes.set(sessionId, inbox);
      }
      return inbox;
    };
    export const syncLiveAcpSessionForPlanMode = async () => {};
    export const resolveSystemProxyActive = async () => false;
  `);
  const mocks = new Set([
    "./MainRuntime.js",
    "./MainRuntimeSystem.js",
    "./MainWindow.js",
    "./MainAcpConfig.js",
    "./MainAcpSession.js",
    "./SkillContext.js",
    "./WorkspaceTools.js",
    "./SettingsSystemIpc.js",
  ]);
  const hooks = registerHooks({
    resolve(name, context, next) {
      return mocks.has(name) ? { url: fixture, shortCircuit: true } : next(name, context);
    },
  });
  try {
    const { executeChatTurn } = await import("../apps/desktop/src/MainTurnExecution.js");
    const { VeloomDatabase } = await import("../apps/desktop/src/Database.js");
    const { requests, transport } = (await import(fixture)) as {
      requests: string[];
      transport: { send: () => Response; connect?: () => void };
    };
    return function prepare(t: TestContext, useAcp = false) {
      requests.length = 0;
      transport.connect = undefined;
      transport.send = () =>
        new Response('data: {"choices":[{"delta":{"content":"完成"}}]}\n\ndata: [DONE]\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      const db = new VeloomDatabase(":memory:");
      t.after(() => db.close());
      const project = db.upsertProject("Fixture", "/fixture");
      const session = db.createSession(project.id, useAcp ? "antigravity" : "api:sample", "测试");
      const documents = [{ ...doc }];
      const runtime = {
        db,
        sessionConfigUpdates: new Map(),
        activeTurns: new Map(),
        turnInboxes: new Map(),
        autoTitleEligibleSessions: new Set(),
        extensionConnections: new AbortController(),
        canvasRuntimeDir: "/sample",
        draftsDir: "/sample",
        authorizedChatLocalPaths: new Set(),
        cachedPreferences: { notifications: {} },
        configStore: {
          listApiProfiles: async () => [
            {
              id: "sample",
              name: "Fixture",
              protocol: "openai-compatible",
              apiKey: "fixture",
              enabled: true,
              baseUrl: "https://example.invalid/v1",
              defaultModel: "test",
              models: ["test"],
            },
          ],
          getPermissionPolicy: async () => ({}),
        },
        loomCore: { documents: async () => structuredClone(documents) },
      };
      const rt = runtime as unknown as Parameters<typeof executeChatTurn>[0];
      return {
        db,
        session,
        requests,
        documents,
        transport,
        runtime,
        send: (items: PromptAttachment[], text = "我的问题") => executeChatTurn(rt, session.id, text, items),
        retry: (messages: MessageRecord[], fromIndex: number) =>
          executeChatTurn(rt, session.id, messages[fromIndex].content, undefined, { messages, fromIndex }),
      };
    };
  } finally {
    hooks.deregister();
  }
}
const prepare = await turns();

test("A revoked queued reference is rejected before any user record, title or model call", async (t) => {
  const h = prepare(t);
  h.documents.length = 0;
  const result = await h.send([note], "");
  assert.match(result.error ?? "", /依据已变化/);
  assert.equal(h.requests.length, 0);
  assert.deepEqual(h.db.listMessages(h.session.id), []);
});

test("An API context-overflow retry cannot reuse the prior authorized body after revocation", async (t) => {
  const h = prepare(t);
  h.db.addMessage({ sessionId: h.session.id, role: "user", content: "前一轮" });
  h.db.addMessage({ sessionId: h.session.id, role: "assistant", content: "前一轮答复" });
  h.transport.send = () => {
    h.documents.length = 0;
    return Response.json({ error: { message: "context_length_exceeded" } }, { status: 400 });
  };
  const result = await h.send([note]);
  assert.match(h.requests[0], /样本内部正文/);
  assert.equal(h.requests.length, 1);
  assert.match(result.error ?? "", /依据已变化/);
});

test("ACP checks again after establishing the connection and cannot send an outdated selection", async (t) => {
  const h = prepare(t, true);
  h.transport.connect = () => {
    h.documents.length = 0;
  };
  const result = await h.send([{ ...note, previewText: "伪造缓存" }]);
  assert.match(result.error ?? "", /依据已变化/);
  assert.equal(h.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(h.db.listMessages(h.session.id)), /样本内部|伪造缓存/);
});

for (const inline of [false, true]) {
  test(
    (inline ? "Quick" : "Main") + " explicit first send survives session creation without reviving the draft",
    async (t) => {
      const h = await mount(t);
      await act(async () => h.app.setActiveSessionId(null));
      await act(async () => {
        const forged = { ...note, name: "缓存旧标题", previewText: "旧内容", path: "/do/not/open" };
        if (inline) {
          h.app.setQuickSources([
            { kind: "loom", reference: forged, label: "缓存旧标题", text: "缓存旧正文" },
          ]);
          h.app.setQuickInput("我写的文字");
        } else {
          h.app.setAttachments([forged]);
          h.app.setInput("我写的文字");
        }
      });
      assert.equal(inline ? h.app.quickSources[0].label : h.app.attachments[0].name, doc.title);
      await act(async () => h.app.actions.handleSend(inline));
      assert.deepEqual(h.sent, [
        { id: "created", text: "我写的文字", attachments: [{ ...note, name: "脉络事项" }] },
      ]);
      assert.equal(h.app.activeSessionId, "created");
      await act(async () => h.app.setActiveSessionId(null));
      assert.equal(h.app.quickSources.length + h.app.quickAttachments.length + h.app.attachments.length, 0);
      assert.doesNotMatch(JSON.stringify([...h.storage]), /缓存旧|样本内部|loom2:x/);
    }
  );
}

test("Quick expansion and collapse move references only within the same draft", async (t) => {
  const h = await mount(t);
  await act(async () => {
    await h.app.nav.setNavTab("space");
  });
  await act(async () => {
    h.app.setQuickAttachments([note]);
    h.app.setQuickOpen(true);
  });
  await act(async () => h.app.nav.expandQuickChat());
  assert.equal(h.app.navTab, "chat");
  assert.equal(h.app.attachments[0].id, note.id);
  assert.equal(h.app.quickAttachments.length, 0);
  await act(async () => h.app.nav.collapseBackToQuickChat());
  assert.equal(h.app.navTab, "space");
  assert.equal(h.app.quickAttachments[0].id, note.id);
  assert.equal(h.app.attachments.length, 0);
  const original = h.app;
  await act(async () => h.app.setActiveSessionId("b"));
  await act(async () => {
    await original.nav.expandQuickChat();
    await original.actions.handleSend(true);
    original.setAttachments([note]);
  });
  assert.equal(h.app.navTab, "space");
  assert.equal(h.app.attachments.length + h.app.quickAttachments.length + h.sent.length, 0);
});

test("Late right-pane callbacks cannot overwrite the next chat with a prompt or matter", async (t) => {
  const h = await mount(t);
  const callback = () =>
    AppRightPaneHost({ app: h.app }).props.onAskAiForSelection as (
      prompt: string,
      reference: PromptAttachment
    ) => Promise<boolean>;
  const stale = callback();
  await act(async () => h.app.setActiveSessionId("b"));
  await act(async () => {
    assert.equal(await stale("旧问题", note), false);
  });
  assert.equal(h.app.input, "");
  assert.equal(h.app.attachments.length, 0);
  await act(async () => {
    assert.equal(await callback()("请梳理", note), true);
  });
  assert.equal(h.app.input, "请梳理");
  assert.equal(h.app.attachments[0].id, note.id);
});

test("Revocation prunes inactive drafts. Renames follow current documents while old previews cannot revive", async (t) => {
  const h = await mount(t);
  await act(async () => {
    h.app.setAttachments([note]);
    h.app.setQuickAttachments([note]);
    h.app.setQuickSources([{ kind: "loom", reference: note, label: doc.title, text: doc.body }]);
  });
  h.docs[0] = { ...doc, title: "更新后的标题" };
  await act(async () => h.app.loom.refreshLoom2State());
  assert.equal(h.app.attachments[0].name, "更新后的标题");
  assert.equal(h.app.quickSources[0].label, "更新后的标题");
  assert.equal(h.app.nav.quickPrompt(), "");
  await act(async () => h.app.setActiveSessionId("b"));
  h.docs.length = 0;
  await act(async () => h.app.loom.refreshLoom2State());
  h.docs.push(doc);
  await act(async () => h.app.loom.refreshLoom2State());
  await act(async () => h.app.setActiveSessionId("a"));
  assert.equal(h.app.attachments.length + h.app.quickAttachments.length + h.app.quickSources.length, 0);
});

test("A queued send keeps its owner and passes only the matter ID through IPC", async (t) => {
  const h = await mount(t);
  await act(async () => {
    h.app.setAttachments([note]);
    h.app.setInput("排队");
  });
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  assert.equal(h.app.chatMemory.activeQueuedItems[0].attachments[0].name, "脉络事项");
  await act(async () => h.app.setActiveSessionId("b"));
  await act(async () => h.emit({ type: "turn_released", sessionId: "a" }));
  assert.deepEqual(h.sent, [{ id: "a", text: "排队", attachments: [{ ...note, name: "脉络事项" }] }]);
  assert.equal(h.app.activeSessionId, "b");
  assert.equal(h.app.attachments.length, 0);
});

test("Failure after creating the first session restores an editable selection to the new owner", async (t) => {
  const h = await mount(t);
  await act(async () => h.app.setActiveSessionId(null));
  await act(async () => {
    h.app.setAttachments([note]);
    h.app.setInput("请分析");
  });
  let fail!: () => void;
  h.api.chat.send = () =>
    new Promise((resolve) => {
      fail = () => resolve({ ok: false });
    });
  let sent!: Promise<void>;
  await act(async () => {
    sent = h.app.actions.handleSend();
  });
  assert.equal(h.app.activeSessionId, "created");
  assert.equal(h.app.attachments.length, 0);
  await act(async () => {
    fail();
    await sent;
  });
  assert.equal(h.app.input, "请分析");
  assert.equal(h.app.attachments[0].name, doc.title);
  await act(async () => h.app.setActiveSessionId(null));
  assert.equal(h.app.attachments.length, 0);
});

test("The direct API receives only the latest authorized matter. Revoked retries preserve the original chat", async (t) => {
  const h = prepare(t);
  const result = await h.send([
    {
      ...note,
      name: "伪造标签",
      previewText: "其他内容",
      path: "/do/not/read",
      relativePath: "未检查的路径",
      resolvedReferenceText: "旧正文",
    },
  ]);
  assert.equal(result.ok, true, result.error);
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0], /样本内部标题/);
  assert.match(h.requests[0], /样本内部正文/);
  assert.doesNotMatch(h.requests[0], /伪造标签|其他内容|旧正文|未检查的路径/);
  const messages = h.db.listMessages(h.session.id);
  assert.deepEqual(messages[0].attachments, [{ ...note, name: "脉络事项" }]);
  h.documents.length = 0;
  const retry = await h.retry(messages, 0);
  assert.match(retry.error ?? "", /依据已变化/);
  assert.deepEqual(h.db.listMessages(h.session.id), messages);
  assert.equal(h.requests.length, 1);
  h.runtime.loomCore.documents = async () => {
    throw new Error("unused");
  };
  const ordinary = await h.send([{ id: "p1", kind: "pasted_text", previewText: "普通材料", name: "资料" }]);
  assert.equal(ordinary.ok, true, ordinary.error);
  assert.match(h.requests[1], /普通材料/);
  assert.doesNotMatch(h.requests[1], /样本内部|loom2:x/);
});

test("A changed version during an HTTP retry cannot send the obsolete selection twice", async (t) => {
  const h = prepare(t);
  h.transport.send = () => {
    h.documents[0].revision++;
    return new Response("retry", { status: 429, headers: { "retry-after": "1" } });
  };
  const result = await h.send([note]);
  assert.match(h.requests[0], /样本内部正文/);
  assert.match(result.error ?? "", /依据已变化/);
  assert.equal(h.requests.length, 1);
});

test("A rejected current-chat send keeps the original draft editable, even before a turn starts", async (t) => {
  const h = await mount(t);
  await act(async () => {
    h.app.setAttachments([note]);
    h.app.setInput("待核对");
  });
  h.api.chat.send = async () => ({ ok: false });
  await act(async () => h.app.actions.handleSend());
  assert.equal(h.app.input, "待核对");
  assert.equal(h.app.attachments[0].name, doc.title);
});

test("Immediate first send rejection restores to the created session and never to its predecessor", async (t) => {
  const h = await mount(t);
  await act(async () => h.app.setActiveSessionId(null));
  await act(async () => {
    h.app.setAttachments([note]);
    h.app.setInput("待核对");
  });
  h.api.chat.send = async () => ({ ok: false });
  await act(async () => h.app.actions.handleSend());
  assert.equal(h.app.activeSessionId, "created");
  assert.equal(h.app.input, "待核对");
  assert.equal(h.app.attachments[0].name, doc.title);
  await act(async () => h.app.setActiveSessionId(null));
  assert.equal(h.app.attachments.length, 0);
});

test("A failed first send still restores an ordinary file after the composer changes session owner", async (t) => {
  const h = await mount(t);
  await act(async () => h.app.setActiveSessionId(null));
  await act(async () => {
    h.app.setAttachments([file]);
    h.app.setInput("普通材料");
  });
  let fail!: () => void;
  h.api.chat.send = () =>
    new Promise((resolve) => {
      fail = () => resolve({ ok: false });
    });
  let sent!: Promise<void>;
  await act(async () => {
    sent = h.app.actions.handleSend();
  });
  await act(async () => {
    fail();
    await sent;
  });
  assert.equal(h.app.input, "普通材料");
  assert.deepEqual(h.app.attachments, [file]);
});

test("Quick chat rejects a failed first send back to its new owner and skips replay once started", async (t) => {
  const h = await mount(t);
  await act(async () => h.app.setActiveSessionId(null));
  await act(async () => {
    h.app.setQuickInput("请帮忙");
    h.app.setQuickSources([{ kind: "loom", reference: note, label: doc.title, text: doc.body }]);
  });
  h.api.chat.send = async () => ({ ok: false });
  await act(async () => h.app.actions.handleSend(true));
  assert.equal(h.app.activeSessionId, "created");
  assert.equal(h.app.quickSources[0].label, doc.title);
  assert.equal(h.app.nav.quickPrompt(), "请帮忙");
  h.api.chat.send = async () => {
    h.emit({ type: "turn_started", sessionId: "created", providerId: "antigravity", startedAt: Date.now() });
    return { ok: false };
  };
  await act(async () => h.app.actions.handleSend(true));
  assert.equal(h.app.quickSources.length, 0);
  assert.equal(h.app.quickInput, "");
});

test("Only a matter and no user text never triggers an empty auto-title model request", async () => {
  let calls = 0;
  const result = await generateApiAutoSessionTitle({
    profile: {
      id: "sample",
      protocol: "openai-compatible",
      enabled: true,
      name: "sample",
      models: ["test"],
      defaultModel: "test",
      baseUrl: "https://example.invalid/v1",
      apiKey: "fixture",
    },
    modelId: "test",
    userText: "",
    assistantText: doc.body,
    attachments: [note],
    fetchImpl: async () => {
      calls++;
      throw new Error("unexpected title call");
    },
  });
  assert.equal(result.title, null);
  assert.equal(calls, 0);
});

test("An authorized ACP prompt contains exactly the requested current documents and no stale payload", async (t) => {
  const h = prepare(t, true);
  const second = { ...doc, id: "y", body: "第二份获准正文" };
  h.documents.push(second, { ...doc, id: "z", body: "未选内容" });
  let lookups = 0;
  h.runtime.loomCore.documents = async () => {
    lookups++;
    return structuredClone(h.documents);
  };
  const result = await h.send([
    { ...note, name: "旧标题", previewText: "旧文" },
    { ...note, id: "loom2:y" },
  ]);
  assert.equal(result.ok, true, result.error);
  assert.equal(h.requests.length, 1);
  assert.equal(lookups, 2, "one view before recording, one before the ACP prompt for all selected IDs");
  assert.match(h.requests[0], /样本内部正文/);
  assert.match(h.requests[0], /第二份获准正文/);
  assert.doesNotMatch(h.requests[0], /未选内容|旧标题|旧文/);
});

const suggestion = "请结合所选脉络，帮我梳理接下来的重点。";
type ChatFixture = Awaited<ReturnType<typeof mount>>;
async function insertMatter(h: ChatFixture, ref = note) {
  const sendToChat = AppRightPaneHost({ app: h.app }).props.onAskAiForSelection as (
    prompt: string,
    reference: PromptAttachment
  ) => Promise<boolean>;
  await act(async () => {
    assert.equal(await sendToChat(suggestion, ref), true);
  });
}

test("Suggested matter text stays editable only until the last reference disappears", async (t) => {
  const h = await mount(t);
  const second = { ...note, id: "loom2:y" };
  h.docs.push({ ...doc, id: "y" });
  await act(async () => h.app.loom.refreshLoom2State());
  await insertMatter(h);
  await insertMatter(h, second);
  assert.equal(h.app.input, suggestion);
  await act(async () => h.app.setAttachments((prev) => prev.filter((x) => x.id !== note.id)));
  assert.equal(h.app.input, suggestion);
  await act(async () => h.app.setAttachments([]));
  assert.equal(h.app.input, "");
  await act(async () => h.app.actions.handleSend());
  assert.equal(h.sent.length, 0);
});

test("Suggested matter text never reaches session storage, another draft or the next launch", async (t) => {
  const h = await mount(t);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await insertMatter(h);
  assert.equal(h.app.input, suggestion);
  await act(async () => h.app.setActiveSessionId("b"));
  assert.equal(h.app.input, "");
  assert.doesNotMatch(JSON.stringify([...h.storage]), /请结合所选脉络/);
  await act(async () => h.app.setActiveSessionId("a"));
  assert.equal(h.app.input, suggestion);
  await h.restart();
  assert.equal(h.app.input, "");
  assert.equal(h.app.attachments.length, 0);
  await act(async () => h.app.actions.handleSend());
  assert.equal(h.sent.length, 0);
});

test("Suggested matter text is never appended to existing user instructions, including identical manually typed words", async (t) => {
  const h = await mount(t);
  for (const original of ["  我的要求\n\n  第二行  ", suggestion]) {
    await act(async () => h.app.setInput(original));
    await insertMatter(h);
    assert.equal(h.app.input, original);
    await act(async () => h.app.setAttachments([]));
    assert.equal(h.app.input, original);
  }
});

test("Suggested matter text follows revocation but an edited instruction remains the user's own", async (t) => {
  const h = await mount(t);
  await insertMatter(h);
  h.docs.length = 0;
  await act(async () => h.app.loom.refreshLoom2State());
  assert.equal(h.app.input, "");
  h.docs.push(doc);
  await act(async () => h.app.loom.refreshLoom2State());
  assert.equal(h.app.input, "");
  await insertMatter(h);
  const edited = suggestion.slice(0, -1);
  await act(async () => h.app.setInput(edited));
  h.docs.length = 0;
  await act(async () => h.app.loom.refreshLoom2State());
  assert.equal(h.app.input, edited);
});

test("Suggested matter text cleared by the user is not refilled or sent as an empty matter-only request", async (t) => {
  const h = await mount(t);
  await insertMatter(h);
  await act(async () => h.app.setInput(""));
  assert.equal(h.app.input, "");
  await insertMatter(h);
  assert.equal(h.app.input, "");
  await act(async () => h.app.actions.handleSend());
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  assert.equal(h.sent.length, 0);
  assert.equal(h.app.chatMemory.activeQueuedItems.length, 0);
});

test("Suggested matter text remains removable after queue editing and an IPC rejection", async (t) => {
  const h = await mount(t);
  await insertMatter(h);
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  assert.equal(h.app.input, "");
  const queued = h.app.chatMemory.activeQueuedItems[0];
  assert.equal(queued.text, suggestion);
  await act(async () => h.app.chatMemory.editQueuedFollowUp(queued));
  assert.equal(h.app.input, suggestion);
  await act(async () => h.app.setAttachments([]));
  assert.equal(h.app.input, "");
  await insertMatter(h);
  h.api.chat.send = async (id, text, attachments) => {
    h.sent.push({ id, text, attachments });
    return { ok: false };
  };
  await act(async () => h.app.actions.handleSend());
  assert.equal(h.sent[0].text, suggestion);
  assert.equal(h.app.input, suggestion);
  await act(async () => h.app.setAttachments([]));
  assert.equal(h.app.input, "");
});

test("Suggested matter text survives a first-send rejection in the new chat until revoked", async (t) => {
  const h = await mount(t);
  await act(async () => h.app.setActiveSessionId(null));
  await insertMatter(h);
  h.api.chat.send = async () => ({ ok: false });
  await act(async () => h.app.actions.handleSend());
  assert.equal(h.app.activeSessionId, "created");
  assert.equal(h.app.input, suggestion);
  assert.equal(h.app.attachments[0].name, doc.title);
  h.docs.length = 0;
  await act(async () => h.app.loom.refreshLoom2State());
  assert.equal(h.app.input, "");
  assert.deepEqual(h.app.attachments, []);
  await act(async () => h.app.setActiveSessionId(null));
  assert.equal(h.app.input, "");
  assert.doesNotMatch(JSON.stringify([...h.storage]), /请结合所选脉络/);
});

test("Suggested matter text explicitly edited and rejected remains exact user text across restart", async (t) => {
  const h = await mount(t);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await insertMatter(h);
  const edited = "  我的第一行\n\n第二行  ";
  await act(async () => h.app.setInput(edited));
  h.api.chat.send = async () => ({ ok: false });
  await act(async () => h.app.actions.handleSend());
  assert.equal(h.app.input, edited);
  await act(async () => h.app.setActiveSessionId("b"));
  assert.equal(h.app.input, "");
  await act(async () => h.app.setActiveSessionId("a"));
  assert.equal(h.app.input, edited);
  await h.restart();
  assert.equal(h.app.input, edited);
  assert.deepEqual(h.app.attachments, []);
});

test("Suggested matter text sends a single visible instruction with all selected handles", async (t) => {
  const h = await mount(t);
  const second = { ...note, id: "loom2:y" };
  h.docs.push({ ...doc, id: "y" });
  await act(async () => h.app.loom.refreshLoom2State());
  await insertMatter(h);
  await insertMatter(h, second);
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  await act(async () => h.app.setActiveSessionId("b"));
  await act(async () => h.emit({ type: "turn_released", sessionId: "a" }));
  const attachments = [note, second].map((item) => ({ ...item, name: "脉络事项" }));
  assert.deepEqual(h.sent, [{ id: "a", text: suggestion, attachments }]);
  assert.equal(h.app.input, "");
  const instruction = "一次给出两件事的时间冲突";
  await act(async () => h.app.setInput(instruction));
  await insertMatter(h);
  await insertMatter(h, second);
  await act(async () => h.app.actions.handleSend());
  assert.deepEqual(h.sent[1], { id: "b", text: instruction, attachments });
});

test("Suggested matter text cannot return without a valid reference when editing a queue", async (t) => {
  const h = await mount(t);
  await insertMatter(h);
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  const item = h.app.chatMemory.activeQueuedItems[0];
  h.docs.length = 0;
  await act(async () => h.app.loom.refreshLoom2State());
  await act(async () => h.app.chatMemory.editQueuedFollowUp(item));
  assert.equal(h.app.input, "");
  assert.deepEqual(h.app.attachments, []);
  await act(async () => h.app.actions.handleSend());
  assert.deepEqual(h.sent, []);
});

test("Suggested matter text cannot be transferred to another draft by a stale queue action", async (t) => {
  const h = await mount(t);
  await insertMatter(h);
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  const owner = h.app.chatMemory;
  const item = owner.activeQueuedItems[0];
  await act(async () => h.app.setActiveSessionId("b"));
  await act(async () => h.app.setInput("第二个会话"));
  await act(async () => h.app.chatMemory.editQueuedFollowUp(item));
  await act(async () => owner.editQueuedFollowUp(item));
  assert.equal(h.app.input, "第二个会话");
  assert.deepEqual(h.app.attachments, []);
  await act(async () => h.app.setActiveSessionId("a"));
  assert.equal(h.app.chatMemory.activeQueuedItems.length, 1);
});

test("Suggested matter text queue edits never duplicate a live reference or overwrite instructions", async (t) => {
  const h = await mount(t);
  await insertMatter(h);
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  const queued = h.app.chatMemory.activeQueuedItems[0];
  await act(async () => h.app.setInput("新问题"));
  await insertMatter(h);
  await act(async () => h.app.chatMemory.editQueuedFollowUp(queued));
  assert.equal(h.app.input, "新问题");
  assert.equal(h.app.attachments.length, 1);
  await act(async () => h.app.setInput(""));
  assert.equal(h.app.input, "");
});

test("Suggested matter text cleared alongside ordinary attachments cannot send a hidden matter request", async (t) => {
  const h = await mount(t);
  await act(async () => h.app.setAttachments([file]));
  await insertMatter(h);
  await act(async () => h.app.setInput(""));
  await act(async () => h.app.chatMemory.enqueueFollowUp());
  await act(async () => h.app.actions.handleSend());
  assert.equal(h.app.chatMemory.activeQueuedItems.length, 0);
  assert.deepEqual(h.sent, []);
  await act(async () => h.app.setAttachments([file]));
  await act(async () => h.app.actions.handleSend());
  assert.deepEqual(h.sent, [{ id: "a", text: "", attachments: [file] }]);
});

async function selectWelcomePill(h: ChatFixture, pill: WelcomeQuickPill) {
  let onSelect!: (next: WelcomeQuickPill) => void;
  let hasRetiredLaunchpad = false;
  function Host() {
    const hero = ChatWelcomeHero({ app: h.app, composerSlot: null, onOpenAuthTarget: noop });
    const children = hero.props.children.props.children;
    hasRetiredLaunchpad = children.some((child: { props?: { onInsertPrompt?: unknown } }) =>
      Boolean(child?.props?.onInsertPrompt)
    );
    onSelect = children.find((child: { props?: { onSelect?: unknown } }) => child?.props?.onSelect).props
      .onSelect;
    return null;
  }
  renderToStaticMarkup(createElement(Host));
  assert.equal(hasRetiredLaunchpad, false);
  await act(async () => onSelect(pill));
}

test("Retired welcome cards cannot inject references or tasks. A workspace prompt replaces a removable suggestion", async (t) => {
  const h = await mount(t);
  await selectWelcomePill(h, {
    id: "loomi-pending",
    kind: "loomi_pending",
    tone: "accent",
    label: "Loomi 有 1 项待处理",
    tooltip: "查看待处理事项",
  });
  assert.equal(h.app.input, "");
  assert.equal(h.app.attachments.length, 0);
  await insertMatter(h);
  assert.equal(h.app.input, suggestion);
  assert.equal(h.app.attachments[0].name, doc.title);
  await selectWelcomePill(h, {
    id: "loomi-pending",
    kind: "loomi_pending",
    tone: "accent",
    label: "Loomi 有 1 项待处理",
    tooltip: "查看待处理事项",
  });
  assert.equal(h.app.input, suggestion);
  const task = "请帮我推进手动待办";
  await selectWelcomePill(h, {
    id: "template:manual",
    kind: "template",
    tone: "neutral",
    label: "手动待办",
    tooltip: "手动待办",
    template: {
      id: "manual",
      trigger: "manual",
      title: "手动待办",
      description: "",
      body: task,
      updatedAt: "2026-12-27T00:00:00Z",
    },
  });
  assert.equal(h.app.input, task);
  await act(async () => h.app.setAttachments([]));
  assert.equal(h.app.input, task);
});

test("A late composer edit cannot move a suggested matter instruction to the next chat", async (t) => {
  const h = await mount(t);
  await insertMatter(h);
  const edit = h.app.setInput;
  await act(async () => h.app.setActiveSessionId("b"));
  await act(async () => h.app.setInput("保留本次输入"));
  await act(async () => edit(suggestion + "追加文字"));
  assert.equal(h.app.input, "保留本次输入");
  await act(async () => h.app.setActiveSessionId("a"));
  assert.equal(h.app.input, suggestion);
});

test("Quick chat does not send mixed context containing matter unless the user provided visible words", async (t) => {
  const h = await mount(t);
  await act(async () => {
    h.app.setQuickSources([
      { kind: "loom", reference: note, label: doc.title, text: "旧提示" },
      { kind: "file", reference: file, label: file.name, text: "文件说明" },
    ]);
  });
  await act(async () => h.app.actions.handleSend(true));
  assert.deepEqual(h.sent, []);
  await act(async () => h.app.setQuickInput("请比较"));
  await act(async () => h.app.actions.handleSend(true));
  assert.deepEqual(h.sent, [
    { id: "a", text: "请比较\n\n文件说明", attachments: [{ ...note, name: "脉络事项" }, file] },
  ]);
});
