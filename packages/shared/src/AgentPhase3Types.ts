export type BackgroundJobStatus = "running" | "completed" | "failed" | "killed" | "timed_out";

export type BackgroundJobKind = "shell" | "task";

export type BackgroundJobOutputChannel = "stdout" | "stderr" | "system";

export interface BackgroundJobSummary {
  id: string;
  sessionId: string;
  kind: BackgroundJobKind;
  label: string;
  command?: string;
  cwd?: string;
  status: BackgroundJobStatus;
  startedAt: number;
  finishedAt?: number;
  durationMs: number;
  totalBytes: number;
  retainedBytes: number;
  earliestOffset: number;
  spilled: boolean;
  spillPath?: string;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  pid?: number;
}

export interface BackgroundJobOutputChunk {
  at: number;
  text: string;
  channel?: BackgroundJobOutputChannel;
  gapBefore?: boolean;
}

export interface BackgroundJobOutputReadResult {
  jobId: string;
  status: BackgroundJobStatus;
  chunks: BackgroundJobOutputChunk[];
  text: string;
  offset: number;
  nextOffset: number;
  totalBytes: number;
  earliestOffset: number;
  lossy: boolean;
  spilled: boolean;
  spillPath?: string;
  done: boolean;
  timedOut?: boolean;
  interrupted?: boolean;
  exitCode?: number | null;
  error?: string;
}

export interface SidechatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  thought?: string;
  createdAt: number;
  status?: "streaming" | "completed" | "cancelled" | "error";
  error?: string;
}

export interface SidechatThread {
  id: string;
  parentSessionId: string;
  title: string;
  quoteText?: string;
  sourceMessageId?: string;
  providerId?: string;
  modelId?: string | null;
  running: boolean;
  createdAt: number;
  updatedAt: number;
  messages: SidechatMessage[];
}

export interface SidechatCreateInput {
  parentSessionId: string;
  title?: string;
  quoteText?: string;
  sourceMessageId?: string;
  initialPrompt?: string;
}

export type SidechatStreamEvent =
  | {
      type: "thread_created";
      thread: SidechatThread;
    }
  | {
      type: "thread_updated";
      thread: SidechatThread;
    }
  | {
      type: "thread_closed";
      sidechatId: string;
      parentSessionId: string;
    }
  | {
      type: "message_started";
      sidechatId: string;
      parentSessionId: string;
      messageId: string;
    }
  | {
      type: "text_delta";
      sidechatId: string;
      parentSessionId: string;
      messageId: string;
      text: string;
    }
  | {
      type: "thought_delta";
      sidechatId: string;
      parentSessionId: string;
      messageId: string;
      text: string;
    }
  | {
      type: "message_completed";
      sidechatId: string;
      parentSessionId: string;
      message: SidechatMessage;
      stopReason: string;
    }
  | {
      type: "message_error";
      sidechatId: string;
      parentSessionId: string;
      messageId?: string;
      error: string;
    };

export interface TurnOutlineTokens {
  input: number;
  output: number;
  thought: number;
  cached: number;
  total: number;
}

export interface TurnOutlineEntry {
  turnIndex: number;
  userMessageId: string;
  assistantMessageId?: string;
  promptPreview: string;
  replyPreview: string;
  toolCount: number;
  errorCount: number;
  startedAt: string;
  finishedAt?: string;
  durationMs: number;
  tokens: TurnOutlineTokens;
  costsByCurrency?: Record<string, number>;
}

export interface SessionRuntimeStats {
  sessionId: string;
  totalTurns: number;
  totalToolCalls: number;
  totalErrors: number;
  totalDurationMs: number;
  avgTurnMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalThoughtTokens: number;
  totalCachedTokens: number;
  totalTokens: number;
  costsByCurrency: Record<string, number>;
}

export interface SessionTrajectorySummary {
  sessionId: string;
  turns: TurnOutlineEntry[];
  stats: SessionRuntimeStats;
  generatedAt: number;
}
