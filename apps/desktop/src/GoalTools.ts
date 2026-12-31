import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import type { SessionGoalState, SessionGoalStatus } from "@veloom/shared/Types.js";
import type { GoalDriver } from "./GoalDriver.js";

export const GET_GOAL_TOOL_NAME = "veloom_get_goal";
export const CREATE_GOAL_TOOL_NAME = "veloom_create_goal";
export const UPDATE_GOAL_TOOL_NAME = "veloom_update_goal";

export const GOAL_TOOL_NAMES = new Set([GET_GOAL_TOOL_NAME, CREATE_GOAL_TOOL_NAME, UPDATE_GOAL_TOOL_NAME]);

export const GOAL_TOOL_DEFINITIONS: readonly ApiToolDefinition[] = [
  {
    name: GET_GOAL_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description:
      "Inspect the current session's continuous goal state, including objective, status, activation, revision, roundCount/maxRounds, and progress summary.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: CREATE_GOAL_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description:
      "Create and arm a continuous multi-round goal for the current session. Only invoke when the user asks for autonomous multi-round execution toward an objective.",
    inputSchema: {
      type: "object",
      properties: {
        objective: { type: "string", description: "Clear, verifiable goal objective" },
        maxRounds: {
          type: "number",
          description: "Optional maximum autonomous continuation rounds (1..50, default 10)",
        },
      },
      required: ["objective"],
    },
  },
  {
    name: UPDATE_GOAL_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description:
      "Update the current session's continuous goal using compare-and-swap expectedRevision. Use waiting_user to stop immediately for a user answer; resume with active only when the reply resolves the question. Marking status='blocked' requires two consecutive blocked checks before pausing execution.",
    inputSchema: {
      type: "object",
      properties: {
        expectedRevision: { type: "number", description: "Current goal revision for CAS safety" },
        resumeRunId: {
          type: "string",
          description:
            "Select the offered waiting run only when the new command continues it. Use with expectedRevision alone, before file work.",
        },
        status: { type: "string", enum: ["active", "paused", "waiting_user", "blocked", "complete"] },
        objective: { type: "string" },
        progressSummary: { type: "string", description: "Concise summary of verified progress so far" },
        blockedReason: { type: "string", description: "Reason when reporting a blocker" },
      },
      required: ["expectedRevision"],
    },
  },
];

export function isGoalTool(name: string): boolean {
  return GOAL_TOOL_NAMES.has(name);
}

export function buildGoalToolsPrompt(goal: SessionGoalState | null): string {
  const parts: string[] = [
    `Continuous goals can be inspected or updated with \`${GET_GOAL_TOOL_NAME}\`, \`${CREATE_GOAL_TOOL_NAME}\`, and \`${UPDATE_GOAL_TOOL_NAME}\`.`,
  ];
  if (goal) {
    parts.push(
      [
        "<session_goal>",
        `id: ${goal.id}`,
        `status: ${goal.status} (activation: ${goal.activation})`,
        `revision: ${goal.revision}`,
        `round: ${goal.roundCount}/${goal.maxRounds}`,
        `objective: ${goal.objective}`,
        ...(goal.lastProgressSummary ? [`lastProgressSummary: ${goal.lastProgressSummary}`] : []),
        ...(goal.question ? [`pendingQuestion: ${JSON.stringify(goal.question)}`] : []),
        ...(goal.blockedReason ? [`blockedReason: ${goal.blockedReason}`] : []),
        "</session_goal>",
      ].join("\n")
    );
  }
  return parts.join("\n");
}

export interface WorkspaceGoalBinding {
  sessionId: string;
  driver: GoalDriver;
  resumeWaiting?: (
    id: string,
    revision: number
  ) => Promise<{ goal: SessionGoalState; context: string } | undefined>;
}

export async function executeBoundGoalTool(
  name: string,
  args: Record<string, unknown>,
  binding: WorkspaceGoalBinding
) {
  if (name !== UPDATE_GOAL_TOOL_NAME || typeof args.resumeRunId !== "string")
    return executeGoalTool(name, args, binding);
  const result =
    typeof args.expectedRevision === "number" &&
    (await binding.resumeWaiting?.(args.resumeRunId, args.expectedRevision));
  return result
    ? { outputText: JSON.stringify({ ok: true, ...result }), isError: false }
    : { isError: true, outputText: "等待任务或修订已变化，请先核对当前目标。" };
}

export function executeGoalTool(
  name: string,
  args: Record<string, unknown>,
  binding: WorkspaceGoalBinding
): ApiToolExecResult {
  const { sessionId, driver } = binding;

  if (name === GET_GOAL_TOOL_NAME) {
    const goal = driver.getGoal(sessionId);
    return { outputText: JSON.stringify({ ok: true, goal }, null, 2) };
  }

  if (name === CREATE_GOAL_TOOL_NAME) {
    const objective = typeof args.objective === "string" ? args.objective : "";
    const maxRounds =
      typeof args.maxRounds === "number" && Number.isFinite(args.maxRounds) ? args.maxRounds : undefined;
    const res = driver.createGoal(sessionId, objective, maxRounds);
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  if (name === UPDATE_GOAL_TOOL_NAME) {
    const expectedRevision =
      typeof args.expectedRevision === "number" && Number.isFinite(args.expectedRevision)
        ? args.expectedRevision
        : Number.NaN;
    const res = driver.updateGoal(
      sessionId,
      {
        expectedRevision,
        status: typeof args.status === "string" ? (args.status as SessionGoalStatus) : undefined,
        objective: typeof args.objective === "string" ? args.objective : undefined,
        progressSummary: typeof args.progressSummary === "string" ? args.progressSummary : undefined,
        blockedReason: typeof args.blockedReason === "string" ? args.blockedReason : undefined,
      },
      { requireRevision: true, enforceBlockFloor: true }
    );
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  return { isError: true, outputText: `Unknown goal tool: ${name}` };
}
