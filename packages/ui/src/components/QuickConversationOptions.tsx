import type { ProviderConfigState, ProviderId, ProviderInfo, SessionRecord } from "@veloom/shared";
import { formatSessionTitle } from "@veloom/shared/I18n.js";
import {
  Check,
  ChevronRight,
  Expand,
  MessageSquare,
  PanelRightOpen,
  Plus,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import {
  CascadingSubmenuPortal,
  isWithinCascadingGroup,
  useHoverSubmenuController,
} from "./CascadingSubmenu.js";
import { LoomiNavIcon } from "./LoomiNavIcon.js";

interface QuickConversationOptionsProps {
  sessions: SessionRecord[];
  activeSessionId: string | null;
  providers?: ProviderInfo[];
  providerId?: ProviderId;
  config?: ProviderConfigState | null;
  selectedModelId?: string | null;
  selectedThoughtLevel?: string | null;
  loomEnabled?: boolean;
  loomReferenceEnabled: boolean;
  hasTranscript: boolean;
  disabled?: boolean;
  onSelectSession: (id: string) => void;
  onCreateNewSession: () => void;
  onSelectProvider?: (id: ProviderId) => void;
  onSelectModel?: (modelId: string) => void;
  onSelectThoughtLevel?: (level: string) => void;
  onToggleLoomReference: () => void;
  onOpenTranscript: () => void;
  onOpenFullChat: () => void;
}

type QuickSubmenuKey = "sessions";

/**
 * Compact Quick Bar conversation options popover (current conversation hover-flyout,
 * Loom context toggle, and expand/open-full-chat actions). Engine selection is now
 * unified with the main Composer's EnginePicker right on the Quick Bar.
 */
export function QuickConversationOptions({
  sessions,
  activeSessionId,
  loomEnabled = true,
  loomReferenceEnabled,
  hasTranscript,
  disabled,
  onSelectSession,
  onCreateNewSession,
  onToggleLoomReference,
  onOpenTranscript,
  onOpenFullChat,
}: QuickConversationOptionsProps) {
  const { locale, t } = useT();
  const [open, setOpen] = useState(false);
  const [sessionQuery, setSessionQuery] = useState("");
  const submenu = useHoverSubmenuController<QuickSubmenuKey>(140);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const sessionRowRef = useRef<HTMLButtonElement>(null);
  const menuGroupId = `quick-opts-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const closeMenu = () => {
    setOpen(false);
    submenu.closeSubmenuImmediate();
    setSessionQuery("");
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!isWithinCascadingGroup(e.target, rootRef.current, menuGroupId)) {
        closeMenu();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (submenu.activeKey !== null) {
          submenu.closeSubmenuImmediate();
          setSessionQuery("");
        } else {
          closeMenu();
        }
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, submenu.activeKey, menuGroupId]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const filteredSessions = useMemo(() => {
    const q = sessionQuery.trim().toLowerCase();
    const list = sessions.filter((s) => !s.archived);
    if (!q) return list.slice(0, 16);
    return list.filter((s) => formatSessionTitle(s.title, locale).toLowerCase().includes(q)).slice(0, 16);
  }, [sessions, sessionQuery, locale]);

  return (
    <div className="vl-quick-opts-wrap" ref={rootRef}>
      <button
        type="button"
        className={`vl-quick-bar-icon-btn${open ? " is-active" : ""}`}
        data-tooltip={t("cc.quickOpts.tooltip")}
        data-tooltip-pos="top"
        aria-label={t("cc.quickOpts.aria")}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          if (open) {
            closeMenu();
          } else {
            submenu.closeSubmenuImmediate();
            setSessionQuery("");
            setOpen(true);
          }
        }}
      >
        <SlidersHorizontal size={15} />
      </button>

      {open && (
        <div
          ref={menuRef}
          className="vl-quick-opts-menu"
          role="menu"
          aria-label={t("cc.quickOpts.menuAria")}
          onMouseEnter={submenu.cancelClose}
          onMouseLeave={submenu.scheduleClose}
        >
          <button
            ref={sessionRowRef}
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={submenu.activeKey === "sessions"}
            className={`vl-quick-opts-item${submenu.activeKey === "sessions" ? " is-submenu-open" : ""}`}
            onMouseEnter={() => submenu.openSubmenu("sessions")}
            onClick={() => {
              if (submenu.activeKey === "sessions") submenu.closeSubmenuImmediate();
              else submenu.openSubmenu("sessions");
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") {
                e.preventDefault();
                submenu.openSubmenu("sessions");
              } else if (e.key === "ArrowLeft" && submenu.activeKey === "sessions") {
                e.preventDefault();
                submenu.closeSubmenuImmediate();
              }
            }}
          >
            <MessageSquare size={14} />
            <span className="vl-quick-opts-label">{t("cc.quickOpts.currentChat")}</span>
            <span className="vl-quick-opts-value">{formatSessionTitle(activeSession?.title, locale)}</span>
            <ChevronRight size={13} className="vl-quick-opts-arrow" />
          </button>

          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={loomReferenceEnabled}
            className="vl-quick-opts-item"
            disabled={!loomEnabled || disabled}
            onMouseEnter={submenu.scheduleClose}
            onClick={onToggleLoomReference}
          >
            <LoomiNavIcon size={14} />
            <span className="vl-quick-opts-label">Loomi</span>
            <span className="vl-quick-opts-value">
              {loomReferenceEnabled ? t("cc.quickOpts.on") : t("cc.quickOpts.off")}
            </span>
            {loomReferenceEnabled && <Check size={13} className="vl-quick-opts-check" />}
          </button>

          <div className="vl-quick-opts-sep" onMouseEnter={submenu.scheduleClose} />

          {hasTranscript && (
            <button
              type="button"
              role="menuitem"
              className="vl-quick-opts-item"
              onMouseEnter={submenu.scheduleClose}
              onClick={() => {
                closeMenu();
                onOpenTranscript();
              }}
            >
              <PanelRightOpen size={14} />
              <span className="vl-quick-opts-label">{t("cc.quickOpts.expandTranscript")}</span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            className="vl-quick-opts-item"
            onMouseEnter={submenu.scheduleClose}
            onClick={() => {
              closeMenu();
              onOpenFullChat();
            }}
          >
            <Expand size={14} />
            <span className="vl-quick-opts-label">{t("cc.quickOpts.openFullChat")}</span>
          </button>
        </div>
      )}

      <CascadingSubmenuPortal
        open={open && submenu.activeKey === "sessions"}
        anchorEl={sessionRowRef.current}
        parentEl={menuRef.current}
        groupId={menuGroupId}
        ariaLabel={t("cc.quickOpts.switchChatAria")}
        preferSide="left"
        className="vl-quick-opts-flyout"
        onMouseEnter={submenu.cancelClose}
        onMouseLeave={submenu.scheduleClose}
      >
        {sessions.length > 5 && (
          <div className="vl-quick-opts-search">
            <Search size={12} />
            <input
              type="text"
              value={sessionQuery}
              placeholder={t("cc.quickOpts.searchPlaceholder")}
              onChange={(e) => setSessionQuery(e.target.value)}
            />
          </div>
        )}
        <button
          type="button"
          role="menuitem"
          className="vl-quick-opts-item is-accent"
          onClick={() => {
            onCreateNewSession();
            submenu.closeSubmenuImmediate();
          }}
        >
          <Plus size={14} />
          <span className="vl-quick-opts-label">{t("cc.common.newConversation")}</span>
        </button>
        <div className="vl-quick-opts-sep" />
        <div className="vl-quick-opts-scroll">
          {filteredSessions.length === 0 ? (
            <div className="vl-quick-opts-empty">{t("cc.quickOpts.emptySearch")}</div>
          ) : (
            filteredSessions.map((s) => (
              <button
                key={s.id}
                type="button"
                role="menuitemradio"
                aria-checked={s.id === activeSessionId}
                className={`vl-quick-opts-item${s.id === activeSessionId ? " is-selected" : ""}`}
                onClick={() => {
                  onSelectSession(s.id);
                  submenu.closeSubmenuImmediate();
                }}
              >
                <span className="vl-quick-opts-label">{formatSessionTitle(s.title, locale)}</span>
                {s.id === activeSessionId && <Check size={13} className="vl-quick-opts-check" />}
              </button>
            ))
          )}
        </div>
      </CascadingSubmenuPortal>
    </div>
  );
}
