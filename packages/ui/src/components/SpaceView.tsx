import React, { useCallback, useEffect, useMemo, useState } from "react";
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
  buildLocalMediaUrl,
  isImageMediaExt,
  isPreviewableMediaExt,
  isVideoMediaExt,
} from "../../../shared/src/media-portals.js";
import { createDefaultMindMap } from "../../../shared/src/mindmap.js";
import type {
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  ProjectRecord,
  SpreadsheetPreviewData,
} from "../../../shared/src/types.js";
import { MarkdownEditor, MindMapCanvas, OfficeDocPreview } from "./LazyDocumentEditors.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

export type SpaceCategory = "all" | "markdown" | "mindmap" | "office" | "spreadsheet" | "media" | "other";

interface Props {
  project: ProjectRecord | null;
  category: SpaceCategory;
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
  onAskAiInChat: (promptText: string, filePath?: string) => void;
}

const TEXT_EDITABLE_EXTS = new Set([
  ".md",
  ".txt",
  ".json",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".css",
  ".html",
  ".yml",
  ".yaml",
  ".sql",
]);

const OFFICE_DOC_EXTS = new Set([".pdf", ".docx", ".doc", ".pptx", ".ppt"]);

export function classifyFileEntry(entry: FileEntry): Exclude<SpaceCategory, "all"> {
  const lower = entry.name.toLowerCase();
  if (lower.endsWith(".mindmap.json") || lower.endsWith(".vmap.json") || lower.endsWith(".mm.json")) {
    return "mindmap";
  }
  if (entry.ext === ".md") return "markdown";
  if (OFFICE_DOC_EXTS.has(entry.ext)) return "office";
  if (entry.ext === ".xlsx" || entry.ext === ".csv") return "spreadsheet";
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

export function SpaceView({
  project,
  category,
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
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; entry: FileEntry } | null>(null);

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

  // Create / Rename modal
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [createModal, setCreateModal] = useState<"markdown" | "mindmap" | "folder" | null>(null);
  const [createName, setCreateName] = useState("");
  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const projectRoot = project?.path ?? null;

  useEffect(() => {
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
      setStatusMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [projectRoot, currentDir, showHidden, onCategoryCountsChange]);

  useEffect(() => {
    void refreshFiles();
  }, [refreshFiles]);

  // Close context menu / toolbar dropdowns on outside click / Escape
  useEffect(() => {
    if (!contextMenu && !createMenuOpen && !sortMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (contextMenu && !target?.closest(".space-ctx-menu")) {
        setContextMenu(null);
      }
      if (createMenuOpen && !target?.closest(".space-create-anchor")) {
        setCreateMenuOpen(false);
      }
      if (sortMenuOpen && !target?.closest(".space-sort-anchor")) {
        setSortMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setContextMenu(null);
        setCreateMenuOpen(false);
        setSortMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [contextMenu, createMenuOpen, sortMenuOpen]);

  // If switching category while inspecting a file, return to list so the category change is obvious
  useEffect(() => {
    setOpenFile(null);
    setSpreadsheetData(null);
    setOfficeData(null);
    setSelectedPaths([]);
  }, [category]);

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
    async (entry: FileEntry, mode?: MarkdownEditorMode, forceReload = false) => {
      if (!projectRoot) return;
      if (entry.isDirectory) {
        setCurrentDir(entry.path);
        return;
      }
      const resolvedMode: MarkdownEditorMode =
        mode ?? (entry.ext === ".md" ? "rich" : "preview");
      if (
        !forceReload &&
        openFile &&
        openFile.path !== entry.path &&
        editorDirty &&
        !window.confirm(`文件「${openFile.name}」有未保存的修改，确定放弃并切换吗？`)
      ) {
        return;
      }

      setStatusMessage(null);
      try {
        const kind = classifyFileEntry(entry);
        const text =
          kind === "mindmap" ||
          (kind !== "spreadsheet" && kind !== "office" && kind !== "media" && TEXT_EDITABLE_EXTS.has(entry.ext));
        const nextSpreadsheet = kind === "spreadsheet" ? await window.veloom.files.readSpreadsheet(entry.path, projectRoot) : null;
        const nextOffice = kind === "office" ? await window.veloom.files.readOfficePreview(entry.path, projectRoot) : null;
        const snapshot = text ? await window.veloom.files.readText(entry.path, projectRoot) : null;
        setOpenFile(entry);
        setMediaZoom(1);
        setFileContent(snapshot?.content ?? "");
        setRevision(snapshot?.revision ?? "");
        setSpreadsheetData(nextSpreadsheet);
        setOfficeData(nextOffice);
        setInitialEditorMode(resolvedMode);
        setExternalConflict(false);
        setEditorDirty(false);
        return true;
      } catch (error) {
        setStatusMessage(`读取失败：${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    [projectRoot, openFile, editorDirty]
  );

  // Watch currently open file on disk for external changes
  useEffect(() => {
    if (!openFile || !projectRoot) return;
    void window.veloom.files.watchFile(openFile.path, projectRoot).catch(() => {});
    return () => {
      void window.veloom.files.unwatchFile();
      void window.veloom.files.setActiveCanvas(projectRoot, null).catch(() => {});
    };
  }, [openFile?.path, projectRoot]);

  useEffect(() => {
    if (!openFile || !projectRoot) return;
    const category = classifyFileEntry(openFile);
    const kind = category === "mindmap" || category === "spreadsheet" ? category
      : category === "office" ? officeData?.kind ?? "office"
      : openFile.ext === ".md" ? "markdown"
      : TEXT_EDITABLE_EXTS.has(openFile.ext) ? "text" : "other";
    void window.veloom.files.setActiveCanvas(projectRoot, {
      filePath: openFile.path,
      targetId: openFile.relativePath,
      title: openFile.name,
      kind,
      revision: revision || undefined,
    }).catch(() => {});
  }, [openFile, projectRoot, revision, officeData?.kind]);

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

  // Open file requested externally (e.g. "Maximize to Space" from chat right pane)
  useEffect(() => {
    if (!requestedFilePath || !projectRoot) return;
    if (!requestedFilePath.startsWith(projectRoot)) {
      onConsumeRequestedFile?.();
      return;
    }
    const rel = requestedFilePath.slice(projectRoot.length).replace(/^\/+/, "");
    const name = rel.split("/").pop() || rel;
    const dotIdx = name.lastIndexOf(".");
    const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "";
    void openEntry(
      { name, path: requestedFilePath, relativePath: rel, isDirectory: false, size: 0, ext },
      ext === ".md" ? "rich" : "edit"
    ).finally(() => {
      onConsumeRequestedFile?.();
    });
  }, [requestedFilePath, projectRoot, openEntry, onConsumeRequestedFile]);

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
        });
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
    if (!window.confirm(`确定将选中的 ${selectedPaths.length} 项移至废纸篓吗？`)) return;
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
    const editable = TEXT_EDITABLE_EXTS.has(openFile.ext) && kind !== "mindmap";
    const fileDrafts = drafts.filter((d) => d.status === "pending" && d.filePath === openFile.path);

    return (
      <div className="space-page space-editor-page">
        <div className="vl-catalog-toolbar vl-asset-toolbar">
          <div className="vl-catalog-start">
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title="返回空间"
              aria-label="返回空间"
              onClick={() => {
                if (
                  editorDirty &&
                  !window.confirm(`文件「${openFile.name}」有未保存的修改，确定放弃并返回吗？`)
                ) {
                  return;
                }
                setOpenFile(null);
                setSpreadsheetData(null);
                setOfficeData(null);
                setEditorDirty(false);
                setExternalConflict(false);
              }}
            >
              <ArrowLeft size={16} />
            </button>
            <div className="vl-capsule-pill vl-capsule-identity" title={openFile.relativePath}>
              {kind === "mindmap" ? (
                <GitBranch size={15} />
              ) : kind === "spreadsheet" ? (
                <FileSpreadsheet size={15} />
              ) : kind === "media" ? (
                isVideoMediaExt(openFile.ext) ? <Film size={15} /> : <ImageIcon size={15} />
              ) : (
                <FileText size={15} />
              )}
              <span className="vl-capsule-title">{openFile.name}</span>
              {openFile.relativePath !== openFile.name && (
                <span className="vl-capsule-count">{openFile.relativePath}</span>
              )}
            </div>
          </div>

          <div className="vl-catalog-actions">
            {loomEnabled && onDistillFileToLoom && (
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                title="让 AI 将本文档核心结论沉淀到当前脉络"
                onClick={() => onDistillFileToLoom(openFile)}
              >
                <Layers size={15} />
                <span>沉淀到脉络</span>
              </button>
            )}
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral"
              onClick={() => void window.veloom.files.revealInFinder(openFile.path, project.path)}
            >
              <ExternalLink size={15} />
              <span>访达</span>
            </button>

            <button
              type="button"
              className="vl-capsule-pill vl-capsule-primary"
              onClick={() =>
                onAskAiInChat(
                  `请查看项目文件 \`${openFile.relativePath}\`，帮我梳理要点或提出优化建议：`,
                  openFile.path
                )
              }
            >
              <Sparkles size={15} />
              <span>带入对话协作</span>
            </button>
          </div>
        </div>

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

        <div className="space-canvas-host">
          {kind === "mindmap" ? (
            <MindMapCanvas
              filePath={openFile.path}
              relativePath={openFile.relativePath}
              fileName={openFile.name}
              rawContent={fileContent}
              aiDrafts={fileDrafts}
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
              onAnchorChange={(anchor) => {
                void window.veloom.files.setActiveCanvas(project.path, {
                  filePath: openFile.path,
                  targetId: openFile.relativePath,
                  title: openFile.name,
                  kind: "mindmap",
                  mindmapNodeId: anchor?.nodeId,
                  mindmapNodePath: anchor?.nodePath,
                  selectedText: anchor?.summary,
                  revision,
                }).catch(() => {});
              }}
              onAskAiForBranch={(prompt) => onAskAiInChat(prompt, openFile.path)}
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
                }
              }}
            />
          ) : kind === "office" && officeData ? (
            <OfficeDocPreview
              relativePath={openFile.relativePath}
              data={officeData}
              onAnchorChange={(anchor) => {
                void window.veloom.files.setActiveCanvas(project.path, {
                  filePath: openFile.path,
                  targetId: openFile.relativePath,
                  title: openFile.name,
                  kind: anchor?.kind ?? officeData.kind,
                  pageNumber: anchor?.pageNumber,
                  regionRect: anchor?.regionRect,
                  paragraphIndex: anchor?.paragraphIndex,
                  slideNumber: anchor?.slideNumber,
                  slideBlockId: anchor?.slideBlockId,
                  selectedText: anchor?.selectedText,
                }).catch(() => {});
              }}
              onAskAi={(prompt) => onAskAiInChat(prompt, openFile.path)}
            />
          ) : kind === "spreadsheet" && spreadsheetData ? (
            <SpreadsheetPreview
              relativePath={openFile.relativePath}
              data={spreadsheetData}
              onRangeSelected={(anchor) => {
                void window.veloom.files.setActiveCanvas(project.path, {
                  filePath: openFile.path,
                  targetId: openFile.relativePath,
                  title: openFile.name,
                  kind: "spreadsheet",
                  sheetRange: anchor?.range,
                  selectedText: anchor?.previewText,
                }).catch(() => {});
              }}
              onAskAiForRange={(prompt) => onAskAiInChat(prompt, openFile.path)}
            />
          ) : kind === "media" ? (
            <div className="dp-image-view">
              <div className="dp-image-toolbar">
                <span className="pill-tag">{openFile.ext.replace(/^\./, "").toUpperCase()}</span>
                {openFile.size > 0 && <span className="pill-tag">{formatBytes(openFile.size)}</span>}
                <div style={{ flex: 1 }} />
                {isImageMediaExt(openFile.ext) && (
                  <>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="缩小"
                      onClick={() => setMediaZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                    >
                      <ZoomOut size={13} />
                    </button>
                    <span className="dp-zoom-label">{Math.round(mediaZoom * 100)}%</span>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="放大"
                      onClick={() => setMediaZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
                    >
                      <ZoomIn size={13} />
                    </button>
                  </>
                )}
              </div>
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
          ) : editable ? (
            <MarkdownEditor
              key={openFile.path}
              value={fileContent}
              documentTitle={openFile.name}
              documentFilePath={openFile.path}
              projectRoot={project.path}
              isMarkdown={openFile.ext === ".md"}
              initialMode={initialEditorMode}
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
                setStatusMessage("已采纳 AI 修订并写回文件");
                await onRefreshDrafts?.();
              }}
              onRejectAiDraft={async (draftId) => {
                const res = await window.veloom.files.resolveDraft({ draftId, status: "rejected", projectRoot: project.path });
                if (!res.ok) throw new Error(res.error);
                await onRefreshDrafts?.();
              }}
              onRefineAiDraft={(aiDraft, instruction) => {
                onAskAiInChat(
                  `针对文件 \`${openFile.relativePath}\` 的修订建议：\n原句：${aiDraft.originalText.slice(0, 320)}\n建议稿：${aiDraft.replacement.slice(0, 420)}\n\n请按以下要求继续调整并重新通过 \`veloom_propose_edit\` 提交修订草稿：${instruction}`,
                  openFile.path
                );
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
              onSelectionChange={(selected) => {
                void window.veloom.files.setActiveCanvas(project.path, {
                  filePath: openFile.path,
                  targetId: openFile.relativePath,
                  title: openFile.name,
                  kind: openFile.ext === ".md" ? "markdown" : "text",
                  selectedText: selected || undefined,
                  revision,
                }).catch(() => {});
              }}
              onAskAiForSelection={(selected, instruction) => {
                const request = instruction
                  ? `改写要求：${instruction}\n请直接按要求修订，并通过 MCP 工具 veloom_propose_edit 提交可对比采纳的修订草稿：`
                  : "请帮我优化这段表达，并通过 MCP 工具 veloom_propose_edit 提交可对比采纳的修订草稿：";
                onAskAiInChat(
                  `针对文件 \`${openFile.relativePath}\` 中选中的片段：\n> ${selected.slice(0, 400)}\n\n${request}`,
                  openFile.path
                );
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
                }
              }}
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
                  交给 AI 处理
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

  return (
    <div className="space-page vl-management-page">
      {/* Unified evercalc-next Capsule Catalog Toolbar */}
      <div className="vl-catalog-toolbar">
        <div className="vl-catalog-start">
          <div className="vl-capsule-pill vl-capsule-identity">
            <Layers size={15} />
            {category === "all" && breadcrumbs.length > 1 ? (
              <div className="space-breadcrumbs">
                {breadcrumbs.map((bc, idx) => (
                  <React.Fragment key={bc.path}>
                    {idx > 0 && <span className="space-bc-sep">/</span>}
                    <button
                      type="button"
                      className={`space-bc-btn ${idx === breadcrumbs.length - 1 ? "current" : ""}`}
                      onClick={() => setCurrentDir(bc.path)}
                    >
                      {bc.label}
                    </button>
                  </React.Fragment>
                ))}
              </div>
            ) : (
              <span className="vl-capsule-title">{categoryTitles[category]}</span>
            )}
            <span className="vl-capsule-count">{visibleEntries.length} 项</span>
          </div>

          <div className="vl-popover-anchor space-sort-anchor">
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral"
              aria-expanded={sortMenuOpen}
              onClick={() => setSortMenuOpen((v) => !v)}
            >
              <ArrowDownUp size={14} />
              <span>
                {sortLabels[sortBy]} {sortDir === "asc" ? "↑" : "↓"}
              </span>
              <ChevronDown size={13} />
            </button>
            {sortMenuOpen && (
              <div className="vl-menu" role="menu">
                {(["name", "mtime", "size"] as const).map((key) => (
                  <button
                    key={key}
                    type="button"
                    role="menuitem"
                    className={`vl-menu-item ${sortBy === key ? "selected" : ""}`}
                    onClick={() => {
                      if (sortBy === key) {
                        setSortDir((d) => (d === "asc" ? "desc" : "asc"));
                      } else {
                        setSortBy(key);
                        setSortDir(key === "mtime" || key === "size" ? "desc" : "asc");
                      }
                      setSortMenuOpen(false);
                    }}
                  >
                    <span className="vl-menu-item-text">{sortLabels[key]}</span>
                    {sortBy === key && <span className="vl-capsule-count">{sortDir === "asc" ? "升序 ↑" : "降序 ↓"}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>

          {selectionMode && (
            <div className="space-batch-bar">
              <span className="vl-capsule-pill vl-capsule-neutral">
                <span className="vl-capsule-count">已选 {selectedPaths.length}</span>
              </span>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                onClick={() =>
                  setSelectedPaths(
                    selectedPaths.length === visibleEntries.length
                      ? []
                      : visibleEntries.map((e) => e.path)
                  )
                }
              >
                {selectedPaths.length === visibleEntries.length ? "全不选" : "全选"}
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                disabled={selectedPaths.length === 0}
                onClick={() => openMoveDialog(selectedPaths)}
              >
                <FolderInput size={14} />
                <span>移动</span>
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                disabled={selectedPaths.length === 0}
                onClick={() => void handleBatchDelete()}
              >
                <Trash2 size={14} />
                <span>废纸篓</span>
              </button>
            </div>
          )}
        </div>

        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              placeholder="搜索空间文件"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                aria-label="清空搜索"
                onClick={() => setSearchQuery("")}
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
              onClick={() => setViewMode("list")}
            >
              <List size={15} />
            </button>
            <button
              type="button"
              className="vl-capsule-view-btn"
              aria-pressed={viewMode === "grid"}
              title="缩略图网格视图"
              onClick={() => setViewMode("grid")}
            >
              <LayoutGrid size={15} />
            </button>
          </div>

          <button
            type="button"
            className={`vl-capsule-pill vl-capsule-neutral vl-capsule-icon ${selectionMode ? "is-active" : ""}`}
            title={selectionMode ? "退出批量选择" : "批量管理"}
            aria-pressed={selectionMode}
            onClick={() => {
              setSelectionMode((v) => !v);
              setSelectedPaths([]);
            }}
          >
            <CheckSquare size={15} />
          </button>

          <button
            type="button"
            className={`vl-capsule-pill vl-capsule-neutral vl-capsule-icon ${showHidden ? "is-active" : ""}`}
            title={showHidden ? "隐藏以 . 开头的文件" : "显示隐藏文件"}
            aria-pressed={showHidden}
            onClick={() => setShowHidden((v) => !v)}
          >
            {showHidden ? <Eye size={15} /> : <EyeOff size={15} />}
          </button>

          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="刷新"
            onClick={() => void refreshFiles()}
          >
            <RefreshCw size={15} />
          </button>

          <div className="vl-popover-anchor space-create-anchor">
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-primary"
              aria-expanded={createMenuOpen}
              onClick={() => setCreateMenuOpen((v) => !v)}
            >
              <Plus size={15} />
              <span>创建</span>
              <ChevronDown size={13} />
            </button>
            {createMenuOpen && (
              <div className="vl-menu vl-menu-end" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="vl-menu-item"
                  onClick={() => {
                    setCreateMenuOpen(false);
                    setCreateName("");
                    setStatusMessage(null);
                    setCreateModal("markdown");
                  }}
                >
                  <FilePlus2 size={14} />
                  <span>新建 Markdown 文档</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="vl-menu-item"
                  onClick={() => {
                    setCreateMenuOpen(false);
                    setCreateName("");
                    setStatusMessage(null);
                    setCreateModal("mindmap");
                  }}
                >
                  <GitBranch size={14} />
                  <span>新建思维导图</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="vl-menu-item"
                  onClick={() => {
                    setCreateMenuOpen(false);
                    setCreateName("");
                    setStatusMessage(null);
                    setCreateModal("folder");
                  }}
                >
                  <FolderPlus size={14} />
                  <span>新建文件夹</span>
                </button>
                <div className="vl-menu-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="vl-menu-item"
                  onClick={() => {
                    setCreateMenuOpen(false);
                    void handleImport();
                  }}
                >
                  <Upload size={14} />
                  <span>导入本地文件…</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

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
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setContextMenu({ x: e.clientX, y: e.clientY, entry });
                  }}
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
              <span>类型</span>
              <span>最近更新</span>
              <span>大小</span>
              <span className="space-col-actions">操作</span>
            </div>
            {visibleEntries.map((entry) => {
              const kind = entry.isDirectory ? "folder" : classifyFileEntry(entry);
              const isSelected = selectedPaths.includes(entry.path);
              return (
                <div
                  className={`space-row ${isSelected ? "selected" : ""}`}
                  key={entry.path}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setContextMenu({ x: e.clientX, y: e.clientY, entry });
                  }}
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
                        title="带入对话协作"
                        onClick={() => onAttachEntryToChat(entry)}
                      >
                        <AtSign size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="移动到其他目录"
                      onClick={() => openMoveDialog([entry.path])}
                    >
                      <FolderInput size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="复制副本"
                      onClick={() => void handleDuplicate(entry)}
                    >
                      <Copy size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="重命名"
                      onClick={() => {
                        setStatusMessage(null);
                        setRenameTarget(entry);
                        setRenameValue(entry.name);
                      }}
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="在访达中显示"
                      onClick={() => void window.veloom.files.revealInFinder(entry.path, project.path)}
                    >
                      <ExternalLink size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="移至废纸篓"
                      onClick={() => void handleDelete(entry)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Right-click Context Menu */}
      {contextMenu && (
        <div
          className="vl-menu space-ctx-menu"
          style={{
            position: "fixed",
            left: Math.min(contextMenu.x, window.innerWidth - 200),
            top: Math.min(contextMenu.y, window.innerHeight - 260),
            zIndex: 80,
          }}
        >
          <button
            type="button"
            className="vl-menu-item"
            onClick={() => {
              const target = contextMenu.entry;
              setContextMenu(null);
              void openEntry(target);
            }}
          >
            <Eye size={13} />
            <span>{contextMenu.entry.isDirectory ? "打开文件夹" : "打开预览 / 编辑"}</span>
          </button>
          {!contextMenu.entry.isDirectory && onAttachEntryToChat && (
            <button
              type="button"
              className="vl-menu-item"
              onClick={() => {
                const target = contextMenu.entry;
                setContextMenu(null);
                onAttachEntryToChat(target);
              }}
            >
              <AtSign size={13} />
              <span>带入对话协作</span>
            </button>
          )}
          {!contextMenu.entry.isDirectory && loomEnabled && onDistillFileToLoom && (
            <button
              type="button"
              className="vl-menu-item"
              onClick={() => {
                const target = contextMenu.entry;
                setContextMenu(null);
                onDistillFileToLoom(target);
              }}
            >
              <Layers size={13} />
              <span>沉淀到脉络</span>
            </button>
          )}
          <div className="vl-menu-sep" />
          <button
            type="button"
            className="vl-menu-item"
            onClick={() => {
              const target = contextMenu.entry;
              setContextMenu(null);
              openMoveDialog([target.path]);
            }}
          >
            <FolderInput size={13} />
            <span>移动到目录…</span>
          </button>
          <button
            type="button"
            className="vl-menu-item"
            onClick={() => {
              const target = contextMenu.entry;
              setContextMenu(null);
              void handleDuplicate(target);
            }}
          >
            <Copy size={13} />
            <span>创建副本</span>
          </button>
          <button
            type="button"
            className="vl-menu-item"
            onClick={() => {
              const target = contextMenu.entry;
              setContextMenu(null);
              setRenameTarget(target);
              setRenameValue(target.name);
            }}
          >
            <Pencil size={13} />
            <span>重命名</span>
          </button>
          <button
            type="button"
            className="vl-menu-item"
            onClick={() => {
              const target = contextMenu.entry;
              setContextMenu(null);
              void window.veloom.files.revealInFinder(target.path, project.path);
            }}
          >
            <ExternalLink size={13} />
            <span>在访达中显示</span>
          </button>
          <div className="vl-menu-sep" />
          <button
            type="button"
            className="vl-menu-item danger"
            onClick={() => {
              const target = contextMenu.entry;
              setContextMenu(null);
              void handleDelete(target);
            }}
          >
            <Trash2 size={13} />
            <span>移至废纸篓</span>
          </button>
        </div>
      )}

      {/* Move to Directory Dialog */}
      <Dialog.Root open={moveTargets !== null} onOpenChange={(o) => !o && !moving && setMoveTargets(null)}>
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
      <Dialog.Root open={createModal !== null} onOpenChange={(o) => !o && setCreateModal(null)}>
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
              保存位置：{currentDir || project.path}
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
      <Dialog.Root open={renameTarget !== null} onOpenChange={(o) => !o && setRenameTarget(null)}>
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
