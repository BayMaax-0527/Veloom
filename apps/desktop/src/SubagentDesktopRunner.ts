import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import { formatTurnInboxItemsForModel, runApiTurn } from "@veloom/acp-gateway";
import {
  evaluatePrivacySignals,
  isLocalOnlyModelEndpoint,
  isPrivacyModeEnabled,
} from "@veloom/shared/PrivacyRouting.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import { isContainedPathForPlatform } from "@veloom/shared/WinFsHelpers.js";
import { registerActiveTurnTaintGuard } from "./ActiveTaintRegistry.js";
import { buildPlanModeSystemPrompt } from "./AgentWorkflowSchemas.js";
import { buildCollabSystemPrompts, type WorkspaceCollabBindings } from "./CollabToolsRegistry.js";
import { requestDirectPermission } from "./DirectPermission.js";
import { DirectUsageCounter, resolveTurnCostsByCurrency } from "./DirectUsageCounter.js";
import { unmaskToolArgsDeep } from "./EgressLedgerService.js";
import { electronFetch, type MainRuntime, markAppWritten, syncNewDraftsFromDisk } from "./MainRuntime.js";
import { resolveSystemProxyActive } from "./MainRuntimeSystem.js";
import { systemCliProxy } from "./MarketplaceActions.js";
import { loadSkillContext } from "./SkillContext.js";
import type { SubagentDirectRunParams } from "./SubagentService.js";
import { taskAuthorization } from "./TaskAuthorization.js";
import { createTurnCheckpointRecorder } from "./TurnCheckpointService.js";
import { hasSessionPrivacyTainted } from "./TurnPrivacyRouter.js";
import {
  applyTaintGateToPermission,
  getActiveTaintGuard,
  isUntrustedExternalTool,
  runWithActiveTaintGuard,
  TurnTaintGuard,
} from "./TurnTaintGuard.js";
import { buildApiWorkspaceToolset } from "./WorkspaceTools.js";

const DEFAULT_PROXY_PROBE_URL = "https://example.com";

export function isSubagentProxyPacActive(pac: string): boolean {
  return Boolean(systemCliProxy(pac));
}

export async function resolveSubagentSystemProxyActive(
  targetUrl = DEFAULT_PROXY_PROBE_URL,
  options?: {
    resolveProxy?: (url: string) => Promise<string>;
    env?: NodeJS.ProcessEnv;
  }
): Promise<boolean> {
  let resolver = options?.resolveProxy ?? null;
  if (!resolver && process.versions?.electron) {
    try {
      const electronMod = await import("electron");
      const defaultSession = electronMod?.session?.defaultSession;
      if (typeof defaultSession?.resolveProxy === "function") {
        resolver = (url: string) => defaultSession.resolveProxy(url);
      }
    } catch {
      // Non-Electron runtime: fall through to environment proxy check.
    }
  }
  if (resolver) {
    try {
      const pac = await resolver(targetUrl);
      if (typeof pac === "string" && pac.trim()) {
        return isSubagentProxyPacActive(pac);
      }
    } catch {
      // Fall through to environment proxy check if Electron resolveProxy fails.
    }
  }
  const env = options?.env ?? process.env;
  return Boolean(
    env.HTTPS_PROXY?.trim() ||
      env.HTTP_PROXY?.trim() ||
      env.ALL_PROXY?.trim() ||
      env.https_proxy?.trim() ||
      env.http_proxy?.trim() ||
      env.all_proxy?.trim()
  );
}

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
  const parentPlanMode = Boolean(
    rt.sessionWorkflows?.getPlanMode(params.rootSessionId) ||
      rt.db?.getSessionPlanMode?.(params.rootSessionId)
  );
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
    allowExternalMcp: false,
    hideSavePersonalSkill: true,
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

  const inheritedTaintedSources = [
    ...(rt.subagents?.getTaintedSources?.(params.agentId) ?? []),
    ...(rt.subagents?.getTaintedSources?.(params.parentSessionId) ?? []),
    ...(rt.subagents?.getTaintedSources?.(params.rootSessionId) ?? []),
    ...(getActiveTaintGuard()?.getTaintedSources() ?? []),
    ...((params as { taintedSources?: readonly string[] }).taintedSources ?? []),
  ];
  const taintGuard = new TurnTaintGuard(inheritedTaintedSources);
  const releaseActiveTaintGuard = registerActiveTurnTaintGuard(rt, [params.agentId], taintGuard);
  const toolExecContext = new AsyncLocalStorage<{ toolName: string; isOutsideProject: boolean }>();
  const resolvedProjectRoot = resolve(params.projectRoot);
  const revision = rt.liveSessionRevision;
  const localRevision = rt.sessionRevisions?.get(params.rootSessionId);
  const current = () =>
    !params.signal.aborted &&
    rt.liveSessionRevision === revision &&
    rt.sessionRevisions?.get(params.rootSessionId) === localRevision;
  const ask = async (
    permission: import("./ExternalToolPermissions.js").ToolPermission,
    connectorSignal?: AbortSignal
  ) => {
    const cacheKey = taintGuard.isTainted() ? params.agentId : params.rootSessionId;
    return await requestDirectPermission(rt, params.rootSessionId, permission, connectorSignal, cacheKey, {
      lifecycleSignal: params.signal,
    });
  };
  const task = taskAuthorization({
    root: params.projectRoot,
    access: childAccess,
    policy: permissionPolicy,
    current,
    ask,
  });
  const anchorMessageId = (() => {
    try {
      const msgs = rt.db?.listMessages?.(params.rootSessionId) ?? [];
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i]?.role === "user") return msgs[i]!.id;
      }
    } catch {
      // ignore anchor lookup error
    }
    return null;
  })();
  const checkpointRecorder =
    rt.dataDir && typeof rt.db?.getRawDatabase === "function"
      ? createTurnCheckpointRecorder({
          db: rt.db.getRawDatabase(),
          dataDir: rt.dataDir,
          sessionId: params.rootSessionId,
          turnId: `subagent:${params.agentId}`,
          anchorMessageId,
        })
      : null;
  const rawToolset = await buildApiWorkspaceToolset({
    access: childAccess,
    current,
    sessionKey: params.agentId,
    mcpFetch: electronFetch,
    projectRoot: params.projectRoot,
    projectName: params.projectName,
    dataDir: rt.dataDir,
    draftsDir: rt.draftsDir,
    permissionPolicy,
    isCuaKillSwitchTripped: () => Boolean(rt.cuaKillSwitchTrippedSessions?.has(params.rootSessionId)),
    runtimeEnv: rt.cachedPreferences.runtimeEnv,
    resolveProxyActive: resolveSystemProxyActive,
    skills: skillContext.skills,
    cliPlugins: isRestricted ? [] : skillContext.cli,
    jobs:
      !isRestricted && rt.jobRegistry
        ? { sessionId: params.rootSessionId, registry: rt.jobRegistry }
        : undefined,
    collab,
    listMcpServers: async () => [],
    authorize: async (permission, toolSignal, reviewed) => {
      const ctx = toolExecContext.getStore();
      const targetPath = permission.file?.path;
      const isOutsideProject =
        ctx?.isOutsideProject ||
        Boolean(targetPath && !isContainedPathForPlatform(resolve(targetPath), resolvedProjectRoot));
      const gated = applyTaintGateToPermission(taintGuard, ctx?.toolName ?? "", permission, isOutsideProject);
      return await task.authorize(gated, toolSignal, reviewed);
    },
    onDraft: () => syncNewDraftsFromDisk(rt),
    onBeforeWrite: async (targetPath) => {
      if (checkpointRecorder) await checkpointRecorder.captureBeforeWrite(targetPath).catch(() => {});
    },
    onWrite: (writtenPath) => {
      task.record(writtenPath);
      markAppWritten(rt, writtenPath);
      rt.loomCore?.workspaceSaved?.(writtenPath);
    },
    signal: params.signal,
  });
  const privacyEnabled = isPrivacyModeEnabled(rt.cachedPreferences);
  const isLocalEndpoint = isLocalOnlyModelEndpoint(params.profile.baseUrl);
  const subagentIsPrivate =
    privacyEnabled &&
    (hasSessionPrivacyTainted(rt, params.rootSessionId) ||
      evaluatePrivacySignals({
        texts: [params.systemPrompt, ...params.messages.map((m) => m.content)],
        hasLocalOnlyMaterial: params.localOnly,
      }).isPrivate);
  let piiShield = subagentIsPrivate && !isLocalEndpoint ? createReversiblePiiShield() : null;
  let textUnmasker = piiShield ? piiShield.createStreamUnmasker() : null;
  const ensureSubagentShield = () => {
    if (!piiShield && !isLocalEndpoint) {
      piiShield = createReversiblePiiShield();
      textUnmasker = piiShield.createStreamUnmasker();
    }
    return piiShield;
  };

  const toolset = {
    ...rawToolset,
    executeTool: async (toolName: string, toolArgs: Record<string, unknown>, toolSignal?: AbortSignal) => {
      const actualArgs = piiShield
        ? (unmaskToolArgsDeep(piiShield, toolArgs, 0, toolName) as Record<string, unknown>)
        : toolArgs;
      const rawPathArg =
        typeof actualArgs.path === "string"
          ? actualArgs.path
          : typeof actualArgs.outputPath === "string"
            ? actualArgs.outputPath
            : typeof actualArgs.filePath === "string"
              ? actualArgs.filePath
              : "";
      const isOutsideProject = Boolean(
        rawPathArg.trim() &&
          !isContainedPathForPlatform(resolve(resolvedProjectRoot, rawPathArg), resolvedProjectRoot)
      );
      return await runWithActiveTaintGuard(taintGuard, () =>
        toolExecContext.run({ toolName, isOutsideProject }, async () => {
          const res = await rawToolset.executeTool(toolName, actualArgs, toolSignal);
          if (!res.isError && isUntrustedExternalTool(toolName)) {
            taintGuard.markTainted(toolName);
            rt.subagents?.recordTaintedSource?.(params.agentId, toolName);
          }
          if (res.outputText && !isLocalEndpoint) {
            let activeShield = piiShield;
            if (
              !activeShield &&
              privacyEnabled &&
              evaluatePrivacySignals({ texts: [res.outputText] }).isPrivate
            ) {
              activeShield = ensureSubagentShield();
            }
            if (activeShield) {
              return { ...res, outputText: activeShield.mask(res.outputText).text };
            }
          }
          return res;
        })
      );
    },
  };

  const startedAt = Date.now();
  const usageCounter = new DirectUsageCounter();
  const MAX_SUBAGENT_TOKENS = 400_000;
  try {
    const customInstructions = rt.cachedPreferences.agent?.customInstructions?.trim();
    const systemPrompt = [
      params.systemPrompt,
      ...(customInstructions
        ? [`<veloom_user_instructions>\n${customInstructions}\n</veloom_user_instructions>`]
        : []),
      ...(parentPlanMode ? [buildPlanModeSystemPrompt(true, { hasExitPlanTool: false })] : []),
      `Project workspace: ${params.projectName} (${params.projectRoot}).`,
      ...buildCollabSystemPrompts(collab),
      ...(skillContext.prompt ? [skillContext.prompt] : []),
    ]
      .filter(Boolean)
      .join("\n\n");

    const effectiveSystemPrompt = piiShield ? piiShield.mask(systemPrompt).text : systemPrompt;
    const effectiveMessages = piiShield
      ? params.messages.map((m) => ({
          ...m,
          content: m.content ? piiShield!.mask(m.content).text : m.content,
        }))
      : params.messages;
    let text = "";
    const baseRounds = rt.cachedPreferences.agent?.maxToolRounds ?? 12;
    const maxParallelToolCalls = rt.cachedPreferences.agentRuntime?.maxParallelToolCalls ?? 6;
    const subagentDeadline = AbortSignal.timeout(10 * 60 * 1000);
    const budgetAbort = new AbortController();
    const runSignal = params.signal
      ? AbortSignal.any([params.signal, subagentDeadline, budgetAbort.signal])
      : AbortSignal.any([subagentDeadline, budgetAbort.signal]);
    const result = await runApiTurn({
      profile: params.profile,
      modelId: params.modelId,
      thoughtLevel: null,
      systemPrompt: effectiveSystemPrompt,
      messages: effectiveMessages,
      tools: toolset.tools,
      getTools: toolset.getTools,
      executeTool: toolset.executeTool,
      inbox: params.inbox,
      resolveInboxItemsForModel: async (items) => {
        const formatted = formatTurnInboxItemsForModel(items);
        if (!formatted) return null;
        let activeShield = piiShield;
        if (
          !activeShield &&
          privacyEnabled &&
          !isLocalEndpoint &&
          (hasSessionPrivacyTainted(rt, params.rootSessionId) ||
            evaluatePrivacySignals({ texts: [formatted], hasLocalOnlyMaterial: params.localOnly }).isPrivate)
        ) {
          activeShield = ensureSubagentShield();
        }
        if (!activeShield) return null;
        return { role: "user", content: activeShield.mask(formatted).text };
      },
      toolDispatchBudget: baseRounds,
      maxParallelToolCalls,
      defaultToolTimeoutMs: 120_000,
      injectLatestReminder: true,
      locale: rt.cachedPreferences.locale,
      breaker: rt.backgroundLlmCircuitBreaker,
      priority: "background",
      fetchImpl: electronFetch,
      signal: runSignal,
      callbacks: {
        onTextDelta: (chunk) => {
          text += textUnmasker ? textUnmasker.push(chunk) : chunk;
        },
        onUsage: (usage) => {
          usageCounter.add(usage);
          if (usageCounter.totals.totalTokens >= MAX_SUBAGENT_TOKENS && !budgetAbort.signal.aborted) {
            budgetAbort.abort(new Error(`Subagent token budget exceeded (${MAX_SUBAGENT_TOKENS})`));
          }
        },
      },
    });
    if (textUnmasker) text += textUnmasker.flush();
    return { text, stopReason: result.stopReason };
  } finally {
    const totals = usageCounter.totals;
    if (
      rt.db?.recordUsageEvent &&
      (totals.tokensReported ||
        totals.inputTokens > 0 ||
        totals.outputTokens > 0 ||
        totals.totalTokens > 0 ||
        Object.keys(totals.costsByCurrency).length > 0)
    ) {
      try {
        const rootSession = rt.db.getSession?.(params.rootSessionId);
        if (rootSession) {
          const { costsByCurrency, costEstimated } = resolveTurnCostsByCurrency({
            modelId: params.modelId,
            protocol: params.profile.protocol,
            baseUrl: params.profile.baseUrl,
            inputTokens: totals.inputTokens,
            outputTokens: totals.outputTokens,
            thoughtTokens: totals.thoughtTokens,
            cachedTokens: totals.cachedTokens,
            costsByCurrency: totals.costsByCurrency,
          });
          rt.db.recordUsageEvent({
            sessionId: params.rootSessionId,
            projectId: rootSession.projectId ?? null,
            source: "chat",
            providerId: params.providerId,
            modelId: params.modelId,
            tokensReported: totals.tokensReported,
            inputTokens: totals.inputTokens,
            outputTokens: totals.outputTokens,
            thoughtTokens: totals.thoughtTokens,
            cachedTokens: totals.cachedTokens,
            totalTokens: totals.totalTokens,
            contextUsed: totals.maxContextUsed,
            contextSize: totals.maxContextSize,
            costsByCurrency,
            costEstimated,
            searchCount: 0,
            durationMs: Date.now() - startedAt,
            actorKind: "subagent",
          });
        }
      } catch {
        // ignore usage ledger write failure
      }
    }
    releaseActiveTaintGuard();
    await toolset.dispose().catch(() => {});
  }
}
