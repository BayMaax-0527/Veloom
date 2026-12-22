import { SelectionPreview, MovePreview, type SpaceSelection } from "./SpaceSelection.js";
import { useT } from "../app/UseLocale.js";
import type React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  ArrowDownUp,
  ArrowLeft,
  AtSign,
  CheckSquare,
  ChevronDown,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Image as ImageIcon,
  LayoutGrid,
  List,
  MoreHorizontal,
  Pencil,
  Plus,
  Presentation,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Table2,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { buildLocalMediaUrl, isImageMediaExt, isVideoMediaExt } from "../../../shared/src/MediaPortals.js";
import type { BatchOfficeActionKind, FileEntry, ProjectRecord } from "../../../shared/src/Types.js";
import { FileActionMenu, FileMenuButton, type FileMenuAnchor, type FileMenuItem } from "./FileActionMenu.js";
import {
  classifyFileEntry,
  formatBytes,
  formatModifiedTime,
  SPACE_CATEGORY_TITLES,
  SPACE_FILTER_ITEMS,
  SPACE_SORT_LABELS,
  type SpaceCategory,
} from "./SpaceViewHelpers.js";
import { ViewFilterStrip, type ViewFilterItem } from "./ViewFilterStrip.js";

interface SpaceViewCatalogProps {
  project: ProjectRecord;
  projects: ProjectRecord[];
  category: SpaceCategory;
  categoryCounts?: Record<SpaceCategory, number>;
  onSelectCategory?: (category: SpaceCategory) => void;
  active: boolean;
  currentDir: string | null;
  breadcrumbs: Array<{ label: string; path: string }>;
  visibleEntries: FileEntry[];
  projectDirs: string[];
  loading: boolean;
  searchQuery: string;
  sortBy: "name" | "mtime" | "size";
  sortDir: "asc" | "desc";
  viewMode: "list" | "grid";
  showHidden: boolean;
  selectionMode: boolean;
  selection: SpaceSelection;
  statusMessage: string | null;
  contextMenu: { anchor: FileMenuAnchor; entry: FileEntry } | null;
  moveTargets: string[] | null;
  moveDestination: string;
  moving: boolean;
  createModal: "markdown" | "mindmap" | "folder" | null;
  createName: string;
  renameTarget: FileEntry | null;
  renameValue: string;
  onChangeSearchQuery: (value: string) => void;
  onChangeViewMode: (mode: "list" | "grid") => void;
  onChangeSort: (key: "name" | "mtime" | "size") => void;
  onToggleSelectionMode: () => void;
  onExitSelectionMode: () => void;
  onToggleShowHidden: () => void;
  onRefreshFiles: () => void;
  onSelectProject: (projectId: string) => void;
  onPickProject: () => void;
  onNavigateParent: (targetPath: string) => void;
  onOpenEntry: (entry: FileEntry) => void;
  onToggleSelectPath: (filePath: string) => void;
  onSelectAllOrNone: () => void;
  onOpenCreateModal: (kind: "markdown" | "mindmap" | "folder") => void;
  onCloseCreateModal: () => void;
  onChangeCreateName: (value: string) => void;
  onSubmitCreate: () => void;
  onImport: () => void;
  onOpenRename: (entry: FileEntry) => void;
  onCloseRename: () => void;
  onChangeRenameValue: (value: string) => void;
  onSubmitRename: () => void;
  onOpenMoveDialog: (paths: string[]) => void;
  onCloseMoveDialog: () => void;
  onChangeMoveDestination: (dir: string) => void;
  onConfirmMove: () => void;
  onDuplicate: (entry: FileEntry) => void;
  onDelete: (entry: FileEntry) => void;
  onBatchDelete: () => void;
  onBatchOfficeAction: (action: BatchOfficeActionKind) => void;
  onConvertEntryToOffice: (entry: FileEntry, format: "docx" | "pptx") => void;
  onSetContextMenu: (menu: { anchor: FileMenuAnchor; entry: FileEntry } | null) => void;
  onAttachEntryToChat?: (entry: FileEntry) => void;
}

export function SpaceViewCatalog({
  project,
  projects,
  category,
  categoryCounts,
  onSelectCategory,
  active,
  currentDir,
  breadcrumbs,
  visibleEntries,
  projectDirs,
  loading,
  searchQuery,
  sortBy,
  sortDir,
  viewMode,
  showHidden,
  selectionMode,
  selection,
  statusMessage,
  contextMenu,
  moveTargets,
  moveDestination,
  moving,
  createModal,
  createName,
  renameTarget,
  renameValue,
  onChangeSearchQuery,
  onChangeViewMode,
  onChangeSort,
  onToggleSelectionMode,
  onExitSelectionMode,
  onToggleShowHidden,
  onRefreshFiles,
  onSelectProject,
  onPickProject,
  onNavigateParent,
  onOpenEntry,
  onToggleSelectPath,
  onSelectAllOrNone,
  onOpenCreateModal,
  onCloseCreateModal,
  onChangeCreateName,
  onSubmitCreate,
  onImport,
  onOpenRename,
  onCloseRename,
  onChangeRenameValue,
  onSubmitRename,
  onOpenMoveDialog,
  onCloseMoveDialog,
  onChangeMoveDestination,
  onConfirmMove,
  onDuplicate,
  onDelete,
  onBatchDelete,
  onBatchOfficeAction,
  onConvertEntryToOffice,
  onSetContextMenu,
  onAttachEntryToChat,
}: SpaceViewCatalogProps) {
  const { t } = useT();
  const selectedPaths = selection.paths;
  const createItems: FileMenuItem[] = [
    ...(["markdown", "mindmap", "folder"] as const).map((kind) => ({
      label:
        kind === "markdown"
          ? t("sf.common.newMarkdown")
          : kind === "mindmap"
            ? t("sf.common.newMindmap")
            : t("sf.common.newFolder"),
      icon:
        kind === "markdown" ? (
          <FilePlus2 size={14} />
        ) : kind === "mindmap" ? (
          <GitBranch size={14} />
        ) : (
          <FolderPlus size={14} />
        ),
      run: () => onOpenCreateModal(kind),
    })),
    null,
    { label: t("sf.common.importLocalFiles"), icon: <Upload size={14} />, run: onImport },
  ];

  const viewOptions: FileMenuItem[] = [
    ...(["name", "mtime", "size"] as const).map((key) => ({
      label:
        sortBy === key
          ? t("sf.catalog.sortByDir", {
              field: SPACE_SORT_LABELS[key],
              dir: sortDir === "asc" ? t("sf.catalog.sortAsc") : t("sf.catalog.sortDesc"),
            })
          : t("sf.catalog.sortBy", { field: SPACE_SORT_LABELS[key] }),
      icon: <ArrowDownUp size={14} />,
      checked: sortBy === key,
      run: () => onChangeSort(key),
    })),
    null,
    {
      label: t("sf.catalog.batchSelect"),
      icon: <CheckSquare size={14} />,
      checked: selectionMode,
      run: onToggleSelectionMode,
    },
    {
      label: t("sf.common.showHiddenFiles"),
      icon: showHidden ? <Eye size={14} /> : <EyeOff size={14} />,
      checked: showHidden,
      run: onToggleShowHidden,
    },
    { label: t("sf.catalog.refreshDir"), icon: <RefreshCw size={14} />, run: onRefreshFiles },
  ];

  const catalogRoot = project.path;
  const folderMenuItems: FileMenuItem[] = [
    ...projects.map((p) => ({
      label: p.name,
      subtitle: p.path,
      icon: <Folder size={14} />,
      checked: p.id === project.id,
      run: () => {
        if (p.id !== project.id) onSelectProject(p.id);
      },
    })),
    ...(projects.length > 0 ? [null] : []),
    {
      label: t("sf.catalog.openOtherFolder"),
      icon: <FolderPlus size={14} />,
      run: onPickProject,
    },
    {
      label: t("sf.catalog.revealCurrentDir"),
      icon: <ExternalLink size={14} />,
      run: () => void window.veloom.files.revealInFinder(currentDir ?? catalogRoot, catalogRoot),
    },
  ];
  function entryActions(entry: FileEntry): FileMenuItem[] {
    const isMarkdownLike = !entry.isDirectory && /\.(?:md|markdown|txt)$/i.test(entry.ext || entry.name);
    return [
      {
        label: entry.isDirectory ? t("sf.catalog.openFolder") : t("sf.catalog.openFile"),
        icon: <FolderOpen size={14} />,
        run: () => onOpenEntry(entry),
      },
      ...(!entry.isDirectory && onAttachEntryToChat
        ? [
            {
              label: t("sf.catalog.attachToChat"),
              icon: <AtSign size={14} />,
              run: () => onAttachEntryToChat(entry),
            },
          ]
        : []),
      ...(isMarkdownLike
        ? [
            null,
            {
              label: t("sf.catalog.generateDocx"),
              icon: <FileText size={14} />,
              run: () => onConvertEntryToOffice(entry, "docx"),
            },
            {
              label: t("sf.catalog.generatePptx"),
              icon: <Presentation size={14} />,
              run: () => onConvertEntryToOffice(entry, "pptx"),
            },
          ]
        : []),
      null,
      { label: t("sf.common.rename"), icon: <Pencil size={14} />, run: () => onOpenRename(entry) },
      {
        label: t("sf.catalog.moveToDir"),
        icon: <FolderInput size={14} />,
        run: () => onOpenMoveDialog([entry.path]),
      },
      { label: t("sf.catalog.duplicate"), icon: <Copy size={14} />, run: () => onDuplicate(entry) },
      {
        label: t("sf.common.showInFinder"),
        icon: <ExternalLink size={14} />,
        run: () => void window.veloom.files.revealInFinder(entry.path, catalogRoot),
      },
      null,
      {
        label: t("sf.common.moveToTrash"),
        icon: <Trash2 size={14} />,
        danger: true,
        run: () => onDelete(entry),
      },
    ];
  }

  function entryMore(entry: FileEntry, grid = false) {
    const moreLabel = t("sf.common.itemMoreActions", { name: entry.name });
    return (
      <button
        type="button"
        className={`icon-btn-sm file-row-more${grid ? " space-grid-more" : ""}`}
        title={moreLabel}
        aria-label={moreLabel}
        aria-haspopup="menu"
        aria-expanded={contextMenu?.entry.path === entry.path}
        onClick={(event) =>
          onSetContextMenu(
            contextMenu?.entry.path === entry.path
              ? null
              : { entry, anchor: { trigger: event.currentTarget } }
          )
        }
      >
        <MoreHorizontal size={15} />
      </button>
    );
  }

  function entryContext(event: React.MouseEvent<HTMLElement>, entry: FileEntry) {
    event.preventDefault();
    onSetContextMenu({
      entry,
      anchor: {
        trigger: event.currentTarget.querySelector<HTMLElement>(".file-row-more") ?? event.currentTarget,
        point: { x: event.clientX, y: event.clientY },
      },
    });
  }

  const folder = category === "all" && breadcrumbs.length > 1 ? breadcrumbs[breadcrumbs.length - 1] : null;

  return (
    <div className="space-page vl-management-page file-catalog">
      <div
        className="vl-catalog-toolbar"
        role="toolbar"
        aria-label={t("sf.catalog.toolbarAria")}
        key={String(active)}
      >
        <div className="vl-catalog-start">
          {folder && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={t("sf.catalog.parentFolder")}
              aria-label={t("sf.catalog.parentFolder")}
              onClick={() => onNavigateParent(breadcrumbs[breadcrumbs.length - 2].path)}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <FileMenuButton
            label={t("sf.catalog.switchFolderLabel")}
            title={t("sf.catalog.currentFolderTitle", { path: folder?.path ?? project.path })}
            className="vl-capsule-pill vl-capsule-neutral vl-space-folder-trigger"
            items={folderMenuItems}
          >
            <FolderOpen size={14} />
            <span className="vl-space-folder-name">{folder?.label ?? project.name}</span>
            <ChevronDown size={13} />
          </FileMenuButton>
          {onSelectCategory && (
            <ViewFilterStrip
              ariaLabel={t("sf.catalog.categoryAria")}
              items={SPACE_FILTER_ITEMS.map<ViewFilterItem>(({ id, label }) => ({
                id,
                label,
                title: SPACE_CATEGORY_TITLES[id],
                count: categoryCounts?.[id],
                active: category === id,
                onSelect: () => onSelectCategory(id),
              }))}
            />
          )}
        </div>

        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              placeholder={t("sf.catalog.searchPlaceholder")}
              aria-label={t("sf.catalog.searchPlaceholder")}
              value={searchQuery}
              onChange={(event) => onChangeSearchQuery(event.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title={t("sf.common.clearSearch")}
                aria-label={t("sf.common.clearSearch")}
                onClick={() => onChangeSearchQuery("")}
              >
                <X size={13} />
              </button>
            )}
          </div>
          <ViewFilterStrip
            ariaLabel={t("sf.common.viewMode")}
            groupKey="space-view-mode"
            items={[
              {
                id: "list",
                title: t("sf.catalog.listView"),
                icon: List,
                active: viewMode === "list",
                onSelect: () => onChangeViewMode("list"),
              },
              {
                id: "grid",
                title: t("sf.catalog.gridView"),
                icon: LayoutGrid,
                active: viewMode === "grid",
                onSelect: () => onChangeViewMode("grid"),
              },
            ]}
          />
          <FileMenuButton
            label={t("sf.catalog.moreDirActions")}
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            items={viewOptions}
          />
          <FileMenuButton
            label={t("sf.common.create")}
            className="vl-capsule-pill vl-capsule-primary"
            items={createItems}
          >
            <Plus size={15} />
            <span>{t("sf.common.create")}</span>
            <ChevronDown size={13} />
          </FileMenuButton>
        </div>
      </div>

      {selectionMode &&
        (() => {
          const selectedFileCount = selection.files.length;
          return (
            <div className="space-batch-bar" role="group" aria-label={t("sf.catalog.batchBarAria")}>
              <SelectionPreview selection={selection} />
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                disabled={!visibleEntries.length}
                onClick={onSelectAllOrNone}
              >
                {selection.allVisible ? t("sf.catalog.deselectAllVisible") : t("sf.catalog.selectAllVisible")}
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-accent"
                disabled={selectedFileCount < 2}
                title={selectedFileCount < 2 ? t("sf.catalog.compareNeedTwo") : t("sf.catalog.compareTitle")}
                onClick={() => onBatchOfficeAction("compare_table")}
              >
                <Table2 size={13} />
                {t("sf.catalog.compareLabel")}
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-accent"
                disabled={selectedFileCount < 2}
                title={
                  selectedFileCount < 2 ? t("sf.catalog.diffRiskNeedTwo") : t("sf.catalog.diffRiskTitle")
                }
                onClick={() => onBatchOfficeAction("diff_risk")}
              >
                <Sparkles size={13} />
                {t("sf.catalog.diffRiskLabel")}
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-accent"
                disabled={selectedFileCount < 1}
                title={t("sf.catalog.summarizeDeckTitle")}
                onClick={() => onBatchOfficeAction("summarize_deck")}
              >
                <Presentation size={13} />
                {t("sf.catalog.summarizeDeckLabel")}
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-accent"
                disabled={selectedFileCount < 1}
                title={t("sf.catalog.draftDocTitle")}
                onClick={() => onBatchOfficeAction("draft_document")}
              >
                <FileText size={13} />
                {t("sf.catalog.draftDocLabel")}
              </button>
              <span className="space-batch-divider" aria-hidden="true" />
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                disabled={!selectedPaths.length}
                onClick={() => onOpenMoveDialog(selectedPaths)}
              >
                <FolderInput size={13} />
                {t("sf.common.move")}
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                disabled={!selectedPaths.length}
                onClick={onBatchDelete}
              >
                <Trash2 size={13} />
                {t("sf.common.trash")}
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                onClick={onExitSelectionMode}
              >
                {t("sf.common.done")}
              </button>
            </div>
          );
        })()}

      <div className="space-list-scroll">
        {loading ? (
          <div className="space-empty">{t("sf.catalog.loadingFiles")}</div>
        ) : visibleEntries.length === 0 ? (
          <div className="space-empty">
            {searchQuery ? t("sf.catalog.noMatches") : t("sf.catalog.emptyCategory")}
          </div>
        ) : viewMode === "grid" ? (
          <div className="space-grid">
            {visibleEntries.map((entry) => {
              const kind = entry.isDirectory ? "folder" : classifyFileEntry(entry);
              const isSelected = selectedPaths.includes(entry.path);
              const isImg = !entry.isDirectory && isImageMediaExt(entry.ext);
              const isVid = !entry.isDirectory && isVideoMediaExt(entry.ext);
              return (
                <div
                  className={`space-grid-card ${isSelected ? "selected" : ""}`}
                  key={entry.path}
                  onContextMenu={(event) => entryContext(event, entry)}
                >
                  {selectionMode && (
                    <button
                      type="button"
                      className="space-grid-check"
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
                    onClick={() => (selectionMode ? onToggleSelectPath(entry.path) : onOpenEntry(entry))}
                  >
                    {isImg ? (
                      <img
                        src={buildLocalMediaUrl(project.path, entry.path)}
                        alt={entry.name}
                        loading="lazy"
                      />
                    ) : isVid ? (
                      <div className="space-grid-glyph">
                        <Film size={24} />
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
                        ) : (
                          <FileText size={24} />
                        )}
                        <span>
                          {kind === "folder" ? t("sf.common.folder") : entry.ext || t("sf.common.file")}
                        </span>
                      </div>
                    )}
                  </button>
                  {entryMore(entry, true)}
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
        ) : (
          <div className="space-table">
            <div className="space-table-columns" role="row">
              <span>{t("sf.catalog.colName")}</span>
              <span className="space-col-type">{t("sf.catalog.colType")}</span>
              <span className="space-col-time">{t("sf.catalog.colUpdated")}</span>
              <span className="space-col-size">{t("sf.catalog.colSize")}</span>
              <span className="space-col-actions">{t("sf.catalog.colActions")}</span>
            </div>
            {visibleEntries.map((entry) => {
              const kind = entry.isDirectory ? "folder" : classifyFileEntry(entry);
              const isSelected = selectedPaths.includes(entry.path);
              return (
                <div
                  className={`space-row ${isSelected ? "selected" : ""}`}
                  key={entry.path}
                  onContextMenu={(event) => entryContext(event, entry)}
                >
                  <div className="space-row-cell-name">
                    {selectionMode && (
                      <button
                        type="button"
                        className="icon-btn-sm"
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
                      onClick={() => (selectionMode ? onToggleSelectPath(entry.path) : onOpenEntry(entry))}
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
                          ) : (
                            <ImageIcon size={16} />
                          )
                        ) : (
                          <FileText size={16} />
                        )}
                      </span>
                      <span className="space-row-titles">
                        <strong className="space-row-name">{entry.name}</strong>
                        {(category !== "all" || searchQuery) && entry.relativePath !== entry.name && (
                          <small className="space-row-rel">{entry.relativePath}</small>
                        )}
                      </span>
                    </button>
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
                    {entryMore(entry)}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {active && contextMenu && (
        <FileActionMenu
          label={contextMenu.entry.name}
          anchor={contextMenu.anchor}
          items={entryActions(contextMenu.entry)}
          onClose={() => onSetContextMenu(null)}
        />
      )}

      {/* Move to Directory Dialog */}
      <Dialog.Root
        open={active && moveTargets !== null}
        onOpenChange={(o) => !o && !moving && onCloseMoveDialog()}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">
              {t("sf.catalog.moveDialogTitle", { count: moveTargets?.length ?? 0 })}
            </Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              {t("sf.catalog.moveDialogDesc")}
            </Dialog.Description>
            {moveTargets && <MovePreview paths={moveTargets} root={project.path} hidden={selection.hidden} />}
            <div className="space-move-dir-list">
              {projectDirs.map((dir) => {
                const insideSelection = moveTargets?.some(
                  (source) => dir === source || dir.startsWith(`${source}/`)
                );
                const rel =
                  dir === project.path
                    ? t("sf.catalog.rootDirOption", { name: project.name })
                    : dir.slice(project.path.length).replace(/^\/+/, "");
                return (
                  <button
                    key={dir}
                    type="button"
                    className={`vl-nav-row ${moveDestination === dir ? "active" : ""}`}
                    aria-current={moveDestination === dir ? "page" : undefined}
                    disabled={moving || insideSelection}
                    title={insideSelection ? t("sf.catalog.cannotMoveIntoSelf") : undefined}
                    onClick={() => onChangeMoveDestination(dir)}
                  >
                    <Folder size={14} />
                    <span>{rel}</span>
                  </button>
                );
              })}
            </div>
            <div className="vl-dialog-footer">
              <button
                type="button"
                className="vl-modal-text-btn"
                disabled={moving}
                onClick={onCloseMoveDialog}
              >
                {t("sf.common.cancel")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={moving}
                onClick={onConfirmMove}
              >
                {moving ? t("sf.catalog.moving") : t("sf.catalog.confirmMove")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Create Markdown / MindMap / Folder dialog */}
      <Dialog.Root open={active && createModal !== null} onOpenChange={(o) => !o && onCloseCreateModal()}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">
              {createModal === "markdown"
                ? t("sf.common.newMarkdown")
                : createModal === "mindmap"
                  ? t("sf.common.newMindmap")
                  : t("sf.common.newFolder")}
            </Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              <span title={currentDir ?? project.path}>
                {t("sf.catalog.saveLocation", {
                  path: breadcrumbs.map((item) => item.label).join(" / ") || project.name,
                })}
              </span>
            </Dialog.Description>
            <input
              className="text-input"
              autoFocus
              placeholder={
                createModal === "markdown"
                  ? t("sf.catalog.createMarkdownPlaceholder")
                  : createModal === "mindmap"
                    ? t("sf.catalog.createMindmapPlaceholder")
                    : t("sf.catalog.createFolderPlaceholder")
              }
              value={createName}
              onChange={(e) => onChangeCreateName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && createName.trim()) onSubmitCreate();
              }}
            />
            {statusMessage && (
              <div className="error-banner" role="alert">
                {statusMessage}
              </div>
            )}
            <div className="vl-dialog-footer">
              <button type="button" className="vl-modal-text-btn" onClick={onCloseCreateModal}>
                {t("sf.common.cancel")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={!createName.trim()}
                onClick={onSubmitCreate}
              >
                {t("sf.common.create")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Rename dialog */}
      <Dialog.Root open={active && renameTarget !== null} onOpenChange={(o) => !o && onCloseRename()}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">{t("sf.common.rename")}</Dialog.Title>
            <input
              className="text-input"
              autoFocus
              value={renameValue}
              onChange={(e) => onChangeRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && renameValue.trim()) onSubmitRename();
              }}
            />
            {statusMessage && (
              <div className="error-banner" role="alert">
                {statusMessage}
              </div>
            )}
            <div className="vl-dialog-footer">
              <button type="button" className="vl-modal-text-btn" onClick={onCloseRename}>
                {t("sf.common.cancel")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={!renameValue.trim()}
                onClick={onSubmitRename}
              >
                {t("sf.common.save")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
