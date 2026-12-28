import { Music } from "lucide-react";
import { buildLocalMediaUrl } from "../../../shared/src/MediaPortals.js";

export interface MediaPreviewStageProps {
  kind: "video" | "audio";
  projectRoot: string;
  filePath: string;
  fileName: string;
  statusLeft: string;
  statusRight: string;
}

export function MediaPreviewStage({
  kind,
  projectRoot,
  filePath,
  fileName,
  statusLeft,
  statusRight,
}: MediaPreviewStageProps) {
  const src = buildLocalMediaUrl(projectRoot, filePath);
  return (
    <div className="dp-image-view">
      {kind === "video" ? (
        <div className="dp-video-stage">
          <video
            key={filePath}
            className="dp-video-player"
            src={src}
            controls
            playsInline
            preload="metadata"
          />
        </div>
      ) : (
        <div className="dp-audio-stage">
          <div className="dp-audio-card">
            <div className="dp-audio-meta">
              <Music size={18} />
              <strong>{fileName}</strong>
            </div>
            <audio key={filePath} className="dp-audio-player" src={src} controls preload="metadata" />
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
