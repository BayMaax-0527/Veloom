import type {
  ActionCardItem,
  PlanEntryItem,
  PlanReviewRequest,
  SessionDeliverableItem,
  SessionStatusInfo,
  SessionStatusKind,
  SessionStatusTone,
  SessionTodoItem,
  SessionTodoStatus,
  SessionWorkflowSnapshot,
  UserQuestionOption,
  UserQuestionRequest,
} from "@veloom/shared/Types.js";

export const STALE_TODO_REMINDER_STEPS = 24;
export const DEFAULT_ASK_TIMEOUT_SEC = 120;
export const MIN_ASK_TIMEOUT_SEC = 5;
export const MAX_ASK_TIMEOUT_SEC = 600;
export const MAX_ACTION_CARDS_PER_SESSION = 30;
export const MAX_PRESENTED_FILES_PER_SESSION = 50;
export const TIMED_QUESTION_PENDING_MESSAGE =
  "No user answer yet. Continue independent work; if the user replies later, their answer will be delivered to you.";

export const STATUS_TONE: Readonly<Record<SessionStatusKind, SessionStatusTone>> = {
  approval: "warning",
  question: "warning",
  plan_review: "warning",
  running: "ongoing",
  error: "error",
  unread_done: "done",
  idle: "idle",
};

export interface AskUserInput {
  question: string;
  header?: string;
  options?: UserQuestionOption[];
  multiSelect?: boolean;
  allowCustom?: boolean;
  mode: "blocking" | "timed";
  timeoutMs?: number;
}

export type AskUserOutcome =
  | { kind: "answered"; questionId: string; selectedOptions: string[]; customText?: string }
  | { kind: "skipped"; questionId: string }
  | { kind: "pending"; questionId: string; message: string };

export type PlanReviewOutcome =
  { action: "approve" } | { action: "revise"; feedback: string } | { action: "dismiss" };

export interface SessionWorkflowDeps {
  getPlanMode: (sessionId: string) => boolean;
  getReplicationQuestion?: (sessionId: string) => UserQuestionRequest | undefined;
  saveReplicationQuestion?: (
    sessionId: string,
    question: UserQuestionRequest | undefined,
    answer?: string
  ) => void;
  replicationRunId?: (sessionId: string) => string | undefined;
  setPlanMode: (sessionId: string, enabled: boolean) => void;
  isTurnActive: (sessionId: string) => boolean;
  deliverLateAnswer: (sessionId: string, mode: "steer" | "followup", text: string) => void;
  onWorkflowUpdated?: (snapshot: SessionWorkflowSnapshot) => void;
  onSessionStatusesUpdated?: (statuses: Record<string, SessionStatusInfo>) => void;
  staleTodoReminderSteps?: number;
  now?: () => number;
}

export interface QuestionWaiter {
  requestId: string;
  resolve: (outcome: AskUserOutcome) => void;
  timer: ReturnType<typeof setTimeout> | null;
  cleanupAbort?: () => void;
}

export interface PlanReviewWaiter {
  reviewId: string;
  resolve: (outcome: PlanReviewOutcome) => void;
  cleanupAbort?: () => void;
}

export interface SessionWorkflowRecord {
  todos: SessionTodoItem[];
  todoRunId?: string;
  stepsSinceTodoUpdate: number;
  pendingQuestion: UserQuestionRequest | null;
  replicationQuestionId?: string;
  questionWaiter: QuestionWaiter | null;
  pendingPlanReview: PlanReviewRequest | null;
  planReviewWaiter: PlanReviewWaiter | null;
  actionCards: ActionCardItem[];
  presentedFiles: (SessionDeliverableItem & { runId?: string })[];
  pendingApprovalIds: Map<string, string | undefined>;
  running: boolean;
  lastOutcome: "completed" | "cancelled" | "error" | null;
  errorLabel?: string;
  unreadDone: boolean;
  statusUpdatedAt: number;
  lastStatusKey: string;
}

export function createSessionWorkflowRecord(now: number): SessionWorkflowRecord {
  return {
    todos: [],
    stepsSinceTodoUpdate: 0,
    pendingQuestion: null,
    questionWaiter: null,
    pendingPlanReview: null,
    planReviewWaiter: null,
    actionCards: [],
    presentedFiles: [],
    pendingApprovalIds: new Map(),
    running: false,
    lastOutcome: null,
    unreadDone: false,
    statusUpdatedAt: now,
    lastStatusKey: "idle:",
  };
}

export function hasOpenTodos(todos: readonly SessionTodoItem[]): boolean {
  return todos.some((item) => item.status === "pending" || item.status === "in_progress");
}

export function buildStaleTodoReminder(todos: readonly SessionTodoItem[]): string {
  const lines = todos.map((item, idx) => `${idx + 1}. [${item.status}] ${item.content}`);
  return [
    "<system_reminder>",
    "An open todo list has not been updated for many steps. Reconcile it with your actual progress via `veloom_todo_write` (mark finished tasks `completed`, active task `in_progress`, or clear with `todos: []` if no longer needed). Keep this internal note out of user-facing text.",
    "",
    "Current todos:",
    ...lines,
    "</system_reminder>",
  ].join("\n");
}

export function normalizeAcpPlanEntriesToTodos(entries: readonly PlanEntryItem[]): SessionTodoItem[] {
  const out: SessionTodoItem[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry.content !== "string") continue;
    const content = entry.content.trim();
    if (!content) continue;
    const status: SessionTodoStatus =
      entry.status === "in_progress" || entry.status === "completed" ? entry.status : "pending";
    out.push({ id: `acp-plan-${i + 1}`, content, status });
  }
  return out;
}

export function parseMarkdownChecklistToTodos(markdown: string): SessionTodoItem[] {
  const out: SessionTodoItem[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^\s*[-*]\s+\[([ xX~-])\]\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const marker = match[1];
    const content = match[2]!.trim();
    if (!content) continue;
    const status: SessionTodoStatus =
      marker === "x" || marker === "X"
        ? "completed"
        : marker === "~"
          ? "in_progress"
          : marker === "-"
            ? "cancelled"
            : "pending";
    out.push({ id: `acp-plan-${out.length + 1}`, content, status });
  }
  return out;
}

export function formatLateQuestionAnswer(
  question: UserQuestionRequest,
  selectedOptions: readonly string[],
  customText?: string
): string {
  const lines = [`[Answer to pending question ${question.id}]`, `Question: ${question.question}`];
  if (selectedOptions.length > 0) lines.push(`Selected: ${selectedOptions.join(", ")}`);
  if (customText) lines.push(`Answer: ${customText}`);
  return lines.join("\n");
}

export function computeWorkflowStatus(
  sessionId: string,
  rec: SessionWorkflowRecord | undefined,
  now: () => number
): SessionStatusInfo {
  if (!rec) return { sessionId, kind: "idle", tone: "idle", updatedAt: now() };
  let kind: SessionStatusKind = "idle";
  let label: string | undefined;
  if (rec.pendingApprovalIds.size > 0) {
    kind = "approval";
    const lastLabel = Array.from(rec.pendingApprovalIds.values()).at(-1);
    if (lastLabel) label = lastLabel;
  } else if (rec.pendingQuestion !== null) {
    kind = "question";
    label = rec.pendingQuestion.header || rec.pendingQuestion.question.slice(0, 80);
  } else if (rec.pendingPlanReview?.status === "pending") {
    kind = "plan_review";
    label = rec.pendingPlanReview.summary;
  } else if (rec.running) {
    kind = "running";
  } else if (rec.lastOutcome === "error") {
    kind = "error";
    label = rec.errorLabel;
  } else if (rec.unreadDone) {
    kind = "unread_done";
  }
  const statusKey = `${kind}:${label ?? ""}`;
  if (statusKey !== rec.lastStatusKey) {
    rec.lastStatusKey = statusKey;
    rec.statusUpdatedAt = now();
  }
  return {
    sessionId,
    kind,
    tone: STATUS_TONE[kind],
    ...(label ? { label } : {}),
    updatedAt: rec.statusUpdatedAt,
  };
}

export function cloneWorkflowSnapshot(
  sessionId: string,
  planMode: boolean,
  rec: SessionWorkflowRecord,
  status: SessionStatusInfo
): SessionWorkflowSnapshot {
  return {
    sessionId,
    planMode,
    todos: rec.todos.map((item) => ({ ...item })),
    pendingQuestion: rec.pendingQuestion
      ? {
          ...rec.pendingQuestion,
          ...(rec.pendingQuestion.options
            ? { options: rec.pendingQuestion.options.map((opt) => ({ ...opt })) }
            : {}),
        }
      : null,
    pendingPlanReview: rec.pendingPlanReview ? { ...rec.pendingPlanReview } : null,
    actionCards: rec.actionCards.map((card) => ({
      ...card,
      actions: card.actions.map((action) => ({
        ...action,
        ...(action.payload ? { payload: { ...action.payload } } : {}),
      })),
    })),
    presentedFiles: rec.presentedFiles.map((file) => ({ ...file })),
    status: { ...status },
  };
}
