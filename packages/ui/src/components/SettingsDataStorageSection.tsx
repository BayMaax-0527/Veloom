import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import { useCallback, useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { useT } from "../app/UseLocale.js";
import {
  Archive,
  ChevronRight,
  ExternalLink,
  FileWarning,
  FolderOpen,
  HardDrive,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react";
import type {
  AppPreferences,
  AppPreferencesPatch,
  ProjectRecord,
  StorageBreakdownResult,
} from "../../../shared/src/Types.js";
import { GLOBAL_LOOM_ID } from "../../../shared/src/LoomTypes.js";
import { QuickInboxHistoryCard } from "./QuickInboxHistoryCard.js";
import { SettingsNetworkEnvSection } from "./SettingsNetworkEnvSection.js";
import type { SettingsDataTab } from "./SettingsSectionMeta.js";

interface SettingsDataStorageSectionProps {
  initialTab?: SettingsDataTab;
  navSeq?: number;
  requestedDate?: string;
  refreshSignal?: number;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  project: ProjectRecord | null;
  onPickProject?: () => Promise<void>;
  onNotice?: (message: string | null) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function SettingsDataStorageSection({
  initialTab = "storage",
  navSeq,
  preferences,
  onUpdatePreferences,
  project,
  requestedDate,
  refreshSignal,
  onPickProject,
  onNotice,
}: SettingsDataStorageSectionProps) {
  const { locale, t } = useT();
  const [dataTab, setDataTab] = useState<SettingsDataTab>(requestedDate ? "storage" : initialTab);
  const [storage, setStorage] = useState<(StorageBreakdownResult & { lastBackupPartial?: boolean }) | null>(
    null
  );
  const [loadingStorage, setLoadingStorage] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [backingUp, setBackingUp] = useState(false);

  useEffect(() => {
    setDataTab(requestedDate ? "storage" : initialTab);
  }, [initialTab, requestedDate, navSeq]);

  const autoBackup = preferences.autoBackup ?? {
    enabled: false,
    intervalDays: 7 as const,
    maxCopies: 5,
    lastBackupAt: null,
    conversationScope: "loom_only" as const,
  };
  const conversationScope = autoBackup.conversationScope ?? "loom_only";

  const refreshStorage = useCallback(async () => {
    setLoadingStorage(true);
    try {
      const res = await window.veloom.settings.getStorageBreakdown();
      setStorage(res);
    } catch {
      // ignore
    } finally {
      setLoadingStorage(false);
    }
  }, []);

  useEffect(() => {
    void refreshStorage();
  }, [refreshStorage]);

  async function handleCleanup() {
    setCleaning(true);
    try {
      const res = await window.veloom.settings.cleanupStorage();
      if (res.ok) {
        onNotice?.(t("sc.data.cleanupDone", { bytes: formatBytes(res.freedBytes), runs: res.prunedRuns }));
        await refreshStorage();
      } else {
        onNotice?.(res.error || t("sc.data.cleanupFailed"));
      }
    } finally {
      setCleaning(false);
    }
  }

  async function handleRunAutoBackupNow() {
    setBackingUp(true);
    try {
      const res = await window.veloom.settings.runAutoBackupNow();
      if (res.ok) {
        onNotice?.(
          res.notice ??
            t("sc.data.backupCreated", { files: res.fileCount ?? 0, copies: res.totalCopies ?? 1 })
        );
        await refreshStorage();
      } else {
        onNotice?.(res.error || t("sc.data.backupFailed"));
      }
    } finally {
      setBackingUp(false);
    }
  }

  const totalBytes = Math.max(1, storage?.totalBytes ?? 0);
  const segments = storage
    ? [
        { key: "db", label: t("sc.data.segDb"), bytes: storage.databaseBytes, color: "var(--vl-cat-1)" },
        { key: "loom", label: t("sc.data.segLoom"), bytes: storage.loomBytes, color: "var(--vl-cat-2)" },
        {
          key: "cache",
          label: t("sc.data.segCache"),
          bytes: storage.cacheAndDraftsBytes,
          color: "var(--vl-cat-3)",
        },
        {
          key: "backups",
          label: t("sc.data.segBackups"),
          bytes: storage.backupsBytes,
          color: "var(--vl-cat-4)",
        },
      ]
    : [];

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{t("settings.section.data")}</h2>
      </header>

      <div className="vl-settings-subtab-bar">
        <div className="vl-loom-cfg-tabs" role="tablist" aria-label={t("sc.data.tabsAria")}>
          <button
            type="button"
            role="tab"
            aria-selected={dataTab === "storage"}
            className={`vl-loom-cfg-tab${dataTab === "storage" ? " active" : ""}`}
            onClick={() => setDataTab("storage")}
          >
            {t("settings.data.tabStorage")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={dataTab === "network"}
            className={`vl-loom-cfg-tab${dataTab === "network" ? " active" : ""}`}
            onClick={() => setDataTab("network")}
          >
            {t("settings.data.tabNetwork")}
          </button>
        </div>

        {dataTab === "storage" && (
          <div className="vl-settings-section-actions">
            <button
              type="button"
              className="vl-modal-text-btn"
              disabled={loadingStorage}
              onClick={() => void refreshStorage()}
            >
              <RefreshCw size={12} className={loadingStorage ? "spin" : ""} />
              <span>{t("sc.common.refresh")}</span>
            </button>
            <button
              type="button"
              className="vl-modal-pill-btn"
              disabled={cleaning}
              onClick={() => void handleCleanup()}
            >
              {cleaning ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
              <span>{t("sc.data.clearCacheBtn")}</span>
            </button>
          </div>
        )}
      </div>

      {dataTab === "network" ? (
        <SettingsNetworkEnvSection
          embedded
          preferences={preferences}
          onUpdatePreferences={onUpdatePreferences}
          onNotice={onNotice}
        />
      ) : (
        <>
          <section className="vl-settings-section">
            <header>
              <h3>{t("sc.data.storageHeading")}</h3>
              {storage && (
                <span className="vl-settings-header-meta">
                  {t("sc.data.storageMeta", {
                    bytes: formatBytes(storage.totalBytes),
                    sessions: storage.sessionCount,
                  })}
                </span>
              )}
            </header>
            <div className="vl-settings-list">
              {storage && (
                <div className="vl-storage-box">
                  <div className="vl-storage-bar" aria-hidden="true">
                    {segments.map((seg) =>
                      seg.bytes > 0 ? (
                        <span
                          key={seg.key}
                          style={{
                            width: `${Math.max(2, (seg.bytes / totalBytes) * 100)}%`,
                            backgroundColor: seg.color,
                          }}
                        />
                      ) : null
                    )}
                  </div>
                  <div className="vl-storage-legend">
                    {segments.map((seg) => (
                      <div className="vl-storage-legend-item" key={seg.key}>
                        <span className="vl-storage-dot" style={{ backgroundColor: seg.color }} />
                        <span>{seg.label}</span>
                        <strong>{formatBytes(seg.bytes)}</strong>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">{t("sc.data.currentProject")}</div>
                  <p>
                    {project ? (
                      <>
                        {project.name} · <span className="vl-settings-mono">{project.path}</span>
                      </>
                    ) : (
                      t("sc.data.noProject")
                    )}
                  </p>
                </div>
                {onPickProject && (
                  <button type="button" className="vl-modal-pill-btn" onClick={() => void onPickProject()}>
                    <FolderOpen size={13} />
                    <span>{project ? t("sc.data.switchProject") : t("sc.data.chooseProject")}</span>
                  </button>
                )}
              </div>

              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">{t("sc.data.dataDirLabel")}</div>
                  <p className="vl-settings-mono">{storage?.dataDir || t("sc.data.dataDirFallback")}</p>
                </div>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  onClick={() => void window.veloom.settings.openDataDir()}
                >
                  <ExternalLink size={13} />
                  <span>{t("sc.data.openInFinder")}</span>
                </button>
              </div>
            </div>
          </section>

          <section className="vl-settings-section">
            <header>
              <h3>{t("sc.data.backupHeading")}</h3>
              <p className="vl-settings-section-note">{t("sc.data.backupNote")}</p>
            </header>
            <div className="vl-settings-list">
              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">{t("sc.data.scopeLabel")}</div>
                  <p>
                    {conversationScope === "all"
                      ? t("sc.data.scopeAllDesc", { total: storage?.sessionCount ?? 0 })
                      : conversationScope === "none"
                        ? t("sc.data.scopeNoneDesc")
                        : t("sc.data.scopeLoomDesc", {
                            loom: storage?.loomSessionCount ?? 0,
                            total: storage?.sessionCount ?? 0,
                          })}
                  </p>
                </div>
                <div className="vl-segmented" role="tablist" aria-label={t("sc.data.scopeAria")}>
                  {[
                    { label: t("sc.data.scopeLoomOnly"), value: "loom_only" as const },
                    { label: t("sc.data.scopeAll"), value: "all" as const },
                    { label: t("sc.data.scopeNone"), value: "none" as const },
                  ].map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      role="tab"
                      aria-selected={conversationScope === opt.value}
                      className="vl-segmented-tab"
                      onClick={() =>
                        void onUpdatePreferences({ autoBackup: { conversationScope: opt.value } })
                      }
                    >
                      <span>{opt.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">{t("sc.data.autoBackupLabel")}</div>
                  <p>
                    {autoBackup.lastBackupAt
                      ? t("settings.data.lastBackup", {
                          time: formatLocaleDateTime(
                            new Date(autoBackup.lastBackupAt),
                            {
                              dateStyle: "short",
                              timeStyle: "short",
                            },
                            locale
                          ),
                          count: storage?.autoBackupCount ?? 0,
                        })
                      : t("sc.data.autoBackupDefaultDesc")}
                    {storage?.lastBackupPartial && <strong>{t("sc.data.lastBackupPartial")}</strong>}
                  </p>
                </div>
                <div className="vl-settings-inline-actions">
                  <button
                    type="button"
                    className="vl-modal-pill-btn"
                    disabled={backingUp}
                    onClick={() => void handleRunAutoBackupNow()}
                  >
                    {backingUp ? <Loader2 size={13} className="spin" /> : <HardDrive size={13} />}
                    <span>{t("sc.data.snapshotNow")}</span>
                  </button>
                  <Switch.Root
                    className="switch-root"
                    aria-label={t("sc.data.autoBackupLabel")}
                    checked={autoBackup.enabled}
                    onCheckedChange={(checked) =>
                      void onUpdatePreferences({ autoBackup: { enabled: checked } })
                    }
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>
              </div>

              {autoBackup.enabled && (
                <>
                  <div className="vl-settings-row">
                    <div className="vl-setting-label">{t("sc.data.freqLabel")}</div>
                    <div className="vl-segmented" role="tablist" aria-label={t("sc.data.freqLabel")}>
                      {[
                        { label: t("sc.data.freqDaily"), value: 1 as const },
                        { label: t("sc.data.freqWeekly"), value: 7 as const },
                      ].map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          role="tab"
                          aria-selected={autoBackup.intervalDays === opt.value}
                          className="vl-segmented-tab"
                          onClick={() =>
                            void onUpdatePreferences({ autoBackup: { intervalDays: opt.value } })
                          }
                        >
                          <span>{opt.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="vl-settings-row">
                    <div className="vl-setting-label">{t("sc.data.maxCopiesLabel")}</div>
                    <div className="vl-segmented" role="tablist" aria-label={t("sc.data.maxCopiesAria")}>
                      {[3, 5, 10].map((n) => (
                        <button
                          key={n}
                          type="button"
                          role="tab"
                          aria-selected={autoBackup.maxCopies === n}
                          className="vl-segmented-tab"
                          onClick={() => void onUpdatePreferences({ autoBackup: { maxCopies: n } })}
                        >
                          <span>{t("sc.data.keepCopies", { count: n })}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}

              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">{t("sc.data.manualBackupLabel")}</div>
                  <p>{t("sc.data.manualBackupDesc")}</p>
                </div>
                <div className="vl-settings-inline-actions">
                  <button
                    type="button"
                    className="vl-modal-pill-btn"
                    onClick={() => {
                      void window.veloom.settings
                        .exportBackup()
                        .then((res) => {
                          if (res.canceled) return;
                          const omitted =
                            "omittedCount" in res &&
                            typeof res.omittedCount === "number" &&
                            res.omittedCount > 0
                              ? t("sc.data.exportOmitted", { count: res.omittedCount })
                              : "";
                          onNotice?.(
                            res.ok
                              ? (res.notice ??
                                  t("sc.data.exportDone", { files: res.fileCount ?? 0, omitted }))
                              : res.error || t("sc.data.exportFailed")
                          );
                        })
                        .catch(() => onNotice?.(t("sc.data.exportRetry")));
                    }}
                  >
                    <Archive size={13} />
                    <span>{t("sc.data.exportBtn")}</span>
                  </button>
                  <button
                    type="button"
                    className="vl-modal-pill-btn"
                    onClick={() => {
                      void window.veloom.settings
                        .restoreBackup()
                        .then((res) => {
                          if (res.canceled) return;
                          if (res.ok) void refreshStorage();
                          onNotice?.(
                            res.ok
                              ? t("sc.data.restoreDone", {
                                  files: res.restoredFiles ?? 0,
                                  notice: res.notice ?? t("sc.data.restoreDefaultNotice"),
                                })
                              : res.error || t("sc.data.restoreFailed")
                          );
                        })
                        .catch(() => onNotice?.(t("sc.data.restoreRetry")));
                    }}
                  >
                    <RotateCcw size={13} />
                    <span>{t("sc.data.restoreBtn")}</span>
                  </button>
                </div>
              </div>
            </div>
          </section>

          <section className="vl-settings-section">
            <header>
              <h3>{t("sc.data.recordsHeading")}</h3>
            </header>
            <div className="vl-settings-list">
              <details className="vl-settings-disclosure" open={Boolean(requestedDate)}>
                <summary>
                  <div className="vl-disclosure-summary-copy">
                    <span className="vl-setting-label">{t("sc.data.localRecordsTitle")}</span>
                    <span className="vl-disclosure-summary-sub">{t("sc.data.localRecordsDesc")}</span>
                  </div>
                  <ChevronRight size={14} />
                </summary>
                <div className="vl-disclosure-body vl-loom-embedded">
                  <QuickInboxHistoryCard
                    embedded
                    projectId={project?.id ?? GLOBAL_LOOM_ID}
                    requestedDate={requestedDate}
                    refreshSignal={refreshSignal}
                  />
                </div>
              </details>

              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">{t("sc.data.diagTitle")}</div>
                  <p>{t("sc.data.diagDesc")}</p>
                </div>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  onClick={() => {
                    void window.veloom.settings
                      .exportDiagnostics()
                      .then((res) => {
                        if (res.canceled) return;
                        onNotice?.(res.ok ? t("sc.data.diagDone") : res.error || t("sc.data.exportFailed"));
                      })
                      .catch(() => onNotice?.(t("sc.data.diagRetry")));
                  }}
                >
                  <FileWarning size={13} />
                  <span>{t("sc.data.diagBtn")}</span>
                </button>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
