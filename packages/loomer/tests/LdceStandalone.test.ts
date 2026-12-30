import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  assertModelAllowed,
  assertNoForcedBooleanGate,
  buildCliInferencePrompt,
  clearStructuredTierCache,
  compileOutputContract,
  compileSignatureRequest,
  computePolicyRegistryDigest,
  createCliModelDriver,
  createFetchSseModelDriver,
  DEFAULT_DOMAIN_PRESET,
  DEFAULT_LOCALE,
  DEFAULT_MODEL_POLICY_HOOK,
  DOMAIN_PRESET_IDS,
  DOMAIN_PRESETS,
  EN_COMPILED_POLICY_ENTRIES,
  EN_COMPILED_POLICY_SNAPSHOT,
  ForcedBooleanGateError,
  getCachedStructuredTier,
  getCompiledPolicyRule,
  getDomainPreset,
  getLocalePolicyPack,
  hash,
  LOCALE_POLICY_PACKS,
  LoomError,
  type LoomSignature,
  matchesReportedModel,
  type ModelPolicyHook,
  ModelRefusalError,
  type ModelResponse,
  parseWithCompiledSchema,
  type Request,
  resetDriverNegotiationCaches,
  resolveSignatureKernel,
  runSignature,
  SIGNATURE_KERNELS,
  SignatureExecutionError,
  type SignatureIO,
  setCachedStructuredTier,
  shouldUseCliRationale,
  SUPPORTED_LOCALES,
  toCompactTypeDsl,
  toGeminiJsonSchema,
  toGeminiResponseSchema,
  toOpenAiStrictSchema,
  toStandardToolJsonSchema,
  verifyCompiledPolicySnapshot,
  ZH_CN_COMPILED_POLICY_ENTRIES,
  ZH_CN_COMPILED_POLICY_SNAPSHOT,
} from "../src/ldce/Index.js";

const opUnionSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("replace_text"), before: z.string(), after: z.string() }),
  z.strictObject({ op: z.literal("patch_hunk"), hunks: z.array(z.string()) }),
  z.strictObject({ op: z.literal("append_row"), row: z.array(z.string()) }),
]);

const complexSchema = z.strictObject({
  verdict: z.enum(["keep", "update", "reject"]),
  summary: z.string().min(1),
  note: z.string().optional(),
  plan: opUnionSchema.optional(),
});

const complexContract = compileOutputContract("ComplexTriage", complexSchema, { complexReasoning: true });

function makeRequest(contract = complexContract, stage: Request["stage"] = "S2"): Request {
  const system = `[Sig:${contract.id}#${contract.schemaDigest.slice(0, 8)}]\nReturn structured JSON.`;
  const input = JSON.stringify({ sample: "evidence" });
  return { stage, system, input, hash: hash(stage, system, input), outputContract: contract };
}

function okOpenAi(model: string, content: string, usage?: Record<string, unknown>): Response {
  return Response.json({
    model,
    choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
    ...(usage ? { usage } : {}),
  });
}

function okGemini(model: string, text: string, usageMetadata?: Record<string, unknown>): Response {
  return Response.json({
    modelVersion: model,
    candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }],
    ...(usageMetadata ? { usageMetadata } : {}),
  });
}

test("LocalePolicyPack provides bilingual en (default) & zh-CN SHA-256 locked snapshots with 100% key parity", () => {
  assert.equal(DEFAULT_LOCALE, "en");
  assert.deepEqual(SUPPORTED_LOCALES, ["en", "zh-CN"]);
  assert.equal(Object.keys(LOCALE_POLICY_PACKS).length, 2);

  // SHA-256 snapshot locks for both locales
  assert.equal(verifyCompiledPolicySnapshot(EN_COMPILED_POLICY_SNAPSHOT), true);
  assert.equal(verifyCompiledPolicySnapshot(ZH_CN_COMPILED_POLICY_SNAPSHOT), true);
  assert.equal(
    ZH_CN_COMPILED_POLICY_SNAPSHOT.sha256,
    "f3e2e5fbab22f266bf4ccad5aca1299eecd2f854bcf414e695608cff2c5d8edf"
  );
  assert.equal(
    verifyCompiledPolicySnapshot({ ...EN_COMPILED_POLICY_SNAPSHOT, sha256: "0".repeat(64) }),
    false
  );
  assert.equal(
    computePolicyRegistryDigest(ZH_CN_COMPILED_POLICY_ENTRIES),
    ZH_CN_COMPILED_POLICY_SNAPSHOT.sha256
  );

  // Exact key parity between en and zh-CN
  const enKeys = Object.keys(EN_COMPILED_POLICY_ENTRIES).sort();
  const zhKeys = Object.keys(ZH_CN_COMPILED_POLICY_ENTRIES).sort();
  assert.deepEqual(enKeys, zhKeys);
  assert.equal(enKeys.length, 21);

  // Default OSS kernel is English and domain-neutral (no personal-assistant persona baked in)
  const enPack = getLocalePolicyPack();
  const zhPack = getLocalePolicyPack("zh-CN");
  assert.equal(enPack.locale, "en");
  assert.equal(enPack.kernels, SIGNATURE_KERNELS);
  assert.match(enPack.kernels.private_analyst, /evidence-grounded cognitive engine/i);
  assert.equal(/personal assistant/i.test(enPack.kernels.private_analyst), false);
  assert.match(zhPack.kernels.private_analyst, /双时态原文证据/);
  assert.notEqual(
    getCompiledPolicyRule("understand.core_judgment", "en"),
    getCompiledPolicyRule("understand.core_judgment", "zh-CN")
  );
});

test("All 5 DomainPresets expose bilingual metadata and frame only private_analyst kernels", () => {
  assert.equal(DEFAULT_DOMAIN_PRESET, "neutral");
  assert.deepEqual(DOMAIN_PRESET_IDS, [
    "neutral",
    "personal_assistant",
    "engineering_repo",
    "ops_triage",
    "customer_memory",
  ]);

  const neutralEn = resolveSignatureKernel("private_analyst", { locale: "en", domainPreset: "neutral" });
  assert.equal(neutralEn, SIGNATURE_KERNELS.private_analyst);

  for (const id of DOMAIN_PRESET_IDS) {
    const preset = getDomainPreset(id);
    assert.equal(preset, DOMAIN_PRESETS[id]);
    assert.ok(preset.label.en.length > 0 && preset.label["zh-CN"].length > 0);
    assert.ok(preset.principalRole.en.length > 0 && preset.principalRole["zh-CN"].length > 0);
    assert.ok(preset.defaultNamespaces.length >= 1);
    assert.ok(preset.defaultSettlingMinutes > 0);

    const enPrivate = resolveSignatureKernel("private_analyst", { locale: "en", domainPreset: id });
    const zhPrivate = resolveSignatureKernel("private_analyst", { locale: "zh-CN", domainPreset: id });
    if (id === "neutral") {
      assert.equal(preset.kernelFraming.en, "");
      assert.equal(preset.kernelFraming["zh-CN"], "");
    } else {
      assert.ok(enPrivate.includes(preset.kernelFraming.en));
      assert.ok(zhPrivate.includes(preset.kernelFraming["zh-CN"]));
      assert.ok(preset.policyHints.en.length >= 1);
      assert.ok(preset.policyHints["zh-CN"].length >= 1);
    }

    // public_extractor and strict_auditor remain strictly isolated regardless of domainPreset
    assert.equal(
      resolveSignatureKernel("public_extractor", { locale: "en", domainPreset: id }),
      getLocalePolicyPack("en").kernels.public_extractor
    );
    assert.equal(
      resolveSignatureKernel("strict_auditor", { locale: "zh-CN", domainPreset: id }),
      getLocalePolicyPack("zh-CN").kernels.strict_auditor
    );
  }
});

test("JsonSchemaTargets enforces assertNoForcedBooleanGate and compiles tri-target contracts with trailing-comma recovery", () => {
  const forcedGate = z.strictObject({ approved: z.literal(true) });
  assert.throws(
    () => compileOutputContract("ForcedGate", forcedGate, { complexReasoning: false }),
    ForcedBooleanGateError
  );
  assert.throws(() => toOpenAiStrictSchema("ForcedGate", forcedGate), ForcedBooleanGateError);
  assert.throws(() => toGeminiJsonSchema(forcedGate), ForcedBooleanGateError);
  assert.throws(() => toCompactTypeDsl(forcedGate), ForcedBooleanGateError);
  assert.throws(
    () =>
      assertNoForcedBooleanGate({
        type: "object",
        properties: { gate: { $ref: "#/$defs/onlyTrue" } },
        $defs: { onlyTrue: { type: "boolean", enum: [true] } },
      }),
    ForcedBooleanGateError
  );

  // Balanced boolean discriminated union and explicit discriminantKeys are allowed
  const balanced = z.object({
    outcome: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), value: z.string() }),
      z.object({ ok: z.literal(false), reason: z.string() }),
    ]),
  });
  assert.doesNotThrow(() => compileOutputContract("Balanced", balanced, { complexReasoning: false }));
  assert.doesNotThrow(() =>
    assertNoForcedBooleanGate({ type: "object", properties: { ready: { type: "boolean", const: true } } }, [
      "ready",
    ])
  );

  // Temporal DSL types (ISODateTime / ISODate), standard tool schema (no propertyOrdering), and trailing-comma recovery
  const datedSchema = z.strictObject({
    occurredAt: z.iso.datetime({ offset: true }),
    dueDate: z.iso.date().optional(),
    note: z.string().nullable().optional(),
  });
  const dsl = toCompactTypeDsl(datedSchema);
  assert.match(dsl, /occurredAt: ISODateTime;/);
  assert.match(dsl, /dueDate\?: ISODate;/);
  assert.equal(JSON.stringify(toStandardToolJsonSchema(datedSchema)).includes("propertyOrdering"), false);
  assert.ok(Array.isArray(toGeminiJsonSchema(datedSchema).propertyOrdering));

  const parsed = parseWithCompiledSchema(
    datedSchema,
    '```json\n{"rationale":"checked","occurredAt":"2026-12-30T10:00:00Z","dueDate":null,"note":null,}\n```'
  );
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.equal(parsed.rationale, "checked");
    assert.equal(parsed.data.dueDate, undefined);
    assert.equal(parsed.data.note, null);
  }
});

test("FetchSseModelDriver + StructuredModelNegotiator run 6-round OpenAI & Gemini fallback preserving thinking parameters", async () => {
  resetDriverNegotiationCaches();

  // 1. OpenAI: stream required + stream_options rejected + json_schema rejected + json_object rejected -> Tier C SSE
  //    while strictly preserving reasoning_effort: "high" across ALL rounds!
  const oaBodies: Array<Record<string, unknown>> = [];
  const oaDriver = createFetchSseModelDriver({
    protocol: "openai-compatible",
    baseUrl: "https://oa-6round.example.invalid/v1",
    apiKey: "sk-test",
    model: "deepseek-v4.1-flash",
    thoughtLevel: "high",
    preferStream: false,
    allowStreamFallback: true,
    maxRetries: 0,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      oaBodies.push(body);
      if (body.stream !== true) {
        return new Response('{"error":{"message":"streaming must be true for this gateway"}}', {
          status: 400,
        });
      }
      if ("stream_options" in body) {
        return new Response('{"error":{"message":"Unknown parameter: stream_options"}}', { status: 400 });
      }
      if ((body.response_format as { type?: string } | undefined)?.type === "json_schema") {
        return new Response('{"error":{"message":"response_format json_schema unsupported"}}', {
          status: 400,
        });
      }
      if ((body.response_format as { type?: string } | undefined)?.type === "json_object") {
        return new Response('{"error":{"message":"response_format json_object unsupported"}}', {
          status: 422,
        });
      }
      const sse = [
        'data: {"model":"deepseek-v4.1-flash","choices":[{"delta":{"role":"assistant","content":"{\\"verdict\\":\\"keep\\","}}]}',
        'data: {"model":"deepseek-v4.1-flash","choices":[{"finish_reason":"stop","delta":{"content":"\\"summary\\":\\"sse-ok\\"}"}}],"usage":{"prompt_tokens":200,"completion_tokens":60,"total_tokens":260,"prompt_tokens_details":{"cached_tokens":140},"completion_tokens_details":{"reasoning_tokens":35}}}',
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });

  const oaRes = await oaDriver.infer(makeRequest());
  assert.equal(oaRes.text, '{"verdict":"keep","summary":"sse-ok"}');
  assert.equal(oaRes.cachedTokens, 140);
  assert.equal(oaRes.thoughtTokens, 35);
  assert.equal(oaBodies.length, 5);
  for (const body of oaBodies) {
    assert.equal(body.reasoning_effort, "high", "Schema/stream fallbacks must NEVER strip reasoning_effort");
  }
  const finalOaUser = (oaBodies.at(-1)!.messages as Array<{ content: string }>)[1]!.content;
  assert.equal(finalOaUser.match(/<output_contract>/g)?.length, 1);

  // 2. Gemini: responseJsonSchema 400 -> multi-branch responseSchema (Tier A2) -> anyOf 400 -> Tier B -> mime 400 -> Tier C
  //    while strictly preserving thinkingConfig: { thinkingLevel: "HIGH" } across ALL rounds!
  const gemBodies: Array<Record<string, unknown>> = [];
  const gemDriver = createFetchSseModelDriver({
    protocol: "gemini",
    baseUrl: "https://gem-6round.example.invalid/v1beta",
    apiKey: "gm-test",
    model: "gemini-3-flash",
    thoughtLevel: "high",
    preferStream: false,
    maxRetries: 0,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      gemBodies.push(body);
      const gen = body.generationConfig as Record<string, unknown> | undefined;
      if (gen && "responseJsonSchema" in gen) {
        return new Response('{"error":{"message":"Unknown name responseJsonSchema"}}', { status: 400 });
      }
      if (gen && "responseSchema" in gen) {
        return new Response('{"error":{"message":"responseSchema anyOf unsupported"}}', { status: 400 });
      }
      if (gen?.responseMimeType === "application/json") {
        return new Response('{"error":{"message":"responseMimeType application/json unsupported"}}', {
          status: 400,
        });
      }
      return okGemini("gemini-3-flash", '{"verdict":"update","summary":"gem-tier-c"}', {
        promptTokenCount: 500,
        cachedContentTokenCount: 310,
        candidatesTokenCount: 40,
        thoughtsTokenCount: 190,
        totalTokenCount: 730,
      });
    },
  });

  const gemRes = await gemDriver.infer(makeRequest());
  assert.equal(gemRes.text, '{"verdict":"update","summary":"gem-tier-c"}');
  assert.equal(gemRes.cachedTokens, 310);
  assert.equal(gemRes.thoughtTokens, 190);
  assert.equal(gemBodies.length, 4);
  for (const body of gemBodies) {
    assert.deepEqual(
      (body.generationConfig as Record<string, unknown>).thinkingConfig,
      { thinkingLevel: "HIGH" },
      "Gemini schema fallbacks must NEVER strip thinkingConfig"
    );
  }
  const tierA2Schema = (gemBodies[1]!.generationConfig as { responseSchema: Record<string, unknown> })
    .responseSchema;
  const planBranches = ((tierA2Schema.properties as Record<string, { anyOf: unknown[] }>).plan?.anyOf ?? [])
    .length;
  assert.equal(planBranches, 3, "Tier A2 responseSchema must preserve all multi-branch anyOf object unions");
  assert.equal(
    (toGeminiResponseSchema(complexContract.geminiJsonSchemaWithRationale!).propertyOrdering as string[])[0],
    "rationale"
  );

  // 3. Explicit thinking rejection drops ONLY thinking and injects rationale for gpt-4o / gemini-3-flash
  resetDriverNegotiationCaches();
  const dropEffortBodies: Array<Record<string, unknown>> = [];
  const dropEffortDriver = createFetchSseModelDriver({
    protocol: "openai-compatible",
    baseUrl: "https://drop-effort.example.invalid/v1",
    model: "gpt-4o",
    thoughtLevel: "high",
    preferStream: false,
    maxRetries: 0,
    fetchImpl: async (_u, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      dropEffortBodies.push(body);
      if ("reasoning_effort" in body) {
        return new Response('{"error":{"message":"Unknown parameter: reasoning_effort"}}', { status: 400 });
      }
      return okOpenAi("gpt-4o", '{"verdict":"keep","summary":"ok"}');
    },
  });
  await dropEffortDriver.infer(makeRequest());
  assert.equal(dropEffortBodies.length, 2);
  assert.equal("reasoning_effort" in dropEffortBodies[1]!, false);
  const droppedRf = dropEffortBodies[1]!.response_format as {
    type: string;
    json_schema: { schema: { properties: Record<string, unknown> } };
  };
  assert.equal(droppedRf.type, "json_schema");
  assert.equal(Object.keys(droppedRf.json_schema.schema.properties)[0], "rationale");

  // 4. Bounded LRU cache eviction check
  clearStructuredTierCache();
  setCachedStructuredTier("pinned-key", "tier_b");
  for (let i = 0; i < 260; i += 1) {
    if (i === 128) assert.equal(getCachedStructuredTier("pinned-key"), "tier_b");
    setCachedStructuredTier(`evict-${i}`, "tier_c");
  }
  assert.equal(getCachedStructuredTier("pinned-key"), "tier_b");
  assert.equal(getCachedStructuredTier("evict-0"), undefined);
});

test("FetchSseModelDriver handles ModelRefusalError, max_completion_tokens unlock, and createCliModelDriver", async () => {
  resetDriverNegotiationCaches();

  // 1. choice.message.refusal throws deterministic non-retryable ModelRefusalError while metering usage
  const usages: ModelResponse[] = [];
  const refusalDriver = createFetchSseModelDriver({
    protocol: "openai-compatible",
    baseUrl: "https://refusal.example.invalid/v1",
    model: "gpt-4o",
    maxRetries: 2,
    sleep: async () => {},
    fetchImpl: async () =>
      Response.json({
        model: "gpt-4o",
        choices: [
          { finish_reason: "stop", message: { role: "assistant", content: null, refusal: "Policy refusal" } },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 12,
          total_tokens: 112,
          prompt_tokens_details: { cached_tokens: 48 },
        },
      }),
  });
  await assert.rejects(
    refusalDriver.infer(makeRequest(), { onUsage: (res) => usages.push(res) }),
    (err: unknown) => {
      assert.ok(err instanceof ModelRefusalError);
      assert.equal(err.retryable, false);
      assert.equal(err.refusal, "Policy refusal");
      assert.equal(err.contractId, "ComplexTriage");
      return true;
    }
  );
  assert.equal(usages[0]?.cachedTokens, 48);

  // 2. o3 uses max_completion_tokens for reactive truncation unlock
  const seenUnlock: Array<{ max_tokens?: number; max_completion_tokens?: number }> = [];
  const o3Driver = createFetchSseModelDriver({
    protocol: "openai-compatible",
    baseUrl: "https://o3.example.invalid/v1",
    model: "o3",
    thoughtLevel: "high",
    preferStream: false,
    maxRetries: 0,
    fetchImpl: async (_u, init) => {
      const body = JSON.parse(String(init?.body)) as { max_tokens?: number; max_completion_tokens?: number };
      seenUnlock.push({ max_tokens: body.max_tokens, max_completion_tokens: body.max_completion_tokens });
      if (body.max_completion_tokens === undefined) {
        return Response.json({
          model: "o3",
          choices: [{ finish_reason: "length", message: { role: "assistant", content: "" } }],
          usage: { prompt_tokens: 200, completion_tokens: 4096, total_tokens: 4296 },
        });
      }
      if (body.max_completion_tokens === 32768) {
        return new Response('{"error":{"message":"max_completion_tokens must be <= 16384"}}', {
          status: 400,
        });
      }
      return okOpenAi("o3", '{"verdict":"keep","summary":"unlocked"}', {
        prompt_tokens: 200,
        completion_tokens: 5100,
        total_tokens: 5300,
        completion_tokens_details: { reasoning_tokens: 4900 },
      });
    },
  });
  const o3Res = await o3Driver.infer(makeRequest());
  assert.equal(o3Res.text, '{"verdict":"keep","summary":"unlocked"}');
  assert.equal(o3Res.thoughtTokens, 4900);
  assert.deepEqual(seenUnlock, [
    { max_tokens: undefined, max_completion_tokens: undefined },
    { max_tokens: undefined, max_completion_tokens: 32768 },
    { max_tokens: undefined, max_completion_tokens: 16384 },
  ]);

  // 3. createCliModelDriver renders isolated prompt with adaptive rationale & executes injected runner
  assert.equal(shouldUseCliRationale(complexContract, "low"), true);
  assert.equal(shouldUseCliRationale(complexContract, "max"), false);
  assert.match(buildCliInferencePrompt(makeRequest(), "low"), /rationale:\s*string \| null/);
  assert.equal(buildCliInferencePrompt(makeRequest(), "max").includes("rationale"), false);

  let capturedStdin = "";
  const cliDriver = createCliModelDriver({
    command: "mock-cli",
    args: ["exec"],
    model: "codex-mini-latest",
    thoughtLevel: "low",
    execRunner: async (params) => {
      capturedStdin = params.stdin ?? "";
      return { stdout: '```json\n{"verdict":"keep","summary":"cli-ok"}\n```', stderr: "", exitCode: 0 };
    },
  });
  const cliRes = await cliDriver.infer(makeRequest());
  assert.equal(cliRes.text, '{"verdict":"keep","summary":"cli-ok"}');
  assert.match(capturedStdin, /<control_kernel>/);
  assert.match(capturedStdin, /<output_contract>/);

  // 4. Gemini models/ prefix is stripped before URL encoding so endpoints never emit models%2F
  const seenGemUrls: string[] = [];
  const prefixedGemDriver = createFetchSseModelDriver({
    protocol: "gemini",
    baseUrl: "https://gem-prefix.example.invalid/v1beta",
    apiKey: "gm-test",
    model: "models/gemini-2.5-flash",
    thoughtLevel: "medium",
    preferStream: false,
    maxRetries: 0,
    fetchImpl: async (url) => {
      seenGemUrls.push(String(url));
      return okGemini("gemini-2.5-flash", '{"verdict":"keep","summary":"prefixed-ok"}');
    },
  });
  const prefGemRes = await prefixedGemDriver.infer(makeRequest());
  assert.equal(prefGemRes.text, '{"verdict":"keep","summary":"prefixed-ok"}');
  assert.equal(
    seenGemUrls[0],
    "https://gem-prefix.example.invalid/v1beta/models/gemini-2.5-flash:generateContent"
  );

  // 5. Default spawn runner handles early-exiting child without unhandled EPIPE on stdin write
  const earlyExitDriver = createCliModelDriver({
    command: process.execPath,
    args: [
      "-e",
      'process.stdout.write(JSON.stringify({verdict:"keep",summary:"early-exit"}));process.exit(0);',
    ],
    model: "default",
    timeoutMs: 5_000,
  });
  const largeReq: Request = {
    ...makeRequest(),
    input: JSON.stringify({ pad: "x".repeat(256 * 1024) }),
  };
  const earlyRes = await earlyExitDriver.infer(largeReq);
  assert.equal(earlyRes.text, '{"verdict":"keep","summary":"early-exit"}');
});

test("ModelPolicyHook defaults to neutral allow-all and enforces custom host policies before & after inference", async () => {
  assert.equal(DEFAULT_MODEL_POLICY_HOOK.isModelAllowed?.("any-model-id"), true);
  assert.equal(matchesReportedModel("gpt-4o", "gpt-4o-2026-01-01"), true);
  assert.equal(matchesReportedModel("gpt-4o", "gpt-4o-mini"), false);

  const denyPolicy: ModelPolicyHook = {
    isModelAllowed: (id) => !id.toLowerCase().startsWith("forbidden-"),
    blockedReason: (id) => `Blocked by host compliance policy: ${id}`,
  };

  assert.throws(
    () => assertModelAllowed("forbidden-model", denyPolicy),
    (err: unknown) => {
      assert.ok(err instanceof LoomError);
      assert.equal(err.code, "MODEL_NOT_ALLOWED");
      assert.match(err.message, /Blocked by host compliance policy/);
      return true;
    }
  );
  assert.equal(matchesReportedModel("gpt-4o", "forbidden-proxy", denyPolicy), false);

  // Blocks BEFORE fetch dispatch
  let fetchCalled = false;
  const blockedDriver = createFetchSseModelDriver({
    protocol: "openai-compatible",
    baseUrl: "https://policy.example.invalid/v1",
    model: "forbidden-v1",
    modelPolicyHook: denyPolicy,
    fetchImpl: async () => {
      fetchCalled = true;
      return okOpenAi("forbidden-v1", "{}");
    },
  });
  await assert.rejects(() => blockedDriver.infer(makeRequest()), /Blocked by host compliance policy/);
  assert.equal(fetchCalled, false);

  // Rejects gateway-substituted disallowed reported model
  const swapDriver = createFetchSseModelDriver({
    protocol: "openai-compatible",
    baseUrl: "https://policy-swap.example.invalid/v1",
    model: "default",
    modelPolicyHook: denyPolicy,
    fetchImpl: async () => okOpenAi("forbidden-gateway-model", '{"verdict":"keep","summary":"nope"}'),
  });
  const swapRes = await swapDriver.infer(makeRequest());
  assert.equal(swapRes.text, "");
  assert.ok(swapRes.rejected);
});

test("LoomSignature supports locale, domainPreset, modelPolicyHook, hash invariant, and budget-guarded 1-shot self-healing", async () => {
  interface DemoCtx {
    hasRepoContext: boolean;
    allowedRefs: Set<string>;
  }
  const wireSchema = z.strictObject({
    ref: z.string().min(1),
    summary: z.string().min(1),
  });

  const makeSig = (
    retryable: boolean
  ): LoomSignature<DemoCtx, { ref: string; summary: string }, { ref: string; summary: string }> => ({
    id: "AdrTriage",
    stage: "S2",
    kernel: "private_analyst",
    complexReasoning: true,
    retryable,
    wireSchema,
    policies: [
      {
        id: "core",
        when: () => true,
        rule: (_ctx, loc) => (loc === "zh-CN" ? "核心条款。" : "Core clause."),
      },
      { id: "repo", when: (ctx) => ctx.hasRepoContext, rule: "Cite commit or ADR IDs." },
    ],
    parseAndVerify: (wire, ctx) =>
      ctx.allowedRefs.has(wire.ref)
        ? { ok: true, value: wire }
        : {
            ok: false,
            diagnostics: [{ code: "invalid_ref", path: "ref", message: `Ref ${wire.ref} is not visible` }],
          },
  });

  const baseIo: SignatureIO = {
    now: Date.parse("2026-12-30T12:00:00Z"),
    principal: "tech-lead",
    namespace: "repo:payments",
    domainPreset: "engineering_repo",
    infer: async () => JSON.stringify({ ref: "E1", summary: "verified" }),
  };

  // 1. Default en locale + engineering_repo framing + [Sig:id#digest8] + hash invariant
  const compiled = compileSignatureRequest(
    baseIo,
    makeSig(true),
    { hasRepoContext: true, allowedRefs: new Set(["E1"]) },
    { items: ["E1"] }
  );
  assert.equal(compiled.locale, "en");
  assert.equal(compiled.domainPreset, "engineering_repo");
  assert.equal(
    compiled.request.hash,
    hash(compiled.request.stage, compiled.request.system, compiled.request.input)
  );
  assert.ok(
    compiled.request.system.startsWith(
      `[Sig:AdrTriage#${compiled.outputContract.schemaDigest.slice(0, 8)}]\n`
    )
  );
  assert.ok(compiled.request.system.includes(DOMAIN_PRESETS.engineering_repo.kernelFraming.en));
  assert.deepEqual(compiled.activePolicyIds, ["core", "repo"]);
  const parsedInput = JSON.parse(compiled.request.input) as Record<string, unknown>;
  assert.equal(parsedInput.principal, "tech-lead");
  assert.equal(parsedInput.namespace, "repo:payments");

  // 2. Budget-guarded 1-shot diagnostic self-healing succeeds on attempt 2 (en & zh-CN repair directives)
  let budget = 2;
  const repairReqs: Request[] = [];
  const repaired = await runSignature(
    {
      ...baseIo,
      remainingCalls: () => budget,
      infer: async (req) => {
        budget -= 1;
        repairReqs.push(req);
        if (repairReqs.length === 1) {
          return JSON.stringify({ rationale: "guessed", ref: "E99", summary: "wrong" });
        }
        return JSON.stringify({ rationale: "fixed", ref: "E1", summary: "grounded" });
      },
    },
    makeSig(true),
    { hasRepoContext: false, allowedRefs: new Set(["E1"]) },
    { items: ["E1"] },
    { reserve: 0 }
  );
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.attempts, 2);
  assert.deepEqual(repaired.value, { ref: "E1", summary: "grounded" });
  assert.equal(repaired.rationale, "fixed");
  assert.equal(repairReqs.length, 2);
  assert.ok(repairReqs[1]!.system.includes("invalid_ref"));
  assert.ok(repairReqs[1]!.system.includes(getLocalePolicyPack("en").repairDirectiveHeader));
  assert.equal(repairReqs[1]!.hash, hash(repairReqs[1]!.stage, repairReqs[1]!.system, repairReqs[1]!.input));

  // 3. Strictly 0 retries when retryable: false OR remainingCalls <= reserve
  let gateCalls = 0;
  await assert.rejects(
    runSignature(
      {
        ...baseIo,
        remainingCalls: () => 10,
        infer: async () => {
          gateCalls += 1;
          return JSON.stringify({ ref: "E99", summary: "bad" });
        },
      },
      makeSig(false),
      { hasRepoContext: false, allowedRefs: new Set(["E1"]) },
      { items: ["E1"] }
    ),
    SignatureExecutionError
  );
  assert.equal(gateCalls, 1);

  let budgetExhaustedCalls = 0;
  let rem = 1;
  await assert.rejects(
    runSignature(
      {
        ...baseIo,
        remainingCalls: () => rem,
        infer: async () => {
          rem -= 1;
          budgetExhaustedCalls += 1;
          return JSON.stringify({ ref: "E99", summary: "bad" });
        },
      },
      makeSig(true),
      { hasRepoContext: false, allowedRefs: new Set(["E1"]) },
      { items: ["E1"] },
      { reserve: 0 }
    ),
    SignatureExecutionError
  );
  assert.equal(budgetExhaustedCalls, 1);

  // 4. modelPolicyHook blocks disallowed model before infer inside runSignature
  let policyInferCalled = false;
  await assert.rejects(
    runSignature(
      {
        ...baseIo,
        modelId: "blocked-x",
        modelPolicyHook: { isModelAllowed: (m) => m !== "blocked-x" },
        infer: async () => {
          policyInferCalled = true;
          return JSON.stringify({ ref: "E1", summary: "ok" });
        },
      },
      makeSig(false),
      { hasRepoContext: false, allowedRefs: new Set(["E1"]) },
      { items: ["E1"] }
    ),
    (err: unknown) => err instanceof LoomError && err.code === "MODEL_NOT_ALLOWED"
  );
  assert.equal(policyInferCalled, false);
});
