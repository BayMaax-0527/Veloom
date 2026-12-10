import {
  WELCOME_GREETING_CURSOR_KEY,
  buildWelcomeContextSnapshot,
  extractPiggybackWelcomeGreetings,
  sanitizeWelcomeGreetingLine,
  type WelcomeRecentScheduleRun,
} from "../../shared/src/WelcomeGreetingHelpers.js";
import type { LoomWelcomeGreetingCache, WelcomeTimePeriod } from "../../shared/src/LoomTypes.js";
import type { LoomKernel } from "./Kernel.js";

export * from "../../shared/src/WelcomeGreetingHelpers.js";

const VALID_PERIODS = new Set<WelcomeTimePeriod>([
  "morning",
  "forenoon",
  "noon",
  "afternoon",
  "evening",
  "late_night",
]);

export function readWelcomeGreetingCache(kernel: LoomKernel): LoomWelcomeGreetingCache | null {
  const cursor = kernel.getIngestCursor(WELCOME_GREETING_CURSOR_KEY);
  if (!cursor?.cursorValue) return null;
  try {
    const parsed = JSON.parse(cursor.cursorValue) as Partial<LoomWelcomeGreetingCache>;
    if (!Array.isArray(parsed.candidates)) return null;
    const candidates = parsed.candidates
      .filter((c): c is string => typeof c === "string")
      .map((c) => sanitizeWelcomeGreetingLine(c))
      .filter((c): c is string => Boolean(c))
      .slice(0, 3);
    if (candidates.length === 0) return null;
    if (!parsed.period || !VALID_PERIODS.has(parsed.period)) return null;
    if (parsed.source !== "llm" && parsed.source !== "local") return null;
    if (typeof parsed.generatedAt !== "string" || !Number.isFinite(Date.parse(parsed.generatedAt))) {
      return null;
    }
    return {
      candidates,
      period: parsed.period,
      contextDigest: typeof parsed.contextDigest === "string" ? parsed.contextDigest : "",
      source: parsed.source,
      generatedAt: parsed.generatedAt,
    };
  } catch {
    return null;
  }
}

export function writeWelcomeGreetingCache(
  kernel: LoomKernel,
  cache: LoomWelcomeGreetingCache
): LoomWelcomeGreetingCache {
  const normalized: LoomWelcomeGreetingCache = {
    candidates: cache.candidates
      .map((c) => sanitizeWelcomeGreetingLine(c))
      .filter((c): c is string => Boolean(c))
      .slice(0, 3),
    period: cache.period,
    contextDigest: cache.contextDigest,
    source: cache.source,
    generatedAt: cache.generatedAt,
  };
  kernel.setIngestCursor(
    WELCOME_GREETING_CURSOR_KEY,
    JSON.stringify(normalized),
    normalized.contextDigest || null
  );
  return normalized;
}

export function persistPiggybackWelcomeGreetingFromSummary(params: {
  kernel: LoomKernel;
  summaryText: string;
  projectName?: string | null;
  recentRuns?: readonly WelcomeRecentScheduleRun[];
  now?: Date;
}): LoomWelcomeGreetingCache | null {
  const candidates = extractPiggybackWelcomeGreetings(params.summaryText);
  if (candidates.length === 0) return null;
  const now = params.now ?? new Date();
  const snapshot = buildWelcomeContextSnapshot({
    selfAnchor: params.kernel.getSelfAnchor(),
    actions: params.kernel.listActions(),
    docs: params.kernel.listAllDocs(),
    activities: params.kernel.listActivityLog(10),
    projectName: params.projectName,
    recentRuns: params.recentRuns,
    now,
  });
  return writeWelcomeGreetingCache(params.kernel, {
    candidates,
    period: snapshot.period,
    contextDigest: snapshot.contextDigest,
    source: "llm",
    generatedAt: now.toISOString(),
  });
}
