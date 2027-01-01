import { t as translate } from "@veloom/shared/I18n.js";
import type { FileEntry, ProjectRecord, SearchLocation } from "@veloom/shared/Types.js";
import {
  type DetachedWorkbenchWindowId,
  isDetachedWorkbenchWindowId,
  isWorkbenchWindowId,
  type WorkbenchFindDetachedFileResult,
  type WorkbenchOpenFileInDetachedWindowResult,
  type WorkbenchOriginKind,
  type WorkbenchWindowId,
  type WorkbenchWindowSummary,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import {
  isPathWithinRoot,
  sameWorkspacePath,
  workspacePathCompareKey,
} from "@veloom/shared/WorkspacePath.js";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import { clearEditorDraft } from "./EditorDrafts.js";
import { pushFloatingToast, type ToastScope } from "./FloatingToast.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import type { SpaceEditorDetachContext } from "./SpaceViewEditorStage.js";

export interface SpaceOpenFileDetachGuard {
  projectRoot: string;
  filePath: string;
  prepareForDetach: () => Promise<{ ok: boolean; discardDraft?: boolean }>;
  exitAfterDetach: () => void;
}

const activeSpaceGuards = new Set<SpaceOpenFileDetachGuard>();
const inFlightDetachedOpens = new Set<string>();

export function registerSpaceOpenFileGuard(guard: SpaceOpenFileDetachGuard): () => void {
  activeSpaceGuards.add(guard);
  return () => {
    activeSpaceGuards.delete(guard);
  };
}

export function findMatchingSpaceOpenFileGuard(
  projectRoot: string,
  filePath: string
): SpaceOpenFileDetachGuard | null {
  for (const guard of activeSpaceGuards) {
    if (sameWorkspacePath(guard.projectRoot, projectRoot) && sameWorkspacePath(guard.filePath, filePath)) {
      return guard;
    }
  }
  return null;
}

export function findDetachedWindowHoldingFile(
  windows: readonly WorkbenchWindowSummary[] | undefined,
  projectRoot: string | null | undefined,
  filePath: string,
  excludeWindowId?: WorkbenchWindowId
): DetachedWorkbenchWindowId | null {
  if (!windows || !filePath) return null;
  for (const win of windows) {
    if (!isDetachedWorkbenchWindowId(win.windowId)) continue;
    if (excludeWindowId && win.windowId === excludeWindowId) continue;
    if (projectRoot && win.projectRoot && !sameWorkspacePath(win.projectRoot, projectRoot)) continue;
    if (win.openFilePaths?.some((openPath) => sameWorkspacePath(openPath, filePath))) {
      return win.windowId;
    }
  }
  return null;
}

export function collectDetachedOpenFileKeys(
  windows: readonly WorkbenchWindowSummary[] | undefined,
  projectRoot: string | null | undefined,
  projectId?: string | null
): Set<string> {
  const keys = new Set<string>();
  if (!windows || !projectRoot) return keys;
  for (const win of windows) {
    if (!isDetachedWorkbenchWindowId(win.windowId)) continue;
    if (win.projectRoot && !sameWorkspacePath(win.projectRoot, projectRoot)) continue;
    if (!win.projectRoot && projectId && win.projectId && win.projectId !== projectId) continue;
    if (!Array.isArray(win.openFilePaths)) continue;
    for (const openPath of win.openFilePaths) {
      if (typeof openPath !== "string" || !openPath.trim()) continue;
      if (!isPathWithinRoot(openPath, projectRoot)) continue;
      keys.add(workspacePathCompareKey(openPath));
    }
  }
  return keys;
}

function areKeySetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const key of a) {
    if (!b.has(key)) return false;
  }
  return true;
}

export function useDetachedOpenFilePaths(
  projectRoot: string | null | undefined,
  projectId?: string | null
): {
  detachedOpenFileKeys: ReadonlySet<string>;
  isFileInDetachedWindow: (filePath: string) => boolean;
  refreshDetachedWindows: () => void;
} {
  const windowsRef = useRef<WorkbenchWindowSummary[]>([]);
  const mountedRef = useRef(true);
  const [detachedOpenFileKeys, setDetachedOpenFileKeys] = useState<ReadonlySet<string>>(() => new Set());

  const applyWindows = useCallback(
    (windows: readonly WorkbenchWindowSummary[]) => {
      windowsRef.current = [...windows];
      const next = collectDetachedOpenFileKeys(windows, projectRoot, projectId);
      setDetachedOpenFileKeys((prev) => (areKeySetsEqual(prev, next) ? prev : next));
    },
    [projectRoot, projectId]
  );

  const refreshDetachedWindows = useCallback(() => {
    if (!projectRoot) return;
    const wb = tryGetVeloomClient()?.workbench;
    if (typeof wb?.listWindows !== "function") return;
    void wb
      .listWindows()
      .then((list) => {
        if (mountedRef.current && Array.isArray(list)) {
          applyWindows(list);
        }
      })
      .catch(() => {});
  }, [projectRoot, applyWindows]);

  useEffect(() => {
    mountedRef.current = true;
    const nextFromCache = collectDetachedOpenFileKeys(windowsRef.current, projectRoot, projectId);
    setDetachedOpenFileKeys((prev) => (areKeySetsEqual(prev, nextFromCache) ? prev : nextFromCache));
    if (!projectRoot) return;
    const wb = tryGetVeloomClient()?.workbench;
    if (!wb) return;
    let active = true;
    let receivedPush = false;
    const unsub =
      typeof wb.onStateUpdated === "function"
        ? wb.onStateUpdated((payload) => {
            if (!active || !Array.isArray(payload?.windows)) return;
            receivedPush = true;
            applyWindows(payload.windows);
          })
        : undefined;
    if (typeof wb.listWindows === "function") {
      void wb
        .listWindows()
        .then((list) => {
          if (active && !receivedPush && Array.isArray(list)) {
            applyWindows(list);
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
      mountedRef.current = false;
      unsub?.();
    };
  }, [projectRoot, projectId, applyWindows]);

  const isFileInDetachedWindow = useCallback(
    (filePath: string): boolean => {
      if (!filePath || detachedOpenFileKeys.size === 0) return false;
      return detachedOpenFileKeys.has(workspacePathCompareKey(filePath));
    },
    [detachedOpenFileKeys]
  );

  return {
    detachedOpenFileKeys,
    isFileInDetachedWindow,
    refreshDetachedWindows,
  };
}

export async function findAndFocusDetachedFile(params: {
  projectId?: string | null;
  projectRoot?: string | null;
  filePath: string;
  fileName?: string;
  focusIfFound?: boolean;
  targetLine?: number;
  location?: SearchLocation;
  toastScope?: ToastScope;
  showToast?: boolean;
}): Promise<WorkbenchFindDetachedFileResult> {
  const workbench = tryGetVeloomClient()?.workbench;
  if (typeof workbench?.findDetachedFile !== "function") {
    return { found: false };
  }
  try {
    const request = {
      projectId: params.projectId ?? null,
      projectRoot: params.projectRoot ?? null,
      filePath: params.filePath,
      focusIfFound: params.focusIfFound,
      ...(params.targetLine !== undefined ? { targetLine: params.targetLine } : {}),
      ...(params.location !== undefined ? { location: params.location } : {}),
    } as Parameters<typeof workbench.findDetachedFile>[0];
    const res = await workbench.findDetachedFile(request);
    if (!res || res.found !== true || !res.windowId) {
      return { found: false };
    }
    if (params.focusIfFound && params.showToast !== false && params.fileName) {
      pushFloatingToast(translate("sf.space.focusedDetachedWindow", { name: params.fileName }), {
        scope: params.toastScope ?? "app",
        tone: "info",
      });
    }
    return res;
  } catch {
    return { found: false };
  }
}

export async function prepareSpaceEditorForDetach(params: {
  entry: FileEntry;
  isManualDirtyEditor: boolean;
  isDirty: boolean;
}): Promise<{ ok: boolean; discardDraft: boolean }> {
  const { entry, isManualDirtyEditor, isDirty } = params;
  if (isManualDirtyEditor) {
    const clean = !isDirty && (await flushAllAutoSaves("space"));
    if (clean) return { ok: true, discardDraft: false };
    const proceed = await confirmAction({
      title: translate("sf.space.manualDirtyDetachTitle"),
      description: translate("sf.space.manualDirtyDetachDesc", { name: entry.name }),
      confirmLabel: translate("sf.space.manualDirtyDetachConfirm"),
      tone: "danger",
    });
    return { ok: proceed, discardDraft: proceed };
  }

  const flushed = await flushAllAutoSaves("space");
  if (flushed) return { ok: true, discardDraft: false };

  const proceed = await confirmAction({
    title: translate("sf.space.autoSaveFailedTitle"),
    description: translate("sf.space.discardAndMoveWindowDesc"),
    confirmLabel: translate("sf.space.discardAndMoveWindow"),
    tone: "danger",
  });
  return { ok: proceed, discardDraft: proceed };
}

async function prepareMainWorkbenchFileForDetach(
  entry: FileEntry
): Promise<{ ok: boolean; discardDraft: boolean }> {
  const flushed = await flushAllAutoSaves(`workbench:${entry.path}`);
  if (flushed) return { ok: true, discardDraft: false };
  const proceed = await confirmAction({
    title: translate("dr.wb.dirtyTransferTitle"),
    description: translate("dr.wb.dirtyTransferDesc", { title: entry.name }),
    confirmLabel: translate("dr.wb.dirtyTransferDiscardAndMove"),
    tone: "danger",
  });
  return { ok: proceed, discardDraft: proceed };
}

export interface OpenFileEntryInDetachedWindowOptions {
  projectId?: string | null;
  projectRoot: string;
  projectName?: string | null;
  entry: FileEntry;
  initialMode?: MarkdownEditorMode;
  targetLine?: number;
  location?: SearchLocation;
  sessionId?: string | null;
  originKind?: WorkbenchOriginKind;
  spaceEditorContext?: {
    isManualDirtyEditor: boolean;
    isDirty: boolean;
    exitSpaceEditor: () => void;
  };
  toastScope?: ToastScope;
}

export interface OpenFileEntryInDetachedWindowOutcome {
  ok: boolean;
  cancelled?: boolean;
  result?: WorkbenchOpenFileInDetachedWindowResult;
  error?: string;
}

export async function openFileEntryInDetachedWindow(
  options: OpenFileEntryInDetachedWindowOptions
): Promise<OpenFileEntryInDetachedWindowOutcome> {
  const {
    projectId = null,
    projectRoot,
    projectName = null,
    entry,
    initialMode,
    targetLine,
    location,
    sessionId = null,
    originKind,
    spaceEditorContext,
    toastScope = "app",
  } = options;

  if (!projectRoot || entry.isDirectory) {
    return { ok: false, error: "directory_not_supported" };
  }

  const workbench = tryGetVeloomClient()?.workbench;
  if (typeof workbench?.openFileInDetachedWindow !== "function") {
    return { ok: false, error: "detached_workbench_unavailable" };
  }

  const lockKey = `${workspacePathCompareKey(projectRoot)}::${workspacePathCompareKey(entry.path)}`;
  if (inFlightDetachedOpens.has(lockKey)) {
    return { ok: false, cancelled: true };
  }
  inFlightDetachedOpens.add(lockKey);

  try {
    let shouldClearDraft = false;
    let exitSpaceAfterSuccess: (() => void) | null = null;

    if (spaceEditorContext) {
      const prep = await prepareSpaceEditorForDetach({
        entry,
        isManualDirtyEditor: spaceEditorContext.isManualDirtyEditor,
        isDirty: spaceEditorContext.isDirty,
      });
      if (!prep.ok) return { ok: false, cancelled: true };
      shouldClearDraft = shouldClearDraft || prep.discardDraft;
      exitSpaceAfterSuccess = spaceEditorContext.exitSpaceEditor;
    } else {
      const matchingGuard = findMatchingSpaceOpenFileGuard(projectRoot, entry.path);
      if (matchingGuard) {
        const prep = await matchingGuard.prepareForDetach();
        if (!prep.ok) return { ok: false, cancelled: true };
        shouldClearDraft = shouldClearDraft || Boolean(prep.discardDraft);
        exitSpaceAfterSuccess = matchingGuard.exitAfterDetach;
      }
    }

    const wbPrep = await prepareMainWorkbenchFileForDetach(entry);
    if (!wbPrep.ok) return { ok: false, cancelled: true };
    shouldClearDraft = shouldClearDraft || wbPrep.discardDraft;

    if (shouldClearDraft) {
      clearEditorDraft(entry.path, "md");
      clearEditorDraft(entry.path, "map");
    }

    const res = await workbench.openFileInDetachedWindow({
      projectId,
      projectRoot,
      projectName,
      entry,
      initialMode,
      targetLine,
      location,
      sessionId,
      ...(originKind ? { originKind } : {}),
    });

    if (!res?.ok) {
      const message = res?.error || translate("error.actionFailed");
      pushFloatingToast(translate("sf.space.openInDetachedWindowFailed", { message }), {
        scope: toastScope,
        tone: "error",
      });
      return { ok: false, result: res, error: message };
    }

    exitSpaceAfterSuccess?.();

    if (res.reusedExisting) {
      pushFloatingToast(translate("sf.space.focusedDetachedWindow", { name: entry.name }), {
        scope: toastScope,
        tone: "info",
      });
    } else if (res.mergedIntoActiveWindow) {
      pushFloatingToast(translate("sf.space.mergedIntoDetachedWindow", { name: entry.name }), {
        scope: toastScope,
        tone: "info",
      });
    }

    return { ok: true, result: res };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    pushFloatingToast(translate("sf.space.openInDetachedWindowFailed", { message }), {
      scope: toastScope,
      tone: "error",
    });
    return { ok: false, error: message };
  } finally {
    inFlightDetachedOpens.delete(lockKey);
  }
}

export function useSpaceDetachedWindowSync(params: {
  project: ProjectRecord | null;
  openFile: FileEntry | null;
  dirtyRef: React.RefObject<boolean>;
  manualDirtyEditorRef: React.RefObject<boolean>;
  exitOpenFileImmediately: () => void;
  onInfoToast: (message: string) => void;
}) {
  const { project, openFile, dirtyRef, manualDirtyEditorRef, exitOpenFileImmediately, onInfoToast } = params;
  const projectRoot = project?.path ?? null;
  const { isFileInDetachedWindow, refreshDetachedWindows } = useDetachedOpenFilePaths(
    projectRoot,
    project?.id ?? null
  );

  useEffect(() => {
    if (!openFile || !projectRoot) return;
    return registerSpaceOpenFileGuard({
      projectRoot,
      filePath: openFile.path,
      prepareForDetach: () =>
        prepareSpaceEditorForDetach({
          entry: openFile,
          isManualDirtyEditor: manualDirtyEditorRef.current,
          isDirty: dirtyRef.current,
        }),
      exitAfterDetach: exitOpenFileImmediately,
    });
  }, [openFile, projectRoot, dirtyRef, manualDirtyEditorRef, exitOpenFileImmediately]);

  const peerConflictHandledRef = useRef<string | null>(null);
  const peerConflictInFlightRef = useRef(false);

  useEffect(() => {
    peerConflictHandledRef.current = null;
    if (!openFile || !projectRoot) return;
    const onStateUpdated = tryGetVeloomClient()?.workbench?.onStateUpdated;
    if (typeof onStateUpdated !== "function") return;
    const targetPath = openFile.path;
    const targetName = openFile.name;
    let active = true;
    const unsub = onStateUpdated((payload) => {
      if (!active) return;
      const holdingWindow = findDetachedWindowHoldingFile(payload?.windows, projectRoot, targetPath);
      if (!holdingWindow) {
        peerConflictHandledRef.current = null;
        return;
      }
      if (!dirtyRef.current) {
        peerConflictHandledRef.current = null;
        exitOpenFileImmediately();
        onInfoToast(translate("sf.space.movedToDetachedWindow", { name: targetName }));
        return;
      }
      const conflictKey = `${holdingWindow}::${workspacePathCompareKey(targetPath)}`;
      if (peerConflictInFlightRef.current || peerConflictHandledRef.current === conflictKey) return;
      peerConflictHandledRef.current = conflictKey;
      peerConflictInFlightRef.current = true;
      const isManual = manualDirtyEditorRef.current;
      void (async () => {
        try {
          if (!isManual && (await flushAllAutoSaves("space")) && !dirtyRef.current) {
            if (!active) return;
            exitOpenFileImmediately();
            onInfoToast(translate("sf.space.movedToDetachedWindow", { name: targetName }));
            return;
          }
          const discardAndExit = await confirmAction({
            title: translate("sf.space.manualDirtyDetachTitle"),
            description: translate("sf.space.manualDirtyDetachDesc", { name: targetName }),
            confirmLabel: translate("sf.space.manualDirtyDetachConfirm"),
            tone: "danger",
          });
          if (!active) return;
          if (discardAndExit) {
            clearEditorDraft(targetPath, "md");
            clearEditorDraft(targetPath, "map");
            exitOpenFileImmediately();
            onInfoToast(translate("sf.space.movedToDetachedWindow", { name: targetName }));
          } else {
            onInfoToast(translate("sf.space.manualDirtyDetachTitle"));
          }
        } finally {
          peerConflictInFlightRef.current = false;
        }
      })();
    });
    return () => {
      active = false;
      unsub();
    };
  }, [openFile, projectRoot, dirtyRef, manualDirtyEditorRef, exitOpenFileImmediately, onInfoToast]);

  const handleOpenEntryInDetachedWindow = useCallback(
    (entry: FileEntry) => {
      if (!project || entry.isDirectory) return;
      void openFileEntryInDetachedWindow({
        projectId: project.id,
        projectRoot: project.path,
        projectName: project.name,
        entry,
        sessionId: null,
        originKind: "space",
        toastScope: "app",
      });
    },
    [project]
  );

  const handleMoveEditorToDetachedWindow = useCallback(
    (context: SpaceEditorDetachContext) => {
      if (!project || !openFile) return;
      void openFileEntryInDetachedWindow({
        projectId: project.id,
        projectRoot: project.path,
        projectName: project.name,
        entry: openFile,
        initialMode: context.initialMode,
        targetLine: context.targetLine,
        location: context.location,
        sessionId: null,
        originKind: "space",
        spaceEditorContext: {
          isManualDirtyEditor: context.isManualDirtyEditor,
          isDirty: context.isDirty || dirtyRef.current,
          exitSpaceEditor: exitOpenFileImmediately,
        },
        toastScope: "app",
      });
    },
    [project, openFile, dirtyRef, exitOpenFileImmediately]
  );

  const handleFocusDetachedEntry = useCallback(
    (entry: FileEntry) => {
      if (!project || entry.isDirectory) return;
      void findAndFocusDetachedFile({
        projectId: project.id,
        projectRoot: project.path,
        filePath: entry.path,
        fileName: entry.name,
        focusIfFound: true,
        toastScope: "app",
      }).then((res) => {
        if (!res.found) refreshDetachedWindows();
      });
    },
    [project, refreshDetachedWindows]
  );

  return {
    handleOpenEntryInDetachedWindow,
    handleMoveEditorToDetachedWindow,
    isFileInDetachedWindow,
    handleFocusDetachedEntry,
  };
}

export function useWorkspaceTreeDetachedActions(params: {
  rootRef: React.RefObject<HTMLDivElement | null>;
  projectRoot: string | null;
  projectName?: string | null;
  onOpenFile: (entry: FileEntry, mode?: "preview" | "edit" | "split") => void;
  onOpenInSpace?: (filePath: string) => void;
}) {
  const { rootRef, projectRoot, projectName, onOpenFile, onOpenInSpace } = params;
  const workbenchWindowsRef = useRef<WorkbenchWindowSummary[]>([]);

  useEffect(() => {
    const wb = tryGetVeloomClient()?.workbench;
    if (!wb) return;
    let active = true;
    if (typeof wb.listWindows === "function") {
      void wb
        .listWindows()
        .then((list) => {
          if (active && Array.isArray(list)) workbenchWindowsRef.current = list;
        })
        .catch(() => {});
    }
    const unsub =
      typeof wb.onStateUpdated === "function"
        ? wb.onStateUpdated((payload) => {
            if (active && Array.isArray(payload?.windows)) {
              workbenchWindowsRef.current = payload.windows;
            }
          })
        : undefined;
    return () => {
      active = false;
      unsub?.();
    };
  }, []);

  const resolveHostWindowId = useCallback((): WorkbenchWindowId => {
    const raw = rootRef.current?.closest<HTMLElement>("[data-workbench-window-id]")?.dataset
      .workbenchWindowId;
    return raw && isWorkbenchWindowId(raw) ? raw : "main";
  }, [rootRef]);

  const handleSelectFileEntry = useCallback(
    (entry: FileEntry) => {
      if (entry.isDirectory || !projectRoot) return;
      const hostWindowId = resolveHostWindowId();
      const holdingWindow = findDetachedWindowHoldingFile(
        workbenchWindowsRef.current,
        projectRoot,
        entry.path,
        hostWindowId
      );
      if (!holdingWindow) {
        onOpenFile(entry);
        return;
      }
      void findAndFocusDetachedFile({
        projectRoot,
        filePath: entry.path,
        fileName: entry.name,
        focusIfFound: true,
        toastScope: "right",
      }).then((res) => {
        if (!res.found) onOpenFile(entry);
      });
    },
    [projectRoot, resolveHostWindowId, onOpenFile]
  );

  const handleOpenEntryInDetachedWindow = useCallback(
    (entry: FileEntry) => {
      if (!projectRoot || entry.isDirectory) return;
      void openFileEntryInDetachedWindow({
        projectRoot,
        projectName: projectName ?? null,
        entry,
        originKind: "chat",
        toastScope: "right",
      });
    },
    [projectRoot, projectName]
  );

  const handleOpenEntryInSpace = useCallback(
    (entry: FileEntry) => {
      if (!onOpenInSpace || !projectRoot || entry.isDirectory) return;
      const holdingWindow = findDetachedWindowHoldingFile(
        workbenchWindowsRef.current,
        projectRoot,
        entry.path
      );
      if (!holdingWindow) {
        onOpenInSpace(entry.path);
        return;
      }
      void findAndFocusDetachedFile({
        projectRoot,
        filePath: entry.path,
        fileName: entry.name,
        focusIfFound: true,
        toastScope: "right",
      }).then((res) => {
        if (!res.found) onOpenInSpace(entry.path);
      });
    },
    [onOpenInSpace, projectRoot]
  );

  return {
    handleSelectFileEntry,
    handleOpenEntryInDetachedWindow,
    handleOpenEntryInSpace,
  };
}
