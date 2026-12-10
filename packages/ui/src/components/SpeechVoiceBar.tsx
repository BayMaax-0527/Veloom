import React from "react";
import { Check, Cloud, Download, Loader2, Mic, Settings2, ShieldCheck, X } from "lucide-react";
import {
  SPEECH_WAVE_BAR_COUNT,
  type SpeechRecorderController,
} from "./UseSpeechRecorder.js";

function formatElapsed(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatSpeechBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
}

export interface SpeechMicButtonProps {
  speech: SpeechRecorderController;
  disabled?: boolean;
  compact?: boolean;
  withLabel?: boolean;
  className?: string;
}

export function SpeechMicButton({
  speech,
  disabled = false,
  compact = false,
  withLabel = false,
  className = "",
}: SpeechMicButtonProps) {
  if (!speech.available) return null;
  const isRecording = speech.phase === "recording";
  const isBusy = speech.phase === "starting" || speech.phase === "finalizing";

  const title = isRecording
    ? "点击完成语音输入"
    : isBusy
      ? "正在处理语音…"
      : "语音输入（自动转文字）";

  return (
    <button
      type="button"
      className={`vl-speech-mic-btn${compact ? " is-compact" : ""}${withLabel ? " has-label" : ""}${isRecording ? " is-recording" : ""}${className ? ` ${className}` : ""}`}
      disabled={disabled || isBusy}
      aria-label={title}
      aria-pressed={isRecording}
      title={title}
      onClick={() => void speech.toggle()}
    >
      {isBusy ? (
        <Loader2 size={compact ? 14 : 15} className="vl-speech-spin" />
      ) : (
        <Mic size={compact ? 14 : 15} strokeWidth={1.9} />
      )}
      {withLabel && <span>{isRecording ? "完成说话" : isBusy ? "转写中…" : "语音"}</span>}
    </button>
  );
}

export interface SpeechInlineOverlaysProps {
  speech: SpeechRecorderController;
  compact?: boolean;
  onOpenSettings?: () => void;
}

export function SpeechInlineOverlays({
  speech,
  compact = false,
  onOpenSettings,
}: SpeechInlineOverlaysProps) {
  const showRecordingBar = speech.phase === "recording" || speech.phase === "finalizing";
  const showInstallCard = speech.needsInstallPrompt || speech.installing;

  if (!showRecordingBar && !showInstallCard && !speech.error) {
    return null;
  }

  return (
    <div className={`vl-speech-overlay-stack${compact ? " is-compact" : ""}`}>
      {showRecordingBar && (
        <div className="vl-speech-strip" role="status" aria-live="polite">
          <span className={`vl-speech-live-dot${speech.phase === "finalizing" ? " is-finalizing" : ""}`} aria-hidden="true" />

          {speech.phase === "recording" ? (
            <svg
              className="vl-speech-wave"
              width={SPEECH_WAVE_BAR_COUNT * 5}
              height="22"
              viewBox={`0 0 ${SPEECH_WAVE_BAR_COUNT * 5} 22`}
              aria-hidden="true"
            >
              {Array.from({ length: SPEECH_WAVE_BAR_COUNT }, (_, idx) => (
                <rect
                  key={idx}
                  ref={(node) => {
                    speech.barRefs.current[idx] = node;
                  }}
                  x={idx * 5 + 1}
                  y="9"
                  width="2.5"
                  height="4"
                  rx="1.25"
                  className="vl-speech-wave-bar"
                />
              ))}
            </svg>
          ) : (
            <Loader2 size={14} className="vl-speech-spin vl-speech-strip-icon" />
          )}

          <span className="vl-speech-timer">{formatElapsed(speech.elapsedSec)}</span>
          {speech.statusMessage && <span className="vl-speech-strip-label">{speech.statusMessage}</span>}

          <div className="vl-speech-strip-actions">
            <button
              type="button"
              className="vl-speech-strip-btn is-cancel"
              title="取消本次录音"
              aria-label="取消本次录音"
              disabled={speech.phase === "finalizing"}
              onClick={() => void speech.cancel()}
            >
              <X size={13} />
              {!compact && <span>取消</span>}
            </button>
            <button
              type="button"
              className="vl-speech-strip-btn is-done"
              title="结束录音并写入文字"
              aria-label="完成语音输入"
              disabled={speech.phase === "finalizing"}
              onClick={() => void speech.stop()}
            >
              <Check size={13} strokeWidth={2.3} />
              <span>完成</span>
            </button>
          </div>
        </div>
      )}

      {showInstallCard && (
        <div className="vl-speech-install-card" role="region" aria-label="下载官方离线语音包">
          <div className="vl-speech-install-head">
            <div className="vl-speech-install-title-wrap">
              <ShieldCheck size={14} className="vl-speech-install-shield" />
              <span className="vl-speech-install-title">
                {speech.installing ? "正在从官方源下载离线语音包" : "按需下载官方离线语音包"}
              </span>
            </div>
            {!speech.installing && (
              <button
                type="button"
                className="vl-speech-install-close"
                aria-label="关闭提示"
                onClick={speech.dismissInstallPrompt}
              >
                <X size={13} />
              </button>
            )}
          </div>

          {speech.installing && speech.installProgress ? (
            <div className="vl-speech-progress-block">
              <div className="vl-speech-progress-meta">
                <span className="vl-speech-progress-item">{speech.installProgress.currentItem}</span>
                <span className="vl-speech-progress-nums">
                  {speech.installProgress.percent}%
                  {speech.installProgress.totalBytes > 0 &&
                    ` · ${formatSpeechBytes(speech.installProgress.downloadedBytes)} / ${formatSpeechBytes(speech.installProgress.totalBytes)}`}
                  {speech.installProgress.speedBytesPerSec > 0 &&
                    ` · ${formatSpeechBytes(speech.installProgress.speedBytesPerSec)}/s`}
                </span>
              </div>
              <div className="vl-speech-progress-track">
                <div
                  className="vl-speech-progress-fill"
                  style={{ width: `${Math.max(3, Math.min(100, speech.installProgress.percent))}%` }}
                />
              </div>
              <div className="vl-speech-install-actions">
                {speech.installProgress.sourceLabel && (
                  <span className="vl-speech-source-note">{speech.installProgress.sourceLabel}</span>
                )}
                <button
                  type="button"
                  className="vl-speech-pill-btn"
                  onClick={speech.cancelInstall}
                >
                  取消下载
                </button>
              </div>
            </div>
          ) : (
            <>
              <p className="vl-speech-install-desc">
                Veloom 不随安装包内置模型。点击后将从官方 npm 与 HuggingFace 源按需拉取 SenseVoiceSmall + Silero VAD
                （约 {formatSpeechBytes(speech.status?.expectedTotalBytes ?? 255 * 1024 * 1024)}），自动执行 SHA 完整性校验，之后可完全离线使用。
              </p>
              <div className="vl-speech-install-actions">
                <button
                  type="button"
                  className="vl-speech-pill-btn is-primary"
                  disabled={speech.status?.platformSupported === false}
                  onClick={() => void speech.installNow()}
                >
                  <Download size={13} />
                  <span>从官方源下载并启用</span>
                </button>
                {(speech.status?.cloudProfiles.length ?? 0) > 0 && (
                  <button
                    type="button"
                    className="vl-speech-pill-btn"
                    onClick={() => void speech.switchToCloudAndStart()}
                  >
                    <Cloud size={13} />
                    <span>改用云端转写</span>
                  </button>
                )}
                {onOpenSettings && (
                  <button
                    type="button"
                    className="vl-speech-link-btn"
                    onClick={() => {
                      speech.dismissInstallPrompt();
                      onOpenSettings();
                    }}
                  >
                    <Settings2 size={12} />
                    <span>语音设置</span>
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {speech.error && (
        <div className="vl-speech-error-banner" role="alert">
          <span>{speech.error}</span>
          <button
            type="button"
            className="vl-speech-install-close"
            aria-label="关闭错误提示"
            onClick={speech.clearError}
          >
            <X size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
