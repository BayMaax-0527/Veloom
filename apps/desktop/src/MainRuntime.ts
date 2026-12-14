import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { app, type BrowserWindow, net, session, type Tray } from "electron";
import {
  type AcpGatewaySession,
  EndpointCircuitBreaker,
  expandSearchBinDirs,
  getProxyTargetUrlForProvider,
} from "../../../packages/acp-gateway/src/Index.js";
import { type ConfigStore, DEFAULT_APP_PREFERENCES } from "../../../packages/config-store/src/Store.js";
import type {
  AppPreferences,
  CliProbeResult,
  ElicitationDecisionPayload,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  TimelineBlock,
  ToolCallItem,
  TurnStage,
  UsageInfo,
} from "../../../packages/shared/src/Types.js";
import type { VeloomDatabase } from "./Database.js";
import { validateCliProbeRequest, validateElectronFetchUrl } from "./SecurityRules.js";
import { CliAgentAuthManager } from "./CliAgentAuth.js";
import { CliAgentInstaller } from "./CliAgentInstaller.js";
import { invalidateProviderLaunchCache } from "./AcpProviderLaunchRegistry.js";
import type { TurnScreenshotBudget } from "./CliToolMediaStore.js";
import { ProviderConfigCache } from "./ProviderConfigCache.js";
import { systemCliProxy } from "./MarketplaceActions.js";
import type { PluginAuthWindowManager } from "./PluginAuthWindow.js";
import { TerminalSessionManager } from "./ProjectDevtools.js";
import type { TaskScheduler } from "./Scheduler.js";
import type { SpeechService } from "./SpeechService.js";
import { sendEvent } from "./MainRuntimeWorkspace.js";
import { platformAdapter } from "./PlatformAdapter.js";

export {
  applyPreferencesSideEffects,
  applyServicePreferences,
  createElectronSecretCodec,
  prepareGlobalShortcut,
  setQuickCaptureShortcutHandler,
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
  watchProjectFile,
} from "./MainRuntimeWorkspace.js";

export interface LiveSessionEntry {
  mcpHeaderKey: string;
  launchFingerprint: string;
  effectiveLaunchSignature: string;
  providerId: ProviderId;
  providerLabel: string;
  projectPath: string;
  client: AcpGatewaySession;
  configState: ProviderConfigState;
  inTurn: boolean;
  loomInjected: boolean;
  handoffInjected: boolean;
  customInstructionsInjected: boolean;
  approvedPermissionKeys: Set<string>;
  nativeCommands: Set<string>;
  closeOfficeApproval?: () => Promise<void>;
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
  readonly activeTurns: Map<string, AbortController>;
  readonly apiSessionApprovedPermissions: Map<string, Set<string>>;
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
  readonly llmCircuitBreaker: EndpointCircuitBreaker;
  mainWindow: BrowserWindow | null;
  quickCaptureWindow: BrowserWindow | null;
  quickCaptureKeepOpen: boolean;
  activeProjectId: string | null;
  pluginAuthManager: PluginAuthWindowManager | null;
  tray: Tray | null;
  refreshTray?: () => void;
  /** Set only while a valid independent service owns the single instance. */
  openInteractive?: () => Promise<void>;
  openBrief?: () => void;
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
  liveSessionRevision: number;
  sessionRevisions: Map<string, number>;
  deferredSessionReloads: Set<string>;
  extensionConnections: AbortController;
  cachedPreferences: AppPreferences;
}

export const execFileAsync = promisify(execFile);

export const naturalFileCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const ELECTRON_FETCH_REDIRECTS = new Set([301, 302, 303, 307, 308]);

export const electronFetch: typeof fetch = async (input, init) => {
  const initialUrl = validateElectronFetchUrl(input);
  const requestedRedirect = init?.redirect ?? "follow";
  const baseInit: Record<string, unknown> = {
    ...(init ?? {}),
    credentials: init?.credentials ?? "omit",
    bypassCustomProtocolHandlers: true,
  };
  if (requestedRedirect === "manual" || requestedRedirect === "error") {
    return net.fetch(
      input as Parameters<typeof net.fetch>[0],
      baseInit as Parameters<typeof net.fetch>[1]
    ) as unknown as Promise<Response>;
  }
  // Manually follow up to 5 HTTP(S) redirects so every hop is re-validated against SSRF/scheme rules
  // and sensitive headers are stripped on cross-origin hops.
  let currentUrl = new URL(initialUrl);
  let method = (init?.method ?? "GET").toUpperCase();
  let body = init?.body;
  let headers = new Headers(init?.headers);
  for (let hop = 0; hop <= 5; hop++) {
    const res = (await net.fetch(
      currentUrl.href as Parameters<typeof net.fetch>[0],
      {
        ...baseInit,
        method,
        body,
        headers,
        redirect: "manual",
      } as Parameters<typeof net.fetch>[1]
    )) as unknown as Response;
    if (!ELECTRON_FETCH_REDIRECTS.has(res.status)) return res;
    const loc = res.headers.get("location");
    if (!loc || hop === 5) return res;
    await res.body?.cancel().catch(() => {});
    const nextUrl = new URL(validateElectronFetchUrl(new URL(loc, currentUrl).href));
    if (nextUrl.origin !== currentUrl.origin) {
      headers = new Headers(headers);
      headers.delete("authorization");
      headers.delete("cookie");
      headers.delete("proxy-authorization");
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      headers = new Headers(headers);
      headers.delete("content-type");
      headers.delete("content-length");
    }
    currentUrl = nextUrl;
  }
  throw new Error("请求重定向次数过多");
};

const providerProxyTargets: Record<string, string> = {
  codex: "https://chatgpt.com",
  antigravity: "https://cloudcode-pa.googleapis.com",
  claude: "https://api.anthropic.com",
};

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
    activeTurns: new Map<string, AbortController>(),
    apiSessionApprovedPermissions: new Map<string, Set<string>>(),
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
    llmCircuitBreaker: new EndpointCircuitBreaker({ failureThreshold: 5, cooldownMs: 30_000 }),
    mainWindow: null,
    quickCaptureWindow: null,
    quickCaptureKeepOpen: false,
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
    liveSessionRevision: 0,
    sessionRevisions: new Map<string, number>(),
    deferredSessionReloads: new Set<string>(),
    extensionConnections: new AbortController(),
    cachedPreferences: DEFAULT_APP_PREFERENCES,
  };
  (rt as { terminalManager: TerminalSessionManager }).terminalManager = new TerminalSessionManager(
    (event) => {
      if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
        rt.mainWindow.webContents.send("veloom:terminal:event", event);
      }
    }
  );
  (rt as { cliAgentInstaller: CliAgentInstaller }).cliAgentInstaller = new CliAgentInstaller(
    rt,
    (event) => {
      if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
        rt.mainWindow.webContents.send("veloom:providers:cliInstallEvent", event);
      }
    },
    electronFetch
  );
  (rt as { cliAgentAuth: CliAgentAuthManager }).cliAgentAuth = new CliAgentAuthManager(
    rt,
    (event) => {
      if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
        rt.mainWindow.webContents.send("veloom:providers:cliAuthEvent", event);
      }
    },
    async () => {
      const { detectDesktopAcpProviders } = await import("./MainIpcCliAgents.js");
      return detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: false, includeAuthStatus: false });
    }
  );
  return rt;
}

export function buildCliSpawnEnv(
  cliPath?: string | null,
  extraSearchDirs?: string[],
  customPathEnv?: string
): Record<string, string | undefined> {
  const extra: Record<string, string | undefined> = {};
  const pathSep = platformAdapter.pathDelimiter;
  const cliDir = cliPath && (cliPath.includes("/") || cliPath.includes("\\")) ? [dirname(cliPath)] : [];
  const customDirs = customPathEnv ? customPathEnv.split(pathSep) : [];
  const pathDirs = [
    ...cliDir,
    ...customDirs,
    ...expandSearchBinDirs(extraSearchDirs ?? []),
    ...(process.env.PATH ? process.env.PATH.split(pathSep) : []),
    ...platformAdapter.extraSystemBinDirs(),
  ].filter(Boolean);
  extra.PATH = Array.from(new Set(pathDirs)).join(pathSep);
  return extra;
}

export async function engineSpawnEnv(rt: MainRuntime, provider: Pick<ProviderInfo, "id" | "cliPath">) {
  const runtimeEnv = rt.cachedPreferences?.runtimeEnv;
  const searchDirs = [
    ...(runtimeEnv?.extraPathDirs ?? []),
    ...(rt.cliAgentInstaller?.getSearchDirs?.() ?? []),
  ];
  const customVars = runtimeEnv?.customVars ?? {};
  const customPath = customVars.PATH || customVars.Path;
  const env: Record<string, string | undefined> = {
    ...customVars,
    ...buildCliSpawnEnv(provider.cliPath, searchDirs, customPath),
  };
  const destination =
    providerProxyTargets[provider.id] ?? getProxyTargetUrlForProvider(provider.id) ?? undefined;
  const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
  if (destination && !proxyKeys.some((key) => process.env[key])) {
    const pac = await session.defaultSession.resolveProxy(destination).catch(() => "");
    const url = systemCliProxy(pac);
    if (url) for (const key of proxyKeys) env[key] = url;
  }
  if (provider.id === "codex" && provider.cliPath) {
    env.CODEX_PATH = provider.cliPath;
  }
  return env;
}

export { extractAcpPromptUsage } from "./AcpPromptUsage.js";

export function clearTurnPermissions(rt: MainRuntime, sessionId: string): void {
  for (const [id, pending] of rt.pendingPermissions) {
    if (pending.sessionId !== sessionId) continue;
    rt.pendingPermissions.delete(id);
    pending.resolve(null);
    sendEvent(rt, { type: "permission_resolved", sessionId, requestId: id });
  }
  for (const [id, pending] of rt.pendingElicitations) {
    if (pending.sessionId !== sessionId) continue;
    rt.pendingElicitations.delete(id);
    pending.resolve({ action: "cancel" });
    sendEvent(rt, { type: "elicitation_resolved", sessionId, requestId: id });
  }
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

export async function closeLiveSession(rt: MainRuntime, sessionId: string): Promise<void> {
  const existing = rt.liveSessions.get(sessionId);
  clearTurnPermissions(rt, sessionId);
  rt.deferredSessionReloads.delete(sessionId);
  if (!existing) return;
  rt.liveSessions.delete(sessionId);
  await Promise.all([existing.client.close(), existing.closeOfficeApproval?.()]);
}

export async function closeAllLiveSessions(
  rt: MainRuntime,
  options?: { preserveActiveTurns?: boolean }
): Promise<void> {
  rt.liveSessionRevision++;
  invalidateProviderLaunchCache();
  const preserveActive = options?.preserveActiveTurns === true;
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
  options?: { preserveActiveTurns?: boolean }
): Promise<void> {
  rt.extensionConnections.abort(new Error("插件或 MCP 授权已变更，请重新运行以加载当前配置"));
  rt.extensionConnections = new AbortController();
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
