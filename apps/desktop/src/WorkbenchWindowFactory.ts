import { join } from "node:path";
import type { VeloomPushChannel, VeloomPushEventMap } from "@veloom/shared/IpcContract.js";
import { normalizePathForCompare } from "@veloom/shared/WinFsHelpers.js";
import {
  type DetachedWorkbenchWindowId,
  isDetachedWorkbenchWindowId,
  WORKBENCH_TRANSFER_TTL_MS,
  WORKBENCH_WINDOW_ARG_FLAG,
  WORKBENCH_WINDOW_I18N_KEYS,
  type WorkbenchBounds,
  type WorkbenchConsumeTransferResult,
  type WorkbenchDockSpaceFileTarget,
  type WorkbenchDropTargetState,
  type WorkbenchDropZonesPayload,
  type WorkbenchGroupSnapshot,
  type WorkbenchPersistedDetachedWindow,
  type WorkbenchScreenPoint,
  type WorkbenchSerializedTab,
  type WorkbenchSessionBrief,
  type WorkbenchStateUpdatePayload,
  type WorkbenchStateUpdateReason,
  type WorkbenchSyncMainGroupRequest,
  type WorkbenchTransferSnapshot,
  type WorkbenchTransferSnapshotMap,
  type WorkbenchWindowId,
  type WorkbenchWindowSummary,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import type { BrowserWindow } from "electron";
import * as electron from "electron";
import { loadNativeAppIcon, resolveSystemAppearance } from "./AppIcons.js";
import { attachWorkbenchCrashGuard, type WorkbenchCrashCleanupReason } from "./CrashGuard.js";
import { resolveTrustedDevUrl } from "./CrashGuardPolicy.js";
import type { MainRuntime } from "./MainRuntime.js";
import { releaseWindowFileWatchers } from "./MainRuntimeWorkspace.js";
import { platformAdapter } from "./PlatformAdapter.js";
import { installHostWindowSecurity } from "./WebviewHostGuard.js";
import {
  type DisplayWorkAreaResolver,
  type DropZoneCandidate,
  MIN_DETACHED_HEIGHT,
  MIN_DETACHED_WIDTH,
  orderWindowIdsFrontToBack,
  tWorkbench,
  type WorkbenchDragGhostController,
} from "./WorkbenchDragCoordinator.js";

const MAX_TRANSFER_SNAPSHOTS = 256;
const BOUNDS_SYNC_DEBOUNCE_MS = 220;

export interface WorkbenchWindowHostAdapter {
  createDetachedWindow: (params: {
    windowId: DetachedWorkbenchWindowId;
    bounds: WorkbenchBounds;
    title: string;
    onUserCloseAttempt: () => void;
    onClosed: () => void;
    onFocused: () => void;
    onBoundsChanged?: (bounds: WorkbenchBounds) => void;
    onReadyToSync: () => void;
    onNavigationReset?: () => void;
    onCrashCleanup: (reason: WorkbenchCrashCleanupReason) => void;
  }) => BrowserWindow | null;
  getCursorScreenPoint?: () => WorkbenchScreenPoint;
  getDisplayResolver?: () => DisplayWorkAreaResolver;
  createGhostOverlay?: () => WorkbenchDragGhostController | null;
  confirmDirtyClose?: (params: {
    windowId: DetachedWorkbenchWindowId;
    win: BrowserWindow;
    title: string;
    errorMessage?: string;
  }) => Promise<boolean>;
  confirmCrossProjectClose?: (params: {
    windowId: DetachedWorkbenchWindowId;
    win: BrowserWindow;
    sourceProjectName: string | null;
    targetProjectName: string | null;
  }) => Promise<boolean>;
  isDarkTheme?: () => boolean;
  isHeadless?: () => boolean;
  focusMainWindow?: () => void;
  sendPushEvent?: <C extends VeloomPushChannel>(
    win: BrowserWindow | null | undefined,
    channel: C,
    payload: VeloomPushEventMap[C]
  ) => boolean;
  now?: () => number;
  transferTtlMs?: number;
  maxDetachedWindows?: number;
}

export interface DetachedWindowRecord {
  windowId: DetachedWorkbenchWindowId;
  win: BrowserWindow | null;
  group: WorkbenchGroupSnapshot;
  bounds: WorkbenchBounds;
  allowDestroy: boolean;
}

export function cloneWorkbenchTab(tab: WorkbenchSerializedTab): WorkbenchSerializedTab {
  return structuredClone(tab);
}

export function cloneWorkbenchGroup(group: WorkbenchGroupSnapshot): WorkbenchGroupSnapshot {
  return { ...group, tabs: group.tabs.map(cloneWorkbenchTab) };
}

export function isDetachableWorkbenchTab(tab: WorkbenchSerializedTab): boolean {
  return tab.kind !== "guide";
}

export function extractMovableTabs(
  tabs: readonly WorkbenchSerializedTab[],
  wantedIds: ReadonlySet<string>
): {
  movedTabs: WorkbenchSerializedTab[];
  remainingTabs: WorkbenchSerializedTab[];
  firstRemovedIdx: number;
} {
  const movedTabs: WorkbenchSerializedTab[] = [];
  const remainingTabs: WorkbenchSerializedTab[] = [];
  let firstRemovedIdx = -1;
  for (let i = 0; i < tabs.length; i += 1) {
    const tab = tabs[i]!;
    if (wantedIds.has(tab.id) && isDetachableWorkbenchTab(tab)) {
      if (firstRemovedIdx === -1) firstRemovedIdx = i;
      movedTabs.push(cloneWorkbenchTab(tab));
    } else {
      remainingTabs.push(tab);
    }
  }
  return { movedTabs, remainingTabs, firstRemovedIdx };
}

export class WorkbenchTransferCache {
  private readonly cache = new Map<string, { snapshot: WorkbenchTransferSnapshot; expiresAt: number }>();
  private pruneTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options?: { now?: () => number; ttlMs?: number }) {
    this.now = options?.now ?? (() => Date.now());
    this.ttlMs = options?.ttlMs ?? WORKBENCH_TRANSFER_TTL_MS;
  }

  private static makeKey(tabId: string, targetWindowId?: WorkbenchWindowId): string {
    return `${targetWindowId ?? "*"}\0${tabId}`;
  }

  store(map?: WorkbenchTransferSnapshotMap, targetWindowId?: WorkbenchWindowId): void {
    if (!map) return;
    this.pruneExpired();
    const expiresAt = this.now() + this.ttlMs;
    for (const [tabId, snapshot] of Object.entries(map)) {
      const key = WorkbenchTransferCache.makeKey(tabId, targetWindowId);
      this.cache.delete(key);
      this.cache.set(key, { snapshot: structuredClone(snapshot), expiresAt });
    }
    while (this.cache.size > MAX_TRANSFER_SNAPSHOTS) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      this.cache.delete(oldestKey);
    }
    this.schedulePrune();
  }

  consume(tabId: string, consumerWindowId?: WorkbenchWindowId): WorkbenchConsumeTransferResult {
    this.pruneExpired();
    const keys = consumerWindowId
      ? [WorkbenchTransferCache.makeKey(tabId, consumerWindowId), WorkbenchTransferCache.makeKey(tabId)]
      : [WorkbenchTransferCache.makeKey(tabId)];
    for (const key of keys) {
      const entry = this.cache.get(key);
      if (!entry) continue;
      this.cache.delete(key);
      return { ok: true, snapshot: entry.expiresAt <= this.now() ? null : entry.snapshot };
    }
    return { ok: true, snapshot: null };
  }

  clearForWindow(windowId: WorkbenchWindowId): number {
    const prefix = `${windowId}\0`;
    let removed = 0;
    for (const key of Array.from(this.cache.keys())) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
        removed += 1;
      }
    }
    if (this.cache.size === 0 && this.pruneTimer) {
      clearTimeout(this.pruneTimer);
      this.pruneTimer = null;
    }
    return removed;
  }

  pruneExpired(): number {
    const current = this.now();
    let removed = 0;
    for (const [tabId, entry] of Array.from(this.cache.entries())) {
      if (entry.expiresAt <= current) {
        this.cache.delete(tabId);
        removed += 1;
      }
    }
    if (this.cache.size === 0 && this.pruneTimer) {
      clearTimeout(this.pruneTimer);
      this.pruneTimer = null;
    }
    return removed;
  }

  private schedulePrune(): void {
    if (this.pruneTimer) {
      clearTimeout(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.cache.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of this.cache.values()) {
      if (entry.expiresAt < earliest) earliest = entry.expiresAt;
    }
    const delayMs = Math.max(50, Math.min(this.ttlMs, earliest - this.now() + 25));
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = null;
      this.pruneExpired();
      if (this.cache.size > 0) this.schedulePrune();
    }, delayMs);
    this.pruneTimer.unref?.();
  }

  dispose(): void {
    if (this.pruneTimer) {
      clearTimeout(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.cache.clear();
  }
}

export interface CreateDetachedWorkbenchWindowParams {
  rt: MainRuntime;
  windowId: DetachedWorkbenchWindowId;
  bounds: WorkbenchBounds;
  title: string;
  hidden: boolean;
  dark: boolean;
  shouldAllowDestroy: () => boolean;
  pushToWindow: <C extends VeloomPushChannel>(
    win: BrowserWindow | null | undefined,
    channel: C,
    payload: VeloomPushEventMap[C]
  ) => boolean;
  onUserCloseAttempt: () => void;
  onClosed: () => void;
  onFocused: () => void;
  onBoundsChanged?: (bounds: WorkbenchBounds) => void;
  onReadyToSync: () => void;
  onNavigationReset?: () => void;
  onCrashCleanup: (reason: WorkbenchCrashCleanupReason) => void;
}

export function resolveWorkbenchWindowTitle(projectName: string | null): string {
  return projectName
    ? tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.windowTitleWithProject, { project: projectName })
    : tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.windowTitle);
}

export function isRuntimeDarkTheme(rt: MainRuntime): boolean {
  const pref = rt.cachedPreferences?.theme ?? "system";
  if (pref === "dark") return true;
  if (pref === "light") return false;
  try {
    const nt =
      (electron as { nativeTheme?: typeof electron.nativeTheme }).nativeTheme ??
      (electron as { default?: { nativeTheme?: typeof electron.nativeTheme } }).default?.nativeTheme;
    return Boolean(nt?.shouldUseDarkColors);
  } catch {
    return false;
  }
}

export function readElectronCursorScreenPoint(): WorkbenchScreenPoint {
  try {
    const scr =
      (electron as { screen?: typeof electron.screen }).screen ??
      (electron as { default?: { screen?: typeof electron.screen } }).default?.screen;
    const pt = scr?.getCursorScreenPoint?.();
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      return { x: Math.round(pt.x), y: Math.round(pt.y) };
    }
  } catch {
    // ignore
  }
  return { x: 0, y: 0 };
}

export function safeGetWindowBounds(
  win: BrowserWindow | null | undefined,
  fallback: WorkbenchBounds
): WorkbenchBounds {
  if (!win || win.isDestroyed?.()) return { ...fallback };
  try {
    const b = win.getBounds?.();
    if (b && Number.isFinite(b.x) && Number.isFinite(b.y) && b.width > 0 && b.height > 0) {
      return {
        x: Math.round(b.x),
        y: Math.round(b.y),
        width: Math.round(b.width),
        height: Math.round(b.height),
      };
    }
  } catch {
    // ignore
  }
  return { ...fallback };
}

export function safeGetContentBounds(
  win: BrowserWindow | null | undefined,
  fallback: WorkbenchBounds
): WorkbenchBounds {
  if (!win || win.isDestroyed?.()) return { ...fallback };
  try {
    const b = win.getContentBounds?.() ?? win.getBounds?.();
    if (b && Number.isFinite(b.x) && Number.isFinite(b.y) && b.width > 0 && b.height > 0) {
      return {
        x: Math.round(b.x),
        y: Math.round(b.y),
        width: Math.round(b.width),
        height: Math.round(b.height),
      };
    }
  } catch {
    // ignore
  }
  return { ...fallback };
}

export function mergeTabsDeduplicated(
  existingTabs: readonly WorkbenchSerializedTab[],
  incomingTabs: readonly WorkbenchSerializedTab[],
  requestedInsertIndex?: number
): WorkbenchSerializedTab[] {
  const incomingIds = new Set(incomingTabs.map((tab) => tab.id));
  const filtered: WorkbenchSerializedTab[] = [];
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
  const result = [...filtered];
  result.splice(clampedIndex, 0, ...incomingTabs.map((tab) => structuredClone(tab)));
  return result;
}

export function pickNextActiveTabId(
  remainingTabs: readonly WorkbenchSerializedTab[],
  previousActiveTabId: string,
  removedIndex: number
): string {
  if (remainingTabs.length === 0) return "";
  if (remainingTabs.some((tab) => tab.id === previousActiveTabId)) {
    return previousActiveTabId;
  }
  const idx = Math.min(Math.max(0, removedIndex), remainingTabs.length - 1);
  return remainingTabs[idx]?.id ?? remainingTabs[0]?.id ?? "";
}

export function createDetachedWorkbenchWindow(
  params: CreateDetachedWorkbenchWindowParams
): BrowserWindow | null {
  const BrowserWindowCtor =
    (electron as { BrowserWindow?: typeof electron.BrowserWindow }).BrowserWindow ??
    (electron as { default?: { BrowserWindow?: typeof electron.BrowserWindow } }).default?.BrowserWindow;
  const appApi =
    (electron as { app?: typeof electron.app }).app ??
    (electron as { default?: { app?: typeof electron.app } }).default?.app;
  const nativeImageApi =
    (electron as { nativeImage?: typeof electron.nativeImage }).nativeImage ??
    (electron as { default?: { nativeImage?: typeof electron.nativeImage } }).default?.nativeImage;
  const nativeThemeApi =
    (electron as { nativeTheme?: typeof electron.nativeTheme }).nativeTheme ??
    (electron as { default?: { nativeTheme?: typeof electron.nativeTheme } }).default?.nativeTheme;

  if (typeof BrowserWindowCtor !== "function") return null;

  const initialBackgroundColor = params.dark ? "#151517" : "#ffffff";
  const windowIcon =
    platformAdapter.needsWindowIcon && nativeImageApi && nativeThemeApi
      ? (loadNativeAppIcon(nativeImageApi, params.rt.appRoot, resolveSystemAppearance(nativeThemeApi)) ??
        undefined)
      : undefined;

  const win = new BrowserWindowCtor({
    show: false,
    paintWhenInitiallyHidden: true,
    focusable: !params.hidden,
    skipTaskbar: params.hidden,
    x: params.bounds.x,
    y: params.bounds.y,
    width: params.bounds.width,
    height: params.bounds.height,
    minWidth: MIN_DETACHED_WIDTH,
    minHeight: MIN_DETACHED_HEIGHT,
    title: params.title,
    icon: windowIcon,
    titleBarStyle: platformAdapter.titleBarStyle,
    trafficLightPosition: platformAdapter.trafficLightPosition,
    backgroundColor: initialBackgroundColor,
    webPreferences: {
      preload: join(params.rt.appRoot, "dist", "desktop", "preload.cjs"),
      additionalArguments: [WORKBENCH_WINDOW_ARG_FLAG],
      backgroundThrottling: !params.hidden,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      navigateOnDragDrop: false,
    },
  });

  installHostWindowSecurity(params.rt, win, {
    onOpenBrowserUrl: (url) => {
      params.pushToWindow(win, "veloom:event", { type: "browser_open_url", url, source: "webview" });
    },
  });

  const devUrl = resolveTrustedDevUrl(Boolean(appApi?.isPackaged));
  const hash = `workbench?windowId=${encodeURIComponent(params.windowId)}`;
  const loadWorkbenchUi = () => {
    if (win.isDestroyed()) return;
    if (devUrl) {
      void win.loadURL(`${devUrl.split("#")[0]}#${hash}`);
    } else {
      void win.loadFile(join(params.rt.appRoot, "dist", "ui", "index.html"), { hash });
    }
  };

  attachWorkbenchCrashGuard(params.rt, win, params.windowId, {
    devUrl,
    allowAutoReload: true,
    reloadTarget: loadWorkbenchUi,
    onCleanup: params.onCrashCleanup,
  });

  let revealTimer: ReturnType<typeof setTimeout> | null = null;
  if (!params.hidden) {
    let revealed = false;
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      if (revealTimer) {
        clearTimeout(revealTimer);
        revealTimer = null;
      }
      if (win.isDestroyed()) return;
      win.show();
      win.focus();
    };
    win.once("ready-to-show", reveal);
    revealTimer = setTimeout(reveal, 1000);
    revealTimer.unref?.();
  }

  let boundsTimer: ReturnType<typeof setTimeout> | null = null;
  const clearBoundsTimer = () => {
    if (boundsTimer) {
      clearTimeout(boundsTimer);
      boundsTimer = null;
    }
  };
  const scheduleBoundsChanged = () => {
    clearBoundsTimer();
    boundsTimer = setTimeout(() => {
      boundsTimer = null;
      if (win.isDestroyed()) return;
      params.onBoundsChanged?.(safeGetWindowBounds(win, params.bounds));
    }, BOUNDS_SYNC_DEBOUNCE_MS);
    boundsTimer.unref?.();
  };

  win.on("focus", () => params.onFocused());
  win.on("move", scheduleBoundsChanged);
  win.on("moved", scheduleBoundsChanged);
  win.on("resize", scheduleBoundsChanged);
  win.on("resized", scheduleBoundsChanged);
  win.on("close", (event) => {
    if (params.rt.isQuitting || params.shouldAllowDestroy()) return;
    event.preventDefault();
    if (params.rt.quittingPromptActive) return;
    params.onUserCloseAttempt();
  });
  win.on("closed", () => {
    clearBoundsTimer();
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
    params.onClosed();
  });
  win.webContents.on("before-input-event", (event, input) => {
    // On macOS, the native application menu intercepts Cmd+W before renderer keydown.
    // Intercept Cmd+W / Cmd+Shift+W / Cmd+T here (ignoring auto-repeat) and forward to renderer
    // so modal alertdialog guards apply uniformly and Windows/Linux terminal Ctrl+W stays untouched.
    if (process.platform !== "darwin" || input.type !== "keyDown" || input.isAutoRepeat) return;
    if (!input.meta || input.control || input.alt) return;
    const lowerKey = input.key.toLowerCase();
    if (lowerKey === "w") {
      event.preventDefault();
      params.pushToWindow(win, "veloom:workbench:windowCommand", {
        windowId: params.windowId,
        command: input.shift ? "close_window" : "close_active_tab",
      });
      return;
    }
    if (lowerKey === "t" && !input.shift) {
      event.preventDefault();
      params.pushToWindow(win, "veloom:workbench:windowCommand", {
        windowId: params.windowId,
        command: "new_tab",
      });
    }
  });
  win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      releaseWindowFileWatchers(params.rt, params.windowId);
      params.onNavigationReset?.();
      try {
        win.setOpacity?.(1);
      } catch {
        // ignore
      }
    }
  });
  win.webContents.on("did-finish-load", () => {
    params.onReadyToSync();
  });

  loadWorkbenchUi();
  return win;
}

export function collectPreviewFilePaths(tabs: readonly WorkbenchSerializedTab[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const tab of tabs) {
    if (tab.kind !== "preview") continue;
    const raw = tab.entry.path?.trim();
    if (!raw) continue;
    const key = normalizePathForCompare(raw);
    if (seen.has(key)) continue;
    seen.add(key);
    paths.push(raw);
  }
  return paths;
}

export function buildWorkbenchWindowSummaries(params: {
  mainWindow: BrowserWindow | null | undefined;
  mainGroup: WorkbenchGroupSnapshot;
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
}): WorkbenchWindowSummary[] {
  const { mainWindow, mainGroup, detached } = params;
  const mainActive = mainGroup.tabs.find((tab) => tab.id === mainGroup.activeTabId);
  const mainBounds =
    mainWindow && !mainWindow.isDestroyed?.()
      ? safeGetWindowBounds(mainWindow, { x: 0, y: 0, width: 1360, height: 860 })
      : undefined;
  const summaries: WorkbenchWindowSummary[] = [
    {
      windowId: "main",
      projectId: mainGroup.projectId,
      projectRoot: mainGroup.projectRoot,
      projectName: mainGroup.projectName,
      title: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.mainWindowLabel),
      tabCount: mainGroup.tabs.filter(isDetachableWorkbenchTab).length,
      activeTabId: mainGroup.activeTabId,
      activeTabTitle: mainActive?.title,
      openFilePaths: collectPreviewFilePaths(mainGroup.tabs),
      focused: Boolean(mainWindow && !mainWindow.isDestroyed?.() && mainWindow.isFocused?.()),
      bounds: mainBounds,
      ...(mainGroup.mainNavTab !== undefined ? { mainNavTab: mainGroup.mainNavTab } : {}),
      activeSessionId: mainGroup.activeSessionId,
      ...(mainGroup.activeSessionTitle !== undefined
        ? { activeSessionTitle: mainGroup.activeSessionTitle }
        : {}),
    },
  ];
  for (const record of detached.values()) {
    const activeTab = record.group.tabs.find((tab) => tab.id === record.group.activeTabId);
    record.bounds = safeGetWindowBounds(record.win, record.bounds);
    summaries.push({
      windowId: record.windowId,
      projectId: record.group.projectId,
      projectRoot: record.group.projectRoot,
      projectName: record.group.projectName,
      title: resolveWorkbenchWindowTitle(record.group.projectName),
      tabCount: record.group.tabs.filter(isDetachableWorkbenchTab).length,
      activeTabId: record.group.activeTabId,
      activeTabTitle: activeTab?.title,
      openFilePaths: collectPreviewFilePaths(record.group.tabs),
      focused: Boolean(record.win && !record.win.isDestroyed?.() && record.win.isFocused?.()),
      bounds: record.bounds,
      ...(record.group.originKind !== undefined ? { originKind: record.group.originKind } : {}),
      ...(record.group.originSessionId !== undefined
        ? { originSessionId: record.group.originSessionId }
        : {}),
      activeSessionId: record.group.activeSessionId,
    });
  }
  return summaries;
}

export interface WorkbenchStatePayloadExtras {
  expandMainPane?: boolean;
  collapseMainPane?: boolean;
  dockTargetSessionId?: string | null;
  dockToProjectId?: string | null;
  dockSpaceFile?: WorkbenchDockSpaceFileTarget;
  dockIncomingTabs?: WorkbenchSerializedTab[];
  dockActiveTabId?: string;
  dockInsertIndex?: number;
}

export function buildWorkbenchStatePayload(params: {
  windowId: WorkbenchWindowId;
  mainGroup: WorkbenchGroupSnapshot;
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
  windows: WorkbenchWindowSummary[];
  dropTarget: WorkbenchDropTargetState | null;
  maxDetachedWindows: number;
  revision: number;
  reason?: WorkbenchStateUpdateReason;
  recentSessions?: WorkbenchSessionBrief[];
  extras?: WorkbenchStatePayloadExtras;
}): WorkbenchStateUpdatePayload {
  const {
    windowId,
    mainGroup,
    detached,
    windows,
    dropTarget,
    maxDetachedWindows,
    revision,
    reason,
    recentSessions,
    extras,
  } = params;
  const group =
    windowId === "main"
      ? cloneWorkbenchGroup(mainGroup)
      : detached.has(windowId)
        ? cloneWorkbenchGroup(detached.get(windowId)!.group)
        : {
            windowId,
            projectId: null,
            projectRoot: null,
            projectName: null,
            activeSessionId: null,
            tabs: [],
            activeTabId: "",
            revision,
          };
  return {
    windowId,
    group,
    windows,
    dropTarget,
    maxDetachedWindows,
    ...(reason ? { reason } : {}),
    ...(recentSessions !== undefined ? { recentSessions } : {}),
    ...(extras?.expandMainPane !== undefined ? { expandMainPane: extras.expandMainPane } : {}),
    ...(extras?.collapseMainPane !== undefined ? { collapseMainPane: extras.collapseMainPane } : {}),
    ...(extras?.dockTargetSessionId !== undefined ? { dockTargetSessionId: extras.dockTargetSessionId } : {}),
    ...(extras?.dockToProjectId !== undefined ? { dockToProjectId: extras.dockToProjectId } : {}),
    ...(extras?.dockSpaceFile !== undefined ? { dockSpaceFile: structuredClone(extras.dockSpaceFile) } : {}),
    ...(extras?.dockIncomingTabs !== undefined
      ? { dockIncomingTabs: extras.dockIncomingTabs.map(cloneWorkbenchTab) }
      : {}),
    ...(extras?.dockActiveTabId !== undefined ? { dockActiveTabId: extras.dockActiveTabId } : {}),
    ...(extras?.dockInsertIndex !== undefined ? { dockInsertIndex: extras.dockInsertIndex } : {}),
  };
}

export function buildWorkbenchDropZoneCandidates(params: {
  mainWindow: BrowserWindow | null | undefined;
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
  focusOrder: readonly WorkbenchWindowId[];
  getDropZones: (windowId: WorkbenchWindowId) => WorkbenchDropZonesPayload | null;
}): DropZoneCandidate[] {
  const { mainWindow, detached, focusOrder, getDropZones } = params;
  const focusedIds: WorkbenchWindowId[] = [];
  for (const [windowId, record] of detached.entries()) {
    if (record.win && !record.win.isDestroyed?.() && record.win.isFocused?.()) focusedIds.push(windowId);
  }
  if (mainWindow && !mainWindow.isDestroyed?.() && mainWindow.isFocused?.()) {
    focusedIds.push("main");
  }
  const orderedIds = orderWindowIdsFrontToBack({
    focusedIds,
    focusOrder,
    detachedIds: Array.from(detached.keys()),
  });

  const headless = isHeadlessSmokeEnv();
  const candidates: DropZoneCandidate[] = [];
  for (const windowId of orderedIds) {
    const zones = getDropZones(windowId);
    if (!zones) continue;
    if (windowId === "main") {
      if (!mainWindow || mainWindow.isDestroyed?.()) continue;
      candidates.push({
        windowId: "main",
        contentBounds: safeGetContentBounds(mainWindow, { x: 0, y: 0, width: 1360, height: 860 }),
        zones,
        visible: headless ? true : (mainWindow.isVisible?.() ?? true),
        minimized: mainWindow.isMinimized?.() ?? false,
      });
    } else {
      const record = detached.get(windowId);
      if (!record) continue;
      candidates.push({
        windowId,
        contentBounds: safeGetContentBounds(record.win, record.bounds),
        zones,
        visible: headless ? true : record.win ? (record.win.isVisible?.() ?? true) : true,
        minimized: record.win ? (record.win.isMinimized?.() ?? false) : false,
      });
    }
  }
  return candidates;
}

export function stripUnownedTerminalTabs(
  rt: MainRuntime,
  tabs: readonly WorkbenchSerializedTab[],
  ownerWindowId: WorkbenchWindowId
): void {
  const tm = rt.terminalManager;
  for (const tab of tabs) {
    if (tab.kind === "terminal" && tab.ptySessionId && tm?.getOwner?.(tab.ptySessionId) !== ownerWindowId) {
      delete tab.ptySessionId;
    }
  }
}

export function transferTerminalTabsOwnership(
  rt: MainRuntime,
  tabs: readonly WorkbenchSerializedTab[],
  sourceWindowId: WorkbenchWindowId,
  targetWindowId: WorkbenchWindowId,
  snapshots?: WorkbenchTransferSnapshotMap
): void {
  const tm = rt.terminalManager;
  for (const tab of tabs) {
    if (tab.kind !== "terminal") continue;
    const snap = snapshots?.[tab.id];
    const ptyId = tab.ptySessionId || (snap?.kind === "terminal" ? snap.ptySessionId : undefined);
    if (!ptyId) continue;
    if (sourceWindowId !== "main" && tm?.getOwner?.(ptyId) !== sourceWindowId) {
      delete tab.ptySessionId;
      continue;
    }
    if (!tab.ptySessionId) tab.ptySessionId = ptyId;
    tm?.setOwner?.(ptyId, targetWindowId);
  }
}

export function sanitizeRestoredWindowTabs(
  rt: MainRuntime,
  entry: WorkbenchPersistedDetachedWindow
): WorkbenchSerializedTab[] {
  const tm = rt.terminalManager;
  return entry.tabs.filter(isDetachableWorkbenchTab).map((rawTab) => {
    const cloned = cloneWorkbenchTab(rawTab);
    if (cloned.kind === "terminal" && cloned.ptySessionId && !tm?.getOwner?.(cloned.ptySessionId)) {
      delete cloned.ptySessionId;
    }
    return cloned;
  });
}

export function buildRestoredDetachedGroup(params: {
  windowId: DetachedWorkbenchWindowId;
  entry: WorkbenchPersistedDetachedWindow;
  tabs: WorkbenchSerializedTab[];
  revision: number;
}): WorkbenchGroupSnapshot {
  const { windowId, entry, tabs, revision } = params;
  return {
    windowId,
    projectId: entry.projectId,
    projectRoot: entry.projectRoot,
    projectName: entry.projectName,
    activeSessionId: entry.activeSessionId,
    ...(entry.originKind !== undefined ? { originKind: entry.originKind } : {}),
    ...(entry.originSessionId !== undefined ? { originSessionId: entry.originSessionId } : {}),
    tabs,
    activeTabId: tabs.some((tab) => tab.id === entry.activeTabId) ? entry.activeTabId : tabs[0]!.id,
    revision,
  };
}

export function isWholeDetachedWindowTabSet(
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>,
  sourceWindowId: WorkbenchWindowId,
  tabIds: readonly string[]
): boolean {
  if (!isDetachedWorkbenchWindowId(sourceWindowId)) return false;
  const record = detached.get(sourceWindowId);
  if (!record) return false;
  const detachable = record.group.tabs.filter(isDetachableWorkbenchTab);
  if (detachable.length === 0) return false;
  const draggedSet = new Set(tabIds);
  return detachable.every((tab) => draggedSet.has(tab.id));
}

export function buildGroupFromSyncRequest(
  windowId: WorkbenchWindowId,
  snapshot: WorkbenchSyncMainGroupRequest,
  revision: number
): WorkbenchGroupSnapshot {
  return {
    windowId,
    projectId: snapshot.projectId,
    projectRoot: snapshot.projectRoot,
    projectName: snapshot.projectName,
    activeSessionId: snapshot.activeSessionId,
    ...(snapshot.activeSessionTitle !== undefined ? { activeSessionTitle: snapshot.activeSessionTitle } : {}),
    ...(snapshot.mainNavTab !== undefined ? { mainNavTab: snapshot.mainNavTab } : {}),
    tabs: snapshot.tabs.map(cloneWorkbenchTab),
    activeTabId: snapshot.activeTabId,
    revision,
  };
}

export function resolveSourceFallbackBounds(
  mainWindow: BrowserWindow | null | undefined,
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>,
  sourceWindowId: WorkbenchWindowId
): WorkbenchBounds | null {
  const sourceWin = sourceWindowId === "main" ? mainWindow : detached.get(sourceWindowId)?.win;
  if (sourceWin && !sourceWin.isDestroyed?.()) {
    return safeGetWindowBounds(sourceWin, { x: 120, y: 120, width: 720, height: 760 });
  }
  return isDetachedWorkbenchWindowId(sourceWindowId) ? (detached.get(sourceWindowId)?.bounds ?? null) : null;
}

export function pickPreferredTabId(
  tabs: readonly WorkbenchSerializedTab[],
  ...candidates: Array<string | undefined>
): string {
  for (const id of candidates) {
    if (id && tabs.some((tab) => tab.id === id)) return id;
  }
  return tabs[0]?.id ?? "";
}

export function isHeadlessSmokeEnv(): boolean {
  return (
    process.env.VELOOM_HEADLESS === "1" ||
    (process.env.VELOOM_SMOKE_TEST === "1" && process.env.VELOOM_INTERACTIVE_SMOKE !== "1")
  );
}

export function focusBrowserWindowSafe(win: BrowserWindow | null | undefined): void {
  if (isHeadlessSmokeEnv() || !win || win.isDestroyed?.()) return;
  try {
    if (win.isMinimized?.()) win.restore();
    win.show();
    win.focus();
  } catch {
    // ignore
  }
}

export function boundsEqual(a: WorkbenchBounds, b: WorkbenchBounds): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function resolveHubHostAdapter(params: {
  rt: MainRuntime;
  maxDetachedWindows: number;
  overrides?: Partial<WorkbenchWindowHostAdapter>;
  detached: ReadonlyMap<DetachedWorkbenchWindowId, DetachedWindowRecord>;
  isHeadless: () => boolean;
  isDarkTheme: () => boolean;
  pushToWindow: <C extends VeloomPushChannel>(
    win: BrowserWindow | null | undefined,
    channel: C,
    payload: VeloomPushEventMap[C]
  ) => boolean;
}): WorkbenchWindowHostAdapter {
  const { rt, maxDetachedWindows, overrides, detached, isHeadless, isDarkTheme, pushToWindow } = params;
  return {
    createDetachedWindow:
      overrides?.createDetachedWindow ??
      ((createParams) =>
        createDetachedWorkbenchWindow({
          rt,
          windowId: createParams.windowId,
          bounds: createParams.bounds,
          title: createParams.title,
          hidden: isHeadless(),
          dark: isDarkTheme(),
          shouldAllowDestroy: () => {
            const rec = detached.get(createParams.windowId);
            return !rec || rec.allowDestroy;
          },
          pushToWindow,
          onUserCloseAttempt: createParams.onUserCloseAttempt,
          onClosed: createParams.onClosed,
          onFocused: createParams.onFocused,
          onBoundsChanged: createParams.onBoundsChanged,
          onReadyToSync: createParams.onReadyToSync,
          onNavigationReset: createParams.onNavigationReset,
          onCrashCleanup: createParams.onCrashCleanup,
        })),
    getCursorScreenPoint: overrides?.getCursorScreenPoint,
    getDisplayResolver: overrides?.getDisplayResolver,
    createGhostOverlay: overrides?.createGhostOverlay,
    confirmDirtyClose: overrides?.confirmDirtyClose,
    confirmCrossProjectClose: overrides?.confirmCrossProjectClose,
    isDarkTheme: overrides?.isDarkTheme,
    isHeadless: overrides?.isHeadless,
    focusMainWindow: overrides?.focusMainWindow,
    sendPushEvent: overrides?.sendPushEvent,
    now: overrides?.now,
    transferTtlMs: overrides?.transferTtlMs,
    maxDetachedWindows,
  };
}
