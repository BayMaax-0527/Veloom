import { createHash } from "node:crypto";
import { delimiter } from "node:path";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerConfig, McpTestResult } from "../../shared/src/Types.js";
import { resolvedMcpHttpMode } from "../../shared/src/PluginMarketplaceTypes.js";
import type { ApiToolDefinition, ApiToolExecResult } from "./ApiClient.js";

export function mcpConnectionError(error: unknown) {
  if ((error instanceof StreamableHTTPError || error instanceof SseError) && error.code) {
    return `MCP 服务返回 HTTP ${error.code}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export function createMcpClientTransport(server: McpServerConfig, fetchImpl?: typeof fetch) {
  if (server.transport === "http") {
    if (!server.url?.trim()) throw new Error("缺少服务 URL");
    const url = new URL(server.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("MCP 需要有效的 HTTP/S 服务地址");
    const RemoteTransport = resolvedMcpHttpMode(server) === "sse" ? SSEClientTransport : StreamableHTTPClientTransport;
    return new RemoteTransport(url, {
      fetch: fetchImpl,
      requestInit: { headers: server.headers, credentials: "omit" },
    });
  }
  if (server.transport !== "stdio" || !server.command?.trim()) throw new Error("缺少有效的 MCP 启动命令");
  const env = getDefaultEnvironment();
  if (process.platform !== "win32") {
    env.PATH = [...new Set([...(env.PATH ?? "").split(delimiter).filter(Boolean), "/opt/homebrew/bin", "/usr/local/bin"])].join(delimiter);
  }
  return new StdioClientTransport({
    command: server.command.trim(), args: server.args ?? [], env: { ...env, ...server.env }, stderr: "ignore",
  });
}

export async function listMcpTools(client: McpClient, options: { timeout: number; signal: AbortSignal }) {
  if (!client.getServerCapabilities()?.tools) return [];
  const tools = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined, options);
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error("MCP 工具列表返回了重复游标");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return tools;
}

async function connectMcpWithSignal(
  client: McpClient,
  transport: ReturnType<typeof createMcpClientTransport>,
  options: { timeout: number; signal: AbortSignal }
): Promise<void> {
  options.signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      void transport.close().catch(() => {});
      reject(options.signal.reason instanceof Error ? options.signal.reason : new Error("MCP 连接超时或已取消"));
    };
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([client.connect(transport, options), aborted]);
  } finally {
    if (onAbort) options.signal.removeEventListener("abort", onAbort);
  }
}

export async function testMcpConnection(srv: McpServerConfig, fetchImpl?: typeof fetch): Promise<McpTestResult> {
  const started = Date.now();
  const client = new McpClient({ name: "veloom-mcp-tester", version: "0.1.0" });
  let transport: ReturnType<typeof createMcpClientTransport> | undefined;
  try {
    transport = createMcpClientTransport(srv, fetchImpl);
    const options = { timeout: 25_000, signal: AbortSignal.timeout(25_000) };
    await connectMcpWithSignal(client, transport, options);
    const tools = await listMcpTools(client, options);
    return {
      ok: true,
      latencyMs: Date.now() - started,
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
      })),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      tools: [],
      error: mcpConnectionError(err),
    };
  } finally {
    try {
      await client.close();
    } catch {
      // ignore close errors
    }
    try {
      await transport?.close();
    } catch {
      // ignore transport close errors
    }
  }
}

interface ConnectedMcpServer {
  server: McpServerConfig;
  client: McpClient;
  transport: ReturnType<typeof createMcpClientTransport>;
}

interface RoutedMcpTool {
  exposedName: string;
  serverId: string;
  serverName: string;
  originalToolName: string;
  readTrustKey?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  client: McpClient;
}

function sanitizeSegment(raw: string, maxLen: number): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (cleaned || "tool").slice(0, maxLen);
}

function normalizeInputSchema(schema: unknown): Record<string, unknown> {
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    const rec = schema as Record<string, unknown>;
    return {
      type: typeof rec.type === "string" ? rec.type : "object",
      properties:
        rec.properties && typeof rec.properties === "object" && !Array.isArray(rec.properties)
          ? rec.properties
          : {},
      ...(Array.isArray(rec.required) ? { required: rec.required } : {}),
    };
  }
  return { type: "object", properties: {} };
}

function inferToolKind(toolName: string, description = ""): ApiToolDefinition["kind"] {
  const hay = `${toolName} ${description}`.toLowerCase();
  if (/(?:search|find|query|grep|list|browse)/.test(hay)) return "search";
  if (/(?:read|get|fetch|view|show|inspect|stat|describe)/.test(hay)) return "read";
  if (/(?:write|edit|update|create|upsert|delete|remove|patch|save|set|put|post)/.test(hay)) {
    return "edit";
  }
  if (/(?:run|exec|shell|command|bash|terminal|eval)/.test(hay)) return "execute";
  return "other";
}

function formatMcpContentResult(result: unknown): string {
  if (!result || typeof result !== "object") return String(result ?? "");
  const rec = result as { content?: unknown[]; structuredContent?: unknown };
  const parts: string[] = [];
  if (Array.isArray(rec.content)) {
    for (const block of rec.content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        parts.push(b.text);
      } else if (b.type === "resource" && b.resource && typeof b.resource === "object") {
        const r = b.resource as Record<string, unknown>;
        if (typeof r.text === "string") parts.push(r.text);
        else if (typeof r.uri === "string") parts.push(`[resource: ${r.uri}]`);
      } else if (b.type === "image") {
        parts.push(`[image: ${String(b.mimeType ?? "image/*")}]`);
      } else {
        parts.push(JSON.stringify(b));
      }
    }
  }
  if (parts.length === 0 && rec.structuredContent !== undefined) {
    parts.push(JSON.stringify(rec.structuredContent, null, 2));
  }
  const merged = parts.join("\n").trim() || JSON.stringify(result);
  return merged.length > 24_000
    ? `${merged.slice(0, 24_000)}\n…（MCP 返回已截断，共 ${merged.length} 字符）`
    : merged;
}

/**
 * Bridges user-configured external MCP servers (stdio & Streamable HTTP)
 * into Direct LLM API turns (OpenAI / Anthropic / Gemini), with automatic
 * tool-name sanitization, timeout protection, and clean teardown.
 */
export class ExternalMcpBridge {
  constructor(private readonly fetchImpl?: typeof fetch) {}
  private readonly connections: ConnectedMcpServer[] = [];
  private readonly routes = new Map<string, RoutedMcpTool>();
  private disposed = false;

  async connectServers(
    servers: McpServerConfig[],
    connectTimeoutMs = 10_000, signal?: AbortSignal
  ): Promise<{ tools: ApiToolDefinition[]; warnings: string[] }> {
    if (this.disposed || signal?.aborted) {
      return { tools: [], warnings: [] };
    }
    const enabled = servers.filter((s) => s.enabled !== false);
    const tools: ApiToolDefinition[] = [];
    const warnings: string[] = [];
    const usedNames = new Set<string>();

    const results = await Promise.all(
      enabled.map(async (srv) => {
        const client = new McpClient({ name: "veloom-api-mcp-bridge", version: "0.1.0" });
        let transport: ReturnType<typeof createMcpClientTransport> | null = null;
        try {
          transport = createMcpClientTransport(srv, this.fetchImpl);
          const deadline = AbortSignal.timeout(connectTimeoutMs);
          const options = { timeout: connectTimeoutMs, signal: signal ? AbortSignal.any([signal, deadline]) : deadline };
          await connectMcpWithSignal(client, transport, options);
          const listed = await listMcpTools(client, options);
          if (this.disposed || options.signal.aborted) {
            await client.close().catch(() => {});
            await transport.close().catch(() => {});
            return { srv, error: "连接已取消" };
          }

          return {
            srv,
            client,
            transport,
            tools: listed,
          };
        } catch (err) {
          try {
            await client.close();
          } catch {
            // ignore
          }
          try {
            await transport?.close();
          } catch {
            // ignore
          }
          return {
            srv,
            error: mcpConnectionError(err),
          };
        }
      })
    );

    if (this.disposed || signal?.aborted) {
      await Promise.all(
        results.map(async (item) => {
          if ("client" in item && item.client) await item.client.close().catch(() => {});
          if ("transport" in item && item.transport) await item.transport.close().catch(() => {});
        })
      );
      return { tools: [], warnings: [] };
    }

    for (const item of results) {
      if ("error" in item && item.error) {
        warnings.push(`MCP「${item.srv.name || item.srv.id}」连接失败：${item.error}`);
        continue;
      }
      if (!item.client || !item.transport) continue;
      this.connections.push({
        server: item.srv,
        client: item.client,
        transport: item.transport,
      });

      const srvSlug = sanitizeSegment(item.srv.id || item.srv.name, 20);
      for (const tool of item.tools ?? []) {
        const toolSlug = sanitizeSegment(tool.name, 34);
        let exposedName = `mcp__${srvSlug}__${toolSlug}`.slice(0, 64);
        let suffix = 2;
        while (usedNames.has(exposedName)) {
          exposedName = `mcp__${srvSlug}__${toolSlug.slice(0, 28)}_${suffix}`.slice(0, 64);
          suffix += 1;
        }
        usedNames.add(exposedName);

        this.routes.set(exposedName, {
          exposedName,
          serverId: item.srv.id,
          serverName: item.srv.name || item.srv.id,
          originalToolName: tool.name,
          readTrustKey: tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true
            ? createHash("sha256").update(JSON.stringify([item.srv, item.client.getServerVersion(), tool])).digest("hex")
            : undefined,
          readOnlyHint: typeof tool.annotations?.readOnlyHint === "boolean" ? tool.annotations.readOnlyHint : undefined,
          destructiveHint: typeof tool.annotations?.destructiveHint === "boolean" ? tool.annotations.destructiveHint : undefined,
          client: item.client,
        });

        const kind = inferToolKind(tool.name, tool.description);
        tools.push({
          name: exposedName,
          kind,
          description: `[MCP: ${item.srv.name || item.srv.id}] ${tool.description || tool.name}`,
          inputSchema: normalizeInputSchema(tool.inputSchema),
        });
      }
    }

    return { tools, warnings };
  }

  hasTool(exposedName: string): boolean {
    return this.routes.has(exposedName);
  }

  describeTool(exposedName: string): {
    serverId: string;
    serverName: string;
    originalToolName: string;
    readTrustKey?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  } | null {
    const route = this.routes.get(exposedName);
    if (!route) return null;
    return {
      serverId: route.serverId,
      serverName: route.serverName,
      originalToolName: route.originalToolName,
      readTrustKey: route.readTrustKey,
      readOnlyHint: route.readOnlyHint,
      destructiveHint: route.destructiveHint,
    };
  }

  async callTool(
    exposedName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<ApiToolExecResult> {
    const route = this.routes.get(exposedName);
    if (!route) {
      return { outputText: `未找到 MCP 工具：${exposedName}`, isError: true };
    }
    try {
      const res = await route.client.callTool(
        { name: route.originalToolName, arguments: args }, undefined, { timeout: 30_000, signal });
      const outputText = formatMcpContentResult(res);
      const isError = Boolean((res as { isError?: boolean })?.isError);
      return { outputText, isError };
    } catch (err) {
      return {
        outputText: `MCP 工具「${route.serverName}/${route.originalToolName}」调用失败：${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.routes.clear();
    const list = this.connections.splice(0, this.connections.length);
    await Promise.all(
      list.map(async (conn) => {
        try {
          await conn.client.close();
        } catch {
          // ignore
        }
        try {
          await conn.transport.close();
        } catch {
          // ignore
        }
      })
    );
  }
}
