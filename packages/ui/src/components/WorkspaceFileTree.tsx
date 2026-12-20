import { useProjectPathChange } from "../app/ProjectPathChanges.js";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  BarChart3,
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
import {
  isChartFileName,
  isMindMapFileName,
  MINDMAP_DEFAULT_EXT,
  stripMindMapExt,
} from "../../../shared/src/AttachmentTypes.js";
import { createDefaultMindMap } from "../../../shared/src/Mindmap.js";
import type { FileEntry, PromptAttachment } from "../../../shared/src/Types.js";
import { confirmAction } from "./ConfirmDialog.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { FileActionMenu, FileMenuButton, type FileMenuAnchor, type FileMenuItem } from "./FileActionMenu.js";
import { useFloatingToast } from "./FloatingToast.js";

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
  anchor: FileMenuAnchor;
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
  return isMindMapFileName(name);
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
  if (isChartFileName(entry.name)) return <BarChart3 size={14} />;
  if (entry.ext === ".xlsx" || entry.ext === ".xlsm" || entry.ext === ".csv" || entry.ext === ".tsv")
    return <FileSpreadsheet size={14} />;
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
  const [searchFocused, setSearchFocused] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocusIdx, setSearchFocusIdx] = useState(0);
  const [allFiles, setAllFiles] = useState<FileEntry[]>([]);
  const [loadingSearch, setLoadingSearch] = useState(false);
  const [searchRevision, setSearchRevision] = useState(0);

  const [creatingState, setCreatingState] = useState<{
    kind: "markdown" | "mindmap" | "folder";
    parentDir: string;
    parentLabel: string;
  } | null>(null);
  const [newItemName, setNewItemName] = useState("");

  const [renamingEntry, setRenamingEntry] = useState<FileEntry | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameFinished = useRef(false);

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const toast = useFloatingToast();

  const showToast = useCallback(
    (msg: string) => {
      toast.show(msg);
    },
    [toast]
  );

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
    if (searchFocused || searchQuery.trim()) {
      setLoadingSearch(true);
      try {
        setAllFiles(await window.veloom.files.listProjectFiles(projectRoot, showHidden));
      } finally {
        setLoadingSearch(false);
      }
    }
  }, [projectRoot, expandedDirs, loadDir, showHidden, searchFocused, searchQuery]);

  useProjectPathChange(({ root, from, to }) => {
    if (root !== projectRoot) return;
    setSearchRevision((value) => value + 1);
    for (const dir of new Set([getParentDir(from), getParentDir(to)])) {
      if (dir === projectRoot || expandedDirs[dir]) void loadDir(dir, showHidden);
    }
  });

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

  // Fetch flat file index lazily when search is focused or active
  const searchActive = searchFocused || Boolean(searchQuery.trim());
  useEffect(() => {
    if (!searchActive || !projectRoot) return;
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
  }, [searchActive, projectRoot, showHidden, searchRevision]);

  // Focus & select stem when inline rename starts
  useEffect(() => {
    if (!renamingEntry) return;
    renameFinished.current = false;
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
      prev && prev.kind === kind && prev.parentDir === parentDir ? null : { kind, parentDir, parentLabel }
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
      newItemName.trim() || (kind === "markdown" ? "新文档" : kind === "mindmap" ? "新脑图" : "新建文件夹");
    const safe = raw.replace(/[\\/:*?"<>|]/g, "-");
    const normParent = parentDir.replace(/\/+$/, "");
    const normRoot = projectRoot.replace(/\/+$/, "");

    if (kind === "folder") {
      const targetDir = `${normParent}/${safe}`;
      await window.veloom.files.createDir(targetDir, projectRoot);
      setSearchRevision((value) => value + 1);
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
      setSearchRevision((value) => value + 1);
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

    const fileName = safe.toLowerCase().endsWith(MINDMAP_DEFAULT_EXT)
      ? safe
      : `${safe}${MINDMAP_DEFAULT_EXT}`;
    const fullPath = `${normParent}/${fileName}`;
    const relPath = fullPath.slice(normRoot.length + 1);
    const title = stripMindMapExt(fileName);
    const rawJson = JSON.stringify(createDefaultMindMap(title), null, 2);
    await window.veloom.files.createText(fullPath, projectRoot, rawJson);
    setSearchRevision((value) => value + 1);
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
        size: rawJson.length,
        ext: MINDMAP_DEFAULT_EXT,
      },
      "edit"
    );
  }

  async function handleCommitRename() {
    if (!projectRoot || !renamingEntry || renameFinished.current) return;
    renameFinished.current = true;
    const trimmed = renameDraft.trim();
    const target = renamingEntry;
    setRenamingEntry(null);
    if (!trimmed || trimmed === target.name) return;
    try {
      const flushed = (await flushAllAutoSaves("workbench")) && (await flushAllAutoSaves("space"));
      if (!flushed) {
        showToast("有未保存的编辑未能落盘，请先保存后再重命名");
        return;
      }
      const res = await window.veloom.files.renameItem(target.path, trimmed, projectRoot);
      if (res.ok) {
        onFileRenamed?.(target.path, res.newPath, target.isDirectory);
        if (target.isDirectory && expandedDirs[target.path]) {
          setExpandedDirs((prev) => {
            const next = { ...prev };
            delete next[target.path];
            next[res.newPath] = true;
            return next;
          });
          await loadDir(res.newPath, showHidden);
        }
        showToast(`已重命名为「${trimmed}」`);
      }
    } catch (err) {
      showToast(`重命名失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleDeleteEntry(entry: FileEntry) {
    if (!projectRoot) return;
    const label = entry.isDirectory ? `文件夹「${entry.name}」及其内容` : `文件「${entry.name}」`;
    if (
      !(await confirmAction({
        title: "移至废纸篓？",
        description: `确定将${label}移至系统废纸篓吗？`,
        confirmLabel: "移至废纸篓",
        tone: "danger",
      }))
    ) {
      return;
    }
    try {
      const res = await window.veloom.files.deleteItem(entry.path, projectRoot);
      if (res.ok) {
        setSearchRevision((value) => value + 1);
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
    try {
      const res = await window.veloom.files.importFiles(targetDir, projectRoot);
      if (res.imported.length > 0) {
        setSearchRevision((value) => value + 1);
        if (targetDir !== projectRoot) {
          setExpandedDirs((prev) => ({ ...prev, [targetDir]: true }));
        }
        await loadDir(targetDir, showHidden);
        showToast(`已导入 ${res.imported.length} 个文件`);
      }
    } catch (err) {
      showToast(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function openMenuAt(entry: FileEntry, event: React.MouseEvent<HTMLElement>) {
    event.preventDefault();
    const trigger = event.currentTarget.querySelector<HTMLElement>(".rft-row-more") ?? event.currentTarget;
    setContextMenu({ entry, anchor: { trigger, point: { x: event.clientX, y: event.clientY } } });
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

  const hasExpandedDirs = useMemo(() => Object.values(expandedDirs).some(Boolean), [expandedDirs]);

  if (!projectRoot) {
    return (
      <div className="rft-empty">
        <Folder size={22} />
        <div>先在左侧打开一个本地项目文件夹，即可在此浏览完整目录树与管理文件。</div>
      </div>
    );
  }

  const rootEntries = childrenByDir[projectRoot] ?? [];

  function renameInput(entry: FileEntry) {
    return (
      <input
        ref={renameInputRef}
        className="rft-rename-input"
        aria-label={`重命名 ${entry.name}`}
        value={renameDraft}
        onChange={(event) => setRenameDraft(event.target.value)}
        onBlur={() => void handleCommitRename()}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void handleCommitRename();
          } else if (event.key === "Escape") {
            event.preventDefault();
            renameFinished.current = true;
            setRenamingEntry(null);
          }
        }}
      />
    );
  }

  function moreButton(entry: FileEntry) {
    return (
      <button
        type="button"
        className="rft-row-more"
        aria-haspopup="menu"
        aria-expanded={contextMenu?.entry.path === entry.path}
        aria-label={`${entry.name} 更多操作`}
        title="更多操作"
        onClick={(event) =>
          setContextMenu(
            contextMenu?.entry.path === entry.path
              ? null
              : { entry, anchor: { trigger: event.currentTarget } }
          )
        }
      >
        <MoreHorizontal size={14} />
      </button>
    );
  }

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
            <div className="rft-row rft-row-renaming" style={{ paddingLeft: 10 + depth * 14 }}>
              <span className="rft-chevron">
                {entry.isDirectory ? (
                  isExpanded ? (
                    <ChevronDown size={12} />
                  ) : (
                    <ChevronRight size={12} />
                  )
                ) : null}
              </span>
              <span className="rft-icon">
                <FileIcon entry={entry} expanded={isExpanded} />
              </span>
              {renameInput(entry)}
            </div>
          ) : (
            <div
              className={`rft-row-wrap ${isActive ? "active" : ""} ${
                contextMenu?.entry.path === entry.path ? "menu-open" : ""
              }`}
              onContextMenu={(e) => {
                openMenuAt(entry, e);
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
                    isExpanded ? (
                      <ChevronDown size={12} />
                    ) : (
                      <ChevronRight size={12} />
                    )
                  ) : null}
                </span>
                <span className="rft-icon">
                  <FileIcon entry={entry} expanded={isExpanded} />
                </span>
                <span className="rft-name">{entry.name}</span>
              </button>

              {moreButton(entry)}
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

  const rootPath = projectRoot;
  function creationActions(directory: FileEntry | null): FileMenuItem[] {
    return [
      {
        label: "新建 Markdown 文档",
        icon: <FilePlus2 size={14} />,
        run: () => startCreate("markdown", directory),
      },
      { label: "新建思维导图", icon: <GitBranch size={14} />, run: () => startCreate("mindmap", directory) },
      { label: "新建文件夹", icon: <FolderPlus size={14} />, run: () => startCreate("folder", directory) },
      {
        label: "导入本地文件…",
        icon: <Upload size={14} />,
        run: () => void handleImportFiles(directory?.path ?? rootPath),
      },
    ];
  }

  const directoryActions: FileMenuItem[] = [
    ...creationActions(null),
    null,
    {
      label: "显示隐藏文件",
      icon: showHidden ? <Eye size={14} /> : <EyeOff size={14} />,
      checked: showHidden,
      run: () => setShowHidden((value) => !value),
    },
    {
      label: "折叠全部目录",
      icon: <ChevronsDownUp size={14} />,
      disabled: !hasExpandedDirs,
      run: () => setExpandedDirs({}),
    },
    {
      label: "在访达中打开根目录",
      icon: <FolderOpen size={14} />,
      run: () => void window.veloom.files.revealInFinder(rootPath, rootPath),
    },
  ];

  function entryActions(entry: FileEntry): FileMenuItem[] {
    const actions: FileMenuItem[] = entry.isDirectory
      ? creationActions(entry)
      : [
          { label: "在标签页打开", icon: <FileText size={14} />, run: () => onOpenFile(entry) },
          ...(onOpenInSpace
            ? [{ label: "在空间中打开", icon: <Maximize2 size={14} />, run: () => onOpenInSpace(entry.path) }]
            : []),
          ...(onAttachFileToChat
            ? [
                {
                  label: "引用到当前对话",
                  icon: <AtSign size={14} />,
                  run: () => {
                    onAttachFileToChat({
                      id: crypto.randomUUID(),
                      kind: "file",
                      name: entry.name,
                      path: entry.path,
                      relativePath: entry.relativePath,
                    });
                    showToast(`已引用到对话：${entry.name}`);
                  },
                },
              ]
            : []),
        ];
    return [
      ...actions,
      null,
      {
        label: "重命名",
        icon: <Pencil size={14} />,
        run: () => {
          setRenamingEntry(entry);
          setRenameDraft(entry.name);
        },
      },
      {
        label: "复制相对路径",
        icon: <Copy size={14} />,
        run: () =>
          void navigator.clipboard?.writeText(entry.relativePath).then(() => showToast("已复制相对路径")),
      },
      {
        label: "在访达中显示",
        icon: <FolderOpen size={14} />,
        run: () => void window.veloom.files.revealInFinder(entry.path, rootPath),
      },
      null,
      {
        label: "移至废纸篓",
        icon: <Trash2 size={14} />,
        danger: true,
        run: () => void handleDeleteEntry(entry),
      },
    ];
  }

  return (
    <div className="rft-root">
      <div className="rp-subtoolbar rft-toolbar" role="toolbar" aria-label="本地文件工具栏">
        <span className="vl-capsule-pill vl-capsule-identity rft-identity" title={projectRoot}>
          <FolderOpen size={13} />
          <span className="vl-capsule-title">
            {projectName || projectRoot.split("/").pop() || "项目目录"}
          </span>
        </span>
        <div className="vl-capsule-search rft-search-capsule">
          <Search size={13} className="vl-capsule-search-icon" />
          <input
            className="rft-search-input"
            placeholder="搜索文件名或路径…"
            aria-label="搜索文件名或路径"
            value={searchQuery}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setSearchQuery("");
                e.currentTarget.blur();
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
          />
          {searchQuery && (
            <button
              type="button"
              className="vl-capsule-search-clear"
              onClick={() => setSearchQuery("")}
              title="清空搜索"
              aria-label="清空搜索"
            >
              <X size={12} />
            </button>
          )}
        </div>
        <div className="rp-subtoolbar-actions">
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="刷新目录树"
            aria-label="刷新目录树"
            onClick={() => void refreshTree()}
          >
            <RefreshCw size={13} />
          </button>
          <FileMenuButton
            label="更多目录操作"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            items={directoryActions}
          />
        </div>
      </div>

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
              title="取消新建"
              aria-label="取消新建"
              onClick={() => setCreatingState(null)}
            >
              <X size={11} />
            </button>
          </div>
          <div className="create-map-bar" style={{ padding: 0, borderBottom: "none" }}>
            <input
              className="text-input"
              style={{ height: 28, fontSize: 12 }}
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

      <div className="rft-scroll" onScroll={() => contextMenu && setContextMenu(null)}>
        {searchQuery.trim() ? (
          loadingSearch ? (
            <div className="rft-sub-note">搜索工作区中…</div>
          ) : searchHits.length === 0 ? (
            <div className="rft-sub-note">未找到匹配「{searchQuery.trim()}」的文件</div>
          ) : (
            <>
              <div className="rft-search-count">找到 {searchHits.length} 个匹配文件</div>
              {searchHits.map((entry, idx) => (
                <div
                  key={entry.path}
                  className="rft-row-wrap"
                  onContextMenu={(event) => openMenuAt(entry, event)}
                >
                  {renamingEntry?.path === entry.path ? (
                    renameInput(entry)
                  ) : (
                    <>
                      <button
                        type="button"
                        className={`rft-search-row ${activeFilePath === entry.path || idx === searchFocusIdx ? "active" : ""}`}
                        title={entry.relativePath}
                        onMouseEnter={() => setSearchFocusIdx(idx)}
                        onClick={() => onOpenFile(entry)}
                      >
                        <span className="rft-icon">
                          <FileIcon entry={entry} />
                        </span>
                        <span className="rft-search-texts">
                          <span className="rft-name">{highlightMatch(entry.name, searchQuery.trim())}</span>
                          <span className="rft-rel">
                            {highlightMatch(entry.relativePath, searchQuery.trim())}
                          </span>
                        </span>
                      </button>
                      {moreButton(entry)}
                    </>
                  )}
                </div>
              ))}
            </>
          )
        ) : loadingDirs[projectRoot] && rootEntries.length === 0 ? (
          <div className="rft-sub-note">读取目录中…</div>
        ) : rootEntries.length === 0 ? (
          <div className="rft-sub-note">目录为空</div>
        ) : (
          renderNodes(rootEntries, 0)
        )}
      </div>

      {contextMenu && (
        <FileActionMenu
          label={contextMenu.entry.name}
          anchor={contextMenu.anchor}
          items={entryActions(contextMenu.entry)}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
}
