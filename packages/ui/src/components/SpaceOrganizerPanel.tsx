import type { FileEntry, ProjectRecord } from "@veloom/shared";
import { isPathInsideDir, isSpaceInboxRootDir } from "@veloom/shared/SpaceInbox.js";
import { ChevronRight, Folder, FolderOpen, FolderPlus, Plus, X } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import styles from "./SpaceOrganizerPanel.module.css";
import { naturalCollator } from "./SpaceViewHelpers.js";

export const SPACE_DRAG_MIME = "application/x-veloom-space-paths";
const SPRING_EXPAND_DELAY_MS = 600;
const MAX_PREFETCH_DIRS = 32;

export function parentDirOfPath(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, "");
  const slash = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  return slash > 0 ? normalized.slice(0, slash) : normalized;
}

export function canDropPathsIntoDir(sourcePaths: readonly string[], targetDir: string): boolean {
  if (sourcePaths.length === 0) return false;
  let hasEffectiveMove = false;
  for (const source of sourcePaths) {
    if (isPathInsideDir(targetDir, source)) return false;
    if (parentDirOfPath(source) !== targetDir.replace(/[\\/]+$/, "")) {
      hasEffectiveMove = true;
    }
  }
  return hasEffectiveMove;
}

export function parseDraggedSpacePaths(
  dataTransfer: DataTransfer | null,
  fallbackPaths: readonly string[]
): string[] {
  if (fallbackPaths.length > 0) return [...fallbackPaths];
  if (!dataTransfer) return [];
  const raw = dataTransfer.getData(SPACE_DRAG_MIME) || dataTransfer.getData("text/plain");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string" && item.length > 0)) {
      return parsed;
    }
  } catch {
    return [];
  }
  return [];
}

interface SpaceOrganizerPanelProps {
  project: ProjectRecord;
  showHidden: boolean;
  refreshVersion: number;
  selectedCount: number;
  draggingPaths: readonly string[];
  onMovePaths: (sourcePaths: string[], targetDir: string) => Promise<boolean>;
  onFolderCreated: (createdDirPath: string) => Promise<void> | void;
  onEndDrag: () => void;
  onClose: () => void;
}

export function SpaceOrganizerPanel({
  project,
  showHidden,
  refreshVersion,
  selectedCount,
  draggingPaths,
  onMovePaths,
  onFolderCreated,
  onEndDrag,
  onClose,
}: SpaceOrganizerPanelProps) {
  const { t } = useT();
  const [childrenByDir, setChildrenByDir] = useState<Record<string, FileEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [loadingRoot, setLoadingRoot] = useState(false);
  const [dropTargetDir, setDropTargetDir] = useState<string | null>(null);
  const [springDir, setSpringDir] = useState<string | null>(null);
  const [flashedDir, setFlashedDir] = useState<string | null>(null);
  const [creatingParent, setCreatingParent] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [submittingFolder, setSubmittingFolder] = useState(false);

  const springDirRef = useRef<string | null>(null);
  const springTimerRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const focusTimerRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const expandedRef = useRef(expandedDirs);
  expandedRef.current = expandedDirs;

  const clearSpringState = useCallback(() => {
    if (springTimerRef.current !== null) {
      window.clearTimeout(springTimerRef.current);
      springTimerRef.current = null;
    }
    springDirRef.current = null;
    setSpringDir(null);
  }, []);

  const flashDirectory = useCallback((dirPath: string) => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    setFlashedDir(dirPath);
    flashTimerRef.current = window.setTimeout(() => {
      setFlashedDir(null);
      flashTimerRef.current = null;
    }, 580);
  }, []);

  useEffect(() => {
    return () => {
      clearSpringState();
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
    };
  }, [clearSpringState]);

  useEffect(() => {
    if (draggingPaths.length === 0) {
      clearSpringState();
      setDropTargetDir(null);
    }
  }, [draggingPaths, clearSpringState]);

  const listSubfolders = useCallback(
    async (dirPath: string): Promise<FileEntry[]> => {
      const raw = await getVeloomClient()
        .files.list(dirPath, project.path, showHidden)
        .catch(() => []);
      const isRoot = dirPath === project.path;
      return raw
        .filter((entry) => entry.isDirectory && !(isRoot && isSpaceInboxRootDir(entry)))
        .sort((a, b) => naturalCollator.compare(a.name, b.name));
    },
    [project.path, showHidden]
  );

  const loadDirectoryBranch = useCallback(
    async (dirPath: string, seq: number, prefetchChildren = true) => {
      const dirs = await listSubfolders(dirPath);
      if (seq !== loadSeqRef.current) return;
      setChildrenByDir((prev) => ({ ...prev, [dirPath]: dirs }));
      if (!prefetchChildren || dirs.length === 0) return;
      const batch = dirs.slice(0, MAX_PREFETCH_DIRS);
      const subResults = await Promise.all(
        batch.map(async (dir) => [dir.path, await listSubfolders(dir.path)] as const)
      );
      if (seq !== loadSeqRef.current) return;
      setChildrenByDir((prev) => {
        const next = { ...prev };
        for (const [path, subDirs] of subResults) {
          next[path] = subDirs;
        }
        return next;
      });
    },
    [listSubfolders]
  );

  useEffect(() => {
    void refreshVersion;
    const seq = ++loadSeqRef.current;
    setLoadingRoot(true);
    const dirsToRefresh = [project.path, ...Array.from(expandedRef.current)];
    void Promise.all(dirsToRefresh.map((dir) => loadDirectoryBranch(dir, seq, true))).finally(() => {
      if (seq === loadSeqRef.current) setLoadingRoot(false);
    });
  }, [project.path, refreshVersion, loadDirectoryBranch]);

  const expandFolder = useCallback(
    (dirPath: string) => {
      setExpandedDirs((prev) => {
        if (prev.has(dirPath)) return prev;
        const next = new Set(prev);
        next.add(dirPath);
        return next;
      });
      void loadDirectoryBranch(dirPath, loadSeqRef.current, true);
    },
    [loadDirectoryBranch]
  );

  const toggleFolder = useCallback(
    (dirPath: string) => {
      if (expandedRef.current.has(dirPath)) {
        setExpandedDirs((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      } else {
        expandFolder(dirPath);
      }
    },
    [expandFolder]
  );

  const openCreator = useCallback(
    (parentDir: string) => {
      setCreatingParent(parentDir);
      setNewFolderName("");
      setCreateError(null);
      if (parentDir !== project.path) {
        expandFolder(parentDir);
      }
      if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = window.setTimeout(() => {
        focusTimerRef.current = null;
        inputRef.current?.focus();
      }, 0);
    },
    [project.path, expandFolder]
  );

  const handleCreateSubmit = useCallback(async () => {
    if (!creatingParent || submittingFolder) return;
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    const safe = trimmed.replace(/[\\/:*?"<>|]/g, "-");
    const targetPath = `${creatingParent.replace(/[\\/]+$/, "")}/${safe}`;
    setSubmittingFolder(true);
    setCreateError(null);
    try {
      await getVeloomClient().files.createDir(targetPath, project.path);
      const parent = creatingParent;
      setCreatingParent(null);
      setNewFolderName("");
      if (parent !== project.path) expandFolder(parent);
      await loadDirectoryBranch(parent, loadSeqRef.current, true);
      flashDirectory(targetPath);
      await onFolderCreated(targetPath);
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmittingFolder(false);
    }
  }, [
    creatingParent,
    submittingFolder,
    newFolderName,
    project.path,
    expandFolder,
    loadDirectoryBranch,
    flashDirectory,
    onFolderCreated,
  ]);

  const handleRowDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>, targetDir: string, allowSpringExpand: boolean) => {
      const hasSpaceDrag =
        draggingPaths.length > 0 ||
        Array.from(event.dataTransfer.types).includes(SPACE_DRAG_MIME) ||
        Array.from(event.dataTransfer.types).includes("text/plain");
      if (!hasSpaceDrag) return;
      if (draggingPaths.length > 0 && !canDropPathsIntoDir(draggingPaths, targetDir)) return;

      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setDropTargetDir((cur) => (cur === targetDir ? cur : targetDir));

      const subDirs = childrenByDir[targetDir] ?? [];
      const shouldSpring = allowSpringExpand && subDirs.length > 0 && !expandedRef.current.has(targetDir);

      if (shouldSpring) {
        if (springDirRef.current !== targetDir) {
          clearSpringState();
          springDirRef.current = targetDir;
          setSpringDir(targetDir);
          springTimerRef.current = window.setTimeout(() => {
            expandFolder(targetDir);
            clearSpringState();
          }, SPRING_EXPAND_DELAY_MS);
        }
      } else if (springDirRef.current !== null && springDirRef.current !== targetDir) {
        clearSpringState();
      }
    },
    [draggingPaths, childrenByDir, clearSpringState, expandFolder]
  );

  const handleRowDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>, targetDir: string) => {
      event.preventDefault();
      const paths = parseDraggedSpacePaths(event.dataTransfer, draggingPaths);
      clearSpringState();
      setDropTargetDir(null);
      onEndDrag();
      if (!canDropPathsIntoDir(paths, targetDir)) return;
      void onMovePaths(paths, targetDir).then((moved) => {
        if (moved) flashDirectory(targetDir);
      });
    },
    [draggingPaths, clearSpringState, onEndDrag, onMovePaths, flashDirectory]
  );

  const handleTreeDragLeave = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      const nextTarget = event.relatedTarget as Node | null;
      if (nextTarget && treeRef.current?.contains(nextTarget)) return;
      clearSpringState();
      setDropTargetDir(null);
    },
    [clearSpringState]
  );

  const rootDirs = childrenByDir[project.path] ?? [];

  const createLocationLabel =
    !creatingParent || creatingParent === project.path
      ? project.name
      : `${project.name} / ${creatingParent.slice(project.path.length).replace(/^[\\/]+/, "")}`;

  function renderBranch(dirs: FileEntry[], depth: number): React.ReactNode {
    return dirs.map((dir) => {
      const children = childrenByDir[dir.path] ?? [];
      const hasSub = children.length > 0;
      const expanded = expandedDirs.has(dir.path);
      const isDropActive = dropTargetDir === dir.path;
      const isSpringing = springDir === dir.path;
      const isFlashed = flashedDir === dir.path;
      const indentPx = Math.min(depth * 16, 80);

      return (
        <div key={dir.path}>
          <div
            role="treeitem"
            tabIndex={0}
            aria-expanded={hasSub ? expanded : undefined}
            aria-label={dir.name}
            data-organizer-dir={dir.path}
            className={`${styles.treeRow}${isDropActive ? ` ${styles.treeRowDropActive}` : ""}${
              isFlashed ? ` ${styles.treeRowFlashed}` : ""
            }`}
            style={{ paddingInlineStart: 8 + indentPx }}
            onClick={() => {
              if (hasSub) toggleFolder(dir.path);
            }}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if ((event.key === "Enter" || event.key === " ") && hasSub) {
                event.preventDefault();
                toggleFolder(dir.path);
              }
            }}
            onDragOver={(event) => handleRowDragOver(event, dir.path, true)}
            onDrop={(event) => handleRowDrop(event, dir.path)}
          >
            <div className={styles.treeRowMain}>
              {hasSub ? (
                <button
                  type="button"
                  className={styles.chevronBtn}
                  aria-label={
                    expanded
                      ? t("sf.organizer.collapseFolder", { name: dir.name })
                      : t("sf.organizer.expandFolder", { name: dir.name })
                  }
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleFolder(dir.path);
                  }}
                >
                  <ChevronRight
                    size={13}
                    className={`${styles.chevronIcon}${expanded ? ` ${styles.chevronExpanded}` : ""}`}
                  />
                </button>
              ) : (
                <span className={styles.chevronPlaceholder} aria-hidden="true" />
              )}
              <div className={styles.treeDropContent}>
                {expanded ? (
                  <FolderOpen size={15} className={styles.folderIcon} />
                ) : (
                  <Folder size={15} className={styles.folderIcon} />
                )}
                <span className={styles.folderLabel} title={dir.relativePath}>
                  {dir.name}
                </span>
              </div>
            </div>
            <div className={styles.rowActions}>
              <button
                type="button"
                className={styles.rowAddBtn}
                title={t("sf.organizer.newSubfolderTitle", { name: dir.name })}
                aria-label={t("sf.organizer.newSubfolderTitle", { name: dir.name })}
                onClick={(event) => {
                  event.stopPropagation();
                  openCreator(dir.path);
                }}
              >
                <Plus size={13} />
              </button>
            </div>
            {isSpringing && (
              <span className={styles.springTrack} aria-hidden="true">
                <span className={styles.springFill} />
              </span>
            )}
          </div>
          {hasSub && expanded && <div role="group">{renderBranch(children, depth + 1)}</div>}
        </div>
      );
    });
  }

  return (
    <aside className={styles.organizerDock} aria-label={t("sf.organizer.panelAria")}>
      <div className={styles.panel}>
        <div className={styles.header}>
          <h3 className={styles.title}>{t("sf.organizer.title")}</h3>
          <div className={styles.headerActions}>
            <button
              type="button"
              className="vl-modal-pill-btn"
              title={t("sf.organizer.newRootFolderTitle")}
              onClick={() => openCreator(project.path)}
            >
              <FolderPlus size={13} />
              <span>{t("sf.organizer.newRootFolder")}</span>
            </button>
            <button
              type="button"
              className={styles.circleIconBtn}
              title={t("sf.organizer.closePanel")}
              aria-label={t("sf.organizer.closePanel")}
              onClick={onClose}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {creatingParent !== null && (
          <div className={styles.creatorBox}>
            <div className={styles.creatorHint} title={creatingParent}>
              {t("sf.organizer.createInPath", { path: createLocationLabel })}
            </div>
            <div className={styles.creatorControls}>
              <input
                ref={inputRef}
                type="text"
                className={styles.creatorInput}
                placeholder={t("sf.organizer.folderPlaceholder")}
                aria-label={t("sf.organizer.folderPlaceholder")}
                value={newFolderName}
                onChange={(event) => setNewFolderName(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === "Enter" && newFolderName.trim()) {
                    void handleCreateSubmit();
                  } else if (event.key === "Escape") {
                    setCreatingParent(null);
                    setCreateError(null);
                  }
                }}
              />
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={submittingFolder || !newFolderName.trim()}
                onClick={() => void handleCreateSubmit()}
              >
                {t("sf.common.create")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={submittingFolder}
                onClick={() => {
                  setCreatingParent(null);
                  setCreateError(null);
                }}
              >
                {t("sf.common.cancel")}
              </button>
            </div>
            {createError && (
              <div className={styles.creatorError} role="alert">
                {createError}
              </div>
            )}
          </div>
        )}

        <div
          ref={treeRef}
          role="tree"
          aria-label={t("sf.organizer.title")}
          className={styles.treeScroll}
          onDragLeave={handleTreeDragLeave}
        >
          <div
            role="treeitem"
            tabIndex={0}
            aria-label={project.name}
            data-organizer-dir={project.path}
            className={`${styles.treeRow}${
              dropTargetDir === project.path ? ` ${styles.treeRowDropActive}` : ""
            }${flashedDir === project.path ? ` ${styles.treeRowFlashed}` : ""}`}
            onDragOver={(event) => handleRowDragOver(event, project.path, false)}
            onDrop={(event) => handleRowDrop(event, project.path)}
          >
            <div className={styles.treeRowMain}>
              <div className={styles.treeDropContent}>
                <FolderOpen size={15} className={styles.folderIcon} />
                <span className={`${styles.folderLabel} ${styles.rootLabel}`} title={project.path}>
                  {project.name}
                </span>
              </div>
            </div>
            <div className={styles.rowActions}>
              <button
                type="button"
                className={styles.rowAddBtn}
                title={t("sf.organizer.newRootFolderTitle")}
                aria-label={t("sf.organizer.newRootFolderTitle")}
                onClick={(event) => {
                  event.stopPropagation();
                  openCreator(project.path);
                }}
              >
                <Plus size={13} />
              </button>
            </div>
          </div>

          {loadingRoot && rootDirs.length === 0 ? (
            <div className={styles.emptyHint}>{t("sf.organizer.loadingTree")}</div>
          ) : rootDirs.length === 0 ? (
            <div className={styles.emptyHint}>{t("sf.organizer.noSubfolders")}</div>
          ) : (
            renderBranch(rootDirs, 1)
          )}
        </div>

        <div className={styles.footer}>
          {selectedCount > 0 && (
            <span className={styles.footerCount}>
              {t("sf.organizer.selectedCount", { count: selectedCount })}
            </span>
          )}
          <button type="button" className="vl-modal-pill-btn" onClick={onClose}>
            {t("sf.organizer.finish")}
          </button>
        </div>
      </div>
    </aside>
  );
}
