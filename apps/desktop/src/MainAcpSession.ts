import { veloomLogger } from "./VeloomLogger.js";
import { randomUUID } from "node:crypto";
import { dirname, relative } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { AcpGatewaySession, extractProviderConfigState } from "../../../packages/acp-gateway/src/Index.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { resolveProjectPath } from "../../../packages/shared/src/ProjectFiles.js";
import { applyStreamEventToBlocks } from "../../../packages/shared/src/Timeline.js";
import type {
  ElicitationDecisionPayload,
  PermissionRequestPayload,
} from "../../../packages/shared/src/Types.js";
import { scopedTools } from "./LiteTools.js";
import { buildMcpServersForSession, probeProviderConfig } from "./MainAcpConfig.js";

export { buildMcpServersForSession, probeProviderConfig };
import {
  buildAcpElicitationResponse,
  createAcpMcpApprovalTracker,
  evaluateInteractiveAcpPermission,
  parseAcpElicitationRequest,
} from "./AcpInteractions.js";
import {
  invalidateProviderLaunchCache,
  prepareInteractiveProviderLaunch,
} from "./AcpProviderLaunchRegistry.js";
import {
  createTurnScreenshotBudget,
  materializeConversationImageToProject,
  materializeToolImagesToCliDir,
} from "./CliToolMediaStore.js";
import { computeRuntimeProviderFingerprint } from "./AcpProviderLaunchSync.js";
import { invalidateProviderMentionCache } from "./ProviderMentionContext.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import {
  openOfficeWriteApproval,
  OFFICE_TOOL_NAMES,
} from "../../../packages/workspace-mcp/src/OfficeWriteApproval.js";
import { createScheduledAcpRelayGuard } from "./ScheduledAcpRelay.js";
import { sanitizeAutoSessionTitle } from "./SessionAutoTitle.js";
import { nativeMcpHeaderKey } from "./MarketplaceActions.js";
import {
  closeLiveSession,
  emitStage,
  emptyProviderConfig,
  engineSpawnEnv,
  findActiveRunningTool,
  type LiveSessionEntry,
  type MainRuntime,
  markAppWritten,
  resolveElicitationByProtocolId,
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

function pickAllowOption(options: acp.PermissionOption[]): acp.PermissionOption | undefined {
  return (
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always") ??
    options.find((o) => String(o.kind).toLowerCase().startsWith("allow"))
  );
}

function hasRemainingSessionPrompts(rt: MainRuntime, sessionId: string): boolean {
  for (const p of rt.pendingPermissions.values()) {
    if (p.sessionId === sessionId) return true;
  }
  for (const e of rt.pendingElicitations.values()) {
    if (e.sessionId === sessionId) return true;
  }
  return false;
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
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
      const cmd = params.permKey.startsWith("execute::")
        ? params.permKey.slice("execute::".length)
        : params.title;
      const verdict = evaluateShellCommandPolicy(cmd, policy);
      if (verdict.decision === "deny") return false;
      if (verdict.decision === "allow") return true;
    }
  }
  const approvedSet = rt.apiSessionApprovedPermissions.get(sessionId) ?? new Set<string>();
  const skipRemember = isMcpCall && !params.isReadOnly && policy.requireConfirmForExternalWrites !== false;
  if (
    !params.onceOnly &&
    !skipRemember &&
    policy.rememberSessionApprovals &&
    approvedSet.has(params.permKey)
  ) {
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
      ...(params.onceOnly
        ? []
        : [{ optionId: "allow_always", name: "本会话同类操作始终允许", kind: "allow_always" }]),
      { optionId: "reject", name: "拒绝", kind: "reject_once" },
    ],
  };

  sendEvent(rt, {
    type: "turn_stage",
    sessionId,
    stage: "waiting_permission",
    label: `等待你的确认：${params.title}`,
  });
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
    sendEvent(rt, {
      type: "turn_stage",
      sessionId,
      stage: "tooling",
      label: `已确认，继续执行：${params.title}`,
    });
    return true;
  }

  sendEvent(rt, {
    type: "turn_stage",
    sessionId,
    stage: "waiting_response",
    label: "已拒绝该操作，等待模型继续…",
  });
  return false;
}

export async function applyAcpMode(entry: LiveSessionEntry, desiredMode: string): Promise<void> {
  if (entry.configState.currentModeId === desiredMode) return;
  const config = entry.configState;
  if (config.modeSource === "config_option" && config.modeConfigId) {
    const response = await entry.client.setConfigOption(config.modeConfigId, desiredMode);
    entry.configState = extractProviderConfigState(
      entry.providerId,
      response.configOptions,
      undefined,
      config
    );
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
  const sessionRev = rt.sessionRevisions.get(sessionId) ?? 0;
  const sess = rt.db.getSession(sessionId);
  if (!sess) throw new Error("会话不存在");
  const project = rt.db.getProject(sess.projectId);
  if (!project) throw new Error("关联项目不存在");
  const scope = rt.providerConfigCache.scope(sess.providerId, project.path);

  await resolveProjectPath(project.path, project.path);
  const configuredServers = await rt.configStore.listMcpServersWithAuth();
  const mcpHeaderKey = nativeMcpHeaderKey(configuredServers);
  const currentLaunchFingerprint = await computeRuntimeProviderFingerprint(rt, sess.providerId);
  if (revision !== rt.liveSessionRevision || sessionRev !== (rt.sessionRevisions.get(sessionId) ?? 0)) {
    throw new Error("插件或会话配置已变更，请重新连接");
  }
  const existing = rt.liveSessions.get(sessionId);
  const deferredReload = rt.deferredSessionReloads.has(sessionId);
  const baseMatch = Boolean(
    existing &&
      !deferredReload &&
      existing.providerId === sess.providerId &&
      existing.client.isConnected &&
      existing.mcpHeaderKey === mcpHeaderKey
  );
  if (baseMatch && existing!.launchFingerprint === currentLaunchFingerprint) {
    return existing!;
  }

  const providers = await detectDesktopAcpProviders(rt, {
    onlyInstalledOrAdded: false,
    includeAuthStatus: true,
  });
  const provider = providers.find((p) => p.id === sess.providerId);
  if (!provider || !provider.ready || !provider.launchCommand) {
    if (existing) await closeLiveSession(rt, sessionId);
    if (provider?.authStatus === "needs_login") {
      throw new Error(
        `引擎「${provider.label}」尚未完成登录授权，请前往「设置 → 模型服务」点击「登录授权」。`
      );
    }
    throw new Error(`引擎「${sess.providerId}」尚未就绪，请先确认对应 CLI 已安装。`);
  }

  const baseSpawnEnv = await engineSpawnEnv(rt, provider);
  const preparedLaunch = await prepareInteractiveProviderLaunch({
    provider,
    baseEnv: baseSpawnEnv,
    projectPath: project.path,
    extraSearchDirs: rt.cachedPreferences?.runtimeEnv?.extraPathDirs ?? [],
  });

  // Decouple volatile runtime metadata writes (e.g. ~/.claude.json lastCost/numStartups)
  // from live-session teardown: only restart when the effective launch payload actually changed.
  if (baseMatch && existing!.effectiveLaunchSignature === preparedLaunch.effectiveSignature) {
    existing!.launchFingerprint = preparedLaunch.fingerprint || currentLaunchFingerprint;
    return existing!;
  }

  if (existing) {
    if (
      existing.providerId === sess.providerId &&
      existing.effectiveLaunchSignature !== preparedLaunch.effectiveSignature
    ) {
      invalidateProviderLaunchCache(sess.providerId);
      invalidateProviderMentionCache(sess.providerId);
    }
    await closeLiveSession(rt, sessionId);
  }

  const entry: LiveSessionEntry = {
    mcpHeaderKey,
    launchFingerprint: preparedLaunch.fingerprint || currentLaunchFingerprint,
    effectiveLaunchSignature: preparedLaunch.effectiveSignature,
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
    mediaWorkQueue: Promise.resolve(),
    turnScreenshotBudget: createTurnScreenshotBudget(),
    lastStageKey: null,
    lastTurnUsage: null,
  };

  if (emitStartupStages) {
    emitStage(rt, sessionId, entry, "connecting", `正在启动 ${provider.label} 引擎…`);
  }

  const officeGuard = createScheduledAcpRelayGuard(sess.providerId);
  const mcpTracker = createAcpMcpApprovalTracker();
  const client = new AcpGatewaySession({
    command: provider.launchCommand,
    args: preparedLaunch.args,
    cwd: project.path,
    env: preparedLaunch.env,
    onEvent: (ev, update) => {
      if (update) {
        officeGuard.observe(update);
        mcpTracker.observe(update, client.sessionId);
      }
      if (ev.type === "config_option_update") {
        entry.configState = extractProviderConfigState(
          entry.providerId,
          ev.configOptions,
          undefined,
          entry.configState
        );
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
        entry.nativeCommands = new Set(
          ev.commands.map((command) => command.name.replace(/^\/+/, "").toLowerCase())
        );
        entry.configState = {
          ...entry.configState,
          commands: ev.commands,
        };
        sendEvent(rt, {
          type: "commands_updated",
          sessionId,
          providerId: entry.providerId,
          commands: ev.commands,
        });
        return;
      }

      if (ev.type === "usage_update") {
        entry.lastTurnUsage = ev.usage;
        sendEvent(rt, { type: "usage_update", sessionId, usage: ev.usage });
        return;
      }

      if (ev.type === "session_info_update") {
        if (rt.autoTitleEligibleSessions.has(sessionId)) {
          const customInstructions = rt.cachedPreferences.agent?.customInstructions?.trim() || "";
          const cleanTitle = sanitizeAutoSessionTitle(ev.title, { customInstructions });
          if (cleanTitle) {
            try {
              const updated = rt.db.renameSession(sessionId, cleanTitle);
              rt.autoTitleEligibleSessions.delete(sessionId);
              sendEvent(rt, { type: "session_updated", sessionId, session: updated });
            } catch {
              // ignore rename failure
            }
          }
        }
        return;
      }

      const rawStreamEvent = acpTurnEvent(ev, sessionId);
      if (!rawStreamEvent) return;
      const mediaEnvOptions = {
        dataDir: rt.dataDir,
        codexHome: rt.cachedPreferences?.runtimeEnv?.customVars?.CODEX_HOME,
      };

      // Conversation-visible screenshots (`image_block`): persist directly to project folder (`assets/`),
      // never storing base64 in SQLite.
      if (rawStreamEvent.type === "image_block" && (rawStreamEvent.dataBase64 || rawStreamEvent.url)) {
        entry.mediaWorkQueue = entry.mediaWorkQueue
          .then(async () => {
            const saved = await materializeConversationImageToProject({
              providerId: entry.providerId,
              sessionId,
              projectRoot: project.path,
              mimeType: rawStreamEvent.mimeType,
              dataBase64: rawStreamEvent.dataBase64,
              url: rawStreamEvent.url,
              alt: rawStreamEvent.alt,
              envOptions: mediaEnvOptions,
              assertInsideProject: (target, root, allowMissing) =>
                resolveProjectPath(root, target, allowMissing),
              onProjectFileWritten: (absPath) => {
                markAppWritten(rt, absPath);
                const rel = relative(project.path, absPath);
                if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
                  entry.turnWrittenFiles.add(rel);
                }
              },
            });
            if (!saved) return;
            const materializedEvent = {
              type: "image_block" as const,
              sessionId,
              mimeType: saved.mimeType,
              localPath: saved.localPath,
              relativePath: saved.relativePath,
              byteSize: saved.byteSize,
              storageScope: saved.storageScope,
              alt: saved.alt,
            };
            if (entry.inTurn) {
              entry.currentBlocks = applyStreamEventToBlocks(entry.currentBlocks, materializedEvent);
            }
            sendEvent(rt, materializedEvent);
          })
          .catch(() => {});
        return;
      }

      // Intermediate tool output screenshots: isolate in CLI tool default temp dir (outside project & SQLite).
      let streamEvent = rawStreamEvent;
      let pendingToolImages: {
        toolCallId: string;
        images: import("../../../packages/shared/src/Types.js").ToolCallImagePreview[];
      } | null = null;
      if (streamEvent.type === "tool_call" && streamEvent.tool.images && streamEvent.tool.images.length > 0) {
        pendingToolImages = { toolCallId: streamEvent.tool.toolCallId, images: streamEvent.tool.images };
        const { images: _drop, ...cleanTool } = streamEvent.tool;
        streamEvent = { ...streamEvent, tool: cleanTool };
      } else if (
        streamEvent.type === "tool_call_update" &&
        streamEvent.images &&
        streamEvent.images.length > 0
      ) {
        pendingToolImages = { toolCallId: streamEvent.toolCallId, images: streamEvent.images };
        const { images: _drop, ...cleanUpdate } = streamEvent;
        streamEvent = cleanUpdate;
      }

      if (ev.type === "text_delta") emitStage(rt, sessionId, entry, "responding", "正在生成回复…");
      if (ev.type === "thought_delta") emitStage(rt, sessionId, entry, "thinking", "思考中…");
      if (ev.type === "plan_update") emitStage(rt, sessionId, entry, "planning", "正在更新任务计划…");
      if (ev.type === "compaction_update" && ev.status === "in_progress") {
        emitStage(rt, sessionId, entry, "compacting", "正在压缩上下文…");
      }
      if (ev.type === "tool_call" && (ev.status === "pending" || ev.status === "in_progress")) {
        emitStage(rt, sessionId, entry, "tooling", `正在执行：${ev.title}`);
      }

      const isTurnScopedEvent =
        streamEvent.type === "text_delta" ||
        streamEvent.type === "thought_delta" ||
        streamEvent.type === "image_block" ||
        streamEvent.type === "tool_call" ||
        streamEvent.type === "tool_call_update" ||
        streamEvent.type === "plan_update" ||
        streamEvent.type === "compaction_update";
      if (isTurnScopedEvent && !entry.inTurn) {
        return;
      }

      if (entry.inTurn) {
        entry.currentBlocks = applyStreamEventToBlocks(entry.currentBlocks, streamEvent);
        if (
          (ev.type === "tool_call" || ev.type === "tool_call_update") &&
          ev.kind === "edit" &&
          Array.isArray(ev.locations)
        ) {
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

      if (pendingToolImages) {
        const { toolCallId, images: rawImages } = pendingToolImages;
        entry.mediaWorkQueue = entry.mediaWorkQueue
          .then(async () => {
            const materialized = await materializeToolImagesToCliDir({
              providerId: entry.providerId,
              sessionId,
              images: rawImages,
              budget: entry.turnScreenshotBudget,
              envOptions: mediaEnvOptions,
            });
            if (materialized.length === 0) return;
            const mediaEvent = {
              type: "tool_call_update" as const,
              sessionId,
              toolCallId,
              images: materialized,
            };
            if (entry.inTurn) {
              entry.currentBlocks = applyStreamEventToBlocks(entry.currentBlocks, mediaEvent);
              sendEvent(rt, mediaEvent);
            }
          })
          .catch(() => {});
      }

      if (ev.type === "tool_call_update") {
        if (ev.status === "completed") {
          void syncNewDraftsFromDisk(rt).catch((error) =>
            veloomLogger.error("acp-session", "读取修订草稿失败", { error })
          );
        }
        const running = findActiveRunningTool(entry.currentBlocks);
        if (running) {
          emitStage(rt, sessionId, entry, "tooling", `正在执行：${running.title}`);
        } else if (ev.status === "completed" || ev.status === "failed") {
          emitStage(rt, sessionId, entry, "waiting_response", "工具已完成，等待模型继续…");
        }
      }
    },
    onPermission: async (params, reqSignal) => {
      if (client.sessionId && params.sessionId && params.sessionId !== client.sessionId) {
        return { outcome: { outcome: "cancelled" } };
      }
      const policy = await rt.configStore.getPermissionPolicy();
      const turn = rt.activeTurns.get(sessionId);
      const cancelSignal = combineSignals(turn?.signal, reqSignal);
      if (!entry.inTurn || cancelSignal?.aborted) return { outcome: { outcome: "cancelled" } };
      if (params._meta?.is_mcp_tool_approval === true) {
        const delegated = officeGuard.permission(params);
        if (delegated?.outcome.outcome === "selected") return delegated;
      }
      const allowOpt = pickAllowOption(params.options);
      const mcpApproval = mcpTracker.resolveMcpApproval(params);

      const locations = params.toolCall.locations ?? [];
      const hasProtectedFile = locations.some(
        (loc) => isProtectedSensitiveFile(loc.path, policy.protectedFilePatterns).protected
      );
      let scoped: boolean[] = [];
      if (!mcpApproval && locations.length > 0) {
        scoped = await Promise.all(
          locations.map(async (location) => {
            const inProject = await resolveProjectPath(project.path, location.path, true).then(
              () => true,
              () => false
            );
            if (inProject) return true;
            return (params.toolCall.kind ?? "other") === "read"
              ? isPathInsideTrustedExternalDirs(location.path, policy.trustedExternalReadDirs)
              : false;
          })
        );
      }

      const verdict = evaluateInteractiveAcpPermission({
        params,
        policy,
        mcpApproval,
        approvedPermissionKeys: entry.approvedPermissionKeys,
        scoped,
        hasProtectedFile,
        allowOpt,
      });
      if (verdict.decision === "allow") {
        return { outcome: { outcome: "selected", optionId: verdict.optionId } };
      }
      if (verdict.decision === "deny") {
        return { outcome: { outcome: "cancelled" } };
      }

      if (!entry.inTurn || cancelSignal?.aborted) {
        return { outcome: { outcome: "cancelled" } };
      }

      const permitRemember = Boolean(verdict.allowRemember && policy.rememberSessionApprovals);
      const visibleOptions = permitRemember
        ? params.options
        : params.options.filter((o) => o.kind !== "allow_always");
      const effectiveOptions = visibleOptions.length > 0 ? visibleOptions : params.options;

      const requestId = randomUUID();
      const payload: PermissionRequestPayload = {
        requestId,
        sessionId,
        title: verdict.title,
        kind: verdict.kind,
        summary: verdict.summary,
        options: effectiveOptions.map((o) => ({
          optionId: o.optionId,
          name: o.name,
          kind: o.kind,
        })),
      };
      emitStage(rt, sessionId, entry, "waiting_permission", `等待你的确认：${verdict.title}`);
      sendEvent(rt, { type: "permission_request", sessionId, request: payload });
      if (
        rt.cachedPreferences.notifications.permissionNeededInBackground &&
        (!rt.mainWindow || rt.mainWindow.isDestroyed() || !rt.mainWindow.isFocused())
      ) {
        const targetSess = rt.db.getSession(sessionId);
        showDesktopNotification("Veloom 需要你的权限确认", verdict.title, () =>
          sendAppNavigate(rt, { tab: "chat", projectId: targetSess?.projectId, sessionId })
        );
      }
      const chosenOptionId = await new Promise<string | null>((resolveChoice) => {
        if (cancelSignal?.aborted) {
          sendEvent(rt, { type: "permission_resolved", sessionId, requestId });
          resolveChoice(null);
          return;
        }
        const onAbort = () => {
          if (rt.pendingPermissions.delete(requestId)) {
            sendEvent(rt, { type: "permission_resolved", sessionId, requestId });
            resolveChoice(null);
          }
        };
        cancelSignal?.addEventListener("abort", onAbort, { once: true });
        rt.pendingPermissions.set(requestId, {
          sessionId,
          resolve: (value) => {
            cancelSignal?.removeEventListener("abort", onAbort);
            resolveChoice(value);
          },
        });
      });
      if (!chosenOptionId) {
        if (!hasRemainingSessionPrompts(rt, sessionId)) {
          emitStage(rt, sessionId, entry, "waiting_response", "已取消该操作，等待模型响应…");
        }
        return { outcome: { outcome: "cancelled" } };
      }
      const chosenOpt = effectiveOptions.find((o) => o.optionId === chosenOptionId);
      if (!chosenOpt) return { outcome: { outcome: "cancelled" } };
      if (chosenOpt.kind === "allow_always" && !permitRemember) {
        return { outcome: { outcome: "cancelled" } };
      }
      let wireOptionId = chosenOptionId;
      if (chosenOpt.kind === "allow_always" && permitRemember && verdict.permKey) {
        entry.approvedPermissionKeys.add(verdict.permKey);
        const onceOpt = params.options.find((o) => o.kind === "allow_once");
        if (onceOpt) wireOptionId = onceOpt.optionId;
      }
      if (!hasRemainingSessionPrompts(rt, sessionId)) {
        emitStage(rt, sessionId, entry, "tooling", `已确认，继续执行：${verdict.title}`);
      }
      return { outcome: { outcome: "selected", optionId: wireOptionId } };
    },
    onElicitation: async (params, reqSignal) => {
      if (
        client.sessionId &&
        "sessionId" in params &&
        typeof params.sessionId === "string" &&
        params.sessionId &&
        params.sessionId !== client.sessionId
      ) {
        return { action: "cancel" };
      }
      const turn = rt.activeTurns.get(sessionId);
      const cancelSignal = combineSignals(turn?.signal, reqSignal);
      if (!entry.inTurn || cancelSignal?.aborted) {
        return { action: "cancel" };
      }
      const requestId = randomUUID();
      const rawToolCallId = "toolCallId" in params ? params.toolCallId : null;
      const toolCallId = typeof rawToolCallId === "string" ? rawToolCallId : null;
      const parsed = parseAcpElicitationRequest(
        params,
        requestId,
        sessionId,
        mcpTracker.getToolMeta(toolCallId)
      );
      if (!parsed.ok) {
        if (parsed.reason === "unsafe_url") {
          sendEvent(rt, {
            type: "notice",
            sessionId,
            severity: "warning",
            title: "已拦截不安全的外部链接请求",
            description: parsed.rawUrl ? `目标地址不在允许范围：${parsed.rawUrl}` : "目标地址格式无效",
          });
          return { action: "decline" };
        }
        throw acp.RequestError.invalidParams(parsed.detail || "Unsupported elicitation request");
      }

      const payload = parsed.payload;
      emitStage(rt, sessionId, entry, "waiting_permission", `等待你的输入：${payload.title}`);
      sendEvent(rt, { type: "elicitation_request", sessionId, request: payload });
      if (
        rt.cachedPreferences.notifications.permissionNeededInBackground &&
        (!rt.mainWindow || rt.mainWindow.isDestroyed() || !rt.mainWindow.isFocused())
      ) {
        const targetSess = rt.db.getSession(sessionId);
        showDesktopNotification("Veloom 需要你补充信息", payload.title, () =>
          sendAppNavigate(rt, { tab: "chat", projectId: targetSess?.projectId, sessionId })
        );
      }

      const decision = await new Promise<ElicitationDecisionPayload>((resolveDecision) => {
        if (cancelSignal?.aborted) {
          sendEvent(rt, { type: "elicitation_resolved", sessionId, requestId });
          resolveDecision({ action: "cancel" });
          return;
        }
        const onAbort = () => {
          if (rt.pendingElicitations.delete(requestId)) {
            sendEvent(rt, { type: "elicitation_resolved", sessionId, requestId });
            resolveDecision({ action: "cancel" });
          }
        };
        cancelSignal?.addEventListener("abort", onAbort, { once: true });
        rt.pendingElicitations.set(requestId, {
          sessionId,
          elicitationId: payload.elicitationId,
          resolve: (value) => {
            cancelSignal?.removeEventListener("abort", onAbort);
            resolveDecision(value);
          },
        });
      });

      if (!hasRemainingSessionPrompts(rt, sessionId)) {
        if (decision.action === "accept") {
          emitStage(rt, sessionId, entry, "tooling", `已提交，继续执行：${payload.title}`);
        } else {
          emitStage(rt, sessionId, entry, "waiting_response", "已取消输入请求，等待模型响应…");
        }
      }
      return buildAcpElicitationResponse(payload, decision);
    },
    onElicitationComplete: (params) => {
      resolveElicitationByProtocolId(rt, sessionId, params.elicitationId);
    },
  });

  entry.client = client;
  const onStartupAbort = () => {
    void client.close().catch(() => {});
  };
  if (turnSignal?.aborted) {
    throw new Error("已手动停止生成");
  }
  turnSignal?.addEventListener("abort", onStartupAbort, { once: true });
  try {
    const initialized = await client.connect();
    if (emitStartupStages) {
      emitStage(rt, sessionId, entry, "creating_session", "正在建立 ACP 会话与挂载 MCP…");
    }
    const approval = await openOfficeWriteApproval(
      async (target, disconnected) => {
        const turn = rt.activeTurns.get(sessionId);
        if (!turn || !entry.inTurn || turn.signal.aborted) return false;
        const path = await resolveProjectPath(project.path, target, true);
        const signal = AbortSignal.any([turn.signal, disconnected]);
        return requestDirectPermission(
          rt,
          sessionId,
          {
            kind: "edit",
            title: "生成 Office 文件",
            summary: relative(project.path, path),
            permKey: `edit::office::${path}`,
          },
          signal
        );
      },
      (writtenPath) => {
        markAppWritten(rt, writtenPath);
        rt.loomCore?.workspaceSaved?.(writtenPath);
        const rel = relative(project.path, writtenPath);
        if (rel && !rel.startsWith("..")) entry.turnWrittenFiles.add(rel);
      },
      async (name, query) => {
        const turn = rt.activeTurns.get(sessionId);
        if (!entry.inTurn || !turn || rt.liveSessions.get(sessionId) !== entry)
          throw new Error("当前会话不可用");
        return scopedTools(rt, project.id, sessionId, turn.signal)(name, query);
      }
    );
    entry.closeOfficeApproval = approval.close;
    const mcpServers = await buildMcpServersForSession(
      rt,
      project,
      undefined,
      configuredServers,
      approval.endpoint,
      {
        officialToolKeys: preparedLaunch.officialToolKeys,
        extraMcpServers: preparedLaunch.extraMcpServers,
      }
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
      sendEvent(rt, {
        type: "notice",
        sessionId,
        severity: "warning",
        title: "引擎不支持部分 MCP 传输方式",
        description: unsupported.join("、"),
      });
    }
    const created = await client.createSession({
      cwd: project.path,
      mcpServers: supportedServers,
      additionalDirectories,
    });
    officeGuard.bind(created.sessionId, "veloom-workspace", OFFICE_TOOL_NAMES);
    entry.configState = extractProviderConfigState(sess.providerId, created.configOptions, created.modes, {
      ...entry.configState,
      commands: entry.configState.commands ?? scope.state?.commands,
    });
    if (entry.nativeCommands.size === 0 && entry.configState.commands?.length) {
      entry.nativeCommands = new Set(
        entry.configState.commands.map((command) => command.name.replace(/^\/+/, "").toLowerCase())
      );
    }

    // Sync persisted model, thinking level, and official ACP authorization mode into the newly launched session
    if (
      sess.modelId &&
      entry.configState.modelConfigId &&
      sess.modelId !== entry.configState.currentModelId
    ) {
      try {
        const updated = await client.setConfigOption(entry.configState.modelConfigId, sess.modelId);
        entry.configState = extractProviderConfigState(
          sess.providerId,
          updated.configOptions,
          undefined,
          entry.configState
        );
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
        entry.configState = extractProviderConfigState(
          sess.providerId,
          updated.configOptions,
          undefined,
          entry.configState
        );
      } catch {
        // keep default if thought level not valid for selected model
      }
    }
    const desiredModeId =
      sess.modeId ?? rt.cachedPreferences.defaultModesByProvider?.[sess.providerId] ?? null;
    if (
      desiredModeId &&
      (entry.configState.modeSource !== null || (entry.configState.modes?.length ?? 0) > 0)
    ) {
      await applyAcpMode(entry, desiredModeId);
    }

    if (turnSignal?.aborted) throw new Error("已手动停止生成");
    if (revision !== rt.liveSessionRevision || sessionRev !== (rt.sessionRevisions.get(sessionId) ?? 0)) {
      throw new Error("插件或会话配置已变更，请重新连接");
    }
    if (!rt.db.getSession(sessionId)) throw new Error("会话已被删除");
    if (!staged) rt.db.updateSessionAcpId(sessionId, created.sessionId);
    turnSignal?.removeEventListener("abort", onStartupAbort);
    rt.liveSessions.set(sessionId, entry);
    sendEvent(rt, { type: "config_updated", sessionId, config: entry.configState });
    return entry;
  } catch (error) {
    turnSignal?.removeEventListener("abort", onStartupAbort);
    await Promise.all([client.close(), entry.closeOfficeApproval?.()]);
    throw error;
  }
}
