import { t as translate } from "@veloom/shared/I18n.js";
import type {
  WorkbenchDockRequest,
  WorkbenchDockTargetMode,
  WorkbenchDropTargetState,
  WorkbenchForwardTargetSessionMode,
  WorkbenchForwardToChatPayload,
  WorkbenchMainNavTab,
  WorkbenchOriginKind,
  WorkbenchSerializedTab,
  WorkbenchSessionBrief,
  WorkbenchTransferSnapshotMap,
  WorkbenchWindowApi,
  WorkbenchWindowId,
  WorkbenchWindowSummary,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { pushFloatingToast } from "./FloatingToast.js";
import type { RightTabItem, WorkbenchTabs } from "./RightWorkbenchTypes.js";

export interface OtherWorkbenchWindowOption {
  windowId: WorkbenchWindowId;
  label: string;
  tabCount: number;
}

export interface WorkbenchDockActionOptions {
  dockMode?: WorkbenchDockTargetMode;
  targetSessionId?: string | null;
  spaceFilePath?: string;
}

export interface WorkbenchDockContext {
  mainNavTab: WorkbenchMainNavTab | null;
  mainProjectId: string | null;
  mainActiveSessionId: string | null;
  mainActiveSessionTitle: string | null;
  originKind: WorkbenchOriginKind | null;
  originSessionId: string | null;
  recentSessions: WorkbenchSessionBrief[];
  activePreviewFilePath: string | null;
  isSinglePreviewTab: boolean;
}

export interface WorkbenchDockTargetSessionParams {
  targetSessionId?: string | null;
  dockToProjectId?: string | null;
  incomingTabs?: WorkbenchSerializedTab[];
  activeTabId?: string;
  insertIndex?: number;
}

export interface ResolveDefaultSendTargetContext {
  projectId: string | null;
  mainNavTab: WorkbenchMainNavTab | null;
  mainProjectId: string | null;
  mainActiveSessionId: string | null;
  mainActiveSessionTitle: string | null;
  originKind: WorkbenchOriginKind | null;
  originSessionId: string | null;
  recentSessions: readonly WorkbenchSessionBrief[];
  newChatLabel: string;
}

export interface ResolvedSendTarget {
  mode: WorkbenchForwardTargetSessionMode;
  sessionId: string | null;
  label: string;
}

export function mapAppNavTabToWorkbenchMainNavTab(navTab: string): WorkbenchMainNavTab {
  if (navTab === "chat") return "chat";
  if (navTab === "space") return "space";
  if (navTab === "loom" || navTab === "todo") return "loom";
  return "other";
}

export function resolveDefaultSendTarget(ctx: ResolveDefaultSendTargetContext): ResolvedSendTarget {
  const {
    projectId,
    mainNavTab,
    mainProjectId,
    mainActiveSessionId,
    mainActiveSessionTitle,
    originKind,
    originSessionId,
    recentSessions,
    newChatLabel,
  } = ctx;

  // Rule 1: Main is on the same project (or both null) and currently viewing Chat.
  const sameProject = (mainProjectId ?? null) === (projectId ?? null);
  if (sameProject && mainNavTab === "chat") {
    const activeId = mainActiveSessionId?.trim() || "";
    if (activeId) {
      const matchingRecent = recentSessions.find((session) => session.id === activeId);
      const title = mainActiveSessionTitle?.trim() || matchingRecent?.title?.trim() || newChatLabel;
      return { mode: "current", sessionId: activeId, label: title };
    }
    return { mode: "new_chat", sessionId: null, label: newChatLabel };
  }

  // Rule 2: Detached window originated from a Chat session that still exists in recentSessions.
  const originId = originSessionId?.trim() || "";
  if (originKind === "chat" && originId) {
    const matched = recentSessions.find((session) => session.id === originId);
    if (matched) {
      return {
        mode: "session",
        sessionId: originId,
        label: matched.title?.trim() || newChatLabel,
      };
    }
  }

  // Rule 3: Safe fallback to New Chat — never silently target an unrelated or stale session.
  return { mode: "new_chat", sessionId: null, label: newChatLabel };
}

export function buildWorkbenchDockContext(params: {
  windows: readonly WorkbenchWindowSummary[];
  tabs: readonly RightTabItem[];
  activeTabId: string;
  originKind: WorkbenchOriginKind | null;
  originSessionId: string | null;
  recentSessions: WorkbenchSessionBrief[];
}): WorkbenchDockContext {
  const { windows, tabs, activeTabId, originKind, originSessionId, recentSessions } = params;
  const mainSummary = windows.find((win) => win.windowId === "main");
  const detachableTabs = tabs.filter((tab) => tab.kind !== "guide");
  const soleTab = detachableTabs.length === 1 ? detachableTabs[0] : null;
  const isSinglePreviewTab = Boolean(soleTab && soleTab.kind === "preview");
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const activePreviewFilePath =
    activeTab?.kind === "preview"
      ? activeTab.entry.path
      : soleTab?.kind === "preview"
        ? soleTab.entry.path
        : null;

  return {
    mainNavTab: mainSummary?.mainNavTab ?? null,
    mainProjectId: mainSummary?.projectId ?? null,
    mainActiveSessionId: mainSummary?.activeSessionId ?? null,
    mainActiveSessionTitle: mainSummary?.activeSessionTitle ?? null,
    originKind,
    originSessionId,
    recentSessions,
    activePreviewFilePath,
    isSinglePreviewTab,
  };
}

export function buildMainSyncFingerprint(params: {
  projectId: string | null;
  projectRoot: string | null;
  projectName: string | null;
  activeSessionId: string | null;
  activeSessionTitle?: string | null;
  mainNavTab?: WorkbenchMainNavTab;
  tabs: WorkbenchSerializedTab[];
  activeTabId: string;
}): string {
  return JSON.stringify([
    params.projectId,
    params.projectRoot,
    params.projectName,
    params.activeSessionId,
    params.activeSessionTitle ?? null,
    params.mainNavTab ?? null,
    params.activeTabId,
    params.tabs.map((tab) => {
      if (tab.kind === "preview") {
        return [tab.id, tab.title, tab.entry.path, tab.initialMode, Boolean(tab.dirty)];
      }
      if (tab.kind === "browser") return [tab.id, tab.title, tab.currentUrl];
      if (tab.kind === "terminal") return [tab.id, tab.title, tab.ptySessionId ?? ""];
      return [tab.id, tab.kind, tab.title];
    }),
  ]);
}

export function mergeIncomingWorkbenchTabs(
  existing: WorkbenchTabs | null | undefined,
  incomingTabs: readonly WorkbenchSerializedTab[],
  requestedActiveTabId?: string,
  requestedInsertIndex?: number
): WorkbenchTabs {
  const existingTabs = existing?.tabs ?? [];
  const normalizedIncoming = incomingTabs.map((tab) =>
    tab.kind === "browser" ? { ...tab, initialUrl: tab.currentUrl } : tab
  ) as RightTabItem[];
  const incomingIds = new Set(normalizedIncoming.map((tab) => tab.id));

  const filtered: RightTabItem[] = [];
  let adjustedInsert =
    typeof requestedInsertIndex === "number" && Number.isFinite(requestedInsertIndex)
      ? Math.max(0, Math.floor(requestedInsertIndex))
      : existingTabs.length;

  for (let i = 0; i < existingTabs.length; i += 1) {
    const tab = existingTabs[i]!;
    if (incomingIds.has(tab.id)) {
      if (i < adjustedInsert) adjustedInsert = Math.max(0, adjustedInsert - 1);
      continue;
    }
    filtered.push(tab);
  }

  const clampedIndex = Math.min(Math.max(0, adjustedInsert), filtered.length);
  const nextTabs = [...filtered];
  nextTabs.splice(clampedIndex, 0, ...normalizedIncoming);

  const nextActiveTabId =
    (requestedActiveTabId && nextTabs.some((tab) => tab.id === requestedActiveTabId)
      ? requestedActiveTabId
      : null) ??
    (normalizedIncoming[0]?.id && nextTabs.some((tab) => tab.id === normalizedIncoming[0]!.id)
      ? normalizedIncoming[0]!.id
      : null) ??
    (existing?.activeTabId && nextTabs.some((tab) => tab.id === existing.activeTabId)
      ? existing.activeTabId
      : null) ??
    nextTabs[0]?.id ??
    "";

  return { tabs: nextTabs, activeTabId: nextActiveTabId };
}

export function isSinglePreviewDragState(edgeDockState: WorkbenchDropTargetState | null): boolean {
  if (!edgeDockState) return false;
  if (typeof edgeDockState.dockToSpaceHint === "boolean") {
    return edgeDockState.dockToSpaceHint;
  }
  return Boolean(edgeDockState.tabIds?.length === 1 && edgeDockState.tabIds[0]?.startsWith("preview:"));
}

export function resolveEdgeDockPreviewLabel(params: {
  navTab: string;
  edgeDockState: WorkbenchDropTargetState;
  activeSessionTitle?: string | null;
}): string {
  const mapped = mapAppNavTabToWorkbenchMainNavTab(params.navTab);
  if (mapped === "space") {
    return isSinglePreviewDragState(params.edgeDockState)
      ? translate("dr.wb.dragGhostDockSpace")
      : translate("dr.wb.dragGhostDockChat");
  }
  if (mapped === "chat") {
    return translate("dr.wb.dragGhostDockTargetChat", {
      target: params.activeSessionTitle?.trim() || translate("dr.wb.newChatLabel"),
    });
  }
  return translate("dr.wb.dragGhostDockChat");
}

export function buildOtherWindowOptions(
  windows: readonly WorkbenchWindowSummary[],
  selfWindowId: WorkbenchWindowId
): OtherWorkbenchWindowOption[] {
  return windows
    .filter((w) => w.windowId !== selfWindowId)
    .map((w) => ({
      windowId: w.windowId,
      label:
        w.windowId === "main"
          ? translate("dr.wb.mainWindowLabel")
          : w.activeTabTitle || w.projectName || w.title || w.windowId,
      tabCount: w.tabCount,
    }));
}

export function resolveDockTargetTabIds(
  tabs: readonly RightTabItem[],
  activeTabId: string,
  options?: WorkbenchDockActionOptions
): string[] {
  if (options?.dockMode === "space_file") {
    const requestedPath = options.spaceFilePath?.trim();
    const matched = requestedPath
      ? tabs.find((tab) => tab.kind === "preview" && sameWorkspacePath(tab.entry.path, requestedPath))
      : (tabs.find((tab) => tab.id === activeTabId && tab.kind === "preview") ??
        tabs.find((tab) => tab.kind === "preview"));
    return matched ? [matched.id] : [];
  }
  return tabs.map((tab) => tab.id);
}

export async function executeDockWindowWithConfirm(params: {
  api: Pick<WorkbenchWindowApi, "dockWindow">;
  windowId: WorkbenchWindowId;
  transferSnapshots: WorkbenchTransferSnapshotMap;
  options?: WorkbenchDockActionOptions;
  windows: readonly WorkbenchWindowSummary[];
  projectName: string | null;
  onRollback: () => void;
}): Promise<boolean> {
  const { api, windowId, transferSnapshots, options, windows, projectName, onRollback } = params;
  const dockRequest: WorkbenchDockRequest = {
    windowId,
    transferSnapshots,
    ...(options?.dockMode ? { dockMode: options.dockMode } : {}),
    ...(options?.targetSessionId !== undefined ? { targetSessionId: options.targetSessionId } : {}),
    ...(options?.spaceFilePath ? { spaceFilePath: options.spaceFilePath } : {}),
  };
  try {
    let res = await api.dockWindow(dockRequest);
    if (!res?.ok && res?.errorCode === "cross_project") {
      const mainSummary = windows.find((w) => w.windowId === "main");
      const sourceProject = res.sourceProjectName || projectName || translate("dr.wb.noProjectBadge");
      const targetProject =
        res.targetProjectName || mainSummary?.projectName || translate("dr.wb.noProjectBadge");
      const confirmed = await confirmAction({
        title: translate("dr.wb.crossProjectDockTitle"),
        description: translate("dr.wb.crossProjectDockDesc", { sourceProject, targetProject }),
        confirmLabel: translate("dr.wb.crossProjectDockConfirm"),
      });
      if (!confirmed) {
        onRollback();
        return false;
      }
      res = await api.dockWindow({ ...dockRequest, allowProjectSwitch: true });
    }
    if (!res?.ok) {
      onRollback();
      pushFloatingToast(translate("dr.wb.dockFailed", { error: res?.error || "unknown" }), {
        scope: "right",
        tone: "error",
      });
      return false;
    }
    return true;
  } catch (err) {
    onRollback();
    pushFloatingToast(
      translate("dr.wb.dockFailed", { error: err instanceof Error ? err.message : String(err) }),
      { scope: "right", tone: "error" }
    );
    return false;
  }
}

export async function forwardWorkbenchActionToMainChat(
  payload: WorkbenchForwardToChatPayload,
  options?: { silentToast?: boolean }
): Promise<boolean> {
  const api = tryGetVeloomClient()?.workbench;
  if (!api?.forwardToMainChat) {
    if (!options?.silentToast) {
      pushFloatingToast(translate("dr.wb.forwardFailed"), { scope: "right", tone: "error" });
    }
    return false;
  }
  try {
    const res = await api.forwardToMainChat(payload);
    if (!res?.ok) {
      if (!options?.silentToast) {
        pushFloatingToast(translate("dr.wb.forwardFailed"), { scope: "right", tone: "error" });
      }
      return false;
    }
    if (!options?.silentToast) {
      pushFloatingToast(translate("dr.wb.forwardedToMain"), { scope: "right", tone: "success" });
    }
    return true;
  } catch {
    if (!options?.silentToast) {
      pushFloatingToast(translate("dr.wb.forwardFailed"), { scope: "right", tone: "error" });
    }
    return false;
  }
}
