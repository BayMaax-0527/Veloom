import { runApiTurn } from "@veloom/acp-gateway";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import { buildPlanModeSystemPrompt } from "./AgentWorkflowSchemas.js";
import { buildCollabSystemPrompts, type WorkspaceCollabBindings } from "./CollabToolsRegistry.js";
import { requestDirectPermission } from "./DirectPermission.js";
import { electronFetch, markAppWritten, syncNewDraftsFromDisk, type MainRuntime } from "./MainRuntime.js";
import { loadSkillContext } from "./SkillContext.js";
import type { SubagentDirectRunParams } from "./SubagentService.js";
import { buildApiWorkspaceToolset } from "./WorkspaceTools.js";

export function buildEffectiveSubagentAccess(params: {
  providerId: string;
  modelId: string;
  parentPlanMode: boolean;
  access?: TaskAccess;
  localOnly?: boolean;
}): TaskAccess | undefined {
  const { providerId, modelId, parentPlanMode, access, localOnly } = params;
  if (!parentPlanMode && !access && !localOnly) return undefined;
  const readOnly = Boolean(parentPlanMode || access?.readOnly);
  const noCommands = Boolean(parentPlanMode || access?.noCommands);
  const noNetwork = Boolean(access?.noNetwork || localOnly);
  const noExtensions = Boolean(access?.noExtensions);
  const noDesktop = Boolean(access?.noDesktop);
  // Subagents never silently inherit "full" preset without explicit user confirmation;
  // keep "ask" (fail-closed) when restricted or in Plan Mode.
  const preset: TaskAccess["preset"] = "ask";
  return {
    providerId,
    modelId,
    preset,
    ...(readOnly ? { readOnly: true } : {}),
    ...(noCommands ? { noCommands: true } : {}),
    ...(noNetwork ? { noNetwork: true } : {}),
    ...(noExtensions ? { noExtensions: true } : {}),
    ...(noDesktop ? { noDesktop: true } : {}),
  };
}

/**
 * Full-capable Direct API child Agent runner for Desktop runtime:
 * mounts workspace tools (file read/write/edit/search, office tools, commands,
 * skills, shared Agent Team board if enabled on root session, and nested subagent
 * tools up to `maxDepth`), strictly inherits parent `TaskAccess` / `localOnly` /
 * Plan Mode restrictions, enforces `permissionPolicy` and `BlockedProviders`,
 * and runs via `runApiTurn` with live steer/inbox support.
 */
export async function runDesktopDirectSubagent(
  rt: MainRuntime,
  params: SubagentDirectRunParams
): Promise<{ text: string; stopReason: string }> {
  const permissionPolicy = await rt.configStore.getPermissionPolicy();
  const parentPlanMode = Boolean(rt.sessionWorkflows?.getPlanMode(params.rootSessionId));
  const childAccess = buildEffectiveSubagentAccess({
    providerId: params.providerId,
    modelId: params.modelId,
    parentPlanMode,
    access: params.access,
    localOnly: params.localOnly,
  });
  const isRestricted = Boolean(
    parentPlanMode ||
      params.localOnly ||
      childAccess?.readOnly ||
      childAccess?.noCommands ||
      childAccess?.noNetwork ||
      childAccess?.noExtensions ||
      childAccess?.noDesktop
  );
  const skillContext = await loadSkillContext(rt.configStore, params.projectRoot, params.role, {
    allowCommands: !isRestricted,
    providerId: params.providerId,
  });

  const collab: WorkspaceCollabBindings = {
    ...(!isRestricted
      ? {
          subagents: {
            sessionId: params.agentId,
            depth: params.depth,
            service: rt.subagents,
          },
        }
      : {}),
    ...(!childAccess?.readOnly &&
    !childAccess?.noCommands &&
    rt.teamBoard?.isTeamModeEnabled(params.rootSessionId)
      ? { teamBoard: { sessionId: params.rootSessionId, board: rt.teamBoard } }
      : {}),
  };

  const toolset = await buildApiWorkspaceToolset({
    access: childAccess,
    sessionKey: params.agentId,
    projectRoot: params.projectRoot,
    projectName: params.projectName,
    dataDir: rt.dataDir,
    draftsDir: rt.draftsDir,
    permissionPolicy,
    runtimeEnv: rt.cachedPreferences.runtimeEnv,
    proxyEnabled: false,
    skills: skillContext.skills,
    cliPlugins: isRestricted ? [] : skillContext.cli,
    jobs:
      !isRestricted && rt.jobRegistry
        ? { sessionId: params.rootSessionId, registry: rt.jobRegistry }
        : undefined,
    collab,
    listMcpServers: async () => [],
    authorize: async (permission, toolSignal) =>
      await requestDirectPermission(rt, params.rootSessionId, permission, toolSignal, params.rootSessionId, {
        lifecycleSignal: params.signal,
      }),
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
