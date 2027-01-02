import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AcpGatewaySession, extractApiProfileId, isApiProviderId, runApiTurn } from "@veloom/acp-gateway";
import {
  assertAllowedCliProvider,
  BLOCKED_CLAUDE_POLICY_REASON,
  findBlockedConfigModel,
} from "@veloom/shared/BlockedProviders.js";
import { resolveModelThoughtLevels } from "@veloom/shared/ModelRegistry.js";
import { isLocalOnlyModelEndpoint } from "@veloom/shared/PrivacyRouting.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { checkTurnCompletion } from "@veloom/shared/TurnCompletion.js";
import type { ScheduledTaskRecord, UsageInfo } from "@veloom/shared/Types.js";
import { OFFICE_TOOL_NAMES, openOfficeWriteApproval } from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import { dialog, shell } from "electron";
import { createAcpToolCallTracker } from "./AcpToolCallTracker.js";
import { resolveTurnCostsByCurrency } from "./DirectUsageCounter.js";
import { createDynamicToolPiiShield } from "./EgressLedgerService.js";
import { approveScheduledExternal, type ToolPermission } from "./ExternalToolPermissions.js";
import { scopedTools } from "./LiteTools.js";
import { buildMcpServersForSession } from "./MainAcpSession.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import {
  electronFetch,
  extractAcpPromptUsage,
  type MainRuntime,
  markAppWritten,
  showDesktopNotification,
  syncNewDraftsFromDisk,
} from "./MainRuntime.js";
import { prepareScopedAcpProviderLaunch } from "./MainRuntimeEnv.js";
import { resolveSystemProxyActive } from "./MainRuntimeSystem.js";
import {
  classifyProfilePrivacyTier,
  resolveFailoverCandidates,
  runWithSamePrivacyFailover,
} from "./ModelFailoverRouter.js";
import { resolveTurnOfficeConnectorScope } from "./OfficeConnectorTools.js";
import { assertApiProfileCredentialsAvailable } from "./PluginRuntimePrerequisites.js";
import { replicationPythonArgs } from "./ReplicationPrompt.js";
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
import { resolveChatTurnPrivacyDecision } from "./TurnPrivacyRouter.js";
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
      if (rt.cachedPreferences.notifications?.scheduleCompleted !== false) {
        showDesktopNotification(
          "定时任务已跳过外部操作",
          `任务「${task.name}」在后台请求调用 ${request.title}，因主窗口未在前台已自动拒绝`
        );
      }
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
  const { project, run, signal } = context;
  let { task } = context;
  const reason = scheduleBlockReason(task);
  if (reason) throw new Error(reason);
  const runStartedAt = Date.now();
  const budgetPaused = isBackgroundPausedByBudget(computeBudgetStatus(rt));
  if (budgetPaused) {
    throw new Error("已超出设定预算上限，后台定时任务已自动暂停（可在 设置 → 用量与预算 中调整）");
  }
  const permissionPolicy = await rt.configStore.getPermissionPolicy();
  if (lacksNativeAuthorization(task)) throw new Error(nativeAuthorizationMessage);
  const allProfiles = await rt.configStore.listApiProfiles();
  const scheduled = await buildScheduledPrompt(context, rt);
  const { checkCalendarAccess } = scheduled;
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

  const currentProfile = isApiProviderId(task.providerId)
    ? (allProfiles.find((p) => p.id === extractApiProfileId(task.providerId) && p.enabled) ?? null)
    : null;
  const acpProviders = await import("./MainIpcCliAgents.js")
    .then((m) => m.detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true }))
    .catch(() => []);
  const privacy = await resolveChatTurnPrivacyDecision({
    rt,
    sessionId: run.id,
    projectId: project.id,
    currentProviderId: task.providerId,
    currentProfile,
    currentModelId: task.modelId,
    profiles: allProfiles,
    acpProviders,
    text: prompt,
    attachments: scheduled.privacyInputs,
    attachedPaths: scheduled.privacyPaths,
    protectedFilePatterns: permissionPolicy.protectedFilePatterns,
  });
  if (privacy.unavailableError) throw new Error(privacy.unavailableError);
  let target = privacy.targetOverride;
  let forceApiPiiShield = false;
  if (target) {
    const candidateTask = {
      ...task,
      providerId: target.providerId,
      modelId: target.modelId,
      thoughtLevel: target.thoughtLevel,
    };
    if (isApiProviderId(task.providerId) && lacksNativeAuthorization(candidateTask)) {
      // Scheduled task was explicitly configured for Direct API (`nativeAgent === false`),
      // while the user's global privacy target is an ACP CLI agent.
      if (privacy.hasLocalOnlyMaterial && !isLocalOnlyModelEndpoint(currentProfile?.baseUrl)) {
        throw new Error(
          "该仅本机项目触发定时任务，但当前配置的隐私模型为未在任务中授权的 ACP 本机引擎；请在任务权限中勾选允许 ACP 本机引擎或配置本机 API 隐私模型。"
        );
      }
      target = null;
      forceApiPiiShield = !isLocalOnlyModelEndpoint(currentProfile?.baseUrl);
    } else {
      task = candidateTask;
      if (lacksNativeAuthorization(task)) throw new Error(nativeAuthorizationMessage);
    }
  }
  const native = !isApiProviderId(task.providerId);
  const isScheduledCloudModel =
    native || !isLocalOnlyModelEndpoint((target?.profile ?? currentProfile)?.baseUrl);
  const shouldBlockScheduledCloudImages = () =>
    isScheduledCloudModel &&
    Boolean(privacy.enablePiiShield || forceApiPiiShield || privacy.hasLocalOnlyMaterial || shield.shield);
  const shield = createDynamicToolPiiShield({
    initialEnabled: privacy.enablePiiShield || forceApiPiiShield,
    privacyModeEnabled: privacy.privacyModeEnabled,
    isCloudModel: isScheduledCloudModel,
    extraVettedToolNames: new Set(["veloom_ask_user", "veloom_present_files"]),
  });
  const mask = (text: string) => shield.shield?.mask(text).text ?? text;
  const emit: ScheduledRunContext["emit"] = (event) => {
    if (event.type === "text_delta") {
      const text = shield.pushStream(event.text);
      if (text) context.emit({ ...event, text });
    } else context.emit(event);
  };
  const flush = () => {
    const text = shield.flushStream();
    if (text) context.emit({ type: "text_delta", sessionId: run.id, text });
  };
  const guardedTool = async (
    tools: Awaited<ReturnType<typeof buildApiWorkspaceToolset>>,
    name: string,
    args: Record<string, unknown>,
    abort?: AbortSignal
  ) => {
    const actual =
      name === "veloom_run_python"
        ? replicationPythonArgs(args, replay?.workspace.capabilities?.pythonInputPaths, shield.shield)
        : shield.unmaskArgsForTool(name, args);
    const result = await tools.executeTool(name, actual, abort);
    const maskedOut = shield.maskToolOutput(result.outputText);
    if (shouldBlockScheduledCloudImages() && result.images?.length) {
      const note = `[隐私保护：已拦截 ${result.images.length} 张定时任务未脱敏原图发往云端模型]`;
      return {
        ...result,
        images: undefined,
        outputText: [maskedOut, note].filter(Boolean).join("\n\n"),
      };
    }
    return { ...result, outputText: maskedOut };
  };
  const prepareWorkspace = async () => {
    const options = {
      providerId: task.providerId,
      allowCommands: task.permissions.commands,
      allowExternalMcp: task.permissions.externalMcp,
      allowLoom: false,
      scheduled: true,
      native,
      hasReadSkillTool: true,
      selectedSkillId: task.selectedSkillId ?? undefined,
    };
    const skillContext = await loadSkillContext(
      rt.configStore,
      project.path,
      task.selectedSkillId ? "/replay" : task.prompt,
      options
    );
    const onWrite = (writtenPath: string) => {
      replay?.written(writtenPath);
      markAppWritten(rt, writtenPath);
      rt.loomCore?.workspaceSaved?.(writtenPath);
    };
    const connectorAllowed = Boolean(task.permissions.externalMcp || task.selectedSkillId);
    const scheduledLocalOnly = Boolean(
      privacy.hasLocalOnlyMaterial || privacy.enablePiiShield || forceApiPiiShield
    );
    const connectorScope =
      connectorAllowed && !scheduledLocalOnly
        ? await resolveTurnOfficeConnectorScope(rt, {
            sessionKey: run.id,
            projectId: project.id,
          })
        : undefined;
    const workspace = {
      projectRoot: project.path,
      projectName: project.name,
      dataDir: rt.dataDir,
      task: replay ? { ...task, externalPaths: scheduled.approvedPaths } : task,
      permissionPolicy,
      draftsDir: rt.draftsDir,
      signal,
      skills: skillContext.skills,
      skillStore: rt.configStore,
      onWrite,
      onDraft: () => syncNewDraftsFromDisk(rt),
      ...replay?.workspace,
      capabilities: {
        ...replay?.workspace?.capabilities,
        ...(connectorScope
          ? {
              officeConnectorRt: {
                configStore: rt.configStore,
                mailOAuth: rt.mailOAuth,
                scope: connectorScope,
              },
            }
          : {}),
      },
    };
    return { skillContext, workspace, onWrite, approvedPaths: scheduled.approvedPaths };
  };
  let completed = false;
  if (isApiProviderId(task.providerId)) {
    const profileId = extractApiProfileId(task.providerId);
    const profile = allProfiles.find((item) => item.id === profileId && item.enabled);
    if (!profile) throw new Error(`未找到已启用的 API 模型配置「${profileId}」`);
    assertApiProfileCredentialsAvailable(profile, "schedule");
    const failoverCandidates = resolveFailoverCandidates({
      primaryProfile: profile,
      primaryModelId: task.modelId,
      allProfiles,
      // Never allow privacy-routed or private scheduled tasks to fall back to general cloud chains.
      routing: target || privacy.triggered ? null : rt.cachedPreferences.modelRouting,
    });
    const primaryModelId =
      task.modelId ||
      profile.defaultModel ||
      (Array.isArray(profile.models) ? profile.models[0] : null) ||
      null;
    let usedProviderId = task.providerId;
    let usedProfile = profile;
    let usedModelId: string | null = primaryModelId;
    let tokensReported = false;
    let accInput = 0;
    let accOutput = 0;
    let accThought = 0;
    let accCached = 0;
    let accTotal = 0;
    let accSearchCount = 0;
    let maxUsed = 0;
    let maxSize = 0;
    let accCostsByCurrency: Record<string, number> = {};
    let accSearchCostAmount = 0;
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
      const currency = u.cost?.currency?.toUpperCase();
      let recordedUpstreamUsd = false;
      if (
        u.cost &&
        currency &&
        /^[A-Z]{3}$/.test(currency) &&
        Number.isFinite(u.cost.amount) &&
        u.cost.amount > 0
      ) {
        accCostsByCurrency[currency] = (accCostsByCurrency[currency] ?? 0) + u.cost.amount;
        if (currency === "USD") recordedUpstreamUsd = true;
      }
      if (
        typeof u.searchCostAmount === "number" &&
        Number.isFinite(u.searchCostAmount) &&
        u.searchCostAmount > 0 &&
        !(recordedUpstreamUsd && u.cost && Math.abs(u.cost.amount - u.searchCostAmount) < 1e-9)
      ) {
        accSearchCostAmount += u.searchCostAmount;
      }
    };
    const recordScheduleApiUsage = () => {
      if (usageRecorded) return;
      usageRecorded = true;
      const { costsByCurrency, costEstimated } = resolveTurnCostsByCurrency({
        modelId: usedModelId,
        protocol: usedProfile.protocol,
        baseUrl: usedProfile.baseUrl,
        inputTokens: accInput,
        outputTokens: accOutput,
        thoughtTokens: accThought,
        cachedTokens: accCached,
        searchCount: accSearchCount,
        costsByCurrency: accCostsByCurrency,
        searchCostAmount: accSearchCostAmount,
      });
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
          costsByCurrency,
          costEstimated,
          actorKind: "schedule",
          searchCount: accSearchCount,
          durationMs: Date.now() - runStartedAt,
        });
      } catch {
        // ignore ledger error
      }
    };

    const { skillContext, workspace } = await prepareWorkspace();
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
        accCostsByCurrency = {};
        accSearchCostAmount = 0;
      };
      const outcome = await runWithSamePrivacyFailover(
        activeCandidates,
        async (candidate) => {
          attemptMutated = false;
          usedProviderId = `api:${candidate.profile.id}`;
          usedProfile = candidate.profile;
          usedModelId = candidate.modelId;
          const isPrimaryCandidate =
            candidate.profile.id === profile.id && candidate.modelId === primaryModelId;
          const candidateWebSearch = isPrimaryCandidate
            ? preparedWebSearch
            : await prepareTurnWebSearch({
                rt,
                sessionId: run.id,
                projectId: project.id,
                providerId: usedProviderId,
                modelId: candidate.modelId,
                profile: candidate.profile,
                scheduledTask: task,
                budgetPaused,
                displayCompliant: false,
                onGrounding: (g) => {
                  accSearchCount += Math.max(0, g.searchCount);
                  emit({ type: "web_grounding", sessionId: run.id, grounding: g });
                },
              });
          const supportedLevels =
            candidate.profile.thoughtLevels && candidate.profile.thoughtLevels.length > 0
              ? candidate.profile.thoughtLevels
              : resolveModelThoughtLevels(candidate.modelId, candidate.profile.protocol);
          const candidateThoughtLevel =
            task.thoughtLevel && supportedLevels.length > 0
              ? supportedLevels.some((lvl) => lvl.toLowerCase() === task.thoughtLevel!.toLowerCase())
                ? task.thoughtLevel
                : null
              : isPrimaryCandidate
                ? task.thoughtLevel
                : null;
          return runApiTurn({
            profile: candidate.profile,
            modelId: candidate.modelId,
            thoughtLevel: candidateThoughtLevel,
            toolDispatchBudget: rt.cachedPreferences.agent?.maxToolRounds ?? 12,
            maxParallelToolCalls: rt.cachedPreferences.agentRuntime?.maxParallelToolCalls ?? 6,
            locale: rt.cachedPreferences.locale,
            signal,
            // The API gateway can retry or continue with tools. Revalidate before every transmission.
            fetchImpl: async (input, init) => {
              await checkCalendarAccess?.();
              return electronFetch(input, init);
            },
            breaker: rt.backgroundLlmCircuitBreaker,
            priority: "background",
            systemPrompt: mask(
              [
                `你是 Veloom 定时任务执行器。当前项目：${project.name}`,
                rt.cachedPreferences.agent?.customInstructions?.trim()
                  ? `<veloom_user_instructions>\n${rt.cachedPreferences.agent.customInstructions.trim()}\n</veloom_user_instructions>`
                  : "",
                skillContext.prompt,
              ]
                .filter(Boolean)
                .join("\n\n")
            ),
            messages: [{ role: "user", content: mask(prompt) }],
            tools: toolset.tools,
            executeTool: async (toolName, toolArgs, toolSignal) => {
              attemptMutated = true;
              return guardedTool(toolset, toolName, toolArgs, toolSignal);
            },
            nativeSearch: candidateWebSearch.nativeSearchOptions((svc) =>
              toolset.activateFallbackSearch(svc)
            ),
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
              onWebGrounding: (g) => {
                attemptMutated = true;
                accSearchCount += Math.max(0, g.searchCount);
                baseCallbacks.onWebGrounding?.(g);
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
      flush();
      if (
        turnStarted ||
        tokensReported ||
        Object.keys(accCostsByCurrency).length > 0 ||
        accSearchCostAmount > 0
      )
        recordScheduleApiUsage();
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
  const { skillContext, workspace, onWrite, approvedPaths } = await prepareWorkspace();
  let lastUsage: UsageInfo | null = null;
  let promptResult: Awaited<ReturnType<AcpGatewaySession["prompt"]>> | null = null;
  let resolvedModelId: string | null = task.modelId ?? null;
  let acpPromptStarted = false;
  const hostNames = replay?.hostNames ?? (skillContext.skills.length ? ["veloom_read_skill"] : []);
  const relayGuard = createScheduledAcpRelayGuard(task.providerId);
  const toolTracker = createAcpToolCallTracker();
  const preparedLaunch = await prepareScopedAcpProviderLaunch(rt, provider, project.path, true);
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
    onPermission: async (params) => {
      if (promptSignal.aborted) return { outcome: { outcome: "cancelled" } };
      const enriched = toolTracker.enrichPermissionRequest(params);
      return (
        relayGuard.permission(enriched.params) ??
        scheduledAcpPermission(task, project.path, enriched.params, permissionPolicy, approvedPaths, {
          dataDir: rt.dataDir,
          changedPaths: enriched.changedPaths,
        })
      );
    },
    onEvent: (event, update) => {
      if (update) {
        relayGuard.observe(update);
        toolTracker.observe(update);
      }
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
  let workspaceHost: Awaited<ReturnType<typeof buildApiWorkspaceToolset>> | undefined;
  let scheduledAuthFile: string | undefined;
  const stop = () => {
    abortClose = client.close();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    await client.connect();
    const canRunNative = task.permissions.nativeAgent && !scheduleBlockReason(task);
    if (hostNames.length && canRunNative)
      workspaceHost = await buildApiWorkspaceToolset({ ...workspace, listMcpServers: async () => [] });
    if ((rt.loomCore || task.permissions.projectWrites || hostNames.length) && canRunNative) {
      const rawLoom = rt.loomCore ? scopedTools(rt, project.id, undefined, signal) : undefined;
      loomBridge = await openOfficeWriteApproval(
        async () => false,
        onWrite,
        rawLoom
          ? async (name, query) => {
              const cleanQuery = shield.shield ? shield.shield.unmask(query) : query;
              const ans = await rawLoom(name, cleanQuery);
              return shield.maskToolOutput(ans);
            }
          : undefined,
        hostNames.length
          ? async (name, args, toolSignal) => {
              if (!workspaceHost || !hostNames.includes(name))
                return { isError: true, outputText: "该定时任务未授权此工具" };
              return guardedTool(workspaceHost, name, args, AbortSignal.any([promptSignal, toolSignal]));
            }
          : undefined,
        undefined,
        async (shieldReq) => {
          if (shieldReq.op === "mask_output") {
            return {
              text: shield.maskToolOutput(shieldReq.text),
              shieldActive: Boolean(shield.shield),
              blockRawCloudImages: shouldBlockScheduledCloudImages(),
            };
          }
          const cleanArgs =
            shield.shield &&
            shieldReq.args &&
            typeof shieldReq.args === "object" &&
            !Array.isArray(shieldReq.args)
              ? shield.unmaskArgsForTool(
                  shieldReq.tool || "veloom_generate_docx",
                  shieldReq.args as Record<string, unknown>
                )
              : shieldReq.args;
          return {
            args: cleanArgs,
            shieldActive: Boolean(shield.shield),
            blockRawCloudImages: shouldBlockScheduledCloudImages(),
          };
        }
      );
    }
    if (approvedPaths.length > 0 || privacy.enablePiiShield || privacy.hasLocalOnlyMaterial) {
      const runtimeDir = join(rt.dataDir, "runtime");
      await mkdir(runtimeDir, { recursive: true });
      scheduledAuthFile = join(runtimeDir, `sched-auth-${run.id}-${randomUUID()}.json`);
      await writeFile(
        scheduledAuthFile,
        JSON.stringify({
          turnId: run.id,
          paths: [...approvedPaths],
          privacyShield: privacy.enablePiiShield,
          blockRawCloudImages: shouldBlockScheduledCloudImages(),
        }),
        { encoding: "utf8", mode: 0o600 }
      );
    }
    const servers = await buildMcpServersForSession(rt, project, task, loomBridge?.endpoint, {
      loomToolsEnabled: Boolean(rt.loomCore && loomBridge),
      hostTools: replay?.hostTools ?? (hostNames.length ? "skill" : ""),
      ...(scheduledAuthFile ? { authorizationFile: scheduledAuthFile } : {}),
    });
    const workspaceServer = servers[0];
    const isOfflineLocalChartsServer = (s: { id: string }) =>
      s.id === "plugin:veloom.tool.charts:charts" || s.id.endsWith(":charts");
    const connectorSignal = AbortSignal.any([signal, rt.extensionConnections.signal]);
    const allMcpServers =
      typeof rt.configStore.listMcpServersWithAuth === "function"
        ? await rt.configStore.listMcpServersWithAuth(task.providerId)
        : [];
    const configs = allMcpServers.filter(
      (server) =>
        server.enabled &&
        !isComputerUseMcpServer(server) &&
        (isOfflineLocalChartsServer(server) ||
          (task.permissions.externalMcp &&
            (task.permissions.webSearch === true || !isRecognizedSearchMcpServer({ server }))))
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
        },
        {
          blockRawCloudImages: shouldBlockScheduledCloudImages,
          maskToolOutput: (t) => shield.maskToolOutput(t),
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
    // Native additionalDirectories can grant write access. Keep references in the read policy only.
    const created = await client.createSession({
      cwd: project.path,
      mcpServers: servers,
    });
    if (workspaceServer) {
      const tools: string[] = ["veloom_read_document", ...hostNames];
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
        mask(
          [
            rt.cachedPreferences.agent?.customInstructions?.trim()
              ? `<veloom_user_instructions>\n${rt.cachedPreferences.agent.customInstructions.trim()}\n</veloom_user_instructions>`
              : "",
            skillContext.prompt,
            prompt,
          ]
            .filter(Boolean)
            .join("\n\n")
        ),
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
    flush();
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
      await workspaceHost?.dispose();
      await replay?.finish(completed);
      if (scheduledAuthFile) await moveToSystemTrash(scheduledAuthFile).catch(() => {});
    }
  }
}
