import { AlertCircle, Music } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { buildLocalMediaUrl } from "@veloom/shared/MediaPortals.js";
import { useT } from "../app/UseLocale.js";

export interface MediaPreviewStageProps {
  kind: "video" | "audio";
  projectRoot: string;
  filePath: string;
  fileName: string;
  statusLeft: string;
  statusRight: string;
  seekToSeconds?: number;
  seekSeq?: number;
}

export function MediaPreviewStage({
  kind,
  projectRoot,
  filePath,
  fileName,
  statusLeft,
  statusRight,
  seekToSeconds,
  seekSeq,
}: MediaPreviewStageProps) {
  const { t } = useT();
  const src = buildLocalMediaUrl(projectRoot, filePath);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const mediaError = failedSrc === src;
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const handledSeekKeyRef = useRef<string | null>(null);

  const flushPendingSeek = useCallback((el: HTMLMediaElement) => {
    if (pendingSeekRef.current === null) return;
    const target = Math.max(0, pendingSeekRef.current);
    const maxD = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : target;
    // Always remain paused when jumping via citation/anchor; wait for manual user playback.
    el.pause();
    el.currentTime = Math.min(maxD, target);
    pendingSeekRef.current = null;
  }, []);

  useEffect(() => {
    if (typeof seekToSeconds !== "number" || !Number.isFinite(seekToSeconds) || seekToSeconds < 0) return;
    const seekKey = `${src}:${seekToSeconds}:${seekSeq ?? 0}`;
    if (handledSeekKeyRef.current === seekKey) return;
    handledSeekKeyRef.current = seekKey;
    pendingSeekRef.current = seekToSeconds;
    const el = mediaRef.current;
    if (el && el.readyState >= 1) {
      flushPendingSeek(el);
    }
  }, [seekToSeconds, seekSeq, src, flushPendingSeek]);

  return (
    <div className="dp-image-view">
      {mediaError ? (
        <div className={kind === "video" ? "dp-video-stage" : "dp-audio-stage"}>
          <div className="dp-placeholder" role="alert">
            <AlertCircle size={18} />
            <span>{t("cm.doc.readFailed", { message: fileName })}</span>
          </div>
        </div>
      ) : kind === "video" ? (
        <div className="dp-video-stage">
          <video
            key={filePath}
            ref={(node) => {
              mediaRef.current = node;
            }}
            className="dp-video-player"
            src={src}
            controls
            playsInline
            preload="metadata"
            onLoadedMetadata={(e) => flushPendingSeek(e.currentTarget)}
            onCanPlay={(e) => flushPendingSeek(e.currentTarget)}
            onError={() => setFailedSrc(src)}
          />
        </div>
      ) : (
        <div className="dp-audio-stage">
          <div className="dp-audio-card">
            <div className="dp-audio-meta">
              <Music size={18} />
              <strong>{fileName}</strong>
            </div>
            <audio
              key={filePath}
              ref={(node) => {
                mediaRef.current = node;
              }}
              className="dp-audio-player"
              src={src}
              controls
              preload="metadata"
              onLoadedMetadata={(e) => flushPendingSeek(e.currentTarget)}
              onCanPlay={(e) => flushPendingSeek(e.currentTarget)}
              onError={() => setFailedSrc(src)}
            />
          </div>
        </div>
      )}
      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">{statusLeft}</span>
        <span className="vl-viewer-statusbar-right">{statusRight}</span>
      </footer>
    </div>
  );
}
