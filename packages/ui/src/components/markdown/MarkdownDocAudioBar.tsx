import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { FolderOpen, Pause, Play, Sparkles, Square, Volume2 } from "lucide-react";
import { formatDocTimestamp, resolveRelativeAudioPath } from "../../../../shared/src/DocDictationHelpers.js";
import { buildLocalMediaUrl } from "../../../../shared/src/MediaPortals.js";
import { useT } from "../../app/UseLocale.js";
import type { DocDictationController } from "./UseDocDictation.js";

export interface MarkdownDocAudioBarHandle {
  seekTo: (seconds: number) => void;
}

interface MarkdownDocAudioBarProps {
  linkedAudioPaths: string[];
  documentFilePath?: string;
  projectRoot?: string;
  dictation: DocDictationController;
  onSendToAi?: () => void;
}

const PLAYBACK_RATES = [1, 1.5, 2] as const;

export const MarkdownDocAudioBar = forwardRef<MarkdownDocAudioBarHandle, MarkdownDocAudioBarProps>(
  function MarkdownDocAudioBar(
    { linkedAudioPaths, documentFilePath, projectRoot, dictation, onSendToAi },
    ref
  ) {
    const { t } = useT();
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const [selectedRel, setSelectedRel] = useState<string>(linkedAudioPaths[0] ?? "");
    const [playing, setPlaying] = useState(false);
    const [currentTime, setCurrentTime] = useState(0);
    const [duration, setDuration] = useState(0);
    const [rateIdx, setRateIdx] = useState(0);

    useEffect(() => {
      if (dictation.activeAudioRelPath && linkedAudioPaths.includes(dictation.activeAudioRelPath)) {
        setSelectedRel(dictation.activeAudioRelPath);
        return;
      }
      if (!linkedAudioPaths.includes(selectedRel)) {
        setSelectedRel(linkedAudioPaths[linkedAudioPaths.length - 1] ?? "");
      }
    }, [linkedAudioPaths, dictation.activeAudioRelPath, selectedRel]);

    const resolvedAbsPath = useMemo(() => {
      if (!selectedRel || !documentFilePath) return null;
      return resolveRelativeAudioPath(documentFilePath, selectedRel);
    }, [selectedRel, documentFilePath]);

    const mediaSrc = useMemo(() => {
      if (!resolvedAbsPath || !projectRoot) return null;
      return buildLocalMediaUrl(projectRoot, resolvedAbsPath);
    }, [resolvedAbsPath, projectRoot]);

    const isDictating = dictation.phase !== "idle";

    useImperativeHandle(
      ref,
      () => ({
        seekTo(seconds: number) {
          const el = audioRef.current;
          if (!el || isDictating) return;
          el.currentTime = Math.max(0, seconds);
          setCurrentTime(Math.max(0, seconds));
          void el.play().catch(() => {});
        },
      }),
      [isDictating]
    );

    useEffect(() => {
      const el = audioRef.current;
      if (el) el.playbackRate = PLAYBACK_RATES[rateIdx] ?? 1;
    }, [rateIdx, mediaSrc]);

    if (!isDictating && linkedAudioPaths.length === 0) return null;

    const togglePlay = () => {
      const el = audioRef.current;
      if (!el) return;
      if (el.paused) {
        void el.play().catch(() => {});
      } else {
        el.pause();
      }
    };

    const handleRevealAudio = () => {
      if (!resolvedAbsPath || !projectRoot) return;
      void window.veloom?.files?.revealInFinder?.(resolvedAbsPath, projectRoot);
    };

    return (
      <div className="vl-doc-audio-bar" role="region" aria-label={t("mr.dictation.start")}>
        {isDictating ? (
          <div className="vl-doc-audio-recording">
            <span
              className={`vl-doc-rec-dot${dictation.phase === "paused" ? " is-paused" : ""}`}
              aria-hidden="true"
            />
            <span className="vl-doc-rec-status">
              {dictation.phase === "paused"
                ? t("mr.dictation.paused")
                : dictation.phase === "finalizing"
                  ? t("mr.dictation.finalizing")
                  : t("mr.dictation.recording")}
            </span>
            <span className="vl-doc-rec-timer">{formatDocTimestamp(dictation.elapsedSec)}</span>
            {dictation.partialText && (
              <span className="vl-doc-rec-partial" title={dictation.partialText}>
                {dictation.partialText}
              </span>
            )}
            <div className="vl-doc-audio-actions">
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                disabled={dictation.phase === "starting" || dictation.phase === "finalizing"}
                onClick={dictation.togglePause}
              >
                {dictation.phase === "paused" ? <Play size={12} /> : <Pause size={12} />}
                <span>
                  {dictation.phase === "paused" ? t("mr.dictation.resume") : t("mr.dictation.pause")}
                </span>
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-primary"
                disabled={dictation.phase === "starting" || dictation.phase === "finalizing"}
                onClick={() => void dictation.stop()}
              >
                <Square size={11} />
                <span>{t("mr.dictation.stop")}</span>
              </button>
            </div>
          </div>
        ) : (
          mediaSrc && (
            <div className="vl-doc-audio-player">
              <audio
                ref={audioRef}
                src={mediaSrc}
                preload="metadata"
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onEnded={() => setPlaying(false)}
                onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
                onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime || 0)}
              />
              <button
                type="button"
                className="vl-doc-audio-play-btn"
                title={playing ? t("mr.dictation.pauseAudio") : t("mr.dictation.play")}
                aria-label={playing ? t("mr.dictation.pauseAudio") : t("mr.dictation.play")}
                onClick={togglePlay}
              >
                {playing ? <Pause size={13} /> : <Play size={13} />}
              </button>
              <Volume2 size={13} className="vl-doc-audio-icon" aria-hidden="true" />
              <span className="vl-doc-audio-time">
                {formatDocTimestamp(currentTime)} / {formatDocTimestamp(duration)}
              </span>
              <input
                type="range"
                className="vl-doc-audio-slider"
                min={0}
                max={Math.max(1, Math.floor(duration || 1))}
                step={0.5}
                value={Math.min(currentTime, Math.max(1, duration || 1))}
                aria-label={t("mr.dictation.play")}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setCurrentTime(next);
                  if (audioRef.current) audioRef.current.currentTime = next;
                }}
              />
              <button
                type="button"
                className="vl-doc-audio-rate"
                title={t("mr.dictation.speed")}
                onClick={() => setRateIdx((idx) => (idx + 1) % PLAYBACK_RATES.length)}
              >
                {PLAYBACK_RATES[rateIdx]}x
              </button>
              {linkedAudioPaths.length > 1 && (
                <select
                  className="vl-doc-audio-select"
                  value={selectedRel}
                  aria-label={t("mr.dictation.play")}
                  onChange={(e) => {
                    setPlaying(false);
                    setCurrentTime(0);
                    setSelectedRel(e.target.value);
                  }}
                >
                  {linkedAudioPaths.map((p) => (
                    <option key={p} value={p}>
                      {p.split("/").pop()}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                className="vl-doc-audio-icon-btn"
                title={t("mr.dictation.revealAudio")}
                aria-label={t("mr.dictation.revealAudio")}
                onClick={handleRevealAudio}
              >
                <FolderOpen size={13} />
              </button>
              {onSendToAi && (
                <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={onSendToAi}>
                  <Sparkles size={12} />
                  <span>{t("mr.dictation.sendToAi")}</span>
                </button>
              )}
            </div>
          )
        )}
      </div>
    );
  }
);
