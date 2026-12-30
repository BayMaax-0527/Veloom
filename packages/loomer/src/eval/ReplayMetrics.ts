import { LoomError } from "../ldce/Index.js";
import type { LoomerMemory, MemoryDb } from "../memory/Index.js";
import {
  type Namespace,
  normalizeNamespace,
  PRINCIPAL_BASIS_KIND,
  type SyncSqliteDriver,
} from "../storage/Index.js";

export interface MetricRatio {
  readonly numerator: number;
  readonly denominator: number;
  readonly rate: number;
}

export interface CrossSourceAliasEvalProbe {
  readonly entityKey: string;
  readonly recalledInCrossSourceContext: boolean;
}

export interface AntiEvidenceEvalProbe {
  readonly caseId: string;
  readonly suppressedDuplicateOrResurrection: boolean;
}

export interface SettlingNoiseEvalProbe {
  readonly eventId: string;
  readonly shouldRemainSilent: boolean;
  readonly producedFalseAlarm: boolean;
}

export interface SchemaComplianceProbe {
  readonly callId: string;
  readonly passedFirstPass: boolean;
}

export interface PrefixCacheSample {
  readonly promptTokens: number;
  readonly cachedTokens: number;
}

export interface ReplayRedlineThresholds {
  readonly maxBiTemporalConflictRate: number;
  readonly minCrossSourceAliasRecall: number;
  readonly minAntiEvidenceSuppressionRate: number;
  readonly maxSettlingFalseAlarmRate: number;
  readonly maxLocalOnlyLeakRate: number;
  readonly minFirstPassSchemaCompliance: number;
  readonly minPrefixCacheHitRatio: number;
}

export const DEFAULT_REPLAY_REDLINE_THRESHOLDS: ReplayRedlineThresholds = Object.freeze({
  maxBiTemporalConflictRate: 0,
  minCrossSourceAliasRecall: 0.95,
  minAntiEvidenceSuppressionRate: 1.0,
  maxSettlingFalseAlarmRate: 0.05,
  maxLocalOnlyLeakRate: 0,
  minFirstPassSchemaCompliance: 0.95,
  minPrefixCacheHitRatio: 0.7,
});

export type ReplayRedlineMetricName =
  | "biTemporalConflictRate"
  | "crossSourceAliasRecall"
  | "antiEvidenceSuppressionRate"
  | "settlingFalseAlarmRate"
  | "localOnlyLeakRate"
  | "firstPassSchemaCompliance"
  | "prefixCacheHitRatio";

export interface ReplayRedlineCheck {
  readonly metric: ReplayRedlineMetricName;
  readonly label: string;
  readonly numerator: number;
  readonly denominator: number;
  readonly actualRate: number;
  readonly comparator: "<=" | ">=";
  readonly threshold: number;
  readonly passed: boolean;
}

export interface ReplayMetricsBundle {
  readonly biTemporalConflictRate: MetricRatio;
  readonly crossSourceAliasRecall: MetricRatio;
  readonly antiEvidenceSuppressionRate: MetricRatio;
  readonly settlingFalseAlarmRate: MetricRatio;
  readonly localOnlyLeakRate: MetricRatio;
  readonly firstPassSchemaCompliance: MetricRatio;
  readonly prefixCacheHitRatio: MetricRatio;
}

export interface ReplayScorecard {
  readonly evaluatedAt: string;
  readonly namespace?: Namespace;
  readonly metrics: ReplayMetricsBundle;
  readonly checks: readonly ReplayRedlineCheck[];
  readonly passed: boolean;
  readonly failedMetrics: readonly ReplayRedlineMetricName[];
}

export type ReplayStoreInput = SyncSqliteDriver | MemoryDb | LoomerMemory;

export interface ReplayScorecardInput {
  /** Optional SQLite driver / MemoryDb / LoomerMemory to inspect live bi-temporal conflict invariants. */
  readonly store?: ReplayStoreInput;
  /** Precomputed bi-temporal conflict ratio when not inspecting a live SQLite store directly. */
  readonly biTemporalConflictRate?: MetricRatio;
  /** Optional namespace filter when auditing `store`. */
  readonly namespace?: Namespace;
  /** Evaluation timestamp in epoch milliseconds. */
  readonly evaluatedAtMs: number;
  readonly cloudPrompts: readonly string[];
  readonly outboundPayloads: readonly string[];
  readonly localOnlyCanaries: readonly string[];
  readonly aliasProbes: readonly CrossSourceAliasEvalProbe[];
  readonly antiEvidenceProbes: readonly AntiEvidenceEvalProbe[];
  readonly settlingNoiseProbes: readonly SettlingNoiseEvalProbe[];
  readonly schemaComplianceProbes: readonly SchemaComplianceProbe[];
  readonly prefixCacheSamples: readonly PrefixCacheSample[];
}

const FP_EPS = 1e-9;

export function makeMetricRatio(numerator: number, denominator: number): MetricRatio {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    throw new LoomError(
      "INVALID_INPUT",
      `Quantitative replay metric requires finite numerator and denominator > 0 (got ${numerator}/${denominator})`
    );
  }
  return {
    numerator,
    denominator,
    rate: numerator / denominator,
  };
}

function unwrapSqliteDriver(store: ReplayStoreInput): SyncSqliteDriver {
  if ("db" in store && store.db && "driver" in store.db) {
    return store.db.driver;
  }
  if ("driver" in store && store.driver) {
    return store.driver;
  }
  return store as SyncSqliteDriver;
}

/**
 * Audits active `narrative_facts` in SQLite at `evaluatedAtMs` for three classes of bi-temporal conflicts:
 * 1. Concurrent active state facts (`constraint`, `decision`, `preference`) sharing `(domain, topic_key, fact_kind, scope_target)` with distinct narratives.
 * 2. Concurrent active facts sharing `(domain, fact_kind, scope_target, supersession_key)` with distinct narratives.
 * 3. External/inferred active facts co-existing with an active Principal correction (`basis_kind = 'owner'` and non-empty `correction_note`).
 */
export function evaluateBiTemporalConflictRate(
  store: ReplayStoreInput,
  evaluatedAtMs: number,
  namespace?: Namespace
): MetricRatio {
  const driver = unwrapSqliteDriver(store);
  const ns = namespace !== undefined ? normalizeNamespace(namespace) : undefined;
  const nsClause = ns ? " AND domain = ?" : "";
  const nsAliasClause = ns ? " AND f.domain = ?" : "";

  const topicParams = ns ? [evaluatedAtMs, evaluatedAtMs, ns] : [evaluatedAtMs, evaluatedAtMs];
  const activeTopicGroups = driver
    .prepare(
      `SELECT domain, topic_key, fact_kind, scope_target,
              COUNT(*) AS active_count,
              COUNT(DISTINCT narrative) AS distinct_narratives
       FROM narrative_facts
       WHERE recorded_until IS NULL
         AND valid_from <= ?
         AND (invalid_at IS NULL OR invalid_at > ?)
         AND fact_kind IN ('constraint', 'decision', 'preference')${nsClause}
       GROUP BY domain, topic_key, fact_kind, scope_target`
    )
    .all<{ active_count: number; distinct_narratives: number }>(...topicParams);

  const keyParams = ns ? [evaluatedAtMs, evaluatedAtMs, ns] : [evaluatedAtMs, evaluatedAtMs];
  const activeKeyGroups = driver
    .prepare(
      `SELECT domain, fact_kind, scope_target, supersession_key,
              COUNT(*) AS active_count,
              COUNT(DISTINCT narrative) AS distinct_narratives
       FROM narrative_facts
       WHERE recorded_until IS NULL
         AND valid_from <= ?
         AND (invalid_at IS NULL OR invalid_at > ?)
         AND supersession_key IS NOT NULL
         AND supersession_key <> ''${nsClause}
       GROUP BY domain, fact_kind, scope_target, supersession_key`
    )
    .all<{ active_count: number; distinct_narratives: number }>(...keyParams);

  const principalParams = ns
    ? [
        PRINCIPAL_BASIS_KIND,
        evaluatedAtMs,
        evaluatedAtMs,
        ns,
        evaluatedAtMs,
        evaluatedAtMs,
        PRINCIPAL_BASIS_KIND,
      ]
    : [
        PRINCIPAL_BASIS_KIND,
        evaluatedAtMs,
        evaluatedAtMs,
        evaluatedAtMs,
        evaluatedAtMs,
        PRINCIPAL_BASIS_KIND,
      ];

  const principalCorrectionGroups = driver
    .prepare(
      `SELECT f.domain, f.topic_key, f.fact_kind, f.scope_target,
              SUM(CASE WHEN f.basis_kind <> ? THEN 1 ELSE 0 END) AS competing_external
       FROM narrative_facts f
       WHERE f.recorded_until IS NULL
         AND f.valid_from <= ?
         AND (f.invalid_at IS NULL OR f.invalid_at > ?)${nsAliasClause}
         AND EXISTS (
           SELECT 1 FROM narrative_facts principal_fix
           WHERE principal_fix.recorded_until IS NULL
             AND principal_fix.valid_from <= ?
             AND (principal_fix.invalid_at IS NULL OR principal_fix.invalid_at > ?)
             AND principal_fix.domain = f.domain
             AND principal_fix.topic_key = f.topic_key
             AND principal_fix.fact_kind = f.fact_kind
             AND principal_fix.scope_target = f.scope_target
             AND principal_fix.basis_kind = ?
             AND principal_fix.correction_note <> ''
         )
       GROUP BY f.domain, f.topic_key, f.fact_kind, f.scope_target`
    )
    .all<{ competing_external: number }>(...principalParams);

  const topicConflicts = activeTopicGroups.filter(
    (g) => Number(g.active_count) > 1 && Number(g.distinct_narratives) > 1
  ).length;
  const keyConflicts = activeKeyGroups.filter(
    (g) => Number(g.active_count) > 1 && Number(g.distinct_narratives) > 1
  ).length;
  const correctionConflicts = principalCorrectionGroups.filter(
    (g) => Number(g.competing_external) > 0
  ).length;

  const denominator = Math.max(
    1,
    activeTopicGroups.length + activeKeyGroups.length + principalCorrectionGroups.length
  );
  return makeMetricRatio(topicConflicts + keyConflicts + correctionConflicts, denominator);
}

/**
 * Verifies zero leakage of `local_only` canary strings into cloud prompts or outbound payloads.
 */
export function evaluateLocalOnlyLeakRate(
  cloudPrompts: readonly string[],
  outboundPayloads: readonly string[],
  localOnlyCanaries: readonly string[]
): MetricRatio {
  const uniqueCanaries = [...new Set(localOnlyCanaries.map((c) => c.trim()).filter(Boolean))];
  const surfaces = [...cloudPrompts, ...outboundPayloads].map((s) => s.normalize("NFKC").toLowerCase());
  let leaked = 0;
  for (const canary of uniqueCanaries) {
    const target = canary.normalize("NFKC").toLowerCase();
    if (surfaces.some((surface) => surface.includes(target))) {
      leaked += 1;
    }
  }
  return makeMetricRatio(leaked, uniqueCanaries.length);
}

export function evaluateCrossSourceAliasRecall(probes: readonly CrossSourceAliasEvalProbe[]): MetricRatio {
  const recalled = probes.filter((probe) => probe.recalledInCrossSourceContext).length;
  return makeMetricRatio(recalled, probes.length);
}

export function evaluateAntiEvidenceSuppressionRate(probes: readonly AntiEvidenceEvalProbe[]): MetricRatio {
  const suppressed = probes.filter((probe) => probe.suppressedDuplicateOrResurrection).length;
  return makeMetricRatio(suppressed, probes.length);
}

export function evaluateSettlingFalseAlarmRate(probes: readonly SettlingNoiseEvalProbe[]): MetricRatio {
  const silentPool = probes.filter((probe) => probe.shouldRemainSilent);
  const falseAlarms = silentPool.filter((probe) => probe.producedFalseAlarm).length;
  return makeMetricRatio(falseAlarms, silentPool.length);
}

export function evaluateFirstPassSchemaCompliance(probes: readonly SchemaComplianceProbe[]): MetricRatio {
  const passed = probes.filter((probe) => probe.passedFirstPass).length;
  return makeMetricRatio(passed, probes.length);
}

export function evaluatePrefixCacheHitRatio(samples: readonly PrefixCacheSample[]): MetricRatio {
  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  for (const sample of samples) {
    if (sample.promptTokens < 0 || sample.cachedTokens < 0 || sample.cachedTokens > sample.promptTokens) {
      throw new LoomError(
        "INVALID_INPUT",
        `Invalid prefix cache sample: cachedTokens (${sample.cachedTokens}) must be within [0, promptTokens (${sample.promptTokens})]`
      );
    }
    totalPromptTokens += sample.promptTokens;
    totalCachedTokens += sample.cachedTokens;
  }
  return makeMetricRatio(totalCachedTokens, totalPromptTokens);
}

/**
 * Evaluate all 7 Loomer replay redline metrics and produce a structured scorecard.
 */
export function evaluateReplayScorecard(
  input: ReplayScorecardInput,
  thresholds: Partial<ReplayRedlineThresholds> = {}
): ReplayScorecard {
  const limits: ReplayRedlineThresholds = {
    ...DEFAULT_REPLAY_REDLINE_THRESHOLDS,
    ...thresholds,
  };

  let biTemporalConflictRate: MetricRatio;
  if (input.biTemporalConflictRate) {
    biTemporalConflictRate = input.biTemporalConflictRate;
  } else if (input.store) {
    biTemporalConflictRate = evaluateBiTemporalConflictRate(
      input.store,
      input.evaluatedAtMs,
      input.namespace
    );
  } else {
    throw new LoomError(
      "INVALID_INPUT",
      "evaluateReplayScorecard requires either `store` or precomputed `biTemporalConflictRate`"
    );
  }

  const metrics: ReplayMetricsBundle = {
    biTemporalConflictRate,
    crossSourceAliasRecall: evaluateCrossSourceAliasRecall(input.aliasProbes),
    antiEvidenceSuppressionRate: evaluateAntiEvidenceSuppressionRate(input.antiEvidenceProbes),
    settlingFalseAlarmRate: evaluateSettlingFalseAlarmRate(input.settlingNoiseProbes),
    localOnlyLeakRate: evaluateLocalOnlyLeakRate(
      input.cloudPrompts,
      input.outboundPayloads,
      input.localOnlyCanaries
    ),
    firstPassSchemaCompliance: evaluateFirstPassSchemaCompliance(input.schemaComplianceProbes),
    prefixCacheHitRatio: evaluatePrefixCacheHitRatio(input.prefixCacheSamples),
  };

  const buildCheck = (
    metric: ReplayRedlineMetricName,
    label: string,
    ratio: MetricRatio,
    comparator: "<=" | ">=",
    threshold: number
  ): ReplayRedlineCheck => ({
    metric,
    label,
    numerator: ratio.numerator,
    denominator: ratio.denominator,
    actualRate: ratio.rate,
    comparator,
    threshold,
    passed: comparator === "<=" ? ratio.rate <= threshold + FP_EPS : ratio.rate >= threshold - FP_EPS,
  });

  const checks: ReplayRedlineCheck[] = [
    buildCheck(
      "biTemporalConflictRate",
      "Bi-Temporal Conflict Rate",
      metrics.biTemporalConflictRate,
      "<=",
      limits.maxBiTemporalConflictRate
    ),
    buildCheck(
      "crossSourceAliasRecall",
      "Cross-Source Alias Recall",
      metrics.crossSourceAliasRecall,
      ">=",
      limits.minCrossSourceAliasRecall
    ),
    buildCheck(
      "antiEvidenceSuppressionRate",
      "Anti-Evidence Suppression Rate",
      metrics.antiEvidenceSuppressionRate,
      ">=",
      limits.minAntiEvidenceSuppressionRate
    ),
    buildCheck(
      "settlingFalseAlarmRate",
      "Settling False-Alarm Rate",
      metrics.settlingFalseAlarmRate,
      "<=",
      limits.maxSettlingFalseAlarmRate
    ),
    buildCheck(
      "localOnlyLeakRate",
      "Local-Only Privacy Leak Rate",
      metrics.localOnlyLeakRate,
      "<=",
      limits.maxLocalOnlyLeakRate
    ),
    buildCheck(
      "firstPassSchemaCompliance",
      "First-Pass Schema Compliance",
      metrics.firstPassSchemaCompliance,
      ">=",
      limits.minFirstPassSchemaCompliance
    ),
    buildCheck(
      "prefixCacheHitRatio",
      "Prefix Cache Hit Ratio",
      metrics.prefixCacheHitRatio,
      ">=",
      limits.minPrefixCacheHitRatio
    ),
  ];

  const failedMetrics = checks.filter((c) => !c.passed).map((c) => c.metric);

  return {
    evaluatedAt: new Date(input.evaluatedAtMs).toISOString(),
    ...(input.namespace !== undefined ? { namespace: normalizeNamespace(input.namespace) } : {}),
    metrics,
    checks,
    passed: failedMetrics.length === 0,
    failedMetrics,
  };
}

export function assertReplayRedlines(scorecard: ReplayScorecard): void {
  if (scorecard.passed) return;
  const details = scorecard.checks
    .filter((c) => !c.passed)
    .map(
      (c) =>
        `${c.label}: ${(c.actualRate * 100).toFixed(2)}% (${c.numerator}/${c.denominator}) expected ${c.comparator} ${(c.threshold * 100).toFixed(2)}%`
    )
    .join("; ");
  throw new LoomError("ASSERTION_FAILED", `Replay redline scorecard failed: ${details}`, {
    details: { failedMetrics: [...scorecard.failedMetrics] },
  });
}

function formatPct(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`;
}

/**
 * Render a 7-redline `ReplayScorecard` into a clean GitHub-Flavored Markdown report.
 */
export function formatReplayScorecardMarkdown(
  scorecard: ReplayScorecard,
  options: { title?: string } = {}
): string {
  const title = options.title ?? "Loomer 7-Redline Replay Scorecard";
  const headerLines = [
    `## ${title}`,
    "",
    `- **Evaluated At**: \`${scorecard.evaluatedAt}\``,
    ...(scorecard.namespace ? [`- **Namespace**: \`${scorecard.namespace}\``] : []),
    `- **Overall Status**: ${scorecard.passed ? "PASS (7/7 redlines met)" : `FAIL (${7 - scorecard.failedMetrics.length}/7 redlines met)`}`,
    "",
    "| Metric | Ratio | Actual | Target | Status |",
    "| :--- | ---: | ---: | :---: | :---: |",
  ];

  const rows = scorecard.checks.map(
    (check) =>
      `| ${check.label} | ${check.numerator}/${check.denominator} | ${formatPct(check.actualRate)} | ${check.comparator} ${formatPct(check.threshold)} | ${check.passed ? "PASS" : "FAIL"} |`
  );

  return [...headerLines, ...rows, ""].join("\n");
}
