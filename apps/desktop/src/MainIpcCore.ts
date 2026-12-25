import { formatSessionMarkdownExport } from "./ChatWordExport.js";
import { registerApiProfiles } from "./MainIpcApiProfiles.js";
import { registerCoreSettingsIpc } from "./MainIpcSettings.js";
import { realpathSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { dialog } from "electron";
import { t } from "@veloom/shared/I18nRuntime.js";
import { isContainedPath } from "@veloom/shared/SecurityRules.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { z } from "zod";
import {
  buildApiProviderInfo,
  extractApiProfileId,
  extractProviderConfigState,
  isApiProviderId,
  testSingleCliProvider,
} from "../../../packages/acp-gateway/src/Index.js";
import type { MatterTurnTarget } from "../../../packages/shared/src/MatterAttachment.js";
import { ownsLoomFrame } from "./CoreLoomIpc.js";
import { createTextFile, isExistingFile } from "../../../packages/shared/src/ProjectFiles.js";
import type {
  AcpProviderId,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
} from "../../../packages/shared/src/Types.js";
import { selectPlanSafeAcpMode } from "./MainAcpConfig.js";
import { applyAcpMode, isPermissiveAcpMode, probeProviderConfig } from "./MainAcpSession.js";
import { revokeProjectHtmlPreviewGrants } from "./LocalHtmlPreviewServer.js";
import { listProviderMentionContext } from "./ProviderMentionContext.js";
import { CODEX_ISOLATED_CLI_VERSION_RE, detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { registerSearchAndUsageIpc } from "./MainIpcSearchUsage.js";
import { registerPhase2Ipc } from "./MainIpcPhase2.js";
import { registerAgentIpc } from "./MainIpcAgent.js";
import { registerUsabilityIpc } from "./MainIpcUsability.js";
import { beginSessionTeardown, clearSessionTurnState, waitForActiveTurn } from "./MainTurnHelpers.js";
import { disposeSessionMcpPool } from "./SessionMcpPool.js";
import { ensureDefaultPersonalProject, isLoomiSessionId } from "./LoomiSessionPool.js";
import {
  assertInsideProject,
  buildCliSpawnEnv,
  bumpSessionRevision,
  invalidateSessionApprovals,
  clearTurnPermissions,
  closeLiveSession,
  sendEvent,
  unwatchProjectFile,
  type MainRuntime,
} from "./MainRuntime.js";
import { cleanupSessionCliScreenshots } from "./CliToolMediaStore.js";
import { executeChatTurn } from "./MainTurnExecution.js";
import { compactSessionHistory } from "./SettingsSystemIpc.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";

function unwatchProjectFilesUnderRoot(rt: MainRuntime, projectPath: string): void {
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
    unwatchProjectFile(rt, entry.filePath);
  }
  if (rt.activeFileWatcher && matchesProject(rt.activeFileWatcher.filePath)) {
    rt.activeFileWatcher.refCount = 1;
    unwatchProjectFile(rt, rt.activeFileWatcher.filePath);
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

export function registerCoreIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");
  const idArg = z.tuple([z.string().min(1)]);
  const idAndBoolArgs = z.tuple([z.string().min(1), z.boolean()]);
  const twoIdsArgs = z.tuple([z.string().min(1), z.string().min(1)]);

  registerUsabilityIpc(rt);
  handle("veloom:providers:list", async () => {
    const [acpProviders, apiProfiles] = await Promise.all([
      detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true, includeAuthStatus: true }),
      rt.configStore.listApiProfiles(),
    ]);
    return [...acpProviders, ...apiProfiles.map(buildApiProviderInfo)];
  });

  handle("veloom:providers:testCli", async (_e, providerId: AcpProviderId, customPath?: string | null) => {
    const effectivePath =
      customPath !== undefined && customPath !== null
        ? customPath
        : (rt.cachedPreferences.cliOverrides[providerId]?.cliPath ?? null);
    const dynamicRecipes = await rt.cliAgentInstaller.loadCachedDynamicRecipes();
    const res = await testSingleCliProvider(
      providerId,
      rt.appRoot,
      effectivePath,
      buildCliSpawnEnv(effectivePath, rt.cliAgentInstaller.getSearchDirs()),
      {
        cliOverrides: rt.cachedPreferences.cliOverrides,
        extraSearchDirs: rt.cliAgentInstaller.getSearchDirs(),
        dynamicRecipes,
      }
    );
    if (
      res.ok &&
      providerId === "codex" &&
      rt.cachedPreferences.codexSessionIsolation !== false &&
      !CODEX_ISOLATED_CLI_VERSION_RE.test(res.version ?? "")
    ) {
      return {
        ...res,
        ok: false,
        launchCommand: null,
        error: "已开启 Codex 临时会话隔离，当前仅验证了 CLI 0.172.0，暂不可用于会话连接。",
      };
    }
    return res;
  });

  handle(
    "veloom:providers:getConfig",
    async (_e, providerId: ProviderId, sessionId: string | null, projectId?: string | null) => {
      if (isApiProviderId(providerId)) {
        return probeProviderConfig(rt, providerId, rt.appRoot);
      }
      if (sessionId) {
        const live = rt.liveSessions.get(sessionId);
        if (live && live.providerId === providerId && live.client.isConnected) {
          return live.configState;
        }
      }
      const targetProject =
        (sessionId && rt.db.getSession(sessionId)?.projectId) || projectId || rt.activeProjectId;
      const cwd =
        (targetProject ? rt.db.getProject(targetProject)?.path : rt.db.listProjects()[0]?.path) ?? rt.appRoot;
      return probeProviderConfig(rt, providerId, cwd);
    }
  );

  handle(
    "veloom:providers:listMentionContext",
    async (_e, providerId: ProviderId, projectRoot?: string | null) => {
      return listProviderMentionContext(rt, providerId, projectRoot);
    }
  );

  registerApiProfiles(rt);

  handle("veloom:projects:list", () => rt.db.listProjects());

  handle("veloom:projects:pick", async () => {
    const result = await dialog.showOpenDialog({
      title: t("rt.dialog.pickProjectTitle"),
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const folderPath = await realpath(result.filePaths[0]);
    return rt.db.upsertProject(basename(folderPath), folderPath);
  });

  handle("veloom:projects:ensureDefault", async () => ensureDefaultPersonalProject(rt));

  handle(
    "veloom:projects:remove",
    async (_e, projectId: string) => {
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
        await Promise.allSettled(sessions.map((sess) => closeLiveSession(rt, sess.id)));
        await Promise.allSettled(sessions.map((sess) => waitForActiveTurn(rt, sess.id, 3000)));
        for (const sess of sessions) {
          await clearSessionTurnState(rt, sess.id);
          rt.apiSessionApprovedPermissions.delete(sess.id);
          rt.webSearchGrants?.revokeSession(sess.id);
          rt.browserBridge?.clearSession(sess.id);
          rt.autoTitleEligibleSessions.delete(sess.id);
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
      if (rt.activeProjectId === projectId) {
        rt.activeProjectId = null;
        rt.clearLoomiExternalSelection?.();
      }
      rt.refreshTray?.();
      await rt.loomCore.settingsChanged();
      return { ok: true };
    },
    { argsSchema: idArg }
  );

  handle(
    "veloom:sessions:list",
    (_e, projectId: string, query?: string) => {
      if (!query?.trim()) {
        rt.db.pruneDuplicateEmptySessions(projectId, new Set(rt.activeTurns.keys()));
      }
      return rt.db.listSessions(projectId, query);
    },
    { argsSchema: z.tuple([z.string().min(1), z.string().optional()]) }
  );

  handle(
    "veloom:sessions:create",
    (_e, projectId: string, providerId: ProviderId, title?: string, mode?: "fresh") => {
      const normalizedTitle = title?.trim();
      if (mode === "fresh") return rt.db.createSession(projectId, providerId, normalizedTitle || "新对话");
      if (!normalizedTitle || normalizedTitle === "新对话") {
        return rt.db.createOrReuseEmptySession(projectId, providerId, new Set(rt.activeTurns.keys()));
      }
      return rt.db.createSession(projectId, providerId, normalizedTitle);
    }
  );

  handle(
    "veloom:sessions:delete",
    async (_e, sessionId: string) => {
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
    },
    { argsSchema: idArg }
  );

  handle(
    "veloom:sessions:rename",
    (_e, sessionId: string, title: string) => {
      rt.autoTitleEligibleSessions.delete(sessionId);
      return rt.db.renameSession(sessionId, title);
    },
    { argsSchema: z.tuple([z.string().min(1), z.string()]) }
  );

  handle(
    "veloom:sessions:setPinned",
    (_e, sessionId: string, pinned: boolean) => rt.db.setSessionPinned(sessionId, pinned),
    { argsSchema: idAndBoolArgs }
  );

  handle(
    "veloom:sessions:setArchived",
    async (_e, sessionId: string, archived: boolean) => {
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
    },
    { argsSchema: idAndBoolArgs }
  );

  handle(
    "veloom:sessions:moveToGroup",
    (_e, sessionId: string, groupId: string | null) => rt.db.moveSessionToGroup(sessionId, groupId),
    { argsSchema: z.tuple([z.string().min(1), z.string().nullable()]) }
  );

  handle(
    "veloom:sessions:reorder",
    (_e, projectId: string, sourceSessionId: string, targetSessionId: string) =>
      rt.db.reorderSessions(projectId, sourceSessionId, targetSessionId),
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1), z.string().min(1)]) }
  );

  handle("veloom:sessions:getOrg", (_e, projectId: string) => rt.db.getOrganization(projectId), {
    argsSchema: idArg,
  });

  handle(
    "veloom:sessions:updateOrg",
    (_e, projectId: string, patch: Parameters<MainRuntime["db"]["updateOrganization"]>[1]) =>
      rt.db.updateOrganization(projectId, patch)
  );

  handle(
    "veloom:sessions:createGroup",
    (_e, projectId: string, name: string) => rt.db.createGroup(projectId, name),
    { argsSchema: z.tuple([z.string().min(1), z.string()]) }
  );

  handle(
    "veloom:sessions:renameGroup",
    (_e, projectId: string, groupId: string, name: string) => rt.db.renameGroup(projectId, groupId, name),
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1), z.string()]) }
  );

  handle(
    "veloom:sessions:removeGroup",
    (_e, projectId: string, groupId: string) => rt.db.removeGroup(projectId, groupId),
    { argsSchema: twoIdsArgs }
  );

  handle(
    "veloom:sessions:updateConfig",
    async (
      _e,
      sessionId: string,
      patch: {
        providerId?: ProviderId;
        modelId?: string | null;
        thoughtLevel?: string | null;
        modeId?: string | null;
        loomReferenceEnabled?: boolean;
        linkedActionId?: string | null;
      }
    ) =>
      runSessionConfigUpdate(rt, sessionId, async () => {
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
          (patch.modelId !== undefined &&
            patch.modelId !== current.modelId &&
            rt.db.historyScope?.(sessionId)) ||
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
        const projectPath = rt.db.getProject(current.projectId)?.path ?? rt.appRoot;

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
            const res = await live.client.setConfigOption(
              live.configState.thoughtConfigId,
              patch.thoughtLevel
            );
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
          }
        } else {
          config = rt.providerConfigCache.scope(updatedSession.providerId, projectPath).state ?? null;
        }

        return { session: updatedSession, config };
      })
  );

  handle("veloom:sessions:getMessages", (_e, sessionId: string) => rt.db.listMessages(sessionId), {
    argsSchema: idArg,
  });

  handle("veloom:sessions:compact", async (_e, sessionId: string) => compactSessionHistory(rt, sessionId), {
    argsSchema: idArg,
  });

  handle(
    "veloom:sessions:exportMarkdown",
    async (_e, params: { sessionId: string; messageId?: string; saveToSpace?: boolean }) => {
      const sess = rt.db.getSession(params.sessionId);
      if (!sess) return { ok: false, error: "会话不存在" };
      const project = rt.db.getProject(sess.projectId);
      const messages = rt.db.listMessages(params.sessionId);

      const formatted = formatSessionMarkdownExport({
        readPanel: (request) => rt.db.surface(request),
        sess,
        projectName: project?.name,
        messages,
        messageId: params.messageId,
      });
      if (!formatted.ok) return formatted;
      const { markdown, defaultName } = formatted;

      if (params.saveToSpace && project) {
        try {
          const archiveDir = await assertInsideProject(
            rt,
            join(project.path, SPACE_INBOX_DIR_NAME),
            project.path,
            true
          );
          await mkdir(archiveDir, { recursive: true });
          const stem = defaultName.replace(/\.md$/i, "");
          for (let suffix = 0; ; suffix += 1) {
            const targetPath = join(archiveDir, suffix === 0 ? defaultName : `${stem}-${suffix}.md`);
            try {
              await createTextFile(targetPath, markdown);
              return { ok: true, savedPath: targetPath };
            } catch (error) {
              if (!isExistingFile(error)) throw error;
            }
          }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      const res = await dialog.showSaveDialog({
        title: t("rt.dialog.exportMdTitle"),
        defaultPath: project ? join(project.path, defaultName) : defaultName,
        filters: [{ name: "Markdown 文档", extensions: ["md"] }],
      });
      if (res.canceled || !res.filePath) {
        return { ok: false, canceled: true };
      }
      await writeFile(res.filePath, markdown, "utf8");
      return { ok: true, savedPath: res.filePath };
    }
  );

  handle(
    "veloom:chat:send",
    async (
      event,
      sessionId: string,
      text: string,
      attachments?: PromptAttachment[],
      expected?: MatterTurnTarget,
      webSearch?: import("@veloom/shared/WebSearchTypes.js").WebSearchTurnRequest,
      access?: import("@veloom/shared/TaskAccess.js").TaskAccess
    ) => {
      if (
        Array.isArray(attachments) &&
        attachments.some((a) => a?.kind === "loom_note") &&
        (!expected || !ownsLoomFrame(rt, event))
      ) {
        return { ok: false, error: "请从主窗口重新选择脉络资料与对话模型" };
      }
      rt.jobRegistry?.resetWakeCounter(sessionId);
      rt.crossSessionGuard?.onHumanTurn(sessionId);
      return executeChatTurn(rt, sessionId, text, attachments, undefined, expected, webSearch, access);
    },
    { onDeny: () => ({ ok: false, error: "请从主窗口重新选择脉络资料与对话模型" }) }
  );

  handle(
    "veloom:chat:retryFromMessage",
    async (
      _e,
      sessionId: string,
      messageId: string,
      editedText?: string,
      expected?: MatterTurnTarget,
      access?: import("@veloom/shared/TaskAccess.js").RetryAccess
    ) => {
      const messages = rt.db.listMessages(sessionId);
      const idx = messages.findIndex((m) => m.id === messageId);
      if (idx === -1) return { ok: false, error: "找不到目标消息" };

      let targetUser = messages[idx].role === "user" ? messages[idx] : null;
      if (!targetUser) {
        for (let i = idx - 1; i >= 0; i -= 1) {
          if (messages[i].role === "user") {
            targetUser = messages[i];
            break;
          }
        }
      }
      if (!targetUser) return { ok: false, error: "未找到对应的用户提问，无法重新生成" };

      const nextText = editedText !== undefined ? editedText.trim() : targetUser.content;
      const nextAttachments = targetUser.attachments;
      const hasLoomNote = Boolean(nextAttachments?.some((a) => a.kind === "loom_note"));
      const hasLibraryNote = Boolean(nextAttachments?.some((a) => a.kind === "loom_note" && a.library));
      if (hasLoomNote && !ownsLoomFrame(rt, _e)) {
        return { ok: false, error: "请从主窗口操作脉络资料" };
      }
      if (!nextText && (!nextAttachments || nextAttachments.length === 0)) {
        return { ok: false, error: "消息内容不能为空" };
      }
      let retryTarget = expected;
      if (!retryTarget && hasLoomNote && !hasLibraryNote) {
        const sess = rt.db.getSession(sessionId);
        const state = await rt.loomCore?.overview?.().catch(() => undefined);
        if (sess && state) {
          let modelId = sess.modelId;
          if (!modelId && isApiProviderId(sess.providerId)) {
            const prof = (await rt.configStore.listApiProfiles().catch(() => [])).find(
              (p) => p.id === extractApiProfileId(sess.providerId) && p.enabled
            );
            modelId = prof?.defaultModel || prof?.models[0] || null;
          }
          retryTarget = {
            projectId: sess.projectId,
            providerId: sess.providerId,
            modelId,
            scopeRevision: state.options.revision,
            ...(state.options.chatInstances?.[sess.providerId]
              ? { instanceId: state.options.chatInstances[sess.providerId] }
              : {}),
          };
        }
      }

      return executeChatTurn(
        rt,
        sessionId,
        nextText,
        nextAttachments,
        {
          messages,
          fromIndex: messages.indexOf(targetUser),
        },
        retryTarget,
        undefined,
        access
      );
    },
    { onDeny: () => ({ ok: false, error: "请从主窗口操作脉络资料" }) }
  );

  handle(
    "veloom:chat:cancel",
    async (_e, sessionId: string) => {
      rt.goalDriver?.cancelPendingRound(sessionId);
      const turn = rt.activeTurns.get(sessionId);
      turn?.abort(new Error("已手动停止生成"));
      clearTurnPermissions(rt, sessionId);
      const entry = rt.liveSessions.get(sessionId);
      if (entry) {
        await entry.client.cancel().catch(() => {});
        if (turn) {
          setTimeout(() => {
            if (rt.activeTurns.get(sessionId) === turn && rt.liveSessions.get(sessionId) === entry) {
              void closeLiveSession(rt, sessionId).catch(() => {});
            }
          }, 2600).unref();
        }
      }
      return { ok: true };
    },
    { argsSchema: idArg }
  );

  handle(
    "veloom:chat:respondPermission",
    (e, requestId: string, optionId: string | null) => {
      if (rt.mainWindow && !rt.mainWindow.isDestroyed() && e.sender.id !== rt.mainWindow.webContents.id) {
        return { ok: false };
      }
      const resolver = rt.pendingPermissions.get(requestId);
      if (resolver) {
        rt.pendingPermissions.delete(requestId);
        resolver.resolve(optionId);
        sendEvent(rt, { type: "permission_resolved", sessionId: resolver.sessionId, requestId });
      }
      return { ok: true };
    },
    { argsSchema: z.tuple([z.string().min(1), z.string().nullable()]) }
  );

  handle(
    "veloom:chat:respondElicitation",
    (
      e,
      requestId: string,
      decision: import("../../../packages/shared/src/Types.js").ElicitationDecisionPayload,
      sessionId?: string
    ) => {
      if (rt.mainWindow && !rt.mainWindow.isDestroyed() && e.sender.id !== rt.mainWindow.webContents.id) {
        return { ok: false };
      }
      const resolver = rt.pendingElicitations.get(requestId);
      if (!resolver) return { ok: false };
      if (sessionId && resolver.sessionId !== sessionId) return { ok: false };
      rt.pendingElicitations.delete(requestId);
      const safeDecision: import("../../../packages/shared/src/Types.js").ElicitationDecisionPayload =
        decision &&
        (decision.action === "accept" || decision.action === "decline" || decision.action === "cancel")
          ? decision
          : { action: "cancel" };
      resolver.resolve(safeDecision);
      sendEvent(rt, { type: "elicitation_resolved", sessionId: resolver.sessionId, requestId });
      return { ok: true };
    }
  );

  registerCoreSettingsIpc(rt);
  registerSearchAndUsageIpc(rt);
  registerPhase2Ipc(rt);
  registerAgentIpc(rt);
}
