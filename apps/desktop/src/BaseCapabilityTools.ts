import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import type { PermissionPolicy, SpeechLanguage, SpeechTranscribeFileResult } from "@veloom/shared/Types.js";
import {
  AUDIO_TRANSCRIBE_TOOL_DEFINITION,
  AUDIO_TRANSCRIBE_TOOL_NAME,
  executeAudioTranscribeTool,
} from "./AudioTranscribeTool.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";

/**
 * Shared dispatch bridge for Veloom's thin foundational capability tools
 * (Audio transcription, Portable Python runtime, Right-pane Browser CDP bridge)
 * so WorkspaceTools.ts remains compact and modular under the 950-line rule.
 */
export interface BaseCapabilityBindings {
  transcribeAudioFile?: (
    filePath: string,
    opts?: { language?: SpeechLanguage }
  ) => Promise<SpeechTranscribeFileResult>;
}

export interface BaseCapabilityExecContext {
  projectRoot: string;
  authorizedLocalPaths?: ReadonlySet<string>;
  permissionPolicy?: PermissionPolicy;
  signal?: AbortSignal;
  permit: (permission: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
  onWrite: (path: string) => void;
  bindings?: BaseCapabilityBindings;
}

export function getBaseCapabilityToolDefinitions(bindings?: BaseCapabilityBindings): ApiToolDefinition[] {
  const defs: ApiToolDefinition[] = [];
  if (bindings?.transcribeAudioFile) {
    defs.push(AUDIO_TRANSCRIBE_TOOL_DEFINITION);
  }
  return defs;
}

export async function executeBaseCapabilityTool(
  name: string,
  args: Record<string, unknown>,
  ctx: BaseCapabilityExecContext
): Promise<ApiToolExecResult | null> {
  if (name === AUDIO_TRANSCRIBE_TOOL_NAME) {
    return executeAudioTranscribeTool(args, {
      projectRoot: ctx.projectRoot,
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      permissionPolicy: ctx.permissionPolicy,
      transcribeAudioFile: ctx.bindings?.transcribeAudioFile,
    });
  }
  return null;
}
