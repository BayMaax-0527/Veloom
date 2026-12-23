import type { FileEntry } from "@veloom/shared/Types.js";
import {
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  FolderTree,
  Image as ImageIcon,
  Layers,
  Maximize2,
  RefreshCw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { ReactNode } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";

export function formatPreviewFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface DocumentPreviewFileActionsProps {
  entry: FileEntry;
  projectRoot: string;
  dirty: boolean;
  onOpenInSpace?: (filePath: string) => void;
  onOpenCatalog?: () => void;
  onOpenFileTree?: () => void;
  onReloadFromDisk: () => Promise<void>;
}

export function DocumentPreviewFileActions({
  entry,
  projectRoot,
  dirty,
  onOpenInSpace,
  onOpenCatalog,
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
      {onOpenCatalog && (
        <button type="button" onClick={onOpenCatalog}>
          <Layers size={14} />
          {t("cc.preview.catalog")}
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
  isImage: boolean;
  hasImageData: boolean;
  loading: boolean;
  errorText: string | null;
  mediaMeta: string | null;
  imageZoom: number;
  setImageZoom: React.Dispatch<React.SetStateAction<number>>;
  fileActions: ReactNode;
}

export function DocumentPreviewHeader({
  entry,
  isSheet,
  isVideo,
  isImage,
  hasImageData,
  loading,
  errorText,
  mediaMeta,
  imageZoom,
  setImageZoom,
  fileActions,
}: DocumentPreviewHeaderProps) {
  const { t } = useT();
  const zoomPercent = Math.round(imageZoom * 100);
  const previewToolbarItems: ToolbarActionItem[] =
    isImage && hasImageData && !loading && !errorText
      ? [
          {
            id: "img-zoom",
            label: t("cc.preview.zoomLabel", { percent: zoomPercent }),
            icon: <ZoomIn size={14} />,
            priority: 10,
            control: (
              <div className="vl-capsule-view" role="group" aria-label={t("cc.preview.imageZoomAria")}>
                <button
                  type="button"
                  className="vl-capsule-view-btn"
                  title={t("cc.preview.zoomOut")}
                  aria-label={t("cc.preview.zoomOut")}
                  onClick={() => setImageZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                >
                  <ZoomOut size={13} />
                </button>
                <span className="dp-zoom-label">{zoomPercent}%</span>
                <button
                  type="button"
                  className="vl-capsule-view-btn"
                  title={t("cc.preview.zoomIn")}
                  aria-label={t("cc.preview.zoomIn")}
                  onClick={() => setImageZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
                >
                  <ZoomIn size={13} />
                </button>
              </div>
            ),
            submenu: [
              {
                id: "img-zoom-in",
                label: t("cc.preview.zoomInPercent", { percent: zoomPercent }),
                icon: <ZoomIn size={14} />,
                onSelect: () => setImageZoom((z) => Math.min(4, +(z + 0.25).toFixed(2))),
              },
              {
                id: "img-zoom-out",
                label: t("cc.preview.zoomOut"),
                icon: <ZoomOut size={14} />,
                onSelect: () => setImageZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2))),
              },
              {
                id: "img-zoom-reset",
                label: t("cc.preview.zoomReset"),
                onSelect: () => setImageZoom(1),
              },
            ],
          },
        ]
      : [];

  return (
    <header className="rp-subtoolbar" role="toolbar" aria-label={t("cc.preview.toolbarAria")}>
      <div className="editor-header-start">
        <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={entry.path}>
          {isSheet ? (
            <FileSpreadsheet size={14} />
          ) : isVideo ? (
            <Film size={14} />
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
            ) : isVideo ? (
              <Film size={13} />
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
          items={previewToolbarItems}
          menuLabel={t("cc.preview.moreFileActions")}
          extraMenuChildren={fileActions}
        />
      </div>
    </header>
  );
}
