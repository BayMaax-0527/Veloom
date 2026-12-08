import { execFile } from "node:child_process";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { app, dialog, ipcMain } from "electron";
import { LoomKernel } from "../../../packages/context-loom/src/Index.js";
import {
  extractApiProfileId,
  isApiProviderId,
  runApiTurn,
} from "../../../packages/acp-gateway/src/Index.js";
import {
  GLOBAL_LOOM_ID,
  type BudgetStatusSnapshot,
  type RuntimeEnvProbeResult,
  type RuntimeToolProbeItem,
  type StorageBreakdownResult,
} from "../../../packages/shared/src/Types.js";
import { exportSanitizedBackupBuffer } from "./BackupArchive.js";
import { appendRuntimeDiagnostic } from "./BackupDiagnostics.js";
import {
  buildCliSpawnEnv,
  closeLiveSession,
  electronFetch,
  type MainRuntime,
  showDesktopNotification,
} from "./MainRuntime.js";
import { sendAppNavigate } from "./MainWindow.js";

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
      execFileAsync(process.platform === "win32" ? "where" : "which", [spec.command], {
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

export function computeBudgetStatus(rt: MainRuntime): BudgetStatusSnapshot {
  const budget = rt.cachedPreferences.budget;
  const dailyLimitUsd = budget?.dailyLimitUsd ?? null;
  const monthlyLimitUsd = budget?.monthlyLimitUsd ?? null;
  const todayStats = rt.db.getUsageStats("today", null);
  const monthStats = rt.db.getUsageStats("30d", null);
  const todayUsd = Number(todayStats.totals.costsByCurrency?.USD ?? 0);
  const monthUsd = Number(monthStats.totals.costsByCurrency?.USD ?? 0);
  return {
    todayUsd: Math.round(todayUsd * 10000) / 10000,
    monthUsd: Math.round(monthUsd * 10000) / 10000,
    dailyLimitUsd,
    monthlyLimitUsd,
    dailyExceeded: dailyLimitUsd !== null && dailyLimitUsd > 0 && todayUsd >= dailyLimitUsd,
    monthlyExceeded: monthlyLimitUsd !== null && monthlyLimitUsd > 0 && monthUsd >= monthlyLimitUsd,
    pauseBackgroundOnLimit: Boolean(budget?.pauseBackgroundOnLimit),
  };
}

export async function runLocalAutoBackup(rt: MainRuntime): Promise<{
  ok: boolean;
  savedPath?: string;
  fileCount?: number;
  totalCopies?: number;
  error?: string;
}> {
  try {
    const backupDir = join(rt.dataDir, "auto-backups");
    await mkdir(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const filename = `veloom-auto-${stamp}.zip`;
    const targetPath = join(backupDir, filename);

    const { buffer, fileCount } = await rt.configStore.withBackupLock(() =>
      exportSanitizedBackupBuffer({ dataDir: rt.dataDir })
    );
    await writeFile(targetPath, buffer);

    const maxCopies = Math.max(1, Math.min(30, rt.cachedPreferences.autoBackup?.maxCopies ?? 5));
    const files = (await readdir(backupDir))
      .filter((name) => name.startsWith("veloom-auto-") && name.endsWith(".zip"))
      .sort()
      .reverse();
    for (const stale of files.slice(maxCopies)) {
      await rm(join(backupDir, stale), { force: true }).catch(() => {});
    }

    const nowIso = new Date().toISOString();
    rt.cachedPreferences = await rt.configStore.setAppPreferences({
      autoBackup: { lastBackupAt: nowIso },
    });
    appendRuntimeDiagnostic("info", "backup", `Auto-backup saved ${filename} (${fileCount} files)`);
    return { ok: true, savedPath: targetPath, fileCount, totalCopies: Math.min(files.length, maxCopies) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendRuntimeDiagnostic("error", "backup", `Auto-backup failed: ${message}`);
    return { ok: false, error: message };
  }
}

export function registerSettingsSystemIpc(rt: MainRuntime): void {
  ipcMain.handle("veloom:settings:pickDirectory", async (_e, title?: string) => {
    const result = await dialog.showOpenDialog({
      title: title?.trim() || "选择目录",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle("veloom:settings:getRuntimeEnvCheck", async (): Promise<RuntimeEnvProbeResult> => {
    const prefs = rt.cachedPreferences;
    const extraDirs = [
      ...(rt.cliAgentInstaller?.getSearchDirs?.() ?? []),
      ...(prefs.runtimeEnv?.extraPathDirs ?? []),
    ];
    const spawnEnv: Record<string, string | undefined> = {
      ...process.env,
      ...(prefs.runtimeEnv?.customVars ?? {}),
      ...buildCliSpawnEnv(null, extraDirs),
    };
    const tools = await Promise.all(RUNTIME_PROBES.map((spec) => probeSingleTool(spec, spawnEnv)));
    const proxySummary =
      prefs.networkProxy?.enabled && prefs.networkProxy.url
        ? `自定义代理：${prefs.networkProxy.url}`
        : "跟随系统网络";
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

  ipcMain.handle("veloom:settings:getStorageBreakdown", async (): Promise<StorageBreakdownResult> => {
    const backupDir = join(rt.dataDir, "auto-backups");
    const [dbMain, dbWal, dbShm, loom2Bytes, quickInboxBytes, draftsBytes, canvasBytes, backupsBytes, autoBackupFiles] =
      await Promise.all([
        fileSizeBytes(rt.dbPath),
        fileSizeBytes(`${rt.dbPath}-wal`),
        fileSizeBytes(`${rt.dbPath}-shm`),
        dirSizeBytes(join(rt.dataDir, "loom2")),
        dirSizeBytes(join(rt.dataDir, "quick-inbox")),
        dirSizeBytes(rt.draftsDir),
        dirSizeBytes(join(rt.dataDir, "canvas-runs")),
        dirSizeBytes(backupDir),
        readdir(backupDir)
          .then((list) => list.filter((n) => n.startsWith("veloom-auto-") && n.endsWith(".zip")).length)
          .catch(() => 0),
      ]);
    const databaseBytes = dbMain + dbWal + dbShm;
    const loomBytes = loom2Bytes + quickInboxBytes;
    const cacheAndDraftsBytes = draftsBytes + canvasBytes;
    const allStats = rt.db.getUsageStats("all", null);
    return {
      dataDir: rt.dataDir,
      databaseBytes,
      loomBytes,
      cacheAndDraftsBytes,
      backupsBytes,
      totalBytes: databaseBytes + loomBytes + cacheAndDraftsBytes + backupsBytes,
      sessionCount: allStats.localActivity.totalSessions,
      scheduledRunCount: allStats.localActivity.totalScheduledRuns,
      autoBackupCount: autoBackupFiles,
      lastAutoBackupAt: rt.cachedPreferences.autoBackup?.lastBackupAt ?? null,
    };
  });

  ipcMain.handle("veloom:settings:cleanupStorage", async () => {
    try {
      const beforeCanvas = await dirSizeBytes(join(rt.dataDir, "canvas-runs"));
      const canvasRunsRoot = join(rt.dataDir, "canvas-runs");
      const activeRunName = rt.canvasRuntimeDir.split("/").pop();
      const entries = await readdir(canvasRunsRoot).catch(() => [] as string[]);
      for (const name of entries) {
        if (name === activeRunName) continue;
        await rm(join(canvasRunsRoot, name), { recursive: true, force: true }).catch(() => {});
      }
      const afterCanvas = await dirSizeBytes(canvasRunsRoot);
      const prunedRuns = rt.db.pruneOldScheduledRuns(30);
      const freedBytes = Math.max(0, beforeCanvas - afterCanvas);
      appendRuntimeDiagnostic(
        "info",
        "storage",
        `Cleanup finished: freed ${freedBytes} bytes, pruned ${prunedRuns} old schedule runs`
      );
      return { ok: true, freedBytes, prunedRuns };
    } catch (error) {
      return { ok: false, freedBytes: 0, prunedRuns: 0, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle("veloom:settings:runAutoBackupNow", () => runLocalAutoBackup(rt));
  ipcMain.handle("veloom:settings:getBudgetStatus", () => computeBudgetStatus(rt));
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
        const kernel = new LoomKernel({ dataRoot: rt.dataDir, projectId: GLOBAL_LOOM_ID });
        try {
          const actions = kernel.listActions(["pending", "draft_saved", "plan_saved"]);
          const now = Date.now();
          const twoHours = 2 * 60 * 60 * 1000;
          const dayStamp = new Date().toISOString().slice(0, 10);
          for (const item of actions) {
            if (item.status !== "pending" && item.status !== "draft_saved" && item.status !== "plan_saved") continue;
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
        } finally {
          kernel.close();
        }
      } catch {
        // ignore transient kernel access errors
      }
    }
  };

  const initialTimer = setTimeout(() => void tick(), 30_000);
  const intervalTimer = setInterval(() => void tick(), 15 * 60 * 1000);
  return () => {
    clearTimeout(initialTimer);
    clearInterval(intervalTimer);
  };
}

/**
 * Compacts older conversation turns into a concise summary using either
 * the user's configured lightweight summary model or the active API profile,
 * with deterministic extractive fallback.
 */
export async function compactSessionHistory(
  rt: MainRuntime,
  sessionId: string
): Promise<{ ok: boolean; compactedCount: number; summary?: string; error?: string }> {
  const sess = rt.db.getSession(sessionId);
  if (!sess) return { ok: false, compactedCount: 0, error: "会话不存在" };
  const allMessages = rt.db.listMessages(sessionId);
  const keepRecent = Math.max(
    2,
    Math.min(20, rt.cachedPreferences.agent?.autoCompactKeepRecentMessages ?? 6)
  );
  if (allMessages.length < keepRecent + 2) {
    return { ok: false, compactedCount: 0, error: "当前对话轮次较少，暂无需压缩上下文。" };
  }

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
    const profiles = await rt.configStore.listApiProfiles();
    const prefs = rt.cachedPreferences;
    const summaryPid = prefs.summaryProviderId;
    const preferredSummaryProfile =
      summaryPid && isApiProviderId(summaryPid)
        ? profiles.find((p) => p.id === extractApiProfileId(summaryPid) && p.enabled)
        : undefined;
    const targetProfile =
      preferredSummaryProfile ??
      (isApiProviderId(sess.providerId)
        ? profiles.find((p) => p.id === extractApiProfileId(sess.providerId) && p.enabled)
        : profiles.find((p) => p.enabled));

    if (targetProfile) {
      const targetModelId =
        preferredSummaryProfile
          ? prefs.summaryModelId || targetProfile.defaultModel
          : isApiProviderId(sess.providerId)
          ? sess.modelId || targetProfile.defaultModel
          : targetProfile.defaultModel;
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
          modelId: targetModelId,
          thoughtLevel: null,
          maxToolRounds: 0,
          systemPrompt:
            "你是对话上下文压缩专家。请将历史对话浓缩为简明清晰的中文 Markdown 摘要（包含：核心目标、已达成结论、涉及文件路径与关键代码/数据事实、待跟进事项），控制在 500 字以内，不要客套。",
          messages: [{ role: "user", content: `请压缩以下 ${toCompact.length} 条对话记录：\n\n${transcript}` }],
          tools: [],
          executeTool: async () => ({ outputText: "" }),
          signal: abort.signal,
          fetchImpl: electronFetch,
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

  await closeLiveSession(rt, sessionId);
  const { compactedCount } = rt.db.replaceSessionMessagesWithCompaction(sessionId, summary, keepRecent);
  return { ok: true, compactedCount, summary };
}
