import { canonicalPathsEqualSync } from "@veloom/shared/WinFsHelpers.js";
import {
  type DetachedWorkbenchWindowId,
  isDetachedWorkbenchWindowId,
  type WorkbenchDockRequest,
  type WorkbenchDockResult,
  type WorkbenchDockSpaceFileTarget,
  type WorkbenchDockTargetMode,
  type WorkbenchGroupSnapshot,
  type WorkbenchSessionBrief,
  type WorkbenchStateUpdatePayload,
  type WorkbenchStateUpdateReason,
  type WorkbenchTransferSnapshotMap,
  type WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import type { MainRuntime } from "./MainRuntime.js";
import { hasCrossProjectTabConflict } from "./WorkbenchCloseGuard.js";
import { isSameWorkbenchProject, type PreviewWorkbenchTab } from "./WorkbenchDetachedFileOps.js";
import {
  cloneWorkbenchTab,
  type DetachedWindowRecord,
  isDetachableWorkbenchTab,
  mergeTabsDeduplicated,
  pickNextActiveTabId,
  transferTerminalTabsOwnership,
  type WorkbenchStatePayloadExtras,
} from "./WorkbenchWindowFactory.js";

const DEFAULT_RECENT_SESSIONS_LIMIT = 8;

export type WorkbenchDockOptions = Pick<
  WorkbenchDockRequest,
  | "insertIndex"
  | "transferSnapshots"
  | "dockMode"
  | "targetSessionId"
  | "allowProjectSwitch"
  | "spaceFilePath"
>;

export interface WorkbenchDockRoutingHost {
  rt: MainRuntime;
  mainGroup: WorkbenchGroupSnapshot;
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
  bumpRevision: () => number;
  storeTransferSnapshots: (map?: WorkbenchTransferSnapshotMap, targetWindowId?: WorkbenchWindowId) => void;
  destroyDetachedWindow: (windowId: DetachedWorkbenchWindowId) => boolean;
  focusWindow: (windowId: WorkbenchWindowId) => void;
  buildStatePayload: (
    windowId: WorkbenchWindowId,
    reason?: WorkbenchStateUpdateReason,
    extras?: WorkbenchStatePayloadExtras
  ) => WorkbenchStateUpdatePayload;
  pushStatePayload: (windowId: WorkbenchWindowId, payload: WorkbenchStateUpdatePayload) => void;
}

function parseSessionTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function listRecentProjectSessions(
  rt: MainRuntime,
  projectId: string | null,
  limit = DEFAULT_RECENT_SESSIONS_LIMIT
): WorkbenchSessionBrief[] {
  if (!projectId || typeof rt.db?.listSessions !== "function") return [];
  try {
    const raw = rt.db.listSessions(projectId);
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const active = raw
      .filter((s) => Boolean(s && typeof s.id === "string" && s.id && !s.archived))
      .map((s) => ({
        id: s.id,
        title: typeof s.title === "string" ? s.title : "",
        updatedAt: parseSessionTimestamp(s.updatedAt) || parseSessionTimestamp(s.createdAt),
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, limit));
    return active.map((item) =>
      item.updatedAt > 0
        ? { id: item.id, title: item.title, updatedAt: item.updatedAt }
        : { id: item.id, title: item.title }
    );
  } catch {
    return [];
  }
}

export function resolveSessionTitleFromDb(
  rt: MainRuntime,
  projectId: string | null,
  sessionId: string | null
): string | null | undefined {
  if (!sessionId) return null;
  try {
    if (typeof rt.db?.getSession === "function") {
      const found = rt.db.getSession(sessionId);
      if (found && typeof found.title === "string") return found.title;
    }
    if (projectId && typeof rt.db?.listSessions === "function") {
      const list = rt.db.listSessions(projectId);
      const found = Array.isArray(list) ? list.find((s) => s?.id === sessionId) : undefined;
      if (found && typeof found.title === "string") return found.title;
    }
  } catch {
    // ignore stub or db lookup errors
  }
  return undefined;
}

export function doesProjectSessionExist(
  rt: MainRuntime,
  projectId: string | null,
  sessionId: string | null
): boolean {
  if (!sessionId) return false;
  const hasList = typeof rt.db?.listSessions === "function";
  const hasGet = typeof rt.db?.getSession === "function";
  try {
    if (hasList && projectId) {
      const sessions = rt.db.listSessions(projectId);
      return Array.isArray(sessions) && sessions.some((s) => Boolean(s && s.id === sessionId && !s.archived));
    }
    if (hasGet) {
      const session = rt.db.getSession(sessionId);
      return Boolean(session && !session.archived && (!projectId || session.projectId === projectId));
    }
  } catch {
    return false;
  }
  // When rt.db is a minimal test stub with neither listSessions nor getSession, trust the recorded id.
  return true;
}

export function isSinglePreviewTabForSpaceDock(
  mainGroup: WorkbenchGroupSnapshot,
  detachedGroup: WorkbenchGroupSnapshot
): boolean {
  if (mainGroup.mainNavTab !== "space") return false;
  const movable = detachedGroup.tabs.filter(isDetachableWorkbenchTab);
  if (movable.length !== 1 || movable[0]!.kind !== "preview") return false;
  if (hasCrossProjectTabConflict(detachedGroup, mainGroup, movable)) return false;
  return isSameWorkbenchProject(detachedGroup, mainGroup);
}

export function resolveDockTargetSessionId(params: {
  rt: MainRuntime;
  mainGroup: WorkbenchGroupSnapshot;
  detachedGroup: WorkbenchGroupSnapshot;
  requestedTargetSessionId?: string | null;
  isCrossProject: boolean;
}): string | null | undefined {
  if (params.requestedTargetSessionId !== undefined) {
    return params.requestedTargetSessionId;
  }
  if (!params.isCrossProject && params.mainGroup.mainNavTab === "chat") {
    return undefined;
  }
  if (
    params.detachedGroup.originKind === "chat" &&
    params.detachedGroup.originSessionId &&
    doesProjectSessionExist(params.rt, params.detachedGroup.projectId, params.detachedGroup.originSessionId)
  ) {
    return params.detachedGroup.originSessionId;
  }
  return null;
}

export function resolveDockSpaceFileTab(
  record: DetachedWindowRecord,
  requestedSpaceFilePath?: string
): { tab: PreviewWorkbenchTab; index: number } | null {
  const trimmed = requestedSpaceFilePath?.trim();
  if (trimmed) {
    const idx = record.group.tabs.findIndex(
      (tab) => tab.kind === "preview" && canonicalPathsEqualSync(tab.entry.path, trimmed)
    );
    if (idx === -1) return null;
    return { tab: record.group.tabs[idx] as PreviewWorkbenchTab, index: idx };
  }
  const activeIdx = record.group.tabs.findIndex(
    (tab) => tab.id === record.group.activeTabId && tab.kind === "preview"
  );
  if (activeIdx !== -1) {
    return { tab: record.group.tabs[activeIdx] as PreviewWorkbenchTab, index: activeIdx };
  }
  const firstIdx = record.group.tabs.findIndex((tab) => tab.kind === "preview");
  if (firstIdx === -1) return null;
  return { tab: record.group.tabs[firstIdx] as PreviewWorkbenchTab, index: firstIdx };
}

function buildCrossProjectDockError(
  sourceGroup: WorkbenchGroupSnapshot,
  mainGroup: WorkbenchGroupSnapshot
): WorkbenchDockResult {
  return {
    ok: false,
    errorCode: "cross_project",
    sourceProjectId: sourceGroup.projectId,
    sourceProjectName: sourceGroup.projectName,
    targetProjectName: mainGroup.projectName,
    error: "Cannot dock project tabs while the main window is open on a different project",
  };
}

function pushDockUpdatesToDetachedWindows(host: WorkbenchDockRoutingHost): void {
  for (const detachedId of host.detached.keys()) {
    host.pushStatePayload(detachedId, host.buildStatePayload(detachedId, "dock"));
  }
}

export function executeDockWindowToMain(
  host: WorkbenchDockRoutingHost,
  windowId: WorkbenchWindowId,
  options?: WorkbenchDockOptions
): WorkbenchDockResult {
  if (!isDetachedWorkbenchWindowId(windowId)) {
    return {
      ok: false,
      errorCode: "invalid_request",
      error: "Only detached workbench windows can be docked to main",
    };
  }
  const record = host.detached.get(windowId);
  if (!record) {
    return { ok: false, errorCode: "not_found", error: "Detached workbench window not found" };
  }

  const movableTabs = record.group.tabs.filter(isDetachableWorkbenchTab).map(cloneWorkbenchTab);
  const resolvedDockMode: WorkbenchDockTargetMode =
    options?.dockMode ??
    (isSinglePreviewTabForSpaceDock(host.mainGroup, record.group) ? "space_file" : "chat_pane");

  if (resolvedDockMode === "space_file") {
    const match = resolveDockSpaceFileTab(record, options?.spaceFilePath);
    if (!match) {
      return {
        ok: false,
        errorCode: "invalid_request",
        error: options?.spaceFilePath
          ? "Requested file is not open in this detached window"
          : "No file preview tab available to open in Space",
      };
    }
    const targetTab = cloneWorkbenchTab(match.tab) as PreviewWorkbenchTab;
    const crossProject = hasCrossProjectTabConflict(record.group, host.mainGroup, [targetTab]);
    if (crossProject && !options?.allowProjectSwitch) {
      return buildCrossProjectDockError(record.group, host.mainGroup);
    }

    host.storeTransferSnapshots(options?.transferSnapshots, "main");
    const dockSpaceFile: WorkbenchDockSpaceFileTarget = {
      filePath: targetTab.entry.path,
      projectId: record.group.projectId,
      projectRoot: record.group.projectRoot,
      initialMode: targetTab.initialMode,
      ...(targetTab.targetLine !== undefined ? { targetLine: targetTab.targetLine } : {}),
      ...(targetTab.location !== undefined ? { location: structuredClone(targetTab.location) } : {}),
    };

    const remainingTabs = record.group.tabs.filter((tab) => tab.id !== targetTab.id);
    if (remainingTabs.filter(isDetachableWorkbenchTab).length === 0) {
      host.destroyDetachedWindow(windowId);
    } else {
      record.group.tabs = remainingTabs;
      record.group.activeTabId = pickNextActiveTabId(remainingTabs, record.group.activeTabId, match.index);
      record.group.revision = host.bumpRevision();
    }

    host.focusWindow("main");
    const extras: WorkbenchStatePayloadExtras = {
      expandMainPane: false,
      dockSpaceFile,
      ...(crossProject ? { dockToProjectId: record.group.projectId } : {}),
    };
    const mainPayload = host.buildStatePayload("main", "dock", extras);
    host.pushStatePayload("main", mainPayload);
    pushDockUpdatesToDetachedWindows(host);
    return {
      ok: true,
      mergedTabIds: [targetTab.id],
      dockedMode: "space_file",
      state: mainPayload,
    };
  }

  const crossProject = hasCrossProjectTabConflict(record.group, host.mainGroup, movableTabs);
  if (crossProject && !options?.allowProjectSwitch) {
    return buildCrossProjectDockError(record.group, host.mainGroup);
  }

  host.storeTransferSnapshots(options?.transferSnapshots, "main");
  const mergedTabIds = movableTabs.map((tab) => tab.id);
  const resolvedActiveTabId =
    movableTabs.length > 0
      ? movableTabs.some((tab) => tab.id === record.group.activeTabId)
        ? record.group.activeTabId
        : movableTabs[0]!.id
      : "";
  const dockTargetSessionId = resolveDockTargetSessionId({
    rt: host.rt,
    mainGroup: host.mainGroup,
    detachedGroup: record.group,
    requestedTargetSessionId: options?.targetSessionId,
    isCrossProject: crossProject,
  });

  // Transfer PTY ownership BEFORE destroying the detached window so CrashGuard keeps them alive.
  if (movableTabs.length > 0) {
    transferTerminalTabsOwnership(host.rt, movableTabs, windowId, "main", options?.transferSnapshots);
  }

  let mainExtras: WorkbenchStatePayloadExtras;
  if (!crossProject) {
    if (movableTabs.length > 0) {
      host.mainGroup.tabs = mergeTabsDeduplicated(host.mainGroup.tabs, movableTabs, options?.insertIndex);
      host.mainGroup.activeTabId = resolvedActiveTabId;
      host.mainGroup.revision = host.bumpRevision();
    }
    mainExtras = {
      expandMainPane: movableTabs.length > 0,
      ...(dockTargetSessionId !== undefined ? { dockTargetSessionId } : {}),
    };
  } else {
    // Cross-project dock with allowProjectSwitch: keep mainGroup untouched so the currently open
    // project's tabs are never corrupted; Main switches to dockToProjectId and applies dockIncomingTabs.
    mainExtras = {
      expandMainPane: movableTabs.length > 0,
      dockToProjectId: record.group.projectId,
      dockIncomingTabs: movableTabs,
      ...(resolvedActiveTabId ? { dockActiveTabId: resolvedActiveTabId } : {}),
      ...(options?.insertIndex !== undefined ? { dockInsertIndex: options.insertIndex } : {}),
      ...(dockTargetSessionId !== undefined ? { dockTargetSessionId } : {}),
    };
  }

  host.destroyDetachedWindow(windowId);
  host.focusWindow("main");
  const mainPayload = host.buildStatePayload("main", "dock", mainExtras);
  host.pushStatePayload("main", mainPayload);
  pushDockUpdatesToDetachedWindows(host);
  return {
    ok: true,
    mergedTabIds,
    dockedMode: "chat_pane",
    state: mainPayload,
  };
}
