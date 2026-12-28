const RELOAD_WINDOW_MS = 60_000;
const MAX_AUTO_RELOADS_IN_WINDOW = 2;
const MAX_EXTERNAL_URL_LEN = 4096;
const UNSAFE_EXTERNAL_URL_CHARS_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;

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

function isLoopbackDevHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/**
 * Resolves the optional Vite/dev server URL only in unpackaged development builds
 * and only when it targets an explicit loopback HTTP(S) host without embedded credentials.
 */
export function resolveTrustedDevUrl(
  isPackaged: boolean,
  raw: string | undefined = process.env.VELOOM_DEV_URL
): string | null {
  if (isPackaged) return null;
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (!isLoopbackDevHost(parsed.hostname)) return null;
    return parsed.href;
  } catch {
    return null;
  }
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

/**
 * Strict origin check for privileged Electron IPC callers (decoupled from navigation fallbacks):
 * - Rejects `about:blank` and `devtools:` origins.
 * - Fails closed for `file:` URLs when `allowedEntryFileUrl` is missing.
 * - Permits only the exact packaged `index.html` entry or the configured HTTP(S) `devUrl` origin.
 */
export function isAllowedIpcSenderUrl(
  rawUrl: string,
  devUrl?: string | null,
  allowedEntryFileUrl?: string | null
): boolean {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "file:") {
      if (!allowedEntryFileUrl) return false;
      const expected = new URL(allowedEntryFileUrl);
      if (expected.protocol !== "file:") return false;
      const isWinFilePath =
        process.platform === "win32" ||
        /^\/[A-Za-z]:\//.test(parsed.pathname) ||
        /^\/[A-Za-z]:\//.test(expected.pathname);
      return isWinFilePath
        ? parsed.pathname.toLowerCase() === expected.pathname.toLowerCase()
        : parsed.pathname === expected.pathname;
    }
    if (devUrl) {
      const expected = new URL(devUrl);
      if (
        (expected.protocol === "http:" || expected.protocol === "https:") &&
        isLoopbackDevHost(expected.hostname) &&
        parsed.origin === expected.origin
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Validates an external HTTP(S) URL before handing it to `shell.openExternal`:
 * - Allows only `http:` / `https:`
 * - Rejects embedded userinfo (`https://trusted.com@evil.com` or `https://@evil.com`)
 * - Rejects ASCII control characters and Unicode Bidi spoofing code points
 */
export function sanitizeExternalHttpUrl(rawUrl: string): string | null {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || trimmed.length > MAX_EXTERNAL_URL_LEN || UNSAFE_EXTERNAL_URL_CHARS_RE.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    const afterScheme = trimmed.slice(parsed.protocol.length + 2);
    const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
    if (authority.includes("@")) return null;
    return parsed.href;
  } catch {
    return null;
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
