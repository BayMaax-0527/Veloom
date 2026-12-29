import type {
  WorkbenchDockTargetMode,
  WorkbenchMainNavTab,
  WorkbenchOriginKind,
  WorkbenchSessionBrief,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { ChevronDown, FolderOpen, MessageSquare, PanelRightClose, Plus } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../app/UseLocale.js";
import styles from "./WorkbenchDockActionMenu.module.css";

const MAX_RECENT_SESSIONS = 5;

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

export interface WorkbenchDockActionMenuProps {
  dockContext?: WorkbenchDockContext | null;
  projectId?: string | null;
  windowDragging?: boolean;
  onDockToMain: (options?: WorkbenchDockActionOptions) => void;
}

function getFocusableMenuItems(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).filter(
    (btn) => !btn.disabled
  );
}

interface DockTargetDropdownProps {
  menuId: string;
  anchorRef: React.RefObject<HTMLElement | null>;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  recentSessions: WorkbenchSessionBrief[];
  activePreviewFilePath: string | null;
  onSelect: (options: WorkbenchDockActionOptions) => void;
  onDismiss: (restoreFocus?: boolean) => void;
}

function DockTargetDropdown({
  menuId,
  anchorRef,
  triggerRef,
  recentSessions,
  activePreviewFilePath,
  onSelect,
  onDismiss,
}: DockTargetDropdownProps) {
  const { t } = useT();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const visibleSessions = useMemo(() => recentSessions.slice(0, MAX_RECENT_SESSIONS), [recentSessions]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    const anchor = anchorRef.current ?? triggerRef.current;
    if (!el || !anchor) return;
    const anchorRect = anchor.getBoundingClientRect();
    const menuRect = el.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - menuRect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - menuRect.height - 8);
    const preferredLeft = anchorRect.right - menuRect.width;
    const spaceBelow = window.innerHeight - anchorRect.bottom - 8;
    const preferredTop =
      spaceBelow >= menuRect.height + 4 || anchorRect.top < menuRect.height + 12
        ? anchorRect.bottom + 4
        : anchorRect.top - menuRect.height - 4;
    el.style.left = `${Math.round(Math.max(8, Math.min(preferredLeft, maxLeft)))}px`;
    el.style.top = `${Math.round(Math.max(8, Math.min(preferredTop, maxTop)))}px`;
    getFocusableMenuItems(el)[0]?.focus({ preventScroll: true });
  }, [anchorRef, triggerRef]);

  useEffect(() => {
    const handleOutside = (ev: Event) => {
      const target = ev.target;
      if (
        target instanceof Node &&
        (menuRef.current?.contains(target) || triggerRef.current?.contains(target))
      ) {
        return;
      }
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
  }, [triggerRef]);

  const handleMenuKeyDown: React.KeyboardEventHandler<HTMLDivElement> = (ev) => {
    if (ev.key === "Escape" || ev.key === "Tab") {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
      }
      onDismiss(ev.key === "Escape");
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) return;
    ev.preventDefault();
    const buttons = getFocusableMenuItems(ev.currentTarget);
    if (buttons.length === 0) return;
    const currentIdx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const nextIdx =
      ev.key === "Home"
        ? 0
        : ev.key === "End"
          ? buttons.length - 1
          : currentIdx === -1
            ? 0
            : (currentIdx + (ev.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
  };

  return createPortal(
    <>
      <div
        className={styles.menuBackdrop}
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
        id={menuId}
        className={styles.menu}
        role="menu"
        aria-label={t("dr.wb.dockMenuAria")}
        data-testid="detached-dock-menu"
        onKeyDown={handleMenuKeyDown}
      >
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          className={styles.menuItem}
          data-testid="detached-dock-menu-new-chat"
          onClick={() => {
            onDismiss(false);
            onSelect({ dockMode: "chat_pane", targetSessionId: null });
          }}
        >
          <span className={styles.menuItemIcon} aria-hidden="true">
            <Plus size={13} />
          </span>
          <span className={styles.menuItemLabel}>{t("dr.wb.dockToNewChat")}</span>
        </button>

        {visibleSessions.length > 0 && (
          <>
            <div className={styles.menuSectionLabel} role="presentation">
              {t("dr.wb.recentChatsHeading")}
            </div>
            {visibleSessions.map((session) => {
              const title = session.title.trim() || t("dr.wb.newChatLabel");
              return (
                <button
                  key={session.id}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={styles.menuItem}
                  data-testid={`detached-dock-menu-session-${session.id}`}
                  onClick={() => {
                    onDismiss(false);
                    onSelect({ dockMode: "chat_pane", targetSessionId: session.id });
                  }}
                >
                  <span className={styles.menuItemIcon} aria-hidden="true">
                    <MessageSquare size={13} />
                  </span>
                  <span className={styles.menuItemLabel}>{title}</span>
                </button>
              );
            })}
          </>
        )}

        {activePreviewFilePath && (
          <>
            <div className={styles.menuSep} role="separator" />
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={styles.menuItem}
              data-testid="detached-dock-menu-open-space"
              onClick={() => {
                onDismiss(false);
                onSelect({ dockMode: "space_file", spaceFilePath: activePreviewFilePath });
              }}
            >
              <span className={styles.menuItemIcon} aria-hidden="true">
                <FolderOpen size={13} />
              </span>
              <span className={styles.menuItemLabel}>{t("dr.wb.openCurrentFileInSpace")}</span>
            </button>
          </>
        )}
      </div>
    </>,
    document.body
  );
}

export function WorkbenchDockActionMenu({
  dockContext,
  projectId,
  windowDragging = false,
  onDockToMain,
}: WorkbenchDockActionMenuProps) {
  const { t } = useT();
  const menuId = useId();
  const groupRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  const sameOrUnknownProject =
    !projectId || !dockContext?.mainProjectId || projectId === dockContext.mainProjectId;
  const isSpaceSinglePreview = Boolean(
    dockContext &&
      dockContext.mainNavTab === "space" &&
      sameOrUnknownProject &&
      dockContext.isSinglePreviewTab
  );
  const isMainChatOrDefault =
    !dockContext ||
    dockContext.mainNavTab === null ||
    (dockContext.mainNavTab === "chat" && sameOrUnknownProject);
  const isSplitMode = !isSpaceSinglePreview && !isMainChatOrDefault;

  useEffect(() => {
    if (!isSplitMode || windowDragging) {
      setMenuOpen(false);
    }
  }, [isSplitMode, windowDragging]);

  const dismissMenu = useCallback((restoreFocus = false) => {
    setMenuOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  if (isSpaceSinglePreview && dockContext) {
    const tooltip = t("dr.wb.backToSpaceTooltip");
    return (
      <button
        type="button"
        className={styles.dockMainBtn}
        data-testid="detached-dock-to-main-btn"
        data-dock-mode="space_file"
        data-tooltip={tooltip}
        data-tooltip-align="end"
        title={tooltip}
        aria-label={t("dr.wb.backToSpace")}
        onClick={() =>
          onDockToMain({
            dockMode: "space_file",
            spaceFilePath: dockContext.activePreviewFilePath ?? undefined,
          })
        }
      >
        <FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" />
        <span className={styles.dockMainLabel}>{t("dr.wb.backToSpace")}</span>
      </button>
    );
  }

  if (isMainChatOrDefault) {
    const activeMainRecent =
      dockContext && dockContext.mainNavTab === "chat" && dockContext.mainActiveSessionId
        ? dockContext.recentSessions.find((session) => session.id === dockContext.mainActiveSessionId)
        : undefined;
    const tooltip =
      dockContext && dockContext.mainNavTab === "chat"
        ? t("dr.wb.dockToTargetChat", {
            target:
              dockContext.mainActiveSessionTitle?.trim() ||
              activeMainRecent?.title.trim() ||
              t("dr.wb.newChatLabel"),
          })
        : t("dr.wb.dockToMainTooltip");
    return (
      <button
        type="button"
        className={styles.dockMainBtn}
        data-testid="detached-dock-to-main-btn"
        data-dock-mode="chat_pane"
        data-tooltip={tooltip}
        data-tooltip-align="end"
        title={tooltip}
        aria-label={t("dr.wb.dockToMain")}
        onClick={() => onDockToMain()}
      >
        <PanelRightClose size={14} strokeWidth={1.75} aria-hidden="true" />
        <span className={styles.dockMainLabel}>{t("dr.wb.dockToMainShort")}</span>
      </button>
    );
  }

  const originMatch =
    dockContext?.originKind === "chat" && dockContext.originSessionId
      ? dockContext.recentSessions.find((session) => session.id === dockContext.originSessionId)
      : undefined;
  const defaultChatTargetLabel = originMatch?.title.trim() || t("dr.wb.newChatLabel");
  const splitMainTooltip = t("dr.wb.dockToTargetChat", { target: defaultChatTargetLabel });

  const handleTriggerKeyDown: React.KeyboardEventHandler<HTMLButtonElement> = (ev) => {
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      setMenuOpen(true);
    }
  };

  return (
    <div
      ref={groupRef}
      className={styles.splitGroup}
      data-testid="detached-dock-split-group"
      data-open={menuOpen ? "true" : undefined}
    >
      <button
        type="button"
        className={styles.splitPrimaryBtn}
        data-testid="detached-dock-to-main-btn"
        data-dock-mode="chat_pane"
        data-tooltip={menuOpen ? undefined : splitMainTooltip}
        data-tooltip-align="end"
        title={splitMainTooltip}
        aria-label={t("dr.wb.moveToChatPane")}
        onClick={() => {
          setMenuOpen(false);
          onDockToMain({ dockMode: "chat_pane" });
        }}
      >
        <PanelRightClose size={14} strokeWidth={1.75} aria-hidden="true" />
        <span className={styles.dockMainLabel}>{t("dr.wb.moveToChatPane")}</span>
      </button>
      <span className={styles.splitDivider} aria-hidden="true" />
      <button
        ref={triggerRef}
        type="button"
        className={styles.splitMenuTrigger}
        data-testid="detached-dock-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        aria-label={t("dr.wb.dockMenuAria")}
        title={menuOpen ? undefined : t("dr.wb.dockMenuAria")}
        data-tooltip={menuOpen ? undefined : t("dr.wb.dockMenuAria")}
        data-tooltip-align="end"
        onClick={() => setMenuOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
      >
        <ChevronDown
          size={12}
          strokeWidth={1.75}
          className={menuOpen ? styles.chevronOpen : styles.chevron}
          aria-hidden="true"
        />
      </button>

      {menuOpen && dockContext && (
        <DockTargetDropdown
          menuId={menuId}
          anchorRef={groupRef}
          triggerRef={triggerRef}
          recentSessions={dockContext.recentSessions}
          activePreviewFilePath={dockContext.activePreviewFilePath}
          onSelect={onDockToMain}
          onDismiss={dismissMenu}
        />
      )}
    </div>
  );
}
