import assert from "node:assert/strict";
import test from "node:test";
import {
  coreCompletion,
  coreEngineCompletion,
  resetCoreModelCircuitBreaker,
} from "../apps/desktop/src/CoreModel.js";
import { coreProvider, coreRoute } from "../apps/desktop/src/CoreProvider.js";
import { hash, isHighThoughtLevel, type Request } from "../packages/context-loom/src/core/Contracts.js";
import type { CoreProgress, SourceCoverage } from "../packages/shared/src/LoomCoreTypes.js";
import type { ApiProviderProfile } from "../packages/shared/src/Types.js";
import { continuableSources, shouldAutoContinueBacklog } from "../packages/ui/src/components/CoreOverview.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";

function makeReq(stage: Request["stage"] = "S1", input = '{"blocks":[]}'): Request {
  return {
    stage,
    system: "return json only",
    input,
    hash: hash(stage, "return json only", input),
  };
}

test("CoreModel omits artificial max_tokens for OpenAI-compatible & Gemini unregistered models, blocks Anthropic/Claude, and detects context overflow", async () => {
  resetCoreModelCircuitBreaker();

  // 1. OpenAI-compatible unregistered reasoning model: no max_tokens / max_completion_tokens
  const openAiProfile: ApiProviderProfile = {
    id: "opencode-test",
    name: "OpenCode",
    protocol: "openai-compatible",
    baseUrl: "https://opencode.example.test/v1",
    apiKey: "sk-test",
    models: ["deepseek-reasoning-flash"],
    defaultModel: "deepseek-reasoning-flash",
    enabled: true,
  };
  let seenOpenAiBody: Record<string, unknown> = {};
  const openAiReply = await coreCompletion(
    openAiProfile,
    "deepseek-reasoning-flash",
    makeReq(),
    new AbortController().signal,
    async (_url, init) => {
      seenOpenAiBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        model: "deepseek-reasoning-flash",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: '{"ok":true}' } }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      });
    }
  );
  assert.equal(openAiReply.text, '{"ok":true}');
  assert.equal("max_tokens" in seenOpenAiBody, false);
  assert.equal("max_completion_tokens" in seenOpenAiBody, false);

  // 2. Gemini unregistered future model: no maxOutputTokens cap
  const geminiProfile: ApiProviderProfile = {
    id: "gemini-test",
    name: "Gemini",
    protocol: "gemini",
    baseUrl: "https://gemini.example.test/v1beta",
    apiKey: "gm-test",
    models: ["gemini-9-custom"],
    defaultModel: "gemini-9-custom",
    enabled: true,
  };
  let seenGeminiBody: Record<string, unknown> = {};
  const geminiReply = await coreCompletion(
    geminiProfile,
    "gemini-9-custom",
    makeReq(),
    new AbortController().signal,
    async (_url, init) => {
      seenGeminiBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        modelVersion: "gemini-9-custom",
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"ok":true}' }] } }],
      });
    }
  );
  assert.equal(geminiReply.text, '{"ok":true}');
  assert.equal(
    (seenGeminiBody.generationConfig as Record<string, unknown> | undefined)?.maxOutputTokens,
    undefined
  );

  // 3. Blocked Anthropic protocol / Claude models fail closed before any network request
  let blockedCalls = 0;
  await assert.rejects(
    coreCompletion(
      {
        ...openAiProfile,
        protocol: "anthropic" as unknown as ApiProviderProfile["protocol"],
        baseUrl: "https://api.anthropic.com/v1",
      },
      "claude-sonnet-4",
      makeReq(),
      new AbortController().signal,
      async () => {
        blockedCalls += 1;
        return Response.json({});
      }
    ),
    /已禁用/
  );
  assert.equal(blockedCalls, 0);

  // 4. HTTP 400 context_length_exceeded and HTTP 413 map cleanly to sanitized overflow error without leaking body
  await assert.rejects(
    coreCompletion(
      openAiProfile,
      "deepseek-reasoning-flash",
      makeReq(),
      new AbortController().signal,
      async () =>
        new Response(
          '{"error":{"code":"context_length_exceeded","message":"maximum context length exceeded secret-internal-host"}}',
          { status: 400 }
        )
    ),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.equal(msg, "本次输入超出所选模型上下文上限");
      assert.equal(msg.includes("secret-internal-host"), false);
      return true;
    }
  );
  await assert.rejects(
    coreCompletion(
      openAiProfile,
      "deepseek-reasoning-flash",
      makeReq(),
      new AbortController().signal,
      async () => new Response("payload too large", { status: 413 })
    ),
    /本次输入超出所选模型上下文上限/
  );
});

test("isHighThoughtLevel identifies high/max reasoning effort levels cleanly", () => {
  assert.equal(isHighThoughtLevel("high"), true);
  assert.equal(isHighThoughtLevel("max"), true);
  assert.equal(isHighThoughtLevel("HIGH"), true);
  assert.equal(isHighThoughtLevel("medium"), false);
  assert.equal(isHighThoughtLevel("low"), false);
  assert.equal(isHighThoughtLevel(null), false);
  assert.equal(isHighThoughtLevel(undefined), false);
});

test("CoreOverview backlog helpers gate auto-continuation and pick continuable sources", () => {
  const baseProgress: CoreProgress = {
    runId: "r1",
    stage: "S4",
    status: "partial",
    startedAt: "2026-12-16T00:00:00.000Z",
    issues: ["已达本轮归纳限额，保留未处理的材料块，更新时继续"],
    calls: [
      {
        stage: "S1",
        inputHash: "h1",
        model: fixtureModel,
        reported: fixtureModel,
        attempt: 1,
        elapsedMs: 100,
      },
    ],
  };
  assert.equal(shouldAutoContinueBacklog(baseProgress), true);
  // Real error mixed in must stop auto-continuation
  assert.equal(
    shouldAutoContinueBacklog({
      ...baseProgress,
      issues: [...baseProgress.issues, "片段提取 · 1 块尚未归纳 · 本次输入超出所选模型上下文上限"],
    }),
    false
  );
  // Cancelled or zero-progress run must never auto-continue
  assert.equal(shouldAutoContinueBacklog({ ...baseProgress, status: "cancelled" }), false);
  assert.equal(shouldAutoContinueBacklog({ ...baseProgress, calls: [], sources: [] }), false);

  const cov: SourceCoverage[] = [
    {
      source: "workspace:a",
      category: "workspace",
      label: "A",
      status: "complete",
      from: "",
      until: "",
      received: 6,
      blocks: 6,
      processed: 0,
      gaps: [],
    },
    {
      source: "workspace:b",
      category: "workspace",
      label: "B",
      status: "complete",
      from: "",
      until: "",
      received: 2,
      blocks: 2,
      processed: 2,
      gaps: [],
    },
  ];
  assert.deepEqual(continuableSources({ coverage: cov }), ["workspace:a"]);
});

test("High thoughtLevel streams SSE by default, rejects truncated SSE streams without finish_reason, and unlocks reasoning-only caps", async () => {
  resetCoreModelCircuitBreaker();
  const profile: ApiProviderProfile = {
    id: "opencode-high",
    name: "OpenCode High",
    protocol: "openai-compatible",
    baseUrl: "https://opencode.example.test/v1",
    apiKey: "sk-high",
    models: ["deepseek-reasoning-flash"],
    defaultModel: "deepseek-reasoning-flash",
    enabled: true,
  };
  const plan = coreProvider(
    {
      defaultProviderId: "api:opencode-high",
      defaultModelId: "deepseek-reasoning-flash",
      defaultThoughtLevel: "high",
    },
    [profile]
  );
  const route = coreRoute(plan, "S1");

  // 1. High thoughtLevel automatically requests SSE stream + stream_options and falls back if stream_options is unsupported
  const seenPayloads: Array<{ stream?: boolean; stream_options?: unknown; reasoning_effort?: string }> = [];
  const sseReply = await coreEngineCompletion(
    route,
    makeReq("S1"),
    new AbortController().signal,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        stream?: boolean;
        stream_options?: unknown;
        reasoning_effort?: string;
      };
      seenPayloads.push(body);
      if (body.stream_options) {
        return new Response('{"error":{"message":"Unknown field stream_options"}}', { status: 400 });
      }
      const sse = [
        "data: " +
          JSON.stringify({
            model: "deepseek-reasoning-flash",
            choices: [{ delta: { role: "assistant", reasoning_content: "deep thought..." } }],
          }),
        "data: " +
          JSON.stringify({
            model: "deepseek-reasoning-flash",
            choices: [{ delta: { content: '{"results":[]}' }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 2400, total_tokens: 2500 },
          }),
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
  );
  assert.equal(seenPayloads.length, 2);
  assert.equal(seenPayloads[0]?.stream, true);
  assert.equal(seenPayloads[0]?.reasoning_effort, "high");
  assert.ok(seenPayloads[0]?.stream_options);
  assert.equal(seenPayloads[1]?.stream, true);
  assert.equal(seenPayloads[1]?.stream_options, undefined);
  assert.equal(sseReply.text, '{"results":[]}');
  assert.equal(sseReply.tokens, 2500);

  // 2. Dropped SSE stream without finish_reason must be REJECTED (never fabricated as "stop")
  const droppedReply = await coreEngineCompletion(
    route,
    makeReq("S1"),
    new AbortController().signal,
    async () => {
      const partialSse =
        "data: " +
        JSON.stringify({
          model: "deepseek-reasoning-flash",
          choices: [{ delta: { role: "assistant", content: '{"results":[]}' } }],
        }) +
        "\n\n";
      return new Response(partialSse, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    undefined,
    undefined,
    undefined,
    undefined,
    { maxRetries: 0, preferStream: true }
  );
  assert.equal(droppedReply.text, "");
  assert.ok(droppedReply.rejected?.includes("不完整"));

  // 3. Reasoning-only truncation (empty content + finish_reason="length" + outputTokens=8192) still unlocks max_tokens
  resetCoreModelCircuitBreaker();
  const unlockMaxSeen: Array<number | undefined> = [];
  const unlockedReasoning = await coreEngineCompletion(
    route,
    makeReq("S1"),
    new AbortController().signal,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { max_tokens?: number };
      unlockMaxSeen.push(body.max_tokens);
      if (body.max_tokens === undefined) {
        return Response.json({
          model: "deepseek-reasoning-flash",
          choices: [{ finish_reason: "length", message: { role: "assistant", content: "" } }],
          usage: { prompt_tokens: 2000, completion_tokens: 8192, total_tokens: 10192 },
        });
      }
      return Response.json({
        model: "deepseek-reasoning-flash",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: '{"ok":true}' } }],
        usage: { prompt_tokens: 2000, completion_tokens: 11200, total_tokens: 13200 },
      });
    },
    undefined,
    undefined,
    undefined,
    undefined,
    { maxRetries: 0, unlockTruncatedOutput: true, preferStream: false }
  );
  assert.deepEqual(unlockMaxSeen, [undefined, 32768]);
  assert.equal(unlockedReasoning.text, '{"ok":true}');
});
