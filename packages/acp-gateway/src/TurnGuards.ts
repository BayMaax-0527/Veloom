import type { ApiToolExecResult } from "./ApiClientStream.js";

export const TOOL_TIMEOUT_CODE = "TOOL_TIMEOUT";
export const DEFAULT_REPEAT_TOOL_THRESHOLDS = [3, 5, 8] as const;
const DEFAULT_ARGUMENTS_PREVIEW_CHARS = 500;

export interface RepeatToolTrackerOptions {
  thresholds?: readonly number[];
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
  private readonly includePatterns: RegExp[];
  private readonly excludePatterns: RegExp[];
  private readonly restartPatterns: RegExp[];
  private readonly argumentsPreviewChars: number;
  private chain: { key: string; toolName: string; count: number } | null = null;

  constructor(options: RepeatToolTrackerOptions = {}) {
    this.thresholds = validateThresholds(options.thresholds ?? DEFAULT_REPEAT_TOOL_THRESHOLDS);
    this.thresholdSet = new Set(this.thresholds);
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
      this.chain = null;
      return null;
    }
    if (!this.isTracked(toolName)) {
      return null;
    }
    const canonicalArgs = canonicalizeJsonArgs(args);
    const key = JSON.stringify([toolName, canonicalArgs]);
    const count = this.chain && this.chain.key === key ? this.chain.count + 1 : 1;
    this.chain = { key, toolName, count };

    if (!this.thresholdSet.has(count)) {
      return null;
    }
    const level: "gentle" | "detailed" = count === this.thresholds[0] ? "gentle" : "detailed";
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
    };
  }

  resetOnUserInput(): void {
    this.chain = null;
  }

  reset(): void {
    this.chain = null;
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
    const fallbackController = new AbortController();
    return fn(signal ?? fallbackController.signal);
  }

  const deadlineController = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onUpstreamAbort = () => {
    deadlineController.abort(signal?.reason ?? new Error("Operation cancelled"));
  };
  signal?.addEventListener("abort", onUpstreamAbort, { once: true });

  const timeoutPromise = new Promise<ApiToolExecResult>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      deadlineController.abort(new ToolTimeoutError(timeoutMs));
      resolve({
        isError: true,
        outputText: `Error [${TOOL_TIMEOUT_CODE}]: Tool execution timed out after ${timeoutMs}ms. Inspect current state or try a narrower step.`,
      });
    }, timeoutMs);
    timer.unref?.();
  });

  const execPromise = Promise.resolve().then(() => fn(deadlineController.signal));
  // Attach catch handler so a late rejection after timeout never triggers unhandledRejection.
  execPromise.catch(() => {});

  try {
    const result = await Promise.race([execPromise, timeoutPromise]);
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
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener("abort", onUpstreamAbort);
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
