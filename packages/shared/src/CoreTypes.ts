export type AcpProviderId = string;
export type ProviderId = AcpProviderId | `api:${string}`;

export type ApiProtocol = "openai-compatible" | "gemini";

export interface ApiProviderProfile {
  id: string;
  name: string;
  protocol: ApiProtocol;
  baseUrl: string;
  apiKey: string;
  /** Key or headers were configured but could not be read or restored. Never send a matter without them. */
  credentialsUnavailable?: boolean;
  /** Presence requirements from a backup, never the original values. */
  requiresKey?: boolean;
  requiredHeaders?: string[];
  defaultModel: string;
  models: string[];
  thoughtLevels?: string[];
  enabled: boolean;
  headers?: Record<string, string>;
}

/** An edit must actually repair unavailable credentials. Deliberately keyless profiles stay keyless. */
export function apiCredentialIssue(
  previous: ApiProviderProfile | null,
  draft: Pick<ApiProviderProfile, "apiKey" | "headers">
) {
  if (!previous?.credentialsUnavailable) return "";
  const required =
    previous.requiredHeaders ?? Object.keys(previous.headers ?? {}).filter((key) => !previous.headers?.[key]);
  const needsKey = previous.requiresKey ?? (!previous.apiKey && !required.length);
  const supplied = new Set(
    Object.entries(draft.headers ?? {})
      .filter(([, value]) => value.trim())
      .map(([key]) => key.toLowerCase())
  );
  const missing = required.filter((key) => !supplied.has(key.toLowerCase()));
  const fields = [
    needsKey && !draft.apiKey.trim() && "API Key",
    missing.length > 0 && "请求头 " + missing.join("、"),
  ].filter(Boolean);
  return fields.length ? "请补齐" + fields.join("和") : "";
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
  protocol: "acp-native" | "acp-adapter" | "api-openai" | "api-gemini";
  kind?: "acp" | "api";
  apiProfileId?: string;
  credentialsUnavailable?: boolean;
  cliInstalled: boolean;
  cliPath: string | null;
  cliVersion: string | null;
  adapterAvailable: boolean;
  launchCommand: string | null;
  launchArgs: string[];
  ready: boolean;
  authStatus?: "authenticated" | "needs_login" | "unknown";
  authDetail?: string | null;
  hidden?: boolean;
  managedByVeloom?: boolean;
  installDir?: string | null;
  catalogSource?: "curated" | "acp_registry";
  website?: string | null;
  iconUrl?: string | null;
  description?: string | null;
  adapterPackage?: string | null;
  canAutoInstallAdapter?: boolean;
  loginSupported?: boolean;
  interactiveLogin?: boolean;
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
  thoughtLevelsByModel?: Record<string, SelectOption[]>;
  /** Official ACP authorization / approval mode (via configOptions category="mode" or session/set_mode) */
  modeConfigId?: string | null;
  modeSource?: "config_option" | "session_mode" | null;
  currentModeId?: string | null;
  modes?: SelectOption[];
  /** Built-in slash commands / skills advertised by this CLI over ACP available_commands_update */
  commands?: AvailableCommandItem[];
}

export function thoughtLevelsForModel(
  config: ProviderConfigState | null,
  modelId: string | null
): SelectOption[] {
  if (!config) return [];
  if (!config.thoughtLevelsByModel) return config.thoughtLevels;
  const model = modelId || config.currentModelId;
  return model && Object.hasOwn(config.thoughtLevelsByModel, model) ? config.thoughtLevelsByModel[model] : [];
}

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  lastOpenedAt: string;
  /** True when the recorded project directory does not currently exist on disk. */
  pathMissing?: boolean;
  /** True when a legacy project folder still resides inside the application userData directory. */
  inAppData?: boolean;
}

export const DEFAULT_NEW_SESSION_TITLE = "新对话";

export interface SessionRecord {
  id: string;
  projectId: string;
  providerId: ProviderId;
  modelId: string | null;
  thoughtLevel: string | null;
  modeId?: string | null;
  acpSessionId: string | null;
  title: string;
  groupId: string | null;
  pinned: boolean;
  archived: boolean;
  loomReferenceEnabled?: boolean;
  linkedActionId?: string | null;
  parentSessionId?: string | null;
  parentMessageId?: string | null;
  branchOriginMessageId?: string | null;
  branchModelLabel?: string | null;
  planMode?: boolean;
  sortOrder: number;
  messageCount?: number;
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

export type ImageStorageScope = "cli_temp" | "project";

export interface ToolCallImagePreview {
  mimeType: string;
  dataBase64?: string;
  url?: string;
  localPath?: string;
  relativePath?: string;
  byteSize?: number;
  storageScope?: ImageStorageScope;
  alt?: string;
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
  images?: ToolCallImagePreview[];
}

export interface PlanEntryItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: "high" | "medium" | "low";
}

export interface LoomRecallBlockItem {
  docId: string;
  title: string;
  role: string;
  confidential?: boolean;
}

export interface LoomRecallClueItem {
  docId: string;
  title: string;
  viaDocTitle: string;
  linkLabel: string;
  confidential?: boolean;
}

export interface LoomAutoCadenceConfig {
  enabled: boolean;
  fastIntervalMinutes: number;
  slowIntervalHours: number;
  respectQuietHours: boolean;
}

export type TimelineBlock =
  | { id: string; type: "thought"; text: string }
  | { id: string; type: "text"; text: string }
  | {
      id: string;
      type: "loom_recall";
      hits: LoomRecallBlockItem[];
      linkedClues: LoomRecallClueItem[];
    }
  | {
      id: string;
      type: "image";
      mimeType: string;
      dataBase64?: string;
      url?: string;
      localPath?: string;
      relativePath?: string;
      byteSize?: number;
      storageScope?: ImageStorageScope;
      alt?: string;
    }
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
      replay?: import("./Replication.js").ReplaySelection;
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
    }
  | {
      id: string;
      type: "web_grounding";
      grounding: import("./WebSearchTypes.js").WebSearchGroundingPayload;
    };

export interface UsageInfo {
  used: number;
  size: number;
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  searchCount?: number;
  searchCostAmount?: number | null;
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

export interface PromptAttachmentDocScope {
  kind: "pdf" | "word" | "ppt" | "spreadsheet" | "text";
  startPage?: number;
  endPage?: number;
  pages?: number[];
  /** Non-overlapping inclusive intervals for large, non-contiguous selections. */
  pageRanges?: [number, number][];
  sheet?: string;
  range?: string;
  /** Source row numbers in the order selected after filtering or sorting. */
  selectedRows?: number[];
  startParagraph?: number;
  endParagraph?: number;
  startLine?: number;
  endLine?: number;
  regionRect?: import("./WorkspaceTypes.js").PdfRegionRect;
  excerpt?: string;
  label: string;
}

export interface PromptAttachment {
  replicationRole?: "source" | "target";
  /** Selected by itself after another file. Directory enumeration never sets this. */
  replicationSingle?: boolean;
  /** Workbook or report structure used only to suggest a role. Null when not available. */
  replicationStructure?: {
    linkedSheets: boolean;
    reportObjects: boolean;
    multipleSheets: boolean;
    summaryFormulas?: boolean;
  } | null;
  /** Host-observed source version for replay. Never grants access to a file or branch. */
  documentRef?: { sourceId: string; revision: string; imageRevisions?: Record<string, string> };
  /** Opaque identity of a project file selected in an unsent draft. Never grants read access. */
  fileIdentity?: string;
  /** A selected numbered briefing remains bound to this matter's version and original position. */
  brief?: { signal: string; scope: number; revision: number; position: number };
  /** An explicit document or one suggested paragraph. No text, paths or source data. */
  library?: { revision: number; anchor?: string; paragraphRevision?: number; digest?: string };
  /** Explicit user-selected quote metadata for B3-02 follow-up without mixing into handwritten text. */
  quote?: import("./SelectionQuote.js").SelectionQuotePayload;
  /** Optional structured local scope for document viewers (pages, spreadsheet range, paragraphs, lines, or PDF region). */
  docScope?: PromptAttachmentDocScope;
  id: string;
  kind:
    | "image"
    | "file"
    | "loom_note"
    | "rule"
    | "conversation"
    | "plugin"
    | "pasted_text"
    | "schedule_run"
    | "quote";
  name: string;
  path?: string;
  relativePath?: string;
  sessionId?: string;
  pluginId?: string;
  sourceLabel?: string;
  mimeType?: string;
  size?: number;
  isDirectory?: boolean;
  isExternal?: boolean;
  dataBase64?: string;
  previewText?: string;
  /** Reference text resolved by the desktop host for replay in this conversation. */
  resolvedReferenceText?: string;
  /** Last source message included by the desktop when capturing a conversation reference. */
  referenceThroughId?: string | null;
  /** Optional mindmap node IDs scoping compilation to selected branch(es) */
  nodeIds?: string[];
  /** Optional intent distinguishing free creation from in-place editing */
  promptIntent?: "create" | "edit";
}

export interface ProviderMentionRuleItem {
  id: string;
  name: string;
  path: string;
  relativePath: string;
  scope: "workspace" | "provider";
  sourceLabel: string;
}

export interface ProviderMentionPluginItem {
  id: string;
  name: string;
  displayName: string;
  description: string;
  sourceLabel: string;
  capabilities: string[];
  skillNames?: string[];
  targetId?: string;
}

export interface ProviderMentionContext {
  providerId: ProviderId;
  rules: ProviderMentionRuleItem[];
  plugins: ProviderMentionPluginItem[];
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
  shellAllowPatterns?: string[];
  shellDenyPatterns?: string[];
  protectedFilePatterns?: string[];
  autoApproveExternalMcpReads?: boolean;
  requireConfirmForExternalWrites?: boolean;
  trustedExternalReadDirs?: string[];
}

export type ThemePreference = "light" | "dark" | "system";
export type EnterKeyMode = "enter" | "cmd_enter";
export type CloseWindowBehavior = "tray" | "quit";

export interface NotificationSettings {
  chatCompletedInBackground: boolean;
  scheduleCompleted: boolean;
  permissionNeededInBackground: boolean;
  todoDueReminder?: boolean;
  loomDecisionReady?: boolean;
}

export interface QuietHoursConfig {
  enabled: boolean;
  start: string;
  end: string;
}

export interface NetworkProxyConfig {
  enabled: boolean;
  url: string;
  bypass?: string;
}

export interface AgentRuntimeConfig {
  customInstructions: string;
  autoCompactEnabled: boolean;
  autoCompactThresholdPercent: number;
  autoCompactKeepRecentMessages: number;
  maxToolRounds: number;
  postChatAutoDistill: boolean;
  loomAutoCycleEnabled: boolean;
  defaultTodoDomain: "work" | "personal";
}

export interface RuntimeEnvConfig {
  customVars: Record<string, string>;
  extraPathDirs: string[];
}

export type BackupConversationScope = "loom_only" | "all" | "none";
export type BackupScope = "global" | "project";

export interface AutoBackupConfig {
  enabled: boolean;
  intervalDays: 1 | 7;
  maxCopies: number;
  lastBackupAt?: string | null;
  conversationScope?: BackupConversationScope;
  /** Custom user-chosen directory for automatic backups (external folder or project `.veloom-backups`). */
  backupDir?: string | null;
}

export interface BackupExportOptions {
  scope?: BackupScope;
  projectId?: string;
  encrypted?: boolean;
  passphrase?: string;
  saveToDir?: string;
}

export interface BackupInspectResult {
  ok: boolean;
  canceled?: boolean;
  filePath?: string;
  encrypted?: boolean;
  scope?: BackupScope;
  schema?: string;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  createdAt?: string;
  sizeBytes?: number;
  error?: string;
}

export interface BackupRestoreOptions {
  filePath?: string;
  passphrase?: string;
  targetProjectPath?: string;
}

export interface RestoredProjectSummary {
  id: string;
  name: string;
  path: string;
  pathMissing: boolean;
}

export interface BackupRestoreResult {
  ok: boolean;
  restoredFiles?: number;
  notice?: string;
  canceled?: boolean;
  error?: string;
  needsPassphrase?: boolean;
  scope?: BackupScope;
  encrypted?: boolean;
  restoredProjects?: RestoredProjectSummary[];
  missingCredentialHints?: string[];
}

export interface BackupArchiveListItem {
  name: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  encrypted: boolean;
  partial: boolean;
  scope: "auto" | "project" | "manual";
  sourceLabel?: string;
}

export interface UsageBudgetConfig {
  dailyLimitUsd: number | null;
  monthlyLimitUsd: number | null;
  pauseBackgroundOnLimit: boolean;
  /** Allow automatic Loom updates when turns do not report USD cost (e.g. RMB/CLI/local models), while keeping USD over-limit protection active. */
  allowUnpricedBackground?: boolean;
}

export interface RuntimeToolProbeItem {
  id: string;
  label: string;
  command: string;
  available: boolean;
  version: string | null;
  path: string | null;
}

export interface RuntimeEnvProbeResult {
  appVersion: string;
  platform: string;
  arch: string;
  electronVersion: string;
  nodeVersion: string;
  proxySummary: string;
  tools: RuntimeToolProbeItem[];
}

export interface StorageBreakdownResult {
  dataDir: string;
  databaseBytes: number;
  loomBytes: number;
  cacheAndDraftsBytes: number;
  backupsBytes: number;
  totalBytes: number;
  sessionCount: number;
  loomSessionCount?: number;
  backupSessionsByProject?: Record<string, { all: number; loom: number }>;
  scheduledRunCount: number;
  autoBackupCount: number;
  lastAutoBackupAt: string | null;
  autoBackupDir?: string;
  autoBackupInAppData?: boolean;
}

export interface BudgetStatusSnapshot {
  /** Reported USD subtotal, or null when calls exist but no USD amount was supplied. */
  todayUsd: number | null;
  monthUsd: number | null;
  todayUnverified?: number;
  monthUnverified?: number;
  /** Only applies to new automatic Loom requests, independently of a known overspend. */
  loomBudgetGap?: "daily" | "monthly";
  dailyLimitUsd: number | null;
  monthlyLimitUsd: number | null;
  dailyExceeded: boolean;
  monthlyExceeded: boolean;
  pauseBackgroundOnLimit: boolean;
  allowUnpricedBackground?: boolean;
}

export interface CliOverrideConfig {
  cliPath?: string;
  installDir?: string;
  launchCommand?: string;
  launchArgs?: string[];
  addedByUser?: boolean;
  label?: string;
  vendor?: string;
  protocol?: "acp-native" | "acp-adapter";
  catalogSource?: "curated" | "acp_registry";
  website?: string;
  iconUrl?: string;
  description?: string;
  binaryCmd?: string;
  npxPackage?: string;
  uvxPackage?: string;
}

export interface AppPreferences {
  theme: ThemePreference;
  contentFontSize: number;
  codeFontSize: number;
  enterKeyMode: EnterKeyMode;
  defaultProviderId: ProviderId | null;
  defaultModelId: string | null;
  defaultThoughtLevel: string | null;
  codexSessionIsolation?: boolean;
  defaultModesByProvider?: Record<string, string>;
  loomEnabled?: boolean;
  defaultLoomReferenceEnabled?: boolean;
  /** No inherited route until a model is explicitly selected. */
  loomBackgroundDeferred?: boolean;
  loomBackgroundProviderId?: ProviderId | null;
  loomBackgroundModelId?: string | null;
  loomBackgroundThoughtLevel?: string | null;
  loomLightProviderId?: ProviderId | null;
  loomLightModelId?: string | null;
  loomLightThoughtLevel?: string | null;
  /** Global privacy mode switch (defaults to true). When false, all turns use regular models without masking/blocking. */
  privacyModeEnabled?: boolean;
  /** Optional dedicated model for privacy-flagged chat turns (local, enterprise server, or any API/ACP model). */
  privacyProviderId?: ProviderId | null;
  privacyModelId?: string | null;
  privacyThoughtLevel?: string | null;
  /** Optional Loomi-specific privacy model override; null/undefined inherits the global privacy model. */
  loomPrivacyProviderId?: ProviderId | null;
  loomPrivacyModelId?: string | null;
  loomPrivacyThoughtLevel?: string | null;
  summaryProviderId?: ProviderId | null;
  summaryModelId?: string | null;
  closeBehavior: CloseWindowBehavior;
  openAtLogin: boolean;
  notifications: NotificationSettings;
  cliOverrides: Record<string, CliOverrideConfig>;
  hiddenCliProviders: string[];
  cliInstallDir: string | null;
  globalShortcut?: string | null;
  quietHours?: QuietHoursConfig;
  networkProxy?: NetworkProxyConfig;
  agent?: AgentRuntimeConfig;
  agentRuntime?: import("./AgentRuntimeTypes.js").AgentRuntimePreferences;
  runtimeEnv?: RuntimeEnvConfig;
  autoBackup?: AutoBackupConfig;
  budget?: UsageBudgetConfig;
  loomCadence?: LoomAutoCadenceConfig;
  speech?: import("./SpeechTypes.js").SpeechPreferences;
  loomiAppearance?: import("./LoomiTypes.js").LoomiAppearanceConfig;
  promptTemplates?: import("./PromptTemplates.js").PromptTemplateItem[];
  promptTemplatesCustomized?: boolean;
  egressPiiShield?: boolean;
  projectReadOnlyMounts?: Record<string, string[]>;
  modelRouting?: ModelRoutingConfig;
  loomiImportExternalSelection?: boolean;
  locale?: import("./I18n.js").LocalePreference;
  onboardingCompleted?: boolean;
}

export interface ModelRoutingConfig {
  lightProfileId?: string;
  lightModelId?: string;
  visionFallbackProfileId?: string;
  visionFallbackModelId?: string;
  fallbackChain?: Array<{ profileId: string; modelId: string }>;
}

export interface ChatTurnFlags {
  replay?: import("./Replication.js").ReplaySelection;
  /** Explicitly marks this turn as privacy-sensitive (Layer 3 user signal). */
  privacyProtected?: boolean;
}

export interface AppUpdaterStatus {
  state: "idle" | "checking" | "available" | "up_to_date" | "downloading" | "downloaded" | "error";
  currentVersion: string;
  availableVersion?: string;
  releaseDate?: string;
  notes?: string;
  downloadedPath?: string;
  checkedAt?: string;
  error?: string;
}

export type AppPreferencesPatch = Partial<
  Omit<
    AppPreferences,
    | "notifications"
    | "cliOverrides"
    | "quietHours"
    | "networkProxy"
    | "defaultModesByProvider"
    | "agent"
    | "agentRuntime"
    | "runtimeEnv"
    | "autoBackup"
    | "budget"
    | "loomCadence"
    | "speech"
    | "loomiAppearance"
  >
> & {
  notifications?: Partial<NotificationSettings>;
  cliOverrides?: Record<string, CliOverrideConfig | null>;
  quietHours?: Partial<QuietHoursConfig>;
  networkProxy?: Partial<NetworkProxyConfig>;
  defaultModesByProvider?: Record<string, string | null>;
  agent?: Partial<AgentRuntimeConfig>;
  agentRuntime?: Partial<import("./AgentRuntimeTypes.js").AgentRuntimePreferences>;
  runtimeEnv?: Partial<RuntimeEnvConfig>;
  autoBackup?: Partial<AutoBackupConfig>;
  budget?: Partial<UsageBudgetConfig>;
  loomCadence?: Partial<LoomAutoCadenceConfig>;
  speech?: Partial<import("./SpeechTypes.js").SpeechPreferences>;
  loomiAppearance?: Partial<import("./LoomiTypes.js").LoomiAppearanceConfig>;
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

export interface SpreadsheetSearchLocation {
  kind: "spreadsheet";
  sheet: string;
  row: number;
  column: number;
}

export type SearchLocation =
  | SpreadsheetSearchLocation
  | { kind: "pdf"; page: number; quote?: string }
  | { kind: "word"; block: number; paragraph?: boolean }
  | { kind: "ppt"; slide: number; blockId?: string }
  | { kind: "mindmap"; nodeId: string }
  | { kind: "audio"; seconds: number }
  | { kind: "line"; line: number; column: number; length?: number };

export interface GlobalSearchItem {
  location?: SearchLocation;
  /** An in-memory, versioned jump target. Never a workspace path. */
  anchorId?: string;
  id: string;
  kind: "session" | "message" | "file" | "loom_note" | "todo" | "quick_inbox";
  title: string;
  subtitle: string;
  targetId: string;
  path?: string;
  projectId?: string;
  sessionId?: string;
  snippet?: string;
  domainScope?: "work" | "personal";
  turnId?: string;
  cardId?: string;
  workId?: string;
  productId?: string;
  productKind?: string;
  productTitle?: string;
  createdAt?: number;
}

export interface MessageRecord {
  id: string;
  originMessageId?: string;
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
  lifecycleOwned?: boolean;
  cua?: {
    targetApp?: string;
    highRisk?: boolean;
  };
}

export interface ElicitationEnumOption {
  value: string;
  label: string;
  description?: string;
}

export interface ElicitationFieldSpec {
  name: string;
  type: "string" | "number" | "integer" | "boolean" | "array";
  title: string;
  description?: string;
  required: boolean;
  secret?: boolean;
  format?: "email" | "uri" | "date" | "date-time";
  defaultValue?: string | number | boolean | string[];
  options?: ElicitationEnumOption[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

export type ElicitationContentValue = string | number | boolean | string[];

export interface ElicitationRequestPayload {
  requestId: string;
  sessionId: string;
  mode: "form" | "url";
  title: string;
  message: string;
  description?: string;
  toolCallId?: string | null;
  sourceLabel?: string;
  fields?: ElicitationFieldSpec[];
  url?: string;
  elicitationId?: string;
}

export interface ElicitationDecisionPayload {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, ElicitationContentValue> | null;
}
