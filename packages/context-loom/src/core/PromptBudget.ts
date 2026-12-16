import { isContextOverflowError } from "../../../shared/src/LlmResilience.js";
import { date } from "./Contracts.js";
import type { Observation } from "./Evidence.js";

const DAY_MS = 86_400_000;

/** Generous input safety bound (chars) for worker memory and IPC framing; smaller model windows recover reactively. */
export const MAX_PROMPT_INPUT_CHARS = 240_000;
/** Lower bound when reactively shrinking S2/S3 payloads after a context-window overflow. */
export const MIN_COMPACT_INPUT_CHARS = 6_000;
/** Headroom reserved for user memory corrections appended after matter serialization. */
export const MEMORY_CORRECTION_HEADROOM_CHARS = 4_000;

export const COMPACTION_NOTICE =
  "注：因当前事项记录较多，已保留全部关键请求、决定、变更、本人修订及各原件代表事实，部分较早背景明细已折叠；事实编号 n 保持原始编号不变，refs 仅使用本次列出的编号。";

const OVERFLOW_PHRASES = ["超出所选模型上下文上限", "超出单次处理范围", "HTTP 413"] as const;

const TRUNCATION_PHRASES = ["模型输出截断"] as const;

const TIMEOUT_PHRASES = ["模型单次响应超时", "空闲超时", "响应超时"] as const;

const HIGH_THOUGHT_LEVEL_RE = /^(?:high|max|xhigh|extra[_-]?high|very[_-]?high|extended)$/i;

export function isHighThoughtLevel(level?: string | null): boolean {
  if (!level) return false;
  return HIGH_THOUGHT_LEVEL_RE.test(level.trim());
}

export function isContextOverflowMessage(reason: string): boolean {
  if (!reason) return false;
  return OVERFLOW_PHRASES.some((phrase) => reason.includes(phrase)) || isContextOverflowError(reason);
}

export function isOutputTruncationMessage(reason: string): boolean {
  if (!reason) return false;
  return TRUNCATION_PHRASES.some((phrase) => reason.includes(phrase));
}

export function isCallTimeoutMessage(reason: string): boolean {
  if (!reason) return false;
  return (
    TIMEOUT_PHRASES.some((phrase) => reason.includes(phrase)) ||
    /aborted due to timeout|timed out|TimeoutError/i.test(reason)
  );
}

export function isSplittableBatchError(reason: string): boolean {
  return (
    isContextOverflowMessage(reason) || isOutputTruncationMessage(reason) || isCallTimeoutMessage(reason)
  );
}

export interface CompactableFactItem {
  n: number;
  source: string;
  doc: string;
  title: string;
  scope: string[];
  when: string;
  delivery?: string;
  kind: string;
  subject: string;
  attribute: string;
  value: string;
  quote: string;
  status: string;
}

export interface CompactableReading {
  text: string;
  facts: number[];
  aggregate: boolean;
}

export interface CompactableMaterial {
  topic: string;
  period: string;
  group: string;
  me: string;
  readings?: CompactableReading[];
  backupHistory?: Array<{ asOf: string; recordedAt: string; text: string }>;
  notes: string[];
  decisions: string[];
  facts: CompactableFactItem[];
  historyCheck?: unknown;
  omittedBackgroundFacts?: number;
  [extra: string]: unknown;
}

const HIGH_SIGNAL_KINDS = new Set(["request", "decision", "correction", "change", "open", "appointment"]);

function shortenQuoteAroundValue(quote: string, value: string, maxLen: number): string {
  if (quote.length <= maxLen) return quote;
  const idx = value ? quote.indexOf(value) : -1;
  if (idx < 0) return quote.slice(0, maxLen - 1) + "…";
  const half = Math.max(16, Math.floor((maxLen - value.length) / 2));
  const start = Math.max(0, idx - half);
  const end = Math.min(quote.length, start + maxLen - 2);
  const adjustedStart = Math.max(0, end - (maxLen - 2));
  const prefix = adjustedStart > 0 ? "…" : "";
  const suffix = end < quote.length ? "…" : "";
  return prefix + quote.slice(adjustedStart, end) + suffix;
}

/**
 * Progressively compact an S2/S3 matter payload to fit within `targetChars`,
 * strictly preserving original 1-based `n` indices, all pinned requests/user facts,
 * and at least one representative fact from every distinct source origin.
 */
export function compactMatterMaterial<T extends CompactableMaterial>(
  payload: T,
  observations: readonly Observation[],
  at: string,
  targetChars: number,
  pinnedIndices: ReadonlySet<number> = new Set()
): { payload: T; compacted: boolean } {
  if (JSON.stringify(payload).length <= targetChars) {
    return { payload, compacted: false };
  }

  const next: Record<string, unknown> = {
    ...payload,
    facts: payload.facts.map((item) => ({ ...item })),
    ...(payload.readings ? { readings: [...payload.readings] } : {}),
  };

  // Stage 1: drop optional historical backup hints first.
  if ("backupHistory" in next) {
    delete next.backupHistory;
    if (JSON.stringify(next).length <= targetChars) {
      return { payload: next as T, compacted: true };
    }
  }

  const cutoff = date(at) - 7 * DAY_MS;
  const obsByIndex = new Map<number, Observation>();
  for (let i = 0; i < observations.length; i += 1) {
    obsByIndex.set(i + 1, observations[i]!);
  }

  const isCritical = (item: CompactableFactItem): boolean => {
    if (pinnedIndices.has(item.n)) return true;
    const obs = obsByIndex.get(item.n);
    if (obs?.original.id.startsWith("hand:")) return true;
    return HIGH_SIGNAL_KINDS.has(item.kind);
  };

  // Stage 2: tighten verbose quotes & redundant scopes on older low-signal background facts.
  const tightenedFacts = (next.facts as CompactableFactItem[]).map((item) => {
    if (isCritical(item)) return item;
    const obs = obsByIndex.get(item.n);
    const recent = obs ? date(obs.original.when) > cutoff : false;
    if (recent && item.quote.length <= 220) return item;
    return {
      ...item,
      scope: [],
      quote: shortenQuoteAroundValue(item.quote, item.value, recent ? 200 : 120),
    };
  });
  next.facts = tightenedFacts;
  if (JSON.stringify(next).length <= targetChars) {
    return { payload: next as T, compacted: true };
  }

  // Stage 3: select priority facts while preserving original `n` and multi-origin coverage.
  const required = new Set<number>();
  for (const item of tightenedFacts) {
    if (pinnedIndices.has(item.n)) required.add(item.n);
    const obs = obsByIndex.get(item.n);
    if (obs?.original.id.startsWith("hand:")) required.add(item.n);
  }

  // Pin at least one newest representative per distinct non-hand origin so cross-origin links remain verifiable.
  const newestByOrigin = new Map<string, { n: number; when: number; critical: boolean }>();
  for (const item of tightenedFacts) {
    const obs = obsByIndex.get(item.n);
    if (!obs || obs.original.id.startsWith("hand:")) continue;
    const origin = obs.original.origin;
    const when = date(obs.original.when);
    const critical = isCritical(item);
    const current = newestByOrigin.get(origin);
    if (
      !current ||
      (critical && !current.critical) ||
      (critical === current.critical && when > current.when)
    ) {
      newestByOrigin.set(origin, { n: item.n, when, critical });
    }
  }
  for (const rep of newestByOrigin.values()) required.add(rep.n);

  const rankedOptional = tightenedFacts
    .filter((item) => !required.has(item.n))
    .sort((a, b) => {
      const aCrit = isCritical(a) ? 1 : 0;
      const bCrit = isCritical(b) ? 1 : 0;
      if (aCrit !== bCrit) return bCrit - aCrit;
      const aObs = obsByIndex.get(a.n);
      const bObs = obsByIndex.get(b.n);
      return (bObs ? date(bObs.original.when) : 0) - (aObs ? date(aObs.original.when) : 0) || b.n - a.n;
    });

  // Trim aggregate readings first if readings alone are huge.
  if (Array.isArray(next.readings) && (next.readings as CompactableReading[]).length > 0) {
    const readings = next.readings as CompactableReading[];
    const nonAggregate = readings.filter((r) => !r.aggregate);
    if (JSON.stringify({ ...next, facts: [] }).length > Math.floor(targetChars * 0.45)) {
      next.readings = nonAggregate.slice(0, 12);
    }
  }

  const keptSet = new Set<number>(required);
  const buildWith = (facts: CompactableFactItem[], omitted: number) => ({
    ...next,
    facts,
    ...(omitted > 0 ? { omittedBackgroundFacts: omitted } : {}),
  });

  const requiredFacts = tightenedFacts.filter((item) => keptSet.has(item.n));
  const baseBytes = JSON.stringify(buildWith(requiredFacts, rankedOptional.length)).length;
  let usedBytes = baseBytes;

  for (const candidate of rankedOptional) {
    const extra = JSON.stringify(candidate).length + 2;
    if (usedBytes + extra > targetChars) continue;
    keptSet.add(candidate.n);
    usedBytes += extra;
  }

  let selectedFacts = tightenedFacts.filter((item) => keptSet.has(item.n));
  let omitted = tightenedFacts.length - selectedFacts.length;
  let candidateObj = buildWith(selectedFacts, omitted);

  // Stage 4: if even required facts exceed a tiny model's budget, drop optional readings & shorten non-pinned quotes.
  if (JSON.stringify(candidateObj).length > targetChars) {
    if ("readings" in next) delete next.readings;
    selectedFacts = selectedFacts.map((item) =>
      pinnedIndices.has(item.n)
        ? item
        : {
            ...item,
            scope: [],
            quote: shortenQuoteAroundValue(item.quote, item.value, 96),
          }
    );
    candidateObj = buildWith(selectedFacts, omitted);
  }

  // Final guard if a matter has dozens of distinct origins exceeding an ultra-small budget:
  // keep all explicitly pinned indices and newest origin representatives that fit.
  if (JSON.stringify(candidateObj).length > targetChars && selectedFacts.length > pinnedIndices.size) {
    const pinnedOnly = selectedFacts.filter((item) => pinnedIndices.has(item.n));
    const extras = selectedFacts
      .filter((item) => !pinnedIndices.has(item.n))
      .sort((a, b) => {
        const aObs = obsByIndex.get(a.n);
        const bObs = obsByIndex.get(b.n);
        return (bObs ? date(bObs.original.when) : 0) - (aObs ? date(aObs.original.when) : 0) || b.n - a.n;
      });
    const finalSet = new Set<number>(pinnedOnly.map((item) => item.n));
    let running = JSON.stringify(buildWith(pinnedOnly, tightenedFacts.length - pinnedOnly.length)).length;
    for (const item of extras) {
      const extra = JSON.stringify(item).length + 2;
      if (running + extra > targetChars && finalSet.size > 0) continue;
      finalSet.add(item.n);
      running += extra;
    }
    selectedFacts = selectedFacts.filter((item) => finalSet.has(item.n));
    omitted = tightenedFacts.length - selectedFacts.length;
    candidateObj = buildWith(selectedFacts, omitted);
  }

  return { payload: candidateObj as T, compacted: true };
}
