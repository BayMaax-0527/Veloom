import React from "react";
import {
  ChevronLeft,
  ChevronRight,
  FileDown,
  FileText,
  Inbox,
  Loader2,
  Minimize2,
  Moon,
  PanelLeft,
  PanelRight,
  Search,
  SquarePen,
  Sun,
} from "lucide-react";
import type {
  MarketplaceCatalogResponse,
  ProjectRecord,
  SessionRecord,
  ThemePreference,
  UsageInfo,
} from "../../../shared/src/Types.js";
import type { LoomSubView, LoomWorkspaceSnapshot } from "../components/LoomWorkbenchV2View.js";
import type { InstalledPluginEntry, PluginsNavView } from "../components/PluginsSidebar.js";
import type { ScheduleSidebarView } from "../components/SchedulesSidebar.js";
import type { SpaceCategory } from "../components/SpaceView.js";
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
  activeUsage: UsageInfo | null;
  estimatedContextTokens: number;
  isStreaming: boolean;
  compactingSession: boolean;
  theme: "light" | "dark";
  spaceCategory: SpaceCategory;
  spaceLocation: SpaceLocation;
  scheduleView: ScheduleSidebarView;
  pluginsNavView: PluginsNavView;
  installedPluginEntries: InstalledPluginEntry[];
  marketplaceCatalog: MarketplaceCatalogResponse | null;
  loomSubView: LoomSubView;
  loom2Snapshot: LoomWorkspaceSnapshot | null;
  loomSelectedDocId: string | null;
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
  onChangeThemePreference: (next: ThemePreference) => void;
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
    activeUsage,
    estimatedContextTokens,
    isStreaming,
    compactingSession,
    theme,
    spaceCategory,
    spaceLocation,
    scheduleView,
    pluginsNavView,
    installedPluginEntries,
    marketplaceCatalog,
    loomSubView,
    loom2Snapshot,
    loomSelectedDocId,
    onToggleSidebar,
    onNewSession,
    onTravel,
    onBrowseSpaceBreadcrumb,
    onOpenPluginHome,
    onCompactSession,
    onExportConversation,
    onExportConversationDocx,
    onOpenQuickCapture,
    onOpenPalette,
    onChangeThemePreference,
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

      <div className="vl-window-location">
        {navTab === "chat" ? (
          <span className="vl-window-title">
            {activeSession?.title || "新对话"}
          </span>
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
                    : navTab === "todo"
                      ? activeProject?.name ?? "决策与执行待办"
                      : navTab === "plugins"
                        ? pluginsNavView.kind === "skills"
                          ? "技能"
                          : pluginsNavView.kind === "detail"
                            ? installedPluginEntries.find((e) => e.key === pluginsNavView.itemKey)?.displayName ??
                              marketplaceCatalog?.items.find((i) => i.id === pluginsNavView.itemKey)?.displayName ??
                              "插件详情"
                            : pluginsNavView.category || "插件市场"
                        : `${activeProject?.name ?? "当前空间"} · ${
                            loomSubView === "graph"
                              ? "脉络星图"
                              : loomSubView === "situation"
                                ? "规则与来源"
                                : loom2Snapshot?.docs.find((d) => d.docId === loomSelectedDocId)?.title ?? "文档"
                          }`}
                </span>
              </li>
            </ol>
          </nav>
        )}
      </div>

      <div className="vl-window-actions">
        {navTab === "chat" && activeSessionId && messageCount > 0 && (
          <div className="vl-chat-ctx-group">
            <span
              className="vl-ctx-token-pill"
              title={
                activeUsage?.size
                  ? `上下文用量：${estimatedContextTokens.toLocaleString()} / ${activeUsage.size.toLocaleString()} tokens`
                  : `当前会话估算上下文：约 ${estimatedContextTokens.toLocaleString()} tokens`
              }
            >
              {estimatedContextTokens >= 1000
                ? `~${(estimatedContextTokens / 1000).toFixed(1)}k`
                : `~${estimatedContextTokens}`}
              {" tok"}
            </span>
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
            <button
              type="button"
              className="vl-icon-button"
              title={activeProject ? "将当前对话导出归档到空间 Markdown" : "导出当前对话为 Markdown"}
              onClick={onExportConversation}
            >
              <FileDown size={15} />
            </button>
            {onExportConversationDocx && (
              <button
                type="button"
                className="vl-icon-button"
                title="将当前对话导出为正式 Word (.docx) 文档"
                aria-label="导出为 Word 文档"
                onClick={onExportConversationDocx}
              >
                <FileText size={15} />
              </button>
            )}
          </div>
        )}
        {onOpenQuickCapture && (
          <button
            type="button"
            className="vl-icon-button"
            title="快速收件箱 · 速记与截图 (⌥Space)"
            aria-label="快速收件箱"
            onClick={onOpenQuickCapture}
          >
            <Inbox size={16} />
          </button>
        )}
        <button
          type="button"
          className="vl-icon-button"
          title="全局搜索与命令面板 (⌘K)"
          aria-label="全局搜索与命令面板"
          onClick={onOpenPalette}
        >
          <Search size={16} />
        </button>
        <button
          type="button"
          className="vl-icon-button"
          title={theme === "light" ? "切换深色主题" : "切换浅色主题"}
          onClick={() => onChangeThemePreference(theme === "light" ? "dark" : "light")}
        >
          {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
        </button>
        {!(navTab === "chat" && showRightPane) && (
          <button
            type="button"
            className="vl-icon-button"
            title={navTab === "chat" ? "展开右侧栏" : "返回对话后使用右侧栏"}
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
