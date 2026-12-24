import type {
  ActionCardItem,
  InterruptedSessionRecord,
  PlanReviewDecisionInput,
  SessionStatusInfo,
  SessionWorkflowSnapshot,
  TurnInboxItem,
  TurnInboxSnapshot,
  UserQuestionSubmitInput,
} from "./AgentRuntimeTypes.js";

export interface VeloomAgentBridge {
  steer: (
    sessionId: string,
    text: string
  ) => Promise<{
    ok: boolean;
    item?: TurnInboxItem;
    snapshot: TurnInboxSnapshot;
    error?: string;
  }>;
  queueFollowup: (
    sessionId: string,
    text: string
  ) => Promise<{
    ok: boolean;
    item?: TurnInboxItem;
    snapshot: TurnInboxSnapshot;
    error?: string;
  }>;
  removeQueued: (
    sessionId: string,
    itemId: string
  ) => Promise<{
    ok: boolean;
    removed: boolean;
    snapshot: TurnInboxSnapshot;
  }>;
  clearQueue: (sessionId: string) => Promise<{
    ok: boolean;
    snapshot: TurnInboxSnapshot;
  }>;
  getQueue: (sessionId: string) => Promise<TurnInboxSnapshot>;
  listInterrupted: () => Promise<InterruptedSessionRecord[]>;
  resumeInterrupted: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  dismissInterrupted: (sessionId: string) => Promise<{ ok: boolean; dismissed: boolean }>;
  onInboxUpdated: (
    listener: (payload: { sessionId: string; snapshot: TurnInboxSnapshot }) => void
  ) => () => void;
  onRecoveryUpdated: (listener: (payload: { items: InterruptedSessionRecord[] }) => void) => () => void;

  getWorkflowState: (sessionId: string) => Promise<SessionWorkflowSnapshot>;
  listSessionStatuses: () => Promise<Record<string, SessionStatusInfo>>;
  markSessionSeen: (sessionId: string) => Promise<{ ok: boolean; status: SessionStatusInfo }>;
  answerQuestion: (
    sessionId: string,
    answer: UserQuestionSubmitInput
  ) => Promise<{
    ok: boolean;
    deliveredMode?: "direct" | "steer" | "followup" | "skipped";
    snapshot: SessionWorkflowSnapshot;
    error?: string;
  }>;
  setPlanMode: (
    sessionId: string,
    enabled: boolean
  ) => Promise<{
    ok: boolean;
    planMode: boolean;
    snapshot: SessionWorkflowSnapshot;
    error?: string;
  }>;
  resolvePlanReview: (
    sessionId: string,
    decision: PlanReviewDecisionInput
  ) => Promise<{
    ok: boolean;
    planMode: boolean;
    snapshot: SessionWorkflowSnapshot;
    error?: string;
  }>;
  resolveActionCard: (
    sessionId: string,
    cardId: string,
    resolution: {
      status: "applied" | "dismissed";
      actionId?: string;
    }
  ) => Promise<{
    ok: boolean;
    card?: ActionCardItem;
    snapshot: SessionWorkflowSnapshot;
    error?: string;
  }>;
  onWorkflowUpdated: (listener: (snapshot: SessionWorkflowSnapshot) => void) => () => void;
  onSessionStatusesUpdated: (listener: (statuses: Record<string, SessionStatusInfo>) => void) => () => void;
}
