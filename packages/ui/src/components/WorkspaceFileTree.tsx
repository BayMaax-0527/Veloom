import type { FileEntry, PromptAttachment } from "@veloom/shared";
import { isSpaceInboxRootDir } from "@veloom/shared/SpaceInbox.js";
import {
  ancestorDirsWithinRoot,
  basenameWorkspacePath,
  dirnameWorkspacePath,
  isPathEqualOrWithinRoot,
  rebaseWorkspacePath,
  sameWorkspacePath,
} from "@veloom/shared/WorkspacePath.js";
import {
  AppWindow,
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
import { isImeComposing } from "../app/ImeGuard.js";
import { movedEntry, useProjectPathChange } from "../app/ProjectPathChanges.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { FileActionMenu, type FileMenuAnchor, FileMenuButton, type FileMenuItem } from "./FileActionMenu.js";
import { subscribeFileChanged } from "./FileChangeBus.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  isTranscribableMediaExt,
  mediaTranscribeActions,
  useMediaTranscribeRunner,
} from "./MediaTranscribeActions.js";
import { buildFileEntryFromPath } from "./RightWorkbenchTypes.js";
import { useWorkspaceTreeDetachedActions } from "./SpaceDetachedBridge.js";
import { matchesDeletedPath, subscribeProjectFileDeleted } from "./SpaceViewHelpers.js";
import { useWorkspaceBatchPack } from "./WorkspaceBatchPackMenu.js";
import {
  commitWorkspaceTreeRename,
  createWorkspaceTreeItem,
  deleteWorkspaceTreeEntry,
  importWorkspaceTreeFiles,
} from "./WorkspaceFileTreeMutations.js";
import {
  FileTreeCreateBox,
  type FileTreeCreatingState,
  FileTreeIcon,
  FileTreeSearchResults,
  sortEntries,
} from "./WorkspaceFileTreeParts.js";

interface WorkspaceFileTreeProps {
  projectId?: string | null;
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
  projectId = null,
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
  const [searchFocusState, setSearchFocusState] = useState<{ query: string; index: number }>({
    query: "",
    index: 0,
  });
  const searchFocusIdx = searchFocusState.query === searchQuery ? searchFocusState.index : 0;
  const setSearchFocusIdx = useCallback(
    (next: number | ((prev: number) => number)) => {
      setSearchFocusState((prev) => {
        const base = prev.query === searchQuery ? prev.index : 0;
        const index = typeof next === "function" ? next(base) : next;
        return { query: searchQuery, index };
      });
    },
    [searchQuery]
  );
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
  const rootRef = useRef<HTMLDivElement | null>(null);
  const toast = useFloatingToast();

  const showToast = useCallback(
    (msg: string) => {
      toast.show(msg);
    },
    [toast]
  );

  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  const showHiddenRef = useRef(showHidden);
  showHiddenRef.current = showHidden;
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const childrenByDirRef = useRef(childrenByDir);
  childrenByDirRef.current = childrenByDir;
  const loadSeqByDirRef = useRef<Map<string, number>>(new Map());
  const searchListSeqRef = useRef(0);
  const lastSearchRevisionRef = useRef(searchRevision);

  const { handleSelectFileEntry, handleOpenEntryInDetachedWindow, handleOpenEntryInSpace } =
    useWorkspaceTreeDetachedActions({
      rootRef,
      projectRoot,
      projectName,
      onOpenFile,
      onOpenInSpace,
    });
  const transcribeRunner = useMediaTranscribeRunner({
    projectId,
    projectRoot,
    onCreatedMarkdown: (mdPath) => {
      if (projectRoot) handleSelectFileEntry(buildFileEntryFromPath(mdPath, projectRoot));
    },
    onRefreshedFiles: () => {
      setSearchRevision((value) => value + 1);
      const root = projectRootRef.current;
      if (root) void loadDirRef.current(root, showHiddenRef.current);
    },
  });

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
        const list = await getVeloomClient().files.list(dirPath, targetRoot, hiddenFlag);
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
  const loadDirRef = useRef(loadDir);
  loadDirRef.current = loadDir;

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
      void loadDirRef.current(projectRoot, showHiddenRef.current);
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
        const list = await getVeloomClient().files.listProjectFiles(targetRoot, showHidden);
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
  const refreshTreeRef = useRef(refreshTree);
  refreshTreeRef.current = refreshTree;
  const prevShowHiddenRef = useRef(showHidden);
  useEffect(() => {
    if (prevShowHiddenRef.current === showHidden) return;
    prevShowHiddenRef.current = showHidden;
    if (!projectRootRef.current) return;
    void refreshTreeRef.current();
  }, [showHidden]);

  // Refresh affected directory when external disk changes happen (multi-file safe)
  useEffect(() => {
    return subscribeFileChanged((changedPath) => {
      const root = projectRootRef.current;
      if (!changedPath || !root || !isPathEqualOrWithinRoot(changedPath, root)) return;
      const parent = dirnameWorkspacePath(changedPath);
      if (parent && (sameWorkspacePath(parent, root) || expandedDirsRef.current[parent])) {
        void loadDirRef.current(parent, showHiddenRef.current);
      }
    });
  }, []);

  const fileChangedSeq = fileChangedSignal?.seq;
  const fileChangedPathRef = useRef(fileChangedSignal?.filePath ?? null);
  fileChangedPathRef.current = fileChangedSignal?.filePath ?? null;
  useEffect(() => {
    const root = projectRootRef.current;
    const changedPath = fileChangedPathRef.current;
    if (fileChangedSeq === undefined || !changedPath || !root) return;
    if (!isPathEqualOrWithinRoot(changedPath, root)) return;
    const parent = dirnameWorkspacePath(changedPath);
    if (parent && (sameWorkspacePath(parent, root) || expandedDirsRef.current[parent])) {
      void loadDirRef.current(parent, showHiddenRef.current);
    }
  }, [fileChangedSeq]);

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
      if (!childrenByDirRef.current[dir]) {
        void loadDirRef.current(dir, showHiddenRef.current);
      }
    }
  }, [activeFilePath, projectRoot]);

  // Fetch flat file index lazily when search is focused or active
  const searchActive = searchFocused || Boolean(searchQuery.trim());
  useEffect(() => {
    lastSearchRevisionRef.current = searchRevision;
    if (!searchActive || !projectRoot) return;
    let cancelled = false;
    const targetRoot = projectRoot;
    const seq = ++searchListSeqRef.current;
    setLoadingSearch(true);
    void getVeloomClient()
      .files.listProjectFiles(targetRoot, showHidden)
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
    if (!projectRoot || !creatingState) return;
    await createWorkspaceTreeItem({
      projectRoot,
      creatingState,
      newItemName,
      showHidden,
      setSearchRevision,
      setCreatingState,
      setNewItemName,
      setExpandedDirs,
      loadDir,
      onOpenFile,
      showToast,
    });
  }

  async function handleCommitRename() {
    if (!projectRoot || !renamingEntry || renameFinished.current) return;
    renameFinished.current = true;
    const trimmedName = renameDraft.trim();
    const target = renamingEntry;
    setRenamingEntry(null);
    if (isSpaceInboxRootDir(target)) return;
    if (!trimmedName || trimmedName === target.name) return;
    const flushed = (await flushAllAutoSaves("workbench")) && (await flushAllAutoSaves("space"));
    if (!flushed) {
      showToast(t("sf.tree.unsavedBeforeRename"));
      return;
    }
    await commitWorkspaceTreeRename({
      projectRoot,
      target,
      trimmedName,
      expandedDirs,
      showHidden,
      onFileRenamed,
      setSearchRevision,
      setExpandedDirs,
      setChildrenByDir,
      loadDir,
      showToast,
    });
  }

  async function handleDeleteEntry(entry: FileEntry) {
    if (!projectRoot || isSpaceInboxRootDir(entry)) return;
    await deleteWorkspaceTreeEntry({
      projectRoot,
      entry,
      showHidden,
      setSearchRevision,
      loadDir,
      onFileDeleted,
      showToast,
    });
  }

  async function handleImportFiles(targetDir: string) {
    if (!projectRoot) return;
    await importWorkspaceTreeFiles({
      projectRoot,
      targetDir,
      showHidden,
      setSearchRevision,
      setExpandedDirs,
      loadDir,
      showToast,
    });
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

  const hasExpandedDirs = useMemo(() => Object.values(expandedDirs).some(Boolean), [expandedDirs]);
  const rootEntries = projectRoot ? (childrenByDir[projectRoot] ?? []) : [];
  const batchPack = useWorkspaceBatchPack({
    projectRoot,
    onRefresh: refreshTree,
    onNotify: showToast,
  });

  if (!projectRoot) {
    return (
      <div className="rft-empty">
        <Folder size={22} />
        <div>{t("sf.tree.noProjectHint")}</div>
      </div>
    );
  }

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
                    handleSelectFileEntry(entry);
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
      run: () => void getVeloomClient().files.revealInFinder(rootPath, rootPath),
    },
  ];

  function entryActions(entry: FileEntry): FileMenuItem[] {
    const actions: FileMenuItem[] = entry.isDirectory
      ? creationActions(entry)
      : [
          {
            label: t("sf.tree.openInTab"),
            icon: <FileText size={14} />,
            run: () => handleSelectFileEntry(entry),
          },
          {
            label: t("sf.tree.openInDetachedWindow"),
            icon: <AppWindow size={14} />,
            run: () => handleOpenEntryInDetachedWindow(entry),
          },
          ...(onOpenInSpace
            ? [
                {
                  label: t("sf.tree.openInSpace"),
                  icon: <Maximize2 size={14} />,
                  run: () => handleOpenEntryInSpace(entry),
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
          ...(transcribeRunner.available && isTranscribableMediaExt(entry.ext)
            ? [null, ...mediaTranscribeActions({ runner: transcribeRunner, filePath: entry.path, t })]
            : []),
        ];
    const isProtectedInboxRoot = isSpaceInboxRootDir(entry);
    return [
      ...actions,
      ...batchPack.buildContextMenuItems(entry, []),
      null,
      ...(!isProtectedInboxRoot
        ? [
            {
              label: t("sf.common.rename"),
              icon: <Pencil size={14} />,
              run: () => {
                setRenamingEntry(entry);
                setRenameDraft(entry.name);
              },
            },
          ]
        : []),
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
        run: () => void getVeloomClient().files.revealInFinder(entry.path, rootPath),
      },
      ...(!isProtectedInboxRoot
        ? [
            null,
            {
              label: t("sf.common.moveToTrash"),
              icon: <Trash2 size={14} />,
              danger: true,
              run: () => void handleDeleteEntry(entry),
            },
          ]
        : []),
    ];
  }

  return (
    <div ref={rootRef} className="rft-root">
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
                handleSelectFileEntry(searchHits[searchFocusIdx]);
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
            onOpenFile={handleSelectFileEntry}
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
