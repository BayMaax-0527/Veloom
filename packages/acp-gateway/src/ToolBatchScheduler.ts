import type { ApiToolDefinition } from "./ApiClientStream.js";
import { isCuaToolName } from "./McpBridge.js";

export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 6;

const EXPLICIT_CONCURRENCY_SAFE_TOOLS = new Set([
  "list_project_files",
  "read_project_file",
  "veloom_read_document",
  "search_project_files",
  "web_fetch",
  "veloom_web_search",
  "web_search",
  "veloom_get_canvas_selection",
  "veloom_read_skill",
  "read_external_reference",
  "veloom_loom_search",
  "veloom_loom_work",
  "veloom_todo_list",
  "veloom_todo_get",
  "todo_read",
  "read_todo",
  "list_todos",
  "get_status",
  "git_status",
  "git_diff",
  "git_log",
]);

const EXPLICIT_EXCLUSIVE_TOOLS = new Set([
  "write_project_file",
  "edit_project_file",
  "veloom_run_command",
  "veloom_propose_edit",
  "veloom_propose_mindmap_edit",
  "veloom_generate_docx",
  "veloom_generate_xlsx",
  "veloom_generate_pptx",
  "veloom_edit_xlsx",
  "veloom_edit_docx",
  "veloom_loom_watch",
  "veloom_todo_write",
  "todo_write",
  "veloom_ask_user",
  "veloom_exit_plan_mode",
  "veloom_action_card",
  "veloom_present_files",
  "veloom_job_kill",
  "veloom_subagent",
  "veloom_subagent_fork",
  "veloom_send_agent_message",
  "veloom_interrupt_agent",
  "veloom_session_send_message",
  "veloom_create_goal",
  "veloom_update_goal",
  "veloom_team_task_create",
  "veloom_team_task_update",
  "veloom_team_task_delete",
]);

const MUTATING_VERB_RE =
  /(?:^|_)(?:write|edit|delete|remove|create|update|set|put|post|patch|run|exec|execute|shell|send|propose|generate|apply|move|rename|watch|clear|reset|toggle|upsert|insert|drop|click|type|scroll|press|drag|submit|approve|reject|dismiss|cancel|kill|stop|start|install|uninstall)(?:_|$)/i;

const READ_ONLY_VERB_RE =
  /(?:^|_)(?:read|list|search|inspect|status|get|find|glob|grep|view|show|describe|fetch|lookup|query|check|diff|log|stat|ls)(?:_|$)/i;

function normalizeToolLeafName(toolName: string): string {
  const trimmed = toolName.trim().toLowerCase();
  const mcpParts = trimmed.split("__");
  return mcpParts[mcpParts.length - 1] ?? trimmed;
}

/**
 * Classifies whether a tool is safe to run concurrently in a parallel batch.
 * Explicit `definition.concurrencySafe` always wins; unknown tools fail closed to exclusive barriers.
 */
export function isDefaultConcurrencySafeTool(
  toolName: string,
  definition?: Pick<ApiToolDefinition, "kind" | "concurrencySafe">
): boolean {
  if (typeof definition?.concurrencySafe === "boolean") {
    return definition.concurrencySafe;
  }
  const normalized = toolName.trim().toLowerCase();
  if (!normalized || isCuaToolName(normalized)) return false;
  if (EXPLICIT_EXCLUSIVE_TOOLS.has(normalized)) return false;
  if (EXPLICIT_CONCURRENCY_SAFE_TOOLS.has(normalized)) return true;

  const leaf = normalizeToolLeafName(normalized);
  if (EXPLICIT_EXCLUSIVE_TOOLS.has(leaf)) return false;
  if (EXPLICIT_CONCURRENCY_SAFE_TOOLS.has(leaf)) return true;
  if (MUTATING_VERB_RE.test(leaf)) return false;

  if (definition?.kind === "read" || definition?.kind === "search") {
    return true;
  }
  if (READ_ONLY_VERB_RE.test(leaf)) {
    return true;
  }
  if (/(?:^|_)todo(?:_|$)/.test(leaf) && !MUTATING_VERB_RE.test(leaf)) {
    return true;
  }
  return false;
}

export interface ToolBatchEntry<T> {
  item: T;
  index: number;
}

export interface ToolBatchGroup<T> {
  mode: "parallel" | "exclusive";
  entries: ToolBatchEntry<T>[];
}

/**
 * Partitions an ordered tool-call batch into consecutive parallel pools separated by exclusive barriers.
 */
export function partitionToolBatch<T>(
  items: readonly T[],
  isConcurrencySafe: (item: T) => boolean
): ToolBatchGroup<T>[] {
  const groups: ToolBatchGroup<T>[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const safe = isConcurrencySafe(item);
    if (!safe) {
      groups.push({ mode: "exclusive", entries: [{ item, index }] });
      continue;
    }
    const prev = groups[groups.length - 1];
    if (prev && prev.mode === "parallel") {
      prev.entries.push({ item, index });
    } else {
      groups.push({ mode: "parallel", entries: [{ item, index }] });
    }
  }
  return groups;
}

export interface ExecuteToolBatchOptions<T, R> {
  items: readonly T[];
  isConcurrencySafe: (item: T) => boolean;
  execute: (item: T, index: number) => Promise<R>;
  maxConcurrency?: number;
  signal?: AbortSignal;
  onBeforeGroup?: (group: ToolBatchGroup<T>) => void | Promise<void>;
  onItemSettled?: (item: T, result: R, index: number) => void;
  makeAbortedResult?: (item: T, index: number) => R;
}

/**
 * Executes consecutive concurrency-safe tools in a bounded parallel pool while running
 * non-concurrency-safe tools sequentially as exclusive barriers. Results are always
 * returned in the original deterministic model-emitted order.
 */
export async function executeToolBatch<T, R>(options: ExecuteToolBatchOptions<T, R>): Promise<R[]> {
  const { items, isConcurrencySafe, execute, signal, onBeforeGroup, onItemSettled, makeAbortedResult } =
    options;
  if (items.length === 0) return [];
  const rawLimit = options.maxConcurrency ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS;
  const maxConcurrency = Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 1);
  const groups = partitionToolBatch(items, isConcurrencySafe);
  const results = new Array<R>(items.length);

  for (const group of groups) {
    if (signal?.aborted) {
      if (makeAbortedResult) {
        for (const entry of group.entries) {
          results[entry.index] = makeAbortedResult(entry.item, entry.index);
        }
        continue;
      }
      throw signal.reason instanceof Error ? signal.reason : new Error("Tool batch aborted");
    }

    await onBeforeGroup?.(group);

    if (group.mode === "exclusive" || group.entries.length === 1 || maxConcurrency === 1) {
      for (const entry of group.entries) {
        if (signal?.aborted) {
          if (makeAbortedResult) {
            results[entry.index] = makeAbortedResult(entry.item, entry.index);
            continue;
          }
          throw signal.reason instanceof Error ? signal.reason : new Error("Tool batch aborted");
        }
        const value = await execute(entry.item, entry.index);
        results[entry.index] = value;
        onItemSettled?.(entry.item, value, entry.index);
      }
      continue;
    }

    const poolSize = Math.min(maxConcurrency, group.entries.length);
    let cursor = 0;
    let firstError: unknown;
    let hasError = false;

    const worker = async (): Promise<void> => {
      while (true) {
        if (hasError) return;
        const slot = cursor;
        cursor += 1;
        if (slot >= group.entries.length) return;
        const entry = group.entries[slot]!;
        if (signal?.aborted) {
          if (makeAbortedResult) {
            results[entry.index] = makeAbortedResult(entry.item, entry.index);
            continue;
          }
          if (!hasError) {
            hasError = true;
            firstError = signal.reason instanceof Error ? signal.reason : new Error("Tool batch aborted");
          }
          return;
        }
        try {
          const value = await execute(entry.item, entry.index);
          results[entry.index] = value;
          onItemSettled?.(entry.item, value, entry.index);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
          return;
        }
      }
    };

    await Promise.all(Array.from({ length: poolSize }, () => worker()));
    if (hasError) throw firstError;
  }

  return results;
}
