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
  loomReferenceEnabled?: boolean;
  linkedActionId?: string | null;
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
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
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
  size?: number;
  isDirectory?: boolean;
  isExternal?: boolean;
  dataBase64?: string;
  previewText?: string;
  /** Optional mindmap node IDs scoping compilation to selected branch(es) */
  nodeIds?: string[];
  /** Optional intent distinguishing free creation from in-place editing */
  promptIntent?: "create" | "edit";
}

export interface LocalAttachmentIntakeResult {
  attachments: PromptAttachment[];
  warnings: string[];
}

export interface AvailableCommandItem {
  name: string;
  description: string;
  hint?: string;
}

export interface PermissionPolicy {
  autoApproveProjectReads: boolean;
  autoApproveProjectWrites: boolean;
  requireConfirmForShell: boolean;
  rememberSessionApprovals: boolean;
}

export type ThemePreference = "light" | "dark" | "system";
export type EnterKeyMode = "enter" | "cmd_enter";
export type CloseWindowBehavior = "tray" | "quit";
export type ProxyMode = "system" | "manual" | "direct";

export interface ProxySettings {
  mode: ProxyMode;
  url: string;
  bypass: string;
}

export interface NotificationSettings {
  chatCompletedInBackground: boolean;
  scheduleCompleted: boolean;
  permissionNeededInBackground: boolean;
}

export interface CliOverrideConfig {
  cliPath?: string;
}

export interface AppPreferences {
  theme: ThemePreference;
  contentFontSize: number;
  codeFontSize: number;
  enterKeyMode: EnterKeyMode;
  defaultProviderId: ProviderId | null;
  defaultModelId: string | null;
  defaultThoughtLevel: string | null;
  proxy: ProxySettings;
  closeBehavior: CloseWindowBehavior;
  openAtLogin: boolean;
  notifications: NotificationSettings;
  cliOverrides: Record<string, CliOverrideConfig>;
}

export type AppPreferencesPatch = Partial<
  Omit<AppPreferences, "proxy" | "notifications" | "cliOverrides">
> & {
  proxy?: Partial<ProxySettings>;
  notifications?: Partial<NotificationSettings>;
  cliOverrides?: Record<string, CliOverrideConfig | null>;
};

export interface CliTestResult {
  ok: boolean;
  providerId: AcpProviderId;
  cliPath: string | null;
  launchCommand: string | null;
  version: string | null;
  latencyMs: number;
  error?: string;
}

export type UsageRange = "today" | "7d" | "30d" | "all";
export type UsageSource = "chat" | "schedule";

export interface UsageEventInput {
  sessionId?: string | null;
  projectId?: string | null;
  source: UsageSource;
  providerId: ProviderId;
  modelId?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  contextUsed?: number;
  contextSize?: number;
  costAmount?: number | null;
  costCurrency?: string | null;
  cumulativeCostSessionId?: string | null;
  tokensReported?: boolean;
  durationMs?: number;
}

export interface UsageRollup {
  reportedTokenTurns: number;
  costsByCurrency: Record<string, number>;
  costAmount: number | null;
  costCurrency: string | null;
}

export interface UsageProviderBreakdown extends UsageRollup {
  providerId: ProviderId;
  kind: "acp" | "api";
  turns: number;
  scheduleRuns: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedTokens: number;
  totalTokens: number;
  maxContextUsed: number;
  maxContextSize: number;
  avgDurationMs: number;
  lastUsedAt: string | null;
}

export interface UsageModelBreakdown extends UsageRollup {
  providerId: ProviderId;
  modelId: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  lastUsedAt: string | null;
}

export interface UsageDailyPoint extends UsageRollup {
  date: string;
  turns: number;
  scheduleRuns: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
}

export interface UsageStatsSummary {
  range: UsageRange;
  projectId: string | null;
  totals: UsageRollup & {
    turns: number;
    chatTurns: number;
    scheduleRuns: number;
    inputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    cachedTokens: number;
    totalTokens: number;
    maxContextUsed: number;
    maxContextSize: number;
    avgDurationMs: number;
  };
  cliOnlyTotals: UsageRollup & {
    turns: number;
    totalTokens: number;
  };
  localActivity: {
    totalSessions: number;
    totalMessages: number;
    assistantMessages: number;
    totalScheduledRuns: number;
    succeededScheduledRuns: number;
    failedScheduledRuns: number;
  };
  byProvider: UsageProviderBreakdown[];
  byModel: UsageModelBreakdown[];
  daily: UsageDailyPoint[];
  recentEvents: Array<{
    tokensReported: boolean;
    id: string;
    source: UsageSource;
    providerId: ProviderId;
    modelId: string | null;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    contextUsed: number;
    contextSize: number;
    costAmount: number | null;
    costCurrency: string | null;
    durationMs: number;
    createdAt: string;
  }>;
}

export interface OfficialCliMetricItem {
  label: string;
  value: string;
}

export interface OfficialCliUsageProbe {
  providerId: AcpProviderId;
  label: string;
  vendor: string;
  installed: boolean;
  ready: boolean;
  cliPath: string | null;
  version: string | null;
  latencyMs: number;
  authStatus: string | null;
  modelsCount: number | null;
  availableModels: string[];
  savedConversations: number | null;
  diskUsage: string | null;
  healthStatus: "ok" | "warn" | "error" | "unknown";
  healthSummary: string | null;
  metrics: OfficialCliMetricItem[];
  commandsExecuted: string[];
  probedAt: string;
  error?: string;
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
  | { type: "schedule_run_updated"; taskId: string; run: ScheduledTaskRunRecord }
  | { type: "theme_changed"; resolvedTheme: "light" | "dark" }
  | { type: "plugin_auth_changed"; result: PluginAuthProbeResult };

export interface McpServerConfig {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  hasAuthToken?: boolean;
  hasOAuthToken?: boolean;
  env?: Record<string, string>;
  enabled: boolean;
  source: "user" | "plugin";
}

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
  scope: "global" | "project" | "plugin";
  sourceName?: string;
}

export type PluginCapability = "skill" | "mcp" | "cli";
export type PluginEngineScope = "all" | "antigravity" | "codex" | "claude" | "gemini";
export type PluginAuthState = "ready" | "needs_login" | "needs_config" | "disabled" | "checking" | "error";
export type MarketplaceSourceKind = "mcp_registry" | "codex" | "dingtalk" | "antigravity" | "claude" | "gemini" | "custom_json";

export interface MarketplaceSourceConfig {
  id: string;
  name: string;
  kind: MarketplaceSourceKind;
  url?: string;
  enabled: boolean;
  builtin: boolean;
}

export interface MarketplaceSourceStatus {
  id: string;
  name: string;
  kind: MarketplaceSourceKind;
  available: boolean;
  enabled: boolean;
  count: number;
  hasMore?: boolean;
  nextCursor?: string | null;
  fetchedAt: string | null;
  error?: string;
  fromCache?: boolean;
  url?: string;
  builtin?: boolean;
}

export type MarketplaceInstallSpec =
  | { kind: "manual"; reason: string }
  | {
      kind: "mcp_http";
      url: string;
      headers?: Record<string, string>;
      authRequired?: boolean;
      serverName?: string;
    }
  | {
      kind: "mcp_stdio";
      command: string;
      args: string[];
      envKeys?: string[];
      serverName?: string;
    }
  | {
      kind: "codex_plugin";
      pluginId: string;
      marketplaceName?: string;
    }
  | {
      kind: "agy_plugin";
      target: string;
    }
  | {
      kind: "dws_skill";
      skillId: string;
      name: string;
    }
  | {
      kind: "local_dir";
      dirPath: string;
    }
  | {
      kind: "builtin";
      pluginId: string;
    };

export interface MarketplacePluginItem {
  id: string;
  name: string;
  displayName: string;
  shortDescription: string;
  longDescription?: string;
  version?: string;
  developer?: string;
  category: string;
  sourceId: string;
  sourceName: string;
  sourceKind: MarketplaceSourceKind;
  engineScope: PluginEngineScope;
  capabilities: PluginCapability[];
  capabilityLabels?: string[];
  installed: boolean;
  enabled?: boolean;
  installedPluginId?: string;
  installedMcpId?: string;
  authState?: PluginAuthState;
  authHint?: string;
  authUrl?: string;
  logoUrl?: string;
  logoFallbacks?: string[];
  brandColor?: string;
  homepageUrl?: string;
  defaultPrompts?: string[];
  skills?: Array<{ name: string; description: string; path?: string }>;
  installSpec: MarketplaceInstallSpec;
  featured?: boolean;
  popularityScore?: number;
  installPath?: string;
}

export interface MarketplaceCatalogResponse {
  sources: MarketplaceSourceStatus[];
  items: MarketplacePluginItem[];
  discoveredInstalled: MarketplacePluginItem[];
  fetchedAt: string;
}

export interface PluginAuthProbeResult {
  pluginKey: string;
  state: PluginAuthState;
  detail?: string;
  accountLabel?: string;
  authUrl?: string;
  canOpenLoginWindow?: boolean;
  missingConfigKeys?: string[];
}

export interface PluginAuthWindowOpenInput {
  pluginKey: string;
  title: string;
  targetKind: "mcp_oauth" | "dingtalk" | "codex_plugin" | "agy_plugin" | "web_url";
  mcpServerId?: string;
  mcpUrl?: string;
  authUrl?: string;
  cliCommand?: string;
  cliProfile?: string;
  openExternal?: boolean;
}

export interface PluginCliConfig {
  command: string;
  versionArgs?: string[];
  hint?: string;
}

export interface CliProbeResult {
  command: string;
  installed: boolean;
  cliPath: string | null;
  version: string | null;
  error?: string;
}

export interface CliPluginCreateInput {
  id?: string;
  name: string;
  description: string;
  command: string;
  versionArgs?: string[];
  instructions?: string;
}

export interface PluginDispatchParamSpec {
  name: string;
  type: "string" | "number" | "boolean";
  required?: boolean;
  pattern?: string;
  maxLength?: number;
  label?: string;
}

export interface PluginDispatchActionSpec {
  actionName: string;
  label: string;
  description?: string;
  params: PluginDispatchParamSpec[];
  argsTemplate: string[];
  receiptPath: string;
  reconcileArgsTemplate?: string[];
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
  capabilities?: PluginCapability[];
  engineScope?: PluginEngineScope;
  cli?: PluginCliConfig;
  dispatchActions?: PluginDispatchActionSpec[];
  skills?: SkillInfo[];
  mcpServers?: McpServerConfig[];
  removable?: boolean;
}

export interface FileEntry {
  name: string;
  path: string;
  relativePath: string;
  isDirectory: boolean;
  size: number;
  ext: string;
  mtimeMs?: number;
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
  revision?: string;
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
  baseRevision?: string;
  projectRoot?: string;
}

export interface DraftResolutionInput {
  draftId: string;
  status: "applied" | "rejected";
  projectRoot: string;
  nextContent?: string;
  expectedRevision?: string;
}

export type DraftResolution =
  | { ok: true; updatedContent?: string; revision?: string }
  | { ok: false; error: string };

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

export interface LoomNoteFields {
  title: string;
  tags: string[];
  summary: string;
}

export interface LoomNoteWriteInput {
  slug?: string;
  title: string;
  tags?: string[];
  summary?: string;
  content: string;
  mode?: "append" | "replace" | "create";
  expectedRevision?: string;
}

export interface LoomNoteMetadataUpdate {
  slug: string;
  base: LoomNoteFields;
  changes: Partial<LoomNoteFields>;
}

export interface LoomFileSnapshot {
  revision: string | null;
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

export interface LoomTodoItem {
  id: string;
  text: string;
  done: boolean;
  relativePath: string;
  noteTitle: string;
  lineNumber: number;
}

export interface DingTalkConnectorStatus {
  installed: boolean;
  cliPath: string | null;
  version: string | null;
  skillsCount: number;
  ready: boolean;
  profile: string | null;
  profiles: Array<{ id: string; label: string }>;
  error?: string;
}

export interface ScheduledTaskPermissions {
  projectWrites: boolean;
  commands: boolean;
  externalMcp: boolean;
  nativeAgent: boolean;
  loomWrites: boolean;
}

export interface ScheduledLoomTarget { id: string; dir: string; cycleMode?: "fast" | "slow" }
export interface DingTalkScheduleSource { profile: string; groupId: string | null }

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
  permissions: ScheduledTaskPermissions;
  loom: ScheduledLoomTarget | null;
  dingtalk: DingTalkScheduleSource | null;
  scheduleSince: string;
  lastScheduledAt: string | null;
  collectionCursor: string | null;
  collectionPendingUntil: string | null;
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
  permissions?: Partial<ScheduledTaskPermissions>;
  loomId?: string | null;
  loomCycleMode?: "fast" | "slow" | null;
  dingtalk?: DingTalkScheduleSource;
}

export interface ScheduledTaskRunRecord {
  id: string;
  taskId: string;
  projectId: string;
  providerId: ProviderId;
  status: "running" | "succeeded" | "failed";
  startedAt: string;
  scheduledAt: string | null;
  finishedAt: string | null;
  summary: string;
  output: string;
  blocks?: TimelineBlock[];
  error: string | null;
}

export interface ProjectContentSearchOptions {
  caseSensitive?: boolean;
  regex?: boolean;
  glob?: string;
  maxMatches?: number;
}

export interface ProjectContentSearchMatch {
  line: number;
  column: number;
  text: string;
  matchStart: number;
  matchEnd: number;
}

export interface ProjectContentSearchFileGroup {
  filePath: string;
  relativePath: string;
  matches: ProjectContentSearchMatch[];
}

export interface ProjectContentSearchResult {
  query: string;
  files: ProjectContentSearchFileGroup[];
  totalMatches: number;
  truncated: boolean;
  engine: "rg" | "node";
}

export interface GitFileChange {
  path: string;
  relativePath: string;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  oldPath?: string;
}

export interface GitStatusResult {
  isRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  files: GitFileChange[];
  error?: string;
}

export interface GitDiffResult {
  relativePath: string;
  staged: boolean;
  isBinary: boolean;
  isUntracked: boolean;
  oldContent: string;
  newContent: string;
  patch: string;
}

export type TerminalEvent =
  | { type: "data"; id: string; data: string }
  | { type: "exit"; id: string; exitCode: number };

export interface VeloomApi {
  providers: {
    list: () => Promise<ProviderInfo[]>;
    getConfig: (providerId: ProviderId, sessionId?: string | null) => Promise<ProviderConfigState>;
    testCli: (providerId: AcpProviderId, customPath?: string | null) => Promise<CliTestResult>;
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
    readText: (filePath: string, projectRoot: string) => Promise<import("./project-files.js").TextFileSnapshot>;
    readImageDataUrl: (
      filePath: string,
      projectRoot: string
    ) => Promise<{ dataUrl: string; size: number; mimeType: string }>;
    saveImageAsset: (params: {
      projectRoot: string;
      fileName: string;
      mimeType: string;
      dataBase64: string;
      documentPath?: string | null;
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
    readSpreadsheet: (filePath: string, projectRoot: string) => Promise<SpreadsheetPreviewData>;
    readOfficePreview: (filePath: string, projectRoot: string) => Promise<OfficePreviewData>;
    watchFile: (filePath: string, projectRoot: string) => Promise<{ ok: boolean }>;
    unwatchFile: () => Promise<{ ok: boolean }>;
    setActiveCanvas: (projectRoot: string, canvas: ActiveCanvasState | null) => Promise<{ ok: boolean }>;
    listDrafts: (projectRoot: string) => Promise<CanvasDraftRecord[]>;
    applyDraft: (draftId: string, projectRoot: string) => Promise<DraftResolution>;
    resolveDraft: (params: DraftResolutionInput) => Promise<DraftResolution>;
    rejectDraft: (draftId: string, projectRoot: string) => Promise<DraftResolution>;
    pickExternalPaths: () => Promise<string[]>;
    pickLocalAttachments: (projectRoot?: string | null) => Promise<LocalAttachmentIntakeResult>;
    resolveDroppedFiles: (files: File[], projectRoot?: string | null) => Promise<LocalAttachmentIntakeResult>;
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
    probeDingtalk: (profile?: string, auto?: boolean) => Promise<DingTalkConnectorStatus>;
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
      targetKind: "mcp_oauth" | "dingtalk" | "codex_plugin" | "agy_plugin" | "cli";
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
  };
  settings: {
    getPermissionPolicy: () => Promise<PermissionPolicy>;
    setPermissionPolicy: (policy: Partial<PermissionPolicy>) => Promise<PermissionPolicy>;
    clearSessionApprovals: () => Promise<{ ok: boolean; clearedSessions: number }>;
    getPreferences: () => Promise<AppPreferences>;
    setPreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences>;
    pickCliExecutable: () => Promise<string | null>;
    setThemeSource: (theme: ThemePreference) => Promise<{ ok: boolean; resolvedTheme: "light" | "dark" }>;
    openDataDir: () => Promise<{ ok: boolean; path: string }>;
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
    getWorkspaceState: (projectId: string) => Promise<{
      projectId: string;
      spaceDir: string;
      selfAnchor: import("./loom-types.js").LoomSelfAnchor | null;
      docs: import("./loom-types.js").LoomDocSummaryCard[];
      rules: import("./loom-types.js").LoomUserRule[];
      feedbackLedger: import("./loom-types.js").LoomFeedbackEntry[];
      externalSources: import("./loom-types.js").LoomExternalSourceConfig[];
      availablePlugins: Array<{ pluginId: string; displayName: string; sourceType: "mcp" | "cli"; hasDispatchActions: boolean }>;
      availableMcpServers: Array<{ id: string; name: string }>;
      clusters: import("./loom-types.js").LoomClusterRecord[];
      docCount: number;
      maxDocs: number;
      pendingActionCount: number;
    }>;
    projectStarMap: (
      projectId: string,
      mode: "panorama" | "focus",
      focusedCoreId?: string | null,
      includeComets?: boolean
    ) => Promise<import("./loom-types.js").LoomStarMapProjection>;
    setSelfAnchor: (
      projectId: string,
      input: { ownerPrincipal: string; ownerName: string; ownerAliases?: string[]; role?: string; goal?: string; bias?: string }
    ) => Promise<import("./loom-types.js").LoomSelfAnchor>;
    readDoc: (
      projectId: string,
      docIdOrSlug: string,
      layer?: "semantic" | "body" | "full"
    ) => Promise<import("./loom-types.js").LoomDocFullRecord | null>;
    humanEditDoc: (
      projectId: string,
      docId: string,
      body: string,
      title?: string
    ) => Promise<{
      doc: import("./loom-types.js").LoomDocFullRecord;
      modifiedAnchors: string[];
      deletedAnchors: string[];
      invalidatedActionIds: string[];
    }>;
    deleteDoc: (
      projectId: string,
      docId: string
    ) => Promise<{ deleted: boolean; detachedInferenceIds: string[]; cancelledActionIds: string[] }>;
    setHumanRule: (
      projectId: string,
      input: {
        ruleId?: string;
        strength: import("./loom-types.js").LoomRuleStrength;
        audience: string;
        channel: string;
        docKind: string;
        statement: string;
        enabled?: boolean;
      }
    ) => Promise<import("./loom-types.js").LoomUserRule>;
    toggleRule: (projectId: string, ruleId: string, enabled: boolean) => Promise<import("./loom-types.js").LoomUserRule | null>;
    suppressRule: (projectId: string, ruleId: string) => Promise<import("./loom-types.js").LoomUserRule | null>;
    upsertExternalSource: (
      projectId: string,
      input: Omit<import("./loom-types.js").LoomExternalSourceConfig, "projectId" | "updatedAt">
    ) => Promise<import("./loom-types.js").LoomExternalSourceConfig>;
    listActions: (
      projectId: string,
      statusFilter?: import("./loom-types.js").LoomActionStatus[]
    ) => Promise<import("./loom-types.js").LoomActionItem[]>;
    decideAction: (
      projectId: string,
      params: { actionId: string; chosenOptionId?: string | null; chosenSummary: string; targetMatterDocId?: string | null; rationale?: string }
    ) => Promise<{ action: import("./loom-types.js").LoomActionItem; resolvedInferenceIds: string[]; unlockedActionIds: string[]; updatedDocId: string | null }>;
    saveDraftEdit: (
      projectId: string,
      actionId: string,
      draftText: string
    ) => Promise<import("./loom-types.js").LoomActionItem>;
    savePlanEdit: (
      projectId: string,
      actionId: string,
      executionPlan: import("./loom-types.js").LoomExecutionPlanSpec
    ) => Promise<import("./loom-types.js").LoomActionItem>;
    escalateDraftToPlan: (
      projectId: string,
      params: {
        actionId: string;
        category?: import("./loom-types.js").LoomExecutionPlanCategory;
        reason?: string;
      }
    ) => Promise<import("./loom-types.js").LoomActionItem>;
    approveAndStartPlan: (
      projectId: string,
      params: {
        actionId: string;
        providerId?: ProviderId;
        modelId?: string | null;
        thoughtLevel?: string | null;
      }
    ) => Promise<{
      action: import("./loom-types.js").LoomActionItem;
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
      action: import("./loom-types.js").LoomActionItem;
      clearedBlockingEdgeIds: string[];
      followUpDraftAction: import("./loom-types.js").LoomActionItem | null;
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
      attempt: import("./loom-types.js").LoomDispatchAuditRecord;
      action: import("./loom-types.js").LoomActionItem;
      diffFeedback: { changed: boolean; factOnly: boolean; summary: string } | null;
    }>;
    reconcileDispatch: (
      projectId: string,
      params: { attemptId: string; resolvedStatus: "dispatched" | "failed"; receiptId?: string | null; note?: string }
    ) => Promise<{ attempt: import("./loom-types.js").LoomDispatchAuditRecord; action: import("./loom-types.js").LoomActionItem }>;
    getActiveUnknownAttempt: (
      projectId: string,
      actionId: string
    ) => Promise<import("./loom-types.js").LoomDispatchAuditRecord | null>;
    completeActionManually: (
      projectId: string,
      actionId: string,
      note?: string
    ) => Promise<{ action: import("./loom-types.js").LoomActionItem; clearedBlockingEdgeIds: string[] }>;
    dismissAction: (
      projectId: string,
      params: {
        actionId: string;
        suppressCategory?: { audience: string; channel: string; docKind: string; statement: string };
      }
    ) => Promise<{ action: import("./loom-types.js").LoomActionItem; createdRule: import("./loom-types.js").LoomUserRule | null }>;
    rejectActionAsWrong: (
      projectId: string,
      params: { actionId: string; reason: string; wrongInferenceIds?: string[] }
    ) => Promise<{
      action: import("./loom-types.js").LoomActionItem;
      rejectedInferenceIds: string[];
      affectedSiblingActionIds: string[];
      rootDocAnchorRefs: Array<{ docId: string; anchorId: string }>;
    }>;
    rejectInference: (
      projectId: string,
      params: { inferenceId: string; reason: string }
    ) => Promise<{
      inference: import("./loom-types.js").LoomInferenceNode;
      affectedActionIds: string[];
      rootDocAnchorRefs: Array<{ docId: string; anchorId: string }>;
    }>;
    deleteAction: (projectId: string, actionId: string) => Promise<{ deleted: boolean }>;
    runFastCycleNow: (projectId: string) => Promise<unknown>;
    runSlowGardenerNow: (projectId: string) => Promise<unknown>;
    migrateLegacy: (projectId: string, legacyDir: string) => Promise<unknown>;
    onUpdated: (listener: (payload: { projectId: string; reason: string }) => void) => () => void;
  };
}

export * from "./loom-types.js";
