import { mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { dialog, nativeTheme, shell } from "electron";
import { z } from "zod";
import {
  buildApiProviderInfo,
  extractApiProfileId,
  extractProviderConfigState,
  fetchApiModels,
  isApiProviderId,
  probeOfficialCliUsage,
  runApiTurn,
  testApiProfile,
  testSingleCliProvider,
} from "../../../packages/acp-gateway/src/Index.js";
import type { MatterTurnTarget } from "../../../packages/shared/src/MatterAttachment.js";
import { searchCore } from "./CoreSearch.js";
import { ownsLoomFrame } from "./CoreLoomIpc.js";
import { GLOBAL_LOOM_ID } from "../../../packages/shared/src/LoomTypes.js";
import { createTextFile, isExistingFile } from "../../../packages/shared/src/ProjectFiles.js";
import type {
  AcpProviderId,
  ApiProviderProfile,
  AppPreferencesPatch,
  GlobalSearchItem,
  PermissionPolicy,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  SearchLocation,
  ThemePreference,
  UsageRange,
} from "../../../packages/shared/src/Types.js";
import { searchWorkspaceRichDocs } from "./FullTextIndexer.js";
import { searchProjectContent } from "./ProjectDevtools.js";
import { applyAcpMode, probeProviderConfig } from "./MainAcpSession.js";
import { invalidateProviderLaunchCache } from "./AcpProviderLaunchRegistry.js";
import { warmAllReadyProvidersSilently } from "./AcpProviderLaunchSync.js";
import { invalidateProviderMentionCache, listProviderMentionContext } from "./ProviderMentionContext.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { registerUsabilityIpc } from "./MainIpcUsability.js";
import {
  applyPreferencesSideEffects,
  prepareGlobalShortcut,
  assertInsideProject,
  buildCliSpawnEnv,
  bumpSessionRevision,
  clearTurnPermissions,
  closeAllLiveSessions,
  closeLiveSession,
  electronFetch,
  sendEvent,
  notifyLoom2Updated,
  type MainRuntime,
  testNetworkProxy,
} from "./MainRuntime.js";
import { cleanupSessionCliScreenshots } from "./CliToolMediaStore.js";
import { executeChatTurn } from "./MainTurnExecution.js";
import { listQuickInboxDays, readQuickInboxDay } from "./QuickInbox.js";
import { syncQuickCaptureWindowTheme } from "./QuickCaptureWindow.js";
import { listSearchFiles } from "./DocumentSearch.js";
import { isProtectedSensitiveFile } from "./SecurityRules.js";
import { compactSessionHistory } from "./SettingsSystemIpc.js";
import { coreProvider, observeChatInstances, sameCorePlanCredentials } from "./CoreProvider.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";

async function runSessionConfigUpdate<T>(rt: MainRuntime, sessionId: string, update: () => Promise<T>): Promise<T> {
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

  handle(
    "veloom:providers:testCli",
    async (_e, providerId: AcpProviderId, customPath?: string | null) => {
      const effectivePath =
        customPath !== undefined && customPath !== null
          ? customPath
          : rt.cachedPreferences.cliOverrides[providerId]?.cliPath ?? null;
      const dynamicRecipes = await rt.cliAgentInstaller.loadCachedDynamicRecipes();
      return testSingleCliProvider(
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
    }
  );

  handle("veloom:providers:getConfig", async (_e, providerId: ProviderId, sessionId: string | null, projectId?: string | null) => {
    if (isApiProviderId(providerId)) {
      return probeProviderConfig(rt, providerId, rt.appRoot);
    }
    if (sessionId) {
      const live = rt.liveSessions.get(sessionId);
      if (live && live.providerId === providerId && live.client.isConnected) {
        return live.configState;
      }
    }
    const targetProject = (sessionId && rt.db.getSession(sessionId)?.projectId) || projectId || rt.activeProjectId;
    const cwd = (targetProject ? rt.db.getProject(targetProject)?.path : rt.db.listProjects()[0]?.path) ?? rt.appRoot;
    return probeProviderConfig(rt, providerId, cwd);
  });

  handle(
    "veloom:providers:listMentionContext",
    async (_e, providerId: ProviderId, projectRoot?: string | null) => {
      return listProviderMentionContext(rt, providerId, projectRoot);
    }
  );

  handle("veloom:providers:listApiProfiles", () => rt.configStore.listApiProfiles());
  async function changeApiProfile(id: string, save: () => Promise<ApiProviderProfile[]>) {
    const previous = await rt.configStore.listApiProfiles().catch(() => null);
    const updated = await save();
    rt.providerConfigCache.delete(`api:${id}`);
    const before = previous && coreProvider(rt.cachedPreferences, previous);
    const after = coreProvider(rt.cachedPreferences, updated);
    const { changed } = observeChatInstances(rt,updated);
    if (!before || before.engine !== after.engine || !sameCorePlanCredentials(before, after) || rt.loomCore.usesReader?.("api:" + id)) {
      await rt.loomCore.settingsChanged();
    } else if (changed) notifyLoom2Updated(rt,GLOBAL_LOOM_ID,"chat-instance");
    return updated;
  }
  handle("veloom:providers:upsertApiProfile", (_e, profile: ApiProviderProfile) =>
    changeApiProfile(profile.id, () => rt.configStore.upsertApiProfile(profile)));
  handle("veloom:providers:deleteApiProfile", (_e, id: string) =>
    changeApiProfile(id, () => rt.configStore.deleteApiProfile(id)), { argsSchema: idArg });
  handle("veloom:providers:toggleApiProfile", (_e, id: string, enabled: boolean) =>
    changeApiProfile(id, () => rt.configStore.toggleApiProfile(id, enabled)), { argsSchema: idAndBoolArgs });
  handle("veloom:providers:testApiProfile", (_e, profile: ApiProviderProfile) =>
    testApiProfile(profile, electronFetch)
  );
  handle(
    "veloom:providers:fetchApiModels",
    (_e, profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "headers">) =>
      fetchApiModels(profile, electronFetch)
  );
  handle("veloom:providers:securityStatus", () => ({
    keychainEncrypted: rt.configStore.isKeychainEncryptionActive(),
  }));

  handle("veloom:projects:list", () => rt.db.listProjects());

  handle("veloom:projects:pick", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择本地项目文件夹",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const folderPath = await realpath(result.filePaths[0]);
    return rt.db.upsertProject(basename(folderPath), folderPath);
  });

  handle("veloom:projects:ensureDefault", async () => {
    const existing = rt.db.listProjects()[0];
    if (existing) return existing;
    const personalDir = join(rt.dataDir, "personal-workspace");
    await mkdir(personalDir, { recursive: true });
    const normalizedDir = await realpath(personalDir).catch(() => personalDir);
    return rt.db.upsertProject("个人工作区", normalizedDir);
  });

  handle("veloom:projects:remove", async (_e, projectId: string) => {
    for (const sess of rt.db.listSessions(projectId)) {
      rt.activeTurns.get(sess.id)?.abort(new Error("项目已隐藏"));
      clearTurnPermissions(rt, sess.id);
      rt.apiSessionApprovedPermissions.delete(sess.id);
      rt.autoTitleEligibleSessions.delete(sess.id);
      bumpSessionRevision(rt, sess.id);
      await closeLiveSession(rt, sess.id);
    }
    rt.db.hideProject(projectId);
    await rt.loomCore.settingsChanged();
    return { ok: true };
  }, { argsSchema: idArg });

  handle("veloom:sessions:list", (_e, projectId: string, query?: string) => {
    if (!query?.trim()) {
      rt.db.pruneDuplicateEmptySessions(projectId, new Set(rt.activeTurns.keys()));
    }
    return rt.db.listSessions(projectId, query);
  }, { argsSchema: z.tuple([z.string().min(1), z.string().optional()]) });

  handle("veloom:sessions:create", (_e, projectId: string, providerId: ProviderId, title?: string, mode?: "fresh") => {
    const normalizedTitle = title?.trim();
    if (mode==="fresh") return rt.db.createSession(projectId,providerId,normalizedTitle || "新对话");
    if (!normalizedTitle || normalizedTitle === "新对话") {
      return rt.db.createOrReuseEmptySession(projectId, providerId, new Set(rt.activeTurns.keys()));
    }
    return rt.db.createSession(projectId, providerId, normalizedTitle);
  });

  handle("veloom:sessions:delete", async (_e, sessionId: string) => {
    const sess = rt.db.getSession(sessionId);
    rt.activeTurns.get(sessionId)?.abort(new Error("对话已删除"));
    clearTurnPermissions(rt, sessionId);
    bumpSessionRevision(rt, sessionId);
    rt.apiSessionApprovedPermissions.delete(sessionId);
    rt.autoTitleEligibleSessions.delete(sessionId);
    await closeLiveSession(rt, sessionId);
    await cleanupSessionCliScreenshots(sess?.providerId, sessionId, {
      dataDir: rt.dataDir,
      codexHome: rt.cachedPreferences?.runtimeEnv?.customVars?.CODEX_HOME,
    }).catch(() => {});
    rt.db.deleteSession(sessionId);
    await rt.loomCore?.sourceChanged?.("chat", sessionId);
    return { ok: true };
  }, { argsSchema: idArg });

  handle("veloom:sessions:rename", (_e, sessionId: string, title: string) => {
    rt.autoTitleEligibleSessions.delete(sessionId);
    return rt.db.renameSession(sessionId, title);
  }, { argsSchema: z.tuple([z.string().min(1), z.string()]) });

  handle("veloom:sessions:setPinned", (_e, sessionId: string, pinned: boolean) =>
    rt.db.setSessionPinned(sessionId, pinned), { argsSchema: idAndBoolArgs }
  );

  handle("veloom:sessions:setArchived", async (_e, sessionId: string, archived: boolean) => {
    if (archived) {
      rt.activeTurns.get(sessionId)?.abort(new Error("对话已归档"));
      clearTurnPermissions(rt, sessionId);
      bumpSessionRevision(rt, sessionId);
      await closeLiveSession(rt, sessionId);
    }
    const saved = rt.db.setSessionArchived(sessionId, archived);
    await rt.loomCore?.sourceChanged?.("chat",sessionId);
    return saved;
  }, { argsSchema: idAndBoolArgs });

  handle("veloom:sessions:moveToGroup", (_e, sessionId: string, groupId: string | null) =>
    rt.db.moveSessionToGroup(sessionId, groupId),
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

  handle("veloom:sessions:updateOrg", (_e, projectId: string, patch: Parameters<MainRuntime["db"]["updateOrganization"]>[1]) =>
    rt.db.updateOrganization(projectId, patch)
  );

  handle("veloom:sessions:createGroup", (_e, projectId: string, name: string) =>
    rt.db.createGroup(projectId, name), { argsSchema: z.tuple([z.string().min(1), z.string()]) }
  );

  handle("veloom:sessions:renameGroup", (_e, projectId: string, groupId: string, name: string) =>
    rt.db.renameGroup(projectId, groupId, name),
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1), z.string()]) }
  );

  handle("veloom:sessions:removeGroup", (_e, projectId: string, groupId: string) =>
    rt.db.removeGroup(projectId, groupId), { argsSchema: twoIdsArgs }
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
    ) => runSessionConfigUpdate(rt, sessionId, async () => {
      const current = rt.db.getSession(sessionId);
      if (!current) throw new Error("会话不存在");
      const providerChanged = Boolean(patch.providerId && patch.providerId !== current.providerId);
      // This switch only filters mention candidates. The running session has no implicit Loom access.
      if (providerChanged) {
        clearTurnPermissions(rt, sessionId);
        await closeLiveSession(rt, sessionId);
      }

      const live = rt.liveSessions.get(sessionId);
      const { modeId, ...otherChanges } = patch;
      const applyLiveMode = Boolean(modeId && live?.client.isConnected && !providerChanged);
      let updatedSession = rt.db.updateSessionConfig(sessionId, applyLiveMode ? otherChanges : patch);
      if (patch.loomReferenceEnabled !== undefined) await rt.loomCore?.sourceChanged?.("chat",sessionId);
      let config: ProviderConfigState | null = null;
      const projectPath = rt.db.getProject(current.projectId)?.path ?? rt.appRoot;

      const modelOrThoughtOrModeChanged =
        patch.modelId !== undefined || patch.thoughtLevel !== undefined || patch.modeId !== undefined;

      if (live && live.client.isConnected && !providerChanged) {
        if (patch.modelId && live.configState.modelConfigId) {
          const res = await live.client.setConfigOption(live.configState.modelConfigId, patch.modelId);
          live.configState = extractProviderConfigState(live.providerId, res.configOptions, undefined, live.configState);
          updatedSession = rt.db.updateSessionConfig(sessionId, {
            modelId: live.configState.currentModelId,
            thoughtLevel: live.configState.currentThoughtLevel,
            modeId: live.configState.currentModeId ?? updatedSession.modeId ?? null,
          });
        }
        if (patch.thoughtLevel && live.configState.thoughtConfigId) {
          const res = await live.client.setConfigOption(live.configState.thoughtConfigId, patch.thoughtLevel);
          live.configState = extractProviderConfigState(live.providerId, res.configOptions, undefined, live.configState);
          updatedSession = rt.db.updateSessionConfig(sessionId, {
            thoughtLevel: live.configState.currentThoughtLevel,
          });
        }
        if (patch.modeId) {
          try {
            await applyAcpMode(live, patch.modeId);
          } catch (error) {
            const effectiveMode = live.configState.currentModeId;
            if (effectiveMode && effectiveMode !== updatedSession.modeId) {
              updatedSession = rt.db.updateSessionConfig(sessionId, { modeId: effectiveMode });
              sendEvent(rt, { type: "session_updated", sessionId, session: updatedSession });
            }
            throw error;
          }
          updatedSession = rt.db.updateSessionConfig(sessionId, { modeId: live.configState.currentModeId });
        }
        config = live.configState;
      } else if (providerChanged || modelOrThoughtOrModeChanged) {
        config = await probeProviderConfig(rt, updatedSession.providerId, projectPath);
        if (providerChanged) {
          const preferredMode = rt.cachedPreferences.defaultModesByProvider?.[updatedSession.providerId] ?? null;
          updatedSession = rt.db.updateSessionConfig(sessionId, {
            modelId: config.currentModelId,
            thoughtLevel: config.currentThoughtLevel,
            modeId: preferredMode ?? config.currentModeId ?? null,
          });
          sendEvent(rt, { type: "commands_updated", sessionId, providerId: updatedSession.providerId, commands: config.commands ?? [] });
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

  handle("veloom:sessions:compact", async (_e, sessionId: string) =>
    compactSessionHistory(rt, sessionId), { argsSchema: idArg }
  );

  handle(
    "veloom:sessions:exportMarkdown",
    async (_e, params: { sessionId: string; messageId?: string; saveToSpace?: boolean }) => {
      const sess = rt.db.getSession(params.sessionId);
      if (!sess) return { ok: false, error: "会话不存在" };
      const project = rt.db.getProject(sess.projectId);
      const messages = rt.db.listMessages(params.sessionId);

      const safeFileTitle = (raw: string): string =>
        raw
          .replace(/[\\/:*?"<>|]/g, "-")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 48) || "对话记录";

      let markdown = "";
      let defaultName = `${safeFileTitle(sess.title)}.md`;

      if (params.messageId) {
        const msg = messages.find((m) => m.id === params.messageId);
        if (!msg) return { ok: false, error: "未找到该条消息" };
        const heading = msg.content
          .split(/\r?\n/)
          .map((l) => l.replace(/^#+\s*/, "").trim())
          .find(Boolean);
        defaultName = `${safeFileTitle(heading || sess.title)}.md`;
        markdown = [
          `# ${heading || sess.title}`,
          "",
          `> 导出自 Veloom 对话「${sess.title}」 · ${new Date(msg.createdAt).toLocaleString("zh-CN")}`,
          "",
          msg.content.trim(),
          "",
        ].join("\n");
      } else {
        const lines: string[] = [
          `# ${sess.title}`,
          "",
          `- **所属项目**：${project?.name ?? "本地工作区"}`,
          `- **模型引擎**：${sess.providerId}${sess.modelId ? ` (${sess.modelId})` : ""}`,
          `- **导出时间**：${new Date().toLocaleString("zh-CN")}`,
          "",
          "---",
          "",
        ];
        for (const msg of messages) {
          const roleName = msg.role === "user" ? "用户" : msg.role === "assistant" ? "AI 助手" : "上下文摘要";
          const ts = new Date(msg.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
          lines.push(`## ${roleName}（${ts}）`, "");
          lines.push(msg.content.trim() || "（无文本内容）", "", "---", "");
        }
        markdown = lines.join("\n");
      }

      if (params.saveToSpace && project) {
        try {
          const archiveDir = await assertInsideProject(rt, join(project.path, "对话归档"), project.path, true);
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
        title: "导出对话为 Markdown",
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
    async (event, sessionId: string, text: string, attachments?: PromptAttachment[], expected?: MatterTurnTarget) => {
      if (Array.isArray(attachments) && attachments.some(a => a?.kind === "loom_note") &&
          (!expected || !ownsLoomFrame(rt,event))) {
        return { ok: false, error: "请从主窗口重新选择脉络资料与对话模型" };
      }
      return executeChatTurn(rt, sessionId, text, attachments, undefined, expected);
    },
    { onDeny: () => ({ ok: false, error: "请从主窗口重新选择脉络资料与对话模型" }) }
  );

  handle(
    "veloom:chat:retryFromMessage",
    async (_e, sessionId: string, messageId: string, editedText?: string, expected?: MatterTurnTarget) => {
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
      const hasLoomNote = Boolean(nextAttachments?.some(a => a.kind === "loom_note"));
      if (hasLoomNote && !ownsLoomFrame(rt,_e)) {
        return { ok: false, error: "请从主窗口操作脉络资料" };
      }
      if (!nextText && (!nextAttachments || nextAttachments.length === 0)) {
        return { ok: false, error: "消息内容不能为空" };
      }
      let retryTarget = expected;
      if (!retryTarget && hasLoomNote) {
        const sess = rt.db.getSession(sessionId);
        const state = await rt.loomCore?.overview?.().catch(() => undefined);
        if (sess && state) {
          let modelId = sess.modelId;
          if (!modelId && isApiProviderId(sess.providerId)) {
            const prof = (await rt.configStore.listApiProfiles().catch(() => []))
              .find(p => p.id === extractApiProfileId(sess.providerId) && p.enabled);
            modelId = prof?.defaultModel || prof?.models[0] || null;
          }
          retryTarget = {
            projectId: sess.projectId,
            providerId: sess.providerId,
            modelId,
            scopeRevision: state.options.revision,
            ...(state.options.chatInstances?.[sess.providerId] ? { instanceId: state.options.chatInstances[sess.providerId] } : {}),
          };
        }
      }

      return executeChatTurn(rt, sessionId, nextText, nextAttachments, {
        messages,
        fromIndex: messages.indexOf(targetUser),
      }, retryTarget);
    },
    { onDeny: () => ({ ok: false, error: "请从主窗口操作脉络资料" }) }
  );

  handle("veloom:chat:cancel", async (_e, sessionId: string) => {
    const turn = rt.activeTurns.get(sessionId);
    turn?.abort(new Error("已手动停止生成"));
    clearTurnPermissions(rt, sessionId);
    const entry = rt.liveSessions.get(sessionId);
    if (entry) {
      await entry.client.cancel().catch(() => {});
      setTimeout(() => {
        if (rt.activeTurns.get(sessionId) === turn && rt.liveSessions.get(sessionId) === entry) {
          void closeLiveSession(rt, sessionId).catch(() => {});
        }
      }, 2600).unref();
    }
    return { ok: true };
  }, { argsSchema: idArg });

  handle("veloom:chat:respondPermission", (e, requestId: string, optionId: string | null) => {
    if (rt.mainWindow && !rt.mainWindow.isDestroyed() && e.sender.id !== rt.mainWindow.webContents.id) {
      return { ok: false };
    }
    const resolver = rt.pendingPermissions.get(requestId);
    if (resolver) {
      rt.pendingPermissions.delete(requestId);
      resolver.resolve(optionId);
    }
    return { ok: true };
  }, { argsSchema: z.tuple([z.string().min(1), z.string().nullable()]) });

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
        decision && (decision.action === "accept" || decision.action === "decline" || decision.action === "cancel")
          ? decision
          : { action: "cancel" };
      resolver.resolve(safeDecision);
      return { ok: true };
    }
  );

  handle("veloom:settings:getPermissionPolicy", () => rt.configStore.getPermissionPolicy());
  handle("veloom:settings:setPermissionPolicy", async (_e, policy: Partial<PermissionPolicy>) => {
    const updated = await rt.configStore.setPermissionPolicy(policy);
    if (
      policy.autoApproveProjectReads === false ||
      policy.autoApproveProjectWrites === false ||
      policy.requireConfirmForExternalWrites === true ||
      policy.rememberSessionApprovals === false
    ) {
      for (const approvals of rt.apiSessionApprovedPermissions.values()) {
        for (const key of approvals) {
          if (policy.autoApproveProjectReads === false && key.startsWith('["read",')) approvals.delete(key);
          if (
            policy.autoApproveProjectWrites === false &&
            (key.startsWith("edit::") || key.startsWith("office_edit::") || key.includes('"office_generate"'))
          ) {
            approvals.delete(key);
          }
        }
      }
      for (const entry of rt.liveSessions.values()) {
        entry.approvedPermissionKeys.clear();
      }
    }
    return updated;
  });
  handle("veloom:settings:clearSessionApprovals", () => {
    let cleared = 0;
    for (const entry of rt.liveSessions.values()) {
      if (entry.approvedPermissionKeys.size > 0) {
        entry.approvedPermissionKeys.clear();
        cleared += 1;
      }
    }
    cleared += rt.apiSessionApprovedPermissions.size;
    rt.apiSessionApprovedPermissions.clear();
    return { ok: true, clearedSessions: cleared };
  });
  handle("veloom:settings:getPreferences", () => rt.configStore.getAppPreferences());
  handle("veloom:settings:setPreferences", async (_e, patch: AppPreferencesPatch) => {
    const prevOverrides = JSON.stringify(rt.cachedPreferences.cliOverrides);
    const prevRuntimeEnv = JSON.stringify(rt.cachedPreferences.runtimeEnv);
    const prevInstallDir = rt.cachedPreferences.cliInstallDir ?? "";
    const prevProxy = JSON.stringify(rt.cachedPreferences.networkProxy);
    const updated = await rt.configStore.setAppPreferences(patch,
      patch.globalShortcut === undefined ? undefined : (prefs) => prepareGlobalShortcut(prefs.globalShortcut));
    const previous = rt.cachedPreferences;
    rt.cachedPreferences = updated;
    await applyPreferencesSideEffects(updated, false);
    if (patch.theme !== undefined) syncQuickCaptureWindowTheme(rt);
    const cliEnvChanged =
      JSON.stringify(updated.cliOverrides) !== prevOverrides ||
      JSON.stringify(updated.runtimeEnv) !== prevRuntimeEnv ||
      (updated.cliInstallDir ?? "") !== prevInstallDir;
    const proxyChanged = JSON.stringify(updated.networkProxy) !== prevProxy;
    if (cliEnvChanged) {
      rt.providerConfigCache.clear();
      invalidateProviderLaunchCache();
      invalidateProviderMentionCache();
      await closeAllLiveSessions(rt);
      warmAllReadyProvidersSilently(rt);
    }
    if (cliEnvChanged || proxyChanged) {
      await rt.loomCore?.settingsChanged?.();
    } else if (["loomBackgroundProviderId", "loomBackgroundModelId", "loomBackgroundThoughtLevel",
      "loomLightProviderId", "loomLightModelId", "loomLightThoughtLevel", "defaultProviderId", "defaultModelId", "defaultThoughtLevel"]
        .some(k => k in patch)) {
      const [profiles, acpProviders] = await Promise.all([
        rt.configStore.listApiProfiles().catch(() => null),
        detectDesktopAcpProviders(rt).catch(() => []),
      ]);
      if (!profiles || coreProvider(previous, profiles, acpProviders).engine !== coreProvider(updated, profiles, acpProviders).engine) {
        await rt.loomCore.settingsChanged();
      }
    }
    return updated;
  });
  handle("veloom:settings:pickCliExecutable", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择本机 CLI 可执行文件",
      properties: ["openFile", "showHiddenFiles"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });
  handle("veloom:settings:setThemeSource", (_e, theme: ThemePreference) => {
    const normalized: ThemePreference =
      theme === "dark" || theme === "light" || theme === "system" ? theme : "system";
    nativeTheme.themeSource = normalized;
    syncQuickCaptureWindowTheme(rt);
    return { ok: true, resolvedTheme: nativeTheme.shouldUseDarkColors ? "dark" : "light" };
  }, { argsSchema: z.tuple([z.enum(["dark", "light", "system"])]) });
  handle("veloom:settings:openDataDir", async () => {
    await shell.openPath(rt.dataDir);
    return { ok: true, path: rt.dataDir };
  });
  handle("veloom:settings:testProxy", async (_e, proxyUrl: string) =>
    testNetworkProxy(proxyUrl), { argsSchema: z.tuple([z.string()]) }
  );

  handle("veloom:usage:getStats", (_e, range: UsageRange, projectId?: string | null) =>
    rt.db.getUsageStats(range, projectId ?? null)
  );
  handle("veloom:usage:probeOfficialClis", async () => {
    const dynamicRecipes = await rt.cliAgentInstaller.loadCachedDynamicRecipes();
    return probeOfficialCliUsage(
      rt.appRoot,
      rt.cachedPreferences.cliOverrides,
      buildCliSpawnEnv(null, rt.cliAgentInstaller.getSearchDirs()),
      {
        extraSearchDirs: rt.cliAgentInstaller.getSearchDirs(),
        hiddenProviderIds: rt.cachedPreferences.hiddenCliProviders,
        dynamicRecipes,
      }
    );
  });

  handle(
    "veloom:search:global",
    async (_e, projectId: string | null, query: string): Promise<GlobalSearchItem[]> => {
      const q = query.trim().toLowerCase();
      const results: GlobalSearchItem[] = [];
      const seenSessionIds = new Set<string>();

      if (q) {
        const msgHits = rt.db.searchMessages(query.trim(), projectId, 10);
        for (const hit of msgHits) {
          seenSessionIds.add(hit.sessionId);
          results.push({
            id: `message:${hit.messageId}`,
            kind: "message",
            title: hit.sessionTitle,
            subtitle: `对话内容 · ${hit.projectName}`,
            targetId: hit.sessionId,
            projectId: hit.projectId,
            sessionId: hit.sessionId,
            snippet: hit.snippet,
          });
        }
      }

      if (projectId) {
        const sessions = rt.db.listSessions(projectId, query.trim() || undefined).slice(0, 8);
        for (const s of sessions) {
          if (seenSessionIds.has(s.id)) continue;
          results.push({
            id: `session:${s.id}`,
            kind: "session",
            title: s.title,
            subtitle: `对话 · ${s.providerId}${s.pinned ? " · 已置顶" : ""}`,
            targetId: s.id,
            projectId: s.projectId,
            sessionId: s.id,
          });
        }

        const project = rt.db.getProject(projectId);
        if (project) {
          const policy = await rt.configStore.getPermissionPolicy().catch(() => undefined);
          const protectedPatterns = policy?.protectedFilePatterns;
          const allFiles = await listSearchFiles(project.path);
          const files = allFiles.filter((f) => !isProtectedSensitiveFile(f.relativePath, protectedPatterns).protected);
          const matchedFiles = q
            ? files.filter(
                (f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q)
              )
            : files;
          const seenFilePaths = new Set<string>();
          for (const f of matchedFiles.slice(0, 10)) {
            seenFilePaths.add(f.path);
            results.push({
              id: `file:${f.path}`,
              kind: "file",
              title: f.name,
              subtitle: `空间 · ${f.relativePath}`,
              targetId: f.path,
              path: f.path,
            });
          }
          if (q) {
            const [richHits, contentRes] = await Promise.all([
              searchWorkspaceRichDocs(project.path, query.trim(), {
                files,
                maxHits: 12,
                maxHitsPerFile: 1,
              }).catch(() => []),
              searchProjectContent(project.path, query.trim(), {
                maxMatches: 24,
              }).catch(() => null),
            ]);
            for (const hit of richHits) {
              if (isProtectedSensitiveFile(hit.relativePath, protectedPatterns).protected) continue;
              if (seenFilePaths.has(hit.filePath)) {
                const item = results.find((result) => result.kind === "file" && result.path === hit.filePath);
                if (item) {
                  item.location = hit.location;
                  item.snippet = hit.snippet;
                  item.subtitle = hit.kindLabel + "正文 · " + hit.locator + " · " + hit.relativePath;
                }
                continue;
              }
              seenFilePaths.add(hit.filePath);
              results.push({
                id: `file-content:${hit.filePath}:${hit.line}`,
                kind: "file",
                title: hit.name,
                subtitle: `${hit.kindLabel}正文 · ${hit.locator} · ${hit.relativePath}`,
                targetId: hit.filePath,
                path: hit.filePath,
                snippet: hit.snippet,
                location: hit.location,
              });
            }
            if (contentRes) {
              let addedTextFiles = 0;
              for (const group of contentRes.files) {
                if (isProtectedSensitiveFile(group.relativePath, protectedPatterns).protected) continue;
                if (addedTextFiles >= 12) break;
                const first = group.matches[0];
                if (!first) continue;
                const loc: SearchLocation = first.location ?? {
                  kind: "line",
                  line: first.line,
                  column: Math.max(1, first.column || 1),
                  length: Math.max(0, first.matchEnd - first.matchStart) || undefined,
                };
                const locator =
                  loc.kind === "pdf"
                    ? `第 ${loc.page} 页`
                    : loc.kind === "ppt"
                      ? `第 ${loc.slide} 页`
                      : loc.kind === "word"
                        ? `第 ${loc.block} 段`
                        : loc.kind === "mindmap"
                          ? "导图节点"
                          : loc.kind === "spreadsheet"
                            ? `${loc.sheet}`
                            : `L${first.line}`;
                const snippet = first.text.trim().slice(0, 140);
                if (seenFilePaths.has(group.filePath)) {
                  const existing = results.find((r) => r.kind === "file" && r.path === group.filePath);
                  if (existing && !existing.snippet) {
                    existing.location = loc;
                    existing.snippet = snippet;
                    existing.subtitle = `文件正文 · ${locator} · ${group.relativePath}`;
                  }
                  continue;
                }
                seenFilePaths.add(group.filePath);
                addedTextFiles += 1;
                const fileName = group.relativePath.split("/").pop() || group.relativePath;
                results.push({
                  id: `file-text:${group.filePath}:${first.line}`,
                  kind: "file",
                  title: fileName,
                  subtitle: `文件正文 · ${locator} · ${group.relativePath}`,
                  targetId: group.filePath,
                  path: group.filePath,
                  snippet,
                  location: loc,
                });
              }
            }
          }
        }
      }

      // 3. Local Daily QuickInbox Records (matches date & markdown body content)
      try {
        const days = await listQuickInboxDays(rt.dataDir, GLOBAL_LOOM_ID);
        let addedInbox = 0;
        for (const day of q ? days : days.slice(0, 2)) {
          if (addedInbox >= 5) break;
          let snippet = "";
          if (q) {
            const detail = await readQuickInboxDay(rt.dataDir, GLOBAL_LOOM_ID, day.date);
            const body = detail?.markdown ?? "";
            const idx = body.toLowerCase().indexOf(q);
            if (!day.date.toLowerCase().includes(q) && idx < 0) continue;
            if (idx >= 0) {
              const start = Math.max(0, idx - 24);
              snippet = body.slice(start, start + 110).replace(/\s+/g, " ").trim();
            }
          }
          results.push({
            id: `inbox:${day.date}`,
            kind: "quick_inbox",
            title: `快速收集 · ${day.date}`,
            subtitle: `${day.entryCount} 条记录 · 按天留存本机`,
            targetId: day.date,
            snippet: snippet || undefined,
          });
          addedInbox += 1;
        }
      } catch {
        // ignore missing quick inbox
      }

      // Read the authorization last, after all other search I/O, and recheck frame ownership.
      if (ownsLoomFrame(rt, _e)) {
        try {
          const state = await rt.loomCore.overview();
          if (ownsLoomFrame(rt, _e)) results.push(...searchCore(state, q));
        } catch {
          // Keep unrelated results available when Loom is offline.
        }
      }
      return results;
    }
  );
}
