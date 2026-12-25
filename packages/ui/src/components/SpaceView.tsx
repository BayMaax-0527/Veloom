import { t as translate } from "@veloom/shared/I18n.js";
import {
  isDirectChildOfSpaceInbox,
  isSpaceInboxRelativePath,
  isSpaceInboxRootDir,
  resolveSpaceInboxAbsPath,
} from "@veloom/shared/SpaceInbox.js";
import { movedEntry, movedPath, useProjectPathChange } from "../app/ProjectPathChanges.js";
import { useT } from "../app/UseLocale.js";
import { spaceSelection } from "./SpaceSelection.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen } from "lucide-react";
import { isChartFileName, isMarkdownExt, isTextReviewableExt } from "../../../shared/src/AttachmentTypes.js";
import type {
  ActiveCanvasState,
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  ProjectRecord,
  SpreadsheetPreviewData,
  SearchLocation,
} from "../../../shared/src/Types.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { canReviewDraftFile, clearEditorDraft } from "./EditorDrafts.js";
import { useFloatingToast } from "./FloatingToast.js";
import type { FileMenuAnchor } from "./FileActionMenu.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";
import { useSpaceOfficeHandlers } from "./SpaceOfficeActions.js";
import { SpaceViewCatalog } from "./SpaceViewCatalog.js";
import { SpaceViewEditorStage } from "./SpaceViewEditorStage.js";
import { createSpaceFileMutations } from "./UseSpaceFileMutations.js";
import {
  buildSpaceBreadcrumbs,
  classifyFileEntry,
  collectProjectDirs,
  filterAndSortSpaceEntries,
  type CanvasAnchor,
  type SpaceCategory,
  type SpaceTopTab,
} from "./SpaceViewHelpers.js";

export { classifyFileEntry, type SpaceCategory } from "./SpaceViewHelpers.js";

interface Props {
  project: ProjectRecord | null;
  projects: ProjectRecord[];
  category: SpaceCategory;
  categoryCounts?: Record<SpaceCategory, number>;
  onSelectCategory?: (category: SpaceCategory) => void;
  active?: boolean;
  directoryRequest?: { relativePath: string; seq: number } | null;
  onLocationChange?: (relativePath: string | null, isDirectory?: boolean) => void;
  onNavigationCancelled?: () => void;
  requestedFilePath?: string | null;
  searchTarget?: { filePath: string; location: SearchLocation } | null;
  onConsumeRequestedFile?: () => void;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  drafts?: CanvasDraftRecord[];
  onRefreshDrafts?: () => Promise<void>;
  onAttachEntryToChat?: (entry: FileEntry) => void;
  onCategoryCountsChange?: (counts: Record<SpaceCategory, number>) => void;
  onSelectProject: (projectId: string) => void;
  onPickProject: () => void;
  onAskAiInChat: (
    promptText: string,
    filePath?: string,
    options?: { nodeIds?: string[]; promptIntent?: "create" | "edit"; sourceLabel?: string }
  ) => void;
  inlineAiStatusByFile?: Record<string, DocumentAiStatus>;
  onInlineAiRewrite?: (payload: {
    filePath: string;
    label: string;
    prompt: string;
  }) => Promise<{ requestId: string; sessionId: string } | null>;
  onOpenInlineAiReply?: (filePath: string) => void;
  onOpenFullChat?: (
    promptText: string,
    filePath?: string,
    extraFilePaths?: string[],
    fileIdentity?: string
  ) => void;
}

export function SpaceView({
  project,
  projects,
  category,
  categoryCounts,
  onSelectCategory,
  active = true,
  directoryRequest,
  onLocationChange,
  onNavigationCancelled,
  requestedFilePath,
  searchTarget,
  onConsumeRequestedFile,
  fileChangedSignal,
  drafts = [],
  onRefreshDrafts,
  onAttachEntryToChat,
  onCategoryCountsChange,
  onSelectProject,
  onPickProject,
  onAskAiInChat,
  inlineAiStatusByFile,
  onInlineAiRewrite,
  onOpenInlineAiReply,
  onOpenFullChat,
}: Props) {
  const { t } = useT();
  const [currentDir, setCurrentDir] = useState<string | null>(project?.path ?? null);
  const [dirEntries, setDirEntries] = useState<FileEntry[]>([]);
  const [inboxEntries, setInboxEntries] = useState<FileEntry[]>([]);
  const [allProjectFiles, setAllProjectFiles] = useState<FileEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [sortBy, setSortBy] = useState<"name" | "mtime" | "size">("name");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [userPickedSort, setUserPickedSort] = useState(false);
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const [showHidden, setShowHidden] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedEntries, setSelectedEntries] = useState<FileEntry[]>([]);
  const [organizerOpen, setOrganizerOpen] = useState(false);
  const [organizerRefreshVersion, setOrganizerRefreshVersion] = useState(0);
  const [localTab, setLocalTab] = useState<SpaceTopTab>(category === "inbox" ? "inbox" : "all");
  const [moveTargets, setMoveTargets] = useState<string[] | null>(null);
  const [moveDestination, setMoveDestination] = useState<string>("");
  const [moving, setMoving] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ anchor: FileMenuAnchor; entry: FileEntry } | null>(null);

  const effectiveTab: SpaceTopTab = onSelectCategory ? (category === "inbox" ? "inbox" : "all") : localTab;
  const isInboxTab = effectiveTab === "inbox";
  const handleSelectTopTab = useCallback(
    (tab: SpaceTopTab) => {
      if (onSelectCategory) {
        onSelectCategory(tab);
      } else {
        setLocalTab(tab);
      }
      setSelectedEntries([]);
    },
    [onSelectCategory]
  );

  // Opened file state
  const [openFile, setOpenFile] = useState<FileEntry | null>(null);
  const [localLinkTarget, setLocalLinkTarget] = useState<{
    filePath: string;
    location: SearchLocation;
  } | null>(null);
  const [fileContent, setFileContent] = useState("");
  const [revision, setRevision] = useState("");
  const [initialEditorMode, setInitialEditorMode] = useState<MarkdownEditorMode>("preview");
  const [spreadsheetData, setSpreadsheetData] = useState<SpreadsheetPreviewData | null>(null);
  const [officeData, setOfficeData] = useState<OfficePreviewData | null>(null);
  const [mediaZoom, setMediaZoom] = useState(1);
  const [editorDirty, setEditorDirty] = useState(false);
  const [externalConflict, setExternalConflict] = useState(false);
  const readSequence = useRef(0);
  const visitedFiles = useRef(new Map<string, string>());
  const watchReadSequence = useRef(0);
  const [diskReloadVersion, setDiskReloadVersion] = useState(0);
  const refreshSequence = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const selectedAnchor = useRef<{ filePath: string; value: CanvasAnchor } | null>(null);
  const handledDirectory = useRef<number | undefined>(undefined);

  // Create / Rename modal
  const [createModal, setCreateModal] = useState<"markdown" | "mindmap" | "folder" | null>(null);
  const [createName, setCreateName] = useState("");
  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [modalError, setModalError] = useState<string | null>(null);
  const toast = useFloatingToast();
  const revisionRef = useRef<string | undefined>(undefined);
  const dirtyRef = useRef(editorDirty);
  dirtyRef.current = editorDirty;

  const setStatusMessage = useCallback(
    (msg: string | null) => {
      if (!msg) {
        setModalError(null);
        return;
      }
      const lower = msg.toLowerCase();
      const isError =
        lower.includes("failed") ||
        lower.includes("conflict") ||
        lower.includes("error") ||
        msg.includes(translate("sf.space.errWordFailed", undefined, "zh-CN")) ||
        msg.includes(translate("sf.space.errWordConflict", undefined, "zh-CN")) ||
        msg.includes(translate("sf.space.errWordError", undefined, "zh-CN"));
      if (isError) {
        setModalError(msg);
        toast.error(msg);
      } else {
        setModalError(null);
        toast.show(msg);
      }
    },
    [toast]
  );

  const projectRoot = project?.path ?? null;
  const inboxDirPath = projectRoot ? resolveSpaceInboxAbsPath(projectRoot) : null;
  const previousProject = useRef(projectRoot);

  useEffect(() => {
    if (previousProject.current === projectRoot) return;
    previousProject.current = projectRoot;
    visitedFiles.current.clear();
    readSequence.current++;
    selectedAnchor.current = null;
    setCurrentDir(projectRoot);
    setOpenFile(null);
    setLocalLinkTarget(null);
    setFileContent("");
    setSpreadsheetData(null);
    setOfficeData(null);
    setSearchQuery("");
    setStatusMessage(null);
    setSelectedEntries([]);
    setMoveTargets(null);
    setSelectionMode(false);
    setOrganizerOpen(false);
    setUserPickedSort(false);
  }, [projectRoot]);

  const bumpOrganizerTree = useCallback(() => {
    setOrganizerRefreshVersion((v) => v + 1);
  }, []);

  const refreshFiles = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    if (!projectRoot) {
      setDirEntries([]);
      setInboxEntries([]);
      setAllProjectFiles([]);
      onCategoryCountsChange?.({
        all: 0,
        inbox: 0,
        markdown: 0,
        mindmap: 0,
        office: 0,
        spreadsheet: 0,
        media: 0,
        other: 0,
      });
      return;
    }
    setLoading(true);
    try {
      const targetDir = currentDir && currentDir.startsWith(projectRoot) ? currentDir : projectRoot;
      const [dirList, recursiveList] = await Promise.all([
        window.veloom.files.list(targetDir, projectRoot, showHidden),
        window.veloom.files.listProjectFiles(projectRoot, showHidden),
      ]);
      const inboxAbs = resolveSpaceInboxAbsPath(projectRoot);
      const hasInbox =
        isInboxTab ||
        (targetDir === projectRoot && dirList.some((entry) => isSpaceInboxRootDir(entry))) ||
        recursiveList.some((entry) => isSpaceInboxRelativePath(entry.relativePath));
      let nextInboxEntries: FileEntry[] = [];
      if (hasInbox) {
        const rawInbox = await window.veloom.files.list(inboxAbs, projectRoot, showHidden).catch(() => []);
        nextInboxEntries = rawInbox.filter(
          (entry) =>
            entry.path.startsWith(`${inboxAbs}/`) ||
            entry.path.startsWith(`${inboxAbs}\\`) ||
            isDirectChildOfSpaceInbox(entry.relativePath)
        );
      }
      if (sequence !== refreshSequence.current) return;
      setDirEntries(dirList);
      setInboxEntries(nextInboxEntries);
      setAllProjectFiles(recursiveList);
      const nextCounts: Record<SpaceCategory, number> = {
        all: recursiveList.length,
        inbox: nextInboxEntries.length,
        markdown: 0,
        mindmap: 0,
        office: 0,
        spreadsheet: 0,
        media: 0,
        other: 0,
      };
      for (const f of recursiveList) {
        nextCounts[classifyFileEntry(f)] += 1;
      }
      onCategoryCountsChange?.(nextCounts);
    } catch (error) {
      if (sequence === refreshSequence.current) {
        setStatusMessage(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (sequence === refreshSequence.current) setLoading(false);
    }
  }, [projectRoot, currentDir, showHidden, isInboxTab, onCategoryCountsChange]);

  useEffect(() => {
    void refreshFiles();
  }, [refreshFiles]);

  const returnToDirectory = useCallback(
    async (target?: string): Promise<boolean> => {
      if (openFile && dirtyRef.current && !(await flushAllAutoSaves("space"))) {
        const discard = await confirmAction({
          title: translate("sf.space.autoSaveFailedTitle"),
          description: translate("sf.space.discardAndLeaveDesc"),
          confirmLabel: translate("sf.space.discardAndLeave"),
          tone: "danger",
        });
        if (!discard) return false;
      }
      readSequence.current++;
      selectedAnchor.current = null;
      setOpenFile(null);
      setLocalLinkTarget(null);
      setSpreadsheetData(null);
      setOfficeData(null);
      setEditorDirty(false);
      setExternalConflict(false);
      setContextMenu(null);
      if (target !== undefined) {
        setCurrentDir(target);
        setSearchQuery("");
      }
      return true;
    },
    [openFile]
  );

  const previousCategory = useRef(category);
  useEffect(() => {
    if (previousCategory.current === category) return;
    if (requestedFilePath || (directoryRequest && handledDirectory.current !== directoryRequest.seq)) return;
    previousCategory.current = category;
    void returnToDirectory();
  }, [category]);

  useEffect(() => {
    if (!active || !projectRoot || !directoryRequest || handledDirectory.current === directoryRequest.seq)
      return;
    handledDirectory.current = directoryRequest.seq;
    const { relativePath } = directoryRequest;
    if (relativePath.startsWith("/") || relativePath.split("/").includes("..")) {
      onNavigationCancelled?.();
      return;
    }
    const target = relativePath ? `${projectRoot.replace(/\/+$/, "")}/${relativePath}` : projectRoot;
    let cancelled = false;
    void returnToDirectory(category === "all" || category === "inbox" ? target : undefined).then((ok) => {
      if (cancelled) return;
      if (ok) {
        previousCategory.current = category;
      } else {
        onNavigationCancelled?.();
        if (openFile) onLocationChange?.(openFile.relativePath, false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    active,
    projectRoot,
    category,
    directoryRequest,
    returnToDirectory,
    openFile,
    onLocationChange,
    onNavigationCancelled,
  ]);

  const isInsideInboxSubdir = Boolean(
    isInboxTab &&
      inboxDirPath &&
      currentDir &&
      (currentDir.startsWith(`${inboxDirPath}/`) || currentDir.startsWith(`${inboxDirPath}\\`))
  );

  const locationPath =
    openFile?.relativePath ??
    (projectRoot && currentDir && (!isInboxTab || isInsideInboxSubdir)
      ? currentDir.slice(projectRoot.length).replace(/^\/+/, "")
      : null);
  const locationIsDirectory = !openFile;
  useEffect(() => {
    if (!active || (requestedFilePath && requestedFilePath !== openFile?.path)) return;
    onLocationChange?.(locationPath, locationIsDirectory);
  }, [active, locationPath, locationIsDirectory, requestedFilePath, openFile?.path, onLocationChange]);

  useEffect(() => {
    if (!active) setContextMenu(null);
  }, [active]);

  const projectDirs = useMemo(
    () => collectProjectDirs(projectRoot, dirEntries, allProjectFiles),
    [projectRoot, dirEntries, allProjectFiles]
  );

  const visibleEntries = useMemo(
    () =>
      filterAndSortSpaceEntries({
        isInboxTab: isInboxTab && !isInsideInboxSubdir,
        inboxEntries,
        dirEntries,
        allProjectFiles,
        searchQuery,
        sortBy,
        sortDir,
        userPickedSort,
      }),
    [
      isInboxTab,
      isInsideInboxSubdir,
      inboxEntries,
      dirEntries,
      allProjectFiles,
      searchQuery,
      sortBy,
      sortDir,
      userPickedSort,
    ]
  );

  const openEntry = useCallback(
    async (
      entry: FileEntry,
      mode: MarkdownEditorMode = "preview",
      reason: "open" | "reload" | "watch" = "open",
      requireOriginal = false
    ) => {
      if (!projectRoot) return false;
      if (entry.isDirectory) {
        if (isSpaceInboxRootDir(entry)) {
          const left = await returnToDirectory(projectRoot);
          if (left) handleSelectTopTab("inbox");
          return left;
        }
        return returnToDirectory(entry.path);
      }
      if (openFile?.path === entry.path && reason === "open") return true;
      if (reason === "open" && openFile && dirtyRef.current && !(await flushAllAutoSaves("space"))) {
        const discard = await confirmAction({
          title: translate("sf.space.autoSaveFailedTitle"),
          description: translate("sf.space.discardAndSwitchDesc"),
          confirmLabel: translate("sf.space.discardAndSwitch"),
          tone: "danger",
        });
        if (!discard) return false;
      }

      const watching = reason === "watch";
      const watchRead = ++watchReadSequence.current;
      const sequence = watching ? readSequence.current : ++readSequence.current;
      if (!watching) setStatusMessage(null);
      try {
        const identity = await window.veloom.files
          .inspectProjectFile(entry.path, projectRoot)
          .catch(() => null);
        const expected = visitedFiles.current.get(entry.path);
        if (!identity || (requireOriginal && expected && identity !== expected)) {
          throw new Error(translate("sf.space.fileUnavailable", { name: entry.name }));
        }
        const kind = classifyFileEntry(entry);
        const isChart = isChartFileName(entry.name);
        const isSvg = entry.ext.toLowerCase() === ".svg";
        const text =
          isChart ||
          kind === "mindmap" ||
          (kind !== "spreadsheet" &&
            kind !== "office" &&
            (isSvg || kind !== "media") &&
            (canReviewDraftFile(entry.ext) || isTextReviewableExt(entry.ext)));
        const nextSpreadsheet =
          !isChart && kind === "spreadsheet"
            ? await window.veloom.files.readSpreadsheet(entry.path, projectRoot)
            : null;
        const nextOffice =
          kind === "office" ? await window.veloom.files.readOfficePreview(entry.path, projectRoot) : null;
        const snapshot = text ? await window.veloom.files.readText(entry.path, projectRoot) : null;
        if (sequence !== readSequence.current) return false;
        if (watching) {
          if (watchRead !== watchReadSequence.current) return false;
          if (snapshot && snapshot.revision === revisionRef.current) return false;
          if (dirtyRef.current) {
            setExternalConflict(true);
            return false;
          }
        }
        if (!watching) watchReadSequence.current++;
        if (reason === "open") selectedAnchor.current = null;
        if (reason === "reload") {
          if (snapshot) clearEditorDraft(entry.path, kind === "mindmap" ? "map" : "md");
          setDiskReloadVersion((v) => v + 1);
        }
        const visited = visitedFiles.current;
        visited.delete(entry.path);
        visited.set(entry.path, identity);
        if (visited.size > 64) visited.delete(visited.keys().next().value!);
        setOpenFile(entry);
        setMediaZoom(1);
        setFileContent(snapshot?.content ?? "");
        const nextRev = snapshot?.revision ?? "";
        revisionRef.current = nextRev;
        setRevision(nextRev);
        setSpreadsheetData(nextSpreadsheet);
        setOfficeData(nextOffice);
        setInitialEditorMode(mode);
        setExternalConflict(false);
        setEditorDirty(false);
        return true;
      } catch (error) {
        if (sequence === readSequence.current) {
          setStatusMessage(
            translate("sf.space.readFailed", {
              message: error instanceof Error ? error.message : String(error),
            })
          );
        }
        return false;
      }
    },
    [projectRoot, openFile, returnToDirectory, handleSelectTopTab]
  );

  useEffect(() => {
    if (!active || !openFile || !projectRoot) return;
    void window.veloom.files.watchFile(openFile.path, projectRoot).catch(() => {});
    return () => {
      void window.veloom.files.unwatchFile(openFile.path, projectRoot).catch(() => {});
      void window.veloom.files.setActiveCanvas(projectRoot, null).catch(() => {});
    };
  }, [active, openFile?.path, projectRoot]);

  const canvas = useMemo<ActiveCanvasState | null>(() => {
    if (!openFile) return null;
    const cat = classifyFileEntry(openFile);
    const kind =
      cat === "mindmap" || cat === "spreadsheet"
        ? cat
        : cat === "office"
          ? (officeData?.kind ?? "office")
          : isMarkdownExt(openFile.ext)
            ? "markdown"
            : canReviewDraftFile(openFile.ext) || isTextReviewableExt(openFile.ext)
              ? "text"
              : "other";
    return {
      filePath: openFile.path,
      targetId: openFile.relativePath,
      title: openFile.name,
      kind,
      revision: revision || undefined,
    };
  }, [openFile, revision, officeData?.kind]);

  const recordAnchor = useCallback(
    (value: CanvasAnchor) => {
      if (!canvas || !projectRoot) return;
      selectedAnchor.current = { filePath: canvas.filePath, value };
      if (activeRef.current) {
        void window.veloom.files.setActiveCanvas(projectRoot, { ...canvas, ...value }).catch(() => {});
      }
    },
    [canvas, projectRoot]
  );

  const handleOfficeAnchor = useCallback(
    (anchor: OfficeAnchorPayload | null) => {
      recordAnchor(anchor ?? {});
    },
    [recordAnchor]
  );

  useEffect(() => {
    if (!active || !canvas || !projectRoot) return;
    const anchor = selectedAnchor.current?.filePath === canvas.filePath ? selectedAnchor.current.value : {};
    void window.veloom.files.setActiveCanvas(projectRoot, { ...canvas, ...anchor }).catch(() => {});
  }, [active, projectRoot, canvas]);

  // React to live disk change notifications
  useEffect(() => {
    // spaceAutoRefreshOnSignal
    if (!projectRoot || !fileChangedSignal?.filePath) return;
    const normRoot = projectRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    const normChanged = fileChangedSignal.filePath.replace(/\\/g, "/");
    if (normChanged === normRoot || normChanged.startsWith(`${normRoot}/`)) {
      bumpOrganizerTree();
      void refreshFiles();
    }
  }, [fileChangedSignal, projectRoot, refreshFiles, bumpOrganizerTree]);

  useEffect(() => {
    if (!fileChangedSignal || !openFile || !projectRoot) return;
    if (fileChangedSignal.filePath !== openFile.path) return;
    void openEntry(openFile, initialEditorMode, "watch", true).then((loaded) => {
      if (loaded) toast.info(translate("sf.space.syncedExternal"));
    });
  }, [fileChangedSignal?.seq]);

  const handledFileRequest = useRef<string | null>(null);
  useEffect(() => {
    if (!requestedFilePath) {
      handledFileRequest.current = null;
      return;
    }
    if (!active || !projectRoot || handledFileRequest.current === requestedFilePath) return;
    handledFileRequest.current = requestedFilePath;
    const prefix = `${projectRoot.replace(/\/+$/, "")}/`;
    if (!requestedFilePath.startsWith(prefix)) {
      onNavigationCancelled?.();
      onConsumeRequestedFile?.();
      return;
    }
    const rel = requestedFilePath.slice(prefix.length);
    const name = rel.split("/").pop() || rel;
    const dot = name.lastIndexOf(".");
    void openEntry(
      {
        name,
        path: requestedFilePath,
        relativePath: rel,
        isDirectory: false,
        size: 0,
        ext: dot >= 0 ? name.slice(dot).toLowerCase() : "",
      },
      "preview",
      "open",
      true
    ).then((result) => {
      if (handledFileRequest.current !== requestedFilePath) return;
      if (result === true) {
        previousCategory.current = category;
      } else {
        onNavigationCancelled?.();
      }
      onConsumeRequestedFile?.();
    });
  }, [
    active,
    category,
    requestedFilePath,
    projectRoot,
    openEntry,
    openFile,
    onConsumeRequestedFile,
    onNavigationCancelled,
    onLocationChange,
  ]);

  useProjectPathChange((change) => {
    if (change.root !== projectRoot) return;
    visitedFiles.current = new Map(
      [...visitedFiles.current].map(([path, id]) => [movedPath(path, change), id])
    );
    setSelectedEntries((entries) => entries.map((entry) => movedEntry(entry, change)));
    setOpenFile((entry) => entry && movedEntry(entry, change));
    setCurrentDir((dir) => dir && movedPath(dir, change));
    setDirEntries((entries) => entries.map((entry) => movedEntry(entry, change)));
    setInboxEntries((entries) => entries.map((entry) => movedEntry(entry, change)));
    setAllProjectFiles((entries) => entries.map((entry) => movedEntry(entry, change)));
    if (selectedAnchor.current)
      selectedAnchor.current.filePath = movedPath(selectedAnchor.current.filePath, change);
  });

  const selection = useMemo(
    () => spaceSelection(selectedEntries, visibleEntries),
    [selectedEntries, visibleEntries]
  );

  const {
    handleCreateSubmit,
    handleRenameSubmit,
    handleDelete,
    handleDuplicate,
    openMoveDialog,
    handleMoveConfirm,
    handleDirectMove,
    handleBatchDelete,
    handleImport,
  } = createSpaceFileMutations({
    projectRoot,
    currentDir,
    isInboxTab,
    inboxDirPath,
    openFile,
    createModal,
    createName,
    renameTarget,
    renameValue,
    moveTargets,
    moveDestination,
    moving,
    selectedPaths: selection.paths,
    hiddenPaths: selection.hidden,
    knownEntries: [...dirEntries, ...inboxEntries, ...allProjectFiles],
    setCreateModal,
    setCreateName,
    setRenameTarget,
    setRenameValue,
    setMoveTargets,
    setMoveDestination,
    setMoving,
    setOpenFile,
    clearSelected: (removed) =>
      setSelectedEntries((prev) => (removed ? prev.filter((entry) => !removed.has(entry.path)) : [])),
    setSelectionMode,
    setStatusMessage,
    showToast: toast.show,
    onTreeMutated: bumpOrganizerTree,
    refreshFiles,
    openEntry,
  });

  function toggleSelectPath(filePath: string) {
    const entry = visibleEntries.find((candidate) => candidate.path === filePath);
    if (!entry) return;
    setSelectedEntries((prev) =>
      prev.some((item) => item.path === filePath)
        ? prev.filter((item) => item.path !== filePath)
        : [...prev, entry]
    );
  }

  const breadcrumbs = useMemo(() => buildSpaceBreadcrumbs(project, currentDir), [project, currentDir]);

  const clearSelection = useCallback(() => {
    setSelectionMode(false);
    setSelectedEntries([]);
  }, []);
  const officeHandlers = useSpaceOfficeHandlers({
    project,
    selectedFileEntries: selection.files,
    refreshFiles,
    setStatusMessage,
    clearSelection,
    onOpenFullChat,
  });

  if (!project) {
    return (
      <div className="ext-page">
        <div className="ext-container">
          <div className="empty-state" style={{ marginTop: 64 }}>
            <span className="empty-badge">{t("sf.space.badge")}</span>
            <h2>{t("sf.space.emptyTitle")}</h2>
            <p>{t("sf.space.emptyDesc")}</p>
            <button type="button" className="btn-primary" onClick={onPickProject}>
              <FolderOpen size={14} />
              {t("sf.space.pickFolder")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (openFile) {
    const fileDrafts = drafts.filter((d) => d.status === "pending" && d.filePath === openFile.path);
    return (
      <SpaceViewEditorStage
        key={`${openFile.path}:${diskReloadVersion}`}
        project={project}
        openFile={openFile}
        active={active}
        fileContent={fileContent}
        revision={revision}
        initialEditorMode={initialEditorMode}
        location={
          localLinkTarget?.filePath === openFile.path
            ? localLinkTarget.location
            : searchTarget?.filePath === openFile.path
              ? searchTarget.location
              : undefined
        }
        spreadsheetData={spreadsheetData}
        officeData={officeData}
        mediaZoom={mediaZoom}
        externalConflict={externalConflict}
        statusMessage={modalError}
        fileDrafts={fileDrafts}
        inlineAiStatus={inlineAiStatusByFile?.[openFile.path] ?? null}
        getSelectedAnchor={() =>
          selectedAnchor.current?.filePath === openFile.path ? selectedAnchor.current.value : undefined
        }
        onReturnToDirectory={() => {
          void returnToDirectory();
        }}
        onReloadFromDisk={(preserveDraft) =>
          openEntry(openFile, initialEditorMode, preserveDraft ? "watch" : "reload")
        }
        onDismissConflict={() => setExternalConflict(false)}
        onChangeMediaZoom={setMediaZoom}
        onUpdateSavedContent={(nextContent, nextRevision, message) => {
          if (nextRevision !== undefined) {
            revisionRef.current = nextRevision;
            setRevision(nextRevision);
          }
          setFileContent(nextContent);
          setExternalConflict(false);
          if (message) setStatusMessage(message);
        }}
        onStatusMessage={setStatusMessage}
        onDirtyChange={setEditorDirty}
        onRecordAnchor={recordAnchor}
        onHandleOfficeAnchor={handleOfficeAnchor}
        onOpenLocalEntry={(entry, loc) => {
          setLocalLinkTarget(loc ? { filePath: entry.path, location: { ...loc } } : null);
          void openEntry(entry);
        }}
        onRefreshDrafts={onRefreshDrafts}
        onRefreshFiles={refreshFiles}
        onAskAiInChat={onAskAiInChat}
        onInlineAiRewrite={onInlineAiRewrite}
        onOpenInlineAiReply={onOpenInlineAiReply}
        onOpenFullChat={
          onOpenFullChat &&
          ((prompt, path) =>
            onOpenFullChat(prompt, path, undefined, path ? visitedFiles.current.get(path) : undefined))
        }
      />
    );
  }

  return (
    <>
      <SpaceViewCatalog
        project={project}
        projects={projects}
        activeTab={effectiveTab}
        inboxCount={inboxEntries.length}
        onSelectTopTab={handleSelectTopTab}
        active={active}
        currentDir={currentDir}
        breadcrumbs={breadcrumbs}
        visibleEntries={visibleEntries}
        projectDirs={projectDirs}
        loading={loading}
        searchQuery={searchQuery}
        sortBy={sortBy}
        sortDir={sortDir}
        viewMode={viewMode}
        showHidden={showHidden}
        selectionMode={selectionMode}
        selection={selection}
        organizerOpen={organizerOpen}
        organizerRefreshVersion={organizerRefreshVersion}
        statusMessage={modalError}
        contextMenu={contextMenu}
        moveTargets={moveTargets}
        moveDestination={moveDestination}
        moving={moving}
        createModal={createModal}
        createName={createName}
        renameTarget={renameTarget}
        renameValue={renameValue}
        onChangeSearchQuery={setSearchQuery}
        onChangeViewMode={setViewMode}
        onChangeSort={(key) => {
          setUserPickedSort(true);
          if (sortBy === key) setSortDir((current) => (current === "asc" ? "desc" : "asc"));
          else {
            setSortBy(key);
            setSortDir(key === "name" ? "asc" : "desc");
          }
        }}
        onToggleSelectionMode={() => {
          setSelectionMode((current) => !current);
          setSelectedEntries([]);
        }}
        onExitSelectionMode={clearSelection}
        onToggleOrganizer={() => setOrganizerOpen((current) => !current)}
        onCloseOrganizer={() => setOrganizerOpen(false)}
        onDirectMove={handleDirectMove}
        onOrganizerFolderCreated={async () => {
          bumpOrganizerTree();
          await refreshFiles();
        }}
        onToggleShowHidden={() => setShowHidden((current) => !current)}
        onRefreshFiles={() => {
          bumpOrganizerTree();
          void refreshFiles();
        }}
        onSelectProject={onSelectProject}
        onPickProject={onPickProject}
        onNavigateParent={(targetPath) => {
          void returnToDirectory(targetPath);
        }}
        onOpenEntry={(entry) => void openEntry(entry)}
        onToggleSelectPath={toggleSelectPath}
        onSelectAllOrNone={() => setSelectedEntries(selection.toggleVisible())}
        onOpenCreateModal={(kind) => {
          setCreateName("");
          setStatusMessage(null);
          setCreateModal(kind);
        }}
        onCloseCreateModal={() => setCreateModal(null)}
        onChangeCreateName={setCreateName}
        onSubmitCreate={() => void handleCreateSubmit()}
        onImport={() => void handleImport()}
        onOpenRename={(entry) => {
          setStatusMessage(null);
          setRenameTarget(entry);
          setRenameValue(entry.name);
        }}
        onCloseRename={() => setRenameTarget(null)}
        onChangeRenameValue={setRenameValue}
        onSubmitRename={() => void handleRenameSubmit()}
        onOpenMoveDialog={openMoveDialog}
        onCloseMoveDialog={() => setMoveTargets(null)}
        onChangeMoveDestination={setMoveDestination}
        onConfirmMove={() => void handleMoveConfirm()}
        onDuplicate={(entry) => void handleDuplicate(entry)}
        onDelete={(entry) => void handleDelete(entry)}
        onBatchDelete={() => void handleBatchDelete()}
        onBatchOfficeAction={officeHandlers.handleBatchOfficeAction}
        onConvertEntryToOffice={(entry, format) =>
          void officeHandlers.handleConvertEntryToOffice(entry, format)
        }
        onSetContextMenu={setContextMenu}
        onAttachEntryToChat={onAttachEntryToChat}
      />
    </>
  );
}
