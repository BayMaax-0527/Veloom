import { runCoreAcpCompletion } from "./CoreAcpModel.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { extractApiProfileId, isApiProviderId, runApiTurn } from "@veloom/acp-gateway";
import { getActiveLocale } from "@veloom/shared/I18nRuntime.js";
import { resolveModelContextWindow } from "@veloom/shared/ModelRegistry.js";
import { confirmedSummaryModel } from "./ChatRecipient.js";
import { DirectUsageCounter, recordDirectTurnUsage } from "./DirectUsageCounter.js";
import type {
  BudgetStatusSnapshot,
  RuntimeEnvProbeResult,
  RuntimeToolProbeItem,
  StorageBreakdownResult,
  UsageStatsSummary,
} from "@veloom/shared/Types.js";
import { app, dialog, shell } from "electron";
import { z } from "zod";
import { backupSummary, runtimeArchive, saveAutoArchive } from "./BackupRuntime.js";
import { resolveAutoBackupDir } from "./BackupDir.js";
import { appendRuntimeDiagnostic } from "./BackupDiagnostics.js";
import { effectiveHistory, historyText, scopedHistory } from "./ConversationHistory.js";
import {
  buildCliSpawnEnv,
  closeLiveSession,
  electronFetch,
  type MainRuntime,
  showDesktopNotification,
} from "./MainRuntime.js";
import { sendAppNavigate } from "./MainWindow.js";
import { platformAdapter } from "./PlatformAdapter.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { listEgressLedger } from "./EgressLedgerService.js";
import { AppAutoUpdater } from "./AppAutoUpdater.js";
import { sweepLongTermStorage } from "./StorageHygiene.js";

const execFileAsync = promisify(execFile);

const RUNTIME_PROBES: ReadonlyArray<{ id: string; label: string; command: string; args: string[] }> = [
  { id: "node", label: "Node.js", command: "node", args: ["--version"] },
  { id: "npm", label: "npm", command: "npm", args: ["--version"] },
  { id: "npx", label: "npx", command: "npx", args: ["--version"] },
  { id: "python3", label: "Python 3", command: "python3", args: ["--version"] },
  { id: "uvx", label: "uvx", command: "uvx", args: ["--version"] },
  { id: "git", label: "Git", command: "git", args: ["--version"] },
];

async function dirSizeBytes(targetPath: string): Promise<number> {
  try {
    const info = await stat(targetPath);
    if (!info.isDirectory()) return info.size;
    const entries = await readdir(targetPath, { withFileTypes: true });
    let sum = 0;
    for (const entry of entries) {
      const full = join(targetPath, entry.name);
      if (entry.isDirectory()) {
        sum += await dirSizeBytes(full);
      } else if (entry.isFile()) {
        const s = await stat(full).catch(() => null);
        if (s) sum += s.size;
      }
    }
    return sum;
  } catch {
    return 0;
  }
}

async function fileSizeBytes(targetPath: string): Promise<number> {
  try {
    const info = await stat(targetPath);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

async function probeSingleTool(
  spec: { id: string; label: string; command: string; args: string[] },
  env: Record<string, string | undefined>
): Promise<RuntimeToolProbeItem> {
  try {
    const [verRes, whichRes] = await Promise.all([
      execFileAsync(spec.command, spec.args, { timeout: 3500, env }),
      execFileAsync(platformAdapter.whichCommand, [spec.command], {
        timeout: 2500,
        env,
      }).catch(() => ({ stdout: "" })),
    ]);
    const rawVer = (verRes.stdout || verRes.stderr || "").trim().split(/\r?\n/)[0] ?? "";
    const shortVer = rawVer
      .replace(/^(?:python3?|git\s+version|uvx|uv|node|npm|npx)\s+/i, "")
      .split(/\s+/)[0]
      ?.trim();
    const resolvedPath = (whichRes.stdout || "").trim().split(/\r?\n/)[0] || null;
    return {
      id: spec.id,
      label: spec.label,
      command: spec.command,
      available: true,
      version: (shortVer || rawVer).slice(0, 32) || "已安装",
      path: resolvedPath,
    };
  } catch {
    return {
      id: spec.id,
      label: spec.label,
      command: spec.command,
      available: false,
      version: null,
      path: null,
    };
  }
}

function reportedUsd(totals: Pick<UsageStatsSummary["totals"], "turns" | "costsByCurrency">) {
  return totals.costsByCurrency?.USD ?? (totals.turns ? null : 0);
}

function atLimit(amount: number | null, limit: number | null) {
  // Compare the full subtotal (including sub-cent charges), not a rounded display value.
  return (
    amount !== null &&
    limit !== null &&
    limit > 0 &&
    (amount >= limit || limit - amount <= Number.EPSILON * limit)
  );
}

export function computeBudgetStatus(rt: MainRuntime): BudgetStatusSnapshot {
  const budget = rt.cachedPreferences.budget;
  const dailyLimitUsd = budget?.dailyLimitUsd ?? null;
  const monthlyLimitUsd = budget?.monthlyLimitUsd ?? null;
  const today = rt.db.getUsageStats("today", null, "budget").totals;
  const month = rt.db.getUsageStats("30d", null, "budget").totals;
  const todayUsd = reportedUsd(today),
    monthUsd = reportedUsd(month);
  const pauseBackgroundOnLimit = Boolean(budget?.pauseBackgroundOnLimit);
  const allowUnpricedBackground = Boolean(budget?.allowUnpricedBackground);
  const dailyExceeded = atLimit(todayUsd, dailyLimitUsd);
  const monthlyExceeded = atLimit(monthUsd, monthlyLimitUsd);
  // A missing invoice is not evidence of overspend. Only pause new automatic Loom
  // work when the user enabled the guard, did not opt in to unpriced background models,
  // and this period contains unverified Loom costs.
  const loomBudgetGap =
    !pauseBackgroundOnLimit || allowUnpricedBackground || dailyExceeded || monthlyExceeded
      ? undefined
      : (dailyLimitUsd ?? 0) > 0 && today.loomUsdUnverifiedTurns
        ? "daily"
        : (monthlyLimitUsd ?? 0) > 0 && month.loomUsdUnverifiedTurns
          ? "monthly"
          : undefined;
  return {
    todayUsd,
    monthUsd,
    todayUnverified: today.usdUnverifiedTurns,
    monthUnverified: month.usdUnverifiedTurns,
    dailyLimitUsd,
    monthlyLimitUsd,
    dailyExceeded,
    monthlyExceeded,
    pauseBackgroundOnLimit,
    allowUnpricedBackground,
    loomBudgetGap,
  };
}

type AutoBackupResult = {
  ok: boolean;
  savedPath?: string;
  fileCount?: number;
  totalCopies?: number;
  notice?: string;
  error?: string;
};

let autoBackupInFlight: Promise<AutoBackupResult> | null = null;

export async function runLocalAutoBackup(rt: MainRuntime): Promise<AutoBackupResult> {
  if (autoBackupInFlight) return autoBackupInFlight;
  autoBackupInFlight = (async (): Promise<AutoBackupResult> => {
    try {
      const archive = await runtimeArchive(rt);
      const { fileCount } = archive;
      const { savedPath, filename, notice, totalCopies } = await saveAutoArchive(
        rt.dataDir,
        archive,
        rt.cachedPreferences.autoBackup?.maxCopies ?? 5,
        rt.cachedPreferences.autoBackup?.backupDir
      );
      const nowIso = new Date().toISOString();
      rt.cachedPreferences = await rt.configStore.setAppPreferences({
        autoBackup: { lastBackupAt: nowIso },
      });
      appendRuntimeDiagnostic(
        notice ? "warn" : "info",
        "backup",
        "Auto-backup saved " + filename + " (" + fileCount + " files)" + (notice ? " " + notice : "")
      );
      return { ok: true, savedPath, fileCount, totalCopies, notice };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendRuntimeDiagnostic("error", "backup", `Auto-backup failed: ${message}`);
      return { ok: false, error: message };
    }
  })().finally(() => {
    autoBackupInFlight = null;
  });
  return autoBackupInFlight;
}

export function registerSettingsSystemIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");

  handle(
    "veloom:settings:pickDirectory",
    async (_e, title?: string) => {
      const result = await dialog.showOpenDialog({
        title: title?.trim() || "选择目录",
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled || result.filePaths.length === 0) return null;
      const picked = result.filePaths[0];
      return picked;
    },
    { argsSchema: z.tuple([z.string().optional()]) }
  );

  handle("veloom:settings:getRuntimeEnvCheck", async (): Promise<RuntimeEnvProbeResult> => {
    const prefs = rt.cachedPreferences;
    const extraDirs = [
      ...(rt.cliAgentInstaller?.getSearchDirs?.() ?? []),
      ...(prefs.runtimeEnv?.extraPathDirs ?? []),
    ];
    const customVars = { ...(prefs.runtimeEnv?.customVars ?? {}) };
    const customPath = customVars.PATH || customVars.Path;
    if (process.platform === "win32" && "Path" in customVars) delete customVars.Path;
    const spawnEnv: Record<string, string | undefined> = {
      ...process.env,
      ...customVars,
      ...buildCliSpawnEnv(null, extraDirs, customPath),
    };
    const tools = await Promise.all(RUNTIME_PROBES.map((spec) => probeSingleTool(spec, spawnEnv)));
    const proxySummary = getActiveLocale() === "en-US" ? "System network proxy" : "跟随系统网络";
    return {
      appVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions.electron || "unknown",
      nodeVersion: process.version,
      proxySummary,
      tools,
    };
  });

  handle(
    "veloom:settings:getStorageBreakdown",
    async (): Promise<StorageBreakdownResult & { lastBackupPartial: boolean }> => {
      const resolvedBackup = resolveAutoBackupDir(rt.dataDir, rt.cachedPreferences.autoBackup?.backupDir);
      const backupDir = resolvedBackup.dir;
      const [
        dbMain,
        dbWal,
        dbShm,
        loomsBytes,
        inboxBytes,
        draftsBytes,
        canvasBytes,
        previewCacheBytes,
        backupsBytes,
        autoBackupFiles,
      ] = await Promise.all([
        fileSizeBytes(rt.dbPath),
        fileSizeBytes(`${rt.dbPath}-wal`),
        fileSizeBytes(`${rt.dbPath}-shm`),
        dirSizeBytes(join(rt.dataDir, "loom-core")),
        dirSizeBytes(join(rt.dataDir, "inbox")),
        dirSizeBytes(rt.draftsDir),
        dirSizeBytes(join(rt.dataDir, "canvas-runs")),
        dirSizeBytes(join(rt.dataDir, "preview-cache")),
        dirSizeBytes(backupDir),
        backupSummary(rt.dataDir, rt.cachedPreferences.autoBackup?.backupDir).catch(() => ({
          count: 0,
          partial: false,
        })),
      ]);
      const databaseBytes = dbMain + dbWal + dbShm;
      const loomBytes = loomsBytes + inboxBytes;
      const cacheAndDraftsBytes = draftsBytes + canvasBytes + previewCacheBytes;
      const counts = rt.db
        .getRawDatabase()
        .prepare(
          "SELECT (SELECT COUNT(*) FROM sessions) AS sessions,(SELECT COUNT(*) FROM scheduled_task_runs) AS runs"
        )
        .get()!;
      const loomSessionCount = rt.db.matterChatOptions().length;
      return {
        dataDir: rt.dataDir,
        databaseBytes,
        loomBytes,
        cacheAndDraftsBytes,
        backupsBytes,
        totalBytes: databaseBytes + loomBytes + cacheAndDraftsBytes + backupsBytes,
        sessionCount: Number(counts.sessions),
        loomSessionCount,
        scheduledRunCount: Number(counts.runs),
        autoBackupCount: autoBackupFiles.count,
        lastBackupPartial: autoBackupFiles.partial,
        lastAutoBackupAt: rt.cachedPreferences.autoBackup?.lastBackupAt ?? null,
        autoBackupDir: resolvedBackup.dir,
        autoBackupInAppData: resolvedBackup.insideAppData,
      };
    }
  );

  handle("veloom:settings:cleanupStorage", async () => {
    try {
      const canvasRunsRoot = join(rt.dataDir, "canvas-runs");
      const previewCacheRoot = join(rt.dataDir, "preview-cache");
      const scannedPdfCacheRoot = join(tmpdir(), "veloom-scanned-pdf-cache");
      const [beforeCanvas, beforePreview, beforeScanned] = await Promise.all([
        dirSizeBytes(canvasRunsRoot),
        dirSizeBytes(previewCacheRoot),
        dirSizeBytes(scannedPdfCacheRoot),
      ]);
      const activeRunName = basename(rt.canvasRuntimeDir);
      const entries = await readdir(canvasRunsRoot).catch(() => [] as string[]);
      for (const name of entries) {
        if (name === activeRunName) continue;
        await shell.trashItem(join(canvasRunsRoot, name)).catch(() => {});
      }
      const previewEntries = await readdir(previewCacheRoot).catch(() => [] as string[]);
      for (const name of previewEntries) {
        await shell.trashItem(join(previewCacheRoot, name)).catch(() => {});
      }
      const scannedEntries = await readdir(scannedPdfCacheRoot).catch(() => [] as string[]);
      for (const name of scannedEntries) {
        await shell.trashItem(join(scannedPdfCacheRoot, name)).catch(() => {});
      }
      const [afterCanvas, afterPreview, afterScanned] = await Promise.all([
        dirSizeBytes(canvasRunsRoot),
        dirSizeBytes(previewCacheRoot),
        dirSizeBytes(scannedPdfCacheRoot),
      ]);
      const prunedRuns = rt.db.pruneOldScheduledRuns(30);
      const freedBytes = Math.max(
        0,
        beforeCanvas - afterCanvas + (beforePreview - afterPreview) + (beforeScanned - afterScanned)
      );
      appendRuntimeDiagnostic(
        "info",
        "storage",
        `Cleanup finished: freed ${freedBytes} bytes, pruned ${prunedRuns} old schedule runs`
      );
      return { ok: true, freedBytes, prunedRuns };
    } catch (error) {
      return {
        ok: false,
        freedBytes: 0,
        prunedRuns: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  handle("veloom:settings:runAutoBackupNow", () => runLocalAutoBackup(rt));
  handle("veloom:settings:getBudgetStatus", () => computeBudgetStatus(rt));
  handle(
    "veloom:security:listEgressLedger",
    (_e, options?: { sessionId?: string | null; limit?: number }) =>
      listEgressLedger(rt.db.getRawDatabase(), options),
    {
      argsSchema: z.tuple([
        z
          .strictObject({
            sessionId: z.string().max(256).nullish(),
            limit: z.number().int().min(1).max(500).optional(),
          })
          .optional(),
      ]),
    }
  );
  const autoUpdater = new AppAutoUpdater({
    currentVersion: app.getVersion(),
    dataDir: rt.dataDir,
    feedUrl: process.env.VELOOM_UPDATE_FEED_URL ?? null,
    fetchImpl: electronFetch,
  });
  handle("veloom:updater:getStatus", () => autoUpdater.getStatus(), {
    argsSchema: z.tuple([]),
  });
  handle("veloom:updater:check", () => autoUpdater.checkForUpdates(), {
    argsSchema: z.tuple([]),
  });
  handle("veloom:updater:download", () => autoUpdater.downloadAvailableUpdate(), {
    argsSchema: z.tuple([]),
  });
}

const notifiedDueKeys = new Set<string>();

/**
 * Starts lightweight 15-minute desktop maintenance loop:
 * 1) Scheduled local sanitized auto-backups
 * 2) Todo due-date desktop notifications (within 2 hours of dueAt)
 */
export function startSettingsMaintenanceLoop(rt: MainRuntime): () => void {
  const tick = async () => {
    const prefs = rt.cachedPreferences;

    // 1) Local Auto-Backup check
    if (prefs.autoBackup?.enabled) {
      const intervalMs = (prefs.autoBackup.intervalDays === 1 ? 1 : 7) * 24 * 60 * 60 * 1000;
      const lastMs = prefs.autoBackup.lastBackupAt ? Date.parse(prefs.autoBackup.lastBackupAt) : 0;
      if (!Number.isFinite(lastMs) || Date.now() - lastMs >= intervalMs) {
        await runLocalAutoBackup(rt);
      }
    }

    // 2) Todo due-date desktop reminder (due within next 2 hours, once per day per todo)
    if (prefs.notifications?.todoDueReminder !== false) {
      try {
        const actions = await rt.loomCore.actions();
        const now = Date.now();
        const twoHours = 2 * 60 * 60 * 1000;
        const localNow = new Date(now);
        const dayStamp = `${localNow.getFullYear()}-${String(localNow.getMonth() + 1).padStart(2, "0")}-${String(localNow.getDate()).padStart(2, "0")}`;
        for (const key of notifiedDueKeys) {
          if (!key.endsWith(`:${dayStamp}`)) notifiedDueKeys.delete(key);
        }
        for (const item of actions) {
          // Loomi's proactive reminders use the user's reporting window. Explicit personal alarms remain separate.
          if (item.origin !== "user") continue;
          if (item.status !== "pending" && item.status !== "draft_saved" && item.status !== "plan_saved")
            continue;
          if (!item.dueAt) continue;
          if (item.snoozedUntil && Date.parse(item.snoozedUntil) > now) continue;
          const dueMs = Date.parse(item.dueAt);
          if (!Number.isFinite(dueMs)) continue;
          if (dueMs >= now - 15 * 60 * 1000 && dueMs <= now + twoHours) {
            const dedupeKey = `${item.actionId}:${dayStamp}`;
            if (notifiedDueKeys.has(dedupeKey)) continue;
            notifiedDueKeys.add(dedupeKey);
            showDesktopNotification("待办即将到期", item.title, () =>
              sendAppNavigate(rt, { tab: "todo", actionId: item.actionId })
            );
          }
        }
      } catch {
        // ignore transient kernel access errors
      }
    }

    // 3) Long-term WAL & storage hygiene (Trash-only)
    if (rt.dataDir) {
      await sweepLongTermStorage({ dataDir: rt.dataDir, db: rt.db }).catch(() => {});
    }
  };

  const initialTimer = setTimeout(() => void tick(), 30_000);
  const intervalTimer = setInterval(() => void tick(), 15 * 60 * 1000);
  return () => {
    clearTimeout(initialTimer);
    clearInterval(intervalTimer);
  };
}

// Only a previously verified recipient may receive history. Failed compaction preserves the originals.
const compactingSessions = new Set<string>();
const activeCompactionsByRuntime = new WeakMap<
  MainRuntime,
  Set<{ sessionId: string; controller: AbortController; done: Promise<void> }>
>();

export async function abortAndDrainCompactions(rt: MainRuntime, timeoutMs = 3000): Promise<boolean> {
  const entries = activeCompactionsByRuntime.get(rt);
  if (!entries || entries.size === 0) return true;
  const snapshot = [...entries];
  for (const item of snapshot) {
    item.controller.abort(new Error("正在停止上下文压缩"));
  }
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      Promise.allSettled(snapshot.map((item) => item.done)),
      new Promise<void>((resolve) => {
        timer = setTimeout(
          () => {
            timedOut = true;
            resolve();
          },
          Math.max(100, timeoutMs)
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return !timedOut;
}

export async function compactSessionHistory(
  rt: MainRuntime,
  sessionId: string,
  options?: { allowActiveTurn?: boolean; automatic?: boolean; signal?: AbortSignal }
): Promise<{
  ok: boolean;
  compactedCount: number;
  summary?: string;
  nextStream?: string;
  extractiveFallback?: boolean;
  error?: string;
}> {
  if (options?.signal?.aborted) {
    return { ok: false, compactedCount: 0, error: "压缩已取消" };
  }
  if (compactingSessions.has(sessionId)) {
    return { ok: false, compactedCount: 0, error: "该会话正在压缩上下文，请稍候" };
  }
  if (!options?.allowActiveTurn && rt.activeTurns.has(sessionId)) {
    return { ok: false, compactedCount: 0, error: "当前会话正在生成回复，暂不压缩上下文" };
  }
  compactingSessions.add(sessionId);
  const abort = new AbortController();
  let resolveCompactionDone!: () => void;
  const compactionDone = new Promise<void>((resolve) => {
    resolveCompactionDone = resolve;
  });
  let rtCompactions = activeCompactionsByRuntime.get(rt);
  if (!rtCompactions) {
    rtCompactions = new Set();
    activeCompactionsByRuntime.set(rt, rtCompactions);
  }
  const compactionEntry = { sessionId, controller: abort, done: compactionDone };
  rtCompactions.add(compactionEntry);
  try {
    const sess = rt.db.getSession(sessionId);
    if (!sess) return { ok: false, compactedCount: 0, error: "会话不存在" };
    const original = rt.db.listMessages(sessionId);
    const scope = rt.db.historyScope?.(sessionId);
    const allMessages = scope ? scopedHistory(original, scope) : original;
    const keepRecent = Math.max(
      2,
      Math.min(20, rt.cachedPreferences.agent?.autoCompactKeepRecentMessages ?? 6)
    );
    if (allMessages.length < keepRecent + 2) {
      return { ok: false, compactedCount: 0, error: "当前对话轮次较少，暂无需压缩上下文。" };
    }

    let split = allMessages.length - keepRecent;
    while (split > 0 && allMessages[split].role === "assistant") split--;
    const validToCompact = effectiveHistory(allMessages.slice(0, split));
    const toCompactIds = validToCompact.map((m) => m.id);
    const stopped = (error: string) => ({ ok: false, compactedCount: 0, error });
    const unavailable = "无法核对原对话的摘要接收方，已保留原文。请检查当前模型和摘要设置。";
    if (!validToCompact.length) return stopped("当前可压缩的历史不足。");
    const cli = !isApiProviderId(sess.providerId);
    const profileId = cli ? null : extractApiProfileId(sess.providerId);
    const revision = () =>
      JSON.stringify([
        rt.liveSessionRevision,
        rt.sessionRevisions?.get(sessionId),
        rt.cachedPreferences.cliOverrides,
        rt.cachedPreferences.runtimeEnv,
        rt.cachedPreferences.codexSessionIsolation,
      ]);
    const initial = revision();
    const allowedCli = () =>
      cli &&
      sess.modelId &&
      scope?.recipient === "cli" &&
      scope.provider === sess.providerId &&
      scope.model === sess.modelId &&
      revision() === initial &&
      (!rt.cachedPreferences.summaryProviderId ||
        (rt.cachedPreferences.summaryProviderId === sess.providerId &&
          (!rt.cachedPreferences.summaryModelId || rt.cachedPreferences.summaryModelId === sess.modelId)));
    const readProfile = async () => (await rt.configStore.listApiProfiles()).find((p) => p.id === profileId);
    const profile = cli ? undefined : await readProfile();
    const modelId = profile ? confirmedSummaryModel(rt, sess, profile) : allowedCli() ? sess.modelId : null;
    if (!modelId) return stopped(unavailable);
    const snapshot = JSON.stringify(original.map((m) => [m.id, m.role, m.content, m.blocks]));
    const signal = options?.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
    const current = () => {
      const latest = rt.db.getSession(sessionId);
      return (
        JSON.stringify(scope) === JSON.stringify(rt.db.historyScope?.(sessionId)) &&
        !signal.aborted &&
        latest &&
        !rt.sessionConfigUpdates?.has(sessionId) &&
        latest.projectId === sess.projectId &&
        latest.providerId === sess.providerId &&
        latest.modelId === sess.modelId &&
        (!(options?.automatic || options?.allowActiveTurn) ||
          rt.cachedPreferences.agent?.autoCompactEnabled !== false) &&
        (options?.allowActiveTurn || !rt.activeTurns.has(sessionId)) &&
        (profile ? confirmedSummaryModel(rt, latest, profile) === modelId : allowedCli()) &&
        JSON.stringify(rt.db.listMessages(sessionId).map((m) => [m.id, m.role, m.content, m.blocks])) ===
          snapshot
      );
    };
    const authorized = async () => {
      if (cli) return Boolean(current());
      const checked = await readProfile();
      return checked && confirmedSummaryModel(rt, sess, checked) === modelId && current();
    };
    const systemPrompt =
      "你是对话上下文压缩专家。请将历史对话浓缩为简明清晰的中文 Markdown 摘要（包含：核心目标、已达成结论、涉及文件路径与关键代码/数据事实、待跟进事项），控制在 500 字以内，不要客套。";
    const transcript = validToCompact
      .map((m) => {
        const roleLabel = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : "历史摘要";
        const body = historyText(m).trim();
        return `[${roleLabel}]\n${body}`;
      })
      .join("\n\n---\n\n");

    const buildExtractiveSummary = (): string => {
      const userGoals = validToCompact
        .filter((m) => m.role === "user")
        .slice(-4)
        .map((m) => `- ${historyText(m).replace(/\s+/g, " ").trim().slice(0, 140)}`)
        .filter((s) => s.length > 2);
      const lastAssistant = validToCompact
        .filter((m) => m.role === "assistant")
        .slice(-2)
        .map((m) => `- ${historyText(m).replace(/\s+/g, " ").trim().slice(0, 180)}`)
        .filter((s) => s.length > 2);
      const fileRefs = Array.from(
        new Set((transcript.match(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+/g) ?? []).slice(0, 10))
      );
      return [
        "### 核心目标与用户要求",
        ...(userGoals.length ? userGoals : ["- （见后续保留消息）"]),
        ...(fileRefs.length ? ["", "### 涉及文件路径", ...fileRefs.map((p) => `- \`${p}\``)] : []),
        ...(lastAssistant.length ? ["", "### 近期结论", ...lastAssistant] : []),
      ]
        .join("\n")
        .slice(0, 1200);
    };

    const contextWindow = resolveModelContextWindow(modelId);
    const CHUNK_CHARS = Math.max(12_000, Math.min(72_000, Math.floor(contextWindow * 2.2)));
    const chunks: string[] = [];
    for (let offset = 0; offset < transcript.length; offset += CHUNK_CHARS) {
      chunks.push(transcript.slice(offset, offset + CHUNK_CHARS));
    }

    const compactionStartedAt = Date.now();
    const timeoutAbort = new AbortController();
    const summarySignal = AbortSignal.any([signal, timeoutAbort.signal]);
    const timer = setTimeout(() => timeoutAbort.abort(new Error("compaction_timeout")), 45_000);
    let extractiveFallback = false;
    try {
      if (!current()) return stopped(unavailable);
      let collected = "";
      const runSummaryOnce = async (promptBody: string): Promise<string> => {
        let out = "";
        if (!profile) {
          const provider = (await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true })).find(
            (p) => p.id === sess.providerId && p.ready
          );
          if (!provider || !current()) throw new Error(unavailable);
          const result = await runCoreAcpCompletion(
            rt,
            {
              engine: "acp:" + provider.id + ":" + modelId,
              provider: provider.id,
              model: modelId,
              thoughtLevel: null,
              acpProvider: provider,
            },
            { stage: "S1", system: systemPrompt, input: promptBody, hash: sessionId },
            summarySignal,
            (res, charge) => {
              const hasTokens =
                typeof res.tokens === "number" ||
                typeof res.inputTokens === "number" ||
                typeof res.outputTokens === "number";
              if (!hasTokens && !charge) return;
              try {
                rt.db.recordUsageEvent({
                  sessionId,
                  projectId: sess.projectId,
                  source: "chat",
                  providerId: sess.providerId,
                  modelId: res.reported || modelId,
                  tokensReported: hasTokens,
                  inputTokens: res.inputTokens ?? 0,
                  outputTokens: res.outputTokens ?? 0,
                  totalTokens: res.tokens ?? (res.inputTokens ?? 0) + (res.outputTokens ?? 0),
                  contextUsed: res.tokens ?? 0,
                  contextSize: 0,
                  costAmount: charge?.amount ?? null,
                  costCurrency: charge?.currency ?? null,
                  durationMs: Date.now() - compactionStartedAt,
                });
              } catch {
                // ignore ledger write failure
              }
            },
            undefined,
            () => Boolean(current())
          );
          out = result.text;
        } else {
          const meter = new DirectUsageCounter();
          try {
            await runApiTurn({
              profile,
              modelId,
              thoughtLevel: null,
              maxToolRounds: 0,
              systemPrompt,
              messages: [{ role: "user", content: promptBody }],
              tools: [],
              executeTool: async () => ({ outputText: "" }),
              nativeSearch: { enabled: false, forceDisable: true },
              signal: summarySignal,
              fetchImpl: async (url, init) => {
                if (!(await authorized()) || !current()) throw new Error(unavailable);
                return electronFetch(url, { ...init, redirect: "error" });
              },
              breaker: rt.llmCircuitBreaker,
              callbacks: {
                onTextDelta: (d) => {
                  out += d;
                },
                onUsage: (usage) => {
                  meter.add(usage);
                },
              },
            });
          } finally {
            recordDirectTurnUsage(rt, {
              sessionId,
              projectId: sess.projectId,
              providerId: sess.providerId,
              modelId,
              startedAt: compactionStartedAt,
              totals: { ...meter.totals, searchCount: 0 },
              actorKind: "compaction",
            });
          }
        }
        return out.trim();
      };

      try {
        if (chunks.length <= 1) {
          collected = await runSummaryOnce(
            `请压缩以下 ${validToCompact.length} 条对话记录：\n\n${transcript}`
          );
        } else {
          const partials: string[] = [];
          for (let i = 0; i < chunks.length; i += 1) {
            if (signal.aborted || timeoutAbort.signal.aborted) break;
            const part = await runSummaryOnce(
              `请提取第 ${i + 1}/${chunks.length} 段历史记录的关键目标、结论、文件路径与待办：\n\n${chunks[i]}`
            );
            if (part) partials.push(part);
          }
          if (partials.length > 0 && !signal.aborted && !timeoutAbort.signal.aborted) {
            collected = await runSummaryOnce(
              `请将以下 ${partials.length} 段分块摘要合并为一份最终精炼摘要（500 字以内）：\n\n${partials.join("\n\n---\n\n")}`
            );
            if (!collected) collected = partials.join("\n\n");
          }
        }
      } catch {
        if (signal.aborted) return stopped("压缩取消，已保留原文。");
        if (!(await authorized()) || !current()) return stopped(unavailable);
        collected = buildExtractiveSummary();
        extractiveFallback = true;
      }

      if (signal.aborted) return stopped("压缩取消，已保留原文。");
      if (!collected.trim()) {
        if (!(await authorized()) || !current()) return stopped(unavailable);
        collected = buildExtractiveSummary();
        extractiveFallback = true;
      }
      if (!(await authorized())) return stopped(unavailable);
      if (!options?.allowActiveTurn) await closeLiveSession(rt, sessionId);
      if (!(await authorized()) || !current()) return stopped(unavailable);
      const summary =
        "### 对话上下文压缩摘要（已压缩 " +
        toCompactIds.length +
        " 条历史消息" +
        (extractiveFallback ? " · 本地抽取兜底" : "") +
        "）\n\n" +
        collected.trim();
      if (scope) {
        const ids = validToCompact.map((m) => m.originMessageId || m.id);
        const nextStream = randomUUID();
        const nextScope = {
          ...scope,
          salt: scope.salt ?? scope.stream,
          stream: nextStream,
          exclude: [...new Set([...scope.exclude, ...ids])],
          summary: { through: ids.at(-1)!, text: summary },
        };
        const lastCompacted = validToCompact.at(-1);
        const firstKept = allMessages[split];
        if (typeof rt.db.applyScopedCompaction === "function") {
          rt.db.applyScopedCompaction(
            sessionId,
            nextScope,
            summary,
            lastCompacted?.createdAt ?? null,
            firstKept?.createdAt ?? null
          );
        } else {
          const compactionId = `compact-${Date.now().toString(36)}`;
          const summaryMsg = rt.db.addMessage({
            sessionId,
            role: "system",
            content: summary,
            blocks: [
              {
                id: `blk-${compactionId}`,
                type: "compaction",
                compactionId,
                status: "completed",
                summary,
              },
            ],
          });
          rt.db.saveHistoryScope(sessionId, {
            ...nextScope,
            exclude: [...new Set([...nextScope.exclude, summaryMsg.id])],
          });
          rt.db.updateSessionConfig?.(sessionId, { resetAcp: true });
        }
        return {
          ok: true,
          compactedCount: ids.length,
          summary,
          nextStream,
          ...(extractiveFallback ? { extractiveFallback: true } : {}),
        };
      }
      const { compactedCount } = rt.db.replaceSessionMessagesWithCompaction(
        sessionId,
        summary,
        keepRecent,
        toCompactIds
      );
      return {
        ok: true,
        compactedCount,
        summary,
        nextStream: randomUUID(),
        ...(extractiveFallback ? { extractiveFallback: true } : {}),
      };
    } catch {
      return stopped(signal.aborted ? "压缩取消或超时，已保留原文。" : "当前模型未能完成压缩，已保留原文。");
    } finally {
      clearTimeout(timer);
    }
  } finally {
    rtCompactions.delete(compactionEntry);
    resolveCompactionDone();
    compactingSessions.delete(sessionId);
  }
}
