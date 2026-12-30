import assert from "node:assert/strict";
import test from "node:test";
import {
  coreCompletion,
  coreEngineCompletion,
  resetCoreModelCircuitBreaker,
} from "../apps/desktop/src/CoreModel.js";
import { coreProvider, coreRoute } from "../apps/desktop/src/CoreProvider.js";
import { hash, type Request } from "../packages/context-loom/src/core/Contracts.js";
import {
  compactMatterMaterial,
  isCallTimeoutMessage,
  isContextOverflowMessage,
  isHighThoughtLevel,
  isOutputTruncationMessage,
  isSplittableBatchError,
} from "../packages/context-loom/src/core/PromptBudget.js";
import type { Observation } from "../packages/context-loom/src/core/Evidence.js";
import type { CoreProgress, SourceCoverage } from "../packages/shared/src/LoomCoreTypes.js";
import type { ApiProviderProfile } from "../packages/shared/src/Types.js";
import { continuableSources, shouldAutoContinueBacklog } from "../packages/ui/src/components/CoreOverview.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { workspace } from "./fixtures/CoreSamples.js";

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

test("PromptBudget classifies overflow/truncation/timeout errors and compactMatterMaterial preserves pinned requests & multi-origin coverage", () => {
  assert.equal(isHighThoughtLevel("high"), true);
  assert.equal(isHighThoughtLevel("max"), true);
  assert.equal(isHighThoughtLevel("low"), false);
  assert.equal(isContextOverflowMessage("本次输入超出所选模型上下文上限"), true);
  assert.equal(isOutputTruncationMessage("模型输出截断，请限制关系数量和摘要篇幅"), true);
  assert.equal(isCallTimeoutMessage("模型单次响应超时，已保留当前断点"), true);
  assert.equal(isSplittableBatchError("本次输入超出所选模型上下文上限"), true);
  assert.equal(isSplittableBatchError("模型输出截断"), true);
  assert.equal(isSplittableBatchError("模型单次响应超时"), true);
  assert.equal(isSplittableBatchError("普通权限错误"), false);

  // Test compactMatterMaterial directly on a massive 70,000-char payload (exceeding old 56k cap)
  const manyObs: Observation[] = Array.from({ length: 160 }, (_, idx) => {
    const id = `orig-${idx % 4}`;
    const quote =
      `城市花园计划第 ${idx + 1} 条背景明细：` + "详细说明文本".repeat(40) + ` 数值 ${idx + 1} 万元。`;
    return {
      view: {
        id: `view-${idx}`,
        source: workspace.source,
        origin: id,
        version: "rev-a",
        locator: `doc-${idx % 4}.md`,
        title: `doc-${idx % 4}.md`,
        when: new Date(Date.parse("2026-12-01T00:00:00.000Z") + idx * 3600_000).toISOString(),
        actor: "tester",
        quote,
        start: 0,
        end: quote.length,
        positions: [`doc-${idx % 4}.md`],
        type: idx === 5 ? "request" : "fact",
        subject: idx === 5 ? "陈澈" : "运营组",
        attribute: "预算明细",
        value: `${idx + 1}万元`,
        effective: "",
      },
      original: {
        id,
        source: workspace.source,
        object: `doc-${idx % 4}.md`,
        origin: id,
        version: "rev-a",
        locator: `doc-${idx % 4}.md`,
        title: `doc-${idx % 4}.md`,
        when: new Date(Date.parse("2026-12-01T00:00:00.000Z") + idx * 3600_000).toISOString(),
        actor: "tester",
        text: quote,
        collected: "2026-12-08T04:00:00.000Z",
        account: workspace.account,
        domain: "work",
        category: "workspace",
      },
      alternatives: [id],
      claim: {
        topic: "城市花园计划",
        period: "2026年四季度",
        group: "运营组",
        subject: idx === 5 ? "陈澈" : "运营组",
        attribute: "预算明细",
        value: `${idx + 1}万元`,
        kind: idx === 5 ? "request" : "fact",
        quote,
        effective: "",
        start: 0,
        end: quote.length,
      },
    };
  });
  const bigPayload = {
    topic: "城市花园计划",
    period: "2026年四季度",
    group: "运营组",
    me: "陈澈",
    backupHistory: [{ asOf: "2026-11-01", recordedAt: "2026-11-01", text: "历史备份".repeat(400) }],
    notes: [],
    decisions: [],
    facts: manyObs.map((f, i) => ({
      n: i + 1,
      source: "workspace",
      doc: f.original.id.slice(0, 8),
      title: f.original.title,
      scope: ["城市花园计划", "运营组", "2026年四季度"],
      when: f.original.when,
      kind: f.claim.kind,
      subject: f.claim.subject,
      attribute: f.claim.attribute,
      value: f.claim.value,
      quote: f.claim.quote,
      status: "有效",
    })),
  };
  assert.ok(JSON.stringify(bigPayload).length > 65_000);
  const compacted = compactMatterMaterial(
    bigPayload,
    manyObs,
    "2026-12-08T04:00:00.000Z",
    20_000,
    new Set([6])
  );
  assert.equal(compacted.compacted, true);
  assert.ok(JSON.stringify(compacted.payload).length <= 20_000);
  // Original 1-based n=6 (pinned request) is strictly preserved!
  assert.ok(compacted.payload.facts.some((f) => f.n === 6));
  // All 4 distinct origins remain represented!
  const originsKept = new Set(compacted.payload.facts.map((f) => manyObs[f.n - 1]!.original.origin));
  assert.equal(originsKept.size, 4);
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
