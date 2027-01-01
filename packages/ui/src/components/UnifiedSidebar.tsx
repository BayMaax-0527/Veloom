import {
  Blocks,
  Clock,
  Folder,
  FolderOpen,
  FolderSync,
  Moon,
  Search,
  Settings,
  Sparkles,
  SquarePen,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type ConversationGroup,
  type ConversationOrganization,
  getLoomiDisplayName,
  type LoomiAppearanceConfig,
  type ProjectRecord,
  type ProviderInfo,
  type SessionRecord,
} from "@veloom/shared";
import type { AppNavTab } from "../app/AppTypes.js";
import { useT } from "../app/UseLocale.js";
import { confirmAction } from "./ConfirmDialog.js";
import { ConversationSidebarDialogs } from "./ConversationSidebarDialogs.js";
import { LoomiNavIcon } from "./LoomiNavIcon.js";
import { formatAcceleratorLabel } from "./LoomiShortcut.js";
import { SidebarUsagePopover } from "./SidebarUsagePopover.js";
import { UnifiedSidebarGroupMenu, UnifiedSidebarOrgMenu } from "./UnifiedSidebarOrgMenu.js";
import { buildSidebarSections } from "./UnifiedSidebarSections.js";
import {
  type PortalMenuPosition,
  type SidebarSessionStatus,
  UnifiedSidebarSessionRow,
} from "./UnifiedSidebarSessionRow.js";

export type { SidebarSessionStatus };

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
  getSessionStatus?: (sessionId: string) => SidebarSessionStatus | null | undefined;
  organization: ConversationOrganization;
  searchQuery: string;
  onSelectNavTab: (tab: AppNavTab) => void;
  onSearchQueryChange: (q: string) => void;
  onSelectProject: (projectId: string) => void;
  onPickProject: () => void;
  onCreateShowcase?: () => void;
  onRebindProject?: (projectId: string, options?: { migrateLegacyFiles?: boolean }) => void;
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
  providers?: ProviderInfo[];
  onOpenUsage: () => void;
  onOpenSettings: () => void;
}

export function UnifiedSidebar(props: UnifiedSidebarProps) {
  const { t } = useT();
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
  const [openRowMenu, setOpenRowMenu] = useState<PortalMenuPosition | null>(null);
  const [openGroupMenu, setOpenGroupMenu] = useState<PortalMenuPosition | null>(null);
  const [groupModal, setGroupModal] = useState<{ mode: "create" | "edit"; group?: ConversationGroup } | null>(
    null
  );
  const [groupName, setGroupName] = useState("");
  const [renameModal, setRenameModal] = useState<SessionRecord | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const sidebarRef = useRef<HTMLElement | null>(null);

  const openRowMenuId = openRowMenu?.id ?? null;
  const openGroupMenuId = openGroupMenu?.id ?? null;

  const activeProjectId = activeProject?.id ?? null;
  useEffect(() => {
    if (activeProjectId !== undefined) {
      setActiveProjectExpanded(true);
    }
  }, [activeProjectId]);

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
          disabled={!activeProject && navTab === "chat"}
          title={t("sidebar.newChatTooltip")}
          onClick={() => {
            if (!activeProject) {
              onSelectNavTab("chat");
              return;
            }
            props.onNewSession();
          }}
        >
          <SquarePen size={16} strokeWidth={1.75} />
          <span className="vl-sidebar-nav-label">{t("cc.common.newChat")}</span>
        </button>

        <button
          type="button"
          className="vl-sidebar-nav-item"
          aria-current={navTab === "loom" || navTab === "todo" ? "page" : undefined}
          title={`${loomiName} (${formatAcceleratorLabel("CommandOrControl+2")})`}
          onClick={() => onSelectNavTab("loom")}
        >
          <LoomiNavIcon appearance={loomiAppearance} size={16} strokeWidth={1.75} />
          <span className="vl-sidebar-nav-label">{loomiName}</span>
          {pendingTodoCount > 0 && (
            <span
              role="status"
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
          title={`${t("nav.space")} (${formatAcceleratorLabel("CommandOrControl+3")})`}
          onClick={() => onSelectNavTab("space")}
        >
          <Folder size={16} strokeWidth={1.75} />
          <span className="vl-sidebar-nav-label">{t("nav.space")}</span>
        </button>

        <button
          type="button"
          className="vl-sidebar-nav-item"
          aria-current={navTab === "schedules" ? "page" : undefined}
          title={`${t("nav.schedules")} (${formatAcceleratorLabel("CommandOrControl+4")})`}
          onClick={() => onSelectNavTab("schedules")}
        >
          <Clock size={16} strokeWidth={1.75} />
          <span className="vl-sidebar-nav-label">{t("nav.schedules")}</span>
        </button>

        <button
          type="button"
          className="vl-sidebar-nav-item"
          aria-current={navTab === "plugins" ? "page" : undefined}
          title={`${t("nav.plugins")} (${formatAcceleratorLabel("CommandOrControl+5")})`}
          onClick={() => onSelectNavTab("plugins")}
        >
          <Blocks size={16} strokeWidth={1.75} />
          <span className="vl-sidebar-nav-label">{t("nav.plugins")}</span>
        </button>
      </nav>

      {/* Band B: Inline Projects Tree & Sessions */}
      <div className="vl-sidebar-projects-header">
        <span>{organization.archive === "only" ? t("sidebar.archived") : t("sidebar.projects")}</span>
        <UnifiedSidebarOrgMenu
          hasActiveProject={Boolean(activeProject)}
          organization={organization}
          searchOpen={searchOpen}
          searchQuery={searchQuery}
          orgMenuOpen={orgMenuOpen}
          onPickProject={props.onPickProject}
          onToggleSearch={() => {
            const nextOpen = !searchOpen;
            setSearchOpen(nextOpen);
            if (!nextOpen) onSearchQueryChange("");
          }}
          onToggleOrgMenu={() => setOrgMenuOpen((v) => !v)}
          onCloseOrgMenu={() => setOrgMenuOpen(false)}
          onUpdateOrganization={props.onUpdateOrganization}
          onOpenCreateGroup={() => {
            setGroupName("");
            setGroupModal({ mode: "create" });
          }}
          onOpenEditGroup={(group) => {
            setGroupName(group.name);
            setGroupModal({ mode: "edit", group });
          }}
        />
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
          <div className="vl-project-empty-stack">
            <button type="button" className="vl-project-empty-btn" onClick={props.onPickProject}>
              <FolderOpen size={15} />
              <span>{t("sidebar.openFolder")}</span>
            </button>
            {props.onCreateShowcase && (
              <button
                type="button"
                className="vl-project-empty-btn is-showcase"
                title={t("sidebar.tryShowcaseTitle")}
                onClick={props.onCreateShowcase}
              >
                <Sparkles size={14} />
                <span>{t("sidebar.tryShowcase")}</span>
              </button>
            )}
          </div>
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
                    {(proj.pathMissing || proj.inAppData) && props.onRebindProject && (
                      <button
                        type="button"
                        className="vl-icon-button vl-icon-button-xs"
                        title={
                          proj.inAppData ? t("sc.data.legacyProjectWarn") : t("sc.data.projectMissingWarn")
                        }
                        aria-label={
                          proj.inAppData
                            ? t("sc.data.legacyProjectMigrateBtn")
                            : t("sc.data.projectRebindBtn")
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          props.onRebindProject?.(
                            proj.id,
                            proj.inAppData ? { migrateLegacyFiles: true } : undefined
                          );
                        }}
                      >
                        <FolderSync size={12} />
                      </button>
                    )}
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
                        void confirmAction({
                          title: t("sidebar.hideProjectConfirmTitle", { name: proj.name }),
                          description: t("sidebar.hideProjectConfirmDesc"),
                          confirmLabel: t("sidebar.hideProject"),
                          tone: "danger",
                        }).then((ok) => {
                          if (ok) props.onRemoveProject(proj.id);
                        });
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
                              <UnifiedSidebarGroupMenu
                                sectionId={section.id}
                                group={section.group}
                                openGroupMenu={openGroupMenu}
                                onToggleGroupMenu={(triggerEl, sectionId) => {
                                  setOpenRowMenu(null);
                                  if (openGroupMenuId === sectionId) {
                                    setOpenGroupMenu(null);
                                  } else {
                                    const pos = computePortalMenuPos(triggerEl, 84);
                                    setOpenGroupMenu({ id: sectionId, ...pos });
                                  }
                                }}
                                onCloseGroupMenu={() => setOpenGroupMenu(null)}
                                onOpenEditGroup={(group) => {
                                  setGroupName(group.name);
                                  setGroupModal({ mode: "edit", group });
                                }}
                                onRemoveGroup={props.onRemoveGroup}
                              />
                            )}
                          </div>
                        )}

                        {section.rows.map((item) => {
                          const isSelected = navTab === "chat" && item.id === activeSessionId;
                          const isRunning = props.streamingSessionIds
                            ? props.streamingSessionIds.has(item.id)
                            : item.id === streamingSessionId;
                          const sessionStatus = props.getSessionStatus?.(item.id);
                          return (
                            <UnifiedSidebarSessionRow
                              key={item.id}
                              item={item}
                              isSelected={isSelected}
                              isRunning={isRunning}
                              sessionStatus={sessionStatus}
                              organization={organization}
                              openRowMenu={openRowMenu}
                              onToggleRowMenu={(triggerEl, sessionId, estimatedHeight) => {
                                setOpenGroupMenu(null);
                                if (openRowMenuId === sessionId) {
                                  setOpenRowMenu(null);
                                } else {
                                  const pos = computePortalMenuPos(triggerEl, estimatedHeight);
                                  setOpenRowMenu({ id: sessionId, ...pos });
                                }
                              }}
                              onCloseRowMenu={() => setOpenRowMenu(null)}
                              onSelectSession={props.onSelectSession}
                              onStartRename={(record, displayTitle) => {
                                setRenameValue(displayTitle);
                                setRenameModal(record);
                              }}
                              onTogglePin={props.onTogglePin}
                              onToggleArchive={props.onToggleArchive}
                              onMoveToGroup={props.onMoveToGroup}
                              onDeleteSession={props.onDeleteSession}
                              onReorderSession={props.onReorderSession}
                            />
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
          title={`${t("nav.settings")} (${formatAcceleratorLabel("CommandOrControl+,")})`}
          onClick={props.onOpenSettings}
        >
          <Settings size={15} strokeWidth={1.75} />
          <span className="vl-sidebar-footer-name">{t("nav.settings")}</span>
        </button>

        <div className="vl-sidebar-footer-actions">
          <SidebarUsagePopover providers={props.providers} onOpenUsageSettings={props.onOpenUsage} />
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
