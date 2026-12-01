import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { watch as fsWatch, type FSWatcher } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, safeStorage, shell, Tray } from "electron";
import type * as acp from "@agentclientprotocol/sdk";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  AcpGatewaySession,
  buildApiProviderConfigState,
  buildApiProviderInfo,
  detectProviders,
  ExternalMcpBridge,
  extractApiProfileId,
  extractProviderConfigState,
  fetchApiModels,
  isApiProviderId,
  runApiTurn,
  testApiProfile,
  type ApiChatTurnMessage,
  type ApiToolDefinition,
  type ApiToolExecResult,
} from "../../../packages/acp-gateway/src/index.js";
import { ConfigStore, type SecretCodec } from "../../../packages/config-store/src/store.js";
import {
  DEFAULT_LOOM_DIR,
  deleteLoomNote,
  ensureLoomInitialized,
  getLoomContextInjection,
  readLoomFile,
  readLoomOverview,
  resolveLoomDir,
  sanitizeSlug,
  searchLoomNotes,
  updateLoomSummary,
  upsertLoomNote,
  writeLoomFile,
} from "../../../packages/context-loom/src/loom.js";
import {
  applyStreamEventToBlocks,
  extractLegacySummaryFromBlocks,
} from "../../../packages/shared/src/timeline.js";
import type {
  ActiveCanvasState,
  ApiProviderProfile,
  CanvasDraftRecord,
  DingTalkConnectorStatus,
  FileEntry,
  GlobalSearchItem,
  McpServerConfig,
  McpTestResult,
  PermissionPolicy,
  PermissionRequestPayload,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ScheduledTaskInput,
  StreamEvent,
  TimelineBlock,
  ToolCallItem,
  TurnStage,
} from "../../../packages/shared/src/types.js";
import { VeloomDatabase } from "./database.js";
import { readOfficePreviewData } from "./office-preview.js";
import { TaskScheduler, validateCronExpression } from "./scheduler.js";
import { readSpreadsheetPreview } from "./spreadsheet.js";

const execFileAsync = promisify(execFile);

const currentDir = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(currentDir, "../..");
const dataDir = join(app.getPath("userData"), "veloom-data");
const dbPath = join(dataDir, "veloom.sqlite");
const canvasStateFile = join(dataDir, "active-canvas.json");
const mcpDraftStateFile = join(dataDir, "last-mcp-draft.json");
const draftsStateFile = join(dataDir, "pending-drafts.json");
const workspaceMcpScript = join(appRoot, "dist", "workspace-mcp", "server.js");
const bundledPluginsDir = join(appRoot, "plugins");

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let db: VeloomDatabase;
let configStore: ConfigStore;
let scheduler: TaskScheduler;
const knownDraftIds = new Set<string>();
let activeFileWatcher: {
  watcher: FSWatcher;
  filePath: string;
  timer: ReturnType<typeof setTimeout> | null;
} | null = null;
const recentlyWrittenByApp = new Map<string, number>();

interface LiveSessionEntry {
  providerId: ProviderId;
  providerLabel: string;
  projectPath: string;
  client: AcpGatewaySession;
  configState: ProviderConfigState;
  inTurn: boolean;
  loomInjected: boolean;
  handoffInjected: boolean;
  approvedPermissionKeys: Set<string>;
  currentBlocks: TimelineBlock[];
  lastStageKey: string | null;
}

const liveSessions = new Map<string, LiveSessionEntry>();
const activeApiAborts = new Map<string, AbortController>();
const apiSessionApprovedPermissions = new Map<string, Set<string>>();
const pendingPermissions = new Map<string, (optionId: string | null) => void>();
const providerConfigCache = new Map<ProviderId, ProviderConfigState>();
const providerProbeInFlight = new Map<ProviderId, Promise<ProviderConfigState>>();
const autoTitleEligibleSessions = new Set<string>();

function createElectronSecretCodec(): SecretCodec {
  return {
    isAvailable: () => {
      try {
        return safeStorage.isEncryptionAvailable();
      } catch {
        return false;
      }
    },
    encrypt: (plaintext: string) => safeStorage.encryptString(plaintext).toString("base64"),
    decrypt: (ciphertextBase64: string) => safeStorage.decryptString(Buffer.from(ciphertextBase64, "base64")),
  };
}

async function requestDirectPermission(
  sessionId: string,
  params: {
    kind: string;
    title: string;
    summary: string;
    permKey: string;
    isReadOnly?: boolean;
  }
): Promise<boolean> {
  const policy = await configStore.getPermissionPolicy();
  if (params.isReadOnly && policy.autoApproveProjectReads) {
    return true;
  }
  const approvedSet = apiSessionApprovedPermissions.get(sessionId) ?? new Set<string>();
  if (policy.rememberSessionApprovals && approvedSet.has(params.permKey)) {
    return true;
  }

  const requestId = randomUUID();
  const payload: PermissionRequestPayload = {
    requestId,
    sessionId,
    title: params.title,
    kind: params.kind,
    summary: params.summary,
    options: [
      { optionId: "allow_once", name: "本次允许", kind: "allow_once" },
      { optionId: "allow_always", name: "本会话同类操作始终允许", kind: "allow_always" },
      { optionId: "reject", name: "拒绝", kind: "reject_once" },
    ],
  };

  sendEvent({ type: "turn_stage", sessionId, stage: "waiting_permission", label: `等待你的确认：${params.title}` });
  sendEvent({ type: "permission_request", sessionId, request: payload });

  const chosen = await new Promise<string | null>((resolveChoice) => {
    pendingPermissions.set(requestId, resolveChoice);
  });

  if (chosen === "allow_once" || chosen === "allow_always") {
    if (chosen === "allow_always" || policy.rememberSessionApprovals) {
      approvedSet.add(params.permKey);
      apiSessionApprovedPermissions.set(sessionId, approvedSet);
    }
    sendEvent({ type: "turn_stage", sessionId, stage: "tooling", label: `已确认，继续执行：${params.title}` });
    return true;
  }

  sendEvent({ type: "turn_stage", sessionId, stage: "waiting_response", label: "已拒绝该操作，等待模型继续…" });
  return false;
}

function emitStage(sessionId: string, entry: LiveSessionEntry | null, stage: TurnStage, label: string): void {
  const key = `${stage}:${label}`;
  if (entry && entry.lastStageKey === key) return;
  if (entry) entry.lastStageKey = key;
  sendEvent({ type: "turn_stage", sessionId, stage, label });
}

function findActiveRunningTool(blocks: TimelineBlock[]): ToolCallItem | null {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const b = blocks[i];
    if (b.type === "tool" && (b.tool.status === "in_progress" || b.tool.status === "pending")) {
      return b.tool;
    }
  }
  return null;
}

function emptyProviderConfig(providerId: ProviderId): ProviderConfigState {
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

function sendEvent(event: StreamEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("veloom:event", event);
  }
}

function assertInsideProject(targetPath: string, projectRoot: string): string {
  const resolvedRoot = resolve(projectRoot);
  const resolvedTarget = resolve(targetPath);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + sep)) {
    throw new Error("访问路径超出当前项目目录授权范围");
  }
  return resolvedTarget;
}

function summarizePermission(params: acp.RequestPermissionRequest): { title: string; kind: string; summary: string } {
  const tc = params.toolCall;
  const title = tc?.title || tc?.kind || "执行操作";
  const kind = tc?.kind || "other";
  if (title.includes("veloom_get_canvas_selection")) {
    return { title: "读取当前工作台选区", kind, summary: "允许 AI 读取你在 Veloom 中打开的文件与选中段落。" };
  }
  if (title.includes("veloom_propose_mindmap_edit")) {
    return {
      title: "提交思维导图修订建议",
      kind,
      summary: "允许 AI 向当前思维导图提交结构化修订草稿（需你在画布中勾选确认才会写入）。",
    };
  }
  if (title.includes("veloom_propose_edit")) {
    return { title: "提交修订草稿", kind, summary: "允许 AI 向 Veloom 提交待审修订草稿（不会直接覆盖原文件）。" };
  }
  if (kind === "edit" || kind === "delete" || kind === "move") {
    return { title, kind, summary: "AI 请求修改、移动或删除本地文件，请确认是否放行。" };
  }
  if (kind === "execute") {
    return { title, kind, summary: "AI 请求在项目目录内执行命令或工具，请确认是否放行。" };
  }
  return { title, kind, summary: `AI 请求执行「${title}」，请确认是否允许。` };
}

function isReadOnlyPermission(params: acp.RequestPermissionRequest): boolean {
  const tc = params.toolCall;
  const kind = (tc?.kind || "").toLowerCase();
  const title = (tc?.title || "").toLowerCase();
  if (kind === "read" || kind === "search" || kind === "fetch") return true;
  if (
    title.includes("veloom_get_canvas_selection") ||
    title.includes("veloom_loom_read_summary") ||
    title.includes("veloom_loom_search") ||
    title.includes("veloom_loom_read_note")
  ) {
    return true;
  }
  return false;
}

function getPermissionKey(params: acp.RequestPermissionRequest): string {
  const kind = params.toolCall?.kind || "other";
  const title = (params.toolCall?.title || "").trim().slice(0, 80);
  return `${kind}::${title}`;
}

function pickAllowOption(options: acp.PermissionOption[]): acp.PermissionOption | undefined {
  return (
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always") ??
    options.find((o) => String(o.kind).toLowerCase().startsWith("allow"))
  );
}

function markAppWritten(filePath: string): void {
  recentlyWrittenByApp.set(resolve(filePath), Date.now());
}

function stopActiveFileWatcher(): void {
  if (!activeFileWatcher) return;
  if (activeFileWatcher.timer) {
    clearTimeout(activeFileWatcher.timer);
  }
  try {
    activeFileWatcher.watcher.close();
  } catch {
    // ignore watcher close error
  }
  activeFileWatcher = null;
}

function watchProjectFile(safeFile: string): void {
  const normalized = resolve(safeFile);
  if (activeFileWatcher?.filePath === normalized) return;
  stopActiveFileWatcher();
  const dir = dirname(normalized);
  const targetName = basename(normalized);
  try {
    const watcher = fsWatch(dir, (_eventType, filename) => {
      if (filename && filename.toString() !== targetName) return;
      if (!activeFileWatcher || activeFileWatcher.filePath !== normalized) return;
      if (activeFileWatcher.timer) clearTimeout(activeFileWatcher.timer);
      activeFileWatcher.timer = setTimeout(() => {
        const lastWritten = recentlyWrittenByApp.get(normalized) ?? 0;
        if (Date.now() - lastWritten < 750) return;
        sendEvent({ type: "file_changed", filePath: normalized });
      }, 240);
    });
    watcher.on("error", () => {
      stopActiveFileWatcher();
    });
    activeFileWatcher = { watcher, filePath: normalized, timer: null };
  } catch {
    activeFileWatcher = null;
  }
}

function buildConversationHandoff(sessionId: string, excludeMessageId?: string): string | null {
  const all = db.listMessages(sessionId).filter((m) => m.id !== excludeMessageId);
  if (all.length === 0) return null;
  const recent = all.slice(-8);
  const lines: string[] = [];
  let totalChars = 0;
  const MAX_TOTAL = 6000;
  const MAX_TURN = 750;
  for (const msg of recent) {
    const roleLabel = msg.role === "user" ? "用户" : msg.role === "assistant" ? "助手" : "系统";
    const body = (msg.content || "").trim();
    if (!body) continue;
    const clipped = body.length > MAX_TURN ? `${body.slice(0, MAX_TURN)}…` : body;
    const line = `[${roleLabel}]: ${clipped}`;
    if (totalChars + line.length > MAX_TOTAL) break;
    lines.push(line);
    totalChars += line.length;
  }
  if (lines.length === 0) return null;
  return [
    "<veloom_conversation_handoff>",
    "以下是当前对话在此前的历史摘要（因切换 AI 引擎或重启应用重新建立了 ACP 会话）。请自然承接上下文继续回答用户的最新请求，无需重复开场白：",
    ...lines,
    "</veloom_conversation_handoff>",
  ].join("\n");
}

async function buildPromptBlocks(params: {
  text: string;
  attachments?: PromptAttachment[];
  projectRoot: string;
  loomInjection?: string | null;
  handoff?: string | null;
}): Promise<acp.ContentBlock[]> {
  const textParts: string[] = [];
  if (params.loomInjection) {
    textParts.push(params.loomInjection);
  }
  if (params.handoff) {
    textParts.push(params.handoff);
  }

  const refLines: string[] = [];
  const imageBlocks: acp.ContentBlock[] = [];
  const attachments = params.attachments ?? [];

  for (const att of attachments) {
    if (att.kind === "image" && att.dataBase64) {
      imageBlocks.push({
        type: "image",
        mimeType: att.mimeType || "image/png",
        data: att.dataBase64,
      });
    } else if (att.kind === "file" && att.path) {
      let snippet = "";
      try {
        const safePath = assertInsideProject(att.path, params.projectRoot);
        const ext = extname(safePath).toLowerCase();
        const textExts = new Set([".md", ".markdown", ".txt", ".json", ".ts", ".tsx", ".js", ".jsx", ".css", ".html", ".csv", ".yaml", ".yml", ".vmap"]);
        if (textExts.has(ext)) {
          const raw = await readFile(safePath, "utf8");
          snippet = raw.length > 5000 ? `${raw.slice(0, 5000)}\n…（已截断）` : raw;
        }
      } catch {
        snippet = "";
      }
      refLines.push(
        snippet
          ? `[引用空间文件: ${att.relativePath || att.name} (${att.path})]\n\`\`\`\n${snippet}\n\`\`\``
          : `[引用空间文件: ${att.relativePath || att.name} (${att.path})]`
      );
    } else if (att.kind === "loom_note") {
      let snippet = att.previewText ?? "";
      if (!snippet && att.relativePath) {
        try {
          const loom = await getLoomPluginState();
          const res = await readLoomFile(loom.dir, att.relativePath);
          snippet = res.content.length > 5000 ? `${res.content.slice(0, 5000)}\n…（已截断）` : res.content;
        } catch {
          snippet = "";
        }
      }
      refLines.push(
        snippet
          ? `[引用脉络笔记: ${att.name} (${att.relativePath || att.path || ""})]\n\`\`\`markdown\n${snippet}\n\`\`\``
          : `[引用脉络笔记: ${att.name}]`
      );
    }
  }

  if (refLines.length > 0) {
    textParts.push(`<veloom_referenced_context>\n${refLines.join("\n\n")}\n</veloom_referenced_context>`);
  }

  const userText = params.text.trim() || (imageBlocks.length > 0 ? "请结合附带的图片内容进行说明与处理。" : "请结合附带的参考内容进行说明与处理。");
  textParts.push(userText);

  const blocks: acp.ContentBlock[] = [{ type: "text", text: textParts.join("\n\n") }, ...imageBlocks];
  return blocks;
}

async function testMcpServerConfig(srv: McpServerConfig): Promise<McpTestResult> {
  const started = Date.now();
  const client = new McpClient({ name: "veloom-mcp-tester", version: "0.1.0" });
  let transport: StdioClientTransport | StreamableHTTPClientTransport | null = null;
  const timeoutMs = 12000;

  try {
    if (srv.transport === "stdio") {
      if (!srv.command?.trim()) {
        return { ok: false, latencyMs: Date.now() - started, tools: [], error: "缺少启动命令 (command)" };
      }
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === "string") env[k] = v;
      }
      env.PATH = `${env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin`;
      for (const [k, v] of Object.entries(srv.env ?? {})) {
        env[k] = v;
      }
      transport = new StdioClientTransport({
        command: srv.command.trim(),
        args: srv.args ?? [],
        env,
        stderr: "pipe",
      });
    } else if (srv.transport === "http") {
      if (!srv.url?.trim()) {
        return { ok: false, latencyMs: Date.now() - started, tools: [], error: "缺少服务 URL" };
      }
      transport = new StreamableHTTPClientTransport(new URL(srv.url.trim()));
    } else {
      return { ok: false, latencyMs: Date.now() - started, tools: [], error: `不支持的传输方式: ${String(srv.transport)}` };
    }

    const res = await Promise.race([
      (async () => {
        await client.connect(transport!);
        return client.listTools();
      })(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("连接超时（12 秒）")), timeoutMs)),
    ]);

    return {
      ok: true,
      latencyMs: Date.now() - started,
      tools: (res.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description,
      })),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      tools: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      await client.close();
    } catch {
      // ignore close errors
    }
    try {
      await transport?.close();
    } catch {
      // ignore transport close errors
    }
  }
}

function createTrayIcon(): Electron.NativeImage {
  // 36x36 @2x (18pt) crisp monochrome geometric V-mark template icon
  const size = 36;
  const buf = Buffer.alloc(size * size * 4, 0);
  const plot = (x: number, y: number, alpha = 255): void => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= size || iy < 0 || iy >= size) return;
    const idx = (iy * size + ix) * 4;
    buf[idx] = 0;
    buf[idx + 1] = 0;
    buf[idx + 2] = 0;
    buf[idx + 3] = Math.max(buf[idx + 3], alpha);
  };
  const drawThickLine = (x0: number, y0: number, x1: number, y1: number, radius: number): void => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2;
    for (let i = 0; i <= steps; i += 1) {
      const t = steps === 0 ? 0 : i / steps;
      const cx = x0 + (x1 - x0) * t;
      const cy = y0 + (y1 - y0) * t;
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          if (dx * dx + dy * dy <= radius * radius) {
            plot(cx + dx, cy + dy, 255);
          }
        }
      }
    }
  };
  // Outer rounded frame corners + crisp V loom strokes
  drawThickLine(7, 8, 17.5, 28, 2.2);
  drawThickLine(29, 8, 18.5, 28, 2.2);
  drawThickLine(13, 8, 18, 18, 1.3);
  drawThickLine(23, 8, 18, 18, 1.3);
  const img = nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 });
  img.setTemplateImage(true);
  return img;
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function refreshTrayMenu(): void {
  if (!tray || tray.isDestroyed()) return;
  let enabledCount = 0;
  try {
    enabledCount = db?.listAllEnabledScheduledTasks().length ?? 0;
  } catch {
    enabledCount = 0;
  }
  const menu = Menu.buildFromTemplate([
    { label: `Veloom · 后台定时任务 (${enabledCount} 个运行中)`, enabled: false },
    { type: "separator" },
    { label: "打开 Veloom 主窗口", click: () => showMainWindow() },
    {
      label: "隐藏窗口到菜单栏",
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
      },
    },
    { type: "separator" },
    {
      label: "退出 Veloom",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setToolTip(`Veloom (${enabledCount} 个定时任务运行中)`);
  tray.setContextMenu(menu);
}

function ensureTray(): void {
  if (process.env.VELOOM_SMOKE_TEST === "1") return;
  if (tray && !tray.isDestroyed()) {
    refreshTrayMenu();
    return;
  }
  try {
    tray = new Tray(createTrayIcon());
    tray.on("double-click", () => showMainWindow());
    refreshTrayMenu();
  } catch {
    tray = null;
  }
}

async function readDraftsFromDisk(): Promise<CanvasDraftRecord[]> {
  try {
    const raw = await readFile(draftsStateFile, "utf8");
    const parsed = JSON.parse(raw) as CanvasDraftRecord[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeDraftsToDisk(drafts: CanvasDraftRecord[]): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(draftsStateFile, JSON.stringify(drafts.slice(0, 50), null, 2), "utf8");
}

async function syncNewDraftsFromDisk(): Promise<void> {
  const drafts = await readDraftsFromDisk();
  for (const draft of drafts) {
    if (!knownDraftIds.has(draft.draftId)) {
      knownDraftIds.add(draft.draftId);
      if (draft.status === "pending") {
        sendEvent({ type: "draft_proposed", draft });
      }
    }
  }
}

const naturalFileCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

async function walkProjectFiles(
  rootDir: string,
  dirPath = rootDir,
  depth = 0,
  acc: FileEntry[] = [],
  includeHidden = false
): Promise<FileEntry[]> {
  if (depth > 5 || acc.length >= 600) return acc;
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (acc.length >= 600) break;
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    if (!includeHidden && entry.name.startsWith(".")) continue;
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await walkProjectFiles(rootDir, fullPath, depth + 1, acc, includeHidden);
    } else if (entry.isFile()) {
      let size = 0;
      try {
        size = (await stat(fullPath)).size;
      } catch {
        size = 0;
      }
      acc.push({
        name: entry.name,
        path: fullPath,
        relativePath: relative(rootDir, fullPath),
        isDirectory: false,
        size,
        ext: extname(entry.name).toLowerCase(),
      });
    }
  }
  return acc;
}

async function getLoomPluginState(loomId?: string): Promise<{
  enabled: boolean;
  loomId: string | null;
  loomName: string;
  dir: string;
}> {
  const [plugins, registry] = await Promise.all([
    configStore.listPlugins(),
    configStore.getLoomRegistry(DEFAULT_LOOM_DIR),
  ]);
  const loomPlugin = plugins.find((p) => p.id === "veloom.context-loom");
  const target =
    (loomId ? registry.looms.find((l) => l.id === loomId) : null) ??
    registry.looms.find((l) => l.id === registry.activeLoomId) ??
    registry.looms[0];
  const rawDir = target?.dir || loomPlugin?.settings?.loomDir || DEFAULT_LOOM_DIR;
  return {
    enabled: Boolean(loomPlugin?.enabled),
    loomId: target?.id ?? null,
    loomName: target?.name ?? "默认脉络",
    dir: resolveLoomDir(rawDir),
  };
}

async function probeDingtalkConnector(): Promise<DingTalkConnectorStatus> {
  const plugins = await configStore.listPlugins();
  const dt = plugins.find((p) => p.id === "veloom.connector.dingtalk");
  const cliCommand = dt?.settings?.cliCommand?.trim() || "dws";

  let cliPath: string | null = null;
  let version: string | null = null;
  try {
    const { stdout } = await execFileAsync("/usr/bin/which", [cliCommand], {
      env: { ...process.env, PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin` },
      timeout: 4000,
    });
    cliPath = stdout.trim().split("\n")[0] || null;
  } catch {
    cliPath = null;
  }

  if (cliPath) {
    try {
      const { stdout } = await execFileAsync(cliPath, ["--version"], { timeout: 4000 });
      version = stdout.trim().split("\n")[0] || null;
    } catch {
      version = null;
    }
  }

  let skillsCount = 0;
  try {
    const entries = await readdir(join(homedir(), ".agents", "skills"), { withFileTypes: true });
    skillsCount = entries.filter((e) => e.isDirectory() && e.name.startsWith("dingtalk-")).length;
  } catch {
    skillsCount = 0;
  }

  return {
    installed: Boolean(cliPath),
    cliPath,
    version,
    skillsCount,
    ready: Boolean(cliPath),
  };
}

async function closeAllLiveSessions(): Promise<void> {
  for (const id of Array.from(liveSessions.keys())) {
    await closeLiveSession(id);
  }
}

async function buildMcpServersForSession(projectName: string): Promise<acp.McpServer[]> {
  const loom = await getLoomPluginState();
  const workspaceEnv: Array<{ name: string; value: string }> = [
    { name: "ELECTRON_RUN_AS_NODE", value: "1" },
    { name: "VELOOM_WORKSPACE_NAME", value: projectName },
    { name: "VELOOM_CANVAS_STATE_FILE", value: canvasStateFile },
    { name: "VELOOM_MCP_STATE_FILE", value: mcpDraftStateFile },
    { name: "VELOOM_DRAFTS_FILE", value: draftsStateFile },
  ];
  if (loom.enabled) {
    await ensureLoomInitialized(loom.dir);
    workspaceEnv.push({ name: "VELOOM_LOOM_DIR", value: loom.dir });
  }

  const servers: acp.McpServer[] = [
    {
      name: "veloom-workspace",
      command: process.execPath,
      args: [workspaceMcpScript],
      env: workspaceEnv,
    },
  ];

  const userServers = await configStore.listMcpServers();
  for (const srv of userServers) {
    if (!srv.enabled) continue;
    if (srv.transport === "stdio" && srv.command) {
      servers.push({
        name: srv.name,
        command: srv.command,
        args: srv.args ?? [],
        env: Object.entries(srv.env ?? {}).map(([name, value]) => ({ name, value })),
      });
    } else if (srv.transport === "http" && srv.url) {
      servers.push({
        type: "http",
        name: srv.name,
        url: srv.url,
        headers: [],
      });
    }
  }
  return servers;
}

async function probeProviderConfig(providerId: ProviderId, cwd: string): Promise<ProviderConfigState> {
  if (isApiProviderId(providerId)) {
    const profileId = extractApiProfileId(providerId);
    const profiles = await configStore.listApiProfiles();
    const profile = profiles.find((p) => p.id === profileId);
    if (!profile) return emptyProviderConfig(providerId);
    const cfg = buildApiProviderConfigState(profile);
    providerConfigCache.set(providerId, cfg);
    return cfg;
  }
  const cached = providerConfigCache.get(providerId);
  if (cached && (cached.models.length > 0 || cached.thoughtLevels.length > 0)) {
    return cached;
  }
  const existingPromise = providerProbeInFlight.get(providerId);
  if (existingPromise) return existingPromise;

  const task = (async () => {
    const providers = await detectProviders(appRoot);
    const provider = providers.find((p) => p.id === providerId);
    if (!provider || !provider.ready || !provider.launchCommand) {
      return emptyProviderConfig(providerId);
    }
    const probeClient = new AcpGatewaySession({
      command: provider.launchCommand,
      args: provider.launchArgs,
      cwd,
    });
    try {
      await Promise.race([
        probeClient.connect(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("probe connect timeout")), 15000)),
      ]);
      const created = await Promise.race([
        probeClient.createSession({ cwd, mcpServers: [] }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("probe session timeout")), 15000)),
      ]);
      const state = extractProviderConfigState(providerId, created.configOptions);
      providerConfigCache.set(providerId, state);
      return state;
    } catch {
      return emptyProviderConfig(providerId);
    } finally {
      await probeClient.close();
      providerProbeInFlight.delete(providerId);
    }
  })();

  providerProbeInFlight.set(providerId, task);
  return task;
}

async function closeLiveSession(sessionId: string): Promise<void> {
  const existing = liveSessions.get(sessionId);
  if (!existing) return;
  liveSessions.delete(sessionId);
  await existing.client.close();
}

async function ensureLiveSession(sessionId: string, emitStartupStages = false): Promise<LiveSessionEntry> {
  const session = db.getSession(sessionId);
  if (!session) throw new Error("会话不存在");
  const project = db.getProject(session.projectId);
  if (!project) throw new Error("关联项目不存在");

  const existing = liveSessions.get(sessionId);
  if (existing && existing.providerId === session.providerId && existing.client.isConnected) {
    return existing;
  }
  if (existing) {
    await closeLiveSession(sessionId);
  }

  const providers = await detectProviders(appRoot);
  const provider = providers.find((p) => p.id === session.providerId);
  if (!provider || !provider.ready || !provider.launchCommand) {
    throw new Error(`引擎「${session.providerId}」尚未就绪，请先确认对应 CLI 已安装。`);
  }

  const entry: LiveSessionEntry = {
    providerId: session.providerId,
    providerLabel: provider.label,
    projectPath: project.path,
    client: null as unknown as AcpGatewaySession,
    configState: emptyProviderConfig(session.providerId),
    inTurn: false,
    loomInjected: false,
    handoffInjected: false,
    approvedPermissionKeys: new Set(),
    currentBlocks: [],
    lastStageKey: null,
  };

  if (emitStartupStages) {
    emitStage(sessionId, entry, "connecting", `正在启动 ${provider.label} 引擎…`);
  }

  const client = new AcpGatewaySession({
    command: provider.launchCommand,
    args: provider.launchArgs,
    cwd: project.path,
    onEvent: (ev) => {
      if (ev.type === "config_option_update") {
        entry.configState = extractProviderConfigState(entry.providerId, ev.configOptions);
        providerConfigCache.set(entry.providerId, entry.configState);
        sendEvent({ type: "config_updated", sessionId, config: entry.configState });
        return;
      }

      if (ev.type === "available_commands_update") {
        sendEvent({ type: "commands_updated", sessionId, commands: ev.commands });
        return;
      }

      if (ev.type === "usage_update") {
        sendEvent({ type: "usage_update", sessionId, usage: ev.usage });
        return;
      }

      if (ev.type === "session_info_update") {
        const nextTitle = ev.title?.trim();
        if (nextTitle && autoTitleEligibleSessions.has(sessionId)) {
          try {
            const updated = db.renameSession(sessionId, nextTitle.slice(0, 40));
            autoTitleEligibleSessions.delete(sessionId);
            sendEvent({ type: "session_updated", sessionId, session: updated });
          } catch {
            // ignore rename failure
          }
        }
        return;
      }

      let streamEvent: StreamEvent | null = null;

      if (ev.type === "text_delta") {
        if (!ev.text) return;
        streamEvent = { type: "text_delta", sessionId, text: ev.text };
        emitStage(sessionId, entry, "responding", "正在生成回复…");
      } else if (ev.type === "thought_delta") {
        if (!ev.text) return;
        streamEvent = { type: "thought_delta", sessionId, text: ev.text };
        emitStage(sessionId, entry, "thinking", "思考中…");
      } else if (ev.type === "tool_call") {
        const tool: ToolCallItem = {
          toolCallId: ev.toolCallId,
          title: ev.title,
          name: ev.name,
          kind: ev.kind,
          status: ev.status,
          locations: ev.locations,
          inputPreview: ev.inputPreview,
          outputPreview: ev.outputPreview,
          diffs: ev.diffs,
        };
        streamEvent = { type: "tool_call", sessionId, tool };
        if (ev.status === "pending" || ev.status === "in_progress") {
          emitStage(sessionId, entry, "tooling", `正在执行：${ev.title}`);
        }
      } else if (ev.type === "tool_call_update") {
        streamEvent = {
          type: "tool_call_update",
          sessionId,
          toolCallId: ev.toolCallId,
          title: ev.title,
          name: ev.name,
          kind: ev.kind,
          status: ev.status,
          locations: ev.locations,
          inputPreview: ev.inputPreview,
          outputPreview: ev.outputPreview,
          diffs: ev.diffs,
        };
      } else if (ev.type === "plan_update") {
        streamEvent = {
          type: "plan_update",
          sessionId,
          planId: ev.planId,
          format: ev.format,
          entries: ev.entries,
          markdown: ev.markdown,
          path: ev.path,
        };
        emitStage(sessionId, entry, "planning", "正在更新任务计划…");
      } else if (ev.type === "plan_removed") {
        streamEvent = { type: "plan_removed", sessionId, planId: ev.planId };
      } else if (ev.type === "notice") {
        streamEvent = {
          type: "notice",
          sessionId,
          severity: ev.severity,
          title: ev.title,
          description: ev.description,
        };
      } else if (ev.type === "compaction_update") {
        streamEvent = {
          type: "compaction_update",
          sessionId,
          compactionId: ev.compactionId,
          status: ev.status,
          summary: ev.summary,
          summaryDelta: ev.summaryDelta,
          error: ev.error,
        };
        if (ev.status === "in_progress") {
          emitStage(sessionId, entry, "compacting", "正在压缩上下文…");
        }
      }

      if (!streamEvent) return;

      if (entry.inTurn) {
        entry.currentBlocks = applyStreamEventToBlocks(entry.currentBlocks, streamEvent);
      }
      sendEvent(streamEvent);

      if (ev.type === "tool_call_update") {
        if (ev.status === "completed") {
          void syncNewDraftsFromDisk();
        }
        const running = findActiveRunningTool(entry.currentBlocks);
        if (running) {
          emitStage(sessionId, entry, "tooling", `正在执行：${running.title}`);
        } else if (ev.status === "completed" || ev.status === "failed") {
          emitStage(sessionId, entry, "waiting_response", "工具已完成，等待模型继续…");
        }
      }
    },
    onPermission: async (params) => {
      const policy = await configStore.getPermissionPolicy();
      const permKey = getPermissionKey(params);
      const allowOpt = pickAllowOption(params.options);

      if (allowOpt && policy.autoApproveProjectReads && isReadOnlyPermission(params)) {
        return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
      }
      if (allowOpt && policy.rememberSessionApprovals && entry.approvedPermissionKeys.has(permKey)) {
        return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
      }

      const requestId = randomUUID();
      const summary = summarizePermission(params);
      const payload: PermissionRequestPayload = {
        requestId,
        sessionId,
        title: summary.title,
        kind: summary.kind,
        summary: summary.summary,
        options: params.options.map((o) => ({
          optionId: o.optionId,
          name: o.name,
          kind: o.kind,
        })),
      };
      emitStage(sessionId, entry, "waiting_permission", `等待你的确认：${summary.title}`);
      sendEvent({ type: "permission_request", sessionId, request: payload });
      const chosenOptionId = await new Promise<string | null>((resolveChoice) => {
        pendingPermissions.set(requestId, resolveChoice);
      });
      if (!chosenOptionId) {
        emitStage(sessionId, entry, "waiting_response", "已取消该操作，等待模型响应…");
        return { outcome: { outcome: "cancelled" } };
      }
      const chosenOpt = params.options.find((o) => o.optionId === chosenOptionId);
      if (
        chosenOpt &&
        String(chosenOpt.kind).toLowerCase().startsWith("allow") &&
        (policy.rememberSessionApprovals || chosenOpt.kind === "allow_always")
      ) {
        entry.approvedPermissionKeys.add(permKey);
      }
      emitStage(sessionId, entry, "tooling", `已确认，继续执行：${summary.title}`);
      return { outcome: { outcome: "selected", optionId: chosenOptionId } };
    },
  });

  entry.client = client;
  await client.connect();
  if (emitStartupStages) {
    emitStage(sessionId, entry, "creating_session", "正在建立 ACP 会话与挂载 MCP…");
  }
  const mcpServers = await buildMcpServersForSession(project.name);
  const loom = await getLoomPluginState();
  const additionalDirectories = loom.enabled ? [loom.dir] : [];
  const created = await client.createSession({
    cwd: project.path,
    mcpServers,
    additionalDirectories,
  });
  entry.configState = extractProviderConfigState(session.providerId, created.configOptions);

  // Sync persisted model & thinking level into the newly launched ACP session
  if (session.modelId && entry.configState.modelConfigId && session.modelId !== entry.configState.currentModelId) {
    try {
      const updated = await client.setConfigOption(entry.configState.modelConfigId, session.modelId);
      entry.configState = extractProviderConfigState(session.providerId, updated.configOptions);
    } catch {
      // keep default if model no longer exists
    }
  }
  if (
    session.thoughtLevel &&
    entry.configState.thoughtConfigId &&
    session.thoughtLevel !== entry.configState.currentThoughtLevel
  ) {
    try {
      const updated = await client.setConfigOption(entry.configState.thoughtConfigId, session.thoughtLevel);
      entry.configState = extractProviderConfigState(session.providerId, updated.configOptions);
    } catch {
      // keep default if thought level not valid for selected model
    }
  }

  providerConfigCache.set(session.providerId, entry.configState);
  db.updateSessionAcpId(sessionId, created.sessionId);
  liveSessions.set(sessionId, entry);
  sendEvent({ type: "config_updated", sessionId, config: entry.configState });
  return entry;
}

async function buildApiSkillsInjection(projectRoot: string): Promise<string | null> {
  try {
    const skills = await configStore.listSkills(projectRoot);
    if (skills.length === 0) return null;
    const lines = skills.slice(0, 20).map(
      (s) => `- **${s.name}** (${s.scope}): ${s.description || "无摘要"} — 规则路径：\`${s.path}\``
    );
    return [
      "<veloom_active_skills>",
      "以下是当前工作区已安装的技能（Skills）。若用户任务命中某技能，可按需参考对应规范：",
      ...lines,
      "</veloom_active_skills>",
    ].join("\n");
  } catch {
    return null;
  }
}

async function buildApiWorkspaceToolset(
  projectRoot: string,
  projectName: string,
  opts?: { sessionId?: string | null; interactive?: boolean }
): Promise<{
  tools: ApiToolDefinition[];
  executeTool: (name: string, args: Record<string, unknown>) => Promise<ApiToolExecResult>;
  dispose: () => Promise<void>;
  mcpWarnings: string[];
}> {
  const interactive = Boolean(opts?.interactive && opts?.sessionId);
  const sessionId = opts?.sessionId ?? null;
  const loom = await getLoomPluginState();
  const mcpBridge = new ExternalMcpBridge();
  let mcpTools: ApiToolDefinition[] = [];
  let mcpWarnings: string[] = [];
  try {
    const userMcpServers = await configStore.listMcpServers();
    const res = await mcpBridge.connectServers(userMcpServers);
    mcpTools = res.tools;
    mcpWarnings = res.warnings;
  } catch (err) {
    mcpWarnings = [`加载外部 MCP 失败：${err instanceof Error ? err.message : String(err)}`];
  }

  const tools: ApiToolDefinition[] = [
    {
      name: "list_project_files",
      kind: "search",
      description: "List files in the current local Veloom project workspace (or a subdirectory).",
      inputSchema: {
        type: "object",
        properties: {
          subdir: { type: "string", description: "Optional relative subdirectory path" },
        },
      },
    },
    {
      name: "read_project_file",
      kind: "read",
      description: "Read UTF-8 text content of a file inside the current project directory.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative or absolute path inside the project" },
        },
        required: ["path"],
      },
    },
    {
      name: "write_project_file",
      kind: "edit",
      description: "Create or overwrite a UTF-8 text file inside the current project directory (requires user confirmation).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative or absolute path inside the project" },
          content: { type: "string", description: "Full UTF-8 file content to write" },
        },
        required: ["path", "content"],
      },
    },
    {
      name: "veloom_run_command",
      kind: "execute",
      description:
        "Run a shell command inside the current project workspace directory (e.g. git, npm, ls, grep, python3). Requires explicit user permission in interactive chats.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command line to execute inside the project directory" },
          cwd: { type: "string", description: "Optional relative subdirectory inside the project" },
        },
        required: ["command"],
      },
    },
    {
      name: "veloom_get_canvas_selection",
      kind: "read",
      description:
        "Inspect the file, mindmap node, spreadsheet range, or document anchor currently opened by the user in Veloom's right workbench.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "veloom_propose_edit",
      kind: "edit",
      description:
        "Submit a non-destructive edit draft for the user's open document so the user can review the inline diff and accept or reject.",
      inputSchema: {
        type: "object",
        properties: {
          targetId: { type: "string", description: "Relative file path or target ID" },
          filePath: { type: "string", description: "Absolute or relative file path" },
          originalText: { type: "string", description: "Original text snippet to replace" },
          replacement: { type: "string", description: "Proposed replacement text" },
          rationale: { type: "string", description: "Brief explanation of the change" },
        },
        required: ["targetId", "replacement"],
      },
    },
    {
      name: "veloom_propose_mindmap_edit",
      kind: "edit",
      description:
        "Submit structured node/note/link/frame edit operations for the user's open MindMap (.mindmap.json) so the user can selectively review and apply each change.",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string", description: "Optional .mindmap.json path (defaults to active canvas)" },
          rationale: { type: "string", description: "Short summary of the MindMap update" },
          ops: {
            type: "array",
            description: "List of MindMap ops: add_node, update_node, delete_node, add_link, add_frame",
            items: {
              type: "object",
              properties: {
                op: {
                  type: "string",
                  enum: ["add_node", "update_node", "delete_node", "add_link", "add_frame"],
                },
                parentId: { type: "string" },
                nodeId: { type: "string" },
                id: { type: "string" },
                label: { type: "string" },
                note: { type: "string" },
                url: { type: "string" },
                filePath: { type: "string" },
                from: { type: "string" },
                to: { type: "string" },
                name: { type: "string" },
                ids: { type: "array", items: { type: "string" } },
              },
              required: ["op"],
            },
          },
        },
        required: ["ops"],
      },
    },
  ];

  // Append all bridged external MCP tools
  for (const mcpTool of mcpTools) {
    tools.push(mcpTool);
  }

  if (loom.enabled) {
    await ensureLoomInitialized(loom.dir);
    tools.push(
      {
        name: "veloom_loom_read_summary",
        kind: "read",
        description: "Read the user's active 脉络 (Context Loom) L3 SUMMARY.md and L2 INDEX.md.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "veloom_loom_search",
        kind: "search",
        description: "Search the user's active 脉络 L1 topic notes by keyword.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Keywords to search" },
          },
          required: ["query"],
        },
      },
      {
        name: "veloom_loom_read_note",
        kind: "read",
        description: "Read a specific L1 topic note from 脉络 (e.g. notes/work-preferences.md).",
        inputSchema: {
          type: "object",
          properties: {
            relativePath: { type: "string", description: "Relative path or slug of the note" },
          },
          required: ["relativePath"],
        },
      },
      {
        name: "veloom_loom_upsert_note",
        kind: "edit",
        description: "Create or merge-update an L1 topic note in 脉络 and refresh INDEX.md.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            slug: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            summary: { type: "string" },
            content: { type: "string" },
          },
          required: ["title", "content"],
        },
      },
      {
        name: "veloom_loom_update_summary",
        kind: "edit",
        description: "Update the L3 SUMMARY.md of the active 脉络.",
        inputSchema: {
          type: "object",
          properties: { content: { type: "string" } },
          required: ["content"],
        },
      }
    );
  }

  const resolveProjectTarget = (rawPath: string): string => {
    const candidate = rawPath.startsWith("/") ? rawPath : join(projectRoot, rawPath);
    return assertInsideProject(candidate, projectRoot);
  };

  const executeTool = async (name: string, args: Record<string, unknown>): Promise<ApiToolExecResult> => {
    try {
      if (name === "list_project_files") {
        const sub = typeof args.subdir === "string" && args.subdir.trim() ? resolveProjectTarget(args.subdir) : projectRoot;
        const files = await walkProjectFiles(projectRoot, sub);
        return {
          outputText: JSON.stringify(
            files.slice(0, 160).map((f) => ({ path: f.relativePath, size: f.size })),
            null,
            2
          ),
        };
      }

      if (name === "read_project_file") {
        const safePath = resolveProjectTarget(String(args.path ?? ""));
        const raw = await readFile(safePath, "utf8");
        const clipped = raw.length > 24000 ? `${raw.slice(0, 24000)}\n…（已截断，共 ${raw.length} 字符）` : raw;
        return {
          outputText: clipped,
          locations: [{ path: safePath }],
        };
      }

      if (name === "write_project_file") {
        const safePath = resolveProjectTarget(String(args.path ?? ""));
        if (interactive && sessionId) {
          const allowed = await requestDirectPermission(sessionId, {
            kind: "edit",
            title: `写入文件：${relative(projectRoot, safePath) || basename(safePath)}`,
            summary: `AI 请求写入本地文件「${relative(projectRoot, safePath) || basename(safePath)}」，请确认是否允许。`,
            permKey: `edit::write_project_file`,
          });
          if (!allowed) {
            return { outputText: "用户拒绝了写入本地文件的请求。", isError: true };
          }
        }
        const nextContent = String(args.content ?? "");
        let oldText: string | null = null;
        try {
          oldText = await readFile(safePath, "utf8");
        } catch {
          oldText = null;
        }
        await mkdir(dirname(safePath), { recursive: true });
        markAppWritten(safePath);
        await writeFile(safePath, nextContent, "utf8");
        return {
          outputText: JSON.stringify({ ok: true, path: safePath, bytes: Buffer.byteLength(nextContent, "utf8") }),
          locations: [{ path: safePath }],
          diffs: [
            {
              path: safePath,
              oldText: oldText ? oldText.slice(0, 3000) : null,
              newText: nextContent.slice(0, 3000),
            },
          ],
        };
      }

      if (name === "veloom_run_command") {
        const command = String(args.command ?? "").trim();
        if (!command) return { outputText: "命令不能为空", isError: true };
        const runCwd =
          typeof args.cwd === "string" && args.cwd.trim() ? resolveProjectTarget(args.cwd.trim()) : projectRoot;
        if (interactive && sessionId) {
          const allowed = await requestDirectPermission(sessionId, {
            kind: "execute",
            title: `执行命令：${command.slice(0, 72)}`,
            summary: `AI 请求在「${relative(projectRoot, runCwd) || "."}」目录下执行 Shell 命令：\n${command}`,
            permKey: `execute::${command.split(/\s+/)[0] ?? "shell"}`,
          });
          if (!allowed) {
            return { outputText: "用户拒绝了执行该命令的请求。", isError: true };
          }
        }
        try {
          const { stdout, stderr } = await execFileAsync("/bin/zsh", ["-lc", command], {
            cwd: runCwd,
            timeout: 30_000,
            maxBuffer: 512 * 1024,
            env: {
              ...process.env,
              PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin`,
            },
          });
          const merged = [stdout?.trim(), stderr?.trim() ? `[stderr]\n${stderr.trim()}` : ""]
            .filter(Boolean)
            .join("\n\n");
          const clipped =
            merged.length > 20_000 ? `${merged.slice(0, 20_000)}\n…（输出已截断，共 ${merged.length} 字符）` : merged;
          return { outputText: clipped || "（命令执行成功，无输出）" };
        } catch (err) {
          const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
          const combined = [
            `命令执行退出码：${e.code ?? "error"}`,
            e.stdout?.trim() ? `[stdout]\n${e.stdout.trim()}` : "",
            e.stderr?.trim() ? `[stderr]\n${e.stderr.trim()}` : "",
            !e.stdout && !e.stderr ? e.message ?? String(err) : "",
          ]
            .filter(Boolean)
            .join("\n\n");
          return { outputText: combined.slice(0, 16_000), isError: true };
        }
      }

      if (name === "veloom_get_canvas_selection") {
        try {
          const raw = await readFile(canvasStateFile, "utf8");
          return { outputText: raw };
        } catch {
          return {
            outputText: JSON.stringify({ workspaceName: projectName, activeCanvas: null }),
          };
        }
      }

      if (name === "veloom_propose_edit") {
        let activeFile = "";
        let activeSelection = "";
        try {
          const snap = JSON.parse(await readFile(canvasStateFile, "utf8")) as {
            activeCanvas?: ActiveCanvasState | null;
          };
          activeFile = snap.activeCanvas?.filePath ?? "";
          activeSelection = snap.activeCanvas?.selectedText ?? "";
        } catch {
          // ignore
        }
        const rawFilePath = typeof args.filePath === "string" && args.filePath.trim() ? args.filePath.trim() : activeFile;
        const resolvedFile = rawFilePath ? resolveProjectTarget(rawFilePath) : "";
        const draft: CanvasDraftRecord = {
          draftId: `draft-${Date.now()}`,
          targetId: String(args.targetId ?? (resolvedFile ? relative(projectRoot, resolvedFile) : "canvas")),
          filePath: resolvedFile,
          originalText: typeof args.originalText === "string" ? args.originalText : activeSelection,
          replacement: String(args.replacement ?? ""),
          rationale: typeof args.rationale === "string" ? args.rationale : "",
          status: "pending",
          createdAt: new Date().toISOString(),
        };
        const drafts = await readDraftsFromDisk();
        drafts.unshift(draft);
        await writeDraftsToDisk(drafts);
        await syncNewDraftsFromDisk();
        return {
          outputText: JSON.stringify({ ok: true, draft }, null, 2),
          locations: resolvedFile ? [{ path: resolvedFile }] : undefined,
          diffs: resolvedFile
            ? [{ path: resolvedFile, oldText: draft.originalText || null, newText: draft.replacement }]
            : undefined,
        };
      }

      if (name === "veloom_propose_mindmap_edit") {
        let activeFile = "";
        let activeTarget = "mindmap";
        try {
          const snap = JSON.parse(await readFile(canvasStateFile, "utf8")) as {
            activeCanvas?: ActiveCanvasState | null;
          };
          activeFile = snap.activeCanvas?.filePath ?? "";
          activeTarget = snap.activeCanvas?.targetId ?? activeFile;
        } catch {
          // ignore
        }
        const rawFilePath = typeof args.filePath === "string" && args.filePath.trim() ? args.filePath.trim() : activeFile;
        const resolvedFile = rawFilePath ? resolveProjectTarget(rawFilePath) : "";
        const ops = Array.isArray(args.ops) ? args.ops : [];
        if (ops.length === 0) {
          return { outputText: "ops 数组不能为空", isError: true };
        }
        const draft: CanvasDraftRecord = {
          draftId: `draft-mm-${Date.now()}`,
          targetId: resolvedFile ? relative(projectRoot, resolvedFile) : activeTarget,
          filePath: resolvedFile,
          kind: "mindmap",
          originalText: "",
          replacement: JSON.stringify({ ops }, null, 2),
          rationale: typeof args.rationale === "string" && args.rationale.trim()
            ? args.rationale.trim()
            : `建议对思维导图执行 ${ops.length} 项结构修订`,
          status: "pending",
          createdAt: new Date().toISOString(),
        };
        const drafts = await readDraftsFromDisk();
        drafts.unshift(draft);
        await writeDraftsToDisk(drafts);
        await syncNewDraftsFromDisk();
        return {
          outputText: JSON.stringify({ ok: true, draft }, null, 2),
          locations: resolvedFile ? [{ path: resolvedFile }] : undefined,
        };
      }

      if (mcpBridge.hasTool(name)) {
        const desc = mcpBridge.describeTool(name);
        if (interactive && sessionId && desc && !desc.isReadOnly) {
          const allowed = await requestDirectPermission(sessionId, {
            kind: "other",
            title: `MCP 工具：${desc.serverName} / ${desc.originalToolName}`,
            summary: `AI 请求调用外部 MCP 服务「${desc.serverName}」的工具「${desc.originalToolName}」，请确认是否放行。`,
            permKey: `mcp::${desc.serverName}::${desc.originalToolName}`,
            isReadOnly: desc.isReadOnly,
          });
          if (!allowed) {
            return { outputText: `用户拒绝调用 MCP 工具 ${desc.serverName}/${desc.originalToolName}。`, isError: true };
          }
        }
        return mcpBridge.callTool(name, args);
      }

      if (loom.enabled && name === "veloom_loom_read_summary") {
        const overview = await readLoomOverview(loom.dir);
        return {
          outputText: JSON.stringify(
            {
              dir: overview.dir,
              summary: overview.summary.content,
              index: overview.index.content,
              notesCount: overview.notes.length,
            },
            null,
            2
          ),
        };
      }

      if (loom.enabled && name === "veloom_loom_search") {
        const hits = await searchLoomNotes(loom.dir, String(args.query ?? ""), 6);
        return { outputText: JSON.stringify({ hits }, null, 2) };
      }

      if (loom.enabled && name === "veloom_loom_read_note") {
        const rel = String(args.relativePath ?? "");
        const target = rel.startsWith("notes/") ? rel : `notes/${rel.replace(/\.md$/i, "")}.md`;
        const res = await readLoomFile(loom.dir, target);
        return { outputText: res.content };
      }

      if (loom.enabled && name === "veloom_loom_upsert_note") {
        const note = await upsertLoomNote(loom.dir, {
          title: String(args.title ?? "未命名笔记"),
          slug: typeof args.slug === "string" ? args.slug : undefined,
          tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
          summary: typeof args.summary === "string" ? args.summary : undefined,
          content: String(args.content ?? ""),
        });
        return { outputText: JSON.stringify({ ok: true, note }, null, 2) };
      }

      if (loom.enabled && name === "veloom_loom_update_summary") {
        const savedPath = await updateLoomSummary(loom.dir, String(args.content ?? ""));
        return { outputText: JSON.stringify({ ok: true, path: savedPath }, null, 2) };
      }

      return { outputText: `未知工具：${name}`, isError: true };
    } catch (err) {
      return {
        outputText: `工具执行失败：${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  };

  return {
    tools,
    executeTool,
    dispose: () => mcpBridge.dispose(),
    mcpWarnings,
  };
}

function registerIpcHandlers(): void {
  ipcMain.handle("veloom:providers:list", async () => {
    const [acpProviders, apiProfiles] = await Promise.all([
      detectProviders(appRoot),
      configStore.listApiProfiles(),
    ]);
    return [...acpProviders, ...apiProfiles.map(buildApiProviderInfo)];
  });

  ipcMain.handle("veloom:providers:getConfig", async (_e, providerId: ProviderId, sessionId: string | null) => {
    if (isApiProviderId(providerId)) {
      return probeProviderConfig(providerId, appRoot);
    }
    if (sessionId) {
      const live = liveSessions.get(sessionId);
      if (live && live.providerId === providerId && live.client.isConnected) {
        return live.configState;
      }
    }
    const projects = db.listProjects();
    const cwd = projects[0]?.path ?? appRoot;
    return probeProviderConfig(providerId, cwd);
  });

  ipcMain.handle("veloom:providers:listApiProfiles", () => configStore.listApiProfiles());
  ipcMain.handle("veloom:providers:upsertApiProfile", async (_e, profile: ApiProviderProfile) => {
    const updated = await configStore.upsertApiProfile(profile);
    providerConfigCache.delete(`api:${profile.id}`);
    return updated;
  });
  ipcMain.handle("veloom:providers:deleteApiProfile", async (_e, id: string) => {
    const updated = await configStore.deleteApiProfile(id);
    providerConfigCache.delete(`api:${id}`);
    return updated;
  });
  ipcMain.handle("veloom:providers:toggleApiProfile", async (_e, id: string, enabled: boolean) => {
    const updated = await configStore.toggleApiProfile(id, enabled);
    providerConfigCache.delete(`api:${id}`);
    return updated;
  });
  ipcMain.handle("veloom:providers:testApiProfile", (_e, profile: ApiProviderProfile) =>
    testApiProfile(profile)
  );
  ipcMain.handle(
    "veloom:providers:fetchApiModels",
    (_e, profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "headers">) =>
      fetchApiModels(profile)
  );
  ipcMain.handle("veloom:providers:securityStatus", () => ({
    keychainEncrypted: configStore.isKeychainEncryptionActive(),
  }));

  ipcMain.handle("veloom:projects:list", () => db.listProjects());

  ipcMain.handle("veloom:projects:pick", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择本地项目文件夹",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const folderPath = result.filePaths[0];
    return db.upsertProject(basename(folderPath), folderPath);
  });

  ipcMain.handle("veloom:projects:remove", async (_e, projectId: string) => {
    for (const s of db.listSessions(projectId)) {
      await closeLiveSession(s.id);
    }
    db.removeProject(projectId);
    return { ok: true };
  });

  ipcMain.handle(
    "veloom:files:list",
    async (_e, dirPath: string, projectRoot: string, includeHidden = false): Promise<FileEntry[]> => {
      const safeDir = assertInsideProject(dirPath, projectRoot);
      const entries = await readdir(safeDir, { withFileTypes: true });
      const list: FileEntry[] = [];
      for (const entry of entries) {
        if (entry.name === "node_modules") continue;
        if (!includeHidden && entry.name.startsWith(".")) continue;
        const fullPath = join(safeDir, entry.name);
        let size = 0;
        if (entry.isFile()) {
          try {
            size = (await stat(fullPath)).size;
          } catch {
            size = 0;
          }
        }
        list.push({
          name: entry.name,
          path: fullPath,
          relativePath: relative(projectRoot, fullPath),
          isDirectory: entry.isDirectory(),
          size,
          ext: entry.isDirectory() ? "" : extname(entry.name).toLowerCase(),
        });
      }
      return list.sort(
        (a, b) => Number(b.isDirectory) - Number(a.isDirectory) || naturalFileCollator.compare(a.name, b.name)
      );
    }
  );

  ipcMain.handle(
    "veloom:files:listProjectFiles",
    async (_e, projectRoot: string, includeHidden = false): Promise<FileEntry[]> => {
      const safeRoot = resolve(projectRoot);
      const files = await walkProjectFiles(safeRoot, safeRoot, 0, [], Boolean(includeHidden));
      return files.sort((a, b) => naturalFileCollator.compare(a.relativePath, b.relativePath));
    }
  );

  ipcMain.handle("veloom:files:readText", async (_e, filePath: string, projectRoot: string) => {
    const safeFile = assertInsideProject(filePath, projectRoot);
    const info = await stat(safeFile);
    const maxBytes = 256 * 1024;
    const raw = await readFile(safeFile, "utf8");
    const truncated = info.size > maxBytes;
    return {
      content: truncated ? raw.slice(0, maxBytes) : raw,
      truncated,
      size: info.size,
    };
  });

  ipcMain.handle("veloom:files:readImageDataUrl", async (_e, filePath: string, projectRoot: string) => {
    const safeFile = assertInsideProject(filePath, projectRoot);
    const info = await stat(safeFile);
    if (info.size > 15 * 1024 * 1024) {
      throw new Error("图片超过 15 MB 预览上限");
    }
    const ext = extname(safeFile).toLowerCase();
    const mimeMap: Record<string, string> = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
      ".svg": "image/svg+xml",
      ".bmp": "image/bmp",
      ".ico": "image/x-icon",
    };
    const mimeType = mimeMap[ext] ?? "application/octet-stream";
    const buf = await readFile(safeFile);
    return {
      dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
      size: info.size,
      mimeType,
    };
  });

  ipcMain.handle("veloom:files:writeText", async (_e, filePath: string, projectRoot: string, content: string) => {
    const safeFile = assertInsideProject(filePath, projectRoot);
    await mkdir(dirname(safeFile), { recursive: true });
    markAppWritten(safeFile);
    await writeFile(safeFile, content, "utf8");
    return { ok: true };
  });

  ipcMain.handle("veloom:files:createDir", async (_e, dirPath: string, projectRoot: string) => {
    const safeDir = assertInsideProject(dirPath, projectRoot);
    await mkdir(safeDir, { recursive: true });
    return { ok: true };
  });

  ipcMain.handle("veloom:files:renameItem", async (_e, oldPath: string, newName: string, projectRoot: string) => {
    const safeOld = assertInsideProject(oldPath, projectRoot);
    const cleaned = newName.trim().replace(/[\\/:*?"<>|]/g, "-");
    if (!cleaned || cleaned === "." || cleaned === "..") {
      throw new Error("名称不合法");
    }
    const nextPath = assertInsideProject(join(dirname(safeOld), cleaned), projectRoot);
    await rename(safeOld, nextPath);
    return { ok: true, newPath: nextPath };
  });

  ipcMain.handle("veloom:files:deleteItem", async (_e, targetPath: string, projectRoot: string) => {
    const safeTarget = assertInsideProject(targetPath, projectRoot);
    if (resolve(safeTarget) === resolve(projectRoot)) {
      throw new Error("不能删除项目根目录");
    }
    await shell.trashItem(safeTarget);
    return { ok: true };
  });

  ipcMain.handle("veloom:files:importFiles", async (_e, targetDir: string, projectRoot: string) => {
    const safeTargetDir = assertInsideProject(targetDir, projectRoot);
    const result = await dialog.showOpenDialog({
      title: "导入文件到当前空间",
      properties: ["openFile", "multiSelections"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { imported: [] };
    }
    await mkdir(safeTargetDir, { recursive: true });
    const imported: string[] = [];
    for (const src of result.filePaths) {
      const base = basename(src);
      const ext = extname(base);
      const stem = ext ? base.slice(0, -ext.length) : base;
      let dest = join(safeTargetDir, base);
      let suffix = 1;
      while (true) {
        try {
          await stat(dest);
          dest = join(safeTargetDir, `${stem}-${suffix}${ext}`);
          suffix += 1;
        } catch {
          break;
        }
      }
      await copyFile(src, dest);
      imported.push(dest);
    }
    return { imported };
  });

  ipcMain.handle("veloom:files:revealInFinder", async (_e, targetPath: string, projectRoot: string) => {
    const safeTarget = assertInsideProject(targetPath, projectRoot);
    shell.showItemInFolder(safeTarget);
    return { ok: true };
  });

  ipcMain.handle("veloom:files:openExternalUrl", async (_e, rawUrl: string) => {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        await shell.openExternal(parsed.href);
        return { ok: true };
      }
    } catch {
      // ignore invalid URL
    }
    return { ok: false };
  });

  ipcMain.handle(
    "veloom:files:saveExportFile",
    async (
      _e,
      params: {
        defaultFileName: string;
        filters?: Array<{ name: string; extensions: string[] }>;
        dataBase64?: string;
        textContent?: string;
      }
    ) => {
      try {
        const res = await dialog.showSaveDialog({
          title: "导出文件",
          defaultPath: params.defaultFileName,
          filters: params.filters,
        });
        if (res.canceled || !res.filePath) {
          return { ok: false, canceled: true };
        }
        if (typeof params.dataBase64 === "string") {
          await writeFile(res.filePath, Buffer.from(params.dataBase64, "base64"));
        } else {
          await writeFile(res.filePath, params.textContent ?? "", "utf8");
        }
        return { ok: true, savedPath: res.filePath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  ipcMain.handle(
    "veloom:files:exportHtmlToPdf",
    async (_e, params: { defaultFileName: string; html: string }) => {
      const res = await dialog.showSaveDialog({
        title: "导出 PDF 文档",
        defaultPath: params.defaultFileName.endsWith(".pdf")
          ? params.defaultFileName
          : `${params.defaultFileName}.pdf`,
        filters: [{ name: "PDF 文档", extensions: ["pdf"] }],
      });
      if (res.canceled || !res.filePath) {
        return { ok: false, canceled: true };
      }
      const win = new BrowserWindow({
        show: false,
        width: 960,
        height: 1200,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      try {
        const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(params.html)}`;
        await win.loadURL(dataUrl);
        const pdfBytes = await win.webContents.printToPDF({
          printBackground: true,
          pageSize: "A4",
          margins: { top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 },
        });
        await writeFile(res.filePath, pdfBytes);
        return { ok: true, savedPath: res.filePath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      } finally {
        if (!win.isDestroyed()) win.destroy();
      }
    }
  );

  ipcMain.handle("veloom:files:readSpreadsheet", async (_e, filePath: string, projectRoot: string) => {
    const safeFile = assertInsideProject(filePath, projectRoot);
    return readSpreadsheetPreview(safeFile);
  });

  ipcMain.handle("veloom:files:readOfficePreview", async (_e, filePath: string, projectRoot: string) => {
    const safeFile = assertInsideProject(filePath, projectRoot);
    return readOfficePreviewData(safeFile, join(dataDir, "preview-cache"));
  });

  ipcMain.handle("veloom:files:watchFile", async (_e, filePath: string, projectRoot: string) => {
    const safeFile = assertInsideProject(filePath, projectRoot);
    watchProjectFile(safeFile);
    return { ok: true };
  });

  ipcMain.handle("veloom:files:unwatchFile", async () => {
    stopActiveFileWatcher();
    return { ok: true };
  });

  ipcMain.handle("veloom:files:setActiveCanvas", async (_e, canvas: ActiveCanvasState | null) => {
    await mkdir(dataDir, { recursive: true });
    await writeFile(canvasStateFile, JSON.stringify({ activeCanvas: canvas }, null, 2), "utf8");
    return { ok: true };
  });

  ipcMain.handle("veloom:files:listDrafts", async () => {
    const drafts = await readDraftsFromDisk();
    for (const d of drafts) knownDraftIds.add(d.draftId);
    return drafts;
  });

  ipcMain.handle("veloom:files:applyDraft", async (_e, draftId: string, projectRoot: string) => {
    const drafts = await readDraftsFromDisk();
    const target = drafts.find((d) => d.draftId === draftId);
    if (!target) return { ok: false, error: "修订草稿不存在" };
    if (!target.filePath) return { ok: false, error: "该草稿未关联具体文件路径，无法自动写回" };

    let safeFile: string;
    try {
      safeFile = assertInsideProject(target.filePath, projectRoot);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const current = await readFile(safeFile, "utf8");
    let nextContent: string;
    if (target.originalText && current.includes(target.originalText)) {
      nextContent = current.replace(target.originalText, target.replacement);
    } else if (!target.originalText) {
      nextContent = target.replacement;
    } else {
      return {
        ok: false,
        error: "原文档中未找到完全匹配的选区片段（可能已被修改），请手动核对后应用。",
      };
    }

    markAppWritten(safeFile);
    await writeFile(safeFile, nextContent, "utf8");
    target.status = "applied";
    await writeDraftsToDisk(drafts);
    sendEvent({ type: "draft_updated", draft: target });
    return { ok: true, updatedContent: nextContent };
  });

  ipcMain.handle(
    "veloom:files:resolveDraft",
    async (
      _e,
      params: {
        draftId: string;
        status: "applied" | "rejected";
        projectRoot?: string;
        nextContent?: string;
      }
    ) => {
      const drafts = await readDraftsFromDisk();
      const target = drafts.find((d) => d.draftId === params.draftId);
      if (!target) return { ok: false, error: "修订草稿不存在" };

      if (params.status === "applied" && typeof params.nextContent === "string") {
        if (!target.filePath || !params.projectRoot) {
          return { ok: false, error: "缺少文件路径或项目根目录，无法写回" };
        }
        try {
          const safeFile = assertInsideProject(target.filePath, params.projectRoot);
          markAppWritten(safeFile);
          await writeFile(safeFile, params.nextContent, "utf8");
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      target.status = params.status;
      await writeDraftsToDisk(drafts);
      sendEvent({ type: "draft_updated", draft: target });
      return { ok: true, updatedContent: params.nextContent };
    }
  );

  ipcMain.handle("veloom:files:rejectDraft", async (_e, draftId: string) => {
    const drafts = await readDraftsFromDisk();
    const target = drafts.find((d) => d.draftId === draftId);
    if (target) {
      target.status = "rejected";
      await writeDraftsToDisk(drafts);
      sendEvent({ type: "draft_updated", draft: target });
    }
    return { ok: true };
  });

  ipcMain.handle("veloom:files:pickExternalPaths", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择项目外参考文件或目录",
      properties: ["openFile", "openDirectory", "multiSelections"],
    });
    if (result.canceled) return [];
    return result.filePaths;
  });

  ipcMain.handle("veloom:schedules:list", (_e, projectId: string) => db.listScheduledTasks(projectId));

  ipcMain.handle("veloom:schedules:upsert", (_e, input: ScheduledTaskInput) => {
    const check = validateCronExpression(input.cron);
    if (!check.valid) throw new Error(check.error || "Cron 表达式无效");
    const saved = db.upsertScheduledTask(input);
    refreshTrayMenu();
    return saved;
  });

  ipcMain.handle("veloom:schedules:toggle", (_e, taskId: string, enabled: boolean) => {
    const updated = db.toggleScheduledTask(taskId, enabled);
    refreshTrayMenu();
    return updated;
  });

  ipcMain.handle("veloom:schedules:delete", (_e, taskId: string) => {
    db.deleteScheduledTask(taskId);
    refreshTrayMenu();
    return { ok: true };
  });

  ipcMain.handle("veloom:schedules:runNow", (_e, taskId: string) => scheduler.runTask(taskId));

  ipcMain.handle("veloom:schedules:listRuns", (_e, taskId: string) => db.listTaskRuns(taskId));

  ipcMain.handle("veloom:schedules:listProjectRuns", (_e, projectId: string) =>
    db.listProjectTaskRuns(projectId)
  );

  ipcMain.handle("veloom:sessions:list", (_e, projectId: string, query?: string) =>
    db.listSessions(projectId, query)
  );

  ipcMain.handle("veloom:sessions:create", (_e, projectId: string, providerId: ProviderId, title?: string) =>
    db.createSession(projectId, providerId, title)
  );

  ipcMain.handle("veloom:sessions:delete", async (_e, sessionId: string) => {
    apiSessionApprovedPermissions.delete(sessionId);
    await closeLiveSession(sessionId);
    db.deleteSession(sessionId);
    return { ok: true };
  });

  ipcMain.handle("veloom:sessions:rename", (_e, sessionId: string, title: string) => {
    autoTitleEligibleSessions.delete(sessionId);
    return db.renameSession(sessionId, title);
  });

  ipcMain.handle("veloom:sessions:setPinned", (_e, sessionId: string, pinned: boolean) =>
    db.setSessionPinned(sessionId, pinned)
  );

  ipcMain.handle("veloom:sessions:setArchived", async (_e, sessionId: string, archived: boolean) => {
    if (archived) await closeLiveSession(sessionId);
    return db.setSessionArchived(sessionId, archived);
  });

  ipcMain.handle("veloom:sessions:moveToGroup", (_e, sessionId: string, groupId: string | null) =>
    db.moveSessionToGroup(sessionId, groupId)
  );

  ipcMain.handle(
    "veloom:sessions:reorder",
    (_e, projectId: string, sourceSessionId: string, targetSessionId: string) =>
      db.reorderSessions(projectId, sourceSessionId, targetSessionId)
  );

  ipcMain.handle("veloom:sessions:getOrg", (_e, projectId: string) => db.getOrganization(projectId));

  ipcMain.handle("veloom:sessions:updateOrg", (_e, projectId: string, patch) =>
    db.updateOrganization(projectId, patch)
  );

  ipcMain.handle("veloom:sessions:createGroup", (_e, projectId: string, name: string) =>
    db.createGroup(projectId, name)
  );

  ipcMain.handle("veloom:sessions:renameGroup", (_e, projectId: string, groupId: string, name: string) =>
    db.renameGroup(projectId, groupId, name)
  );

  ipcMain.handle("veloom:sessions:removeGroup", (_e, projectId: string, groupId: string) =>
    db.removeGroup(projectId, groupId)
  );

  ipcMain.handle(
    "veloom:sessions:updateConfig",
    async (
      _e,
      sessionId: string,
      patch: { providerId?: ProviderId; modelId?: string | null; thoughtLevel?: string | null }
    ) => {
      const current = db.getSession(sessionId);
      if (!current) throw new Error("会话不存在");
      const providerChanged = Boolean(patch.providerId && patch.providerId !== current.providerId);
      if (providerChanged) {
        await closeLiveSession(sessionId);
      }

      let updatedSession = db.updateSessionConfig(sessionId, patch);
      let config: ProviderConfigState | null = null;
      const live = liveSessions.get(sessionId);

      if (live && live.client.isConnected && !providerChanged) {
        if (patch.modelId && live.configState.modelConfigId) {
          const res = await live.client.setConfigOption(live.configState.modelConfigId, patch.modelId);
          live.configState = extractProviderConfigState(live.providerId, res.configOptions);
          updatedSession = db.updateSessionConfig(sessionId, {
            modelId: live.configState.currentModelId,
            thoughtLevel: live.configState.currentThoughtLevel,
          });
        }
        if (patch.thoughtLevel && live.configState.thoughtConfigId) {
          const res = await live.client.setConfigOption(live.configState.thoughtConfigId, patch.thoughtLevel);
          live.configState = extractProviderConfigState(live.providerId, res.configOptions);
          updatedSession = db.updateSessionConfig(sessionId, {
            thoughtLevel: live.configState.currentThoughtLevel,
          });
        }
        providerConfigCache.set(live.providerId, live.configState);
        config = live.configState;
      } else {
        const project = db.getProject(updatedSession.projectId);
        config = await probeProviderConfig(updatedSession.providerId, project?.path ?? appRoot);
        if (providerChanged) {
          updatedSession = db.updateSessionConfig(sessionId, {
            modelId: config.currentModelId,
            thoughtLevel: config.currentThoughtLevel,
          });
        }
      }

      return { session: updatedSession, config };
    }
  );

  ipcMain.handle("veloom:sessions:getMessages", (_e, sessionId: string) => db.listMessages(sessionId));

  ipcMain.handle("veloom:sessions:compact", async (_e, sessionId: string) => {
    const session = db.getSession(sessionId);
    if (!session) return { ok: false, compactedCount: 0, error: "会话不存在" };
    const allMessages = db.listMessages(sessionId);
    if (allMessages.length < 5) {
      return { ok: false, compactedCount: 0, error: "当前对话轮次较少，暂无需压缩上下文。" };
    }

    const keepRecent = 4;
    const toCompact = allMessages.slice(0, allMessages.length - keepRecent);
    const buildExtractiveFallback = (): string => {
      const lines: string[] = [
        `### 对话上下文压缩摘要（已压缩 ${toCompact.length} 条历史消息）`,
        "",
      ];
      for (const m of toCompact) {
        const who = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : "背景摘要";
        const body = (m.content || "").replace(/\s+/g, " ").trim();
        if (!body) continue;
        lines.push(`- **${who}**：${body.length > 220 ? `${body.slice(0, 220)}…` : body}`);
      }
      return lines.join("\n").slice(0, 4800);
    };

    let summary = "";
    try {
      const profiles = await configStore.listApiProfiles();
      const targetProfile = isApiProviderId(session.providerId)
        ? profiles.find((p) => p.id === extractApiProfileId(session.providerId) && p.enabled)
        : profiles.find((p) => p.enabled);

      if (targetProfile) {
        const transcript = toCompact
          .map((m) => {
            const roleLabel = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : "历史摘要";
            const body = (m.content || "").trim();
            return `[${roleLabel}]\n${body.length > 1400 ? `${body.slice(0, 1400)}…` : body}`;
          })
          .join("\n\n---\n\n")
          .slice(0, 24000);

        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 18_000);
        try {
          let collected = "";
          await runApiTurn({
            profile: targetProfile,
            modelId: isApiProviderId(session.providerId) ? session.modelId : targetProfile.defaultModel,
            thoughtLevel: null,
            systemPrompt:
              "你是对话上下文压缩专家。请将历史对话浓缩为简明清晰的中文 Markdown 摘要（包含：核心目标、已达成结论、涉及文件路径与关键代码/数据事实、待跟进事项），控制在 500 字以内，不要客套。",
            messages: [{ role: "user", content: `请压缩以下 ${toCompact.length} 条对话记录：\n\n${transcript}` }],
            tools: [],
            executeTool: async () => ({ outputText: "" }),
            signal: abort.signal,
            callbacks: {
              onTextDelta: (d) => {
                collected += d;
              },
            },
          });
          if (collected.trim()) {
            summary = `### 对话上下文压缩摘要（已压缩 ${toCompact.length} 条历史消息）\n\n${collected.trim()}`;
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch {
      summary = "";
    }

    if (!summary) {
      summary = buildExtractiveFallback();
    }

    await closeLiveSession(sessionId);
    const { compactedCount } = db.replaceSessionMessagesWithCompaction(sessionId, summary, keepRecent);
    return { ok: true, compactedCount, summary };
  });

  ipcMain.handle(
    "veloom:sessions:exportMarkdown",
    async (_e, params: { sessionId: string; messageId?: string; saveToSpace?: boolean }) => {
      const session = db.getSession(params.sessionId);
      if (!session) return { ok: false, error: "会话不存在" };
      const project = db.getProject(session.projectId);
      const messages = db.listMessages(params.sessionId);

      const safeFileTitle = (raw: string): string =>
        raw
          .replace(/[\\/:*?"<>|]/g, "-")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 48) || "对话记录";

      let markdown = "";
      let defaultName = `${safeFileTitle(session.title)}.md`;

      if (params.messageId) {
        const msg = messages.find((m) => m.id === params.messageId);
        if (!msg) return { ok: false, error: "未找到该条消息" };
        const heading = msg.content
          .split(/\r?\n/)
          .map((l) => l.replace(/^#+\s*/, "").trim())
          .find(Boolean);
        defaultName = `${safeFileTitle(heading || session.title)}.md`;
        markdown = [
          `# ${heading || session.title}`,
          "",
          `> 导出自 Veloom 对话「${session.title}」 · ${new Date(msg.createdAt).toLocaleString("zh-CN")}`,
          "",
          msg.content.trim(),
          "",
        ].join("\n");
      } else {
        const lines: string[] = [
          `# ${session.title}`,
          "",
          `- **所属项目**：${project?.name ?? "本地工作区"}`,
          `- **模型引擎**：${session.providerId}${session.modelId ? ` (${session.modelId})` : ""}`,
          `- **导出时间**：${new Date().toLocaleString("zh-CN")}`,
          "",
          "---",
          "",
        ];
        for (const msg of messages) {
          const roleName = msg.role === "user" ? "用户" : msg.role === "assistant" ? "AI 助手" : "上下文摘要";
          const ts = new Date(msg.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
          lines.push(`## ${roleName}（${ts}）`, "");
          lines.push(msg.content.trim() || "（无文本内容）", "", "---", "");
        }
        markdown = lines.join("\n");
      }

      if (params.saveToSpace && project) {
        try {
          const archiveDir = assertInsideProject(join(project.path, "对话归档"), project.path);
          await mkdir(archiveDir, { recursive: true });
          const stem = defaultName.replace(/\.md$/i, "");
          let targetPath = join(archiveDir, defaultName);
          let suffix = 1;
          while (true) {
            try {
              await stat(targetPath);
              targetPath = join(archiveDir, `${stem}-${suffix}.md`);
              suffix += 1;
            } catch {
              break;
            }
          }
          markAppWritten(targetPath);
          await writeFile(targetPath, markdown, "utf8");
          return { ok: true, savedPath: targetPath };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      const res = await dialog.showSaveDialog({
        title: "导出对话为 Markdown",
        defaultPath: project ? join(project.path, defaultName) : defaultName,
        filters: [{ name: "Markdown 文档", extensions: ["md"] }],
      });
      if (res.canceled || !res.filePath) {
        return { ok: false, canceled: true };
      }
      await writeFile(res.filePath, markdown, "utf8");
      return { ok: true, savedPath: res.filePath };
    }
  );

  async function executeChatTurn(
    sessionId: string,
    text: string,
    attachments?: PromptAttachment[]
  ): Promise<{ ok: boolean; error?: string }> {
    const trimmed = text.trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if (!trimmed && safeAttachments.length === 0) {
      return { ok: false, error: "消息不能为空" };
    }
    const session = db.getSession(sessionId);
    if (!session) return { ok: false, error: "会话不存在" };
    const project = db.getProject(session.projectId);
    if (!project) return { ok: false, error: "关联项目不存在" };

    if (session.title === "新对话") {
      autoTitleEligibleSessions.add(sessionId);
    }

    const storedAttachments: PromptAttachment[] = safeAttachments.map((att) => {
      if (att.kind === "image" && att.dataBase64 && att.dataBase64.length > 1_600_000) {
        return { ...att, dataBase64: undefined };
      }
      return att;
    });
    const fallbackTitle =
      trimmed ||
      safeAttachments
        .map((a) => (a.kind === "image" ? `[图片] ${a.name}` : a.name))
        .join(" ");

    const userMsg = db.addMessage({
      sessionId,
      role: "user",
      content: trimmed,
      attachments: storedAttachments.length > 0 ? storedAttachments : undefined,
      providerId: session.providerId,
    });
    db.updateSessionTitleIfDefault(sessionId, fallbackTitle);
    sendEvent({ type: "turn_started", sessionId, providerId: session.providerId, startedAt: Date.now() });

    // Direct LLM API provider execution path
    if (isApiProviderId(session.providerId)) {
      const profileId = extractApiProfileId(session.providerId);
      const profiles = await configStore.listApiProfiles();
      const profile = profiles.find((p) => p.id === profileId && p.enabled);
      if (!profile) {
        const err = `未找到已启用的 API 模型配置「${profileId}」，请到设置 → 模型与引擎中检查。`;
        sendEvent({ type: "turn_error", sessionId, error: err });
        return { ok: false, error: err };
      }

      const abortController = new AbortController();
      activeApiAborts.set(sessionId, abortController);
      let blocks: TimelineBlock[] = [];
      let disposeToolset: (() => Promise<void>) | null = null;

      try {
        sendEvent({ type: "turn_stage", sessionId, stage: "connecting", label: `正在连接 ${profile.name} 与扩展工具…` });
        const [loom, skillsInjection] = await Promise.all([
          getLoomPluginState(),
          buildApiSkillsInjection(project.path),
        ]);
        const loomInjection = loom.enabled ? await getLoomContextInjection(loom.dir) : null;
        const toolset = await buildApiWorkspaceToolset(project.path, project.name, {
          sessionId,
          interactive: true,
        });
        disposeToolset = toolset.dispose;

        if (toolset.mcpWarnings.length > 0) {
          const warnEv: StreamEvent = {
            type: "notice",
            sessionId,
            severity: "warning",
            title: "部分外部 MCP 服务未连接",
            description: toolset.mcpWarnings.join("；"),
          };
          blocks = applyStreamEventToBlocks(blocks, warnEv);
          sendEvent(warnEv);
        }

        const systemParts = [
          `你是 Veloom 本地工作台中的 AI 助手。当前项目名称：${project.name}，项目根目录：${project.path}。`,
          "请尽量直接给出结构清晰的 Markdown 回复；需要查看/修改项目文件或运行命令时可调用内置工作区与 MCP 工具；修改用户正在查看的文档时请优先调用 veloom_propose_edit 提交可对比采纳的草稿，修改思维导图 (.mindmap.json) 时优先调用 veloom_propose_mindmap_edit 提交可逐项勾选的修订。",
        ];
        if (loomInjection) systemParts.push(loomInjection);
        if (skillsInjection) systemParts.push(skillsInjection);

        const priorMsgs = db
          .listMessages(sessionId)
          .filter((m) => m.id !== userMsg.id && (m.role === "user" || m.role === "assistant" || m.role === "system"))
          .slice(-18);

        const history: ApiChatTurnMessage[] = priorMsgs.map((m) => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: m.role === "system" ? `<veloom_compacted_history>\n${m.content}\n</veloom_compacted_history>` : m.content || "",
        }));

        const promptBlocks = await buildPromptBlocks({
          text: trimmed,
          attachments: safeAttachments,
          projectRoot: project.path,
        });
        const currentText = promptBlocks
          .filter((b): b is Extract<acp.ContentBlock, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n\n");
        const currentImages = safeAttachments
          .filter((a) => a.kind === "image" && a.dataBase64)
          .map((a) => ({ mimeType: a.mimeType || "image/png", dataBase64: a.dataBase64! }));

        history.push({
          role: "user",
          content: currentText,
          images: currentImages.length > 0 ? currentImages : undefined,
        });

        const result = await runApiTurn({
          profile,
          modelId: session.modelId,
          thoughtLevel: session.thoughtLevel,
          systemPrompt: systemParts.join("\n\n"),
          messages: history,
          tools: toolset.tools,
          executeTool: toolset.executeTool,
          signal: abortController.signal,
          callbacks: {
            onStage: (stage, label) => {
              sendEvent({ type: "turn_stage", sessionId, stage, label });
            },
            onTextDelta: (delta) => {
              const ev: StreamEvent = { type: "text_delta", sessionId, text: delta };
              blocks = applyStreamEventToBlocks(blocks, ev);
              sendEvent(ev);
            },
            onThoughtDelta: (delta) => {
              const ev: StreamEvent = { type: "thought_delta", sessionId, text: delta };
              blocks = applyStreamEventToBlocks(blocks, ev);
              sendEvent(ev);
            },
            onToolCall: (tool) => {
              const ev: StreamEvent = { type: "tool_call", sessionId, tool };
              blocks = applyStreamEventToBlocks(blocks, ev);
              sendEvent(ev);
            },
            onToolCallUpdate: (update) => {
              const ev: StreamEvent = {
                type: "tool_call_update",
                sessionId,
                toolCallId: update.toolCallId,
                status: update.status,
                outputPreview: update.outputPreview,
                locations: update.locations,
                diffs: update.diffs,
              };
              blocks = applyStreamEventToBlocks(blocks, ev);
              sendEvent(ev);
            },
            onUsage: (usage) => {
              sendEvent({ type: "usage_update", sessionId, usage });
            },
          },
        });

        await syncNewDraftsFromDisk();
        const summary = extractLegacySummaryFromBlocks(blocks);
        const saved = db.addMessage({
          sessionId,
          role: "assistant",
          content: summary.content || (blocks.length > 0 ? "" : "（已完成，无文本输出）"),
          thought: summary.thought,
          toolCalls: summary.toolCalls,
          blocks,
          providerId: session.providerId,
        });
        sendEvent({
          type: "turn_completed",
          sessionId,
          stopReason: result.stopReason,
          message: saved,
        });
        return { ok: true };
      } catch (error) {
        if (abortController.signal.aborted) {
          const summary = extractLegacySummaryFromBlocks(blocks);
          const saved = db.addMessage({
            sessionId,
            role: "assistant",
            content: summary.content || "（已手动停止生成）",
            thought: summary.thought,
            toolCalls: summary.toolCalls,
            blocks,
            providerId: session.providerId,
          });
          sendEvent({ type: "turn_completed", sessionId, stopReason: "cancelled", message: saved });
          return { ok: true };
        }
        const message = error instanceof Error ? error.message : String(error);
        sendEvent({ type: "turn_error", sessionId, error: message });
        return { ok: false, error: message };
      } finally {
        activeApiAborts.delete(sessionId);
        if (disposeToolset) {
          await disposeToolset().catch(() => {});
        }
      }
    }

    let entry: LiveSessionEntry | null = null;
    try {
      entry = await ensureLiveSession(sessionId, true);
      entry.inTurn = true;
      entry.currentBlocks = [];
      entry.lastStageKey = null;
      emitStage(sessionId, entry, "waiting_response", "等待模型响应…");

      let loomInjection: string | null = null;
      if (!entry.loomInjected) {
        const loom = await getLoomPluginState();
        if (loom.enabled) {
          loomInjection = await getLoomContextInjection(loom.dir);
        }
        entry.loomInjected = true;
      }

      let handoff: string | null = null;
      if (!entry.handoffInjected) {
        handoff = buildConversationHandoff(sessionId, userMsg.id);
        entry.handoffInjected = true;
      }

      const contentBlocks = await buildPromptBlocks({
        text: trimmed,
        attachments: safeAttachments,
        projectRoot: project.path,
        loomInjection,
        handoff,
      });

      const result = await entry.client.prompt(contentBlocks);
      await syncNewDraftsFromDisk();
      entry.inTurn = false;
      const blocks = entry.currentBlocks;
      const summary = extractLegacySummaryFromBlocks(blocks);
      const saved = db.addMessage({
        sessionId,
        role: "assistant",
        content: summary.content || (blocks.length > 0 ? "" : "（已完成，无文本输出）"),
        thought: summary.thought,
        toolCalls: summary.toolCalls,
        blocks,
        providerId: entry.providerId,
      });
      sendEvent({
        type: "turn_completed",
        sessionId,
        stopReason: result.stopReason,
        message: saved,
      });
      return { ok: true };
    } catch (error) {
      if (entry) entry.inTurn = false;
      const message = error instanceof Error ? error.message : String(error);
      sendEvent({ type: "turn_error", sessionId, error: message });
      return { ok: false, error: message };
    }
  }

  ipcMain.handle(
    "veloom:chat:send",
    async (_e, sessionId: string, text: string, attachments?: PromptAttachment[]) => {
      return executeChatTurn(sessionId, text, attachments);
    }
  );

  ipcMain.handle(
    "veloom:chat:retryFromMessage",
    async (_e, sessionId: string, messageId: string, editedText?: string) => {
      const messages = db.listMessages(sessionId);
      const idx = messages.findIndex((m) => m.id === messageId);
      if (idx === -1) return { ok: false, error: "找不到目标消息" };

      let targetUser = messages[idx].role === "user" ? messages[idx] : null;
      if (!targetUser) {
        for (let i = idx - 1; i >= 0; i -= 1) {
          if (messages[i].role === "user") {
            targetUser = messages[i];
            break;
          }
        }
      }
      if (!targetUser) return { ok: false, error: "未找到对应的用户提问，无法重新生成" };

      const nextText = editedText !== undefined ? editedText.trim() : targetUser.content;
      const nextAttachments = targetUser.attachments;
      if (!nextText && (!nextAttachments || nextAttachments.length === 0)) {
        return { ok: false, error: "消息内容不能为空" };
      }

      await closeLiveSession(sessionId);
      db.deleteMessagesFrom(sessionId, targetUser.id);
      return executeChatTurn(sessionId, nextText, nextAttachments);
    }
  );

  ipcMain.handle("veloom:chat:cancel", async (_e, sessionId: string) => {
    const apiAbort = activeApiAborts.get(sessionId);
    if (apiAbort) {
      apiAbort.abort();
      activeApiAborts.delete(sessionId);
    }
    const entry = liveSessions.get(sessionId);
    if (entry) {
      await entry.client.cancel();
    }
    return { ok: true };
  });

  ipcMain.handle("veloom:chat:respondPermission", (_e, requestId: string, optionId: string | null) => {
    const resolver = pendingPermissions.get(requestId);
    if (resolver) {
      pendingPermissions.delete(requestId);
      resolver(optionId);
    }
    return { ok: true };
  });

  ipcMain.handle("veloom:ext:listMcp", () => configStore.listMcpServers());
  ipcMain.handle("veloom:ext:upsertMcp", (_e, srv: Omit<McpServerConfig, "source">) =>
    configStore.upsertMcpServer(srv)
  );
  ipcMain.handle("veloom:ext:deleteMcp", (_e, id: string) => configStore.deleteMcpServer(id));
  ipcMain.handle("veloom:ext:toggleMcp", (_e, id: string, enabled: boolean) =>
    configStore.toggleMcpServer(id, enabled)
  );
  ipcMain.handle("veloom:ext:testMcp", async (_e, id: string): Promise<McpTestResult> => {
    const servers = await configStore.listMcpServers();
    const target = servers.find((s) => s.id === id);
    if (!target) {
      return { ok: false, latencyMs: 0, tools: [], error: "未找到该 MCP 服务配置" };
    }
    return testMcpServerConfig(target);
  });
  ipcMain.handle("veloom:ext:listPlugins", () => configStore.listPlugins());
  ipcMain.handle("veloom:ext:togglePlugin", async (_e, id: string, enabled: boolean) => {
    const updated = await configStore.togglePlugin(id, enabled);
    if (id === "veloom.context-loom") {
      if (enabled) {
        const loom = await getLoomPluginState();
        await ensureLoomInitialized(loom.dir);
      }
      await closeAllLiveSessions();
    }
    return updated;
  });
  ipcMain.handle("veloom:ext:updatePluginSetting", async (_e, id: string, key: string, value: string) => {
    const updated = await configStore.updatePluginSetting(id, key, value);
    if (id === "veloom.context-loom" && key === "loomDir") {
      const loom = await getLoomPluginState();
      if (loom.enabled) {
        await ensureLoomInitialized(loom.dir);
      }
      await closeAllLiveSessions();
    }
    return updated;
  });
  ipcMain.handle("veloom:ext:importPlugin", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择包含 plugin.json 的本地插件目录",
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false };
    }
    try {
      const plugins = await configStore.importPluginFromDir(result.filePaths[0]);
      await closeAllLiveSessions();
      return { ok: true, plugins };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle("veloom:ext:listSkills", (_e, projectPath?: string) => configStore.listSkills(projectPath));
  ipcMain.handle("veloom:ext:importSkill", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择包含 SKILL.md 的本地技能目录",
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false };
    }
    try {
      await configStore.importSkillFromDir(result.filePaths[0]);
      const skills = await configStore.listSkills();
      return { ok: true, skills };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle("veloom:ext:probeDingtalk", () => probeDingtalkConnector());

  ipcMain.handle("veloom:settings:getPermissionPolicy", () => configStore.getPermissionPolicy());
  ipcMain.handle("veloom:settings:setPermissionPolicy", (_e, policy: PermissionPolicy) =>
    configStore.setPermissionPolicy(policy)
  );

  ipcMain.handle(
    "veloom:search:global",
    async (_e, projectId: string | null, query: string): Promise<GlobalSearchItem[]> => {
      const q = query.trim().toLowerCase();
      const results: GlobalSearchItem[] = [];
      const seenSessionIds = new Set<string>();

      if (q) {
        const msgHits = db.searchMessages(query.trim(), projectId, 10);
        for (const hit of msgHits) {
          seenSessionIds.add(hit.sessionId);
          results.push({
            id: `message:${hit.messageId}`,
            kind: "message",
            title: hit.sessionTitle,
            subtitle: `对话内容 · ${hit.projectName}`,
            targetId: hit.sessionId,
            projectId: hit.projectId,
            sessionId: hit.sessionId,
            snippet: hit.snippet,
          });
        }
      }

      if (projectId) {
        const sessions = db.listSessions(projectId, query.trim() || undefined).slice(0, 8);
        for (const s of sessions) {
          if (seenSessionIds.has(s.id)) continue;
          results.push({
            id: `session:${s.id}`,
            kind: "session",
            title: s.title,
            subtitle: `对话 · ${s.providerId}${s.pinned ? " · 已置顶" : ""}`,
            targetId: s.id,
            projectId: s.projectId,
            sessionId: s.id,
          });
        }

        const project = db.getProject(projectId);
        if (project) {
          const files = await walkProjectFiles(project.path);
          const matchedFiles = q
            ? files.filter(
                (f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q)
              )
            : files;
          for (const f of matchedFiles.slice(0, 10)) {
            results.push({
              id: `file:${f.path}`,
              kind: "file",
              title: f.name,
              subtitle: `空间 · ${f.relativePath}`,
              targetId: f.path,
              path: f.path,
            });
          }
        }
      }

      try {
        const loom = await getLoomPluginState();
        if (loom.enabled) {
          if (q) {
            const hits = await searchLoomNotes(loom.dir, query.trim());
            for (const hit of hits.slice(0, 8)) {
              results.push({
                id: `loom:${hit.relativePath}`,
                kind: "loom_note",
                title: hit.title,
                subtitle: `脉络 (${loom.loomName}) · ${hit.relativePath}`,
                targetId: hit.relativePath,
                path: hit.relativePath,
              });
            }
          } else {
            const overview = await readLoomOverview(loom.dir);
            for (const note of overview.notes.slice(0, 6)) {
              results.push({
                id: `loom:${note.relativePath}`,
                kind: "loom_note",
                title: note.title,
                subtitle: `脉络 (${loom.loomName}) · ${note.relativePath}`,
                targetId: note.relativePath,
                path: note.relativePath,
              });
            }
          }
        }
      } catch {
        // ignore loom search errors if uninitialized
      }

      return results;
    }
  );

  ipcMain.handle("veloom:loom:listProfiles", () => configStore.getLoomRegistry(DEFAULT_LOOM_DIR));

  ipcMain.handle(
    "veloom:loom:createProfile",
    async (_e, input: { name: string; description?: string; dir?: string }) => {
      const slug = sanitizeSlug(input.name);
      const baseRoot = resolveLoomDir(DEFAULT_LOOM_DIR);
      const targetDir = input.dir?.trim()
        ? resolveLoomDir(input.dir)
        : join(baseRoot, "looms", `${slug}-${Date.now().toString(36).slice(-4)}`);
      const { profile, registry } = await configStore.createLoomProfile({
        name: input.name,
        description: input.description,
        dir: targetDir,
      });
      await ensureLoomInitialized(targetDir);
      await closeAllLiveSessions();
      const overview = await readLoomOverview(targetDir);
      return {
        profile,
        registry,
        overview: { ...overview, loomId: profile.id, loomName: profile.name },
      };
    }
  );

  ipcMain.handle(
    "veloom:loom:renameProfile",
    async (_e, loomId: string, name: string, description?: string) => {
      return configStore.updateLoomProfile(loomId, { name, description });
    }
  );

  ipcMain.handle("veloom:loom:selectActiveProfile", async (_e, loomId: string) => {
    const registry = await configStore.selectActiveLoom(loomId);
    const target = await getLoomPluginState(loomId);
    await ensureLoomInitialized(target.dir);
    await closeAllLiveSessions();
    const overview = await readLoomOverview(target.dir);
    return {
      registry,
      overview: { ...overview, loomId: target.loomId ?? undefined, loomName: target.loomName },
    };
  });

  ipcMain.handle("veloom:loom:removeProfile", async (_e, loomId: string) => {
    const registry = await configStore.removeLoomProfile(loomId);
    await closeAllLiveSessions();
    return registry;
  });

  ipcMain.handle("veloom:loom:getOverview", async (_e, loomId?: string) => {
    const loom = await getLoomPluginState(loomId);
    const overview = await readLoomOverview(loom.dir);
    return { ...overview, loomId: loom.loomId ?? undefined, loomName: loom.loomName };
  });

  ipcMain.handle("veloom:loom:init", async (_e, loomId?: string) => {
    const loom = await getLoomPluginState(loomId);
    await ensureLoomInitialized(loom.dir);
    const overview = await readLoomOverview(loom.dir);
    return { ...overview, loomId: loom.loomId ?? undefined, loomName: loom.loomName };
  });

  ipcMain.handle("veloom:loom:pickDir", async (_e, loomId?: string) => {
    const result = await dialog.showOpenDialog({
      title: "选择「脉络」本地存储目录",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return { ok: false };
    const chosenDir = result.filePaths[0];
    const target = await getLoomPluginState(loomId);
    let registry;
    if (target.loomId) {
      registry = await configStore.updateLoomProfile(target.loomId, { dir: chosenDir });
    } else {
      await configStore.updatePluginSetting("veloom.context-loom", "loomDir", chosenDir);
      registry = await configStore.getLoomRegistry(DEFAULT_LOOM_DIR);
    }
    await ensureLoomInitialized(chosenDir);
    await closeAllLiveSessions();
    const overview = await readLoomOverview(chosenDir);
    return {
      ok: true,
      dir: chosenDir,
      registry,
      overview: { ...overview, loomId: target.loomId ?? undefined, loomName: target.loomName },
    };
  });

  ipcMain.handle("veloom:loom:pickNewLoomDir", async () => {
    const result = await dialog.showOpenDialog({
      title: "为新脉络选择本地文件夹",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle("veloom:loom:openInFinder", async (_e, loomId?: string) => {
    const loom = await getLoomPluginState(loomId);
    await ensureLoomInitialized(loom.dir);
    await shell.openPath(loom.dir);
    return { ok: true };
  });

  ipcMain.handle("veloom:loom:readFile", async (_e, relativePath: string, loomId?: string) => {
    const loom = await getLoomPluginState(loomId);
    return readLoomFile(loom.dir, relativePath);
  });

  ipcMain.handle("veloom:loom:saveFile", async (_e, relativePath: string, content: string, loomId?: string) => {
    const loom = await getLoomPluginState(loomId);
    await writeLoomFile(loom.dir, relativePath, content);
    const overview = await readLoomOverview(loom.dir);
    return { ...overview, loomId: loom.loomId ?? undefined, loomName: loom.loomName };
  });

  ipcMain.handle(
    "veloom:loom:upsertNote",
    async (
      _e,
      input: { slug?: string; title: string; tags?: string[]; summary?: string; content: string },
      loomId?: string
    ) => {
      const loom = await getLoomPluginState(loomId);
      const note = await upsertLoomNote(loom.dir, input);
      const overview = await readLoomOverview(loom.dir);
      return {
        note,
        overview: { ...overview, loomId: loom.loomId ?? undefined, loomName: loom.loomName },
      };
    }
  );

  ipcMain.handle("veloom:loom:deleteNote", async (_e, slug: string, loomId?: string) => {
    const loom = await getLoomPluginState(loomId);
    await deleteLoomNote(loom.dir, slug);
    const overview = await readLoomOverview(loom.dir);
    return { ...overview, loomId: loom.loomId ?? undefined, loomName: loom.loomName };
  });

  ipcMain.handle("veloom:loom:search", async (_e, query: string, loomId?: string) => {
    const loom = await getLoomPluginState(loomId);
    return searchLoomNotes(loom.dir, query);
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    title: "Veloom",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: process.platform === "darwin" ? { x: 16, y: 14 } : undefined,
    backgroundColor: "#f7f7f7",
    webPreferences: {
      preload: join(appRoot, "dist", "desktop", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
    },
  });

  // Harden embedded right-pane browser <webview> guests (inspired by evercalc-next DesktopBrowserGuests)
  const isAllowedBrowserUrl = (rawUrl: string): boolean => {
    try {
      const parsed = new URL(rawUrl);
      return ["http:", "https:", "about:", "data:", "blob:"].includes(parsed.protocol);
    } catch {
      return false;
    }
  };

  mainWindow.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    const src = typeof params.src === "string" ? params.src : "about:blank";
    if (src && !isAllowedBrowserUrl(src)) {
      event.preventDefault();
      return;
    }
    delete webPreferences.preload;
    Object.assign(webPreferences, {
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      plugins: false,
      navigateOnDragDrop: false,
      partition: "persist:veloom-browser",
    });
  });

  mainWindow.webContents.on("did-attach-webview", (_event, guest) => {
    guest.on("will-attach-webview", (e) => e.preventDefault());
    guest.on("will-navigate", (e, url) => {
      if (!isAllowedBrowserUrl(url)) e.preventDefault();
    });
    guest.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          sendEvent({ type: "browser_open_url", url: parsed.href });
        }
      } catch {
        // ignore malformed popup URL
      }
      return { action: "deny" };
    });
  });

  mainWindow.on("close", (event) => {
    if (process.platform === "darwin" && !isQuitting && process.env.VELOOM_SMOKE_TEST !== "1") {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  const devUrl = process.env.VELOOM_DEV_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(join(appRoot, "dist", "ui", "index.html"));
  }
}

app.whenReady().then(async () => {
  await mkdir(dataDir, { recursive: true });
  db = new VeloomDatabase(dbPath);
  configStore = new ConfigStore(join(dataDir, "config"), bundledPluginsDir, createElectronSecretCodec());
  for (const d of await readDraftsFromDisk()) knownDraftIds.add(d.draftId);
  scheduler = new TaskScheduler({
    db,
    appRoot,
    buildMcpServers: buildMcpServersForSession,
    getActiveLoomDir: async () => {
      const loom = await getLoomPluginState();
      if (!loom.enabled) return null;
      await ensureLoomInitialized(loom.dir);
      return loom.dir;
    },
    runApiTask: async ({ task, projectName, projectPath, prompt, runId }) => {
      const profileId = extractApiProfileId(task.providerId);
      const profiles = await configStore.listApiProfiles();
      const profile = profiles.find((p) => p.id === profileId && p.enabled);
      if (!profile) {
        throw new Error(`未找到已启用的 API 模型配置「${profileId}」`);
      }
      const [loom, skillsInjection] = await Promise.all([
        getLoomPluginState(),
        buildApiSkillsInjection(projectPath),
      ]);
      const loomInjection = loom.enabled ? await getLoomContextInjection(loom.dir) : null;
      const toolset = await buildApiWorkspaceToolset(projectPath, projectName, { interactive: false });
      let blocks: TimelineBlock[] = [];
      try {
        await runApiTurn({
          profile,
          modelId: task.modelId,
          thoughtLevel: task.thoughtLevel,
          systemPrompt: [
            `你是 Veloom 后台定时任务执行器。当前项目：${projectName}（${projectPath}）。`,
            loomInjection ?? "",
            skillsInjection ?? "",
          ]
            .filter(Boolean)
            .join("\n\n"),
          messages: [{ role: "user", content: prompt }],
          tools: toolset.tools,
          executeTool: toolset.executeTool,
          callbacks: {
            onTextDelta: (text) => {
              blocks = applyStreamEventToBlocks(blocks, { type: "text_delta", sessionId: runId, text });
            },
            onThoughtDelta: (text) => {
              blocks = applyStreamEventToBlocks(blocks, { type: "thought_delta", sessionId: runId, text });
            },
            onToolCall: (tool) => {
              blocks = applyStreamEventToBlocks(blocks, { type: "tool_call", sessionId: runId, tool });
            },
            onToolCallUpdate: (update) => {
              blocks = applyStreamEventToBlocks(blocks, {
                type: "tool_call_update",
                sessionId: runId,
                toolCallId: update.toolCallId,
                status: update.status,
                outputPreview: update.outputPreview,
                locations: update.locations,
                diffs: update.diffs,
              });
            },
          },
        });
        await syncNewDraftsFromDisk();
        return blocks;
      } finally {
        await toolset.dispose().catch(() => {});
      }
    },
    onRunUpdated: (taskId, run) => {
      sendEvent({ type: "schedule_run_updated", taskId, run });
    },
  });
  scheduler.start();
  registerIpcHandlers();
  createWindow();
  ensureTray();

  if (process.env.VELOOM_SMOKE_TEST === "1") {
    mainWindow?.webContents.once("did-finish-load", () => {
      console.log("VELOOM_SMOKE_READY");
      setTimeout(() => {
        isQuitting = true;
        app.quit();
      }, 400);
    });
  }

  app.on("activate", () => {
    showMainWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", async () => {
  isQuitting = true;
  stopActiveFileWatcher();
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
    tray = null;
  }
  scheduler?.stop();
  for (const id of Array.from(liveSessions.keys())) {
    await closeLiveSession(id);
  }
  db?.close();
});
