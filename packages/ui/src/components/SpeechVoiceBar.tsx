import { ArrowRight, Check, Loader2, Mic, X } from "lucide-react";
import { useId } from "react";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { SPEECH_WAVE_BAR_COUNT, type SpeechRecorderController } from "./UseSpeechRecorder.js";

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
  const { t } = useT();
  if (!speech.available) return null;
  const isRecording = speech.phase === "recording";
  const isBusy = speech.phase === "starting" || speech.phase === "finalizing";

  const title = isRecording
    ? t("cm.voice.clickFinish")
    : isBusy
      ? t("cm.voice.processing")
      : t("cm.voice.inputTitle");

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
      {withLabel && (
        <span>
          {isRecording
            ? t("cm.voice.finishSpeaking")
            : isBusy
              ? t("cm.voice.transcribing")
              : t("cm.voice.voiceLabel")}
        </span>
      )}
    </button>
  );
}

export interface SpeechVoiceCapsuleProps {
  speech: SpeechRecorderController;
  size?: "default" | "bar" | "panel";
  className?: string;
}

export function SpeechVoiceCapsule({ speech, size = "default", className = "" }: SpeechVoiceCapsuleProps) {
  const { t } = useT();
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
      aria-label={isFinalizing ? t("cm.voice.finalizingAria") : t("cm.voice.recordingAria")}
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
          <rect x="8.5" y="2.5" width="7" height="12" rx="3.5" stroke="currentColor" strokeWidth="1.8" />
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
          title={t("cm.voice.cancelTitle")}
          aria-label={t("cm.voice.cancelAria")}
          disabled={isFinalizing}
          onClick={() => void speech.cancel()}
        >
          <X size={iconSize} strokeWidth={2.4} />
        </button>
        <button
          type="button"
          className="vl-speech-capsule-btn is-confirm"
          title={t("cm.voice.confirmTitle")}
          aria-label={t("cm.voice.confirmAria")}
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

export function SpeechInlineOverlays({ speech, compact = false, onOpenSettings }: SpeechInlineOverlaysProps) {
  const { t } = useT();
  const showSetupNotice = speech.needsInstallPrompt || speech.installing;

  if (!showSetupNotice && !speech.error) {
    return null;
  }

  const handleOpenSettings = () => {
    speech.dismissInstallPrompt();
    if (onOpenSettings) {
      onOpenSettings();
    } else {
      const openSettings = tryGetVeloomClient()?.speech?.openSettings;
      if (typeof openSettings === "function") {
        void openSettings();
      }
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
              ? t("cm.voice.downloadingPack", { percent: speech.installProgress.percent })
              : t("cm.voice.notReadyHint")}
          </span>
          <button type="button" className="vl-speech-notice-link" onClick={handleOpenSettings}>
            <span>{speech.installing ? t("cm.voice.viewProgress") : t("cm.voice.openVoiceSettings")}</span>
            <ArrowRight size={12} />
          </button>
          {!speech.installing && (
            <button
              type="button"
              className="vl-speech-install-close"
              data-tooltip={t("cm.voice.dismissNotice")}
              aria-label={t("cm.voice.dismissNotice")}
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
            data-tooltip={t("cm.voice.dismissError")}
            aria-label={t("cm.voice.dismissError")}
            onClick={speech.clearError}
          >
            <X size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
