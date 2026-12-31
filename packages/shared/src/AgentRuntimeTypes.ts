import type { PromptAttachment } from "./CoreTypes.js";

export type TurnInboxItemKind = "steer" | "followup" | "inject";

export type TurnSteerMode = "inject" | "interrupt_restart";

export const USER_STEER_MESSAGE_BLOCK_ID = "user-steer-marker";

export function inferDefaultSteerMode(providerId?: string | null): TurnSteerMode {
  if (!providerId) return "inject";
  if (providerId.startsWith("api:")) return "inject";
  if (providerId === "antigravity") return "inject";
  return "interrupt_restart";
}

export interface TurnInboxItem {
  replay?: import("./Replication.js").ReplaySelection;
  id: string;
  kind: TurnInboxItemKind;
  text: string;
  attachments?: PromptAttachment[];
  createdAt: number;
  source?: string;
}

export interface TurnInboxSnapshot {
  nextStep: TurnInboxItem[];
  nextTurn: TurnInboxItem[];
  steerMode?: TurnSteerMode;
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
  header?: string;
  title?: string;
  description?: string;
  options?: UserQuestionOption[];
  multiSelect?: boolean;
  allowCustom?: boolean;
  mode: "blocking" | "timed";
  timeoutMs?: number;
  timedOut?: boolean;
  createdAt: number;
  intent?: "question" | "plan_review";
  pending?: boolean;
}

export interface UserQuestionAnswer {
  requestId: string;
  selectedOptions?: string[];
  customText?: string;
  text?: string;
  skipped?: boolean;
  cancelled?: boolean;
  timedOut?: boolean;
  answeredAt?: number;
}

export interface UserQuestionSubmitInput {
  requestId?: string;
  selectedOptions?: string[];
  customText?: string;
  skipped?: boolean;
  cancelled?: boolean;
}

export type ActionCardKind = "open_file" | "send_prompt" | "open_settings" | "custom";
export type ActionCardActionKind = "open_file" | "send_prompt" | "open_settings" | "dismiss";

export interface ActionCardAction {
  id: string;
  label: string;
  primary?: boolean;
  kind: ActionCardActionKind;
  payload?: Record<string, string>;
}

export interface ActionCardItem {
  id: string;
  sessionId: string;
  kind: ActionCardKind;
  title: string;
  summary?: string;
  status: "pending" | "applied" | "dismissed";
  createdAt: number;
  actions: ActionCardAction[];
  metadata?: Record<string, unknown>;
}

export type PlanReviewStatus = "pending" | "approved" | "rejected" | "dismissed";
export type PlanReviewDecisionAction = "approve" | "revise" | "dismiss";

export interface PlanReviewRequest {
  id: string;
  sessionId: string;
  planMarkdown: string;
  summary?: string;
  createdAt: number;
  status: PlanReviewStatus;
}

export interface PlanReviewDecisionInput {
  reviewId?: string;
  action: PlanReviewDecisionAction;
  feedback?: string;
}

export interface SessionDeliverableItem {
  id: string;
  path: string;
  relativePath: string;
  name: string;
  description?: string;
  sizeBytes?: number;
  createdAt: number;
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

export interface SessionWorkflowSnapshot {
  sessionId: string;
  planMode: boolean;
  todos: SessionTodoItem[];
  pendingQuestion: UserQuestionRequest | null;
  pendingPlanReview: PlanReviewRequest | null;
  actionCards: ActionCardItem[];
  presentedFiles: SessionDeliverableItem[];
  status: SessionStatusInfo;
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
  subagentMaxConcurrent?: number;
  subagentAllowedModels?: string[];
}
