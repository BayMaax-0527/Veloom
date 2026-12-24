import { runApiTurn } from "@veloom/acp-gateway";
import { buildPlanModeSystemPrompt } from "./AgentWorkflowSchemas.js";
import { buildCollabSystemPrompts, type WorkspaceCollabBindings } from "./CollabToolsRegistry.js";
import { requestDirectPermission } from "./DirectPermission.js";
import { electronFetch, markAppWritten, syncNewDraftsFromDisk, type MainRuntime } from "./MainRuntime.js";
import { loadSkillContext } from "./SkillContext.js";
import type { SubagentDirectRunParams } from "./SubagentService.js";
import { buildApiWorkspaceToolset } from "./WorkspaceTools.js";

/**
 * Full-capable Direct API child Agent runner for Desktop runtime:
 * mounts workspace tools (file read/write/edit/search, office tools, commands,
 * skills, shared Agent Team board if enabled on root session, and nested subagent
 * tools up to `maxDepth`), enforces `permissionPolicy` and `BlockedProviders`,
 * and runs via `runApiTurn` with live steer/inbox support.
 */
export async function runDesktopDirectSubagent(
  rt: MainRuntime,
  params: SubagentDirectRunParams
): Promise<{ text: string; stopReason: string }> {
  const permissionPolicy = await rt.configStore.getPermissionPolicy();
  const parentPlanMode = Boolean(rt.sessionWorkflows?.getPlanMode(params.rootSessionId));
  const skillContext = await loadSkillContext(rt.configStore, params.projectRoot, params.role, {
    allowCommands: !parentPlanMode,
    providerId: params.providerId,
  });

  const collab: WorkspaceCollabBindings = {
    subagents: {
      sessionId: params.agentId,
      depth: params.depth,
      service: rt.subagents,
    },
    ...(rt.teamBoard?.isTeamModeEnabled(params.rootSessionId)
      ? { teamBoard: { sessionId: params.rootSessionId, board: rt.teamBoard } }
      : {}),
  };

  const toolset = await buildApiWorkspaceToolset({
    access: parentPlanMode
      ? {
          providerId: params.providerId,
          modelId: params.modelId,
          preset: "ask",
          readOnly: true,
          noCommands: true,
        }
      : undefined,
    sessionKey: params.agentId,
    projectRoot: params.projectRoot,
    projectName: params.projectName,
    dataDir: rt.dataDir,
    draftsDir: rt.draftsDir,
    permissionPolicy,
    runtimeEnv: rt.cachedPreferences.runtimeEnv,
    proxyEnabled: Boolean(rt.cachedPreferences.networkProxy?.enabled),
    skills: skillContext.skills,
    cliPlugins: skillContext.cli,
    jobs: rt.jobRegistry ? { sessionId: params.rootSessionId, registry: rt.jobRegistry } : undefined,
    collab,
    listMcpServers: async () => [],
    authorize: async (permission, toolSignal) => {
      if (permission.isReadOnly && permissionPolicy.autoApproveProjectReads !== false) {
        return true;
      }
      return await requestDirectPermission(
        rt,
        params.rootSessionId,
        permission,
        toolSignal,
        params.rootSessionId,
        { lifecycleSignal: params.signal }
      );
    },
    onDraft: () => syncNewDraftsFromDisk(rt),
    onWrite: (writtenPath) => {
      markAppWritten(rt, writtenPath);
      rt.loomCore?.workspaceSaved?.(writtenPath);
    },
    signal: params.signal,
  });

  try {
    const systemPrompt = [
      params.systemPrompt,
      ...(parentPlanMode ? [buildPlanModeSystemPrompt(true)] : []),
      `Project workspace: ${params.projectName} (${params.projectRoot}).`,
      ...buildCollabSystemPrompts(collab),
      ...(skillContext.prompt ? [skillContext.prompt] : []),
    ]
      .filter(Boolean)
      .join("\n\n");

    let text = "";
    const baseRounds = rt.cachedPreferences.agent?.maxToolRounds ?? 12;
    const maxParallelToolCalls = rt.cachedPreferences.agentRuntime?.maxParallelToolCalls ?? 6;
    const result = await runApiTurn({
      profile: params.profile,
      modelId: params.modelId,
      thoughtLevel: null,
      systemPrompt,
      messages: params.messages,
      tools: toolset.tools,
      getTools: toolset.getTools,
      executeTool: toolset.executeTool,
      inbox: params.inbox,
      toolDispatchBudget: baseRounds,
      maxParallelToolCalls,
      injectLatestReminder: true,
      locale: rt.cachedPreferences.locale,
      breaker: rt.llmCircuitBreaker,
      fetchImpl: electronFetch,
      signal: params.signal,
      callbacks: {
        onTextDelta: (chunk) => {
          text += chunk;
        },
      },
    });
    return { text, stopReason: result.stopReason };
  } finally {
    await toolset.dispose().catch(() => {});
  }
}
