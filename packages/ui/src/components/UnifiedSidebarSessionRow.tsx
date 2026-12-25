import { formatSessionTitle } from "@veloom/shared/I18n.js";
import { Archive, Check, Loader2, MoreHorizontal, Pencil, Pin, Trash2 } from "lucide-react";
import type React from "react";
import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import type { ConversationOrganization, SessionRecord } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { confirmAction } from "./ConfirmDialog.js";

export interface PortalMenuPosition {
  id: string;
  top?: number;
  bottom?: number;
  left: number;
}

export interface SidebarSessionStatus {
  tone: "ongoing" | "warning" | "error" | "done";
  label?: string;
  title?: string;
  onClick?: () => void;
}

export interface UnifiedSidebarSessionRowProps {
  item: SessionRecord;
  isSelected: boolean;
  isRunning: boolean;
  sessionStatus?: SidebarSessionStatus | null;
  organization: ConversationOrganization;
  openRowMenu: PortalMenuPosition | null;
  onToggleRowMenu: (triggerEl: HTMLElement, sessionId: string, estimatedHeight: number) => void;
  onCloseRowMenu: () => void;
  onSelectSession: (sessionId: string) => void;
  onStartRename: (item: SessionRecord, displayTitle: string) => void;
  onTogglePin: (sessionId: string, pinned: boolean) => Promise<void>;
  onToggleArchive: (sessionId: string, archived: boolean) => Promise<void>;
  onMoveToGroup: (sessionId: string, groupId: string | null) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onReorderSession: (sourceId: string, targetId: string) => Promise<void>;
}

const SESSION_STATUS_TONE_CLASS: Record<SidebarSessionStatus["tone"], string> = {
  error: "is-danger",
  warning: "is-warn",
  ongoing: "is-accent",
  done: "is-neutral",
};

export function UnifiedSidebarSessionRow({
  item,
  isSelected,
  isRunning,
  sessionStatus,
  organization,
  openRowMenu,
  onToggleRowMenu,
  onCloseRowMenu,
  onSelectSession,
  onStartRename,
  onTogglePin,
  onToggleArchive,
  onMoveToGroup,
  onDeleteSession,
  onReorderSession,
}: UnifiedSidebarSessionRowProps) {
  const { locale, t } = useT();
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuOpen = openRowMenu?.id === item.id;
  const wasOpenRef = useRef(false);
  const skipFocusReturnRef = useRef(false);

  useEffect(() => {
    if (menuOpen) {
      wasOpenRef.current = true;
      skipFocusReturnRef.current = false;
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      if (!skipFocusReturnRef.current) {
        triggerRef.current?.focus();
      }
      skipFocusReturnRef.current = false;
    }
  }, [menuOpen]);

  function handleMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCloseRowMenu();
      triggerRef.current?.focus();
      return;
    }
    if (event.key === "Tab") {
      onCloseRowMenu();
      return;
    }
    const items = menuRef.current
      ? Array.from(menuRef.current.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'))
      : [];
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(idx + 1) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(idx <= 0 ? items.length : idx) - 1]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  }

  const displayTitle = formatSessionTitle(item.title, locale);
  const statusToneClass = sessionStatus ? SESSION_STATUS_TONE_CLASS[sessionStatus.tone] : null;
  const statusAccessibleLabel = sessionStatus?.title ?? sessionStatus?.label;

  return (
    <div
      className="vl-session-row"
      data-selected={isSelected ? "true" : undefined}
      data-actions-open={menuOpen ? "true" : undefined}
      draggable={organization.order === "manual"}
      onDragStart={(e) => {
        e.dataTransfer.setData("application/x-veloom-session", item.id);
        e.dataTransfer.effectAllowed = "move";
      }}
      onDragOver={(e) => {
        if (
          organization.order === "manual" &&
          Array.from(e.dataTransfer.types).includes("application/x-veloom-session")
        ) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
        }
      }}
      onDrop={(e) => {
        if (!Array.from(e.dataTransfer.types).includes("application/x-veloom-session")) return;
        e.preventDefault();
        const sourceId = e.dataTransfer.getData("application/x-veloom-session");
        if (sourceId && sourceId !== item.id) {
          void onReorderSession(sourceId, item.id);
        }
      }}
    >
      <button
        type="button"
        className="vl-session-open"
        title={displayTitle}
        onClick={(e) => {
          if (e.detail > 0) e.currentTarget.blur();
          onSelectSession(item.id);
        }}
      >
        <span>
          {displayTitle}
          {item.archived ? t("sidebar.archivedSuffix") : ""}
        </span>
        {isRunning && !sessionStatus && (
          <Loader2 size={13} className="spin vl-session-spinner" aria-label={t("common.running")} />
        )}
      </button>

      {sessionStatus &&
        statusToneClass &&
        (sessionStatus.onClick ? (
          <button
            type="button"
            className={`vl-session-attention ${statusToneClass}${sessionStatus.label ? "" : " is-dot-only"}`}
            title={statusAccessibleLabel}
            aria-label={statusAccessibleLabel}
            onClick={(e) => {
              e.stopPropagation();
              sessionStatus.onClick?.();
            }}
          >
            <span className="vl-session-attention-dot" aria-hidden="true" />
            {sessionStatus.label && <span className="vl-session-attention-label">{sessionStatus.label}</span>}
          </button>
        ) : (
          <span
            role="status"
            className={`vl-session-attention ${statusToneClass}${sessionStatus.label ? "" : " is-dot-only"}`}
            title={statusAccessibleLabel}
            aria-label={statusAccessibleLabel}
          >
            <span className="vl-session-attention-dot" aria-hidden="true" />
            {sessionStatus.label && <span className="vl-session-attention-label">{sessionStatus.label}</span>}
          </span>
        ))}

      <div className="vl-session-actions" data-popover-root>
        <div className="vl-popover-anchor">
          <button
            ref={triggerRef}
            type="button"
            className="vl-icon-button vl-icon-button-xs"
            title={t("sidebar.moreActions")}
            aria-label={t("sidebar.moreActions")}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            onClick={(e) => {
              e.stopPropagation();
              const estimatedH =
                168 + (organization.groups.length > 0 ? 48 + organization.groups.length * 32 : 0);
              onToggleRowMenu(e.currentTarget, item.id, estimatedH);
            }}
          >
            <MoreHorizontal size={14} />
          </button>

          {menuOpen &&
            openRowMenu &&
            createPortal(
              <div
                ref={menuRef}
                id={menuId}
                role="menu"
                aria-label={t("sidebar.moreActions")}
                tabIndex={-1}
                className="vl-menu vl-menu-portal"
                data-popover-root
                style={{
                  top: openRowMenu.top,
                  bottom: openRowMenu.bottom,
                  left: openRowMenu.left,
                }}
                onKeyDown={handleMenuKeyDown}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="vl-menu-item"
                  onClick={() => {
                    skipFocusReturnRef.current = true;
                    onCloseRowMenu();
                    onStartRename(item, displayTitle);
                  }}
                >
                  <Pencil size={13} />
                  <span>{t("sidebar.rename")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="vl-menu-item"
                  onClick={() => {
                    onCloseRowMenu();
                    void onToggleArchive(item.id, !item.archived);
                  }}
                >
                  <Archive size={13} />
                  <span>{item.archived ? t("sidebar.unarchive") : t("sidebar.archiveChat")}</span>
                </button>
                {!item.archived && (
                  <button
                    type="button"
                    role="menuitem"
                    className="vl-menu-item"
                    onClick={() => {
                      onCloseRowMenu();
                      void onTogglePin(item.id, !item.pinned);
                    }}
                  >
                    <Pin size={13} />
                    <span>{item.pinned ? t("sidebar.unpin") : t("sidebar.pin")}</span>
                  </button>
                )}

                {organization.groups.length > 0 && (
                  <>
                    <div className="vl-menu-sep" role="separator" />
                    <div className="vl-menu-label" role="presentation">
                      {t("sidebar.moveToGroup")}
                    </div>
                    <button
                      type="button"
                      role="menuitem"
                      className="vl-menu-item"
                      onClick={() => {
                        onCloseRowMenu();
                        void onMoveToGroup(item.id, null);
                      }}
                    >
                      <span className="vl-menu-item-text">{t("nav.ungrouped")}</span>
                      {!item.groupId && <Check size={13} />}
                    </button>
                    {organization.groups.map((g) => (
                      <button
                        key={g.id}
                        type="button"
                        role="menuitem"
                        className="vl-menu-item"
                        onClick={() => {
                          onCloseRowMenu();
                          void onMoveToGroup(item.id, g.id);
                        }}
                      >
                        <span className="vl-menu-item-text">{g.name}</span>
                        {item.groupId === g.id && <Check size={13} />}
                      </button>
                    ))}
                  </>
                )}

                <div className="vl-menu-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="vl-menu-item danger"
                  onClick={() => {
                    skipFocusReturnRef.current = true;
                    onCloseRowMenu();
                    void (async () => {
                      const confirmed = await confirmAction({
                        title: t("sidebar.deleteChatConfirmTitle", { title: displayTitle }),
                        description: t("sidebar.deleteChatConfirmDesc"),
                        confirmLabel: t("sidebar.deleteChat"),
                        tone: "danger",
                      });
                      if (!confirmed) return;
                      await onDeleteSession(item.id);
                    })();
                  }}
                >
                  <Trash2 size={13} />
                  <span>{t("sidebar.deleteChat")}</span>
                </button>
              </div>,
              document.body
            )}
        </div>

        <button
          type="button"
          className="vl-icon-button vl-icon-button-xs"
          title={item.archived ? t("sidebar.unarchive") : t("sidebar.archiveChat")}
          aria-label={item.archived ? t("sidebar.unarchive") : t("sidebar.archiveChat")}
          onClick={(e) => {
            e.stopPropagation();
            void onToggleArchive(item.id, !item.archived);
          }}
        >
          <Archive size={13} />
        </button>

        {!item.archived && (
          <button
            type="button"
            className={`vl-icon-button vl-icon-button-xs ${item.pinned ? "active" : ""}`}
            title={item.pinned ? t("sidebar.unpin") : t("sidebar.pin")}
            aria-label={item.pinned ? t("sidebar.unpin") : t("sidebar.pin")}
            onClick={(e) => {
              e.stopPropagation();
              void onTogglePin(item.id, !item.pinned);
            }}
          >
            <Pin size={13} />
          </button>
        )}
      </div>
    </div>
  );
}
