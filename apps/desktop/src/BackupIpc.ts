import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, dialog } from "electron";
import { resolveLocalePreference, setActiveLocale, t } from "@veloom/shared/I18nRuntime.js";
import { GLOBAL_LOOM_ID } from "@veloom/shared/LoomTypes.js";
import { appendRuntimeDiagnostic, buildSanitizedDiagnosticsMarkdown } from "./BackupDiagnostics.js";
import { restoreSanitizedBackupBuffer } from "./BackupArchive.js";
import { pausedRestore, runtimeArchive, saveUserArchive } from "./BackupRuntime.js";
import { invalidateCoreAcpProviderCache } from "./CoreAcpCache.js";
import { closeCoreAcpPool } from "./CoreAcpModel.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { veloomLogger } from "./VeloomLogger.js";
import {
  applyPreferencesSideEffects,
  clearTurnPermissions,
  closeAllLiveSessions,
  notifyLoom2Updated,
  revokeExtensionConnections,
  sendEvent,
  stopActiveFileWatcher,
  type MainRuntime,
} from "./MainRuntime.js";
import { drainAllActiveTurns, setRuntimeQuiescing } from "./MainTurnHelpers.js";
import { abortAndDrainCompactions } from "./SettingsSystemIpc.js";
import { lacksNativeAuthorization } from "./TaskPermissions.js";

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
  rt.apiSessionApprovedPermissions?.clear();
  rt.autoTitleEligibleSessions?.clear();
  rt.webSearchGrants?.invalidateAll();
  rt.deferredSessionReloads?.clear();

  await Promise.allSettled([
    Promise.resolve(rt.scheduler?.stop()),
    Promise.resolve(rt.subagents?.disposeAll()),
    Promise.resolve(rt.sidechatService?.disposeAll()),
    Promise.resolve(rt.jobRegistry?.disposeAll()),
    Promise.allSettled([...(rt.sessionConfigUpdates?.values() ?? [])]),
  ]);
}

export async function restoreBackupBufferWithQuiesce(
  rt: MainRuntime,
  zipBuffer: Buffer
): Promise<Awaited<ReturnType<typeof restoreSanitizedBackupBuffer>>> {
  let quiesced = false;
  try {
    const res = await restoreSanitizedBackupBuffer(
      { zipBuffer, dataDir: rt.dataDir, core: rt.loomCore },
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
              await abortAndDrainCompactions(rt, 3000);
            },
            async () => {
              // Cooperative restore yields between SQLite batches while holding BEGIN IMMEDIATE on
              // a second connection. Disable busy_timeout on rt.db during apply so any concurrent
              // main-thread write fails fast instead of deadlocking the event loop for 5 seconds.
              const rawDb = rt.db.getRawDatabase();
              rawDb.exec("PRAGMA busy_timeout = 0;");
              try {
                return await apply();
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
  }
}

export async function syncRuntimeAfterBackupRestore(rt: MainRuntime): Promise<string | undefined> {
  rt.cachedPreferences = await rt.configStore.getAppPreferences();
  setActiveLocale(resolveLocalePreference(rt.cachedPreferences.locale, app.getLocale()));
  await applyPreferencesSideEffects(rt.cachedPreferences);
  rt.activeProjectId = null;
  rt.clearLoomiExternalSelection?.();
  stopActiveFileWatcher(rt);
  rt.goalDriver?.disposeAll();
  for (const inbox of rt.turnInboxes?.values() ?? []) {
    inbox.clear();
  }
  rt.turnInboxes?.clear();
  rt.sessionWorkflows?.disposeAll();
  rt.mcpLoadedTools?.clear();
  rt.apiSessionApprovedPermissions?.clear();
  rt.autoTitleEligibleSessions?.clear();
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

function backupAction<T>(action: () => Promise<T>): () => Promise<T | { ok: false; error: string }> {
  return async () => {
    try {
      return await action();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendRuntimeDiagnostic("error", "backup", message);
      return { ok: false, error: message };
    }
  };
}

export function registerBackupIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");

  handle(
    "veloom:settings:exportBackup",
    backupAction(async () => {
      const stamp = new Date().toISOString().slice(0, 10);
      const picked = await dialog.showSaveDialog({
        title: t("rt.dialog.exportBackupTitle"),
        defaultPath: `veloom-backup-${stamp}.zip`,
        filters: [{ name: t("rt.dialog.backupFilterName"), extensions: ["zip"] }],
      });
      if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
      const archive = await runtimeArchive(rt);
      const { savedPath, notice } = await saveUserArchive(picked.filePath, archive);
      const { fileCount, omittedCount } = archive;
      appendRuntimeDiagnostic(
        notice ? "warn" : "info",
        "backup",
        "Exported sanitized backup (" + fileCount + " files)" + (notice ? " with omissions" : "")
      );
      return { ok: true, savedPath, fileCount, omittedCount, notice };
    })
  );

  handle(
    "veloom:settings:restoreBackup",
    backupAction(async () => {
      const picked = await dialog.showOpenDialog({
        title: t("rt.dialog.restoreBackupTitle"),
        properties: ["openFile"],
        filters: [{ name: t("rt.dialog.restoreBackupFilterName"), extensions: ["zip"] }],
      });
      if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true };
      const fileInfo = await stat(picked.filePaths[0]);
      if (fileInfo.size > 256 * 1024 * 1024) {
        return { ok: false, restoredFiles: 0, error: "备份 ZIP 文件体积超过 256 MB 安全上限" };
      }
      const buf = await readFile(picked.filePaths[0]);
      return restoreBackupBufferWithQuiesce(rt, buf);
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
    { scope: "main-or-loomi" }
  );
}
