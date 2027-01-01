import { MINDMAP_DEFAULT_EXT, stripMindMapExt } from "@veloom/shared/AttachmentTypes.js";
import { t as translate } from "@veloom/shared/I18n.js";
import { createDefaultMindMap } from "@veloom/shared/Mindmap.js";
import { sanitizeWindowsSafeFilename } from "@veloom/shared/SafeFilename.js";
import type { FileEntry } from "@veloom/shared/Types.js";
import {
  dirnameWorkspacePath,
  isPathEqualOrWithinRoot,
  joinWorkspacePath,
  rebaseWorkspacePath,
  relativeWorkspacePath,
  sameWorkspacePath,
} from "@veloom/shared/WorkspacePath.js";
import type React from "react";
import { movedEntry } from "../app/ProjectPathChanges.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { publishProjectFileDeleted } from "./SpaceViewHelpers.js";
import type { FileTreeCreatingState } from "./WorkspaceFileTreeParts.js";

export interface WorkspaceTreeCreateParams {
  projectRoot: string;
  creatingState: FileTreeCreatingState;
  newItemName: string;
  showHidden: boolean;
  setSearchRevision: React.Dispatch<React.SetStateAction<number>>;
  setCreatingState: React.Dispatch<React.SetStateAction<FileTreeCreatingState | null>>;
  setNewItemName: React.Dispatch<React.SetStateAction<string>>;
  setExpandedDirs: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  loadDir: (dirPath: string, hiddenFlag: boolean) => Promise<void>;
  onOpenFile: (entry: FileEntry, mode?: "preview" | "edit" | "split") => void;
  showToast: (msg: string) => void;
}

export async function createWorkspaceTreeItem(params: WorkspaceTreeCreateParams): Promise<void> {
  const {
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
  } = params;
  const files = tryGetVeloomClient()?.files;
  if (!files) return;

  try {
    const { kind, parentDir } = creatingState;
    const fallbackName =
      kind === "markdown"
        ? translate("sf.tree.defaultDocName")
        : kind === "mindmap"
          ? translate("sf.tree.defaultMindmapName")
          : translate("sf.common.newFolder");
    const safe = sanitizeWindowsSafeFilename(newItemName.trim() || fallbackName, {
      fallback: fallbackName,
    });

    if (kind === "folder") {
      const targetDir = joinWorkspacePath(parentDir, safe);
      await files.createDir(targetDir, projectRoot);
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
    await files.createText(fullPath, projectRoot, content);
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
  } catch (error) {
    showToast(
      translate("sf.tree.createFailed", { message: error instanceof Error ? error.message : String(error) })
    );
  }
}

export interface WorkspaceTreeRenameParams {
  projectRoot: string;
  target: FileEntry;
  trimmedName: string;
  expandedDirs: Record<string, boolean>;
  showHidden: boolean;
  onFileRenamed?: (oldPath: string, newPath: string, isDirectory: boolean) => void;
  setSearchRevision: React.Dispatch<React.SetStateAction<number>>;
  setExpandedDirs: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setChildrenByDir: React.Dispatch<React.SetStateAction<Record<string, FileEntry[]>>>;
  loadDir: (dirPath: string, hiddenFlag: boolean) => Promise<void>;
  showToast: (msg: string) => void;
}

export async function commitWorkspaceTreeRename(params: WorkspaceTreeRenameParams): Promise<void> {
  const {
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
  } = params;
  const files = tryGetVeloomClient()?.files;
  if (!files) return;

  try {
    const res = await files.renameItem(target.path, trimmedName, projectRoot);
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
      showToast(translate("sf.tree.renamedTo", { name: trimmedName }));
    } else {
      const msg =
        "error" in res && typeof res.error === "string" && res.error
          ? res.error
          : translate("error.actionFailed");
      showToast(translate("sf.tree.renameFailed", { message: msg }));
    }
  } catch (err) {
    showToast(
      translate("sf.tree.renameFailed", { message: err instanceof Error ? err.message : String(err) })
    );
  }
}

export interface WorkspaceTreeDeleteParams {
  projectRoot: string;
  entry: FileEntry;
  showHidden: boolean;
  setSearchRevision: React.Dispatch<React.SetStateAction<number>>;
  loadDir: (dirPath: string, hiddenFlag: boolean) => Promise<void>;
  onFileDeleted?: (targetPath: string, isDirectory: boolean) => void;
  showToast: (msg: string) => void;
}

export async function deleteWorkspaceTreeEntry(params: WorkspaceTreeDeleteParams): Promise<void> {
  const { projectRoot, entry, showHidden, setSearchRevision, loadDir, onFileDeleted, showToast } = params;
  const files = tryGetVeloomClient()?.files;
  if (!files) return;

  const target = entry.isDirectory
    ? translate("sf.tree.trashFolderTarget", { name: entry.name })
    : translate("sf.tree.trashFileTarget", { name: entry.name });
  if (
    !(await confirmAction({
      title: translate("sf.tree.trashConfirmTitle"),
      description: translate("sf.tree.trashConfirmDesc", { target }),
      confirmLabel: translate("sf.common.moveToTrash"),
      tone: "danger",
    }))
  ) {
    return;
  }
  try {
    const res = await files.deleteItem(entry.path, projectRoot);
    if (res.ok) {
      publishProjectFileDeleted({ root: projectRoot, path: entry.path, directory: entry.isDirectory });
      setSearchRevision((value) => value + 1);
      const parent = dirnameWorkspacePath(entry.path);
      await loadDir(parent, showHidden);
      onFileDeleted?.(entry.path, entry.isDirectory);
      showToast(translate("sf.tree.movedToTrash", { name: entry.name }));
    } else {
      const msg =
        "error" in res && typeof res.error === "string" && res.error
          ? res.error
          : translate("error.actionFailed");
      showToast(translate("sf.tree.deleteFailed", { message: msg }));
    }
  } catch (err) {
    showToast(
      translate("sf.tree.deleteFailed", { message: err instanceof Error ? err.message : String(err) })
    );
  }
}

export interface WorkspaceTreeImportParams {
  projectRoot: string;
  targetDir: string;
  showHidden: boolean;
  setSearchRevision: React.Dispatch<React.SetStateAction<number>>;
  setExpandedDirs: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  loadDir: (dirPath: string, hiddenFlag: boolean) => Promise<void>;
  showToast: (msg: string) => void;
}

export async function importWorkspaceTreeFiles(params: WorkspaceTreeImportParams): Promise<void> {
  const { projectRoot, targetDir, showHidden, setSearchRevision, setExpandedDirs, loadDir, showToast } =
    params;
  const files = tryGetVeloomClient()?.files;
  if (!files) return;

  try {
    const res = await files.importFiles(targetDir, projectRoot);
    if (res.imported.length > 0) {
      setSearchRevision((value) => value + 1);
      if (targetDir !== projectRoot) {
        setExpandedDirs((prev) => ({ ...prev, [targetDir]: true }));
      }
      await loadDir(targetDir, showHidden);
      showToast(translate("sf.tree.importedCount", { count: res.imported.length }));
    }
  } catch (err) {
    showToast(
      translate("sf.tree.importFailed", { message: err instanceof Error ? err.message : String(err) })
    );
  }
}
