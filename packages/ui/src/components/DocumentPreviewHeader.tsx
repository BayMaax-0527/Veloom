import type { FileEntry, SpreadsheetPreviewData } from "@veloom/shared/Types.js";
import {
  FileArchive,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  FolderTree,
  Image as ImageIcon,
  Mail,
  Maximize2,
  Music,
  RefreshCw,
} from "lucide-react";
import type { ReactNode } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import type { EmlPreviewData, ZipArchivePreviewData } from "./ExtraFormatTypes.js";

export function formatPreviewFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatPreviewMediaMeta(opts: {
  entry: FileEntry;
  isImage: boolean;
  isVideo: boolean;
  isAudio: boolean;
  isSheet: boolean;
  isArchive?: boolean;
  isEmail?: boolean;
  imageData: { size: number; mimeType: string } | null;
  spreadsheetData: SpreadsheetPreviewData | null;
  zipData?: ZipArchivePreviewData | null;
  emlData?: EmlPreviewData | null;
}): string | null {
  const {
    entry,
    isImage,
    isVideo,
    isAudio,
    isSheet,
    isArchive,
    isEmail,
    imageData,
    spreadsheetData,
    zipData,
    emlData,
  } = opts;
  if (isImage && imageData) {
    return `${imageData.mimeType.replace(/^image\//, "").toUpperCase()} · ${formatPreviewFileSize(imageData.size)}`;
  }
  if (isVideo) {
    return `${entry.ext.replace(/^\./, "").toUpperCase() || "VIDEO"}${entry.size > 0 ? ` · ${formatPreviewFileSize(entry.size)}` : ""}`;
  }
  if (isAudio) {
    return `${entry.ext.replace(/^\./, "").toUpperCase() || "AUDIO"}${entry.size > 0 ? ` · ${formatPreviewFileSize(entry.size)}` : ""}`;
  }
  if (isSheet && spreadsheetData?.sheets[0]) {
    return `${spreadsheetData.sheets[0].totalRows} × ${spreadsheetData.sheets[0].totalCols}`;
  }
  if (isArchive && zipData) {
    return `ZIP · ${zipData.totalEntries} · ${formatPreviewFileSize(zipData.totalUncompressedBytes)}`;
  }
  if (isEmail && emlData) {
    return emlData.attachments.length > 0 ? `EML · ${emlData.attachments.length}` : "EML";
  }
  return null;
}

export interface DocumentPreviewFileActionsProps {
  entry: FileEntry;
  projectRoot: string;
  dirty: boolean;
  onOpenInSpace?: (filePath: string) => void;
  onOpenFileTree?: () => void;
  onReloadFromDisk: () => Promise<void>;
}

export function DocumentPreviewFileActions({
  entry,
  projectRoot,
  dirty,
  onOpenInSpace,
  onOpenFileTree,
  onReloadFromDisk,
}: DocumentPreviewFileActionsProps) {
  const { t } = useT();
  return (
    <>
      {onOpenInSpace && (
        <button type="button" onClick={() => onOpenInSpace(entry.path)}>
          <Maximize2 size={14} />
          {t("cc.preview.openInSpace")}
        </button>
      )}
      {onOpenFileTree && (
        <button type="button" onClick={onOpenFileTree}>
          <FolderTree size={14} />
          {t("cc.preview.locateInTree")}
        </button>
      )}
      <button
        type="button"
        onClick={() => void getVeloomClient().files.revealInFinder(entry.path, projectRoot)}
      >
        <FolderOpen size={14} />
        {t("cc.preview.revealInFinder")}
      </button>
      <button
        type="button"
        onClick={() => {
          void (async () => {
            if (dirty) {
              const ok = await confirmAction({
                title: t("cc.preview.discardTitle"),
                description: t("cc.preview.discardDesc"),
                confirmLabel: t("cc.preview.discardConfirm"),
                tone: "danger",
              });
              if (!ok) return;
            }
            await onReloadFromDisk();
          })();
        }}
      >
        <RefreshCw size={14} />
        {t("cc.preview.reloadFromDisk")}
      </button>
    </>
  );
}

export interface DocumentPreviewHeaderProps {
  entry: FileEntry;
  isSheet: boolean;
  isVideo: boolean;
  isAudio?: boolean;
  isImage: boolean;
  isArchive?: boolean;
  isEmail?: boolean;
  hasImageData?: boolean;
  loading?: boolean;
  errorText?: string | null;
  mediaMeta: string | null;
  imageZoom?: number;
  setImageZoom?: React.Dispatch<React.SetStateAction<number>>;
  extraToolbarItems?: ToolbarActionItem[];
  fileActions: ReactNode;
}

export function DocumentPreviewHeader({
  entry,
  isSheet,
  isVideo,
  isAudio = false,
  isImage,
  isArchive = false,
  isEmail = false,
  mediaMeta,
  extraToolbarItems,
  fileActions,
}: DocumentPreviewHeaderProps) {
  const { t } = useT();

  return (
    <header className="rp-subtoolbar" role="toolbar" aria-label={t("cc.preview.toolbarAria")}>
      <div className="editor-header-start">
        <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={entry.path}>
          {isSheet ? (
            <FileSpreadsheet size={14} />
          ) : isArchive ? (
            <FileArchive size={14} />
          ) : isEmail ? (
            <Mail size={14} />
          ) : isVideo ? (
            <Film size={14} />
          ) : isAudio ? (
            <Music size={14} />
          ) : isImage ? (
            <ImageIcon size={14} />
          ) : (
            <FileText size={14} />
          )}
          <strong>{entry.name}</strong>
          {mediaMeta && <span className="vl-capsule-count">{mediaMeta}</span>}
        </span>
        {(mediaMeta || entry.ext) && (
          <span className="vl-right-header-meta">
            {isSheet ? (
              <FileSpreadsheet size={13} />
            ) : isArchive ? (
              <FileArchive size={13} />
            ) : isEmail ? (
              <Mail size={13} />
            ) : isVideo ? (
              <Film size={13} />
            ) : isAudio ? (
              <Music size={13} />
            ) : isImage ? (
              <ImageIcon size={13} />
            ) : (
              <FileText size={13} />
            )}
            <span>{mediaMeta || entry.ext.replace(/^\./, "").toUpperCase()}</span>
          </span>
        )}
      </div>
      <div className="rp-subtoolbar-actions">
        <ResponsiveToolbarActions
          items={extraToolbarItems ?? []}
          menuLabel={t("cc.preview.moreFileActions")}
          extraMenuChildren={fileActions}
        />
      </div>
    </header>
  );
}
