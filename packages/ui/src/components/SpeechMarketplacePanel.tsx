import type { SpeechInstallProgress, SpeechRuntimeStatus } from "@veloom/shared";
import { ArrowRight, CheckCircle2, Download, Loader2, Mic, Settings2, Trash2, X } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import styles from "./SpeechMarketplacePanel.module.css";
import { formatSpeechBytes } from "./SpeechVoiceBar.js";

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
  const { t } = useT();
  const isReady = status?.state === "ready";
  const isInstalling =
    status?.state === "downloading" || status?.state === "extracting" || status?.state === "verifying";
  const percent = Math.max(0, Math.min(100, Math.round(progress?.percent ?? status?.progress?.percent ?? 0)));
  const stageText =
    progress?.currentItem ||
    status?.progress?.currentItem ||
    (status?.state === "extracting"
      ? t("sp.speech.stageExtracting")
      : status?.state === "verifying"
        ? t("sp.speech.stageVerifying")
        : t("sp.speech.stageDownloading"));
  const downloadedBytes = progress?.downloadedBytes ?? status?.progress?.downloadedBytes ?? 0;
  const totalBytes = progress?.totalBytes ?? status?.progress?.totalBytes ?? 0;

  return (
    <div className={styles.panel} data-speech-marketplace-panel="true">
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <div className={styles.titleRow}>
            <Mic size={15} />
            <strong>{t("sp.speech.mktRuntimeTitle")}</strong>
          </div>
          <span
            className={`${styles.statusPill} ${
              isReady ? styles.statusReady : isInstalling ? styles.statusWarn : ""
            }`}
          >
            {isReady ? (
              <>
                <CheckCircle2 size={12} />
                <span>{t("sp.speech.mktReady")}</span>
              </>
            ) : isInstalling ? (
              <>
                <Loader2 size={12} className="spin" />
                <span>{t("sp.speech.mktInstalling", { percent })}</span>
              </>
            ) : (
              <span>{t("sp.speech.mktNotInstalled")}</span>
            )}
          </span>
        </div>

        <div className={styles.kvList}>
          <div className={styles.kvRow}>
            <span>{t("sp.speech.mktLocalModel")}</span>
            <strong>
              {status?.modelTier === "sensevoice_small"
                ? t("sp.speech.tierSenseVoice")
                : t("sp.speech.mktModelSpec")}
            </strong>
          </div>
          <div className={styles.kvRow}>
            <span>{t("sp.speech.mktCurrentMode")}</span>
            <strong>
              {status?.preferences.engine === "cloud_api"
                ? t("sp.speech.mktModeCloud")
                : t("sp.speech.mktModeLocal")}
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

        {status?.state === "error" && status.error && (
          <div className={styles.errorText} role="alert">
            {status.error}
          </div>
        )}

        <div className={styles.actionsRow}>
          {isInstalling ? (
            <button type="button" className={styles.ghostBtn} onClick={onCancelInstall}>
              <X size={13} />
              <span>{t("sp.common.cancelDownload")}</span>
            </button>
          ) : !isReady ? (
            <button type="button" className={styles.primaryBtn} disabled={busy} onClick={onInstall}>
              {busy ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
              <span>{busy ? t("sp.speech.mktStartingDownload") : t("sp.speech.mktInstallNow")}</span>
            </button>
          ) : (
            <button type="button" className={styles.dangerBtn} disabled={busy} onClick={onUninstall}>
              <Trash2 size={13} />
              <span>{t("sp.speech.mktUninstallTrash")}</span>
            </button>
          )}
        </div>
      </div>

      <div className={styles.card}>
        <div className={styles.cardHead}>
          <div className={styles.titleRow}>
            <Settings2 size={15} />
            <strong>{t("sp.speech.mktSettingsTitle")}</strong>
          </div>
        </div>
        <div className={styles.guidanceBox}>
          <div className={styles.guidanceText}>
            <strong>{isReady ? t("sp.speech.mktReadyGuide") : t("sp.speech.mktNotReadyGuide")}</strong>
            <span>{t("sp.speech.mktGuideDetail")}</span>
          </div>
          <button type="button" className={styles.primaryBtn} onClick={onOpenSettings}>
            <span>{t("sp.speech.mktOpenSettings")}</span>
            <ArrowRight size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}
