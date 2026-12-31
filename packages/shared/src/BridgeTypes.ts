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
  ElicitationRequestPayload,
  GlobalSearchItem,
  LocalAttachmentIntakeResult,
  MessageRecord,
  PermissionPolicy,
  PermissionRequestPayload,
  ProjectRecord,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ProviderMentionContext,
  SessionRecord,
  SpreadsheetSearchLocation,
  ThemePreference,
} from "./CoreTypes.js";
import type { MatterTurnTarget } from "./MatterAttachment.js";
import type { OfficeWorkbenchEditInput, OfficeWorkbenchEditResult } from "./OfficeEditTypes.js";
import type { PdfInspectResult, PdfWorkbenchEditInput, PdfWorkbenchEditResult } from "./PdfTypes.js";
import type {
  CliPluginCreateInput,
  CliProbeResult,
  ManagedPersonalSkill,
  MarketplaceCatalogResponse,
  MarketplacePluginItem,
  MarketplaceSourceConfig,
  MarketplaceSourceKind,
  McpServerConfig,
  McpTestResult,
  PersonalSkillReviewDecision,
  PluginAuthProbeResult,
  PluginAuthWindowOpenInput,
  PluginManifest,
  ReadPersonalSkillResult,
  SavePersonalSkillInput,
  SkillInfo,
} from "./PluginMarketplaceTypes.js";
import type { OfficialCliUsageProbe, UsageRange, UsageStatsSummary } from "./UsageTypes.js";
import type { TerminalAttachResult, WorkbenchWindowApi, WorkbenchWindowId } from "./WorkbenchWindowTypes.js";
import type {
  ActiveCanvasState,
  CanvasDraftRecord,
  DraftResolution,
  DraftResolutionInput,
  ExportMarkdownTableXlsxInput,
  ExportMarkdownTableXlsxResult,
  ExtractZipResult,
  FileEntry,
  GitDiffResult,
  GitStatusResult,
  MergeFilesToPdfInput,
  MergeFilesToPdfResult,
  OfficePreviewData,
  PackCleanZipInput,
  PackCleanZipResult,
  ProjectContentSearchOptions,
  ProjectContentSearchResult,
  ScheduledRunRetry,
  ScheduledTaskInput,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  SpreadsheetPreviewData,
  StreamEvent,
  TerminalEvent,
  ZipArchivePreviewData,
} from "./WorkspaceTypes.js";

export type { ExportMarkdownTableXlsxInput, ExportMarkdownTableXlsxResult };

export interface VeloomApi {
  surface: {
    exportCalendarIcs?: VeloomApi["extensions"]["exportCalendarIcs"];
    app: (html: string, options?: import("./HtmlPreviewCsp.js").SurfaceAppOptions) => Promise<string>;
    promote: (input: import("./surface/SurfaceStorage.js").SurfacePromotion) => Promise<boolean>;
    sendMail: (
      input: import("./surface/SurfaceStorage.js").SurfaceSendMail
    ) => Promise<import("./surface/SurfaceStorage.js").SurfaceActionResult>;
    createCalendarEvent: (
      input: import("./surface/SurfaceStorage.js").SurfaceCreateCalendarEvent
    ) => Promise<import("./surface/SurfaceStorage.js").SurfaceActionResult>;
    state: (
      request: import("./surface/SurfaceStorage.js").SurfaceRequest
    ) => Promise<import("./surface/SurfaceStorage.js").SurfaceRecord>;
  };
  providers: {
    list: () => Promise<ProviderInfo[]>;
    getConfig: (
      providerId: ProviderId,
      sessionId?: string | null,
      projectId?: string | null
    ) => Promise<ProviderConfigState>;
    listMentionContext: (
      providerId: ProviderId,
      projectRoot?: string | null
    ) => Promise<ProviderMentionContext>;
    testCli: (providerId: AcpProviderId, customPath?: string | null) => Promise<CliTestResult>;
    getCliCatalog: (forceRefresh?: boolean) => Promise<CliCatalogResponse>;
    installCli: (req: CliInstallRequest) => Promise<{ ok: boolean; provider?: ProviderInfo; error?: string }>;
    cancelCliInstall: (providerId: string) => Promise<{ ok: boolean }>;
    installCliAdapter: (
      providerId: string
    ) => Promise<{ ok: boolean; provider?: ProviderInfo; error?: string }>;
    startCliAuth: (providerId: string) => Promise<CliAuthStartResult>;
    sendCliAuthInput: (sessionId: string, input: string, raw?: boolean) => Promise<{ ok: boolean }>;
    resizeCliAuth: (sessionId: string, cols: number, rows: number) => Promise<{ ok: boolean }>;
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
    ) => Promise<{ ok: boolean; models: string[]; error?: string; normalizedBaseUrl?: string }>;
    getSecurityStatus: () => Promise<{ keychainEncrypted: boolean }>;
  };
  projects: {
    list: () => Promise<ProjectRecord[]>;
    pickAndOpen: () => Promise<ProjectRecord | null>;
    createShowcase?: () => Promise<ProjectRecord | null>;
    ensureDefault: () => Promise<ProjectRecord | null>;
    remove: (projectId: string) => Promise<{ ok: boolean }>;
    rebindPath?: (
      projectId: string,
      options?: { folderPath?: string; migrateLegacyFiles?: boolean }
    ) => Promise<{
      ok: boolean;
      project?: ProjectRecord;
      copiedFiles?: number;
      skippedConflicts?: number;
      canceled?: boolean;
      error?: string;
    }>;
  };
  files: {
    list: (dirPath: string, projectRoot: string, includeHidden?: boolean) => Promise<FileEntry[]>;
    inspectProjectFile: (filePath: string, projectRoot: string) => Promise<string>;
    listProjectFiles: (projectRoot: string, includeHidden?: boolean) => Promise<FileEntry[]>;
    readText: (
      filePath: string,
      projectRoot: string
    ) => Promise<import("./ProjectFiles.js").TextFileSnapshot>;
    readImageDataUrl: (
      filePath: string,
      projectRoot?: string | null
    ) => Promise<{ dataUrl: string; size: number; mimeType: string }>;
    fetchRemoteImageDataUrl: (
      url: string
    ) => Promise<{ dataUrl: string; size: number; mimeType: string } | null>;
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
    writeText: (
      filePath: string,
      projectRoot: string,
      content: string,
      expectedRevision: string
    ) => Promise<{ ok: true; revision: string }>;
    createText: (filePath: string, projectRoot: string, content: string) => Promise<{ ok: true }>;
    createDir: (dirPath: string, projectRoot: string) => Promise<{ ok: boolean }>;
    renameItem: (
      oldPath: string,
      newName: string,
      projectRoot: string
    ) => Promise<{ ok: boolean; newPath: string }>;
    moveItems: (
      sourcePaths: string[],
      targetDir: string,
      projectRoot: string
    ) => Promise<{ moved: Array<{ from: string; to: string }>; error?: string }>;
    duplicateItem: (sourcePath: string, projectRoot: string) => Promise<{ ok: boolean; newPath: string }>;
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
    exportHtmlToPng: (params: {
      defaultFileName: string;
      html: string;
      width?: number;
    }) => Promise<{ ok: boolean; savedPath?: string; canceled?: boolean; error?: string }>;
    serveHtmlPreview: (filePath: string, projectRoot: string) => Promise<{ url: string }>;
    readSpreadsheet: (
      filePath: string,
      projectRoot: string,
      target?: SpreadsheetSearchLocation
    ) => Promise<SpreadsheetPreviewData>;
    readOfficePreview: (filePath: string, projectRoot: string) => Promise<OfficePreviewData>;
    inspectZipEntries: (filePath: string, projectRoot: string) => Promise<ZipArchivePreviewData>;
    extractZipToSubfolder: (filePath: string, projectRoot: string) => Promise<ExtractZipResult>;
    mergeFilesToPdf: (input: MergeFilesToPdfInput) => Promise<MergeFilesToPdfResult>;
    packCleanZip: (input: PackCleanZipInput) => Promise<PackCleanZipResult>;
    inspectPdf: (filePath: string, projectRoot: string) => Promise<PdfInspectResult>;
    editPdf: (input: PdfWorkbenchEditInput) => Promise<PdfWorkbenchEditResult>;
    editOffice: (input: OfficeWorkbenchEditInput) => Promise<OfficeWorkbenchEditResult>;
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
    exportMarkdownTableXlsx: (input: ExportMarkdownTableXlsxInput) => Promise<ExportMarkdownTableXlsxResult>;
    watchFile: (filePath: string, projectRoot: string) => Promise<{ ok: boolean }>;
    unwatchFile: (filePath?: string | null, projectRoot?: string | null) => Promise<{ ok: boolean }>;
    setActiveCanvas: (projectRoot: string, canvas: ActiveCanvasState | null) => Promise<{ ok: boolean }>;
    listDrafts: (projectRoot: string) => Promise<CanvasDraftRecord[]>;
    applyDraft: (draftId: string, projectRoot: string) => Promise<DraftResolution>;
    resolveDraft: (params: DraftResolutionInput) => Promise<DraftResolution>;
    rejectDraft: (draftId: string, projectRoot: string) => Promise<DraftResolution>;
    pickExternalPaths: () => Promise<string[]>;
    pickLocalAttachments: (projectRoot?: string | null) => Promise<LocalAttachmentIntakeResult>;
    inspectLocalPaths: (
      rawPaths: string[],
      projectRoot?: string | null,
      purpose?: "replicate" | "replay"
    ) => Promise<LocalAttachmentIntakeResult>;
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
    commit: (
      projectRoot: string,
      message: string,
      stageAll?: boolean
    ) => Promise<{ ok: boolean; commitHash?: string; summary?: string; error?: string }>;
    applyHunk: (
      projectRoot: string,
      hunkPatch: string,
      mode: "stage" | "unstage" | "discard"
    ) => Promise<{ ok: boolean; error?: string }>;
  };
  terminal: {
    create: (
      projectRoot: string,
      cols?: number,
      rows?: number
    ) => Promise<{ id: string; shell: string; cwd: string }>;
    attach?: (id: string, ownerWindowId?: WorkbenchWindowId) => Promise<TerminalAttachResult>;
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
    runNow: (
      taskId: string,
      retry?: ScheduledRunRetry
    ) => Promise<{ ok: boolean; runId?: string; error?: string }>;
    cancelRun: (taskId: string) => Promise<{ ok: boolean }>;
    previewCron: (
      expression: string
    ) => Promise<{ valid: boolean; error?: string; nextRunAt: string | null }>;
    listRuns: (taskId: string) => Promise<ScheduledTaskRunRecord[]>;
    listProjectRuns: (projectId: string) => Promise<Array<ScheduledTaskRunRecord & { taskName: string }>>;
  };
  sessions: {
    list: (projectId: string, query?: string) => Promise<SessionRecord[]>;
    create: (
      projectId: string,
      providerId: ProviderId,
      title?: string,
      mode?: "fresh"
    ) => Promise<SessionRecord>;
    delete: (sessionId: string) => Promise<{ ok: boolean }>;
    rename: (sessionId: string, title: string) => Promise<SessionRecord>;
    setPinned: (sessionId: string, pinned: boolean) => Promise<SessionRecord>;
    setArchived: (sessionId: string, archived: boolean) => Promise<SessionRecord>;
    moveToGroup: (sessionId: string, groupId: string | null) => Promise<SessionRecord>;
    reorder: (
      projectId: string,
      sourceSessionId: string,
      targetSessionId: string
    ) => Promise<SessionRecord[]>;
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
    getMessagesSince?: (
      sessionId: string,
      token: string | null
    ) => Promise<{ token: string; rows: MessageRecord[]; append: boolean }>;
    getMessages: (sessionId: string) => Promise<MessageRecord[]>;
    compact: (
      sessionId: string
    ) => Promise<{ ok: boolean; compactedCount: number; summary?: string; error?: string }>;
    exportMarkdown: (params: {
      sessionId: string;
      messageId?: string;
      saveToSpace?: boolean;
    }) => Promise<{ ok: boolean; savedPath?: string; canceled?: boolean; error?: string }>;
    exportDocx: (params: { sessionId: string; messageId?: string; saveToSpace?: boolean }) => Promise<{
      ok: boolean;
      savedPath?: string;
      relativePath?: string;
      canceled?: boolean;
      error?: string;
    }>;
    forkFromMessage: (sessionId: string, messageId: string) => Promise<SessionRecord>;
    listBranches: (sessionId: string) => Promise<import("./ModelRetryTypes.js").SessionBranchLink[]>;
  };
  chat: {
    send: (
      sessionId: string,
      text: string,
      attachments?: PromptAttachment[],
      expected?: MatterTurnTarget,
      webSearch?: import("./WebSearchTypes.js").WebSearchTurnRequest,
      access?: import("./TaskAccess.js").TaskAccess,
      turnFlags?: import("./CoreTypes.js").ChatTurnFlags
    ) => Promise<{ ok: boolean; error?: string }>;
    retryFromMessage: (
      sessionId: string,
      messageId: string,
      editedText?: string,
      expected?: MatterTurnTarget,
      access?: import("./TaskAccess.js").RetryAccess
    ) => Promise<{ ok: boolean; error?: string }>;
    previewModelRetry: (
      request: import("./ModelRetryTypes.js").ModelRetryPreviewRequest
    ) => Promise<import("./ModelRetryTypes.js").ModelRetryPreviewResult>;
    retryWithModel: (
      request: import("./ModelRetryTypes.js").ModelRetryExecuteRequest
    ) => Promise<import("./ModelRetryTypes.js").ModelRetryExecuteResult>;
    rewindFiles?: (request: { sessionId: string; messageId: string }) => Promise<{
      ok: boolean;
      error?: string;
      restored: string[];
      trashed: string[];
      skipped: Array<{ filePath: string; reason: string }>;
    }>;
    createContinuationSession?: (request: {
      sessionId: string;
      title?: string;
      target?: import("./ModelRetryTypes.js").ModelRetryTarget;
    }) => Promise<{ ok: boolean; error?: string; session?: SessionRecord; handoffSummary?: string }>;
    cancel: (sessionId: string) => Promise<{ ok: boolean }>;
    respondPermission: (requestId: string, optionId: string | null) => Promise<{ ok: boolean }>;
    respondElicitation: (
      requestId: string,
      decision: ElicitationDecisionPayload,
      sessionId?: string
    ) => Promise<{ ok: boolean }>;
    revokeTempAttachmentPaths: (paths: string[]) => Promise<{ ok: boolean; revokedCount: number }>;
    onEvent: (listener: (event: StreamEvent) => void) => () => void;
  };
  agent: import("./AgentBridgeTypes.js").VeloomAgentBridge;
  webSearch: {
    getConfig: () => Promise<import("./WebSearchTypes.js").WebSearchPublicConfig>;
    setConfig: (
      patch: import("./WebSearchTypes.js").WebSearchConfigPatch
    ) => Promise<import("./WebSearchTypes.js").WebSearchPublicConfig>;
    testProvider: (input: {
      providerId: import("./WebSearchTypes.js").WebSearchProviderId;
      apiKey?: string;
      baseUrl?: string;
      searchEngineId?: string;
    }) => Promise<import("./WebSearchTypes.js").WebSearchTestResult>;
    getStatus: (input: {
      sessionId: string;
      projectId: string;
      providerId: ProviderId;
      modelId?: string | null;
      localOnlyMaterial?: boolean;
    }) => Promise<import("./WebSearchTypes.js").WebSearchStatusSnapshot>;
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
    listPersonalSkills?: () => Promise<ManagedPersonalSkill[]>;
    readPersonalSkill?: (
      id: string
    ) => Promise<{ ok: boolean; data?: ReadPersonalSkillResult; error?: string }>;
    savePersonalSkill?: (
      input: SavePersonalSkillInput
    ) => Promise<{ ok: boolean; skill?: ManagedPersonalSkill; error?: string }>;
    resolvePersonalSkillReview?: (
      requestId: string,
      decision: PersonalSkillReviewDecision
    ) => Promise<{ ok: boolean; skill?: ManagedPersonalSkill; error?: string }>;
    togglePersonalSkill?: (
      id: string,
      enabled: boolean
    ) => Promise<{ ok: boolean; skills?: ManagedPersonalSkill[]; error?: string }>;
    approveRestoredPersonalSkill?: (
      id: string
    ) => Promise<{ ok: boolean; skills?: ManagedPersonalSkill[]; error?: string }>;
    removePersonalSkill?: (
      id: string
    ) => Promise<{ ok: boolean; skills?: ManagedPersonalSkill[]; error?: string }>;
    listMarketplace: (opts?: {
      forceRefresh?: boolean;
      query?: string;
    }) => Promise<MarketplaceCatalogResponse>;
    loadMoreMarketplace: (input: { sourceId: string; cursor: string; query?: string }) => Promise<{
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
      authOptional?: boolean;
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
    importLocalCliTokenToMcp: (mcpServerId: string) => Promise<{
      ok: boolean;
      accountLabel?: string;
      authProbe?: PluginAuthProbeResult;
      error?: string;
    }>;
    listMailAccounts: () => Promise<import("./OfficeConnectorTypes.js").MailAccountConfig[]>;
    upsertMailAccount: (
      input: import("./OfficeConnectorTypes.js").MailAccountUpsertInput
    ) => Promise<import("./OfficeConnectorTypes.js").MailAccountConfig>;
    deleteMailAccount: (id: string) => Promise<{ ok: boolean }>;
    testMailAccount: (
      input: import("./OfficeConnectorTypes.js").MailAccountUpsertInput
    ) => Promise<import("./OfficeConnectorTypes.js").MailConnectionTestResult>;
    startMailOAuthLogin: (
      input: import("./OfficeConnectorTypes.js").MailOAuthLoginInput
    ) => Promise<import("./OfficeConnectorTypes.js").MailOAuthLoginResult>;
    revokeMailOAuth: (id: string) => Promise<{ ok: boolean }>;
    probePluginSettingOptions: (
      input: import("./PluginMarketplaceTypes.js").PluginSettingOptionProbeRequest
    ) => Promise<import("./PluginMarketplaceTypes.js").PluginSettingOptionProbeResult>;
    listCalendarFeeds: () => Promise<import("./OfficeConnectorTypes.js").CalendarFeedConfig[]>;
    upsertCalendarFeed: (
      input: import("./OfficeConnectorTypes.js").CalendarFeedUpsertInput
    ) => Promise<import("./OfficeConnectorTypes.js").CalendarFeedConfig>;
    deleteCalendarFeed: (id: string) => Promise<{ ok: boolean }>;
    testCalendarFeed: (
      input: import("./OfficeConnectorTypes.js").CalendarFeedUpsertInput
    ) => Promise<import("./OfficeConnectorTypes.js").CalendarFeedTestResult>;
    listMacCalendars: () => Promise<import("./OfficeConnectorTypes.js").MacCalendarListResult>;
    exportCalendarIcs: (input: import("./CalendarIcsBuilder.js").CalendarIcsEventInput) => Promise<{
      ok: boolean;
      canceled?: boolean;
      path?: string;
      fileName?: string;
      uid?: string;
      bytes?: number;
      error?: string;
    }>;
    pickCalendarIcsFile: () => Promise<string | null>;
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
    openBackupDir?: () => Promise<{ ok: boolean; path?: string; error?: string }>;
    pickBackupDir?: (options?: { projectId?: string }) => Promise<{
      ok: boolean;
      dir?: string;
      insideProject?: boolean;
      projectName?: string;
      canceled?: boolean;
      error?: string;
    }>;
    listBackups?: (options?: { projectId?: string | null }) => Promise<{
      dir: string;
      isCustom: boolean;
      insideAppData: boolean;
      items: import("./CoreTypes.js").BackupArchiveListItem[];
      projectItems: import("./CoreTypes.js").BackupArchiveListItem[];
    }>;
    inspectBackup?: (filePath?: string) => Promise<import("./CoreTypes.js").BackupInspectResult>;
    exportBackup: (options?: import("./CoreTypes.js").BackupExportOptions) => Promise<{
      ok: boolean;
      savedPath?: string;
      fileCount?: number;
      omittedCount?: number;
      encrypted?: boolean;
      scope?: import("./CoreTypes.js").BackupScope;
      notice?: string;
      canceled?: boolean;
      error?: string;
    }>;
    restoreBackup: (
      options?: import("./CoreTypes.js").BackupRestoreOptions
    ) => Promise<import("./CoreTypes.js").BackupRestoreResult>;
    exportDiagnostics: () => Promise<{ ok: boolean; savedPath?: string; canceled?: boolean; error?: string }>;
    getRuntimeEnvCheck: () => Promise<import("./CoreTypes.js").RuntimeEnvProbeResult>;
    getStorageBreakdown: () => Promise<
      import("./CoreTypes.js").StorageBreakdownResult & { lastBackupPartial?: boolean }
    >;
    cleanupStorage: () => Promise<{ ok: boolean; freedBytes: number; prunedRuns: number; error?: string }>;
    runAutoBackupNow: () => Promise<{
      ok: boolean;
      savedPath?: string;
      fileCount?: number;
      totalCopies?: number;
      notice?: string;
      error?: string;
    }>;
    getBudgetStatus: () => Promise<import("./CoreTypes.js").BudgetStatusSnapshot>;
    listEgressLedger?: (options?: { sessionId?: string | null; limit?: number }) => Promise<
      Array<{
        id: string;
        sessionId: string | null;
        turnId: string | null;
        providerId: string | null;
        modelId: string | null;
        endpointOrigin: string | null;
        localPath: string | null;
        scopeSummary: string | null;
        piiShieldCount: number;
        createdAt: string;
      }>
    >;
    getUpdaterStatus?: () => Promise<import("./CoreTypes.js").AppUpdaterStatus>;
    checkForUpdates?: () => Promise<import("./CoreTypes.js").AppUpdaterStatus>;
    downloadUpdate?: () => Promise<import("./CoreTypes.js").AppUpdaterStatus>;
    onLocaleChanged?: (
      listener: (payload: {
        preference: import("./I18n.js").LocalePreference;
        resolved: import("./I18n.js").VeloomLocale;
      }) => void
    ) => () => void;
  };
  usage: {
    getStats: (range: UsageRange, projectId?: string | null) => Promise<UsageStatsSummary>;
    probeOfficialClis: () => Promise<OfficialCliUsageProbe[]>;
  };
  search: {
    cancelGlobal?: () => Promise<void>;
    global: (projectId: string | null, query: string) => Promise<GlobalSearchItem[]>;
  };
  loom2: {
    core: import("./LoomCoreTypes.js").LoomCoreBridge;
    createManualTodo: (input: {
      title: string;
      domainScope: import("./LoomTypes.js").LoomDomainScope;
      notes?: string;
      dueAt?: string | null;
    }) => Promise<import("./LoomTypes.js").LoomActionItem>;
    listAttachableFiles?: (
      domain?: "work" | "personal"
    ) => Promise<import("./LoomDelivery.js").AttachableWorkspaceFile[]>;
    onUpdated: (listener: (payload: { projectId: string; reason: string }) => void) => () => void;
    onProgress: (listener: (progress: import("./LoomCoreTypes.js").CoreProgress) => void) => () => void;
    onTrayNavigate: (
      listener: (payload: {
        tab?: "todo" | "loom" | "chat" | "schedules" | "space" | "plugins";
        settingsSection?: string;
        actionId?: string;
        cardId?: string;
        workId?: string;
        productId?: string;
        openScope?: boolean;
        projectId?: string;
        sessionId?: string;
        scheduleTaskId?: string;
        runCycle?: boolean;
        openBrief?: boolean;
        prefillPrompt?: string;
        filePath?: string;
      }) => void
    ) => () => void;
  };
  loomiPopup: {
    getReplication: (
      scope: import("./LoomLite.js").LoomiReplicationScope
    ) => Promise<import("./LoomLite.js").LoomiReplicationState>;
    controlReplication: (
      sessionId: string,
      action: import("./LoomLite.js").LoomiReplicationAction
    ) => Promise<{
      ok: boolean;
      error?: string;
      reply?: Awaited<ReturnType<VeloomApi["loomiPopup"]["chat"]>>;
    }>;
    onReplicationChanged: (listener: (sessionId: string) => void) => () => void;
    stop: (requestId: string) => Promise<void>;
    hide: () => Promise<void>;
    setPinned: (pinned: boolean) => Promise<{ pinned: boolean }>;
    respondPermission?: (
      requestId: string,
      optionId: string | null,
      sessionId?: string
    ) => Promise<{ ok: boolean }>;
    respondElicitation?: (
      requestId: string,
      decision: ElicitationDecisionPayload,
      sessionId?: string
    ) => Promise<{ ok: boolean }>;
    inspectReplication?: (
      paths: string[],
      projectId?: string,
      purpose?: "replicate" | "replay"
    ) => Promise<LocalAttachmentIntakeResult>;
    listProjectFiles?: () => Promise<Array<{ name: string; relativePath: string }>>;
    onEvent?: (listener: (event: StreamEvent) => void) => () => void;
    onExternalSelection?: (
      listener: (event: import("./ExternalSelectionTypes.js").ExternalSelectionEvent) => void
    ) => () => void;
    onLocaleChanged?: (
      listener: (payload: {
        preference: import("./I18n.js").LocalePreference;
        resolved: import("./I18n.js").VeloomLocale;
      }) => void
    ) => () => void;
    context: () => Promise<{
      theme: "dark" | "light";
      locale?: import("./I18n.js").VeloomLocale;
      enabled: boolean;
      platform?: string;
      importExternalSelection?: boolean;
      externalSelection?: import("./ExternalSelectionTypes.js").ExternalSelectionEvent | null;
      executions?: import("./LoomLite.js").LiteView["executions"];
      models?: import("./LoomLite.js").LiteView["models"];
      pendingPermissions?: PermissionRequestPayload[];
      pendingElicitations?: ElicitationRequestPayload[];
      skills?: import("./Replication.js").ReplayItem[];
      promptTemplates?: import("./PromptTemplates.js").PromptTemplateItem[];
      defaultProviderId?: string | null;
      defaultModelId?: string | null;
      readsRecords?: boolean;
      unavailable?: boolean;
      pinned?: boolean;
      contentFontSize?: number;
      codeFontSize?: number;
      enterKeyMode: AppPreferences["enterKeyMode"];
      appearance: AppPreferences["loomiAppearance"];
      domain: "work" | "personal";
      project: Pick<ProjectRecord, "id" | "path" | "name"> | null;
    }>;
    chat: (
      text: string,
      domain: "work" | "personal",
      options?: Omit<Extract<import("./LoomLite.js").LiteRequest, { op: "chat" }>, "op" | "text" | "domain">
    ) => Promise<{
      text: string;
      risk?: string;
      turnId?: string;
      domain?: "work" | "personal";
      target?: {
        cardId?: string;
        workId?: string;
        productId?: string;
        label: string;
      };
    }>;
    createTodo: (input: {
      requestId: string;
      title: string;
      domain: "work" | "personal";
      paths?: string[];
    }) => Promise<{ workId?: string; title: string }>;
    open: (target?: {
      cardId?: string;
      workId?: string;
      productId?: string;
      openScope?: boolean;
    }) => Promise<void>;
  };
  quickInbox: {
    setActiveProject: (projectId: string | null) => Promise<{ ok: boolean }>;
    pickFiles: () => Promise<string[]>;
    getDroppedFilePaths: (files: File[]) => string[];
    submit: (
      input: import("./QuickInboxTypes.js").QuickInboxSubmitInput
    ) => Promise<import("./QuickInboxTypes.js").QuickInboxSubmitResult>;
    listDays: (projectId?: string) => Promise<import("./QuickInboxTypes.js").QuickInboxDaySummary[]>;
    readDay: (
      projectId: string,
      date: string
    ) => Promise<import("./QuickInboxTypes.js").QuickInboxDayDetail | null>;
    revealLocalPath: (projectId: string, targetPath: string, date?: string) => Promise<{ ok: boolean }>;
    promoteDayToProject: (
      projectId: string,
      date: string,
      selection: import("./QuickInboxTypes.js").QuickInboxPromotion
    ) => Promise<{ ok: boolean; path?: string; relativePath?: string; error?: string }>;
  };
  speech: {
    getStatus: () => Promise<import("./SpeechTypes.js").SpeechRuntimeStatus>;
    install: (
      source?: import("./SpeechTypes.js").SpeechDownloadSource,
      modelTier?: import("./SpeechTypes.js").SpeechModelTier
    ) => Promise<{
      ok: boolean;
      status?: import("./SpeechTypes.js").SpeechRuntimeStatus;
      error?: string;
      canceled?: boolean;
    }>;
    cancelInstall: () => Promise<{ ok: boolean }>;
    uninstall: () => Promise<{
      ok: boolean;
      freedBytes?: number;
      status?: import("./SpeechTypes.js").SpeechRuntimeStatus;
      error?: string;
    }>;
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
    cancelFileTranscribe: (jobId: string) => Promise<{ ok: boolean }>;
    transcribeWorkspaceMedia: (
      input: import("./SpeechTypes.js").TranscribeWorkspaceMediaInput
    ) => Promise<import("./SpeechTypes.js").TranscribeWorkspaceMediaResult>;
    ingestDocToLoomi: (
      input: import("./SpeechTypes.js").IngestMarkdownToLoomiInput
    ) => Promise<import("./SpeechTypes.js").IngestMarkdownToLoomiResult>;
    onInstallProgress: (
      listener: (progress: import("./SpeechTypes.js").SpeechInstallProgress) => void
    ) => () => void;
    onSessionEvent: (listener: (event: import("./SpeechTypes.js").SpeechSessionEvent) => void) => () => void;
    onFileTranscribeProgress: (
      listener: (event: import("./SpeechTypes.js").SpeechFileTranscribeProgressEvent) => void
    ) => () => void;
  };
  portableRuntime: {
    getStatus: () => Promise<import("./PortableRuntimeTypes.js").PortableRuntimeStatus>;
    install: (source?: import("./PortableRuntimeTypes.js").PortableRuntimeSource) => Promise<{
      ok: boolean;
      status?: import("./PortableRuntimeTypes.js").PortableRuntimeStatus;
      error?: string;
      canceled?: boolean;
    }>;
    cancelInstall: () => Promise<{ ok: boolean }>;
    uninstall: () => Promise<{
      ok: boolean;
      freedBytes?: number;
      status?: import("./PortableRuntimeTypes.js").PortableRuntimeStatus;
      error?: string;
    }>;
    onInstallProgress: (
      listener: (progress: import("./PortableRuntimeTypes.js").PortableRuntimeProgress) => void
    ) => () => void;
  };
  browserBridge: {
    getState: () => Promise<import("./BrowserBridgeTypes.js").BrowserBridgeControlState>;
    pause: () => Promise<import("./BrowserBridgeTypes.js").BrowserBridgeControlState>;
    resume: () => Promise<import("./BrowserBridgeTypes.js").BrowserBridgeControlState>;
    cancel: () => Promise<import("./BrowserBridgeTypes.js").BrowserBridgeControlState>;
    onStateChange: (
      listener: (state: import("./BrowserBridgeTypes.js").BrowserBridgeControlState) => void
    ) => () => void;
  };
  computerUse: {
    getStatus: () => Promise<import("./ComputerUseTypes.js").ComputerUseStatusSnapshot>;
    installRuntime: () => Promise<{
      ok: boolean;
      status: import("./ComputerUseTypes.js").ComputerUseStatusSnapshot;
      error?: string;
    }>;
    openPermissionSettings: (
      kind: "accessibility" | "screen" | "calendars"
    ) => Promise<{ ok: boolean; copiedPath?: string }>;
    revealHelper: () => Promise<{ ok: boolean; path?: string }>;
    setRoutePolicy: (
      routePolicy: import("./ComputerUseTypes.js").ComputerUseRoutePolicy
    ) => Promise<import("./ComputerUseTypes.js").ComputerUseStatusSnapshot>;
    removeAppRule: (appKey: string) => Promise<import("./ComputerUseTypes.js").ComputerUseStatusSnapshot>;
    emergencyStop: () => Promise<{ ok: boolean; abortedCount: number }>;
    getMonitorSnapshot: () => Promise<import("./ComputerUseTypes.js").ComputerUseMonitorSnapshot>;
    bringWindowToFront: (input: {
      appId?: string;
      appName: string;
      windowId?: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    setOverlayVisible: (visible: boolean) => Promise<{ ok: boolean }>;
    dismissMonitor: () => Promise<{ ok: boolean }>;
    onMonitorSnapshot: (
      listener: (snapshot: import("./ComputerUseTypes.js").ComputerUseMonitorSnapshot) => void
    ) => () => void;
  };
  workbench?: WorkbenchWindowApi;
  diagnostics?: {
    reportRendererError: (payload: {
      source: "error-boundary" | "window-error" | "unhandled-rejection";
      message: string;
      stack?: string;
      componentStack?: string;
    }) => Promise<{ ok: boolean; throttled?: boolean }>;
  };
}
