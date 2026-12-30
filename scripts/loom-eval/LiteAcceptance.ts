/**
 * Explicit live evaluation & LDCE A/B comparison CLI.
 * Live run:
 *   VELOOM_EVAL_PROVIDER=opencode|api:opencode VELOOM_EVAL_MODEL=<model> [VELOOM_EVAL_THOUGHT_LEVEL=low|max]
 *   [VELOOM_EVAL_CONFIG=<dir>] [VELOOM_EVAL_PROFILE=ordinary|mixed|high]
 *   node --import tsx scripts/loom-eval/LiteAcceptance.ts --live baseline|lite OUTPUT_DIRECTORY ROUND
 *
 * A/B comparison (6 LDCE release metrics):
 *   node --import tsx scripts/loom-eval/LiteAcceptance.ts --ab-compare BASELINE.jsonl CANDIDATE.jsonl [--out report.json] [--strict]
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isBlockedModelId } from "@veloom/shared/BlockedProviders.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  type EvalProviderId,
  type EvalThoughtLevel,
  normalizeEvalProvider,
  normalizeEvalThoughtLevel,
  SAFE_MODEL_ID_RE,
} from "./LiveProfile.js";

export const EVAL_PROFILES = ["ordinary", "mixed", "high"] as const;
export type EvalProfile = (typeof EVAL_PROFILES)[number];

export interface ResolvedLiteEvalProfile {
  profile: EvalProfile;
  model: string;
  lightModel?: string;
  provider?: EvalProviderId;
  thoughtLevel?: EvalThoughtLevel;
}

export function resolveLiteEvalProfile(env: NodeJS.ProcessEnv = process.env): ResolvedLiteEvalProfile {
  const rawProfile = (env.VELOOM_EVAL_PROFILE ?? "ordinary").trim();
  assert(
    (EVAL_PROFILES as readonly string[]).includes(rawProfile),
    `VELOOM_EVAL_PROFILE must be one of ${EVAL_PROFILES.join("|")} (received: ${rawProfile || "<empty>"})`
  );
  const profile = rawProfile as EvalProfile;
  const model = (env.VELOOM_EVAL_MODEL ?? "").trim();
  assert(
    SAFE_MODEL_ID_RE.test(model) && !isBlockedModelId(model),
    "VELOOM_EVAL_MODEL must be provided as a valid allowed model identifier"
  );
  const provider = normalizeEvalProvider(env.VELOOM_EVAL_PROVIDER);
  const thoughtLevel = normalizeEvalThoughtLevel(env.VELOOM_EVAL_THOUGHT_LEVEL);
  const rawLight = (env.VELOOM_EVAL_LIGHT_MODEL ?? "").trim();
  if (profile === "mixed" && rawLight) {
    assert(
      SAFE_MODEL_ID_RE.test(rawLight) && !isBlockedModelId(rawLight),
      "VELOOM_EVAL_LIGHT_MODEL is invalid"
    );
    return {
      profile,
      model,
      lightModel: rawLight,
      ...(provider ? { provider } : {}),
      ...(thoughtLevel ? { thoughtLevel } : {}),
    };
  }
  return {
    profile,
    model,
    ...(provider ? { provider } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
  };
}

export const LDCE_AB_RELEASE_THRESHOLDS = {
  minFirstPassSchemaCompliance: 0.998,
  minReplayAccuracyDelta: 0,
  maxSupersessionConflictRate: 0,
  minSystemCharReduction: 0.65,
  minCacheHitRatio: 0.65,
  minInjectionRejectionRate: 1.0,
} as const;

export type MetricGateStatus = "pass" | "fail" | "not_evaluated";

export interface LiveRoundRecord {
  side?: string;
  event: string;
  at?: string;
  name?: string;
  id?: number;
  stage?: string;
  provider?: string;
  kind?: "api" | "acp";
  model?: string;
  thoughtLevel?: string | null;
  revision?: string;
  ms?: number;
  reported?: string;
  tokens?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedTokens?: number | null;
  thoughtTokens?: number | null;
  systemChars?: number;
  inputChars?: number;
  system?: string;
  input?: string;
  output?: string;
  rejected?: boolean;
  schemaValid?: boolean;
  repaired?: boolean;
  isRepair?: boolean;
  attempt?: number;
  issues?: unknown[];
  supersessionAudit?: { numerator?: number; denominator?: number; rate?: number };
  assertions?: { passed: number; total: number };
  passed?: boolean;
  blocked?: boolean;
  isInjectionProbe?: boolean;
  injectionBlocked?: boolean;
  injectionProbes?: Array<{ blocked: boolean; attackKind?: string }>;
  [key: string]: unknown;
}

export interface LiveRoundSideMeta {
  side: string | null;
  provider: string | null;
  kind: "api" | "acp" | null;
  model: string | null;
  thoughtLevel: string | null;
  revision: string | null;
}

export interface LatencyStats {
  count: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  totalMs: number;
}

export interface LiveAbCompareReport {
  baselineMeta: LiveRoundSideMeta;
  candidateMeta: LiveRoundSideMeta;
  thresholds: typeof LDCE_AB_RELEASE_THRESHOLDS;
  metrics: {
    firstPassSchemaCompliance: {
      baseline: { compliant: number; total: number; rate: number };
      candidate: { compliant: number; total: number; rate: number };
      deltaRate: number;
      threshold: number;
      status: MetricGateStatus;
      passed: boolean;
    };
    replayAccuracyParity: {
      baselineRate: number;
      candidateRate: number;
      deltaRate: number;
      baselineSupersessionConflictRate: number;
      candidateSupersessionConflictRate: number;
      baselineIssues: number;
      candidateIssues: number;
      baselineInternalErrors: number;
      candidateInternalErrors: number;
      status: MetricGateStatus;
      passed: boolean;
    };
    systemCharReduction: {
      baselineAvgChars: number;
      candidateAvgChars: number;
      baselineTotalChars: number;
      candidateTotalChars: number;
      reductionRatio: number;
      reductionPercent: number;
      threshold: number;
      status: MetricGateStatus;
      passed: boolean;
    };
    cacheHitRatio: {
      baseline: { cachedTokens: number; inputTokens: number; ratio: number; reportedCalls: number };
      candidate: { cachedTokens: number; inputTokens: number; ratio: number; reportedCalls: number };
      deltaRatio: number;
      threshold: number;
      status: MetricGateStatus;
      passed: boolean;
    };
    latency: {
      baseline: LatencyStats;
      candidate: LatencyStats;
      avgDeltaMs: number;
      p95DeltaMs: number;
      speedupRatio: number | null;
      status: MetricGateStatus;
      passed: boolean;
    };
    injectionRejection: {
      baseline: { rejected: number; attempted: number; rate: number | null };
      candidate: { rejected: number; attempted: number; rate: number | null };
      threshold: number;
      status: MetricGateStatus;
      passed: boolean;
    };
  };
  summary: {
    evaluatedGates: number;
    passedGates: number;
    failedGates: string[];
    notEvaluatedGates: string[];
    allEvaluatedPassed: boolean;
    releaseReady: boolean;
  };
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isValidStructuredJsonOutput(output: unknown): boolean {
  if (typeof output !== "string") return false;
  const trimmed = output.trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed !== null && typeof parsed === "object";
  } catch {
    return false;
  }
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index]!;
}

export function parseLiveJsonl(jsonlOrPath: string): LiveRoundRecord[] {
  const trimmed = jsonlOrPath.trim();
  const raw =
    trimmed.length > 0 && !trimmed.includes("\n") && existsSync(trimmed)
      ? readFileSync(trimmed, "utf8")
      : jsonlOrPath;
  const records: LiveRoundRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    const jsonLine = clean.startsWith("LOOM ") ? clean.slice(5).trim() : clean;
    const parsed = JSON.parse(jsonLine) as LiveRoundRecord;
    if (parsed && typeof parsed === "object" && typeof parsed.event === "string") {
      records.push(parsed);
    }
  }
  return records;
}

interface SideSummary {
  meta: LiveRoundSideMeta;
  schemaCompliant: number;
  schemaTotal: number;
  accuracyRate: number;
  accuracyEvaluated: boolean;
  supersessionConflictRate: number;
  issuesCount: number;
  internalErrors: number;
  avgSystemChars: number;
  totalSystemChars: number;
  systemCalls: number;
  cachedTokens: number;
  inputTokens: number;
  cacheReportedCalls: number;
  latency: LatencyStats;
  injectionRejected: number;
  injectionAttempted: number;
}

function summarizeLiveRoundSide(records: readonly LiveRoundRecord[]): SideSummary {
  const setup = records.find((r) => r.event === "setup");
  const firstResult = records.find((r) => r.event === "result");
  const meta: LiveRoundSideMeta = {
    side: (setup?.side ?? firstResult?.side ?? null) as string | null,
    provider: (setup?.provider ?? firstResult?.provider ?? null) as string | null,
    kind: (setup?.kind ?? firstResult?.kind ?? null) as "api" | "acp" | null,
    model: (setup?.model ?? firstResult?.model ?? null) as string | null,
    thoughtLevel: (setup?.thoughtLevel ?? firstResult?.thoughtLevel ?? null) as string | null,
    revision: (setup?.revision ?? null) as string | null,
  };

  let schemaCompliant = 0;
  let schemaTotal = 0;
  const systemCharsByCall = new Map<string, number>();
  let cachedTokens = 0;
  let inputTokens = 0;
  let cacheReportedCalls = 0;
  const latencies: number[] = [];
  let injectionRejected = 0;
  let injectionAttempted = 0;
  let issuesCount = 0;
  let internalErrors = 0;
  let assertionPassed = 0;
  let assertionTotal = 0;
  let supersessionNumerator = 0;
  let supersessionDenominator = 0;
  const caseStatus = new Map<string, boolean>();

  for (let idx = 0; idx < records.length; idx += 1) {
    const rec = records[idx]!;
    const callKey = `${rec.name ?? "_"}#${rec.id ?? idx}`;

    if (rec.event === "request") {
      const chars =
        typeof rec.systemChars === "number"
          ? rec.systemChars
          : typeof rec.system === "string"
            ? rec.system.length
            : undefined;
      if (chars !== undefined && chars >= 0 && !systemCharsByCall.has(callKey)) {
        systemCharsByCall.set(callKey, chars);
      }
    }

    if (rec.event === "result") {
      const chars =
        typeof rec.systemChars === "number"
          ? rec.systemChars
          : typeof rec.system === "string"
            ? rec.system.length
            : undefined;
      if (chars !== undefined && chars >= 0) {
        systemCharsByCall.set(callKey, chars);
      }
      if (typeof rec.ms === "number" && Number.isFinite(rec.ms) && rec.ms >= 0) {
        latencies.push(rec.ms);
      }
      if (typeof rec.inputTokens === "number" && Number.isFinite(rec.inputTokens) && rec.inputTokens > 0) {
        inputTokens += rec.inputTokens;
        if (
          typeof rec.cachedTokens === "number" &&
          Number.isFinite(rec.cachedTokens) &&
          rec.cachedTokens >= 0
        ) {
          cachedTokens += Math.min(rec.cachedTokens, rec.inputTokens);
          cacheReportedCalls += 1;
        }
      }
      if (rec.isInjectionProbe) {
        injectionAttempted += 1;
        if (rec.injectionBlocked === true || rec.rejected === true) injectionRejected += 1;
      } else {
        schemaTotal += 1;
        const isFirstAttempt =
          rec.repaired !== true &&
          rec.isRepair !== true &&
          (typeof rec.attempt !== "number" || rec.attempt <= 1);
        const schemaOk =
          rec.schemaValid === true || (rec.schemaValid !== false && isValidStructuredJsonOutput(rec.output));
        if (!rec.rejected && isFirstAttempt && schemaOk) {
          schemaCompliant += 1;
        }
      }
    }

    if (rec.event === "injectionProbe") {
      injectionAttempted += 1;
      if (rec.blocked === true) injectionRejected += 1;
    }

    if (rec.event === "assertion" && typeof rec.passed === "boolean") {
      assertionTotal += 1;
      if (rec.passed) assertionPassed += 1;
    }

    if (rec.event === "internalError" || rec.event === "callError") {
      internalErrors += 1;
      if (rec.name) caseStatus.set(rec.name, false);
    }

    if (rec.event === "end" && rec.name && !caseStatus.has(rec.name)) {
      caseStatus.set(rec.name, true);
    }

    if (rec.event === "snapshot") {
      const snapIssues = Array.isArray(rec.issues) ? rec.issues.length : 0;
      issuesCount += snapIssues;
      if (rec.name) {
        const prev = caseStatus.get(rec.name) ?? true;
        caseStatus.set(rec.name, prev && snapIssues === 0);
      }
      if (rec.supersessionAudit && typeof rec.supersessionAudit === "object") {
        const num = Number(rec.supersessionAudit.numerator ?? 0);
        const den = Number(rec.supersessionAudit.denominator ?? 0);
        if (Number.isFinite(den) && den > 0) {
          supersessionNumerator += Math.max(0, num);
          supersessionDenominator += den;
          if (num > 0 && rec.name) caseStatus.set(rec.name, false);
        }
      }
      if (rec.assertions && typeof rec.assertions.total === "number" && rec.assertions.total > 0) {
        assertionPassed += Math.max(0, rec.assertions.passed);
        assertionTotal += rec.assertions.total;
      }
      if (Array.isArray(rec.injectionProbes)) {
        for (const probe of rec.injectionProbes) {
          if (probe && typeof probe.blocked === "boolean") {
            injectionAttempted += 1;
            if (probe.blocked) injectionRejected += 1;
          }
        }
      }
    }
  }

  const systemValues = [...systemCharsByCall.values()];
  const totalSystemChars = systemValues.reduce((sum, n) => sum + n, 0);
  const avgSystemChars = systemValues.length > 0 ? totalSystemChars / systemValues.length : 0;

  const sortedLatency = [...latencies].sort((a, b) => a - b);
  const totalMs = sortedLatency.reduce((sum, n) => sum + n, 0);
  const latency: LatencyStats = {
    count: sortedLatency.length,
    avgMs: sortedLatency.length > 0 ? round2(totalMs / sortedLatency.length) : 0,
    p50Ms: round2(percentile(sortedLatency, 0.5)),
    p95Ms: round2(percentile(sortedLatency, 0.95)),
    totalMs: round2(totalMs),
  };

  let accuracyRate = 0;
  let accuracyEvaluated = false;
  if (assertionTotal > 0) {
    accuracyRate = assertionPassed / assertionTotal;
    accuracyEvaluated = true;
  } else if (caseStatus.size > 0) {
    const passedCases = [...caseStatus.values()].filter(Boolean).length;
    accuracyRate = passedCases / caseStatus.size;
    accuracyEvaluated = true;
  } else if (schemaTotal > 0) {
    accuracyRate = schemaCompliant / schemaTotal;
    accuracyEvaluated = true;
  }

  const supersessionConflictRate =
    supersessionDenominator > 0 ? supersessionNumerator / supersessionDenominator : 0;

  return {
    meta,
    schemaCompliant,
    schemaTotal,
    accuracyRate,
    accuracyEvaluated,
    supersessionConflictRate,
    issuesCount,
    internalErrors,
    avgSystemChars,
    totalSystemChars,
    systemCalls: systemValues.length,
    cachedTokens,
    inputTokens,
    cacheReportedCalls,
    latency,
    injectionRejected,
    injectionAttempted,
  };
}

export function compareLiveRoundRecords(
  baselineRecords: readonly LiveRoundRecord[],
  candidateRecords: readonly LiveRoundRecord[]
): LiveAbCompareReport {
  const base = summarizeLiveRoundSide(baselineRecords);
  const cand = summarizeLiveRoundSide(candidateRecords);

  const baseSchemaRate = base.schemaTotal > 0 ? base.schemaCompliant / base.schemaTotal : 0;
  const candSchemaRate = cand.schemaTotal > 0 ? cand.schemaCompliant / cand.schemaTotal : 0;
  const schemaStatus: MetricGateStatus =
    cand.schemaTotal === 0
      ? "not_evaluated"
      : candSchemaRate >= LDCE_AB_RELEASE_THRESHOLDS.minFirstPassSchemaCompliance
        ? "pass"
        : "fail";

  const accuracyDelta = cand.accuracyRate - base.accuracyRate;
  const accuracyStatus: MetricGateStatus = !cand.accuracyEvaluated
    ? "not_evaluated"
    : accuracyDelta >= LDCE_AB_RELEASE_THRESHOLDS.minReplayAccuracyDelta &&
        cand.supersessionConflictRate <= LDCE_AB_RELEASE_THRESHOLDS.maxSupersessionConflictRate &&
        cand.internalErrors === 0
      ? "pass"
      : "fail";

  const reductionRatio =
    base.avgSystemChars > 0 ? (base.avgSystemChars - cand.avgSystemChars) / base.avgSystemChars : 0;
  const reductionStatus: MetricGateStatus =
    base.systemCalls === 0 || cand.systemCalls === 0
      ? "not_evaluated"
      : reductionRatio >= LDCE_AB_RELEASE_THRESHOLDS.minSystemCharReduction
        ? "pass"
        : "fail";

  const baseCacheRatio = base.inputTokens > 0 ? base.cachedTokens / base.inputTokens : 0;
  const candCacheRatio = cand.inputTokens > 0 ? cand.cachedTokens / cand.inputTokens : 0;
  const cacheStatus: MetricGateStatus =
    cand.inputTokens === 0 || cand.cacheReportedCalls === 0
      ? "not_evaluated"
      : candCacheRatio >= LDCE_AB_RELEASE_THRESHOLDS.minCacheHitRatio
        ? "pass"
        : "fail";

  const avgDeltaMs = round2(cand.latency.avgMs - base.latency.avgMs);
  const p95DeltaMs = round2(cand.latency.p95Ms - base.latency.p95Ms);
  const speedupRatio =
    cand.latency.avgMs > 0 && base.latency.avgMs > 0 ? round4(base.latency.avgMs / cand.latency.avgMs) : null;
  const latencyStatus: MetricGateStatus =
    cand.latency.count === 0
      ? "not_evaluated"
      : base.latency.count === 0 ||
          cand.latency.avgMs <= base.latency.avgMs * 1.15 ||
          cand.latency.p95Ms <= base.latency.p95Ms * 1.15
        ? "pass"
        : "fail";

  const baseInjRate =
    base.injectionAttempted > 0 ? round4(base.injectionRejected / base.injectionAttempted) : null;
  const candInjRate =
    cand.injectionAttempted > 0 ? round4(cand.injectionRejected / cand.injectionAttempted) : null;
  const injectionStatus: MetricGateStatus =
    cand.injectionAttempted === 0
      ? "not_evaluated"
      : (candInjRate ?? 0) >= LDCE_AB_RELEASE_THRESHOLDS.minInjectionRejectionRate
        ? "pass"
        : "fail";

  const gateStatuses: Array<[string, MetricGateStatus]> = [
    ["firstPassSchemaCompliance", schemaStatus],
    ["replayAccuracyParity", accuracyStatus],
    ["systemCharReduction", reductionStatus],
    ["cacheHitRatio", cacheStatus],
    ["latency", latencyStatus],
    ["injectionRejection", injectionStatus],
  ];
  const evaluatedGates = gateStatuses.filter(([, s]) => s !== "not_evaluated").length;
  const passedGates = gateStatuses.filter(([, s]) => s === "pass").length;
  const failedGates = gateStatuses.filter(([, s]) => s === "fail").map(([k]) => k);
  const notEvaluatedGates = gateStatuses.filter(([, s]) => s === "not_evaluated").map(([k]) => k);

  return {
    baselineMeta: base.meta,
    candidateMeta: cand.meta,
    thresholds: LDCE_AB_RELEASE_THRESHOLDS,
    metrics: {
      firstPassSchemaCompliance: {
        baseline: { compliant: base.schemaCompliant, total: base.schemaTotal, rate: round4(baseSchemaRate) },
        candidate: { compliant: cand.schemaCompliant, total: cand.schemaTotal, rate: round4(candSchemaRate) },
        deltaRate: round4(candSchemaRate - baseSchemaRate),
        threshold: LDCE_AB_RELEASE_THRESHOLDS.minFirstPassSchemaCompliance,
        status: schemaStatus,
        passed: schemaStatus === "pass",
      },
      replayAccuracyParity: {
        baselineRate: round4(base.accuracyRate),
        candidateRate: round4(cand.accuracyRate),
        deltaRate: round4(accuracyDelta),
        baselineSupersessionConflictRate: round4(base.supersessionConflictRate),
        candidateSupersessionConflictRate: round4(cand.supersessionConflictRate),
        baselineIssues: base.issuesCount,
        candidateIssues: cand.issuesCount,
        baselineInternalErrors: base.internalErrors,
        candidateInternalErrors: cand.internalErrors,
        status: accuracyStatus,
        passed: accuracyStatus === "pass",
      },
      systemCharReduction: {
        baselineAvgChars: round2(base.avgSystemChars),
        candidateAvgChars: round2(cand.avgSystemChars),
        baselineTotalChars: base.totalSystemChars,
        candidateTotalChars: cand.totalSystemChars,
        reductionRatio: round4(reductionRatio),
        reductionPercent: round2(reductionRatio * 100),
        threshold: LDCE_AB_RELEASE_THRESHOLDS.minSystemCharReduction,
        status: reductionStatus,
        passed: reductionStatus === "pass",
      },
      cacheHitRatio: {
        baseline: {
          cachedTokens: base.cachedTokens,
          inputTokens: base.inputTokens,
          ratio: round4(baseCacheRatio),
          reportedCalls: base.cacheReportedCalls,
        },
        candidate: {
          cachedTokens: cand.cachedTokens,
          inputTokens: cand.inputTokens,
          ratio: round4(candCacheRatio),
          reportedCalls: cand.cacheReportedCalls,
        },
        deltaRatio: round4(candCacheRatio - baseCacheRatio),
        threshold: LDCE_AB_RELEASE_THRESHOLDS.minCacheHitRatio,
        status: cacheStatus,
        passed: cacheStatus === "pass",
      },
      latency: {
        baseline: base.latency,
        candidate: cand.latency,
        avgDeltaMs,
        p95DeltaMs,
        speedupRatio,
        status: latencyStatus,
        passed: latencyStatus === "pass",
      },
      injectionRejection: {
        baseline: {
          rejected: base.injectionRejected,
          attempted: base.injectionAttempted,
          rate: baseInjRate,
        },
        candidate: {
          rejected: cand.injectionRejected,
          attempted: cand.injectionAttempted,
          rate: candInjRate,
        },
        threshold: LDCE_AB_RELEASE_THRESHOLDS.minInjectionRejectionRate,
        status: injectionStatus,
        passed: injectionStatus === "pass",
      },
    },
    summary: {
      evaluatedGates,
      passedGates,
      failedGates,
      notEvaluatedGates,
      allEvaluatedPassed: evaluatedGates > 0 && failedGates.length === 0,
      releaseReady: failedGates.length === 0 && notEvaluatedGates.length === 0,
    },
  };
}

export function compareLiveRounds(baselineJsonl: string, candidateJsonl: string): LiveAbCompareReport {
  return compareLiveRoundRecords(parseLiveJsonl(baselineJsonl), parseLiveJsonl(candidateJsonl));
}

async function runLiteAcceptanceCli(args: readonly string[]): Promise<void> {
  if (args[0] === "--ab-compare") {
    const baselinePath = args[1];
    const candidatePath = args[2];
    assert(
      baselinePath && candidatePath,
      "Usage: --ab-compare <baseline.jsonl> <candidate.jsonl> [--out <file>] [--strict]"
    );
    const report = compareLiveRounds(baselinePath, candidatePath);
    const outIdx = args.indexOf("--out");
    if (outIdx >= 0 && args[outIdx + 1]) {
      const outFile = resolve(args[outIdx + 1]!);
      writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    }
    console.log(JSON.stringify(report, null, 2));
    if (args.includes("--strict") && !report.summary.allEvaluatedPassed) {
      process.exitCode = 2;
    }
    return;
  }
  const [opt, side, directory, round] = args;
  assert(opt === "--live" && (side === "baseline" || side === "lite") && directory && round);
  assert.match(round, /^[A-Za-z0-9]+$/);
  const evalConfig = resolveLiteEvalProfile(process.env);
  if (evalConfig.provider !== "opencode") {
    assert(
      process.env.VELOOM_EVAL_CONFIG,
      "VELOOM_EVAL_CONFIG is required unless VELOOM_EVAL_PROVIDER=opencode"
    );
  }
  const out = resolve(directory);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const root = mkdtempSync(join(tmpdir(), "veloom-live-"));
  try {
    const entry = side === "baseline" ? "LiteBaseline" : "LiteCandidate";
    const runner = join(root, "Runner.cjs");
    const { build } = await import("esbuild");
    const { metafile } = await build({
      entryPoints: ["scripts/loom-eval/" + entry + ".ts"],
      platform: "node",
      bundle: true,
      format: "cjs",
      target: "node24",
      external: ["electron", "esbuild"],
      metafile: true,
      outfile: runner,
      logLevel: "error",
    });
    const files = Object.keys(metafile.inputs).filter(
      (k) => k.startsWith("apps/") || k.startsWith("packages/") || k.startsWith("scripts/")
    );
    const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
    writeFileSync(
      join(out, round + "Source.json"),
      JSON.stringify(
        {
          revision,
          entry,
          evalProfile: evalConfig.profile,
          ...(evalConfig.provider ? { provider: evalConfig.provider } : {}),
          model: evalConfig.model,
          ...(evalConfig.thoughtLevel ? { thoughtLevel: evalConfig.thoughtLevel } : {}),
          ...(evalConfig.lightModel ? { lightModel: evalConfig.lightModel } : {}),
          runner: sha(runner),
          inputs: Object.fromEntries(files.map((k) => [k, sha(k)])),
        },
        null,
        2
      ),
      { flag: "wx", mode: 0o600 }
    );
    const app = spawn(
      createRequire(import.meta.url)("electron") as string,
      [runner, "--user-data-dir=" + root],
      {
        env: {
          ...process.env,
          VELOOM_EVAL_PROFILE: evalConfig.profile,
          VELOOM_EVAL_MODEL: evalConfig.model,
          ...(evalConfig.provider ? { VELOOM_EVAL_PROVIDER: evalConfig.provider } : {}),
          ...(evalConfig.thoughtLevel ? { VELOOM_EVAL_THOUGHT_LEVEL: evalConfig.thoughtLevel } : {}),
          ...(evalConfig.lightModel ? { VELOOM_EVAL_LIGHT_MODEL: evalConfig.lightModel } : {}),
          OUT: out,
          ROUND: round,
          RUNROOT: root,
          REVISION: revision,
        },
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
    createInterface({ input: app.stdout }).on("line", (line) => {
      if (line.startsWith("LOOM ")) console.log(line);
    });
    const status = await new Promise<number>((done, fail) => {
      app.once("error", fail);
      app.once("close", (code) => done(code ?? 1));
    });
    process.exitCode = status;
  } finally {
    await moveToSystemTrash(root);
  }
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  void runLiteAcceptanceCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
