import assert from "node:assert/strict";
import test from "node:test";
import {
  coreCompletion,
  coreEngineCompletion,
  resetCoreModelCircuitBreaker,
} from "../apps/desktop/src/CoreModel.js";
import { coreProvider, coreRoute } from "../apps/desktop/src/CoreProvider.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { hash, type Request, type Services } from "../packages/context-loom/src/core/Contracts.js";
import { completeParagraphs } from "../packages/context-loom/src/core/LibraryMeaning.js";
import type { LibraryDraft } from "../packages/context-loom/src/core/LibraryDraft.js";
import type { StoredClaim } from "../packages/context-loom/src/core/LibraryStorage.js";
import { compactMatterMaterial } from "../packages/context-loom/src/core/PromptBudget.js";
import type { Observation } from "../packages/context-loom/src/core/Evidence.js";
import type { CoreProgress, SourceCoverage } from "../packages/shared/src/LoomCoreTypes.js";
import type { ApiProviderProfile } from "../packages/shared/src/Types.js";
import { continuableSources, shouldAutoContinueBacklog } from "../packages/ui/src/components/CoreOverview.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { original, samples, workspace } from "./fixtures/CoreSamples.js";

function makeReq(stage: Request["stage"] = "S1", input = '{"blocks":[]}'): Request {
  return {
    stage,
    system: "return json only",
    input,
    hash: hash(stage, "return json only", input),
  };
}

test("CoreModel omits artificial max_tokens for OpenAI-compatible & Gemini unregistered models, falls back on Anthropic cap, and detects context overflow", async () => {
  resetCoreModelCircuitBreaker();

  // 1. OpenAI-compatible unregistered reasoning model (e.g. deepseek-v4.1-flash): no max_tokens / max_completion_tokens
  const openAiProfile: ApiProviderProfile = {
    id: "opencode-test",
    name: "OpenCode",
    protocol: "openai-compatible",
    baseUrl: "https://opencode.example.test/v1",
    apiKey: "sk-test",
    models: ["deepseek-v4.1-flash"],
    defaultModel: "deepseek-v4.1-flash",
    enabled: true,
  };
  let seenOpenAiBody: Record<string, unknown> = {};
  const openAiReply = await coreCompletion(
    openAiProfile,
    "deepseek-v4.1-flash",
    makeReq(),
    new AbortController().signal,
    async (_url, init) => {
      seenOpenAiBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        model: "deepseek-v4.1-flash",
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

  // 3. Anthropic requires max_tokens and automatically lowers on HTTP 400 model max_tokens error
  const anthropicProfile: ApiProviderProfile = {
    id: "anthropic-test",
    name: "Anthropic",
    protocol: "anthropic",
    baseUrl: "https://anthropic.example.test/v1",
    apiKey: "sk-ant-test",
    models: ["claude-legacy-custom"],
    defaultModel: "claude-legacy-custom",
    enabled: true,
  };
  const anthropicMaxSeen: number[] = [];
  const anthropicReply = await coreCompletion(
    anthropicProfile,
    "claude-legacy-custom",
    makeReq(),
    new AbortController().signal,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { max_tokens: number };
      anthropicMaxSeen.push(body.max_tokens);
      if (anthropicMaxSeen.length === 1) {
        return new Response(
          JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: "max_tokens: 16384 > 8192" },
          }),
          { status: 400 }
        );
      }
      return Response.json({
        model: "claude-legacy-custom",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: '{"ok":true}' }],
      });
    }
  );
  assert.equal(anthropicReply.text, '{"ok":true}');
  assert.deepEqual(anthropicMaxSeen, [16384, 8192]);

  // 4. HTTP 400 context_length_exceeded and HTTP 413 map cleanly to sanitized overflow error without leaking body
  await assert.rejects(
    coreCompletion(
      openAiProfile,
      "deepseek-v4.1-flash",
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
      "deepseek-v4.1-flash",
      makeReq(),
      new AbortController().signal,
      async () => new Response("payload too large", { status: 413 })
    ),
    /本次输入超出所选模型上下文上限/
  );
});

test("S1 adaptively splits batches on output truncation and context overflow, extracting all 6 blocks in one run", async (t) => {
  const h = setUp(t, [workspace]);
  const docs = Array.from({ length: 6 }, (_, i) =>
    original(
      `运营组 2026年四季度 城市花园样本${i + 1}。当前进度为第${i + 1}阶段，预算为${(i + 1) * 10}万元。`,
      `f${i + 1}.md`
    )
  );
  h.set(workspace, ...docs);

  const observedBatchSizes: number[] = [];
  const truncatingService: Services = {
    ...h.service,
    async infer(req, signal) {
      if (req.stage !== "S1") return h.service.infer(req, signal);
      const parsed = JSON.parse(req.input) as { blocks: unknown[] };
      observedBatchSizes.push(parsed.blocks.length);
      // Simulate a model that truncates whenever more than 2 blocks are sent in a single S1 prompt.
      if (parsed.blocks.length > 2) {
        return {
          reported: fixtureModel,
          text: "",
          rejected: "模型输出截断，请限制关系数量和摘要篇幅",
        };
      }
      return h.service.infer(req, signal);
    },
  };

  const result = await h.run(truncatingService);
  assert.equal(result.status, "completed", JSON.stringify(result.issues));
  assert.equal(h.journal.coverage()[0]?.processed, 6);
  assert.equal(h.journal.coverage()[0]?.blocks, 6);
  // First batch of 6 splits -> 3 (truncates -> 2 + 1) + 3 (capped to 2 + 1 or split)
  assert.equal(observedBatchSizes[0], 6);
  assert.ok(observedBatchSizes.includes(3));
  assert.ok(observedBatchSizes.includes(2));
});

test("S2/S3 lifts the old 56k char wall and reactively compacts oversized matters when a small model overflows", async (t) => {
  const h = setUp(t, [workspace]);
  // Create a matter with many background facts across 4 files so S2 analyzeRequest exceeds 10k chars.
  const files = Array.from({ length: 12 }, (_, idx) => {
    const day = String(1 + (idx % 7)).padStart(2, "0");
    return original(
      `运营组 2026年四季度 城市花园计划。第${idx + 1}号排查记录：` +
        `场地与管网方案背景补充说明。`.repeat(14) +
        (idx === 0
          ? "陈澈，请你周五前确认是否按120万元上报预算。"
          : `分项${idx + 1}预算测算为${10 + idx}万元。`),
      `garden-${String(idx + 1).padStart(2, "0")}.md`,
      { when: `2026-12-${day}T02:00:00.000Z` }
    );
  });
  h.set(workspace, ...files);

  // Also test compactMatterMaterial directly on a massive 70,000-char payload (exceeding old 56k cap)
  const manyObs: Observation[] = Array.from({ length: 160 }, (_, idx) => {
    const id = `orig-${idx % 4}`;
    const quote =
      `城市花园计划第 ${idx + 1} 条背景明细：` + "详细说明文本".repeat(40) + ` 数值 ${idx + 1} 万元。`;
    return {
      view: {
        id: `v-${idx}`,
        source: workspace.source,
        origin: id,
        version: "v1",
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
        version: "v1",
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

  // End-to-end: test S2 analyzeRequest reactive shrink when small model overflows
  const analyzeInputSizes: number[] = [];
  const tightContextService: Services = {
    ...h.service,
    async infer(req, signal) {
      if (req.stage === "S2") {
        const parsed = JSON.parse(req.input) as { facts?: unknown[] };
        if (Array.isArray(parsed.facts)) {
          analyzeInputSizes.push(req.input.length);
          if (analyzeInputSizes.length === 1) {
            throw new Error("本次输入超出所选模型上下文上限");
          }
        }
      }
      return h.service.infer(req, signal);
    },
  };
  const runResult = await h.run(tightContextService);
  assert.equal(runResult.status, "completed", JSON.stringify(runResult.issues));
  assert.ok(
    analyzeInputSizes.length >= 2 && analyzeInputSizes[1]! < analyzeInputSizes[0]!,
    `Expected S2 analyzeRequest to shrink reactively, saw: ${JSON.stringify(analyzeInputSizes)}`
  );
});

test("S2 memory authoring (completeParagraphs) adaptively splits multi-unit batches on truncation or context overflow", async () => {
  const proof = new Map<string, StoredClaim>();
  const originals = new Map();
  const parts: LibraryDraft["parts"] = [];
  for (let i = 1; i <= 4; i += 1) {
    const refId = `ref-${i}`;
    const originId = `orig-${i}`;
    const quote = `2026年四季度分项${i}仅在满足验收条件并且财务复核通过时才拨付${i * 10}万元，除非另行通知。`;
    originals.set(originId, {
      id: originId,
      source: workspace.source,
      object: `p${i}.md`,
      origin: originId,
      version: "v1",
      locator: `p${i}.md`,
      title: `p${i}.md`,
      when: `2026-12-0${i}T04:00:00.000Z`,
      actor: "tester",
      text: quote,
      collected: "2026-12-08T04:00:00.000Z",
      account: workspace.account,
      domain: "work",
      category: "workspace",
    });
    proof.set(refId, {
      authority: workspace.source,
      physical: workspace.source,
      label: {
        id: `rec-${i}`,
        domain: "work",
        group: "运营组",
        topic: `专案${i}`,
        period: "2026年四季度",
      },
      evidence: {
        id: refId,
        source: workspace.source,
        locator: `p${i}.md`,
        version: "v1",
        origin: originId,
        when: `2026-12-0${i}T04:00:00.000Z`,
        actor: "tester",
        title: `p${i}.md`,
        quote,
        start: 0,
        end: quote.length,
        positions: [`p${i}.md`],
        type: "fact",
        subject: `分项${i}`,
        attribute: "拨付条件",
        value: `${i * 10}万元`,
        effective: "",
      },
    });
    parts.push({
      key: `part-${i}`,
      topic: `专案${i}`,
      period: "2026年四季度",
      refs: [{ record: `rec-${i}`, ref: refId }],
      text: "",
      needsSynthesis: true,
    });
  }
  const draft: LibraryDraft = {
    slot: "slot-split",
    title: "测试分批",
    role: "matter",
    priority: 1,
    parts,
  };

  const unitCounts: number[] = [];
  await completeParagraphs(
    [draft],
    workspace,
    proof,
    [workspace],
    async (_name, request, verify, _guard, splittable) => {
      const parsed = JSON.parse(request.input) as {
        units: Array<{ unit: number; facts: Array<{ topic: string; value: string }> }>;
      };
      unitCounts.push(parsed.units.length);
      if (parsed.units.length > 2) {
        assert.equal(splittable, true);
        throw new Error("模型输出截断，请限制关系数量和摘要篇幅");
      }
      return verify({
        paragraphs: parsed.units.map((u) => ({
          unit: u.unit,
          text: `${u.facts[0]!.topic}只有在满足验收条件且财务复核通过的前提下才予以拨付${u.facts[0]!.value}，除非另行通知。`,
        })),
      });
    },
    () => {},
    originals
  );

  assert.deepEqual(unitCounts, [4, 2, 2]);
  assert.equal(draft.parts.length, 4);
  assert.ok(draft.parts.every((p) => !p.needsSynthesis && p.text.length > 10));
});

test("Journal.visibleProgress retains same-scope previousIssues across zero-call manual cancel and backlog helpers gate auto-continuation", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original(samples.role, "a"));

  // Run 1 fails S1 with truncation
  const failRun = await h.run({
    ...h.service,
    async infer(req, signal) {
      if (req.stage === "S1") {
        return { reported: fixtureModel, text: "", rejected: "模型输出截断，请限制关系数量和摘要篇幅" };
      }
      return h.service.infer(req, signal);
    },
  });
  assert.equal(failRun.status, "partial");

  // Run 2 starts and is cancelled before any model call completes
  const grant = h.journal.start(fixtureModel, h.db.auth.revision, "2026-12-16T01:00:00.000Z", {
    trigger: "retry",
  });
  assert.ok(grant.runId);
  h.journal.cancel(true);

  const visible = h.journal.visibleProgress();
  assert.equal(visible?.status, "cancelled");
  assert.equal(visible?.calls.length, 0);
  assert.ok(
    visible?.previousIssues?.some((m) => m.includes("模型输出截断")),
    JSON.stringify(visible)
  );

  // Scope revision change must never leak previousIssues from old scope
  h.journal.configure(
    { ...h.db.auth, selection: { ...h.db.auth.selection, role: "新角色" } },
    h.db.auth.revision
  );
  const afterScopeChange = h.journal.visibleProgress();
  assert.equal(afterScopeChange?.previousIssues, undefined);

  // Backlog continuation helpers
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

test("High thoughtLevel streams SSE by default, rejects truncated SSE streams without finish_reason, unlocks reasoning-only caps, and S1 batches/splits cleanly on high effort & timeout", async (t) => {
  resetCoreModelCircuitBreaker();
  const profile: ApiProviderProfile = {
    id: "opencode-high",
    name: "OpenCode High",
    protocol: "openai-compatible",
    baseUrl: "https://opencode.example.test/v1",
    apiKey: "sk-high",
    models: ["deepseek-v4.1-flash"],
    defaultModel: "deepseek-v4.1-flash",
    enabled: true,
  };
  const plan = coreProvider(
    {
      defaultProviderId: "api:opencode-high",
      defaultModelId: "deepseek-v4.1-flash",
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
            model: "deepseek-v4.1-flash",
            choices: [{ delta: { role: "assistant", reasoning_content: "deep thought..." } }],
          }),
        "data: " +
          JSON.stringify({
            model: "deepseek-v4.1-flash",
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
          model: "deepseek-v4.1-flash",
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
          model: "deepseek-v4.1-flash",
          choices: [{ finish_reason: "length", message: { role: "assistant", content: "" } }],
          usage: { prompt_tokens: 2000, completion_tokens: 8192, total_tokens: 10192 },
        });
      }
      return Response.json({
        model: "deepseek-v4.1-flash",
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

  // 4. High thoughtLevel S1 splits 6 rich files into <=2-block batches proactively AND splits 2->1+1 on call timeout
  const h = setUp(t, [workspace]);
  const sixDocs = Array.from({ length: 6 }, (_, i) =>
    original(
      `运营组 2026年四季度 华东高思考专项。第${i + 1}号排查记录：` +
        `场地与管网方案背景补充说明。`.repeat(24) +
        `分项${i + 1}预算测算为${(i + 1) * 10}万元。`,
      `h${i + 1}.md`
    )
  );
  h.set(workspace, ...sixDocs);

  const highBatchSizes: number[] = [];
  let timedOutOnce = false;
  const grant = h.journal.start(fixtureModel, h.db.auth.revision, undefined, {
    trigger: "manual",
    thoughtLevel: "high",
    readers: {
      [workspace.source]: { provider: "api:opencode-high", model: fixtureModel, thoughtLevel: "high" },
    },
  });
  const highRes = await new Pipeline(
    h.journal,
    grant,
    {
      ...h.service,
      async infer(req, signal) {
        if (req.stage === "S1") {
          const parsed = JSON.parse(req.input) as { blocks: unknown[] };
          highBatchSizes.push(parsed.blocks.length);
          if (!timedOutOnce && parsed.blocks.length === 2) {
            timedOutOnce = true;
            throw new Error("模型单次响应超时，已保留当前断点");
          }
        }
        return h.service.infer(req, signal);
      },
    },
    new AbortController().signal
  ).execute();
  assert.equal(highRes.status, "completed", JSON.stringify(highRes.issues));
  assert.equal(h.journal.coverage()[0]?.processed, 6);
  assert.ok(
    highBatchSizes.every((n) => n <= 2),
    `Expected <=2 blocks for high thinking: ${highBatchSizes}`
  );
  assert.ok(highBatchSizes.includes(1), `Expected 2->1+1 split after timeout: ${highBatchSizes}`);
});
