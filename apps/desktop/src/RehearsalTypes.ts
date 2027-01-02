import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import type { ReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import type { PermissionPolicy, PersonalSkillReviewDraft } from "@veloom/shared/Types.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import type { MainRuntime } from "./MainRuntime.js";
import type { ReplicationFile } from "./ReplicationFiles.js";
import type { TurnModel } from "./SharedTurn.js";

export interface RehearsalTurn {
  rt: MainRuntime;
  model: TurnModel;
  sessionId: string;
  dir: string;
  prompt: string;
  tools: ApiToolDefinition[];
  execute: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<ApiToolExecResult>;
  signal: AbortSignal;
  shield?: ReversiblePiiShield | null;
  localOnly?: boolean;
}

export interface RehearsalInput {
  rt: MainRuntime;
  model: TurnModel;
  sessionId: string;
  runId: string;
  projectRoot: string;
  sources: string[];
  selections?: readonly ReplicationFile[];
  references: string[];
  draft: PersonalSkillReviewDraft;
  policy?: PermissionPolicy;
  localOnly?: boolean;
  permit: (permission: ToolPermission) => Promise<boolean>;
  generate: (task: RehearsalTurn) => Promise<string>;
  signal: AbortSignal;
}
export interface RehearsalResult {
  outputText: string;
  files: string[];
  /** An openable output of the requested kind. Additional evidence stays available in files. */
  primaryFile?: string;
}
