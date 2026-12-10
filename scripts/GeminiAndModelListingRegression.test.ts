import assert from "node:assert/strict";
import test from "node:test";
import { buildApiProviderConfigState, fetchApiModels, runApiTurn } from "../packages/acp-gateway/src/ApiClient.js";
import { thoughtLevelsForModel, type ApiProviderProfile } from "../packages/shared/src/CoreTypes.js";

const gemini: ApiProviderProfile = {
  id: "gateway", name: "Local Gemini", protocol: "gemini", baseUrl: "https://example.test/v1beta",
  apiKey: "fixture", headers: { "x-profile": "models" }, enabled: true,
  defaultModel: "gemini-2.5-flash",
  models: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-3-pro-preview", "gemini-3-flash-preview", "gemini-2.0-flash"],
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
    ["gemini-2.5-flash", "low"], ["gemini-2.5-flash", "high"], ["gemini-2.5-flash", "off"],
    ["gemini-3-pro-preview", "high"], ["gemini-3-flash-preview", "minimal"],
    ["gemini-2.5-pro", "off"], ["gemini-2.0-flash", "low"], ["gemini-2.5-pro", null],
  ] as const;
  for (const [modelId, thoughtLevel] of attempts) {
    await runApiTurn({
      profile: gemini, modelId, thoughtLevel, systemPrompt: "", messages: [{ role: "user", content: "hello" }],
      fetchImpl: async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)).generationConfig);
        return events({ candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }] });
      },
    });
  }
  assert.deepEqual(sent, [
    { thinkingConfig: { thinkingBudget: 1024 } }, { thinkingConfig: { thinkingBudget: 16384 } },
    { thinkingConfig: { thinkingBudget: 0 } }, { thinkingConfig: { thinkingLevel: "HIGH" } },
    { thinkingConfig: { thinkingLevel: "MINIMAL" } }, undefined, undefined, undefined,
  ]);
});

test("Gemini candidate rejection fails the turn before tools run and retains final usage", async () => {
  let executions = 0;
  let billed = 0;
  await assert.rejects(runApiTurn({
    profile: gemini, modelId: null, thoughtLevel: null, systemPrompt: "", messages: [{ role: "user", content: "check" }],
    tools: [{ name: "check", description: "check", inputSchema: { type: "object", properties: {} } }],
    executeTool: async () => { executions++; return { outputText: "ok" }; },
    callbacks: { onUsage: (usage) => { billed += usage.totalTokens ?? 0; } },
    fetchImpl: async () => events(
      { candidates: [{ content: { parts: [{ functionCall: { name: "check", args: {} } }] } }] },
      { candidates: [{ finishReason: "SAFETY" }] },
      { usageMetadata: { totalTokenCount: 9 } },
    ),
  }), /SAFETY/);
  assert.equal(executions, 0);
  assert.equal(billed, 9);
});

for (const protocol of ["anthropic", "gemini"] as const) {
  const isAnthropic = protocol === "anthropic";
  const profile = { ...gemini, protocol };
  const param = isAnthropic ? "after_id" : "pageToken";
  const cursor = "opaque/+ 1";
  const first = isAnthropic
    ? { data: [{ id: "first" }], has_more: true, last_id: cursor }
    : { models: [{ name: "models/first" }], nextPageToken: cursor };
  test(`${protocol} carries its cursor and credentials across model pages and deduplicates all results`, async () => {
    const seen: Array<string | null> = [];
    const listed = await fetchApiModels(profile, async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-profile"), "models");
      assert.equal(isAnthropic ? headers.get("x-api-key") : url.searchParams.get("key"), "fixture");
      seen.push(url.searchParams.get(param));
      if (seen.length === 1) return Response.json(first);
      return Response.json(isAnthropic ? { data: [{ id: "first" }, { id: "second" }], has_more: false } : {
        models: [
          { name: "models/ignored", supportedGenerationMethods: ["embedContent"] },
          { name: "models/first" }, { name: "models/second", supportedGenerationMethods: ["generateContent"] },
        ],
      });
    });
    assert.deepEqual(seen, [null, cursor]);
    assert.deepEqual(listed, { ok: true, models: ["first", "second"] });
  });

  test(`${protocol} reports a failed or repeated continuation without returning a partial catalog`, async () => {
    let calls = 0;
    const repeated = await fetchApiModels(profile, async () => { calls++; return Response.json(first); });
    assert.equal(calls, 2);
    assert.equal(repeated.ok, false);
    assert.deepEqual(repeated.models, []);
    const failed = await fetchApiModels(profile, async (input) => new URL(String(input)).searchParams.has(param)
      ? new Response("second page failed", { status: 500 }) : Response.json(first));
    assert.equal(failed.ok, false);
    assert.match(failed.error ?? "", /second page failed/);
    assert.deepEqual(failed.models, []);
  });
}
