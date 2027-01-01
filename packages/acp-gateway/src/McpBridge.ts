import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig, McpTestResult } from "@veloom/shared";
import {
  assertAllowedMcpServer,
  getBlockedClaudePolicyReason,
  isBlockedMcpServer,
} from "@veloom/shared/BlockedProviders.js";
import {
  distinguishMcpInstances,
  resolvedMcpHttpMode,
  VELOOM_CHARTS_PLUGIN_ID,
} from "@veloom/shared/PluginMarketplaceTypes.js";
import { sanitizeRuntimeEnvVars } from "@veloom/shared/SecurityRules.js";
import type { ApiToolDefinition, ApiToolExecResult } from "./ApiClient.js";

export const MCP_CREDENTIALS_UNAVAILABLE_ERROR =
  "本地凭据无法读取（如刚切换开发版/打包版或系统钥匙串变更），请前往「插件」重新授权或导入凭据";

export function mcpConnectionError(error: unknown) {
  if ((error instanceof StreamableHTTPError || error instanceof SseError) && error.code) {
    if (error.code === 401) {
      return "MCP 服务返回 HTTP 401（未授权或凭据已过期，请前往「插件」重新授权或停用该服务）";
    }
    if (error.code === 403) {
      return "MCP 服务返回 HTTP 403（当前凭据缺少访问权限，请检查「插件」授权范围）";
    }
    return `MCP 服务返回 HTTP ${error.code}`;
  }
  return error instanceof Error ? error.message : String(error);
}

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
] as const;

function collectExtraUnixBinDirs(): string[] {
  const home = homedir();
  const dirs = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".local", "bin"),
    join(home, ".volta", "bin"),
    join(home, ".fnm", "current", "bin"),
    join(home, ".local", "share", "mise", "shims"),
    join(home, ".cargo", "bin"),
  ];
  if (process.env.NVM_BIN) {
    dirs.unshift(process.env.NVM_BIN);
  } else {
    try {
      const nvmDir = join(home, ".nvm", "versions", "node");
      const versions = readdirSync(nvmDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      if (versions[0]) dirs.push(join(nvmDir, versions[0], "bin"));
    } catch {
      // nvm not installed
    }
  }
  return dirs;
}

// Classify a bounded stderr tail. Never forward raw process output, arguments or environment.
const diagnostics = new WeakMap<StdioClientTransport, () => string>();
function startupError(transport: ReturnType<typeof createMcpClientTransport>, error: unknown) {
  if (!(transport instanceof StdioClientTransport)) return mcpConnectionError(error);
  const tail = diagnostics.get(transport)?.().toLowerCase() ?? "";
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT" || tail.includes("command not found")) return "找不到启动命令，请检查安装和命令路径";
  if (code === "EACCES" || tail.includes("permission denied")) return "没有运行此命令的权限";
  if (tail.includes("database connection configuration is required")) return "请配置数据库连接字符串 DSN";
  if (
    tail.includes("importerror") ||
    tail.includes("modulenotfounderror") ||
    tail.includes("cannot find module")
  )
    return "依赖缺失或版本不兼容，请检查软件包和运行环境";
  if (tail.includes("usage:") || tail.includes("unknown option")) return "启动参数无效，请检查命令和传输方式";
  if (tail.includes("eaddrinuse")) return "服务端口已被占用";
  if (tail.includes("is required") || tail.includes("missing required"))
    return "缺少必需的启动参数或环境变量";
  if (error instanceof Error && error.name === "TimeoutError") return "MCP 启动超时";
  return "本机 MCP 未完成连接，请检查启动命令、依赖和环境变量";
}

const MANAGED_CUA_ENV_KEYS = (
  "VELOOM_CUA_UPSTREAM_CMD VELOOM_CUA_UPSTREAM_ARGS VELOOM_CUA_BRIDGE_ENDPOINT " +
  "VELOOM_CUA_BRIDGE_TOKEN VELOOM_CUA_OBSERVER_TOKEN VELOOM_CUA_SESSION_ID " +
  "VELOOM_CUA_VISION_ENABLED VELOOM_CUA_REQUIRE_FALLBACK_CONFIRM " +
  "VELOOM_SELF_PID VELOOM_SELF_BUNDLE_ID"
).split(" ");

export function resolveStdioMcpEnv(server: McpServerConfig): Record<string, string> {
  const env = getDefaultEnvironment();
  for (const key of PROXY_ENV_KEYS) {
    const val = process.env[key];
    if (val && !(key in env)) env[key] = val;
  }
  if (process.platform !== "win32") {
    env.PATH = [
      ...new Set([...(env.PATH ?? "").split(delimiter).filter(Boolean), ...collectExtraUnixBinDirs()]),
    ].join(delimiter);
  }
  const safeServerEnv = sanitizeRuntimeEnvVars(server.env, {
    blockPath: true,
    allowNonControlVeloom: true,
  });
  const isHostNodePlugin =
    server.source === "plugin" &&
    server.command?.trim() === process.execPath &&
    server.env?.ELECTRON_RUN_AS_NODE === "1";
  const isBoundChartsPlugin =
    server.source === "plugin" &&
    server.id === `plugin:${VELOOM_CHARTS_PLUGIN_ID}:charts` &&
    typeof server.env?.VELOOM_PROJECT_ROOT === "string";
  const isManagedCuaProxy =
    isHostNodePlugin &&
    server.id === "plugin:veloom.tool.computer-use:cua" &&
    typeof server.args?.[0] === "string" &&
    /(?:^|[\\/])cua-proxy\.js$/i.test(server.args[0]);
  const managedCuaEnv: Record<string, string> = {};
  if (isManagedCuaProxy && server.env) {
    for (const key of MANAGED_CUA_ENV_KEYS) {
      const value = server.env[key];
      if (typeof value === "string") managedCuaEnv[key] = value;
    }
  }
  return {
    ...env,
    ...safeServerEnv,
    ...(isHostNodePlugin ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    ...(isBoundChartsPlugin ? { VELOOM_PROJECT_ROOT: server.env!.VELOOM_PROJECT_ROOT } : {}),
    ...managedCuaEnv,
  };
}

export function createMcpClientTransport(
  server: McpServerConfig,
  fetchImpl?: typeof fetch,
  forceHttpMode?: "streamable" | "sse"
) {
  assertAllowedMcpServer(server);
  if (server.transport === "http") {
    if (!server.url?.trim()) throw new Error("缺少服务 URL");
    const url = new URL(server.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new Error("MCP 需要有效的 HTTP/S 服务地址");
    const mode = forceHttpMode ?? resolvedMcpHttpMode(server);
    const RemoteTransport = mode === "sse" ? SSEClientTransport : StreamableHTTPClientTransport;
    return new RemoteTransport(url, {
      fetch: fetchImpl,
      requestInit: { headers: server.headers, credentials: "omit" },
    });
  }
  if (server.transport !== "stdio" || !server.command?.trim()) throw new Error("缺少有效的 MCP 启动命令");
  const mergedEnv = resolveStdioMcpEnv(server);
  const transport = new StdioClientTransport({
    command: server.command.trim(),
    args: server.args ?? [],
    env: mergedEnv,
    stderr: "pipe",
  });
  let tail = "";
  transport.stderr?.on("data", (data: Buffer) => {
    tail = (tail + data.toString("utf8")).slice(-4096);
  });
  diagnostics.set(transport, () => tail);
  return transport;
}

function shouldFallbackToSse(server: McpServerConfig, err: unknown): boolean {
  if (server.transport !== "http" || resolvedMcpHttpMode(server) === "sse") return false;
  if (err instanceof StreamableHTTPError) {
    return err.code === 404 || err.code === 405 || err.code === 406 || err.code === 415 || err.code === 501;
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\b(404|405|406|415|501)\b|text\/event-stream|invalid content type|not acceptable/i.test(msg);
}

async function closeMcpClientAndTransport(
  client: McpClient | null | undefined,
  transport: ReturnType<typeof createMcpClientTransport> | null | undefined,
  isStdio?: boolean
): Promise<void> {
  const pid =
    transport && (isStdio || transport instanceof StdioClientTransport)
      ? (transport as { pid?: number | null }).pid
      : null;
  // Terminate the POSIX process tree BEFORE closing stdio transport so grandchildren are not
  // reparented to PID 1 before descendant enumeration runs.
  if (typeof pid === "number" && pid > 0) {
    await terminateMcpProcessTree(pid);
  }
  try {
    await client?.close();
  } catch {
    // ignore close errors
  }
  try {
    await transport?.close();
  } catch {
    // ignore transport close errors
  }
}

async function connectMcpWithFallback(
  client: McpClient,
  server: McpServerConfig,
  options: { timeout: number; signal: AbortSignal },
  fetchImpl?: typeof fetch
): Promise<ReturnType<typeof createMcpClientTransport>> {
  const primary = createMcpClientTransport(server, fetchImpl);
  try {
    await connectMcpWithSignal(client, primary, options);
    return primary;
  } catch (err) {
    await closeMcpClientAndTransport(null, primary, server.transport === "stdio");
    if (!shouldFallbackToSse(server, err) || options.signal.aborted) {
      if (primary instanceof StdioClientTransport) throw new Error(startupError(primary, err));
      throw err;
    }
    const sse = createMcpClientTransport(server, fetchImpl, "sse");
    try {
      await connectMcpWithSignal(client, sse, options);
      return sse;
    } catch {
      await closeMcpClientAndTransport(null, sse, false);
      throw err;
    }
  }
}

const MAX_MCP_TOOL_PAGES = 50;
const MAX_MCP_IMAGE_BYTES = 15 * 1024 * 1024;
const EXECUTION_SENSITIVE_ENV_KEYS = new Set([
  "PATH",
  "NODE_OPTIONS",
  "PYTHONPATH",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
]);

function detectMcpImageMime(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP")
    return "image/webp";
  return null;
}

export async function listMcpTools(client: McpClient, options: { timeout: number; signal: AbortSignal }) {
  if (!client.getServerCapabilities()?.tools) return [];
  const tools = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  do {
    if (++pages > MAX_MCP_TOOL_PAGES) throw new Error("MCP 工具列表分页超出上限");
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
      void closeMcpClientAndTransport(null, transport);
      reject(
        options.signal.reason instanceof Error ? options.signal.reason : new Error("MCP 连接超时或已取消")
      );
    };
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  });
  const connecting = client.connect(transport, options);
  connecting.catch(() => {});
  try {
    await Promise.race([connecting, aborted]);
  } finally {
    if (onAbort) options.signal.removeEventListener("abort", onAbort);
  }
}

const lastCalls = new Map<string, number>();
const noTools = "服务已连接，但没有返回任何工具。请检查授权、启动模式或配置。";
function connectionKey(server: McpServerConfig) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        server.id,
        server.transport,
        server.command,
        server.args,
        server.env,
        server.url,
        server.httpMode,
        server.headers,
      ])
    )
    .digest("hex");
}

export async function testMcpConnection(
  srv: McpServerConfig,
  fetchImpl?: typeof fetch,
  checkHealth?: (client: McpClient, signal: AbortSignal) => Promise<boolean>
): Promise<McpTestResult> {
  const started = Date.now();
  if (srv.credentialsUnavailable) {
    return {
      ok: false,
      latencyMs: 0,
      tools: [],
      error: MCP_CREDENTIALS_UNAVAILABLE_ERROR,
    };
  }
  const client = new McpClient({ name: "veloom-mcp-tester", version: "0.1.0" });
  let transport: ReturnType<typeof createMcpClientTransport> | undefined;
  try {
    const options = { timeout: 25_000, signal: AbortSignal.timeout(25_000) };
    transport = await connectMcpWithFallback(client, srv, options, fetchImpl);
    const tools = await listMcpTools(client, options);
    if (!tools.length)
      return { ok: false, connected: true, latencyMs: Date.now() - started, tools: [], error: noTools };
    const healthy = checkHealth ? await checkHealth(client, options.signal).catch(() => false) : undefined;
    return {
      connected: true,
      lastSuccessfulCallAt: lastCalls.get(connectionKey(srv)),
      ok: healthy !== false,
      ...(healthy === false
        ? { error: "已发现工具，但后端引擎未就绪。请检查引擎下载、网络或本地服务配置。" }
        : {}),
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
      error: transport ? startupError(transport, err) : mcpConnectionError(err),
    };
  } finally {
    await closeMcpClientAndTransport(client, transport, srv.transport === "stdio");
  }
}

interface ConnectedMcpServer {
  server: McpServerConfig;
  client: McpClient;
  transport: ReturnType<typeof createMcpClientTransport>;
}

interface RoutedMcpTool {
  connectionKey: string;
  exposedName: string;
  serverId: string;
  serverName: string;
  originalToolName: string;
  toolTimeoutMs: number;
  readTrustKey?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  client: McpClient;
}

export function isCuaToolName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === "cua_run_code" ||
    lower === "cua_get_api_reference" ||
    lower === "cua_reset" ||
    lower.endsWith("__cua_run_code") ||
    lower.endsWith("__cua_get_api_reference") ||
    lower.endsWith("__cua_reset")
  );
}

export function buildExposedMcpToolName(
  serverId: string,
  serverName: string,
  toolName: string,
  usedNames: Set<string>
): string {
  const srvSlug = sanitizeSegment(serverId || serverName, 20);
  const toolSlug = sanitizeSegment(toolName, 34);
  let exposedName = `mcp__${srvSlug}__${toolSlug}`.slice(0, 64);
  let suffix = 2;
  while (usedNames.has(exposedName)) {
    exposedName = `mcp__${srvSlug}__${toolSlug.slice(0, 28)}_${suffix}`.slice(0, 64);
    suffix += 1;
  }
  usedNames.add(exposedName);
  return exposedName;
}

function sanitizeSegment(raw: string, maxLen: number): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const base = cleaned || "tool";
  if (base.length <= maxLen) return base;
  const hash6 = createHash("sha256").update(raw.trim()).digest("hex").slice(0, 6);
  const headLen = Math.max(1, maxLen - 7);
  return `${base.slice(0, headLen).replace(/_+$/, "") || "t"}_${hash6}`;
}

function stableMcpServerTrustIdentity(srv: McpServerConfig) {
  // Exclude volatile Authorization / secret env values so OAuth token refresh
  // does not invalidate trusted read-only MCP grants.
  const stableHeaderKeys = Object.keys(srv.headers ?? {})
    .filter((k) => k.toLowerCase() !== "authorization" && k.toLowerCase() !== "cookie")
    .sort();
  const executionEnv = Object.entries(srv.env ?? {})
    .filter(([k]) => EXECUTION_SENSITIVE_ENV_KEYS.has(k.toUpperCase()))
    .sort(([a], [b]) => a.localeCompare(b));
  return {
    id: srv.id,
    name: srv.name,
    transport: srv.transport,
    url: srv.url ?? "",
    httpMode: srv.httpMode ?? "",
    command: srv.command ?? "",
    args: srv.args ?? [],
    source: srv.source ?? "user",
    stableHeaderKeys,
    executionEnv,
  };
}

export function normalizeMcpInputSchema(schema: unknown): Record<string, unknown> {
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

export function inferMcpToolKind(toolName: string, description = ""): ApiToolDefinition["kind"] {
  const hay = `${toolName} ${description}`.toLowerCase();
  if (/(?:search|find|query|grep|list|browse)/.test(hay)) return "search";
  if (/(?:read|get|fetch|view|show|inspect|stat|describe)/.test(hay)) return "read";
  if (/(?:write|edit|update|create|upsert|delete|remove|patch|save|set|put|post)/.test(hay)) {
    return "edit";
  }
  if (/(?:run|exec|shell|command|bash|terminal|eval)/.test(hay)) return "execute";
  return "other";
}

function formatMcpContentResult(
  result: unknown,
  sourceId: string,
  images: NonNullable<ApiToolExecResult["images"]>
): string {
  if (!result || typeof result !== "object") return String(result ?? "");
  const rec = result as { content?: unknown[]; structuredContent?: unknown };
  const parts: string[] = [];
  let number = 0;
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
        number++;
        const mimeType =
          typeof b.mimeType === "string"
            ? b.mimeType.trim().toLowerCase().replace("image/jpg", "image/jpeg")
            : "";
        const dataBase64 = typeof b.data === "string" ? b.data.replace(/\s/g, "") : "";
        const estimatedBytes = Math.floor((dataBase64.length * 3) / 4);
        if (
          !/^image\/(?:png|jpeg|webp|gif)$/.test(mimeType) ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64) ||
          dataBase64.length % 4 !== 0 ||
          estimatedBytes <= 0 ||
          estimatedBytes > MAX_MCP_IMAGE_BYTES
        ) {
          parts.push(`[工具图片 ${number} 格式或数据无效，未送达]`);
          continue;
        }
        const rawBytes = Buffer.from(dataBase64, "base64");
        const detectedMime = detectMcpImageMime(rawBytes);
        if (!detectedMime || rawBytes.byteLength > MAX_MCP_IMAGE_BYTES) {
          parts.push(`[工具图片 ${number} 格式或数据无效，未送达]`);
          continue;
        }
        const revision = createHash("sha256").update(dataBase64).digest("hex");
        images.push({
          source: "document",
          sourceId,
          revision,
          imageNumber: number,
          imageId: `${sourceId}:${number}:${revision}`,
          mimeType: detectedMime,
          dataBase64,
        });
        parts.push(`[工具图片 ${number}：${detectedMime}]`);
      } else {
        parts.push(JSON.stringify(b));
      }
    }
  }
  if (parts.length === 0 && rec.structuredContent !== undefined) {
    parts.push(JSON.stringify(rec.structuredContent, null, 2));
  }
  return parts.join("\n").trim() || JSON.stringify(result);
}

/**
 * Bridges user-configured external MCP servers (stdio & Streamable HTTP)
 * into Direct LLM API turns (OpenAI-compatible / Gemini), with automatic
 * tool-name sanitization, timeout protection, and clean teardown.
 */
export class ExternalMcpBridge {
  constructor(
    private readonly fetchImpl?: typeof fetch,
    private readonly onToolsListChanged?: (serverId: string) => void
  ) {}
  private readonly connections: ConnectedMcpServer[] = [];
  private readonly routes = new Map<string, RoutedMcpTool>();
  private disposed = false;

  async connectServers(
    servers: McpServerConfig[],
    connectTimeoutMs = 10_000,
    signal?: AbortSignal
  ): Promise<{ tools: ApiToolDefinition[]; warnings: string[] }> {
    if (this.disposed || signal?.aborted) {
      return { tools: [], warnings: [] };
    }
    const enabled = distinguishMcpInstances(servers.filter((s) => s.enabled !== false));
    const tools: ApiToolDefinition[] = [];
    const warnings: string[] = [];
    const usedNames = new Set<string>();

    const results = await Promise.all(
      enabled.map(async (srv) => {
        if (isBlockedMcpServer(srv)) {
          return {
            srv,
            error: getBlockedClaudePolicyReason(),
          };
        }
        if (srv.credentialsUnavailable) {
          return {
            srv,
            error: MCP_CREDENTIALS_UNAVAILABLE_ERROR,
          };
        }
        const client = new McpClient({ name: "veloom-api-mcp-bridge", version: "0.1.0" });
        let transport: ReturnType<typeof createMcpClientTransport> | null = null;
        try {
          const effectiveConnectTimeout =
            typeof srv.connectTimeoutMs === "number" && srv.connectTimeoutMs > 0
              ? srv.connectTimeoutMs
              : connectTimeoutMs;
          const deadline = AbortSignal.timeout(effectiveConnectTimeout);
          const options = {
            timeout: effectiveConnectTimeout,
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          };
          transport = await connectMcpWithFallback(client, srv, options, this.fetchImpl);
          if (this.onToolsListChanged) {
            try {
              client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
                this.onToolsListChanged?.(srv.id);
              });
            } catch {
              // ignore servers that do not declare notification capabilities
            }
          }
          const listed = await listMcpTools(client, options);
          if (this.disposed || options.signal.aborted) {
            await closeMcpClientAndTransport(client, transport, srv.transport === "stdio");
            return { srv, error: "连接已取消" };
          }

          return {
            srv,
            client,
            transport,
            tools: listed,
          };
        } catch (err) {
          await closeMcpClientAndTransport(client, transport, srv.transport === "stdio");
          return {
            srv,
            error: transport ? startupError(transport, err) : mcpConnectionError(err),
          };
        }
      })
    );

    if (this.disposed || signal?.aborted) {
      await Promise.all(
        results.map(async (item) => {
          await closeMcpClientAndTransport(
            "client" in item ? item.client : null,
            "transport" in item ? item.transport : null,
            item.srv.transport === "stdio"
          );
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
      if (!item.tools?.length) warnings.push("MCP「" + item.srv.name + "」" + noTools);
      const key = connectionKey(item.srv);
      this.connections.push({
        server: item.srv,
        client: item.client,
        transport: item.transport,
      });

      const effectiveToolTimeout =
        typeof item.srv.toolTimeoutMs === "number" && item.srv.toolTimeoutMs > 0
          ? item.srv.toolTimeoutMs
          : 30_000;
      for (const tool of item.tools ?? []) {
        const exposedName = buildExposedMcpToolName(item.srv.id, item.srv.name, tool.name, usedNames);

        this.routes.set(exposedName, {
          exposedName,
          connectionKey: key,
          serverId: item.srv.id,
          serverName: item.srv.name || item.srv.id,
          originalToolName: tool.name,
          toolTimeoutMs: effectiveToolTimeout,
          readTrustKey:
            tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true
              ? createHash("sha256")
                  .update(
                    JSON.stringify([
                      stableMcpServerTrustIdentity(item.srv),
                      item.client.getServerVersion(),
                      tool,
                    ])
                  )
                  .digest("hex")
              : undefined,
          readOnlyHint:
            typeof tool.annotations?.readOnlyHint === "boolean" ? tool.annotations.readOnlyHint : undefined,
          destructiveHint:
            typeof tool.annotations?.destructiveHint === "boolean"
              ? tool.annotations.destructiveHint
              : undefined,
          client: item.client,
        });

        const kind = inferMcpToolKind(tool.name, tool.description);
        tools.push({
          name: exposedName,
          kind,
          description: `[MCP: ${item.srv.name || item.srv.id}] ${tool.description || tool.name}`,
          inputSchema: normalizeMcpInputSchema(tool.inputSchema),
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
  ): Promise<ApiToolExecResult & { transportClosed?: boolean }> {
    const route = this.routes.get(exposedName);
    if (!route) {
      return { outputText: `未找到 MCP 工具：${exposedName}`, isError: true };
    }
    try {
      const res = await route.client.callTool({ name: route.originalToolName, arguments: args }, undefined, {
        timeout: route.toolTimeoutMs,
        signal,
      });
      const images: NonNullable<ApiToolExecResult["images"]> = [];
      const outputText = formatMcpContentResult(res, exposedName, images);
      const isError = Boolean((res as { isError?: boolean })?.isError);
      if (!isError && !signal?.aborted) {
        lastCalls.delete(route.connectionKey);
        lastCalls.set(route.connectionKey, Date.now());
        if (lastCalls.size > 128) lastCalls.delete(lastCalls.keys().next().value!);
      }
      return { outputText, isError, ...(images.length && { images }) };
    } catch (err) {
      if (signal?.aborted) throw err;
      return {
        transportClosed:
          !route.client.transport ||
          (err instanceof Error &&
            "code" in err &&
            ["EPIPE", "ECONNRESET", "ENOTCONN"].includes(String(err.code))),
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
      list.map((conn) =>
        closeMcpClientAndTransport(conn.client, conn.transport, conn.server.transport === "stdio")
      )
    );
  }
}

function collectPosixDescendantPids(rootPid: number, psOutput: string): number[] {
  const childrenByParent = new Map<number, number[]>();
  for (const line of psOutput.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || pid <= 0) continue;
    const list = childrenByParent.get(ppid) ?? [];
    list.push(pid);
    childrenByParent.set(ppid, list);
  }
  const descendants: number[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const child of childrenByParent.get(cur) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      descendants.push(child);
      queue.push(child);
    }
  }
  return descendants;
}

function sendPosixSignalSafe(targetPid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(targetPid, sig);
  } catch {
    // already exited or permission denied
  }
}

function isPosixPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function terminateMcpProcessTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, () =>
        resolve()
      );
    });
  }
  const killGroupAndList = (descendants: number[], sig: NodeJS.Signals) => {
    for (const childPid of descendants.slice().reverse()) {
      sendPosixSignalSafe(childPid, sig);
    }
    try {
      process.kill(-pid, sig);
    } catch {
      sendPosixSignalSafe(pid, sig);
    }
  };
  return new Promise((resolve) => {
    execFile("ps", ["-eo", "pid=,ppid="], { timeout: 2500, maxBuffer: 4 * 1024 * 1024 }, (_err, stdout) => {
      const descendants = stdout ? collectPosixDescendantPids(pid, stdout) : [];
      const tracked = [pid, ...descendants];
      killGroupAndList(descendants, "SIGTERM");
      const deadline = Date.now() + 500;
      const poll = () => {
        if (!tracked.some(isPosixPidAlive)) {
          resolve();
          return;
        }
        if (Date.now() >= deadline) {
          killGroupAndList(descendants, "SIGKILL");
          resolve();
          return;
        }
        setTimeout(poll, 50).unref?.();
      };
      poll();
    });
  });
}
