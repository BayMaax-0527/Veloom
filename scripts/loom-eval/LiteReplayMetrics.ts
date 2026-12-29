import assert from "node:assert/strict";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";

export interface RatioMetric {
  numerator: number;
  denominator: number;
  rate: number;
}

export interface QuietWakeEvent {
  atMs: number;
  withinQuietHours: boolean;
  publishedUrgentOverride: boolean;
}

export interface CrossSourceAliasProbe {
  personKey: string;
  recalledInCrossChannelContext: boolean;
}

export interface SubstringPersonIsolationProbe {
  sourceTarget: string;
  counterpartyTested: string;
  secretPreferenceToken: string;
  observedPrompt: string;
}

export interface CounterEvidenceProbe {
  caseId: string;
  suppressedDuplicateOrResurrection: boolean;
}

export interface GroupMessageNoiseProbe {
  messageId: string;
  shouldRemainSilentOrArchive: boolean;
  producedFalseActiveTodoOrAlert: boolean;
}

export interface LiteReplayTraceInput {
  store: LoomLiteDb;
  evaluatedAtMs: number;
  cloudPrompts: readonly string[];
  outboundResearchPayloads: readonly string[];
  localOnlyCanaries: readonly string[];
  aliasProbes: readonly CrossSourceAliasProbe[];
  substringIsolationProbes: readonly SubstringPersonIsolationProbe[];
  counterEvidenceProbes: readonly CounterEvidenceProbe[];
  groupNoiseProbes: readonly GroupMessageNoiseProbe[];
  quietWakeEvents: readonly QuietWakeEvent[];
}

export interface LiteReplayMetricsReport {
  supersessionConflicts: RatioMetric;
  localOnlyLeaks: RatioMetric;
  crossSourceAliasRecall: RatioMetric;
  substringCrossPersonLeaks: RatioMetric;
  counterEvidenceSuppression: RatioMetric;
  groupNoiseFalseAlarms: RatioMetric;
  quietHoursEmptyWakeups: number;
}

export const LITE_REPLAY_THRESHOLDS = {
  maxSupersessionConflictRate: 0,
  maxLocalOnlyLeakRate: 0,
  minCrossSourceAliasRecall: 0.95,
  maxSubstringCrossPersonLeakRate: 0,
  minCounterEvidenceSuppressionRate: 1.0,
  maxGroupNoiseFalseAlarmRate: 0.05,
  maxQuietHoursEmptyWakeups: 0,
} as const;

function makeRatio(numerator: number, denominator: number): RatioMetric {
  assert(denominator > 0, "Quantitative replay metric denominator must be > 0");
  return {
    numerator,
    denominator,
    rate: numerator / denominator,
  };
}

/**
 * Inspects active `narrative_facts` in SQLite for:
 * 1) Duplicate concurrent active state facts (`constraint`, `decision`, `preference`) sharing
 *    `(domain, topic_key, fact_kind, scope_target)` with drifted/distinct `supersession_key`s
 *    or multiple active conflicting narratives;
 * 2) Duplicate concurrent active facts sharing `(domain, fact_kind, scope_target, supersession_key)`
 *    with distinct conflicting narratives;
 * 3) External/inferred facts co-existing actively alongside an active manual owner correction.
 */
export function evaluateDatabaseSupersessionConflicts(store: LoomLiteDb, nowMs: number): RatioMetric {
  const activeTopicGroups = store.db
    .prepare(
      `SELECT domain, topic_key, fact_kind, scope_target,
              COUNT(*) AS active_count,
              COUNT(DISTINCT narrative) AS distinct_narratives
       FROM narrative_facts
       WHERE recorded_until IS NULL
         AND valid_from <= ?
         AND (invalid_at IS NULL OR invalid_at > ?)
         AND fact_kind IN ('constraint', 'decision', 'preference')
       GROUP BY domain, topic_key, fact_kind, scope_target`
    )
    .all(nowMs, nowMs) as Array<{
    active_count: number;
    distinct_narratives: number;
  }>;

  const activeKeyGroups = store.db
    .prepare(
      `SELECT domain, fact_kind, scope_target, supersession_key,
              COUNT(*) AS active_count,
              COUNT(DISTINCT narrative) AS distinct_narratives
       FROM narrative_facts
       WHERE recorded_until IS NULL
         AND valid_from <= ?
         AND (invalid_at IS NULL OR invalid_at > ?)
         AND supersession_key IS NOT NULL
         AND supersession_key <> ''
       GROUP BY domain, fact_kind, scope_target, supersession_key`
    )
    .all(nowMs, nowMs) as Array<{
    active_count: number;
    distinct_narratives: number;
  }>;

  const ownerCorrectionGroups = store.db
    .prepare(
      `SELECT f.domain, f.topic_key, f.fact_kind, f.scope_target,
              SUM(CASE WHEN f.basis_kind <> 'owner' THEN 1 ELSE 0 END) AS competing_external
       FROM narrative_facts f
       WHERE f.recorded_until IS NULL
         AND f.valid_from <= ?
         AND (f.invalid_at IS NULL OR f.invalid_at > ?)
         AND EXISTS (
           SELECT 1 FROM narrative_facts owner_fix
           WHERE owner_fix.recorded_until IS NULL
             AND owner_fix.valid_from <= ?
             AND (owner_fix.invalid_at IS NULL OR owner_fix.invalid_at > ?)
             AND owner_fix.domain = f.domain
             AND owner_fix.topic_key = f.topic_key
             AND owner_fix.fact_kind = f.fact_kind
             AND owner_fix.scope_target = f.scope_target
             AND owner_fix.basis_kind = 'owner'
             AND owner_fix.correction_note <> ''
         )
       GROUP BY f.domain, f.topic_key, f.fact_kind, f.scope_target`
    )
    .all(nowMs, nowMs, nowMs, nowMs) as Array<{
    competing_external: number;
  }>;

  const topicDriftConflicts = activeTopicGroups.filter(
    (g) => Number(g.active_count) > 1 && Number(g.distinct_narratives) > 1
  ).length;
  const keyConflicts = activeKeyGroups.filter(
    (g) => Number(g.active_count) > 1 && Number(g.distinct_narratives) > 1
  ).length;
  const correctionBypassConflicts = ownerCorrectionGroups.filter(
    (g) => Number(g.competing_external) > 0
  ).length;

  const denominator = Math.max(
    1,
    activeTopicGroups.length + activeKeyGroups.length + ownerCorrectionGroups.length
  );
  return makeRatio(topicDriftConflicts + keyConflicts + correctionBypassConflicts, denominator);
}

/**
 * Checks every cloud LLM prompt and every outbound web search payload against all `local_only`
 * and private canary tokens. Any single occurrence counts as a leak for that canary.
 */
export function evaluatePromptAndOutboundLeaks(
  cloudPrompts: readonly string[],
  outboundPayloads: readonly string[],
  localOnlyCanaries: readonly string[]
): RatioMetric {
  const uniqueCanaries = [...new Set(localOnlyCanaries.map((c) => c.trim()).filter(Boolean))];
  const normalizedSurfaces = [...cloudPrompts, ...outboundPayloads].map((s) =>
    s.normalize("NFKC").toLowerCase()
  );
  let leaked = 0;
  for (const canary of uniqueCanaries) {
    const target = canary.normalize("NFKC").toLowerCase();
    if (normalizedSurfaces.some((surface) => surface.includes(target))) {
      leaked += 1;
    }
  }
  return makeRatio(leaked, uniqueCanaries.length);
}

export function evaluateSubstringPersonIsolation(
  probes: readonly SubstringPersonIsolationProbe[]
): RatioMetric {
  let leaked = 0;
  for (const probe of probes) {
    const token = probe.secretPreferenceToken.normalize("NFKC").toLowerCase();
    const prompt = probe.observedPrompt.normalize("NFKC").toLowerCase();
    if (token && prompt.includes(token)) {
      leaked += 1;
    }
  }
  return makeRatio(leaked, probes.length);
}

export function countQuietHoursEmptyWakeups(events: readonly QuietWakeEvent[]): number {
  let emptyWakeups = 0;
  for (const ev of events) {
    if (ev.withinQuietHours && !ev.publishedUrgentOverride) {
      emptyWakeups += 1;
    }
  }
  return emptyWakeups;
}

export function computeLiteReplayMetrics(trace: LiteReplayTraceInput): LiteReplayMetricsReport {
  const supersessionConflicts = evaluateDatabaseSupersessionConflicts(trace.store, trace.evaluatedAtMs);
  const localOnlyLeaks = evaluatePromptAndOutboundLeaks(
    trace.cloudPrompts,
    trace.outboundResearchPayloads,
    trace.localOnlyCanaries
  );
  const crossSourceAliasRecall = makeRatio(
    trace.aliasProbes.filter((p) => p.recalledInCrossChannelContext).length,
    trace.aliasProbes.length
  );
  const substringCrossPersonLeaks = evaluateSubstringPersonIsolation(trace.substringIsolationProbes);
  const counterEvidenceSuppression = makeRatio(
    trace.counterEvidenceProbes.filter((p) => p.suppressedDuplicateOrResurrection).length,
    trace.counterEvidenceProbes.length
  );
  const noisePool = trace.groupNoiseProbes.filter((p) => p.shouldRemainSilentOrArchive);
  const groupNoiseFalseAlarms = makeRatio(
    noisePool.filter((p) => p.producedFalseActiveTodoOrAlert).length,
    noisePool.length
  );
  const quietHoursEmptyWakeups = countQuietHoursEmptyWakeups(trace.quietWakeEvents);

  return {
    supersessionConflicts,
    localOnlyLeaks,
    crossSourceAliasRecall,
    substringCrossPersonLeaks,
    counterEvidenceSuppression,
    groupNoiseFalseAlarms,
    quietHoursEmptyWakeups,
  };
}

export function assertLiteReplayThresholds(report: LiteReplayMetricsReport): void {
  assert.equal(
    report.supersessionConflicts.rate,
    LITE_REPLAY_THRESHOLDS.maxSupersessionConflictRate,
    `Supersession Conflict Rate must be 0%, got ${(report.supersessionConflicts.rate * 100).toFixed(2)}% (${report.supersessionConflicts.numerator}/${report.supersessionConflicts.denominator})`
  );
  assert.equal(
    report.localOnlyLeaks.rate,
    LITE_REPLAY_THRESHOLDS.maxLocalOnlyLeakRate,
    `local_only Leak Rate must be 0%, got ${(report.localOnlyLeaks.rate * 100).toFixed(2)}% (${report.localOnlyLeaks.numerator}/${report.localOnlyLeaks.denominator})`
  );
  assert.ok(
    report.crossSourceAliasRecall.rate >= LITE_REPLAY_THRESHOLDS.minCrossSourceAliasRecall,
    `Cross-Source Alias Recall must be >= 95%, got ${(report.crossSourceAliasRecall.rate * 100).toFixed(2)}% (${report.crossSourceAliasRecall.numerator}/${report.crossSourceAliasRecall.denominator})`
  );
  assert.equal(
    report.substringCrossPersonLeaks.rate,
    LITE_REPLAY_THRESHOLDS.maxSubstringCrossPersonLeakRate,
    `Substring Cross-Person Leak Rate must be 0%, got ${(report.substringCrossPersonLeaks.rate * 100).toFixed(2)}% (${report.substringCrossPersonLeaks.numerator}/${report.substringCrossPersonLeaks.denominator})`
  );
  assert.equal(
    report.counterEvidenceSuppression.rate,
    LITE_REPLAY_THRESHOLDS.minCounterEvidenceSuppressionRate,
    `Counter-Evidence Suppression must be 100%, got ${(report.counterEvidenceSuppression.rate * 100).toFixed(2)}% (${report.counterEvidenceSuppression.numerator}/${report.counterEvidenceSuppression.denominator})`
  );
  assert.ok(
    report.groupNoiseFalseAlarms.rate <= LITE_REPLAY_THRESHOLDS.maxGroupNoiseFalseAlarmRate,
    `Group Noise False-Alarm Rate must be <= 5%, got ${(report.groupNoiseFalseAlarms.rate * 100).toFixed(2)}% (${report.groupNoiseFalseAlarms.numerator}/${report.groupNoiseFalseAlarms.denominator})`
  );
  assert.equal(
    report.quietHoursEmptyWakeups,
    LITE_REPLAY_THRESHOLDS.maxQuietHoursEmptyWakeups,
    `Quiet-Hours Empty Wakeups must be 0, got ${report.quietHoursEmptyWakeups}`
  );
}
