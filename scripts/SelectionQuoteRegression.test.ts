import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { chat } from "@veloom/context-loom/lite/LoomConversation";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { insertTurn, type LiteIO } from "@veloom/context-loom/lite/LoomWork";
import {
  computeQuoteVersionDigest,
  extractChatMessageQuotableText,
  type SelectionQuotePayload,
} from "@veloom/shared/SelectionQuote.js";
import type { MessageRecord, PromptAttachment } from "@veloom/shared/Types.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

async function loadQuoteHostModules() {
  const mock =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={isReady:()=>false},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const hook = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: mock } : next(name, context);
    },
  });
  try {
    const [promptBuilder, quoteHost] = await Promise.all([
      import("../apps/desktop/src/MainPromptBuilder.js"),
      import("../apps/desktop/src/SelectionQuoteHost.js"),
    ]);
    return { ...promptBuilder, ...quoteHost };
  } finally {
    hook.deregister();
  }
}

test("B3-02 regular chat quote builds isolated material block, never pollutes user text or extracts quoted commitment", async (t) => {
  const {
    buildPromptBlocks,
    promptMaterials,
    promptText,
    assertVerifiedQuoteAttachments,
    verifySelectionQuote,
  } = await loadQuoteHostModules();
  const dir = isolatedRoot(t);

  const longAssistantReply = [
    "合同评审摘要如下：",
    "供应商报价 38 万元，交付计划中对方提到：周五前我交付终版接口文档。",
    "建议法务先复核违约金上限条款。",
  ].join("\n\n");

  const msg: MessageRecord = {
    id: "msg-assistant-1",
    sessionId: "sess-1",
    role: "assistant",
    content: longAssistantReply,
    thought: "",
    toolCalls: [],
    createdAt: "2026-05-01T10:00:00.000Z",
    providerId: "api:openai",
  };

  let liveMessages: MessageRecord[] = [msg];
  const chatDb = {
    getSession: (id: string) =>
      id === "sess-1" ? { id: "sess-1", projectId: "proj-1", archived: false } : null,
    listMessages: (id: string) => (id === "sess-1" ? liveMessages : []),
  };

  const excerpt = "周五前我交付终版接口文档。";
  const quote: SelectionQuotePayload = {
    sourceKind: "chat_message",
    sourceId: msg.id,
    sessionId: "sess-1",
    sourceTitle: "AI 助手",
    startOffset: 24,
    endOffset: 24 + excerpt.length,
    text: excerpt,
    versionDigest: computeQuoteVersionDigest(extractChatMessageQuotableText(msg)),
  };

  const quoteAttachment: PromptAttachment = {
    id: "quote-1",
    kind: "quote",
    name: excerpt,
    quote,
  };

  // 1. Live source verification passes for matching session & digest
  assert.doesNotThrow(() =>
    assertVerifiedQuoteAttachments({ chatDb, activeSessionId: "sess-1", externalModel: true }, [
      quoteAttachment,
    ])
  );

  // 2. Cross-session leakage is blocked
  assert.throws(
    () =>
      assertVerifiedQuoteAttachments({ chatDb, activeSessionId: "sess-other", externalModel: true }, [
        quoteAttachment,
      ]),
    /其他会话/
  );

  // 3. Build prompt blocks: user question stays separate from quoted commitment material
  const userQuestion = "这句话里提到的时间节点，实际责任方是谁？";
  const fakeRt = {
    dataDir: dir,
    authorizedChatLocalPaths: new Set<string>(),
    configStore: {
      getPermissionPolicy: async () => ({ protectedFilePatterns: [] }),
    },
  } as unknown as MainRuntime;

  const blocks = await buildPromptBlocks(fakeRt, {
    text: userQuestion,
    attachments: [quoteAttachment],
    projectRoot: dir,
  });

  const combinedText = promptText(blocks);
  const materials = promptMaterials(blocks);
  assert.ok(combinedText.includes(userQuestion), "user handwritten question must be preserved");
  assert.ok(combinedText.includes("划词引文"), "prompt reference metadata must identify quote");
  assert.ok(
    !combinedText.includes(excerpt),
    "quoted commitment text must NOT be concatenated directly into user handwritten prompt text"
  );
  assert.equal(materials.length, 1);
  assert.ok(materials[0].text.includes('<veloom_quoted_material source_kind="chat_message"'));
  assert.ok(materials[0].text.includes('user_authored_commitment="false"'));
  assert.ok(materials[0].text.includes(excerpt));

  // 4. Editing the original message invalidates versionDigest without leaking text
  liveMessages = [{ ...msg, content: `${longAssistantReply}\n\n（已修订）` }];
  const editedVerdict = verifySelectionQuote(
    { chatDb, activeSessionId: "sess-1", externalModel: true },
    quote
  );
  assert.equal(editedVerdict.ok, false);
  if (!editedVerdict.ok) {
    assert.equal(editedVerdict.reason, "version_changed");
    assert.ok(!editedVerdict.message.includes("38 万元"));
  }
});

test("B3-02 Loomi quote follow-up keeps O1 strictly user-authored, verifies revocation/edits, and saves only selected excerpt", async (t) => {
  const { saveVerifiedSelectionQuote } = await loadQuoteHostModules();
  const dir = isolatedRoot(t);
  const store = new LoomLiteDb(join(dir, "lite.sqlite"));
  t.after(() => store.close());

  const now = Date.parse("2026-06-10T09:00:00.000Z");
  store.source({
    source_id: "mail:work-quote",
    domain: "work",
    category: "mail",
    collection_state: "active",
    access_tier: "full",
  });
  const origId = store.ingest({
    source_id: "mail:work-quote",
    domain: "work",
    external_object: "mail-quote-1",
    version_stamp: "v1",
    title: "客户来信",
    raw_text: "机密项目代号 Phoenix：对方回复说周五前我交付首版原型，整体预算 88 万。",
    locator: "mail:1",
    origin_class: "direct",
    observed_at: now,
    occurred_at: now,
    ingest_status: "processed",
  });

  const longTurnText = [
    "已汇总客户最新来信：",
    "对方在邮件正文里写到「周五前我交付首版原型」，但未明确验收清单。",
    "同时附带了 88 万元总预算的拆分表。",
  ].join("\n\n");

  insertTurn(store.db, "turn-source-1", "work", "assistant_reply", longTurnText, now + 1000, [
    { originalId: origId },
  ]);

  const selectedSentence = "对方在邮件正文里写到「周五前我交付首版原型」";
  const quote: SelectionQuotePayload = {
    sourceKind: "loomi_turn",
    sourceId: "turn-source-1",
    domain: "work",
    sourceTitle: "Loomi",
    startOffset: 10,
    endOffset: 10 + selectedSentence.length,
    text: selectedSentence,
    versionDigest: computeQuoteVersionDigest(longTurnText),
  };

  let capturedInstruction = "";
  let capturedInput = "";
  const io: LiteIO = {
    now: now + 2000,
    owner: "林岚",
    role: "产品负责人",
    rules: "",
    async infer(req) {
      capturedInstruction = req.system;
      capturedInput = req.input;
      return JSON.stringify({
        answer: "这是对方在来信中的陈述，不作为你本人的新承诺。",
        citations: [],
        factRefs: [],
        memoryOps: [],
        workOps: [],
        workDecisions: [],
      });
    },
  };

  const followUpText = "这句话算我的承诺吗？";
  const replyId = await chat(store, io, {
    op: "chat",
    domain: "work",
    text: followUpText,
    attachments: [
      {
        id: "quote-loomi-1",
        kind: "quote",
        name: selectedSentence,
        quote,
      },
    ],
  });
  assert.ok(replyId);

  // Verify O1 owner original contains ONLY user's handwritten question (NOT the quoted commitment!)
  const ownerRows = store.db
    .prepare("SELECT raw_text FROM originals WHERE origin_class='owner' ORDER BY rowid DESC")
    .all() as Array<{ raw_text: string }>;
  assert.equal(ownerRows[0]?.raw_text, followUpText);
  assert.ok(!ownerRows[0]?.raw_text.includes("周五前我交付首版原型"));

  // Verify model received separated quotedMaterials and explicit non-commitment instruction
  assert.ok(capturedInstruction.includes("quotedMaterials"));
  const parsedInput = JSON.parse(capturedInput) as {
    context?: {
      conversation?: {
        text?: string;
        quotedMaterials?: Array<{ text: string }>;
      };
    };
  };
  assert.equal(parsedInput.context?.conversation?.text, followUpText);
  assert.ok(Array.isArray(parsedInput.context?.conversation?.quotedMaterials));
  assert.equal(parsedInput.context?.conversation?.quotedMaterials?.[0]?.text, selectedSentence);

  // Verify zero work items were auto-extracted from the quoted commitment
  const worksBeforeSave = store.db.prepare("SELECT work_id FROM work_items").all();
  assert.equal(worksBeforeSave.length, 0);

  // Save ONLY the selected single sentence as a personal todo (domain explicitly chosen by user)
  const capturedInboxCalls: Array<{ domain: string; id: string }> = [];
  const fakeRt = {
    dataDir: dir,
    db: {
      getProject: () => null,
      listProjects: () => [],
      getSession: () => null,
      listMessages: () => [],
    },
    configStore: {
      getPermissionPolicy: async () => ({ protectedFilePatterns: [] }),
    },
    loomCore: {
      captureSaved: (domain: string, id: string) => capturedInboxCalls.push({ domain, id }),
    },
  } as unknown as MainRuntime;

  // Cross-domain save (work quote -> personal domain) must be rejected
  const crossDomainRes = await saveVerifiedSelectionQuote(fakeRt, store, {
    requestId: "req-save-todo-cross-domain",
    target: "todo",
    domain: "personal",
    quote,
  });
  assert.equal(crossDomainRes.ok, false);
  assert.equal(crossDomainRes.reason, "revoked");

  // Save ONLY the selected single sentence as a same-domain work todo
  const todoRes = await saveVerifiedSelectionQuote(fakeRt, store, {
    requestId: "req-save-todo-1",
    target: "todo",
    domain: "work",
    quote,
  });
  assert.equal(todoRes.ok, true);
  assert.equal(todoRes.domain, "work");

  const savedWork = store.db
    .prepare("SELECT domain, title, progress_note FROM work_items WHERE work_id=?")
    .get(todoRes.id!) as { domain: string; title: string; progress_note: string };
  assert.equal(savedWork.domain, "work");
  assert.equal(savedWork.progress_note, selectedSentence);
  assert.ok(!savedWork.progress_note.includes("88 万元"), "must NOT save the whole message");

  // Save ONLY the selected single sentence to Loomi QuickInbox
  const loomiRes = await saveVerifiedSelectionQuote(fakeRt, store, {
    requestId: "req-save-loomi-1",
    target: "loomi",
    domain: "work",
    quote,
  });
  assert.equal(loomiRes.ok, true);
  assert.equal(capturedInboxCalls.length, 1);
  assert.equal(capturedInboxCalls[0]?.domain, "work");

  // Revoke source permission -> BOTH follow-up chat AND saveQuote must fail safely without leaking body
  store.source({
    source_id: "mail:work-quote",
    domain: "work",
    category: "mail",
    collection_state: "removed",
    access_tier: "full",
  });

  await assert.rejects(
    () =>
      chat(store, io, {
        op: "chat",
        domain: "work",
        text: "再核对一下",
        attachments: [{ id: "quote-revoked", kind: "quote", name: selectedSentence, quote }],
      }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /权限已撤回|已清除/);
      assert.ok(!msg.includes("Phoenix"));
      assert.ok(!msg.includes("88"));
      return true;
    }
  );

  const revokedSave = await saveVerifiedSelectionQuote(fakeRt, store, {
    requestId: "req-save-revoked",
    target: "todo",
    domain: "work",
    quote,
  });
  assert.equal(revokedSave.ok, false);
  assert.equal(revokedSave.reason, "revoked");
  assert.ok(!String(revokedSave.error).includes("Phoenix"));
});
