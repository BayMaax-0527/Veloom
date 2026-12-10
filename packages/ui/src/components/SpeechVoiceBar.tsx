import React from "react";
import { ArrowRight, Check, Loader2, Mic, X } from "lucide-react";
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
  const showSetupNotice = speech.needsInstallPrompt || speech.installing;

  if (!showRecordingBar && !showSetupNotice && !speech.error) {
    return null;
  }

  const handleOpenSettings = () => {
    speech.dismissInstallPrompt();
    if (onOpenSettings) {
      onOpenSettings();
    } else if (typeof window.veloom?.speech?.openSettings === "function") {
      void window.veloom.speech.openSettings();
    }
  };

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

      {showSetupNotice && (
        <div className="vl-speech-notice-bar" role="status">
          {speech.installing ? (
            <Loader2 size={13} className="vl-speech-spin vl-speech-notice-icon" />
          ) : (
            <Mic size={13} className="vl-speech-notice-icon" />
          )}
          <span className="vl-speech-notice-text">
            {speech.installing && speech.installProgress
              ? `离线语音包下载中（${speech.installProgress.percent}%）`
              : "语音输入尚未就绪，前往设置开启本地离线包或云端转写"}
          </span>
          <button
            type="button"
            className="vl-speech-notice-link"
            onClick={handleOpenSettings}
          >
            <span>{speech.installing ? "查看进度" : "前往语音设置"}</span>
            <ArrowRight size={12} />
          </button>
          {!speech.installing && (
            <button
              type="button"
              className="vl-speech-install-close"
              aria-label="关闭提醒"
              onClick={speech.dismissInstallPrompt}
            >
              <X size={12} />
            </button>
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
