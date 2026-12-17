import type React from "react";
import type {
  ConversationOrganization,
  ProjectRecord,
  SessionRecord,
  VeloAppearanceConfig,
} from "../../../shared/src/Types.js";
import { UnifiedSidebar } from "../components/UnifiedSidebar.js";
import type { AppNavTab } from "./AppTypes.js";

export interface AppUnifiedSidebarProps {
  navTab: AppNavTab;
  pendingTodoCount: number;
  loomRunningCycle: boolean;
  veloAppearance?: VeloAppearanceConfig;
  theme: "light" | "dark";
  settingsOpen: boolean;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  sessions: SessionRecord[];
  activeSessionId: string | null;
  streamingSessionId: string | null;
  organization: ConversationOrganization;
  searchQuery: string;
  onSelectNavTab: (tab: AppNavTab) => void;
  onSearchQueryChange: (q: string) => void;
  onSelectProject: (id: string) => void;
  onPickProject: () => void;
  onRemoveProject: (id: string) => void;
  onNewSession: () => void;
  onSelectSession: (id: string) => void;
  onOpenQuickCapture?: () => void;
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
    veloAppearance,
    theme,
    settingsOpen,
    projects,
    activeProject,
    activeProjectId,
    sessions,
    activeSessionId,
    streamingSessionId,
    organization,
    searchQuery,
    onSelectNavTab,
    onSearchQueryChange,
    onSelectProject,
    onPickProject,
    onRemoveProject,
    onNewSession,
    onSelectSession,
    onOpenQuickCapture,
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
      veloAppearance={veloAppearance}
      theme={theme}
      settingsOpen={settingsOpen}
      projects={projects}
      activeProject={activeProject}
      sessions={sessions}
      activeSessionId={activeSessionId}
      streamingSessionId={streamingSessionId}
      organization={organization}
      searchQuery={searchQuery}
      onSelectNavTab={onSelectNavTab}
      onSearchQueryChange={onSearchQueryChange}
      onSelectProject={onSelectProject}
      onPickProject={onPickProject}
      onRemoveProject={onRemoveProject}
      onNewSession={onNewSession}
      onSelectSession={onSelectSession}
      onOpenQuickCapture={onOpenQuickCapture}
      onToggleTheme={onToggleTheme}
      onOpenUsage={onOpenUsage}
      onOpenSettings={onOpenSettings}
      onRenameSession={async (id, title) => {
        const updated = await window.veloom.sessions.rename(id, title);
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      }}
      onTogglePin={async (id, pinned) => {
        const updated = await window.veloom.sessions.setPinned(id, pinned);
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      }}
      onToggleArchive={async (id, archived) => {
        const updated = await window.veloom.sessions.setArchived(id, archived);
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      }}
      onMoveToGroup={async (id, groupId) => {
        const updated = await window.veloom.sessions.moveToGroup(id, groupId);
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      }}
      onDeleteSession={async (id) => {
        await window.veloom.sessions.delete(id);
        const fallbackId = sessions.find((s) => s.id !== id)?.id ?? null;
        setSessions((prev) => prev.filter((s) => s.id !== id));
        if (activeSessionId === id) setActiveSessionId(fallbackId);
      }}
      onReorderSession={async (sourceId, targetId) => {
        if (!activeProjectId) return;
        const list = await window.veloom.sessions.reorder(activeProjectId, sourceId, targetId);
        setSessions(list);
      }}
      onUpdateOrganization={async (patch) => {
        if (!activeProjectId) return;
        const next = await window.veloom.sessions.updateOrganization(activeProjectId, patch);
        setOrganization(next);
      }}
      onCreateGroup={async (name) => {
        if (!activeProjectId) return;
        const next = await window.veloom.sessions.createGroup(activeProjectId, name);
        setOrganization(next);
      }}
      onRenameGroup={async (groupId, name) => {
        if (!activeProjectId) return;
        const next = await window.veloom.sessions.renameGroup(activeProjectId, groupId, name);
        setOrganization(next);
      }}
      onRemoveGroup={async (groupId) => {
        if (!activeProjectId) return;
        const next = await window.veloom.sessions.removeGroup(activeProjectId, groupId);
        setOrganization(next);
        await refreshSessions();
      }}
    />
  );
}
