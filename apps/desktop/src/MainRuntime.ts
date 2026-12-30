import { randomUUID } from "node:crypto";
import type { FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { app, type BrowserWindow, type Tray } from "electron";
import {
  type AcpGatewaySession,
  type AcpSteerStrategy,
  EndpointCircuitBreaker,
  type TurnInbox,
  expandSearchBinDirs,
} from "@veloom/acp-gateway";
import { toUnpackedAsarPath } from "@veloom/shared/AsarPath.js";
import { BoundedLruMap, BoundedLruSet } from "@veloom/shared/LlmResilience.js";
export { BoundedLruMap, BoundedLruSet };
import { type ConfigStore, DEFAULT_APP_PREFERENCES } from "@veloom/config-store";
import type { DocumentScope } from "@veloom/shared/DocumentReader.js";
import type {
  AppPreferences,
  CliProbeResult,
  ElicitationDecisionPayload,
  ProviderConfigState,
  ProviderId,
  SkillInfo,
  TimelineBlock,
  ToolCallItem,
  TurnInboxItem,
  TurnStage,
  UsageInfo,
} from "@veloom/shared";
import type { BuiltinToolSuiteId } from "./BuiltinToolCatalog.js";
import { invalidateProviderLaunchCache } from "./AcpProviderLaunchRegistry.js";
import { CliAgentAuthManager } from "./CliAgentAuth.js";
import { CliAgentInstaller } from "./CliAgentInstaller.js";
import type { TurnScreenshotBudget } from "./CliToolMediaStore.js";
import type { VeloomDatabase } from "./Database.js";
import {
  buildCliSpawnEnv,
  clearTurnPermissions,
  closeLiveSession,
  electronFetch,
  engineSpawnEnv,
  execFileAsync,
  naturalFileCollator,
} from "./MainRuntimeEnv.js";
import { MailOAuthCredentialManager } from "./MailOAuth.js";
import { broadcastWorkbenchEvent, sendEvent } from "./MainRuntimeWorkspace.js";
import { platformAdapter } from "./PlatformAdapter.js";
import type { PluginAuthWindowManager } from "./PluginAuthWindow.js";
import { PluginIconCache } from "./PluginIconCache.js";
import { TerminalSessionManager } from "./ProjectDevtools.js";
import { ProviderConfigCache } from "./ProviderConfigCache.js";
import type { TaskScheduler } from "./Scheduler.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { validateCliProbeRequest } from "./SecurityRules.js";
import { disposeAllSessionMcpPools } from "./SessionMcpPool.js";
import type { SessionRecoveryManager } from "./SessionRecovery.js";
import type { SessionWorkflowManager } from "./SessionWorkflowState.js";
import type { JobRegistry } from "./JobRegistry.js";
import type { SidechatService } from "./SidechatService.js";
import type { AgentTeamBoard } from "./AgentTeamBoard.js";
import type { CrossSessionDispatchGuard } from "./CrossSessionTools.js";
import type { GoalDriver } from "./GoalDriver.js";
import type { SubagentService } from "./SubagentService.js";
import { getOrCreateTurnInbox, initAgentRuntimeServices } from "./MainRuntimeAgent.js";
import type { BrowserBridge } from "./BrowserBridge.js";
import type { PortableRuntimeService } from "./PortableRuntimeService.js";
import type { SpeechService } from "./SpeechService.js";
import { disposeLoomiSessionPool } from "./LoomiSessionPool.js";
import { WebSearchSessionGrantRegistry } from "./WebSearchPolicy.js";
import type { WorkbenchWindowHub } from "./WorkbenchWindowHub.js";

export { extractAcpPromptUsage } from "./AcpPromptUsage.js";
export {
  buildCliSpawnEnv,
  clearTurnPermissions,
  closeLiveSession,
  electronFetch,
  engineSpawnEnv,
  execFileAsync,
  getOrCreateTurnInbox,
  naturalFileCollator,
};
export * from "./MainRuntimeSystem.js";
export * from "./MainRuntimeWorkspace.js";

export const RUNTIME_LRU_LIMITS = {
  selectedExternalPaths: 512,
  authorizedChatLocalPaths: 1024,
  knownDraftIds: 2048,
  autoTitleEligibleSessions: 512,
  sessionRevisions: 4096,
} as const;

export interface LiveSessionForegroundHooks {
  verify: () => Promise<void>;
  loom: import("@veloom/shared/LoomTools").LoomToolCall;
  present?: (args: unknown) => Promise<{ ok: boolean; outputText: string; isError?: boolean }>;
  settings?: (args: unknown) => Promise<{ ok: boolean; outputText: string; isError?: boolean }>;
}

export interface LiveSessionEntry {
  authorizationFile?: string;
  activeAuthorizedPaths?: ReadonlySet<string>;
  activeTurnSkills?: readonly SkillInfo[];
  activeDocumentScopes?: ReadonlyMap<string, DocumentScope>;
  activeEventSessionId?: string;
  foregroundHooks?: LiveSessionForegroundHooks;
  materialReply?: string;
  mcpHeaderKey: string;
  launchFingerprint: string;
  effectiveLaunchSignature: string;
  providerId: ProviderId;
  providerLabel: string;
  projectPath: string;
  client: AcpGatewaySession;
  configState: ProviderConfigState;
  steerStrategy?: AcpSteerStrategy;
  activeSteerHandler?: (item: TurnInboxItem) => Promise<"handled" | "fallback_interrupt">;
  activeCheckpointRecorder?: { captureBeforeWrite: (filePath: string) => Promise<void> };
  inTurn: boolean;
  pendingCloseAfterTurn?: boolean;
  loomInjected: boolean;
  handoffInjected: boolean;
  requestedForegroundMode?: string | null;
  customInstructionsInjected: boolean;
  workspaceInstructionsHash?: string;
  workbenchGuideHash?: string;
  approvedPermissionKeys: Set<string>;
  nativeCommands: Set<string>;
  connectorTurn?: AbortController;
  mcpRelayAlive?: () => boolean;
  closeSessionBridges?: () => Promise<void>;
  currentBlocks: TimelineBlock[];
  turnWrittenFiles: Set<string>;
  mediaWorkQueue: Promise<void>;
  turnScreenshotBudget: TurnScreenshotBudget;
  lastStageKey: string | null;
  lastTurnUsage: UsageInfo | null;
}

export interface ActiveFileWatcher {
  watcher: FSWatcher;
  filePath: string;
  refCount: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface MainRuntime {
  readonly appRoot: string;
  readonly canvasRuntimeId: string;
  readonly dataDir: string;
  readonly canvasRuntimeDir: string;
  readonly dbPath: string;
  readonly draftsDir: string;
  readonly legacyDraftsFile: string;
  readonly workspaceMcpScript: string;
  readonly bundledPluginsDir: string;
  readonly selectedExternalPaths: Set<string>;
  readonly authorizedChatLocalPaths: Set<string>;
  readonly knownDraftIds: Set<string>;
  readonly resolvingDrafts: Set<string>;
  readonly liveSessions: Map<string, LiveSessionEntry>;
  readonly loomiStreams?: Map<string, (event: import("@veloom/shared/Types.js").StreamEvent) => void>;
  readonly activeTurns: Map<string, AbortController>;
  readonly steerInterruptSessions?: Set<string>;
  readonly turnInboxes: Map<string, TurnInbox>;
  readonly sessionRecovery: SessionRecoveryManager;
  readonly sessionWorkflows: SessionWorkflowManager;
  readonly jobRegistry: JobRegistry;
  readonly sidechatService: SidechatService;
  readonly subagents: SubagentService;
  readonly teamBoard: AgentTeamBoard;
  readonly goalDriver: GoalDriver;
  readonly crossSessionGuard: CrossSessionDispatchGuard;
  readonly mcpLoadedTools: Map<string, Map<string, Set<string>>>;
  readonly activatedBuiltinToolSuites?: BoundedLruMap<string, Set<BuiltinToolSuiteId>>;
  wakeIdleSessionFromJob?: (sessionId: string) => void;
  dispatchIdleSessionTurn?: (sessionId: string) => void;
  runSidechatAcpPrompt?: (
    params: import("./SidechatService.js").SidechatAcpRunnerParams
  ) => Promise<{ stopReason: string }>;
  runSubagentDirect?: (
    params: import("./SubagentService.js").SubagentDirectRunParams
  ) => Promise<{ text: string; stopReason: string }>;
  runSubagentAcp?: (
    params: import("./SubagentService.js").SubagentAcpRunParams
  ) => Promise<{ text: string; stopReason: string; modelId?: string }>;
  readonly apiSessionApprovedPermissions: Map<string, Set<string>>;
  readonly webSearchGrants: WebSearchSessionGrantRegistry;
  readonly mailOAuth: MailOAuthCredentialManager;
  readonly pendingPermissions: Map<
    string,
    { sessionId: string; lifecycleOwned?: boolean; resolve: (optionId: string | null) => void }
  >;
  readonly pendingElicitations: Map<
    string,
    { sessionId: string; elicitationId?: string; resolve: (decision: ElicitationDecisionPayload) => void }
  >;
  readonly providerConfigCache: ProviderConfigCache;
  readonly sessionConfigUpdates: Map<string, Promise<unknown>>;
  readonly autoTitleEligibleSessions: Set<string>;
  readonly terminalManager: TerminalSessionManager;
  readonly cliAgentInstaller: CliAgentInstaller;
  readonly cliAgentAuth: CliAgentAuthManager;
  readonly pluginIconCache: PluginIconCache;
  readonly llmCircuitBreaker: EndpointCircuitBreaker;
  readonly backgroundLlmCircuitBreaker: EndpointCircuitBreaker;
  mainWindow: BrowserWindow | null;
  loomiPopup: BrowserWindow | null;
  workbenchHub: WorkbenchWindowHub | null;
  pickingLoomiFile: boolean;
  loomiPopupPinned: boolean;
  loomiPopupRecording: boolean;
  activeProjectId: string | null;
  pluginAuthManager: PluginAuthWindowManager | null;
  tray: Tray | null;
  refreshTray?: () => void;
  toggleLoomiPopup?: () => void;
  clearLoomiExternalSelection?: () => void;
  openLoomiTarget?: (target?: {
    cardId?: string;
    workId?: string;
    productId?: string;
    openScope?: boolean;
  }) => void;
  /** Set only while a valid independent service owns the single instance. */
  openInteractive?: () => Promise<void>;
  openBrief?: () => void;
  onComputerUseTurnEnded?: (sessionId: string) => void;
  flushAgentRuntimeState?: () => Promise<void>;
  isQuitting: boolean;
  shutdown: Promise<void> | null;
  shutdownComplete: boolean;
  db: VeloomDatabase;
  configStore: ConfigStore;
  scheduler: TaskScheduler;
  loomCore: import("./DesktopLoom.js").DesktopLoom;
  speechService: SpeechService;
  portableRuntimeService: PortableRuntimeService;
  browserBridge: BrowserBridge;
  canvasUpdates: Promise<void>;
  activeFileWatcher: ActiveFileWatcher | null;
  fileWatchers: Map<string, ActiveFileWatcher>;
  liveSessionRevision: number;
  sessionRevisions: Map<string, number>;
  deferredSessionReloads: Set<string>;
  extensionConnections: AbortController;
  cachedPreferences: AppPreferences;
}

export function createMainRuntime(appRoot: string): MainRuntime {
  const canvasRuntimeId = randomUUID();
  const dataDir = join(app.getPath("userData"), "veloom-data");
  const rt: MainRuntime = {
    appRoot,
    canvasRuntimeId,
    dataDir,
    canvasRuntimeDir: join(dataDir, "canvas-runs", canvasRuntimeId),
    dbPath: join(dataDir, "veloom.sqlite"),
    draftsDir: join(dataDir, "drafts"),
    legacyDraftsFile: join(dataDir, "pending-drafts.json"),
    workspaceMcpScript: join(appRoot, "dist", "workspace-mcp", "server.js"),
    bundledPluginsDir: toUnpackedAsarPath(join(appRoot, "plugins")),
    selectedExternalPaths: new BoundedLruSet<string>(RUNTIME_LRU_LIMITS.selectedExternalPaths),
    authorizedChatLocalPaths: new BoundedLruSet<string>(RUNTIME_LRU_LIMITS.authorizedChatLocalPaths),
    knownDraftIds: new BoundedLruSet<string>(RUNTIME_LRU_LIMITS.knownDraftIds),
    resolvingDrafts: new Set<string>(),
    liveSessions: new Map(),
    loomiStreams: new Map(),
    activeTurns: new Map(),
    steerInterruptSessions: new Set(),
    turnInboxes: new Map(),
    sessionRecovery: undefined as unknown as SessionRecoveryManager,
    sessionWorkflows: undefined as unknown as SessionWorkflowManager,
    jobRegistry: undefined as unknown as JobRegistry,
    sidechatService: undefined as unknown as SidechatService,
    subagents: undefined as unknown as SubagentService,
    teamBoard: undefined as unknown as AgentTeamBoard,
    goalDriver: undefined as unknown as GoalDriver,
    crossSessionGuard: undefined as unknown as CrossSessionDispatchGuard,
    mcpLoadedTools: new Map<string, Map<string, Set<string>>>(),
    activatedBuiltinToolSuites: new BoundedLruMap<string, Set<BuiltinToolSuiteId>>(
      RUNTIME_LRU_LIMITS.sessionRevisions
    ),
    apiSessionApprovedPermissions: new Map<string, Set<string>>(),
    webSearchGrants: new WebSearchSessionGrantRegistry(),
    mailOAuth: undefined as unknown as MailOAuthCredentialManager,
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    providerConfigCache: new ProviderConfigCache(),
    sessionConfigUpdates: new Map(),
    autoTitleEligibleSessions: new BoundedLruSet<string>(RUNTIME_LRU_LIMITS.autoTitleEligibleSessions),
    terminalManager: null as unknown as TerminalSessionManager,
    cliAgentInstaller: null as unknown as CliAgentInstaller,
    cliAgentAuth: null as unknown as CliAgentAuthManager,
    pluginIconCache: new PluginIconCache({
      cacheDir: join(dataDir, "plugin-icons"),
      fetchImpl: electronFetch,
    }),
    llmCircuitBreaker: new EndpointCircuitBreaker({ failureThreshold: 5, cooldownMs: 30_000 }),
    backgroundLlmCircuitBreaker: new EndpointCircuitBreaker({ failureThreshold: 5, cooldownMs: 30_000 }),
    mainWindow: null,
    loomiPopup: null,
    workbenchHub: null,
    pickingLoomiFile: false,
    loomiPopupPinned: false,
    loomiPopupRecording: false,
    activeProjectId: null,
    pluginAuthManager: null,
    tray: null,
    isQuitting: false,
    shutdown: null,
    shutdownComplete: false,
    db: undefined as unknown as VeloomDatabase,
    configStore: undefined as unknown as ConfigStore,
    scheduler: undefined as unknown as TaskScheduler,
    loomCore: undefined as unknown as MainRuntime["loomCore"],
    speechService: undefined as unknown as SpeechService,
    portableRuntimeService: undefined as unknown as PortableRuntimeService,
    browserBridge: undefined as unknown as BrowserBridge,
    canvasUpdates: Promise.resolve(),
    activeFileWatcher: null,
    fileWatchers: new Map<string, ActiveFileWatcher>(),
    liveSessionRevision: 0,
    sessionRevisions: new BoundedLruMap<string, number>(RUNTIME_LRU_LIMITS.sessionRevisions),
    deferredSessionReloads: new Set<string>(),
    extensionConnections: new AbortController(),
    cachedPreferences: DEFAULT_APP_PREFERENCES,
  };
  (rt as { mailOAuth: MailOAuthCredentialManager }).mailOAuth = new MailOAuthCredentialManager(
    {
      listMailAccountsWithSecrets: () => rt.configStore.listMailAccountsWithSecrets(),
      upsertMailAccount: (input) => rt.configStore.upsertMailAccount(input),
      updateMailOAuthTokens: (id, patch) => rt.configStore.updateMailOAuthTokens(id, patch),
    },
    electronFetch
  );
  (rt as { terminalManager: TerminalSessionManager }).terminalManager = new TerminalSessionManager(
    (event, ownerWindowId) => {
      const owner = ownerWindowId ?? rt.terminalManager?.getOwner(event.id);
      const targets = owner
        ? [owner as import("@veloom/shared/WorkbenchWindowTypes.js").WorkbenchWindowId]
        : ["main" as const];
      broadcastWorkbenchEvent(rt, "veloom:terminal:event", event, undefined, targets);
    }
  );
  (rt as { cliAgentInstaller: CliAgentInstaller }).cliAgentInstaller = new CliAgentInstaller(
    rt,
    (event) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:providers:cliInstallEvent", event);
    },
    electronFetch
  );
  (rt as { cliAgentAuth: CliAgentAuthManager }).cliAgentAuth = new CliAgentAuthManager(
    rt,
    (event) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:providers:cliAuthEvent", event);
    },
    async () => {
      const { detectDesktopAcpProviders } = await import("./MainIpcCliAgents.js");
      return detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: false, includeAuthStatus: false });
    }
  );
  initAgentRuntimeServices(rt, dataDir);
  return rt;
}

export function resolveElicitationByProtocolId(
  rt: MainRuntime,
  sessionId: string,
  elicitationId: string
): void {
  for (const [id, pending] of rt.pendingElicitations) {
    if (pending.sessionId !== sessionId || pending.elicitationId !== elicitationId) continue;
    rt.pendingElicitations.delete(id);
    pending.resolve({ action: "accept" });
    sendEvent(rt, { type: "elicitation_resolved", sessionId, requestId: id });
  }
}

export function emitStage(
  rt: MainRuntime,
  sessionId: string,
  entry: LiveSessionEntry | null,
  stage: TurnStage,
  label: string
): void {
  const key = `${stage}:${label}`;
  if (entry && entry.lastStageKey === key) return;
  if (entry) entry.lastStageKey = key;
  sendEvent(rt, { type: "turn_stage", sessionId, stage, label });
}

export function findActiveRunningTool(blocks: TimelineBlock[]): ToolCallItem | null {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const b = blocks[i];
    if (b.type === "tool" && (b.tool.status === "in_progress" || b.tool.status === "pending")) {
      return b.tool;
    }
  }
  return null;
}

export function emptyProviderConfig(providerId: ProviderId): ProviderConfigState {
  return {
    providerId,
    modelConfigId: null,
    currentModelId: null,
    models: [],
    thoughtConfigId: null,
    currentThoughtLevel: null,
    thoughtLevels: [],
    modeConfigId: null,
    modeSource: null,
    currentModeId: null,
    modes: [],
    commands: [],
  };
}

export function bumpSessionRevision(rt: MainRuntime, sessionId: string): number {
  const next = (rt.sessionRevisions.get(sessionId) ?? 0) + 1;
  rt.sessionRevisions.set(sessionId, next);
  return next;
}

export function invalidateTaskApprovals(rt: MainRuntime, preserveDirect = false): void {
  rt.liveSessionRevision++;
  rt.webSearchGrants?.invalidateAll();
  if (!preserveDirect) rt.apiSessionApprovedPermissions?.clear();
  for (const entry of rt.liveSessions.values()) entry.approvedPermissionKeys?.clear();
  const waiting = new Set(Array.from(rt.pendingPermissions?.values() ?? [], (p) => p.sessionId));
  for (const item of rt.pendingElicitations?.values() ?? []) waiting.add(item.sessionId);
  for (const id of waiting) clearTurnPermissions(rt, id, { includeLifecycleOwned: true });
}

export function invalidateSessionApprovals(rt: MainRuntime, sessionId: string): void {
  bumpSessionRevision(rt, sessionId);
  rt.webSearchGrants?.revokeSession(sessionId);
  rt.apiSessionApprovedPermissions.delete(sessionId);
  rt.liveSessions.get(sessionId)?.approvedPermissionKeys.clear();
  clearTurnPermissions(rt, sessionId, { includeLifecycleOwned: true });
}

export async function closeAllLiveSessions(
  rt: MainRuntime,
  options?: { preserveActiveTurns?: boolean; preserveDirect?: boolean }
): Promise<void> {
  invalidateTaskApprovals(rt, options?.preserveDirect);
  invalidateProviderLaunchCache();
  const preserveActive = options?.preserveActiveTurns === true;
  if (!preserveActive) {
    await disposeLoomiSessionPool(rt).catch(() => {});
  }
  await Promise.all(
    [...rt.liveSessions.keys()].map((id) => {
      if (preserveActive && rt.activeTurns.has(id)) {
        rt.deferredSessionReloads.add(id);
        return Promise.resolve();
      }
      clearTurnPermissions(rt, id);
      return closeLiveSession(rt, id);
    })
  );
}

export async function revokeExtensionConnections(
  rt: MainRuntime,
  options?: { preserveActiveTurns?: boolean; preserveDirect?: boolean }
): Promise<void> {
  rt.webSearchGrants?.invalidateAll();
  rt.extensionConnections.abort(new Error("插件或 MCP 授权已变更，请重新运行以加载当前配置"));
  rt.extensionConnections = new AbortController();
  await disposeAllSessionMcpPools().catch(() => {});
  await closeAllLiveSessions(rt, options);
}

const WIN_CMD_META_RE = /[\r\n\0&|<>^%!"]/;

export function buildNormalizedPathEnv(
  baseEnv: NodeJS.ProcessEnv,
  prependDirs: readonly string[],
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const isWin = platform === "win32";
  const sep = isWin ? ";" : ":";
  const out: NodeJS.ProcessEnv = {};
  const existing: string[] = [];
  let pathKey = isWin ? "Path" : "PATH";
  for (const [key, value] of Object.entries(baseEnv)) {
    if (isWin ? key.toLowerCase() === "path" : key === "PATH") {
      if (isWin && key !== "PATH") pathKey = key;
      if (typeof value === "string" && value.trim()) existing.push(value);
      continue;
    }
    out[key] = value;
  }
  out[pathKey] = Array.from(
    new Set([...prependDirs.filter(Boolean), ...existing.flatMap((v) => v.split(sep)).filter(Boolean)])
  ).join(sep);
  return out;
}

export function buildProbeExecSpec(
  cliPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): { file: string; args: string[] } | null {
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(cliPath)) return { file: cliPath, args: [...args] };
  if (WIN_CMD_META_RE.test(cliPath) || args.some((arg) => WIN_CMD_META_RE.test(arg))) return null;
  return { file: env.ComSpec || env.COMSPEC || "cmd.exe", args: ["/d", "/c", cliPath, ...args] };
}

export async function probeLocalCliCommand(
  command: string,
  versionArgs: string[] = ["--version"],
  extraSearchDirs: string[] = []
): Promise<CliProbeResult> {
  const checked = validateCliProbeRequest(command, versionArgs);
  if (!checked.ok) {
    return {
      command: (command ?? "").trim(),
      installed: false,
      cliPath: null,
      version: null,
      error: checked.error,
    };
  }
  const { command: clean, versionArgs: args } = checked;
  const extraPaths = Array.from(
    new Set([...expandSearchBinDirs(extraSearchDirs), ...platformAdapter.extraSystemBinDirs()])
  );
  const env = buildNormalizedPathEnv(process.env, extraPaths);
  const isFile = (p: string) =>
    stat(p)
      .then((s) => s.isFile())
      .catch(() => false);

  let cliPath: string | null = null;
  if (isAbsolute(clean)) {
    if (await isFile(clean)) cliPath = clean;
  } else {
    try {
      const { stdout } = await execFileAsync(platformAdapter.whichCommand, [clean], {
        env,
        timeout: 4000,
        windowsHide: true,
      });
      const lines = stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      cliPath =
        (platformAdapter.isWindows
          ? lines.find((line) => /\.(?:exe|cmd|bat|com)$/i.test(line))
          : undefined) ??
        lines[0] ??
        null;
    } catch {
      const names = platformAdapter.executableCandidates(clean);
      outer: for (const dir of extraPaths) {
        for (const name of names) {
          const candidate = join(dir, name);
          if (await isFile(candidate)) {
            cliPath = candidate;
            break outer;
          }
        }
      }
    }
  }

  if (!cliPath) {
    return {
      command: clean,
      installed: false,
      cliPath: null,
      version: null,
      error: `本机未检测到命令 ${clean}`,
    };
  }
  let version: string | null = null;
  const spec = buildProbeExecSpec(cliPath, args, env);
  if (spec) {
    try {
      const { stdout, stderr } = await execFileAsync(spec.file, spec.args, {
        env,
        timeout: 4000,
        windowsHide: true,
      });
      version = ((stdout || stderr || "").trim().split(/\r?\n/)[0] ?? "").slice(0, 80) || null;
    } catch {
      version = null;
    }
  }
  return { command: clean, installed: true, cliPath, version };
}
