import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { extractProviderConfigState } from "@veloom/acp-gateway";
import { assertAllowedSessionTarget } from "@veloom/shared/BlockedProviders.js";
import { thoughtLevelsForModel } from "@veloom/shared/CoreTypes.js";
import { isContainedPath } from "@veloom/shared/SecurityRules.js";
import type { ProviderConfigState, ProviderId } from "@veloom/shared/Types.js";
import { cleanupSessionCliScreenshots } from "./CliToolMediaStore.js";
import { revokeProjectHtmlPreviewGrants } from "./LocalHtmlPreviewServer.js";
import { isLoomiSessionId } from "./LoomiSessionPool.js";
import { selectPlanSafeAcpMode } from "./MainAcpConfig.js";
import { applyAcpMode, isPermissiveAcpMode, probeProviderConfig } from "./MainAcpSession.js";
import {
  bumpSessionRevision,
  clearTurnPermissions,
  closeLiveSession,
  invalidateSessionApprovals,
  type MainRuntime,
  sendEvent,
  unwatchProjectFile,
} from "./MainRuntime.js";
import { beginSessionTeardown, clearSessionTurnState, waitForActiveTurn } from "./MainTurnHelpers.js";
import { disposeSessionMcpPool } from "./SessionMcpPool.js";
import { clearSessionPrivacyTainted } from "./TurnPrivacyRouter.js";

export interface SessionConfigUpdatePatch {
  providerId?: ProviderId;
  modelId?: string | null;
  thoughtLevel?: string | null;
  modeId?: string | null;
  loomReferenceEnabled?: boolean;
  linkedActionId?: string | null;
}

export function unwatchProjectFilesUnderRoot(rt: MainRuntime, projectPath: string): void {
  const roots = [resolve(projectPath)];
  try {
    const real = realpathSync(projectPath);
    if (!roots.includes(real)) roots.push(real);
  } catch {
    // directory may no longer exist
  }
  const matchesProject = (filePath: string): boolean => {
    const candidates = [resolve(filePath)];
    try {
      const real = realpathSync(filePath);
      if (!candidates.includes(real)) candidates.push(real);
    } catch {
      // ignore
    }
    return candidates.some((fp) => roots.some((root) => isContainedPath(fp, root)));
  };
  for (const entry of [...(rt.fileWatchers?.values() ?? [])]) {
    if (!matchesProject(entry.filePath)) continue;
    entry.refCount = 1;
    unwatchProjectFile(rt, entry.filePath, "main", { force: true });
  }
  if (rt.activeFileWatcher && matchesProject(rt.activeFileWatcher.filePath)) {
    rt.activeFileWatcher.refCount = 1;
    unwatchProjectFile(rt, rt.activeFileWatcher.filePath, "main", { force: true });
  }
}

async function runSessionConfigUpdate<T>(
  rt: MainRuntime,
  sessionId: string,
  update: () => Promise<T>
): Promise<T> {
  const previous = rt.sessionConfigUpdates.get(sessionId);
  const pending = previous ? previous.catch(() => undefined).then(update) : update();
  rt.sessionConfigUpdates.set(sessionId, pending);
  try {
    return await pending;
  } finally {
    if (rt.sessionConfigUpdates.get(sessionId) === pending) rt.sessionConfigUpdates.delete(sessionId);
  }
}

export async function quiesceProjectRuntimeForRebind(
  rt: MainRuntime,
  projectId: string,
  previousPath: string
): Promise<void> {
  const sessions = rt.db.listSessions(projectId);
  const tasks = rt.db.listScheduledTasks(projectId);
  await Promise.allSettled(tasks.map((task) => rt.scheduler?.cancel(task.id)));

  for (const sess of sessions) {
    rt.goalDriver?.cancelPendingRound(sess.id);
    rt.turnInboxes?.get(sess.id)?.clear();
    rt.activeTurns.get(sess.id)?.abort(new Error("项目目录已重新关联"));
    clearTurnPermissions(rt, sess.id, { includeLifecycleOwned: true });
  }
  await Promise.allSettled([
    ...sessions.map((sess) => closeLiveSession(rt, sess.id)),
    ...sessions.map((sess) => Promise.resolve(rt.subagents?.disposeSession?.(sess.id))),
    ...sessions.map((sess) => Promise.resolve(rt.sidechatService?.disposeSession?.(sess.id))),
    ...sessions.map((sess) => Promise.resolve(rt.jobRegistry?.disposeSession?.(sess.id))),
  ]);
  await Promise.allSettled(sessions.map((sess) => waitForActiveTurn(rt, sess.id, 3000)));
  for (const sess of sessions) {
    await clearSessionTurnState(rt, sess.id);
    rt.apiSessionApprovedPermissions.delete(sess.id);
    rt.webSearchGrants?.revokeSession(sess.id);
    rt.browserBridge?.clearSession(sess.id);
    rt.cuaKillSwitchTrippedSessions?.delete(sess.id);
    bumpSessionRevision(rt, sess.id);
    await disposeSessionMcpPool(sess.id).catch(() => {});
  }
  if (previousPath) {
    revokeProjectHtmlPreviewGrants(previousPath);
    rt.terminalManager?.disposeProject?.(previousPath);
    unwatchProjectFilesUnderRoot(rt, previousPath);
  }
  rt.workbenchHub?.closeWindowsForProject?.(projectId);
}

export async function removeProjectWithTeardown(rt: MainRuntime, projectId: string): Promise<{ ok: true }> {
  const project = rt.db.getProject(projectId, { includeHidden: true });
  const sessions = rt.db.listSessions(projectId);
  const tasks = rt.db.listScheduledTasks(projectId);
  rt.db.disableProjectScheduledTasks(projectId);
  rt.db.hideProject(projectId);
  await Promise.allSettled(tasks.map((task) => rt.scheduler?.cancel(task.id)));

  const endTeardowns = sessions.map((sess) => beginSessionTeardown(rt, sess.id, "hide"));
  try {
    for (const sess of sessions) {
      rt.goalDriver?.cancelPendingRound(sess.id);
      rt.turnInboxes?.get(sess.id)?.clear();
      rt.activeTurns.get(sess.id)?.abort(new Error("项目已隐藏"));
      clearTurnPermissions(rt, sess.id, { includeLifecycleOwned: true });
    }
    await Promise.allSettled([
      ...sessions.map((sess) => closeLiveSession(rt, sess.id)),
      ...sessions.map((sess) => Promise.resolve(rt.subagents?.disposeSession?.(sess.id))),
      ...sessions.map((sess) => Promise.resolve(rt.sidechatService?.disposeSession?.(sess.id))),
      ...sessions.map((sess) => Promise.resolve(rt.jobRegistry?.disposeSession?.(sess.id))),
    ]);
    await Promise.allSettled(sessions.map((sess) => waitForActiveTurn(rt, sess.id, 3000)));
    for (const sess of sessions) {
      await clearSessionTurnState(rt, sess.id);
      rt.apiSessionApprovedPermissions.delete(sess.id);
      rt.webSearchGrants?.revokeSession(sess.id);
      rt.browserBridge?.clearSession(sess.id);
      rt.autoTitleEligibleSessions.delete(sess.id);
      rt.cuaKillSwitchTrippedSessions?.delete(sess.id);
      clearSessionPrivacyTainted(rt, sess.id);
      bumpSessionRevision(rt, sess.id);
      await disposeSessionMcpPool(sess.id).catch(() => {});
    }
  } finally {
    for (const end of endTeardowns) end();
  }

  if (project?.path) {
    revokeProjectHtmlPreviewGrants(project.path);
    rt.terminalManager?.disposeProject(project.path);
    unwatchProjectFilesUnderRoot(rt, project.path);
  }
  rt.workbenchHub?.closeWindowsForProject?.(projectId);
  if (rt.activeProjectId === projectId) {
    rt.activeProjectId = null;
    rt.clearLoomiExternalSelection?.();
  }
  rt.refreshTray?.();
  await rt.loomCore.settingsChanged();
  return { ok: true };
}

export async function deleteSessionWithTeardown(rt: MainRuntime, sessionId: string): Promise<{ ok: true }> {
  const sess = rt.db.getSession(sessionId);
  const endTeardown = beginSessionTeardown(rt, sessionId, "delete");
  try {
    rt.goalDriver?.cancelPendingRound(sessionId);
    rt.turnInboxes?.get(sessionId)?.clear();
    rt.activeTurns.get(sessionId)?.abort(new Error("对话已删除"));
    clearTurnPermissions(rt, sessionId, { includeLifecycleOwned: true });
    await closeLiveSession(rt, sessionId);
    await waitForActiveTurn(rt, sessionId, 3000);
    await clearSessionTurnState(rt, sessionId);
    bumpSessionRevision(rt, sessionId);
    rt.apiSessionApprovedPermissions.delete(sessionId);
    rt.webSearchGrants?.revokeSession(sessionId);
    rt.browserBridge?.clearSession(sessionId);
    rt.autoTitleEligibleSessions.delete(sessionId);
    rt.cuaKillSwitchTrippedSessions?.delete(sessionId);
    clearSessionPrivacyTainted(rt, sessionId);
    await disposeSessionMcpPool(sessionId).catch(() => {});
    await cleanupSessionCliScreenshots(sess?.providerId, sessionId, {
      dataDir: rt.dataDir,
      codexHome: rt.cachedPreferences?.runtimeEnv?.customVars?.CODEX_HOME,
    }).catch(() => {});
    rt.db.deleteSession(sessionId);
    await rt.loomCore?.sourceChanged?.("chat", sessionId);
  } finally {
    endTeardown();
  }
  return { ok: true };
}

export async function setSessionArchivedWithTeardown(rt: MainRuntime, sessionId: string, archived: boolean) {
  if (archived) {
    const endTeardown = beginSessionTeardown(rt, sessionId, "archive");
    try {
      rt.goalDriver?.cancelPendingRound(sessionId);
      rt.turnInboxes?.get(sessionId)?.clear();
      rt.activeTurns.get(sessionId)?.abort(new Error("对话已归档"));
      invalidateSessionApprovals(rt, sessionId);
      await closeLiveSession(rt, sessionId);
      await waitForActiveTurn(rt, sessionId, 3000);
      await clearSessionTurnState(rt, sessionId);
      rt.browserBridge?.clearSession(sessionId);
      await disposeSessionMcpPool(sessionId).catch(() => {});
      const saved = rt.db.setSessionArchived(sessionId, true);
      await rt.loomCore?.sourceChanged?.("chat", sessionId);
      return saved;
    } finally {
      endTeardown();
    }
  }
  const saved = rt.db.setSessionArchived(sessionId, archived);
  await rt.loomCore?.sourceChanged?.("chat", sessionId);
  return saved;
}

export function updateSessionConfigWithPlanGuard(
  rt: MainRuntime,
  sessionId: string,
  patch: SessionConfigUpdatePatch
) {
  return runSessionConfigUpdate(rt, sessionId, async () => {
    assertAllowedSessionTarget({ providerId: patch.providerId, modelId: patch.modelId });
    const current = rt.db.getSession(sessionId);
    if (!current) throw new Error("会话不存在");
    const isPlanModeActive = () =>
      !isLoomiSessionId(sessionId) &&
      Boolean(
        rt.sessionWorkflows
          ? rt.sessionWorkflows.getPlanMode(sessionId)
          : rt.db.getSessionPlanMode?.(sessionId)
      );
    if (patch.modeId && isPermissiveAcpMode(patch.modeId) && isPlanModeActive()) {
      throw new Error("计划模式下禁止切换到自动或完全访问模式，请先关闭计划模式。");
    }
    const providerChanged = Boolean(patch.providerId && patch.providerId !== current.providerId);
    const changesTarget =
      providerChanged ||
      (patch.modelId !== undefined && patch.modelId !== current.modelId) ||
      (patch.modeId !== undefined && patch.modeId !== current.modeId);
    if (changesTarget) {
      if (rt.activeTurns.has(sessionId)) throw new Error("请先停止当前回复，再切换模型或授权模式。");
      invalidateSessionApprovals(rt, sessionId);
    }
    if (
      providerChanged ||
      (patch.modelId !== undefined && patch.modelId !== current.modelId && rt.db.historyScope?.(sessionId)) ||
      (patch.modeId === null &&
        (current.modeId !== null || rt.liveSessions.get(sessionId)?.client.isConnected))
    )
      await closeLiveSession(rt, sessionId);

    const live = rt.liveSessions.get(sessionId);
    const { modeId, modelId, ...otherChanges } = patch;
    const liveUpdate = live?.client.isConnected && !providerChanged;
    let updatedSession = rt.db.updateSessionConfig(
      sessionId,
      liveUpdate
        ? {
            ...otherChanges,
            ...(!modelId ? { modelId } : {}),
            ...(!modeId ? { modeId } : {}),
          }
        : patch
    );
    if (patch.loomReferenceEnabled !== undefined) await rt.loomCore?.sourceChanged?.("chat", sessionId);
    let config: ProviderConfigState | null = null;
    const projectPath = rt.db.getProject(current.projectId)?.path ?? rt.dataDir;

    const modelOrThoughtOrModeChanged =
      patch.modelId !== undefined || patch.thoughtLevel !== undefined || patch.modeId !== undefined;

    if (live && live.client.isConnected && !providerChanged) {
      if (
        patch.modelId &&
        !live.configState.modelConfigId &&
        live.configState.currentModelId !== patch.modelId
      )
        throw new Error("当前引擎未提供模型切换能力。");
      if (patch.modelId && live.configState.modelConfigId) {
        const res = await live.client.setConfigOption(live.configState.modelConfigId, patch.modelId);
        live.configState = extractProviderConfigState(
          live.providerId,
          res.configOptions,
          undefined,
          live.configState
        );
        if (live.configState.currentModelId !== patch.modelId) {
          await closeLiveSession(rt, sessionId);
          throw new Error("引擎未确认所选模型，已断开连接，请重新选择。");
        }
        let nextLiveMode = live.configState.currentModeId ?? updatedSession.modeId ?? null;
        if (isPlanModeActive() && isPermissiveAcpMode(nextLiveMode)) {
          const safeMode = selectPlanSafeAcpMode(live.configState.modes, updatedSession.modeId);
          if (safeMode && safeMode !== live.configState.currentModeId) {
            try {
              await applyAcpMode(live, safeMode);
            } catch {
              await closeLiveSession(rt, sessionId);
            }
          } else {
            await closeLiveSession(rt, sessionId);
          }
          nextLiveMode = !isPermissiveAcpMode(live.configState.currentModeId)
            ? (live.configState.currentModeId ?? null)
            : (safeMode ??
              (isPermissiveAcpMode(updatedSession.modeId) ? null : (updatedSession.modeId ?? null)));
        }
        updatedSession = rt.db.updateSessionConfig(sessionId, {
          modelId: live.configState.currentModelId,
          thoughtLevel: live.configState.currentThoughtLevel,
          modeId: nextLiveMode,
        });
      }
      if (patch.thoughtLevel && live.configState.thoughtConfigId) {
        const res = await live.client.setConfigOption(live.configState.thoughtConfigId, patch.thoughtLevel);
        live.configState = extractProviderConfigState(
          live.providerId,
          res.configOptions,
          undefined,
          live.configState
        );
        updatedSession = rt.db.updateSessionConfig(sessionId, {
          thoughtLevel: live.configState.currentThoughtLevel,
        });
      }
      if (patch.modeId) {
        if (isPlanModeActive() && isPermissiveAcpMode(patch.modeId)) {
          throw new Error("计划模式下禁止切换到自动或完全访问模式，请先关闭计划模式。");
        }
        try {
          await applyAcpMode(live, patch.modeId);
        } catch (error) {
          // A failed acknowledgement leaves the engine state uncertain. Reconnect using
          // the last saved choice, including when a notification raced the rejection.
          await closeLiveSession(rt, sessionId);
          updatedSession = rt.db.updateSessionConfig(sessionId, {
            modeId: current.modeId ?? null,
            resetAcp: true,
          });
          sendEvent(rt, { type: "session_updated", sessionId, session: updatedSession });
          throw error;
        }
        if (isPlanModeActive() && isPermissiveAcpMode(live.configState.currentModeId)) {
          const safeFallback =
            selectPlanSafeAcpMode(live.configState.modes, current.modeId) ??
            (isPermissiveAcpMode(current.modeId) ? null : (current.modeId ?? null));
          await closeLiveSession(rt, sessionId);
          updatedSession = rt.db.updateSessionConfig(sessionId, {
            modeId: safeFallback,
            resetAcp: true,
          });
          sendEvent(rt, { type: "session_updated", sessionId, session: updatedSession });
          throw new Error("计划模式下禁止切换到自动或完全访问模式，请先关闭计划模式。");
        }
        updatedSession = rt.db.updateSessionConfig(sessionId, { modeId: live.configState.currentModeId });
      }
      config = live.configState;
    } else if (providerChanged || modelOrThoughtOrModeChanged) {
      config = await probeProviderConfig(rt, updatedSession.providerId, projectPath);
      if (providerChanged) {
        const preferredMode =
          rt.cachedPreferences.defaultModesByProvider?.[updatedSession.providerId] ?? null;
        const defaultMode = config.modes?.some((m) => m.value === preferredMode)
          ? preferredMode
          : (config.currentModeId ?? null);
        let resolvedMode: string | null = defaultMode;
        if (isPlanModeActive()) {
          const explicitSafeMode =
            patch.modeId &&
            !isPermissiveAcpMode(patch.modeId) &&
            (!config.modes?.length || config.modes.some((m) => m.value === patch.modeId))
              ? patch.modeId
              : null;
          const safeMode = selectPlanSafeAcpMode(config.modes, explicitSafeMode ?? defaultMode);
          resolvedMode =
            explicitSafeMode ?? safeMode ?? (isPermissiveAcpMode(defaultMode) ? null : defaultMode);
        } else if (
          patch.modeId &&
          (!config.modes?.length || config.modes.some((m) => m.value === patch.modeId))
        ) {
          resolvedMode = patch.modeId;
        }
        updatedSession = rt.db.updateSessionConfig(sessionId, {
          modelId: config.currentModelId,
          thoughtLevel: config.currentThoughtLevel,
          modeId: resolvedMode,
        });
        sendEvent(rt, {
          type: "commands_updated",
          sessionId,
          providerId: updatedSession.providerId,
          commands: config.commands ?? [],
        });
      } else if (
        patch.modelId !== undefined &&
        patch.thoughtLevel === undefined &&
        updatedSession.thoughtLevel
      ) {
        const nextLevels = thoughtLevelsForModel(config, patch.modelId);
        if (!nextLevels.some((lvl) => lvl.value === updatedSession.thoughtLevel)) {
          updatedSession = rt.db.updateSessionConfig(sessionId, { thoughtLevel: null });
        }
      }
    } else {
      config = rt.providerConfigCache.scope(updatedSession.providerId, projectPath).state ?? null;
    }

    return { session: updatedSession, config };
  });
}
