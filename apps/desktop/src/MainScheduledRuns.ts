import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { AcpGatewaySession, extractApiProfileId, isApiProviderId, runApiTurn } from "@veloom/acp-gateway";
import {
  assertAllowedCliProvider,
  BLOCKED_CLAUDE_POLICY_REASON,
  findBlockedConfigModel,
} from "@veloom/shared/BlockedProviders.js";
import { estimateModelCostUsd } from "@veloom/shared/ModelRegistry.js";
import { checkTurnCompletion } from "@veloom/shared/TurnCompletion.js";
import type { ScheduledTaskRecord, UsageInfo } from "@veloom/shared/Types.js";
import { OFFICE_TOOL_NAMES, openOfficeWriteApproval } from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import { dialog, shell } from "electron";
import { prepareInteractiveProviderLaunch } from "./AcpProviderLaunchRegistry.js";
import { approveScheduledExternal, type ToolPermission } from "./ExternalToolPermissions.js";
import { scopedTools } from "./LiteTools.js";
import { buildMcpServersForSession } from "./MainAcpSession.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import {
  electronFetch,
  engineSpawnEnv,
  extractAcpPromptUsage,
  type MainRuntime,
  markAppWritten,
  showDesktopNotification,
  syncNewDraftsFromDisk,
} from "./MainRuntime.js";
import { resolveSystemProxyActive } from "./MainRuntimeSystem.js";
import {
  classifyProfilePrivacyTier,
  resolveFailoverCandidates,
  runWithSamePrivacyFailover,
} from "./ModelFailoverRouter.js";
import { assertApiProfileCredentialsAvailable } from "./PluginRuntimePrerequisites.js";
import { createScheduledAcpRelayGuard } from "./ScheduledAcpRelay.js";
import { buildScheduledPrompt } from "./ScheduledContext.js";
import { openScheduledMcp } from "./ScheduledMcp.js";
import type { ScheduledRunContext } from "./Scheduler.js";
import { isBackgroundPausedByBudget } from "./SecurityRules.js";
import { isComputerUseMcpServer } from "./SessionMcpPool.js";
import { computeBudgetStatus } from "./SettingsSystemIpc.js";
import { loadSkillContext } from "./SkillContext.js";
import {
  lacksNativeAuthorization,
  nativeAuthorizationMessage,
  scheduleBlockReason,
  scheduledAcpPermission,
} from "./TaskPermissions.js";
import { acpTurnEvent, apiTurnEvents } from "./TurnEvents.js";
import { veloomLogger } from "./VeloomLogger.js";
import { isRecognizedSearchMcpServer } from "./WebSearchPolicy.js";
import { prepareTurnWebSearch } from "./WebSearchTurnRuntime.js";
import { buildApiWorkspaceToolset } from "./WorkspaceTools.js";

export async function discardCollectionCheckpoint(rt: MainRuntime, taskId: string): Promise<void> {
  try {
    const hash = createHash("sha256").update(taskId).digest("hex");
    await shell.trashItem(join(rt.dataDir, "dingtalk-collections", hash));
  } catch (error) {
    veloomLogger.warn("scheduler", "清理旧版采集缓存失败", { error });
  }
}

async function confirmScheduledExternal(
  rt: MainRuntime,
  task: ScheduledTaskRecord,
  request: ToolPermission,
  signal: AbortSignal
) {
  return approveScheduledExternal(rt.db, task.id, request, signal, async () => {
    const parent = rt.mainWindow;
    if (!parent || parent.isDestroyed() || !parent.isVisible() || parent.isMinimized()) {
      showDesktopNotification(
        "定时任务已跳过外部操作",
        `任务「${task.name}」在后台请求调用 ${request.title}，因主窗口未在前台已自动拒绝`
      );
      return "deny";
    }
    const buttons = ["取消", "授权本次执行"];
    if (request.readTrustKey) buttons.push("信任此任务以后使用该只读工具");
    const result = await dialog.showMessageBox(parent, {
      type: "question",
      title: "定时任务请求外部操作",
      message: `任务「${task.name}」请求调用 ${request.title}`,
      detail: request.readTrustKey
        ? `连接器声明此工具只读。选择信任后，此任务可再次调用该工具。\n\n${request.summary}`
        : request.summary,
      buttons,
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal,
    });
    return result.response === 1 ? "once" : result.response === 2 ? "trust" : "deny";
  });
}

export async function runScheduledTask(rt: MainRuntime, context: ScheduledRunContext): Promise<void> {
  const { task, project, run, signal, emit } = context;
  const reason = scheduleBlockReason(task);
  if (reason) throw new Error(reason);
  const runStartedAt = Date.now();
  const budgetPaused = isBackgroundPausedByBudget(computeBudgetStatus(rt));
  if (budgetPaused) {
    throw new Error("已超出设定预算上限，后台定时任务已自动暂停（可在 设置 → 用量与预算 中调整）");
  }
  const permissionPolicy = await rt.configStore.getPermissionPolicy();
  const native = !isApiProviderId(task.providerId);
  if (lacksNativeAuthorization(task)) throw new Error(nativeAuthorizationMessage);
  const prepareWorkspace = async () => {
    const options = {
      providerId: task.providerId,
      allowCommands: task.permissions.commands,
      allowExternalMcp: task.permissions.externalMcp,
      allowLoom: false,
      scheduled: true,
      native,
      hasReadSkillTool: Boolean(task.selectedSkillId),
      selectedSkillId: task.selectedSkillId ?? undefined,
    };
    const skillContext = await loadSkillContext(
      rt.configStore,
      project.path,
      task.selectedSkillId ? "/replay" : task.prompt,
      options
    );
    const scheduled = await buildScheduledPrompt(context, rt);
    const { additionalDirectories, checkCalendarAccess } = scheduled;
    const replay = task.selectedSkillId
      ? await (await import("./ScheduledReplication.js")).prepareScheduledReplay(
          rt,
          context,
          scheduled.inputs,
          scheduled.missingReferences,
          permissionPolicy
        )
      : undefined;
    const prompt = [scheduled.prompt, replay?.prompt].filter(Boolean).join("\n\n");
    const onWrite = (writtenPath: string) => {
      replay?.written(writtenPath);
      markAppWritten(rt, writtenPath);
      rt.loomCore?.workspaceSaved?.(writtenPath);
    };
    const workspace = {
      projectRoot: project.path,
      projectName: project.name,
      dataDir: rt.dataDir,
      task: replay ? { ...task, externalPaths: scheduled.approvedPaths } : task,
      permissionPolicy,
      draftsDir: rt.draftsDir,
      signal,
      skills: skillContext.skills,
      onWrite,
      onDraft: () => syncNewDraftsFromDisk(rt),
      ...replay?.workspace,
    };
    return {
      prompt,
      checkCalendarAccess,
      skillContext,
      workspace,
      onWrite,
      additionalDirectories,
      replay,
      approvedPaths: scheduled.approvedPaths,
    };
  };
  let completed = false;
  if (isApiProviderId(task.providerId)) {
    const profileId = extractApiProfileId(task.providerId);
    const allProfiles = await rt.configStore.listApiProfiles();
    const profile = allProfiles.find((item) => item.id === profileId && item.enabled);
    if (!profile) throw new Error(`未找到已启用的 API 模型配置「${profileId}」`);
    assertApiProfileCredentialsAvailable(profile, "schedule");
    const failoverCandidates = resolveFailoverCandidates({
      primaryProfile: profile,
      primaryModelId: task.modelId,
      allProfiles,
      routing: rt.cachedPreferences.modelRouting,
    });
    let usedProviderId = task.providerId;
    let usedModelId: string | null =
      task.modelId ||
      profile.defaultModel ||
      (Array.isArray(profile.models) ? profile.models[0] : null) ||
      null;
    let tokensReported = false;
    let accInput = 0;
    let accOutput = 0;
    let accThought = 0;
    let accCached = 0;
    let accTotal = 0;
    let accSearchCount = 0;
    let maxUsed = 0;
    let maxSize = 0;
    let accCostAmount = 0;
    let accCostCurrency: string | null = null;
    let usageRecorded = false;
    const captureUsage = (u: UsageInfo) => {
      tokensReported = true;
      if (u.inputTokens) accInput += u.inputTokens;
      if (u.outputTokens) accOutput += u.outputTokens;
      if (u.thoughtTokens) accThought += u.thoughtTokens;
      if (u.cachedTokens) accCached += u.cachedTokens;
      if (u.searchCount) accSearchCount += u.searchCount;
      if (u.totalTokens) accTotal += u.totalTokens;
      else if (u.used) accTotal += u.used;
      if (u.used > maxUsed) {
        maxUsed = u.used;
        maxSize = u.size;
      }
      if (
        u.cost &&
        typeof u.cost.amount === "number" &&
        Number.isFinite(u.cost.amount) &&
        u.cost.amount > 0
      ) {
        accCostAmount += u.cost.amount;
        accCostCurrency = u.cost.currency || accCostCurrency || "USD";
      }
    };
    const recordScheduleApiUsage = () => {
      if (usageRecorded) return;
      usageRecorded = true;
      const estimatedUsd =
        accCostAmount <= 0 && accInput + accOutput > 0
          ? estimateModelCostUsd(usedModelId, {
              inputTokens: accInput,
              outputTokens: accOutput,
              cachedTokens: accCached,
            })
          : null;
      const finalCost =
        accCostAmount > 0 ? accCostAmount : estimatedUsd && estimatedUsd > 0 ? estimatedUsd : null;
      const finalCurrency =
        accCostAmount > 0 ? (accCostCurrency ?? "USD") : finalCost !== null ? "USD" : null;
      try {
        rt.db.recordUsageEvent({
          sessionId: run.id,
          projectId: project.id,
          source: "schedule",
          providerId: usedProviderId,
          modelId: usedModelId,
          tokensReported,
          inputTokens: accInput,
          outputTokens: accOutput,
          thoughtTokens: accThought,
          cachedTokens: accCached,
          totalTokens: accTotal,
          contextUsed: maxUsed,
          contextSize: maxSize,
          costAmount: finalCost,
          costCurrency: finalCurrency,
          costEstimated: accCostAmount <= 0 && finalCost !== null,
          actorKind: "schedule",
          searchCount: accSearchCount,
          durationMs: Date.now() - runStartedAt,
        });
      } catch {
        // ignore ledger error
      }
    };

    const { prompt, checkCalendarAccess, skillContext, workspace, replay } = await prepareWorkspace();
    const mcpSignal = rt.extensionConnections.signal;
    const preparedWebSearch = await prepareTurnWebSearch({
      rt,
      sessionId: run.id,
      projectId: project.id,
      providerId: task.providerId,
      modelId: task.modelId,
      profile,
      scheduledTask: task,
      budgetPaused,
      displayCompliant: false,
      onGrounding: (g) => {
        accSearchCount += Math.max(0, g.searchCount);
        emit({ type: "web_grounding", sessionId: run.id, grounding: g });
      },
    });
    if (preparedWebSearch.plan.forcedSearchModelWarning && !preparedWebSearch.nativeSearchOptions().enabled) {
      throw new Error(preparedWebSearch.plan.forcedSearchModelWarning);
    }
    if (
      task.permissions.webSearch === true &&
      !preparedWebSearch.plan.allowed &&
      preparedWebSearch.plan.blockedReason
    ) {
      emit({
        type: "notice",
        sessionId: run.id,
        severity: "info",
        title: "已跳过后台联网检索",
        description: preparedWebSearch.plan.blockedReason,
      });
    }
    const toolset = await buildApiWorkspaceToolset({
      loom: rt.loomCore ? scopedTools(rt, project.id, undefined, signal) : undefined,
      mcpFetch: electronFetch,
      mcpSignal,
      ...workspace,
      runtimeEnv: rt.cachedPreferences.runtimeEnv,
      resolveProxyActive: resolveSystemProxyActive,
      webSearch: preparedWebSearch.workspaceBinding,
      listMcpServers: () => rt.configStore.listMcpServersWithAuth(task.providerId),
      confirmExternal: (request, callSignal) =>
        confirmScheduledExternal(rt, task, request, callSignal ?? signal),
      cliPlugins: skillContext.cli,
    });
    let turnStarted = false;
    try {
      if (toolset.mcpWarnings.length) {
        emit({
          type: "notice",
          sessionId: run.id,
          severity: "warning",
          title: "部分外部 MCP 未连接",
          description: toolset.mcpWarnings.join("；"),
        });
      }
      const baseCallbacks = apiTurnEvents(run.id, emit);
      turnStarted = true;
      const activeCandidates =
        failoverCandidates.length > 0
          ? failoverCandidates
          : [
              {
                profile,
                modelId:
                  task.modelId ||
                  profile.defaultModel ||
                  (Array.isArray(profile.models) ? profile.models[0] : "") ||
                  "",
                tier: classifyProfilePrivacyTier(profile),
              },
            ];
      let attemptMutated = false;
      const resetAttemptUsage = () => {
        tokensReported = false;
        accInput = 0;
        accOutput = 0;
        accThought = 0;
        accCached = 0;
        accTotal = 0;
        accSearchCount = 0;
        maxUsed = 0;
        maxSize = 0;
        accCostAmount = 0;
        accCostCurrency = null;
      };
      const outcome = await runWithSamePrivacyFailover(
        activeCandidates,
        (candidate) => {
          attemptMutated = false;
          usedProviderId = `api:${candidate.profile.id}`;
          usedModelId = candidate.modelId;
          return runApiTurn({
            profile: candidate.profile,
            modelId: candidate.modelId,
            thoughtLevel: task.thoughtLevel,
            signal,
            // The API gateway can retry or continue with tools. Revalidate before every transmission.
            fetchImpl: async (input, init) => {
              await checkCalendarAccess?.();
              return electronFetch(input, init);
            },
            breaker: rt.backgroundLlmCircuitBreaker,
            priority: "background",
            systemPrompt: [`你是 Veloom 定时任务执行器。当前项目：${project.name}`, skillContext.prompt]
              .filter(Boolean)
              .join("\n\n"),
            messages: [{ role: "user", content: prompt }],
            tools: toolset.tools,
            executeTool: async (toolName, toolArgs, toolSignal) => {
              attemptMutated = true;
              return toolset.executeTool(toolName, toolArgs, toolSignal);
            },
            nativeSearch: preparedWebSearch.nativeSearchOptions((svc) => toolset.activateFallbackSearch(svc)),
            callbacks: {
              ...baseCallbacks,
              onTextDelta: (chunk) => {
                if (chunk) attemptMutated = true;
                baseCallbacks.onTextDelta?.(chunk);
              },
              onThoughtDelta: (chunk) => {
                if (chunk) attemptMutated = true;
                baseCallbacks.onThoughtDelta?.(chunk);
              },
              onToolCall: (info) => {
                attemptMutated = true;
                baseCallbacks.onToolCall?.(info);
              },
              onUsageProgress: baseCallbacks.onUsage,
              onUsage: (u) => {
                baseCallbacks.onUsage?.(u);
                captureUsage(u);
              },
            },
          });
        },
        {
          signal,
          canFailover: () => !attemptMutated,
          onSwitch: (from, to) => {
            resetAttemptUsage();
            emit({
              type: "notice",
              sessionId: run.id,
              severity: "warning",
              title: "已切换备用模型重试",
              description: `${from.modelId} 暂时不可用，已切换至同隐私级别备用模型 ${to.modelId}。`,
            });
          },
        }
      );
      if (outcome.value.stopReason === "cancelled") throw new Error("引擎已停止执行");
      checkTurnCompletion(outcome.value.stopReason);
      completed = true;
    } finally {
      if (turnStarted || tokensReported || accCostAmount > 0) recordScheduleApiUsage();
      await toolset.dispose();
      await replay?.finish(completed);
    }
    return;
  }

  assertAllowedCliProvider({ providerId: task.providerId });
  const provider = (
    await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: false, includeAuthStatus: true })
  ).find((item) => item.id === task.providerId);
  if (provider) {
    assertAllowedCliProvider({
      providerId: provider.id,
      command: provider.launchCommand ?? provider.cliPath,
      args: provider.launchArgs,
    });
  }
  if (!provider?.ready || !provider.launchCommand) {
    if (provider?.authStatus === "needs_login") {
      throw new Error(`引擎「${provider.label}」尚未登录授权，请前往设置完成登录`);
    }
    throw new Error(`引擎「${task.providerId}」尚未就绪`);
  }
  signal.throwIfAborted();
  const {
    prompt,
    checkCalendarAccess,
    skillContext,
    workspace,
    onWrite,
    additionalDirectories,
    replay,
    approvedPaths,
  } = await prepareWorkspace();
  let lastUsage: UsageInfo | null = null;
  let promptResult: Awaited<ReturnType<AcpGatewaySession["prompt"]>> | null = null;
  let resolvedModelId: string | null = task.modelId ?? null;
  let acpPromptStarted = false;
  let authorizedReadPaths: string[] = [...approvedPaths];
  const relayGuard = createScheduledAcpRelayGuard(task.providerId);
  const baseEnv = await engineSpawnEnv(rt, provider);
  const preparedLaunch = await prepareInteractiveProviderLaunch({
    provider,
    baseEnv,
    projectPath: project.path,
  });
  signal.throwIfAborted();
  let blockedModelError: Error | null = null;
  const blockedModelAbort = new AbortController();
  const promptSignal = AbortSignal.any([signal, blockedModelAbort.signal]);
  let abortClose: Promise<void> | undefined;
  const client = new AcpGatewaySession({
    command: provider.launchCommand,
    args: preparedLaunch.args,
    cwd: project.path,
    env: preparedLaunch.env,
    onPermission: async (params) =>
      promptSignal.aborted
        ? { outcome: { outcome: "cancelled" } }
        : (relayGuard.permission(params) ??
          scheduledAcpPermission(task, project.path, params, permissionPolicy, authorizedReadPaths)),
    onEvent: (event, update) => {
      if (update) relayGuard.observe(update);
      if (event.type === "config_option_update" && findBlockedConfigModel(event.configOptions)) {
        if (!blockedModelError) blockedModelError = new Error(BLOCKED_CLAUDE_POLICY_REASON);
        blockedModelAbort.abort(blockedModelError);
        if (client.sessionId) void client.cancel().catch(() => {});
        abortClose = client.close();
        return;
      }
      if (event.type === "usage_update") lastUsage = event.usage;
      const timeline = acpTurnEvent(event, run.id);
      if (timeline) emit(timeline);
    },
  });
  let loomBridge: Awaited<ReturnType<typeof openOfficeWriteApproval>> | undefined;
  let guardedMcp: Awaited<ReturnType<typeof openScheduledMcp>> | undefined;
  let replayHost: Awaited<ReturnType<typeof buildApiWorkspaceToolset>> | undefined;
  const stop = () => {
    abortClose = client.close();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    await client.connect();
    const canRunNative = task.permissions.nativeAgent && !scheduleBlockReason(task);
    if (replay && canRunNative)
      replayHost = await buildApiWorkspaceToolset({ ...workspace, listMcpServers: async () => [] });
    if ((rt.loomCore || task.permissions.projectWrites || replay) && canRunNative) {
      loomBridge = await openOfficeWriteApproval(
        async () => false,
        onWrite,
        rt.loomCore ? scopedTools(rt, project.id, undefined, signal) : undefined,
        replay
          ? async (name, args, toolSignal) => {
              if (!replayHost || !replay.hostNames.includes(name))
                return { isError: true, outputText: "该定时任务未授权此工具" };
              return replayHost.executeTool(name, args, AbortSignal.any([promptSignal, toolSignal]));
            }
          : undefined
      );
    }
    const servers = await buildMcpServersForSession(rt, project, task, loomBridge?.endpoint, {
      loomToolsEnabled: Boolean(rt.loomCore && loomBridge),
      hostTools: replay?.hostTools,
    });
    const workspaceServer = servers[0];
    if (task.permissions.externalMcp) {
      const connectorSignal = AbortSignal.any([signal, rt.extensionConnections.signal]);
      const configs = (await rt.configStore.listMcpServersWithAuth(task.providerId)).filter(
        (server) =>
          server.enabled &&
          !isComputerUseMcpServer(server) &&
          (task.permissions.webSearch === true || !isRecognizedSearchMcpServer({ server }))
      );
      connectorSignal.throwIfAborted();
      if (configs.length) {
        guardedMcp = await openScheduledMcp(
          configs,
          join(dirname(rt.workspaceMcpScript), "relay.js"),
          connectorSignal,
          (request, callSignal) => confirmScheduledExternal(rt, task, request, callSignal ?? signal),
          electronFetch,
          {
            root: project.path,
            writable: task.permissions.projectWrites,
            dataDir: rt.dataDir,
            protectedFilePatterns: permissionPolicy.protectedFilePatterns,
            onWrite,
          }
        );
        servers.push(guardedMcp.definition);
        if (guardedMcp.warnings.length) {
          emit({
            type: "notice",
            sessionId: run.id,
            severity: "warning",
            title: "部分外部 MCP 未连接",
            description: guardedMcp.warnings.join("；"),
          });
        }
      }
    }
    const directories = [
      ...new Set([...additionalDirectories, ...skillContext.skills.map((skill) => dirname(skill.path))]),
    ];
    authorizedReadPaths = [...new Set([...directories, ...approvedPaths])];
    const created = await client.createSession({
      cwd: project.path,
      mcpServers: servers,
      additionalDirectories: directories,
    });
    if (workspaceServer) {
      const tools: string[] = ["veloom_read_document", ...(replay?.hostNames ?? [])];
      if (task.permissions.projectWrites) tools.push(...OFFICE_TOOL_NAMES);
      if (rt.loomCore && loomBridge) tools.push("veloom_loom_search", "veloom_loom_work");
      relayGuard.bind(created.sessionId, workspaceServer.name, tools);
    }
    if (guardedMcp) relayGuard.bind(created.sessionId, guardedMcp.definition.name, guardedMcp.toolNames);
    const config = await client.applySessionPreferences(task, created.configOptions);
    if (blockedModelError) throw blockedModelError;
    resolvedModelId = task.modelId || config.currentModelId || null;
    signal.throwIfAborted();
    await checkCalendarAccess?.();
    acpPromptStarted = true;
    try {
      promptResult = await client.prompt(
        [skillContext.prompt, prompt].filter(Boolean).join("\n\n"),
        promptSignal
      );
    } catch (error) {
      if (blockedModelError) throw blockedModelError;
      throw error;
    }
    if (blockedModelError) throw blockedModelError;
    if (promptResult.stopReason === "cancelled") throw new Error("引擎已停止执行");
    checkTurnCompletion(promptResult.stopReason);
    completed = true;
  } finally {
    if (acpPromptStarted || promptResult || lastUsage) {
      try {
        const extracted = extractAcpPromptUsage(promptResult ?? { stopReason: "cancelled" }, lastUsage);
        rt.db.recordUsageEvent({
          sessionId: run.id,
          projectId: project.id,
          source: "schedule",
          providerId: task.providerId,
          modelId: resolvedModelId,
          ...extracted,
          costAmount: client.sessionId ? extracted.costAmount : null,
          cumulativeCostSessionId: client.sessionId,
          durationMs: Date.now() - runStartedAt,
        });
      } catch {
        // ignore ledger error
      }
    }
    signal.removeEventListener("abort", stop);
    try {
      await (abortClose ?? client.close());
    } finally {
      await loomBridge?.close();
      await guardedMcp?.close();
      await replayHost?.dispose();
      await replay?.finish(completed);
    }
  }
}
