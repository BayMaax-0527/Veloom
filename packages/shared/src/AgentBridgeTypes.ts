import type {
  BackgroundJobOutputReadResult,
  BackgroundJobSummary,
  SessionTrajectorySummary,
  SidechatCreateInput,
  SidechatStreamEvent,
  SidechatThread,
} from "./AgentPhase3Types.js";
import type {
  AgentTeamBoardState,
  SessionGoalState,
  SessionGoalUpdatePatch,
  SessionReferenceCandidate,
  SubagentSummary,
} from "./AgentPhase4Types.js";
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
import type { PromptAttachment } from "./CoreTypes.js";
import type { ReplaySelection } from "./Replication.js";

export interface VeloomAgentBridge {
  steer: (
    sessionId: string,
    text: string,
    attachments?: PromptAttachment[]
  ) => Promise<{
    ok: boolean;
    item?: TurnInboxItem;
    snapshot: TurnInboxSnapshot;
    error?: string;
  }>;
  queueFollowup: (
    sessionId: string,
    text: string,
    attachments?: PromptAttachment[],
    replay?: ReplaySelection
  ) => Promise<{
    ok: boolean;
    item?: TurnInboxItem;
    snapshot: TurnInboxSnapshot;
    error?: string;
  }>;
  editQueued: (
    sessionId: string,
    itemId: string,
    text: string
  ) => Promise<{
    ok: boolean;
    item?: TurnInboxItem;
    snapshot: TurnInboxSnapshot;
    error?: string;
  }>;
  promoteQueued: (
    sessionId: string,
    itemId: string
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

  listJobs: (sessionId?: string) => Promise<BackgroundJobSummary[]>;
  getJobOutput: (
    jobId: string,
    offset?: number,
    maxBytes?: number
  ) => Promise<BackgroundJobOutputReadResult | null>;
  killJob: (jobId: string) => Promise<{ ok: boolean; job?: BackgroundJobSummary; error?: string }>;
  onJobsUpdated: (
    listener: (payload: { sessionId?: string; jobs: BackgroundJobSummary[] }) => void
  ) => () => void;

  createSidechat: (
    input: SidechatCreateInput
  ) => Promise<{ ok: boolean; thread?: SidechatThread; error?: string }>;
  sendSidechatMessage: (
    sidechatId: string,
    text: string
  ) => Promise<{ ok: boolean; thread?: SidechatThread; error?: string }>;
  stopSidechat: (sidechatId: string) => Promise<{ ok: boolean; stopped: boolean }>;
  listSidechats: (parentSessionId: string) => Promise<SidechatThread[]>;
  closeSidechat: (sidechatId: string) => Promise<{ ok: boolean; closed: boolean }>;
  onSidechatEvent: (listener: (event: SidechatStreamEvent) => void) => () => void;

  getTrajectory: (sessionId: string) => Promise<SessionTrajectorySummary>;

  listSubagents: (parentSessionId: string) => Promise<SubagentSummary[]>;
  interruptSubagent: (agentId: string) => Promise<{ ok: boolean; agent?: SubagentSummary; error?: string }>;
  sendSubagentMessage: (
    agentId: string,
    text: string
  ) => Promise<{ ok: boolean; agent?: SubagentSummary; error?: string }>;
  onSubagentsUpdated: (
    listener: (payload: { parentSessionId: string; subagents: SubagentSummary[] }) => void
  ) => () => void;

  setTeamMode: (
    sessionId: string,
    enabled: boolean
  ) => Promise<{ ok: boolean; board: AgentTeamBoardState; error?: string }>;
  getTeamBoard: (sessionId: string) => Promise<AgentTeamBoardState>;
  onTeamBoardUpdated: (listener: (board: AgentTeamBoardState) => void) => () => void;

  listSessionCandidates: (query?: string, excludeSessionId?: string) => Promise<SessionReferenceCandidate[]>;

  getGoal: (sessionId: string) => Promise<SessionGoalState | null>;
  createGoal: (
    sessionId: string,
    objective: string,
    maxRounds?: number
  ) => Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }>;
  updateGoal: (
    sessionId: string,
    patch: SessionGoalUpdatePatch
  ) => Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }>;
  pauseGoal: (sessionId: string) => Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }>;
  resumeGoal: (sessionId: string) => Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }>;
  clearGoal: (sessionId: string) => Promise<{ ok: boolean; cleared: boolean }>;
  onGoalUpdated: (
    listener: (payload: { sessionId: string; goal: SessionGoalState | null }) => void
  ) => () => void;
}
