import { AlertCircle, Music } from "lucide-react";
import { useState } from "react";
import { buildLocalMediaUrl } from "../../../shared/src/MediaPortals.js";
import { useT } from "../app/UseLocale.js";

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
  const { t } = useT();
  const src = buildLocalMediaUrl(projectRoot, filePath);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const mediaError = failedSrc === src;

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
            className="dp-video-player"
            src={src}
            controls
            playsInline
            preload="metadata"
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
              className="dp-audio-player"
              src={src}
              controls
              preload="metadata"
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
