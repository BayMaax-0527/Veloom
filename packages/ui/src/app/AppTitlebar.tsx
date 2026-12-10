import React from "react";
import {
  ChevronLeft,
  ChevronRight,
  FileDown,
  FileText,
  Inbox,
  ListTodo,
  Loader2,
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
import type { LoomDocCategoryFilter } from "../components/LoomSidebarV2.js";
import type { LoomSubView, LoomWorkspaceSnapshot } from "../components/LoomWorkbenchV2View.js";
import type { InstalledPluginEntry, PluginsNavView } from "../components/PluginsSidebar.js";
import type { ScheduleSidebarView } from "../components/SchedulesSidebar.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import type { TodoSidebarCategory } from "../components/TodoReviewHubHelpers.js";
import type { AppNavTab, SpaceLocation } from "./AppTypes.js";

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
  isStreaming: boolean;
  compactingSession: boolean;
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
  onCompactSession: () => void;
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
    isStreaming,
    compactingSession,
    pendingTodoCount = 0,
    onOpenTodo,
    onToggleSidebar,
    onNewSession,
    onTravel,
    onCompactSession,
    onExportConversation,
    onExportConversationDocx,
    onOpenQuickCapture,
    onOpenPalette,
    onExpandRightPane,
  } = props;

  return (
    <header className="vl-window-chrome">
      <div className="vl-window-leading">
        <button
          type="button"
          className="vl-icon-button"
          title={sidebarCollapsed ? "展开左侧栏" : "收起左侧栏"}
          aria-label={sidebarCollapsed ? "展开左侧栏" : "收起左侧栏"}
          aria-expanded={!sidebarCollapsed}
          onClick={onToggleSidebar}
        >
          <PanelLeft size={16} />
        </button>
        <button
          type="button"
          className="vl-icon-button"
          title="全局搜索与命令面板 (⌘K)"
          aria-label="全局搜索与命令面板"
          onClick={onOpenPalette}
        >
          <Search size={16} />
        </button>
        {sidebarCollapsed && !rightbarFullscreen && pendingTodoCount > 0 && navTab !== "todo" && onOpenTodo && (
          <button
            type="button"
            className="vl-icon-button vl-titlebar-todo-btn"
            title={`待办（${pendingTodoCount} 条待处理）`}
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
            title="新建对话"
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
            title="返回上一页"
            disabled={!canGoBack}
            onClick={() => onTravel(true)}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            type="button"
            className="vl-icon-button"
            title="前进一页"
            disabled={!canGoForward}
            onClick={() => onTravel(false)}
          >
            <ChevronRight size={16} />
          </button>
        </div>
      </div>

      {navTab === "chat" && (
        <div className="vl-window-location">
          <span className="vl-window-title">
            {activeSession?.title || "新对话"}
          </span>
        </div>
      )}

      <div className="vl-window-actions">
        {navTab === "chat" && activeSessionId && messageCount > 0 && (
          <div className="vl-chat-ctx-group">
            {messageCount >= 5 && (
              <button
                type="button"
                className="vl-icon-button"
                disabled={isStreaming || compactingSession}
                title="压缩较早历史消息为精简摘要，释放上下文窗口"
                onClick={onCompactSession}
              >
                {compactingSession ? <Loader2 size={15} className="spin" /> : <Minimize2 size={15} />}
              </button>
            )}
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
          </div>
        )}
        {onOpenQuickCapture && (
          <>
            {navTab !== "chat" && <span className="vl-merged-actions-sep" aria-hidden="true" />}
            <button
              type="button"
              className="vl-icon-button"
              title="快速收件箱 · 速记与截图 (⌥Space)"
              aria-label="快速收件箱"
              onClick={onOpenQuickCapture}
            >
              <Inbox size={16} />
            </button>
          </>
        )}
        {navTab === "chat" && !showRightPane && (
          <button
            type="button"
            className="vl-icon-button"
            title="展开右侧栏"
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
