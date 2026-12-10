import React, { useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  FileDown,
  FileText,
  Inbox,
  ListTodo,
  Minimize2,
  PanelLeft,
  PanelRight,
  Search,
  SquarePen,
} from "lucide-react";
import type {
  MarketplaceCatalogResponse,
  ProjectRecord,
  ProviderInfo,
  SessionRecord,
} from "../../../shared/src/Types.js";
import { FileMenuButton } from "../components/FileActionMenu.js";
import { LOOM_ROLE_LABEL, type LoomDocCategoryFilter } from "../components/LoomSidebarV2.js";
import type { LoomSubView, LoomWorkspaceSnapshot } from "../components/LoomWorkbenchV2View.js";
import { getInstalledGroupLabel } from "../components/PluginPresentation.js";
import type { InstalledPluginEntry, PluginsNavView } from "../components/PluginsSidebar.js";
import type { ScheduleSidebarView } from "../components/SchedulesSidebar.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import { TODO_CATEGORY_LABEL, type TodoSidebarCategory } from "../components/TodoReviewHubHelpers.js";
import { NAV_LABEL, SPACE_LABEL, type AppNavTab, type SpaceLocation } from "./AppTypes.js";

export interface AppTitlebarProps {
  navTab: AppNavTab;
  sidebarCollapsed: boolean;
  rightbarFullscreen: boolean;
  showRightPane: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  activeProject: ProjectRecord | null;
  activeSession: SessionRecord | null;
  activeSessionId: string | null;
  messageCount: number;
  quickChatReturnTab?: Exclude<AppNavTab, "chat"> | null;
  spaceCategory: SpaceCategory;
  spaceLocation: SpaceLocation;
  scheduleView: ScheduleSidebarView;
  pluginsNavView: PluginsNavView;
  providers: ProviderInfo[];
  installedPluginEntries: InstalledPluginEntry[];
  marketplaceCatalog: MarketplaceCatalogResponse | null;
  loomSubView: LoomSubView;
  loomDocRoleFilter: LoomDocCategoryFilter;
  loom2Snapshot: LoomWorkspaceSnapshot | null;
  loomSelectedDocId: string | null;
  todoCategory: TodoSidebarCategory;
  todoSelectedTitle: string | null;
  todoCreating: boolean;
  pendingTodoCount?: number;
  onOpenTodo?: () => void;
  onReturnTodoList: () => void;
  onToggleSidebar: () => void;
  onNewSession: () => void;
  onTravel: (back: boolean) => void;
  onBrowseSpaceBreadcrumb: (path: string, category?: SpaceCategory) => void;
  onOpenPluginHome: () => void;
  onCollapseToQuickChat?: () => void;
  onRenameSession?: (sessionId: string, title: string) => Promise<void> | void;
  onExportConversation: () => void;
  onExportConversationDocx?: () => void;
  onOpenQuickCapture?: () => void;
  onOpenPalette: () => void;
  onExpandRightPane: () => void;
}

export function AppTitlebar(props: AppTitlebarProps) {
  const {
    navTab,
    sidebarCollapsed,
    rightbarFullscreen,
    showRightPane,
    canGoBack,
    canGoForward,
    activeProject,
    activeSession,
    activeSessionId,
    messageCount,
    quickChatReturnTab = null,
    spaceCategory,
    spaceLocation,
    scheduleView,
    pluginsNavView,
    providers,
    installedPluginEntries,
    marketplaceCatalog,
    loomSubView,
    loomDocRoleFilter,
    loom2Snapshot,
    loomSelectedDocId,
    todoCategory,
    todoSelectedTitle,
    todoCreating,
    pendingTodoCount = 0,
    onOpenTodo,
    onReturnTodoList,
    onToggleSidebar,
    onNewSession,
    onTravel,
    onBrowseSpaceBreadcrumb,
    onOpenPluginHome,
    onCollapseToQuickChat,
    onRenameSession,
    onExportConversation,
    onExportConversationDocx,
    onOpenQuickCapture,
    onOpenPalette,
    onExpandRightPane,
  } = props;

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const skipBlurCommitRef = useRef(false);
  const committingRef = useRef(false);

  const canInlineRename = navTab === "chat" && Boolean(activeSession && onRenameSession);
  const currentTitle = activeSession?.title || "新对话";

  useEffect(() => {
    setEditingTitle(false);
    setTitleDraft("");
    skipBlurCommitRef.current = false;
    committingRef.current = false;
  }, [activeSession?.id, navTab]);

  useEffect(() => {
    if (!editingTitle) return;
    const el = titleInputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, [editingTitle]);

  function beginEditTitle() {
    if (!canInlineRename || !activeSession) return;
    skipBlurCommitRef.current = false;
    committingRef.current = false;
    setTitleDraft(activeSession.title || "");
    setEditingTitle(true);
  }

  function cancelEditTitle() {
    skipBlurCommitRef.current = true;
    setEditingTitle(false);
    setTitleDraft("");
  }

  async function commitEditTitle() {
    if (committingRef.current) return;
    if (skipBlurCommitRef.current) {
      skipBlurCommitRef.current = false;
      return;
    }
    const targetSession = activeSession;
    const nextTitle = titleDraft.trim();
    setEditingTitle(false);
    if (!targetSession || !onRenameSession || !nextTitle || nextTitle === targetSession.title) {
      return;
    }
    committingRef.current = true;
    try {
      await onRenameSession(targetSession.id, nextTitle);
    } catch {
      // keep existing title if rename fails
    } finally {
      committingRef.current = false;
    }
  }

  return (
    <header className="vl-window-chrome">
      <div className="vl-window-leading">
        <button
          type="button"
          className="vl-icon-button"
          data-tooltip={sidebarCollapsed ? "展开左侧栏" : "收起左侧栏"}
          aria-label={sidebarCollapsed ? "展开左侧栏" : "收起左侧栏"}
          aria-expanded={!sidebarCollapsed}
          onClick={onToggleSidebar}
        >
          <PanelLeft size={16} />
        </button>
        <button
          type="button"
          className="vl-icon-button"
          data-tooltip="全局搜索与命令面板 (⌘K)"
          aria-label="全局搜索与命令面板"
          onClick={onOpenPalette}
        >
          <Search size={16} />
        </button>
        {sidebarCollapsed && !rightbarFullscreen && pendingTodoCount > 0 && navTab !== "todo" && onOpenTodo && (
          <button
            type="button"
            className="vl-icon-button vl-titlebar-todo-btn"
            data-tooltip={`待办（${pendingTodoCount} 条待处理）`}
            aria-label={`打开待办（${pendingTodoCount} 条待处理）`}
            onClick={onOpenTodo}
          >
            <ListTodo size={16} />
            <span className="vl-titlebar-todo-dot" aria-hidden="true" />
          </button>
        )}
        {sidebarCollapsed && !rightbarFullscreen && navTab === "chat" && activeProject && (
          <button
            type="button"
            className="vl-icon-button"
            data-tooltip="新建对话"
            aria-label="新建对话"
            onClick={onNewSession}
          >
            <SquarePen size={16} />
          </button>
        )}
        <div className="vl-window-history">
          <button
            type="button"
            className="vl-icon-button"
            data-tooltip="返回上一页"
            aria-label="返回上一页"
            disabled={!canGoBack}
            onClick={() => onTravel(true)}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            type="button"
            className="vl-icon-button"
            data-tooltip="前进一页"
            aria-label="前进一页"
            disabled={!canGoForward}
            onClick={() => onTravel(false)}
          >
            <ChevronRight size={16} />
          </button>
        </div>
      </div>

      <div className="vl-window-location">
        {navTab === "chat" ? (
          editingTitle && activeSession ? (
            <input
              ref={titleInputRef}
              type="text"
              className="vl-window-title-input"
              aria-label="编辑对话名称"
              maxLength={80}
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => void commitEditTitle()}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitEditTitle();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  cancelEditTitle();
                }
              }}
            />
          ) : canInlineRename ? (
            <button
              type="button"
              className="vl-window-title vl-window-title-btn"
              data-tooltip="点击重命名对话"
              data-tooltip-align="start"
              aria-label={`重命名对话：${currentTitle}`}
              onClick={beginEditTitle}
            >
              <span className="vl-window-title-text">{currentTitle}</span>
            </button>
          ) : (
            <span className="vl-window-title">{currentTitle}</span>
          )
        ) : navTab === "space" ? (
          <nav className="vl-window-breadcrumbs" aria-label="文件位置">
            <ol>
              <li>
                <button title={activeProject?.path} onClick={() => onBrowseSpaceBreadcrumb("")}>
                  {activeProject?.name ?? "项目空间"}
                </button>
              </li>
              <li>
                <ChevronRight size={13} />
                <button onClick={() => onBrowseSpaceBreadcrumb("", spaceCategory)}>
                  {SPACE_LABEL[spaceCategory]}
                </button>
              </li>
              {spaceLocation.path
                .split("/")
                .filter(Boolean)
                .map((part, index, parts) => (
                  <li key={index}>
                    <ChevronRight size={13} />
                    {index === parts.length - 1 ? (
                      <span className="vl-bc-current" title={spaceLocation.path}>
                        {part}
                      </span>
                    ) : (
                      <button onClick={() => onBrowseSpaceBreadcrumb(parts.slice(0, index + 1).join("/"))}>
                        {part}
                      </button>
                    )}
                  </li>
                ))}
            </ol>
          </nav>
        ) : navTab === "todo" ? (
          <nav className="vl-window-breadcrumbs" aria-label="待办位置">
            <ol>
              <li>
                {todoSelectedTitle || todoCreating ? (
                  <button type="button" onClick={onReturnTodoList}>
                    {NAV_LABEL.todo}
                  </button>
                ) : (
                  <span>{NAV_LABEL.todo}</span>
                )}
              </li>
              <li>
                <ChevronRight size={13} className="vl-bc-sep" />
                {todoCreating ? (
                  <span className="vl-bc-current">新建待办</span>
                ) : todoSelectedTitle ? (
                  <button type="button" onClick={onReturnTodoList}>
                    {TODO_CATEGORY_LABEL[todoCategory]}
                  </button>
                ) : (
                  <span className="vl-bc-current">{TODO_CATEGORY_LABEL[todoCategory]}</span>
                )}
              </li>
              {!todoCreating && todoSelectedTitle && (
                <li>
                  <ChevronRight size={13} className="vl-bc-sep" />
                  <span className="vl-bc-current" title={todoSelectedTitle}>
                    {todoSelectedTitle}
                  </span>
                </li>
              )}
            </ol>
          </nav>
        ) : (
          <nav className="vl-window-breadcrumbs" aria-label="当前位置">
            <ol>
              <li>
                {navTab === "plugins" && (pluginsNavView.kind !== "marketplace" || pluginsNavView.category) ? (
                  <button type="button" onClick={onOpenPluginHome}>
                    插件
                  </button>
                ) : (
                  <span>{NAV_LABEL[navTab]}</span>
                )}
              </li>
              <li>
                <ChevronRight size={13} className="vl-bc-sep" />
                <span className="vl-bc-current">
                  {navTab === "schedules"
                    ? scheduleView === "history"
                      ? "运行记录"
                      : activeProject?.name ?? "全部任务"
                    : navTab === "plugins"
                      ? pluginsNavView.kind === "skills"
                        ? "技能"
                        : pluginsNavView.kind === "installed"
                          ? getInstalledGroupLabel(pluginsNavView.groupId, providers)
                          : pluginsNavView.kind === "detail"
                            ? installedPluginEntries.find((e) => e.key === pluginsNavView.itemKey)?.displayName ??
                              marketplaceCatalog?.items.find((i) => i.id === pluginsNavView.itemKey)?.displayName ??
                              "插件详情"
                            : pluginsNavView.category || "插件市场"
                      : loomSubView === "docs"
                        ? loomSelectedDocId
                          ? loom2Snapshot?.docs.find((d) => d.docId === loomSelectedDocId)?.title ?? "脉络文档"
                          : loomDocRoleFilter === "all"
                            ? "全部文档"
                            : LOOM_ROLE_LABEL[loomDocRoleFilter]
                        : "脉络星图"}
                </span>
              </li>
            </ol>
          </nav>
        )}
      </div>

      <div className="vl-window-actions">
        {navTab === "chat" && (quickChatReturnTab || (activeSessionId && messageCount > 0)) && (
          <div className="vl-chat-ctx-group">
            {quickChatReturnTab && onCollapseToQuickChat && (
              <button
                type="button"
                className="vl-icon-button"
                data-tooltip={`折叠回「${NAV_LABEL[quickChatReturnTab]}」快捷对话`}
                data-tooltip-align="end"
                aria-label="折叠回快捷对话"
                onClick={onCollapseToQuickChat}
              >
                <Minimize2 size={15} />
              </button>
            )}
            {activeSessionId && messageCount > 0 && (
              <FileMenuButton
                label="更多对话操作"
                className="vl-icon-button"
                items={[
                  {
                    label: activeProject ? "导出归档到空间 Markdown" : "导出为 Markdown",
                    icon: <FileDown size={14} />,
                    run: onExportConversation,
                  },
                  ...(onExportConversationDocx
                    ? [
                        {
                          label: "导出为 Word 文档 (.docx)",
                          icon: <FileText size={14} />,
                          run: onExportConversationDocx,
                        },
                      ]
                    : []),
                ]}
              />
            )}
          </div>
        )}
        {onOpenQuickCapture && (
          <button
            type="button"
            className="vl-icon-button"
            data-tooltip="快速收件箱 · 速记与截图 (⌥Space)"
            data-tooltip-align="end"
            aria-label="快速收件箱"
            onClick={onOpenQuickCapture}
          >
            <Inbox size={16} />
          </button>
        )}
        {!(navTab === "chat" && showRightPane) && (
          <button
            type="button"
            className="vl-icon-button"
            data-tooltip={navTab === "chat" ? "展开右侧栏" : "返回对话后使用右侧栏"}
            data-tooltip-align="end"
            aria-label="展开右侧栏"
            aria-expanded={false}
            disabled={navTab !== "chat"}
            onClick={onExpandRightPane}
          >
            <PanelRight size={16} />
          </button>
        )}
      </div>
    </header>
  );
}
