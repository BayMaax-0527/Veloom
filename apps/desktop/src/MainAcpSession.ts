import { randomUUID } from "node:crypto";
import { dirname, relative } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import {
  AcpGatewaySession,
  buildApiProviderConfigState,
  extractApiProfileId,
  extractProviderConfigState,
  isApiProviderId,
} from "../../../packages/acp-gateway/src/Index.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { projectCanvasFile } from "../../../packages/shared/src/CanvasState.js";
import { GLOBAL_LOOM_ID } from "../../../packages/shared/src/LoomTypes.js";
import { resolvedMcpHttpMode } from "../../../packages/shared/src/PluginMarketplaceTypes.js";
import { resolveProjectPath } from "../../../packages/shared/src/ProjectFiles.js";
import { applyStreamEventToBlocks } from "../../../packages/shared/src/Timeline.js";
import type {
  McpServerConfig,
  PermissionRequestPayload,
  ProviderConfigState,
  ProviderId,
  ScheduledTaskRecord,
} from "../../../packages/shared/src/Types.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { openOfficeWriteApproval, OFFICE_TOOL_NAMES } from "../../../packages/workspace-mcp/src/OfficeWriteApproval.js";
import { createScheduledAcpRelayGuard } from "./ScheduledAcpRelay.js";
import { nativeMcpHeaderKey } from "./MarketplaceActions.js";
import {
  closeLiveSession,
  emitStage,
  emptyProviderConfig,
  engineSpawnEnv,
  findActiveRunningTool,
  type LiveSessionEntry,
  type MainRuntime,
  sendEvent,
  showDesktopNotification,
  syncNewDraftsFromDisk,
} from "./MainRuntime.js";
import { acpTurnEvent } from "./TurnEvents.js";
import { sendAppNavigate } from "./MainWindow.js";
import {
  evaluateShellCommandPolicy,
  isPathInsideTrustedExternalDirs,
  isProtectedSensitiveFile,
} from "./SecurityRules.js";

function summarizePermission(params: acp.RequestPermissionRequest): { title: string; kind: string; summary: string } {
  const tc = params.toolCall;
  const title = tc?.title || tc?.kind || "执行操作";
  const kind = tc?.kind || "other";
  if (title.includes("veloom_get_canvas_selection")) {
    return { title: "读取当前工作台选区", kind, summary: "允许 AI 读取你在 Veloom 中打开的文件与选中段落。" };
  }
  if (title.includes("veloom_propose_mindmap_edit")) {
    return {
      title: "提交思维导图修订建议",
      kind,
      summary: "允许 AI 向当前思维导图提交结构化修订草稿（需你在画布中勾选确认才会写入）。",
    };
  }
  if (title.includes("veloom_propose_edit")) {
    return { title: "提交修订草稿", kind, summary: "允许 AI 向 Veloom 提交待审修订草稿（不会直接覆盖原文件）。" };
  }
  if (kind === "edit" || kind === "delete" || kind === "move") {
    return { title, kind, summary: "AI 请求修改、移动或删除本地文件，请确认是否放行。" };
  }
  if (kind === "execute") {
    return { title, kind, summary: "AI 请求在项目目录内执行命令或工具，请确认是否放行。" };
  }
  return { title, kind, summary: `AI 请求执行「${title}」，请确认是否允许。` };
}

function getPermissionKey(params: acp.RequestPermissionRequest): string {
  const kind = params.toolCall?.kind || "other";
  const title = (params.toolCall?.title || "").trim();
  return JSON.stringify([kind, title, params.toolCall.locations ?? [], params.toolCall.rawInput ?? null]);
}

function pickAllowOption(options: acp.PermissionOption[]): acp.PermissionOption | undefined {
  return (
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always") ??
    options.find((o) => String(o.kind).toLowerCase().startsWith("allow"))
  );
}

export async function requestDirectPermission(
  rt: MainRuntime,
  sessionId: string,
  params: ToolPermission,
  connectorSignal?: AbortSignal
): Promise<boolean> {
  const policy = await rt.configStore.getPermissionPolicy();
  if (rt.activeTurns.get(sessionId)?.signal.aborted || connectorSignal?.aborted) return false;
  const isMcpCall = params.permKey.startsWith('["mcp",');
  if (isMcpCall) {
    if (params.isReadOnly && policy.autoApproveExternalMcpReads) {
      return true;
    }
    if (!params.isReadOnly && policy.requireConfirmForExternalWrites !== false) {
      // Force confirmation card even if session remembered other approvals
    }
  } else {
    if (params.isReadOnly && policy.autoApproveProjectReads) {
      return true;
    }
    if (params.kind === "edit" && params.permKey.startsWith("edit::") && policy.autoApproveProjectWrites) {
      const targetRel = params.permKey.slice("edit::".length);
      if (!isProtectedSensitiveFile(targetRel, policy.protectedFilePatterns).protected) {
        return true;
      }
    }
    if (params.kind === "execute") {
      const cmd = params.permKey.startsWith("execute::") ? params.permKey.slice("execute::".length) : params.title;
      const verdict = evaluateShellCommandPolicy(cmd, policy);
      if (verdict.decision === "deny") return false;
      if (verdict.decision === "allow") return true;
    }
  }
  const approvedSet = rt.apiSessionApprovedPermissions.get(sessionId) ?? new Set<string>();
  const skipRemember = isMcpCall && !params.isReadOnly && policy.requireConfirmForExternalWrites !== false;
  if (!params.onceOnly && !skipRemember && policy.rememberSessionApprovals && approvedSet.has(params.permKey)) {
    return true;
  }

  const requestId = randomUUID();
  const payload: PermissionRequestPayload = {
    requestId,
    sessionId,
    title: params.title,
    kind: params.kind,
    summary: params.summary,
    options: [
      { optionId: "allow_once", name: "本次允许", kind: "allow_once" },
      ...(params.onceOnly ? [] : [{ optionId: "allow_always", name: "本会话同类操作始终允许", kind: "allow_always" }]),
      { optionId: "reject", name: "拒绝", kind: "reject_once" },
    ],
  };

  sendEvent(rt, { type: "turn_stage", sessionId, stage: "waiting_permission", label: `等待你的确认：${params.title}` });
  sendEvent(rt, { type: "permission_request", sessionId, request: payload });
  if (
    rt.cachedPreferences.notifications.permissionNeededInBackground &&
    (!rt.mainWindow || rt.mainWindow.isDestroyed() || !rt.mainWindow.isFocused())
  ) {
    const targetSess = rt.db.getSession(sessionId);
    showDesktopNotification("Veloom 需要你的权限确认", params.title, () =>
      sendAppNavigate(rt, { tab: "chat", projectId: targetSess?.projectId, sessionId })
    );
  }

  const chosen = await new Promise<string | null>((resolveChoice) => {
    const abort = () => {
      rt.pendingPermissions.delete(requestId);
      sendEvent(rt, { type: "permission_resolved", sessionId, requestId });
      resolveChoice(null);
    };
    if (connectorSignal?.aborted) {
      abort();
      return;
    }
    connectorSignal?.addEventListener("abort", abort, { once: true });
    rt.pendingPermissions.set(requestId, {
      sessionId,
      resolve: (value) => {
        connectorSignal?.removeEventListener("abort", abort);
        resolveChoice(value);
      },
    });
  });

  if (chosen === "allow_once" || (!params.onceOnly && chosen === "allow_always")) {
    if (chosen === "allow_always") {
      approvedSet.add(params.permKey);
      rt.apiSessionApprovedPermissions.set(sessionId, approvedSet);
    }
    sendEvent(rt, { type: "turn_stage", sessionId, stage: "tooling", label: `已确认，继续执行：${params.title}` });
    return true;
  }

  sendEvent(rt, { type: "turn_stage", sessionId, stage: "waiting_response", label: "已拒绝该操作，等待模型继续…" });
  return false;
}

export async function buildMcpServersForSession(
  rt: MainRuntime,
  project: { id?: string; name: string; path: string },
  loomDir?: string,
  task?: ScheduledTaskRecord,
  configuredServers?: McpServerConfig[],
  loomPhaseConfig?: { phase: "chat_read" | "distill" | "reason" | "consolidate"; isolationKey?: string; cycleRunId?: string },
  officeApprovalEndpoint?: string
): Promise<acp.McpServer[]> {
  const useSingleSpaceLoom = Boolean(loomPhaseConfig && project.id);
  const taskOfficeWrites = Boolean(task?.permissions.nativeAgent && task.permissions.projectWrites && !task.dingtalk && !loomPhaseConfig);
  const workspaceEnv = [
    { name: "ELECTRON_RUN_AS_NODE", value: "1" },
    { name: "VELOOM_WORKSPACE_NAME", value: project.name },
    { name: "VELOOM_PROJECT_ROOT", value: project.path },
    { name: "VELOOM_OFFICE_WRITE_MODE", value: taskOfficeWrites ? "task" : officeApprovalEndpoint && !task ? "interactive" : "disabled" },
    { name: "VELOOM_OFFICE_APPROVAL_SOCKET", value: officeApprovalEndpoint ?? "" },
    { name: "VELOOM_CANVAS_STATE_FILE", value: task ? "" : projectCanvasFile(rt.canvasRuntimeDir, project.path) },
    { name: "VELOOM_DRAFTS_DIR", value: task ? "" : rt.draftsDir },
    { name: "VELOOM_MCP_STATE_FILE", value: "" },
    { name: "VELOOM_LOOM_DIR", value: useSingleSpaceLoom ? "" : (loomDir ?? "") },
    { name: "VELOOM_LOOM_WRITES", value: !task || task.permissions.loomWrites ? "1" : "0" },
    { name: "VELOOM_LOOM_DATA_ROOT", value: useSingleSpaceLoom ? rt.dataDir : "" },
    { name: "VELOOM_PROJECT_ID", value: useSingleSpaceLoom ? GLOBAL_LOOM_ID : "" },
    { name: "VELOOM_LOOM_PHASE", value: useSingleSpaceLoom ? loomPhaseConfig!.phase : "" },
    { name: "VELOOM_LOOM_ISOLATION_KEY", value: loomPhaseConfig?.isolationKey ?? "" },
    { name: "VELOOM_LOOM_CYCLE_ID", value: loomPhaseConfig?.cycleRunId ?? "" },
  ];
  const servers: acp.McpServer[] = !task || loomDir || useSingleSpaceLoom || taskOfficeWrites
    ? [{ name: task ? `veloom-ws-${randomUUID().slice(0, 12)}` : "veloom-workspace", command: process.execPath, args: [rt.workspaceMcpScript], env: workspaceEnv }]
    : [];
  // Scheduled sessions receive the desktop-mediated connector separately.
  if (task) return servers;
  for (const srv of configuredServers ?? await rt.configStore.listMcpServersWithAuth()) {
    if (!srv.enabled || srv.name === "veloom-workspace") continue;
    const name = srv.source === "plugin" ? srv.name.replace(/[^a-zA-Z0-9_-]+/g, "-") : srv.name;
    if (srv.transport === "stdio" && srv.command) {
      servers.push({
        name,
        command: srv.command,
        args: srv.args ?? [],
        env: Object.entries(srv.env ?? {}).map(([envName, value]) => ({ name: envName, value })),
      });
    } else if (srv.transport === "http" && srv.url) {
      servers.push({
        type: resolvedMcpHttpMode(srv) === "sse" ? "sse" : "http",
        name,
        url: srv.url,
        headers: Object.entries(srv.headers ?? {}).map(([headerName, value]) => ({ name: headerName, value })),
      });
    }
  }
  return servers;
}

export async function probeProviderConfig(
  rt: MainRuntime,
  providerId: ProviderId,
  cwd: string
): Promise<ProviderConfigState> {
  const scope = rt.providerConfigCache.scope(providerId, cwd);
  if (isApiProviderId(providerId)) {
    const profileId = extractApiProfileId(providerId);
    const profiles = await rt.configStore.listApiProfiles();
    const profile = profiles.find((p) => p.id === profileId);
    if (!profile) return emptyProviderConfig(providerId);
    const cfg = buildApiProviderConfigState(profile);
    scope.state = cfg;
    return cfg;
  }
  const cached = scope.state;
  if (
    cached &&
    (cached.models.length > 0 ||
      cached.thoughtLevels.length > 0 ||
      (cached.modes?.length ?? 0) > 0 ||
      (cached.commands?.length ?? 0) > 0)
  ) {
    return cached;
  }
  if (scope.pending) return scope.pending;

  const task = (async () => {
    const providers = await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: false });
    const provider = providers.find((p) => p.id === providerId);
    if (!provider || !provider.ready || !provider.launchCommand) {
      return emptyProviderConfig(providerId);
    }
    let capturedCommands: ProviderConfigState["commands"] = [];
    let receivedCommands = false;
    let resolveCommands: (() => void) | null = null;
    const commandsReady = new Promise<void>((resolve) => {
      resolveCommands = resolve;
    });
    const probeClient = new AcpGatewaySession({
      command: provider.launchCommand,
      args: provider.launchArgs,
      cwd,
      env: await engineSpawnEnv(rt, provider),
      onEvent: (ev) => {
        if (ev.type === "available_commands_update") {
          receivedCommands = true;
          capturedCommands = ev.commands;
          resolveCommands?.();
          resolveCommands = null;
        }
      },
    });
    try {
      await probeClient.connect();
      const created = await probeClient.createSession({ cwd, mcpServers: [] });
      if (!receivedCommands) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          commandsReady,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 900);
          }),
        ]);
        clearTimeout(timer);
      }
      const state: ProviderConfigState = {
        ...extractProviderConfigState(providerId, created.configOptions, created.modes),
        commands: capturedCommands,
      };
      scope.state = state;
      return state;
    } catch {
      return emptyProviderConfig(providerId);
    } finally {
      await probeClient.close();
    }
  })();

  scope.pending = task;
  try {
    return await task;
  } finally {
    delete scope.pending;
  }
}

export async function applyAcpMode(entry: LiveSessionEntry, desiredMode: string): Promise<void> {
  if (entry.configState.currentModeId === desiredMode) return;
  const config = entry.configState;
  if (config.modeSource === "config_option" && config.modeConfigId) {
    const response = await entry.client.setConfigOption(config.modeConfigId, desiredMode);
    entry.configState = extractProviderConfigState(entry.providerId, response.configOptions, undefined, config);
  } else if (config.modeSource === "session_mode") {
    await entry.client.setMode(desiredMode);
    entry.configState = { ...entry.configState, currentModeId: desiredMode };
  }
  if (entry.configState.currentModeId !== desiredMode) {
    throw new Error(`引擎未确认所选授权模式「${desiredMode}」`);
  }
}

export async function ensureLiveSession(
  rt: MainRuntime,
  sessionId: string,
  emitStartupStages = false,
  staged = false,
  turnSignal?: AbortSignal
): Promise<LiveSessionEntry> {
  const revision = rt.liveSessionRevision;
  const sess = rt.db.getSession(sessionId);
  if (!sess) throw new Error("会话不存在");
  const project = rt.db.getProject(sess.projectId);
  if (!project) throw new Error("关联项目不存在");
  const scope = rt.providerConfigCache.scope(sess.providerId, project.path);

  await resolveProjectPath(project.path, project.path);
  const configuredServers = await rt.configStore.listMcpServersWithAuth();
  const mcpHeaderKey = nativeMcpHeaderKey(configuredServers);
  if (revision !== rt.liveSessionRevision) throw new Error("插件或会话配置已变更，请重新连接");
  const wantLoomRef = Boolean(sess.loomReferenceEnabled);
  const existing = rt.liveSessions.get(sessionId);
  if (
    existing &&
    existing.providerId === sess.providerId &&
    existing.client.isConnected &&
    existing.mcpHeaderKey === mcpHeaderKey &&
    existing.loomReferenceEnabled === wantLoomRef
  ) {
    return existing;
  }
  if (existing) {
    await closeLiveSession(rt, sessionId);
  }

  const providers = await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: false });
  const provider = providers.find((p) => p.id === sess.providerId);
  if (!provider || !provider.ready || !provider.launchCommand) {
    throw new Error(`引擎「${sess.providerId}」尚未就绪，请先确认对应 CLI 已安装。`);
  }

  const entry: LiveSessionEntry = {
    mcpHeaderKey,
    loomReferenceEnabled: wantLoomRef,
    providerId: sess.providerId,
    providerLabel: provider.label,
    projectPath: project.path,
    client: null as unknown as AcpGatewaySession,
    configState: { ...emptyProviderConfig(sess.providerId), commands: undefined },
    inTurn: false,
    loomInjected: false,
    handoffInjected: false,
    customInstructionsInjected: false,
    approvedPermissionKeys: new Set(),
    nativeCommands: new Set(),
    currentBlocks: [],
    turnWrittenFiles: new Set(),
    lastStageKey: null,
    lastTurnUsage: null,
  };

  if (emitStartupStages) {
    emitStage(rt, sessionId, entry, "connecting", `正在启动 ${provider.label} 引擎…`);
  }

  const officeGuard = createScheduledAcpRelayGuard(sess.providerId);
  const client = new AcpGatewaySession({
    command: provider.launchCommand,
    args: provider.launchArgs,
    cwd: project.path,
    env: await engineSpawnEnv(rt, provider),
    onEvent: (ev, update) => {
      if (update) officeGuard.observe(update);
      if (ev.type === "config_option_update") {
        entry.configState = extractProviderConfigState(entry.providerId, ev.configOptions, undefined, entry.configState);
        if (rt.liveSessions.get(sessionId) === entry && entry.configState.currentModeId) {
          try {
            const updated = rt.db.updateSessionConfig(sessionId, { modeId: entry.configState.currentModeId });
            sendEvent(rt, { type: "session_updated", sessionId, session: updated });
          } catch {
            // session may have been deleted while ACP notification was in flight
          }
        }
        sendEvent(rt, { type: "config_updated", sessionId, config: entry.configState });
        return;
      }

      if (ev.type === "current_mode_update") {
        entry.configState = {
          ...entry.configState,
          currentModeId: ev.currentModeId,
        };
        if (rt.liveSessions.get(sessionId) === entry) {
          try {
            const updated = rt.db.updateSessionConfig(sessionId, { modeId: ev.currentModeId });
            sendEvent(rt, { type: "session_updated", sessionId, session: updated });
          } catch {
            // session may have been deleted while ACP notification was in flight
          }
        }
        sendEvent(rt, { type: "config_updated", sessionId, config: entry.configState });
        return;
      }

      if (ev.type === "available_commands_update") {
        entry.nativeCommands = new Set(ev.commands.map((command) => command.name.replace(/^\/+/, "").toLowerCase()));
        entry.configState = {
          ...entry.configState,
          commands: ev.commands,
        };
        sendEvent(rt, { type: "commands_updated", sessionId, providerId: entry.providerId, commands: ev.commands });
        return;
      }

      if (ev.type === "usage_update") {
        entry.lastTurnUsage = ev.usage;
        sendEvent(rt, { type: "usage_update", sessionId, usage: ev.usage });
        return;
      }

      if (ev.type === "session_info_update") {
        const nextTitle = ev.title?.trim();
        if (nextTitle && rt.autoTitleEligibleSessions.has(sessionId)) {
          try {
            const updated = rt.db.renameSession(sessionId, nextTitle.slice(0, 40));
            rt.autoTitleEligibleSessions.delete(sessionId);
            sendEvent(rt, { type: "session_updated", sessionId, session: updated });
          } catch {
            // ignore rename failure
          }
        }
        return;
      }

      const streamEvent = acpTurnEvent(ev, sessionId);
      if (!streamEvent) return;
      if (ev.type === "text_delta") emitStage(rt, sessionId, entry, "responding", "正在生成回复…");
      if (ev.type === "thought_delta") emitStage(rt, sessionId, entry, "thinking", "思考中…");
      if (ev.type === "plan_update") emitStage(rt, sessionId, entry, "planning", "正在更新任务计划…");
      if (ev.type === "compaction_update" && ev.status === "in_progress") {
        emitStage(rt, sessionId, entry, "compacting", "正在压缩上下文…");
      }
      if (ev.type === "tool_call" && (ev.status === "pending" || ev.status === "in_progress")) {
        emitStage(rt, sessionId, entry, "tooling", `正在执行：${ev.title}`);
      }

      if (entry.inTurn) {
        entry.currentBlocks = applyStreamEventToBlocks(entry.currentBlocks, streamEvent);
        if ((ev.type === "tool_call" || ev.type === "tool_call_update") && ev.kind === "edit" && Array.isArray(ev.locations)) {
          for (const loc of ev.locations) {
            if (loc?.path) {
              const rel = relative(project.path, loc.path);
              if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
                entry.turnWrittenFiles.add(rel);
              }
            }
          }
        }
      }
      sendEvent(rt, streamEvent);

      if (ev.type === "tool_call_update") {
        if (ev.status === "completed") {
          void syncNewDraftsFromDisk(rt).catch((error) => console.error("读取修订草稿失败", error));
        }
        const running = findActiveRunningTool(entry.currentBlocks);
        if (running) {
          emitStage(rt, sessionId, entry, "tooling", `正在执行：${running.title}`);
        } else if (ev.status === "completed" || ev.status === "failed") {
          emitStage(rt, sessionId, entry, "waiting_response", "工具已完成，等待模型继续…");
        }
      }
    },
    onPermission: async (params) => {
      const policy = await rt.configStore.getPermissionPolicy();
      if (!entry.inTurn || rt.activeTurns.get(sessionId)?.signal.aborted) return { outcome: { outcome: "cancelled" } };
      if (params._meta?.is_mcp_tool_approval === true) {
        const delegated = officeGuard.permission(params);
        if (delegated?.outcome.outcome === "selected") return delegated;
      }
      const permKey = getPermissionKey(params);
      const allowOpt = pickAllowOption(params.options);

      const locations = params.toolCall.locations ?? [];
      const scoped = await Promise.all(
        locations.map(async (location) => {
          const inProject = await resolveProjectPath(project.path, location.path, true).then(() => true, () => false);
          if (inProject) return true;
          return (params.toolCall.kind ?? "other") === "read"
            ? isPathInsideTrustedExternalDirs(location.path, policy.trustedExternalReadDirs)
            : false;
        })
      );
      const hasProtectedFile = locations.some(
        (loc) => isProtectedSensitiveFile(loc.path, policy.protectedFilePatterns).protected
      );
      const toolKind = params.toolCall.kind ?? "other";
      if (
        allowOpt &&
        !hasProtectedFile &&
        policy.autoApproveProjectReads &&
        toolKind === "read" &&
        scoped.length > 0 &&
        scoped.every(Boolean)
      ) {
        return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
      }
      if (
        allowOpt &&
        !hasProtectedFile &&
        policy.autoApproveProjectWrites &&
        toolKind === "edit" &&
        scoped.length > 0 &&
        scoped.every(Boolean)
      ) {
        return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
      }
      if (toolKind === "execute") {
        const rawInput = params.toolCall.rawInput as { command?: string; cmd?: string } | undefined;
        const cmdText = String(rawInput?.command ?? rawInput?.cmd ?? params.toolCall.title ?? "").trim();
        const verdict = evaluateShellCommandPolicy(cmdText, policy);
        if (verdict.decision === "deny") {
          return { outcome: { outcome: "cancelled" } };
        }
        if (allowOpt && verdict.decision === "allow") {
          return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
        }
      }
      if (allowOpt && policy.rememberSessionApprovals && entry.approvedPermissionKeys.has(permKey)) {
        return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
      }

      // Re-check turn liveness AFTER async path/policy resolution so cancel cannot race with registration
      if (!entry.inTurn || rt.activeTurns.get(sessionId)?.signal.aborted) {
        return { outcome: { outcome: "cancelled" } };
      }

      const requestId = randomUUID();
      const summary = summarizePermission(params);
      const payload: PermissionRequestPayload = {
        requestId,
        sessionId,
        title: summary.title,
        kind: summary.kind,
        summary: summary.summary,
        options: params.options.map((o) => ({
          optionId: o.optionId,
          name: o.name,
          kind: o.kind,
        })),
      };
      emitStage(rt, sessionId, entry, "waiting_permission", `等待你的确认：${summary.title}`);
      sendEvent(rt, { type: "permission_request", sessionId, request: payload });
      if (
        rt.cachedPreferences.notifications.permissionNeededInBackground &&
        (!rt.mainWindow || rt.mainWindow.isDestroyed() || !rt.mainWindow.isFocused())
      ) {
        const targetSess = rt.db.getSession(sessionId);
        showDesktopNotification("Veloom 需要你的权限确认", summary.title, () =>
          sendAppNavigate(rt, { tab: "chat", projectId: targetSess?.projectId, sessionId })
        );
      }
      const chosenOptionId = await new Promise<string | null>((resolveChoice) => {
        rt.pendingPermissions.set(requestId, { sessionId, resolve: resolveChoice });
      });
      if (!chosenOptionId) {
        emitStage(rt, sessionId, entry, "waiting_response", "已取消该操作，等待模型响应…");
        return { outcome: { outcome: "cancelled" } };
      }
      const chosenOpt = params.options.find((o) => o.optionId === chosenOptionId);
      if (!chosenOpt) return { outcome: { outcome: "cancelled" } };
      if (
        chosenOpt &&
        String(chosenOpt.kind).toLowerCase().startsWith("allow") &&
        (policy.rememberSessionApprovals || chosenOpt.kind === "allow_always")
      ) {
        entry.approvedPermissionKeys.add(permKey);
      }
      emitStage(rt, sessionId, entry, "tooling", `已确认，继续执行：${summary.title}`);
      return { outcome: { outcome: "selected", optionId: chosenOptionId } };
    },
  });

  entry.client = client;
  try {
    const initialized = await client.connect();
    if (emitStartupStages) {
      emitStage(rt, sessionId, entry, "creating_session", "正在建立 ACP 会话与挂载 MCP…");
    }
    const approval = await openOfficeWriteApproval(async (target, disconnected) => {
      const turn = rt.activeTurns.get(sessionId);
      if (!turn || !entry.inTurn || turn.signal.aborted) return false;
      const path = await resolveProjectPath(project.path, target, true);
      const signal = AbortSignal.any([turn.signal, disconnected]);
      return requestDirectPermission(rt, sessionId, {
        kind: "edit", title: "生成 Office 文件", summary: relative(project.path, path),
        permKey: `edit::office::${path}`,
      }, signal);
    });
    entry.closeOfficeApproval = approval.close;
    // M7-2: Interactive chat exposes phase='chat_read' ONLY when per-session「脉络引用」is enabled!
    const mcpServers = await buildMcpServersForSession(
      rt,
      project,
      undefined,
      undefined,
      configuredServers,
      wantLoomRef ? { phase: "chat_read" } : undefined,
      approval.endpoint
    );
    const installedSkills = await rt.configStore.listSkills(project.path);
    const additionalDirectories = [...new Set(installedSkills.map((skill) => dirname(skill.path)))];
    const capabilities = initialized.agentCapabilities?.mcpCapabilities;
    const unsupported: string[] = [];
    const supportedServers = mcpServers.filter((server) => {
      if (!("type" in server)) return true;
      if (capabilities?.[server.type]) return true;
      unsupported.push(`${server.name}（${server.type}）`);
      return false;
    });
    if (unsupported.length) {
      sendEvent(rt, { type: "notice", sessionId, severity: "warning", title: "引擎不支持部分 MCP 传输方式", description: unsupported.join("、") });
    }
    const created = await client.createSession({
      cwd: project.path,
      mcpServers: supportedServers,
      additionalDirectories,
    });
    officeGuard.bind(created.sessionId, "veloom-workspace", OFFICE_TOOL_NAMES);
    entry.configState = extractProviderConfigState(
      sess.providerId,
      created.configOptions,
      created.modes,
      { ...entry.configState, commands: entry.configState.commands ?? scope.state?.commands }
    );
    if (entry.nativeCommands.size === 0 && entry.configState.commands?.length) {
      entry.nativeCommands = new Set(
        entry.configState.commands.map((command) => command.name.replace(/^\/+/, "").toLowerCase())
      );
    }

    // Sync persisted model, thinking level, and official ACP authorization mode into the newly launched session
    if (sess.modelId && entry.configState.modelConfigId && sess.modelId !== entry.configState.currentModelId) {
      try {
        const updated = await client.setConfigOption(entry.configState.modelConfigId, sess.modelId);
        entry.configState = extractProviderConfigState(sess.providerId, updated.configOptions, undefined, entry.configState);
      } catch {
        // keep default if model no longer exists
      }
    }
    if (
      sess.thoughtLevel &&
      entry.configState.thoughtConfigId &&
      sess.thoughtLevel !== entry.configState.currentThoughtLevel
    ) {
      try {
        const updated = await client.setConfigOption(entry.configState.thoughtConfigId, sess.thoughtLevel);
        entry.configState = extractProviderConfigState(sess.providerId, updated.configOptions, undefined, entry.configState);
      } catch {
        // keep default if thought level not valid for selected model
      }
    }
    const desiredModeId = sess.modeId ?? rt.cachedPreferences.defaultModesByProvider?.[sess.providerId] ?? null;
    if (desiredModeId && (entry.configState.modeSource !== null || (entry.configState.modes?.length ?? 0) > 0)) {
      await applyAcpMode(entry, desiredModeId);
    }

    if (turnSignal?.aborted) throw new Error("已手动停止生成");
    if (revision !== rt.liveSessionRevision) throw new Error("插件或会话配置已变更，请重新连接");
    if (!rt.db.getSession(sessionId)) throw new Error("会话已被删除");
    if (!staged) rt.db.updateSessionAcpId(sessionId, created.sessionId);
    rt.liveSessions.set(sessionId, entry);
    sendEvent(rt, { type: "config_updated", sessionId, config: entry.configState });
    return entry;
  } catch (error) {
    await Promise.all([client.close(), entry.closeOfficeApproval?.()]);
    throw error;
  }
}
