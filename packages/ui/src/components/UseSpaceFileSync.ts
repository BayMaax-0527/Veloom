import { isMarkdownExt, isTextReviewableExt } from "@veloom/shared/AttachmentTypes.js";
import { t as translate } from "@veloom/shared/I18n.js";
import {
  isDirectChildOfSpaceInbox,
  isSpaceInboxRelativePath,
  isSpaceInboxRootDir,
  resolveSpaceInboxAbsPath,
} from "@veloom/shared/SpaceInbox.js";
import type { ActiveCanvasState, FileEntry, OfficePreviewData } from "@veloom/shared/Types.js";
import {
  isPathEqualOrWithinRoot,
  isPathWithinRoot,
  sameWorkspacePath,
} from "@veloom/shared/WorkspacePath.js";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { canReviewDraftFile } from "./EditorDrafts.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";
import {
  type CanvasAnchor,
  classifyFileEntry,
  computeSpaceCategoryCounts,
  emptyCategoryCounts,
  type SpaceCategory,
} from "./SpaceViewHelpers.js";

export function useSpaceDirectoryLoader(params: {
  projectRoot: string | null;
  currentDir: string | null;
  showHidden: boolean;
  isInboxTab: boolean;
  onCategoryCountsChange?: (counts: Record<SpaceCategory, number>) => void;
  onError: (message: string) => void;
}) {
  const { projectRoot, currentDir, showHidden, isInboxTab, onCategoryCountsChange, onError } = params;
  const [dirEntries, setDirEntries] = useState<FileEntry[]>([]);
  const [inboxEntries, setInboxEntries] = useState<FileEntry[]>([]);
  const [allProjectFiles, setAllProjectFiles] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const refreshSequence = useRef(0);

  useEffect(
    () => () => {
      refreshSequence.current++;
    },
    []
  );

  const refreshFiles = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    const files = tryGetVeloomClient()?.files;
    if (!projectRoot || !files) {
      setDirEntries([]);
      setInboxEntries([]);
      setAllProjectFiles([]);
      onCategoryCountsChange?.(emptyCategoryCounts());
      return;
    }
    setLoading(true);
    try {
      const targetDir =
        currentDir && isPathEqualOrWithinRoot(currentDir, projectRoot) ? currentDir : projectRoot;
      const [dirList, recursiveList] = await Promise.all([
        files.list(targetDir, projectRoot, showHidden),
        files.listProjectFiles(projectRoot, showHidden),
      ]);
      const inboxAbs = resolveSpaceInboxAbsPath(projectRoot);
      const hasInbox =
        isInboxTab ||
        (sameWorkspacePath(targetDir, projectRoot) && dirList.some((entry) => isSpaceInboxRootDir(entry))) ||
        recursiveList.some((entry) => isSpaceInboxRelativePath(entry.relativePath));
      let nextInboxEntries: FileEntry[] = [];
      if (hasInbox) {
        const rawInbox = await files.list(inboxAbs, projectRoot, showHidden).catch(() => []);
        nextInboxEntries = rawInbox.filter(
          (entry) => isPathWithinRoot(entry.path, inboxAbs) || isDirectChildOfSpaceInbox(entry.relativePath)
        );
      }
      if (sequence !== refreshSequence.current) return;
      setDirEntries(dirList);
      setInboxEntries(nextInboxEntries);
      setAllProjectFiles(recursiveList);
      onCategoryCountsChange?.(computeSpaceCategoryCounts(recursiveList, nextInboxEntries.length));
    } catch (error) {
      if (sequence === refreshSequence.current) {
        onError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (sequence === refreshSequence.current) setLoading(false);
    }
  }, [projectRoot, currentDir, showHidden, isInboxTab, onCategoryCountsChange, onError]);

  useEffect(() => {
    void refreshFiles();
  }, [refreshFiles]);

  return {
    dirEntries,
    setDirEntries,
    inboxEntries,
    setInboxEntries,
    allProjectFiles,
    setAllProjectFiles,
    loading,
    refreshFiles,
  };
}

export interface UseSpaceFileSyncParams {
  active: boolean;
  activeRef: React.RefObject<boolean>;
  projectRoot: string | null;
  openFile: FileEntry | null;
  revision: string;
  officeData: OfficePreviewData | null;
  initialEditorMode: MarkdownEditorMode;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  visitedFiles: React.RefObject<Map<string, string>>;
  selectedAnchor: React.RefObject<{ filePath: string; value: CanvasAnchor } | null>;
  lastSelfSaveAtRef: React.RefObject<number>;
  lastHandledWatchSeqRef: React.RefObject<number>;
  bumpOrganizerTree: () => void;
  refreshFiles: () => Promise<void>;
  openEntry: (
    entry: FileEntry,
    mode?: MarkdownEditorMode,
    reason?: "open" | "reload" | "watch" | "refresh",
    requireOriginal?: boolean
  ) => Promise<boolean>;
  onSyncedExternalToast: (message: string) => void;
}

export function useSpaceFileSync({
  active,
  activeRef,
  projectRoot,
  openFile,
  revision,
  officeData,
  initialEditorMode,
  fileChangedSignal,
  visitedFiles,
  selectedAnchor,
  lastSelfSaveAtRef,
  lastHandledWatchSeqRef,
  bumpOrganizerTree,
  refreshFiles,
  openEntry,
  onSyncedExternalToast,
}: UseSpaceFileSyncParams) {
  const openFilePath = openFile?.path ?? null;
  const openFileInProject = Boolean(
    openFilePath && projectRoot && isPathWithinRoot(openFilePath, projectRoot)
  );
  const prevActiveRef = useRef(active);

  useEffect(() => {
    const files = tryGetVeloomClient()?.files;
    if (!active || !openFilePath || !projectRoot || !openFileInProject || !files) return;
    let cancelled = false;
    void files.watchFile(openFilePath, projectRoot).then(
      () => cancelled && void files.unwatchFile(openFilePath, projectRoot).catch(() => {}),
      () => {}
    );
    return () => {
      cancelled = true;
      void files.unwatchFile(openFilePath, projectRoot).catch(() => {});
      void files.setActiveCanvas(projectRoot, null).catch(() => {});
    };
  }, [active, openFilePath, projectRoot, openFileInProject]);

  // Re-check disk freshness when Space returns from inactive -> active.
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (wasActive || !active || !projectRoot) return;
    void refreshFiles();
    if (!openFile || !openFileInProject) return;
    const files = tryGetVeloomClient()?.files;
    if (!files) return;
    let cancelled = false;
    void files
      .inspectProjectFile(openFile.path, projectRoot)
      .then((identity) => {
        if (cancelled) return;
        const expected = visitedFiles.current.get(openFile.path);
        if (expected && identity === expected) return;
        void openEntry(openFile, initialEditorMode, "watch", false).then((loaded) => {
          if (!cancelled && loaded) onSyncedExternalToast(translate("sf.space.syncedExternal"));
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    active,
    projectRoot,
    openFile,
    openFileInProject,
    initialEditorMode,
    visitedFiles,
    refreshFiles,
    openEntry,
    onSyncedExternalToast,
  ]);

  const canvas = useMemo<ActiveCanvasState | null>(() => {
    if (!openFile || !openFileInProject) return null;
    const cat = classifyFileEntry(openFile);
    const kind =
      cat === "mindmap" || cat === "spreadsheet"
        ? cat
        : cat === "office"
          ? (officeData?.kind ?? "office")
          : isMarkdownExt(openFile.ext)
            ? "markdown"
            : canReviewDraftFile(openFile.ext) || isTextReviewableExt(openFile.ext)
              ? "text"
              : "other";
    return {
      filePath: openFile.path,
      targetId: openFile.relativePath,
      title: openFile.name,
      kind,
      revision: revision || undefined,
    };
  }, [openFile, openFileInProject, revision, officeData?.kind]);

  const recordAnchor = useCallback(
    (value: CanvasAnchor) => {
      if (!canvas || !projectRoot) return;
      selectedAnchor.current = { filePath: canvas.filePath, value };
      if (activeRef.current) {
        void tryGetVeloomClient()
          ?.files.setActiveCanvas(projectRoot, { ...canvas, ...value })
          .catch(() => {});
      }
    },
    [canvas, projectRoot, selectedAnchor, activeRef]
  );

  const handleOfficeAnchor = useCallback(
    (anchor: OfficeAnchorPayload | null) => recordAnchor(anchor ?? {}),
    [recordAnchor]
  );

  useEffect(() => {
    if (!active || !canvas || !projectRoot) return;
    const anchor = selectedAnchor.current?.filePath === canvas.filePath ? selectedAnchor.current.value : {};
    void tryGetVeloomClient()
      ?.files.setActiveCanvas(projectRoot, { ...canvas, ...anchor })
      .catch(() => {});
  }, [active, projectRoot, canvas, selectedAnchor]);

  useEffect(() => {
    if (!projectRoot || !fileChangedSignal?.filePath) return;
    if (isPathEqualOrWithinRoot(fileChangedSignal.filePath, projectRoot)) {
      if (!sameWorkspacePath(openFile?.path, fileChangedSignal.filePath)) {
        visitedFiles.current.delete(fileChangedSignal.filePath);
      }
      bumpOrganizerTree();
      void refreshFiles();
    }
  }, [fileChangedSignal, projectRoot, openFile?.path, visitedFiles, refreshFiles, bumpOrganizerTree]);

  useEffect(() => {
    if (!fileChangedSignal || !openFile || !projectRoot) return;
    if (!sameWorkspacePath(fileChangedSignal.filePath, openFile.path)) return;
    if (lastHandledWatchSeqRef.current === fileChangedSignal.seq) return;
    lastHandledWatchSeqRef.current = fileChangedSignal.seq;
    // Deduplicate by disk revision/identity inside openEntry rather than dropping events by wall clock.
    void lastSelfSaveAtRef;
    const files = tryGetVeloomClient()?.files;
    const isBinaryLike =
      classifyFileEntry(openFile) === "office" ||
      (classifyFileEntry(openFile) === "spreadsheet" &&
        openFile.ext.toLowerCase() !== ".csv" &&
        openFile.ext.toLowerCase() !== ".tsv") ||
      (classifyFileEntry(openFile) === "media" && openFile.ext.toLowerCase() !== ".svg");
    if (isBinaryLike && files) {
      let cancelled = false;
      void files
        .inspectProjectFile(openFile.path, projectRoot)
        .then((identity) => {
          if (cancelled) return;
          const expected = visitedFiles.current.get(openFile.path);
          if (expected && identity === expected) return;
          void openEntry(openFile, initialEditorMode, "watch", false).then((loaded) => {
            if (!cancelled && loaded) onSyncedExternalToast(translate("sf.space.syncedExternal"));
          });
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }
    void openEntry(openFile, initialEditorMode, "watch", false).then((loaded) => {
      if (loaded) onSyncedExternalToast(translate("sf.space.syncedExternal"));
    });
  }, [
    fileChangedSignal,
    openFile,
    projectRoot,
    initialEditorMode,
    openEntry,
    visitedFiles,
    lastSelfSaveAtRef,
    lastHandledWatchSeqRef,
    onSyncedExternalToast,
  ]);

  return {
    openFileInProject,
    recordAnchor,
    handleOfficeAnchor,
  };
}
