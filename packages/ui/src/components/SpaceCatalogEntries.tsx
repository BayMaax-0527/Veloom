import { isSpaceInboxRootDir } from "@veloom/shared/SpaceInbox.js";
import type React from "react";
import {
  AppWindow,
  AtSign,
  CheckSquare,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  GitBranch,
  Image as ImageIcon,
  Mail,
  MoreHorizontal,
  Music,
  Presentation,
  Square,
} from "lucide-react";
import { buildLocalMediaUrl, isAudioMediaExt, isVideoMediaExt } from "@veloom/shared/MediaPortals.js";
import type { FileEntry, ProjectRecord } from "@veloom/shared";
import { useT } from "../app/UseLocale.js";
import { isArchiveFileExt, isEmailDocExt, isExtendedImageExt, isHeicMediaExt } from "./ExtraFormatTypes.js";
import type { FileMenuAnchor } from "./FileActionMenu.js";
import styles from "./SpaceCatalogEntries.module.css";
import { classifyFileEntry, formatBytes, formatModifiedTime } from "./SpaceViewHelpers.js";

export interface SpaceCatalogEntriesProps {
  project: ProjectRecord;
  visibleEntries: FileEntry[];
  loading: boolean;
  searchQuery: string;
  isInboxTab: boolean;
  viewMode: "list" | "grid";
  selectionMode: boolean;
  showSelectionChecks: boolean;
  isHoverOnlyChecks: boolean;
  selectedPaths: string[];
  draggingPaths: string[];
  listDropTarget: string | null;
  contextMenuPath: string | null;
  onToggleSelectPath: (filePath: string) => void;
  onOpenEntry: (entry: FileEntry) => void;
  isFileInDetachedWindow?: (filePath: string) => boolean;
  onFocusDetachedEntry?: (entry: FileEntry) => void;
  onAttachEntryToChat?: (entry: FileEntry) => void;
  onSetContextMenu: (menu: { anchor: FileMenuAnchor; entry: FileEntry } | null) => void;
  onStartDrag: (event: React.DragEvent<HTMLElement>, entry: FileEntry) => void;
  onEndDrag: () => void;
  onFolderDragOver: (event: React.DragEvent<HTMLElement>, targetDir: string) => void;
  onFolderDragLeave: (event: React.DragEvent<HTMLElement>, targetDir: string) => void;
  onFolderDrop: (event: React.DragEvent<HTMLElement>, targetDir: string) => void;
}

export function SpaceCatalogEntries({
  project,
  visibleEntries,
  loading,
  searchQuery,
  isInboxTab,
  viewMode,
  selectionMode,
  showSelectionChecks,
  isHoverOnlyChecks,
  selectedPaths,
  draggingPaths,
  listDropTarget,
  contextMenuPath,
  onToggleSelectPath,
  onOpenEntry,
  isFileInDetachedWindow,
  onFocusDetachedEntry,
  onAttachEntryToChat,
  onSetContextMenu,
  onStartDrag,
  onEndDrag,
  onFolderDragOver,
  onFolderDragLeave,
  onFolderDrop,
}: SpaceCatalogEntriesProps) {
  const { t } = useT();

  function renderDetachedBadge(entry: FileEntry, variant: "list" | "grid") {
    if (entry.isDirectory || !isFileInDetachedWindow?.(entry.path)) return null;
    const tooltip = t("sf.catalog.inDetachedWindowTooltip");
    const ariaLabel = t("sf.catalog.focusDetachedWindowAria", { name: entry.name });
    return (
      <button
        type="button"
        className={`${styles.detachedBadge} ${
          variant === "grid" ? styles.detachedBadgeGrid : styles.detachedBadgeList
        }`}
        data-testid="space-file-detached-badge"
        title={tooltip}
        aria-label={ariaLabel}
        onClick={(event) => {
          event.stopPropagation();
          if (onFocusDetachedEntry) onFocusDetachedEntry(entry);
          else onOpenEntry(entry);
        }}
      >
        <AppWindow size={11} className={styles.detachedBadgeIcon} aria-hidden="true" />
        <span className={styles.detachedBadgeLabel}>{t("sf.catalog.inDetachedWindowBadge")}</span>
      </button>
    );
  }

  function renderMoreButton(entry: FileEntry, grid = false) {
    const moreLabel = t("sf.common.itemMoreActions", { name: entry.name });
    return (
      <button
        type="button"
        className={`icon-btn-sm file-row-more${grid ? " space-grid-more" : ""}`}
        title={moreLabel}
        aria-label={moreLabel}
        aria-haspopup="menu"
        aria-expanded={contextMenuPath === entry.path}
        onClick={(event) =>
          onSetContextMenu(
            contextMenuPath === entry.path ? null : { entry, anchor: { trigger: event.currentTarget } }
          )
        }
      >
        <MoreHorizontal size={15} />
      </button>
    );
  }

  function handleContextMenu(event: React.MouseEvent<HTMLElement>, entry: FileEntry) {
    event.preventDefault();
    onSetContextMenu({
      entry,
      anchor: {
        trigger: event.currentTarget.querySelector<HTMLElement>(".file-row-more") ?? event.currentTarget,
        point: { x: event.clientX, y: event.clientY },
      },
    });
  }

  if (loading) {
    return <div className="space-empty">{t("sf.catalog.loadingFiles")}</div>;
  }

  if (visibleEntries.length === 0) {
    return (
      <div className="space-empty">
        {searchQuery
          ? t("sf.catalog.noMatches")
          : isInboxTab
            ? t("sf.catalog.emptyInbox")
            : t("sf.catalog.emptyFolder")}
      </div>
    );
  }

  if (viewMode === "grid") {
    return (
      <div className="space-grid">
        {visibleEntries.map((entry) => {
          const kind = entry.isDirectory ? "folder" : classifyFileEntry(entry);
          const isSelected = selectedPaths.includes(entry.path);
          const isHeic = !entry.isDirectory && isHeicMediaExt(entry.ext);
          const isImg = !entry.isDirectory && isExtendedImageExt(entry.ext) && !isHeic;
          const isVid = !entry.isDirectory && isVideoMediaExt(entry.ext);
          const isAud = !entry.isDirectory && isAudioMediaExt(entry.ext);
          const isArc = !entry.isDirectory && isArchiveFileExt(entry.ext);
          const isEml = !entry.isDirectory && isEmailDocExt(entry.ext);
          const isInboxRoot = isSpaceInboxRootDir(entry);
          const isDragging = draggingPaths.includes(entry.path);
          const isDropTarget = entry.isDirectory && listDropTarget === entry.path;

          return (
            <div
              className={`space-grid-card${isSelected ? " selected" : ""}${
                isDragging ? " is-dragging" : ""
              }${isDropTarget ? " is-drop-target" : ""}`}
              key={entry.path}
              draggable={!isInboxRoot}
              onDragStart={(event) => onStartDrag(event, entry)}
              onDragEnd={onEndDrag}
              onDragOver={entry.isDirectory ? (event) => onFolderDragOver(event, entry.path) : undefined}
              onDragLeave={entry.isDirectory ? (event) => onFolderDragLeave(event, entry.path) : undefined}
              onDrop={entry.isDirectory ? (event) => onFolderDrop(event, entry.path) : undefined}
              onContextMenu={(event) => handleContextMenu(event, entry)}
            >
              {showSelectionChecks && !isInboxRoot && (
                <button
                  type="button"
                  className={`space-grid-check${isHoverOnlyChecks ? " space-drag-check" : ""}`}
                  title={isSelected ? t("sf.catalog.deselect") : t("sf.catalog.selectThis")}
                  aria-label={
                    isSelected
                      ? t("sf.catalog.deselectItem", { name: entry.name })
                      : t("sf.catalog.selectItem", { name: entry.name })
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleSelectPath(entry.path);
                  }}
                >
                  {isSelected ? <CheckSquare size={14} /> : <Square size={14} />}
                </button>
              )}
              <div className={styles.gridThumbWrap}>
                <button
                  type="button"
                  className="space-grid-thumb"
                  title={
                    selectionMode
                      ? isSelected
                        ? t("sf.catalog.deselect")
                        : t("sf.catalog.selectThis")
                      : entry.relativePath
                  }
                  onClick={(event) => {
                    if (selectionMode || (!isInboxRoot && (event.metaKey || event.ctrlKey))) {
                      onToggleSelectPath(entry.path);
                    } else {
                      onOpenEntry(entry);
                    }
                  }}
                >
                  {isImg ? (
                    <img src={buildLocalMediaUrl(project.path, entry.path)} alt={entry.name} loading="lazy" />
                  ) : isHeic ? (
                    <div className="space-grid-glyph">
                      <ImageIcon size={24} />
                      <span>{entry.ext.replace(/^\./, "").toUpperCase()}</span>
                    </div>
                  ) : isVid ? (
                    <div className="space-grid-glyph">
                      <Film size={24} />
                      <span>{entry.ext.replace(/^\./, "").toUpperCase()}</span>
                    </div>
                  ) : isAud ? (
                    <div className="space-grid-glyph">
                      <Music size={24} />
                      <span>{entry.ext.replace(/^\./, "").toUpperCase()}</span>
                    </div>
                  ) : (
                    <div className="space-grid-glyph">
                      {kind === "folder" ? (
                        <Folder size={24} />
                      ) : kind === "mindmap" ? (
                        <GitBranch size={24} />
                      ) : kind === "office" ? (
                        <Presentation size={24} />
                      ) : kind === "spreadsheet" ? (
                        <FileSpreadsheet size={24} />
                      ) : isArc ? (
                        <FileArchive size={24} />
                      ) : isEml ? (
                        <Mail size={24} />
                      ) : (
                        <FileText size={24} />
                      )}
                      <span>
                        {kind === "folder" ? t("sf.common.folder") : entry.ext || t("sf.common.file")}
                      </span>
                    </div>
                  )}
                </button>
                {renderDetachedBadge(entry, "grid")}
              </div>
              {renderMoreButton(entry, true)}
              <div className="space-grid-meta">
                <span className="space-grid-name" title={entry.relativePath}>
                  {entry.name}
                </span>
                <span className="space-grid-sub">
                  {entry.isDirectory ? t("sf.common.folder") : formatBytes(entry.size) || entry.ext}
                  {entry.mtimeMs ? ` · ${formatModifiedTime(entry.mtimeMs)}` : ""}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="space-table">
      <div className="space-table-columns">
        <span>{t("sf.catalog.colName")}</span>
        <span className="space-col-type">{t("sf.catalog.colType")}</span>
        <span className="space-col-time">{t("sf.catalog.colUpdated")}</span>
        <span className="space-col-size">{t("sf.catalog.colSize")}</span>
        <span className="space-col-actions">{t("sf.catalog.colActions")}</span>
      </div>
      {visibleEntries.map((entry) => {
        const kind = entry.isDirectory ? "folder" : classifyFileEntry(entry);
        const isSelected = selectedPaths.includes(entry.path);
        const isInboxRoot = isSpaceInboxRootDir(entry);
        const isDragging = draggingPaths.includes(entry.path);
        const isDropTarget = entry.isDirectory && listDropTarget === entry.path;

        return (
          <div
            className={`space-row${isSelected ? " selected" : ""}${
              isDragging ? " is-dragging" : ""
            }${isDropTarget ? " is-drop-target" : ""}`}
            key={entry.path}
            draggable={!isInboxRoot}
            onDragStart={(event) => onStartDrag(event, entry)}
            onDragEnd={onEndDrag}
            onDragOver={entry.isDirectory ? (event) => onFolderDragOver(event, entry.path) : undefined}
            onDragLeave={entry.isDirectory ? (event) => onFolderDragLeave(event, entry.path) : undefined}
            onDrop={entry.isDirectory ? (event) => onFolderDrop(event, entry.path) : undefined}
            onContextMenu={(event) => handleContextMenu(event, entry)}
          >
            <div className="space-row-cell-name">
              {showSelectionChecks && !isInboxRoot && (
                <button
                  type="button"
                  className={`icon-btn-sm${isHoverOnlyChecks ? " space-drag-check" : ""}`}
                  title={isSelected ? t("sf.catalog.deselect") : t("sf.catalog.selectThis")}
                  aria-label={
                    isSelected
                      ? t("sf.catalog.deselectItem", { name: entry.name })
                      : t("sf.catalog.selectItem", { name: entry.name })
                  }
                  onClick={() => onToggleSelectPath(entry.path)}
                >
                  {isSelected ? <CheckSquare size={14} /> : <Square size={14} />}
                </button>
              )}
              <button
                type="button"
                className="space-row-open"
                onClick={(event) => {
                  if (selectionMode || (!isInboxRoot && (event.metaKey || event.ctrlKey))) {
                    onToggleSelectPath(entry.path);
                  } else {
                    onOpenEntry(entry);
                  }
                }}
              >
                <span className="space-row-icon">
                  {kind === "folder" ? (
                    <Folder size={16} />
                  ) : kind === "mindmap" ? (
                    <GitBranch size={16} />
                  ) : kind === "office" ? (
                    entry.ext === ".pptx" || entry.ext === ".ppt" ? (
                      <Presentation size={16} />
                    ) : (
                      <FileText size={16} />
                    )
                  ) : kind === "spreadsheet" ? (
                    <FileSpreadsheet size={16} />
                  ) : kind === "media" ? (
                    isVideoMediaExt(entry.ext) ? (
                      <Film size={16} />
                    ) : isAudioMediaExt(entry.ext) ? (
                      <Music size={16} />
                    ) : (
                      <ImageIcon size={16} />
                    )
                  ) : isArchiveFileExt(entry.ext) ? (
                    <FileArchive size={16} />
                  ) : isEmailDocExt(entry.ext) ? (
                    <Mail size={16} />
                  ) : (
                    <FileText size={16} />
                  )}
                </span>
                <span className="space-row-titles">
                  <strong className="space-row-name">{entry.name}</strong>
                  {searchQuery && !isInboxTab && entry.relativePath !== entry.name && (
                    <small className="space-row-rel">{entry.relativePath}</small>
                  )}
                </span>
              </button>
              {renderDetachedBadge(entry, "list")}
            </div>
            <span className="space-row-type">
              {kind === "folder"
                ? t("sf.common.folder")
                : kind === "mindmap"
                  ? t("sf.common.mindmap")
                  : kind === "markdown"
                    ? "Markdown"
                    : kind === "office"
                      ? entry.ext === ".pdf"
                        ? "PDF"
                        : entry.ext.startsWith(".ppt")
                          ? "PPT"
                          : "Word"
                      : kind === "spreadsheet"
                        ? t("sf.common.spreadsheet")
                        : kind === "media"
                          ? isVideoMediaExt(entry.ext)
                            ? t("sf.common.video")
                            : isAudioMediaExt(entry.ext)
                              ? t("sf.picker.kind.audio")
                              : t("sf.common.image")
                          : entry.ext || t("sf.common.file")}
            </span>
            <span className="space-row-mtime">{formatModifiedTime(entry.mtimeMs) || "—"}</span>
            <span className="space-row-size">{formatBytes(entry.size) || "—"}</span>

            <div className="space-row-actions">
              {!entry.isDirectory && onAttachEntryToChat && (
                <button
                  type="button"
                  className="icon-btn-sm"
                  title={t("sf.catalog.attachToChat")}
                  aria-label={t("sf.catalog.attachItemToChat", { name: entry.name })}
                  onClick={() => onAttachEntryToChat(entry)}
                >
                  <AtSign size={13} />
                </button>
              )}
              {renderMoreButton(entry)}
            </div>
          </div>
        );
      })}
    </div>
  );
}
