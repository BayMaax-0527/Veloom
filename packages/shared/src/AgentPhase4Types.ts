export type SubagentProviderKind = "spawn" | "fork" | "acp";

export type SubagentStatus = "running" | "idle" | "completed" | "failed" | "interrupted";

export interface SubagentMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt: number;
}

export interface SubagentSummary {
  id: string;
  name: string;
  parentSessionId: string;
  providerKind: SubagentProviderKind;
  role: string;
  modelId?: string;
  status: SubagentStatus;
  depth: number;
  createdAt: number;
  updatedAt: number;
  lastMessagePreview?: string;
  transcript: SubagentMessage[];
}

export type AgentTeamTaskStatus = "pending" | "in_progress" | "completed" | "blocked";

export interface AgentTeamTask {
  id: string;
  title: string;
  description: string;
  status: AgentTeamTaskStatus;
  owner?: string;
  blockedBy: string[];
  writeScopes?: string[];
  revision: number;
  updatedAt: number;
}

export interface AgentTeamBoardState {
  sessionId: string;
  enabled: boolean;
  tasks: AgentTeamTask[];
}

export interface SessionReferenceCandidate {
  sessionId: string;
  projectId: string;
  projectName: string;
  title: string;
  providerId: string;
  updatedAt: string;
  messageCount: number;
}

export type SessionGoalStatus = "active" | "paused" | "waiting_user" | "blocked" | "complete";

export type SessionGoalActivation = "armed" | "disarmed";

export interface SessionGoalState {
  question?: import("./AgentRuntimeTypes.js").UserQuestionRequest;
  questionAnswers?: string[];
  replication?: {
    mode: "replicate" | "replay";
    skillId?: string;
    inputMessageId?: string;
    supplementIds?: string[];
  };
  id: string;
  sessionId: string;
  objective: string;
  status: SessionGoalStatus;
  activation: SessionGoalActivation;
  revision: number;
  roundCount: number;
  maxRounds: number;
  consecutiveBlockedChecks: number;
  lastProgressSummary?: string;
  blockedReason?: string;
  updatedAt: number;
}

export interface SessionGoalUpdatePatch {
  expectedRevision?: number;
  objective?: string;
  status?: SessionGoalStatus;
  maxRounds?: number;
  progressSummary?: string;
  blockedReason?: string;
}
