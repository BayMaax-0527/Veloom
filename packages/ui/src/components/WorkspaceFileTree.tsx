import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  Eye,
  EyeOff,
  FileCode2,
  FileImage,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Maximize2,
  MoreHorizontal,
  Pencil,
  Presentation,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { createDefaultMindMap } from "../../../shared/src/mindmap.js";
import type { FileEntry, PromptAttachment } from "../../../shared/src/types.js";

interface WorkspaceFileTreeProps {
  projectRoot: string | null;
  projectName?: string | null;
  activeFilePath?: string | null;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  onOpenFile: (entry: FileEntry, mode?: "preview" | "edit" | "split") => void;
  onOpenInSpace?: (filePath: string) => void;
  onAttachFileToChat?: (attachment: PromptAttachment) => void;
  onFileRenamed?: (oldPath: string, newPath: string, isDirectory: boolean) => void;
  onFileDeleted?: (targetPath: string, isDirectory: boolean) => void;
}

interface ContextMenuState {
  entry: FileEntry;
  x: number;
  y: number;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);
const CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".json",
  ".css",
  ".html",
  ".yml",
  ".yaml",
  ".sql",
  ".sh",
  ".py",
  ".toml",
  ".xml",
]);
const OFFICE_EXTS = new Set([".pdf", ".docx", ".doc", ".pptx", ".ppt"]);
const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function isMindMapName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".mindmap.json") || lower.endsWith(".vmap.json") || lower.endsWith(".mm.json");
}

function sortEntries(entries: FileEntry[]): FileEntry[] {
  return [...entries].sort(
    (a, b) => Number(b.isDirectory) - Number(a.isDirectory) || naturalCollator.compare(a.name, b.name)
  );
}

function getParentDir(targetPath: string): string {
  const normalized = targetPath.replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx > 0 ? normalized.slice(0, idx) : normalized;
}

function getAncestorDirs(filePath: string, rootPath: string): string[] {
  const normRoot = rootPath.replace(/\/+$/, "");
  if (!filePath.startsWith(`${normRoot}/`)) return [];
  const rel = filePath.slice(normRoot.length + 1);
  const parts = rel.split("/");
  if (parts.length <= 1) return [];
  const dirs: string[] = [];
  let cur = normRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = `${cur}/${parts[i]}`;
    dirs.push(cur);
  }
  return dirs;
}

function FileIcon({ entry, expanded }: { entry: FileEntry; expanded?: boolean }) {
  if (entry.isDirectory) {
    return expanded ? <FolderOpen size={14} /> : <Folder size={14} />;
  }
  if (isMindMapName(entry.name)) return <GitBranch size={14} />;
  if (entry.ext === ".xlsx" || entry.ext === ".csv") return <FileSpreadsheet size={14} />;
  if (entry.ext === ".pptx" || entry.ext === ".ppt") return <Presentation size={14} />;
  if (IMAGE_EXTS.has(entry.ext)) return <FileImage size={14} />;
  if (CODE_EXTS.has(entry.ext)) return <FileCode2 size={14} />;
  if (OFFICE_EXTS.has(entry.ext)) return <FileText size={14} />;
  return <FileText size={14} />;
}

function highlightMatch(text: string, query: string): React.ReactNode {
  if (!query) return text;
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const idx = lower.indexOf(q);
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rft-mark">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export function WorkspaceFileTree({
  projectRoot,
  projectName,
  activeFilePath,
  fileChangedSignal,
  onOpenFile,
  onOpenInSpace,
  onAttachFileToChat,
  onFileRenamed,
  onFileDeleted,
}: WorkspaceFileTreeProps) {
  const [childrenByDir, setChildrenByDir] = useState<Record<string, FileEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [showHidden, setShowHidden] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocusIdx, setSearchFocusIdx] = useState(0);
  const [allFiles, setAllFiles] = useState<FileEntry[]>([]);
  const [loadingSearch, setLoadingSearch] = useState(false);

  const [creatingState, setCreatingState] = useState<{
    kind: "markdown" | "mindmap" | "folder";
    parentDir: string;
    parentLabel: string;
  } | null>(null);
  const [newItemName, setNewItemName] = useState("");

  const [renamingEntry, setRenamingEntry] = useState<FileEntry | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [feedbackMsg, setFeedbackMsg] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setFeedbackMsg(msg);
    window.setTimeout(() => {
      setFeedbackMsg((cur) => (cur === msg ? null : cur));
    }, 2400);
  }, []);

  const loadDir = useCallback(
    async (dirPath: string, hiddenFlag: boolean) => {
      if (!projectRoot) return;
      setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }));
      try {
        const list = await window.veloom.files.list(dirPath, projectRoot, hiddenFlag);
        setChildrenByDir((prev) => ({ ...prev, [dirPath]: sortEntries(list) }));
      } catch {
        setChildrenByDir((prev) => ({ ...prev, [dirPath]: [] }));
      } finally {
        setLoadingDirs((prev) => ({ ...prev, [dirPath]: false }));
      }
    },
    [projectRoot]
  );

  // Reset tree when project switches
  useEffect(() => {
    setChildrenByDir({});
    setExpandedDirs({});
    setSearchQuery("");
    setCreatingState(null);
    setRenamingEntry(null);
    setContextMenu(null);
    if (projectRoot) {
      void loadDir(projectRoot, showHidden);
    }
  }, [projectRoot]);

  const refreshTree = useCallback(async () => {
    if (!projectRoot) return;
    const dirsToRefresh = [
      projectRoot,
      ...Object.entries(expandedDirs)
        .filter(([, isOpen]) => isOpen)
        .map(([dir]) => dir),
    ];
    await Promise.all(dirsToRefresh.map((d) => loadDir(d, showHidden)));
    if (showSearch) {
      setLoadingSearch(true);
      try {
        setAllFiles(await window.veloom.files.listProjectFiles(projectRoot, showHidden));
      } finally {
        setLoadingSearch(false);
      }
    }
  }, [projectRoot, expandedDirs, loadDir, showHidden, showSearch]);

  // Reload when showHidden changes
  useEffect(() => {
    if (!projectRoot) return;
    void refreshTree();
  }, [showHidden]);

  // Refresh affected directory when external disk changes happen
  useEffect(() => {
    if (!fileChangedSignal || !projectRoot) return;
    if (!fileChangedSignal.filePath.startsWith(projectRoot)) return;
    const parent = getParentDir(fileChangedSignal.filePath);
    if (parent === projectRoot || expandedDirs[parent]) {
      void loadDir(parent, showHidden);
    }
  }, [fileChangedSignal?.seq]);

  // Auto-expand ancestor folders when activeFilePath changes (1:1 evercalc-next auto-locate)
  useEffect(() => {
    if (!activeFilePath || !projectRoot) return;
    const ancestors = getAncestorDirs(activeFilePath, projectRoot);
    if (ancestors.length === 0) return;
    setExpandedDirs((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const dir of ancestors) {
        if (!next[dir]) {
          next[dir] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const dir of ancestors) {
      if (!childrenByDir[dir]) {
        void loadDir(dir, showHidden);
      }
    }
  }, [activeFilePath, projectRoot]);

  // Fetch flat file index when search opens
  useEffect(() => {
    if (!showSearch || !projectRoot) return;
    let cancelled = false;
    setLoadingSearch(true);
    void window.veloom.files
      .listProjectFiles(projectRoot, showHidden)
      .then((list) => {
        if (!cancelled) setAllFiles(list);
      })
      .finally(() => {
        if (!cancelled) setLoadingSearch(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showSearch, projectRoot, showHidden]);

  // Dismiss context menu on outside click / Escape
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [contextMenu]);

  // Focus & select stem when inline rename starts
  useEffect(() => {
    if (!renamingEntry) return;
    const input = renameInputRef.current;
    if (!input) return;
    input.focus();
    const dotIdx = !renamingEntry.isDirectory ? renamingEntry.name.lastIndexOf(".") : -1;
    if (dotIdx > 0) {
      input.setSelectionRange(0, dotIdx);
    } else {
      input.select();
    }
  }, [renamingEntry]);

  async function toggleDirectory(entry: FileEntry) {
    const nextOpen = !expandedDirs[entry.path];
    setExpandedDirs((prev) => ({ ...prev, [entry.path]: nextOpen }));
    if (nextOpen && !childrenByDir[entry.path]) {
      await loadDir(entry.path, showHidden);
    }
  }

  function startCreate(kind: "markdown" | "mindmap" | "folder", targetDir?: FileEntry | null) {
    if (!projectRoot) return;
    const parentDir = targetDir ? targetDir.path : projectRoot;
    const parentLabel = targetDir ? targetDir.relativePath : "根目录";
    setCreatingState((prev) =>
      prev && prev.kind === kind && prev.parentDir === parentDir
        ? null
        : { kind, parentDir, parentLabel }
    );
    setNewItemName("");
    if (targetDir) {
      setExpandedDirs((prev) => ({ ...prev, [targetDir.path]: true }));
      if (!childrenByDir[targetDir.path]) {
        void loadDir(targetDir.path, showHidden);
      }
    }
  }

  async function handleCreateItem() {
    try {
      await createItem();
    } catch (error) {
      showToast(`创建失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function createItem() {
    if (!projectRoot || !creatingState) return;
    const { kind, parentDir } = creatingState;
    const raw =
      newItemName.trim() ||
      (kind === "markdown" ? "新文档" : kind === "mindmap" ? "新脑图" : "新建文件夹");
    const safe = raw.replace(/[\\/:*?"<>|]/g, "-");
    const normParent = parentDir.replace(/\/+$/, "");
    const normRoot = projectRoot.replace(/\/+$/, "");

    if (kind === "folder") {
      const targetDir = `${normParent}/${safe}`;
      await window.veloom.files.createDir(targetDir, projectRoot);
      setCreatingState(null);
      setNewItemName("");
      setExpandedDirs((prev) => ({ ...prev, [parentDir]: true }));
      await loadDir(parentDir, showHidden);
      return;
    }

    if (kind === "markdown") {
      const fileName = safe.endsWith(".md") ? safe : `${safe}.md`;
      const fullPath = `${normParent}/${fileName}`;
      const relPath = fullPath.slice(normRoot.length + 1);
      const title = fileName.replace(/\.md$/i, "");
      const content = `# ${title}\n\n`;
      await window.veloom.files.createText(fullPath, projectRoot, content);
      setCreatingState(null);
      setNewItemName("");
      if (parentDir !== projectRoot) {
        setExpandedDirs((prev) => ({ ...prev, [parentDir]: true }));
      }
      await loadDir(parentDir, showHidden);
      onOpenFile(
        {
          name: fileName,
          path: fullPath,
          relativePath: relPath,
          isDirectory: false,
          size: content.length,
          ext: ".md",
        },
        "edit"
      );
      return;
    }

    const fileName = safe.endsWith(".mindmap.json") ? safe : `${safe}.mindmap.json`;
    const fullPath = `${normParent}/${fileName}`;
    const relPath = fullPath.slice(normRoot.length + 1);
    const title = fileName.replace(/\.mindmap\.json$/i, "");
    const rawJson = JSON.stringify(createDefaultMindMap(title), null, 2);
    await window.veloom.files.createText(fullPath, projectRoot, rawJson);
    setCreatingState(null);
    setNewItemName("");
    if (parentDir !== projectRoot) {
      setExpandedDirs((prev) => ({ ...prev, [parentDir]: true }));
    }
    await loadDir(parentDir, showHidden);
    onOpenFile({
      name: fileName,
      path: fullPath,
      relativePath: relPath,
      isDirectory: false,
      size: rawJson.length,
      ext: ".json",
    });
  }

  async function handleCommitRename() {
    if (!projectRoot || !renamingEntry) return;
    const trimmed = renameDraft.trim();
    const target = renamingEntry;
    setRenamingEntry(null);
    if (!trimmed || trimmed === target.name) return;
    try {
      const res = await window.veloom.files.renameItem(target.path, trimmed, projectRoot);
      if (res.ok) {
        const parent = getParentDir(target.path);
        await loadDir(parent, showHidden);
        if (target.isDirectory && expandedDirs[target.path]) {
          setExpandedDirs((prev) => {
            const next = { ...prev };
            delete next[target.path];
            next[res.newPath] = true;
            return next;
          });
          await loadDir(res.newPath, showHidden);
        }
        onFileRenamed?.(target.path, res.newPath, target.isDirectory);
        showToast(`已重命名为「${trimmed}」`);
      }
    } catch (err) {
      showToast(`重命名失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleDeleteEntry(entry: FileEntry) {
    if (!projectRoot) return;
    const label = entry.isDirectory ? `文件夹「${entry.name}」及其内容` : `文件「${entry.name}」`;
    if (!window.confirm(`确定将${label}移至废纸篓吗？`)) return;
    try {
      const res = await window.veloom.files.deleteItem(entry.path, projectRoot);
      if (res.ok) {
        const parent = getParentDir(entry.path);
        await loadDir(parent, showHidden);
        onFileDeleted?.(entry.path, entry.isDirectory);
        showToast(`已移至废纸篓：${entry.name}`);
      }
    } catch (err) {
      showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleImportFiles(targetDir: string) {
    if (!projectRoot) return;
    const res = await window.veloom.files.importFiles(targetDir, projectRoot);
    if (res.imported.length > 0) {
      if (targetDir !== projectRoot) {
        setExpandedDirs((prev) => ({ ...prev, [targetDir]: true }));
      }
      await loadDir(targetDir, showHidden);
      showToast(`已导入 ${res.imported.length} 个文件`);
    }
  }

  function openMenuAt(entry: FileEntry, clientX: number, clientY: number) {
    const menuWidth = 204;
    const menuHeight = entry.isDirectory ? 276 : 252;
    const x = Math.min(clientX, Math.max(8, window.innerWidth - menuWidth - 10));
    const y = Math.min(clientY, Math.max(8, window.innerHeight - menuHeight - 10));
    setContextMenu({ entry, x, y });
  }

  const searchHits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return allFiles
      .filter((f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q))
      .slice(0, 100);
  }, [allFiles, searchQuery]);

  useEffect(() => {
    setSearchFocusIdx(0);
  }, [searchQuery]);

  const hasExpandedDirs = useMemo(
    () => Object.values(expandedDirs).some(Boolean),
    [expandedDirs]
  );

  if (!projectRoot) {
    return (
      <div className="rft-empty">
        <Folder size={22} />
        <div>先在左侧打开一个本地项目文件夹，即可在此浏览完整目录树与管理文件。</div>
      </div>
    );
  }

  const rootEntries = childrenByDir[projectRoot] ?? [];

  function renderNodes(entries: FileEntry[], depth: number): React.ReactNode {
    return entries.map((entry) => {
      const isExpanded = Boolean(expandedDirs[entry.path]);
      const isActive = activeFilePath === entry.path;
      const isLoadingDir = Boolean(loadingDirs[entry.path]);
      const isRenaming = renamingEntry?.path === entry.path;
      const children = childrenByDir[entry.path] ?? [];

      return (
        <React.Fragment key={entry.path}>
          {isRenaming ? (
            <div
              className="rft-row rft-row-renaming"
              style={{ paddingLeft: 10 + depth * 14 }}
            >
              <span className="rft-chevron">
                {entry.isDirectory ? (
                  isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />
                ) : null}
              </span>
              <span className="rft-icon">
                <FileIcon entry={entry} expanded={isExpanded} />
              </span>
              <input
                ref={renameInputRef}
                className="rft-rename-input"
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onBlur={() => void handleCommitRename()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleCommitRename();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setRenamingEntry(null);
                  }
                }}
              />
            </div>
          ) : (
            <div
              className={`rft-row-wrap ${isActive ? "active" : ""} ${
                contextMenu?.entry.path === entry.path ? "menu-open" : ""
              }`}
              onContextMenu={(e) => {
                e.preventDefault();
                openMenuAt(entry, e.clientX, e.clientY);
              }}
            >
              <button
                type="button"
                className={`rft-row ${isActive ? "active" : ""} ${
                  entry.name.startsWith(".") ? "hidden-item" : ""
                }`}
                style={{ paddingLeft: 10 + depth * 14 }}
                title={entry.relativePath}
                onClick={() => {
                  if (entry.isDirectory) {
                    void toggleDirectory(entry);
                  } else {
                    onOpenFile(entry);
                  }
                }}
              >
                <span className="rft-chevron">
                  {entry.isDirectory ? (
                    isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />
                  ) : null}
                </span>
                <span className="rft-icon">
                  <FileIcon entry={entry} expanded={isExpanded} />
                </span>
                <span className="rft-name">{entry.name}</span>
              </button>

              <button
                type="button"
                className="rft-row-more"
                aria-label={`${entry.name} 更多操作`}
                title="更多操作（右键亦可打开）"
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  openMenuAt(entry, rect.right - 180, rect.bottom + 4);
                }}
              >
                <MoreHorizontal size={13} />
              </button>
            </div>
          )}

          {entry.isDirectory &&
            isExpanded &&
            (isLoadingDir && children.length === 0 ? (
              <div className="rft-sub-note" style={{ paddingLeft: 32 + depth * 14 }}>
                读取中…
              </div>
            ) : children.length === 0 ? (
              <div className="rft-sub-note" style={{ paddingLeft: 32 + depth * 14 }}>
                空文件夹
              </div>
            ) : (
              renderNodes(children, depth + 1)
            ))}
        </React.Fragment>
      );
    });
  }

  return (
    <div className="rft-root">
      <div className="rft-toolbar">
        <span className="rft-root-label" title={projectRoot}>
          {projectName || projectRoot.split("/").pop() || "项目目录"}
        </span>
        <div className="rft-toolbar-actions">
          <button
            type="button"
            className={`icon-btn-sm ${showSearch ? "active" : ""}`}
            title="搜索工作区文件"
            onClick={() => {
              setShowSearch((v) => !v);
              if (showSearch) setSearchQuery("");
            }}
          >
            <Search size={13} />
          </button>
          <button
            type="button"
            className={`icon-btn-sm ${showHidden ? "active" : ""}`}
            title={showHidden ? "隐藏以 . 开头的隐藏项" : "显示以 . 开头的隐藏项"}
            onClick={() => setShowHidden((v) => !v)}
          >
            {showHidden ? <Eye size={13} /> : <EyeOff size={13} />}
          </button>
          {hasExpandedDirs && (
            <button
              type="button"
              className="icon-btn-sm"
              title="折叠全部已展开目录"
              onClick={() => setExpandedDirs({})}
            >
              <ChevronsDownUp size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn-sm"
            title="在根目录新建 Markdown 文档"
            onClick={() => startCreate("markdown")}
          >
            <FilePlus2 size={13} />
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title="在根目录新建思维导图"
            onClick={() => startCreate("mindmap")}
          >
            <GitBranch size={13} />
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title="在根目录新建文件夹"
            onClick={() => startCreate("folder")}
          >
            <FolderPlus size={13} />
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title="导入本地文件到根目录"
            onClick={() => void handleImportFiles(projectRoot)}
          >
            <Upload size={13} />
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title="在访达中打开根目录"
            onClick={() => void window.veloom.files.revealInFinder(projectRoot, projectRoot)}
          >
            <FolderOpen size={13} />
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title="刷新目录树"
            onClick={() => void refreshTree()}
          >
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      {showSearch && (
        <div className="rft-search-bar">
          <Search size={13} className="rft-search-ico" />
          <input
            className="rft-search-input"
            placeholder="搜索文件名或相对路径（↑↓ 导航，Enter 打开）…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setSearchQuery("");
                setShowSearch(false);
              } else if (e.key === "ArrowDown" && searchHits.length > 0) {
                e.preventDefault();
                setSearchFocusIdx((idx) => (idx + 1) % searchHits.length);
              } else if (e.key === "ArrowUp" && searchHits.length > 0) {
                e.preventDefault();
                setSearchFocusIdx((idx) => (idx - 1 + searchHits.length) % searchHits.length);
              } else if (e.key === "Enter" && searchHits[searchFocusIdx]) {
                e.preventDefault();
                onOpenFile(searchHits[searchFocusIdx]);
              }
            }}
            autoFocus
          />
          {searchQuery && (
            <button
              type="button"
              className="icon-btn-sm"
              onClick={() => setSearchQuery("")}
              aria-label="清空搜索"
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {creatingState && (
        <div className="rft-create-box">
          <div className="rft-create-target">
            <span>
              在 <code>{creatingState.parentLabel}</code> 中新建
              {creatingState.kind === "markdown"
                ? " Markdown"
                : creatingState.kind === "mindmap"
                  ? "思维导图"
                  : "文件夹"}
            </span>
            <button
              type="button"
              className="icon-btn-xs"
              aria-label="取消新建"
              onClick={() => setCreatingState(null)}
            >
              <X size={11} />
            </button>
          </div>
          <div className="create-map-bar" style={{ padding: 0, borderBottom: "none" }}>
            <input
              className="text-input"
              style={{ height: 27, fontSize: 12 }}
              placeholder={
                creatingState.kind === "markdown"
                  ? "输入 Markdown 文档名称…"
                  : creatingState.kind === "mindmap"
                    ? "输入思维导图名称…"
                    : "输入新建文件夹名称…"
              }
              value={newItemName}
              onChange={(e) => setNewItemName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleCreateItem();
                if (e.key === "Escape") setCreatingState(null);
              }}
              autoFocus
            />
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              style={{ flexShrink: 0 }}
              onClick={() => void handleCreateItem()}
            >
              创建
            </button>
          </div>
        </div>
      )}

      {feedbackMsg && <div className="draft-feedback">{feedbackMsg}</div>}

      <div className="rft-scroll" onScroll={() => contextMenu && setContextMenu(null)}>
        {showSearch && searchQuery.trim() ? (
          loadingSearch ? (
            <div className="rft-sub-note">搜索工作区中…</div>
          ) : searchHits.length === 0 ? (
            <div className="rft-sub-note">未找到匹配「{searchQuery.trim()}」的文件</div>
          ) : (
            <>
              <div className="rft-search-count">找到 {searchHits.length} 个匹配文件</div>
              {searchHits.map((f, idx) => (
                <button
                  key={f.path}
                  type="button"
                  className={`rft-search-row ${
                    activeFilePath === f.path || idx === searchFocusIdx ? "active" : ""
                  }`}
                  onMouseEnter={() => setSearchFocusIdx(idx)}
                  onClick={() => onOpenFile(f)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openMenuAt(f, e.clientX, e.clientY);
                  }}
                  title={f.relativePath}
                >
                  <span className="rft-icon">
                    <FileIcon entry={f} />
                  </span>
                  <span className="rft-search-texts">
                    <span className="rft-name">{highlightMatch(f.name, searchQuery.trim())}</span>
                    <span className="rft-rel">
                      {highlightMatch(f.relativePath, searchQuery.trim())}
                    </span>
                  </span>
                </button>
              ))}
            </>
          )
        ) : loadingDirs[projectRoot] && rootEntries.length === 0 ? (
          <div className="rft-sub-note">读取目录中…</div>
        ) : rootEntries.length === 0 ? (
          <div className="rft-sub-note">空目录（可点击上方图标新建文档、脑图或文件夹）</div>
        ) : (
          renderNodes(rootEntries, 0)
        )}
      </div>

      {/* Floating File/Folder Context Menu */}
      {contextMenu && (
        <div
          className="vl-menu rft-ctx-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {contextMenu.entry.isDirectory ? (
            <>
              <button
                type="button"
                className="vl-menu-item"
                onClick={() => {
                  const target = contextMenu.entry;
                  setContextMenu(null);
                  startCreate("markdown", target);
                }}
              >
                <FilePlus2 size={13} />
                <span className="vl-menu-item-text">在此新建 Markdown</span>
              </button>
              <button
                type="button"
                className="vl-menu-item"
                onClick={() => {
                  const target = contextMenu.entry;
                  setContextMenu(null);
                  startCreate("mindmap", target);
                }}
              >
                <GitBranch size={13} />
                <span className="vl-menu-item-text">在此新建思维导图</span>
              </button>
              <button
                type="button"
                className="vl-menu-item"
                onClick={() => {
                  const target = contextMenu.entry;
                  setContextMenu(null);
                  startCreate("folder", target);
                }}
              >
                <FolderPlus size={13} />
                <span className="vl-menu-item-text">在此新建子文件夹</span>
              </button>
              <button
                type="button"
                className="vl-menu-item"
                onClick={() => {
                  const target = contextMenu.entry;
                  setContextMenu(null);
                  void handleImportFiles(target.path);
                }}
              >
                <Upload size={13} />
                <span className="vl-menu-item-text">导入文件到此目录</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="vl-menu-item"
                onClick={() => {
                  const target = contextMenu.entry;
                  setContextMenu(null);
                  onOpenFile(target);
                }}
              >
                <FileText size={13} />
                <span className="vl-menu-item-text">在标签页打开</span>
              </button>
              {onOpenInSpace && (
                <button
                  type="button"
                  className="vl-menu-item"
                  onClick={() => {
                    const target = contextMenu.entry;
                    setContextMenu(null);
                    onOpenInSpace(target.path);
                  }}
                >
                  <Maximize2 size={13} />
                  <span className="vl-menu-item-text">在「空间」全屏打开</span>
                </button>
              )}
              {onAttachFileToChat && (
                <button
                  type="button"
                  className="vl-menu-item"
                  onClick={() => {
                    const target = contextMenu.entry;
                    setContextMenu(null);
                    onAttachFileToChat({
                      id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                      kind: "file",
                      name: target.name,
                      path: target.path,
                      relativePath: target.relativePath,
                    });
                    showToast(`已引用到对话：${target.name}`);
                  }}
                >
                  <AtSign size={13} />
                  <span className="vl-menu-item-text">引用到当前对话</span>
                </button>
              )}
            </>
          )}

          <div className="vl-menu-sep" />

          <button
            type="button"
            className="vl-menu-item"
            onClick={() => {
              const target = contextMenu.entry;
              setContextMenu(null);
              setRenamingEntry(target);
              setRenameDraft(target.name);
            }}
          >
            <Pencil size={13} />
            <span className="vl-menu-item-text">重命名</span>
          </button>
          <button
            type="button"
            className="vl-menu-item"
            onClick={() => {
              const target = contextMenu.entry;
              setContextMenu(null);
              void navigator.clipboard?.writeText(target.relativePath).then(() => {
                showToast("已复制相对路径");
              });
            }}
          >
            <Copy size={13} />
            <span className="vl-menu-item-text">复制相对路径</span>
          </button>
          <button
            type="button"
            className="vl-menu-item"
            onClick={() => {
              const target = contextMenu.entry;
              setContextMenu(null);
              void window.veloom.files.revealInFinder(target.path, projectRoot);
            }}
          >
            <FolderOpen size={13} />
            <span className="vl-menu-item-text">在访达中显示</span>
          </button>

          <div className="vl-menu-sep" />

          <button
            type="button"
            className="vl-menu-item danger"
            onClick={() => {
              const target = contextMenu.entry;
              setContextMenu(null);
              void handleDeleteEntry(target);
            }}
          >
            <Trash2 size={13} />
            <span className="vl-menu-item-text">移至废纸篓</span>
          </button>
        </div>
      )}
    </div>
  );
}
