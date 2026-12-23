import { formatSessionTitle } from "@veloom/shared/I18n.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as Dialog from "@radix-ui/react-dialog";
import { useT } from "../app/UseLocale.js";
import {
  Archive,
  Check,
  ChevronDown,
  Clock,
  Folder,
  FolderOpen,
  FolderPlus,
  List,
  MoreHorizontal,
  Pencil,
  Pin,
  Search,
  SlidersHorizontal,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import type {
  ConversationGroup,
  ConversationOrganization,
  ProjectRecord,
  SessionRecord,
} from "../../../shared/src/Types.js";

interface Props {
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  sessions: SessionRecord[];
  activeSessionId: string | null;
  streamingSessionId: string | null;
  organization: ConversationOrganization;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  onSelectProject: (projectId: string) => void;
  onPickProject: () => void;
  onRemoveProject: (projectId: string) => void;
  onNewSession: () => void;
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
}

function buildSections(
  sessions: SessionRecord[],
  org: ConversationOrganization,
  labels: { pinned: string; ungrouped: string }
) {
  let rows = sessions.filter((s) =>
    org.archive === "show" ? true : org.archive === "only" ? s.archived : !s.archived
  );
  if (org.order === "updated") {
    rows = [...rows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } else {
    rows = [...rows].sort((a, b) => a.sortOrder - b.sortOrder || b.updatedAt.localeCompare(a.updatedAt));
  }

  const pinned = rows.filter((s) => s.pinned && !s.archived);
  const rest = rows.filter((s) => !(s.pinned && !s.archived));

  const sections: Array<{
    id: string;
    name: string;
    isCustomGroup?: boolean;
    group?: ConversationGroup;
    rows: SessionRecord[];
  }> = [];
  if (pinned.length > 0) {
    sections.push({ id: "pinned", name: labels.pinned, rows: pinned });
  }
  if (!org.grouped) {
    sections.push({ id: "all", name: "", rows: rest });
    return sections;
  }
  const groupIds = new Set(org.groups.map((g) => g.id));
  for (const g of org.groups) {
    sections.push({
      id: g.id,
      name: g.name,
      isCustomGroup: true,
      group: g,
      rows: rest.filter((s) => s.groupId === g.id),
    });
  }
  sections.push({
    id: "ungrouped",
    name: org.groups.length > 0 ? labels.ungrouped : "",
    rows: rest.filter((s) => !s.groupId || !groupIds.has(s.groupId)),
  });
  return sections;
}

export function ConversationSidebar(props: Props) {
  const { locale, t } = useT();
  const {
    projects,
    activeProject,
    sessions,
    activeSessionId,
    streamingSessionId,
    organization,
    searchQuery,
    onSearchQueryChange,
  } = props;

  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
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
  const openRowMenuId = openRowMenu?.id ?? null;
  const openGroupMenuId = openGroupMenu?.id ?? null;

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

  const [groupModal, setGroupModal] = useState<{ mode: "create" | "edit"; group?: ConversationGroup } | null>(
    null
  );
  const [groupName, setGroupName] = useState("");
  const [renameModal, setRenameModal] = useState<SessionRecord | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const sidebarRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const closeMenus = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-popover-root]")) return;
      setProjectMenuOpen(false);
      setOrgMenuOpen(false);
      setOpenRowMenu(null);
      setOpenGroupMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setProjectMenuOpen(false);
        setOrgMenuOpen(false);
        setOpenRowMenu(null);
        setOpenGroupMenu(null);
      }
    };
    const closeFloating = () => {
      setOpenRowMenu(null);
      setOpenGroupMenu(null);
    };
    window.addEventListener("mousedown", closeMenus);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", closeFloating);
    return () => {
      window.removeEventListener("mousedown", closeMenus);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", closeFloating);
    };
  }, []);

  const sections = useMemo(
    () =>
      buildSections(sessions, organization, {
        pinned: t("cc.sidebar.pinned"),
        ungrouped: t("cc.sidebar.ungrouped"),
      }),
    [sessions, organization, t]
  );
  const allEmpty = sections.every((s) => s.rows.length === 0);

  return (
    <aside className="vl-context" ref={sidebarRef} aria-label={t("cc.sidebar.navAria")}>
      {/* Project switcher matching evercalc-next */}
      <div className="vl-context-project" data-popover-root>
        <button
          type="button"
          className="vl-project-switcher"
          aria-expanded={projectMenuOpen}
          onClick={() => setProjectMenuOpen((v) => !v)}
        >
          <Folder size={19} strokeWidth={1.85} />
          <span>
            <strong>{activeProject ? activeProject.name : t("cc.sidebar.pickProject")}</strong>
          </span>
          <ChevronDown size={15} />
        </button>

        {projectMenuOpen && (
          <div className="vl-menu vl-menu-project">
            {projects.length > 0 && (
              <>
                <div className="vl-menu-label">{t("cc.sidebar.openProjects")}</div>
                {projects.map((p) => (
                  <div className="vl-menu-project-row" key={p.id}>
                    <button
                      type="button"
                      className={`vl-menu-item ${p.id === activeProject?.id ? "selected" : ""}`}
                      onClick={() => {
                        props.onSelectProject(p.id);
                        setProjectMenuOpen(false);
                      }}
                    >
                      <Folder size={14} />
                      <span className="vl-menu-item-text">{p.name}</span>
                      {p.id === activeProject?.id && <Check size={13} />}
                    </button>
                    <button
                      type="button"
                      className="vl-menu-row-close"
                      title={t("cc.sidebar.hideProject")}
                      onClick={(e) => {
                        e.stopPropagation();
                        props.onRemoveProject(p.id);
                      }}
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
                <div className="vl-menu-sep" />
              </>
            )}
            <button
              type="button"
              className="vl-menu-item"
              onClick={() => {
                setProjectMenuOpen(false);
                props.onPickProject();
              }}
            >
              <FolderOpen size={14} />
              <span>{t("cc.sidebar.openLocalFolder")}</span>
            </button>
          </div>
        )}
      </div>

      {/* Primary action: New conversation */}
      <div className="vl-home-actions">
        <button type="button" className="vl-nav-row" disabled={!activeProject} onClick={props.onNewSession}>
          <SquarePen size={17} />
          <span>{t("cc.common.newConversation")}</span>
        </button>
      </div>

      {/* Section header: Conversations + Search / Organize / New Group */}
      <div className="vl-sidebar-section-heading">
        <span>
          {organization.archive === "only" ? t("cc.sidebar.archivedChats") : t("cc.sidebar.chatHistory")}
        </span>
        <div className="vl-sidebar-header-actions" data-popover-root>
          <button
            type="button"
            className={`vl-icon-button ${searchOpen || searchQuery ? "active" : ""}`}
            title={t("cc.sidebar.searchProjectTooltip")}
            disabled={!activeProject}
            onClick={() => {
              setSearchOpen((v) => {
                if (v) onSearchQueryChange("");
                return !v;
              });
            }}
          >
            <Search size={15} />
          </button>

          <div className="vl-popover-anchor">
            <button
              type="button"
              className={`vl-icon-button ${orgMenuOpen ? "active" : ""}`}
              title={t("cc.sidebar.organizeTooltip")}
              disabled={!activeProject}
              onClick={() => setOrgMenuOpen((v) => !v)}
            >
              <SlidersHorizontal size={15} />
            </button>

            {orgMenuOpen && (
              <div className="vl-menu vl-menu-end">
                <div className="vl-menu-label">{t("cc.sidebar.groupHeading")}</div>
                <button
                  type="button"
                  className="vl-menu-item"
                  onClick={() => {
                    setOrgMenuOpen(false);
                    void props.onUpdateOrganization({ grouped: true });
                  }}
                >
                  <Folder size={14} />
                  <span className="vl-menu-item-text">{t("cc.sidebar.groupBy")}</span>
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
                  <span className="vl-menu-item-text">{t("cc.sidebar.flatList")}</span>
                  {!organization.grouped && <Check size={13} />}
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
                    <span className="vl-menu-item-text">{t("cc.sidebar.manageGroup", { name: g.name })}</span>
                  </button>
                ))}

                <div className="vl-menu-sep" />
                <div className="vl-menu-label">{t("cc.sidebar.sortHeading")}</div>
                <button
                  type="button"
                  className="vl-menu-item"
                  onClick={() => {
                    setOrgMenuOpen(false);
                    void props.onUpdateOrganization({ order: "updated" });
                  }}
                >
                  <Clock size={14} />
                  <span className="vl-menu-item-text">{t("cc.sidebar.sortUpdated")}</span>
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
                  <span className="vl-menu-item-text">{t("cc.sidebar.sortManual")}</span>
                  {organization.order === "manual" && <Check size={13} />}
                </button>

                <div className="vl-menu-sep" />
                <div className="vl-menu-label">{t("cc.sidebar.archiveHeading")}</div>
                {(
                  [
                    ["hide", t("cc.sidebar.archiveHide")],
                    ["show", t("cc.sidebar.archiveShow")],
                    ["only", t("cc.sidebar.archiveOnly")],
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

          <button
            type="button"
            className="vl-icon-button"
            title={t("cc.sidebar.newGroup")}
            disabled={!activeProject}
            onClick={() => {
              setGroupName("");
              setGroupModal({ mode: "create" });
            }}
          >
            <FolderPlus size={15} />
          </button>
        </div>
      </div>

      {/* Inline search input */}
      {searchOpen && (
        <div className="vl-sidebar-search">
          <Search size={13} className="vl-search-icon" />
          <input
            className="vl-search-input"
            autoFocus
            placeholder={t("cc.sidebar.searchPlaceholder")}
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="vl-search-clear"
              onClick={() => onSearchQueryChange("")}
              title={t("cc.common.clearSearch")}
              aria-label={t("cc.common.clearSearch")}
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {/* Sectioned conversation list */}
      <div
        className="vl-session-list"
        onScroll={() => {
          if (openRowMenu) setOpenRowMenu(null);
          if (openGroupMenu) setOpenGroupMenu(null);
        }}
      >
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
                      title={t("cc.sidebar.groupActions")}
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
                      <MoreHorizontal size={14} />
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
                            <span>{t("cc.sidebar.renameGroup")}</span>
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
                            <span>{t("cc.sidebar.deleteGroup")}</span>
                          </button>
                        </div>,
                        document.body
                      )}
                  </div>
                )}
              </div>
            )}

            {section.rows.map((item) => {
              const isSelected = item.id === activeSessionId;
              const isRunning = item.id === streamingSessionId;
              const menuOpen = openRowMenuId === item.id;
              const displayTitle = formatSessionTitle(item.title, locale);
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
                    if (!Array.from(e.dataTransfer.types).includes("application/x-veloom-session")) return;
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
                    title={displayTitle}
                    onClick={(e) => {
                      if (e.detail > 0) e.currentTarget.blur();
                      props.onSelectSession(item.id);
                    }}
                  >
                    <span>
                      {displayTitle}
                      {item.archived ? t("cc.sidebar.archivedSuffix") : ""}
                    </span>
                    {isRunning && <span className="vl-running-dot" title={t("cc.common.running")} />}
                  </button>

                  <div className="vl-session-actions" data-popover-root>
                    <div className="vl-popover-anchor">
                      <button
                        type="button"
                        className="vl-icon-button vl-icon-button-xs"
                        title={t("cc.sidebar.moreActions")}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenGroupMenu(null);
                          if (openRowMenuId === item.id) {
                            setOpenRowMenu(null);
                          } else {
                            const estimatedH =
                              168 +
                              (organization.groups.length > 0 ? 48 + organization.groups.length * 32 : 0);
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
                                setRenameValue(displayTitle);
                                setRenameModal(item);
                              }}
                            >
                              <Pencil size={13} />
                              <span>{t("cc.sidebar.rename")}</span>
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
                                {item.archived ? t("cc.sidebar.unarchive") : t("cc.sidebar.archiveChat")}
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
                                <span>{item.pinned ? t("cc.sidebar.unpin") : t("cc.sidebar.pin")}</span>
                              </button>
                            )}

                            {organization.groups.length > 0 && (
                              <>
                                <div className="vl-menu-sep" />
                                <div className="vl-menu-label">{t("cc.sidebar.moveToGroup")}</div>
                                <button
                                  type="button"
                                  className="vl-menu-item"
                                  onClick={() => {
                                    setOpenRowMenu(null);
                                    void props.onMoveToGroup(item.id, null);
                                  }}
                                >
                                  <span className="vl-menu-item-text">{t("cc.sidebar.ungrouped")}</span>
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
                              <span>{t("cc.sidebar.deleteChat")}</span>
                            </button>
                          </div>,
                          document.body
                        )}
                    </div>

                    <button
                      type="button"
                      className="vl-icon-button vl-icon-button-xs"
                      title={item.archived ? t("cc.sidebar.unarchive") : t("cc.sidebar.archiveChat")}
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
                        title={item.pinned ? t("cc.sidebar.unpin") : t("cc.sidebar.pin")}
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
            {!activeProject
              ? t("cc.sidebar.emptyNoProject")
              : searchQuery
                ? t("cc.sidebar.emptyNoMatch")
                : organization.archive === "only"
                  ? t("cc.sidebar.emptyNoArchived")
                  : t("cc.sidebar.emptyStartProject")}
          </p>
        )}
      </div>

      {/* Create / Edit group modal */}
      <Dialog.Root open={groupModal !== null} onOpenChange={(o) => !o && setGroupModal(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">
              {groupModal?.mode === "edit" ? t("cc.sidebar.manageGroupTitle") : t("cc.sidebar.newGroup")}
            </Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              {t("cc.sidebar.currentProject", {
                name: activeProject?.name ?? t("cc.sidebar.unselected"),
              })}
            </Dialog.Description>
            <input
              className="text-input"
              autoFocus
              placeholder={t("cc.sidebar.groupNamePlaceholder")}
              value={groupName}
              maxLength={60}
              onChange={(e) => setGroupName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && groupName.trim() && groupModal) {
                  const target = groupModal;
                  setGroupModal(null);
                  if (target.mode === "edit" && target.group) {
                    void props.onRenameGroup(target.group.id, groupName.trim());
                  } else {
                    void props.onCreateGroup(groupName.trim());
                  }
                }
              }}
            />
            {groupModal?.mode === "edit" && (
              <p className="vl-dialog-hint">{t("cc.sidebar.deleteGroupHint")}</p>
            )}
            <div className="vl-dialog-footer">
              {groupModal?.mode === "edit" && groupModal.group && (
                <button
                  type="button"
                  className="vl-modal-text-btn is-danger"
                  style={{ marginRight: "auto" }}
                  onClick={() => {
                    const id = groupModal.group!.id;
                    setGroupModal(null);
                    void props.onRemoveGroup(id);
                  }}
                >
                  {t("cc.sidebar.deleteGroup")}
                </button>
              )}
              <button type="button" className="vl-modal-text-btn" onClick={() => setGroupModal(null)}>
                {t("cc.common.cancel")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={!groupName.trim()}
                onClick={() => {
                  if (!groupModal || !groupName.trim()) return;
                  const target = groupModal;
                  setGroupModal(null);
                  if (target.mode === "edit" && target.group) {
                    void props.onRenameGroup(target.group.id, groupName.trim());
                  } else {
                    void props.onCreateGroup(groupName.trim());
                  }
                }}
              >
                {groupModal?.mode === "edit" ? t("cc.common.save") : t("cc.common.create")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Rename conversation modal */}
      <Dialog.Root open={renameModal !== null} onOpenChange={(o) => !o && setRenameModal(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">{t("cc.sidebar.renameChatTitle")}</Dialog.Title>
            <input
              className="text-input"
              autoFocus
              value={renameValue}
              maxLength={120}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && renameValue.trim() && renameModal) {
                  const id = renameModal.id;
                  setRenameModal(null);
                  void props.onRenameSession(id, renameValue.trim());
                }
              }}
            />
            <div className="vl-dialog-footer">
              <button type="button" className="vl-modal-text-btn" onClick={() => setRenameModal(null)}>
                {t("cc.common.cancel")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={!renameValue.trim()}
                onClick={() => {
                  if (!renameModal || !renameValue.trim()) return;
                  const id = renameModal.id;
                  setRenameModal(null);
                  void props.onRenameSession(id, renameValue.trim());
                }}
              >
                {t("cc.common.save")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </aside>
  );
}
