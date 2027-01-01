import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { canonicalPathsEqualSync, toProjectRelativePosixPath } from "@veloom/shared/WinFsHelpers.js";
import {
  type DetachedWorkbenchWindowId,
  isDetachedWorkbenchWindowId,
  WORKBENCH_WINDOW_I18N_KEYS,
  type WorkbenchBounds,
  type WorkbenchFindDetachedFileRequest,
  type WorkbenchFindDetachedFileResult,
  type WorkbenchGroupSnapshot,
  type WorkbenchOpenFileInDetachedWindowRequest,
  type WorkbenchOpenFileInDetachedWindowResult,
  type WorkbenchOriginKind,
  type WorkbenchSerializedTab,
  type WorkbenchStateUpdatePayload,
  type WorkbenchStateUpdateReason,
  type WorkbenchTransferSnapshotMap,
  type WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import type { BrowserWindow } from "electron";
import type { MainRuntime } from "./MainRuntime.js";
import {
  type DisplayWorkAreaResolver,
  resolveSafeWindowBounds,
  tWorkbench,
} from "./WorkbenchDragCoordinator.js";
import {
  type DetachedWindowRecord,
  mergeTabsDeduplicated,
  pickNextActiveTabId,
  resolveSourceFallbackBounds,
  resolveWorkbenchWindowTitle,
} from "./WorkbenchWindowFactory.js";

export type PreviewWorkbenchTab = Extract<WorkbenchSerializedTab, { kind: "preview" }>;

export interface ResolvedProjectContext {
  projectId: string | null;
  projectRoot: string;
  projectName: string | null;
  activeSessionId: string | null;
  originKind: WorkbenchOriginKind;
  originSessionId: string | null;
}

export interface DetachedFileOpsHost {
  rt: MainRuntime;
  mainGroup: WorkbenchGroupSnapshot;
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
  focusOrder: readonly WorkbenchWindowId[];
  maxDetachedWindows: number;
  bumpRevision: () => number;
  storeTransferSnapshots: (map?: WorkbenchTransferSnapshotMap, targetWindowId?: WorkbenchWindowId) => void;
  getDisplayResolver: () => DisplayWorkAreaResolver;
  spawnDetachedWindow: (params: {
    windowId: DetachedWorkbenchWindowId;
    group: WorkbenchGroupSnapshot;
    bounds: WorkbenchBounds;
  }) => DetachedWindowRecord;
  focusWindow: (windowId: WorkbenchWindowId) => void;
  buildStatePayload: (
    windowId: WorkbenchWindowId,
    reason?: WorkbenchStateUpdateReason,
    expandMainPane?: boolean
  ) => WorkbenchStateUpdatePayload;
  pushStateToWindow: (
    windowId: WorkbenchWindowId,
    reason: WorkbenchStateUpdateReason,
    expandMainPane?: boolean
  ) => void;
}

export function isSameWorkbenchProject(
  group: Pick<WorkbenchGroupSnapshot, "projectId" | "projectRoot">,
  target: { projectId?: string | null; projectRoot?: string | null }
): boolean {
  if (group.projectId && target.projectId) {
    return group.projectId === target.projectId;
  }
  if (group.projectRoot && target.projectRoot) {
    return canonicalPathsEqualSync(group.projectRoot, target.projectRoot);
  }
  return false;
}

export function isProjectUnboundGroup(
  group: Pick<WorkbenchGroupSnapshot, "projectId" | "projectRoot">
): boolean {
  return !group.projectId && !group.projectRoot;
}

export function getDetachedWindowsByRecency(
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>,
  focusOrder: readonly WorkbenchWindowId[]
): DetachedWindowRecord[] {
  const ordered: DetachedWindowRecord[] = [];
  const seen = new Set<DetachedWorkbenchWindowId>();
  for (const id of focusOrder) {
    if (!isDetachedWorkbenchWindowId(id) || seen.has(id)) continue;
    const rec = detached.get(id);
    if (!rec) continue;
    seen.add(id);
    ordered.push(rec);
  }
  for (const rec of Array.from(detached.values()).reverse()) {
    if (seen.has(rec.windowId)) continue;
    seen.add(rec.windowId);
    ordered.push(rec);
  }
  return ordered;
}

export function findDetachedPreviewTabMatch(params: {
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
  focusOrder: readonly WorkbenchWindowId[];
  filePath: string;
  projectId?: string | null;
  projectRoot?: string | null;
}): { record: DetachedWindowRecord; tab: PreviewWorkbenchTab } | null {
  const hasProjectScope = Boolean(params.projectId || params.projectRoot);
  const ordered = getDetachedWindowsByRecency(params.detached, params.focusOrder);
  for (const record of ordered) {
    if (
      hasProjectScope &&
      !isSameWorkbenchProject(record.group, {
        projectId: params.projectId,
        projectRoot: params.projectRoot,
      })
    ) {
      continue;
    }
    for (const tab of record.group.tabs) {
      if (tab.kind !== "preview") continue;
      if (canonicalPathsEqualSync(tab.entry.path, params.filePath)) {
        return { record, tab };
      }
    }
  }
  return null;
}

export function findSameProjectDetachedWindow(params: {
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
  focusOrder: readonly WorkbenchWindowId[];
  project: Pick<ResolvedProjectContext, "projectId" | "projectRoot">;
  excludeWindowId?: WorkbenchWindowId;
}): DetachedWindowRecord | null {
  const ordered = getDetachedWindowsByRecency(params.detached, params.focusOrder);
  for (const record of ordered) {
    if (params.excludeWindowId && record.windowId === params.excludeWindowId) continue;
    if (isSameWorkbenchProject(record.group, params.project)) {
      return record;
    }
  }
  return null;
}

export function findMostRecentDetachedWindowForProject(params: {
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
  focusOrder: readonly WorkbenchWindowId[];
  project: Pick<ResolvedProjectContext, "projectId" | "projectRoot">;
}): { record: DetachedWindowRecord; adoptedProject: boolean } | null {
  const sameProject = findSameProjectDetachedWindow(params);
  if (sameProject) return { record: sameProject, adoptedProject: false };
  const ordered = getDetachedWindowsByRecency(params.detached, params.focusOrder);
  for (const record of ordered) {
    if (
      isProjectUnboundGroup(record.group) &&
      record.group.tabs.every((tab) => tab.kind === "browser" || tab.kind === "guide")
    ) {
      return { record, adoptedProject: true };
    }
  }
  return null;
}

export function resolveProjectContextForFileOpen(params: {
  rt: MainRuntime;
  request: WorkbenchOpenFileInDetachedWindowRequest;
  senderGroup: WorkbenchGroupSnapshot | null;
  mainGroup: WorkbenchGroupSnapshot;
}): ResolvedProjectContext {
  const projectRoot = params.request.projectRoot.trim();
  const dbProjects = typeof params.rt.db?.listProjects === "function" ? params.rt.db.listProjects() : [];
  const dbProject = dbProjects.find((p) => canonicalPathsEqualSync(p.path, projectRoot)) ?? null;
  const senderMatches = Boolean(
    params.senderGroup?.projectRoot && canonicalPathsEqualSync(params.senderGroup.projectRoot, projectRoot)
  );
  const mainMatches = Boolean(
    params.mainGroup.projectRoot && canonicalPathsEqualSync(params.mainGroup.projectRoot, projectRoot)
  );
  const projectId =
    dbProject?.id ??
    params.request.projectId ??
    (senderMatches ? params.senderGroup?.projectId : null) ??
    (mainMatches ? params.mainGroup.projectId : null) ??
    null;
  const projectName =
    dbProject?.name ??
    params.request.projectName ??
    (senderMatches ? params.senderGroup?.projectName : null) ??
    (mainMatches ? params.mainGroup.projectName : null) ??
    (basename(projectRoot) || null);
  const originKind: WorkbenchOriginKind =
    params.request.originKind ??
    (senderMatches && params.senderGroup?.originKind
      ? params.senderGroup.originKind
      : params.mainGroup.mainNavTab === "space"
        ? "space"
        : "chat");
  if (originKind === "space") {
    return {
      projectId,
      projectRoot,
      projectName,
      activeSessionId: params.request.sessionId !== undefined ? params.request.sessionId : null,
      originKind: "space",
      originSessionId: null,
    };
  }
  const activeSessionId =
    params.request.sessionId !== undefined
      ? params.request.sessionId
      : ((senderMatches ? params.senderGroup?.activeSessionId : null) ??
        (mainMatches ? params.mainGroup.activeSessionId : null) ??
        null);
  const originSessionId =
    params.request.originSessionId !== undefined
      ? params.request.originSessionId
      : ((senderMatches
          ? (params.senderGroup?.originSessionId ?? params.senderGroup?.activeSessionId)
          : null) ??
        activeSessionId ??
        null);
  return { projectId, projectRoot, projectName, activeSessionId, originKind, originSessionId };
}

function removeDuplicatePreviewFromMain(
  mainGroup: WorkbenchGroupSnapshot,
  filePath: string,
  bumpRevision: () => number
): boolean {
  let firstRemovedIdx = -1;
  const remaining: WorkbenchSerializedTab[] = [];
  for (let i = 0; i < mainGroup.tabs.length; i += 1) {
    const tab = mainGroup.tabs[i]!;
    if (tab.kind === "preview" && canonicalPathsEqualSync(tab.entry.path, filePath)) {
      if (firstRemovedIdx === -1) firstRemovedIdx = i;
      continue;
    }
    remaining.push(tab);
  }
  if (firstRemovedIdx === -1) return false;
  mainGroup.tabs = remaining;
  mainGroup.activeTabId = pickNextActiveTabId(remaining, mainGroup.activeTabId, firstRemovedIdx);
  mainGroup.revision = bumpRevision();
  return true;
}

function buildPreviewTabForFile(
  request: WorkbenchOpenFileInDetachedWindowRequest,
  nowMs: number
): PreviewWorkbenchTab {
  const entry = structuredClone(request.entry);
  const hasJump = request.targetLine !== undefined || request.location !== undefined;
  return {
    id: `preview:${entry.path}`,
    kind: "preview",
    title: entry.name,
    entry,
    initialMode: request.initialMode ?? "preview",
    ...(request.targetLine !== undefined ? { targetLine: request.targetLine } : {}),
    ...(request.location !== undefined ? { location: structuredClone(request.location) } : {}),
    ...(hasJump ? { lineSeq: nowMs } : {}),
    dirty: false,
  };
}

function broadcastAfterFileOpen(
  host: DetachedFileOpsHost,
  targetWindowId: DetachedWorkbenchWindowId,
  options: { removedFromMain: boolean; targetIsNewlySpawned: boolean }
): void {
  host.pushStateToWindow("main", options.removedFromMain ? "open_file" : "sync");
  for (const windowId of host.detached.keys()) {
    if (windowId === targetWindowId) {
      if (!options.targetIsNewlySpawned) {
        host.pushStateToWindow(windowId, "open_file");
      }
      continue;
    }
    host.pushStateToWindow(windowId, "sync");
  }
}

export function executeFindDetachedFile(
  host: DetachedFileOpsHost,
  request: WorkbenchFindDetachedFileRequest,
  nowMs: number = Date.now()
): WorkbenchFindDetachedFileResult {
  const filePath = request.filePath.trim();
  if (!filePath) return { found: false };
  const match = findDetachedPreviewTabMatch({
    detached: host.detached,
    focusOrder: host.focusOrder,
    filePath,
    projectId: request.projectId,
    projectRoot: request.projectRoot,
  });
  if (!match) return { found: false };
  if (request.focusIfFound) {
    const { record, tab } = match;
    const hasJump = request.targetLine !== undefined || request.location !== undefined;
    const switchedTab = record.group.activeTabId !== tab.id;
    if (switchedTab) {
      record.group.activeTabId = tab.id;
    }
    if (hasJump) {
      if (request.targetLine !== undefined) tab.targetLine = request.targetLine;
      if (request.location !== undefined) tab.location = structuredClone(request.location);
      tab.lineSeq = Math.max(nowMs, (tab.lineSeq ?? 0) + 1);
    }
    if (switchedTab || hasJump) {
      record.group.revision = host.bumpRevision();
      host.pushStateToWindow(record.windowId, "open_file");
      host.pushStateToWindow("main", "sync");
      for (const id of host.detached.keys()) {
        if (id !== record.windowId) host.pushStateToWindow(id, "sync");
      }
    }
    host.focusWindow(record.windowId);
  }
  return {
    found: true,
    windowId: match.record.windowId,
    tabId: match.tab.id,
    projectId: match.record.group.projectId,
    projectRoot: match.record.group.projectRoot,
  };
}

export function executeOpenFileInDetachedWindow(
  host: DetachedFileOpsHost,
  request: WorkbenchOpenFileInDetachedWindowRequest,
  sourceWindowId: WorkbenchWindowId = "main",
  nowMs: number = Date.now()
): WorkbenchOpenFileInDetachedWindowResult {
  if (request.entry.isDirectory) {
    return {
      ok: false,
      errorCode: "directory_not_supported",
      error: "Directories cannot be opened in a detached workbench window",
    };
  }
  const trimmedRoot = request.projectRoot?.trim() ?? "";
  const trimmedPath = request.entry.path?.trim() ?? "";
  if (!trimmedRoot || !trimmedPath) {
    return {
      ok: false,
      errorCode: "invalid_request",
      error: "Project root and file path are required",
    };
  }
  const relPosix = toProjectRelativePosixPath(trimmedRoot, trimmedPath);
  if (!relPosix) {
    return {
      ok: false,
      errorCode: "invalid_request",
      error: "File path must reside inside the project root",
    };
  }

  const senderGroup =
    sourceWindowId === "main" ? host.mainGroup : (host.detached.get(sourceWindowId)?.group ?? null);
  const projectCtx = resolveProjectContextForFileOpen({
    rt: host.rt,
    request,
    senderGroup,
    mainGroup: host.mainGroup,
  });

  // (a) Already open in a detached workbench window for this project -> focus & activate
  const existing = findDetachedPreviewTabMatch({
    detached: host.detached,
    focusOrder: host.focusOrder,
    filePath: trimmedPath,
    projectId: projectCtx.projectId,
    projectRoot: projectCtx.projectRoot,
  });
  if (existing) {
    const { record, tab } = existing;
    host.storeTransferSnapshots(request.transferSnapshots, record.windowId);
    record.group.activeTabId = tab.id;
    if (request.targetLine !== undefined || request.location !== undefined) {
      if (request.targetLine !== undefined) tab.targetLine = request.targetLine;
      if (request.location !== undefined) tab.location = structuredClone(request.location);
      tab.lineSeq = Math.max(nowMs, (tab.lineSeq ?? 0) + 1);
    }
    record.group.revision = host.bumpRevision();
    const removedFromMain = removeDuplicatePreviewFromMain(host.mainGroup, trimmedPath, host.bumpRevision);
    host.focusWindow(record.windowId);
    broadcastAfterFileOpen(host, record.windowId, {
      removedFromMain,
      targetIsNewlySpawned: false,
    });
    return {
      ok: true,
      windowId: record.windowId,
      tabId: tab.id,
      reusedExisting: true,
      mergedIntoActiveWindow: false,
      removedFromMain,
      state: host.buildStatePayload(record.windowId, "open_file"),
    };
  }

  const nextTab = buildPreviewTabForFile(
    {
      ...request,
      entry: {
        ...request.entry,
        path: trimmedPath,
        relativePath: request.entry.relativePath || relPosix,
        isDirectory: false,
      },
    },
    nowMs
  );

  // (b) Decision 4A: By default (unless forceNewWindow=true), if this project already has a detached
  // workbench window (other than the invoking detached window itself), open the file as a new active tab there.
  if (!request.forceNewWindow) {
    const sameProjectWin = findSameProjectDetachedWindow({
      detached: host.detached,
      focusOrder: host.focusOrder,
      project: projectCtx,
      excludeWindowId: isDetachedWorkbenchWindowId(sourceWindowId) ? sourceWindowId : undefined,
    });
    if (sameProjectWin) {
      host.storeTransferSnapshots(request.transferSnapshots, sameProjectWin.windowId);
      const removedFromMain = removeDuplicatePreviewFromMain(host.mainGroup, trimmedPath, host.bumpRevision);
      if (!sameProjectWin.group.originKind) {
        sameProjectWin.group.originKind = projectCtx.originKind;
        sameProjectWin.group.originSessionId = projectCtx.originSessionId;
      }
      sameProjectWin.group.tabs = mergeTabsDeduplicated(sameProjectWin.group.tabs, [nextTab]);
      sameProjectWin.group.activeTabId = nextTab.id;
      sameProjectWin.group.revision = host.bumpRevision();
      host.focusWindow(sameProjectWin.windowId);
      broadcastAfterFileOpen(host, sameProjectWin.windowId, {
        removedFromMain,
        targetIsNewlySpawned: false,
      });
      return {
        ok: true,
        windowId: sameProjectWin.windowId,
        tabId: nextTab.id,
        reusedExisting: false,
        mergedIntoActiveWindow: true,
        removedFromMain,
        state: host.buildStatePayload(sameProjectWin.windowId, "open_file"),
      };
    }
  }

  // (c) Detached window count < max -> spawn a new detached workbench window with this file tab
  if (host.detached.size < host.maxDetachedWindows) {
    const newWindowId: DetachedWorkbenchWindowId = `det-${randomUUID().slice(0, 10)}`;
    host.storeTransferSnapshots(request.transferSnapshots, newWindowId);
    const safeBounds = resolveSafeWindowBounds({
      requestedBounds: request.bounds,
      fallbackBounds: resolveSourceFallbackBounds(host.rt.mainWindow, host.detached, sourceWindowId),
      cascadeIndex: host.detached.size,
      displayResolver: host.getDisplayResolver(),
    });
    const removedFromMain = removeDuplicatePreviewFromMain(host.mainGroup, trimmedPath, host.bumpRevision);
    const newGroup: WorkbenchGroupSnapshot = {
      windowId: newWindowId,
      projectId: projectCtx.projectId,
      projectRoot: projectCtx.projectRoot,
      projectName: projectCtx.projectName,
      activeSessionId: projectCtx.activeSessionId,
      originKind: projectCtx.originKind,
      originSessionId: projectCtx.originSessionId,
      tabs: [nextTab],
      activeTabId: nextTab.id,
      revision: host.bumpRevision(),
    };
    host.spawnDetachedWindow({ windowId: newWindowId, group: newGroup, bounds: safeBounds });
    broadcastAfterFileOpen(host, newWindowId, {
      removedFromMain,
      targetIsNewlySpawned: true,
    });
    return {
      ok: true,
      windowId: newWindowId,
      tabId: nextTab.id,
      reusedExisting: false,
      mergedIntoActiveWindow: false,
      removedFromMain,
      state: host.buildStatePayload(newWindowId, "open_file"),
    };
  }

  // (c) At 4-window cap -> open as a new tab inside the most recently active compatible detached window
  const target = findMostRecentDetachedWindowForProject({
    detached: host.detached,
    focusOrder: host.focusOrder,
    project: projectCtx,
  });
  if (!target) {
    return {
      ok: false,
      errorCode: "cross_project_cap",
      error: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.maxWindowsReached, { max: host.maxDetachedWindows }),
    };
  }

  const { record, adoptedProject } = target;
  host.storeTransferSnapshots(request.transferSnapshots, record.windowId);
  if (adoptedProject) {
    record.group.projectId = projectCtx.projectId;
    record.group.projectRoot = projectCtx.projectRoot;
    record.group.projectName = projectCtx.projectName;
    if (!record.group.activeSessionId) record.group.activeSessionId = projectCtx.activeSessionId;
    if (!record.group.originKind) {
      record.group.originKind = projectCtx.originKind;
      record.group.originSessionId = projectCtx.originSessionId;
    }
    updateWindowTitleSafe(record.win, projectCtx.projectName);
  }
  const removedFromMain = removeDuplicatePreviewFromMain(host.mainGroup, trimmedPath, host.bumpRevision);
  record.group.tabs = mergeTabsDeduplicated(record.group.tabs, [nextTab]);
  record.group.activeTabId = nextTab.id;
  record.group.revision = host.bumpRevision();
  host.focusWindow(record.windowId);
  broadcastAfterFileOpen(host, record.windowId, {
    removedFromMain,
    targetIsNewlySpawned: false,
  });
  return {
    ok: true,
    windowId: record.windowId,
    tabId: nextTab.id,
    reusedExisting: false,
    mergedIntoActiveWindow: true,
    removedFromMain,
    state: host.buildStatePayload(record.windowId, "open_file"),
  };
}

function updateWindowTitleSafe(win: BrowserWindow | null | undefined, projectName: string | null): void {
  if (!win || win.isDestroyed?.()) return;
  try {
    win.setTitle?.(resolveWorkbenchWindowTitle(projectName));
  } catch {
    // ignore
  }
}
