import { type ApiToolDefinition, type ApiToolExecResult, pauseActiveToolTimeout } from "@veloom/acp-gateway";
import { readActiveCanvas } from "@veloom/shared/CanvasState.js";
import type { DocumentScope } from "@veloom/shared/DocumentReader.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import {
  LOOM_SEARCH_TOOL_NAME,
  type LoomToolCall,
  loomSearchInputSchema,
  loomSearchToolDescriptor,
  loomTools,
  serializeLoomSearchInputToCanonicalQuery,
} from "@veloom/shared/LoomTools";
import { safeSliceUtf16 } from "@veloom/shared/OfficeXmlHelpers.js";
import { SKILL_SHARD_NAME } from "@veloom/shared/PersonalSkillShards.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import type {
  McpServerConfig,
  PermissionPolicy,
  PluginManifest,
  RuntimeEnvConfig,
  ScheduledTaskRecord,
  SkillInfo,
} from "@veloom/shared/Types.js";
import type { WebSearchServiceDescriptor } from "@veloom/shared/WebSearchTypes.js";
import { ASK_USER_TOOL_NAME, WORKFLOW_CORE_TOOL_DEFINITIONS } from "./AgentWorkflowSchemas.js";
import {
  executeAgentWorkflowTool,
  getWorkflowToolDefinitions,
  isAgentWorkflowTool,
  isPlanModeBlockedMutation,
  PRESENT_FILES_TOOL_NAME,
  type WorkspaceWorkflowBinding,
} from "./AgentWorkflowTools.js";
import {
  type BaseCapabilityBindings,
  executeBaseCapabilityTool,
  getBaseCapabilityToolDefinitions,
  isBaseCapabilityBrowserTool,
  isBaseCapabilityPythonTool,
} from "./BaseCapabilityTools.js";
import {
  type BuiltinToolHints,
  type BuiltinToolSuiteId,
  createBuiltinToolCatalog,
  LOAD_BUILTIN_TOOLS_NAME,
} from "./BuiltinToolCatalog.js";
import {
  executeCollabTool,
  getCollabToolDefinitions,
  isCollabTool,
  type WorkspaceCollabBindings,
} from "./CollabToolsRegistry.js";
import { SESSION_SEND_MESSAGE_TOOL_NAME } from "./CrossSessionTools.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { CREATE_GOAL_TOOL_NAME, isGoalTool } from "./GoalTools.js";
import {
  executeJobTool,
  isJobTool,
  JOB_OUTPUT_TOOL_NAME,
  JOB_TOOL_DEFINITIONS,
  type WorkspaceJobBinding,
} from "./JobTools.js";
import { LOAD_MCP_TOOLS_NAME } from "./McpToolLoader.js";
import { isOfficeConnectorTool } from "./OfficeConnectorTools.js";
import {
  executeOfficeDocumentTool,
  isOfficeDocumentTool,
  OFFICE_DOCUMENT_TOOL_DEFINITIONS,
} from "./OfficeDocumentTools.js";
import {
  executePdfDocumentTool,
  isPdfDocumentTool,
  PDF_DOCUMENT_TOOL_DEFINITIONS,
} from "./PdfDocumentTools.js";
import { readExternalReference } from "./ScheduledContext.js";
import { readSkillInstructions, type SkillShardStore } from "./SkillContext.js";
import type { ReviewResult, ToolReview } from "./TaskAutoReview.js";
import { allowsScheduledTool } from "./TaskPermissions.js";
import { isSearchEngineSerpUrl } from "./WebSearchPolicy.js";
import {
  buildCollabApprovalPermission,
  extractUnambiguousSearchMcpQuery,
  isCollabToolAllowedByAccess,
} from "./WorkspaceCollabGuard.js";
import {
  executeGlobProjectFilesTool,
  executeReadProjectFileTool,
  GLOB_PROJECT_FILES_TOOL,
} from "./WorkspaceFileSearch.js";
import { executeGitInspectTool, VELOOM_GIT_INSPECT_TOOL } from "./WorkspaceGitTools.js";
import { BASE_WORKSPACE_TOOLS } from "./WorkspaceToolSchemas.js";
import {
  executeWorkspaceOfficeGenerate,
  executeWorkspaceRunCommand,
  walkProjectFiles,
} from "./WorkspaceToolsCommand.js";
import {
  executeExtraWorkspaceTool,
  resolveEffectiveProxyActive,
  resolveWebSearchProbeUrl,
} from "./WorkspaceToolsExtra.js";
import {
  activateWorkspaceFallbackSearch,
  connectWorkspaceMcpServers,
  executeWorkspaceMcpTool,
  type WorkspaceWebSearchBinding,
} from "./WorkspaceToolsMcp.js";
import { executeProposeCanvasEditTool, executeWriteProjectFileTool } from "./WorkspaceToolsWriteOps.js";
import {
  checkSearchOffBypass,
  executeWorkspaceWebSearchTool,
  WEB_SEARCH_TOOL_DEFINITION,
  WEB_SEARCH_TOOL_NAME,
} from "./WorkspaceWebSearch.js";

export type { WorkspaceWebSearchBinding };
export { extractUnambiguousSearchMcpQuery, walkProjectFiles };

interface WorkspaceToolsInput {
  access?: TaskAccess;
  current?: () => boolean;
  sessionKey?: string;
  loom?: LoomToolCall;
  mcpFetch?: typeof fetch;
  mcpSignal?: AbortSignal;
  projectRoot: string;
  projectName: string;
  documentScopes?: ReadonlyMap<string, DocumentScope>;
  authorizedLocalPaths?: ReadonlySet<string>;
  readOnlyMountDirs?: readonly string[];
  dataDir?: string | null;
  canvasFile?: string;
  draftsDir: string;
  defaultOfficeDraftMode?: "propose" | "apply";
  listMcpServers: () => Promise<McpServerConfig[] | { servers: McpServerConfig[]; managedComputerUse: true }>;
  cliPlugins?: PluginManifest[];
  permissionPolicy?: PermissionPolicy;
  runtimeEnv?: RuntimeEnvConfig;
  isCuaKillSwitchTripped?: () => boolean;
  review?: ToolReview;
  authorize?: (permission: ToolPermission, signal?: AbortSignal, reviewed?: ReviewResult) => Promise<boolean>;
  confirmExternal?: (permission: ToolPermission, signal?: AbortSignal) => Promise<boolean>;
  proxyEnabled?: boolean;
  resolveProxyActive?: (targetUrl: string) => Promise<boolean>;
  webSearch?: WorkspaceWebSearchBinding;
  workflow?: WorkspaceWorkflowBinding;
  scheduledWorkflow?: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<ApiToolExecResult>;
  jobs?: WorkspaceJobBinding;
  collab?: WorkspaceCollabBindings;
  capabilities?: BaseCapabilityBindings;
  mcpLoadedTools?: Map<string, Map<string, Set<string>>>;
  mcpOnDemandThreshold?: number;
  deferBuiltinToolSuites?: boolean;
  builtinToolHints?: BuiltinToolHints;
  skills?: SkillInfo[];
  skillStore?: SkillShardStore;
  selectedSkillId?: string;
  task?: ScheduledTaskRecord;
  signal?: AbortSignal;
  onMcpConnectDuration?: (ms: number) => void;
  onDraft: () => Promise<void>;
  onBeforeWrite?: (path: string) => Promise<void>;
  onWrite: (path: string) => void;
}

export async function buildApiWorkspaceToolset(input: WorkspaceToolsInput) {
  const { projectRoot, projectName, canvasFile, task, signal, access } = input;
  await resolveProjectPath(projectRoot, projectRoot);
  const workspace = {
    root: projectRoot,
    writable: !task || task.permissions.projectWrites,
    dataDir: input.dataDir,
    protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
    onWrite: input.onWrite,
  };
  let activeWebSearchPlan = input.webSearch?.plan;
  const {
    mcpBridge,
    mcpTools,
    mcpLoader,
    mcpSessionId,
    mcpCatalogPrompt,
    mcpWarnings,
    managedComputerUse,
    allConfiguredMcpServers,
    connectorSignal,
    closeConnectors,
    noNetwork,
    skipMcp,
  } = await connectWorkspaceMcpServers({
    sessionKey: input.sessionKey,
    mcpFetch: input.mcpFetch,
    mcpSignal: input.mcpSignal,
    signal,
    task,
    dataDir: input.dataDir,
    access,
    webSearch: input.webSearch,
    listMcpServers: input.listMcpServers,
    workspace,
    mcpLoadedTools: input.mcpLoadedTools,
    mcpOnDemandThreshold: input.mcpOnDemandThreshold,
    onMcpConnectDuration: input.onMcpConnectDuration,
  });

  const localRunId = () =>
    !task &&
    input.webSearch?.localOnly &&
    !access?.readOnly &&
    !access?.noCommands &&
    !access?.noNetwork &&
    input.capabilities?.replication
      ? input.capabilities.pythonRunId
      : undefined;
  const scheduledReplay = Boolean(task?.selectedSkillId && input.scheduledWorkflow);
  const localPython = Boolean(localRunId() || (scheduledReplay && !task?.permissions.commands));
  const allowsCollab = (name: string) => {
    if (input.capabilities?.replication && isGoalTool(name)) {
      const goal = input.collab?.goal;
      return (
        name !== CREATE_GOAL_TOOL_NAME &&
        Boolean(goal && goal.driver.getGoal(goal.sessionId)?.id === input.capabilities.pythonRunId)
      );
    }
    return isCollabToolAllowedByAccess(name, access, noNetwork);
  };
  const coldStart = Boolean(
    !task &&
      !localPython &&
      input.capabilities?.replication &&
      input.capabilities.portableRuntime &&
      !(await input.capabilities.portableRuntime.isReady())
  );
  const tools: ApiToolDefinition[] = [
    ...BASE_WORKSPACE_TOOLS,
    ...OFFICE_DOCUMENT_TOOL_DEFINITIONS,
    ...PDF_DOCUMENT_TOOL_DEFINITIONS,
    ...getBaseCapabilityToolDefinitions(input.capabilities, localPython, coldStart),
  ];
  if (!task && input.workflow) {
    tools.push(...getWorkflowToolDefinitions(input.workflow));
  }
  if (scheduledReplay) {
    for (const tool of WORKFLOW_CORE_TOOL_DEFINITIONS) {
      if (tool.name === ASK_USER_TOOL_NAME)
        tools.push({
          ...tool,
          description:
            "Record all missing inputs and business questions together on this scheduled result. No live reply. Finish with a short receipt.",
        });
      if (tool.name === PRESENT_FILES_TOOL_NAME) tools.push(tool);
    }
  }
  if ((!task || scheduledReplay) && input.jobs) {
    tools.push(...JOB_TOOL_DEFINITIONS);
  }
  if (!task && input.collab) {
    tools.push(...getCollabToolDefinitions(input.collab));
  }
  if (!task) {
    tools.push(GLOB_PROJECT_FILES_TOOL, VELOOM_GIT_INSPECT_TOOL);
  }

  if (!task && mcpLoader.shouldDefer()) {
    tools.push(mcpLoader.getLoaderToolDefinition());
    tools.push(...mcpLoader.getActiveTools(mcpSessionId));
  } else {
    tools.push(...mcpTools);
  }
  if (input.skills?.length)
    tools.push({
      name: "veloom_read_skill",
      kind: "read",
      description:
        "Read an enabled skill or the selected parameter reference table by name. Omit shard for the main document and index. Supply one shard ID to read just that section.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          ...(input.skillStore
            ? {
                shard: {
                  type: "string",
                  pattern: SKILL_SHARD_NAME.source,
                  description: "Shard ID from the index without .md",
                },
              }
            : {}),
        },
        required: ["name"],
      },
    });
  if (task?.externalPaths.length) {
    tools.push({
      name: "read_external_reference",
      kind: "read",
      description:
        "Read a selected external reference by its absolute file path, within this task's authorized selection.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    });
  }

  if (input.loom)
    for (const loomTool of loomTools) {
      if (task && loomTool.name === "veloom_loom_watch") continue;
      if (loomTool.name === LOOM_SEARCH_TOOL_NAME) {
        tools.push({
          name: loomSearchToolDescriptor.name,
          description: loomSearchToolDescriptor.description,
          kind: "search",
          concurrencySafe: true,
          inputSchema: loomSearchToolDescriptor.inputSchema,
        });
        continue;
      }
      tools.push({
        ...loomTool,
        kind: "search",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string", maxLength: 500 } },
          required: loomTool.name === "veloom_loom_work" ? [] : ["query"],
          additionalProperties: false,
        },
      });
    }
  if (
    activeWebSearchPlan?.allowed &&
    activeWebSearchPlan.allowHostWebSearch &&
    activeWebSearchPlan.hostProvider
  ) {
    tools.push(WEB_SEARCH_TOOL_DEFINITION);
  }
  const exposedTools = task
    ? tools.filter((tool) => allowsScheduledTool(task, tool.name, mcpBridge.hasTool(tool.name)))
    : tools.filter((tool) => {
        if (
          !input.draftsDir &&
          (tool.name === "veloom_propose_edit" || tool.name === "veloom_propose_mindmap_edit")
        )
          return false;
        if (canvasFile === "" && tool.name === "veloom_get_canvas_selection") return false;
        if (isCollabTool(tool.name) && !allowsCollab(tool.name)) {
          return false;
        }
        if (input.capabilities?.replication && isGoalTool(tool.name)) return allowsCollab(tool.name);
        if (localRunId() && isJobTool(tool.name)) return tool.name === JOB_OUTPUT_TOOL_NAME;
        if (
          access?.readOnly &&
          (mcpBridge.hasTool(tool.name) ||
            tool.name === "veloom_loom_watch" ||
            !["read", "search"].includes(tool.kind ?? ""))
        )
          return false;
        if (
          (noNetwork || access?.noCommands || access?.noExtensions || access?.noDesktop) &&
          (tool.name === "veloom_run_command" ||
            tool.name === "veloom_job_kill" ||
            (isBaseCapabilityPythonTool(tool.name) &&
              !localRunId() &&
              (noNetwork || access?.noCommands || !input.capabilities?.replication)))
        )
          return false;
        if ((noNetwork || access?.readOnly || access?.noCommands) && isBaseCapabilityBrowserTool(tool.name))
          return false;
        if (
          noNetwork &&
          (tool.name === "web_fetch" ||
            tool.name === WEB_SEARCH_TOOL_NAME ||
            isOfficeConnectorTool(tool.name))
        )
          return false;
        return true;
      });
  const allowedTools = new Map(exposedTools.map((tool) => [tool.name, tool]));
  const builtinCatalog =
    !task && input.deferBuiltinToolSuites
      ? createBuiltinToolCatalog(exposedTools, input.builtinToolHints)
      : null;
  const resolveDeferredTool = (toolName: string): boolean => {
    if (builtinCatalog?.activateForTool(toolName)) return true;
    return false;
  };
  const resolveProjectTarget = (path: string, allowMissing = false) =>
    resolveProjectPath(projectRoot, path, allowMissing);
  const denied = () => ({ outputText: "操作未获用户授权", isError: true });
  const clipped = (text: string) =>
    text.length > 24_000 ? `${safeSliceUtf16(text, 0, 24_000)}\n…（已截断）` : text;

  const executeTool = async (
    name: string,
    payload: Record<string, unknown>,
    toolSignal?: AbortSignal
  ): Promise<ApiToolExecResult> => {
    const activeSignal = toolSignal ?? signal;
    if (name === LOAD_BUILTIN_TOOLS_NAME && builtinCatalog && (!input.current || input.current())) {
      const requested = Array.isArray(payload.suites) ? payload.suites : [];
      const activated = requested.flatMap((s) =>
        builtinCatalog.activateSuite(String(s) as BuiltinToolSuiteId)
      );
      return { outputText: JSON.stringify({ ok: true, activatedCount: activated.length, tools: activated }) };
    }
    const tool = allowedTools.get(name);
    if (!tool || (input.current && !input.current())) return denied();
    try {
      activeSignal?.throwIfAborted();
      const args = structuredClone(payload);
      if (activeWebSearchPlan && !activeWebSearchPlan.allowed) {
        const bypassErr = checkSearchOffBypass(name, args, isSearchEngineSerpUrl);
        if (bypassErr) return { outputText: bypassErr, isError: true };
      }
      if (
        input.workflow?.manager.getPlanMode(input.workflow.sessionId) &&
        (mcpBridge.hasTool(name) || isPlanModeBlockedMutation(name, tool))
      ) {
        return {
          isError: true,
          outputText:
            "Plan mode is active (read-only research). Draft your plan and call veloom_exit_plan_mode for user approval before modifying files or running commands.",
        };
      }
      if (scheduledReplay && input.scheduledWorkflow && isAgentWorkflowTool(name))
        return await input.scheduledWorkflow(name, args, activeSignal);
      if (input.workflow && isAgentWorkflowTool(name)) {
        if (
          name === PRESENT_FILES_TOOL_NAME &&
          input.documentScopes &&
          [...input.documentScopes.values()].some((s) => s.allowedNodeIds)
        ) {
          return { outputText: "本轮仅授权导图选区，无法用其他工具绕过选区读取原件", isError: true };
        }
        return await executeAgentWorkflowTool(name, args, input.workflow, {
          projectRoot,
          permissionPolicy: input.permissionPolicy,
          dataDir: input.dataDir,
          signal: activeSignal,
        });
      }
      if (
        input.documentScopes &&
        [...input.documentScopes.values()].some((s) => s.allowedNodeIds) &&
        (mcpBridge.hasTool(name) ||
          name === LOAD_MCP_TOOLS_NAME ||
          ![
            "veloom_read_document",
            "veloom_read_skill",
            "list_project_files",
            "read_project_file",
            "web_fetch",
            "veloom_generate_docx",
            "veloom_generate_pptx",
            "veloom_generate_xlsx",
            "veloom_generate_mindmap",
          ].includes(name))
      )
        return { outputText: "本轮仅授权导图选区，无法用其他工具绕过选区读取原件", isError: true };
      if (name === LOAD_MCP_TOOLS_NAME && !task) {
        return mcpLoader.executeLoadTool(mcpSessionId, args, (loadedDefs) => {
          for (const def of loadedDefs) {
            if (!allowedTools.has(def.name)) {
              exposedTools.push(def);
              allowedTools.set(def.name, def);
            }
          }
        });
      }
      let reviewed: ReviewResult = false;
      if (!task && access?.preset === "assist") {
        if (!input.review)
          return { isError: true, outputText: "AUTO_REVIEW_FAILED · " + t("rt.perm.reviewFailed") };
        reviewed = await input.review(tool, args);
        if (!reviewed || input.current?.() === false) return denied();
        activeSignal?.throwIfAborted();
      }
      const permit = (request: ToolPermission, active = activeSignal) =>
        input.authorize
          ? pauseActiveToolTimeout(() => input.authorize!(request, active, reviewed))
          : Promise.resolve(Boolean(task));
      if (input.jobs && isJobTool(name)) {
        if (
          localRunId() &&
          !input.jobs.registry.getJob(String(args.jobId ?? "").trim(), input.jobs.sessionId, localRunId())
        )
          return denied();
        return await executeJobTool(name, args, input.jobs, activeSignal);
      }
      if (input.collab && isCollabTool(name)) {
        if (!allowsCollab(name)) return denied();
        const collabPerm = buildCollabApprovalPermission(name, args, projectRoot);
        if (collabPerm && (input.authorize || input.access)) {
          if (!(await permit(collabPerm))) return denied();
          activeSignal?.throwIfAborted();
        }
        const collabRes = await executeCollabTool(name, args, input.collab, activeSignal);
        if (collabRes) return collabRes;
      }
      if (loomTools.some((loomTool) => loomTool.name === name)) {
        if (!input.loom || mcpBridge.hasTool(name) || (task && name === "veloom_loom_watch")) return denied();
        let query = typeof args.query === "string" ? args.query : "";
        if (
          name === LOOM_SEARCH_TOOL_NAME &&
          Object.keys(args).some((k) => k !== "query" && args[k] !== undefined)
        ) {
          const parsed = loomSearchInputSchema.safeParse(args);
          if (!parsed.success) {
            return {
              isError: true,
              outputText: `查询参数无效：${parsed.error.issues.map((i) => i.message).join("；")}`,
            };
          }
          query = serializeLoomSearchInputToCanonicalQuery(parsed.data);
          if (query.length > 500) {
            return {
              isError: true,
              outputText: "查询条件序列化后超出 500 字符上限，请精简检索条件",
            };
          }
        }
        if (
          !task &&
          name !== "veloom_loom_watch" &&
          !(await permit({
            title: t("rt.perm.queryLoom"),
            summary: query || projectName,
            kind: "read",
            permKey: JSON.stringify([name, projectRoot, query]),
            isReadOnly: true,
          }))
        )
          return denied();
        return { outputText: await input.loom(name, query) };
      }
      if (name === WEB_SEARCH_TOOL_NAME) {
        if (
          !input.webSearch ||
          !activeWebSearchPlan?.allowed ||
          !activeWebSearchPlan.allowHostWebSearch ||
          !activeWebSearchPlan.hostProvider
        ) {
          return denied();
        }
        const searchProbeUrl = resolveWebSearchProbeUrl(
          activeWebSearchPlan.hostProvider,
          input.webSearch.config
        );
        const proxyActive = await resolveEffectiveProxyActive({
          targetUrl: searchProbeUrl,
          proxyEnabled: input.proxyEnabled,
          resolveProxyActive: input.resolveProxyActive,
        });
        return await executeWorkspaceWebSearchTool({
          args,
          provider: activeWebSearchPlan.hostProvider,
          config: input.webSearch.config,
          requirePerCallApproval: !task && activeWebSearchPlan.approvalMode === "per_call",
          isGrantStillValid: input.webSearch.isGrantStillValid,
          permit,
          denied,
          proxyActive,
          fetchImpl: proxyActive ? input.mcpFetch : undefined,
          lookupImpl: input.webSearch.lookupImpl,
          signal: activeSignal,
          onGrounding: input.webSearch.onGrounding,
        });
      }
      if (mcpBridge.hasTool(name)) {
        return await executeWorkspaceMcpTool({
          mcpBridge,
          name,
          tool,
          args,
          activeWebSearchPlan,
          webSearch: input.webSearch,
          task,
          managedComputerUse,
          workspace,
          mcpSignal: input.mcpSignal,
          connectorSignal,
          activeSignal,
          current: input.current,
          confirmExternal: input.confirmExternal,
          permit,
          denied,
        });
      }
      const canvasRead = name === "veloom_get_canvas_selection";
      const canvas = canvasRead ? await readActiveCanvas(canvasFile) : null;
      if (!task && (tool.kind === "read" || tool.kind === "search") && !isBaseCapabilityBrowserTool(name)) {
        const connector = isOfficeConnectorTool(name);
        let source = projectRoot;
        if (canvas) source = await resolveProjectTarget(canvas.filePath);
        else if (connector) source = String(args.account ?? args.calendar ?? name);
        else if (name === "web_fetch") {
          source = typeof args.url === "string" && args.url.trim() ? args.url.trim() : "public web";
        } else if (name === "veloom_read_skill") {
          source =
            input.skills?.find((skill) => skill.name.toLowerCase() === String(args.name).toLowerCase())
              ?.path ?? projectRoot;
        }
        const approved = await permit({
          kind: tool.kind,
          title: connector
            ? t(name.startsWith("veloom_mail_") ? "rt.perm.readMail" : "rt.perm.readCalendar")
            : name === "web_fetch"
              ? t("rt.perm.readWeb")
              : t("rt.perm.readWorkspace", { name }),
          summary: t("rt.perm.sourcePrefix", { source, args: JSON.stringify(args, null, 2) }),
          permKey: JSON.stringify(["read", projectRoot, source, name, args]),
          // Outbound network requests (`web_fetch`) are NOT local project reads and must not bypass confirmation via `autoApproveProjectReads`.
          isReadOnly: !connector && name !== "web_fetch",
          page: name === "web_fetch" ? source : undefined,
          onceOnly: canvasRead || name === "web_fetch",
        });
        if (!approved) return denied();
        activeSignal?.throwIfAborted();
      }
      const toolBase = {
        projectRoot,
        dataDir: input.dataDir,
        authorizedLocalPaths: input.capabilities?.pythonInputPaths ?? input.authorizedLocalPaths,
        readOnlyMountDirs: input.readOnlyMountDirs,
        permissionPolicy: input.permissionPolicy,
        signal: activeSignal,
        permit,
        denied,
        onBeforeWrite: input.onBeforeWrite,
        onWrite: input.onWrite,
      };
      const cap = input.capabilities;
      if (isOfficeDocumentTool(name)) {
        const lease =
          name === "veloom_document_render" && cap?.replication && cap.sessionId && cap.pythonRunId
            ? await cap.portableRuntime?.scratch.acquire(cap.sessionId, cap.pythonRunId)
            : undefined;
        try {
          return await executeOfficeDocumentTool(name, args, {
            ...toolBase,
            replication: Boolean(cap?.replication),
            scratchDir: lease?.dir,
          });
        } finally {
          lease?.release();
        }
      }
      if (isPdfDocumentTool(name)) return await executePdfDocumentTool(name, args, toolBase);
      const capRes = await executeBaseCapabilityTool(name, args, {
        ...toolBase,
        dataDir: input.dataDir,
        isCuaKillSwitchTripped: input.isCuaKillSwitchTripped,
        localOnly: localPython,
        offlineSpeech: noNetwork,
        sessionAttachmentPaths: input.authorizedLocalPaths,
        bindings: input.capabilities,
      });
      if (capRes) return capRes;
      const extraRes = await executeExtraWorkspaceTool(name, args, {
        ...toolBase,
        documentScratchDir:
          name === "veloom_read_document" &&
          cap?.replication === "replicate" &&
          cap.sessionId &&
          cap.pythonRunId
            ? cap.portableRuntime?.scratch.path(cap.sessionId, cap.pythonRunId)
            : undefined,
        documentScopes: input.documentScopes,
        dataDir: input.dataDir,
        draftsDir: input.draftsDir,
        defaultOfficeDraftMode: input.defaultOfficeDraftMode ?? (task ? "apply" : "propose"),
        onDraftProposed: async () => {
          await input.onDraft();
        },
        proxyEnabled: input.proxyEnabled,
        resolveProxyActive: input.resolveProxyActive,
        verifyProxyDns: !task,
        fetchImpl: input.mcpFetch,
      });
      if (extraRes) return extraRes;

      if (name === "glob_project_files") {
        return await executeGlobProjectFilesTool(projectRoot, args, {
          protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
          dataDir: input.dataDir,
          signal: activeSignal,
        });
      }
      if (name === "veloom_git_inspect") {
        return await executeGitInspectTool(projectRoot, args, {
          protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
          dataDir: input.dataDir,
          signal: activeSignal,
        });
      }
      if (name === "veloom_read_skill") {
        return {
          outputText: await readSkillInstructions(input.skills ?? [], String(args.name ?? ""), {
            store: input.skillStore,
            selectedSkillId: input.selectedSkillId,
            shard: args.shard,
          }),
        };
      }
      if (name === "list_project_files") {
        const sub = await resolveProjectTarget(typeof args.subdir === "string" ? args.subdir : ".");
        const files = await walkProjectFiles(projectRoot, sub, 0, [], false, {
          dataDir: input.dataDir,
          protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
        });
        return {
          outputText: JSON.stringify(
            files.slice(0, 160).map((file) => ({ path: file.relativePath, size: file.size }))
          ),
        };
      }
      if (name === "read_project_file") {
        return await executeReadProjectFileTool(args, {
          projectRoot,
          authorizedLocalPaths: toolBase.authorizedLocalPaths,
          trustedExternalReadDirs: input.permissionPolicy?.trustedExternalReadDirs,
          readOnlyMountDirs: input.readOnlyMountDirs,
          protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
          dataDir: input.dataDir,
          documentScopes: input.documentScopes,
          signal: activeSignal,
        });
      }

      if (name === "read_external_reference" && task) {
        return {
          outputText: clipped(
            await readExternalReference(task.externalPaths, String(args.path ?? ""), {
              protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
              dataDir: input.dataDir,
            })
          ),
        };
      }

      if (name === "write_project_file") {
        return await executeWriteProjectFileTool({
          args,
          projectRoot,
          dataDir: input.dataDir,
          permissionPolicy: input.permissionPolicy,
          signal: activeSignal,
          resolveProjectTarget,
          permit,
          denied,
          onBeforeWrite: input.onBeforeWrite,
          onWrite: input.onWrite,
        });
      }

      if (
        name === "veloom_generate_docx" ||
        name === "veloom_generate_xlsx" ||
        name === "veloom_generate_pptx"
      ) {
        return executeWorkspaceOfficeGenerate({
          name,
          args,
          projectRoot,
          dataDir: input.dataDir,
          permissionPolicy: input.permissionPolicy,
          signal: activeSignal,
          resolveProjectTarget,
          permit,
          denied,
          onBeforeWrite: input.onBeforeWrite,
          onWrite: input.onWrite,
        });
      }

      if (name === "veloom_run_command") {
        return executeWorkspaceRunCommand({
          args,
          projectRoot,
          dataDir: input.dataDir,
          cliPlugins: input.cliPlugins,
          permissionPolicy: input.permissionPolicy,
          runtimeEnv: input.runtimeEnv,
          readOnlyMountDirs: input.readOnlyMountDirs,
          cuaKillSwitchTripped: input.isCuaKillSwitchTripped?.(),
          jobs: input.jobs,
          signal: activeSignal,
          connectorSignal,
          resolveProjectTarget,
          permit,
          denied,
        });
      }

      if (canvasRead) {
        return { outputText: JSON.stringify({ workspace: projectName, activeCanvas: canvas }) };
      }

      if (name === "veloom_propose_edit" || name === "veloom_propose_mindmap_edit") {
        return await executeProposeCanvasEditTool({
          name,
          args,
          projectRoot,
          dataDir: input.dataDir,
          canvasFile,
          draftsDir: input.draftsDir,
          permissionPolicy: input.permissionPolicy,
          access: input.access,
          current: input.current,
          denied,
          onDraft: input.onDraft,
        });
      }

      return { outputText: `未知工具：${name}`, isError: true };
    } catch (error) {
      if (activeSignal?.aborted) throw error;
      return {
        outputText: `工具执行失败：${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  };

  const getExposedTools = () => {
    const base = input.workflow?.manager.getPlanMode(input.workflow.sessionId)
      ? exposedTools.filter(
          (item) =>
            item.name !== SESSION_SEND_MESSAGE_TOOL_NAME &&
            item.name !== LOAD_MCP_TOOLS_NAME &&
            !mcpBridge.hasTool(item.name) &&
            (isAgentWorkflowTool(item.name) || !isPlanModeBlockedMutation(item.name, item))
        )
      : exposedTools;
    if (!builtinCatalog) return [...base];
    const visible = base.filter((item) => !builtinCatalog.isDeferred(item.name));
    const loaderDef = builtinCatalog.buildLoaderToolDefinition();
    return loaderDef ? [...visible, loaderDef] : visible;
  };

  const activateFallbackSearch = async (fallbackService: WebSearchServiceDescriptor) =>
    activateWorkspaceFallbackSearch({
      fallbackService,
      webSearch: input.webSearch,
      getActiveWebSearchPlan: () => activeWebSearchPlan,
      setActiveWebSearchPlan: (next) => {
        activeWebSearchPlan = next;
      },
      noNetwork,
      skipMcp,
      allConfiguredMcpServers,
      mcpBridge,
      workspace,
      connectorSignal,
      task,
      exposedTools,
      allowedTools,
      onMcpConnectDuration: input.onMcpConnectDuration,
      getExposedTools,
      executeTool,
    });

  return {
    mountedTools: new Set(exposedTools.map((tool) => tool.name)),
    get tools() {
      return getExposedTools();
    },
    getTools: getExposedTools,
    resolveDeferredTool,
    builtinToolsPromptHint: builtinCatalog?.buildPromptHint() ?? "",
    mcpCatalogPrompt,
    executeTool,
    activateFallbackSearch,
    dispose: async () => {
      connectorSignal?.removeEventListener("abort", closeConnectors);
      await mcpBridge.dispose();
    },
    mcpWarnings,
  };
}
