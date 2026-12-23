import { formatSessionTitle } from "@veloom/shared/I18n.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  BarChart3,
  Blocks,
  Check,
  Clock,
  Folder,
  FolderOpen,
  FolderPlus,
  List,
  Loader2,
  Moon,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  SquarePen,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import {
  getLoomiDisplayName,
  type ConversationGroup,
  type ConversationOrganization,
  type ProjectRecord,
  type SessionRecord,
  type LoomiAppearanceConfig,
} from "../../../shared/src/Types.js";
import type { AppNavTab } from "../app/AppTypes.js";
import { useT } from "../app/UseLocale.js";
import { ConversationSidebarDialogs } from "./ConversationSidebarDialogs.js";
import { LoomiNavIcon } from "./LoomiNavIcon.js";
import { buildSidebarSections } from "./UnifiedSidebarSections.js";

export interface UnifiedSidebarProps {
  navTab: AppNavTab;
  pendingTodoCount: number;
  loomRunningCycle: boolean;
  loomiAppearance?: LoomiAppearanceConfig;
  theme: "light" | "dark";
  settingsOpen: boolean;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  sessions: SessionRecord[];
  activeSessionId: string | null;
  streamingSessionId: string | null;
  streamingSessionIds?: ReadonlySet<string>;
  organization: ConversationOrganization;
  searchQuery: string;
  onSelectNavTab: (tab: AppNavTab) => void;
  onSearchQueryChange: (q: string) => void;
  onSelectProject: (projectId: string) => void;
  onPickProject: () => void;
  onRemoveProject: (projectId: string) => void;
  onNewSession: () => void;
  unsentDraftTitle?: string | null;
  onSelectDraftSession?: () => void;
  onDiscardDraftSession?: () => void;
  onSelectSession: (sessionId: string) => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void>;
  onTogglePin: (sessionId: string, pinned: boolean) => Promise<void>;
  onToggleArchive: (sessionId: string, archived: boolean) => Promise<void>;
  onMoveToGroup: (sessionId: string, groupId: string | null) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onReorderSession: (sourceId: string, targetId: string) => Promise<void>;
  onUpdateOrganization: (
    patch: Partial<Pick<ConversationOrganization, "grouped" | "order" | "archive">>
  ) => Promise<void>;
  onCreateGroup: (name: string) => Promise<void>;
  onRenameGroup: (groupId: string, name: string) => Promise<void>;
  onRemoveGroup: (groupId: string) => Promise<void>;
  onToggleTheme: () => void;
  onOpenUsage: () => void;
  onOpenSettings: () => void;
}

export function UnifiedSidebar(props: UnifiedSidebarProps) {
  const { locale, t } = useT();
  const {
    navTab,
    pendingTodoCount,
    loomRunningCycle,
    loomiAppearance,
    theme,
    settingsOpen,
    projects,
    activeProject,
    sessions,
    activeSessionId,
    streamingSessionId,
    organization,
    searchQuery,
    onSelectNavTab,
    onSearchQueryChange,
  } = props;

  const [activeProjectExpanded, setActiveProjectExpanded] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [orgMenuOpen, setOrgMenuOpen] = useState(false);
  const [openRowMenu, setOpenRowMenu] = useState<{
    id: string;
    top?: number;
    bottom?: number;
    left: number;
  } | null>(null);
  const [openGroupMenu, setOpenGroupMenu] = useState<{
    id: string;
    top?: number;
    bottom?: number;
    left: number;
  } | null>(null);
  const [groupModal, setGroupModal] = useState<{ mode: "create" | "edit"; group?: ConversationGroup } | null>(
    null
  );
  const [groupName, setGroupName] = useState("");
  const [renameModal, setRenameModal] = useState<SessionRecord | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const sidebarRef = useRef<HTMLElement | null>(null);

  const openRowMenuId = openRowMenu?.id ?? null;
  const openGroupMenuId = openGroupMenu?.id ?? null;

  useEffect(() => {
    setActiveProjectExpanded(true);
  }, [activeProject?.id]);

  function computePortalMenuPos(triggerEl: HTMLElement, estimatedHeight: number, menuWidth = 176) {
    const rect = triggerEl.getBoundingClientRect();
    const minLeft = sidebarRef.current ? Math.round(sidebarRef.current.getBoundingClientRect().left) + 8 : 12;
    const left = Math.max(minLeft, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 12));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    if (spaceBelow < estimatedHeight && rect.top > estimatedHeight + 12) {
      return { bottom: window.innerHeight - rect.top + 4, left };
    }
    return { top: rect.bottom + 4, left };
  }

  useEffect(() => {
    const closeMenus = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-popover-root]")) return;
      setOrgMenuOpen(false);
      setOpenRowMenu(null);
      setOpenGroupMenu(null);
    };
    const closeAll = () => {
      setOrgMenuOpen(false);
      setOpenRowMenu(null);
      setOpenGroupMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeAll();
    };
    const closeFloating = () => {
      setOpenRowMenu(null);
      setOpenGroupMenu(null);
    };
    window.addEventListener("mousedown", closeMenus);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", closeFloating);
    window.addEventListener("blur", closeAll);
    return () => {
      window.removeEventListener("mousedown", closeMenus);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", closeFloating);
      window.removeEventListener("blur", closeAll);
    };
  }, []);

  const sections = useMemo(
    () =>
      buildSidebarSections(sessions, organization, {
        pinned: t("nav.pinned"),
        ungrouped: t("nav.ungrouped"),
      }),
    [sessions, organization, t]
  );
  const showUnsentDraft =
    props.unsentDraftTitle != null && !searchQuery.trim() && organization.archive !== "only";
  const allEmpty = !showUnsentDraft && sections.every((s) => s.rows.length === 0);
  const loomiName = getLoomiDisplayName(loomiAppearance);

  return (
    <aside className="vl-unified-sidebar" ref={sidebarRef} aria-label={t("sidebar.aria")}>
      {/* Band A: Top Global Primary Navigation */}
      <nav className="vl-sidebar-primary-nav" aria-label={t("sidebar.navAria")}>
        <button
          type="button"
          className="vl-sidebar-nav-item"
          disabled={!activeProject}
          title={t("sidebar.newChatTooltip")}
          onClick={props.onNewSession}
        >
          <SquarePen size={16} strokeWidth={1.75} />
          <span className="vl-sidebar-nav-label">{t("cc.common.newChat")}</span>
        </button>

        <button
          type="button"
          className="vl-sidebar-nav-item"
          aria-current={navTab === "loom" || navTab === "todo" ? "page" : undefined}
          title={`${loomiName} (⌘2)`}
          onClick={() => onSelectNavTab("loom")}
        >
          <LoomiNavIcon appearance={loomiAppearance} size={16} strokeWidth={1.75} />
          <span className="vl-sidebar-nav-label">{loomiName}</span>
          {pendingTodoCount > 0 && (
            <span
              className="vl-sidebar-nav-badge"
              aria-label={t("sidebar.pendingTodosAria", { count: pendingTodoCount })}
            >
              {pendingTodoCount > 99 ? "99+" : pendingTodoCount}
            </span>
          )}
          {loomRunningCycle && (
            <span className="vl-sidebar-nav-dot" title={t("sidebar.organizingTooltip", { loomiName })} />
          )}
        </button>

        <button
          type="button"
          className="vl-sidebar-nav-item"
          aria-current={navTab === "space" ? "page" : undefined}
          title={`${t("nav.space")} (⌘3)`}
          onClick={() => onSelectNavTab("space")}
        >
          <Folder size={16} strokeWidth={1.75} />
          <span className="vl-sidebar-nav-label">{t("nav.space")}</span>
        </button>

        <button
          type="button"
          className="vl-sidebar-nav-item"
          aria-current={navTab === "schedules" ? "page" : undefined}
          title={`${t("nav.schedules")} (⌘4)`}
          onClick={() => onSelectNavTab("schedules")}
        >
          <Clock size={16} strokeWidth={1.75} />
          <span className="vl-sidebar-nav-label">{t("nav.schedules")}</span>
        </button>

        <button
          type="button"
          className="vl-sidebar-nav-item"
          aria-current={navTab === "plugins" ? "page" : undefined}
          title={`${t("nav.plugins")} (⌘5)`}
          onClick={() => onSelectNavTab("plugins")}
        >
          <Blocks size={16} strokeWidth={1.75} />
          <span className="vl-sidebar-nav-label">{t("nav.plugins")}</span>
        </button>
      </nav>

      {/* Band B: Inline Projects Tree & Sessions */}
      <div className="vl-sidebar-projects-header">
        <span>{organization.archive === "only" ? t("sidebar.archived") : t("sidebar.projects")}</span>
        <div className="vl-sidebar-header-actions" data-popover-root>
          <button
            type="button"
            className="vl-icon-button vl-icon-button-xs"
            title={t("nav.openProject")}
            aria-label={t("nav.openProject")}
            onClick={props.onPickProject}
          >
            <Plus size={14} />
          </button>

          <button
            type="button"
            className={`vl-icon-button vl-icon-button-xs ${searchOpen || searchQuery ? "active" : ""}`}
            title={t("nav.searchConversations")}
            aria-label={t("nav.searchConversations")}
            disabled={!activeProject}
            onClick={() => {
              const nextOpen = !searchOpen;
              setSearchOpen(nextOpen);
              if (!nextOpen) onSearchQueryChange("");
            }}
          >
            <Search size={13} />
          </button>

          <div className="vl-popover-anchor">
            <button
              type="button"
              className={`vl-icon-button vl-icon-button-xs ${orgMenuOpen ? "active" : ""}`}
              title={t("sidebar.orgTooltip")}
              aria-label={t("sidebar.orgTooltip")}
              aria-haspopup="menu"
              aria-expanded={orgMenuOpen}
              disabled={!activeProject}
              onClick={() => setOrgMenuOpen((v) => !v)}
            >
              <SlidersHorizontal size={13} />
            </button>

            {orgMenuOpen && (
              <div className="vl-menu vl-menu-end">
                <div className="vl-menu-label">{t("sidebar.groupHeading")}</div>
                <button
                  type="button"
                  className="vl-menu-item"
                  onClick={() => {
                    setOrgMenuOpen(false);
                    void props.onUpdateOrganization({ grouped: true });
                  }}
                >
                  <Folder size={14} />
                  <span className="vl-menu-item-text">{t("sidebar.groupBy")}</span>
                  {organization.grouped && <Check size={13} />}
                </button>
                <button
                  type="button"
                  className="vl-menu-item"
                  onClick={() => {
                    setOrgMenuOpen(false);
                    void props.onUpdateOrganization({ grouped: false });
                  }}
                >
                  <List size={14} />
                  <span className="vl-menu-item-text">{t("sidebar.flatList")}</span>
                  {!organization.grouped && <Check size={13} />}
                </button>
                <button
                  type="button"
                  className="vl-menu-item"
                  onClick={() => {
                    setOrgMenuOpen(false);
                    setGroupName("");
                    setGroupModal({ mode: "create" });
                  }}
                >
                  <FolderPlus size={14} />
                  <span className="vl-menu-item-text">{t("sidebar.newGroup")}</span>
                </button>
                {organization.groups.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    className="vl-menu-item"
                    onClick={() => {
                      setOrgMenuOpen(false);
                      setGroupName(g.name);
                      setGroupModal({ mode: "edit", group: g });
                    }}
                  >
                    <Pencil size={13} />
                    <span className="vl-menu-item-text">{t("sidebar.manageGroup", { name: g.name })}</span>
                  </button>
                ))}

                <div className="vl-menu-sep" />
                <div className="vl-menu-label">{t("sidebar.sortHeading")}</div>
                <button
                  type="button"
                  className="vl-menu-item"
                  onClick={() => {
                    setOrgMenuOpen(false);
                    void props.onUpdateOrganization({ order: "updated" });
                  }}
                >
                  <Clock size={14} />
                  <span className="vl-menu-item-text">{t("sidebar.sortUpdated")}</span>
                  {organization.order === "updated" && <Check size={13} />}
                </button>
                <button
                  type="button"
                  className="vl-menu-item"
                  onClick={() => {
                    setOrgMenuOpen(false);
                    void props.onUpdateOrganization({ order: "manual" });
                  }}
                >
                  <SlidersHorizontal size={14} />
                  <span className="vl-menu-item-text">{t("sidebar.sortManual")}</span>
                  {organization.order === "manual" && <Check size={13} />}
                </button>

                <div className="vl-menu-sep" />
                <div className="vl-menu-label">{t("sidebar.archiveHeading")}</div>
                {(
                  [
                    ["hide", t("sidebar.archiveHide")],
                    ["show", t("sidebar.archiveShow")],
                    ["only", t("sidebar.archiveOnly")],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="vl-menu-item"
                    onClick={() => {
                      setOrgMenuOpen(false);
                      void props.onUpdateOrganization({ archive: key });
                    }}
                  >
                    <Archive size={14} />
                    <span className="vl-menu-item-text">{label}</span>
                    {organization.archive === key && <Check size={13} />}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {(searchOpen || searchQuery) && (
        <div className="vl-sidebar-search">
          <Search size={13} className="vl-search-icon" />
          <input
            className="vl-search-input"
            autoFocus={searchOpen}
            placeholder={t("sidebar.searchPlaceholder")}
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="vl-search-clear"
              onClick={() => onSearchQueryChange("")}
              title={t("sidebar.clearSearch")}
              aria-label={t("sidebar.clearSearch")}
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      <div
        className="vl-sidebar-projects-scroll"
        onScroll={() => {
          if (openRowMenu) setOpenRowMenu(null);
          if (openGroupMenu) setOpenGroupMenu(null);
        }}
      >
        {projects.length === 0 ? (
          <button type="button" className="vl-project-empty-btn" onClick={props.onPickProject}>
            <FolderOpen size={15} />
            <span>{t("sidebar.openFolder")}</span>
          </button>
        ) : (
          projects.map((proj) => {
            const isActiveProj = proj.id === activeProject?.id;
            const isExpanded = isActiveProj && activeProjectExpanded;
            return (
              <div key={proj.id} className="vl-project-branch">
                <div className="vl-project-folder-row" data-active={isActiveProj ? "true" : undefined}>
                  <button
                    type="button"
                    className="vl-project-folder-btn"
                    title={proj.path}
                    aria-expanded={isExpanded}
                    onClick={(e) => {
                      if (e.detail > 0) e.currentTarget.blur();
                      if (isActiveProj) {
                        setActiveProjectExpanded((v) => !v);
                      } else {
                        props.onSelectProject(proj.id);
                      }
                    }}
                  >
                    {isExpanded ? (
                      <FolderOpen size={15} strokeWidth={1.8} />
                    ) : (
                      <Folder size={15} strokeWidth={1.8} />
                    )}
                    <span className="vl-project-folder-name">{proj.name}</span>
                  </button>

                  <div className="vl-project-folder-actions">
                    {isActiveProj && (
                      <button
                        type="button"
                        className="vl-icon-button vl-icon-button-xs"
                        title={t("sidebar.newChatInProject", { name: proj.name })}
                        aria-label={t("sidebar.newChatInProject", { name: proj.name })}
                        onClick={(e) => {
                          e.stopPropagation();
                          props.onNewSession();
                        }}
                      >
                        <SquarePen size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="vl-icon-button vl-icon-button-xs"
                      title={t("sidebar.hideProject")}
                      aria-label={t("sidebar.hideProjectAria", { name: proj.name })}
                      onClick={(e) => {
                        e.stopPropagation();
                        props.onRemoveProject(proj.id);
                      }}
                    >
                      <X size={12} />
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="vl-project-sessions-tree">
                    {showUnsentDraft && (
                      <div
                        className="vl-session-row"
                        data-selected={navTab === "chat" && activeSessionId === null ? "true" : undefined}
                      >
                        <button
                          type="button"
                          className="vl-session-open"
                          title={props.unsentDraftTitle || t("cc.common.newChat")}
                          onClick={(e) => {
                            if (e.detail > 0) e.currentTarget.blur();
                            (props.onSelectDraftSession ?? props.onNewSession)();
                          }}
                        >
                          <span>{props.unsentDraftTitle || t("cc.common.newChat")}</span>
                        </button>
                        {props.onDiscardDraftSession && (
                          <div className="vl-session-actions">
                            <button
                              type="button"
                              className="vl-icon-button vl-icon-button-xs"
                              title={t("sidebar.deleteChat")}
                              aria-label={t("sidebar.deleteChat")}
                              onClick={(e) => {
                                e.stopPropagation();
                                props.onDiscardDraftSession?.();
                              }}
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                    {sections.map((section) => (
                      <div key={section.id} className="vl-session-section">
                        {section.name && (
                          <div
                            className={`vl-sidebar-group ${section.isCustomGroup ? "vl-conversation-group" : ""}`}
                            data-actions-open={openGroupMenuId === section.id ? "true" : undefined}
                            data-popover-root
                          >
                            <span>{section.name}</span>
                            {section.isCustomGroup && section.group && (
                              <div className="vl-popover-anchor">
                                <button
                                  type="button"
                                  className="vl-icon-button vl-icon-button-xs"
                                  title={t("sidebar.groupActions")}
                                  aria-label={t("sidebar.groupActions")}
                                  aria-haspopup="menu"
                                  aria-expanded={openGroupMenuId === section.id}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setOpenRowMenu(null);
                                    if (openGroupMenuId === section.id) {
                                      setOpenGroupMenu(null);
                                    } else {
                                      const pos = computePortalMenuPos(e.currentTarget, 84);
                                      setOpenGroupMenu({ id: section.id, ...pos });
                                    }
                                  }}
                                >
                                  <MoreHorizontal size={13} />
                                </button>
                                {openGroupMenu?.id === section.id &&
                                  createPortal(
                                    <div
                                      className="vl-menu vl-menu-portal"
                                      data-popover-root
                                      style={{
                                        top: openGroupMenu.top,
                                        bottom: openGroupMenu.bottom,
                                        left: openGroupMenu.left,
                                      }}
                                    >
                                      <button
                                        type="button"
                                        className="vl-menu-item"
                                        onClick={() => {
                                          setOpenGroupMenu(null);
                                          setGroupName(section.group!.name);
                                          setGroupModal({ mode: "edit", group: section.group });
                                        }}
                                      >
                                        <Pencil size={13} />
                                        <span>{t("sidebar.renameGroup")}</span>
                                      </button>
                                      <button
                                        type="button"
                                        className="vl-menu-item danger"
                                        onClick={() => {
                                          setOpenGroupMenu(null);
                                          void props.onRemoveGroup(section.group!.id);
                                        }}
                                      >
                                        <Trash2 size={13} />
                                        <span>{t("sidebar.deleteGroup")}</span>
                                      </button>
                                    </div>,
                                    document.body
                                  )}
                              </div>
                            )}
                          </div>
                        )}

                        {section.rows.map((item) => {
                          const isSelected = navTab === "chat" && item.id === activeSessionId;
                          const isRunning = props.streamingSessionIds
                            ? props.streamingSessionIds.has(item.id)
                            : item.id === streamingSessionId;
                          const menuOpen = openRowMenuId === item.id;
                          return (
                            <div
                              key={item.id}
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
                                if (
                                  !Array.from(e.dataTransfer.types).includes("application/x-veloom-session")
                                )
                                  return;
                                e.preventDefault();
                                const sourceId = e.dataTransfer.getData("application/x-veloom-session");
                                if (sourceId && sourceId !== item.id) {
                                  void props.onReorderSession(sourceId, item.id);
                                }
                              }}
                            >
                              <button
                                type="button"
                                className="vl-session-open"
                                title={formatSessionTitle(item.title, locale)}
                                onClick={(e) => {
                                  if (e.detail > 0) e.currentTarget.blur();
                                  props.onSelectSession(item.id);
                                }}
                              >
                                <span>
                                  {formatSessionTitle(item.title, locale)}
                                  {item.archived ? t("sidebar.archivedSuffix") : ""}
                                </span>
                                {isRunning && (
                                  <Loader2
                                    size={13}
                                    className="spin vl-session-spinner"
                                    aria-label={t("common.running")}
                                  />
                                )}
                              </button>

                              <div className="vl-session-actions" data-popover-root>
                                <div className="vl-popover-anchor">
                                  <button
                                    type="button"
                                    className="vl-icon-button vl-icon-button-xs"
                                    title={t("sidebar.moreActions")}
                                    aria-label={t("sidebar.moreActions")}
                                    aria-haspopup="menu"
                                    aria-expanded={openRowMenuId === item.id}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setOpenGroupMenu(null);
                                      if (openRowMenuId === item.id) {
                                        setOpenRowMenu(null);
                                      } else {
                                        const estimatedH =
                                          168 +
                                          (organization.groups.length > 0
                                            ? 48 + organization.groups.length * 32
                                            : 0);
                                        const pos = computePortalMenuPos(e.currentTarget, estimatedH);
                                        setOpenRowMenu({ id: item.id, ...pos });
                                      }
                                    }}
                                  >
                                    <MoreHorizontal size={14} />
                                  </button>

                                  {menuOpen &&
                                    openRowMenu &&
                                    createPortal(
                                      <div
                                        className="vl-menu vl-menu-portal"
                                        data-popover-root
                                        style={{
                                          top: openRowMenu.top,
                                          bottom: openRowMenu.bottom,
                                          left: openRowMenu.left,
                                        }}
                                      >
                                        <button
                                          type="button"
                                          className="vl-menu-item"
                                          onClick={() => {
                                            setOpenRowMenu(null);
                                            setRenameValue(formatSessionTitle(item.title, locale));
                                            setRenameModal(item);
                                          }}
                                        >
                                          <Pencil size={13} />
                                          <span>{t("sidebar.rename")}</span>
                                        </button>
                                        <button
                                          type="button"
                                          className="vl-menu-item"
                                          onClick={() => {
                                            setOpenRowMenu(null);
                                            void props.onToggleArchive(item.id, !item.archived);
                                          }}
                                        >
                                          <Archive size={13} />
                                          <span>
                                            {item.archived
                                              ? t("sidebar.unarchive")
                                              : t("sidebar.archiveChat")}
                                          </span>
                                        </button>
                                        {!item.archived && (
                                          <button
                                            type="button"
                                            className="vl-menu-item"
                                            onClick={() => {
                                              setOpenRowMenu(null);
                                              void props.onTogglePin(item.id, !item.pinned);
                                            }}
                                          >
                                            <Pin size={13} />
                                            <span>{item.pinned ? t("sidebar.unpin") : t("sidebar.pin")}</span>
                                          </button>
                                        )}

                                        {organization.groups.length > 0 && (
                                          <>
                                            <div className="vl-menu-sep" />
                                            <div className="vl-menu-label">{t("sidebar.moveToGroup")}</div>
                                            <button
                                              type="button"
                                              className="vl-menu-item"
                                              onClick={() => {
                                                setOpenRowMenu(null);
                                                void props.onMoveToGroup(item.id, null);
                                              }}
                                            >
                                              <span className="vl-menu-item-text">{t("nav.ungrouped")}</span>
                                              {!item.groupId && <Check size={13} />}
                                            </button>
                                            {organization.groups.map((g) => (
                                              <button
                                                key={g.id}
                                                type="button"
                                                className="vl-menu-item"
                                                onClick={() => {
                                                  setOpenRowMenu(null);
                                                  void props.onMoveToGroup(item.id, g.id);
                                                }}
                                              >
                                                <span className="vl-menu-item-text">{g.name}</span>
                                                {item.groupId === g.id && <Check size={13} />}
                                              </button>
                                            ))}
                                          </>
                                        )}

                                        <div className="vl-menu-sep" />
                                        <button
                                          type="button"
                                          className="vl-menu-item danger"
                                          onClick={() => {
                                            setOpenRowMenu(null);
                                            void props.onDeleteSession(item.id);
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
                                  aria-label={
                                    item.archived ? t("sidebar.unarchive") : t("sidebar.archiveChat")
                                  }
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void props.onToggleArchive(item.id, !item.archived);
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
                                      void props.onTogglePin(item.id, !item.pinned);
                                    }}
                                  >
                                    <Pin size={13} />
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ))}

                    {allEmpty && (
                      <p className="vl-sidebar-empty">
                        {searchQuery
                          ? t("sidebar.emptySearch")
                          : organization.archive === "only"
                            ? t("sidebar.emptyArchive")
                            : t("sidebar.emptyStart")}
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Band C: Bottom Pinned Footer */}
      <footer className="vl-sidebar-footer">
        <button
          type="button"
          className="vl-sidebar-footer-main"
          aria-expanded={settingsOpen}
          title={`${t("nav.settings")} (⌘,)`}
          onClick={props.onOpenSettings}
        >
          <Settings size={15} strokeWidth={1.75} />
          <span className="vl-sidebar-footer-name">{t("nav.settings")}</span>
        </button>

        <div className="vl-sidebar-footer-actions">
          <button
            type="button"
            className="vl-icon-button vl-icon-button-xs"
            data-tooltip={t("nav.usage")}
            data-tooltip-pos="top"
            aria-label={t("nav.usage")}
            onClick={props.onOpenUsage}
          >
            <BarChart3 size={14} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            className="vl-icon-button vl-icon-button-xs"
            data-tooltip={t("nav.toggleTheme")}
            data-tooltip-pos="top"
            aria-label={t("nav.toggleTheme")}
            onClick={props.onToggleTheme}
          >
            {theme === "light" ? <Moon size={14} strokeWidth={1.75} /> : <Sun size={14} strokeWidth={1.75} />}
          </button>
        </div>
      </footer>

      <ConversationSidebarDialogs
        activeProject={activeProject}
        groupModal={groupModal}
        groupName={groupName}
        onGroupNameChange={setGroupName}
        onCloseGroupModal={() => setGroupModal(null)}
        onCreateGroup={props.onCreateGroup}
        onRenameGroup={props.onRenameGroup}
        onRemoveGroup={props.onRemoveGroup}
        renameModal={renameModal}
        renameValue={renameValue}
        onRenameValueChange={setRenameValue}
        onCloseRenameModal={() => setRenameModal(null)}
        onRenameSession={props.onRenameSession}
      />
    </aside>
  );
}
