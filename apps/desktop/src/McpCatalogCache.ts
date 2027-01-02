import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { McpLazyToolDef, McpServerConfig } from "@veloom/shared/Types.js";
import { renameSyncWithWinRetry } from "@veloom/shared/WinFsHelpers.js";

const CACHE_FILE_NAME = "mcp-catalog-cache.json";
const DEFAULT_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CACHED_SERVERS = 128;
const BACKOFF_STEPS_MS = [5_000, 15_000, 45_000, 120_000] as const;
const QUARANTINE_STRIKE_THRESHOLD = 3;
const QUARANTINE_DURATION_MS = 5 * 60 * 1000;

const VOLATILE_AUTH_HEADER_RE =
  /^(?:authorization|proxy-authorization|x-api-key|api-key|cookie|x-auth-token)$/i;

function normalizeHeadersForFingerprint(
  headers?: Record<string, string>,
  hashAuthValues = false
): Array<[string, string]> {
  if (!headers) return [];
  return Object.entries(headers)
    .map(([k, v]): [string, string] => {
      const lower = k.trim().toLowerCase();
      const val = String(v ?? "");
      if (VOLATILE_AUTH_HEADER_RE.test(lower) || /^bearer\s+/i.test(val.trim())) {
        if (!hashAuthValues) return [lower, "<auth>"];
        const digest = createHash("sha256").update(val.trim()).digest("hex").slice(0, 32);
        return [lower, `sha256:${digest}`];
      }
      return [lower, val];
    })
    .sort((a, b) => a[0].localeCompare(b[0]));
}

export interface CachedMcpServerCatalog {
  serverId: string;
  fingerprint: string;
  updatedAt: number;
  tools: McpLazyToolDef[];
}

interface PersistedCatalogFile {
  version: 1;
  servers: Record<string, CachedMcpServerCatalog>;
}

interface ServerHealthRecord {
  fingerprint: string;
  consecutiveFailures: number;
  nextRetryAt: number;
  quarantinedUntil: number;
  lastError: string;
}

function collectLocalScriptMtimes(srv: McpServerConfig): Array<[string, number]> {
  if (srv.transport !== "stdio") return [];
  const candidates = new Set<string>();
  const addWithSidecars = (rawPath: string) => {
    const absPath = isAbsolute(rawPath) ? rawPath : resolve(rawPath);
    try {
      const st = statSync(absPath);
      if (!st.isFile()) return;
      candidates.add(absPath);
      const dir = dirname(absPath);
      for (const sidecar of ["plugin.json", "package.json"]) {
        const direct = join(dir, sidecar);
        if (existsSync(direct)) candidates.add(direct);
        const parent = join(dirname(dir), sidecar);
        if (existsSync(parent)) candidates.add(parent);
      }
    } catch {
      // ignore missing/unreadable paths
    }
  };
  if (srv.command && (isAbsolute(srv.command) || srv.command.includes("/") || srv.command.includes("\\"))) {
    addWithSidecars(srv.command);
  }
  for (const arg of srv.args ?? []) {
    if (typeof arg !== "string" || !arg.trim() || arg.startsWith("-")) continue;
    if (
      isAbsolute(arg) ||
      arg.includes("/") ||
      arg.includes("\\") ||
      /\.(?:mjs|cjs|js|ts|py|sh|exe)$/i.test(arg)
    ) {
      addWithSidecars(arg);
    }
  }
  const mtimes: Array<[string, number]> = [];
  for (const filePath of Array.from(candidates).slice(0, 12)) {
    try {
      const st = statSync(filePath);
      if (st.isFile()) mtimes.push([filePath, Math.round(st.mtimeMs)]);
    } catch {
      // ignore missing/unreadable paths
    }
  }
  return mtimes;
}

function buildMcpFingerprint(srv: McpServerConfig, hashAuthValues: boolean): string {
  const scriptMtimes = collectLocalScriptMtimes(srv);
  return createHash("sha256")
    .update(
      JSON.stringify({
        id: srv.id,
        name: srv.name,
        transport: srv.transport,
        command: srv.command ?? "",
        args: srv.args ?? [],
        url: srv.url ?? "",
        httpMode: srv.httpMode ?? "",
        env: Object.entries(srv.env ?? {}).sort(),
        headers: normalizeHeadersForFingerprint(srv.headers, hashAuthValues),
        connectTimeoutMs: srv.connectTimeoutMs ?? 0,
        toolTimeoutMs: srv.toolTimeoutMs ?? 0,
        scriptMtimes,
      })
    )
    .digest("hex");
}

/**
 * Computes a deterministic catalog-cache server fingerprint including config fields and local script mtimes.
 * Elides volatile auth header values so OAuth Bearer token rotations keep cached tool schemas & circuit state.
 */
export function computeMcpServerFingerprint(srv: McpServerConfig): string {
  return buildMcpFingerprint(srv, false);
}

/**
 * Computes a live connection fingerprint for SessionMcpPool that includes irreversible SHA-256 digests
 * of volatile auth headers so OAuth token rotations reconnect live transports without storing plaintext secrets.
 */
export function computeMcpConnectionFingerprint(srv: McpServerConfig): string {
  return buildMcpFingerprint(srv, true);
}

function sanitizeCachedTools(tools: readonly McpLazyToolDef[]): McpLazyToolDef[] {
  return tools
    .filter((t) => t && typeof t.name === "string" && t.name.trim().length > 0)
    .slice(0, 200)
    .map((t) => ({
      name: t.name.trim(),
      ...(typeof t.description === "string" ? { description: t.description.slice(0, 600) } : {}),
      ...(t.inputSchema && typeof t.inputSchema === "object" ? { inputSchema: t.inputSchema } : {}),
      ...(typeof t.readOnlyHint === "boolean" ? { readOnlyHint: t.readOnlyHint } : {}),
      ...(typeof t.destructiveHint === "boolean" ? { destructiveHint: t.destructiveHint } : {}),
      ...(typeof t.readTrustKey === "string" && /^[a-f0-9]{16,128}$/i.test(t.readTrustKey)
        ? { readTrustKey: t.readTrustKey }
        : {}),
    }));
}

export class McpCatalogCache {
  private readonly cachePath: string | null;
  private readonly servers = new Map<string, CachedMcpServerCatalog>();
  private readonly health = new Map<string, ServerHealthRecord>();
  private loaded = false;

  constructor(dataDir?: string | null) {
    this.cachePath = dataDir ? join(dataDir, "cache", CACHE_FILE_NAME) : null;
  }

  private pruneAndCap(now = Date.now(), maxAgeMs = DEFAULT_CACHE_MAX_AGE_MS): void {
    for (const [id, entry] of this.servers) {
      if (now - entry.updatedAt > maxAgeMs) {
        this.servers.delete(id);
      }
    }
    if (this.servers.size > MAX_CACHED_SERVERS) {
      const oldestFirst = [...this.servers.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const excess = oldestFirst.length - MAX_CACHED_SERVERS;
      for (let i = 0; i < excess; i += 1) {
        this.servers.delete(oldestFirst[i]![0]);
      }
    }
    for (const [id, rec] of this.health) {
      if (now >= rec.nextRetryAt && now >= rec.quarantinedUntil) {
        this.health.delete(id);
      }
    }
    while (this.health.size > MAX_CACHED_SERVERS) {
      const oldestKey = this.health.keys().next().value;
      if (oldestKey === undefined) break;
      this.health.delete(oldestKey);
    }
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.cachePath || !existsSync(this.cachePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, "utf8")) as Partial<PersistedCatalogFile>;
      if (parsed?.version !== 1 || !parsed.servers || typeof parsed.servers !== "object") return;
      for (const [id, entry] of Object.entries(parsed.servers)) {
        if (
          entry &&
          typeof entry.fingerprint === "string" &&
          typeof entry.updatedAt === "number" &&
          Array.isArray(entry.tools)
        ) {
          this.servers.set(id, {
            serverId: id,
            fingerprint: entry.fingerprint,
            updatedAt: entry.updatedAt,
            tools: sanitizeCachedTools(entry.tools),
          });
        }
      }
      this.pruneAndCap();
    } catch {
      // Corrupt cache is ignored and rebuilt lazily.
    }
  }

  private persist(): void {
    if (!this.cachePath) return;
    this.pruneAndCap();
    const payload: PersistedCatalogFile = {
      version: 1,
      servers: Object.fromEntries(this.servers.entries()),
    };
    let tmp: string | null = null;
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true });
      tmp = `${this.cachePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSyncWithWinRetry(tmp, this.cachePath);
    } catch {
      if (tmp) void moveToSystemTrash(tmp).catch(() => {});
      // Best-effort cache write.
    }
  }

  getCachedTools(
    srv: McpServerConfig,
    maxAgeMs = DEFAULT_CACHE_MAX_AGE_MS,
    now = Date.now()
  ): McpLazyToolDef[] | null {
    this.ensureLoaded();
    const entry = this.servers.get(srv.id);
    if (!entry) return null;
    if (entry.fingerprint !== computeMcpServerFingerprint(srv)) return null;
    if (now - entry.updatedAt > maxAgeMs) return null;
    return entry.tools;
  }

  setCachedTools(srv: McpServerConfig, tools: readonly McpLazyToolDef[], now = Date.now()): void {
    this.setCachedToolsBatch([{ server: srv, tools }], now);
  }

  setCachedToolsBatch(
    entries: readonly { server: McpServerConfig; tools: readonly McpLazyToolDef[] }[],
    now = Date.now()
  ): void {
    this.ensureLoaded();
    let changed = false;
    for (const { server: srv, tools } of entries) {
      const clean = sanitizeCachedTools(tools);
      if (!clean.length) continue;
      changed = true;
      this.servers.set(srv.id, {
        serverId: srv.id,
        fingerprint: computeMcpServerFingerprint(srv),
        updatedAt: now,
        tools: clean,
      });
    }
    if (changed) this.persist();
  }

  invalidate(serverId: string): void {
    this.ensureLoaded();
    if (this.servers.delete(serverId)) {
      this.persist();
    }
    this.health.delete(serverId);
  }

  recordSuccess(serverId: string): void {
    this.health.delete(serverId);
  }

  recordFailure(srv: McpServerConfig, errorMessage: string, now = Date.now()): ServerHealthRecord {
    const fingerprint = computeMcpServerFingerprint(srv);
    const prev = this.health.get(srv.id);
    const consecutiveFailures = prev && prev.fingerprint === fingerprint ? prev.consecutiveFailures + 1 : 1;
    const backoffMs = BACKOFF_STEPS_MS[Math.min(consecutiveFailures - 1, BACKOFF_STEPS_MS.length - 1)]!;
    const quarantinedUntil =
      consecutiveFailures >= QUARANTINE_STRIKE_THRESHOLD ? now + QUARANTINE_DURATION_MS : 0;
    const next: ServerHealthRecord = {
      fingerprint,
      consecutiveFailures,
      nextRetryAt: Math.max(now + backoffMs, quarantinedUntil),
      quarantinedUntil,
      lastError: errorMessage.slice(0, 300),
    };
    this.health.delete(srv.id);
    this.health.set(srv.id, next);
    this.pruneAndCap(now);
    return next;
  }

  checkAvailability(
    srv: McpServerConfig,
    now = Date.now()
  ): { allowed: boolean; reason?: string; retryAfterMs?: number } {
    const record = this.health.get(srv.id);
    if (!record) return { allowed: true };
    if (record.fingerprint !== computeMcpServerFingerprint(srv)) {
      this.health.delete(srv.id);
      return { allowed: true };
    }
    if (now >= record.nextRetryAt) {
      return { allowed: true };
    }
    const retryAfterMs = record.nextRetryAt - now;
    const waitSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
    const reason =
      record.quarantinedUntil > now
        ? `MCP「${srv.name || srv.id}」连续失败 ${record.consecutiveFailures} 次，已自动隔离（约 ${waitSec}s 后可重试；最近错误：${record.lastError}）`
        : `MCP「${srv.name || srv.id}」退避冷却中（约 ${waitSec}s 后重试；最近错误：${record.lastError}）`;
    return { allowed: false, reason, retryAfterMs };
  }
}

const cachesByDataDir = new Map<string, McpCatalogCache>();

export function getSharedMcpCatalogCache(dataDir?: string | null): McpCatalogCache {
  const key = dataDir?.trim() || "__memory__";
  let cache = cachesByDataDir.get(key);
  if (!cache) {
    cache = new McpCatalogCache(dataDir);
    cachesByDataDir.set(key, cache);
  }
  return cache;
}
