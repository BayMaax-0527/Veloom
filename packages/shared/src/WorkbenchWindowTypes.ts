import type { PlanReviewStatus } from "./AgentRuntimeTypes.js";
import type { PromptAttachment, SearchLocation } from "./CoreTypes.js";
import type { SurfaceState } from "./surface/SurfaceCatalog.js";
import type { SurfaceOwner } from "./surface/SurfaceStorage.js";
import type { FileEntry } from "./WorkspaceTypes.js";

export const MAX_DETACHED_WORKBENCH_WINDOWS = 4;
export const WORKBENCH_TRANSFER_TTL_MS = 60_000;
export const WORKBENCH_TERMINAL_RING_BUFFER_BYTES = 128 * 1024;
export const WORKBENCH_WINDOW_ARG_FLAG = "--veloom-workbench-window";

export type DetachedWorkbenchWindowId = `det-${string}`;
export type WorkbenchWindowId = "main" | DetachedWorkbenchWindowId;

export function isDetachedWorkbenchWindowId(id: string): id is DetachedWorkbenchWindowId {
  return id.startsWith("det-") && id.length > 4 && /^det-[A-Za-z0-9_-]+$/.test(id);
}

export function isWorkbenchWindowId(id: string): id is WorkbenchWindowId {
  return id === "main" || isDetachedWorkbenchWindowId(id);
}

export type WorkbenchMarkdownEditorMode = "preview" | "rich" | "edit" | "split";
export type WorkbenchArtifactPreviewLang = "html" | "svg" | "veloom-chart" | "veloom-ui" | "veloom-app";
export type WorkbenchOriginKind = "space" | "chat";
export type WorkbenchMainNavTab = "chat" | "space" | "loom" | "other";
export type WorkbenchDockTargetMode = "chat_pane" | "space_file";
export type WorkbenchForwardTargetSessionMode = "current" | "session" | "new_chat";

export interface WorkbenchSessionBrief {
  id: string;
  title: string;
  updatedAt?: number;
}

export interface WorkbenchDockSpaceFileTarget {
  filePath: string;
  projectId: string | null;
  projectRoot: string | null;
  initialMode?: WorkbenchMarkdownEditorMode;
  targetLine?: number;
  location?: SearchLocation;
}

export interface WorkbenchSurfaceLocation {
  owner: SurfaceOwner;
  slot: number;
  quick?: boolean;
}

/**
 * Serializable representation of `RightTabItem` owned by `@veloom/shared` so
 * main-process `WorkbenchWindowHub` and renderer windows share one strict type
 * without any upward import from `packages/ui`.
 */
export type WorkbenchSerializedTab =
  | { id: string; kind: "guide"; title: string }
  | { id: "files"; kind: "files"; title: string }
  | { id: "changes"; kind: "changes"; title: string; initialSubTab?: "git" | "drafts"; subTabSeq?: number }
  | { id: string; kind: "terminal"; title: string; ptySessionId?: string }
  | { id: string; kind: "browser"; title: string; initialUrl: string; currentUrl: string }
  | {
      id: string;
      kind: "preview";
      title: string;
      entry: FileEntry;
      initialMode: WorkbenchMarkdownEditorMode;
      targetLine?: number;
      location?: SearchLocation;
      lineSeq?: number;
      dirty?: boolean;
    }
  | {
      id: string;
      kind: "artifact";
      location?: WorkbenchSurfaceLocation;
      lang: WorkbenchArtifactPreviewLang;
      code: string;
      title: string;
    }
  | {
      id: string;
      kind: "plan_preview";
      reviewId: string;
      sessionId: string;
      title: string;
      summary?: string;
      planMarkdown: string;
      status: PlanReviewStatus;
    }
  | {
      id: string;
      kind: "sidechat";
      sidechatId: string;
      sessionId?: string;
      title: string;
    }
  | {
      id: string;
      kind: "subagent";
      subagentId: string;
      sessionId?: string;
      title: string;
    };

export type WorkbenchTabKind = WorkbenchSerializedTab["kind"];

export interface WorkbenchScreenPoint {
  x: number;
  y: number;
}

export interface WorkbenchBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkbenchTabStripRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkbenchTabItemRect extends WorkbenchTabStripRect {
  tabId: string;
  index?: number;
}

export interface WorkbenchDropZonesPayload {
  windowId: WorkbenchWindowId;
  tabStripRect: WorkbenchTabStripRect | null;
  tabRects: WorkbenchTabItemRect[];
  rightEdgeDockRect?: WorkbenchTabStripRect | null;
}

export type WorkbenchDropTargetMode = "tabstrip" | "edge" | "desktop";

export interface WorkbenchDropTargetState {
  targetWindowId: WorkbenchWindowId | null;
  mode: WorkbenchDropTargetMode;
  insertIndex?: number;
  active: boolean;
  blockedReason?: "cross_project" | null;
  dragId?: string;
  sourceWindowId?: WorkbenchWindowId;
  tabIds?: string[];
  dockToSpaceHint?: boolean;
}

export interface WorkbenchWindowSummary {
  windowId: WorkbenchWindowId;
  projectId: string | null;
  projectRoot?: string | null;
  projectName: string | null;
  title: string;
  tabCount: number;
  activeTabId: string;
  activeTabTitle?: string;
  openFilePaths?: string[];
  focused?: boolean;
  bounds?: WorkbenchBounds;
  originKind?: WorkbenchOriginKind;
  originSessionId?: string | null;
  mainNavTab?: WorkbenchMainNavTab;
  activeSessionId?: string | null;
  activeSessionTitle?: string | null;
}

export interface WorkbenchGroupSnapshot {
  windowId: WorkbenchWindowId;
  projectId: string | null;
  projectRoot: string | null;
  projectName: string | null;
  activeSessionId: string | null;
  activeSessionTitle?: string | null;
  mainNavTab?: WorkbenchMainNavTab;
  originKind?: WorkbenchOriginKind;
  originSessionId?: string | null;
  tabs: WorkbenchSerializedTab[];
  activeTabId: string;
  revision?: number;
}

export type WorkbenchStateUpdateReason =
  "init" | "sync" | "detach" | "merge" | "dock" | "close" | "restore" | "focus" | "open_file";

export interface WorkbenchStateUpdatePayload {
  windowId: WorkbenchWindowId;
  group: WorkbenchGroupSnapshot;
  windows: WorkbenchWindowSummary[];
  dropTarget: WorkbenchDropTargetState | null;
  maxDetachedWindows: number;
  reason?: WorkbenchStateUpdateReason;
  expandMainPane?: boolean;
  collapseMainPane?: boolean;
  recentSessions?: WorkbenchSessionBrief[];
  dockTargetSessionId?: string | null;
  dockToProjectId?: string | null;
  dockSpaceFile?: WorkbenchDockSpaceFileTarget;
  dockIncomingTabs?: WorkbenchSerializedTab[];
  dockActiveTabId?: string;
  dockInsertIndex?: number;
}

export type WorkbenchTransferSnapshot =
  | {
      kind: "terminal";
      ptySessionId: string;
      cwd?: string;
      shell?: string;
      cols?: number;
      rows?: number;
    }
  | {
      kind: "mindmap";
      filePath?: string;
      docJson?: string;
      viewport?: { x: number; y: number; zoom: number };
      selectedNodeIds?: string[];
      undoStack?: string[];
      redoStack?: string[];
    }
  | {
      kind: "text";
      filePath?: string;
      scrollTop?: number;
      cursorPos?: number;
      selectionStart?: number;
      selectionEnd?: number;
      mode?: WorkbenchMarkdownEditorMode;
    }
  | {
      kind: "office";
      filePath?: string;
      sheetName?: string;
      slideIndex?: number;
      pageNumber?: number;
      zoom?: number;
      scrollTop?: number;
    }
  | {
      kind: "browser";
      currentUrl: string;
      history?: string[];
      historyIndex?: number;
      scrollTop?: number;
    }
  | {
      kind: "artifact";
      lang: WorkbenchArtifactPreviewLang;
      code?: string;
      location?: WorkbenchSurfaceLocation;
      surfaceState?: SurfaceState;
      viewMode?: "preview" | "source";
    };

export type WorkbenchTransferSnapshotMap = Record<string, WorkbenchTransferSnapshot>;

export interface WorkbenchSyncMainGroupRequest {
  projectId: string | null;
  projectRoot: string | null;
  projectName: string | null;
  activeSessionId: string | null;
  activeSessionTitle?: string | null;
  mainNavTab?: WorkbenchMainNavTab;
  tabs: WorkbenchSerializedTab[];
  activeTabId: string;
}

export interface WorkbenchDetachRequest {
  sourceWindowId: WorkbenchWindowId;
  tabIds: string[];
  activeTabId?: string;
  bounds?: Partial<WorkbenchBounds>;
  cursorScreenPoint?: WorkbenchScreenPoint;
  transferSnapshots?: WorkbenchTransferSnapshotMap;
  originKind?: WorkbenchOriginKind;
  originSessionId?: string | null;
}

export interface WorkbenchDetachResult {
  ok: boolean;
  windowId?: WorkbenchWindowId;
  state?: WorkbenchStateUpdatePayload;
  errorCode?:
    | "max_windows_reached"
    | "no_detachable_tabs"
    | "source_not_found"
    | "browser_bridge_active"
    | "invalid_request";
  error?: string;
}

export interface WorkbenchMergeRequest {
  sourceWindowId: WorkbenchWindowId;
  targetWindowId: WorkbenchWindowId;
  tabIds: string[];
  insertIndex?: number;
  activateTabId?: string;
  transferSnapshots?: WorkbenchTransferSnapshotMap;
}

export interface WorkbenchMergeResult {
  ok: boolean;
  targetWindowId?: WorkbenchWindowId;
  closedSourceWindow?: boolean;
  state?: WorkbenchStateUpdatePayload;
  errorCode?: "source_not_found" | "target_not_found" | "no_tabs" | "same_window" | "invalid_request";
  error?: string;
}

export interface WorkbenchDockRequest {
  windowId: WorkbenchWindowId;
  insertIndex?: number;
  transferSnapshots?: WorkbenchTransferSnapshotMap;
  dockMode?: WorkbenchDockTargetMode;
  targetSessionId?: string | null;
  allowProjectSwitch?: boolean;
  spaceFilePath?: string;
}

export interface WorkbenchDockResult {
  ok: boolean;
  mergedTabIds?: string[];
  dockedMode?: WorkbenchDockTargetMode;
  state?: WorkbenchStateUpdatePayload;
  errorCode?: "cross_project" | "not_found" | "invalid_request";
  sourceProjectId?: string | null;
  sourceProjectName?: string | null;
  targetProjectName?: string | null;
  error?: string;
}

export interface WorkbenchCloseEmptyWindowRequest {
  windowId: WorkbenchWindowId;
}

export interface WorkbenchToggleMaximizeWindowRequest {
  windowId: WorkbenchWindowId;
}

export type WorkbenchWindowCommand = "close_active_tab" | "new_tab" | "close_window";

export interface WorkbenchWindowCommandPayload {
  windowId: DetachedWorkbenchWindowId;
  command: WorkbenchWindowCommand;
}

export interface WorkbenchOpenFileInDetachedWindowRequest {
  projectId?: string | null;
  projectRoot: string;
  projectName?: string | null;
  entry: FileEntry;
  initialMode?: WorkbenchMarkdownEditorMode;
  targetLine?: number;
  location?: SearchLocation;
  sessionId?: string | null;
  originKind?: WorkbenchOriginKind;
  originSessionId?: string | null;
  bounds?: Partial<WorkbenchBounds>;
  transferSnapshots?: WorkbenchTransferSnapshotMap;
  forceNewWindow?: boolean;
}

export interface WorkbenchOpenFileInDetachedWindowResult {
  ok: boolean;
  windowId?: DetachedWorkbenchWindowId;
  tabId?: string;
  reusedExisting?: boolean;
  mergedIntoActiveWindow?: boolean;
  removedFromMain?: boolean;
  state?: WorkbenchStateUpdatePayload;
  errorCode?: "invalid_request" | "directory_not_supported" | "project_not_found" | "cross_project_cap";
  error?: string;
}

export interface WorkbenchFindDetachedFileRequest {
  projectId?: string | null;
  projectRoot?: string | null;
  filePath: string;
  focusIfFound?: boolean;
  targetLine?: number;
  location?: SearchLocation;
}

export interface WorkbenchFindDetachedFileResult {
  found: boolean;
  windowId?: DetachedWorkbenchWindowId;
  tabId?: string;
  projectId?: string | null;
  projectRoot?: string | null;
}

export interface WorkbenchConsumeTransferResult {
  ok: boolean;
  snapshot: WorkbenchTransferSnapshot | null;
}

export interface WorkbenchMoveWindowRequest {
  windowId: WorkbenchWindowId;
  x: number;
  y: number;
  width?: number;
  height?: number;
}

export type WorkbenchDragMode = "tab" | "pane" | "window";

export interface WorkbenchDragStartRequest {
  sourceWindowId: WorkbenchWindowId;
  mode: WorkbenchDragMode;
  tabIds: string[];
  label: string;
  iconKind?: WorkbenchTabKind | string;
  cursorScreenPoint?: WorkbenchScreenPoint;
  windowOffset?: WorkbenchScreenPoint;
  previewRect?: WorkbenchTabStripRect;
}

export interface WorkbenchDragStartResult {
  ok: boolean;
  dragId?: string;
  dropTarget?: WorkbenchDropTargetState | null;
  error?: string;
}

export interface WorkbenchDragMoveRequest {
  sourceWindowId: WorkbenchWindowId;
  cursorScreenPoint?: WorkbenchScreenPoint;
}

export interface WorkbenchDragMoveResult {
  ok: boolean;
  dropTarget: WorkbenchDropTargetState | null;
}

export interface WorkbenchDragEndRequest {
  sourceWindowId: WorkbenchWindowId;
  cancelled?: boolean;
  cursorScreenPoint?: WorkbenchScreenPoint;
  transferSnapshots?: WorkbenchTransferSnapshotMap;
}

export interface WorkbenchDragEndResult {
  ok: boolean;
  action: "cancelled" | "merged" | "docked" | "detached" | "moved" | "noop";
  targetWindowId?: WorkbenchWindowId;
  errorCode?: "max_windows_reached" | "no_active_drag" | "invalid_request";
  error?: string;
}

export type WorkbenchForwardToChatAction =
  | {
      type: "send_selection";
      text: string;
      sourceLabel?: string;
      filePath?: string;
      relativePath?: string;
      lineRange?: [number, number];
      autoSend?: boolean;
    }
  | {
      type: "attach_file";
      filePath: string;
      relativePath?: string;
      name?: string;
      attachment?: PromptAttachment;
      prefillText?: string;
    }
  | {
      type: "insert_sidechat_reply";
      sidechatId: string;
      text: string;
      sessionId?: string;
      autoSend?: boolean;
    }
  | {
      type: "open_session";
      sessionId: string;
      messageId?: string;
      focusComposer?: boolean;
    };

export interface WorkbenchForwardToChatPayload {
  sourceWindowId: WorkbenchWindowId;
  projectId: string | null;
  projectRoot?: string | null;
  projectName: string | null;
  sessionId?: string | null;
  targetSessionMode?: WorkbenchForwardTargetSessionMode;
  targetSessionTitle?: string | null;
  focusMainWindow?: boolean;
  action: WorkbenchForwardToChatAction;
}

export interface WorkbenchPersistedDetachedWindow {
  windowId: DetachedWorkbenchWindowId;
  projectId: string | null;
  projectRoot: string | null;
  projectName: string | null;
  activeSessionId: string | null;
  originKind?: WorkbenchOriginKind;
  originSessionId?: string | null;
  bounds: WorkbenchBounds;
  tabs: WorkbenchSerializedTab[];
  activeTabId: string;
}

export interface WorkbenchPersistedWindowLayout {
  version: 1;
  updatedAt: string;
  windows: WorkbenchPersistedDetachedWindow[];
}

export interface WorkbenchRestoreLayoutResult {
  ok: boolean;
  restoredWindowIds: WorkbenchWindowId[];
  skippedCount: number;
  error?: string;
}

export interface TerminalAttachResult {
  ok: boolean;
  id: string;
  bufferedOutput: string;
  alive: boolean;
  cwd?: string;
  shell?: string;
  exitCode?: number;
  error?: string;
}

export interface WorkbenchWindowApi {
  getState: (windowId?: WorkbenchWindowId) => Promise<WorkbenchStateUpdatePayload>;
  syncMainGroup: (snapshot: WorkbenchSyncMainGroupRequest) => Promise<WorkbenchStateUpdatePayload>;
  detachTabs: (request: WorkbenchDetachRequest) => Promise<WorkbenchDetachResult>;
  mergeTabs: (request: WorkbenchMergeRequest) => Promise<WorkbenchMergeResult>;
  dockWindow: (request: WorkbenchDockRequest) => Promise<WorkbenchDockResult>;
  closeEmptyWindow: (request: WorkbenchCloseEmptyWindowRequest) => Promise<{ ok: boolean; closed: boolean }>;
  openFileInDetachedWindow?: (
    request: WorkbenchOpenFileInDetachedWindowRequest
  ) => Promise<WorkbenchOpenFileInDetachedWindowResult>;
  findDetachedFile?: (request: WorkbenchFindDetachedFileRequest) => Promise<WorkbenchFindDetachedFileResult>;
  consumeTransfer: (tabId: string) => Promise<WorkbenchConsumeTransferResult>;
  forwardToMainChat: (payload: WorkbenchForwardToChatPayload) => Promise<{ ok: boolean; error?: string }>;
  reportDropZones: (payload: WorkbenchDropZonesPayload) => Promise<{ ok: boolean }>;
  dragStart: (request: WorkbenchDragStartRequest) => Promise<WorkbenchDragStartResult>;
  dragMove: (request: WorkbenchDragMoveRequest) => Promise<WorkbenchDragMoveResult>;
  dragEnd: (request: WorkbenchDragEndRequest) => Promise<WorkbenchDragEndResult>;
  moveWindow: (request: WorkbenchMoveWindowRequest) => Promise<{ ok: boolean; bounds?: WorkbenchBounds }>;
  toggleMaximizeWindow?: (
    request: WorkbenchToggleMaximizeWindowRequest
  ) => Promise<{ ok: boolean; maximized: boolean }>;
  requestCloseWindow?: (request: WorkbenchCloseEmptyWindowRequest) => Promise<{ ok: boolean }>;
  restoreLayout: (layout?: WorkbenchPersistedWindowLayout) => Promise<WorkbenchRestoreLayoutResult>;
  listWindows: () => Promise<WorkbenchWindowSummary[]>;
  onStateUpdated: (listener: (payload: WorkbenchStateUpdatePayload) => void) => () => void;
  onDropTargetUpdated: (listener: (state: WorkbenchDropTargetState) => void) => () => void;
  onForwardedToMainChat: (listener: (payload: WorkbenchForwardToChatPayload) => void) => () => void;
  onWindowCommand?: (listener: (payload: WorkbenchWindowCommandPayload) => void) => () => void;
}

/**
 * Canonical i18n keys for Detachable Workbench Multi-Window UI & desktop hub copy.
 * All entries live in `packages/shared/src/i18n/{zh,en}/DeliveryRight.ts`.
 */
export const WORKBENCH_WINDOW_I18N_KEYS = {
  popOutPane: "dr.wb.popOutPane",
  popOutPaneTooltip: "dr.wb.popOutPaneTooltip",
  popOutTab: "dr.wb.popOutTab",
  noDetachableTabs: "dr.wb.noDetachableTabs",
  dockToMain: "dr.wb.dockToMain",
  dockToMainTooltip: "dr.wb.dockToMainTooltip",
  mergeTabToMain: "dr.wb.mergeTabToMain",
  dockDragHandle: "dr.wb.dockDragHandle",
  tabContextMenuAria: "dr.wb.tabContextMenuAria",
  moveToWindow: "dr.wb.moveToWindow",
  mainWindowLabel: "dr.wb.mainWindowLabel",
  detachedWindowItem: "dr.wb.detachedWindowItem",
  detachedWindowItemCount: "dr.wb.detachedWindowItemCount",
  closeTab: "dr.wb.closeTab",
  dragGhostMerge: "dr.wb.dragGhostMerge",
  dragGhostDockMain: "dr.wb.dragGhostDockMain",
  dragGhostNewWindow: "dr.wb.dragGhostNewWindow",
  dragGhostMoveWindow: "dr.wb.dragGhostMoveWindow",
  dragGhostLimitReached: "dr.wb.dragGhostLimitReached",
  dragGhostCrossProject: "dr.wb.dragGhostCrossProject",
  dragPaneLabel: "dr.wb.dragPaneLabel",
  edgeDockHint: "dr.wb.edgeDockHint",
  tabStripDropAria: "dr.wb.tabStripDropAria",
  crossProjectTitle: "dr.wb.crossProjectTitle",
  crossProjectDesc: "dr.wb.crossProjectDesc",
  crossProjectSwitchAndSend: "dr.wb.crossProjectSwitchAndSend",
  crossProjectSendAnyway: "dr.wb.crossProjectSendAnyway",
  forwardedToMain: "dr.wb.forwardedToMain",
  forwardFailed: "dr.wb.forwardFailed",
  dirtyTransferTitle: "dr.wb.dirtyTransferTitle",
  dirtyTransferDesc: "dr.wb.dirtyTransferDesc",
  dirtyTransferSaveAndMove: "dr.wb.dirtyTransferSaveAndMove",
  dirtyTransferDiscardAndMove: "dr.wb.dirtyTransferDiscardAndMove",
  dirtyCloseTitle: "dr.wb.dirtyCloseTitle",
  dirtyCloseDesc: "dr.wb.dirtyCloseDesc",
  dirtyCloseDiscard: "dr.wb.dirtyCloseDiscard",
  browserBridgeActiveTitle: "dr.wb.browserBridgeActiveTitle",
  browserBridgeActiveDesc: "dr.wb.browserBridgeActiveDesc",
  browserBridgeStopAndMove: "dr.wb.browserBridgeStopAndMove",
  maxWindowsReached: "dr.wb.maxWindowsReached",
  detachFailed: "dr.wb.detachFailed",
  mergeFailed: "dr.wb.mergeFailed",
  dockFailed: "dr.wb.dockFailed",
  windowTitle: "dr.wb.windowTitle",
  windowTitleWithProject: "dr.wb.windowTitleWithProject",
  projectBadgeAria: "dr.wb.projectBadgeAria",
  noProjectBadge: "dr.wb.noProjectBadge",
  detachedToolbarAria: "dr.wb.detachedToolbarAria",
  terminalReattached: "dr.wb.terminalReattached",
  terminalAttachFailed: "dr.wb.terminalAttachFailed",
  backToSpace: "dr.wb.backToSpace",
  backToSpaceTooltip: "dr.wb.backToSpaceTooltip",
  moveToChatPane: "dr.wb.moveToChatPane",
  moveToChatPaneTooltip: "dr.wb.moveToChatPaneTooltip",
  openCurrentFileInSpace: "dr.wb.openCurrentFileInSpace",
  dockMenuAria: "dr.wb.dockMenuAria",
  dockToNewChat: "dr.wb.dockToNewChat",
  dockToTargetChat: "dr.wb.dockToTargetChat",
  newChatLabel: "dr.wb.newChatLabel",
  currentChatLabel: "dr.wb.currentChatLabel",
  sendToTarget: "dr.wb.sendToTarget",
  sentToTarget: "dr.wb.sentToTarget",
  chooseTargetChat: "dr.wb.chooseTargetChat",
  chooseTargetChatAria: "dr.wb.chooseTargetChatAria",
  recentChatsHeading: "dr.wb.recentChatsHeading",
  noRecentChats: "dr.wb.noRecentChats",
  dragGhostDockSpace: "dr.wb.dragGhostDockSpace",
  dragGhostDockChat: "dr.wb.dragGhostDockChat",
  dragGhostDockTargetChat: "dr.wb.dragGhostDockTargetChat",
  crossProjectDockTitle: "dr.wb.crossProjectDockTitle",
  crossProjectDockDesc: "dr.wb.crossProjectDockDesc",
  crossProjectDockConfirm: "dr.wb.crossProjectDockConfirm",
} as const;
