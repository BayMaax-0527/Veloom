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
  return (
    <>
      {onOpenInSpace && (
        <button type="button" onClick={() => onOpenInSpace(entry.path)}>
          <Maximize2 size={14} />
          在空间打开
        </button>
      )}
      {onOpenCatalog && (
        <button type="button" onClick={onOpenCatalog}>
          <Layers size={14} />
          项目内容索引
        </button>
      )}
      {onOpenFileTree && (
        <button type="button" onClick={onOpenFileTree}>
          <FolderTree size={14} />
          在文件树中定位
        </button>
      )}
      <button
        type="button"
        onClick={() => void getVeloomClient().files.revealInFinder(entry.path, projectRoot)}
      >
        <FolderOpen size={14} />
        在访达中显示
      </button>
      <button
        type="button"
        onClick={() => {
          void (async () => {
            if (dirty) {
              const ok = await confirmAction({
                title: "放弃未保存修改？",
                description: "从磁盘重新读取将覆盖当前未保存内容，确定继续吗？",
                confirmLabel: "放弃并重新读取",
                tone: "danger",
              });
              if (!ok) return;
            }
            await onReloadFromDisk();
          })();
        }}
      >
        <RefreshCw size={14} />
        从磁盘重新读取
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
  const previewToolbarItems: ToolbarActionItem[] =
    isImage && hasImageData && !loading && !errorText
      ? [
          {
            id: "img-zoom",
            label: `缩放 (${Math.round(imageZoom * 100)}%)`,
            icon: <ZoomIn size={14} />,
            priority: 10,
            control: (
              <div className="vl-capsule-view" role="group" aria-label="图片缩放">
                <button
                  type="button"
                  className="vl-capsule-view-btn"
                  title="缩小"
                  aria-label="缩小"
                  onClick={() => setImageZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                >
                  <ZoomOut size={13} />
                </button>
                <span className="dp-zoom-label">{Math.round(imageZoom * 100)}%</span>
                <button
                  type="button"
                  className="vl-capsule-view-btn"
                  title="放大"
                  aria-label="放大"
                  onClick={() => setImageZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
                >
                  <ZoomIn size={13} />
                </button>
              </div>
            ),
            submenu: [
              {
                id: "img-zoom-in",
                label: `放大 (${Math.round(imageZoom * 100)}%)`,
                icon: <ZoomIn size={14} />,
                onSelect: () => setImageZoom((z) => Math.min(4, +(z + 0.25).toFixed(2))),
              },
              {
                id: "img-zoom-out",
                label: "缩小",
                icon: <ZoomOut size={14} />,
                onSelect: () => setImageZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2))),
              },
              {
                id: "img-zoom-reset",
                label: "重置为 100%",
                onSelect: () => setImageZoom(1),
              },
            ],
          },
        ]
      : [];

  return (
    <header className="rp-subtoolbar" role="toolbar" aria-label="文件预览操作">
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
      </div>
      <div className="rp-subtoolbar-actions">
        <ResponsiveToolbarActions
          items={previewToolbarItems}
          menuLabel="更多文件操作"
          extraMenuChildren={fileActions}
        />
      </div>
    </header>
  );
}
