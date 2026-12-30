import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  clearStructuredTierCache,
  coreCompletion,
  coreEngineCompletion,
  ModelRefusalError,
  resetCoreModelCircuitBreaker,
} from "../apps/desktop/src/CoreModel.js";
import {
  getCachedStructuredTier,
  setCachedStructuredTier,
  toGeminiResponseSchema,
} from "../apps/desktop/src/CoreModelStructured.js";
import { hash, type ModelResponse, type Request } from "../packages/context-loom/src/core/Contracts.js";
import { compileOutputContract } from "../packages/shared/src/JsonSchemaTargets.js";
import type { LiteFacets } from "../packages/shared/src/LoomLite.js";
import type { ApiProviderProfile } from "../packages/shared/src/Types.js";
import {
  findAccess,
  net,
  profile as harnessProfile,
  ReadSession,
  runtime,
} from "./LoomCoreWorkerTestHarness.js";

const { buildPureInferencePrompt, shouldUseAcpRationale } = await import(
  "../apps/desktop/src/CoreAcpModel.js"
);
const { LateEvidenceRecheckSignature, recheckAnswer } = await import("../apps/desktop/src/LoomiRecheck.js");

const fileOpSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("move_detail"), fromRow: z.number().int(), toSheet: z.string() }),
  z.strictObject({ op: z.literal("update_cells"), sheet: z.string(), cell: z.string(), value: z.string() }),
  z.strictObject({ op: z.literal("append_detail_row"), sheet: z.string(), values: z.array(z.string()) }),
  z.strictObject({ op: z.literal("replace_text"), before: z.string(), after: z.string() }),
  z.strictObject({ op: z.literal("replace_hunks"), hunks: z.array(z.string()) }),
]);

const complexSchema = z.strictObject({
  verdict: z.enum(["keep", "update", "reject"]),
  summary: z.string(),
  note: z.string().optional(),
  plan: fileOpSchema.optional(),
});
const simpleSchema = z.strictObject({ pages: z.array(z.number().int()) });

const complexContract = compileOutputContract("ComplexPlan", complexSchema, { complexReasoning: true });
const simpleContract = compileOutputContract("SimplePages", simpleSchema, { complexReasoning: false });

const sig = () => new AbortController().signal;
const makeReq = (contract = complexContract, stage: Request["stage"] = "S2"): Request => {
  const system = `[Sig:${contract.id}#${contract.schemaDigest.slice(0, 8)}]\nReturn structured JSON.`;
  const input = JSON.stringify({ item: "sample" });
  return { stage, system, input, hash: hash(stage, system, input), outputContract: contract };
};
const openAiProfile = (id: string, model: string): ApiProviderProfile => ({
  id,
  name: id,
  protocol: "openai-compatible",
  baseUrl: `https://${id}.example.invalid/v1`,
  apiKey: "sk-test-key",
  models: [model],
  defaultModel: model,
  enabled: true,
});
const geminiProfile = (id: string, model: string): ApiProviderProfile => ({
  id,
  name: id,
  protocol: "gemini",
  baseUrl: `https://${id}.example.invalid/v1beta`,
  apiKey: "gm-test-key",
  models: [model],
  defaultModel: model,
  enabled: true,
});
const okOpenAi = (model: string, content: string, usage?: Record<string, unknown>) =>
  Response.json({
    model,
    choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
    ...(usage ? { usage } : {}),
  });
const okGemini = (model: string, text: string, usageMetadata?: Record<string, unknown>) =>
  Response.json({
    modelVersion: model,
    candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }],
    ...(usageMetadata ? { usageMetadata } : {}),
  });

test("OpenAI json_schema 400 falls back to json_object + compactDsl and Tier C while preserving reasoning_effort: high, with capKey LRU reuse", async () => {
  resetCoreModelCircuitBreaker();
  const profile = openAiProfile("oa-ortho", "deepseek-v4.1-flash");
  const seen: Array<Record<string, unknown>> = [];

  // 1. Tier A (json_schema) -> 400 containing generic "invalid/unsupported" + json_schema -> Tier B (json_object + compactDsl)
  const r1 = await coreCompletion(
    profile,
    "deepseek-v4.1-flash",
    makeReq(),
    sig(),
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push(body);
      if ((body.response_format as { type?: string } | undefined)?.type === "json_schema") {
        return new Response(
          '{"error":{"message":"Invalid unsupported parameter: response_format.type json_schema is not supported"}}',
          { status: 400 }
        );
      }
      return okOpenAi("deepseek-v4.1-flash", '{"verdict":"keep","summary":"ok"}', {
        prompt_tokens: 100,
        completion_tokens: 40,
        total_tokens: 140,
      });
    },
    undefined,
    "high"
  );
  assert.equal(r1.text, '{"verdict":"keep","summary":"ok"}');
  assert.equal(seen.length, 2);
  const rf0 = seen[0]!.response_format as {
    type: string;
    json_schema: { strict: boolean; schema: { properties: Record<string, unknown> } };
  };
  assert.equal(rf0.type, "json_schema");
  assert.equal(rf0.json_schema.strict, true);
  assert.equal("rationale" in rf0.json_schema.schema.properties, false);
  assert.equal(seen[0]!.reasoning_effort, "high");
  assert.equal((seen[1]!.response_format as { type: string }).type, "json_object");
  assert.equal(seen[1]!.reasoning_effort, "high");
  const user1 = (seen[1]!.messages as Array<{ content: string }>)[1]!.content;
  assert.match(user1, /<output_contract>/);
  assert.equal(user1.includes("rationale"), false);

  // 2. Second request reuses cached Tier B directly in 1 round-trip
  seen.length = 0;
  const r2 = await coreCompletion(
    profile,
    "deepseek-v4.1-flash",
    makeReq(),
    sig(),
    async (_url, init) => {
      seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return okOpenAi("deepseek-v4.1-flash", '{"verdict":"keep","summary":"cached"}');
    },
    undefined,
    "high"
  );
  assert.equal(r2.text, '{"verdict":"keep","summary":"cached"}');
  assert.equal(seen.length, 1);
  assert.equal((seen[0]!.response_format as { type: string }).type, "json_object");
  assert.equal(seen[0]!.reasoning_effort, "high");

  // 3. json_object 400 steps down to Tier C (plain text + single <output_contract>), keeping reasoning_effort: "high"
  seen.length = 0;
  const r3 = await coreCompletion(
    profile,
    "deepseek-v4.1-flash",
    makeReq(),
    sig(),
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push(body);
      if (body.response_format) {
        return new Response('{"error":{"message":"response_format json_object unsupported"}}', {
          status: 400,
        });
      }
      return okOpenAi("deepseek-v4.1-flash", '{"verdict":"keep","summary":"tier-c"}');
    },
    undefined,
    "high"
  );
  assert.equal(r3.text, '{"verdict":"keep","summary":"tier-c"}');
  assert.equal(seen.length, 2);
  assert.equal("response_format" in seen[1]!, false);
  assert.equal(seen[1]!.reasoning_effort, "high");
  const user3 = (seen[1]!.messages as Array<{ content: string }>)[1]!.content;
  assert.equal(user3.match(/<output_contract>/g)?.length, 1);

  // 4. Explicit reasoning_effort 400 drops ONLY reasoning_effort, keeps json_schema, and switches gpt-4o to WithRationale
  resetCoreModelCircuitBreaker();
  seen.length = 0;
  await coreCompletion(
    openAiProfile("oa-drop-effort", "gpt-4o"),
    "gpt-4o",
    makeReq(),
    sig(),
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push(body);
      if ("reasoning_effort" in body) {
        return new Response('{"error":{"message":"Unknown parameter: reasoning_effort"}}', { status: 400 });
      }
      return okOpenAi("gpt-4o", '{"verdict":"keep","summary":"ok"}');
    },
    undefined,
    "high"
  );
  assert.equal(seen.length, 2);
  assert.equal("reasoning_effort" in seen[1]!, false);
  const rfDrop = seen[1]!.response_format as {
    type: string;
    json_schema: { schema: { properties: Record<string, unknown> } };
  };
  assert.equal(rfDrop.type, "json_schema");
  assert.equal(Object.keys(rfDrop.json_schema.schema.properties)[0], "rationale");
});

test("Gemini responseJsonSchema 400 falls back to multi-branch responseSchema and Tier B while preserving thinkingConfig", async () => {
  resetCoreModelCircuitBreaker();
  const profile = geminiProfile("gem-ortho", "gemini-3-flash");
  const seen: Array<Record<string, unknown>> = [];

  // 1. Tier A -> 400 unknown responseJsonSchema -> Tier A2 (preserves all 5 anyOf branches + propertyOrdering + thinkingConfig)
  const r1 = await coreCompletion(
    profile,
    "gemini-3-flash",
    makeReq(),
    sig(),
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push(body);
      const gen = body.generationConfig as Record<string, unknown> | undefined;
      if (gen && "responseJsonSchema" in gen) {
        return new Response(
          '{"error":{"message":"Unknown name \\"responseJsonSchema\\" at generation_config"}}',
          { status: 400 }
        );
      }
      return okGemini("gemini-3-flash", '{"verdict":"update","summary":"ok"}');
    },
    undefined,
    "high"
  );
  assert.equal(r1.text, '{"verdict":"update","summary":"ok"}');
  assert.equal(seen.length, 2);
  const gen1 = seen[1]!.generationConfig as Record<string, unknown>;
  assert.deepEqual(gen1.thinkingConfig, { thinkingLevel: "HIGH" });
  assert.equal(gen1.responseMimeType, "application/json");
  assert.equal("responseJsonSchema" in gen1, false);
  const respSchema = gen1.responseSchema as {
    properties: { plan: { anyOf: Array<{ properties: { op: { enum: string[] } } }> } };
    propertyOrdering: string[];
  };
  assert.equal(respSchema.properties.plan.anyOf.length, 5);
  assert.deepEqual(
    respSchema.properties.plan.anyOf.map((b) => b.properties.op.enum[0]),
    ["move_detail", "update_cells", "append_detail_row", "replace_text", "replace_hunks"]
  );
  assert.equal("additionalProperties" in respSchema, false);

  // 2. Cached Tier A2 -> 400 on anyOf -> Tier B (application/json + compactDsl), still keeping thinkingConfig!
  seen.length = 0;
  const r2 = await coreCompletion(
    profile,
    "gemini-3-flash",
    makeReq(),
    sig(),
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push(body);
      const gen = body.generationConfig as Record<string, unknown> | undefined;
      if (gen && "responseSchema" in gen) {
        return new Response('{"error":{"message":"Invalid responseSchema: anyOf unsupported"}}', {
          status: 400,
        });
      }
      return okGemini("gemini-3-flash", '{"verdict":"keep","summary":"tier-b"}');
    },
    undefined,
    "high"
  );
  assert.equal(r2.text, '{"verdict":"keep","summary":"tier-b"}');
  assert.equal(seen.length, 2);
  const genB = seen[1]!.generationConfig as Record<string, unknown>;
  assert.deepEqual(genB.thinkingConfig, { thinkingLevel: "HIGH" });
  assert.equal(genB.responseMimeType, "application/json");
  assert.equal("responseSchema" in genB, false);
  assert.match(
    (seen[1]!.contents as Array<{ parts: Array<{ text: string }> }>)[0]!.parts[0]!.text,
    /<output_contract>/
  );

  // 3. Explicit thinkingConfig 400 drops ONLY thinkingConfig, keeps responseJsonSchema, and injects rationale
  resetCoreModelCircuitBreaker();
  seen.length = 0;
  await coreCompletion(
    geminiProfile("gem-drop-think", "gemini-3-flash"),
    "gemini-3-flash",
    makeReq(),
    sig(),
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push(body);
      if ((body.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig) {
        return new Response('{"error":{"message":"thinkingConfig not supported"}}', { status: 400 });
      }
      return okGemini("gemini-3-flash", '{"verdict":"keep","summary":"no-think"}');
    },
    undefined,
    "high"
  );
  const genNoThink = seen[1]!.generationConfig as {
    thinkingConfig?: unknown;
    responseJsonSchema: { propertyOrdering: string[] };
  };
  assert.equal(genNoThink.thinkingConfig, undefined);
  assert.equal(genNoThink.responseJsonSchema.propertyOrdering[0], "rationale");

  // 4. toGeminiResponseSchema preserves propertyOrdering[0] === "rationale" and nullable: true
  const conv = toGeminiResponseSchema(complexContract.geminiJsonSchemaWithRationale!);
  assert.equal((conv.propertyOrdering as string[])[0], "rationale");
  assert.equal((conv.properties as Record<string, { nullable?: boolean }>).rationale?.nullable, true);
});

test("Adaptive rationale detection selects WithRationale only when complexReasoning && no native independent thinking", async () => {
  resetCoreModelCircuitBreaker();
  const oaResults: Record<string, boolean> = {};
  for (const [label, model, level, contract] of [
    ["gpt4o-unset", "gpt-4o", null, complexContract],
    ["gpt4o-off", "gpt-4o", "off", complexContract],
    ["o3-unset", "o3", null, complexContract],
    ["o3-off", "o3", "off", complexContract],
    ["gpt5-unset", "gpt-5", null, complexContract],
    ["r1-unset", "deepseek-r1", null, complexContract],
    ["qwq-unset", "qwq-32b", null, complexContract],
    ["flash-unset", "deepseek-v4.1-flash", null, complexContract],
    ["flash-high", "deepseek-v4.1-flash", "high", complexContract],
    ["gpt4o-simple", "gpt-4o", null, simpleContract],
  ] as const) {
    await coreCompletion(
      openAiProfile(`rat-${label}`, model),
      model,
      makeReq(contract),
      sig(),
      async (_u, init) => {
        const body = JSON.parse(String(init?.body)) as {
          response_format: { json_schema: { schema: { properties: Record<string, unknown> } } };
        };
        oaResults[label] = Object.keys(body.response_format.json_schema.schema.properties)[0] === "rationale";
        return okOpenAi(model, '{"verdict":"keep","summary":"ok"}');
      },
      undefined,
      level
    );
  }
  assert.deepEqual(oaResults, {
    "gpt4o-unset": true,
    "gpt4o-off": true,
    "o3-unset": false,
    "o3-off": true,
    "gpt5-unset": false,
    "r1-unset": false,
    "qwq-unset": false,
    "flash-unset": true,
    "flash-high": false,
    "gpt4o-simple": false,
  });

  const gemResults: Record<string, boolean> = {};
  for (const [label, model, level] of [
    ["gem25-off", "gemini-2.5-flash", "off"],
    ["gem25-med", "gemini-2.5-flash", "medium"],
    ["gem3-minimal", "gemini-3-flash", "minimal"],
    ["gem3-high", "gemini-3-flash", "high"],
    ["gem3-unset", "gemini-3-flash", null],
  ] as const) {
    await coreCompletion(
      geminiProfile(`rat-${label}`, model),
      model,
      makeReq(),
      sig(),
      async (_u, init) => {
        const body = JSON.parse(String(init?.body)) as {
          generationConfig: { responseJsonSchema: { propertyOrdering: string[] } };
        };
        gemResults[label] = body.generationConfig.responseJsonSchema.propertyOrdering[0] === "rationale";
        return okGemini(model, '{"verdict":"keep","summary":"ok"}');
      },
      undefined,
      level
    );
  }
  assert.deepEqual(gemResults, {
    "gem25-off": true,
    "gem25-med": false,
    "gem3-minimal": true,
    "gem3-high": false,
    "gem3-unset": true,
  });
});

test("OpenAI choice.message.refusal throws deterministic non-retryable ModelRefusalError and still meters usage", async () => {
  resetCoreModelCircuitBreaker();
  const usages: ModelResponse[] = [];
  let attempts = 0;

  await assert.rejects(
    coreCompletion(
      openAiProfile("oa-refusal", "gpt-4o"),
      "gpt-4o",
      makeReq(),
      sig(),
      async () => {
        attempts += 1;
        return Response.json({
          model: "gpt-4o",
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: null, refusal: "Safety policy refusal" },
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 18,
            total_tokens: 138,
            prompt_tokens_details: { cached_tokens: 64 },
          },
        });
      },
      (res) => usages.push(res),
      null,
      undefined,
      { maxRetries: 2, sleep: async () => {} }
    ),
    (err: unknown) => {
      assert.ok(err instanceof ModelRefusalError);
      assert.equal(err.retryable, false);
      assert.equal(err.refusal, "Safety policy refusal");
      assert.equal(err.contractId, "ComplexPlan");
      return true;
    }
  );
  assert.equal(attempts, 1);
  assert.equal(usages[0]?.cachedTokens, 64);
});

test("Official OpenAI reasoning models (o3/gpt-5) unlock truncation using max_completion_tokens", async () => {
  resetCoreModelCircuitBreaker();
  const seenFields: Array<{ max_tokens?: number; max_completion_tokens?: number }> = [];

  const res = await coreCompletion(
    openAiProfile("oa-o3", "o3"),
    "o3",
    makeReq(),
    sig(),
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { max_tokens?: number; max_completion_tokens?: number };
      seenFields.push({ max_tokens: body.max_tokens, max_completion_tokens: body.max_completion_tokens });
      if (body.max_completion_tokens === undefined) {
        return Response.json({
          model: "o3",
          choices: [{ finish_reason: "length", message: { role: "assistant", content: "" } }],
          usage: {
            prompt_tokens: 300,
            completion_tokens: 4096,
            total_tokens: 4396,
            completion_tokens_details: { reasoning_tokens: 4096 },
          },
        });
      }
      if (body.max_completion_tokens === 32768) {
        return new Response('{"error":{"message":"max_completion_tokens must be <= 16384"}}', {
          status: 400,
        });
      }
      return okOpenAi("o3", '{"verdict":"keep","summary":"done"}', {
        prompt_tokens: 300,
        completion_tokens: 5200,
        total_tokens: 5500,
        prompt_tokens_details: { cached_tokens: 256 },
        completion_tokens_details: { reasoning_tokens: 5000 },
      });
    },
    undefined,
    "high",
    undefined,
    { maxRetries: 0, unlockTruncatedOutput: true }
  );
  assert.equal(res.text, '{"verdict":"keep","summary":"done"}');
  assert.equal(res.cachedTokens, 256);
  assert.equal(res.thoughtTokens, 5000);
  assert.deepEqual(seenFields, [
    { max_tokens: undefined, max_completion_tokens: undefined },
    { max_tokens: undefined, max_completion_tokens: 32768 },
    { max_tokens: undefined, max_completion_tokens: 16384 },
  ]);
});

test("VELOOM_LOOM_STRUCTURED_TIER override controls tier selection without polluting bounded LRU cache", async (t) => {
  resetCoreModelCircuitBreaker();
  const prev = process.env.VELOOM_LOOM_STRUCTURED_TIER;
  t.after(() => {
    if (prev === undefined) delete process.env.VELOOM_LOOM_STRUCTURED_TIER;
    else process.env.VELOOM_LOOM_STRUCTURED_TIER = prev;
    clearStructuredTierCache();
  });

  const profile = openAiProfile("oa-env", "gpt-4o");
  const seenFormats: Array<unknown> = [];
  for (const mode of ["tier_b", "tier_c", "tier_a"] as const) {
    if (mode === "tier_a") {
      setCachedStructuredTier("openai-compatible|https://oa-env.example.invalid/v1|gpt-4o", "tier_c");
    }
    process.env.VELOOM_LOOM_STRUCTURED_TIER = mode;
    await coreCompletion(profile, "gpt-4o", makeReq(), sig(), async (_u, init) => {
      const body = JSON.parse(String(init?.body)) as { response_format?: { type?: string } };
      seenFormats.push(body.response_format?.type);
      return okOpenAi("gpt-4o", '{"verdict":"keep","summary":"env"}');
    });
  }
  assert.deepEqual(seenFormats, ["json_object", undefined, "json_schema"]);

  clearStructuredTierCache();
  setCachedStructuredTier("hot-key", "tier_b");
  for (let i = 0; i < 260; i += 1) {
    if (i === 128) assert.equal(getCachedStructuredTier("hot-key"), "tier_b");
    setCachedStructuredTier(`evict-${i}`, "tier_c");
  }
  assert.equal(getCachedStructuredTier("hot-key"), "tier_b");
  assert.equal(getCachedStructuredTier("evict-0"), undefined);
});

test("Full-chain cachedTokens & thoughtTokens metering in Gemini, CoreReadSession, and LoomiRecheck without deriving USD cost", async (t) => {
  resetCoreModelCircuitBreaker();

  // 1. Gemini usageMetadata extracts cachedContentTokenCount & thoughtsTokenCount
  const gemRes = await coreCompletion(
    geminiProfile("gem-meter", "gemini-2.5-flash"),
    "gemini-2.5-flash",
    makeReq(),
    sig(),
    async () =>
      okGemini("gemini-2.5-flash", '{"verdict":"keep","summary":"m"}', {
        promptTokenCount: 1000,
        cachedContentTokenCount: 720,
        candidatesTokenCount: 80,
        thoughtsTokenCount: 340,
        totalTokenCount: 1420,
      }),
    undefined,
    "medium"
  );
  assert.equal(gemRes.cachedTokens, 720);
  assert.equal(gemRes.thoughtTokens, 340);
  assert.equal(gemRes.outputTokens, 420);

  // 2. CoreReadSession records cachedTokens & thoughtTokens with costAmount: null
  const { rt, selection, usage } = await runtime(t);
  const access = await findAccess(rt, selection, 1, true);
  const session = new ReadSession(rt, access);
  t.after(() => session.close());

  const req = makeReq(simpleContract, "S1");
  net.fetch = async () =>
    okOpenAi(harnessProfile.defaultModel, '{"pages":[1,2]}', {
      prompt_tokens: 500,
      completion_tokens: 150,
      total_tokens: 650,
      prompt_tokens_details: { cached_tokens: 410 },
      completion_tokens_details: { reasoning_tokens: 90 },
    });
  const s1Res = (await session.handle(
    {
      type: "request",
      id: 1,
      token: session.token,
      query: { kind: "infer", request: { ...req, source: access.auth.bindings[0]!.source } },
    },
    sig()
  )) as ModelResponse;
  assert.equal(s1Res.cachedTokens, 410);
  assert.equal(s1Res.thoughtTokens, 90);
  assert.equal(usage[0]?.cachedTokens, 410);
  assert.equal(usage[0]?.thoughtTokens, 90);
  assert.equal(usage[0]?.costAmount, null);

  // 3. LoomiRecheck uses LateEvidenceRecheckSignature, strips rationale, restores null -> undefined, records cached/thought
  assert.equal(LateEvidenceRecheckSignature.id, "LateEvidenceRecheck");
  const facets: LiteFacets = {
    replyDrafts: [
      {
        id: "d1",
        revision: 1,
        subject: "报价",
        bodyText: "原金额 9111",
        channel: "email",
        sourceRef: "s1",
        deliveryAvailable: true,
      },
    ],
  };
  let recheckBody: Record<string, unknown> = {};
  net.fetch = async (_url, init) => {
    recheckBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return okOpenAi(
      harnessProfile.defaultModel,
      JSON.stringify({
        rationale: "新证据显示原金额作废。",
        note: "报价已更新为 9981。",
        affectedDrafts: [1],
        affectedPlans: null,
      }),
      {
        prompt_tokens: 600,
        completion_tokens: 95,
        total_tokens: 695,
        prompt_tokens_details: { cached_tokens: 300 },
        completion_tokens_details: { reasoning_tokens: 45 },
      }
    );
  };
  const note = await recheckAnswer(
    rt,
    { providerId: `api:${harnessProfile.id}`, modelId: harnessProfile.defaultModel, thoughtLevel: null },
    harnessProfile,
    "起草报价回复",
    "已起草",
    [{ text: "最新报价 9981" }],
    facets,
    sig(),
    async () => {}
  );
  assert.match(
    (recheckBody.messages as Array<{ content: string }>)[0]!.content,
    /^\[Sig:LateEvidenceRecheck#/
  );
  assert.equal((recheckBody.response_format as { type: string }).type, "json_schema");
  assert.match(note, /报价已更新为 9981/);
  assert.equal(facets.replyDrafts![0]!.deliveryAvailable, false);
  const lastUsage = usage.at(-1)!;
  assert.equal(lastUsage.cachedTokens, 300);
  assert.equal(lastUsage.thoughtTokens, 45);
  assert.equal(lastUsage.costAmount, null);
});

test("CoreAcpModel selects compactDslWithRationale for low/minimal/off/unset and lean compactDsl for max/high", async () => {
  const req = makeReq(complexContract, "S2");
  for (const level of [undefined, null, "", "off", "none", "minimal", "low"] as const) {
    assert.equal(shouldUseAcpRationale(complexContract, level), true);
    assert.equal(shouldUseAcpRationale(simpleContract, level), false);
  }
  for (const level of ["medium", "high", "xhigh", "max"] as const) {
    assert.equal(shouldUseAcpRationale(complexContract, level), false);
  }

  const lowPrompt = buildPureInferencePrompt(req, "low");
  assert.match(lowPrompt, /<control_kernel>/);
  assert.match(lowPrompt, /<output_contract>/);
  assert.match(lowPrompt, /<untrusted_evidence_json>/);
  assert.match(lowPrompt, /rationale:\s*string \| null/);

  const maxPrompt = buildPureInferencePrompt(req, "max");
  assert.match(maxPrompt, /<control_kernel>/);
  assert.match(maxPrompt, /<output_contract>/);
  assert.match(maxPrompt, /<untrusted_evidence_json>/);
  assert.equal(maxPrompt.includes("rationale"), false);
  assert.equal(buildPureInferencePrompt(makeReq(simpleContract, "S1"), "low").includes("rationale"), false);

  const seenUsage: ModelResponse[] = [];
  const acpReply = await coreEngineCompletion(
    {
      provider: "opencode",
      model: "deepseek-v4.1-flash",
      engine: "e",
      kind: "acp",
      thoughtLevel: "low",
      acpProvider: {
        id: "opencode",
        label: "OpenCode",
        vendor: "OpenCode",
        protocol: "acp-native",
        cliInstalled: true,
        cliPath: "/usr/local/bin/opencode",
        cliVersion: "1.0.0",
        adapterAvailable: true,
        launchCommand: "/usr/local/bin/opencode",
        launchArgs: ["acp"],
        ready: true,
      },
    },
    req,
    sig(),
    async () => assert.fail("ACP route must not call direct HTTP fetch"),
    (r) => seenUsage.push(r),
    undefined,
    undefined,
    async (route, r, _s, onUsage) => {
      assert.match(buildPureInferencePrompt(r, route.thoughtLevel), /rationale:\s*string \| null/);
      const res: ModelResponse = {
        text: '{"verdict":"keep","summary":"acp-ok"}',
        reported: route.model,
        tokens: 210,
        inputTokens: 150,
        outputTokens: 60,
        cachedTokens: 120,
        thoughtTokens: 25,
      };
      onUsage?.(res, null);
      return res;
    }
  );
  assert.equal(acpReply.cachedTokens, 120);
  assert.equal(acpReply.thoughtTokens, 25);
  assert.equal(seenUsage[0]?.cachedTokens, 120);
  assert.equal(seenUsage[0]?.thoughtTokens, 25);
});
