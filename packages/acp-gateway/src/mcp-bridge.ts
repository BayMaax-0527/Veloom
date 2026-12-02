import { createHash } from "node:crypto";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerConfig } from "../../shared/src/types.js";
import type { ApiToolDefinition, ApiToolExecResult } from "./api-client.js";

interface ConnectedMcpServer {
  server: McpServerConfig;
  client: McpClient;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
}

interface RoutedMcpTool {
  exposedName: string;
  serverId: string;
  serverName: string;
  originalToolName: string;
  readTrustKey?: string;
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
  private readonly connections: ConnectedMcpServer[] = [];
  private readonly routes = new Map<string, RoutedMcpTool>();

  async connectServers(
    servers: McpServerConfig[],
    connectTimeoutMs = 10_000
  ): Promise<{ tools: ApiToolDefinition[]; warnings: string[] }> {
    const enabled = servers.filter((s) => s.enabled !== false);
    const tools: ApiToolDefinition[] = [];
    const warnings: string[] = [];
    const usedNames = new Set<string>();

    const results = await Promise.all(
      enabled.map(async (srv) => {
        const client = new McpClient({ name: "veloom-api-mcp-bridge", version: "0.1.0" });
        let transport: StdioClientTransport | StreamableHTTPClientTransport | null = null;
        try {
          if (srv.transport === "stdio") {
            if (!srv.command?.trim()) {
              return { srv, error: "缺少启动命令 (command)" };
            }
            const env: Record<string, string> = {};
            for (const [k, v] of Object.entries(process.env)) {
              if (typeof v === "string") env[k] = v;
            }
            env.PATH = `${env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin`;
            for (const [k, v] of Object.entries(srv.env ?? {})) {
              env[k] = v;
            }
            transport = new StdioClientTransport({
              command: srv.command.trim(),
              args: srv.args ?? [],
              env,
              stderr: "pipe",
            });
          } else if (srv.transport === "http") {
            if (!srv.url?.trim()) {
              return { srv, error: "缺少服务 URL" };
            }
            const requestInit =
              srv.headers && Object.keys(srv.headers).length > 0
                ? { headers: srv.headers }
                : undefined;
            transport = new StreamableHTTPClientTransport(
              new URL(srv.url.trim()),
              requestInit ? { requestInit } : undefined
            );
          } else {
            return { srv, error: `不支持的传输方式: ${String(srv.transport)}` };
          }

          const signal = AbortSignal.timeout(connectTimeoutMs);
          await client.connect(transport, { timeout: connectTimeoutMs, signal });
          const listed = await client.listTools(undefined, { timeout: connectTimeoutMs, signal });

          return {
            srv,
            client,
            transport,
            tools: listed.tools ?? [],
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
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })
    );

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
  } | null {
    const route = this.routes.get(exposedName);
    if (!route) return null;
    return {
      serverId: route.serverId,
      serverName: route.serverName,
      originalToolName: route.originalToolName,
      readTrustKey: route.readTrustKey,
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
