import { isChartFileName, isMindMapFileName } from "@veloom/shared/AttachmentTypes.js";
import type {
  WorkbenchDropTargetState,
  WorkbenchTransferSnapshotMap,
  WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import {
  ArrowLeftToLine,
  BarChart3,
  Bot,
  ClipboardList,
  CornerDownLeft,
  ExternalLink,
  Eye,
  FileDiff,
  FileImage,
  FileText,
  Folder,
  FolderTree,
  GitBranch,
  Globe,
  Maximize,
  MessagesSquare,
  Minimize,
  PanelRight,
  Plus,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import type React from "react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../app/UseLocale.js";
import styles from "./RightWorkbenchTabStrip.module.css";
import { IMAGE_EXTS, type RightTabItem } from "./RightWorkbenchTypes.js";
import {
  isCloseButtonTarget,
  measurePreviewBodyRect,
  resolveTabDragIconKind,
} from "./TabStripTearOffHelpers.js";
import { type DragDropPreparationResult, isTabDetachable, useTabStripTearOff } from "./UseTabStripTearOff.js";
import {
  WorkbenchDockActionMenu,
  type WorkbenchDockActionOptions,
  type WorkbenchDockContext,
} from "./WorkbenchDockActionMenu.js";

export type { WorkbenchDockActionOptions, WorkbenchDockContext } from "./WorkbenchDockActionMenu.js";

export type StripTab = RightTabItem | { kind: "agent"; id: "agent"; title: string };

export interface WorkbenchOtherWindowOption {
  windowId: WorkbenchWindowId;
  label: string;
  tabCount: number;
}

export interface RightWorkbenchTabStripProps {
  loomiMode?: boolean;
  tabs: StripTab[];
  activeTabId: string;
  visible: boolean;
  fullscreen: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onOpenGuide?: () => void;
  onToggleFullscreen: () => void;
  onCollapse: () => void;
  windowId?: WorkbenchWindowId;
  detached?: boolean;
  detachedPlatform?: "darwin" | "other";
  detachedProjectId?: string | null;
  detachedProjectName?: string | null;
  detachedProjectRoot?: string | null;
  dockContext?: WorkbenchDockContext | null;
  windowDragging?: boolean;
  onWindowDragPointerDown?: React.PointerEventHandler<HTMLElement>;
  onSoleTabWindowDragPointerDown?: React.PointerEventHandler<HTMLElement>;
  onWindowDragDoubleClick?: React.MouseEventHandler<HTMLElement>;
  otherWindows?: WorkbenchOtherWindowOption[];
  dropTarget?: WorkbenchDropTargetState | null;
  onDetachTab?: (tabId: string) => void;
  onDetachAll?: () => void;
  onMoveTabToWindow?: (tabId: string, targetWindowId: WorkbenchWindowId) => void;
  onDockToMain?: (options?: WorkbenchDockActionOptions) => void;
  onReorderTab?: (fromIndex: number, toIndex: number) => void;
  onRequestTearOffStart?: (mode: "tab" | "pane", tabIds: string[]) => Promise<boolean>;
  onPrepareTearOffDrop?: (
    mode: "tab" | "pane",
    tabIds: string[],
    dropTarget: WorkbenchDropTargetState | null
  ) => Promise<DragDropPreparationResult> | DragDropPreparationResult;
  onGetTransferSnapshots?: (
    tabIds: string[]
  ) => Promise<WorkbenchTransferSnapshotMap | undefined> | WorkbenchTransferSnapshotMap | undefined;
}

interface TabContextMenuState {
  tabId: string;
  x: number;
  y: number;
  triggerEl: HTMLElement | null;
}

function detectStripPlatform(): "darwin" | "other" {
  if (typeof navigator === "undefined") return "other";
  return /mac/i.test(navigator.platform || navigator.userAgent) ? "darwin" : "other";
}

function TabIcon({ tab, loomiMode }: { tab: StripTab; loomiMode?: boolean }) {
  switch (tab.kind) {
    case "guide":
      return loomiMode ? <Sparkles size={13} /> : <Plus size={13} />;
    case "files":
      return <FolderTree size={13} />;
    case "changes":
      return <FileDiff size={13} />;
    case "terminal":
      return <Terminal size={13} />;
    case "browser":
      return <Globe size={13} />;
    case "agent":
      return <Sparkles size={13} />;
    case "artifact":
      return tab.lang === "veloom-chart" ? <BarChart3 size={13} /> : <Eye size={13} />;
    case "plan_preview":
      return <ClipboardList size={13} />;
    case "sidechat":
      return <MessagesSquare size={13} />;
    case "subagent":
      return <Bot size={13} />;
    case "preview": {
      if (isMindMapFileName(tab.entry.name)) {
        return <GitBranch size={13} />;
      }
      if (isChartFileName(tab.entry.name)) {
        return <BarChart3 size={13} />;
      }
      if (IMAGE_EXTS.has(tab.entry.ext)) return <FileImage size={13} />;
      return <FileText size={13} />;
    }
  }
}

interface TabContextMenuProps {
  menu: TabContextMenuState;
  tab: StripTab;
  tabCount: number;
  windowId: WorkbenchWindowId;
  detached: boolean;
  canClose: boolean;
  otherWindows: WorkbenchOtherWindowOption[];
  onDetachTab?: (tabId: string) => void;
  onMoveTabToWindow?: (tabId: string, targetWindowId: WorkbenchWindowId) => void;
  onCloseTab: (tabId: string) => void;
  onDismiss: (restoreFocus?: boolean) => void;
}

function TabContextMenu({
  menu,
  tab,
  tabCount,
  windowId,
  detached,
  canClose,
  otherWindows,
  onDetachTab,
  onMoveTabToWindow,
  onCloseTab,
  onDismiss,
}: TabContextMenuProps) {
  const { t } = useT();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const detachable = isTabDetachable(tab);
  const showPopOut = Boolean(onDetachTab && detachable && (!detached || tabCount > 1));
  const showMergeToMain = Boolean(detached && detachable && onMoveTabToWindow);
  const moveTargets = useMemo(() => {
    if (!detachable || !onMoveTabToWindow) return [];
    return otherWindows.filter((item) => {
      if (item.windowId === windowId) return false;
      if (showMergeToMain && item.windowId === "main") return false;
      return true;
    });
  }, [detachable, onMoveTabToWindow, otherWindows, windowId, showMergeToMain]);

  const hasWindowActions = showPopOut || showMergeToMain || moveTargets.length > 0;

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    const maxTop = Math.max(8, window.innerHeight - height - 8);
    el.style.left = `${Math.max(8, Math.min(menu.x, maxLeft))}px`;
    el.style.top = `${Math.max(8, Math.min(menu.y, maxTop))}px`;
    const firstEnabled = Array.from(el.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).find(
      (btn) => !btn.disabled
    );
    firstEnabled?.focus({ preventScroll: true });
  }, [menu]);

  useEffect(() => {
    const handleOutside = (ev: Event) => {
      const target = ev.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      onDismissRef.current(false);
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        onDismissRef.current(true);
      }
    };
    const handleBlurOrResize = () => onDismissRef.current(false);
    document.addEventListener("pointerdown", handleOutside, true);
    document.addEventListener("mousedown", handleOutside, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleBlurOrResize);
    window.addEventListener("blur", handleBlurOrResize);
    return () => {
      document.removeEventListener("pointerdown", handleOutside, true);
      document.removeEventListener("mousedown", handleOutside, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleBlurOrResize);
      window.removeEventListener("blur", handleBlurOrResize);
    };
  }, []);

  if (!hasWindowActions && !canClose) return null;

  const handleMenuKeyDown: React.KeyboardEventHandler<HTMLDivElement> = (ev) => {
    if (ev.key === "Escape" || ev.key === "Tab") {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
      }
      onDismiss(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) return;
    ev.preventDefault();
    const buttons = Array.from(
      ev.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')
    ).filter((btn) => !btn.disabled);
    if (buttons.length === 0) return;
    const currentIdx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const nextIdx =
      ev.key === "Home"
        ? 0
        : ev.key === "End"
          ? buttons.length - 1
          : (currentIdx + (ev.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
  };

  return createPortal(
    <>
      <div
        className={styles.contextBackdrop}
        aria-hidden="true"
        onPointerDown={(ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          onDismiss(false);
        }}
        onContextMenu={(ev) => {
          ev.preventDefault();
          onDismiss(false);
        }}
      />
      <div
        ref={menuRef}
        className={styles.contextMenu}
        role="menu"
        aria-label={t("dr.wb.tabContextMenuAria")}
        data-testid="workbench-tab-context-menu"
        onKeyDown={handleMenuKeyDown}
      >
        {showPopOut && (
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={styles.contextMenuItem}
            data-testid="workbench-tab-menu-popout"
            onClick={() => {
              onDismiss(false);
              onDetachTab?.(tab.id);
            }}
          >
            <span className={styles.contextMenuItemIcon} aria-hidden="true">
              <ExternalLink size={13} />
            </span>
            <span className={styles.contextMenuItemLabel}>{t("dr.wb.popOutTab")}</span>
          </button>
        )}

        {showMergeToMain && (
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={styles.contextMenuItem}
            data-testid="workbench-tab-menu-dock-main"
            onClick={() => {
              onDismiss(false);
              onMoveTabToWindow?.(tab.id, "main");
            }}
          >
            <span className={styles.contextMenuItemIcon} aria-hidden="true">
              <ArrowLeftToLine size={13} />
            </span>
            <span className={styles.contextMenuItemLabel}>{t("dr.wb.mergeTabToMain")}</span>
          </button>
        )}

        {moveTargets.length > 0 && (
          <>
            {(showPopOut || showMergeToMain) && <div className={styles.contextMenuSep} role="separator" />}
            <div className={styles.contextMenuSectionLabel} role="presentation">
              {t("dr.wb.moveToWindow")}
            </div>
            {moveTargets.map((target) => {
              const targetLabel =
                target.windowId === "main"
                  ? t("dr.wb.mainWindowLabel")
                  : target.tabCount > 0
                    ? t("dr.wb.detachedWindowItemCount", { title: target.label, count: target.tabCount })
                    : t("dr.wb.detachedWindowItem", { title: target.label });
              return (
                <button
                  key={target.windowId}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={styles.contextMenuItem}
                  data-testid={`workbench-tab-menu-move-${target.windowId}`}
                  onClick={() => {
                    onDismiss(false);
                    onMoveTabToWindow?.(tab.id, target.windowId);
                  }}
                >
                  <span className={styles.contextMenuItemIcon} aria-hidden="true">
                    <CornerDownLeft size={13} />
                  </span>
                  <span className={styles.contextMenuItemLabel}>{targetLabel}</span>
                </button>
              );
            })}
          </>
        )}

        {hasWindowActions && canClose && <div className={styles.contextMenuSep} role="separator" />}

        {canClose && (
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={`${styles.contextMenuItem} ${styles.contextMenuItemDanger}`}
            data-testid="workbench-tab-menu-close"
            onClick={() => {
              onDismiss(false);
              onCloseTab(tab.id);
            }}
          >
            <span className={styles.contextMenuItemIcon} aria-hidden="true">
              <X size={13} />
            </span>
            <span className={styles.contextMenuItemLabel}>{t("dr.wb.closeTab")}</span>
          </button>
        )}
      </div>
    </>,
    document.body
  );
}

export function RightWorkbenchTabStrip({
  loomiMode,
  tabs,
  activeTabId,
  visible,
  fullscreen,
  onSelectTab,
  onCloseTab,
  onOpenGuide,
  onToggleFullscreen,
  onCollapse,
  windowId,
  detached = false,
  detachedPlatform,
  detachedProjectId,
  detachedProjectName,
  detachedProjectRoot,
  dockContext,
  windowDragging = false,
  onWindowDragPointerDown,
  onSoleTabWindowDragPointerDown,
  onWindowDragDoubleClick,
  otherWindows = [],
  dropTarget = null,
  onDetachTab,
  onDetachAll,
  onMoveTabToWindow,
  onDockToMain,
  onReorderTab,
  onRequestTearOffStart,
  onPrepareTearOffDrop,
  onGetTransferSnapshots,
}: RightWorkbenchTabStripProps) {
  const { t } = useT();
  const stripRef = useRef<HTMLDivElement | null>(null);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [overflowLeft, setOverflowLeft] = useState(false);
  const [overflowRight, setOverflowRight] = useState(false);
  const [contextMenu, setContextMenu] = useState<TabContextMenuState | null>(null);

  const effectiveWindowId: WorkbenchWindowId = windowId ?? "main";
  const resolvedPlatform = detached ? (detachedPlatform ?? detectStripPlatform()) : undefined;
  const activeIdx = tabs.findIndex((tab) => tab.id === activeTabId);
  const focusableIdx = Math.max(activeIdx, 0);

  const resolveDisplayTitle = useCallback(
    (tab: StripTab) => {
      if (tab.kind === "guide") {
        return loomiMode ? t("dr.matters") : t("dr.newTab");
      }
      if (tab.kind === "sidechat" && tab.title === "Sidechat") {
        return t("dr.guide.sidechat");
      }
      return tab.title;
    },
    [loomiMode, t]
  );

  const dismissContextMenu = useCallback((restoreFocus = false) => {
    setContextMenu((prev) => {
      if (restoreFocus && prev?.triggerEl) {
        prev.triggerEl.focus({ preventScroll: true });
      }
      return null;
    });
  }, []);

  const handleDragActiveChange = useCallback((active: boolean) => {
    if (active) setContextMenu(null);
  }, []);

  const soleDetachableDetached = Boolean(
    detached && tabs.length === 1 && tabs[0] && isTabDetachable(tabs[0])
  );
  const getPreviewRect = useCallback(() => measurePreviewBodyRect(stripRef.current), []);

  const {
    draggingTabId,
    draggingFromIndex,
    draggingTabWidth,
    dragOffsetX,
    dragPhase,
    localInsertIndex,
    tabSlotRef,
    getTabPointerProps,
    scheduleReportDropZones,
  } = useTabStripTearOff({
    windowId: effectiveWindowId,
    tabs,
    stripRef,
    enabled: visible,
    instantTearOffSingleTab: soleDetachableDetached,
    getTabLabel: resolveDisplayTitle,
    getTabIconKind: resolveTabDragIconKind,
    getPreviewRect,
    getPaneLabel: (count) => t("dr.wb.dragPaneLabel", { count }),
    onReorderTab,
    onRequestTearOffStart,
    onPrepareTearOffDrop,
    getTransferSnapshots: onGetTransferSnapshots,
    onDragActiveChange: handleDragActiveChange,
  });

  // Dismiss context menu if its target tab was removed or a detached window drag begins
  useEffect(() => {
    if (!contextMenu) return;
    if (windowDragging || !tabs.some((item) => item.id === contextMenu.tabId)) {
      setContextMenu(null);
    }
  }, [contextMenu, tabs, windowDragging]);

  const handleTabKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
      if (tabs.length === 0) return;
      let nextIdx: number | null = null;
      if (e.key === "ArrowRight") {
        nextIdx = (idx + 1) % tabs.length;
      } else if (e.key === "ArrowLeft") {
        nextIdx = (idx - 1 + tabs.length) % tabs.length;
      } else if (e.key === "Home") {
        nextIdx = 0;
      } else if (e.key === "End") {
        nextIdx = tabs.length - 1;
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        const current = tabs[idx];
        if (current) onSelectTab(current.id);
        return;
      }
      if (nextIdx === null) return;
      e.preventDefault();
      const targetTab = tabs[nextIdx];
      if (!targetTab) return;
      onSelectTab(targetTab.id);
      tabRefs.current[targetTab.id]?.focus();
    },
    [tabs, onSelectTab]
  );

  // Sync horizontal overflow fade indicators on the dockkit tab strip
  const syncTabOverflow = useCallback(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    setOverflowLeft(el.scrollLeft > 4);
    setOverflowRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    void tabs;
    void fullscreen;
    void visible;
    syncTabOverflow();
    const el = tabsScrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncTabOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tabs, fullscreen, visible, syncTabOverflow]);

  // Keep active tab visible when tabs overflow horizontally
  useEffect(() => {
    void activeTabId;
    void tabs.length;
    const el = tabsScrollRef.current;
    if (!el || !visible) return;
    const activeSlot = el.querySelector<HTMLElement>('.rp-tab-slot[data-active="true"]');
    if (activeSlot) {
      activeSlot.scrollIntoView({ inline: "nearest", block: "nearest" });
      syncTabOverflow();
    }
  }, [activeTabId, tabs.length, visible, syncTabOverflow]);

  const isRemoteTabStripDrop = Boolean(
    dropTarget?.active &&
      dropTarget.mode === "tabstrip" &&
      dropTarget.targetWindowId === effectiveWindowId &&
      dropTarget.sourceWindowId !== effectiveWindowId
  );
  const activeInsertIndex =
    localInsertIndex !== null
      ? Math.max(0, Math.min(tabs.length, localInsertIndex))
      : isRemoteTabStripDrop
        ? Math.max(0, Math.min(tabs.length, dropTarget?.insertIndex ?? tabs.length))
        : null;

  const hasDetachableTabs = useMemo(() => tabs.some(isTabDetachable), [tabs]);
  const isSingleGuideDetached = Boolean(
    detached && tabs.length === 1 && !soleDetachableDetached && onSoleTabWindowDragPointerDown
  );
  const contextMenuTab = contextMenu ? (tabs.find((item) => item.id === contextMenu.tabId) ?? null) : null;

  const renderDropIndicator = (insertIndex: number) => (
    <span
      className={styles.dropIndicator}
      data-testid="workbench-drop-indicator"
      data-insert-index={String(insertIndex)}
      aria-hidden="true"
    />
  );

  return (
    <div
      ref={stripRef}
      className={`rp-tabstrip${detached ? ` ${styles.detachedStrip}` : ""}${isRemoteTabStripDrop ? ` ${styles.tabStripDropTarget}` : ""}`}
      data-testid="workbench-tab-strip"
      data-window-id={effectiveWindowId}
      data-detached={detached ? "true" : undefined}
      data-platform={resolvedPlatform}
      data-drop-active={isRemoteTabStripDrop ? "true" : undefined}
      {...(detached
        ? {
            ...(onWindowDragPointerDown ? { onPointerDown: onWindowDragPointerDown } : {}),
            ...(onWindowDragDoubleClick ? { onDoubleClick: onWindowDragDoubleClick } : {}),
          }
        : {})}
    >
      <div
        ref={tabsScrollRef}
        className="rp-tabs-scroll"
        role="tablist"
        aria-label={isRemoteTabStripDrop ? t("dr.wb.tabStripDropAria") : t("dr.strip.tabListAria")}
        data-overflow-left={overflowLeft ? "true" : undefined}
        data-overflow-right={overflowRight ? "true" : undefined}
        onScroll={() => {
          syncTabOverflow();
          scheduleReportDropZones();
        }}
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && tabsScrollRef.current) {
            tabsScrollRef.current.scrollLeft += e.deltaY;
            syncTabOverflow();
            scheduleReportDropZones();
          }
        }}
      >
        {tabs.map((tab, idx) => {
          const isActive = tab.id === activeTabId;
          const isFocusable = idx === focusableIdx;
          const nextIsActive = tabs[idx + 1]?.id === activeTabId;
          // In a detached window, even a sole Start/Guide tab stays closable so the user is never trapped.
          const isSoleGuide = !detached && tabs.length === 1 && tab.kind === "guide";
          const canClose = !isSoleGuide;
          const isDraggingThis = draggingTabId === tab.id;
          const isLocalReordering = dragPhase === "reorder" && draggingFromIndex !== null;
          const isReorderingThis = isLocalReordering && isDraggingThis;
          let slotShiftX = 0;
          if (isReorderingThis) {
            slotShiftX = dragOffsetX;
          } else if (
            isLocalReordering &&
            draggingTabWidth > 0 &&
            localInsertIndex !== null &&
            draggingFromIndex !== null
          ) {
            if (
              localInsertIndex > draggingFromIndex + 1 &&
              idx > draggingFromIndex &&
              idx < localInsertIndex
            ) {
              slotShiftX = -draggingTabWidth;
            } else if (
              localInsertIndex < draggingFromIndex &&
              idx >= localInsertIndex &&
              idx < draggingFromIndex
            ) {
              slotShiftX = draggingTabWidth;
            }
          }
          const displayTitle = resolveDisplayTitle(tab);
          const tabTitle =
            tab.kind === "sidechat"
              ? displayTitle
              : tab.kind === "agent" || tab.kind === "plan_preview" || tab.kind === "subagent"
                ? tab.title
                : tab.kind === "browser"
                  ? tab.currentUrl || t("dr.builtinBrowser")
                  : tab.kind === "preview"
                    ? tab.entry.relativePath
                    : tab.kind === "files"
                      ? t("dr.strip.filesTitle")
                      : loomiMode
                        ? t("dr.strip.loomiGuideTitle")
                        : t("dr.strip.startTitle");
          const rawTabPointerProps = getTabPointerProps(tab, idx);
          const tabPointerProps: React.HTMLAttributes<HTMLDivElement> = isSingleGuideDetached
            ? {
                onPointerDown: (e) => {
                  if (
                    e.button === 0 &&
                    e.isPrimary !== false &&
                    !isCloseButtonTarget(e.target) &&
                    !isActive
                  ) {
                    onSelectTab(tab.id);
                  }
                  onSoleTabWindowDragPointerDown?.(e);
                },
              }
            : {
                ...rawTabPointerProps,
                onPointerDown: (e) => {
                  if (
                    e.button === 0 &&
                    e.isPrimary !== false &&
                    !isCloseButtonTarget(e.target) &&
                    !isActive
                  ) {
                    onSelectTab(tab.id);
                  }
                  rawTabPointerProps.onPointerDown(e);
                },
              };
          const detachable = isTabDetachable(tab);
          const hasAnyMenuAction =
            canClose ||
            (detachable &&
              (Boolean(onDetachTab && (!detached || tabs.length > 1)) ||
                Boolean(onMoveTabToWindow && (detached || otherWindows.length > 0))));

          return (
            <Fragment key={tab.id}>
              {activeInsertIndex === idx && renderDropIndicator(idx)}
              <div
                ref={tabSlotRef(tab.id)}
                className={`rp-tab-slot${isReorderingThis ? ` ${styles.tabSlotReordering}` : isDraggingThis ? ` ${styles.tabSlotDragging}` : isLocalReordering ? ` ${styles.tabSlotSliding}` : ""}`}
                style={
                  slotShiftX !== 0 ? { transform: `translateX(${Math.round(slotShiftX)}px)` } : undefined
                }
                data-tab-id={tab.id}
                data-active={isActive ? "true" : undefined}
                data-before-active={nextIsActive ? "true" : undefined}
                data-last={idx === tabs.length - 1 ? "true" : undefined}
                data-quiet={isSoleGuide ? "true" : undefined}
                data-dragging={isDraggingThis ? "true" : undefined}
                {...tabPointerProps}
                onContextMenu={(e) => {
                  if (!hasAnyMenuAction) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setContextMenu({
                    tabId: tab.id,
                    x: e.clientX,
                    y: e.clientY,
                    triggerEl: tabRefs.current[tab.id] ?? null,
                  });
                }}
              >
                <div
                  className={`rp-tab ${isActive ? "active" : ""} ${isSoleGuide ? "quiet" : ""}`}
                  onAuxClick={(e) => {
                    if (e.button === 1 && canClose) {
                      e.preventDefault();
                      onCloseTab(tab.id);
                    }
                  }}
                >
                  <button
                    ref={(el) => {
                      tabRefs.current[tab.id] = el;
                    }}
                    type="button"
                    role="tab"
                    tabIndex={isFocusable ? 0 : -1}
                    aria-selected={isActive}
                    className={styles.tabButton}
                    onClick={() => onSelectTab(tab.id)}
                    onKeyDown={(e) => handleTabKeyDown(e, idx)}
                    title={tabTitle}
                  >
                    <span className="rp-tab-icon" data-tab-kind={tab.kind}>
                      <TabIcon tab={tab} loomiMode={loomiMode} />
                    </span>
                    <span className="rp-tab-title">{displayTitle}</span>
                  </button>
                  {canClose && (
                    <button
                      type="button"
                      className="rp-tab-close"
                      data-tab-close="true"
                      tabIndex={isFocusable ? 0 : -1}
                      title={t("dr.strip.closeTab", { title: displayTitle })}
                      aria-label={t("dr.strip.closeTab", { title: displayTitle })}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab(tab.id);
                      }}
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>
              </div>
            </Fragment>
          );
        })}
        {activeInsertIndex === tabs.length && renderDropIndicator(tabs.length)}
      </div>

      {onOpenGuide && !tabs.some((item) => item.kind === "guide") && (
        <button
          type="button"
          className="rp-add-btn"
          title={loomiMode ? t("dr.strip.openMatters") : t("dr.strip.newTabBtn")}
          aria-label={loomiMode ? t("dr.strip.openMatters") : t("dr.strip.newTabBtn")}
          onClick={onOpenGuide}
        >
          {loomiMode ? <Sparkles size={14} strokeWidth={1.75} /> : <Plus size={14} strokeWidth={1.75} />}
        </button>
      )}

      {detached ? (
        <div
          className={styles.detachedDragHandle}
          data-testid="detached-window-drag-handle"
          data-dragging={windowDragging ? "true" : undefined}
          aria-hidden="true"
        />
      ) : (
        <div className={styles.blankIdleArea} data-testid="workbench-blank-strip" aria-hidden="true" />
      )}

      <div className="rp-strip-controls">
        {!detached && onDetachAll && (
          <button
            type="button"
            className="vl-icon-button"
            data-testid="workbench-popout-pane-btn"
            disabled={!hasDetachableTabs}
            title={hasDetachableTabs ? t("dr.wb.popOutPaneTooltip") : t("dr.wb.noDetachableTabs")}
            aria-label={t("dr.wb.popOutPane")}
            onClick={onDetachAll}
          >
            <ExternalLink size={15} strokeWidth={1.75} />
          </button>
        )}
        {detached && detachedProjectName && (
          <span
            className={styles.detachedProjectBadge}
            role="note"
            data-testid="detached-project-badge"
            data-tooltip={detachedProjectRoot || detachedProjectName}
            aria-label={t("dr.wb.projectBadgeAria", { project: detachedProjectName })}
          >
            <Folder size={12} className={styles.detachedProjectIcon} aria-hidden="true" />
            <span className={styles.detachedProjectName}>{detachedProjectName}</span>
          </span>
        )}
        {detached && onDockToMain && (
          <WorkbenchDockActionMenu
            dockContext={dockContext}
            projectId={detachedProjectId}
            windowDragging={windowDragging}
            onDockToMain={onDockToMain}
          />
        )}
        {!detached && (
          <>
            <button
              type="button"
              className="vl-icon-button"
              title={fullscreen ? t("dr.pane.restoreSplit") : t("dr.pane.expandRight")}
              aria-label={fullscreen ? t("dr.pane.restoreSplit") : t("dr.pane.expandRight")}
              onClick={onToggleFullscreen}
            >
              {fullscreen ? (
                <Minimize size={16} strokeWidth={1.75} />
              ) : (
                <Maximize size={16} strokeWidth={1.75} />
              )}
            </button>
            <button
              type="button"
              className="vl-icon-button"
              title={t("dr.pane.collapseRight")}
              aria-label={t("dr.pane.collapseRight")}
              onClick={onCollapse}
            >
              <PanelRight size={16} strokeWidth={1.75} />
            </button>
          </>
        )}
      </div>

      {contextMenu && contextMenuTab && (
        <TabContextMenu
          menu={contextMenu}
          tab={contextMenuTab}
          tabCount={tabs.length}
          windowId={effectiveWindowId}
          detached={detached}
          canClose={!(!detached && tabs.length === 1 && contextMenuTab.kind === "guide")}
          otherWindows={otherWindows}
          onDetachTab={onDetachTab}
          onMoveTabToWindow={onMoveTabToWindow}
          onCloseTab={onCloseTab}
          onDismiss={dismissContextMenu}
        />
      )}
    </div>
  );
}
