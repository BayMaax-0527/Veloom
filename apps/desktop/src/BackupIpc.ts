import { readFile, stat, writeFile } from "node:fs/promises";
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
  type MainRuntime,
} from "./MainRuntime.js";
import { lacksNativeAuthorization } from "./TaskPermissions.js";

export async function syncRuntimeAfterBackupRestore(rt: MainRuntime): Promise<string | undefined> {
  rt.cachedPreferences = await rt.configStore.getAppPreferences();
  setActiveLocale(resolveLocalePreference(rt.cachedPreferences.locale, app.getLocale()));
  await applyPreferencesSideEffects(rt.cachedPreferences);
  rt.providerConfigCache.clear();
  invalidateCoreAcpProviderCache(rt);
  await closeCoreAcpPool(rt).catch(() => {});
  await revokeExtensionConnections(rt);
  rt.db.recoverInterruptedTaskRuns();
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
      const res = await restoreSanitizedBackupBuffer(
        { zipBuffer: buf, dataDir: rt.dataDir, core: rt.loomCore },
        async (apply) => {
          for (const [sid, controller] of rt.activeTurns) {
            controller.abort(new Error("正在恢复备份，已停止进行中的对话"));
            clearTurnPermissions(rt, sid);
          }
          await rt.scheduler?.stop();
          try {
            return await pausedRestore(rt, () => closeAllLiveSessions(rt), apply);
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
