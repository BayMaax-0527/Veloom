import type { ApiToolDefinition } from "@veloom/acp-gateway";
import {
  DEFAULT_ASK_TIMEOUT_SEC,
  MAX_ASK_TIMEOUT_SEC,
  MIN_ASK_TIMEOUT_SEC,
} from "./SessionWorkflowHelpers.js";

export const TODO_WRITE_TOOL_NAME = "veloom_todo_write";
export const ASK_USER_TOOL_NAME = "veloom_ask_user";
export const ACTION_CARD_TOOL_NAME = "veloom_action_card";
export const PRESENT_FILES_TOOL_NAME = "veloom_present_files";
export const EXIT_PLAN_MODE_TOOL_NAME = "veloom_exit_plan_mode";

export const AGENT_WORKFLOW_TOOL_NAMES = new Set([
  TODO_WRITE_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  ACTION_CARD_TOOL_NAME,
  PRESENT_FILES_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
]);

export type PlanSlashParseResult = { matched: false } | { matched: true; enabled: boolean; prompt: string };

/**
 * Strictly parses ASCII `/plan`, `/plan off`, and `/plan <message>` commands.
 * Zero natural-language prefix heuristics.
 */
export function parsePlanSlashCommand(text: string): PlanSlashParseResult {
  const trimmed = text.trim();
  if (/^\/plan(?:\s+on)?$/i.test(trimmed)) {
    return { matched: true, enabled: true, prompt: "" };
  }
  const match = /^\/plan\s+([\s\S]+)$/i.exec(trimmed);
  if (!match) return { matched: false };
  const arg = match[1]!.trim();
  if (arg.toLowerCase() === "off") {
    return { matched: true, enabled: false, prompt: "" };
  }
  return { matched: true, enabled: true, prompt: arg };
}

export function isAgentWorkflowTool(name: string): boolean {
  return AGENT_WORKFLOW_TOOL_NAMES.has(name);
}

export function clampAskUserTimeoutMs(rawTimeoutSec: number | undefined): number {
  const sec =
    typeof rawTimeoutSec === "number" && Number.isFinite(rawTimeoutSec)
      ? rawTimeoutSec
      : DEFAULT_ASK_TIMEOUT_SEC;
  const clamped = Math.min(MAX_ASK_TIMEOUT_SEC, Math.max(MIN_ASK_TIMEOUT_SEC, Math.round(sec)));
  return clamped * 1000;
}

export const PLAN_MODE_SAFE_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  TODO_WRITE_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  "veloom_load_mcp_tools",
  "veloom_list_sessions",
  "veloom_session_search",
  "veloom_session_trace",
  "veloom_get_goal",
  "veloom_job_list",
  "veloom_job_output",
  "veloom_list_agents",
  "veloom_team_task_list",
  "veloom_team_task_get",
  "veloom_document_render",
  "veloom_read_pdf",
  "veloom_transcribe_audio",
  "veloom_browser_snapshot",
  "veloom_browser_extract",
  "veloom_browser_screenshot",
]);

export function isPlanModeBlockedMutation(name: string, tool?: Pick<ApiToolDefinition, "kind">): boolean {
  if (PLAN_MODE_SAFE_TOOL_ALLOWLIST.has(name)) return false;
  if (
    /^(?:write_|edit_|veloom_run_command$|veloom_generate_|veloom_edit_|veloom_propose_|veloom_loom_watch$)/.test(
      name
    )
  ) {
    return true;
  }
  if (tool?.kind === "read" || tool?.kind === "search") return false;
  // Default-deny all non-read/search tools (external MCP writes, subagent mutations, cross-session send, goals, etc.)
  return true;
}

export function buildDeliverableReferencePrompt(): string {
  return [
    "Show primary answers directly in your final response. When referring to an existing local file outside code blocks or commands, link it using Markdown `[filename](/abs/path)` or `[filename](/abs/path#L10-L20)` for specific line ranges (wrap paths containing spaces in `<...>`).",
    `Use \`${PRESENT_FILES_TOOL_NAME}\` when you have finalized standalone deliverables (such as reports, Office documents, spreadsheets, decks, charts, or scripts created by any tool or command) that the user benefits from opening directly as deliverable cards. Do not call it just to list minor edited source files.`,
  ].join(" ");
}

export function buildWorkflowToolsPrompt(): string {
  return [
    `For multi-step tasks, keep progress clear with \`${TODO_WRITE_TOOL_NAME}\` (replace the full list as tasks move between pending, in_progress, completed, or cancelled).`,
    `When you genuinely need user clarification or a decision, call \`${ASK_USER_TOOL_NAME}\` (supports open-ended questions, single/multi-select options, blocking or timed waits).`,
    `When offering optional follow-up actions (opening a file, sending a follow-up prompt, or opening settings), emit a concise \`${ACTION_CARD_TOOL_NAME}\`.`,
  ].join(" ");
}

export function buildPlanModeSystemPrompt(
  planMode: boolean,
  options?: { hasExitPlanTool?: boolean }
): string {
  if (!planMode) return "";
  const hasExitTool = options?.hasExitPlanTool !== false;
  return [
    "<plan:policy>",
    "Plan mode is active. Stay strictly read-only while researching: inspect files, search code, and ask clarifying questions as needed, but do NOT edit files or execute mutating commands.",
    hasExitTool
      ? `When your implementation plan is ready, write a clear Markdown plan starting with a \`#\` heading (goals, affected files, concrete steps, risks/verification) and call \`${EXIT_PLAN_MODE_TOOL_NAME}\` with \`plan\` and a concise \`summary\`.`
      : "When your implementation plan is ready, present a clear Markdown plan directly in your reply starting with a `#` heading (goals, affected files, concrete steps, risks/verification) and wait for the user to approve before exiting plan mode.",
    hasExitTool
      ? "If the user approves the plan, plan mode exits immediately and you may proceed with execution. If the user requests revisions, refine the plan and call the exit tool again."
      : "Do not invoke mutating tools or exit tools until the user approves the plan.",
    "</plan:policy>",
    "<plan:status>Plan mode is active. Follow the plan:policy instructions until plan review is approved.</plan:status>",
  ].join("\n");
}

export const WORKFLOW_CORE_TOOL_DEFINITIONS: readonly ApiToolDefinition[] = [
  {
    name: TODO_WRITE_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description:
      "Replace the current session todo checklist with the complete up-to-date array of items. Mark active work `in_progress`, finished work `completed`, upcoming work `pending`, or dropped work `cancelled`. Pass an empty array to clear the list.",
    inputSchema: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          description: "Complete replacement todo list for the current session.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Optional stable todo identifier" },
              content: { type: "string", description: "Concise actionable task description" },
              status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] },
            },
            required: ["content", "status"],
          },
        },
      },
      required: ["todos"],
    },
  },
  {
    name: ASK_USER_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    timeoutMs: 0,
    description:
      "Ask the user a concise question when clarification, preference, or a decision is needed. Options are optional (omit for open-ended questions). Use `mode: 'timed'` (default 120s, clamped 5..600s) so you can continue independent work if the user does not answer immediately, or `mode: 'blocking'` (`timeoutSec: -1`) when an answer is strictly required first. If the user skips, continue without re-asking and never treat a skip as permission.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "Clear, self-contained question for the user" },
        header: { type: "string", description: "Optional short title/header for the question card" },
        options: {
          type: "array",
          description: "Optional choices for single-select or multi-select questions",
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "Short choice label" },
              description: { type: "string", description: "Brief explanation of tradeoff or impact" },
            },
            required: ["label"],
          },
        },
        multiSelect: { type: "boolean", description: "Allow selecting multiple options (default false)" },
        allowCustom: { type: "boolean", description: "Allow custom free-text response (default true)" },
        mode: {
          type: "string",
          enum: ["blocking", "timed"],
          description: "Wait mode; defaults to 'timed' unless timeoutSec is -1",
        },
        timeoutSec: {
          type: "number",
          description:
            "Seconds to wait in timed mode (default 120, clamped 5..600); pass -1 for blocking wait",
        },
      },
      required: ["question"],
    },
  },
  {
    name: ACTION_CARD_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description:
      "Emit a structured post-turn action card offering clear one-click next actions (open a project file, send a follow-up prompt, open a settings section, or dismiss).",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["open_file", "send_prompt", "open_settings", "custom"],
          description: "Primary category of the action card",
        },
        title: { type: "string", description: "Short action card title" },
        summary: { type: "string", description: "Optional concise context summary" },
        actions: {
          type: "array",
          description: "1 to 6 user actions shown on the card",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Optional stable action id" },
              label: { type: "string", description: "Button label" },
              primary: { type: "boolean", description: "Highlight as primary action" },
              kind: { type: "string", enum: ["open_file", "send_prompt", "open_settings", "dismiss"] },
              payload: {
                type: "object",
                description: "String key-value payload (e.g. { path }, { prompt }, { section })",
                additionalProperties: { type: "string" },
              },
            },
            required: ["label", "kind"],
          },
        },
      },
      required: ["kind", "title", "actions"],
    },
  },
  {
    name: PRESENT_FILES_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description:
      "Declare 1 to 8 finalized regular files inside the project workspace (produced by any tool, script, shell command, or generator) as user deliverables shown as interactive outcome cards.",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          description: "Finalized project files to present to the user (1..8 items)",
          items: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "Relative or absolute path to an existing regular file inside the project",
              },
              description: { type: "string", description: "Brief description of the deliverable" },
            },
            required: ["path"],
          },
        },
      },
      required: ["files"],
    },
  },
];

export const EXIT_PLAN_MODE_TOOL_DEFINITION: ApiToolDefinition = {
  name: EXIT_PLAN_MODE_TOOL_NAME,
  kind: "other",
  concurrencySafe: false,
  timeoutMs: 0,
  description:
    "Available only while plan mode is active. Submit your Markdown plan for user review and wait for approval, revision feedback, or dismissal. Approval exits plan mode so you can execute immediately.",
  inputSchema: {
    type: "object",
    properties: {
      plan: { type: "string", description: "Complete Markdown plan starting with a `#` heading" },
      summary: { type: "string", description: "Optional one-line summary of the plan" },
    },
    required: ["plan"],
  },
};
