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
  const { t } = useT();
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
        { label: "Loomi 记忆与记录", bytes: storage.loomBytes, color: "var(--vl-cat-2)" },
        { label: "草稿与运行缓存", bytes: storage.cacheAndDraftsBytes, color: "var(--vl-cat-3)" },
        { label: "本地自动备份", bytes: storage.backupsBytes, color: "var(--vl-cat-4)" },
      ]
    : [];

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{t("settings.section.data")}</h2>
      </header>

      <div className="vl-settings-subtab-bar">
        <div className="vl-loom-cfg-tabs" role="tablist" aria-label="数据与环境视图">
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
              <span>刷新</span>
            </button>
            <button
              type="button"
              className="vl-modal-pill-btn"
              disabled={cleaning}
              onClick={() => void handleCleanup()}
            >
              {cleaning ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
              <span>清理缓存</span>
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
              <h3>本地工作空间与存储占用</h3>
              {storage && (
                <span className="vl-settings-header-meta">
                  共占用 {formatBytes(storage.totalBytes)} · {storage.sessionCount} 个对话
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
              )}

              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">当前本地项目</div>
                  <p>
                    {project ? (
                      <>
                        {project.name} · <span className="vl-settings-mono">{project.path}</span>
                      </>
                    ) : (
                      "尚未选择项目文件夹"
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
                  <p className="vl-settings-mono">{storage?.dataDir || "本机用户数据目录"}</p>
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
            <header>
              <h3>定时自动备份与脱敏导出</h3>
              <p className="vl-settings-section-note">
                备份会自动移除 API 密钥、邮箱密码与 OAuth 令牌；收集箱、Loomi
                记忆及纳入范围的对话仍可能含敏感内容，请妥善保管。
              </p>
            </header>
            <div className="vl-settings-list">
              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">备份包纳入对话与附图范围</div>
                  <p>
                    {conversationScope === "all"
                      ? `导出全部对话历史与消息附图（当前共 ${storage?.sessionCount ?? 0} 个会话）`
                      : conversationScope === "none"
                        ? "仅备份配置、Loomi 数据、收集箱与定时规则，不含聊天会话"
                        : `仅导出已开启「Loomi 引用」的会话及附图（当前 ${storage?.loomSessionCount ?? 0} / ${storage?.sessionCount ?? 0} 个会话）`}
                  </p>
                </div>
                <div className="vl-segmented" role="tablist" aria-label="备份包含对话范围">
                  {[
                    { label: "仅 Loomi 引用", value: "loom_only" as const },
                    { label: "全部对话", value: "all" as const },
                    { label: "不含对话", value: "none" as const },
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
                  <div className="vl-setting-label">启用本地定时脱敏备份</div>
                  <p>
                    {autoBackup.lastBackupAt
                      ? t("settings.data.lastBackup", {
                          time: formatLocaleDateTime(new Date(autoBackup.lastBackupAt), {
                            dateStyle: "short",
                            timeStyle: "short",
                          }),
                          count: storage?.autoBackupCount ?? 0,
                        })
                      : "自动在应用数据目录的 auto-backups/ 下定期保存脱敏快照"}
                    {storage?.lastBackupPartial && <strong> 上次备份不完整，请保留此前的完整备份。</strong>}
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
                    <span>立即快照</span>
                  </button>
                  <Switch.Root
                    className="switch-root"
                    aria-label="启用本地定时脱敏备份"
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
                  <p>包含配置、项目映射、按上方范围纳入的对话、Loomi 记忆、收集箱、定时规则与技能</p>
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
                          if (res.ok) void refreshStorage();
                          onNotice?.(
                            res.ok
                              ? `已从备份恢复 ${res.restoredFiles ?? 0} 个文件。${res.notice ?? "界面状态已自动刷新；如使用直连 API 模型，请前往「模型与用量」补齐密钥。"}`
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
            </div>
          </section>

          <section className="vl-settings-section">
            <header>
              <h3>本机记录与诊断</h3>
            </header>
            <div className="vl-settings-list">
              <details className="vl-settings-disclosure" open={Boolean(requestedDate)}>
                <summary>
                  <div className="vl-disclosure-summary-copy">
                    <span className="vl-setting-label">Loomi 本机记录</span>
                    <span className="vl-disclosure-summary-sub">
                      按日期查看「记一条」留存的文字、截图与原件
                    </span>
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
                  <div className="vl-setting-label">导出脱敏诊断报告</div>
                  <p>排查引擎、MCP 或连接器故障时导出不含密钥的 Markdown 运行诊断报告</p>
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
        </>
      )}
    </div>
  );
}
