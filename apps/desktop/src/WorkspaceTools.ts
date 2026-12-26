import { mkdir } from "node:fs/promises";
import { dirname, relative } from "node:path";
import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import { t } from "@veloom/shared/I18nRuntime.js";
import { makeCanvasDraft, readActiveCanvas, writeCanvasDraft } from "@veloom/shared/CanvasState.js";
import type { DocumentScope } from "@veloom/shared/DocumentReader.js";
import { loomTools, type LoomToolCall } from "@veloom/shared/LoomTools";
import { safeSliceUtf16 } from "@veloom/shared/OfficeXmlHelpers.js";
import {
  BuiltinToolCatalog,
  detectAutoActivatedSuites,
  LOAD_BUILTIN_TOOLS_NAME,
  type BuiltinToolSuiteId,
} from "./BuiltinToolCatalog.js";
import {
  executeGlobProjectFilesTool,
  executeReadProjectFileTool,
  GLOB_PROJECT_FILES_TOOL,
} from "./WorkspaceFileSearch.js";
import { executeGitInspectTool, VELOOM_GIT_INSPECT_TOOL } from "./WorkspaceGitTools.js";
import {
  createTextFile,
  isMissingFile,
  readEditableText,
  resolveProjectPath,
  saveEditableText,
} from "@veloom/shared/ProjectFiles.js";
import type {
  PluginManifest,
  McpServerConfig,
  PermissionPolicy,
  RuntimeEnvConfig,
  ScheduledTaskRecord,
  SkillInfo,
} from "@veloom/shared/Types.js";
import {
  executeBaseCapabilityTool,
  getBaseCapabilityToolDefinitions,
  isBaseCapabilityBrowserTool,
  isBaseCapabilityPythonTool,
  type BaseCapabilityBindings,
} from "./BaseCapabilityTools.js";
import { bindChartWorkspace } from "./ChartWorkspace.js";
import {
  executeAgentWorkflowTool,
  getWorkflowToolDefinitions,
  isAgentWorkflowTool,
  isPlanModeBlockedMutation,
  PRESENT_FILES_TOOL_NAME,
  type WorkspaceWorkflowBinding,
} from "./AgentWorkflowTools.js";
import {
  executeCollabTool,
  getCollabToolDefinitions,
  isCollabTool,
  type WorkspaceCollabBindings,
} from "./CollabToolsRegistry.js";
import { SESSION_SEND_MESSAGE_TOOL_NAME } from "./CrossSessionTools.js";
import { callExternalTool, type ToolPermission } from "./ExternalToolPermissions.js";
import { executeJobTool, isJobTool, JOB_TOOL_DEFINITIONS, type WorkspaceJobBinding } from "./JobTools.js";
import { LOAD_MCP_TOOLS_NAME, McpToolLoader, type OfferedMcpToolEntry } from "./McpToolLoader.js";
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
import { isProtectedSensitiveFile } from "./SecurityRules.js";
import { SessionMcpBridgeAdapter } from "./SessionMcpPool.js";
import { readSkillInstructions } from "./SkillContext.js";
import { allowsScheduledTool } from "./TaskPermissions.js";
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
import { BASE_WORKSPACE_TOOLS } from "./WorkspaceToolSchemas.js";
import {
  isRecognizedSearchMcpServer,
  isSearchEngineSerpUrl,
  isSearchMcpToolDeclaration,
  type ResolvedWebSearchPlan,
} from "./WebSearchPolicy.js";
import {
  buildCollabApprovalPermission,
  extractUnambiguousSearchMcpQuery,
  isCollabToolAllowedByAccess,
} from "./WorkspaceCollabGuard.js";
import {
  buildMcpSearchGroundingPayload,
  checkSearchOffBypass,
  executeWorkspaceWebSearchTool,
  WEB_SEARCH_TOOL_DEFINITION,
  WEB_SEARCH_TOOL_NAME,
} from "./WorkspaceWebSearch.js";
import type {
  WebSearchGroundingPayload,
  WebSearchProviderId,
  WebSearchServiceDescriptor,
  WebSearchStoredConfig,
} from "@veloom/shared/WebSearchTypes.js";

export { extractUnambiguousSearchMcpQuery, walkProjectFiles };
export interface WorkspaceWebSearchBinding {
  localOnly?: boolean;
  plan: ResolvedWebSearchPlan;
  config: WebSearchStoredConfig;
  isGrantStillValid?: () => boolean;
  onGrounding?: (grounding: WebSearchGroundingPayload) => void;
  lookupImpl?: import("./WorkspaceToolsExtra.js").LookupAddressesFn;
}
interface WorkspaceToolsInput {
  access?: import("@veloom/shared/TaskAccess.js").TaskAccess;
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
  listMcpServers: () => Promise<McpServerConfig[] | { servers: McpServerConfig[]; managedComputerUse: true }>;
  cliPlugins?: PluginManifest[];
  permissionPolicy?: PermissionPolicy;
  runtimeEnv?: RuntimeEnvConfig;
  review?: import("./TaskAutoReview.js").ToolReview;
  authorize?: (
    permission: ToolPermission,
    signal?: AbortSignal,
    reviewed?: import("./TaskAutoReview.js").ReviewResult
  ) => Promise<boolean>;
  confirmExternal?: (permission: ToolPermission, signal?: AbortSignal) => Promise<boolean>;
  proxyEnabled?: boolean;
  resolveProxyActive?: (targetUrl: string) => Promise<boolean>;
  webSearch?: WorkspaceWebSearchBinding;
  workflow?: WorkspaceWorkflowBinding;
  jobs?: WorkspaceJobBinding;
  collab?: WorkspaceCollabBindings;
  capabilities?: BaseCapabilityBindings;
  mcpLoadedTools?: Map<string, Map<string, Set<string>>>;
  mcpOnDemandThreshold?: number;
  deferBuiltinToolSuites?: boolean;
  builtinToolHints?: { text?: string; filePaths?: readonly string[]; hasActiveBrowserTab?: boolean };
  skills?: SkillInfo[];
  task?: ScheduledTaskRecord;
  signal?: AbortSignal;
  onMcpConnectDuration?: (ms: number) => void;
  onDraft: () => Promise<void>;
  onBeforeWrite?: (path: string) => Promise<void>;
  onWrite: (path: string) => void;
}

export async function buildApiWorkspaceToolset(input: WorkspaceToolsInput) {
  const { projectRoot, projectName, canvasFile, task, signal } = input;
  await resolveProjectPath(projectRoot, projectRoot);
  const workspace = {
    root: projectRoot,
    writable: !task || task.permissions.projectWrites,
    dataDir: input.dataDir,
    protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
    onWrite: input.onWrite,
  };
  const mcpBridge = new SessionMcpBridgeAdapter({
    sessionKey: input.sessionKey,
    fetchImpl: input.mcpFetch,
    scheduled: Boolean(task),
    dataDir: input.dataDir,
  });
  const connectorSignal =
    input.mcpSignal && signal ? AbortSignal.any([input.mcpSignal, signal]) : (input.mcpSignal ?? signal);
  const closeConnectors = () => {
    void mcpBridge.dispose();
  };
  connectorSignal?.addEventListener("abort", closeConnectors, { once: true });
  let managedComputerUse = false;
  let mcpTools: ApiToolDefinition[] = [];
  let mcpWarnings: string[] = [];
  let allConfiguredMcpServers: McpServerConfig[] = [];
  let activeWebSearchPlan = input.webSearch?.plan;
  const allowSearchMcpServer = (server: McpServerConfig): boolean => {
    if (!activeWebSearchPlan) return true;
    const isSearchServer =
      activeWebSearchPlan.recognizedSearchMcpServerIds.has(server.id) ||
      isRecognizedSearchMcpServer({ server });
    if (!isSearchServer) return true;
    return activeWebSearchPlan.allowed && activeWebSearchPlan.allowedSearchMcpServerIds.has(server.id);
  };
  const access = input.access;
  const noNetwork = access?.noNetwork || input.webSearch?.localOnly;
  const skipMcp = noNetwork || access?.readOnly || access?.noExtensions;
  if (!skipMcp && (!task || (!task.dingtalk && task.permissions.externalMcp))) {
    try {
      const resultSet = await input.listMcpServers();
      const rawConfigs = Array.isArray(resultSet) ? resultSet : resultSet.servers;
      allConfiguredMcpServers = rawConfigs;
      const configs = rawConfigs.filter(
        (s) =>
          allowSearchMcpServer(s) && (!access?.noDesktop || s.id !== "plugin:veloom.tool.computer-use:cua")
      );
      managedComputerUse = !Array.isArray(resultSet) && resultSet.managedComputerUse;
      connectorSignal?.throwIfAborted();
      const mcpConnectStartedAt = Date.now();
      const result = await mcpBridge.connectServers(
        bindChartWorkspace(configs, workspace),
        10_000,
        connectorSignal
      );
      input.onMcpConnectDuration?.(Date.now() - mcpConnectStartedAt);
      connectorSignal?.throwIfAborted();
      mcpTools = result.tools.filter((tool) => {
        if (!activeWebSearchPlan) return true;
        if (!isSearchMcpToolDeclaration(tool)) return true;
        const route = mcpBridge.describeTool(tool.name);
        return Boolean(
          activeWebSearchPlan.allowed &&
            route &&
            activeWebSearchPlan.allowedSearchMcpServerIds.has(route.serverId)
        );
      });
      mcpWarnings = result.warnings;
    } catch (error) {
      await mcpBridge.dispose();
      if (connectorSignal?.aborted) throw error;
      mcpWarnings = [`加载外部 MCP 失败：${error instanceof Error ? error.message : String(error)}`];
    }
  }
  const tools: ApiToolDefinition[] = [
    ...BASE_WORKSPACE_TOOLS,
    ...OFFICE_DOCUMENT_TOOL_DEFINITIONS,
    ...PDF_DOCUMENT_TOOL_DEFINITIONS,
    ...getBaseCapabilityToolDefinitions(input.capabilities),
  ];
  if (!task && input.workflow) {
    tools.push(...getWorkflowToolDefinitions(input.workflow));
  }
  if (!task && input.jobs) {
    tools.push(...JOB_TOOL_DEFINITIONS);
  }
  if (!task && input.collab) {
    tools.push(...getCollabToolDefinitions(input.collab));
  }
  if (!task) {
    tools.push(GLOB_PROJECT_FILES_TOOL, VELOOM_GIT_INSPECT_TOOL);
  }

  const mcpSessionId = input.sessionKey ?? "default";
  const mcpLoader = new McpToolLoader({
    threshold: input.mcpOnDemandThreshold,
    sessionStore: input.mcpLoadedTools,
  });
  const offeredMcpEntries: OfferedMcpToolEntry[] = [];
  for (const tool of mcpTools) {
    const meta = mcpBridge.describeTool(tool.name);
    offeredMcpEntries.push({
      serverId: meta?.serverId ?? "mcp",
      serverName: meta?.serverName ?? meta?.serverId ?? "mcp",
      rawName: meta?.originalToolName ?? tool.name,
      exposedName: tool.name,
      definition: tool,
    });
  }
  mcpLoader.reconcile(offeredMcpEntries, {
    sessionId: mcpSessionId,
    skipPrune: Boolean(skipMcp || (task && (task.dingtalk || !task.permissions.externalMcp))),
  });
  const mcpCatalogPrompt =
    !task && mcpLoader.shouldDefer() ? mcpLoader.buildSystemPromptCatalog(mcpSessionId) : "";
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
      description: "Read the instructions of an enabled skill by its catalog name.",
      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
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
    for (const t of loomTools) {
      if (task && t.name === "veloom_loom_watch") continue;
      tools.push({
        ...t,
        kind: "search",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string", maxLength: 500 } },
          required: t.name === "veloom_loom_work" ? [] : ["query"],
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
        if (isCollabTool(tool.name) && !isCollabToolAllowedByAccess(tool.name, access, noNetwork)) {
          return false;
        }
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
            isBaseCapabilityPythonTool(tool.name))
        )
          return false;
        if ((noNetwork || access?.readOnly || access?.noCommands) && isBaseCapabilityBrowserTool(tool.name))
          return false;
        if (noNetwork && (tool.name === "web_fetch" || tool.name === WEB_SEARCH_TOOL_NAME)) return false;
        return true;
      });
  const allowedTools = new Map(exposedTools.map((tool) => [tool.name, tool]));
  const builtinCatalog =
    !task && input.deferBuiltinToolSuites
      ? new BuiltinToolCatalog(exposedTools, detectAutoActivatedSuites(input.builtinToolHints ?? {}))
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
      let reviewed: import("./TaskAutoReview.js").ReviewResult = false;
      if (!task && access?.preset === "assist") {
        if (!input.review)
          return { isError: true, outputText: "AUTO_REVIEW_FAILED · " + t("rt.perm.reviewFailed") };
        reviewed = await input.review(tool, args);
        if (!reviewed || input.current?.() === false) return denied();
        activeSignal?.throwIfAborted();
      }
      const permit = (request: ToolPermission, active = activeSignal) =>
        input.authorize ? input.authorize(request, active, reviewed) : Promise.resolve(Boolean(task));
      if (input.jobs && isJobTool(name)) {
        return await executeJobTool(name, args, input.jobs, activeSignal);
      }
      if (input.collab && isCollabTool(name)) {
        if (!isCollabToolAllowedByAccess(name, access, noNetwork)) return denied();
        const collabPerm = buildCollabApprovalPermission(name, args, projectRoot);
        if (collabPerm && (input.authorize || input.access)) {
          if (!(await permit(collabPerm))) return denied();
          activeSignal?.throwIfAborted();
        }
        const collabRes = await executeCollabTool(name, args, input.collab, activeSignal);
        if (collabRes) return collabRes;
      }
      if (loomTools.some((t) => t.name === name)) {
        if (!input.loom || mcpBridge.hasTool(name) || (task && name === "veloom_loom_watch")) return denied();
        const query = typeof args.query === "string" ? args.query : "";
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
        const isSearchMcp = Boolean(activeWebSearchPlan && isSearchMcpToolDeclaration(tool));
        const route = isSearchMcp ? mcpBridge.describeTool(name) : undefined;
        if (isSearchMcp && activeWebSearchPlan) {
          const allowedMcp = Boolean(
            activeWebSearchPlan.allowed &&
              route &&
              activeWebSearchPlan.allowedSearchMcpServerIds.has(route.serverId)
          );
          if (!allowedMcp || (input.webSearch?.isGrantStillValid && !input.webSearch.isGrantStillValid())) {
            return { outputText: "搜索 MCP 未获本轮授权或许可已撤回，已拒绝执行", isError: true };
          }
          if (!task && activeWebSearchPlan.approvalMode === "per_call") {
            const label = activeWebSearchPlan.selectedService?.label ?? route!.serverId;
            const searchQuery = extractUnambiguousSearchMcpQuery(args);
            const approved = await permit({
              kind: "search",
              title: t("rt.perm.webSearchMcpTitle", { label }),
              summary: t("rt.perm.webSearchMcpSummary", {
                label,
                name,
                args: JSON.stringify(args, null, 2),
              }),
              permKey: JSON.stringify(["web_search_mcp", route!.serverId, name, args]),
              ...(searchQuery ? { searchQuery } : {}),
              isReadOnly: false,
              onceOnly: true,
            });
            if (!approved) return denied();
            activeSignal?.throwIfAborted();
            if (input.webSearch?.isGrantStillValid && !input.webSearch.isGrantStillValid()) {
              return { outputText: "本会话的网页搜索许可已撤回或失效，已停止执行查询", isError: true };
            }
          }
        }
        const mcpCallSignal =
          input.mcpSignal && activeSignal
            ? AbortSignal.any([input.mcpSignal, activeSignal])
            : (connectorSignal ?? activeSignal);
        const mcpResult = await callExternalTool(mcpBridge, name, args, {
          scheduled: Boolean(task),
          managedComputerUse,
          workspace,
          authorize: task
            ? input.confirmExternal
            : isSearchMcp && activeWebSearchPlan?.approvalMode === "per_call"
              ? async () => input.webSearch?.isGrantStillValid?.() !== false && input.current?.() !== false
              : permit,
          signal: mcpCallSignal,
        });
        if (isSearchMcp && route && !mcpResult.isError) {
          input.webSearch?.onGrounding?.(
            buildMcpSearchGroundingPayload({
              serverId: route.serverId,
              serviceLabel: activeWebSearchPlan?.selectedService?.label ?? route.serverId,
              args,
              outputText: mcpResult.outputText,
            })
          );
        }
        return mcpResult;
      }
      const canvasRead = name === "veloom_get_canvas_selection";
      const canvas = canvasRead ? await readActiveCanvas(canvasFile) : null;
      if (!task && (tool.kind === "read" || tool.kind === "search") && !isBaseCapabilityBrowserTool(name)) {
        let source = projectRoot;
        if (canvas) source = await resolveProjectTarget(canvas.filePath);
        else if (name === "web_fetch") {
          source = typeof args.url === "string" && args.url.trim() ? args.url.trim() : "public web";
        } else if (name === "veloom_read_skill") {
          source =
            input.skills?.find((skill) => skill.name.toLowerCase() === String(args.name).toLowerCase())
              ?.path ?? projectRoot;
        }
        const approved = await permit({
          kind: tool.kind,
          title: name === "web_fetch" ? t("rt.perm.readWeb") : t("rt.perm.readWorkspace", { name }),
          summary: t("rt.perm.sourcePrefix", { source, args: JSON.stringify(args, null, 2) }),
          permKey: JSON.stringify(["read", projectRoot, source, name, args]),
          // Outbound network requests (`web_fetch`) are NOT local project reads and must not bypass confirmation via `autoApproveProjectReads`.
          isReadOnly: name !== "web_fetch",
          page: name === "web_fetch" ? source : undefined,
          onceOnly: canvasRead || name === "web_fetch",
        });
        if (!approved) return denied();
        activeSignal?.throwIfAborted();
      }
      const toolBase = {
        projectRoot,
        authorizedLocalPaths: input.authorizedLocalPaths,
        readOnlyMountDirs: input.readOnlyMountDirs,
        permissionPolicy: input.permissionPolicy,
        signal: activeSignal,
        permit,
        denied,
        onBeforeWrite: input.onBeforeWrite,
        onWrite: input.onWrite,
      };
      if (isOfficeDocumentTool(name)) return await executeOfficeDocumentTool(name, args, toolBase);
      if (isPdfDocumentTool(name)) return await executePdfDocumentTool(name, args, toolBase);
      const capRes = await executeBaseCapabilityTool(name, args, {
        ...toolBase,
        bindings: input.capabilities,
      });
      if (capRes) return capRes;
      const extraRes = await executeExtraWorkspaceTool(name, args, {
        ...toolBase,
        documentScopes: input.documentScopes,
        dataDir: input.dataDir,
        proxyEnabled: input.proxyEnabled,
        resolveProxyActive: input.resolveProxyActive,
        verifyProxyDns: !task,
        fetchImpl: input.mcpFetch,
      });
      if (extraRes) return extraRes;

      if (name === "glob_project_files") {
        return await executeGlobProjectFilesTool(projectRoot, args, {
          protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
          signal: activeSignal,
        });
      }
      if (name === "veloom_git_inspect") {
        return await executeGitInspectTool(projectRoot, args, {
          protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
          signal: activeSignal,
        });
      }
      if (name === "veloom_read_skill") {
        return { outputText: await readSkillInstructions(input.skills ?? [], String(args.name ?? "")) };
      }
      if (name === "list_project_files") {
        const sub = await resolveProjectTarget(typeof args.subdir === "string" ? args.subdir : ".");
        const files = await walkProjectFiles(projectRoot, sub);
        return {
          outputText: JSON.stringify(
            files.slice(0, 160).map((file) => ({ path: file.relativePath, size: file.size }))
          ),
        };
      }
      if (name === "read_project_file") {
        return await executeReadProjectFileTool(args, {
          projectRoot,
          authorizedLocalPaths: input.authorizedLocalPaths,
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
        const rawP = typeof args.path === "string" ? args.path.trim() : "";
        if (!rawP || typeof args.content !== "string") {
          return { outputText: "请提供文件路径和完整文本", isError: true };
        }
        const prot = isProtectedSensitiveFile(rawP, input.permissionPolicy?.protectedFilePatterns);
        if (prot.protected) {
          return { outputText: `拒绝写入受保护敏感文件（命中规则「${prot.matchedRule}」）`, isError: true };
        }
        const path = await resolveProjectTarget(rawP, true);
        const resolvedCheck = isProtectedSensitiveFile(path, input.permissionPolicy?.protectedFilePatterns);
        if (resolvedCheck.protected) {
          return {
            outputText: `拒绝写入受保护敏感文件（命中规则「${resolvedCheck.matchedRule}」）`,
            isError: true,
          };
        }
        const previous = await readEditableText(path).catch((error: unknown) => {
          if (isMissingFile(error)) return null;
          throw error;
        });
        if (
          typeof args.expectedRevision === "string" &&
          args.expectedRevision.trim() &&
          (!previous || previous.revision !== args.expectedRevision.trim())
        )
          return {
            outputText: "File changed on disk since last read (expectedRevision mismatch).",
            isError: true,
          };
        const label = relative(projectRoot, path);
        if (
          !(await permit({
            kind: "edit",
            title: t("rt.perm.writeFileTitle", { label }),
            summary: t("rt.perm.writeFileSummary", { label }),
            file: { path, create: !previous },
            permKey: `edit::${label}`,
          }))
        )
          return denied();
        activeSignal?.throwIfAborted();
        await input.onBeforeWrite?.(path);
        if (previous) {
          await saveEditableText(projectRoot, path, args.content, previous.revision);
        } else {
          await resolveProjectTarget(path, true);
          await mkdir(dirname(path), { recursive: true });
          await resolveProjectTarget(path, true);
          await createTextFile(path, args.content);
        }
        input.onWrite(path);
        return {
          outputText: JSON.stringify({ ok: true, path, bytes: Buffer.byteLength(args.content) }),
          locations: [{ path }],
          diffs: [
            {
              path,
              oldText: previous ? safeSliceUtf16(previous.content, 0, 3000) : null,
              newText: safeSliceUtf16(args.content, 0, 3000),
            },
          ],
        };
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
        const mindmap = name === "veloom_propose_mindmap_edit";
        if (mindmap && (!Array.isArray(args.ops) || args.ops.length === 0)) {
          return { outputText: "请提供要调整的节点操作", isError: true };
        }
        if (!mindmap && typeof args.replacement !== "string") {
          return { outputText: "请提供修订文本", isError: true };
        }
        const active = await readActiveCanvas(canvasFile);
        const candidateFile =
          typeof args.filePath === "string" && args.filePath.trim()
            ? args.filePath.trim()
            : typeof args.targetId === "string" && args.targetId.trim()
              ? args.targetId.trim()
              : (active?.filePath ?? "");
        if (candidateFile) {
          const prot = isProtectedSensitiveFile(candidateFile, input.permissionPolicy?.protectedFilePatterns);
          if (prot.protected) {
            return {
              outputText: `拒绝读取或提议修改受保护敏感文件（命中规则「${prot.matchedRule}」）`,
              isError: true,
            };
          }
        }
        const draft = await makeCanvasDraft({
          projectRoot,
          canvas: active,
          filePath: typeof args.filePath === "string" ? args.filePath : undefined,
          targetId: typeof args.targetId === "string" ? args.targetId : undefined,
          originalText: typeof args.originalText === "string" ? args.originalText : undefined,
          replacement: mindmap ? JSON.stringify({ ops: args.ops }, null, 2) : String(args.replacement),
          rationale: typeof args.rationale === "string" ? args.rationale : "",
          kind: mindmap ? "mindmap" : "text",
        });
        if (
          isProtectedSensitiveFile(draft.filePath, input.permissionPolicy?.protectedFilePatterns).protected
        ) {
          return { outputText: "拒绝提议修改受保护敏感文件", isError: true };
        }
        // The local proposal cannot change the original or reveal the selection.
        if (input.access?.readOnly || input.current?.() === false) return denied();
        await writeCanvasDraft(input.draftsDir, draft);
        await input.onDraft();
        return {
          outputText: JSON.stringify({
            ok: true,
            draft: { draftId: draft.draftId, kind: draft.kind, status: draft.status },
          }),
        };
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
      ? exposedTools.filter((item) => item.name !== SESSION_SEND_MESSAGE_TOOL_NAME)
      : exposedTools;
    if (!builtinCatalog) return [...base];
    const visible = base.filter((item) => !builtinCatalog.isDeferred(item.name));
    const loaderDef = builtinCatalog.buildLoaderToolDefinition();
    return loaderDef ? [...visible, loaderDef] : visible;
  };

  const activateFallbackSearch = async (
    fallbackService: WebSearchServiceDescriptor
  ): Promise<{
    tools: ApiToolDefinition[];
    executeTool: typeof executeTool;
    fallbackLabel: string;
    fallbackProvider: string;
    fallbackChannelKind: "host" | "mcp";
  } | null> => {
    if (!input.webSearch || !activeWebSearchPlan?.allowed) return null;
    if (noNetwork || (skipMcp && fallbackService.kind === "mcp")) return null;
    if (fallbackService.kind === "host") {
      activeWebSearchPlan = {
        ...activeWebSearchPlan,
        selectedService: fallbackService,
        allowHostWebSearch: true,
        hostProvider: fallbackService.providerKey as WebSearchProviderId,
        allowedSearchMcpServerIds: new Set<string>(),
      };
      if (!allowedTools.has(WEB_SEARCH_TOOL_NAME)) {
        exposedTools.push(WEB_SEARCH_TOOL_DEFINITION);
        allowedTools.set(WEB_SEARCH_TOOL_NAME, WEB_SEARCH_TOOL_DEFINITION);
      }
      return {
        tools: getExposedTools(),
        executeTool,
        fallbackLabel: fallbackService.label,
        fallbackProvider: fallbackService.providerKey,
        fallbackChannelKind: "host",
      };
    }
    if (fallbackService.kind === "mcp" && fallbackService.mcpServerId) {
      const targetServer = allConfiguredMcpServers.find((s) => s.id === fallbackService.mcpServerId);
      if (!targetServer) return null;
      activeWebSearchPlan = {
        ...activeWebSearchPlan,
        selectedService: fallbackService,
        allowHostWebSearch: false,
        hostProvider: null,
        allowedSearchMcpServerIds: new Set([fallbackService.mcpServerId]),
      };
      const mcpFallbackStartedAt = Date.now();
      const conn = await mcpBridge.connectServers(
        bindChartWorkspace([targetServer], workspace),
        10_000,
        connectorSignal
      );
      input.onMcpConnectDuration?.(Date.now() - mcpFallbackStartedAt);
      let addedSearchTool = false;
      for (const tool of conn.tools) {
        if (!isSearchMcpToolDeclaration(tool)) continue;
        if (task && !allowsScheduledTool(task, tool.name, true)) continue;
        addedSearchTool = true;
        if (!allowedTools.has(tool.name)) {
          exposedTools.push(tool);
          allowedTools.set(tool.name, tool);
        }
      }
      if (!addedSearchTool) return null;
      return {
        tools: getExposedTools(),
        executeTool,
        fallbackLabel: fallbackService.label,
        fallbackProvider: fallbackService.mcpServerId,
        fallbackChannelKind: "mcp",
      };
    }
    return null;
  };

  return {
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
