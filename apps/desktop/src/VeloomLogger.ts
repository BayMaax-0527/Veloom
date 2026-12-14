import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { appendFile, mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { moveToSystemTrash } from "../../../packages/shared/src/SafeTrash.js";
import { redactSensitiveText } from "./BackupConfig.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface StructuredLogEntry {
  ts: string;
  level: LogLevel;
  area: string;
  msg: string;
  traceId?: string;
  meta?: Record<string, unknown>;
}

export interface VeloomLoggerOptions {
  logsDir: string;
  minLevel?: LogLevel;
  maxFileBytes?: number;
  retentionDays?: number;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_RETENTION_DAYS = 14;
const MAX_PENDING_PREINIT_ENTRIES = 200;
const LOG_FILE_RE = /^veloom-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl$/;

let activeConfig: Required<VeloomLoggerOptions> | null = null;
let pendingLines: string[] = [];
let writeChain: Promise<void> = Promise.resolve();

export function createTraceId(): string {
  return randomBytes(6).toString("hex");
}

function localDateStamp(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function redactMetaValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[MAX_DEPTH]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSensitiveText(value).slice(0, 600);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveText(value.message).slice(0, 600),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactMetaValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      const normalized = k.replace(/[_-]/g, "").toLowerCase();
      if (
        /(?:apikey|password|passwd|token|secret|privatekey|authorization|authheader|bearer|cookie|credential)/.test(
          normalized
        )
      ) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactMetaValue(v, depth + 1);
      }
    }
    return out;
  }
  return redactSensitiveText(String(value)).slice(0, 300);
}

function resolveLogFileForWrite(cfg: Required<VeloomLoggerOptions>, dateStamp: string): string {
  const baseName = `veloom-${dateStamp}.jsonl`;
  const basePath = join(cfg.logsDir, baseName);
  if (!existsSync(basePath)) return basePath;
  try {
    if (statSync(basePath).size < cfg.maxFileBytes) return basePath;
  } catch {
    return basePath;
  }
  for (let seq = 1; seq <= 50; seq++) {
    const rotated = join(cfg.logsDir, `veloom-${dateStamp}.${seq}.jsonl`);
    if (!existsSync(rotated)) return rotated;
    try {
      if (statSync(rotated).size < cfg.maxFileBytes) return rotated;
    } catch {
      return rotated;
    }
  }
  return join(cfg.logsDir, `veloom-${dateStamp}.50.jsonl`);
}

function enqueueDiskWrite(serializedLine: string): void {
  if (!activeConfig) {
    pendingLines.push(serializedLine);
    if (pendingLines.length > MAX_PENDING_PREINIT_ENTRIES) {
      pendingLines.splice(0, pendingLines.length - MAX_PENDING_PREINIT_ENTRIES);
    }
    return;
  }
  const cfg = activeConfig;
  writeChain = writeChain
    .then(async () => {
      await mkdir(cfg.logsDir, { recursive: true, mode: 0o700 });
      const target = resolveLogFileForWrite(cfg, localDateStamp());
      await appendFile(target, `${serializedLine}\n`, { encoding: "utf8", mode: 0o600 });
    })
    .catch(() => {
      // Never recurse or crash host if disk logging fails transiently (e.g. disk full)
    });
}

export async function pruneExpiredLogFiles(
  logsDir: string,
  retentionDays = DEFAULT_RETENTION_DAYS,
  nowMs = Date.now()
): Promise<number> {
  if (!existsSync(logsDir)) return 0;
  const cutoffMs = nowMs - Math.max(1, retentionDays) * 24 * 60 * 60 * 1000;
  let pruned = 0;
  try {
    const entries = await readdir(logsDir);
    for (const name of entries) {
      if (!LOG_FILE_RE.test(name)) continue;
      const fullPath = join(logsDir, name);
      try {
        const info = await stat(fullPath);
        if (info.isFile() && info.mtimeMs < cutoffMs) {
          await moveToSystemTrash(fullPath);
          pruned++;
        }
      } catch {
        // Skip unreadable or concurrently moved log file
      }
    }
  } catch {
    return pruned;
  }
  return pruned;
}

export function initVeloomLogger(options: VeloomLoggerOptions): void {
  const minLevel =
    options.minLevel ??
    (process.env.VELOOM_LOG_LEVEL === "debug" ||
    process.env.VELOOM_LOG_LEVEL === "info" ||
    process.env.VELOOM_LOG_LEVEL === "warn" ||
    process.env.VELOOM_LOG_LEVEL === "error"
      ? process.env.VELOOM_LOG_LEVEL
      : "info");
  activeConfig = {
    logsDir: options.logsDir,
    minLevel,
    maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    retentionDays: options.retentionDays ?? DEFAULT_RETENTION_DAYS,
  };
  try {
    mkdirSync(activeConfig.logsDir, { recursive: true, mode: 0o700 });
  } catch {
    // Directory creation will be retried on write
  }
  if (pendingLines.length > 0) {
    const buffered = pendingLines;
    pendingLines = [];
    for (const line of buffered) enqueueDiskWrite(line);
  }
  const cfg = activeConfig;
  void pruneExpiredLogFiles(cfg.logsDir, cfg.retentionDays).catch(() => {});
}

export function logRuntimeEvent(
  level: LogLevel,
  area: string,
  message: string,
  meta?: Record<string, unknown>,
  traceId?: string
): StructuredLogEntry | null {
  const minRank = LEVEL_RANK[activeConfig?.minLevel ?? "info"];
  if (LEVEL_RANK[level] < minRank) return null;

  const entry: StructuredLogEntry = {
    ts: new Date().toISOString(),
    level,
    area: area.slice(0, 64),
    msg: redactSensitiveText(message).slice(0, 1200),
    ...(traceId ? { traceId } : {}),
    ...(meta && Object.keys(meta).length > 0
      ? { meta: redactMetaValue(meta) as Record<string, unknown> }
      : {}),
  };
  enqueueDiskWrite(JSON.stringify(entry));
  return entry;
}

export const veloomLogger = {
  debug: (area: string, msg: string, meta?: Record<string, unknown>, traceId?: string) =>
    logRuntimeEvent("debug", area, msg, meta, traceId),
  info: (area: string, msg: string, meta?: Record<string, unknown>, traceId?: string) =>
    logRuntimeEvent("info", area, msg, meta, traceId),
  warn: (area: string, msg: string, meta?: Record<string, unknown>, traceId?: string) =>
    logRuntimeEvent("warn", area, msg, meta, traceId),
  error: (area: string, msg: string, meta?: Record<string, unknown>, traceId?: string) =>
    logRuntimeEvent("error", area, msg, meta, traceId),
};

export async function flushVeloomLogger(): Promise<void> {
  await writeChain;
}

export function readRecentPersistedLogs(limit = 80, logsDirOverride?: string): StructuredLogEntry[] {
  const dir = logsDirOverride ?? activeConfig?.logsDir;
  if (!dir || !existsSync(dir)) return [];
  try {
    const files = readdirSync(dir)
      .filter((name) => LOG_FILE_RE.test(name))
      .sort((a, b) => {
        const ma = LOG_FILE_RE.exec(a);
        const mb = LOG_FILE_RE.exec(b);
        const dateCmp = (mb?.[1] ?? "").localeCompare(ma?.[1] ?? "");
        if (dateCmp !== 0) return dateCmp;
        return Number(mb?.[2] ?? 0) - Number(ma?.[2] ?? 0);
      });
    const collected: StructuredLogEntry[] = [];
    for (const name of files) {
      if (collected.length >= limit) break;
      const raw = readFileSync(join(dir, name), "utf8");
      const lines = raw.split(/\r?\n/).filter(Boolean).reverse();
      for (const line of lines) {
        if (collected.length >= limit) break;
        try {
          const parsed = JSON.parse(line) as Partial<StructuredLogEntry>;
          if (parsed && typeof parsed.ts === "string" && typeof parsed.msg === "string") {
            collected.push({
              ts: parsed.ts,
              level:
                parsed.level === "debug" ||
                parsed.level === "info" ||
                parsed.level === "warn" ||
                parsed.level === "error"
                  ? parsed.level
                  : "info",
              area: typeof parsed.area === "string" ? parsed.area : "app",
              msg: redactSensitiveText(parsed.msg),
              ...(typeof parsed.traceId === "string" ? { traceId: parsed.traceId } : {}),
              ...(parsed.meta && typeof parsed.meta === "object" ? { meta: parsed.meta } : {}),
            });
          }
        } catch {
          // Ignore truncated/corrupted log line
        }
      }
    }
    return collected.reverse();
  } catch {
    return [];
  }
}

export function getActiveLogsDir(): string | null {
  return activeConfig?.logsDir ?? null;
}

export function resetVeloomLoggerForTests(): void {
  activeConfig = null;
  pendingLines = [];
  writeChain = Promise.resolve();
}
