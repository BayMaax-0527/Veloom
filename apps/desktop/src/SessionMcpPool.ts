import { createHash } from "node:crypto";
import {
  ExternalMcpBridge,
  buildExposedMcpToolName,
  inferMcpToolKind,
  normalizeMcpInputSchema,
  type ApiToolDefinition,
  type ApiToolExecResult,
} from "@veloom/acp-gateway";
import { distinguishMcpInstances, type McpLazyToolDef, type McpServerConfig } from "@veloom/shared/Types.js";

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
  idleTimer: ReturnType<typeof setTimeout> | null;
  activeCalls: number;
  exposedByOriginal: Map<string, string>;
}

const sessionLazyPools = new Map<string, PooledLazyBridge>();

function poolKey(sessionKey: string, serverId: string): string {
  return `${sessionKey}::${serverId}`;
}

function serverFingerprint(srv: McpServerConfig): string {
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
        env: srv.env ?? {},
        headers: srv.headers ?? {},
        connectTimeoutMs: srv.connectTimeoutMs ?? 0,
        toolTimeoutMs: srv.toolTimeoutMs ?? 0,
      })
    )
    .digest("hex");
}

function clearIdle(entry: PooledLazyBridge): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

function scheduleIdle(key: string, entry: PooledLazyBridge): void {
  clearIdle(entry);
  if (entry.activeCalls > 0 || !entry.bridge) return;
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null;
    if (entry.activeCalls > 0) return;
    if (sessionLazyPools.get(key) === entry) {
      sessionLazyPools.delete(key);
    }
    void entry.bridge?.dispose().catch(() => {});
    entry.bridge = null;
  }, lazyIdleTimeoutMs);
  entry.idleTimer.unref?.();
}

export async function disposeSessionMcpPool(sessionKey: string): Promise<void> {
  const prefix = `${sessionKey}::`;
  const matching: Array<[string, PooledLazyBridge]> = [];
  for (const [k, entry] of sessionLazyPools) {
    if (k.startsWith(prefix)) matching.push([k, entry]);
  }
  await Promise.all(
    matching.map(async ([k, entry]) => {
      clearIdle(entry);
      sessionLazyPools.delete(k);
      const bridge = entry.bridge;
      entry.bridge = null;
      await bridge?.dispose().catch(() => {});
    })
  );
}

export async function disposeAllSessionMcpPools(): Promise<void> {
  const entries = [...sessionLazyPools.entries()];
  sessionLazyPools.clear();
  await Promise.all(
    entries.map(async ([, entry]) => {
      clearIdle(entry);
      const bridge = entry.bridge;
      entry.bridge = null;
      await bridge?.dispose().catch(() => {});
    })
  );
}

/**
 * Evicts all pooled Computer Use MCP bridges immediately so subsequent calls spawn a fresh proxy,
 * while optionally delaying `bridge.dispose()` briefly so an in-flight emergency-stop `cua_reset`
 * can finish flushing to the killed upstream process.
 */
export function invalidateComputerUseMcpPools(disposeDelayMs = 1100): void {
  const stale: ExternalMcpBridge[] = [];
  for (const [k, entry] of [...sessionLazyPools.entries()]) {
    if (!isComputerUseMcpServer({ id: entry.serverId, name: "" })) continue;
    clearIdle(entry);
    sessionLazyPools.delete(k);
    if (entry.bridge) {
      stale.push(entry.bridge);
      entry.bridge = null;
    }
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

  constructor(options: { sessionKey?: string; fetchImpl?: typeof fetch; scheduled?: boolean }) {
    this.sessionKey = options.sessionKey;
    this.fetchImpl = options.fetchImpl;
    this.scheduled = Boolean(options.scheduled);
    this.eagerBridge = new ExternalMcpBridge(options.fetchImpl);
  }

  async connectServers(
    servers: McpServerConfig[],
    connectTimeoutMs = 10_000,
    signal?: AbortSignal
  ): Promise<{ tools: ApiToolDefinition[]; warnings: string[] }> {
    const enabled = servers.filter(
      (s) => s.enabled !== false && (!this.scheduled || !isComputerUseMcpServer(s))
    );
    const eagerServers: McpServerConfig[] = [];
    const lazyServers: McpServerConfig[] = [];

    for (const srv of distinguishMcpInstances(enabled)) {
      if (srv.sessionScopedLazy && this.sessionKey && !this.scheduled && srv.lazyToolDefs?.length) {
        lazyServers.push(srv);
      } else {
        eagerServers.push(srv);
      }
    }

    const eagerResult =
      eagerServers.length > 0
        ? await this.eagerBridge.connectServers(eagerServers, connectTimeoutMs, signal)
        : { tools: [], warnings: [] };

    for (const t of eagerResult.tools) this.usedNames.add(t.name);

    const lazyTools: ApiToolDefinition[] = [];
    for (const srv of lazyServers) {
      for (const toolDef of srv.lazyToolDefs ?? []) {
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
      warnings: eagerResult.warnings,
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
            ? createHash("sha256")
                .update(JSON.stringify([lazy.server.id, lazy.toolDef.name, "lazy-readonly"]))
                .digest("hex")
            : undefined,
        readOnlyHint: lazy.toolDef.readOnlyHint,
        destructiveHint: lazy.toolDef.destructiveHint,
      };
    }
    return this.eagerBridge.describeTool(exposedName);
  }

  private async ensureLazyBridge(server: McpServerConfig, signal?: AbortSignal): Promise<PooledLazyBridge> {
    const key = poolKey(this.sessionKey || "default", server.id);
    const fp = serverFingerprint(server);
    let entry = sessionLazyPools.get(key);
    if (entry && entry.fingerprint !== fp) {
      clearIdle(entry);
      const stale = entry.bridge;
      entry.bridge = null;
      sessionLazyPools.delete(key);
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
        idleTimer: null,
        activeCalls: 0,
        exposedByOriginal: new Map(),
      };
      sessionLazyPools.set(key, entry);
    }
    clearIdle(entry);
    if (entry.bridge) return entry;
    if (!entry.connecting) {
      const targetEntry = entry;
      targetEntry.connecting = (async () => {
        const bridge = new ExternalMcpBridge(this.fetchImpl);
        const timeout =
          server.connectTimeoutMs && server.connectTimeoutMs > 0 ? server.connectTimeoutMs : 120_000;
        const connected = await bridge.connectServers([server], timeout, signal);
        if (connected.warnings.length > 0 && connected.tools.length === 0) {
          await bridge.dispose().catch(() => {});
          throw new Error(connected.warnings[0]);
        }
        targetEntry.exposedByOriginal.clear();
        for (const t of connected.tools) {
          const desc = bridge.describeTool(t.name);
          if (desc) targetEntry.exposedByOriginal.set(desc.originalToolName, t.name);
        }
        targetEntry.bridge = bridge;
        return bridge;
      })();
    }
    try {
      await entry.connecting;
      return entry;
    } catch (err) {
      if (sessionLazyPools.get(key) === entry) sessionLazyPools.delete(key);
      throw err;
    } finally {
      entry.connecting = null;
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
    entry.activeCalls += 1;
    clearIdle(entry);
    try {
      const result = await entry.bridge.callTool(actualExposed, args, signal);
      if (
        result.isError &&
        /not connected|closed|epipe|broken pipe|eof|transport/i.test(result.outputText) &&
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
      if (sessionLazyPools.get(key) === entry) {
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
        scheduleIdle(key, entry);
      }
    }
  }

  async dispose(): Promise<void> {
    await this.eagerBridge.dispose();
  }
}
