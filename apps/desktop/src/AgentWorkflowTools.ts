import { randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import type {
  ActionCardAction,
  ActionCardActionKind,
  ActionCardKind,
  PermissionPolicy,
  SessionDeliverableItem,
  SessionTodoItem,
  SessionTodoStatus,
  UserQuestionOption,
} from "@veloom/shared/Types.js";
import {
  ACTION_CARD_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  clampAskUserTimeoutMs,
  EXIT_PLAN_MODE_TOOL_DEFINITION,
  EXIT_PLAN_MODE_TOOL_NAME,
  PRESENT_FILES_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
  WORKFLOW_CORE_TOOL_DEFINITIONS,
} from "./AgentWorkflowSchemas.js";
import { sanitizeApprovalText } from "./ApprovalTextSanitizer.js";
import { isBlockedSensitiveHostPath, isProtectedSensitiveFile } from "./SecurityRules.js";
import type { SessionWorkflowManager } from "./SessionWorkflowState.js";

export {
  ACTION_CARD_TOOL_NAME,
  AGENT_WORKFLOW_TOOL_NAMES,
  ASK_USER_TOOL_NAME,
  buildDeliverableReferencePrompt,
  buildPlanModeSystemPrompt,
  buildWorkflowToolsPrompt,
  clampAskUserTimeoutMs,
  EXIT_PLAN_MODE_TOOL_NAME,
  isAgentWorkflowTool,
  isPlanModeBlockedMutation,
  PRESENT_FILES_TOOL_NAME,
  parsePlanSlashCommand,
  TODO_WRITE_TOOL_NAME,
} from "./AgentWorkflowSchemas.js";

const VALID_TODO_STATUSES = new Set<SessionTodoStatus>(["pending", "in_progress", "completed", "cancelled"]);
const VALID_CARD_KINDS = new Set<ActionCardKind>(["open_file", "send_prompt", "open_settings", "custom"]);
const VALID_ACTION_KINDS = new Set<ActionCardActionKind>([
  "open_file",
  "send_prompt",
  "open_settings",
  "dismiss",
]);
const MAX_PRESENT_FILES_PER_CALL = 8;
const MAX_TODOS_PER_CALL = 100;
const MAX_ACTION_CARD_ACTIONS = 6;

export interface WorkspaceWorkflowBinding {
  sessionId: string;
  manager: SessionWorkflowManager;
  questionsOnly?: boolean;
  clampTimeoutMs?: (rawTimeoutSec: number | undefined) => number;
}

export function getWorkflowToolDefinitions(binding?: WorkspaceWorkflowBinding): ApiToolDefinition[] {
  if (!binding) return [];
  if (binding.questionsOnly)
    return WORKFLOW_CORE_TOOL_DEFINITIONS.filter((tool) => tool.name === ASK_USER_TOOL_NAME);
  const list: ApiToolDefinition[] = [...WORKFLOW_CORE_TOOL_DEFINITIONS];
  if (binding.manager.getPlanMode(binding.sessionId)) {
    list.push(EXIT_PLAN_MODE_TOOL_DEFINITION);
  }
  return list;
}

function firstMarkdownHeading(markdown: string): string | undefined {
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

/**
 * Resolves and validates a deliverable file inside `projectRoot`:
 * - Blocks `..` path traversal and symlinks escaping the canonical project root via `lstat` + `realpath` + `stat`.
 * - Verifies the target exists and is a regular file (accepting outputs from any tool, shell command, Python script, or Office generator).
 */
export async function resolvePresentableFile(
  projectRoot: string,
  rawPath: string,
  protectedFilePatterns?: string[],
  dataDir?: string | null
): Promise<{ path: string; relativePath: string; name: string; sizeBytes: number }> {
  const cleaned = rawPath.trim();
  if (!cleaned) throw new Error("present_files requires a non-empty file path");
  const resolvedRoot = resolve(projectRoot);
  const realRoot = await realpath(resolvedRoot);
  const candidate = isAbsolute(cleaned) ? resolve(cleaned) : resolve(realRoot, cleaned);

  const relResolved = relative(resolvedRoot, candidate);
  const relReal = relative(realRoot, candidate);
  const escapesResolved =
    relResolved === ".." || relResolved.startsWith(`..${sep}`) || isAbsolute(relResolved);
  const escapesReal = relReal === ".." || relReal.startsWith(`..${sep}`) || isAbsolute(relReal);
  if (escapesResolved && escapesReal) {
    throw new Error(`Cannot present ${cleaned}: path escapes the project workspace`);
  }

  let lstatInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    lstatInfo = await lstat(candidate);
  } catch {
    throw new Error(`Cannot present ${cleaned}: file not found`);
  }

  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch {
    throw new Error(`Cannot present ${cleaned}: file target does not exist`);
  }

  const canonicalRel = relative(realRoot, realTarget);
  if (
    !canonicalRel ||
    canonicalRel === ".." ||
    canonicalRel.startsWith(`..${sep}`) ||
    isAbsolute(canonicalRel)
  ) {
    throw new Error(
      lstatInfo.isSymbolicLink()
        ? `Cannot present ${cleaned}: symlink escapes the project workspace`
        : `Cannot present ${cleaned}: path escapes the project workspace`
    );
  }

  const targetStat = await stat(realTarget);
  if (!targetStat.isFile()) {
    throw new Error(`Cannot present ${cleaned}: not a regular file`);
  }

  const relativePath = canonicalRel.split(sep).join("/");
  const realDataDir = dataDir ? await realpath(resolve(dataDir)).catch(() => resolve(dataDir)) : null;
  const hostSensitive = isBlockedSensitiveHostPath({
    realTargetPath: realTarget,
    dataDir,
    allowedDataSubdirs: realDataDir && realRoot !== realDataDir ? [realRoot] : [],
    protectedFilePatterns,
  });
  if (hostSensitive.blocked) {
    throw new Error(
      `Cannot present ${cleaned}: matches protected sensitive file rule (${hostSensitive.reason ?? "sensitive"})`
    );
  }
  if (protectedFilePatterns?.length) {
    const prot = isProtectedSensitiveFile(relativePath, protectedFilePatterns);
    if (prot.protected) {
      throw new Error(
        `Cannot present ${cleaned}: matches protected sensitive file rule (${prot.matchedRule})`
      );
    }
  }

  return {
    path: join(resolvedRoot, canonicalRel),
    relativePath,
    name: basename(realTarget),
    sizeBytes: targetStat.size,
  };
}

function normalizeStringPayload(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (typeof v === "string") out[k] = sanitizeApprovalText(v);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function executeAgentWorkflowTool(
  name: string,
  args: Record<string, unknown>,
  binding: WorkspaceWorkflowBinding,
  ctx: {
    projectRoot: string;
    permissionPolicy?: PermissionPolicy;
    dataDir?: string | null;
    signal?: AbortSignal;
  }
): Promise<ApiToolExecResult> {
  const { sessionId, manager } = binding;
  if (binding.questionsOnly && name !== ASK_USER_TOOL_NAME)
    return { isError: true, outputText: "请使用 Loomi 自身的成果入口。" };

  if (name === TODO_WRITE_TOOL_NAME) {
    if (!Array.isArray(args.todos)) {
      return { isError: true, outputText: "veloom_todo_write requires `todos` to be an array." };
    }
    if (args.todos.length > MAX_TODOS_PER_CALL) {
      return {
        isError: true,
        outputText: `veloom_todo_write supports at most ${MAX_TODOS_PER_CALL} todo items.`,
      };
    }
    const normalized: SessionTodoItem[] = [];
    for (let i = 0; i < args.todos.length; i += 1) {
      const raw = args.todos[i];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { isError: true, outputText: `Todo item at index ${i} must be an object.` };
      }
      const item = raw as Record<string, unknown>;
      const content = typeof item.content === "string" ? item.content.trim() : "";
      const status = typeof item.status === "string" ? (item.status as SessionTodoStatus) : null;
      if (!content)
        return { isError: true, outputText: `Todo item at index ${i} requires non-empty content.` };
      if (!status || !VALID_TODO_STATUSES.has(status)) {
        return {
          isError: true,
          outputText: `Todo item at index ${i} has invalid status; expected pending|in_progress|completed|cancelled.`,
        };
      }
      const id =
        typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 128) : `todo-${i + 1}`;
      normalized.push({ id, content: content.slice(0, 500), status });
    }
    const snapshot = manager.setTodos(sessionId, normalized);
    const openCount = snapshot.todos.filter(
      (t) => t.status === "pending" || t.status === "in_progress"
    ).length;
    return {
      outputText: JSON.stringify({
        ok: true,
        count: snapshot.todos.length,
        openCount,
        todos: snapshot.todos,
      }),
    };
  }

  if (name === ASK_USER_TOOL_NAME) {
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (!question)
      return { isError: true, outputText: "veloom_ask_user requires a non-empty `question` string." };
    const header = typeof args.header === "string" && args.header.trim() ? args.header.trim() : undefined;
    let options: UserQuestionOption[] | undefined;
    if (args.options !== undefined) {
      if (!Array.isArray(args.options)) {
        return { isError: true, outputText: "veloom_ask_user `options` must be an array when provided." };
      }
      options = [];
      for (const rawOpt of args.options) {
        if (!rawOpt || typeof rawOpt !== "object" || Array.isArray(rawOpt)) continue;
        const rec = rawOpt as Record<string, unknown>;
        const label = typeof rec.label === "string" ? rec.label.trim() : "";
        if (!label) continue;
        const description =
          typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
        options.push({ label, ...(description ? { description } : {}) });
      }
      if (options.length === 0) options = undefined;
    }
    const multiSelect = Boolean(args.multiSelect ?? args.multi_select ?? false);
    const allowCustom = (args.allowCustom ?? args.allow_custom) !== false;
    const rawTimeout =
      typeof args.timeoutSec === "number"
        ? args.timeoutSec
        : typeof args.timeout === "number"
          ? args.timeout
          : undefined;
    const explicitMode = args.mode === "blocking" || args.mode === "timed" ? args.mode : undefined;
    const mode: "blocking" | "timed" =
      explicitMode === "blocking" || rawTimeout === -1 ? "blocking" : "timed";
    const clampFn = binding.clampTimeoutMs ?? clampAskUserTimeoutMs;
    const timeoutMs = mode === "timed" ? clampFn(rawTimeout) : undefined;

    const outcome = await manager.askUser(
      sessionId,
      {
        question,
        ...(header ? { header } : {}),
        ...(options ? { options } : {}),
        multiSelect,
        allowCustom,
        mode,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      ctx.signal
    );

    if (outcome.kind === "pending") {
      return {
        outputText: JSON.stringify({
          pending: true,
          questionId: outcome.questionId,
          message: outcome.message,
        }),
      };
    }
    if (outcome.kind === "skipped") {
      return {
        outputText: JSON.stringify({
          skipped: true,
          questionId: outcome.questionId,
          message:
            "User skipped this question. Continue without re-asking and do not treat skip as permission.",
        }),
      };
    }
    return {
      outputText: JSON.stringify({
        answered: true,
        questionId: outcome.questionId,
        selectedOptions: outcome.selectedOptions,
        ...(outcome.customText ? { customText: outcome.customText } : {}),
      }),
    };
  }

  if (name === ACTION_CARD_TOOL_NAME) {
    const title = typeof args.title === "string" ? sanitizeApprovalText(args.title.trim()) : "";
    if (!title) return { isError: true, outputText: "veloom_action_card requires a non-empty `title`." };
    const rawKind = typeof args.kind === "string" ? (args.kind as ActionCardKind) : "custom";
    const kind: ActionCardKind = VALID_CARD_KINDS.has(rawKind) ? rawKind : "custom";
    const summary =
      typeof args.summary === "string" && args.summary.trim()
        ? sanitizeApprovalText(args.summary.trim())
        : undefined;
    if (!Array.isArray(args.actions) || args.actions.length === 0) {
      return { isError: true, outputText: "veloom_action_card requires at least one action in `actions`." };
    }
    const actions: ActionCardAction[] = [];
    for (let i = 0; i < Math.min(args.actions.length, MAX_ACTION_CARD_ACTIONS); i += 1) {
      const rawAction = args.actions[i];
      if (!rawAction || typeof rawAction !== "object" || Array.isArray(rawAction)) continue;
      const rec = rawAction as Record<string, unknown>;
      const label = typeof rec.label === "string" ? sanitizeApprovalText(rec.label.trim()) : "";
      const actionKind = typeof rec.kind === "string" ? (rec.kind as ActionCardActionKind) : null;
      if (!label || !actionKind || !VALID_ACTION_KINDS.has(actionKind)) {
        return {
          isError: true,
          outputText: `Action at index ${i} requires a non-empty label and valid kind (open_file|send_prompt|open_settings|dismiss).`,
        };
      }
      const payload = normalizeStringPayload(rec.payload);
      if (actionKind === "open_file") {
        const rawOpenPath = payload?.path?.trim() || payload?.filePath?.trim() || "";
        if (!rawOpenPath) {
          return {
            isError: true,
            outputText: `Action at index ${i} with kind "open_file" requires a non-empty payload.path.`,
          };
        }
        try {
          const verified = await resolvePresentableFile(
            ctx.projectRoot,
            rawOpenPath,
            ctx.permissionPolicy?.protectedFilePatterns,
            ctx.dataDir
          );
          const nextPayload: Record<string, string> = { ...payload, path: verified.path };
          delete nextPayload.filePath;
          actions.push({
            id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `action-${i + 1}`,
            label,
            ...(rec.primary ? { primary: true } : {}),
            kind: actionKind,
            payload: nextPayload,
          });
          continue;
        } catch (err) {
          return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
        }
      }
      if (actionKind === "send_prompt") {
        const canonicalPrompt = (payload?.prompt?.trim() || payload?.text?.trim() || label).trim();
        if (!canonicalPrompt) {
          return {
            isError: true,
            outputText: `Action at index ${i} with kind "send_prompt" requires a non-empty prompt.`,
          };
        }
        const nextPayload: Record<string, string> = { ...payload, prompt: canonicalPrompt };
        delete nextPayload.text;
        actions.push({
          id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `action-${i + 1}`,
          label,
          ...(rec.primary ? { primary: true } : {}),
          kind: actionKind,
          payload: nextPayload,
        });
        continue;
      }
      actions.push({
        id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `action-${i + 1}`,
        label,
        ...(rec.primary ? { primary: true } : {}),
        kind: actionKind,
        ...(payload ? { payload } : {}),
      });
    }
    if (actions.length === 0) {
      return { isError: true, outputText: "veloom_action_card requires at least one valid action." };
    }
    const card = manager.addActionCard(sessionId, { kind, title, ...(summary ? { summary } : {}), actions });
    return { outputText: JSON.stringify({ ok: true, card }) };
  }

  if (name === PRESENT_FILES_TOOL_NAME) {
    if (
      !Array.isArray(args.files) ||
      args.files.length === 0 ||
      args.files.length > MAX_PRESENT_FILES_PER_CALL
    ) {
      return {
        isError: true,
        outputText: `veloom_present_files accepts 1 to ${MAX_PRESENT_FILES_PER_CALL} files.`,
      };
    }
    const items: SessionDeliverableItem[] = [];
    const createdAt = Date.now();
    for (const rawEntry of args.files) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        return { isError: true, outputText: "Each entry in `files` must be an object with a `path`." };
      }
      const rec = rawEntry as Record<string, unknown>;
      const rawPath = typeof rec.path === "string" ? rec.path : "";
      const description =
        typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
      try {
        const resolved = await resolvePresentableFile(
          ctx.projectRoot,
          rawPath,
          ctx.permissionPolicy?.protectedFilePatterns,
          ctx.dataDir
        );
        items.push({
          id: `deliv-${randomUUID()}`,
          path: resolved.path,
          relativePath: resolved.relativePath,
          name: resolved.name,
          ...(description ? { description } : {}),
          sizeBytes: resolved.sizeBytes,
          createdAt,
        });
      } catch (err) {
        return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
      }
    }
    ctx.signal?.throwIfAborted();
    manager.addPresentedFiles(sessionId, items);
    return {
      outputText: JSON.stringify({ ok: true, files: items }),
      locations: items.map((item) => ({ path: item.path })),
    };
  }

  if (name === EXIT_PLAN_MODE_TOOL_NAME) {
    if (!manager.getPlanMode(sessionId)) {
      return {
        isError: true,
        outputText: "veloom_exit_plan_mode is only available while plan mode is active.",
      };
    }
    const planMarkdown = typeof args.plan === "string" ? args.plan.trim() : "";
    if (!planMarkdown) {
      return { isError: true, outputText: "veloom_exit_plan_mode requires a non-empty Markdown `plan`." };
    }
    const summary =
      (typeof args.summary === "string" && args.summary.trim() ? args.summary.trim() : undefined) ??
      firstMarkdownHeading(planMarkdown);
    const outcome = await manager.requestPlanReview(sessionId, { planMarkdown, summary }, ctx.signal);
    if (outcome.action === "approve") {
      return {
        outputText: JSON.stringify({ approved: true, message: "Plan approved. Proceed with execution." }),
      };
    }
    if (outcome.action === "revise") {
      return {
        outputText: JSON.stringify({
          approved: false,
          feedback: outcome.feedback,
          message: outcome.feedback
            ? `Plan revision requested by user: ${outcome.feedback}`
            : "Plan revision requested by user. Revise the plan and call veloom_exit_plan_mode again.",
        }),
      };
    }
    return { outputText: JSON.stringify({ dismissed: true, message: "User dismissed the plan review." }) };
  }

  return { isError: true, outputText: `Unknown workflow tool: ${name}` };
}
