import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
  AcpProviderId,
  ActiveCanvasState,
  AppPreferencesPatch,
  CliAuthEvent,
  CliInstallEvent,
  CliInstallRequest,
  DraftResolutionInput,
  ApiProviderProfile,
  LocalAttachmentIntakeResult,
  McpServerConfig,
  PermissionPolicy,
  PromptAttachment,
  ProviderId,
  ScheduledTaskInput,
  StreamEvent,
  TerminalEvent,
  ThemePreference,
  UsageRange,
  VeloomApi,
} from "../../../packages/shared/src/Types.js";

const api: VeloomApi = {
  providers: {
    list: () => ipcRenderer.invoke("veloom:providers:list"),
    getConfig: (providerId: ProviderId, sessionId?: string | null, projectId?: string | null) =>
      ipcRenderer.invoke("veloom:providers:getConfig", providerId, sessionId ?? null, projectId ?? null),
    listMentionContext: (providerId: ProviderId, projectRoot?: string | null) =>
      ipcRenderer.invoke("veloom:providers:listMentionContext", providerId, projectRoot ?? null),
    testCli: (providerId: AcpProviderId, customPath?: string | null) =>
      ipcRenderer.invoke("veloom:providers:testCli", providerId, customPath),
    getCliCatalog: (forceRefresh?: boolean) =>
      ipcRenderer.invoke("veloom:providers:getCliCatalog", Boolean(forceRefresh)),
    installCli: (req: CliInstallRequest) => ipcRenderer.invoke("veloom:providers:installCli", req),
    cancelCliInstall: (providerId: string) => ipcRenderer.invoke("veloom:providers:cancelCliInstall", providerId),
    installCliAdapter: (providerId: string) => ipcRenderer.invoke("veloom:providers:installCliAdapter", providerId),
    startCliAuth: (providerId: string) => ipcRenderer.invoke("veloom:providers:startCliAuth", providerId),
    sendCliAuthInput: (sessionId: string, input: string) =>
      ipcRenderer.invoke("veloom:providers:sendCliAuthInput", sessionId, input),
    cancelCliAuth: (sessionId: string) => ipcRenderer.invoke("veloom:providers:cancelCliAuth", sessionId),
    checkCliAuth: (providerId: string) => ipcRenderer.invoke("veloom:providers:checkCliAuth", providerId),
    setCliHidden: (providerId: string, hidden: boolean) =>
      ipcRenderer.invoke("veloom:providers:setCliHidden", providerId, Boolean(hidden)),
    pickCliInstallDir: () => ipcRenderer.invoke("veloom:providers:pickCliInstallDir"),
    onCliInstallEvent: (listener: (event: CliInstallEvent) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, payload: CliInstallEvent) => listener(payload);
      ipcRenderer.on("veloom:providers:cliInstallEvent", wrapped);
      return () => ipcRenderer.removeListener("veloom:providers:cliInstallEvent", wrapped);
    },
    onCliAuthEvent: (listener: (event: CliAuthEvent) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, payload: CliAuthEvent) => listener(payload);
      ipcRenderer.on("veloom:providers:cliAuthEvent", wrapped);
      return () => ipcRenderer.removeListener("veloom:providers:cliAuthEvent", wrapped);
    },
    listApiProfiles: () => ipcRenderer.invoke("veloom:providers:listApiProfiles"),
    upsertApiProfile: (profile: ApiProviderProfile) =>
      ipcRenderer.invoke("veloom:providers:upsertApiProfile", profile),
    deleteApiProfile: (id: string) => ipcRenderer.invoke("veloom:providers:deleteApiProfile", id),
    toggleApiProfile: (id: string, enabled: boolean) =>
      ipcRenderer.invoke("veloom:providers:toggleApiProfile", id, enabled),
    testApiProfile: (profile: ApiProviderProfile) =>
      ipcRenderer.invoke("veloom:providers:testApiProfile", profile),
    fetchApiModels: (profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "headers">) =>
      ipcRenderer.invoke("veloom:providers:fetchApiModels", profile),
    getSecurityStatus: () => ipcRenderer.invoke("veloom:providers:securityStatus"),
  },
  projects: {
    list: () => ipcRenderer.invoke("veloom:projects:list"),
    pickAndOpen: () => ipcRenderer.invoke("veloom:projects:pick"),
    ensureDefault: () => ipcRenderer.invoke("veloom:projects:ensureDefault"),
    remove: (projectId: string) => ipcRenderer.invoke("veloom:projects:remove", projectId),
  },
  files: {
    list: (dirPath: string, projectRoot: string, includeHidden?: boolean) =>
      ipcRenderer.invoke("veloom:files:list", dirPath, projectRoot, Boolean(includeHidden)),
    listProjectFiles: (projectRoot: string, includeHidden?: boolean) =>
      ipcRenderer.invoke("veloom:files:listProjectFiles", projectRoot, Boolean(includeHidden)),
    readText: (filePath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:readText", filePath, projectRoot),
    readImageDataUrl: (filePath: string, projectRoot?: string | null) =>
      ipcRenderer.invoke("veloom:files:readImageDataUrl", filePath, projectRoot ?? null),
    saveImageAsset: (params) => ipcRenderer.invoke("veloom:files:saveImageAsset", params),
    promoteToolScreenshotToProject: (params) =>
      ipcRenderer.invoke("veloom:files:promoteToolScreenshotToProject", params),
    writeText: (filePath: string, projectRoot: string, content: string, expectedRevision: string) =>
      ipcRenderer.invoke("veloom:files:writeText", filePath, projectRoot, content, expectedRevision),
    createText: (filePath: string, projectRoot: string, content: string) =>
      ipcRenderer.invoke("veloom:files:createText", filePath, projectRoot, content),
    createDir: (dirPath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:createDir", dirPath, projectRoot),
    renameItem: (oldPath: string, newName: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:renameItem", oldPath, newName, projectRoot),
    moveItems: (sourcePaths: string[], targetDir: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:moveItems", sourcePaths, targetDir, projectRoot),
    duplicateItem: (sourcePath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:duplicateItem", sourcePath, projectRoot),
    deleteItem: (targetPath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:deleteItem", targetPath, projectRoot),
    importFiles: (targetDir: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:importFiles", targetDir, projectRoot),
    revealInFinder: (targetPath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:revealInFinder", targetPath, projectRoot),
    openExternalUrl: (url: string) => ipcRenderer.invoke("veloom:files:openExternalUrl", url),
    saveExportFile: (params) => ipcRenderer.invoke("veloom:files:saveExportFile", params),
    exportHtmlToPdf: (params) => ipcRenderer.invoke("veloom:files:exportHtmlToPdf", params),
    readSpreadsheet: (filePath, projectRoot, target) =>
      ipcRenderer.invoke("veloom:files:readSpreadsheet", filePath, projectRoot, target),
    readOfficePreview: (filePath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:readOfficePreview", filePath, projectRoot),
    generateOffice: (params) => ipcRenderer.invoke("veloom:files:generateOffice", params),
    watchFile: (filePath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:watchFile", filePath, projectRoot),
    unwatchFile: () => ipcRenderer.invoke("veloom:files:unwatchFile"),
    setActiveCanvas: (projectRoot: string, canvas: ActiveCanvasState | null) =>
      ipcRenderer.invoke("veloom:files:setActiveCanvas", projectRoot, canvas),
    listDrafts: (projectRoot: string) => ipcRenderer.invoke("veloom:files:listDrafts", projectRoot),
    applyDraft: (draftId: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:applyDraft", draftId, projectRoot),
    resolveDraft: (params: DraftResolutionInput) => ipcRenderer.invoke("veloom:files:resolveDraft", params),
    rejectDraft: (draftId: string, projectRoot: string) => ipcRenderer.invoke("veloom:files:rejectDraft", draftId, projectRoot),
    pickExternalPaths: () => ipcRenderer.invoke("veloom:files:pickExternalPaths"),
    pickLocalAttachments: (projectRoot?: string | null) =>
      ipcRenderer.invoke("veloom:files:pickLocalAttachments", projectRoot ?? null),
    inspectLocalPaths: (rawPaths: string[], projectRoot?: string | null) =>
      ipcRenderer.invoke("veloom:files:inspectLocalPaths", rawPaths, projectRoot ?? null),
    resolveDroppedFiles: async (files: File[], projectRoot?: string | null, extraPaths?: string[]) => {
      const hostPathSet = new Set<string>();
      const warnings: string[] = [];
      const fallbackImages: PromptAttachment[] = [];
      for (const raw of extraPaths ?? []) {
        if (typeof raw === "string" && raw.trim()) {
          hostPathSet.add(raw.trim());
        }
      }
      for (const file of Array.from(files ?? [])) {
        let hostPath = "";
        try {
          hostPath = webUtils.getPathForFile(file) || "";
        } catch {
          hostPath = "";
        }
        if (hostPath) {
          hostPathSet.add(hostPath);
          continue;
        }
        if (file.type && /^image\/(png|jpeg|webp|gif)$/i.test(file.type)) {
          if (file.size > 15 * 1024 * 1024) {
            warnings.push(`图片 ${file.name || "粘贴的图片"} 超过 15 MB，已跳过`);
            continue;
          }
          const dataBase64 = await new Promise<string>((resolveBase64) => {
            const reader = new FileReader();
            reader.onload = () => {
              const s = typeof reader.result === "string" ? reader.result : "";
              const comma = s.indexOf(",");
              resolveBase64(comma >= 0 ? s.slice(comma + 1) : "");
            };
            reader.onerror = () => resolveBase64("");
            reader.readAsDataURL(file);
          });
          if (dataBase64) {
            fallbackImages.push({
              id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              kind: "image",
              name: file.name || "粘贴的图片.png",
              mimeType: file.type,
              size: file.size,
              dataBase64,
            });
          }
        } else if (hostPathSet.size === 0) {
          warnings.push(`无法获取「${file.name || "文件"}」的本地路径，请从文件管理器重新拖入或使用“+”添加`);
        }
      }
      const hostPaths = Array.from(hostPathSet);
      if (hostPaths.length === 0) {
        return { attachments: fallbackImages, warnings };
      }
      const inspected = (await ipcRenderer.invoke(
        "veloom:files:inspectLocalPaths",
        hostPaths,
        projectRoot ?? null
      )) as LocalAttachmentIntakeResult;
      return {
        attachments: [...inspected.attachments, ...fallbackImages],
        warnings: [...inspected.warnings, ...warnings],
      };
    },
    searchContent: (projectRoot: string, query: string, opts) =>
      ipcRenderer.invoke("veloom:files:searchContent", projectRoot, query, opts ?? {}),
  },
  git: {
    status: (projectRoot: string) => ipcRenderer.invoke("veloom:git:status", projectRoot),
    diff: (projectRoot: string, relativePath: string, staged = false) =>
      ipcRenderer.invoke("veloom:git:diff", projectRoot, relativePath, staged),
    stage: (projectRoot: string, relativePath: string) =>
      ipcRenderer.invoke("veloom:git:stage", projectRoot, relativePath),
    unstage: (projectRoot: string, relativePath: string) =>
      ipcRenderer.invoke("veloom:git:unstage", projectRoot, relativePath),
    discard: (projectRoot: string, relativePath: string, isUntracked: boolean) =>
      ipcRenderer.invoke("veloom:git:discard", projectRoot, relativePath, isUntracked),
  },
  terminal: {
    create: (projectRoot: string, cols = 80, rows = 24) =>
      ipcRenderer.invoke("veloom:terminal:create", projectRoot, cols, rows),
    write: (id: string, data: string) => ipcRenderer.invoke("veloom:terminal:write", id, data),
    resize: (id: string, cols: number, rows: number) =>
      ipcRenderer.invoke("veloom:terminal:resize", id, cols, rows),
    kill: (id: string) => ipcRenderer.invoke("veloom:terminal:kill", id),
    onEvent: (listener: (event: TerminalEvent) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, payload: TerminalEvent) => listener(payload);
      ipcRenderer.on("veloom:terminal:event", wrapped);
      return () => ipcRenderer.removeListener("veloom:terminal:event", wrapped);
    },
  },
  schedules: {
    list: (projectId: string) => ipcRenderer.invoke("veloom:schedules:list", projectId),
    upsert: (input: ScheduledTaskInput) => ipcRenderer.invoke("veloom:schedules:upsert", input),
    toggle: (taskId: string, enabled: boolean) => ipcRenderer.invoke("veloom:schedules:toggle", taskId, enabled),
    delete: (taskId: string) => ipcRenderer.invoke("veloom:schedules:delete", taskId),
    runNow: (taskId: string) => ipcRenderer.invoke("veloom:schedules:runNow", taskId),
    cancelRun: (taskId: string) => ipcRenderer.invoke("veloom:schedules:cancelRun", taskId),
    previewCron: (expression: string) => ipcRenderer.invoke("veloom:schedules:previewCron", expression),
    listRuns: (taskId: string) => ipcRenderer.invoke("veloom:schedules:listRuns", taskId),
    listProjectRuns: (projectId: string) => ipcRenderer.invoke("veloom:schedules:listProjectRuns", projectId),
  },
  sessions: {
    list: (projectId: string, query?: string) => ipcRenderer.invoke("veloom:sessions:list", projectId, query),
    create: (projectId: string, providerId: ProviderId, title?: string) =>
      ipcRenderer.invoke("veloom:sessions:create", projectId, providerId, title),
    delete: (sessionId: string) => ipcRenderer.invoke("veloom:sessions:delete", sessionId),
    rename: (sessionId: string, title: string) => ipcRenderer.invoke("veloom:sessions:rename", sessionId, title),
    setPinned: (sessionId: string, pinned: boolean) =>
      ipcRenderer.invoke("veloom:sessions:setPinned", sessionId, pinned),
    setArchived: (sessionId: string, archived: boolean) =>
      ipcRenderer.invoke("veloom:sessions:setArchived", sessionId, archived),
    moveToGroup: (sessionId: string, groupId: string | null) =>
      ipcRenderer.invoke("veloom:sessions:moveToGroup", sessionId, groupId),
    reorder: (projectId: string, sourceSessionId: string, targetSessionId: string) =>
      ipcRenderer.invoke("veloom:sessions:reorder", projectId, sourceSessionId, targetSessionId),
    getOrganization: (projectId: string) => ipcRenderer.invoke("veloom:sessions:getOrg", projectId),
    updateOrganization: (projectId: string, patch) =>
      ipcRenderer.invoke("veloom:sessions:updateOrg", projectId, patch),
    createGroup: (projectId: string, name: string) =>
      ipcRenderer.invoke("veloom:sessions:createGroup", projectId, name),
    renameGroup: (projectId: string, groupId: string, name: string) =>
      ipcRenderer.invoke("veloom:sessions:renameGroup", projectId, groupId, name),
    removeGroup: (projectId: string, groupId: string) =>
      ipcRenderer.invoke("veloom:sessions:removeGroup", projectId, groupId),
    updateConfig: (
      sessionId: string,
      patch: {
        providerId?: ProviderId;
        modelId?: string | null;
        thoughtLevel?: string | null;
        modeId?: string | null;
        loomReferenceEnabled?: boolean;
        linkedActionId?: string | null;
      }
    ) => ipcRenderer.invoke("veloom:sessions:updateConfig", sessionId, patch),
    flushLoom: (sessionId: string) => ipcRenderer.invoke("veloom:sessions:flushLoom", sessionId),
    getMessages: (sessionId: string) => ipcRenderer.invoke("veloom:sessions:getMessages", sessionId),
    compact: (sessionId: string) => ipcRenderer.invoke("veloom:sessions:compact", sessionId),
    exportMarkdown: (params: { sessionId: string; messageId?: string; saveToSpace?: boolean }) =>
      ipcRenderer.invoke("veloom:sessions:exportMarkdown", params),
    exportDocx: (params: { sessionId: string; messageId?: string; saveToSpace?: boolean }) =>
      ipcRenderer.invoke("veloom:sessions:exportDocx", params),
    forkFromMessage: (sessionId: string, messageId: string) =>
      ipcRenderer.invoke("veloom:sessions:forkFromMessage", sessionId, messageId),
  },
  chat: {
    send: (sessionId: string, text: string, attachments?: PromptAttachment[]) =>
      ipcRenderer.invoke("veloom:chat:send", sessionId, text, attachments),
    retryFromMessage: (sessionId: string, messageId: string, editedText?: string) =>
      ipcRenderer.invoke("veloom:chat:retryFromMessage", sessionId, messageId, editedText),
    cancel: (sessionId: string) => ipcRenderer.invoke("veloom:chat:cancel", sessionId),
    respondPermission: (requestId: string, optionId: string | null) =>
      ipcRenderer.invoke("veloom:chat:respondPermission", requestId, optionId),
    respondElicitation: (requestId, decision, sessionId) =>
      ipcRenderer.invoke("veloom:chat:respondElicitation", requestId, decision, sessionId),
    onEvent: (listener: (event: StreamEvent) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, payload: StreamEvent) => listener(payload);
      ipcRenderer.on("veloom:event", wrapped);
      return () => ipcRenderer.removeListener("veloom:event", wrapped);
    },
  },
  extensions: {
    listMcpServers: () => ipcRenderer.invoke("veloom:ext:listMcp"),
    upsertMcpServer: (server: Omit<McpServerConfig, "source">) =>
      ipcRenderer.invoke("veloom:ext:upsertMcp", server),
    deleteMcpServer: (id: string) => ipcRenderer.invoke("veloom:ext:deleteMcp", id),
    toggleMcpServer: (id: string, enabled: boolean) => ipcRenderer.invoke("veloom:ext:toggleMcp", id, enabled),
    testMcpServer: (id: string) => ipcRenderer.invoke("veloom:ext:testMcp", id),
    listPlugins: () => ipcRenderer.invoke("veloom:ext:listPlugins"),
    togglePlugin: (id: string, enabled: boolean) => ipcRenderer.invoke("veloom:ext:togglePlugin", id, enabled),
    updatePluginSetting: (id: string, key: string, value: string) =>
      ipcRenderer.invoke("veloom:ext:updatePluginSetting", id, key, value),
    importPluginFolder: () => ipcRenderer.invoke("veloom:ext:importPlugin"),
    importSmartPluginFolder: () => ipcRenderer.invoke("veloom:ext:importSmartPlugin"),
    createCliPlugin: (input) => ipcRenderer.invoke("veloom:ext:createCliPlugin", input),
    deletePlugin: (id: string) => ipcRenderer.invoke("veloom:ext:deletePlugin", id),
    probeCli: (command: string, versionArgs?: string[], autoPluginId?: string) =>
      ipcRenderer.invoke("veloom:ext:probeCli", command, versionArgs, autoPluginId),
    revealExtensionPath: (targetPath: string) =>
      ipcRenderer.invoke("veloom:ext:revealExtensionPath", targetPath),
    listSkills: (projectPath?: string) => ipcRenderer.invoke("veloom:ext:listSkills", projectPath),
    importSkillFolder: () => ipcRenderer.invoke("veloom:ext:importSkill"),
    listMarketplace: (opts) => ipcRenderer.invoke("veloom:ext:listMarketplace", opts),
    loadMoreMarketplace: (input) => ipcRenderer.invoke("veloom:ext:loadMoreMarketplace", input),
    listMarketplaceSources: () => ipcRenderer.invoke("veloom:ext:listMarketplaceSources"),
    addMarketplaceSource: (input) => ipcRenderer.invoke("veloom:ext:addMarketplaceSource", input),
    toggleMarketplaceSource: (id: string, enabled: boolean) =>
      ipcRenderer.invoke("veloom:ext:toggleMarketplaceSource", id, enabled),
    removeMarketplaceSource: (id: string) => ipcRenderer.invoke("veloom:ext:removeMarketplaceSource", id),
    installMarketplaceItem: ({ id, sourceId }) => ipcRenderer.invoke("veloom:ext:installMarketplaceItem", { id, sourceId }),
    installAntigravityPlugin: (target: string) => ipcRenderer.invoke("veloom:ext:installAntigravityPlugin", target),
    uninstallExternalPlugin: (input) => ipcRenderer.invoke("veloom:ext:uninstallExternalPlugin", input),
    toggleExternalPlugin: (input) => ipcRenderer.invoke("veloom:ext:toggleExternalPlugin", input),
    probePluginAuth: (input) => ipcRenderer.invoke("veloom:ext:probePluginAuth", input),
    openPluginAuthWindow: (input) => ipcRenderer.invoke("veloom:ext:openPluginAuthWindow", input),
    clearMcpAuthToken: (mcpServerId: string) => ipcRenderer.invoke("veloom:ext:clearMcpAuthToken", mcpServerId),
    listMailAccounts: () => ipcRenderer.invoke("veloom:ext:listMailAccounts"),
    upsertMailAccount: (input) => ipcRenderer.invoke("veloom:ext:upsertMailAccount", input),
    deleteMailAccount: (id: string) => ipcRenderer.invoke("veloom:ext:deleteMailAccount", id),
    testMailAccount: (input) => ipcRenderer.invoke("veloom:ext:testMailAccount", input),
    listCalendarFeeds: () => ipcRenderer.invoke("veloom:ext:listCalendarFeeds"),
    upsertCalendarFeed: (input) => ipcRenderer.invoke("veloom:ext:upsertCalendarFeed", input),
    deleteCalendarFeed: (id: string) => ipcRenderer.invoke("veloom:ext:deleteCalendarFeed", id),
  },
  settings: {
    getPermissionPolicy: () => ipcRenderer.invoke("veloom:settings:getPermissionPolicy"),
    setPermissionPolicy: (policy: Partial<PermissionPolicy>) =>
      ipcRenderer.invoke("veloom:settings:setPermissionPolicy", policy),
    clearSessionApprovals: () => ipcRenderer.invoke("veloom:settings:clearSessionApprovals"),
    getPreferences: () => ipcRenderer.invoke("veloom:settings:getPreferences"),
    setPreferences: (patch: AppPreferencesPatch) =>
      ipcRenderer.invoke("veloom:settings:setPreferences", patch),
    pickCliExecutable: () => ipcRenderer.invoke("veloom:settings:pickCliExecutable"),
    pickDirectory: (title?: string) => ipcRenderer.invoke("veloom:settings:pickDirectory", title),
    setThemeSource: (theme: ThemePreference) =>
      ipcRenderer.invoke("veloom:settings:setThemeSource", theme),
    openDataDir: () => ipcRenderer.invoke("veloom:settings:openDataDir"),
    exportBackup: () => ipcRenderer.invoke("veloom:settings:exportBackup"),
    restoreBackup: () => ipcRenderer.invoke("veloom:settings:restoreBackup"),
    exportDiagnostics: () => ipcRenderer.invoke("veloom:settings:exportDiagnostics"),
    testProxy: (proxyUrl: string) => ipcRenderer.invoke("veloom:settings:testProxy", proxyUrl),
    getRuntimeEnvCheck: () => ipcRenderer.invoke("veloom:settings:getRuntimeEnvCheck"),
    getStorageBreakdown: () => ipcRenderer.invoke("veloom:settings:getStorageBreakdown"),
    cleanupStorage: () => ipcRenderer.invoke("veloom:settings:cleanupStorage"),
    runAutoBackupNow: () => ipcRenderer.invoke("veloom:settings:runAutoBackupNow"),
    getBudgetStatus: () => ipcRenderer.invoke("veloom:settings:getBudgetStatus"),
  },
  usage: {
    getStats: (range: UsageRange, projectId?: string | null) =>
      ipcRenderer.invoke("veloom:usage:getStats", range, projectId ?? null),
    probeOfficialClis: () => ipcRenderer.invoke("veloom:usage:probeOfficialClis"),
  },
  search: {
    global: (projectId: string | null, query: string) =>
      ipcRenderer.invoke("veloom:search:global", projectId, query),
  },
  loom: {
    listProfiles: () => ipcRenderer.invoke("veloom:loom:listProfiles"),
    createProfile: (input) => ipcRenderer.invoke("veloom:loom:createProfile", input),
    renameProfile: (loomId: string, name: string, description?: string) =>
      ipcRenderer.invoke("veloom:loom:renameProfile", loomId, name, description),
    selectActiveProfile: (loomId: string) => ipcRenderer.invoke("veloom:loom:selectActiveProfile", loomId),
    removeProfile: (loomId: string) => ipcRenderer.invoke("veloom:loom:removeProfile", loomId),
    getOverview: (loomId?: string) => ipcRenderer.invoke("veloom:loom:getOverview", loomId),
    init: (loomId?: string) => ipcRenderer.invoke("veloom:loom:init", loomId),
    pickDir: (loomId?: string) => ipcRenderer.invoke("veloom:loom:pickDir", loomId),
    pickNewLoomDir: () => ipcRenderer.invoke("veloom:loom:pickNewLoomDir"),
    openInFinder: (loomId?: string) => ipcRenderer.invoke("veloom:loom:openInFinder", loomId),
    readFile: (relativePath: string, loomId?: string) =>
      ipcRenderer.invoke("veloom:loom:readFile", relativePath, loomId),
    saveFile: (relativePath: string, content: string, loomId: string | undefined, expectedRevision: string) =>
      ipcRenderer.invoke("veloom:loom:saveFile", relativePath, content, loomId, expectedRevision),
    updateNoteMetadata: (input, loomId?: string) => ipcRenderer.invoke("veloom:loom:updateNoteMetadata", input, loomId),
    upsertNote: (input, loomId?: string) => ipcRenderer.invoke("veloom:loom:upsertNote", input, loomId),
    deleteNote: (slug: string, loomId?: string) => ipcRenderer.invoke("veloom:loom:deleteNote", slug, loomId),
    search: (query: string, loomId?: string) => ipcRenderer.invoke("veloom:loom:search", query, loomId),
    rebuildIndex: (loomId?: string) => ipcRenderer.invoke("veloom:loom:rebuildIndex", loomId),
    scanTodos: (loomId?: string) => ipcRenderer.invoke("veloom:loom:scanTodos", loomId),
  },
  loom2: {
    getWorkspaceState: (projectId?: string) => ipcRenderer.invoke("veloom:loom2:getWorkspaceState", projectId),
    projectStarMap: (projectId: string, mode: "panorama" | "focus", focusedCoreId?: string | null, includeComets = true) =>
      ipcRenderer.invoke("veloom:loom2:projectStarMap", projectId, mode, focusedCoreId ?? null, includeComets),
    setSelfAnchor: (projectId: string, input) => ipcRenderer.invoke("veloom:loom2:setSelfAnchor", projectId, input),
    readDoc: (projectId: string, docIdOrSlug: string, layer?: "semantic" | "body" | "full") =>
      ipcRenderer.invoke("veloom:loom2:readDoc", projectId, docIdOrSlug, layer ?? "full"),
    humanEditDoc: (projectId: string, docId: string, body: string, title?: string) =>
      ipcRenderer.invoke("veloom:loom2:humanEditDoc", projectId, docId, body, title),
    updateDocMeta: (projectId: string, docId: string, patch) =>
      ipcRenderer.invoke("veloom:loom2:updateDocMeta", projectId, docId, patch),
    listDocLinks: (projectId: string, docIds?: string[]) =>
      ipcRenderer.invoke("veloom:loom2:listDocLinks", projectId, docIds),
    removeDocLink: (projectId: string, linkId: string) =>
      ipcRenderer.invoke("veloom:loom2:removeDocLink", projectId, linkId),
    rewriteDoc: (input) => ipcRenderer.invoke("veloom:loom2:rewriteDoc", input),
    deleteDoc: (projectId: string, docId: string) => ipcRenderer.invoke("veloom:loom2:deleteDoc", projectId, docId),
    setHumanRule: (projectId: string, input) => ipcRenderer.invoke("veloom:loom2:setHumanRule", projectId, input),
    toggleRule: (projectId: string, ruleId: string, enabled: boolean) =>
      ipcRenderer.invoke("veloom:loom2:toggleRule", projectId, ruleId, enabled),
    suppressRule: (projectId: string, ruleId: string) =>
      ipcRenderer.invoke("veloom:loom2:suppressRule", projectId, ruleId),
    upsertExternalSource: (projectId: string, input) =>
      ipcRenderer.invoke("veloom:loom2:upsertExternalSource", projectId, input),
    listActions: (projectId: string, statusFilter?: string[]) =>
      ipcRenderer.invoke("veloom:loom2:listActions", projectId, statusFilter),
    decideAction: (projectId: string, params) => ipcRenderer.invoke("veloom:loom2:decideAction", projectId, params),
    saveDraftEdit: (projectId: string, actionId: string, draftText: string, mailAccountId?: string) =>
      ipcRenderer.invoke("veloom:loom2:saveDraftEdit", projectId, actionId, draftText, mailAccountId),
    savePlanEdit: (projectId: string, actionId: string, executionPlan) =>
      ipcRenderer.invoke("veloom:loom2:savePlanEdit", projectId, actionId, executionPlan),
    escalateDraftToPlan: (projectId: string, params) =>
      ipcRenderer.invoke("veloom:loom2:escalateDraftToPlan", projectId, params),
    approveAndStartPlan: (projectId: string, params) =>
      ipcRenderer.invoke("veloom:loom2:approveAndStartPlan", projectId, params),
    acceptPlanArtifacts: (projectId: string, params) =>
      ipcRenderer.invoke("veloom:loom2:acceptPlanArtifacts", projectId, params),
    stageDraftToWorkspaceRevision: (projectId: string, actionId: string) =>
      ipcRenderer.invoke("veloom:loom2:stageDraftToWorkspaceRevision", projectId, actionId),
    authorizeAndDispatch: (projectId: string, actionId: string, providedApprovalHash: string) =>
      ipcRenderer.invoke("veloom:loom2:authorizeAndDispatch", projectId, actionId, providedApprovalHash),
    reconcileDispatch: (projectId: string, params) =>
      ipcRenderer.invoke("veloom:loom2:reconcileDispatch", projectId, params),
    getActiveUnknownAttempt: (projectId: string, actionId: string) =>
      ipcRenderer.invoke("veloom:loom2:getActiveUnknownAttempt", projectId, actionId),
    completeActionManually: (projectId: string, actionId: string, note?: string) =>
      ipcRenderer.invoke("veloom:loom2:completeActionManually", projectId, actionId, note),
    dismissAction: (projectId: string, params) =>
      ipcRenderer.invoke("veloom:loom2:dismissAction", projectId, params),
    rejectActionAsWrong: (projectId: string, params) =>
      ipcRenderer.invoke("veloom:loom2:rejectActionAsWrong", projectId, params),
    rejectInference: (projectId: string, params) =>
      ipcRenderer.invoke("veloom:loom2:rejectInference", projectId, params),
    deleteAction: (projectId: string, actionId: string) =>
      ipcRenderer.invoke("veloom:loom2:deleteAction", projectId, actionId),
    createManualTodo: (input) => ipcRenderer.invoke("veloom:loom2:createManualTodo", input),
    updateManualTodo: (input) => ipcRenderer.invoke("veloom:loom2:updateManualTodo", input),
    updateActionDomain: (actionId: string, domainScope) =>
      ipcRenderer.invoke("veloom:loom2:updateActionDomain", actionId, domainScope),
    snoozeAction: (actionId: string, snoozedUntil: string | null) =>
      ipcRenderer.invoke("veloom:loom2:snoozeAction", actionId, snoozedUntil),
    reopenAction: (actionId: string) => ipcRenderer.invoke("veloom:loom2:reopenAction", actionId),
    exportActionDeliverable: (projectId: string, input) =>
      ipcRenderer.invoke("veloom:loom2:exportActionDeliverable", projectId, input),
    runFastCycleNow: (projectId: string) => ipcRenderer.invoke("veloom:loom2:runFastCycleNow", projectId),
    runSlowGardenerNow: (projectId: string) => ipcRenderer.invoke("veloom:loom2:runSlowGardenerNow", projectId),
    refreshWelcomeGreeting: (projectId?: string | null) =>
      ipcRenderer.invoke("veloom:loom2:refreshWelcomeGreeting", projectId ?? null),
    migrateLegacy: (projectId: string, legacyDir: string) =>
      ipcRenderer.invoke("veloom:loom2:migrateLegacy", projectId, legacyDir),
    onUpdated: (listener: (payload: { projectId: string; reason: string }) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, payload: { projectId: string; reason: string }) => listener(payload);
      ipcRenderer.on("veloom:loom2:updated", wrapped);
      return () => ipcRenderer.off("veloom:loom2:updated", wrapped);
    },
    onProgress: (listener: (progress: import("../../../packages/shared/src/Types.js").LoomCycleProgress) => void) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        progress: import("../../../packages/shared/src/Types.js").LoomCycleProgress
      ) => listener(progress);
      ipcRenderer.on("veloom:loom2:progress", wrapped);
      return () => ipcRenderer.off("veloom:loom2:progress", wrapped);
    },
    onTrayNavigate: (
      listener: (payload: {
        tab?: "todo" | "loom" | "chat" | "schedules" | "space" | "plugins";
        settingsSection?: string;
        actionId?: string;
        projectId?: string;
        sessionId?: string;
        scheduleTaskId?: string;
        runCycle?: boolean;
      }) => void
    ) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        payload: {
          tab?: "todo" | "loom" | "chat" | "schedules" | "space" | "plugins";
          settingsSection?: string;
          actionId?: string;
          projectId?: string;
          sessionId?: string;
          scheduleTaskId?: string;
          runCycle?: boolean;
        }
      ) => listener(payload);
      ipcRenderer.on("veloom:tray:navigate", wrapped);
      return () => ipcRenderer.off("veloom:tray:navigate", wrapped);
    },
  },
  quickInbox: {
    openWindow: (projectId?: string | null) => ipcRenderer.invoke("veloom:quickInbox:openWindow", projectId ?? null),
    hideWindow: () => ipcRenderer.invoke("veloom:quickInbox:hideWindow"),
    resizeWindow: (height: number) => ipcRenderer.invoke("veloom:quickInbox:resizeWindow", height),
    getContext: (projectId?: string | null) => ipcRenderer.invoke("veloom:quickInbox:getContext", projectId ?? null),
    setActiveProject: (projectId: string | null) => ipcRenderer.invoke("veloom:quickInbox:setActiveProject", projectId),
    pickFiles: () => ipcRenderer.invoke("veloom:quickInbox:pickFiles"),
    getDroppedFilePaths: (files: File[]) => {
      const paths: string[] = [];
      for (const file of Array.from(files ?? [])) {
        try {
          const p = webUtils.getPathForFile(file);
          if (p) paths.push(p);
        } catch {
          // ignore non-host file
        }
      }
      return paths;
    },
    submit: (input) => ipcRenderer.invoke("veloom:quickInbox:submit", input),
    listDays: (projectId?: string) => ipcRenderer.invoke("veloom:quickInbox:listDays", projectId),
    readDay: (projectId: string, date: string) => ipcRenderer.invoke("veloom:quickInbox:readDay", projectId, date),
    revealLocalPath: (projectId: string, targetPath: string, date?: string) =>
      ipcRenderer.invoke("veloom:quickInbox:revealLocalPath", projectId, targetPath, date),
    promoteDayToProject: (projectId: string, date: string) =>
      ipcRenderer.invoke("veloom:quickInbox:promoteDayToProject", projectId, date),
    onContext: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, ctx: import("../../../packages/shared/src/Types.js").QuickInboxWindowContext) =>
        listener(ctx);
      ipcRenderer.on("veloom:quickInbox:context", wrapped);
      return () => ipcRenderer.off("veloom:quickInbox:context", wrapped);
    },
  },
  speech: {
    getStatus: () => ipcRenderer.invoke("veloom:speech:getStatus"),
    install: (source) => ipcRenderer.invoke("veloom:speech:install", source),
    cancelInstall: () => ipcRenderer.invoke("veloom:speech:cancelInstall"),
    uninstall: () => ipcRenderer.invoke("veloom:speech:uninstall"),
    checkMicPermission: (request = false) => ipcRenderer.invoke("veloom:speech:checkMicPermission", request),
    startSession: (input) => ipcRenderer.invoke("veloom:speech:startSession", input),
    pushAudioChunk: (sessionId, pcm16Base64) =>
      ipcRenderer.invoke("veloom:speech:pushAudioChunk", sessionId, pcm16Base64),
    stopSession: (sessionId) => ipcRenderer.invoke("veloom:speech:stopSession", sessionId),
    cancelSession: (sessionId) => ipcRenderer.invoke("veloom:speech:cancelSession", sessionId),
    openSettings: () => ipcRenderer.invoke("veloom:speech:openSettings"),
    onInstallProgress: (listener) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        progress: import("../../../packages/shared/src/Types.js").SpeechInstallProgress
      ) => listener(progress);
      ipcRenderer.on("veloom:speech:installProgress", wrapped);
      return () => ipcRenderer.off("veloom:speech:installProgress", wrapped);
    },
    onSessionEvent: (listener) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        event: import("../../../packages/shared/src/Types.js").SpeechSessionEvent
      ) => listener(event);
      ipcRenderer.on("veloom:speech:event", wrapped);
      return () => ipcRenderer.off("veloom:speech:event", wrapped);
    },
  },
};

contextBridge.exposeInMainWorld("veloom", api);
