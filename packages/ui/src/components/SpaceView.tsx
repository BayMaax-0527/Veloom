import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen } from "lucide-react";
import { isMarkdownExt, isTextReviewableExt } from "../../../shared/src/AttachmentTypes.js";
import { createDefaultMindMap } from "../../../shared/src/Mindmap.js";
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
import { canReviewDraftFile } from "./EditorDrafts.js";
import { useFloatingToast } from "./FloatingToast.js";
import type { FileMenuAnchor } from "./FileActionMenu.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";
import { useSpaceOfficeHandlers } from "./SpaceOfficeActions.js";
import { SpaceViewCatalog } from "./SpaceViewCatalog.js";
import { SpaceViewEditorStage } from "./SpaceViewEditorStage.js";
import {
  classifyFileEntry,
  naturalCollator,
  type CanvasAnchor,
  type SpaceCategory,
} from "./SpaceViewHelpers.js";

export { classifyFileEntry, type SpaceCategory } from "./SpaceViewHelpers.js";

interface Props {
  project: ProjectRecord | null;
  projects: ProjectRecord[];
  category: SpaceCategory;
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
  loomEnabled?: boolean;
  onDistillFileToLoom?: (entry: FileEntry) => void;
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
  onOpenFullChat?: (promptText: string, filePath?: string, extraFilePaths?: string[]) => void;
}

export function SpaceView({
  project,
  projects,
  category,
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
  loomEnabled = false,
  onDistillFileToLoom,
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
  const [currentDir, setCurrentDir] = useState<string | null>(project?.path ?? null);
  const [dirEntries, setDirEntries] = useState<FileEntry[]>([]);
  const [allProjectFiles, setAllProjectFiles] = useState<FileEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [sortBy, setSortBy] = useState<"name" | "mtime" | "size">("name");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const [showHidden, setShowHidden] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [moveTargets, setMoveTargets] = useState<string[] | null>(null);
  const [moveDestination, setMoveDestination] = useState<string>("");
  const [moving, setMoving] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ anchor: FileMenuAnchor; entry: FileEntry } | null>(null);

  // Opened file state
  const [openFile, setOpenFile] = useState<FileEntry | null>(null);
  const [fileContent, setFileContent] = useState("");
  const [revision, setRevision] = useState("");
  const [initialEditorMode, setInitialEditorMode] = useState<MarkdownEditorMode>("preview");
  const [spreadsheetData, setSpreadsheetData] = useState<SpreadsheetPreviewData | null>(null);
  const [officeData, setOfficeData] = useState<OfficePreviewData | null>(null);
  const [mediaZoom, setMediaZoom] = useState(1);
  const [editorDirty, setEditorDirty] = useState(false);
  const [externalConflict, setExternalConflict] = useState(false);
  const readSequence = useRef(0);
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
      if (msg.includes("失败") || msg.includes("冲突") || msg.includes("错误")) {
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
  const previousProject = useRef(projectRoot);

  useEffect(() => {
    if (previousProject.current === projectRoot) return;
    previousProject.current = projectRoot;
    readSequence.current++;
    selectedAnchor.current = null;
    setCurrentDir(projectRoot);
    setOpenFile(null);
    setFileContent("");
    setSpreadsheetData(null);
    setOfficeData(null);
    setSearchQuery("");
    setStatusMessage(null);
    setSelectedPaths([]);
    setMoveTargets(null);
    setSelectionMode(false);
  }, [projectRoot]);

  const refreshFiles = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    if (!projectRoot) {
      setDirEntries([]);
      setAllProjectFiles([]);
      onCategoryCountsChange?.({
        all: 0,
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
      if (sequence !== refreshSequence.current) return;
      setDirEntries(dirList);
      setAllProjectFiles(recursiveList);
      const nextCounts: Record<SpaceCategory, number> = {
        all: recursiveList.length,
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
  }, [projectRoot, currentDir, showHidden, onCategoryCountsChange]);

  useEffect(() => {
    void refreshFiles();
  }, [refreshFiles]);

  const returnToDirectory = useCallback(
    async (target?: string): Promise<boolean> => {
      if (openFile && dirtyRef.current && !(await flushAllAutoSaves("space"))) {
        const discard = await confirmAction({
          title: "当前文件自动保存失败",
          description: "是否放弃未保存修改并返回文件列表？",
          confirmLabel: "放弃并离开",
          tone: "danger",
        });
        if (!discard) return false;
      }
      readSequence.current++;
      selectedAnchor.current = null;
      setOpenFile(null);
      setSpreadsheetData(null);
      setOfficeData(null);
      setEditorDirty(false);
      setExternalConflict(false);
      setContextMenu(null);
      if (target !== undefined) {
        setCurrentDir(target);
        setSearchQuery("");
        setSelectedPaths([]);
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
    let cancelled = false;
    void returnToDirectory().then((ok) => {
      if (!cancelled && ok) setSelectedPaths([]);
    });
    return () => {
      cancelled = true;
    };
  }, [category]);

  useEffect(() => {
    if (!active || !projectRoot || !directoryRequest || handledDirectory.current === directoryRequest.seq) return;
    handledDirectory.current = directoryRequest.seq;
    const { relativePath } = directoryRequest;
    if (relativePath.startsWith("/") || relativePath.split("/").includes("..")) return;
    const target = relativePath ? `${projectRoot.replace(/\/$/, "")}/${relativePath}` : projectRoot;
    let cancelled = false;
    void returnToDirectory(category === "all" ? target : undefined).then((ok) => {
      if (cancelled) return;
      if (ok) {
        previousCategory.current = category;
      } else if (openFile) {
        onNavigationCancelled?.();
        onLocationChange?.(openFile.relativePath, false);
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

  const locationPath =
    openFile?.relativePath ??
    (projectRoot && currentDir && category === "all"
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

  const projectDirs = useMemo(() => {
    if (!projectRoot) return [];
    const set = new Set<string>([projectRoot]);
    for (const d of dirEntries) {
      if (d.isDirectory) set.add(d.path);
    }
    for (const f of allProjectFiles) {
      const idx = f.relativePath.lastIndexOf("/");
      if (idx > 0) {
        const parts = f.relativePath.slice(0, idx).split("/");
        let acc = projectRoot.replace(/\/$/, "");
        for (const p of parts) {
          acc = `${acc}/${p}`;
          set.add(acc);
        }
      }
    }
    return Array.from(set).sort((a, b) => naturalCollator.compare(a, b));
  }, [projectRoot, dirEntries, allProjectFiles]);

  const visibleEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let base: FileEntry[];
    if (category === "all" && !q) {
      base = dirEntries;
    } else if (category === "all" && q) {
      base = allProjectFiles.filter(
        (f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q)
      );
    } else {
      base = allProjectFiles.filter((f) => classifyFileEntry(f) === category);
      if (q) {
        base = base.filter(
          (f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q)
        );
      }
    }
    const factor = sortDir === "asc" ? 1 : -1;
    return [...base].sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      if (sortBy === "size") return (a.size - b.size) * factor || naturalCollator.compare(a.name, b.name);
      if (sortBy === "mtime") {
        return ((a.mtimeMs ?? 0) - (b.mtimeMs ?? 0)) * factor || naturalCollator.compare(a.name, b.name);
      }
      return naturalCollator.compare(a.name, b.name) * factor;
    });
  }, [category, searchQuery, dirEntries, allProjectFiles, sortBy, sortDir]);

  const openEntry = useCallback(
    async (entry: FileEntry, mode: MarkdownEditorMode = "preview", reason: "open" | "reload" | "watch" = "open") => {
      if (!projectRoot) return false;
      if (entry.isDirectory) return returnToDirectory(entry.path);
      if (openFile?.path === entry.path && reason === "open") return true;
      if (reason === "open" && openFile && dirtyRef.current && !(await flushAllAutoSaves("space"))) {
        const discard = await confirmAction({
          title: "当前文件自动保存失败",
          description: "是否放弃未保存修改并打开所选文件？",
          confirmLabel: "放弃并切换",
          tone: "danger",
        });
        if (!discard) return false;
      }

      const watching = reason === "watch";
      const watchRead = ++watchReadSequence.current;
      const sequence = watching ? readSequence.current : ++readSequence.current;
      if (!watching) setStatusMessage(null);
      try {
        const kind = classifyFileEntry(entry);
        const isSvg = entry.ext.toLowerCase() === ".svg";
        const text =
          kind === "mindmap" ||
          (kind !== "spreadsheet" &&
            kind !== "office" &&
            (isSvg || kind !== "media") &&
            (canReviewDraftFile(entry.ext) || isTextReviewableExt(entry.ext)));
        const nextSpreadsheet =
          kind === "spreadsheet" ? await window.veloom.files.readSpreadsheet(entry.path, projectRoot) : null;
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
        if (reason === "reload") setDiskReloadVersion((v) => v + 1);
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
          setStatusMessage(`读取失败：${error instanceof Error ? error.message : String(error)}`);
        }
        return false;
      }
    },
    [projectRoot, openFile, returnToDirectory]
  );

  useEffect(() => {
    if (!active || !openFile || !projectRoot) return;
    void window.veloom.files.watchFile(openFile.path, projectRoot).catch(() => {});
    return () => {
      void window.veloom.files.unwatchFile().catch(() => {});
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
          ? officeData?.kind ?? "office"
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
    if (!fileChangedSignal || !openFile || !projectRoot) return;
    if (fileChangedSignal.filePath !== openFile.path) return;
    void openEntry(openFile, initialEditorMode, "watch").then((loaded) => {
      if (loaded) toast.info("已同步外部文件更新");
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
    const prefix = `${projectRoot.replace(/\/$/, "")}/`;
    if (!requestedFilePath.startsWith(prefix)) {
      onConsumeRequestedFile?.();
      return;
    }
    const rel = requestedFilePath.slice(prefix.length);
    const name = rel.split("/").pop() || rel;
    const dot = name.lastIndexOf(".");
    void openEntry({
      name,
      path: requestedFilePath,
      relativePath: rel,
      isDirectory: false,
      size: 0,
      ext: dot >= 0 ? name.slice(dot).toLowerCase() : "",
    }).then((result) => {
      if (handledFileRequest.current !== requestedFilePath) return;
      if (result === true) previousCategory.current = category;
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

  async function handleCreateSubmit() {
    if (!projectRoot || !createModal) return;
    try {
      const raw = createName.trim();
      if (!raw) return;
      const safe = raw.replace(/[\\/:*?"<>|]/g, "-");
      const baseDir = currentDir && currentDir.startsWith(projectRoot) ? currentDir : projectRoot;

      if (createModal === "folder") {
        const target = `${baseDir.replace(/\/$/, "")}/${safe}`;
        await window.veloom.files.createDir(target, projectRoot);
        setCreateModal(null);
        setCreateName("");
        await refreshFiles();
        return;
      }

      if (createModal === "markdown") {
        const fileName = safe.endsWith(".md") ? safe : `${safe}.md`;
        const fullPath = `${baseDir.replace(/\/$/, "")}/${fileName}`;
        const title = fileName.replace(/\.md$/i, "");
        const starter = `# ${title}\n\n`;
        await window.veloom.files.createText(fullPath, projectRoot, starter);
        setCreateModal(null);
        setCreateName("");
        await refreshFiles();
        const rel = fullPath.slice(projectRoot.length).replace(/^\/+/, "");
        await openEntry(
          { name: fileName, path: fullPath, relativePath: rel, isDirectory: false, size: starter.length, ext: ".md" },
          "rich"
        );
        return;
      }

      if (createModal === "mindmap") {
        const fileName = safe.endsWith(".mindmap.json") ? safe : `${safe}.mindmap.json`;
        const fullPath = `${baseDir.replace(/\/$/, "")}/${fileName}`;
        const title = fileName.replace(/\.mindmap\.json$/i, "");
        const doc = createDefaultMindMap(title);
        const rawJson = JSON.stringify(doc, null, 2);
        await window.veloom.files.createText(fullPath, projectRoot, rawJson);
        setCreateModal(null);
        setCreateName("");
        await refreshFiles();
        const rel = fullPath.slice(projectRoot.length).replace(/^\/+/, "");
        await openEntry(
          {
            name: fileName,
            path: fullPath,
            relativePath: rel,
            isDirectory: false,
            size: rawJson.length,
            ext: ".json",
          },
          "edit"
        );
      }
    } catch (error) {
      setStatusMessage(`创建失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function handleRenameSubmit() {
    if (!projectRoot || !renameTarget || !renameValue.trim()) return;
    try {
      await window.veloom.files.renameItem(renameTarget.path, renameValue.trim(), projectRoot);
      setRenameTarget(null);
      setRenameValue("");
      await refreshFiles();
    } catch (error) {
      setStatusMessage(`重命名失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function handleDelete(entry: FileEntry) {
    if (!projectRoot) return;
    await window.veloom.files.deleteItem(entry.path, projectRoot);
    if (openFile?.path === entry.path) {
      setOpenFile(null);
    }
    setSelectedPaths((prev) => prev.filter((p) => p !== entry.path));
    setStatusMessage(`已移至废纸篓：${entry.name}`);
    await refreshFiles();
  }

  async function handleDuplicate(entry: FileEntry) {
    if (!projectRoot) return;
    try {
      const res = await window.veloom.files.duplicateItem(entry.path, projectRoot);
      if (res.ok) {
        setStatusMessage(`已创建副本：${res.newPath.split("/").pop() ?? ""}`);
        await refreshFiles();
      }
    } catch (error) {
      setStatusMessage(`复制失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function openMoveDialog(paths: string[]) {
    if (!projectRoot || paths.length === 0) return;
    setMoveTargets(paths);
    setMoveDestination(projectRoot);
  }

  async function handleMoveConfirm() {
    if (moving || !projectRoot || !moveTargets?.length || !moveDestination) return;
    setMoving(true);
    try {
      const res = await window.veloom.files.moveItems(moveTargets, moveDestination, projectRoot);
      if (res.error) {
        const completed = new Set(res.moved.map((item) => item.from));
        setSelectedPaths((paths) => paths.filter((path) => !completed.has(path)));
        const destinations = res.moved.map((item) => item.to.slice(projectRoot.length + 1)).join("、");
        setStatusMessage(`已移动 ${res.moved.length} 项（${destinations}）。其余项目移动中断：${res.error}`);
      } else {
        setSelectedPaths([]);
        setSelectionMode(false);
        setStatusMessage(`已移动 ${res.moved.length} 项到目标目录`);
      }
    } catch (error) {
      setStatusMessage(`移动失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setMoveTargets(null);
      setMoving(false);
      await refreshFiles();
    }
  }

  async function handleBatchDelete() {
    if (!projectRoot || selectedPaths.length === 0) return;
    if (
      !(await confirmAction({
        title: `移至废纸篓？`,
        description: `确定将选中的 ${selectedPaths.length} 项移至系统废纸篓吗？`,
        confirmLabel: "移至废纸篓",
        tone: "danger",
      }))
    ) {
      return;
    }
    for (const target of selectedPaths) {
      await window.veloom.files.deleteItem(target, projectRoot);
    }
    setStatusMessage(`已将 ${selectedPaths.length} 项移至废纸篓`);
    setSelectedPaths([]);
    setSelectionMode(false);
    await refreshFiles();
  }

  function toggleSelectPath(filePath: string) {
    setSelectedPaths((prev) => (prev.includes(filePath) ? prev.filter((p) => p !== filePath) : [...prev, filePath]));
  }

  async function handleImport() {
    if (!projectRoot) return;
    const baseDir = currentDir && currentDir.startsWith(projectRoot) ? currentDir : projectRoot;
    const res = await window.veloom.files.importFiles(baseDir, projectRoot);
    if (res.imported.length > 0) {
      setStatusMessage(`已导入 ${res.imported.length} 个文件`);
      await refreshFiles();
    }
  }

  const breadcrumbs = useMemo(() => {
    if (!project || !currentDir) return [];
    const rel = currentDir.startsWith(project.path)
      ? currentDir.slice(project.path.length).replace(/^\/+/, "")
      : "";
    const parts = rel ? rel.split("/") : [];
    const items: Array<{ label: string; path: string }> = [{ label: project.name, path: project.path }];
    let acc = project.path;
    for (const part of parts) {
      acc = `${acc.replace(/\/$/, "")}/${part}`;
      items.push({ label: part, path: acc });
    }
    return items;
  }, [project, currentDir]);

  const selectedFileEntries = useMemo(
    () => visibleEntries.filter((entry) => !entry.isDirectory && selectedPaths.includes(entry.path)),
    [visibleEntries, selectedPaths]
  );
  const clearSelection = useCallback(() => {
    setSelectionMode(false);
    setSelectedPaths([]);
  }, []);
  const officeHandlers = useSpaceOfficeHandlers({
    project,
    selectedFileEntries,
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
            <span className="empty-badge">空间</span>
            <h2>先打开一个本地项目文件夹</h2>
            <p>空间直接映射你的本地项目目录，可随时新建、预览、编辑与管理 Markdown 文档、思维导图、表格和各类文件。</p>
            <button type="button" className="btn-primary" onClick={onPickProject}>
              <FolderOpen size={14} />
              选择本地项目文件夹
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
        location={searchTarget?.filePath === openFile.path ? searchTarget.location : undefined}
        spreadsheetData={spreadsheetData}
        officeData={officeData}
        mediaZoom={mediaZoom}
        externalConflict={externalConflict}
        statusMessage={modalError}
        fileDrafts={fileDrafts}
        loomEnabled={loomEnabled}
        inlineAiStatus={inlineAiStatusByFile?.[openFile.path] ?? null}
        getSelectedAnchor={() =>
          selectedAnchor.current?.filePath === openFile.path ? selectedAnchor.current.value : undefined
        }
        onReturnToDirectory={() => {
          void returnToDirectory();
        }}
        onReloadFromDisk={() => openEntry(openFile, initialEditorMode, "reload")}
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
        onOpenLocalEntry={(entry) => void openEntry(entry)}
        onRefreshDrafts={onRefreshDrafts}
        onRefreshFiles={refreshFiles}
        onDistillFileToLoom={onDistillFileToLoom}
        onAskAiInChat={onAskAiInChat}
        onInlineAiRewrite={onInlineAiRewrite}
        onOpenInlineAiReply={onOpenInlineAiReply}
        onOpenFullChat={onOpenFullChat}
      />
    );
  }

  return (
    <>
      <SpaceViewCatalog
        project={project}
        projects={projects}
        category={category}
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
        selectedPaths={selectedPaths}
        statusMessage={modalError}
        loomEnabled={loomEnabled}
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
          if (sortBy === key) setSortDir((current) => (current === "asc" ? "desc" : "asc"));
          else {
            setSortBy(key);
            setSortDir(key === "name" ? "asc" : "desc");
          }
        }}
        onToggleSelectionMode={() => {
          setSelectionMode((current) => !current);
          setSelectedPaths([]);
        }}
        onExitSelectionMode={clearSelection}
        onToggleShowHidden={() => setShowHidden((current) => !current)}
        onRefreshFiles={() => void refreshFiles()}
        onSelectProject={onSelectProject}
        onPickProject={onPickProject}
        onNavigateParent={(targetPath) => {
          void returnToDirectory(targetPath);
        }}
        onOpenEntry={(entry) => void openEntry(entry)}
        onToggleSelectPath={toggleSelectPath}
        onSelectAllOrNone={() =>
          setSelectedPaths(
            selectedPaths.length === visibleEntries.length ? [] : visibleEntries.map((entry) => entry.path)
          )
        }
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
        onConvertEntryToOffice={(entry, format) => void officeHandlers.handleConvertEntryToOffice(entry, format)}
        onSetContextMenu={setContextMenu}
        onAttachEntryToChat={onAttachEntryToChat}
        onDistillFileToLoom={onDistillFileToLoom}
      />
    </>
  );
}
