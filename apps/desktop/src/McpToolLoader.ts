import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";

export const LOAD_MCP_TOOLS_NAME = "veloom_load_mcp_tools";
export const DEFAULT_MCP_ON_DEMAND_THRESHOLD = 12;
export const DEFAULT_MCP_CATALOG_DESC_MAX_LEN = 120;

export interface OfferedMcpToolEntry {
  serverId: string;
  serverName: string;
  /** Original raw MCP tool name (may include hyphens, dots, colons, slashes, etc.). */
  rawName: string;
  /** Exposed model-facing tool name (e.g., mcp__server__tool). */
  exposedName: string;
  definition: ApiToolDefinition;
}

export interface McpToolLoaderOptions {
  /** Defer MCP tools behind `veloom_load_mcp_tools` when total offered tools exceed this count. */
  threshold?: number;
  /** Maximum characters for each tool's 1-line catalog description. */
  descriptionMaxLength?: number;
  /** Optional shared per-session persistence map: sessionId -> serverId -> Set<rawName>. */
  sessionStore?: Map<string, Map<string, Set<string>>>;
}

export interface LoadMcpToolsResult {
  ok: boolean;
  serverId?: string;
  serverName?: string;
  loaded: string[];
  alreadyLoaded: string[];
  definitions: ApiToolDefinition[];
  error?: string;
  unknownTools?: string[];
  availableTools?: string[];
}

interface ServerCatalogBucket {
  serverId: string;
  serverName: string;
  byRawName: Map<string, OfferedMcpToolEntry>;
  byExposedName: Map<string, OfferedMcpToolEntry>;
}

function truncateCodePointSafe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, Math.max(0, maxLen));
  let cut = maxLen - 3;
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${text.slice(0, cut).trimEnd()}...`;
}

function summarizeOneLineDescription(rawDescription: string, serverName: string, maxLen: number): string {
  const cleanedPrefix = rawDescription
    .trim()
    .replace(new RegExp(`^\\[MCP:\\s*${serverName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\s*`, "i"), "")
    .replace(/^\[MCP:[^\]]+\]\s*/i, "");
  const firstLine = cleanedPrefix.split(/\r?\n/, 1)[0] ?? "";
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return truncateCodePointSafe(collapsed, maxLen);
}

/**
 * Clean-room native MCP On-Demand Loader:
 * - Tracks per-session loaded raw MCP tool names (preserving `-`, `.`, `:`, `/`, etc.).
 * - Defers MCP tool schemas behind `veloom_load_mcp_tools` once the total count exceeds `threshold`.
 * - Renders a concise 1-line-per-tool system prompt catalog grouped by server.
 * - Reconciles gracefully when an MCP server refreshes its tool list without bricking the session.
 */
export class McpToolLoader {
  private readonly threshold: number;
  private readonly descriptionMaxLength: number;
  private readonly sessionStore: Map<string, Map<string, Set<string>>>;
  private readonly servers = new Map<string, ServerCatalogBucket>();
  private totalOffered = 0;

  constructor(options: McpToolLoaderOptions = {}) {
    this.threshold =
      typeof options.threshold === "number" && Number.isFinite(options.threshold) && options.threshold >= 0
        ? Math.floor(options.threshold)
        : DEFAULT_MCP_ON_DEMAND_THRESHOLD;
    this.descriptionMaxLength =
      typeof options.descriptionMaxLength === "number" && options.descriptionMaxLength >= 20
        ? Math.floor(options.descriptionMaxLength)
        : DEFAULT_MCP_CATALOG_DESC_MAX_LEN;
    this.sessionStore = options.sessionStore ?? new Map();
  }

  get offeredCount(): number {
    return this.totalOffered;
  }

  /**
   * Publishes or refreshes the active MCP tool catalog and reconciles loaded sets.
   * When `options.sessionId` is provided, pruning is strictly scoped to that session so
   * other sessions' loaded MCP tools are never wiped. When `options.skipPrune` is true
   * (e.g. read-only / local-only / noExtensions turns), existing loaded sets are preserved.
   */
  reconcile(
    entries: readonly OfferedMcpToolEntry[],
    options?: { sessionId?: string; skipPrune?: boolean }
  ): void {
    const nextServers = new Map<string, ServerCatalogBucket>();
    let count = 0;

    for (const entry of entries) {
      const serverId = entry.serverId.trim();
      const rawName = entry.rawName.trim();
      const exposedName = entry.exposedName.trim();
      if (!serverId || !rawName || !exposedName) continue;
      let bucket = nextServers.get(serverId);
      if (!bucket) {
        bucket = {
          serverId,
          serverName: entry.serverName.trim() || serverId,
          byRawName: new Map(),
          byExposedName: new Map(),
        };
        nextServers.set(serverId, bucket);
      }
      bucket.byRawName.set(rawName, entry);
      bucket.byExposedName.set(exposedName, entry);
      count += 1;
    }

    this.servers.clear();
    for (const [id, bucket] of nextServers) {
      this.servers.set(id, bucket);
    }
    this.totalOffered = count;

    if (options?.skipPrune) return;

    const prunePerServer = (perServer: Map<string, Set<string>>): void => {
      for (const [serverId, loadedNames] of perServer) {
        const bucket = this.servers.get(serverId);
        if (!bucket) {
          perServer.delete(serverId);
          continue;
        }
        for (const rawName of [...loadedNames]) {
          if (!bucket.byRawName.has(rawName)) {
            loadedNames.delete(rawName);
          }
        }
        if (loadedNames.size === 0) {
          perServer.delete(serverId);
        }
      }
    };

    // Gracefully prune stale tool names on refreshed servers without wiping other sessions.
    if (options?.sessionId !== undefined) {
      const targetPerServer = this.sessionStore.get(options.sessionId);
      if (targetPerServer) prunePerServer(targetPerServer);
      return;
    }

    for (const perServer of this.sessionStore.values()) {
      prunePerServer(perServer);
    }
  }

  shouldDefer(): boolean {
    if (this.totalOffered === 0) return false;
    return this.totalOffered > this.threshold;
  }

  getActiveTools(sessionId: string): ApiToolDefinition[] {
    if (this.totalOffered === 0) return [];
    if (!this.shouldDefer()) {
      const all: ApiToolDefinition[] = [];
      for (const bucket of this.servers.values()) {
        for (const entry of bucket.byRawName.values()) {
          all.push(entry.definition);
        }
      }
      return all;
    }
    const perServer = this.sessionStore.get(sessionId);
    if (!perServer || perServer.size === 0) return [];
    const active: ApiToolDefinition[] = [];
    for (const [serverId, loadedNames] of perServer) {
      const bucket = this.servers.get(serverId);
      if (!bucket) continue;
      for (const rawName of loadedNames) {
        const entry = bucket.byRawName.get(rawName);
        if (entry) active.push(entry.definition);
      }
    }
    return active;
  }

  getLoadedToolNames(sessionId: string, serverId?: string): string[] {
    const perServer = this.sessionStore.get(sessionId);
    if (!perServer) return [];
    if (serverId) {
      return [...(perServer.get(serverId) ?? [])];
    }
    const all: string[] = [];
    for (const set of perServer.values()) {
      all.push(...set);
    }
    return all;
  }

  getLoaderToolDefinition(): ApiToolDefinition {
    return {
      name: LOAD_MCP_TOOLS_NAME,
      kind: "read",
      concurrencySafe: true,
      description:
        "Load deferred MCP tools from a connected server into your active tool list for the next step. Use server and tool names exactly as shown in the on-demand MCP catalog in the system prompt.",
      inputSchema: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description: "Server id or server name from the on-demand MCP catalog",
          },
          tools: {
            type: "array",
            description: "Exact tool names to load (supports hyphens, dots, colons, slashes)",
            items: { type: "string" },
          },
        },
        required: ["server", "tools"],
      },
    };
  }

  buildSystemPromptCatalog(sessionId?: string): string {
    if (!this.shouldDefer()) return "";
    const perServer = sessionId ? this.sessionStore.get(sessionId) : undefined;
    const sections: string[] = [];

    const sortedBuckets = [...this.servers.values()].sort(
      (a, b) => a.serverName.localeCompare(b.serverName) || a.serverId.localeCompare(b.serverId)
    );

    for (const bucket of sortedBuckets) {
      const loadedSet = perServer?.get(bucket.serverId);
      const entries = [...bucket.byRawName.values()].sort((a, b) => a.rawName.localeCompare(b.rawName));
      if (entries.length === 0) continue;

      const lines = entries.map((entry) => {
        const summary = summarizeOneLineDescription(
          entry.definition.description || "",
          bucket.serverName,
          this.descriptionMaxLength
        );
        const loadedTag = loadedSet?.has(entry.rawName) ? " [loaded]" : "";
        return summary ? `- ${entry.rawName}${loadedTag}: ${summary}` : `- ${entry.rawName}${loadedTag}`;
      });
      const header =
        bucket.serverName === bucket.serverId
          ? `### MCP Server: ${bucket.serverId}`
          : `### MCP Server: ${bucket.serverName} (id: ${bucket.serverId})`;
      sections.push([header, lines.join("\n")].join("\n"));
    }

    if (sections.length === 0) return "";
    return [
      "<mcp_on_demand_catalog>",
      `Some connected MCP tools are deferred to keep your tool schema compact (${this.totalOffered} tools total).`,
      `Before calling any deferred MCP tool, call \`${LOAD_MCP_TOOLS_NAME}({ server, tools: [...] })\` using the exact server and tool names below. Loaded tools become callable on the very next step.`,
      ...sections,
      "</mcp_on_demand_catalog>",
    ].join("\n\n");
  }

  private resolveServerBucket(rawServer: string): { bucket?: ServerCatalogBucket; error?: string } {
    const query = rawServer.trim();
    if (!query) {
      return { error: "Missing required `server` name." };
    }
    const direct = this.servers.get(query);
    if (direct) return { bucket: direct };

    const byNameExact = [...this.servers.values()].filter((b) => b.serverName === query);
    if (byNameExact.length === 1) return { bucket: byNameExact[0] };

    const lower = query.toLowerCase();
    const byInsensitive = [...this.servers.values()].filter(
      (b) => b.serverId.toLowerCase() === lower || b.serverName.toLowerCase() === lower
    );
    if (byInsensitive.length === 1) return { bucket: byInsensitive[0] };
    if (byInsensitive.length > 1) {
      return {
        error: `Server "${query}" is ambiguous; specify the exact server id: ${byInsensitive
          .map((b) => `"${b.serverId}"`)
          .join(", ")}.`,
      };
    }

    const available = [...this.servers.values()].map((b) =>
      b.serverName === b.serverId ? b.serverId : `${b.serverName} (${b.serverId})`
    );
    return {
      error: `MCP server "${query}" is not available. Connected servers: ${available.join(", ") || "none"}.`,
    };
  }

  loadTools(sessionId: string, serverInput: string, requestedTools: readonly string[]): LoadMcpToolsResult {
    const resolved = this.resolveServerBucket(serverInput);
    if (!resolved.bucket) {
      return {
        ok: false,
        loaded: [],
        alreadyLoaded: [],
        definitions: [],
        error: resolved.error ?? "Unknown MCP server.",
      };
    }
    const bucket = resolved.bucket;
    const cleanedNames = requestedTools
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter((item) => item.length > 0);

    if (cleanedNames.length === 0) {
      return {
        ok: false,
        serverId: bucket.serverId,
        serverName: bucket.serverName,
        loaded: [],
        alreadyLoaded: [],
        definitions: [],
        error: `${LOAD_MCP_TOOLS_NAME} requires at least one non-empty tool name.`,
        availableTools: [...bucket.byRawName.keys()].sort(),
      };
    }

    const matched: OfferedMcpToolEntry[] = [];
    const unknown: string[] = [];
    const seen = new Set<string>();

    for (const candidate of cleanedNames) {
      const entry = bucket.byRawName.get(candidate) ?? bucket.byExposedName.get(candidate);
      if (!entry) {
        unknown.push(candidate);
        continue;
      }
      if (!seen.has(entry.rawName)) {
        seen.add(entry.rawName);
        matched.push(entry);
      }
    }

    if (unknown.length > 0) {
      const availableTools = [...bucket.byRawName.keys()].sort();
      return {
        ok: false,
        serverId: bucket.serverId,
        serverName: bucket.serverName,
        loaded: [],
        alreadyLoaded: [],
        definitions: [],
        unknownTools: unknown,
        availableTools,
        error: `MCP server "${bucket.serverName}" does not offer ${unknown
          .map((n) => `"${n}"`)
          .join(", ")}. Available tools: ${availableTools.slice(0, 20).join(", ")}${
          availableTools.length > 20 ? ` (+${availableTools.length - 20} more)` : ""
        }.`,
      };
    }

    let perServer = this.sessionStore.get(sessionId);
    if (!perServer) {
      perServer = new Map();
      this.sessionStore.set(sessionId, perServer);
    }
    let loadedSet = perServer.get(bucket.serverId);
    if (!loadedSet) {
      loadedSet = new Set();
      perServer.set(bucket.serverId, loadedSet);
    }

    const loaded: string[] = [];
    const alreadyLoaded: string[] = [];
    const definitions: ApiToolDefinition[] = [];

    for (const entry of matched) {
      definitions.push(entry.definition);
      if (loadedSet.has(entry.rawName)) {
        alreadyLoaded.push(entry.exposedName);
      } else {
        loadedSet.add(entry.rawName);
        loaded.push(entry.exposedName);
      }
    }

    return {
      ok: true,
      serverId: bucket.serverId,
      serverName: bucket.serverName,
      loaded,
      alreadyLoaded,
      definitions,
    };
  }

  executeLoadTool(
    sessionId: string,
    args: Record<string, unknown>,
    onDefinitionsLoaded?: (definitions: ApiToolDefinition[]) => void
  ): ApiToolExecResult {
    const server = typeof args.server === "string" ? args.server : "";
    const tools = Array.isArray(args.tools) ? (args.tools as string[]) : [];
    const result = this.loadTools(sessionId, server, tools);
    if (!result.ok) {
      return {
        isError: true,
        outputText: result.error ?? "Failed to load MCP tools.",
      };
    }
    if (result.definitions.length > 0) {
      onDefinitionsLoaded?.(result.definitions);
    }
    return {
      outputText: JSON.stringify({
        ok: true,
        serverId: result.serverId,
        serverName: result.serverName,
        loaded: result.loaded,
        alreadyLoaded: result.alreadyLoaded,
        message:
          result.loaded.length > 0
            ? `Loaded ${result.loaded.length} tool(s): ${result.loaded.join(", ")}. You can call them on the next step.`
            : `Requested tool(s) were already loaded: ${result.alreadyLoaded.join(", ")}.`,
      }),
    };
  }

  disposeSession(sessionId: string): void {
    this.sessionStore.delete(sessionId);
  }
}
