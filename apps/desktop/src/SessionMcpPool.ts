import { randomUUID } from "node:crypto";
import {
  ExternalMcpBridge,
  buildExposedMcpToolName,
  inferMcpToolKind,
  normalizeMcpInputSchema,
  type ApiToolDefinition,
  type ApiToolExecResult,
} from "@veloom/acp-gateway";
import { distinguishMcpInstances, type McpLazyToolDef, type McpServerConfig } from "@veloom/shared/Types.js";
import { joinUniquePathDirs, readEnvPath, setSingleEnvPath } from "@veloom/shared/WinFsHelpers.js";
import { getLoginShellPathDirs } from "./LoginShellEnv.js";
import {
  computeMcpConnectionFingerprint,
  getSharedMcpCatalogCache,
  type McpCatalogCache,
} from "./McpCatalogCache.js";

const DEFAULT_LAZY_IDLE_MS = 10 * 60 * 1000;
let lazyIdleTimeoutMs = DEFAULT_LAZY_IDLE_MS;

export function setSessionMcpIdleTimeoutForTest(ms: number): void {
  lazyIdleTimeoutMs = ms;
}

export function isComputerUseMcpServer(srv: Pick<McpServerConfig, "id" | "name">): boolean {
  const hay = `${srv.id} ${srv.name}`.toLowerCase();
  return (
    hay.includes("veloom.tool.computer-use") ||
    hay.includes("computer-use") ||
    hay.includes("dsh-cua") ||
    hay.includes("dsh_cua")
  );
}

interface PooledLazyBridge {
  sessionKey: string;
  serverId: string;
  fingerprint: string;
  bridge: ExternalMcpBridge | null;
  connecting: Promise<ExternalMcpBridge> | null;
  connectAbort: AbortController | null;
  connectWaiters: number;
  evicted: boolean;
  stale: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  activeCalls: number;
  exposedByOriginal: Map<string, string>;
}

function stripMcpDescriptionPrefix(description: string | undefined): string | undefined {
  if (typeof description !== "string") return undefined;
  return description.replace(/^\[MCP:\s*[^\]]*\]\s*/i, "");
}

async function waitForPromiseWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return await promise;
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("已取消 MCP 连接");
  }
  let onAbort: (() => void) | null = null;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("已取消 MCP 连接"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

const sessionLazyPools = new Map<string, PooledLazyBridge>();

function poolKey(sessionKey: string, serverId: string): string {
  return `${sessionKey}::${serverId}`;
}

function serverFingerprint(srv: McpServerConfig): string {
  return computeMcpConnectionFingerprint(srv);
}

function clearIdle(entry: PooledLazyBridge): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

function scheduleIdle(key: string, entry: PooledLazyBridge): void {
  clearIdle(entry);
  if (entry.activeCalls > 0 || !entry.bridge || entry.evicted) return;
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null;
    if (entry.activeCalls > 0) return;
    entry.evicted = true;
    if (sessionLazyPools.get(key) === entry) {
      sessionLazyPools.delete(key);
    }
    void entry.bridge?.dispose().catch(() => {});
    entry.bridge = null;
  }, lazyIdleTimeoutMs);
  entry.idleTimer.unref?.();
}

function evictEntry(entry: PooledLazyBridge, disposeNow: boolean): ExternalMcpBridge | null {
  clearIdle(entry);
  entry.evicted = true;
  entry.connectAbort?.abort(new Error("MCP 连接池已驱逐"));
  entry.connectAbort = null;
  const bridge = entry.bridge;
  entry.bridge = null;
  if (entry.connecting) {
    void entry.connecting.then(
      (late) => late.dispose().catch(() => {}),
      () => {}
    );
  }
  if (disposeNow && bridge) {
    void bridge.dispose().catch(() => {});
    return null;
  }
  return bridge;
}

export async function disposeSessionMcpPool(sessionKey: string): Promise<void> {
  const prefix = `${sessionKey}::`;
  const matching: Array<[string, PooledLazyBridge]> = [];
  for (const [k, entry] of sessionLazyPools) {
    if (k.startsWith(prefix)) matching.push([k, entry]);
  }
  await Promise.all(
    matching.map(async ([k, entry]) => {
      sessionLazyPools.delete(k);
      const bridge = evictEntry(entry, false);
      await bridge?.dispose().catch(() => {});
    })
  );
}

export async function disposeAllSessionMcpPools(): Promise<void> {
  const entries = [...sessionLazyPools.entries()];
  sessionLazyPools.clear();
  await Promise.all(
    entries.map(async ([, entry]) => {
      const bridge = evictEntry(entry, false);
      await bridge?.dispose().catch(() => {});
    })
  );
}

/**
 * Evicts all pooled Computer Use MCP bridges immediately so subsequent calls spawn a fresh proxy,
 * while optionally delaying `bridge.dispose()` briefly so an in-flight emergency-stop `cua_reset`
 * and proxy SIGTERM->SIGKILL teardown can finish cleanly without leaving orphan upstream processes.
 */
export function invalidateComputerUseMcpPools(disposeDelayMs = 3800): void {
  const stale: ExternalMcpBridge[] = [];
  for (const [k, entry] of [...sessionLazyPools.entries()]) {
    if (!isComputerUseMcpServer({ id: entry.serverId, name: "" })) continue;
    sessionLazyPools.delete(k);
    const bridge = evictEntry(entry, false);
    if (bridge) stale.push(bridge);
  }
  if (stale.length === 0) return;
  const disposeAll = () => {
    for (const bridge of stale) {
      void bridge.dispose().catch(() => {});
    }
  };
  if (disposeDelayMs <= 0) {
    disposeAll();
    return;
  }
  const timer = setTimeout(disposeAll, disposeDelayMs);
  timer.unref?.();
}

export function getSessionMcpPoolStats(): { count: number; connected: number } {
  let connected = 0;
  for (const entry of sessionLazyPools.values()) {
    if (entry.bridge) connected += 1;
  }
  return { count: sessionLazyPools.size, connected };
}

interface LazyRouteRecord {
  exposedName: string;
  server: McpServerConfig;
  toolDef: McpLazyToolDef;
}

/**
 * Drop-in adapter matching `ExternalMcpBridge`'s turn interface:
 * - Regular servers connect eagerly for the turn and dispose on turn end.
 * - `sessionScopedLazy` servers expose their declared tool definitions at 0ms
 *   and lazily connect/reuse a persistent bridge across turns of the same session.
 */
export class SessionMcpBridgeAdapter {
  private readonly eagerBridge: ExternalMcpBridge;
  private readonly lazyRoutes = new Map<string, LazyRouteRecord>();
  private readonly usedNames = new Set<string>();
  private readonly sessionKey?: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly scheduled: boolean;
  private readonly catalogCache: McpCatalogCache;

  constructor(options: {
    sessionKey?: string;
    fetchImpl?: typeof fetch;
    scheduled?: boolean;
    dataDir?: string | null;
  }) {
    // Scheduled turns can share definitions, never a running tool process.
    this.sessionKey = options.scheduled ? randomUUID() : options.sessionKey;
    this.fetchImpl = options.fetchImpl;
    this.scheduled = Boolean(options.scheduled);
    this.catalogCache = getSharedMcpCatalogCache(options.dataDir);
    this.eagerBridge = new ExternalMcpBridge(options.fetchImpl, (serverId) => {
      this.catalogCache.invalidate(serverId);
    });
  }

  async connectServers(
    servers: McpServerConfig[],
    connectTimeoutMs = 10_000,
    signal?: AbortSignal
  ): Promise<{ tools: ApiToolDefinition[]; warnings: string[] }> {
    const loginPathDirs = getLoginShellPathDirs();
    const enabled = servers
      .filter((s) => s.enabled !== false && (!this.scheduled || !isComputerUseMcpServer(s)))
      .map((s) => {
        if (s.transport !== "stdio" || loginPathDirs.length === 0) return s;
        const env: Record<string, string> = { ...(s.env ?? {}) };
        setSingleEnvPath(
          env,
          joinUniquePathDirs([readEnvPath(env), readEnvPath(process.env), ...loginPathDirs])
        );
        return { ...s, env };
      });
    const eagerServers: McpServerConfig[] = [];
    const lazyEntries: Array<{ server: McpServerConfig; toolDefs: McpLazyToolDef[] }> = [];
    const warnings: string[] = [];

    for (const srv of distinguishMcpInstances(enabled)) {
      const avail = this.catalogCache.checkAvailability(srv);
      if (!avail.allowed) {
        if (avail.reason) warnings.push(avail.reason);
        continue;
      }
      if (srv.sessionScopedLazy && this.sessionKey && !this.scheduled && srv.lazyToolDefs?.length) {
        lazyEntries.push({ server: srv, toolDefs: srv.lazyToolDefs });
        continue;
      }
      if (this.sessionKey && !srv.sessionScopedLazy) {
        const cached = this.catalogCache.getCachedTools(srv);
        const trustReady =
          !this.scheduled ||
          Boolean(
            cached?.every(
              (d) => !(d.readOnlyHint === true && d.destructiveHint !== true) || Boolean(d.readTrustKey)
            )
          );
        if (cached && cached.length > 0 && trustReady) {
          lazyEntries.push({ server: srv, toolDefs: cached });
          continue;
        }
      }
      eagerServers.push(srv);
    }

    const eagerResult =
      eagerServers.length > 0
        ? await this.eagerBridge.connectServers(eagerServers, connectTimeoutMs, signal)
        : { tools: [], warnings: [] };
    warnings.push(...eagerResult.warnings);

    // Populate catalog cache from freshly connected eager servers and track failures for backoff.
    const toolsByServer = new Map<string, McpLazyToolDef[]>();
    for (const tool of eagerResult.tools) {
      this.usedNames.add(tool.name);
      const desc = this.eagerBridge.describeTool(tool.name);
      if (!desc) continue;
      const list = toolsByServer.get(desc.serverId) ?? [];
      list.push({
        name: desc.originalToolName,
        description: stripMcpDescriptionPrefix(tool.description),
        inputSchema: tool.inputSchema,
        ...(typeof desc.readOnlyHint === "boolean" ? { readOnlyHint: desc.readOnlyHint } : {}),
        ...(typeof desc.destructiveHint === "boolean" ? { destructiveHint: desc.destructiveHint } : {}),
        ...(typeof desc.readTrustKey === "string" ? { readTrustKey: desc.readTrustKey } : {}),
      });
      toolsByServer.set(desc.serverId, list);
    }
    const updates: Array<{ server: McpServerConfig; tools: McpLazyToolDef[] }> = [];
    for (const srv of eagerServers) {
      const listed = toolsByServer.get(srv.id);
      if (listed && listed.length > 0) {
        this.catalogCache.recordSuccess(srv.id);
        updates.push({ server: srv, tools: listed });
      } else {
        const matchWarn = eagerResult.warnings.find(
          (w) => w.includes(srv.id) || (Boolean(srv.name?.trim()) && w.includes(srv.name.trim()))
        );
        if (matchWarn) this.catalogCache.recordFailure(srv, matchWarn);
      }
    }

    if (updates.length) this.catalogCache.setCachedToolsBatch(updates);
    const lazyTools: ApiToolDefinition[] = [];
    for (const { server: srv, toolDefs } of lazyEntries) {
      for (const toolDef of toolDefs) {
        const exposedName = buildExposedMcpToolName(srv.id, srv.name, toolDef.name, this.usedNames);
        this.lazyRoutes.set(exposedName, { exposedName, server: srv, toolDef });
        lazyTools.push({
          name: exposedName,
          kind: inferMcpToolKind(toolDef.name, toolDef.description),
          description: `[MCP: ${srv.name || srv.id}] ${toolDef.description || toolDef.name}`,
          inputSchema: normalizeMcpInputSchema(toolDef.inputSchema),
        });
      }
    }

    return {
      tools: [...eagerResult.tools, ...lazyTools],
      warnings,
    };
  }

  hasTool(exposedName: string): boolean {
    return this.lazyRoutes.has(exposedName) || this.eagerBridge.hasTool(exposedName);
  }

  describeTool(exposedName: string) {
    const lazy = this.lazyRoutes.get(exposedName);
    if (lazy) {
      return {
        serverId: lazy.server.id,
        serverName: lazy.server.name || lazy.server.id,
        originalToolName: lazy.toolDef.name,
        readTrustKey:
          lazy.toolDef.readOnlyHint === true && lazy.toolDef.destructiveHint !== true
            ? lazy.toolDef.readTrustKey
            : undefined,
        readOnlyHint: lazy.toolDef.readOnlyHint,
        destructiveHint: lazy.toolDef.destructiveHint,
      };
    }
    return this.eagerBridge.describeTool(exposedName);
  }

  private async ensureLazyBridge(server: McpServerConfig, signal?: AbortSignal): Promise<PooledLazyBridge> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("已取消 MCP 连接");
    }
    const key = poolKey(this.sessionKey || "default", server.id);
    const fp = serverFingerprint(server);
    let entry = sessionLazyPools.get(key);
    if (entry && entry.fingerprint !== fp) {
      sessionLazyPools.delete(key);
      const stale = evictEntry(entry, false);
      await stale?.dispose().catch(() => {});
      entry = undefined;
    }
    if (!entry) {
      entry = {
        sessionKey: this.sessionKey || "default",
        serverId: server.id,
        fingerprint: fp,
        bridge: null,
        connecting: null,
        connectAbort: null,
        connectWaiters: 0,
        evicted: false,
        stale: false,
        idleTimer: null,
        activeCalls: 0,
        exposedByOriginal: new Map(),
      };
      sessionLazyPools.set(key, entry);
    }
    clearIdle(entry);
    if (entry.bridge) return entry;
    let pending = entry.connecting;
    if (!pending) {
      const targetEntry = entry;
      const connectAbort = new AbortController();
      targetEntry.connectAbort = connectAbort;
      // Decouple shared lazy MCP connection from any single caller's AbortSignal:
      // only cancel the underlying connect if ALL concurrent waiters abort or the entry is evicted.
      let createdPromise: Promise<ExternalMcpBridge> | null = null;
      createdPromise = (async () => {
        const avail = this.catalogCache.checkAvailability(server);
        if (!avail.allowed) {
          throw new Error(avail.reason || `MCP「${server.name || server.id}」暂时隔离`);
        }
        const bridge = new ExternalMcpBridge(this.fetchImpl, (serverId) => {
          this.catalogCache.invalidate(serverId);
          const pooledKey = poolKey(this.sessionKey || "default", serverId);
          const pooled = sessionLazyPools.get(pooledKey);
          if (pooled) {
            if (pooled.activeCalls === 0) {
              sessionLazyPools.delete(pooledKey);
              evictEntry(pooled, true);
            } else {
              pooled.stale = true;
            }
          }
        });
        try {
          const timeout =
            server.connectTimeoutMs && server.connectTimeoutMs > 0 ? server.connectTimeoutMs : 120_000;
          const connected = await bridge.connectServers([server], timeout, connectAbort.signal);
          if (
            connectAbort.signal.aborted ||
            targetEntry.evicted ||
            sessionLazyPools.get(key) !== targetEntry
          ) {
            await bridge.dispose().catch(() => {});
            throw connectAbort.signal.reason instanceof Error
              ? connectAbort.signal.reason
              : new Error("MCP 连接已取消或被重置");
          }
          if (connected.tools.length === 0) {
            await bridge.dispose().catch(() => {});
            const errMsg = connected.warnings[0] || `MCP「${server.name || server.id}」未返回可用工具`;
            throw new Error(errMsg);
          }
          this.catalogCache.recordSuccess(server.id);
          const freshDefs: McpLazyToolDef[] = [];
          targetEntry.exposedByOriginal.clear();
          for (const t of connected.tools) {
            const desc = bridge.describeTool(t.name);
            if (desc) {
              targetEntry.exposedByOriginal.set(desc.originalToolName, t.name);
              freshDefs.push({
                name: desc.originalToolName,
                description: stripMcpDescriptionPrefix(t.description),
                inputSchema: t.inputSchema,
                ...(typeof desc.readOnlyHint === "boolean" ? { readOnlyHint: desc.readOnlyHint } : {}),
                ...(typeof desc.destructiveHint === "boolean"
                  ? { destructiveHint: desc.destructiveHint }
                  : {}),
                ...(typeof desc.readTrustKey === "string" ? { readTrustKey: desc.readTrustKey } : {}),
              });
            }
          }
          if (freshDefs.length > 0 && !server.sessionScopedLazy) {
            this.catalogCache.setCachedTools(server, freshDefs);
          }
          targetEntry.bridge = bridge;
          return bridge;
        } catch (err) {
          if (!connectAbort.signal.aborted) {
            this.catalogCache.recordFailure(server, err instanceof Error ? err.message : String(err));
          }
          await bridge.dispose().catch(() => {});
          if (sessionLazyPools.get(key) === targetEntry) {
            sessionLazyPools.delete(key);
            evictEntry(targetEntry, true);
          }
          throw err;
        } finally {
          if (targetEntry.connecting === createdPromise) {
            targetEntry.connecting = null;
            targetEntry.connectAbort = null;
          }
        }
      })();
      // Prevent unhandled rejection when all waiters abort before connectPromise settles.
      createdPromise.catch(() => {});
      targetEntry.connecting = createdPromise;
      pending = createdPromise;
    }

    entry.connectWaiters += 1;
    try {
      await waitForPromiseWithSignal(pending, signal);
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("已取消 MCP 连接");
      }
      if (entry.evicted || !entry.bridge || sessionLazyPools.get(key) !== entry) {
        throw new Error("MCP 连接已被重置");
      }
      return entry;
    } finally {
      entry.connectWaiters = Math.max(0, entry.connectWaiters - 1);
      if (entry.connectWaiters === 0 && !entry.bridge && entry.connecting === pending) {
        entry.connectAbort?.abort(
          signal?.reason instanceof Error ? signal.reason : new Error("所有等待中的 MCP 连接已取消")
        );
        if (sessionLazyPools.get(key) === entry) {
          sessionLazyPools.delete(key);
          evictEntry(entry, true);
        }
      } else if (
        entry.connectWaiters === 0 &&
        entry.bridge &&
        entry.activeCalls === 0 &&
        sessionLazyPools.get(key) === entry
      ) {
        scheduleIdle(key, entry);
      }
    }
  }

  async callTool(
    exposedName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<ApiToolExecResult> {
    const lazy = this.lazyRoutes.get(exposedName);
    if (!lazy) return this.eagerBridge.callTool(exposedName, args, signal);
    const key = poolKey(this.sessionKey || "default", lazy.server.id);
    let entry: PooledLazyBridge;
    try {
      entry = await this.ensureLazyBridge(lazy.server, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      return {
        outputText: `懒加载 MCP「${lazy.server.name || lazy.server.id}」启动失败：${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
    const actualExposed = entry.exposedByOriginal.get(lazy.toolDef.name);
    if (!actualExposed || !entry.bridge) {
      return {
        outputText: `MCP「${lazy.server.name || lazy.server.id}」未提供工具 ${lazy.toolDef.name}`,
        isError: true,
      };
    }
    const current = entry.bridge.describeTool(actualExposed);
    if (
      this.scheduled &&
      (current?.readOnlyHint !== lazy.toolDef.readOnlyHint ||
        current?.destructiveHint !== lazy.toolDef.destructiveHint ||
        current?.readTrustKey !== lazy.toolDef.readTrustKey)
    ) {
      this.catalogCache.invalidate(lazy.server.id);
      return { outputText: "MCP 工具权限已更改，请重新获取工具列表", isError: true };
    }
    entry.activeCalls += 1;
    clearIdle(entry);
    try {
      const result = await entry.bridge.callTool(actualExposed, args, signal);
      const authExpiredError =
        Boolean(result.isError) &&
        /\b(?:http\s*(?:status\s*)?(?:401|403)|status(?:\s*code)?\s*(?:401|403)|401\s+unauthorized|403\s+forbidden|invalid_token|token\s+expired)\b/i.test(
          result.outputText ?? ""
        );
      if (
        !signal?.aborted &&
        result.isError &&
        (result.transportClosed || authExpiredError) &&
        sessionLazyPools.get(key) === entry
      ) {
        clearIdle(entry);
        sessionLazyPools.delete(key);
        const dead = entry.bridge;
        entry.bridge = null;
        void dead?.dispose().catch(() => {});
      }
      return result;
    } catch (err) {
      // Single-tool timeout or per-call AbortSignal cancellation must NOT evict or tear down
      // a live shared MCP server while sibling concurrent calls or future turns rely on it.
      const callerAbortedOrTimedOut =
        Boolean(signal?.aborted) ||
        (err instanceof Error && (err.name === "AbortError" || /timed?\s*out|timeout/i.test(err.message)));
      if (!callerAbortedOrTimedOut && sessionLazyPools.get(key) === entry) {
        clearIdle(entry);
        sessionLazyPools.delete(key);
        const dead = entry.bridge;
        entry.bridge = null;
        void dead?.dispose().catch(() => {});
      }
      throw err;
    } finally {
      entry.activeCalls = Math.max(0, entry.activeCalls - 1);
      if (sessionLazyPools.get(key) === entry) {
        if (entry.stale && entry.activeCalls === 0) {
          sessionLazyPools.delete(key);
          evictEntry(entry, true);
        } else {
          scheduleIdle(key, entry);
        }
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.scheduled && this.sessionKey) await disposeSessionMcpPool(this.sessionKey);
    await this.eagerBridge.dispose();
  }
}
