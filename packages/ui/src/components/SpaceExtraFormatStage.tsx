import type { FileEntry, SearchLocation, SpreadsheetPreviewData } from "@veloom/shared";
import { buildLocalMediaUrl, isAudioMediaExt, isVideoMediaExt } from "@veloom/shared/MediaPortals.js";
import {
  AlertTriangle,
  ArrowLeft,
  ExternalLink,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  Mail,
  Music,
  Sparkles,
} from "lucide-react";
import type React from "react";
import { useEffect, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { ArchivePreviewStage } from "./ArchivePreviewStage.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { EmlPreviewStage } from "./EmlPreviewStage.js";
import styles from "./ExtraFormatPreview.module.css";
import {
  isArchiveFileExt,
  isEmailDocExt,
  isExtendedImageExt,
  isHeicMediaExt,
  readImageDataUrlSafe,
} from "./ExtraFormatTypes.js";
import { ImageZoomStage } from "./ImageZoomStage.js";
import { MediaPreviewStage } from "./MediaPreviewStage.js";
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
  const isEmail = isEmailDocExt(openFile.ext);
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
          ) : isEmail ? (
            <Mail size={14} />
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
          {(kind === "media" || isArchive || isEmail) && (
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
  onChangeMediaZoom: React.Dispatch<React.SetStateAction<number>>;
  onRefreshFiles: () => Promise<void>;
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
  onChangeMediaZoom,
  onRefreshFiles,
  onAskAiInChat,
}: SpaceExtraFormatStageProps) {
  const { t } = useT();
  const isArchive = isArchiveFileExt(openFile.ext);
  const isEmail = isEmailDocExt(openFile.ext);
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

  if (isEmail) {
    return (
      <EmlPreviewStage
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
          <span className="vl-viewer-statusbar-right">
            {isImage
              ? t("sf.stage.mediaReadOnly", { pct: Math.round(mediaZoom * 100) })
              : t("sf.common.readOnlyPreview")}
          </span>
        </footer>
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
