import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as Dialog from "@radix-ui/react-dialog";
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

function buildSections(sessions: SessionRecord[], org: ConversationOrganization) {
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
    sections.push({ id: "pinned", name: "置顶", rows: pinned });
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
    name: org.groups.length > 0 ? "未分组" : "",
    rows: rest.filter((s) => !s.groupId || !groupIds.has(s.groupId)),
  });
  return sections;
}

export function ConversationSidebar(props: Props) {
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

  const sections = useMemo(() => buildSections(sessions, organization), [sessions, organization]);
  const allEmpty = sections.every((s) => s.rows.length === 0);

  return (
    <aside className="vl-context" ref={sidebarRef} aria-label="项目与对话导航">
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
            <strong>{activeProject ? activeProject.name : "选择本地项目"}</strong>
          </span>
          <ChevronDown size={15} />
        </button>

        {projectMenuOpen && (
          <div className="vl-menu vl-menu-project">
            {projects.length > 0 && (
              <>
                <div className="vl-menu-label">已打开的项目</div>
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
                      title="从列表中隐藏该项目"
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
              <span>打开本地文件夹…</span>
            </button>
          </div>
        )}
      </div>

      {/* Primary action: New conversation */}
      <div className="vl-home-actions">
        <button type="button" className="vl-nav-row" disabled={!activeProject} onClick={props.onNewSession}>
          <SquarePen size={17} />
          <span>新建对话</span>
        </button>
      </div>

      {/* Section header: Conversations + Search / Organize / New Group */}
      <div className="vl-sidebar-section-heading">
        <span>{organization.archive === "only" ? "已归档对话" : "对话记录"}</span>
        <div className="vl-sidebar-header-actions" data-popover-root>
          <button
            type="button"
            className={`vl-icon-button ${searchOpen || searchQuery ? "active" : ""}`}
            title="搜索当前项目的对话（标题与正文）"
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
              title="对话编排"
              disabled={!activeProject}
              onClick={() => setOrgMenuOpen((v) => !v)}
            >
              <SlidersHorizontal size={15} />
            </button>

            {orgMenuOpen && (
              <div className="vl-menu vl-menu-end">
                <div className="vl-menu-label">对话分组</div>
                <button
                  type="button"
                  className="vl-menu-item"
                  onClick={() => {
                    setOrgMenuOpen(false);
                    void props.onUpdateOrganization({ grouped: true });
                  }}
                >
                  <Folder size={14} />
                  <span className="vl-menu-item-text">按分组显示</span>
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
                  <span className="vl-menu-item-text">平铺显示</span>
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
                    <span className="vl-menu-item-text">管理分组：{g.name}</span>
                  </button>
                ))}

                <div className="vl-menu-sep" />
                <div className="vl-menu-label">排序</div>
                <button
                  type="button"
                  className="vl-menu-item"
                  onClick={() => {
                    setOrgMenuOpen(false);
                    void props.onUpdateOrganization({ order: "updated" });
                  }}
                >
                  <Clock size={14} />
                  <span className="vl-menu-item-text">最近更新</span>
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
                  <span className="vl-menu-item-text">手动排序（支持拖拽）</span>
                  {organization.order === "manual" && <Check size={13} />}
                </button>

                <div className="vl-menu-sep" />
                <div className="vl-menu-label">归档</div>
                {(
                  [
                    ["hide", "隐藏已归档对话"],
                    ["show", "显示已归档对话"],
                    ["only", "仅显示已归档对话"],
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
            title="新建对话分组"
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
            placeholder="搜索当前项目对话…"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="vl-search-clear"
              onClick={() => onSearchQueryChange("")}
              title="清除搜索"
              aria-label="清除搜索"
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
                      title="分组操作"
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
                            <span>重命名分组</span>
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
                            <span>删除分组</span>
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
                    title={item.title}
                    onClick={() => props.onSelectSession(item.id)}
                  >
                    <span>
                      {item.title}
                      {item.archived ? " · 已归档" : ""}
                    </span>
                    {isRunning && <span className="vl-running-dot" title="运行中" />}
                  </button>

                  <div className="vl-session-actions" data-popover-root>
                    <div className="vl-popover-anchor">
                      <button
                        type="button"
                        className="vl-icon-button vl-icon-button-xs"
                        title="更多操作"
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
                                setRenameValue(item.title);
                                setRenameModal(item);
                              }}
                            >
                              <Pencil size={13} />
                              <span>重命名</span>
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
                              <span>{item.archived ? "取消归档" : "归档对话"}</span>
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
                                <span>{item.pinned ? "取消置顶" : "置顶对话"}</span>
                              </button>
                            )}

                            {organization.groups.length > 0 && (
                              <>
                                <div className="vl-menu-sep" />
                                <div className="vl-menu-label">移动到分组</div>
                                <button
                                  type="button"
                                  className="vl-menu-item"
                                  onClick={() => {
                                    setOpenRowMenu(null);
                                    void props.onMoveToGroup(item.id, null);
                                  }}
                                >
                                  <span className="vl-menu-item-text">未分组</span>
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
                              <span>删除对话</span>
                            </button>
                          </div>,
                          document.body
                        )}
                    </div>

                    <button
                      type="button"
                      className="vl-icon-button vl-icon-button-xs"
                      title={item.archived ? "取消归档" : "归档对话"}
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
                        title={item.pinned ? "取消置顶" : "置顶对话"}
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
              ? "先打开一个本地项目文件夹"
              : searchQuery
                ? "没有匹配的对话"
                : organization.archive === "only"
                  ? "暂无已归档对话"
                  : "从新对话开始这个项目"}
          </p>
        )}
      </div>

      {/* Create / Edit group modal */}
      <Dialog.Root open={groupModal !== null} onOpenChange={(o) => !o && setGroupModal(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">
              {groupModal?.mode === "edit" ? "管理对话分组" : "新建对话分组"}
            </Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              当前项目：{activeProject?.name ?? "未选择"}
            </Dialog.Description>
            <input
              className="text-input"
              autoFocus
              placeholder="输入分组名称"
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
              <p className="vl-dialog-hint">删除分组后，组内对话会回到“未分组”，对话内容不会删除。</p>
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
                  删除分组
                </button>
              )}
              <button type="button" className="vl-modal-text-btn" onClick={() => setGroupModal(null)}>
                取消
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
                {groupModal?.mode === "edit" ? "保存" : "创建"}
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
            <Dialog.Title className="vl-dialog-title">重命名对话</Dialog.Title>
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
                取消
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
                保存
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </aside>
  );
}
