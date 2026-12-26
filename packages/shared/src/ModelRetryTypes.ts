import type { ProviderId, SessionRecord } from "./CoreTypes.js";

export type ModelRetryMode = "new_branch" | "in_place";

export interface SessionBranchLink {
  sessionId: string;
  title: string;
  parentSessionId: string;
  parentMessageId: string;
  branchOriginMessageId: string | null;
  providerId: ProviderId;
  modelId: string | null;
  branchModelLabel: string | null;
  createdAt: string;
}

export interface ModelRetryTarget {
  providerId: ProviderId;
  modelId: string | null;
  thoughtLevel?: string | null;
  modeId?: string | null;
}

export interface ModelRetryPreviewRequest {
  sessionId: string;
  messageId: string;
  target: ModelRetryTarget;
  mode: ModelRetryMode;
}

export interface ModelRetryPreviewResult {
  ok: boolean;
  error?: string;
  anchorUserMessageId?: string;
  historyMessageCount: number;
  attachmentCount: number;
  imageAttachmentCount: number;
  hasLocalOnlyMaterial: boolean;
  subsequentTurnsCount: number;
  sourceProviderLabel: string;
  sourceModelId: string | null;
  targetProviderLabel: string;
  targetModelId: string | null;
  targetKind: "api" | "acp";
  disclosureWarnings: string[];
  capabilityError?: string;
}

export interface ModelRetryExecuteRequest {
  sessionId: string;
  messageId: string;
  target: ModelRetryTarget;
  mode: ModelRetryMode;
  confirmedDisclosure?: boolean;
  rewindWorkspaceFiles?: boolean;
  access?: import("./TaskAccess.js").RetryAccess;
  expected?: import("./MatterAttachment.js").MatterTurnTarget;
  webSearch?: import("./WebSearchTypes.js").WebSearchTurnRequest;
}

export interface ModelRetryExecuteResult {
  ok: boolean;
  error?: string;
  mode?: ModelRetryMode;
  session?: SessionRecord;
  anchorUserMessageId?: string;
  originalSessionId?: string;
  originalUserMessageId?: string;
  backupSessionCreated?: boolean;
  deduplicated?: boolean;
  rewindResult?: {
    restored: string[];
    trashed: string[];
    skipped: Array<{ filePath: string; reason: string }>;
  };
}
