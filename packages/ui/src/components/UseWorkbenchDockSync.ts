import type { FileEntry } from "@veloom/shared";
import { isMindMapFileName, isOfficeDocExt, isSpreadsheetExt } from "@veloom/shared/AttachmentTypes.js";
import { t as translate } from "@veloom/shared/I18n.js";
import {
  MAX_DETACHED_WORKBENCH_WINDOWS,
  type WorkbenchDockSpaceFileTarget,
  type WorkbenchDropTargetState,
  type WorkbenchMainNavTab,
  type WorkbenchOriginKind,
  type WorkbenchSerializedTab,
  type WorkbenchSessionBrief,
  type WorkbenchStateUpdatePayload,
  type WorkbenchSyncMainGroupRequest,
  type WorkbenchTransferSnapshot,
  type WorkbenchTransferSnapshotMap,
  type WorkbenchWindowId,
  type WorkbenchWindowSummary,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import { pushFloatingToast } from "./FloatingToast.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { getDetachableTabIds } from "./RightWorkbenchTabActions.js";
import type { RightTabItem } from "./RightWorkbenchTypes.js";
import {
  buildMainSyncFingerprint,
  buildOtherWindowOptions,
  buildWorkbenchDockContext,
  executeDockWindowWithConfirm,
  type OtherWorkbenchWindowOption,
  resolveDockTargetTabIds,
  type WorkbenchDockActionOptions,
  type WorkbenchDockContext,
  type WorkbenchDockTargetSessionParams,
} from "./WorkbenchDockRoutingHelpers.js";

export {
  forwardWorkbenchActionToMainChat,
  type OtherWorkbenchWindowOption,
  type WorkbenchDockActionOptions,
  type WorkbenchDockContext,
  type WorkbenchDockTargetSessionParams,
} from "./WorkbenchDockRoutingHelpers.js";

const TERMINAL_MIGRATION_TTL_MS = 15_000;
const migratingTerminals = new Map<string, number>();
const terminalPtySessions = new Map<string, string>();
const browserTabWebContentsIds = new Map<string, number>();
const tabTransferCollectors = new Map<
  string,
  () => WorkbenchTransferSnapshot | null | Promise<WorkbenchTransferSnapshot | null>
>();

export function markTerminalMigrating(tabId: string): void {
  if (!tabId) return;
  migratingTerminals.set(tabId, Date.now());
}

export function unmarkTerminalMigrating(tabId: string): void {
  migratingTerminals.delete(tabId);
}

export function isTerminalMigrating(tabId: string): boolean {
  const ts = migratingTerminals.get(tabId);
  if (ts === undefined) return false;
  if (Date.now() - ts > TERMINAL_MIGRATION_TTL_MS) {
    migratingTerminals.delete(tabId);
    return false;
  }
  return true;
}

export function consumeTerminalMigrating(tabId: string): boolean {
  const active = isTerminalMigrating(tabId);
  migratingTerminals.delete(tabId);
  return active;
}

export function clearAllMigratingTerminals(): void {
  migratingTerminals.clear();
}

export function recordTerminalPtySession(tabId: string, ptySessionId: string): void {
  if (tabId && ptySessionId) {
    terminalPtySessions.set(tabId, ptySessionId);
  }
}

export function getTerminalPtySession(tabId: string): string | undefined {
  return terminalPtySessions.get(tabId);
}

export function removeTerminalPtySession(tabId: string): void {
  terminalPtySessions.delete(tabId);
}

export function registerBrowserTabWebContentsId(tabId: string, webContentsId: number | null): () => void {
  if (!tabId) return () => {};
  if (webContentsId === null) {
    browserTabWebContentsIds.delete(tabId);
  } else {
    browserTabWebContentsIds.set(tabId, webContentsId);
  }
  return () => {
    if (webContentsId === null || browserTabWebContentsIds.get(tabId) === webContentsId) {
      browserTabWebContentsIds.delete(tabId);
    }
  };
}

export function registerTabTransferCollector(
  tabId: string,
  collector: () => WorkbenchTransferSnapshot | null | Promise<WorkbenchTransferSnapshot | null>
): () => void {
  if (!tabId) return () => {};
  tabTransferCollectors.set(tabId, collector);
  return () => {
    if (tabTransferCollectors.get(tabId) === collector) {
      tabTransferCollectors.delete(tabId);
    }
  };
}

export async function consumeTabTransferSnapshot(tabId: string): Promise<WorkbenchTransferSnapshot | null> {
  if (!tabId) return null;
  const consume = tryGetVeloomClient()?.workbench?.consumeTransfer;
  if (typeof consume !== "function") return null;
  try {
    const res = await consume(tabId);
    return res?.ok ? (res.snapshot ?? null) : null;
  } catch {
    return null;
  }
}

const REAL_SCROLLABLE_SELECTOR =
  ".cm-scroller, .mde-preview, .mde-textarea, .mdxeditor-root-contenteditable, .word-scroll, .pdf-scroll, .dp-scroll, [data-scroll-host='true']";

function findScrollableHost(root: HTMLElement | null): HTMLElement | null {
  if (!root) return null;
  const matched = root.querySelectorAll<HTMLElement>(REAL_SCROLLABLE_SELECTOR);
  for (const el of matched) {
    if (el.scrollHeight > el.clientHeight) return el;
  }
  if (matched[0]) return matched[0];
  const candidates = root.querySelectorAll<HTMLElement>("div, section, article, main, textarea");
  for (const el of candidates) {
    if (el.scrollHeight > el.clientHeight + 2) {
      const overflowY =
        typeof window !== "undefined" && typeof window.getComputedStyle === "function"
          ? window.getComputedStyle(el).overflowY
          : "";
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return el;
    }
  }
  return root;
}

export function usePreviewTransferSync(
  entry: FileEntry,
  rootRef: RefObject<HTMLElement | null>,
  mode?: MarkdownEditorMode,
  onRestoreMode?: (mode: MarkdownEditorMode) => void,
  loading = false
): void {
  const tabId = `preview:${entry.path}`;
  const filePath = entry.path;
  const kind: "mindmap" | "office" | "text" = isMindMapFileName(entry.name)
    ? "mindmap"
    : isOfficeDocExt(entry.ext) || isSpreadsheetExt(entry.ext)
      ? "office"
      : "text";
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const onRestoreModeRef = useRef(onRestoreMode);
  onRestoreModeRef.current = onRestoreMode;
  const consumedForTabRef = useRef<string | null>(null);

  useEffect(() => {
    return registerTabTransferCollector(tabId, () => {
      const scroller = findScrollableHost(rootRef.current);
      const scrollTop = scroller ? Math.max(0, Math.round(scroller.scrollTop)) : 0;
      if (kind === "mindmap") {
        return { kind: "mindmap", filePath };
      }
      if (kind === "office") {
        return { kind: "office", filePath, scrollTop };
      }
      return { kind: "text", filePath, scrollTop, mode: modeRef.current };
    });
  }, [tabId, filePath, kind, rootRef]);

  useEffect(() => {
    if (loading) return;
    if (consumedForTabRef.current === tabId) return;
    consumedForTabRef.current = tabId;
    let active = true;
    void consumeTabTransferSnapshot(tabId).then((snapshot) => {
      if (!active || !snapshot) return;
      if (snapshot.kind === "text" && snapshot.mode) {
        onRestoreModeRef.current?.(snapshot.mode);
      }
      const targetScrollTop =
        (snapshot.kind === "text" || snapshot.kind === "office") &&
        typeof snapshot.scrollTop === "number" &&
        snapshot.scrollTop > 0
          ? snapshot.scrollTop
          : 0;
      if (targetScrollTop > 0) {
        requestAnimationFrame(() => {
          if (!active) return;
          const scroller = findScrollableHost(rootRef.current);
          if (scroller) scroller.scrollTop = targetScrollTop;
        });
      }
    });
    return () => {
      active = false;
    };
  }, [tabId, rootRef, loading]);
}

export async function captureTransferSnapshotsForTabs(
  tabs: readonly RightTabItem[],
  tabIds: readonly string[]
): Promise<WorkbenchTransferSnapshotMap> {
  const idSet = new Set(tabIds);
  const snapshots: WorkbenchTransferSnapshotMap = {};
  for (const tab of tabs) {
    if (!idSet.has(tab.id)) continue;
    const collector = tabTransferCollectors.get(tab.id);
    if (collector) {
      try {
        const custom = await collector();
        if (custom) {
          snapshots[tab.id] = custom;
          continue;
        }
      } catch {
        // fall through to default tab snapshot capture
      }
    }
    if (tab.kind === "terminal") {
      const sid = tab.ptySessionId || getTerminalPtySession(tab.id);
      if (sid) {
        snapshots[tab.id] = { kind: "terminal", ptySessionId: sid };
      }
    } else if (tab.kind === "preview") {
      if (isMindMapFileName(tab.entry.name)) {
        snapshots[tab.id] = { kind: "mindmap", filePath: tab.entry.path };
      } else if (isOfficeDocExt(tab.entry.ext) || isSpreadsheetExt(tab.entry.ext)) {
        snapshots[tab.id] = { kind: "office", filePath: tab.entry.path };
      } else {
        snapshots[tab.id] = {
          kind: "text",
          filePath: tab.entry.path,
          mode: tab.initialMode,
        };
      }
    } else if (tab.kind === "browser") {
      snapshots[tab.id] = {
        kind: "browser",
        currentUrl: tab.currentUrl || tab.initialUrl,
      };
    } else if (tab.kind === "artifact") {
      snapshots[tab.id] = {
        kind: "artifact",
        lang: tab.lang,
        code: tab.code,
        location: tab.location,
      };
    }
  }
  return snapshots;
}

export interface PrepareMigrationResult {
  ok: boolean;
  cancelled?: boolean;
  hadPrompt?: boolean;
  transferSnapshots: WorkbenchTransferSnapshotMap;
  migratedTerminalTabIds: string[];
}

export async function prepareTabsForMigration(
  tabs: readonly RightTabItem[],
  tabIds: readonly string[],
  options?: { markTerminals?: boolean }
): Promise<PrepareMigrationResult> {
  const idSet = new Set(tabIds);
  const migratingTabs = tabs.filter((tab) => idSet.has(tab.id));
  if (migratingTabs.length === 0) {
    return { ok: false, transferSnapshots: {}, migratedTerminalTabIds: [] };
  }
  let hadPrompt = false;

  // 1. Flush autosaves and guard manual-dirty editors (Office/Excel/PPT/PDF) or failed saves
  for (const tab of migratingTabs) {
    if (tab.kind !== "preview") continue;
    const flushed = await flushAllAutoSaves(`workbench:${tab.entry.path}`);
    if (!flushed) {
      hadPrompt = true;
      const proceed = await confirmAction({
        title: translate("dr.wb.dirtyTransferTitle"),
        description: translate("dr.wb.dirtyTransferDesc", { title: tab.title }),
        confirmLabel: translate("dr.wb.dirtyTransferDiscardAndMove"),
        tone: "danger",
      });
      if (!proceed) {
        return { ok: false, cancelled: true, hadPrompt, transferSnapshots: {}, migratedTerminalTabIds: [] };
      }
    }
  }

  // 2. Guard active BrowserBridge CDP automation before destroying/re-mounting <webview>
  const migratingBrowsers = migratingTabs.filter((tab) => tab.kind === "browser");
  if (migratingBrowsers.length > 0) {
    const bridge = tryGetVeloomClient()?.browserBridge;
    if (typeof bridge?.getState === "function") {
      const bridgeState = await bridge.getState().catch(() => null);
      if (bridgeState && bridgeState.phase !== "idle") {
        const controlledWcId = bridgeState.tabWebContentsId;
        const affectsControlledTab =
          controlledWcId === null ||
          migratingBrowsers.some((tab) => {
            const knownWcId = browserTabWebContentsIds.get(tab.id);
            return knownWcId === undefined || knownWcId === controlledWcId;
          });
        if (affectsControlledTab) {
          hadPrompt = true;
          const stopAndMove = await confirmAction({
            title: translate("dr.wb.browserBridgeActiveTitle"),
            description: translate("dr.wb.browserBridgeActiveDesc"),
            confirmLabel: translate("dr.wb.browserBridgeStopAndMove"),
            tone: "danger",
          });
          if (!stopAndMove) {
            return {
              ok: false,
              cancelled: true,
              hadPrompt,
              transferSnapshots: {},
              migratedTerminalTabIds: [],
            };
          }
          if (typeof bridge.cancel === "function") {
            await bridge.cancel().catch(() => {});
          }
        }
      }
    }
  }

  // 3. Capture stateful transfer snapshots and mark migrating terminals
  const transferSnapshots = await captureTransferSnapshotsForTabs(migratingTabs, tabIds);
  const migratedTerminalTabIds: string[] = [];
  if (options?.markTerminals !== false) {
    for (const tab of migratingTabs) {
      if (tab.kind === "terminal") {
        markTerminalMigrating(tab.id);
        migratedTerminalTabIds.push(tab.id);
      }
    }
  }

  return { ok: true, hadPrompt, transferSnapshots, migratedTerminalTabIds };
}

export function rollbackMigratingTerminals(tabIds: readonly string[]): void {
  for (const tabId of tabIds) unmarkTerminalMigrating(tabId);
}

export interface RightWorkbenchTabStripDockProps {
  windowId: WorkbenchWindowId;
  detached: boolean;
  otherWindows: OtherWorkbenchWindowOption[];
  dockContext: WorkbenchDockContext;
  dropTarget: WorkbenchDropTargetState | null;
  onDetachTab: (tabId: string) => void;
  onDetachAll: () => void;
  onMoveTabToWindow: (tabId: string, targetWindowId: WorkbenchWindowId) => void;
  onDockToMain?: (options?: WorkbenchDockActionOptions) => void;
  onReorderTab: (fromIndex: number, toIndex: number) => void;
  onRequestTearOffStart: (mode: "tab" | "pane", tabIds: string[]) => Promise<boolean>;
  onPrepareTearOffDrop: (
    mode: "tab" | "pane",
    tabIds: string[],
    dropTarget: WorkbenchDropTargetState | null
  ) => Promise<PrepareMigrationResult>;
  onGetTransferSnapshots: (tabIds: readonly string[]) => Promise<WorkbenchTransferSnapshotMap>;
}

export interface WorkbenchDockSyncApi {
  windows: WorkbenchWindowSummary[];
  otherWindows: OtherWorkbenchWindowOption[];
  recentSessions: WorkbenchSessionBrief[];
  dockContext: WorkbenchDockContext;
  dropTarget: WorkbenchDropTargetState | null;
  edgeDockActive: boolean;
  maxDetachedWindows: number;
  detachTab: (tabId: string) => Promise<boolean>;
  detachAll: () => Promise<boolean>;
  moveTabToWindow: (
    tabId: string,
    targetWindowId: WorkbenchWindowId,
    insertIndex?: number
  ) => Promise<boolean>;
  dockToMain: (options?: WorkbenchDockActionOptions) => Promise<boolean>;
  requestTearOffStart: (mode: "tab" | "pane", tabIds: string[]) => Promise<boolean>;
  prepareTearOffDrop: (
    mode: "tab" | "pane",
    tabIds: string[],
    dropTarget: WorkbenchDropTargetState | null
  ) => Promise<PrepareMigrationResult>;
  captureSnapshotsForTabs: (tabIds: readonly string[]) => Promise<WorkbenchTransferSnapshotMap>;
  tabStripProps: RightWorkbenchTabStripDockProps;
}

export interface UseWorkbenchDockSyncOptions {
  windowId: WorkbenchWindowId;
  detached: boolean;
  projectId: string | null;
  projectRoot: string | null;
  projectName: string | null;
  activeSessionId: string | null | undefined;
  activeSessionTitle?: string | null;
  mainNavTab?: WorkbenchMainNavTab;
  tabs: RightTabItem[];
  activeTabId: string;
  enabled?: boolean;
  syncOutbound?: boolean;
  onApplyRemoteGroup: (payload: WorkbenchStateUpdatePayload) => void;
  onReorderTab: (fromIndex: number, toIndex: number) => void;
  onExpandMainPane?: () => void;
  onCollapseMainPane?: () => void;
  onDockSpaceFile?: (target: WorkbenchDockSpaceFileTarget, dockToProjectId?: string | null) => void;
  onDockTargetSession?: (params: WorkbenchDockTargetSessionParams) => void;
}

function enrichTerminalTabsForSync(tabs: readonly RightTabItem[]): WorkbenchSerializedTab[] {
  return tabs.map((tab) => {
    if (tab.kind !== "terminal") return tab;
    const ptySessionId = tab.ptySessionId || getTerminalPtySession(tab.id);
    return ptySessionId ? { ...tab, ptySessionId } : tab;
  });
}

export function useWorkbenchDockSync({
  windowId,
  detached,
  projectId,
  projectRoot,
  projectName,
  activeSessionId,
  activeSessionTitle,
  mainNavTab,
  tabs,
  activeTabId,
  enabled = true,
  syncOutbound = enabled,
  onApplyRemoteGroup,
  onReorderTab,
  onExpandMainPane,
  onCollapseMainPane,
  onDockSpaceFile,
  onDockTargetSession,
}: UseWorkbenchDockSyncOptions): WorkbenchDockSyncApi {
  const [windows, setWindows] = useState<WorkbenchWindowSummary[]>([]);
  const [recentSessions, setRecentSessions] = useState<WorkbenchSessionBrief[]>([]);
  const [originKind, setOriginKind] = useState<WorkbenchOriginKind | null>(null);
  const [originSessionId, setOriginSessionId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<WorkbenchDropTargetState | null>(null);
  const [maxDetachedWindows, setMaxDetachedWindows] = useState(MAX_DETACHED_WORKBENCH_WINDOWS);

  const windowsRef = useRef(windows);
  windowsRef.current = windows;
  const projectNameRef = useRef(projectName);
  projectNameRef.current = projectName;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const onApplyRemoteGroupRef = useRef(onApplyRemoteGroup);
  onApplyRemoteGroupRef.current = onApplyRemoteGroup;
  const onExpandMainPaneRef = useRef(onExpandMainPane);
  onExpandMainPaneRef.current = onExpandMainPane;
  const onCollapseMainPaneRef = useRef(onCollapseMainPane);
  onCollapseMainPaneRef.current = onCollapseMainPane;
  const onDockSpaceFileRef = useRef(onDockSpaceFile);
  onDockSpaceFileRef.current = onDockSpaceFile;
  const onDockTargetSessionRef = useRef(onDockTargetSession);
  onDockTargetSessionRef.current = onDockTargetSession;
  const onReorderTabRef = useRef(onReorderTab);
  onReorderTabRef.current = onReorderTab;

  const hydratedRef = useRef(!detached);
  const lastRemoteRevisionRef = useRef<number>(-1);
  const lastSyncedFingerprintRef = useRef<string>("");
  const lastSyncedMainTabsRef = useRef<{ tabs: WorkbenchSerializedTab[]; activeTabId: string } | null>(null);

  // Subscribe to Hub state & drop-target updates + initial hydration
  useEffect(() => {
    if (!enabled) return;
    const api = tryGetVeloomClient()?.workbench;
    if (!api) return;
    let active = true;

    const handlePayload = (payload: WorkbenchStateUpdatePayload, isInitialFetch: boolean) => {
      if (!active || !payload) return;
      if (Array.isArray(payload.windows)) setWindows(payload.windows);
      if (typeof payload.maxDetachedWindows === "number" && payload.maxDetachedWindows > 0) {
        setMaxDetachedWindows(payload.maxDetachedWindows);
      }
      if (payload.dropTarget !== undefined) {
        const nextDrop =
          payload.dropTarget?.active && payload.dropTarget.targetWindowId === windowId
            ? payload.dropTarget
            : null;
        setDropTarget(nextDrop);
      }
      if (payload.windowId !== windowId) return;

      const rev = payload.group.revision;
      if (typeof rev === "number") {
        if (rev < lastRemoteRevisionRef.current) return;
        lastRemoteRevisionRef.current = rev;
      }

      if (Array.isArray(payload.recentSessions)) setRecentSessions(payload.recentSessions);
      if (payload.group.originKind !== undefined) setOriginKind(payload.group.originKind ?? null);
      if (payload.group.originSessionId !== undefined) {
        setOriginSessionId(payload.group.originSessionId ?? null);
      }

      if (!detached && payload.dockSpaceFile) {
        hydratedRef.current = true;
        onDockSpaceFileRef.current?.(payload.dockSpaceFile, payload.dockToProjectId ?? null);
        return;
      }

      const isTargetedMainDock =
        !detached && Boolean(payload.dockToProjectId || payload.dockTargetSessionId !== undefined);
      // Detached windows hydrate from initial getState, then only apply structural Hub mutations
      // (detach/merge/dock/close/restore/init) — never overwrite live tabs on "sync" or "focus" broadcasts.
      const shouldApplyGroup = isInitialFetch
        ? detached
        : payload.reason !== "sync" && payload.reason !== "focus" && !payload.dockToProjectId;
      if (shouldApplyGroup) {
        hydratedRef.current = true;
        const appliedTabs = enrichTerminalTabsForSync(
          payload.group.tabs.map((tab) =>
            tab.kind === "browser" ? { ...tab, initialUrl: tab.currentUrl } : tab
          ) as RightTabItem[]
        );
        const appliedActiveId =
          appliedTabs.find((tab) => tab.id === payload.group.activeTabId)?.id ?? appliedTabs[0]?.id ?? "";
        if (!detached) {
          lastSyncedMainTabsRef.current = { tabs: appliedTabs, activeTabId: appliedActiveId };
        }
        lastSyncedFingerprintRef.current = buildMainSyncFingerprint({
          projectId: payload.group.projectId,
          projectRoot: payload.group.projectRoot,
          projectName: payload.group.projectName,
          activeSessionId: payload.group.activeSessionId,
          ...(!detached
            ? {
                activeSessionTitle: payload.group.activeSessionTitle ?? null,
                mainNavTab: payload.group.mainNavTab,
              }
            : {}),
          tabs: appliedTabs,
          activeTabId: appliedActiveId,
        });
        onApplyRemoteGroupRef.current(payload);
      } else if (isInitialFetch) {
        hydratedRef.current = true;
      }

      if (isTargetedMainDock) {
        if (onDockTargetSessionRef.current) {
          onDockTargetSessionRef.current({
            targetSessionId: payload.dockTargetSessionId,
            dockToProjectId: payload.dockToProjectId ?? null,
            incomingTabs: payload.dockIncomingTabs,
            activeTabId: payload.dockActiveTabId,
            insertIndex: payload.dockInsertIndex,
          });
        } else if (payload.expandMainPane) {
          onExpandMainPaneRef.current?.();
        }
        return;
      }
      if (!detached && payload.expandMainPane) {
        onExpandMainPaneRef.current?.();
      }
      if (!detached && payload.collapseMainPane) {
        onCollapseMainPaneRef.current?.();
      }
    };

    if (typeof api.getState === "function") {
      void api
        .getState(windowId)
        .then((initial) => handlePayload(initial, true))
        .catch(() => {
          if (active) hydratedRef.current = true;
        });
    } else {
      hydratedRef.current = true;
    }

    const unsubState =
      typeof api.onStateUpdated === "function"
        ? api.onStateUpdated((payload) => handlePayload(payload, false))
        : undefined;
    const unsubDrop =
      typeof api.onDropTargetUpdated === "function"
        ? api.onDropTargetUpdated((state) => {
            if (!active) return;
            setDropTarget(state?.active && state.targetWindowId === windowId ? state : null);
          })
        : undefined;

    return () => {
      active = false;
      unsubState?.();
      unsubDrop?.();
    };
  }, [enabled, windowId, detached]);

  // Keep both main and detached window groups synchronized with Hub (echo-free via fingerprint match).
  // When main enters Loomi mode (syncOutbound === false), keep mainNavTab/activeSessionTitle synced
  // without overwriting Chat workbench tabs.
  useEffect(() => {
    if (!enabled || !hydratedRef.current) return;
    if (detached && !syncOutbound) return;
    const syncGroup = tryGetVeloomClient()?.workbench?.syncMainGroup;
    if (typeof syncGroup !== "function") return;
    const serializedTabs = syncOutbound
      ? enrichTerminalTabsForSync(tabs)
      : (lastSyncedMainTabsRef.current?.tabs ?? enrichTerminalTabsForSync(tabs));
    const effectiveActiveTabId = syncOutbound
      ? activeTabId
      : (lastSyncedMainTabsRef.current?.activeTabId ?? activeTabId);
    if (!detached && syncOutbound) {
      lastSyncedMainTabsRef.current = { tabs: serializedTabs, activeTabId: effectiveActiveTabId };
    }
    const payload: WorkbenchSyncMainGroupRequest = {
      projectId,
      projectRoot,
      projectName,
      activeSessionId: activeSessionId ?? null,
      ...(!detached && activeSessionTitle !== undefined ? { activeSessionTitle } : {}),
      ...(!detached && mainNavTab !== undefined ? { mainNavTab } : {}),
      tabs: serializedTabs,
      activeTabId: effectiveActiveTabId,
    };
    const fingerprint = buildMainSyncFingerprint(payload);
    if (fingerprint === lastSyncedFingerprintRef.current) return;
    lastSyncedFingerprintRef.current = fingerprint;
    void syncGroup(payload)
      .then((res) => {
        if (res && Array.isArray(res.windows)) setWindows(res.windows);
        if (res && Array.isArray(res.recentSessions)) setRecentSessions(res.recentSessions);
      })
      .catch(() => {});
  }, [
    enabled,
    syncOutbound,
    detached,
    projectId,
    projectRoot,
    projectName,
    activeSessionId,
    activeSessionTitle,
    mainNavTab,
    tabs,
    activeTabId,
  ]);

  const detachTabIds = useCallback(
    async (tabIds: string[]): Promise<boolean> => {
      const api = tryGetVeloomClient()?.workbench;
      if (!api?.detachTabs) return false;
      const detachable = tabIds.filter((id) => {
        const tab = tabsRef.current.find((t) => t.id === id);
        return Boolean(tab && tab.kind !== "guide");
      });
      if (detachable.length === 0) {
        pushFloatingToast(translate("dr.wb.noDetachableTabs"), { scope: "right" });
        return false;
      }

      const prep = await prepareTabsForMigration(tabsRef.current, detachable);
      if (!prep.ok) return false;

      try {
        const activeTarget = detachable.includes(activeTabIdRef.current)
          ? activeTabIdRef.current
          : detachable[0];
        const res = await api.detachTabs({
          sourceWindowId: windowId,
          tabIds: detachable,
          activeTabId: activeTarget,
          transferSnapshots: prep.transferSnapshots,
        });
        if (!res?.ok) {
          rollbackMigratingTerminals(prep.migratedTerminalTabIds);
          if (res?.errorCode === "max_windows_reached") {
            pushFloatingToast(translate("dr.wb.maxWindowsReached", { max: maxDetachedWindows }), {
              scope: "right",
              tone: "error",
            });
          } else if (res?.errorCode === "no_detachable_tabs") {
            pushFloatingToast(translate("dr.wb.noDetachableTabs"), { scope: "right" });
          } else {
            pushFloatingToast(translate("dr.wb.detachFailed", { error: res?.error || "unknown" }), {
              scope: "right",
              tone: "error",
            });
          }
          return false;
        }
        if (!detached) {
          const remainingDetachable = getDetachableTabIds(
            tabsRef.current.filter((t) => !detachable.includes(t.id))
          );
          if (remainingDetachable.length === 0) {
            onCollapseMainPaneRef.current?.();
          }
        }
        return true;
      } catch (err) {
        rollbackMigratingTerminals(prep.migratedTerminalTabIds);
        pushFloatingToast(
          translate("dr.wb.detachFailed", { error: err instanceof Error ? err.message : String(err) }),
          { scope: "right", tone: "error" }
        );
        return false;
      }
    },
    [windowId, detached, maxDetachedWindows]
  );

  const detachTab = useCallback((tabId: string) => detachTabIds([tabId]), [detachTabIds]);

  const detachAll = useCallback(() => detachTabIds(getDetachableTabIds(tabsRef.current)), [detachTabIds]);

  const moveTabToWindow = useCallback(
    async (tabId: string, targetWindowId: WorkbenchWindowId, insertIndex?: number): Promise<boolean> => {
      if (targetWindowId === windowId) return false;
      const api = tryGetVeloomClient()?.workbench;
      if (!api?.mergeTabs) return false;
      const prep = await prepareTabsForMigration(tabsRef.current, [tabId]);
      if (!prep.ok) return false;
      try {
        const res = await api.mergeTabs({
          sourceWindowId: windowId,
          targetWindowId,
          tabIds: [tabId],
          insertIndex,
          activateTabId: tabId,
          transferSnapshots: prep.transferSnapshots,
        });
        if (!res?.ok) {
          rollbackMigratingTerminals(prep.migratedTerminalTabIds);
          pushFloatingToast(translate("dr.wb.mergeFailed", { error: res?.error || "unknown" }), {
            scope: "right",
            tone: "error",
          });
          return false;
        }
        return true;
      } catch (err) {
        rollbackMigratingTerminals(prep.migratedTerminalTabIds);
        pushFloatingToast(
          translate("dr.wb.mergeFailed", { error: err instanceof Error ? err.message : String(err) }),
          { scope: "right", tone: "error" }
        );
        return false;
      }
    },
    [windowId]
  );

  const dockToMain = useCallback(
    async (options?: WorkbenchDockActionOptions): Promise<boolean> => {
      if (!detached || windowId === "main") return false;
      const api = tryGetVeloomClient()?.workbench;
      if (!api?.dockWindow) return false;
      const targetTabIds = resolveDockTargetTabIds(tabsRef.current, activeTabIdRef.current, options);
      const prep =
        targetTabIds.length > 0
          ? await prepareTabsForMigration(tabsRef.current, targetTabIds)
          : { ok: true, transferSnapshots: {}, migratedTerminalTabIds: [] };
      if (!prep.ok) return false;
      return executeDockWindowWithConfirm({
        api,
        windowId,
        transferSnapshots: prep.transferSnapshots,
        options,
        windows: windowsRef.current,
        projectName: projectNameRef.current,
        onRollback: () => rollbackMigratingTerminals(prep.migratedTerminalTabIds),
      });
    },
    [detached, windowId]
  );

  const requestTearOffStart = useCallback(
    async (_mode: "tab" | "pane", tabIds: string[]): Promise<boolean> => {
      // Non-blocking start check only; modal dirty/BrowserBridge confirmation runs on pointerup drop
      // (prepareTearOffDrop) so users can release the pointer to interact with confirmation dialogs.
      return tabIds.some((id) => tabsRef.current.some((tab) => tab.id === id && tab.kind !== "guide"));
    },
    []
  );

  const prepareTearOffDrop = useCallback(
    async (
      _mode: "tab" | "pane",
      tabIds: string[],
      dropTarget: WorkbenchDropTargetState | null
    ): Promise<PrepareMigrationResult> => {
      // Dropping onto source window's own strip or a cross-project blocked target is a guaranteed noop;
      // similarly, dropping ALL detachable tabs of a detached window onto empty desktop merely repositions
      // the existing window in place (lossless move_existing), so skip destructive migration prompts.
      const detachableIds = getDetachableTabIds(tabsRef.current);
      const isWholeDetachedDesktopMove =
        detached &&
        detachableIds.length > 0 &&
        detachableIds.every((id) => tabIds.includes(id)) &&
        (!dropTarget || !dropTarget.active || dropTarget.mode === "desktop");
      if (
        dropTarget?.blockedReason === "cross_project" ||
        (dropTarget?.mode === "tabstrip" && dropTarget.targetWindowId === windowId) ||
        isWholeDetachedDesktopMove
      ) {
        return { ok: true, transferSnapshots: {}, migratedTerminalTabIds: [] };
      }
      return prepareTabsForMigration(tabsRef.current, tabIds);
    },
    [windowId, detached]
  );

  const captureSnapshotsForTabs = useCallback(
    (tabIds: readonly string[]) => captureTransferSnapshotsForTabs(tabsRef.current, tabIds),
    []
  );

  const otherWindows = useMemo<OtherWorkbenchWindowOption[]>(
    () => buildOtherWindowOptions(windows, windowId),
    [windows, windowId]
  );

  const dockContext = useMemo<WorkbenchDockContext>(
    () =>
      buildWorkbenchDockContext({
        windows,
        tabs,
        activeTabId,
        originKind,
        originSessionId,
        recentSessions,
      }),
    [windows, tabs, activeTabId, originKind, originSessionId, recentSessions]
  );

  const edgeDockActive = Boolean(
    windowId === "main" &&
      dropTarget?.active &&
      dropTarget.mode === "edge" &&
      dropTarget.targetWindowId === "main"
  );

  const tabStripProps = useMemo<RightWorkbenchTabStripDockProps>(
    () => ({
      windowId,
      detached,
      otherWindows,
      dockContext,
      dropTarget,
      onDetachTab: (tabId) => {
        void detachTab(tabId);
      },
      onDetachAll: () => {
        void detachAll();
      },
      onMoveTabToWindow: (tabId, targetId) => {
        void moveTabToWindow(tabId, targetId);
      },
      onDockToMain: detached
        ? (options?: WorkbenchDockActionOptions) => {
            void dockToMain(options);
          }
        : undefined,
      onReorderTab: (from, to) => onReorderTabRef.current(from, to),
      onRequestTearOffStart: requestTearOffStart,
      onPrepareTearOffDrop: prepareTearOffDrop,
      onGetTransferSnapshots: captureSnapshotsForTabs,
    }),
    [
      windowId,
      detached,
      otherWindows,
      dockContext,
      dropTarget,
      detachTab,
      detachAll,
      moveTabToWindow,
      dockToMain,
      requestTearOffStart,
      prepareTearOffDrop,
      captureSnapshotsForTabs,
    ]
  );

  return {
    windows,
    otherWindows,
    recentSessions,
    dockContext,
    dropTarget,
    edgeDockActive,
    maxDetachedWindows,
    detachTab,
    detachAll,
    moveTabToWindow,
    dockToMain,
    requestTearOffStart,
    prepareTearOffDrop,
    captureSnapshotsForTabs,
    tabStripProps,
  };
}
