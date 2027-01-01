import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import { personalSkillToolInput, personalSkillUpdateHint } from "@veloom/shared/PersonalSkillSchemas.js";
import type { PermissionPolicy, SpeechLanguage, SpeechTranscribeFileResult } from "@veloom/shared/Types.js";
import { z } from "zod";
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
  executeOfficeConnectorTool,
  isOfficeConnectorTool,
  OFFICE_CONNECTOR_TOOL_DEFINITIONS,
  type OfficeConnectorToolRuntime,
} from "./OfficeConnectorTools.js";
import {
  executePortablePythonTool,
  PORTABLE_PYTHON_TOOL_DEFINITION,
  PORTABLE_PYTHON_TOOL_NAME,
} from "./PortableRuntimeTools.js";
import { OPEN_WORKBENCH_VIEW_TOOL_DEFINITION, OPEN_WORKBENCH_VIEW_TOOL_NAME } from "./WorkbenchFocusTool.js";

export const SAVE_PERSONAL_SKILL_TOOL_NAME = "veloom_save_personal_skill";

export const SAVE_PERSONAL_SKILL_TOOL_DEF: ApiToolDefinition = {
  name: SAVE_PERSONAL_SKILL_TOOL_NAME,
  timeoutMs: 0,
  kind: "edit",
  description: [
    "The replication method is built in. For /replicate create one work item (kind=replication) with core logic in referenceMarkdown and adjustable baselines in parametersMarkdown. For /replay update only the requested part. For /replicate, rehearse in a clean session before review. Use rehearse={} for correctly labelled materials or rehearse.sources for identified sources.",
    "Remove credentials and absolute home paths. Record evidence, parameters, business definitions and relationships as data. For user-requested ordinary personal skills use stepsMarkdown and also remove private names, prices, emails and one-off approvals.",
    "For create provide name and description. Limits in UTF-8: 64 KiB for the main document and 48 KiB per shard. The 24 shards include parametersMarkdown, leaving 23 additional shards for a new reference.",
    personalSkillUpdateHint,
    "Use stageOnly=true for intermediate batches. Omit it on the final call for one editable review of the whole draft.",
  ].join(" "),
  inputSchema: z.toJSONSchema(personalSkillToolInput, { target: "draft-7" }),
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
    opts?: { language?: SpeechLanguage; signal?: AbortSignal; offlineOnly?: boolean }
  ) => Promise<SpeechTranscribeFileResult>;
  officeConnectorRt?: OfficeConnectorToolRuntime;
  openWorkbenchView?: (args: Record<string, unknown>) => Promise<ApiToolExecResult>;
  savePersonalSkill?: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<ApiToolExecResult>;
}

export interface BaseCapabilityExecContext {
  projectRoot: string;
  dataDir?: string | null;
  isCuaKillSwitchTripped?: () => boolean;
  localOnly?: boolean;
  offlineSpeech?: boolean;
  authorizedLocalPaths?: ReadonlySet<string>;
  sessionAttachmentPaths?: ReadonlySet<string>;
  readOnlyMountDirs?: readonly string[];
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
  localOnly = false,
  coldStart = false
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
    // First enablement uses the installer's own deadlines. Python still enforces its script timeout.
    defs.push(coldStart ? { ...python, timeoutMs: 0 } : python);
  }
  if (bindings?.browserBridge && bindings.sessionId) {
    defs.push(...BROWSER_BRIDGE_TOOL_DEFINITIONS);
  }
  if (bindings?.savePersonalSkill) {
    defs.push(SAVE_PERSONAL_SKILL_TOOL_DEF);
  }
  if (bindings?.officeConnectorRt && !localOnly) {
    defs.push(...OFFICE_CONNECTOR_TOOL_DEFINITIONS);
  }
  if (bindings?.openWorkbenchView) {
    defs.push(OPEN_WORKBENCH_VIEW_TOOL_DEFINITION);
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
      dataDir: ctx.dataDir,
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      readOnlyMountDirs: ctx.readOnlyMountDirs,
      permissionPolicy: ctx.permissionPolicy,
      signal: ctx.signal,
      offlineOnly: ctx.offlineSpeech,
      transcribeAudioFile: ctx.bindings?.transcribeAudioFile,
    });
  }
  if (name === PORTABLE_PYTHON_TOOL_NAME) {
    return executePortablePythonTool(args, {
      projectRoot: ctx.projectRoot,
      dataDir: ctx.dataDir,
      isCuaKillSwitchTripped: ctx.isCuaKillSwitchTripped,
      sessionId: ctx.bindings?.sessionId,
      jobRegistry: ctx.bindings?.jobRegistry,
      runtimeService: ctx.bindings?.portableRuntime,
      localOnly: ctx.localOnly,
      runId: ctx.bindings?.pythonRunId,
      replication: Boolean(ctx.bindings?.replication),
      rehearsal: ctx.bindings?.replication === "replicate",
      authorizedLocalPaths: ctx.bindings?.pythonInputPaths ?? ctx.authorizedLocalPaths,
      sessionAttachmentPaths: ctx.sessionAttachmentPaths,
      readOnlyMountDirs: ctx.readOnlyMountDirs,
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
  if (isOfficeConnectorTool(name) && ctx.bindings?.officeConnectorRt && !ctx.localOnly) {
    return executeOfficeConnectorTool(
      ctx.bindings.officeConnectorRt,
      name,
      args,
      ctx.signal ?? AbortSignal.timeout(30_000)
    );
  }
  if (name === OPEN_WORKBENCH_VIEW_TOOL_NAME && ctx.bindings?.openWorkbenchView) {
    return ctx.bindings.openWorkbenchView(args);
  }
  return null;
}
