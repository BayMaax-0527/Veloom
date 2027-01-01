import type {
  AppPreferences,
  AppPreferencesPatch,
  BackupArchiveListItem,
  BackupInspectResult,
  BackupRestoreResult,
  BackupScope,
  ProjectRecord,
  StorageBreakdownResult,
} from "@veloom/shared";
import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import {
  Archive,
  ExternalLink,
  FolderCog,
  FolderOpen,
  FolderSync,
  Loader2,
  Lock,
  RotateCcw,
  ShieldAlert,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import styles from "./SettingsBackupPanel.module.css";

interface SettingsBackupPanelProps {
  preferences: AppPreferences;
  storage: (StorageBreakdownResult & { lastBackupPartial?: boolean }) | null;
  project: ProjectRecord | null;
  onApplyPreferences: (patch: AppPreferencesPatch) => Promise<void>;
  onRefreshStorage: () => Promise<void>;
  onRebindProject?: (
    projectId: string,
    options?: { folderPath?: string; migrateLegacyFiles?: boolean }
  ) => Promise<ProjectRecord | null | void>;
  onNotice?: (message: string | null) => void;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function SettingsBackupPanel({
  preferences,
  storage,
  project,
  onApplyPreferences,
  onRefreshStorage,
  onRebindProject,
  onNotice,
}: SettingsBackupPanelProps) {
  const { locale, t } = useT();
  const [exportScope, setExportScope] = useState<BackupScope>("global");
  const [exportEncrypted, setExportEncrypted] = useState(false);
  const [exportPass, setExportPass] = useState("");
  const [exportPassConfirm, setExportPassConfirm] = useState("");
  const [exportValidationErr, setExportValidationErr] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const [pendingRestore, setPendingRestore] = useState<BackupInspectResult | null>(null);
  const [restorePass, setRestorePass] = useState("");
  const [restoreTargetDir, setRestoreTargetDir] = useState("");
  const [inspectingRestore, setInspectingRestore] = useState(false);
  const inspectingRestoreRef = useRef(false);
  const [restoring, setRestoring] = useState(false);
  const [lastRestoreResult, setLastRestoreResult] = useState<BackupRestoreResult | null>(null);

  const [backupItems, setBackupItems] = useState<BackupArchiveListItem[]>([]);
  const [projectBackupItems, setProjectBackupItems] = useState<BackupArchiveListItem[]>([]);

  const effectiveScope: BackupScope = exportScope === "project" && project ? "project" : "global";
  const conversationScope = preferences.autoBackup?.conversationScope ?? "all";
  const counts =
    effectiveScope === "project" && project
      ? storage?.backupSessionsByProject &&
        (storage.backupSessionsByProject[project.id] ?? { all: 0, loom: 0 })
      : storage && { all: storage.sessionCount, loom: storage.loomSessionCount };
  const included =
    conversationScope === "none" ? 0 : conversationScope === "loom_only" ? counts?.loom : counts?.all;
  const configuredDir = preferences.autoBackup?.backupDir ?? null;
  const resolvedBackupDir = storage?.autoBackupDir || configuredDir || "";
  const isBackupInAppData = storage?.autoBackupInAppData ?? !configuredDir;

  const refreshBackupList = useCallback(async () => {
    const listBackups = tryGetVeloomClient()?.settings?.listBackups;
    if (typeof listBackups !== "function") return;
    try {
      const res = await listBackups({ projectId: project?.id ?? null });
      setBackupItems(res.items ?? []);
      setProjectBackupItems(res.projectItems ?? []);
    } catch {
      // ignore
    }
  }, [project?.id]);

  const storageRefreshSig = `${storage?.autoBackupCount ?? 0}:${storage?.autoBackupDir ?? ""}`;
  useEffect(() => {
    if (!storageRefreshSig) return;
    void refreshBackupList();
  }, [refreshBackupList, storageRefreshSig]);

  async function handlePickBackupDir(useCurrentProject = false) {
    const pickBackupDir = tryGetVeloomClient()?.settings?.pickBackupDir;
    if (typeof pickBackupDir !== "function") return;
    try {
      const res = await pickBackupDir(useCurrentProject && project ? { projectId: project.id } : undefined);
      if (res.canceled) return;
      if (!res.ok || !res.dir) {
        onNotice?.(res.error || t("error.saveFailed"));
        return;
      }
      await onApplyPreferences({ autoBackup: { backupDir: res.dir } });
      await onRefreshStorage();
      await refreshBackupList();
      if (res.insideProject && res.projectName) {
        onNotice?.(t("sc.data.backupDirInsideProjectNotice", { name: res.projectName }));
      }
    } catch (err) {
      onNotice?.(formatIpcError(err, t("error.saveFailed")));
    }
  }

  async function handleResetBackupDir() {
    try {
      await onApplyPreferences({ autoBackup: { backupDir: null } });
      await onRefreshStorage();
      await refreshBackupList();
    } catch (err) {
      onNotice?.(formatIpcError(err, t("error.saveFailed")));
    }
  }

  async function handleExport() {
    if (exporting) return;
    setExportValidationErr(null);
    if (exportEncrypted) {
      if (exportPass.length < 8) {
        setExportValidationErr(t("sc.data.exportPassphraseTooShort"));
        return;
      }
      if (exportPass !== exportPassConfirm) {
        setExportValidationErr(t("sc.data.exportPassphraseMismatch"));
        return;
      }
    }
    setExporting(true);
    try {
      const isDefaultExport = effectiveScope === "global" && !exportEncrypted;
      const settingsApi = getVeloomClient().settings;
      const res = isDefaultExport
        ? await settingsApi.exportBackup()
        : await settingsApi.exportBackup({
            scope: effectiveScope,
            ...(effectiveScope === "project" && project ? { projectId: project.id } : {}),
            encrypted: exportEncrypted,
            ...(exportEncrypted ? { passphrase: exportPass } : {}),
          });
      if (res.canceled) return;
      if (res.ok) {
        setExportPass("");
        setExportPassConfirm("");
        const omitted =
          typeof res.omittedCount === "number" && res.omittedCount > 0
            ? t("sc.data.exportOmitted", { count: res.omittedCount })
            : "";
        onNotice?.(res.notice ?? t("sc.data.exportDone", { files: res.fileCount ?? 0, omitted }));
        await refreshBackupList();
      } else {
        onNotice?.(res.error || t("sc.data.exportFailed"));
      }
    } catch (err) {
      onNotice?.(formatIpcError(err, t("sc.data.exportRetry")));
    } finally {
      setExporting(false);
    }
  }

  async function executeRestore(filePath?: string, passphrase?: string, targetProjectPath?: string) {
    if (restoring) return;
    setRestoring(true);
    try {
      const hasOpts = Boolean(filePath || passphrase || targetProjectPath);
      const settingsApi = getVeloomClient().settings;
      const res = hasOpts
        ? await settingsApi.restoreBackup({
            ...(filePath ? { filePath } : {}),
            ...(passphrase ? { passphrase } : {}),
            ...(targetProjectPath ? { targetProjectPath } : {}),
          })
        : await settingsApi.restoreBackup();
      if (res.canceled) return;
      if (res.needsPassphrase && filePath) {
        setPendingRestore((prev) => ({
          ...(prev && prev.filePath === filePath ? prev : {}),
          ok: true,
          filePath,
          encrypted: true,
          scope: res.scope ?? prev?.scope ?? "global",
        }));
        if (res.error || passphrase) {
          onNotice?.(res.error || t("sc.data.restoreFailed"));
        }
        return;
      }
      if (res.ok) {
        setPendingRestore(null);
        setRestorePass("");
        setRestoreTargetDir("");
        setLastRestoreResult(res);
        await onRefreshStorage();
        await refreshBackupList();
        onNotice?.(
          t("sc.data.restoreDone", {
            files: res.restoredFiles ?? 0,
            notice: res.notice ?? t("sc.data.restoreDefaultNotice"),
          })
        );
      } else {
        onNotice?.(res.error || t("sc.data.restoreFailed"));
      }
    } catch (err) {
      onNotice?.(formatIpcError(err, t("sc.data.restoreRetry")));
    } finally {
      setRestoring(false);
    }
  }

  async function handleStartRestore(presetFilePath?: string) {
    if (restoring || inspectingRestoreRef.current) return;
    const inspectBackup = tryGetVeloomClient()?.settings?.inspectBackup;
    if (typeof inspectBackup !== "function") {
      const ok = await confirmAction({
        title: t("sc.data.restoreConfirmTitle"),
        description: t("sc.data.restoreConfirmDesc"),
        confirmLabel: t("sc.data.restoreConfirmBtn"),
        cancelLabel: t("ah.cancel"),
        tone: "danger",
      });
      if (!ok) return;
      await executeRestore(presetFilePath);
      return;
    }
    inspectingRestoreRef.current = true;
    setInspectingRestore(true);
    try {
      const inspected = await inspectBackup(presetFilePath);
      if (inspected.canceled) return;
      if (!inspected.ok || !inspected.filePath) {
        onNotice?.(inspected.error || t("sc.data.restoreRetry"));
        return;
      }
      if (inspected.encrypted || inspected.scope === "project") {
        setPendingRestore(inspected);
        setRestorePass("");
        setRestoreTargetDir("");
        return;
      }
      const ok = await confirmAction({
        title: t("sc.data.restoreConfirmTitle"),
        description: t("sc.data.restoreConfirmDesc"),
        confirmLabel: t("sc.data.restoreConfirmBtn"),
        cancelLabel: t("ah.cancel"),
        tone: "danger",
      });
      if (!ok) return;
      await executeRestore(inspected.filePath);
    } catch (err) {
      onNotice?.(formatIpcError(err, t("sc.data.restoreRetry")));
    } finally {
      inspectingRestoreRef.current = false;
      setInspectingRestore(false);
    }
  }

  async function handlePickRestoreTargetDir() {
    try {
      const picked = await getVeloomClient().settings.pickDirectory(t("sc.data.restoreTargetFolderLabel"));
      if (picked) setRestoreTargetDir(picked);
    } catch {
      // ignore
    }
  }

  const missingRestoredProjects = (lastRestoreResult?.restoredProjects ?? []).filter((p) => p.pathMissing);
  const missingCredentials = lastRestoreResult?.missingCredentialHints ?? [];

  return (
    <>
      <div className={`vl-settings-row vl-settings-row-col ${styles.stackedRow}`}>
        <div className={styles.rowHeaderText}>
          <div className="vl-setting-label">{t("sc.data.backupDirLabel")}</div>
          <p className="vl-settings-mono">{resolvedBackupDir || t("sc.data.dataDirFallback")}</p>
          {isBackupInAppData ? (
            <span className={styles.statusWarn}>{t("sc.data.backupDirInAppWarn")}</span>
          ) : (
            <span className={styles.statusSafe}>{t("sc.data.backupDirExternalSafe")}</span>
          )}
        </div>
        <div className={styles.actionStrip}>
          <button type="button" className="vl-modal-pill-btn" onClick={() => void handlePickBackupDir(false)}>
            <FolderOpen size={13} />
            <span>{t("sc.data.backupDirChoose")}</span>
          </button>
          {project && !project.inAppData && (
            <button
              type="button"
              className="vl-modal-pill-btn"
              onClick={() => void handlePickBackupDir(true)}
            >
              <FolderCog size={13} />
              <span>{t("sc.data.backupDirUseProject")}</span>
            </button>
          )}
          <button
            type="button"
            className="vl-modal-text-btn"
            onClick={() => void getVeloomClient().settings.openBackupDir?.()}
          >
            <ExternalLink size={12} />
            <span>{t("sc.data.backupDirOpen")}</span>
          </button>
          {configuredDir && (
            <button type="button" className="vl-modal-text-btn" onClick={() => void handleResetBackupDir()}>
              <span>{t("sc.data.backupDirReset")}</span>
            </button>
          )}
        </div>
      </div>

      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">{t("sc.data.exportScopeLabel")}</div>
          <p>
            {effectiveScope === "project"
              ? t("sc.data.exportProjectHint")
              : t("sc.data.exportScopeGlobalDesc")}{" "}
            {t(
              conversationScope === "none"
                ? "sc.data.scopeNone"
                : conversationScope === "loom_only"
                  ? "sc.data.scopeLoomOnly"
                  : "sc.data.scopeAll"
            )}
            {included != null && t("sc.data.exportSessionCount", { count: included })}
          </p>
        </div>
        <div className="vl-segmented" role="group" aria-label={t("sc.data.exportScopeLabel")}>
          <button
            type="button"
            aria-pressed={effectiveScope === "global"}
            className="vl-segmented-tab"
            onClick={() => setExportScope("global")}
          >
            <span>{t("sc.data.exportScopeGlobal")}</span>
          </button>
          <button
            type="button"
            disabled={!project}
            aria-pressed={effectiveScope === "project"}
            className="vl-segmented-tab"
            onClick={() => setExportScope("project")}
          >
            <span>{t("sc.data.exportScopeProject")}</span>
          </button>
        </div>
      </div>

      <div className={`vl-settings-row vl-settings-row-col ${styles.stackedRow}`}>
        <div className={styles.rowHeader}>
          <div className={styles.rowHeaderText}>
            <div className="vl-setting-label">{t("sc.data.exportModeLabel")}</div>
            <p>{exportEncrypted ? t("sc.data.exportEncryptedHint") : t("sc.data.exportModeStandardDesc")}</p>
          </div>
          <div className="vl-segmented" role="group" aria-label={t("sc.data.exportModeLabel")}>
            <button
              type="button"
              aria-pressed={!exportEncrypted}
              className="vl-segmented-tab"
              onClick={() => {
                setExportEncrypted(false);
                setExportPass("");
                setExportPassConfirm("");
                setExportValidationErr(null);
              }}
            >
              <span>{t("sc.data.exportModeStandard")}</span>
            </button>
            <button
              type="button"
              aria-pressed={exportEncrypted}
              className="vl-segmented-tab"
              onClick={() => {
                setExportEncrypted(true);
                setExportValidationErr(null);
              }}
            >
              <Lock size={12} />
              <span>{t("sc.data.exportModeEncrypted")}</span>
            </button>
          </div>
        </div>

        {exportEncrypted && (
          <div className={styles.rowStack}>
            <div className={styles.inputRow}>
              <input
                type="password"
                className={styles.passInput}
                autoComplete="new-password"
                placeholder={t("sc.data.exportPassphrasePlaceholder")}
                value={exportPass}
                onChange={(e) => {
                  setExportPass(e.target.value);
                  setExportValidationErr(null);
                }}
              />
              <input
                type="password"
                className={styles.passInput}
                autoComplete="new-password"
                placeholder={t("sc.data.exportPassphraseConfirmPlaceholder")}
                value={exportPassConfirm}
                onChange={(e) => {
                  setExportPassConfirm(e.target.value);
                  setExportValidationErr(null);
                }}
              />
            </div>
            {exportValidationErr && (
              <span className={styles.errorText} role="alert">
                {exportValidationErr}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="vl-settings-row" data-testid="settings-backup-actions">
        <div>
          <div className="vl-setting-label">{t("sc.data.manualBackupLabel")}</div>
          <p>{t("sc.data.manualBackupDesc")}</p>
        </div>
        <div className="vl-settings-inline-actions">
          <button
            type="button"
            className="vl-modal-pill-btn"
            disabled={exporting}
            onClick={() => void handleExport()}
          >
            {exporting ? <Loader2 size={13} className="spin" /> : <Archive size={13} />}
            <span>{t("sc.data.exportBtn")}</span>
          </button>
          <button
            type="button"
            className="vl-modal-pill-btn"
            disabled={restoring || inspectingRestore}
            onClick={() => void handleStartRestore()}
          >
            {restoring || inspectingRestore ? (
              <Loader2 size={13} className="spin" />
            ) : (
              <RotateCcw size={13} />
            )}
            <span>{t("sc.data.restoreBtn")}</span>
          </button>
        </div>
      </div>

      {pendingRestore && (
        <div className={`vl-settings-row vl-settings-row-col ${styles.stackedRow}`}>
          {pendingRestore.encrypted && (
            <div className={styles.rowStack}>
              <div className="vl-setting-label">{t("sc.data.restorePassphrasePrompt")}</div>
              <input
                type="password"
                className={styles.passInput}
                autoComplete="current-password"
                placeholder={t("sc.data.restorePassphrasePlaceholder")}
                value={restorePass}
                onChange={(e) => setRestorePass(e.target.value)}
              />
            </div>
          )}
          {pendingRestore.scope === "project" && (
            <div className={styles.rowStack}>
              <div className="vl-setting-label">{t("sc.data.restoreTargetFolderLabel")}</div>
              <p className={styles.hintText}>
                {t("sc.data.restoreTargetFolderHint", { path: pendingRestore.projectPath || "—" })}
              </p>
              <div className={styles.inputRow}>
                <span className="vl-settings-mono">
                  {restoreTargetDir || pendingRestore.projectPath || ""}
                </span>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  onClick={() => void handlePickRestoreTargetDir()}
                >
                  <FolderOpen size={12} />
                  <span>{t("sc.data.restorePickTargetFolder")}</span>
                </button>
              </div>
            </div>
          )}
          <div className="vl-settings-inline-actions">
            <button
              type="button"
              className="vl-modal-pill-btn is-primary"
              disabled={restoring || (Boolean(pendingRestore.encrypted) && !restorePass)}
              onClick={() =>
                void executeRestore(
                  pendingRestore.filePath,
                  pendingRestore.encrypted ? restorePass : undefined,
                  pendingRestore.scope === "project" && restoreTargetDir ? restoreTargetDir : undefined
                )
              }
            >
              {restoring ? <Loader2 size={13} className="spin" /> : <RotateCcw size={13} />}
              <span>{t("sc.data.restoreConfirmBtn")}</span>
            </button>
            <button
              type="button"
              className="vl-modal-text-btn"
              onClick={() => {
                setPendingRestore(null);
                setRestorePass("");
                setRestoreTargetDir("");
              }}
            >
              <span>{t("ah.cancel")}</span>
            </button>
          </div>
        </div>
      )}

      {(missingRestoredProjects.length > 0 || missingCredentials.length > 0) && (
        <div className={styles.bannerRow}>
          <div className={styles.warnBanner}>
            <div className={styles.rowStack}>
              {missingRestoredProjects.length > 0 && (
                <>
                  <div className={styles.snapshotNameRow}>
                    <ShieldAlert size={14} />
                    <strong>{t("sc.data.restoreMissingProjectsTitle")}</strong>
                  </div>
                  <ul className={styles.resultList}>
                    {missingRestoredProjects.map((proj) => (
                      <li key={proj.id} className={styles.resultItem}>
                        <span>
                          {proj.name} · <span className="vl-settings-mono">{proj.path}</span>
                        </span>
                        {onRebindProject && (
                          <button
                            type="button"
                            className="vl-modal-pill-btn"
                            onClick={() => {
                              void onRebindProject(proj.id).then((updated) => {
                                if (!updated) return;
                                setLastRestoreResult((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        restoredProjects: prev.restoredProjects?.map((item) =>
                                          item.id === proj.id
                                            ? { ...item, path: updated.path, pathMissing: false }
                                            : item
                                        ),
                                      }
                                    : prev
                                );
                              });
                            }}
                          >
                            <FolderSync size={12} />
                            <span>{t("sc.data.projectRebindBtn")}</span>
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {missingCredentials.length > 0 && (
                <>
                  <strong>{t("sc.data.restoreCredentialsTitle")}</strong>
                  <ul className={styles.resultList}>
                    {missingCredentials.map((hint) => (
                      <li key={hint}>{hint}</li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {(backupItems.length > 0 || projectBackupItems.length > 0) && (
        <div className={`vl-settings-row vl-settings-row-col ${styles.stackedRow}`}>
          {backupItems.length > 0 && (
            <div className={styles.rowStack}>
              <div className="vl-setting-label">{t("sc.data.recentBackupsTitle")}</div>
              <div className={styles.snapshotList}>
                {backupItems.slice(0, 6).map((item) => (
                  <div key={item.path} className={styles.snapshotItem}>
                    <div className={styles.snapshotMeta}>
                      <div className={styles.snapshotNameRow}>
                        <span className={styles.snapshotName} title={item.path}>
                          {item.name}
                        </span>
                        {item.encrypted && (
                          <span className={`${styles.badge} ${styles.badgeAccent}`}>
                            {t("sc.data.badgeEncrypted")}
                          </span>
                        )}
                        {item.scope === "project" && (
                          <span className={styles.badge}>{t("sc.data.badgeProject")}</span>
                        )}
                        {item.partial && (
                          <span className={`${styles.badge} ${styles.badgeWarn}`}>
                            {t("sc.data.badgePartial")}
                          </span>
                        )}
                      </div>
                      <span className={styles.snapshotSub}>
                        {formatLocaleDateTime(
                          new Date(item.mtimeMs),
                          { dateStyle: "short", timeStyle: "short" },
                          locale
                        )}{" "}
                        · {formatSize(item.sizeBytes)}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="vl-modal-pill-btn"
                      disabled={restoring || inspectingRestore}
                      onClick={() => void handleStartRestore(item.path)}
                    >
                      <RotateCcw size={12} />
                      <span>{t("sc.data.restoreThisSnapshot")}</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {projectBackupItems.length > 0 && (
            <div className={styles.rowStack}>
              <div className="vl-setting-label">{t("sc.data.recentProjectBackupsTitle")}</div>
              <div className={styles.snapshotList}>
                {projectBackupItems.slice(0, 5).map((item) => (
                  <div key={item.path} className={styles.snapshotItem}>
                    <div className={styles.snapshotMeta}>
                      <div className={styles.snapshotNameRow}>
                        <span className={styles.snapshotName} title={item.path}>
                          {item.name}
                        </span>
                        {item.encrypted && (
                          <span className={`${styles.badge} ${styles.badgeAccent}`}>
                            {t("sc.data.badgeEncrypted")}
                          </span>
                        )}
                        <span className={styles.badge}>{t("sc.data.badgeProject")}</span>
                      </div>
                      <span className={styles.snapshotSub}>
                        {formatLocaleDateTime(
                          new Date(item.mtimeMs),
                          { dateStyle: "short", timeStyle: "short" },
                          locale
                        )}{" "}
                        · {formatSize(item.sizeBytes)}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="vl-modal-pill-btn"
                      disabled={restoring || inspectingRestore}
                      onClick={() => void handleStartRestore(item.path)}
                    >
                      <RotateCcw size={12} />
                      <span>{t("sc.data.restoreThisSnapshot")}</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
