import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { resolveLocalePreference, setActiveLocale, t } from "@veloom/shared/I18nRuntime.js";
import { GLOBAL_LOOM_ID } from "@veloom/shared/LoomTypes.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SensitivePathRules.js";
import type { BackupExportOptions, BackupRestoreOptions } from "@veloom/shared/Types.js";
import { app, dialog, shell } from "electron";
import { inspectBackupBuffer, restoreSanitizedBackupBuffer } from "./BackupArchive.js";
import { appendRuntimeDiagnostic, buildSanitizedDiagnosticsMarkdown } from "./BackupDiagnostics.js";
import {
  listBackupArchivesInDir,
  resolveAutoBackupDir,
  resolveProjectBackupDir,
  validateCustomBackupDir,
} from "./BackupDir.js";
import { pausedRestore, runtimeArchive, saveUserArchive } from "./BackupRuntime.js";
import { clearAllComputerUseRuntimeGrants } from "./ComputerUseApprovalBridge.js";
import { invalidateCoreAcpProviderCache } from "./CoreAcpCache.js";
import { closeCoreAcpPool } from "./CoreAcpModel.js";
import { dismissStartupRecoveryNotice, readStartupRecoveryNotice } from "./DatabaseSchema.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import {
  applyPreferencesSideEffects,
  clearTurnPermissions,
  closeAllLiveSessions,
  type MainRuntime,
  notifyLoom2Updated,
  revokeExtensionConnections,
  sendEvent,
  stopActiveFileWatcher,
} from "./MainRuntime.js";
import { drainAllActiveTurns, setRuntimeQuiescing } from "./MainTurnHelpers.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import {
  abortAndDrainCompactions,
  drainAutoBackup,
  drainSettingsMaintenanceTick,
} from "./SettingsSystemIpc.js";
import { lacksNativeAuthorization } from "./TaskPermissions.js";
import { clearAllPrivacyTaintedSessions } from "./TurnPrivacyRouter.js";
import { isInsideAppDataDir } from "./UserDataIsolation.js";
import { veloomLogger } from "./VeloomLogger.js";

const restoringRuntimes = new WeakSet<MainRuntime>();
const authorizedBackupPathsByRuntime = new WeakMap<MainRuntime, Set<string>>();
function rememberAuthorizedBackupPath(rt: MainRuntime, p: string): void {
  let set = authorizedBackupPathsByRuntime.get(rt);
  if (!set) {
    set = new Set<string>();
    authorizedBackupPathsByRuntime.set(rt, set);
  }
  if (set.size > 512) {
    const oldest = set.values().next().value;
    if (oldest) set.delete(oldest);
  }
  set.add(p);
}
function isAuthorizedBackupPath(rt: MainRuntime, p: string): boolean {
  return Boolean(authorizedBackupPathsByRuntime.get(rt)?.has(p));
}

export async function quiesceRuntimeForBackupRestore(rt: MainRuntime): Promise<void> {
  const knownSessions = new Set<string>();
  try {
    for (const project of rt.db?.listProjects?.({ includeHidden: true }) ?? []) {
      for (const sess of rt.db.listSessions(project.id)) {
        knownSessions.add(sess.id);
      }
    }
  } catch {
    // ignore if db is unavailable
  }
  for (const sid of rt.activeTurns?.keys() ?? []) knownSessions.add(sid);
  for (const sid of rt.turnInboxes?.keys() ?? []) knownSessions.add(sid);
  for (const sid of rt.liveSessions?.keys() ?? []) knownSessions.add(sid);
  for (const sid of Object.keys(rt.sessionWorkflows?.listStatuses?.() ?? {})) knownSessions.add(sid);

  rt.workbenchHub?.closeAllDetachedWindows?.();
  rt.terminalManager?.disposeAll?.();
  stopActiveFileWatcher(rt, { force: true });
  rt.goalDriver?.retireAllForOverwrite?.();
  rt.goalDriver?.disposeAll();
  for (const inbox of rt.turnInboxes?.values() ?? []) {
    inbox.clear();
  }
  rt.turnInboxes?.clear();
  for (const [sid, controller] of rt.activeTurns ?? []) {
    controller.abort(new Error("正在恢复备份，已停止进行中的对话"));
    clearTurnPermissions(rt, sid, { includeLifecycleOwned: true });
  }
  for (const [reqId, pending] of Array.from(rt.pendingPermissions?.entries() ?? [])) {
    rt.pendingPermissions.delete(reqId);
    pending.resolve(null);
  }
  for (const [reqId, pending] of Array.from(rt.pendingElicitations?.entries() ?? [])) {
    rt.pendingElicitations.delete(reqId);
    pending.resolve({ action: "cancel" });
  }
  rt.sessionWorkflows?.disposeAll();
  for (const sid of knownSessions) {
    rt.teamBoard?.disposeSession(sid);
    rt.crossSessionGuard?.disposeSession(sid);
    rt.browserBridge?.clearSession(sid);
  }
  rt.mcpLoadedTools?.clear();
  rt.activatedBuiltinToolSuites?.clear();
  rt.apiSessionApprovedPermissions?.clear();
  rt.autoTitleEligibleSessions?.clear();
  clearAllComputerUseRuntimeGrants(rt);
  clearAllPrivacyTaintedSessions(rt);
  rt.webSearchGrants?.invalidateAll();
  rt.deferredSessionReloads?.clear();

  await Promise.allSettled([
    Promise.resolve(rt.scheduler?.stop()),
    Promise.resolve(rt.speechService?.cancelActiveSessions?.("external")),
    Promise.resolve(rt.subagents?.disposeAll()),
    Promise.resolve(rt.sidechatService?.disposeAll()),
    Promise.resolve(rt.jobRegistry?.disposeAll()),
    Promise.allSettled([...(rt.sessionConfigUpdates?.values() ?? [])]),
  ]);
}

export async function restoreBackupBufferWithQuiesce(
  rt: MainRuntime,
  zipBuffer: Buffer,
  options: { passphrase?: string; targetProjectPath?: string } = {}
): Promise<Awaited<ReturnType<typeof restoreSanitizedBackupBuffer>>> {
  if (restoringRuntimes.has(rt)) {
    return {
      ok: false,
      restoredFiles: 0,
      error: "正在恢复备份，请勿重复操作",
    };
  }
  restoringRuntimes.add(rt);
  let quiesced = false;
  try {
    const res = await restoreSanitizedBackupBuffer(
      {
        zipBuffer,
        dataDir: rt.dataDir,
        core: rt.loomCore,
        passphrase: options.passphrase,
        targetProjectPath: options.targetProjectPath,
        secretCodec: rt.configStore.getSecretCodec?.(),
      },
      async (apply) => {
        quiesced = true;
        setRuntimeQuiescing(rt, true);
        await quiesceRuntimeForBackupRestore(rt);
        try {
          return await pausedRestore(
            rt,
            async () => {
              await closeAllLiveSessions(rt);
              const drained = await drainAllActiveTurns(rt, 5000);
              if (!drained) {
                throw new Error("仍有进行中的对话未能及时停止，已取消恢复备份，请稍后重试。");
              }
              const drainedCompactions = await abortAndDrainCompactions(rt, 3000);
              const drainedMaintenance = await drainSettingsMaintenanceTick(rt, 3000);
              const drainedAutoBackup = await drainAutoBackup(rt, 3000);
              if (!drainedCompactions || !drainedMaintenance || !drainedAutoBackup) {
                throw new Error("后台维护或自动备份任务尚未结束，已取消恢复备份，请稍后重试。");
              }
            },
            async (skipCore) => {
              // Cooperative restore yields between SQLite batches while holding BEGIN IMMEDIATE on
              // a second connection. Disable busy_timeout on rt.db during apply so any concurrent
              // main-thread write fails fast instead of deadlocking the event loop for 5 seconds.
              const rawDb = rt.db.getRawDatabase();
              rawDb.exec("PRAGMA busy_timeout = 0;");
              try {
                return await apply(skipCore);
              } finally {
                try {
                  rawDb.exec("PRAGMA busy_timeout = 5000;");
                } catch {
                  // ignore if db was closed
                }
              }
            }
          );
        } catch (error) {
          rt.scheduler?.start();
          throw error;
        }
      }
    );
    if (res.ok) {
      const notice = await syncRuntimeAfterBackupRestore(rt);
      if (notice) res.notice = [res.notice, notice].filter(Boolean).join("。");
      appendRuntimeDiagnostic("info", "backup", `Restored backup (${res.restoredFiles} files)`);
    }
    return res;
  } finally {
    if (quiesced) setRuntimeQuiescing(rt, false);
    restoringRuntimes.delete(rt);
  }
}

export async function syncRuntimeAfterBackupRestore(rt: MainRuntime): Promise<string | undefined> {
  rt.cachedPreferences = await rt.configStore.getAppPreferences();
  setActiveLocale(resolveLocalePreference(rt.cachedPreferences.locale, app.getLocale()));
  await applyPreferencesSideEffects(rt.cachedPreferences);
  rt.activeProjectId = null;
  rt.clearLoomiExternalSelection?.();
  stopActiveFileWatcher(rt, { force: true });
  rt.workbenchHub?.closeAllDetachedWindows?.();
  rt.terminalManager?.disposeAll?.();
  stopActiveFileWatcher(rt, { force: true });
  rt.goalDriver?.disposeAll();
  for (const inbox of rt.turnInboxes?.values() ?? []) {
    inbox.clear();
  }
  rt.turnInboxes?.clear();
  rt.sessionWorkflows?.disposeAll();
  rt.mcpLoadedTools?.clear();
  rt.activatedBuiltinToolSuites?.clear();
  rt.apiSessionApprovedPermissions?.clear();
  rt.autoTitleEligibleSessions?.clear();
  clearAllComputerUseRuntimeGrants(rt);
  clearAllPrivacyTaintedSessions(rt);
  rt.webSearchGrants?.invalidateAll();
  rt.deferredSessionReloads?.clear();
  rt.providerConfigCache.clear();
  invalidateCoreAcpProviderCache(rt);
  await closeCoreAcpPool(rt).catch(() => {});
  await revokeExtensionConnections(rt);
  rt.db.recoverInterruptedTaskRuns();
  rt.sessionRecovery?.reconcileInterruptedSessions();
  let notice: string | undefined;
  try {
    await rt.loomCore.refresh();
  } catch {
    rt.loomCore.cachedActions = [];
    notice = "脉络暂不可用，请在服务恢复后检查读取范围";
  }
  for (const task of rt.db.listAllEnabledScheduledTasks()) {
    if (lacksNativeAuthorization(task)) rt.db.toggleScheduledTask(task.id, false);
  }
  rt.scheduler?.start();
  rt.refreshTray?.();
  notifyLoom2Updated(rt, GLOBAL_LOOM_ID, "backup_restore");
  for (const project of rt.db.listProjects()) {
    notifyLoom2Updated(rt, project.id, "backup_restore");
  }
  sendEvent(rt, { type: "app_state_restored" });
  return notice;
}

function backupAction<A extends unknown[], T>(
  action: (...args: A) => Promise<T>
): (...args: A) => Promise<T | { ok: false; error: string }> {
  return async (...args: A) => {
    try {
      return await action(...args);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendRuntimeDiagnostic("error", "backup", message);
      return { ok: false, error: message };
    }
  };
}

function sanitizeBackupSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (cleaned || "project").slice(0, 40);
}

function findContainingProject(
  rt: MainRuntime,
  dirPath: string
): { id: string; name: string; path: string } | undefined {
  const target = resolve(dirPath);
  for (const proj of rt.db.listProjects()) {
    const root = resolve(proj.path);
    const rel = relative(root, target);
    if (
      rel === "" ||
      (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel))
    ) {
      return proj;
    }
  }
  return undefined;
}

export function registerBackupIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");

  handle(
    "veloom:settings:openBackupDir",
    backupAction(async () => {
      const resolved = resolveAutoBackupDir(rt.dataDir, rt.cachedPreferences?.autoBackup?.backupDir);
      await mkdir(resolved.dir, { recursive: true, mode: 0o700 });
      const err = await shell.openPath(resolved.dir);
      if (err) return { ok: false, path: resolved.dir, error: err };
      return { ok: true, path: resolved.dir };
    })
  );

  handle(
    "veloom:settings:pickBackupDir",
    backupAction(async (_e, options?: { projectId?: string }) => {
      let chosenDir = "";
      if (options?.projectId) {
        const proj = rt.db.getProject(options.projectId);
        if (!proj) return { ok: false, error: "未找到所选项目" };
        if (isInsideAppDataDir(rt.dataDir, proj.path)) {
          return { ok: false, error: "该项目位于应用内部目录中，请先迁移到外部目录后再设为备份目录" };
        }
        chosenDir = resolveProjectBackupDir(proj.path);
      } else {
        const picked = await dialog.showOpenDialog({
          title: "选择自动备份存放目录",
          properties: ["openDirectory", "createDirectory"],
        });
        if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true };
        chosenDir = picked.filePaths[0];
      }
      const validated = validateCustomBackupDir(rt.dataDir, chosenDir);
      await mkdir(validated, { recursive: true, mode: 0o700 });
      rt.cachedPreferences = await rt.configStore.setAppPreferences({
        autoBackup: { backupDir: validated },
      });
      const containing = findContainingProject(rt, validated);
      return {
        ok: true,
        dir: validated,
        insideProject: Boolean(containing),
        ...(containing ? { projectName: containing.name } : {}),
      };
    })
  );

  handle("veloom:settings:listBackups", async (_e, options?: { projectId?: string | null }) => {
    const resolved = resolveAutoBackupDir(rt.dataDir, rt.cachedPreferences?.autoBackup?.backupDir);
    const items = await listBackupArchivesInDir(resolved.dir, "auto");
    const targetProjId = options?.projectId ?? rt.activeProjectId;
    const proj = targetProjId ? rt.db.getProject(targetProjId) : null;
    const projectItems =
      proj && existsSync(proj.path)
        ? await listBackupArchivesInDir(resolveProjectBackupDir(proj.path), "project", proj.name)
        : [];
    for (const item of items) {
      const real = await realpath(item.path).catch(() => resolve(item.path));
      rememberAuthorizedBackupPath(rt, real);
    }
    for (const item of projectItems) {
      const real = await realpath(item.path).catch(() => resolve(item.path));
      rememberAuthorizedBackupPath(rt, real);
    }
    return {
      dir: resolved.dir,
      isCustom: resolved.isCustom,
      insideAppData: resolved.insideAppData,
      items,
      projectItems,
    };
  });

  handle(
    "veloom:settings:inspectBackup",
    backupAction(async (_e, filePath?: string) => {
      let targetPath = filePath?.trim() || "";
      let selectedViaDialog = false;
      if (!targetPath) {
        const picked = await dialog.showOpenDialog({
          title: t("rt.dialog.restoreBackupTitle"),
          properties: ["openFile"],
          filters: [{ name: t("rt.dialog.restoreBackupFilterName"), extensions: ["zip", "vbackup"] }],
        });
        if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true };
        targetPath = picked.filePaths[0];
        selectedViaDialog = true;
      }
      if (!/\.(?:zip|vbackup)$/i.test(targetPath)) {
        return { ok: false, error: "仅支持 .zip 或 .vbackup 备份文件" };
      }
      const realTarget = await realpath(targetPath).catch(() => resolve(targetPath));
      if (selectedViaDialog) {
        rememberAuthorizedBackupPath(rt, realTarget);
      } else if (!isAuthorizedBackupPath(rt, realTarget)) {
        return { ok: false, error: "请通过系统文件选择器选择要检查的备份文件" };
      }
      if (isBlockedSensitiveHostPath({ realTargetPath: realTarget, dataDir: rt.dataDir }).blocked) {
        return { ok: false, error: "已拒绝读取受保护目录中的文件" };
      }
      const fileInfo = await stat(realTarget);
      if (fileInfo.size > 256 * 1024 * 1024) {
        return { ok: false, error: "备份文件体积超过 256 MB 安全上限" };
      }
      const buf = await readFile(realTarget);
      const meta = await inspectBackupBuffer(buf);
      return {
        ok: true,
        filePath: targetPath,
        sizeBytes: fileInfo.size,
        ...meta,
      };
    })
  );

  handle(
    "veloom:settings:exportBackup",
    backupAction(async (_e, options?: BackupExportOptions) => {
      const scope = options?.scope === "project" ? "project" : "global";
      const encrypted = Boolean(options?.encrypted);
      const ext = encrypted ? "vbackup" : "zip";
      const stamp = new Date().toISOString().slice(0, 10);

      let defaultName = `veloom-backup-${stamp}.${ext}`;
      let defaultDir: string | undefined;
      if (scope === "project") {
        const projectId = options?.projectId?.trim();
        if (!projectId) return { ok: false, error: "单项目备份缺少项目标识" };
        const proj = rt.db.getProject(projectId);
        if (!proj) return { ok: false, error: "未找到要备份的项目" };
        defaultName = `veloom-project-${sanitizeBackupSlug(proj.name)}-${stamp}.${ext}`;
        defaultDir = options?.saveToDir?.trim() || resolveProjectBackupDir(proj.path);
      } else {
        const customDir = rt.cachedPreferences?.autoBackup?.backupDir?.trim();
        if (options?.saveToDir?.trim()) {
          defaultDir = options.saveToDir.trim();
        } else if (customDir && existsSync(customDir)) {
          defaultDir = customDir;
        }
      }

      const picked = await dialog.showSaveDialog({
        title:
          scope === "project"
            ? encrypted
              ? "导出单项目加密完整备份 (.vbackup)"
              : "导出单项目备份 (.zip)"
            : encrypted
              ? "导出全局加密完整备份 (.vbackup)"
              : t("rt.dialog.exportBackupTitle"),
        defaultPath: defaultDir ? join(defaultDir, defaultName) : defaultName,
        filters: [
          {
            name: encrypted ? "Veloom 加密完整备份 (.vbackup)" : t("rt.dialog.backupFilterName"),
            extensions: [ext],
          },
        ],
      });
      if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
      const archive = await runtimeArchive(rt, {
        scope,
        projectId: options?.projectId,
        encrypted,
        passphrase: options?.passphrase,
      });
      const { savedPath, notice } = await saveUserArchive(picked.filePath, archive);
      rememberAuthorizedBackupPath(rt, await realpath(savedPath).catch(() => resolve(savedPath)));
      const { fileCount, omittedCount } = archive;
      appendRuntimeDiagnostic(
        notice ? "warn" : "info",
        "backup",
        `Exported ${scope} ${encrypted ? "encrypted" : "standard"} backup (${fileCount} files)` +
          (notice ? " with omissions" : "")
      );
      return { ok: true, savedPath, fileCount, omittedCount, encrypted, scope, notice };
    })
  );

  handle(
    "veloom:settings:restoreBackup",
    backupAction(async (_e, options?: BackupRestoreOptions) => {
      let targetPath = options?.filePath?.trim() || "";
      let selectedViaDialog = false;
      if (!targetPath) {
        const picked = await dialog.showOpenDialog({
          title: t("rt.dialog.restoreBackupTitle"),
          properties: ["openFile"],
          filters: [{ name: t("rt.dialog.restoreBackupFilterName"), extensions: ["zip", "vbackup"] }],
        });
        if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true };
        targetPath = picked.filePaths[0];
        selectedViaDialog = true;
      }
      if (!/\.(?:zip|vbackup)$/i.test(targetPath)) {
        return { ok: false, restoredFiles: 0, error: "仅支持 .zip 或 .vbackup 备份文件" };
      }
      const realBackupPath = await realpath(targetPath).catch(() => resolve(targetPath));
      if (selectedViaDialog) {
        rememberAuthorizedBackupPath(rt, realBackupPath);
      } else if (!isAuthorizedBackupPath(rt, realBackupPath)) {
        return { ok: false, restoredFiles: 0, error: "请通过系统文件选择器选择要还原的备份文件" };
      }
      if (isBlockedSensitiveHostPath({ realTargetPath: realBackupPath, dataDir: rt.dataDir }).blocked) {
        return { ok: false, restoredFiles: 0, error: "已拒绝读取受保护目录中的备份文件" };
      }
      const fileInfo = await stat(realBackupPath);
      if (fileInfo.size > 256 * 1024 * 1024) {
        return { ok: false, restoredFiles: 0, error: "备份文件体积超过 256 MB 安全上限" };
      }
      const buf = await readFile(realBackupPath);
      let resolvedTargetProjectPath: string | undefined;
      if (options?.targetProjectPath?.trim()) {
        const targetDir = options.targetProjectPath.trim();
        resolvedTargetProjectPath = await realpath(targetDir);
        if (
          !rt.selectedExternalPaths.has(targetDir) &&
          !rt.selectedExternalPaths.has(resolvedTargetProjectPath)
        ) {
          return { ok: false, restoredFiles: 0, error: "请通过系统文件夹选择器选择项目还原目录" };
        }
        const targetInfo = await stat(resolvedTargetProjectPath);
        if (!targetInfo.isDirectory() || dirname(resolvedTargetProjectPath) === resolvedTargetProjectPath) {
          return { ok: false, restoredFiles: 0, error: "请选择有效的项目文件夹（不能为文件或磁盘根目录）" };
        }
        if (
          isInsideAppDataDir(rt.dataDir, resolvedTargetProjectPath) ||
          resolvedTargetProjectPath === homedir() ||
          isBlockedSensitiveHostPath({ realTargetPath: resolvedTargetProjectPath, dataDir: rt.dataDir })
            .blocked
        ) {
          return {
            ok: false,
            restoredFiles: 0,
            error: "不能将项目还原到应用内部数据目录、用户主目录或系统敏感目录中",
          };
        }
      }
      return restoreBackupBufferWithQuiesce(rt, buf, {
        passphrase: options?.passphrase,
        targetProjectPath: resolvedTargetProjectPath,
      });
    })
  );

  handle(
    "veloom:settings:exportDiagnostics",
    backupAction(async () => {
      const stamp = new Date().toISOString().slice(0, 10);
      const picked = await dialog.showSaveDialog({
        title: t("rt.dialog.exportDiagTitle"),
        defaultPath: `veloom-diagnostics-${stamp}.md`,
        filters: [{ name: t("rt.dialog.mdReportFilterName"), extensions: ["md"] }],
      });
      if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };

      const [acpProviders, apiProfiles, mcpServers, mailAccounts] = await Promise.all([
        detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true, includeAuthStatus: false }).catch(
          () => []
        ),
        rt.configStore.listApiProfiles().catch(() => []),
        rt.configStore.listMcpServers().catch(() => []),
        rt.configStore.listMailAccounts().catch(() => []),
      ]);

      const mainDbBytes = (await stat(rt.dbPath).catch(() => null))?.size ?? 0;
      const mainWalBytes = (await stat(`${rt.dbPath}-wal`).catch(() => null))?.size ?? 0;
      const loomDbBytes = (await stat(join(rt.dataDir, "loom-core", "loom-lite.sqlite")).catch(() => null))
        ?.size;
      let quickCheckOk = true;
      try {
        const qc = rt.db.getRawDatabase().prepare("PRAGMA quick_check(1)").get() as
          | Record<string, unknown>
          | undefined;
        quickCheckOk = String(Object.values(qc ?? {})[0] ?? "ok").toLowerCase() === "ok";
      } catch {
        quickCheckOk = false;
      }

      const report = buildSanitizedDiagnosticsMarkdown({
        appVersion: app.getVersion(),
        platform: `${process.platform}-${process.arch}`,
        nodeVersion: process.version,
        electronVersion: process.versions.electron,
        keychainEncrypted: rt.configStore.isKeychainEncryptionActive(),
        providersSummary: [
          ...acpProviders.map((p) => ({
            id: p.id,
            ready: p.ready,
            detail: p.authDetail || p.authStatus || undefined,
          })),
          ...apiProfiles.map((p) => ({
            id: `api:${p.id}`,
            ready: p.enabled && Boolean(p.defaultModel),
            detail: p.protocol,
          })),
        ],
        mcpSummary: mcpServers.map((m) => ({
          name: m.name,
          enabled: m.enabled,
          transport: m.transport,
          hasAuth: Boolean(m.hasAuthToken || m.hasOAuthToken),
        })),
        mailSummary: mailAccounts.map((m) => ({
          name: m.name,
          enabled: m.enabled,
          hasPassword: m.hasPassword,
          lastError: m.lastError,
        })),
        projectCount: rt.db.listProjects().length,
        storageSummary: { mainDbBytes, mainWalBytes, loomDbBytes, quickCheckOk },
        workerHealth: rt.loomCore?.workerHealth,
      });
      await writeFile(picked.filePath, report, "utf8");
      return { ok: true, savedPath: picked.filePath };
    })
  );

  let rendererErrorWindowStart = Date.now();
  let rendererErrorCount = 0;
  handle(
    "veloom:diagnostics:reportRendererError",
    (
      _event,
      payload: {
        source: "error-boundary" | "window-error" | "unhandled-rejection";
        message: string;
        stack?: string;
        componentStack?: string;
      }
    ) => {
      const now = Date.now();
      if (now - rendererErrorWindowStart > 60_000) {
        rendererErrorWindowStart = now;
        rendererErrorCount = 0;
      }
      rendererErrorCount += 1;
      if (rendererErrorCount > 30) {
        return { ok: true, throttled: true };
      }
      appendRuntimeDiagnostic("error", `renderer:${payload.source}`, payload.message.slice(0, 400));
      veloomLogger.error("renderer", payload.message.slice(0, 500), {
        source: payload.source,
        stack: payload.stack?.slice(0, 1200),
        componentStack: payload.componentStack?.slice(0, 800),
      });
      return { ok: true };
    },
    { scope: "all-windows" }
  );

  handle("veloom:settings:getStartupRecoveryNotice", () => readStartupRecoveryNotice(rt.dataDir));
  handle("veloom:settings:dismissStartupRecoveryNotice", async () => {
    const ok = await dismissStartupRecoveryNotice(rt.dataDir);
    return { ok };
  });
  handle("veloom:lifecycle:rendererReady", () => ({ ok: true }));
}
