import type React from "react";
import type {
  ConversationOrganization,
  ProjectRecord,
  SessionRecord,
  LoomiAppearanceConfig,
} from "../../../shared/src/Types.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { UnifiedSidebar } from "../components/UnifiedSidebar.js";
import type { AppNavTab } from "./AppTypes.js";

function reportSidebarError(action: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  pushFloatingToast(`${action}失败：${detail}`, { tone: "error" });
}

export interface AppUnifiedSidebarProps {
  navTab: AppNavTab;
  pendingTodoCount: number;
  loomRunningCycle: boolean;
  loomiAppearance?: LoomiAppearanceConfig;
  theme: "light" | "dark";
  settingsOpen: boolean;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  sessions: SessionRecord[];
  activeSessionId: string | null;
  streamingSessionId: string | null;
  streamingSessionIds?: ReadonlySet<string>;
  organization: ConversationOrganization;
  searchQuery: string;
  onSelectNavTab: (tab: AppNavTab) => void;
  onSearchQueryChange: (q: string) => void;
  onSelectProject: (id: string) => void;
  onPickProject: () => void;
  onRemoveProject: (id: string) => void;
  onNewSession: () => void;
  onSelectSession: (id: string) => void;
  onToggleTheme: () => void;
  onOpenUsage: () => void;
  onOpenSettings: () => void;
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setOrganization: React.Dispatch<React.SetStateAction<ConversationOrganization>>;
  refreshSessions: () => Promise<void>;
}

export function AppUnifiedSidebar(props: AppUnifiedSidebarProps) {
  const {
    navTab,
    pendingTodoCount,
    loomRunningCycle,
    loomiAppearance,
    theme,
    settingsOpen,
    projects,
    activeProject,
    activeProjectId,
    sessions,
    activeSessionId,
    streamingSessionId,
    streamingSessionIds,
    organization,
    searchQuery,
    onSelectNavTab,
    onSearchQueryChange,
    onSelectProject,
    onPickProject,
    onRemoveProject,
    onNewSession,
    onSelectSession,
    onToggleTheme,
    onOpenUsage,
    onOpenSettings,
    setSessions,
    setActiveSessionId,
    setOrganization,
    refreshSessions,
  } = props;

  return (
    <UnifiedSidebar
      navTab={navTab}
      pendingTodoCount={pendingTodoCount}
      loomRunningCycle={loomRunningCycle}
      loomiAppearance={loomiAppearance}
      theme={theme}
      settingsOpen={settingsOpen}
      projects={projects}
      activeProject={activeProject}
      sessions={sessions}
      activeSessionId={activeSessionId}
      streamingSessionId={streamingSessionId}
      streamingSessionIds={streamingSessionIds}
      organization={organization}
      searchQuery={searchQuery}
      onSelectNavTab={onSelectNavTab}
      onSearchQueryChange={onSearchQueryChange}
      onSelectProject={onSelectProject}
      onPickProject={onPickProject}
      onRemoveProject={onRemoveProject}
      onNewSession={onNewSession}
      onSelectSession={onSelectSession}
      onToggleTheme={onToggleTheme}
      onOpenUsage={onOpenUsage}
      onOpenSettings={onOpenSettings}
      onRenameSession={async (id, title) => {
        try {
          const updated = await window.veloom.sessions.rename(id, title);
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        } catch (error) {
          reportSidebarError("重命名对话", error);
        }
      }}
      onTogglePin={async (id, pinned) => {
        try {
          const updated = await window.veloom.sessions.setPinned(id, pinned);
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        } catch (error) {
          reportSidebarError(pinned ? "置顶对话" : "取消置顶", error);
        }
      }}
      onToggleArchive={async (id, archived) => {
        try {
          const updated = await window.veloom.sessions.setArchived(id, archived);
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        } catch (error) {
          reportSidebarError(archived ? "归档对话" : "取消归档", error);
        }
      }}
      onMoveToGroup={async (id, groupId) => {
        try {
          const updated = await window.veloom.sessions.moveToGroup(id, groupId);
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        } catch (error) {
          reportSidebarError("移动分组", error);
        }
      }}
      onDeleteSession={async (id) => {
        try {
          await window.veloom.sessions.delete(id);
          const fallbackId = sessions.find((s) => s.id !== id)?.id ?? null;
          setSessions((prev) => prev.filter((s) => s.id !== id));
          if (activeSessionId === id) setActiveSessionId(fallbackId);
        } catch (error) {
          reportSidebarError("删除对话", error);
        }
      }}
      onReorderSession={async (sourceId, targetId) => {
        if (!activeProjectId) return;
        try {
          const list = await window.veloom.sessions.reorder(activeProjectId, sourceId, targetId);
          setSessions(list);
        } catch (error) {
          reportSidebarError("调整对话顺序", error);
        }
      }}
      onUpdateOrganization={async (patch) => {
        if (!activeProjectId) return;
        try {
          const next = await window.veloom.sessions.updateOrganization(activeProjectId, patch);
          setOrganization(next);
        } catch (error) {
          reportSidebarError("更新列表设置", error);
        }
      }}
      onCreateGroup={async (name) => {
        if (!activeProjectId) return;
        try {
          const next = await window.veloom.sessions.createGroup(activeProjectId, name);
          setOrganization(next);
        } catch (error) {
          reportSidebarError("创建分组", error);
        }
      }}
      onRenameGroup={async (groupId, name) => {
        if (!activeProjectId) return;
        try {
          const next = await window.veloom.sessions.renameGroup(activeProjectId, groupId, name);
          setOrganization(next);
        } catch (error) {
          reportSidebarError("重命名分组", error);
        }
      }}
      onRemoveGroup={async (groupId) => {
        if (!activeProjectId) return;
        try {
          const next = await window.veloom.sessions.removeGroup(activeProjectId, groupId);
          setOrganization(next);
          await refreshSessions();
        } catch (error) {
          reportSidebarError("删除分组", error);
        }
      }}
    />
  );
}
