import type { BatchOfficeActionKind, FileEntry, ProjectRecord } from "@veloom/shared";
import { isSpaceInboxRootDir, resolveSpaceInboxAbsPath } from "@veloom/shared/SpaceInbox.js";
import { isPathWithinRoot } from "@veloom/shared/WorkspacePath.js";
import {
  AppWindow,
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
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GitBranch,
  LayoutGrid,
  List,
  Pencil,
  Plus,
  Presentation,
  RefreshCw,
  Search,
  Sparkles,
  Table2,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type React from "react";
import { useCallback, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { buildDocumentCompareMenuItems } from "./DocumentCompareMenu.js";
import { FileActionMenu, type FileMenuAnchor, FileMenuButton, type FileMenuItem } from "./FileActionMenu.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { isTranscribableMediaExt, useMediaTranscribeRunner } from "./MediaTranscribeActions.js";
import { buildFileEntryFromPath } from "./RightWorkbenchTypes.js";
import { SpaceCatalogEntries } from "./SpaceCatalogEntries.js";
import { SpaceDialogs } from "./SpaceDialogs.js";
import {
  canDropPathsIntoDir,
  parseDraggedSpacePaths,
  SPACE_DRAG_MIME,
  SpaceOrganizerPanel,
} from "./SpaceOrganizerPanel.js";
import organizerStyles from "./SpaceOrganizerPanel.module.css";
import { SelectionPreview, type SpaceSelection } from "./SpaceSelection.js";
import { SPACE_SORT_LABELS, SPACE_TOP_TABS, type SpaceTopTab } from "./SpaceViewHelpers.js";
import { type ViewFilterItem, ViewFilterStrip } from "./ViewFilterStrip.js";
import { SpaceBatchPackButtons, useWorkspaceBatchPack } from "./WorkspaceBatchPackMenu.js";

interface SpaceViewCatalogProps {
  project: ProjectRecord;
  projects: ProjectRecord[];
  activeTab: SpaceTopTab;
  inboxCount: number;
  onSelectTopTab: (tab: SpaceTopTab) => void;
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
  organizerOpen: boolean;
  organizerRefreshVersion: number;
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
  onToggleOrganizer: () => void;
  onCloseOrganizer: () => void;
  onDirectMove: (sourcePaths: string[], targetDir: string) => Promise<boolean>;
  onOrganizerFolderCreated: () => Promise<void>;
  onToggleShowHidden: () => void;
  onRefreshFiles: () => void;
  onSelectProject: (projectId: string) => void;
  onPickProject: () => void;
  onNavigateParent: (targetPath: string) => void;
  onOpenEntry: (entry: FileEntry) => void;
  onOpenInDetachedWindow?: (entry: FileEntry) => void;
  isFileInDetachedWindow?: (filePath: string) => boolean;
  onFocusDetachedEntry?: (entry: FileEntry) => void;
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
  activeTab,
  inboxCount,
  onSelectTopTab,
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
  organizerOpen,
  organizerRefreshVersion,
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
  onToggleOrganizer,
  onCloseOrganizer,
  onDirectMove,
  onOrganizerFolderCreated,
  onToggleShowHidden,
  onRefreshFiles,
  onSelectProject,
  onPickProject,
  onNavigateParent,
  onOpenEntry,
  onOpenInDetachedWindow,
  isFileInDetachedWindow,
  onFocusDetachedEntry,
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
  const isInboxTab = activeTab === "inbox";
  const selectedPaths = selection.paths;
  const [draggingPaths, setDraggingPaths] = useState<string[]>([]);
  const [listDropTarget, setListDropTarget] = useState<string | null>(null);
  const transcribeRunner = useMediaTranscribeRunner({
    projectId: project.id,
    projectRoot: project.path,
    onRefreshedFiles: onRefreshFiles,
    onCreatedMarkdown: (mdPath) => {
      const name = mdPath.split(/[\\/]/).pop() || "transcript.md";
      const rel = mdPath
        .replaceAll("\\", "/")
        .replace(`${project.path.replaceAll("\\", "/").replace(/\/+$/, "")}/`, "");
      onOpenEntry({
        name,
        path: mdPath,
        relativePath: rel,
        isDirectory: false,
        size: 0,
        ext: ".md",
      });
    },
  });

  const showSelectionChecks = selectionMode || organizerOpen;
  const isHoverOnlyChecks = organizerOpen && !selectionMode;

  const endDrag = useCallback(() => {
    setDraggingPaths([]);
    setListDropTarget(null);
  }, []);

  const startEntryDrag = useCallback(
    (event: React.DragEvent<HTMLElement>, entry: FileEntry) => {
      if (isSpaceInboxRootDir(entry)) {
        event.preventDefault();
        return;
      }
      const paths = selectedPaths.includes(entry.path) ? selectedPaths : [entry.path];
      setDraggingPaths(paths);
      event.dataTransfer.effectAllowed = "move";
      const serialized = JSON.stringify(paths);
      event.dataTransfer.setData(SPACE_DRAG_MIME, serialized);
      event.dataTransfer.setData("text/plain", serialized);
    },
    [selectedPaths]
  );

  const handleFolderDragOver = useCallback(
    (event: React.DragEvent<HTMLElement>, targetDir: string) => {
      const hasDrag =
        draggingPaths.length > 0 ||
        Array.from(event.dataTransfer.types).includes(SPACE_DRAG_MIME) ||
        Array.from(event.dataTransfer.types).includes("text/plain");
      if (!hasDrag) return;
      if (draggingPaths.length > 0 && !canDropPathsIntoDir(draggingPaths, targetDir)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setListDropTarget((cur) => (cur === targetDir ? cur : targetDir));
    },
    [draggingPaths]
  );

  const handleFolderDragLeave = useCallback((event: React.DragEvent<HTMLElement>, targetDir: string) => {
    const next = event.relatedTarget as Node | null;
    if (next && event.currentTarget.contains(next)) return;
    setListDropTarget((cur) => (cur === targetDir ? null : cur));
  }, []);

  const handleFolderDrop = useCallback(
    (event: React.DragEvent<HTMLElement>, targetDir: string) => {
      event.preventDefault();
      const paths = parseDraggedSpacePaths(event.dataTransfer, draggingPaths);
      endDrag();
      if (!canDropPathsIntoDir(paths, targetDir)) return;
      void onDirectMove(paths, targetDir);
    },
    [draggingPaths, endDrag, onDirectMove]
  );

  const inboxDirPath = resolveSpaceInboxAbsPath(project.path);
  const batchPackTargetDir =
    isInboxTab && (!currentDir || !isPathWithinRoot(currentDir, inboxDirPath)) ? inboxDirPath : currentDir;

  const batchPack = useWorkspaceBatchPack({
    projectRoot: project.path,
    targetDir: batchPackTargetDir,
    onRefresh: onRefreshFiles,
    onOpenPdfPath: (p) => onOpenEntry(buildFileEntryFromPath(p, project.path)),
    onNotify: (msg) => pushFloatingToast(msg, { scope: "app" }),
    onClearSelection: onExitSelectionMode,
  });

  const createItems: FileMenuItem[] = [
    ...(["markdown", "mindmap", "folder"] as const).map((kind) => ({
      label:
        kind === "markdown"
          ? t("sf.common.newMarkdown")
          : kind === "mindmap"
            ? t("sf.common.newMindmap")
            : isInboxTab
              ? t("sf.catalog.newFolderInProject")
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
      run: () => void getVeloomClient().files.revealInFinder(currentDir ?? catalogRoot, catalogRoot),
    },
  ];

  function entryActions(entry: FileEntry): FileMenuItem[] {
    const isMarkdownLike = !entry.isDirectory && /\.(?:md|markdown|txt)$/i.test(entry.ext || entry.name);
    const isMediaTranscribable =
      !entry.isDirectory && transcribeRunner.available && isTranscribableMediaExt(entry.ext);
    const isInboxRoot = isSpaceInboxRootDir(entry);
    return [
      {
        label: entry.isDirectory ? t("sf.catalog.openFolder") : t("sf.catalog.openFile"),
        icon: <FolderOpen size={14} />,
        run: () => onOpenEntry(entry),
      },
      ...(!entry.isDirectory && onOpenInDetachedWindow
        ? [
            {
              label: t("sf.catalog.openInDetachedWindow"),
              icon: <AppWindow size={14} />,
              run: () => onOpenInDetachedWindow(entry),
            },
          ]
        : []),
      ...(!entry.isDirectory && onAttachEntryToChat
        ? [
            {
              label: t("sf.catalog.attachToChat"),
              icon: <AtSign size={14} />,
              run: () => onAttachEntryToChat(entry),
            },
          ]
        : []),
      ...(isMediaTranscribable
        ? [
            null,
            {
              label: t("sf.catalog.transcribeToDoc"),
              icon: <FileText size={14} />,
              disabled: transcribeRunner.busyMode !== null,
              run: () => void transcribeRunner.run(entry.path, false),
            },
            {
              label: t("sf.catalog.transcribeAndIngest"),
              icon: <Sparkles size={14} />,
              disabled: transcribeRunner.busyMode !== null,
              run: () => void transcribeRunner.run(entry.path, true),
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
      ...buildDocumentCompareMenuItems(
        entry,
        (msg) => pushFloatingToast(msg, { scope: "app" }),
        project.path
      ),
      ...batchPack.buildContextMenuItems(entry, selection.entries),
      null,
      ...(!isInboxRoot
        ? [
            { label: t("sf.common.rename"), icon: <Pencil size={14} />, run: () => onOpenRename(entry) },
            {
              label: t("sf.catalog.moveToDir"),
              icon: <FolderInput size={14} />,
              run: () => onOpenMoveDialog([entry.path]),
            },
            { label: t("sf.catalog.duplicate"), icon: <Copy size={14} />, run: () => onDuplicate(entry) },
          ]
        : []),
      {
        label: t("sf.common.showInFinder"),
        icon: <ExternalLink size={14} />,
        run: () => void getVeloomClient().files.revealInFinder(entry.path, catalogRoot),
      },
      ...(!isInboxRoot
        ? [
            null,
            {
              label: t("sf.common.moveToTrash"),
              icon: <Trash2 size={14} />,
              danger: true,
              run: () => onDelete(entry),
            },
          ]
        : []),
    ];
  }

  const folder =
    (!isInboxTab && breadcrumbs.length > 1) || (isInboxTab && breadcrumbs.length > 2)
      ? breadcrumbs[breadcrumbs.length - 1]
      : null;
  const parentFolderPath = folder
    ? isInboxTab && breadcrumbs.length === 3
      ? project.path
      : breadcrumbs[breadcrumbs.length - 2].path
    : null;

  return (
    <div
      className={`space-page vl-management-page file-catalog${selectedPaths.length > 0 ? " space-has-selection" : ""}`}
    >
      <div
        className="vl-catalog-toolbar"
        role="toolbar"
        aria-label={t("sf.catalog.toolbarAria")}
        key={String(active)}
      >
        <div className="vl-catalog-start">
          {folder && parentFolderPath && (
            <button
              type="button"
              className={`vl-capsule-pill vl-capsule-neutral vl-capsule-icon${
                listDropTarget === parentFolderPath ? " is-drop-target" : ""
              }`}
              title={t("sf.catalog.parentFolder")}
              aria-label={t("sf.catalog.parentFolder")}
              onClick={() => onNavigateParent(parentFolderPath)}
              onDragOver={(event) => handleFolderDragOver(event, parentFolderPath)}
              onDragLeave={(event) => handleFolderDragLeave(event, parentFolderPath)}
              onDrop={(event) => handleFolderDrop(event, parentFolderPath)}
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
          <ViewFilterStrip
            ariaLabel={t("sf.catalog.categoryAria")}
            groupKey="space-top-tabs"
            items={SPACE_TOP_TABS.map<ViewFilterItem>(({ id, label, title }) => ({
              id,
              label,
              title,
              count: id === "inbox" && inboxCount > 0 ? inboxCount : undefined,
              active: activeTab === id,
              onSelect: () => onSelectTopTab(id),
            }))}
          />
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
          <button
            type="button"
            className={`vl-capsule-pill vl-capsule-neutral${organizerOpen ? " is-active" : ""}`}
            aria-pressed={organizerOpen}
            title={t("sf.catalog.organizeToggleTitle")}
            onClick={onToggleOrganizer}
          >
            <FolderInput size={14} />
            <span>{organizerOpen ? t("sf.catalog.organizing") : t("sf.catalog.organize")}</span>
          </button>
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
              <SpaceBatchPackButtons
                selectedEntries={selection.entries}
                packingZip={batchPack.packingZip}
                onMergePdf={() => batchPack.openMergePdfDialog(selection.entries)}
                onPackZip={() => void batchPack.runPackCleanZip(selection.entries)}
              />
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

      <div className={organizerStyles.body}>
        <div className="space-list-scroll">
          <SpaceCatalogEntries
            project={project}
            visibleEntries={visibleEntries}
            loading={loading}
            searchQuery={searchQuery}
            isInboxTab={isInboxTab}
            viewMode={viewMode}
            selectionMode={selectionMode}
            showSelectionChecks={showSelectionChecks}
            isHoverOnlyChecks={isHoverOnlyChecks}
            selectedPaths={selectedPaths}
            draggingPaths={draggingPaths}
            listDropTarget={listDropTarget}
            contextMenuPath={contextMenu?.entry.path ?? null}
            onToggleSelectPath={onToggleSelectPath}
            onOpenEntry={onOpenEntry}
            isFileInDetachedWindow={isFileInDetachedWindow}
            onFocusDetachedEntry={onFocusDetachedEntry}
            onAttachEntryToChat={onAttachEntryToChat}
            onSetContextMenu={onSetContextMenu}
            onStartDrag={startEntryDrag}
            onEndDrag={endDrag}
            onFolderDragOver={handleFolderDragOver}
            onFolderDragLeave={handleFolderDragLeave}
            onFolderDrop={handleFolderDrop}
          />
        </div>

        {organizerOpen && (
          <SpaceOrganizerPanel
            key={project.path}
            project={project}
            showHidden={showHidden}
            refreshVersion={organizerRefreshVersion}
            selectedCount={selectedPaths.length}
            draggingPaths={draggingPaths}
            onMovePaths={onDirectMove}
            onFolderCreated={onOrganizerFolderCreated}
            onEndDrag={endDrag}
            onClose={onCloseOrganizer}
          />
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

      <SpaceDialogs
        active={active}
        project={project}
        currentDir={currentDir}
        breadcrumbs={breadcrumbs}
        isInboxTab={isInboxTab}
        projectDirs={projectDirs}
        selection={selection}
        statusMessage={statusMessage}
        moveTargets={moveTargets}
        moveDestination={moveDestination}
        moving={moving}
        createModal={createModal}
        createName={createName}
        renameTarget={renameTarget}
        renameValue={renameValue}
        onCloseMoveDialog={onCloseMoveDialog}
        onChangeMoveDestination={onChangeMoveDestination}
        onConfirmMove={onConfirmMove}
        onCloseCreateModal={onCloseCreateModal}
        onChangeCreateName={onChangeCreateName}
        onSubmitCreate={onSubmitCreate}
        onCloseRename={onCloseRename}
        onChangeRenameValue={onChangeRenameValue}
        onSubmitRename={onSubmitRename}
      />
      {batchPack.dialog}
    </div>
  );
}
