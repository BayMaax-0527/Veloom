import type { ToolCallImagePreview } from "@veloom/shared";
import { Check, Download, ImageOff, Loader2 } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import { pushFloatingToast } from "./FloatingToast.js";

const SAFE_RASTER_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)$/i;
const SAFE_DATA_RASTER_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

export function toSafeRasterInlineSrc(img: {
  mimeType?: string;
  dataBase64?: string;
  url?: string;
}): string | null {
  const rawData = typeof img.dataBase64 === "string" ? img.dataBase64.trim() : "";
  if (rawData) {
    if (rawData.toLowerCase().startsWith("data:")) {
      return SAFE_DATA_RASTER_URL_RE.test(rawData) ? rawData : null;
    }
    const mime = (img.mimeType || "image/png").trim().toLowerCase();
    if (!SAFE_RASTER_MIME_RE.test(mime)) return null;
    return `data:${mime === "image/jpg" ? "image/jpeg" : mime};base64,${rawData}`;
  }
  const rawUrl = typeof img.url === "string" ? img.url.trim() : "";
  if (rawUrl && SAFE_DATA_RASTER_URL_RE.test(rawUrl)) {
    return rawUrl;
  }
  return null;
}

function useLazyMediaDataUrl(
  img: { mimeType?: string; dataBase64?: string; url?: string; localPath?: string },
  projectRoot?: string | null
): { src: string | null; loading: boolean; failed: boolean } {
  const inlineSrc = toSafeRasterInlineSrc(img);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(!inlineSrc && img.localPath));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (inlineSrc) {
      setLoadedSrc(inlineSrc);
      setLoading(false);
      setFailed(false);
      return;
    }
    const readImageDataUrl = tryGetVeloomClient()?.files?.readImageDataUrl;
    if (!img.localPath || typeof readImageDataUrl !== "function") {
      setLoadedSrc(null);
      setLoading(false);
      setFailed(true);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setFailed(false);
    void readImageDataUrl(img.localPath, projectRoot ?? null)
      .then((res) => {
        if (cancelled) return;
        const safe = res?.dataUrl && SAFE_DATA_RASTER_URL_RE.test(res.dataUrl) ? res.dataUrl : null;
        setLoadedSrc(safe);
        setFailed(!safe);
      })
      .catch(() => {
        if (!cancelled) {
          setLoadedSrc(null);
          setFailed(true);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [inlineSrc, img.localPath, projectRoot]);

  return { src: inlineSrc ?? loadedSrc, loading, failed };
}

function ToolImageItem({
  img,
  alt,
  projectRoot,
  onPreviewImage,
}: {
  img: ToolCallImagePreview;
  alt: string;
  projectRoot?: string | null;
  onPreviewImage?: (preview: { src: string; alt: string }) => void;
}) {
  const { t } = useT();
  const { src, loading, failed } = useLazyMediaDataUrl(img, projectRoot);
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const imgBroken = Boolean(src && brokenSrc === src);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedRel, setSavedRel] = useState<string | null>(img.relativePath ?? null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const canPromote =
    Boolean(projectRoot) &&
    Boolean(img.localPath) &&
    img.storageScope !== "project" &&
    typeof tryGetVeloomClient()?.files?.promoteToolScreenshotToProject === "function";

  const handlePromote = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!projectRoot || !img.localPath || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await getVeloomClient().files.promoteToolScreenshotToProject({
        sourcePath: img.localPath,
        projectRoot,
      });
      if (mountedRef.current) setSavedRel(res.relativePath);
    } catch (err) {
      const msg = formatIpcError(err, t("error.saveFailed"));
      if (mountedRef.current) setSaveError(msg);
      pushFloatingToast(msg, { tone: "error" });
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const broken = failed || imgBroken || (!loading && !src);

  return (
    <div className="tl-term-img-item">
      <button
        type="button"
        className="tl-term-img-thumb"
        disabled={broken || loading}
        title={broken ? t("cm.media.shotBrokenTitle") : t("cm.media.clickZoom")}
        onClick={() => {
          if (src && !broken) onPreviewImage?.({ src, alt });
        }}
      >
        {loading ? (
          <span className="tl-term-img-placeholder">
            <Loader2 size={14} className="spin" />
            <span>{t("cm.media.loadingShot")}</span>
          </span>
        ) : broken || !src ? (
          <span className="tl-term-img-placeholder">
            <ImageOff size={14} />
            <span>{t("cm.media.shotUnavailable")}</span>
          </span>
        ) : (
          <img src={src} alt={alt} loading="lazy" onError={() => setBrokenSrc(src)} />
        )}
      </button>
      {(canPromote || savedRel) && (
        <div className="tl-term-img-meta">
          {savedRel ? (
            <span className="tl-term-img-saved" title={savedRel}>
              <Check size={11} />
              {t("cm.media.savedToProject")}
            </span>
          ) : (
            <button
              type="button"
              className="tl-term-img-save-btn"
              disabled={saving || broken}
              title={saveError || t("cm.media.saveShotToAssetsTitle")}
              onClick={(e) => void handlePromote(e)}
            >
              <Download size={11} />
              <span>{saving ? t("cm.common.savingEllipsis") : t("cm.media.saveToProject")}</span>
            </button>
          )}
          {saveError && (
            <span role="alert" className="tl-term-img-placeholder">
              {saveError}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export function ToolImagesGrid({
  images,
  toolTitle,
  projectRoot,
  onPreviewImage,
}: {
  images: ToolCallImagePreview[];
  toolTitle?: string;
  projectRoot?: string | null;
  onPreviewImage?: (preview: { src: string; alt: string }) => void;
}) {
  const { t } = useT();
  if (!images || images.length === 0) return null;
  return (
    <div className="tl-term-images">
      {images.map((img, idx) => {
        const alt =
          img.alt ||
          t("cm.media.toolShotAlt", { tool: toolTitle || t("cm.media.toolDefault"), index: idx + 1 });
        return (
          <ToolImageItem
            key={`${img.localPath ?? idx}-${idx}`}
            img={img}
            alt={alt}
            projectRoot={projectRoot}
            onPreviewImage={onPreviewImage}
          />
        );
      })}
    </div>
  );
}

export function ConversationImageCard({
  block,
  projectRoot,
  onPreviewImage,
  onOpenLocalFile,
}: {
  block: {
    id: string;
    mimeType: string;
    dataBase64?: string;
    url?: string;
    localPath?: string;
    relativePath?: string;
    storageScope?: "cli_temp" | "project";
    alt?: string;
  };
  projectRoot?: string | null;
  onPreviewImage?: (preview: { src: string; alt: string }) => void;
  onOpenLocalFile?: (filePath: string) => void;
}) {
  const { t } = useT();
  const { src, loading, failed } = useLazyMediaDataUrl(block, projectRoot);
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const imgBroken = Boolean(src && brokenSrc === src);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedRel, setSavedRel] = useState<string | null>(
    block.storageScope === "project" ? (block.relativePath ?? null) : null
  );
  const [savedFilePath, setSavedFilePath] = useState<string | null>(
    block.storageScope === "project" ? (block.localPath ?? null) : null
  );
  const alt = block.alt || t("cm.media.aiImageAlt");
  const broken = failed || imgBroken || (!loading && !src);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleSaveToProject = async () => {
    if (!projectRoot || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const promoteShot = tryGetVeloomClient()?.files?.promoteToolScreenshotToProject;
      if (block.localPath && typeof promoteShot === "function") {
        const res = await promoteShot({
          sourcePath: block.localPath,
          projectRoot,
        });
        if (mountedRef.current) {
          setSavedRel(res.relativePath);
          setSavedFilePath(res.path);
        }
      } else if (block.dataBase64) {
        const ext = block.mimeType?.includes("jpeg")
          ? "jpg"
          : block.mimeType?.includes("webp")
            ? "webp"
            : "png";
        const res = await getVeloomClient().files.saveImageAsset({
          projectRoot,
          fileName: `chat-image-${Date.now()}.${ext}`,
          mimeType: block.mimeType || "image/png",
          dataBase64: block.dataBase64,
        });
        if (mountedRef.current) {
          setSavedRel(res.relativePath);
          setSavedFilePath(res.path);
        }
      }
    } catch (err) {
      const msg = formatIpcError(err, t("error.saveFailed"));
      if (mountedRef.current) setSaveError(msg);
      pushFloatingToast(msg, { tone: "error" });
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <div className="tl-image-card">
      <button
        type="button"
        className="tl-image-preview-btn"
        disabled={broken || loading}
        title={broken ? t("cm.media.imgBrokenTitle") : t("cm.media.clickZoom")}
        onClick={() => {
          if (src && !broken) onPreviewImage?.({ src, alt });
        }}
      >
        {loading ? (
          <span className="tl-term-img-placeholder">
            <Loader2 size={15} className="spin" />
            <span>{t("cm.media.loadingImg")}</span>
          </span>
        ) : broken || !src ? (
          <span className="tl-term-img-placeholder">
            <ImageOff size={15} />
            <span>{t("cm.media.imgUnavailable")}</span>
          </span>
        ) : (
          <img src={src} alt={alt} onError={() => setBrokenSrc(src)} />
        )}
      </button>
      <div className="tl-image-actions">
        <span>{savedRel ? t("cm.media.savedAtRel", { path: savedRel }) : alt}</span>
        {saveError && (
          <span role="alert" className="tl-term-img-placeholder">
            {saveError}
          </span>
        )}
        <div className="tl-image-actions-btns">
          {savedRel && savedFilePath && onOpenLocalFile && (
            <button type="button" className="btn-ghost btn-sm" onClick={() => onOpenLocalFile(savedFilePath)}>
              {t("cm.media.viewInWorkbench")}
            </button>
          )}
          {projectRoot && !savedRel && (block.localPath || block.dataBase64) && (
            <button
              type="button"
              className="btn-ghost btn-sm"
              disabled={saving || broken}
              onClick={() => void handleSaveToProject()}
            >
              <Download size={12} />
              {saving ? t("cm.common.savingEllipsis") : t("cm.media.saveToProject")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
