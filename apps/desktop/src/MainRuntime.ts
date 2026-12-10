import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { watch as fsWatch, type FSWatcher } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { app, type BrowserWindow, globalShortcut, nativeTheme, net, Notification, safeStorage, session, type Tray } from "electron";
import {
  type AcpGatewaySession,
  expandSearchBinDirs,
  getProxyTargetUrlForProvider,
} from "../../../packages/acp-gateway/src/Index.js";
import { type ConfigStore, DEFAULT_APP_PREFERENCES, type SecretCodec } from "../../../packages/config-store/src/Store.js";
import { DEFAULT_LOOM_DIR, resolveLoomDir } from "../../../packages/context-loom/src/Loom.js";
import type { PostChatDistillationManager } from "../../../packages/context-loom/src/Index.js";
import type { QuickInboxDistiller } from "./QuickInboxDistiller.js";
import { readCanvasDrafts, writeCanvasDraft } from "../../../packages/shared/src/CanvasState.js";
import { readEditableText, resolveProjectPath, saveEditableText } from "../../../packages/shared/src/ProjectFiles.js";
import { applyTextReplacement } from "../../../packages/shared/src/TextDrafts.js";
import type {
  AppPreferences,
  CanvasDraftRecord,
  CliProbeResult,
  DraftResolution,
  DraftResolutionInput,
  ElicitationDecisionPayload,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  StreamEvent,
  TimelineBlock,
  ToolCallItem,
  TurnStage,
  UsageInfo,
} from "../../../packages/shared/src/Types.js";
import type { VeloomDatabase } from "./Database.js";
import { appendRuntimeDiagnostic, isWithinQuietHours } from "./BackupDiagnostics.js";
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

export interface LiveSessionEntry {
  mcpHeaderKey: string;
  launchFingerprint: string;
  effectiveLaunchSignature: string;
  loomReferenceEnabled: boolean;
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
  readonly selectedLoomDirs: Set<string>;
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
  mainWindow: BrowserWindow | null;
  quickCaptureWindow: BrowserWindow | null;
  quickCaptureKeepOpen: boolean;
  activeProjectId: string | null;
  pluginAuthManager: PluginAuthWindowManager | null;
  tray: Tray | null;
  refreshTray?: () => void;
  isQuitting: boolean;
  shutdown: Promise<void> | null;
  shutdownComplete: boolean;
  db: VeloomDatabase;
  configStore: ConfigStore;
  scheduler: TaskScheduler;
  postChatDistiller: PostChatDistillationManager;
  quickInboxDistiller: QuickInboxDistiller;
  speechService: SpeechService;
  canvasUpdates: Promise<void>;
  activeFileWatcher: ActiveFileWatcher | null;
  liveSessionRevision: number;
  extensionConnections: AbortController;
  cachedPreferences: AppPreferences;
}

export const execFileAsync = promisify(execFile);

export const naturalFileCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export const electronFetch: typeof fetch = (input, init) => {
  validateElectronFetchUrl(input);
  const safeInit: Record<string, unknown> = {
    ...(init ?? {}),
    credentials: init?.credentials ?? "omit",
    bypassCustomProtocolHandlers: true,
  };
  return net.fetch(
    input as Parameters<typeof net.fetch>[0],
    safeInit as Parameters<typeof net.fetch>[1]
  ) as unknown as Promise<Response>;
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
    selectedLoomDirs: new Set<string>(),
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
    postChatDistiller: undefined as unknown as PostChatDistillationManager,
    quickInboxDistiller: undefined as unknown as QuickInboxDistiller,
    speechService: undefined as unknown as SpeechService,
    canvasUpdates: Promise.resolve(),
    activeFileWatcher: null,
    liveSessionRevision: 0,
    extensionConnections: new AbortController(),
    cachedPreferences: DEFAULT_APP_PREFERENCES,
  };
  (rt as { terminalManager: TerminalSessionManager }).terminalManager = new TerminalSessionManager((event) => {
    if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
      rt.mainWindow.webContents.send("veloom:terminal:event", event);
    }
  });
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
  const cliDir = cliPath && (cliPath.includes("/") || cliPath.includes("\\")) ? [dirname(cliPath)] : [];
  const customDirs = customPathEnv ? customPathEnv.split(delimiter) : [];
  const pathDirs = [
    ...cliDir,
    ...customDirs,
    ...expandSearchBinDirs(extraSearchDirs ?? []),
    ...(process.env.PATH ? process.env.PATH.split(delimiter) : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(homedir(), ".local", "bin"),
  ].filter(Boolean);
  extra.PATH = Array.from(new Set(pathDirs)).join(delimiter);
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
  const destination = providerProxyTargets[provider.id] ?? getProxyTargetUrlForProvider(provider.id) ?? undefined;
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

let activeQuietHours: AppPreferences["quietHours"] = DEFAULT_APP_PREFERENCES.quietHours;
let registeredGlobalShortcut: string | null = null;
let shortcutTriggerCallback: (() => void) | null = null;

export function setQuickCaptureShortcutHandler(cb: () => void): void {
  shortcutTriggerCallback = cb;
}

export function prepareGlobalShortcut(shortcut: string | null | undefined) {
  const next = shortcut?.trim() || null;
  const previous = registeredGlobalShortcut;
  if (process.env.VELOOM_SMOKE_TEST === "1" || !app.isReady() || next === previous) {
    return { commit() {}, rollback() {} };
  }
  if (next && !globalShortcut.register(next, () => shortcutTriggerCallback?.())) {
    throw new Error(`快捷键「${next}」已被系统或其他应用占用`);
  }
  return {
    commit() {
      if (previous) globalShortcut.unregister(previous);
      registeredGlobalShortcut = next;
    },
    rollback() {
      if (next) globalShortcut.unregister(next);
    },
  };
}

export function syncGlobalShortcut(shortcut: string | null | undefined) {
  try {
    prepareGlobalShortcut(shortcut).commit();
    return { ok: true, registered: registeredGlobalShortcut };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    appendRuntimeDiagnostic("warn", "shortcut", error);
    return { ok: false, registered: registeredGlobalShortcut, error };
  }
}

export function unregisterGlobalShortcuts(): void {
  try {
    if (registeredGlobalShortcut) {
      globalShortcut.unregister(registeredGlobalShortcut);
      registeredGlobalShortcut = null;
    }
  } catch {
    // ignore
  }
}

const INITIAL_PROXY_ENV = {
  HTTP_PROXY: process.env.HTTP_PROXY,
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  ALL_PROXY: process.env.ALL_PROXY,
  NO_PROXY: process.env.NO_PROXY,
  http_proxy: process.env.http_proxy,
  https_proxy: process.env.https_proxy,
  all_proxy: process.env.all_proxy,
  no_proxy: process.env.no_proxy,
};

function restoreEnvKey(key: keyof typeof INITIAL_PROXY_ENV): void {
  const orig = INITIAL_PROXY_ENV[key];
  if (orig === undefined) delete process.env[key];
  else process.env[key] = orig;
}

export async function testNetworkProxy(
  rawUrl: string
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, latencyMs: 0, error: "请输入代理地址（如 http://127.0.0.1:7890）" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, latencyMs: 0, error: "代理地址格式无效，请包含协议（如 http:// 或 socks5://）" };
  }
  const proto = parsed.protocol.toLowerCase();
  if (!["http:", "https:", "socks5:", "socks5h:", "socks4:"].includes(proto)) {
    return { ok: false, latencyMs: 0, error: `不支持的代理协议：${proto}` };
  }
  const host = parsed.hostname;
  const port = Number(parsed.port || (proto === "https:" ? 443 : proto.startsWith("socks") ? 1080 : 80));
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) {
    return { ok: false, latencyMs: 0, error: "代理主机或端口无效" };
  }
  const started = Date.now();
  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (res: { ok: boolean; latencyMs: number; error?: string }) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolveProbe(res);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(4000);
    socket.once("connect", () => finish({ ok: true, latencyMs: Date.now() - started }));
    socket.once("timeout", () => finish({ ok: false, latencyMs: Date.now() - started, error: `连接 ${host}:${port} 超时` }));
    socket.once("error", (err) =>
      finish({ ok: false, latencyMs: Date.now() - started, error: `无法连接 ${host}:${port}：${err.message}` })
    );
  });
}

async function applyNetworkProxy(proxy?: AppPreferences["networkProxy"]): Promise<void> {
  const activeUrl = proxy?.enabled && proxy.url?.trim() ? proxy.url.trim() : "";
  const bypass = proxy?.bypass?.trim() || "localhost,127.0.0.1,::1";
  if (activeUrl) {
    process.env.HTTP_PROXY = activeUrl;
    process.env.HTTPS_PROXY = activeUrl;
    process.env.ALL_PROXY = activeUrl;
    process.env.NO_PROXY = bypass;
    process.env.http_proxy = activeUrl;
    process.env.https_proxy = activeUrl;
    process.env.all_proxy = activeUrl;
    process.env.no_proxy = bypass;
  } else {
    restoreEnvKey("HTTP_PROXY");
    restoreEnvKey("HTTPS_PROXY");
    restoreEnvKey("ALL_PROXY");
    restoreEnvKey("NO_PROXY");
    restoreEnvKey("http_proxy");
    restoreEnvKey("https_proxy");
    restoreEnvKey("all_proxy");
    restoreEnvKey("no_proxy");
  }
  try {
    if (app.isReady()) {
      const config: Electron.ProxyConfig = activeUrl
        ? { proxyRules: activeUrl, proxyBypassRules: bypass }
        : { mode: "system" };
      await Promise.all([session.defaultSession, session.fromPartition("persist:veloom-browser")]
        .map((target) => target.setProxy(config)));
    }
  } catch (err) {
    appendRuntimeDiagnostic("warn", "network_proxy", `代理配置应用失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

let preferencesSideEffectsQueue: Promise<void> = Promise.resolve();

export function applyPreferencesSideEffects(prefs: AppPreferences, syncShortcut = true): Promise<void> {
  const next = preferencesSideEffectsQueue
    .catch(() => {})
    .then(async () => {
      nativeTheme.themeSource = prefs.theme;
      activeQuietHours = prefs.quietHours;
      if (syncShortcut) syncGlobalShortcut(prefs.globalShortcut);
      await applyNetworkProxy(prefs.networkProxy);
      try {
        if (process.env.VELOOM_SMOKE_TEST !== "1" && app.isPackaged) {
          app.setLoginItemSettings({ openAtLogin: prefs.openAtLogin });
        }
      } catch {
        // ignore login item errors on unsupported platforms
      }
    });
  preferencesSideEffectsQueue = next;
  return next;
}

const liveNotifications = new Set<Notification>();

export function showDesktopNotification(title: string, body: string, onClick?: () => void): void {
  if (process.env.VELOOM_SMOKE_TEST === "1") return;
  if (isWithinQuietHours(activeQuietHours)) return;
  if (!Notification.isSupported()) return;
  try {
    const notification = new Notification({ title, body });
    liveNotifications.add(notification);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      liveNotifications.delete(notification);
      clearTimeout(gcTimer);
    };
    const gcTimer = setTimeout(cleanup, 20_000);
    gcTimer.unref?.();
    notification.on("close", cleanup);
    if (onClick) {
      notification.on("click", () => {
        cleanup();
        try {
          onClick();
        } catch {
          // ignore navigation handler error
        }
      });
    }
    notification.show();
  } catch {
    // ignore notification error
  }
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

export function createElectronSecretCodec(): SecretCodec {
  return {
    isAvailable: () => {
      try {
        return safeStorage.isEncryptionAvailable() &&
          (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
      } catch {
        return false;
      }
    },
    encrypt: (plaintext: string) => safeStorage.encryptString(plaintext).toString("base64"),
    decrypt: (ciphertextBase64: string) => safeStorage.decryptString(Buffer.from(ciphertextBase64, "base64")),
  };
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

export function sendEvent(rt: MainRuntime, event: StreamEvent): void {
  if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
    rt.mainWindow.webContents.send("veloom:event", event);
  }
}

export function notifyLoom2Updated(rt: MainRuntime, projectId: string, reason: string): void {
  if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
    rt.mainWindow.webContents.send("veloom:loom2:updated", { projectId, reason });
  }
  try {
    rt.refreshTray?.();
  } catch {
    // ignore tray refresh error
  }
}

export function notifyLoom2Progress(
  rt: MainRuntime,
  progress: import("../../../packages/shared/src/Types.js").LoomCycleProgress
): void {
  if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
    rt.mainWindow.webContents.send("veloom:loom2:progress", progress);
  }
}

export function registeredRoot(rt: MainRuntime, projectRoot: string): string {
  const root = resolve(projectRoot);
  if (!rt.db.listProjects().some((project) => resolve(project.path) === root)) {
    throw new Error("该目录尚未在 Veloom 中打开为项目");
  }
  return root;
}

export function assertInsideProject(
  rt: MainRuntime,
  targetPath: string,
  projectRoot: string,
  allowMissing = false
): Promise<string> {
  return resolveProjectPath(registeredRoot(rt, projectRoot), targetPath, allowMissing);
}

let activeFileWatchSeq = 0;
const appWrittenTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function markAppWritten(rt: MainRuntime, filePath: string): void {
  const normalized = resolve(filePath);
  const active = rt.activeFileWatcher;
  if (active && active.filePath === normalized) {
    if (active.timer) clearTimeout(active.timer);
    active.timer = setTimeout(() => {
      active.timer = null;
      sendEvent(rt, { type: "file_changed", filePath: active.filePath });
    }, 240);
    return;
  }
  // Broadcast workspace file writes even when not matching the single actively watched file
  const prevTimer = appWrittenTimers.get(normalized);
  if (prevTimer) clearTimeout(prevTimer);
  const timer = setTimeout(() => {
    appWrittenTimers.delete(normalized);
    sendEvent(rt, { type: "file_changed", filePath: normalized });
  }, 240);
  timer.unref?.();
  appWrittenTimers.set(normalized, timer);
}

export function stopActiveFileWatcher(rt: MainRuntime): void {
  activeFileWatchSeq += 1;
  if (!rt.activeFileWatcher) return;
  if (rt.activeFileWatcher.timer) {
    clearTimeout(rt.activeFileWatcher.timer);
  }
  try {
    rt.activeFileWatcher.watcher.close();
  } catch {
    // ignore watcher close error
  }
  rt.activeFileWatcher = null;
}

export function watchProjectFile(rt: MainRuntime, safeFile: string): void {
  const normalized = resolve(safeFile);
  if (rt.activeFileWatcher?.filePath === normalized) return;
  stopActiveFileWatcher(rt);
  const seq = activeFileWatchSeq;
  const dir = dirname(normalized);
  const targetNameNfc = basename(normalized).normalize("NFC");
  try {
    const watcher = fsWatch(dir, (_eventType, filename) => {
      if (seq !== activeFileWatchSeq) return;
      if (filename && filename.toString().normalize("NFC") !== targetNameNfc) return;
      markAppWritten(rt, normalized);
    });
    watcher.on("error", () => {
      if (seq === activeFileWatchSeq) stopActiveFileWatcher(rt);
    });
    rt.activeFileWatcher = { watcher, filePath: normalized, timer: null };
  } catch {
    rt.activeFileWatcher = null;
  }
}

export function readDraftsFromDisk(rt: MainRuntime): Promise<CanvasDraftRecord[]> {
  return readCanvasDrafts(rt.draftsDir, rt.legacyDraftsFile);
}

export function draftProjectRoot(rt: MainRuntime, draft: CanvasDraftRecord): string | null {
  if (draft.projectRoot) return draft.projectRoot;
  if (!isAbsolute(draft.filePath)) return null;
  return rt.db.listProjects().map((project) => resolve(project.path))
    .filter((root) => {
      const path = relative(root, draft.filePath);
      return path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
    })
    .sort((a, b) => b.length - a.length)[0] ?? null;
}

export async function resolveCanvasDraft(rt: MainRuntime, params: DraftResolutionInput): Promise<DraftResolution> {
  if (rt.resolvingDrafts.has(params.draftId)) return { ok: false, error: "正在处理该草稿" };
  rt.resolvingDrafts.add(params.draftId);
  try {
    const target = (await readDraftsFromDisk(rt)).find((draft) => draft.draftId === params.draftId);
    if (!target || target.status !== "pending") return { ok: false, error: "修订草稿不存在或已处理" };
    const root = registeredRoot(rt, params.projectRoot);
    if (draftProjectRoot(rt, target) !== root) throw new Error("该草稿属于另一项目");
    // Rejection remains possible after a file is removed.
    const file = await resolveProjectPath(root, target.filePath, params.status === "rejected");
    if (!target.filePath || file === root) throw new Error("修订草稿未关联项目文件");
    let updatedContent: string | undefined;
    let revision: string | undefined;
    if (params.status === "applied") {
      const snapshot = await readEditableText(file);
      if (target.baseRevision && target.baseRevision !== snapshot.revision) {
        throw new Error("草稿生成后文件已变更，请核对最新内容并重新生成修订");
      }
      if (!target.baseRevision && (target.kind === "mindmap" || !target.originalText)) {
        throw new Error("旧草稿缺少原文件版本，请重新生成后再采纳");
      }
      if (params.nextContent !== undefined) {
        if (params.expectedRevision !== snapshot.revision) throw new Error("编辑器中的版本已过期，请重新读取");
        updatedContent = params.nextContent;
      } else if (target.kind === "mindmap") {
        throw new Error("请在思维导图中选择要采纳的修订");
      } else {
        updatedContent = applyTextReplacement(snapshot.content, target.originalText, target.replacement);
      }
      revision = await saveEditableText(root, file, updatedContent, snapshot.revision);
      markAppWritten(rt, file);
    }
    const resolved = { ...target, status: params.status };
    await writeCanvasDraft(rt.draftsDir, resolved);
    sendEvent(rt, { type: "draft_updated", draft: resolved });
    return { ok: true, updatedContent, revision };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    rt.resolvingDrafts.delete(params.draftId);
  }
}

export async function syncNewDraftsFromDisk(rt: MainRuntime): Promise<void> {
  const drafts = await readDraftsFromDisk(rt);
  const resolvedOld: CanvasDraftRecord[] = [];
  const cutoffMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const draft of drafts) {
    if (!rt.knownDraftIds.has(draft.draftId)) {
      rt.knownDraftIds.add(draft.draftId);
      if (draft.status === "pending") {
        sendEvent(rt, { type: "draft_proposed", draft });
      }
    }
    if (draft.status !== "pending") {
      resolvedOld.push(draft);
    }
  }
  // Prune resolved draft JSON files older than 7 days (keeping recent 200) so draftsDir stays bounded
  for (const stale of resolvedOld.slice(200)) {
    const ts = Date.parse(stale.createdAt);
    if (!Number.isFinite(ts) || ts < cutoffMs) {
      const key = createHash("sha256").update(stale.draftId).digest("hex");
      await rm(join(rt.draftsDir, `${key}.json`), { force: true }).catch(() => {});
    }
  }
}

export async function getLoomPluginState(
  rt: MainRuntime,
  loomId?: string
): Promise<{
  enabled: boolean;
  loomId: string | null;
  loomName: string;
  dir: string;
}> {
  const [plugins, registry] = await Promise.all([
    rt.configStore.listPlugins(),
    rt.configStore.getLoomRegistry(DEFAULT_LOOM_DIR),
  ]);
  const loomPlugin = plugins.find((p) => p.id === "veloom.context-loom");
  const target =
    loomId ? registry.looms.find((l) => l.id === loomId)
      : registry.looms.find((l) => l.id === registry.activeLoomId) ?? registry.looms[0];
  if (loomId && !target) throw new Error("绑定的脉络已移除，请重新选择目标");
  const rawDir = target?.dir || loomPlugin?.settings?.loomDir || DEFAULT_LOOM_DIR;
  return {
    enabled: Boolean(loomPlugin?.enabled),
    loomId: target?.id ?? null,
    loomName: target?.name ?? "默认脉络",
    dir: resolveLoomDir(rawDir),
  };
}

export async function closeLiveSession(rt: MainRuntime, sessionId: string): Promise<void> {
  const existing = rt.liveSessions.get(sessionId);
  clearTurnPermissions(rt, sessionId);
  if (!existing) return;
  rt.liveSessions.delete(sessionId);
  await Promise.all([existing.client.close(), existing.closeOfficeApproval?.()]);
}

export async function closeAllLiveSessions(rt: MainRuntime): Promise<void> {
  rt.liveSessionRevision++;
  invalidateProviderLaunchCache();
  await Promise.all([...rt.liveSessions.keys()].map((id) => {
    clearTurnPermissions(rt, id);
    return closeLiveSession(rt, id);
  }));
}

export async function revokeExtensionConnections(rt: MainRuntime): Promise<void> {
  rt.extensionConnections.abort(new Error("插件或 MCP 授权已变更，请重新运行以加载当前配置"));
  rt.extensionConnections = new AbortController();
  await closeAllLiveSessions(rt);
}

export async function probeLocalCliCommand(
  command: string,
  versionArgs: string[] = ["--version"],
  extraSearchDirs: string[] = []
): Promise<CliProbeResult> {
  const checked = validateCliProbeRequest(command, versionArgs);
  if (!checked.ok) {
    return { command: (command ?? "").trim(), installed: false, cliPath: null, version: null, error: checked.error };
  }
  const clean = checked.command;
  const args = checked.versionArgs;
  const extraPaths = Array.from(
    new Set([
      ...expandSearchBinDirs(extraSearchDirs),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      join(homedir(), ".local", "bin"),
    ])
  );
  const mergedPath = Array.from(new Set([...extraPaths, ...(process.env.PATH ? process.env.PATH.split(":") : [])]))
    .filter(Boolean)
    .join(":");
  const env = { ...process.env, PATH: mergedPath };

  let cliPath: string | null = null;
  if (isAbsolute(clean)) {
    const ok = await stat(clean).then((s) => s.isFile()).catch(() => false);
    if (ok) cliPath = clean;
  } else {
    try {
      const { stdout } = await execFileAsync("/usr/bin/which", [clean], { env, timeout: 4000 });
      cliPath = stdout.trim().split(/\r?\n/)[0] || null;
    } catch {
      for (const dir of extraPaths) {
        const candidate = join(dir, clean);
        const ok = await stat(candidate).then((s) => s.isFile()).catch(() => false);
        if (ok) {
          cliPath = candidate;
          break;
        }
      }
    }
  }

  if (!cliPath) {
    return { command: clean, installed: false, cliPath: null, version: null, error: `本机未检测到命令 ${clean}` };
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
