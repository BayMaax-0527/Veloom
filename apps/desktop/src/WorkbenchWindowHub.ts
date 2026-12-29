import { randomUUID } from "node:crypto";
import type { VeloomPushChannel, VeloomPushEventMap } from "@veloom/shared/IpcContract.js";
import {
  type DetachedWorkbenchWindowId,
  isDetachedWorkbenchWindowId,
  MAX_DETACHED_WORKBENCH_WINDOWS,
  WORKBENCH_TRANSFER_TTL_MS,
  WORKBENCH_WINDOW_I18N_KEYS,
  type WorkbenchBounds,
  type WorkbenchCloseEmptyWindowRequest,
  type WorkbenchConsumeTransferResult,
  type WorkbenchDetachRequest,
  type WorkbenchDetachResult,
  type WorkbenchDockResult,
  type WorkbenchDragEndRequest,
  type WorkbenchDragEndResult,
  type WorkbenchDragMoveRequest,
  type WorkbenchDragMoveResult,
  type WorkbenchDragStartRequest,
  type WorkbenchDragStartResult,
  type WorkbenchDropTargetState,
  type WorkbenchDropZonesPayload,
  type WorkbenchFindDetachedFileRequest,
  type WorkbenchFindDetachedFileResult,
  type WorkbenchForwardToChatPayload,
  type WorkbenchGroupSnapshot,
  type WorkbenchMergeRequest,
  type WorkbenchMergeResult,
  type WorkbenchMoveWindowRequest,
  type WorkbenchOpenFileInDetachedWindowRequest,
  type WorkbenchOpenFileInDetachedWindowResult,
  type WorkbenchOriginKind,
  type WorkbenchPersistedWindowLayout,
  type WorkbenchRestoreLayoutResult,
  type WorkbenchScreenPoint,
  type WorkbenchStateUpdatePayload,
  type WorkbenchStateUpdateReason,
  type WorkbenchSyncMainGroupRequest,
  type WorkbenchTransferSnapshotMap,
  type WorkbenchWindowId,
  type WorkbenchWindowSummary,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import type { MainRuntime } from "./MainRuntime.js";
import { releaseWindowFileWatchers } from "./MainRuntimeWorkspace.js";
import { isWindowMainFrame } from "./SecureIpc.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { veloomLogger } from "./VeloomLogger.js";
import {
  canFlushDetachedWindowRenderer,
  executeDetachedWindowUserClose,
  hasCrossProjectTabConflict,
} from "./WorkbenchCloseGuard.js";
import {
  type DetachedFileOpsHost,
  executeFindDetachedFile,
  executeOpenFileInDetachedWindow,
} from "./WorkbenchDetachedFileOps.js";
import {
  executeDockWindowToMain,
  isSinglePreviewTabForSpaceDock,
  listRecentProjectSessions,
  resolveSessionTitleFromDb,
  type WorkbenchDockOptions,
} from "./WorkbenchDockRouting.js";
import {
  createElectronDisplayResolver,
  type DisplayWorkAreaResolver,
  resolveSafeWindowBounds,
  tWorkbench,
  WorkbenchDragCoordinator,
} from "./WorkbenchDragCoordinator.js";
import {
  executeWorkbenchDragEnd,
  executeWorkbenchDragMove,
  executeWorkbenchDragStart,
  executeWorkbenchMoveWindow,
  executeWorkbenchRestoreLayout,
  executeWorkbenchToggleMaximize,
  safeSetDetachedWindowOpacity,
  type WorkbenchHubDragLayoutHost,
} from "./WorkbenchWindowDragOps.js";
import {
  boundsEqual,
  buildGroupFromSyncRequest,
  buildWorkbenchDropZoneCandidates,
  buildWorkbenchStatePayload,
  buildWorkbenchWindowSummaries,
  type DetachedWindowRecord,
  extractMovableTabs,
  focusBrowserWindowSafe,
  isDetachableWorkbenchTab,
  isHeadlessSmokeEnv,
  isRuntimeDarkTheme,
  isWholeDetachedWindowTabSet,
  mergeTabsDeduplicated,
  pickNextActiveTabId,
  pickPreferredTabId,
  readElectronCursorScreenPoint,
  resolveHubHostAdapter,
  resolveSourceFallbackBounds,
  resolveWorkbenchWindowTitle,
  stripUnownedTerminalTabs,
  transferTerminalTabsOwnership,
  type WorkbenchStatePayloadExtras,
  WorkbenchTransferCache,
  type WorkbenchWindowHostAdapter,
} from "./WorkbenchWindowFactory.js";

export type { WorkbenchWindowHostAdapter };

export class WorkbenchWindowHub {
  private readonly rt: MainRuntime;
  private readonly hostAdapter: WorkbenchWindowHostAdapter;
  private readonly dragCoordinator: WorkbenchDragCoordinator;
  private readonly transferCache: WorkbenchTransferCache;
  private readonly detached = new Map<DetachedWorkbenchWindowId, DetachedWindowRecord>();
  private readonly closingDetachedWindows = new Set<DetachedWorkbenchWindowId>();
  private readonly boundsBroadcastTimers = new Map<
    DetachedWorkbenchWindowId,
    ReturnType<typeof setTimeout>
  >();
  private readonly trackedMainWindows = new WeakSet<BrowserWindow>();
  private readonly maxDetachedWindows: number;
  private focusOrder: WorkbenchWindowId[] = ["main"];
  private revision = 0;
  private disposed = false;

  private mainGroup: WorkbenchGroupSnapshot = {
    windowId: "main",
    projectId: null,
    projectRoot: null,
    projectName: null,
    activeSessionId: null,
    tabs: [],
    activeTabId: "",
    revision: 0,
  };

  constructor(rt: MainRuntime, hostAdapter?: Partial<WorkbenchWindowHostAdapter>) {
    this.rt = rt;
    this.maxDetachedWindows = hostAdapter?.maxDetachedWindows ?? MAX_DETACHED_WORKBENCH_WINDOWS;
    this.transferCache = new WorkbenchTransferCache({
      now: hostAdapter?.now,
      ttlMs: hostAdapter?.transferTtlMs ?? WORKBENCH_TRANSFER_TTL_MS,
    });
    this.hostAdapter = resolveHubHostAdapter({
      rt: this.rt,
      maxDetachedWindows: this.maxDetachedWindows,
      overrides: hostAdapter,
      detached: this.detached,
      isHeadless: () => this.isHeadless(),
      isDarkTheme: () => this.isDarkTheme(),
      pushToWindow: (win, channel, payload) => this.pushToWindow(win, channel, payload),
    });
    this.dragCoordinator = new WorkbenchDragCoordinator({
      createGhostOverlay: this.hostAdapter.createGhostOverlay,
    });
  }

  private bumpRevision(): number {
    this.revision += 1;
    return this.revision;
  }

  private isDarkTheme(): boolean {
    return this.hostAdapter.isDarkTheme ? this.hostAdapter.isDarkTheme() : isRuntimeDarkTheme(this.rt);
  }

  private isHeadless(): boolean {
    return this.hostAdapter.isHeadless ? this.hostAdapter.isHeadless() : isHeadlessSmokeEnv();
  }

  private getDisplayResolver(): DisplayWorkAreaResolver {
    return this.hostAdapter.getDisplayResolver?.() ?? createElectronDisplayResolver();
  }

  private readCursorScreenPoint(override?: WorkbenchScreenPoint): WorkbenchScreenPoint {
    if (override && Number.isFinite(override.x) && Number.isFinite(override.y)) {
      return { x: Math.round(override.x), y: Math.round(override.y) };
    }
    return this.hostAdapter.getCursorScreenPoint?.() ?? readElectronCursorScreenPoint();
  }

  private pushToWindow<C extends VeloomPushChannel>(
    win: BrowserWindow | null | undefined,
    channel: C,
    payload: VeloomPushEventMap[C]
  ): boolean {
    return this.hostAdapter.sendPushEvent
      ? this.hostAdapter.sendPushEvent(win, channel, payload)
      : sendTypedRendererEvent(win, channel, payload);
  }

  private trackMainWindowFocus(): void {
    const win = this.rt.mainWindow;
    if (!win || win.isDestroyed?.() || this.trackedMainWindows.has(win)) return;
    this.trackedMainWindows.add(win);
    win.on?.("focus", () => this.markWindowFocused("main"));
  }

  isWindowMainFrame(event: IpcMainInvokeEvent): boolean {
    return this.resolveWindowIdForEvent(event) !== null;
  }

  resolveWindowIdForEvent(event: IpcMainInvokeEvent): DetachedWorkbenchWindowId | null {
    for (const [windowId, record] of this.detached.entries()) {
      if (record.win && isWindowMainFrame(this.rt, record.win, event)) return windowId;
    }
    return null;
  }

  hasActiveDetachedWindows(): boolean {
    return this.detached.size > 0;
  }

  getDetachedWindowIds(): DetachedWorkbenchWindowId[] {
    return Array.from(this.detached.keys());
  }

  getDetachedBrowserWindows(targetWindowIds?: readonly WorkbenchWindowId[]): BrowserWindow[] {
    const filter = targetWindowIds ? new Set(targetWindowIds) : null;
    const out: BrowserWindow[] = [];
    for (const [windowId, record] of this.detached.entries()) {
      if (filter && !filter.has(windowId)) continue;
      if (record.win && !record.win.isDestroyed?.()) out.push(record.win);
    }
    return out;
  }

  markWindowFocused(windowId: WorkbenchWindowId): void {
    this.focusOrder = [windowId, ...this.focusOrder.filter((id) => id !== windowId)];
  }

  listWindows(): WorkbenchWindowSummary[] {
    return buildWorkbenchWindowSummaries({
      mainWindow: this.rt.mainWindow,
      mainGroup: this.mainGroup,
      detached: this.detached,
    });
  }

  private buildStatePayload(
    windowId: WorkbenchWindowId,
    reason?: WorkbenchStateUpdateReason,
    extras?: WorkbenchStatePayloadExtras
  ): WorkbenchStateUpdatePayload {
    const recentSessions = isDetachedWorkbenchWindowId(windowId)
      ? listRecentProjectSessions(this.rt, this.detached.get(windowId)?.group.projectId ?? null)
      : undefined;
    return buildWorkbenchStatePayload({
      windowId,
      mainGroup: this.mainGroup,
      detached: this.detached,
      windows: this.listWindows(),
      dropTarget: this.dragCoordinator.getLastDropTarget(),
      maxDetachedWindows: this.maxDetachedWindows,
      revision: this.revision,
      reason,
      recentSessions,
      extras,
    });
  }

  private broadcastStateUpdate(
    reason: WorkbenchStateUpdateReason,
    options?: { excludeWindowId?: WorkbenchWindowId; expandMainPane?: boolean; collapseMainPane?: boolean }
  ): void {
    if (options?.excludeWindowId !== "main") {
      this.pushToWindow(
        this.rt.mainWindow,
        "veloom:workbench:stateUpdated",
        this.buildStatePayload("main", reason, {
          expandMainPane: options?.expandMainPane,
          collapseMainPane: options?.collapseMainPane,
        })
      );
    }
    for (const [windowId, record] of this.detached.entries()) {
      if (options?.excludeWindowId === windowId) continue;
      this.pushToWindow(
        record.win,
        "veloom:workbench:stateUpdated",
        this.buildStatePayload(windowId, reason)
      );
    }
  }

  private broadcastDropTarget(state: WorkbenchDropTargetState): void {
    this.pushToWindow(this.rt.mainWindow, "veloom:workbench:dropTargetUpdated", state);
    for (const record of this.detached.values()) {
      this.pushToWindow(record.win, "veloom:workbench:dropTargetUpdated", state);
    }
  }

  getState(windowId: WorkbenchWindowId = "main"): WorkbenchStateUpdatePayload {
    this.trackMainWindowFocus();
    return this.buildStatePayload(windowId, "init");
  }

  syncMainGroup(snapshot: WorkbenchSyncMainGroupRequest): WorkbenchStateUpdatePayload {
    this.trackMainWindowFocus();
    const resolvedTitle =
      snapshot.activeSessionTitle !== undefined
        ? snapshot.activeSessionTitle
        : snapshot.activeSessionId
          ? resolveSessionTitleFromDb(this.rt, snapshot.projectId, snapshot.activeSessionId)
          : null;
    const enrichedSnapshot: WorkbenchSyncMainGroupRequest =
      resolvedTitle !== undefined ? { ...snapshot, activeSessionTitle: resolvedTitle } : snapshot;
    const prevKey = `${this.mainGroup.projectId}|${this.mainGroup.projectRoot}|${this.mainGroup.projectName}|${this.mainGroup.tabs.length}|${this.mainGroup.activeTabId}|${this.mainGroup.mainNavTab ?? ""}|${this.mainGroup.activeSessionId ?? ""}|${this.mainGroup.activeSessionTitle ?? ""}`;
    this.mainGroup = buildGroupFromSyncRequest("main", enrichedSnapshot, this.bumpRevision());
    const nextKey = `${this.mainGroup.projectId}|${this.mainGroup.projectRoot}|${this.mainGroup.projectName}|${this.mainGroup.tabs.length}|${this.mainGroup.activeTabId}|${this.mainGroup.mainNavTab ?? ""}|${this.mainGroup.activeSessionId ?? ""}|${this.mainGroup.activeSessionTitle ?? ""}`;
    if (prevKey !== nextKey && this.detached.size > 0) {
      this.broadcastStateUpdate("sync", { excludeWindowId: "main" });
    }
    return this.buildStatePayload("main", "sync");
  }

  syncDetachedGroup(
    windowId: DetachedWorkbenchWindowId,
    snapshot: WorkbenchSyncMainGroupRequest
  ): WorkbenchStateUpdatePayload {
    const record = this.detached.get(windowId);
    if (!record) return this.buildStatePayload(windowId, "sync");
    // Pin projectId/projectRoot and origin metadata to the Hub's authoritative binding so a
    // detached renderer cannot clear or swap its project/origin to bypass routing guards.
    const nextGroup = buildGroupFromSyncRequest(
      windowId,
      {
        ...snapshot,
        projectId: record.group.projectId,
        projectRoot: record.group.projectRoot,
        projectName: snapshot.projectName ?? record.group.projectName,
      },
      this.bumpRevision()
    );
    if (record.group.originKind !== undefined) nextGroup.originKind = record.group.originKind;
    if (record.group.originSessionId !== undefined) nextGroup.originSessionId = record.group.originSessionId;
    stripUnownedTerminalTabs(this.rt, nextGroup.tabs, windowId);
    record.group = nextGroup;
    if (record.win && !record.win.isDestroyed?.()) {
      try {
        record.win.setTitle?.(resolveWorkbenchWindowTitle(record.group.projectName));
      } catch {
        // ignore
      }
    }
    this.broadcastStateUpdate("sync", { excludeWindowId: windowId });
    return this.buildStatePayload(windowId, "sync");
  }

  storeTransferSnapshots(map?: WorkbenchTransferSnapshotMap, targetWindowId?: WorkbenchWindowId): void {
    this.transferCache.store(map, targetWindowId);
  }

  consumeTransferSnapshot(
    tabId: string,
    consumerWindowId?: WorkbenchWindowId
  ): WorkbenchConsumeTransferResult {
    return this.transferCache.consume(tabId, consumerWindowId);
  }

  pruneExpiredTransferSnapshots(): number {
    return this.transferCache.pruneExpired();
  }

  private getGroup(windowId: WorkbenchWindowId): WorkbenchGroupSnapshot | null {
    return windowId === "main" ? this.mainGroup : (this.detached.get(windowId)?.group ?? null);
  }

  private spawnDetachedWindow(params: {
    windowId: DetachedWorkbenchWindowId;
    group: WorkbenchGroupSnapshot;
    bounds: WorkbenchBounds;
  }): DetachedWindowRecord {
    const record: DetachedWindowRecord = {
      windowId: params.windowId,
      win: null,
      group: params.group,
      bounds: { ...params.bounds },
      allowDestroy: false,
    };
    this.detached.set(params.windowId, record);
    this.markWindowFocused(params.windowId);
    record.win = this.hostAdapter.createDetachedWindow({
      windowId: params.windowId,
      bounds: record.bounds,
      title: resolveWorkbenchWindowTitle(record.group.projectName),
      onUserCloseAttempt: () => {
        void this.handleUserCloseDetachedWindow(params.windowId);
      },
      onClosed: () => this.handleDetachedWindowClosed(params.windowId),
      onFocused: () => {
        this.markWindowFocused(params.windowId);
        const latest = this.detached.get(params.windowId);
        if (latest?.win && !latest.win.isDestroyed?.()) {
          this.pushToWindow(
            latest.win,
            "veloom:workbench:stateUpdated",
            this.buildStatePayload(params.windowId, "focus")
          );
        }
      },
      onBoundsChanged: (nextBounds) => this.handleDetachedWindowBoundsChanged(params.windowId, nextBounds),
      onReadyToSync: () => {
        const latest = this.detached.get(params.windowId);
        if (!latest?.win || latest.win.isDestroyed?.()) return;
        this.pushToWindow(
          latest.win,
          "veloom:workbench:stateUpdated",
          this.buildStatePayload(params.windowId, "init")
        );
      },
      onNavigationReset: () => {
        safeSetDetachedWindowOpacity(this.detached.get(params.windowId), 1);
        const cancelledDrag = this.dragCoordinator.cancelDrag(params.windowId);
        if (cancelledDrag) {
          this.broadcastDropTarget({
            targetWindowId: null,
            mode: "desktop",
            active: false,
            dragId: cancelledDrag.dragId,
            sourceWindowId: cancelledDrag.sourceWindowId,
          });
        }
      },
      onCrashCleanup: () => this.handleDetachedWindowClosed(params.windowId),
    });
    return record;
  }

  private clearBoundsBroadcastTimer(windowId: DetachedWorkbenchWindowId): void {
    const timer = this.boundsBroadcastTimers.get(windowId);
    if (timer) {
      clearTimeout(timer);
      this.boundsBroadcastTimers.delete(windowId);
    }
  }

  private handleDetachedWindowBoundsChanged(
    windowId: DetachedWorkbenchWindowId,
    nextBounds: WorkbenchBounds
  ): void {
    const record = this.detached.get(windowId);
    if (!record || boundsEqual(record.bounds, nextBounds)) return;
    record.bounds = { ...nextBounds };
    this.broadcastStateUpdate("sync", { excludeWindowId: windowId });
  }

  private scheduleMoveBoundsBroadcast(windowId: DetachedWorkbenchWindowId): void {
    this.clearBoundsBroadcastTimer(windowId);
    const timer = setTimeout(() => {
      this.boundsBroadcastTimers.delete(windowId);
      if (!this.disposed && this.detached.has(windowId)) {
        this.broadcastStateUpdate("sync", { excludeWindowId: windowId });
      }
    }, 220);
    timer.unref?.();
    this.boundsBroadcastTimers.set(windowId, timer);
  }

  private async handleUserCloseDetachedWindow(windowId: DetachedWorkbenchWindowId): Promise<void> {
    if (this.closingDetachedWindows.has(windowId)) return;
    const record = this.detached.get(windowId);
    if (!record) return;

    const closeWindow = () => {
      this.destroyDetachedWindow(windowId);
      this.broadcastStateUpdate("close");
    };

    const win = record.win;
    if (!win || !canFlushDetachedWindowRenderer(win)) {
      closeWindow();
      return;
    }

    this.closingDetachedWindows.add(windowId);
    try {
      await executeDetachedWindowUserClose({
        windowId,
        win,
        getRecord: () => this.detached.get(windowId),
        isAborted: () => this.disposed || this.rt.isQuitting,
        hostAdapter: this.hostAdapter,
        forceDestroyWindow: closeWindow,
      });
    } finally {
      this.closingDetachedWindows.delete(windowId);
    }
  }

  private cleanupWindowTracking(windowId: DetachedWorkbenchWindowId): void {
    this.clearBoundsBroadcastTimer(windowId);
    this.closingDetachedWindows.delete(windowId);
    this.transferCache.clearForWindow(windowId);
    this.focusOrder = this.focusOrder.filter((id) => id !== windowId);
    this.dragCoordinator.removeWindowDropZones(windowId);
    const cancelledDrag = this.dragCoordinator.cancelDrag(windowId);
    if (cancelledDrag) {
      this.broadcastDropTarget({
        targetWindowId: null,
        mode: "desktop",
        active: false,
        dragId: cancelledDrag.dragId,
        sourceWindowId: cancelledDrag.sourceWindowId,
      });
    }
    releaseWindowFileWatchers(this.rt, windowId);
  }

  private handleDetachedWindowClosed(windowId: DetachedWorkbenchWindowId): void {
    const existed = this.detached.delete(windowId);
    this.cleanupWindowTracking(windowId);
    this.rt.terminalManager?.disposeByOwner?.(windowId);
    if (existed && !this.disposed && !this.rt.isQuitting) this.broadcastStateUpdate("close");
  }

  private destroyDetachedWindow(windowId: DetachedWorkbenchWindowId): boolean {
    const record = this.detached.get(windowId);
    if (!record) return false;
    safeSetDetachedWindowOpacity(record, 1);
    record.allowDestroy = true;
    this.detached.delete(windowId);
    this.cleanupWindowTracking(windowId);
    const win = record.win;
    record.win = null;
    if (win && !win.isDestroyed?.()) {
      try {
        win.destroy();
      } catch (error) {
        veloomLogger.warn("workbench-hub", "销毁独立工作台窗口失败", { windowId, error });
      }
    }
    this.rt.terminalManager?.disposeByOwner?.(windowId);
    return true;
  }

  detachTabs(request: WorkbenchDetachRequest): WorkbenchDetachResult {
    this.trackMainWindowFocus();
    const sourceGroup = this.getGroup(request.sourceWindowId);
    if (!sourceGroup) {
      return { ok: false, errorCode: "source_not_found", error: "Source workbench window not found" };
    }
    if (this.detached.size >= this.maxDetachedWindows) {
      return {
        ok: false,
        errorCode: "max_windows_reached",
        error: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.maxWindowsReached, { max: this.maxDetachedWindows }),
      };
    }

    const { movedTabs, remainingTabs, firstRemovedIdx } = extractMovableTabs(
      sourceGroup.tabs,
      new Set(request.tabIds)
    );
    if (movedTabs.length === 0) {
      return {
        ok: false,
        errorCode: "no_detachable_tabs",
        error: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.noDetachableTabs),
      };
    }

    const newWindowId: DetachedWorkbenchWindowId = `det-${randomUUID().slice(0, 10)}`;
    this.transferCache.store(request.transferSnapshots, newWindowId);
    const safeBounds = resolveSafeWindowBounds({
      requestedBounds: request.bounds,
      cursorScreenPoint: request.cursorScreenPoint,
      fallbackBounds: resolveSourceFallbackBounds(this.rt.mainWindow, this.detached, request.sourceWindowId),
      cascadeIndex: this.detached.size,
      displayResolver: this.getDisplayResolver(),
    });

    const rev = this.bumpRevision();
    const prevActive = sourceGroup.activeTabId;
    sourceGroup.tabs = remainingTabs;
    sourceGroup.activeTabId = pickNextActiveTabId(remainingTabs, prevActive, firstRemovedIdx);
    sourceGroup.revision = rev;

    const originKind: WorkbenchOriginKind =
      request.originKind ??
      (isDetachedWorkbenchWindowId(request.sourceWindowId) ? (sourceGroup.originKind ?? "chat") : "chat");
    const originSessionId: string | null =
      request.originSessionId !== undefined
        ? request.originSessionId
        : originKind === "space"
          ? null
          : isDetachedWorkbenchWindowId(request.sourceWindowId) && sourceGroup.originSessionId !== undefined
            ? sourceGroup.originSessionId
            : sourceGroup.activeSessionId;

    const newGroup: WorkbenchGroupSnapshot = {
      windowId: newWindowId,
      projectId: sourceGroup.projectId,
      projectRoot: sourceGroup.projectRoot,
      projectName: sourceGroup.projectName,
      activeSessionId: originKind === "space" ? null : sourceGroup.activeSessionId,
      originKind,
      originSessionId,
      tabs: movedTabs,
      activeTabId: pickPreferredTabId(movedTabs, request.activeTabId, prevActive),
      revision: rev,
    };
    transferTerminalTabsOwnership(
      this.rt,
      newGroup.tabs,
      request.sourceWindowId,
      newWindowId,
      request.transferSnapshots
    );
    this.spawnDetachedWindow({ windowId: newWindowId, group: newGroup, bounds: safeBounds });

    if (
      isDetachedWorkbenchWindowId(request.sourceWindowId) &&
      sourceGroup.tabs.filter(isDetachableWorkbenchTab).length === 0
    ) {
      this.destroyDetachedWindow(request.sourceWindowId);
    }

    const collapseMainPane =
      request.sourceWindowId === "main" && this.mainGroup.tabs.filter(isDetachableWorkbenchTab).length === 0;
    this.broadcastStateUpdate("detach", { collapseMainPane: collapseMainPane || undefined });
    return { ok: true, windowId: newWindowId, state: this.buildStatePayload(newWindowId, "detach") };
  }

  mergeTabs(request: WorkbenchMergeRequest): WorkbenchMergeResult {
    if (request.sourceWindowId === request.targetWindowId) {
      return { ok: false, errorCode: "same_window", error: "Source and target windows must differ" };
    }
    const sourceGroup = this.getGroup(request.sourceWindowId);
    if (!sourceGroup) {
      return { ok: false, errorCode: "source_not_found", error: "Source workbench window not found" };
    }
    const targetGroup = this.getGroup(request.targetWindowId);
    if (!targetGroup) {
      return { ok: false, errorCode: "target_not_found", error: "Target workbench window not found" };
    }

    const { movedTabs, remainingTabs, firstRemovedIdx } = extractMovableTabs(
      sourceGroup.tabs,
      new Set(request.tabIds)
    );
    if (movedTabs.length === 0) {
      return { ok: false, errorCode: "no_tabs", error: "No movable tabs found" };
    }
    if (hasCrossProjectTabConflict(sourceGroup, targetGroup, movedTabs)) {
      return {
        ok: false,
        errorCode: "invalid_request",
        error: "Cannot merge project tabs into a window bound to a different project",
      };
    }

    this.transferCache.store(request.transferSnapshots, request.targetWindowId);
    const rev = this.bumpRevision();
    const prevActive = sourceGroup.activeTabId;
    sourceGroup.tabs = remainingTabs;
    sourceGroup.activeTabId = pickNextActiveTabId(remainingTabs, prevActive, firstRemovedIdx);
    sourceGroup.revision = rev;

    targetGroup.tabs = mergeTabsDeduplicated(targetGroup.tabs, movedTabs, request.insertIndex);
    targetGroup.activeTabId = pickPreferredTabId(
      targetGroup.tabs,
      request.activateTabId,
      movedTabs.some((tab) => tab.id === prevActive) ? prevActive : undefined,
      movedTabs[movedTabs.length - 1]?.id
    );
    targetGroup.revision = rev;

    transferTerminalTabsOwnership(
      this.rt,
      movedTabs,
      request.sourceWindowId,
      request.targetWindowId,
      request.transferSnapshots
    );

    let closedSourceWindow = false;
    if (
      isDetachedWorkbenchWindowId(request.sourceWindowId) &&
      sourceGroup.tabs.filter(isDetachableWorkbenchTab).length === 0
    ) {
      closedSourceWindow = this.destroyDetachedWindow(request.sourceWindowId);
    }

    this.focusWindow(request.targetWindowId);
    const collapseMainPane =
      request.sourceWindowId === "main" && this.mainGroup.tabs.filter(isDetachableWorkbenchTab).length === 0;
    this.broadcastStateUpdate("merge", {
      expandMainPane: request.targetWindowId === "main",
      collapseMainPane: collapseMainPane || undefined,
    });
    return {
      ok: true,
      targetWindowId: request.targetWindowId,
      closedSourceWindow,
      state: this.buildStatePayload(request.targetWindowId, "merge", {
        expandMainPane: request.targetWindowId === "main",
        collapseMainPane: collapseMainPane || undefined,
      }),
    };
  }

  dockWindowToMain(windowId: WorkbenchWindowId, options?: WorkbenchDockOptions): WorkbenchDockResult {
    return executeDockWindowToMain(
      {
        rt: this.rt,
        mainGroup: this.mainGroup,
        detached: this.detached,
        bumpRevision: () => this.bumpRevision(),
        storeTransferSnapshots: (map, targetWindowId) => this.transferCache.store(map, targetWindowId),
        destroyDetachedWindow: (detId) => this.destroyDetachedWindow(detId),
        focusWindow: (winId) => this.focusWindow(winId),
        buildStatePayload: (winId, reason, extras) => this.buildStatePayload(winId, reason, extras),
        pushStatePayload: (winId, payload) => {
          const win = winId === "main" ? this.rt.mainWindow : this.detached.get(winId)?.win;
          this.pushToWindow(win, "veloom:workbench:stateUpdated", payload);
        },
      },
      windowId,
      options
    );
  }

  private createDetachedFileOpsHost(): DetachedFileOpsHost {
    return {
      rt: this.rt,
      mainGroup: this.mainGroup,
      detached: this.detached,
      focusOrder: this.focusOrder,
      maxDetachedWindows: this.maxDetachedWindows,
      bumpRevision: () => this.bumpRevision(),
      storeTransferSnapshots: (map, targetWindowId) => this.transferCache.store(map, targetWindowId),
      getDisplayResolver: () => this.getDisplayResolver(),
      spawnDetachedWindow: (params) => this.spawnDetachedWindow(params),
      focusWindow: (windowId) => this.focusWindow(windowId),
      buildStatePayload: (windowId, reason, expandMainPane) =>
        this.buildStatePayload(windowId, reason, { expandMainPane }),
      pushStateToWindow: (windowId, reason, expandMainPane) => {
        const win = windowId === "main" ? this.rt.mainWindow : this.detached.get(windowId)?.win;
        this.pushToWindow(
          win,
          "veloom:workbench:stateUpdated",
          this.buildStatePayload(windowId, reason, { expandMainPane })
        );
      },
    };
  }

  openFileInDetachedWindow(
    request: WorkbenchOpenFileInDetachedWindowRequest,
    sourceWindowId: WorkbenchWindowId = "main"
  ): WorkbenchOpenFileInDetachedWindowResult {
    this.trackMainWindowFocus();
    return executeOpenFileInDetachedWindow(
      this.createDetachedFileOpsHost(),
      request,
      sourceWindowId,
      this.hostAdapter.now ? this.hostAdapter.now() : Date.now()
    );
  }

  findDetachedFile(request: WorkbenchFindDetachedFileRequest): WorkbenchFindDetachedFileResult {
    return executeFindDetachedFile(this.createDetachedFileOpsHost(), request);
  }

  closeEmptyWindow(
    request: WorkbenchCloseEmptyWindowRequest,
    options?: { allowSenderSelfEmpty?: boolean }
  ): { ok: boolean; closed: boolean } {
    if (!isDetachedWorkbenchWindowId(request.windowId)) return { ok: true, closed: false };
    const record = this.detached.get(request.windowId);
    if (!record) return { ok: true, closed: false };
    const remaining = record.group.tabs.filter(isDetachableWorkbenchTab);
    if (remaining.length > 0 && !options?.allowSenderSelfEmpty) return { ok: true, closed: false };
    const closed = this.destroyDetachedWindow(request.windowId);
    if (closed) this.broadcastStateUpdate("close");
    return { ok: true, closed };
  }

  forwardToMainChat(payload: WorkbenchForwardToChatPayload): { ok: boolean; error?: string } {
    if (payload.focusMainWindow !== false) this.focusWindow("main");
    const mainWin = this.rt.mainWindow;
    if (!mainWin || mainWin.isDestroyed?.()) return { ok: false, error: "Main window unavailable" };
    const dispatch = () => {
      this.pushToWindow(mainWin, "veloom:workbench:forwardedToMainChat", payload);
    };
    if (mainWin.webContents?.isLoading?.()) mainWin.webContents.once("did-finish-load", dispatch);
    else dispatch();
    return { ok: true };
  }

  reportDropZones(payload: WorkbenchDropZonesPayload): { ok: boolean } {
    this.trackMainWindowFocus();
    this.dragCoordinator.reportDropZones(payload);
    return { ok: true };
  }

  private getCandidatesFrontToBack(dragContext?: {
    sourceWindowId: WorkbenchWindowId;
    tabIds: readonly string[];
  }) {
    const candidates = buildWorkbenchDropZoneCandidates({
      mainWindow: this.rt.mainWindow,
      detached: this.detached,
      focusOrder: this.focusOrder,
      getDropZones: (id) => this.dragCoordinator.getDropZones(id),
    });
    if (!dragContext) return candidates;
    const sourceGroup = this.getGroup(dragContext.sourceWindowId);
    if (!sourceGroup) return candidates;
    const draggedIdSet = new Set(dragContext.tabIds);
    const draggedTabs = sourceGroup.tabs.filter((tab) => draggedIdSet.has(tab.id));
    if (draggedTabs.length === 0) return candidates;
    return candidates.map((candidate) => {
      if (candidate.windowId === dragContext.sourceWindowId) return candidate;
      const targetGroup = this.getGroup(candidate.windowId);
      if (targetGroup && hasCrossProjectTabConflict(sourceGroup, targetGroup, draggedTabs)) {
        return { ...candidate, droppable: false };
      }
      return candidate;
    });
  }

  dragStart(request: WorkbenchDragStartRequest): WorkbenchDragStartResult {
    this.trackMainWindowFocus();
    return executeWorkbenchDragStart(this.createDragLayoutHost(), request);
  }

  dragMove(request: WorkbenchDragMoveRequest): WorkbenchDragMoveResult {
    return executeWorkbenchDragMove(this.createDragLayoutHost(), request);
  }

  private createDragLayoutHost(): WorkbenchHubDragLayoutHost {
    return {
      rt: this.rt,
      detached: this.detached,
      dragCoordinator: this.dragCoordinator,
      maxDetachedWindows: this.maxDetachedWindows,
      hasGroup: (windowId) => Boolean(this.getGroup(windowId)),
      isDarkTheme: () => this.isDarkTheme(),
      isHeadless: () => this.isHeadless(),
      bumpRevision: () => this.bumpRevision(),
      readCursorScreenPoint: (override) => this.readCursorScreenPoint(override),
      getCandidatesFrontToBack: (dragContext) => this.getCandidatesFrontToBack(dragContext),
      getDisplayResolver: () => this.getDisplayResolver(),
      broadcastDropTarget: (state) => this.broadcastDropTarget(state),
      broadcastStateUpdate: (reason, options) => this.broadcastStateUpdate(reason, options),
      clearBoundsBroadcastTimer: (windowId) => this.clearBoundsBroadcastTimer(windowId),
      scheduleMoveBoundsBroadcast: (windowId) => this.scheduleMoveBoundsBroadcast(windowId),
      willDockToSpace: (sourceWindowId, tabIds) => {
        if (!isDetachedWorkbenchWindowId(sourceWindowId)) return false;
        const record = this.detached.get(sourceWindowId);
        if (!record) return false;
        if (!isWholeDetachedWindowTabSet(this.detached, sourceWindowId, tabIds)) return false;
        return isSinglePreviewTabForSpaceDock(this.mainGroup, record.group);
      },
      dockWindowToMain: (windowId, options) => this.dockWindowToMain(windowId, options),
      mergeTabs: (request) => this.mergeTabs(request),
      detachTabs: (request) => this.detachTabs(request),
      moveWindow: (request) => this.moveWindow(request),
      spawnDetachedWindow: (params) => this.spawnDetachedWindow(params),
    };
  }

  dragEnd(request: WorkbenchDragEndRequest): WorkbenchDragEndResult {
    return executeWorkbenchDragEnd(this.createDragLayoutHost(), request);
  }

  moveWindow(request: WorkbenchMoveWindowRequest): { ok: boolean; bounds?: WorkbenchBounds } {
    return executeWorkbenchMoveWindow(this.createDragLayoutHost(), request);
  }

  toggleMaximizeWindow(windowId: WorkbenchWindowId): { ok: boolean; maximized: boolean } {
    return executeWorkbenchToggleMaximize(this.detached, windowId);
  }

  requestCloseWindow(windowId: WorkbenchWindowId): { ok: boolean } {
    if (!isDetachedWorkbenchWindowId(windowId) || !this.detached.has(windowId)) return { ok: false };
    void this.handleUserCloseDetachedWindow(windowId);
    return { ok: true };
  }

  restoreLayout(layout?: WorkbenchPersistedWindowLayout): WorkbenchRestoreLayoutResult {
    return executeWorkbenchRestoreLayout(this.createDragLayoutHost(), layout);
  }

  private focusWindow(windowId: WorkbenchWindowId): void {
    this.markWindowFocused(windowId);
    if (this.isHeadless()) return;
    if (windowId === "main") {
      if (this.hostAdapter.focusMainWindow) this.hostAdapter.focusMainWindow();
      else focusBrowserWindowSafe(this.rt.mainWindow);
      return;
    }
    focusBrowserWindowSafe(this.detached.get(windowId)?.win);
  }

  cancelDrag(windowId?: WorkbenchWindowId): void {
    const cancelled = this.dragCoordinator.cancelDrag(windowId);
    if (!cancelled) return;
    this.broadcastDropTarget({
      targetWindowId: null,
      mode: "desktop",
      active: false,
      dragId: cancelled.dragId,
      sourceWindowId: cancelled.sourceWindowId,
    });
  }

  closeAllDetachedWindows(): number {
    this.cancelDrag();
    const ids = Array.from(this.detached.keys());
    for (const windowId of ids) this.destroyDetachedWindow(windowId);
    this.focusOrder = ["main"];
    if (ids.length > 0 && !this.disposed && !this.rt.isQuitting) this.broadcastStateUpdate("close");
    return ids.length;
  }

  closeWindowsForProject(projectId: string): number {
    const cleanProjectId = projectId.trim();
    if (!cleanProjectId) return 0;
    let closed = 0;
    for (const [windowId, record] of Array.from(this.detached.entries())) {
      if (record.group.projectId === cleanProjectId) {
        this.destroyDetachedWindow(windowId);
        closed += 1;
      }
    }
    if (closed > 0 && !this.disposed && !this.rt.isQuitting) this.broadcastStateUpdate("close");
    return closed;
  }

  disposeAll(): void {
    this.disposed = true;
    for (const timer of this.boundsBroadcastTimers.values()) clearTimeout(timer);
    this.boundsBroadcastTimers.clear();
    this.closingDetachedWindows.clear();
    this.transferCache.dispose();
    this.dragCoordinator.dispose();
    for (const windowId of Array.from(this.detached.keys())) {
      this.destroyDetachedWindow(windowId);
    }
    this.focusOrder = ["main"];
  }
}
