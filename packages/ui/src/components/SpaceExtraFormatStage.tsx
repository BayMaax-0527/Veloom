import type { FileEntry, SearchLocation, SpreadsheetPreviewData } from "@veloom/shared";
import { buildLocalMediaUrl, isAudioMediaExt, isVideoMediaExt } from "@veloom/shared/MediaPortals.js";
import {
  AlertTriangle,
  ArrowLeft,
  ExternalLink,
  EyeOff,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  Music,
  Sparkles,
} from "lucide-react";
import type React from "react";
import { useEffect, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { ArchivePreviewStage } from "./ArchivePreviewStage.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import styles from "./ExtraFormatPreview.module.css";
import {
  isArchiveFileExt,
  isExtendedImageExt,
  isHeicMediaExt,
  readImageDataUrlSafe,
} from "./ExtraFormatTypes.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { ImageAnnotateLightbox } from "./ImageAnnotateLightbox.js";
import type { RasterizedImageResult } from "./ImageAnnotateTypes.js";
import { ImageZoomStage } from "./ImageZoomStage.js";
import { MediaPreviewStage } from "./MediaPreviewStage.js";
import stageStyles from "./SpaceExtraFormatStage.module.css";
import { formatBytes, type SpaceAskAiHandler, type SpaceFileCategory } from "./SpaceViewHelpers.js";

export interface SpaceExtraFormatToolbarProps {
  active: boolean;
  openFile: FileEntry;
  kind: SpaceFileCategory;
  spreadsheetData: SpreadsheetPreviewData | null;
  extraToolbarItems?: ToolbarActionItem[];
  fileActions: React.ReactNode;
  onReturnToDirectory: () => void;
  onAskHere: () => void;
}

export function SpaceExtraFormatToolbar({
  active,
  openFile,
  kind,
  spreadsheetData,
  extraToolbarItems,
  fileActions,
  onReturnToDirectory,
  onAskHere,
}: SpaceExtraFormatToolbarProps) {
  const { t } = useT();
  const isArchive = isArchiveFileExt(openFile.ext);
  const spaceViewerItems: ToolbarActionItem[] = [
    ...(extraToolbarItems ?? []),
    {
      id: "ask-here",
      label: t("sf.common.askHere"),
      icon: <Sparkles size={14} />,
      display: "pill",
      priority: 10,
      onSelect: onAskHere,
    },
  ];
  return (
    <div className="vl-catalog-toolbar file-view-toolbar" key={String(active)}>
      <div className="vl-catalog-start">
        <button
          type="button"
          className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
          title={t("sf.common.backToFiles")}
          aria-label={t("sf.common.backToFiles")}
          onClick={onReturnToDirectory}
        >
          <ArrowLeft size={15} />
        </button>
        <div className="vl-capsule-pill vl-capsule-identity editor-identity" title={openFile.relativePath}>
          {kind === "spreadsheet" ? (
            <FileSpreadsheet size={14} />
          ) : isArchive ? (
            <FileArchive size={14} />
          ) : kind === "media" ? (
            isVideoMediaExt(openFile.ext) ? (
              <Film size={14} />
            ) : isAudioMediaExt(openFile.ext) ? (
              <Music size={14} />
            ) : (
              <ImageIcon size={14} />
            )
          ) : (
            <FileText size={14} />
          )}
          <strong className="vl-capsule-title">{openFile.name}</strong>
          {(kind === "media" || isArchive) && (
            <span className="vl-capsule-count">
              {openFile.ext.replace(/^\./, "").toUpperCase()}
              {openFile.size > 0 ? ` · ${formatBytes(openFile.size)}` : ""}
            </span>
          )}
          {kind === "spreadsheet" && spreadsheetData?.sheets[0] && (
            <span className="vl-capsule-count">
              {spreadsheetData.sheets[0].totalRows} × {spreadsheetData.sheets[0].totalCols}
            </span>
          )}
        </div>
      </div>
      <div className="vl-catalog-actions">
        <ResponsiveToolbarActions
          items={spaceViewerItems}
          menuLabel={t("sf.stage.moreFileActions")}
          extraMenuChildren={fileActions}
        />
      </div>
    </div>
  );
}

export interface SpaceExtraFormatStageProps {
  projectRoot: string;
  openFile: FileEntry;
  isSvg: boolean;
  isMedia: boolean;
  mediaZoom: number;
  location?: SearchLocation;
  effectiveLineSeq?: number;
  annotateOpen?: boolean;
  onAnnotateOpenChange?: (open: boolean) => void;
  onChangeMediaZoom: React.Dispatch<React.SetStateAction<number>>;
  onRefreshFiles: () => Promise<void>;
  onStatusMessage?: (message: string | null) => void;
  onAskAiInChat: SpaceAskAiHandler;
}

export function SpaceExtraFormatStage({
  projectRoot,
  openFile,
  isSvg,
  isMedia,
  mediaZoom,
  location,
  effectiveLineSeq,
  annotateOpen,
  onAnnotateOpenChange,
  onChangeMediaZoom,
  onRefreshFiles,
  onStatusMessage,
  onAskAiInChat,
}: SpaceExtraFormatStageProps) {
  const { t } = useT();
  const [localAnnotateOpen, setLocalAnnotateOpen] = useState(false);
  const isAnnotateOpen = annotateOpen ?? localAnnotateOpen;
  const setAnnotateOpen = onAnnotateOpenChange ?? setLocalAnnotateOpen;
  const isArchive = isArchiveFileExt(openFile.ext);
  const isHeic = isHeicMediaExt(openFile.ext);
  const isImage = !isSvg && isExtendedImageExt(openFile.ext);

  const heicKey = `${projectRoot}::${openFile.path}`;
  const [heicState, setHeicState] = useState<{
    key: string;
    image: { dataUrl: string; size: number; mimeType: string } | null;
    error: string | null;
  } | null>(null);

  const activeHeic = heicState?.key === heicKey ? heicState : null;
  const heicLoading = isHeic && activeHeic === null;
  const heicImage = activeHeic?.image ?? null;
  const heicError = activeHeic?.error ?? null;

  useEffect(() => {
    if (!isHeic) return;
    let cancelled = false;
    const reqKey = heicKey;
    void readImageDataUrlSafe(openFile.path, projectRoot)
      .then((res) => {
        if (!cancelled) setHeicState({ key: reqKey, image: res, error: null });
      })
      .catch((err) => {
        if (!cancelled) {
          setHeicState({
            key: reqKey,
            image: null,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [heicKey, isHeic, openFile.path, projectRoot]);

  if (isArchive) {
    return (
      <ArchivePreviewStage
        filePath={openFile.path}
        projectRoot={projectRoot}
        fileName={openFile.name}
        onRefreshFiles={onRefreshFiles}
      />
    );
  }

  if (isMedia && !isSvg) {
    if (isVideoMediaExt(openFile.ext) || isAudioMediaExt(openFile.ext)) {
      return (
        <MediaPreviewStage
          kind={isVideoMediaExt(openFile.ext) ? "video" : "audio"}
          projectRoot={projectRoot}
          filePath={openFile.path}
          fileName={openFile.name}
          statusLeft={`${openFile.ext.replace(/^\./, "").toUpperCase()}${openFile.size > 0 ? ` · ${formatBytes(openFile.size)}` : ""}`}
          statusRight={t("sf.common.readOnlyPreview")}
          seekToSeconds={location?.kind === "audio" ? location.seconds : undefined}
          seekSeq={effectiveLineSeq}
        />
      );
    }

    if (isHeic) {
      if (heicLoading) {
        return (
          <div className={styles.stageRoot}>
            <div className={styles.stateBox} role="status">
              <Loader2 size={18} className="spin" aria-hidden="true" />
              <span>{t("sf.heic.loading")}</span>
            </div>
          </div>
        );
      }
      if (heicError || !heicImage) {
        return (
          <div className={styles.stageRoot}>
            <div className={styles.stateBox} role="alert">
              <AlertTriangle size={20} aria-hidden="true" />
              <span>{t("sf.heic.loadFailed", { message: heicError || openFile.name })}</span>
            </div>
          </div>
        );
      }
    }

    const imageSrc = isHeic ? heicImage!.dataUrl : buildLocalMediaUrl(projectRoot, openFile.path);
    const metaSize = isHeic && heicImage ? heicImage.size : openFile.size;
    const imageMime = isHeic && heicImage ? heicImage.mimeType : "image/png";

    const handleSaveAnnotatedImage = async (result: RasterizedImageResult) => {
      const saveImageAsset = getVeloomClient()?.files?.saveImageAsset;
      if (typeof saveImageAsset !== "function") {
        onStatusMessage?.(t("cm.annotate.saveFailed"));
        return;
      }
      const extMatch = result.mimeType.includes("jpeg")
        ? ".jpg"
        : result.mimeType.includes("webp")
          ? ".webp"
          : ".png";
      const stem = openFile.name.replace(/\.[^.]+$/, "") || "image";
      try {
        const saved = await saveImageAsset({
          projectRoot,
          fileName: `${stem}-annotated${extMatch}`,
          mimeType: result.mimeType,
          dataBase64: result.dataUrl,
          documentPath: openFile.path,
        });
        await onRefreshFiles();
        pushFloatingToast(t("mr.source.imageSavedTo", { path: saved.relativePath }), { tone: "success" });
      } catch (err) {
        onStatusMessage?.(err instanceof Error ? err.message : t("cm.annotate.saveFailed"));
      }
    };

    return (
      <div className="dp-image-view">
        <ImageZoomStage
          src={imageSrc}
          alt={openFile.name}
          zoom={mediaZoom}
          onZoomChange={onChangeMediaZoom}
        />
        <footer className="vl-viewer-statusbar">
          <span className="vl-viewer-statusbar-left">
            {openFile.ext.replace(/^\./, "").toUpperCase()}
            {metaSize > 0 ? ` · ${formatBytes(metaSize)}` : ""}
          </span>
          <span className={`vl-viewer-statusbar-right ${stageStyles.statusActions}`}>
            {isImage && annotateOpen === undefined && (
              <button
                type="button"
                className="vl-modal-text-btn"
                data-testid="space-image-annotate-btn"
                onClick={() => setAnnotateOpen(true)}
              >
                <EyeOff size={12} aria-hidden="true" />
                <span>{t("cm.annotate.toolRedact")}</span>
              </button>
            )}
            <span>
              {isImage
                ? t("sf.stage.mediaReadOnly", { pct: Math.round(mediaZoom * 100) })
                : t("sf.common.readOnlyPreview")}
            </span>
          </span>
        </footer>
        {isImage && isAnnotateOpen && (
          <ImageAnnotateLightbox
            src={imageSrc}
            alt={openFile.name}
            mode="compose"
            mimeType={imageMime}
            onClose={() => setAnnotateOpen(false)}
            onSaveComposeEdit={(result) => {
              void handleSaveAnnotatedImage(result);
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="dp-image-view">
      <div className="space-binary-placeholder">
        <FileText size={28} className={styles.mutedIcon} aria-hidden="true" />
        <div>
          <strong>{openFile.name}</strong>
          <p>{t("sf.stage.binaryUnsupported", { ext: openFile.ext || t("sf.stage.binaryKind") })}</p>
        </div>
        <div className={styles.binaryActions}>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => void getVeloomClient().files.revealInFinder(openFile.path, projectRoot)}
          >
            <ExternalLink size={13} />
            {t("sf.common.showInFinder")}
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() =>
              onAskAiInChat(t("sf.stage.binaryAskPrompt", { path: openFile.relativePath }), openFile.path)
            }
          >
            <Sparkles size={13} />
            {t("sf.common.askHere")}
          </button>
        </div>
      </div>
      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <FileText size={12} />
          <span>
            {openFile.ext ? openFile.ext.replace(/^\./, "").toUpperCase() : t("sf.stage.binaryFile")}
            {openFile.size > 0 ? ` · ${formatBytes(openFile.size)}` : ""}
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">{t("sf.stage.externalOpen")}</span>
      </footer>
    </div>
  );
}
