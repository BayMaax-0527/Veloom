import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { confirmAction } from "./ConfirmDialog.js";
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
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Presentation,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  isMarkdownExt,
  isMindMapFileName,
  isOfficeDocExt,
  isSpreadsheetExt,
  isTextReviewableExt,
} from "../../../shared/src/attachment-types.js";
import {
  buildLocalMediaUrl,
  isImageMediaExt,
  isPreviewableMediaExt,
  isVideoMediaExt,
} from "../../../shared/src/media-portals.js";
import { createDefaultMindMap } from "../../../shared/src/mindmap.js";
import type {
  ActiveCanvasState,
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  ProjectRecord,
  SpreadsheetPreviewData,
} from "../../../shared/src/types.js";
import { CodeFileEditor, MarkdownEditor, MindMapCanvas, OfficeDocPreview } from "./LazyDocumentEditors.js";
import { canReviewDraftFile } from "./editorDrafts.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";
import { FileActionMenu, FileMenuButton, type FileMenuAnchor, type FileMenuItem } from "./FileActionMenu.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

export type SpaceCategory = "all" | "markdown" | "mindmap" | "office" | "spreadsheet" | "media" | "other";

interface Props {
  project: ProjectRecord | null;
  category: SpaceCategory;
  active?: boolean;
  directoryRequest?: { relativePath: string; seq: number } | null;
  onLocationChange?: (relativePath: string | null, isDirectory?: boolean) => void;
  onNavigationCancelled?: () => void;
  requestedFilePath?: string | null;
  onConsumeRequestedFile?: () => void;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  drafts?: CanvasDraftRecord[];
  onRefreshDrafts?: () => Promise<void>;
  loomEnabled?: boolean;
  onDistillFileToLoom?: (entry: FileEntry) => void;
  onAttachEntryToChat?: (entry: FileEntry) => void;
  onCategoryCountsChange?: (counts: Record<SpaceCategory, number>) => void;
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
  onOpenFullChat?: (promptText: string, filePath?: string) => void;
}

export function classifyFileEntry(entry: FileEntry): Exclude<SpaceCategory, "all"> {
  if (isMindMapFileName(entry.name)) {
    return "mindmap";
  }
  if (isMarkdownExt(entry.ext)) return "markdown";
  if (isOfficeDocExt(entry.ext)) return "office";
  if (isSpreadsheetExt(entry.ext)) return "spreadsheet";
  if (isPreviewableMediaExt(entry.ext)) return "media";
  return "other";
}

function formatBytes(size: number): string {
  if (size <= 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatModifiedTime(mtimeMs?: number): string {
  if (!mtimeMs) return "";
  try {
    return new Date(mtimeMs).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

type CanvasAnchor = Partial<Omit<ActiveCanvasState, "filePath" | "targetId" | "title" | "revision">>;

function fileQuestion(file: FileEntry, anchor?: CanvasAnchor) {
  const location = [
    anchor?.sheetRange,
    anchor?.mindmapNodePath?.join(" / "),
    anchor?.mindmapNodeId && `节点 ID ${anchor.mindmapNodeId}`,
    anchor?.pageNumber != null && `第 ${anchor.pageNumber} 页`,
    anchor?.regionRect && `区域 ${JSON.stringify(anchor.regionRect)}`,
    anchor?.paragraphIndex != null && `第 ${anchor.paragraphIndex} 段`,
    anchor?.slideNumber != null && `幻灯片 ${anchor.slideNumber}`,
    anchor?.slideBlockId && `内容块 ${anchor.slideBlockId}`,
  ].filter(Boolean).join(" · ");
  const selection = anchor?.selectedText?.trim();
  if (!location && !selection) return `请查看项目文件 \`${file.relativePath}\`：`;
  return `关于文件 \`${file.relativePath}\` 的选区${location ? `（${location}）` : ""}：${selection ? `\n> ${selection.slice(0, 600)}\n` : ""}`;
}

export function SpaceView({
  project,
  category,
  active = true,
  directoryRequest,
  onLocationChange,
  onNavigationCancelled,
  requestedFilePath,
  onConsumeRequestedFile,
  fileChangedSignal,
  drafts = [],
  onRefreshDrafts,
  loomEnabled = false,
  onDistillFileToLoom,
  onAttachEntryToChat,
  onCategoryCountsChange,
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
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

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
      if (sequence === refreshSequence.current) setStatusMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (sequence === refreshSequence.current) setLoading(false);
    }
  }, [projectRoot, currentDir, showHidden, onCategoryCountsChange]);

  useEffect(() => {
    void refreshFiles();
  }, [refreshFiles]);

  const returnToDirectory = useCallback(async (target?: string): Promise<boolean> => {
    if (
      openFile &&
      editorDirty &&
      !(await confirmAction({
        title: `放弃对「${openFile.name}」的修改？`,
        description: "当前文件有尚未保存的更改，返回列表后会丢失这些修改。",
        confirmLabel: "放弃并返回",
        tone: "danger",
      }))
    ) {
      return false;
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
  }, [openFile, editorDirty]);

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
  }, [active, projectRoot, category, directoryRequest, returnToDirectory, openFile, onLocationChange, onNavigationCancelled]);

  const locationPath = openFile?.relativePath ?? (projectRoot && currentDir && category === "all"
    ? currentDir.slice(projectRoot.length).replace(/^\/+/, "") : null);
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
    async (entry: FileEntry, mode: MarkdownEditorMode = "preview", forceReload = false) => {
      if (!projectRoot) return;
      if (entry.isDirectory) return returnToDirectory(entry.path);
      if (openFile?.path === entry.path && !forceReload) return true;
      if (
        !forceReload &&
        openFile &&
        openFile.path !== entry.path &&
        editorDirty &&
        !(await confirmAction({
          title: `放弃对「${openFile.name}」的修改？`,
          description: "当前文件有尚未保存的更改，切换文件后会丢失这些修改。",
          confirmLabel: "放弃并切换",
          tone: "danger",
        }))
      ) {
        return "cancelled";
      }

      const sequence = ++readSequence.current;
      setStatusMessage(null);
      try {
        const kind = classifyFileEntry(entry);
        const isSvg = entry.ext.toLowerCase() === ".svg";
        const text =
          kind === "mindmap" ||
          (kind !== "spreadsheet" && kind !== "office" && (isSvg || kind !== "media") && (canReviewDraftFile(entry.ext) || isTextReviewableExt(entry.ext)));
        const nextSpreadsheet = kind === "spreadsheet" ? await window.veloom.files.readSpreadsheet(entry.path, projectRoot) : null;
        const nextOffice = kind === "office" ? await window.veloom.files.readOfficePreview(entry.path, projectRoot) : null;
        const snapshot = text ? await window.veloom.files.readText(entry.path, projectRoot) : null;
        if (sequence !== readSequence.current) return false;
        if (!forceReload) selectedAnchor.current = null;
        setOpenFile(entry);
        setMediaZoom(1);
        setFileContent(snapshot?.content ?? "");
        setRevision(snapshot?.revision ?? "");
        setSpreadsheetData(nextSpreadsheet);
        setOfficeData(nextOffice);
        setInitialEditorMode(mode);
        setExternalConflict(false);
        setEditorDirty(false);
        return true;
      } catch (error) {
        if (sequence === readSequence.current) setStatusMessage(`读取失败：${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    [projectRoot, openFile, editorDirty, returnToDirectory]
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
    const category = classifyFileEntry(openFile);
    const kind = category === "mindmap" || category === "spreadsheet" ? category
      : category === "office" ? officeData?.kind ?? "office"
      : isMarkdownExt(openFile.ext) ? "markdown"
      : canReviewDraftFile(openFile.ext) || isTextReviewableExt(openFile.ext) ? "text" : "other";
    return { filePath: openFile.path, targetId: openFile.relativePath, title: openFile.name, kind, revision: revision || undefined };
  }, [openFile, revision, officeData?.kind]);

  const recordAnchor = useCallback((value: CanvasAnchor) => {
    if (!canvas || !projectRoot) return;
    selectedAnchor.current = { filePath: canvas.filePath, value };
    if (activeRef.current) void window.veloom.files.setActiveCanvas(projectRoot, { ...canvas, ...value }).catch(() => {});
  }, [canvas, projectRoot]);

  const handleOfficeAnchor = useCallback((anchor: OfficeAnchorPayload | null) => {
    recordAnchor(anchor ?? {});
  }, [recordAnchor]);

  useEffect(() => {
    if (!active || !canvas || !projectRoot) return;
    const anchor = selectedAnchor.current?.filePath === canvas.filePath ? selectedAnchor.current.value : {};
    void window.veloom.files.setActiveCanvas(projectRoot, { ...canvas, ...anchor }).catch(() => {});
  }, [active, projectRoot, canvas]);

  // React to live disk change notifications
  useEffect(() => {
    if (!fileChangedSignal || !openFile || !projectRoot) return;
    if (fileChangedSignal.filePath !== openFile.path) return;
    if (editorDirty) {
      setExternalConflict(true);
      return;
    }
    void openEntry(openFile, initialEditorMode, true).then((loaded) => {
      if (loaded) setStatusMessage("磁盘文件已由外部更新，已自动刷新内容");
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
    void openEntry({ name, path: requestedFilePath, relativePath: rel, isDirectory: false, size: 0,
      ext: dot >= 0 ? name.slice(dot).toLowerCase() : "" }).then((result) => {
      if (handledFileRequest.current !== requestedFilePath) return;
      if (result === "cancelled" && openFile) {
        onNavigationCancelled?.();
        onLocationChange?.(openFile.relativePath, false);
      } else if (result === true) previousCategory.current = category;
      onConsumeRequestedFile?.();
    });
  }, [active, category, requestedFilePath, projectRoot, openEntry, openFile, onConsumeRequestedFile, onNavigationCancelled, onLocationChange]);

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
        await openEntry({
          name: fileName,
          path: fullPath,
          relativePath: rel,
          isDirectory: false,
          size: rawJson.length,
          ext: ".json",
        }, "edit");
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
    setSelectedPaths((prev) =>
      prev.includes(filePath) ? prev.filter((p) => p !== filePath) : [...prev, filePath]
    );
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

  // Full-width opened file editor / viewer mode
  if (openFile) {
    const kind = classifyFileEntry(openFile);
    const isSvg = openFile.ext.toLowerCase() === ".svg";
    const editable = (canReviewDraftFile(openFile.ext) || isTextReviewableExt(openFile.ext)) && kind !== "mindmap" && kind !== "office" && kind !== "spreadsheet" && (isSvg || kind !== "media");
    const isMarkdownFile = editable && isMarkdownExt(openFile.ext);
    const fileDrafts = drafts.filter((d) => d.status === "pending" && d.filePath === openFile.path);

    const hasDocumentToolbar = kind === "mindmap" || editable || (kind === "office" && Boolean(officeData));
    function askAboutFile(handler: Props["onAskAiInChat"], selectedText?: string) {
      if (!openFile) return;
      const anchor = selectedAnchor.current?.filePath === openFile.path ? selectedAnchor.current.value : undefined;
      handler(fileQuestion(openFile, selectedText ? { ...anchor, selectedText } : anchor), openFile.path);
    }
    function createFromOpenFile(nodeIds?: string[]) {
      if (!openFile) return;
      const scopedNodes = nodeIds && nodeIds.length > 0 ? nodeIds : undefined;
      const sourceLabel = scopedNodes
        ? `${openFile.name} · 所选分支 (${scopedNodes.length} 节点)`
        : openFile.name;
      onAskAiInChat("", openFile.path, {
        nodeIds: scopedNodes,
        promptIntent: "create",
        sourceLabel,
      });
    }
    const fileMenu: FileMenuItem[] = [
      ...(onOpenFullChat ? [{ label: "在完整对话中打开", icon: <MessageSquare size={14} />, run: () => askAboutFile(onOpenFullChat) }] : []),
      ...(loomEnabled && onDistillFileToLoom ? [{ label: "沉淀到脉络", icon: <Layers size={14} />, run: () => onDistillFileToLoom(openFile) }] : []),
      { label: "在访达中显示", icon: <ExternalLink size={14} />, run: () => void window.veloom.files.revealInFinder(openFile.path, project.path) },
      { label: "返回文件列表", icon: <ArrowLeft size={14} />, run: () => { void returnToDirectory(); } },
    ];
    const fileActions = fileMenu.map((item) => item && (
      <button key={item.label} type="button" className="vl-menu-item" role="menuitem" onClick={item.run}>
        {item.icon}<span>{item.label}</span>
      </button>
    ));

    return (
      <div className="space-page space-editor-page">
        {!hasDocumentToolbar && (
          <div className="vl-catalog-toolbar vl-asset-toolbar file-view-toolbar" key={String(active)}>
            <div className="vl-catalog-start">
              <button type="button" className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
                title="返回文件列表" aria-label="返回文件列表" onClick={() => { void returnToDirectory(); }}>
                <ArrowLeft size={15} />
              </button>
              <div className="vl-capsule-pill vl-capsule-identity" title={openFile.relativePath}>
                {kind === "spreadsheet" ? <FileSpreadsheet size={15} />
                  : kind === "media" ? (isVideoMediaExt(openFile.ext) ? <Film size={15} /> : <ImageIcon size={15} />)
                  : <FileText size={15} />}
                <span className="vl-capsule-title">{openFile.name}</span>
                {kind === "media" && (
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
              {(() => {
                const spaceViewerItems: ToolbarActionItem[] = [
                  ...(kind === "media" && isImageMediaExt(openFile.ext)
                    ? [
                        {
                          id: "image-zoom",
                          label: `缩放 (${Math.round(mediaZoom * 100)}%)`,
                          icon: <ZoomIn size={14} />,
                          priority: 20,
                          control: (
                            <div className="vl-capsule-view" role="group" aria-label="图片缩放">
                              <button
                                type="button"
                                className="vl-capsule-view-btn"
                                title="缩小"
                                aria-label="缩小"
                                onClick={() => setMediaZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                              >
                                <ZoomOut size={14} />
                              </button>
                              <span className="dp-zoom-label">{Math.round(mediaZoom * 100)}%</span>
                              <button
                                type="button"
                                className="vl-capsule-view-btn"
                                title="放大"
                                aria-label="放大"
                                onClick={() => setMediaZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
                              >
                                <ZoomIn size={14} />
                              </button>
                            </div>
                          ),
                          submenu: [
                            {
                              id: "image-zoom-in",
                              label: `放大 (${Math.round(mediaZoom * 100)}%)`,
                              icon: <ZoomIn size={14} />,
                              onSelect: () => setMediaZoom((z) => Math.min(4, +(z + 0.25).toFixed(2))),
                            },
                            {
                              id: "image-zoom-out",
                              label: "缩小",
                              icon: <ZoomOut size={14} />,
                              onSelect: () => setMediaZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2))),
                            },
                            {
                              id: "image-zoom-reset",
                              label: "重置为 100%",
                              onSelect: () => setMediaZoom(1),
                            },
                          ],
                        },
                      ]
                    : []),
                  {
                    id: "ask-here",
                    label: "在此询问",
                    icon: <Sparkles size={14} />,
                    display: "pill",
                    priority: 10,
                    onSelect: () => askAboutFile(onAskAiInChat),
                  },
                ];
                return (
                  <ResponsiveToolbarActions
                    items={spaceViewerItems}
                    menuLabel="更多文件操作"
                    extraMenuChildren={fileActions}
                  />
                );
              })()}
            </div>
          </div>
        )}

        {externalConflict && (
          <div className="disk-conflict-banner">
            <span>该文件已在磁盘上被外部修改，当前有未保存内容：</span>
            <div className="disk-conflict-actions">
              <button
                type="button"
                className="btn-primary mm-tool-btn"
                onClick={() => void openEntry(openFile, initialEditorMode, true)}
              >
                加载磁盘最新
              </button>
              <button
                type="button"
                className="btn-ghost mm-tool-btn"
                onClick={() => setExternalConflict(false)}
              >
                保留当前编辑
              </button>
            </div>
          </div>
        )}

        {statusMessage && <div className="draft-feedback">{statusMessage}</div>}

        <div className={`space-canvas-host${hasDocumentToolbar ? " is-doc-editor" : ""}`}>
          {kind === "mindmap" ? (
            <MindMapCanvas
              key={openFile.path}
              initialMode={initialEditorMode === "preview" ? "read" : "edit"}
              fileActions={fileActions}
              onBack={() => { void returnToDirectory(); }}
              onAskHere={() => askAboutFile(onAskAiInChat)}
              onCreateFromMap={(nodeIds) => createFromOpenFile(nodeIds)}
              filePath={openFile.path}
              relativePath={openFile.relativePath}
              fileName={openFile.name}
              projectRoot={project.path}
              rawContent={fileContent}
              aiDrafts={fileDrafts}
              inlineAiStatus={inlineAiStatusByFile?.[openFile.path] ?? null}
              onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(openFile.path) : undefined}
              onResolveAiDraft={async (draftId, accept, mergedJson) => {
                const res = await window.veloom.files.resolveDraft({
                  draftId,
                  status: accept ? "applied" : "rejected",
                  projectRoot: project.path,
                  nextContent: accept ? mergedJson : undefined,
                  expectedRevision: revision,
                });
                if (!res.ok) throw new Error(res.error);
                if (accept && mergedJson && res.revision) {
                  setFileContent(mergedJson);
                  setRevision(res.revision);
                  setExternalConflict(false);
                  setStatusMessage("已采纳 AI 思维导图修订并保存");
                }
                await onRefreshDrafts?.();
              }}
              onSave={async (nextJson) => {
                const saved = await window.veloom.files.writeText(openFile.path, project.path, nextJson, revision);
                setRevision(saved.revision);
                setFileContent(nextJson);
                setExternalConflict(false);
                setStatusMessage("思维导图已保存");
              }}
              onDirtyChange={setEditorDirty}
              onAnchorChange={(anchor) => recordAnchor({
                mindmapNodeId: anchor?.nodeId,
                mindmapNodePath: anchor?.nodePath,
                selectedText: anchor?.summary,
              })}
              onAskAiForBranch={(prompt) => {
                if (onInlineAiRewrite) {
                  void onInlineAiRewrite({
                    filePath: openFile.path,
                    label: `${openFile.name} · 思维导图改写`,
                    prompt,
                  });
                } else {
                  onAskAiInChat(prompt, openFile.path);
                }
              }}
              onOpenLocalFile={(p) => {
                if (projectRoot && p.startsWith(projectRoot)) {
                  const rel = p.slice(projectRoot.length).replace(/^\/+/, "");
                  const name = rel.split("/").pop() || rel;
                  const dotIdx = name.lastIndexOf(".");
                  void openEntry({
                    name,
                    path: p,
                    relativePath: rel,
                    isDirectory: false,
                    size: 0,
                    ext: dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "",
                  });
                } else if (projectRoot) {
                  void window.veloom.files.revealInFinder(p, projectRoot).catch(() => {
                    setStatusMessage(`外部路径：${p}`);
                  });
                }
              }}
            />
          ) : kind === "office" && officeData ? (
            <OfficeDocPreview
              relativePath={openFile.relativePath}
              fileName={openFile.name}
              filePath={openFile.path}
              data={officeData}
              onBack={() => { void returnToDirectory(); }}
              fileActions={fileActions}
              onAnchorChange={handleOfficeAnchor}
              onAskAi={(prompt) => onAskAiInChat(prompt, openFile.path)}
              onAskHere={() => askAboutFile(onAskAiInChat)}
            />
          ) : kind === "spreadsheet" && spreadsheetData ? (
            <SpreadsheetPreview
              key={openFile.path}
              relativePath={openFile.relativePath}
              data={spreadsheetData}
              askLabel="在此询问"
              onRangeSelected={(anchor) => recordAnchor({ sheetRange: anchor?.range, selectedText: anchor?.previewText })}
              onAskAiForRange={(prompt) => onAskAiInChat(prompt, openFile.path)}
            />
          ) : kind === "media" && !isSvg ? (
            <div className="dp-image-view">
              {isVideoMediaExt(openFile.ext) ? (
                <div className="dp-video-stage">
                  <video
                    key={openFile.path}
                    className="dp-video-player"
                    src={buildLocalMediaUrl(project.path, openFile.path)}
                    controls
                    playsInline
                    preload="metadata"
                  />
                </div>
              ) : (
                <div className="dp-image-stage">
                  <img
                    src={buildLocalMediaUrl(project.path, openFile.path)}
                    alt={openFile.name}
                    style={{ transform: `scale(${mediaZoom})`, transformOrigin: "center top" }}
                  />
                </div>
              )}
            </div>
          ) : isMarkdownFile ? (
            <MarkdownEditor
              key={openFile.path}
              fileActions={fileActions}
              onBack={() => { void returnToDirectory(); }}
              onAskHere={(selectedText: string) => askAboutFile(onAskAiInChat, selectedText)}
              onCreateFromDocument={() => createFromOpenFile()}
              value={fileContent}
              documentTitle={openFile.name}
              documentFilePath={openFile.path}
              projectRoot={project.path}
              isMarkdown
              initialMode={initialEditorMode}
              aiDrafts={fileDrafts}
              inlineAiStatus={inlineAiStatusByFile?.[openFile.path] ?? null}
              onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(openFile.path) : undefined}
              onAcceptAiDraft={async (aiDraft, nextContent) => {
                const res = await window.veloom.files.resolveDraft({
                  draftId: aiDraft.draftId,
                  status: "applied",
                  projectRoot: project.path,
                  nextContent,
                  expectedRevision: revision,
                });
                if (!res.ok) throw new Error(res.error);
                if (res.revision) setRevision(res.revision);
                setFileContent(nextContent);
                setExternalConflict(false);
                setStatusMessage("已采纳 AI 修订并写回文件");
                await onRefreshDrafts?.();
              }}
              onRejectAiDraft={async (draftId) => {
                const res = await window.veloom.files.resolveDraft({ draftId, status: "rejected", projectRoot: project.path });
                if (!res.ok) throw new Error(res.error);
                await onRefreshDrafts?.();
              }}
              onRefineAiDraft={(aiDraft, instruction) => {
                const refinePrompt = `针对文件 \`${openFile.relativePath}\` 的修订建议：\n原句：${aiDraft.originalText.slice(0, 320)}\n建议稿：${aiDraft.replacement.slice(0, 420)}\n\n请按以下要求继续调整并重新通过 \`veloom_propose_edit\` 提交修订草稿：${instruction}`;
                if (onInlineAiRewrite) {
                  void onInlineAiRewrite({
                    filePath: openFile.path,
                    label: `${openFile.name} · 继续调整`,
                    prompt: refinePrompt,
                  });
                } else {
                  onAskAiInChat(refinePrompt, openFile.path);
                }
              }}
              onSave={async (nextContent) => {
                const saved = await window.veloom.files.writeText(openFile.path, project.path, nextContent, revision);
                setRevision(saved.revision);
                setFileContent(nextContent);
                setExternalConflict(false);
                setStatusMessage("已保存到本地文件");
                await refreshFiles();
              }}
              onDirtyChange={setEditorDirty}
              onSelectionChange={(selected) => recordAnchor({ selectedText: selected || undefined })}
              onAskAiForSelection={(selected, instruction) => {
                const request = instruction
                  ? `改写要求：${instruction}\n请直接按要求修订，并通过 MCP 工具 veloom_propose_edit 提交可对比采纳的修订草稿：`
                  : "请帮我优化这段表达，并通过 MCP 工具 veloom_propose_edit 提交可对比采纳的修订草稿：";
                const prompt = `针对文件 \`${openFile.relativePath}\` 中选中的片段：\n> ${selected.slice(0, 400)}\n\n${request}`;
                if (onInlineAiRewrite) {
                  void onInlineAiRewrite({
                    filePath: openFile.path,
                    label: `${openFile.name} · 选区改写`,
                    prompt,
                  });
                } else {
                  onAskAiInChat(prompt, openFile.path);
                }
              }}
              onOpenLocalFile={(p) => {
                if (projectRoot && p.startsWith(projectRoot)) {
                  const rel = p.slice(projectRoot.length).replace(/^\/+/, "");
                  const name = rel.split("/").pop() || rel;
                  const dotIdx = name.lastIndexOf(".");
                  void openEntry({
                    name,
                    path: p,
                    relativePath: rel,
                    isDirectory: false,
                    size: 0,
                    ext: dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "",
                  });
                } else if (projectRoot) {
                  void window.veloom.files.revealInFinder(p, projectRoot).catch(() => {
                    setStatusMessage(`外部路径：${p}`);
                  });
                }
              }}
            />
          ) : editable ? (
            <CodeFileEditor
              key={openFile.path}
              value={fileContent}
              fileName={openFile.name}
              relativePath={openFile.relativePath}
              filePath={openFile.path}
              ext={openFile.ext}
              initialMode={initialEditorMode === "edit" || initialEditorMode === "split" ? "edit" : "preview"}
              fileActions={fileActions}
              onBack={() => { void returnToDirectory(); }}
              onAskHere={() => askAboutFile(onAskAiInChat)}
              aiDrafts={fileDrafts}
              onAcceptAiDraft={async (aiDraft, nextContent) => {
                const res = await window.veloom.files.resolveDraft({
                  draftId: aiDraft.draftId,
                  status: "applied",
                  projectRoot: project.path,
                  nextContent,
                  expectedRevision: revision,
                });
                if (!res.ok) throw new Error(res.error);
                if (res.revision) setRevision(res.revision);
                setFileContent(nextContent);
                setExternalConflict(false);
                setStatusMessage("已采纳 AI 代码修订并写回文件");
                await onRefreshDrafts?.();
              }}
              onRejectAiDraft={async (draftId) => {
                const res = await window.veloom.files.resolveDraft({ draftId, status: "rejected", projectRoot: project.path });
                if (!res.ok) throw new Error(res.error);
                await onRefreshDrafts?.();
              }}
              onRefineAiDraft={(aiDraft, instruction) => {
                const refinePrompt = `针对文件 \`${openFile.relativePath}\` 的修订建议：\n原句：${aiDraft.originalText.slice(0, 320)}\n建议稿：${aiDraft.replacement.slice(0, 420)}\n\n请按以下要求继续调整并重新通过 \`veloom_propose_edit\` 提交修订草稿：${instruction}`;
                if (onInlineAiRewrite) {
                  void onInlineAiRewrite({
                    filePath: openFile.path,
                    label: `${openFile.name} · 继续调整`,
                    prompt: refinePrompt,
                  });
                } else {
                  onAskAiInChat(refinePrompt, openFile.path);
                }
              }}
              onSave={async (nextContent) => {
                const saved = await window.veloom.files.writeText(openFile.path, project.path, nextContent, revision);
                setRevision(saved.revision);
                setFileContent(nextContent);
                setExternalConflict(false);
                setStatusMessage("已保存到本地文件");
                await refreshFiles();
              }}
              onDirtyChange={setEditorDirty}
              onSelectionChange={(anchor) => recordAnchor({ selectedText: anchor?.text || undefined })}
              onAskAiForSelection={(prompt) => onAskAiInChat(prompt, openFile.path)}
            />
          ) : (
            <div className="space-binary-placeholder">
              <FileText size={28} color="var(--vl-muted)" />
              <div>
                <strong>{openFile.name}</strong>
                <p>当前文件类型（{openFile.ext || "二进制"}）暂不支持内置直接编辑，可在访达打开或直接让 AI 读取处理。</p>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => void window.veloom.files.revealInFinder(openFile.path, project.path)}
                >
                  <ExternalLink size={13} />
                  在访达中显示
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => onAskAiInChat(`请帮我读取并分析项目文件 \`${openFile.relativePath}\`：`, openFile.path)}
                >
                  <Sparkles size={13} />
                  在此询问
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const categoryTitles: Record<SpaceCategory, string> = {
    all: "全部文件",
    markdown: "Markdown 文档",
    mindmap: "思维导图",
    office: "PDF / Word / PPT",
    spreadsheet: "表格与数据",
    media: "图片与视频",
    other: "其他文件",
  };

  const sortLabels: Record<"name" | "mtime" | "size", string> = {
    name: "名称",
    mtime: "修改时间",
    size: "大小",
  };

  const createItems: FileMenuItem[] = [
    ...(["markdown", "mindmap", "folder"] as const).map((kind) => ({
      label: kind === "markdown" ? "新建 Markdown 文档" : kind === "mindmap" ? "新建思维导图" : "新建文件夹",
      icon: kind === "markdown" ? <FilePlus2 size={14} /> : kind === "mindmap" ? <GitBranch size={14} /> : <FolderPlus size={14} />,
      run: () => { setCreateName(""); setStatusMessage(null); setCreateModal(kind); },
    })),
    null,
    { label: "导入本地文件…", icon: <Upload size={14} />, run: () => void handleImport() },
  ];
  const viewOptions: FileMenuItem[] = [
    ...(["name", "mtime", "size"] as const).map((key) => ({
      label: `按${sortLabels[key]}排序${sortBy === key ? (sortDir === "asc" ? " · 升序" : " · 降序") : ""}`,
      icon: <ArrowDownUp size={14} />,
      checked: sortBy === key,
      run: () => {
        if (sortBy === key) setSortDir((current) => current === "asc" ? "desc" : "asc");
        else { setSortBy(key); setSortDir(key === "name" ? "asc" : "desc"); }
      },
    })),
    null,
    { label: "批量选择", icon: <CheckSquare size={14} />, checked: selectionMode,
      run: () => { setSelectionMode((current) => !current); setSelectedPaths([]); } },
    { label: "显示隐藏文件", icon: showHidden ? <Eye size={14} /> : <EyeOff size={14} />, checked: showHidden,
      run: () => setShowHidden((current) => !current) },
    { label: "刷新目录", icon: <RefreshCw size={14} />, run: () => void refreshFiles() },
  ];

  const catalogRoot = project.path;
  function entryActions(entry: FileEntry): FileMenuItem[] {
    return [
      { label: entry.isDirectory ? "打开文件夹" : "打开文件", icon: <FolderOpen size={14} />, run: () => void openEntry(entry) },
      ...(!entry.isDirectory && onAttachEntryToChat ? [
        { label: "引用到对话", icon: <AtSign size={14} />, run: () => onAttachEntryToChat(entry) },
      ] : []),
      ...(!entry.isDirectory && loomEnabled && onDistillFileToLoom ? [
        { label: "沉淀到脉络", icon: <Layers size={14} />, run: () => onDistillFileToLoom(entry) },
      ] : []),
      null,
      { label: "重命名", icon: <Pencil size={14} />, run: () => {
        setStatusMessage(null); setRenameTarget(entry); setRenameValue(entry.name);
      } },
      { label: "移动到目录…", icon: <FolderInput size={14} />, run: () => openMoveDialog([entry.path]) },
      { label: "创建副本", icon: <Copy size={14} />, run: () => void handleDuplicate(entry) },
      { label: "在访达中显示", icon: <ExternalLink size={14} />,
        run: () => void window.veloom.files.revealInFinder(entry.path, catalogRoot) },
      null,
      { label: "移至废纸篓", icon: <Trash2 size={14} />, danger: true, run: () => void handleDelete(entry) },
    ];
  }

  function entryMore(entry: FileEntry, grid = false) {
    return (
      <button type="button" className={`icon-btn-sm file-row-more${grid ? " space-grid-more" : ""}`}
        title={`${entry.name} 更多操作`} aria-label={`${entry.name} 更多操作`}
        aria-haspopup="menu" aria-expanded={contextMenu?.entry.path === entry.path}
        onClick={(event) => setContextMenu(contextMenu?.entry.path === entry.path ? null : { entry, anchor: { trigger: event.currentTarget } })}>
        <MoreHorizontal size={15} />
      </button>
    );
  }

  function entryContext(event: React.MouseEvent<HTMLElement>, entry: FileEntry) {
    event.preventDefault();
    setContextMenu({ entry, anchor: {
      trigger: event.currentTarget.querySelector<HTMLElement>(".file-row-more") ?? event.currentTarget,
      point: { x: event.clientX, y: event.clientY },
    } });
  }

  const folder = category === "all" && breadcrumbs.length > 1 ? breadcrumbs[breadcrumbs.length - 1] : null;
  return (
    <div className="space-page vl-management-page file-catalog">
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="文件目录" key={String(active)}>
        <div className="vl-catalog-start">
          {folder && (
            <button type="button" className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title="上一级文件夹" aria-label="上一级文件夹" onClick={() => { void returnToDirectory(breadcrumbs[breadcrumbs.length - 2].path); }}>
              <ArrowLeft size={15} />
            </button>
          )}
          <div className="vl-capsule-pill vl-capsule-identity" title={folder?.path ?? project.path}>
            {folder ? <FolderOpen size={15} /> : <Layers size={15} />}
            <span className="vl-capsule-title">{folder?.label ?? categoryTitles[category]}</span>
            <span className="vl-capsule-count">{visibleEntries.length} 项</span>
          </div>
        </div>

        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input placeholder="搜索空间文件" aria-label="搜索空间文件" value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)} />
            {searchQuery && (
              <button type="button" className="vl-capsule-search-clear" aria-label="清空搜索" onClick={() => setSearchQuery("")}>
                <X size={13} />
              </button>
            )}
          </div>
          <div className="vl-capsule-view" role="group" aria-label="视图模式">
            <button type="button" className="vl-capsule-view-btn" aria-pressed={viewMode === "list"}
              title="列表视图" aria-label="列表视图" onClick={() => setViewMode("list")}><List size={15} /></button>
            <button type="button" className="vl-capsule-view-btn" aria-pressed={viewMode === "grid"}
              title="网格视图" aria-label="网格视图" onClick={() => setViewMode("grid")}><LayoutGrid size={15} /></button>
          </div>
          <FileMenuButton label="目录更多操作" className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon" items={viewOptions} />
          <FileMenuButton label="创建" className="vl-capsule-pill vl-capsule-primary" items={createItems}>
            <Plus size={15} /><span>创建</span><ChevronDown size={13} />
          </FileMenuButton>
        </div>
      </div>

      {selectionMode && (
        <div className="space-batch-bar" role="group" aria-label="批量管理">
          <span className="vl-capsule-count">已选 {selectedPaths.length} 项</span>
          <button type="button" className="vl-capsule-pill vl-capsule-neutral"
            onClick={() => setSelectedPaths(selectedPaths.length === visibleEntries.length ? [] : visibleEntries.map((entry) => entry.path))}>
            {selectedPaths.length === visibleEntries.length ? "全不选" : "全选"}
          </button>
          <button type="button" className="vl-capsule-pill vl-capsule-neutral" disabled={!selectedPaths.length}
            onClick={() => openMoveDialog(selectedPaths)}><FolderInput size={13} />移动</button>
          <button type="button" className="vl-capsule-pill vl-capsule-neutral" disabled={!selectedPaths.length}
            onClick={() => void handleBatchDelete()}><Trash2 size={13} />废纸篓</button>
          <button type="button" className="vl-capsule-pill vl-capsule-neutral"
            onClick={() => { setSelectionMode(false); setSelectedPaths([]); }}>完成</button>
        </div>
      )}

      {statusMessage && <div className="draft-feedback">{statusMessage}</div>}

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
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleSelectPath(entry.path);
                      }}
                    >
                      {isSelected ? <CheckSquare size={14} /> : <Square size={14} />}
                    </button>
                  )}
                  <button
                    type="button"
                    className="space-grid-thumb"
                    onClick={() =>
                      selectionMode ? toggleSelectPath(entry.path) : void openEntry(entry)
                    }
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
                        onClick={() => toggleSelectPath(entry.path)}
                      >
                        {isSelected ? <CheckSquare size={14} /> : <Square size={14} />}
                      </button>
                    )}
                    <button
                      type="button"
                      className="space-row-open"
                      onClick={() =>
                        selectionMode ? toggleSelectPath(entry.path) : void openEntry(entry)
                      }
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
                        title="引用到对话" aria-label={`引用 ${entry.name} 到对话`}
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
        <FileActionMenu label={contextMenu.entry.name} anchor={contextMenu.anchor} items={entryActions(contextMenu.entry)}
          onClose={() => setContextMenu(null)} />
      )}

      {/* Move to Directory Dialog */}
      <Dialog.Root open={active && moveTargets !== null} onOpenChange={(o) => !o && !moving && setMoveTargets(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">
              移动 {moveTargets?.length ?? 0} 项到目录
            </Dialog.Title>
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
                    onClick={() => setMoveDestination(dir)}
                  >
                    <Folder size={14} />
                    <span>{rel}</span>
                  </button>
                );
              })}
            </div>
            <div className="vl-dialog-footer">
              <button type="button" className="btn-ghost" disabled={moving} onClick={() => setMoveTargets(null)}>
                取消
              </button>
              <button type="button" className="btn-primary" disabled={moving} onClick={() => void handleMoveConfirm()}>
                {moving ? "正在移动…" : "确认移动"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Create Markdown / MindMap / Folder dialog */}
      <Dialog.Root open={active && createModal !== null} onOpenChange={(o) => !o && setCreateModal(null)}>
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
              <span title={currentDir ?? project.path}>保存位置为 {breadcrumbs.map((item) => item.label).join(" / ") || project.name}</span>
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
              onChange={(e) => setCreateName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && createName.trim()) void handleCreateSubmit();
              }}
            />
            {statusMessage && <div className="error-banner" role="alert">{statusMessage}</div>}
            <div className="vl-dialog-footer">
              <button type="button" className="btn-ghost" onClick={() => setCreateModal(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={!createName.trim()}
                onClick={() => void handleCreateSubmit()}
              >
                创建
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Rename dialog */}
      <Dialog.Root open={active && renameTarget !== null} onOpenChange={(o) => !o && setRenameTarget(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">重命名</Dialog.Title>
            <input
              className="text-input"
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && renameValue.trim()) void handleRenameSubmit();
              }}
            />
            {statusMessage && <div className="error-banner" role="alert">{statusMessage}</div>}
            <div className="vl-dialog-footer">
              <button type="button" className="btn-ghost" onClick={() => setRenameTarget(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={!renameValue.trim()}
                onClick={() => void handleRenameSubmit()}
              >
                保存
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
