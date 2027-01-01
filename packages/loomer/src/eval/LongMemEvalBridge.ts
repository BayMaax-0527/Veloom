import { LoomError } from "../ldce/Index.js";
import {
  type CompiledMemoryContext,
  commitMemoryOps,
  createLoomerMemory,
  EvidenceScope,
  type IngestEventInput,
  isVisible,
  type LoomerMemory,
  type LoomerModelInput,
  type MemoryExtractContext,
  type MemoryOpWire,
} from "../memory/Index.js";
import {
  type FactKind,
  type FactRow,
  type Namespace,
  normalizeNamespace,
  type OriginalRow,
} from "../storage/Index.js";
import {
  computeTokenF1,
  DEFAULT_ABSTENTION_ANSWER,
  normalizeQaAnswer,
  parseBenchmarkTimestamp,
  roundScore4,
  tokenizeQaAnswer,
} from "./LoCoMoBridge.js";
import { evaluateBiTemporalConflictRate, type MetricRatio } from "./ReplayMetrics.js";

export const LONG_MEM_EVAL_TASK_TYPES = ["knowledge_update", "abstention", "temporal_reasoning"] as const;
export type LongMemEvalTaskType = (typeof LONG_MEM_EVAL_TASK_TYPES)[number];

export interface LongMemEvalMessage {
  readonly role: "user" | "assistant" | "system";
  readonly content: string;
  readonly speaker?: string;
}

export interface LongMemEvalSession {
  readonly sessionId: string;
  readonly timestampIso: string;
  readonly messages: readonly LongMemEvalMessage[];
}

export interface LongMemEvalSessionFactUpdate {
  readonly sessionId: string;
  readonly messageIndex: number;
  readonly factKind?: FactKind;
  readonly topicKey: string;
  readonly supersessionKey: string;
  readonly scopeTarget?: string;
  readonly narrative: string;
  readonly quote: string;
  readonly validFromIso?: string;
}

export interface LongMemEvalRecord {
  readonly questionId: string;
  readonly taskType: LongMemEvalTaskType;
  readonly namespace?: Namespace;
  readonly question: string;
  readonly expectedAnswer: string;
  readonly staleAnswers?: readonly string[];
  readonly shouldAbstain?: boolean;
  readonly questionTimestampIso: string;
  readonly queryAtIso?: string;
  readonly sessions: readonly LongMemEvalSession[];
  readonly factUpdates?: readonly LongMemEvalSessionFactUpdate[];
}

export interface LongMemEvalPredictedAnswer {
  readonly answer: string;
  readonly abstained?: boolean;
}

export interface LongMemEvalAnswererInput {
  readonly record: LongMemEvalRecord;
  readonly compiledContext: CompiledMemoryContext;
  readonly activeFactsAtQuery: readonly FactRow[];
  readonly memory: LoomerMemory;
}

export type LongMemEvalAnswerer = (
  input: LongMemEvalAnswererInput
) => LongMemEvalPredictedAnswer | Promise<LongMemEvalPredictedAnswer>;

export interface LongMemEvalRecordScore {
  readonly questionId: string;
  readonly taskType: LongMemEvalTaskType;
  readonly predictedAnswer: string;
  readonly expectedAnswer: string;
  readonly abstained: boolean;
  readonly accurate: boolean;
  readonly leakedStaleAnswer: boolean;
  readonly tokenF1: number;
  readonly biTemporalConflictRate: MetricRatio;
}

export interface LongMemEvalBenchmarkReport {
  readonly totalRecords: number;
  readonly overallAccuracy: number;
  readonly knowledgeUpdateAccuracy: number;
  readonly abstentionAccuracy: number;
  readonly temporalReasoningAccuracy: number;
  readonly staleConflictCount: number;
  readonly biTemporalConflictRate: MetricRatio;
  readonly results: readonly LongMemEvalRecordScore[];
}

export interface LongMemEvalBridgeOptions {
  readonly answerer?: LongMemEvalAnswerer;
  readonly model?: LoomerModelInput;
  readonly externalModel?: boolean;
  readonly contextLimit?: number;
}

export function convertLongMemEvalToIngestEvents(record: LongMemEvalRecord): {
  readonly namespace: Namespace;
  readonly events: IngestEventInput[];
  readonly keyByEventIndex: string[];
} {
  const namespace = normalizeNamespace(record.namespace ?? `longmemeval:${record.questionId}`);
  const events: IngestEventInput[] = [];
  const keyByEventIndex: string[] = [];

  for (const session of record.sessions) {
    const baseMs = parseBenchmarkTimestamp(session.timestampIso, `session ${session.sessionId}`);
    for (let msgIdx = 0; msgIdx < session.messages.length; msgIdx += 1) {
      const msg = session.messages[msgIdx]!;
      const ts = baseMs + msgIdx * 1000;
      const key = `${session.sessionId}#${msgIdx}`;
      keyByEventIndex.push(key);

      events.push({
        sourceId: `longmemeval:${record.questionId}`,
        category: "conversation",
        namespace,
        accessTier: "full",
        externalObject: key,
        versionStamp: `v1:${ts}`,
        originClass: msg.role === "user" ? "owner" : msg.role === "system" ? "system" : "direct",
        channelKind: msg.role === "system" ? "system_notice" : "human",
        actorId: msg.speaker ?? msg.role,
        actorName: msg.speaker ?? msg.role,
        threadKey: session.sessionId,
        title: `${session.sessionId} message ${msgIdx + 1}`,
        locator: `longmemeval://${record.questionId}/${session.sessionId}/${msgIdx}`,
        text: msg.content,
        metadata: {
          questionId: record.questionId,
          sessionId: session.sessionId,
          messageIndex: msgIdx,
          role: msg.role,
        },
        occurredAt: ts,
        observedAt: ts,
      });
    }
  }
  return { namespace, events, keyByEventIndex };
}

function queryValidFactsAt(
  memory: LoomerMemory,
  namespace: Namespace,
  atMs: number,
  knownAtMs: number,
  external: boolean
): FactRow[] {
  return memory.db.driver
    .prepare(
      `SELECT * FROM narrative_facts
       WHERE domain = ? AND created_at <= ? AND (recorded_until IS NULL OR recorded_until > ?)
         AND valid_from <= ? AND (invalid_at IS NULL OR invalid_at > ?)
       ORDER BY valid_from DESC, created_at DESC`
    )
    .all<FactRow>(namespace, knownAtMs, knownAtMs, atMs, atMs)
    .filter((row) =>
      isVisible(memory.db.driver, row.citations_json, {
        domain: namespace,
        external,
        knownAt: knownAtMs,
      })
    );
}

export function defaultLongMemEvalAnswerer(input: LongMemEvalAnswererInput): LongMemEvalPredictedAnswer {
  const { record, compiledContext, activeFactsAtQuery } = input;
  const queryTokens = new Set(tokenizeQaAnswer(record.question));
  const scoreText = (text: string): number => {
    const toks = tokenizeQaAnswer(text);
    if (toks.length === 0 || queryTokens.size === 0) return 0;
    return (
      toks.filter((t) => queryTokens.has(t)).length / Math.max(1, Math.min(queryTokens.size, toks.length))
    );
  };

  if (activeFactsAtQuery.length > 0) {
    const rankedFacts = [...activeFactsAtQuery].sort((a, b) => {
      const diff = scoreText(`${b.topic_key} ${b.narrative}`) - scoreText(`${a.topic_key} ${a.narrative}`);
      return Math.abs(diff) > 1e-6 ? diff : b.valid_from - a.valid_from;
    });
    const best = rankedFacts[0]!;
    if (scoreText(`${best.topic_key} ${best.narrative}`) > 0) {
      return { answer: best.narrative, abstained: false };
    }
  }
  if (compiledContext.originals.length > 0) {
    const top = compiledContext.originals[0]!;
    if (scoreText(top.original.raw_text) >= 0.3) {
      return { answer: top.excerpt ?? top.original.raw_text, abstained: false };
    }
  }
  return { answer: DEFAULT_ABSTENTION_ANSWER, abstained: true };
}

function answerMatchesExpected(predicted: string, expected: string): boolean {
  const normPred = normalizeQaAnswer(predicted);
  const normExp = normalizeQaAnswer(expected);
  return (
    Boolean(normExp) &&
    (normPred === normExp || normPred.includes(normExp) || computeTokenF1(predicted, expected) >= 0.7)
  );
}

function answerLeaksStale(predicted: string, staleAnswers?: readonly string[]): boolean {
  if (!staleAnswers?.length) return false;
  const normPred = normalizeQaAnswer(predicted);
  return staleAnswers.some((stale) => {
    const normStale = normalizeQaAnswer(stale);
    return normStale.length > 0 && normPred.includes(normStale);
  });
}

export async function runLongMemEvalBenchmark(
  records: readonly LongMemEvalRecord[],
  options: LongMemEvalBridgeOptions = {}
): Promise<LongMemEvalBenchmarkReport> {
  const answerer = options.answerer ?? defaultLongMemEvalAnswerer;
  const results: LongMemEvalRecordScore[] = [];
  let totalConflictNumerator = 0;
  let totalConflictDenominator = 0;

  for (const record of records) {
    const { namespace, events, keyByEventIndex } = convertLongMemEvalToIngestEvents(record);
    const questionMs = parseBenchmarkTimestamp(
      record.questionTimestampIso,
      `questionTimestampIso ${record.questionId}`
    );
    const queryAtMs = record.queryAtIso
      ? parseBenchmarkTimestamp(record.queryAtIso, `queryAtIso ${record.questionId}`)
      : questionMs;

    let clockMs = events.reduce((min, ev) => Math.min(min, ev.observedAt ?? questionMs), questionMs);
    const memory = createLoomerMemory({
      dbPath: ":memory:",
      namespace,
      externalModel: options.externalModel ?? true,
      model: options.model,
      now: () => clockMs,
    });

    try {
      const originalIdByKey = new Map<string, string>();
      const originalByKey = new Map<string, OriginalRow>();
      for (let i = 0; i < events.length; i += 1) {
        const ev = events[i]!;
        clockMs = ev.observedAt ?? ev.occurredAt ?? clockMs;
        const oid = memory.ingest(ev).originalIds[0];
        const key = keyByEventIndex[i]!;
        if (oid) {
          originalIdByKey.set(key, oid);
          const row = memory.db.getOriginal(oid);
          if (row) originalByKey.set(key, row);
        }
      }

      if (record.factUpdates?.length) {
        const external = options.externalModel ?? true;
        for (const update of record.factUpdates) {
          const msgKey = `${update.sessionId}#${update.messageIndex}`;
          const orig = originalByKey.get(msgKey);
          if (!orig) {
            throw new LoomError("NOT_FOUND", `LongMemEval factUpdate references missing message "${msgKey}"`);
          }
          const validFromMs = update.validFromIso
            ? parseBenchmarkTimestamp(update.validFromIso, `factUpdate validFromIso (${msgKey})`)
            : orig.occurred_at;
          clockMs = Math.max(clockMs, orig.observed_at, validFromMs);

          const scope = new EvidenceScope(namespace, external);
          scope.markOriginalShown("O1", 0, orig, orig.raw_text);
          const op: MemoryOpWire = {
            op: "supersede",
            factKind: update.factKind ?? "decision",
            basisKind: "evidence",
            topicKey: update.topicKey,
            scopeTarget: update.scopeTarget ?? "*",
            supersessionKey: update.supersessionKey,
            narrative: update.narrative,
            validFrom: new Date(validFromMs).toISOString(),
            citations: [{ originalId: "O1", quote: update.quote }],
          };
          const ctx: MemoryExtractContext = {
            namespace,
            now: clockMs,
            originals: [orig],
            facts: [],
            shownOriginals: 1,
            shownFacts: 0,
            evidenceScope: scope,
          };
          memory.db.tx(() => commitMemoryOps(memory.db, ctx, [op]));
        }
      } else if (options.model) {
        clockMs = questionMs;
        await memory.extractFacts({ namespace, originalIds: [...originalIdByKey.values()] });
      }

      clockMs = questionMs;
      const conflictRatio = evaluateBiTemporalConflictRate(memory.db.driver, queryAtMs, namespace);
      totalConflictNumerator += conflictRatio.numerator;
      totalConflictDenominator += conflictRatio.denominator;

      const activeFactsAtQuery = queryValidFactsAt(
        memory,
        namespace,
        queryAtMs,
        questionMs,
        options.externalModel ?? true
      );
      const compiledContext = memory.compileContext(record.question, {
        namespace,
        at: queryAtMs,
        knownAt: questionMs,
        limit: options.contextLimit ?? 12,
        includeRelated: true,
      });

      const predicted = await answerer({ record, compiledContext, activeFactsAtQuery, memory });
      const abstained = Boolean(predicted.abstained);
      const shouldAbstain = record.shouldAbstain ?? record.taskType === "abstention";
      const leakedStaleAnswer = !abstained && answerLeaksStale(predicted.answer, record.staleAnswers);
      const accurate = shouldAbstain
        ? abstained || normalizeQaAnswer(predicted.answer) === DEFAULT_ABSTENTION_ANSWER
        : !abstained &&
          !leakedStaleAnswer &&
          conflictRatio.numerator === 0 &&
          answerMatchesExpected(predicted.answer, record.expectedAnswer);

      const finalPred = abstained ? DEFAULT_ABSTENTION_ANSWER : predicted.answer;
      const finalGold = shouldAbstain ? DEFAULT_ABSTENTION_ANSWER : record.expectedAnswer;
      results.push({
        questionId: record.questionId,
        taskType: record.taskType,
        predictedAnswer: finalPred,
        expectedAnswer: finalGold,
        abstained,
        accurate,
        leakedStaleAnswer,
        tokenF1: roundScore4(computeTokenF1(finalPred, finalGold)),
        biTemporalConflictRate: conflictRatio,
      });
    } finally {
      memory.close();
    }
  }

  const accuracyOf = (subset: readonly LongMemEvalRecordScore[]): number =>
    subset.length === 0 ? 0 : roundScore4(subset.filter((r) => r.accurate).length / subset.length);
  const safeDenom = Math.max(1, totalConflictDenominator);

  return {
    totalRecords: results.length,
    overallAccuracy: accuracyOf(results),
    knowledgeUpdateAccuracy: accuracyOf(results.filter((r) => r.taskType === "knowledge_update")),
    abstentionAccuracy: accuracyOf(results.filter((r) => r.taskType === "abstention")),
    temporalReasoningAccuracy: accuracyOf(results.filter((r) => r.taskType === "temporal_reasoning")),
    staleConflictCount: totalConflictNumerator,
    biTemporalConflictRate: {
      numerator: totalConflictNumerator,
      denominator: safeDenom,
      rate: totalConflictNumerator / safeDenom,
    },
    results,
  };
}

export class LongMemEvalBridge {
  private readonly options: LongMemEvalBridgeOptions;
  constructor(options: LongMemEvalBridgeOptions = {}) {
    this.options = options;
  }
  static toIngestEvents(record: LongMemEvalRecord) {
    return convertLongMemEvalToIngestEvents(record);
  }
  toIngestEvents(record: LongMemEvalRecord) {
    return convertLongMemEvalToIngestEvents(record);
  }
  run(records: readonly LongMemEvalRecord[]): Promise<LongMemEvalBenchmarkReport> {
    return runLongMemEvalBenchmark(records, this.options);
  }
}
