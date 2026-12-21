import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { extractApiProfileId, isApiProviderId, runApiTurn } from "@veloom/acp-gateway";
import { hash } from "@veloom/context-loom/core/Contracts";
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
import { appendRuntimeDiagnostic } from "./BackupDiagnostics.js";
import { runCoreAcpCompletion } from "./CoreAcpModel.js";
import { isFailedUserTurnMessage } from "./DatabaseMessages.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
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

function reportedUsd(totals: UsageStatsSummary["totals"]) {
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
  const today = rt.db.getUsageStats("today", null).totals;
  const month = rt.db.getUsageStats("30d", null).totals;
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
        rt.cachedPreferences.autoBackup?.maxCopies ?? 5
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
    const sanitizedProxyUrl = prefs.networkProxy?.url
      ? prefs.networkProxy.url.replace(/\b((?:https?|socks4|socks5h?):\/\/)([^/\s:@]+:[^/\s@]+@)/gi, "$1***@")
      : "";
    const proxySummary =
      prefs.networkProxy?.enabled && sanitizedProxyUrl ? `自定义代理：${sanitizedProxyUrl}` : "跟随系统网络";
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
      const backupDir = join(rt.dataDir, "auto-backups");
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
        backupSummary(rt.dataDir).catch(() => ({ count: 0, partial: false })),
      ]);
      const databaseBytes = dbMain + dbWal + dbShm;
      const loomBytes = loomsBytes + inboxBytes;
      const cacheAndDraftsBytes = draftsBytes + canvasBytes + previewCacheBytes;
      const allStats = rt.db.getUsageStats("all", null);
      const loomSessionCount = rt.db.matterChatOptions().length;
      return {
        dataDir: rt.dataDir,
        databaseBytes,
        loomBytes,
        cacheAndDraftsBytes,
        backupsBytes,
        totalBytes: databaseBytes + loomBytes + cacheAndDraftsBytes + backupsBytes,
        sessionCount: allStats.localActivity.totalSessions,
        loomSessionCount,
        scheduledRunCount: allStats.localActivity.totalScheduledRuns,
        autoBackupCount: autoBackupFiles.count,
        lastBackupPartial: autoBackupFiles.partial,
        lastAutoBackupAt: rt.cachedPreferences.autoBackup?.lastBackupAt ?? null,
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
const compactingSessions = new Set<string>();

export async function compactSessionHistory(
  rt: MainRuntime,
  sessionId: string,
  options?: { allowActiveTurn?: boolean; signal?: AbortSignal }
): Promise<{
  ok: boolean;
  compactedCount: number;
  summary?: string;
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
  try {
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
    const toCompactIds = toCompact.map((m) => m.id);
    const validToCompact = toCompact.filter((m) => !isFailedUserTurnMessage(m));
    const buildExtractiveFallback = (): string => {
      const lines: string[] = [`### 对话上下文压缩摘要（已压缩 ${toCompact.length} 条历史消息）`, ""];
      for (const m of validToCompact) {
        const who = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : "背景摘要";
        const body = (m.content || "").replace(/\s+/g, " ").trim();
        if (!body) continue;
        lines.push(`- **${who}**：${body.length > 220 ? `${body.slice(0, 220)}…` : body}`);
      }
      return lines.join("\n").slice(0, 4800);
    };

    const systemPrompt =
      "你是对话上下文压缩专家。请将历史对话浓缩为简明清晰的中文 Markdown 摘要（包含：核心目标、已达成结论、涉及文件路径与关键代码/数据事实、待跟进事项），控制在 500 字以内，不要客套。";
    const transcript = validToCompact
      .map((m) => {
        const roleLabel = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : "历史摘要";
        const body = (m.content || "").trim();
        return `[${roleLabel}]\n${body.length > 1400 ? `${body.slice(0, 1400)}…` : body}`;
      })
      .join("\n\n---\n\n")
      .slice(0, 24000);
    const userPrompt = `请压缩以下 ${validToCompact.length} 条对话记录：\n\n${transcript}`;

    let summary = "";
    const prefs = rt.cachedPreferences;
    const summaryPid = prefs.summaryProviderId;
    const wantsExplicitCliSummary = Boolean(summaryPid && !isApiProviderId(summaryPid));
    const wantsExplicitApiSummary = Boolean(summaryPid && isApiProviderId(summaryPid));
    const sessionIsApi = isApiProviderId(sess.providerId);

    if (validToCompact.length > 0 && !options?.signal?.aborted) {
      // 1) Try Direct API when explicitly configured as summary provider or session itself runs on Direct API
      if (!wantsExplicitCliSummary && (wantsExplicitApiSummary || sessionIsApi)) {
        try {
          const profiles = await rt.configStore.listApiProfiles();
          const usableApi = (p: (typeof profiles)[number]) => p.enabled && !p.credentialsUnavailable;
          const preferredSummaryProfile = wantsExplicitApiSummary
            ? profiles.find((p) => p.id === extractApiProfileId(summaryPid!) && usableApi(p))
            : undefined;
          const targetProfile =
            preferredSummaryProfile ??
            (sessionIsApi
              ? (profiles.find((p) => p.id === extractApiProfileId(sess.providerId) && usableApi(p)) ??
                profiles.find((p) => usableApi(p)))
              : undefined);

          if (targetProfile) {
            const targetModelId = preferredSummaryProfile
              ? prefs.summaryModelId || targetProfile.defaultModel
              : sessionIsApi
                ? sess.modelId || targetProfile.defaultModel
                : targetProfile.defaultModel;

            const abort = new AbortController();
            const timer = setTimeout(() => abort.abort(), 18_000);
            const onOuterAbort = () => abort.abort();
            options?.signal?.addEventListener("abort", onOuterAbort, { once: true });
            try {
              let collected = "";
              await runApiTurn({
                profile: targetProfile,
                modelId: targetModelId,
                thoughtLevel: null,
                maxToolRounds: 0,
                systemPrompt,
                messages: [{ role: "user", content: userPrompt }],
                tools: [],
                executeTool: async () => ({ outputText: "" }),
                signal: abort.signal,
                fetchImpl: electronFetch,
                breaker: rt.llmCircuitBreaker,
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
              options?.signal?.removeEventListener("abort", onOuterAbort);
            }
          }
        } catch {
          summary = "";
        }
      }

      // 2) Try CLI ACP completion when explicitly requested, session runs on CLI, or API summary failed
      if (!summary && !options?.signal?.aborted && (wantsExplicitCliSummary || !sessionIsApi)) {
        try {
          const acpProviders = await detectDesktopAcpProviders(rt, {
            onlyInstalledOrAdded: true,
            includeAuthStatus: true,
          }).catch(() => []);
          const preferredCliIds = [
            wantsExplicitCliSummary ? summaryPid : null,
            !sessionIsApi ? sess.providerId : null,
            prefs.defaultProviderId && !isApiProviderId(prefs.defaultProviderId)
              ? prefs.defaultProviderId
              : null,
          ].filter((v): v is string => Boolean(v));
          const cliProv =
            preferredCliIds
              .map((id) => acpProviders.find((p) => p.id === id && p.ready && p.launchCommand))
              .find(Boolean) ?? acpProviders.find((p) => p.ready && p.launchCommand);

          if (cliProv) {
            const cliModel =
              wantsExplicitCliSummary && prefs.summaryModelId
                ? prefs.summaryModelId
                : cliProv.id === sess.providerId && sess.modelId
                  ? sess.modelId
                  : "default";
            const abort = new AbortController();
            const timer = setTimeout(() => abort.abort(), 35_000);
            const onOuterAbort = () => abort.abort();
            options?.signal?.addEventListener("abort", onOuterAbort, { once: true });
            try {
              const acpRes = await runCoreAcpCompletion(
                rt,
                {
                  engine: `acp:${cliProv.id}:${cliModel}`,
                  provider: cliProv.id,
                  model: cliModel,
                  thoughtLevel: null,
                  acpProvider: cliProv,
                },
                {
                  stage: "S1",
                  system: systemPrompt,
                  input: userPrompt,
                  hash: hash("S1", systemPrompt, userPrompt),
                },
                abort.signal
              );
              if (acpRes.text.trim()) {
                summary = `### 对话上下文压缩摘要（已压缩 ${toCompact.length} 条历史消息）\n\n${acpRes.text.trim()}`;
              }
            } finally {
              clearTimeout(timer);
              options?.signal?.removeEventListener("abort", onOuterAbort);
            }
          }
        } catch {
          summary = "";
        }
      }
    }

    if (options?.signal?.aborted) {
      return { ok: false, compactedCount: 0, error: "压缩已取消" };
    }
    // Re-check session existence and active-turn guard after async summarization to prevent TOCTOU races
    if (!rt.db.getSession(sessionId)) {
      return { ok: false, compactedCount: 0, error: "会话已被删除" };
    }
    if (!options?.allowActiveTurn && rt.activeTurns.has(sessionId)) {
      return { ok: false, compactedCount: 0, error: "新对话已开始，本次后台压缩已取消以避免覆盖消息" };
    }

    let extractiveFallback = false;
    if (!summary) {
      summary = buildExtractiveFallback();
      extractiveFallback = true;
    }

    if (!options?.allowActiveTurn) {
      await closeLiveSession(rt, sessionId);
    }
    const { compactedCount } = rt.db.replaceSessionMessagesWithCompaction(
      sessionId,
      summary,
      keepRecent,
      toCompactIds
    );
    return { ok: true, compactedCount, summary, ...(extractiveFallback ? { extractiveFallback: true } : {}) };
  } finally {
    compactingSessions.delete(sessionId);
  }
}
