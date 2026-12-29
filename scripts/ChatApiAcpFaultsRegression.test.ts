import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  iterateSseEvents,
  normalizeStrictAlternationMessages,
  parseToolArgsStrict,
  runApiTurn,
  sanitizeSchemaForGemini,
} from "../packages/acp-gateway/src/Index.js";
import type { ApiProviderProfile, MessageRecord } from "../packages/shared/src/Types.js";
import { resolveProjectPath } from "../packages/shared/src/ProjectFiles.js";
import { buildApiChatHistory, normalizeSupportedVisionMime } from "../apps/desktop/src/ChatImageHistory.js";

function profile(protocol: ApiProviderProfile["protocol"]): ApiProviderProfile {
  return {
    id: `batch1-${protocol}`,
    name: `Batch1 ${protocol}`,
    protocol,
    baseUrl: protocol === "gemini" ? "https://gemini.test/v1beta" : "https://openai.test/v1",
    apiKey: "k",
    models: ["m"],
    defaultModel: "m",
    enabled: true,
  };
}

test("Direct API blocks Anthropic protocol, Anthropic domains, and proxied Claude models before fetch", async () => {
  let calls = 0;
  const neverFetch = (async () => {
    calls += 1;
    return new Response("unexpected", { status: 200 });
  }) as typeof fetch;

  await assert.rejects(
    () =>
      runApiTurn({
        profile: {
          ...profile("openai-compatible"),
          protocol: "anthropic" as unknown as ApiProviderProfile["protocol"],
        },
        modelId: "m",
        thoughtLevel: null,
        systemPrompt: "",
        messages: [{ role: "user", content: "hi" }],
        maxToolRounds: 0,
        retrySleep: async () => {},
        fetchImpl: neverFetch,
      }),
    /已禁用/
  );

  await assert.rejects(
    () =>
      runApiTurn({
        profile: profile("openai-compatible"),
        modelId: "anthropic/claude-sonnet-4",
        thoughtLevel: null,
        systemPrompt: "",
        messages: [{ role: "user", content: "hi" }],
        maxToolRounds: 0,
        retrySleep: async () => {},
        fetchImpl: neverFetch,
      }),
    /已禁用/
  );

  assert.equal(calls, 0);
});

test("Gemini Direct API sanitizes JSON Schemas, preserves thoughtSignature across tool rounds, and throws on stream error", async () => {
  const sanitized = sanitizeSchemaForGemini({
    type: "object",
    $schema: "http://json-schema.org/draft-07/schema#",
    additionalProperties: false,
    properties: {
      headingLevel: { type: "number", enum: [1, 2, 3], description: "Level" },
      value: { description: "Any scalar" },
      rows: { type: "array", items: { type: "array" } },
    },
    required: ["value", "nonexistent_key"],
  });
  const props = sanitized.properties as Record<string, Record<string, unknown>>;
  assert.equal(props.headingLevel.enum, undefined, "numeric enum must be stripped for Gemini Schema");
  assert.ok(String(props.headingLevel.description).includes("1, 2, 3"));
  assert.equal(props.value.type, "string", "missing type must default cleanly");
  assert.deepEqual((props.rows.items as Record<string, unknown>).items, { type: "string" });
  assert.deepEqual(sanitized.required, ["value"]);

  const bodies: Array<Record<string, unknown>> = [];
  let round = 0;
  let reply = "";
  await runApiTurn({
    profile: profile("gemini"),
    modelId: "gemini-2.5-pro",
    thoughtLevel: "high",
    systemPrompt: "",
    messages: [{ role: "user", content: "run" }],
    tools: [
      {
        name: "ping",
        description: "ping",
        inputSchema: { type: "object", properties: { level: { type: "number", enum: [1, 2] } } },
      },
    ],
    executeTool: async () => ({ outputText: "pong" }),
    retrySleep: async () => {},
    callbacks: {
      onTextDelta: (d) => {
        reply += d;
      },
    },
    fetchImpl: (async (_url, init) => {
      round += 1;
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      if (round === 1) {
        return new Response(
          'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"hmm","thoughtSignature":"ts_0"},{"functionCall":{"name":"ping","args":{"level":1}},"thoughtSignature":"ts_call_1"}]},"finishReason":"STOP"}]}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } }
        );
      }
      return new Response(
        'data: {"candidates":[{"content":{"parts":[{"text":"PongOK"}]},"finishReason":"STOP"}]}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }) as typeof fetch,
  });
  assert.equal(reply, "PongOK");
  const contents = bodies[1].contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  const modelMsg = contents.find((c) => c.role === "model")!;
  assert.ok(modelMsg.parts.some((p) => p.thoughtSignature === "ts_call_1" && Boolean(p.functionCall)));
});

test("OpenAI-compatible preserves reasoning_content, handles unindexed parallel tool calls, rejects malformed tool JSON, and SSE handles mixed LF/CRLF", async () => {
  // Mixed CRLF + LF SSE stream must not merge events
  const mixedPayload = 'data: {"n":1}\r\n\r\ndata: {"n":2}\n\ndata: {"n":3}\r\n\n';
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(mixedPayload));
      ctrl.close();
    },
  });
  const events: string[] = [];
  for await (const ev of iterateSseEvents(stream)) events.push(ev.data);
  assert.deepEqual(events, ['{"n":1}', '{"n":2}', '{"n":3}']);

  assert.equal(parseToolArgsStrict('{"a":1}').ok, true);
  assert.equal(parseToolArgsStrict('{"a":').ok, false);

  const bodies: Array<Record<string, unknown>> = [];
  let executedCount = 0;
  let round = 0;
  await runApiTurn({
    profile: profile("openai-compatible"),
    modelId: "deepseek-reasoner",
    thoughtLevel: "high",
    systemPrompt: "",
    messages: [{ role: "user", content: "go" }],
    tools: [{ name: "a", description: "a", inputSchema: { type: "object", properties: {} } }],
    executeTool: async () => {
      executedCount += 1;
      return { outputText: "ok" };
    },
    retrySleep: async () => {},
    fetchImpl: (async (_url, init) => {
      round += 1;
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      if (round === 1) {
        const sse =
          'data: {"choices":[{"delta":{"reasoning_content":"deep thought","tool_calls":[{"id":"c1","function":{"name":"a","arguments":"{\\"k\\":1}"}},{"id":"c2","function":{"name":"a","arguments":"{\\"truncated"}}]}}]}\n\n' +
          "data: [DONE]\n\n";
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }
      );
    }) as typeof fetch,
  });

  // Valid c1 executed, truncated c2 rejected without calling executeTool
  assert.equal(executedCount, 1);
  const msgs = bodies[1].messages as Array<Record<string, unknown>>;
  const asst = msgs.find((m) => m.role === "assistant")!;
  assert.equal(asst.reasoning_content, "deep thought");
  assert.equal((asst.tool_calls as unknown[]).length, 2);
});

test("buildApiChatHistory rehydrates pasted_text/file/loom_note, normalizes alternation, and filters unsupported vision MIMEs", async () => {
  assert.equal(normalizeSupportedVisionMime("image/png"), "image/png");
  assert.equal(normalizeSupportedVisionMime("image/jpg"), "image/jpeg");
  assert.equal(normalizeSupportedVisionMime("image/bmp"), null);
  assert.equal(normalizeSupportedVisionMime("image/avif"), null);

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "veloom-b1-hist-")));
  try {
    const messages: MessageRecord[] = [
      {
        id: "m0",
        sessionId: "s",
        role: "assistant",
        content: "orphan leading assistant",
        thought: "",
        toolCalls: [],
        providerId: "api:x",
        createdAt: "2026-12-01T00:00:00Z",
      },
      {
        id: "m1",
        sessionId: "s",
        role: "system",
        content: "历史摘要：已完成调研",
        thought: "",
        toolCalls: [],
        providerId: null,
        createdAt: "2026-12-01T00:01:00Z",
      },
      {
        id: "m2",
        sessionId: "s",
        role: "user",
        content: "",
        thought: "",
        toolCalls: [],
        attachments: [
          { id: "p1", kind: "pasted_text", name: "长粘贴", previewText: "核心财务数据：收入 800 万" },
          { id: "f1", kind: "file", name: "report.pdf", relativePath: "docs/report.pdf" },
        ],
        providerId: "api:x",
        createdAt: "2026-12-01T00:02:00Z",
      },
      {
        id: "m3",
        sessionId: "s",
        role: "assistant",
        content: "",
        thought: "",
        toolCalls: [{ toolCallId: "t1", title: "read", name: "read", kind: "read", status: "completed" }],
        providerId: "api:x",
        createdAt: "2026-12-01T00:03:00Z",
      },
    ];

    const history = await buildApiChatHistory(messages, (m) => m.attachments ?? [], {
      projectRoot: dir,
      authorizedLocalPaths: new Set(),
      assertInsideProject: (p, r) => resolveProjectPath(r, p),
    });

    // Leading orphan assistant dropped; summary, pasted_text/file user turn, and tool-only assistant preserved
    assert.equal(history.length, 3);
    assert.equal(history[0].role, "user");
    assert.ok(history[0].content.includes("已完成调研"));
    assert.equal(history[1].role, "user");
    assert.ok(history[1].content.includes("收入 800 万"));
    assert.ok(history[1].content.includes("docs/report.pdf"));
    assert.equal(history[2].role, "assistant");
    assert.ok(history[2].content.length > 0);

    // Wire-level strict alternation merges consecutive user messages across history + current turn
    const strictWire = normalizeStrictAlternationMessages([
      ...history,
      { role: "user", content: "继续分析" },
      { role: "user", content: "再补充一点" },
    ]);
    assert.equal(strictWire.length, 3);
    assert.deepEqual(
      strictWire.map((m) => m.role),
      ["user", "assistant", "user"]
    );
    assert.ok(strictWire[0].content.includes("已完成调研") && strictWire[0].content.includes("收入 800 万"));
    assert.ok(strictWire[2].content.includes("继续分析") && strictWire[2].content.includes("再补充一点"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Follow-up queue & FIFO permission queue structural contracts stay intact", () => {
  const memSrc = readFileSync(join(process.cwd(), "packages/ui/src/app/UseChatSessionMemory.ts"), "utf8");
  assert.ok(
    memSrc.includes("dispatch(event.sessionId)"),
    "a released session must dispatch its own follow-ups"
  );
  assert.ok(
    /(?:(?:window\.veloom|getVeloomClient\(\))\s*\.)?chat\.send\(sessionId, item\.text/.test(memSrc),
    "dispatch must address the queue owner"
  );
  assert.ok(
    !memSrc.includes("[isStreaming, queueKey, queuedBySession]"),
    "queue edits must not restart dispatch"
  );

  const compSrc = readFileSync(join(process.cwd(), "packages/ui/src/components/Composer.tsx"), "utf8");
  assert.ok(
    compSrc.includes("canQueue"),
    "Composer must allow queueing while streaming even when sending=true"
  );

  const evSrc = readFileSync(join(process.cwd(), "packages/ui/src/app/UseChatStreamEvents.ts"), "utf8");
  assert.ok(
    evSrc.includes("PermissionRequestPayload[]"),
    "pending permissions must be a FIFO queue per session"
  );
  assert.ok(evSrc.includes("permission_resolved") && evSrc.includes("session_compacted"));
});

test("模型流的每一轮都必须收到本协议的结束事件", async () => {
  const examples = [
    {
      protocol: "openai-compatible" as const,
      partial: [{ choices: [{ delta: { content: "半句" }, finish_reason: null }] }],
      terminal: { choices: [{ delta: {}, finish_reason: "stop" }] },
      reason: "stop",
    },
    {
      protocol: "gemini" as const,
      partial: [{ candidates: [{ content: { parts: [{ text: "半句" }] } }] }],
      terminal: { candidates: [{ finishReason: "STOP" }] },
      reason: "STOP",
    },
  ];
  for (const { protocol, partial, terminal, reason } of examples) {
    const run = (frames: unknown[]) =>
      runApiTurn({
        profile: profile(protocol),
        modelId: "m",
        thoughtLevel: null,
        systemPrompt: "",
        messages: [{ role: "user", content: "核对" }],
        fetchImpl: async () =>
          new Response(frames.map((v) => `data: ${JSON.stringify(v)}\n\n`).join(""), {
            headers: { "content-type": "text/event-stream" },
          }),
      });
    await assert.rejects(run(partial), /未收到完成事件/);
    assert.equal((await run([...partial, terminal])).stopReason, reason);
  }
});

test("truncated second tool round preserves reported usage and cannot execute the pending tool", async () => {
  let requests = 0;
  let executed = 0;
  const usage: number[] = [];
  await assert.rejects(
    runApiTurn({
      profile: profile("openai-compatible"),
      modelId: "m",
      thoughtLevel: null,
      systemPrompt: "",
      messages: [{ role: "user", content: "读取标题" }],
      tools: [{ name: "read_title", description: "read", inputSchema: { type: "object" } }],
      executeTool: async () => {
        executed++;
        return { outputText: "title" };
      },
      callbacks: { onUsage: (sample) => usage.push(sample.totalTokens ?? 0) },
      fetchImpl: async () => {
        requests++;
        const frame = {
          choices: [
            {
              delta: {
                tool_calls: [
                  { id: "call-" + requests, index: 0, function: { name: "read_title", arguments: "{}" } },
                ],
              },
              finish_reason: requests === 1 ? "tool_calls" : null,
            },
          ],
          usage: { total_tokens: requests * 5 },
        };
        return new Response(`data: ${JSON.stringify(frame)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    }),
    /未收到完成事件/
  );
  assert.equal(requests, 2);
  assert.equal(executed, 1);
  assert.deepEqual(usage, [5, 10]);
});

test("B3-03: transactional branch fork copies up to anchor user prompt once, excludes original reply & links bidirectionally", async () => {
  const { moveToSystemTrash } = await import("@veloom/shared/SafeTrash.js");
  const { VeloomDatabase } = await import("../apps/desktop/src/Database.js");
  const dir = mkdtempSync(join(tmpdir(), "veloom-b303-db-"));
  try {
    const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
    const proj = db.upsertProject("B303Proj", dir);
    const parent = db.createSession(proj.id, "api:deepseek", "合同条款比对");
    db.updateSessionConfig(parent.id, { modelId: "deepseek-chat" });

    const u1 = db.addMessage({
      sessionId: parent.id,
      role: "user",
      content: "请分析违约金上限条款",
      providerId: "api:deepseek",
    });
    const a1 = db.addMessage({
      sessionId: parent.id,
      role: "assistant",
      content: "DeepSeek 的原始回答（不应带入新分支）",
      providerId: "api:deepseek",
    });
    db.addMessage({
      sessionId: parent.id,
      role: "user",
      content: "后续追问第二轮（不应带入新分支）",
      providerId: "api:deepseek",
    });

    // Anchor on assistant message a1 -> resolves back to user question u1
    const forked = db.forkSessionForModelRetry({
      sessionId: parent.id,
      messageId: a1.id,
      target: { providerId: "api:openai", modelId: "gpt-4.1" },
      targetLabel: "OpenAI · gpt-4.1",
    });

    assert.equal(forked.originalUserMessageId, u1.id);
    assert.equal(forked.copiedCount, 1);
    assert.equal(forked.session.parentSessionId, parent.id);
    assert.equal(forked.session.parentMessageId, u1.id);
    assert.equal(forked.session.branchOriginMessageId, forked.anchorUserMessageId);
    assert.equal(forked.session.providerId, "api:openai");
    assert.equal(forked.session.modelId, "gpt-4.1");

    const branchMsgs = db.listMessages(forked.session.id);
    assert.equal(branchMsgs.length, 1);
    assert.equal(branchMsgs[0]?.id, forked.anchorUserMessageId);
    assert.equal(branchMsgs[0]?.role, "user");
    assert.equal(branchMsgs[0]?.content, "请分析违约金上限条款");

    // Bidirectional jump query from original session finds the child branch
    const children = db.listChildBranches(parent.id);
    assert.equal(children.length, 1);
    assert.equal(children[0]?.sessionId, forked.session.id);
    assert.equal(children[0]?.parentMessageId, u1.id);
    assert.equal(children[0]?.branchOriginMessageId, forked.anchorUserMessageId);

    // Original session remains completely intact
    assert.equal(db.listMessages(parent.id).length, 3);
    assert.equal(db.getSession(parent.id)?.providerId, "api:deepseek");

    // Atomic in-place replacement creates backup for subsequent turns and updates model config atomically
    let backupCreated = false;
    const parentMsgs = db.listMessages(parent.id);
    db.replaceTurnFrom({
      expectedIds: parentMsgs.map((m) => m.id),
      fromIndex: 0,
      expectedProviderId: "api:deepseek",
      nextSessionConfig: { providerId: "api:openai", modelId: "gpt-4.1" },
      user: { sessionId: parent.id, role: "user", content: u1.content, providerId: "api:openai" },
      assistant: {
        sessionId: parent.id,
        role: "assistant",
        content: "OpenAI 原位重答结果",
        providerId: "api:openai",
      },
      onBackupSessionCreated: () => {
        backupCreated = true;
      },
    });
    assert.equal(backupCreated, true);
    assert.equal(db.getSession(parent.id)?.providerId, "api:openai");
    assert.equal(db.getSession(parent.id)?.modelId, "gpt-4.1");
    assert.equal(db.listMessages(parent.id).length, 2);
    assert.equal(db.listMessages(parent.id)[1]?.content, "OpenAI 原位重答结果");
    db.close();
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("B3-03: previewModelSwitchRetry checks vision/local-only/API<->ACP disclosure and executeModelSwitchRetry deduplicates double-clicks", async () => {
  const { registerHooks } = await import("node:module");
  const { moveToSystemTrash } = await import("@veloom/shared/SafeTrash.js");
  const { VeloomDatabase } = await import("../apps/desktop/src/Database.js");
  const { ConfigStore } = await import("@veloom/config-store");

  const mockElectron =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={isReady:()=>false,getVersion:()=>'0.1.0'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const hook = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: mockElectron } : next(name, context);
    },
  });

  const dir = mkdtempSync(join(tmpdir(), "veloom-b303-host-"));
  try {
    const { previewModelSwitchRetry, executeModelSwitchRetry } = await import(
      "../apps/desktop/src/ChatBranchRetry.js"
    );
    const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
    const configStore = new ConfigStore(dir, dir, {
      isAvailable: () => true,
      encrypt: (plain) => Buffer.from(plain, "utf8").toString("base64"),
      decrypt: (stored) => Buffer.from(stored, "base64").toString("utf8"),
    });
    await configStore.upsertApiProfile({
      id: "local-ollama",
      name: "Ollama Local",
      protocol: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "local",
      models: ["qwen2.5:7b"],
      defaultModel: "qwen2.5:7b",
      enabled: true,
    });
    await configStore.upsertApiProfile({
      id: "cloud-deepseek",
      name: "DeepSeek Cloud",
      protocol: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-deepseek-test",
      models: ["deepseek-chat"],
      defaultModel: "deepseek-chat",
      enabled: true,
    });
    await configStore.upsertApiProfile({
      id: "cloud-openai",
      name: "OpenAI Cloud",
      protocol: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-openai-test",
      models: ["gpt-4.1"],
      defaultModel: "gpt-4.1",
      enabled: true,
    });

    const proj = db.upsertProject("LocalOnlyProj", dir);
    const sess = db.createSession(proj.id, "api:local-ollama", "本地机密审查");
    db.updateSessionConfig(sess.id, { modelId: "qwen2.5:7b" });
    const userMsg = db.addMessage({
      sessionId: sess.id,
      role: "user",
      content: "请看这张截图中的金额",
      attachments: [
        {
          id: "img-1",
          kind: "image",
          name: "invoice.png",
          mimeType: "image/png",
          dataBase64: "iVBORw0KGgo=",
        },
      ],
      providerId: "api:local-ollama",
    });
    const asstMsg = db.addMessage({
      sessionId: sess.id,
      role: "assistant",
      content: "本地回答",
      providerId: "api:local-ollama",
    });

    const fakeRt = {
      db,
      configStore,
      loomCore: {
        overview: async () => ({
          options: {
            revision: 1,
            sources: [{ category: "workspace", account: proj.id, localOnly: true }],
          },
        }),
      },
      activeTurns: new Map(),
      liveSessions: new Map(),
      sessionConfigUpdates: new Map(),
      authorizedChatLocalPaths: new Set(),
      cachedPreferences: {},
      extensionConnections: new AbortController(),
      autoTitleEligibleSessions: new Set(),
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      mainWindow: null,
      loomiPopup: null,
    } as unknown as import("../apps/desktop/src/MainRuntime.js").MainRuntime;

    // 1) Non-vision target model (deepseek-chat) blocked when history contains images
    const nonVisionPreview = await previewModelSwitchRetry(fakeRt, {
      sessionId: sess.id,
      messageId: asstMsg.id,
      target: { providerId: "api:cloud-deepseek", modelId: "deepseek-chat" },
      mode: "new_branch",
    });
    assert.equal(nonVisionPreview.ok, false);
    assert.ok(nonVisionPreview.capabilityError?.includes("不支持识图"));

    // 2) Vision cloud model succeeds preview with local->cloud + localOnly disclosure warnings
    const visionPreview = await previewModelSwitchRetry(fakeRt, {
      sessionId: sess.id,
      messageId: asstMsg.id,
      target: { providerId: "api:cloud-openai", modelId: "gpt-4.1" },
      mode: "new_branch",
    });
    assert.equal(visionPreview.ok, true);
    assert.equal(visionPreview.hasLocalOnlyMaterial, true);
    assert.equal(visionPreview.imageAttachmentCount, 1);
    assert.ok(visionPreview.disclosureWarnings.some((w) => w.includes("本机模型切换到云端")));
    assert.ok(visionPreview.disclosureWarnings.some((w) => w.includes("仅本机资料")));

    // 3) Blocked Claude/Anthropic model rejected outright
    const blockedPreview = await previewModelSwitchRetry(fakeRt, {
      sessionId: sess.id,
      messageId: asstMsg.id,
      target: { providerId: "api:cloud-openai", modelId: "claude-sonnet-4" },
      mode: "new_branch",
    });
    assert.equal(blockedPreview.ok, false);
    assert.ok(blockedPreview.error?.includes("已禁用"));

    // 4) Unconfirmed local-only disclosure rejected before creating any branch
    const unconfirmedRes = await executeModelSwitchRetry(fakeRt, null, {
      sessionId: sess.id,
      messageId: asstMsg.id,
      target: { providerId: "api:cloud-openai", modelId: "gpt-4.1" },
      mode: "new_branch",
      confirmedDisclosure: false,
    });
    assert.equal(unconfirmedRes.ok, false);
    assert.equal(db.listChildBranches(sess.id).length, 0);

    // 5) Concurrent double-click deduplication: second call returns { ok: true, deduplicated: true }
    // and never spawns a second branch (simulated via slow overview)
    let releaseOverview!: () => void;
    const overviewGate = new Promise<void>((resolve) => {
      releaseOverview = resolve;
    });
    (fakeRt as unknown as { loomCore: { overview: () => Promise<unknown> } }).loomCore = {
      overview: async () => {
        await overviewGate;
        return { options: { revision: 1, sources: [] } };
      },
    };
    const p1 = executeModelSwitchRetry(fakeRt, null, {
      sessionId: sess.id,
      messageId: userMsg.id,
      target: { providerId: "api:cloud-deepseek", modelId: "deepseek-chat" },
      mode: "new_branch",
    });
    const p2 = executeModelSwitchRetry(fakeRt, null, {
      sessionId: sess.id,
      messageId: userMsg.id,
      target: { providerId: "api:cloud-deepseek", modelId: "deepseek-chat" },
      mode: "new_branch",
    });
    const secondResult = await p2;
    assert.equal(secondResult.ok, true);
    assert.equal(secondResult.deduplicated, true);
    releaseOverview();
    const firstResult = await p1;
    assert.equal(firstResult.ok, false, "non-vision target rejected cleanly after preview");
    assert.equal(db.listChildBranches(sess.id).length, 0, "no branch leaked on failed preview");
    db.close();
  } finally {
    hook.deregister();
    await moveToSystemTrash(dir).catch(() => {});
  }
});
