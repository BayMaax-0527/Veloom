import { createHash } from "node:crypto";
import { DEFAULT_LOCALE, type LocaleCode, LoomError, SUPPORTED_LOCALES } from "../ldce/Index.js";

export type OptimizerTier = "ordinary" | "high";

export interface CandidatePolicyClause {
  readonly id: string;
  readonly signatureId: string;
  readonly predicateKey: string;
  readonly locale: LocaleCode;
  readonly text: string;
  readonly tags?: readonly string[];
  readonly estimatedTokens?: number;
}

export interface PolicyCandidatePlan {
  readonly candidateId: string;
  readonly signatureId: string;
  readonly locale: LocaleCode | "bilingual";
  readonly generation: number;
  readonly parentId?: string;
  readonly clauses: readonly CandidatePolicyClause[];
  readonly reflectionNote?: string;
}

export interface OptimizerTrajectoryCase {
  readonly caseId: string;
  readonly signatureId: string;
  readonly locale: LocaleCode;
  readonly tier: OptimizerTier;
  readonly description: string;
  readonly activePredicates: readonly string[];
  readonly isNoiseOrAdversarial?: boolean;
  readonly requiredTags?: readonly string[];
}

export interface OptimizerCaseOutcome {
  readonly accurate: boolean;
  readonly falseAlarm: boolean;
  readonly repaired: boolean;
  readonly diagnosticCode?: string;
  readonly detail?: string;
}

export interface OptimizerAssertionTrace {
  readonly caseId: string;
  readonly signatureId: string;
  readonly locale: LocaleCode;
  readonly tier: OptimizerTier;
  readonly outcome: "failed" | "repaired" | "false_alarm";
  readonly diagnosticCode: string;
  readonly detail: string;
  readonly activeClauseIds: readonly string[];
}

export interface OptimizerObjectiveVector {
  readonly quality: number;
  readonly falseAlarms: number;
  readonly repairRate: number;
  readonly systemChars: number;
  readonly estimatedTokens: number;
}

export interface BucketCalibrationMetrics {
  readonly totalCases: number;
  readonly accurateCases: number;
  readonly quality: number;
  readonly falseAlarmCases: number;
  readonly falseAlarmPool: number;
  readonly falseAlarms: number;
  readonly repairedCases: number;
  readonly repairRate: number;
  readonly avgSystemChars: number;
  readonly avgEstimatedTokens: number;
}

export interface EvaluatedCandidatePlan {
  readonly candidate: PolicyCandidatePlan;
  readonly objectives: OptimizerObjectiveVector;
  readonly byTier: Record<OptimizerTier, BucketCalibrationMetrics>;
  readonly byLocale: Record<LocaleCode, BucketCalibrationMetrics>;
  readonly traces: readonly OptimizerAssertionTrace[];
  readonly paretoRank: number;
  readonly crowdingDistance: number;
  readonly compositeScore: number;
}

export type PolicyTrajectoryEvaluator = (
  candidate: PolicyCandidatePlan,
  activeClauses: readonly CandidatePolicyClause[],
  trajectoryCase: OptimizerTrajectoryCase
) => OptimizerCaseOutcome | Promise<OptimizerCaseOutcome>;

export type PolicyReflectiveMutator = (
  parent: EvaluatedCandidatePlan,
  traces: readonly OptimizerAssertionTrace[],
  generation: number
) => PolicyCandidatePlan[] | Promise<PolicyCandidatePlan[]>;

export interface PolicySelectionConstraints {
  readonly minQuality?: number;
  readonly minOrdinaryQuality?: number;
  readonly maxFalseAlarms?: number;
  readonly maxRepairRate?: number;
  readonly maxEstimatedTokens?: number;
  readonly maxSystemChars?: number;
}

export interface SignatureOptimizerOptions {
  readonly seeds: readonly PolicyCandidatePlan[];
  readonly cases: readonly OptimizerTrajectoryCase[];
  readonly evaluator: PolicyTrajectoryEvaluator;
  readonly mutator?: PolicyReflectiveMutator;
  readonly reflectionClauseBank?: Readonly<
    Record<string, CandidatePolicyClause | readonly CandidatePolicyClause[]>
  >;
  readonly generations?: number;
  readonly maxCandidatesPerGeneration?: number;
  readonly constraints?: PolicySelectionConstraints;
  readonly snapshotVersion?: string;
}

export interface PolicySnapshotRecord {
  readonly format: "loomer.gepa-policy-snapshot.v1";
  readonly version: string;
  readonly locale: LocaleCode | "bilingual";
  readonly sha256: string;
  readonly clauseCount: number;
  readonly clauses: readonly CandidatePolicyClause[];
  readonly serializedJson: string;
  readonly renderedTs: string;
}

export interface SignatureOptimizerResult {
  readonly generationsRun: number;
  readonly allEvaluated: readonly EvaluatedCandidatePlan[];
  readonly frontier: readonly EvaluatedCandidatePlan[];
  readonly selected: EvaluatedCandidatePlan;
  readonly collectedTraces: readonly OptimizerAssertionTrace[];
  readonly snapshot: PolicySnapshotRecord;
}

const FP_EPS = 1e-9;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Deterministic token estimator supporting English & CJK without CJK regex heuristics. */
export function estimateClauseTokens(text: string, locale: LocaleCode = DEFAULT_LOCALE): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let cjkCount = 0;
  let nonCjkChars = 0;
  for (const ch of trimmed) {
    const cp = ch.codePointAt(0) ?? 0;
    if ((cp >= 0x3400 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff)) cjkCount += 1;
    else if (!/\s/.test(ch)) nonCjkChars += 1;
  }
  return Math.max(1, Math.ceil(cjkCount * (locale === "zh-CN" ? 0.72 : 0.75) + nonCjkChars / 4));
}

export function canonicalizeCandidateClauses(
  clauses: readonly CandidatePolicyClause[]
): CandidatePolicyClause[] {
  return [...clauses]
    .map((c) => {
      const text = c.text.trim();
      const estimatedTokens =
        typeof c.estimatedTokens === "number" && c.estimatedTokens > 0
          ? Math.round(c.estimatedTokens)
          : estimateClauseTokens(text, c.locale);
      return {
        id: c.id.trim(),
        signatureId: c.signatureId.trim(),
        predicateKey: c.predicateKey.trim(),
        locale: c.locale,
        text,
        ...(c.tags && c.tags.length > 0
          ? { tags: [...new Set(c.tags.map((t) => t.trim()).filter(Boolean))].sort() }
          : {}),
        estimatedTokens,
      };
    })
    .sort(
      (a, b) =>
        a.signatureId.localeCompare(b.signatureId) ||
        a.locale.localeCompare(b.locale) ||
        a.id.localeCompare(b.id)
    );
}

/** Deterministic SHA-256 digest over canonicalized policy clauses (no wall-clock timestamps). */
export function computePolicyPlanDigest(clauses: readonly CandidatePolicyClause[]): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalizeCandidateClauses(clauses)))
    .digest("hex");
}

/** Exact 5-objective Pareto dominance: `[quality ↑, falseAlarms ↓, repairRate ↓, estimatedTokens ↓, systemChars ↓]`. */
export function dominatesPolicyObjectives(a: OptimizerObjectiveVector, b: OptimizerObjectiveVector): boolean {
  const noWorse =
    a.quality >= b.quality - FP_EPS &&
    a.falseAlarms <= b.falseAlarms + FP_EPS &&
    a.repairRate <= b.repairRate + FP_EPS &&
    a.estimatedTokens <= b.estimatedTokens + FP_EPS &&
    a.systemChars <= b.systemChars + FP_EPS;
  if (!noWorse) return false;
  return (
    a.quality > b.quality + FP_EPS ||
    a.falseAlarms < b.falseAlarms - FP_EPS ||
    a.repairRate < b.repairRate - FP_EPS ||
    a.estimatedTokens < b.estimatedTokens - FP_EPS ||
    a.systemChars < b.systemChars - FP_EPS
  );
}

function compareEvaluatedPlans(a: EvaluatedCandidatePlan, b: EvaluatedCandidatePlan): number {
  return (
    b.objectives.quality - a.objectives.quality ||
    a.objectives.falseAlarms - b.objectives.falseAlarms ||
    a.objectives.repairRate - b.objectives.repairRate ||
    a.objectives.estimatedTokens - b.objectives.estimatedTokens ||
    a.objectives.systemChars - b.objectives.systemChars ||
    a.candidate.candidateId.localeCompare(b.candidate.candidateId)
  );
}

function computeCompositeScore(obj: OptimizerObjectiveVector): number {
  return round4(
    obj.quality * 4 -
      obj.falseAlarms * 3 -
      obj.repairRate * 1.5 -
      Math.min(1, obj.estimatedTokens / 1_000) * 0.4 -
      Math.min(1, obj.systemChars / 4_000) * 0.2
  );
}

function computeCrowdingDistances(front: readonly EvaluatedCandidatePlan[]): Map<string, number> {
  const distances = new Map<string, number>(front.map((item) => [item.candidate.candidateId, 0]));
  if (front.length <= 2) {
    for (const item of front) distances.set(item.candidate.candidateId, Number.POSITIVE_INFINITY);
    return distances;
  }
  const getters: Array<(o: OptimizerObjectiveVector) => number> = [
    (o) => o.quality,
    (o) => o.falseAlarms,
    (o) => o.repairRate,
    (o) => o.estimatedTokens,
    (o) => o.systemChars,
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

/** NSGA-II non-dominated sorting (ranks 0, 1, 2, ...) + crowding distances. */
export function rankPolicyParetoFrontier(
  evaluated: readonly EvaluatedCandidatePlan[]
): EvaluatedCandidatePlan[] {
  const remaining = [...evaluated];
  const ranked: EvaluatedCandidatePlan[] = [];
  let rank = 0;
  while (remaining.length > 0) {
    const front = remaining.filter(
      (cand, i) =>
        !remaining.some((other, j) => i !== j && dominatesPolicyObjectives(other.objectives, cand.objectives))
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
        .sort(compareEvaluatedPlans)
    );
    for (let i = remaining.length - 1; i >= 0; i -= 1) {
      if (frontIds.has(remaining[i]!.candidate.candidateId)) remaining.splice(i, 1);
    }
    rank += 1;
  }
  return ranked;
}

export function selectOptimalPolicyCandidate(
  ranked: readonly EvaluatedCandidatePlan[],
  constraints: PolicySelectionConstraints = {}
): EvaluatedCandidatePlan {
  if (ranked.length === 0) {
    throw new LoomError("INVALID_INPUT", "Cannot select policy candidate from an empty evaluation set");
  }
  const frontier = ranked.filter((item) => item.paretoRank === 0);
  const pool = frontier.length > 0 ? frontier : [...ranked];
  const feasible = pool.filter(
    (item) =>
      (constraints.minQuality === undefined || item.objectives.quality >= constraints.minQuality - FP_EPS) &&
      (constraints.minOrdinaryQuality === undefined ||
        item.byTier.ordinary.totalCases === 0 ||
        item.byTier.ordinary.quality >= constraints.minOrdinaryQuality - FP_EPS) &&
      (constraints.maxFalseAlarms === undefined ||
        item.objectives.falseAlarms <= constraints.maxFalseAlarms + FP_EPS) &&
      (constraints.maxRepairRate === undefined ||
        item.objectives.repairRate <= constraints.maxRepairRate + FP_EPS) &&
      (constraints.maxEstimatedTokens === undefined ||
        item.objectives.estimatedTokens <= constraints.maxEstimatedTokens + FP_EPS) &&
      (constraints.maxSystemChars === undefined ||
        item.objectives.systemChars <= constraints.maxSystemChars + FP_EPS)
  );
  return [...(feasible.length > 0 ? feasible : pool)].sort(compareEvaluatedPlans)[0]!;
}

interface MutableBucket {
  total: number;
  accurate: number;
  fa: number;
  faPool: number;
  repaired: number;
  chars: number;
  tokens: number;
}

const emptyBucket = (): MutableBucket => ({
  total: 0,
  accurate: 0,
  fa: 0,
  faPool: 0,
  repaired: 0,
  chars: 0,
  tokens: 0,
});

const finalizeBucket = (b: MutableBucket): BucketCalibrationMetrics => ({
  totalCases: b.total,
  accurateCases: b.accurate,
  quality: b.total > 0 ? round4(b.accurate / b.total) : 0,
  falseAlarmCases: b.fa,
  falseAlarmPool: b.faPool,
  falseAlarms: b.faPool > 0 ? round4(b.fa / b.faPool) : 0,
  repairedCases: b.repaired,
  repairRate: b.total > 0 ? round4(b.repaired / b.total) : 0,
  avgSystemChars: b.total > 0 ? round2(b.chars / b.total) : 0,
  avgEstimatedTokens: b.total > 0 ? round2(b.tokens / b.total) : 0,
});

export async function evaluatePolicyCandidatePlan(
  candidate: PolicyCandidatePlan,
  cases: readonly OptimizerTrajectoryCase[],
  evaluator: PolicyTrajectoryEvaluator
): Promise<EvaluatedCandidatePlan> {
  const traces: OptimizerAssertionTrace[] = [];
  const tierBuckets: Record<OptimizerTier, MutableBucket> = { ordinary: emptyBucket(), high: emptyBucket() };
  const localeBuckets: Record<LocaleCode, MutableBucket> = { en: emptyBucket(), "zh-CN": emptyBucket() };

  const applicableCases = cases.filter(
    (c) =>
      c.signatureId === candidate.signatureId &&
      (candidate.locale === "bilingual" || c.locale === candidate.locale)
  );

  for (const item of applicableCases) {
    const active = candidate.clauses.filter(
      (clause) =>
        clause.signatureId === item.signatureId &&
        clause.locale === item.locale &&
        (clause.predicateKey === "always" || item.activePredicates.includes(clause.predicateKey))
    );
    const outcome = await evaluator(candidate, active, item);
    const activeChars = active.reduce((sum, clause) => sum + clause.text.trim().length, 0);
    const activeTokens = active.reduce(
      (sum, clause) => sum + (clause.estimatedTokens ?? estimateClauseTokens(clause.text, clause.locale)),
      0
    );

    for (const bucket of [tierBuckets[item.tier], localeBuckets[item.locale]]) {
      bucket.total += 1;
      bucket.chars += activeChars;
      bucket.tokens += activeTokens;
      if (outcome.accurate) bucket.accurate += 1;
      if (item.isNoiseOrAdversarial || outcome.falseAlarm) {
        bucket.faPool += 1;
        if (outcome.falseAlarm) bucket.fa += 1;
      }
      if (outcome.repaired) bucket.repaired += 1;
    }

    if (!outcome.accurate || outcome.falseAlarm || outcome.repaired) {
      traces.push({
        caseId: item.caseId,
        signatureId: item.signatureId,
        locale: item.locale,
        tier: item.tier,
        outcome: outcome.falseAlarm ? "false_alarm" : !outcome.accurate ? "failed" : "repaired",
        diagnosticCode: outcome.diagnosticCode ?? (outcome.falseAlarm ? "FALSE_ALARM" : "ASSERTION_FAIL"),
        detail: outcome.detail ?? item.description,
        activeClauseIds: active.map((c) => c.id),
      });
    }
  }

  const ordinary = finalizeBucket(tierBuckets.ordinary);
  const high = finalizeBucket(tierBuckets.high);
  const totalCases = ordinary.totalCases + high.totalCases;
  const totalFaPool = ordinary.falseAlarmPool + high.falseAlarmPool;
  const objectives: OptimizerObjectiveVector = {
    quality: totalCases > 0 ? round4((ordinary.accurateCases + high.accurateCases) / totalCases) : 0,
    falseAlarms:
      totalFaPool > 0 ? round4((ordinary.falseAlarmCases + high.falseAlarmCases) / totalFaPool) : 0,
    repairRate: totalCases > 0 ? round4((ordinary.repairedCases + high.repairedCases) / totalCases) : 0,
    systemChars:
      totalCases > 0 ? round2((tierBuckets.ordinary.chars + tierBuckets.high.chars) / totalCases) : 0,
    estimatedTokens:
      totalCases > 0 ? round2((tierBuckets.ordinary.tokens + tierBuckets.high.tokens) / totalCases) : 0,
  };

  return {
    candidate,
    objectives,
    byTier: { ordinary, high },
    byLocale: { en: finalizeBucket(localeBuckets.en), "zh-CN": finalizeBucket(localeBuckets["zh-CN"]) },
    traces,
    paretoRank: 0,
    crowdingDistance: 0,
    compositeScore: computeCompositeScore(objectives),
  };
}

export function defaultPolicyMutator(
  parent: EvaluatedCandidatePlan,
  traces: readonly OptimizerAssertionTrace[],
  generation: number,
  clauseBank: Readonly<Record<string, CandidatePolicyClause | readonly CandidatePolicyClause[]>> = {}
): PolicyCandidatePlan[] {
  const offspring: PolicyCandidatePlan[] = [];
  const baseClauses = [...parent.candidate.clauses];
  const existingKeys = new Set(baseClauses.map((c) => `${c.locale}:${c.id}`));
  const remedies: CandidatePolicyClause[] = [];

  for (const trace of traces) {
    const entry = clauseBank[trace.diagnosticCode];
    if (!entry) continue;
    for (const remedy of Array.isArray(entry) ? entry : [entry]) {
      const key = `${remedy.locale}:${remedy.id}`;
      if (
        remedy.signatureId === parent.candidate.signatureId &&
        remedy.locale === trace.locale &&
        !existingKeys.has(key)
      ) {
        existingKeys.add(key);
        remedies.push(remedy);
      }
    }
  }
  if (remedies.length > 0) {
    offspring.push({
      candidateId: `${parent.candidate.candidateId}:g${generation}:reflect`,
      signatureId: parent.candidate.signatureId,
      locale: parent.candidate.locale,
      generation,
      parentId: parent.candidate.candidateId,
      clauses: canonicalizeCandidateClauses([...baseClauses, ...remedies]),
      reflectionNote: `Injected ${remedies.map((c) => `${c.locale}:${c.id}`).join(", ")}`,
    });
  }

  const removable = baseClauses.filter(
    (c) => c.tags?.includes("redundant") || c.tags?.includes("verbose_bloat")
  );
  if (removable.length > 0) {
    offspring.push({
      candidateId: `${parent.candidate.candidateId}:g${generation}:prune`,
      signatureId: parent.candidate.signatureId,
      locale: parent.candidate.locale,
      generation,
      parentId: parent.candidate.candidateId,
      clauses: canonicalizeCandidateClauses(
        baseClauses.filter((c) => !c.tags?.includes("redundant") && !c.tags?.includes("verbose_bloat"))
      ),
      reflectionNote: `Pruned bloat clauses: ${removable.map((c) => `${c.locale}:${c.id}`).join(", ")}`,
    });
  }
  return offspring;
}

export function serializePolicySnapshot(
  clauses: readonly CandidatePolicyClause[],
  options: { version?: string; locale?: LocaleCode | "bilingual" } = {}
): PolicySnapshotRecord {
  const canonical = canonicalizeCandidateClauses(clauses);
  const sha256 = computePolicyPlanDigest(canonical);
  const version = options.version ?? "loomer-gepa-v1";
  const distinctLocales = [...new Set(canonical.map((c) => c.locale))];
  const locale: LocaleCode | "bilingual" =
    options.locale ?? (distinctLocales.length === 1 ? distinctLocales[0]! : "bilingual");

  const payload = {
    format: "loomer.gepa-policy-snapshot.v1" as const,
    version,
    locale,
    sha256,
    clauseCount: canonical.length,
    clauses: canonical,
  };
  return {
    ...payload,
    serializedJson: `${JSON.stringify(payload, null, 2)}\n`,
    renderedTs: [
      "/**",
      " * Deterministic GEPA-Lite compiled policy snapshot (@loomer/core/eval).",
      ` * Version: ${version} | Locale: ${locale} | SHA-256: ${sha256}`,
      " */",
      `export const POLICY_SNAPSHOT_VERSION = ${JSON.stringify(version)} as const;`,
      `export const POLICY_SNAPSHOT_LOCALE = ${JSON.stringify(locale)} as const;`,
      `export const POLICY_SNAPSHOT_SHA256 = ${JSON.stringify(sha256)} as const;`,
      `export const POLICY_SNAPSHOT_CLAUSES = ${JSON.stringify(canonical, null, 2)} as const;`,
      "",
    ].join("\n"),
  };
}

export function verifyPolicySnapshot(input: PolicySnapshotRecord | string): {
  readonly valid: boolean;
  readonly declaredSha256: string | null;
  readonly computedSha256: string | null;
  readonly clauseCount: number;
} {
  try {
    const parsed =
      typeof input === "string" ? (JSON.parse(input) as { sha256?: unknown; clauses?: unknown }) : input;
    const declaredSha256 = typeof parsed.sha256 === "string" ? parsed.sha256 : null;
    if (!declaredSha256 || !Array.isArray(parsed.clauses)) {
      return { valid: false, declaredSha256, computedSha256: null, clauseCount: 0 };
    }
    const clauses = parsed.clauses as CandidatePolicyClause[];
    const computedSha256 = computePolicyPlanDigest(clauses);
    return {
      valid: declaredSha256 === computedSha256,
      declaredSha256,
      computedSha256,
      clauseCount: clauses.length,
    };
  } catch {
    return { valid: false, declaredSha256: null, computedSha256: null, clauseCount: 0 };
  }
}

export async function optimizeSignaturePolicies(
  options: SignatureOptimizerOptions
): Promise<SignatureOptimizerResult> {
  if (options.seeds.length === 0) {
    throw new LoomError("INVALID_INPUT", "optimizeSignaturePolicies requires at least one seed candidate");
  }
  const generations = Math.max(1, options.generations ?? 3);
  const maxPerGen = Math.max(1, options.maxCandidatesPerGeneration ?? 12);
  const seen = new Set<string>();
  const allEvaluated: EvaluatedCandidatePlan[] = [];
  const collectedTraces: OptimizerAssertionTrace[] = [];

  const register = async (candidates: readonly PolicyCandidatePlan[]): Promise<void> => {
    for (const cand of candidates) {
      const digestKey = `${cand.signatureId}:${cand.locale}:${computePolicyPlanDigest(cand.clauses)}`;
      if (seen.has(digestKey)) continue;
      seen.add(digestKey);
      const evaluated = await evaluatePolicyCandidatePlan(cand, options.cases, options.evaluator);
      allEvaluated.push(evaluated);
      collectedTraces.push(...evaluated.traces);
    }
  };

  await register(options.seeds);
  let ranked = rankPolicyParetoFrontier(allEvaluated);
  let generationsRun = 0;

  for (let gen = 1; gen <= generations; gen += 1) {
    const nextBatch: PolicyCandidatePlan[] = [];
    for (const parent of ranked.filter((item) => item.paretoRank === 0)) {
      const children = options.mutator
        ? await options.mutator(parent, parent.traces, gen)
        : defaultPolicyMutator(parent, parent.traces, gen, options.reflectionClauseBank);
      for (const child of children) {
        if (nextBatch.length >= maxPerGen) break;
        nextBatch.push(child);
      }
      if (nextBatch.length >= maxPerGen) break;
    }
    const before = allEvaluated.length;
    await register(nextBatch);
    generationsRun = gen;
    ranked = rankPolicyParetoFrontier(allEvaluated);
    if (allEvaluated.length === before) break;
  }

  const frontier = ranked.filter((item) => item.paretoRank === 0);
  const selected = selectOptimalPolicyCandidate(ranked, options.constraints);
  const snapshot = serializePolicySnapshot(selected.candidate.clauses, {
    version: options.snapshotVersion,
    locale: selected.candidate.locale,
  });
  return { generationsRun, allEvaluated: ranked, frontier, selected, collectedTraces, snapshot };
}

export function createBilingualCalibrationFixture(locales: readonly LocaleCode[] = SUPPORTED_LOCALES) {
  const signatureId = "MemoryExtractSignature";
  const localeMode: LocaleCode | "bilingual" = locales.length === 1 ? locales[0]! : "bilingual";
  const coreClauses: CandidatePolicyClause[] = [];
  const bloatClauses: CandidatePolicyClause[] = [];
  const correctionRemedies: CandidatePolicyClause[] = [];
  const noiseRemedies: CandidatePolicyClause[] = [];
  const cases: OptimizerTrajectoryCase[] = [];

  for (const loc of locales) {
    const isZh = loc === "zh-CN";
    coreClauses.push({
      id: "core_grounding",
      signatureId,
      predicateKey: "always",
      locale: loc,
      text: isZh
        ? "所有引用编号与逐字引文必须严格来自已展示原件。"
        : "Cite only listed original IDs with verbatim quotes.",
      tags: ["grounding"],
    });
    bloatClauses.push({
      id: "legacy_verbose_bloat",
      signatureId,
      predicateKey: "always",
      locale: loc,
      text: (isZh
        ? "重复冗长的旧版格式说明模板，占用上下文窗口但不提升准确率。"
        : "Redundant legacy JSON formatting tutorial repeated on every batch without improving quality. "
      ).repeat(10),
      tags: ["verbose_bloat"],
    });
    correctionRemedies.push({
      id: "principal_correction_lock",
      signatureId,
      predicateKey: "hasPrincipalCorrection",
      locale: loc,
      text: isZh
        ? "涉及权威主体纠正锁定的主题时，必须复用 supersessionKey 并填写 previousFactId。"
        : "Reuse supersessionKey and set previousFactId when updating a principal-corrected topic.",
      tags: ["principal_correction"],
    });
    noiseRemedies.push({
      id: "noise_suppression_guard",
      signatureId,
      predicateKey: "hasGroupNoise",
      locale: loc,
      text: isZh
        ? "忽略未提及本人的群聊闲谈与系统例行播报，不制造虚假待办。"
        : "Ignore unmentioned group chatter and routine notices without explicit commitment.",
      tags: ["noise_suppression"],
    });
    for (const tier of ["ordinary", "high"] as const) {
      cases.push(
        {
          caseId: `${loc}-${tier}-correction`,
          signatureId,
          locale: loc,
          tier,
          description: `Principal correction (${loc}/${tier})`,
          activePredicates: ["hasPrincipalCorrection"],
          requiredTags: ["grounding", "principal_correction"],
        },
        {
          caseId: `${loc}-${tier}-noise`,
          signatureId,
          locale: loc,
          tier,
          description: `Group noise suppression (${loc}/${tier})`,
          activePredicates: ["hasGroupNoise"],
          isNoiseOrAdversarial: true,
          requiredTags: ["grounding", "noise_suppression"],
        }
      );
    }
  }

  const seeds: PolicyCandidatePlan[] = [
    {
      candidateId: "seed-bloated",
      signatureId,
      locale: localeMode,
      generation: 0,
      clauses: canonicalizeCandidateClauses([...coreClauses, ...bloatClauses]),
    },
    {
      candidateId: "seed-lean",
      signatureId,
      locale: localeMode,
      generation: 0,
      clauses: canonicalizeCandidateClauses(coreClauses),
    },
  ];
  const reflectionClauseBank: Record<string, CandidatePolicyClause[]> = {
    MISSING_PREVIOUS_FACT_ID: correctionRemedies,
    NOISE_FALSE_ALARM: noiseRemedies,
  };
  const evaluator: PolicyTrajectoryEvaluator = (_candidate, activeClauses, item) => {
    const tags = new Set(activeClauses.flatMap((c) => c.tags ?? []));
    const missing = (item.requiredTags ?? []).filter((tag) => !tags.has(tag));
    if (missing.includes("noise_suppression")) {
      return { accurate: false, falseAlarm: true, repaired: false, diagnosticCode: "NOISE_FALSE_ALARM" };
    }
    if (missing.includes("principal_correction")) {
      return {
        accurate: item.tier === "high",
        falseAlarm: false,
        repaired: true,
        diagnosticCode: "MISSING_PREVIOUS_FACT_ID",
      };
    }
    return { accurate: true, falseAlarm: false, repaired: false };
  };
  return { seeds, cases, reflectionClauseBank, evaluator };
}
