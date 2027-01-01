import { useEffect, useRef, useState } from "react";
import { isImeComposing } from "./ImeGuard.js";
import {
  ChevronLeft,
  ChevronRight,
  FileDown,
  FileText,
  GitCommitHorizontal,
  MessageSquare,
  Minimize2,
  PanelLeft,
  PanelRight,
  Search,
} from "lucide-react";
import { formatSessionTitle } from "@veloom/shared/I18n.js";
import type { MarketplaceCatalogResponse, ProjectRecord, SessionRecord } from "@veloom/shared";
import { FileMenuButton } from "../components/FileActionMenu.js";
import type { InstalledPluginEntry, PluginsNavView } from "../components/PluginsSidebar.js";
import { SessionActivityToggle } from "../components/SessionActivityPanel.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import { buildTitlebarBreadcrumbs } from "./AppTitlebarBreadcrumbs.js";
import { getNavLabel, type AppNavTab, type SpaceLocation } from "./AppTypes.js";
import { useAgentPowerToolsHeaderState } from "./UseAgentPowerTools.js";
import { useT } from "./UseLocale.js";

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
  onToggleSidebar: () => void;
  onTravel: (back: boolean) => void;
  onBrowseSpaceBreadcrumb: (path: string, category?: SpaceCategory) => void;
  onOpenPluginHome: () => void;
  onCollapseToQuickChat?: () => void;
  onRenameSession?: (sessionId: string, title: string) => Promise<void> | void;
  onExportConversation: () => void;
  onExportConversationDocx?: () => void;
  onOpenPalette: () => void;
  onExpandRightPane: () => void;
}

export function AppTitlebar(props: AppTitlebarProps) {
  const {
    navTab,
    sidebarCollapsed,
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
    onToggleSidebar,
    onTravel,
    onBrowseSpaceBreadcrumb,
    onOpenPluginHome,
    onCollapseToQuickChat,
    onRenameSession,
    onExportConversation,
    onExportConversationDocx,
    onOpenPalette,
    onExpandRightPane,
  } = props;

  const { locale, t } = useT();
  const powerTools = useAgentPowerToolsHeaderState();
  const showMoreChatMenu =
    Boolean(activeSessionId) && (messageCount > 0 || powerTools.chatViewMode === "trajectory");
  const totalActivityCount =
    powerTools.totalJobsCount + powerTools.totalSidechatsCount + powerTools.totalSubagentsCount;
  const showActivityToggle =
    navTab === "chat" && (messageCount > 0 || totalActivityCount > 0 || powerTools.activityPanelOpen);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const skipBlurCommitRef = useRef(false);
  const committingRef = useRef(false);

  const canInlineRename = navTab === "chat" && Boolean(activeSession && onRenameSession);
  const currentTitle = formatSessionTitle(activeSession?.title, locale);
  const breadcrumbs =
    navTab === "chat"
      ? null
      : buildTitlebarBreadcrumbs({
          navTab,
          locale,
          activeProject,
          spaceCategory,
          spaceLocation,
          pluginsNavView,
          installedPluginEntries,
          marketplaceCatalog,
          onBrowseSpaceBreadcrumb,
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
          data-tooltip={sidebarCollapsed ? t("titlebar.expandSidebar") : t("titlebar.collapseSidebar")}
          aria-label={sidebarCollapsed ? t("titlebar.expandSidebar") : t("titlebar.collapseSidebar")}
          aria-expanded={!sidebarCollapsed}
          onClick={onToggleSidebar}
        >
          <PanelLeft size={16} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          className="vl-icon-button"
          data-tooltip={t("titlebar.paletteTooltip")}
          aria-label={t("titlebar.paletteAria")}
          onClick={onOpenPalette}
        >
          <Search size={16} strokeWidth={1.75} />
        </button>
        <div className="vl-window-history">
          <button
            type="button"
            className="vl-icon-button"
            data-tooltip={t("titlebar.back")}
            aria-label={t("titlebar.back")}
            disabled={!canGoBack}
            onClick={() => onTravel(true)}
          >
            <ChevronLeft size={16} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            className="vl-icon-button"
            data-tooltip={t("titlebar.forward")}
            aria-label={t("titlebar.forward")}
            disabled={!canGoForward}
            onClick={() => onTravel(false)}
          >
            <ChevronRight size={16} strokeWidth={1.75} />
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
              aria-label={t("titlebar.editChatTitle")}
              maxLength={80}
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => void commitEditTitle()}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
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
              data-tooltip={t("titlebar.renameChatTooltip")}
              data-tooltip-align="start"
              aria-label={t("titlebar.renameChatAria", { title: currentTitle })}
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
                      <span
                        className="vl-bc-current"
                        title={item.title}
                        aria-current={isLast ? "page" : undefined}
                      >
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
        {showActivityToggle && (
          <SessionActivityToggle
            runningJobs={powerTools.runningJobsCount}
            runningSidechats={powerTools.runningSidechatsCount}
            runningSubagents={powerTools.runningSubagentsCount}
            open={powerTools.activityPanelOpen}
            onToggle={powerTools.toggleActivityPanel}
          />
        )}
        {navTab === "chat" && (quickChatReturnTab || showMoreChatMenu) && (
          <div className="vl-chat-ctx-group">
            {quickChatReturnTab && onCollapseToQuickChat && (
              <button
                type="button"
                className="vl-icon-button"
                data-tooltip={t("titlebar.collapseQuickChat", {
                  tab: getNavLabel(quickChatReturnTab, locale),
                })}
                data-tooltip-align="end"
                aria-label={t("titlebar.collapseQuickChatAria")}
                onClick={onCollapseToQuickChat}
              >
                <Minimize2 size={15} strokeWidth={1.75} />
              </button>
            )}
            {showMoreChatMenu && (
              <FileMenuButton
                label={t("titlebar.moreChatActions")}
                className="vl-icon-button"
                items={[
                  powerTools.chatViewMode === "trajectory"
                    ? {
                        label: t("apt.trajectory.backToChat"),
                        icon: <MessageSquare size={14} />,
                        run: () => powerTools.setChatViewMode("chat"),
                      }
                    : {
                        label: t("apt.trajectory.viewMenu"),
                        icon: <GitCommitHorizontal size={14} />,
                        run: () => powerTools.setChatViewMode("trajectory"),
                      },
                  ...(messageCount > 0
                    ? [
                        {
                          label: activeProject ? t("titlebar.exportMdSpace") : t("titlebar.exportMd"),
                          icon: <FileDown size={14} />,
                          run: onExportConversation,
                        },
                        ...(onExportConversationDocx
                          ? [
                              {
                                label: t("titlebar.exportDocx"),
                                icon: <FileText size={14} />,
                                run: onExportConversationDocx,
                              },
                            ]
                          : []),
                      ]
                    : []),
                ]}
              />
            )}
          </div>
        )}
        {navTab === "chat" && !showRightPane && (
          <button
            type="button"
            className="vl-icon-button"
            data-tooltip={t("titlebar.expandRightPane")}
            data-tooltip-align="end"
            aria-label={t("titlebar.expandRightPane")}
            aria-expanded={false}
            onClick={onExpandRightPane}
          >
            <PanelRight size={16} strokeWidth={1.75} />
          </button>
        )}
      </div>
    </header>
  );
}
