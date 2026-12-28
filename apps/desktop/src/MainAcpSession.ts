import { touchAcpSessionActivity, evictIdleAcpSessions } from "./AcpSessionPool.js";
import { veloomLogger } from "./VeloomLogger.js";
import { randomUUID } from "node:crypto";
import { dirname, join, relative } from "node:path";
import {
  AcpGatewaySession,
  detectAcpSteerStrategy,
  extractProviderConfigState,
} from "../../../packages/acp-gateway/src/Index.js";
import { assertAllowedCliProvider } from "@veloom/shared/BlockedProviders.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import { toProjectRelativePosixPath } from "@veloom/shared/WinFsHelpers.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { resolveProjectPath } from "../../../packages/shared/src/ProjectFiles.js";
import {
  applyStreamEventToBlocks,
  MutableTimelineAccumulator,
} from "../../../packages/shared/src/Timeline.js";
import { scopedTools } from "./LiteTools.js";
import { isLoomiSessionId } from "./LoomiSessionPool.js";
import {
  applyAcpMode,
  buildMcpServersForSession,
  clearPrePlanAcpMode,
  getPrePlanAcpMode,
  isPermissiveAcpMode,
  probeProviderConfig,
  rememberPrePlanAcpMode,
  selectPlanSafeAcpMode,
  syncLiveAcpSessionForPlanMode,
} from "./MainAcpConfig.js";

export {
  applyAcpMode,
  buildMcpServersForSession,
  clearPrePlanAcpMode,
  getPrePlanAcpMode,
  isPermissiveAcpMode,
  probeProviderConfig,
  rememberPrePlanAcpMode,
  selectPlanSafeAcpMode,
  syncLiveAcpSessionForPlanMode,
};
import { createAcpMcpApprovalTracker } from "./AcpInteractions.js";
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
import { attachInteractiveMcp } from "./InteractiveMcp.js";
import { requestDirectPermission } from "./DirectPermission.js";
export { requestDirectPermission };
import {
  HOST_WORKSPACE_TOOL_NAMES,
  openOfficeWriteApproval,
  OFFICE_TOOL_NAMES,
} from "../../../packages/workspace-mcp/src/OfficeWriteApproval.js";
import { createAcpHostWorkspaceToolHandler } from "./AcpHostWorkspaceTools.js";
import { createScheduledAcpRelayGuard } from "./ScheduledAcpRelay.js";
import { sanitizeAutoSessionTitle } from "./SessionAutoTitle.js";
import { nativeMcpHeaderKey } from "./MarketplaceActions.js";
import { handleAcpElicitationRequest, handleAcpPermissionRequest } from "./MainAcpPrompts.js";
import {
  closeLiveSession,
  invalidateSessionApprovals,
  emitStage,
  emptyProviderConfig,
  engineSpawnEnv,
  findActiveRunningTool,
  type LiveSessionEntry,
  type MainRuntime,
  markAppWritten,
  resolveElicitationByProtocolId,
  sendEvent,
  syncNewDraftsFromDisk,
} from "./MainRuntime.js";
import { pushSessionInboxSnapshot } from "./MainRuntimeAgent.js";
import { acpTurnEvent } from "./TurnEvents.js";
import { normalizeAcpPlanEntriesToTodos, parseMarkdownChecklistToTodos } from "./SessionWorkflowState.js";
import {
  detectNativeCuaFromHandshake,
  recordNativeCuaSignal,
  resolveAcpExtraMcpServersWithCua,
} from "./NativeCuaDetector.js";

/**
 * Guards unsolicited ACP mode updates (`config_option_update` / `current_mode_update`):
 * - While Plan Mode is active, blocks any escalation into a permissive mode by refusing to persist it,
 *   aborting the active turn, and disconnecting the live session.
 * - While Plan Mode is active with a non-permissive mode update, avoids overwriting the user's
 *   persisted `sessions.mode_id` in SQLite so exiting Plan Mode cleanly restores the original mode.
 */
export function handleLiveAcpModeNotification(params: {
  rt: MainRuntime;
  sessionId: string;
  entry: LiveSessionEntry;
  foreground: boolean;
  nextConfig: LiveSessionEntry["configState"];
  nextModeId: string | null | undefined;
  onSelectionChanged?: (previous: LiveSessionEntry["configState"]) => void;
}): { rejected: boolean } {
  const { rt, sessionId, entry, foreground, nextConfig, nextModeId, onSelectionChanged } = params;
  const eventSessionId = entry.activeEventSessionId ?? sessionId;
  const planModeActive =
    !foreground &&
    !isLoomiSessionId(eventSessionId) &&
    !isLoomiSessionId(sessionId) &&
    Boolean(rt.sessionWorkflows?.getPlanMode(eventSessionId) || rt.sessionWorkflows?.getPlanMode(sessionId));

  if (planModeActive && isPermissiveAcpMode(nextModeId)) {
    const activeTurn = rt.activeTurns?.get(eventSessionId) ?? rt.activeTurns?.get(sessionId);
    activeTurn?.abort(new Error("计划模式下引擎尝试切换为宽松授权模式，已自动断开以保护工作区。"));
    if (rt.liveSessions?.get(sessionId) === entry) {
      void closeLiveSession(rt, sessionId).catch(() => {});
    } else {
      void entry.client?.close?.().catch(() => {});
    }
    sendEvent(rt, {
      type: "notice",
      sessionId: eventSessionId,
      severity: "warning",
      title: "计划模式已阻止授权提权",
      description: `引擎尝试切换至「${nextModeId}」宽松模式，已中止并断开连接。`,
    });
    return { rejected: true };
  }

  const previous = entry.configState;
  entry.configState = nextConfig;
  onSelectionChanged?.(previous);

  if (!planModeActive && !foreground && rt.liveSessions?.get(sessionId) === entry && nextModeId) {
    try {
      const updated = rt.db.updateSessionConfig(sessionId, { modeId: nextModeId });
      sendEvent(rt, { type: "session_updated", sessionId, session: updated });
    } catch {
      // session may have been deleted while ACP notification was in flight
    }
  }
  sendEvent(rt, { type: "config_updated", sessionId, config: entry.configState });
  return { rejected: false };
}

export async function ensureLiveSession(
  rt: MainRuntime,
  sessionId: string,
  emitStartupStages = false,
  staged = false,
  turnSignal?: AbortSignal,
  foreground?: {
    model: import("./SharedTurn.js").TurnModel;
    project: { id: string; path: string; name: string };
    loom: import("@veloom/shared/LoomTools").LoomToolCall;
    verify: () => Promise<void>;
  },
  sessionOverride?: {
    providerId: import("@veloom/shared/Types.js").ProviderId;
    modelId: string | null;
    thoughtLevel?: string | null;
    modeId?: string | null;
  }
): Promise<LiveSessionEntry> {
  const revision = rt.liveSessionRevision;
  const sessionRev = rt.sessionRevisions.get(sessionId) ?? 0;
  const baseSess = foreground
    ? { ...foreground.model, projectId: foreground.project.id }
    : rt.db.getSession(sessionId);
  if (!baseSess) throw new Error("会话不存在");
  const sess = sessionOverride
    ? {
        ...baseSess,
        providerId: sessionOverride.providerId,
        modelId: sessionOverride.modelId,
        thoughtLevel: sessionOverride.thoughtLevel ?? null,
        modeId: sessionOverride.modeId ?? null,
      }
    : baseSess;
  const project = foreground?.project ?? rt.db.getProject(sess.projectId);
  if (!project) throw new Error("关联项目不存在");
  const scope = rt.providerConfigCache.scope(sess.providerId, project.path);

  await resolveProjectPath(project.path, project.path);
  const extensionSignal = rt.extensionConnections.signal;
  const configuredServers = (await rt.configStore.listMcpServersWithAuth(sess.providerId)).filter(
    (s) => s.enabled
  );
  extensionSignal.throwIfAborted();
  const mcpHeaderKey = nativeMcpHeaderKey(configuredServers);
  const currentLaunchFingerprint = await computeRuntimeProviderFingerprint(rt, sess.providerId);
  if (revision !== rt.liveSessionRevision || sessionRev !== (rt.sessionRevisions.get(sessionId) ?? 0)) {
    throw new Error("插件或会话配置已变更，请重新连接");
  }
  const deferredReload = rt.deferredSessionReloads.has(sessionId);
  const planModeActive =
    !foreground && !isLoomiSessionId(sessionId) && Boolean(rt.sessionWorkflows?.getPlanMode(sessionId));
  if (!foreground && !planModeActive && getPrePlanAcpMode(rt, sessionId)) {
    await syncLiveAcpSessionForPlanMode(rt, sessionId, false);
    if (!sessionOverride) {
      const refreshed = rt.db.getSession(sessionId);
      if (refreshed) sess.modeId = refreshed.modeId;
    }
  }
  const existing = rt.liveSessions.get(sessionId);
  const effectiveWantedMode = planModeActive && isPermissiveAcpMode(sess.modeId) ? null : sess.modeId;
  const baseMatch = Boolean(
    existing &&
      !deferredReload &&
      existing.providerId === sess.providerId &&
      (!sess.modelId || sess.modelId === "default" || existing.configState.currentModelId === sess.modelId) &&
      (!foreground || (existing.requestedForegroundMode ?? null) === (sess.modeId ?? null)) &&
      (!effectiveWantedMode || existing.configState.currentModeId === effectiveWantedMode) &&
      !(planModeActive && isPermissiveAcpMode(existing.configState.currentModeId)) &&
      existing.client.isConnected &&
      existing.mcpHeaderKey === mcpHeaderKey &&
      (!existing.mcpRelayAlive || existing.mcpRelayAlive())
  );
  if (baseMatch && existing!.launchFingerprint === currentLaunchFingerprint) {
    if (foreground) {
      existing!.foregroundHooks = { verify: foreground.verify, loom: foreground.loom };
    }
    touchAcpSessionActivity(sessionId);
    return existing!;
  }

  assertAllowedCliProvider({ providerId: sess.providerId });

  const providers = await detectDesktopAcpProviders(rt, {
    onlyInstalledOrAdded: false,
    includeAuthStatus: true,
  });
  const provider = providers.find((p) => p.id === sess.providerId);
  if (provider) {
    assertAllowedCliProvider({
      providerId: provider.id,
      command: provider.launchCommand ?? provider.cliPath,
      args: provider.launchArgs,
    });
  }
  if (!provider || !provider.ready || !provider.launchCommand) {
    if (existing) await closeLiveSession(rt, sessionId);
    if (provider?.authStatus === "needs_login") {
      throw new Error(
        `引擎「${provider.label}」尚未完成登录授权，请前往「设置 → 模型服务」点击「登录授权」。`
      );
    }
    throw new Error(`引擎「${provider?.label ?? sess.providerId}」尚未就绪，请先确认对应 CLI 已安装。`);
  }

  const baseSpawnEnv = await engineSpawnEnv(rt, provider);
  const preparedLaunch = await prepareInteractiveProviderLaunch({
    provider,
    baseEnv: baseSpawnEnv,
    projectPath: project.path,
    extraSearchDirs: rt.cachedPreferences?.runtimeEnv?.extraPathDirs ?? [],
  });

  // Decouple volatile runtime metadata writes from live-session teardown:
  // only restart when the effective launch payload actually changed.
  if (baseMatch && existing!.effectiveLaunchSignature === preparedLaunch.effectiveSignature) {
    existing!.launchFingerprint = preparedLaunch.fingerprint || currentLaunchFingerprint;
    if (foreground) {
      existing!.foregroundHooks = { verify: foreground.verify, loom: foreground.loom };
    }
    touchAcpSessionActivity(sessionId);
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

  const blockAccumulator = new MutableTimelineAccumulator();
  let externalBlocksOverride: import("../../../packages/shared/src/Types.js").TimelineBlock[] | null = null;
  const applyTurnStreamEvent = (event: import("../../../packages/shared/src/Types.js").StreamEvent) => {
    if (externalBlocksOverride !== null) {
      externalBlocksOverride = applyStreamEventToBlocks(externalBlocksOverride, event);
      return;
    }
    blockAccumulator.apply(event);
  };

  const entry: LiveSessionEntry = {
    authorizationFile: join(rt.canvasRuntimeDir, `access-${randomUUID()}.json`),
    mcpHeaderKey,
    launchFingerprint: preparedLaunch.fingerprint || currentLaunchFingerprint,
    effectiveLaunchSignature: preparedLaunch.effectiveSignature,
    providerId: sess.providerId,
    providerLabel: provider.label,
    projectPath: project.path,
    foregroundHooks: foreground ? { verify: foreground.verify, loom: foreground.loom } : undefined,
    client: null as unknown as AcpGatewaySession,
    configState: { ...emptyProviderConfig(sess.providerId), commands: undefined },
    inTurn: false,
    loomInjected: false,
    handoffInjected: false,
    requestedForegroundMode: foreground?.model.modeId ?? null,
    customInstructionsInjected: false,
    approvedPermissionKeys: new Set(),
    nativeCommands: new Set(),
    get currentBlocks() {
      return externalBlocksOverride ?? blockAccumulator.getBlocks();
    },
    set currentBlocks(next) {
      if (next.length === 0) {
        blockAccumulator.reset();
        externalBlocksOverride = null;
      } else {
        externalBlocksOverride = next;
      }
    },
    turnWrittenFiles: new Set(),
    mediaWorkQueue: Promise.resolve(),
    turnScreenshotBudget: createTurnScreenshotBudget(),
    lastStageKey: null,
    lastTurnUsage: null,
  };

  if (emitStartupStages) {
    emitStage(rt, sessionId, entry, "connecting", t("rt.stage.launchingEngine", { label: provider.label }));
  }

  const checkChangedSelection = (previous: LiveSessionEntry["configState"]) => {
    if (rt.liveSessions.get(sessionId) !== entry) return;
    if (
      previous.currentModeId === entry.configState.currentModeId &&
      previous.currentModelId === entry.configState.currentModelId
    )
      return;
    invalidateSessionApprovals(rt, sessionId);
    if (entry.activeEventSessionId && entry.activeEventSessionId !== sessionId)
      invalidateSessionApprovals(rt, entry.activeEventSessionId);
  };
  const officeGuard = createScheduledAcpRelayGuard(sess.providerId);
  const mcpTracker = createAcpMcpApprovalTracker();
  const client: AcpGatewaySession = new AcpGatewaySession({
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
        const nextConfig = extractProviderConfigState(
          entry.providerId,
          ev.configOptions,
          undefined,
          entry.configState
        );
        handleLiveAcpModeNotification({
          rt,
          sessionId,
          entry,
          foreground: Boolean(foreground),
          nextConfig,
          nextModeId: nextConfig.currentModeId,
          onSelectionChanged: checkChangedSelection,
        });
        return;
      }

      if (ev.type === "current_mode_update") {
        const nextConfig = {
          ...entry.configState,
          currentModeId: ev.currentModeId,
        };
        handleLiveAcpModeNotification({
          rt,
          sessionId,
          entry,
          foreground: Boolean(foreground),
          nextConfig,
          nextModeId: ev.currentModeId,
          onSelectionChanged: checkChangedSelection,
        });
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
        const cmdSignal = detectNativeCuaFromHandshake({ commands: ev.commands });
        if (cmdSignal.detected) {
          void recordNativeCuaSignal({
            dataDir: rt.dataDir,
            providerId: entry.providerId,
            cliPath: provider.cliPath,
            hasNativeCua: true,
            source: "commands",
          });
        }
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

      const eventSessionId = entry.activeEventSessionId ?? sessionId;
      const rawStreamEvent = acpTurnEvent(ev, eventSessionId);
      if (!rawStreamEvent) return;
      if (rawStreamEvent.type === "text_delta" && entry.materialReply !== undefined) {
        entry.materialReply += rawStreamEvent.text;
        return;
      }
      const mediaEnvOptions = {
        dataDir: rt.dataDir,
        codexHome: rt.cachedPreferences?.runtimeEnv?.customVars?.CODEX_HOME,
      };

      // Conversation-visible screenshots (`image_block`): persist directly to project folder (`assets/`),
      // never storing base64 in SQLite.
      if (rawStreamEvent.type === "image_block" && (rawStreamEvent.dataBase64 || rawStreamEvent.url)) {
        const targetEventSessionId = eventSessionId;
        entry.mediaWorkQueue = entry.mediaWorkQueue
          .then(async () => {
            const saved = await materializeConversationImageToProject({
              providerId: entry.providerId,
              sessionId: targetEventSessionId,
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
                const rel = toProjectRelativePosixPath(project.path, absPath);
                if (rel) {
                  entry.turnWrittenFiles.add(rel);
                }
              },
            });
            if (!saved) return;
            const materializedEvent = {
              type: "image_block" as const,
              sessionId: targetEventSessionId,
              mimeType: saved.mimeType,
              localPath: saved.localPath,
              relativePath: saved.relativePath,
              byteSize: saved.byteSize,
              storageScope: saved.storageScope,
              alt: saved.alt,
            };
            if (entry.inTurn && (entry.activeEventSessionId ?? sessionId) === targetEventSessionId) {
              applyTurnStreamEvent(materializedEvent);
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

      if (ev.type === "text_delta")
        emitStage(rt, eventSessionId, entry, "responding", t("rt.stage.responding"));
      if (ev.type === "thought_delta")
        emitStage(rt, eventSessionId, entry, "thinking", t("rt.stage.thinking"));
      if (ev.type === "plan_update") {
        emitStage(rt, eventSessionId, entry, "planning", t("rt.stage.planning"));
        if (ev.format === "items" && Array.isArray(ev.entries)) {
          rt.sessionWorkflows?.setTodos(eventSessionId, normalizeAcpPlanEntriesToTodos(ev.entries));
        } else if (ev.format === "markdown" && typeof ev.markdown === "string") {
          const parsedTodos = parseMarkdownChecklistToTodos(ev.markdown);
          if (parsedTodos.length > 0) rt.sessionWorkflows?.setTodos(eventSessionId, parsedTodos);
        }
      }
      if (ev.type === "plan_removed") {
        rt.sessionWorkflows?.setTodos(eventSessionId, []);
      }
      if (ev.type === "compaction_update" && ev.status === "in_progress") {
        emitStage(rt, eventSessionId, entry, "compacting", t("rt.stage.compacting"));
      }
      if (ev.type === "tool_call" && (ev.status === "pending" || ev.status === "in_progress")) {
        emitStage(rt, eventSessionId, entry, "tooling", t("rt.stage.runningTool", { title: ev.title }));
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
        applyTurnStreamEvent(streamEvent);
        if (
          (ev.type === "tool_call" || ev.type === "tool_call_update") &&
          ev.kind === "edit" &&
          ev.status === "completed" &&
          Array.isArray(ev.locations)
        ) {
          for (const loc of ev.locations) {
            if (loc?.path) {
              const rel = toProjectRelativePosixPath(project.path, loc.path);
              if (rel) {
                entry.turnWrittenFiles.add(rel);
              }
            }
          }
        }
      }
      sendEvent(rt, streamEvent);

      if (pendingToolImages) {
        const { toolCallId, images: rawImages } = pendingToolImages;
        const targetEventSessionId = eventSessionId;
        entry.mediaWorkQueue = entry.mediaWorkQueue
          .then(async () => {
            const materialized = await materializeToolImagesToCliDir({
              providerId: entry.providerId,
              sessionId: targetEventSessionId,
              images: rawImages,
              budget: entry.turnScreenshotBudget,
              envOptions: mediaEnvOptions,
            });
            if (materialized.length === 0) return;
            const mediaEvent = {
              type: "tool_call_update" as const,
              sessionId: targetEventSessionId,
              toolCallId,
              images: materialized,
            };
            if (entry.inTurn && (entry.activeEventSessionId ?? sessionId) === targetEventSessionId) {
              applyTurnStreamEvent(mediaEvent);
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
          emitStage(
            rt,
            eventSessionId,
            entry,
            "tooling",
            t("rt.stage.runningTool", { title: running.title })
          );
        } else if (ev.status === "completed" || ev.status === "failed") {
          emitStage(rt, eventSessionId, entry, "waiting_response", t("rt.stage.toolDoneWaiting"));
        }
      }
    },
    onPermission: (params, reqSignal) =>
      handleAcpPermissionRequest(
        {
          rt,
          sessionId,
          providerId: sess.providerId,
          projectPath: project.path,
          foreground: Boolean(foreground),
          entry,
          getClientSessionId: () => client.sessionId,
          officeGuard,
          mcpTracker,
        },
        params,
        reqSignal
      ),
    onElicitation: (params, reqSignal) =>
      handleAcpElicitationRequest(
        {
          rt,
          sessionId,
          providerId: sess.providerId,
          projectPath: project.path,
          foreground: Boolean(foreground),
          entry,
          getClientSessionId: () => client.sessionId,
          officeGuard,
          mcpTracker,
        },
        params,
        reqSignal
      ),
    onElicitationComplete: (params) => {
      resolveElicitationByProtocolId(rt, entry.activeEventSessionId ?? sessionId, params.elicitationId);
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
    entry.steerStrategy = detectAcpSteerStrategy(sess.providerId, initialized);
    if (emitStartupStages) {
      emitStage(rt, sessionId, entry, "creating_session", t("rt.stage.creatingAcpSession"));
    }
    const extraMcpWithCua = await resolveAcpExtraMcpServersWithCua({
      rt,
      providerId: sess.providerId,
      cliPath: provider.cliPath,
      sessionId,
      modelId: sess.modelId,
      agentCapabilities: initialized.agentCapabilities,
      extraMcpServers: preparedLaunch.extraMcpServers,
      env: preparedLaunch.env,
    });
    const isLoomiAcp = Boolean(foreground || isLoomiSessionId(sessionId) || project.id.startsWith("loomi:"));
    const approval = await openOfficeWriteApproval(
      async (target, disconnected, summary) => {
        const eventSessionId = entry.activeEventSessionId ?? sessionId;
        if (!isLoomiSessionId(eventSessionId) && rt.sessionWorkflows?.getPlanMode(eventSessionId)) {
          return false;
        }
        const turn = rt.activeTurns.get(eventSessionId) ?? rt.activeTurns.get(sessionId);
        if (!turn || !entry.inTurn || turn.signal.aborted) return false;
        const path = await resolveProjectPath(project.path, target, true);
        const signal = AbortSignal.any([turn.signal, disconnected]);
        const relTarget = relative(project.path, path);
        const granted = await requestDirectPermission(
          rt,
          eventSessionId,
          {
            kind: "edit",
            title: "写入 Office 文件",
            onceOnly: true,
            summary: [relTarget, summary].filter(Boolean).join("\n"),
            permKey: `office_edit::${relTarget}`,
          },
          signal
        );
        if (granted) await entry.foregroundHooks?.verify();
        return granted;
      },
      (writtenPath) => {
        markAppWritten(rt, writtenPath);
        rt.loomCore?.workspaceSaved?.(writtenPath);
        const rel = toProjectRelativePosixPath(project.path, writtenPath);
        if (rel) entry.turnWrittenFiles.add(rel);
      },
      async (name, query) => {
        const eventSessionId = entry.activeEventSessionId ?? sessionId;
        const turn = rt.activeTurns.get(eventSessionId) ?? rt.activeTurns.get(sessionId);
        if (!entry.inTurn || !turn || rt.liveSessions.get(sessionId) !== entry)
          throw new Error("当前会话不可用");
        return (entry.foregroundHooks?.loom ?? scopedTools(rt, project.id, sessionId, turn.signal))(
          name,
          query
        );
      },
      createAcpHostWorkspaceToolHandler({ rt, sessionId, project, entry, isLoomi: isLoomiAcp })
    );
    entry.closeSessionBridges = approval.close;
    const hostTools = isLoomiAcp ? "skill,pdf_read" : "skill,pdf_read,pdf_edit,present_files,goal";
    const mcpServers = await buildMcpServersForSession(rt, project, undefined, approval.endpoint, {
      authorizationFile: entry.authorizationFile,
      extraMcpServers: extraMcpWithCua,
      hostTools,
    });
    const relay = await attachInteractiveMcp(
      rt,
      sessionId,
      entry,
      configuredServers,
      extensionSignal,
      turnSignal
    );
    if (relay?.toolNames.length) mcpServers.push(relay.definition);
    const installedSkills = await rt.configStore.listSkills(project.path, sess.providerId);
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
    const persistedAcpId =
      !foreground &&
      !staged &&
      !sessionOverride &&
      "acpSessionId" in sess &&
      typeof sess.acpSessionId === "string"
        ? sess.acpSessionId.trim()
        : "";
    let created: {
      sessionId: string;
      configOptions?: import("@agentclientprotocol/sdk").SessionConfigOption[] | null;
      modes?: import("@agentclientprotocol/sdk").SessionModeState | null;
    } | null = null;
    if (persistedAcpId && initialized.agentCapabilities?.loadSession === true) {
      try {
        const loaded = await client.loadSession({
          sessionId: persistedAcpId,
          cwd: project.path,
          mcpServers: supportedServers,
        });
        created = {
          sessionId: persistedAcpId,
          configOptions: loaded.configOptions,
          modes: loaded.modes,
        };
        entry.handoffInjected = true;
      } catch {
        created = null;
      }
    }
    if (!created) {
      created = await client.createSession({
        cwd: project.path,
        mcpServers: supportedServers,
        additionalDirectories,
      });
    }
    const sessionCua = detectNativeCuaFromHandshake({
      agentCapabilities: initialized.agentCapabilities,
      configOptions: created.configOptions,
      modes: created.modes,
    });
    if (sessionCua.detected) {
      void recordNativeCuaSignal({
        dataDir: rt.dataDir,
        providerId: sess.providerId,
        cliPath: provider.cliPath,
        hasNativeCua: true,
        source: sessionCua.source ?? "handshake",
      });
    }
    const boundWorkspaceTools = isLoomiAcp
      ? [...OFFICE_TOOL_NAMES, "veloom_read_skill", "veloom_read_pdf"]
      : [...OFFICE_TOOL_NAMES, ...HOST_WORKSPACE_TOOL_NAMES];
    officeGuard.bind(created.sessionId, "veloom-workspace", boundWorkspaceTools);
    if (relay) officeGuard.bind(created.sessionId, relay.definition.name, relay.toolNames);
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
      sess.modelId !== "default" &&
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
    const desiredModeId = foreground
      ? (sess.modeId ?? null)
      : (sess.modeId ?? rt.cachedPreferences.defaultModesByProvider?.[sess.providerId] ?? null);
    if (planModeActive) {
      rememberPrePlanAcpMode(
        rt,
        sessionId,
        desiredModeId ?? entry.configState.currentModeId,
        sess.providerId
      );
      const safeMode = selectPlanSafeAcpMode(entry.configState.modes, entry.configState.currentModeId);
      const candidateMode = desiredModeId && !isPermissiveAcpMode(desiredModeId) ? desiredModeId : safeMode;
      if (
        candidateMode &&
        candidateMode !== entry.configState.currentModeId &&
        entry.configState.modes?.some((option) => option.value === candidateMode)
      ) {
        await applyAcpMode(entry, candidateMode);
      }
      if (isPermissiveAcpMode(entry.configState.currentModeId)) {
        throw new Error("计划模式下禁止使用自动或完全访问授权模式，请先关闭计划模式或切换为只读/询问模式。");
      }
    } else if (
      desiredModeId &&
      (sess.modeId || entry.configState.modes?.some((option) => option.value === desiredModeId))
    ) {
      await applyAcpMode(entry, desiredModeId);
    }

    if (turnSignal?.aborted) throw new Error("已手动停止生成");
    if (revision !== rt.liveSessionRevision || sessionRev !== (rt.sessionRevisions.get(sessionId) ?? 0)) {
      throw new Error("插件或会话配置已变更，请重新连接");
    }
    if (sess.modelId && sess.modelId !== "default" && sess.modelId !== entry.configState.currentModelId)
      throw new Error("引擎未确认所选模型，未发送资料");
    if (!foreground && !rt.db.getSession(sessionId)) throw new Error("会话已被删除");
    if (!foreground && !staged) rt.db.updateSessionAcpId(sessionId, created.sessionId);
    turnSignal?.removeEventListener("abort", onStartupAbort);
    rt.liveSessions.set(sessionId, entry);
    touchAcpSessionActivity(sessionId);
    void evictIdleAcpSessions(rt).catch(() => {});
    if (!foreground) pushSessionInboxSnapshot(rt, sessionId);
    sendEvent(rt, { type: "config_updated", sessionId, config: entry.configState });
    return entry;
  } catch (error) {
    turnSignal?.removeEventListener("abort", onStartupAbort);
    await Promise.all([client.close(), entry.closeSessionBridges?.()]);
    throw error;
  }
}
