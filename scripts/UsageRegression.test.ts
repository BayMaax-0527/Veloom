import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { runApiTurn, type RunApiTurnOptions } from "../packages/acp-gateway/src/ApiClient.js";
import type { ApiProtocol, UsageInfo } from "../packages/shared/src/Types.js";

function turn(protocol: ApiProtocol, fetchImpl: typeof fetch, receipts: UsageInfo[]): RunApiTurnOptions {
  return {
    profile: {
      id: "test",
      name: "Test",
      protocol,
      enabled: true,
      baseUrl: "http://fixture.invalid",
      apiKey: "",
      models: ["test"],
      defaultModel: "test",
    },
    modelId: null,
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "test" }],
    fetchImpl,
    callbacks: { onUsage: (usage) => receipts.push(usage) },
  };
}

function sse(...frames: object[]): Response {
  return new Response(frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

async function temporaryDatabase(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "veloom-usage-regression-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "usage.sqlite");
}

test("OpenAI stream requests usage and records the provider total including its reasoning subset", async (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const receipts: UsageInfo[] = [];
  const usage = {
    total_tokens: 140,
    prompt_tokens: 100,
    completion_tokens: 40,
    completion_tokens_details: { reasoning_tokens: 25 },
  };
  await runApiTurn(
    turn(
      "openai-compatible",
      async (_url, options) => {
        const body = JSON.parse(String(options?.body));
        assert.equal(body.stream_options.include_usage, true);
        return sse(
          { choices: [{ delta: { content: "answer" }, finish_reason: "stop" }], usage: null },
          { choices: [], usage }
        );
      },
      receipts
    )
  );
  assert.equal(receipts.length, 1);
  db.recordUsageEvent({ source: "chat", providerId: "api:fixture", ...receipts[0] });
  const { totals } = db.getUsageStats("all");
  assert.deepEqual(
    [
      totals.inputTokens,
      totals.outputTokens,
      totals.thoughtTokens,
      totals.totalTokens,
      totals.reportedTokenTurns,
    ],
    [100, 40, 25, 140, 1]
  );
});

test("OpenAI distinguishes an actual zero from an endpoint that rejects stream options and omits usage", async (t) => {
  const receipts: UsageInfo[] = [];
  const requests: boolean[] = [];
  await runApiTurn(
    turn(
      "openai-compatible",
      async (_url, options) => {
        const requested = Boolean(JSON.parse(String(options?.body)).stream_options);
        requests.push(requested);
        if (requested) return Response.json({ error: "Unknown field: stream_options" }, { status: 400 });
        return sse({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] });
      },
      receipts
    )
  );
  assert.deepEqual(requests, [true, false]);
  assert.equal(receipts.length, 0);
  await runApiTurn(
    turn(
      "openai-compatible",
      async () =>
        Response.json({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { total_tokens: 0, prompt_tokens: 0, completion_tokens: 0 },
        }),
      receipts
    )
  );
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].totalTokens, 0);

  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const unknown = db.recordUsageEvent({
    source: "chat",
    providerId: "api:fixture",
    totalTokens: 0,
    tokensReported: false,
  });
  const zero = db.recordUsageEvent({ source: "chat", providerId: "api:fixture", ...receipts[0] });
  const stats = db.getUsageStats("all");
  assert.equal(stats.totals.reportedTokenTurns, 1);
  assert.equal(stats.recentEvents.find((row) => row.id === unknown)?.tokensReported, false);
  assert.equal(stats.recentEvents.find((row) => row.id === zero)?.tokensReported, true);
});

test("Gemini bills the final snapshot once per model request across a tool round trip", async () => {
  const receipts: UsageInfo[] = [];
  const progress: number[] = [];
  let requests = 0;
  let toolCalls = 0;
  const options = turn(
    "gemini",
    async () => {
      requests++;
      if (requests === 1)
        return sse(
          { usageMetadata: { totalTokenCount: 102 } },
          {
            usageMetadata: { totalTokenCount: 104 },
            candidates: [
              { finishReason: "STOP", content: { parts: [{ functionCall: { name: "sample", args: {} } }] } },
            ],
          }
        );
      return sse(
        { usageMetadata: { totalTokenCount: 5 } },
        { usageMetadata: { totalTokenCount: 7 }, candidates: [{ finishReason: "STOP" }] }
      );
    },
    receipts
  );
  await runApiTurn({
    ...options,
    callbacks: { ...options.callbacks, onUsageProgress: (sample) => progress.push(sample.used) },
    tools: [{ name: "sample", description: "sample", inputSchema: { type: "object" } }],
    executeTool: async () => {
      toolCalls++;
      return { outputText: "ok" };
    },
  });
  assert.equal(requests, 2);
  assert.equal(toolCalls, 1);
  assert.deepEqual(progress, [102, 104, 5, 7]);
  assert.deepEqual(
    receipts.map((item) => item.totalTokens),
    [104, 7]
  );
});

test("Anthropic usage snapshots include cached input and count cumulative output once", async () => {
  const receipts: UsageInfo[] = [];
  await runApiTurn(
    turn(
      "anthropic",
      async () =>
        sse(
          {
            type: "message_start",
            message: {
              usage: { input_tokens: 10, cache_read_input_tokens: 12, cache_creation_input_tokens: 8 },
            },
          },
          { type: "message_delta", usage: { output_tokens: 3 } },
          { type: "message_delta", usage: { output_tokens: 5 }, delta: { stop_reason: "end_turn" } }
        ),
      receipts
    )
  );
  assert.deepEqual(
    receipts.map((u) => [u.inputTokens, u.outputTokens, u.cachedTokens, u.totalTokens]),
    [[30, 5, 12, 35]]
  );
});

test("ACP cumulative cost deltas survive restart and are scoped to the native session and currency", async (t) => {
  const path = await temporaryDatabase(t);
  const first = new VeloomDatabase(path);
  const event = {
    source: "chat" as const,
    providerId: "codex" as const,
    sessionId: "local-conversation",
    cumulativeCostSessionId: "native-a",
    costCurrency: "USD",
  };
  first.recordUsageEvent({ ...event, costAmount: 1 });
  first.close();
  const db = new VeloomDatabase(path);
  try {
    const ids = [2, 2, 1, 5].map((amount) => db.recordUsageEvent({ ...event, costAmount: amount }));
    db.recordUsageEvent({ ...event, cumulativeCostSessionId: "native-b", costAmount: 2 });
    db.recordUsageEvent({ ...event, costCurrency: "EUR", costAmount: 4 });
    const stats = db.getUsageStats("all");
    assert.deepEqual(
      ids.map((id) => stats.recentEvents.find((r) => r.id === id)?.costAmount),
      [1, 0, 0, 3]
    );
    assert.deepEqual({ ...stats.totals.costsByCurrency }, { USD: 7, EUR: 4 });
  } finally {
    db.close();
  }
});

test("totals, CLI, provider, model and date retain each reported currency, including genuine zero", (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const event = { source: "chat" as const, providerId: "codex" as const, modelId: "test" };
  const date = "2026-12-01T01:00:00Z";
  db.recordUsageEvent({ ...event, costAmount: 1, costCurrency: "usd" }, date);
  db.recordUsageEvent({ ...event, costAmount: 2, costCurrency: "EUR" }, date);
  db.recordUsageEvent({ ...event, costAmount: 0, costCurrency: "GBP" }, date);
  const stats = db.getUsageStats("all");
  for (const rollup of [
    stats.totals,
    stats.cliOnlyTotals,
    stats.byProvider[0],
    stats.byModel[0],
    stats.daily[0],
  ]) {
    assert.deepEqual({ ...rollup.costsByCurrency }, { USD: 1, EUR: 2, GBP: 0 });
    assert.equal(rollup.costAmount, null);
    assert.equal(rollup.costCurrency, null);
  }
});

test("migration keeps historical amounts and treats historical all-zero tokens as unknown", async (t) => {
  const path = await temporaryDatabase(t);
  const original = new DatabaseSync(path);
  original.exec(`CREATE TABLE usage_events (
    id TEXT PRIMARY KEY, session_id TEXT, project_id TEXT, source TEXT, provider_id TEXT, model_id TEXT,
    input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, thought_tokens INTEGER DEFAULT 0,
    cached_tokens INTEGER DEFAULT 0, total_tokens INTEGER DEFAULT 0, context_used INTEGER DEFAULT 0,
    context_size INTEGER DEFAULT 0, cost_amount REAL, cost_currency TEXT, duration_ms INTEGER DEFAULT 0, created_at TEXT
  );
  INSERT INTO usage_events(id, source, provider_id, total_tokens, cost_amount, cost_currency, created_at)
    VALUES ('legacy-zero','chat','codex',0,1,'USD','2026-11-01T08:00:00Z'),
           ('legacy-positive','chat','codex',31,2,'USD','2026-11-01T08:01:00Z');`);
  original.close();
  const db = new VeloomDatabase(path);
  try {
    const stats = db.getUsageStats("all");
    assert.equal(stats.totals.turns, 2);
    assert.equal(stats.totals.reportedTokenTurns, 1);
    assert.equal(stats.totals.totalTokens, 31);
    assert.equal(stats.totals.costAmount, 3);
    assert.deepEqual(
      stats.recentEvents.map(({ id, tokensReported }) => [id, tokensReported]),
      [
        ["legacy-positive", true],
        ["legacy-zero", false],
      ]
    );
  } finally {
    db.close();
  }
});
