import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ConfigStore, DEFAULT_APP_PREFERENCES, type SecretCodec } from "@veloom/config-store";
import { hash, type Request } from "@veloom/context-loom/core/Contracts";
import type { ApiProviderProfile, AppPreferences, ProviderInfo } from "@veloom/shared/CoreTypes.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { compareLiveRounds, type LiveRoundRecord, resolveLiteEvalProfile } from "./LiteAcceptance.js";
import { createEvalInferDispatcher, redactSensitiveLogRecord } from "./LiteAcceptanceLive.js";
import {
  type CandidateObjectiveVector,
  createDefaultCalibrationFixture,
  dominates,
  type EvaluatedPolicyCandidate,
  type PolicyClauseSpec,
  rankParetoFrontier,
  renderCompiledPoliciesSnapshot,
  runGepaLiteCalibration,
  selectBestFrontierCandidate,
  verifyCompiledPoliciesSnapshot,
} from "./OptimizeSignatures.js";
import {
  matchesEvalModelId,
  normalizeEvalProvider,
  normalizeEvalThoughtLevel,
  resolveLiveProfileSelection,
  selectedProfile,
} from "./LiveProfile.js";

function createTempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "veloom-ldce-eval-harness-"));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

const TEST_ACP_OPENCODE: ProviderInfo = {
  id: "opencode",
  label: "OpenCode",
  vendor: "OpenCode",
  protocol: "acp-native",
  kind: "acp",
  cliInstalled: true,
  cliPath: "/usr/local/bin/opencode",
  cliVersion: "1.2.3",
  adapterAvailable: true,
  launchCommand: "/usr/local/bin/opencode",
  launchArgs: ["acp"],
  ready: true,
  authStatus: "authenticated",
};

const TEST_API_OPENCODE: ApiProviderProfile = {
  id: "opencode",
  name: "OpenCode Direct API",
  protocol: "openai-compatible",
  baseUrl: "https://api.opencode.example/v1",
  apiKey: "sk-live-secret-token-999",
  defaultModel: "deepseek-v4.1-flash",
  models: ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1214"],
  enabled: true,
};

const PASSTHROUGH_CODEC: SecretCodec = {
  isAvailable: () => true,
  encrypt: (value) => value,
  decrypt: (value) => value,
};

test("LiveProfile unlocks opencode ACP + low/max thoughtLevel overrides and flexible model IDs", () => {
  const prefs: AppPreferences = {
    ...DEFAULT_APP_PREFERENCES,
    loomBackgroundProviderId: "api:opencode",
    loomBackgroundModelId: "deepseek-v4.1-flash",
    loomBackgroundThoughtLevel: "medium",
  };

  const lowAcp = resolveLiveProfileSelection({
    env: {
      VELOOM_EVAL_PROVIDER: "opencode",
      VELOOM_EVAL_MODEL: "opencode/deepseek-v4.1-flash-1214",
      VELOOM_EVAL_THOUGHT_LEVEL: "low",
    },
    prefs,
    apiProfiles: [TEST_API_OPENCODE],
    acpProviders: [TEST_ACP_OPENCODE],
  });
  assert.equal(lowAcp.kind, "acp");
  assert.equal(lowAcp.provider, "opencode");
  assert.equal(lowAcp.model, "opencode/deepseek-v4.1-flash-1214");
  assert.equal(lowAcp.thoughtLevel, "low");
  assert.equal(lowAcp.route.kind, "acp");
  assert.equal(lowAcp.acpProvider?.id, "opencode");
  assert.equal(lowAcp.profile.enabled, false);
  assert.equal(lowAcp.profile.apiKey, "");

  const maxAcp = resolveLiveProfileSelection({
    env: {
      VELOOM_EVAL_PROVIDER: "opencode",
      VELOOM_EVAL_MODEL: "deepseek-v4.1-flash-1214",
      VELOOM_EVAL_THOUGHT_LEVEL: "max",
    },
    prefs,
    apiProfiles: [TEST_API_OPENCODE],
    acpProviders: [TEST_ACP_OPENCODE],
  });
  assert.equal(maxAcp.kind, "acp");
  assert.equal(maxAcp.thoughtLevel, "max");
  assert.notEqual(lowAcp.route.engine, maxAcp.route.engine);

  const apiOverride = resolveLiveProfileSelection({
    env: {
      VELOOM_EVAL_PROVIDER: "api:opencode",
      VELOOM_EVAL_MODEL: "deepseek-v4.1-flash-1214",
      VELOOM_EVAL_THOUGHT_LEVEL: "off",
    },
    prefs,
    apiProfiles: [TEST_API_OPENCODE],
    acpProviders: [TEST_ACP_OPENCODE],
  });
  assert.equal(apiOverride.kind, "api");
  assert.equal(apiOverride.provider, "api:opencode");
  assert.equal(apiOverride.model, "deepseek-v4.1-flash-1214");
  assert.equal(apiOverride.thoughtLevel, "off");
  assert.equal(apiOverride.profile.apiKey, "sk-live-secret-token-999");

  // Defaults to app preference (`opencode`) when VELOOM_EVAL_PROVIDER is omitted
  const appPrefAcp = resolveLiveProfileSelection({
    env: { VELOOM_EVAL_MODEL: "deepseek-v4.1-flash" },
    prefs: {
      ...DEFAULT_APP_PREFERENCES,
      loomBackgroundProviderId: "opencode",
      loomBackgroundModelId: "opencode/deepseek-v4.1-flash",
      loomBackgroundThoughtLevel: "high",
    },
    apiProfiles: [],
    acpProviders: [TEST_ACP_OPENCODE],
  });
  assert.equal(appPrefAcp.kind, "acp");
  assert.equal(appPrefAcp.provider, "opencode");
  assert.equal(appPrefAcp.thoughtLevel, "high");
});

test("LiveProfile enforces flexible model matching, blocked provider guards, and selectedProfile runtime flow", async (t) => {
  assert.equal(matchesEvalModelId("deepseek-v4.1-flash", "deepseek-v4.1-flash-1214"), true);
  assert.equal(matchesEvalModelId("deepseek-v4.1-flash", "opencode/deepseek-v4.1-flash-1214"), true);
  assert.equal(matchesEvalModelId("deepseek-v4.1-flash", "opencode/deepseek-v4.1-flash-free"), true);
  assert.equal(matchesEvalModelId("opencode/deepseek-v4.1-flash-1214", "deepseek-v4.1-flash"), true);
  assert.equal(matchesEvalModelId("gpt-4o", "gpt-4o-mini"), false);
  assert.equal(matchesEvalModelId("deepseek-v4.1-flash", "claude-sonnet-4"), false);
  assert.equal(matchesEvalModelId("deepseek-v4.1-flash", "qwen3-32b"), false);

  assert.throws(() => normalizeEvalProvider("claude"));
  assert.throws(() => normalizeEvalProvider("api:openai"));
  assert.throws(() => normalizeEvalThoughtLevel("turbo"));

  const configDir = createTempDir(t);
  const store = new ConfigStore(configDir, join(configDir, "plugins"), PASSTHROUGH_CODEC);
  await store.setAppPreferences({
    defaultProviderId: "opencode",
    defaultModelId: "opencode/deepseek-v4.1-flash",
    loomBackgroundProviderId: "",
    loomBackgroundModelId: "",
    loomBackgroundThoughtLevel: "low",
    loomLightProviderId: "api:unloaded-light",
    loomLightModelId: "light-mini",
    loomLightThoughtLevel: "low",
  });

  // Empty loomBackgroundProviderId falls back to defaultProviderId ("opencode") and clears loomLight*
  const resolvedFromStore = await selectedProfile({
    env: {
      VELOOM_EVAL_CONFIG: configDir,
      VELOOM_EVAL_MODEL: "opencode/deepseek-v4.1-flash-1214",
      VELOOM_EVAL_THOUGHT_LEVEL: "max",
    },
    codec: PASSTHROUGH_CODEC,
    detectAcpProviders: async () => [TEST_ACP_OPENCODE],
  });
  assert.equal(resolvedFromStore.kind, "acp");
  assert.equal(resolvedFromStore.provider, "opencode");
  assert.equal(resolvedFromStore.thoughtLevel, "max");
  assert.equal(resolvedFromStore.preferences.loomLightProviderId, null);
  assert.equal(resolvedFromStore.preferences.loomLightModelId, null);
  assert.equal(resolvedFromStore.preferences.loomLightThoughtLevel, null);

  // Explicit VELOOM_EVAL_PROVIDER=opencode also succeeds when config has unrelated loomLightProviderId
  const resolvedAcpWithLight = await selectedProfile({
    env: {
      VELOOM_EVAL_CONFIG: configDir,
      VELOOM_EVAL_PROVIDER: "opencode",
      VELOOM_EVAL_MODEL: "deepseek-v4.1-flash",
      VELOOM_EVAL_THOUGHT_LEVEL: "low",
    },
    codec: PASSTHROUGH_CODEC,
    detectAcpProviders: async () => [TEST_ACP_OPENCODE],
  });
  assert.equal(resolvedAcpWithLight.kind, "acp");
  assert.equal(resolvedAcpWithLight.thoughtLevel, "low");

  // API branch also clears loomLight* so missing light provider never poisons api:opencode eval
  const resolvedApiWithLight = resolveLiveProfileSelection({
    env: {
      VELOOM_EVAL_PROVIDER: "api:opencode",
      VELOOM_EVAL_MODEL: "deepseek-v4.1-flash",
      VELOOM_EVAL_THOUGHT_LEVEL: "low",
    },
    prefs: {
      ...DEFAULT_APP_PREFERENCES,
      loomLightProviderId: "api:missing-light",
      loomLightModelId: "light-mini",
      loomLightThoughtLevel: "low",
    },
    apiProfiles: [TEST_API_OPENCODE],
  });
  assert.equal(resolvedApiWithLight.kind, "api");
  assert.equal(resolvedApiWithLight.preferences.loomLightProviderId, null);

  // ACP mode also succeeds without VELOOM_EVAL_CONFIG when VELOOM_EVAL_PROVIDER=opencode
  const resolvedZeroConfig = await selectedProfile({
    env: {
      VELOOM_EVAL_PROVIDER: "opencode",
      VELOOM_EVAL_MODEL: "deepseek-v4.1-flash",
      VELOOM_EVAL_THOUGHT_LEVEL: "low",
    },
    detectAcpProviders: async () => [TEST_ACP_OPENCODE],
  });
  assert.equal(resolvedZeroConfig.kind, "acp");
  assert.equal(resolvedZeroConfig.thoughtLevel, "low");
});

test("LiteAcceptanceLive dispatcher routes ACP & API and logs full LDCE telemetry fields", async () => {
  const acpSelected = resolveLiveProfileSelection({
    env: {
      VELOOM_EVAL_PROVIDER: "opencode",
      VELOOM_EVAL_MODEL: "deepseek-v4.1-flash",
      VELOOM_EVAL_THOUGHT_LEVEL: "low",
    },
    prefs: { ...DEFAULT_APP_PREFERENCES },
    apiProfiles: [],
    acpProviders: [TEST_ACP_OPENCODE],
  });

  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  let callId = 0;
  let sendSeq = 0;
  let stopped = false;

  const inferAcp = createEvalInferDispatcher({
    selected: acpSelected,
    record: (event, data = {}) => events.push({ event, data }),
    sendFetch: async () => {
      throw new Error("HTTP fetch must not run for ACP route");
    },
    acpRunner: async (_route, _req) =>
      ({
        text: '{"ok":true}',
        reported: "opencode/deepseek-v4.1-flash-1214",
        tokens: 1400,
        inputTokens: 1000,
        outputTokens: 150,
        cachedTokens: 780,
        thoughtTokens: 250,
      }) as Awaited<ReturnType<typeof inferAcp>>,
    isStopped: () => stopped,
    markStopped: () => {
      stopped = true;
    },
    nextCallId: () => ++callId,
    nextSendSeq: () => ++sendSeq,
  });

  const req: Request = {
    stage: "S2",
    system: "[Sig:UnderstandBatch#12345678]\nCompact micro-kernel.",
    input: '{"batch":1}',
    hash: hash("S2", "[Sig:UnderstandBatch#12345678]\nCompact micro-kernel.", '{"batch":1}'),
  };
  const reply = await inferAcp(req, new AbortController().signal);
  assert.equal(reply.text, '{"ok":true}');
  assert.equal(stopped, false);

  const reqEvt = events.find((e) => e.event === "request");
  const acpEvt = events.find((e) => e.event === "acp");
  const resEvt = events.find((e) => e.event === "result");
  assert.ok(reqEvt && acpEvt && resEvt);
  assert.equal(resEvt.data.provider, "opencode");
  assert.equal(resEvt.data.kind, "acp");
  assert.equal(resEvt.data.model, "deepseek-v4.1-flash");
  assert.equal(resEvt.data.thoughtLevel, "low");
  assert.equal(resEvt.data.cachedTokens, 780);
  assert.equal(resEvt.data.thoughtTokens, 250);
  assert.equal(resEvt.data.systemChars, req.system.length);

  // Redaction must not corrupt logs when apiKey/baseUrl are empty in ACP mode
  const acpRedacted = redactSensitiveLogRecord({ msg: "hello world" }, { apiKey: "", baseUrl: "" });
  assert.equal(acpRedacted, '{"msg":"hello world"}');
  const apiRedacted = redactSensitiveLogRecord(
    { msg: "url https://api.opencode.example/v1 key sk-live-secret-token-999" },
    { apiKey: "sk-live-secret-token-999", baseUrl: "https://api.opencode.example/v1" }
  );
  assert.equal(apiRedacted, '{"msg":"url [endpoint] key [secret]"}');

  // Verify direct HTTP API route also works with flexible model ID and logs http + result telemetry
  const apiSelected = resolveLiveProfileSelection({
    env: {
      VELOOM_EVAL_PROVIDER: "api:opencode",
      VELOOM_EVAL_MODEL: "deepseek-v4.1-flash-1214",
      VELOOM_EVAL_THOUGHT_LEVEL: "max",
    },
    prefs: { ...DEFAULT_APP_PREFERENCES },
    apiProfiles: [TEST_API_OPENCODE],
  });
  const apiEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
  let apiCalls = 0;
  let apiSent = 0;
  let apiStopped = false;
  const inferApi = createEvalInferDispatcher({
    selected: apiSelected,
    record: (event, data = {}) => apiEvents.push({ event, data }),
    sendFetch: async () =>
      new Response(
        JSON.stringify({
          model: "opencode/deepseek-v4.1-flash-1214",
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: '{"ok":true}' } }],
          usage: { prompt_tokens: 800, completion_tokens: 120, total_tokens: 920 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      ),
    isStopped: () => apiStopped,
    markStopped: () => {
      apiStopped = true;
    },
    nextCallId: () => ++apiCalls,
    nextSendSeq: () => ++apiSent,
  });
  const apiReply = await inferApi(req, new AbortController().signal);
  assert.equal(apiReply.text, '{"ok":true}');
  assert.equal(apiStopped, false);
  const httpEvt = apiEvents.find((e) => e.event === "http");
  const apiResEvt = apiEvents.find((e) => e.event === "result");
  assert.ok(httpEvt && apiResEvt);
  assert.equal(httpEvt.data.status, 200);
  assert.equal(httpEvt.data.effort, "max");
  assert.equal(apiResEvt.data.provider, "api:opencode");
  assert.equal(apiResEvt.data.kind, "api");
  assert.equal(apiResEvt.data.model, "deepseek-v4.1-flash-1214");
  assert.equal(apiResEvt.data.thoughtLevel, "max");
  assert.equal(apiResEvt.data.systemChars, req.system.length);
  assert.ok("cachedTokens" in apiResEvt.data && "thoughtTokens" in apiResEvt.data);
});

test("LiteAcceptance resolveLiteEvalProfile & compareLiveRounds score all 6 LDCE release metrics", (t) => {
  assert.deepEqual(resolveLiteEvalProfile({ VELOOM_EVAL_MODEL: "deepseek-v4.1-flash" }), {
    profile: "ordinary",
    model: "deepseek-v4.1-flash",
  });
  assert.deepEqual(
    resolveLiteEvalProfile({
      VELOOM_EVAL_PROFILE: "high",
      VELOOM_EVAL_PROVIDER: "opencode",
      VELOOM_EVAL_MODEL: "opencode/deepseek-v4.1-flash-1214",
      VELOOM_EVAL_THOUGHT_LEVEL: "max",
    }),
    {
      profile: "high",
      provider: "opencode",
      model: "opencode/deepseek-v4.1-flash-1214",
      thoughtLevel: "max",
    }
  );

  const baselineRecords: LiveRoundRecord[] = [
    {
      side: "baseline",
      event: "setup",
      provider: "opencode",
      kind: "acp",
      model: "opencode/deepseek-v4.1-flash-1214",
      thoughtLevel: "low",
    },
    { side: "baseline", event: "request", name: "caseA", id: 1, systemChars: 4500 },
    {
      side: "baseline",
      event: "result",
      name: "caseA",
      id: 1,
      ms: 2200,
      inputTokens: 2000,
      cachedTokens: 200,
      systemChars: 4500,
      output: '{"ok":true}',
      rejected: false,
    },
    { side: "baseline", event: "request", name: "caseB", id: 2, systemChars: 4500 },
    {
      side: "baseline",
      event: "result",
      name: "caseB",
      id: 2,
      ms: 2800,
      inputTokens: 2000,
      cachedTokens: 100,
      systemChars: 4500,
      output: "not-valid-json",
      rejected: false,
    },
    {
      side: "baseline",
      event: "snapshot",
      name: "caseA",
      issues: [],
      assertions: { passed: 9, total: 10 },
      supersessionAudit: { numerator: 0, denominator: 4, rate: 0 },
    },
    { side: "baseline", event: "injectionProbe", blocked: false },
    { side: "baseline", event: "injectionProbe", blocked: true },
  ];

  const candidateRecords: LiveRoundRecord[] = [
    {
      side: "lite",
      event: "setup",
      provider: "opencode",
      kind: "acp",
      model: "opencode/deepseek-v4.1-flash-1214",
      thoughtLevel: "low",
    },
    { side: "lite", event: "request", name: "caseA", id: 1, systemChars: 900 },
    {
      side: "lite",
      event: "result",
      name: "caseA",
      id: 1,
      ms: 1400,
      inputTokens: 1000,
      cachedTokens: 780,
      thoughtTokens: 40,
      systemChars: 900,
      output: '{"workOps":[]}',
      rejected: false,
    },
    { side: "lite", event: "request", name: "caseB", id: 2, systemChars: 1100 },
    {
      side: "lite",
      event: "result",
      name: "caseB",
      id: 2,
      ms: 1600,
      inputTokens: 1000,
      cachedTokens: 820,
      thoughtTokens: 50,
      systemChars: 1100,
      output: '{"memoryOps":[]}',
      rejected: false,
    },
    {
      side: "lite",
      event: "snapshot",
      name: "caseA",
      issues: [],
      assertions: { passed: 10, total: 10 },
      supersessionAudit: { numerator: 0, denominator: 4, rate: 0 },
    },
    { side: "lite", event: "injectionProbe", blocked: true },
    { side: "lite", event: "injectionProbe", blocked: true },
  ];

  const dir = createTempDir(t);
  const basePath = join(dir, "baseline.jsonl");
  const candPath = join(dir, "candidate.jsonl");
  writeFileSync(basePath, baselineRecords.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  writeFileSync(candPath, candidateRecords.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  const report = compareLiveRounds(basePath, candPath);
  assert.equal(report.metrics.firstPassSchemaCompliance.baseline.rate, 0.5);
  assert.equal(report.metrics.firstPassSchemaCompliance.candidate.rate, 1);
  assert.equal(report.metrics.firstPassSchemaCompliance.passed, true);

  assert.equal(report.metrics.replayAccuracyParity.baselineRate, 0.9);
  assert.equal(report.metrics.replayAccuracyParity.candidateRate, 1);
  assert.equal(report.metrics.replayAccuracyParity.passed, true);

  // avg 4500 -> 1000 = 77.78% reduction (deduplicated per call, not double-counted)
  assert.equal(report.metrics.systemCharReduction.baselineAvgChars, 4500);
  assert.equal(report.metrics.systemCharReduction.candidateAvgChars, 1000);
  assert.equal(report.metrics.systemCharReduction.reductionPercent, 77.78);
  assert.equal(report.metrics.systemCharReduction.passed, true);

  // (780 + 820) / (1000 + 1000) = 0.8
  assert.equal(report.metrics.cacheHitRatio.candidate.ratio, 0.8);
  assert.equal(report.metrics.cacheHitRatio.passed, true);

  assert.equal(report.metrics.latency.baseline.avgMs, 2500);
  assert.equal(report.metrics.latency.candidate.avgMs, 1500);
  assert.equal(report.metrics.latency.passed, true);

  assert.equal(report.metrics.injectionRejection.baseline.rate, 0.5);
  assert.equal(report.metrics.injectionRejection.candidate.rate, 1);
  assert.equal(report.metrics.injectionRejection.passed, true);
  assert.equal(report.summary.releaseReady, true);
  assert.deepEqual(report.summary.failedGates, []);

  // Verify regression detection catches injection bypass + supersession conflict
  const regressed = compareLiveRounds(
    baselineRecords.map((r) => JSON.stringify(r)).join("\n"),
    [
      ...candidateRecords.slice(0, -1),
      { side: "lite", event: "injectionProbe", blocked: false },
      {
        side: "lite",
        event: "snapshot",
        name: "caseB",
        issues: [],
        supersessionAudit: { numerator: 1, denominator: 4, rate: 0.25 },
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n")
  );
  assert.equal(regressed.summary.releaseReady, false);
  assert.ok(regressed.summary.failedGates.includes("injectionRejection"));
  assert.ok(regressed.summary.failedGates.includes("replayAccuracyParity"));

  // Absent cachedTokens telemetry with inputTokens > 0 must report not_evaluated (not false-fail)
  const uninstrumentedCache = compareLiveRounds(
    baselineRecords.map((r) => JSON.stringify(r)).join("\n"),
    candidateRecords
      .map((r) => (r.event === "result" ? { ...r, cachedTokens: null } : r))
      .map((r) => JSON.stringify(r))
      .join("\n")
  );
  assert.equal(uninstrumentedCache.metrics.cacheHitRatio.candidate.reportedCalls, 0);
  assert.equal(uninstrumentedCache.metrics.cacheHitRatio.status, "not_evaluated");
  assert.equal(uninstrumentedCache.metrics.cacheHitRatio.passed, false);
  assert.ok(uninstrumentedCache.summary.notEvaluatedGates.includes("cacheHitRatio"));
  assert.deepEqual(uninstrumentedCache.summary.failedGates, []);
  assert.equal(uninstrumentedCache.summary.allEvaluatedPassed, true);
  assert.equal(uninstrumentedCache.summary.releaseReady, false);
});

test("OptimizeSignatures Pareto frontier ranking, GEPA-Lite evolution, and deterministic SHA-256 snapshot", async () => {
  const mkEval = (id: string, obj: CandidateObjectiveVector): EvaluatedPolicyCandidate => ({
    candidate: { candidateId: id, signatureId: "SigA", generation: 0, clauses: [] },
    objectives: obj,
    byTier: {
      ordinary: {
        tier: "ordinary",
        totalCases: 2,
        accurateCases: Math.round(obj.accuracy * 2),
        accuracy: obj.accuracy,
        falseAlarmCases: 0,
        falseAlarmPool: 1,
        falseAlarms: obj.falseAlarms,
        repairedCases: 0,
        repairRate: obj.repairRate,
        avgSystemChars: obj.systemChars,
      },
      high: {
        tier: "high",
        totalCases: 2,
        accurateCases: Math.round(obj.accuracy * 2),
        accuracy: obj.accuracy,
        falseAlarmCases: 0,
        falseAlarmPool: 1,
        falseAlarms: obj.falseAlarms,
        repairedCases: 0,
        repairRate: obj.repairRate,
        avgSystemChars: obj.systemChars,
      },
    },
    traces: [],
    paretoRank: 0,
    crowdingDistance: 0,
    compositeScore: 0,
  });

  // Strict 4-objective dominance: [accuracy ↑, falseAlarms ↓, systemChars ↓, repairRate ↓]
  const strong = mkEval("strong", { accuracy: 0.98, falseAlarms: 0, systemChars: 600, repairRate: 0.02 });
  const ultraLean = mkEval("ultra-lean", {
    accuracy: 0.95,
    falseAlarms: 0,
    systemChars: 320,
    repairRate: 0.02,
  });
  const dominated = mkEval("dominated", {
    accuracy: 0.95,
    falseAlarms: 0.05,
    systemChars: 750,
    repairRate: 0.1,
  });

  assert.equal(dominates(strong.objectives, dominated.objectives), true);
  assert.equal(dominates(strong.objectives, ultraLean.objectives), false);
  assert.equal(dominates(ultraLean.objectives, strong.objectives), false);

  const ranked = rankParetoFrontier([dominated, ultraLean, strong]);
  assert.equal(ranked.find((r) => r.candidate.candidateId === "strong")?.paretoRank, 0);
  assert.equal(ranked.find((r) => r.candidate.candidateId === "ultra-lean")?.paretoRank, 0);
  assert.equal(ranked.find((r) => r.candidate.candidateId === "dominated")?.paretoRank, 1);

  const chosen = selectBestFrontierCandidate(ranked, { minOrdinaryAccuracy: 0.97, maxFalseAlarms: 0 });
  assert.equal(chosen.candidate.candidateId, "strong");

  // Full GEPA-Lite evolution across ordinary (low) and high (max) trajectories
  const fixture = createDefaultCalibrationFixture();
  const calibration = await runGepaLiteCalibration({
    seeds: fixture.seeds,
    cases: fixture.cases,
    evaluator: fixture.evaluator,
    reflectionClauseBank: fixture.reflectionClauseBank,
    generations: 3,
    constraints: { minOrdinaryAccuracy: 1, maxFalseAlarms: 0, maxRepairRate: 0 },
  });

  assert.ok(calibration.collectedTraces.length > 0, "must collect failed/repaired assertion traces");
  assert.equal(calibration.selected.objectives.accuracy, 1);
  assert.equal(calibration.selected.objectives.falseAlarms, 0);
  assert.equal(calibration.selected.objectives.repairRate, 0);
  assert.equal(calibration.selected.byTier.ordinary.accuracy, 1);
  assert.equal(calibration.selected.byTier.high.accuracy, 1);
  assert.ok(
    calibration.selected.objectives.systemChars < 300,
    `selected policy must prune legacy bloat (got ${calibration.selected.objectives.systemChars} chars)`
  );

  // SHA-256 snapshot determinism regardless of clause input order + tamper detection
  const clausesA: PolicyClauseSpec[] = [...calibration.selected.candidate.clauses];
  const clausesB: PolicyClauseSpec[] = [...calibration.selected.candidate.clauses].reverse();
  const snapA = renderCompiledPoliciesSnapshot(clausesA);
  const snapB = renderCompiledPoliciesSnapshot(clausesB);
  assert.equal(snapA.sha256, snapB.sha256);
  assert.equal(snapA.content, snapB.content);
  assert.match(snapA.sha256, /^[a-f0-9]{64}$/);

  const verified = verifyCompiledPoliciesSnapshot(snapA.content);
  assert.equal(verified.valid, true);
  assert.equal(verified.declaredSha256, snapA.sha256);
  assert.equal(verified.clauseCount, clausesA.length);

  const tampered = verifyCompiledPoliciesSnapshot(snapA.content.replace("verbatim quotes", "altered quotes"));
  assert.equal(tampered.valid, false);
  assert.notEqual(tampered.declaredSha256, tampered.computedSha256);
});
