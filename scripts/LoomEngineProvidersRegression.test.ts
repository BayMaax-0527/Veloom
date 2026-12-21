import assert from "node:assert/strict";
import test from "node:test";
import * as routing from "../apps/desktop/src/CoreProvider.js";
import { coreEngineCompletion } from "../apps/desktop/src/CoreModel.js";
import { hash, type ModelResponse, type Request } from "../packages/context-loom/src/core/Contracts.js";
import type { ApiProviderProfile } from "../packages/shared/src/CoreTypes.js";

const primary: ApiProviderProfile = {
  id: "deep",
  name: "推理",
  enabled: true,
  protocol: "openai-compatible",
  baseUrl: "https://deep.example.invalid/v1",
  defaultModel: "",
  models: ["general"],
  apiKey: "primary-placeholder",
};
const secondary = {
  ...primary,
  id: "quick",
  name: "初筛",
  apiKey: "secondary-placeholder",
  headers: { "X-Client": "fixture" },
  baseUrl: "https://quick.example.invalid/v2",
};
const profiles = [primary, secondary];
const defaults = { defaultProviderId: "api:deep", defaultModelId: null, defaultThoughtLevel: "high" };
const split = {
  ...defaults,
  loomBackgroundThoughtLevel: "medium",
  loomLightProviderId: "api:quick",
  loomLightModelId: "custom",
  loomLightThoughtLevel: "low",
};
function request(stage: Request["stage"]): Request {
  return { stage, system: "system", input: "fixture", hash: hash(stage, "system", "fixture") };
}
const signal = () => new AbortController().signal;

test("C a single model keeps the old grant and explicit or inherited effort on every stage", () => {
  const prior = hash("api:deep", "general", "high", true, primary.baseUrl, primary.protocol);
  for (const prefs of [
    defaults,
    { ...defaults, loomBackgroundProviderId: "api:deep", loomBackgroundModelId: "general" },
  ]) {
    const plan = routing.coreProvider(prefs, profiles);
    assert.equal(plan.engine, prior);
    assert.equal(plan.light, undefined);
    assert.equal(plan.unavailable, undefined);
    for (const s of ["S1", "S2", "S3", "S4"] as const) {
      const r = routing.coreRoute(plan, s);
      assert.equal(r.engine, prior);
      assert.equal(r.thoughtLevel, "high");
    }
  }
  const only = routing.coreProvider({ ...defaults, loomBackgroundThoughtLevel: "low" }, profiles);
  assert.notEqual(only.engine, prior);
  assert.equal(only.thoughtLevel, "low");
});

test("C split routing binds the chosen instance, model and effort, with no cross-provider credentials", async () => {
  const plan = routing.coreProvider(split, profiles);
  assert.equal(plan.unavailable, undefined);
  assert.equal(plan.light?.provider, "api:quick");
  assert.equal(plan.light?.model, "custom");
  assert.notEqual(plan.engine, routing.coreProvider(defaults, profiles).engine);
  const requests: unknown[][] = [],
    events: ModelResponse[] = [];
  for (const stage of ["S1", "S2", "S3", "S4"] as const) {
    const route = routing.coreRoute(plan, stage);
    const result = await coreEngineCompletion(
      route,
      request(stage),
      signal(),
      async (target, init) => {
        const body = JSON.parse(String(init?.body));
        const headers = new Headers(init?.headers);
        requests.push([
          target,
          headers.get("authorization"),
          headers.get("x-client"),
          body.model,
          body.reasoning_effort,
        ]);
        assert.ok(!body.tools && !body.functions && !body.stream);
        assert.equal(init?.redirect, "error");
        return Response.json({
          model: body.model,
          choices: [{ finish_reason: "stop", message: { content: "{}" } }],
          usage: { prompt_tokens: 14, completion_tokens: 8 },
        });
      },
      (result) => events.push(result)
    );
    assert.equal(result.reported, stage === "S1" ? "custom" : "general");
  }
  const heavy = [
    primary.baseUrl + "/chat/completions",
    "Bearer " + primary.apiKey,
    null,
    "general",
    "medium",
  ];
  assert.deepEqual(requests, [
    [secondary.baseUrl + "/chat/completions", "Bearer " + secondary.apiKey, "fixture", "custom", "low"],
    heavy,
    heavy,
    heavy,
  ]);
  assert.deepEqual(
    events.map((e) => e.tokens),
    [22, 22, 22, 22]
  );
});

test("C changing either credential interrupts the run without writing secret fingerprints into the engine", () => {
  const a = routing.coreProvider(split, profiles);
  for (const pair of [
    [{ ...primary, apiKey: "new" }, secondary],
    [primary, { ...secondary, headers: { "X-Client": "new" } }],
    [primary, { ...secondary, credentialsUnavailable: true }],
  ]) {
    const b = routing.coreProvider(split, pair);
    assert.equal(a.engine, b.engine);
    assert.equal(routing.sameCorePlanCredentials(a, b), false);
  }
  const c = routing.coreProvider(split, [...profiles, { ...secondary, id: "other", apiKey: "new" }]);
  assert.equal(a.engine, c.engine);
  assert.equal(routing.sameCorePlanCredentials(a, c), true);
  for (const next of [
    routing.coreProvider(split, [primary, { ...secondary, baseUrl: "https://moved.example.invalid" }]),
    routing.coreProvider({ ...split, loomLightModelId: "changed" }, profiles),
    routing.coreProvider({ ...split, loomLightThoughtLevel: "max" }, profiles),
    routing.coreProvider({ ...split, loomLightProviderId: null }, profiles),
  ])
    assert.notEqual(a.engine, next.engine);
});

test("C a revoked or unsupported route blocks the plan without promoting another model", () => {
  for (const pair of [
    [primary],
    [secondary],
    [primary, { ...secondary, enabled: false }],
    [primary, { ...secondary, credentialsUnavailable: true }],
    [primary, { ...secondary, protocol: "unsupported" as unknown as ApiProviderProfile["protocol"] }],
    [primary, { ...secondary, baseUrl: "" }],
  ]) {
    const plan = routing.coreProvider(split, pair);
    assert.ok(plan.unavailable);
    assert.throws(() => routing.coreRoute(plan, "S1"));
    assert.throws(() => routing.coreRoute(plan, "S4"));
  }
  // Gemini direct API protocol is first-class supported alongside OpenAI-compatible; Anthropic is blocked by policy
  const geminiPlan = routing.coreProvider(split, [primary, { ...secondary, protocol: "gemini" }]);
  assert.equal(geminiPlan.unavailable, undefined);
  assert.equal(routing.coreRoute(geminiPlan, "S1").profile?.protocol, "gemini");
  const blockedAnthropicPlan = routing.coreProvider(split, [
    primary,
    { ...secondary, protocol: "anthropic" as unknown as ApiProviderProfile["protocol"] },
  ]);
  assert.ok(blockedAnthropicPlan.unavailable);
  const local = routing.coreProvider(defaults, [
    { ...primary, apiKey: "", baseUrl: "http://localhost:8021" },
  ]);
  assert.equal(local.unavailable, undefined);
  const unbound = routing.coreProvider({ ...defaults, defaultProviderId: null }, profiles);
  assert.throws(() => routing.coreRoute(unbound, "S1"));
});

test("C replies from a substituted model are rejected once, with measured usage and no alternate call", async () => {
  const route = routing.coreRoute(routing.coreProvider(split, profiles), "S1");
  const events: ModelResponse[] = [];
  let calls = 0;
  const result = await coreEngineCompletion(
    route,
    request("S1"),
    signal(),
    async () => {
      calls++;
      return Response.json({
        model: "general",
        choices: [{ finish_reason: "stop", message: { content: "secret" } }],
        usage: { total_tokens: 32 },
      });
    },
    (result) => events.push(result)
  );
  assert.equal(calls, 1);
  assert.deepEqual(events, [result]);
  assert.equal(result.reported, "general");
  assert.equal(result.tokens, 32);
  assert.equal(result.text, "");
  assert.ok(result.rejected);
  await assert.rejects(
    coreEngineCompletion({ ...route, profile: primary }, request("S1"), signal(), async () =>
      assert.fail("mismatched instance must not receive the request")
    ),
    /实例|引擎/
  );
});

test("C unready CLI settings stay selected without switching to API, while ready ACP CLIs run via isolated runner", async () => {
  for (const provider of ["codex", "antigravity"]) {
    for (const prefs of [
      { ...defaults, defaultProviderId: provider, defaultModelId: "custom" },
      { ...split, loomLightProviderId: provider },
    ]) {
      const plan = routing.coreProvider(Object.freeze(prefs), profiles);
      const selected = plan.light ?? { ...plan, provider: plan.provider! };
      assert.equal(selected.provider, provider);
      assert.equal(selected.model, "custom");
      assert.match(plan.unavailable ?? "", /未安装|未就绪/);
      assert.equal(selected.profile, undefined);
      assert.throws(() => routing.coreRoute(plan, "S1"));
      assert.throws(() => routing.coreRoute(plan, "S2"));
      await assert.rejects(
        coreEngineCompletion(
          selected,
          request("S1"),
          signal(),
          async () => assert.fail("an unready CLI must not be switched to an API"),
          () => assert.fail("no usage")
        ),
        /未安装|未就绪/
      );
    }
    const readyAcp = [
      {
        id: provider,
        label: provider,
        vendor: "CLI",
        protocol: "acp-native" as const,
        cliInstalled: true,
        cliPath: "/usr/local/bin/" + provider,
        cliVersion: "1.0.0",
        adapterAvailable: true,
        launchCommand: "/usr/local/bin/" + provider,
        launchArgs: ["--acp"],
        ready: true,
      },
    ];
    const readyPlan = routing.coreProvider(
      { ...defaults, defaultProviderId: provider, defaultModelId: "custom" },
      profiles,
      readyAcp
    );
    assert.equal(readyPlan.unavailable, undefined);
    const acpRoute = routing.coreRoute(readyPlan, "S1");
    assert.equal(acpRoute.kind, "acp");
    const res = await coreEngineCompletion(
      acpRoute,
      request("S1"),
      signal(),
      async () => assert.fail("ACP route must not call direct API fetch"),
      undefined,
      undefined,
      undefined,
      async (r) => ({ text: '{"ok":true}', reported: r.model, tokens: 12 })
    );
    assert.equal(res.text, '{"ok":true}');
    assert.equal(res.reported, "custom");
  }
});

test("C reject ambiguous instances, insecure or malformed endpoints and bad headers before either stage runs", () => {
  for (const pair of [
    [primary, { ...primary, baseUrl: "https://other.example.invalid" }, secondary],
    [primary, { ...secondary, baseUrl: "http://private.example.invalid" }],
    [{ ...primary, baseUrl: "https://secret:never-use@deep.example.invalid" }, secondary],
    [primary, { ...secondary, baseUrl: "invalid" }],
    [primary, { ...secondary, headers: { "X-Client": "never-use\ninjected" } }],
  ]) {
    const plan = routing.coreProvider(split, pair);
    assert.ok(plan.unavailable);
    assert.doesNotMatch(plan.unavailable, /never-use|secret|injected/);
    assert.throws(() => routing.coreRoute(plan, "S1"));
    assert.throws(() => routing.coreRoute(plan, "S2"));
  }
});

test("C a host snapshot survives an in-place edit and checks withdrawal before transport", async () => {
  const live = { ...secondary, headers: { ...secondary.headers } };
  const chosen = routing.coreProvider(split, [primary, live]);
  live.headers["X-Client"] = "rotated";
  const updated = routing.coreProvider(split, [primary, live]);
  assert.equal(routing.sameCorePlanCredentials(chosen, updated), false);
  assert.equal(chosen.light?.profile?.headers?.["X-Client"], "fixture");
  const route = routing.coreRoute(chosen, "S1");
  const controller = new AbortController();
  const send = async () => assert.fail("a revoked grant must not reach the model");
  await assert.rejects(
    coreEngineCompletion(route, request("S1"), signal(), send, undefined, async () => {
      throw new Error("withdrawn");
    }),
    /withdrawn/
  );
  await assert.rejects(
    coreEngineCompletion(route, request("S1"), controller.signal, send, undefined, async () =>
      controller.abort()
    ),
    /abort/i
  );
});
