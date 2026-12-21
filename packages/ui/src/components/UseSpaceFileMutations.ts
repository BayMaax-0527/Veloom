import { publishProjectPathChange } from "../app/ProjectPathChanges.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { MINDMAP_DEFAULT_EXT, stripMindMapExt } from "../../../shared/src/AttachmentTypes.js";
import { createDefaultMindMap } from "../../../shared/src/Mindmap.js";
import type { FileEntry } from "../../../shared/src/Types.js";
import { confirmAction } from "./ConfirmDialog.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";

export interface SpaceFileMutationsInput {
  projectRoot: string | null;
  currentDir: string | null;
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
  refreshFiles: () => Promise<void>;
  openEntry: (entry: FileEntry, mode?: MarkdownEditorMode) => Promise<boolean | void>;
}

export function createSpaceFileMutations(ctx: SpaceFileMutationsInput) {
  const {
    projectRoot,
    currentDir,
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
    refreshFiles,
    openEntry,
  } = ctx;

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
        const fullPath = `${baseDir.replace(/\/$/, "")}/${fileName}`;
        const title = stripMindMapExt(fileName);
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
            ext: MINDMAP_DEFAULT_EXT,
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
      if (!(await flushAllAutoSaves("workbench"))) throw new Error("请先保存右栏的编辑");
      const result = await window.veloom.files.renameItem(renameTarget.path, renameValue.trim(), projectRoot);
      if (!result.ok) throw new Error("请检查文件是否仍在原位置");
      publishProjectPathChange({
        root: projectRoot,
        from: renameTarget.path,
        to: result.newPath,
        directory: renameTarget.isDirectory,
      });
      setRenameTarget(null);
      setRenameValue("");
      await refreshFiles();
    } catch (error) {
      setStatusMessage(`重命名失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function handleDelete(entry: FileEntry) {
    if (!projectRoot) return;
    try {
      await window.veloom.files.deleteItem(entry.path, projectRoot);
      if (openFile?.path === entry.path) {
        setOpenFile(null);
      }
      clearSelected(new Set([entry.path]));
      setStatusMessage(`已移至废纸篓：${entry.name}`);
      await refreshFiles();
    } catch (error) {
      setStatusMessage(`删除失败：${error instanceof Error ? error.message : String(error)}`);
    }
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
      if (!(await flushAllAutoSaves("workbench"))) throw new Error("请先保存右栏的编辑");
      const res = await window.veloom.files.moveItems(moveTargets, moveDestination, projectRoot);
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
        const destinations = res.moved.map((item) => item.to.slice(projectRoot.length + 1)).join("、");
        setStatusMessage(`已移动 ${res.moved.length} 项（${destinations}）。其余项目移动中断：${res.error}`);
      } else {
        clearSelected();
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
        title: "移至废纸篓？",
        description: [
          `确定将选中的 ${selectedPaths.length} 项移至系统废纸篓吗？`,
          ...selectedPaths.map(
            (path) =>
              path.slice(projectRoot.length).replace(/^\/+/, "") + (hiddenPaths.has(path) ? "（已隐藏）" : "")
          ),
        ].join("\n"),
        confirmLabel: "移至废纸篓",
        tone: "danger",
      }))
    ) {
      return;
    }
    const deleted = new Set<string>();
    try {
      for (const target of selectedPaths) {
        await window.veloom.files.deleteItem(target, projectRoot);
        deleted.add(target);
      }
      setStatusMessage(`已将 ${deleted.size} 项移至废纸篓`);
      clearSelected();
      setSelectionMode(false);
    } catch (error) {
      if (deleted.size > 0) {
        clearSelected(deleted);
      }
      setStatusMessage(
        deleted.size > 0
          ? `已移至废纸篓 ${deleted.size} 项，其余删除失败：${error instanceof Error ? error.message : String(error)}`
          : `删除失败：${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      await refreshFiles();
    }
  }

  async function handleImport() {
    if (!projectRoot) return;
    const baseDir = currentDir && currentDir.startsWith(projectRoot) ? currentDir : projectRoot;
    try {
      const res = await window.veloom.files.importFiles(baseDir, projectRoot);
      if (res.imported.length > 0) {
        setStatusMessage(`已导入 ${res.imported.length} 个文件`);
        await refreshFiles();
      }
    } catch (error) {
      setStatusMessage(`导入失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    handleCreateSubmit,
    handleRenameSubmit,
    handleDelete,
    handleDuplicate,
    openMoveDialog,
    handleMoveConfirm,
    handleBatchDelete,
    handleImport,
  };
}
