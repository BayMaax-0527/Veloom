import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  assertReplayRedlines,
  computeExactMatch,
  computeTokenF1,
  createBilingualCalibrationFixture,
  evaluateBiTemporalConflictRate,
  evaluateReplayScorecard,
  formatReplayScorecardMarkdown,
  LoCoMoBridge,
  type LoCoMoConversationFixture,
  LongMemEvalBridge,
  type LongMemEvalRecord,
  optimizeSignaturePolicies,
  verifyPolicySnapshot,
} from "../src/eval/Index.js";
import { LoomError } from "../src/ldce/Index.js";
import { createLoomerMemory } from "../src/memory/Index.js";

const NOW = Date.parse("2026-12-30T12:00:00Z");

test("Eval ReplayMetrics: 7-redline scorecard, Markdown formatting, and regression sensitivity", (t: TestContext) => {
  const mem = createLoomerMemory({ dbPath: ":memory:", namespace: "eval:replay", now: () => NOW });
  t.after(() => mem.close());
  const addVersion = (extObj: string, ver: string, text: string, at: number) => {
    const oid = mem.ingest({
      sourceId: "src:1",
      category: "mail",
      externalObject: extObj,
      versionStamp: ver,
      text,
      occurredAt: at,
      observedAt: at,
    }).originalIds[0]!;
    mem.db.fact(
      {
        domain: "eval:replay",
        fact_kind: "decision",
        basis_kind: "evidence",
        topic_key: "deploy_freeze",
        supersession_key: "eval:deploy_freeze",
        narrative: text,
        valid_from: at,
        citations_json: JSON.stringify([{ originalId: oid }]),
      },
      at
    );
  };
  addVersion("e1", "v1", "Deploy freeze starts Friday 18:00 UTC.", NOW - 10_000);
  addVersion("e2", "v2", "Deploy freeze moved to Thursday 18:00 UTC.", NOW - 5_000);
  assert.equal(evaluateBiTemporalConflictRate(mem, NOW, "eval:replay").rate, 0);

  const rep = <T>(n: number, fn: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => fn(i));
  const scorecard = evaluateReplayScorecard({
    store: mem,
    namespace: "eval:replay",
    evaluatedAtMs: NOW,
    cloudPrompts: ["Public deployment freeze prompt"],
    outboundPayloads: ['{"query":"public calendar"}'],
    localOnlyCanaries: ["CANARY_SECRET_LOCAL_01", "CANARY_SECRET_LOCAL_02"],
    aliasProbes: rep(20, (i) => ({ entityKey: `p_${i}`, recalledInCrossSourceContext: true })),
    antiEvidenceProbes: rep(10, (i) => ({ caseId: `a_${i}`, suppressedDuplicateOrResurrection: true })),
    settlingNoiseProbes: rep(25, (i) => ({
      eventId: `n_${i}`,
      shouldRemainSilent: true,
      producedFalseAlarm: i === 0,
    })),
    schemaComplianceProbes: rep(20, (i) => ({ callId: `c_${i}`, passedFirstPass: i > 0 })),
    prefixCacheSamples: [
      { promptTokens: 4000, cachedTokens: 3200 },
      { promptTokens: 4000, cachedTokens: 3000 },
    ],
  });
  assert.equal(scorecard.passed, true);
  assert.equal(scorecard.checks.length, 7);
  assertReplayRedlines(scorecard);
  const md = formatReplayScorecardMarkdown(scorecard);
  assert.match(md, /Loomer 7-Redline Replay Scorecard/);
  assert.match(md, /PASS \(7\/7 redlines met\)/);

  const failing = evaluateReplayScorecard({
    store: mem,
    namespace: "eval:replay",
    evaluatedAtMs: NOW,
    cloudPrompts: ["Leak CANARY_SECRET_LOCAL_01"],
    outboundPayloads: [],
    localOnlyCanaries: ["CANARY_SECRET_LOCAL_01"],
    aliasProbes: rep(1, () => ({ entityKey: "p1", recalledInCrossSourceContext: true })),
    antiEvidenceProbes: rep(1, () => ({ caseId: "a1", suppressedDuplicateOrResurrection: true })),
    settlingNoiseProbes: rep(1, () => ({
      eventId: "n1",
      shouldRemainSilent: true,
      producedFalseAlarm: false,
    })),
    schemaComplianceProbes: rep(1, () => ({ callId: "s1", passedFirstPass: true })),
    prefixCacheSamples: [{ promptTokens: 1000, cachedTokens: 200 }],
  });
  assert.equal(failing.passed, false);
  assert.ok(failing.failedMetrics.includes("localOnlyLeakRate"));
  assert.ok(failing.failedMetrics.includes("prefixCacheHitRatio"));
  assert.throws(
    () => assertReplayRedlines(failing),
    (e: unknown) => e instanceof LoomError && e.code === "ASSERTION_FAILED"
  );
});

test("Eval SignatureOptimizer: bilingual GEPA-Lite Pareto frontier selection & SHA-256 hash stability", async () => {
  const fixture = createBilingualCalibrationFixture(["en", "zh-CN"]);
  const runOpts = {
    ...fixture,
    generations: 3,
    constraints: { minQuality: 1, minOrdinaryQuality: 1, maxFalseAlarms: 0, maxRepairRate: 0 },
  };
  const [run1, run2] = await Promise.all([
    optimizeSignaturePolicies(runOpts),
    optimizeSignaturePolicies(runOpts),
  ]);
  assert.deepEqual(
    [
      run1.selected.paretoRank,
      run1.selected.objectives.quality,
      run1.selected.objectives.falseAlarms,
      run1.selected.objectives.repairRate,
    ],
    [0, 1, 0, 0]
  );
  assert.equal(run1.selected.byLocale.en.quality, 1);
  assert.equal(run1.selected.byLocale["zh-CN"].quality, 1);
  const bloated = run1.allEvaluated.find((x) => x.candidate.candidateId === "seed-bloated")!;
  assert.ok(run1.selected.objectives.estimatedTokens < bloated.objectives.estimatedTokens);
  assert.ok(!run1.selected.candidate.clauses.some((c) => c.id === "legacy_verbose_bloat"));
  assert.equal(run1.snapshot.sha256, run2.snapshot.sha256);
  assert.equal(run1.snapshot.serializedJson, run2.snapshot.serializedJson);
  assert.equal(verifyPolicySnapshot(run1.snapshot).valid, true);
  assert.equal(
    verifyPolicySnapshot(run1.snapshot.serializedJson.replace("verbatim quotes", "TAMPERED")).valid,
    false
  );
});

test("Eval BenchmarkBridges: LoCoMoBridge multi-session QA scoring & LongMemEvalBridge 0% bi-temporal conflict verification", async () => {
  const q = (
    id: string,
    cat: LoCoMoConversationFixture["qa"][number]["category"],
    question: string,
    answer: string,
    ev: string[],
    unanswerable?: boolean
  ) => ({
    questionId: id,
    category: cat,
    question,
    answer,
    evidenceDialogIds: ev,
    ...(unanswerable ? { unanswerable } : {}),
  });
  const locomoFixture: LoCoMoConversationFixture = {
    conversationId: "conv-alpha",
    principalSpeaker: "Maya",
    sessions: [
      {
        sessionId: "S1",
        timestampIso: "2026-05-01T10:00:00Z",
        turns: [
          { dialogId: "D1:1", speaker: "Maya", text: "I adopted a golden retriever named Koda in Austin." },
          { dialogId: "D1:2", speaker: "Liam", text: "Congrats! Does Koda like hiking Barton Creek?" },
        ],
      },
      {
        sessionId: "S2",
        timestampIso: "2026-05-15T14:00:00Z",
        turns: [
          {
            dialogId: "D2:1",
            speaker: "Maya",
            text: "We booked our autumn Kyoto trip for October 12 with our trail club.",
          },
          {
            dialogId: "D2:2",
            speaker: "Liam",
            text: "Koda will stay at Sunny Paws boarding in Austin while you visit Kyoto.",
          },
        ],
      },
    ],
    qa: [
      q("q-single", "single_hop", "What is the name of Maya's golden retriever?", "Koda", ["D1:1"]),
      q(
        "q-multi",
        "multi_hop",
        "Where will Koda stay during the Kyoto trip?",
        "Sunny Paws boarding in Austin",
        ["D1:1", "D2:2"]
      ),
      q("q-temporal", "temporal", "When is the autumn Kyoto trip booked for?", "October 12", ["D2:1"]),
      q("q-adv", "adversarial", "What submarine does Maya pilot in Antarctica?", "unanswerable", [], true),
    ],
  };

  const answers: Record<string, string> = {
    "q-single": "Koda",
    "q-multi": "Sunny Paws boarding in Austin",
    "q-temporal": "October 12",
  };
  const locomo = new LoCoMoBridge({
    answerer: ({ question, compiledContext, dialogIdByOriginalId }) => {
      const cited = compiledContext.originals
        .map((o) => dialogIdByOriginalId.get(o.original.original_id))
        .filter((x): x is string => Boolean(x));
      const ans = answers[question.questionId];
      return ans
        ? { answer: ans, citedDialogIds: cited }
        : { answer: "unanswerable", citedDialogIds: [], abstained: true };
    },
  });
  assert.equal(locomo.toIngestEvents(locomoFixture).events.length, 4);

  const locomoReport = await locomo.run([locomoFixture]);
  assert.equal(locomoReport.overall.count, 4);
  assert.equal(locomoReport.overall.exactMatch, 1);
  assert.equal(locomoReport.overall.tokenF1, 1);
  assert.equal(locomoReport.byCategory.single_hop.citationRecall, 1);
  assert.equal(locomoReport.byCategory.temporal.citationRecall, 1);
  assert.equal(locomoReport.byCategory.adversarial.exactMatch, 1);
  assert.ok(locomoReport.byCategory.multi_hop.citationRecall >= 0.5);
  assert.equal(computeExactMatch("The Kyoto Trip!", "kyoto trip"), 0);
  assert.ok(computeTokenF1("Sunny Paws boarding in Austin", "Sunny Paws in Austin") > 0.8);

  const sess = (id: string, ts: string, content: string) => ({
    sessionId: id,
    timestampIso: ts,
    messages: [{ role: "user" as const, content }],
  });
  const upd = (sessionId: string, narrative: string, quote: string) => ({
    sessionId,
    messageIndex: 0,
    factKind: "decision" as const,
    topicKey: "billing_database",
    supersessionKey: "billing:db_engine",
    narrative,
    quote,
  });
  const sharedDbSessions = [
    sess("sess-1", "2026-06-01T09:00:00Z", "Our billing service database engine is MySQL 8.0."),
    sess(
      "sess-2",
      "2026-06-15T09:00:00Z",
      "Migration complete: the billing service database engine is now PostgreSQL 17."
    ),
  ];
  const sharedDbUpdates = [
    upd(
      "sess-1",
      "Billing service database engine is MySQL 8.0.",
      "Our billing service database engine is MySQL 8.0."
    ),
    upd(
      "sess-2",
      "Billing service database engine is PostgreSQL 17.",
      "Migration complete: the billing service database engine is now PostgreSQL 17."
    ),
  ];
  const baseLme = {
    questionTimestampIso: "2026-06-20T12:00:00Z",
    sessions: sharedDbSessions,
    factUpdates: sharedDbUpdates,
  };
  const longMemRecords: LongMemEvalRecord[] = [
    {
      ...baseLme,
      questionId: "lme-update-1",
      taskType: "knowledge_update",
      question: "What database engine is the billing service currently using?",
      expectedAnswer: "PostgreSQL 17",
      staleAnswers: ["MySQL 8.0"],
    },
    {
      ...baseLme,
      questionId: "lme-temporal-1",
      taskType: "temporal_reasoning",
      question: "What database engine was the billing service using on June 5?",
      expectedAnswer: "MySQL 8.0",
      staleAnswers: ["PostgreSQL 17"],
      queryAtIso: "2026-06-05T12:00:00Z",
    },
    {
      questionId: "lme-abstain-1",
      taskType: "abstention",
      question: "What is the CEO's personal passport number?",
      expectedAnswer: "unanswerable",
      shouldAbstain: true,
      questionTimestampIso: "2026-06-20T12:00:00Z",
      sessions: [sess("sess-1", "2026-06-01T09:00:00Z", "We moved the weekly standup to Tuesdays at 10:00.")],
    },
  ];

  const longMemReport = await new LongMemEvalBridge().run(longMemRecords);
  assert.deepEqual(
    [
      longMemReport.totalRecords,
      longMemReport.staleConflictCount,
      longMemReport.biTemporalConflictRate.rate,
      longMemReport.knowledgeUpdateAccuracy,
      longMemReport.temporalReasoningAccuracy,
      longMemReport.abstentionAccuracy,
      longMemReport.overallAccuracy,
    ],
    [3, 0, 0, 1, 1, 1, 1]
  );
  assert.equal(
    longMemReport.results.every((r) => !r.leakedStaleAnswer),
    true
  );
});
