import { veloomLogger } from "./VeloomLogger.js";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { dialog, shell } from "electron";
import {
  AcpGatewaySession,
  extractApiProfileId,
  isApiProviderId,
  runApiTurn,
} from "../../../packages/acp-gateway/src/Index.js";
import { prepareInteractiveProviderLaunch } from "./AcpProviderLaunchRegistry.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import type { ScheduledTaskRecord, UsageInfo } from "../../../packages/shared/src/Types.js";
import { approveScheduledExternal, type ToolPermission } from "./ExternalToolPermissions.js";
import { scopedTools } from "./LiteTools.js";
import {
  OFFICE_TOOL_NAMES,
  openOfficeWriteApproval,
} from "../../../packages/workspace-mcp/src/OfficeWriteApproval.js";
import { buildMcpServersForSession } from "./MainAcpSession.js";
import {
  electronFetch,
  engineSpawnEnv,
  extractAcpPromptUsage,
  type MainRuntime,
  markAppWritten,
  showDesktopNotification,
  syncNewDraftsFromDisk,
} from "./MainRuntime.js";
import { createScheduledAcpRelayGuard } from "./ScheduledAcpRelay.js";
import { assertApiProfileCredentialsAvailable } from "./PluginRuntimePrerequisites.js";
import { buildScheduledPrompt } from "./ScheduledContext.js";
import { openScheduledMcp } from "./ScheduledMcp.js";
import type { ScheduledRunContext } from "./Scheduler.js";
import { loadSkillContext } from "./SkillContext.js";
import {
  lacksNativeAuthorization,
  nativeAuthorizationMessage,
  scheduledAcpPermission,
  scheduleBlockReason,
} from "./TaskPermissions.js";
import { acpTurnEvent, apiTurnEvents } from "./TurnEvents.js";
import { buildApiWorkspaceToolset } from "./WorkspaceTools.js";
import { isBackgroundPausedByBudget } from "./SecurityRules.js";
import { computeBudgetStatus } from "./SettingsSystemIpc.js";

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
  if (isBackgroundPausedByBudget(computeBudgetStatus(rt))) {
    throw new Error("已超出设定预算上限，后台定时任务已自动暂停（可在 设置 → 用量与预算 中调整）");
  }
  const permissionPolicy = await rt.configStore.getPermissionPolicy();
  if (isApiProviderId(task.providerId)) {
    const profileId = extractApiProfileId(task.providerId);
    const profile = (await rt.configStore.listApiProfiles()).find(
      (item) => item.id === profileId && item.enabled
    );
    if (!profile) throw new Error(`未找到已启用的 API 模型配置「${profileId}」`);
    assertApiProfileCredentialsAvailable(profile, "schedule");
    let tokensReported = false;
    let accInput = 0;
    let accOutput = 0;
    let accThought = 0;
    let accCached = 0;
    let accTotal = 0;
    let maxUsed = 0;
    let maxSize = 0;
    let accCostAmount = 0;
    let accCostCurrency: string | null = null;
    const captureUsage = (u: UsageInfo) => {
      tokensReported = true;
      if (u.inputTokens) accInput += u.inputTokens;
      if (u.outputTokens) accOutput += u.outputTokens;
      if (u.thoughtTokens) accThought += u.thoughtTokens;
      if (u.cachedTokens) accCached += u.cachedTokens;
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
      try {
        rt.db.recordUsageEvent({
          sessionId: run.id,
          projectId: project.id,
          source: "schedule",
          providerId: task.providerId,
          modelId: task.modelId || profile.defaultModel || profile.models[0] || null,
          tokensReported,
          inputTokens: accInput,
          outputTokens: accOutput,
          thoughtTokens: accThought,
          cachedTokens: accCached,
          totalTokens: accTotal,
          contextUsed: maxUsed,
          contextSize: maxSize,
          costAmount: accCostAmount > 0 ? accCostAmount : null,
          costCurrency: accCostAmount > 0 ? (accCostCurrency ?? "USD") : null,
          durationMs: Date.now() - runStartedAt,
        });
      } catch {
        // ignore ledger error
      }
    };

    const isPersonalProject = await (async () => {
      try {
        const ov = await rt.loomCore?.overview?.();
        return Boolean(ov?.options?.selection?.personalProjectIds?.includes(project.id));
      } catch {
        return false;
      }
    })();
    const workCalendarFeeds = isPersonalProject
      ? []
      : (await rt.configStore.listCalendarFeeds()).filter(
          (feed) => feed.enabled && (feed.domainScope ?? "work") === "work"
        );
    const { prompt } = await buildScheduledPrompt(context, { calendarFeeds: workCalendarFeeds, signal });
    const skillContext = await loadSkillContext(rt.configStore, project.path, task.prompt, {
      allowCommands: task.permissions.commands,
      allowExternalMcp: task.permissions.externalMcp,
      allowLoom: false,
    });
    const toolset = await buildApiWorkspaceToolset({
      loom: rt.loomCore ? scopedTools(rt, project.id, undefined, signal) : undefined,
      mcpFetch: electronFetch,
      mcpSignal: rt.extensionConnections.signal,
      projectRoot: project.path,
      projectName: project.name,
      dataDir: rt.dataDir,
      task,
      permissionPolicy,
      runtimeEnv: rt.cachedPreferences.runtimeEnv,
      draftsDir: rt.draftsDir,
      signal,
      listMcpServers: () => rt.configStore.listMcpServersWithAuth(),
      confirmExternal: (request, callSignal) =>
        confirmScheduledExternal(rt, task, request, callSignal ?? signal),
      skills: skillContext.skills,
      onDraft: () => syncNewDraftsFromDisk(rt),
      onWrite: (writtenPath) => {
        markAppWritten(rt, writtenPath);
        rt.loomCore?.workspaceSaved?.(writtenPath);
      },
    });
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
      const result = await runApiTurn({
        profile,
        modelId: task.modelId,
        thoughtLevel: task.thoughtLevel,
        signal,
        fetchImpl: electronFetch,
        breaker: rt.llmCircuitBreaker,
        systemPrompt: [`你是 Veloom 定时任务执行器。当前项目：${project.name}`, skillContext.prompt]
          .filter(Boolean)
          .join("\n\n"),
        messages: [{ role: "user", content: prompt }],
        tools: toolset.tools,
        executeTool: toolset.executeTool,
        callbacks: {
          ...baseCallbacks,
          onUsageProgress: baseCallbacks.onUsage,
          onUsage: (u) => {
            baseCallbacks.onUsage?.(u);
            captureUsage(u);
          },
        },
      });
      if (result.stopReason === "cancelled") throw new Error("引擎已停止执行");
      recordScheduleApiUsage();
    } finally {
      await toolset.dispose();
    }
    return;
  }

  if (lacksNativeAuthorization(task)) throw new Error(nativeAuthorizationMessage);
  const isPersonalProject = await (async () => {
    try {
      const ov = await rt.loomCore?.overview?.();
      return Boolean(ov?.options?.selection?.personalProjectIds?.includes(project.id));
    } catch {
      return false;
    }
  })();
  const workCalendarFeeds = isPersonalProject
    ? []
    : (await rt.configStore.listCalendarFeeds()).filter(
        (feed) => feed.enabled && (feed.domainScope ?? "work") === "work"
      );
  const { prompt, additionalDirectories } = await buildScheduledPrompt(context, {
    calendarFeeds: workCalendarFeeds,
    signal,
  });
  const provider = (
    await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: false, includeAuthStatus: true })
  ).find((item) => item.id === task.providerId);
  if (!provider?.ready || !provider.launchCommand) {
    if (provider?.authStatus === "needs_login") {
      throw new Error(`引擎「${provider.label}」尚未登录授权，请前往设置完成登录`);
    }
    throw new Error(`引擎「${task.providerId}」尚未就绪`);
  }
  signal.throwIfAborted();
  let lastUsage: UsageInfo | null = null;
  const relayGuard = createScheduledAcpRelayGuard(task.providerId);
  const baseEnv = await engineSpawnEnv(rt, provider);
  const preparedLaunch = await prepareInteractiveProviderLaunch({
    provider,
    baseEnv,
    projectPath: project.path,
  });
  const client = new AcpGatewaySession({
    command: provider.launchCommand,
    args: preparedLaunch.args,
    cwd: project.path,
    env: preparedLaunch.env,
    onPermission: async (params) =>
      signal.aborted
        ? { outcome: { outcome: "cancelled" } }
        : (relayGuard.permission(params) ??
          scheduledAcpPermission(task, project.path, params, permissionPolicy)),
    onEvent: (event, update) => {
      if (update) relayGuard.observe(update);
      if (event.type === "usage_update") lastUsage = event.usage;
      const timeline = acpTurnEvent(event, run.id);
      if (timeline) emit(timeline);
    },
  });
  let loomBridge: Awaited<ReturnType<typeof openOfficeWriteApproval>> | undefined;
  let guardedMcp: Awaited<ReturnType<typeof openScheduledMcp>> | undefined;
  let abortClose: Promise<void> | undefined;
  const stop = () => {
    abortClose = client.close();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    await client.connect();
    if (rt.loomCore && task.permissions.nativeAgent && !scheduleBlockReason(task)) {
      loomBridge = await openOfficeWriteApproval(
        async () => false,
        undefined,
        scopedTools(rt, project.id, undefined, signal)
      );
    }
    const servers = await buildMcpServersForSession(rt, project, task, undefined, loomBridge?.endpoint);
    const workspaceServer = servers[0];
    if (task.permissions.externalMcp) {
      const connectorSignal = AbortSignal.any([signal, rt.extensionConnections.signal]);
      const configs = (await rt.configStore.listMcpServersWithAuth()).filter((server) => server.enabled);
      connectorSignal.throwIfAborted();
      if (configs.length) {
        guardedMcp = await openScheduledMcp(
          configs,
          join(dirname(rt.workspaceMcpScript), "relay.js"),
          connectorSignal,
          (request, callSignal) => confirmScheduledExternal(rt, task, request, callSignal ?? signal),
          electronFetch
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
    const skillContext = await loadSkillContext(rt.configStore, project.path, task.prompt, {
      allowCommands: task.permissions.commands,
      allowExternalMcp: task.permissions.externalMcp,
      allowLoom: false,
      native: true,
    });
    const directories = [
      ...new Set([...additionalDirectories, ...skillContext.skills.map((skill) => dirname(skill.path))]),
    ];
    const created = await client.createSession({
      cwd: project.path,
      mcpServers: servers,
      additionalDirectories: directories,
    });
    if (workspaceServer) {
      const tools: string[] = [];
      if (task.permissions.projectWrites) tools.push(...OFFICE_TOOL_NAMES);
      if (loomBridge) tools.push("veloom_loom_search", "veloom_loom_work");
      relayGuard.bind(created.sessionId, workspaceServer.name, tools);
    }
    if (guardedMcp) relayGuard.bind(created.sessionId, guardedMcp.definition.name, guardedMcp.toolNames);
    const config = await client.applySessionPreferences(task, created.configOptions);
    signal.throwIfAborted();
    const result = await client.prompt([skillContext.prompt, prompt].filter(Boolean).join("\n\n"));
    if (result.stopReason === "cancelled") throw new Error("引擎已停止执行");
    try {
      const extracted = extractAcpPromptUsage(result, lastUsage);
      rt.db.recordUsageEvent({
        sessionId: run.id,
        projectId: project.id,
        source: "schedule",
        providerId: task.providerId,
        modelId: task.modelId || config.currentModelId || null,
        ...extracted,
        costAmount: client.sessionId ? extracted.costAmount : null,
        cumulativeCostSessionId: client.sessionId,
        durationMs: Date.now() - runStartedAt,
      });
    } catch {
      // ignore ledger error
    }
  } finally {
    signal.removeEventListener("abort", stop);
    try {
      await (abortClose ?? client.close());
    } finally {
      await loomBridge?.close();
      await guardedMcp?.close();
    }
  }
}
