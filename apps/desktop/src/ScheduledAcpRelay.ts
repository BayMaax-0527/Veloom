import type * as acp from "@agentclientprotocol/sdk";

interface McpTool {
  server: string;
  tool: string;
}

type CallState = "native" | "closed" | McpTool;

function registeredTool(input: unknown, servers: ReadonlyMap<string, ReadonlySet<string>>): McpTool | undefined {
  if (!input || typeof input !== "object" || !("server" in input) || !("tool" in input)) return;
  const { server, tool } = input;
  if (typeof server === "string" && typeof tool === "string" && servers.get(server)?.has(tool)) return { server, tool };
}

/** The Codex adapter reports the MCP identity on start, then requests permission using only the call ID. */
export function createScheduledAcpRelayGuard(providerId: string) {
  let boundSession: string | undefined;
  const servers = new Map<string, ReadonlySet<string>>();
  const calls = new Map<string, CallState>();

  function bind(sessionId: string, serverName: string, tools: Iterable<string>) {
    if (boundSession !== sessionId) {
      calls.clear();
      servers.clear();
      boundSession = sessionId;
    }
    servers.set(serverName, new Set(tools));
  }

  function observe({ sessionId, update }: acp.SessionNotification) {
    if (providerId !== "codex" || sessionId !== boundSession) return;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const id = update.toolCallId;
    const previous = calls.get(id);
    if (update.sessionUpdate === "tool_call") {
      if (previous) {
        calls.set(id, "closed");
      } else if (update._meta?.is_mcp_tool_call !== true) {
        calls.set(id, "native");
      } else {
        const tool = registeredTool(update.rawInput, servers);
        calls.set(id, id && tool && update.kind === "execute" && update.status === "in_progress" ? tool : "closed");
      }
      return;
    }
    if (update.status === "completed" || update.status === "failed") {
      if (previous !== "native") calls.set(id, "closed");
    } else if (typeof previous === "object") {
      const tool = update.rawInput == null ? previous : registeredTool(update.rawInput, servers);
      if ((update.kind != null && update.kind !== "execute") || tool?.server !== previous.server || tool.tool !== previous.tool) {
        calls.set(id, "closed");
      }
    }
  }

  function permission(request: acp.RequestPermissionRequest): acp.RequestPermissionResponse | undefined {
    const call = request.toolCall;
    const previous = request.sessionId === boundSession ? calls.get(call.toolCallId) : undefined;
    const marked = request._meta?.is_mcp_tool_approval === true;
    if (!marked && (!previous || previous === "native")) return;
    if (typeof previous === "object") calls.set(call.toolCallId, "closed");

    // Uncorrelated (standalone) MCP prompts carry their own title/input. Only the
    // adapter's correlated pending request can hand off to the desktop relay.
    const correlated = marked && typeof previous === "object" && servers.get(previous.server)?.has(previous.tool)
      && call.kind === "execute" && call.status === "pending"
      && call.rawInput == null && call.rawOutput == null && call.title == null && call.name == null
      && !call.locations?.length && !call.content?.length;
    const allow = correlated && request.options.find((option) => option.kind === "allow_once" && option.optionId === "allow_once");
    return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } };
  }

  return { bind, observe, permission };
}

function readTrimmedString(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

const SHELL_COMMAND_KEYS = [
  "command",
  "cmd",
  "Command",
  "Cmd",
  "shell_command",
  "shellCommand",
  "ShellCommand",
] as const;

const MCP_SERVER_KEYS = [
  "server",
  "serverName",
  "ServerName",
  "server_name",
  "mcpServer",
  "mcp_server",
  "McpServer",
] as const;

const MCP_TOOL_KEYS = [
  "tool",
  "toolName",
  "ToolName",
  "tool_name",
  "mcpTool",
  "mcp_tool",
  "McpTool",
  "name",
] as const;

/**
 * Produces a metadata-only diagnostic summary (truncated title + top-level input key names,
 * never raw values) when a scoped ACP permission request is rejected.
 */
export function describeDeniedPermissionRequest(request: acp.RequestPermissionRequest): string {
  const call = request.toolCall;
  const title = (call.title ?? "").trim().slice(0, 60);
  const rawInput =
    call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput)
      ? (call.rawInput as Record<string, unknown>)
      : undefined;
  const keys = rawInput ? Object.keys(rawInput).slice(0, 8) : [];
  const parts: string[] = [];
  if (title) parts.push(`title="${title}"`);
  if (keys.length > 0) parts.push(`keys=[${keys.join(", ")}]`);
  if (parts.length === 0 && call.kind) parts.push(`kind=${call.kind}`);
  return parts.join(", ") || "无元数据";
}

/**
 * Strictly validates an inline ACP MCP permission request against a single ephemeral
 * Loom/Sense MCP server and its phase-allowed tool subset.
 * Supports lowercase/camelCase (`server`/`tool`/`serverName`/`toolName`),
 * PascalCase (Antigravity CLI `agy`: `ServerName`/`ToolName`/`Arguments`), and
 * snake_case (`server_name`/`tool_name`/`mcp_server`/`mcp_tool`) while
 * fail-closing on shell commands, file locations, foreign MCP servers, or disallowed tools.
 */
export function matchScopedMcpPermissionRequest(
  request: acp.RequestPermissionRequest,
  serverName: string,
  allowedTools: ReadonlySet<string>,
): boolean {
  const call = request.toolCall;
  if (Array.isArray(call.locations) && call.locations.length > 0) return false;
  const rawInput =
    call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput)
      ? (call.rawInput as Record<string, unknown>)
      : undefined;
  if (rawInput && readTrimmedString(rawInput, SHELL_COMMAND_KEYS)) {
    return false;
  }

  const rawServer = rawInput ? readTrimmedString(rawInput, MCP_SERVER_KEYS) : "";
  const rawTool = rawInput ? readTrimmedString(rawInput, MCP_TOOL_KEYS) : "";
  if (rawServer) {
    return rawServer === serverName && Boolean(rawTool) && allowedTools.has(rawTool);
  }

  const titleStr = (call.title ?? "").trim();
  const extractedFromTitle = titleStr.startsWith(`mcp__${serverName}__`)
    ? titleStr.slice(`mcp__${serverName}__`.length)
    : titleStr.startsWith(`${serverName}/`)
      ? titleStr.slice(`${serverName}/`.length)
      : titleStr.startsWith(`${serverName}:`)
        ? titleStr.slice(`${serverName}:`.length)
        : titleStr;
  return (
    (Boolean(rawTool) && allowedTools.has(rawTool)) ||
    (Boolean(extractedFromTitle) && allowedTools.has(extractedFromTitle))
  );
}
