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
  type WorkbenchDockRequest,
  type WorkbenchDockResult,
  type WorkbenchDragEndRequest,
  type WorkbenchDragEndResult,
  type WorkbenchDragMoveRequest,
  type WorkbenchDragMoveResult,
  type WorkbenchDragStartRequest,
  type WorkbenchDragStartResult,
  type WorkbenchDropTargetState,
  type WorkbenchDropZonesPayload,
  type WorkbenchForwardToChatPayload,
  type WorkbenchGroupSnapshot,
  type WorkbenchMergeRequest,
  type WorkbenchMergeResult,
  type WorkbenchMoveWindowRequest,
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
  clampBoundsToWorkArea,
  createElectronDisplayResolver,
  type DisplayWorkAreaResolver,
  MIN_DETACHED_HEIGHT,
  MIN_DETACHED_WIDTH,
  resolveSafeWindowBounds,
  resolveWorkbenchDragEndPlan,
  tWorkbench,
  WorkbenchDragCoordinator,
} from "./WorkbenchDragCoordinator.js";
import {
  boundsEqual,
  buildGroupFromSyncRequest,
  buildRestoredDetachedGroup,
  buildWorkbenchDropZoneCandidates,
  buildWorkbenchStatePayload,
  buildWorkbenchWindowSummaries,
  cloneWorkbenchTab,
  createDetachedWorkbenchWindow,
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
  resolveSourceFallbackBounds,
  resolveWorkbenchWindowTitle,
  safeGetWindowBounds,
  sanitizeRestoredWindowTabs,
  transferTerminalTabsOwnership,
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
    this.hostAdapter = {
      createDetachedWindow:
        hostAdapter?.createDetachedWindow ??
        ((params) =>
          createDetachedWorkbenchWindow({
            rt: this.rt,
            windowId: params.windowId,
            bounds: params.bounds,
            title: params.title,
            hidden: this.isHeadless(),
            dark: this.isDarkTheme(),
            shouldAllowDestroy: () => {
              const rec = this.detached.get(params.windowId);
              return !rec || rec.allowDestroy;
            },
            pushToWindow: (win, channel, payload) => this.pushToWindow(win, channel, payload),
            onUserCloseAttempt: params.onUserCloseAttempt,
            onClosed: params.onClosed,
            onFocused: params.onFocused,
            onBoundsChanged: params.onBoundsChanged,
            onReadyToSync: params.onReadyToSync,
            onCrashCleanup: params.onCrashCleanup,
          })),
      getCursorScreenPoint: hostAdapter?.getCursorScreenPoint,
      getDisplayResolver: hostAdapter?.getDisplayResolver,
      createGhostOverlay: hostAdapter?.createGhostOverlay,
      confirmDirtyClose: hostAdapter?.confirmDirtyClose,
      confirmCrossProjectClose: hostAdapter?.confirmCrossProjectClose,
      isDarkTheme: hostAdapter?.isDarkTheme,
      isHeadless: hostAdapter?.isHeadless,
      focusMainWindow: hostAdapter?.focusMainWindow,
      sendPushEvent: hostAdapter?.sendPushEvent,
      now: hostAdapter?.now,
      transferTtlMs: hostAdapter?.transferTtlMs,
      maxDetachedWindows: this.maxDetachedWindows,
    };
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
    expandMainPane?: boolean
  ): WorkbenchStateUpdatePayload {
    return buildWorkbenchStatePayload({
      windowId,
      mainGroup: this.mainGroup,
      detached: this.detached,
      windows: this.listWindows(),
      dropTarget: this.dragCoordinator.getLastDropTarget(),
      maxDetachedWindows: this.maxDetachedWindows,
      revision: this.revision,
      reason,
      expandMainPane,
    });
  }

  private broadcastStateUpdate(
    reason: WorkbenchStateUpdateReason,
    options?: { excludeWindowId?: WorkbenchWindowId; expandMainPane?: boolean }
  ): void {
    if (options?.excludeWindowId !== "main") {
      this.pushToWindow(
        this.rt.mainWindow,
        "veloom:workbench:stateUpdated",
        this.buildStatePayload("main", reason, options?.expandMainPane)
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
    const prevKey = `${this.mainGroup.projectId}|${this.mainGroup.projectName}|${this.mainGroup.tabs.length}|${this.mainGroup.activeTabId}`;
    this.mainGroup = buildGroupFromSyncRequest("main", snapshot, this.bumpRevision());
    const nextKey = `${this.mainGroup.projectId}|${this.mainGroup.projectName}|${this.mainGroup.tabs.length}|${this.mainGroup.activeTabId}`;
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
    record.group = buildGroupFromSyncRequest(windowId, snapshot, this.bumpRevision());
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

  storeTransferSnapshots(map?: WorkbenchTransferSnapshotMap): void {
    this.transferCache.store(map);
  }

  consumeTransferSnapshot(tabId: string): WorkbenchConsumeTransferResult {
    return this.transferCache.consume(tabId);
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
      onFocused: () => this.markWindowFocused(params.windowId),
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

    const win = record.win;
    if (!win || !canFlushDetachedWindowRenderer(win)) {
      const res = this.dockWindowToMain(windowId);
      if (!res.ok && win && !win.isDestroyed?.()) {
        veloomLogger.warn("workbench-hub", "关闭独立工作台窗口时合并回主窗口被阻止", {
          windowId,
          error: res.error,
        });
      }
      return;
    }

    this.closingDetachedWindows.add(windowId);
    try {
      await executeDetachedWindowUserClose({
        windowId,
        win,
        getRecord: () => this.detached.get(windowId),
        getMainProjectName: () => this.mainGroup.projectName,
        isAborted: () => this.disposed || this.rt.isQuitting,
        hostAdapter: this.hostAdapter,
        dockToMain: () => this.dockWindowToMain(windowId),
        forceDestroyWindow: () => {
          this.destroyDetachedWindow(windowId);
          this.broadcastStateUpdate("close");
        },
      });
    } finally {
      this.closingDetachedWindows.delete(windowId);
    }
  }

  private cleanupWindowTracking(windowId: DetachedWorkbenchWindowId): void {
    this.clearBoundsBroadcastTimer(windowId);
    this.closingDetachedWindows.delete(windowId);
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
    if (existed && !this.disposed && !this.rt.isQuitting) this.broadcastStateUpdate("close");
  }

  private destroyDetachedWindow(windowId: DetachedWorkbenchWindowId): boolean {
    const record = this.detached.get(windowId);
    if (!record) return false;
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

    this.transferCache.store(request.transferSnapshots);
    const newWindowId: DetachedWorkbenchWindowId = `det-${randomUUID().slice(0, 10)}`;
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

    const newGroup: WorkbenchGroupSnapshot = {
      windowId: newWindowId,
      projectId: sourceGroup.projectId,
      projectRoot: sourceGroup.projectRoot,
      projectName: sourceGroup.projectName,
      activeSessionId: sourceGroup.activeSessionId,
      tabs: movedTabs,
      activeTabId: pickPreferredTabId(movedTabs, request.activeTabId, prevActive),
      revision: rev,
    };
    transferTerminalTabsOwnership(this.rt, newGroup.tabs, newWindowId, request.transferSnapshots);
    this.spawnDetachedWindow({ windowId: newWindowId, group: newGroup, bounds: safeBounds });

    if (
      isDetachedWorkbenchWindowId(request.sourceWindowId) &&
      sourceGroup.tabs.filter(isDetachableWorkbenchTab).length === 0
    ) {
      this.destroyDetachedWindow(request.sourceWindowId);
    }

    this.broadcastStateUpdate("detach");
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

    this.transferCache.store(request.transferSnapshots);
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

    transferTerminalTabsOwnership(this.rt, movedTabs, request.targetWindowId, request.transferSnapshots);

    let closedSourceWindow = false;
    if (
      isDetachedWorkbenchWindowId(request.sourceWindowId) &&
      sourceGroup.tabs.filter(isDetachableWorkbenchTab).length === 0
    ) {
      closedSourceWindow = this.destroyDetachedWindow(request.sourceWindowId);
    }

    this.focusWindow(request.targetWindowId);
    this.broadcastStateUpdate("merge", { expandMainPane: request.targetWindowId === "main" });
    return {
      ok: true,
      targetWindowId: request.targetWindowId,
      closedSourceWindow,
      state: this.buildStatePayload(request.targetWindowId, "merge", request.targetWindowId === "main"),
    };
  }

  dockWindowToMain(
    windowId: WorkbenchWindowId,
    options?: Pick<WorkbenchDockRequest, "insertIndex" | "transferSnapshots">
  ): WorkbenchDockResult {
    if (!isDetachedWorkbenchWindowId(windowId)) {
      return { ok: false, error: "Only detached workbench windows can be docked to main" };
    }
    const record = this.detached.get(windowId);
    if (!record) return { ok: false, error: "Detached workbench window not found" };

    const movableTabs = record.group.tabs.filter(isDetachableWorkbenchTab).map(cloneWorkbenchTab);
    if (hasCrossProjectTabConflict(record.group, this.mainGroup, movableTabs)) {
      return {
        ok: false,
        error: "Cannot dock project tabs while the main window is open on a different project",
      };
    }
    this.transferCache.store(options?.transferSnapshots);
    const mergedTabIds = movableTabs.map((tab) => tab.id);

    if (movableTabs.length > 0) {
      this.mainGroup.tabs = mergeTabsDeduplicated(this.mainGroup.tabs, movableTabs, options?.insertIndex);
      this.mainGroup.activeTabId = movableTabs.some((tab) => tab.id === record.group.activeTabId)
        ? record.group.activeTabId
        : movableTabs[0]!.id;
      this.mainGroup.revision = this.bumpRevision();
      // Transfer PTY ownership BEFORE destroying the detached window so CrashGuard keeps them alive.
      transferTerminalTabsOwnership(this.rt, movableTabs, "main", options?.transferSnapshots);
    }

    this.destroyDetachedWindow(windowId);
    this.focusWindow("main");
    this.broadcastStateUpdate("dock", { expandMainPane: movableTabs.length > 0 });
    return {
      ok: true,
      mergedTabIds,
      state: this.buildStatePayload("main", "dock", movableTabs.length > 0),
    };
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

  private getCandidatesFrontToBack() {
    return buildWorkbenchDropZoneCandidates({
      mainWindow: this.rt.mainWindow,
      detached: this.detached,
      focusOrder: this.focusOrder,
      getDropZones: (id) => this.dragCoordinator.getDropZones(id),
    });
  }

  dragStart(request: WorkbenchDragStartRequest): WorkbenchDragStartResult {
    this.trackMainWindowFocus();
    if (!this.getGroup(request.sourceWindowId)) {
      return { ok: false, error: "Source workbench window not found" };
    }
    const { session, dropTarget } = this.dragCoordinator.startDrag({
      sourceWindowId: request.sourceWindowId,
      mode: request.mode,
      tabIds: request.tabIds,
      label: request.label,
      iconKind: request.iconKind,
      windowOffset: request.windowOffset,
      cursor: this.readCursorScreenPoint(request.cursorScreenPoint),
      candidatesFrontToBack: this.getCandidatesFrontToBack(),
      dark: this.isDarkTheme(),
      canCreateNewWindow: this.detached.size < this.maxDetachedWindows,
      maxWindows: this.maxDetachedWindows,
      willMoveExistingWindow:
        request.mode === "window" ||
        isWholeDetachedWindowTabSet(this.detached, request.sourceWindowId, request.tabIds),
      showGhost: !this.isHeadless(),
    });
    this.broadcastDropTarget(dropTarget);
    return { ok: true, dragId: session.dragId, dropTarget };
  }

  dragMove(request: WorkbenchDragMoveRequest): WorkbenchDragMoveResult {
    const active = this.dragCoordinator.getActiveDrag();
    if (!active || active.sourceWindowId !== request.sourceWindowId) {
      return { ok: false, dropTarget: null };
    }
    const { dropTarget, changed } = this.dragCoordinator.updateDrag({
      sourceWindowId: request.sourceWindowId,
      cursor: this.readCursorScreenPoint(request.cursorScreenPoint),
      candidatesFrontToBack: this.getCandidatesFrontToBack(),
      dark: this.isDarkTheme(),
      canCreateNewWindow: this.detached.size < this.maxDetachedWindows,
      maxWindows: this.maxDetachedWindows,
      willMoveExistingWindow:
        active.mode === "window" ||
        isWholeDetachedWindowTabSet(this.detached, active.sourceWindowId, active.tabIds),
      showGhost: !this.isHeadless(),
    });
    if (dropTarget && changed) this.broadcastDropTarget(dropTarget);
    return { ok: true, dropTarget };
  }

  dragEnd(request: WorkbenchDragEndRequest): WorkbenchDragEndResult {
    const active = this.dragCoordinator.getActiveDrag();
    if (!active || active.sourceWindowId !== request.sourceWindowId) {
      return { ok: false, action: "noop", errorCode: "no_active_drag", error: "No active drag session" };
    }
    const clearTarget = () => {
      this.broadcastDropTarget({
        targetWindowId: null,
        mode: "desktop",
        active: false,
        dragId: active.dragId,
        sourceWindowId: active.sourceWindowId,
      });
    };
    if (request.cancelled) {
      this.dragCoordinator.cancelDrag(request.sourceWindowId);
      clearTarget();
      return { ok: true, action: "cancelled" };
    }

    const cursor = this.readCursorScreenPoint(request.cursorScreenPoint);
    const { session, dropTarget } = this.dragCoordinator.finishDrag({
      sourceWindowId: request.sourceWindowId,
      cursor,
      candidatesFrontToBack: this.getCandidatesFrontToBack(),
    });
    clearTarget();
    if (!session || !dropTarget) return { ok: false, action: "noop", errorCode: "no_active_drag" };

    const plan = resolveWorkbenchDragEndPlan({
      session,
      dropTarget,
      movingWholeDetached:
        session.mode === "window" ||
        isWholeDetachedWindowTabSet(this.detached, session.sourceWindowId, session.tabIds),
      isSourceDetached: isDetachedWorkbenchWindowId(session.sourceWindowId),
    });

    if (plan.kind === "noop") return { ok: true, action: "noop", targetWindowId: plan.targetWindowId };
    if (plan.kind === "dock_main") {
      const res = this.dockWindowToMain(plan.sourceWindowId, {
        insertIndex: plan.insertIndex,
        transferSnapshots: request.transferSnapshots,
      });
      return res.ok
        ? { ok: true, action: "docked", targetWindowId: "main" }
        : { ok: false, action: "noop", error: res.error };
    }
    if (plan.kind === "merge") {
      const res = this.mergeTabs({
        sourceWindowId: plan.sourceWindowId,
        targetWindowId: plan.targetWindowId,
        tabIds: plan.tabIds,
        insertIndex: plan.insertIndex,
        transferSnapshots: request.transferSnapshots,
      });
      return res.ok
        ? { ok: true, action: "merged", targetWindowId: plan.targetWindowId }
        : { ok: false, action: "noop", error: res.error };
    }
    if (plan.kind === "move_existing") {
      const record = isDetachedWorkbenchWindowId(plan.sourceWindowId)
        ? this.detached.get(plan.sourceWindowId)
        : undefined;
      if (plan.repositionToCursor && record) {
        const nextBounds = resolveSafeWindowBounds({
          requestedBounds: { width: record.bounds.width, height: record.bounds.height },
          cursorScreenPoint: cursor,
          displayResolver: this.getDisplayResolver(),
        });
        this.moveWindow({ windowId: plan.sourceWindowId, ...nextBounds });
      }
      if (isDetachedWorkbenchWindowId(plan.sourceWindowId) && this.detached.has(plan.sourceWindowId)) {
        this.clearBoundsBroadcastTimer(plan.sourceWindowId);
        this.broadcastStateUpdate("sync", { excludeWindowId: plan.sourceWindowId });
      }
      return { ok: true, action: "moved", targetWindowId: plan.sourceWindowId };
    }

    const detachRes = this.detachTabs({
      sourceWindowId: plan.sourceWindowId,
      tabIds: plan.tabIds,
      cursorScreenPoint: cursor,
      transferSnapshots: request.transferSnapshots,
    });
    return detachRes.ok
      ? { ok: true, action: "detached", targetWindowId: detachRes.windowId }
      : {
          ok: false,
          action: "noop",
          errorCode:
            detachRes.errorCode === "max_windows_reached" ? "max_windows_reached" : "invalid_request",
          error: detachRes.error,
        };
  }

  moveWindow(request: WorkbenchMoveWindowRequest): { ok: boolean; bounds?: WorkbenchBounds } {
    if (!isDetachedWorkbenchWindowId(request.windowId)) return { ok: false };
    const record = this.detached.get(request.windowId);
    if (!record) return { ok: false };

    const current = safeGetWindowBounds(record.win, record.bounds);
    const width = Math.max(MIN_DETACHED_WIDTH, Math.round(request.width ?? current.width));
    const height = Math.max(MIN_DETACHED_HEIGHT, Math.round(request.height ?? current.height));
    const rawBounds: WorkbenchBounds = { x: Math.round(request.x), y: Math.round(request.y), width, height };
    const resolver = this.getDisplayResolver();
    const targetArea =
      resolver.getDisplayNearestPoint({ x: rawBounds.x + Math.round(width / 2), y: rawBounds.y + 20 }) ??
      resolver.getPrimaryWorkArea();
    const safeBounds = targetArea ? clampBoundsToWorkArea(rawBounds, targetArea) : rawBounds;
    const changed = !boundsEqual(record.bounds, safeBounds);
    record.bounds = safeBounds;

    if (record.win && !record.win.isDestroyed?.()) {
      try {
        record.win.setBounds(safeBounds, false);
      } catch {
        // ignore transient bounds error
      }
    }
    if (changed) this.scheduleMoveBoundsBroadcast(request.windowId);
    return { ok: true, bounds: safeBounds };
  }

  restoreLayout(layout?: WorkbenchPersistedWindowLayout): WorkbenchRestoreLayoutResult {
    if (!layout || !Array.isArray(layout.windows) || layout.windows.length === 0) {
      return { ok: true, restoredWindowIds: [], skippedCount: 0 };
    }
    const restoredWindowIds: WorkbenchWindowId[] = [];
    let skippedCount = 0;
    const resolver = this.getDisplayResolver();

    for (const entry of layout.windows) {
      if (this.detached.size >= this.maxDetachedWindows) {
        skippedCount += 1;
        continue;
      }
      const tabs = sanitizeRestoredWindowTabs(this.rt, entry);
      if (tabs.length === 0) {
        skippedCount += 1;
        continue;
      }

      const candidateId: DetachedWorkbenchWindowId =
        isDetachedWorkbenchWindowId(entry.windowId) && !this.detached.has(entry.windowId)
          ? entry.windowId
          : `det-${randomUUID().slice(0, 10)}`;
      const safeBounds = resolveSafeWindowBounds({
        requestedBounds: entry.bounds,
        cascadeIndex: this.detached.size,
        displayResolver: resolver,
      });
      const group = buildRestoredDetachedGroup({
        windowId: candidateId,
        entry,
        tabs,
        revision: this.bumpRevision(),
      });
      this.spawnDetachedWindow({ windowId: candidateId, group, bounds: safeBounds });
      restoredWindowIds.push(candidateId);
    }

    if (restoredWindowIds.length > 0) this.broadcastStateUpdate("restore");
    return { ok: true, restoredWindowIds, skippedCount };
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
