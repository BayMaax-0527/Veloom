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
  SessionRecord,
} from "../../../shared/src/Types.js";
import { FileMenuButton } from "../components/FileActionMenu.js";
import type { LoomSubView, LoomWorkspaceSnapshot } from "../components/LoomWorkbenchV2View.js";
import type { InstalledPluginEntry, PluginsNavView } from "../components/PluginsSidebar.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import { buildTitlebarBreadcrumbs } from "./AppTitlebarBreadcrumbs.js";
import { NAV_LABEL, type AppNavTab, type SpaceLocation } from "./AppTypes.js";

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
  pluginsNavView: PluginsNavView;
  installedPluginEntries: InstalledPluginEntry[];
  marketplaceCatalog: MarketplaceCatalogResponse | null;
  loomSubView: LoomSubView;
  loom2Snapshot: LoomWorkspaceSnapshot | null;
  loomSelectedDocId: string | null;
  todoSelectedTitle: string | null;
  todoCreating: boolean;
  pendingTodoCount?: number;
  onOpenTodo?: () => void;
  onReturnTodoList: () => void;
  onReturnLoomHome: () => void;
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
    pluginsNavView,
    installedPluginEntries,
    marketplaceCatalog,
    loomSubView,
    loom2Snapshot,
    loomSelectedDocId,
    todoSelectedTitle,
    todoCreating,
    pendingTodoCount = 0,
    onOpenTodo,
    onReturnTodoList,
    onReturnLoomHome,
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
  const breadcrumbs =
    navTab === "chat"
      ? null
      : buildTitlebarBreadcrumbs({
          navTab,
          activeProject,
          spaceCategory,
          spaceLocation,
          pluginsNavView,
          installedPluginEntries,
          marketplaceCatalog,
          loomSubView,
          loom2Snapshot,
          loomSelectedDocId,
          todoSelectedTitle,
          todoCreating,
          onBrowseSpaceBreadcrumb,
          onReturnTodoList,
          onReturnLoomHome,
          onOpenPluginHome,
        });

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
        ) : breadcrumbs ? (
          <nav className="vl-window-breadcrumbs" aria-label={breadcrumbs.ariaLabel}>
            <ol>
              {breadcrumbs.items.map((item, index) => {
                const isLast = index === breadcrumbs.items.length - 1;
                return (
                  <li key={item.id}>
                    {index > 0 && <ChevronRight size={13} className="vl-bc-sep" aria-hidden="true" />}
                    {!isLast && item.onClick ? (
                      <button type="button" className="vl-bc-link" title={item.title} onClick={item.onClick}>
                        {item.label}
                      </button>
                    ) : (
                      <span className="vl-bc-current" title={item.title} aria-current={isLast ? "page" : undefined}>
                        {item.label}
                      </span>
                    )}
                  </li>
                );
              })}
            </ol>
          </nav>
        ) : null}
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
        {navTab === "chat" && !showRightPane && (
          <button
            type="button"
            className="vl-icon-button"
            data-tooltip="展开右侧栏"
            data-tooltip-align="end"
            aria-label="展开右侧栏"
            aria-expanded={false}
            onClick={onExpandRightPane}
          >
            <PanelRight size={16} />
          </button>
        )}
      </div>
    </header>
  );
}
