import type React from "react";
import { useEffect, useState } from "react";
import { Check, Download, ImageOff, Loader2 } from "lucide-react";
import type { ToolCallImagePreview } from "../../../shared/src/Types.js";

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
    if (!img.localPath || typeof window.veloom?.files?.readImageDataUrl !== "function") {
      setLoadedSrc(null);
      setLoading(false);
      setFailed(true);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setFailed(false);
    void window.veloom.files
      .readImageDataUrl(img.localPath, projectRoot ?? null)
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
  const { src, loading, failed } = useLazyMediaDataUrl(img, projectRoot);
  const [imgBroken, setImgBroken] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedRel, setSavedRel] = useState<string | null>(img.relativePath ?? null);

  const canPromote =
    Boolean(projectRoot) &&
    Boolean(img.localPath) &&
    img.storageScope !== "project" &&
    typeof window.veloom?.files?.promoteToolScreenshotToProject === "function";

  const handlePromote = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!projectRoot || !img.localPath || saving) return;
    setSaving(true);
    try {
      const res = await window.veloom.files.promoteToolScreenshotToProject({
        sourcePath: img.localPath,
        projectRoot,
      });
      setSavedRel(res.relativePath);
    } catch {
      // ignore failure silently; user can retry
    } finally {
      setSaving(false);
    }
  };

  const broken = failed || imgBroken || (!loading && !src);

  return (
    <div className="tl-term-img-item">
      <button
        type="button"
        className="tl-term-img-thumb"
        disabled={broken || loading}
        title={broken ? "截图已清理或无法加载" : "点击查看大图"}
        onClick={() => {
          if (src && !broken) onPreviewImage?.({ src, alt });
        }}
      >
        {loading ? (
          <span className="tl-term-img-placeholder">
            <Loader2 size={14} className="spin" />
            <span>加载截图…</span>
          </span>
        ) : broken || !src ? (
          <span className="tl-term-img-placeholder">
            <ImageOff size={14} />
            <span>截图不可用</span>
          </span>
        ) : (
          <img src={src} alt={alt} loading="lazy" onError={() => setImgBroken(true)} />
        )}
      </button>
      {(canPromote || savedRel) && (
        <div className="tl-term-img-meta">
          {savedRel ? (
            <span className="tl-term-img-saved" title={savedRel}>
              <Check size={11} />
              已存至项目
            </span>
          ) : (
            <button
              type="button"
              className="tl-term-img-save-btn"
              disabled={saving || broken}
              title="将此中间截图保存到项目文件夹（assets/）"
              onClick={(e) => void handlePromote(e)}
            >
              <Download size={11} />
              <span>{saving ? "保存中…" : "存入项目"}</span>
            </button>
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
  if (!images || images.length === 0) return null;
  return (
    <div className="tl-term-images">
      {images.map((img, idx) => {
        const alt = img.alt || `${toolTitle || "工具"} 截图 ${idx + 1}`;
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
  const { src, loading, failed } = useLazyMediaDataUrl(block, projectRoot);
  const [imgBroken, setImgBroken] = useState(false);
  const [savedRel, setSavedRel] = useState<string | null>(
    block.storageScope === "project" ? (block.relativePath ?? null) : null
  );
  const [savedFilePath, setSavedFilePath] = useState<string | null>(
    block.storageScope === "project" ? (block.localPath ?? null) : null
  );
  const alt = block.alt || "AI 返回图片";
  const broken = failed || imgBroken || (!loading && !src);

  return (
    <div className="tl-image-card">
      <button
        type="button"
        className="tl-image-preview-btn"
        disabled={broken || loading}
        title={broken ? "图片无法加载" : "点击查看大图"}
        onClick={() => {
          if (src && !broken) onPreviewImage?.({ src, alt });
        }}
      >
        {loading ? (
          <span className="tl-term-img-placeholder">
            <Loader2 size={15} className="spin" />
            <span>加载图片…</span>
          </span>
        ) : broken || !src ? (
          <span className="tl-term-img-placeholder">
            <ImageOff size={15} />
            <span>图片不可用</span>
          </span>
        ) : (
          <img src={src} alt={alt} onError={() => setImgBroken(true)} />
        )}
      </button>
      <div className="tl-image-actions">
        <span>{savedRel ? `已存入 ${savedRel}` : alt}</span>
        <div className="tl-image-actions-btns">
          {savedRel && savedFilePath && onOpenLocalFile && (
            <button type="button" className="btn-ghost btn-sm" onClick={() => onOpenLocalFile(savedFilePath)}>
              在工作台查看
            </button>
          )}
          {projectRoot && !savedRel && (block.localPath || block.dataBase64) && (
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => {
                if (
                  block.localPath &&
                  typeof window.veloom?.files?.promoteToolScreenshotToProject === "function"
                ) {
                  void window.veloom.files
                    .promoteToolScreenshotToProject({ sourcePath: block.localPath, projectRoot })
                    .then((res) => {
                      setSavedRel(res.relativePath);
                      setSavedFilePath(res.path);
                    })
                    .catch(() => {});
                } else if (block.dataBase64) {
                  const ext = block.mimeType?.includes("jpeg")
                    ? "jpg"
                    : block.mimeType?.includes("webp")
                      ? "webp"
                      : "png";
                  void window.veloom.files
                    .saveImageAsset({
                      projectRoot,
                      fileName: `chat-image-${Date.now()}.${ext}`,
                      mimeType: block.mimeType || "image/png",
                      dataBase64: block.dataBase64,
                    })
                    .then((res) => {
                      setSavedRel(res.relativePath);
                      setSavedFilePath(res.path);
                    })
                    .catch(() => {});
                }
              }}
            >
              <Download size={12} />
              存入项目
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
