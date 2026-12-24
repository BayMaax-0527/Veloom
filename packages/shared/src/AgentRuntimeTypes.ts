export type TurnInboxItemKind = "steer" | "followup" | "inject";

export interface TurnInboxItem {
  id: string;
  kind: TurnInboxItemKind;
  text: string;
  createdAt: number;
  source?: string;
}

export interface TurnInboxSnapshot {
  nextStep: TurnInboxItem[];
  nextTurn: TurnInboxItem[];
}

export type SessionTodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface SessionTodoItem {
  id: string;
  content: string;
  status: SessionTodoStatus;
}

export interface UserQuestionOption {
  id?: string;
  label: string;
  description?: string;
  value?: string;
}

export interface UserQuestionRequest {
  id: string;
  sessionId: string;
  question: string;
  title?: string;
  description?: string;
  options?: UserQuestionOption[];
  multiSelect?: boolean;
  allowCustom?: boolean;
  mode: "blocking" | "timed";
  timeoutMs?: number;
  intent?: "question" | "plan_review";
  pending?: boolean;
  createdAt?: number;
}

export interface UserQuestionAnswer {
  requestId: string;
  selectedOptions?: string[];
  customText?: string;
  text?: string;
  cancelled?: boolean;
  timedOut?: boolean;
  answeredAt?: number;
}

export interface ActionCardAction {
  id: string;
  label: string;
  kind?: "primary" | "secondary" | "danger";
  payload?: Record<string, unknown>;
}

export interface ActionCardItem {
  id: string;
  kind: string;
  title: string;
  summary?: string;
  status: "pending" | "applied" | "dismissed";
  actions: ActionCardAction[];
  createdAt?: number;
  metadata?: Record<string, unknown>;
}

export type SessionStatusTone = "idle" | "ongoing" | "warning" | "error" | "done";

export type SessionStatusKind =
  "idle" | "running" | "approval" | "question" | "plan_review" | "error" | "unread_done";

export interface SessionStatusInfo {
  sessionId: string;
  tone: SessionStatusTone;
  kind: SessionStatusKind;
  label?: string;
  updatedAt: number;
}

export interface SessionRunningState {
  turnId: string;
  startedAt: number;
  lastStepAt: number;
  phase?: "starting" | "llm" | "tool" | "acp";
  activeToolCallIds?: string[];
  activeToolNames?: string[];
  providerId?: string;
  modelId?: string | null;
  pid?: number;
  priorCrashTimestamps?: number[];
  reconciledAt?: number;
}

export interface InterruptedSessionRecord {
  sessionId: string;
  projectId: string;
  sessionTitle: string;
  turnId: string;
  startedAt: number;
  lastStepAt: number;
  interruptedAt: number;
  reason: string;
  canAutoResume: boolean;
}

export interface AgentRuntimePreferences {
  busyEnterBehavior?: "steer" | "queue";
  maxParallelToolCalls?: number;
}
