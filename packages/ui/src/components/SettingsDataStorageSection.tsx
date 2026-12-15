import { useCallback, useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import {
  Archive,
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

interface SettingsDataStorageSectionProps {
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
  preferences,
  onUpdatePreferences,
  project,
  onPickProject,
  onNotice,
}: SettingsDataStorageSectionProps) {
  const [storage, setStorage] = useState<(StorageBreakdownResult & { lastBackupPartial?: boolean }) | null>(
    null
  );
  const [loadingStorage, setLoadingStorage] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [backingUp, setBackingUp] = useState(false);

  const autoBackup = preferences.autoBackup ?? {
    enabled: false,
    intervalDays: 7 as const,
    maxCopies: 5,
    lastBackupAt: null,
  };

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
        onNotice?.(
          `清理完成：释放 ${formatBytes(res.freedBytes)} 临时缓存，归档裁剪 ${res.prunedRuns} 条过期任务日志`
        );
        await refreshStorage();
      } else {
        onNotice?.(res.error || "清理缓存失败");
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
            `已生成本地脱敏备份（${res.fileCount ?? 0} 个文件，当前共保留 ${res.totalCopies ?? 1} 份）`
        );
        await refreshStorage();
      } else {
        onNotice?.(res.error || "本地备份失败");
      }
    } finally {
      setBackingUp(false);
    }
  }

  const totalBytes = Math.max(1, storage?.totalBytes ?? 0);
  const segments = storage
    ? [
        { label: "对话与账本数据库", bytes: storage.databaseBytes, color: "var(--vl-cat-1)" },
        { label: "个人脉络与快速收集", bytes: storage.loomBytes, color: "var(--vl-cat-2)" },
        { label: "草稿与运行缓存", bytes: storage.cacheAndDraftsBytes, color: "var(--vl-cat-3)" },
        { label: "本地自动备份", bytes: storage.backupsBytes, color: "var(--vl-cat-4)" },
      ]
    : [];

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>数据与存储</h2>
        <p>查看本地数据空间占用、清理过期运行缓存、配置定时脱敏备份或导出诊断报告。</p>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>本地工作空间与数据目录</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">当前本地项目</div>
              <p>
                {project ? (
                  <>
                    {project.name} · <span style={{ fontFamily: "var(--mono)" }}>{project.path}</span>
                  </>
                ) : (
                  "尚未选择项目文件夹。"
                )}
              </p>
            </div>
            {onPickProject && (
              <button type="button" className="vl-modal-pill-btn" onClick={() => void onPickProject()}>
                <FolderOpen size={13} />
                <span>{project ? "切换项目" : "选择项目"}</span>
              </button>
            )}
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">应用数据目录</div>
              <p style={{ fontFamily: "var(--mono)" }}>{storage?.dataDir || "本机用户数据目录"}</p>
            </div>
            <button
              type="button"
              className="vl-modal-pill-btn"
              onClick={() => void window.veloom.settings.openDataDir()}
            >
              <ExternalLink size={13} />
              <span>在访达中打开</span>
            </button>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div>
            <h3>本地存储占用与清理</h3>
            <p>
              {storage
                ? `共占用 ${formatBytes(storage.totalBytes)} · ${storage.sessionCount} 个对话 · ${storage.scheduledRunCount} 条定时执行记录`
                : "正在统计本地存储占用…"}
            </p>
          </div>
          <div className="vl-settings-section-actions">
            <button
              type="button"
              className="vl-modal-pill-btn"
              disabled={loadingStorage}
              onClick={() => void refreshStorage()}
            >
              <RefreshCw size={12} className={loadingStorage ? "spin" : ""} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              className="vl-modal-pill-btn"
              disabled={cleaning}
              onClick={() => void handleCleanup()}
            >
              {cleaning ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
              <span>清理缓存与旧日志</span>
            </button>
          </div>
        </header>
        {storage && (
          <div className="vl-settings-list">
            <div className="vl-storage-box">
              <div className="vl-storage-bar" aria-hidden="true">
                {segments.map((seg) =>
                  seg.bytes > 0 ? (
                    <span
                      key={seg.label}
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
                  <div className="vl-storage-legend-item" key={seg.label}>
                    <span className="vl-storage-dot" style={{ backgroundColor: seg.color }} />
                    <span>{seg.label}</span>
                    <strong>{formatBytes(seg.bytes)}</strong>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>定时自动备份与脱敏导出</h3>
          <p>
            备份会移除配置中的 API 密钥、邮箱密码、OAuth
            令牌与私有日历地址。收集箱原件、脉络正文与手改内容仍可能含敏感信息，请谨慎保管。
          </p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">启用本地定时脱敏备份</div>
              <p>
                {autoBackup.lastBackupAt
                  ? `上次备份：${new Date(autoBackup.lastBackupAt).toLocaleString("zh-CN")}（已保留 ${storage?.autoBackupCount ?? 0} 份）`
                  : "自动在应用数据目录的 auto-backups/ 下定期保存脱敏快照。"}
                {storage?.lastBackupPartial && <strong> 上次备份不完整，请保留此前的完整备份。</strong>}
              </p>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={backingUp}
                onClick={() => void handleRunAutoBackupNow()}
              >
                {backingUp ? <Loader2 size={13} className="spin" /> : <HardDrive size={13} />}
                <span>立即快照</span>
              </button>
              <Switch.Root
                className="switch-root"
                aria-label="启用本地定时脱敏备份"
                checked={autoBackup.enabled}
                onCheckedChange={(checked) => void onUpdatePreferences({ autoBackup: { enabled: checked } })}
              >
                <Switch.Thumb className="switch-thumb" />
              </Switch.Root>
            </div>
          </div>

          {autoBackup.enabled && (
            <>
              <div className="vl-settings-row">
                <div className="vl-setting-label">自动备份频率</div>
                <div className="vl-segmented" role="tablist" aria-label="自动备份频率">
                  {[
                    { label: "每天一次", value: 1 as const },
                    { label: "每周一次", value: 7 as const },
                  ].map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      role="tab"
                      aria-selected={autoBackup.intervalDays === opt.value}
                      className="vl-segmented-tab"
                      onClick={() => void onUpdatePreferences({ autoBackup: { intervalDays: opt.value } })}
                    >
                      <span>{opt.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="vl-settings-row">
                <div className="vl-setting-label">最多保留份数</div>
                <div className="vl-segmented" role="tablist" aria-label="自动备份保留份数">
                  {[3, 5, 10].map((n) => (
                    <button
                      key={n}
                      type="button"
                      role="tab"
                      aria-selected={autoBackup.maxCopies === n}
                      className="vl-segmented-tab"
                      onClick={() => void onUpdatePreferences({ autoBackup: { maxCopies: n } })}
                    >
                      <span>保留 {n} 份</span>
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">手动导出 / 恢复脱敏备份包</div>
              <p>
                包含配置、项目映射、允许保留的新版脉络记录、收集箱、定时规则与技能。恢复后需重新选择脉络来源，核实依据后才能查看相应历史。
              </p>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="vl-modal-pill-btn"
                onClick={() => {
                  void window.veloom.settings
                    .exportBackup()
                    .then((res) => {
                      if (res.canceled) return;
                      const omitted =
                        "omittedCount" in res && typeof res.omittedCount === "number" && res.omittedCount > 0
                          ? `，跳过 ${res.omittedCount} 个文件`
                          : "";
                      onNotice?.(
                        res.ok
                          ? (res.notice ?? `已导出备份（${res.fileCount ?? 0} 个文件${omitted}）`)
                          : res.error || "导出失败"
                      );
                    })
                    .catch(() => onNotice?.("导出备份失败，请重试"));
                }}
              >
                <Archive size={13} />
                <span>导出备份</span>
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn"
                onClick={() => {
                  void window.veloom.settings
                    .restoreBackup()
                    .then((res) => {
                      if (res.canceled) return;
                      onNotice?.(
                        res.ok
                          ? `已从备份恢复 ${res.restoredFiles ?? 0} 个文件。${res.notice ?? "建议重启应用确保全部配置生效。"}`
                          : res.error || "恢复失败"
                      );
                    })
                    .catch(() => onNotice?.("恢复失败，请重新选择有效的备份文件"));
                }}
              >
                <RotateCcw size={13} />
                <span>从备份恢复</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">一键导出脱敏诊断报告</div>
              <p>排查引擎、MCP 或连接器故障时导出不含密钥的 Markdown 运行诊断报告。</p>
            </div>
            <button
              type="button"
              className="vl-modal-pill-btn"
              onClick={() => {
                void window.veloom.settings
                  .exportDiagnostics()
                  .then((res) => {
                    if (res.canceled) return;
                    onNotice?.(res.ok ? "已导出脱敏诊断报告 (.md)" : res.error || "导出失败");
                  })
                  .catch(() => onNotice?.("导出诊断报告失败，请重试"));
              }}
            >
              <FileWarning size={13} />
              <span>导出诊断报告</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
