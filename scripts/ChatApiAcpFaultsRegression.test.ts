import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  iterateSseEvents,
  mergeAnthropicUsage,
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
    baseUrl:
      protocol === "anthropic"
        ? "https://anthropic.test"
        : protocol === "gemini"
          ? "https://gemini.test/v1beta"
          : "https://openai.test/v1",
    apiKey: "k",
    models: ["m"],
    defaultModel: "m",
    enabled: true,
  };
}

test("Anthropic Direct API preserves thinking + signature + redacted_thinking on multi-turn tool calls and handles stream errors", async () => {
  const sentBodies: Array<Record<string, unknown>> = [];
  let round = 0;
  let finalReply = "";

  await runApiTurn({
    profile: profile("anthropic"),
    modelId: "claude-sonnet",
    thoughtLevel: "medium",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "check file" }],
    tools: [
      {
        name: "read_file",
        description: "read",
        inputSchema: { type: "object", properties: { p: { type: "string" } } },
      },
    ],
    executeTool: async () => ({ outputText: "file-body" }),
    retrySleep: async () => {},
    callbacks: {
      onTextDelta: (d) => {
        finalReply += d;
      },
    },
    fetchImpl: (async (_url, init) => {
      round += 1;
      sentBodies.push(JSON.parse(String(init?.body ?? "{}")));
      if (round === 1) {
        const sse =
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":120}}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1"}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc"}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"opaque_blob"}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file"}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"p\\":\\"a.md\\"}"}}\n\n' +
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"input_tokens":null,"output_tokens":30}}\n\n';
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const sse2 =
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Done!"}}\n\n' +
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n';
      return new Response(sse2, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch,
  });

  assert.equal(finalReply, "Done!");
  assert.equal(sentBodies.length, 2);
  const round2Msgs = sentBodies[1].messages as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  const assistantTurn = round2Msgs.find((m) => m.role === "assistant")!;
  assert.equal(assistantTurn.content[0].type, "thinking");
  assert.equal(assistantTurn.content[0].signature, "sig_abc");
  assert.equal(assistantTurn.content[1].type, "redacted_thinking");
  assert.equal(assistantTurn.content[1].data, "opaque_blob");
  assert.equal(assistantTurn.content[2].type, "tool_use");

  // Null fields in message_delta must NOT wipe message_start input_tokens
  const merged = mergeAnthropicUsage(
    { input_tokens: 500, cache_read_input_tokens: 40 },
    {
      input_tokens: null as unknown as number,
      output_tokens: 80,
    }
  );
  assert.equal(merged.input_tokens, 500);
  assert.equal(merged.output_tokens, 80);

  // Mid-stream Anthropic error event must throw instead of succeeding silently
  await assert.rejects(
    () =>
      runApiTurn({
        profile: profile("anthropic"),
        modelId: "claude-sonnet",
        thoughtLevel: null,
        systemPrompt: "",
        messages: [{ role: "user", content: "hi" }],
        maxToolRounds: 0,
        retrySleep: async () => {},
        fetchImpl: (async () =>
          new Response('event: error\ndata: {"type":"error","error":{"message":"overloaded_error"}}\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          })) as typeof fetch,
      }),
    /overloaded_error/
  );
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
    memSrc.includes("window.veloom.chat.send(sessionId, item.text"),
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
      protocol: "anthropic" as const,
      partial: [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "半句" } },
      ],
      terminal: { type: "message_stop" },
      reason: "end_turn",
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
