import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import type { AgentTeamTaskStatus } from "@veloom/shared/Types.js";
import type { AgentTeamBoard } from "./AgentTeamBoard.js";

export const TEAM_TASK_CREATE_TOOL_NAME = "veloom_team_task_create";
export const TEAM_TASK_LIST_TOOL_NAME = "veloom_team_task_list";
export const TEAM_TASK_GET_TOOL_NAME = "veloom_team_task_get";
export const TEAM_TASK_UPDATE_TOOL_NAME = "veloom_team_task_update";

export const TEAM_BOARD_TOOL_NAMES = new Set([
  TEAM_TASK_CREATE_TOOL_NAME,
  TEAM_TASK_LIST_TOOL_NAME,
  TEAM_TASK_GET_TOOL_NAME,
  TEAM_TASK_UPDATE_TOOL_NAME,
]);

const VALID_TASK_STATUSES = new Set<AgentTeamTaskStatus>(["pending", "in_progress", "completed", "blocked"]);

export const TEAM_BOARD_TOOL_DEFINITIONS: readonly ApiToolDefinition[] = [
  {
    name: TEAM_TASK_CREATE_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description:
      "Create a task on the session shared Agent Team DAG task board. Supports optional owner, blockedBy task IDs, and advisory writeScopes (relative file/dir paths).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short actionable task title" },
        description: { type: "string", description: "Detailed acceptance criteria and context" },
        owner: { type: "string", description: "Optional agent name or role owning this task" },
        blockedBy: {
          type: "array",
          items: { type: "string" },
          description: "Optional upstream task IDs that must finish before this task",
        },
        writeScopes: {
          type: "array",
          items: { type: "string" },
          description: "Optional relative file/directory paths this task expects to modify",
        },
      },
      required: ["title"],
    },
  },
  {
    name: TEAM_TASK_LIST_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description:
      "List tasks on the session shared Agent Team DAG task board with optional status/owner filters.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["pending", "in_progress", "completed", "blocked"] },
        owner: { type: "string" },
      },
    },
  },
  {
    name: TEAM_TASK_GET_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description: "Fetch a single task by ID from the session shared Agent Team DAG task board.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
      },
      required: ["taskId"],
    },
  },
  {
    name: TEAM_TASK_UPDATE_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description:
      "Update a task on the session shared Agent Team DAG task board using compare-and-swap expectedRevision. Validates DAG acyclicity on blockedBy and returns advisory writeScopes overlap warnings.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        expectedRevision: {
          type: "number",
          description: "Current revision of the task for CAS concurrency safety",
        },
        title: { type: "string" },
        description: { type: "string" },
        status: { type: "string", enum: ["pending", "in_progress", "completed", "blocked"] },
        owner: { type: "string" },
        blockedBy: { type: "array", items: { type: "string" } },
        writeScopes: { type: "array", items: { type: "string" } },
      },
      required: ["taskId", "expectedRevision"],
    },
  },
];

export function isTeamBoardTool(name: string): boolean {
  return TEAM_BOARD_TOOL_NAMES.has(name);
}

export function buildTeamBoardToolsPrompt(): string {
  return [
    "Agent Team mode is enabled for this session.",
    `Coordinate shared multi-agent work on the DAG task board via \`${TEAM_TASK_CREATE_TOOL_NAME}\`, \`${TEAM_TASK_LIST_TOOL_NAME}\`, \`${TEAM_TASK_GET_TOOL_NAME}\`, and \`${TEAM_TASK_UPDATE_TOOL_NAME}\` (always pass \`expectedRevision\` on updates and respect \`writeScopes\` overlap warnings).`,
  ].join(" ");
}

export interface WorkspaceTeamBoardBinding {
  sessionId: string;
  board: AgentTeamBoard;
}

export function executeTeamBoardTool(
  name: string,
  args: Record<string, unknown>,
  binding: WorkspaceTeamBoardBinding
): ApiToolExecResult {
  const { sessionId, board } = binding;

  if (name === TEAM_TASK_CREATE_TOOL_NAME) {
    const res = board.createTask(sessionId, {
      title: String(args.title ?? ""),
      description: typeof args.description === "string" ? args.description : undefined,
      owner: typeof args.owner === "string" ? args.owner : undefined,
      blockedBy: Array.isArray(args.blockedBy) ? (args.blockedBy as string[]) : undefined,
      writeScopes: Array.isArray(args.writeScopes) ? (args.writeScopes as string[]) : undefined,
    });
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  if (name === TEAM_TASK_LIST_TOOL_NAME) {
    const status =
      typeof args.status === "string" && VALID_TASK_STATUSES.has(args.status as AgentTeamTaskStatus)
        ? (args.status as AgentTeamTaskStatus)
        : undefined;
    const owner = typeof args.owner === "string" ? args.owner : undefined;
    const tasks = board.listTasks(sessionId, { status, owner });
    return { outputText: JSON.stringify({ ok: true, count: tasks.length, tasks }, null, 2) };
  }

  if (name === TEAM_TASK_GET_TOOL_NAME) {
    const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
    if (!taskId) return { isError: true, outputText: "veloom_team_task_get requires a non-empty `taskId`." };
    const task = board.getTask(sessionId, taskId);
    if (!task) return { isError: true, outputText: `Team task "${taskId}" not found.` };
    return { outputText: JSON.stringify({ ok: true, task }, null, 2) };
  }

  if (name === TEAM_TASK_UPDATE_TOOL_NAME) {
    const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
    if (!taskId)
      return { isError: true, outputText: "veloom_team_task_update requires a non-empty `taskId`." };
    const res = board.updateTask(sessionId, {
      taskId,
      expectedRevision: Number(args.expectedRevision),
      title: typeof args.title === "string" ? args.title : undefined,
      description: typeof args.description === "string" ? args.description : undefined,
      status: typeof args.status === "string" ? (args.status as AgentTeamTaskStatus) : undefined,
      owner: typeof args.owner === "string" ? args.owner : args.owner === null ? null : undefined,
      blockedBy: Array.isArray(args.blockedBy) ? (args.blockedBy as string[]) : undefined,
      writeScopes: Array.isArray(args.writeScopes)
        ? (args.writeScopes as string[])
        : args.writeScopes === null
          ? null
          : undefined,
    });
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  return { isError: true, outputText: `Unknown team board tool: ${name}` };
}
