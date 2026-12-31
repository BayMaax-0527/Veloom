import type * as acp from "@agentclientprotocol/sdk";
import { selectSafeAutoAllowOption } from "./AcpScopePolicy.js";

interface McpTool {
  server: string;
  tool: string;
  kind?: string;
}

type CallState = "native" | "closed" | McpTool;

function registeredTool(
  input: unknown,
  servers: ReadonlyMap<string, ReadonlySet<string>>
): McpTool | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const rec = input as Record<string, unknown>;
  if (readTrimmedString(rec, SHELL_COMMAND_KEYS)) return;
  const server = readTrimmedString(rec, MCP_SERVER_KEYS);
  const tool = readTrimmedString(rec, MCP_TOOL_KEYS);
  if (server && tool && servers.get(server)?.has(tool)) return { server, tool };
}

/**
 * Guards scheduled ACP MCP relay approvals across all ACP providers:
 * - Codex correlates a pending `tool_call` (`_meta.is_mcp_tool_call`) with a bare `request_permission`.
 * - Antigravity / OpenCode send inline MCP metadata (`ServerName`/`ToolName`, `server_name`/`tool_name`, or `mcp__<server>__<tool>`).
 * All paths fail-closed on shell commands, file locations, foreign servers, or unlisted tools.
 */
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
    if (sessionId !== boundSession) return;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const id = update.toolCallId;
    const previous = calls.get(id);
    if (update.sessionUpdate === "tool_call") {
      if (previous) {
        calls.set(id, "closed");
      } else if (providerId === "codex" && update._meta?.is_mcp_tool_call !== true) {
        calls.set(id, "native");
      } else {
        const tool = !update.locations?.length ? registeredTool(update.rawInput, servers) : undefined;
        const allowedKind = providerId === "codex" ? update.kind === "execute" : Boolean(update.kind);
        if (tool && id && allowedKind && (update.status === "in_progress" || update.status === "pending")) {
          calls.set(id, { ...tool, kind: update.kind! });
        } else if (update._meta?.is_mcp_tool_call === true) {
          calls.set(id, "closed");
        } else {
          calls.set(id, "native");
        }
      }
      return;
    }
    if (update.status === "completed" || update.status === "failed") {
      if (previous !== "native") calls.set(id, "closed");
    } else if (typeof previous === "object") {
      const tool = update.rawInput == null ? previous : registeredTool(update.rawInput, servers);
      if (
        update.locations?.length ||
        (update.kind != null && update.kind !== previous.kind) ||
        tool?.server !== previous.server ||
        tool.tool !== previous.tool
      ) {
        calls.set(id, "closed");
      }
    }
  }

  function permission(request: acp.RequestPermissionRequest): acp.RequestPermissionResponse | undefined {
    const call = request.toolCall;
    const previous = request.sessionId === boundSession ? calls.get(call.toolCallId) : undefined;
    const marked = request._meta?.is_mcp_tool_approval === true;

    // 1. Inline MCP permission check across bound scheduled servers (supports Antigravity / OpenCode / etc.)
    if (request.sessionId === boundSession && servers.size > 0 && !marked) {
      const hasInlineServer = Boolean(
        call.rawInput &&
          typeof call.rawInput === "object" &&
          !Array.isArray(call.rawInput) &&
          readTrimmedString(call.rawInput as Record<string, unknown>, MCP_SERVER_KEYS)
      );
      const titleStr = (call.title ?? "").trim();
      const matchedServer = [...servers.entries()].find(([srvName, allowed]) => {
        if (
          hasInlineServer ||
          titleStr.startsWith(`mcp__${srvName}__`) ||
          titleStr.startsWith(`${srvName}/`) ||
          titleStr.startsWith(`${srvName}:`)
        ) {
          return matchScopedMcpPermissionRequest(request, srvName, allowed);
        }
        return false;
      });
      if (matchedServer) {
        if (typeof previous === "object") calls.set(call.toolCallId, "closed");
        const allow = selectSafeAutoAllowOption(request.options);
        return allow
          ? { outcome: { outcome: "selected", optionId: allow.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
      if (hasInlineServer) {
        // Explicitly targeted an unrecognized/foreign MCP server -> fail closed
        return { outcome: { outcome: "cancelled" } };
      }
    }

    if (!marked && (!previous || previous === "native")) return;
    if (typeof previous === "object") calls.set(call.toolCallId, "closed");

    // 2. Correlated pending request (Codex & two-phase ACP adapter pattern)
    const correlated =
      (marked || providerId !== "codex") &&
      typeof previous === "object" &&
      servers.get(previous.server)?.has(previous.tool) &&
      (providerId === "codex"
        ? call.kind === "execute"
        : !call.kind || call.kind === previous.kind || call.kind === "execute") &&
      call.status === "pending" &&
      call.rawInput == null &&
      call.rawOutput == null &&
      call.title == null &&
      call.name == null &&
      !call.locations?.length &&
      !call.content?.length;
    const allow =
      correlated &&
      selectSafeAutoAllowOption(
        providerId === "codex"
          ? request.options.filter((option) => option.optionId === "allow_once")
          : request.options
      );
    return allow
      ? { outcome: { outcome: "selected", optionId: allow.optionId } }
      : { outcome: { outcome: "cancelled" } };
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
  allowedTools: ReadonlySet<string>
): boolean {
  const call = request.toolCall;
  if (Array.isArray(call.locations) && call.locations.length > 0) return false;
  if (call.kind === "delete" || call.kind === "move") return false;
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

  // Without an explicit MCP server field in rawInput, never auto-approve edit calls;
  // for execute calls, require an explicit server-prefixed MCP wire title (never bare tool name).
  if (call.kind === "edit") return false;

  const titleStr = (call.title ?? "").trim();
  const hasServerPrefix =
    titleStr.startsWith(`mcp__${serverName}__`) ||
    titleStr.startsWith(`${serverName}/`) ||
    titleStr.startsWith(`${serverName}:`);
  if (call.kind === "execute" && !hasServerPrefix) return false;

  const extractedFromTitle = titleStr.startsWith(`mcp__${serverName}__`)
    ? titleStr.slice(`mcp__${serverName}__`.length)
    : titleStr.startsWith(`${serverName}/`)
      ? titleStr.slice(`${serverName}/`.length)
      : titleStr.startsWith(`${serverName}:`)
        ? titleStr.slice(`${serverName}:`.length)
        : titleStr;
  return (
    (!call.kind || call.kind !== "execute" ? Boolean(rawTool) && allowedTools.has(rawTool) : false) ||
    (Boolean(extractedFromTitle) && allowedTools.has(extractedFromTitle))
  );
}
