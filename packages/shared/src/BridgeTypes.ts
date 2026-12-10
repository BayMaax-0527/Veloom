import type {
  CliAuthEvent,
  CliAuthStartResult,
  CliAuthStatusResult,
  CliCatalogResponse,
  CliInstallEvent,
  CliInstallRequest,
} from "./CliAgentTypes.js";
import type {
  AcpProviderId,
  ApiProviderProfile,
  ApiTestResult,
  AppPreferences,
  AppPreferencesPatch,
  CliTestResult,
  ConversationOrganization,
  ElicitationDecisionPayload,
  GlobalSearchItem,
  SpreadsheetSearchLocation,
  LocalAttachmentIntakeResult,
  MessageRecord,
  PermissionPolicy,
  ProjectRecord,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ProviderMentionContext,
  SessionRecord,
  ThemePreference,
} from "./CoreTypes.js";
import type {
  CliPluginCreateInput,
  CliProbeResult,
  MarketplaceCatalogResponse,
  MarketplacePluginItem,
  MarketplaceSourceConfig,
  MarketplaceSourceKind,
  McpServerConfig,
  McpTestResult,
  PluginAuthProbeResult,
  PluginAuthWindowOpenInput,
  PluginManifest,
  SkillInfo,
} from "./PluginMarketplaceTypes.js";
import type { OfficialCliUsageProbe, UsageRange, UsageStatsSummary } from "./UsageTypes.js";
import type {
  ActiveCanvasState,
  CanvasDraftRecord,
  DraftResolution,
  DraftResolutionInput,
  FileEntry,
  GitDiffResult,
  GitStatusResult,
  LoomNoteMeta,
  LoomNoteMetadataUpdate,
  LoomNoteWriteInput,
  LoomOverview,
  LoomProfile,
  LoomRegistryState,
  LoomSearchHit,
  LoomTodoItem,
  OfficePreviewData,
  ProjectContentSearchOptions,
  ProjectContentSearchResult,
  ScheduledTaskInput,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  SpreadsheetPreviewData,
  StreamEvent,
  TerminalEvent,
} from "./WorkspaceTypes.js";

export interface VeloomApi {
  providers: {
    list: () => Promise<ProviderInfo[]>;
    getConfig: (providerId: ProviderId, sessionId?: string | null, projectId?: string | null) => Promise<ProviderConfigState>;
    listMentionContext: (providerId: ProviderId, projectRoot?: string | null) => Promise<ProviderMentionContext>;
    testCli: (providerId: AcpProviderId, customPath?: string | null) => Promise<CliTestResult>;
    getCliCatalog: (forceRefresh?: boolean) => Promise<CliCatalogResponse>;
    installCli: (req: CliInstallRequest) => Promise<{ ok: boolean; provider?: ProviderInfo; error?: string }>;
    cancelCliInstall: (providerId: string) => Promise<{ ok: boolean }>;
    installCliAdapter: (providerId: string) => Promise<{ ok: boolean; provider?: ProviderInfo; error?: string }>;
    startCliAuth: (providerId: string) => Promise<CliAuthStartResult>;
    sendCliAuthInput: (sessionId: string, input: string) => Promise<{ ok: boolean }>;
    cancelCliAuth: (sessionId: string) => Promise<{ ok: boolean }>;
    checkCliAuth: (providerId: string) => Promise<CliAuthStatusResult>;
    setCliHidden: (providerId: string, hidden: boolean) => Promise<AppPreferences>;
    pickCliInstallDir: () => Promise<string | null>;
    onCliInstallEvent: (listener: (event: CliInstallEvent) => void) => () => void;
    onCliAuthEvent: (listener: (event: CliAuthEvent) => void) => () => void;
    listApiProfiles: () => Promise<ApiProviderProfile[]>;
    upsertApiProfile: (profile: ApiProviderProfile) => Promise<ApiProviderProfile[]>;
    deleteApiProfile: (id: string) => Promise<ApiProviderProfile[]>;
    toggleApiProfile: (id: string, enabled: boolean) => Promise<ApiProviderProfile[]>;
    testApiProfile: (profile: ApiProviderProfile) => Promise<ApiTestResult>;
    fetchApiModels: (
      profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "headers">
    ) => Promise<{ ok: boolean; models: string[]; error?: string }>;
    getSecurityStatus: () => Promise<{ keychainEncrypted: boolean }>;
  };
  projects: {
    list: () => Promise<ProjectRecord[]>;
    pickAndOpen: () => Promise<ProjectRecord | null>;
    ensureDefault: () => Promise<ProjectRecord>;
    remove: (projectId: string) => Promise<{ ok: boolean }>;
  };
  files: {
    list: (dirPath: string, projectRoot: string, includeHidden?: boolean) => Promise<FileEntry[]>;
    listProjectFiles: (projectRoot: string, includeHidden?: boolean) => Promise<FileEntry[]>;
    readText: (filePath: string, projectRoot: string) => Promise<import("./ProjectFiles.js").TextFileSnapshot>;
    readImageDataUrl: (
      filePath: string,
      projectRoot?: string | null
    ) => Promise<{ dataUrl: string; size: number; mimeType: string }>;
    saveImageAsset: (params: {
      projectRoot: string;
      fileName: string;
      mimeType: string;
      dataBase64: string;
      documentPath?: string | null;
    }) => Promise<{ path: string; relativePath: string; markdownPath: string }>;
    promoteToolScreenshotToProject: (params: {
      sourcePath: string;
      projectRoot: string;
      fileName?: string;
    }) => Promise<{ path: string; relativePath: string; markdownPath: string }>;
    writeText: (filePath: string, projectRoot: string, content: string, expectedRevision: string) => Promise<{ ok: true; revision: string }>;
    createText: (filePath: string, projectRoot: string, content: string) => Promise<{ ok: true }>;
    createDir: (dirPath: string, projectRoot: string) => Promise<{ ok: boolean }>;
    renameItem: (oldPath: string, newName: string, projectRoot: string) => Promise<{ ok: boolean; newPath: string }>;
    moveItems: (
      sourcePaths: string[],
      targetDir: string,
      projectRoot: string
    ) => Promise<{ moved: Array<{ from: string; to: string }>; error?: string }>;
    duplicateItem: (
      sourcePath: string,
      projectRoot: string
    ) => Promise<{ ok: boolean; newPath: string }>;
    deleteItem: (targetPath: string, projectRoot: string) => Promise<{ ok: boolean }>;
    importFiles: (targetDir: string, projectRoot: string) => Promise<{ imported: string[] }>;
    revealInFinder: (targetPath: string, projectRoot: string) => Promise<{ ok: boolean }>;
    openExternalUrl: (url: string) => Promise<{ ok: boolean }>;
    saveExportFile: (params: {
      defaultFileName: string;
      filters?: Array<{ name: string; extensions: string[] }>;
      dataBase64?: string;
      textContent?: string;
    }) => Promise<{ ok: boolean; savedPath?: string; canceled?: boolean; error?: string }>;
    exportHtmlToPdf: (params: {
      defaultFileName: string;
      html: string;
    }) => Promise<{ ok: boolean; savedPath?: string; canceled?: boolean; error?: string }>;
    readSpreadsheet: (filePath: string, projectRoot: string, target?: SpreadsheetSearchLocation) => Promise<SpreadsheetPreviewData>;
    readOfficePreview: (filePath: string, projectRoot: string) => Promise<OfficePreviewData>;
    generateOffice: (params: {
      projectRoot: string;
      format: "docx" | "xlsx" | "pptx";
      relativePath: string;
      title?: string;
      markdown?: string;
      docx?: import("./OfficeDeliverables.js").DocxGenerationInput;
      xlsx?: import("./OfficeDeliverables.js").XlsxGenerationInput;
      pptx?: import("./OfficeDeliverables.js").PptxGenerationInput;
    }) => Promise<{ ok: boolean; path?: string; relativePath?: string; bytes?: number; error?: string }>;
    watchFile: (filePath: string, projectRoot: string) => Promise<{ ok: boolean }>;
    unwatchFile: () => Promise<{ ok: boolean }>;
    setActiveCanvas: (projectRoot: string, canvas: ActiveCanvasState | null) => Promise<{ ok: boolean }>;
    listDrafts: (projectRoot: string) => Promise<CanvasDraftRecord[]>;
    applyDraft: (draftId: string, projectRoot: string) => Promise<DraftResolution>;
    resolveDraft: (params: DraftResolutionInput) => Promise<DraftResolution>;
    rejectDraft: (draftId: string, projectRoot: string) => Promise<DraftResolution>;
    pickExternalPaths: () => Promise<string[]>;
    pickLocalAttachments: (projectRoot?: string | null) => Promise<LocalAttachmentIntakeResult>;
    inspectLocalPaths: (rawPaths: string[], projectRoot?: string | null) => Promise<LocalAttachmentIntakeResult>;
    resolveDroppedFiles: (
      files: File[],
      projectRoot?: string | null,
      extraPaths?: string[]
    ) => Promise<LocalAttachmentIntakeResult>;
    searchContent: (
      projectRoot: string,
      query: string,
      opts?: ProjectContentSearchOptions
    ) => Promise<ProjectContentSearchResult>;
  };
  git: {
    status: (projectRoot: string) => Promise<GitStatusResult>;
    diff: (projectRoot: string, relativePath: string, staged?: boolean) => Promise<GitDiffResult>;
    stage: (projectRoot: string, relativePath: string) => Promise<{ ok: boolean }>;
    unstage: (projectRoot: string, relativePath: string) => Promise<{ ok: boolean }>;
    discard: (projectRoot: string, relativePath: string, isUntracked: boolean) => Promise<{ ok: boolean }>;
  };
  terminal: {
    create: (projectRoot: string, cols?: number, rows?: number) => Promise<{ id: string; shell: string; cwd: string }>;
    write: (id: string, data: string) => Promise<{ ok: boolean }>;
    resize: (id: string, cols: number, rows: number) => Promise<{ ok: boolean }>;
    kill: (id: string) => Promise<{ ok: boolean }>;
    onEvent: (listener: (event: TerminalEvent) => void) => () => void;
  };
  schedules: {
    list: (projectId: string) => Promise<ScheduledTaskRecord[]>;
    upsert: (input: ScheduledTaskInput) => Promise<ScheduledTaskRecord>;
    toggle: (taskId: string, enabled: boolean) => Promise<ScheduledTaskRecord>;
    delete: (taskId: string) => Promise<{ ok: boolean }>;
    runNow: (taskId: string) => Promise<{ ok: boolean; runId?: string; error?: string }>;
    cancelRun: (taskId: string) => Promise<{ ok: boolean }>;
    previewCron: (expression: string) => Promise<{ valid: boolean; error?: string; nextRunAt: string | null }>;
    listRuns: (taskId: string) => Promise<ScheduledTaskRunRecord[]>;
    listProjectRuns: (projectId: string) => Promise<Array<ScheduledTaskRunRecord & { taskName: string }>>;
  };
  sessions: {
    list: (projectId: string, query?: string) => Promise<SessionRecord[]>;
    create: (projectId: string, providerId: ProviderId, title?: string) => Promise<SessionRecord>;
    delete: (sessionId: string) => Promise<{ ok: boolean }>;
    rename: (sessionId: string, title: string) => Promise<SessionRecord>;
    setPinned: (sessionId: string, pinned: boolean) => Promise<SessionRecord>;
    setArchived: (sessionId: string, archived: boolean) => Promise<SessionRecord>;
    moveToGroup: (sessionId: string, groupId: string | null) => Promise<SessionRecord>;
    reorder: (projectId: string, sourceSessionId: string, targetSessionId: string) => Promise<SessionRecord[]>;
    getOrganization: (projectId: string) => Promise<ConversationOrganization>;
    updateOrganization: (
      projectId: string,
      patch: Partial<Pick<ConversationOrganization, "grouped" | "order" | "archive">>
    ) => Promise<ConversationOrganization>;
    createGroup: (projectId: string, name: string) => Promise<ConversationOrganization>;
    renameGroup: (projectId: string, groupId: string, name: string) => Promise<ConversationOrganization>;
    removeGroup: (projectId: string, groupId: string) => Promise<ConversationOrganization>;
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
    ) => Promise<{ session: SessionRecord; config: ProviderConfigState | null }>;
    flushLoom: (sessionId: string) => Promise<{ ok: boolean; triggered: boolean }>;
    getMessages: (sessionId: string) => Promise<MessageRecord[]>;
    compact: (
      sessionId: string
    ) => Promise<{ ok: boolean; compactedCount: number; summary?: string; error?: string }>;
    exportMarkdown: (params: {
      sessionId: string;
      messageId?: string;
      saveToSpace?: boolean;
    }) => Promise<{ ok: boolean; savedPath?: string; canceled?: boolean; error?: string }>;
    exportDocx: (params: {
      sessionId: string;
      messageId?: string;
      saveToSpace?: boolean;
    }) => Promise<{ ok: boolean; savedPath?: string; relativePath?: string; canceled?: boolean; error?: string }>;
    forkFromMessage: (sessionId: string, messageId: string) => Promise<SessionRecord>;
  };
  chat: {
    send: (sessionId: string, text: string, attachments?: PromptAttachment[]) => Promise<{ ok: boolean; error?: string }>;
    retryFromMessage: (
      sessionId: string,
      messageId: string,
      editedText?: string
    ) => Promise<{ ok: boolean; error?: string }>;
    cancel: (sessionId: string) => Promise<{ ok: boolean }>;
    respondPermission: (requestId: string, optionId: string | null) => Promise<{ ok: boolean }>;
    respondElicitation: (
      requestId: string,
      decision: ElicitationDecisionPayload,
      sessionId?: string
    ) => Promise<{ ok: boolean }>;
    onEvent: (listener: (event: StreamEvent) => void) => () => void;
  };
  extensions: {
    listMcpServers: () => Promise<McpServerConfig[]>;
    upsertMcpServer: (server: Omit<McpServerConfig, "source">) => Promise<McpServerConfig[]>;
    deleteMcpServer: (id: string) => Promise<McpServerConfig[]>;
    toggleMcpServer: (id: string, enabled: boolean) => Promise<McpServerConfig[]>;
    testMcpServer: (id: string) => Promise<McpTestResult>;
    listPlugins: () => Promise<PluginManifest[]>;
    togglePlugin: (id: string, enabled: boolean) => Promise<PluginManifest[]>;
    updatePluginSetting: (id: string, key: string, value: string) => Promise<PluginManifest[]>;
    importPluginFolder: () => Promise<{ ok: boolean; plugins?: PluginManifest[]; error?: string }>;
    importSmartPluginFolder: () => Promise<{
      ok: boolean;
      kind?: "plugin" | "skill-pack";
      plugins?: PluginManifest[];
      error?: string;
    }>;
    createCliPlugin: (
      input: CliPluginCreateInput
    ) => Promise<{ ok: boolean; plugins?: PluginManifest[]; error?: string }>;
    deletePlugin: (id: string) => Promise<{ ok: boolean; plugins?: PluginManifest[]; error?: string }>;
    probeCli: (command: string, versionArgs?: string[], autoPluginId?: string) => Promise<CliProbeResult>;
    revealExtensionPath: (targetPath: string) => Promise<{ ok: boolean }>;
    listSkills: (projectPath?: string) => Promise<SkillInfo[]>;
    importSkillFolder: () => Promise<{ ok: boolean; skills?: SkillInfo[]; error?: string }>;
    listMarketplace: (opts?: { forceRefresh?: boolean; query?: string }) => Promise<MarketplaceCatalogResponse>;
    loadMoreMarketplace: (input: {
      sourceId: string;
      cursor: string;
      query?: string;
    }) => Promise<{
      ok: boolean;
      items: MarketplacePluginItem[];
      nextCursor: string | null;
      hasMore: boolean;
      error?: string;
    }>;
    listMarketplaceSources: () => Promise<MarketplaceSourceConfig[]>;
    addMarketplaceSource: (input: { name?: string; url: string }) => Promise<{
      ok: boolean;
      sources?: MarketplaceSourceConfig[];
      error?: string;
    }>;
    toggleMarketplaceSource: (id: string, enabled: boolean) => Promise<MarketplaceSourceConfig[]>;
    removeMarketplaceSource: (id: string) => Promise<MarketplaceSourceConfig[]>;
    installMarketplaceItem: (item: Pick<MarketplacePluginItem, "id" | "sourceId">) => Promise<{
      ok: boolean;
      installedPluginId?: string;
      installedMcpId?: string;
      authProbe?: PluginAuthProbeResult;
      error?: string;
    }>;
    installAntigravityPlugin: (target: string) => Promise<{ ok: boolean; error?: string }>;
    uninstallExternalPlugin: (input: {
      sourceKind: MarketplaceSourceKind;
      pluginId: string;
      installedMcpId?: string;
      installedPluginId?: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    toggleExternalPlugin: (input: {
      sourceKind: "codex" | "antigravity";
      pluginId: string;
      enabled: boolean;
    }) => Promise<{ ok: boolean; error?: string }>;
    probePluginAuth: (input: {
      pluginKey: string;
      targetKind: "mcp_oauth" | "codex_plugin" | "agy_plugin" | "cli";
      mcpServerId?: string;
      mcpUrl?: string;
      cliCommand?: string;
      cliVersionArgs?: string[];
      cliProfile?: string;
    }) => Promise<PluginAuthProbeResult>;
    openPluginAuthWindow: (input: PluginAuthWindowOpenInput) => Promise<{
      ok: boolean;
      result?: PluginAuthProbeResult;
      error?: string;
    }>;
    clearMcpAuthToken: (mcpServerId: string) => Promise<{ ok: boolean }>;
    listMailAccounts: () => Promise<import("./OfficeConnectorTypes.js").MailAccountConfig[]>;
    upsertMailAccount: (
      input: import("./OfficeConnectorTypes.js").MailAccountUpsertInput
    ) => Promise<import("./OfficeConnectorTypes.js").MailAccountConfig>;
    deleteMailAccount: (id: string) => Promise<{ ok: boolean }>;
    testMailAccount: (
      input: import("./OfficeConnectorTypes.js").MailAccountUpsertInput
    ) => Promise<import("./OfficeConnectorTypes.js").MailConnectionTestResult>;
    listCalendarFeeds: () => Promise<import("./OfficeConnectorTypes.js").CalendarFeedConfig[]>;
    upsertCalendarFeed: (
      input: import("./OfficeConnectorTypes.js").CalendarFeedUpsertInput
    ) => Promise<import("./OfficeConnectorTypes.js").CalendarFeedConfig>;
    deleteCalendarFeed: (id: string) => Promise<{ ok: boolean }>;
  };
  settings: {
    getPermissionPolicy: () => Promise<PermissionPolicy>;
    setPermissionPolicy: (policy: Partial<PermissionPolicy>) => Promise<PermissionPolicy>;
    clearSessionApprovals: () => Promise<{ ok: boolean; clearedSessions: number }>;
    getPreferences: () => Promise<AppPreferences>;
    setPreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences>;
    pickCliExecutable: () => Promise<string | null>;
    pickDirectory: (title?: string) => Promise<string | null>;
    setThemeSource: (theme: ThemePreference) => Promise<{ ok: boolean; resolvedTheme: "light" | "dark" }>;
    openDataDir: () => Promise<{ ok: boolean; path: string }>;
    exportBackup: () => Promise<{ ok: boolean; savedPath?: string; fileCount?: number; omittedCount?: number; canceled?: boolean; error?: string }>;
    restoreBackup: () => Promise<{ ok: boolean; restoredFiles?: number; canceled?: boolean; error?: string }>;
    exportDiagnostics: () => Promise<{ ok: boolean; savedPath?: string; canceled?: boolean; error?: string }>;
    testProxy: (proxyUrl: string) => Promise<{ ok: boolean; latencyMs: number; error?: string }>;
    getRuntimeEnvCheck: () => Promise<import("./CoreTypes.js").RuntimeEnvProbeResult>;
    getStorageBreakdown: () => Promise<import("./CoreTypes.js").StorageBreakdownResult>;
    cleanupStorage: () => Promise<{ ok: boolean; freedBytes: number; prunedRuns: number; error?: string }>;
    runAutoBackupNow: () => Promise<{ ok: boolean; savedPath?: string; fileCount?: number; totalCopies?: number; error?: string }>;
    getBudgetStatus: () => Promise<import("./CoreTypes.js").BudgetStatusSnapshot>;
  };
  usage: {
    getStats: (range: UsageRange, projectId?: string | null) => Promise<UsageStatsSummary>;
    probeOfficialClis: () => Promise<OfficialCliUsageProbe[]>;
  };
  search: {
    global: (projectId: string | null, query: string) => Promise<GlobalSearchItem[]>;
  };
  loom: {
    listProfiles: () => Promise<LoomRegistryState>;
    createProfile: (input: { name: string; description?: string; dir?: string }) => Promise<{
      profile: LoomProfile;
      registry: LoomRegistryState;
      overview: LoomOverview;
    }>;
    renameProfile: (loomId: string, name: string, description?: string) => Promise<LoomRegistryState>;
    selectActiveProfile: (loomId: string) => Promise<{ registry: LoomRegistryState; overview: LoomOverview }>;
    removeProfile: (loomId: string) => Promise<LoomRegistryState>;
    getOverview: (loomId?: string) => Promise<LoomOverview>;
    init: (loomId?: string) => Promise<LoomOverview>;
    pickDir: (loomId?: string) => Promise<{ ok: boolean; dir?: string; registry?: LoomRegistryState; overview?: LoomOverview }>;
    pickNewLoomDir: () => Promise<string | null>;
    openInFinder: (loomId?: string) => Promise<{ ok: boolean }>;
    readFile: (relativePath: string, loomId?: string) => Promise<{ path: string; content: string; revision: string }>;
    saveFile: (relativePath: string, content: string, loomId: string | undefined, expectedRevision: string) => Promise<LoomOverview & { revision: string }>;
    updateNoteMetadata: (input: LoomNoteMetadataUpdate, loomId?: string) => Promise<{
      overview: LoomOverview;
      file: { path: string; content: string; revision: string };
    }>;
    upsertNote: (
      input: LoomNoteWriteInput,
      loomId?: string
    ) => Promise<{ note: LoomNoteMeta; overview: LoomOverview }>;
    deleteNote: (slug: string, loomId?: string) => Promise<LoomOverview>;
    search: (query: string, loomId?: string) => Promise<LoomSearchHit[]>;
    rebuildIndex: (loomId?: string) => Promise<LoomOverview>;
    scanTodos: (loomId?: string) => Promise<LoomTodoItem[]>;
  };
  loom2: {
    getWorkspaceState: (projectId?: string) => Promise<{
      projectId: string;
      spaceDir: string;
      selfAnchor: import("./LoomTypes.js").LoomSelfAnchor | null;
      docs: import("./LoomTypes.js").LoomDocSummaryCard[];
      rules: import("./LoomTypes.js").LoomUserRule[];
      feedbackLedger: import("./LoomTypes.js").LoomFeedbackEntry[];
      externalSources: import("./LoomTypes.js").LoomExternalSourceConfig[];
      workspaces: Array<{ id: string; name: string; path: string }>;
      availablePlugins: Array<{
        pluginId: string;
        displayName: string;
        bundled?: boolean;
        builtinConnector?: "mail" | "calendar" | null;
        sourceType: import("./LoomTypes.js").LoomExternalSourceType;
        hasDispatchActions: boolean;
      }>;
      availableMcpServers: Array<{ id: string; name: string }>;
      clusters: import("./LoomTypes.js").LoomClusterRecord[];
      docLinks?: import("./LoomTypes.js").LoomDocLinkRecord[];
      activities?: import("./LoomTypes.js").LoomActivityEntry[];
      docCount: number;
      maxDocs: number;
      totalChars?: number;
      maxTotalChars?: number;
      pendingActionCount: number;
      welcomeGreeting?: import("./LoomTypes.js").LoomWelcomeGreetingCache | null;
    }>;
    projectStarMap: (
      projectId: string,
      mode: "panorama" | "focus",
      focusedCoreId?: string | null,
      includeComets?: boolean
    ) => Promise<import("./LoomTypes.js").LoomStarMapProjection>;
    setSelfAnchor: (
      projectId: string,
      input: import("./LoomTypes.js").LoomSelfAnchorPatch
    ) => Promise<import("./LoomTypes.js").LoomSelfAnchor>;
    readDoc: (
      projectId: string,
      docIdOrSlug: string,
      layer?: "semantic" | "body" | "full"
    ) => Promise<import("./LoomTypes.js").LoomDocFullRecord | null>;
    humanEditDoc: (
      projectId: string,
      docId: string,
      body: string,
      title?: string
    ) => Promise<{
      doc: import("./LoomTypes.js").LoomDocFullRecord;
      modifiedAnchors: string[];
      deletedAnchors: string[];
      invalidatedActionIds: string[];
    }>;
    updateDocMeta: (
      projectId: string,
      docId: string,
      patch: import("./LoomTypes.js").LoomDocMetaPatch
    ) => Promise<import("./LoomTypes.js").LoomDocFullRecord | null>;
    listDocLinks: (
      projectId: string,
      docIds?: string[]
    ) => Promise<import("./LoomTypes.js").LoomDocLinkRecord[]>;
    removeDocLink: (projectId: string, linkId: string) => Promise<{ removed: boolean }>;
    rewriteDoc: (input: {
      docId: string;
      mode: "selection" | "full";
      currentContent: string;
      selectedText?: string;
      selectionStart?: number;
      instruction?: string;
      previousReplacement?: string;
    }) => Promise<{
      ok: boolean;
      originalText?: string;
      replacement?: string;
      rationale?: string;
      matchedScope?: "exact" | "block" | "full";
      error?: string;
    }>;
    deleteDoc: (
      projectId: string,
      docId: string
    ) => Promise<{ deleted: boolean; detachedInferenceIds: string[]; cancelledActionIds: string[] }>;
    setHumanRule: (
      projectId: string,
      input: {
        ruleId?: string;
        strength: import("./LoomTypes.js").LoomRuleStrength;
        audience: string;
        channel: string;
        docKind: string;
        statement: string;
        enabled?: boolean;
      }
    ) => Promise<import("./LoomTypes.js").LoomUserRule>;
    toggleRule: (projectId: string, ruleId: string, enabled: boolean) => Promise<import("./LoomTypes.js").LoomUserRule | null>;
    suppressRule: (projectId: string, ruleId: string) => Promise<import("./LoomTypes.js").LoomUserRule | null>;
    upsertExternalSource: (
      projectId: string,
      input: Omit<import("./LoomTypes.js").LoomExternalSourceConfig, "projectId" | "updatedAt">
    ) => Promise<import("./LoomTypes.js").LoomExternalSourceConfig>;
    listActions: (
      projectId: string,
      statusFilter?: import("./LoomTypes.js").LoomActionStatus[]
    ) => Promise<import("./LoomTypes.js").LoomActionItem[]>;
    decideAction: (
      projectId: string,
      params: { actionId: string; chosenOptionId?: string | null; chosenSummary: string; targetMatterDocId?: string | null; rationale?: string }
    ) => Promise<{ action: import("./LoomTypes.js").LoomActionItem; resolvedInferenceIds: string[]; unlockedActionIds: string[]; updatedDocId: string | null }>;
    saveDraftEdit: (
      projectId: string,
      actionId: string,
      draftText: string,
      mailAccountId?: string
    ) => Promise<import("./LoomTypes.js").LoomActionItem>;
    savePlanEdit: (
      projectId: string,
      actionId: string,
      executionPlan: import("./LoomTypes.js").LoomExecutionPlanSpec
    ) => Promise<import("./LoomTypes.js").LoomActionItem>;
    escalateDraftToPlan: (
      projectId: string,
      params: {
        actionId: string;
        category?: import("./LoomTypes.js").LoomExecutionPlanCategory;
        reason?: string;
      }
    ) => Promise<import("./LoomTypes.js").LoomActionItem>;
    approveAndStartPlan: (
      projectId: string,
      params: {
        actionId: string;
        providerId?: ProviderId;
        modelId?: string | null;
        thoughtLevel?: string | null;
      }
    ) => Promise<{
      action: import("./LoomTypes.js").LoomActionItem;
      session: SessionRecord;
      promptText: string;
    }>;
    acceptPlanArtifacts: (
      projectId: string,
      params: {
        actionId: string;
        note?: string;
        createFollowUpDraft?: {
          title?: string;
          draftText?: string;
          channelLabel?: string;
          targetLabel?: string;
        };
      }
    ) => Promise<{
      action: import("./LoomTypes.js").LoomActionItem;
      clearedBlockingEdgeIds: string[];
      followUpDraftAction: import("./LoomTypes.js").LoomActionItem | null;
    }>;
    stageDraftToWorkspaceRevision: (
      projectId: string,
      actionId: string
    ) => Promise<{ ok: boolean; draftId?: string; filePath?: string; error?: string }>;
    authorizeAndDispatch: (
      projectId: string,
      actionId: string,
      providedApprovalHash: string
    ) => Promise<{
      attempt: import("./LoomTypes.js").LoomDispatchAuditRecord;
      action: import("./LoomTypes.js").LoomActionItem;
      diffFeedback: { changed: boolean; factOnly: boolean; summary: string } | null;
    }>;
    reconcileDispatch: (
      projectId: string,
      params: { attemptId: string; resolvedStatus: "dispatched" | "failed"; receiptId?: string | null; note?: string }
    ) => Promise<{ attempt: import("./LoomTypes.js").LoomDispatchAuditRecord; action: import("./LoomTypes.js").LoomActionItem }>;
    getActiveUnknownAttempt: (
      projectId: string,
      actionId: string
    ) => Promise<import("./LoomTypes.js").LoomDispatchAuditRecord | null>;
    completeActionManually: (
      projectId: string,
      actionId: string,
      note?: string
    ) => Promise<{ action: import("./LoomTypes.js").LoomActionItem; clearedBlockingEdgeIds: string[] }>;
    dismissAction: (
      projectId: string,
      params: {
        actionId: string;
        suppressCategory?: { audience: string; channel: string; docKind: string; statement: string };
      }
    ) => Promise<{ action: import("./LoomTypes.js").LoomActionItem; createdRule: import("./LoomTypes.js").LoomUserRule | null }>;
    rejectActionAsWrong: (
      projectId: string,
      params: { actionId: string; reason: string; wrongInferenceIds?: string[] }
    ) => Promise<{
      action: import("./LoomTypes.js").LoomActionItem;
      rejectedInferenceIds: string[];
      affectedSiblingActionIds: string[];
      rootDocAnchorRefs: Array<{ docId: string; anchorId: string }>;
    }>;
    rejectInference: (
      projectId: string,
      params: { inferenceId: string; reason: string }
    ) => Promise<{
      inference: import("./LoomTypes.js").LoomInferenceNode;
      affectedActionIds: string[];
      rootDocAnchorRefs: Array<{ docId: string; anchorId: string }>;
    }>;
    deleteAction: (projectId: string, actionId: string) => Promise<{ deleted: boolean }>;
    createManualTodo: (input: {
      title: string;
      domainScope: import("./LoomTypes.js").LoomDomainScope;
      notes?: string;
      dueAt?: string | null;
    }) => Promise<import("./LoomTypes.js").LoomActionItem>;
    updateManualTodo: (input: {
      actionId: string;
      title: string;
      domainScope: import("./LoomTypes.js").LoomDomainScope;
      notes?: string;
      dueAt?: string | null;
    }) => Promise<import("./LoomTypes.js").LoomActionItem>;
    updateActionDomain: (
      actionId: string,
      domainScope: import("./LoomTypes.js").LoomDomainScope
    ) => Promise<import("./LoomTypes.js").LoomActionItem>;
    snoozeAction: (
      actionId: string,
      snoozedUntil: string | null
    ) => Promise<import("./LoomTypes.js").LoomActionItem>;
    reopenAction: (actionId: string) => Promise<import("./LoomTypes.js").LoomActionItem>;
    exportActionDeliverable: (
      projectId: string,
      input: import("./OfficeConnectorTypes.js").LoomActionDeliverableExportInput
    ) => Promise<import("./OfficeConnectorTypes.js").LoomActionDeliverableExportResult>;
    runFastCycleNow: (projectId: string) => Promise<unknown>;
    runSlowGardenerNow: (projectId: string) => Promise<unknown>;
    refreshWelcomeGreeting: (
      projectId?: string | null
    ) => Promise<import("./LoomTypes.js").LoomWelcomeGreetingCache | null>;
    migrateLegacy: (projectId: string, legacyDir: string) => Promise<{
      migratedCount: number; skippedCount: number; migratedSelfAnchor: boolean; warnings: string[];
    }>;
    onUpdated: (listener: (payload: { projectId: string; reason: string }) => void) => () => void;
    onProgress: (listener: (progress: import("./LoomTypes.js").LoomCycleProgress) => void) => () => void;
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
    ) => () => void;
  };
  quickInbox: {
    openWindow: (projectId?: string | null) => Promise<{ ok: boolean }>;
    hideWindow: () => Promise<{ ok: boolean }>;
    resizeWindow: (height: number) => Promise<{ ok: boolean }>;
    getContext: (projectId?: string | null) => Promise<import("./QuickInboxTypes.js").QuickInboxWindowContext>;
    setActiveProject: (projectId: string | null) => Promise<{ ok: boolean }>;
    pickFiles: () => Promise<string[]>;
    getDroppedFilePaths: (files: File[]) => string[];
    submit: (
      input: import("./QuickInboxTypes.js").QuickInboxSubmitInput
    ) => Promise<import("./QuickInboxTypes.js").QuickInboxSubmitResult>;
    listDays: (projectId?: string) => Promise<import("./QuickInboxTypes.js").QuickInboxDaySummary[]>;
    readDay: (projectId: string, date: string) => Promise<import("./QuickInboxTypes.js").QuickInboxDayDetail | null>;
    revealLocalPath: (projectId: string, targetPath: string, date?: string) => Promise<{ ok: boolean }>;
    promoteDayToProject: (
      projectId: string,
      date: string
    ) => Promise<{ ok: boolean; path?: string; relativePath?: string; error?: string }>;
    onContext: (listener: (ctx: import("./QuickInboxTypes.js").QuickInboxWindowContext) => void) => () => void;
  };
  speech: {
    getStatus: () => Promise<import("./SpeechTypes.js").SpeechRuntimeStatus>;
    install: (
      source?: import("./SpeechTypes.js").SpeechDownloadSource
    ) => Promise<{ ok: boolean; status?: import("./SpeechTypes.js").SpeechRuntimeStatus; error?: string; canceled?: boolean }>;
    cancelInstall: () => Promise<{ ok: boolean }>;
    uninstall: () => Promise<{ ok: boolean; freedBytes?: number; status?: import("./SpeechTypes.js").SpeechRuntimeStatus; error?: string }>;
    checkMicPermission: (request?: boolean) => Promise<{
      status: import("./SpeechTypes.js").SpeechMicrophonePermission;
      granted: boolean;
    }>;
    startSession: (
      input?: import("./SpeechTypes.js").SpeechStartSessionInput
    ) => Promise<import("./SpeechTypes.js").SpeechStartSessionResult>;
    pushAudioChunk: (sessionId: string, pcm16Base64: string) => Promise<{ ok: boolean }>;
    stopSession: (sessionId: string) => Promise<import("./SpeechTypes.js").SpeechStopSessionResult>;
    cancelSession: (sessionId: string) => Promise<{ ok: boolean }>;
    openSettings: () => Promise<{ ok: boolean }>;
    onInstallProgress: (listener: (progress: import("./SpeechTypes.js").SpeechInstallProgress) => void) => () => void;
    onSessionEvent: (listener: (event: import("./SpeechTypes.js").SpeechSessionEvent) => void) => () => void;
  };
}
