import { readFile, writeFile } from "node:fs/promises";
import { app, dialog, ipcMain } from "electron";
import { withSpaceSerialLock } from "../../../packages/context-loom/src/Index.js";
import { GLOBAL_LOOM_ID } from "../../../packages/shared/src/LoomTypes.js";
import { appendRuntimeDiagnostic, buildSanitizedDiagnosticsMarkdown } from "./BackupDiagnostics.js";
import { exportSanitizedBackupBuffer, restoreSanitizedBackupBuffer } from "./BackupArchive.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import {
  applyPreferencesSideEffects,
  clearTurnPermissions,
  closeAllLiveSessions,
  notifyLoom2Updated,
  revokeExtensionConnections,
  type MainRuntime,
} from "./MainRuntime.js";
import { lacksNativeAuthorization } from "./TaskPermissions.js";

export async function syncRuntimeAfterBackupRestore(rt: MainRuntime): Promise<void> {
  rt.cachedPreferences = await rt.configStore.getAppPreferences();
  await applyPreferencesSideEffects(rt.cachedPreferences);
  rt.providerConfigCache.clear();
  await revokeExtensionConnections(rt);
  rt.db.recoverInterruptedTaskRuns();
  await rt.quickInboxDistiller.resume();
  for (const task of rt.db.listAllEnabledScheduledTasks()) {
    if (lacksNativeAuthorization(task)) rt.db.toggleScheduledTask(task.id, false);
  }
  rt.scheduler?.start();
  rt.refreshTray?.();
  notifyLoom2Updated(rt, GLOBAL_LOOM_ID, "backup_restore");
  for (const project of rt.db.listProjects()) {
    notifyLoom2Updated(rt, project.id, "backup_restore");
  }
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
  ipcMain.handle("veloom:settings:exportBackup", backupAction(async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const picked = await dialog.showSaveDialog({
      title: "导出脱敏配置与脉络备份 (.zip)",
      defaultPath: `veloom-backup-${stamp}.zip`,
      filters: [{ name: "Veloom 脱敏备份包", extensions: ["zip"] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    const { buffer, fileCount, omittedCount } = await rt.configStore.withBackupLock(() =>
      exportSanitizedBackupBuffer({ dataDir: rt.dataDir }));
    await writeFile(picked.filePath, buffer);
    appendRuntimeDiagnostic("info", "backup", `Exported sanitized backup (${fileCount} files)`);
    return { ok: true, savedPath: picked.filePath, fileCount, omittedCount };
  }));

  ipcMain.handle("veloom:settings:restoreBackup", backupAction(async () => {
    const picked = await dialog.showOpenDialog({
      title: "选择 Veloom 脱敏备份包 (.zip)",
      properties: ["openFile"],
      filters: [{ name: "Veloom 备份包", extensions: ["zip"] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true };
    const buf = await readFile(picked.filePaths[0]);
    const res = await restoreSanitizedBackupBuffer({ zipBuffer: buf, dataDir: rt.dataDir }, async (apply) => {
      for (const [sid, controller] of rt.activeTurns) {
        controller.abort(new Error("正在恢复备份，已停止进行中的对话"));
        clearTurnPermissions(rt, sid);
      }
      await rt.scheduler?.stop();
      try {
        rt.quickInboxDistiller.interruptActiveCycle();
        return await withSpaceSerialLock(GLOBAL_LOOM_ID, () =>
          rt.configStore.withBackupLock(async () => {
            await closeAllLiveSessions(rt);
            return apply();
          })
        );
      } catch (error) {
        rt.scheduler?.start();
        throw error;
      }
    });
    if (res.ok) {
      await syncRuntimeAfterBackupRestore(rt);
      appendRuntimeDiagnostic("info", "backup", `Restored backup (${res.restoredFiles} files)`);
    }
    return res;
  }));

  ipcMain.handle("veloom:settings:exportDiagnostics", backupAction(async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const picked = await dialog.showSaveDialog({
      title: "导出脱敏诊断报告",
      defaultPath: `veloom-diagnostics-${stamp}.md`,
      filters: [{ name: "Markdown 报告", extensions: ["md"] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };

    const [acpProviders, apiProfiles, mcpServers, mailAccounts] = await Promise.all([
      detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true, includeAuthStatus: false }).catch(() => []),
      rt.configStore.listApiProfiles().catch(() => []),
      rt.configStore.listMcpServers().catch(() => []),
      rt.configStore.listMailAccounts().catch(() => []),
    ]);

    const report = buildSanitizedDiagnosticsMarkdown({
      appVersion: app.getVersion(),
      platform: `${process.platform}-${process.arch}`,
      nodeVersion: process.version,
      keychainEncrypted: rt.configStore.isKeychainEncryptionActive(),
      providersSummary: [
        ...acpProviders.map((p) => ({ id: p.id, ready: p.ready, detail: p.authDetail || p.authStatus || undefined })),
        ...apiProfiles.map((p) => ({ id: `api:${p.id}`, ready: p.enabled && Boolean(p.defaultModel), detail: p.protocol })),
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
    });
    await writeFile(picked.filePath, report, "utf8");
    return { ok: true, savedPath: picked.filePath };
  }));
}
