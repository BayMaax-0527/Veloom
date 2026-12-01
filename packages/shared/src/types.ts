export type AcpProviderId = "antigravity" | "codex" | "gemini" | "claude";
export type ProviderId = AcpProviderId | `api:${string}`;

export type ApiProtocol = "openai-compatible" | "anthropic" | "gemini";

export interface ApiProviderProfile {
  id: string;
  name: string;
  protocol: ApiProtocol;
  baseUrl: string;
  apiKey: string;
  defaultModel: string;
  models: string[];
  thoughtLevels?: string[];
  enabled: boolean;
  headers?: Record<string, string>;
}

export interface ApiTestResult {
  ok: boolean;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
}

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  vendor: string;
  protocol: "acp-native" | "acp-adapter" | "api-openai" | "api-anthropic" | "api-gemini";
  kind?: "acp" | "api";
  apiProfileId?: string;
  cliInstalled: boolean;
  cliPath: string | null;
  cliVersion: string | null;
  adapterAvailable: boolean;
  launchCommand: string | null;
  launchArgs: string[];
  ready: boolean;
}

export interface SelectOption {
  value: string;
  name: string;
  description?: string;
}

export interface ProviderConfigState {
  providerId: ProviderId;
  modelConfigId: string | null;
  currentModelId: string | null;
  models: SelectOption[];
  thoughtConfigId: string | null;
  currentThoughtLevel: string | null;
  thoughtLevels: SelectOption[];
}

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  lastOpenedAt: string;
}

export interface SessionRecord {
  id: string;
  projectId: string;
  providerId: ProviderId;
  modelId: string | null;
  thoughtLevel: string | null;
  acpSessionId: string | null;
  title: string;
  groupId: string | null;
  pinned: boolean;
  archived: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationGroup {
  id: string;
  projectId: string;
  name: string;
  sortOrder: number;
}

export interface ConversationOrganization {
  grouped: boolean;
  order: "updated" | "manual";
  archive: "hide" | "show" | "only";
  groups: ConversationGroup[];
}

export interface ToolCallLocationItem {
  path: string;
  line?: number | null;
}

export interface ToolCallDiffPreview {
  path: string;
  oldText?: string | null;
  newText: string;
}

export interface ToolCallItem {
  toolCallId: string;
  title: string;
  name?: string;
  kind: string;
  status: string;
  locations?: ToolCallLocationItem[];
  inputPreview?: string;
  outputPreview?: string;
  diffs?: ToolCallDiffPreview[];
}

export interface PlanEntryItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: "high" | "medium" | "low";
}

export type TimelineBlock =
  | { id: string; type: "thought"; text: string }
  | { id: string; type: "text"; text: string }
  | { id: string; type: "tool"; tool: ToolCallItem }
  | {
      id: string;
      type: "plan";
      planId: string;
      format: "items" | "markdown";
      entries?: PlanEntryItem[];
      markdown?: string;
      path?: string | null;
    }
  | {
      id: string;
      type: "notice";
      severity: string;
      title: string;
      description?: string;
    }
  | {
      id: string;
      type: "compaction";
      compactionId: string;
      status: string;
      summary: string;
      error?: string;
    };

export interface UsageInfo {
  used: number;
  size: number;
  cost?: { amount: number; currency: string } | null;
}

export type TurnStage =
  | "connecting"
  | "creating_session"
  | "waiting_response"
  | "thinking"
  | "tooling"
  | "planning"
  | "responding"
  | "waiting_permission"
  | "compacting";

export interface PromptAttachment {
  id: string;
  kind: "image" | "file" | "loom_note";
  name: string;
  path?: string;
  relativePath?: string;
  mimeType?: string;
  dataBase64?: string;
  previewText?: string;
}

export interface AvailableCommandItem {
  name: string;
  description: string;
  hint?: string;
}

export interface PermissionPolicy {
  autoApproveProjectReads: boolean;
  rememberSessionApprovals: boolean;
}

export interface McpTestResult {
  ok: boolean;
  latencyMs: number;
  tools: Array<{ name: string; description?: string }>;
  error?: string;
}

export interface GlobalSearchItem {
  id: string;
  kind: "session" | "message" | "file" | "loom_note";
  title: string;
  subtitle: string;
  targetId: string;
  path?: string;
  projectId?: string;
  sessionId?: string;
  snippet?: string;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  thought: string;
  toolCalls: ToolCallItem[];
  blocks?: TimelineBlock[];
  attachments?: PromptAttachment[];
  providerId: ProviderId | null;
  createdAt: string;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface PermissionRequestPayload {
  requestId: string;
  sessionId: string;
  title: string;
  kind: string;
  summary: string;
  options: PermissionOption[];
}

export type StreamEvent =
  | { type: "turn_started"; sessionId: string; providerId: ProviderId; startedAt: number }
  | { type: "turn_stage"; sessionId: string; stage: TurnStage; label: string }
  | { type: "text_delta"; sessionId: string; text: string }
  | { type: "thought_delta"; sessionId: string; text: string }
  | { type: "tool_call"; sessionId: string; tool: ToolCallItem }
  | {
      type: "tool_call_update";
      sessionId: string;
      toolCallId: string;
      title?: string;
      name?: string;
      kind?: string;
      status?: string;
      locations?: ToolCallLocationItem[];
      inputPreview?: string;
      outputPreview?: string;
      diffs?: ToolCallDiffPreview[];
    }
  | {
      type: "plan_update";
      sessionId: string;
      planId: string;
      format: "items" | "markdown";
      entries?: PlanEntryItem[];
      markdown?: string;
      path?: string | null;
    }
  | { type: "plan_removed"; sessionId: string; planId: string }
  | { type: "notice"; sessionId: string; severity: string; title: string; description?: string }
  | {
      type: "compaction_update";
      sessionId: string;
      compactionId: string;
      status: string;
      summary?: string;
      summaryDelta?: string;
      error?: string;
    }
  | { type: "usage_update"; sessionId: string; usage: UsageInfo }
  | { type: "session_updated"; sessionId: string; session: SessionRecord }
  | { type: "commands_updated"; sessionId: string; commands: AvailableCommandItem[] }
  | { type: "permission_request"; sessionId: string; request: PermissionRequestPayload }
  | { type: "config_updated"; sessionId: string; config: ProviderConfigState }
  | { type: "turn_completed"; sessionId: string; stopReason: string; message: MessageRecord }
  | { type: "turn_error"; sessionId: string; error: string }
  | { type: "draft_proposed"; draft: CanvasDraftRecord }
  | { type: "draft_updated"; draft: CanvasDraftRecord }
  | { type: "file_changed"; filePath: string }
  | { type: "browser_open_url"; url: string }
  | { type: "schedule_run_updated"; taskId: string; run: ScheduledTaskRunRecord };

export interface McpServerConfig {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  enabled: boolean;
  source: "user" | "plugin";
}

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
  scope: "global" | "project" | "plugin";
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  bundled: boolean;
  enabled: boolean;
  category: "memory" | "connector" | "workspace" | "external";
  path: string;
  settings?: Record<string, string>;
  skillsCount: number;
  mcpServersCount: number;
}

export interface FileEntry {
  name: string;
  path: string;
  relativePath: string;
  isDirectory: boolean;
  size: number;
  ext: string;
}

export interface PdfRegionRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ActiveCanvasState {
  filePath: string;
  targetId?: string;
  title: string;
  kind: "markdown" | "text" | "mindmap" | "spreadsheet" | "pdf" | "word" | "ppt" | "office" | "other";
  selectedText?: string;
  lineRange?: [number, number];
  mindmapNodeId?: string;
  mindmapNodePath?: string[];
  sheetRange?: string;
  pageNumber?: number;
  regionRect?: PdfRegionRect;
  paragraphIndex?: number;
  slideNumber?: number;
  slideBlockId?: string;
}

export interface WordBlockPreview {
  id: string;
  index: number;
  type: "heading" | "paragraph" | "list" | "table";
  level?: number;
  text: string;
  rows?: string[][];
}

export interface PptBlockPreview {
  id: string;
  kind: "title" | "text" | "table";
  text: string;
  rows?: string[][];
  box?: PdfRegionRect;
}

export interface PptSlidePreview {
  slideNumber: number;
  title: string;
  blocks: PptBlockPreview[];
  notes: string;
}

export interface OfficePreviewData {
  kind: "pdf" | "word" | "ppt";
  pdfBase64?: string;
  libreOfficeUsed?: boolean;
  wordBlocks?: WordBlockPreview[];
  pptSlides?: PptSlidePreview[];
  aspectRatio?: number;
  warnings?: string[];
}

export interface CanvasDraftRecord {
  draftId: string;
  targetId: string;
  filePath: string;
  kind?: "text" | "mindmap";
  originalText: string;
  replacement: string;
  rationale: string;
  status: "pending" | "applied" | "rejected";
  createdAt: string;
}

export interface SpreadsheetSheetPreview {
  name: string;
  rows: string[][];
  totalRows: number;
  totalCols: number;
}

export interface SpreadsheetPreviewData {
  sheets: SpreadsheetSheetPreview[];
  truncated: boolean;
}

export interface LoomFileSnapshot {
  path: string;
  content: string;
  updatedAt: string | null;
  chars: number;
}

export interface LoomNoteMeta {
  slug: string;
  title: string;
  tags: string[];
  summary: string;
  path: string;
  relativePath: string;
  updatedAt: string;
  size: number;
}

export interface LoomProfile {
  id: string;
  name: string;
  description: string;
  dir: string;
  createdAt: string;
}

export interface LoomRegistryState {
  activeLoomId: string | null;
  looms: LoomProfile[];
}

export interface LoomOverview {
  loomId?: string;
  loomName?: string;
  dir: string;
  initialized: boolean;
  summary: LoomFileSnapshot;
  index: LoomFileSnapshot;
  notes: LoomNoteMeta[];
}

export interface LoomSearchHit {
  slug: string;
  title: string;
  relativePath: string;
  tags: string[];
  updatedAt: string;
  snippet: string;
}

export interface DingTalkConnectorStatus {
  installed: boolean;
  cliPath: string | null;
  version: string | null;
  skillsCount: number;
  ready: boolean;
}

export interface ScheduledTaskRecord {
  id: string;
  projectId: string;
  name: string;
  cron: string;
  enabled: boolean;
  providerId: ProviderId;
  modelId: string | null;
  thoughtLevel: string | null;
  prompt: string;
  mindmapPath: string | null;
  docPaths: string[];
  externalPaths: string[];
  lastRunAt: string | null;
  lastRunStatus: "running" | "succeeded" | "failed" | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledTaskInput {
  id?: string;
  projectId: string;
  name: string;
  cron: string;
  enabled: boolean;
  providerId: ProviderId;
  modelId?: string | null;
  thoughtLevel?: string | null;
  prompt: string;
  mindmapPath?: string | null;
  docPaths?: string[];
  externalPaths?: string[];
}

export interface ScheduledTaskRunRecord {
  id: string;
  taskId: string;
  projectId: string;
  providerId: ProviderId;
  status: "running" | "succeeded" | "failed";
  startedAt: string;
  finishedAt: string | null;
  summary: string;
  output: string;
  blocks?: TimelineBlock[];
  error: string | null;
}

export interface VeloomApi {
  providers: {
    list: () => Promise<ProviderInfo[]>;
    getConfig: (providerId: ProviderId, sessionId?: string | null) => Promise<ProviderConfigState>;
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
    remove: (projectId: string) => Promise<{ ok: boolean }>;
  };
  files: {
    list: (dirPath: string, projectRoot: string, includeHidden?: boolean) => Promise<FileEntry[]>;
    listProjectFiles: (projectRoot: string, includeHidden?: boolean) => Promise<FileEntry[]>;
    readText: (filePath: string, projectRoot: string) => Promise<{ content: string; truncated: boolean; size: number }>;
    readImageDataUrl: (
      filePath: string,
      projectRoot: string
    ) => Promise<{ dataUrl: string; size: number; mimeType: string }>;
    writeText: (filePath: string, projectRoot: string, content: string) => Promise<{ ok: boolean }>;
    createDir: (dirPath: string, projectRoot: string) => Promise<{ ok: boolean }>;
    renameItem: (oldPath: string, newName: string, projectRoot: string) => Promise<{ ok: boolean; newPath: string }>;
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
    readSpreadsheet: (filePath: string, projectRoot: string) => Promise<SpreadsheetPreviewData>;
    readOfficePreview: (filePath: string, projectRoot: string) => Promise<OfficePreviewData>;
    watchFile: (filePath: string, projectRoot: string) => Promise<{ ok: boolean }>;
    unwatchFile: () => Promise<{ ok: boolean }>;
    setActiveCanvas: (canvas: ActiveCanvasState | null) => Promise<{ ok: boolean }>;
    listDrafts: () => Promise<CanvasDraftRecord[]>;
    applyDraft: (draftId: string, projectRoot: string) => Promise<{ ok: boolean; error?: string; updatedContent?: string }>;
    resolveDraft: (params: {
      draftId: string;
      status: "applied" | "rejected";
      projectRoot?: string;
      nextContent?: string;
    }) => Promise<{ ok: boolean; error?: string; updatedContent?: string }>;
    rejectDraft: (draftId: string) => Promise<{ ok: boolean }>;
    pickExternalPaths: () => Promise<string[]>;
  };
  schedules: {
    list: (projectId: string) => Promise<ScheduledTaskRecord[]>;
    upsert: (input: ScheduledTaskInput) => Promise<ScheduledTaskRecord>;
    toggle: (taskId: string, enabled: boolean) => Promise<ScheduledTaskRecord>;
    delete: (taskId: string) => Promise<{ ok: boolean }>;
    runNow: (taskId: string) => Promise<{ ok: boolean; runId?: string; error?: string }>;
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
      patch: { providerId?: ProviderId; modelId?: string | null; thoughtLevel?: string | null }
    ) => Promise<{ session: SessionRecord; config: ProviderConfigState | null }>;
    getMessages: (sessionId: string) => Promise<MessageRecord[]>;
    compact: (
      sessionId: string
    ) => Promise<{ ok: boolean; compactedCount: number; summary?: string; error?: string }>;
    exportMarkdown: (params: {
      sessionId: string;
      messageId?: string;
      saveToSpace?: boolean;
    }) => Promise<{ ok: boolean; savedPath?: string; canceled?: boolean; error?: string }>;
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
    listSkills: (projectPath?: string) => Promise<SkillInfo[]>;
    importSkillFolder: () => Promise<{ ok: boolean; skills?: SkillInfo[]; error?: string }>;
    probeDingtalk: () => Promise<DingTalkConnectorStatus>;
  };
  settings: {
    getPermissionPolicy: () => Promise<PermissionPolicy>;
    setPermissionPolicy: (policy: PermissionPolicy) => Promise<PermissionPolicy>;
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
    readFile: (relativePath: string, loomId?: string) => Promise<{ path: string; content: string }>;
    saveFile: (relativePath: string, content: string, loomId?: string) => Promise<LoomOverview>;
    upsertNote: (
      input: {
        slug?: string;
        title: string;
        tags?: string[];
        summary?: string;
        content: string;
      },
      loomId?: string
    ) => Promise<{ note: LoomNoteMeta; overview: LoomOverview }>;
    deleteNote: (slug: string, loomId?: string) => Promise<LoomOverview>;
    search: (query: string, loomId?: string) => Promise<LoomSearchHit[]>;
  };
}
