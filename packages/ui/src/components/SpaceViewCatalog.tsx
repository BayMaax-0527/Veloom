import React from "react";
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
  Layers,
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
  SPACE_SORT_LABELS,
  type SpaceCategory,
} from "./SpaceViewHelpers.js";
import { ViewFilterStrip, type ViewFilterItem } from "./ViewFilterStrip.js";

const SPACE_PRIMARY_FILTERS: Array<{
  id: SpaceCategory;
  label: string;
  title: string;
}> = [
  { id: "all", label: "全部", title: "全部文件" },
  { id: "markdown", label: "文档", title: "Markdown 文档" },
  { id: "mindmap", label: "导图", title: "思维导图" },
  { id: "office", label: "Office", title: "PDF / Office 文档" },
  { id: "spreadsheet", label: "表格", title: "电子表格" },
];

const SPACE_OVERFLOW_FILTERS: Array<{
  id: SpaceCategory;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ size?: number }>;
}> = [
  { id: "media", label: "图片与视频", shortLabel: "图片与视频", icon: ImageIcon },
  { id: "other", label: "其他文件", shortLabel: "其他", icon: FolderOpen },
];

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
  selectedPaths: string[];
  statusMessage: string | null;
  loomEnabled: boolean;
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
  onDistillFileToLoom?: (entry: FileEntry) => void;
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
  selectedPaths,
  statusMessage,
  loomEnabled,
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
  onDistillFileToLoom,
}: SpaceViewCatalogProps) {
  const createItems: FileMenuItem[] = [
    ...(["markdown", "mindmap", "folder"] as const).map((kind) => ({
      label: kind === "markdown" ? "新建 Markdown 文档" : kind === "mindmap" ? "新建思维导图" : "新建文件夹",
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
    { label: "导入本地文件…", icon: <Upload size={14} />, run: onImport },
  ];

  const viewOptions: FileMenuItem[] = [
    ...(["name", "mtime", "size"] as const).map((key) => ({
      label: `按${SPACE_SORT_LABELS[key]}排序${sortBy === key ? (sortDir === "asc" ? " · 升序" : " · 降序") : ""}`,
      icon: <ArrowDownUp size={14} />,
      checked: sortBy === key,
      run: () => onChangeSort(key),
    })),
    null,
    { label: "批量选择", icon: <CheckSquare size={14} />, checked: selectionMode, run: onToggleSelectionMode },
    {
      label: "显示隐藏文件",
      icon: showHidden ? <Eye size={14} /> : <EyeOff size={14} />,
      checked: showHidden,
      run: onToggleShowHidden,
    },
    { label: "刷新目录", icon: <RefreshCw size={14} />, run: onRefreshFiles },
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
      label: "打开其他本地文件夹…",
      icon: <FolderPlus size={14} />,
      run: onPickProject,
    },
    {
      label: "在访达中打开当前目录",
      icon: <ExternalLink size={14} />,
      run: () => void window.veloom.files.revealInFinder(currentDir ?? catalogRoot, catalogRoot),
    },
  ];
  function entryActions(entry: FileEntry): FileMenuItem[] {
    const isMarkdownLike = !entry.isDirectory && /\.(?:md|markdown|txt)$/i.test(entry.ext || entry.name);
    return [
      { label: entry.isDirectory ? "打开文件夹" : "打开文件", icon: <FolderOpen size={14} />, run: () => onOpenEntry(entry) },
      ...(!entry.isDirectory && onAttachEntryToChat
        ? [{ label: "引用到对话", icon: <AtSign size={14} />, run: () => onAttachEntryToChat(entry) }]
        : []),
      ...(!entry.isDirectory && loomEnabled && onDistillFileToLoom
        ? [{ label: "沉淀到脉络", icon: <Layers size={14} />, run: () => onDistillFileToLoom(entry) }]
        : []),
      ...(isMarkdownLike
        ? [
            null,
            {
              label: "一键生成 Word (.docx)",
              icon: <FileText size={14} />,
              run: () => onConvertEntryToOffice(entry, "docx"),
            },
            {
              label: "一键生成 PPT (.pptx)",
              icon: <Presentation size={14} />,
              run: () => onConvertEntryToOffice(entry, "pptx"),
            },
          ]
        : []),
      null,
      { label: "重命名", icon: <Pencil size={14} />, run: () => onOpenRename(entry) },
      { label: "移动到目录…", icon: <FolderInput size={14} />, run: () => onOpenMoveDialog([entry.path]) },
      { label: "创建副本", icon: <Copy size={14} />, run: () => onDuplicate(entry) },
      {
        label: "在访达中显示",
        icon: <ExternalLink size={14} />,
        run: () => void window.veloom.files.revealInFinder(entry.path, catalogRoot),
      },
      null,
      { label: "移至废纸篓", icon: <Trash2 size={14} />, danger: true, run: () => onDelete(entry) },
    ];
  }

  function entryMore(entry: FileEntry, grid = false) {
    return (
      <button
        type="button"
        className={`icon-btn-sm file-row-more${grid ? " space-grid-more" : ""}`}
        title={`${entry.name} 更多操作`}
        aria-label={`${entry.name} 更多操作`}
        aria-haspopup="menu"
        aria-expanded={contextMenu?.entry.path === entry.path}
        onClick={(event) =>
          onSetContextMenu(
            contextMenu?.entry.path === entry.path ? null : { entry, anchor: { trigger: event.currentTarget } }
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
  const activeOverflowFilter = SPACE_OVERFLOW_FILTERS.find((item) => item.id === category) ?? null;
  const overflowCategoryItems: FileMenuItem[] = SPACE_OVERFLOW_FILTERS.map(({ id, label, icon: Icon }) => ({
    label: typeof categoryCounts?.[id] === "number" ? `${label} (${categoryCounts[id]})` : label,
    icon: <Icon size={14} />,
    checked: category === id,
    run: () => onSelectCategory?.(id),
  }));

  return (
    <div className="space-page vl-management-page file-catalog">
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="文件目录" key={String(active)}>
        <div className="vl-catalog-start">
          {folder && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title="上一级文件夹"
              aria-label="上一级文件夹"
              onClick={() => onNavigateParent(breadcrumbs[breadcrumbs.length - 2].path)}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <FileMenuButton
            label="切换或打开本地文件夹"
            title={`当前文件夹：${folder?.path ?? project.path}（点击切换或打开其他本地文件夹）`}
            className="vl-capsule-pill vl-capsule-neutral vl-space-folder-trigger"
            items={folderMenuItems}
          >
            <FolderOpen size={14} />
            <span className="vl-space-folder-name">{folder?.label ?? project.name}</span>
            <ChevronDown size={13} />
          </FileMenuButton>
          {onSelectCategory && (
            <ViewFilterStrip
              ariaLabel="空间资产分类"
              items={SPACE_PRIMARY_FILTERS.map<ViewFilterItem>(({ id, label, title }) => ({
                id,
                label,
                title,
                count: categoryCounts?.[id],
                active: category === id,
                onSelect: () => onSelectCategory(id),
              }))}
              trailing={
                <FileMenuButton
                  label="更多文件分类"
                  title="查看图片与视频或其他文件"
                  className={`vl-capsule-seg-more${activeOverflowFilter ? " is-active" : ""}`}
                  items={overflowCategoryItems}
                >
                  <span>{activeOverflowFilter ? activeOverflowFilter.shortLabel : "更多"}</span>
                  {activeOverflowFilter && typeof categoryCounts?.[activeOverflowFilter.id] === "number" && (
                    <span className="vl-capsule-seg-count">{categoryCounts[activeOverflowFilter.id]}</span>
                  )}
                  <ChevronDown size={12} />
                </FileMenuButton>
              }
            />
          )}
        </div>

        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              placeholder="搜索空间文件"
              aria-label="搜索空间文件"
              value={searchQuery}
              onChange={(event) => onChangeSearchQuery(event.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title="清空搜索"
                aria-label="清空搜索"
                onClick={() => onChangeSearchQuery("")}
              >
                <X size={13} />
              </button>
            )}
          </div>
          <div className="vl-capsule-view" role="group" aria-label="视图模式">
            <button
              type="button"
              className="vl-capsule-view-btn"
              aria-pressed={viewMode === "list"}
              title="列表视图"
              aria-label="列表视图"
              onClick={() => onChangeViewMode("list")}
            >
              <List size={15} />
            </button>
            <button
              type="button"
              className="vl-capsule-view-btn"
              aria-pressed={viewMode === "grid"}
              title="网格视图"
              aria-label="网格视图"
              onClick={() => onChangeViewMode("grid")}
            >
              <LayoutGrid size={15} />
            </button>
          </div>
          <FileMenuButton
            label="目录更多操作"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            items={viewOptions}
          />
          <FileMenuButton label="创建" className="vl-capsule-pill vl-capsule-primary" items={createItems}>
            <Plus size={15} />
            <span>创建</span>
            <ChevronDown size={13} />
          </FileMenuButton>
        </div>
      </div>

      {selectionMode && (() => {
        const selectedFileCount = visibleEntries.filter(
          (entry) => !entry.isDirectory && selectedPaths.includes(entry.path)
        ).length;
        return (
          <div className="space-batch-bar" role="group" aria-label="批量管理">
            <span className="vl-capsule-count">已选 {selectedPaths.length} 项</span>
            <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={onSelectAllOrNone}>
              {selectedPaths.length === visibleEntries.length ? "全不选" : "全选"}
            </button>
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-accent"
              disabled={selectedFileCount < 2}
              title={selectedFileCount < 2 ? "请至少选择 2 份文档进行横向对比" : "多文档横向对比成表并生成 Excel"}
              onClick={() => onBatchOfficeAction("compare_table")}
            >
              <Table2 size={13} />
              横向对比成表
            </button>
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-accent"
              disabled={selectedFileCount < 2}
              title={selectedFileCount < 2 ? "请至少选择 2 份文档进行差异与风险审查" : "多版本差异与风险条款审查"}
              onClick={() => onBatchOfficeAction("diff_risk")}
            >
              <Sparkles size={13} />
              差异与风险核查
            </button>
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-accent"
              disabled={selectedFileCount < 1}
              title="提炼所选资料核心要点并生成汇报 PPT (.pptx)"
              onClick={() => onBatchOfficeAction("summarize_deck")}
            >
              <Presentation size={13} />
              汇总成 PPT
            </button>
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-accent"
              disabled={selectedFileCount < 1}
              title="将所选资料（含参考文档/导图）带入对话起草新文档"
              onClick={() => onBatchOfficeAction("draft_document")}
            >
              <FileText size={13} />
              参考起草
            </button>
            <span className="space-batch-divider" aria-hidden="true" />
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral"
              disabled={!selectedPaths.length}
              onClick={() => onOpenMoveDialog(selectedPaths)}
            >
              <FolderInput size={13} />
              移动
            </button>
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral"
              disabled={!selectedPaths.length}
              onClick={onBatchDelete}
            >
              <Trash2 size={13} />
              废纸篓
            </button>
            <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={onExitSelectionMode}>
              完成
            </button>
          </div>
        );
      })()}

      <div className="space-list-scroll">
        {loading ? (
          <div className="space-empty">正在读取项目文件…</div>
        ) : visibleEntries.length === 0 ? (
          <div className="space-empty">
            {searchQuery
              ? "没有匹配的文件"
              : "当前分类下还没有文件，可以点击右上角「+ 创建」新建 Markdown 文档、思维导图或导入本地文件。"}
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
                      title={isSelected ? "取消选择" : "选择此项"}
                      aria-label={isSelected ? `取消选择 ${entry.name}` : `选择 ${entry.name}`}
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
                    title={selectionMode ? (isSelected ? "取消选择" : "选择此项") : entry.relativePath}
                    onClick={() => (selectionMode ? onToggleSelectPath(entry.path) : onOpenEntry(entry))}
                  >
                    {isImg ? (
                      <img src={buildLocalMediaUrl(project.path, entry.path)} alt={entry.name} loading="lazy" />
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
                        <span>{kind === "folder" ? "文件夹" : entry.ext || "文件"}</span>
                      </div>
                    )}
                  </button>
                  {entryMore(entry, true)}
                  <div className="space-grid-meta">
                    <span className="space-grid-name" title={entry.relativePath}>
                      {entry.name}
                    </span>
                    <span className="space-grid-sub">
                      {entry.isDirectory ? "文件夹" : formatBytes(entry.size) || entry.ext}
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
              <span>名称</span>
              <span className="space-col-type">类型</span>
              <span className="space-col-time">最近更新</span>
              <span className="space-col-size">大小</span>
              <span className="space-col-actions">操作</span>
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
                        title={isSelected ? "取消选择" : "选择此项"}
                        aria-label={isSelected ? `取消选择 ${entry.name}` : `选择 ${entry.name}`}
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
                          isVideoMediaExt(entry.ext) ? <Film size={16} /> : <ImageIcon size={16} />
                        ) : (
                          <FileText size={16} />
                        )}
                      </span>
                      <span className="space-row-titles">
                        <strong className="space-row-name">{entry.name}</strong>
                        {(category !== "all" || searchQuery) && (
                          <small className="space-row-rel">{entry.relativePath}</small>
                        )}
                      </span>
                    </button>
                  </div>
                  <span className="space-row-type">
                    {kind === "folder"
                      ? "文件夹"
                      : kind === "mindmap"
                        ? "思维导图"
                        : kind === "markdown"
                          ? "Markdown"
                          : kind === "office"
                            ? entry.ext === ".pdf"
                              ? "PDF"
                              : entry.ext.startsWith(".ppt")
                                ? "PPT"
                                : "Word"
                            : kind === "spreadsheet"
                              ? "表格"
                              : kind === "media"
                                ? isVideoMediaExt(entry.ext)
                                  ? "视频"
                                  : "图片"
                                : entry.ext || "文件"}
                  </span>
                  <span className="space-row-mtime">{formatModifiedTime(entry.mtimeMs) || "—"}</span>
                  <span className="space-row-size">{formatBytes(entry.size) || "—"}</span>

                  <div className="space-row-actions">
                    {!entry.isDirectory && onAttachEntryToChat && (
                      <button
                        type="button"
                        className="icon-btn-sm"
                        title="引用到对话"
                        aria-label={`引用 ${entry.name} 到对话`}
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
      <Dialog.Root open={active && moveTargets !== null} onOpenChange={(o) => !o && !moving && onCloseMoveDialog()}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">移动 {moveTargets?.length ?? 0} 项到目录</Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              选择当前项目内的目标文件夹（同名项将自动加编号防覆盖）。
            </Dialog.Description>
            <div className="space-move-dir-list">
              {projectDirs.map((dir) => {
                const insideSelection = moveTargets?.some((source) => dir === source || dir.startsWith(`${source}/`));
                const rel =
                  dir === project.path
                    ? `${project.name}（根目录）`
                    : dir.slice(project.path.length).replace(/^\/+/, "");
                return (
                  <button
                    key={dir}
                    type="button"
                    className={`vl-nav-row ${moveDestination === dir ? "active" : ""}`}
                    aria-current={moveDestination === dir ? "page" : undefined}
                    disabled={moving || insideSelection}
                    title={insideSelection ? "不能将文件夹移入自身或子目录" : undefined}
                    onClick={() => onChangeMoveDestination(dir)}
                  >
                    <Folder size={14} />
                    <span>{rel}</span>
                  </button>
                );
              })}
            </div>
            <div className="vl-dialog-footer">
              <button type="button" className="btn-ghost" disabled={moving} onClick={onCloseMoveDialog}>
                取消
              </button>
              <button type="button" className="btn-primary" disabled={moving} onClick={onConfirmMove}>
                {moving ? "正在移动…" : "确认移动"}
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
                ? "新建 Markdown 文档"
                : createModal === "mindmap"
                  ? "新建思维导图"
                  : "新建文件夹"}
            </Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              <span title={currentDir ?? project.path}>
                保存位置为 {breadcrumbs.map((item) => item.label).join(" / ") || project.name}
              </span>
            </Dialog.Description>
            <input
              className="text-input"
              autoFocus
              placeholder={
                createModal === "markdown"
                  ? "输入文档名称，如：项目方案"
                  : createModal === "mindmap"
                    ? "输入脑图名称，如：周报流程"
                    : "输入文件夹名称"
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
              <button type="button" className="btn-ghost" onClick={onCloseCreateModal}>
                取消
              </button>
              <button type="button" className="btn-primary" disabled={!createName.trim()} onClick={onSubmitCreate}>
                创建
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
            <Dialog.Title className="vl-dialog-title">重命名</Dialog.Title>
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
              <button type="button" className="btn-ghost" onClick={onCloseRename}>
                取消
              </button>
              <button type="button" className="btn-primary" disabled={!renameValue.trim()} onClick={onSubmitRename}>
                保存
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
