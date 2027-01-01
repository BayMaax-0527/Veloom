import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import { t } from "@veloom/shared/I18nRuntime.js";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import type { McpServerConfig, ScheduledTaskRecord } from "@veloom/shared/Types.js";
import type {
  WebSearchGroundingPayload,
  WebSearchProviderId,
  WebSearchServiceDescriptor,
  WebSearchStoredConfig,
} from "@veloom/shared/WebSearchTypes.js";
import { bindChartWorkspace } from "./ChartWorkspace.js";
import { callExternalTool, type ToolPermission } from "./ExternalToolPermissions.js";
import { McpToolLoader, type OfferedMcpToolEntry } from "./McpToolLoader.js";
import { SessionMcpBridgeAdapter } from "./SessionMcpPool.js";
import { allowsScheduledTool } from "./TaskPermissions.js";
import {
  isRecognizedSearchMcpServer,
  isSearchMcpToolDeclaration,
  type ResolvedWebSearchPlan,
} from "./WebSearchPolicy.js";
import { extractUnambiguousSearchMcpQuery } from "./WorkspaceCollabGuard.js";
import type { LookupAddressesFn } from "./WorkspaceToolsExtra.js";
import {
  buildMcpSearchGroundingPayload,
  WEB_SEARCH_TOOL_DEFINITION,
  WEB_SEARCH_TOOL_NAME,
} from "./WorkspaceWebSearch.js";

export interface WorkspaceWebSearchBinding {
  localOnly?: boolean;
  plan: ResolvedWebSearchPlan;
  config: WebSearchStoredConfig;
  isGrantStillValid?: () => boolean;
  onGrounding?: (grounding: WebSearchGroundingPayload) => void;
  lookupImpl?: LookupAddressesFn;
}

export interface WorkspaceMcpWorkspaceContext {
  root: string;
  writable: boolean;
  dataDir?: string | null;
  protectedFilePatterns?: string[];
  onWrite: (path: string) => void;
}

export interface ConnectWorkspaceMcpParams {
  sessionKey?: string;
  mcpFetch?: typeof fetch;
  mcpSignal?: AbortSignal;
  signal?: AbortSignal;
  task?: ScheduledTaskRecord;
  dataDir?: string | null;
  access?: TaskAccess;
  webSearch?: WorkspaceWebSearchBinding;
  listMcpServers: () => Promise<McpServerConfig[] | { servers: McpServerConfig[]; managedComputerUse: true }>;
  workspace: WorkspaceMcpWorkspaceContext;
  mcpLoadedTools?: Map<string, Map<string, Set<string>>>;
  mcpOnDemandThreshold?: number;
  onMcpConnectDuration?: (ms: number) => void;
}

export async function connectWorkspaceMcpServers(params: ConnectWorkspaceMcpParams) {
  const { task, signal, access, workspace } = params;
  const mcpBridge = new SessionMcpBridgeAdapter({
    sessionKey: params.sessionKey,
    fetchImpl: params.mcpFetch,
    scheduled: Boolean(task),
    dataDir: params.dataDir,
  });
  const connectorSignal =
    params.mcpSignal && signal ? AbortSignal.any([params.mcpSignal, signal]) : (params.mcpSignal ?? signal);
  const closeConnectors = () => {
    void mcpBridge.dispose();
  };
  connectorSignal?.addEventListener("abort", closeConnectors, { once: true });

  let managedComputerUse = false;
  let mcpTools: ApiToolDefinition[] = [];
  let mcpWarnings: string[] = [];
  let allConfiguredMcpServers: McpServerConfig[] = [];
  const initialWebSearchPlan = params.webSearch?.plan;
  const allowSearchMcpServer = (server: McpServerConfig): boolean => {
    if (!initialWebSearchPlan) return true;
    const isSearchServer =
      initialWebSearchPlan.recognizedSearchMcpServerIds.has(server.id) ||
      isRecognizedSearchMcpServer({ server });
    if (!isSearchServer) return true;
    return initialWebSearchPlan.allowed && initialWebSearchPlan.allowedSearchMcpServerIds.has(server.id);
  };

  const noNetwork = Boolean(access?.noNetwork || params.webSearch?.localOnly);
  const skipAllMcp = Boolean(access?.readOnly || access?.noExtensions || task?.retiredReason);
  const skipExternalMcp = Boolean(noNetwork || skipAllMcp);
  const skipMcp = skipExternalMcp;
  const isOfflineLocalChartsServer = (s: McpServerConfig) =>
    s.id === "plugin:veloom.tool.charts:charts" || s.id.endsWith(":charts");
  const allowExternalInTask = !task || (!task.dingtalk && task.permissions.externalMcp);
  if (!skipAllMcp && allowExternalInTask) {
    try {
      const resultSet = await params.listMcpServers();
      const rawConfigs = Array.isArray(resultSet) ? resultSet : resultSet.servers;
      allConfiguredMcpServers = rawConfigs;
      const configs = rawConfigs.filter((s) => {
        if (isOfflineLocalChartsServer(s)) return true;
        if (skipExternalMcp) return false;
        return (
          allowSearchMcpServer(s) && (!access?.noDesktop || s.id !== "plugin:veloom.tool.computer-use:cua")
        );
      });
      if (configs.length > 0) {
        managedComputerUse = !skipExternalMcp && !Array.isArray(resultSet) && resultSet.managedComputerUse;
        connectorSignal?.throwIfAborted();
        const mcpConnectStartedAt = Date.now();
        const result = await mcpBridge.connectServers(
          bindChartWorkspace(configs, workspace),
          10_000,
          connectorSignal
        );
        params.onMcpConnectDuration?.(Date.now() - mcpConnectStartedAt);
        connectorSignal?.throwIfAborted();
        mcpTools = result.tools.filter((tool) => {
          if (!initialWebSearchPlan) return true;
          if (!isSearchMcpToolDeclaration(tool)) return true;
          const route = mcpBridge.describeTool(tool.name);
          return Boolean(
            initialWebSearchPlan.allowed &&
              route &&
              initialWebSearchPlan.allowedSearchMcpServerIds.has(route.serverId)
          );
        });
        mcpWarnings = result.warnings;
      }
    } catch (error) {
      await mcpBridge.dispose();
      if (connectorSignal?.aborted) throw error;
      mcpWarnings = [`加载外部 MCP 失败：${error instanceof Error ? error.message : String(error)}`];
    }
  }

  const mcpSessionId = params.sessionKey ?? "default";
  const mcpLoader = new McpToolLoader({
    threshold: params.mcpOnDemandThreshold,
    sessionStore: params.mcpLoadedTools,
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

  return {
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
  };
}

export async function executeWorkspaceMcpTool(params: {
  mcpBridge: SessionMcpBridgeAdapter;
  name: string;
  tool: ApiToolDefinition;
  args: Record<string, unknown>;
  activeWebSearchPlan?: ResolvedWebSearchPlan;
  webSearch?: WorkspaceWebSearchBinding;
  task?: ScheduledTaskRecord;
  managedComputerUse: boolean;
  workspace: WorkspaceMcpWorkspaceContext;
  mcpSignal?: AbortSignal;
  connectorSignal?: AbortSignal;
  activeSignal?: AbortSignal;
  current?: () => boolean;
  confirmExternal?: (permission: ToolPermission, signal?: AbortSignal) => Promise<boolean>;
  permit: (request: ToolPermission, active?: AbortSignal) => Promise<boolean>;
  denied: () => ApiToolExecResult;
}): Promise<ApiToolExecResult> {
  const {
    mcpBridge,
    name,
    tool,
    args,
    activeWebSearchPlan,
    webSearch,
    task,
    managedComputerUse,
    workspace,
    mcpSignal,
    connectorSignal,
    activeSignal,
    current,
    confirmExternal,
    permit,
    denied,
  } = params;
  const isSearchMcp = Boolean(activeWebSearchPlan && isSearchMcpToolDeclaration(tool));
  const route = isSearchMcp ? mcpBridge.describeTool(name) : undefined;
  if (isSearchMcp && activeWebSearchPlan) {
    const allowedMcp = Boolean(
      activeWebSearchPlan.allowed &&
        route &&
        activeWebSearchPlan.allowedSearchMcpServerIds.has(route.serverId)
    );
    if (!allowedMcp || (webSearch?.isGrantStillValid && !webSearch.isGrantStillValid())) {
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
      if (webSearch?.isGrantStillValid && !webSearch.isGrantStillValid()) {
        return { outputText: "本会话的网页搜索许可已撤回或失效，已停止执行查询", isError: true };
      }
    }
  }
  const mcpCallSignal =
    mcpSignal && activeSignal
      ? AbortSignal.any([mcpSignal, activeSignal])
      : (connectorSignal ?? activeSignal);
  const mcpResult = await callExternalTool(mcpBridge, name, args, {
    scheduled: Boolean(task),
    managedComputerUse,
    workspace,
    authorize: task
      ? confirmExternal
      : isSearchMcp && activeWebSearchPlan?.approvalMode === "per_call"
        ? async () => webSearch?.isGrantStillValid?.() !== false && current?.() !== false
        : permit,
    signal: mcpCallSignal,
  });
  if (isSearchMcp && route && !mcpResult.isError) {
    webSearch?.onGrounding?.(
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

export async function activateWorkspaceFallbackSearch<
  TExec extends (
    name: string,
    payload: Record<string, unknown>,
    toolSignal?: AbortSignal
  ) => Promise<ApiToolExecResult>,
>(params: {
  fallbackService: WebSearchServiceDescriptor;
  webSearch?: WorkspaceWebSearchBinding;
  getActiveWebSearchPlan: () => ResolvedWebSearchPlan | undefined;
  setActiveWebSearchPlan: (next: ResolvedWebSearchPlan) => void;
  noNetwork: boolean;
  skipMcp: boolean;
  allConfiguredMcpServers: McpServerConfig[];
  mcpBridge: SessionMcpBridgeAdapter;
  workspace: WorkspaceMcpWorkspaceContext;
  connectorSignal?: AbortSignal;
  task?: ScheduledTaskRecord;
  exposedTools: ApiToolDefinition[];
  allowedTools: Map<string, ApiToolDefinition>;
  onMcpConnectDuration?: (ms: number) => void;
  getExposedTools: () => ApiToolDefinition[];
  executeTool: TExec;
}): Promise<{
  tools: ApiToolDefinition[];
  executeTool: TExec;
  fallbackLabel: string;
  fallbackProvider: string;
  fallbackChannelKind: "host" | "mcp";
} | null> {
  const {
    fallbackService,
    webSearch,
    getActiveWebSearchPlan,
    setActiveWebSearchPlan,
    noNetwork,
    skipMcp,
    allConfiguredMcpServers,
    mcpBridge,
    workspace,
    connectorSignal,
    task,
    exposedTools,
    allowedTools,
    onMcpConnectDuration,
    getExposedTools,
    executeTool,
  } = params;
  const activeWebSearchPlan = getActiveWebSearchPlan();
  if (!webSearch || !activeWebSearchPlan?.allowed) return null;
  if (noNetwork || (skipMcp && fallbackService.kind === "mcp")) return null;
  if (fallbackService.kind === "host") {
    setActiveWebSearchPlan({
      ...activeWebSearchPlan,
      selectedService: fallbackService,
      allowHostWebSearch: true,
      hostProvider: fallbackService.providerKey as WebSearchProviderId,
      allowedSearchMcpServerIds: new Set<string>(),
    });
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
    setActiveWebSearchPlan({
      ...activeWebSearchPlan,
      selectedService: fallbackService,
      allowHostWebSearch: false,
      hostProvider: null,
      allowedSearchMcpServerIds: new Set([fallbackService.mcpServerId]),
    });
    const mcpFallbackStartedAt = Date.now();
    const conn = await mcpBridge.connectServers(
      bindChartWorkspace([targetServer], workspace),
      10_000,
      connectorSignal
    );
    onMcpConnectDuration?.(Date.now() - mcpFallbackStartedAt);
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
}
