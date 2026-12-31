import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import {
  buildTeamBoardToolsPrompt,
  executeTeamBoardTool,
  isTeamBoardTool,
  TEAM_BOARD_TOOL_DEFINITIONS,
  type WorkspaceTeamBoardBinding,
} from "./AgentTeamBoardTools.js";
import {
  buildCrossSessionToolsPrompt,
  CROSS_SESSION_TOOL_DEFINITIONS,
  executeCrossSessionTool,
  isCrossSessionTool,
  type WorkspaceCrossSessionBinding,
} from "./CrossSessionTools.js";
import {
  buildGoalToolsPrompt,
  executeBoundGoalTool,
  GOAL_TOOL_DEFINITIONS,
  isGoalTool,
  type WorkspaceGoalBinding,
} from "./GoalTools.js";
import {
  buildSubagentToolsPrompt,
  executeSubagentTool,
  getSubagentToolDefinitions,
  isSubagentTool,
  type WorkspaceSubagentBinding,
} from "./SubagentTools.js";

export interface WorkspaceCollabBindings {
  subagents?: WorkspaceSubagentBinding;
  teamBoard?: WorkspaceTeamBoardBinding;
  crossSession?: WorkspaceCrossSessionBinding;
  goal?: WorkspaceGoalBinding;
}

export function getCollabToolDefinitions(bindings?: WorkspaceCollabBindings): ApiToolDefinition[] {
  if (!bindings) return [];
  const defs: ApiToolDefinition[] = [];
  if (bindings.subagents) {
    defs.push(...getSubagentToolDefinitions(bindings.subagents));
  }
  if (bindings.teamBoard && bindings.teamBoard.board.isTeamModeEnabled(bindings.teamBoard.sessionId)) {
    defs.push(...TEAM_BOARD_TOOL_DEFINITIONS);
  }
  if (bindings.crossSession) {
    defs.push(...CROSS_SESSION_TOOL_DEFINITIONS);
  }
  if (bindings.goal) {
    defs.push(...GOAL_TOOL_DEFINITIONS);
  }
  return defs;
}

export function isCollabTool(name: string): boolean {
  return isSubagentTool(name) || isTeamBoardTool(name) || isCrossSessionTool(name) || isGoalTool(name);
}

export async function executeCollabTool(
  name: string,
  args: Record<string, unknown>,
  bindings: WorkspaceCollabBindings,
  signal?: AbortSignal
): Promise<ApiToolExecResult | null> {
  if (bindings.subagents && isSubagentTool(name)) {
    return await executeSubagentTool(name, args, bindings.subagents, signal);
  }
  if (bindings.teamBoard && isTeamBoardTool(name)) {
    if (!bindings.teamBoard.board.isTeamModeEnabled(bindings.teamBoard.sessionId)) {
      return { isError: true, outputText: "Agent Team mode is not enabled for this session." };
    }
    return executeTeamBoardTool(name, args, bindings.teamBoard);
  }
  if (bindings.crossSession && isCrossSessionTool(name)) {
    return executeCrossSessionTool(name, args, bindings.crossSession);
  }
  if (bindings.goal && isGoalTool(name)) {
    return executeBoundGoalTool(name, args, bindings.goal);
  }
  return null;
}

export function buildCollabSystemPrompts(bindings?: WorkspaceCollabBindings): string[] {
  if (!bindings) return [];
  const parts: string[] = [];
  if (bindings.subagents) {
    parts.push(buildSubagentToolsPrompt(bindings.subagents));
  }
  if (bindings.teamBoard && bindings.teamBoard.board.isTeamModeEnabled(bindings.teamBoard.sessionId)) {
    parts.push(buildTeamBoardToolsPrompt());
  }
  if (bindings.crossSession) {
    parts.push(buildCrossSessionToolsPrompt());
  }
  if (bindings.goal) {
    parts.push(buildGoalToolsPrompt(bindings.goal.driver.getGoal(bindings.goal.sessionId)));
  }
  return parts;
}
