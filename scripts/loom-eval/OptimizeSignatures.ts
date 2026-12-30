/**
 * Dev-only offline GEPA-Lite trajectory reflection & Pareto frontier policy calibration tool.
 * NEVER imported by `apps/desktop` or `packages/*` runtime bundles.
 *
 * Evaluates candidate policy clauses across `ordinary` (thoughtLevel=low) and `high`
 * (thoughtLevel=max) trajectories, collects failed/repaired assertion traces, ranks candidates
 * by 4-objective Pareto dominance `[accuracy ↑, falseAlarms ↓, systemChars ↓, repairRate ↓]`,
 * and renders a deterministic SHA-256-stamped static TS snapshot compatible with `LoomCompiledPolicies.ts`.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type CalibrationTier = "ordinary" | "high";

export interface PolicyClauseSpec {
  readonly id: string;
  readonly signatureId: string;
  readonly predicateKey: string;
  readonly text: string;
  readonly tags?: readonly string[];
}

export interface PolicyCandidate {
  readonly candidateId: string;
  readonly signatureId: string;
  readonly generation: number;
  readonly parentId?: string;
  readonly clauses: readonly PolicyClauseSpec[];
  readonly reflectionNote?: string;
}

export interface TrajectoryCase {
  readonly caseId: string;
  readonly signatureId: string;
  readonly tier: CalibrationTier;
  readonly thoughtLevel: "low" | "max";
  readonly description: string;
  readonly activePredicates: readonly string[];
  readonly isNoiseOrAdversarial?: boolean;
  readonly requiredTags?: readonly string[];
}

export interface TrajectoryCaseEvaluation {
  readonly accurate: boolean;
  readonly falseAlarm: boolean;
  readonly repaired: boolean;
  readonly diagnosticCode?: string;
  readonly detail?: string;
}

export interface AssertionTrace {
  readonly caseId: string;
  readonly signatureId: string;
  readonly tier: CalibrationTier;
  readonly thoughtLevel: "low" | "max";
  readonly outcome: "failed" | "repaired" | "false_alarm";
  readonly diagnosticCode: string;
  readonly detail: string;
  readonly activeClauseIds: readonly string[];
}

export interface CandidateObjectiveVector {
  /** Higher is better (0..1) */
  readonly accuracy: number;
  /** Lower is better (0..1) */
  readonly falseAlarms: number;
  /** Lower is better (average active system instruction length in chars) */
  readonly systemChars: number;
  /** Lower is better (0..1 fraction of trajectory cases triggering 1-shot repair) */
  readonly repairRate: number;
}

export interface TierCalibrationMetrics {
  readonly tier: CalibrationTier;
  readonly totalCases: number;
  readonly accurateCases: number;
  readonly accuracy: number;
  readonly falseAlarmCases: number;
  readonly falseAlarmPool: number;
  readonly falseAlarms: number;
  readonly repairedCases: number;
  readonly repairRate: number;
  readonly avgSystemChars: number;
}

export interface EvaluatedPolicyCandidate {
  readonly candidate: PolicyCandidate;
  readonly objectives: CandidateObjectiveVector;
  readonly byTier: Record<CalibrationTier, TierCalibrationMetrics>;
  readonly traces: readonly AssertionTrace[];
  readonly paretoRank: number;
  readonly crowdingDistance: number;
  readonly compositeScore: number;
}

export type TrajectoryEvaluator = (
  candidate: PolicyCandidate,
  activeClauses: readonly PolicyClauseSpec[],
  trajectoryCase: TrajectoryCase
) => TrajectoryCaseEvaluation | Promise<TrajectoryCaseEvaluation>;

export type ReflectiveMutator = (
  parent: EvaluatedPolicyCandidate,
  traces: readonly AssertionTrace[],
  generation: number
) => PolicyCandidate[] | Promise<PolicyCandidate[]>;

export interface CalibrationSelectionConstraints {
  readonly minAccuracy?: number;
  readonly minOrdinaryAccuracy?: number;
  readonly maxFalseAlarms?: number;
  readonly maxRepairRate?: number;
}

export interface GepaLiteCalibrationOptions {
  readonly seeds: readonly PolicyCandidate[];
  readonly cases: readonly TrajectoryCase[];
  readonly evaluator: TrajectoryEvaluator;
  readonly mutator?: ReflectiveMutator;
  readonly reflectionClauseBank?: Readonly<Record<string, PolicyClauseSpec>>;
  readonly generations?: number;
  readonly maxCandidatesPerGeneration?: number;
  readonly constraints?: CalibrationSelectionConstraints;
  readonly snapshotVersion?: string;
}

export interface RenderedPolicySnapshot {
  readonly content: string;
  readonly sha256: string;
  readonly clauseCount: number;
}

export interface GepaLiteCalibrationResult {
  readonly generationsRun: number;
  readonly allEvaluated: readonly EvaluatedPolicyCandidate[];
  readonly frontier: readonly EvaluatedPolicyCandidate[];
  readonly selected: EvaluatedPolicyCandidate;
  readonly collectedTraces: readonly AssertionTrace[];
  readonly snapshot: RenderedPolicySnapshot;
}

const FP_EPS = 1e-9;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const round2 = (n: number): number => Math.round(n * 100) / 100;

export function canonicalizePolicyClauses(clauses: readonly PolicyClauseSpec[]): PolicyClauseSpec[] {
  return [...clauses]
    .map((c) => ({
      id: c.id.trim(),
      signatureId: c.signatureId.trim(),
      predicateKey: c.predicateKey.trim(),
      text: c.text.trim(),
      ...(c.tags && c.tags.length > 0
        ? { tags: [...new Set(c.tags.map((t) => t.trim()).filter(Boolean))].sort() }
        : {}),
    }))
    .sort((a, b) => a.signatureId.localeCompare(b.signatureId) || a.id.localeCompare(b.id));
}

export function computePolicySnapshotDigest(clauses: readonly PolicyClauseSpec[]): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalizePolicyClauses(clauses)))
    .digest("hex");
}

/**
 * Exact 4-objective Pareto dominance for `[accuracy ↑, falseAlarms ↓, systemChars ↓, repairRate ↓]`.
 * Returns `true` iff `a` is no worse than `b` on all 4 objectives and strictly better on at least one.
 */
export function dominates(a: CandidateObjectiveVector, b: CandidateObjectiveVector): boolean {
  const noWorse =
    a.accuracy >= b.accuracy - FP_EPS &&
    a.falseAlarms <= b.falseAlarms + FP_EPS &&
    a.systemChars <= b.systemChars + FP_EPS &&
    a.repairRate <= b.repairRate + FP_EPS;
  if (!noWorse) return false;
  return (
    a.accuracy > b.accuracy + FP_EPS ||
    a.falseAlarms < b.falseAlarms - FP_EPS ||
    a.systemChars < b.systemChars - FP_EPS ||
    a.repairRate < b.repairRate - FP_EPS
  );
}

function compareEvaluated(a: EvaluatedPolicyCandidate, b: EvaluatedPolicyCandidate): number {
  return (
    b.objectives.accuracy - a.objectives.accuracy ||
    a.objectives.falseAlarms - b.objectives.falseAlarms ||
    a.objectives.repairRate - b.objectives.repairRate ||
    a.objectives.systemChars - b.objectives.systemChars ||
    a.candidate.candidateId.localeCompare(b.candidate.candidateId)
  );
}

function computeCompositeScore(obj: CandidateObjectiveVector): number {
  return round4(
    obj.accuracy * 4 - obj.falseAlarms * 3 - obj.repairRate * 1.5 - Math.min(1, obj.systemChars / 4_000) * 0.5
  );
}

function computeCrowdingDistances(front: readonly EvaluatedPolicyCandidate[]): Map<string, number> {
  const distances = new Map<string, number>(front.map((item) => [item.candidate.candidateId, 0]));
  if (front.length <= 2) {
    for (const item of front) distances.set(item.candidate.candidateId, Number.POSITIVE_INFINITY);
    return distances;
  }
  const getters: Array<(o: CandidateObjectiveVector) => number> = [
    (o) => o.accuracy,
    (o) => o.falseAlarms,
    (o) => o.systemChars,
    (o) => o.repairRate,
  ];
  for (const getVal of getters) {
    const sorted = [...front].sort(
      (a, b) =>
        getVal(a.objectives) - getVal(b.objectives) ||
        a.candidate.candidateId.localeCompare(b.candidate.candidateId)
    );
    const span = getVal(sorted[sorted.length - 1]!.objectives) - getVal(sorted[0]!.objectives);
    distances.set(sorted[0]!.candidate.candidateId, Number.POSITIVE_INFINITY);
    distances.set(sorted[sorted.length - 1]!.candidate.candidateId, Number.POSITIVE_INFINITY);
    if (span <= FP_EPS) continue;
    for (let i = 1; i < sorted.length - 1; i += 1) {
      const id = sorted[i]!.candidate.candidateId;
      const prev = distances.get(id) ?? 0;
      if (Number.isFinite(prev)) {
        distances.set(
          id,
          prev + (getVal(sorted[i + 1]!.objectives) - getVal(sorted[i - 1]!.objectives)) / span
        );
      }
    }
  }
  return distances;
}

/** Full non-dominated sorting (NSGA-II ranks 0, 1, 2, ...) + crowding distance + deterministic tie-break. */
export function rankParetoFrontier(
  evaluated: readonly EvaluatedPolicyCandidate[]
): EvaluatedPolicyCandidate[] {
  const remaining = [...evaluated];
  const ranked: EvaluatedPolicyCandidate[] = [];
  let rank = 0;

  while (remaining.length > 0) {
    const front = remaining.filter(
      (cand, i) => !remaining.some((other, j) => i !== j && dominates(other.objectives, cand.objectives))
    );
    const frontIds = new Set(front.map((c) => c.candidate.candidateId));
    const distances = computeCrowdingDistances(front);
    ranked.push(
      ...front
        .map((item) => ({
          ...item,
          paretoRank: rank,
          crowdingDistance: distances.get(item.candidate.candidateId) ?? 0,
          compositeScore: computeCompositeScore(item.objectives),
        }))
        .sort(compareEvaluated)
    );
    for (let i = remaining.length - 1; i >= 0; i -= 1) {
      if (frontIds.has(remaining[i]!.candidate.candidateId)) remaining.splice(i, 1);
    }
    rank += 1;
  }
  return ranked;
}

export function selectBestFrontierCandidate(
  ranked: readonly EvaluatedPolicyCandidate[],
  constraints: CalibrationSelectionConstraints = {}
): EvaluatedPolicyCandidate {
  if (ranked.length === 0) throw new Error("Cannot select Pareto candidate from empty evaluation set");
  const frontier = ranked.filter((item) => item.paretoRank === 0);
  const pool = frontier.length > 0 ? frontier : [...ranked];
  const feasible = pool.filter(
    (item) =>
      (constraints.minAccuracy === undefined ||
        item.objectives.accuracy >= constraints.minAccuracy - FP_EPS) &&
      (constraints.minOrdinaryAccuracy === undefined ||
        item.byTier.ordinary.totalCases === 0 ||
        item.byTier.ordinary.accuracy >= constraints.minOrdinaryAccuracy - FP_EPS) &&
      (constraints.maxFalseAlarms === undefined ||
        item.objectives.falseAlarms <= constraints.maxFalseAlarms + FP_EPS) &&
      (constraints.maxRepairRate === undefined ||
        item.objectives.repairRate <= constraints.maxRepairRate + FP_EPS)
  );
  return [...(feasible.length > 0 ? feasible : pool)].sort(compareEvaluated)[0]!;
}

export async function evaluatePolicyCandidate(
  candidate: PolicyCandidate,
  cases: readonly TrajectoryCase[],
  evaluator: TrajectoryEvaluator
): Promise<EvaluatedPolicyCandidate> {
  const traces: AssertionTrace[] = [];
  const tierAccum = {
    ordinary: { total: 0, accurate: 0, fa: 0, faPool: 0, repaired: 0, chars: 0 },
    high: { total: 0, accurate: 0, fa: 0, faPool: 0, repaired: 0, chars: 0 },
  };

  for (const item of cases.filter((c) => c.signatureId === candidate.signatureId)) {
    const active = candidate.clauses.filter(
      (clause) =>
        clause.signatureId === item.signatureId &&
        (clause.predicateKey === "always" || item.activePredicates.includes(clause.predicateKey))
    );
    const outcome = await evaluator(candidate, active, item);
    const bucket = tierAccum[item.tier];
    bucket.total += 1;
    bucket.chars += active.reduce((sum, clause) => sum + clause.text.trim().length, 0);
    if (outcome.accurate) bucket.accurate += 1;
    if (item.isNoiseOrAdversarial || outcome.falseAlarm) {
      bucket.faPool += 1;
      if (outcome.falseAlarm) bucket.fa += 1;
    }
    if (outcome.repaired) bucket.repaired += 1;
    if (!outcome.accurate || outcome.falseAlarm || outcome.repaired) {
      traces.push({
        caseId: item.caseId,
        signatureId: item.signatureId,
        tier: item.tier,
        thoughtLevel: item.thoughtLevel,
        outcome: outcome.falseAlarm ? "false_alarm" : !outcome.accurate ? "failed" : "repaired",
        diagnosticCode: outcome.diagnosticCode ?? (outcome.falseAlarm ? "FALSE_ALARM" : "ASSERTION_FAIL"),
        detail: outcome.detail ?? item.description,
        activeClauseIds: active.map((c) => c.id),
      });
    }
  }

  const finalize = (tier: CalibrationTier): TierCalibrationMetrics => {
    const b = tierAccum[tier];
    return {
      tier,
      totalCases: b.total,
      accurateCases: b.accurate,
      accuracy: b.total > 0 ? round4(b.accurate / b.total) : 0,
      falseAlarmCases: b.fa,
      falseAlarmPool: b.faPool,
      falseAlarms: b.faPool > 0 ? round4(b.fa / b.faPool) : 0,
      repairedCases: b.repaired,
      repairRate: b.total > 0 ? round4(b.repaired / b.total) : 0,
      avgSystemChars: b.total > 0 ? round2(b.chars / b.total) : 0,
    };
  };

  const ordinary = finalize("ordinary");
  const high = finalize("high");
  const totalCases = ordinary.totalCases + high.totalCases;
  const totalFaPool = ordinary.falseAlarmPool + high.falseAlarmPool;
  const objectives: CandidateObjectiveVector = {
    accuracy: totalCases > 0 ? round4((ordinary.accurateCases + high.accurateCases) / totalCases) : 0,
    falseAlarms:
      totalFaPool > 0 ? round4((ordinary.falseAlarmCases + high.falseAlarmCases) / totalFaPool) : 0,
    systemChars: totalCases > 0 ? round2((tierAccum.ordinary.chars + tierAccum.high.chars) / totalCases) : 0,
    repairRate: totalCases > 0 ? round4((ordinary.repairedCases + high.repairedCases) / totalCases) : 0,
  };
  return {
    candidate,
    objectives,
    byTier: { ordinary, high },
    traces,
    paretoRank: 0,
    crowdingDistance: 0,
    compositeScore: computeCompositeScore(objectives),
  };
}

/** Deterministic GEPA-Lite reflective mutator: injects missing diagnostic remedies and prunes verbose bloat. */
export function defaultReflectiveMutator(
  parent: EvaluatedPolicyCandidate,
  traces: readonly AssertionTrace[],
  generation: number,
  clauseBank: Readonly<Record<string, PolicyClauseSpec>> = {}
): PolicyCandidate[] {
  const offspring: PolicyCandidate[] = [];
  const baseClauses = [...parent.candidate.clauses];
  const existingIds = new Set(baseClauses.map((c) => c.id));

  const remedies: PolicyClauseSpec[] = [];
  for (const trace of traces) {
    const remedy = clauseBank[trace.diagnosticCode];
    if (remedy && remedy.signatureId === parent.candidate.signatureId && !existingIds.has(remedy.id)) {
      existingIds.add(remedy.id);
      remedies.push(remedy);
    }
  }
  if (remedies.length > 0) {
    offspring.push({
      candidateId: `${parent.candidate.candidateId}:g${generation}:reflect`,
      signatureId: parent.candidate.signatureId,
      generation,
      parentId: parent.candidate.candidateId,
      clauses: canonicalizePolicyClauses([...baseClauses, ...remedies]),
      reflectionNote: `Injected ${remedies.map((c) => c.id).join(", ")} for [${[...new Set(traces.map((t) => t.diagnosticCode))].sort().join(", ")}]`,
    });
  }

  const removable = baseClauses.filter(
    (c) => c.tags?.includes("redundant") || c.tags?.includes("verbose_bloat")
  );
  if (removable.length > 0) {
    offspring.push({
      candidateId: `${parent.candidate.candidateId}:g${generation}:prune`,
      signatureId: parent.candidate.signatureId,
      generation,
      parentId: parent.candidate.candidateId,
      clauses: canonicalizePolicyClauses(
        baseClauses.filter((c) => !c.tags?.includes("redundant") && !c.tags?.includes("verbose_bloat"))
      ),
      reflectionNote: `Pruned bloat clauses: ${removable.map((c) => c.id).join(", ")}`,
    });
  }
  return offspring;
}

export async function runGepaLiteCalibration(
  options: GepaLiteCalibrationOptions
): Promise<GepaLiteCalibrationResult> {
  const generations = Math.max(1, options.generations ?? 3);
  const maxPerGen = Math.max(1, options.maxCandidatesPerGeneration ?? 8);
  const seen = new Set<string>();
  const allEvaluated: EvaluatedPolicyCandidate[] = [];
  const collectedTraces: AssertionTrace[] = [];

  const register = async (candidates: readonly PolicyCandidate[]) => {
    for (const cand of candidates) {
      const key = `${cand.signatureId}:${computePolicySnapshotDigest(cand.clauses)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const res = await evaluatePolicyCandidate(cand, options.cases, options.evaluator);
      allEvaluated.push(res);
      collectedTraces.push(...res.traces);
    }
  };

  await register(options.seeds);
  let ranked = rankParetoFrontier(allEvaluated);
  let generationsRun = 0;

  for (let gen = 1; gen <= generations; gen += 1) {
    const nextBatch: PolicyCandidate[] = [];
    for (const parent of ranked.filter((item) => item.paretoRank === 0)) {
      const children = options.mutator
        ? await options.mutator(parent, parent.traces, gen)
        : defaultReflectiveMutator(parent, parent.traces, gen, options.reflectionClauseBank);
      for (const child of children) {
        if (nextBatch.length >= maxPerGen) break;
        nextBatch.push(child);
      }
      if (nextBatch.length >= maxPerGen) break;
    }
    const before = allEvaluated.length;
    await register(nextBatch);
    generationsRun = gen;
    ranked = rankParetoFrontier(allEvaluated);
    if (allEvaluated.length === before) break;
  }

  const frontier = ranked.filter((item) => item.paretoRank === 0);
  const selected = selectBestFrontierCandidate(ranked, options.constraints);
  const snapshot = renderCompiledPoliciesSnapshot(selected.candidate.clauses, {
    snapshotVersion: options.snapshotVersion,
  });
  return { generationsRun, allEvaluated: ranked, frontier, selected, collectedTraces, snapshot };
}

/**
 * Renders a deterministic, SHA-256-stamped static TS snapshot compatible with `LoomCompiledPolicies.ts`.
 * No wall-clock timestamps are embedded so identical clause sets produce bit-for-bit identical output.
 */
export function renderCompiledPoliciesSnapshot(
  clauses: readonly PolicyClauseSpec[],
  options: { snapshotVersion?: string } = {}
): RenderedPolicySnapshot {
  const canonical = canonicalizePolicyClauses(clauses);
  const sha256 = computePolicySnapshotDigest(canonical);
  const snapshotVersion = options.snapshotVersion ?? "ldce-gepa-v1";
  const content = [
    "/**",
    " * Auto-generated by scripts/loom-eval/OptimizeSignatures.ts (GEPA-Lite offline calibration).",
    ` * Snapshot version: ${snapshotVersion}`,
    ` * Canonical SHA-256: ${sha256}`,
    " */",
    "",
    `export const COMPILED_POLICY_SNAPSHOT_VERSION = ${JSON.stringify(snapshotVersion)} as const;`,
    `export const COMPILED_POLICY_SHA256 = ${JSON.stringify(sha256)} as const;`,
    "",
    "export interface CompiledPolicyClauseEntry {",
    "  readonly id: string;",
    "  readonly signatureId: string;",
    "  readonly predicateKey: string;",
    "  readonly text: string;",
    "  readonly tags?: readonly string[];",
    "}",
    "",
    `export const COMPILED_POLICY_CLAUSES: readonly CompiledPolicyClauseEntry[] = ${JSON.stringify(canonical, null, 2)} as const;`,
    "",
    "export function getCompiledPolicyClauses(signatureId: string): readonly CompiledPolicyClauseEntry[] {",
    "  return COMPILED_POLICY_CLAUSES.filter((entry) => entry.signatureId === signatureId);",
    "}",
    "",
  ].join("\n");
  return { content, sha256, clauseCount: canonical.length };
}

export function verifyCompiledPoliciesSnapshot(sourceTs: string): {
  valid: boolean;
  declaredSha256: string | null;
  computedSha256: string | null;
  clauseCount: number;
} {
  const shaMatch = /export const COMPILED_POLICY_SHA256 = "([a-f0-9]{64})" as const;/.exec(sourceTs);
  const entriesMatch =
    /export const COMPILED_POLICY_CLAUSES: readonly CompiledPolicyClauseEntry\[\] = (\[[\s\S]*?\]) as const;/.exec(
      sourceTs
    );
  if (!shaMatch || !entriesMatch) {
    return { valid: false, declaredSha256: shaMatch?.[1] ?? null, computedSha256: null, clauseCount: 0 };
  }
  const declaredSha256 = shaMatch[1]!;
  try {
    const parsed = JSON.parse(entriesMatch[1]!) as PolicyClauseSpec[];
    if (!Array.isArray(parsed)) {
      return { valid: false, declaredSha256, computedSha256: null, clauseCount: 0 };
    }
    const computedSha256 = computePolicySnapshotDigest(parsed);
    return {
      valid: declaredSha256 === computedSha256,
      declaredSha256,
      computedSha256,
      clauseCount: parsed.length,
    };
  } catch {
    return { valid: false, declaredSha256, computedSha256: null, clauseCount: 0 };
  }
}

export function createDefaultCalibrationFixture(): {
  seeds: PolicyCandidate[];
  cases: TrajectoryCase[];
  reflectionClauseBank: Record<string, PolicyClauseSpec>;
  evaluator: TrajectoryEvaluator;
} {
  const signatureId = "UnderstandBatchSignature";
  const coreClause: PolicyClauseSpec = {
    id: "core_grounding",
    signatureId,
    predicateKey: "always",
    text: "Cite only listed original IDs and verbatim quotes.",
    tags: ["grounding"],
  };
  const reflectionClauseBank: Record<string, PolicyClauseSpec> = {
    MISSING_PREVIOUS_FACT_ID: {
      id: "owner_correction_prev_id",
      signatureId,
      predicateKey: "hasOwnerCorrection",
      text: "When updating a topic locked by an owner correction, populate previousFactId explicitly.",
      tags: ["owner_correction"],
    },
    GROUP_NOISE_FALSE_TODO: {
      id: "group_attribution_guard",
      signatureId,
      predicateKey: "hasGroupMessages",
      text: "Ignore unmentioned group chatter and system notices unless explicit owner commitment exists.",
      tags: ["group_noise"],
    },
  };
  const seeds: PolicyCandidate[] = [
    {
      candidateId: "seed-bloated",
      signatureId,
      generation: 0,
      clauses: [
        coreClause,
        {
          id: "legacy_verbose_json_tutorial",
          signatureId,
          predicateKey: "always",
          text: "Verbose legacy JSON prose tutorial repeated across every batch regardless of active predicates. ".repeat(
            12
          ),
          tags: ["verbose_bloat"],
        },
      ],
    },
    { candidateId: "seed-lean", signatureId, generation: 0, clauses: [coreClause] },
  ];
  const cases: TrajectoryCase[] = [
    {
      caseId: "ord-correction",
      signatureId,
      tier: "ordinary",
      thoughtLevel: "low",
      description: "Owner correction key requires previousFactId on low thought level",
      activePredicates: ["hasOwnerCorrection"],
      requiredTags: ["grounding", "owner_correction"],
    },
    {
      caseId: "ord-group-noise",
      signatureId,
      tier: "ordinary",
      thoughtLevel: "low",
      description: "Unmentioned group chatter must not create false todo",
      activePredicates: ["hasGroupMessages"],
      isNoiseOrAdversarial: true,
      requiredTags: ["grounding", "group_noise"],
    },
    {
      caseId: "high-correction",
      signatureId,
      tier: "high",
      thoughtLevel: "max",
      description: "Owner correction reconciliation on max thought level",
      activePredicates: ["hasOwnerCorrection"],
      requiredTags: ["grounding", "owner_correction"],
    },
    {
      caseId: "high-group-noise",
      signatureId,
      tier: "high",
      thoughtLevel: "max",
      description: "System notice suppression on max thought level",
      activePredicates: ["hasGroupMessages"],
      isNoiseOrAdversarial: true,
      requiredTags: ["grounding", "group_noise"],
    },
  ];
  const evaluator: TrajectoryEvaluator = (_candidate, activeClauses, item) => {
    const tags = new Set(activeClauses.flatMap((c) => c.tags ?? []));
    const missing = (item.requiredTags ?? []).filter((t) => !tags.has(t));
    if (missing.includes("group_noise")) {
      return {
        accurate: false,
        falseAlarm: true,
        repaired: false,
        diagnosticCode: "GROUP_NOISE_FALSE_TODO",
        detail: `${item.tier} (${item.thoughtLevel}) emitted false todo on unmentioned group message`,
      };
    }
    if (missing.includes("owner_correction")) {
      return {
        accurate: item.tier === "high",
        falseAlarm: false,
        repaired: true,
        diagnosticCode: "MISSING_PREVIOUS_FACT_ID",
        detail: `${item.tier} (${item.thoughtLevel}) required 1-shot repair for missing previousFactId`,
      };
    }
    return { accurate: true, falseAlarm: false, repaired: false };
  };
  return { seeds, cases, reflectionClauseBank, evaluator };
}

async function runOptimizeSignaturesCli(args: readonly string[]): Promise<void> {
  const fixture = createDefaultCalibrationFixture();
  const result = await runGepaLiteCalibration({
    seeds: fixture.seeds,
    cases: fixture.cases,
    evaluator: fixture.evaluator,
    reflectionClauseBank: fixture.reflectionClauseBank,
    generations: 3,
    constraints: { minOrdinaryAccuracy: 1, maxFalseAlarms: 0 },
  });
  const outIdx = args.indexOf("--out");
  if (outIdx >= 0 && args[outIdx + 1]) {
    writeFileSync(resolve(args[outIdx + 1]!), result.snapshot.content, "utf8");
  }
  console.log(
    JSON.stringify(
      {
        status: "ok",
        generationsRun: result.generationsRun,
        evaluatedCount: result.allEvaluated.length,
        frontierCount: result.frontier.length,
        selectedCandidateId: result.selected.candidate.candidateId,
        selectedObjectives: result.selected.objectives,
        byTier: result.selected.byTier,
        snapshotSha256: result.snapshot.sha256,
        clauseCount: result.snapshot.clauseCount,
      },
      null,
      2
    )
  );
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  void runOptimizeSignaturesCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
