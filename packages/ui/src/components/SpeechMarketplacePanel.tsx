import { ArrowRight, CheckCircle2, Download, Loader2, Mic, Settings2, Trash2, X } from "lucide-react";
import type { SpeechInstallProgress, SpeechRuntimeStatus } from "@veloom/shared";
import { formatSpeechBytes } from "./SpeechVoiceBar.js";
import styles from "./SpeechMarketplacePanel.module.css";

export interface SpeechMarketplacePanelProps {
  status: SpeechRuntimeStatus | null;
  progress: SpeechInstallProgress | null;
  busy: boolean;
  onInstall: () => void;
  onCancelInstall: () => void;
  onUninstall: () => void;
  onOpenSettings: () => void;
}

export function SpeechMarketplacePanel({
  status,
  progress,
  busy,
  onInstall,
  onCancelInstall,
  onUninstall,
  onOpenSettings,
}: SpeechMarketplacePanelProps) {
  const isReady = status?.state === "ready";
  const isInstalling =
    status?.state === "downloading" || status?.state === "extracting" || status?.state === "verifying";
  const percent = Math.max(0, Math.min(100, Math.round(progress?.percent ?? status?.progress?.percent ?? 0)));
  const stageText =
    progress?.currentItem ||
    status?.progress?.currentItem ||
    (status?.state === "extracting"
      ? "正在解压离线语音运行时…"
      : status?.state === "verifying"
        ? "正在校验模型完整性…"
        : "正在下载离线语音包…");
  const downloadedBytes = progress?.downloadedBytes ?? status?.progress?.downloadedBytes ?? 0;
  const totalBytes = progress?.totalBytes ?? status?.progress?.totalBytes ?? 0;

  return (
    <div className={styles.panel} data-speech-marketplace-panel="true">
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <div className={styles.titleRow}>
            <Mic size={15} />
            <strong>离线语音运行时状态</strong>
          </div>
          <span
            className={`${styles.statusPill} ${
              isReady ? styles.statusReady : isInstalling ? styles.statusWarn : ""
            }`}
          >
            {isReady ? (
              <>
                <CheckCircle2 size={12} />
                <span>已安装就绪</span>
              </>
            ) : isInstalling ? (
              <>
                <Loader2 size={12} className="spin" />
                <span>安装中 {percent}%</span>
              </>
            ) : (
              <span>未安装离线包</span>
            )}
          </span>
        </div>

        <div className={styles.kvList}>
          <div className={styles.kvRow}>
            <span>本地模型</span>
            <strong>SenseVoice INT8（中 / 英 / 粤 / 日 / 韩 · 约 160 MB）</strong>
          </div>
          <div className={styles.kvRow}>
            <span>当前识别模式</span>
            <strong>
              {status?.preferences.engine === "cloud_api" ? "云端 API 转写" : "本地离线转写（默认）"}
            </strong>
          </div>
        </div>

        {isInstalling && (
          <div className={styles.progressBlock} role="status" aria-live="polite">
            <div className={styles.progressMeta}>
              <span>{stageText}</span>
              <span>
                {totalBytes > 0
                  ? `${formatSpeechBytes(downloadedBytes)} / ${formatSpeechBytes(totalBytes)} (${percent}%)`
                  : `${percent}%`}
              </span>
            </div>
            <div className={styles.progressTrack} aria-hidden="true">
              <div className={styles.progressFill} style={{ width: `${percent}%` }} />
            </div>
          </div>
        )}

        {status?.state === "error" && status.error && <div className={styles.errorText}>{status.error}</div>}

        <div className={styles.actionsRow}>
          {isInstalling ? (
            <button type="button" className={styles.ghostBtn} onClick={onCancelInstall}>
              <X size={13} />
              <span>取消下载</span>
            </button>
          ) : !isReady ? (
            <button type="button" className={styles.primaryBtn} disabled={busy} onClick={onInstall}>
              {busy ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
              <span>{busy ? "正在启动下载…" : "立即安装离线语音包"}</span>
            </button>
          ) : (
            <button type="button" className={styles.dangerBtn} disabled={busy} onClick={onUninstall}>
              <Trash2 size={13} />
              <span>卸载离线包（移入废纸篓）</span>
            </button>
          )}
        </div>
      </div>

      <div className={styles.card}>
        <div className={styles.cardHead}>
          <div className={styles.titleRow}>
            <Settings2 size={15} />
            <strong>前往设置完成语音配置</strong>
          </div>
        </div>
        <div className={styles.guidanceBox}>
          <div className={styles.guidanceText}>
            <strong>
              {isReady
                ? "离线依赖已安装完成，请回到「设置 → 语音输入」完成详细设置"
                : "也可以直接在「设置 → 语音输入」中安装依赖或启用云端转写"}
            </strong>
            <span>
              在设置中可完成麦克风权限测试、输入设备选择、默认识别语言、离线/云端引擎切换及脉络热词注入。
            </span>
          </div>
          <button type="button" className={styles.primaryBtn} onClick={onOpenSettings}>
            <span>前往语音设置</span>
            <ArrowRight size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}
