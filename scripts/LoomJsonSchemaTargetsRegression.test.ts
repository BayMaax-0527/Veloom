import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { hash, type Request } from "@veloom/context-loom/core/Contracts";
import {
  COMPILED_POLICY_ENTRIES,
  COMPILED_POLICY_SNAPSHOT,
  getCompiledPolicyRule,
  verifyCompiledPolicySnapshot,
} from "@veloom/context-loom/lite/LoomCompiledPolicies";
import { parseLoomSearchQuery } from "@veloom/context-loom/lite/LoomSearchQuery";
import type { LoomiSetting } from "@veloom/context-loom/lite/LoomSettings";
import {
  compileSignatureRequest,
  type LoomSignature,
  runSignature,
  SIGNATURE_KERNELS,
  SignatureExecutionError,
  type SignatureIO,
} from "@veloom/context-loom/lite/LoomSignature";
import {
  assertNoForcedBooleanGate,
  compileOutputContract,
  extractJsonFromModelText,
  ForcedBooleanGateError,
  parseWithCompiledSchema,
  toCompactTypeDsl,
  toGeminiJsonSchema,
  toOpenAiStrictSchema,
  toStandardToolJsonSchema,
} from "@veloom/shared/JsonSchemaTargets.js";
import {
  LOOMI_PRESENT_TOOL_NAME,
  LOOMI_SETTINGS_TOOL_NAME,
  loomSearchInputSchema,
  loomSearchToolDescriptor,
  loomiSettingsToolDescriptor,
  loomiSettingsToolInputSchema,
  loomTools,
  normalizePresentPayload,
  normalizePresentTables,
  parseLoomiSettingsToolInput,
  presentFilePlanIntentSchema,
  presentToolDescriptor,
  presentToolStrictSchema,
  presentToolWireSchema,
  serializeLoomSearchInputToCanonicalQuery,
} from "@veloom/shared/LoomTools.js";
import { z } from "zod";

const OPENAI_FORBIDDEN_KEYS = new Set([
  "oneOf",
  "$defs",
  "definitions",
  "$ref",
  "$schema",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "default",
  "propertyNames",
]);

function assertValidOpenAiStrictTree(node: unknown, path = "$"): void {
  assert.ok(node && typeof node === "object" && !Array.isArray(node), `Node at ${path} must be an object`);
  const obj = node as Record<string, unknown>;
  const meaningful = Object.keys(obj).filter((k) => k !== "description" && k !== "title");
  assert.ok(meaningful.length > 0, `Bare empty schema {} found at ${path}`);

  for (const forbidden of OPENAI_FORBIDDEN_KEYS) {
    assert.equal(forbidden in obj, false, `Forbidden key "${forbidden}" found at ${path}`);
  }

  if (obj.type === "object") {
    assert.equal(obj.additionalProperties, false, `additionalProperties must be false at ${path}`);
    assert.ok(
      obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties),
      `properties missing on object at ${path}`
    );
    const propKeys = Object.keys(obj.properties as Record<string, unknown>);
    assert.deepEqual(obj.required, propKeys, `required must include every property key at ${path}`);
    for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) {
      assertValidOpenAiStrictTree(v, `${path}.${k}`);
    }
  }

  if (obj.type === "array") {
    assertValidOpenAiStrictTree(obj.items, `${path}[]`);
  }

  if (Array.isArray(obj.anyOf)) {
    assert.ok(obj.anyOf.length > 0, `Empty anyOf at ${path}`);
    for (let i = 0; i < obj.anyOf.length; i += 1) {
      assertValidOpenAiStrictTree(obj.anyOf[i], `${path}.anyOf[${i}]`);
    }
  }
}

function assertValidGeminiTree(node: unknown, path = "$"): void {
  assert.ok(node && typeof node === "object" && !Array.isArray(node), `Node at ${path} must be an object`);
  const obj = node as Record<string, unknown>;
  for (const forbidden of [
    "oneOf",
    "const",
    "$defs",
    "$ref",
    "$schema",
    "default",
    "minLength",
    "maxLength",
    "pattern",
  ]) {
    assert.equal(forbidden in obj, false, `Forbidden Gemini key "${forbidden}" found at ${path}`);
  }
  if (obj.type === "object" && obj.properties && typeof obj.properties === "object") {
    const propKeys = Object.keys(obj.properties as Record<string, unknown>);
    assert.deepEqual(
      obj.propertyOrdering,
      propKeys,
      `propertyOrdering must match Object.keys(properties) at ${path}`
    );
    for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) {
      assertValidGeminiTree(v, `${path}.${k}`);
    }
  }
  if (obj.type === "array") {
    assertValidGeminiTree(obj.items, `${path}[]`);
  }
  if (Array.isArray(obj.anyOf)) {
    for (let i = 0; i < obj.anyOf.length; i += 1) {
      assertValidGeminiTree(obj.anyOf[i], `${path}.anyOf[${i}]`);
    }
  }
}

test("JsonSchemaTargets compiles Zod 4 .transform() schemas via io:input and produces JSON-clonable contracts", () => {
  const sharedCitation = z.object({
    originalId: z.string().min(1).max(32),
    quote: z.string().max(400).optional(),
  });
  const wireSchema = z.object({
    occurredAt: z.iso.datetime({ offset: true }).transform((s) => Date.parse(s)),
    dueDate: z.iso
      .date()
      .transform((s) => `${s}T09:00:00Z`)
      .optional(),
    sensitive: z
      .union([z.string().max(200), z.boolean().transform((v) => (v ? "包含敏感信息" : undefined))])
      .nullish(),
    primaryRef: sharedCitation,
    extraRefs: z.array(sharedCitation).default([]),
    fallbackUnknown: z.unknown().optional(),
  });

  const contract = compileOutputContract("TransformTest", wireSchema, { complexReasoning: true });
  assert.equal(contract.id, "TransformTest");
  assert.match(contract.schemaDigest, /^[a-f0-9]{64}$/);
  assert.equal(contract.complexReasoning, true);
  assert.ok(contract.openAiStrictWithRationale);
  assert.ok(contract.geminiJsonSchemaWithRationale);
  assert.ok(contract.compactDslWithRationale);

  // Pure JSON-clonable across worker boundaries
  const cloned = structuredClone(contract);
  assert.deepEqual(cloned, JSON.parse(JSON.stringify(contract)));

  // OpenAI Strict tree check (both plain & withRationale)
  assert.equal(contract.openAiStrict.strict, true);
  assertValidOpenAiStrictTree(contract.openAiStrict.schema);
  assertValidOpenAiStrictTree(contract.openAiStrictWithRationale!.schema);

  const ratProps = contract.openAiStrictWithRationale!.schema.properties as Record<string, unknown>;
  const ratKeys = Object.keys(ratProps);
  assert.equal(ratKeys[0], "rationale");
  assert.equal((contract.openAiStrictWithRationale!.schema.required as string[])[0], "rationale");
  assert.deepEqual((ratProps.rationale as Record<string, unknown>).anyOf, [
    { type: "string" },
    { type: "null" },
  ]);

  // Gemini tree check (both plain & withRationale)
  assertValidGeminiTree(contract.geminiJsonSchema);
  assertValidGeminiTree(contract.geminiJsonSchemaWithRationale!);
  assert.equal((contract.geminiJsonSchemaWithRationale!.propertyOrdering as string[])[0], "rationale");
  assert.equal(
    Object.keys(contract.geminiJsonSchemaWithRationale!.properties as Record<string, unknown>)[0],
    "rationale"
  );

  // Compact DSL renders rationale as required first field when enabled
  const dslLines = contract.compactDslWithRationale!.split("\n");
  assert.ok(dslLines[1]?.trim().startsWith("rationale: string | null;"));
  assert.ok(contract.compactDsl.length < JSON.stringify(contract.openAiStrict).length);

  // const: null compiles cleanly to { type: "null" } without invalid enum: [null]
  const nullLitSchema = z.object({ cleared: z.literal(null) });
  const nullOpenAi = toOpenAiStrictSchema("NullLit", nullLitSchema);
  const nullGemini = toGeminiJsonSchema(nullLitSchema);
  assert.deepEqual((nullOpenAi.schema.properties as Record<string, unknown>).cleared, { type: "null" });
  assert.deepEqual((nullGemini.properties as Record<string, unknown>).cleared, { type: "null" });
});

test("OpenAI Strict rejects non-object roots and dynamic z.record, and omits rationale variants when complexReasoning is false", () => {
  const rootUnion = z.discriminatedUnion("step", [
    z.object({ step: z.literal("read"), id: z.string() }),
    z.object({ step: z.literal("done"), note: z.string() }),
  ]);
  assert.throws(() => toOpenAiStrictSchema("RootUnion", rootUnion), /root object schema/i);

  const dynamicRecord = z.object({
    rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
  });
  assert.throws(() => toOpenAiStrictSchema("DynamicRecord", dynamicRecord), /dynamic-key records/i);

  const simpleSchema = z.object({ pages: z.array(z.number().int()) });
  const contract = compileOutputContract("PublicPageSelect", simpleSchema, { complexReasoning: false });
  assert.equal(contract.openAiStrictWithRationale, undefined);
  assert.equal(contract.geminiJsonSchemaWithRationale, undefined);
  assert.equal(contract.compactDslWithRationale, undefined);
});

test("Gemini responseJsonSchema preserves ALL 5 filePlans object union variants and injects propertyOrdering everywhere", () => {
  const planWrapper = z.object({
    plans: z.array(
      z.object({
        title: z.string().min(1),
        fileRef: z.string().min(1),
        intent: presentFilePlanIntentSchema,
      })
    ),
  });

  const gemini = toGeminiJsonSchema(planWrapper, { injectRationale: true });
  assertValidGeminiTree(gemini);
  assert.equal((gemini.propertyOrdering as string[])[0], "rationale");

  const props = gemini.properties as Record<string, Record<string, unknown>>;
  const planItems = props.plans!.items as Record<string, unknown>;
  const intentSchema = (planItems.properties as Record<string, Record<string, unknown>>).intent!;
  const branches = intentSchema.anyOf as Array<Record<string, unknown>>;
  assert.equal(branches.length, 5, "All 5 filePlan intent object branches must be preserved");

  const ops = branches.map((branch) => {
    const opProp = (branch.properties as Record<string, Record<string, unknown>>).op!;
    return (opProp.enum as string[])[0];
  });
  assert.deepEqual(ops, [
    "replace_text",
    "replace_hunks",
    "move_detail",
    "update_cells",
    "append_detail_row",
  ]);
});

test("assertNoForcedBooleanGate rejects non-discriminant literal true across all targets while allowing z.boolean() and balanced discriminants", () => {
  const rubberStampGate = z.strictObject({
    approved: z.literal(true),
  });
  assert.throws(() => compileOutputContract("BadSettingGate", rubberStampGate, { complexReasoning: false }), {
    name: "ForcedBooleanGateError",
  });
  assert.throws(() => toOpenAiStrictSchema("BadSettingGate", rubberStampGate), ForcedBooleanGateError);
  assert.throws(() => toGeminiJsonSchema(rubberStampGate), ForcedBooleanGateError);
  assert.throws(() => toCompactTypeDsl(rubberStampGate), ForcedBooleanGateError);

  const nestedPrivacyGate = z.object({
    checks: z.object({
      concreteEvent: z.literal(true),
      publicTermsAndHostOnly: z.boolean(),
    }),
  });
  assert.throws(
    () => compileOutputContract("BadPrivacyGate", nestedPrivacyGate, { complexReasoning: true }),
    ForcedBooleanGateError
  );

  // Raw JSON Schema with single-value enum: [true], nullable const: true, $ref indirection, or multi-true anyOf
  const badRawSchemas = [
    { type: "object", properties: { ok: { type: "boolean", enum: [true] } } },
    { type: "object", properties: { ok: { anyOf: [{ type: "boolean", const: true }, { type: "null" }] } } },
    {
      type: "object",
      properties: { approved: { $ref: "#/$defs/gate" } },
      $defs: { gate: { type: "boolean", const: true } },
    },
    {
      type: "object",
      properties: {
        approved: {
          anyOf: [
            { type: "boolean", const: true },
            { type: "boolean", enum: [true] },
          ],
        },
      },
    },
  ];
  for (const raw of badRawSchemas)
    assert.throws(() => assertNoForcedBooleanGate(raw), ForcedBooleanGateError);

  // Safe boolean wire schema passes
  const safeGate = z.strictObject({
    concreteEvent: z.boolean(),
    externalProofRequired: z.boolean(),
    publicTermsAndHostOnly: z.boolean(),
    noPrivateInference: z.boolean(),
    withinEventAndWindow: z.boolean(),
    stillOpen: z.boolean(),
  });
  const compiled = compileOutputContract("SafePrivacyGate", safeGate, { complexReasoning: true });
  assertValidOpenAiStrictTree(compiled.openAiStrict.schema);

  // Balanced boolean discriminated union (true + false variants) passes automatically
  const balancedUnion = z.object({
    result: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), data: z.string() }),
      z.object({ ok: z.literal(false), reason: z.string() }),
    ]),
  });
  const balancedCompiled = compileOutputContract("BalancedUnion", balancedUnion, { complexReasoning: false });
  assertValidOpenAiStrictTree(balancedCompiled.openAiStrict.schema);

  // Explicit discriminantKeys override passes
  assert.doesNotThrow(() =>
    assertNoForcedBooleanGate({ type: "object", properties: { isReady: { type: "boolean", const: true } } }, [
      "isReady",
    ])
  );
});

test("parseWithCompiledSchema restores strict null -> undefined, preserves nullable null, strips rationale, and supports flat-stub dual-accept", () => {
  const challengeSchema = z.strictObject({
    step: z.enum(["continue_read", "verdict"]),
    assessment: z.string().trim().min(1).optional(),
    readMore: z.array(z.strictObject({ id: z.string(), offset: z.number().int().default(0) })).default([]),
    waitingOnWorkId: z.string().nullish(),
    digestTime: z.string().nullable().optional(),
    intent: z
      .discriminatedUnion("op", [
        z.strictObject({ op: z.literal("keep"), note: z.string().optional() }),
        z.strictObject({ op: z.literal("drop"), reason: z.string().optional() }),
      ])
      .optional(),
  });

  // 1. Strict OpenAI JSON with rationale + nulls for optional/default fields + intentional nulls for nullable/nullish fields
  const strictJson = JSON.stringify({
    rationale: "Checked O1 and O2; no contradiction found.",
    step: "verdict",
    assessment: "结论成立",
    readMore: null,
    waitingOnWorkId: null,
    digestTime: null,
    intent: { op: "keep", note: null },
  });
  const res1 = parseWithCompiledSchema(challengeSchema, strictJson);
  assert.equal(res1.success, true);
  if (res1.success) {
    assert.equal(res1.rationale, "Checked O1 and O2; no contradiction found.");
    assert.equal(res1.data.step, "verdict");
    assert.equal(res1.data.assessment, "结论成立");
    assert.deepEqual(res1.data.readMore, []); // null -> undefined triggered .default([])
    assert.equal(res1.data.waitingOnWorkId, null); // nullish preserved null
    assert.equal(res1.data.digestTime, null); // nullable preserved null
    assert.deepEqual(res1.data.intent, { op: "keep" }); // nested union optional null -> undefined
  }

  // 2. Legacy flat test stub normalized via normalizeInbound + fenced markdown extraction
  const flatStub = 'Here is my verdict:\n```json\n{"assessment":"旧桩直接返回 {含大括号}"}\n```';
  const res2 = parseWithCompiledSchema(challengeSchema, flatStub, {
    normalizeInbound: (raw) => {
      if (raw && typeof raw === "object" && !Array.isArray(raw) && !("step" in raw)) {
        const obj = raw as Record<string, unknown>;
        return {
          step: Array.isArray(obj.readMore) && obj.readMore.length ? "continue_read" : "verdict",
          ...obj,
        };
      }
      return raw;
    },
  });
  assert.equal(res2.success, true);
  if (res2.success) {
    assert.equal(res2.data.step, "verdict");
    assert.equal(res2.data.assessment, "旧桩直接返回 {含大括号}");
    assert.deepEqual(res2.data.readMore, []);
  }
  // 3. Leading prose braces and invalid earlier fenced blocks do not break JSON extraction
  assert.deepEqual(extractJsonFromModelText('Note: {not json} -> {"ok": true}'), {
    ok: true,
    value: { ok: true },
  });
  assert.deepEqual(
    extractJsonFromModelText('```text\n{bad}\n```\n```json\n{"step":"verdict","assessment":"ok"}\n```'),
    { ok: true, value: { step: "verdict", assessment: "ok" } }
  );
});

test("LoomTools preserves legacy loomTools and provides structured search serialization, settings validation, and strict-safe table cells normalization", () => {
  // Backward-compatible 3 project-scoped loom tools
  assert.deepEqual(
    loomTools.map((t) => t.name),
    ["veloom_loom_search", "veloom_loom_work", "veloom_loom_watch"]
  );
  assert.equal(loomiSettingsToolDescriptor.name, LOOMI_SETTINGS_TOOL_NAME);
  assert.equal(presentToolDescriptor.name, LOOMI_PRESENT_TOOL_NAME);

  // All 3 tool schemas compile cleanly to OpenAI Strict & Gemini, while generic descriptors omit Gemini-only propertyOrdering
  assertValidOpenAiStrictTree(toOpenAiStrictSchema("veloom_loom_search", loomSearchInputSchema).schema);
  assertValidOpenAiStrictTree(
    toOpenAiStrictSchema("veloom_loomi_settings", loomiSettingsToolInputSchema).schema
  );
  assertValidOpenAiStrictTree(presentToolStrictSchema.schema);
  for (const desc of [loomSearchToolDescriptor, loomiSettingsToolDescriptor, presentToolDescriptor]) {
    assert.equal(JSON.stringify(desc.inputSchema).includes("propertyOrdering"), false);
  }
  assertValidGeminiTree(toGeminiJsonSchema(loomSearchInputSchema));
  assertValidGeminiTree(toGeminiJsonSchema(loomiSettingsToolInputSchema));
  assertValidGeminiTree(toGeminiJsonSchema(presentToolWireSchema));
  assert.equal(
    JSON.stringify(toStandardToolJsonSchema(presentToolWireSchema)).includes("propertyOrdering"),
    false
  );

  // Search serializer -> LoomSearchQuery roundtrip
  assert.equal(serializeLoomSearchInputToCanonicalQuery({ query: "张总 报价" }), "张总 报价");
  const structuredStr = serializeLoomSearchInputToCanonicalQuery({
    mode: "search",
    text: "云帆报价",
    terms: ["价格", "预算"],
    time: {
      mode: "events",
      from: "2026-05-01T00:00:00+08:00",
      until: "2026-05-10T00:00:00+08:00",
    },
    detail: "overview",
  });
  const parsedSearch = parseLoomSearchQuery(structuredStr);
  assert.equal(parsedSearch.ok, true);
  if (parsedSearch.ok) {
    assert.equal(parsedSearch.parsed.structured, true);
    assert.equal(parsedSearch.parsed.text, "云帆报价");
    assert.deepEqual(parsedSearch.parsed.terms, ["价格", "预算"]);
    assert.equal(parsedSearch.parsed.time?.mode, "events");
    assert.equal(parsedSearch.parsed.detail, "overview");
  }

  const overviewStr = serializeLoomSearchInputToCanonicalQuery({ mode: "overview", topic: "云帆3.0" });
  const parsedOverview = parseLoomSearchQuery(overviewStr);
  assert.equal(parsedOverview.ok, true);
  if (parsedOverview.ok) {
    assert.equal(parsedOverview.parsed.overviewOnly, true);
    assert.equal(parsedOverview.parsed.topic, "云帆3.0");
  }

  assert.deepEqual(
    JSON.parse(
      serializeLoomSearchInputToCanonicalQuery({
        calendarFrom: "2026-06-01T00:00:00+08:00",
        calendarUntil: "2026-06-02T00:00:00+08:00",
      })
    ),
    {
      calendarFrom: "2026-06-01T00:00:00+08:00",
      calendarUntil: "2026-06-02T00:00:00+08:00",
    }
  );
  assert.deepEqual(JSON.parse(serializeLoomSearchInputToCanonicalQuery({ productSearch: "报价" })), {
    productSearch: "报价",
  });
  assert.deepEqual(JSON.parse(serializeLoomSearchInputToCanonicalQuery({ card: "card-1" })), {
    card: "card-1",
  });
  assert.deepEqual(JSON.parse(serializeLoomSearchInputToCanonicalQuery({ original: "O2" })), {
    original: "O2",
  });

  // Settings validation: accepts valid ops and blocks disabling outbound block via chat
  const validTiming = parseLoomiSettingsToolInput({
    op: "timing",
    digestTime: null,
    eventBatchLimit: 24,
    crossDomain: false,
  });
  assert.equal(validTiming.success, true);

  const blockedDisable = parseLoomiSettingsToolInput({ op: "profile", blockOutbound: false });
  assert.equal(blockedDisable.success, false);

  const validProfileBlock = parseLoomiSettingsToolInput({ op: "profile", blockOutbound: true });
  assert.equal(validProfileBlock.success, true);
  if (validProfileBlock.success) {
    // Compile-time proof that LoomiSettingsAction is assignable to LoomSettings.LoomiSetting
    const asCoreSetting: LoomiSetting = validProfileBlock.data;
    assert.equal(asCoreSetting.op, "profile");
  }
  const validDelegationQuiet = parseLoomiSettingsToolInput({
    op: "delegation",
    action: "grant",
    grant: {
      operation: "replace_file_text",
      project: "云帆",
      path: "notes.md",
      quiet: true,
      scope: "更新进度",
      condition: "每周五",
      startsAt: "2026-06-01T00:00:00+08:00",
      expiresAt: "2026-07-01T00:00:00+08:00",
      trigger: "time",
      windows: [{ start: "2026-06-05T09:00:00+08:00", end: "2026-06-05T18:00:00+08:00" }],
    },
  });
  assert.equal(validDelegationQuiet.success, true);
  if (validDelegationQuiet.success) {
    const asCoreDelegation: LoomiSetting = validDelegationQuiet.data;
    assert.equal(asCoreDelegation.op, "delegation");
  }

  // Present table normalization: { columns, cells } -> { columns, rows } & legacy rows passthrough
  const normalizedCells = normalizePresentPayload({
    title: "供应商对比",
    facets: {
      tables: [
        {
          title: "报价表",
          columns: [
            { key: "vendor", label: "供应商" },
            { key: "price", label: "报价", align: "right" },
          ],
          cells: [
            ["甲公司", 180],
            ["乙公司", 165],
          ],
        },
      ],
    },
  }) as { facets: { tables: Array<{ rows: Record<string, string | number>[]; cells?: unknown }> } };
  assert.deepEqual(normalizedCells.facets.tables[0]!.rows, [
    { vendor: "甲公司", price: 180 },
    { vendor: "乙公司", price: 165 },
  ]);
  assert.equal("cells" in normalizedCells.facets.tables[0]!, false);

  // Legacy rows preserved untouched
  const legacyTables = normalizePresentTables([
    {
      title: "旧格式表",
      columns: [{ key: "price", label: "报价" }],
      rows: [{ price: 85 }],
    },
  ]) as Array<{ rows: Record<string, string | number>[] }>;
  assert.deepEqual(legacyTables[0]!.rows, [{ price: 85 }]);

  // Mismatched arity rejected cleanly
  assert.throws(
    () =>
      normalizePresentTables([
        {
          title: "错列表",
          columns: [
            { key: "a", label: "A" },
            { key: "b", label: "B" },
          ],
          cells: [["only-one"]],
        },
      ]),
    /不一致/
  );

  // Verify presentToolWireSchema accepts strict-safe cells payload
  const strictPresentParsed = presentToolWireSchema.safeParse({
    title: "报价对比",
    facets: {
      tables: [
        {
          title: "报价",
          columns: [{ key: "price", label: "价格" }],
          cells: [[180]],
        },
      ],
    },
  });
  assert.equal(strictPresentParsed.success, true);
});

test("LoomCompiledPolicies SHA-256 snapshot integrity and LoomSignature hash invariant + conditional pruning + budget-capped 1-shot self-healing", async () => {
  // Policy registry integrity check
  assert.equal(verifyCompiledPolicySnapshot(), true);
  assert.ok(Object.keys(COMPILED_POLICY_ENTRIES).length >= 15);
  assert.ok(getCompiledPolicyRule("understand.core_judgment").length > 20);
  assert.equal(
    verifyCompiledPolicySnapshot({
      ...COMPILED_POLICY_SNAPSHOT,
      sha256: "0".repeat(64),
    }),
    false
  );

  // 3 immutable micro-kernels
  assert.deepEqual(Object.keys(SIGNATURE_KERNELS).sort(), [
    "private_analyst",
    "public_extractor",
    "strict_auditor",
  ]);
  assert.equal(Object.isFrozen(SIGNATURE_KERNELS), true);

  interface DemoCtx {
    hasDirectory: boolean;
    allowedRefs: Set<string>;
  }

  const schemaV1 = z.strictObject({
    ref: z.string().min(1),
    summary: z.string().min(1),
  });
  const schemaV2 = z.strictObject({
    ref: z.string().min(1),
    summary: z.string().min(1),
    confidence: z.enum(["low", "high"]).optional(),
  });

  const makeDemoSignature = (
    schema: z.ZodType<{ ref: string; summary: string }>,
    retryable: boolean
  ): LoomSignature<DemoCtx, { ref: string; summary: string }, { ref: string; summary: string }> => ({
    id: "DemoBatch",
    stage: "S2",
    kernel: "private_analyst",
    complexReasoning: true,
    retryable,
    wireSchema: schema,
    policies: [
      { id: "core", when: () => true, rule: "核心边界条款。" },
      { id: "dir", when: (ctx) => ctx.hasDirectory, rule: "目录分页条款。" },
    ],
    parseAndVerify: (wire, ctx) => {
      if (!ctx.allowedRefs.has(wire.ref)) {
        return {
          ok: false,
          diagnostics: [{ code: "invalid_ref", path: "ref", message: `编号 ${wire.ref} 未在本次展示` }],
        };
      }
      return { ok: true, value: wire };
    },
  });

  const capturedRequests: Request[] = [];
  const baseIo: SignatureIO = {
    now: Date.parse("2026-12-30T08:00:00Z"),
    owner: "张三",
    role: "产品负责人",
    rules: "只回复已核实内容",
    infer: async (req) => {
      capturedRequests.push(req);
      return JSON.stringify({ ref: "O1", summary: "ok" });
    },
  };

  // 1. Hash invariant + [Sig:id#digest8] prefix + schema-change cache invalidation + conditional policy pruning
  const c1 = compileSignatureRequest(
    baseIo,
    makeDemoSignature(schemaV1, true),
    { hasDirectory: false, allowedRefs: new Set(["O1"]) },
    { items: ["O1"] }
  );
  assert.equal(c1.request.hash, hash(c1.request.stage, c1.request.system, c1.request.input));
  assert.ok(c1.request.system.startsWith(`[Sig:DemoBatch#${c1.outputContract.schemaDigest.slice(0, 8)}]\n`));
  assert.deepEqual(c1.activePolicyIds, ["core"]);
  assert.equal(c1.request.system.includes("目录分页条款"), false);
  assert.ok(c1.request.outputContract);

  const c2 = compileSignatureRequest(
    baseIo,
    makeDemoSignature(schemaV2, true),
    { hasDirectory: true, allowedRefs: new Set(["O1"]) },
    { items: ["O1"] }
  );
  assert.notEqual(c1.outputContract.schemaDigest, c2.outputContract.schemaDigest);
  assert.notEqual(c1.request.hash, c2.request.hash);
  assert.deepEqual(c2.activePolicyIds, ["core", "dir"]);

  // 2. public_extractor strips owner/role/rules from input envelope
  const publicSig: LoomSignature<Record<string, never>, { pages: number[] }> = {
    id: "PublicPageSelect",
    stage: "S2",
    kernel: "public_extractor",
    complexReasoning: false,
    wireSchema: z.strictObject({ pages: z.array(z.number().int()) }),
  };
  const pubCompiled = compileSignatureRequest(baseIo, publicSig, {}, { items: ["a"] });
  const pubInput = JSON.parse(pubCompiled.request.input) as Record<string, unknown>;
  assert.equal("owner" in pubInput, false);
  assert.equal("role" in pubInput, false);
  assert.equal("rules" in pubInput, false);

  // 3. Budget-guarded 1-shot self-healing succeeds on attempt 2
  let budgetA = 2;
  const repairCalls: Request[] = [];
  const ioRepair: SignatureIO = {
    ...baseIo,
    remainingCalls: () => budgetA,
    infer: async (req) => {
      budgetA -= 1;
      repairCalls.push(req);
      if (repairCalls.length === 1) {
        return JSON.stringify({ rationale: "wrong ref", ref: "O99", summary: "bad" });
      }
      return JSON.stringify({ rationale: "fixed ref", ref: "O1", summary: "fixed" });
    },
  };
  const repairedRes = await runSignature(
    ioRepair,
    makeDemoSignature(schemaV1, true),
    { hasDirectory: false, allowedRefs: new Set(["O1"]) },
    { items: ["O1"] },
    { reserve: 0 }
  );
  assert.equal(repairedRes.repaired, true);
  assert.equal(repairedRes.attempts, 2);
  assert.deepEqual(repairedRes.value, { ref: "O1", summary: "fixed" });
  assert.equal(repairedRes.rationale, "fixed ref");
  assert.equal(repairCalls.length, 2);
  assert.ok(repairCalls[1]!.system.includes("invalid_ref"));
  assert.equal(
    repairCalls[1]!.hash,
    hash(repairCalls[1]!.stage, repairCalls[1]!.system, repairCalls[1]!.input)
  );

  // 4. Strictly 0 retries when retryable: false (security gate)
  let gateCalls = 0;
  const gateSig: LoomSignature<Record<string, never>, { approved: boolean }, boolean> = {
    id: "VerifySettingMutation",
    stage: "S2",
    kernel: "strict_auditor",
    complexReasoning: false,
    retryable: false,
    wireSchema: z.strictObject({ approved: z.boolean() }),
    parseAndVerify: (wire) =>
      wire.approved
        ? { ok: true, value: true }
        : { ok: false, diagnostics: [{ code: "rejected", message: "未通过审核" }] },
  };
  await assert.rejects(
    () =>
      runSignature(
        {
          ...baseIo,
          remainingCalls: () => 10,
          infer: async () => {
            gateCalls += 1;
            return JSON.stringify({ approved: false });
          },
        },
        gateSig,
        {},
        { text: "示例而已", proposed: { op: "undo" } }
      ),
    SignatureExecutionError
  );
  assert.equal(gateCalls, 1, "retryable: false must strictly execute 0 retries");

  // 5. Strictly 0 retries when budget exhausted (remainingCalls <= reserve)
  for (const [startBudget, reserve] of [
    [1, 0],
    [2, 1],
  ] as const) {
    let calls = 0;
    let remaining = startBudget;
    await assert.rejects(
      () =>
        runSignature(
          {
            ...baseIo,
            remainingCalls: () => remaining,
            infer: async () => {
              remaining -= 1;
              calls += 1;
              return JSON.stringify({ ref: "O99", summary: "bad" });
            },
          },
          makeDemoSignature(schemaV1, true),
          { hasDirectory: false, allowedRefs: new Set(["O1"]) },
          { items: ["O1"] },
          { reserve }
        ),
      SignatureExecutionError
    );
    assert.equal(calls, 1, `startBudget=${startBudget}, reserve=${reserve} must trigger 0 retries`);
  }
});

test("JsonSchemaTargets is never exported from packages/shared/src/Types.ts (0-byte UI bundle guard)", () => {
  const typesSrc = readFileSync(join(process.cwd(), "packages", "shared", "src", "Types.ts"), "utf8");
  assert.equal(typesSrc.includes("JsonSchemaTargets"), false);
  assert.equal(typesSrc.includes("LoomTools"), false);
});
