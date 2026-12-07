import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { watch as fsWatch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { app, type BrowserWindow, globalShortcut, nativeTheme, net, Notification, safeStorage, session, type Tray } from "electron";
import type * as acp from "@agentclientprotocol/sdk";
import {
  type AcpGatewaySession,
  expandSearchBinDirs,
  getProxyTargetUrlForProvider,
} from "../../../packages/acp-gateway/src/Index.js";
import { type ConfigStore, DEFAULT_APP_PREFERENCES, type SecretCodec } from "../../../packages/config-store/src/Store.js";
import { DEFAULT_LOOM_DIR, resolveLoomDir } from "../../../packages/context-loom/src/Loom.js";
import type { PostChatDistillationManager } from "../../../packages/context-loom/src/Index.js";
import { readCanvasDrafts, writeCanvasDraft } from "../../../packages/shared/src/CanvasState.js";
import { readEditableText, resolveProjectPath, saveEditableText } from "../../../packages/shared/src/ProjectFiles.js";
import { applyTextReplacement } from "../../../packages/shared/src/TextDrafts.js";
import type {
  AppPreferences,
  CanvasDraftRecord,
  CliProbeResult,
  DingTalkConnectorStatus,
  DraftResolution,
  DraftResolutionInput,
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
import { CliAgentAuthManager } from "./CliAgentAuth.js";
import { CliAgentInstaller } from "./CliAgentInstaller.js";
import { probeDws } from "./Dingtalk.js";
import { systemCliProxy } from "./MarketplaceActions.js";
import type { PluginAuthWindowManager } from "./PluginAuthWindow.js";
import { TerminalSessionManager } from "./ProjectDevtools.js";
import type { TaskScheduler } from "./Scheduler.js";

export interface LiveSessionEntry {
  mcpHeaderKey: string;
  loomReferenceEnabled: boolean;
  providerId: ProviderId;
  providerLabel: string;
  projectPath: string;
  client: AcpGatewaySession;
  configState: ProviderConfigState;
  inTurn: boolean;
  loomInjected: boolean;
  handoffInjected: boolean;
  approvedPermissionKeys: Set<string>;
  nativeCommands: Set<string>;
  currentBlocks: TimelineBlock[];
  turnWrittenFiles: Set<string>;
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
  readonly recentlyWrittenByApp: Map<string, number>;
  readonly liveSessions: Map<string, LiveSessionEntry>;
  readonly activeTurns: Map<string, AbortController>;
  readonly apiSessionApprovedPermissions: Map<string, Set<string>>;
  readonly pendingPermissions: Map<string, { sessionId: string; resolve: (optionId: string | null) => void }>;
  readonly providerConfigCache: Map<ProviderId, ProviderConfigState>;
  readonly providerProbeInFlight: Map<ProviderId, Promise<ProviderConfigState>>;
  readonly autoTitleEligibleSessions: Set<string>;
  readonly terminalManager: TerminalSessionManager;
  readonly cliAgentInstaller: CliAgentInstaller;
  readonly cliAgentAuth: CliAgentAuthManager;
  mainWindow: BrowserWindow | null;
  pluginAuthManager: PluginAuthWindowManager | null;
  tray: Tray | null;
  isQuitting: boolean;
  shutdown: Promise<void> | null;
  shutdownComplete: boolean;
  db: VeloomDatabase;
  configStore: ConfigStore;
  scheduler: TaskScheduler;
  postChatDistiller: PostChatDistillationManager;
  canvasUpdates: Promise<void>;
  activeFileWatcher: ActiveFileWatcher | null;
  liveSessionRevision: number;
  extensionConnections: AbortController;
  cachedPreferences: AppPreferences;
}

export const execFileAsync = promisify(execFile);

export const naturalFileCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export const electronFetch: typeof fetch = (input, init) =>
  net.fetch(input as Parameters<typeof net.fetch>[0], init as Parameters<typeof net.fetch>[1]) as unknown as Promise<Response>;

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
    recentlyWrittenByApp: new Map<string, number>(),
    liveSessions: new Map<string, LiveSessionEntry>(),
    activeTurns: new Map<string, AbortController>(),
    apiSessionApprovedPermissions: new Map<string, Set<string>>(),
    pendingPermissions: new Map<string, { sessionId: string; resolve: (optionId: string | null) => void }>(),
    providerConfigCache: new Map<ProviderId, ProviderConfigState>(),
    providerProbeInFlight: new Map<ProviderId, Promise<ProviderConfigState>>(),
    autoTitleEligibleSessions: new Set<string>(),
    terminalManager: null as unknown as TerminalSessionManager,
    cliAgentInstaller: null as unknown as CliAgentInstaller,
    cliAgentAuth: null as unknown as CliAgentAuthManager,
    mainWindow: null,
    pluginAuthManager: null,
    tray: null,
    isQuitting: false,
    shutdown: null,
    shutdownComplete: false,
    db: undefined as unknown as VeloomDatabase,
    configStore: undefined as unknown as ConfigStore,
    scheduler: undefined as unknown as TaskScheduler,
    postChatDistiller: undefined as unknown as PostChatDistillationManager,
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
  extraSearchDirs?: string[]
): Record<string, string | undefined> {
  const extra: Record<string, string | undefined> = {};
  const pathDirs = [
    ...(cliPath && cliPath.includes("/") ? [dirname(cliPath)] : []),
    ...expandSearchBinDirs(extraSearchDirs ?? []),
    ...(process.env.PATH ? process.env.PATH.split(":") : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(homedir(), ".local", "bin"),
  ].filter(Boolean);
  extra.PATH = Array.from(new Set(pathDirs)).join(":");
  return extra;
}

export async function engineSpawnEnv(rt: MainRuntime, provider: Pick<ProviderInfo, "id" | "cliPath">) {
  const searchDirs = rt.cliAgentInstaller?.getSearchDirs?.() ?? [];
  const env = buildCliSpawnEnv(provider.cliPath, searchDirs);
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

export function syncGlobalShortcut(shortcut: string | null | undefined): { ok: boolean; registered: string | null; error?: string } {
  if (process.env.VELOOM_SMOKE_TEST === "1" || !app.isReady()) {
    return { ok: true, registered: null };
  }
  try {
    if (registeredGlobalShortcut) {
      globalShortcut.unregister(registeredGlobalShortcut);
      registeredGlobalShortcut = null;
    }
    const clean = typeof shortcut === "string" ? shortcut.trim() : "";
    if (!clean) return { ok: true, registered: null };
    const ok = globalShortcut.register(clean, () => {
      shortcutTriggerCallback?.();
    });
    if (ok) {
      registeredGlobalShortcut = clean;
      appendRuntimeDiagnostic("info", "shortcut", `Registered global shortcut: ${clean}`);
      return { ok: true, registered: clean };
    }
    appendRuntimeDiagnostic("warn", "shortcut", `Global shortcut conflict: ${clean}`);
    return { ok: false, registered: null, error: `快捷键「${clean}」已被系统或其他应用占用` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendRuntimeDiagnostic("warn", "shortcut", `Global shortcut error: ${msg}`);
    return { ok: false, registered: null, error: msg };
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

export async function applyPreferencesSideEffects(prefs: AppPreferences): Promise<void> {
  nativeTheme.themeSource = prefs.theme;
  activeQuietHours = prefs.quietHours;
  syncGlobalShortcut(prefs.globalShortcut);
  try {
    if (process.env.VELOOM_SMOKE_TEST !== "1" && app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: prefs.openAtLogin });
    }
  } catch {
    // ignore login item errors on unsupported platforms
  }
}

export function showDesktopNotification(title: string, body: string): void {
  if (process.env.VELOOM_SMOKE_TEST === "1") return;
  if (isWithinQuietHours(activeQuietHours)) return;
  if (!Notification.isSupported()) return;
  try {
    new Notification({ title, body }).show();
  } catch {
    // ignore notification error
  }
}

export function extractAcpPromptUsage(result: acp.PromptResponse, fallback: UsageInfo | null): {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedTokens: number;
  totalTokens: number;
  contextUsed: number;
  contextSize: number;
  costAmount: number | null;
  costCurrency: string | null;
  tokensReported: boolean;
} {
  const promptUsage = (result as {
    usage?: {
      totalTokens?: number;
      inputTokens?: number;
      outputTokens?: number;
      thoughtTokens?: number | null;
      cachedReadTokens?: number | null;
      cachedWriteTokens?: number | null;
    } | null;
  }).usage;
  const inputTokens = promptUsage?.inputTokens ?? fallback?.inputTokens ?? 0;
  const outputTokens = promptUsage?.outputTokens ?? fallback?.outputTokens ?? 0;
  const thoughtTokens = promptUsage?.thoughtTokens ?? fallback?.thoughtTokens ?? 0;
  const cachedTokens =
    (promptUsage?.cachedReadTokens ?? 0) + (promptUsage?.cachedWriteTokens ?? 0) ||
    (fallback?.cachedTokens ?? 0);
  const totalTokens =
    promptUsage?.totalTokens ?? fallback?.totalTokens ?? (inputTokens + outputTokens + thoughtTokens);
  return {
    inputTokens,
    outputTokens,
    thoughtTokens,
    cachedTokens,
    totalTokens,
    tokensReported: [
      promptUsage?.totalTokens,
      promptUsage?.inputTokens,
      promptUsage?.outputTokens,
      promptUsage?.thoughtTokens,
      fallback?.totalTokens,
      fallback?.inputTokens,
      fallback?.outputTokens,
      fallback?.thoughtTokens,
    ].some((value) => value != null),
    contextUsed: fallback?.used ?? 0,
    contextSize: fallback?.size ?? 0,
    costAmount: fallback?.cost?.amount ?? null,
    costCurrency: fallback?.cost?.currency ?? null,
  };
}

export function clearTurnPermissions(rt: MainRuntime, sessionId: string): void {
  for (const [id, pending] of rt.pendingPermissions) {
    if (pending.sessionId !== sessionId) continue;
    rt.pendingPermissions.delete(id);
    pending.resolve(null);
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

export function markAppWritten(rt: MainRuntime, filePath: string): void {
  rt.recentlyWrittenByApp.set(resolve(filePath), Date.now());
}

export function stopActiveFileWatcher(rt: MainRuntime): void {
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
  const dir = dirname(normalized);
  const targetName = basename(normalized);
  try {
    const watcher = fsWatch(dir, (_eventType, filename) => {
      if (filename && filename.toString() !== targetName) return;
      if (!rt.activeFileWatcher || rt.activeFileWatcher.filePath !== normalized) return;
      if (rt.activeFileWatcher.timer) clearTimeout(rt.activeFileWatcher.timer);
      rt.activeFileWatcher.timer = setTimeout(() => {
        const lastWritten = rt.recentlyWrittenByApp.get(normalized) ?? 0;
        if (Date.now() - lastWritten < 750) return;
        sendEvent(rt, { type: "file_changed", filePath: normalized });
      }, 240);
    });
    watcher.on("error", () => {
      stopActiveFileWatcher(rt);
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
  for (const draft of drafts) {
    if (!rt.knownDraftIds.has(draft.draftId)) {
      rt.knownDraftIds.add(draft.draftId);
      if (draft.status === "pending") {
        sendEvent(rt, { type: "draft_proposed", draft });
      }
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

export async function dingtalkPlugin(rt: MainRuntime) {
  return (await rt.configStore.listPlugins()).find((plugin) => plugin.id === "veloom.connector.dingtalk");
}

export async function probeDingtalkConnector(
  rt: MainRuntime,
  profile?: string,
  auto = false
): Promise<DingTalkConnectorStatus> {
  const plugin = await dingtalkPlugin(rt);
  if (auto && !plugin?.enabled) throw new Error("钉钉连接器已停用");
  return probeDws(plugin?.settings?.cliCommand?.trim() || "dws", profile);
}

export async function closeLiveSession(rt: MainRuntime, sessionId: string): Promise<void> {
  const existing = rt.liveSessions.get(sessionId);
  if (!existing) return;
  rt.liveSessions.delete(sessionId);
  await existing.client.close();
}

export async function closeAllLiveSessions(rt: MainRuntime): Promise<void> {
  rt.liveSessionRevision++;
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
  versionArgs: string[] = ["--version"]
): Promise<CliProbeResult> {
  const clean = command.trim();
  if (!clean || /[\r\n\0]/.test(clean)) {
    return { command: clean, installed: false, cliPath: null, version: null, error: "命令格式无效" };
  }
  const extraPaths = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin")];
  const mergedPath = [process.env.PATH ?? "", ...extraPaths].filter(Boolean).join(":");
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

  const args = versionArgs.length > 0 ? versionArgs : ["--version"];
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
