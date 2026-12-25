import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import { sanitizeApprovalText } from "./ApprovalTextSanitizer.js";
import { CROSS_SESSION_TOOL_NAMES, SESSION_SEND_MESSAGE_TOOL_NAME } from "./CrossSessionTools.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { CREATE_GOAL_TOOL_NAME, UPDATE_GOAL_TOOL_NAME } from "./GoalTools.js";
import {
  SUBAGENT_FORK_TOOL_NAME,
  SUBAGENT_INTERRUPT_TOOL_NAME,
  SUBAGENT_SEND_MESSAGE_TOOL_NAME,
  SUBAGENT_SPAWN_TOOL_NAME,
} from "./SubagentTools.js";
import { TEAM_TASK_CREATE_TOOL_NAME, TEAM_TASK_UPDATE_TOOL_NAME } from "./AgentTeamBoardTools.js";

const SEARCH_MCP_QUERY_KEYS = new Set(["query", "q", "search_query", "keywords"]);
const SEARCH_MCP_SCALAR_META_KEYS = new Set([
  "limit",
  "max_results",
  "maxResults",
  "count",
  "num",
  "page",
  "offset",
  "safe_search",
  "safeSearch",
  "freshness",
  "time_range",
  "timeRange",
  "days",
  "topic",
  "search_depth",
  "searchDepth",
  "language",
  "lang",
  "country",
  "region",
]);

const SUBAGENT_MUTATING_OR_LAUNCH_TOOLS = new Set([
  SUBAGENT_SPAWN_TOOL_NAME,
  SUBAGENT_FORK_TOOL_NAME,
  SUBAGENT_SEND_MESSAGE_TOOL_NAME,
  SUBAGENT_INTERRUPT_TOOL_NAME,
]);

const GOAL_MUTATING_TOOLS = new Set([CREATE_GOAL_TOOL_NAME, UPDATE_GOAL_TOOL_NAME]);
const TEAM_MUTATING_TOOLS = new Set([TEAM_TASK_CREATE_TOOL_NAME, TEAM_TASK_UPDATE_TOOL_NAME]);

export function extractUnambiguousSearchMcpQuery(args: Record<string, unknown>): string | undefined {
  let query: string | undefined;
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    if (SEARCH_MCP_QUERY_KEYS.has(key)) {
      if (typeof value !== "string" || !value.trim() || query !== undefined) return undefined;
      query = value.trim();
      continue;
    }
    if (SEARCH_MCP_SCALAR_META_KEYS.has(key)) {
      if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") continue;
      return undefined;
    }
    return undefined;
  }
  return query;
}

/**
 * Enforces `TaskAccess` (`readOnly`/`noCommands`/`noNetwork`/`noExtensions`/`noDesktop`)
 * and `localOnly` boundaries on collaboration tools (`subagents`, `crossSession`, `goal`, `teamBoard`)
 * so restricted turns can never bypass their sandbox via delegated agents or cross-session dispatch.
 */
export function isCollabToolAllowedByAccess(
  toolName: string,
  access?: TaskAccess,
  noNetwork?: boolean
): boolean {
  const anyRestriction = Boolean(
    noNetwork || access?.readOnly || access?.noCommands || access?.noExtensions || access?.noDesktop
  );

  if (CROSS_SESSION_TOOL_NAMES.has(toolName)) {
    if (access?.readOnly || access?.noExtensions || noNetwork) return false;
    if (toolName === SESSION_SEND_MESSAGE_TOOL_NAME && access?.noCommands) return false;
    return true;
  }

  if (SUBAGENT_MUTATING_OR_LAUNCH_TOOLS.has(toolName)) {
    return !anyRestriction;
  }

  if (GOAL_MUTATING_TOOLS.has(toolName)) {
    return !anyRestriction;
  }

  if (TEAM_MUTATING_TOOLS.has(toolName)) {
    return !(access?.readOnly || access?.noCommands);
  }

  return true;
}

export function buildCollabApprovalPermission(
  toolName: string,
  args: Record<string, unknown>,
  projectRoot: string
): ToolPermission | null {
  if (toolName !== SESSION_SEND_MESSAGE_TOOL_NAME) return null;
  const targetSessionId =
    typeof args.sessionId === "string" ? sanitizeApprovalText(args.sessionId.trim()) : "";
  const rawMessage = typeof args.message === "string" ? sanitizeApprovalText(args.message.trim()) : "";
  return {
    kind: "other",
    title: targetSessionId ? `向其他会话发送指令：${targetSessionId}` : "向其他会话发送指令",
    summary: [
      targetSessionId ? `目标会话：${targetSessionId}` : "",
      rawMessage ? `发送内容：\n${rawMessage}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    permKey: JSON.stringify(["cross_session_send", projectRoot, targetSessionId, rawMessage]),
    isReadOnly: false,
    onceOnly: true,
    requireLiveConfirm: true,
  };
}
