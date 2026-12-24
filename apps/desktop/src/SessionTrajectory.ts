import type {
  MessageRecord,
  SessionRuntimeStats,
  SessionTrajectorySummary,
  TimelineBlock,
  TurnOutlineEntry,
  TurnOutlineTokens,
} from "@veloom/shared/Types.js";
import type { SessionUsageEventRow } from "./DatabaseUsage.js";
import { FAILED_USER_TURN_BLOCK_ID } from "./ConversationHistory.js";

const PROMPT_PREVIEW_MAX_LEN = 160;
const REPLY_PREVIEW_MAX_LEN = 200;

const SESSION_MENTION_RE = /@\[([^\]]+)\]\(veloom-session:[A-Za-z0-9_:-]+\)/g;

function collapsePreview(raw: string, maxLen: number): string {
  const formatted = raw.replace(SESSION_MENTION_RE, "@$1");
  const flat = formatted.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat;
}

function extractReplyPreview(assistants: readonly MessageRecord[]): string {
  for (let i = assistants.length - 1; i >= 0; i -= 1) {
    const msg = assistants[i]!;
    if (msg.content.trim()) {
      return collapsePreview(msg.content, REPLY_PREVIEW_MAX_LEN);
    }
    const textFromBlocks = (msg.blocks ?? [])
      .filter((b): b is Extract<TimelineBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join(" ");
    if (textFromBlocks.trim()) {
      return collapsePreview(textFromBlocks, REPLY_PREVIEW_MAX_LEN);
    }
  }
  return "";
}

function countToolsAndErrors(
  userMsg: MessageRecord,
  assistants: readonly MessageRecord[]
): { toolCount: number; errorCount: number } {
  let toolCount = 0;
  let errorCount = 0;

  if (userMsg.blocks?.some((b) => b.id === FAILED_USER_TURN_BLOCK_ID)) {
    errorCount += 1;
  }

  for (const msg of assistants) {
    const blocks = msg.blocks ?? [];
    const toolBlocks = blocks.filter((b): b is Extract<TimelineBlock, { type: "tool" }> => b.type === "tool");
    if (toolBlocks.length > 0) {
      toolCount += toolBlocks.length;
      for (const blk of toolBlocks) {
        if (blk.tool.status === "failed") errorCount += 1;
      }
    } else if (msg.toolCalls?.length) {
      toolCount += msg.toolCalls.length;
      for (const call of msg.toolCalls) {
        if (call.status === "failed") errorCount += 1;
      }
    }
    for (const blk of blocks) {
      if (blk.type === "notice" && blk.severity === "error") {
        errorCount += 1;
      }
    }
  }

  return { toolCount, errorCount };
}

function addCostToBucket(
  target: Record<string, number>,
  compensation: Record<string, number>,
  currency: string,
  amount: number
): void {
  if (!/^[A-Z]{3}$/.test(currency) || !Number.isFinite(amount) || amount < 0) return;
  const prev = target[currency] ?? 0;
  const adjusted = amount - (compensation[currency] ?? 0);
  const next = prev + adjusted;
  target[currency] = next;
  compensation[currency] = next - prev - adjusted;
}

function addUsageEventCosts(
  target: Record<string, number>,
  compensation: Record<string, number>,
  event: SessionUsageEventRow
): void {
  if (event.costAmount !== null && event.costCurrency) {
    addCostToBucket(target, compensation, event.costCurrency, event.costAmount);
  }
  for (const [currency, amount] of Object.entries(event.charges ?? {})) {
    addCostToBucket(target, compensation, currency.toUpperCase(), amount);
  }
}

function roundCurrencyMap(raw: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const currency of Object.keys(raw).sort()) {
    const val = raw[currency]!;
    out[currency] = Math.round(val * 1_000_000) / 1_000_000;
  }
  return out;
}

interface RawTurnGroup {
  turnIndex: number;
  user: MessageRecord;
  assistants: MessageRecord[];
  startedMs: number;
  nextUserMs: number;
}

function groupMessagesIntoTurns(messages: readonly MessageRecord[]): RawTurnGroup[] {
  const turns: RawTurnGroup[] = [];
  let current: RawTurnGroup | null = null;

  for (const msg of messages) {
    if (msg.role === "user") {
      const startedMs = Date.parse(msg.createdAt);
      if (current) {
        current.nextUserMs = Number.isFinite(startedMs) ? startedMs : Number.POSITIVE_INFINITY;
      }
      current = {
        turnIndex: turns.length + 1,
        user: msg,
        assistants: [],
        startedMs: Number.isFinite(startedMs) ? startedMs : 0,
        nextUserMs: Number.POSITIVE_INFINITY,
      };
      turns.push(current);
    } else if (msg.role === "assistant" && current) {
      current.assistants.push(msg);
    }
  }

  return turns;
}

/**
 * Pure deterministic fold over existing SQLite `messages` + `usage_events`/`usage_breakdowns`.
 * Zero new SQLite tables required.
 */
export function buildSessionTrajectory(
  sessionId: string,
  messages: readonly MessageRecord[],
  usageEvents: readonly SessionUsageEventRow[],
  nowMs = Date.now()
): SessionTrajectorySummary {
  const rawTurns = groupMessagesIntoTurns(messages);
  const turnUsageBuckets: SessionUsageEventRow[][] = rawTurns.map(() => []);
  const unmatchedEvents: SessionUsageEventRow[] = [];

  const firstTurnStartMs = rawTurns.length > 0 ? rawTurns[0]!.startedMs : Number.NaN;
  for (const ev of usageEvents) {
    const evMs = Date.parse(ev.createdAt);
    let assignedIndex = -1;
    if (Number.isFinite(evMs) && rawTurns.length > 0) {
      if (Number.isFinite(firstTurnStartMs) && firstTurnStartMs > 0 && evMs < firstTurnStartMs) {
        continue;
      }
      for (let i = 0; i < rawTurns.length; i += 1) {
        const turn = rawTurns[i]!;
        if (evMs >= turn.startedMs && evMs < turn.nextUserMs) {
          assignedIndex = i;
          break;
        }
      }
    }
    if (assignedIndex >= 0) {
      turnUsageBuckets[assignedIndex]!.push(ev);
    } else {
      unmatchedEvents.push(ev);
    }
  }

  // Deterministic positional fallback for events whose timestamps fell outside window bounds
  if (unmatchedEvents.length > 0 && rawTurns.length > 0) {
    let cursor = 0;
    for (const ev of unmatchedEvents) {
      while (cursor < rawTurns.length - 1 && turnUsageBuckets[cursor]!.length > 0) {
        cursor += 1;
      }
      turnUsageBuckets[cursor]!.push(ev);
      if (cursor < rawTurns.length - 1) cursor += 1;
    }
  }

  const totalCosts: Record<string, number> = Object.create(null);
  const totalCostComp: Record<string, number> = Object.create(null);

  let totalToolCalls = 0;
  let totalErrors = 0;
  let totalDurationMs = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalThoughtTokens = 0;
  let totalCachedTokens = 0;
  let totalTokens = 0;

  const turns: TurnOutlineEntry[] = rawTurns.map((group, idx) => {
    const events = turnUsageBuckets[idx] ?? [];
    const { toolCount, errorCount } = countToolsAndErrors(group.user, group.assistants);
    totalToolCalls += toolCount;
    totalErrors += errorCount;

    const tokens: TurnOutlineTokens = { input: 0, output: 0, thought: 0, cached: 0, total: 0 };
    const turnCosts: Record<string, number> = Object.create(null);
    const turnCostComp: Record<string, number> = Object.create(null);
    let usageDurationMs = 0;

    for (const ev of events) {
      tokens.input += ev.inputTokens;
      tokens.output += ev.outputTokens;
      tokens.thought += ev.thoughtTokens;
      tokens.cached += ev.cachedTokens;
      tokens.total += ev.totalTokens;
      usageDurationMs += ev.durationMs;
      addUsageEventCosts(turnCosts, turnCostComp, ev);
    }

    const lastAssistant = group.assistants[group.assistants.length - 1];
    const finishedMs = lastAssistant ? Date.parse(lastAssistant.createdAt) : Number.NaN;
    const timestampDeltaMs =
      Number.isFinite(finishedMs) && Number.isFinite(group.startedMs) && finishedMs >= group.startedMs
        ? Math.round(finishedMs - group.startedMs)
        : 0;
    const durationMs = usageDurationMs > 0 ? usageDurationMs : timestampDeltaMs;
    totalDurationMs += durationMs;

    const roundedTurnCosts = roundCurrencyMap(turnCosts);

    return {
      turnIndex: group.turnIndex,
      userMessageId: group.user.id,
      ...(lastAssistant ? { assistantMessageId: lastAssistant.id } : {}),
      promptPreview: collapsePreview(group.user.content, PROMPT_PREVIEW_MAX_LEN),
      replyPreview: extractReplyPreview(group.assistants),
      toolCount,
      errorCount,
      startedAt: group.user.createdAt,
      ...(lastAssistant ? { finishedAt: lastAssistant.createdAt } : {}),
      durationMs,
      tokens,
      ...(Object.keys(roundedTurnCosts).length > 0 ? { costsByCurrency: roundedTurnCosts } : {}),
    };
  });

  // Fold 100% of session usage events into session totals (even if messages were compacted or empty).
  for (const ev of usageEvents) {
    totalInputTokens += ev.inputTokens;
    totalOutputTokens += ev.outputTokens;
    totalThoughtTokens += ev.thoughtTokens;
    totalCachedTokens += ev.cachedTokens;
    totalTokens += ev.totalTokens;
    addUsageEventCosts(totalCosts, totalCostComp, ev);
  }
  if (rawTurns.length === 0 && usageEvents.length > 0) {
    totalDurationMs = usageEvents.reduce((sum, ev) => sum + ev.durationMs, 0);
  }

  const stats: SessionRuntimeStats = {
    sessionId,
    totalTurns: turns.length,
    totalToolCalls,
    totalErrors,
    totalDurationMs,
    avgTurnMs: turns.length > 0 ? Math.round(totalDurationMs / turns.length) : 0,
    totalInputTokens,
    totalOutputTokens,
    totalThoughtTokens,
    totalCachedTokens,
    totalTokens,
    costsByCurrency: roundCurrencyMap(totalCosts),
  };

  return {
    sessionId,
    turns,
    stats,
    generatedAt: nowMs,
  };
}
