import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { extractApiProfileId, isApiProviderId, runApiTurn } from "@veloom/acp-gateway";
import { getActiveLocale } from "@veloom/shared/I18nRuntime.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import type {
  BudgetStatusSnapshot,
  RuntimeEnvProbeResult,
  StorageBreakdownResult,
  UsageStatsSummary,
} from "@veloom/shared/Types.js";
import { mergeProcessEnv, readEnvPath } from "@veloom/shared/WinFsHelpers.js";
import { app, dialog, shell } from "electron";
import { z } from "zod";
import { AppAutoUpdater, readPackagedUpdateConfig } from "./AppAutoUpdater.js";
import { appendRuntimeDiagnostic } from "./BackupDiagnostics.js";
import { resolveAutoBackupDir } from "./BackupDir.js";
import { backupSummary, runtimeArchive, saveAutoArchive } from "./BackupRuntime.js";
import {
  confirmedRecipientProfile,
  confirmedSummaryModel,
  resolveCompactionTarget,
} from "./ChatRecipient.js";
import { effectiveHistory, historyText, scopedHistory } from "./ConversationHistory.js";
import { runCoreAcpCompletion } from "./CoreAcpModel.js";
import { DirectUsageCounter, recordDirectTurnUsage } from "./DirectUsageCounter.js";
import { listEgressLedger } from "./EgressLedgerService.js";
import {
  buildCliSpawnEnv,
  closeLiveSession,
  electronFetch,
  type MainRuntime,
  showDesktopNotification,
} from "./MainRuntime.js";
import { sendAppNavigate } from "./MainWindow.js";
import { isRuntimeQuiescing } from "./RuntimeQuiesceState.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { sanitizeRuntimeEnvVars } from "./SecurityRules.js";
import {
  buildExtractiveCompactionSummary,
  chunkCompactionTranscript,
  hasCompactionLocalOnlyMaterial,
  needsCompactionAcpLookup,
} from "./SettingsCompactHelper.js";
import { dirSizeBytes, fileSizeBytes, probeSingleTool, RUNTIME_PROBES } from "./SettingsRuntimeProbes.js";
import { sweepLongTermStorage } from "./StorageHygiene.js";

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

const autoBackupInFlightByRuntime = new WeakMap<MainRuntime, Promise<AutoBackupResult>>();

export async function drainAutoBackup(rt: MainRuntime, timeoutMs = 4000): Promise<boolean> {
  const inflight = autoBackupInFlightByRuntime.get(rt);
  if (!inflight) return true;
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      inflight.then(
        () => {},
        () => {}
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(
          () => {
            timedOut = true;
            resolve();
          },
          Math.max(50, timeoutMs)
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return !timedOut;
}

export async function runLocalAutoBackup(rt: MainRuntime): Promise<AutoBackupResult> {
  if (isRuntimeQuiescing(rt)) {
    return { ok: false, error: "正在恢复备份，已暂停自动备份" };
  }
  const existing = autoBackupInFlightByRuntime.get(rt);
  if (existing) return existing;
  const task = (async (): Promise<AutoBackupResult> => {
    try {
      const archive = await runtimeArchive(rt);
      if (isRuntimeQuiescing(rt)) {
        return { ok: false, error: "正在恢复备份，已取消自动备份" };
      }
      const { fileCount } = archive;
      const { savedPath, filename, notice, totalCopies } = await saveAutoArchive(
        rt.dataDir,
        archive,
        rt.cachedPreferences.autoBackup?.maxCopies ?? 5,
        rt.cachedPreferences.autoBackup?.backupDir
      );
      if (!isRuntimeQuiescing(rt)) {
        const nowIso = new Date().toISOString();
        const updatedPrefs = await rt.configStore.setAppPreferences({
          autoBackup: { lastBackupAt: nowIso },
        });
        if (!isRuntimeQuiescing(rt)) {
          rt.cachedPreferences = updatedPrefs;
        }
      }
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
    if (autoBackupInFlightByRuntime.get(rt) === task) autoBackupInFlightByRuntime.delete(rt);
  });
  autoBackupInFlightByRuntime.set(rt, task);
  return task;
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
      rt.selectedExternalPaths.add(picked);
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
    const customVars = sanitizeRuntimeEnvVars(prefs.runtimeEnv?.customVars);
    const customPath = readEnvPath(customVars);
    for (const key of Object.keys(customVars)) {
      if (key.toLowerCase() === "path") delete customVars[key];
    }
    const spawnEnv: Record<string, string | undefined> = mergeProcessEnv(
      mergeProcessEnv(process.env, customVars),
      buildCliSpawnEnv(null, extraDirs, customPath)
    );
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
      const db = rt.db.getRawDatabase();
      // Use the export population, including archived conversations. The picker
      // for live chat references intentionally has a different eligibility rule.
      const totals = db
        .prepare(
          "SELECT project_id, COUNT(*) AS total, SUM(loom_reference_enabled=1) AS referenced FROM sessions GROUP BY project_id"
        )
        .all();
      const backupSessionsByProject = Object.fromEntries(
        totals.map((row) => [
          String(row.project_id),
          { all: Number(row.total), loom: Number(row.referenced) },
        ])
      );
      const runs = db.prepare("SELECT COUNT(*) AS total FROM scheduled_task_runs").get()!;

      return {
        dataDir: rt.dataDir,
        databaseBytes,
        loomBytes,
        cacheAndDraftsBytes,
        backupsBytes,
        totalBytes: databaseBytes + loomBytes + cacheAndDraftsBytes + backupsBytes,
        sessionCount: totals.reduce((sum, row) => sum + Number(row.total), 0),
        loomSessionCount: totals.reduce((sum, row) => sum + Number(row.referenced), 0),
        backupSessionsByProject,
        scheduledRunCount: Number(runs.total),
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
  const packagedUpdate = readPackagedUpdateConfig(
    typeof app?.getAppPath === "function" ? app.getAppPath() : ""
  );
  const autoUpdater = new AppAutoUpdater({
    currentVersion: typeof app?.getVersion === "function" ? app.getVersion() : "0.0.0",
    dataDir: rt.dataDir,
    feedUrl: process.env.VELOOM_UPDATE_FEED_URL?.trim() || packagedUpdate.feedUrl,
    publicKey: process.env.VELOOM_UPDATE_PUBLIC_KEY?.trim() || packagedUpdate.publicKey,
    fetchImpl: electronFetch,
  });
  rt.abortAutoUpdater = () => autoUpdater.abort();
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
const activeMaintenanceTicksByRuntime = new WeakMap<MainRuntime, Set<Promise<void>>>();

export async function drainSettingsMaintenanceTick(rt: MainRuntime, timeoutMs = 4000): Promise<boolean> {
  const active = activeMaintenanceTicksByRuntime.get(rt);
  if (!active || active.size === 0) return true;
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      Promise.allSettled([...active]),
      new Promise<void>((resolve) => {
        timer = setTimeout(
          () => {
            timedOut = true;
            resolve();
          },
          Math.max(50, timeoutMs)
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return !timedOut;
}

/**
 * Starts lightweight 15-minute desktop maintenance loop:
 * 1) Scheduled local sanitized auto-backups
 * 2) Todo due-date desktop notifications (within 2 hours of dueAt)
 */
export function startSettingsMaintenanceLoop(rt: MainRuntime): (() => void) & { drain: () => Promise<void> } {
  let stopped = false;
  let sweepInFlight = false;
  const activeTicks = new Set<Promise<void>>();
  activeMaintenanceTicksByRuntime.set(rt, activeTicks);
  const tick = async () => {
    if (stopped || rt.isQuitting || isRuntimeQuiescing(rt)) return;
    const prefs = rt.cachedPreferences;

    // 1) Local Auto-Backup check
    if (prefs.autoBackup?.enabled) {
      const intervalMs = (prefs.autoBackup.intervalDays === 1 ? 1 : 7) * 24 * 60 * 60 * 1000;
      const lastMs = prefs.autoBackup.lastBackupAt ? Date.parse(prefs.autoBackup.lastBackupAt) : 0;
      if (!Number.isFinite(lastMs) || Date.now() - lastMs >= intervalMs) {
        await runLocalAutoBackup(rt);
      }
    }
    if (stopped || rt.isQuitting) return;

    // 2) Todo due-date desktop reminder (due within next 2 hours, once per day per todo)
    if (prefs.notifications?.todoDueReminder !== false) {
      try {
        const actions = await rt.loomCore.actions();
        if (stopped || rt.isQuitting) return;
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
    if (stopped || rt.isQuitting) return;

    // 3) Long-term WAL & storage hygiene (Trash-only)
    if (rt.dataDir && !sweepInFlight && !isRuntimeQuiescing(rt)) {
      sweepInFlight = true;
      try {
        await sweepLongTermStorage({
          dataDir: rt.dataDir,
          db: rt.db,
          ...(rt.canvasRuntimeDir ? { excludeNames: [basename(rt.canvasRuntimeDir)] } : {}),
        }).catch(() => {});
      } finally {
        sweepInFlight = false;
      }
    }
  };

  const runTick = (): Promise<void> => {
    if (stopped || rt.isQuitting) return Promise.resolve();
    const task = tick().finally(() => {
      activeTicks.delete(task);
    });
    activeTicks.add(task);
    return task;
  };

  const initialTimer = setTimeout(() => void runTick(), 30_000);
  const intervalTimer = setInterval(() => void runTick(), 15 * 60 * 1000);
  return Object.assign(
    () => {
      stopped = true;
      clearTimeout(initialTimer);
      clearInterval(intervalTimer);
    },
    {
      drain: () => Promise.allSettled([...activeTicks]).then(() => {}),
    }
  );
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
    const transcript = validToCompact
      .map((m) => {
        const roleLabel = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : "历史摘要";
        const body = historyText(m).trim();
        return `[${roleLabel}]\n${body}`;
      })
      .join("\n\n---\n\n");
    const cli = !isApiProviderId(sess.providerId);
    const revision = () =>
      JSON.stringify([
        rt.liveSessionRevision,
        rt.sessionRevisions?.get(sessionId),
        rt.cachedPreferences.cliOverrides,
        rt.cachedPreferences.runtimeEnv,
        rt.cachedPreferences.codexSessionIsolation,
        rt.cachedPreferences.summaryProviderId,
        rt.cachedPreferences.summaryModelId,
        rt.cachedPreferences.privacyModeEnabled,
        rt.cachedPreferences.privacyProviderId,
        rt.cachedPreferences.privacyModelId,
      ]);
    const initial = revision();
    const allowedCli = () =>
      cli &&
      Boolean(sess.modelId) &&
      scope?.recipient === "cli" &&
      scope.provider === sess.providerId &&
      scope.model === sess.modelId &&
      revision() === initial;
    const allProfiles = await rt.configStore.listApiProfiles();
    const currentApiProfile = cli
      ? undefined
      : allProfiles.find((p) => p.id === extractApiProfileId(sess.providerId));
    const currentSessionVerified = cli
      ? Boolean(allowedCli() && sess.modelId)
      : Boolean(currentApiProfile && confirmedRecipientProfile(rt, sess, currentApiProfile));
    if (!currentSessionVerified) return stopped(unavailable);
    const acpProviders = needsCompactionAcpLookup(allowedCli(), rt.cachedPreferences)
      ? await import("./MainIpcCliAgents.js")
          .then((m) => m.detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true }))
          .catch(() => [])
      : [];
    const hasLocalOnlyMaterial = hasCompactionLocalOnlyMaterial(validToCompact);
    const target = resolveCompactionTarget({
      rt,
      session: sess,
      profiles: allProfiles,
      acpProviders,
      transcript,
      hasLocalOnlyMaterial,
      allowedCli,
    });
    if (!target) return stopped(unavailable);
    const modelId = target.kind === "extractive_only" ? sess.modelId || "local-extractive" : target.modelId;
    const profile = target.kind === "api" ? target.profile : undefined;
    const targetProviderId = target.kind === "extractive_only" ? sess.providerId : target.providerId;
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
        revision() === initial &&
        (!(options?.automatic || options?.allowActiveTurn) ||
          rt.cachedPreferences.agent?.autoCompactEnabled !== false) &&
        (options?.allowActiveTurn || !rt.activeTurns.has(sessionId)) &&
        JSON.stringify(rt.db.listMessages(sessionId).map((m) => [m.id, m.role, m.content, m.blocks])) ===
          snapshot
      );
    };
    const authorized = async () => {
      if (!current()) return false;
      const latestProfiles = await rt.configStore.listApiProfiles();
      const stillVerified = cli
        ? allowedCli()
        : (() => {
            const cid = extractApiProfileId(sess.providerId);
            const cur = latestProfiles.find((p) => p.id === cid);
            return Boolean(cur && confirmedRecipientProfile(rt, sess, cur));
          })();
      if (!stillVerified) return false;
      if (target.kind === "extractive_only") return true;
      if (target.kind === "acp") return target.explicitConfigured ? true : allowedCli();
      const checked = latestProfiles.find(
        (p) =>
          p.id === target.profile.id &&
          p.enabled &&
          !p.credentialsUnavailable &&
          p.baseUrl.trim().length > 0 &&
          p.baseUrl === target.profile.baseUrl &&
          p.apiKey === target.profile.apiKey &&
          JSON.stringify(Object.entries(p.headers ?? {}).sort()) ===
            JSON.stringify(Object.entries(target.profile.headers ?? {}).sort())
      );
      if (!checked) return false;
      return target.explicitConfigured ? true : confirmedSummaryModel(rt, sess, checked) === modelId;
    };
    const systemPrompt =
      "你是对话上下文压缩专家。请将历史对话浓缩为简明清晰的中文 Markdown 摘要（包含：核心目标、已达成结论、涉及文件路径与关键代码/数据事实、待跟进事项），控制在 500 字以内，不要客套。";

    const buildExtractiveSummary = () => buildExtractiveCompactionSummary(validToCompact, transcript);
    const chunks = chunkCompactionTranscript(transcript, modelId);

    const compactionStartedAt = Date.now();
    const timeoutAbort = new AbortController();
    const summarySignal = AbortSignal.any([signal, timeoutAbort.signal]);
    const timer = setTimeout(() => timeoutAbort.abort(new Error("compaction_timeout")), 45_000);
    let extractiveFallback = false;
    try {
      if (!current()) return stopped(unavailable);
      let collected = "";
      const runSummaryOnce = async (promptBody: string): Promise<string> => {
        if (target.kind === "extractive_only") {
          extractiveFallback = true;
          return buildExtractiveSummary();
        }
        const shield = target.maskPii ? createReversiblePiiShield() : null;
        const effectivePrompt = shield ? shield.mask(promptBody).text : promptBody;
        let out = "";
        if (!profile) {
          const provider = acpProviders.find((p) => p.id === targetProviderId && p.ready);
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
            { stage: "S1", system: systemPrompt, input: effectivePrompt, hash: sessionId },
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
                  providerId: targetProviderId,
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
              messages: [{ role: "user", content: effectivePrompt }],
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
              providerId: targetProviderId,
              modelId,
              startedAt: compactionStartedAt,
              totals: { ...meter.totals, searchCount: 0 },
              actorKind: "compaction",
            });
          }
        }
        return (shield ? shield.unmask(out) : out).trim();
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
