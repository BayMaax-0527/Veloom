import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  buildApiProviderInfo,
  extractApiProfileId,
  isApiProviderId,
  testSingleCliProvider,
} from "@veloom/acp-gateway";
import type { AcpProviderId, PromptAttachment, ProviderId } from "@veloom/shared";
import { assertAllowedSessionTarget } from "@veloom/shared/BlockedProviders.js";
import { getActiveLocale, t } from "@veloom/shared/I18nRuntime.js";
import type { MatterTurnTarget } from "@veloom/shared/MatterAttachment.js";
import { createTextFile, isExistingFile } from "@veloom/shared/ProjectFiles.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SensitivePathRules.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { app, dialog } from "electron";
import { z } from "zod";
import { revokeTemporaryAttachmentPaths } from "./ChatAttachments.js";
import { formatSessionMarkdownExport } from "./ChatWordExport.js";
import { ownsLoomFrame } from "./CoreLoomIpc.js";
import { readTranscript } from "./DatabaseMessages.js";
import { normalizeProjectPathForCompare } from "./DatabaseSchema.js";
import { revokeProjectHtmlPreviewGrants } from "./LocalHtmlPreviewServer.js";
import { revokeSelectedFiles } from "./LoomiFiles.js";
import { ensureDefaultPersonalProject } from "./LoomiSessionPool.js";
import { probeProviderConfig } from "./MainAcpSession.js";
import { revokeAttestedNativeDropPaths } from "./NativeDropGuard.js";
import { registerAgentIpc } from "./MainIpcAgent.js";
import { registerApiProfiles } from "./MainIpcApiProfiles.js";
import { CODEX_ISOLATED_CLI_VERSION_RE, detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { registerPhase2Ipc } from "./MainIpcPhase2.js";
import { registerSearchAndUsageIpc } from "./MainIpcSearchUsage.js";
import {
  deleteSessionWithTeardown,
  removeProjectWithTeardown,
  type SessionConfigUpdatePatch,
  setSessionArchivedWithTeardown,
  unwatchProjectFilesUnderRoot,
  updateSessionConfigWithPlanGuard,
} from "./MainIpcSessionLifecycle.js";
import { registerCoreSettingsIpc } from "./MainIpcSettings.js";
import { registerUsabilityIpc } from "./MainIpcUsability.js";
import {
  assertInsideProject,
  buildCliSpawnEnv,
  markAppWritten,
  clearTurnPermissions,
  closeLiveSession,
  type MainRuntime,
  sendEvent,
} from "./MainRuntime.js";
import { executeChatTurn } from "./MainTurnExecution.js";
import { listProviderMentionContext } from "./ProviderMentionContext.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { sanitizeRuntimeEnvVars } from "./SecurityRules.js";
import { compactSessionHistory } from "./SettingsSystemIpc.js";
import { createShowcaseWorkspace } from "./ShowcaseStarter.js";
import {
  annotateProjectPathStatus,
  copyLegacyWorkspaceFiles,
  isInsideAppDataDir,
  rebindProjectPath,
} from "./UserDataIsolation.js";

export function registerCoreIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");
  const handleShared = createScopedIpcRegistrar(rt, "main-or-loomi");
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
    const extraSearchDirs = [
      ...rt.cliAgentInstaller.getSearchDirs(),
      ...(rt.cachedPreferences.runtimeEnv?.extraPathDirs ?? []),
    ];
    const customVars = sanitizeRuntimeEnvVars(rt.cachedPreferences.runtimeEnv?.customVars);
    const baseEnv = Object.keys(customVars).length > 0 ? { ...process.env, ...customVars } : process.env;
    const res = await testSingleCliProvider(
      providerId,
      rt.appRoot,
      effectivePath,
      buildCliSpawnEnv(effectivePath, extraSearchDirs, undefined, { baseEnv }),
      {
        cliOverrides: rt.cachedPreferences.cliOverrides,
        extraSearchDirs,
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
        (targetProject ? rt.db.getProject(targetProject)?.path : rt.db.listProjects()[0]?.path) ?? rt.dataDir;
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

  handle("veloom:projects:list", () =>
    rt.db.listProjects().map((proj) => annotateProjectPathStatus(rt.dataDir, proj))
  );

  handle("veloom:projects:pick", async () => {
    const result = await dialog.showOpenDialog({
      title: t("rt.dialog.pickProjectTitle"),
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const folderPath = await realpath(result.filePaths[0]);
    if (isInsideAppDataDir(rt.dataDir, folderPath)) {
      throw new Error(
        "不能将应用内部数据目录作为项目文件夹（卸载或清理应用时会清空该目录），请选择独立的本地文件夹"
      );
    }
    return annotateProjectPathStatus(rt.dataDir, rt.db.upsertProject(basename(folderPath), folderPath));
  });

  handle("veloom:projects:createShowcase", async () => {
    let defaultPath: string | undefined;
    try {
      defaultPath = app.getPath("documents");
    } catch {
      defaultPath = undefined;
    }
    const picked = await dialog.showOpenDialog({
      title: t("rt.dialog.pickShowcaseParentTitle"),
      defaultPath,
      properties: ["openDirectory", "createDirectory"],
    });
    if (picked.canceled || picked.filePaths.length === 0) return null;
    const resolvedParent = picked.filePaths[0]!;
    const { targetDir } = await createShowcaseWorkspace({
      appRoot: rt.appRoot,
      dataDir: rt.dataDir,
      parentDir: resolvedParent,
      locale: getActiveLocale(),
    });
    return annotateProjectPathStatus(rt.dataDir, rt.db.upsertProject(basename(targetDir), targetDir));
  });

  handle("veloom:projects:ensureDefault", async () => {
    const proj = await ensureDefaultPersonalProject(rt);
    return proj ? annotateProjectPathStatus(rt.dataDir, proj) : null;
  });

  handle("veloom:projects:remove", (_e, projectId: string) => removeProjectWithTeardown(rt, projectId), {
    argsSchema: idArg,
  });

  handle(
    "veloom:projects:rebindPath",
    async (_e, projectId: string, options?: { folderPath?: string; migrateLegacyFiles?: boolean }) => {
      try {
        const current = rt.db.getProject(projectId, { includeHidden: true });
        if (!current) return { ok: false, error: "未找到该项目" };
        let targetDir = options?.folderPath?.trim() || "";
        if (targetDir) {
          const realCand = await realpath(targetDir).catch(() => null);
          if (
            !realCand ||
            (!rt.selectedExternalPaths.has(targetDir) && !rt.selectedExternalPaths.has(realCand))
          ) {
            return { ok: false, error: "请通过系统文件夹选择器选择新的项目目录" };
          }
          targetDir = realCand;
        } else {
          const picked = await dialog.showOpenDialog({
            title: "选择新的项目文件夹",
            properties: ["openDirectory", "createDirectory"],
          });
          if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true };
          targetDir = picked.filePaths[0];
        }
        const resolvedDir = await realpath(targetDir);
        const dirStat = await stat(resolvedDir);
        if (!dirStat.isDirectory()) {
          return { ok: false, error: "请选择文件夹而不是单个文件" };
        }
        if (dirname(resolvedDir) === resolvedDir) {
          return { ok: false, error: "不能将磁盘根目录关联为项目文件夹，请选择具体子目录" };
        }
        if (isInsideAppDataDir(rt.dataDir, resolvedDir)) {
          return {
            ok: false,
            error: "不能将项目关联到应用内部数据目录中，请选择独立的本地文件夹",
          };
        }
        const homeDir = homedir();
        if (
          normalizeProjectPathForCompare(resolvedDir) === normalizeProjectPathForCompare(homeDir) ||
          isBlockedSensitiveHostPath({
            realTargetPath: resolvedDir,
            dataDir: rt.dataDir,
          }).blocked
        ) {
          return {
            ok: false,
            error: "不能将用户主目录或系统敏感目录关联为项目文件夹，请选择具体子目录",
          };
        }
        const targetKey = normalizeProjectPathForCompare(resolvedDir);
        const existingConflict = rt.db
          .listProjects()
          .find((p) => p.id !== projectId && normalizeProjectPathForCompare(p.path) === targetKey);
        if (existingConflict) {
          return { ok: false, error: "所选文件夹已绑定到另一个项目，请选择其他目录" };
        }
        let copiedFiles = 0;
        let skippedConflicts = 0;
        if (options?.migrateLegacyFiles && isInsideAppDataDir(rt.dataDir, current.path)) {
          const migrated = await copyLegacyWorkspaceFiles(current.path, resolvedDir);
          copiedFiles = migrated.copiedFiles;
          skippedConflicts = migrated.skippedConflicts;
        }
        const updated = rebindProjectPath(rt.db, projectId, resolvedDir);
        const sessions = rt.db.listSessions(projectId);
        await Promise.allSettled(sessions.map((sess) => closeLiveSession(rt, sess.id)));
        revokeProjectHtmlPreviewGrants(current.path);
        rt.terminalManager?.disposeProject?.(current.path);
        unwatchProjectFilesUnderRoot(rt, current.path);
        rt.workbenchHub?.closeWindowsForProject?.(projectId);
        await rt.loomCore.settingsChanged().catch(() => {});
        return {
          ok: true,
          project: annotateProjectPathStatus(rt.dataDir, updated),
          copiedFiles,
          skippedConflicts,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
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
      assertAllowedSessionTarget({ providerId });
      const normalizedTitle = title?.trim();
      if (mode === "fresh") return rt.db.createSession(projectId, providerId, normalizedTitle || "新对话");
      if (!normalizedTitle || normalizedTitle === "新对话") {
        const sess = rt.db.createOrReuseEmptySession(projectId, providerId, new Set(rt.activeTurns.keys()));
        rt.goalDriver?.disposeSession(sess.id);
        rt.sessionWorkflows?.disposeSession(sess.id);
        return sess;
      }
      return rt.db.createSession(projectId, providerId, normalizedTitle);
    }
  );

  handle("veloom:sessions:delete", (_e, sessionId: string) => deleteSessionWithTeardown(rt, sessionId), {
    argsSchema: idArg,
  });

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
    (_e, sessionId: string, archived: boolean) => setSessionArchivedWithTeardown(rt, sessionId, archived),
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

  handle("veloom:sessions:updateConfig", (_e, sessionId: string, patch: SessionConfigUpdatePatch) =>
    updateSessionConfigWithPlanGuard(rt, sessionId, patch)
  );

  handle(
    "veloom:sessions:getMessagesSince",
    (_e, sessionId: string, token: string | null) => readTranscript(rt.db.getRawDatabase(), sessionId, token),
    {
      argsSchema: z.tuple([z.string().min(1), z.string().uuid().nullable()]),
    }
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
              markAppWritten(rt, targetPath);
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
      access?: import("@veloom/shared/TaskAccess.js").TaskAccess,
      turnFlags?: import("@veloom/shared/CoreTypes.js").ChatTurnFlags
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
      return executeChatTurn(
        rt,
        sessionId,
        text,
        attachments,
        undefined,
        expected,
        webSearch,
        access,
        turnFlags
      );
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
      if (rt.activeTurns.has(sessionId)) {
        return { ok: false, error: "当前对话正在生成" };
      }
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
      const targetUserIndex = messages.indexOf(targetUser);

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

      if (rt.activeTurns.has(sessionId)) {
        return { ok: false, error: "当前对话正在生成" };
      }
      const latestMessages = rt.db.listMessages(sessionId);
      if (
        latestMessages.length !== messages.length ||
        latestMessages.some((m, i) => m.id !== messages[i]?.id) ||
        latestMessages[targetUserIndex]?.id !== targetUser.id
      ) {
        return { ok: false, error: "对话已更新，请重新选择要重试的消息" };
      }

      return executeChatTurn(
        rt,
        sessionId,
        nextText,
        nextAttachments,
        {
          messages: latestMessages,
          fromIndex: targetUserIndex,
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
      const goal = rt.goalDriver?.getGoal?.(sessionId);
      if (goal && (goal.status === "waiting_user" || Boolean(goal.question))) {
        rt.goalDriver?.pauseGoal(sessionId);
      }
      const turn = rt.activeTurns.get(sessionId);
      turn?.abort(new Error("已手动停止生成"));
      if (!turn) {
        rt.sessionWorkflows?.syncReplicationQuestion?.(sessionId);
      }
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

  handleShared(
    "veloom:chat:revokeTempAttachmentPaths",
    async (e, paths: string[]): Promise<{ ok: boolean; revokedCount: number }> => {
      const revokedCount = await revokeTemporaryAttachmentPaths(
        paths,
        rt.authorizedChatLocalPaths,
        rt.selectedExternalPaths
      );
      await revokeSelectedFiles(e.sender, paths);
      revokeAttestedNativeDropPaths(e.sender, paths);
      return { ok: true, revokedCount };
    }
  );

  registerCoreSettingsIpc(rt);
  registerSearchAndUsageIpc(rt);
  registerPhase2Ipc(rt);
  registerAgentIpc(rt);
}
