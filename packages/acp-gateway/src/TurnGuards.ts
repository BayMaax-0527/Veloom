import { AsyncLocalStorage } from "node:async_hooks";
import type { ApiToolExecResult } from "./ApiClientStream.js";

export const TOOL_TIMEOUT_CODE = "TOOL_TIMEOUT";
export const DEFAULT_REPEAT_TOOL_THRESHOLDS = [3, 5, 8] as const;
export const DEFAULT_REPEAT_HARD_PAUSE_COUNT = 10;
export const DEFAULT_OSCILLATION_PAUSE_PAIRS = 5;
const DEFAULT_ARGUMENTS_PREVIEW_CHARS = 500;

export interface RepeatToolTrackerOptions {
  thresholds?: readonly number[];
  hardPauseCount?: number;
  oscillationPausePairs?: number;
  include?: readonly string[];
  exclude?: readonly string[];
  restartCountAfter?: readonly string[];
  argumentsPreviewChars?: number;
}

export interface RepeatToolObservation {
  toolName: string;
  args: unknown;
  isError?: boolean;
}

export interface RepeatToolReminder {
  count: number;
  level: "gentle" | "detailed";
  toolName: string;
  canonicalArgs: string;
  reminderText: string;
  hardPause?: boolean;
  pattern?: "repeat" | "oscillation";
}

export class ToolTimeoutError extends Error {
  readonly code = TOOL_TIMEOUT_CODE;
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Tool execution timed out after ${timeoutMs}ms`);
    this.name = "ToolTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

function sortJsonValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonValue(item, seen));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (record[key] !== undefined) {
      sorted[key] = sortJsonValue(record[key], seen);
    }
  }
  return sorted;
}

/**
 * Deterministic key-sorted canonical JSON serialization for tool argument comparison.
 */
export function canonicalizeJsonArgs(value: unknown): string {
  const serialized = JSON.stringify(sortJsonValue(value));
  return serialized === undefined ? "null" : serialized;
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  return new RegExp(`^${escaped.replaceAll("*", ".*")}$`);
}

function previewCanonicalArgs(canonical: string, maxChars: number): string {
  if (canonical.length <= maxChars) return canonical;
  return `${canonical.slice(0, maxChars)}… (+${canonical.length - maxChars} more chars)`;
}

function validateThresholds(values: readonly number[]): number[] {
  if (values.length === 0) {
    throw new Error("RepeatToolTracker: thresholds must not be empty");
  }
  for (const value of values) {
    if (!Number.isInteger(value) || value < 2) {
      throw new Error(`RepeatToolTracker: invalid threshold ${value} — must be an integer >= 2`);
    }
  }
  if (new Set(values).size !== values.length) {
    throw new Error("RepeatToolTracker: thresholds must not contain duplicates");
  }
  return [...values].sort((a, b) => a - b);
}

const GENTLE_REMINDER_BODY =
  "You are repeating the exact same tool call with identical arguments. " +
  "Carefully analyze the previous result before calling again: if the task is " +
  "not complete, try a different approach or different arguments instead of " +
  "repeating the call.";

function buildDetailedReminderBody(toolName: string, count: number, preview: string): string {
  return [
    "Repeated tool call detected:",
    `- tool: ${toolName}`,
    `- consecutive_calls: ${count}`,
    `- arguments: ${preview}`,
    "The repeated calls are not making progress. Do not call this tool with these exact arguments again. " +
      "Inspect the latest result and choose a different action, different arguments, or finish the task if enough evidence has been gathered.",
  ].join("\n");
}

/**
 * Advisory-only post-tool repeat detector across all tools.
 * Emits `<system_reminder>` escalations at configured counts (default 3, 5, 8)
 * and NEVER blocks, vetoes, or aborts tool execution.
 */
export class RepeatToolTracker {
  private readonly thresholds: number[];
  private readonly thresholdSet: Set<number>;
  private readonly hardPauseCount: number;
  private readonly oscillationPausePairs: number;
  private readonly includePatterns: RegExp[];
  private readonly excludePatterns: RegExp[];
  private readonly restartPatterns: RegExp[];
  private readonly argumentsPreviewChars: number;
  private chain: { key: string; toolName: string; count: number } | null = null;
  private recentCalls: Array<{ key: string; toolName: string }> = [];
  private oscillationPairs = 0;

  constructor(options: RepeatToolTrackerOptions = {}) {
    this.thresholds = validateThresholds(options.thresholds ?? DEFAULT_REPEAT_TOOL_THRESHOLDS);
    this.thresholdSet = new Set(this.thresholds);
    this.hardPauseCount = Math.max(
      this.thresholds[this.thresholds.length - 1] ?? DEFAULT_REPEAT_HARD_PAUSE_COUNT,
      Math.floor(options.hardPauseCount ?? DEFAULT_REPEAT_HARD_PAUSE_COUNT)
    );
    this.oscillationPausePairs = Math.max(
      2,
      Math.floor(options.oscillationPausePairs ?? DEFAULT_OSCILLATION_PAUSE_PAIRS)
    );
    this.includePatterns = (options.include ?? []).map(wildcardToRegExp);
    this.excludePatterns = (options.exclude ?? []).map(wildcardToRegExp);
    this.restartPatterns = (options.restartCountAfter ?? []).map(wildcardToRegExp);
    const previewChars = options.argumentsPreviewChars ?? DEFAULT_ARGUMENTS_PREVIEW_CHARS;
    if (!Number.isInteger(previewChars) || previewChars < 1) {
      throw new Error(`RepeatToolTracker: invalid argumentsPreviewChars ${previewChars}`);
    }
    this.argumentsPreviewChars = previewChars;
  }

  observe(observation: RepeatToolObservation): RepeatToolReminder | null {
    const { toolName, args, isError } = observation;
    if (!isError && this.restartPatterns.some((pattern) => pattern.test(toolName))) {
      this.reset();
      return null;
    }
    if (!this.isTracked(toolName)) {
      return null;
    }
    const canonicalArgs = canonicalizeJsonArgs(args);
    const key = JSON.stringify([toolName, canonicalArgs]);
    const count = this.chain && this.chain.key === key ? this.chain.count + 1 : 1;
    this.chain = { key, toolName, count };

    this.recentCalls.push({ key, toolName });
    if (this.recentCalls.length > 6) this.recentCalls.shift();

    if (count >= this.hardPauseCount || this.thresholdSet.has(count)) {
      const hardPause = count >= this.hardPauseCount;
      const level: "gentle" | "detailed" = count === this.thresholds[0] && !hardPause ? "gentle" : "detailed";
      const body =
        level === "gentle"
          ? GENTLE_REMINDER_BODY
          : buildDetailedReminderBody(
              toolName,
              count,
              previewCanonicalArgs(canonicalArgs, this.argumentsPreviewChars)
            );
      return {
        count,
        level,
        toolName,
        canonicalArgs,
        reminderText: `<system_reminder>\n${body}\n</system_reminder>`,
        hardPause,
        pattern: "repeat",
      };
    }

    // Detect 2-step oscillating loops: A -> B -> A -> B (with A !== B).
    const n = this.recentCalls.length;
    if (
      n >= 4 &&
      this.recentCalls[n - 1]!.key === this.recentCalls[n - 3]!.key &&
      this.recentCalls[n - 2]!.key === this.recentCalls[n - 4]!.key &&
      this.recentCalls[n - 1]!.key !== this.recentCalls[n - 2]!.key
    ) {
      this.oscillationPairs = this.oscillationPairs === 0 ? 2 : this.oscillationPairs + 0.5;
      const pairs = Math.floor(this.oscillationPairs);
      const isWholePair = Math.abs(this.oscillationPairs - pairs) < 0.01;
      if (isWholePair && (pairs === 2 || pairs === 3 || pairs >= this.oscillationPausePairs)) {
        const other = this.recentCalls[n - 2]!.toolName;
        const hardPause = pairs >= this.oscillationPausePairs;
        const body = [
          "Oscillating tool call loop detected:",
          `- cycle: ${other} <-> ${toolName}`,
          `- repeated_pairs: ${pairs}`,
          "Alternating between the same two calls is not making progress. Change strategy, inspect state, or stop and explain the blocker.",
        ].join("\n");
        return {
          count: pairs,
          level: pairs === 2 ? "gentle" : "detailed",
          toolName,
          canonicalArgs,
          reminderText: `<system_reminder>\n${body}\n</system_reminder>`,
          hardPause,
          pattern: "oscillation",
        };
      }
    } else if (n >= 4) {
      this.oscillationPairs = 0;
    }

    return null;
  }

  resetOnUserInput(): void {
    this.reset();
  }

  reset(): void {
    this.chain = null;
    this.recentCalls = [];
    this.oscillationPairs = 0;
  }

  getState(): { toolName: string; count: number } | null {
    return this.chain ? { toolName: this.chain.toolName, count: this.chain.count } : null;
  }

  private isTracked(toolName: string): boolean {
    if (this.includePatterns.length > 0 && !this.includePatterns.some((pattern) => pattern.test(toolName))) {
      return false;
    }
    return !this.excludePatterns.some((pattern) => pattern.test(toolName));
  }
}

const toolTimeoutPauseStore = new AsyncLocalStorage<{ pause: () => () => void }>();

/**
 * Temporarily pauses the active `withToolTimeout` countdown while waiting on
 * interactive human approval (`permit(...)`), resuming remaining execution budget afterwards.
 */
export async function pauseActiveToolTimeout<T>(fn: () => Promise<T>): Promise<T> {
  const active = toolTimeoutPauseStore.getStore();
  if (!active) return fn();
  const resume = active.pause();
  try {
    return await fn();
  } finally {
    resume();
  }
}

/**
 * Cooperative `AbortSignal` deadline wrapper for tool execution.
 * Returns a clean `TOOL_TIMEOUT` error result when the tool deadline expires,
 * while propagating upstream caller cancellation cleanly.
 */
export async function withToolTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  fn: (toolSignal: AbortSignal) => Promise<ApiToolExecResult>
): Promise<ApiToolExecResult> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Operation cancelled");
  }
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    if (!signal) {
      return fn(new AbortController().signal);
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        const reason = signal.reason ?? new Error("Operation cancelled");
        reject(reason instanceof Error ? reason : new Error(String(reason)));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const execPromise = Promise.resolve().then(() => fn(signal));
    execPromise.catch(() => {});
    try {
      return await Promise.race([execPromise, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  const deadlineController = new AbortController();
  let timedOut = false;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remainingMs = timeoutMs;
  let runningSince = Date.now();
  let pauseDepth = 0;
  let resolveTimeout: ((value: ApiToolExecResult) => void) | undefined;

  const armTimer = () => {
    if (finished || timedOut || pauseDepth > 0) return;
    runningSince = Date.now();
    timer = setTimeout(
      () => {
        timedOut = true;
        deadlineController.abort(new ToolTimeoutError(timeoutMs));
        resolveTimeout?.({
          isError: true,
          outputText: `Error [${TOOL_TIMEOUT_CODE}]: Tool execution timed out after ${timeoutMs}ms. Inspect current state or try a narrower step.`,
        });
      },
      Math.max(1, remainingMs)
    );
    timer.unref?.();
  };

  const pauseController = {
    pause: () => {
      if (pauseDepth === 0 && !finished && !timedOut) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        const elapsed = Math.max(0, Date.now() - runningSince);
        remainingMs = Math.max(1, remainingMs - elapsed);
      }
      pauseDepth += 1;
      let resumed = false;
      return () => {
        if (resumed) return;
        resumed = true;
        pauseDepth = Math.max(0, pauseDepth - 1);
        if (pauseDepth === 0 && !finished && !timedOut && !signal?.aborted) {
          armTimer();
        }
      };
    },
  };

  let onUpstreamAbort: (() => void) | undefined;
  let rejectOnAbort: ((reason: unknown) => void) | undefined;
  const upstreamAbortPromise = signal
    ? new Promise<never>((_, reject) => {
        rejectOnAbort = reject;
      })
    : null;
  if (signal) {
    onUpstreamAbort = () => {
      const reason = signal.reason ?? new Error("Operation cancelled");
      deadlineController.abort(reason);
      rejectOnAbort?.(reason instanceof Error ? reason : new Error(String(reason)));
    };
    signal.addEventListener("abort", onUpstreamAbort, { once: true });
  }

  const timeoutPromise = new Promise<ApiToolExecResult>((resolve) => {
    resolveTimeout = resolve;
    armTimer();
  });

  const execPromise = Promise.resolve().then(() =>
    toolTimeoutPauseStore.run(pauseController, () => fn(deadlineController.signal))
  );
  // Attach catch handler so a late rejection after timeout/abort never triggers unhandledRejection.
  execPromise.catch(() => {});

  try {
    const racers: Array<Promise<ApiToolExecResult>> = [execPromise, timeoutPromise];
    if (upstreamAbortPromise) racers.push(upstreamAbortPromise);
    const result = await Promise.race(racers);
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Operation cancelled");
    }
    if (timedOut) {
      return {
        isError: true,
        outputText: `Error [${TOOL_TIMEOUT_CODE}]: Tool execution timed out after ${timeoutMs}ms. Inspect current state or try a narrower step.`,
      };
    }
    return result;
  } catch (err) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : err;
    }
    if (timedOut || err instanceof ToolTimeoutError) {
      return {
        isError: true,
        outputText: `Error [${TOOL_TIMEOUT_CODE}]: Tool execution timed out after ${timeoutMs}ms. Inspect current state or try a narrower step.`,
      };
    }
    throw err;
  } finally {
    finished = true;
    if (timer !== undefined) clearTimeout(timer);
    if (onUpstreamAbort) signal?.removeEventListener("abort", onUpstreamAbort);
  }
}

function formatUtcOffset(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hours = String(Math.floor(abs / 60)).padStart(2, "0");
  const mins = String(abs % 60).padStart(2, "0");
  return `UTC${sign}${hours}:${mins}`;
}

/**
 * Builds a concise `<system_reminder>` date/weekday/timezone header for user turns.
 */
export function buildLatestReminder(now: Date = new Date(), locale?: string): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const isoDate = `${year}-${month}-${day}`;
  const effectiveLocale = locale && locale !== "system" ? locale : "en-US";
  let weekday = "";
  let timeZone = "";
  try {
    weekday = new Intl.DateTimeFormat(effectiveLocale, { weekday: "long" }).format(now);
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    const fallbackDays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    weekday = fallbackDays[now.getDay()] ?? "";
  }
  const offset = formatUtcOffset(now);
  const tzDisplay = timeZone ? `${timeZone} (${offset})` : offset;
  return `<system_reminder>Current local date: ${isoDate} (${weekday}), timezone: ${tzDisplay}.</system_reminder>`;
}
