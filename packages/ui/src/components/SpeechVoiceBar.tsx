import React, { useId } from "react";
import { ArrowRight, Check, Loader2, Mic, X } from "lucide-react";
import {
  SPEECH_WAVE_BAR_COUNT,
  type SpeechRecorderController,
} from "./UseSpeechRecorder.js";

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

export interface SpeechVoiceCapsuleProps {
  speech: SpeechRecorderController;
  size?: "default" | "bar" | "panel";
  className?: string;
}

export function SpeechVoiceCapsule({
  speech,
  size = "default",
  className = "",
}: SpeechVoiceCapsuleProps) {
  const micClipId = useId();
  const isRecording = speech.phase === "recording";
  const isFinalizing = speech.phase === "finalizing";

  if (!isRecording && !isFinalizing) {
    return null;
  }

  const iconSize = size === "panel" ? 12 : 13;
  const micSize = size === "panel" ? 15 : 16;

  return (
    <div
      className={`vl-speech-capsule${size !== "default" ? ` is-${size}` : ""}${isFinalizing ? " is-finalizing" : ""}${className ? ` ${className}` : ""}`}
      role="status"
      aria-live="polite"
      aria-label={isFinalizing ? "正在完成语音转写" : "语音输入中"}
    >
      <span className="vl-speech-capsule-mic" aria-hidden="true">
        <svg width={micSize} height={micSize} viewBox="0 0 24 24" fill="none">
          <defs>
            <clipPath id={micClipId}>
              <rect x="8.5" y="2.5" width="7" height="12" rx="3.5" />
            </clipPath>
          </defs>
          <rect
            ref={(node) => {
              speech.micFillRef.current = node;
            }}
            x="8.5"
            y="14.5"
            width="7"
            height="0"
            className="vl-speech-capsule-mic-fill"
            clipPath={`url(#${micClipId})`}
          />
          <rect
            x="8.5"
            y="2.5"
            width="7"
            height="12"
            rx="3.5"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <path
            d="M18.5 10.5v1.5a6.5 6.5 0 0 1-13 0v-1.5"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          <line
            x1="12"
            y1="18.5"
            x2="12"
            y2="21.5"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      </span>

      <svg
        className="vl-speech-capsule-wave"
        viewBox={`0 0 ${SPEECH_WAVE_BAR_COUNT * 5} 20`}
        preserveAspectRatio="xMidYMid meet"
        aria-hidden="true"
      >
        {Array.from({ length: SPEECH_WAVE_BAR_COUNT }, (_, idx) => (
          <rect
            key={idx}
            ref={(node) => {
              speech.barRefs.current[idx] = node;
            }}
            x={idx * 5 + 1.4}
            y="8.7"
            width="2.2"
            height="2.6"
            rx="1.1"
            fillOpacity="0.26"
            className="vl-speech-capsule-wave-bar"
          />
        ))}
      </svg>

      <div className="vl-speech-capsule-actions">
        <button
          type="button"
          className="vl-speech-capsule-btn is-cancel"
          title="取消语音输入 (Esc)"
          aria-label="取消语音输入"
          disabled={isFinalizing}
          onClick={() => void speech.cancel()}
        >
          <X size={iconSize} strokeWidth={2.4} />
        </button>
        <button
          type="button"
          className="vl-speech-capsule-btn is-confirm"
          title="完成语音输入（停顿 5 秒自动完成）"
          aria-label="完成语音输入"
          disabled={isFinalizing}
          onClick={() => void speech.stop()}
        >
          {isFinalizing ? (
            <Loader2 size={iconSize} className="vl-speech-spin" />
          ) : (
            <Check size={iconSize} strokeWidth={2.6} />
          )}
        </button>
      </div>
    </div>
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
  const showSetupNotice = speech.needsInstallPrompt || speech.installing;

  if (!showSetupNotice && !speech.error) {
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
              data-tooltip="关闭提醒"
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
            data-tooltip="关闭错误提示"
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
