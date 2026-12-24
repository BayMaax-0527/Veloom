import { randomUUID } from "node:crypto";
import type { FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { app, type BrowserWindow, type Tray } from "electron";
import {
  type AcpGatewaySession,
  EndpointCircuitBreaker,
  TurnInbox,
  expandSearchBinDirs,
} from "@veloom/acp-gateway";
import { type ConfigStore, DEFAULT_APP_PREFERENCES } from "../../../packages/config-store/src/Store.js";
import type { DocumentScope } from "../../../packages/shared/src/DocumentReader.js";
import type {
  AppPreferences,
  CliProbeResult,
  ElicitationDecisionPayload,
  ProviderConfigState,
  ProviderId,
  TimelineBlock,
  ToolCallItem,
  TurnStage,
  UsageInfo,
} from "../../../packages/shared/src/Types.js";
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
import { sendEvent } from "./MainRuntimeWorkspace.js";
import { platformAdapter } from "./PlatformAdapter.js";
import type { PluginAuthWindowManager } from "./PluginAuthWindow.js";
import { PluginIconCache } from "./PluginIconCache.js";
import { TerminalSessionManager } from "./ProjectDevtools.js";
import { ProviderConfigCache } from "./ProviderConfigCache.js";
import type { TaskScheduler } from "./Scheduler.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { validateCliProbeRequest } from "./SecurityRules.js";
import { disposeAllSessionMcpPools } from "./SessionMcpPool.js";
import { SessionRecoveryManager } from "./SessionRecovery.js";
import { SessionWorkflowManager } from "./SessionWorkflowState.js";
import { JobRegistry } from "./JobRegistry.js";
import { SidechatService } from "./SidechatService.js";
import { AgentTeamBoard } from "./AgentTeamBoard.js";
import { GoalDriver } from "./GoalDriver.js";
import { SubagentService } from "./SubagentService.js";
import type { SpeechService } from "./SpeechService.js";
import { disposeLoomiSessionPool } from "./LoomiSessionPool.js";
import { WebSearchSessionGrantRegistry } from "./WebSearchPolicy.js";

export { extractAcpPromptUsage } from "./AcpPromptUsage.js";
export {
  buildCliSpawnEnv,
  clearTurnPermissions,
  closeLiveSession,
  electronFetch,
  engineSpawnEnv,
  execFileAsync,
  naturalFileCollator,
};
export {
  applyPreferencesSideEffects,
  applyServicePreferences,
  createElectronSecretCodec,
  prepareGlobalShortcut,
  setLoomiShortcutHandler,
  showDesktopNotification,
  syncGlobalShortcut,
  testNetworkProxy,
  unregisterGlobalShortcuts,
} from "./MainRuntimeSystem.js";
export {
  assertInsideProject,
  draftProjectRoot,
  markAppWritten,
  notifyLoom2Updated,
  readDraftsFromDisk,
  registeredRoot,
  resolveCanvasDraft,
  sendEvent,
  stopActiveFileWatcher,
  syncNewDraftsFromDisk,
  unwatchProjectFile,
  watchProjectFile,
} from "./MainRuntimeWorkspace.js";

export interface LiveSessionEntry {
  authorizationFile?: string;
  activeDocumentScopes?: ReadonlyMap<string, DocumentScope>;
  activeEventSessionId?: string;
  foregroundHooks?: {
    verify: () => Promise<void>;
    loom: import("@veloom/shared/LoomTools").LoomToolCall;
  };
  materialReply?: string;
  mcpHeaderKey: string;
  launchFingerprint: string;
  effectiveLaunchSignature: string;
  providerId: ProviderId;
  providerLabel: string;
  projectPath: string;
  client: AcpGatewaySession;
  configState: ProviderConfigState;
  inTurn: boolean;
  pendingCloseAfterTurn?: boolean;
  loomInjected: boolean;
  handoffInjected: boolean;
  requestedForegroundMode?: string | null;
  customInstructionsInjected: boolean;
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
  readonly turnInboxes: Map<string, TurnInbox>;
  readonly sessionRecovery: SessionRecoveryManager;
  readonly sessionWorkflows: SessionWorkflowManager;
  readonly jobRegistry: JobRegistry;
  readonly sidechatService: SidechatService;
  readonly subagents: SubagentService;
  readonly teamBoard: AgentTeamBoard;
  readonly goalDriver: GoalDriver;
  readonly mcpLoadedTools: Map<string, Map<string, Set<string>>>;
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
  readonly pendingPermissions: Map<string, { sessionId: string; resolve: (optionId: string | null) => void }>;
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
  mainWindow: BrowserWindow | null;
  loomiPopup: BrowserWindow | null;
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
  isQuitting: boolean;
  shutdown: Promise<void> | null;
  shutdownComplete: boolean;
  db: VeloomDatabase;
  configStore: ConfigStore;
  scheduler: TaskScheduler;
  loomCore: import("./DesktopLoom.js").DesktopLoom;
  speechService: SpeechService;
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
    bundledPluginsDir: join(appRoot, "plugins"),
    selectedExternalPaths: new Set<string>(),
    authorizedChatLocalPaths: new Set<string>(),
    knownDraftIds: new Set<string>(),
    resolvingDrafts: new Set<string>(),
    liveSessions: new Map<string, LiveSessionEntry>(),
    loomiStreams: new Map(),
    activeTurns: new Map<string, AbortController>(),
    turnInboxes: new Map<string, TurnInbox>(),
    sessionRecovery: undefined as unknown as SessionRecoveryManager,
    sessionWorkflows: undefined as unknown as SessionWorkflowManager,
    jobRegistry: undefined as unknown as JobRegistry,
    sidechatService: undefined as unknown as SidechatService,
    subagents: undefined as unknown as SubagentService,
    teamBoard: undefined as unknown as AgentTeamBoard,
    goalDriver: undefined as unknown as GoalDriver,
    mcpLoadedTools: new Map<string, Map<string, Set<string>>>(),
    apiSessionApprovedPermissions: new Map<string, Set<string>>(),
    webSearchGrants: new WebSearchSessionGrantRegistry(),
    mailOAuth: undefined as unknown as MailOAuthCredentialManager,
    pendingPermissions: new Map<string, { sessionId: string; resolve: (optionId: string | null) => void }>(),
    pendingElicitations: new Map<
      string,
      { sessionId: string; elicitationId?: string; resolve: (decision: ElicitationDecisionPayload) => void }
    >(),
    providerConfigCache: new ProviderConfigCache(),
    sessionConfigUpdates: new Map(),
    autoTitleEligibleSessions: new Set<string>(),
    terminalManager: null as unknown as TerminalSessionManager,
    cliAgentInstaller: null as unknown as CliAgentInstaller,
    cliAgentAuth: null as unknown as CliAgentAuthManager,
    pluginIconCache: new PluginIconCache({
      cacheDir: join(dataDir, "plugin-icons"),
      fetchImpl: electronFetch,
    }),
    llmCircuitBreaker: new EndpointCircuitBreaker({ failureThreshold: 5, cooldownMs: 30_000 }),
    mainWindow: null,
    loomiPopup: null,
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
    canvasUpdates: Promise.resolve(),
    activeFileWatcher: null,
    fileWatchers: new Map<string, ActiveFileWatcher>(),
    liveSessionRevision: 0,
    sessionRevisions: new Map<string, number>(),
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
    (event) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:terminal:event", event);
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
  (rt as { sessionRecovery: SessionRecoveryManager }).sessionRecovery = new SessionRecoveryManager({
    getDb: () => rt.db,
    onUpdated: (items) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:recoveryUpdated", { items });
    },
  });
  (rt as { sessionWorkflows: SessionWorkflowManager }).sessionWorkflows = new SessionWorkflowManager({
    getPlanMode: (sessionId) => rt.db?.getSessionPlanMode?.(sessionId) ?? false,
    setPlanMode: (sessionId, enabled) => {
      rt.db?.setSessionPlanMode?.(sessionId, enabled);
    },
    isTurnActive: (sessionId) => rt.activeTurns.has(sessionId),
    deliverLateAnswer: (sessionId, mode, text) => {
      const inbox = getOrCreateTurnInbox(rt, sessionId);
      if (mode === "steer") {
        inbox.steer(text, "question_answer");
      } else {
        inbox.followup(text, "question_answer");
      }
    },
    onWorkflowUpdated: (snapshot) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:workflowUpdated", snapshot);
    },
    onSessionStatusesUpdated: (statuses) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:sessionStatusesUpdated", statuses, {
        coalesceMs: 30,
      });
    },
  });
  (rt as { jobRegistry: JobRegistry }).jobRegistry = new JobRegistry({
    spillDir: join(dataDir, "job-spills"),
    getInbox: (sessionId) => getOrCreateTurnInbox(rt, sessionId),
    isTurnActive: (sessionId) => rt.activeTurns.has(sessionId),
    onIdleWakeup: (sessionId) => {
      if (rt.isQuitting || rt.activeTurns.has(sessionId)) return;
      rt.wakeIdleSessionFromJob?.(sessionId);
    },
    onJobsUpdated: (sessionId, jobs, urgent) => {
      sendTypedRendererEvent(
        rt.mainWindow,
        "veloom:agent:jobsUpdated",
        { sessionId, jobs },
        urgent ? undefined : { coalesceMs: 120 }
      );
    },
  });
  (rt as { sidechatService: SidechatService }).sidechatService = new SidechatService({
    getSession: (sessionId) => rt.db?.getSession(sessionId),
    getProjectPath: (projectId) => rt.db?.getProject(projectId)?.path,
    listMessages: (sessionId) => rt.db?.listMessages(sessionId) ?? [],
    listApiProfiles: () => rt.configStore?.listApiProfiles() ?? Promise.resolve([]),
    getDefaultProviderId: () => rt.cachedPreferences?.defaultProviderId ?? null,
    fetchImpl: electronFetch,
    breaker: rt.llmCircuitBreaker,
    onEvent: (event) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:sidechatEvent", event);
    },
    runAcpPrompt: async (params) => {
      if (!rt.runSidechatAcpPrompt) {
        throw new Error("ACP sidechat runner is not initialized.");
      }
      return await rt.runSidechatAcpPrompt(params);
    },
  });
  (rt as { teamBoard: AgentTeamBoard }).teamBoard = new AgentTeamBoard({
    onUpdated: (board) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:teamBoardUpdated", board);
    },
  });
  (rt as { subagents: SubagentService }).subagents = new SubagentService({
    getSession: (sessionId) => rt.db?.getSession(sessionId),
    getProject: (projectId) => rt.db?.getProject(projectId),
    listMessages: (sessionId) => rt.db?.listMessages(sessionId) ?? [],
    listApiProfiles: () => rt.configStore?.listApiProfiles() ?? Promise.resolve([]),
    getDefaultProviderId: () => rt.cachedPreferences?.defaultProviderId ?? null,
    getMaxConcurrent: () => rt.cachedPreferences?.agentRuntime?.subagentMaxConcurrent ?? 4,
    getAllowedModels: () => rt.cachedPreferences?.agentRuntime?.subagentAllowedModels,
    getInbox: (sessionId) => getOrCreateTurnInbox(rt, sessionId),
    isTurnActive: (sessionId) => rt.activeTurns.has(sessionId),
    onIdleSubagentSettled: (rootSessionId) => {
      if (rt.isQuitting || rt.activeTurns.has(rootSessionId)) return;
      if (rt.goalDriver?.hasArmedGoal(rootSessionId)) return;
      rt.dispatchIdleSessionTurn?.(rootSessionId);
    },
    onSubagentsUpdated: (payload) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:subagentsUpdated", payload);
    },
    runDirectSubagent: async (params) => {
      if (!rt.runSubagentDirect) {
        throw new Error("Direct subagent runner is not initialized.");
      }
      return await rt.runSubagentDirect(params);
    },
    runAcpSubagent: async (params) => {
      if (!rt.runSubagentAcp) {
        throw new Error("ACP subagent runner is not initialized.");
      }
      return await rt.runSubagentAcp(params);
    },
    fetchImpl: electronFetch,
    breaker: rt.llmCircuitBreaker,
  });
  (rt as { goalDriver: GoalDriver }).goalDriver = new GoalDriver({
    getPersistedGoal: (sessionId) => rt.db?.getSessionActiveGoal?.(sessionId) ?? null,
    setPersistedGoal: (sessionId, goal) => {
      rt.db?.setSessionActiveGoal?.(sessionId, goal);
    },
    sessionExists: (sessionId) => Boolean(rt.db?.getSession(sessionId)),
    getInbox: (sessionId) => getOrCreateTurnInbox(rt, sessionId),
    isTurnActive: (sessionId) => rt.activeTurns.has(sessionId),
    isQuitting: () => rt.isQuitting,
    waitForTreeWork: (sessionId, signal) => rt.subagents.waitForTreeWork(sessionId, signal),
    launchFullTurn: (sessionId) => {
      if (rt.isQuitting || rt.activeTurns.has(sessionId)) return;
      rt.dispatchIdleSessionTurn?.(sessionId);
    },
    onGoalUpdated: (payload) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:goalUpdated", payload);
    },
  });
  return rt;
}

export function getOrCreateTurnInbox(rt: MainRuntime, sessionId: string): TurnInbox {
  let inbox = rt.turnInboxes.get(sessionId);
  if (!inbox) {
    inbox = new TurnInbox((snapshot) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:inboxUpdated", { sessionId, snapshot });
    });
    rt.turnInboxes.set(sessionId, inbox);
  }
  return inbox;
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
  for (const id of waiting) clearTurnPermissions(rt, id);
}

export function invalidateSessionApprovals(rt: MainRuntime, sessionId: string): void {
  bumpSessionRevision(rt, sessionId);
  rt.webSearchGrants?.revokeSession(sessionId);
  rt.apiSessionApprovedPermissions.delete(sessionId);
  rt.liveSessions.get(sessionId)?.approvedPermissionKeys.clear();
  clearTurnPermissions(rt, sessionId);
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
  const clean = checked.command;
  const args = checked.versionArgs;
  const pathSep = platformAdapter.pathDelimiter;
  const extraPaths = Array.from(
    new Set([...expandSearchBinDirs(extraSearchDirs), ...platformAdapter.extraSystemBinDirs()])
  );
  const mergedPath = Array.from(
    new Set([...extraPaths, ...(process.env.PATH ? process.env.PATH.split(pathSep) : [])])
  )
    .filter(Boolean)
    .join(pathSep);
  const env = { ...process.env, PATH: mergedPath };

  let cliPath: string | null = null;
  if (isAbsolute(clean)) {
    const ok = await stat(clean)
      .then((s) => s.isFile())
      .catch(() => false);
    if (ok) cliPath = clean;
  } else {
    try {
      const { stdout } = await execFileAsync(platformAdapter.whichCommand, [clean], { env, timeout: 4000 });
      cliPath = stdout.trim().split(/\r?\n/)[0] || null;
    } catch {
      const names = platformAdapter.executableCandidates(clean);
      outer: for (const dir of extraPaths) {
        for (const name of names) {
          const candidate = join(dir, name);
          const ok = await stat(candidate)
            .then((s) => s.isFile())
            .catch(() => false);
          if (ok) {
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
  try {
    const { stdout, stderr } = await execFileAsync(cliPath, args, { env, timeout: 4000 });
    const raw = (stdout || stderr || "").trim().split(/\r?\n/)[0] ?? "";
    version = raw.slice(0, 80) || null;
  } catch {
    version = null;
  }
  return { command: clean, installed: true, cliPath, version };
}
