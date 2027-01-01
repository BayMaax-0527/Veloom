import { LoomError } from "../ldce/Index.js";
import {
  type CompiledMemoryContext,
  createLoomerMemory,
  type IngestEventInput,
  type LoomerMemory,
  type LoomerModelInput,
} from "../memory/Index.js";
import { type Namespace, normalizeNamespace, type OriginClass } from "../storage/Index.js";

const ENGLISH_ARTICLES = new Set(["a", "an", "the"]);
const wordSegmenter = new Intl.Segmenter("en", { granularity: "word" });

function isCjkCodePoint(cp: number): boolean {
  return (cp >= 0x3400 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff);
}

export function normalizeQaAnswer(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function tokenizeQaAnswer(text: string): string[] {
  const normalized = normalizeQaAnswer(text);
  if (!normalized) return [];
  const tokens: string[] = [];
  for (const seg of wordSegmenter.segment(normalized)) {
    if (!seg.isWordLike) continue;
    const raw = seg.segment.trim();
    if (!raw) continue;
    let hasCjk = false;
    for (const ch of raw) {
      if (isCjkCodePoint(ch.codePointAt(0) ?? 0)) {
        hasCjk = true;
        break;
      }
    }
    if (hasCjk) {
      for (const ch of raw) if (ch.trim()) tokens.push(ch);
    } else if (!ENGLISH_ARTICLES.has(raw)) {
      tokens.push(raw);
    }
  }
  return tokens;
}

export function computeExactMatch(predicted: string, gold: string): number {
  return normalizeQaAnswer(predicted) === normalizeQaAnswer(gold) ? 1 : 0;
}

export function computeTokenF1(predicted: string, gold: string): number {
  const predTokens = tokenizeQaAnswer(predicted);
  const goldTokens = tokenizeQaAnswer(gold);
  if (predTokens.length === 0 && goldTokens.length === 0) return 1;
  if (predTokens.length === 0 || goldTokens.length === 0) return 0;

  const goldCounts = new Map<string, number>();
  for (const tok of goldTokens) goldCounts.set(tok, (goldCounts.get(tok) ?? 0) + 1);

  let overlap = 0;
  for (const tok of predTokens) {
    const remaining = goldCounts.get(tok) ?? 0;
    if (remaining > 0) {
      overlap += 1;
      goldCounts.set(tok, remaining - 1);
    }
  }
  if (overlap === 0) return 0;
  const precision = overlap / predTokens.length;
  const recall = overlap / goldTokens.length;
  return (2 * precision * recall) / (precision + recall);
}

export function computeEvidenceCitationRecall(
  citedIds: readonly string[],
  goldEvidenceIds: readonly string[]
): number {
  const uniqueGold = [...new Set(goldEvidenceIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueGold.length === 0) return 1;
  const citedSet = new Set(citedIds.map((id) => id.trim()).filter(Boolean));
  return uniqueGold.filter((id) => citedSet.has(id)).length / uniqueGold.length;
}

export function parseBenchmarkTimestamp(iso: string, label: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new LoomError("INVALID_TIMESTAMP", `Invalid ${label} timestamp: "${iso}"`);
  }
  return ms;
}

export const roundScore4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export const LOCOMO_CATEGORIES = ["single_hop", "multi_hop", "temporal", "adversarial"] as const;
export type LoCoMoCategory = (typeof LOCOMO_CATEGORIES)[number];
export const DEFAULT_ABSTENTION_ANSWER = "unanswerable";

export interface LoCoMoTurn {
  readonly dialogId: string;
  readonly speaker: string;
  readonly text: string;
  readonly timestampIso?: string;
  readonly originClass?: OriginClass;
}

export interface LoCoMoSession {
  readonly sessionId: string;
  readonly timestampIso: string;
  readonly turns: readonly LoCoMoTurn[];
}

export interface LoCoMoQuestion {
  readonly questionId: string;
  readonly category: LoCoMoCategory;
  readonly question: string;
  readonly answer: string;
  readonly evidenceDialogIds: readonly string[];
  readonly unanswerable?: boolean;
  readonly atIso?: string;
}

export interface LoCoMoConversationFixture {
  readonly conversationId: string;
  readonly namespace?: Namespace;
  readonly principalSpeaker?: string;
  readonly sessions: readonly LoCoMoSession[];
  readonly qa: readonly LoCoMoQuestion[];
}

export interface LoCoMoPredictedAnswer {
  readonly answer: string;
  readonly citedDialogIds?: readonly string[];
  readonly citedOriginalIds?: readonly string[];
  readonly abstained?: boolean;
}

export interface LoCoMoAnswererInput {
  readonly fixture: LoCoMoConversationFixture;
  readonly question: LoCoMoQuestion;
  readonly compiledContext: CompiledMemoryContext;
  readonly memory: LoomerMemory;
  readonly dialogIdByOriginalId: ReadonlyMap<string, string>;
}

export type LoCoMoAnswerer = (
  input: LoCoMoAnswererInput
) => LoCoMoPredictedAnswer | Promise<LoCoMoPredictedAnswer>;

export interface LoCoMoQuestionScore {
  readonly conversationId: string;
  readonly questionId: string;
  readonly category: LoCoMoCategory;
  readonly predictedAnswer: string;
  readonly goldAnswer: string;
  readonly citedDialogIds: readonly string[];
  readonly goldEvidenceDialogIds: readonly string[];
  readonly exactMatch: number;
  readonly tokenF1: number;
  readonly citationRecall: number;
}

export interface LoCoMoCategorySummary {
  readonly count: number;
  readonly exactMatch: number;
  readonly tokenF1: number;
  readonly citationRecall: number;
}

export interface LoCoMoBenchmarkReport {
  readonly overall: LoCoMoCategorySummary;
  readonly byCategory: Record<LoCoMoCategory, LoCoMoCategorySummary>;
  readonly results: readonly LoCoMoQuestionScore[];
}

export interface LoCoMoBridgeOptions {
  readonly answerer?: LoCoMoAnswerer;
  readonly contextLimit?: number;
  readonly externalModel?: boolean;
  readonly model?: LoomerModelInput;
}

export function convertLoCoMoToIngestEvents(fixture: LoCoMoConversationFixture): {
  readonly namespace: Namespace;
  readonly events: IngestEventInput[];
  readonly dialogIdByExternalObject: Map<string, string>;
} {
  const namespace = normalizeNamespace(fixture.namespace ?? `locomo:${fixture.conversationId}`);
  const events: IngestEventInput[] = [];
  const dialogIdByExternalObject = new Map<string, string>();
  const principalNorm = fixture.principalSpeaker?.trim().toLowerCase();

  for (const session of fixture.sessions) {
    const sessionMs = parseBenchmarkTimestamp(session.timestampIso, `session ${session.sessionId}`);
    for (let idx = 0; idx < session.turns.length; idx += 1) {
      const turn = session.turns[idx]!;
      const turnMs = turn.timestampIso
        ? parseBenchmarkTimestamp(turn.timestampIso, `turn ${turn.dialogId}`)
        : sessionMs + idx * 1000;
      const externalObject = `${session.sessionId}:${turn.dialogId}`;
      const isPrincipal = Boolean(principalNorm) && turn.speaker.trim().toLowerCase() === principalNorm;
      dialogIdByExternalObject.set(externalObject, turn.dialogId);

      events.push({
        sourceId: `locomo:${fixture.conversationId}`,
        category: "conversation",
        namespace,
        accessTier: "full",
        externalObject,
        versionStamp: `v1:${turnMs}`,
        originClass: turn.originClass ?? (isPrincipal ? "owner" : "direct"),
        channelKind: "human",
        actorId: turn.speaker.toLowerCase().replace(/\s+/g, "_"),
        actorName: turn.speaker,
        threadKey: session.sessionId,
        title: `${session.sessionId} (${turn.dialogId})`,
        locator: `locomo://${fixture.conversationId}/${session.sessionId}/${turn.dialogId}`,
        text: `${turn.speaker}: ${turn.text}`,
        metadata: {
          conversationId: fixture.conversationId,
          sessionId: session.sessionId,
          dialogId: turn.dialogId,
        },
        occurredAt: turnMs,
        observedAt: turnMs,
      });
    }
  }
  return { namespace, events, dialogIdByExternalObject };
}

export function defaultLoCoMoAnswerer(input: LoCoMoAnswererInput): LoCoMoPredictedAnswer {
  const { compiledContext, dialogIdByOriginalId, question } = input;
  const citedDialogIds = [
    ...new Set(
      compiledContext.originals
        .map((item) => dialogIdByOriginalId.get(item.original.original_id))
        .filter((id): id is string => Boolean(id))
    ),
  ];

  const topOriginals = compiledContext.originals;
  if (topOriginals.length === 0 && compiledContext.facts.length === 0) {
    return { answer: DEFAULT_ABSTENTION_ANSWER, citedDialogIds: [], abstained: true };
  }

  // Uniform relevance gate without leaking ground-truth question.category labels.
  if (compiledContext.facts.length === 0) {
    const queryTokens = new Set(tokenizeQaAnswer(question.question));
    const bestOverlap = topOriginals.reduce((best, item) => {
      const toks = tokenizeQaAnswer(item.original.raw_text);
      const overlap = toks.filter((t) => queryTokens.has(t)).length;
      return Math.max(best, queryTokens.size > 0 ? overlap / queryTokens.size : 0);
    }, 0);
    if (bestOverlap < 0.35) {
      return { answer: DEFAULT_ABSTENTION_ANSWER, citedDialogIds, abstained: true };
    }
  }

  const primaryText =
    compiledContext.facts[0]?.narrative ??
    topOriginals[0]?.excerpt ??
    topOriginals[0]?.original.raw_text ??
    DEFAULT_ABSTENTION_ANSWER;
  return {
    answer: primaryText,
    citedDialogIds,
    citedOriginalIds: topOriginals.map((o) => o.original.original_id),
    abstained: false,
  };
}

function summarizeLoCoMoScores(items: readonly LoCoMoQuestionScore[]): LoCoMoCategorySummary {
  if (items.length === 0) return { count: 0, exactMatch: 0, tokenF1: 0, citationRecall: 0 };
  const n = items.length;
  return {
    count: n,
    exactMatch: roundScore4(items.reduce((s, x) => s + x.exactMatch, 0) / n),
    tokenF1: roundScore4(items.reduce((s, x) => s + x.tokenF1, 0) / n),
    citationRecall: roundScore4(items.reduce((s, x) => s + x.citationRecall, 0) / n),
  };
}

export async function runLoCoMoBenchmark(
  fixtures: readonly LoCoMoConversationFixture[],
  options: LoCoMoBridgeOptions = {}
): Promise<LoCoMoBenchmarkReport> {
  const answerer = options.answerer ?? defaultLoCoMoAnswerer;
  const results: LoCoMoQuestionScore[] = [];

  for (const fixture of fixtures) {
    const { namespace, events, dialogIdByExternalObject } = convertLoCoMoToIngestEvents(fixture);
    const maxEventTs = events.reduce(
      (max, ev) => Math.max(max, ev.observedAt ?? ev.occurredAt ?? 0),
      Date.now()
    );
    const memory = createLoomerMemory({
      dbPath: ":memory:",
      namespace,
      principal: fixture.principalSpeaker,
      externalModel: options.externalModel ?? true,
      model: options.model,
      now: () => maxEventTs,
    });

    try {
      const batch = memory.ingest(events);
      const dialogIdByOriginalId = new Map<string, string>();
      for (let i = 0; i < events.length; i += 1) {
        const oid = batch.originalIds[i];
        const dialogId = dialogIdByExternalObject.get(events[i]!.externalObject);
        if (oid && dialogId) dialogIdByOriginalId.set(oid, dialogId);
      }
      if (options.model) await memory.extractFacts({ namespace, originalIds: batch.originalIds });

      for (const question of fixture.qa) {
        const atMs = question.atIso
          ? parseBenchmarkTimestamp(question.atIso, `question ${question.questionId}`)
          : maxEventTs;
        const compiledContext = memory.compileContext(question.question, {
          namespace,
          at: atMs,
          knownAt: maxEventTs,
          limit: options.contextLimit ?? 12,
          includeRelated: true,
        });
        const predicted = await answerer({
          fixture,
          question,
          compiledContext,
          memory,
          dialogIdByOriginalId,
        });

        const resolvedCited = new Set<string>(predicted.citedDialogIds ?? []);
        for (const oid of predicted.citedOriginalIds ?? []) {
          const dialogId = dialogIdByOriginalId.get(oid);
          if (dialogId) resolvedCited.add(dialogId);
        }
        if (resolvedCited.size === 0 && predicted.citedDialogIds === undefined) {
          for (const item of compiledContext.originals) {
            const dialogId = dialogIdByOriginalId.get(item.original.original_id);
            if (dialogId) resolvedCited.add(dialogId);
          }
        }

        const citedDialogIds = [...resolvedCited];
        const predictedAnswer = predicted.abstained ? DEFAULT_ABSTENTION_ANSWER : predicted.answer;
        const goldAnswer = question.unanswerable ? DEFAULT_ABSTENTION_ANSWER : question.answer;
        results.push({
          conversationId: fixture.conversationId,
          questionId: question.questionId,
          category: question.category,
          predictedAnswer,
          goldAnswer,
          citedDialogIds,
          goldEvidenceDialogIds: [...question.evidenceDialogIds],
          exactMatch: computeExactMatch(predictedAnswer, goldAnswer),
          tokenF1: roundScore4(computeTokenF1(predictedAnswer, goldAnswer)),
          citationRecall: roundScore4(
            computeEvidenceCitationRecall(citedDialogIds, question.evidenceDialogIds)
          ),
        });
      }
    } finally {
      memory.close();
    }
  }

  return {
    overall: summarizeLoCoMoScores(results),
    byCategory: {
      single_hop: summarizeLoCoMoScores(results.filter((r) => r.category === "single_hop")),
      multi_hop: summarizeLoCoMoScores(results.filter((r) => r.category === "multi_hop")),
      temporal: summarizeLoCoMoScores(results.filter((r) => r.category === "temporal")),
      adversarial: summarizeLoCoMoScores(results.filter((r) => r.category === "adversarial")),
    },
    results,
  };
}

export class LoCoMoBridge {
  private readonly options: LoCoMoBridgeOptions;
  constructor(options: LoCoMoBridgeOptions = {}) {
    this.options = options;
  }
  static toIngestEvents(fixture: LoCoMoConversationFixture) {
    return convertLoCoMoToIngestEvents(fixture);
  }
  toIngestEvents(fixture: LoCoMoConversationFixture) {
    return convertLoCoMoToIngestEvents(fixture);
  }
  run(fixtures: readonly LoCoMoConversationFixture[]): Promise<LoCoMoBenchmarkReport> {
    return runLoCoMoBenchmark(fixtures, this.options);
  }
}
