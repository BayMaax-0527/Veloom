import { formatDocTimestamp, resolveRelativeAudioPath } from "@veloom/shared/DocDictationHelpers.js";
import { buildLocalMediaUrl } from "@veloom/shared/MediaPortals.js";
import {
  Check,
  FolderOpen,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import type React from "react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../../app/UseLocale.js";
import { Select } from "../../primitives/Select.js";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";
import { SPEECH_WAVE_BAR_COUNT } from "../UseSpeechRecorder.js";
import type { DocDictationController } from "./UseDocDictation.js";

export interface AudioAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface MarkdownDocAudioBarHandle {
  /** Preview mode: jump to timestamp inside the full operation card and start playing. */
  playInCardAt: (seconds: number) => void;
  /** Citation jump: open full card positioned at timestamp PAUSED, waiting for manual play. */
  seekInCardAt: (seconds: number) => void;
  /** Edit mode: open nearby mini capsule at timestamp WITHOUT auto-playing. */
  openMiniAt: (seconds: number, anchorRect?: AudioAnchorRect | null) => void;
  /** Preview mode top toolbar button: open & play from 0:00, or stop & close when already open. */
  toggleFullCard: () => void;
  closePlayer: () => void;
}

export interface MarkdownDocAudioPlayerState {
  playing: boolean;
  viewMode: "closed" | "mini" | "card";
  currentTime: number;
}

interface MarkdownDocDictationCapsuleProps {
  dictation: DocDictationController;
}

/**
 * Compact live dictation capsule placed inline inside the Markdown editor toolbar.
 * Reuses the exact `.vl-speech-capsule` aesthetic of the chat composer voice input bar.
 */
export function MarkdownDocDictationCapsule({ dictation }: MarkdownDocDictationCapsuleProps) {
  const { t } = useT();
  const micClipId = useId();
  if (dictation.phase === "idle") return null;

  const isPaused = dictation.phase === "paused";
  const isBusy = dictation.phase === "starting" || dictation.phase === "finalizing";

  return (
    <div
      className={`vl-speech-capsule vl-doc-dictation-capsule${isPaused ? " is-paused" : ""}${isBusy ? " is-finalizing" : ""}`}
      role="status"
      aria-live="polite"
      aria-label={isPaused ? t("mr.dictation.paused") : t("mr.dictation.recording")}
    >
      <span className="vl-speech-capsule-mic" aria-hidden="true">
        <svg width={15} height={15} viewBox="0 0 24 24" fill="none">
          <defs>
            <clipPath id={micClipId}>
              <rect x="8.5" y="2.5" width="7" height="12" rx="3.5" />
            </clipPath>
          </defs>
          <rect
            ref={(node) => {
              dictation.micFillRef.current = node;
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
              dictation.barRefs.current[idx] = node;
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

      <span className="vl-doc-capsule-timer">{formatDocTimestamp(dictation.elapsedSec)}</span>

      <div className="vl-speech-capsule-actions">
        <button
          type="button"
          className="vl-speech-capsule-btn vl-doc-capsule-pause"
          title={isPaused ? t("mr.dictation.resume") : t("mr.dictation.pause")}
          aria-label={isPaused ? t("mr.dictation.resume") : t("mr.dictation.pause")}
          disabled={isBusy}
          onClick={dictation.togglePause}
        >
          {isPaused ? <Play size={11} /> : <Pause size={11} />}
        </button>
        <button
          type="button"
          className="vl-speech-capsule-btn is-confirm"
          title={t("mr.dictation.stop")}
          aria-label={t("mr.dictation.stop")}
          disabled={isBusy}
          onClick={() => void dictation.stop()}
        >
          {isBusy ? <Loader2 size={12} className="vl-speech-spin" /> : <Check size={13} strokeWidth={2.6} />}
        </button>
      </div>
    </div>
  );
}

interface MarkdownDocAudioOverlayProps {
  linkedAudioPaths: string[];
  documentFilePath?: string;
  projectRoot?: string;
  editorRootRef?: React.RefObject<HTMLDivElement | null>;
  active?: boolean;
  isDictating: boolean;
  activeAudioRelPath?: string | null;
  onSendToAi?: () => void;
  onPlayerStateChange?: (state: MarkdownDocAudioPlayerState) => void;
}

function isHiddenByAncestor(el: HTMLElement | null): boolean {
  for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
    if (cur.hidden) return true;
    if (typeof window !== "undefined") {
      const style = window.getComputedStyle(cur);
      if (style.display === "none" || style.visibility === "hidden") return true;
    }
  }
  return false;
}

const PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;
const MINI_WAVE_BARS = [0.42, 0.78, 0.56, 0.96, 0.64, 0.88, 0.48, 0.72, 0.38] as const;

/**
 * Zero-bar-at-rest floating audio controller for Markdown documents:
 * - Clicking a `[MM:SS]` timestamp spawns a compact `.vl-speech-capsule` mini waveform pill.
 * - Clicking the top toolbar recording button starts from 0:00 inside a full Popover operation card.
 */
export const MarkdownDocAudioOverlay = forwardRef<MarkdownDocAudioBarHandle, MarkdownDocAudioOverlayProps>(
  function MarkdownDocAudioOverlay(
    {
      linkedAudioPaths,
      documentFilePath,
      projectRoot,
      editorRootRef,
      active = true,
      isDictating,
      activeAudioRelPath,
      onSendToAi,
      onPlayerStateChange,
    },
    ref
  ) {
    const { t } = useT();
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const cardRef = useRef<HTMLDivElement | null>(null);
    const progressTrackRef = useRef<HTMLDivElement | null>(null);
    const pendingSeekRef = useRef<number | null>(null);
    const pendingAutoPlayRef = useRef(false);
    const dragCleanupRef = useRef<(() => void) | null>(null);
    const [selectedRel, setSelectedRel] = useState<string>(linkedAudioPaths[0] ?? "");
    const [viewMode, setViewMode] = useState<"closed" | "mini" | "card">("closed");
    const [miniPos, setMiniPos] = useState<{ top: number; left: number } | null>(null);
    const [playing, setPlaying] = useState(false);
    const [currentTime, setCurrentTime] = useState(0);
    const [duration, setDuration] = useState(0);
    const [rateIdx, setRateIdx] = useState(0);
    const [reloadSeq, setReloadSeq] = useState(0);
    const prevDictatingRef = useRef(false);

    const effectiveRel = useMemo(() => {
      if (activeAudioRelPath && linkedAudioPaths.includes(activeAudioRelPath)) {
        return activeAudioRelPath;
      }
      if (selectedRel && linkedAudioPaths.includes(selectedRel)) {
        return selectedRel;
      }
      return linkedAudioPaths[linkedAudioPaths.length - 1] ?? "";
    }, [linkedAudioPaths, activeAudioRelPath, selectedRel]);

    useEffect(() => {
      if (effectiveRel !== selectedRel) {
        setSelectedRel(effectiveRel);
      }
    }, [effectiveRel, selectedRel]);

    const resolvedAbsPath = useMemo(() => {
      if (!effectiveRel || !documentFilePath) return null;
      return resolveRelativeAudioPath(documentFilePath, effectiveRel);
    }, [effectiveRel, documentFilePath]);

    const mediaSrc = useMemo(() => {
      if (!resolvedAbsPath || !projectRoot) return null;
      return buildLocalMediaUrl(projectRoot, resolvedAbsPath);
    }, [resolvedAbsPath, projectRoot]);

    const prevMediaSrcRef = useRef<string | null>(mediaSrc);
    useEffect(() => {
      const mediaChanged = prevMediaSrcRef.current !== mediaSrc;
      prevMediaSrcRef.current = mediaSrc;
      setPlaying(false);
      if (mediaChanged) {
        setCurrentTime(pendingSeekRef.current ?? 0);
        setDuration(0);
      }
      if (isDictating) setViewMode("closed");
      if (prevDictatingRef.current && !isDictating) {
        setReloadSeq((n) => n + 1);
      }
      prevDictatingRef.current = isDictating;
    }, [mediaSrc, isDictating]);

    useEffect(() => {
      onPlayerStateChange?.({ playing, viewMode, currentTime });
    }, [playing, viewMode, currentTime, onPlayerStateChange]);

    useEffect(() => {
      if (!mediaSrc || reloadSeq < 0) return;
      const el = audioRef.current;
      if (el) el.playbackRate = PLAYBACK_RATES[rateIdx] ?? 1;
    }, [rateIdx, mediaSrc, reloadSeq]);

    useEffect(() => {
      if (!active) {
        const el = audioRef.current;
        if (el && !el.paused) el.pause();
        setPlaying(false);
      }
    }, [active]);

    useEffect(() => {
      if (!mediaSrc || reloadSeq < 0) return;
      const pauseIfHidden = () => {
        const el = audioRef.current;
        if (!el || el.paused) return;
        const host = editorRootRef?.current ?? el.parentElement;
        if (document.visibilityState === "hidden" || isHiddenByAncestor(host)) {
          el.pause();
          setPlaying(false);
        }
      };
      document.addEventListener("visibilitychange", pauseIfHidden);
      const host = editorRootRef?.current ?? audioRef.current?.parentElement ?? null;
      const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(pauseIfHidden) : null;
      if (mo && host) {
        for (
          let cur: HTMLElement | null = host;
          cur && cur !== document.documentElement;
          cur = cur.parentElement
        ) {
          mo.observe(cur, { attributes: true, attributeFilter: ["hidden", "style", "class"] });
        }
      }
      return () => {
        document.removeEventListener("visibilitychange", pauseIfHidden);
        mo?.disconnect();
      };
    }, [editorRootRef, mediaSrc, reloadSeq]);

    useEffect(() => {
      return () => {
        dragCleanupRef.current?.();
      };
    }, []);

    const applySeek = useCallback((seconds: number) => {
      const target = Math.max(0, seconds);
      pendingSeekRef.current = target;
      setCurrentTime(target);
      const el = audioRef.current;
      if (el && el.readyState >= 1) {
        el.currentTime = target;
        pendingSeekRef.current = null;
      }
    }, []);

    const flushPendingSeek = (el: HTMLAudioElement) => {
      if (pendingSeekRef.current !== null) {
        const target = pendingSeekRef.current;
        const maxD = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : target;
        el.currentTime = Math.max(0, Math.min(maxD, target));
        setCurrentTime(el.currentTime);
        pendingSeekRef.current = null;
      }
      if (pendingAutoPlayRef.current) {
        pendingAutoPlayRef.current = false;
        void el.play().catch(() => {});
      }
    };

    const stopAndClose = useCallback(() => {
      pendingSeekRef.current = null;
      pendingAutoPlayRef.current = false;
      const el = audioRef.current;
      if (el) {
        el.pause();
        el.currentTime = 0;
      }
      setPlaying(false);
      setCurrentTime(0);
      setMiniPos(null);
      setViewMode("closed");
    }, []);

    const togglePlay = () => {
      const el = audioRef.current;
      if (!el) return;
      if (el.paused) {
        flushPendingSeek(el);
        void el.play().catch(() => {});
      } else {
        el.pause();
      }
    };

    const skipBy = (deltaSec: number) => {
      const el = audioRef.current;
      if (!el) return;
      const maxD = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : duration || 0;
      const next = Math.max(
        0,
        maxD > 0 ? Math.min(maxD, el.currentTime + deltaSec) : el.currentTime + deltaSec
      );
      el.currentTime = next;
      setCurrentTime(next);
    };

    const seekFromPointer = (clientX: number) => {
      const track = progressTrackRef.current;
      const el = audioRef.current;
      if (!track || !el) return;
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const maxD = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : duration || 0;
      if (maxD <= 0) return;
      const next = ratio * maxD;
      el.currentTime = next;
      setCurrentTime(next);
    };

    const handleProgressPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      dragCleanupRef.current?.();
      seekFromPointer(e.clientX);
      const onMove = (ev: PointerEvent) => seekFromPointer(ev.clientX);
      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", cleanup);
        window.removeEventListener("pointercancel", cleanup);
        if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
      };
      dragCleanupRef.current = cleanup;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", cleanup);
      window.addEventListener("pointercancel", cleanup);
    };

    const computeAnchoredMiniPos = useCallback(
      (anchorRect?: AudioAnchorRect | null) => {
        if (!anchorRect) return null;
        const host = editorRootRef?.current;
        if (!host) return null;
        const hostRect = host.getBoundingClientRect();
        if (hostRect.width <= 0 || hostRect.height <= 0) return null;
        const capsuleW = 204;
        const capsuleH = 38;
        const gap = 8;
        const aboveTop = anchorRect.top - hostRect.top - capsuleH - gap;
        const belowTop = anchorRect.bottom - hostRect.top + gap;
        const rawTop = aboveTop >= 52 ? aboveTop : belowTop;
        const top = Math.max(52, Math.min(Math.max(52, hostRect.height - capsuleH - 12), Math.round(rawTop)));
        const rawLeft = anchorRect.left - hostRect.left;
        const left = Math.max(
          12,
          Math.min(Math.max(12, hostRect.width - capsuleW - 12), Math.round(rawLeft))
        );
        return { top, left };
      },
      [editorRootRef]
    );

    useImperativeHandle(
      ref,
      () => ({
        playInCardAt(seconds: number) {
          if (isDictating) return;
          setMiniPos(null);
          setViewMode("card");
          applySeek(seconds);
          const el = audioRef.current;
          if (el) {
            pendingAutoPlayRef.current = false;
            void el.play().catch(() => {});
          } else {
            pendingAutoPlayRef.current = true;
          }
        },
        seekInCardAt(seconds: number) {
          if (isDictating) return;
          pendingAutoPlayRef.current = false;
          const el = audioRef.current;
          if (el) el.pause();
          setPlaying(false);
          setMiniPos(null);
          setViewMode("card");
          applySeek(seconds);
        },
        openMiniAt(seconds: number, anchorRect?: AudioAnchorRect | null) {
          if (isDictating) return;
          pendingAutoPlayRef.current = false;
          const el = audioRef.current;
          // Edit mode: jump to timestamp nearby WITHOUT auto-playing
          if (el) el.pause();
          setPlaying(false);
          applySeek(seconds);
          setMiniPos(computeAnchoredMiniPos(anchorRect));
          setViewMode("mini");
        },
        toggleFullCard() {
          if (isDictating) return;
          if (viewMode === "card") {
            stopAndClose();
            return;
          }
          setMiniPos(null);
          setViewMode("card");
          const el = audioRef.current;
          if (el) {
            applySeek(0);
            void el.play().catch(() => {});
          }
        },
        closePlayer() {
          stopAndClose();
        },
      }),
      [applySeek, computeAnchoredMiniPos, isDictating, stopAndClose, viewMode]
    );

    if (isDictating || linkedAudioPaths.length === 0 || !mediaSrc) return null;

    const progressPct = duration > 0 ? Math.max(0, Math.min(100, (currentTime / duration) * 100)) : 0;
    const trackName = effectiveRel.split("/").pop() || effectiveRel;

    const handleRevealAudio = () => {
      if (!resolvedAbsPath || !projectRoot) return;
      void tryGetVeloomClient()?.files?.revealInFinder?.(resolvedAbsPath, projectRoot);
    };

    return (
      <>
        <audio
          key={`${mediaSrc}:${reloadSeq}`}
          ref={audioRef}
          src={mediaSrc}
          preload="metadata"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            setDuration(Number.isFinite(d) && d > 0 ? d : 0);
            flushPendingSeek(e.currentTarget);
          }}
          onCanPlay={(e) => {
            flushPendingSeek(e.currentTarget);
          }}
          onDurationChange={(e) => {
            const d = e.currentTarget.duration;
            setDuration(Number.isFinite(d) && d > 0 ? d : 0);
          }}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime || 0)}
        />

        {viewMode === "mini" && (
          <div
            className={`vl-speech-capsule vl-doc-audio-mini${playing ? " is-playing" : ""}${miniPos ? " is-anchored" : ""}`}
            style={miniPos ? { top: miniPos.top, left: miniPos.left } : undefined}
            role="region"
            aria-label={t("mr.dictation.audioCardAria")}
          >
            <div className="vl-doc-mini-wave" aria-hidden="true">
              {MINI_WAVE_BARS.map((amp, idx) => (
                <span
                  key={idx}
                  className="vl-doc-mini-wave-bar"
                  style={
                    {
                      "--vl-wave-amp": amp,
                      "--vl-wave-delay": `${idx * 75}ms`,
                    } as React.CSSProperties
                  }
                />
              ))}
            </div>
            <span className="vl-doc-mini-time">{formatDocTimestamp(currentTime)}</span>
            <div className="vl-speech-capsule-actions">
              <button
                type="button"
                className="vl-speech-capsule-btn vl-doc-capsule-pause"
                title={playing ? t("mr.dictation.pauseAudio") : t("mr.dictation.play")}
                aria-label={playing ? t("mr.dictation.pauseAudio") : t("mr.dictation.play")}
                onClick={togglePlay}
              >
                {playing ? <Pause size={11} /> : <Play size={11} />}
              </button>
              <button
                type="button"
                className="vl-speech-capsule-btn is-cancel"
                title={t("mr.dictation.stopAudio")}
                aria-label={t("mr.dictation.stopAudio")}
                onClick={stopAndClose}
              >
                <Square size={10} />
              </button>
            </div>
          </div>
        )}

        {viewMode === "card" && (
          <div
            ref={cardRef}
            className="vl-doc-audio-card"
            role="region"
            aria-label={t("mr.dictation.audioCardAria")}
          >
            <div className="vl-doc-audio-card-head">
              {linkedAudioPaths.length > 1 ? (
                <Select
                  size="sm"
                  className="vl-doc-audio-select"
                  value={effectiveRel}
                  aria-label={t("mr.dictation.revealAudio")}
                  onChange={(e) => {
                    setPlaying(false);
                    setCurrentTime(0);
                    setDuration(0);
                    setSelectedRel(e.target.value);
                  }}
                >
                  {linkedAudioPaths.map((p) => (
                    <option key={p} value={p}>
                      {p.split("/").pop()}
                    </option>
                  ))}
                </Select>
              ) : (
                <span className="vl-doc-audio-card-title" title={trackName}>
                  {trackName}
                </span>
              )}
              <button
                type="button"
                className="icon-btn-sm"
                title={t("common.close")}
                aria-label={t("common.close")}
                onClick={stopAndClose}
              >
                <X size={13} />
              </button>
            </div>

            <div className="vl-doc-audio-progress-wrap">
              <div
                ref={progressTrackRef}
                role="slider"
                tabIndex={0}
                className="vl-doc-audio-progress-track"
                aria-label={t("mr.dictation.seekBarAria")}
                aria-valuemin={0}
                aria-valuemax={Math.round(duration)}
                aria-valuenow={Math.round(currentTime)}
                onPointerDown={handleProgressPointerDown}
                onKeyDown={(e) => {
                  if (e.key === "ArrowLeft") {
                    e.preventDefault();
                    skipBy(-5);
                  } else if (e.key === "ArrowRight") {
                    e.preventDefault();
                    skipBy(5);
                  }
                }}
              >
                <div className="vl-doc-audio-progress-fill" style={{ width: `${progressPct}%` }} />
                <span className="vl-doc-audio-progress-thumb" style={{ left: `${progressPct}%` }} />
              </div>
              <div className="vl-doc-audio-time-row">
                <span>{formatDocTimestamp(currentTime)}</span>
                <span>{formatDocTimestamp(duration)}</span>
              </div>
            </div>

            <div className="vl-doc-audio-card-controls">
              <button
                type="button"
                className="vl-doc-audio-rate"
                title={t("mr.dictation.speed")}
                aria-label={`${t("mr.dictation.speed")} ${PLAYBACK_RATES[rateIdx]}x`}
                onClick={() => setRateIdx((idx) => (idx + 1) % PLAYBACK_RATES.length)}
              >
                {PLAYBACK_RATES[rateIdx]}x
              </button>
              <div className="vl-doc-audio-transport">
                <button
                  type="button"
                  className="vl-doc-audio-icon-btn"
                  title={t("mr.dictation.skipBack")}
                  aria-label={t("mr.dictation.skipBack")}
                  onClick={() => skipBy(-10)}
                >
                  <RotateCcw size={13} />
                </button>
                <button
                  type="button"
                  className="vl-doc-audio-play-btn is-primary"
                  title={playing ? t("mr.dictation.pauseAudio") : t("mr.dictation.play")}
                  aria-label={playing ? t("mr.dictation.pauseAudio") : t("mr.dictation.play")}
                  onClick={togglePlay}
                >
                  {playing ? <Pause size={14} /> : <Play size={14} />}
                </button>
                <button
                  type="button"
                  className="vl-doc-audio-icon-btn"
                  title={t("mr.dictation.skipForward")}
                  aria-label={t("mr.dictation.skipForward")}
                  onClick={() => skipBy(10)}
                >
                  <RotateCw size={13} />
                </button>
              </div>
              <button
                type="button"
                className="vl-doc-audio-icon-btn"
                title={t("mr.dictation.stopAudio")}
                aria-label={t("mr.dictation.stopAudio")}
                onClick={stopAndClose}
              >
                <Square size={11} />
              </button>
            </div>

            <div className="vl-doc-audio-card-foot">
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                onClick={handleRevealAudio}
              >
                <FolderOpen size={12} />
                <span>{t("mr.dictation.revealAudio")}</span>
              </button>
              {onSendToAi && (
                <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={onSendToAi}>
                  <Sparkles size={12} />
                  <span>{t("mr.dictation.sendToAi")}</span>
                </button>
              )}
            </div>
          </div>
        )}
      </>
    );
  }
);
