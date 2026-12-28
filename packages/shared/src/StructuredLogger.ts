export type LogLevel = "debug" | "info" | "warn" | "error";

export interface StructuredLogEntry {
  ts: string;
  level: LogLevel;
  area: string;
  msg: string;
  traceId?: string;
  meta?: Record<string, unknown>;
}

export type StructuredLogSink = (entry: StructuredLogEntry) => void;

export const LOG_LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_META_KEY_RE =
  /(?:apikey|password|passwd|token|secret|privatekey|authorization|authheader|bearer|cookie|credential|codeverifier|oauthcode|xoauth2)/;

let activeSink: StructuredLogSink | null = null;
let sharedMinLevel: LogLevel = "info";

export function createTraceId(): string {
  const bytes = new Uint8Array(6);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return hex;
}

export function redactSensitiveLogText(input: string): string {
  return input
    .replace(/\b((?:https?|socks4|socks5h?):\/\/)([^/\s:@]+:[^/\s@]+@)/gi, "$1")
    .replace(/(Bearer\s+)[A-Za-z0-9._\-~+/=]{8,}/gi, "$1[REDACTED]")
    .replace(/\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]")
    .replace(/(XOAUTH2\s+)[A-Za-z0-9+/=]{12,}/gi, "$1[REDACTED]")
    .replace(
      /([?&](?:api_?key|key|code|code_verifier|access_token|refresh_token|id_token|client_secret)=)[^&\s"'<>]+/gi,
      "$1[REDACTED]"
    )
    .replace(
      /\b((?:api_?key|code_verifier|access_token|refresh_token|id_token|client_secret)=)[^&\s"'<>]+/gi,
      "$1[REDACTED]"
    )
    .replace(/\b((?:x-goog-api-key|x-api-key|api-key)\s*:\s*)[^\s"',;}\r\n]+/gi, "$1[REDACTED]")
    .replace(
      /\b(sk-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z\-_]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
      "[REDACTED_KEY]"
    )
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]")
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]"
    )
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]")
    .replace(/enc:v1:[A-Za-z0-9+/=]{8,}/g, "[REDACTED_ENCRYPTED]")
    .replace(
      /("(?:apiKey|x-goog-api-key|x-api-key|api-key|password|encryptedPassword|accessToken|refreshToken|idToken|access_token|refresh_token|id_token|oauthAccessToken|oauthRefreshToken|encryptedOauthAccessToken|encryptedOauthRefreshToken|code_verifier|client_secret|token|secret|authorization|cookie)"\s*:\s*)"(?:\\.|[^"\\])*"/gi,
      '$1"[REDACTED]"'
    );
}

export const redactRuntimeSecrets = redactSensitiveLogText;

export function redactStructuredMeta(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[MAX_DEPTH]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSensitiveLogText(value).slice(0, 600);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveLogText(value.message).slice(0, 600),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactStructuredMeta(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      const normalized = k.replace(/[_-]/g, "").toLowerCase();
      if (SENSITIVE_META_KEY_RE.test(normalized)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactStructuredMeta(v, depth + 1);
      }
    }
    return out;
  }
  return redactSensitiveLogText(String(value)).slice(0, 300);
}

export function buildStructuredLogEntry(
  level: LogLevel,
  area: string,
  message: string,
  meta?: Record<string, unknown>,
  traceId?: string
): StructuredLogEntry {
  return {
    ts: new Date().toISOString(),
    level,
    area: area.slice(0, 64),
    msg: redactSensitiveLogText(message).slice(0, 1200),
    ...(traceId ? { traceId } : {}),
    ...(meta && Object.keys(meta).length > 0
      ? { meta: redactStructuredMeta(meta) as Record<string, unknown> }
      : {}),
  };
}

export function setStructuredLogSink(
  sink: StructuredLogSink | null,
  options?: { minLevel?: LogLevel }
): void {
  activeSink = sink;
  if (options?.minLevel) {
    sharedMinLevel = options.minLevel;
  }
}

export function getStructuredLogSink(): StructuredLogSink | null {
  return activeSink;
}

export function emitSharedLog(
  level: LogLevel,
  area: string,
  message: string,
  meta?: Record<string, unknown>,
  traceId?: string
): StructuredLogEntry | null {
  if (LOG_LEVEL_RANK[level] < LOG_LEVEL_RANK[sharedMinLevel]) return null;
  const entry = buildStructuredLogEntry(level, area, message, meta, traceId);
  activeSink?.(entry);
  return entry;
}

/**
 * Isomorphic redacting structured logger usable across all Veloom packages
 * (shared, config-store, acp-gateway, context-loom, workspace-mcp, and desktop).
 * Automatically forwards entries to the desktop rotating JSONL sink when attached.
 */
export const sharedLogger = {
  debug: (area: string, msg: string, meta?: Record<string, unknown>, traceId?: string) =>
    emitSharedLog("debug", area, msg, meta, traceId),
  info: (area: string, msg: string, meta?: Record<string, unknown>, traceId?: string) =>
    emitSharedLog("info", area, msg, meta, traceId),
  warn: (area: string, msg: string, meta?: Record<string, unknown>, traceId?: string) =>
    emitSharedLog("warn", area, msg, meta, traceId),
  error: (area: string, msg: string, meta?: Record<string, unknown>, traceId?: string) =>
    emitSharedLog("error", area, msg, meta, traceId),
};
