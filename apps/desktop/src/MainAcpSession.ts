import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { assertAllowedCliProvider } from "@veloom/shared/BlockedProviders.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import { toProjectRelativePosixPath } from "@veloom/shared/WinFsHelpers.js";
import { AcpGatewaySession, detectAcpSteerStrategy, extractProviderConfigState } from "@veloom/acp-gateway";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { applyStreamEventToBlocks, MutableTimelineAccumulator } from "@veloom/shared/Timeline.js";
import { evictIdleAcpSessions, touchAcpSessionActivity } from "./AcpSessionPool.js";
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
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { applyAcpPiiUnmasker } from "./TurnPrivacyRouter.js";
import { veloomLogger } from "./VeloomLogger.js";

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
import { createAcpToolCallTracker } from "./AcpToolCallTracker.js";
import {
  invalidateProviderLaunchCache,
  prepareInteractiveProviderLaunch,
} from "./AcpProviderLaunchRegistry.js";
import { computeRuntimeProviderFingerprint } from "./AcpProviderLaunchSync.js";
import {
  createTurnScreenshotBudget,
  materializeConversationImageToProject,
  materializeToolImagesToCliDir,
} from "./CliToolMediaStore.js";
import { requestDirectPermission } from "./DirectPermission.js";
import { invalidateProviderMentionCache } from "./ProviderMentionContext.js";
import { applyProviderScopeLaunchPolicy } from "./ProviderScopeAdapter.js";

export { requestDirectPermission };

import { handleLiveAcpModeNotification, rejectBlockedLiveAcpConfigUpdate } from "./MainAcpGuards.js";
import { handleAcpElicitationRequest, handleAcpPermissionRequest } from "./MainAcpPrompts.js";
import {
  createAcpFsBroker,
  matchesWarmAcpSessionBase,
  openAcpWorkspaceBridge,
  resolveAcpWorkspaceHostTools,
  syncInitialAcpSessionPreferences,
} from "./MainAcpWorkspaceBridge.js";
import {
  closeLiveSession,
  emitStage,
  emptyProviderConfig,
  engineSpawnEnv,
  findActiveRunningTool,
  invalidateSessionApprovals,
  type LiveSessionEntry,
  type LiveSessionForegroundHooks,
  type MainRuntime,
  markAppWritten,
  resolveElicitationByProtocolId,
  sendEvent,
  syncNewDraftsFromDisk,
} from "./MainRuntime.js";
import { pushSessionInboxSnapshot } from "./MainRuntimeAgent.js";
import { nativeMcpHeaderKey } from "./MarketplaceActions.js";
import { detectNativeCuaFromHandshake, recordNativeCuaSignal } from "./NativeCuaDetector.js";
import { createScheduledAcpRelayGuard } from "./ScheduledAcpRelay.js";
import { sanitizeAutoSessionTitle } from "./SessionAutoTitle.js";
import { normalizeAcpPlanEntriesToTodos, parseMarkdownChecklistToTodos } from "./SessionWorkflowState.js";
import { acpTurnEvent } from "./TurnEvents.js";
import { isUntrustedExternalTool } from "./TurnTaintGuard.js";

export { handleLiveAcpModeNotification, matchesWarmAcpSessionBase, resolveAcpWorkspaceHostTools };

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
    present?: LiveSessionForegroundHooks["present"];
    settings?: LiveSessionForegroundHooks["settings"];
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
  const nextForegroundHooks: LiveSessionForegroundHooks | undefined = foreground
    ? {
        verify: foreground.verify,
        loom: foreground.loom,
        ...(foreground.present ? { present: foreground.present } : {}),
        ...(foreground.settings ? { settings: foreground.settings } : {}),
      }
    : undefined;
  const existing = rt.liveSessions.get(sessionId);
  const effectiveWantedMode = planModeActive && isPermissiveAcpMode(sess.modeId) ? null : sess.modeId;
  const baseMatch = matchesWarmAcpSessionBase({
    existing,
    deferredReload,
    providerId: sess.providerId,
    projectPath: project.path,
    modelId: sess.modelId,
    requestedForegroundMode: sess.modeId ?? null,
    isForeground: Boolean(foreground),
    effectiveWantedMode,
    planModeActive,
    mcpHeaderKey,
  });
  if (baseMatch && existing!.launchFingerprint === currentLaunchFingerprint) {
    if (nextForegroundHooks) {
      existing!.foregroundHooks = nextForegroundHooks;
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
  const preparedLaunchRaw = await prepareInteractiveProviderLaunch({
    provider,
    baseEnv: baseSpawnEnv,
    projectPath: project.path,
    extraSearchDirs: rt.cachedPreferences?.runtimeEnv?.extraPathDirs ?? [],
  });
  const permissionPolicy = await rt.configStore.getPermissionPolicy();
  const scopeMutation = applyProviderScopeLaunchPolicy({
    providerId: provider.id,
    cliVersion: provider.cliVersion,
    args: preparedLaunchRaw.args,
    env: preparedLaunchRaw.env,
    projectPath: project.path,
    dataDir: rt.dataDir,
    policy: permissionPolicy,
  });
  const preparedLaunch = {
    ...preparedLaunchRaw,
    args: scopeMutation.args,
    env: scopeMutation.env,
    effectiveSignature: `${preparedLaunchRaw.effectiveSignature}::${scopeMutation.signatureToken}`,
  };

  // Decouple volatile runtime metadata writes from live-session teardown:
  // only restart when the effective launch payload actually changed.
  if (baseMatch && existing!.effectiveLaunchSignature === preparedLaunch.effectiveSignature) {
    existing!.launchFingerprint = preparedLaunch.fingerprint || currentLaunchFingerprint;
    if (nextForegroundHooks) {
      existing!.foregroundHooks = nextForegroundHooks;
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
    foregroundHooks: nextForegroundHooks,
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
  const toolTracker = createAcpToolCallTracker();
  const fsBroker = createAcpFsBroker({ rt, sessionId, project, entry });
  const client: AcpGatewaySession = new AcpGatewaySession({
    command: provider.launchCommand,
    args: preparedLaunch.args,
    cwd: project.path,
    env: preparedLaunch.env,
    fsBroker,
    onEvent: (ev, update) => {
      const notifUpdate = update?.update;
      const trackedMcpBefore =
        notifUpdate &&
        (notifUpdate.sessionUpdate === "tool_call" || notifUpdate.sessionUpdate === "tool_call_update")
          ? mcpTracker.getToolMeta(notifUpdate.toolCallId)
          : undefined;
      if (update) {
        officeGuard.observe(update);
        mcpTracker.observe(update, client.sessionId);
        toolTracker.observe(update, client.sessionId);
      }
      if (
        entry.inTurn &&
        entry.turnTaintGuard &&
        (ev.type === "tool_call" || ev.type === "tool_call_update") &&
        ev.status === "completed"
      ) {
        if (trackedMcpBefore?.server && trackedMcpBefore.server !== "veloom-workspace") {
          entry.turnTaintGuard.markTainted(
            `mcp__${trackedMcpBefore.server}__${trackedMcpBefore.tool ?? "tool"}`
          );
        } else if (ev.kind === "fetch" || isUntrustedExternalTool(ev.title ?? "")) {
          entry.turnTaintGuard.markTainted(ev.title?.trim() || ev.kind || "external_tool");
        }
      }
      if (ev.type === "config_option_update") {
        if (rejectBlockedLiveAcpConfigUpdate({ rt, sessionId, entry, configOptions: ev.configOptions })) {
          return;
        }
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

      const unmaskedEvent = applyAcpPiiUnmasker(entry, streamEvent);
      if (!unmaskedEvent) return;
      streamEvent = unmaskedEvent;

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
          toolTracker,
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
    const persistedAcpId =
      "acpSessionId" in sess && typeof sess.acpSessionId === "string" ? sess.acpSessionId.trim() : "";
    const created = await openAcpWorkspaceBridge({
      rt,
      sessionId,
      providerId: sess.providerId,
      cliPath: provider.cliPath,
      modelId: sess.modelId,
      project,
      entry,
      client,
      initialized,
      extraMcpServers: preparedLaunch.extraMcpServers,
      env: preparedLaunch.env,
      configuredServers,
      extensionSignal,
      turnSignal,
      officeGuard,
      isForeground: Boolean(foreground),
      staged,
      hasSessionOverride: Boolean(sessionOverride),
      persistedAcpId,
    });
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
    await syncInitialAcpSessionPreferences({
      rt,
      sessionId,
      providerId: sess.providerId,
      modelId: sess.modelId,
      thoughtLevel: sess.thoughtLevel,
      modeId: sess.modeId,
      isForeground: Boolean(foreground),
      planModeActive,
      initialConfigOptions: created.configOptions,
      entry,
      client,
    });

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
