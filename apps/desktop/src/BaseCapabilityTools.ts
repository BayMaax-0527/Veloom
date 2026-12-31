import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import type { PermissionPolicy, SpeechLanguage, SpeechTranscribeFileResult } from "@veloom/shared/Types.js";
import {
  AUDIO_TRANSCRIBE_TOOL_DEFINITION,
  AUDIO_TRANSCRIBE_TOOL_NAME,
  executeAudioTranscribeTool,
} from "./AudioTranscribeTool.js";
import type { BrowserBridge } from "./BrowserBridge.js";
import {
  BROWSER_BRIDGE_TOOL_DEFINITIONS,
  executeBrowserBridgeTool,
  isBrowserBridgeTool,
} from "./BrowserBridgeTools.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import type { JobRegistry } from "./JobRegistry.js";
import type { PortableRuntimeService } from "./PortableRuntimeService.js";
import {
  executePortablePythonTool,
  PORTABLE_PYTHON_TOOL_DEFINITION,
  PORTABLE_PYTHON_TOOL_NAME,
} from "./PortableRuntimeTools.js";

export const SAVE_PERSONAL_SKILL_TOOL_NAME = "veloom_save_personal_skill";

export const SAVE_PERSONAL_SKILL_TOOL_DEF: ApiToolDefinition = {
  name: SAVE_PERSONAL_SKILL_TOOL_NAME,
  kind: "edit",
  description:
    "Save a user-requested reusable workflow as a Veloom-managed personal skill (SKILL.md). Only call on explicit request, including /replicate after independent verification. Strip credentials and absolute home paths; retain reusable business rules and dimensions for replication. For ordinary skills also remove private names, prices, emails, and one-off approvals. Host review is required.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Short skill name (2-64 chars, e.g. 'vendor-quote-comparison' or '供应商比价流程')",
      },
      description: {
        type: "string",
        description: "One-line summary of when to use this skill (max 220 chars)",
      },
      targetFormat: {
        type: "string",
        enum: ["xlsx", "xlsm", "docx", "pptx"],
        description: "Main output format for replication skills.",
      },
      mode: {
        type: "string",
        enum: ["create", "update"],
        description:
          "Use update only when applying a user-requested lasting change to the selected replay skill.",
      },
      stepsMarkdown: {
        type: "string",
        description:
          "Declarative Markdown instructions (applicable conditions, replaceable inputs, reusable steps, expected output, and actions that always require user confirmation)",
      },
    },
    required: ["name", "description", "stepsMarkdown"],
  },
};

/**
 * Shared dispatch bridge for Veloom's thin foundational capability tools
 * (Audio transcription, Portable Python runtime, Right-pane Browser CDP bridge)
 * so WorkspaceTools.ts remains compact and modular under the 950-line rule.
 */
export interface BaseCapabilityBindings {
  sessionId?: string;
  jobRegistry?: JobRegistry;
  portableRuntime?: PortableRuntimeService;
  pythonRunId?: string;
  pythonInputPaths?: ReadonlySet<string>;
  replication?: "replicate" | "replay";
  browserBridge?: BrowserBridge;
  transcribeAudioFile?: (
    filePath: string,
    opts?: { language?: SpeechLanguage }
  ) => Promise<SpeechTranscribeFileResult>;
  savePersonalSkill?: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<ApiToolExecResult>;
}

export interface BaseCapabilityExecContext {
  projectRoot: string;
  localOnly?: boolean;
  authorizedLocalPaths?: ReadonlySet<string>;
  permissionPolicy?: PermissionPolicy;
  signal?: AbortSignal;
  permit: (permission: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
  onWrite: (path: string) => void;
  bindings?: BaseCapabilityBindings;
}

export function isBaseCapabilityPythonTool(name: string): boolean {
  return name === PORTABLE_PYTHON_TOOL_NAME;
}

export function isBaseCapabilityBrowserTool(name: string): boolean {
  return isBrowserBridgeTool(name);
}

export function getBaseCapabilityToolDefinitions(
  bindings?: BaseCapabilityBindings,
  localOnly = false
): ApiToolDefinition[] {
  const defs: ApiToolDefinition[] = [];
  if (bindings?.transcribeAudioFile) {
    defs.push(AUDIO_TRANSCRIBE_TOOL_DEFINITION);
  }
  if (bindings?.portableRuntime) {
    const python = localOnly
      ? structuredClone(PORTABLE_PYTHON_TOOL_DEFINITION)
      : PORTABLE_PYTHON_TOOL_DEFINITION;
    if (localOnly) {
      python.description =
        "Run offline analysis with installed Python packages. Use VELOOM_SCRATCH_DIR for intermediate files and veloom_job_output for this task's background results.";
      const properties = python.inputSchema.properties as Record<string, unknown>;
      delete properties.packages;
      properties.action = { type: "string", enum: ["run"] };
    }
    defs.push(python);
  }
  if (bindings?.browserBridge && bindings.sessionId) {
    defs.push(...BROWSER_BRIDGE_TOOL_DEFINITIONS);
  }
  if (bindings?.savePersonalSkill) {
    defs.push(SAVE_PERSONAL_SKILL_TOOL_DEF);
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
  if (name === PORTABLE_PYTHON_TOOL_NAME) {
    return executePortablePythonTool(args, {
      projectRoot: ctx.projectRoot,
      sessionId: ctx.bindings?.sessionId,
      jobRegistry: ctx.bindings?.jobRegistry,
      runtimeService: ctx.bindings?.portableRuntime,
      localOnly: ctx.localOnly,
      runId: ctx.bindings?.pythonRunId,
      replication: Boolean(ctx.bindings?.replication),
      rehearsal: ctx.bindings?.replication === "replicate",
      authorizedLocalPaths: ctx.bindings?.pythonInputPaths ?? ctx.authorizedLocalPaths,
      permissionPolicy: ctx.permissionPolicy,
      signal: ctx.signal,
      permit: ctx.permit,
      denied: ctx.denied,
      onWrite: ctx.onWrite,
    });
  }
  if (isBrowserBridgeTool(name) && ctx.bindings?.browserBridge && ctx.bindings.sessionId) {
    return executeBrowserBridgeTool(name, args, {
      sessionId: ctx.bindings.sessionId,
      projectRoot: ctx.projectRoot,
      bridge: ctx.bindings.browserBridge,
      signal: ctx.signal,
      permit: ctx.permit,
      denied: ctx.denied,
    });
  }
  if (name === SAVE_PERSONAL_SKILL_TOOL_NAME && ctx.bindings?.savePersonalSkill) {
    return ctx.bindings.savePersonalSkill(args, ctx.signal);
  }
  return null;
}
