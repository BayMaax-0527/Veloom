import assert from "node:assert/strict";
import test from "node:test";
import {
  buildApiProviderConfigState,
  fetchApiModels,
  runApiTurn,
} from "../packages/acp-gateway/src/ApiClient.js";
import { sanitizeApiBaseUrl } from "../packages/acp-gateway/src/ApiClientStream.js";
import { thoughtLevelsForModel, type ApiProviderProfile } from "../packages/shared/src/CoreTypes.js";

const gemini: ApiProviderProfile = {
  id: "gateway",
  name: "Local Gemini",
  protocol: "gemini",
  baseUrl: "https://example.test/v1beta",
  apiKey: "fixture",
  headers: { "x-profile": "models" },
  enabled: true,
  defaultModel: "gemini-2.5-flash",
  models: [
    "gemini-2.5-flash",
    "gemini-2.5-pro",
    "gemini-3-pro-preview",
    "gemini-3-flash-preview",
    "gemini-2.0-flash",
  ],
  thoughtLevels: ["off", "minimal", "low", "medium", "high", "invalid"],
};

function events(...frames: unknown[]) {
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

test("Gemini applies the options offered for each model on the wire", async () => {
  const config = buildApiProviderConfigState(gemini);
  const levels = (model: string | null) => thoughtLevelsForModel(config, model).map(({ value }) => value);
  assert.deepEqual(levels(null), ["off", "low", "medium", "high"]);
  assert.deepEqual(levels("gemini-2.5-pro"), ["low", "medium", "high"]);
  assert.deepEqual(levels("gemini-3-pro-preview"), ["low", "high"]);
  assert.deepEqual(levels("gemini-3-flash-preview"), ["minimal", "low", "medium", "high"]);
  assert.deepEqual(levels("gemini-2.0-flash"), []);
  assert.equal(config.currentThoughtLevel, null);
  const sent: unknown[] = [];
  const attempts = [
    ["gemini-2.5-flash", "low"],
    ["gemini-2.5-flash", "high"],
    ["gemini-2.5-flash", "off"],
    ["gemini-3-pro-preview", "high"],
    ["gemini-3-flash-preview", "minimal"],
    ["gemini-2.5-pro", "off"],
    ["gemini-2.0-flash", "low"],
    ["gemini-2.5-pro", null],
  ] as const;
  for (const [modelId, thoughtLevel] of attempts) {
    await runApiTurn({
      profile: gemini,
      modelId,
      thoughtLevel,
      systemPrompt: "",
      messages: [{ role: "user", content: "hello" }],
      fetchImpl: async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)).generationConfig);
        return events({ candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }] });
      },
    });
  }
  assert.deepEqual(sent, [
    { thinkingConfig: { thinkingBudget: 1024 } },
    { thinkingConfig: { thinkingBudget: 16384 } },
    { thinkingConfig: { thinkingBudget: 0 } },
    { thinkingConfig: { thinkingLevel: "HIGH" } },
    { thinkingConfig: { thinkingLevel: "MINIMAL" } },
    undefined,
    undefined,
    undefined,
  ]);
});

test("Gemini candidate rejection fails the turn before tools run and retains final usage", async () => {
  let executions = 0;
  let billed = 0;
  await assert.rejects(
    runApiTurn({
      profile: gemini,
      modelId: null,
      thoughtLevel: null,
      systemPrompt: "",
      messages: [{ role: "user", content: "check" }],
      tools: [{ name: "check", description: "check", inputSchema: { type: "object", properties: {} } }],
      executeTool: async () => {
        executions++;
        return { outputText: "ok" };
      },
      callbacks: {
        onUsage: (usage) => {
          billed += usage.totalTokens ?? 0;
        },
      },
      fetchImpl: async () =>
        events(
          { candidates: [{ content: { parts: [{ functionCall: { name: "check", args: {} } }] } }] },
          { candidates: [{ finishReason: "SAFETY" }] },
          { usageMetadata: { totalTokenCount: 9 } }
        ),
    }),
    /SAFETY/
  );
  assert.equal(executions, 0);
  assert.equal(billed, 9);
});

{
  const profile = { ...gemini, protocol: "gemini" as const };
  const param = "pageToken";
  const cursor = "opaque/+ 1";
  const first = { models: [{ name: "models/first" }], nextPageToken: cursor };
  test("gemini carries its cursor and credentials across model pages and deduplicates all results", async () => {
    const seen: Array<string | null> = [];
    const listed = await fetchApiModels(profile, async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-profile"), "models");
      assert.equal(url.searchParams.get("key"), null);
      assert.equal(headers.get("x-goog-api-key"), "fixture");
      seen.push(url.searchParams.get(param));
      if (seen.length === 1) return Response.json(first);
      return Response.json({
        models: [
          { name: "models/ignored", supportedGenerationMethods: ["embedContent"] },
          { name: "models/first" },
          { name: "models/second", supportedGenerationMethods: ["generateContent"] },
        ],
      });
    });
    assert.deepEqual(seen, [null, cursor]);
    assert.deepEqual(listed, { ok: true, models: ["first", "second"] });
  });

  test("gemini reports a failed or repeated continuation without returning a partial catalog", async () => {
    let calls = 0;
    const repeated = await fetchApiModels(profile, async () => {
      calls++;
      return Response.json(first);
    });
    assert.equal(calls, 2);
    assert.equal(repeated.ok, false);
    assert.deepEqual(repeated.models, []);
    const failed = await fetchApiModels(profile, async (input) =>
      new URL(String(input)).searchParams.has(param)
        ? new Response("second page failed", { status: 500 })
        : Response.json(first)
    );
    assert.equal(failed.ok, false);
    assert.match(failed.error ?? "", /second page failed/);
    assert.deepEqual(failed.models, []);
  });

  test("fetchApiModels blocks legacy anthropic protocol and Anthropic domains with zero network calls", async () => {
    let calls = 0;
    const blocked = await fetchApiModels(
      {
        ...gemini,
        protocol: "anthropic" as unknown as typeof gemini.protocol,
        baseUrl: "https://api.anthropic.com",
      },
      async () => {
        calls++;
        return Response.json({ data: [{ id: "claude-sonnet-4" }] });
      }
    );
    assert.equal(calls, 0);
    assert.equal(blocked.ok, false);
    assert.deepEqual(blocked.models, []);
  });
}

test("fetchApiModels sanitizes pasted endpoint paths and retries /v1/models on OpenAI-compatible 404", async () => {
  assert.deepEqual(sanitizeApiBaseUrl("https://api.deepseek.com/v1/chat/completions/", "openai-compatible"), {
    url: "https://api.deepseek.com/v1",
    stripped: "/chat/completions",
  });
  assert.deepEqual(
    sanitizeApiBaseUrl(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
      "gemini"
    ),
    {
      url: "https://generativelanguage.googleapis.com/v1beta",
      stripped: "/models/gemini-2.5-flash:generateContent",
    }
  );

  const attempted: string[] = [];
  const recovered = await fetchApiModels(
    {
      protocol: "openai-compatible",
      baseUrl: "https://relay.example.test",
      apiKey: "secret",
    },
    async (input) => {
      const u = String(input);
      attempted.push(u);
      if (u === "https://relay.example.test/models") {
        return new Response("Not Found", { status: 404 });
      }
      if (u === "https://relay.example.test/v1/models") {
        return Response.json({ data: [{ id: "model-b" }, { id: "model-a" }] });
      }
      return new Response("unexpected", { status: 500 });
    }
  );
  assert.deepEqual(attempted, ["https://relay.example.test/models", "https://relay.example.test/v1/models"]);
  assert.deepEqual(recovered, {
    ok: true,
    models: ["model-a", "model-b"],
    normalizedBaseUrl: "https://relay.example.test/v1",
  });

  const strippedCalls: string[] = [];
  const stripped = await fetchApiModels(
    {
      protocol: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1/chat/completions",
      apiKey: "secret",
    },
    async (input) => {
      strippedCalls.push(String(input));
      return Response.json({ data: [{ id: "deepseek-chat" }] });
    }
  );
  assert.deepEqual(strippedCalls, ["https://api.deepseek.com/v1/models"]);
  assert.deepEqual(stripped, {
    ok: true,
    models: ["deepseek-chat"],
    normalizedBaseUrl: "https://api.deepseek.com/v1",
  });
});
