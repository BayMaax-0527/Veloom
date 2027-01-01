import type { FileEntry } from "@veloom/shared";
import { MINDMAP_DEFAULT_EXT, stripMindMapExt } from "@veloom/shared/AttachmentTypes.js";
import { t } from "@veloom/shared/I18n.js";
import { createDefaultMindMap } from "@veloom/shared/Mindmap.js";
import {
  basenameWorkspacePath,
  isPathEqualOrWithinRoot,
  joinWorkspacePath,
  relativeWorkspacePath,
  sameWorkspacePath,
} from "@veloom/shared/WorkspacePath.js";
import { publishProjectPathChange } from "../app/ProjectPathChanges.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import { clearEditorDraft } from "./EditorDrafts.js";
import type { FloatingToastOptions } from "./FloatingToast.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { parentDirOfPath } from "./SpaceOrganizerPanel.js";
import { matchesDeletedPath, publishProjectFileDeleted } from "./SpaceViewHelpers.js";

export interface SpaceFileMutationsInput {
  projectRoot: string | null;
  currentDir: string | null;
  isInboxTab?: boolean;
  inboxDirPath?: string | null;
  openFile: FileEntry | null;
  createModal: "folder" | "markdown" | "mindmap" | null;
  createName: string;
  renameTarget: FileEntry | null;
  renameValue: string;
  moveTargets: string[] | null;
  moveDestination: string;
  moving: boolean;
  selectedPaths: string[];
  hiddenPaths: Set<string>;
  knownEntries?: ReadonlyArray<FileEntry>;
  setCreateModal: (v: "folder" | "markdown" | "mindmap" | null) => void;
  setCreateName: (v: string) => void;
  setRenameTarget: (v: FileEntry | null) => void;
  setRenameValue: (v: string) => void;
  setMoveTargets: (v: string[] | null) => void;
  setMoveDestination: (v: string) => void;
  setMoving: (v: boolean) => void;
  setOpenFile: (v: FileEntry | null) => void;
  clearSelected: (removed?: Set<string>) => void;
  setSelectionMode: (v: boolean) => void;
  setStatusMessage: (v: string | null) => void;
  showToast?: (text: string, opts?: Omit<FloatingToastOptions, "scope">) => number;
  onTreeMutated?: () => void;
  refreshFiles: () => Promise<void>;
  openEntry: (entry: FileEntry, mode?: MarkdownEditorMode) => Promise<boolean | void>;
}

const inFlightCreateByProject = new Set<string>();
const inFlightRenameByProject = new Set<string>();

export function createSpaceFileMutations(ctx: SpaceFileMutationsInput) {
  const {
    projectRoot,
    currentDir,
    isInboxTab = false,
    inboxDirPath = null,
    openFile,
    createModal,
    createName,
    renameTarget,
    renameValue,
    moveTargets,
    moveDestination,
    moving,
    selectedPaths,
    hiddenPaths,
    knownEntries,
    setCreateModal,
    setCreateName,
    setRenameTarget,
    setRenameValue,
    setMoveTargets,
    setMoveDestination,
    setMoving,
    setOpenFile,
    clearSelected,
    setSelectionMode,
    setStatusMessage,
    showToast,
    onTreeMutated,
    refreshFiles,
    openEntry,
  } = ctx;

  async function ensureDirExists(dirPath: string) {
    if (!projectRoot) return;
    await getVeloomClient()
      .files.createDir(dirPath, projectRoot)
      .catch((error) => {
        const msg = error instanceof Error ? error.message : String(error);
        // i18n-allow-cjk: matches backend MainIpcWorkspace existing-target error message
        if (!msg.includes("目标名称已存在") && !msg.includes("EEXIST")) throw error;
      });
  }

  async function handleCreateSubmit() {
    if (!projectRoot || !createModal || inFlightCreateByProject.has(projectRoot)) return;
    const raw = createName.trim();
    if (!raw) return;
    inFlightCreateByProject.add(projectRoot);
    try {
      const safe = raw.replace(/[\\/:*?"<>|]/g, "-");

      if (createModal === "folder") {
        // Creating a folder from the Unsorted Files tab always targets the project root.
        const baseDir = isInboxTab
          ? projectRoot
          : currentDir && isPathEqualOrWithinRoot(currentDir, projectRoot)
            ? currentDir
            : projectRoot;
        const target = joinWorkspacePath(baseDir, safe);
        await getVeloomClient().files.createDir(target, projectRoot);
        setCreateModal(null);
        setCreateName("");
        onTreeMutated?.();
        await refreshFiles();
        return;
      }

      const baseDir =
        isInboxTab && inboxDirPath
          ? inboxDirPath
          : currentDir && isPathEqualOrWithinRoot(currentDir, projectRoot)
            ? currentDir
            : projectRoot;
      if (isInboxTab && inboxDirPath) {
        await ensureDirExists(inboxDirPath);
      }

      if (createModal === "markdown") {
        const fileName = safe.endsWith(".md") ? safe : `${safe}.md`;
        const fullPath = joinWorkspacePath(baseDir, fileName);
        const title = fileName.replace(/\.md$/i, "");
        const starter = `# ${title}\n\n`;
        await getVeloomClient().files.createText(fullPath, projectRoot, starter);
        setCreateModal(null);
        setCreateName("");
        onTreeMutated?.();
        await refreshFiles();
        const rel = relativeWorkspacePath(fullPath, projectRoot) ?? fileName;
        await openEntry(
          {
            name: fileName,
            path: fullPath,
            relativePath: rel,
            isDirectory: false,
            size: starter.length,
            ext: ".md",
          },
          "rich"
        );
        return;
      }

      if (createModal === "mindmap") {
        const fileName = safe.toLowerCase().endsWith(MINDMAP_DEFAULT_EXT)
          ? safe
          : `${safe}${MINDMAP_DEFAULT_EXT}`;
        const fullPath = joinWorkspacePath(baseDir, fileName);
        const title = stripMindMapExt(fileName);
        const doc = createDefaultMindMap(title);
        const rawJson = JSON.stringify(doc, null, 2);
        await getVeloomClient().files.createText(fullPath, projectRoot, rawJson);
        setCreateModal(null);
        setCreateName("");
        onTreeMutated?.();
        await refreshFiles();
        const rel = relativeWorkspacePath(fullPath, projectRoot) ?? fileName;
        await openEntry(
          {
            name: fileName,
            path: fullPath,
            relativePath: rel,
            isDirectory: false,
            size: rawJson.length,
            ext: MINDMAP_DEFAULT_EXT,
          },
          "edit"
        );
      }
    } catch (error) {
      setStatusMessage(
        t("cm.spaceMut.createFailed", { message: error instanceof Error ? error.message : String(error) })
      );
    } finally {
      inFlightCreateByProject.delete(projectRoot);
    }
  }

  async function flushWorkspaceAutoSaves() {
    const ok = (await flushAllAutoSaves("workbench")) && (await flushAllAutoSaves("space"));
    if (!ok) throw new Error(t("cm.spaceMut.saveRightPaneFirst"));
  }

  function notifyDeleted(targetPath: string, isDirectory: boolean) {
    if (!projectRoot) return;
    const detail = { root: projectRoot, path: targetPath, directory: isDirectory };
    clearEditorDraft(targetPath, "md");
    clearEditorDraft(targetPath, "map");
    if (openFile && matchesDeletedPath(openFile.path, detail)) {
      clearEditorDraft(openFile.path, "md");
      clearEditorDraft(openFile.path, "map");
    }
    publishProjectFileDeleted(detail);
    if (openFile && matchesDeletedPath(openFile.path, detail)) {
      setOpenFile(null);
    }
  }

  async function handleRenameSubmit() {
    if (!projectRoot || !renameTarget || !renameValue.trim() || inFlightRenameByProject.has(projectRoot))
      return;
    inFlightRenameByProject.add(projectRoot);
    try {
      await flushWorkspaceAutoSaves();
      const result = await getVeloomClient().files.renameItem(
        renameTarget.path,
        renameValue.trim(),
        projectRoot
      );
      if (!result.ok) throw new Error(t("cm.spaceMut.checkOriginalLocation"));
      publishProjectPathChange({
        root: projectRoot,
        from: renameTarget.path,
        to: result.newPath,
        directory: renameTarget.isDirectory,
      });
      setRenameTarget(null);
      setRenameValue("");
      onTreeMutated?.();
      await refreshFiles();
    } catch (error) {
      setStatusMessage(
        t("cm.spaceMut.renameFailed", { message: error instanceof Error ? error.message : String(error) })
      );
    } finally {
      inFlightRenameByProject.delete(projectRoot);
    }
  }

  async function handleDelete(entry: FileEntry) {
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
      if (entry.isDirectory) {
        await flushWorkspaceAutoSaves();
      } else {
        const ok =
          (await flushAllAutoSaves(`workbench:${entry.path}`)) &&
          (!openFile || !sameWorkspacePath(openFile.path, entry.path) || (await flushAllAutoSaves("space")));
        if (!ok) throw new Error(t("cm.spaceMut.saveRightPaneFirst"));
      }
      await getVeloomClient().files.deleteItem(entry.path, projectRoot);
      notifyDeleted(entry.path, entry.isDirectory);
      clearSelected(new Set([entry.path]));
      setStatusMessage(t("cm.spaceMut.trashedItem", { name: entry.name }));
      onTreeMutated?.();
      await refreshFiles();
    } catch (error) {
      setStatusMessage(
        t("cm.spaceMut.deleteFailed", { message: error instanceof Error ? error.message : String(error) })
      );
    }
  }

  async function handleDuplicate(entry: FileEntry) {
    if (!projectRoot) return;
    try {
      const res = await getVeloomClient().files.duplicateItem(entry.path, projectRoot);
      if (res.ok) {
        setStatusMessage(t("cm.spaceMut.duplicatedItem", { name: basenameWorkspacePath(res.newPath) }));
        onTreeMutated?.();
        await refreshFiles();
      }
    } catch (error) {
      setStatusMessage(
        t("cm.spaceMut.duplicateFailed", { message: error instanceof Error ? error.message : String(error) })
      );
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
      await flushWorkspaceAutoSaves();
      const res = await getVeloomClient().files.moveItems(moveTargets, moveDestination, projectRoot);
      // Remove completed sources before broadcasting the new paths to selection listeners.
      clearSelected(new Set(res.moved.map((item) => item.from)));
      const entryByPath = new Map((knownEntries ?? []).map((entry) => [entry.path, entry]));
      for (const { from, to } of res.moved) {
        const entry = entryByPath.get(from);
        publishProjectPathChange({
          root: projectRoot,
          from,
          to,
          directory: entry ? entry.isDirectory : true,
        });
      }
      if (res.error) {
        if (res.moved.length === 0) {
          setStatusMessage(t("cm.spaceMut.moveFailed", { message: res.error }));
        } else {
          const destinations = res.moved
            .map((item) => relativeWorkspacePath(item.to, projectRoot) ?? item.to)
            .join(t("cm.common.listSep"));
          setStatusMessage(
            t("cm.spaceMut.movedPartialError", {
              count: res.moved.length,
              destinations,
              error: res.error,
            })
          );
        }
      } else {
        clearSelected();
        setSelectionMode(false);
        setStatusMessage(t("cm.spaceMut.movedDone", { count: res.moved.length }));
      }
    } catch (error) {
      setStatusMessage(
        t("cm.spaceMut.moveFailed", { message: error instanceof Error ? error.message : String(error) })
      );
    } finally {
      setMoveTargets(null);
      setMoving(false);
      onTreeMutated?.();
      await refreshFiles();
    }
  }

  async function undoMovedItems(moved: Array<{ from: string; to: string; directory: boolean }>) {
    if (!projectRoot || moved.length === 0) return;
    try {
      await flushWorkspaceAutoSaves();
      const byOriginalParent = new Map<string, Array<{ from: string; to: string; directory: boolean }>>();
      for (const item of moved) {
        const origParent = parentDirOfPath(item.from);
        const list = byOriginalParent.get(origParent) ?? [];
        list.push(item);
        byOriginalParent.set(origParent, list);
      }
      for (const [origParent, items] of byOriginalParent) {
        const dirByCurrentPath = new Map(items.map((item) => [item.to, item.directory]));
        const res = await getVeloomClient().files.moveItems(
          items.map((item) => item.to),
          origParent,
          projectRoot
        );
        for (const { from, to } of res.moved) {
          publishProjectPathChange({
            root: projectRoot,
            from,
            to,
            directory: dirByCurrentPath.get(from) ?? false,
          });
        }
        if (res.error) throw new Error(res.error);
      }
      onTreeMutated?.();
      await refreshFiles();
      setStatusMessage(t("sf.catalog.undoMoveDone"));
    } catch (error) {
      setStatusMessage(
        t("sf.catalog.undoMoveFailed", { message: error instanceof Error ? error.message : String(error) })
      );
      onTreeMutated?.();
      await refreshFiles();
    }
  }

  async function handleDirectMove(sourcePaths: string[], targetDir: string): Promise<boolean> {
    if (moving || !projectRoot || sourcePaths.length === 0 || !targetDir) return false;
    setMoving(true);
    try {
      await flushWorkspaceAutoSaves();
      const res = await getVeloomClient().files.moveItems(sourcePaths, targetDir, projectRoot);
      const entryByPath = new Map((knownEntries ?? []).map((entry) => [entry.path, entry]));
      const movedMeta: Array<{ from: string; to: string; directory: boolean }> = [];
      clearSelected(new Set(res.moved.map((item) => item.from)));
      for (const { from, to } of res.moved) {
        const entry = entryByPath.get(from);
        const directory = entry ? entry.isDirectory : false;
        movedMeta.push({ from, to, directory });
        publishProjectPathChange({
          root: projectRoot,
          from,
          to,
          directory,
        });
      }
      if (res.error) {
        if (res.moved.length === 0) {
          setStatusMessage(t("cm.spaceMut.moveFailed", { message: res.error }));
        } else {
          const destinations = res.moved
            .map((item) => relativeWorkspacePath(item.to, projectRoot) ?? item.to)
            .join(t("cm.common.listSep"));
          setStatusMessage(
            t("cm.spaceMut.movedPartialError", {
              count: res.moved.length,
              destinations,
              error: res.error,
            })
          );
        }
        return res.moved.length > 0;
      }
      if (res.moved.length === 0) return false;
      const destLabel = sameWorkspacePath(targetDir, projectRoot)
        ? basenameWorkspacePath(projectRoot) || targetDir
        : (relativeWorkspacePath(targetDir, projectRoot) ?? targetDir);
      const toastMsg =
        res.moved.length === 1
          ? t("sf.catalog.movedToDir", { dest: destLabel })
          : t("sf.catalog.movedBatchToDir", { count: res.moved.length, dest: destLabel });
      if (showToast) {
        showToast(toastMsg, {
          tone: "success",
          action: {
            label: t("sf.common.undo"),
            onClick: () => void undoMovedItems(movedMeta),
          },
        });
      } else {
        setStatusMessage(toastMsg);
      }
      return true;
    } catch (error) {
      setStatusMessage(
        t("cm.spaceMut.moveFailed", { message: error instanceof Error ? error.message : String(error) })
      );
      return false;
    } finally {
      setMoving(false);
      onTreeMutated?.();
      await refreshFiles();
    }
  }

  async function handleBatchDelete() {
    if (!projectRoot || selectedPaths.length === 0) return;
    if (
      !(await confirmAction({
        title: t("cm.spaceMut.trashConfirmTitle"),
        description: [
          t("cm.spaceMut.trashConfirmDesc", { count: selectedPaths.length }),
          ...selectedPaths.map(
            (path) =>
              (relativeWorkspacePath(path, projectRoot) ?? path) +
              (hiddenPaths.has(path) ? t("cm.spaceMut.hiddenSuffix") : "")
          ),
        ].join("\n"),
        confirmLabel: t("cm.spaceMut.moveToTrash"),
        tone: "danger",
      }))
    ) {
      return;
    }
    const deleted = new Set<string>();
    const entryByPath = new Map((knownEntries ?? []).map((entry) => [entry.path, entry]));
    try {
      for (const target of selectedPaths) {
        await getVeloomClient().files.deleteItem(target, projectRoot);
        deleted.add(target);
        const entry = entryByPath.get(target);
        notifyDeleted(target, entry ? entry.isDirectory : true);
      }
      setStatusMessage(t("cm.spaceMut.trashedBatch", { count: deleted.size }));
      clearSelected();
      setSelectionMode(false);
    } catch (error) {
      if (deleted.size > 0) {
        clearSelected(deleted);
      }
      const message = error instanceof Error ? error.message : String(error);
      setStatusMessage(
        deleted.size > 0
          ? t("cm.spaceMut.trashedPartialError", { count: deleted.size, message })
          : t("cm.spaceMut.deleteFailed", { message })
      );
    } finally {
      onTreeMutated?.();
      await refreshFiles();
    }
  }

  async function handleImport() {
    if (!projectRoot) return;
    const baseDir =
      isInboxTab && inboxDirPath
        ? inboxDirPath
        : currentDir && isPathEqualOrWithinRoot(currentDir, projectRoot)
          ? currentDir
          : projectRoot;
    try {
      if (isInboxTab && inboxDirPath) {
        await ensureDirExists(inboxDirPath);
      }
      const res = await getVeloomClient().files.importFiles(baseDir, projectRoot);
      if (res.imported.length > 0) {
        setStatusMessage(t("cm.spaceMut.importedCount", { count: res.imported.length }));
        onTreeMutated?.();
        await refreshFiles();
      }
    } catch (error) {
      setStatusMessage(
        t("cm.spaceMut.importFailed", { message: error instanceof Error ? error.message : String(error) })
      );
    }
  }

  return {
    handleCreateSubmit,
    handleRenameSubmit,
    handleDelete,
    handleDuplicate,
    openMoveDialog,
    handleMoveConfirm,
    handleDirectMove,
    handleBatchDelete,
    handleImport,
  };
}
