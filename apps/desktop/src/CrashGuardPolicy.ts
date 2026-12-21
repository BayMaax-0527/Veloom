const RELOAD_WINDOW_MS = 60_000;
const MAX_AUTO_RELOADS_IN_WINDOW = 2;

const BENIGN_TRANSIENT_CODES = new Set([
  "EPIPE",
  "ECONNRESET",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_STREAM_DESTROYED",
  "ECANCELED",
]);

export function formatErrorSummary(error: unknown): string {
  if (error instanceof Error) {
    const stackLine = error.stack?.split("\n").slice(0, 4).join(" | ") ?? "";
    return `${error.name}: ${error.message}${stackLine ? ` (${stackLine})` : ""}`;
  }
  return String(error);
}

export function isBenignTransientError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && BENIGN_TRANSIENT_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : "";
  return /\b(EPIPE|ECONNRESET|write EPIPE|broken pipe)\b/i.test(message);
}

/**
 * Verifies whether a navigation target is permitted inside Veloom's own
 * trusted Electron host windows (main window / Loomi dialog).
 */
export function isAllowedMainWindowUrl(
  rawUrl: string,
  devUrl?: string | null,
  allowedEntryFileUrl?: string | null
): boolean {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return false;
  if (trimmed === "about:blank") return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "devtools:") return true;
    if (parsed.protocol === "file:") {
      if (allowedEntryFileUrl) {
        try {
          const expected = new URL(allowedEntryFileUrl);
          if (expected.protocol !== "file:") return false;
          const isWinFilePath =
            process.platform === "win32" ||
            /^\/[A-Za-z]:\//.test(parsed.pathname) ||
            /^\/[A-Za-z]:\//.test(expected.pathname);
          return isWinFilePath
            ? parsed.pathname.toLowerCase() === expected.pathname.toLowerCase()
            : parsed.pathname === expected.pathname;
        } catch {
          return false;
        }
      }
      return parsed.pathname.endsWith("/index.html");
    }
    if (devUrl) {
      try {
        const expected = new URL(devUrl);
        if (parsed.origin === expected.origin) return true;
      } catch {
        // ignore invalid devUrl
      }
    }
    return false;
  } catch {
    return false;
  }
}

export class CrashReloadTracker {
  private readonly timestamps: number[] = [];
  private readonly windowMs: number;
  private readonly maxReloads: number;

  constructor(windowMs = RELOAD_WINDOW_MS, maxReloads = MAX_AUTO_RELOADS_IN_WINDOW) {
    this.windowMs = windowMs;
    this.maxReloads = maxReloads;
  }

  recordAndCheckAutoReload(nowMs = Date.now()): { shouldAutoReload: boolean; recentCount: number } {
    const cutoff = nowMs - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0] < cutoff) {
      this.timestamps.shift();
    }
    this.timestamps.push(nowMs);
    return {
      shouldAutoReload: this.timestamps.length <= this.maxReloads,
      recentCount: this.timestamps.length,
    };
  }
}
