import {
  ancestorDirsWithinRoot,
  basenameWorkspacePath,
  dirnameWorkspacePath,
  isPathEqualOrWithinRoot,
  joinWorkspacePath,
  rebaseWorkspacePath,
  relativeWorkspacePath,
  sameWorkspacePath,
} from "@veloom/shared/WorkspacePath.js";
import {
  AtSign,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  Eye,
  EyeOff,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Maximize2,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MINDMAP_DEFAULT_EXT, stripMindMapExt } from "../../../shared/src/AttachmentTypes.js";
import { createDefaultMindMap } from "../../../shared/src/Mindmap.js";
import type { FileEntry, PromptAttachment } from "../../../shared/src/Types.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { movedEntry, useProjectPathChange } from "../app/ProjectPathChanges.js";
import { useT } from "../app/UseLocale.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import { FileActionMenu, type FileMenuAnchor, FileMenuButton, type FileMenuItem } from "./FileActionMenu.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  matchesDeletedPath,
  publishProjectFileDeleted,
  subscribeProjectFileDeleted,
} from "./SpaceViewHelpers.js";
import {
  FileTreeCreateBox,
  type FileTreeCreatingState,
  FileTreeIcon,
  FileTreeSearchResults,
  sortEntries,
} from "./WorkspaceFileTreeParts.js";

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
  const { t } = useT();
  const [childrenByDir, setChildrenByDir] = useState<Record<string, FileEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [dirErrors, setDirErrors] = useState<Record<string, string>>({});
  const [showHidden, setShowHidden] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocusIdx, setSearchFocusIdx] = useState(0);
  const [allFiles, setAllFiles] = useState<FileEntry[]>([]);
  const [loadingSearch, setLoadingSearch] = useState(false);
  const [searchRevision, setSearchRevision] = useState(0);

  const [creatingState, setCreatingState] = useState<FileTreeCreatingState | null>(null);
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

  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  const loadSeqByDirRef = useRef<Map<string, number>>(new Map());
  const searchListSeqRef = useRef(0);

  const loadDir = useCallback(
    async (dirPath: string, hiddenFlag: boolean) => {
      if (!projectRoot) return;
      const targetRoot = projectRoot;
      const seq = (loadSeqByDirRef.current.get(dirPath) ?? 0) + 1;
      loadSeqByDirRef.current.set(dirPath, seq);
      setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }));
      setDirErrors((prev) => {
        if (!(dirPath in prev)) return prev;
        const next = { ...prev };
        delete next[dirPath];
        return next;
      });
      try {
        const list = await window.veloom.files.list(dirPath, targetRoot, hiddenFlag);
        if (projectRootRef.current !== targetRoot || loadSeqByDirRef.current.get(dirPath) !== seq) return;
        setChildrenByDir((prev) => ({ ...prev, [dirPath]: sortEntries(list) }));
      } catch (err) {
        if (projectRootRef.current !== targetRoot || loadSeqByDirRef.current.get(dirPath) !== seq) return;
        setDirErrors((prev) => ({
          ...prev,
          [dirPath]: err instanceof Error ? err.message : t("error.actionFailed"),
        }));
      } finally {
        if (projectRootRef.current === targetRoot && loadSeqByDirRef.current.get(dirPath) === seq) {
          setLoadingDirs((prev) => ({ ...prev, [dirPath]: false }));
        }
      }
    },
    [projectRoot, t]
  );

  // Reset tree when project switches
  useEffect(() => {
    loadSeqByDirRef.current.clear();
    searchListSeqRef.current += 1;
    setChildrenByDir({});
    setExpandedDirs({});
    setLoadingDirs({});
    setDirErrors({});
    setAllFiles([]);
    setLoadingSearch(false);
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
    const targetRoot = projectRoot;
    const dirsToRefresh = [
      targetRoot,
      ...Object.entries(expandedDirs)
        .filter(([, isOpen]) => isOpen)
        .map(([dir]) => dir),
    ];
    await Promise.all(dirsToRefresh.map((d) => loadDir(d, showHidden)));
    if (projectRootRef.current !== targetRoot) return;
    if (searchFocused || searchQuery.trim()) {
      const seq = ++searchListSeqRef.current;
      setLoadingSearch(true);
      try {
        const list = await window.veloom.files.listProjectFiles(targetRoot, showHidden);
        if (projectRootRef.current === targetRoot && searchListSeqRef.current === seq) {
          setAllFiles(list);
        }
      } catch {
        if (projectRootRef.current === targetRoot && searchListSeqRef.current === seq) {
          setAllFiles([]);
        }
      } finally {
        if (projectRootRef.current === targetRoot && searchListSeqRef.current === seq) {
          setLoadingSearch(false);
        }
      }
    }
  }, [projectRoot, expandedDirs, loadDir, showHidden, searchFocused, searchQuery]);

  useProjectPathChange((change) => {
    const { root, from, to, directory } = change;
    if (!sameWorkspacePath(root, projectRoot)) return;
    setSearchRevision((value) => value + 1);
    if (directory) {
      const remapPath = (p: string) => rebaseWorkspacePath(p, from, to, true);
      setExpandedDirs((prev) => {
        const next: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(prev)) next[remapPath(k)] = v;
        return next;
      });
      setChildrenByDir((prev) => {
        const next: Record<string, FileEntry[]> = {};
        for (const [k, entries] of Object.entries(prev)) {
          next[remapPath(k)] = entries.map((entry) => movedEntry(entry, change));
        }
        return next;
      });
    }
    for (const dir of new Set([dirnameWorkspacePath(from), dirnameWorkspacePath(to)])) {
      if (dir && (sameWorkspacePath(dir, projectRoot) || expandedDirs[dir])) void loadDir(dir, showHidden);
    }
  });

  useEffect(() => {
    if (!projectRoot) return;
    return subscribeProjectFileDeleted((detail) => {
      if (!sameWorkspacePath(detail.root, projectRoot)) return;
      setSearchRevision((value) => value + 1);
      setExpandedDirs((prev) => {
        const next: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (!matchesDeletedPath(k, detail)) next[k] = v;
        }
        return next;
      });
      setChildrenByDir((prev) => {
        const next: Record<string, FileEntry[]> = {};
        for (const [k, entries] of Object.entries(prev)) {
          if (matchesDeletedPath(k, detail)) continue;
          next[k] = entries.filter((entry) => !matchesDeletedPath(entry.path, detail));
        }
        return next;
      });
      const parent = dirnameWorkspacePath(detail.path);
      if (parent && (sameWorkspacePath(parent, projectRoot) || expandedDirs[parent])) {
        void loadDir(parent, showHidden);
      }
    });
  }, [projectRoot, expandedDirs, loadDir, showHidden]);

  // Reload when showHidden changes
  useEffect(() => {
    if (!projectRoot) return;
    void refreshTree();
  }, [showHidden]);

  // Refresh affected directory when external disk changes happen
  useEffect(() => {
    if (!fileChangedSignal || !projectRoot) return;
    if (!isPathEqualOrWithinRoot(fileChangedSignal.filePath, projectRoot)) return;
    const parent = dirnameWorkspacePath(fileChangedSignal.filePath);
    if (parent && (sameWorkspacePath(parent, projectRoot) || expandedDirs[parent])) {
      void loadDir(parent, showHidden);
    }
  }, [fileChangedSignal?.seq]);

  // Auto-expand ancestor folders when activeFilePath changes (1:1 evercalc-next auto-locate)
  useEffect(() => {
    if (!activeFilePath || !projectRoot) return;
    const ancestors = ancestorDirsWithinRoot(activeFilePath, projectRoot);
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
    const targetRoot = projectRoot;
    const seq = ++searchListSeqRef.current;
    setLoadingSearch(true);
    void window.veloom.files
      .listProjectFiles(targetRoot, showHidden)
      .then((list) => {
        if (!cancelled && projectRootRef.current === targetRoot && searchListSeqRef.current === seq) {
          setAllFiles(list);
        }
      })
      .catch(() => {
        if (!cancelled && projectRootRef.current === targetRoot && searchListSeqRef.current === seq) {
          setAllFiles([]);
        }
      })
      .finally(() => {
        if (!cancelled && projectRootRef.current === targetRoot && searchListSeqRef.current === seq) {
          setLoadingSearch(false);
        }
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
    const parentLabel = targetDir ? targetDir.relativePath : t("sf.tree.rootLabel");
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
      showToast(
        t("sf.tree.createFailed", { message: error instanceof Error ? error.message : String(error) })
      );
    }
  }

  async function createItem() {
    if (!projectRoot || !creatingState) return;
    const { kind, parentDir } = creatingState;
    const raw =
      newItemName.trim() ||
      (kind === "markdown"
        ? t("sf.tree.defaultDocName")
        : kind === "mindmap"
          ? t("sf.tree.defaultMindmapName")
          : t("sf.common.newFolder"));
    const safe = raw.replace(/[\\/:*?"<>|]/g, "-");

    if (kind === "folder") {
      const targetDir = joinWorkspacePath(parentDir, safe);
      await window.veloom.files.createDir(targetDir, projectRoot);
      setSearchRevision((value) => value + 1);
      setCreatingState(null);
      setNewItemName("");
      setExpandedDirs((prev) => ({ ...prev, [parentDir]: true }));
      await loadDir(parentDir, showHidden);
      return;
    }

    const isMd = kind === "markdown";
    const ext = isMd ? ".md" : MINDMAP_DEFAULT_EXT;
    const fileName = (isMd ? safe.endsWith(".md") : safe.toLowerCase().endsWith(MINDMAP_DEFAULT_EXT))
      ? safe
      : `${safe}${ext}`;
    const fullPath = joinWorkspacePath(parentDir, fileName);
    const relPath = relativeWorkspacePath(fullPath, projectRoot) ?? fileName;
    const content = isMd
      ? `# ${fileName.replace(/\.md$/i, "")}\n\n`
      : JSON.stringify(createDefaultMindMap(stripMindMapExt(fileName)), null, 2);
    await window.veloom.files.createText(fullPath, projectRoot, content);
    setSearchRevision((value) => value + 1);
    setCreatingState(null);
    setNewItemName("");
    if (!sameWorkspacePath(parentDir, projectRoot)) {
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
        ext,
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
        showToast(t("sf.tree.unsavedBeforeRename"));
        return;
      }
      const res = await window.veloom.files.renameItem(target.path, trimmed, projectRoot);
      if (res.ok) {
        onFileRenamed?.(target.path, res.newPath, target.isDirectory);
        setSearchRevision((value) => value + 1);
        const parentDir = dirnameWorkspacePath(target.path);
        if (target.isDirectory) {
          const change = { root: projectRoot, from: target.path, to: res.newPath, directory: true };
          const remapPath = (p: string) => rebaseWorkspacePath(p, target.path, res.newPath, true);
          const affectedExpanded = Object.entries(expandedDirs)
            .filter(([dir, isOpen]) => isOpen && isPathEqualOrWithinRoot(dir, target.path))
            .map(([dir]) => remapPath(dir));
          setExpandedDirs((prev) => {
            const next: Record<string, boolean> = {};
            for (const [k, v] of Object.entries(prev)) next[remapPath(k)] = v;
            return next;
          });
          setChildrenByDir((prev) => {
            const next: Record<string, FileEntry[]> = {};
            for (const [k, entries] of Object.entries(prev)) {
              next[remapPath(k)] = entries.map((entry) => movedEntry(entry, change));
            }
            return next;
          });
          const dirsToReload = Array.from(new Set([...(parentDir ? [parentDir] : []), ...affectedExpanded]));
          await Promise.all(dirsToReload.map((dir) => loadDir(dir, showHidden)));
        } else if (parentDir) {
          await loadDir(parentDir, showHidden);
        }
        showToast(t("sf.tree.renamedTo", { name: trimmed }));
      } else {
        const msg =
          "error" in res && typeof res.error === "string" && res.error ? res.error : t("error.actionFailed");
        showToast(t("sf.tree.renameFailed", { message: msg }));
      }
    } catch (err) {
      showToast(t("sf.tree.renameFailed", { message: err instanceof Error ? err.message : String(err) }));
    }
  }

  async function handleDeleteEntry(entry: FileEntry) {
    if (!projectRoot) return;
    const target = entry.isDirectory
      ? t("sf.tree.trashFolderTarget", { name: entry.name })
      : t("sf.tree.trashFileTarget", { name: entry.name });
    if (
      !(await confirmAction({
        title: t("sf.tree.trashConfirmTitle"),
        description: t("sf.tree.trashConfirmDesc", { target }),
        confirmLabel: t("sf.common.moveToTrash"),
        tone: "danger",
      }))
    ) {
      return;
    }
    try {
      const res = await window.veloom.files.deleteItem(entry.path, projectRoot);
      if (res.ok) {
        publishProjectFileDeleted({ root: projectRoot, path: entry.path, directory: entry.isDirectory });
        setSearchRevision((value) => value + 1);
        const parent = dirnameWorkspacePath(entry.path);
        await loadDir(parent, showHidden);
        onFileDeleted?.(entry.path, entry.isDirectory);
        showToast(t("sf.tree.movedToTrash", { name: entry.name }));
      } else {
        const msg =
          "error" in res && typeof res.error === "string" && res.error ? res.error : t("error.actionFailed");
        showToast(t("sf.tree.deleteFailed", { message: msg }));
      }
    } catch (err) {
      showToast(t("sf.tree.deleteFailed", { message: err instanceof Error ? err.message : String(err) }));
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
        showToast(t("sf.tree.importedCount", { count: res.imported.length }));
      }
    } catch (err) {
      showToast(t("sf.tree.importFailed", { message: err instanceof Error ? err.message : String(err) }));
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
        <div>{t("sf.tree.noProjectHint")}</div>
      </div>
    );
  }

  const rootEntries = childrenByDir[projectRoot] ?? [];

  function renameInput(entry: FileEntry) {
    return (
      <input
        ref={renameInputRef}
        className="rft-rename-input"
        aria-label={t("sf.tree.renameAria", { name: entry.name })}
        value={renameDraft}
        onChange={(event) => setRenameDraft(event.target.value)}
        onBlur={() => void handleCommitRename()}
        onKeyDown={(event) => {
          if (isImeComposing(event)) return;
          if (event.key === "Enter") {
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
        aria-label={t("sf.common.itemMoreActions", { name: entry.name })}
        title={t("sf.common.moreActions")}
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
                <FileTreeIcon entry={entry} expanded={isExpanded} />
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
                  <FileTreeIcon entry={entry} expanded={isExpanded} />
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
                {t("sf.tree.loading")}
              </div>
            ) : dirErrors[entry.path] && children.length === 0 ? (
              <div className="rft-sub-note" role="alert" style={{ paddingLeft: 32 + depth * 14 }}>
                {dirErrors[entry.path]}
              </div>
            ) : children.length === 0 ? (
              <div className="rft-sub-note" style={{ paddingLeft: 32 + depth * 14 }}>
                {t("sf.tree.emptyFolder")}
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
        label: t("sf.common.newMarkdown"),
        icon: <FilePlus2 size={14} />,
        run: () => startCreate("markdown", directory),
      },
      {
        label: t("sf.common.newMindmap"),
        icon: <GitBranch size={14} />,
        run: () => startCreate("mindmap", directory),
      },
      {
        label: t("sf.common.newFolder"),
        icon: <FolderPlus size={14} />,
        run: () => startCreate("folder", directory),
      },
      {
        label: t("sf.common.importLocalFiles"),
        icon: <Upload size={14} />,
        run: () => void handleImportFiles(directory?.path ?? rootPath),
      },
    ];
  }

  const directoryActions: FileMenuItem[] = [
    ...creationActions(null),
    null,
    {
      label: t("sf.common.showHiddenFiles"),
      icon: showHidden ? <Eye size={14} /> : <EyeOff size={14} />,
      checked: showHidden,
      run: () => setShowHidden((value) => !value),
    },
    {
      label: t("sf.tree.collapseAll"),
      icon: <ChevronsDownUp size={14} />,
      disabled: !hasExpandedDirs,
      run: () => setExpandedDirs({}),
    },
    {
      label: t("sf.tree.revealRoot"),
      icon: <FolderOpen size={14} />,
      run: () => void window.veloom.files.revealInFinder(rootPath, rootPath),
    },
  ];

  function entryActions(entry: FileEntry): FileMenuItem[] {
    const actions: FileMenuItem[] = entry.isDirectory
      ? creationActions(entry)
      : [
          { label: t("sf.tree.openInTab"), icon: <FileText size={14} />, run: () => onOpenFile(entry) },
          ...(onOpenInSpace
            ? [
                {
                  label: t("sf.tree.openInSpace"),
                  icon: <Maximize2 size={14} />,
                  run: () => onOpenInSpace(entry.path),
                },
              ]
            : []),
          ...(onAttachFileToChat
            ? [
                {
                  label: t("sf.tree.attachToCurrentChat"),
                  icon: <AtSign size={14} />,
                  run: () => {
                    onAttachFileToChat({
                      id: crypto.randomUUID(),
                      kind: "file",
                      name: entry.name,
                      path: entry.path,
                      relativePath: entry.relativePath,
                    });
                    showToast(t("sf.tree.attachedToChat", { name: entry.name }));
                  },
                },
              ]
            : []),
        ];
    return [
      ...actions,
      null,
      {
        label: t("sf.common.rename"),
        icon: <Pencil size={14} />,
        run: () => {
          setRenamingEntry(entry);
          setRenameDraft(entry.name);
        },
      },
      {
        label: t("sf.tree.copyRelativePath"),
        icon: <Copy size={14} />,
        run: () =>
          void navigator.clipboard
            ?.writeText(entry.relativePath)
            .then(() => showToast(t("sf.tree.copiedRelativePath"))),
      },
      {
        label: t("sf.common.showInFinder"),
        icon: <FolderOpen size={14} />,
        run: () => void window.veloom.files.revealInFinder(entry.path, rootPath),
      },
      null,
      {
        label: t("sf.common.moveToTrash"),
        icon: <Trash2 size={14} />,
        danger: true,
        run: () => void handleDeleteEntry(entry),
      },
    ];
  }

  return (
    <div className="rft-root">
      <div className="rp-subtoolbar rft-toolbar" role="toolbar" aria-label={t("sf.tree.toolbarAria")}>
        <span className="vl-capsule-pill vl-capsule-identity rft-identity" title={projectRoot}>
          <FolderOpen size={13} />
          <span className="vl-capsule-title">
            {projectName || basenameWorkspacePath(projectRoot) || t("sf.tree.projectDirFallback")}
          </span>
        </span>
        <div className="vl-capsule-search rft-search-capsule">
          <Search size={13} className="vl-capsule-search-icon" />
          <input
            className="rft-search-input"
            placeholder={t("sf.tree.searchPlaceholder")}
            aria-label={t("sf.tree.searchAria")}
            value={searchQuery}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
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
              title={t("sf.common.clearSearch")}
              aria-label={t("sf.common.clearSearch")}
            >
              <X size={12} />
            </button>
          )}
        </div>
        <div className="rp-subtoolbar-actions">
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title={t("sf.tree.refreshTree")}
            aria-label={t("sf.tree.refreshTree")}
            onClick={() => void refreshTree()}
          >
            <RefreshCw size={13} />
          </button>
          <FileMenuButton
            label={t("sf.tree.moreDirActions")}
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            items={directoryActions}
          />
        </div>
      </div>

      {creatingState && (
        <FileTreeCreateBox
          creatingState={creatingState}
          newItemName={newItemName}
          onNameChange={setNewItemName}
          onSubmit={() => void handleCreateItem()}
          onCancel={() => setCreatingState(null)}
        />
      )}

      <div className="rft-scroll" onScroll={() => contextMenu && setContextMenu(null)}>
        {searchQuery.trim() ? (
          <FileTreeSearchResults
            loadingSearch={loadingSearch}
            searchQuery={searchQuery}
            searchHits={searchHits}
            searchFocusIdx={searchFocusIdx}
            activeFilePath={activeFilePath}
            renamingEntry={renamingEntry}
            onHoverIdx={setSearchFocusIdx}
            onOpenFile={onOpenFile}
            onContextMenu={openMenuAt}
            renderRenameInput={renameInput}
            renderMoreButton={moreButton}
          />
        ) : loadingDirs[projectRoot] && rootEntries.length === 0 ? (
          <div className="rft-sub-note">{t("sf.tree.loadingDir")}</div>
        ) : dirErrors[projectRoot] && rootEntries.length === 0 ? (
          <div className="rft-sub-note" role="alert">
            {dirErrors[projectRoot]}
          </div>
        ) : rootEntries.length === 0 ? (
          <div className="rft-sub-note">{t("sf.tree.emptyDir")}</div>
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
